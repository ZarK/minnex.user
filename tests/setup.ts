// Every test run gets its own scratch Minnex folders, so that no test reads or writes a real data folder or app record.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "minnex-user-run-"));
process.env.MINNEX_HOME = path.join(scratch, "home");
process.env.MINNEX_APPS_DIR = path.join(scratch, "apps");
process.env.MINNEX_ARCHIVE_HOME = path.join(scratch, "archive");
process.env.MINNEX_SERVICES_DIR = path.join(scratch, "services");
// The state folder (token, locks, the list of data folders) comes from LOCALAPPDATA on Windows and XDG_STATE_HOME on
// Linux; on macOS it is in the home folder, so HOME moves too.
process.env.MINNEX_LOCAL_ROOT = path.join(scratch, "local-root");
process.env.LOCALAPPDATA = path.join(scratch, "localappdata");
process.env.XDG_STATE_HOME = path.join(scratch, "state");
process.env.HOME = path.join(scratch, "userhome");
process.env.USERPROFILE = path.join(scratch, "userhome");
delete process.env.MINNEX_USER_HOME;
delete process.env.MINNEX_USER_IDLE_EXIT;
