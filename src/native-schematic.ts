/** New single-sheet designs. Source symbols and land patterns come from the
 * installed libraries. An independently exported netlist must match every pin. */
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { scanTop, quote, fmtNum } from "./board-scan.ts";
import type { BoardToolContext } from "./board-tools.ts";
import { field, part, localTool, readIntent, validated, stop } from "./design-intent.ts";
import { findKicadCli, runCli } from "./kicad-cli.ts";
import { netlist } from "./native-netlist.ts";
import { okResult } from "./refusal.ts";
import { resolveTargetDir } from "./safe-path.ts";
import { find, findAll, parse, value } from "./sexpr.ts";

const request = z.strictObject({
  path: z.string().min(1).describe("New or empty project directory. May contain saved intent."),
  name: z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_-]{0,79}$/),
  parts: z
    .array(part)
    .min(1)
    .max(64)
    .optional()
    .describe(
      "ref, symbol, footprint, value and pads for every pin. Use ~ for intentionally open. Defaults to saved requiredParts.",
    ),
  powerNets: z
    .array(field)
    .max(16)
    .optional()
    .describe("External supply nets to mark with PWR_FLAG. Only declare actual inputs."),
});
export const SCHEMATIC_TOOL = localTool(
  "create_schematic_local",
  "Build a KiCad schematic",
  "Create a new editable single sheet from KiCad 10 library symbols, footprints and pad nets. Label-based placement, verified netlist and ERC report. Never replaces CAD files.",
  request,
);
const idPattern = /^([a-zA-Z0-9_+.-]+):([a-zA-Z0-9_+.,()~%-]+)$/;
function split(id: string) {
  const m = idPattern.exec(id);
  if (!m || m.slice(1).some((x) => x === "." || x === ".."))
    stop("bad_library_id", "Invalid library ID " + id, "Use Library:Item from the KiCad installation.");
  return m.slice(1);
}
async function libraryFile(category: "symbols" | "footprints", rel: string) {
  const env = process.env[category === "symbols" ? "KICAD10_SYMBOL_DIR" : "KICAD10_FOOTPRINT_DIR"];
  const roots = env
    ? [env]
    : [
        "/Applications/KiCad/KiCad.app/Contents/SharedSupport",
        "/usr/share/kicad",
        "/usr/local/share/kicad",
        path.join(process.env.ProgramFiles ?? "C:\\Program Files", "KiCad", "10.0", "share", "kicad"),
      ].map((r) => path.join(r, category));
  for (const dir of roots) {
    const file = path.join(dir, rel);
    const st = await fs.stat(file).catch(() => null);
    if (st?.isFile() && st.size <= 64 * 1024 * 1024) return fs.readFile(file, "utf8");
  }
  stop(
    "library_missing",
    "Could not resolve " + rel,
    "Install KiCad 10 libraries or configure KICAD10_SYMBOL_DIR and KICAD10_FOOTPRINT_DIR.",
  );
}
function children(s: string, head?: string) {
  return scanTop(s)
    .nodes.filter((x) => !head || x.head === head)
    .map((t) => s.slice(t.start, t.end));
}
function indexSymbols(raw: string) {
  const out = new Map<string, string>();
  for (const s of children(raw, "symbol")) {
    const m = /^\(symbol\s+"([^"]+)"/.exec(s);
    if (m) out.set(m[1], s);
  }
  return out;
}
// Preserve original quoted library syntax and merge overrides on aliases.
export function resolveSymbol(id: string, index: Map<string, string>) {
  const [, item] = split(id);
  const seen = new Set<string>();
  const gather = (key: string): Map<string, string> => {
    const raw = index.get(key);
    if (!raw || seen.has(key) || seen.size > 12) stop("symbol_missing", "No unambiguous library definition for " + id);
    seen.add(key);
    const parent = value(find(parse(raw), "extends"));
    const out = parent ? gather(parent) : new Map<string, string>();
    for (const s of children(raw)) {
      const n = parse(s),
        tag = String(n[0]);
      if (tag === "extends") continue;
      if (tag === "symbol") {
        const suffix = value(n)?.match(/_(\d+)_(\d+)$/);
        if (!suffix || Number(suffix[1]) > 1 || Number(suffix[2]) > 1)
          stop("unsupported_symbol", id + " needs multi-unit or alternate symbol placement.");
        out.set(tag + suffix[0], s.replace(/^\(symbol\s+"[^"]+"/, "(symbol " + quote(item + suffix[0])));
      } else out.set(tag + (tag === "property" ? value(n) : ""), s);
    }
    return out;
  };
  const raw = "(symbol " + quote(id) + "\n" + [...gather(item).values()].join("\n") + ")";
  const pins = findAll(parse(raw), "symbol")
    .flatMap((u) => findAll(u, "pin"))
    .map((p) => {
      const at = find(p, "at"),
        pad = value(find(p, "number"));
      if (!pad || !at || (find(p, "hide") && value(find(p, "hide")) !== "no"))
        stop("unsupported_pin", id + " has a hidden or incomplete pin.");
      const [x, y, angle] = [1, 2, 3].map((i) => Number(value(at, i)));
      if (!Number.isFinite(x + y) || ![0, 90, 180, 270].includes(angle))
        stop("unsupported_pin", id + " has invalid pin geometry.");
      return { pad, x, y, angle };
    });
  if (!pins.length || new Set(pins.map((p) => p.pad)).size !== pins.length)
    stop("unsupported_symbol", id + " requires a unique number per electrical pin.");
  return { raw, pins };
}
type Spec = {
  ref: string;
  symbol: string;
  footprint: string;
  value: string;
  pads: { pad: string; net: string }[];
  flag?: boolean;
};
const pt = (x: number, y: number) => fmtNum(x) + " " + fmtNum(y);
const uuid = () => '(uuid "' + randomUUID() + '")';
const font = "(font (size 1.27 1.27))";
const prop = (k: string, v: string, x: number, y: number, hide = false) =>
  "(property " + quote(k) + " " + quote(v) + " (at " + pt(x, y) + " 0) (effects " + font + (hide ? " (hide yes)" : "") + "))";
async function generate(name: string, specs: Spec[]) {
  const root = randomUUID(),
    libs = new Map<string, ReturnType<typeof resolveSymbol>>(),
    out: string[] = [];
  const footprints = new Map<string, Set<string>>();
  let last = "",
    index = new Map<string, string>();
  for (const id of [...new Set(specs.map((t) => t.symbol))].sort()) {
    const [lib] = split(id);
    if (last !== lib) {
      index = indexSymbols(await libraryFile("symbols", lib + ".kicad_sym"));
      last = lib;
    }
    libs.set(id, resolveSymbol(id, index));
  }
  for (const spec of specs) {
    const { symbol, footprint, ref } = spec;
    const { pins } = libs.get(symbol)!;
    const nets = new Map(spec.pads.map((t) => [t.pad, t.net]));
    if (nets.size !== pins.length || nets.size !== spec.pads.length || !pins.every((p) => nets.has(p.pad)))
      stop("pin_mismatch", ref + " must specify every pin once.", "Use the library pin numbers.", {
        pins: pins.map((p) => p.pad),
      });
    if (!spec.flag) {
      const [lib, item] = split(footprint);
      if (!footprints.has(footprint)) {
        const mod = parse(await libraryFile("footprints", path.join(lib + ".pretty", item + ".kicad_mod")));
        footprints.set(
          footprint,
          new Set(
            findAll(mod, "pad")
              .map((p) => value(p) ?? "")
              .filter(Boolean),
          ),
        );
      }
      const pads = footprints.get(footprint)!;
      if (pads.size !== pins.length || pins.some((p) => !pads.has(p.pad)))
        stop("footprint_mismatch", ref + " pin and footprint numbers differ.", "Select a matching package.", { pads: [...pads] });
    }
  }
  // Give each part its own grid cell. Leave space beyond the pin stubs for labels.
  const extent = specs.map((spec) => {
    const { pins } = libs.get(spec.symbol)!;
    const reach = (alongX: boolean) =>
      Math.max(
        ...pins.map((p) => {
          const net = spec.pads.find((t) => t.pad === p.pad)!.net;
          const label = (p.angle % 180 === 0) === alongX ? 6 + net.length * 1.5 : 2;
          return Math.abs(alongX ? p.x : p.y) + label;
        }),
      );
    return [Math.max(12, reach(true), spec.value.length * 0.88), Math.max(8, reach(false))];
  });
  // Pack rows by actual component size, reserving the title block and border.
  const layout = (w: number, h: number) => {
    let left = 15.24,
      top = 15.24,
      next = top;
    const placed = [];
    for (const [u, v] of extent) {
      const halfW = Math.ceil((u + 2.54) / 1.27) * 1.27;
      const halfH = Math.ceil((v + 5.08) / 1.27) * 1.27;
      if (left + 2 * halfW > w - 15) {
        left = 15.24;
        top = next;
      }
      if (left + 2 * halfW > w - 15 || top + 2 * halfH > h - 42) return null;
      placed.push([left + halfW, top + halfH + 2.54]);
      next = Math.max(next, top + 2 * halfH);
      left += 2 * halfW;
    }
    return placed;
  };
  const paper = (
    [
      [297, 210, "A4"],
      [420, 297, "A3"],
      [594, 420, "A2"],
      [841, 594, "A1"],
      [1189, 841, "A0"],
    ] as const
  ).find(([w, h]) => layout(w, h));
  if (!paper) stop("sheet_full", "This circuit does not fit one sheet.", "Use shorter labels or fewer parts.");
  const positions = layout(paper[0], paper[1])!;
  for (const [i, spec] of specs.entries()) {
    const { ref, symbol, footprint, value: v, flag } = spec;
    const [x, y] = positions[i];
    const { pins } = libs.get(symbol)!;
    const labelY = y - extent[i][1] - 3.81;
    out.push(
      "(symbol (lib_id " +
        quote(symbol) +
        ") (at " +
        pt(x, y) +
        " 0) (unit 1) (in_bom " +
        (flag ? "no" : "yes") +
        ") (on_board yes) " +
        uuid() +
        prop("Reference", ref, x, labelY, flag) +
        prop("Value", v, x, labelY + 2.54) +
        prop("Footprint", footprint, x, y, true) +
        pins.map((p) => "(pin " + quote(p.pad) + " " + uuid() + ")").join("") +
        "(instances (project " +
        quote(name) +
        " (path " +
        quote("/" + root) +
        " (reference " +
        quote(ref) +
        ") (unit 1)))))",
    );
    for (const pin of pins) {
      const net = spec.pads.find((t) => t.pad === pin.pad)!.net;
      const u = x + pin.x,
        w = y - pin.y;
      if (net === "~") {
        out.push("(no_connect (at " + pt(u, w) + ") " + uuid() + ")");
        continue;
      }
      const angle = (pin.angle + 180) % 360;
      const end = pt(u + 2.54 * Math.cos((angle * Math.PI) / 180), w - 2.54 * Math.sin((angle * Math.PI) / 180));
      out.push("(wire (pts (xy " + pt(u, w) + ")(xy " + end + "))(stroke(width 0)(type default))" + uuid() + ")");
      const local = net.startsWith("/");
      const align = angle === 180 || angle === 270 ? "right" : "left";
      out.push(
        "(" +
          (local ? "label " : "global_label ") +
          quote(local ? net.slice(1) : net) +
          (local ? "" : " (shape passive)") +
          " (at " +
          end +
          " " +
          angle +
          ") (effects " +
          (local ? font : "(font (size 1 1))") +
          " (justify " +
          align +
          (local ? " bottom" : "") +
          ")) " +
          uuid() +
          ")",
      );
    }
  }
  return (
    '(kicad_sch (version 20260306) (generator "heypcb") (uuid ' +
    quote(root) +
    ')(paper "' +
    paper[2] +
    '")(lib_symbols\n' +
    [...libs.values()].map((x) => x.raw).join("\n") +
    ")\n" +
    out.join("\n") +
    '\n(sheet_instances(path "/"(page "1"))))'
  );
}

export async function createSchematic(ctx: BoardToolContext, args: unknown, signal?: AbortSignal) {
  const a = validated(request, args);
  const root = await resolveTargetDir(a.path, ctx);
  const empty = async () => {
    if ((await fs.readdir(root)).some((f) => f !== ".heypcb"))
      stop(
        "folder_not_empty",
        "A new design needs an empty directory.",
        "Use a separate folder. An existing .heypcb checklist is fine.",
      );
  };
  await empty();
  const saved = await readIntent(root);
  const list = a.parts ?? saved?.intent.requiredParts;
  if (!list?.length || list.length > 64 || new Set(list.map((p) => p.ref)).size !== list.length)
    stop("missing_parts", "Supply 1 to 64 distinct parts or save them with save_design_intent.");
  const specs: Spec[] = list.map(({ ref, symbol, footprint, value, pads }) => {
    if (!/^[A-Za-z][A-Za-z0-9_]*\d+$/.test(ref) || !symbol || !footprint || !value || !pads)
      stop("incomplete_part", ref + " needs an annotated reference, symbol, value, footprint and pads.");
    return { ref, symbol, footprint, value, pads };
  });
  for (const [i, net] of [...new Set(a.powerNets)].entries()) {
    if (net === "~" || !specs.some((t) => t.pads.some((p) => p.net === net))) stop("unknown_net", "Invalid supply " + net);
    specs.push({
      ref: "#FLG" + (100 + i),
      value: "PWR_FLAG",
      symbol: "power:PWR_FLAG",
      footprint: "",
      pads: [{ pad: "1", net }],
      flag: true,
    });
  }
  for (const expected of saved?.intent.requiredParts ?? []) {
    const actual = specs.find((s) => s.ref === expected.ref);
    if (
      !actual ||
      (expected.value && expected.value !== actual.value) ||
      (expected.footprint && expected.footprint !== actual.footprint) ||
      (expected.symbol && expected.symbol !== actual.symbol) ||
      expected.pads?.some((p) => !actual.pads.some((q) => q.pad === p.pad && q.net === p.net))
    )
      stop(
        "intent_conflict",
        "The proposed schematic disagrees with the saved checklist at " + expected.ref,
        "Reconcile the design with its original requirements.",
      );
  }
  const cli = await findKicadCli();
  if (cli.major < 10) stop("kicad_too_old", "Schematic creation requires KiCad 10.");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "heypcb-sheet-"));
  try {
    const sch = a.name + ".kicad_sch",
      pro = a.name + ".kicad_pro";
    const src = path.join(dir, sch);
    const project = Buffer.from(
      JSON.stringify({ meta: { filename: pro, version: 1 }, board: { design_settings: { rules: {} } }, sheets: [] }, null, 2),
    );
    await fs.writeFile(path.join(dir, pro), project);
    await fs.writeFile(src, await generate(a.name, specs));
    const upgrade = await runCli(cli, ["sch", "upgrade", "--force", src], { cwd: dir, signal });
    if (upgrade.code !== 0)
      stop("sheet_invalid", "KiCad could not read the generated schematic.", "Check library versions and part names.");
    const exported = await netlist(cli, dir, src, signal);
    for (const spec of specs)
      if (!spec.flag) {
        const actual = exported.parts.get(spec.ref);
        if (!actual || actual.value !== spec.value || actual.footprint !== spec.footprint)
          stop("component_mismatch", "KiCad exported different fields for " + spec.ref);
        for (const { pad, net } of spec.pads) {
          const found = actual.pins.get(pad);
          if (net === "~" ? found && !found.startsWith("unconnected-") : net !== found)
            stop("net_mismatch", "Connection differs at " + spec.ref + "." + pad, "Check label spelling and pin stacking.", {
              expected: net,
              actual: found ?? null,
            });
        }
      }
    const report = path.join(dir, "erc.json");
    const r = await runCli(cli, ["sch", "erc", "--format", "json", "-o", report, src], { cwd: dir, signal });
    if (r.code !== 0) stop("erc_failed", "Could not run ERC on this sheet.");
    const findings = JSON.parse(await fs.readFile(report, "utf8")).sheets.flatMap((s: { violations: unknown[] }) => s.violations);
    const errors = findings.filter((f: { severity: string }) => f.severity === "error").length;
    const erc = { errors, warnings: findings.length - errors, findings: findings.slice(0, 15) };
    if (errors)
      stop("erc_rejected", "New schematic has ERC errors.", "Check pin roles and declare externally driven powerNets.", {
        written: false,
        erc,
      });
    await empty();
    if ((await fs.realpath(root)) !== root || saved?.revision !== (await readIntent(root))?.revision)
      stop("project_changed", "Folder or intent changed.");
    signal?.throwIfAborted();
    const target = path.join(root, sch);
    await fs.writeFile(target, await fs.readFile(src), { flag: "wx" });
    try {
      await fs.writeFile(path.join(root, pro), project, { flag: "wx" });
    } catch {
      stop("partial_write", "Schematic saved but project file could not be created.", "Open the saved sheet in KiCad.", {
        schematic: target,
        written: true,
      });
    }
    return okResult({
      schematic: target,
      project: path.join(root, pro),
      parts: list.length,
      nets: exported.names.size,
      netlistMatched: true,
      erc,
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
