import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "../src/db.js";
import { ContactRedirects, type RedirectSource } from "../src/refs.js";
import { UserService } from "../src/service.js";

export const PROOF = fileURLToPath(new URL("../scripts/proof", import.meta.url));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function proofFile<T = any>(name: string): T {
  return JSON.parse(fs.readFileSync(path.join(PROOF, `${name}.json`), "utf8")) as T;
}

/** A service on a new database file, with a redirect source that knows the given merges. */
export function newService(merged: Record<string, string> = {}): UserService {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "minnex-user-test-"));
  const { db, facts } = openDb(path.join(dir, "user.db"));
  const source: RedirectSource = { lookup: async (ids) => new Map(ids.filter((id) => merged[id]).map((id) => [id, merged[id]!])) };
  return new UserService(db, facts, dir, new ContactRedirects(source));
}

export const cor = (n: number) => `cor_${n.toString(16).padStart(32, "0")}`;
