/**
 * The capabilities of Minnex User (contracts/user-records.md v2, Capabilities). Each one is defined here once; the
 * HTTP API, the MCP tools (user_*) and the minnex-user CLI come from these definitions (contracts/surfaces.md).
 * user.claims.write is HTTP and CLI only: claims come from apps, never from an assistant.
 */
import { z } from "zod";
import { createRegistry, defineRead, defineWrite, type Capability } from "@tjalve/minnex-surfaces";
import type { ClaimsWriteInput, Correction } from "@tjalve/minnex-facts";
import { NAME, VERSION, service } from "./app.js";
import { KINDS, SCOPES } from "./hub.js";

const kindNames = KINDS.map((k) => k.kind) as [string, ...string[]];
const kind = z.enum(kindNames);
const recordId = z
  .string()
  .regex(/^(person|home|workplace|place|stay|trip|chapter|milestone)_[0-9a-f]{32}$/)
  .describe("A record id, <kind>_<32 hex>.");
const correctionId = z.string().regex(/^cor_[0-9a-f]{32}$/).describe("cor_ and 32 lowercase hex digits, made by the app when the person acts.");
const utcTime = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/).describe("ISO 8601 in UTC with Z.");
const partialDate = z
  .string()
  .regex(/^[0-9]{4}(-(0[1-9]|1[0-2])(-(0[1-9]|[12][0-9]|3[01]))?)?$/)
  .describe("YYYY, YYYY-MM, or YYYY-MM-DD.");
const scope = z
  .string()
  .regex(/^[a-z][a-z0-9]*\.(persons|homes|workplaces|places|stays|trips|chapters|milestones)$/)
  .describe(`<app>.<kinds>. In v1: ${SCOPES.join(", ")}.`);
const partition = z.string().min(1).max(64);
const ref = z
  .object({ app: z.string().regex(/^[a-z][a-z0-9]*$/), kind: z.string().regex(/^[a-z][a-z0-9-]*$/), id: z.string().min(1).max(200) })
  .strict()
  .describe("A record in an app: { app, kind, id }.");
const contactRef = z.object({ app: z.literal("contacts"), kind: z.literal("person"), id: z.string().min(1).max(200) }).strict();
const personRef = z
  .union([z.string().regex(/^person_[0-9a-f]{32}$/), contactRef])
  .describe("The owner's person id, or a Contacts person { app: contacts, kind: person, id }.");
const fields = z.record(z.string(), z.unknown());
const record = z.record(z.string(), z.unknown()).describe("A record: id, kind, version, state, origin, fields, provenance, alternatives, claims, sources.");

const claim = z
  .object({
    key: z.string().min(1).max(200).describe("The app's own stable id for the claim."),
    kind,
    confidence: z.number().min(0).max(1),
    method: z.string().min(3).max(200).describe("The rule or model and its version, for example rule:trip-nearness/2."),
    generation: z.number().int().min(1).describe("Goes up with each run of the producer."),
    seen: z.object({ first: utcTime, last: utcTime }).strict().optional().describe("When the evidence was first and last observed."),
    fields: fields.describe("The fact, in the shape of its kind (user-records.md, Kinds)."),
    sources: z.array(ref).max(100).describe("At most 100 references to the app's own records."),
  })
  .strict();

const correction = z
  .object({
    id: correctionId,
    op: z.enum(["set", "clear", "reject", "restore", "merge", "create"]),
    app: z.string().regex(/^[a-z][a-z0-9]*$/).describe("The app in which the person acted."),
    createdAt: utcTime.describe("When the person acted, not the time of the send."),
    record: recordId.optional(),
    records: z.array(recordId).min(2).optional(),
    kind: kind.optional(),
    fields: fields.optional(),
    names: z.array(z.string().min(1)).min(1).optional(),
    sources: z.array(ref).max(100).optional(),
    anchors: z
      .array(z.object({ scope: z.string().regex(/^[a-z][a-z0-9]*\.[a-z]+$/), partition: partition.optional(), key: z.string().min(1).max(200) }).strict())
      .max(100)
      .optional()
      .describe("Set by User when it stores a correction. Apps do not send it; a correction read back from an export keeps it."),
  })
  .strict();

const listFields = {
  from: partialDate.optional().describe("Records whose dates overlap from this date on."),
  to: partialDate.optional().describe("Records whose dates overlap up to this date."),
  person: personRef.optional(),
  review: z.boolean().optional().describe("true: only records on the quiet review list."),
  includeRejected: z.boolean().optional().describe("Default false."),
  limit: z.number().int().min(1).max(1000).optional().describe("Default 100, at most 1000."),
  cursor: z.string().min(1).max(50).optional().describe("The next value of the previous page."),
};

const page = z.object({ items: z.array(record), next: z.string().nullable() });

function kindCapabilities(k: { kind: string; plural: string }): Capability[] {
  const word = k.plural;
  return [
    defineRead({
      id: `user.${k.plural}.list`,
      title: `List ${word}`,
      description: `Lists the owner's ${word}, newest start first (kinds without a date by name), each with its fields, provenance per field (which app or correction gave it), alternatives and sources. from and to keep records whose dates overlap; person keeps records that list that person. Then call user.${k.plural}.get for one.`,
      input: z.object(listFields),
      output: page,
      handler: async (input) => (await service()).list(k.kind, input),
    }),
    defineRead({
      id: `user.${k.plural}.get`,
      title: `Get a ${k.kind}`,
      description: `Reads one ${k.kind} by id: its fields, provenance per field and per list element, alternatives that lost, review reasons, the claims it comes from and their sources. A merged id reads as the record it went into. user.corrections.write changes it.`,
      input: z.object({ id: recordId }),
      output: z.object({ record }),
      handler: async (input) => (await service()).get(k.kind, input.id),
    }),
  ];
}

export const registry = createRegistry({
  app: "user",
  name: NAME,
  version: VERSION,
  capabilities: [
    defineWrite({
      id: "user.claims.write",
      title: "Write claims",
      description:
        "Replaces every claim of one producer scope (or one partition of it): claims of the scope not in the request are withdrawn. All claims have the producer's generation; a lower generation than the stored one is refused with 409 stale-generation. Claims join records by their kind's rule and fuse with the other apps' claims. Returns counts and the record id of each key. HTTP and CLI only.",
      input: z.object({
        scope,
        partition: partition.optional(),
        claims: z.array(claim).max(5000).describe("Every claim of the scope or partition. An empty list withdraws all of them."),
        generation: z.number().int().min(1).optional().describe("The producer's run; needed with an empty claims list."),
      }),
      mcp: false,
      annotations: { idempotent: true },
      handler: async (input) => (await service()).writeClaims(input as ClaimsWriteInput),
    }),
    defineRead({
      id: "user.claims.list",
      title: "List claims",
      description: "Lists the claims of one producer scope (for example photos.trips), each with the record that holds it now and when it was written.",
      input: z.object({
        scope,
        partition: partition.optional(),
        limit: z.number().int().min(1).max(5000).optional().describe("Default 500."),
        cursor: z.string().min(1).max(50).optional(),
      }),
      handler: async (input) => (await service()).listClaims(input),
    }),
    defineWrite({
      id: "user.corrections.write",
      title: "Write corrections",
      description:
        "Stores the person's corrections (at most 500): set, clear, reject, restore, merge, create. Each has the app's id and createdAt. User stores each id once (a repeat returns the stored one), orders them by createdAt, and never drops one. A correction wins over every app's claims and survives later claims writes. Returns one result per correction: applied, superseded or held. User keeps one person record, the owner: a person create when it exists is stored as a set on it. From an assistant, a createdAt after the present becomes the present.",
      input: z.object({ corrections: z.array(correction).min(1).max(500) }),
      annotations: { idempotent: true },
      handler: async (input, context) => {
        const { corrections, dryRun } = input as { corrections: Correction[]; dryRun?: boolean };
        return (await service()).writeCorrections({ corrections, ...(dryRun ? { dryRun: true } : {}) }, { agent: context.origin === "agent" });
      },
    }),
    defineRead({
      id: "user.corrections.list",
      title: "List corrections",
      description: "Lists the person's corrections in the order they apply (createdAt, then arrival), for one record or all.",
      input: z.object({
        record: recordId.optional(),
        limit: z.number().int().min(1).max(5000).optional().describe("Default 500."),
        cursor: z.string().min(1).max(50).optional(),
      }),
      handler: async (input) => (await service()).listCorrections(input),
    }),
    defineRead({
      id: "user.changes.list",
      title: "List changes",
      description:
        "The change feed for local copies: one change per new record version, oldest first, after since (a cursor; none for every record). op is upsert (with the record) or remove (with mergedInto when merged). Store the cursor of the last change you applied.",
      input: z.object({
        since: z.string().min(1).max(50).optional(),
        kinds: z.array(kind).optional(),
        limit: z.number().int().min(1).max(5000).optional().describe("Default 500."),
      }),
      handler: async (input) => (await service()).listChanges(input),
    }),
    ...KINDS.flatMap(kindCapabilities),
  ],
});
