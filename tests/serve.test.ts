import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DataFolderError, minnexPaths } from "@tjalve/minnex-storage";
import {
  APP_RECORD_FORMAT,
  SurfaceError,
  parseAppRecord,
  readAppRecord,
  readTokenFile,
  type AppRecord,
} from "@tjalve/minnex-surfaces";
import { afterEach, describe, expect, it } from "vitest";
import { VERSION } from "../src/app.js";
import { newCorrectionId } from "../src/cli.js";
import { openUser, userPaths } from "../src/db.js";
import { DEFAULT_IDLE_SECONDS, IdleWatch, idleSeconds, mcpCommand, serve, serveArgs } from "../src/serve.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST_BIN = path.join(REPO, "dist", "bin.js");

const tempDirs: string[] = [];
const spawned: ChildProcess[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeScratchEnv(scratch: string, extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    MINNEX_HOME: path.join(scratch, "home"),
    MINNEX_ARCHIVE_HOME: path.join(scratch, "archive"),
    MINNEX_APPS_DIR: path.join(scratch, "apps"),
    MINNEX_PACKS_DIR: path.join(scratch, "packs"),
    MINNEX_LOCAL_ROOT: path.join(scratch, "local-root"),
    MINNEX_SERVICES_DIR: path.join(scratch, "services"),
    LOCALAPPDATA: path.join(scratch, "localappdata"),
    XDG_DATA_HOME: path.join(scratch, "xdg-data"),
    XDG_STATE_HOME: path.join(scratch, "xdg-state"),
    XDG_CACHE_HOME: path.join(scratch, "xdg-cache"),
    HOME: path.join(scratch, "userhome"),
    USERPROFILE: path.join(scratch, "userhome"),
  };
  delete env.MINNEX_USER_HOME;
  delete env.MINNEX_USER_IDLE_EXIT;
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

interface SpawnedServe {
  child: ChildProcess;
  stdout: () => string;
  stderr: () => string;
  exit: Promise<number | null>;
}

function startServeProcess(command: string, args: string[], env: NodeJS.ProcessEnv): SpawnedServe {
  const child = spawn(command, args, { cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  spawned.push(child);
  let out = "";
  let err = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    out += chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    err += chunk.toString("utf8");
  });
  const exit = new Promise<number | null>((resolve) => {
    child.once("exit", (code) => resolve(code));
  });
  return { child, stdout: () => out, stderr: () => err, exit };
}

async function waitForRunningRecord(appsDir: string, proc: SpawnedServe): Promise<AppRecord> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (proc.child.exitCode !== null) {
      throw new Error(`serve exited early with code ${proc.child.exitCode}\nstdout: ${proc.stdout()}\nstderr: ${proc.stderr()}`);
    }
    const record = await readAppRecord("user", { apps: appsDir });
    if (record?.running?.pid === proc.child.pid) return record;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for user.json for pid ${proc.child.pid}\nstdout: ${proc.stdout()}\nstderr: ${proc.stderr()}`);
}

async function drainAndWait(record: AppRecord, proc: SpawnedServe): Promise<number | null> {
  const token = await readTokenFile(record.running!.tokenFile!);
  const res = await fetch(`${record.running!.url}/v1/drain`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
  });
  expect(res.status).toBe(202);
  return await proc.exit;
}

afterEach(async () => {
  while (spawned.length > 0) {
    const child = spawned.pop()!;
    if (child.exitCode === null) {
      child.kill();
      await new Promise<void>((resolve) => child.once("exit", () => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("idle exit", () => {
  it("is idle only with nothing in flight for the whole time", () => {
    let now = 0;
    const w = new IdleWatch(1000, () => now);
    now = 999;
    expect(w.idle()).toBe(false);
    const end = w.begin();
    now = 5000;
    expect(w.idle()).toBe(false);
    end();
    end();
    now = 5999;
    expect(w.idle()).toBe(false);
    now = 6000;
    expect(w.idle()).toBe(true);
    expect(new IdleWatch(0, () => 1e12).idle()).toBe(false);
  });

  it("reads the flag, then MINNEX_USER_IDLE_EXIT", () => {
    expect(idleSeconds(undefined, {})).toBe(DEFAULT_IDLE_SECONDS);
    expect(idleSeconds("5", { MINNEX_USER_IDLE_EXIT: "9" })).toBe(5);
    expect(idleSeconds(undefined, { MINNEX_USER_IDLE_EXIT: "0" })).toBe(0);
    expect(() => idleSeconds("soon", {})).toThrow(/whole seconds/);
    expect(() => idleSeconds("-1", {})).toThrow(/whole seconds/);
  });
});

describe("correction ids", () => {
  it("are cor_ and a UUID v7 without dashes", () => {
    const id = newCorrectionId(Date.UTC(2026, 9, 25));
    expect(id).toMatch(/^cor_[0-9a-f]{12}7[0-9a-f]{3}[89ab][0-9a-f]{15}$/);
    expect(newCorrectionId()).not.toBe(newCorrectionId());
  });
});

describe("app record serve args", () => {
  it("records entrypoint serve args in user.json from serve() and rejects malformed args payloads", async () => {
    expect(serveArgs()).toEqual([mcpCommand().args[0], "serve"]);
    const done = serve({ idle: 0, drain: 5, out: () => {} });
    let record = await readAppRecord("user");
    try {
      for (let i = 0; i < 100 && !record?.running; i++) {
        await new Promise((r) => setTimeout(r, 50));
        record = await readAppRecord("user");
      }
      expect(record).not.toBeNull();
      expect(record?.format).toBe(APP_RECORD_FORMAT);
      expect(record?.format).toBe("minnex.app/1");
      expect(record?.executable).toBe(process.execPath);
      expect(record?.args).toEqual(serveArgs());
      expect(path.isAbsolute(record!.args![0]!)).toBe(true);
      expect(path.basename(record!.args![0]!)).toBe("bin.js");
      expect(parseAppRecord(record)).toEqual(record);

      // Negative cases: unsupported format or malformed args in minnex.app/1 fail loudly instead of normalizing.
      expect(() => parseAppRecord({ ...record, format: "unknown.app/1" })).toThrow(SurfaceError);
      expect(() => parseAppRecord({ ...record, args: "serve" })).toThrow(SurfaceError);
      expect(() => parseAppRecord({ ...record, args: [42] })).toThrow(SurfaceError);
    } finally {
      if (record?.running?.url && record.running.tokenFile) {
        const token = await readTokenFile(record.running.tokenFile);
        await fetch(`${record.running.url}/v1/drain`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
        });
      }
    }
    expect(await done).toBe(0);
  });

  it("writes dist/bin.js serve args in user.json and relaunches cleanly via record.executable + record.args", async () => {
    expect(fs.existsSync(DIST_BIN), "run pnpm build first").toBe(true);
    const scratch = makeTempDir("minnex-user-serve-args-");
    const env = makeScratchEnv(scratch);
    const appsDir = env.MINNEX_APPS_DIR!;

    const first = startServeProcess(process.execPath, [DIST_BIN, "serve", "--idle-exit", "0"], env);
    const firstRecord = await waitForRunningRecord(appsDir, first);
    const raw = JSON.parse(fs.readFileSync(path.join(appsDir, "user.json"), "utf8")) as unknown;
    const validated = parseAppRecord(raw);
    expect(validated.format).toBe(APP_RECORD_FORMAT);
    expect(validated.executable).toBe(process.execPath);
    expect(validated.args).toEqual([DIST_BIN, "serve"]);

    const firstHealth = await fetch(`${validated.running!.url}/health`);
    expect(firstHealth.status).toBe(200);
    expect(await firstHealth.json()).toEqual({ status: "ok", app: "user", version: VERSION });
    expect(await drainAndWait(validated, first)).toBe(0);

    // Relaunch strictly using the recorded executable and args from user.json.
    const relaunched = startServeProcess(validated.executable, validated.args!, env);
    const secondRecord = await waitForRunningRecord(appsDir, relaunched);
    expect(secondRecord.running?.pid).toBe(relaunched.child.pid);
    expect(secondRecord.running?.pid).not.toBe(firstRecord.running?.pid);
    expect(secondRecord.args).toEqual([DIST_BIN, "serve"]);

    const secondHealth = await fetch(`${secondRecord.running!.url}/health`);
    expect(secondHealth.status).toBe(200);
    expect(await secondHealth.json()).toEqual({ status: "ok", app: "user", version: VERSION });
    expect(await drainAndWait(secondRecord, relaunched)).toBe(0);
  }, 20_000);
});

describe("zero-history default data folder and fail-closed explicit folders", () => {
  it("deletes and reopens the default MINNEX_HOME/User folder cleanly without data-folders.json", async () => {
    expect(fs.existsSync(DIST_BIN), "run pnpm build first").toBe(true);
    const scratch = makeTempDir("minnex-user-reopen-");
    const env = makeScratchEnv(scratch);
    const appsDir = env.MINNEX_APPS_DIR!;
    const resolved = minnexPaths({ app: "user", platform: process.platform, env, home: env.HOME! });
    const dataFoldersHistory = path.join(resolved.state, "data-folders.json");

    const first = startServeProcess(process.execPath, [DIST_BIN, "serve", "--idle-exit", "0"], env);
    const firstRecord = await waitForRunningRecord(appsDir, first);
    expect(fs.existsSync(path.join(resolved.data, "user.db"))).toBe(true);
    expect(fs.existsSync(dataFoldersHistory)).toBe(false);
    expect(await drainAndWait(firstRecord, first)).toBe(0);

    // Remove the default data folder completely and start minnex-user serve again.
    fs.rmSync(resolved.data, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    expect(fs.existsSync(resolved.data)).toBe(false);

    // Even if a legacy data-folders.json file exists in state, reopening the default folder must not fail on it.
    fs.mkdirSync(resolved.state, { recursive: true });
    fs.writeFileSync(dataFoldersHistory, JSON.stringify({ user: [resolved.data] }) + "\n");

    const second = startServeProcess(process.execPath, [DIST_BIN, "serve", "--idle-exit", "0"], env);
    const secondRecord = await waitForRunningRecord(appsDir, second);
    expect(fs.existsSync(path.join(resolved.data, "user.db"))).toBe(true);

    const health = await fetch(`${secondRecord.running!.url}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: "ok", app: "user", version: VERSION });
    expect(await drainAndWait(secondRecord, second)).toBe(0);
  }, 20_000);

  it("fails closed with DataFolderError when --data or MINNEX_USER_HOME points to a missing folder or file", async () => {
    expect(fs.existsSync(DIST_BIN), "run pnpm build first").toBe(true);
    const scratch = makeTempDir("minnex-user-missing-data-");
    const missingFlagDir = path.join(scratch, "missing-flag-folder");
    const missingEnvDir = path.join(scratch, "missing-env-folder");
    const notAFolderFile = path.join(scratch, "not-a-folder");
    fs.writeFileSync(notAFolderFile, "file-contents");

    // Unit level: openUser rejects with DataFolderError and never creates the missing folder.
    await expect(openUser(userPaths(missingFlagDir), missingFlagDir)).rejects.toSatisfy(
      (err: unknown) => err instanceof DataFolderError && err.code === "missing",
    );
    expect(fs.existsSync(missingFlagDir)).toBe(false);

    await expect(openUser(userPaths(notAFolderFile), notAFolderFile)).rejects.toSatisfy(
      (err: unknown) => err instanceof DataFolderError && err.code === "not-a-folder",
    );

    // Production CLI negative case 1: missing explicit --data folder.
    const envForFlag = makeScratchEnv(path.join(scratch, "cli-flag"));
    const flagRes = spawnSync(process.execPath, [DIST_BIN, "--data", missingFlagDir, "serve"], {
      cwd: REPO,
      env: envForFlag,
      encoding: "utf8",
      windowsHide: true,
    });
    expect(flagRes.status).toBe(1);
    expect(flagRes.stderr).toContain("missing");
    expect(fs.existsSync(missingFlagDir)).toBe(false);
    expect(fs.existsSync(path.join(envForFlag.MINNEX_APPS_DIR!, "user.json"))).toBe(false);

    // Production CLI negative case 2: missing explicit MINNEX_USER_HOME folder.
    const envForVar = makeScratchEnv(path.join(scratch, "cli-env"), { MINNEX_USER_HOME: missingEnvDir });
    const varRes = spawnSync(process.execPath, [DIST_BIN, "serve"], {
      cwd: REPO,
      env: envForVar,
      encoding: "utf8",
      windowsHide: true,
    });
    expect(varRes.status).toBe(1);
    expect(varRes.stderr).toContain("MINNEX_USER_HOME");
    expect(fs.existsSync(missingEnvDir)).toBe(false);
    expect(fs.existsSync(path.join(envForVar.MINNEX_APPS_DIR!, "user.json"))).toBe(false);
  }, 20_000);
});
