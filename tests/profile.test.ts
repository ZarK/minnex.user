import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { userPaths } from "../src/db.js";

/** Where this OS puts the Minnex files of a user who sets nothing: the real profile of whoever runs the tests. */
function realProfile(): string[] {
  const home = os.userInfo().homedir; // not homedir(): the test setup moves HOME
  if (process.platform === "win32") return [path.join(home, "AppData", "Local", "Minnex")];
  if (process.platform === "darwin") return [path.join(home, "Library", "Application Support", "Minnex"), path.join(home, "Library", "Caches", "Minnex"), path.join(home, "Library", "Logs", "Minnex")];
  return [path.join(home, ".local", "state", "minnex"), path.join(home, ".local", "share", "minnex"), path.join(home, ".cache", "minnex")];
}

/** Every file under the real profile that a User run could write: its own folders, the app records, the archive locks. */
function files(): Set<string> {
  const out = new Set<string>();
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) (e.isDirectory() ? walk : (f: string) => out.add(f))(path.join(dir, e.name));
  };
  for (const root of realProfile()) for (const sub of ["User", "user", "Apps", "apps", "Archive", "archive", "Packs", "packs"]) walk(path.join(root, sub));
  return out;
}

describe("the real profile", () => {
  let before: Set<string>;
  beforeAll(() => {
    before = files();
  });
  afterAll(() => {
    // Only a new file counts: a User app that the developer has open may touch the files it already has.
    expect([...files()].filter((f) => !before.has(f))).toEqual([]);
  });

  it("gets no cache, log or state folder from a test home: MINNEX_LOCAL_ROOT holds them", () => {
    const local = process.env.MINNEX_LOCAL_ROOT!;
    const paths = userPaths();
    expect(paths.state).toBe(path.join(local, "User", "State"));
    expect(paths.cache).toBe(path.join(local, "User", "Cache"));
    expect(paths.logs).toBe(path.join(local, "User", "Logs"));
    expect(path.dirname(paths.data).startsWith(process.env.MINNEX_HOME!)).toBe(true);
  });

  it("writes the token of a served app under the local root", { timeout: 60000 }, async () => {
    const bin = path.resolve("dist/bin.js");
    expect(fs.existsSync(bin), "run pnpm build first").toBe(true);
    const run = fs.mkdtempSync(path.join(os.tmpdir(), "minnex-user-profile-"));
    const env = { ...process.env, MINNEX_HOME: path.join(run, "home"), MINNEX_LOCAL_ROOT: path.join(run, "local"), MINNEX_APPS_DIR: path.join(run, "apps") };
    const child = spawn(process.execPath, [bin, "serve"], { env, stdio: "ignore" });
    let failed: Error | undefined;
    child.once("error", (e) => (failed = e));
    const token = path.join(run, "local", "User", "State", "token");
    try {
      for (let i = 0; i < 400 && !failed && child.exitCode === null && !fs.existsSync(token); i++) await new Promise((r) => setTimeout(r, 100));
      expect(failed).toBeUndefined();
      expect(fs.existsSync(token)).toBe(true);
    } finally {
      if (child.exitCode === null) {
        child.kill();
        await once(child, "exit");
      }
      fs.rmSync(run, { recursive: true, force: true });
    }
  });
});
