/**
 * The local board tools that need no KiCad: board_facts_local, and
 * add_text_local's judge, its byte splice and its write (board-facts.ts,
 * silk-judge.ts, board-edit.ts), on a KiCad 8 fixture (blinky2, written by
 * hand), a KiCad 10 one (blinky10, saved by KiCad 10.0.8's pcbnew) and
 * boards made here with one of each thing a text must avoid, and with texts
 * that are text variables or wider than they are tall; a layer the board
 * lacks refused; the write under a bound folder's lock, and refused while
 * another local edit holds the board.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import path from "node:path";
import { Auth } from "../src/auth.ts";
import { loadConfig } from "../src/config.ts";
import { CredentialStore } from "../src/credentials.ts";
import { callLocalTool } from "../src/local-tools.ts";
import { fmtNum, quote, scanTop } from "../src/board-scan.ts";
import { textBox, textEffects, turnedBox, type Box } from "../src/board-model.ts";
import { encodePng } from "../src/png.ts";
import { buildField, pictureBox } from "../src/silk-judge.ts";
import { parse } from "../src/sexpr.ts";
import { crc32 } from "../src/zip.ts";
import { textNode } from "../src/board-edit.ts";
import { Workspace, Workspaces } from "../src/workspace.ts";
import { copyFixture, sleep, tmpDir } from "./helpers.ts";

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

const near = (a: number, b: number, tol = 2e-4) => Math.abs(a - b) <= tol;

test("board_facts_local reads a KiCad 8 board and its schematic hierarchy from the files alone", async () => {
  const home = tmpDir();
  const root = await copyFixture("blinky2", home);
  const { isError, body } = await call(home, "board_facts_local", { path: root });
  assert.equal(isError, false, JSON.stringify(body));
  const b = body.board;
  assert.equal(b.version, 20240108);
  assert.deepEqual(b.copperLayers, { count: 2, names: ["F.Cu", "B.Cu"] });
  assert.deepEqual([b.outline.x, b.outline.y, b.outline.widthMm, b.outline.heightMm], [100, 90, 30, 20]);
  assert.deepEqual([b.footprints.total, b.footprints.top, b.footprints.bottom, b.footprints.smd], [2, 2, 0, 2]);
  assert.deepEqual([b.pads.total, b.pads.smd], [4, 4]);
  assert.deepEqual([b.tracks.segments, b.vias, b.zones.total], [1, 0, 0]);
  assert.equal(b.nets.count, 3, "VIN, LED and GND; net 0 is no net");
  assert.equal(body.schematic.root, "blinky.kicad_sch");
  assert.deepEqual(body.schematic.files, ["blinky.kicad_sch", "sub/power.kicad_sch"]);
  assert.equal(body.schematic.sheetInstances, 2);
});

test("board_facts_local counts a KiCad 10 board's nets by name: it has no net table", async () => {
  const home = tmpDir();
  const root = await copyFixture("blinky10", home);
  const { body } = await call(home, "board_facts_local", { path: path.join(root, "blinky.kicad_pcb") });
  assert.equal(body.board.version, 20260206);
  assert.equal(body.board.generatorVersion, "10.0");
  assert.equal(body.board.nets.count, 3);
  assert.equal(body.board.nets.tableEntries, undefined);
  assert.deepEqual(body.board.drawings, { gr_rect: 1, gr_text: 2 });
  const quad = await copyFixture("quad4", home);
  assert.equal((await call(home, "board_facts_local", { path: quad })).body.board.copperLayers.count, 4);
});

// What KiCad 10.0.8's pcbnew wrote when it saved these texts (2026-12-19): add_text_local writes the same bytes.
const KICAD10 = {
  center: '(gr_text "CENTER"\n\t\t(at 105 95 0)\n\t\t(layer "F.SilkS")\n\t\t(uuid "016a5748-bd97-45b8-9897-a804e0c31564")\n\t\t(effects\n\t\t\t(font\n\t\t\t\t(size 2 2)\n\t\t\t\t(thickness 0.3)\n\t\t\t)\n\t\t)\n\t)',
  right: '(gr_text "RIGHT"\n\t\t(at 105 99 0)\n\t\t(layer "F.SilkS")\n\t\t(uuid "6e6d5d4f-6a05-4757-8a1c-7c064fc2b32f")\n\t\t(effects\n\t\t\t(font\n\t\t\t\t(size 2 2)\n\t\t\t\t(thickness 0.3)\n\t\t\t)\n\t\t\t(justify right)\n\t\t)\n\t)',
  back: '(gr_text "BACK"\n\t\t(at 105 101 0)\n\t\t(layer "B.SilkS")\n\t\t(uuid "e0dd778e-ecb4-412a-b808-680353946113")\n\t\t(effects\n\t\t\t(font\n\t\t\t\t(size 2 2)\n\t\t\t\t(thickness 0.3)\n\t\t\t)\n\t\t\t(justify mirror)\n\t\t)\n\t)',
  backLeft: '(gr_text "BACKLEFT"\n\t\t(at 105 103 0)\n\t\t(layer "B.SilkS")\n\t\t(uuid "39e1395d-4a58-4639-94d5-6ca0971c0352")\n\t\t(effects\n\t\t\t(font\n\t\t\t\t(size 2 2)\n\t\t\t\t(thickness 0.3)\n\t\t\t)\n\t\t\t(justify left mirror)\n\t\t)\n\t)',
  turned: '(gr_text "ROT-30.5"\n\t\t(at 112.125 97.0625 -30.5)\n\t\t(layer "F.SilkS")\n\t\t(uuid "d7af547a-8b4d-49bc-950a-e6344ee3c71c")\n\t\t(effects\n\t\t\t(font\n\t\t\t\t(size 2 2)\n\t\t\t\t(thickness 0.3)\n\t\t\t)\n\t\t)\n\t)',
  escaped: '(gr_text "q\\"uo\\\\te\\nline2 é"\n\t\t(at 115 101 0)\n\t\t(layer "F.SilkS")\n\t\t(uuid "a1c4aa8c-29db-4103-b26a-6127ec9f75b3")\n\t\t(effects\n\t\t\t(font\n\t\t\t\t(size 1.25 1.25)\n\t\t\t\t(thickness 0.1875)\n\t\t\t)\n\t\t)\n\t)',
};

test("the text node is the one KiCad 10 writes: centred, justified, mirrored on the back, turned, escaped", () => {
  const base = { rotationDeg: 0, layer: "F.SilkS", sizeMm: 2, thicknessMm: 0.3, justify: "center" as const, mirror: false };
  assert.equal(textNode({ ...base, text: "CENTER", x: 105, y: 95, uuid: "016a5748-bd97-45b8-9897-a804e0c31564" }, true), KICAD10.center);
  assert.equal(textNode({ ...base, text: "RIGHT", x: 105, y: 99, justify: "right", uuid: "6e6d5d4f-6a05-4757-8a1c-7c064fc2b32f" }, true), KICAD10.right);
  assert.equal(textNode({ ...base, text: "BACK", x: 105, y: 101, layer: "B.SilkS", mirror: true, uuid: "e0dd778e-ecb4-412a-b808-680353946113" }, true), KICAD10.back);
  assert.equal(textNode({ ...base, text: "BACKLEFT", x: 105, y: 103, layer: "B.SilkS", mirror: true, justify: "left", uuid: "39e1395d-4a58-4639-94d5-6ca0971c0352" }, true), KICAD10.backLeft);
  assert.equal(textNode({ ...base, text: "ROT-30.5", x: 112.125, y: 97.0625, rotationDeg: -30.5, uuid: "d7af547a-8b4d-49bc-950a-e6344ee3c71c" }, true), KICAD10.turned);
  assert.equal(textNode({ ...base, text: 'q"uo\\te\nline2 é', x: 115, y: 101, sizeMm: 1.25, thicknessMm: 0.1875, uuid: "a1c4aa8c-29db-4103-b26a-6127ec9f75b3" }, true), KICAD10.escaped);
  // A hand-written file's one-line style.
  assert.equal(textNode({ ...base, text: "A", x: 1, y: 2, uuid: "u" }, false), '(gr_text "A" (at 1 2 0) (layer "F.SilkS") (uuid "u") (effects (font (size 2 2) (thickness 0.3))))');
});

test("numbers are written as KiCad writes them: at most 6 places, never an exponent", () => {
  assert.equal(fmtNum(1e-7), "0");
  assert.equal(fmtNum(-1e-7), "0");
  assert.equal(fmtNum(123456.1234567), "123456.123457");
  assert.equal(fmtNum(1e21 / 1e15), "1000000");
  assert.equal(fmtNum(97.0625), "97.0625");
  assert.equal(fmtNum(-30.5, 4), "-30.5");
  assert.equal(quote('a"b\\c\nd'), '"a\\"b\\\\c\\nd"');
  assert.throws(() => fmtNum(NaN));
});

test("a text's box is the one KiCad 10's stroke font draws (pcbnew's own bounding boxes)", () => {
  const box = (s: string, size: number, th: number, h: "left" | "center" | "right" = "center", v: "top" | "center" | "bottom" = "center", mirror = false) => {
    const b = textBox(s, size, th, h, v, mirror);
    return [b.x1, b.y1, b.x2 - b.x1, b.y2 - b.y1];
  };
  const same = (got: number[], want: number[]) => assert.ok(got.every((g, i) => near(g, want[i])), `${got} vs ${want}`);
  same(box("WREN rev A", 2, 0.3), [-8.964286, -1.6965, 17.928573, 3.393]);
  same(box("CENTER", 2, 0.3), [-5.869048, -1.6965, 11.738096, 3.393]);
  same(box("FAB", 1, 0.15), [-1.482143, -0.84825, 2.964286, 1.6965]);
  same(box("WREN rev A", 2, 0.3, "left", "top"), [0, -0.493, 17.928573, 3.393]);
  same(box("WREN rev A", 2, 0.3, "right", "bottom"), [-17.928573, -2.9, 17.928573, 3.393]);
  same(box("WREN\nrev A", 2, 0.3, "left", "bottom"), [0, -6.119888, 8.690476, 6.612888]);
  same(box("H\nH\nH", 1, 0.1), [-0.573809, -2.370444, 1.147619, 4.740888]);
  same(box("H", 2, 0.6), [-1.597619, -2.0475, 3.195238, 4.095]); // the pen held to a quarter of the size
  same(box("WREN rev A", 2, 0.3, "left", "center", true), [-17.928573, -1.6965, 17.928573, 3.393]);
  const turned = turnedBox(textBox("WREN rev A", 2, 0.3, "left"), [0, 0], 90);
  same([turned.x1, turned.y1, turned.x2 - turned.x1, turned.y2 - turned.y1], [-1.6965, -17.928573, 3.393, 17.928573]);
  assert.equal(textBox("中文", 1, 0.1).exact, false, "a glyph outside ASCII is estimated, and said so");
});

test("a text of (size H W) is H tall and W wide, its pen held to a quarter of the smaller, as pcbnew draws it", () => {
  // pcbnew 10.0.8's own boxes of these texts (2026-12-19), around each anchor.
  const box = (s: string, size: readonly [number, number], th: number, h: "left" | "center" = "center", v: "top" | "center" = "center") => {
    const b = textBox(s, size, th, h, v);
    return [b.x1, b.y1, b.x2 - b.x1, b.y2 - b.y1];
  };
  const same = (got: number[], want: number[]) => assert.ok(got.every((g, i) => near(g, want[i])), `${got} vs ${want}`);
  same(box("WWWW", [1, 3], 0.15), [-6.782142, -0.84825, 13.564284, 1.6965]);
  same(box("WWWW", [3, 1], 0.15), [-2.410714, -2.01825, 4.821428, 4.0365]);
  same(box("AB", [2, 1], 0.3), [-1.203571, -1.60875, 2.407143, 3.2175]);
  same(box("AB", [1, 2], 0.3), [-2.032143, -1.02375, 4.064286, 2.0475]);
  same(box("AB\nCD", [1, 2], 0.15, "left", "top"), [0, -0.2465, 4.05, 3.306444]);
  same(box("AB\nCD", [3, 1], 0.15, "left", "top"), [0, -0.5865, 2.25, 8.866332]);
  // A font with no thickness: KiCad's pen is an eighth of the width, a fifth when bold.
  const fx = (font: string) => textEffects(parse(`(gr_text "AB" (at 0 0 0) (layer "F.SilkS") (effects (font ${font})))`));
  assert.deepEqual(fx("(size 1 3) (thickness 0.15)").size, [1, 3], "(size H W): the height first");
  assert.equal(fx("(size 2 1)").thickness, 0.125);
  assert.equal(fx("(size 2 1) (bold yes)").thickness, 0.2);
  same(box("AB", [2, 1], fx("(size 2 1)").thickness), [-1.016071, -1.389375, 2.032143, 2.77875]);
  same(box("AB", [2, 1], fx("(size 2 1) (bold yes)").thickness), [-1.128571, -1.521, 2.257143, 3.042]);
});

test("add_text_local measures an existing text by its own width: a wide one is not passed as narrow, a narrow one not refused as wide", async () => {
  const home = tmpDir();
  // "WWWW" twice: at (50, 40) 3 mm wide letters 1 mm tall (13.56 mm long), at (80, 30) 1 mm wide letters 3 mm tall (4.82 mm long).
  const wide = '\t(gr_text "WWWW" (at 50 40 0) (layer "F.SilkS") (uuid "g-wide") (effects (font (size 1 3) (thickness 0.15))))\n';
  const tall = '\t(gr_text "WWWW" (at 80 30 0) (layer "F.SilkS") (uuid "g-tall") (effects (font (size 3 1) (thickness 0.15))))\n';
  const root = await boardProject(home, BOARD.replace('\t(gr_rect (start 0 0) (end 100 60)', `${wide}${tall}\t(gr_rect (start 0 0) (end 100 60)`));
  const exact = (x: number, y: number) => call(home, "add_text_local", { path: root, text: "AB", sizeMm: 1, x, y, placement: "exact", dryRun: true });
  const onWide = await exact(55, 40);
  assert.equal(onWide.body.code, "spot_not_clear", `inside the wide text's last letters: ${JSON.stringify(onWide.body)}`);
  assert.ok(onWide.body.asked.hits.includes('silk text "WWWW"'), JSON.stringify(onWide.body.asked));
  assert.equal((await exact(59, 40)).isError, false, "past the wide text's end, 1.16 mm from it");
  assert.equal((await exact(85, 30)).isError, false, "beside the narrow text, 1.5 mm from it: its width is 1 mm a letter, not 3");
  assert.equal((await exact(80, 33)).body.code, "spot_not_clear", "under the narrow text, 0.13 mm from its 3 mm letters");
  // The review's case: blinky10 with a wide text, and "AB" asked inside it.
  const k10 = await copyFixture("blinky10", home);
  const file = path.join(k10, "blinky.kicad_pcb");
  const text = await fsp.readFile(file, "utf8");
  await fsp.writeFile(file, text.replace(/\)\s*$/, `${wide.replace("50 40", "115 106")})\n`));
  const r = await call(home, "add_text_local", { path: k10, text: "AB", sizeMm: 1, x: 120, y: 106, placement: "exact" });
  assert.equal(r.body.code, "spot_not_clear", JSON.stringify(r.body));
  assert.equal(r.body.written, false);
});

test("the scanner finds every top-level node by byte, past brackets and quotes inside strings", () => {
  const text = '(kicad_pcb\n\t(a "x)(\\" y")\n\t(b (c 1))\n)\n';
  const s = scanTop(text);
  assert.deepEqual(s.nodes.map((n) => [n.head, text.slice(n.start, n.end)]), [["a", '(a "x)(\\" y")'], ["b", "(b (c 1))"]]);
  assert.throws(() => scanTop("(a (b)"));
  assert.throws(() => scanTop('(a "b)'));
});

// A board with one of each thing a text must keep clear of, on a 100 × 60 mm outline with a round cutout.
const LAYERS = `\t(layers\n\t\t(0 "F.Cu" signal)\n\t\t(2 "B.Cu" signal)\n\t\t(5 "F.SilkS" user "F.Silkscreen")\n\t\t(7 "B.SilkS" user "B.Silkscreen")\n\t\t(1 "F.Mask" user)\n\t\t(3 "B.Mask" user)\n\t\t(25 "Edge.Cuts" user)\n\t\t(31 "F.CrtYd" user "F.Courtyard")\n\t\t(29 "B.CrtYd" user "B.Courtyard")\n\t\t(35 "F.Fab" user)\n\t\t(33 "B.Fab" user)\n\t)\n`;
const fp = (ref: string, at: string, body: string) =>
  `\t(footprint "t:${ref}" (layer "F.Cu") (uuid "f-${ref}") (at ${at}) (property "Reference" "${ref}" (at 0 0 0) (layer "F.Fab") (hide yes) (uuid "p-${ref}") (effects (font (size 1 1) (thickness 0.15)))) ${body})\n`;
const OBSTACLES = [
  fp("U1", "20 20", '(pad "1" smd rect (at 0 0) (size 2 2) (layers "F.Cu" "F.Mask" "F.Paste") (uuid "pad-u1"))'),
  fp("J1", "20 32", '(pad "1" thru_hole circle (at 0 0) (size 2 2) (drill 1) (layers "*.Cu" "*.Mask") (uuid "pad-j1"))'),
  fp("R9", "20 45", '(property "Value" "R9-LABEL" (at 0 0 0) (layer "F.SilkS") (uuid "v-r9") (effects (font (size 1.5 1.5) (thickness 0.2))))'),
  fp("H1", "80 45", '(property "Value" "HIDDEN" (at 0 0 0) (layer "F.SilkS") (hide yes) (uuid "v-h1") (effects (font (size 5 5) (thickness 0.5))))'),
  fp("C1", "50 30", '(fp_rect (start -3 -3) (end 3 3) (stroke (width 0.05) (type solid)) (fill no) (layer "F.CrtYd") (uuid "c-c1"))'),
  fp("C2", "70 30", '(fp_rect (start -3 -3) (end 3 3) (stroke (width 0.1) (type solid)) (fill no) (layer "F.Fab") (uuid "c-c2"))'),
  '\t(gr_line (start 40 10) (end 60 10) (stroke (width 0.15) (type solid)) (layer "F.SilkS") (uuid "g-line"))\n',
  '\t(gr_text "PP/TW" (at 80 15 0) (layer "F.Cu") (uuid "g-cu") (effects (font (size 1.5 1.5) (thickness 0.3) (bold yes))))\n',
  '\t(gr_rect (start 85 50) (end 95 55) (stroke (width 0.1) (type solid)) (fill yes) (layer "F.Mask") (uuid "g-mask"))\n',
  '\t(gr_text "Ω µ" (at 60 20 0) (layer "F.SilkS") (uuid "g-omega") (effects (font (size 1 1) (thickness 0.15))))\n',
  '\t(gr_rect (start 0 0) (end 100 60) (stroke (width 0.1) (type default)) (fill no) (layer "Edge.Cuts") (uuid "e-out"))\n',
  '\t(gr_circle (center 30 52) (end 34 52) (stroke (width 0.1) (type default)) (fill no) (layer "Edge.Cuts") (uuid "e-hole"))\n',
  '\t(segment (start 1 1) (end 2 2) (width 0.2) (layer "F.Cu") (net "N") (uuid "s1"))\n',
];
const BOARD = `(kicad_pcb\n\t(version 20260206)\n\t(generator "pcbnew")\n\t(generator_version "10.0")\n${LAYERS}${OBSTACLES.join("")})\n`;

async function boardProject(home: string, text = BOARD): Promise<string> {
  const root = path.join(home, "projects", "judge");
  await fsp.mkdir(root, { recursive: true });
  await fsp.writeFile(path.join(root, "judge.kicad_pcb"), text);
  await fsp.writeFile(path.join(root, "judge.kicad_pro"), JSON.stringify({ board: { design_settings: { rules: { min_text_height: 0.5, min_text_thickness: 0.08 } } } }));
  return root;
}

test("add_text_local refuses each kind of thing a text would land on, naming it, and writes nothing", async () => {
  const home = tmpDir();
  const root = await boardProject(home);
  const before = await fsp.readFile(path.join(root, "judge.kicad_pcb"));
  const exact = async (x: number, y: number, layer = "F.SilkS") => call(home, "add_text_local", { path: root, text: "AB", sizeMm: 1, x, y, placement: "exact", layer });
  for (const [x, y, hit] of [
    [20, 20, "pad U1.1"],
    [20, 32, "pad J1.1"],
    [50, 10, "silk line"],
    [20, 45, 'R9\'s value "R9-LABEL"'],
    [50, 30, "C1's courtyard"],
    [70, 30, "C2's fab outline (it has no courtyard)"],
    [80, 15, 'copper text "PP/TW" on F.Cu'],
    [90, 52.5, "mask rect on F.Mask"],
    [60, 20, 'silk text "Ω µ"'],
    [5, 0.6, "the board edge"],
  ] as Array<[number, number, string]>) {
    const r = await exact(x, y);
    assert.equal(r.isError, true, `${hit}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.code, "spot_not_clear");
    assert.ok(r.body.asked.hits.includes(hit), `${hit} in ${JSON.stringify(r.body.asked.hits)}`);
    assert.match(r.body.fix, /add_text_local/);
  }
  for (const [x, y] of [
    [150, 30],
    [30, 52],
  ]) {
    const r = await exact(x, y);
    assert.equal(r.body.code, "spot_not_clear", "outside the outline, or inside its cutout");
    assert.equal(r.body.asked.outsideOutline, true);
  }
  const hidden = await exact(80, 45);
  assert.equal(hidden.isError, false, `a hidden property is not drawn, so it is no obstacle: ${JSON.stringify(hidden.body)}`);
  const back = await exact(20, 20, "B.SilkS");
  assert.equal(back.isError, false, "a top pad is not exposed on the back");
  const backTht = await exact(20, 32, "B.SilkS");
  assert.equal(backTht.body.code, "spot_not_clear", "a through-hole pad is on both sides");
  const backups = (await fsp.readdir(root)).filter((f) => f.endsWith(".bak"));
  assert.equal(backups.length, 2, "the two writes above, each with its backup, and none for a refusal");
  const kept = await Promise.all(backups.map((b) => fsp.readFile(path.join(root, b))));
  assert.ok(kept.some((c) => before.equals(c)), "the first write's backup is the board as it was");
});

test("add_text_local writes one gr_text and leaves every other byte as it was, at its byte offset past non-ASCII text", async () => {
  const home = tmpDir();
  const root = await boardProject(home);
  const file = path.join(root, "judge.kicad_pcb");
  const before = await fsp.readFile(file);
  const r = await call(home, "add_text_local", { path: root, text: "WREN rev Ä", sizeMm: 1.2, x: 60, y: 50 });
  assert.equal(r.isError, false, JSON.stringify(r.body));
  assert.equal(r.body.written, true);
  assert.equal(r.body.movedMm, 0);
  const after = await fsp.readFile(file);
  const { atByte, inserted } = r.body.bytes;
  assert.equal(after.length, before.length + inserted);
  assert.ok(after.subarray(0, atByte).equals(before.subarray(0, atByte)), "every byte before the text");
  assert.ok(after.subarray(atByte + inserted).equals(before.subarray(atByte)), "every byte after it");
  const piece = after.subarray(atByte, atByte + inserted).toString("utf8");
  assert.match(piece, /^\n\t\(gr_text "WREN rev Ä"\n\t\t\(at 60 50 0\)\n\t\t\(layer "F\.SilkS"\)\n/);
  // The board's own non-ASCII text comes before it: a UTF-16 offset would have landed two bytes early.
  assert.ok(before.subarray(0, atByte).toString("utf8").endsWith('(effects (font (size 1 1) (thickness 0.15))))'), "right after the last silkscreen text");
  assert.ok(before.toString("utf8").indexOf('"Ω µ"') < atByte);
  // The backup is the board as it was, and the file still scans whole.
  assert.ok(before.equals(await fsp.readFile(r.body.backup)));
  assert.match(path.basename(r.body.backup), /^\.heypcb-[0-9a-f-]{36}\.kicad_pcb\.bak$/);
  assert.equal(scanTop(after.toString("latin1")).nodes.length, scanTop(before.toString("latin1")).nodes.length + 1);
  assert.equal(r.body.sha256.before.length, 64);
});

test("a board saved with Windows line ends gets the new text with them too", async () => {
  const home = tmpDir();
  const root = await boardProject(home, BOARD.replace(/\n/g, "\r\n"));
  const r = await call(home, "add_text_local", { path: root, text: "AB", sizeMm: 1, x: 60, y: 50 });
  assert.equal(r.isError, false, JSON.stringify(r.body));
  const after = await fsp.readFile(path.join(root, "judge.kicad_pcb"), "latin1");
  const piece = after.slice(r.body.bytes.atByte, r.body.bytes.atByte + r.body.bytes.inserted);
  assert.ok(piece.startsWith("\r\n\t(gr_text"), JSON.stringify(piece.slice(0, 20)));
  assert.equal(piece.split("\n").length - 1, piece.split("\r\n").length - 1, "every line end is \\r\\n");
});

test("add_text_local nearest moves off what the asked spot hits, within maxMoveMm, and says what it avoided", async () => {
  const home = tmpDir();
  const root = await boardProject(home);
  const r = await call(home, "add_text_local", { path: root, text: "AB", sizeMm: 1, x: 50, y: 10, dryRun: true });
  assert.equal(r.isError, false, JSON.stringify(r.body));
  assert.equal(r.body.written, false);
  assert.deepEqual(r.body.asked.hits, ["silk line"]);
  assert.ok(r.body.movedMm > 0 && r.body.movedMm <= 10);
  assert.ok(r.body.marginMm >= 0.2);
  assert.match(r.body.node, /^\(gr_text "AB"/);
  const tight = await call(home, "add_text_local", { path: root, text: "AB", sizeMm: 1, x: 50, y: 30, placement: "nearest", maxMoveMm: 0.5 });
  assert.equal(tight.body.code, "no_clear_spot");
  const auto = await call(home, "add_text_local", { path: root, text: "AB", sizeMm: 1, dryRun: true });
  assert.equal(auto.isError, false, JSON.stringify(auto.body));
  assert.equal(auto.body.placement, "auto");
  assert.ok(auto.body.runnerUps.length >= 1);
  const flat = await boardProject(tmpDir(), BOARD.replace(/\t\(gr_(rect|circle) \(start 0 0\)[^\n]*\n|\t\(gr_circle \(center 30 52\)[^\n]*\n/g, ""));
  assert.equal((await call(path.dirname(path.dirname(flat)), "add_text_local", { path: flat, text: "AB", sizeMm: 1 })).body.code, "no_board_outline");
});

test("add_text_local refuses copper, a text too small for the project, and a board KiCad holds open", async () => {
  const home = tmpDir();
  const root = await boardProject(home);
  const file = path.join(root, "judge.kicad_pcb");
  const before = await fsp.readFile(file);
  assert.equal((await call(home, "add_text_local", { path: root, text: "AB", sizeMm: 1, x: 60, y: 50, layer: "F.Cu" })).body.code, "layer_not_supported");
  assert.equal((await call(home, "add_text_local", { path: root, text: "AB", sizeMm: 0.4, x: 60, y: 50 })).body.code, "text_too_small");
  assert.equal((await call(home, "add_text_local", { path: root, text: "AB", sizeMm: 1, thicknessMm: 0.05, x: 60, y: 50 })).body.code, "text_too_thin");
  assert.equal((await call(home, "add_text_local", { path: root, text: "a\tb", sizeMm: 1, x: 60, y: 50 })).body.code, "bad_arguments");
  await fsp.writeFile(path.join(root, "~judge.kicad_pcb.lck"), "");
  const open = await call(home, "add_text_local", { path: root, text: "AB", sizeMm: 1, x: 60, y: 50 });
  assert.equal(open.body.code, "kicad_has_board_open");
  assert.equal(open.body.written, false);
  assert.match(open.body.fix, /add_text_local/);
  const preview = await call(home, "add_text_local", { path: root, text: "AB", sizeMm: 1, x: 60, y: 50, dryRun: true });
  assert.equal(preview.body.openInKicad, "~judge.kicad_pcb.lck", "a preview still answers, and says KiCad has it open");
  assert.ok(before.equals(await fsp.readFile(file)));
  assert.deepEqual((await fsp.readdir(root)).filter((f) => f.startsWith(".heypcb-")), [], "no backup, no temp file");
});

test("add_text_local refuses a layer the board's own layer table does not have: KiCad would neither show nor plot the text", async () => {
  const home = tmpDir();
  const root = await boardProject(home, BOARD.replace('\t\t(33 "B.Fab" user)\n', ""));
  const file = path.join(root, "judge.kicad_pcb");
  const before = await fsp.readFile(file);
  for (const dryRun of [true, false]) {
    const r = await call(home, "add_text_local", { path: root, text: "FAB NOTE", sizeMm: 1, x: 60, y: 50, layer: "B.Fab", dryRun });
    assert.equal(r.body.code, "layer_not_supported", JSON.stringify(r.body));
    assert.equal(r.body.written, false);
    assert.match(r.body.error, /no B\.Fab layer/);
    assert.deepEqual(r.body.textLayers, ["F.SilkS", "B.SilkS", "F.Fab"], "the text layers the file does have");
    assert.match(r.body.fix, /^Call add_text_local again with layer F\.SilkS, B\.SilkS, F\.Fab/);
  }
  assert.ok(before.equals(await fsp.readFile(file)), "nothing written");
  assert.equal((await call(home, "add_text_local", { path: root, text: "FAB NOTE", sizeMm: 1, x: 60, y: 50, layer: "F.Fab", dryRun: true })).isError, false, "a layer it has still takes the text");
  // A file with no layer table at all: whether KiCad shows the layer is not known, so it is refused too.
  const bare = await boardProject(tmpDir(), BOARD.replace(LAYERS, ""));
  const none = await call(path.dirname(path.dirname(bare)), "add_text_local", { path: bare, text: "AB", sizeMm: 1, x: 60, y: 50 });
  assert.equal(none.body.code, "layer_not_supported");
  assert.deepEqual(none.body.textLayers, []);
  assert.match(none.body.fix, /save it/);
});

/** A grey PNG of w × h pixels, with a pHYs chunk (`unit` 1: per metre, 0: none given) when `ppu` is set. */
function png(w: number, h: number, ppu?: number, unit = 1): Buffer {
  const plain = encodePng({ width: w, height: h, channels: 3, data: new Uint8Array(w * h * 3).fill(128) });
  if (ppu === undefined) return plain;
  const body = Buffer.alloc(9);
  body.writeUInt32BE(ppu, 0);
  body.writeUInt32BE(ppu, 4);
  body[8] = unit;
  const typed = Buffer.concat([Buffer.from("pHYs", "latin1"), body]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed) >>> 0, 0);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(9, 0);
  return Buffer.concat([plain.subarray(0, 33), len, typed, crc, plain.subarray(33)]); // after the signature and IHDR
}

const imageNode = (x: number, y: number, data: Buffer, scale?: number) => `(image (at ${x} ${y}) (layer "F.SilkS")${scale ? ` (scale ${scale})` : ""} (uuid "i-${x}-${y}") (data "${data.toString("base64")}"))`;

/** The union of every obstacle but the edge that the judge makes of `nodes` on a board of their own. */
function judged(nodes: string, layer = "F.SilkS"): { box: Box; what: string[]; notJudged: number } {
  const text = `(kicad_pcb\n\t(version 20260206)\n\t(generator "pcbnew")\n\t(generator_version "10.0")\n${nodes}\n)\n`;
  const field = buildField({ text, scan: scanTop(text) }, layer);
  const own = field.obstacles.filter((o) => o.kind !== "edge");
  const box = own.reduce((a, o) => ({ x1: Math.min(a.x1, o.box.x1), y1: Math.min(a.y1, o.box.y1), x2: Math.max(a.x2, o.box.x2), y2: Math.max(a.y2, o.box.y2) }), { x1: Infinity, y1: Infinity, x2: -Infinity, y2: -Infinity });
  return { box, what: [...new Set(own.map((o) => o.what))], notJudged: field.notJudged.length };
}

test("pictures are the size pcbnew draws them: their pixels at KiCad's pixels per inch, scaled", () => {
  // pcbnew 10.0.8's boxes of these PNGs (2026-12-19): 300 dpi given, none given (300), 150, 72 (71 in KiCad), 600 (599), 200 and 1 with no unit.
  for (const [data, at, scale, want] of [
    [png(100, 50, 11811), [160, 130], undefined, [155.766666, 127.883333, 164.233333, 132.116666]],
    [png(64, 32), [160, 145], 2, [154.581333, 142.290666, 165.418666, 147.709333]],
    [png(60, 30, 5906), [175, 130], undefined, [169.92, 127.46, 180.08, 132.54]],
    [png(72, 36, 2835), [130, 130], undefined, [117.121127, 123.560563, 142.878873, 136.439436]],
    [png(120, 60, 23622), [220, 130], undefined, [217.455759, 128.72788, 222.54424, 131.27212]],
    [png(50, 25, 200, 0), [160, 130], undefined, [156.825, 128.4125, 163.175, 131.5875]],
    [png(50, 25, 1, 0), [190, 130], undefined, [187.883333, 128.941666, 192.116666, 131.058333]],
  ] as Array<[Buffer, [number, number], number | undefined, number[]]>) {
    const b = pictureBox(parse(imageNode(at[0], at[1], data, scale)))!;
    assert.ok([b.x1, b.y1, b.x2, b.y2].every((v, i) => near(v, want[i], 2e-6)), `${JSON.stringify(b)} vs ${want}`);
  }
  assert.equal(pictureBox(parse(`(image (at 1 2) (layer "F.SilkS") (data "${Buffer.from("not a png").toString("base64")}"))`)), null);
});

test("a dimension's lines, arrows and text, a target and a table cover every box pcbnew draws of them", () => {
  const style = (extra = "") => `(style (thickness 0.2) (arrow_length 1.27) (text_position_mode 0) (arrow_direction outward) (extension_height 0.58642) (extension_offset 0) (keep_text_aligned yes)${extra})`;
  const txt = (s: string, x: number, y: number, a = 0) => `(gr_text "${s}" (at ${x} ${y} ${a}) (layer "F.SilkS") (uuid "t") (effects (font (size 1.27 1.27))))`;
  // As KiCad 10.0.8 wrote them, and pcbnew's box of each (2026-12-19). Its box takes a turned text unturned, so those are left out.
  const cases: Array<[string, string, number[]]> = [
    ["aligned", `(dimension (type aligned) (layer "F.SilkS") (uuid "d1") (pts (xy 100 130) (xy 120 130)) (height -5) ${style()} ${txt("20.0000 mm", 110, 123.57125)})`, [99.9, 122.549694, 120.100001, 130.100001]],
    ["aligned, short", `(dimension (type aligned) (layer "F.SilkS") (uuid "d2") (pts (xy 100 180) (xy 103 180)) (height 3) ${style()} ${txt("3.0000 mm", 101.5, 181.57125)})`, [95.885542, 179.9, 107.11446, 183.686422]],
    ["aligned, inward arrows", `(dimension (type aligned) (layer "F.SilkS") (uuid "d3") (pts (xy 100 130) (xy 120 130)) (height -5) ${style().replace("outward", "inward")} ${txt("20.0000 mm", 110, 123.57125)})`, [97.36, 122.549694, 122.640001, 130.100001]],
    ["orthogonal", `(dimension (type orthogonal) (layer "F.SilkS") (uuid "d4") (pts (xy 100 150) (xy 115 160)) (height 6) (orientation 0) ${style()} ${txt("15.0000 mm", 107.5, 154.57125)})`, [99.9, 149.9, 115.100001, 160.100001]],
    ["leader", `(dimension (type leader) (layer "F.SilkS") (uuid "d5") (pts (xy 130 130) (xy 136 124)) (style (thickness 0.2) (arrow_length 1.27) (text_position_mode 0) (text_frame 0) (extension_offset 0)) ${txt("LEADER NOTE", 142, 124)})`, [129.9, 122.978444, 148.461126, 130.100001]],
    ["leader, boxed", `(dimension (type leader) (layer "F.SilkS") (uuid "d6") (pts (xy 130 130) (xy 136 124)) (style (thickness 0.2) (arrow_length 1.27) (text_position_mode 0) (text_frame 1) (extension_offset 0)) ${txt("LEADER NOTE", 142, 124)})`, [129.9, 122.560944, 149.196126, 130.100001]],
    ["leader, circled", `(dimension (type leader) (layer "F.SilkS") (uuid "d7") (pts (xy 130 150) (xy 136 144)) (style (thickness 0.2) (arrow_length 1.27) (text_position_mode 0) (text_frame 2) (extension_offset 0)) ${txt("LEADER NOTE", 142, 144)})`, [129.9, 136.88325, 149.116751, 151.116751]],
    ["center", `(dimension (type center) (layer "F.SilkS") (uuid "d8") (pts (xy 130 150) (xy 132 150)) (style (thickness 0.2) (arrow_length 1.27) (text_position_mode 0) (extension_offset 0) (keep_text_aligned yes)))`, [127.9, 147.9, 132.100001, 152.100001]],
    ["radial", `(dimension (type radial) (layer "F.SilkS") (uuid "d9") (pts (xy 165 150) (xy 168 150)) (leader_length 3) ${style()} ${txt("R 3.0000", 176, 150)})`, [163.63, 148.63, 180.556127, 151.370001]],
    ["target", `(target plus (at 150 130) (size 5) (width 0.15) (layer "F.SilkS") (uuid "g1"))`, [147.5, 127.5, 152.5, 132.5]],
    ["table", `(table (column_count 2) (layer "F.SilkS") (uuid "tb") (border (external yes) (header yes) (stroke (width 0.1) (type solid))) (separators (rows yes) (cols yes) (stroke (width 0.1) (type solid))) (column_widths 10 12) (row_heights 4 5) (cells (table_cell "C0" (start 100 170) (end 110 174) (margins 0.5 0.5 0.5 0.5) (span 1 1) (layer "F.SilkS") (uuid "c0") (effects (font (size 1 1) (thickness 0.15)))) (table_cell "C3" (start 110 174) (end 122 179) (margins 0.5 0.5 0.5 0.5) (span 1 1) (layer "F.SilkS") (uuid "c3") (effects (font (size 1 1) (thickness 0.15))))))`, [100, 170, 122, 179]],
  ];
  for (const [name, node, [x1, y1, x2, y2]] of cases) {
    const { box, notJudged } = judged(`\t${node}`);
    assert.equal(notJudged, 0, name);
    const tol = 1e-5;
    assert.ok(box.x1 <= x1 + tol && box.y1 <= y1 + tol && box.x2 >= x2 - tol && box.y2 >= y2 - tol, `${name}: ${JSON.stringify(box)} covers [${x1}, ${y1}, ${x2}, ${y2}]`);
    assert.ok(Math.max(x1 - box.x1, y1 - box.y1, box.x2 - x2, box.y2 - y2) <= 1.3, `${name}: at most an arrow's length past pcbnew's box: ${JSON.stringify(box)}`);
  }
  // On copper of the same side it is artwork; on the other side's layers, nothing.
  assert.deepEqual(judged(`\t${cases[0][1].replace(/"F\.SilkS"/g, '"F.Cu"')}`).what, ["copper dimension on F.Cu", 'copper dimension on F.Cu text "20.0000 mm"']);
  assert.deepEqual(judged(`\t${cases[0][1].replace(/"F\.SilkS"/g, '"B.SilkS"')}`).what, []);
});

test("add_text_local keeps clear of dimensions, targets, tables and pictures, and says what it could not measure near the text", async () => {
  const home = tmpDir();
  const dim = `\t(dimension (type aligned) (layer "F.SilkS") (uuid "d1") (pts (xy 40 52) (xy 60 52)) (height -4) (style (thickness 0.2) (arrow_length 1.27) (arrow_direction outward) (extension_height 0.58642)) (gr_text "20.0000 mm" (at 50 46.57125 0) (layer "F.SilkS") (uuid "d1t") (effects (font (size 1.27 1.27)))))\n`;
  const target = '\t(target plus (at 75 50) (size 4) (width 0.15) (layer "F.SilkS") (uuid "g1"))\n';
  const table = '\t(table (column_count 1) (layer "F.SilkS") (uuid "tb") (border (external yes) (header no) (stroke (width 0.1) (type solid))) (column_widths 12) (row_heights 6) (cells (table_cell "LOT" (start 62 54) (end 74 60) (margins 0.5 0.5 0.5 0.5) (span 1 1) (layer "F.SilkS") (uuid "c0") (effects (font (size 1 1) (thickness 0.15))))))\n';
  const picture = `\t${imageNode(90, 40, png(60, 30, 5906))}\n`;
  // A footprint's own picture: where KiCad draws it was not measured, so it is counted, not guessed.
  const fpPicture = `\t(footprint "t:LOGO" (layer "F.Cu") (uuid "f-logo") (at 35 40) (property "Reference" "L1" (at 0 0 0) (layer "F.Fab") (hide yes) (uuid "p-logo") (effects (font (size 1 1) (thickness 0.15)))) ${imageNode(0, 0, png(10, 10))})\n`;
  const root = await boardProject(home, BOARD.replace('\t(gr_rect (start 0 0) (end 100 60)', `${dim}${target}${table}${picture}${fpPicture}\t(gr_rect (start 0 0) (end 100 60)`));
  const exact = (x: number, y: number) => call(home, "add_text_local", { path: root, text: "AB", sizeMm: 1, x, y, placement: "exact", dryRun: true });
  for (const [x, y, hit] of [
    [50, 48, "silk dimension"],
    [50, 46.6, 'silk dimension text "20.0000 mm"'],
    [75, 50, "silk target"],
    [68, 57, "silk table"],
    [90, 40, "silk picture"],
  ] as Array<[number, number, string]>) {
    const r = await exact(x, y);
    assert.equal(r.body.code, "spot_not_clear", `${hit} at (${x}, ${y}): ${JSON.stringify(r.body)}`);
    assert.ok(r.body.asked.hits.includes(hit), `${hit} in ${JSON.stringify(r.body.asked.hits)}`);
  }
  const beside = await exact(36, 44);
  assert.equal(beside.isError, false, JSON.stringify(beside.body));
  assert.deepEqual(beside.body.notJudged.items, [{ what: "L1's picture", at: { x: 35, y: 40 } }]);
  assert.deepEqual(beside.body.notJudged.near, beside.body.notJudged.items, "3.2 mm from the text: near");
  const far = await exact(80, 20);
  assert.equal(far.isError, false, JSON.stringify(far.body));
  assert.equal(far.body.notJudged.near, undefined, "45 mm away: counted, not near");
  assert.match(far.body.notJudged.note, /none is within 10 mm/);
  assert.match(beside.body.notJudged.note, /render_local/);
});

test("add_text_local writes nothing when the board changed on disk while it placed the text", async (t) => {
  const home = tmpDir();
  const root = await boardProject(home);
  const file = path.join(root, "judge.kicad_pcb");
  const original = fsp.readFile;
  let boardReads = 0;
  t.mock.method(fsp, "readFile", async (p: unknown, ...rest: unknown[]) => {
    const data = await (original as (...a: unknown[]) => Promise<Buffer | string>)(p, ...rest);
    if (String(p) === file && ++boardReads === 2) return Buffer.concat([data as Buffer, Buffer.from("\n")]);
    return data;
  });
  const r = await call(home, "add_text_local", { path: root, text: "AB", sizeMm: 1, x: 60, y: 50 });
  t.mock.restoreAll();
  assert.equal(r.body.code, "board_changed");
  assert.equal(r.body.written, false);
  assert.deepEqual((await fsp.readdir(root)).filter((f) => f.startsWith(".heypcb-")), [], "the backup and the temp file are taken back");
});

test("add_text_local on KiCad's own files: after the last silkscreen text, mirrored on the back, the KiCad 8 file in its own one-line style", async () => {
  const home = tmpDir();
  const k10 = await copyFixture("blinky10", home);
  const file10 = path.join(k10, "blinky.kicad_pcb");
  const before = await fsp.readFile(file10);
  const r = await call(home, "add_text_local", { path: k10, text: "WREN rev A", sizeMm: 1, x: 115, y: 106, layer: "B.SilkS" });
  assert.equal(r.isError, false, JSON.stringify(r.body));
  const after = await fsp.readFile(file10);
  const piece = after.subarray(r.body.bytes.atByte, r.body.bytes.atByte + r.body.bytes.inserted).toString("utf8");
  assert.match(piece, /\t\t\t\(justify mirror\)\n\t\t\)\n\t\)$/);
  assert.ok(before.subarray(0, r.body.bytes.atByte).toString("utf8").endsWith('(justify left)\n\t\t)\n\t)'), "after the Ω text on F.SilkS (layer 5), before the tracks");
  assert.equal(after.subarray(r.body.bytes.atByte + r.body.bytes.inserted).toString("utf8").slice(0, 10), "\n\t(segment");
  const k8 = await copyFixture("blinky2", home);
  const r8 = await call(home, "add_text_local", { path: k8, text: "REV 1", sizeMm: 1, x: 115, y: 106 });
  assert.equal(r8.isError, false, JSON.stringify(r8.body));
  const a8 = await fsp.readFile(path.join(k8, "blinky.kicad_pcb"));
  assert.match(a8.subarray(r8.body.bytes.atByte, r8.body.bytes.atByte + r8.body.bytes.inserted).toString("utf8"), /^\n {2}\(gr_text "REV 1" \(at 115 106 0\) \(layer "F\.SilkS"\) \(uuid "[0-9a-f-]{36}"\) \(effects \(font \(size 1 1\) \(thickness 0\.15\)\)\)\)$/);
});

// A board whose silkscreen texts are text variables, as KiCad expands them when it draws.
const VAR_BOARD = (extra = "") =>
  `(kicad_pcb\n\t(version 20260206)\n\t(generator "pcbnew")\n\t(generator_version "10.0")\n\t(title_block\n\t\t(title "A VERY LONG BOARD TITLE")\n\t\t(rev "B")\n\t)\n${LAYERS}` +
  `\t(property "SERIAL" "SN-0000000000000001")\n` +
  `\t(gr_text "\${TITLE}" (at 50 30 0) (layer "F.SilkS") (uuid "t-title") (effects (font (size 1 1) (thickness 0.15))))\n` +
  `\t(gr_text "\${COMPANY}" (at 20 50 0) (layer "F.SilkS") (uuid "t-empty") (effects (font (size 5 5) (thickness 0.5))))\n` +
  `\t(gr_text "\${BOARD_CODE}" (at 80 20 0) (layer "F.SilkS") (uuid "t-pro") (effects (font (size 1 1) (thickness 0.15))))\n` +
  `\t(gr_text "\${MYSTERY}" (at 50 50 0) (layer "F.SilkS") (uuid "t-unknown") (effects (font (size 1 1) (thickness 0.15))))\n` +
  `\t(gr_text "\${U77:VALUE}" (at 20 10 0) (layer "F.SilkS") (uuid "t-xref") (effects (font (size 1 1) (thickness 0.15))))\n` +
  `\t(gr_text "\${SERIAL}" (at 80 40 0) (layer "F.SilkS") (uuid "t-prop") (effects (font (size 1 1) (thickness 0.15))))\n` +
  `\t(footprint "lib:Thing" (layer "F.Cu") (uuid "f-u77") (at 40 42) (property "Reference" "U77" (at 0 0 0) (layer "F.Fab") (hide yes) (uuid "p1") (effects (font (size 1 1) (thickness 0.15)))) (property "Value" "A-LONG-PART-VALUE-HERE" (at 0 0 0) (layer "F.Fab") (hide yes) (uuid "p2") (effects (font (size 1 1) (thickness 0.15)))) (fp_text user "\${REFERENCE}" (at 0 0 0) (layer "F.SilkS") (uuid "p3") (effects (font (size 1 1) (thickness 0.15)))))\n` +
  extra +
  `\t(gr_rect (start 0 0) (end 100 60) (stroke (width 0.1) (type default)) (fill no) (layer "Edge.Cuts") (uuid "e-out"))\n)\n`;

test("texts are judged as KiCad prints them: title block, project and board variables expanded, an empty one drawing nothing, an unknown one measured wide", async () => {
  const home = tmpDir();
  const root = path.join(home, "projects", "vars");
  await fsp.mkdir(root, { recursive: true });
  await fsp.writeFile(path.join(root, "vars.kicad_pcb"), VAR_BOARD());
  await fsp.writeFile(path.join(root, "vars.kicad_pro"), JSON.stringify({ text_variables: { BOARD_CODE: "WREN-PROTO-2026-RELEASE-CANDIDATE" } }));
  const exact = (x: number, y: number, text = "AB") => call(home, "add_text_local", { path: root, text, sizeMm: 1, x, y, placement: "exact", dryRun: true });
  // Each spot is clear of the text as typed ("${TITLE}" is 8 letters) and on the text as printed.
  for (const [x, y, hit] of [
    [60, 30, 'silk text "A VERY LONG BOARD TITLE"'],
    [92, 20, 'silk text "WREN-PROTO-2026-RELEASE-CANDIDATE"'],
    [60, 50, 'silk text "${MYSTERY}"'],
    [29, 10, 'silk text "A-LONG-PART-VALUE-HERE"'],
    [88, 40, 'silk text "SN-0000000000000001"'],
  ] as Array<[number, number, string]>) {
    const r = await exact(x, y);
    assert.equal(r.body.code, "spot_not_clear", `${hit} at (${x}, ${y}): ${JSON.stringify(r.body)}`);
    assert.ok(r.body.asked.hits.includes(hit), `${hit} in ${JSON.stringify(r.body.asked.hits)}`);
  }
  const fpRef = await exact(40, 42);
  assert.ok(fpRef.body.asked.hits.includes('U77\'s text "U77"'), JSON.stringify(fpRef.body.asked));
  // ${COMPANY} is empty: KiCad draws nothing there, so its 5 mm letters are no obstacle.
  const empty = await exact(20, 50);
  assert.equal(empty.isError, false, JSON.stringify(empty.body));
  assert.equal(empty.body.textVariables.expanded, 7);
  assert.deepEqual(empty.body.textVariables.unknown, [{ token: "MYSTERY", what: 'silk text "${MYSTERY}"' }]);
  // The new text's own variable is measured as printed and written as typed; an unknown one is refused.
  const rev = await call(home, "add_text_local", { path: root, text: "rev ${REVISION}", sizeMm: 1, x: 20, y: 50, placement: "exact" });
  assert.equal(rev.isError, false, JSON.stringify(rev.body));
  assert.equal(rev.body.shownText, "rev B");
  assert.ok(Math.abs(rev.body.box.widthMm - textBox("rev B", 1, 0.15).x2 * 2) < 1e-3, "the box of what KiCad prints");
  assert.match(await fsp.readFile(path.join(root, "vars.kicad_pcb"), "utf8"), /\(gr_text "rev \$\{REVISION\}"/);
  const unknown = await call(home, "add_text_local", { path: root, text: "lot ${LOT_NUMBER}", sizeMm: 1, x: 20, y: 55 });
  assert.equal(unknown.body.code, "unknown_text_variable");
  assert.equal(unknown.body.written, false);
  assert.deepEqual(unknown.body.unknown, ["LOT_NUMBER"]);
  assert.ok(unknown.body.known.includes("TITLE") && unknown.body.known.includes("BOARD_CODE") && unknown.body.known.includes("SERIAL"));
  assert.match(unknown.body.fix, /add_text_local/);
});

test("add_text_local in a bound folder writes under the folder's lock, after the call holding it", async () => {
  const home = tmpDir();
  const root = await boardProject(home);
  const c = ctx(home);
  await fsp.mkdir(path.join(root, ".heypcb"), { recursive: true });
  await fsp.writeFile(path.join(root, ".heypcb", "workspace.json"), JSON.stringify({ version: 1, projectId: "prj_bound", apiBase: c.config.apiBase, stem: "judge", files: {}, conflicts: [], boundAt: new Date().toISOString() }));
  const workspaces = new Workspaces(path.join(home, ".config", "heypcb", "workspaces.json"), c.config.apiBase);
  const held = await workspaces.adopt((await Workspace.load(root))!);
  // A sync holding the folder (a remote call on the bound project): the write waits for it.
  let released = 0;
  const holder = held.lock.run(async () => {
    await sleep(400);
    released = Date.now();
  });
  const res = await callLocalTool({ ...c, workspaces }, "add_text_local", { path: root, text: "AB", sizeMm: 1, x: 60, y: 50 });
  await holder;
  assert.equal(res.isError, undefined, JSON.stringify(res.structuredContent));
  const st = await fsp.stat(path.join(root, "judge.kicad_pcb"));
  assert.ok(released > 0 && st.mtimeMs >= released - 2, `written after the lock was let go (${st.mtimeMs} vs ${released})`);
});

test("add_text_local refuses board_busy while another local edit holds the board, and leaves that edit's lock alone", async () => {
  const home = tmpDir();
  const root = await boardProject(home);
  const file = path.join(root, "judge.kicad_pcb");
  const before = await fsp.readFile(file);
  const lock = `${file}.heypcb-repair.lock`;
  await fsp.writeFile(lock, "");
  const r = await call(home, "add_text_local", { path: root, text: "AB", sizeMm: 1, x: 60, y: 50 });
  assert.equal(r.body.code, "board_busy");
  assert.equal(r.body.written, false);
  assert.match(r.body.fix, /add_text_local/);
  assert.ok(before.equals(await fsp.readFile(file)));
  assert.ok(await fsp.stat(lock).then(() => true, () => false), "the other edit's lock is still there");
  assert.deepEqual((await fsp.readdir(root)).filter((f) => f.startsWith(".heypcb-")), [], "no backup, no temp file");
});

test("a label avoids via holes that reach the selected face and reports their gap", async () => {
  const home = tmpDir();
  const root = await boardProject(home);
  const args = { path: root, text: "A", sizeMm: 1, dryRun: true };
  const preview = await call(home, "add_text_local", args);
  const { x, y } = preview.body.at;
  const file = path.join(root, "judge.kicad_pcb");
  const via = (layers: string) => BOARD.slice(0, BOARD.lastIndexOf(")")) +
    '(via (at ' + x + ' ' + y + ') (size 0.8) (drill 0.4) (layers ' + layers + ')))';
  await fsp.writeFile(file, via('"F.Cu" "In1.Cu"'));
  const exact = { ...args, x, y, placement: "exact" };
  const blocked = await call(home, "add_text_local", exact);
  assert.equal(blocked.body.code, "spot_not_clear");
  assert.match(blocked.body.error, /via hole/);
  const other = await call(home, "add_text_local", args);
  assert.equal(other.body.checkedAgainst.via, 1);
  assert.ok(other.body.clearanceMmByKind.via > 0);
  await fsp.writeFile(file, via('"In1.Cu" "B.Cu"'));
  assert.equal((await call(home, "add_text_local", exact)).isError, false);
});
