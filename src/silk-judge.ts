/**
 * Where a new silkscreen (or fab) text can go on a board without landing on
 * anything: the judge `add_text_local` asks before it writes.
 *
 * What a text on side S must keep clear of, each as KiCad draws it:
 * - via drills reaching S, including tented holes (use the outer diameter if the drill is inherited);
 * - pads that expose copper or mask on S (S.Cu, *.Cu, S.Mask, *.Mask);
 * - the drawings and visible texts already on the text's own layer, the
 *   board's and every footprint's (a hidden property is not drawn: skipped);
 * - each footprint's courtyard on S (its fab outline where it has none);
 * - copper and mask artwork on S: a copper or mask text, logo or shape, which
 *   KiCad's DRC does not flag under silk when a project turns
 *   `silk_over_copper` off (the VME-WREN board does, 2026-12-19);
 * - the dimensions (their lines, arrows and text), targets, tables and
 *   pictures on those layers, measured as pcbnew 10.0.8 draws them; one it
 *   cannot measure (a picture that is not a PNG, a footprint's picture or
 *   table, a dimension type it does not know) is counted in `notJudged`;
 * - the board edge (Edge.Cuts, the board's and inside footprints), and the
 *   inside of the outline (even-odd over every edge, so a cutout is outside).
 *
 * A text's box comes from KiCad's stroke font (board-model.ts `textBox`),
 * measured on the text as KiCad prints it: its text variables expanded
 * (text-vars.ts: `${TITLE}` is the board's title), an unknown one measured
 * wide. Obstacles go into a 2 mm grid; a spot is clear when every obstacle is
 * at least its gap away (`CLEARANCE_MM`, the edge `EDGE_CLEARANCE_MM`).
 */
import { find, findAll, value, type Node } from "./sexpr.ts";
import { parseHeads, utf8, type BoardFile } from "./board-scan.ts";
import { boxOf, emptyBox, grow, isEmpty, layerOf, layersOf, num, placementOf, point, shapeRuns, strokeWidth, textBox, textEffects, toBoard, turnedBox, filled, IDENTITY, type Box, type HJustify, type Placement, type Pt } from "./board-model.ts";
import { pngPpi, pngSize } from "./png.ts";
import { measuredText, TextVars, type Resolve } from "./text-vars.ts";

export type Side = "F" | "B";
export type ObstacleKind = "pad" | "via" | "silk" | "fab" | "courtyard" | "fab_outline" | "artwork" | "edge";
export type Obstacle = { kind: ObstacleKind; what: string; box: Box; seg?: [Pt, Pt]; r: number; need: number };

/** The gap a text keeps from what it avoids, and from the board edge (mm). */
export const CLEARANCE_MM = 0.2;
export const EDGE_CLEARANCE_MM = 0.5;

export const GRAPHIC_HEADS = new Set(["gr_line", "gr_rect", "gr_circle", "gr_arc", "gr_poly", "gr_curve", "gr_text", "gr_text_box", "dimension", "target", "table", "image"]);
const FP_SHAPES = new Set(["fp_line", "fp_rect", "fp_circle", "fp_arc", "fp_poly", "fp_curve"]);
const CELL = 2;

/** The board as the judge sees one side: what to avoid, and the outline. */
export type Field = {
  side: Side;
  layer: string;
  obstacles: Obstacle[];
  edges: Array<[Pt, Pt]>;
  outline: Box | null;
  counts: Record<ObstacleKind, number>;
  grid: Map<number, number[]>;
  /** Texts printed with their variables expanded, and the tokens no one here knows (each measured wide). */
  variables: { expanded: number; unknown: Array<{ token: string; what: string }> };
  /** Drawings on these layers the judge cannot measure, so never obstacles: each with its place when it has one. */
  notJudged: Array<{ what: string; at: Pt | null }>;
  /** Parse and build time, ms. */
  ms: number;
};

const key = (gx: number, gy: number) => gx * 100003 + gy;

function segBox(a: Pt, b: Pt, r: number): Box {
  return { x1: Math.min(a[0], b[0]) - r, y1: Math.min(a[1], b[1]) - r, x2: Math.max(a[0], b[0]) + r, y2: Math.max(a[1], b[1]) + r };
}

function propValue(fp: Node, name: string): string {
  for (const p of findAll(fp, "property")) if (p[1] === name && typeof p[2] === "string") return utf8(p[2]);
  for (const t of findAll(fp, "fp_text")) if (t[1] === name.toLowerCase() && typeof t[2] === "string") return utf8(t[2]);
  return "";
}

/** A text box (gr_text_box, fp_text_box): its start and end, or its points. */
function textBoxNodeBox(n: Node, p: Placement): Box | null {
  const s = point(find(n, "start"));
  const e = point(find(n, "end"));
  if (s && e) return boxOf([s, [e[0], s[1]], e, [s[0], e[1]]].map((q) => toBoard(p, q as Pt)));
  const pts = find(n, "pts");
  const list = pts ? findAll(pts, "xy").map(point).filter((q): q is Pt => !!q) : [];
  return list.length ? boxOf(list.map((q) => toBoard(p, q))) : null;
}

/** The layers and outline of a zone, read from its header only: its fill (most of a big board) is never parsed. */
export function zoneHeader(text: string, top: { start: number; end: number }): { layers: string[]; outline: Pt[] } {
  const span = text.slice(top.start, Math.min(top.end, top.start + 4096));
  const layers: string[] = [];
  const one = /\(layer\s+"([^"]+)"/.exec(span);
  if (one) layers.push(one[1]);
  const many = /\(layers((?:\s+"[^"]+")+)\s*\)/.exec(span);
  if (many) for (const m of many[1].matchAll(/"([^"]+)"/g)) layers.push(m[1]);
  const outline: Pt[] = [];
  const at = text.indexOf("(polygon", top.start);
  if (at > 0 && at < top.end) {
    const stop = text.indexOf("(filled_polygon", at);
    const body = text.slice(at, stop > 0 && stop < top.end ? stop : top.end);
    for (const m of body.matchAll(/\(xy\s+(-?[\d.]+)\s+(-?[\d.]+)\)/g)) outline.push([Number(m[1]), Number(m[2])]);
  }
  return { layers, outline };
}

export type Line = { a: Pt; b: Pt; r: number };

const unit = (a: Pt, b: Pt): Pt => {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  return len > 0 ? [(b[0] - a[0]) / len, (b[1] - a[1]) / len] : [0, 0];
};
const along = (p: Pt, d: Pt, k: number): Pt => [p[0] + d[0] * k, p[1] + d[1] * k];

/**
 * A dimension's lines, each with the half width it may be drawn to: its pen,
 * and on a line with an arrow the arrow's length too (an arrowhead lies
 * within it, whichever way KiCad turns it). Its text is not here: it is
 * measured as any text. The points are where pcbnew 10.0.8 puts them, its
 * boxes of each kind inside these (2026-12-19): an aligned crossbar at pts +
 * height × the feature line's normal (−dy, dx)/len; an orthogonal one at
 * pts[0] + height along y (orientation 0) or x (1); inward arrows past the
 * crossbar's ends by twice their length; extension lines past the crossbar
 * by extension_height; a leader from pts[0] (the arrow) to pts[1] and on to
 * its text; a radial from the centre pts[0] (pcbnew's box reaches an arrow's
 * length past it) through pts[1] and out by leader_length, then to its text;
 * a center mark a cross of arms |pts[1] − pts[0]|. Null for a dimension with
 * no two points or of a type not known here.
 */
export function dimensionLines(n: Node): Line[] | null {
  const pts = findAll(find(n, "pts") ?? ["pts"], "xy")
    .map(point)
    .filter((q): q is Pt => !!q);
  if (pts.length < 2) return null;
  const [p0, p1] = pts;
  const style = find(n, "style") ?? ["style"];
  const positive = (v: number, fallback: number) => (Number.isFinite(v) && v >= 0 ? v : fallback);
  const pen = positive(num(find(style, "thickness"), 1), 0.2) / 2;
  const arrow = positive(num(find(style, "arrow_length"), 1), 1.27);
  const ext = positive(num(find(style, "extension_height"), 1), 0);
  const tip = pen + arrow;
  const height = Number.isFinite(num(find(n, "height"), 1)) ? num(find(n, "height"), 1) : 0;
  const textAt = point(find(find(n, "gr_text") ?? ["gr_text"], "at"));
  const type = value(find(n, "type"));
  if (type === "aligned" || type === "orthogonal") {
    let c0: Pt;
    let c1: Pt;
    if (type === "aligned") {
      const [dx, dy] = unit(p0, p1);
      c0 = along(p0, [-dy, dx], height);
      c1 = along(p1, [-dy, dx], height);
    } else if (num(find(n, "orientation"), 1) === 1) {
      c0 = [p0[0] + height, p0[1]];
      c1 = [p0[0] + height, p1[1]];
    } else {
      c0 = [p0[0], p0[1] + height];
      c1 = [p1[0], p0[1] + height];
    }
    const bar = unit(c0, c1);
    const across: Pt = [-bar[1], bar[0]];
    const past = value(find(style, "arrow_direction")) === "inward" ? 2 * arrow : 0;
    // The crossbar and its arrows, and each extension line past it (with no height, a stub across the crossbar either way).
    const out: Line[] = [{ a: along(c0, bar, -past), b: along(c1, bar, past), r: tip }];
    for (const [p, c] of [
      [p0, c0],
      [p1, c1],
    ] as Array<[Pt, Pt]>) {
      const d = unit(p, c);
      out.push(d[0] || d[1] ? { a: p, b: along(c, d, ext), r: pen } : { a: along(c, across, -ext), b: along(c, across, ext), r: pen });
    }
    return out;
  }
  if (type === "leader") return [{ a: p0, b: p1, r: tip }, ...(textAt ? [{ a: p1, b: textAt, r: pen }] : [])];
  if (type === "radial") {
    const d = unit(p0, p1);
    const knee = along(p1, d, positive(num(find(n, "leader_length"), 1), 0));
    return [{ a: along(p0, d, -arrow), b: knee, r: tip }, ...(textAt ? [{ a: knee, b: textAt, r: pen }] : [])];
  }
  if (type === "center") {
    const [ax, ay] = [p1[0] - p0[0], p1[1] - p0[1]];
    return [
      { a: [p0[0] - ax, p0[1] - ay], b: [p0[0] + ax, p0[1] + ay], r: pen },
      { a: [p0[0] + ay, p0[1] - ax], b: [p0[0] - ay, p0[1] + ax], r: pen },
    ];
  }
  return null;
}

/** A reference picture's box on the board: its PNG's pixels at KiCad's pixels per inch, scaled, centred on `at`. Null when it is not a PNG. */
export function pictureBox(n: Node): Box | null {
  const at = point(find(n, "at"));
  const data = (find(n, "data") ?? []).slice(1).filter((x): x is string => typeof x === "string").join("");
  if (!at || !data) return null;
  const png = Buffer.from(data, "base64");
  const size = pngSize(png);
  const ppi = pngPpi(png);
  if (!size || !ppi) return null;
  const s = num(find(n, "scale"), 1);
  const k = (25.4 / ppi) * (Number.isFinite(s) && s > 0 ? s : 1);
  const [w, h] = [(size.width * k) / 2, (size.height * k) / 2];
  return { x1: at[0] - w, y1: at[1] - h, x2: at[0] + w, y2: at[1] + h };
}

/**
 * What a text on `layer` must keep clear of. `layer` is F.SilkS, B.SilkS,
 * F.Fab or B.Fab.
 */
export function buildField(board: Pick<BoardFile, "text" | "scan">, layer: string, opts: { clearanceMm?: number; vars?: TextVars } = {}): Field {
  const t0 = Date.now();
  const vars = opts.vars ?? new TextVars(board);
  const variables: Field["variables"] = { expanded: 0, unknown: [] };
  /** A text as KiCad prints it, and the text to measure (an unknown variable widened). */
  const printed = (raw: string, resolve: Resolve, what: (shown: string) => string): { measured: string; shown: string } => {
    const r = measuredText(raw, resolve);
    if (r.shown !== raw || r.unknown.length) variables.expanded++;
    for (const token of r.unknown) if (variables.unknown.length < 50) variables.unknown.push({ token, what: what(r.shown) });
    return r;
  };
  const side: Side = layer.startsWith("B.") ? "B" : "F";
  const need = Math.max(CLEARANCE_MM, opts.clearanceMm ?? 0);
  const ownKind: ObstacleKind = layer.endsWith(".Fab") ? "fab" : "silk";
  const cu = `${side}.Cu`;
  const mask = `${side}.Mask`;
  const crt = `${side}.CrtYd`;
  const fab = `${side}.Fab`;
  const obstacles: Obstacle[] = [];
  const edges: Array<[Pt, Pt]> = [];
  const outline = emptyBox();
  const add = (kind: ObstacleKind, what: string, box: Box) => {
    if (!isEmpty(box)) obstacles.push({ kind, what, box, r: 0, need });
  };
  const addRuns = (kind: ObstacleKind, what: string, runs: Pt[][], width: number, solid: boolean) => {
    if (solid) {
      add(kind, what, boxOf(runs.flat(), width / 2));
      return;
    }
    const r = width / 2;
    for (const run of runs) for (let i = 1; i < run.length; i++) obstacles.push({ kind, what, box: segBox(run[i - 1], run[i], r), seg: [run[i - 1], run[i]], r, need });
  };
  const addEdge = (runs: Pt[][]) => {
    for (const run of runs) {
      for (const p of run) grow(outline, p);
      for (let i = 1; i < run.length; i++) {
        edges.push([run[i - 1], run[i]]);
        obstacles.push({ kind: "edge", what: "the board edge", box: segBox(run[i - 1], run[i], 0), seg: [run[i - 1], run[i]], r: 0, need: EDGE_CLEARANCE_MM });
      }
    }
  };
  /**
   * A text's board box. A leader's text frame (pcbnew 10.0.8: a box half a letter wider than the text each
   * side, or a circle round it) is taken as the text's box grown by half a letter's width and both pens, or for
   * a circle (or a frame not known here) the circle round that.
   */
  const textObstacle = (kind: ObstacleKind, what: string, n: Node, text: string, p: Placement, absolute: boolean, frame?: { kind: number; pen: number }) => {
    const fx = textEffects(n);
    if (fx.hidden || !text) return;
    const at = point(find(n, "at"));
    if (!at) return;
    const deg = num(find(n, "at"), 3);
    const local = textBox(text, fx.size, fx.thickness, fx.h, fx.v, fx.mirror);
    const box = turnedBox(local, toBoard(p, at), (Number.isFinite(deg) ? deg : 0) + (absolute ? 0 : p.deg));
    if (!frame) return add(kind, what, box);
    const g = fx.size[1] / 2 + fx.thickness + frame.pen;
    const grown = { x1: box.x1 - g, y1: box.y1 - g, x2: box.x2 + g, y2: box.y2 + g };
    if (frame.kind === 1) return add(kind, what, grown);
    const [cx, cy, r] = [(grown.x1 + grown.x2) / 2, (grown.y1 + grown.y2) / 2, Math.hypot(grown.x2 - grown.x1, grown.y2 - grown.y1) / 2];
    add(kind, what, { x1: cx - r, y1: cy - r, x2: cx + r, y2: cy + r });
  };
  const kindFor = (l: string): ObstacleKind | null => (l === layer ? ownKind : l === cu || l === mask ? "artwork" : null);
  const notJudged: Field["notJudged"] = [];
  /** A dimension (the board's, or a footprint's: KiCad 10 writes both in board coordinates): its lines and its text. */
  const addDimension = (kind: ObstacleKind, what: string, n: Node, l: string, fp?: Node) => {
    const lines = dimensionLines(n);
    if (!lines) {
      notJudged.push({ what: `${what} (type ${value(find(n, "type")) ?? "?"})`, at: point(find(find(n, "pts") ?? ["pts"], "xy")) });
      return;
    }
    for (const s of lines) obstacles.push({ kind, what, box: segBox(s.a, s.b, s.r), seg: [s.a, s.b], r: s.r, need });
    const tx = find(n, "gr_text");
    if (!tx) return;
    const raw = typeof tx[1] === "string" ? utf8(tx[1]) : "";
    const name = (shown: string) => `${what} text ${JSON.stringify(shown)}`;
    const shown = printed(raw, vars.resolver(l, fp), name);
    const style = find(n, "style") ?? ["style"];
    const frame = num(find(style, "text_frame"), 1);
    const pen = num(find(style, "thickness"), 1);
    textObstacle(kind, name(shown.shown), tx, shown.measured, IDENTITY, true, Number.isFinite(frame) && frame > 0 ? { kind: frame, pen: Number.isFinite(pen) && pen > 0 ? pen : 0.2 } : undefined);
  };

  // Every footprint indexed before any text is read: a board text can name a footprint's field (${R1:VALUE}).
  const footprints = parseHeads(board, new Set(["footprint"]));
  for (const { node: fp } of footprints) vars.addFootprint(fp);

  for (const { node: n } of parseHeads(board, GRAPHIC_HEADS)) {
    const head = n[0] as string;
    const l = layerOf(n);
    if (l === "Edge.Cuts") {
      const runs = shapeRuns(n);
      if (runs) addEdge(runs);
      continue;
    }
    const kind = kindFor(l);
    if (!kind) continue;
    const label = kind === "artwork" ? `${l.endsWith(".Cu") ? "copper" : "mask"} ` : `${ownKind} `;
    if (head === "gr_text") {
      const raw = typeof n[1] === "string" ? utf8(n[1]) : "";
      const name = (shown: string) => `${label}text ${JSON.stringify(shown)}${kind === "artwork" ? ` on ${l}` : ""}`;
      const t = printed(raw, vars.resolver(l), name);
      textObstacle(kind, name(t.shown), n, t.measured, IDENTITY, true);
    } else if (head === "gr_text_box") {
      const b = textBoxNodeBox(n, IDENTITY);
      if (b) add(kind, `${label}text box`, b);
    } else if (head === "dimension") {
      addDimension(kind, `${label}dimension${kind === "artwork" ? ` on ${l}` : ""}`, n, l);
    } else if (head === "target") {
      // pcbnew's box of a target is its size; its pen is added here.
      const at = point(find(n, "at"));
      const size = num(find(n, "size"), 1);
      const pen = num(find(n, "width"), 1);
      if (at && size > 0) {
        const r = size / 2 + (pen > 0 ? pen / 2 : 0);
        add(kind, `${label}target`, { x1: at[0] - r, y1: at[1] - r, x2: at[0] + r, y2: at[1] + r });
      } else notJudged.push({ what: `${label}target`, at });
    } else if (head === "table") {
      // Its cells tile it; the border's pen is added.
      const pts: Pt[] = [];
      for (const cell of findAll(find(n, "cells") ?? ["cells"], "table_cell")) {
        for (const k of ["start", "end"]) {
          const q = point(find(cell, k));
          if (q) pts.push(q);
        }
        for (const xy of findAll(find(cell, "pts") ?? ["pts"], "xy")) {
          const q = point(xy);
          if (q) pts.push(q);
        }
      }
      if (pts.length) add(kind, `${label}table`, boxOf(pts, strokeWidth(find(n, "border") ?? ["border"]) / 2));
      else notJudged.push({ what: `${label}table`, at: null });
    } else if (head === "image") {
      const b = pictureBox(n);
      if (b) add(kind, `${label}picture`, b);
      else notJudged.push({ what: `${label}picture (not a PNG)`, at: point(find(n, "at")) });
    } else {
      const runs = shapeRuns(n);
      if (runs) addRuns(kind, `${label}${head.slice(3)}${kind === "artwork" ? ` on ${l}` : ""}`, runs, strokeWidth(n), filled(n));
    }
  }

  for (const { node: fp } of footprints) {
    const p = placementOf(fp);
    const ref = propValue(fp, "Reference") || "?";
    const onSide = layerOf(fp) === cu;
    const crtPts: Pt[] = [];
    const fabPts: Pt[] = [];
    for (const c of fp.slice(1)) {
      if (!Array.isArray(c) || typeof c[0] !== "string") continue;
      const head = c[0];
      if (head === "pad") {
        const ls = layersOf(c);
        if (!ls.some((l) => l === cu || l === mask || l === "*.Cu" || l === "*.Mask" || l === "F&B.Cu")) continue;
        const at = point(find(c, "at"));
        const size = point(find(c, "size"));
        if (!at || !size) continue;
        const deg = num(find(c, "at"), 3);
        const padAt = toBoard(p, at);
        const padDeg = Number.isFinite(deg) ? deg : 0;
        const what = `pad ${ref}.${typeof c[1] === "string" ? utf8(c[1]) : "?"}`;
        add("pad", what, turnedBox({ x1: -size[0] / 2, y1: -size[1] / 2, x2: size[0] / 2, y2: size[1] / 2 }, padAt, padDeg));
        const prims = find(c, "primitives");
        if (prims) {
          const padPlace: Placement = { x: padAt[0], y: padAt[1], deg: padDeg, ...rotationOf(padDeg) };
          const pts: Pt[] = [];
          for (const prim of prims.slice(1)) if (Array.isArray(prim)) for (const run of shapeRuns(prim, padPlace) ?? []) pts.push(...run);
          if (pts.length) add("pad", what, boxOf(pts));
        }
        continue;
      }
      if (FP_SHAPES.has(head)) {
        const l = layerOf(c);
        if (l === "Edge.Cuts") {
          const runs = shapeRuns(c, p);
          if (runs) addEdge(runs);
          continue;
        }
        if (l === crt || (l === fab && onSide)) {
          const runs = shapeRuns(c, p);
          if (runs) (l === crt ? crtPts : fabPts).push(...runs.flat());
          if (l === crt) continue;
        }
        const kind = kindFor(l);
        if (!kind) continue;
        const runs = shapeRuns(c, p);
        if (runs) addRuns(kind, kind === "artwork" ? `${ref}'s ${l.endsWith(".Cu") ? "copper" : "mask"} ${head.slice(3)}` : `${ref}'s ${ownKind} ${head.slice(3)}`, runs, strokeWidth(c), filled(c));
        continue;
      }
      if (head === "fp_text" || head === "property") {
        const l = layerOf(c);
        const kind = kindFor(l);
        if (!kind) continue;
        // fp_text <type> "<text>" …; property "<name>" "<value>" …
        const raw = typeof c[2] === "string" ? utf8(c[2]) : "";
        const name = (shown: string) => `${ref}'s ${head === "property" ? String(c[1]).toLowerCase() : "text"} ${JSON.stringify(shown)}`;
        const t = printed(raw, vars.resolver(l, fp), name);
        textObstacle(kind, name(t.shown), c, t.measured, p, true);
        continue;
      }
      if (head === "fp_text_box") {
        const kind = kindFor(layerOf(c));
        const b = kind ? textBoxNodeBox(c, p) : null;
        if (kind && b) add(kind, `${ref}'s text box`, b);
        continue;
      }
      if (head === "dimension" || head === "image" || head === "table") {
        const l = layerOf(c);
        const kind = kindFor(l);
        if (!kind) continue;
        const what = `${ref}'s ${kind === "artwork" ? (l.endsWith(".Cu") ? "copper " : "mask ") : ""}${head === "image" ? "picture" : head}`;
        // A footprint's picture or table: where KiCad puts it was not measured, so it is counted (at its footprint), never guessed.
        if (head === "dimension") addDimension(kind, what, c, l, fp);
        else notJudged.push({ what, at: [p.x, p.y] });
      }
    }
    if (crtPts.length) add("courtyard", `${ref}'s courtyard`, boxOf(crtPts));
    else if (fabPts.length) add("fab_outline", `${ref}'s fab outline (it has no courtyard)`, boxOf(fabPts));
  }

  // Keep lettering off drill holes even if silkscreen DRC ignores tented vias.
  // A buried drill that does not reach the printing side cannot interfere.
  if (ownKind === "silk") for (const { node: via } of parseHeads(board, new Set(["via"]))) {
    const layers = layersOf(via);
    if (layers.length && !layers.includes(cu) && !layers.includes("*.Cu")) continue;
    const at = point(find(via, "at"));
    const drill = num(find(via, "drill"), 1);
    const diameter = drill > 0 ? drill : num(find(via, "size"), 1);
    if (!at || !(diameter > 0)) {
      notJudged.push({ what: "via with unknown hole size or position", at });
      continue;
    }
    const r = diameter / 2;
    obstacles.push({ kind: "via", what: "via hole", box: segBox(at, at, r), seg: [at, at], r, need });
  }

  // Mask artwork drawn as a zone (rare): its outline. A copper pour is not artwork: silk over it is normal.
  for (const top of board.scan.nodes) {
    if (top.head !== "zone") continue;
    const z = zoneHeader(board.text, top);
    if (!z.layers.includes(mask) || !z.outline.length) continue;
    add("artwork", `a mask zone on ${mask}`, boxOf(z.outline));
  }

  const counts: Record<ObstacleKind, number> = { pad: 0, via: 0, silk: 0, fab: 0, courtyard: 0, fab_outline: 0, artwork: 0, edge: 0 };
  const grid = new Map<number, number[]>();
  obstacles.forEach((o, i) => {
    counts[o.kind]++;
    for (let gx = Math.floor(o.box.x1 / CELL); gx <= Math.floor(o.box.x2 / CELL); gx++) {
      for (let gy = Math.floor(o.box.y1 / CELL); gy <= Math.floor(o.box.y2 / CELL); gy++) {
        const k = key(gx, gy);
        const cell = grid.get(k);
        if (cell) cell.push(i);
        else grid.set(k, [i]);
      }
    }
  });
  return { side, layer, obstacles, edges, outline: isEmpty(outline) ? null : outline, counts, grid, variables, notJudged, ms: Date.now() - t0 };
}

function rotationOf(deg: number): { cos: number; sin: number } {
  const r = (deg * Math.PI) / 180;
  return { cos: Math.cos(r), sin: Math.sin(r) };
}

/** The gap between two boxes (0 when they touch or overlap). */
export function boxGap(a: Box, b: Box): number {
  const dx = Math.max(0, b.x1 - a.x2, a.x1 - b.x2);
  const dy = Math.max(0, b.y1 - a.y2, a.y1 - b.y2);
  return Math.hypot(dx, dy);
}

function pointBox(p: Pt, b: Box): number {
  const dx = Math.max(0, b.x1 - p[0], p[0] - b.x2);
  const dy = Math.max(0, b.y1 - p[1], p[1] - b.y2);
  return Math.hypot(dx, dy);
}

function pointSeg(p: Pt, a: Pt, b: Pt): number {
  const vx = b[0] - a[0];
  const vy = b[1] - a[1];
  const len = vx * vx + vy * vy;
  const t = len > 0 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * vx + (p[1] - a[1]) * vy) / len)) : 0;
  return Math.hypot(p[0] - (a[0] + t * vx), p[1] - (a[1] + t * vy));
}

/** Whether a segment crosses a box (Liang–Barsky). */
function segHitsBox(a: Pt, b: Pt, box: Box): boolean {
  let t0 = 0;
  let t1 = 1;
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  for (const [p, q] of [
    [-dx, a[0] - box.x1],
    [dx, box.x2 - a[0]],
    [-dy, a[1] - box.y1],
    [dy, box.y2 - a[1]],
  ]) {
    if (p === 0) {
      if (q < 0) return false;
    } else {
      const r = q / p;
      if (p < 0) {
        if (r > t1) return false;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return false;
        if (r < t1) t1 = r;
      }
    }
  }
  return true;
}

/** The gap between a box and an obstacle (its stroke's half width taken off a line). */
export function gapTo(box: Box, o: Obstacle): number {
  if (!o.seg) return boxGap(box, o.box);
  const [a, b] = o.seg;
  if (segHitsBox(a, b, box)) return 0;
  const corners: Pt[] = [
    [box.x1, box.y1],
    [box.x2, box.y1],
    [box.x2, box.y2],
    [box.x1, box.y2],
  ];
  let d = Math.min(pointBox(a, box), pointBox(b, box));
  for (const c of corners) d = Math.min(d, pointSeg(c, a, b));
  return Math.max(0, d - o.r);
}

/** Even-odd: inside the outline, a cutout being outside. Crossings are kept per row. */
export class Inside {
  private rows = new Map<number, number[]>();
  constructor(private readonly edges: Array<[Pt, Pt]>) {}
  at(x: number, y: number): boolean {
    if (!this.edges.length) return true;
    let xs = this.rows.get(y);
    if (!xs) {
      xs = [];
      for (const [a, b] of this.edges) {
        if (a[1] > y !== b[1] > y) xs.push(a[0] + ((y - a[1]) * (b[0] - a[0])) / (b[1] - a[1]));
      }
      xs.sort((p, q) => p - q);
      if (this.rows.size > 4096) this.rows.clear();
      this.rows.set(y, xs);
    }
    let n = 0;
    for (const cx of xs) {
      if (cx > x) break;
      n++;
    }
    return n % 2 === 1;
  }
}

export type Verdict = { clear: boolean; inside: boolean; hits: Obstacle[]; slack: number; gap: number; nearest: Obstacle | null };

/**
 * How `box` (centred on x, y) sits: inside the outline, what it is too near
 * (`hits`), its least spare gap over what it avoids (`slack`, capped at
 * `reach`), the least gap itself and the obstacle at it.
 */
export function judgeBox(field: Field, inside: Inside, box: Box, center: Pt, reach = 3, stopAtHit = false, stamp?: { marks: Int32Array; n: number }): Verdict {
  const isIn = field.outline ? inside.at(center[0], center[1]) : true;
  const hits: Obstacle[] = [];
  let slack = reach;
  let gap = Infinity;
  let nearest: Obstacle | null = null;
  const pad = reach + EDGE_CLEARANCE_MM;
  const marks = stamp ?? { marks: new Int32Array(field.obstacles.length), n: 0 };
  const id = ++marks.n;
  outer: for (let gx = Math.floor((box.x1 - pad) / CELL); gx <= Math.floor((box.x2 + pad) / CELL); gx++) {
    for (let gy = Math.floor((box.y1 - pad) / CELL); gy <= Math.floor((box.y2 + pad) / CELL); gy++) {
      const cell = field.grid.get(key(gx, gy));
      if (!cell) continue;
      for (const i of cell) {
        if (marks.marks[i] === id) continue;
        marks.marks[i] = id;
        const o = field.obstacles[i];
        if (boxGap(box, o.box) > pad) continue;
        const g = gapTo(box, o);
        if (g < gap) {
          gap = g;
          nearest = o;
        }
        const spare = g - o.need;
        if (spare < 0) {
          hits.push(o);
          if (stopAtHit) break outer;
        }
        if (spare < slack) slack = spare;
      }
    }
  }
  return { clear: isIn && !hits.length, inside: isIn, hits, slack: Math.max(-1, Math.min(reach, slack)), gap, nearest };
}

export type TextShape = { text: string; sizeMm: number; thicknessMm: number; justify: HJustify; rotationDeg: number; mirror: boolean };

/** The board box of the new text with its anchor at (x, y). */
export function shapeBox(shape: TextShape, x: number, y: number): Box & { exact: boolean } {
  const local = textBox(shape.text, shape.sizeMm, shape.thicknessMm, shape.justify, "center", shape.mirror);
  return { ...turnedBox(local, [x, y], shape.rotationDeg), exact: local.exact };
}

export type Spot = { x: number; y: number; box: Box; slack: number; gap: number; nearest: Obstacle | null; distance: number };

const round3 = (v: number) => Math.round(v * 1000) / 1000;

/** The nearest clear spot within `maxMove` of (x, y), on a lattice of 0.25 mm (coarser past 10 mm, about 5,000 spots); the roomiest of the nearest 0.5 mm. */
export function nearestSpot(field: Field, shape: TextShape, x: number, y: number, maxMove: number, step = Math.max(0.25, maxMove / 40)): Spot | null {
  const inside = new Inside(field.edges);
  const stamp = { marks: new Int32Array(field.obstacles.length), n: 0 };
  const offsets: Array<[number, number, number]> = [];
  const n = Math.floor(maxMove / step);
  for (let i = -n; i <= n; i++) {
    for (let j = -n; j <= n; j++) {
      const d = Math.hypot(i * step, j * step);
      if (d <= maxMove + 1e-9) offsets.push([i * step, j * step, d]);
    }
  }
  offsets.sort((a, b) => a[2] - b[2] || a[1] - b[1] || a[0] - b[0]);
  let best: Spot | null = null;
  let limit = Infinity;
  for (const [dx, dy, d] of offsets) {
    if (d > limit) break;
    const cx = round3(x + dx);
    const cy = round3(y + dy);
    const box = shapeBox(shape, cx, cy);
    const v = judgeBox(field, inside, box, [(box.x1 + box.x2) / 2, (box.y1 + box.y2) / 2], 1, true, stamp);
    if (!v.clear) continue;
    if (!best) limit = d + 0.5;
    if (!best || v.slack > best.slack + 1e-9) best = { x: cx, y: cy, box, slack: v.slack, gap: v.gap, nearest: v.nearest, distance: d };
  }
  return best;
}

/** The clearest spots of the board's side: the roomiest first (spare gap up to 3 mm), then the nearest the board's middle; runner-ups apart. */
export function autoSpots(field: Field, shape: TextShape, count = 5): { spots: Spot[]; step: number; tried: number } {
  if (!field.outline) return { spots: [], step: 0, tried: 0 };
  const o = field.outline;
  const area = (o.x2 - o.x1) * (o.y2 - o.y1);
  const step = Math.max(0.5, Math.ceil(Math.sqrt(area / 60000) * 4) / 4);
  const inside = new Inside(field.edges);
  const stamp = { marks: new Int32Array(field.obstacles.length), n: 0 };
  const mid: Pt = [(o.x1 + o.x2) / 2, (o.y1 + o.y2) / 2];
  const found: Spot[] = [];
  let tried = 0;
  for (let y = Math.ceil(o.y1 / step) * step; y <= o.y2; y += step) {
    for (let x = Math.ceil(o.x1 / step) * step; x <= o.x2; x += step) {
      tried++;
      const cx = round3(x);
      const cy = round3(y);
      const box = shapeBox(shape, cx, cy);
      const v = judgeBox(field, inside, box, [(box.x1 + box.x2) / 2, (box.y1 + box.y2) / 2], 3, true, stamp);
      if (!v.clear) continue;
      found.push({ x: cx, y: cy, box, slack: Math.round(v.slack * 10) / 10, gap: v.gap, nearest: v.nearest, distance: Math.hypot(cx - mid[0], cy - mid[1]) });
    }
  }
  found.sort((a, b) => b.slack - a.slack || a.distance - b.distance);
  const apart = Math.max(10, ...[shapeBox(shape, 0, 0)].map((b) => Math.max(b.x2 - b.x1, b.y2 - b.y1)));
  const spots: Spot[] = [];
  for (const s of found) {
    if (spots.length >= count) break;
    if (spots.every((t) => Math.hypot(t.x - s.x, t.y - s.y) >= apart)) spots.push(s);
  }
  return { spots, step, tried };
}

/** An obstacle as the result names it. */
export function describe(o: Obstacle): string {
  return o.what;
}
