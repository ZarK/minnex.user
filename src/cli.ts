/**
 * minnex-user: the commands of the surfaces contract (mcp, call, capabilities, about, open, doctor) and commands for
 * people: serve, claims, correct, corrections, changes, show, and one list command per kind (trips, stays, ...).
 * Each command for people is a capability call, so it goes to the running service when one runs.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { parseArgs } from "node:util";
import { AppLockedError, acquireAppLock, appLockPath, type MinnexPaths } from "@tjalve/minnex-storage";
import { SurfaceError, discover, errorBody, invokeAnywhere, runCli, type CliOptions } from "@tjalve/minnex-surfaces";
import { LICENSE, NAME, VERSION, paths, setDataFlag } from "./app.js";
import { registry } from "./capabilities.js";
import { KINDS } from "./hub.js";
import { drainSeconds } from "./drain.js";
import { idleSeconds, serve } from "./serve.js";
import { INSTRUCTIONS } from "./instructions.js";

export const NOTICES = `${NAME} ${VERSION} is free software under the GNU Affero General Public License, version 3 or later.

Third-party software:
- zod 4.6.7, MIT License
- @modelcontextprotocol/sdk 1.32.1, MIT License
- @tjalve/minnex-facts, -schema, -sqlite, -storage, -surfaces (minnex.core), MIT License`;

const PLURALS = new Set(KINDS.map((k) => k.plural));
const EXTRA = new Set(["serve", "claims", "correct", "corrections", "changes", "show", ...PLURALS]);

const HELP = `
Commands for people:
  minnex-user serve [--idle-exit <seconds>] [--drain-timeout-seconds <seconds>]
                                                Run Minnex User: the HTTP API on 127.0.0.1. It stops after the idle
                                                time without a call (default 600; 0 never), or with Ctrl+C. When a
                                                newer copy takes over (POST /v1/drain), it finishes its calls and
                                                stops, at the latest after the drain time (default 60).
  minnex-user claims write <file.json | -> [--dry-run]
                                                Write a producer's claims: { scope, claims, generation }.
  minnex-user claims list <scope>               The claims of a scope, for example photos.trips.
  minnex-user trips | stays | places | homes | workplaces | persons | chapters | milestones
              [--from <date>] [--to <date>] [--person <id>] [--review] [--rejected]
                                                List records, with the apps that gave them.
  minnex-user show <record-id>                  One record: every field with the claims or correction that gave
                                                it, the alternatives that lost, and the sources.
  minnex-user correct <record-id> --set <field>=<value>... | --clear <field>... | --reject | --restore
              [--id <cor_...>] [--at <time>] [--app <app>]
                                                Correct a record. A value is JSON, or else text. --id sends a
                                                correction again (User applies each id once).
  minnex-user corrections write <file.json | -> Write { corrections: [...] } as an app sends them.
  minnex-user corrections [--record <id>]       The corrections, in the order they apply.
  minnex-user corrections export --out <file.jsonl>
                                                Write every correction as JSON Lines.
  minnex-user changes [--since <cursor>] [--kinds trip,stay]
                                                The change feed.
Every command takes --json, and --data <folder> for another data folder.`;

type Io = { out: (s: string) => void; err: (s: string) => void };
const io: Io = { out: (s) => process.stdout.write(s + "\n"), err: (s) => process.stderr.write(s + "\n") };

function options(): CliOptions {
  return { registry, license: LICENSE, notices: NOTICES, paths: paths(), mcp: { instructions: INSTRUCTIONS } };
}

/** Takes --data <dir> out of the arguments. */
function takeDataFlag(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--data") {
      setDataFlag(argv[++i]);
      continue;
    }
    if (a.startsWith("--data=")) {
      setDataFlag(a.slice("--data=".length));
      continue;
    }
    out.push(a);
  }
  return out;
}

/**
 * True when a Minnex User runs, but with another data folder than this command's (--data, MINNEX_USER_HOME): its app
 * record says it runs, and the lock of this data folder is not its process.
 */
async function runsElsewhere(p: MinnexPaths): Promise<boolean> {
  let found;
  try {
    found = await discover("user");
  } catch {
    return false;
  }
  const pid = found.record?.running?.pid;
  if (found.state !== "running" || pid === undefined) return false;
  try {
    const lock = JSON.parse(await fs.promises.readFile(appLockPath({ app: "user", data: p.data, state: p.state }), "utf8")) as { pid?: number };
    return lock.pid !== pid;
  } catch {
    return true;
  }
}

/**
 * Runs a capability: through the running service when it serves this data folder, else in this process under the
 * app lock of this data folder, so that --data never writes into another folder's database.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function call(id: string, input: unknown): Promise<Record<string, any>> {
  const opts = options();
  const p = opts.paths!;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (!(await runsElsewhere(p))) return invokeAnywhere(opts, id, input, "cli") as Promise<Record<string, any>>;
  let lock;
  try {
    lock = await acquireAppLock({ app: "user", data: p.data, state: p.state });
  } catch (error) {
    if (error instanceof AppLockedError) throw new SurfaceError("unavailable", error.message);
    throw error;
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (await registry.invoke(id, input, { origin: "cli" })) as Record<string, any>;
  } finally {
    await lock.release();
  }
}

class Usage extends Error {}

function readJson(file: string): unknown {
  const text = file === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(file, "utf8");
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Usage(`${file} is not JSON: ${(error as Error).message}`);
  }
}

/** A new correction id: cor_ and a UUID v7 without its dashes (time first, then random). */
export function newCorrectionId(now = Date.now()): string {
  const bytes = randomBytes(16);
  bytes.writeUIntBE(now, 0, 6);
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  return `cor_${bytes.toString("hex")}`;
}

function parseValue(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

type Origin = { scope?: string; partition?: string; key?: string; correction?: string };
function origin(o: Origin): string {
  if (o.correction) return `correction ${o.correction}`;
  return `${o.scope}${o.partition ? `/${o.partition}` : ""}:${o.key}`;
}

function short(v: unknown): string {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > 90 ? `${s.slice(0, 87)}...` : s;
}

/** Which apps gave a record's fields, for a one-line list. */
function apps(r: Record<string, any>): string {
  const set = new Set<string>();
  for (const origins of Object.values(r.provenance ?? {}) as Origin[][]) for (const o of origins) set.add(o.correction ? "you" : o.scope!.split(".")[0]!);
  return [...set].join(", ");
}

function span(r: Record<string, any>): string {
  const f = r.fields;
  if (f.firstDay) return `${f.firstDay} to ${f.lastDay}`;
  if (f.arrival) return `${f.arrival} to ${f.departure}`;
  if (f.from) return `${f.from}${f.to ? ` to ${f.to}` : ""}`;
  if (f.date) return f.date;
  return "";
}

function printRecord(r: Record<string, any>): void {
  io.out(`${r.id}  ${r.kind}  version ${r.version}  ${r.state}  ${r.origin}  confidence ${r.confidence}${r.review ? `  review: ${(r.reviewReasons ?? []).join(", ")}` : ""}`);
  const prov = (r.provenance ?? {}) as Record<string, Origin[]>;
  for (const [name, value] of Object.entries(r.fields as Record<string, unknown>)) {
    const corrected = (r.corrected ?? []).includes(name) ? " (corrected)" : "";
    if (Array.isArray(value)) {
      io.out(`  ${name}${corrected}:`);
      value.forEach((v, i) => io.out(`    [${i}] ${short(v)}   <- ${(prov[`${name}/${i}`] ?? prov[name] ?? []).map(origin).join(", ")}`));
    } else {
      io.out(`  ${name}${corrected}: ${short(value)}   <- ${(prov[name] ?? []).map(origin).join(", ")}`);
    }
  }
  const alts = Object.entries((r.alternatives ?? {}) as Record<string, Array<{ value: unknown; from: Origin[]; reason: string }>>);
  if (alts.length) {
    io.out("  alternatives:");
    for (const [name, list] of alts) for (const a of list) io.out(`    ${name}: ${short(a.value)} (${a.reason}) <- ${a.from.map(origin).join(", ")}`);
  }
  io.out(`  claims: ${(r.claims as Origin[]).map(origin).join(", ") || "none"}`);
  io.out(`  sources: ${(r.sources as Array<{ app: string; kind: string; id: string }>).map((s) => `${s.app}/${s.kind}/${s.id}`).join(", ") || "none"}`);
}

function printResults(result: Record<string, any>): void {
  io.out(result.summary);
  result.results.forEach((x: Record<string, any>, i: number) => {
    const c = result.corrections[i];
    io.out(
      `  ${x.id}  ${c.op}  ${x.status}${x.repeat ? " (repeat" + (x.repeatOf ? ` of ${x.repeatOf}` : "") + ")" : ""}${x.record ? `  ${x.record} version ${x.version} ${x.state}` : ""}` +
        `${x.overridden ? `  overridden: ${x.overridden.join(", ")}` : ""}${x.reason ? `  ${x.reason.code}: ${x.reason.message}` : ""}`,
    );
  });
}

async function extra(command: string, argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      json: { type: "boolean" },
      "dry-run": { type: "boolean" },
      "idle-exit": { type: "string" },
      "drain-timeout-seconds": { type: "string" },
      from: { type: "string" },
      to: { type: "string" },
      person: { type: "string" },
      review: { type: "boolean" },
      rejected: { type: "boolean" },
      limit: { type: "string" },
      set: { type: "string", multiple: true },
      clear: { type: "string", multiple: true },
      reject: { type: "boolean" },
      restore: { type: "boolean" },
      id: { type: "string" },
      at: { type: "string" },
      app: { type: "string" },
      record: { type: "string" },
      out: { type: "string" },
      since: { type: "string" },
      kinds: { type: "string" },
    },
  });
  const json = values.json === true;
  const print = (result: unknown, human: () => void) => (json ? io.out(JSON.stringify(result, null, 2)) : human());

  if (PLURALS.has(command)) {
    const person = values.person === undefined ? undefined : values.person.startsWith("{") ? parseValue(values.person) : values.person;
    const result = await call(`user.${command}.list`, {
      ...(values.from ? { from: values.from } : {}),
      ...(values.to ? { to: values.to } : {}),
      ...(person !== undefined ? { person } : {}),
      ...(values.review ? { review: true } : {}),
      ...(values.rejected ? { includeRejected: true } : {}),
      limit: values.limit ? Number(values.limit) : 100,
    });
    print(result, () => {
      for (const r of result.items) {
        const title = r.fields.title ?? r.fields.name ?? r.fields.label ?? r.fields.address ?? r.fields.town ?? "";
        io.out(`${r.id}  ${span(r).padEnd(23)} ${title}${r.state === "rejected" ? "  (rejected)" : ""}${r.review ? "  (review)" : ""}  from ${apps(r)}`);
      }
      if (result.items.length === 0) io.out(`No ${command}.`);
    });
    return 0;
  }

  switch (command) {
    case "serve": {
      let idle: number;
      let drain: number;
      try {
        idle = idleSeconds(values["idle-exit"]);
        drain = drainSeconds(values["drain-timeout-seconds"]);
      } catch (error) {
        throw new Usage((error as Error).message);
      }
      return serve({ idle, drain, out: io.out });
    }
    case "claims": {
      const [sub, arg] = positionals;
      if (sub === "write") {
        if (!arg) throw new Usage("Name the claims file, or - for standard input.");
        const input = readJson(arg) as Record<string, unknown>;
        const result = await call("user.claims.write", { ...input, ...(values["dry-run"] ? { dryRun: true } : {}) });
        print(result, () => {
          io.out(`${result.summary}${result.changeId ? ` (${result.changeId})` : ""}`);
          for (const r of result.records) io.out(`  ${r.key} -> ${r.id}`);
        });
        return 0;
      }
      if (sub === "list") {
        if (!arg) throw new Usage("Name the scope, for example photos.trips.");
        const result = await call("user.claims.list", { scope: arg, limit: 5000 });
        print(result, () => {
          for (const c of result.items) io.out(`${c.claim.key}  generation ${c.claim.generation}  confidence ${c.claim.confidence}  -> ${c.record}  (${c.writtenAt})`);
          if (result.items.length === 0) io.out(`No claims in ${arg}.`);
        });
        return 0;
      }
      throw new Usage("Say claims write <file> or claims list <scope>.");
    }
    case "show": {
      const id = positionals[0];
      if (!id) throw new Usage("Name the record.");
      const kind = /^([a-z]+)_/.exec(id)?.[1];
      const k = KINDS.find((x) => x.kind === kind);
      if (!k) throw new Usage(`${id} is not a record id of Minnex User.`);
      const result = await call(`user.${k.plural}.get`, { id });
      print(result, () => printRecord(result.record));
      return 0;
    }
    case "correct": {
      const record = positionals[0];
      if (!record) throw new Usage("Name the record.");
      const base = {
        id: values.id ?? newCorrectionId(),
        app: values.app ?? "user",
        createdAt: values.at ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
        record,
      };
      let c: Record<string, unknown>;
      if (values.set?.length) {
        const fields: Record<string, unknown> = {};
        for (const pair of values.set) {
          const eq = pair.indexOf("=");
          if (eq < 1) throw new Usage(`--set takes <field>=<value>, not '${pair}'.`);
          fields[pair.slice(0, eq)] = parseValue(pair.slice(eq + 1));
        }
        c = { ...base, op: "set", fields };
      } else if (values.clear?.length) c = { ...base, op: "clear", names: values.clear };
      else if (values.reject) c = { ...base, op: "reject" };
      else if (values.restore) c = { ...base, op: "restore" };
      else throw new Usage("Say --set, --clear, --reject or --restore.");
      const result = await call("user.corrections.write", { corrections: [c], ...(values["dry-run"] ? { dryRun: true } : {}) });
      print(result, () => printResults(result));
      return 0;
    }
    case "corrections": {
      const [sub, arg] = positionals;
      if (sub === "write") {
        if (!arg) throw new Usage("Name the corrections file, or - for standard input.");
        const input = readJson(arg) as Record<string, unknown>;
        const result = await call("user.corrections.write", { ...input, ...(values["dry-run"] ? { dryRun: true } : {}) });
        print(result, () => printResults(result));
        return 0;
      }
      const all: Record<string, any>[] = [];
      for (let cursor: string | undefined; ; ) {
        const page = await call("user.corrections.list", { ...(values.record ? { record: values.record } : {}), limit: 5000, ...(cursor ? { cursor } : {}) });
        all.push(...page.items);
        if (!page.next) break;
        cursor = page.next;
      }
      if (sub === "export") {
        if (!values.out) throw new Usage("Name the file to write with --out.");
        if (fs.existsSync(values.out)) throw new Usage(`${values.out} exists; export does not overwrite files.`);
        fs.writeFileSync(values.out, all.map((c) => JSON.stringify(c) + "\n").join(""), { flag: "wx" });
        print({ file: values.out, corrections: all.length }, () => io.out(`Wrote ${all.length} corrections to ${values.out}.`));
        return 0;
      }
      if (sub !== undefined) throw new Usage("Say corrections, corrections write <file> or corrections export --out <file>.");
      print({ items: all }, () => {
        for (const c of all) io.out(`${c.id}  ${c.createdAt}  ${c.app}  ${c.op}  ${c.record ?? c.records?.join(" + ") ?? c.kind}${c.fields ? `  ${short(c.fields)}` : ""}${c.names ? `  ${c.names.join(", ")}` : ""}`);
        if (all.length === 0) io.out("No corrections.");
      });
      return 0;
    }
    case "changes": {
      const result = await call("user.changes.list", {
        ...(values.since ? { since: values.since } : {}),
        ...(values.kinds ? { kinds: values.kinds.split(",") } : {}),
        limit: values.limit ? Number(values.limit) : 500,
      });
      print(result, () => {
        for (const c of result.items) io.out(`${c.cursor}  ${c.at}  ${c.op.padEnd(6)} ${c.id}  version ${c.version}${c.mergedInto ? `  merged into ${c.mergedInto}` : ""}`);
        io.out(`next: ${result.next ?? "none; you have every change"}${result.items.length ? `  (last cursor ${result.items[result.items.length - 1].cursor})` : ""}`);
      });
      return 0;
    }
  }
  return 2;
}

export async function main(argv: string[]): Promise<number> {
  const args = takeDataFlag(argv);
  const command = args.find((a) => !a.startsWith("-"));
  if (args.includes("--help") || args.includes("-h") || command === "help" || command === undefined) {
    const code = await runCli(["--help"], options());
    io.out(HELP);
    return command === undefined && !args.includes("--help") && !args.includes("-h") ? 2 : code;
  }
  if (!EXTRA.has(command)) return runCli(args, options());
  const rest = args.slice(args.indexOf(command) + 1);
  try {
    return await extra(command, rest);
  } catch (error) {
    if (error instanceof Usage || (error as { code?: string }).code?.startsWith?.("ERR_PARSE_ARGS")) {
      io.err(`${(error as Error).message}\n${HELP}`);
      return 2;
    }
    const { body } = errorBody(error);
    if (rest.includes("--json")) io.out(JSON.stringify(body, null, 2));
    else io.err(body.error.message + (body.error.hint ? ` ${body.error.hint}` : ""));
    return 1;
  }
}
