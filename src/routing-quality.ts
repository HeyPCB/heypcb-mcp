/** Trace geometry independent of the layout tool. Straight segments are
 * projected onto their supporting line on KiCad's integer nanometre grid. */
import { z } from "zod";
import { readBoard, scanTop } from "./board-scan.ts";
import { find, parse, value } from "./sexpr.ts";
import { field, localTool, stop, validated } from "./design-intent.ts";
import { projectFiles } from "./kicad-local.ts";
import { okResult } from "./refusal.ts";
import type { BoardToolContext } from "./board-tools.ts";
import { layerOf, point, arcPoints } from "./board-model.ts";

const request = z.strictObject({
  path: z.string().min(1),
  nets: z.array(field).min(1).max(128).optional(),
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(128).optional(),
});
export const QUALITY_TOOL = localTool(
  "evaluate_routing_quality",
  "Measure trace geometry",
  "Measure track length, same-net collinear overlap, widths, bends, vias and arcs by net on any saved KiCad PCB. Optional nets filter. No score or DRC verdict.",
  request,
  true,
);
const mm = (x: number) => Math.round(x * 1e6) / 1e6;
const nm = (v: number) => Math.round(v * 1e6);
function gcd(a: number, b: number): number {
  return b ? gcd(b, a % b) : a;
}
const initial = () => ({
  segments: 0,
  arcs: 0,
  vias: 0,
  bends: 0,
  lengthMm: 0,
  overlapMm: 0,
  uniqueLengthMm: 0,
  minWidthMm: null as number | null,
});
type Measures = ReturnType<typeof initial>;
export function routingQuality(text: string, filter?: string[]) {
  const top = scanTop(text);
  if (top.head !== "kicad_pcb") stop("invalid_board", "Expected a saved KiCad board.");
  const ids = new Map<string, string>();
  const selected = filter ? new Set(filter) : null;
  const rows = new Map<string, Measures>();
  const lines = new Map<string, { ranges: [number, number][]; row: Measures; factor: number }>();
  const ends = new Map<string, { axis: string; count: number; row: Measures }>();
  const get = (t: { start: number; end: number }) => parse(text.slice(t.start, t.end));
  for (const t of top.nodes)
    if (t.head === "net") {
      const n = get(t);
      if (value(n, 2)) ids.set(value(n)!, value(n, 2)!);
    }
  const layers = new Set<string>();
  for (const t of top.nodes) {
    if (!["segment", "arc", "via"].includes(t.head)) continue;
    const n = get(t),
      tag = find(n, "net"),
      id = value(tag) ?? "";
    const net = value(tag, 2) ?? ids.get(id) ?? id;
    if (selected && !selected.has(net)) continue;
    const row = rows.get(net) ?? initial();
    rows.set(net, row);
    if (t.head === "via") {
      row.vias++;
      continue;
    }
    const layer = layerOf(n),
      width = Number(value(find(n, "width")));
    const a = point(find(n, "start")),
      b = point(find(n, "end"));
    if (!layer || !a || !b || !Number.isFinite(width) || width <= 0)
      stop("invalid_track", "Incomplete track geometry.");
    layers.add(layer);
    row.minWidthMm = Math.min(width, row.minWidthMm ?? width);
    if (t.head === "arc") {
      const m = point(find(n, "mid"));
      if (!m) stop("invalid_track", "Missing arc midpoint.");
      const pts = arcPoints(a, m, b);
      row.arcs++;
      for (let i = 1; i < pts.length; i++)
        row.lengthMm += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
      continue;
    }
    row.segments++;
    const [x, y] = a.map(nm),
      [u, v] = b.map(nm);
    if (![x, y, u, v].every(Number.isSafeInteger)) stop("invalid_track", "Invalid track coordinates.");
    const g = gcd(Math.abs(u - x), Math.abs(v - y));
    if (!g) continue;
    const sign = u < x || (u === x && v < y) ? -1 : 1;
    const dx = ((u - x) / g) * sign,
      dy = ((v - y) / g) * sign;
    const axis = dx + "," + dy;
    row.lengthMm += Math.hypot(u - x, v - y) / 1e6;
    for (const p of [
      [x, y],
      [u, v],
    ]) {
      const key = JSON.stringify([net, layer, ...p]);
      const prior = ends.get(key);
      if (!prior) ends.set(key, { axis, count: 1, row });
      else {
        prior.count++;
        if (prior.axis !== axis) prior.axis = "turn";
      }
    }
    const intercept = BigInt(dx) * BigInt(y) - BigInt(dy) * BigInt(x);
    const key = JSON.stringify([net, layer, axis, String(intercept)]);
    const lo = dx ? x : y,
      hi = dx ? u : v;
    let line = lines.get(key);
    if (!line) {
      line = { ranges: [], row, factor: Math.hypot(dx, dy) / Math.abs(dx || dy) / 1e6 };
      lines.set(key, line);
    }
    line.ranges.push([Math.min(lo, hi), Math.max(lo, hi)]);
  }
  for (const { axis, count, row } of ends.values()) if (count === 2 && axis === "turn") row.bends++;
  for (const { ranges, row, factor } of lines.values()) {
    let end = -Infinity;
    for (const [lo, hi] of ranges.sort((a, b) => a[0] - b[0])) {
      row.overlapMm += Math.max(0, Math.min(hi, end) - lo) * factor;
      end = Math.max(end, hi);
    }
  }
  const total = initial();
  function finish(r: Measures) {
    return { ...r, lengthMm: mm(r.lengthMm), overlapMm: mm(r.overlapMm), uniqueLengthMm: mm(r.lengthMm - r.overlapMm) };
  }
  const nets = Array.from(rows, ([net, r]) => {
    for (const k of ["lengthMm", "overlapMm", "segments", "arcs", "vias", "bends"] as const) total[k] += r[k];
    if (r.minWidthMm !== null) total.minWidthMm = Math.min(r.minWidthMm, total.minWidthMm ?? r.minWidthMm);
    return { net, ...finish(r) };
  }).sort((a, b) => b.overlapMm - a.overlapMm || b.lengthMm - a.lengthMm);
  return {
    total: finish(total),
    layers: [...layers].sort(),
    nets,
    withoutTracks: filter?.filter((name) => !rows.has(name)) ?? [],
  };
}
export async function evaluateRouting(ctx: BoardToolContext, args: unknown) {
  const a = validated(request, args),
    p = await projectFiles(a.path, ctx.home);
  if (!p.board) stop("board_missing", "Select a PCB.");
  const b = await readBoard(p.board);
  const { nets, ...summary } = routingQuality(b.buf.toString(), a.nets);
  const offset = a.offset ?? 0,
    end = offset + (a.limit ?? 40);
  return okResult({
    boardSha256: b.sha256,
    ...summary,
    netCount: nets.length,
    nets: nets.slice(offset, end),
    nextOffset: end < nets.length ? end : null,
    note: "Only routed track objects and vias. Arc lengths are sampled. Overlap counts repeated straight centerlines on one net and layer. Bends count direction changes at two straight endpoints. Check connectivity, clearance, planes and electrical performance separately.",
  });
}
