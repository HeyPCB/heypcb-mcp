/**
 * The local board tools with the real kicad-cli (skipped without KiCad,
 * except where HEYPCB_REQUIRE_KICAD_CLI=1 makes a missing one fail): a text
 * add_text_local wrote loads in KiCad and adds no DRC finding, on the
 * KiCad 8 fixture and on the one KiCad 10 saved, and beside a text wider
 * than it is tall; a root schematic kicad-cli cannot load leaving DRC on
 * the board alone; ERC and DRC reports kept
 * and compared; a render; the order files, on blinky2 and on bomfab (part
 * fields under several names, Do Not Populate in the schematic and on the
 * board alone, a part out of the BOM, a two-unit part, a board-only test
 * point and logo, a fiducial, plated and bare holes, a part on the back;
 * a part the board alone leaves out taking its own fields out of its row;
 * a part with one unit Do Not Populate, which kicad-cli lists by the other),
 * and in the frame of a board's drill/place file origin. One kicad-cli at a
 * time: run this file with --test-concurrency=1 beside the other kicad-cli tests.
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
import { decodePng } from "../src/png.ts";
import { copyFixture, readZip, tmpDir } from "./helpers.ts";

const required = process.env.HEYPCB_REQUIRE_KICAD_CLI === "1";
const cli = await findKicadCli().catch((err) => {
  if (required) throw err;
  return null;
});
const needsKicad = { skip: cli ? false : "kicad-cli is not installed" };
// blinky10 and bomfab were saved by KiCad 10. Older CLIs can still
// exercise board edits and parity on blinky2 and read bomfab's KiCad 8 schematic.
const needsBoard10 = { skip: cli && cli.major < 10 ? `KiCad 10 board format (this is ${cli.version})` : needsKicad.skip };
const blinky = cli && cli.major < 10 ? "blinky2" : "blinky10";
const needsRender = { skip: !cli ? "kicad-cli is not installed" : cli.major < 9 ? `kicad-cli pcb render came with KiCad 9 (this is ${cli.version})` : false };

function ctx(home: string) {
  const r = loadConfig({});
  assert.ok(r.ok);
  return { config: r.config, auth: new Auth(r.config, new CredentialStore(path.join(home, ".config", "heypcb", "c.json"))), home };
}
type Body = Record<string, any>;
async function call(home: string, name: string, args: Record<string, unknown>): Promise<{ isError: boolean; body: Body; content: unknown[] }> {
  const res = await callLocalTool(ctx(home), name, args);
  return { isError: res.isError === true, body: res.structuredContent as Body, content: res.content ?? [] };
}

for (const fixture of ["blinky2", "blinky10"]) {
  test(`a text add_text_local writes into ${fixture} loads in KiCad and adds no DRC finding`, fixture === "blinky10" ? needsBoard10 : needsKicad, async () => {
    const home = tmpDir();
    const root = await copyFixture(fixture, home);
    const before = await call(home, "check_local", { path: root, kind: "drc", compare: true });
    assert.equal(before.isError, false, JSON.stringify(before.body));
    const added = await call(home, "add_text_local", { path: root, text: "REV A", sizeMm: 1, x: 115, y: 106 });
    assert.equal(added.isError, false, JSON.stringify(added.body));
    assert.equal(added.body.written, true);
    const after = await call(home, "check_local", { path: root, kind: "drc", compare: true });
    assert.equal(after.isError, false, `KiCad loads the edited board: ${JSON.stringify(after.body)}`);
    assert.equal(after.body.cached, false, "the board changed, so DRC ran again");
    assert.equal(after.body.compare.against.reportId, before.body.reportId);
    assert.deepEqual(after.body.compare.against.changedFiles, ["blinky.kicad_pcb"]);
    assert.deepEqual(after.body.compare.new, [], `no new finding: ${JSON.stringify(after.body.compare.new)}`);
    assert.equal(after.body.counts.errors, before.body.counts.errors);
    assert.equal(JSON.stringify(after.body.findings).includes("REV A"), false);
    // Placed against the board itself (kicad-cli-compare.test.ts holds a change KiCad does find findings at).
    assert.match(after.body.compare.verdict, /^The change added 0 findings at the changed items and removed 0; /, JSON.stringify(after.body.compare));
    assert.deepEqual(after.body.compare.change.items.map((i: Body) => [i.how, i.what]), [["added", 'text "REV A" on F.SilkS']]);
  });
}

test("beside a wide text (size 1 3), add_text_local moves off it, and KiCad's DRC finds no overlap", needsKicad, async () => {
  const home = tmpDir();
  const root = await copyFixture(blinky, home);
  const file = path.join(root, "blinky.kicad_pcb");
  const wide = '\t(gr_text "WWWW" (at 115 106 0) (layer "F.SilkS") (uuid "5ee0a0f0-0000-4000-8000-000000000001") (effects (font (size 1 3) (thickness 0.15))))\n';
  await fsp.writeFile(file, (await fsp.readFile(file, "utf8")).replace(/\)\s*$/, `${wide})\n`));
  const before = await call(home, "check_local", { path: root, kind: "drc", compare: true });
  assert.equal(before.isError, false, JSON.stringify(before.body));
  // (120, 106) is inside the wide text's last letters: 13.56 mm long, not the 4.82 mm its height alone gives.
  const added = await call(home, "add_text_local", { path: root, text: "AB", sizeMm: 1, x: 120, y: 106 });
  assert.equal(added.isError, false, JSON.stringify(added.body));
  assert.ok(added.body.asked.hits.includes('silk text "WWWW"'), JSON.stringify(added.body.asked));
  assert.ok(added.body.movedMm > 0, "moved off the wide text");
  const after = await call(home, "check_local", { path: root, kind: "drc", compare: true });
  assert.equal(after.isError, false, JSON.stringify(after.body));
  assert.equal(after.body.compare.against.reportId, before.body.reportId);
  assert.deepEqual(after.body.compare.new, [], `no new finding: ${JSON.stringify(after.body.compare.new)}`);
  const overlaps = after.body.findings.filter((f: { type: string; where: Array<{ text: string }> }) => f.type === "silk_overlap" && f.where.some((w) => w.text.includes("'AB'")));
  assert.deepEqual(overlaps, [], "KiCad finds the new text on nothing");
});

test("check_local keeps the ERC report and answers the same schematic from it; DRC checks parity against it", needsKicad, async () => {
  const home = tmpDir();
  const root = await copyFixture("blinky2", home);
  const erc = await call(home, "check_local", { path: root, kind: "erc" });
  assert.equal(erc.isError, false, JSON.stringify(erc.body));
  assert.equal(erc.body.cached, false);
  assert.ok(erc.body.findings.some((f: { type: string }) => f.type === "pin_not_connected"));
  const again = await call(home, "check_local", { path: root, kind: "erc" });
  assert.equal(again.body.cached, true);
  assert.equal(again.body.reportId, erc.body.reportId);
  const drc = await call(home, "check_local", { path: root, kind: "drc" });
  assert.deepEqual(drc.body.schematicParity, { ran: true });
  assert.equal(typeof drc.body.counts.parity, "number");
  assert.equal(drc.body.counts.unconnected, 1);
});

test("a root schematic kicad-cli cannot load leaves DRC on the board alone, saying why; parity asked for is refused naming schematicParity: false", needsKicad, async () => {
  const home = tmpDir();
  const root = await copyFixture(blinky, home);
  const sch = path.join(root, "blinky.kicad_sch");
  const lines = (await fsp.readFile(sch, "utf8")).split("\n");
  // A merge left half done: kicad-cli cannot parse the schematic.
  await fsp.writeFile(sch, [lines[0], "<<<<<<< HEAD", ...lines.slice(1)].join("\n"));
  const drc = await call(home, "check_local", { path: root, kind: "drc" });
  assert.equal(drc.isError, false, JSON.stringify(drc.body));
  assert.equal(drc.body.schematicParity.ran, false);
  assert.match(drc.body.schematicParity.why, /could not compare the board with blinky\.kicad_sch \(pcb drc --schematic-parity exited \d+: .+\), so the board was checked alone$/);
  assert.equal(typeof drc.body.counts.errors, "number");
  const asked = await call(home, "check_local", { path: root, kind: "drc", schematicParity: true });
  assert.equal(asked.isError, true);
  assert.match(asked.body.fix, /schematicParity: false/);
  // The ERC of that schematic is refused (drc_erc's two checks run at once, so it is asked for alone here: one kicad-cli at a time).
  const erc = await call(home, "check_local", { path: root, kind: "erc" });
  assert.equal(erc.body.code, "kicad_cli_failed", JSON.stringify(erc.body));
});

test("render_local draws the board with KiCad and leaves the project's .kicad_prl as it was", needsRender, async () => {
  const home = tmpDir();
  const root = await copyFixture("blinky2", home);
  const prl = path.join(root, "blinky.kicad_prl");
  const prlBefore = await fsp.readFile(prl);
  const r = await call(home, "render_local", { path: root, width: 600 });
  assert.equal(r.isError, false, JSON.stringify(r.body));
  const png = decodePng(await fsp.readFile(r.body.path));
  assert.ok(png && png.width > 100 && png.height > 100, "a picture KiCad drew");
  assert.ok((await fsp.readFile(prl)).equals(prlBefore));
  assert.ok(r.content.some((c) => (c as { type: string }).type === "image"));
});

test("export_local fab writes the Gerbers and drill zip, BOM.csv and CPL.csv with KiCad", needsKicad, async () => {
  const home = tmpDir();
  const root = await copyFixture("blinky2", home);
  const r = await call(home, "export_local", { path: root, kind: "fab" });
  assert.equal(r.isError, false, JSON.stringify(r.body));
  const names = [...readZip(await fsp.readFile(path.join(root, "exports", "blinky-gerbers.zip"))).keys()];
  assert.ok(names.some((n) => /F_Cu\.(gtl|gbr)$/.test(n)) && names.includes("blinky-PTH.drl") && names.includes("blinky-NPTH.drl"), names.join(", "));
  // No part fields: one row per value and footprint.
  assert.equal(await fsp.readFile(path.join(root, "exports", "BOM.csv"), "utf8"), "Comment,Designator,Footprint,Quantity\n1k,R1,R_0603,1\n");
  // R2 is on the board alone, so no BOM row buys it and CPL.csv places R1 only.
  assert.equal(await fsp.readFile(path.join(root, "exports", "CPL.csv"), "utf8"), "Designator,Mid X,Mid Y,Layer,Rotation,Value,Footprint\nR1,110.000000,-100.000000,Top,0.000000,1k,R_0603\n");
  assert.deepEqual(r.body.files[2].leftOut.map((l: { reason: string; refs: string[] }) => [l.reason, l.refs]), [["notInSchematic", ["R2"]]]);
});

const BOMFAB_BOM = [
  "Comment,Designator,Footprint,Quantity,Manufacturer,MPN,LCSC Part #,Description",
  '100n,"C1,C2",C_0603,2,,,,',
  '"4.7u, 10V ""X5R""",C3,C_0603,1,,,,',
  "Conn_01x02,J1,PinHeader_1x02,1,Wurth,,C2337,",
  '10k,"R1,R6,R10",R_0603,3,Yageo,RC0603FR-0710KL,C25804,"Resistor,Thick film resistor"',
  "10k,R3,R_0603,1,Panasonic,ERJ-3EKF1002V,,Resistor",
  "LM358,U1,SOIC-8,1,Texas Instruments,LM358DR,,",
  "",
].join("\n");
const BOMFAB_CPL = [
  "Designator,Mid X,Mid Y,Layer,Rotation,Value,Footprint",
  "C1,110.000000,-105.000000,Top,90.000000,100n,C_0603",
  // C2 is on the back at 30 degrees: 150 seen from the bottom, as JLCPCB reads it.
  "C2,115.000000,-105.000000,Bottom,150.000000,100n,C_0603",
  'C3,120.000000,-105.000000,Top,0.000000,"4.7u, 10V ""X5R""",C_0603',
  "J1,140.000000,-105.000000,Top,0.000000,Conn_01x02,PinHeader_1x02",
  "R1,110.000000,-100.000000,Top,0.000000,10k,R_0603",
  "R3,125.000000,-100.000000,Top,0.000000,10k,R_0603",
  "R6,140.000000,-100.000000,Top,0.000000,10k,R_0603",
  "R10,120.000000,-100.000000,Top,0.000000,10k,R_0603",
  "U1,130.000000,-106.000000,Top,270.000000,LM358,SOIC-8",
  "",
].join("\n");

test("export_local fab on a board with part fields, with KiCad: one BOM row per part, CPL.csv its placements, the drill files plated and non-plated apart", needsBoard10, async () => {
  const home = tmpDir();
  const root = await copyFixture("bomfab", home);
  const r = await call(home, "export_local", { path: root, kind: "fab" });
  assert.equal(r.isError, false, JSON.stringify(r.body));
  const out = path.join(root, "exports");
  // The part fields as the design spells them (MPN and Manufacturer Part Number, LCSC and lcsc part, Mfr) made one column each;
  // R2 (Do Not Populate on the board alone) out of its row; R6's other description beside R1's; a value's comma and quotes kept.
  assert.equal(await fsp.readFile(path.join(out, "BOM.csv"), "utf8"), BOMFAB_BOM);
  const [zip, bom, cpl] = r.body.files;
  assert.deepEqual(bom.fields, { Manufacturer: ["Manufacturer", "Mfr"], MPN: ["MPN", "Manufacturer Part Number"], "LCSC Part #": ["LCSC", "lcsc part"], Description: ["Description"] });
  assert.deepEqual([bom.rows, bom.parts, bom.leftOutCount], [6, 9, 5]);
  // SCREW1 is in KiCad's own BOM, but its footprint has no copper pad: nothing an assembler places.
  assert.deepEqual(bom.leftOut.map((l: { reason: string; refs: string[] }) => [l.reason, l.refs]), [["dnpSchematic", ["R4"]], ["excludedSchematic", ["H1", "R5"]], ["dnpBoard", ["R2"]], ["noCopperPads", ["SCREW1"]]]);
  // KiCad 10's pos file leaves out what is excluded from position files (H1, LOGO1) and, with --exclude-dnp, R2 and R4;
  // it lists the board-only test point and fiducial, R5, excluded from the BOM, and the padless screw: none of them is in BOM.csv,
  // so none is placed.
  assert.equal(await fsp.readFile(path.join(out, "CPL.csv"), "utf8"), BOMFAB_CPL);
  assert.deepEqual(cpl.leftOut.map((l: { reason: string; refs: string[] }) => [l.reason, l.refs]), [
    ["excludedSchematic", ["R5"]],
    ["dnpBoard", ["R2", "R4"]],
    ["fiducial", ["FID1"]],
    ["notInSchematic", ["TP1"]],
    ["noPositionFile", ["H1", "LOGO1"]],
    ["noCopperPads", ["SCREW1"]],
  ]);
  assert.deepEqual(cpl.notPlaced, { count: 0, refs: [] });
  assert.equal(cpl.rotation.bottomRows, 1);
  const names = [...readZip(await fsp.readFile(zip.path)).keys()].sort();
  assert.deepEqual(names, ["bomfab-B_Cu.gbr", "bomfab-B_Mask.gbr", "bomfab-B_Paste.gbr", "bomfab-B_Silkscreen.gbr", "bomfab-Edge_Cuts.gbr", "bomfab-F_Cu.gbr", "bomfab-F_Mask.gbr", "bomfab-F_Paste.gbr", "bomfab-F_Silkscreen.gbr", "bomfab-NPTH.drl", "bomfab-PTH.drl", "bomfab-job.gbrjob"]);
  // kind bom and cpl alone write the same files.
  const alone = await call(home, "export_local", { path: root, kind: "bom", name: "bom-alone.csv" });
  assert.equal(await fsp.readFile(alone.body.path, "utf8"), BOMFAB_BOM);
  const placed = await call(home, "export_local", { path: root, kind: "cpl", name: "cpl-alone.csv" });
  assert.equal(await fsp.readFile(placed.body.path, "utf8"), BOMFAB_CPL);
  assert.deepEqual(placed.body.leftOut, cpl.leftOut);
});

test("a part the board alone leaves out takes its own manufacturer and description out of its row, with KiCad", needsKicad, async () => {
  const home = tmpDir();
  const root = await copyFixture("bomfab", home);
  // R2, Do Not Populate on the board alone, now holds a manufacturer and a description no other part of its 10k row holds.
  const file = path.join(root, "bomfab.kicad_sch");
  const text = await fsp.readFile(file, "utf8");
  const edited = text.replace('(property "Manufacturer" "Yageo" (at 60 50 0)', '(property "Manufacturer" "Vishay" (at 60 50 0)').replace('(property "Description" "Resistor" (at 60 50 0)', '(property "Description" "Only R2 has this" (at 60 50 0)');
  assert.notEqual(edited, text);
  await fsp.writeFile(file, edited);
  const r = await call(home, "export_local", { path: root, kind: "bom" });
  assert.equal(r.isError, false, JSON.stringify(r.body));
  // kicad-cli's row is R1,R2,R6,R10 with "Vishay,Yageo" and "Only R2 has this,Resistor,Thick film resistor": R2's values leave with R2.
  assert.equal(await fsp.readFile(r.body.path, "utf8"), BOMFAB_BOM);
  assert.deepEqual(r.body.leftOut.find((l: { reason: string }) => l.reason === "dnpBoard").refs, ["R2"]);
});

test("a part with one unit marked Do Not Populate, which kicad-cli still lists by its other unit, stays in both CSVs and in no leftOut, with KiCad", needsBoard10, async () => {
  const home = tmpDir();
  const root = await copyFixture("bomfab", home);
  const file = path.join(root, "bomfab.kicad_sch");
  const text = await fsp.readFile(file, "utf8");
  const edited = text.replace(/(\(unit 2\)\s*\(exclude_from_sim no\)\s*\(in_bom yes\)\s*\(on_board yes\)\s*)\(dnp no\)/, "$1(dnp yes)");
  assert.notEqual(edited, text, "U1's second unit marked Do Not Populate");
  await fsp.writeFile(file, edited);
  const r = await call(home, "export_local", { path: root, kind: "fab" });
  assert.equal(r.isError, false, JSON.stringify(r.body));
  assert.equal(await fsp.readFile(path.join(root, "exports", "BOM.csv"), "utf8"), BOMFAB_BOM);
  assert.equal(await fsp.readFile(path.join(root, "exports", "CPL.csv"), "utf8"), BOMFAB_CPL);
  const [, bom, cpl] = r.body.files;
  assert.deepEqual(bom.leftOut.map((l: { reason: string; refs: string[] }) => [l.reason, l.refs]), [["dnpSchematic", ["R4"]], ["excludedSchematic", ["H1", "R5"]], ["dnpBoard", ["R2"]], ["noCopperPads", ["SCREW1"]]]);
  assert.deepEqual([bom.parts, bom.leftOutCount], [9, 5]);
  assert.ok(!cpl.leftOut.some((l: { refs: string[] }) => l.refs.includes("U1")), JSON.stringify(cpl.leftOut));
});

test("a board whose plot settings use the drill/place file origin gets its drill files and CPL.csv in that frame too, with KiCad", needsBoard10, async () => {
  const home = tmpDir();
  const root = await copyFixture("bomfab", home);
  const file = path.join(root, "bomfab.kicad_pcb");
  // The origin at the outline's bottom-left corner (100, 117).
  await fsp.writeFile(file, (await fsp.readFile(file, "utf8")).replace("\t\t(pcbplotparams", "\t\t(aux_axis_origin 100 117)\n\t\t(pcbplotparams").replace("(useauxorigin no)", "(useauxorigin yes)"));
  const r = await call(home, "export_local", { path: root, kind: "fab" });
  assert.equal(r.isError, false, JSON.stringify(r.body));
  assert.deepEqual([r.body.files[0].origin, r.body.files[2].origin], ["drillPlaceOrigin", "drillPlaceOrigin"]);
  const zip = readZip(await fsp.readFile(r.body.files[0].path));
  // The outline's corners from (0, 0) to (50, 22), as KiCad plots it with these settings; J1's holes and H1's under it.
  assert.match(zip.get("bomfab-Edge_Cuts.gbr")!.toString(), /X0Y22000000D02\*/);
  assert.match(zip.get("bomfab-PTH.drl")!.toString(), /X40\.0Y12\.0\r?\nX40\.0Y9\.46/);
  assert.match(zip.get("bomfab-NPTH.drl")!.toString(), /X5\.0Y4\.0/);
  const cpl = await fsp.readFile(path.join(root, "exports", "CPL.csv"), "utf8");
  assert.match(cpl, /^C1,10\.000000,12\.000000,Top,90\.000000,100n,C_0603$/m);
  assert.match(cpl, /^U1,30\.000000,11\.000000,Top,270\.000000,LM358,SOIC-8$/m);
});

test("export_local proves the saved blinky label in the actual legend plot and writes a review", needsRender, async () => {
  const home = tmpDir();
  const root = await copyFixture(blinky, home);
  const baseline = await copyFixture(blinky, tmpDir());
  const added = await call(home, "add_text_local", { path: root, text: "REV A", sizeMm: 1 });
  assert.equal(added.isError, false, JSON.stringify(added.body));
  const args = { path: root, baseline, kind: "fab", labelReportDir: home };
  const r = await call(home, "export_local", args);
  assert.equal(r.isError, false, JSON.stringify(r.body));
  const { labelEvidence: ev } = r.body;
  assert.equal(ev.label.text, "REV A");
  assert.equal(ev.oldHash, added.body.sha256.before);
  assert.equal(ev.newHash, added.body.sha256.after);
  assert.ok(ev.gerber.added > 0);
  assert.equal(ev.source, null);
  const report = await fsp.readFile(path.join(home, "REPORT.md"), "utf8");
  for (const fact of [ev.newHash, ev.oldHash, "REV A", "DRC", "ERC", ev.gerber.file]) assert.ok(report.includes(fact), fact);
  assert.equal((await call(home, "export_local", { ...args, baseline: root })).body.code, "bad_arguments");
  await fsp.appendFile(path.join(root, "blinky.kicad_pro"), "\n");
  assert.equal((await call(home, "export_local", args)).body.code, "bad_arguments");
});

test("a checked package verifies every checkout file, never replacing the source or an existing destination", needsRender, async () => {
  const home = tmpDir();
  const root = await copyFixture(blinky, home);
  const { createHash } = await import("node:crypto");
  async function manifest(dir: string): Promise<{ path: string; sha256: string; bytes: number }[]> {
    const entries = [];
    for (const name of await fsp.readdir(dir)) {
      const f = path.join(dir, name);
      if ((await fsp.lstat(f)).isDirectory()) entries.push(...await manifest(f));
      else {
        const b = await fsp.readFile(f);
        entries.push({ path: path.relative(root, f).split(path.sep).join("/"), bytes: b.length, sha256: createHash("sha256").update(b).digest("hex") });
      }
    }
    return entries;
  }
  const files = await manifest(root);
  const receipt = path.join(root, ".heypcb", "source.json");
  await fsp.mkdir(path.dirname(receipt), { recursive: true });
  await fsp.writeFile(receipt, JSON.stringify({ local: true, files }));
  const base = { path: root, text: "LAB", sizeMm: 1 };
  const preview = (await call(home, "add_text_local", { ...base, dryRun: true })).body;
  const packageDir = path.join(home, "results");
  const args = { ...base, dryRun: false, placement: "exact", x: preview.at.x, y: preview.at.y, sourceSha256: preview.sourceSha256, packageDir };
  assert.equal((await call(home, "add_text_local", { ...args, sourceSha256: "0".repeat(64) })).isError, true);
  assert.equal((await call(home, "add_text_local", { ...args, packageDir: path.join(root, "new") })).isError, true);
  assert.equal((await call(home, "add_text_local", { ...args, sizeMm: 500 })).isError, true);
  await assert.rejects(fsp.stat(packageDir));
  assert.ok(!(await fsp.readdir(home)).some(name => name.startsWith(".heypcb-label-")));
  const done = await call(home, "add_text_local", args);
  assert.equal(done.isError, false, JSON.stringify(done.body));
  assert.equal(done.body.sourceFilesRechecked, files.length);
  assert.equal(done.body.files.length, 5);
  for (const item of done.body.files) assert.equal(createHash("sha256").update(await fsp.readFile(item.path)).digest("hex"), item.sha256);
  assert.equal((await call(home, "add_text_local", args)).isError, true);
  for (const f of files) assert.equal(createHash("sha256").update(await fsp.readFile(path.join(root, f.path))).digest("hex"), f.sha256);
  await fsp.appendFile(path.join(root, "blinky.kicad_pro"), " ");
  assert.equal((await call(home, "add_text_local", { ...args, packageDir: path.join(home, "more") })).isError, true);
});
