// Makes the two files uploaded to addons.thunderbird.net (ATN), the way ATN's
// reviewers will rebuild them:
//   daynizer-addon-listed-source.zip  the human-readable source + build steps
//   daynizer-addon-listed.xpi         built FROM that source, in a clean folder
// Both go in one folder per version, outside the repo:
//   ../ATN uploads/<version>/   (beside tasks-desktop; set DAYNIZER_ATN_UPLOADS
//                                to use another parent folder)
// with a NOTES.md beside them: the build facts (commit, bundle name, sizes,
// SHA-256, npm audit), and the release notes and reviewer notes ready to paste.
// NOTES.md is made once, with the notes taken from ../ATN-SUBMISSION.md (the
// section for this version) when it has them. Later runs rewrite only the build
// facts block and the bundle name, so notes edited in NOTES.md are kept.
// The folder holds only those three files (and the linter's summary in
// NOTES.md, see scripts/lint-addon.mjs). All work happens in a temporary
// folder, so nothing is left in the repo.
//
// Why a separate package list: the desktop app's package.json carries Electron,
// electron-builder and the built-in server's packages. ATN scans the submitted
// lock file for known vulnerabilities and the reviewer runs `npm ci` on it, so
// the source zip gets its own package.json + package-lock.json with only what
// the add-on build uses (0.9.0 was rejected over desktop-only packages, 2026-11).
// They live in thunderbird-addon/build-deps/ (the add-on's private repo) and are
// regenerated here every run: the version and ranges come from the desktop
// package.json, so there is one place to bump.
//
// Steps:
//   1. write thunderbird-addon/build-deps/package.json, refresh its lock file
//   2. copy the source into a temporary folder and zip exactly that
//   3. `npm ci` + build in that folder, copy the .xpi to the version folder
//   4. `npm audit` there, so a vulnerable package shows before ATN sees it
//   5. write NOTES.md, remove the temporary folder
// `--zip-only` stops after step 2 (and still writes NOTES.md).
// `--keep-stage` keeps the temporary folder and prints where it is.
import { ZipArchive } from "archiver";
import { cpSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execSync } from "node:child_process";

const root = resolve(import.meta.dirname, "..");
const depsDir = resolve(root, "thunderbird-addon", "build-deps");

const desktopPkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
const uploadsRoot = process.env.DAYNIZER_ATN_UPLOADS
  ? resolve(process.env.DAYNIZER_ATN_UPLOADS)
  : resolve(root, "..", "ATN uploads");
const outDir = resolve(uploadsRoot, desktopPkg.version);
mkdirSync(outDir, { recursive: true });
const stage = mkdtempSync(join(tmpdir(), `daynizer-addon-source-${desktopPkg.version}-`));
const zipPath = resolve(outDir, "daynizer-addon-listed-source.zip");
const xpiPath = resolve(outDir, "daynizer-addon-listed.xpi");
const notesPath = resolve(outDir, "NOTES.md");
const keepStage = process.argv.includes("--keep-stage");
console.log(`Output folder: ${outDir}`);
console.log(`Working in:    ${stage}`);
const zipOnly = process.argv.includes("--zip-only");

const desktop = desktopPkg;
const version = desktop.version;

// Everything the add-on bundle imports (src/ + thunderbird-addon/), and the
// build tools. Ranges are copied from the desktop package.json.
const ADDON_DEPS = ["@event-calendar/core", "ical.js", "nanoid", "qrcode", "react", "react-dom", "rrule", "sql.js", "tsdav"];
const ADDON_BUILD_DEPS = ["archiver", "rolldown"];

function pick(names) {
  const out = {};
  for (const n of names) {
    const range = desktop.dependencies?.[n] ?? desktop.devDependencies?.[n];
    if (!range) throw new Error(`${n} is not in package.json; update ADDON_DEPS in ${import.meta.filename}`);
    out[n] = range;
  }
  return out;
}

const run = (cmd, cwd) => execSync(cmd, { cwd, stdio: "inherit" });

// ---- 1. the add-on's own package.json + lock ----
const addonPkg = {
  name: "daynizer-thunderbird-addon",
  version,
  description: "Daynizer for Thunderbird: build of the add-on submitted to addons.thunderbird.net.",
  license: desktop.license,
  author: desktop.author,
  private: true,
  type: "module",
  scripts: {
    "build:addon:listed": "node thunderbird-addon/build.mjs --mode listed",
    "package:addon:listed": "npm run build:addon:listed && node scripts/package-addon-xpi.mjs --listed"
  },
  dependencies: pick(ADDON_DEPS),
  devDependencies: pick(ADDON_BUILD_DEPS),
  // archiver 8 asks for readdir-glob ^3, which pulls minimatch 10 (GHSA-g3hv-75wg-m249,
  // fixed in minimatch 11.0.1). readdir-glob 4 is the same API on minimatch 11.
  // Drop this once archiver depends on readdir-glob 4 itself.
  overrides: { "readdir-glob": "^4.0.0" }
};
mkdirSync(depsDir, { recursive: true });
writeFileSync(resolve(depsDir, "package.json"), JSON.stringify(addonPkg, null, 2) + "\n");
console.log("Refreshing thunderbird-addon/build-deps/package-lock.json ...");
run("npm install --package-lock-only --ignore-scripts --no-audit --no-fund", depsDir);

// The upload must match committed code. Shared UI and scripts are in this repo;
// thunderbird-addon/ (incl. build-deps/) is its own repo (tasks-thunderbird-addon).
let dirty = "";
try {
  dirty = execSync("git status --porcelain -- src package.json package-lock.json scripts", { cwd: root }).toString().trim();
  if (dirty) {
    console.warn("\nWARNING: uncommitted changes will be included in the source zip:\n" + dirty);
    console.warn("For a real ATN submission, commit them first (and sync + commit thunderbird-addon/ in its own repo).\n");
  }
} catch {
  /* not a git checkout; nothing to check */
}

// ---- 2. stage the source and zip exactly that ----
const BUILD_MD = `# Daynizer for Thunderbird ${version}: build instructions

This archive is the complete source of the Daynizer add-on submitted to
addons.thunderbird.net. The submitted .xpi is produced by Rolldown (with
Oxc minification) from the TypeScript/React source below, using exactly these
steps in a clean copy of this archive. Nothing is obfuscated.

## Requirements

- Node.js 24 or newer (built with v${process.versions.node})
- npm 11

## Build

    npm ci
    npm run package:addon:listed

Output: \`daynizer-addon-listed.xpi\` (and the unpacked build in
\`dist-addon-listed/\`).

## Layout

- \`package.json\`, \`package-lock.json\`: the add-on build's packages only
  (the desktop app shares the UI code but is built separately).
- \`thunderbird-addon/\`: add-on specific code. \`background/\` is the background
  script (storage via sql.js, CalDAV/CardDAV sync over https only, freemium
  entitlement), \`tab/\` hosts the UI, \`manifest.json\` is the base manifest (the
  build sets the version from package.json and the listed add-on id),
  \`build.mjs\` is the build script (\`--mode listed\`).
- \`src/\`: the React UI shared with the Daynizer desktop app.
- \`scripts/package-addon-xpi.mjs\`: zips the build output into the .xpi.
`;

cpSync(resolve(depsDir, "package.json"), resolve(stage, "package.json"));
cpSync(resolve(depsDir, "package-lock.json"), resolve(stage, "package-lock.json"));
for (const f of ["tsconfig.json", "scripts/package-addon-xpi.mjs", "LICENSE"]) {
  cpSync(resolve(root, f), resolve(stage, f));
}
cpSync(resolve(root, "src"), resolve(stage, "src"), { recursive: true });
const skip = ["experiments", "build-deps", "node_modules"].map((d) => resolve(root, "thunderbird-addon", d));
cpSync(resolve(root, "thunderbird-addon"), resolve(stage, "thunderbird-addon"), {
  recursive: true,
  filter: (src) => !skip.some((d) => src === d || src.startsWith(d + "\\") || src.startsWith(d + "/"))
});
writeFileSync(resolve(stage, "BUILD.md"), BUILD_MD);

if (existsSync(zipPath)) unlinkSync(zipPath);
await new Promise((done, fail) => {
  const output = createWriteStream(zipPath);
  const archive = new ZipArchive({ zlib: { level: 9 } });
  output.on("close", () => {
    console.log(`${zipPath} written (${archive.pointer()} bytes)`);
    done();
  });
  archive.on("error", fail);
  archive.pipe(output);
  archive.directory(stage, false);
  archive.finalize();
});

let audit = "not run (--zip-only)";
let bundle = null;
if (!zipOnly) {
  // ---- 3. build the .xpi from that source, as the reviewer will ----
  console.log("\nBuilding the .xpi from the staged source (npm ci, then package:addon:listed) ...");
  run("npm ci --no-audit --no-fund", stage);
  run("npm run package:addon:listed", stage);
  cpSync(resolve(stage, "daynizer-addon-listed.xpi"), xpiPath);
  console.log(`daynizer-addon-listed.xpi copied to ${outDir} (version ${version}).`);
  const assets = resolve(stage, "dist-addon-listed", "assets");
  bundle = existsSync(assets) ? readdirSync(assets).find((f) => /^tab-.*\.js$/.test(f)) ?? null : null;

  // ---- 4. known vulnerabilities in the add-on's packages (high and critical) ----
  console.log("\nnpm audit of the add-on's packages:");
  try {
    run("npm audit --audit-level=high", stage);
    audit = "no high or critical issues";
  } catch {
    console.warn("\nWARNING: npm audit found high or critical issues above. ATN will reject them; fix before uploading.");
    audit = "HIGH OR CRITICAL ISSUES: fix before uploading";
    process.exitCode = 1;
  }
}

// ---- 5. NOTES.md ----
writeNotes();
if (keepStage) console.log(`\nThe temporary folder is kept: ${stage}`);
else rmSync(stage, { recursive: true, force: true });
console.log(`\nUpload from ${outDir}: daynizer-addon-listed.xpi and daynizer-addon-listed-source.zip.`);
console.log("Next: npm run lint:addon (webext-linter on these two files).");

function fileFacts(p) {
  if (!existsSync(p)) return "not built";
  const sha = createHash("sha256").update(readFileSync(p)).digest("hex");
  return `${statSync(p).size} bytes, SHA-256 ${sha}`;
}

function gitShort(cwd) {
  try {
    return execSync("git rev-parse --short HEAD", { cwd, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  } catch {
    return null;
  }
}

// The section of ../ATN-SUBMISSION.md for this version ("## 20. 0.9.5 update: ..."),
// and the indented block after a bold line such as "**Release notes ...".
function submissionSection() {
  const p = resolve(root, "..", "ATN-SUBMISSION.md");
  if (!existsSync(p)) return [];
  const lines = readFileSync(p, "utf8").split(/\r?\n/);
  const head = new RegExp(`^## \\d+\\. ${version.replace(/\./g, "\\.")}(\\s|:|$)`);
  const start = lines.findIndex((l) => head.test(l));
  if (start < 0) return [];
  let end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  if (end < 0) end = lines.length;
  return lines.slice(start, end);
}

function blockAfter(section, label) {
  const i = section.findIndex((l) => label.test(l));
  if (i < 0) return null;
  const out = [];
  let j = i + 1;
  while (j < section.length && section[j].trim() === "") j++;
  for (; j < section.length; j++) {
    const l = section[j];
    if (l.startsWith("    ")) out.push(l.slice(4));
    else if (l.trim() === "") out.push("");
    else break;
  }
  while (out.length && out[out.length - 1] === "") out.pop();
  return out.length ? out.join("\n") : null;
}

function writeNotes() {
  const desktopCommit = gitShort(root);
  const mirrorDir = resolve(root, "..", "tasks-thunderbird-addon");
  const mirrorCommit = existsSync(mirrorDir) ? gitShort(mirrorDir) : null;
  const facts = [
    "<!-- build-info:start (rewritten by npm run package:addon:source; edit outside this block) -->",
    "## Build",
    "",
    `- Built: ${new Date().toISOString()}`,
    `- Desktop repo commit: ${desktopCommit ?? "unknown"}${dirty ? " WITH UNCOMMITTED CHANGES (commit first for a real upload)" : ""}`,
    `- Add-on mirror (tasks-thunderbird-addon) commit: ${mirrorCommit ?? "unknown"}`,
    `- Bundle: ${bundle ? `assets/${bundle}` : "unknown"}`,
    `- daynizer-addon-listed.xpi: ${fileFacts(xpiPath)}${zipOnly && existsSync(xpiPath) ? " (LEFT FROM AN EARLIER RUN, not built from this source zip)" : ""}`,
    `- daynizer-addon-listed-source.zip: ${fileFacts(zipPath)}`,
    `- npm audit: ${audit}`,
    "<!-- build-info:end -->"
  ].join("\n");

  let text;
  if (existsSync(notesPath)) {
    text = readFileSync(notesPath, "utf8");
    const a = text.indexOf("<!-- build-info:start");
    const b = text.indexOf("<!-- build-info:end -->");
    if (a >= 0 && b > a) text = text.slice(0, a) + facts + text.slice(b + "<!-- build-info:end -->".length);
    else text = facts + "\n\n" + text;
  } else {
    const section = submissionSection();
    const release = blockAfter(section, /^\*\*Release notes/i);
    const reviewer = blockAfter(section, /^\*\*Notes to reviewer/i);
    const missing = "Not written yet. Write the whole text here, complete, never \"add to the earlier notes\".";
    text = [
      `# Daynizer for Thunderbird ${version}: ATN upload`,
      "",
      "On addons.thunderbird.net: Daynizer > Upload New Version.",
      "",
      "- Add-on file: `daynizer-addon-listed.xpi` (this folder)",
      "- Source code: `daynizer-addon-listed-source.zip` (this folder)",
      "- Release notes and notes to reviewer: the two blocks below, pasted as they are.",
      "",
      facts,
      "",
      "<!-- lint-info:start (rewritten by npm run lint:addon; edit outside this block) -->",
      "## webext-linter",
      "",
      "Not run yet. In tasks-desktop: `npm run lint:addon`.",
      "<!-- lint-info:end -->",
      "",
      "## Release notes (version notes field, paste as is)",
      "",
      release ? "```text\n" + release + "\n```" : missing,
      "",
      "## Notes to reviewer (paste as is)",
      "",
      reviewer ? "```text\n" + reviewer + "\n```" : missing,
      ""
    ].join("\n");
  }
  // The reviewer notes name the bundle file; keep that name current.
  if (bundle) text = text.replace(/assets\/tab-[A-Za-z0-9_-]+\.js/g, `assets/${bundle}`);
  writeFileSync(notesPath, text);
  console.log(`${notesPath} written.`);
}
