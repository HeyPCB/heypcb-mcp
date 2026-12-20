/**
 * `board_facts_local`: what a KiCad project here is, read from its files
 * alone, no KiCad and no network: the board's format, copper layers,
 * outline, footprints (sides, SMD or through-hole), pads, vias, tracks,
 * zones, nets and title block; the schematic's sheet files and instances.
 *
 * Every count is measured from the file. KiCad 10 boards have no net table
 * at the top any more (each item says `(net "VIN")`), so nets are the
 * distinct names on pads, tracks, vias and zones, with a KiCad 8 or 9
 * board's table. Zones and embedded files are counted by the scanner and
 * never parsed (board-scan.ts).
 */
import { promises as fsp } from "node:fs";
import path from "node:path";
import { find, findAll, parse, sheetFiles, value, type Node } from "./sexpr.ts";
import { parseHeads, readBoard, utf8, NEWEST_CHECKED_BOARD_VERSION, type BoardFile } from "./board-scan.ts";
import { emptyBox, grow, isEmpty, layerOf, placementOf, shapeRuns, IDENTITY, type Placement } from "./board-model.ts";

const round = (v: number, d = 4) => Math.round(v * 10 ** d) / 10 ** d;

export type SheetFacts = { root: string | null; files: string[]; instances: number; missing: string[]; titleBlock: Record<string, string> | null };

function titleBlock(node: Node | null): Record<string, string> | null {
  if (!node) return null;
  const out: Record<string, string> = {};
  for (const k of ["title", "date", "rev", "company"]) {
    const v = value(find(node, k));
    if (v !== null && v !== "") out[k] = utf8(v);
  }
  for (const c of findAll(node, "comment")) if (typeof c[2] === "string" && c[2] !== "") out[`comment${c[1]}`] = utf8(c[2]);
  return Object.keys(out).length ? out : null;
}

/** The span of the list that starts at `at` (strings skipped). */
function listAt(text: string, at: number): string {
  let depth = 0;
  for (let i = at; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 34) {
      for (i++; i < text.length && text.charCodeAt(i) !== 34; i++) if (text.charCodeAt(i) === 92) i++;
    } else if (c === 40) depth++;
    else if (c === 41 && --depth === 0) return text.slice(at, i + 1);
  }
  return "";
}

/** The root schematic's hierarchy: its unique files, the sheet instances using them, sheets missing here, its title block. */
export async function sheetFacts(root: string, stem: string): Promise<SheetFacts> {
  const rootFile = `${stem}.kicad_sch`;
  const texts = new Map<string, string | null>();
  const read = async (rel: string): Promise<string | null> => {
    if (!texts.has(rel)) texts.set(rel, await fsp.readFile(path.join(root, ...rel.split("/")), "latin1").catch(() => null));
    return texts.get(rel)!;
  };
  const top = await read(rootFile);
  if (top === null) return { root: null, files: [], instances: 0, missing: [], titleBlock: null };
  const files = new Set<string>();
  const missing = new Set<string>();
  const children = new Map<string, string[]>();
  let instances = 0;
  const walk = async (rel: string, trail: string[]): Promise<void> => {
    const text = await read(rel);
    if (text === null) {
      missing.add(rel);
      return;
    }
    instances++;
    files.add(rel);
    if (trail.length > 32 || trail.includes(rel)) return;
    let kids = children.get(rel);
    if (!kids) {
      try {
        kids = sheetFiles(text).map((f) => path.posix.normalize(path.posix.join(path.posix.dirname(rel), utf8(f).replace(/\\/g, "/"))));
      } catch {
        kids = [];
      }
      children.set(rel, kids);
    }
    for (const k of kids) await walk(k, [...trail, rel]);
  };
  await walk(rootFile, []);
  let tb: Record<string, string> | null = null;
  const at = top.indexOf("(title_block");
  if (at >= 0) {
    try {
      tb = titleBlock(parse(listAt(top, at)));
    } catch {
      tb = null;
    }
  }
  return { root: rootFile, files: [...files].sort(), instances, missing: [...missing].sort(), titleBlock: tb };
}

export type BoardFacts = Record<string, unknown>;

/** The board's facts from its bytes. */
export function boardFacts(board: BoardFile) {
  const heads = new Map<string, number>();
  for (const n of board.scan.nodes) heads.set(n.head, (heads.get(n.head) ?? 0) + 1);
  const parsed = parseHeads(board, new Set(["general", "layers", "title_block", "net", "footprint", "gr_line", "gr_rect", "gr_circle", "gr_arc", "gr_poly", "gr_curve"]));
  const byHead = (h: string) => parsed.filter((p) => p.node[0] === h).map((p) => p.node);

  const layers = byHead("layers")[0] ?? null;
  const copper = (layers ?? []).slice(1).filter((l): l is Node => Array.isArray(l) && typeof l[1] === "string" && /\.Cu$/.test(l[1])).map((l) => l[1] as string);
  const thickness = Number(value(find(byHead("general")[0] ?? [], "thickness")));
  const versionNode = board.scan.nodes.find((n) => n.head === "generator_version");
  const generator = versionNode ? /"((?:[^"\\]|\\.)*)"/.exec(board.text.slice(versionNode.start, versionNode.end))?.[1] ?? null : null;

  // The outline: Edge.Cuts drawn on the board and inside footprints, arcs included.
  const outline = emptyBox();
  let edgeItems = 0;
  const onEdge = (n: Node, p: Placement = IDENTITY) => {
    if (layerOf(n) !== "Edge.Cuts") return;
    const runs = shapeRuns(n, p);
    if (!runs) return;
    edgeItems++;
    for (const run of runs) for (const pt of run) grow(outline, pt);
  };
  for (const h of ["gr_line", "gr_rect", "gr_circle", "gr_arc", "gr_poly", "gr_curve"]) for (const n of byHead(h)) onEdge(n);

  const nets = new Set<string>();
  const table = byHead("net");
  for (const n of table) if (typeof n[2] === "string" && n[2]) nets.add(n[2]);
  const fp = { total: 0, top: 0, bottom: 0, smd: 0, throughHole: 0, other: 0, dnp: 0, excludedFromBom: 0 };
  const pads = { total: 0, throughHole: 0, smd: 0, npth: 0, other: 0 };
  for (const f of byHead("footprint")) {
    fp.total++;
    if (layerOf(f) === "B.Cu") fp.bottom++;
    else fp.top++;
    const words = (find(f, "attr") ?? []).slice(1).filter((x): x is string => typeof x === "string");
    if (words.includes("smd")) fp.smd++;
    else if (words.includes("through_hole")) fp.throughHole++;
    else fp.other++;
    if (words.includes("dnp") || value(find(f, "dnp")) === "yes") fp.dnp++;
    if (words.includes("exclude_from_bom") || value(find(f, "exclude_from_bom")) === "yes") fp.excludedFromBom++;
    const p = placementOf(f);
    for (const c of f.slice(1)) {
      if (!Array.isArray(c)) continue;
      if (c[0] === "pad") {
        pads.total++;
        const type = c[2];
        if (type === "thru_hole") pads.throughHole++;
        else if (type === "smd") pads.smd++;
        else if (type === "np_thru_hole") pads.npth++;
        else pads.other++;
        const net = find(c, "net");
        // KiCad 8 and 9: (net 3 "GND"); KiCad 10: (net "GND").
        const name = net ? (net.length > 2 ? net[2] : table.length ? null : net[1]) : null;
        if (typeof name === "string" && name) nets.add(name);
      } else if (typeof c[0] === "string" && /^fp_(line|rect|circle|arc|poly|curve)$/.test(c[0])) {
        onEdge(c, p);
      }
    }
  }
  // A KiCad 10 track, via or zone names its net: read it off its own bytes, unparsed.
  const NAMED = /\(net\s+"((?:[^"\\]|\\.)*)"\)/;
  const ZONE_NAMED = /\(net_name\s+"((?:[^"\\]|\\.)*)"\)/;
  let ruleAreas = 0;
  for (const n of board.scan.nodes) {
    if (n.head === "segment" || n.head === "arc" || n.head === "via") {
      const m = NAMED.exec(board.text.slice(n.start, n.end));
      if (m && m[1]) nets.add(m[1]);
    } else if (n.head === "zone") {
      const head = board.text.slice(n.start, Math.min(n.end, n.start + 4096));
      const m = ZONE_NAMED.exec(head) ?? NAMED.exec(head);
      if (m && m[1]) nets.add(m[1]);
      if (/\(keepout[\s)]/.test(head)) ruleAreas++;
    }
  }

  const tb = titleBlock(byHead("title_block")[0] ?? null);
  return {
    version: board.version,
    ...(board.version !== null && board.version > NEWEST_CHECKED_BOARD_VERSION ? { versionNote: `Format ${board.version} is newer than the newest these tools were checked against (${NEWEST_CHECKED_BOARD_VERSION}, KiCad 10.0).` } : {}),
    generatorVersion: generator,
    bytes: board.buf.length,
    copperLayers: { count: copper.length, names: copper },
    thicknessMm: Number.isFinite(thickness) ? thickness : null,
    outline: isEmpty(outline)
      ? { widthMm: null, heightMm: null, edgeItems: 0, note: "No Edge.Cuts drawing: the board has no outline yet." }
      : { x: round(outline.x1), y: round(outline.y1), widthMm: round(outline.x2 - outline.x1), heightMm: round(outline.y2 - outline.y1), edgeItems },
    footprints: fp,
    pads,
    vias: heads.get("via") ?? 0,
    tracks: { segments: heads.get("segment") ?? 0, arcs: heads.get("arc") ?? 0 },
    zones: { total: heads.get("zone") ?? 0, ruleAreas },
    nets: { count: nets.size, ...(table.length ? { tableEntries: table.length } : {}) },
    drawings: Object.fromEntries([...heads].filter(([h]) => /^gr_/.test(h)).sort()),
    groups: heads.get("group") ?? 0,
    embeddedFiles: heads.has("embedded_files"),
    titleBlock: tb,
  };
}

/** Facts of a project: its board's and its schematic's, each read alone. */
export async function projectFacts(root: string, stem: string, board: string | null): Promise<Record<string, unknown>> {
  const t0 = Date.now();
  const facts = board ? boardFacts(await readBoard(board)) : null;
  const boardMs = Date.now() - t0;
  const t1 = Date.now();
  const sch = await sheetFacts(root, stem);
  return {
    root,
    stem,
    board: board ? { file: path.basename(board), ...facts } : null,
    schematic: sch.root
      ? { root: sch.root, sheetFiles: sch.files.length, sheetInstances: sch.instances, files: sch.files.slice(0, 200), ...(sch.missing.length ? { missing: sch.missing } : {}), titleBlock: sch.titleBlock }
      : null,
    ms: { board: boardMs, schematic: Date.now() - t1 },
  };
}
