/** Transient simulation from an actual KiCad netlist. No user decks, command
 * blocks, init scripts or interpolated CAD names. Only a server operator can
 * enable external subcircuits, by providing a separate trusted model folder. */
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { promisify } from "node:util";
import { z } from "zod";
import { field, localTool, stop, target, checkTargets, readIntent, validated, type Target } from "./design-intent.ts";
import type { BoardToolContext } from "./board-tools.ts";
import { inputsOf, projectFiles } from "./kicad-local.ts";
import { findKicadCli } from "./kicad-cli.ts";
import { netlist } from "./native-netlist.ts";
import { sha256 } from "./board-scan.ts";
import { okResult } from "./refusal.ts";
import { sheetFiles } from "./sexpr.ts";

const id = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,79}$/);
const pins = z.array(field).min(2).max(128);
const device = z.discriminatedUnion("kind", [
  z.strictObject({
    ref: field,
    kind: z.literal("subcircuit"),
    modelFile: z.string().regex(/^[A-Za-z0-9_-]+\.(?:lib|cir|mod)$/i),
    name: id,
    pins: pins.describe("KiCad pin numbers in SPICE subcircuit port order."),
  }),
  z.strictObject({
    ref: field,
    kind: z.literal("diode"),
    anode: field,
    cathode: field,
    saturationA: z.number().positive().optional(),
    emission: z.number().positive().optional(),
    seriesOhm: z.number().nonnegative().optional(),
  }),
  z.strictObject({ ref: field, kind: z.literal("link"), closed: z.boolean() }),
  z.strictObject({ ref: field, kind: z.literal("switch"), closeMs: z.number().nonnegative(), openMs: z.number().positive() }),
  z.strictObject({ ref: field, kind: z.literal("omit"), reason: field }),
]);
export const simulationRequest = z.strictObject({
  path: z.string().min(1),
  ground: field,
  supplies: z
    .array(z.strictObject({ net: field, volts: z.number().min(-1000).max(1000), riseMs: z.number().nonnegative().optional() }))
    .min(1)
    .max(16),
  devices: z
    .array(device)
    .max(256)
    .optional()
    .describe("Explicit bindings for all non-RLC components, including connectors to omit."),
  loads: z
    .array(z.strictObject({ net: field, ohms: z.number().positive().optional(), pF: z.number().positive().optional() }))
    .max(16)
    .optional(),
  stopMs: z.number().positive().max(60000),
  stepMs: z.number().positive().optional(),
  thresholdV: z.number().optional().describe("Output crossing threshold. Defaults to half the first supply."),
  probes: z.array(field).min(1).max(16),
  targets: z.array(target).max(64).optional().describe("Additional pass/fail limits. All saved performance limits also apply."),
});
type Input = z.infer<typeof simulationRequest>;
export const SIMULATION_TOOL = localTool(
  "simulate_circuit_local",
  "Simulate a KiCad circuit",
  "Export a single KiCad sheet, bind RLC parts and explicit devices, run a bounded ngspice transient and check performance targets. Uses trusted subcircuits only from HEYPCB_SPICE_MODELS. Returns samples and measured limits, never a hardware guarantee.",
  simulationRequest,
  true,
);

export function passive(value: string, kind: string) {
  const m = /^(\d+(?:\.\d*)?|\.\d+)\s*(meg|[fpnuµμmkgtRrM]?)(\d*)\s*(Ω|ohms?|F|H)?$/i.exec(value.trim());
  if (
    !m ||
    (m[3] && m[1].includes(".")) ||
    (m[4] && (kind === "C" ? m[4].toUpperCase() !== "F" : kind === "L" ? m[4].toUpperCase() !== "H" : /^[fh]$/i.test(m[4])))
  )
    return null;
  const factors: Record<string, number> = {
    f: 1e-15,
    p: 1e-12,
    n: 1e-9,
    u: 1e-6,
    µ: 1e-6,
    μ: 1e-6,
    m: 0.001,
    k: 1e3,
    meg: 1e6,
    g: 1e9,
    t: 1e12,
    r: 1,
    "": 1,
  };
  const f = m[2] === "F" && kind === "C" && !m[3] && !m[4] ? 1 : m[2] === "M" ? 1e6 : factors[m[2].toLowerCase()];
  const n = Number(m[1] + (m[3] ? "." + m[3] : "")) * f;
  return Number.isFinite(n) && n > 0 ? n : null;
}

async function trusted(file: string, dir: string) {
  const base = process.env.HEYPCB_SPICE_MODELS;
  if (!base || !path.isAbsolute(base))
    stop(
      "models_disabled",
      "No trusted model directory configured.",
      "Set HEYPCB_SPICE_MODELS at server launch to a separate folder of reviewed, self-contained libraries.",
    );
  const src = path.join(base, file);
  const st = await fs.lstat(src).catch(() => null);
  if (!st?.isFile() || st.size > 2 * 1024 * 1024 || st.nlink !== 1)
    stop("model_missing", "Expected an ordinary model file in HEYPCB_SPICE_MODELS.");
  const buf = await fs.readFile(src);
  const text = buf.toString();
  for (const line of text.split(/[\r\n]/)) {
    const l = line.trim();
    if (l.startsWith("*")) continue;
    if (/^\.(?!(?:model|subckt|ends|param|func)\b)/i.test(l) || /[\x00\x1a`]|\b(?:file|code_model)\s*=/i.test(l))
      stop(
        "unsafe_model",
        "Model includes a directive outside the supported subset.",
        "Use a trusted standalone .subckt library without includes or commands.",
      );
  }
  if (!/^\s*\.subckt\s+/im.test(text)) stop("invalid_model", "Missing subcircuit.");
  const digest = sha256(buf);
  const safe = "model-" + digest + ".lib";
  await fs.writeFile(path.join(dir, safe), buf);
  const names = [...text.matchAll(/^\s*\.subckt\s+(\S+)/gim)].map((m) => m[1].toLowerCase());
  return { file, digest, safe, names };
}

async function makeDeck(a: Input, exported: Awaited<ReturnType<typeof netlist>>, dir: string, probes: string[], scale: ReadonlyMap<string, number>) {
  const nodes = new Map<string, string>();
  for (const name of exported.names) nodes.set(name, name === a.ground ? "0" : "n" + (nodes.size + 1));
  const node = (n: string) =>
    nodes.get(n) ?? stop("unknown_net", "Unknown net " + n, "Use exact KiCad names including the sheet path.");
  node(a.ground);
  if (probes.includes(a.ground)) stop("invalid_probe", "Probe a node relative to ground.");
  const lines = ["HeyPCB transient", ".options method=gear reltol=0.0005"];
  const devices = new Map((a.devices ?? []).map((d) => [d.ref, d]));
  if (devices.size !== (a.devices ?? []).length) stop("duplicate_model", "Bind every reference at most once.");
  const models = new Map<string, Awaited<ReturnType<typeof trusted>>>();
  const omissions: { ref: string; reason: string }[] = [];
  for (const ref of scale.keys()) {
    if (!exported.parts.has(ref) || !/^[RCL]\d+$/.test(ref) || devices.has(ref))
      stop("unsupported_variation", "Vary an automatically bound R, C or L present in the KiCad netlist. Check " + ref);
  }
  let i = 0;
  for (const [ref, p] of exported.parts) {
    i++;
    const d = devices.get(ref);
    devices.delete(ref);
    const pin = (k: string) => node(p.pins.get(k) ?? stop("unknown_pin", "Missing pin " + ref + "." + k));
    const two = () => {
      if (p.pins.size !== 2) stop("pin_count", ref + " requires two pins.");
      return pin("1") + " " + pin("2");
    };
    if (d?.kind === "omit") {
      omissions.push({ ref, reason: d.reason });
      continue;
    }
    if (!d && !p.pins.size) {
      omissions.push({ ref, reason: "No electrical pins" });
      continue;
    }
    if (!d) {
      if (!/^[RCL]\d+$/.test(ref))
        stop("model_required", "No binding for " + ref, "Supply an explicit device or omit it with a reason.");
      const n = passive(p.value, ref[0]);
      if (n === null)
        stop("invalid_passive", "Cannot interpret " + ref + " value.", "Use a positive numeric value with engineering units.");
      const scaled = n * (scale.get(ref) ?? 1);
      if (!Number.isFinite(scaled) || scaled <= 0) stop("invalid_passive", "Out of range value on " + ref);
      lines.push(ref[0] + i + " " + two() + " " + scaled);
    } else if (d.kind === "subcircuit") {
      if (!models.has(d.modelFile)) {
        if (models.size >= 8) stop("model_limit", "Use up to eight libraries.");
        const m = await trusted(d.modelFile, dir);
        models.set(d.modelFile, m);
        lines.push(".include " + m.safe);
      }
      if (!models.get(d.modelFile)!.names.includes(d.name.toLowerCase()))
        stop("model_missing", "Subcircuit " + d.name + " is absent from the selected library.");
      if ([...p.pins.keys()].some((k) => !d.pins.includes(k))) stop("incomplete_model", "Port map omits a pin of " + ref);
      lines.push("X" + i + " " + d.pins.map(pin).join(" ") + " " + d.name);
    } else if (d.kind === "diode") {
      if (d.anode === d.cathode || p.pins.size !== 2) stop("pin_count", "Specify two distinct diode pins.");
      lines.push(
        "D" + i + " " + pin(d.anode) + " " + pin(d.cathode) + " led" + i,
        ".model led" + i + " D(Is=" + (d.saturationA ?? 1e-14) + " N=" + (d.emission ?? 1) + " Rs=" + (d.seriesOhm ?? 0) + ")",
      );
    } else if (d.kind === "link") lines.push("Rj" + i + " " + two() + (d.closed ? " 0.02" : " 1e10"));
    else {
      if (d.closeMs >= d.openMs || d.openMs >= a.stopMs)
        stop("invalid_switch", "Switch events must be ordered and inside the run.");
      const dt = Math.min(0.01, (d.openMs - d.closeMs) / 10, (a.stopMs - d.openMs) / 2);
      lines.push(
        "Vb" +
          i +
          " b" +
          i +
          " 0 PWL(" +
          (d.closeMs ? "0 0 " : "") +
          d.closeMs +
          "m 0 " +
          (d.closeMs + dt) +
          "m 5 " +
          d.openMs +
          "m 5 " +
          (d.openMs + dt) +
          "m 0)",
        "S" + i + " " + two() + " b" + i + " 0 sw" + i,
        ".model sw" + i + " sw(Ron=0.1 Roff=1e10 Vt=2.5 Vh=0.1)",
      );
    }
  }
  if (devices.size) stop("unknown_device", "Unknown reference " + devices.keys().next().value);
  const sources = new Set([a.ground]);
  for (const s of a.supplies) {
    if (sources.has(s.net) || (s.riseMs ?? 0) >= a.stopMs)
      stop("invalid_supply", "Supplies must drive distinct non-ground nodes within the run.");
    lines.push(
      "Vs" + sources.size + " " + node(s.net) + " 0 " + (s.riseMs ? "PWL(0 0 " + s.riseMs + "m " + s.volts + ")" : s.volts),
    );
    sources.add(s.net);
  }
  for (const l of a.loads ?? []) {
    if (!l.pF && !l.ohms) stop("invalid_load", "Specify ohms, pF or both.");
    i++;
    if (l.ohms) lines.push("Rl" + i + " " + node(l.net) + " 0 " + l.ohms);
    if (l.pF) lines.push("Cl" + i + " " + node(l.net) + " 0 " + l.pF + "p");
  }
  const step = a.stepMs ?? a.stopMs / 10000;
  if (a.stopMs / step > 100000 || a.stopMs / step < 10) stop("step_limit", "Choose between 10 and 100000 time steps.");
  const vars = probes.map((p) => "v(" + node(p) + ")").join(" ");
  lines.push(
    ".save " + vars,
    ".tran " + step + "m " + a.stopMs + "m 0 " + step + "m",
    ".control",
    "run",
    "set wr_singlescale",
    "set wr_vecnames",
    "wrdata voltages.dat " + vars,
    "quit",
    ".endc",
    ".end",
  );
  await fs.writeFile(path.join(dir, "transient.cir"), lines.join("\n") + "\n");
  return { omissions, models: [...models.values()].map((m) => ({ file: m.file, sha256: m.digest })), stepMs: step };
}

export function measure(rows: number[][], col: number, threshold: number, fromMs: number, toMs: number) {
  let minV = Infinity,
    maxV = -Infinity,
    area = 0,
    duration = 0,
    high = 0;
  const edges: { time: number; high: number }[] = [];
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1],
      b = rows[i];
    const start = Math.max(fromMs, a[0]),
      end = Math.min(toMs, b[0]);
    if (end <= start) continue;
    const interp = (t: number) => a[col] + ((b[col] - a[col]) * (t - a[0])) / (b[0] - a[0]);
    const x = interp(start),
      y = interp(end);
    minV = Math.min(minV, x, y);
    maxV = Math.max(maxV, x, y);
    const dt = end - start;
    duration += dt;
    area += ((x + y) * dt) / 2;
    if (x >= threshold !== y >= threshold) {
      const t = start + ((threshold - x) * dt) / (y - x);
      if (x < threshold) {
        edges.push({ time: t, high });
        high += end - t;
      } else high += t - start;
    } else if (x >= threshold) high += dt;
  }
  if (!duration) stop("empty_window", "No samples in the requested interval.");
  const first = edges[0],
    last = edges[edges.length - 1];
  const cycles = Math.max(0, edges.length - 1);
  return {
    minV,
    maxV,
    meanV: area / duration,
    cycles,
    frequencyHz: cycles ? (1000 * cycles) / (last.time - first.time) : null,
    dutyPercent: cycles ? (100 * (last.high - first.high)) / (last.time - first.time) : null,
  };
}

async function transient(dir: string, columns: number, stopMs: number, signal?: AbortSignal) {
  const bin = process.env.HEYPCB_NGSPICE || "ngspice";
  const result = await promisify(execFile)(bin, ["-n", "-b", "-D", "ngbehavior=ps", "transient.cir"], {
    cwd: dir,
    signal,
    timeout: 60000,
    killSignal: "SIGKILL",
    maxBuffer: 2 * 1024 * 1024,
    windowsHide: true,
    env: { PATH: process.env.PATH, HOME: dir, USERPROFILE: dir, SystemRoot: process.env.SystemRoot, LC_ALL: "C" },
  }).catch((e) =>
    stop(
      e.code === "ENOENT" ? "ngspice_missing" : "simulation_failed",
      "ngspice could not complete this transient.",
      "Install ngspice on PATH or configure HEYPCB_NGSPICE. Check the model and run limits.",
    ),
  );
  const output = result.stdout + "\n" + result.stderr;
  const file = path.join(dir, "voltages.dat");
  const st = await fs.stat(file).catch(() => null);
  const diagnostic = output
    .split(/[\r\n]/)
    .filter((s) => /warn|ignor|error|failed|abort|stepping completed/i.test(s))
    .map((s) => s.slice(0, 180))
    .slice(0, 20);
  if (!st || st.size > 48 * 1024 * 1024 || /aborted|^\s*(fatal|error)\b/im.test(output))
    stop("incomplete_simulation", "No reliable transient result.", "Inspect model bindings, warnings and time steps.", {
      diagnostic,
    });
  const lines = (await fs.readFile(file, "utf8")).trim().split("\n");
  if (!/^time\s/i.test(lines.shift()!.trim()) || !lines.length || lines.length > 350000)
    stop("bad_trace", "Missing time series or too many points.");
  let last = -1;
  const rows = lines.map((l) => {
    const ns = l.trim().split(/\s+/).map(Number);
    ns[0] *= 1000;
    if (ns.length !== columns + 1 || ns.some((x) => !Number.isFinite(x)) || ns[0] < last)
      stop("bad_trace", "Invalid simulator output.");
    last = ns[0];
    return ns;
  });
  if (last < stopMs * 0.999999 || rows.length < 2) stop("incomplete_simulation", "The trace ended early.");
  return { rows, diagnostic };
}

export async function runTransient(ctx: BoardToolContext, args: unknown, signal?: AbortSignal, scale: ReadonlyMap<string, number> = new Map()) {
  const a = validated(simulationRequest, args);
  const p = await projectFiles(a.path, ctx.home);
  if (!p.schematic) stop("sheet_missing", "Expected a root schematic.");
  const saved = await readIntent(p.root);
  const targets: Target[] = [...(saved?.intent.performance ?? []), ...(a.targets ?? [])];
  checkTargets(targets);
  if (targets.some((t) => (t.toMs ?? a.stopMs) > a.stopMs || (t.fromMs ?? 0) >= a.stopMs))
    stop("invalid_measurement_target", "A window exceeds stopMs.");
  const probes = [...new Set([...a.probes, ...targets.map((t) => t.net)])];
  if (probes.length > 16) stop("probe_limit", "Use at most 16 probe and target nodes together.");
  const cli = await findKicadCli();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "heypcb-spice-"));
  try {
    const before = await inputsOf("erc", p, false);
    const data = await fs.readFile(p.schematic);
    if (sheetFiles(data.toString()).length) stop("unsupported_hierarchy", "Use a standalone root sheet for local simulation.");
    const file = path.join(dir, p.stem + ".kicad_sch");
    await fs.writeFile(file, data);
    const exported = await netlist(cli, dir, file, signal);
    const bindings = await makeDeck(a, exported, dir, probes, scale);
    const { rows, diagnostic } = await transient(dir, probes.length, a.stopMs, signal);
    const threshold = a.thresholdV ?? a.supplies[0].volts / 2;
    const measurements = probes.map((net, i) => ({ net, ...measure(rows, i + 1, threshold, 0, a.stopMs) }));
    const checks = targets.map((t) => {
      const value = measure(rows, probes.indexOf(t.net) + 1, threshold, t.fromMs ?? 0, t.toMs ?? a.stopMs)[t.metric];
      return { ...t, value, passed: value !== null && value >= (t.min ?? -Infinity) && value <= (t.max ?? Infinity) };
    });
    if (
      JSON.stringify(before) !== JSON.stringify(await inputsOf("erc", p, false)) ||
      (await readIntent(p.root))?.revision !== saved?.revision
    )
      stop("project_changed", "The schematic or checklist changed while simulating.");
    const stride = Math.max(1, Math.ceil(rows.length / 200));
    return {
      schematicSha256: sha256(data),
      intentRevision: saved?.revision,
      bindings,
      thresholdV: threshold,
      measurements,
      checks,
      passed: checks.length ? checks.every((c) => c.passed) : null,
      warnings: diagnostic,
      columns: ["ms", ...probes],
      samples: rows.filter((_, i) => i % stride === 0 || i === rows.length - 1),
      note: "Nominal circuit simulation only. Samples decimated for display. Frequency and duty use complete rising-edge cycles. Inspect warnings and omissions before relying on results.",
    };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

export async function simulateCircuit(ctx: BoardToolContext, args: unknown, signal?: AbortSignal) {
  return okResult(await runTransient(ctx, args, signal));
}
