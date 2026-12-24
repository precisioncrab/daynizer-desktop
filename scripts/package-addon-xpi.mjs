// Zips dist-addon/ into daynizer-addon.xpi, or, with `--listed`,
// dist-addon-listed/ into daynizer-addon-listed.xpi (the Experiment-free ATN
// build from `thunderbird-addon/build.mjs --mode listed`). With `--test` too
// (the `--mode listed-test` build), daynizer-addon-test-<version>.xpi, so each
// test build's file says which one it is.
//
// Where the file goes:
//   - no --out-dir: the folder this script's parent is (the source root). This
//     is what the reviewer gets when they build the source zip with
//     `npm run package:addon:listed`, and what BUILD.md in that zip says.
//   - `--out-dir <dir>`: that folder (created if missing). A leading "~" is the
//     home folder. The desktop repo's npm scripts use it so no .xpi is left loose
//     in the repo root: local builds go to release/addon/, test builds to
//     ~/Test Builds/Daynizer/.
// With `--test`, older daynizer-addon-test-*.xpi files in the output folder are
// removed first, so the folder holds only the build being tested.
//
// Replaces a prior PowerShell `Compress-Archive` step: that produced a zip
// that generic tools (Python's zipfile, Info-ZIP) read as perfectly valid,
// but Thunderbird's own jar reader failed to resolve files inside it
// (NS_ERROR_FILE_NOT_FOUND loading experiments/caldavNet/schema.json),
// making the .xpi uninstallable -- confirmed 2026-09-16 by rebuilding with
// Python's zipfile instead, which installed fine. `archiver` (a
// declared dev dependency) produces a standard zip the same way.
import { ZipArchive } from "archiver";
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const listed = process.argv.includes("--listed");
const srcDir = resolve(root, listed ? "dist-addon-listed" : "dist-addon");
const test = process.argv.includes("--test");

const outArg = process.argv.indexOf("--out-dir");
let outDir = root;
if (outArg >= 0) {
  const given = process.argv[outArg + 1];
  if (!given) throw new Error("--out-dir needs a folder");
  outDir = given === "~" || given.startsWith("~/") || given.startsWith("~\\")
    ? join(homedir(), given.slice(1))
    : resolve(root, given);
}
mkdirSync(outDir, { recursive: true });

const outName = test
  ? `daynizer-addon-test-${JSON.parse(readFileSync(resolve(srcDir, "manifest.json"), "utf8")).version}.xpi`
  : listed ? "daynizer-addon-listed.xpi" : "daynizer-addon.xpi";
const outPath = resolve(outDir, outName);

if (test) {
  for (const f of readdirSync(outDir)) {
    if (/^daynizer-addon-test-.*\.xpi$/.test(f) && f !== outName) {
      unlinkSync(resolve(outDir, f));
      console.log(`Removed the older test build ${f}`);
    }
  }
}
if (existsSync(outPath)) unlinkSync(outPath);

const output = createWriteStream(outPath);
const archive = new ZipArchive({ zlib: { level: 9 } });

output.on("close", () => {
  console.log(`${outPath} written (${archive.pointer()} bytes)`);
});
archive.on("error", (err) => {
  throw err;
});

archive.pipe(output);
archive.directory(srcDir, false);
await archive.finalize();
