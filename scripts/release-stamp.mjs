// node scripts/release-stamp.mjs <x.y.z>: set the version in package.json and
// src/version.ts before the release build. CI runs it on its own checkout,
// so main keeps the version it was pushed with; npm and the tag have the new one.
import { readFileSync, writeFileSync } from "node:fs";
import { stampVersion } from "./release-lib.mjs";

const v = process.argv[2];
const pkgFile = new URL("../package.json", import.meta.url);
const tsFile = new URL("../src/version.ts", import.meta.url);
try {
  const out = stampVersion({ packageJson: readFileSync(pkgFile, "utf8"), versionTs: readFileSync(tsFile, "utf8") }, v ?? "");
  writeFileSync(pkgFile, out.packageJson);
  writeFileSync(tsFile, out.versionTs);
  console.log(`[release-stamp] package.json and src/version.ts now say ${v}.`);
} catch (err) {
  console.error(`[release-stamp] ${err.message}`);
  process.exit(1);
}
