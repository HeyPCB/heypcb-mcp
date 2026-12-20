/**
 * check_local's compare placed against what changed on the board
 * (board-diff.ts, kicad-local.ts `diffFindings`): the board's items read
 * from its bytes (boxes, nets, every uuid), the change between two boards
 * (an added text, a moved via, a moved footprint, a renamed net, a
 * board-wide node, another input), and where a finding is against it. Then
 * the whole answer through the fake kicad-cli (fake-kicad-cli.ts), with
 * synthetic reports on a small board: a finding at a new text, a length
 * finding on an untouched net, a finding on a changed footprint's net, a
 * moved via, a board whose items did not change, a rules file changed, a
 * before report kept with no rows beside it (its backup read, or none),
 * and the rows of old boards pruned. The real kicad-cli runs in
 * kicad-cli-board.test.ts.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import path from "node:path";
import { Auth } from "../src/auth.ts";
import { loadConfig } from "../src/config.ts";
import { CredentialStore } from "../src/credentials.ts";
import { boardOfBytes } from "../src/board-scan.ts";
import { boardChange, boardItems, changeSummary, kicadUnescape, packItems, unpackItems, Placer, AT_CHANGE_MARGIN_MM, type BoardItems } from "../src/board-diff.ts";
import { diffFindings } from "../src/kicad-local.ts";
import { callLocalTool } from "../src/local-tools.ts";
import type { Finding } from "../src/kicad-cli.ts";
import { installFakeKicadCli } from "./fake-kicad-cli.ts";
import { copyFixture, tmpDir } from "./helpers.ts";

const posix = process.platform !== "win32";
const skip = { skip: posix ? false : "the fake kicad-cli is a POSIX shell script" };
const fake = posix ? await installFakeKicadCli() : null;
after(() => fake?.restore());

const U = {
  r1: "a1000000-0000-4000-8000-000000000001",
  r2: "a1000000-0000-4000-8000-000000000002",
  led: "b1000000-0000-4000-8000-000000000001",
  dm1: "b1000000-0000-4000-8000-000000000002",
  dm2: "b1000000-0000-4000-8000-000000000003",
  gnd: "b1000000-0000-4000-8000-000000000004",
  vin: "b1000000-0000-4000-8000-000000000005",
  via: "e1000000-0000-4000-8000-000000000001",
  edge: "c1000000-0000-4000-8000-000000000001",
};

const resistor = (ref: string, uuid: string, x: number, a: [number, string], b: [number, string]) => `  (footprint "blinky:R_0603"
    (layer "F.Cu")
    (uuid "${uuid}")
    (at ${x} 100)
    (property "Reference" "${ref}" (at 0 -1.5 0) (layer "F.SilkS") (uuid "${uuid}-a") (effects (font (size 1 1) (thickness 0.15))))
    (property "Value" "1k" (at 0 1.5 0) (layer "F.Fab") (uuid "${uuid}-b") (effects (font (size 1 1) (thickness 0.15))))
    (property "Footprint" "blinky:R_0603" (at 0 0 0) (layer "F.Fab") (hide yes) (uuid "${uuid}-c") (effects (font (size 1.27 1.27) (thickness 0.15))))
    (attr smd)
    (fp_rect (start -1.48 -0.73) (end 1.48 0.73) (stroke (width 0.05) (type solid)) (fill none) (layer "F.CrtYd") (uuid "${uuid}-d"))
    (pad "1" smd roundrect (at -0.825 0) (size 0.8 0.95) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25) (net ${a[0]} "${a[1]}") (uuid "${uuid}-1"))
    (pad "2" smd roundrect (at 0.825 0) (size 0.8 0.95) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25) (net ${b[0]} "${b[1]}") (uuid "${uuid}-2"))
  )`;

/** A KiCad 8 board: R1 and R2 near (110..120, 100), a GND via at (125, 95), DM1, DM2 and GND tracks far off to the right. */
function board(opts: { r2x?: number; viaAt?: [number, number]; dm1Name?: string; setup?: string; extra?: string } = {}): string {
  const [vx, vy] = opts.viaAt ?? [125, 95];
  return `(kicad_pcb
  (version 20240108)
  (generator "pcbnew")
  (generator_version "8.0")
  (general (thickness 1.6) (legacy_teardrops no))
  (paper "A4")
  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
    (36 "B.SilkS" user "B.Silkscreen")
    (37 "F.SilkS" user "F.Silkscreen")
    (38 "B.Mask" user)
    (39 "F.Mask" user)
    (44 "Edge.Cuts" user)
    (46 "B.CrtYd" user "B.Courtyard")
    (47 "F.CrtYd" user "F.Courtyard")
    (48 "B.Fab" user)
    (49 "F.Fab" user)
  )
  (setup ${opts.setup ?? "(pad_to_mask_clearance 0)"})
  (net 0 "")
  (net 1 "VIN")
  (net 2 "LED")
  (net 3 "GND")
  (net 4 "${opts.dm1Name ?? "DM1"}")
  (net 5 "DM2")
${resistor("R1", U.r1, 110, [1, "VIN"], [2, "LED"])}
${resistor("R2", U.r2, opts.r2x ?? 120, [2, "LED"], [3, "GND"])}
  (segment (start 110.825 100) (end 115 100) (width 0.25) (layer "F.Cu") (net 2) (uuid "${U.led}"))
  (segment (start 150 100) (end 170 100) (width 0.2) (layer "F.Cu") (net 4) (uuid "${U.dm1}"))
  (segment (start 150 104) (end 170 104) (width 0.2) (layer "F.Cu") (net 5) (uuid "${U.dm2}"))
  (segment (start 150 108) (end 170 108) (width 0.3) (layer "B.Cu") (net 3) (uuid "${U.gnd}"))
  (segment (start 124 97.5) (end 128 97.5) (width 0.2) (layer "B.Cu") (net 1) (uuid "${U.vin}"))
  (via (at ${vx} ${vy}) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 3) (uuid "${U.via}"))
  (gr_rect (start 100 90) (end 180 112) (stroke (width 0.1) (type default)) (fill none) (layer "Edge.Cuts") (uuid "${U.edge}"))${opts.extra ?? ""}
)
`;
}

const TEXT_UUID = "f1000000-0000-4000-8000-000000000001";
const withText = (x = 115, y = 106) => board({ extra: `\n  (gr_text "REV A" (at ${x} ${y} 0) (layer "F.SilkS") (uuid "${TEXT_UUID}") (effects (font (size 1 1) (thickness 0.15))))` });

function itemsOf(text: string, uuids = true): BoardItems & { uuids: Map<string, number> } {
  const b = boardOfBytes("/x/blinky.kicad_pcb", Buffer.from(text, "utf8"));
  return { ...boardItems(b, { uuids }), uuids: boardItems(b, { uuids: true }).uuids! };
}

function placer(before: string, afterText: string, opts: { otherFiles?: string[]; refilled?: boolean; findings?: Finding[] } = {}) {
  const b = itemsOf(before);
  const a = itemsOf(afterText);
  const change = boardChange(b, a, { otherFiles: opts.otherFiles ?? [], refilled: opts.refilled ?? false });
  const scanned = boardOfBytes("/x/blinky.kicad_pcb", Buffer.from(afterText, "utf8"));
  return { change, after: a, placer: new Placer(change, a, scanned, opts.findings) };
}

const item = (text: string, x: number, y: number, uuid?: string) => ({ text, x, y, ...(uuid ? { uuid } : {}) });
const f = (type: string, message: string, where: Finding["where"], severity = "error"): Finding => ({ severity, type, message, where });
const lengthOf = (net: string, uuid: string, actual: string) => f("length_out_of_range", `Track length out of range (rule 'len' max length 20.0000 mm; actual ${actual} mm)`, [item(`Track [${net}] on F.Cu, length 20.0000 mm`, 150, net === "DM1" ? 100 : 104, uuid)]);

test("a board's items: a footprint's box around its pads, courtyard and shown texts, its pads' nets, every uuid to its row", () => {
  const items = itemsOf(board());
  const heads = items.rows.map((r) => r.head);
  assert.deepEqual(heads, ["footprint", "footprint", "segment", "segment", "segment", "segment", "segment", "via", "gr_rect"]);
  const r1 = items.rows[0];
  assert.equal(r1.label, "R1");
  assert.deepEqual(r1.nets, ["LED", "VIN"]);
  assert.equal(r1.cu, true);
  // The courtyard (±1.48 × ±0.73) and the two shown texts (±1.5 mm, 1.17 × (1 + 3 × 0.15) tall); the hidden Footprint field is not drawn.
  assert.ok(r1.box!.x1 <= 108.52 && r1.box!.x2 >= 111.48, JSON.stringify(r1.box));
  assert.ok(r1.box!.y1 < 98.5 - 0.84 && r1.box!.y2 > 101.5 + 0.84, JSON.stringify(r1.box));
  assert.ok(r1.box!.x1 > 107 && r1.box!.x2 < 113, `the hidden Footprint field (13 letters at its origin) is not drawn, so it does not widen it: ${JSON.stringify(r1.box)}`);
  // KiCad 8's net table: a track's (net 4) is DM1.
  assert.deepEqual(items.rows[3].nets, ["DM1"]);
  assert.equal(items.rows[7].head, "via");
  assert.deepEqual(items.rows[7].box, { x1: 124.7, y1: 94.7, x2: 125.3, y2: 95.3 });
  assert.equal(items.rows[8].cu, false);
  // A pad's and a property's uuid lead to their footprint's row.
  assert.equal(items.uuids.get(`${U.r2}-2`), 1);
  assert.equal(items.uuids.get(`${U.r1}-a`), 0);
  assert.equal(items.uuids.get(U.via), 7);
  assert.deepEqual(Object.keys(items.wide).sort(), ["general", "layers", "setup"]);
  assert.equal(items.netTable![4], "DM1");
  // Kept and read back: the same rows, the boxes rounded outward to 0.001 mm.
  const back = unpackItems(JSON.parse(JSON.stringify(packItems(items))), items.sha)!;
  assert.deepEqual(back.rows.map((r) => [r.head, r.hash, r.nets, r.label, r.cu]), items.rows.map((r) => [r.head, r.hash, r.nets, r.label, r.cu]));
  for (const [i, r] of back.rows.entries()) assert.ok(r.box!.x1 <= items.rows[i].box!.x1 && r.box!.x2 >= items.rows[i].box!.x2);
  assert.equal(unpackItems(JSON.parse(JSON.stringify(packItems(items))), "another sha"), null, "rows are only ever read as the board they were made of");
});

/** The board above as KiCad 10 writes it: no net table, each item naming its own net (DM1's as `dm1`). */
const kicad10 = (text: string, dm1 = "DM1") =>
  text
    .replace(/\(version 20240108\)/, "(version 20260206)")
    .replace(/\n {2}\(net \d+ "[^"]*"\)/g, "")
    .replace(/\(net (\d) "([^"]+)"\)/g, '(net "$2")')
    .replace(/\(net 2\)/, '(net "LED")')
    .replace(/\(net 4\)/, `(net "${dm1}")`)
    .replace(/\(net 5\)/, '(net "DM2")')
    .replace(/\(net 3\)/g, '(net "GND")')
    .replace(/\(net 1\)/, '(net "VIN")');

test("a KiCad 10 board names each item's net itself", () => {
  const items = itemsOf(kicad10(board()));
  assert.equal(items.netTable, null);
  assert.deepEqual(items.rows.map((r) => r.nets.join(",")), ["LED,VIN", "GND,LED", "LED", "DM1", "DM2", "GND", "VIN", "GND", ""]);
});

test("a net the file escapes is named as KiCad's reports print it: a length finding on the far copper of /A{slash}B, after a track was added to it, is the change's", () => {
  // How kicad-cli 10.0.8 printed each of these board net names in its DRC report's item descriptions (2026-12-20).
  const printed: Array<[string, string]> = [
    ["/A{slash}B", "/A/B"],
    ["Net-(R1-RT{slash}CLK)", "Net-(R1-RT/CLK)"],
    ["X{lt}1{gt}", "X<1>"],
    ["Q{dblquote}R", 'Q"R'],
    ["Q{quote}R", "Q'R"],
    ["P{bar}Q", "P|Q"],
    ["C{colon}D", "C:D"],
    ["S{space}T", "S T"],
    ["D{dollar}E", "D$E"],
    ["N{comma}M", "N,M"],
    ["R{backslash}S", "R\\S"],
    ["T{tab}U", "T\tU"],
    ["{brace}x", "{x"],
    ["{slash}{slash}", "//"],
    ["~{RST}", "~{RST}"],
    ["~{A{slash}B}", "~{A/B}"],
    ["${VAR}", "${VAR}"],
    ["^{up}", "^{up}"],
    ["_{dn}", "_{dn}"],
    ["U{unknown}V", "U{unknown}V"],
    ["a{{slash}}b", "a{/}b"],
    ["W{slash", "W{slash"],
  ];
  for (const [file, report] of printed) assert.equal(kicadUnescape(file), report, file);

  // KiCad 8: the table names net 4 "/A{slash}B", and a zone names it by net_name. A track of it is added 20 mm from its other one.
  const zone = `\n  (zone (net 4) (net_name "/A{slash}B") (layer "B.Cu") (uuid "d1000000-0000-4000-8000-000000000002") (hatch edge 0.5) (connect_pads (clearance 0.2)) (min_thickness 0.2) (fill yes (thermal_gap 0.5) (thermal_bridge_width 0.5)) (polygon (pts (xy 150 102) (xy 170 102) (xy 170 103) (xy 150 103))))`;
  const track = `\n  (segment (start 175 92) (end 178 92) (width 0.2) (layer "F.Cu") (net 4) (uuid "b1000000-0000-4000-8000-0000000000ab"))`;
  const grown = placer(board({ dm1Name: "/A{slash}B", extra: zone }), board({ dm1Name: "/A{slash}B", extra: zone + track }));
  assert.equal(grown.after.netTable![4], "/A/B");
  assert.deepEqual(grown.after.rows[3].nets, ["/A/B"]);
  assert.deepEqual(grown.after.rows.find((r) => r.head === "zone")!.nets, ["/A/B"]);
  assert.deepEqual([...grown.change.nets], ["/A/B"]);
  const s = changeSummary(grown.change, grown.after) as Record<string, any>;
  assert.deepEqual([s.nets, s.items.map((i: Record<string, unknown>) => i.what)], [["/A/B"], ["track [/A/B] on F.Cu"]]);
  // The length finding as kicad-cli 10.0.8 wrote it for such a net: on the net's old track, 9 mm from the new one.
  const len = f("length_out_of_range", "Track length out of range (rule 'len' max length 85.0000 mm; actual 88.0000 mm)", [item("Track [/A/B] on F.Cu, length 20.0000 mm", 150, 100, U.dm1)]);
  assert.equal(grown.placer.place(len, "new"), "it is on /A/B, whose copper changed");
  // KiCad 10 names the net on each item.
  assert.deepEqual(itemsOf(kicad10(board(), "/A{slash}B")).rows[3].nets, ["/A/B"]);
});

test("the change: an added text is one added row with its box; a moved via its old and new rows, paired; a moved footprint changes its pads' nets", () => {
  const text = placer(board(), withText());
  assert.deepEqual(text.change.added.map((i) => text.after.rows[i].head), ["gr_text"]);
  assert.equal(text.change.removed.length, 0);
  assert.deepEqual([...text.change.nets], [], "a silkscreen text carries no copper");
  assert.deepEqual(text.change.anywhere, []);
  const s = changeSummary(text.change, text.after) as Record<string, any>;
  assert.deepEqual([s.added, s.changed, s.removed, s.byKind], [1, 0, 0, { gr_text: 1 }]);
  assert.equal(s.items[0].what, 'text "REV A" on F.SilkS');
  assert.equal(s.marginMm, AT_CHANGE_MARGIN_MM);

  const via = placer(board(), board({ viaAt: [140, 95] }));
  assert.equal(via.change.added.length, 1);
  assert.equal(via.change.removed.length, 1);
  assert.deepEqual([...via.change.nets], ["GND"]);
  const v = changeSummary(via.change, via.after) as Record<string, any>;
  assert.deepEqual([v.added, v.changed, v.removed], [0, 1, 0]);
  assert.deepEqual(v.items[0], { how: "changed", what: "via [GND]", box: { x1: 139.7, y1: 94.7, x2: 140.3, y2: 95.3 }, was: { x1: 124.7, y1: 94.7, x2: 125.3, y2: 95.3 } });

  const fp = placer(board(), board({ r2x: 121 }));
  assert.deepEqual(fp.change.added.map((i) => fp.after.rows[i].label), ["R2"]);
  assert.deepEqual([...fp.change.nets].sort(), ["GND", "LED"]);
});

test("the change can be anywhere: a board-wide node, another input, a net renamed in KiCad 8's table, an item whose place is unread", () => {
  assert.deepEqual(placer(board(), board({ setup: "(pad_to_mask_clearance 0.05)" })).change.anywhere, ["the board's setup changed"]);
  assert.deepEqual(placer(board(), board(), { otherFiles: ["blinky.kicad_dru"] }).change.anywhere, ["blinky.kicad_dru changed besides the board"]);
  // Renamed in the table only: the track's bytes still say (net 4), but its net is another.
  const renamed = placer(board(), board({ dm1Name: "DQ1" }));
  assert.deepEqual([renamed.change.added.length, renamed.change.removed.length], [0, 0]);
  assert.deepEqual([...renamed.change.nets].sort(), ["DM1", "DQ1"]);
  // Bytes outside the items only: nothing changed.
  const blank = placer(board(), board() + "\n");
  assert.deepEqual([blank.change.added.length, blank.change.removed.length, blank.change.nets.size, blank.change.anywhere.length], [0, 0, 0, 0]);
});

test("where a finding is: at a new text, on an untouched net far off, on a changed footprint's net, at a moved via's old and new places", () => {
  const text = placer(board(), withText());
  const overlap = f("silk_overlap", "Silkscreen clearance", [item("Text 'REV A' on F.Silkscreen", 115, 106, TEXT_UUID), item("Segment of R2 on F.Silkscreen", 120, 101, `${U.r2}-a`)], "warning");
  assert.match(text.placer.place(overlap, "new")!, /names text "REV A" on F\.SilkS, which the change touched/);
  assert.equal(text.placer.place(lengthOf("DM1", U.dm1, "20.0021"), "new"), null, "a length finding on DM1, 35 mm off, on an untouched track");
  // Near the text but naming only untouched items: still at the change (within the margin).
  const near = f("silk_over_copper", "Silkscreen clipped by solder mask", [item("Pad 2 [LED] of R1 on F.Cu", 110.825, 100, `${U.r1}-2`)], "warning");
  assert.equal(text.placer.place(near, "new"), null, "R1's pad is 5 mm from the text's box, past the 3 mm margin");
  const value = f("silk_overlap", "Silkscreen clearance", [item("R1's value on F.Fab", 110, 101.5, `${U.r1}-b`)], "warning");
  assert.match(text.placer.place(value, "new")!, /lies within 3 mm of a changed item/, "R1's value text reaches within the margin, though its anchor does not");
  // An item with no id, or one no longer on the board, cannot be shown untouched.
  assert.match(text.placer.place(f("clearance", "Clearance", [{ text: "Track [DM1] on F.Cu", x: 160, y: 100 }]), "new")!, /carries no id/);
  assert.match(text.placer.place(f("clearance", "Clearance", [item("Via [GND]", 160, 100, "0f000000-0000-4000-8000-00000000dead")]), "gone")!, /is not on the board any more/);

  // A net whose name holds a bracket is read whole.
  const bus = placer(board({ dm1Name: "/bus[0]" }), board({ dm1Name: "/bus[0]", extra: "\n  (segment (start 150 101) (end 151 101) (width 0.2) (layer \"F.Cu\") (net 4) (uuid \"b1000000-0000-4000-8000-0000000000aa\"))" }));
  assert.deepEqual([...bus.change.nets], ["/bus[0]"]);
  assert.equal(bus.placer.place(f("length_out_of_range", "Track length out of range (actual 21 mm)", [item("Track [/bus[0]] on F.Cu, length 20.0000 mm", 170, 100, U.dm1)]), "new"), "it is on /bus[0], whose copper changed");

  const fp = placer(board(), board({ r2x: 121 }));
  const gnd = f("track_dangling", "Track has unconnected end", [item("Track [GND] on B.Cu, length 20.0000 mm", 170, 108, U.gnd)], "warning");
  assert.equal(fp.placer.place(gnd, "new"), "it is on GND, whose copper changed", "50 mm from R2, on R2's own net");
  assert.equal(fp.placer.place(lengthOf("DM2", U.dm2, "20.5"), "new"), null);

  const via = placer(board(), board({ viaAt: [140, 95] }));
  const old = f("clearance", "Clearance violation", [item("Via [GND] on F.Cu - B.Cu", 125, 95, U.via)]);
  assert.match(via.placer.place(old, "gone")!, /names via \[GND\], which the change touched/);
  // The VIN track 2 mm from where the via was: its own bytes unchanged, near the via's old box only.
  const vin = f("hole_clearance", "Hole clearance violation", [item("Track [VIN] on B.Cu, length 4.0000 mm", 124, 97.5, U.vin)]);
  assert.match(via.placer.place(vin, "gone")!, /within 3 mm of a changed item/);
  const moved = placer(board({ viaAt: [140, 95] }), board({ viaAt: [140, 95] }) + "\n");
  assert.equal(moved.placer.place(vin, "gone"), null, "with the via already moved, nothing changed near the VIN track");
});

/** 8 mm of DM1 added at (170..178, 100): 3.8 mm from DM2's track and 7.8 mm from GND's, past the 3 mm margin. */
const DM1_LONGER = `\n  (segment (start 170 100) (end 178 100) (width 0.2) (layer "F.Cu") (net 4) (uuid "b1000000-0000-4000-8000-0000000000ac"))`;
/** A skew finding as kicad-cli 10.0.8 writes one (2026-12-20): measured against the rule's longest net, naming only its own net's item. */
const skewOf = (net: string, uuid: string, at: [number, number], skew: string, target: string, from: string, own: string, rule = "skew_dm") =>
  f("skew_out_of_range", `Skew between tracks out of range (rule '${rule}' max skew 1.0000 mm; actual ${skew} mm; target net length ${target} mm (from ${from}); actual ${own} mm)`, [item(`Track [${net}] on F.Cu, length ${own} mm`, at[0], at[1], uuid)]);

test("a skew finding names only its own net's items, and is the change's when it is measured against a changed net or its rule measures one", () => {
  // DM1, DM2 and GND under one skew rule, the lengths as if GND's were 25 mm. Before, GND is the longest and DM2 5 mm
  // short of it; the 8 mm added to DM1 (now 28 mm) makes DM1 the longest, and every finding after is measured against it.
  const beforeDm2 = skewOf("DM2", U.dm2, [150, 104], "-5.0000", "25.0000", "GND", "20.0000");
  const afterDm2 = skewOf("DM2", U.dm2, [150, 104], "-8.0000", "28.0000", "DM1", "20.0000");
  const afterGnd = skewOf("GND", U.gnd, [150, 108], "-3.0000", "28.0000", "DM1", "25.0000");
  const other = skewOf("VIN", U.vin, [124, 97.5], "-2.0000", "6.0000", "LED", "4.0000", "skew_power");
  const known = placer(board(), board({ extra: DM1_LONGER }), { findings: [beforeDm2, afterDm2, afterGnd, other] });
  assert.deepEqual([...known.change.nets], ["DM1"]);
  assert.equal(known.placer.place(afterDm2, "new"), "it is measured against DM1, the longest net of its skew rule, whose copper changed");
  assert.equal(known.placer.place(afterGnd, "new"), "it is measured against DM1, the longest net of its skew rule, whose copper changed", "GND's track, 7.8 mm off");
  // The finding before names DM2's item and GND, neither changed: its rule measures DM1, as the findings after show.
  assert.equal(known.placer.place(beforeDm2, "gone"), "its rule 'skew_dm' also measures DM1, whose copper changed, and KiCad sets each net of a skew rule against the rule's longest");
  assert.equal(known.placer.place(other, "new"), null, "a skew rule over nets the change did not touch is elsewhere");
  // Not told the two reports' findings, a skew finding is the change's whenever copper changed.
  const blind = placer(board(), board({ extra: DM1_LONGER }));
  assert.match(blind.placer.place(beforeDm2, "gone")!, /^KiCad sets each net of a skew rule against the rule's longest net, and the change touched the copper of DM1$/);
  // No copper changed (a text): a skew finding is placed as any other.
  assert.equal(placer(board(), withText(), { findings: [afterDm2] }).placer.place(afterDm2, "new"), null);
  // KiCad names the target in the file's spelling: "(from Net-(R1-RT{slash}CLK))", the net the board's items call Net-(R1-RT/CLK).
  const esc = "Net-(R1-RT{slash}CLK)";
  const escaped = placer(board({ dm1Name: esc }), board({ dm1Name: esc, extra: DM1_LONGER }));
  const onDm2 = skewOf("DM2", U.dm2, [150, 104], "-8.0000", "28.0000", esc, "20.0000");
  assert.equal(escaped.placer.place(onDm2, "new"), "it is measured against Net-(R1-RT/CLK), the longest net of its skew rule, whose copper changed");
});

test("with a refill, a zone around changed copper counts as changed; without it, the zone's fill is the stored one", () => {
  const zone = `\n  (zone (net 3) (net_name "GND") (layer "B.Cu") (uuid "d1000000-0000-4000-8000-000000000001") (hatch edge 0.5) (connect_pads (clearance 0.2)) (min_thickness 0.2) (fill yes (thermal_gap 0.5) (thermal_bridge_width 0.5)) (polygon (pts (xy 120 90) (xy 180 90) (xy 180 112) (xy 120 112))))`;
  const dm = f("starved_thermal", "Thermal relief connection to zone incomplete", [item("Zone [GND] on B.Cu", 175, 111, "d1000000-0000-4000-8000-000000000001")], "warning");
  const before = board({ extra: zone });
  const afterVia = board({ extra: zone, viaAt: [140, 95] });
  assert.match(placer(before, afterVia, { refilled: true }).placer.place(dm, "new")!, /names zone \[GND\] on B\.Cu, which the change touched/);
  assert.equal(placer(before, afterVia, { refilled: true }).change.refilled.length, 1);
  // Without a refill the zone is untouched, but the moved via is on GND: the zone's finding is still not noise.
  assert.equal(placer(before, afterVia).placer.place(dm, "new"), "it is on GND, whose copper changed");
});

test("a silk_overlap at the change is the change's, never paired away as resampled; one elsewhere still is", () => {
  const text = placer(board(), withText());
  const silk = (x: number, y: number, a: string, uuidA: string, b = "Segment of R2 on F.Silkscreen", uuidB = `${U.r2}-a`) => f("silk_overlap", "Silkscreen clearance", [item(a, x, y, uuidA), item(b, x + 0.1, y, uuidB)], "warning");
  // Before: one overlap far off. After: another sample of it farther off, and one at the new text, nearer the gone one.
  const far1 = silk(150, 106, "Segment of DM1", U.dm1, "Segment of DM2", U.dm2);
  const far2 = silk(160, 150, "Segment of DM2", U.dm2, "Segment of DM1", U.dm1);
  const atText = silk(115, 106, "Text 'REV A' on F.Silkscreen", TEXT_UUID);
  const placed = diffFindings([far1], [atText, far2], (x, side) => text.placer.place(x, side));
  assert.deepEqual(placed.added, [atText], "the new text's overlap stays new");
  assert.deepEqual(placed.gone, []);
  assert.deepEqual([placed.resampledAdded, placed.resampledGone], [[far2], [far1]]);
  assert.match(placed.why.get(atText)!, /REV A/);
  // Unplaced (no board to read), the nearest pair goes first: the text's overlap was paired away, the far sample left as new.
  const blind = diffFindings([far1], [atText, far2]);
  assert.deepEqual([blind.added, blind.resampled.silk_overlap, blind.why.size], [[far2], 1, 0]);
  // Findings both runs hold by rule and net, measured otherwise: at the change on a net the change touched (R2 moved).
  const fp = placer(board(), board({ r2x: 121 }));
  const len = (net: string, uuid: string, actual: string) => f("length_out_of_range", `Track length out of range (rule 'len' max length 20.0000 mm; actual ${actual} mm)`, [item(`Track [${net}] on F.Cu`, 150, 100, uuid)]);
  const r = diffFindings([len("LED", U.led, "20.5"), len("DM2", U.dm2, "21")], [len("LED", U.led, "20.9"), len("DM2", U.dm2, "21.2")], (x, side) => fp.placer.place(x, side));
  assert.equal(r.same, 2);
  assert.deepEqual(r.remeasured.map((m) => [m.after.message.slice(-15), m.why]), [["actual 20.9 mm)", "it is on LED, whose copper changed"], ["actual 21.2 mm)", null]]);
});

// ---------------------------------------------------------------------------
// The whole answer, through check_local and the fake kicad-cli.
// ---------------------------------------------------------------------------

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

const violation = (v: Finding) => ({ type: v.type, description: v.message, severity: v.severity, items: v.where.map((w) => ({ description: w.text, pos: { x: w.x, y: w.y }, ...(w.uuid ? { uuid: w.uuid } : {}) })) });
const report = (...v: Finding[]) => ({ violations: v.map(violation), unconnected_items: [], schematic_parity: [] });

/** blinky2's project with the board above and no schematic (so no parity), in a new home. */
async function project(text = board()): Promise<{ home: string; root: string; pcb: string }> {
  const home = tmpDir();
  const root = await copyFixture("blinky2", home);
  await fsp.rm(path.join(root, "blinky.kicad_sch"));
  const pcb = path.join(root, "blinky.kicad_pcb");
  await fsp.writeFile(pcb, text);
  return { home, root, pcb };
}

const keptFiles = async (root: string) => (await fsp.readdir(path.join(root, ".heypcb", "checks"))).sort();

test("check_local compare after add_text_local: the finding at the new text is the change's, a length finding on an untouched net is elsewhere, and the verdict says both", skip, async () => {
  const { home, root } = await project();
  const keep = lengthOf("DM2", U.dm2, "21.0000");
  await fake!.set({ drc: [report(keep, f("clearance", "Clearance violation (actual 0.1000 mm)", [item("Track [DM1] on F.Cu", 160, 100, U.dm1)]))] });
  const first = await call(home, "check_local", { path: root, kind: "drc" });
  assert.equal(first.isError, false, JSON.stringify(first.body));
  const kept = await keptFiles(root);
  assert.ok(kept.some((n) => /^board-[0-9a-f]{24}\.json$/.test(n)), `the board's rows are kept beside its report: ${kept.join(", ")}`);
  const added = await call(home, "add_text_local", { path: root, text: "REV A", sizeMm: 1, x: 115, y: 106, placement: "exact" });
  assert.equal(added.body.written, true, JSON.stringify(added.body));
  const uuid = added.body.uuid as string;
  const atText = f("silk_overlap", "Silkscreen clearance", [item("Text 'REV A' on F.Silkscreen", 115, 106, uuid), item("Segment of R2 on F.Silkscreen", 117, 106.4, `${U.r2}-a`)], "warning");
  await fake!.set({ drc: [report(keep, atText, lengthOf("DM1", U.dm1, "20.0021"))] });
  const second = await call(home, "check_local", { path: root, kind: "drc", compare: true });
  assert.equal(second.isError, false, JSON.stringify(second.body));
  const c = second.body.compare;
  assert.equal(c.verdict, "The change added 1 finding at the changed items and removed 0; 2 findings elsewhere differ between the two runs, all on items the change did not touch.");
  assert.deepEqual(c.atChange.counts, { new: 1, gone: 0 });
  assert.equal(c.atChange.new[0].type, "silk_overlap");
  assert.match(c.atChange.new[0].why, /names text "REV A" on F\.SilkS, which the change touched/);
  assert.equal(c.atChange.new[0].where[0].uuid, undefined, "the answer leaves the item ids out");
  assert.deepEqual(c.elsewhere.counts, { new: 1, gone: 1 });
  assert.deepEqual(c.elsewhere.byRule, { clearance: { new: 0, gone: 1 }, length_out_of_range: { new: 1, gone: 0 } });
  assert.match(c.elsewhere.note, /^KiCad's DRC gives some rules differently from run to run on the same board: here clearance \(0 new, 1 gone\), length_out_of_range \(1 new, 0 gone\)\./);
  assert.match(c.elsewhere.note, /samples afresh each run/);
  assert.match(c.elsewhere.note, /cannot come from the change/);
  assert.deepEqual([c.change.added, c.change.changed, c.change.removed, c.change.items[0].what], [1, 0, 0, 'text "REV A" on F.SilkS']);
  assert.deepEqual(c.change.nets, []);
  // The fields from before are all still there, with the same meaning.
  assert.deepEqual([c.counts.new, c.counts.gone, c.counts.same], [2, 1, 1]);
  assert.deepEqual(c.against.changedFiles, ["blinky.kicad_pcb"]);
  assert.equal(typeof c.placeMs, "number");
  assert.equal(JSON.stringify(second.body).includes('"uuid":"b1000000'), false, "no item id in the answer's findings");
  await fake!.set({});
});

test("check_local compare after a footprint moved: a finding far off on its pad's net is the change's; after a via moved, its old and new findings both are", skip, async () => {
  const { home, root, pcb } = await project();
  const far = f("track_dangling", "Track has unconnected end", [item("Track [GND] on B.Cu, length 20.0000 mm", 170, 108, U.gnd)], "warning");
  await fake!.set({ drc: [report(), report(far)] });
  await call(home, "check_local", { path: root, kind: "drc" });
  await fsp.writeFile(pcb, board({ r2x: 121 }));
  const fp = (await call(home, "check_local", { path: root, kind: "drc", compare: true })).body.compare;
  assert.equal(fp.verdict, "The change added 1 finding at the changed items and removed 0; no finding elsewhere differs between the two runs.");
  assert.equal(fp.atChange.new[0].why, "it is on GND, whose copper changed");
  assert.deepEqual(fp.change.items.map((i: Body) => [i.how, i.what]), [["changed", "footprint R2"]]);
  assert.deepEqual(fp.change.nets, ["GND", "LED"]);

  // A project of its own: the same board bytes in the same folder would answer from the report kept above.
  const p2 = await project();
  const old = f("clearance", "Clearance violation (actual 0.1000 mm)", [item("Via [GND] on F.Cu - B.Cu", 125, 95, U.via), item("Track [VIN] on B.Cu", 124, 97.5, U.vin)]);
  const now = f("clearance", "Clearance violation (actual 0.1500 mm)", [item("Via [GND] on F.Cu - B.Cu", 140, 95, U.via)]);
  const noise = lengthOf("DM1", U.dm1, "20.0021");
  await fake!.set({ drc: [report(old, noise), report(now)] });
  await call(p2.home, "check_local", { path: p2.root, kind: "drc" });
  await fsp.writeFile(p2.pcb, board({ viaAt: [140, 95] }));
  const via = (await call(p2.home, "check_local", { path: p2.root, kind: "drc", compare: true })).body.compare;
  assert.equal(via.verdict, "The change added 1 finding at the changed items and removed 1; 1 finding elsewhere differs between the two runs, all on items the change did not touch.");
  assert.match(via.atChange.gone[0].why, /names via \[GND\], which the change touched/);
  assert.match(via.atChange.new[0].why, /names via \[GND\], which the change touched/);
  assert.deepEqual(via.elsewhere.byRule, { length_out_of_range: { new: 0, gone: 1 } });
  assert.deepEqual(via.change.items[0], { how: "changed", what: "via [GND]", box: { x1: 139.7, y1: 94.7, x2: 140.3, y2: 95.3 }, was: { x1: 124.7, y1: 94.7, x2: 125.3, y2: 95.3 } });
  await fake!.set({});
});

test("check_local compare after a net of a skew rule was lengthened: KiCad's finding on the rule's other net is the change's; one of a rule over untouched nets is elsewhere", skip, async () => {
  const { home, root, pcb } = await project();
  // The rule over VIN and LED gives another skew from run to run; the edit lengthens DM1, and KiCad's new finding names DM2's track only.
  const power = (skew: string) => skewOf("VIN", U.vin, [124, 97.5], skew, "6.0000", "LED", "4.0000", "skew_power");
  await fake!.set({ drc: [report(power("-2.0000")), report(skewOf("DM2", U.dm2, [150, 104], "-8.0000", "28.0000", "DM1", "20.0000"), power("-2.0100"))] });
  await call(home, "check_local", { path: root, kind: "drc" });
  await fsp.writeFile(pcb, board({ extra: DM1_LONGER }));
  const c = (await call(home, "check_local", { path: root, kind: "drc", compare: true })).body.compare;
  assert.equal(c.verdict, "The change added 1 finding at the changed items and removed 0; 2 findings elsewhere differ between the two runs, all on items the change did not touch.");
  assert.deepEqual([c.atChange.new[0].type, c.atChange.new[0].why], ["skew_out_of_range", "it is measured against DM1, the longest net of its skew rule, whose copper changed"]);
  assert.deepEqual(c.elsewhere.byRule, { skew_out_of_range: { new: 1, gone: 1 } });
  assert.match(c.elsewhere.note, /, none on a net whose copper changed \(and no skew finding of a rule that measures such a net\), /);
  assert.equal(/samples afresh/.test(c.elsewhere.note), false, `skew is not put down to KiCad's sampling: ${c.elsewhere.note}`);
  await fake!.set({});
});

test("check_local compare on a board whose items did not change: the two runs differ only by KiCad's run-to-run variation; a rules file changed moves findings anywhere", skip, async () => {
  const { home, root, pcb } = await project();
  await fake!.set({ drc: [report(lengthOf("DM1", U.dm1, "20.0021")), report(lengthOf("DM2", U.dm2, "20.0019"))] });
  await call(home, "check_local", { path: root, kind: "drc" });
  await fsp.appendFile(pcb, "\n");
  const same = (await call(home, "check_local", { path: root, kind: "drc", compare: true })).body.compare;
  assert.equal(same.verdict, "No item on the board changed, so the two runs differ only by KiCad's run-to-run variation: 2 findings, on items nothing touched.");
  assert.deepEqual([same.atChange.counts.new, same.atChange.counts.gone, same.elsewhere.counts.new, same.elsewhere.counts.gone], [0, 0, 1, 1]);
  assert.match(same.elsewhere.note, /^No item on the board changed/);
  assert.deepEqual([same.change.added, same.change.removed, same.change.items], [0, 0, []]);

  await fake!.set({ drc: [report(lengthOf("DM1", U.dm1, "20.0021"))] });
  await fsp.writeFile(path.join(root, "blinky.kicad_dru"), '(version 1)\n(rule "len" (condition "A.NetName == \'DM1\'") (constraint length (max 20mm)))\n');
  const rules = (await call(home, "check_local", { path: root, kind: "drc", compare: true })).body.compare;
  assert.deepEqual(rules.against.changedFiles, ["blinky.kicad_dru"]);
  assert.equal(rules.verdict, "The change can move findings anywhere on the board (blinky.kicad_dru changed besides the board), so all 1 new and 1 gone findings are counted as the change's: none is set aside as run-to-run variation.");
  assert.deepEqual([rules.atChange.counts.new, rules.atChange.counts.gone, rules.elsewhere.counts.new], [1, 1, 0]);
  assert.deepEqual(rules.change.anywhere, ["blinky.kicad_dru changed besides the board"]);
  await fake!.set({});
});

test("with the change anywhere (a rules file written), a silk_overlap KiCad sampled otherwise is still resampled: the old fields are as they are without the board's items", skip, async () => {
  const { home, root } = await project();
  // The same overlap of R1's and R2's silkscreen, sampled 0.5 mm along; DM1's length finding gone and DM2's new.
  const silk = (x: number) => f("silk_overlap", "Silkscreen clearance", [item("Segment of R1 on F.Silkscreen", x, 99, `${U.r1}-d`), item("Segment of R2 on F.Silkscreen", x + 0.2, 99, `${U.r2}-d`)], "warning");
  await fake!.set({ drc: [report(silk(115), lengthOf("DM1", U.dm1, "20.0021")), report(silk(115.5), lengthOf("DM2", U.dm2, "20.0019"))] });
  await call(home, "check_local", { path: root, kind: "drc" });
  await fsp.writeFile(path.join(root, "blinky.kicad_dru"), "(version 1)\n");
  const c = (await call(home, "check_local", { path: root, kind: "drc", compare: true })).body.compare;
  assert.deepEqual(c.change.anywhere, ["blinky.kicad_dru changed besides the board"]);
  // As compare answers with no board items to place the findings by (main, c4f9e3ebb6).
  assert.deepEqual([c.counts.new, c.counts.gone, c.counts.resampled, c.resampled], [1, 1, 1, { silk_overlap: 1 }]);
  assert.deepEqual([c.new.map((x: Body) => x.message), c.gone.map((x: Body) => x.message)], [[lengthOf("DM2", U.dm2, "20.0019").message], [lengthOf("DM1", U.dm1, "20.0021").message]]);
  assert.equal(c.verdict, "The change can move findings anywhere on the board (blinky.kicad_dru changed besides the board), so all 1 new and 1 gone findings are counted as the change's: none is set aside as run-to-run variation.");
  assert.deepEqual(c.atChange.counts, { new: 1, gone: 1, resampled: 1 });
  assert.equal(c.atChange.new[0].why, "the change can move findings anywhere: blinky.kicad_dru changed besides the board");
  assert.deepEqual([c.elsewhere.counts, c.elsewhere.byRule, c.elsewhere.note], [{ new: 0, gone: 0 }, {}, undefined]);
  await fake!.set({});
});

test("the verdict names a finding both runs hold at the changed items, measured to another value: a length the change took further out of range", skip, async () => {
  const { home, root, pcb } = await project();
  const len = (actual: string) => f("length_out_of_range", `Track length out of range (rule 'len' max length 20.0000 mm; actual ${actual} mm)`, [item("Track [LED] on F.Cu, length 4.1750 mm", 112, 100, U.led)]);
  await fake!.set({ drc: [report(len("20.5000")), report(len("25.0000"))] });
  await call(home, "check_local", { path: root, kind: "drc" });
  // R2 moved 1 mm: its pads' nets, LED and GND, changed.
  await fsp.writeFile(pcb, board({ r2x: 121 }));
  const c = (await call(home, "check_local", { path: root, kind: "drc", compare: true })).body.compare;
  assert.equal(c.verdict, "The change added 0 findings at the changed items and removed 0; 1 finding at the changed items was measured to another value (length_out_of_range on LED, from 20.5 to 25 mm); no finding elsewhere differs between the two runs.");
  assert.deepEqual(c.atChange.counts, { new: 0, gone: 0, remeasured: 1 });
  assert.equal(c.atChange.remeasured[0].why, "it is on LED, whose copper changed");
  assert.deepEqual([c.counts.new, c.counts.gone, c.counts.same], [0, 0, 1]);
  // With the change anywhere, the same finding measured again is named in a sentence of its own.
  await fake!.set({ drc: [report(len("26.0000"))] });
  await fsp.writeFile(path.join(root, "blinky.kicad_dru"), "(version 1)\n");
  const any = (await call(home, "check_local", { path: root, kind: "drc", compare: true })).body.compare;
  assert.equal(any.verdict, "The change can move findings anywhere on the board (blinky.kicad_dru changed besides the board), so all 0 new and 0 gone findings are counted as the change's: none is set aside as run-to-run variation. 1 finding both runs hold was measured to another value (length_out_of_range on LED, from 25 to 26 mm).");
  assert.equal(any.atChange.remeasured[0].why, "the change can move findings anywhere: blinky.kicad_dru changed besides the board");
  await fake!.set({});
});

test("a before report kept with no rows beside it: the board's backup is read instead, and with no backup the answer says why", skip, async () => {
  const { home, root } = await project();
  const noise = lengthOf("DM1", U.dm1, "20.0021");
  await fake!.set({ drc: [report(), report(noise)] });
  await call(home, "check_local", { path: root, kind: "drc" });
  const checks = path.join(root, ".heypcb", "checks");
  // As an earlier version kept it: the report alone.
  for (const n of await fsp.readdir(checks)) if (n.startsWith("board-")) await fsp.rm(path.join(checks, n));
  const added = await call(home, "add_text_local", { path: root, text: "REV A", sizeMm: 1, x: 115, y: 106, placement: "exact" });
  assert.equal(added.body.written, true);
  const c = (await call(home, "check_local", { path: root, kind: "drc", compare: true })).body.compare;
  assert.equal(c.verdict, "The change added 0 findings at the changed items and removed 0; 1 finding elsewhere differs between the two runs, all on items the change did not touch.");
  assert.equal(c.change.before, "read from the board's .heypcb-*.kicad_pcb.bak backup");

  const other = await project();
  await fake!.set({ drc: [report(), report(noise)] });
  await call(other.home, "check_local", { path: other.root, kind: "drc" });
  for (const n of await fsp.readdir(path.join(other.root, ".heypcb", "checks"))) if (n.startsWith("board-")) await fsp.rm(path.join(other.root, ".heypcb", "checks", n));
  await fsp.writeFile(other.pcb, withText());
  const blind = (await call(other.home, "check_local", { path: other.root, kind: "drc", compare: true })).body.compare;
  assert.equal(blind.atChange, null);
  assert.match(blind.atChangeWhy, /^the board as it was for drc-[0-9a-f]{24} is not kept here/);
  assert.match(blind.verdict, /^1 finding new and 0 gone since the report before; the board as it was for drc-/);
  assert.deepEqual([blind.counts.new, blind.new[0].type], [1, "length_out_of_range"], "the comparison itself still answers");
  await fake!.set({});
});

test("the rows of boards no report names any more are removed after ten minutes; a cached report gets its rows made", skip, async () => {
  const { home, root, pcb } = await project();
  await fake!.set({ drc: [report()] });
  await call(home, "check_local", { path: root, kind: "drc" });
  const checks = path.join(root, ".heypcb", "checks");
  const stale = path.join(checks, `board-${"0".repeat(24)}.json`);
  const fresh = path.join(checks, `board-${"1".repeat(24)}.json`);
  await fsp.writeFile(stale, "{}");
  await fsp.writeFile(fresh, "{}");
  const hourAgo = new Date(Date.now() - 3_600_000);
  await fsp.utimes(stale, hourAgo, hourAgo);
  await fsp.appendFile(pcb, "\n");
  await call(home, "check_local", { path: root, kind: "drc" });
  const names = await keptFiles(root);
  assert.equal(names.includes(path.basename(stale)), false, "an old board's rows, named by no report, are gone");
  assert.equal(names.includes(path.basename(fresh)), true, "rows written in the last ten minutes are left alone");
  assert.equal(names.filter((n) => /^board-[0-9a-f]{24}\.json$/.test(n) && n !== path.basename(fresh)).length, 2, "both boards checked keep their rows");
  // A report answered from its kept copy whose rows went missing: they are made again from the same bytes.
  for (const n of names) if (n.startsWith("board-")) await fsp.rm(path.join(checks, n));
  const again = await call(home, "check_local", { path: root, kind: "drc" });
  assert.equal(again.body.cached, true);
  assert.equal((await keptFiles(root)).filter((n) => n.startsWith("board-")).length, 1);
  await fake!.set({});
});
