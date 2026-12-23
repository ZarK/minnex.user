import fs from "node:fs";
import path from "node:path";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { appLockPath } from "@tjalve/minnex-storage";
import { readAppRecord, readTokenFile } from "@tjalve/minnex-surfaces";
import { afterEach, describe, expect, it } from "vitest";
import { paths } from "../src/app.js";
import { DEFAULT_DRAIN_SECONDS, DrainGate, drainSeconds } from "../src/drain.js";
import { serve } from "../src/serve.js";

const TOKEN = "t".repeat(43);

async function request(port: number, method: string, path: string, token: string | null = TOKEN): Promise<{ status: number; body: any }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: token ? { authorization: `Bearer ${token}` } : {} });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

/** A server whose /slow answers when release() is called, behind a DrainGate. */
async function gated() {
  const waiting: Array<() => void> = [];
  const events: string[] = [];
  const server: Server = createServer((req, res) => {
    const reply = () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ path: req.url }));
    };
    if (req.url === "/slow") waiting.push(reply);
    else reply();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const gate = new DrainGate({
    app: "user",
    name: "Minnex User",
    version: "0.8.0",
    pid: 4242,
    port: () => port,
    token: TOKEN,
    releaseLock: async () => void events.push("lock released"),
    started: () => events.push("started"),
    drained: () => events.push("drained"),
  });
  gate.install(server);
  return { server, port, gate, events, release: () => waiting.splice(0).forEach((f) => f()) };
}

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

describe("POST /v1/drain", () => {
  it("answers 202, gives up the lock, refuses new work with 503 draining, and ends when nothing is held", async () => {
    const g = await gated();
    servers.push(g.server);
    expect((await request(g.port, "GET", "/api/v1/user.trips.list")).body).toEqual({ path: "/api/v1/user.trips.list" });

    const slow = request(g.port, "GET", "/slow");
    await new Promise((r) => setTimeout(r, 50));
    expect(g.gate.held).toBe(1);

    const drain = await request(g.port, "POST", "/v1/drain");
    expect(drain.status).toBe(202);
    expect(drain.body).toEqual({ draining: true, pid: 4242, version: "0.8.0", held: 1 });
    expect(g.events).toEqual(["started", "lock released"]);

    const health = await request(g.port, "GET", "/health", null);
    expect(health).toEqual({ status: 200, body: { status: "draining", app: "user", version: "0.8.0" } });
    const refused = await request(g.port, "POST", "/api/v1/user.corrections.write");
    expect(refused.status).toBe(503);
    expect(refused.body.error.code).toBe("draining");

    // A repeated drain gets the same answer and does not release twice.
    expect((await request(g.port, "POST", "/v1/drain")).status).toBe(202);
    expect(g.events).toEqual(["started", "lock released"]);

    // The held call still ends normally; then the drain is over.
    g.release();
    expect((await slow).body).toEqual({ path: "/slow" });
    await new Promise((r) => setTimeout(r, 20));
    expect(g.events).toEqual(["started", "lock released", "drained"]);
  });

  it("needs the token and the Host of this launch, and POST", async () => {
    const g = await gated();
    servers.push(g.server);
    expect((await request(g.port, "POST", "/v1/drain", null)).status).toBe(401);
    expect((await request(g.port, "POST", "/v1/drain", "x".repeat(43))).status).toBe(401);
    expect((await request(g.port, "GET", "/v1/drain")).status).toBe(405);
    expect(g.gate.draining).toBe(false);
    expect((await request(g.port, "GET", "/health", null)).body).toEqual({ path: "/health" });
  });

  it("reads the drain time", () => {
    expect(drainSeconds(undefined)).toBe(DEFAULT_DRAIN_SECONDS);
    expect(drainSeconds("5")).toBe(5);
    expect(() => drainSeconds("0")).toThrow(/at least 1/);
    expect(() => drainSeconds("soon")).toThrow(/whole seconds/);
  });
});

describe("serve with a drain", () => {
  it("leaves the app record to the newer copy and gives up the app lock", async () => {
    const lines: string[] = [];
    const done = serve({ idle: 0, drain: 5, out: (s) => lines.push(s) });
    let record = await readAppRecord("user");
    for (let i = 0; i < 100 && !record?.running; i++) {
      await new Promise((r) => setTimeout(r, 50));
      record = await readAppRecord("user");
    }
    expect(record?.running?.pid).toBe(process.pid);
    // The record's MCP command is the running program with the absolute path of bin.js, not a name on PATH.
    expect(record?.mcp.command).toBe(process.execPath);
    expect(path.isAbsolute(record!.mcp.args[0]!)).toBe(true);
    expect(record?.mcp.args.slice(-1)).toEqual(["mcp"]);
    const p = paths();
    const lockFile = appLockPath({ app: "user", data: p.data, state: p.state });
    expect(fs.existsSync(lockFile)).toBe(true);

    const url = record!.running!.url!;
    const token = await readTokenFile(record!.running!.tokenFile!);
    const answer = await fetch(`${url}/v1/drain`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
    expect(answer.status).toBe(202);
    expect(await done).toBe(0);
    expect(lines.at(-1)).toMatch(/drained: a newer copy took over/);
    expect(fs.existsSync(lockFile)).toBe(false);
    // A stopped copy sets running to null; a drained one leaves the record as it is, for the newer copy.
    expect((await readAppRecord("user"))?.running?.pid).toBe(process.pid);
  });
});
