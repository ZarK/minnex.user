/**
 * References to persons on User records: the owner's person id, or a Contacts person { app: "contacts", kind:
 * "person", id }. User stores a reference as given and never rewrites it. When it serves a record, a reference to
 * the owner's own Contacts person reads as the owner's id, and a reference to a merged Contacts person reads as the
 * person it was merged into (user-records.md, Value rules), so a Contacts unmerge still works.
 */
import { connect, discover } from "@tjalve/minnex-surfaces";

export interface ContactRef {
  app: "contacts";
  kind: "person";
  id: string;
}

export function isContactRef(v: unknown): v is ContactRef {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  return r.app === "contacts" && r.kind === "person" && typeof r.id === "string";
}

/** Where redirects come from: the ids of merged Contacts persons, each with the person it leads to now. */
export interface RedirectSource {
  lookup(ids: string[]): Promise<Map<string, string>>;
}

/**
 * Asks the running Minnex Contacts. User never starts Contacts to read a record: when Contacts is stopped, the
 * references read as stored.
 */
export const contactsApp: RedirectSource = {
  async lookup(ids) {
    const out = new Map<string, string>();
    const found = await discover("contacts", { timeoutMs: 1000 });
    if (found.state !== "running") return out;
    const contacts = await connect("contacts", { timeoutMs: 1000 });
    for (const id of ids) {
      try {
        const person = await contacts.call<{ mergedInto?: string | null; current?: string }>("contacts.people.get", { id });
        if (person.mergedInto) out.set(id, person.current ?? person.mergedInto);
      } catch {
        // An unknown id, or Contacts stopped meanwhile: the reference reads as stored.
      }
    }
    return out;
  },
};

/** Contacts redirects with a short cache, so that a page of records asks Contacts once per person. */
export class ContactRedirects {
  private readonly cache = new Map<string, { to: string | null; at: number }>();

  constructor(
    private readonly source: RedirectSource = contactsApp,
    private readonly ttlMs = 60_000,
    private readonly clock: () => number = Date.now,
  ) {}

  /** The person that each id leads to now; ids that are not merged (or unknown) are left out. */
  async resolve(ids: Iterable<string>): Promise<Map<string, string>> {
    const now = this.clock();
    const ask = [...new Set(ids)].filter((id) => {
      const hit = this.cache.get(id);
      return !hit || now - hit.at > this.ttlMs;
    });
    if (ask.length > 0) {
      let found = new Map<string, string>();
      try {
        found = await this.source.lookup(ask);
      } catch {
        // Contacts cannot be reached: nothing is cached, and the references read as stored.
        return this.known(ids);
      }
      for (const id of ask) this.cache.set(id, { to: found.get(id) ?? null, at: now });
    }
    return this.known(ids);
  }

  private known(ids: Iterable<string>): Map<string, string> {
    const out = new Map<string, string>();
    for (const id of ids) {
      const to = this.cache.get(id)?.to;
      if (to) out.set(id, to);
    }
    return out;
  }
}
