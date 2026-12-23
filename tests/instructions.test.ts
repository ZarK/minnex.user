import { describe, expect, it } from "vitest";
import { registry } from "../src/capabilities.js";
import { INSTRUCTIONS } from "../src/instructions.js";

const FORBIDDEN = /\b(database|folder|path|MCP|server|token|schema|daemon|pipeline|archive root)\b/i;

describe("what a model reads about this part", () => {
  it("says what the part holds and which questions go to it, in plain words", () => {
    expect(INSTRUCTIONS.startsWith("About you holds")).toBe(true);
    expect(INSTRUCTIONS).toContain("Minnex");
    expect(INSTRUCTIONS).toContain("Ask it");
    expect(INSTRUCTIONS).not.toMatch(FORBIDDEN);
    expect(INSTRUCTIONS.length).toBeLessThan(1200);
  });

  it("leaves the setup actions out of the tools of a model", () => {
    const byId = new Map(registry.capabilities.map((c) => [c.id, c]));
    for (const id of ["user.claims.write"]) expect(byId.get(id)?.mcp, id).toBe(false);
    for (const id of ["user.homes.list"]) {
      expect(byId.get(id), id).toBeDefined();
      expect(byId.get(id)?.mcp, id).not.toBe(false);
    }
  });
});
