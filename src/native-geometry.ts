/** Shared board-space geometry. All distances are mm. Footprints already
 * contain mirrored local coordinates. Pad rotation is absolute in the file. */
import { z } from "zod";
import { readBoard, scanTop } from "./board-scan.ts";
import {
  arcPoints,
  boxOf,
  layerOf,
  layersOf,
  num,
  placementOf,
  point,
  shapeRuns,
  toBoard,
  turnedBox,
  type Box,
  type Pt,
} from "./board-model.ts";
import { find, findAll, parse, value, type Node } from "./sexpr.ts";
import { field, localTool, stop, validated } from "./design-intent.ts";
import type { BoardToolContext } from "./board-tools.ts";
import { projectFiles } from "./kicad-local.ts";
import { okResult } from "./refusal.ts";

const query = z.strictObject({
  path: z.string().min(1),
  refs: z.array(field).min(1).max(128).optional(),
  net: field.optional(),
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(128).optional(),
  probe: z
    .strictObject({
      x: z.number(),
      y: z.number(),
      width: z.number().positive(),
      height: z.number().positive(),
      side: z.enum(["F.Cu", "B.Cu"]).optional(),
      clearance: z.number().nonnegative().optional(),
    })
    .optional()
    .describe("Optional centered rectangular placement to check against outline, courtyard and pad boxes, mm."),
});
export const GEOMETRY_TOOL = localTool(
  "inspect_geometry_local",
  "Measure saved board geometry",
  "Read absolute pad positions, sizes, drill, net, angle, layers, courtyard bounds, nearest component gaps and board bounds. Filter by refs or net. Probe an area for placement. Estimates only, run KiCad DRC.",
  query,
  true,
);

type Pad = { pad: string; net: string; at: Pt; size: Pt; angle: number; layers: string[]; drill: number | null; bounds: Box };
type Component = {
  ref: string;
  footprint: string;
  side: string;
  at: Pt;
  angle: number;
  pads: Pad[];
  courtyard: Box | null;
  bounds: Box;
};
export type Obstacle = { id: string; net: string; layers: string[]; points: Pt[]; radius: number; bounds: Box; pad?: boolean };
export type Edge = [Pt, Pt];

const str = (n: Node, k: string) => value(find(n, k)) ?? "";
const corners = (b: Box): Pt[] => [
  [b.x1, b.y1],
  [b.x2, b.y2],
];
export const gap = (a: Box, b: Box) => Math.hypot(Math.max(a.x1 - b.x2, b.x1 - a.x2, 0), Math.max(a.y1 - b.y2, b.y1 - a.y2, 0));
export const onLayer = (layers: string[], side: string) => layers.some((x) => x === side || x === "*.Cu" || x === "F&B.Cu");

export function inside([x, y]: Pt, edges: Edge[]) {
  let yes = false;
  for (const [[ax, ay], [bx, by]] of edges) if (ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) yes = !yes;
  return yes;
}

export function geometry(text: string) {
  const parts: Component[] = [],
    edges: Edge[] = [],
    obstacles: Obstacle[] = [];
  const netIds = new Map<string, string>();
  const scan = scanTop(text);
  if (scan.head !== "kicad_pcb") stop("invalid_board", "Expected a KiCad PCB.");
  const get = (x: { start: number; end: number }) => parse(text.slice(x.start, x.end));
  for (const t of scan.nodes)
    if (t.head === "net") {
      const n = get(t);
      if (value(n, 2)) netIds.set(value(n, 1)!, value(n, 2)!);
    }
  const net = (n: Node) => {
    const k = find(n, "net");
    const id = value(k) ?? "";
    return value(k, 2) ?? netIds.get(id) ?? id;
  };
  const addEdge = (runs: Pt[][] | null) => {
    for (const run of runs ?? []) for (let i = 1; i < run.length; i++) edges.push([run[i - 1], run[i]]);
  };
  for (const t of scan.nodes) {
    if (t.head.startsWith("gr_")) {
      const g = get(t);
      if (layerOf(g) === "Edge.Cuts") addEdge(shapeRuns(g));
    }
    if (t.head === "footprint") {
      const fp = get(t),
        pl = placementOf(fp),
        pads: Pad[] = [],
        yard: Pt[] = [];
      const ref =
        value(findAll(fp, "property").find((p) => value(p) === "Reference") ?? null, 2) ??
        value(findAll(fp, "fp_text").find((p) => value(p) === "reference") ?? null, 2) ??
        "";
      for (const n of fp)
        if (Array.isArray(n) && String(n[0]).startsWith("fp_")) {
          if (layerOf(n).endsWith(".CrtYd")) yard.push(...(shapeRuns(n, pl) ?? []).flat());
          if (layerOf(n) === "Edge.Cuts") addEdge(shapeRuns(n, pl));
        }
      for (const n of findAll(fp, "pad")) {
        const local = point(find(n, "at")),
          size = point(find(n, "size"));
        if (!local || !size) stop("invalid_pad", ref + " has incomplete pad geometry.");
        const at = toBoard(pl, local),
          [w, h] = size,
          angle = placementOf(n).deg;
        const bounds = turnedBox({ x1: -w / 2, x2: w / 2, y1: -h / 2, y2: h / 2 }, at, angle);
        const drill = find(n, "drill");
        const pad = {
          pad: value(n) ?? "",
          net: net(n),
          at,
          size,
          angle,
          layers: layersOf(n),
          bounds,
          drill: drill ? num(drill, value(drill) === "oval" ? 2 : 1) : null,
        };
        pads.push(pad);
        obstacles.push({ id: str(n, "uuid"), net: pad.net, layers: pad.layers, points: [at], radius: 0, bounds, pad: true });
      }
      const at: Pt = [pl.x, pl.y];
      const bounds = boxOf([at, ...yard, ...pads.flatMap((p) => corners(p.bounds))]);
      parts.push({
        ref,
        footprint: value(fp) ?? "",
        at,
        angle: pl.deg,
        side: layerOf(fp),
        pads,
        courtyard: yard.length ? boxOf(yard) : null,
        bounds,
      });
    }
    if (["segment", "via", "arc"].includes(t.head)) {
      const n = get(t),
        via = t.head === "via";
      const a = point(find(n, via ? "at" : "start")),
        b = point(find(n, "end")),
        mid = point(find(n, "mid"));
      if (!a || (!via && !b)) stop("invalid_track", "Incomplete copper geometry.");
      const points = via ? [a] : mid ? arcPoints(a, mid, b!) : [a, b!];
      const radius = num(find(n, via ? "size" : "width"), 1) / 2;
      obstacles.push({
        id: str(n, "uuid"),
        net: net(n),
        layers: via ? layersOf(n) : [layerOf(n)],
        points,
        radius,
        bounds: boxOf(points, radius),
      });
    }
  }
  return { parts, edges, obstacles, bounds: edges.length ? boxOf(edges.flat()) : null, end: scan.end };
}

export async function inspectGeometry(ctx: BoardToolContext, args: unknown) {
  const a = validated(query, args),
    p = await projectFiles(a.path, ctx.home);
  if (!p.board) stop("board_missing", "Save a PCB before inspecting it.");
  const board = await readBoard(p.board);
  const { parts, edges, bounds } = geometry(board.buf.toString());
  const filtered = parts.filter((f) => (!a.refs || a.refs.includes(f.ref)) && (!a.net || f.pads.some((p) => p.net === a.net)));
  const offset = a.offset ?? 0;
  const page = filtered.slice(offset, offset + (a.limit ?? 32));
  const distances = (box: Box, side: string, omit?: Component) => {
    const rows = [];
    for (const f of parts)
      if (f !== omit) {
        const boxes =
          f.side === side ? [f.bounds] : f.pads.filter((p) => onLayer(p.layers, side) || p.drill).map((p) => p.bounds);
        if (boxes.length) rows.push({ ref: f.ref, gapMm: Math.min(...boxes.map((b) => gap(box, b))) });
      }
    return rows.sort((a, b) => a.gapMm - b.gapMm);
  };
  let probe;
  if (a.probe) {
    const { x, y, width, height, clearance = 0, side = "F.Cu" } = a.probe;
    const box = { x1: x - width / 2, y1: y - height / 2, x2: x + width / 2, y2: y + height / 2 };
    const ds = distances(box, side);
    const blockers = ds.filter((row) => row.gapMm <= clearance);
    const within = edges.length ? inside([x, y], edges) && edges.every((e) => gap(box, boxOf(e)) > clearance) : null;
    probe = {
      box,
      within,
      clearOfBoxes: within === true && !blockers.length,
      blockers: blockers.slice(0, 64),
      totalBlockers: blockers.length,
      nearest: ds[0] ?? null,
    };
  }
  return okResult({
    boardSha256: board.sha256,
    units: "mm",
    bounds,
    probe,
    total: filtered.length,
    missingRefs: a.refs?.filter((ref) => !parts.some((f) => f.ref === ref)),
    nextOffset: offset + page.length < filtered.length ? offset + page.length : null,
    components: page.map((f) => ({ ...f, nearest: distances(f.bounds, f.side, f)[0] ?? null })),
    note: "Absolute pad centers. Gaps use conservative body and primitive pad boxes. Curves are sampled. Check custom pads, keepouts, tracks, height and 3D bodies separately.",
  });
}
