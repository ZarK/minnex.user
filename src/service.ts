/**
 * Minnex User over the facts engine: the checks that are particular to User (the producer scopes of v1, one person
 * record), the reading rules for person references, the person filter of lists, and the error bodies of the surfaces.
 */
import { randomBytes } from "node:crypto";
import { SurfaceError } from "@tjalve/minnex-surfaces";
import {
  FactsError,
  type ClaimsWriteInput,
  type ClaimsWriteOutput,
  type Correction,
  type CorrectionsWriteOutput,
  type FactsEngine,
  type FactsRecordOut,
  type Change,
  type Page,
} from "@tjalve/minnex-facts";
import type { Db } from "./db.js";
import { KINDS, SCOPES } from "./hub.js";
import { isContactRef, type ContactRedirects } from "./refs.js";

export type PersonRef = string | { app: "contacts"; kind: "person"; id: string };

export interface ListOptions {
  from?: string;
  to?: string;
  person?: PersonRef;
  review?: boolean;
  includeRejected?: boolean;
  limit?: number;
  cursor?: string;
}

/** The list fields that hold persons, per kind. */
const PERSON_FIELDS: Record<string, { field: string; inner?: string }[]> = {
  home: [{ field: "members", inner: "person" }],
  trip: [{ field: "participants" }],
  milestone: [{ field: "persons" }],
};

function offsetOf(cursor: string | undefined, field = "cursor"): number {
  if (cursor === undefined) return 0;
  if (!/^\d{1,9}$/.test(cursor)) {
    throw new SurfaceError("invalid_input", `${field}: Not a cursor of this list.`, { field, hint: "Pass the next value of the previous page." });
  }
  return Number(cursor);
}

/** A FactsError as the one error body: 400 invalid_input, or 409 stale-generation. */
export function surfaceError(error: unknown): unknown {
  if (!(error instanceof FactsError)) return error;
  if (error.code === "stale-generation") {
    return new SurfaceError("stale-generation", error.message, {
      status: 409,
      field: "generation",
      hint: "A newer run of this producer is stored. Send the claims of your current run with its generation.",
    });
  }
  if (error.code === "wrong-hub") return new SurfaceError("conflict", error.message);
  return new SurfaceError("invalid_input", error.message);
}

function guard<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    throw surfaceError(error);
  }
}

const pluralOf = (kind: string) => KINDS.find((k) => k.kind === kind)?.plural ?? `${kind}s`;

export class UserService {
  constructor(
    readonly db: Db,
    readonly facts: FactsEngine,
    readonly data: string,
    readonly redirects: ContactRedirects,
  ) {}

  // ------------------------------------------------------------ claims

  writeClaims(input: ClaimsWriteInput): ClaimsWriteOutput {
    if (!SCOPES.includes(input.scope)) {
      throw new SurfaceError("invalid_input", `Minnex User takes no claims in the scope '${input.scope}'.`, {
        field: "scope",
        hint: `The scopes of user-records.md v2 are ${SCOPES.join(", ")}. Homes, workplaces and named places that the person enters are create corrections, not claims.`,
      });
    }
    const persons = input.scope.endsWith(".persons");
    if (persons && input.claims.length > 1) {
      throw new SurfaceError("invalid_input", "Minnex User keeps one person record, the owner, so a persons scope has at most one claim.", {
        field: "claims",
        hint: "Send only the owner's own card. Facts about other people go to Minnex Contacts.",
      });
    }
    if (persons && input.claims.length > 0) {
      // One claim for the whole scope, not one per partition: a second card in another partition is not the owner's.
      const other = this.db.get<{ partition: string | null }>(
        "SELECT partition FROM facts_claim WHERE scope = ? AND state = 'active' AND partition IS NOT ?",
        input.scope,
        input.partition ?? null,
      );
      if (other) {
        throw new SurfaceError(
          "invalid_input",
          `The scope '${input.scope}' already has the owner's card${other.partition ? ` in the partition '${other.partition}'` : ""}.`,
          {
            field: "claims",
            hint: "A persons scope holds one claim, the owner's own card. Withdraw the other one first (write that partition with no claims). Facts about other people go to Minnex Contacts.",
          },
        );
      }
    }
    return guard(() =>
      this.inTransaction(input.dryRun === true, () => {
        if (persons) this.keepOwnerId(input);
        return this.facts.writeClaims(input);
      }),
    );
  }

  /**
   * The owner's record keeps its id (decision 46). A person claim that is new to User, for example the owner's card
   * under a new Contacts id, starts in the owner's record, so that the record id, the corrections on it and every
   * reference to it stay. Without this the engine would make the record again under an id from the new key.
   */
  private keepOwnerId(input: ClaimsWriteInput): void {
    const key = (input as { idempotencyKey?: string }).idempotencyKey;
    if (key !== undefined && this.db.get("SELECT 1 FROM facts_write WHERE idempotency_key = ?", key)) return;
    const owner = this.ownerId(false);
    if (!owner) return;
    const now = new Date().toISOString();
    for (const c of input.claims) {
      const row = this.db.get<{ seq: number; cluster_id: string | null }>("SELECT seq, cluster_id FROM facts_claim WHERE scope = ? AND key = ?", input.scope, c.key);
      if (!row) {
        // A withdrawn stand-in with the owner's id; the engine's write fills it in and makes it active.
        this.db.run(
          `INSERT INTO facts_claim (scope, key, partition, kind, confidence, method, generation, fields, sources, state, cluster_id, updated_at)
           VALUES (?, ?, ?, 'person', 0, 'user:owner', 1, '{}', '[]', 'withdrawn', ?, ?)`,
          input.scope,
          c.key,
          input.partition ?? null,
          owner,
          now,
        );
      } else if (row.cluster_id !== owner) {
        this.db.run("UPDATE facts_claim SET cluster_id = ? WHERE seq = ?", owner, row.seq);
      }
    }
  }

  /**
   * The id of the owner's person record: the live one, else (unless `liveOnly`) the first one User made. User keeps
   * one person record, so at most one is live.
   */
  ownerId(liveOnly: boolean): string | undefined {
    const live = this.db.get<{ id: string }>("SELECT id FROM facts_record WHERE kind = 'person' AND removed = 0 ORDER BY created_at, rowid LIMIT 1");
    if (live || liveOnly) return live?.id;
    return this.db.get<{ id: string }>("SELECT id FROM facts_record WHERE kind = 'person' ORDER BY created_at, rowid LIMIT 1")?.id;
  }

  /** Runs fn in one transaction; for a dry run, rolls everything back and returns what fn returned. */
  private inTransaction<T>(dryRun: boolean, fn: () => T): T {
    if (!dryRun) return this.db.transaction(fn);
    try {
      this.db.transaction(() => {
        throw new Rollback(fn());
      });
    } catch (error) {
      if (error instanceof Rollback) return error.value as T;
      throw error;
    }
    throw new Error("A dry run did not roll back.");
  }

  listClaims(input: { scope: string; partition?: string; limit?: number; cursor?: string }) {
    const offset = offsetOf(input.cursor);
    const limit = input.limit ?? 500;
    const all = guard(() => this.facts.listClaims(input.scope, input.partition));
    const written = new Map(
      this.db
        .all<{ key: string; updated_at: string }>("SELECT key, updated_at FROM facts_claim WHERE scope = ? AND state = 'active'", input.scope)
        .map((r) => [r.key, r.updated_at] as const),
    );
    const items = all.slice(offset, offset + limit).map((c) => ({ ...c, writtenAt: written.get(c.claim.key) ?? null }));
    return { items, next: offset + limit < all.length ? String(offset + limit) : null };
  }

  // ------------------------------------------------------------ corrections

  /**
   * Stores corrections through the engine. `agent`: the call comes from an assistant (MCP), which cannot know when
   * the person acted, so a createdAt after the server's time becomes the server's time. Else an assistant could put a
   * value ahead of every later correction of the person.
   */
  writeCorrections(input: { corrections: Correction[]; dryRun?: boolean }, options: { agent?: boolean } = {}): CorrectionsWriteOutput {
    let corrections = input.corrections;
    if (options.agent) {
      const now = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
      corrections = corrections.map((c) => (c && typeof c.createdAt === "string" && Date.parse(c.createdAt) > Date.parse(now) ? { ...c, createdAt: now } : c));
    }
    return guard(() =>
      this.inTransaction(input.dryRun === true, () => {
        const prepared = this.foldPersonCreates(corrections);
        return this.facts.writeCorrections({ corrections: prepared, ...(input.dryRun ? { dryRun: true } : {}) });
      }),
    );
  }

  /**
   * User keeps one person record (decision 46), and never refuses or drops a correction for it (decision 44). So a
   * person create when the owner's record exists is stored as a set of its fields on the owner's record, by its own
   * id; the order of createdAt then decides between the values. A repeat of a stored create, by id or with a new id
   * and the same sources and fields, stays a repeat and gets the stored result.
   */
  private foldPersonCreates(corrections: Correction[]): Correction[] {
    if (!corrections.some((c) => c?.op === "create" && c.kind === "person")) return corrections;
    let owner = this.ownerId(true);
    let storedKeys: Set<string> | undefined;
    const out = [...corrections];
    for (let i = 0; i < out.length; i++) {
      const c = out[i]!;
      if (c?.op !== "create" || c.kind !== "person") continue;
      if (this.db.get("SELECT 1 FROM facts_correction WHERE id = ?", c.id) || this.db.get("SELECT 1 FROM facts_correction_alias WHERE id = ?", c.id)) continue;
      const key = c.sources ? createKey(c) : undefined;
      if (key !== undefined) {
        storedKeys ??= new Set(
          this.db
            .all<{ body: string }>("SELECT body FROM facts_correction WHERE op = 'create'")
            .map((r) => JSON.parse(r.body) as Correction)
            .filter((s) => s.kind === "person" && s.sources)
            .map(createKey),
        );
        // A repeat of a stored create: the engine stores the new id as an alias and returns the stored result.
        if (storedKeys.has(key)) continue;
        const folded = this.db.get<{ id: string }>("SELECT id FROM user_person_fold WHERE key = ? ORDER BY rowid LIMIT 1", key);
        if (folded) {
          // A repeat of a create that was stored as a set: the same alias, so the engine answers it as a repeat.
          this.db.run("INSERT INTO facts_correction_alias (id, of) VALUES (?, ?)", c.id, folded.id);
          continue;
        }
      }
      if (owner === undefined) {
        // This create makes the owner's record. It gets its id now, so that later creates in the call fold into it.
        const inUse = c.record !== undefined && this.db.get("SELECT 1 FROM facts_record WHERE id = ?", c.record) !== undefined;
        owner = c.record !== undefined && !inUse ? c.record : `person_${randomBytes(16).toString("hex")}`;
        out[i] = { ...c, record: owner };
        continue;
      }
      out[i] = { id: c.id, op: "set", app: c.app, createdAt: c.createdAt, record: owner, fields: c.fields ?? {} } as Correction;
      this.db.run("INSERT INTO user_person_fold (id, key) VALUES (?, ?)", c.id, key ?? null);
    }
    return out;
  }

  listCorrections(input: { record?: string; limit?: number; cursor?: string }): Page<Correction> {
    offsetOf(input.cursor);
    return guard(() => this.facts.listCorrections(input));
  }

  // ------------------------------------------------------------ reads

  /** The owner's person record, if User has one. */
  owner(): FactsRecordOut | undefined {
    return this.facts.listRecords("person", { limit: 1, includeRejected: true }).items[0];
  }

  async listChanges(input: { since?: string; kinds?: string[]; limit?: number }): Promise<Page<Change>> {
    if (input.since !== undefined && !/^c_\d+$/.test(input.since)) {
      throw new SurfaceError("invalid_input", "since: Not a cursor of the change feed.", {
        field: "since",
        hint: "Pass the cursor of the last change you applied, for example c_000184.",
      });
    }
    const page = guard(() => this.facts.listChanges(input));
    const records = page.items.flatMap((c) => (c.record ? [c.record] : []));
    const read = await this.reader(records);
    return { ...page, items: page.items.map((c) => (c.record ? { ...c, record: read(c.record) } : c)) };
  }

  async list(kind: string, input: ListOptions): Promise<Page<FactsRecordOut>> {
    const offset = offsetOf(input.cursor);
    const limit = input.limit ?? 100;
    const base = {
      ...(input.from ? { from: input.from } : {}),
      ...(input.to ? { to: input.to } : {}),
      ...(input.review !== undefined ? { review: input.review } : {}),
      ...(input.includeRejected ? { includeRejected: true } : {}),
    };
    if (input.person === undefined) {
      const page = guard(() => this.facts.listRecords(kind, { ...base, limit, ...(input.cursor ? { cursor: input.cursor } : {}) }));
      const read = await this.reader(page.items);
      return { items: page.items.map(read), next: page.next };
    }
    // The person filter: the records that list this person, after the reading rules.
    const all: FactsRecordOut[] = [];
    for (let cursor: string | undefined = undefined; ; ) {
      const page: Page<FactsRecordOut> = this.facts.listRecords(kind, { ...base, limit: 1000, ...(cursor ? { cursor } : {}) });
      all.push(...page.items);
      if (!page.next) break;
      cursor = page.next;
    }
    const read = await this.reader(all, [input.person]);
    const target = read.person(input.person);
    const items = all.map(read).filter((r) => (r.kind === "person" ? r.id === target : personsOf(r).some((p) => same(p, target))));
    return { items: items.slice(offset, offset + limit), next: offset + limit < items.length ? String(offset + limit) : null };
  }

  async get(kind: string, id: string): Promise<{ record: FactsRecordOut }> {
    let record = this.facts.getRecord(id);
    if (!record) {
      // A record that was merged reads as the record it went into.
      const now = this.facts.followRecord(id);
      if (now && now !== id) record = this.facts.getRecord(now);
    }
    if (!record || record.kind !== kind) {
      throw new SurfaceError("not_found", `There is no ${kind} ${id}.`, { field: "id", hint: `user.${pluralOf(kind)}.list gives the ids.` });
    }
    const read = await this.reader([record]);
    return { record: read(record) };
  }

  /**
   * The reading rules for the given records: a reference to the owner's own Contacts person reads as the owner's id,
   * and a reference to a merged Contacts person as the person it was merged into. Stored records are not changed.
   */
  private async reader(
    records: FactsRecordOut[],
    extra: PersonRef[] = [],
  ): Promise<((r: FactsRecordOut) => FactsRecordOut) & { person(p: PersonRef): PersonRef }> {
    const owner = this.owner();
    const ownerContact = owner && isContactRef(owner.fields.contact) ? owner.fields.contact.id : undefined;
    const ids = new Set<string>();
    if (ownerContact) ids.add(ownerContact);
    for (const p of extra) if (isContactRef(p)) ids.add(p.id);
    for (const r of records) for (const p of personsOf(r)) if (isContactRef(p)) ids.add(p.id);
    // Without a Contacts reference on these records there is nothing to ask Contacts.
    const asks = [...ids].some((id) => id !== ownerContact) || extra.some(isContactRef);
    const redirect = asks ? await this.redirects.resolve(ids) : new Map<string, string>();
    const ownerNow = ownerContact ? (redirect.get(ownerContact) ?? ownerContact) : undefined;
    const person = (p: PersonRef): PersonRef => {
      if (!isContactRef(p)) return p;
      const now = redirect.get(p.id) ?? p.id;
      if (owner && ownerNow !== undefined && now === ownerNow) return owner.id;
      return now === p.id ? p : { app: "contacts", kind: "person", id: now };
    };
    const read = (r: FactsRecordOut): FactsRecordOut => {
      const specs = PERSON_FIELDS[r.kind];
      if (!specs) return r;
      const fields = { ...r.fields };
      for (const { field, inner } of specs) {
        const list = fields[field];
        if (!Array.isArray(list)) continue;
        fields[field] = list.map((v) => {
          if (inner) {
            return typeof v === "object" && v !== null && inner in v ? { ...v, [inner]: person((v as Record<string, PersonRef>)[inner]!) } : v;
          }
          return person(v as PersonRef);
        });
      }
      return { ...r, fields };
    };
    return Object.assign(read, { person });
  }
}

/** The persons that a record lists, as stored or as read. */
function personsOf(r: FactsRecordOut): PersonRef[] {
  const out: PersonRef[] = [];
  for (const { field, inner } of PERSON_FIELDS[r.kind] ?? []) {
    const list = r.fields[field];
    if (!Array.isArray(list)) continue;
    for (const v of list) {
      const p = inner ? (v as Record<string, unknown> | null)?.[inner] : v;
      if (typeof p === "string" || isContactRef(p)) out.push(p as PersonRef);
    }
  }
  return out;
}

function same(a: PersonRef, b: PersonRef): boolean {
  if (typeof a === "string" || typeof b === "string") return a === b;
  return a.id === b.id;
}

class Rollback {
  constructor(readonly value: unknown) {}
}

/** Canonical JSON: object keys sorted, as the engine compares values. */
function valueKey(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) =>
    typeof v === "object" && v !== null && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v,
  );
}

/** What makes two creates the same fact, as the engine decides repeats: the kind, the sorted sources and the fields. */
function createKey(c: Correction): string {
  return `${c.kind}\n${valueKey([...(c.sources ?? [])].map(valueKey).sort())}\n${valueKey(c.fields)}`;
}
