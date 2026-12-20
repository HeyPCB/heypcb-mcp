import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { countAssembly, silkEvidence } from "../src/label-report.ts";
import { readBoard } from "../src/board-scan.ts";
import { reviewSavedLabel } from "../src/board-edit.ts";
import { copyFixture, tmpDir } from "./helpers.ts";

test("both filtered assembly CSVs must have unique refs and actually exclude DNP", () => {
  const bom = (body: string) => countAssembly(Buffer.from("Comment,Designator,Footprint,Quantity,MPN\n" + body), new Set(["D1"]), "bom");
  const cpl = (body: string) => countAssembly(Buffer.from("Designator,Mid X,Mid Y,Layer,Rotation,Value,Footprint\n" + body), new Set(["D1"]), "cpl");
  assert.equal(bom('"a\nb","R1,R2",0402,2,123\n'), 2);
  assert.equal(cpl("R1,0,0,Top,90,10k,0402\n"), 1);
  assert.throws(() => bom('red,"D2,D1",0603,2,x\n'));
  assert.throws(() => bom('red,"D2,D2",0603,2,x\n'));
  assert.throws(() => cpl("D1,0,0,Top,0,led,0603\n"));
  assert.throws(() => cpl("R1,0,0,Top,0,10k,0402\nR1,2,3,Top,0,10k,0402\n"));
  assert.throws(() => countAssembly(Buffer.from("other,Val\nR1,1K\n"), new Set(), "bom"));
});

test("compare actual silk geometry, honoring aperture renumbering, multiplicity, origin, side and width", () => {
  function plot(lines: number, tool = 10, width = 0.2) {
    const header = "%TF.FileFunction,Legend,Top*%\n%FSLAX46Y46*%\n%MOMM*%\n%ADD" + tool + "C," + width + "*%\nD" + tool + "*\n";
    return [{ path: "silk.gbr", data: Buffer.from(header + "X0Y0D02*\nX2000000Y-2000000D01*\n".repeat(lines)) }];
  }
  const label = { box: { x1: 10, x2: 12, y1: 20, y2: 22, widthMm: 2, heightMm: 2 }, layer: "F.SilkS", thicknessMm: 0.2 };
  const origin = [10, 20];
  assert.equal(silkEvidence(plot(1), plot(3, 15), label, origin).added, 2);
  assert.throws(() => silkEvidence(plot(1), plot(2), label, [0, 0]));
  assert.throws(() => silkEvidence(plot(1), plot(1), label, origin));
  assert.throws(() => silkEvidence(plot(0), plot(2, 10, 0.15), label, origin));
  assert.throws(() => silkEvidence(plot(2), plot(1), label, origin));
  assert.throws(() => silkEvidence(plot(1), plot(2), { ...label, layer: "B.SilkS" }, origin));
});

test("a changed PCB cannot pass the single insertion check by including the requested text", async () => {
  const file = path.join(await copyFixture("blinky10", tmpDir()), "blinky.kicad_pcb");
  const before = await readBoard(file);
  await fs.appendFile(file, "\n");
  await assert.rejects(reviewSavedLabel(before, await readBoard(file)), /single centered/);
});

test("copper and drill comparison accepts fresh timestamps but rejects changed commands and missing layers", async () => {
  const { compareFabrication } = await import("../src/label-report.ts");
  function stream(date: string, drill = "X1Y2", copper = "X1Y2D01*") {
    return [
      { path: "front.gbr", data: Buffer.from("%TF.FileFunction,Copper,L1,Top*%\n%TF.CreationDate," + date + "*%\n" + copper) },
      { path: "board.drl", data: Buffer.from("M48\n; DRILL file {KiCad 9.0.9} date " + date + "\n; #@! TF.CreationDate," + date + "\n" + drill) },
    ];
  }
  assert.deepEqual(compareFabrication(stream("today"), stream("tomorrow")), { copperPlots: 1, drillFiles: 1 });
  assert.throws(() => compareFabrication(stream("today"), stream("today", "X2Y2")));
  assert.throws(() => compareFabrication(stream("today"), stream("today", "X1Y2", "X1Y2D03*")));
  assert.throws(() => compareFabrication(stream("today"), stream("today").slice(1)));
});
