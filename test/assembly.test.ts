/**
 * The order files' parts lists (src/assembly.ts) without KiCad: CSV read
 * and written, references in natural order, KiCad 10's pos CSV with its
 * unescaped quotes, angles in [0, 360), the board's footprints and flags,
 * the schematic's symbols through a sheet used twice, the BOM's columns from
 * the design's own field names, and BOM.csv and CPL.csv finished from
 * kicad-cli's files with what each left out. kicad-cli-board.test.ts makes
 * both with the real kicad-cli.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import path from "node:path";
import { boardParts, bomArgs, bomPlan, bottomView, byRef, csvLine, finishBom, finishCpl, footprintName, posArgs, readCsv, readPos, sheetParts, turn, type SheetPart, type SheetParts } from "../src/assembly.ts";
import { scanTop } from "../src/board-scan.ts";
import { tmpDir } from "./helpers.ts";

const board = (text: string) => boardParts({ text, scan: scanTop(text) });
const fp = (ref: string, opts: { lib?: string; attr?: string; extra?: string; pads?: string } = {}) =>
  `(footprint "${opts.lib ?? "lib:R_0603"}" (layer "F.Cu") (at 0 0) (property "Reference" "${ref}") ${opts.attr ? `(attr ${opts.attr})` : ""} ${opts.extra ?? ""} ${opts.pads ?? '(pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu" "F.Paste" "F.Mask"))'})`;
// A part of one unit unless `listed` says otherwise: kicad-cli lists it when it is in the BOM and not Do Not Populate.
const part = (ref: string, fields: Record<string, string> = {}, flags: Partial<SheetPart> = {}): SheetPart => ({
  ref,
  value: "",
  inBom: true,
  dnp: false,
  onBoard: true,
  fields: new Map(Object.entries(fields)),
  ...flags,
  listed: flags.listed ?? ((flags.inBom ?? true) && !(flags.dnp ?? false)),
});
const sheetOf = (...parts: SheetPart[]): SheetParts => ({ parts: new Map(parts.map((p) => [p.ref, p])), files: 1, instances: 1 });

test("CSV cells are read with their quotes, doubled quotes, line endings and blank lines, and written quoted only when they must be", () => {
  assert.deepEqual(readCsv('﻿"a","b, c"\r\n\r\n"say ""hi""",x\n"two\nlines",\n'), [["a", "b, c"], ['say "hi"', "x"], ["two\nlines", ""]]);
  assert.deepEqual(readCsv("a,b"), [["a", "b"]]);
  assert.throws(() => readCsv('"open'), /never closed/);
  assert.equal(csvLine(["10k", "R1,R2", 'a "b"', "two\nlines", ""]), '10k,"R1,R2","a ""b""","two\nlines",\n');
});

test("references sort in natural order, a footprint loses its library", () => {
  assert.deepEqual(["R10", "R2", "r1", "C10", "C9", "U2-J10", "U2-J9", "LED1", "R1A", "R"].sort(byRef), ["C9", "C10", "LED1", "R", "r1", "R1A", "R2", "R10", "U2-J9", "U2-J10"]);
  assert.equal(footprintName("Capacitors SMD:CAPC3216X180N"), "CAPC3216X180N");
  assert.equal(footprintName("R_0603"), "R_0603");
});

test("KiCad 10's pos CSV is read from each record's ends: a value's commas, quotes (written unescaped) and line breaks stay in it", () => {
  const rows = readPos('Ref,Val,Package,PosX,PosY,Rot,Side\n"C3","4.7u, 10V "X5R"","C_0603",120.000000,-105.000000,-90.000000,top\n"J1","two\nlines","PinHeader_1x02",140.5,-105,0,bottom\nR1,1k,R_0603,1,2,3,top\n');
  assert.deepEqual(rows, [
    { ref: "C3", val: '4.7u, 10V "X5R"', pkg: "C_0603", x: "120.000000", y: "-105.000000", rot: "-90.000000", side: "top" },
    { ref: "J1", val: "two\nlines", pkg: "PinHeader_1x02", x: "140.5", y: "-105", rot: "0", side: "bottom" },
    { ref: "R1", val: "1k", pkg: "R_0603", x: "1", y: "2", rot: "3", side: "top" },
  ]);
  assert.deepEqual(readPos("Ref,Val,Package,PosX,PosY,Rot,Side"), [], "a board with nothing placed");
  assert.throws(() => readPos("Ref,Value\n"), /its header is/);
  assert.throws(() => readPos('Ref,Val,Package,PosX,PosY,Rot,Side\n"R1","1k","R_0603",1,2\n'), /does not end in X, Y, rotation and side/);
  assert.equal(turn("-90.000000"), "270.000000");
  assert.equal(turn("-0.000000"), "0.000000");
  assert.equal(turn("180"), "180");
  assert.equal(turn("-0.00001"), "359.99999");
  assert.equal(turn("-360.000000"), "0.000000");
  assert.equal(turn("450.5"), "90.5");
  // A part on the bottom, seen from the bottom as JLCPCB reads it: (180 - KiCad's angle) mod 360, HeyPCB's own export's turn.
  assert.deepEqual(["30.000000", "0.000000", "-0.000000", "180.000000", "-180.000000", "-90.000000", "90.000000", "-45.5", "135"].map(bottomView), ["150.000000", "180.000000", "180.000000", "0.000000", "0.000000", "270.000000", "90.000000", "225.5", "45"]);
});

test("a board's footprints: Do Not Populate, excluded from the BOM or position files, board-only, fiducials, copper pads, the plot origin", () => {
  const b = board(`(kicad_pcb (version 20260206)
    (setup (pcbplotparams (layerselection 0x1) (useauxorigin yes)))
    ${fp("R1", { attr: "smd dnp" })}
    ${fp("R10", { extra: '(property "Value" "dnp")' })}
    (footprint "lib:J" (layer "B.Cu") (fp_text reference "J8") (dnp yes) (pad "1" thru_hole circle (drill 1) (layers "*.Cu" "*.Mask")))
    ${fp("LOGO1", { attr: "board_only exclude_from_pos_files exclude_from_bom", pads: "" })}
    ${fp("H1", { pads: '(pad "" np_thru_hole circle (drill 3.2) (layers "*.Cu" "*.Mask"))' })}
    ${fp("J2", { pads: '(pad "1" connect rect (layers "F.Cu" "F.Mask")) (pad "2" smd rect (layers "F.Paste"))' })}
    ${fp("FID1")}
    ${fp("M1", { lib: "lib:Fiducial_1mm" })}
    ${fp("X1", { pads: '(pad "" smd circle (property pad_prop_fiducial_glob) (layers "F.Cu" "F.Mask"))' })}
    (gr_text "(attr dnp)" (at 0 0) (layer "F.SilkS")))`);
  const by = (ref: string) => b.byRef.get(ref)!;
  assert.equal(b.auxOrigin, true);
  assert.deepEqual(b.parts.filter((p) => p.dnp).map((p) => p.ref), ["R1", "J8"], "R10's value is no flag; a text is no footprint");
  assert.deepEqual([by("LOGO1").boardOnly, by("LOGO1").noPos, by("LOGO1").excluded, by("LOGO1").copperPads], [true, true, true, 0]);
  assert.deepEqual(["R1", "J8", "H1", "J2"].map((r) => by(r).copperPads), [1, 1, 0, 0], "no bare hole, no edge finger, no paste-only pad");
  assert.deepEqual(b.parts.filter((p) => p.fiducial).map((p) => p.ref), ["FID1", "M1", "X1"]);
  assert.equal(board(`(kicad_pcb (setup (pcbplotparams (useauxorigin no))) ${fp("R1")})`).auxOrigin, false);
  assert.throws(() => board(`(kicad_pcb ${fp("R1", { attr: "smd dnp" })} ${fp("R1")})`), /Conflicting DNP flags for R1/);
  assert.throws(() => board(`(kicad_pcb (footprint "x" (attr dnp)))`), /lacks a reference/);
});

test("the schematic's symbols through its hierarchy: each use of a sheet its own references, private fields read, power symbols and units folded", async () => {
  const root = tmpDir();
  const sym = (lib: string, refs: Array<[string, string]>, props: string, flags = "(in_bom yes) (on_board yes) (dnp no)") =>
    `(symbol (lib_id "${lib}") (unit 1) ${flags} (property "Reference" "${refs[0][1]}") ${props} (instances (project "p" ${refs.map(([p, r]) => `(path "${p}" (reference "${r}") (unit 1))`).join(" ")})))`;
  const sheet = (uuid: string, file: string) => `(sheet (uuid "${uuid}") (property "Sheetname" "S") (property "Sheetfile" "${file}"))`;
  await fsp.writeFile(
    path.join(root, "p.kicad_sch"),
    `(kicad_sch (version 20231120) (uuid "r") (lib_symbols (symbol "lib:R" (property "Reference" "R") (property "MPN" "LIB-ONLY")))
      ${sym("lib:R", [["/r", "R1"]], '(property "Value" "10k") (property "MPN" "RC0603") (property private "LCSC" "C25804") (property "Blank" " ")')}
      ${sym("lib:U", [["/r", "U1"]], '(property "MPN" "LM358")')}
      ${sym("lib:U", [["/r", "U1"]], '(property "Manufacturer" "TI")', "(in_bom yes) (on_board yes) (dnp yes)")}
      ${sym("power:GND", [["/r", "#PWR01"]], "")}
      ${sheet("s1", "sub/a.kicad_sch")} ${sheet("s2", "sub/a.kicad_sch")})`
  );
  await fsp.mkdir(path.join(root, "sub"));
  await fsp.writeFile(path.join(root, "sub", "a.kicad_sch"), `(kicad_sch (version 20231120) (uuid "a") ${sym("lib:C", [["/r/s1", "C1"], ["/r/s2", "C2"], ["/other/s9", "C77"]], '(property "Value" "100n")', "(in_bom no) (on_board yes) (dnp no)")})`);
  const s = await sheetParts(root, "p");
  assert.deepEqual([...s.parts.keys()].sort(byRef), ["C1", "C2", "R1", "U1"], "a sheet used twice, a stale path of another project not read");
  assert.equal(s.instances, 3);
  assert.deepEqual(Object.fromEntries(s.parts.get("R1")!.fields), { MPN: "RC0603", LCSC: "C25804" }, "the placed symbol's fields, never the library's; a blank one is none");
  assert.equal(s.parts.get("R1")!.value, "10k");
  assert.deepEqual([s.parts.get("U1")!.dnp, Object.fromEntries(s.parts.get("U1")!.fields)], [true, { MPN: "LM358", Manufacturer: "TI" }], "one part of two units");
  assert.equal(s.parts.get("U1")!.listed, true, "its first unit, neither Do Not Populate nor out of the BOM, is what kicad-cli lists");
  assert.deepEqual([s.parts.get("C2")!.inBom, s.parts.get("C2")!.listed, s.parts.get("R1")!.listed], [false, false, true]);
});

test("the BOM's columns come from the design's own field names, case aside; part numbers group, a name kicad-cli cannot pass is passed over", () => {
  const sheet = sheetOf(
    part("R1", { manufacturer: "Yageo", "Manufacturer Part Number": "RC0603", LCSC_Part: "C1", "Digi-Key_PN": "311-1", "Mouser PN": "603-1", Description: "R" }),
    part("R2", { Mfr: "Yageo", MPN: "RC0603", "JLCPCB Part #": "C1", "Part Number": "INT-7", "a,b": "x" }),
    part("R3", { Comment: "an Altium field", "Supplier 1": "Mouser", " MPN": "spaced" }),
    part("R4", { Voltage: "50V", "Mouser Part Number": "603-2" }, { dnp: true })
  );
  const plan = bomPlan(sheet);
  assert.deepEqual(
    plan.columns.map((c) => [c.label, c.fields, c.partNumber]),
    [
      ["Manufacturer", ["manufacturer", "Mfr"], false],
      ["MPN", ["MPN", "Manufacturer Part Number", "Part Number"], true],
      ["LCSC Part #", ["LCSC_Part", "JLCPCB Part #"], true],
      ["Digi-Key_PN", ["Digi-Key_PN"], true],
      ["Mouser PN", ["Mouser PN"], true],
      ["Description", ["Description"], false],
    ],
    "R4 is Do Not Populate: its Mouser Part Number makes no column"
  );
  assert.deepEqual(plan.fields.slice(0, 4), ["Value", "Reference", "Footprint", "${QUANTITY}"]);
  assert.deepEqual(plan.labels.slice(0, 4), ["Comment", "Designator", "Footprint", "Quantity"]);
  assert.deepEqual(plan.groupBy, ["Value", "Footprint", "MPN", "Manufacturer Part Number", "Part Number", "LCSC_Part", "JLCPCB Part #", "Digi-Key_PN", "Mouser PN"]);
  const args = bomArgs(plan, "/out.csv", "/p.kicad_sch");
  assert.equal(args[args.indexOf("--ref-range-delimiter") + 1], "");
  assert.ok(args.includes("--exclude-dnp") && !args.includes("--sort-asc"));
  assert.deepEqual(bomPlan(sheetOf(part("R1"))).labels, ["Comment", "Designator", "Footprint", "Quantity"], "a design with no part fields: Value and Footprint alone");
  assert.deepEqual(posArgs("/o.csv", "/b.kicad_pcb", true).slice(3), ["--format", "csv", "--units", "mm", "--side", "both", "--exclude-dnp", "--use-drill-file-origin", "-o", "/o.csv", "/b.kicad_pcb"]);
});

test("BOM.csv from kicad-cli's grouped rows: the board's own leave-outs taken out of their rows, each column one field, one row per part", () => {
  const sheet = sheetOf(
    part("C1"),
    part("C2"),
    part("C10"),
    part("R1", { MPN: "RC0603", Mounted: "No" }),
    part("R2", { "Manufacturer Part Number": "RC0603", Manufacturer: "Yageo" }),
    part("R3", {}, { value: "DNP" }),
    part("R4", {}, { dnp: true }),
    part("H1", {}, { inBom: false }),
    part("FID1"),
    part("SCREW1")
  );
  const plan = bomPlan(sheet);
  assert.deepEqual(plan.labels, ["Comment", "Designator", "Footprint", "Quantity", "Manufacturer", "MPN", "Manufacturer Part Number"]);
  const q = (cells: string[]) => cells.map((c) => `"${c.replace(/"/g, '""')}"`).join(",");
  const raw =
    [
      q(plan.labels),
      q(["100n", "C1,C2,C10", "Lib:C_0603", "3", "", "", ""]),
      q(["10k", "R1", "Lib:R_0603", "1", "", "RC0603", ""]),
      q(["10k", "R2", "Other:R_0603", "1", " Yageo ", "", "RC0603"]),
      q(["DNP", "R3", "Lib:R_0603", "1", "", "", ""]),
      q(["Fiducial", "FID1", "Lib:Fiducial", "1", "", "", ""]),
      q(["M3", "SCREW1", "Lib:Screw", "1", "", "", ""]),
    ].join("\n") + "\n";
  const b = board(`(kicad_pcb ${fp("C2", { attr: "smd dnp" })} ${fp("C10", { attr: "smd exclude_from_bom" })} ${fp("FID1")} ${fp("C1")} ${fp("SCREW1", { pads: "" })})`);
  const done = finishBom(raw, plan, sheet, b);
  assert.equal(done.csv, 'Comment,Designator,Footprint,Quantity,Manufacturer,MPN\n100n,C1,C_0603,1,,\n10k,"R1,R2",R_0603,2,Yageo,RC0603\nDNP,R3,R_0603,1,,\n', "R1 and R2 are one part under two spellings of its MPN");
  assert.deepEqual([...done.refs].sort(byRef), ["C1", "R1", "R2", "R3"]);
  assert.deepEqual(done.facts.leftOut, [
    { reason: "dnpSchematic", why: "marked Do Not Populate in the schematic", count: 1, refs: ["R4"] },
    { reason: "excludedSchematic", why: "excluded from the BOM in the schematic", count: 1, refs: ["H1"] },
    { reason: "dnpBoard", why: "marked Do Not Populate on the board", count: 1, refs: ["C2"] },
    { reason: "excludedBoard", why: "excluded from the BOM on the board", count: 1, refs: ["C10"] },
    { reason: "fiducial", why: "a fiducial: copper the machine looks at, never a part it places", count: 1, refs: ["FID1"] },
    { reason: "noCopperPads", why: "no copper pad to solder, so nothing an assembler places (a screw, a logo, a bare hole)", count: 1, refs: ["SCREW1"] },
  ]);
  assert.equal(done.facts.leftOutCount, 6);
  assert.deepEqual([done.facts.rows, done.facts.parts], [3, 4]);
  assert.deepEqual(done.facts.fields, { Manufacturer: ["Manufacturer"], MPN: ["MPN", "Manufacturer Part Number"] });
  assert.deepEqual(done.facts.notFittedByField, [
    { field: "Mounted", value: "No", count: 1, refs: ["R1"] },
    { field: "Value", value: "DNP", count: 1, refs: ["R3"] },
  ], "fields the design says are not fitted, which KiCad does not read: still in, and said");
  assert.throws(() => finishBom('"Refs","Value"\n', plan, sheet, b), /its header is "Refs,Value", not the columns asked for/);
  assert.throws(() => finishBom(q(plan.labels) + "\n" + q(["10k"]) + "\n", plan, sheet, b), /a row has 1 cells/);
});

test("a row the board's leave-outs shrink lists only the values its kept parts hold outside the grouping; a row they leave whole keeps kicad-cli's cells", () => {
  const sheet = sheetOf(
    part("R1", { Manufacturer: "Yageo", MPN: "RC0603", Description: "Resistor" }),
    part("R2", { Manufacturer: "Vishay", MPN: "RC0603", Description: "Only R2 has this" }),
    part("R6", { Mfr: "Yageo", MPN: "RC0603", Description: "Thick film resistor" }),
    part("C1", { Description: "Capacitor" }),
    part("C2", { Description: "Cap" }),
    part("C5", { Description: "${KIND} cap" }),
    part("C6", { Description: "Cap" })
  );
  const plan = bomPlan(sheet);
  assert.deepEqual(plan.labels, ["Comment", "Designator", "Footprint", "Quantity", "Manufacturer", "Mfr", "MPN", "Description"]);
  const q = (cells: string[]) => cells.map((c) => `"${c.replace(/"/g, '""')}"`).join(",");
  // kicad-cli's cells outside the grouping: the sorted distinct values of every symbol in the group, R2's among them.
  const raw =
    [
      q(plan.labels),
      q(["10k", "R1,R2,R6", "Lib:R_0603", "3", "Vishay,Yageo", "Yageo", "RC0603", "Only R2 has this,Resistor,Thick film resistor"]),
      q(["100n", "C1,C2", "Lib:C_0603", "2", "", "", "", "Cap,Capacitor"]),
      q(["1u", "C5,C6", "Lib:C_0603", "2", "", "", "", "Cap,X7R cap"]),
    ].join("\n") + "\n";
  const b = board(`(kicad_pcb ${fp("R1")} ${fp("R2", { attr: "smd dnp" })} ${fp("R6")} ${fp("C1")} ${fp("C2")} ${fp("C5")} ${fp("C6", { attr: "smd dnp" })})`);
  const done = finishBom(raw, plan, sheet, b);
  assert.equal(
    done.csv,
    'Comment,Designator,Footprint,Quantity,Manufacturer,MPN,Description\n100n,"C1,C2",C_0603,2,,,"Cap,Capacitor"\n1u,C5,C_0603,1,,,"Cap,X7R cap"\n10k,"R1,R6",R_0603,2,Yageo,RC0603,"Resistor,Thick film resistor"\n',
    "R2's Vishay and description leave with R2; C1 and C2's row is kicad-cli's; C5's description holds a text variable kicad-cli resolved, so its cell is kicad-cli's"
  );
  assert.deepEqual((done.facts.leftOut as Array<{ reason: string; refs: string[] }>).map((l) => [l.reason, l.refs]), [["dnpBoard", ["C6", "R2"]]]);
});

test("a part with one unit Do Not Populate, which kicad-cli lists by its other unit, is in BOM.csv and CPL.csv and in no leftOut; its fields make columns", () => {
  const sheet = sheetOf(
    part("U1", { Manufacturer: "Texas Instruments", MPN: "LM358DR" }, { dnp: true, listed: true }),
    part("U2", { "Digi-Key PN": "296-1395-1-ND" }, { dnp: true, listed: false }),
    part("U3", {}, { inBom: false, listed: true }),
    part("U4", {}, { inBom: false, listed: false })
  );
  const plan = bomPlan(sheet);
  assert.deepEqual(plan.labels, ["Comment", "Designator", "Footprint", "Quantity", "Manufacturer", "MPN"], "U1's fields make columns; U2's Digi-Key number, a part kicad-cli never lists, makes none");
  const q = (cells: string[]) => cells.map((c) => `"${c}"`).join(",");
  const raw = [q(plan.labels), q(["LM358", "U1", "Lib:SOIC-8", "1", "Texas Instruments", "LM358DR"]), q(["LM358", "U3", "Lib:SOIC-8", "1", "", ""])].join("\n") + "\n";
  const b = board(`(kicad_pcb ${fp("U1")} ${fp("U2")} ${fp("U3")} ${fp("U4")})`);
  const bom = finishBom(raw, plan, sheet, b);
  assert.equal(bom.csv, "Comment,Designator,Footprint,Quantity,Manufacturer,MPN\nLM358,U1,SOIC-8,1,Texas Instruments,LM358DR\nLM358,U3,SOIC-8,1,,\n");
  assert.deepEqual((bom.facts.leftOut as Array<{ reason: string; refs: string[] }>).map((l) => [l.reason, l.refs]), [["dnpSchematic", ["U2"]], ["excludedSchematic", ["U4"]]]);
  assert.deepEqual([bom.facts.parts, bom.facts.leftOutCount], [2, 2], "every part counted once: in BOM.csv or left out");
  const row = (ref: string) => `"${ref}","LM358","SOIC-8",1.000000,-2.000000,0.000000,top`;
  const cpl = finishCpl(["Ref,Val,Package,PosX,PosY,Rot,Side", row("U1"), row("U2"), row("U3"), row("U4")].join("\n") + "\n", b, bom, sheet);
  assert.deepEqual(cpl.csv.split("\n").slice(1, -1).map((l) => l.split(",")[0]), ["U1", "U3"]);
  assert.deepEqual((cpl.facts.leftOut as Array<{ reason: string; refs: string[] }>).map((l) => [l.reason, l.refs]), [["dnpSchematic", ["U2"]], ["excludedSchematic", ["U4"]]]);
});

test("CPL.csv places BOM.csv's parts alone, in the board house's columns, and says why every other footprint is not there", () => {
  const sheet = sheetOf(part("R1"), part("R2"), part("R3", {}, { dnp: true }), part("H1", {}, { inBom: false }), part("SCREW1"), part("J9"), part("FID1"));
  const b = board(`(kicad_pcb
    ${fp("R1")} ${fp("R2")} ${fp("R3")} ${fp("H1")} ${fp("TP1", { attr: "smd board_only" })} ${fp("SCREW1", { pads: "" })} ${fp("FID1")}
    ${fp("R5", { attr: "smd dnp" })} ${fp("LOGO1", { attr: "exclude_from_pos_files", pads: "" })})`);
  const row = (ref: string, rot = "0.000000", side = "top") => `"${ref}","v","pkg",1.000000,-2.000000,${rot},${side}`;
  const raw = ["Ref,Val,Package,PosX,PosY,Rot,Side", row("R2", "30.000000", "bottom"), row("R1", "-90.000000"), row("R3"), row("H1"), row("TP1"), row("SCREW1"), row("FID1")].join("\n") + "\n";
  const done = finishCpl(raw, b, { refs: new Set(["R1", "R2", "J9"]) }, sheet);
  assert.equal(done.csv, "Designator,Mid X,Mid Y,Layer,Rotation,Value,Footprint\nR1,1.000000,-2.000000,Top,270.000000,v,pkg\nR2,1.000000,-2.000000,Bottom,150.000000,v,pkg\n", "R1's angle KiCad's, R2's on the bottom seen from the bottom");
  assert.deepEqual(done.facts.rotation, { top: "KiCad's angle", bottom: "(180 - KiCad's angle) mod 360: the part seen from the bottom, as JLCPCB reads a bottom row", bottomRows: 1 });
  assert.deepEqual(
    (done.facts.leftOut as Array<{ reason: string; refs: string[] }>).map((l) => [l.reason, l.refs]),
    [
      ["dnpSchematic", ["R3"]],
      ["excludedSchematic", ["H1"]],
      ["dnpBoard", ["R5"]],
      ["fiducial", ["FID1"]],
      ["notInSchematic", ["TP1"]],
      ["noPositionFile", ["LOGO1"]],
      ["noCopperPads", ["SCREW1"]],
    ]
  );
  assert.deepEqual(done.facts.notPlaced, { count: 1, refs: ["J9"] }, "BOM.csv's parts no row here places");
  assert.equal(done.facts.origin, "absolute");
  // No schematic, so no BOM: the board's own flags alone.
  const alone = finishCpl(raw, b, null, null);
  assert.deepEqual(
    (alone.facts.leftOut as Array<{ reason: string; refs: string[] }>).map((l) => [l.reason, l.refs]),
    [["dnpBoard", ["R5"]], ["fiducial", ["FID1"]], ["boardOnly", ["TP1"]], ["noPositionFile", ["LOGO1"]], ["noCopperPads", ["SCREW1"]]]
  );
  assert.equal(alone.facts.rows, 4);
  assert.equal(alone.facts.notPlaced, undefined);
});
