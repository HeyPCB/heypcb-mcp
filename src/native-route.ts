/** Additive single-layer routing. KiCad, not the grid, decides whether a
 * candidate is acceptable. Never remove old tracks or reserialize the PCB. */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { boxOf, type Pt } from "./board-model.ts";
import { fmtNum, quote, sha256 } from "./board-scan.ts";
import type { BoardToolContext } from "./board-tools.ts";
import { field, localTool, stop, validated } from "./design-intent.ts";
import { geometry, inside, onLayer, type Edge, type Obstacle } from "./native-geometry.ts";
import { inspect, improves, prepareLocalEdit, saveLocalEdit, type Inspection } from "./repair-local.ts";
import { okResult } from "./refusal.ts";

const request = z.strictObject({
  path: z.string().min(1),
  nets: z.array(field).min(1).max(16).describe("Exact net names in routing order."),
  layer: z.enum(["F.Cu", "B.Cu"]).optional(),
  widthMm: z.number().min(0.1).max(5).optional(),
  clearanceMm: z.number().min(0.1).max(5).optional(),
  gridMm: z.number().min(0.1).max(0.5).optional(),
  applyRevision: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional()
    .describe("Repeat the preview arguments plus its revision to save."),
});
export const ROUTE_TOOL = localTool(
  "route_nets_local",
  "Route selected open nets",
  "Preview additive tracks on one outer layer in KiCad 10. Defaults F.Cu, width 0.25, clearance 0.25 and grid 0.2 mm. No rip-up or vias. Repeat with applyRevision to back up and write only after DRC improves.",
  request,
  false,
  true,
);

function distance([x, y]: Pt, [a, b]: Pt, [c, d]: Pt) {
  const u = c - a,
    v = d - b;
  const t = Math.max(0, Math.min(1, ((x - a) * u + (y - b) * v) / (u * u + v * v || 1)));
  return Math.hypot(x - a - t * u, y - b - t * v);
}

type Entry = [number, number];
class Queue {
  items: Entry[] = [];
  push(x: Entry) {
    const q = this.items;
    let i = q.length;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (q[parent][0] <= x[0]) break;
      q[i] = q[parent];
      i = parent;
    }
    q[i] = x;
  }
  pop() {
    const q = this.items;
    const value = q[0],
      last = q.pop()!;
    if (q.length) {
      let i = 0;
      while (2 * i + 1 < q.length) {
        let next = 2 * i + 1;
        if (next + 1 < q.length && q[next + 1][0] < q[next][0]) next++;
        if (q[next][0] >= last[0]) break;
        q[i] = q[next];
        i = next;
      }
      q[i] = last;
    }
    return value[1];
  }
}
type Options = { net: string; layer: string; grid: number; width: number; clearance: number };
const length = (a: Pt, b: Pt) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const mm = (v: number) => Math.round(v * 1e6) / 1e6;

// A bounded A* search around the airwire. Rasterize obstacle extents once.
// The lattice goes through both endpoints so there is no off-grid snap.
export function planPath(start: Pt, finish: Pt, edges: Edge[], copper: Obstacle[], options: Options): Pt[] | null {
  const { grid, net, layer, width, clearance } = options;
  const axis = (a: number, b: number) => {
    const lo = Math.min(a, b),
      hi = Math.max(a, b);
    const extra = Math.ceil(10 / grid);
    const steps = Math.ceil((hi - lo) / grid - 1e-8);
    if (steps > 3000) stop("route_limit", "This span is too large for the grid.");

    const values = Array.from({ length: 2 * extra + steps + 1 }, (_, i) => {
      const j = i - extra;
      return mm(j >= steps ? hi + (j - steps) * grid : lo + j * grid);
    });
    return { values, a: a <= b ? extra : extra + steps, b: a <= b ? extra + steps : extra };
  };
  const x = axis(start[0], finish[0]),
    y = axis(start[1], finish[1]);
  const w = x.values.length,
    h = y.values.length;
  if (w * h > 450000 || edges.length + copper.length > 50000)
    stop("route_limit", "Routing window too large.", "Use a coarser grid or a smaller local repair.");
  const first = y.a * w + x.a,
    last = y.b * w + x.b;
  if (first === last || !inside(start, edges) || !inside(finish, edges)) return null;
  const blocked = new Uint8Array(w * h);
  const pt = (i: number): Pt => [x.values[i % w], y.values[Math.floor(i / w)]];
  let budget = 5_000_000;
  const mark = (a: Pt, b: Pt, r: number, box = false) => {
    const bx = boxOf([a, b], r);
    if (bx.x2 < x.values[0] || bx.x1 > x.values[w - 1] || bx.y2 < y.values[0] || bx.y1 > y.values[h - 1]) return;
    const u = x.values.findIndex((v) => v >= bx.x1),
      v = y.values.findIndex((v) => v >= bx.y1);
    for (let j = v; j < h && y.values[j] <= bx.y2; j++)
      for (let i = u; i < w && x.values[i] <= bx.x2; i++) {
        if (--budget < 0) stop("route_limit", "Too much copper in this search window.");
        if (box || distance(pt(j * w + i), a, b) <= r) blocked[j * w + i] = 1;
      }
  };
  for (const [a, b] of edges) mark(a, b, width / 2 + Math.max(0.5, clearance) + grid * 0.71);
  for (const o of copper) {
    if (o.net === net || !onLayer(o.layers, layer)) continue;
    const pad = width / 2 + clearance + o.radius;
    if (o.pad) mark([o.bounds.x1, o.bounds.y1], [o.bounds.x2, o.bounds.y2], pad, true);
    else
      for (let i = 0; i < Math.max(1, o.points.length - 1); i++)
        mark(o.points[i], o.points[i + 1] ?? o.points[i], pad + grid * 0.1);
  }
  if (blocked[first] || blocked[last]) return null;
  const dist = new Float64Array(w * h).fill(Infinity),
    prev = new Int32Array(w * h).fill(-1);
  const q = new Queue();
  dist[first] = 0;
  q.push([0, first]);
  while (q.items.length) {
    const i = q.pop();
    if (i === last) break;
    if (blocked[i]) continue;
    blocked[i] = 2;
    const at = pt(i);
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++) {
        const j = i + dx + w * dy;
        if (j < 0 || j >= w * h || (i % w) + dx < 0 || (i % w) + dx >= w || blocked[j]) continue;
        const b = pt(j);
        if (
          dx &&
          dy &&
          (blocked[i + dx] === 1 ||
            blocked[i + w * dy] === 1 ||
            Math.abs(Math.abs(b[0] - at[0]) - Math.abs(b[1] - at[1])) > 0.0000011)
        )
          continue;
        const cost = dist[i] + length(at, b) + (prev[i] !== -1 && i - prev[i] !== j - i ? grid * 1.5 : 0);
        if (cost >= dist[j]) continue;
        dist[j] = cost;
        prev[j] = i;
        q.push([cost + length(b, finish), j]);
      }
  }
  if (prev[last] === -1) return null;
  const points = [pt(last)];
  for (let i = last; i !== first; ) {
    const j = prev[i];
    if (j === first || i - j !== j - prev[j]) points.push(pt(j));
    i = j;
  }
  return points.reverse();
}

const counts = ({ errors, warnings, opens }: Inspection) => ({ errors, warnings, opens });
export async function routeNets(ctx: BoardToolContext, args: unknown, signal?: AbortSignal) {
  const a = validated(request, args);
  const { layer = "F.Cu", widthMm: width = 0.25, clearanceMm: clearance = 0.25, gridMm: grid = 0.2 } = a;
  const { loc, files, cli } = await prepareLocalEdit(ctx, a.path);
  const g = geometry(files.text);
  const before = await inspect(cli, loc.stem, files, signal);
  const selected = new Set(a.nets);
  const rows = g.obstacles.filter((o) => o.id);
  const ids = new Map(rows.map((o) => [o.id, o]));
  if (ids.size !== rows.length) stop("ambiguous_items", "Copper item identifiers are duplicated.");
  const routes: { net: string; points: Pt[] }[] = [];
  const evidence: Inspection["issues"] = [];
  for (const net of selected) {
    if (!rows.some((o) => o.net === net)) stop("unknown_net", "No copper or pad on " + net);
    for (const issue of before.issues) {
      if (issue.type !== "unconnected_items" || issue.ids.length !== 2) continue;
      const [s, t] = issue.ids.map((id) => ids.get(id));
      if (!s || !t || s.net !== net || t.net !== net) continue;
      if (!onLayer(s.layers, layer) || !onLayer(t.layers, layer))
        stop("layer_mismatch", "Both endpoints of " + net + " must be on " + layer + ".");
      if (routes.length >= 32) stop("route_limit", "At most 32 connections can be routed per call.");
      signal?.throwIfAborted();
      const tips = (o: Obstacle) => [o.points[0], o.points[o.points.length - 1]];
      const [start, end] = tips(s)
        .flatMap((u) => tips(t).map((v) => [u, v]))
        .sort(([x, y], [u, v]) => length(x, y) - length(u, v))[0];
      const points = planPath(start, end, g.edges, g.obstacles, { net, layer, width, clearance, grid });
      if (!points)
        stop(
          "no_route",
          "No safe path found for " + net + " on " + layer + ".",
          "Change the layer, grid or placement. Original board unchanged.",
        );
      for (let i = 1; i < points.length; i++) {
        const span = [points[i - 1], points[i]];
        g.obstacles.push({ id: "", net, points: span, radius: width / 2, layers: [layer], bounds: boxOf(span, width / 2) });
      }
      evidence.push(issue);
      routes.push({ net, points });
    }
  }
  const untouched = a.nets.filter((n) => !routes.some((r) => r.net === n));
  if (
    untouched.length &&
    before.issues.some(
      (row) => row.type === "unconnected_items" && row.ids.some((id) => untouched.includes(ids.get(id)?.net ?? "")),
    )
  )
    stop("unsupported_endpoints", "A connection lacks a supported pair of endpoints.", "Route this connection in KiCad.");
  if (!routes.length) {
    if (a.applyRevision) stop("route_stale", "The proposed connections are no longer open.");
    return okResult({
      written: false,
      routes,
      untouched,
      before: counts(before),
      note: "No routable airwires found for these nets in DRC.",
    });
  }
  const revision = sha256(Buffer.from(JSON.stringify([files.revision, a.nets, layer, width, clearance, grid, routes])));
  if (a.applyRevision && revision !== a.applyRevision)
    stop("route_stale", "Board, rules, settings or route changed.", "Preview again without applyRevision.");
  const xy = (p: Pt) => p.map((x) => fmtNum(x)).join(" ");
  const added = routes
    .flatMap(({ net, points }) =>
      points
        .slice(1)
        .map(
          (b, i) =>
            "\t(segment (start " +
            xy(points[i]) +
            ") (end " +
            xy(b) +
            ") (width " +
            fmtNum(width) +
            ") (layer " +
            quote(layer) +
            ") (net " +
            quote(net) +
            ') (uuid "' +
            randomUUID() +
            '"))\n',
        ),
    )
    .join("");
  const text = files.text.slice(0, g.end - 1) + added + files.text.slice(g.end - 1);
  const updated = { ...files, text };
  const after = await inspect(cli, loc.stem, updated, signal);
  const ok = (r: Inspection) => r.opens < before.opens && improves(before, r, [{ kind: "route", evidence }]);
  if (!ok(after))
    stop("route_rejected", "KiCad rejected the proposed change.", "Try a different routing order, width or layer.", {
      written: false,
      before: counts(before),
      after: counts(after),
      issues: after.issues.slice(0, 8),
    });
  // Never ship stale pours. Check the exact candidate without refilling too.
  const stored = await inspect(cli, loc.stem, updated, signal, false);
  if (!ok(stored))
    stop(
      "stored_fill_conflict",
      "Stored fills do not pass the same checks.",
      "Refill and save in KiCad or choose another layer.",
    );
  const backup = a.applyRevision ? await saveLocalEdit(ctx, loc, cli, files, text, signal) : undefined;
  return okResult({
    revision,
    written: !!backup,
    backup,
    layer,
    widthMm: width,
    clearanceMm: clearance,
    gridMm: grid,
    routes,
    untouched,
    before: counts(before),
    after: counts(after),
    stored: counts(stored),
    note: "Only the listed airwires were targeted. Run review_kicad_project for full connectivity, parity and intent.",
  });
}
