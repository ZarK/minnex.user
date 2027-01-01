import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AppLockedError, acquireAppLock, appLockPath, ownProgramName } from "@tjalve/minnex-storage";
import { readAppRecord, readTokenFile } from "@tjalve/minnex-surfaces";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { paths } from "../src/app.js";
import { serve } from "../src/serve.js";

// The app lock after a crash: the lock file names a process number that the system gave to another program.
let other: ChildProcess;

beforeAll(async () => {
  // A live process of another program: PowerShell on Windows, sleep elsewhere.
  other = process.platform === "win32"
    ? spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Start-Sleep -Seconds 120"], { stdio: "ignore", windowsHide: true })
    : spawn("sleep", ["120"], { stdio: "ignore" });
  await new Promise((r) => setTimeout(r, 1500));
});
afterAll(() => {
  other?.kill();
});

describe("the app lock", () => {
  it("takes over a lock whose process is a live process of another program, and a running copy keeps its lock", async () => {
    const p = paths();
    const lockFile = appLockPath({ app: "user", data: p.data, state: p.state });
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    // The lock a killed copy left, written after the other program started, so only the program tells them apart.
    const program = ownProgramName();
    fs.writeFileSync(lockFile, `${JSON.stringify({ app: "user", data: path.resolve(p.data), pid: other.pid, hostname: os.hostname(), startedAt: new Date().toISOString(), program })}\n`);

    const lines: string[] = [];
    const done = serve({ idle: 0, drain: 5, out: (s) => lines.push(s) });
    let failed: unknown;
    done.catch((error) => { failed = error; });
    let record = await readAppRecord("user");
    for (let i = 0; i < 200 && !record?.running && failed === undefined; i++) {
      await new Promise((r) => setTimeout(r, 50));
      record = await readAppRecord("user");
    }
    expect(failed).toBeUndefined();
    expect(record?.running?.pid).toBe(process.pid);
    expect(JSON.parse(fs.readFileSync(lockFile, "utf8")).pid).toBe(process.pid);
    // The lock that was taken over is kept aside, not deleted.
    const aside = fs.readdirSync(path.dirname(lockFile)).filter((name) => name.startsWith(`${path.basename(lockFile)}.stale-`));
    expect(aside.map((name) => JSON.parse(fs.readFileSync(path.join(path.dirname(lockFile), name), "utf8")).pid)).toEqual([other.pid]);

    // While this copy runs, its lock is refused to another copy, and a second serve stops.
    await expect(acquireAppLock({ app: "user", data: p.data, state: p.state })).rejects.toBeInstanceOf(AppLockedError);
    await expect(serve({ idle: 0, drain: 5, out: () => {} })).rejects.toThrow(/already running/);

    const token = await readTokenFile(record!.running!.tokenFile!);
    expect((await fetch(`${record!.running!.url}/v1/drain`, { method: "POST", headers: { authorization: `Bearer ${token}` } })).status).toBe(202);
    expect(await done).toBe(0);
  }, 30_000);
});
