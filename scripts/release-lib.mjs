// What the release scripts decide, with no I/O, so test/release.test.ts can
// try every case: release-check.mjs, release-stamp.mjs and release-notes.mjs
// do the reading and writing.

const PLAIN = /^\d+\.\d+\.\d+$/;

/** -1, 0 or 1, comparing x.y.z versions by number. */
export function cmp(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  return 0;
}

/** 0.1.9 -> 0.1.10 */
export function nextPatch(v) {
  const [x, y, z] = v.split(".").map(Number);
  return `${x}.${y}.${z + 1}`;
}

/**
 * Which version this push to main releases. Every push to main is a release.
 *
 *   head is not main's tip any more      -> nothing: the newer commit's run releases this one with it
 *   a v<x.y.z> tag already points at head -> that version (a re-run: publish it if npm lacks it,
 *                                            and make the GitHub release if it is missing)
 *   package.json's version is past every version npm and the tags have
 *                                         -> that version (a hand bump, as a mirrored release has)
 *   anything else                        -> the next patch after the highest of them
 *
 * tags: [{ name: "v0.1.9", sha }] with sha the commit the tag points at.
 * Returns { version, publish, tagged, release, why }; throws on a state it must not guess about.
 */
export function planRelease({ pkgVersion, npmVersions, tags, head, mainHead }) {
  if (!PLAIN.test(pkgVersion)) throw new Error(`package.json's version "${pkgVersion}" is not x.y.z.`);
  if (mainHead && head !== mainHead) {
    return { version: null, publish: false, tagged: false, release: false, why: `main has moved on to ${mainHead.slice(0, 7)}; that commit's run releases this one with it.` };
  }
  const tagged = tags.filter((t) => /^v\d+\.\d+\.\d+$/.test(t.name)).map((t) => ({ version: t.name.slice(1), sha: t.sha }));
  const known = [...new Set([...npmVersions.filter((v) => PLAIN.test(v)), ...tagged.map((t) => t.version)])].sort(cmp);
  const top = known.length ? known[known.length - 1] : null;

  const here = tagged.filter((t) => t.sha === head).map((t) => t.version).sort(cmp);
  if (here.length) {
    const version = here[here.length - 1];
    if (npmVersions.includes(version)) return { version, publish: false, tagged: true, release: true, why: `v${version} is tagged here and on npm already.` };
    const npmTop = npmVersions.filter((v) => PLAIN.test(v)).sort(cmp).pop();
    if (npmTop && cmp(version, npmTop) < 0) throw new Error(`v${version} is tagged here but older than npm's ${npmTop}; npm would make it latest.`);
    return { version, publish: true, tagged: true, release: true, why: `v${version} is tagged here but not on npm yet.` };
  }
  if (!known.includes(pkgVersion) && (!top || cmp(pkgVersion, top) > 0)) {
    return { version: pkgVersion, publish: true, tagged: false, release: true, why: `package.json's ${pkgVersion} is new${top ? ` (the highest so far is ${top})` : ""}.` };
  }
  const version = nextPatch(top);
  return { version, publish: true, tagged: false, release: true, why: `the next patch after ${top} (package.json says ${pkgVersion}).` };
}

/** package.json and src/version.ts with the version set to v; throws if either has no version to set. */
export function stampVersion({ packageJson, versionTs }, v) {
  if (!PLAIN.test(v)) throw new Error(`"${v}" is not x.y.z.`);
  const versionLine = /^(\s*"version":\s*)"[^"]*"/m;
  const constLine = /^export const VERSION = "[^"]*";$/m;
  if (!versionLine.test(packageJson)) throw new Error("package.json has no version line.");
  if (!constLine.test(versionTs)) throw new Error("src/version.ts has no VERSION line.");
  return {
    packageJson: packageJson.replace(versionLine, `$1"${v}"`),
    versionTs: versionTs.replace(constLine, `export const VERSION = "${v}";`),
  };
}

/**
 * CHANGELOG.md's section for version v, for a GitHub release: "" when it has
 * none. GitHub shows each newline in a release as a line break, so the
 * hard-wrapped lines of a paragraph or a list item are joined into one.
 */
export function changelogSection(changelog, v) {
  const lines = changelog.split("\n");
  const start = lines.findIndex((l) => l.trim() === `## ${v}`);
  if (start < 0) return "";
  let end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  if (end < 0) end = lines.length;
  const out = [];
  let fenced = false;
  for (const line of lines.slice(start + 1, end)) {
    if (/^\s*```/.test(line)) fenced = !fenced;
    const prev = out[out.length - 1];
    const continues =
      !fenced && !/^\s*```/.test(line) && line.trim() !== "" && prev !== undefined && prev.trim() !== "" &&
      !/^\s*([-*+] |\d+\. |#|\||>)/.test(line) && !/^\s*(#|\||```)/.test(prev);
    if (continues) out[out.length - 1] = `${prev.trimEnd()} ${line.trim()}`;
    else out.push(line);
  }
  return out.join("\n").trim();
}
