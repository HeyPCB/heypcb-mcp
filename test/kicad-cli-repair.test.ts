import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { Auth } from "../src/auth.ts";
import { CredentialStore } from "../src/credentials.ts";
import { findKicadCli } from "../src/kicad-cli.ts";
import { callLocalTool } from "../src/local-tools.ts";
import { applyPatches, proposals, type Issue } from "../src/repair-geometry.ts";
import { improves, readIssue, stageRepairs } from "../src/repair-local.ts";
import { configFor, copyFixture, tmpDir } from "./helpers.ts";

const error = (type: string, ...ids: string[]): Issue => ({ type, ids, severity: "error" });
const open = error("unconnected_items", "a", "b");
function track(id: string, a: string, b: string, layer = "F.Cu", net = "1", width = "0.2") {
  return `(segment (start ${a}) (end ${b}) (width ${width}) (layer "${layer}") (net ${net}) (uuid "${id}"))`;
}
function via(id: string, at: string, net = "2") {
  return `(via (at ${at}) (size 0.5) (drill 0.2) (layers "F.Cu" "B.Cu") (net ${net}) (uuid "${id}"))`;
}
function board(...items: string[]) {
  return `(kicad_pcb (net 1 "A") (net 2 "B") (zone (polygon (pts (xy 2 3)))) ${items.join("\n")})`;
}
const a = track("a", "-6 0", "1 0");
const b = track("b", "1.3 0", "1.3 1");

test("only supported DRC evidence can extend a clipped endpoint, preserving unrelated source", () => {
  const text = board(a, b, '(gr_text "部品 ) (")');
  const [edit] = proposals(text, [open]);
  assert.equal(edit.kind, "trace_end");
  assert.equal(applyPatches(text, edit.patches), text.replace("(end 1 0)", "(end 1.3 0)"));
  assert.deepEqual(proposals(text, []), []);
  assert.deepEqual(proposals(text, [{ ...open, severity: "warning" }]), []);
  assert.deepEqual(proposals(board(a, b, '(group "" (members "a"))'), [open]), []);
  assert.deepEqual(proposals(board(a, a, b), [open]), []);
  assert.deepEqual(proposals(board(a.replace("(start", "(locked yes) (start"), b), [open]), []);
  assert.throws(() => proposals(text + "(extra)", [open]));
  assert.throws(() => applyPatches(text, [...edit.patches, ...edit.patches]), /Overlapping/);
});

test("layer repairs take precedence over adding a via, including on boards with duplicate unrelated pad IDs", () => {
  const text = board(a, track("b", "1 0", "2 1", "B.Cu"), track("c", "2 1", "3 1"),
    via("v", "8 8"), via("w", "9 9"), '(footprint (at 9 8) (pad (uuid "x")) (pad (uuid "x")))');
  const choices = proposals(text, [open]);
  assert.deepEqual(choices.map(c => c.kind), ["trace_layer"]);
  assert.equal(applyPatches(text, choices[0].patches), text.replace('(layer "B.Cu")', '(layer "F.Cu")'));
});

test("a missing via copies the style but uses the open net, a fresh UUID and no duplicate hole", () => {
  const cross = track("b", "1 0", "2 0", "B.Cu");
  const text = board(a, cross, via("v", "8 8"), via("w", "9 9"));
  const [edit] = proposals(text, [open]);
  assert.equal(edit.kind, "missing_via");
  assert.match(applyPatches(text, edit.patches), /\(via \(at 1 0\).*\(net 1\) \(uuid "[a-f0-9-]{36}"\)/);
  assert.deepEqual(proposals(board(a, cross, via("x", "8 8")), [open]), []);
  const [move] = proposals(board(a, cross, via("v", "1 1", "1")), [open, error("via_dangling", "v")]);
  assert.equal(move.kind, "via_position");
  assert.equal(move.patches[0].text, "(at 1 0)");
});

test("two open pads must independently agree on the passive translation", () => {
  const fp = '(footprint (property "Reference" "C1") (at 2 1 90) (pad "1" smd (at 0 0) (layers "F.Cu") (net 1 "A") (uuid "p")) (pad "2" smd (at 1 0) (layers "F.Cu") (net 2 "B") (uuid "q")))';
  const text = board(fp, a, track("b", "1 -2", "1 -1", "F.Cu", "2"));
  const proof = [error("unconnected_items", "a", "p"), error("unconnected_items", "b", "q")];
  assert.equal(proposals(text, proof)[0].patches[0].text, "(at 1 0 90)");
  assert.deepEqual(proposals(text, proof.slice(0, 1)), []);
  assert.deepEqual(proposals(text.replace("(end 1 -1)", "(end 1 -1.1)"), proof), []);
});

test("a lower total cannot hide new findings, an uncleared selection or worse length", () => {
  const edit = proposals(board(a, b), [open]);
  const length = (id: string, net: string, actual: number) => readIssue({
    type: "length_out_of_range", severity: "error",
    description: `Track length out of range (rule 'L' max length 12 mm; actual ${actual} mm)`,
    items: [{ uuid: id, description: `Track (arc) [${net}] on F.Cu` }],
  });
  const before = { errors: 2, warnings: 0, opens: 1, issues: [open, length("u", "CLK", 14)] };
  const accepts = (row: Issue) => improves(before, { errors: 1, warnings: 0, opens: 0, issues: [row] }, edit);
  assert.ok(accepts(length("v", "CLK", 13)));
  const pad = (actual: number) => readIssue({
    type: "length_out_of_range", severity: "error",
    description: `Track length out of range (rule 'L' max length 12 mm; actual ${actual} mm)`,
    items: [{ uuid: "pad", description: "Pad A8 [CLK] of U2 on Top Layer" }],
  });
  assert.ok(accepts(pad(14)));
  assert.equal(accepts(pad(14.01)), false);
  for (const issue of [open, error("clearance", "a"), length("v", "CLK", 15), length("u", "RST", 13)]) {
    assert.equal(accepts(issue), false);
  }
});

test("real repair_local preview, stale settings, invalid selection, locks, backup and verified apply", async t => {
  const cli = await findKicadCli().catch(err => {
    if (process.env.HEYPCB_REQUIRE_KICAD_CLI === "1") throw err;
    return null;
  });
  if (!cli) return t.skip("kicad-cli is not installed");
  const home = tmpDir();
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const config = configFor("https://example.invalid/mcp");
  const ctx = { home, config, auth: new Auth(config, new CredentialStore(path.join(home, ".config", "c.json"))) };
  const root = await copyFixture("blinky2", home);
  const pcb = path.join(root, "blinky.kicad_pcb"), pro = path.join(root, "blinky.kicad_pro");
  const settings = (await fs.readFile(pro, "utf8")).replace('"design_settings": {}', '"design_settings": {"rules":{"min_track_width":0.1}}');
  const trace = track("b1000000-0000-4000-8000-000000000002", "115 100", "119.175 100", "F.Cu", "2", "0.25");
  const original = (await fs.readFile(pcb, "utf8")).replace("  (gr_rect", "  " + trace + "\n  (gr_rect");
  const bad = original.replace("(width 0.25)", "(width 0.04)");
  await fs.writeFile(pcb, bad);
  await fs.writeFile(pro, settings);
  const call = async (extra = {}) => (await callLocalTool(ctx, "repair_local", { path: root, ...extra })).structuredContent!;
  const preview = await call();
  if (cli.major < 10) {
    assert.equal(preview.code, "kicad_too_old");
    assert.equal(await fs.readFile(pcb, "utf8"), bad);
    return;
  }
  assert.equal(preview.written, false);
  const candidates = preview.candidates as { kind: string; id: string }[];
  assert.deepEqual(candidates.map(c => c.kind), ["track_width"]);
  const args = { ids: [candidates[0].id], applyRevision: preview.revision };
  assert.equal((await call({ allowPartial: true })).code, "bad_arguments");
  assert.equal((await call({ ...args, allowPartial: "true" })).code, "bad_arguments");
  assert.deepEqual(preview.geometryReview, []);
  assert.equal((await call({ ...args, ids: ["0000000000000000"] })).code, "bad_arguments");
  await fs.appendFile(pro, "\n");
  assert.equal((await call(args)).code, "repair_stale");
  await fs.writeFile(pro, settings);
  await fs.appendFile(pcb, "\n");
  assert.equal((await call(args)).code, "repair_stale");
  await fs.writeFile(pcb, bad);
  const lock = path.join(root, "~blinky.kicad_pcb.lck");
  await fs.writeFile(lock, "");
  assert.equal((await call(args)).code, "repair_busy");
  assert.equal(await fs.readFile(pcb, "utf8"), bad);
  assert.equal((await fs.readdir(root)).some(x => x.endsWith(".bak")), false);
  await fs.unlink(lock);
  const applied = await call(args);
  assert.equal(applied.written, true);
  assert.equal(await fs.readFile(applied.backup as string, "utf8"), bad);
  assert.equal(await fs.readFile(pcb, "utf8"), original);
  assert.deepEqual((await call()).candidates, []);
  assert.equal((await call(args)).code, "repair_stale");
});

test("a dangling segment between two named neighbors belongs on their layer, with no duplicate track", () => {
  const displaced = track("c", "1 0", "1.3 0", "B.Cu");
  const text = board(a, b, displaced);
  const edits = proposals(text, [open, { type: "track_dangling", severity: "warning", ids: ["c"] }]);
  assert.deepEqual(edits.map(e => e.kind), ["trace_layer"]);
  assert.equal(applyPatches(text, edits[0].patches), text.replace("B.Cu", "F.Cu"));
});

test("a detached through via can produce a second open, but an unrelated open blocks the inference", () => {
  const cross = track("b", "1 0", "2 0", "B.Cu");
  const text = board(a, cross, via("v", "1 1", "1"), via("u", "8 8", "1"));
  assert.equal(proposals(text, [open, error("unconnected_items", "v", "a")])[0].kind, "via_position");
  assert.deepEqual(proposals(text, [open, error("unconnected_items", "u", "a")]), []);
});

test("only a short spur bridging two parallel traces is removed", () => {
  const other = track("c", "0 0.5", "2 0.5", "F.Cu", "2");
  const spur = track("s", "0 0", "0 0.5");
  const text = board(a, other, spur);
  const evidence = [error("tracks_crossing", "c", "s")];
  const [edit] = proposals(text, evidence);
  assert.equal(edit.kind, "bridge");
  assert.equal(applyPatches(text, edit.patches), text.replace(spur, ""));
  assert.deepEqual(proposals(board(other, spur), evidence), []);
});

test("fix only the via dimension that disagrees with matching peers", () => {
  const good = via("v", "0 0"), sample = via("p", "3 3");
  for (const [before, bad, type] of [["size 0.5", "size 0.21", "annular_width"], ["drill 0.2", "drill 0.01", "drill_out_of_range"]]) {
    const text = board(good.replace(before, bad), sample);
    const [edit] = proposals(text, [error(type, "v")]);
    assert.equal(applyPatches(text, edit.patches), board(good, sample));
  }
});

test("geometric review restores a narrow overlapping bend without inventing a DRC open", () => {
  const corner = track("b", "1.14 0", "1.14 1");
  const text = board(a, corner);
  const [c] = proposals(text, []);
  assert.deepEqual(c.geometry, { tipIds: ["a", "b"], gapMm: 0.14, widthMm: 0.2, layer: "F.Cu" });
  assert.deepEqual(c.evidence, []);
  assert.equal(applyPatches(text, c.patches), text.replace("(end 1 0)", "(end 1.14 0)"));
  assert.deepEqual(proposals(applyPatches(text, c.patches), []), []);
  const clean = { errors: 0, warnings: 0, opens: 0, issues: [] };
  assert.ok(improves(clean, clean, [c]));
  assert.ok(!improves(clean, clean, proposals(board(a, b), [open])));
  assert.ok(!improves(clean, { ...clean, warnings: 1 }, [c]));
  for (const other of [b, track("b", "1.01 0", "1.01 1"), track("b", "1.14 0", "2 0"),
    track("b", "1.14 0", "0.14 1"), track("b", "1.14 0", "1.14 1", "B.Cu"),
    track("b", "1.14 0", "1.14 1", "F.Cu", "2"), corner.replace("(start", "(locked yes) (start")]) {
    assert.deepEqual(proposals(board(a, other), []), []);
  }
  assert.deepEqual(proposals(board(a, corner, via("v", "1.14 0", "1")), []), []);
  assert.deepEqual(proposals(board(a, corner, '(footprint (at 1 0) (pad "1" smd (at 0 0) (size 1 1) (net 1 "A")))'), []), []);
});

test("local via evidence beats a distant sample and a tie with two sizes stays unresolved", () => {
  const cross = track("b", "1 0", "1 -1", "B.Cu");
  const junction = (x: number, size: number) => [
    via("v" + x, x + " 1").replace("size 0.5", "size " + size),
    track("left" + x, x + " 1", x + " 2", "F.Cu", "2"),
    track("right" + x, x + " 1", x + " 0", "B.Cu", "2"),
  ];
  const local = board(a, cross, via("distant", "7 0", "1"), ...junction(0, 0.4), ...junction(2, 0.4));
  const [c] = proposals(local, [open]);
  assert.equal(c.kind, "missing_via");
  assert.deepEqual(c.viaStyle, { basis: "local layers and widths", samples: 2, sizeMm: 0.4, drillMm: 0.2, alternatives: ["0.5/0.2"] });
  assert.match(c.patches[0].text, /\(size 0\.4\)/);
  const conflicts: import("../src/repair-geometry.ts").ViaConflict[] = [];
  assert.deepEqual(proposals(local.replace("size 0.4", "size 0.5"), [open], conflicts), []);
  assert.deepEqual(conflicts, [{ net: "A", atMm: [1, 0], styles: ["0.4/0.2", "0.5/0.2"] }]);
});

test("subset recovery checks the whole staged combination, never commits during search and honors strict mode", async () => {
  const [template] = proposals(board(a, b), [open]);
  const edits = ["a", "b", "c"].map((id, i) => ({ ...template, id, evidence: [error("track_width", id)],
    patches: [{ start: i, end: i + 1, text: id }] }));
  const checked: string[] = [];
  const report = (s: string) => {
    const issues = edits.filter(e => !s.includes(e.id)).flatMap(e => e.evidence);
    if (s.includes("b")) issues.push(error("clearance", "b"));
    return { issues, errors: issues.length, opens: 0, warnings: 0 };
  };
  const check = async (s: string) => { checked.push(s); return report(s); };
  const strict = await stageRepairs("---", report("---"), edits, false, check);
  assert.equal(strict.accepted, undefined);
  assert.deepEqual(checked, ["abc"]);
  checked.length = 0;
  const split = await stageRepairs("---", report("---"), edits, true, check);
  assert.deepEqual(checked, ["abc", "ab-", "a--", "a-c"]);
  assert.equal(split.accepted?.text, "a-c");
  assert.deepEqual(split.deferred, ["b"]);
  assert.equal(split.budgetReached, false);
  await assert.rejects(stageRepairs("---", report("---"), edits, true, async s => {
    if (s === "a-c") throw Error("CLI failed");
    return report(s);
  }), /CLI failed/);
});

test("a failed large selection is bounded and returns all unapplied IDs", async () => {
  const [e] = proposals(board(a, b), [open]);
  const edits = Array.from({ length: 40 }, (_, i) => ({ ...e, id: String(i), patches: [{ start: i, end: i + 1, text: "+" }] }));
  const before = { issues: [open], errors: 1, opens: 1, warnings: 0 };
  const r = await stageRepairs("-".repeat(40), before, edits, true, async () => before);
  assert.equal(r.checks, 13);
  assert.equal(r.budgetReached, true);
  assert.equal(r.accepted, undefined);
  assert.equal(r.deferred.length, edits.length);
});
