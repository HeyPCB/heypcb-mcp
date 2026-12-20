/**
 * `add_text_local`: one silkscreen or fab text written into a KiCad board
 * here, at a spot the judge (silk-judge.ts) found clear, by splicing one
 * `gr_text` into the file's bytes. Every other byte stays as it was, so the
 * board's fills, its other drawings and KiCad's own formatting are untouched
 * and nothing needs a refill or a re-save (a silk or fab text is no copper).
 *
 * The node is written as KiCad 10.0 writes it (checked by saving texts
 * through its pcbnew, 2026-12-19, and the same as KiCad 8 and 9 boards hold):
 * tab-indented, `(at x y angle)`, no `justify` when centred, a back layer's
 * text `(justify … mirror)`, numbers to 1 nm with no exponent, `\"`, `\\` and
 * `\n` escaped. It goes among the board's texts in its layer's group, as
 * KiCad writes them (grouped by the layer's number in the file's own table).
 *
 * The write is repair-local.ts's: refused while KiCad holds the board open
 * (its `~<file>.lck`), the original copied beside the board as
 * `.heypcb-<id>.kicad_pcb.bak` first, the board read again and compared just
 * before a rename puts the new bytes in place, under the bound folder's lock
 * when the folder is bound. The backup is kept: to undo, copy it back.
 */
import { randomUUID } from "node:crypto";
import { constants, promises as fsp } from "node:fs";
import path from "node:path";
import { locateProject } from "./kicad-files.ts";
import { okResult, refusal, RefusalError, type Refusal } from "./refusal.ts";
import { resolveTargetDir } from "./safe-path.ts";
import { find, parse, value } from "./sexpr.ts";
import { fmtNum, parseNode, quote, readBoard, scanTop, sha256, NEWEST_CHECKED_BOARD_VERSION, type BoardFile } from "./board-scan.ts";
import { type Box, type HJustify } from "./board-model.ts";
import { autoSpots, gapTo, boxGap, buildField, describe, judgeBox, nearestSpot, shapeBox, CLEARANCE_MM, EDGE_CLEARANCE_MM, Inside, type Field, type Obstacle, type Spot, type TextShape } from "./silk-judge.ts";
import { expandVars, TextVars } from "./text-vars.ts";
import { Workspace, type Workspaces } from "./workspace.ts";
import { keptDrcOf } from "./kicad-local.ts";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

export const TEXT_LAYERS = ["F.SilkS", "B.SilkS", "F.Fab", "B.Fab"] as const;
const ARGS = new Set(["path", "text", "x", "y", "sizeMm", "thicknessMm", "layer", "rotationDeg", "justify", "placement", "maxMoveMm", "dryRun"]);
const PLACEMENTS = ["exact", "nearest", "auto"] as const;

export type EditContext = { home?: string; cwd?: string; protectedDirs: string[]; workspaces: Workspaces };

function bad(error: string, fix = "Call add_text_local again with the arguments its schema describes."): never {
  throw new RefusalError(refusal("bad_arguments", error, fix, { written: false }));
}

const r3 = (v: number) => Math.round(v * 1000) / 1000;
const boxOut = (b: Box) => ({ x1: r3(b.x1), y1: r3(b.y1), x2: r3(b.x2), y2: r3(b.y2), widthMm: r3(b.x2 - b.x1), heightMm: r3(b.y2 - b.y1) });

/** The project's own text rules (`.kicad_pro` → board.design_settings.rules) and text variables, when it has them. */
async function projectRules(root: string, stem: string): Promise<{ minTextHeight: number | null; minTextThickness: number | null; minSilkClearance: number | null; textVariables: Record<string, string> }> {
  const none = { minTextHeight: null, minTextThickness: null, minSilkClearance: null, textVariables: {} };
  try {
    const pro = JSON.parse(await fsp.readFile(path.join(root, `${stem}.kicad_pro`), "utf8"));
    const rules = pro?.board?.design_settings?.rules ?? {};
    const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
    const tv = pro?.text_variables;
    const textVariables = tv && typeof tv === "object" && !Array.isArray(tv) ? Object.fromEntries(Object.entries(tv).filter((e): e is [string, string] => typeof e[1] === "string")) : {};
    return { minTextHeight: n(rules.min_text_height), minTextThickness: n(rules.min_text_thickness), minSilkClearance: n(rules.min_silk_clearance), textVariables };
  } catch {
    return none;
  }
}

/** The file's layer numbers (its `(layers (0 "F.Cu" signal) …)`), which order KiCad's texts. */
function layerNumbers(board: BoardFile): Map<string, number> {
  const out = new Map<string, number>();
  const top = board.scan.nodes.find((n) => n.head === "layers");
  if (!top) return out;
  for (const l of parseNode(board.text, top).slice(1)) {
    if (Array.isArray(l) && typeof l[0] === "string" && typeof l[1] === "string" && /^-?\d+$/.test(l[0])) out.set(l[1], Number(l[0]));
  }
  return out;
}

const SHAPES = new Set(["gr_line", "gr_rect", "gr_circle", "gr_arc", "gr_poly", "gr_curve", "image"]);
const AFTER_TEXTS = new Set(["gr_text_box", "table", "dimension", "target", "segment", "arc", "via", "zone", "group", "generated", "embedded_fonts", "embedded_files"]);

export type Insertion = { at: number; before: boolean; indent: string; tabs: boolean; multiLine: boolean; eol: string };

/** Where the new text goes, and how the file lays out its top level (KiCad: a tab, one node a line). */
export function insertionPoint(board: BoardFile, layer: string): Insertion {
  const nodes = board.scan.nodes;
  const first = nodes[0];
  let indent = "\t";
  let multiLine = true;
  if (first) {
    let i = first.start;
    while (i > 0 && (board.text[i - 1] === " " || board.text[i - 1] === "\t")) i--;
    indent = board.text.slice(i, first.start);
    multiLine = board.text[i - 1] === "\n";
  }
  const tabs = multiLine && indent === "\t";
  // A file saved with Windows line ends keeps them.
  const eol = first && board.text.slice(0, first.start).includes("\r\n") ? "\r\n" : "\n";
  const at = (a: number, before: boolean): Insertion => ({ at: a, before, indent, tabs, multiLine, eol });
  const numbers = layerNumbers(board);
  const mine = numbers.get(layer) ?? Infinity;
  const texts = nodes.filter((n) => n.head === "gr_text");
  if (texts.length) {
    let after: (typeof nodes)[number] | null = null;
    for (const t of texts) {
      const m = /\(layer\s+"([^"]+)"/.exec(board.text.slice(t.start, Math.min(t.end, t.start + 4096)).replace(/^\(gr_text\s+"(?:[^"\\]|\\.)*"/, ""));
      const n = m ? (numbers.get(m[1]) ?? Infinity) : Infinity;
      if (n <= mine) after = t;
    }
    return after ? at(after.end, false) : at(texts[0].start, true);
  }
  const shapes = nodes.filter((n) => SHAPES.has(n.head));
  if (shapes.length) return at(shapes[shapes.length - 1].end, false);
  const next = nodes.find((n) => AFTER_TEXTS.has(n.head));
  if (next) return at(next.start, true);
  return at(board.scan.end - 1, true);
}

export type NewText = { text: string; x: number; y: number; rotationDeg: number; layer: string; sizeMm: number; thicknessMm: number; justify: HJustify; mirror: boolean; uuid: string };

/** The gr_text node, in the file's style: KiCad's tab-indented form, or one line in a hand-written file. */
export function textNode(t: NewText, tabs: boolean, eol = "\n"): string {
  const indent = "\t";
  const just = [t.justify === "center" ? null : t.justify, t.mirror ? "mirror" : null].filter(Boolean).join(" ");
  const at = `(at ${fmtNum(t.x)} ${fmtNum(t.y)} ${fmtNum(t.rotationDeg, 4)})`;
  const size = `(size ${fmtNum(t.sizeMm)} ${fmtNum(t.sizeMm)})`;
  const thick = `(thickness ${fmtNum(t.thicknessMm)})`;
  if (!tabs) {
    return `(gr_text ${quote(t.text)} ${at} (layer ${quote(t.layer)}) (uuid ${quote(t.uuid)}) (effects (font ${size} ${thick})${just ? ` (justify ${just})` : ""}))`;
  }
  const i1 = indent;
  const i2 = indent + indent;
  const i3 = i2 + indent;
  const i4 = i3 + indent;
  return [
    `(gr_text ${quote(t.text)}`,
    `${i2}${at}`,
    `${i2}(layer ${quote(t.layer)})`,
    `${i2}(uuid ${quote(t.uuid)})`,
    `${i2}(effects`,
    `${i3}(font`,
    `${i4}${size}`,
    `${i4}${thick}`,
    `${i3})`,
    ...(just ? [`${i3}(justify ${just})`] : []),
    `${i2})`,
    `${i1})`,
  ].join(eol);
}

/** The board's bytes with `node` spliced in at `p`: everything else byte for byte. */
export function splice(board: BoardFile, p: Insertion, node: string): { buf: Buffer; at: number; inserted: number } {
  const nl = p.multiLine ? p.eol : " ";
  const ind = p.multiLine ? p.indent : "";
  let piece: string;
  if (!p.before) piece = `${nl}${ind}${node}`;
  else if (p.at === board.scan.end - 1) piece = !p.multiLine ? ` ${node}` : board.text[p.at - 1] === "\n" ? `${ind}${node}${p.eol}` : `${p.eol}${ind}${node}${p.eol}`;
  else piece = `${node}${nl}${ind}`;
  const bytes = Buffer.from(piece, "utf8");
  return { buf: Buffer.concat([board.buf.subarray(0, p.at), bytes, board.buf.subarray(p.at)]), at: p.at, inserted: bytes.length };
}

const LOCKS = (root: string, stem: string) => [path.join(root, `~${stem}.kicad_pcb.lck`), path.join(root, `~${stem}.kicad_pro.lck`)];

async function openInKicad(root: string, stem: string): Promise<string | null> {
  for (const f of LOCKS(root, stem)) {
    const st = await fsp.lstat(f).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") throw err;
      return null;
    });
    if (st) return f;
  }
  return null;
}

function kicadOpen(lock: string): RefusalError {
  return new RefusalError(
    refusal("kicad_has_board_open", `KiCad has this board open (${path.basename(lock)} is beside it), so add_text_local did not write: a save there would overwrite the text.`, "Ask the user to save and close the board in KiCad, then call add_text_local again (dryRun: true still previews the spot).", {
      written: false,
      lock,
    })
  );
}

/** repair-local.ts's commit: a temp file, a kept backup, the board read again, then one rename. Returns the backup's path. */
async function commit(board: BoardFile, updated: Buffer, signal?: AbortSignal): Promise<string> {
  const id = randomUUID();
  const backup = path.join(board.root, `.heypcb-${id}.kicad_pcb.bak`);
  const pending = path.join(board.root, `.heypcb-${id}.tmp`);
  const lock = board.file + ".heypcb-repair.lock";
  const exclusive = await fsp.open(lock, "wx", 0o600).catch(() => {
    throw new RefusalError(refusal("board_busy", "Another local edit holds this board.", `Wait for it to finish, then call add_text_local again (if no edit is running, delete ${lock}).`, { written: false, lock }));
  });
  let backedUp = false;
  let committed = false;
  try {
    await fsp.access(board.file, constants.W_OK);
    await fsp.writeFile(pending, updated, { flag: "wx", mode: board.mode });
    await fsp.writeFile(backup, board.buf, { flag: "wx", mode: 0o600 });
    backedUp = true;
    const now = await fsp.readFile(board.file);
    if (sha256(now) !== board.sha256) {
      throw new RefusalError(refusal("board_changed", "The board changed on disk while the text was placed (saved in KiCad?), so nothing was written.", "Call add_text_local again: it reads the board as it is now.", { written: false, retryable: true }));
    }
    const open = await openInKicad(board.root, board.stem);
    if (open) throw kicadOpen(open);
    signal?.throwIfAborted();
    await fsp.rename(pending, board.file);
    committed = true;
    return backup;
  } finally {
    if (backedUp && !committed) await fsp.unlink(backup).catch(() => {});
    await exclusive.close().catch(() => {});
    await Promise.all([pending, lock].map((f) => fsp.unlink(f).catch(() => {})));
  }
}

function numberArg(v: unknown, name: string, min: number, max: number): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) bad(`\`${name}\` must be a number from ${min} to ${max}.`);
  return v;
}

const hitList = (hits: Obstacle[]) => [...new Set(hits.map(describe))].slice(0, 8);

/** Drawings on the text's layers the judge could not measure: said, never passed as clear; the ones within 10 mm of the text named as near. */
function notJudgedOut(items: Field["notJudged"], box: Box): Record<string, unknown> {
  const near = items.filter((i) => i.at && boxGap(box, { x1: i.at[0], y1: i.at[1], x2: i.at[0], y2: i.at[1] }) <= 10);
  const place = (i: Field["notJudged"][number]) => ({ what: i.what, ...(i.at ? { at: { x: r3(i.at[0]), y: r3(i.at[1]) } } : {}) });
  return {
    count: items.length,
    items: items.slice(0, 10).map(place),
    ...(near.length ? { near: near.slice(0, 10).map(place) } : {}),
    note: near.length
      ? "The judge could not measure these drawings, so the spot was not checked against them, and the ones in near are within 10 mm of the text: call render_local and look before relying on it."
      : "The judge could not measure these drawings, so the spot was not checked against them; none is within 10 mm of the text.",
  };
}

async function planText(ctx: Pick<EditContext, "home">, args: Record<string, unknown>) {
  const t0 = Date.now();
  for (const k of Object.keys(args)) if (!ARGS.has(k)) bad(`\`${k}\` is not an argument of add_text_local.`);
  if (typeof args.path !== "string" || !args.path.trim()) bad("`path` is empty.", "Pass the KiCad project's folder, or its .kicad_pcb file, as `path`.");
  const text = args.text;
  if (typeof text !== "string" || !text.length || text.length > 200 || /[\u0000-\u0009\u000b-\u001f\u007f]/.test(text) || !text.replace(/\n/g, "").trim()) {
    bad("`text` must be 1 to 200 characters, with no control characters but \\n for a new line.");
  }
  if (text.split("\n").length > 10) bad("`text` has more than 10 lines.");
  const layer = args.layer === undefined ? "F.SilkS" : args.layer;
  if (typeof layer !== "string" || !(TEXT_LAYERS as readonly string[]).includes(layer)) {
    const copper = typeof layer === "string" && /\.(Cu|Mask|Paste)$/.test(layer);
    throw new RefusalError(
      refusal(
        "layer_not_supported",
        copper ? `add_text_local writes silkscreen and fab text only; ${layer} is copper, mask or paste, which the pours and the fab output read.` : `\`layer\` must be one of ${TEXT_LAYERS.join(", ")}.`,
        copper ? "Call add_text_local again with layer F.SilkS or B.SilkS for a label. Copper or mask lettering needs the pours refilled around it: ask the user to add it in KiCad." : `Call add_text_local again with layer ${TEXT_LAYERS.join(", ")}.`,
        { written: false }
      )
    );
  }
  const sizeMm = numberArg(args.sizeMm, "sizeMm", 0.3, 50);
  if (sizeMm === undefined) bad("`sizeMm` is required: the letters' height in mm (1 to 2 mm for a label; at least 0.8 mm on silkscreen to stay readable).");
  const x = numberArg(args.x, "x", -2000, 2000);
  const y = numberArg(args.y, "y", -2000, 2000);
  if ((x === undefined) !== (y === undefined)) bad("Pass both `x` and `y`, or neither (placement auto picks the spot).");
  const placement = args.placement === undefined ? (x === undefined ? "auto" : "nearest") : args.placement;
  if (typeof placement !== "string" || !(PLACEMENTS as readonly string[]).includes(placement)) bad("`placement` must be exact, nearest or auto.");
  if (placement !== "auto" && x === undefined) bad(`placement ${placement} needs \`x\` and \`y\`.`, "Pass x and y in mm, or placement auto (and no x, y) to let it pick the clearest spot.");
  if (placement === "auto" && x !== undefined) bad("placement auto picks the spot itself: leave `x` and `y` out, or use placement nearest to start from them.");
  const rotationDeg = numberArg(args.rotationDeg, "rotationDeg", -360, 360) ?? 0;
  const maxMoveMm = numberArg(args.maxMoveMm, "maxMoveMm", 0, 100) ?? 10;
  if (args.maxMoveMm !== undefined && placement !== "nearest") bad("`maxMoveMm` is for placement nearest.");
  const justify = (args.justify ?? "center") as HJustify;
  if (!["left", "center", "right"].includes(justify)) bad("`justify` must be left, center or right.");
  if (args.dryRun !== undefined && typeof args.dryRun !== "boolean") bad("`dryRun` must be true or false.");
  const dryRun = args.dryRun === true;

  const loc = await locateProject(args.path as string, ctx.home);
  const root = await fsp.realpath(loc.root);
  const rules = await projectRules(root, loc.stem);
  if (rules.minTextHeight !== null && sizeMm! < rules.minTextHeight) {
    throw new RefusalError(refusal("text_too_small", `sizeMm ${sizeMm} is under this project's smallest text height (${rules.minTextHeight} mm, its .kicad_pro).`, `Call add_text_local again with sizeMm ${rules.minTextHeight} or more.`, { written: false, minTextHeightMm: rules.minTextHeight }));
  }
  const thicknessDefault = Math.max(r3(sizeMm! * 0.15), rules.minTextThickness ?? 0);
  const thicknessMm = numberArg(args.thicknessMm, "thicknessMm", 0.02, 10) ?? thicknessDefault;
  if (rules.minTextThickness !== null && thicknessMm < rules.minTextThickness) {
    throw new RefusalError(refusal("text_too_thin", `thicknessMm ${thicknessMm} is under this project's thinnest text stroke (${rules.minTextThickness} mm, its .kicad_pro).`, `Call add_text_local again with thicknessMm ${rules.minTextThickness} or more, or leave it out (default ${thicknessDefault} mm).`, { written: false, minTextThicknessMm: rules.minTextThickness }));
  }
  if (thicknessMm > sizeMm! / 4) bad(`thicknessMm ${thicknessMm} is over a quarter of sizeMm, more than KiCad draws (it holds the stroke to ${r3(sizeMm! / 4)} mm).`, "Call add_text_local again with a thinner stroke, or leave thicknessMm out.");

  const board = await readBoard(path.join(root, `${loc.stem}.kicad_pcb`));
  // The board's own layer table lists the layers it has turned on: a text on any other is neither shown nor plotted.
  const numbers = layerNumbers(board);
  if (!numbers.has(layer)) {
    const have = TEXT_LAYERS.filter((l) => numbers.has(l));
    throw new RefusalError(
      refusal(
        "layer_not_supported",
        numbers.size ? `This board has no ${layer} layer (its layer table does not list it), so KiCad would neither show nor plot a text there.` : `This board's file has no layer table, so whether KiCad shows a text on ${layer} is not known.`,
        have.length ? `Call add_text_local again with layer ${have.join(", ")}, or ask the user to turn ${layer} on in KiCad (Board Setup, Board Editor Layers) first.` : "Ask the user to open the board in KiCad and save it (KiCad writes its layer table), then call add_text_local again.",
        { written: false, textLayers: have }
      )
    );
  }
  const tRead = Date.now();
  const vars = new TextVars(board, { file: board.file, stem: loc.stem, projectVars: rules.textVariables });
  const field: Field = buildField(board, layer, { clearanceMm: rules.minSilkClearance ?? 0, vars });
  // The new text's own variables: KiCad prints ${REVISION} as the revision, so that is what is measured (the
  // file keeps the variable). One the board does not define would print as typed, or as KiCad alone knows it.
  const own = expandVars(text, vars.resolver(layer));
  if (own.unknown.length) {
    const known = vars.names();
    throw new RefusalError(
      refusal("unknown_text_variable", `\`text\` names ${[...new Set(own.unknown)].map((t) => "${" + t + "}").join(", ")}, which this board and project do not define, so how wide KiCad prints it is not known and the spot cannot be checked.`, `Call add_text_local again with the words themselves, or with a variable the board defines (${known.slice(0, 12).map((k) => "${" + k + "}").join(", ")}${known.length > 12 ? ", …" : ""}; board_facts_local shows the title block).`, {
        written: false,
        unknown: [...new Set(own.unknown)],
        known: known.slice(0, 50),
      })
    );
  }
  const mirror = layer.startsWith("B.");
  const shape: TextShape = { text: own.shown, sizeMm: sizeMm!, thicknessMm, justify, rotationDeg, mirror };
  const inside = new Inside(field.edges);
  const need = Math.max(CLEARANCE_MM, rules.minSilkClearance ?? 0);
  if (placement === "auto" && !field.outline) {
    throw new RefusalError(refusal("no_board_outline", "This board has no outline (nothing on Edge.Cuts), so there is no board side to search.", "Call add_text_local again with x and y and placement nearest or exact.", { written: false }));
  }

  let spot: Spot;
  let asked: Record<string, unknown> | null = null;
  let runnerUps: Spot[] = [];
  let searched: Record<string, unknown> = {};
  if (placement === "auto") {
    const auto = autoSpots(field, shape, 5);
    searched = { latticeMm: auto.step, spotsTried: auto.tried };
    if (!auto.spots.length) {
      throw new RefusalError(refusal("no_clear_spot", `No spot on the ${field.side === "F" ? "top" : "bottom"} of the board is clear for this text at ${sizeMm} mm.`, "Call add_text_local again with a smaller sizeMm, a shorter text, or the other side's layer.", { written: false, ...searched }));
    }
    [spot, ...runnerUps] = auto.spots;
  } else {
    const box = shapeBox(shape, x!, y!);
    const v = judgeBox(field, inside, box, [(box.x1 + box.x2) / 2, (box.y1 + box.y2) / 2], 1, false);
    asked = { x, y, clear: v.clear, ...(v.inside ? {} : { outsideOutline: true }), hits: hitList(v.hits) };
    if (v.clear) {
      spot = { x: x!, y: y!, box, slack: v.slack, gap: v.gap, nearest: v.nearest, distance: 0 };
    } else if (placement === "exact") {
      const near = nearestSpot(field, shape, x!, y!, 10);
      throw new RefusalError(
        refusal("spot_not_clear", `The text at (${x}, ${y}) would ${[v.inside ? null : "be outside the board outline", v.hits.length ? `land on ${hitList(v.hits).join(", ")}` : null].filter(Boolean).join(" and ")}.`, near ? `Call add_text_local again with x ${near.x}, y ${near.y} (the nearest clear spot, ${r3(near.distance)} mm away), or placement nearest.` : "Call add_text_local again with placement auto, a smaller sizeMm, or another x and y.", {
          written: false,
          asked,
          ...(near ? { suggestion: { x: near.x, y: near.y, distanceMm: r3(near.distance) } } : {}),
        })
      );
    } else {
      const near = nearestSpot(field, shape, x!, y!, maxMoveMm);
      if (!near) {
        throw new RefusalError(refusal("no_clear_spot", `No clear spot within ${maxMoveMm} mm of (${x}, ${y}) fits this text.`, "Call add_text_local again with a larger maxMoveMm, a smaller sizeMm, or placement auto.", { written: false, asked }));
      }
      spot = near;
    }
  }
  const tJudge = Date.now();

  const uuid = randomUUID();
  const t: NewText = { text, x: spot.x, y: spot.y, rotationDeg, layer, sizeMm: sizeMm!, thicknessMm, justify, mirror, uuid };
  const where = insertionPoint(board, layer);
  const node = textNode(t, where.tabs, where.eol);
  const parsedNode = parse(node);
  if (parsedNode[0] !== "gr_text" || parsedNode[1] !== text) throw new Error("the new text node does not read back as written");
  const out = splice(board, where, node);
  const check = scanTop(out.buf.toString("latin1"));
  if (check.nodes.length !== board.scan.nodes.length + 1) throw new Error("the spliced board does not read back with one more node");
  const box = shapeBox(shape, spot.x, spot.y);
  // The search grid stops at a short radius. Measure the chosen spot
  // against every obstacle so even a very open spot has a usable margin.
  const clearances = new Map<string, number>();
  let minGap = Infinity, closest: Obstacle | null = null;
  for (const o of field.obstacles) {
    const gap = gapTo(box, o);
    if (gap < (clearances.get(o.kind) ?? Infinity)) clearances.set(o.kind, gap);
    if (gap < minGap) { minGap = gap; closest = o; }
  }
  const result = {
    file: board.file,
    sourceSha256: board.sha256,
    clearanceMmByKind: Object.fromEntries(Array.from(clearances, ([kind, gap]) => [kind, r3(gap)])),
    layer,
    text,
    ...(own.shown !== text ? { shownText: own.shown } : {}),
    at: { x: spot.x, y: spot.y, rotationDeg },
    box: { ...boxOut(box), ...(box.exact ? {} : { estimated: "a glyph outside ASCII: its width is the widest KiCad glyph measured" }) },
    sizeMm,
    thicknessMm,
    placement,
    ...(asked ? { asked } : {}),
    ...(placement !== "auto" ? { movedMm: r3(spot.distance) } : {}),
    avoided: asked && !asked.clear ? asked.hits : [],
    marginMm: Number.isFinite(minGap) ? r3(minGap) : null,
    nearest: closest ? describe(closest) : null,
    gapsKept: { clearanceMm: need, edgeClearanceMm: EDGE_CLEARANCE_MM },
    checkedAgainst: Object.fromEntries(Object.entries(field.counts).filter(([, n]) => n > 0)),
    ...(field.notJudged.length ? { notJudged: notJudgedOut(field.notJudged, spot.box) } : {}),
    ...(field.variables.expanded
      ? {
          textVariables: {
            expanded: field.variables.expanded,
            ...(field.variables.unknown.length ? { unknown: field.variables.unknown.slice(0, 10), note: "Texts naming a variable this board does not define were measured as at least 20 wide letters, since KiCad may print more there." } : {}),
          },
        }
      : {}),
    ...(runnerUps.length ? { runnerUps: runnerUps.map((s) => ({ x: s.x, y: s.y, marginMm: Number.isFinite(s.gap) ? r3(s.gap) : null, nearest: s.nearest ? describe(s.nearest) : null })) } : {}),
    ...searched,
    uuid,
    bytes: { before: board.buf.length, after: out.buf.length, inserted: out.inserted, atByte: out.at },
    ...(board.version !== null && board.version > NEWEST_CHECKED_BOARD_VERSION ? { formatNote: `Format ${board.version} is newer than KiCad 10.0's (${NEWEST_CHECKED_BOARD_VERSION}), the newest this node form was checked against.` } : {}),
  };
  const ms = (end: number) => ({ readMs: tRead - t0, judgeMs: tJudge - tRead, totalMs: end - t0 });
  return { board, root, loc, dryRun, result, out, node, ms };
}

export async function addTextLocal(ctx: EditContext, args: Record<string, unknown>, signal?: AbortSignal): Promise<CallToolResult> {
  const { board, root, loc, dryRun, result, out, node, ms } = await planText(ctx, args);
  // compare needs a DRC report of the board as it was before the text: say whether one is kept, and if not, how to make it.
  const before = await keptDrcOf(root, board.file, board.sha256).catch(() => null);
  if (dryRun) {
    const open = await openInKicad(root, loc.stem);
    const next = before
      ? [`A DRC report of the board as it is now is kept (${before.reportId}): after writing, check_local with kind drc_erc and compare: true (the same settings as that check) lists what the text changed.`]
      : ["To see what the text changes in KiCad's DRC, call check_local with kind drc_erc now (the before report), then add_text_local again without dryRun, then check_local with kind drc_erc and compare: true."];
    if (result.layer.endsWith(".SilkS") && (args.justify ?? "center") === "center" && result.at.rotationDeg === 0 && !result.text.includes("${")) {
      next.unshift("For a checked copy of an original Circuit World checkout, review the clearances and use this same path with dryRun false, placement exact, the reviewed x/y, sourceSha256 and a new packageDir. This includes both sets of checks, exports and a report.");
    }
    return okResult({ written: false, dryRun: true, ...result, ...(open ? { openInKicad: path.basename(open) } : {}), node, ms: ms(Date.now()), next, note: "Preview only: nothing was written. Call add_text_local again without dryRun to write it." });
  }
  const open = await openInKicad(root, loc.stem);
  if (open) throw kicadOpen(open);
  await resolveTargetDir(root, { home: ctx.home, cwd: ctx.cwd, protectedDirs: ctx.protectedDirs });
  const write = () => commit(board, out.buf, signal);
  const ws = await Workspace.load(root).catch(() => null);
  const backup = ws ? await (await ctx.workspaces.held(ws)).lock.run(write) : await write();
  return okResult({
    written: true,
    ...result,
    backup,
    sha256: { before: board.sha256, after: sha256(out.buf) },
    ms: ms(Date.now()),
    next: before
      ? [`Call check_local with kind drc_erc and compare: true (the same settings as before): it sets the board with this text against the DRC report kept from before it (${before.reportId}), and its drc.compare.verdict says what the text added at its own box. Then render_local to look at it.`]
      : ["For a centered horizontal silk label and an untouched original project, use export_local kind fab with baseline, top and labelReportDir to check both versions, verify the label in the plots and write REPORT.md in one pass.", "No DRC report of the board from before this text is kept here, so check_local with compare: true has no before to set it against: call check_local with kind drc_erc and read the findings at the text's box (next time, call check_local before add_text_local). Then render_local to look at it."],
    beforeReport: before ? before.reportId : null,
    note: `Reload the board in KiCad if it is open. To undo, copy ${path.basename(backup)} back over ${path.basename(board.file)}.`,
  });
}

export type { Refusal };

/** Reconstruct a saved, centered silk edit using the baseline's rules and
 * geometry. A matching text somewhere in the file is insufficient. */
export async function reviewSavedLabel(original: BoardFile, edited: BoardFile) {
  const length = edited.buf.length - original.buf.length;
  if (length > 0 && length <= 8192) {
    for (const layer of ["F.SilkS", "B.SilkS"]) {
      const point = insertionPoint(original, layer);
      if (!edited.buf.subarray(0, point.at).equals(original.buf.subarray(0, point.at)) ||
          !edited.buf.subarray(point.at + length).equals(original.buf.subarray(point.at))) continue;
      const piece = edited.buf.subarray(point.at, point.at + length).toString("utf8").trim();
      let node;
      try { node = parse(piece); } catch { continue; }
      if (node[0] !== "gr_text" || value(find(node, "layer")) !== layer) continue;
      const text = value(node);
      const at = find(node, "at"), uuid = value(find(node, "uuid"));
      const effects = find(node, "effects"), font = effects && find(effects, "font");
      if (!text || text.includes("${") || !at || !font || !uuid || !/^[0-9a-f-]{36}$/i.test(uuid)) continue;
      const args = {
        path: original.file, layer, text, placement: "exact", x: Number(at[1]), y: Number(at[2]),
        sizeMm: Number(value(find(font, "size"))), thicknessMm: Number(value(find(font, "thickness"))),
      };
      const plan = await planText({}, args);
      const expected = plan.node.replace(plan.result.uuid, uuid);
      if (plan.board.sha256 !== original.sha256 || !splice(original, point, expected).buf.equals(edited.buf)) continue;
      const { box, marginMm, clearanceMmByKind, checkedAgainst, notJudged } = plan.result;
      return { layer, text, x: args.x, y: args.y, sizeMm: args.sizeMm, thicknessMm: args.thicknessMm,
        box, marginMm, clearanceMmByKind, checkedAgainst, notJudged, insertedBytes: length, uuid };
    }
  }
  throw new RefusalError(refusal("bad_arguments", "Expected a single centered, horizontal silkscreen text inserted by add_text_local.",
    "Use the unmodified copy as baseline and a literal label, or omit labelReportDir for other edits.", { written: false }));
}
