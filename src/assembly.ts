/**
 * The order files' two parts lists, `BOM.csv` and `CPL.csv`, in the columns
 * a board house reads, made from KiCad's own exports and the project's own
 * text (no KiCad Python). kicad-cli.ts `runExport` runs kicad-cli with the
 * arguments made here and finishes its files here.
 *
 * BOM.csv is one row per distinct part, grouped by kicad-cli itself (`sch
 * export bom --group-by`): Comment (the value), Designator (the references,
 * comma-joined, in natural order), Footprint (its name, the library left
 * off), Quantity, then the design's own part fields where its symbols have
 * them: Manufacturer, MPN, LCSC Part #, a supplier's part number under its
 * own name, Description. A field is found by its name, case aside, among the
 * names designs give it (`ROLES`, `SUPPLIER_NAMES`); every part number is one
 * more thing a row is grouped by. A symbol marked Do Not Populate
 * (`--exclude-dnp`) or excluded from the BOM is not in it, nor a part the
 * board alone marks Do Not Populate or excluded from the BOM, nor a
 * fiducial, nor a part whose footprint has no copper pad (a screw, a logo:
 * nothing an assembler places), as HeyPCB's own fab export lists parts.
 *
 * CPL.csv is the placements of those parts: kicad-cli's `pcb export pos`
 * (mm, both sides, `--exclude-dnp`, in the frame the Gerbers are plotted in)
 * as Designator, Mid X, Mid Y, Layer (Top or Bottom), Rotation (0 to 360:
 * KiCad's angle on the top, JLCPCB's view from the bottom on the bottom),
 * Value, Footprint. A footprint with no row in BOM.csv is left out: a
 * placement nothing is bought for is a row the assembler drops or asks
 * about.
 *
 * Each file's answer says what it left out and why, by reference (`leftOut`).
 */
import { promises as fsp } from "node:fs";
import path from "node:path";
import { parseNode, scanTop, utf8, type BoardFile } from "./board-scan.ts";
import { find, findAll, value, type Node } from "./sexpr.ts";

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

/** RFC 4180 text as rows of cells: quoted cells with doubled quotes, any line ending, blank lines skipped. */
export function readCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let begun = false;
  for (let i = text.charCodeAt(0) === 0xfeff ? 1 : 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = false;
    } else if (c === '"') {
      quoted = true;
      begun = true;
    } else if (c === ",") {
      row.push(cell);
      cell = "";
      begun = true;
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      if (begun) {
        row.push(cell);
        rows.push(row);
      }
      row = [];
      cell = "";
      begun = false;
    } else {
      cell += c;
      begun = true;
    }
  }
  if (quoted) throw new Error("a quoted cell is never closed");
  if (begun) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

/** One CSV line, a cell quoted only when it must be. */
export function csvLine(cells: readonly string[]): string {
  return cells.map((c) => (/[",\r\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join(",") + "\n";
}

/** References in natural order: letters, then the first number, then the rest (R2 before R10, C9 before C10). */
export function byRef(a: string, b: string): number {
  const key = (r: string) => {
    const m = /^([^\d]*)(\d*)(.*)$/s.exec(r)!;
    return [m[1].toUpperCase(), m[2] ? Number(m[2]) : -1, m[3]] as const;
  };
  const x = key(a);
  const y = key(b);
  if (x[0] !== y[0]) return x[0] < y[0] ? -1 : 1;
  return x[1] - y[1] || x[2].localeCompare(y[2], "en", { numeric: true }) || (a < b ? -1 : a > b ? 1 : 0);
}

/** A footprint's name, its library left off (`Capacitor_SMD:C_0402_1005Metric` → `C_0402_1005Metric`), as a board house lists it. */
export function footprintName(id: string): string {
  const at = id.indexOf(":");
  return at >= 0 ? id.slice(at + 1) : id;
}

// ---------------------------------------------------------------------------
// The board's footprints
// ---------------------------------------------------------------------------

export type BoardPart = {
  ref: string;
  /** The footprint's library id, `lib:name`. */
  footprint: string;
  dnp: boolean;
  /** Excluded from the BOM on the board (the footprint's own flag). */
  excluded: boolean;
  /** Excluded from position files: kicad-cli's pos export leaves it out whatever it is asked. */
  noPos: boolean;
  /** "Not in schematic", a footprint the board alone has. */
  boardOnly: boolean;
  fiducial: boolean;
  /** Pads with copper to solder: SMD or plated through-hole pads on a copper layer; no bare hole, no edge-connector finger. */
  copperPads: number;
};
export type BoardParts = { parts: BoardPart[]; byRef: Map<string, BoardPart>; auxOrigin: boolean };

const yes = (node: Node, head: string) => value(find(node, head)) === "yes";

/**
 * Every footprint of a board read by `readBoard`, with the flags the order
 * files read, and whether its Gerber plot settings use the drill/place file
 * origin (`useauxorigin`): the drill files and CPL.csv then use it too. A
 * footprint is a fiducial as HeyPCB's own export reads one: its footprint
 * named one, a FID reference, or every pad a fiducial pad.
 */
export function boardParts(board: Pick<BoardFile, "text" | "scan">, visit?: (part: BoardPart, fp: Node) => void): BoardParts {
  const parts: BoardPart[] = [];
  let auxOrigin = false;
  for (const top of board.scan.nodes) {
    if (top.head === "setup") {
      const plot = find(parseNode(board.text, top), "pcbplotparams");
      auxOrigin = plot !== null && ["yes", "true"].includes(value(find(plot, "useauxorigin")) ?? "");
      continue;
    }
    if (top.head !== "footprint") continue;
    const fp = parseNode(board.text, top);
    const attr = (find(fp, "attr") ?? []).slice(1);
    const prop = findAll(fp, "property").find((p) => value(p) === "Reference");
    const ref = utf8(value(prop ?? findAll(fp, "fp_text").find((p) => value(p) === "reference") ?? null, 2) ?? "");
    const footprint = utf8(typeof fp[1] === "string" ? fp[1] : "");
    const pads = findAll(fp, "pad");
    const copperPads = pads.filter((p) => (p[2] === "smd" || p[2] === "thru_hole") && (find(p, "layers") ?? []).slice(1).some((l) => typeof l === "string" && /\.Cu$/.test(l))).length;
    const fiducialPads = pads.length > 0 && pads.every((p) => /^pad_prop_fiducial/.test(value(find(p, "property")) ?? ""));
    const part = {
      ref,
      footprint,
      dnp: attr.includes("dnp") || yes(fp, "dnp"),
      excluded: attr.includes("exclude_from_bom") || yes(fp, "exclude_from_bom"),
      noPos: attr.includes("exclude_from_pos_files") || yes(fp, "exclude_from_pos_files"),
      boardOnly: attr.includes("board_only") || yes(fp, "board_only"),
      fiducial: /fiducial/i.test(footprint) || /^FID\d*$/i.test(ref.trim()) || fiducialPads,
      copperPads,
    };
    parts.push(part);
    visit?.(part, fp);
  }
  const byRef = new Map<string, BoardPart>();
  for (const p of parts) {
    if (p.dnp && !p.ref) throw new Error("A DNP footprint lacks a reference. Annotate it before assembly export.");
    const had = byRef.get(p.ref);
    if (had && had.dnp !== p.dnp) throw new Error(`Conflicting DNP flags for ${p.ref}. Use unique references before assembly export.`);
    if (p.ref && !had) byRef.set(p.ref, p);
  }
  return { parts, byRef, auxOrigin };
}

// ---------------------------------------------------------------------------
// The schematic's symbols
// ---------------------------------------------------------------------------

/**
 * One part of the schematic. `dnp` when any of its units is marked Do Not
 * Populate, `inBom` when every unit is in the BOM, `listed` when kicad-cli's
 * BOM lists it: when some unit is in the BOM and not Do Not Populate, for
 * kicad-cli leaves units out one at a time.
 */
export type SheetPart = { ref: string; value: string; inBom: boolean; dnp: boolean; listed: boolean; onBoard: boolean; fields: Map<string, string> };
export type SheetParts = { parts: Map<string, SheetPart>; files: number; instances: number };

/** The fields every symbol has, which are columns of their own or none. */
const MANDATORY = new Set(["Reference", "Value", "Footprint", "Datasheet"]);

type SheetFile = {
  uuid: string | null;
  symbols: Array<{ props: Array<[string, string]>; refs: Map<string, string>; inBom: boolean; dnp: boolean; onBoard: boolean }>;
  sheets: Array<{ uuid: string; file: string }>;
};

/** One schematic file's placed symbols (never its library's), its sheets and its own uuid: top-level nodes only. */
function readSheet(text: string): SheetFile {
  const scan = scanTop(text);
  if (scan.head !== "kicad_sch") throw new Error("not a kicad_sch file");
  const out: SheetFile = { uuid: null, symbols: [], sheets: [] };
  const props = (node: Node) => {
    const list: Array<[string, string]> = [];
    for (const p of findAll(node, "property")) {
      // KiCad 9 writes a private field as (property private "name" "value" …).
      const at = p[1] === "private" ? 2 : 1;
      if (typeof p[at] === "string" && typeof p[at + 1] === "string") list.push([p[at] as string, p[at + 1] as string]);
    }
    return list;
  };
  for (const top of scan.nodes) {
    if (top.head === "uuid") out.uuid = value(parseNode(text, top));
    else if (top.head === "symbol") {
      const s = parseNode(text, top);
      const refs = new Map<string, string>();
      for (const project of findAll(find(s, "instances") ?? ["instances"], "project")) {
        for (const p of findAll(project, "path")) {
          const ref = value(find(p, "reference"));
          if (typeof p[1] === "string" && ref) refs.set(p[1], ref);
        }
      }
      out.symbols.push({ props: props(s), refs, inBom: value(find(s, "in_bom")) !== "no", dnp: yes(s, "dnp"), onBoard: value(find(s, "on_board")) !== "no" });
    } else if (top.head === "sheet") {
      const s = parseNode(text, top);
      const uuid = value(find(s, "uuid"));
      const file = props(s).find(([k]) => k === "Sheetfile" || k === "Sheet file")?.[1];
      if (uuid && file) out.sheets.push({ uuid, file });
    }
  }
  return out;
}

/**
 * Every symbol of the project's schematic by reference, read from its
 * files' text through the hierarchy: a sheet used twice gives each use its
 * own references, read from the symbol's instance at that sheet's path
 * (`/<root uuid>/<sheet uuid>…`, any project's), else its Reference field.
 * Power symbols and flags (references starting with #) are no part. The
 * units of one part are one entry: Do Not Populate when any unit is, in the
 * BOM when every unit is, listed by kicad-cli's BOM when any unit is in it
 * and not Do Not Populate. A sheet that is missing or unreadable here is
 * passed over (kicad-cli says what is wrong with it).
 */
export async function sheetParts(root: string, stem: string): Promise<SheetParts> {
  const cache = new Map<string, SheetFile | null>();
  const load = async (rel: string): Promise<SheetFile | null> => {
    if (!cache.has(rel)) {
      const text = await fsp.readFile(path.join(root, ...rel.split("/")), "utf8").catch(() => null);
      let file: SheetFile | null = null;
      try {
        file = text === null ? null : readSheet(text);
      } catch {
        file = null;
      }
      cache.set(rel, file);
    }
    return cache.get(rel)!;
  };
  const parts = new Map<string, SheetPart>();
  let instances = 0;
  const walk = async (rel: string, at: string, trail: string[]): Promise<void> => {
    const file = await load(rel);
    if (!file) return;
    instances++;
    for (const s of file.symbols) {
      const ref = s.refs.get(at) ?? s.props.find(([k]) => k === "Reference")?.[1] ?? "";
      if (!ref || ref.startsWith("#")) continue;
      let part = parts.get(ref);
      if (!part) {
        part = { ref, value: s.props.find(([k]) => k === "Value")?.[1] ?? "", inBom: s.inBom, dnp: s.dnp, listed: s.inBom && !s.dnp, onBoard: s.onBoard, fields: new Map() };
        parts.set(ref, part);
      } else {
        part.dnp ||= s.dnp;
        part.inBom &&= s.inBom;
        part.listed ||= s.inBom && !s.dnp;
        part.onBoard ||= s.onBoard;
      }
      for (const [k, v] of s.props) if (!MANDATORY.has(k) && v.trim() && !part.fields.has(k)) part.fields.set(k, v.trim());
    }
    if (trail.length > 32 || trail.includes(rel)) return;
    for (const sheet of file.sheets) {
      const child = path.posix.normalize(path.posix.join(path.posix.dirname(rel), sheet.file.replace(/\\/g, "/")));
      await walk(child, `${at}/${sheet.uuid}`, [...trail, rel]);
    }
  };
  const rootFile = `${stem}.kicad_sch`;
  const top = await load(rootFile);
  if (top) await walk(rootFile, `/${top.uuid ?? ""}`, []);
  return { parts, files: [...cache.values()].filter(Boolean).length, instances };
}

// ---------------------------------------------------------------------------
// BOM.csv
// ---------------------------------------------------------------------------

/** A field name as it is matched: case aside, spaces and underscores alike. */
const norm = (name: string) => name.toLowerCase().replace(/[\s_]+/g, " ").trim();

/**
 * The design fields that make a BOM column, by the names designs give them,
 * best first: a row takes the first of them its part has. The MPN and LCSC
 * names are the ones HeyPCB's own fab export reads off a footprint.
 */
const ROLES: Array<{ label: string; partNumber: boolean; names: string[] }> = [
  { label: "Manufacturer", partNumber: false, names: ["manufacturer", "manufacturer name", "mfr", "mfr.", "mfr name", "mfg", "mfg."] },
  {
    label: "MPN",
    partNumber: true,
    names: ["mpn", "manufacturer part number", "mfr part", "mfr.part", "mfr. #", "mfr part number", "mfr pn", "mfr part #", "mfr. part #", "manufacturer pn", "mfg part number", "mfg pn", "part number", "partnumber"],
  },
  { label: "LCSC Part #", partNumber: true, names: ["lcsc", "lcsc part", "lcsc part #", "lcsc part number", "lcsc#", "lcsc pn", "jlcpcb part #", "jlcpcb part", "jlcpcb part number", "jlc part", "jlc", "jlcpcb"] },
  { label: "Description", partNumber: false, names: ["description"] },
];
/** A supplier's own part number: each a column of its own, under the design's own name (a Digi-Key number is not a Mouser one). */
const SUPPLIER_NAMES = [
  "supplier part number",
  "supplier part",
  "supplier pn",
  "supplier part #",
  "supplier 1 part number",
  "supplier part number 1",
  "spn",
  "vendor part number",
  "vendor pn",
  "digikey",
  "digi-key",
  "digikey part number",
  "digi-key part number",
  "digikey pn",
  "digi-key pn",
  "digikey part #",
  "digi-key part #",
  "mouser",
  "mouser part number",
  "mouser pn",
  "mouser part #",
  "farnell",
  "farnell part number",
  "farnell pn",
  "newark",
  "newark part number",
  "arrow part number",
  "tme",
  "tme part number",
  "rs part number",
  "rs pn",
];

export type BomColumn = { label: string; fields: string[]; partNumber: boolean };
export type BomPlan = { columns: BomColumn[]; fields: string[]; labels: string[]; groupBy: string[] };

/**
 * The columns this design's BOM has: a role's column when a part the BOM
 * lists (`listed`: a unit of it in the BOM, not Do Not Populate) fills one
 * of its fields. Field names are passed to kicad-cli as they
 * are written (its own matching is case-sensitive), so `MPN` and `mpn` are
 * two fields of one column. A name kicad-cli's lists cannot carry (a comma,
 * a quote, `${`, a space at either end) is passed over.
 */
export function bomPlan(sheet: SheetParts): BomPlan {
  const counts = new Map<string, number>();
  for (const p of sheet.parts.values()) {
    if (!p.listed) continue;
    for (const k of p.fields.keys()) counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const usable = [...counts.keys()].filter((k) => k && k === k.trim() && !/[,"\r\n]|\$\{/.test(k));
  const best = (names: string[]) => (a: string, b: string) => names.indexOf(norm(a)) - names.indexOf(norm(b)) || counts.get(b)! - counts.get(a)! || (a < b ? -1 : 1);
  const columns: BomColumn[] = [];
  for (const role of ROLES) {
    if (role.label === "Description") {
      const suppliers = new Map<string, string[]>();
      for (const k of usable.filter((f) => SUPPLIER_NAMES.includes(norm(f))).sort(best(SUPPLIER_NAMES))) suppliers.set(norm(k), [...(suppliers.get(norm(k)) ?? []), k]);
      for (const fields of suppliers.values()) columns.push({ label: fields[0], fields, partNumber: true });
    }
    const fields = usable.filter((k) => role.names.includes(norm(k))).sort(best(role.names));
    if (fields.length) columns.push({ label: role.label, fields, partNumber: role.partNumber });
  }
  const own = columns.flatMap((c) => c.fields);
  return {
    columns,
    fields: ["Value", "Reference", "Footprint", "${QUANTITY}", ...own],
    labels: ["Comment", "Designator", "Footprint", "Quantity", ...own],
    groupBy: ["Value", "Footprint", ...columns.filter((c) => c.partNumber).flatMap((c) => c.fields)],
  };
}

/**
 * kicad-cli's arguments for this plan's BOM: grouped, sorted by reference
 * (in natural order, ascending: its default, and `--sort-asc true` stops
 * kicad-cli 10.0.8 with "bad any cast"), every reference listed (no
 * ranges), Do Not Populate left out.
 */
export function bomArgs(plan: BomPlan, out: string, input: string): string[] {
  return [
    "sch",
    "export",
    "bom",
    "--fields",
    plan.fields.join(","),
    "--labels",
    plan.labels.join(","),
    "--group-by",
    plan.groupBy.join(","),
    "--sort-field",
    "Reference",
    "--exclude-dnp",
    "--field-delimiter",
    ",",
    "--string-delimiter",
    '"',
    "--ref-delimiter",
    ",",
    "--ref-range-delimiter",
    "",
    "-o",
    out,
    input,
  ];
}

/** Why a part is in no row of BOM.csv, or no row of CPL.csv: its reason's key and words. */
const WHY: Record<string, string> = {
  dnpSchematic: "marked Do Not Populate in the schematic",
  excludedSchematic: "excluded from the BOM in the schematic",
  dnpBoard: "marked Do Not Populate on the board",
  excludedBoard: "excluded from the BOM on the board",
  fiducial: "a fiducial: copper the machine looks at, never a part it places",
  notInSchematic: "on the board with no symbol in the schematic, so in no BOM row",
  boardOnly: "marked as not in the schematic on the board",
  noPositionFile: "excluded from position files on the board",
  noCopperPads: "no copper pad to solder, so nothing an assembler places (a screw, a logo, a bare hole)",
  notInBom: "in no row of BOM.csv",
};
/** The most references a reason lists; its count is always whole. */
export const LEFT_OUT_REFS = 40;

export type LeftOut = { reason: string; why: string; count: number; refs: string[] };

function leftOut(by: Map<string, string[]>): LeftOut[] {
  const out: LeftOut[] = [];
  for (const reason of Object.keys(WHY)) {
    const refs = [...new Set(by.get(reason) ?? [])].sort(byRef);
    if (refs.length) out.push({ reason, why: WHY[reason], count: refs.length, refs: refs.slice(0, LEFT_OUT_REFS) });
  }
  return out;
}

function note(by: Map<string, string[]>, reason: string, ref: string): void {
  const list = by.get(reason);
  if (list) list.push(ref);
  else by.set(reason, [ref]);
}

/** A fit field that says no (Mounted: No), a no-fit field that says yes (DNP: Yes), or a value that is one of those words. */
const FIT_FIELDS = new Set(["mounted", "mount", "fitted", "fit", "populate", "populated", "stuffed", "stuff", "assembled", "placed", "place"]);
const NOFIT_FIELDS = new Set(["dnp", "dnf", "do not populate", "do not place", "do not fit", "not fitted", "no fit", "nofit", "no stuff", "nostuff", "not populated", "not placed", "unfitted"]);
const SAYS_NO = new Set(["no", "n", "false", "0", "dnp", "dnf", "nf", "not fitted", "not mounted", "unfitted", "do not populate", "do not place"]);
const SAYS_YES = new Set(["yes", "y", "true", "1", "x", "dnp", "dnf"]);
const NOFIT_VALUES = new Set(["dnp", "dnf", "nf", "n/f", "do not populate", "do not place", "not fitted", "no pop", "nopop"]);

export type BomDone = { csv: string; refs: Set<string>; facts: Record<string, unknown> };

/**
 * A field outside the grouping as kicad-cli writes it for these parts
 * alone: the distinct values their symbols hold, in KiCad's own order (a
 * sorted set), joined with commas. Null when it cannot be said from the
 * schematic's text: a part it has no symbol for, or a value holding a text
 * variable (`${…}`), which kicad-cli resolves and the text does not.
 */
function keptCell(field: string, refs: readonly string[], sheet: SheetParts): string | null {
  const values = new Set<string>();
  for (const ref of refs) {
    const part = sheet.parts.get(ref);
    if (!part) return null;
    const v = part.fields.get(field);
    if (v?.includes("${")) return null;
    if (v) values.add(v);
  }
  return [...values].sort().join(",");
}

/**
 * kicad-cli's grouped BOM (the plan's labels as its header) as BOM.csv:
 * the parts the board alone leaves out (Do Not Populate, excluded from the
 * BOM, a fiducial, no copper pad) taken out of their rows and their
 * quantities, and a row's cells outside the grouping (a manufacturer, a
 * description: kicad-cli lists every value its group holds) made again
 * from the parts it keeps; each column's fields made one (its first that
 * is filled), the library left off each footprint, rows that are then one
 * part made one, every cell trimmed, a column no row fills dropped. Throws
 * when the file is not the one asked for.
 */
export function finishBom(raw: string, plan: BomPlan, sheet: SheetParts, board: BoardParts | null): BomDone {
  const rows = readCsv(raw);
  const head = rows.shift() ?? [];
  if (head.length !== plan.labels.length || head.some((h, i) => h !== plan.labels[i])) throw new Error(`its header is ${JSON.stringify(head.join(","))}, not the columns asked for (${plan.labels.join(",")})`);
  const skip = new Map<string, string>();
  for (const b of board?.parts ?? []) {
    const reason = b.dnp ? "dnpBoard" : b.excluded ? "excludedBoard" : b.fiducial ? "fiducial" : b.copperPads === 0 ? "noCopperPads" : null;
    if (b.ref && reason && !skip.has(b.ref)) skip.set(b.ref, reason);
  }
  const out = new Map<string, string[]>();
  // What kicad-cli lists: a part of two units, one of them Do Not Populate, is listed by the other.
  const inRows = new Set<string>();
  type Line = { comment: string; footprint: string; values: string[]; refs: string[]; qty: number };
  const lines = new Map<string, Line>();
  for (const r of rows) {
    if (r.length !== plan.labels.length) throw new Error(`a row has ${r.length} cells, not ${plan.labels.length}`);
    const all = r[1].split(",").map((s) => s.trim()).filter(Boolean);
    for (const ref of all) inRows.add(ref);
    const refs = all.filter((ref) => {
      const reason = skip.get(ref);
      if (reason) note(out, reason, ref);
      return !reason;
    });
    if (!refs.length) continue;
    const listed = Number(r[3]);
    const qty = Number.isInteger(listed) && listed >= all.length ? listed - (all.length - refs.length) : refs.length;
    let at = 4;
    const values = plan.columns.map((c) => {
      let cells = r.slice(at, at + c.fields.length).map((v) => v.trim());
      at += c.fields.length;
      // A part taken out of the row may hold a value no part it keeps holds (another manufacturer, another description).
      if (!c.partNumber && refs.length < all.length) cells = c.fields.map((f, i) => keptCell(f, refs, sheet) ?? cells[i]);
      return cells.find(Boolean) ?? "";
    });
    const comment = r[0].trim();
    const footprint = footprintName(r[2].trim());
    const key = JSON.stringify([comment, footprint, ...plan.columns.map((c, i) => (c.partNumber ? values[i] : ""))]);
    const had = lines.get(key);
    if (!had) {
      lines.set(key, { comment, footprint, values, refs, qty });
      continue;
    }
    // One part under two spellings of a field (MPN here, Manufacturer Part Number there): one row.
    had.refs.push(...refs);
    had.qty += qty;
    had.values = had.values.map((v, i) => (!v ? values[i] : values[i] && values[i] !== v ? `${v},${values[i]}` : v));
  }
  // kicad-cli leaves these out itself; the schematic's text says why.
  for (const p of sheet.parts.values()) {
    if (inRows.has(p.ref)) continue;
    if (p.dnp) note(out, "dnpSchematic", p.ref);
    else if (!p.inBom) note(out, "excludedSchematic", p.ref);
  }
  const list = [...lines.values()];
  for (const l of list) l.refs.sort(byRef);
  list.sort((a, b) => byRef(a.refs[0], b.refs[0]));
  const used = plan.columns.map((_, i) => list.some((l) => l.values[i]));
  const columns = plan.columns.filter((_, i) => used[i]);
  const header = ["Comment", "Designator", "Footprint", "Quantity", ...columns.map((c) => c.label)];
  let csv = csvLine(header);
  for (const l of list) csv += csvLine([l.comment, l.refs.join(","), l.footprint, String(l.qty), ...l.values.filter((_, i) => used[i])]);
  const refs = new Set(list.flatMap((l) => l.refs));
  // Parts a field of the design's own says are not fitted, which KiCad does not read: still in BOM.csv, and said.
  const said = new Map<string, { field: string; value: string; refs: string[] }>();
  for (const ref of refs) {
    const p = sheet.parts.get(ref);
    if (!p) continue;
    const hits: Array<[string, string]> = [...p.fields].filter(([k, v]) => (FIT_FIELDS.has(norm(k)) && SAYS_NO.has(norm(v))) || (NOFIT_FIELDS.has(norm(k)) && SAYS_YES.has(norm(v))));
    if (NOFIT_VALUES.has(norm(p.value))) hits.push(["Value", p.value]);
    for (const [field, v] of hits) {
      const k = `${field}\0${v}`;
      const s = said.get(k) ?? { field, value: v, refs: [] };
      s.refs.push(ref);
      said.set(k, s);
    }
  }
  const lost = leftOut(out);
  const facts: Record<string, unknown> = {
    rows: list.length,
    parts: list.reduce((n, l) => n + l.qty, 0),
    header,
    fields: Object.fromEntries(columns.map((c) => [c.label, c.fields])),
    groupedBy: plan.groupBy,
    leftOutCount: lost.reduce((n, l) => n + l.count, 0),
    leftOut: lost,
  };
  if (said.size) {
    facts.notFittedByField = [...said.values()].map((s) => ({ field: s.field, value: s.value, count: s.refs.length, refs: s.refs.sort(byRef).slice(0, LEFT_OUT_REFS) }));
  }
  return { csv, refs, facts };
}

// ---------------------------------------------------------------------------
// CPL.csv
// ---------------------------------------------------------------------------

/** kicad-cli's arguments for the placements: CSV in mm, both sides, Do Not Populate left out, in the Gerbers' frame. */
export function posArgs(out: string, input: string, auxOrigin: boolean): string[] {
  return ["pcb", "export", "pos", "--format", "csv", "--units", "mm", "--side", "both", "--exclude-dnp", ...(auxOrigin ? ["--use-drill-file-origin"] : []), "-o", out, input];
}

export const POS_HEADER = "Ref,Val,Package,PosX,PosY,Rot,Side";
export const CPL_HEADER = ["Designator", "Mid X", "Mid Y", "Layer", "Rotation", "Value", "Footprint"];

type PosRow = { ref: string; val: string; pkg: string; x: string; y: string; rot: string; side: string };

const NUM = "(-?\\d+(?:\\.\\d+)?)";
const POS_END = new RegExp(`,${NUM},${NUM},${NUM},(top|bottom)[ \\t]*(\\r\\n|\\n|\\r|$)`, "g");

/**
 * kicad-cli's pos CSV, read from each record's ends. KiCad 10.0.8 quotes the
 * reference, value and package without escaping a quote inside them (a value
 * `4.7u, 10V "X5R"` is written `"4.7u, 10V "X5R""`), so the record is not
 * RFC 4180: its reference is the first cell, its last four (X, Y, rotation,
 * side) are plain, and the package is the cell before them; the value is
 * what lies between, commas and quotes and all.
 */
export function readPos(text: string): PosRow[] {
  const body = text.replace(/^﻿/, "");
  const first = /\r\n|\n|\r/.exec(body);
  const headEnd = first ? first.index : body.length;
  if (body.slice(0, headEnd).trim() !== POS_HEADER) throw new Error(`its header is ${JSON.stringify(body.slice(0, Math.min(headEnd, 120)))}, not ${POS_HEADER}`);
  const rows: PosRow[] = [];
  let at = first ? first.index + first[0].length : body.length;
  while (at < body.length) {
    const blank = /[ \t]*(?:\r\n|\n|\r)/y;
    blank.lastIndex = at;
    if (blank.exec(body)) {
      at = blank.lastIndex;
      continue;
    }
    let ref: string;
    let rest: number;
    if (body[at] === '"') {
      const close = body.indexOf('",', at + 1);
      if (close < 0) throw new Error(`a row at character ${at} has no end to its reference`);
      ref = body.slice(at + 1, close);
      rest = close + 2;
    } else {
      const comma = body.indexOf(",", at);
      if (comma < 0) throw new Error(`a row at character ${at} has no cells after its reference`);
      ref = body.slice(at, comma);
      rest = comma + 1;
    }
    POS_END.lastIndex = rest;
    const end = POS_END.exec(body);
    if (!end) throw new Error(`the row of ${ref} does not end in X, Y, rotation and side`);
    const middle = body.slice(rest, end.index);
    let val: string;
    let pkg: string;
    if (middle.endsWith('"')) {
      const open = middle.lastIndexOf(',"');
      if (open < 0) throw new Error(`the row of ${ref} has no package`);
      pkg = middle.slice(open + 2, -1);
      val = middle.slice(0, open);
    } else {
      const comma = middle.lastIndexOf(",");
      if (comma < 0) throw new Error(`the row of ${ref} has no package`);
      pkg = middle.slice(comma + 1);
      val = middle.slice(0, comma);
    }
    if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1);
    rows.push({ ref, val, pkg, x: end[1], y: end[2], rot: end[3], side: end[4] });
    at = end.index + end[0].length;
  }
  return rows;
}

/** An angle in [0, 360), written with the places it came with (-90.000000 → 270.000000). */
export function turn(rot: string): string {
  const places = rot.split(".")[1]?.length ?? 0;
  let r = ((Number(rot) % 360) + 360) % 360;
  if (Number(r.toFixed(places)) >= 360) r = 0;
  return r.toFixed(places);
}

/**
 * A bottom part's angle as JLCPCB reads it: the part seen from the bottom,
 * (180 − KiCad's angle) mod 360, with the places it came with. KiCad's pos
 * file gives the angle as seen from the top. HeyPCB's export and the
 * Fabrication Toolkit switch views before applying part-specific corrections.
 */
export function bottomView(rot: string): string {
  const places = rot.split(".")[1]?.length ?? 0;
  return turn((180 - Number(rot)).toFixed(places));
}

/** What CPL.csv's Rotation is, said in the answer. */
const ROTATION = { top: "KiCad's angle", bottom: "(180 - KiCad's angle) mod 360: the part seen from the bottom, as JLCPCB reads a bottom row" };

export type CplDone = { csv: string; facts: Record<string, unknown> };

/**
 * kicad-cli's placements as CPL.csv: only the parts BOM.csv lists, when
 * the project has a schematic (`bom`), and never one with no copper pad;
 * each left out by reference with why, as are the footprints kicad-cli left
 * out itself (Do Not Populate, excluded from position files). Without a
 * schematic, a footprint the board marks not in the schematic, excluded
 * from the BOM, or a fiducial is left out. `notPlaced` is what BOM.csv
 * lists that no row here places (a part off the board, or excluded from
 * position files).
 */
export function finishCpl(raw: string, board: BoardParts, bom: { refs: Set<string> } | null, sheet: SheetParts | null): CplDone {
  const rows = readPos(raw);
  const out = new Map<string, string[]>();
  // What is kept is BOM.csv's own references; the schematic's reading only names why another is not.
  const why = (ref: string): string | null => {
    const b = board.byRef.get(ref);
    if (b?.dnp) return "dnpBoard";
    if (b?.noPos) return "noPositionFile";
    if (b?.fiducial) return "fiducial";
    if (b && b.copperPads === 0) return "noCopperPads";
    if (bom && !bom.refs.has(ref)) {
      const s = sheet?.parts.get(ref);
      if (!s) return "notInSchematic";
      if (!s.listed) return s.dnp ? "dnpSchematic" : "excludedSchematic";
      if (b?.excluded) return "excludedBoard";
      return "notInBom";
    }
    if (!bom && b?.boardOnly) return "boardOnly";
    if (!bom && b?.excluded) return "excludedBoard";
    return null;
  };
  const kept: PosRow[] = [];
  for (const r of rows) {
    const reason = why(r.ref);
    if (reason) note(out, reason, r.ref);
    else kept.push(r);
  }
  const exported = new Set(rows.map((r) => r.ref));
  for (const b of board.parts) {
    if (!b.ref || exported.has(b.ref)) continue;
    if (b.dnp) note(out, "dnpBoard", b.ref);
    else if (b.noPos) note(out, "noPositionFile", b.ref);
  }
  kept.sort((a, b) => byRef(a.ref, b.ref));
  let csv = csvLine(CPL_HEADER);
  for (const r of kept) csv += csvLine([r.ref, r.x, r.y, r.side === "top" ? "Top" : "Bottom", r.side === "top" ? turn(r.rot) : bottomView(r.rot), r.val.replace(/\s*[\r\n]+\s*/g, " ").trim(), r.pkg]);
  const placed = new Set(kept.map((r) => r.ref));
  const notPlaced = bom ? [...bom.refs].filter((ref) => !placed.has(ref)).sort(byRef) : [];
  const lost = leftOut(out);
  return {
    csv,
    facts: {
      rows: kept.length,
      header: CPL_HEADER,
      origin: board.auxOrigin ? "drillPlaceOrigin" : "absolute",
      rotation: { ...ROTATION, bottomRows: kept.filter((r) => r.side !== "top").length },
      leftOutCount: lost.reduce((n, l) => n + l.count, 0),
      leftOut: lost,
      ...(bom ? { notPlaced: { count: notPlaced.length, refs: notPlaced.slice(0, LEFT_OUT_REFS) } } : {}),
    },
  };
}
