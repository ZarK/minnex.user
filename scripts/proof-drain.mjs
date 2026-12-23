#!/usr/bin/env node
// The proof of W2.10: packaged copies of Minnex User started by the real client, and a newer copy that takes over.
//
//   node scripts/proof-drain.mjs --client <minnex.core>/packages/user-client/dist/index.js --old <packaged folder> --new <packaged folder>
//
// The packaged folders come from scripts/package.mjs (an older and a newer version). Every Minnex folder must point to
// a scratch folder: MINNEX_HOME, MINNEX_ARCHIVE_HOME, MINNEX_APPS_DIR, MINNEX_USER_HOME, MINNEX_SERVICES_DIR, and the state
// folder (LOCALAPPDATA on Windows, XDG_STATE_HOME elsewhere). The run:
//   1. installs the older copy into the services folder, as an app installer does (W2.9);
//   2. ensureUser() starts it, and three producers write claims that fuse into one trip; the person corrects it;
//   3. while the first client sends 40 more corrections one after another, the newer copy is installed and a second
//      ensureUser() (as another app would) finds it: the older copy drains and the newer one takes over at once;
//   4. every correction is stored exactly once, the older process ends, and the data and the change feed continue in
//      the newer copy, also for its own CLI;
//   5. a drain while a call is in flight: the copy answers 202 with held 1, GET /health says draining, a new call gets
//      503 draining and the client sends it to a copy that the launcher starts again, the held call still ends and is
//      stored, and then the drained process ends.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { values } = parseArgs({ options: { client: { type: "string" }, old: { type: "string" }, new: { type: "string" } } });
// On macOS the state, log and cache folders are under HOME, so HOME moves too; on Linux they follow XDG_* or HOME.
const platformVars = process.platform === "win32" ? ["LOCALAPPDATA"] : process.platform === "darwin" ? ["HOME"] : ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "HOME"];
const scratchVars = ["MINNEX_HOME", "MINNEX_ARCHIVE_HOME", "MINNEX_APPS_DIR", "MINNEX_USER_HOME", "MINNEX_SERVICES_DIR", ...platformVars];
for (const name of scratchVars) {
  if (!process.env[name]) {
    console.error(`Set ${name} to a scratch folder first: ${scratchVars.join(", ")}.`);
    process.exit(2);
  }
}
if (process.platform !== "win32" && path.resolve(process.env.HOME) === path.resolve(os.userInfo().homedir)) {
  console.error(`HOME is the account's real home folder (${os.userInfo().homedir}). Set it to a scratch folder first.`);
  process.exit(2);
}
if (!fs.existsSync(process.env.MINNEX_USER_HOME)) {
  console.error(`The folder MINNEX_USER_HOME (${process.env.MINNEX_USER_HOME}) is missing. Make it first.`);
  process.exit(2);
}
if (!values.client || !values.old || !values.new) {
  console.error("Usage: node scripts/proof-drain.mjs --client <user-client dist/index.js> --old <packaged folder> --new <packaged folder>");
  process.exit(2);
}
const { ensureUser } = await import(pathToFileURL(path.resolve(values.client)).href);

const step = (title) => console.log(`\n=== ${title}`);
const check = (ok, what) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) process.exitCode = 1;
};
const proof = (name) => JSON.parse(fs.readFileSync(path.join(repo, "scripts", "proof", `${name}.json`), "utf8"));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const corId = () => `cor_${Date.now().toString(16).padStart(12, "0")}7${randomBytes(9).toString("hex").slice(0, 3)}${"89ab"[randomBytes(1)[0] % 4]}${randomBytes(8).toString("hex").slice(0, 15)}`;
/** Waits at most 10 s for a process to end; the time it took, or null. */
const ended = async (pid) => {
  const t0 = Date.now();
  for (let i = 0; i < 200 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50));
  return alive(pid) ? null : Date.now() - t0;
};
const log = (line) => console.log(`  launcher: ${line}`);

function install(folder) {
  const service = JSON.parse(fs.readFileSync(path.join(folder, "service.json"), "utf8"));
  const servicesDir = process.env.MINNEX_SERVICES_DIR;
  fs.mkdirSync(servicesDir, { recursive: true });
  const to = path.join(servicesDir, "user");
  const stamp = `${process.pid}-${Date.now()}`;
  const stage = path.join(servicesDir, `.user.stage-${stamp}`);
  fs.cpSync(folder, stage, { recursive: true, verbatimSymlinks: true });
  if (fs.existsSync(to)) {
    fs.renameSync(to, path.join(servicesDir, `.user.draining-${stamp}`));
  }
  fs.renameSync(stage, to);
  console.log(`installed ${service.app} ${service.version} into ${to} (command ${service.command} ${service.args.join(" ")})`);
  return { ...service, folder: to };
}

step("1. the older packaged copy goes into the services folder");
const older = install(path.resolve(values.old));

step("2. ensureUser() from @tjalve/minnex-user-client starts it");
const user = await ensureUser({ log });
const first = user.launch;
console.log(`action ${first.action}; started ${first.started?.version} from ${first.started?.source}: ${first.started?.command}`);
console.log(`app record: version ${first.record.version}, pid ${first.record.running.pid}, ${first.record.running.url}, executable ${first.record.executable}`);
console.log(`GET /health: ${JSON.stringify(await user.getHealth())}`);
check(first.action === "started" && first.started?.source === "services" && first.record.version === older.version, "the packaged older copy started from the services folder");
const pid1 = first.record.running.pid;

for (const f of ["photos-trips-1", "finance-trips-1", "health-trips-1"]) {
  const body = proof(f);
  const r = await user.claimsWrite(body);
  console.log(`claims ${body.scope} generation ${body.generation}: ${r.summary}`);
}
const trips = await user.tripsList({ from: "2025-05-01", to: "2025-05-31" });
const trip = trips.items[0];
console.log(`fused trip ${trip.id}: ${trip.fields.title}, ${trip.fields.firstDay} to ${trip.fields.lastDay}, from ${[...new Set(trip.claims.map((c) => c.scope))].join(", ")}`);
let at = Date.parse("2026-10-26T08:00:00Z");
const nextAt = () => new Date((at += 1000)).toISOString().replace(/\.\d{3}Z$/, "Z");
const firstCorrection = await user.correctionsWrite({ corrections: [{ id: corId(), op: "set", record: trip.id, fields: { title: "Lisbon and Sintra" }, app: "photos", createdAt: nextAt() }] });
console.log(`correction: ${firstCorrection.summary}`);
const feedBefore = (await user.changesList({})).items.at(-1).cursor;
console.log(`change feed at ${feedBefore}`);

step("3. 40 corrections from the first client while the newer copy is installed and takes over");
const sent = [];
const answers = [];
let takeover;
for (let i = 1; i <= 40; i++) {
  const c = { id: corId(), op: "set", record: trip.id, fields: { title: `Lisbon, take ${i}` }, app: "photos", createdAt: nextAt() };
  sent.push(c);
  if (i === 10) {
    const newer = install(path.resolve(values.new));
    // Another app starts: its launcher finds the newer installed copy.
    const second = await ensureUser({ log });
    takeover = second.launch;
    console.log(`second ensureUser(): action ${takeover.action}; drained ${JSON.stringify(takeover.drained)}; started ${takeover.started?.version} from ${takeover.started?.source}`);
    console.log(`app record now: version ${takeover.record.version}, pid ${takeover.record.running.pid}, ${takeover.record.running.url}`);
    check(takeover.action === "took-over" && takeover.drained?.pid === pid1 && takeover.record.version === newer.version, "the newer copy took over from the older one at once");
  }
  const r = await user.correctionsWrite({ corrections: [c] });
  answers.push(r.results[0]);
}
const stored = answers.filter((a) => a.status === "applied" && !a.repeat).length;
console.log(`answers: ${stored} applied, ${answers.length - stored} other (${[...new Set(answers.map((a) => a.status))].join(", ")})`);
check(stored === 40, "every one of the 40 corrections was applied once, across the takeover");

step("4. the older copy ends; the data and the change feed continue in the newer copy");
const gone1 = await ended(pid1);
check(gone1 !== null, `the older process ${pid1} has ended (${gone1} ms after the last check)`);
const health = await user.getHealth();
console.log(`the first client now reaches: ${JSON.stringify(health)}`);
check(health.version === takeover.record.version, "the first client follows the newer copy");
const all = await user.correctionsList({ record: trip.id });
const ids = new Set(all.items.map((c) => c.id));
check(all.items.length === 41 && sent.every((c) => ids.has(c.id)), `the newer copy has all 41 corrections of the trip, each once (${all.items.length})`);
const after = await user.tripsGet({ id: trip.id });
console.log(`trip ${after.record.id}: title "${after.record.fields.title}" (corrected: ${after.record.corrected.join(", ")}), version ${after.record.version}`);
check(after.record.fields.title === "Lisbon, take 40", "the last correction wins");
const feed = await user.changesList({ since: feedBefore });
console.log(`changes since ${feedBefore}: ${feed.items.length}, the last at ${feed.items.at(-1)?.cursor}`);
check(feed.items.length > 0, "the change feed continues from the cursor of the older copy");

const cli = spawnSync(path.join(takeover.started.command), ["app/dist/bin.js", "trips", "--from", "2025-05-01", "--to", "2025-05-31"], { cwd: path.dirname(takeover.started.command), encoding: "utf8" });
console.log(`the CLI of the newer copy (${path.basename(takeover.started.command)} app/dist/bin.js trips):\n${cli.stdout.trim()}`);
check(cli.status === 0 && cli.stdout.includes("Lisbon, take 40"), "the newer copy's CLI reads the same data through the running service");
step("5. a drain while a call is in flight");
const running = JSON.parse(fs.readFileSync(path.join(process.env.MINNEX_APPS_DIR, "user.json"), "utf8")).running;
const token = fs.readFileSync(running.tokenFile, "utf8").trim();
const url = new URL(running.url);
/** One HTTP call to the copy of the record; with partial, the body is sent in two parts, the second after 3 s. */
const raw = (method, p, body, partial = false) =>
  new Promise((resolve, reject) => {
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json", ...(body ? { "content-length": Buffer.byteLength(body) } : {}) };
    const req = http.request({ host: url.hostname, port: url.port, method, path: p, headers }, (res) => {
      let text = "";
      res.on("data", (d) => (text += d)).on("end", () => resolve({ status: res.statusCode, body: text }));
    });
    req.on("error", reject);
    if (!partial) return req.end(body);
    req.write(body.slice(0, 20));
    setTimeout(() => req.end(body.slice(20)), 3000);
  });
const slowCorrection = { id: corId(), op: "set", record: trip.id, fields: { title: "Lisbon, sent slowly" }, app: "photos", createdAt: nextAt() };
const slowAnswer = raw("POST", "/api/v1/user.corrections.write", JSON.stringify({ corrections: [slowCorrection] }), true);
await new Promise((r) => setTimeout(r, 300));
const drainAnswer = await raw("POST", "/v1/drain");
console.log(`POST /v1/drain to pid ${running.pid}: ${drainAnswer.status} ${drainAnswer.body}`);
check(drainAnswer.status === 202 && JSON.parse(drainAnswer.body).held === 1, "the copy drains and holds the call in flight");
const draining = await raw("GET", "/health");
console.log(`GET /health: ${draining.body}`);
check(JSON.parse(draining.body).status === "draining", "GET /health says draining");
const refused = await raw("POST", "/api/v1/user.trips.list", "{}");
console.log(`a new call: ${refused.status} ${refused.body}`);
check(refused.status === 503 && JSON.parse(refused.body).error.code === "draining", "a new call is refused with 503 draining before any work");
const viaClient = await user.tripsList({ from: "2025-05-01", to: "2025-05-31" });
const restarted = JSON.parse(fs.readFileSync(path.join(process.env.MINNEX_APPS_DIR, "user.json"), "utf8")).running;
console.log(`the client's call went to pid ${restarted.pid} (${viaClient.items.length} trip); the draining pid ${running.pid} is ${alive(running.pid) ? "still alive" : "gone"}`);
check(restarted.pid !== running.pid && viaClient.items.length === 1, "the client got 503 draining and sent its call to a copy that the launcher started again");
const slow = await slowAnswer;
console.log(`the held call ends: ${slow.status} ${JSON.parse(slow.body).summary}`);
check(slow.status === 200, "the held call ends normally in the draining copy");
const gone2 = await ended(running.pid);
check(gone2 !== null && gone2 < 2000, `the drained process ${running.pid} has ended at once after its held call (${gone2} ms)`);
const finalList = await user.correctionsList({ record: trip.id });
check(finalList.items.length === 42 && finalList.items.some((c) => c.id === slowCorrection.id), `the held correction is stored too (${finalList.items.length} corrections)`);
console.log(process.exitCode ? "\nThe proof FAILED." : "\nThe proof passed.");
