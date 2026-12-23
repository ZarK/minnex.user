import { readFileSync } from "node:fs";
import type { MinnexPaths } from "@tjalve/minnex-storage";
import { openUser, userPaths } from "./db.js";
import { ContactRedirects } from "./refs.js";
import { UserService } from "./service.js";

export const NAME = "Minnex User";
/** The version of package.json, so that a packaged copy reports the version that it was built as. */
export const VERSION: string = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
export const LICENSE = "AGPL-3.0-or-later";

let dataFlag: string | undefined;
let opened: Promise<UserService> | undefined;

/** Sets the --data flag of this process before the first call. */
export function setDataFlag(flag: string | undefined): void {
  dataFlag = flag;
}

export function paths(): MinnexPaths {
  return userPaths(dataFlag);
}

/** The service of this process, opened at the first call. */
export function service(): Promise<UserService> {
  opened ??= openUser(paths(), dataFlag).then(({ db, facts, data }) => new UserService(db, facts, data, new ContactRedirects()));
  return opened;
}

/** For tests: use this service. */
export function useService(s: UserService): void {
  opened = Promise.resolve(s);
}
