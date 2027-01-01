// Bundles Minnex User (dist/bin.js + its production JS dependencies from a staged lockfile install) into a single
// self-contained ESM entrypoint at <outAppDir>/dist/bin.js, copies @tjalve/minnex-facts SQL migrations, and writes a
// deterministic THIRD-PARTY-NOTICES.md covering every bundled package, the bundler's runtime helpers, and Node.js.
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import path from "node:path";
import { rolldown } from "rolldown";

const require = createRequire(import.meta.url);
const LICENSE_FILE_PATTERN = /^(licen[cs]e|copying|notice|unlicense)(\.[^.]+)?$/i;
const COPYRIGHT_LINE_PATTERN = /^\s*copyright\b/i;

function compareAscii(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function requireRegularFile(file, label) {
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch {
    throw new Error(`${label} is missing.`);
  }
  if (stat.isSymbolicLink()) throw new Error(`${label} is a link. An installed copy has no links.`);
  if (!stat.isFile()) throw new Error(`${label} is not a regular file.`);
}

function normalizeHomepage(pkg) {
  if (typeof pkg.homepage === "string" && pkg.homepage.trim().length > 0) return pkg.homepage.trim();
  const rawRepo = typeof pkg.repository === "string" ? pkg.repository : typeof pkg.repository?.url === "string" ? pkg.repository.url : "";
  const cleaned = rawRepo.trim().replace(/^git\+/, "").replace(/\.git$/, "");
  return cleaned;
}

function formatLicenseField(pkg, pkgPath) {
  if (typeof pkg.license === "string" && pkg.license.trim().length > 0) return pkg.license.trim();
  throw new Error(`Bundled package at ${pkgPath} has no SPDX license field in package.json.`);
}

function extractCopyrights(texts) {
  const seen = new Set();
  const out = [];
  for (const text of texts) {
    for (const rawLine of text.split("\n")) {
      const line = rawLine.trim();
      if (!COPYRIGHT_LINE_PATTERN.test(line)) continue;
      if (!seen.has(line)) {
        seen.add(line);
        out.push(line);
      }
    }
  }
  return out;
}

function readPackageMetadata(pkgDir, label) {
  const pkgJsonPath = path.join(pkgDir, "package.json");
  requireRegularFile(pkgJsonPath, `${label} package.json`);
  const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
  if (typeof pkg.name !== "string" || pkg.name.length === 0 || typeof pkg.version !== "string" || pkg.version.length === 0) {
    throw new Error(`Bundled package at ${pkgJsonPath} is missing name or version.`);
  }
  const license = formatLicenseField(pkg, pkgJsonPath);
  const homepage = normalizeHomepage(pkg);

  const entries = fs.readdirSync(pkgDir).sort(compareAscii);
  const licenseFiles = [];
  for (const entry of entries) {
    if (!LICENSE_FILE_PATTERN.test(entry)) continue;
    const full = path.join(pkgDir, entry);
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink()) throw new Error(`${full} is a link. An installed copy has no links.`);
    if (!stat.isFile()) continue;
    const text = fs.readFileSync(full, "utf8").replace(/\r\n/g, "\n").trimEnd();
    const sha256 = createHash("sha256").update(text).digest("hex");
    licenseFiles.push({ name: entry, text, sha256 });
  }
  if (licenseFiles.length === 0) {
    throw new Error(`Bundled package ${pkg.name}@${pkg.version} in ${pkgDir} has no LICENSE or NOTICE file.`);
  }

  return {
    name: pkg.name,
    version: pkg.version,
    license,
    homepage,
    copyright: extractCopyrights(licenseFiles.map((f) => f.text)),
    licenseFiles,
  };
}

function findEnclosingPackageDir(filePath, nodeModulesRoot) {
  let dir = path.dirname(filePath);
  while (isInside(nodeModulesRoot, dir)) {
    const candidate = path.join(dir, "package.json");
    if (fs.existsSync(candidate)) {
      const stat = fs.lstatSync(candidate);
      if (stat.isFile()) {
        const parsed = JSON.parse(fs.readFileSync(candidate, "utf8"));
        if (typeof parsed.name === "string" && typeof parsed.version === "string") {
          return dir;
        }
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`Could not determine enclosing npm package for bundled module ${filePath}.`);
}

function mdCell(value) {
  return String(value ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function fenceFor(text) {
  let longest = 2;
  for (const match of text.matchAll(/`{3,}|~{3,}/g)) {
    longest = Math.max(longest, match[0].length);
  }
  return "`".repeat(longest + 1);
}

/**
 * Renders a deterministic THIRD-PARTY-NOTICES.md covering every bundled JS package, the bundler's runtime helpers, and
 * the pinned Node.js runtime (whose full LICENSE file lives at licenses/node-LICENSE.txt).
 */
export function renderThirdPartyNotices({ productName, version, runtimeNodeVersion, bundledPackages, buildHelperPackage }) {
  const sortedPackages = [...bundledPackages].sort(
    (a, b) => compareAscii(a.name, b.name) || compareAscii(a.version, b.version),
  );
  const helpers = buildHelperPackage ? [buildHelperPackage] : [];

  const lines = [];
  lines.push("# Third-party notices", "");
  lines.push(
    `${productName} ${version} bundles its JavaScript code and runtime dependencies into \`app/dist/bin.js\`.` +
      (runtimeNodeVersion
        ? ` This packaged copy also carries Node.js ${runtimeNodeVersion} (see \`licenses/node-LICENSE.txt\`).`
        : "") +
      " Each third-party component and its license text are listed below.",
    "",
  );

  lines.push("| Part | Entries |", "| --- | ---: |");
  lines.push(`| Bundled JavaScript packages | ${sortedPackages.length} |`);
  if (helpers.length > 0) lines.push(`| Build tool runtime helpers | ${helpers.length} |`);
  if (runtimeNodeVersion) lines.push("| Bundled runtime | 1 |");
  lines.push("");

  lines.push("## Bundled JavaScript packages", "");
  lines.push("| Name | Version | License | Copyright | Home |", "| --- | --- | --- | --- | --- |");
  for (const pkg of sortedPackages) {
    lines.push(
      `| ${mdCell(pkg.name)} | ${mdCell(pkg.version)} | ${mdCell(pkg.license)} | ${mdCell(pkg.copyright[0] ?? "")} | ${mdCell(pkg.homepage)} |`,
    );
  }
  lines.push("");

  if (helpers.length > 0) {
    lines.push("## Build tool runtime helpers", "");
    lines.push("| Name | Version | License | Copyright | Home |", "| --- | --- | --- | --- | --- |");
    for (const pkg of helpers) {
      lines.push(
        `| ${mdCell(pkg.name)} | ${mdCell(pkg.version)} | ${mdCell(pkg.license)} | ${mdCell(pkg.copyright[0] ?? "")} | ${mdCell(pkg.homepage)} |`,
      );
    }
    lines.push("");
  }

  if (runtimeNodeVersion) {
    lines.push("## Bundled runtime", "");
    lines.push("| Name | Version | License | Full text |", "| --- | --- | --- | --- |");
    lines.push(`| Node.js | ${mdCell(runtimeNodeVersion)} | MIT (with bundled dependencies) | \`licenses/node-LICENSE.txt\` |`);
    lines.push("");
  }

  // Deduplicate identical license texts by SHA-256, keeping a deterministic list of packages for each text.
  const texts = new Map();
  for (const pkg of [...sortedPackages, ...helpers]) {
    const userLabel = `${pkg.name} ${pkg.version}`;
    for (const file of pkg.licenseFiles) {
      const headingKind = /notice/i.test(file.name) ? file.name : pkg.license;
      const existing = texts.get(file.sha256);
      if (existing) {
        if (!existing.users.includes(userLabel)) existing.users.push(userLabel);
      } else {
        texts.set(file.sha256, {
          headingKind,
          name: file.name,
          text: file.text,
          sha256: file.sha256,
          users: [userLabel],
        });
      }
    }
  }

  if (texts.size > 0) {
    lines.push("## License texts", "");
    const entries = [...texts.values()];
    for (const entry of entries) entry.users.sort(compareAscii);
    const orderedTexts = entries.sort(
      (a, b) =>
        compareAscii(a.headingKind, b.headingKind) ||
        compareAscii(a.users[0] ?? "", b.users[0] ?? "") ||
        compareAscii(a.sha256, b.sha256),
    );
    for (const entry of orderedTexts) {
      lines.push(`### ${mdCell(entry.headingKind)}: ${mdCell(entry.users.join(", "))}`, "");
      const fence = fenceFor(entry.text);
      lines.push(`${fence}text`, entry.text, fence, "");
    }
  }

  return lines.join("\n");
}

/**
 * Bundles stageDir/dist/bin.js + production JS dependencies from stageDir/node_modules into a single ESM file at
 * outAppDir/dist/bin.js, copies @tjalve/minnex-facts SQL migrations into outAppDir/migrations/, writes minimal
 * outAppDir/package.json + LICENSE + README.md, and writes THIRD-PARTY-NOTICES.md to noticesFile.
 */
export async function bundleApp({ stageDir, outAppDir, noticesFile, runtimeNodeVersion, pkg, repo }) {
  const entry = path.join(stageDir, "dist", "bin.js");
  requireRegularFile(entry, "Staged dist/bin.js");
  const stageReal = fs.realpathSync(stageDir);
  const stageNodeModulesReal = fs.realpathSync(path.join(stageDir, "node_modules"));

  fs.mkdirSync(path.join(outAppDir, "dist"), { recursive: true });
  const outBin = path.join(outAppDir, "dist", "bin.js");

  const warnings = [];
  const build = await rolldown({
    input: entry,
    cwd: stageDir,
    platform: "node",
    onwarn(warning) {
      warnings.push(warning);
    },
  });

  let written;
  try {
    written = await build.write({
      file: outBin,
      format: "esm",
      codeSplitting: false,
    });
  } finally {
    await build.close();
  }

  if (warnings.length > 0) {
    throw new Error(`Bundling emitted unexpected warnings:\n${warnings.map((w) => `- ${w.code ?? "WARN"}: ${w.message}`).join("\n")}`);
  }
  if (written.output.length !== 1 || written.output[0].type !== "chunk") {
    throw new Error(`Expected exactly 1 bundled JS chunk, got ${written.output.length}.`);
  }

  const chunk = written.output[0];
  for (const spec of [...chunk.imports, ...chunk.dynamicImports]) {
    if (!isBuiltin(spec)) {
      throw new Error(`Bundled entrypoint still has non-builtin external import: ${spec}`);
    }
  }

  requireRegularFile(outBin, "Bundled app/dist/bin.js");
  const bundleSource = fs.readFileSync(outBin, "utf8");
  if (!bundleSource.startsWith("#!/usr/bin/env node")) {
    throw new Error("Bundled app/dist/bin.js is missing the #!/usr/bin/env node shebang.");
  }
  if (process.platform !== "win32") fs.chmodSync(outBin, 0o755);

  // Verify every bundled module resolved strictly inside stageDir (never repo devDependencies) and collect package metadata.
  const packageDirs = new Set();
  let usedRolldownRuntime = false;
  for (const rawId of Object.keys(chunk.modules)) {
    if (rawId.startsWith("\0")) {
      if (rawId.includes("rolldown")) usedRolldownRuntime = true;
      continue;
    }
    const cleanId = rawId.split("?")[0];
    const realId = fs.realpathSync(cleanId);
    if (!isInside(stageReal, realId)) {
      throw new Error(`Bundled module resolved outside staged production tree: ${realId}`);
    }
    if (isInside(stageNodeModulesReal, realId)) {
      packageDirs.add(findEnclosingPackageDir(realId, stageNodeModulesReal));
    }
  }

  const bundledPackages = [];
  const seenKeys = new Set();
  for (const pkgDir of [...packageDirs].sort(compareAscii)) {
    const meta = readPackageMetadata(pkgDir, path.relative(stageNodeModulesReal, pkgDir));
    const key = `${meta.name}@${meta.version}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      bundledPackages.push(meta);
    }
  }
  if (bundledPackages.length === 0) {
    throw new Error("Bundling resolved zero runtime packages from staged node_modules.");
  }

  // Copy @tjalve/minnex-facts SQL migrations (read relative to app/dist/bin.js as ../migrations).
  const migrationsSrc = path.join(stageDir, "node_modules", "@tjalve", "minnex-facts", "migrations");
  const migrationsStat = fs.lstatSync(migrationsSrc);
  if (migrationsStat.isSymbolicLink() || !migrationsStat.isDirectory()) {
    throw new Error("@tjalve/minnex-facts/migrations must be a real directory.");
  }
  const migrationFiles = fs
    .readdirSync(migrationsSrc)
    .filter((name) => name.endsWith(".sql"))
    .sort(compareAscii);
  if (migrationFiles.length === 0) {
    throw new Error("@tjalve/minnex-facts/migrations contains no .sql files.");
  }
  const migrationsOut = path.join(outAppDir, "migrations");
  fs.mkdirSync(migrationsOut, { recursive: true });
  for (const file of migrationFiles) {
    const from = path.join(migrationsSrc, file);
    requireRegularFile(from, `Migration ${file}`);
    fs.copyFileSync(from, path.join(migrationsOut, file));
  }

  // Minimal ESM app manifest (read by src/app.ts for VERSION and by Node.js for type: module).
  const manifest = {
    name: pkg.name,
    version: pkg.version,
    description: pkg.description,
    private: true,
    license: pkg.license,
    type: pkg.type,
    bin: pkg.bin,
  };
  fs.writeFileSync(path.join(outAppDir, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
  for (const file of ["LICENSE", "README.md"]) {
    const from = path.join(repo, file);
    requireRegularFile(from, file);
    fs.copyFileSync(from, path.join(outAppDir, file));
  }

  // Include rolldown's license for its injected ESM/CJS interop runtime helpers.
  let buildHelperPackage = null;
  if (usedRolldownRuntime) {
    const rolldownPkgDir = path.dirname(fs.realpathSync(require.resolve("rolldown/package.json")));
    buildHelperPackage = readPackageMetadata(rolldownPkgDir, "rolldown");
  }

  const noticesText = renderThirdPartyNotices({
    productName: "Minnex User",
    version: pkg.version,
    runtimeNodeVersion,
    bundledPackages,
    buildHelperPackage,
  });
  fs.mkdirSync(path.dirname(noticesFile), { recursive: true });
  fs.writeFileSync(noticesFile, noticesText, "utf8");

  return {
    bundleFile: outBin,
    bundleBytes: fs.lstatSync(outBin).size,
    bundledPackages: bundledPackages.map((p) => ({ name: p.name, version: p.version, license: p.license })),
    buildHelperPackage: buildHelperPackage
      ? { name: buildHelperPackage.name, version: buildHelperPackage.version, license: buildHelperPackage.license }
      : null,
    migrationFiles,
    noticesFile,
  };
}
