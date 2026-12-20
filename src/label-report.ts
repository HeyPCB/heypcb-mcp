/** Evidence for one local silk edit. No file is published by this module. */
import { promises as fs } from "node:fs";
import path from "node:path";
import { readCsv, CPL_HEADER } from "./assembly.ts";
import { reviewSavedLabel } from "./board-edit.ts";
import { boardFacts } from "./board-facts.ts";
import { parseHeads, readBoard, sha256 } from "./board-scan.ts";
import type { CheckReport, Finding } from "./kicad-cli.ts";
import { refusal, RefusalError } from "./refusal.ts";
import { pathInside } from "./safe-path.ts";
import { find, value } from "./sexpr.ts";

type Label = Awaited<ReturnType<typeof reviewSavedLabel>>;
type Plot = { path: string; data: Buffer };
type Comparison = {
  counts: CheckReport["counts"]; baseline?: CheckReport["counts"]; added?: number; gone?: number;
  firstAdded?: Finding[]; firstGone?: Finding[]; byType: Record<string, number>;
};

function fail(why: string): never {
  throw new RefusalError(refusal("export_publish_failed", why, "Inspect the inputs and plot settings. For a plain export omit labelReportDir.", { written: false }));
}

// Match KiCad's absolute, metric, circular-pen line records by geometry.
// Aperture numbers, creation times and stroke ordering can change on replot.
function strokes(plots: Plot[], side: "Top" | "Bot") {
  const silk = plots.filter(p => p.data.subarray(0, 2048).includes("TF.FileFunction,Legend," + side));
  if (silk.length !== 1) fail("Expected one KiCad legend plot with a file-function attribute.");
  const text = silk[0].data.toString("ascii");
  const format = /%FSLAX\d(\d)Y\d(\d)\*%/.exec(text);
  if (!format || format[1] !== format[2] || !text.includes("%MOMM*%")) fail("Unsupported Gerber units or coordinates.");
  const scale = 10 ** Number(format[1]);
  const widths = new Map<string, number>();
  const paths = new Map<string, { count: number; coords: number[]; width: number }>();
  let pen = 0, previous: number[] | undefined, linear = true, dark = true;
  for (const row of text.split(/\r?\n/)) {
    const aperture = /^%ADD(\d+)C,([\d.]+)\*%$/.exec(row);
    if (aperture) widths.set(aperture[1], Number(aperture[2]));
    const select = /^D(\d+)\*$/.exec(row);
    if (select) pen = widths.get(select[1]) ?? 0;
    if (/^G0[123]\*$/.test(row)) linear = row === "G01*";
    if (row === "%LPD*%" || row === "%LPC*%") dark = row === "%LPD*%";
    const point = /^X(-?\d+)Y(-?\d+)(?:I-?\d+J-?\d+)?D0([123])\*$/.exec(row);
    if (!point) continue;
    const next = [Number(point[1]) / scale, -Number(point[2]) / scale];
    if (previous && pen && linear && dark && point[3] === "1") {
      const coords = [...previous, ...next];
      const key = [pen, ...coords].join(",");
      const entry = paths.get(key) ?? { count: 0, coords, width: pen };
      entry.count++;
      paths.set(key, entry);
    }
    previous = next;
  }
  return { paths, file: silk[0].path };
}

export function silkEvidence(before: Plot[], after: Plot[], label: Pick<Label, "box" | "layer" | "thicknessMm">, origin: number[]) {
  const side = label.layer === "F.SilkS" ? "Top" : "Bot";
  const original = strokes(before, side);
  const current = strokes(after, side);
  for (const [key, old] of original.paths) {
    const now = current.paths.get(key);
    if (!now || now.count < old.count) fail("The new legend plot lost existing linework.");
    now.count -= old.count;
  }
  let added = 0;
  const { x1, x2, y1, y2 } = label.box;
  for (const { coords, width, count } of current.paths.values()) {
    if (!count) continue;
    for (const i of [0, 2]) {
      const x = coords[i] + origin[0], y = coords[i + 1] + origin[1];
      if (!(Math.abs(width - label.thicknessMm) <= 0.00001 && x >= x1 - 0.001 && x <= x2 + 0.001 && y >= y1 - 0.001 && y <= y2 + 0.001)) {
        fail("New Gerber strokes disagree with the saved label position or width.");
      }
    }
    added += count;
  }
  if (!added) fail("No new label strokes in the plotted silkscreen.");
  return { file: current.file, added };
}

// Re-read the actual output bytes. A BOM row can name many parts, while
// a placement row must name one. The placement list can omit unplaced parts.
export function countAssembly(data: Buffer, skip: ReadonlySet<string>, kind: "bom" | "cpl") {
  const refs = new Set<string>();
  const [head, ...rows] = readCsv(data.toString("utf8"));
  const bom = kind === "bom";
  const columns = bom ? ["Comment", "Designator", "Footprint", "Quantity"] : CPL_HEADER;
  if (!head || columns.some((key, i) => head[i] !== key)) fail("Unexpected assembly CSV header.");
  for (const row of rows) {
    if (row.length !== head.length) fail("Unexpected assembly CSV row width.");
    const names = bom ? row[1].split(",") : [row[0]];
    for (const name of names) {
      const ref = name.trim();
      if (!ref || refs.has(ref)) fail("Could not verify distinct assembly references in the exported CSV.");
      if (skip.has(ref)) fail("The assembly export includes a board DNP reference.");
      refs.add(ref);
    }
  }
  return refs.size;
}

// Receipts are optional, untrusted metadata. Only quote a few public fields
// when the receipt names the exact original PCB and hash.
async function attribution(root: string, file: string, hash: string) {
  const p = await pathInside(root, ".heypcb/source.json");
  const st = await fs.lstat(p).catch(() => null);
  if (!st?.isFile() || st.size > 4 * 1024 ** 2) return null;
  const data = await fs.readFile(p, "utf8").then(s => JSON.parse(s)).catch(() => null);
  if (!Array.isArray(data?.files) || !data.files.some((f: { path?: string; sha256?: string }) => f?.path === file && f.sha256 === hash)) return null;
  const take = (v: unknown) => typeof v === "string" && /^[a-z\d./_ +()-]{1,160}$/i.test(v) ? v : "unknown";
  return { worldId: take(data.worldId), owner: take(data.source?.owner), revision: take(data.source?.commit), licence: take(data.licence) };
}

export async function inspectLabel(source: string, saved: string, oldHash: string, newHash: string) {
  const original = await readBoard(source), edited = await readBoard(saved);
  if (original.sha256 !== oldHash || edited.sha256 !== newHash) fail("The board changed during label inspection.");
  const label = await reviewSavedLabel(original, edited);
  const facts = boardFacts(edited);
  if (!facts.outline.edgeItems) fail("A label report requires a board outline.");
  const setup = parseHeads(edited, new Set(["setup"]))[0]?.node;
  const plot = setup && find(setup, "pcbplotparams");
  const aux = setup && find(setup, "aux_axis_origin");
  const origin = plot && value(find(plot, "useauxorigin")) === "yes" && aux ? [Number(aux[1]), Number(aux[2])] : [0, 0];
  return {
    source: await attribution(original.root, path.basename(source), oldHash), oldHash, newHash, label, origin,
    dimensions: facts.outline, layers: facts.copperLayers.count, footprints: facts.footprints.total, nets: facts.nets.count,
  };
}

type Inspection = Awaited<ReturnType<typeof inspectLabel>>;
export function labelReport(info: Inspection, gerber: ReturnType<typeof silkEvidence> & ReturnType<typeof compareFabrication>, assembly: { bom: number; cpl: number; dnp: string[] },
  checks: { drc: Comparison; erc: Comparison }, version: string) {
  const { source, dimensions, label } = info;
  const code = (s: string) => "`" + s.replace(/[`\r\n\x00-\x1f]/g, " ") + "`";
  const row = (name: string, check: Comparison) => [
    "### " + name,
    "Original errors / warnings " + check.baseline!.errors + " / " + check.baseline!.warnings +
      ". Edited errors / warnings " + check.counts.errors + " / " + check.counts.warnings + ".",
    "Finding comparison recorded " + check.added + " added and " + check.gone + " removed. Review differences before drawing conclusions.",
    ...(check.counts.parity === undefined ? [] : ["Edited parity findings " + check.counts.parity + ". Unconnected items " + check.counts.unconnected + "."]),
    "Leading categories on the edited project include " + (Object.entries(check.byType).slice(0, 6).map(([type, count]) => code(type) + " (" + count + ")").join(", ") || "none") + ".",
    ...([["Added", check.firstAdded], ["Absent on edited run", check.firstGone]] as const).flatMap(([tag, findings]) =>
      (findings ?? []).map(f => "- " + tag + " " + code(f.type) + " " + code(f.message.slice(0, 200)) + " " + code(f.where[0]?.text ?? ""))),
  ].join("\n");
  return [
    "# Silkscreen edit review",
    "Engineering review required. This export does not establish fabrication readiness.",
    source ? "Circuit World " + code(source.worldId) + " · " + code(source.owner) + " · revision " + code(source.revision) + " · licence " + code(source.licence) + " (checkout receipt)." :
      "Local baseline. No matching checkout receipt to identify the upstream revision or licence.",
    "Outline " + dimensions.widthMm + " × " + dimensions.heightMm + " mm · " + info.layers + " copper layers · " + info.footprints + " footprints · " + info.nets + " nets.",
    "## Saved edit",
    "One centered " + code(label.text) + " on " + code(label.layer) + " at (" + label.x + ", " + label.y + ") mm, height " + label.sizeMm + " mm, stroke " + label.thicknessMm + " mm. Rechecked against the original outline and obstacles." +
      (label.marginMm === null ? "" : " Measured margin " + label.marginMm + " mm.") + (label.notJudged ? " Some drawings could not be assessed. Inspect the render." : ""),
    "Minimum measured gaps in mm by obstacle type · " + Object.entries(label.clearanceMmByKind).map(([kind, gap]) => kind + " " + gap).join(" · ") + ".",
    "Removing this " + label.insertedBytes + "-byte insertion restores every original PCB byte, including the saved fills.",
    "The Gerber comparison found " + gerber.added + " new line strokes within the label box in " + code(gerber.file) + " at the saved stroke width.",
    "The " + gerber.copperPlots + " copper plots and " + gerber.drillFiles + (gerber.drillFiles === 1 ? " drill file" : " drill files") + " match the original after removing creation timestamps. Outstanding electrical findings still need engineering review.",
    "Read back " + assembly.bom + " BOM references and " + assembly.cpl + " placements. Both CSVs exclude all " + assembly.dnp.length +
      " PCB DNP references" + (assembly.dnp.length ? " including " + assembly.dnp.slice(0, 20).map(code).join(", ") : "") + ".",
    "## Fresh KiCad " + code(version) + " checks on both projects with stored fills",
    row("DRC with schematic parity", checks.drc), row("ERC", checks.erc),
    "## PCB SHA-256 rechecked after export",
    "Original " + code(info.oldHash), "Edited " + code(info.newHash), "",
  ].join("\n\n");
}

/** Compare every plotted copper and drill stream, ignoring only the
 * creation metadata that KiCad writes on each separate CLI invocation. */
export function compareFabrication(before: Plot[], after: Plot[]) {
  function index(files: Plot[]) {
    const layers = new Map<string, string>();
    let copper = 0, drills = 0;
    for (const { path, data } of files) {
      const drill = data.subarray(0, 3).toString("ascii") === "M48";
      if (!drill && !data.subarray(0, 2048).includes("TF.FileFunction,Copper,")) continue;
      const stream = data.toString("latin1").replace(/^(?:G04 Created by KiCad .* date |%TF\.CreationDate,|G04 #@! TF\.CreationDate,|; DRILL file (?:KiCad .*|\{KiCad [^}\r\n]+\}) date |; #@! TF\.CreationDate,).*$/gm, "");
      layers.set(path, sha256(Buffer.from(stream, "latin1")));
      if (drill) drills++;
      else copper++;
    }
    return { layers, copper, drills };
  }
  const a = index(before), b = index(after);
  if (!a.copper || !a.drills || a.layers.size !== b.layers.size ||
    [...a.layers].some(([name, hash]) => b.layers.get(name) !== hash)) {
    fail("Expected matching KiCad copper and drill streams on both versions.");
  }
  return { copperPlots: b.copper, drillFiles: b.drills };
}
