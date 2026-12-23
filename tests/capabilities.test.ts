import { describe, expect, it } from "vitest";
import { useService } from "../src/app.js";
import { registry } from "../src/capabilities.js";
import { cor, newService, proofFile } from "./helpers.js";

describe("the capabilities", () => {
  it("serve every read and the corrections write over MCP, and claims only over HTTP and the CLI", () => {
    const ids = registry.capabilities.map((c) => c.id);
    for (const plural of ["persons", "homes", "workplaces", "places", "stays", "trips", "chapters", "milestones"]) {
      expect(ids).toContain(`user.${plural}.list`);
      expect(ids).toContain(`user.${plural}.get`);
    }
    const mcpWrites = registry.capabilities.filter((c) => c.kind === "write" && c.mcp !== false).map((c) => c.id);
    expect(mcpWrites).toEqual(["user.corrections.write"]);
    expect(registry.get("user.claims.write")?.mcp).toBe(false);
  });

  it("take a stored correction back as it was returned, with its anchors", async () => {
    const s = newService();
    useService(s);
    await registry.invoke("user.claims.write", proofFile("photos-trips-1"), { origin: "api" });
    const trip = (await s.list("trip", { from: "2025-05-01", to: "2025-05-31" })).items[0]!;
    const c = { id: cor(5), op: "set", record: trip.id, fields: { title: "Lisbon" }, app: "photos", createdAt: "2026-10-25T10:00:00Z" };
    const first = (await registry.invoke("user.corrections.write", { corrections: [c] }, { origin: "api" })) as { corrections: unknown[] };
    const again = (await registry.invoke("user.corrections.write", { corrections: first.corrections }, { origin: "agent" })) as {
      results: { repeat: boolean }[];
    };
    expect(again.results[0]!.repeat).toBe(true);
  });

  it("answer an unknown record with not_found", async () => {
    useService(newService());
    await expect(registry.invoke("user.trips.get", { id: `trip_${"0".repeat(32)}` }, { origin: "api" })).rejects.toMatchObject({ code: "not_found" });
  });
});
