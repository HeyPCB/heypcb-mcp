/**
 * What an edit changed on a board, read from the .kicad_pcb itself, for
 * check_local's compare (kicad-local.ts): which findings are at the change
 * and which differ elsewhere, on items the change did not touch.
 *
 * Every top-level item of a board (a footprint, track, arc, via, zone,
 * drawing, text, dimension, target or table) is a row: a hash of its bytes,
 * its box on the board in mm (a footprint's around its pads, drawings and
 * shown texts; a zone's around its outline, never its fill), its layer, the
 * nets of its copper (named as KiCad's reports print them: the file's
 * `{slash}` is a "/") and a label (a footprint's reference, a text's words).
 * A DRC's check keeps the rows of the board it read beside its report
 * (`.heypcb/checks/board-<hash>.json`, about 2 MB for VME-WREN's 34,500
 * items), so a later compare can set the board as it is now against the
 * board as it was. The rows only one of the two holds are the change: an
 * item added, removed or edited (a moved via is its old row and its new
 * one), with their boxes and nets. The board-wide nodes (setup, layers,
 * general, the title block, the board's properties, embedded fonts, and any
 * node kind not known here) are hashed whole: one that changed can move
 * findings anywhere. KiCad 8 and 9's net table is kept by number, so a net
 * renamed there (its tracks' bytes unchanged) is a changed net.
 *
 * A finding is at the change when it names a changed item or a net whose
 * copper changed (a skew finding also when it is measured against such a
 * net, or its rule measures one), or when one of its items or places lies
 * within `AT_CHANGE_MARGIN_MM` of a changed item's box, or when it cannot be
 * placed at all. Any other finding the two reports do not share names only
 * items whose bytes are the same on both boards, away from the change:
 * KiCad's DRC gives some rules differently from run to run on the same
 * bytes, so such a finding is said apart, and never as the change's.
 */
import { createHash } from "node:crypto";
import { find, findAll, value, type Node } from "./sexpr.ts";
import { parseNode, utf8, type BoardFile, type TopNode } from "./board-scan.ts";
import { arcPoints, boxOf, emptyBox, grow, isEmpty, layerOf, layersOf, num, placementOf, point, rotation, shapeRuns, strokeWidth, textBox, textEffects, toBoard, turnedBox, type Box, type Placement, type Pt } from "./board-model.ts";
import { boxGap, dimensionLines, zoneHeader } from "./silk-judge.ts";
import { measuredText, TextVars } from "./text-vars.ts";
import type { Finding } from "./kicad-cli.ts";

/** How near a changed item a finding is at the change: a few clearances (a board's are under 1 mm), not a region. */
export const AT_CHANGE_MARGIN_MM = 3;

/** One top-level item of a board. `uid` is a hash of its own uuid, so an item's old and new rows can be paired. */
export type Row = { head: string; hash: string; uid: string; box: Box | null; layer: string; cu: boolean; nets: string[]; label: string };

export type BoardItems = {
  /** The sha256 of the board's bytes. */
  sha: string;
  rows: Row[];
  /** A hash of each board-wide node kind, by head. */
  wide: Record<string, string>;
  /** KiCad 8 and 9's net table: names by net number, unescaped as `kicadUnescape` does. Null for KiCad 10, whose items name their nets. */
  netTable: string[] | null;
  /** Every uuid on the board (a footprint's pads, drawings and texts too) to its row; made only when asked. */
  uuids?: Map<string, number>;
  ms: number;
};

const TRACKS = new Set(["segment", "arc", "via"]);
const DRAWINGS = new Set(["gr_line", "gr_rect", "gr_circle", "gr_arc", "gr_poly", "gr_curve"]);
const ITEMS = new Set(["footprint", ...TRACKS, "zone", ...DRAWINGS, "gr_text", "gr_text_box", "dimension", "target", "table"]);
/** Nodes no DRC finding reads: the file's stamps, the page size, groups, tuning patterns' records, reference pictures, embedded models. */
const NO_EFFECT = new Set(["version", "generator", "generator_version", "paper", "group", "generated", "image", "embedded_files"]);
const FP_SHAPES = new Set(["fp_line", "fp_rect", "fp_circle", "fp_arc", "fp_poly", "fp_curve"]);
const UUID = /\(uuid\s+"([^"]+)"\)/g;

const hash = (data: Uint8Array | string, n: number) => createHash("sha1").update(data).digest("base64url").slice(0, n);
const isCopper = (layer: string) => /\.Cu$/.test(layer) || layer === "F&B.Cu";
const unescape = (s: string) => utf8(s.replace(/\\(.)/g, (_m, c: string) => (c === "n" ? "\n" : c === "t" ? "\t" : c)));

/** KiCad's named escapes (string_utils.cpp's UnescapeString). */
const KICAD_ESCAPES = new Map([
  ["dblquote", '"'],
  ["quote", "'"],
  ["lt", "<"],
  ["gt", ">"],
  ["backslash", "\\"],
  ["slash", "/"],
  ["bar", "|"],
  ["comma", ","],
  ["colon", ":"],
  ["space", " "],
  ["dollar", "$"],
  ["tab", "\t"],
  ["return", "\n"],
  ["brace", "{"],
]);

/**
 * A net's name as KiCad's reports print it, from the board file's own spelling. The file escapes a "/" inside a
 * label's or a pin's words as `{slash}` ("Net-(IC40-RT{slash}CLK)", 12 of VME-WREN's nets), and a DRC report's item
 * descriptions print the name unescaped ("Track [Net-(IC40-RT/CLK)] on F.Cu"). This is KiCad's UnescapeString: a
 * named escape is its character; an unknown name, or braces after `$`, `~`, `^` or `_` (a variable, an overbar, a
 * superscript, a subscript), keep their braces with what is inside unescaped; an unclosed brace is kept as written.
 */
export function kicadUnescape(s: string): string {
  if (s.length <= 2 || !s.includes("{")) return s;
  let out = "";
  let prev = "";
  let ch = "";
  for (let i = 0; i < s.length; i++) {
    prev = ch;
    ch = s[i];
    if (ch !== "{") {
      out += ch;
      continue;
    }
    let token = "";
    let depth = 1;
    let closed = false;
    for (i++; i < s.length; i++) {
      ch = s[i];
      if (ch === "{") depth++;
      else if (ch === "}") depth--;
      if (depth <= 0) {
        closed = true;
        break;
      }
      token += ch;
    }
    if (!closed) out += `{${kicadUnescape(token)}`;
    else if (prev === "$" || prev === "~" || prev === "^" || prev === "_") out += `{${kicadUnescape(token)}}`;
    else out += KICAD_ESCAPES.get(token) ?? `{${kicadUnescape(token)}}`;
  }
  return out;
}

function addBox(b: Box, x: Box | null): void {
  if (!x || isEmpty(x)) return;
  grow(b, [x.x1, x.y1]);
  grow(b, [x.x2, x.y2]);
}

function points(n: Node | null): Pt[] {
  return n ? findAll(n, "xy").map(point).filter((q): q is Pt => !!q) : [];
}

type NetOf = (net: Node | null) => string | null;

/** A pad's box on the board: its size turned to its (absolute) angle, a custom pad's primitives too. */
function padBox(c: Node, p: Placement): Box | null {
  const at = point(find(c, "at"));
  const size = point(find(c, "size"));
  if (!at || !size) return null;
  const deg = Number.isFinite(num(find(c, "at"), 3)) ? num(find(c, "at"), 3) : 0;
  const padAt = toBoard(p, at);
  const box = turnedBox({ x1: -size[0] / 2, y1: -size[1] / 2, x2: size[0] / 2, y2: size[1] / 2 }, padAt, deg);
  const prims = find(c, "primitives");
  if (prims) {
    const pp: Placement = { x: padAt[0], y: padAt[1], deg, ...rotation(deg) };
    for (const prim of prims.slice(1)) {
      if (!Array.isArray(prim)) continue;
      const w = strokeWidth(prim) / 2;
      for (const run of shapeRuns(prim, pp) ?? []) for (const q of run) addBox(box, { x1: q[0] - w, y1: q[1] - w, x2: q[0] + w, y2: q[1] + w });
    }
  }
  return box;
}

/**
 * A text's box (gr_text, fp_text, property, a dimension's text), its variables as `vars` reads them (an unknown one
 * wide). A text that draws nothing (hidden, or empty) is its anchor for a board text, and nothing in a footprint.
 */
function textNodeBox(n: Node, raw: string, layer: string, vars: TextVars, p: Placement | null, fp?: Node): Box | null {
  const fx = textEffects(n);
  const at = point(find(n, "at"));
  if (!at) return null;
  if (fx.hidden || !raw) return p ? null : boxOf([at]);
  const deg = Number.isFinite(num(find(n, "at"), 3)) ? num(find(n, "at"), 3) : 0;
  const { measured } = measuredText(raw, vars.resolver(layer, fp));
  // A footprint text's and a board text's angle are both the board's (KiCad writes them absolute).
  const box = turnedBox(textBox(measured, fx.size, fx.thickness, fx.h, fx.v, fx.mirror), p ? toBoard(p, at) : at, deg);
  // A board's TrueType text keeps its glyphs' outlines, in the board's coordinates: they are where it is drawn.
  const cache = p ? null : find(n, "render_cache");
  if (cache) for (const poly of findAll(cache, "polygon")) for (const q of points(find(poly, "pts"))) grow(box, q);
  return box;
}

/** A text box's frame (gr_text_box, fp_text_box): its start and end, or its points, and its border. */
function frameBox(n: Node, p: Placement | null): Box | null {
  const s = point(find(n, "start"));
  const e = point(find(n, "end"));
  const pts = s && e ? [s, [e[0], s[1]] as Pt, e, [s[0], e[1]] as Pt] : points(find(n, "pts"));
  if (!pts.length) return null;
  return boxOf(p ? pts.map((q) => toBoard(p, q)) : pts, strokeWidth(n) / 2);
}

function dimensionBox(n: Node, vars: TextVars, layer: string): Box | null {
  const b = emptyBox();
  const lines = dimensionLines(n);
  if (lines) for (const s of lines) addBox(b, boxOf([s.a, s.b], s.r));
  else for (const q of points(find(n, "pts"))) grow(b, q);
  const tx = find(n, "gr_text");
  if (tx) addBox(b, textNodeBox(tx, typeof tx[1] === "string" ? utf8(tx[1]) : "", layer, vars, null));
  return isEmpty(b) ? null : b;
}

/** A footprint's reference: its Reference property (KiCad 8 on), or its old `fp_text reference`. */
function reference(fp: Node): string {
  for (const p of findAll(fp, "property")) if (p[1] === "Reference" && typeof p[2] === "string") return utf8(p[2]);
  for (const t of findAll(fp, "fp_text")) if (t[1] === "reference" && typeof t[2] === "string") return utf8(t[2]);
  return "";
}

/**
 * A footprint's box around everything of it a DRC reads: its pads, its drawings, its shown texts, its text
 * boxes, zones and dimensions (KiCad writes those two in the board's coordinates), and its own place. With
 * `kids`, each child's own box by its uuid.
 */
export function footprintGeometry(fp: Node, vars: TextVars, net: NetOf, kids?: Map<string, Box>): { box: Box | null; nets: string[]; pads: number } {
  const p = placementOf(fp);
  const b = emptyBox();
  grow(b, [p.x, p.y]);
  const nets = new Set<string>();
  let pads = 0;
  vars.addFootprint(fp);
  for (const c of fp.slice(1)) {
    if (!Array.isArray(c) || typeof c[0] !== "string") continue;
    const h = c[0];
    let box: Box | null = null;
    if (h === "pad") {
      pads++;
      const name = net(find(c, "net"));
      if (name) nets.add(name);
      box = padBox(c, p);
    } else if (FP_SHAPES.has(h)) {
      const runs = shapeRuns(c, p);
      box = runs ? boxOf(runs.flat(), strokeWidth(c) / 2) : null;
    } else if (h === "fp_text" || h === "property") box = textNodeBox(c, typeof c[2] === "string" ? utf8(c[2]) : "", layerOf(c), vars, p, fp);
    else if (h === "fp_text_box") box = frameBox(c, p);
    else if (h === "zone") {
      const pts = points(find(find(c, "polygon") ?? ["polygon"], "pts"));
      box = pts.length ? boxOf(pts) : null;
    } else if (h === "dimension") box = dimensionBox(c, vars, layerOf(c));
    else continue;
    addBox(b, box);
    if (kids && box) {
      const u = value(find(c, "uuid"));
      if (u) kids.set(u, box);
    }
  }
  return { box: isEmpty(b) ? null : b, nets: [...nets].sort(), pads };
}

/**
 * The net names a board's items carry, as KiCad's reports print them (`kicadUnescape`): by number from KiCad 8 and
 * 9's table, or as each KiCad 10 item names its own.
 */
function netReader(table: string[] | null): NetOf {
  return (net) => {
    if (!net) return null;
    let name: string | null = null;
    // A pad in KiCad 8 and 9: (net 3 "GND"); a track there: (net 3), named by the table; anything in KiCad 10: (net "GND").
    if (typeof net[2] === "string") name = kicadUnescape(utf8(net[2]));
    else if (typeof net[1] === "string") name = table && /^\d+$/.test(net[1]) ? (table[Number(net[1])] ?? null) : kicadUnescape(utf8(net[1]));
    return name || null;
  };
}

/** A zone's row, from its header: its fill (most of a big board's bytes) is never parsed. */
function zoneRow(text: string, top: TopNode, table: string[] | null): Omit<Row, "hash" | "uid"> & { own: string | null } {
  const z = zoneHeader(text, top);
  const span = text.slice(top.start, Math.min(top.end, top.start + 4096));
  const keepout = /\(keepout[\s)]/.test(span);
  let name = /\(net_name\s+"((?:[^"\\]|\\.)*)"\)/.exec(span)?.[1] ?? /\(net\s+"((?:[^"\\]|\\.)*)"\)/.exec(span)?.[1] ?? null;
  if (name !== null) name = kicadUnescape(unescape(name));
  else {
    const n = /\(net\s+(\d+)\)/.exec(span)?.[1];
    name = n !== undefined && table ? (table[Number(n)] ?? null) : null;
  }
  const own = /\(uuid\s+"([^"]+)"\)/.exec(span)?.[1] ?? null;
  const cu = !keepout && z.layers.some(isCopper);
  return { head: "zone", box: z.outline.length ? boxOf(z.outline) : null, layer: z.layers.length === 1 ? z.layers[0] : z.layers.length ? `${z.layers.length} layers` : "", cu, nets: cu && name ? [name] : [], label: keepout ? "rule area" : "", own };
}

function itemRow(head: string, n: Node, net: NetOf, vars: TextVars): Omit<Row, "hash" | "uid"> & { own: string | null } {
  const own = value(find(n, "uuid"));
  const layer = layerOf(n);
  const base = { head, layer, cu: false, nets: [] as string[], label: "", own };
  const nets = (cu: boolean) => {
    const name = cu ? net(find(n, "net")) : null;
    return name ? [name] : [];
  };
  if (head === "segment" || head === "arc") {
    const s = point(find(n, "start"));
    const e = point(find(n, "end"));
    const m = head === "arc" ? point(find(n, "mid")) : null;
    const w = num(find(n, "width"), 1);
    const pts = s && e ? (m ? arcPoints(s, m, e) : [s, e]) : [];
    return { ...base, box: pts.length ? boxOf(pts, Number.isFinite(w) && w > 0 ? w / 2 : 0) : null, cu: true, nets: nets(true) };
  }
  if (head === "via") {
    const at = point(find(n, "at"));
    const size = num(find(n, "size"), 1);
    return { ...base, layer: layersOf(n).join("-"), box: at ? boxOf([at], Number.isFinite(size) && size > 0 ? size / 2 : 0) : null, cu: true, nets: nets(true) };
  }
  if (head === "footprint") {
    const g = footprintGeometry(n, vars, net);
    return { ...base, box: g.box, cu: g.pads > 0, nets: g.nets, label: reference(n) };
  }
  const cu = isCopper(layer);
  if (DRAWINGS.has(head)) {
    const runs = shapeRuns(n);
    return { ...base, box: runs ? boxOf(runs.flat(), strokeWidth(n) / 2) : null, cu, nets: nets(cu) };
  }
  if (head === "gr_text") {
    const raw = typeof n[1] === "string" ? utf8(n[1]) : "";
    return { ...base, box: textNodeBox(n, raw, layer, vars, null), cu, label: raw.slice(0, 60) };
  }
  if (head === "gr_text_box") return { ...base, box: frameBox(n, null), cu };
  if (head === "dimension") return { ...base, box: dimensionBox(n, vars, layer), cu };
  if (head === "target") {
    const at = point(find(n, "at"));
    const size = num(find(n, "size"), 1);
    const pen = num(find(n, "width"), 1);
    const r = (Number.isFinite(size) && size > 0 ? size / 2 : 0) + (Number.isFinite(pen) && pen > 0 ? pen / 2 : 0);
    return { ...base, box: at ? boxOf([at], r) : null, cu };
  }
  // A table: its cells tile it.
  const pts: Pt[] = [];
  for (const cell of findAll(find(n, "cells") ?? ["cells"], "table_cell")) {
    for (const k of ["start", "end"]) {
      const q = point(find(cell, k));
      if (q) pts.push(q);
    }
    pts.push(...points(find(cell, "pts")));
  }
  return { ...base, box: pts.length ? boxOf(pts, strokeWidth(find(n, "border") ?? ["border"]) / 2) : null, cu };
}

/** The rows of a board, with (when asked) every uuid on it pointing at its row. About a second on a 70 MB board. */
export function boardItems(board: Pick<BoardFile, "buf" | "text" | "scan" | "sha256">, opts: { uuids?: boolean } = {}): BoardItems {
  const t0 = Date.now();
  const { text, buf } = board;
  const nodes = board.scan.nodes;
  let table: string[] | null = null;
  for (const top of nodes) {
    if (top.head !== "net") continue;
    const n = parseNode(text, top);
    if (typeof n[1] === "string" && /^\d+$/.test(n[1])) (table ??= [])[Number(n[1])] = typeof n[2] === "string" ? kicadUnescape(utf8(n[2])) : "";
  }
  const net = netReader(table);
  const vars = new TextVars(board);
  const rows: Row[] = [];
  const wideParts = new Map<string, string[]>();
  const uuids = opts.uuids ? new Map<string, number>() : undefined;
  for (const top of nodes) {
    const head = top.head;
    if (head === "net" || NO_EFFECT.has(head)) continue;
    const h = hash(buf.subarray(top.start, top.end), 12);
    if (!ITEMS.has(head)) {
      const list = wideParts.get(head);
      if (list) list.push(h);
      else wideParts.set(head, [h]);
      continue;
    }
    let r: Omit<Row, "hash" | "uid"> & { own: string | null };
    try {
      r = head === "zone" ? zoneRow(text, top, table) : itemRow(head, parseNode(text, top), net, vars);
    } catch {
      // An item this read cannot parse has no place: a change to it is read as one that can move findings anywhere.
      r = { head, box: null, layer: "", cu: true, nets: [], label: "", own: null };
    }
    const { own, ...rest } = r;
    const i = rows.length;
    rows.push({ ...rest, hash: h, uid: own ? hash(own, 8) : "" });
    if (uuids) {
      if (head === "footprint") {
        for (const m of text.slice(top.start, top.end).matchAll(UUID)) if (!uuids.has(m[1])) uuids.set(m[1], i);
      } else if (own && !uuids.has(own)) uuids.set(own, i);
    }
  }
  const wide: Record<string, string> = {};
  for (const [head, list] of [...wideParts].sort((a, b) => (a[0] < b[0] ? -1 : 1))) wide[head] = list.length === 1 ? list[0] : hash(list.join(","), 12);
  return { sha: board.sha256, rows, wide, netTable: table, ...(uuids ? { uuids } : {}), ms: Date.now() - t0 };
}

// ---------------------------------------------------------------------------
// Kept beside a report: the rows packed into tables.
// ---------------------------------------------------------------------------

type PackedRow = [number, string, string, number | null, number | null, number | null, number | null, number, 0 | 1, number[], string?];
export type PackedItems = { version: 1; sha: string; heads: string[]; layers: string[]; nets: string[]; netTable: string[] | null; wide: Record<string, string>; rows: PackedRow[] };

const down = (v: number) => Math.floor(v * 1000) / 1000;
const up = (v: number) => Math.ceil(v * 1000) / 1000;

export function packItems(items: BoardItems): PackedItems {
  const tables = { heads: new Map<string, number>(), layers: new Map<string, number>(), nets: new Map<string, number>() };
  const at = (m: Map<string, number>, v: string) => {
    let i = m.get(v);
    if (i === undefined) m.set(v, (i = m.size));
    return i;
  };
  const rows = items.rows.map((r): PackedRow => {
    const b = r.box;
    const row: PackedRow = [at(tables.heads, r.head), r.hash, r.uid, b ? down(b.x1) : null, b ? down(b.y1) : null, b ? up(b.x2) : null, b ? up(b.y2) : null, at(tables.layers, r.layer), r.cu ? 1 : 0, r.nets.map((n) => at(tables.nets, n))];
    if (r.label) row.push(r.label);
    return row;
  });
  return { version: 1, sha: items.sha, heads: [...tables.heads.keys()], layers: [...tables.layers.keys()], nets: [...tables.nets.keys()], netTable: items.netTable, wide: items.wide, rows };
}

/** The rows kept of the board whose bytes hash to `sha`, or null when `j` is not such a record. */
export function unpackItems(j: unknown, sha: string): BoardItems | null {
  const p = j as PackedItems | null;
  if (!p || p.version !== 1 || p.sha !== sha || !Array.isArray(p.rows) || !Array.isArray(p.heads) || !Array.isArray(p.layers) || !Array.isArray(p.nets) || !p.wide || typeof p.wide !== "object") return null;
  const rows: Row[] = [];
  for (const r of p.rows) {
    if (!Array.isArray(r) || typeof p.heads[r[0]] !== "string" || typeof r[1] !== "string" || !Array.isArray(r[9])) return null;
    const box = [r[3], r[4], r[5], r[6]].every((v) => typeof v === "number") ? { x1: r[3]!, y1: r[4]!, x2: r[5]!, y2: r[6]! } : null;
    rows.push({ head: p.heads[r[0]], hash: r[1], uid: typeof r[2] === "string" ? r[2] : "", box, layer: p.layers[r[7]] ?? "", cu: r[8] === 1, nets: r[9].map((i) => p.nets[i]).filter((n): n is string => typeof n === "string"), label: typeof r[10] === "string" ? r[10] : "" });
  }
  return { sha, rows, wide: p.wide, netTable: Array.isArray(p.netTable) ? p.netTable : null, ms: 0 };
}

// ---------------------------------------------------------------------------
// The change, and where a finding is against it.
// ---------------------------------------------------------------------------

export type Change = {
  /** Why any finding may be the change's (an input besides the board changed, a board-wide node, an item whose place could not be read); empty when none. */
  anywhere: string[];
  /** Indices of the after board's rows whose bytes the board before did not hold. */
  added: number[];
  /** The board before's rows whose bytes the board after does not hold. */
  removed: Row[];
  /** Zones counted as changed because the DRC refilled them around changed copper (after rows). */
  refilled: number[];
  /** The changed items' boxes, each grown by the margin. */
  boxes: Box[];
  /** Nets whose copper changed. */
  nets: Set<string>;
  marginMm: number;
};

/** A changed item as the answer names it. */
export function describeRow(r: Row): string {
  const net = r.nets.length === 1 ? ` [${r.nets[0]}]` : r.nets.length ? ` [${r.nets.length} nets]` : "";
  const on = r.layer ? ` on ${r.layer}` : "";
  if (r.head === "footprint") return `footprint ${r.label || "(no reference)"}`;
  if (r.head === "segment") return `track${net}${on}`;
  if (r.head === "arc") return `track arc${net}${on}`;
  if (r.head === "via") return `via${net}`;
  if (r.head === "zone") return `${r.label || "zone"}${net}${on}`;
  if (r.head === "gr_text") return `text ${JSON.stringify(r.label)}${on}`;
  return `${r.head.replace(/^gr_/, "")}${on}`;
}

export function boardChange(before: BoardItems, after: BoardItems, opts: { otherFiles: string[]; refilled: boolean; marginMm?: number }): Change {
  const margin = opts.marginMm ?? AT_CHANGE_MARGIN_MM;
  const had = new Set(before.rows.map((r) => r.hash));
  const has = new Set(after.rows.map((r) => r.hash));
  const added: number[] = [];
  after.rows.forEach((r, i) => {
    if (!had.has(r.hash)) added.push(i);
  });
  const removed = before.rows.filter((r) => !has.has(r.hash));
  const anywhere: string[] = [];
  if (opts.otherFiles.length) anywhere.push(`${opts.otherFiles.join(", ")} changed besides the board`);
  for (const head of [...new Set([...Object.keys(before.wide), ...Object.keys(after.wide)])].sort()) {
    if (before.wide[head] !== after.wide[head]) anywhere.push(`the board's ${head} changed`);
  }
  const changed = [...added.map((i) => after.rows[i]), ...removed];
  for (const r of changed) if (!r.box) anywhere.push(`a changed ${describeRow(r)} has no place this compare could read`);
  const nets = new Set<string>();
  for (const r of changed) if (r.cu) for (const n of r.nets) nets.add(n);
  // KiCad 8 and 9 name a track's net by number: a number whose name changed is a changed net, though no track changed.
  const t0 = before.netTable ?? [];
  const t1 = after.netTable ?? [];
  if (before.netTable || after.netTable) {
    for (let i = 0; i < Math.max(t0.length, t1.length); i++) {
      if ((t0[i] ?? null) === (t1[i] ?? null)) continue;
      if (t0[i]) nets.add(t0[i]);
      if (t1[i]) nets.add(t1[i]);
    }
  }
  const grownBy = (b: Box, m: number): Box => ({ x1: b.x1 - m, y1: b.y1 - m, x2: b.x2 + m, y2: b.y2 + m });
  const boxes = changed.filter((r) => r.box).map((r) => grownBy(r.box!, margin));
  // A DRC that refills the zones fills them again around the copper that changed: those zones count as changed.
  const refilled: number[] = [];
  if (opts.refilled) {
    const cuBoxes = changed.filter((r) => r.cu && r.box).map((r) => grownBy(r.box!, margin));
    after.rows.forEach((r, i) => {
      // A zone that changed itself is in the change already.
      if (r.head !== "zone" || !r.cu || !r.box || !had.has(r.hash)) return;
      if (!cuBoxes.some((b) => boxGap(b, r.box!) === 0)) return;
      refilled.push(i);
      boxes.push(grownBy(r.box, margin));
      for (const n of r.nets) nets.add(n);
    });
  }
  return { anywhere, added, removed, refilled, boxes, nets, marginMm: margin };
}

/** Whether anything on the board changed that a finding could be at. */
export function nothingChanged(c: Change): boolean {
  return !c.anywhere.length && !c.added.length && !c.removed.length && !c.nets.size;
}

const r2 = (v: number) => Math.round(v * 100) / 100;
const r3 = (v: number) => Math.round(v * 1000) / 1000;
const boxOut = (b: Box) => ({ x1: r3(b.x1), y1: r3(b.y1), x2: r3(b.x2), y2: r3(b.y2) });

/**
 * The net a finding's item names: KiCad writes it in brackets before " on " or " of " ("Track [GND] on F.Cu",
 * "Pad 2 [/bus[0]] of R1 on F.Cu"), so a net whose name holds a bracket is read whole.
 */
export function netOfItem(text: string): string | null {
  const m = /\[(.*)\](?= (?:on|of) )/.exec(text)?.[1] ?? /\[([^\]]+)\]/.exec(text)?.[1] ?? null;
  return m && m !== "<no net>" ? m : null;
}

/** A changed net an item's description names, read as `netOfItem` reads it or found in it in brackets. */
function changedNetOf(text: string, nets: Set<string>): string | null {
  const net = netOfItem(text);
  if (net && nets.has(net)) return net;
  if (text.includes("[")) for (const n of nets) if (text.includes(`[${n}]`)) return n;
  return null;
}

/**
 * The net a skew finding is measured against: KiCad sets each net of a skew rule against the rule's longest and
 * names that one in the message, in the board file's spelling ("target net length 48.0000 mm (from
 * Net-(R1-RT{slash}CLK)); actual 40.0000 mm)", kicad-cli 10.0.8), while the finding's items are the offending
 * net's only.
 */
export function skewTarget(message: string): string | null {
  const m = /\(from (.*)\); actual [^;]*$/.exec(message);
  return m ? kicadUnescape(m[1]) : null;
}

/** A skew finding's rule as its message names it: "rule 'skew_ab'" in "(rule 'skew_ab' max skew 1.0000 mm; …". */
function skewRule(message: string): string | null {
  return /\(([^;]*?) (?:max|min) skew /.exec(message)?.[1] ?? null;
}

/** What the change was, for the answer: counts by kind, the items (their old and new boxes paired by uuid), the nets. */
export function changeSummary(c: Change, after: BoardItems, max = 20): Record<string, unknown> {
  const now = c.added.map((i) => after.rows[i]);
  const pairs = new Map<string, Row>();
  for (const r of c.removed) if (r.uid) pairs.set(r.uid, r);
  const items: Array<Record<string, unknown>> = [];
  const byKind: Record<string, number> = {};
  let edited = 0;
  const paired = new Set<Row>();
  for (const r of now) {
    const was = r.uid ? pairs.get(r.uid) : undefined;
    if (was) {
      paired.add(was);
      edited++;
    }
    byKind[r.head] = (byKind[r.head] ?? 0) + 1;
    if (items.length < max) items.push({ how: was ? "changed" : "added", what: describeRow(r), ...(r.box ? { box: boxOut(r.box) } : {}), ...(was?.box && JSON.stringify(boxOut(was.box)) !== JSON.stringify(r.box ? boxOut(r.box) : null) ? { was: boxOut(was.box) } : {}) });
  }
  const gone = c.removed.filter((r) => !paired.has(r));
  for (const r of gone) {
    byKind[r.head] = (byKind[r.head] ?? 0) + 1;
    if (items.length < max) items.push({ how: "removed", what: describeRow(r), ...(r.box ? { box: boxOut(r.box) } : {}) });
  }
  const nets = [...c.nets].sort();
  return {
    added: now.length - edited,
    changed: edited,
    removed: gone.length,
    byKind,
    items,
    ...(now.length + gone.length > items.length ? { itemsTruncated: now.length + gone.length - items.length } : {}),
    nets: nets.slice(0, 50),
    ...(nets.length > 50 ? { netsTruncated: nets.length - 50 } : {}),
    ...(c.refilled.length ? { refilledZones: c.refilled.slice(0, 20).map((i) => describeRow(after.rows[i])) } : {}),
    ...(c.anywhere.length ? { anywhere: c.anywhere.slice(0, 10) } : {}),
    marginMm: c.marginMm,
  };
}

function pointGap(p: Pt, b: Box): number {
  return Math.hypot(Math.max(0, b.x1 - p[0], p[0] - b.x2), Math.max(0, b.y1 - p[1], p[1] - b.y2));
}

/**
 * Where a finding is against a change: why it is at the change, or null when it names only items the change did
 * not touch, none on a net whose copper changed (nor, for a skew finding, of a rule that measures one), all of them
 * and its places away from every changed item.
 */
export class Placer {
  private readonly changedRows: Set<number>;
  private readonly kids = new Map<number, Map<string, Box> | null>();
  private nodes: TopNode[] | null = null;
  private readonly vars: TextVars | null;
  /** Each skew rule the two reports show, with every net its findings name (their items' and their targets). */
  private readonly skewNets: Map<string, Set<string>> | null;

  /**
   * `findings` are both reports' findings: a skew finding is then placed by every net its rule is seen to measure.
   * Without them, a skew finding is the change's whenever any copper changed.
   */
  constructor(
    private readonly change: Change,
    private readonly after: BoardItems & { uuids: Map<string, number> },
    private readonly board: Pick<BoardFile, "text" | "scan"> | null,
    findings?: Finding[]
  ) {
    this.changedRows = new Set([...change.added, ...change.refilled]);
    this.vars = board ? new TextVars(board) : null;
    this.skewNets = findings ? new Map() : null;
    for (const f of findings ?? []) {
      if (f.type !== "skew_out_of_range") continue;
      const rule = skewRule(f.message);
      const target = skewTarget(f.message);
      if (!rule || !target) continue;
      let nets = this.skewNets!.get(rule);
      if (!nets) this.skewNets!.set(rule, (nets = new Set()));
      nets.add(target);
      for (const w of f.where) {
        const n = netOfItem(w.text);
        if (n) nets.add(n);
      }
    }
  }

  /**
   * Why a skew finding is the change's though it names no changed item or net. KiCad sets each net of a skew rule
   * against the rule's longest and names only the offending net's items, so a change to the longest net moves
   * findings on the rule's other nets, wherever they are; and when a net becomes or stops being the longest, the
   * findings before name the old longest. So a skew finding is the change's when it is measured against a changed
   * net, or when its rule, as the two reports show it, measures one. A message that cannot be read so is the
   * change's when any copper changed.
   */
  private skewWhy(f: Finding): string | null {
    const nets = this.change.nets;
    if (!nets.size) return null;
    const target = skewTarget(f.message);
    if (target && nets.has(target)) return `it is measured against ${target}, the longest net of its skew rule, whose copper changed`;
    const rule = skewRule(f.message);
    if (rule && target && this.skewNets) {
      for (const n of [...(this.skewNets.get(rule) ?? [])].sort()) if (nets.has(n)) return `its ${rule} also measures ${n}, whose copper changed, and KiCad sets each net of a skew rule against the rule's longest`;
      return null;
    }
    const first = [...nets].sort()[0];
    return `KiCad sets each net of a skew rule against the rule's longest net, and the change touched the copper of ${first}${nets.size > 1 ? ` and ${nets.size - 1} other net${nets.size === 2 ? "" : "s"}` : ""}`;
  }

  private near(b: Box): boolean {
    return this.change.boxes.some((c) => boxGap(b, c) === 0);
  }

  /** The node of a row: the rows are the board's item nodes in the file's order. */
  private nodeOf(row: number): TopNode | null {
    this.nodes ??= this.board ? this.board.scan.nodes.filter((n) => ITEMS.has(n.head)) : [];
    return this.nodes[row] ?? null;
  }

  /** An item's box: a footprint child's own, parsed (once a footprint) only for a footprint near the change. */
  private boxOf(row: number, uuid: string): Box | null {
    const r = this.after.rows[row];
    if (r.head !== "footprint" || !this.board || !this.vars || !r.box || !this.near(r.box)) return r.box;
    let kids = this.kids.get(row);
    if (kids === undefined) {
      kids = null;
      const top = this.nodeOf(row);
      if (top?.head === "footprint") {
        try {
          kids = new Map();
          footprintGeometry(parseNode(this.board.text, top), this.vars, netReader(this.after.netTable), kids);
        } catch {
          kids = null;
        }
      }
      this.kids.set(row, kids);
    }
    return kids?.get(uuid) ?? r.box;
  }

  place(f: Finding, side: "new" | "gone"): string | null {
    const c = this.change;
    if (c.anywhere.length) return `the change can move findings anywhere: ${c.anywhere[0]}`;
    if (!f.where.length) return "it names no item and has no place, so it cannot be shown away from the change";
    const name = (w: Finding["where"][number]) => w.text || "its item";
    const rows = f.where.map((w) => (w.uuid ? this.after.uuids.get(w.uuid) : undefined));
    // The strongest reason first: a changed item, a changed net, then nearness.
    for (const [k, w] of f.where.entries()) {
      const row = rows[k];
      if (row !== undefined && this.changedRows.has(row)) return `it names ${describeRow(this.after.rows[row])}, which the change touched`;
    }
    for (const w of f.where) {
      const net = changedNetOf(w.text, c.nets);
      if (net) return `it is on ${net}, whose copper changed`;
    }
    if (f.type === "skew_out_of_range") {
      const why = this.skewWhy(f);
      if (why) return why;
    }
    for (const [k, w] of f.where.entries()) {
      const at: Pt | null = typeof w.x === "number" && typeof w.y === "number" ? [w.x, w.y] : null;
      if (at && c.boxes.some((b) => pointGap(at, b) === 0)) return `${name(w)} at (${r2(at[0])}, ${r2(at[1])}) is within ${c.marginMm} mm of a changed item`;
      const row = rows[k];
      const box = row === undefined ? null : this.boxOf(row, w.uuid!);
      if (box && this.near(box)) return `${name(w)} lies within ${c.marginMm} mm of a changed item`;
    }
    // Byte-identical cannot be shown for an item the board does not hold (gone, or its id renewed by KiCad), nor for
    // one with no id; nor away from the change for one with no place.
    for (const [k, w] of f.where.entries()) {
      if (!w.uuid) return `${name(w)} carries no id, so whether it changed is not known`;
      const row = rows[k];
      if (row === undefined) return side === "gone" ? `${name(w)} is not on the board any more` : `${name(w)} was not found on the board (KiCad gives an item a new id when the file's is not a valid one)`;
      if (!this.after.rows[row].box && !(typeof w.x === "number" && typeof w.y === "number")) return `${name(w)} has no place this compare could read`;
    }
    return null;
  }
}
