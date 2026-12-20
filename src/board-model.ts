/**
 * The geometry of a parsed KiCad board the local board tools share
 * (board-facts.ts, silk-judge.ts): a footprint's placement, its children
 * moved onto the board, every drawn shape as segments in mm, a text's box
 * from KiCad's own stroke font, and the board outline.
 *
 * KiCad keeps a footprint's children in its own frame, already flipped for
 * one on the back, so placing one on the board is a rotation by the
 * footprint's angle and a move to its position; a positive angle turns
 * counterclockwise on the screen (y points down). A footprint text's and a
 * pad's stored angle is already the board's (KiCad writes it absolute).
 */
import { find, findAll, value, type Node } from "./sexpr.ts";

export type Pt = [number, number];
export type Box = { x1: number; y1: number; x2: number; y2: number };
export type Placement = { x: number; y: number; deg: number; cos: number; sin: number };

export const IDENTITY: Placement = { x: 0, y: 0, deg: 0, cos: 1, sin: 0 };

export function num(n: Node | null | undefined, i: number): number {
  const v = n ? value(n, i) : null;
  return v === null ? NaN : Number(v);
}

export function point(n: Node | null | undefined): Pt | null {
  if (!n) return null;
  const x = num(n, 1);
  const y = num(n, 2);
  return Number.isFinite(x) && Number.isFinite(y) ? [x, y] : null;
}

export function rotation(deg: number): { cos: number; sin: number } {
  const r = (deg * Math.PI) / 180;
  // Exact quarter turns: no 6e-17 noise in the boxes they make.
  const q = ((deg % 360) + 360) % 360;
  if (q === 0) return { cos: 1, sin: 0 };
  if (q === 90) return { cos: 0, sin: 1 };
  if (q === 180) return { cos: -1, sin: 0 };
  if (q === 270) return { cos: 0, sin: -1 };
  return { cos: Math.cos(r), sin: Math.sin(r) };
}

export function placementOf(node: Node): Placement {
  const at = find(node, "at");
  const x = num(at, 1);
  const y = num(at, 2);
  const deg = Number.isFinite(num(at, 3)) ? num(at, 3) : 0;
  return { x: Number.isFinite(x) ? x : 0, y: Number.isFinite(y) ? y : 0, deg, ...rotation(deg) };
}

/** A point of `p`'s own frame on the board. */
export function toBoard(p: Placement, [u, v]: Pt): Pt {
  return [p.x + u * p.cos + v * p.sin, p.y - u * p.sin + v * p.cos];
}

export function layerOf(n: Node): string {
  return value(find(n, "layer")) ?? "";
}

export function layersOf(n: Node): string[] {
  return (find(n, "layers") ?? []).slice(1).filter((x): x is string => typeof x === "string");
}

export function emptyBox(): Box {
  return { x1: Infinity, y1: Infinity, x2: -Infinity, y2: -Infinity };
}

export function grow(b: Box, [x, y]: Pt): Box {
  if (x < b.x1) b.x1 = x;
  if (y < b.y1) b.y1 = y;
  if (x > b.x2) b.x2 = x;
  if (y > b.y2) b.y2 = y;
  return b;
}

export function boxOf(points: Pt[], pad = 0): Box {
  const b = emptyBox();
  for (const p of points) grow(b, p);
  return { x1: b.x1 - pad, y1: b.y1 - pad, x2: b.x2 + pad, y2: b.y2 + pad };
}

export function isEmpty(b: Box): boolean {
  return !(b.x2 >= b.x1 && b.y2 >= b.y1);
}

const TAU = Math.PI * 2;
const ARC_STEP = (5 * Math.PI) / 180;

/** An arc through three points as a polyline (5° apart), its axis extremes included so a box of it is exact. */
export function arcPoints(s: Pt, m: Pt, e: Pt): Pt[] {
  const [ax, ay] = s;
  const [bx, by] = m;
  const [cx, cy] = e;
  const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
  if (Math.abs(d) < 1e-12) return [s, e];
  const ux = ((ax * ax + ay * ay) * (by - cy) + (bx * bx + by * by) * (cy - ay) + (cx * cx + cy * cy) * (ay - by)) / d;
  const uy = ((ax * ax + ay * ay) * (cx - bx) + (bx * bx + by * by) * (ax - cx) + (cx * cx + cy * cy) * (bx - ax)) / d;
  const r = Math.hypot(ax - ux, ay - uy);
  const a0 = Math.atan2(ay - uy, ax - ux);
  const mod = (a: number) => ((a % TAU) + TAU) % TAU;
  const toEnd = mod(Math.atan2(cy - uy, cx - ux) - a0);
  const toMid = mod(Math.atan2(by - uy, bx - ux) - a0);
  const sweep = toMid < toEnd ? toEnd : toEnd - TAU;
  const steps = Math.max(2, Math.ceil(Math.abs(sweep) / ARC_STEP));
  const angles: number[] = [];
  for (let k = 0; k <= steps; k++) angles.push(a0 + (sweep * k) / steps);
  // The quarter angles the arc passes are its extremes.
  for (let q = -8; q <= 8; q++) {
    const a = (q * Math.PI) / 2;
    const t = (a - a0) / sweep;
    if (t > 0 && t < 1) angles.push(a);
  }
  angles.sort((p, q) => (sweep > 0 ? p - q : q - p));
  const out = angles.map((a): Pt => [ux + r * Math.cos(a), uy + r * Math.sin(a)]);
  out[0] = s;
  out[out.length - 1] = e;
  return out;
}

export function circlePoints(c: Pt, r: number): Pt[] {
  const out: Pt[] = [];
  for (let k = 0; k <= 72; k++) {
    const a = (k * TAU) / 72;
    out.push([c[0] + r * Math.cos(a), c[1] + r * Math.sin(a)]);
  }
  return out;
}

function bezier(p: Pt[]): Pt[] {
  if (p.length !== 4) return p;
  const out: Pt[] = [];
  for (let k = 0; k <= 24; k++) {
    const t = k / 24;
    const u = 1 - t;
    const w = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t];
    out.push([w[0] * p[0][0] + w[1] * p[1][0] + w[2] * p[2][0] + w[3] * p[3][0], w[0] * p[0][1] + w[1] * p[1][1] + w[2] * p[2][1] + w[3] * p[3][1]]);
  }
  return out;
}

/** A `pts` list's points, an `(arc …)` among them sampled. */
function ptsOf(pts: Node | null): Pt[] {
  if (!pts) return [];
  const out: Pt[] = [];
  for (const c of pts.slice(1)) {
    if (!Array.isArray(c)) continue;
    if (c[0] === "xy") {
      const p = point(c);
      if (p) out.push(p);
    } else if (c[0] === "arc") {
      const s = point(find(c, "start"));
      const m = point(find(c, "mid"));
      const e = point(find(c, "end"));
      if (s && m && e) out.push(...arcPoints(s, m, e));
    }
  }
  return out;
}

export function strokeWidth(n: Node): number {
  const w = Number(value(find(find(n, "stroke") ?? [], "width")) ?? value(find(n, "width")));
  return Number.isFinite(w) && w > 0 ? w : 0;
}

export function filled(n: Node): boolean {
  const f = find(n, "fill");
  if (!f) return false;
  const v = f.length > 1 && typeof f[1] === "string" ? f[1] : value(find(f, "type"));
  return v === "solid" || v === "yes" || v === "hatch" || v === "reverse_hatch" || v === "cross_hatch";
}

/**
 * A drawn shape (gr_/fp_ line, rect, circle, arc, poly, curve) as polylines on
 * the board, each a run of points. Null for anything else. A closed shape's
 * run ends where it began.
 */
export function shapeRuns(n: Node, p: Placement = IDENTITY): Pt[][] | null {
  const kind = typeof n[0] === "string" ? n[0].replace(/^(gr|fp)_/, "") : "";
  const at = (pt: Pt | null) => (pt ? toBoard(p, pt) : null);
  if (kind === "line") {
    const s = at(point(find(n, "start")));
    const e = at(point(find(n, "end")));
    return s && e ? [[s, e]] : null;
  }
  if (kind === "rect") {
    const s = point(find(n, "start"));
    const e = point(find(n, "end"));
    if (!s || !e) return null;
    const corners: Pt[] = [s, [e[0], s[1]], e, [s[0], e[1]], s];
    return [corners.map((c) => toBoard(p, c))];
  }
  if (kind === "circle") {
    const c = point(find(n, "center"));
    const e = point(find(n, "end"));
    if (!c || !e) return null;
    return [circlePoints(c, Math.hypot(e[0] - c[0], e[1] - c[1])).map((q) => toBoard(p, q))];
  }
  if (kind === "arc") {
    const s = point(find(n, "start"));
    const m = point(find(n, "mid"));
    const e = point(find(n, "end"));
    if (!s || !m || !e) return null;
    return [arcPoints(s, m, e).map((q) => toBoard(p, q))];
  }
  if (kind === "poly") {
    const pts = ptsOf(find(n, "pts"));
    if (!pts.length) return null;
    return [[...pts, pts[0]].map((q) => toBoard(p, q))];
  }
  if (kind === "curve") {
    const pts = bezier(ptsOf(find(n, "pts")));
    return pts.length ? [pts.map((q) => toBoard(p, q))] : null;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Text, measured as KiCad 10.0.8's stroke font draws it (pcbnew's own
// bounding boxes, 2026-12-19). A text's size is KiCad's `(size H W)`: the
// letters' height, then their width. Each glyph's advance is in 1/21 of the
// width, the pen held to a quarter of the smaller of the two, a line's width
// W × (advances − 0.2) + 3 pens, its height 1.17 × (H + 3 pens), each further
// line 1.609944 H, a top or bottom anchor 0.17 × (H + 3 pens) outside the
// glyphs. "WREN rev A" at 2 mm (0.3 mm pen) is 17.928573 × 3.393 mm, and
// "WWWW" at (size 1 3) 13.564284 × 1.6965 mm, as pcbnew says.
// ---------------------------------------------------------------------------

/** Advances of the printable ASCII glyphs (space to ~), in 1/21 of the size. */
const ADVANCE_21 = [
  16, 10, 16, 21, 20, 24, 26, 10, 14, 14, 16, 26, 10, 26, 10, 22, 20, 20, 20, 20, 20, 20, 20, 20, 20, 20, 10, 10, 26, 26, 26, 18, 27, 18, 21, 21, 21, 19, 18, 21, 22, 10, 16, 21, 17, 24, 22, 22, 21, 22,
  21, 20, 16, 22, 18, 24, 20, 18, 20, 14, 14, 14, 12, 16, 8, 19, 19, 18, 19, 18, 12, 19, 19, 10, 10, 17, 11, 28, 19, 19, 19, 19, 13, 17, 12, 19, 16, 22, 17, 16, 17, 14, 20, 14, 15,
];
/** Any other glyph: wider than every non-ASCII glyph measured (© ® ‰ are 36/21; CJK 31/21). */
const OTHER_ADVANCE_21 = 37;

export type HJustify = "left" | "center" | "right";
export type VJustify = "top" | "center" | "bottom";

/** A text's size as KiCad writes it, `(size H W)`: the letters' height and width, mm. One number is both, as `(size s s)`. */
export type TextSize = number | readonly [heightMm: number, widthMm: number];

function heightWidth(size: TextSize): [number, number] {
  return typeof size === "number" ? [size, size] : [size[0], size[1]];
}

/** The pen KiCad draws with: the thickness, held to a quarter of the smaller of the height and width. */
export function penOf(size: TextSize, thicknessMm: number): number {
  const [sizeH, sizeW] = heightWidth(size);
  return Math.min(thicknessMm, Math.min(sizeH, sizeW) / 4);
}

/** One line's drawn width, mm: its advances scale with the text's width. `exact` is false when a glyph's advance was estimated. */
export function lineWidth(line: string, size: TextSize, thicknessMm: number): { width: number; exact: boolean } {
  if (!line.length) return { width: 0, exact: true };
  let units = 0;
  let exact = true;
  for (const ch of line) {
    const c = ch.codePointAt(0)!;
    if (c >= 32 && c <= 126) units += ADVANCE_21[c - 32];
    else {
      units += OTHER_ADVANCE_21;
      exact = false;
    }
  }
  const [, sizeW] = heightWidth(size);
  return { width: Math.max(0, sizeW * (units / 21 - 0.2) + 3 * penOf(size, thicknessMm)), exact };
}

/**
 * The box of a text around its anchor, mm, before it is turned: x right, y
 * down. Mirrored (a back layer's text) flips it left to right about the anchor.
 */
export function textBox(text: string, size: TextSize, thicknessMm: number, h: HJustify = "center", v: VJustify = "center", mirror = false): Box & { exact: boolean } {
  const lines = text.split("\n");
  let w = 0;
  let exact = true;
  for (const l of lines) {
    const m = lineWidth(l, size, thicknessMm);
    w = Math.max(w, m.width);
    exact &&= m.exact;
  }
  const [sizeH] = heightWidth(size);
  const pen = penOf(size, thicknessMm);
  const height = 1.17 * (sizeH + 3 * pen) + (lines.length - 1) * 1.609944 * sizeH;
  const e = 0.17 * (sizeH + 3 * pen);
  const [y1, y2] = v === "top" ? [-e, height - e] : v === "bottom" ? [e - height, e] : [-height / 2, height / 2];
  let [x1, x2] = h === "left" ? [0, w] : h === "right" ? [-w, 0] : [-w / 2, w / 2];
  if (mirror) [x1, x2] = [-x2, -x1];
  return { x1, y1, x2, y2, exact };
}

/** A box around an anchor, turned by `deg` (counterclockwise on the screen) and moved to `at`: the board box around it. */
export function turnedBox(local: Box, at: Pt, deg: number): Box {
  const { cos, sin } = rotation(deg);
  const corners: Pt[] = [
    [local.x1, local.y1],
    [local.x2, local.y1],
    [local.x2, local.y2],
    [local.x1, local.y2],
  ];
  return boxOf(corners.map(([u, v]): Pt => [at[0] + u * cos + v * sin, at[1] - u * sin + v * cos]));
}

/**
 * A text node's (gr_text, fp_text, property) effects: size (height, width),
 * thickness, justification, mirror, hidden. A font with no thickness is drawn
 * with KiCad's default pen, a fifth of the width when bold and an eighth
 * otherwise (pcbnew 10.0.8, 2026-12-19).
 */
export function textEffects(n: Node): { size: readonly [heightMm: number, widthMm: number]; thickness: number; h: HJustify; v: VJustify; mirror: boolean; hidden: boolean } {
  const effects = find(n, "effects");
  const font = effects ? find(effects, "font") : null;
  const sizeNode = font ? find(font, "size") : null;
  const height = num(sizeNode, 1);
  const width = num(sizeNode, 2);
  const thick = font ? num(find(font, "thickness"), 1) : NaN;
  const bold = !!font && (font.includes("bold") || value(find(font, "bold")) === "yes");
  const just = effects ? find(effects, "justify") : null;
  const words = (just ?? []).slice(1).filter((x): x is string => typeof x === "string");
  const sizeH = Number.isFinite(height) && height > 0 ? height : 1;
  // KiCad always writes both; one alone is taken as square.
  const sizeW = Number.isFinite(width) && width > 0 ? width : sizeH;
  const hide = (x: Node | null) => !!x && (x.includes("hide") || value(find(x, "hide")) === "yes");
  return {
    size: [sizeH, sizeW],
    thickness: Number.isFinite(thick) && thick > 0 ? thick : bold ? sizeW / 5 : sizeW / 8,
    h: words.includes("left") ? "left" : words.includes("right") ? "right" : "center",
    v: words.includes("top") ? "top" : words.includes("bottom") ? "bottom" : "center",
    mirror: words.includes("mirror"),
    hidden: hide(n) || hide(effects),
  };
}
