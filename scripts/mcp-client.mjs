// An MCP client that starts `minnex-user mcp` over stdio and calls its tools, as an assistant would.
// Usage: node scripts/mcp-client.mjs <correction.json> [<agent-correction.json>]
//   the first correction is sent again through user_corrections_write; the second is sent once, as an assistant would.
import fs from "node:fs";
import { fileURLToPath } from "node:url";
const sdk = new URL("../node_modules/.pnpm/@modelcontextprotocol+sdk@1.32.1_zod@4.6.7/node_modules/@modelcontextprotocol/sdk/dist/esm/", import.meta.url);
const { Client } = await import(new URL("client/index.js", sdk));
const { StdioClientTransport } = await import(new URL("client/stdio.js", sdk));

const bin = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const transport = new StdioClientTransport({ command: process.execPath, args: [bin, "mcp"], env: { ...process.env } });
const client = new Client({ name: "proof-client", version: "1.0.0" });
await client.connect(transport);
const { tools } = await client.listTools();
const writes = tools.filter((t) => !t.annotations?.readOnlyHint).map((t) => t.name);
console.log(`tools (${tools.length}); writes: ${writes.join(", ")}; user_claims_write served: ${tools.some((t) => t.name === "user_claims_write")}`);
console.log("instructions:", client.getInstructions());
const text = (r) => JSON.parse(r.content[0].text);
const trips = text(await client.callTool({ name: "user_trips_list", arguments: { from: "2025-05-01", to: "2025-05-31" } }));
const trip = trips.items[0];
console.log("user_trips_list:", trips.items.map((t) => `${t.id} ${t.fields.firstDay}..${t.fields.lastDay} "${t.fields.title}"`).join("; "));
const got = text(await client.callTool({ name: "user_trips_get", arguments: { id: trip.id } }));
console.log("user_trips_get: version", got.record.version, "title from", JSON.stringify(got.record.provenance.title), "firstDay from", JSON.stringify(got.record.provenance.firstDay));
if (process.argv[2] && process.argv[2] !== "-") {
  const correction = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
  const r = text(await client.callTool({ name: "user_corrections_write", arguments: { corrections: [correction] } }));
  console.log("user_corrections_write (sent again):", JSON.stringify(r.results[0]), "changeId", r.changeId);
}
if (process.argv[3]) {
  const correction = JSON.parse(fs.readFileSync(process.argv[3], "utf8"));
  const r = text(await client.callTool({ name: "user_corrections_write", arguments: { corrections: [correction] } }));
  console.log(`user_corrections_write (createdAt sent ${correction.createdAt}): stored createdAt ${r.corrections[0].createdAt},`, JSON.stringify(r.results[0]));
}
const corrections = text(await client.callTool({ name: "user_corrections_list", arguments: {} }));
console.log("user_corrections_list:", corrections.items.length, "stored:", corrections.items.map((c) => `${c.id} ${c.op} ${JSON.stringify(c.fields)}`).join("; "));
const changes = text(await client.callTool({ name: "user_changes_list", arguments: { kinds: ["trip"] } }));
console.log("user_changes_list (trips):", changes.items.map((c) => `${c.cursor} v${c.version}`).join(" "));
const bad = await client.callTool({ name: "user_trips_get", arguments: { id: "trip_nope" } });
console.log("bad input:", bad.isError, bad.content[0].text);
await client.close();
