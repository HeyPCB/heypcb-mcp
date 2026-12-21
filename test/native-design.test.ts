import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { CredentialStore } from "../src/credentials.ts";
import { Auth } from "../src/auth.ts";
import { callLocalTool } from "../src/local-tools.ts";
import { BOARD_TOOLS } from "../src/board-tools.ts";
import { decodeNets } from "../src/native-netlist.ts";
import { checkTargets } from "../src/design-intent.ts";
import { geometry, type Edge } from "../src/native-geometry.ts";
import { planPath } from "../src/native-route.ts";
import { resolveSymbol } from "../src/native-schematic.ts";
import { measure, passive } from "../src/native-simulation.ts";
import { tmpDir, copyFixture } from "./helpers.ts";

function context(home: string) {
  const r = loadConfig({});
  assert.ok(r.ok);
  return {
    config: r.config,
    auth: new Auth(r.config, new CredentialStore(path.join(home, ".config", "heypcb", "c.json"))),
    home,
  };
}

const names = [
  "save_design_intent",
  "create_schematic_local",
  "inspect_geometry_local",
  "route_nets_local",
  "simulate_circuit_local",
];
const intent = { brief: "Indicator", requiredParts: [{ ref: "R1", value: "56k", pads: [{ pad: "1", net: "VIN" }] }] };
test("native tools are strict offline tools and reject unknown input before touching files", async () => {
  const home = tmpDir();
  for (const name of names) {
    const t = BOARD_TOOLS.find((t) => t.name === name)!;
    assert.equal(t.annotations?.openWorldHint, false);
    assert.equal(t.inputSchema.additionalProperties, false);
    const v = await callLocalTool(context(home), name, { path: home, unrecognized: "value" });
    assert.equal(v.structuredContent?.code, "bad_arguments");
  }
  assert.deepEqual(await fs.readdir(home), []);
});

test("read, save, idempotent repeat and compare-and-swap preserve the original intent", async () => {
  const home = tmpDir(),
    dir = path.join(home, "new");
  const call = async (args: Record<string, unknown>) =>
    (await callLocalTool(context(home), names[0], { path: dir, ...args })).structuredContent!;
  const first = await call({ intent });
  assert.equal(first.saved, true);
  assert.equal((await call({ intent })).revision, first.revision);
  const updated = { ...intent, brief: "New requirement" };
  assert.equal((await call({ intent: updated })).code, "intent_changed");
  assert.deepEqual((await call({})).intent, intent);
  assert.equal((await call({ intent: updated, expectedRevision: first.revision })).saved, true);
  assert.equal((await call({ intent, expectedRevision: first.revision })).code, "intent_changed");
  assert.deepEqual((await call({})).intent, updated);
  await fs.writeFile(path.join(dir, ".heypcb", "design-intent.json"), "{}");
  assert.equal((await call({})).code, "invalid_intent");
});
test("checklists refuse duplicate requirements, empty performance windows and linked storage", async () => {
  const home = tmpDir(),
    dir = path.join(home, "circuit");
  await fs.mkdir(dir);
  const call = async (change: object) =>
    (await callLocalTool(context(home), names[0], { path: dir, intent: { ...intent, ...change } })).structuredContent!;
  assert.equal((await call({ requiredParts: [...intent.requiredParts, ...intent.requiredParts] })).code, "duplicate_reference");
  assert.equal((await call({ performance: [{ net: "V", metric: "maxV", min: 0, toMs: 2, fromMs: 2 }] })).code, "invalid_measurement_target");
  assert.throws(() => checkTargets([{ net: "V", metric: "minV" }]));
  if (process.platform !== "win32") {
    await fs.symlink(home, path.join(dir, ".heypcb"), "dir");
    assert.equal((await call({})).code, "unsafe_intent");
  }
});
test("a new schematic cannot overwrite existing work or accept a traversing project name", async () => {
  const home = tmpDir(),
    dir = await copyFixture("blinky2", home);
  const create = async (name: string) => (await callLocalTool(context(home), names[1], { path: dir, name })).structuredContent!;
  assert.equal((await create("../blinky")).code, "bad_arguments");
  assert.equal((await create("blinky")).code, "folder_not_empty");
});
test("library aliases inherit electrical pins, reject unresolvable and cyclic aliases", () => {
  const lib = new Map([
    ["A", '(symbol "A" (symbol "A_1_1" (pin passive line (at -5 0 0) (number "1"))))'],
    ["B", '(symbol "B" (extends "A") (property "Value" "B"))'],
  ]);
  const result = resolveSymbol("Device:B", lib);
  assert.deepEqual(result.pins, [{ pad: "1", x: -5, y: 0, angle: 0 }]);
  assert.match(result.raw, /B_1_1/);
  assert.throws(() => resolveSymbol("Device:Missing", lib));
  lib.set("A", '(symbol "A" (extends "B"))');
  assert.throws(() => resolveSymbol("Device:B", lib));
});
test("a library netlist must map one electrical pin to one net", () => {
  const one = '(net (name "A") (node (ref "R1") (pin "1")))';
  const text = (more: string) => '(export (components (comp (ref "R1")(value "10k"))) (nets ' + one + more + "))";
  assert.equal(decodeNets(text("")).parts.get("R1")?.pins.get("1"), "A");
  assert.throws(() => decodeNets(text(one.replace('"A"', '"B"'))));
});
test("geometry uses actual back-side coordinates, pad angles, both net formats and courtyard", () => {
  const g = geometry(`(kicad_pcb (net 7 "µV")
    (footprint "R" (layer "B.Cu")(at 4 5 90)(property "Reference" "R1")
     (fp_rect (start -2 -1)(end 2 1)(layer "B.CrtYd"))
     (pad "1" smd rect (at 1 0 90)(size 2 1)(layers "B.Cu")(net 7 "µV"))
     (pad "2" smd rect (at -1 0 90)(size 2 1)(layers "B.Cu")(net "GND"))))`);
  assert.deepEqual(
    g.parts[0].pads.map((p) => [p.net, ...p.at]),
    [
      ["µV", 4, 4],
      ["GND", 4, 6],
    ],
  );
  assert.deepEqual(g.parts[0].courtyard, { x1: 3, y1: 3, x2: 5, y2: 7 });
  assert.equal(g.parts[0].pads[0].bounds.x1, 3.5);
});
test("geometry reports omissions and checks a centered placement box", async () => {
  const home = tmpDir(),
    dir = await copyFixture("blinky2", home);
  const z = (
    await callLocalTool(context(home), names[2], {
      path: dir,
      refs: ["R1", "D404"],
      probe: { x: 100, y: 100, width: 200, height: 200 },
    })
  ).structuredContent!;
  assert.equal(z.total, 1);
  assert.deepEqual(z.missingRefs, ["D404"]);
  assert.equal((z.probe as { clearOfBoxes: boolean }).clearOfBoxes, false);
});
const edges: Edge[] = [
  [
    [0, 0],
    [20, 0],
  ],
  [
    [20, 0],
    [20, 20],
  ],
  [
    [20, 20],
    [0, 20],
  ],
  [
    [0, 20],
    [0, 0],
  ],
];
test("router detours around copper and refuses a sealed corridor or off-board target", () => {
  const opts = { net: "signal", grid: 0.2, layer: "F.Cu", width: 0.25, clearance: 0.25 };
  const wall = {
    id: "1",
    net: "other",
    layers: ["F.Cu"],
    points: [],
    pad: true,
    radius: 0,
    bounds: { x1: 8, x2: 12, y1: 8, y2: 12 },
  };
  const r = planPath([3, 10], [17, 10], edges, [wall], opts);
  assert.ok(r && r.some((p) => p[1] < 8 || p[1] > 12));
  assert.deepEqual(planPath([3, 10], [17, 10], edges, [wall], { ...opts, layer: "B.Cu" }), [
    [3, 10],
    [17, 10],
  ]);
  wall.bounds.y1 = 0;
  wall.bounds.y2 = 20;
  assert.equal(planPath([3, 10], [17, 10], edges, [wall], opts), null);
  assert.equal(planPath([3, 10], [21, 10], edges, [], opts), null);
});
test("component values are parsed numerically and cannot provide simulator commands", () => {
  assert.equal(passive("1M", "R"), 1e6);
  assert.equal(passive("4k7", "R"), 4700);
  assert.equal(passive("10m", "R"), 0.01);
  assert.equal(passive("1F", "C"), 1);
  assert.ok(Math.abs(passive("100nF", "C")! - 1e-7) < 1e-12);
  assert.equal(passive("1k\n.control", "R"), null);
  assert.equal(passive("1kΩ", "C"), null);
});
test("measurements interpolate threshold crossings, weight time and refuse to invent a period", () => {
  const rows = [
    [0, 0],
    [1, 5],
    [2, 5],
    [3, 0],
    [4, 0],
    [5, 5],
    [6, 5],
    [7, 0],
    [8, 0],
  ];
  const m = measure(rows, 1, 2.5, 0, 8);
  assert.equal(m.frequencyHz, 250);
  assert.equal(m.dutyPercent, 50);
  assert.equal(m.meanV, 2.5);
  assert.equal(measure(rows, 1, 2.5, 0, 4).frequencyHz, null);
  assert.equal(measure(rows, 1, 2.5, 3, 4).maxV, 0);
  assert.throws(() => measure(rows, 1, 2.5, 9, 10));
});
test("model paths and device names reject raw SPICE and relative path syntax", async () => {
  const home = tmpDir();
  const result = await callLocalTool(context(home), names[4], {
    path: home,
    ground: "GND",
    supplies: [{ net: "IN", volts: 5 }],
    stopMs: 1,
    probes: ["IN"],
    devices: [{ kind: "subcircuit", name: "timer", ref: "U1", pins: ["1", "2"], modelFile: "../project.lib" }],
  });
  assert.equal(result.structuredContent?.code, "bad_arguments");
});
