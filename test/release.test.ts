import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const root = process.cwd(); // the runner starts the tests in the package root

// scripts/release-lib.mjs is plain JavaScript that CI runs as it is; load it the same way.
const lib = await import(pathToFileURL(path.join(root, "scripts", "release-lib.mjs")).href);

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const base = { pkgVersion: "0.1.10", npmVersions: ["0.1.8", "0.1.9", "0.1.10"], tags: [{ name: "v0.1.10", sha: OLD }], head: HEAD, mainHead: HEAD };

test("a push to main without a version bump releases the next patch", () => {
  const p = lib.planRelease(base);
  assert.deepEqual([p.version, p.publish, p.tagged, p.release], ["0.1.11", true, false, true]);
});

test("a hand bump past everything released is used as it is", () => {
  const p = lib.planRelease({ ...base, pkgVersion: "0.2.0" });
  assert.deepEqual([p.version, p.publish, p.tagged], ["0.2.0", true, false]);
});

test("a version only a tag has, or one behind npm, is not reused: the next patch after the highest", () => {
  assert.equal(lib.planRelease({ ...base, tags: [...base.tags, { name: "v0.1.11", sha: OLD }] }).version, "0.1.12");
  assert.equal(lib.planRelease({ ...base, pkgVersion: "0.1.4" }).version, "0.1.11");
  assert.equal(lib.planRelease({ ...base, npmVersions: ["0.1.9", "0.1.10", "0.1.12"] }).version, "0.1.13");
});

test("the next patch counts by number, not by text", () => {
  assert.equal(lib.planRelease({ ...base, npmVersions: ["0.1.9", "0.1.10"], tags: [] }).version, "0.1.11");
  assert.equal(lib.nextPatch("1.9.99"), "1.9.100");
  assert.equal(lib.cmp("0.1.10", "0.1.9"), 1);
});

test("a re-run of a commit already tagged and on npm publishes nothing, but still makes a missing GitHub release", () => {
  const p = lib.planRelease({ ...base, tags: [{ name: "v0.1.10", sha: HEAD }] });
  assert.deepEqual([p.version, p.publish, p.tagged, p.release], ["0.1.10", false, true, true]);
});

test("a run that tagged its commit but stopped before npm publishes that version on the re-run", () => {
  const p = lib.planRelease({ ...base, tags: [...base.tags, { name: "v0.1.11", sha: HEAD }] });
  assert.deepEqual([p.version, p.publish, p.tagged], ["0.1.11", true, true]);
});

test("a tag here that is older than npm's latest is refused: npm would make it latest", () => {
  assert.throws(() => lib.planRelease({ ...base, tags: [{ name: "v0.1.9", sha: HEAD }], npmVersions: ["0.1.10"] }), /older than npm's 0.1.10/);
});

test("a commit that is no longer main's tip releases nothing: the newer commit's run does", () => {
  const p = lib.planRelease({ ...base, mainHead: OLD });
  assert.deepEqual([p.version, p.publish, p.release], [null, false, false]);
});

test("the first release ever is package.json's version; a version that is not x.y.z is refused", () => {
  assert.equal(lib.planRelease({ ...base, npmVersions: [], tags: [] }).version, "0.1.10");
  assert.throws(() => lib.planRelease({ ...base, pkgVersion: "0.2.0-beta.1" }), /not x\.y\.z/);
});

test("the release stamp sets package.json and src/version.ts and nothing else", () => {
  const packageJson = readFileSync(path.join(root, "package.json"), "utf8");
  const versionTs = readFileSync(path.join(root, "src", "version.ts"), "utf8");
  const out = lib.stampVersion({ packageJson, versionTs }, "9.8.7");
  assert.equal(JSON.parse(out.packageJson).version, "9.8.7");
  assert.deepEqual({ ...JSON.parse(out.packageJson), version: null }, { ...JSON.parse(packageJson), version: null });
  assert.match(out.versionTs, /^export const VERSION = "9\.8\.7";$/m);
  assert.equal(out.versionTs.replace("9.8.7", ""), versionTs.replace(/"\d+\.\d+\.\d+"/, '""'));
  assert.throws(() => lib.stampVersion({ packageJson, versionTs }, "latest"), /not x\.y\.z/);
});

test("release notes are the CHANGELOG section, with each paragraph and list item on one line", () => {
  const changelog = [
    "# Changelog", "", "## 0.2.0", "", "### This package", "", "- **One.** A long", "  item that wraps.", "- Two.", "",
    "A paragraph", "that wraps.", "", "```sh", "keep", "these lines", "```", "", "## 0.1.9", "", "- Old.",
  ].join("\n");
  assert.equal(
    lib.changelogSection(changelog, "0.2.0"),
    ["### This package", "", "- **One.** A long item that wraps.", "- Two.", "", "A paragraph that wraps.", "", "```sh", "keep", "these lines", "```"].join("\n"),
  );
  assert.equal(lib.changelogSection(changelog, "0.1.9"), "- Old.");
  assert.equal(lib.changelogSection(changelog, "3.0.0"), "");
});
