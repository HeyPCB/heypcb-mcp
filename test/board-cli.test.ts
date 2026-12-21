/**
 * How check_local, export_local and render_local call kicad-cli, against a
 * fake one first on PATH (fake-kicad-cli.ts) that records its arguments:
 * the flags each check passes and when (and a --help that fails, asked
 * again; a default parity check kicad-cli cannot run, or a schematic too old
 * for it, leaving the board checked alone), DRC and ERC at once, the kept reports and their comparison (one
 * project's against its own only), a report of files that changed while
 * KiCad ran refused, a kill as kicad_cli_timeout, the order files in one
 * call (none saved when kicad-cli fails on one; what was saved named when a
 * save fails after another; a part marked Do Not Populate on the board left out of both CSVs,
 * as runExport leaves it; the BOM grouped by the schematic's own part fields through kicad-cli's
 * own options, the drill files and placements in the plot settings' frame, kind cpl alone with no
 * BOM to hold it to, kind fab's CPL waiting for the BOM it runs beside, the placements exported
 * meanwhile), a single output's name, the render's size, its `out` kept unless
 * overwrite, and its .kicad_prl put back. The real kicad-cli runs in
 * kicad-cli-board.test.ts.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { Auth } from "../src/auth.ts";
import { loadConfig } from "../src/config.ts";
import { CredentialStore } from "../src/credentials.ts";
import { BOARD_TOOLS, CHECK_LOCAL_TOOL } from "../src/board-tools.ts";
import { findKicadCli, runCli, runExport } from "../src/kicad-cli.ts";
import { callLocalTool } from "../src/local-tools.ts";
import { diffFindings, signature } from "../src/kicad-local.ts";
import { decodePng, encodePng, fitPng } from "../src/png.ts";
import { startServer } from "../src/server.ts";
import { RefusalError } from "../src/refusal.ts";
import { CLEAN_DRC, CLEAN_ERC, installFakeKicadCli, KICAD8_DRC_HELP } from "./fake-kicad-cli.ts";
import { copyFixture, readZip, tmpDir } from "./helpers.ts";

const posix = process.platform !== "win32";
const skip = { skip: posix ? false : "the fake kicad-cli is a POSIX shell script" };
const fake = posix ? await installFakeKicadCli() : null;
after(() => fake?.restore());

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
const runs = (words: string) => fake!.calls().filter((c) => c.args.join(" ").startsWith(words));

const violation = (type: string, description: string, items: Array<{ description: string; pos?: { x: number; y: number } }>, severity = "error") => ({ type, description, severity, items });

test("check_local drc passes --schematic-parity when the project has a root schematic, --refill-zones only when asked", skip, async () => {
  const home = tmpDir();
  const root = await copyFixture("blinky2", home);
  await fake!.set({ drc: [CLEAN_DRC], erc: [CLEAN_ERC] });
  const n = runs("pcb drc --format").length;
  const plain = await call(home, "check_local", { path: root, kind: "drc" });
  assert.equal(plain.isError, false, JSON.stringify(plain.body));
  assert.deepEqual(plain.body.schematicParity, { ran: true });
  assert.equal(plain.body.refilledZones, false);
  let args = runs("pcb drc --format")[n].args;
  assert.ok(args.includes("--schematic-parity") && !args.includes("--refill-zones"), args.join(" "));
  const refill = await call(home, "check_local", { path: root, kind: "drc", refillZones: true, schematicParity: false });
  assert.equal(refill.body.refilledZones, true);
  assert.deepEqual(refill.body.schematicParity, { ran: false, why: "schematicParity was false" });
  assert.equal(refill.body.counts.parity, undefined, "a parity check that did not run has no count");
  args = runs("pcb drc --format").at(-1)!.args;
  assert.ok(args.includes("--refill-zones") && !args.includes("--schematic-parity"), args.join(" "));
  // A board with no schematic: parity off, and said why.
  await fsp.rm(path.join(root, "blinky.kicad_sch"));
  const alone = await call(home, "check_local", { path: root, kind: "drc" });
  assert.deepEqual(alone.body.schematicParity, { ran: false, why: "the project has no root schematic" });
  assert.equal((await call(home, "check_local", { path: root, kind: "drc", schematicParity: true })).body.code, "nothing_to_check");
});

test("a default parity check kicad-cli cannot run leaves the board checked alone and says why; asked for, it is refused naming schematicParity: false", skip, async () => {
  const home = tmpDir();
  const root = await copyFixture("blinky2", home);
  // What KiCad 10.0.8's kicad-cli says, exit 255, for a root schematic it cannot parse (2026-12-19).
  const said = (dir: string) => `Error: Expecting ')' in '${path.join(dir, "blinky.kicad_sch")}', line 2, offset 3`;
  await fake!.set({ drc: [CLEAN_DRC], erc: [CLEAN_ERC], failWithArg: { arg: "--schematic-parity", code: 255, stderr: said(root) } });
  const drcRuns = () => runs("pcb drc --format");
  const n = drcRuns().length;
  const r = await call(home, "check_local", { path: root, kind: "drc" });
  assert.equal(r.isError, false, JSON.stringify(r.body));
  assert.equal(r.body.schematicParity.ran, false);
  assert.match(r.body.schematicParity.why, /^kicad-cli could not compare the board with blinky\.kicad_sch \(pcb drc --schematic-parity exited 255: Error: Expecting '\)' in /);
  assert.match(r.body.schematicParity.why, /the board was checked alone$/);
  assert.equal(r.body.counts.parity, undefined, "no parity count for a parity check that did not run");
  assert.deepEqual(drcRuns().slice(n).map((c) => c.args.includes("--schematic-parity")), [true, false], "with parity first, then the board alone");
  // The same files again: the kept report answers, and parity is not tried again.
  const again = await call(home, "check_local", { path: root, kind: "drc" });
  assert.equal(again.body.cached, true);
  assert.equal(again.body.schematicParity.why, r.body.schematicParity.why);
  // Asked for: refused, naming the setting that clears it, with nothing run for the files it already failed on.
  const asked = await call(home, "check_local", { path: root, kind: "drc", schematicParity: true });
  assert.equal(asked.body.code, "kicad_cli_failed", JSON.stringify(asked.body));
  assert.match(asked.body.error, /could not compare the board with blinky\.kicad_sch/);
  assert.match(asked.body.fix, /^Call check_local again with schematicParity: false/);
  assert.match(asked.body.output, /Expecting/);
  // Both at once: the ERC of a schematic that will not load is refused beside the DRC, which answers.
  await fake!.set({ drc: [CLEAN_DRC], failOn: { words: "sch erc", code: 255 }, failWithArg: { arg: "--schematic-parity", code: 255, stderr: said(root) } });
  const both = await call(home, "check_local", { path: root, kind: "drc_erc" });
  assert.equal(both.isError, false, JSON.stringify(both.body));
  assert.deepEqual(both.body.notRun, ["erc"]);
  assert.equal(both.body.passed, null);
  assert.equal(both.body.drc.schematicParity.ran, false);
  assert.equal(drcRuns().length, n + 2, "no DRC run past the first two: the kept report and the remembered failure answered");
  // Another project, asked for parity at once: one run, then refused.
  const other = await copyFixture("blinky2", tmpDir());
  await fake!.set({ drc: [CLEAN_DRC], failWithArg: { arg: "--schematic-parity", code: 255, stderr: said(other) } });
  const first = await call(home, "check_local", { path: other, kind: "drc", schematicParity: true });
  assert.equal(first.body.code, "kicad_cli_failed");
  assert.match(first.body.fix, /schematicParity: false/);
  assert.equal(drcRuns().length, n + 3);
  await fake!.set({});
});

test("a root schematic in a format older than KiCad 8's turns default parity off, refuses parity asked for, and refuses only the ERC beside the DRC", skip, async () => {
  const home = tmpDir();
  const root = await copyFixture("blinky2", home);
  const sch = path.join(root, "blinky.kicad_sch");
  await fsp.writeFile(sch, (await fsp.readFile(sch, "utf8")).replace("(version 20231120)", "(version 20211123)"));
  await fake!.set({ drc: [CLEAN_DRC], erc: [CLEAN_ERC] });
  const r = await call(home, "check_local", { path: root, kind: "drc" });
  assert.equal(r.isError, false, JSON.stringify(r.body));
  assert.match(r.body.schematicParity.why, /^blinky\.kicad_sch is in a KiCad format older than KiCad 8's \(version 20211123\)/);
  assert.equal(runs("pcb drc --format").at(-1)!.args.includes("--schematic-parity"), false);
  const asked = await call(home, "check_local", { path: root, kind: "drc", schematicParity: true });
  assert.equal(asked.body.code, "kicad_file_too_old");
  assert.match(asked.body.fix, /schematicParity: false/);
  const both = await call(home, "check_local", { path: root, kind: "drc_erc" });
  assert.equal(both.isError, false, JSON.stringify(both.body));
  assert.deepEqual(both.body.notRun, ["erc"]);
  assert.equal(both.body.erc.code, "kicad_file_too_old");
  assert.equal(both.body.drc.schematicParity.ran, false);
  await fake!.set({});
});

test("drc_erc on a project with no board refuses a DRC setting as nothing to check, not as a flag this KiCad lacks", skip, async () => {
  const home = tmpDir();
  const root = await copyFixture("blinky2", home);
  await fsp.rm(path.join(root, "blinky.kicad_pcb"));
  await fake!.set({ erc: [CLEAN_ERC] });
  for (const setting of ["refillZones", "schematicParity"]) {
    const r = await call(home, "check_local", { path: root, kind: "drc_erc", [setting]: true });
    assert.equal(r.body.code, "nothing_to_check", JSON.stringify(r.body));
    assert.match(r.body.error, new RegExp(`^${setting} is a DRC setting, and this project has no board`));
    assert.doesNotMatch(r.body.fix, /install KiCad/);
    assert.match(r.body.fix, /check_local/);
  }
  const plain = await call(home, "check_local", { path: root, kind: "drc_erc" });
  assert.equal(plain.isError, false, JSON.stringify(plain.body));
  assert.deepEqual(plain.body.notRun, ["drc"]);
  assert.equal(plain.body.drc.code, "nothing_to_check");
  await fake!.set({});
});

test("check_local, which keeps its reports in the project, is not read-only; render_local, which adds a copy at `out`, is not idempotent", () => {
  const tool = (name: string) => [...BOARD_TOOLS, CHECK_LOCAL_TOOL].find((t) => t.name === name)!;
  assert.equal(tool("check_local").annotations?.readOnlyHint, false);
  assert.equal(tool("check_local").annotations?.destructiveHint, false);
  assert.equal(tool("render_local").annotations?.idempotentHint, false);
});

test("check_local refuses a flag this kicad-cli lacks (KiCad 8: no --refill-zones) rather than checking without it", skip, async () => {
  const home = tmpDir();
  const root = await copyFixture("blinky2", home);
  await fake!.set({ drcHelp: KICAD8_DRC_HELP, version: "8.0.6" });
  const { resetKicadCliCache } = await import("../src/kicad-cli.ts");
  resetKicadCliCache();
  const r = await call(home, "check_local", { path: root, kind: "drc", refillZones: true });
  assert.equal(r.body.code, "kicad_flag_unsupported");
  assert.match(r.body.fix, /check_local/);
  await fake!.set({});
  resetKicadCliCache();
});

test("check_local drc_erc runs DRC and ERC at once, keeps both reports and answers the same files from them", skip, async () => {
  const home = tmpDir();
  const root = await copyFixture("blinky2", home);
  await fsp.rm(path.join(root, "blinky.kicad_prl"));
  await fake!.set({ sleepMs: 1000, drc: [CLEAN_DRC], erc: [{ sheets: [{ path: "/", violations: [violation("pin_not_connected", "Pin not connected", [])] }] }] });
  const before = fake!.calls().length;
  const t0 = Date.now();
  const r = await call(home, "check_local", { path: root, kind: "drc_erc" });
  const took = Date.now() - t0;
  assert.equal(r.isError, false, JSON.stringify(r.body));
  assert.equal(r.body.kind, "drc_erc");
  assert.equal(r.body.passed, false, "ERC found an error");
  assert.equal(r.body.drc.passed, true);
  assert.equal(r.body.erc.counts.errors, 1);
  const checks = fake!.calls().slice(before).filter((c) => c.args[1] === "drc" || c.args[1] === "erc").filter((c) => !c.args.includes("--help"));
  assert.equal(checks.length, 2);
  assert.ok(Math.abs(checks[0].at - checks[1].at) < 800, "both started together");
  assert.ok(took < 1900, `about one check's time (1 s each), not two (${took} ms)`);
  const kept = await fsp.readdir(path.join(root, ".heypcb", "checks"));
  assert.ok(kept.includes(`${r.body.drc.reportId}.json`) && kept.includes(`${r.body.erc.reportId}.json`) && kept.includes("index.json"), kept.join(", "));
  assert.equal(await fsp.readFile(path.join(root, ".heypcb", ".gitignore"), "utf8"), "*\n");
  assert.equal(await fsp.stat(path.join(root, "blinky.kicad_prl")).then(() => true, () => false), false, "the .kicad_prl kicad-cli wrote is taken away again");
  assert.match(String(r.body.prl), /removed/);
  const again = await call(home, "check_local", { path: root, kind: "drc_erc", compare: true });
  assert.equal(again.body.drc.cached, true);
  assert.equal(again.body.erc.cached, true);
  assert.deepEqual(again.body.erc.compare.against.sameFiles, true, "the same schematic: compared, nothing changed");
  assert.deepEqual([again.body.erc.compare.counts.new, again.body.erc.compare.counts.gone], [0, 0]);
  assert.equal(fake!.calls().slice(before).filter((c) => (c.args[1] === "drc" || c.args[1] === "erc") && !c.args.includes("--help")).length, 2, "no third run: the same inputs answer from the kept reports");
  await fake!.set({});
});

test("check_local compare lists what changed since the last report from other files; a length finding is matched by its nets", skip, async () => {
  const home = tmpDir();
  const root = await copyFixture("blinky2", home);
  const keep = violation("clearance", "Clearance violation (netclass 'Default' clearance 0.2000 mm; actual 0.1500 mm)", [{ description: "Track [LED] on F.Cu", pos: { x: 110.8, y: 100 } }]);
  const lenA = violation("length_out_of_range", "Length out of range (max length 32.0000 mm; actual 32.0021 mm)", [{ description: "Track [/DDR4-PS.DM1] on In3.Cu, length 0.4132 mm", pos: { x: 1, y: 2 } }]);
  const lenB = violation("length_out_of_range", "Length out of range (max length 32.0000 mm; actual 32.0019 mm)", [{ description: "Via [/DDR4-PS.DM1] on F.Cu - In5.Cu", pos: { x: 9, y: 9 } }]);
  const gone = violation("silk_overlap", "Silkscreen overlap", [{ description: "Segment of R1 on F.Silkscreen", pos: { x: 3, y: 3 } }], "warning");
  const added = violation("silk_over_copper", "Silkscreen clipped by solder mask", [{ description: "Text 'WREN rev A' on F.Silkscreen", pos: { x: 115, y: 106 } }], "warning");
  await fake!.set({ drc: [{ violations: [keep, lenA, gone], unconnected_items: [], schematic_parity: [] }, { violations: [added, keep, lenB], unconnected_items: [], schematic_parity: [] }] });
  const first = await call(home, "check_local", { path: root, kind: "drc", compare: true });
  assert.equal(first.isError, false, JSON.stringify(first.body));
  assert.equal(first.body.compare.against, null, "nothing earlier to compare with");
  await fsp.appendFile(path.join(root, "blinky.kicad_pcb"), "\n");
  const second = await call(home, "check_local", { path: root, kind: "drc", compare: true });
  const c = second.body.compare;
  assert.equal(c.against.reportId, first.body.reportId);
  assert.deepEqual(c.against.changedFiles, ["blinky.kicad_pcb"]);
  assert.deepEqual(c.counts.new, 1);
  assert.deepEqual(c.counts.gone, 1);
  assert.deepEqual(c.counts.same, 2, "the clearance finding, and the DM1 length finding though KiCad sampled another item");
  assert.equal(c.new[0].type, "silk_over_copper");
  assert.equal(c.gone[0].type, "silk_overlap");
  // The same inputs again: answered from the kept report, still compared with the one before it.
  const third = await call(home, "check_local", { path: root, kind: "drc", compare: true });
  assert.equal(third.body.cached, true);
  assert.equal(third.body.compare.against.reportId, first.body.reportId);
  await fake!.set({});
});

test("compare sets a report against the same project's only: two projects in one folder keep apart", skip, async () => {
  const home = tmpDir();
  const root = await copyFixture("blinky2", home);
  // panel beside blinky in the same folder, with its own board and schematic: the same flags, the same KiCad.
  for (const ext of ["kicad_pcb", "kicad_pro", "kicad_sch"]) await fsp.copyFile(path.join(root, `blinky.${ext}`), path.join(root, `panel.${ext}`));
  const only = (what: string, x: number) => ({ violations: [violation("clearance", what, [{ description: "Track [LED] on F.Cu", pos: { x, y: 1 } }])], unconnected_items: [], schematic_parity: [] });
  await fake!.set({ drc: [only("blinky's problem", 1), only("panel's problem", 2)] });
  const blinky = await call(home, "check_local", { path: path.join(root, "blinky.kicad_pro"), kind: "drc", compare: true });
  assert.equal(blinky.isError, false, JSON.stringify(blinky.body));
  const panel = await call(home, "check_local", { path: path.join(root, "panel.kicad_pro"), kind: "drc", compare: true });
  assert.equal(panel.isError, false, JSON.stringify(panel.body));
  assert.equal(panel.body.compare.against, null, `panel's first report is not set against blinky's: ${JSON.stringify(panel.body.compare)}`);
  assert.match(panel.body.compare.why, /panel\.kicad_pcb/);
  assert.match(panel.body.compare.why, /before the change/);
  // panel changed: compared with panel's own earlier report, never blinky's.
  await fake!.set({ drc: [only("panel's problem", 2)] });
  await fsp.appendFile(path.join(root, "panel.kicad_pcb"), "\n");
  const panel2 = await call(home, "check_local", { path: path.join(root, "panel.kicad_pro"), kind: "drc", compare: true });
  assert.equal(panel2.body.compare.against.reportId, panel.body.reportId);
  assert.deepEqual(panel2.body.compare.against.changedFiles, ["panel.kicad_pcb"]);
  assert.deepEqual([panel2.body.compare.counts.new, panel2.body.compare.counts.gone], [0, 0]);
  await fake!.set({});
});

test("a report of files that changed while KiCad read them is refused and not kept; the next check runs afresh", skip, async () => {
  const home = tmpDir();
  const root = await copyFixture("blinky2", home);
  const board = path.join(root, "blinky.kicad_pcb");
  await fake!.set({ drc: [CLEAN_DRC], erc: [CLEAN_ERC], appendDuring: { file: board, text: "\n" } });
  const r = await call(home, "check_local", { path: root, kind: "drc" });
  assert.equal(r.body.code, "board_changed", JSON.stringify(r.body));
  assert.equal(r.body.retryable, true);
  assert.deepEqual(r.body.changedFiles, ["blinky.kicad_pcb"]);
  assert.match(r.body.fix, /check_local/);
  const kept = await fsp.readdir(path.join(root, ".heypcb", "checks")).catch(() => [] as string[]);
  assert.deepEqual(kept.filter((f) => f.startsWith("drc-")), [], "no DRC report kept");
  // Both at once: the ERC, whose files did not change, answers; the DRC beside it is refused.
  const both = await call(home, "check_local", { path: root, kind: "drc_erc" });
  assert.equal(both.isError, false, JSON.stringify(both.body));
  assert.deepEqual(both.body.notRun, ["drc"]);
  assert.equal(both.body.drc.code, "board_changed");
  assert.equal(both.body.erc.passed, true);
  await fake!.set({ drc: [CLEAN_DRC] });
  const again = await call(home, "check_local", { path: root, kind: "drc" });
  assert.equal(again.isError, false, JSON.stringify(again.body));
  assert.equal(again.body.cached, false);
  await fake!.set({});
});

test("a DRC flag probe that fails is not remembered: parity is off and says why, a flag asked for is refused as unknown, and the next check asks again", skip, async () => {
  const home = tmpDir();
  const root = await copyFixture("blinky2", home);
  const { resetKicadCliCache } = await import("../src/kicad-cli.ts");
  resetKicadCliCache();
  await fake!.set({ helpCrash: true, drc: [CLEAN_DRC] });
  const helps = () => runs("pcb drc --help").length;
  const h0 = helps();
  const r = await call(home, "check_local", { path: root, kind: "drc" });
  assert.equal(r.isError, false, JSON.stringify(r.body));
  assert.equal(r.body.schematicParity.ran, false);
  assert.match(r.body.schematicParity.why, /could not be read \(pcb drc --help: it was stopped by SIGKILL\)/);
  assert.doesNotMatch(r.body.schematicParity.why, /has no --schematic-parity/);
  const refill = await call(home, "check_local", { path: root, kind: "drc", refillZones: true });
  assert.equal(refill.body.code, "kicad_cli_failed", JSON.stringify(refill.body));
  assert.match(refill.body.error, /whether this KiCad 10\.0\.8 has --refill-zones is not known/);
  assert.match(refill.body.fix, /check_local/);
  assert.equal(helps() - h0, 2, "asked again on the second check, not remembered");
  await fake!.set({ drc: [CLEAN_DRC] });
  const ok = await call(home, "check_local", { path: root, kind: "drc" });
  assert.deepEqual(ok.body.schematicParity, { ran: true });
  assert.equal(helps() - h0, 3);
  await fake!.set({});
  resetKicadCliCache();
});

test("a finding's signature: rule, items and places to 0.01 mm; a length rule by its nets, without the measured length", () => {
  const f = (where: Array<{ text: string; x?: number; y?: number }>, message = "Clearance violation", type = "clearance") => ({ severity: "error", type, message, where });
  assert.equal(signature(f([{ text: "A", x: 1.001, y: 2 }])), signature(f([{ text: "A", x: 1.004, y: 2 }])));
  assert.notEqual(signature(f([{ text: "A", x: 1.0, y: 2 }])), signature(f([{ text: "A", x: 1.02, y: 2 }])));
  const len = (actual: string, item: string) => f([{ text: item }], `Length out of range (max length 32.0000 mm; actual ${actual} mm)`, "length_out_of_range");
  assert.equal(signature(len("32.0021", "Track [N1] on F.Cu")), signature(len("32.0019", "Via [N1] on F.Cu - B.Cu")));
  assert.notEqual(signature(len("32.0021", "Track [N1] on F.Cu")), signature(len("32.0021", "Track [N2] on F.Cu")));
  const d = diffFindings([f([{ text: "A" }]), f([{ text: "A" }])], [f([{ text: "A" }])]);
  assert.deepEqual([d.added.length, d.gone.length, d.same], [0, 1, 1], "two of the same finding and one left: one gone");
  // Silkscreen overlaps resampled after an edit: the same count is no news, one more is one new (the far one).
  const silk = (x: number, a: string, b: string) => f([{ text: `Segment of ${a} on F.Silkscreen`, x, y: 0 }, { text: `Segment of ${b} on F.Silkscreen`, x: x + 0.1, y: 0 }], "Silkscreen clearance", "silk_overlap");
  const was = [silk(10, "Cage1", "J5"), silk(20, "Cage1", "Cage3"), silk(30, "J2", "J3")];
  const now = [silk(11, "Cage1", "J1"), silk(22, "Cage3", "Cage1"), silk(30, "J2", "J3")];
  const r = diffFindings(was, now);
  assert.deepEqual([r.added.length, r.gone.length, r.same, r.resampled.silk_overlap], [0, 0, 1, 2]);
  const more = diffFindings(was, [...now, silk(90, "Text 'WREN rev A'", "R7")]);
  assert.deepEqual([more.added.length, more.gone.length, more.resampled.silk_overlap], [1, 0, 2]);
  assert.match(more.added[0].where[0].text, /WREN/, "the one left over is the far one: the new text's");
  const clearance = diffFindings([f([{ text: "A", x: 1, y: 1 }])], [f([{ text: "A", x: 5, y: 5 }])]);
  assert.deepEqual([clearance.added.length, clearance.gone.length], [1, 1], "a kind KiCad does not resample stays exact");
});

test("a kicad-cli stopped by its time limit is kicad_cli_timeout, never a raw error", skip, async () => {
  await fake!.set({ sleepMs: 3000 });
  const cli = await findKicadCli();
  await assert.rejects(runCli(cli, ["pcb", "drc", "--format", "json"], { timeoutMs: 300 }), (err: unknown) => {
    assert.ok(err instanceof RefusalError);
    assert.equal(err.refusal.code, "kicad_cli_timeout");
    assert.equal(err.refusal.retryable, true);
    assert.match(err.refusal.error, /^kicad-cli pcb drc did not finish within 0\.3 s, so it was stopped\.$/);
    return true;
  });
  await fake!.set({});
});

test("check_local sends progress while kicad-cli runs, through the server", skip, async () => {
  const home = tmpDir();
  const root = await copyFixture("blinky2", home);
  await fake!.set({ drc: [CLEAN_DRC], erc: [CLEAN_ERC] });
  const r = loadConfig({ HEYPCB_MCP_URL: "http://127.0.0.1:9/mcp", HEYPCB_API_KEY: "hpcb_pk_TESTKEYabcdefghijklmnop" });
  assert.ok(r.ok);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const running = await startServer(serverSide, { config: r.config, store: new CredentialStore(path.join(home, "c.json")), startupWaitMs: 1, log: () => {}, home });
  const client = new Client({ name: "t", version: "1" }, { capabilities: {} });
  await client.connect(clientSide);
  const seen: string[] = [];
  const res = await client.request({ method: "tools/call", params: { name: "check_local", arguments: { path: root, kind: "drc_erc" } } }, CallToolResultSchema, { onprogress: (p) => seen.push(String(p.message)) });
  await client.close();
  await running.close();
  assert.equal(res.isError, undefined, JSON.stringify(res.structuredContent));
  assert.ok(seen.some((m) => m.startsWith("DRC on blinky.kicad_pcb")) && seen.some((m) => m.startsWith("ERC on blinky.kicad_sch")), seen.join(" | "));
});

test("export_local fab makes the Gerbers zip, BOM.csv and CPL.csv in one call; name names a single output", skip, async () => {
  const home = tmpDir();
  // A project outside the home folder (a shared folder): its own exports/ is still made for it.
  const root = await copyFixture("blinky2", tmpDir("heypcb-shared-"));
  assert.ok(!root.startsWith(home));
  const fab = await call(home, "export_local", { path: root, kind: "fab" });
  assert.equal(fab.isError, false, JSON.stringify(fab.body));
  assert.deepEqual(fab.body.files.map((f: { path: string }) => path.basename(f.path)), ["blinky-gerbers.zip", "BOM.csv", "CPL.csv"]);
  const zip = readZip(await fsp.readFile(path.join(root, "exports", "blinky-gerbers.zip")));
  assert.deepEqual([...zip.keys()].sort(), ["board-Edge_Cuts.gm1", "board-F_Cu.gtl", "board-NPTH.drl", "board-PTH.drl"], "plated and non-plated holes in files of their own");
  assert.equal(await fsp.readFile(path.join(root, "exports", "BOM.csv"), "utf8"), "Comment,Designator,Footprint,Quantity\n1k,R1,R_0603,1\n");
  assert.equal(await fsp.readFile(path.join(root, "exports", "CPL.csv"), "utf8"), "Designator,Mid X,Mid Y,Layer,Rotation,Value,Footprint\nR1,110.000000,-100.000000,Top,0.000000,1k,R_0603\n");
  assert.deepEqual(fab.body.files[2].leftOut, [{ reason: "notInSchematic", why: "on the board with no symbol in the schematic, so in no BOM row", count: 1, refs: ["R2"] }], "R2 is on the board alone");
  assert.equal(fab.body.files[0].origin, "absolute");
  assert.match(String(fab.body.prl), /put back/, "the fixture's .kicad_prl, rewritten by each run, is put back");
  const named = await call(home, "export_local", { path: root, kind: "cpl", name: "CPL" });
  assert.equal(path.basename(named.body.path), "CPL-2.csv", "the extension added, an existing file kept");
  const over = await call(home, "export_local", { path: root, kind: "bom", name: "BOM.csv", overwrite: true });
  assert.equal(path.basename(over.body.path), "BOM.csv");
  assert.equal((await call(home, "export_local", { path: root, kind: "bom", name: "bom.txt" })).body.code, "bad_arguments");
  assert.equal((await call(home, "export_local", { path: root, kind: "fab", name: "x.zip" })).body.code, "bad_arguments");
  await fsp.rm(path.join(root, "blinky.kicad_sch"));
  assert.equal((await call(home, "export_local", { path: root, kind: "fab" })).body.code, "nothing_to_export", "no BOM without the schematic: refused, not left out");
});

test("export_local fab saves nothing when kicad-cli fails on one of its files, and names what it saved when a save fails after another", skip, async () => {
  const home = tmpDir();
  const root = await copyFixture("blinky2", home);
  await fake!.set({ failOn: { words: "sch export bom", code: 1 } });
  const r = await call(home, "export_local", { path: root, kind: "fab" });
  assert.equal(r.body.code, "kicad_cli_failed", JSON.stringify(r.body));
  assert.match(r.body.error, /export bom/);
  assert.deepEqual(await fsp.readdir(path.join(root, "exports")), [], "no Gerbers zip left behind the BOM that failed");
  await fake!.set({});
  const again = await call(home, "export_local", { path: root, kind: "fab" });
  assert.equal(again.isError, false, JSON.stringify(again.body));
  assert.deepEqual(again.body.files.map((f: { path: string }) => path.basename(f.path)), ["blinky-gerbers.zip", "BOM.csv", "CPL.csv"], "the retry's files keep their names: no -2");
  // A save refused after the Gerbers zip was saved (a folder where BOM.csv goes): the refusal says what is on disk.
  const other = await copyFixture("blinky2", tmpDir());
  await fsp.mkdir(path.join(other, "exports", "BOM.csv"), { recursive: true });
  const half = await call(home, "export_local", { path: other, kind: "fab", overwrite: true });
  assert.equal(half.body.code, "not_a_folder", JSON.stringify(half.body));
  assert.deepEqual(half.body.saved, [path.join(other, "exports", "blinky-gerbers.zip")]);
  assert.deepEqual(half.body.notSaved, ["BOM.csv", "CPL.csv"]);
  assert.match(half.body.error, /blinky-gerbers\.zip was saved before it; BOM\.csv and CPL\.csv were not\.$/);
  assert.ok((await fsp.stat(path.join(other, "exports", "blinky-gerbers.zip"))).isFile());
});

test("export_local fab leaves a part marked Do Not Populate on the board out of BOM.csv and CPL.csv, as kind bom and cpl do", skip, async () => {
  const home = tmpDir();
  const root = await copyFixture("blinky2", home);
  await fake!.set({});
  // R1's footprint, marked DNP on the board only: the fake kicad-cli's BOM and CPL both list R1.
  const board = path.join(root, "blinky.kicad_pcb");
  const text = (await fsp.readFile(board, "utf8")).replace("(attr smd)", "(attr smd dnp)");
  await fsp.writeFile(board, text);
  const fab = await call(home, "export_local", { path: root, kind: "fab" });
  assert.equal(fab.isError, false, JSON.stringify(fab.body));
  assert.equal(await fsp.readFile(path.join(root, "exports", "BOM.csv"), "utf8"), "Comment,Designator,Footprint,Quantity\n");
  assert.equal(await fsp.readFile(path.join(root, "exports", "CPL.csv"), "utf8"), "Designator,Mid X,Mid Y,Layer,Rotation,Value,Footprint\n");
  const dnp = { reason: "dnpBoard", why: "marked Do Not Populate on the board", count: 1, refs: ["R1"] };
  assert.deepEqual(fab.body.files[1].leftOut, [dnp], "the answer says which part BOM.csv left out, and why");
  assert.deepEqual(fab.body.files[2].leftOut, [dnp, { reason: "notInSchematic", why: "on the board with no symbol in the schematic, so in no BOM row", count: 1, refs: ["R2"] }]);
  assert.equal(fab.body.boardDnp.count, 1);
  assert.deepEqual(fab.body.boardDnp.refs, ["R1"]);
  assert.match(fab.body.note, /Do Not Populate or excluded from the BOM, in the schematic or on the board, a fiducial and a part with no copper pad to solder \(a screw\) are in neither/, "the answer says so");
  assert.equal(await fsp.readFile(board, "utf8"), text, "the board itself is not changed");
});

test("export_local's BOM is grouped by the schematic's own part fields, through kicad-cli's own options; the drill files and placements follow the board's plot origin", skip, async () => {
  const home = tmpDir();
  const root = await copyFixture("blinky2", home);
  await fake!.set({});
  // R1's part numbers as a design spells them: a manufacturer as Mfr, an MPN, an LCSC number, a Mouser number.
  const sch = path.join(root, "blinky.kicad_sch");
  const fields = [["Mfr", "Yageo"], ["MPN", "RC0603FR-071KL"], ["LCSC", "C21190"], ["Mouser PN", "603-RC0603FR-071KL"], ["Description", "Resistor"]];
  const props = fields.map(([k, v]) => `    (property "${k}" "${v}" (at 100 80 0) (effects (font (size 1.27 1.27)) hide))\n`).join("");
  await fsp.writeFile(sch, (await fsp.readFile(sch, "utf8")).replace(/(\(property "Datasheet" "" \(at 100 80 0\)[^\n]*\n)/, `$1${props}`));
  const n = fake!.calls().length;
  const bom = await call(home, "export_local", { path: root, kind: "bom" });
  assert.equal(bom.isError, false, JSON.stringify(bom.body));
  const args = fake!.calls().slice(n).find((c) => c.args.join(" ").startsWith("sch export bom"))!.args;
  const opt = (name: string) => args[args.indexOf(name) + 1];
  assert.equal(opt("--fields"), "Value,Reference,Footprint,${QUANTITY},Mfr,MPN,LCSC,Mouser PN,Description");
  assert.equal(opt("--labels"), "Comment,Designator,Footprint,Quantity,Mfr,MPN,LCSC,Mouser PN,Description");
  assert.equal(opt("--group-by"), "Value,Footprint,MPN,LCSC,Mouser PN", "every part number groups, the manufacturer and description do not");
  assert.equal(opt("--sort-field"), "Reference");
  assert.equal(opt("--ref-delimiter"), ",");
  assert.equal(opt("--ref-range-delimiter"), "", "every reference listed: no R1-R4 ranges");
  assert.ok(args.includes("--exclude-dnp") && !args.includes("--sort-asc"), args.join(" "));
  // The fake's cell under a label is "<label> of R1": each column read from its own field.
  assert.equal(await fsp.readFile(bom.body.path, "utf8"), "Comment,Designator,Footprint,Quantity,Manufacturer,MPN,LCSC Part #,Mouser PN,Description\n1k,R1,R_0603,1,Mfr of R1,MPN of R1,LCSC of R1,Mouser PN of R1,Description of R1\n");
  assert.deepEqual(bom.body.fields, { Manufacturer: ["Mfr"], MPN: ["MPN"], "LCSC Part #": ["LCSC"], "Mouser PN": ["Mouser PN"], Description: ["Description"] });
  assert.deepEqual(bom.body.leftOut, []);
  // kind cpl alone makes the BOM too, to place only its parts; then the drill files and placements in the plot settings' frame.
  const cplRuns = fake!.calls().length;
  const cpl = await call(home, "export_local", { path: root, kind: "cpl" });
  assert.equal(cpl.isError, false, JSON.stringify(cpl.body));
  assert.deepEqual(fake!.calls().slice(cplRuns).filter((c) => c.args[0] !== "version").map((c) => c.args.slice(0, 3).join(" ")).sort(), ["pcb export pos", "sch export bom"]);
  const lastPos = () => fake!.calls().filter((c) => c.args.join(" ").startsWith("pcb export pos")).at(-1)!.args;
  assert.ok(!lastPos().includes("--use-drill-file-origin"));
  const board = path.join(root, "blinky.kicad_pcb");
  await fsp.writeFile(board, (await fsp.readFile(board, "utf8")).replace("(pcbplotparams", "(aux_axis_origin 100 110)\n    (pcbplotparams").replace("(useauxorigin no)", "(useauxorigin yes)"));
  const g = await call(home, "export_local", { path: root, kind: "gerbers" });
  assert.equal(g.body.origin, "drillPlaceOrigin");
  const drill = fake!.calls().filter((c) => c.args.join(" ").startsWith("pcb export drill")).at(-1)!.args;
  assert.deepEqual(drill.slice(0, 8), ["pcb", "export", "drill", "--format", "excellon", "--excellon-separate-th", "--drill-origin", "plot"]);
  const aux = await call(home, "export_local", { path: root, kind: "cpl" });
  assert.equal(aux.body.origin, "drillPlaceOrigin");
  assert.ok(lastPos().includes("--use-drill-file-origin"));
});

test("kind cpl alone, on a schematic kicad-cli cannot make a BOM of, places the board's parts by its own flags and says why", skip, async () => {
  const home = tmpDir();
  const root = await copyFixture("blinky2", home);
  await fake!.set({ failOn: { words: "sch export bom", code: 1 } });
  const cpl = await call(home, "export_local", { path: root, kind: "cpl" });
  assert.equal(cpl.isError, false, JSON.stringify(cpl.body));
  assert.match(cpl.body.bomNotMade, /^kicad-cli could not export bom \(exit 1\)\.$/);
  assert.equal(cpl.body.rows, 2, "R1 and R2: no BOM to hold them to");
  assert.equal(cpl.body.notPlaced, undefined);
  const fab = await call(home, "export_local", { path: root, kind: "fab" });
  assert.equal(fab.body.code, "kicad_cli_failed", "kind fab, whose BOM job fails, refuses");
  await fake!.set({});
});

test("kind fab's BOM and CPL run side by side, and the CPL waits for the BOM's kicad-cli run instead of making a BOM of its own", skip, async () => {
  const home = tmpDir();
  const root = await copyFixture("blinky2", home);
  // Every kicad-cli run takes 300 ms, so the two exports overlap.
  await fake!.set({ sleepMs: 300 });
  const runs = (from: number) => fake!.calls().slice(from).map((c) => c.args.slice(0, 3).join(" ")).filter((a) => a !== "version").sort();
  const n = fake!.calls().length;
  const files = { board: path.join(root, "blinky.kicad_pcb"), schematic: path.join(root, "blinky.kicad_sch"), shared: {} };
  const [bom, cpl] = await Promise.all([runExport("bom", files), runExport("cpl", files)]);
  try {
    assert.deepEqual(runs(n), ["pcb export pos", "sch export bom"], "one BOM for the two");
    assert.deepEqual([bom.facts?.rows, cpl.facts?.rows], [1, 1], "the CPL places the BOM's R1 alone");
  } finally {
    for (const d of [bom.dir, cpl.dir]) await fsp.rm(d, { recursive: true, force: true });
  }
  const k = fake!.calls().length;
  const fab = await call(home, "export_local", { path: root, kind: "fab" });
  assert.equal(fab.isError, false, JSON.stringify(fab.body));
  assert.deepEqual(runs(k), ["pcb export drill", "pcb export gerbers", "pcb export pos", "sch export bom"]);
  assert.deepEqual(fab.body.files[2].leftOut.map((l: { reason: string; refs: string[] }) => [l.reason, l.refs]), [["notInSchematic", ["R2"]]]);
  await fake!.set({});
});

test("kind cpl exports the placements while its BOM is made, and a placement kicad-cli fails on still waits for that BOM", skip, async () => {
  const home = tmpDir();
  const root = await copyFixture("blinky2", home);
  // Each kicad-cli run takes 1.5 s: one after the other, the placements would start 1.5 s after the BOM.
  await fake!.set({ sleepMs: 1500 });
  const n = fake!.calls().length;
  const cpl = await call(home, "export_local", { path: root, kind: "cpl" });
  assert.equal(cpl.isError, false, JSON.stringify(cpl.body));
  const at = (words: string, from: number) => fake!.calls().slice(from).find((c) => c.args.join(" ").startsWith(words))!.at;
  assert.ok(Math.abs(at("pcb export pos", n) - at("sch export bom", n)) < 1500, "the two kicad-cli runs overlap");
  assert.equal(cpl.body.rows, 1, "the BOM's R1 alone");
  // The placements fail at once while the BOM takes 1.5 s: the answer waits for the BOM's run, so the .kicad_prl it
  // writes is put back after it, and no run of the call outlives its answer.
  await fake!.set({ sleepOn: { words: "sch export bom", ms: 1500 }, failOn: { words: "pcb export pos", code: 1 } });
  const prl = path.join(root, "blinky.kicad_prl");
  const before = await fsp.readFile(prl);
  const k = fake!.calls().length;
  const failed = await call(home, "export_local", { path: root, kind: "cpl" });
  const done = Date.now();
  assert.equal(failed.body.code, "kicad_cli_failed");
  assert.ok(done >= at("sch export bom", k) + 1500, "the BOM's run was waited for");
  assert.deepEqual(await fsp.readFile(prl), before);
  await fake!.set({});
});

test("render_local sizes the picture to the outline, saves it, shows a smaller copy and puts .kicad_prl back", skip, async () => {
  const home = tmpDir();
  const root = await copyFixture("blinky2", home);
  // A 3000 × 2000 picture, as if KiCad had drawn it: shown to the agent at most 1568 px wide.
  const w = 3000;
  const h = 2000;
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) data.set([20, 120 + (i % 7), 40, 255], i * 4);
  const png = path.join(home, "shot.png");
  await fsp.writeFile(png, encodePng({ width: w, height: h, channels: 4, data }));
  await fake!.set({ png });
  const prl = path.join(root, "blinky.kicad_prl");
  const prlBefore = await fsp.readFile(prl);
  const r = await call(home, "render_local", { path: root, side: "bottom" });
  assert.equal(r.isError, false, JSON.stringify(r.body));
  const args = runs("pcb render").at(-1)!.args;
  const at = (k: string) => Number(args[args.indexOf(k) + 1]);
  assert.equal(args[args.indexOf("--side") + 1], "bottom");
  assert.deepEqual([at("--width"), at("--height")], [1568, 1045], "the 30 × 20 mm outline's shape, the long side 1568 px");
  assert.equal(r.body.path, path.join(root, "exports", "blinky-bottom.png"));
  assert.ok((await fsp.readFile(prl)).equals(prlBefore), "an existing .kicad_prl is put back as it was");
  assert.match(String(r.body.prl), /put back/);
  const image = r.content.find((c) => (c as { type: string }).type === "image") as { data: string; mimeType: string };
  assert.equal(image.mimeType, "image/png");
  const shown = decodePng(Buffer.from(image.data, "base64"))!;
  assert.deepEqual([shown.width, shown.height], [1500, 1000], "halved to fit 1568 px");
  assert.equal(r.body.shown.scaled, true);
  // No .kicad_prl before: the one the render made is removed.
  await fsp.rm(prl);
  const again = await call(home, "render_local", { path: root, width: 800, out: path.join(home, "pics", "top.png") });
  assert.equal(again.body.path, path.join(home, "pics", "top.png"));
  assert.equal(await fsp.stat(prl).then(() => true, () => false), false);
  assert.match(String(again.body.prl), /removed/);
  assert.equal((await call(home, "render_local", { path: root, out: path.join(home, "x.jpg") })).body.code, "bad_arguments");
  // A file at `out` is the user's: kept, and the picture gets -2, unless overwrite. The default picture is replaced.
  const mine = path.join(home, "pics", "top.png");
  await fsp.writeFile(mine, "the user's own picture");
  const kept = await call(home, "render_local", { path: root, width: 800, out: mine });
  assert.equal(kept.body.path, path.join(home, "pics", "top-2.png"));
  assert.equal(await fsp.readFile(mine, "utf8"), "the user's own picture");
  const over = await call(home, "render_local", { path: root, width: 800, out: mine, overwrite: true });
  assert.equal(over.body.path, mine);
  assert.ok((await fsp.readFile(mine)).equals(await fsp.readFile(png)), "replaced when asked");
  const replaced = await call(home, "render_local", { path: root, side: "bottom" });
  assert.equal(replaced.body.path, path.join(root, "exports", "blinky-bottom.png"), "the project's own picture is replaced each time");
  assert.equal((await call(home, "render_local", { path: root, overwrite: "yes" })).body.code, "bad_arguments");
});

test("a picture is shrunk by whole factors and read back, and one that is not a PNG is said to be unreadable", () => {
  const w = 40;
  const h = 10;
  const data = new Uint8Array(w * h * 3).map((_, i) => (i * 7) % 251);
  const big = encodePng({ width: w, height: h, channels: 3, data });
  const back = decodePng(big)!;
  assert.deepEqual([back.width, back.height, back.channels], [w, h, 3]);
  assert.ok(Buffer.from(back.data).equals(Buffer.from(data)), "every pixel round trips");
  const fit = fitPng(big, 15)!;
  assert.deepEqual([fit.width, fit.height, fit.scaled], [13, 3, true]);
  assert.equal(fitPng(Buffer.from("not a png"), 10), null);
  assert.equal(fitPng(big, 100)!.png, big, "small enough already: the same bytes");
});

test("a checked fab export runs fresh parity, ERC and a render together and keeps both projects intact", skip, async () => {
  const home = tmpDir();
  const root = await copyFixture("blinky2", home);
  const baseline = await copyFixture("blinky2", tmpDir());
  const shot = path.join(home, "original.png");
  await fsp.writeFile(shot, encodePng({ width: 20, height: 10, channels: 4, data: Buffer.alloc(800) }));
  await fake!.set({ png: shot, drc: [CLEAN_DRC], erc: [CLEAN_ERC] });
  const top = path.join(home, "new.png");
  const args = { path: root, kind: "fab", baseline, verify: true, top };
  const snapshots = await Promise.all([baseline, root].map(p => fsp.readFile(path.join(p, "blinky.kicad_prl"))));
  const fab = await call(home, "export_local", args);
  assert.equal(fab.isError, false, JSON.stringify(fab.body));
  assert.equal(fab.body.checks.cached, false);
  assert.equal(fab.body.checks.schematicParity, true);
  assert.equal(fab.body.checks.drc.added, 0);
  assert.equal(fab.body.checks.erc.gone, 0);
  assert.equal(fab.body.baselineSha256, fab.body.boardSha256);
  assert.equal(fab.body.files.length, 4);
  assert.deepEqual(await fsp.readFile(top), await fsp.readFile(shot));
  assert.deepEqual(await Promise.all([baseline, root].map(p => fsp.readFile(path.join(p, "blinky.kicad_prl")))), snapshots);
  await assert.rejects(fsp.stat(path.join(baseline, ".heypcb/checks")));
  assert.equal((await call(home, "export_local", { ...args, verify: false })).body.code, "bad_arguments");
  assert.equal((await call(home, "export_local", { ...args, kind: "bom" })).body.code, "bad_arguments");
});

test("checked fab does not publish any files if a required check fails to run", skip, async () => {
  const home = tmpDir();
  const root = await copyFixture("blinky2", home);
  const dir = path.join(home, "checked");
  await fsp.mkdir(dir);
  await fake!.set({ failOn: { words: "sch erc", code: 1 } });
  const result = await call(home, "export_local", { path: root, kind: "fab", verify: true, dir });
  assert.equal(result.isError, true);
  assert.deepEqual(await fsp.readdir(dir), []);
  await fake!.set({});
});

test("native review does not combine inventory with a check of changed files", skip, async () => {
  const home = tmpDir();
  const root = await copyFixture("blinky2", home);
  const file = path.join(root, "blinky.kicad_pcb");
  await fake!.set({ drc: [CLEAN_DRC], erc: [CLEAN_ERC], appendDuring: { file, text: "\n" } });
  const r = await call(home, "review_kicad_project", { path: root, requiredParts: [{ ref: "R1" }] });
  assert.equal(r.body.code, "project_changed");
  assert.equal(r.body.localPassed, undefined);
});

test("review still checks the saved brief with no parts supplied and when a caller supplies a subset", skip, async () => {
  const home = tmpDir();
  const root = await copyFixture("blinky2", home);
  await fake!.set({ drc: [CLEAN_DRC], erc: [CLEAN_ERC] });
  const intent = { brief: "Two resistors and a driver", requiredParts: [{ ref: "U1" }, { ref: "R1", value: "560k" }] };
  const saved = await call(home, "save_design_intent", { path: root, intent });
  assert.ok(saved.body.saved);
  for (const extra of [{}, { requiredParts: [{ ref: "R1" }] }]) {
    const review = await call(home, "review_kicad_project", { path: root, ...extra });
    assert.equal(review.body.localPassed, false);
    assert.equal(review.body.checks.passed, true);
    assert.equal(review.body.intent.revision, saved.body.revision);
    assert.equal(review.body.requirements.checked, 2);
    assert.deepEqual(review.body.requirements.issues.map((i: { reason: string }) => i.reason).sort(), ["missing_part", "value_mismatch"]);
  }
});

test("contract checks distinguish absent, violated, manual and satisfied requirements", skip, async () => {
  const home = tmpDir();
  const root = await copyFixture("blinky2", home);
  await fake!.set({ drc: [CLEAN_DRC], erc: [CLEAN_ERC] });
  const verify = async (extra = {}) => (await call(home, "verify_design_contract", { path: root, ...extra })).body;
  assert.equal((await verify()).passed, null);
  assert.equal((await verify({ requiredParts: [{ ref: "R1" }] })).passed, true);
  assert.equal((await verify({ requiredParts: [{ ref: "R404" }] })).passed, false);
  const saved = await call(home, "save_design_intent", { path: root, intent: {
    brief: "Indicator", requiredParts: [{ ref: "R1" }], constraints: ["Keep the LED visible"],
  } });
  assert.ok(saved.body.saved);
  const v = await verify();
  assert.equal(v.automatedPassed, true);
  assert.equal(v.passed, null);
  assert.deepEqual(v.manual, ["Keep the LED visible"]);
});
test("comparison uses one brief across candidates and refuses duplicate paths", skip, async () => {
  const home = tmpDir();
  const a = await copyFixture("blinky2", home);
  const b = await copyFixture("blinky2", path.join(home, "copy"));
  await fake!.set({ drc: [CLEAN_DRC], erc: [CLEAN_ERC] });
  const compare = async (paths: string[]) => (await call(home, "compare_designs", { paths, requiredParts: [{ ref: "R1" }] })).body;
  assert.equal((await compare([a, a])).code, "duplicate_candidate");
  const result = await compare([a, b]);
  assert.deepEqual(result.candidates.map((c: Body) => c.passed), [true, true]);
  assert.equal(result.deltas[1].uniqueLengthMm, 0);
  assert.equal(result.deltas[1].opens, 0);
});
