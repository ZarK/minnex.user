/**
 * POST /v1/drain (contracts/surfaces.md, Service launcher): a newer copy of Minnex User takes over at once.
 *
 * The service launcher (ensureUser) sends POST /v1/drain to the copy that runs when a newer copy is installed. This
 * copy then answers 202 with { draining, pid, version, held }, gives up its single-instance lock so that the newer copy
 * can start, and never writes the app record again: the record belongs to the newer copy. It answers GET /health with
 * "status": "draining" and refuses every other request with 503 draining before it starts any work, so a client reads
 * the app record again and sends the call to the newer copy. It finishes the calls that it holds, and stops when it
 * holds none, or after the drain time.
 */
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { checkRequest, errorBody, SurfaceError } from "@tjalve/minnex-surfaces";

export const DRAIN_PATH = "/v1/drain";

/** The drain time when --drain-timeout-seconds does not say otherwise: 60 seconds, as Minnex.Node. */
export const DEFAULT_DRAIN_SECONDS = 60;

/** The drain time in seconds from the flag; at least 1. */
export function drainSeconds(flag: string | undefined): number {
  if (flag === undefined || flag === "") return DEFAULT_DRAIN_SECONDS;
  if (!/^\d{1,6}$/.test(flag) || Number(flag) < 1) throw new RangeError(`The drain time must be whole seconds, at least 1, not '${flag}'.`);
  return Number(flag);
}

export interface DrainGateOptions {
  app: string;
  /** The name for people, for example Minnex User. */
  name: string;
  version: string;
  pid: number;
  /** The port and token of this launch, for the request checks of POST /v1/drain. */
  port: () => number;
  token: string;
  /** Gives up the single-instance lock. Runs once, before the 202 answer. */
  releaseLock: () => Promise<void>;
  /** Called once when the first POST /v1/drain arrives, for the drain time. */
  started?: () => void;
  /** Called once when the drain is over: nothing is held any more. */
  drained: () => void;
  /** Called for every request, with the end of the request, for the idle exit. */
  activity?: () => () => void;
}

const HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff", "content-type": "application/json; charset=utf-8" };

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, HEADERS);
  res.end(JSON.stringify(body));
}

/**
 * Sits in front of the request handlers of the HTTP surface: it answers POST /v1/drain, and while draining it answers
 * /health itself and refuses the rest. Other requests go on to the surface handlers and count as held work.
 */
export class DrainGate {
  #draining = false;
  #held = 0;
  #done = false;
  #starting: Promise<void> | undefined;

  constructor(private readonly options: DrainGateOptions) {}

  get draining(): boolean {
    return this.#draining;
  }

  /** The requests that this copy serves now, without the drain requests and /health. */
  get held(): number {
    return this.#held;
  }

  /** Puts the gate in front of the request listeners that the server has now. */
  install(server: Server): void {
    const handlers = server.listeners("request") as Array<(req: IncomingMessage, res: ServerResponse) => void>;
    server.removeAllListeners("request");
    server.on("request", (req: IncomingMessage, res: ServerResponse) => {
      this.handle(req, res, () => {
        for (const h of handlers) h.call(server, req, res);
      });
    });
  }

  handle(req: IncomingMessage, res: ServerResponse, next: () => void): void {
    const end = this.options.activity?.();
    if (end) {
      res.once("finish", end);
      res.once("close", end);
    }
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    const method = (req.method ?? "GET").toUpperCase();
    const guard = { app: this.options.app, port: this.options.port(), token: this.options.token };
    const guarded = { method, headers: req.headers };

    if (pathname === DRAIN_PATH) {
      // The same checks as /api/v1: the Host of this launch and its token.
      const failure = checkRequest(guarded, "api", guard);
      if (failure) return this.#error(res, failure);
      if (method !== "POST") return this.#error(res, new SurfaceError("method_not_allowed", `Use POST ${DRAIN_PATH}.`));
      req.resume();
      void this.#drain().then(
        () => {
          sendJson(res, 202, { draining: true, pid: this.options.pid, version: this.options.version, held: this.#held });
          res.once("finish", () => this.#check());
        },
        (error: unknown) => this.#error(res, error),
      );
      return;
    }

    if (this.#draining) {
      const failure = checkRequest(guarded, "health", guard);
      if (failure) return this.#error(res, failure);
      if (pathname === "/health" && (method === "GET" || method === "HEAD")) {
        return sendJson(res, 200, { status: "draining", app: this.options.app, version: this.options.version });
      }
      req.resume();
      return sendJson(res, 503, {
        error: {
          code: "draining",
          message: `${this.options.name} ${this.options.version} drains, because a newer copy takes over.`,
          hint: "Read the app record again and send the call to the copy that it names.",
        },
      });
    }

    if (pathname === "/health") return next();
    this.#held++;
    let ended = false;
    const done = () => {
      if (ended) return;
      ended = true;
      this.#held--;
      this.#check();
    };
    res.once("finish", done);
    res.once("close", done);
    next();
  }

  /** Starts the drain: gives up the lock once. A repeated drain gets the same answer. */
  #drain(): Promise<void> {
    if (!this.#starting) {
      this.#draining = true;
      this.options.started?.();
      this.#starting = this.options.releaseLock();
    }
    return this.#starting;
  }

  #check(): void {
    if (this.#draining && !this.#done && this.#held === 0) {
      this.#done = true;
      this.options.drained();
    }
  }

  #error(res: ServerResponse, error: unknown): void {
    const { status, body } = errorBody(error);
    res.req?.resume();
    sendJson(res, status, body);
  }
}
