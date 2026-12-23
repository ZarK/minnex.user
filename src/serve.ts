/**
 * minnex-user serve: the HTTP API on 127.0.0.1 (port 0, a new token at each launch, the app record <apps>/user.json)
 * until it is stopped, idle, or drained. Apps start User when they need it (ensureUser), so it stops by itself when no
 * call came for the idle time: it sets running to null in the app record, closes the database and exits. When a newer
 * copy is installed, ensureUser sends POST /v1/drain and the newer copy takes over at once (drain.ts).
 */
import { fileURLToPath } from "node:url";
import { closeOpenDatabases } from "@tjalve/minnex-sqlite";
import { AppLockedError, acquireAppLock, type AppLock } from "@tjalve/minnex-storage";
import { SurfaceError, serveApp, type RunningApp } from "@tjalve/minnex-surfaces";
import { NAME, VERSION, paths, service } from "./app.js";
import { registry } from "./capabilities.js";
import { APP } from "./db.js";
import { DEFAULT_DRAIN_SECONDS, DrainGate } from "./drain.js";

function binEntrypoint(): string {
  return fileURLToPath(new URL("./bin.js", import.meta.url));
}

/**
 * The serve arguments of this copy, as the app record names them: the absolute path of bin.js followed by "serve".
 * Recording both executable and args lets any Minnex launcher start this copy directly in packaged and unpackaged runs.
 */
export function serveArgs(): string[] {
  return [binEntrypoint(), "serve"];
}

/**
 * The stdio MCP server of this copy, as the app record names it: the program that runs (in a packaged copy the pinned
 * runtime minnex-user[.exe]) with the absolute path of bin.js. A packaged copy puts nothing on PATH, so the record does
 * not name a bare minnex-user.
 */
export function mcpCommand(): { command: string; args: string[] } {
  return { command: process.execPath, args: [binEntrypoint(), "mcp"] };
}

/** The idle time when neither --idle-exit nor MINNEX_USER_IDLE_EXIT says otherwise: 10 minutes. */
export const DEFAULT_IDLE_SECONDS = 600;

/** The idle time in seconds: the flag, else MINNEX_USER_IDLE_EXIT, else the default. 0 never stops. */
export function idleSeconds(flag: string | undefined, env: NodeJS.ProcessEnv = process.env): number {
  const raw = flag ?? env.MINNEX_USER_IDLE_EXIT;
  if (raw === undefined || raw === "") return DEFAULT_IDLE_SECONDS;
  if (!/^\d{1,7}$/.test(raw)) throw new RangeError(`The idle time must be whole seconds, not '${raw}'.`);
  return Number(raw);
}

/**
 * Counts the requests in flight and the time of the last one. idle() is true when nothing is in flight and the last
 * request ended at least `ms` ago.
 */
export class IdleWatch {
  private inFlight = 0;
  private last: number;

  constructor(
    private readonly ms: number,
    private readonly clock: () => number = Date.now,
  ) {
    this.last = clock();
  }

  begin(): () => void {
    this.inFlight++;
    this.last = this.clock();
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.inFlight--;
      this.last = this.clock();
    };
  }

  idle(): boolean {
    return this.ms > 0 && this.inFlight === 0 && this.clock() - this.last >= this.ms;
  }
}

export interface ServeOptions {
  idle: number;
  /** The drain time in seconds after POST /v1/drain. Default 60. */
  drain?: number;
  out: (s: string) => void;
}

/**
 * Runs the service until it is stopped, idle, or drained. It takes the app lock itself, so that POST /v1/drain can give
 * it up while this copy still finishes what it holds; a drained copy leaves the app record to the newer copy.
 */
export async function serve(options: ServeOptions): Promise<number> {
  const s = await service();
  const p = paths();
  let lock: AppLock;
  try {
    lock = await acquireAppLock({ app: APP, data: p.data, state: p.state });
  } catch (error) {
    if (error instanceof AppLockedError) throw new SurfaceError("unavailable", error.message);
    throw error;
  }
  let lockReleased: Promise<void> | undefined;
  const releaseLock = () => (lockReleased ??= lock.release());
  let running: RunningApp;
  try {
    running = await serveApp({ registry, kind: "service", data: p.data, state: p.state, lock, args: serveArgs(), mcp: mcpCommand() });
  } catch (error) {
    await releaseLock();
    throw error;
  }
  const watch = new IdleWatch(options.idle * 1000);
  const drainMs = (options.drain ?? DEFAULT_DRAIN_SECONDS) * 1000;
  let onDrained: () => void = () => {};
  let onDrainStarted: () => void = () => {};
  const gate = new DrainGate({
    app: APP,
    name: NAME,
    version: VERSION,
    pid: process.pid,
    port: () => running.server.port,
    token: running.server.token,
    releaseLock,
    started: () => onDrainStarted(),
    drained: () => onDrained(),
    // Every request counts as activity, also /health, so a reader that checks the record keeps User up for its call.
    activity: () => watch.begin(),
  });
  gate.install(running.server.server);
  options.out(
    `${NAME} ${VERSION} runs at ${running.server.url} (data folder ${s.data}). ` +
      (options.idle > 0 ? `It stops after ${options.idle} s without a call, or with Ctrl+C.` : "Stop it with Ctrl+C."),
  );
  // Every timer and listener of the wait is cleared after it, so the process exits as soon as the service stops.
  let idleTimer: NodeJS.Timeout | undefined;
  let drainTimer: NodeJS.Timeout | undefined;
  let stop: () => void = () => {};
  const reason = await new Promise<string>((resolve) => {
    stop = () => resolve("stopped");
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    process.once("SIGBREAK", stop);
    onDrained = () => resolve("drained");
    // The drain time starts with the first POST /v1/drain.
    onDrainStarted = () => {
      drainTimer = setTimeout(() => resolve("drain-timeout"), drainMs);
    };
    if (options.idle > 0) {
      idleTimer = setInterval(
        () => {
          if (!gate.draining && watch.idle()) resolve("idle");
        },
        Math.min(options.idle * 250, 15_000),
      );
    }
  });
  clearInterval(idleTimer);
  clearTimeout(drainTimer);
  for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK"] as const) process.off(signal, stop);
  if (gate.draining) {
    // The app record and the token file belong to the newer copy now: close the listener only.
    await running.server.close();
    await releaseLock();
  } else {
    await running.stop();
    await releaseLock();
  }
  closeOpenDatabases();
  const said: Record<string, string> = {
    idle: `${NAME} stopped after ${options.idle} s without a call.`,
    drained: `${NAME} ${VERSION} drained: a newer copy took over.`,
    "drain-timeout": `${NAME} ${VERSION} stopped after the drain time of ${drainMs / 1000} s with ${gate.held} calls held: a newer copy took over.`,
    stopped: `${NAME} stopped.`,
  };
  options.out(said[reason]!);
  return 0;
}
