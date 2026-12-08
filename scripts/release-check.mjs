// Which version does this push to main release? Every push to main is a
// release; release-lib.mjs's planRelease says which version, from:
//
//   - package.json's version,
//   - the versions npm has (npm cannot be asked -> exit 1: never guess),
//   - the v<x.y.z> tags and main's tip on GitHub (`git ls-remote origin`),
//   - this commit ($GITHUB_SHA, else HEAD).
//
// Writes version, publish, tagged and release (yes|no) to $GITHUB_OUTPUT when
// it is set. Run it by hand to see what a push of HEAD would release.
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { planRelease } from "./release-lib.mjs";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const run = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

let npmVersions = [];
try {
  const parsed = JSON.parse(run("npm", ["view", pkg.name, "versions", "--json", "--prefer-online"]));
  npmVersions = Array.isArray(parsed) ? parsed : [parsed].filter(Boolean);
} catch (err) {
  const text = `${err.stdout ?? ""}${err.stderr ?? ""}`;
  if (!/E404|404 Not Found|is not in this registry/.test(text)) {
    console.error(`[release-check] HOLD: npm could not be asked about ${pkg.name}:\n${text}`);
    process.exit(1);
  }
}

let refs;
try {
  refs = run("git", ["ls-remote", "--tags", "--heads", "origin"]);
} catch (err) {
  console.error(`[release-check] HOLD: GitHub's tags and main could not be read:\n${err.stderr ?? err}`);
  process.exit(1);
}
const byTag = new Map();
let mainHead = null;
for (const line of refs.split("\n")) {
  const [sha, ref] = line.trim().split(/\s+/);
  if (!ref) continue;
  if (ref === "refs/heads/main") mainHead = sha;
  const m = ref.match(/^refs\/tags\/(.+?)(\^\{\})?$/);
  // An annotated tag is listed twice; its ^{} line is the commit it points at.
  if (m && (m[2] || !byTag.has(m[1]))) byTag.set(m[1], sha);
}
const tags = [...byTag].map(([name, sha]) => ({ name, sha }));
const head = process.env.GITHUB_SHA || run("git", ["rev-parse", "HEAD"]).trim();

let plan;
try {
  plan = planRelease({ pkgVersion: pkg.version, npmVersions, tags, head, mainHead });
} catch (err) {
  console.error(`[release-check] HOLD: ${err.message}`);
  process.exit(1);
}
console.log(
  plan.version
    ? `[release-check] ${pkg.name}@${plan.version}: ${plan.why}${plan.publish ? " Publishing." : " Nothing to publish."}`
    : `[release-check] ${head.slice(0, 7)}: ${plan.why}`,
);
if (process.env.GITHUB_OUTPUT) {
  const yes = (b) => (b ? "yes" : "no");
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    `version=${plan.version ?? ""}\npublish=${yes(plan.publish)}\ntagged=${yes(plan.tagged)}\nrelease=${yes(plan.release)}\n`,
  );
}
