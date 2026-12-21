import { test } from "node:test";
import assert from "node:assert/strict";
import { boardOfBytes } from "../src/board-scan.ts";
import { prepareQuery } from "../src/board-lookup.ts";
import { routingQuality } from "../src/routing-quality.ts";
import { corners } from "../src/tolerance.ts";
import { testLimits, verdict } from "../src/design-verification.ts";
import { BOARD_TOOLS } from "../src/board-tools.ts";
import { LOCAL_NOTE } from "../src/server.ts";

const line = (x: number, y: number, u: number, v: number, n = "X", l = "F.Cu", w = 0.3) =>
  "(segment(start " + x + " " + y + ")(end " + u + " " + v + ")(width " + w + ')(layer "' + l + '")(net "' + n + '"))';
const pcb = (...s: string[]) => "(kicad_pcb (version 20260101)" + s.join("") + ")";

test("default instructions leave design decisions open and tools have strict schemas", () => {
  assert.ok(LOCAL_NOTE.length < 800);
  assert.doesNotMatch(LOCAL_NOTE, /→|call .*first|build_board|create_schematic_local/);
  for (const k of [
    "verify_design_contract",
    "compare_designs",
    "simulate_tolerances",
    "evaluate_routing_quality",
    "lookup_board_part",
  ]) {
    const tool = BOARD_TOOLS.find((t) => t.name === k)!;
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.equal(tool.annotations!.openWorldHint, k === "lookup_board_part");
  }
});
test("overlap counts each repeated part of a centerline even with different widths and direction", () => {
  const q = routingQuality(
    pcb(
      line(0, 0, 5, 0),
      line(3, 0, 1, 0),
      line(2, 0, 8, 0, "X", "F.Cu", 0.4),
      line(0, 0, 3, 0, "X", "B.Cu"),
      line(0, 0, 2, 0, "Y"),
    ),
  );
  assert.equal(q.total.overlapMm, 5);
  assert.equal(q.total.uniqueLengthMm, 13);
  assert.equal(q.total.lengthMm, 18);
  assert.equal(q.nets[0].net, "X");
});
test("diagonal overlap on fine coordinates is separate from a parallel trace", () => {
  const q = routingQuality(pcb(line(-4, -4, 0, 0), line(-1, -1, -3, -3), line(-4, -3.999999, 0, 0.000001)));
  assert.equal(q.total.overlapMm, 2.828427);
});
test("legacy net codes, actual bends, sampled arcs, via and missing filter", () => {
  const q = routingQuality(
    pcb(
      '(net 7 "SIG")',
      line(0, 0, 1, 0, "7"),
      line(1, 0, 1, 1, "7"),
      "(via(at 1 1)(size 0.6)(net 7))",
      '(arc(start 1 1)(mid 2 2)(end 3 1)(width .25)(layer "F.Cu")(net 7))',
    ),
    ["SIG", "absent"],
  );
  assert.deepEqual(q.withoutTracks, ["absent"]);
  assert.equal(q.total.vias, 1);
  assert.equal(q.total.bends, 1);
  assert.equal(q.total.arcs, 1);
  assert.equal(q.total.minWidthMm, 0.25);
  assert.ok(q.total.lengthMm > 5 && q.total.lengthMm < 5.15);
});
test("unknown evidence never passes a contract and a measured fault wins over missing evidence", () => {
  assert.equal(verdict([]), null);
  assert.equal(verdict([null, true]), null);
  assert.equal(verdict([false, null]), false);
  const q = routingQuality(pcb());
  const t = testLimits({ minTrackWidthMm: 0.3, widthMm: 20, trackLayers: ["F.Cu"] }, q.total, q.layers, null, null, 0);
  assert.ok(t.length === 3 && t.every((x) => x.passed === null));
});
test("limits distinguish shape, layers, width, warnings, length and overlaps", () => {
  const q = routingQuality(pcb(line(0, 0, 1, 0), line(0, 0, 1, 0)));
  const t = testLimits(
    { minTrackWidthMm: 0.3, widthMm: 25, maxOverlapMm: 0, maxWarnings: 0, trackLayers: ["B.Cu"], maxLengthMm: 1 },
    q.total,
    q.layers,
    25.01,
    20,
    1,
  );
  assert.deepEqual(
    t.filter((x) => !x.passed).map((x) => x.name),
    ["maxOverlapMm", "maxWarnings", "trackLayers"],
  );
});
test("corner sweep covers the nominal case and all independent sign combinations", () => {
  const pair = [
    { ref: "R1", percent: 5 },
    { ref: "C1", percent: 20 },
  ];
  assert.deepEqual(
    corners(pair).map((v) => Object.fromEntries(v)),
    [{}, { R1: 0.95, C1: 0.8 }, { R1: 1.05, C1: 0.8 }, { R1: 0.95, C1: 1.2 }, { R1: 1.05, C1: 1.2 }],
  );
  assert.throws(() => corners([...pair, pair[0]]), /duplicate_reference/);
});
const fp =
  '(footprint "Example:Two"(layer "F.Cu")(at 42 33 90)(property "Reference" "R1")(property "Value" "1k")(property "MPN" "ABC123")(pad "1" smd rect(at 1 2 90)(size 2 1)(layers "F.Cu")(net "private"))(pad "2" smd rect(at -1 2 180)(size 2 1)(layers "F.Cu")))';
const query = (s: string, kind: "part" | "model" = "model") =>
  prepareQuery(boardOfBytes("example.kicad_pcb", Buffer.from(pcb(s))), { path: "unused", ref: "R1", kind });
test("API search uses the MPN or footprint-frame pad boxes, excluding project data", () => {
  assert.deepEqual(query(fp, "part"), { tool: "search_parts", args: { query: "ABC123" } });
  const q = query(fp);
  assert.ok(q.tool === "find_part_model");
  assert.deepEqual(
    q.args.pads.map((p) => [p.number, p.x, p.y, p.w, p.h, p.layer]),
    [
      ["1", 1, 2, 2, 1, "top"],
      ["2", -1, 2, 1, 2, "top"],
    ],
  );
  assert.doesNotMatch(JSON.stringify(q), /private|ABC123|unused/);
  const back = query(fp.replaceAll("F.Cu", "B.Cu"));
  assert.ok(back.tool === "find_part_model");
  assert.equal(back.args.pads[0].y, -2);
  assert.equal(back.args.pads[0].layer, "top");
});
test("model matching refuses ambiguous, missing or unsupported lands", () => {
  assert.throws(() => query(fp + fp), /ambiguous_reference/);
  assert.throws(() => query(fp.replace("R1", "R2")), /ambiguous_reference/);
  assert.throws(() => query(fp.replace("smd rect", "smd custom")), /unsupported_land/);
});
