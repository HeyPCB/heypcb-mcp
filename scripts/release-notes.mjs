// node scripts/release-notes.mjs <x.y.z>: CHANGELOG.md's section for that
// version, ready for a GitHub release, or nothing when it has none (the
// release then carries only GitHub's list of the pull requests it holds).
import { readFileSync } from "node:fs";
import { changelogSection } from "./release-lib.mjs";

process.stdout.write(changelogSection(readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8"), process.argv[2] ?? ""));
