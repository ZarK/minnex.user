import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  APP_FOLDERS,
  MinnexPathsError,
  appHomeVariable,
  isAppId,
  markPacksFolder,
  minnexPaths,
} from "@tjalve/minnex-storage";
import {
  FORWARDED_PREFIX_HEADER,
  checkForwardedPrefix,
  surfaceUrls,
} from "@tjalve/minnex-surfaces";
import { afterEach, describe, expect, it } from "vitest";
import { VERSION } from "../src/app.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGE_SCRIPT = path.join(REPO, "scripts", "package.mjs");
const EXPECTED_TARGETS = ["win-x64", "win-arm64", "osx-arm64", "osx-x64", "linux-x64", "linux-arm64"] as const;

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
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
});

