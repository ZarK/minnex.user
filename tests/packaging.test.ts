import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  APP_FOLDERS,
  MigrationSnapshot,
  MinnexPathsError,
  STORAGE_CONTRACT_FORMAT,
  appHomeVariable,
  isAppId,
  markPacksFolder,
  minnexPaths,
  readSqliteFileMeta,
  readStorageContractSync,
  resolveBackupTargets,
} from "@tjalve/minnex-storage";
import {
  FORWARDED_PREFIX_HEADER,
  checkForwardedPrefix,
  readAppRecord,
  readTokenFile,
  surfaceUrls,
} from "@tjalve/minnex-surfaces";
import { afterEach, describe, expect, it } from "vitest";
import { VERSION } from "../src/app.js";
import { APP, DB_FILE, openDb } from "../src/db.js";
// @ts-expect-error scripts/bundle.mjs is a plain ESM build script without declaration files.
import { bundleApp } from "../scripts/bundle.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGE_SCRIPT = path.join(REPO, "scripts", "package.mjs");
const EXPECTED_TARGETS = ["win-x64", "win-arm64", "osx-arm64", "osx-x64", "linux-x64", "linux-arm64"] as const;

const tempDirs: string[] = [];
const spawnedChildren: ChildProcess[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (spawnedChildren.length > 0) {
    const child = spawnedChildren.pop()!;
    if (child.exitCode === null) {
      child.kill();
      await new Promise<void>((resolve) => child.once("exit", () => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("packaging runtime pins", () => {
  it("pins SHA-256-verified Node.js 24.21.0 archives for all six CPU targets", () => {
    const runtime = JSON.parse(fs.readFileSync(path.join(REPO, "packaging", "runtime.json"), "utf8")) as {
      node: string;
      base: string;
      targets: Record<string, { archive: string; sha256: string }>;
    };

    expect(runtime.node).toBe("24.21.0");
    expect(runtime.base).toBe("https://nodejs.org/dist/v24.21.0/");
    expect(Object.keys(runtime.targets)).toEqual([...EXPECTED_TARGETS]);

    const digests = new Set<string>();
    for (const target of EXPECTED_TARGETS) {
      const pin = runtime.targets[target];
      expect(pin).toBeDefined();
      expect(path.basename(pin.archive)).toBe(pin.archive);
      expect(pin.archive).not.toContain("..");
      expect(pin.archive).toMatch(/^node-v24\.21\.0-(win-(x64|arm64)\.zip|(darwin|linux)-(x64|arm64)\.tar\.gz)$/);
      expect(pin.sha256).toMatch(/^[0-9a-f]{64}$/);
      digests.add(pin.sha256);
    }
    expect(digests.size).toBe(EXPECTED_TARGETS.length);
    expect(runtime.targets["win-arm64"]).toEqual({
      archive: "node-v24.21.0-win-arm64.zip",
      sha256: "8779b1bde1d39f8d420e3b57aa657b39891af434d3de44a919044cec06785921",
    });
  });
});

describe("scripts/package.mjs validation and negative cases", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8")) as { version: string };
  const runtime = JSON.parse(fs.readFileSync(path.join(REPO, "packaging", "runtime.json"), "utf8")) as {
    targets: Record<string, { archive: string; sha256: string }>;
  };

  function runPackage(args: string[]) {
    return spawnSync(process.execPath, [PACKAGE_SCRIPT, ...args], {
      cwd: REPO,
      encoding: "utf8",
      env: process.env,
    });
  }

  it("refuses unknown and prototype-property targets loudly", () => {
    const out = makeTempDir("minnex-user-pkg-bad-target-");
    for (const target of ["freebsd-x64", "toString", "__proto__"]) {
      const res = runPackage(["--target", target, "--out", out]);
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain("Name a target:");
      expect(fs.readdirSync(out)).toEqual([]);
    }
  });

  it("refuses tampered cached runtime archives on SHA-256 mismatch without writing output", () => {
    const root = makeTempDir("minnex-user-pkg-tamper-");
    const cache = path.join(root, "cache");
    const out = path.join(root, "out");
    fs.mkdirSync(cache, { recursive: true });
    fs.mkdirSync(out, { recursive: true });

    const target = process.platform === "win32" ? "win-arm64" : process.platform === "darwin" ? "osx-arm64" : "linux-x64";
    const archiveName = runtime.targets[target]!.archive;
    fs.writeFileSync(path.join(cache, archiveName), "tampered-archive-payload");

    const res = runPackage(["--target", target, "--out", out, "--cache", cache]);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("not the pinned");
    expect(res.stderr).toContain("It is not used.");
    expect(fs.readdirSync(out)).toEqual([]);
  });

  it("refuses a symbolic link or junction at the cached runtime archive path", () => {
    const root = makeTempDir("minnex-user-pkg-link-");
    const cache = path.join(root, "cache");
    const out = path.join(root, "out");
    const external = path.join(root, "external");
    fs.mkdirSync(cache, { recursive: true });
    fs.mkdirSync(out, { recursive: true });
    fs.mkdirSync(external, { recursive: true });

    const target = process.platform === "win32" ? "win-arm64" : process.platform === "darwin" ? "osx-arm64" : "linux-x64";
    const archivePath = path.join(cache, runtime.targets[target]!.archive);
    if (process.platform === "win32") {
      fs.symlinkSync(external, archivePath, "junction");
    } else {
      const decoy = path.join(external, "decoy.bin");
      fs.writeFileSync(decoy, "decoy");
      fs.symlinkSync(decoy, archivePath);
    }

    const res = runPackage(["--target", target, "--out", out, "--cache", cache]);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("is a link");
    expect(fs.readdirSync(out)).toEqual([]);
  });

  it("refuses to overwrite an existing output folder and preserves its contents", () => {
    const root = makeTempDir("minnex-user-pkg-existing-");
    const out = path.join(root, "out");
    const target = process.platform === "win32" ? "win-x64" : process.platform === "darwin" ? "osx-arm64" : "linux-x64";
    const existing = path.join(out, `minnex-user-${pkg.version}-${target}`);
    fs.mkdirSync(existing, { recursive: true });
    const marker = path.join(existing, "keep.txt");
    fs.writeFileSync(marker, "preserve");

    const res = runPackage(["--target", target, "--out", out]);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain(`minnex-user-0.9.0-${target}`);
    expect(res.stderr).toContain("exists already");
    expect(fs.readFileSync(marker, "utf8")).toBe("preserve");
  });

  it("rejects non-Windows targets when invoked on Windows", () => {
    if (process.platform !== "win32") return;
    const out = makeTempDir("minnex-user-pkg-cross-os-");
    for (const target of ["osx-arm64", "osx-x64", "linux-x64", "linux-arm64"]) {
      const res = runPackage(["--target", target, "--out", out]);
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain("Make the");
      expect(res.stderr).toContain("on macOS or Linux");
    }
  });
});

describe("scratch-isolated CLI smoke check", () => {
  it("runs dist/bin.js about --json strictly inside temporary scratch folders", () => {
    const bin = path.join(REPO, "dist", "bin.js");
    expect(fs.existsSync(bin), "run pnpm build first").toBe(true);
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8")) as { version: string };
    expect(pkg.version).toBe("0.9.0");
    expect(VERSION).toBe("0.9.0");
    const scratch = makeTempDir("minnex-user-smoke-");
    const env = {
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

    const about = spawnSync(process.execPath, [bin, "about", "--json"], { cwd: REPO, encoding: "utf8", env });
    expect(about.status).toBe(0);
    const parsed = JSON.parse(about.stdout) as { app: string; name: string; version: string; data: string };
    expect(parsed.app).toBe("user");
    expect(parsed.name).toBe("Minnex User");
    expect(parsed.version).toBe("0.9.0");
    expect(path.resolve(parsed.data)).toBe(path.resolve(path.join(scratch, "home", "User")));
  });
});

describe("CI packaging workflow", () => {
  it("packages all six targets, pins every GitHub Action to a 40-char SHA, and writes deterministic SHA256SUMS.txt", () => {
    const workflow = fs.readFileSync(path.join(REPO, ".github", "workflows", "package.yml"), "utf8");
    for (const target of EXPECTED_TARGETS) {
      expect(workflow).toContain(`target: ${target}`);
    }
    expect(workflow).toContain("SHA256SUMS.txt");
    expect(workflow).toContain("sha256sum -c SHA256SUMS.txt");
    expect(workflow).toContain("pnpm install --frozen-lockfile --ignore-scripts");
    expect(workflow).toContain("MINNEX_LOCAL_ROOT");
    expect(workflow).toContain("MINNEX_SERVICES_DIR");
    expect(workflow).toContain("minnex-user-services");

    const usesMatches = [...workflow.matchAll(/uses:\s*([^\s#]+)/g)].map((m) => m[1]!);
    expect(usesMatches.length).toBeGreaterThanOrEqual(5);
    for (const ref of usesMatches) {
      expect(ref).toMatch(/@[0-9a-f]{40}$/);
    }

    const ciWorkflow = fs.readFileSync(path.join(REPO, ".github", "workflows", "ci.yml"), "utf8");
    expect(ciWorkflow).toContain("ZarK/minnex.core/.github/workflows/reusable-ci.yml@");
    expect(ciWorkflow).toMatch(/^\s*dep-check:\s*true\s*$/m);
    const ciUsesMatches = [...ciWorkflow.matchAll(/uses:\s*([^\s#]+)/g)].map((m) => m[1] ?? "");
    expect(ciUsesMatches).toHaveLength(1);
    for (const ref of ciUsesMatches) {
      expect(ref).toMatch(/@[0-9a-f]{40}$/);
    }

    const pkgScript = fs.readFileSync(PACKAGE_SCRIPT, "utf8");
    expect(pkgScript).toContain('"minnex.service/1"');
    expect(pkgScript).toContain('"minnex-user.exe"');
  });
});

describe("synced storage and surfaces packages", () => {
  it("enforces home (Home) app-id rules with zero legacy workspace fallback", () => {
    expect(APP_FOLDERS.home).toBe("Home");
    expect(isAppId("home")).toBe(true);
    expect(isAppId("workspace")).toBe(false);
    expect(appHomeVariable("home")).toBe("MINNEX_HOME_APP_HOME");

    const sep = path.win32.sep;
    const winLocal = ["X:", "LocalData"].join(sep);
    const winProfile = ["X:", "Profile"].join(sep);
    const resolved = minnexPaths({
      app: "home",
      platform: "win32",
      env: { LOCALAPPDATA: winLocal },
      home: winProfile,
    });
    expect(resolved.data).toBe(path.win32.join(winProfile, "Minnex", "Home"));
    expect(resolved.state).toBe(path.win32.join(winLocal, "Minnex", "Home", "State"));

    expect(() =>
      minnexPaths({
        app: "workspace",
        platform: "win32",
        env: { LOCALAPPDATA: winLocal },
        home: winProfile,
      }),
    ).toThrow(MinnexPathsError);
  });

  it("supports macOS Packs backup-exclusion marking on scratch folders", async () => {
    const scratch = makeTempDir("minnex-user-packs-");
    const packsDir = path.join(scratch, "Packs");
    const seen: Array<{ dir: string; attr: string }> = [];
    const darwin = await markPacksFolder(packsDir, {
      platform: "darwin",
      setXattr: async (dir, attr) => {
        seen.push({ dir, attr });
      },
    });
    expect(darwin.excluded).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.attr).toBe("com.apple.metadata:com_apple_backup_excludeItem");
    expect(fs.existsSync(packsDir)).toBe(true);

    const win = await markPacksFolder(path.join(scratch, "PacksWin"), { platform: "win32" });
    expect(win.excluded).toBe(false);
  });

  it("enforces subpath prefix validation and rejects forged or non-loopback headers", () => {
    const urls = surfaceUrls("/user", "user");
    expect(urls.basePath).toBe("/user/");
    expect(urls.resolve("/api/v1")).toBe("/user/api/v1");
    expect(() => urls.resolve("//evil.example/api")).toThrow();

    expect(
      checkForwardedPrefix({ headers: { [FORWARDED_PREFIX_HEADER]: "/user" }, remoteAddress: "127.0.0.1" }, "user"),
    ).toBeNull();
    expect(
      checkForwardedPrefix({ headers: { [FORWARDED_PREFIX_HEADER]: "/photos" }, remoteAddress: "127.0.0.1" }, "user")?.code,
    ).toBe("invalid_input");
    expect(
      checkForwardedPrefix({ headers: { [FORWARDED_PREFIX_HEADER]: "/user" }, remoteAddress: "198.51.100.10" }, "user")?.code,
    ).toBe("forbidden");
  });

  it("validates storage-contract.json against user.db and creates a MigrationSnapshot on scratch storage", async () => {
    const contract = readStorageContractSync(path.join(REPO, "storage-contract.json"));
    expect(contract).toEqual({
      format: STORAGE_CONTRACT_FORMAT,
      app: APP,
      dataSchemaVersion: 1,
      sqliteDatabases: [{ path: DB_FILE, userVersion: 0 }],
      noteFormatVersion: 0,
      backupGlobs: [DB_FILE],
      excludeGlobs: [".backups/**"],
    });

    const scratch = makeTempDir("minnex-user-storage-contract-");
    const dataDir = path.join(scratch, "data");
    const dbPath = path.join(dataDir, DB_FILE);
    const { db } = openDb(dbPath);
    try {
      const row = db.get<{ user_version: number }>("PRAGMA user_version");
      expect(Number(row?.user_version)).toBe(contract.sqliteDatabases[0]!.userVersion);
    } finally {
      db.close();
    }

    const meta = await readSqliteFileMeta(dbPath);
    expect(meta).not.toBeNull();
    expect(meta!.userVersion).toBe(contract.sqliteDatabases[0]!.userVersion);

    const targets = await resolveBackupTargets(dataDir, contract);
    expect(targets.map((t) => ({ path: t.relativePath, kind: t.kind }))).toEqual([{ path: DB_FILE, kind: "sqlite" }]);

    const snap = await MigrationSnapshot.create({
      app: APP,
      dataDir,
      contract,
      fromVersion: VERSION,
      toVersion: VERSION,
    });
    expect(snap.manifest.files.map((f) => ({ path: f.relativePath, kind: f.kind }))).toEqual([
      { path: DB_FILE, kind: "sqlite" },
    ]);
    expect(snap.manifest.files[0]!.sqliteMeta?.userVersion).toBe(0);
    expect(snap.manifest.contract).toEqual(contract);
    expect(snap.manifest.preMigrationInventory).toEqual({
      files: [DB_FILE],
      dirs: [],
    });
  });

  it("records whole-state preMigrationInventory and protects control paths across snapshot and rollback", async () => {
    const contract = readStorageContractSync(path.join(REPO, "storage-contract.json"));
    const scratch = makeTempDir("minnex-user-storage-rollback-");
    const dataDir = path.join(scratch, "data");
    const stateDir = path.join(dataDir, ".state");
    const logsDir = path.join(dataDir, ".logs");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(logsDir, { recursive: true });

    const dbPath = path.join(dataDir, DB_FILE);
    const { db } = openDb(dbPath);
    db.close();

    // Seed protected control files in co-located stateDir/logsDir and reserved root control paths.
    const rootJournal = path.join(dataDir, "migration-journal.json");
    const rootLock = path.join(dataDir, "migration.lock");
    const stateControl = path.join(stateDir, "migration-journal.json");
    const logControl = path.join(logsDir, "migration-rollback.log");
    fs.writeFileSync(rootJournal, '{"keep":"root-journal"}');
    fs.writeFileSync(rootLock, '{"keep":"root-lock"}');
    fs.writeFileSync(stateControl, '{"keep":"state-journal"}');
    fs.writeFileSync(logControl, "pre-rollback-log\n");

    const snap = await MigrationSnapshot.create({
      app: APP,
      dataDir,
      contract,
      fromVersion: VERSION,
      toVersion: VERSION,
      stateDir,
      logsDir,
    });
    expect(snap.manifest.preMigrationInventory).toEqual({
      files: [DB_FILE],
      dirs: [],
    });

    // Simulate extraneous artifacts left behind by an aborted migration plus a fresh rollback log.
    const extraneousFile = path.join(dataDir, "aborted-migration.tmp");
    const extraneousDir = path.join(dataDir, "aborted-stage");
    const postRollbackLog = path.join(logsDir, "post-failure.log");
    fs.writeFileSync(extraneousFile, "stale");
    fs.mkdirSync(extraneousDir, { recursive: true });
    fs.writeFileSync(path.join(extraneousDir, "partial.json"), "{}");
    fs.writeFileSync(postRollbackLog, "rollback-entry\n");

    const restored = await MigrationSnapshot.restore({
      dataDir,
      snapshotDir: snap.snapshotDir,
      contract,
      stateDir,
      logsDir,
    });
    expect(restored.restoredFiles).toEqual([DB_FILE]);
    expect(fs.existsSync(extraneousFile)).toBe(false);
    expect(fs.existsSync(extraneousDir)).toBe(false);
    expect(fs.readFileSync(rootJournal, "utf8")).toBe('{"keep":"root-journal"}');
    expect(fs.readFileSync(rootLock, "utf8")).toBe('{"keep":"root-lock"}');
    expect(fs.readFileSync(stateControl, "utf8")).toBe('{"keep":"state-journal"}');
    expect(fs.readFileSync(logControl, "utf8")).toBe("pre-rollback-log\n");
    expect(fs.readFileSync(postRollbackLog, "utf8")).toBe("rollback-entry\n");

    const metaAfter = await readSqliteFileMeta(dbPath);
    expect(metaAfter?.userVersion).toBe(0);
  });
});

describe("single-file service bundling", () => {
  function stageProductionDir(root: string): string {
    const stage = path.join(root, "stage");
    fs.mkdirSync(stage, { recursive: true });
    for (const file of ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", ".npmrc"]) {
      fs.copyFileSync(path.join(REPO, file), path.join(stage, file));
    }
    fs.cpSync(path.join(REPO, "vendor"), path.join(stage, "vendor"), { recursive: true });
    fs.cpSync(path.join(REPO, "dist"), path.join(stage, "dist"), { recursive: true });
    const pnpmArgs = [
      "install",
      "--prod",
      "--frozen-lockfile",
      "--ignore-scripts",
      "--config.node-linker=hoisted",
      "--config.confirmModulesPurge=false",
    ];
    const res =
      process.platform === "win32"
        ? spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", "pnpm", ...pnpmArgs], { cwd: stage, encoding: "utf8" })
        : spawnSync("pnpm", pnpmArgs, { cwd: stage, encoding: "utf8" });
    if (res.status !== 0) {
      throw new Error(`pnpm prod staging failed (${res.status}):\n${res.stdout}\n${res.stderr}`);
    }
    return stage;
  }

  function makeScratchEnv(scratch: string): NodeJS.ProcessEnv {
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
    return env;
  }

  it("bundles app/dist/bin.js without node_modules, emits deterministic notices, and passes CLI/HTTP/MCP checks", async () => {
    expect(fs.existsSync(path.join(REPO, "dist", "bin.js")), "run pnpm build first").toBe(true);
    const root = makeTempDir("minnex-user-bundle-");
    const stage = stageProductionDir(root);
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8")) as Record<string, unknown>;

    const outA = path.join(root, "out-a");
    const outB = path.join(root, "out-b");
    const resA = await bundleApp({
      stageDir: stage,
      outAppDir: path.join(outA, "app"),
      noticesFile: path.join(outA, "THIRD-PARTY-NOTICES.md"),
      runtimeNodeVersion: "24.21.0",
      pkg,
      repo: REPO,
    });
    const resB = await bundleApp({
      stageDir: stage,
      outAppDir: path.join(outB, "app"),
      noticesFile: path.join(outB, "THIRD-PARTY-NOTICES.md"),
      runtimeNodeVersion: "24.21.0",
      pkg,
      repo: REPO,
    });

    // Single bundled JS file, zero node_modules, SQL migration present, deterministic notices.
    expect(fs.existsSync(path.join(outA, "app", "node_modules"))).toBe(false);
    expect(fs.readdirSync(path.join(outA, "app", "dist"))).toEqual(["bin.js"]);
    expect(fs.readdirSync(path.join(outA, "app", "migrations"))).toEqual(["0001_facts.sql"]);
    expect(resA.migrationFiles).toEqual(["0001_facts.sql"]);
    expect(resA.bundledPackages.some((p: { name: string }) => p.name === "zod")).toBe(true);
    expect(resA.bundledPackages.some((p: { name: string }) => p.name === "@modelcontextprotocol/sdk")).toBe(true);
    expect(resA.bundledPackages.some((p: { name: string }) => p.name === "@tjalve/minnex-facts")).toBe(true);

    const noticesA = fs.readFileSync(path.join(outA, "THIRD-PARTY-NOTICES.md"), "utf8");
    const noticesB = fs.readFileSync(path.join(outB, "THIRD-PARTY-NOTICES.md"), "utf8");
    expect(noticesA).toBe(noticesB);
    expect(noticesA).toContain("| zod | 4.6.7 | MIT |");
    expect(noticesA).toContain("| @modelcontextprotocol/sdk | 1.32.1 | MIT |");
    expect(noticesA).toContain("| @tjalve/minnex-facts | 0.1.0 | MIT |");
    expect(noticesA).toContain("| rolldown |");
    expect(noticesA).toContain("licenses/node-LICENSE.txt");

    // End-to-end execution strictly from the temp folder (no ancestor node_modules).
    const bundledBin = path.join(outA, "app", "dist", "bin.js");
    const scratch = path.join(root, "scratch");
    const env = makeScratchEnv(scratch);

    const about = spawnSync(process.execPath, [bundledBin, "about", "--json"], { cwd: outA, env, encoding: "utf8" });
    expect(about.status).toBe(0);
    expect(JSON.parse(about.stdout)).toMatchObject({ app: "user", version: VERSION });

    const writeRes = spawnSync(
      process.execPath,
      [bundledBin, "claims", "write", path.join(REPO, "scripts", "proof", "photos-trips-1.json"), "--json"],
      { cwd: outA, env, encoding: "utf8" },
    );
    expect(writeRes.status).toBe(0);

    const tripsRes = spawnSync(process.execPath, [bundledBin, "trips", "--from", "2025-05-01", "--to", "2025-05-31", "--json"], {
      cwd: outA,
      env,
      encoding: "utf8",
    });
    expect(tripsRes.status).toBe(0);
    const trips = JSON.parse(tripsRes.stdout) as { items: Array<{ id: string; fields: { title: string } }> };
    expect(trips.items).toHaveLength(1);
    expect(trips.items[0]!.fields.title).toBe("Lisbon");

    // HTTP serve + /health + authenticated API + /v1/drain.
    const child = spawn(process.execPath, [bundledBin, "serve", "--idle-exit", "0"], {
      cwd: outA,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    spawnedChildren.push(child);
    const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
    let record = null;
    for (let i = 0; i < 100; i++) {
      record = await readAppRecord("user", { apps: env.MINNEX_APPS_DIR! });
      if (record?.running?.pid === child.pid) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(record?.running?.pid).toBe(child.pid);
    const health = await fetch(`${record!.running!.url}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: "ok", app: "user", version: VERSION });

    const token = await readTokenFile(record!.running!.tokenFile!);
    const apiRes = await fetch(`${record!.running!.url}/api/v1/user.trips.list`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ from: "2025-05-01", to: "2025-05-31" }),
    });
    expect(apiRes.status).toBe(200);
    expect(((await apiRes.json()) as { items: unknown[] }).items).toHaveLength(1);

    // Stdio MCP smoke check over JSON-RPC on stdin/stdout.
    const mcpProc = spawn(process.execPath, [bundledBin, "mcp"], {
      cwd: outA,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    spawnedChildren.push(mcpProc);
    const responses = new Map<number, Record<string, unknown>>();
    const waiters = new Map<number, (msg: Record<string, unknown>) => void>();
    let buf = "";
    mcpProc.stdout!.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      for (let nl = buf.indexOf("\n"); nl !== -1; nl = buf.indexOf("\n")) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (typeof msg.id === "number") {
          const resolve = waiters.get(msg.id);
          if (resolve) {
            waiters.delete(msg.id);
            resolve(msg);
          } else {
            responses.set(msg.id, msg);
          }
        }
      }
    });
    const rpc = (id: number, method: string, params: Record<string, unknown> = {}) => {
      const promise = new Promise<Record<string, unknown>>((resolve) => {
        const existing = responses.get(id);
        if (existing) resolve(existing);
        else waiters.set(id, resolve);
      });
      mcpProc.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      return promise;
    };
    const init = await rpc(1, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "packaging-test", version: "1.0.0" },
    });
    expect((init.result as { serverInfo: { name: string; version: string } }).serverInfo).toMatchObject({
      name: "minnex-user",
      version: VERSION,
    });
    mcpProc.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    const toolsMsg = await rpc(2, "tools/list");
    const tools = (toolsMsg.result as { tools: Array<{ name: string }> }).tools;
    expect(tools).toHaveLength(20);
    expect(tools.some((t) => t.name === "user_claims_write")).toBe(false);
    const callMsg = await rpc(3, "tools/call", {
      name: "user_trips_list",
      arguments: { from: "2025-05-01", to: "2025-05-31" },
    });
    const callPayload = JSON.parse(
      ((callMsg.result as { content: Array<{ text: string }> }).content[0]!).text,
    ) as { items: Array<{ fields: { title: string } }> };
    expect(callPayload.items).toHaveLength(1);
    expect(callPayload.items[0]!.fields.title).toBe("Lisbon");
    mcpProc.stdin!.end();
    await new Promise<void>((resolve) => mcpProc.once("exit", () => resolve()));

    const drainRes = await fetch(`${record!.running!.url}/v1/drain`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(drainRes.status).toBe(202);
    expect(await exited).toBe(0);

    // Negative case: missing license file in a bundled dependency fails closed.
    fs.rmSync(path.join(stage, "node_modules", "zod", "LICENSE"));
    await expect(
      bundleApp({
        stageDir: stage,
        outAppDir: path.join(root, "out-fail", "app"),
        noticesFile: path.join(root, "out-fail", "THIRD-PARTY-NOTICES.md"),
        runtimeNodeVersion: "24.21.0",
        pkg,
        repo: REPO,
      }),
    ).rejects.toThrow(/has no LICENSE or NOTICE file/);
  }, 30_000);
});

