import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { test } from "node:test";
import { tmpDir } from "./helpers.ts";

test("a test worker cleans up only its own fixtures, even after a failure", () => {
  const helpers = new URL("./helpers.js", import.meta.url).href;
  for (const fail of [false, true]) {
    const parent = tmpDir();
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { test } from "node:test";
      import { writeFileSync } from "node:fs";
      import { join } from "node:path";
      import { tmpDir } from ${JSON.stringify(helpers)};
      test("fixture", () => {
        writeFileSync(join(tmpDir(), "board"), "data");
        writeFileSync(join(tmpDir("custom-"), "board"), "data");
        writeFileSync(join(process.env.TMPDIR, "heypcb-mcp-neighbor"), "keep");
        if (${fail}) throw new Error("intentional failure");
      });
    `], { env: { ...process.env, TMPDIR: parent, TEMP: parent, TMP: parent }, encoding: "utf8" });
    assert.equal(child.status, fail ? 1 : 0, child.stderr || child.stdout);
    assert.deepEqual(readdirSync(parent), ["heypcb-mcp-neighbor"]);
  }
});
