import assert from "node:assert/strict";
import { test } from "node:test";
import { boardOfBytes } from "../src/board-scan.ts";
import { inspectRequirements } from "../src/review-project.ts";

const footprint = (flags = "") => `(footprint "Lab:QFN"
  (property "Reference" "U1") (property "Value" "Motor µ") (attr smd ${flags})
  (pad "9" smd rect (layers "F.Cu") (net "VM"))
  (pad "10" smd rect (layers "F.Cu") (net 1 "GND")))`;
const pcb = (parts: string) => boardOfBytes("/project/drive.kicad_pcb", Buffer.from(`(kicad_pcb (version 20240108) ${parts})`));

test("required devices are independent of the saved netlist, on both net formats", () => {
  const board = pcb(footprint());
  const good = inspectRequirements(board, [{ ref: "U1", value: "Motor µ", footprint: "Lab:QFN", pads: [{ pad: "9", net: "VM" }, { pad: "10", net: "GND" }] }]);
  assert.equal(good.requirements.passed, true);
  assert.deepEqual(good.missingModelReferences.refs, ["U1"]);
  assert.equal(inspectRequirements(board, []).requirements.passed, null);
  const bad = inspectRequirements(board, [
    { ref: "U1", value: "Other", footprint: "Lab:Wrong", pads: [{ pad: "9", net: "GND" }, { pad: "11", net: "OUT" }] },
    { ref: "U2" },
  ]);
  assert.equal(bad.requirements.passed, false);
  assert.deepEqual(bad.requirements.issues.map(i => i.reason), ["value_mismatch", "footprint_mismatch", "net_mismatch", "missing_pad", "missing_part"]);
});

test("a duplicate, DNP or BOM-excluded part cannot satisfy a required device", () => {
  for (const [source, reason] of [[footprint()+footprint(), "duplicate_reference"], [footprint("dnp"), "do_not_populate"], [footprint("exclude_from_bom"), "excluded_from_bom"]]) {
    assert.equal(inspectRequirements(pcb(source), [{ ref: "U1" }]).requirements.issues[0].reason, reason);
  }
});
