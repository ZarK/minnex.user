import { describe, expect, it } from "vitest";
import { SurfaceError } from "@tjalve/minnex-surfaces";
import { cor, newService, proofFile } from "./helpers.js";

function fuse() {
  const s = newService();
  for (const f of ["photos-trips-1", "photos-stays-1", "finance-trips-1", "health-trips-1"]) s.writeClaims(proofFile(f));
  return s;
}

async function lisbon(s: ReturnType<typeof newService>) {
  const trips = await s.list("trip", { from: "2025-05-01", to: "2025-05-31" });
  expect(trips.items).toHaveLength(1);
  return trips.items[0]!;
}

describe("claims from three producers", () => {
  it("fuse into one trip with provenance per field", async () => {
    const s = fuse();
    const trip = await lisbon(s);
    expect(trip.fields).toMatchObject({ title: "Lisbon", firstDay: "2025-05-02", lastDay: "2025-05-08", countries: ["PT"] });
    expect((trip.fields.destinations as { town: string }[]).map((d) => d.town)).toEqual(["Lisbon", "Sintra"]);
    expect(trip.provenance.title).toEqual([{ scope: "photos.trips", key: "trip-1842" }]);
    expect(trip.provenance.firstDay).toEqual([{ scope: "finance.trips", key: "abroad:PT:2025-05" }]);
    expect(trip.provenance["destinations/1"]).toEqual([{ scope: "health.trips", key: "workout-2025-05-06-run" }]);
    expect(trip.provenance["countries/0"]).toHaveLength(3);
    expect(trip.claims.map((c) => c.scope).sort()).toEqual(["finance.trips", "health.trips", "photos.trips"]);
    expect((await s.list("trip", {})).items).toHaveLength(2);
    expect((await s.list("stay", {})).items).toHaveLength(1);
  });

  it("refuses a scope that is not in v1, and a stale generation with 409", () => {
    const s = fuse();
    expect(() => s.writeClaims({ ...proofFile("photos-stays-1"), scope: "photos.homes" })).toThrow(/no claims in the scope 'photos.homes'/);
    s.writeClaims(proofFile("photos-trips-2"));
    try {
      s.writeClaims(proofFile("photos-trips-1"));
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(SurfaceError);
      expect((error as SurfaceError).status).toBe(409);
      expect((error as SurfaceError).code).toBe("stale-generation");
    }
  });
});

describe("corrections", () => {
  it("hold when the claims are written again, and a repeat by id applies once", async () => {
    const s = fuse();
    const trip = await lisbon(s);
    const c = { id: cor(1), op: "set" as const, record: trip.id, fields: { title: "Lisbon and Sintra" }, app: "photos", createdAt: "2026-10-25T10:00:00Z" };
    const first = s.writeCorrections({ corrections: [c] });
    expect(first.results[0]).toMatchObject({ status: "applied", repeat: false, record: trip.id });
    for (const f of ["photos-trips-2", "finance-trips-2", "health-trips-2"]) s.writeClaims(proofFile(f));
    let now = await lisbon(s);
    expect(now.fields.title).toBe("Lisbon and Sintra");
    expect(now.provenance.title).toEqual([{ correction: cor(1) }]);
    expect(now.alternatives.title?.map((a) => a.value)).toContain("Lisbon in May");
    const version = now.version;
    const again = s.writeCorrections({ corrections: [c] });
    expect(again.results[0]).toMatchObject({ status: "applied", repeat: true, record: trip.id, version });
    expect(again.changeId).toBeNull();
    expect(s.listCorrections({}).items).toHaveLength(1);
    now = await lisbon(s);
    expect(now.version).toBe(version);
  });

  it("orders by createdAt, not by arrival", async () => {
    const s = fuse();
    const trip = await lisbon(s);
    const later = { id: cor(2), op: "set" as const, record: trip.id, fields: { title: "Later" }, app: "photos", createdAt: "2026-10-25T12:00:00Z" };
    const earlier = { ...later, id: cor(3), fields: { title: "Earlier" }, createdAt: "2026-10-25T11:00:00Z" };
    s.writeCorrections({ corrections: [later] });
    const r = s.writeCorrections({ corrections: [earlier] });
    expect(r.results[0]!.status).toBe("superseded");
    expect((await lisbon(s)).fields.title).toBe("Later");
  });
});

describe("one person record, the owner", () => {
  const owner = (contact: string, generation = 1) => ({
    scope: "contacts.persons",
    generation,
    claims: [
      {
        key: "me",
        kind: "person",
        confidence: 1,
        method: "card:vcard/1",
        generation,
        fields: { name: "Alex Example", role: "owner", contact: { app: "contacts", kind: "person", id: contact } },
        sources: [{ app: "contacts", kind: "card", id: "card-me" }],
      },
    ],
  });

  it("joins every person claim, and stores a second create as a set on the owner", async () => {
    const s = newService();
    s.writeClaims(owner("ct_me"));
    s.writeClaims(owner("ct_me_again", 2));
    expect((await s.list("person", {})).items).toHaveLength(1);
    const two = { ...owner("ct_me", 3), claims: [owner("a", 3).claims[0]!, { ...owner("b", 3).claims[0]!, key: "two" }] };
    expect(() => s.writeClaims(two)).toThrow(/one person record/);
    const me = (await s.list("person", {})).items[0]!;
    const trip = (await (async () => (s.writeClaims(proofFile("photos-trips-1")), s.list("trip", {})))()).items[0]!;
    const create = { id: cor(9), op: "create" as const, kind: "person", fields: { name: "Alex E.", role: "owner" }, app: "photos", createdAt: "2026-10-25T10:00:00Z" };
    const title = { id: cor(8), op: "set" as const, record: trip.id, fields: { title: "Week away" }, app: "photos", createdAt: "2026-10-25T10:01:00Z" };
    // One call with a person create and another correction: both are stored, nothing is refused.
    const r = s.writeCorrections({ corrections: [create, title] });
    expect(r.results.map((x) => x.status)).toEqual(["applied", "applied"]);
    expect(r.results[0]).toMatchObject({ id: cor(9), record: me.id });
    expect(r.corrections[0]).toMatchObject({ id: cor(9), op: "set", record: me.id });
    const persons = (await s.list("person", {})).items;
    expect(persons).toHaveLength(1);
    expect(persons[0]!.fields.name).toBe("Alex E.");
    expect((await s.get("trip", trip.id)).record.fields.title).toBe("Week away");
    // Sent again by id: a repeat.
    expect(s.writeCorrections({ corrections: [create] }).results[0]).toMatchObject({ repeat: true, record: me.id });
  });

  it("orders two apps' owner creates by createdAt, not by arrival", async () => {
    const s = newService();
    const photos = { id: cor(20), op: "create" as const, kind: "person", fields: { name: "Ada Example", role: "owner" }, sources: [{ app: "photos", kind: "person", id: "me" }], app: "photos", createdAt: "2026-10-21T09:00:00Z" };
    const health = { ...photos, id: cor(21), fields: { name: "Ada E.", role: "owner" }, sources: [{ app: "health", kind: "profile", id: "me" }], app: "health", createdAt: "2026-10-20T09:00:00Z" };
    s.writeCorrections({ corrections: [photos] });
    const r = s.writeCorrections({ corrections: [health] });
    expect(r.corrections[0]).toMatchObject({ op: "set", id: cor(21) });
    const persons = (await s.list("person", {})).items;
    expect(persons).toHaveLength(1);
    expect(persons[0]!.fields.name).toBe("Ada Example");
    // The folded create sent again with a new id and its keys in another order is a repeat of it.
    const reordered = { ...health, id: cor(22), fields: { role: "owner", name: "Ada E." } };
    expect(s.writeCorrections({ corrections: [reordered] }).results[0]).toMatchObject({ repeat: true, repeatOf: cor(21) });
    expect(s.listCorrections({}).items).toHaveLength(2);
    // Two creates in one call when there is no owner yet: one record.
    const t = newService();
    t.writeCorrections({ corrections: [{ ...photos, id: cor(23) }, { ...health, id: cor(24) }] });
    expect((await t.list("person", {})).items).toHaveLength(1);
  });

  it("keeps the owner's id when the Contacts card comes under a new key, so corrections stay", async () => {
    const s = newService();
    s.writeClaims(owner("ct_alex"));
    const me = (await s.list("person", {})).items[0]!;
    const link = { id: cor(30), op: "set" as const, record: me.id, fields: { contact: { app: "contacts", kind: "person", id: "ct_alex" } }, app: "photos", createdAt: "2026-10-25T10:00:00Z" };
    s.writeCorrections({ corrections: [link] });
    const moved = owner("ct_alex2", 2);
    moved.claims[0]!.key = "me-2";
    s.writeClaims(moved);
    const persons = (await s.list("person", {})).items;
    expect(persons.map((p) => p.id)).toEqual([me.id]);
    expect(persons[0]!.corrected).toContain("contact");
    expect(persons[0]!.fields.contact).toEqual({ app: "contacts", kind: "person", id: "ct_alex" });
    const changes = await s.listChanges({});
    expect(changes.items.filter((c) => c.op === "remove")).toHaveLength(0);
    // A second card in another partition is refused; the owner's card is one claim for the scope.
    const a = { ...owner("ct_a", 1), scope: "contacts.persons", partition: "a" };
    const t = newService();
    t.writeClaims(a);
    expect(() => t.writeClaims({ ...owner("ct_b", 1), partition: "b" })).toThrow(/already has the owner's card in the partition 'a'/);
  });

  it("from an assistant, a createdAt in the future becomes the present", async () => {
    const s = fuse();
    const trip = await lisbon(s);
    const future = { id: cor(40), op: "set" as const, record: trip.id, fields: { title: "Set by an assistant" }, app: "photos", createdAt: "2099-01-01T00:00:00Z" };
    const r = s.writeCorrections({ corrections: [future] }, { agent: true });
    expect(Date.parse(r.corrections[0]!.createdAt)).toBeLessThanOrEqual(Date.now());
    const now = new Date(Date.now() + 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
    s.writeCorrections({ corrections: [{ ...future, id: cor(41), fields: { title: "What the person typed" }, createdAt: now }] });
    expect((await lisbon(s)).fields.title).toBe("What the person typed");
  });

  it("joins the Contacts claim to an owner record that an app made", async () => {
    const s = newService();
    const create = { id: cor(10), op: "create" as const, kind: "person", fields: { name: "Alex", role: "owner" }, sources: [{ app: "photos", kind: "person", id: "me" }], app: "photos", createdAt: "2026-10-25T10:00:00Z" };
    s.writeCorrections({ corrections: [create] });
    s.writeClaims(owner("ct_me"));
    const persons = (await s.list("person", {})).items;
    expect(persons).toHaveLength(1);
    expect(persons[0]!.fields).toMatchObject({ name: "Alex", contact: { id: "ct_me" } });
    // The same create again (another id, same sources and fields) is a repeat, not a second owner.
    const again = s.writeCorrections({ corrections: [{ ...create, id: cor(11) }] });
    expect(again.results[0]).toMatchObject({ repeat: true, repeatOf: cor(10), record: persons[0]!.id });
  });

  it("reads the owner's own Contacts person as the owner, and follows Contacts merges", async () => {
    const s = newService({ ct_sam_old: "ct_sam" });
    s.writeClaims(owner("ct_me"));
    const me = (await s.list("person", {})).items[0]!;
    const claims = proofFile("photos-trips-1");
    claims.claims[0].fields.participants = [
      { app: "contacts", kind: "person", id: "ct_me" },
      { app: "contacts", kind: "person", id: "ct_sam_old" },
    ];
    s.writeClaims(claims);
    const trip = (await s.list("trip", { from: "2025-05-01", to: "2025-05-31" })).items[0]!;
    expect(trip.fields.participants).toEqual([me.id, { app: "contacts", kind: "person", id: "ct_sam" }]);
    const bySam = await s.list("trip", { person: { app: "contacts", kind: "person", id: "ct_sam_old" } });
    expect(bySam.items.map((t) => t.id)).toEqual([trip.id]);
    expect((await s.list("trip", { person: me.id })).items.map((t) => t.id)).toEqual([trip.id]);
    // The stored claim keeps the reference as given.
    expect(s.listClaims({ scope: "photos.trips" }).items[0]!.claim.fields.participants).toContainEqual({ app: "contacts", kind: "person", id: "ct_sam_old" });
  });
});

describe("the change feed", () => {
  it("continues from a cursor", async () => {
    const s = fuse();
    const all = await s.listChanges({});
    expect(all.items.length).toBeGreaterThan(0);
    const last = all.items[all.items.length - 1]!.cursor;
    s.writeClaims(proofFile("photos-trips-2"));
    const after = await s.listChanges({ since: last });
    expect(after.items.map((c) => c.op)).toEqual(["upsert"]);
    await expect(s.listChanges({ since: "nonsense" })).rejects.toThrow(/cursor/);
  });
});

describe("SQLite query plans", () => {
  it("backs every UserService SQL lookup with an index (zero full-table scans)", () => {
    const s = newService();
    const queries: Array<[string, unknown[]]> = [
      ["SELECT partition FROM facts_claim WHERE scope = ? AND state = 'active' AND partition IS NOT ?", ["contacts.persons", null]],
      ["SELECT 1 FROM facts_write WHERE idempotency_key = ?", ["k1"]],
      ["SELECT seq, cluster_id FROM facts_claim WHERE scope = ? AND key = ?", ["contacts.persons", "p1"]],
      ["SELECT id FROM facts_record WHERE kind = 'person' AND removed = 0 ORDER BY created_at, rowid LIMIT 1", []],
      ["SELECT id FROM facts_record WHERE kind = 'person' ORDER BY created_at, rowid LIMIT 1", []],
      ["SELECT key, updated_at FROM facts_claim WHERE scope = ? AND state = 'active'", ["photos.trips"]],
      ["SELECT 1 FROM facts_correction WHERE id = ?", ["cor_1"]],
      ["SELECT 1 FROM facts_correction_alias WHERE id = ?", ["cor_1"]],
      ["SELECT body FROM facts_correction WHERE op = 'create'", []],
      ["SELECT id FROM user_person_fold WHERE key = ? ORDER BY rowid LIMIT 1", ["k1"]],
      ["SELECT 1 FROM facts_record WHERE id = ?", ["person_1"]],
    ];
    for (const [sql, params] of queries) {
      const plan = s.db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...params);
      expect(plan.length).toBeGreaterThan(0);
      for (const step of plan) {
        expect(step.detail, sql).not.toMatch(/\bSCAN\b/);
      }
      expect(plan.some((step) => /\bSEARCH\b/.test(step.detail)), sql).toBe(true);
    }
  });
});
