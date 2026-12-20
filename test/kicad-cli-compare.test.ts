/**
 * check_local's compare placed against the change, with the real kicad-cli
 * (skipped without KiCad, except where HEYPCB_REQUIRE_KICAD_CLI=1 makes a
 * missing one fail): a footprint moved onto its neighbour gives findings
 * KiCad reports at the moved footprint, every one of them counted at the
 * change. A text add_text_local wrote, the change with nothing at it, is
 * held on the KiCad 8 and 10 fixtures by kicad-cli-board.test.ts's own
 * runs. One kicad-cli at a time: run this file with --test-concurrency=1
 * beside the other kicad-cli tests.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import path from "node:path";
import { Auth } from "../src/auth.ts";
import { loadConfig } from "../src/config.ts";
import { CredentialStore } from "../src/credentials.ts";
import { findKicadCli } from "../src/kicad-cli.ts";
import { callLocalTool } from "../src/local-tools.ts";
import { copyFixture, tmpDir } from "./helpers.ts";

const required = process.env.HEYPCB_REQUIRE_KICAD_CLI === "1";
const cli = await findKicadCli().catch((err) => {
  if (required) throw err;
  return null;
});
const needsKicad = { skip: cli ? false : "kicad-cli is not installed" };

function ctx(home: string) {
  const r = loadConfig({});
  assert.ok(r.ok);
  return { config: r.config, auth: new Auth(r.config, new CredentialStore(path.join(home, ".config", "heypcb", "c.json"))), home };
}
type Body = Record<string, any>;
async function call(home: string, name: string, args: Record<string, unknown>): Promise<{ isError: boolean; body: Body }> {
  const res = await callLocalTool(ctx(home), name, args);
  return { isError: res.isError === true, body: res.structuredContent as Body };
}

test("compare after a footprint moved onto its neighbour: what KiCad finds there is counted at the change, with the reason", needsKicad, async () => {
  const home = tmpDir();
  const root = await copyFixture("blinky2", home);
  const pcb = path.join(root, "blinky.kicad_pcb");
  const before = await call(home, "check_local", { path: root, kind: "drc" });
  assert.equal(before.isError, false, JSON.stringify(before.body));
  // R2 from (120, 100) to (112.5, 100): its courtyard over R1's, its GND pad on R1's LED track.
  const text = await fsp.readFile(pcb, "utf8");
  assert.equal(text.split("(at 120 100)").length, 2);
  await fsp.writeFile(pcb, text.replace("(at 120 100)", "(at 112.5 100)"));
  const after = await call(home, "check_local", { path: root, kind: "drc", compare: true });
  assert.equal(after.isError, false, JSON.stringify(after.body));
  const c = after.body.compare;
  assert.ok(c.counts.new > 0, `KiCad reports the overlap: ${JSON.stringify(c.counts)}`);
  assert.equal(c.atChange.counts.new, c.counts.new, `every new finding is at the moved footprint: ${JSON.stringify(c.atChange)}`);
  assert.equal(c.elsewhere.counts.new, 0);
  assert.equal(c.verdict.startsWith(`The change added ${c.counts.new} finding`), true, c.verdict);
  assert.deepEqual(c.change.items.map((i: Body) => [i.how, i.what]), [["changed", "footprint R2"]]);
  assert.deepEqual(c.change.nets, ["GND", "LED"]);
  for (const f of c.atChange.new) assert.match(f.why, /footprint R2, which the change touched|whose copper changed|within 3 mm/, JSON.stringify(f));
  assert.ok(c.atChange.new.some((f: Body) => /courtyard/.test(f.type)), `a courtyard finding among them: ${c.atChange.new.map((f: Body) => f.type).join(", ")}`);
});
