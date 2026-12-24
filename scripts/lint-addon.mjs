// Runs Thunderbird's webext-linter on an add-on build in a temporary folder, so
// its work folders (sca-review-*, xpi-review-*, which it makes beside the .xpi it
// is given) never land in the repo or in the upload folder.
//
//   npm run lint:addon                  the ATN upload of this version:
//                                       ../ATN uploads/<version>/daynizer-addon-listed.xpi
//                                       with its source zip (source code review mode)
//   npm run lint:addon -- 0.9.6         the same for another version folder
//   npm run lint:addon -- --xpi <file>  any .xpi (a test build), without the source
//   npm run lint:addon -- --xpi <file> --source <zip>
//
// Where the linter is: ~/webext-linter (a clone of Thunderbird's webext-linter,
// with `npm install` done), or the folder in WEBEXT_LINTER. The linter runs with
// that folder as its working folder, so its download cache (WEBEXT-LINTER-CACHE)
// stays there. The ATN uploads parent folder can be changed with
// DAYNIZER_ATN_UPLOADS, as in make-addon-source-zip.mjs.
//
// For an upload folder, the result goes into the webext-linter block of its
// NOTES.md. The full report stays in the temporary folder, whose path is printed.
// Exit code: the linter's (0 no errors, 1 errors, 2 the tool failed).
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const root = resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const linterDir = process.env.WEBEXT_LINTER ? resolve(process.env.WEBEXT_LINTER) : join(homedir(), "webext-linter");
const verify = join(linterDir, "verify.js");
if (!existsSync(verify)) {
  console.error(`webext-linter not found: ${verify}. Clone it to ~/webext-linter and run npm install there, or set WEBEXT_LINTER.`);
  process.exit(2);
}

let xpi = opt("--xpi");
let source = opt("--source");
let notesPath = null;
if (xpi) {
  xpi = resolve(xpi);
  if (source) source = resolve(source);
} else {
  const version = args.find((a) => /^\d+\.\d+\.\d+/.test(a)) ?? JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")).version;
  const uploadsRoot = process.env.DAYNIZER_ATN_UPLOADS
    ? resolve(process.env.DAYNIZER_ATN_UPLOADS)
    : resolve(root, "..", "ATN uploads");
  const dir = resolve(uploadsRoot, version);
  xpi = resolve(dir, "daynizer-addon-listed.xpi");
  source = resolve(dir, "daynizer-addon-listed-source.zip");
  notesPath = resolve(dir, "NOTES.md");
}
if (!existsSync(xpi)) {
  console.error(`No such .xpi: ${xpi}. Build it first (npm run package:addon:source, or package:addon:test).`);
  process.exit(2);
}
if (source && !existsSync(source)) {
  console.error(`No such source zip: ${source}.`);
  process.exit(2);
}

const work = mkdtempSync(join(tmpdir(), `daynizer-lint-${basename(xpi, ".xpi")}-`));
const xpiCopy = join(work, basename(xpi));
copyFileSync(xpi, xpiCopy);
const linterArgs = [verify, xpiCopy];
if (source) {
  // The linter wants the source extracted. Windows has bsdtar (reads zip) in
  // System32; Git Bash's own tar earlier on the PATH does not read zip.
  const srcDir = join(work, "source");
  mkdirSync(srcDir);
  const extract = process.platform === "win32"
    ? spawnSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"), ["-xf", source, "-C", srcDir], { stdio: "inherit" })
    : spawnSync("unzip", ["-q", source, "-d", srcDir], { stdio: "inherit" });
  if (extract.status !== 0) {
    console.error("Could not extract the source zip.");
    process.exit(2);
  }
  linterArgs.push("--sca-root", srcDir);
}

console.log(`Linting ${xpi}${source ? `\n   with source ${source}` : ""}\n   in ${work}\n`);
const res = spawnSync(process.execPath, linterArgs, { cwd: linterDir, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
const report = (res.stdout ?? "") + (res.stderr ?? "");
process.stdout.write(report);
const reportPath = join(work, "webext-linter-report.txt");
writeFileSync(reportPath, report);
const code = res.status ?? 2;
const meaning = code === 0 ? "no errors" : code === 1 ? "ERRORS, see the report" : "the linter failed, see the report";
let linterVersion = "unknown";
try {
  linterVersion = JSON.parse(readFileSync(join(linterDir, "package.json"), "utf8")).version;
} catch {
  /* keep "unknown" */
}
console.log(`\nwebext-linter ${linterVersion}: exit ${code} (${meaning}). Full report: ${reportPath}`);

if (notesPath && existsSync(notesPath)) {
  // The report's summary: the lines after its last "Summary" heading, up to a
  // blank line. If there is no such heading, the lines that count errors.
  const lines = report.split(/\r?\n/);
  let at = -1;
  for (let i = lines.length - 1; i >= 0; i--) if (/\bSummary\b/.test(lines[i])) { at = i; break; }
  let picked = [];
  if (at >= 0) {
    let j = at + 1;
    while (j < lines.length && lines[j].trim() === "") j++;
    for (; j < lines.length && lines[j].trim() !== "" && picked.length < 8; j++) picked.push(lines[j]);
  }
  if (!picked.length) picked = lines.filter((l) => /\b\d+\s+error/i.test(l)).slice(-3);
  const summary = picked.map((l) => `    ${l.trim()}`);
  const block = [
    "<!-- lint-info:start (rewritten by npm run lint:addon; edit outside this block) -->",
    "## webext-linter",
    "",
    `- Run: ${new Date().toISOString()}, webext-linter ${linterVersion}, ${source ? "with the source zip (--sca-root)" : "the .xpi alone"}`,
    `- Result: exit ${code} (${meaning})`,
    ...(summary.length ? ["- Summary:", "", ...summary] : []),
    "<!-- lint-info:end -->"
  ].join("\n");
  let text = readFileSync(notesPath, "utf8");
  const a = text.indexOf("<!-- lint-info:start");
  const b = text.indexOf("<!-- lint-info:end -->");
  text = a >= 0 && b > a ? text.slice(0, a) + block + text.slice(b + "<!-- lint-info:end -->".length) : text + "\n" + block + "\n";
  writeFileSync(notesPath, text);
  console.log(`${notesPath} updated.`);
}
process.exit(code);
