import { mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDatabase, type SqliteDatabase } from "@tjalve/minnex-sqlite";
import { nodeSqlite } from "@tjalve/minnex-sqlite/node-sqlite";
import { currentDataSource, currentMinnexPaths, markCacheFolder, minnexRoot, openDataFolder, writeMinnexReadme, type MinnexPaths } from "@tjalve/minnex-storage";
import { openFacts, type FactsEngine } from "@tjalve/minnex-facts";
import { ownerHub } from "./hub.js";

export const APP = "user";
export const DB_FILE = "user.db";

export type Db = SqliteDatabase;

/** The folders of Minnex User (contracts/storage.md): --data, MINNEX_USER_HOME, MINNEX_HOME/User, ~/Minnex/User. */
export function userPaths(flag?: string): MinnexPaths {
  return currentMinnexPaths(APP, flag ? { flag } : {});
}

/** Opens the data folder (the missing-folder rule), then user.db with the facts engine. */
export async function openUser(paths: MinnexPaths, flag?: string): Promise<{ db: Db; facts: FactsEngine; data: string }> {
  await openDataFolder({ app: APP, data: paths.data, source: currentDataSource(APP, flag ? { flag } : {}), state: paths.state });
  try {
    // The README goes in the Minnex root only when the data folder is in it.
    const root = minnexRoot({ platform: process.platform, env: process.env, home: os.homedir() });
    if (path.dirname(paths.data).toLowerCase() === root.toLowerCase()) await writeMinnexReadme(root);
  } catch {
    // The README is a courtesy; a read-only Minnex folder does not stop the service.
  }
  try {
    await markCacheFolder(paths.cache);
  } catch {
    // The cache folder is not needed yet.
  }
  const { db, facts } = openDb(path.join(paths.data, DB_FILE));
  return { db, facts, data: paths.data };
}

/** Opens a user database file (or :memory:) with the facts engine and its migrations. */
export function openDb(file: string): { db: Db; facts: FactsEngine } {
  if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
  const db = openDatabase(file, { driver: nodeSqlite });
  const facts = openFacts(db, { hub: ownerHub });
  // Person creates that User stored as a set on the owner's record (one person record, decision 46), with what makes
  // a later create with a new id a repeat of them.
  db.exec(
    "CREATE TABLE IF NOT EXISTS user_person_fold (id TEXT PRIMARY KEY, key TEXT);" +
      "CREATE INDEX IF NOT EXISTS idx_user_person_fold_key ON user_person_fold (key);" +
      "CREATE INDEX IF NOT EXISTS idx_facts_correction_op_create ON facts_correction (op) WHERE op = 'create';",
  );
  return { db, facts };
}
