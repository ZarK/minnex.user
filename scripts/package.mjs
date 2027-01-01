#!/usr/bin/env node
// Packages Minnex User as an installed copy of contracts/surfaces.md (Installed copies) for one target:
//
//   <out>/minnex-user-<version>-<target>/
//     service.json             { format: minnex.service/1, app: user, version, command, args: [app/dist/bin.js, serve] }
//     minnex-user(.exe)        the pinned Node.js runtime of packaging/runtime.json, under the name of the service
//     THIRD-PARTY-NOTICES.md   licenses and copyright notices of every bundled runtime dependency and runtime helper
//     app/                     package.json, LICENSE, README.md, single bundled dist/bin.js, and migrations/*.sql
//     licenses/node-LICENSE.txt
//   <out>/minnex-user-<version>-<target>.tar.gz  the same folder as one archive, with its SHA-256 printed and in
//                                                <out>/minnex-user-<version>-<target>.json
//
//   node scripts/package.mjs --target win-x64 --out <folder> [--cache <folder>]
//
// Run "pnpm build" first. The runtime archive is downloaded once into the cache folder (default .cache/runtime) and
// checked against its pinned SHA-256 every time. User uses node:sqlite of the runtime, so the copy has no native module.
// A macOS or Linux copy is made on macOS or Linux, so that the runtime keeps its executable mode.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { bundleApp } from "./bundle.mjs";

let workDir = null;
let createdFolder = null;

function fail(message) {
  if (workDir) fs.rmSync(workDir, { recursive: true, force: true });
  if (createdFolder) fs.rmSync(createdFolder, { recursive: true, force: true });
  console.error(message);
  process.exit(1);
}

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { values } = parseArgs({ options: { target: { type: "string" }, out: { type: "string" }, cache: { type: "string" } } });
const runtime = JSON.parse(fs.readFileSync(path.join(repo, "packaging", "runtime.json"), "utf8"));
const target = values.target;
const pin = target && Object.hasOwn(runtime.targets, target) ? runtime.targets[target] : undefined;
if (!pin) fail(`Name a target: --target ${Object.keys(runtime.targets).join(" | ")}`);
if (typeof pin.archive !== "string" || pin.archive.length === 0 || path.basename(pin.archive) !== pin.archive || pin.archive.includes("..") || pin.archive.includes("/") || pin.archive.includes("\\")) {
  fail(`Invalid runtime archive name for ${target}: ${String(pin.archive)}`);
}
if (typeof pin.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(pin.sha256)) {
  fail(`Invalid pinned SHA-256 digest for ${target}.`);
}
if (!values.out) fail("Name the output folder: --out <folder>.");
const windows = target.startsWith("win-");
if (!windows && process.platform === "win32") fail(`Make the ${target} copy on macOS or Linux, so that the runtime keeps its executable mode.`);

const pkg = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8"));
const version = pkg.version;
if (!fs.existsSync(path.join(repo, "dist", "bin.js"))) fail("Run pnpm build first: dist/bin.js is missing.");

const out = path.resolve(values.out);
const name = `minnex-user-${version}-${target}`;
const folder = path.join(out, name);
if (fs.existsSync(folder)) fail(`${folder} exists already. Name an empty output folder.`);
const cache = path.resolve(values.cache ?? path.join(repo, ".cache", "runtime"));
fs.mkdirSync(cache, { recursive: true });

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", shell: false, ...options });
  if (result.error) fail(`${command} could not run: ${result.error.message}`);
  if (result.status !== 0) fail(`${command} ${args.join(" ")} failed with exit code ${result.status}.`);
}

// On Windows, the tar of the system (bsdtar) reads zip files and drive letters; another tar on PATH may not.
const tar = process.platform === "win32" ? path.join(process.env.SystemRoot ?? String.raw`C:\Windows`, "System32", "tar.exe") : "tar"; // memex-publish-allow: personal-path

function sha256(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/** Rejects symbolic links and ensures a required file exists as a regular file. */
function requireRegularFile(file, label) {
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch {
    fail(`${label} is missing.`);
  }
  if (stat.isSymbolicLink()) fail(`${label} is a link. An installed copy has no links.`);
  if (!stat.isFile()) fail(`${label} is not a regular file.`);
}

/** Copies a tree of real files and folders. A link stops the packaging: an installed copy has no links. */
function copyTree(from, to, skip = () => false) {
  const stat = fs.lstatSync(from);
  if (stat.isSymbolicLink()) fail(`${from} is a link. An installed copy has no links.`);
  if (stat.isDirectory()) {
    fs.mkdirSync(to, { recursive: true });
    for (const entry of fs.readdirSync(from)) {
      const child = path.join(from, entry);
      if (skip(child)) continue;
      copyTree(child, path.join(to, entry), skip);
    }
    return;
  }
  fs.copyFileSync(from, to);
  fs.chmodSync(to, stat.mode & 0o777);
}

// 1. The runtime archive, checked against its pin.
const archive = path.join(cache, pin.archive);
if (path.dirname(path.resolve(archive)) !== cache) fail(`${pin.archive} escapes the cache folder.`);
if (!fs.existsSync(archive)) {
  console.log(`Downloading ${runtime.base}${pin.archive}`);
  const res = await fetch(runtime.base + pin.archive);
  if (!res.ok) fail(`The download answered ${res.status}.`);
  const part = `${archive}.part`;
  fs.writeFileSync(part, Buffer.from(await res.arrayBuffer()));
  const downloaded = sha256(part);
  if (downloaded !== pin.sha256) {
    fs.rmSync(part, { force: true });
    fail(`${pin.archive} has the SHA-256 ${downloaded}, not the pinned ${pin.sha256}. It is not used.`);
  }
  fs.renameSync(part, archive);
}
requireRegularFile(archive, pin.archive);
const got = sha256(archive);
if (got !== pin.sha256) fail(`${pin.archive} has the SHA-256 ${got}, not the pinned ${pin.sha256}. It is not used.`);
console.log(`Node.js ${runtime.node} for ${target}: ${pin.archive}, SHA-256 ${got} (pinned)`);

// 2. Unpack the runtime into a work folder next to the output.
const work = path.join(out, `.work-${name}`);
if (fs.existsSync(work)) fail(`${work} exists already. Name an empty output folder.`);
fs.mkdirSync(work, { recursive: true });
workDir = work;

try {
  if (pin.archive.endsWith(".zip") && process.platform !== "win32") run("unzip", ["-q", archive, "-d", work]);
  else run(tar, ["-xf", archive, "-C", work]);
  const unpacked = path.join(work, pin.archive.replace(/\.(zip|tar\.gz)$/, ""));
  const runtimeBinary = windows ? path.join(unpacked, "node.exe") : path.join(unpacked, "bin", "node");
  const runtimeLicense = path.join(unpacked, "LICENSE");
  requireRegularFile(runtimeBinary, `The archive file ${path.relative(work, runtimeBinary)}`);
  requireRegularFile(runtimeLicense, `The archive file ${path.relative(work, runtimeLicense)}`);

  // 3. Stage the production dependencies from the lockfile (flat, no install scripts) and bundle into one JS file.
  const stage = path.join(work, "app");
  fs.mkdirSync(stage);
  for (const file of ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", ".npmrc"]) fs.copyFileSync(path.join(repo, file), path.join(stage, file));
  copyTree(path.join(repo, "vendor"), path.join(stage, "vendor"));
  copyTree(path.join(repo, "dist"), path.join(stage, "dist"));
  // pnpm on Windows is a command script, which runs through cmd.exe; the arguments are fixed.
  const pnpmArgs = ["install", "--prod", "--frozen-lockfile", "--ignore-scripts", "--config.node-linker=hoisted", "--config.confirmModulesPurge=false"];
  if (process.platform === "win32") run(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", "pnpm", ...pnpmArgs], { cwd: stage });
  else run("pnpm", pnpmArgs, { cwd: stage });

  // 4. The installed copy: pinned Node.js runtime + single bundled app/dist/bin.js + migrations + license notices.
  const command = windows ? "minnex-user.exe" : "minnex-user";
  fs.mkdirSync(folder, { recursive: true });
  createdFolder = folder;
  fs.copyFileSync(runtimeBinary, path.join(folder, command));
  if (!windows) fs.chmodSync(path.join(folder, command), 0o755);
  fs.mkdirSync(path.join(folder, "licenses"));
  fs.copyFileSync(runtimeLicense, path.join(folder, "licenses", "node-LICENSE.txt"));
  const app = path.join(folder, "app");
  fs.mkdirSync(app);
  const bundled = await bundleApp({
    stageDir: stage,
    outAppDir: app,
    noticesFile: path.join(folder, "THIRD-PARTY-NOTICES.md"),
    runtimeNodeVersion: runtime.node,
    pkg,
    repo,
  });
  console.log(
    `Bundled app/dist/bin.js (${(bundled.bundleBytes / 1024).toFixed(1)} KB, ${bundled.bundledPackages.length} bundled packages, ${bundled.migrationFiles.length} migration file(s))`,
  );
  const service = { format: "minnex.service/1", app: "user", version, command, args: ["app/dist/bin.js", "serve"] };
  fs.writeFileSync(path.join(folder, "service.json"), JSON.stringify(service, null, 2) + "\n");

  // 5. Check: the copy runs on its own runtime and names its version. A copy for another OS or CPU is checked on it.
  const host = `${process.platform === "darwin" ? "osx" : process.platform === "win32" ? "win" : process.platform}-${process.arch}`;
  if (host === target) {
    // With scratch folders, so that the check never reads or writes a real Minnex folder.
    const check = path.join(work, "check");
    const env = {
      ...process.env,
      MINNEX_HOME: path.join(check, "home"),
      MINNEX_APPS_DIR: path.join(check, "apps"),
      MINNEX_ARCHIVE_HOME: path.join(check, "archive"),
      MINNEX_PACKS_DIR: path.join(check, "packs"),
      MINNEX_LOCAL_ROOT: path.join(check, "local-root"),
      MINNEX_SERVICES_DIR: path.join(check, "services"),
      LOCALAPPDATA: path.join(check, "localappdata"),
      XDG_DATA_HOME: path.join(check, "xdg-data"),
      XDG_STATE_HOME: path.join(check, "xdg-state"),
      XDG_CACHE_HOME: path.join(check, "xdg-cache"),
      HOME: path.join(check, "userhome"),
      USERPROFILE: path.join(check, "userhome"),
    };
    delete env.MINNEX_USER_HOME;
    delete env.MINNEX_USER_IDLE_EXIT;
    const nodeVer = spawnSync(path.join(folder, command), ["--version"], { cwd: folder, encoding: "utf8", env });
    if (nodeVer.status !== 0) fail(`The packaged runtime does not run: ${nodeVer.error?.message ?? (nodeVer.stderr || nodeVer.stdout)}`);
    if (nodeVer.stdout.trim() !== `v${runtime.node}`) fail(`The packaged runtime says ${nodeVer.stdout.trim()}, not v${runtime.node}.`);
    const about = spawnSync(path.join(folder, command), ["app/dist/bin.js", "about", "--json"], { cwd: folder, encoding: "utf8", env });
    if (about.status !== 0) fail(`The packaged copy does not run: ${about.error?.message ?? (about.stderr || about.stdout)}`);
    const said = JSON.parse(about.stdout);
    if (said.app !== "user" || said.version !== version) fail(`The packaged copy says ${said.app} ${said.version}, not user ${version}.`);
    const trips = spawnSync(path.join(folder, command), ["app/dist/bin.js", "trips", "--json"], { cwd: folder, encoding: "utf8", env });
    if (trips.status !== 0) fail(`The packaged copy failed SQLite smoke check: ${trips.error?.message ?? (trips.stderr || trips.stdout)}`);
    const listed = JSON.parse(trips.stdout);
    if (!Array.isArray(listed.items)) fail(`The packaged copy returned unexpected trips payload: ${trips.stdout}`);
    console.log(`The packaged copy runs: ${said.name} ${said.version} on Node.js ${runtime.node} for ${target}`);
  } else {
    console.log(`This computer is ${host}, so the ${target} copy is not started here. Check it on ${target}.`);
  }

  // 6. One archive of the folder, with its SHA-256.
  const tarball = path.join(out, `${name}.tar.gz`);
  run(tar, ["-czf", tarball, "-C", out, name]);
  const digest = sha256(tarball);
  const files = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir)) {
      const p = path.join(dir, entry);
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) fail(`${p} is a link. An installed copy has no links.`);
      if (st.isDirectory()) walk(p);
      else files.push(p);
    }
  })(folder);
  const record = { app: "user", version, target, node: runtime.node, archive: path.basename(tarball), sha256: digest, files: files.length, bytes: files.reduce((n, f) => n + fs.lstatSync(f).size, 0) };
  fs.writeFileSync(path.join(out, `${name}.json`), JSON.stringify(record, null, 2) + "\n");
  console.log(`Packaged ${folder}`);
  console.log(`${path.basename(tarball)}  SHA-256 ${digest}  (${record.files} files, ${(record.bytes / 1048576).toFixed(1)} MB unpacked)`);
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
