import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { VERSION } from "../src/version.ts";
import { LOCAL_TOOLS } from "../src/local-tools.ts";
import { SERIAL_TOOLS } from "../src/serial.ts";
import { OFFLINE_CATALOG } from "../src/catalog.ts";

const root = process.cwd();
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));

test("the version in the code is the package's", () => {
  assert.equal(VERSION, pkg.version);
});

test("the package is a self-contained bin: no runtime dependency to resolve on the user's computer", () => {
  assert.equal(pkg.name, "@heypcb/mcp");
  assert.deepEqual(pkg.bin, { "heypcb-mcp": "dist/cli.js" });
  assert.equal(pkg.dependencies, undefined, "everything is bundled into dist/cli.js at the locked versions");
  assert.equal(pkg.engines.node, ">=18");
  assert.equal(pkg.license, "MIT");
  assert.ok(pkg.files.includes("dist/cli.js") && pkg.files.includes("LICENSE") && pkg.files.includes("README.md"));
  for (const [name, version] of Object.entries<string>(pkg.devDependencies)) assert.match(version, /^\d+\.\d+\.\d+$/, `${name} is pinned exactly`);
});

const PUBLIC_REPO = "HeyPCB/heypcb-mcp";

test("package.json links the public source repository, and only it", () => {
  assert.deepEqual(pkg.repository, { type: "git", url: `git+https://github.com/${PUBLIC_REPO}.git` });
  assert.deepEqual(pkg.bugs, { url: `https://github.com/${PUBLIC_REPO}/issues` });
  assert.equal(pkg.homepage, "https://heypcb.ai/mcp");
  const text = JSON.stringify(pkg);
  const repos = [...text.matchAll(/github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?(?=[/"#?]|$)/gi)].map((m) => `${m[1]}/${m[2]}`);
  assert.deepEqual([...new Set(repos)], [PUBLIC_REPO], "every GitHub link is the public repository");
});

function* textFiles(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (["node_modules", "dist", ".test-build", ".git"].includes(name)) continue;
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) yield* textFiles(p);
    else if (!/\.(?:tgz|png|jpe?g|gif|ico|zip)$/i.test(name)) yield p;
  }
}

// Check the public destination directly. Never put a list of private names in public source.
test("repository links stay public and source has no credential-shaped strings outside test fixtures", () => {
  const repoLink = /(?:github\.com[/:]|raw\.githubusercontent\.com\/)([\w.-]+\/[\w.-]+)/gi;
  const key = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|npm_|sk_live_|sk-)[A-Za-z0-9_-]{20,}/;
  const accountToken = /\bhpcb_(?:pk|at|rt)_[A-Za-z0-9]{16,}/;
  const hits: string[] = [];
  let files = 0;
  for (const file of textFiles(root)) {
    files++;
    const rel = path.relative(root, file);
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((line, i) => {
      const otherRepo = [...line.matchAll(repoLink)].some((m) => m[1].replace(/\.$/, "").replace(/\.git$/, "") !== PUBLIC_REPO);
      if (otherRepo || key.test(line) || (!rel.startsWith(`test${path.sep}`) && accountToken.test(line))) {
        hits.push(`${rel}:${i + 1}`); // Never echo a possible credential to CI.
      }
    });
  }
  assert.ok(files > 20, `scanned ${files} files: a scan of nothing is not a clean scan`);
  assert.deepEqual(hits, []);
});

test("the public repository's CI tests every pull request and is the one publisher, with provenance", () => {
  // In this package's source it waits in mirror/, which the release script moves to the root.
  const where = [path.join(root, "mirror", ".github", "workflows", "ci.yml"), path.join(root, ".github", "workflows", "ci.yml")].find((p) => existsSync(p));
  assert.ok(where, "the CI workflow is in mirror/ or at the root");
  const ci = readFileSync(where, "utf8");
  assert.match(ci, /\n  pull_request:\n/);
  assert.match(ci, /npm publish --access public --provenance --ignore-scripts/);
  assert.match(ci, /id-token: write/);
  assert.match(ci, /NODE_AUTH_TOKEN: \$\{\{ secrets\.NPM_TOKEN \}\}/);
  assert.match(ci, /node scripts\/release-check\.mjs/);
  // Every push to main is a release: the version is stamped on CI's own checkout, then tagged and released on GitHub.
  assert.match(ci, /node scripts\/release-stamp\.mjs "\$\{\{ steps\.release\.outputs\.version \}\}"/);
  assert.match(ci, /contents: write/);
  assert.match(ci, /gh release create "v\$VERSION" --verify-tag/);
  assert.doesNotMatch(ci, /\.\.\//, "nothing outside the package: the public repository holds only it");
  for (const doc of ["CONTRIBUTING.md", "SECURITY.md"]) {
    assert.ok(existsSync(path.join(root, "mirror", doc)) || existsSync(path.join(root, doc)), doc);
  }
});

test("the README names every local tool and the one-line installs", () => {
  const readme = readFileSync(path.join(root, "README.md"), "utf8");
  const local = readme.split("\n## The local server")[1].split("\n### ")[0];
  const rows = [...local.matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1]);
  assert.deepEqual(rows.sort(), [...LOCAL_TOOLS, ...SERIAL_TOOLS].map((t) => t.name).sort());
  assert.ok(readme.includes("claude mcp add --transport http heypcb https://api.heypcb.ai/mcp"));
  assert.ok(readme.includes("claude mcp add heypcb -- npx -y @heypcb/mcp"));
});

test("the README's tool list is the remote server's: one row for every tool the offline catalog names, in its words, and no other", () => {
  const readme = readFileSync(path.join(root, "README.md"), "utf8");
  const start = readme.indexOf("\n## Tools\n");
  const end = readme.indexOf("\n## The local server");
  assert.ok(start >= 0 && end > start, "the README has a Tools section, then the local server's");
  const found = [...readme.slice(start, end).matchAll(/^\| `([a-z_]+)` \| (.*) \|$/gm)];
  // One row each: a second row for a tool, in other words, would hide behind fromEntries below (the last row wins).
  assert.deepEqual(found.map((m) => m[1]).filter((name, i, names) => names.indexOf(name) !== i), [], "tools with more than one row");
  const rows = Object.fromEntries(found.map((m) => [m[1], m[2]]));
  // The catalog's one-line summary, without what it adds while HeyPCB is not connected.
  const summaries = Object.fromEntries(OFFLINE_CATALOG.map((t) => [t.name, String(t.description).split(" (HeyPCB is not connected yet")[0]]));
  assert.deepEqual(Object.keys(rows).sort(), Object.keys(summaries).sort());
  for (const [name, summary] of Object.entries(summaries)) assert.equal(rows[name], summary, name);
});
