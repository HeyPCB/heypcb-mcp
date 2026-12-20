/**
 * KiCad's text variables, expanded as pcbnew prints a text, so the judge
 * (silk-judge.ts) measures what is drawn: `${TITLE}` on the silkscreen is the
 * board's title, not eight characters, and a `${REVISION}` with no revision
 * draws nothing. The tokens a board text resolves, in KiCad's order
 * (PCB_TEXT::GetShownText, then FOOTPRINT::ResolveTextVar for a footprint's
 * text, then BOARD::ResolveTextVar):
 *
 * - `LAYER`: the text's own layer, by its name in the file's layer table;
 * - in a footprint: `REFERENCE`, `VALUE`, `FOOTPRINT_LIBRARY`,
 *   `FOOTPRINT_NAME`, `NET_NAME(n)`, `SHORT_NET_NAME(n)` and `PIN_NAME(n)` of
 *   its pad n, and any of its fields by name;
 * - `<uuid or reference>:<token>`: another footprint's;
 * - `FILENAME`, `FILEPATH`, `PROJECTNAME`;
 * - the title block: `TITLE`, `ISSUE_DATE`, `CURRENT_DATE`, `REVISION`,
 *   `COMPANY`, `COMMENT1` to `COMMENT9` (an empty one prints nothing);
 * - the board's own properties (`(property "NAME" "value")` at its top), then
 *   the project's text variables (`.kicad_pro` → `text_variables`).
 *
 * A value that holds variables is expanded too (three levels deep). A token
 * none of these knows is drawn as typed when KiCad does not know it either,
 * but KiCad knows a few this does not (`NET_CLASS(n)` reads the project's net
 * classes): an unknown token is measured as at least `UNKNOWN_TOKEN` wide, so
 * the judge errs wide, never narrow.
 */
import { find, findAll, value, type Node } from "./sexpr.ts";
import { parseHeads, utf8, type BoardFile } from "./board-scan.ts";
import { layerOf } from "./board-model.ts";

/** What an unknown `${…}` is measured as, at least: twenty of the stroke font's wide capitals. */
export const UNKNOWN_TOKEN = "W".repeat(20);
const DEPTH = 3;

export type Resolve = (token: string) => string | null;

/** `text` with each `${token}` replaced as `resolve` says; tokens it does not know are listed and kept as typed. */
export function expandVars(text: string, resolve: Resolve, depth = 0): { shown: string; unknown: string[] } {
  if (!text.includes("${")) return { shown: text, unknown: [] };
  let out = "";
  const unknown: string[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "$" && text[i + 1] === "{") {
      const end = text.indexOf("}", i + 2);
      const token = end < 0 ? text.slice(i + 2) : text.slice(i + 2, end);
      i = end < 0 ? text.length : end;
      if (!token) continue; // KiCad drops an empty ${}
      const v = resolve(token);
      if (v === null) {
        unknown.push(token);
        out += "${" + token + "}";
      } else if (depth < DEPTH && v.includes("${")) {
        const inner = expandVars(v, resolve, depth + 1);
        out += inner.shown;
        unknown.push(...inner.unknown);
      } else out += v;
    } else out += text[i];
  }
  return { shown: out, unknown };
}

/** The text to measure: the shown text, each unknown token widened to at least UNKNOWN_TOKEN. */
export function measuredText(text: string, resolve: Resolve): { measured: string; shown: string; unknown: string[] } {
  const { shown, unknown } = expandVars(text, resolve);
  if (!unknown.length) return { measured: shown, shown, unknown };
  let measured = shown;
  for (const t of new Set(unknown)) {
    const literal = "${" + t + "}";
    if (literal.length < UNKNOWN_TOKEN.length) measured = measured.split(literal).join(UNKNOWN_TOKEN);
  }
  return { measured, shown, unknown };
}

type Footprint = { ref: string; uuid: string | null; lib: string; name: string; layer: string; fields: Map<string, string>; pads: Map<string, { net: string | null; pin: string | null }> };

/** The board's variables, and a resolver for each text: the board's own, or one footprint's. */
export class TextVars {
  private readonly board = new Map<string, string>();
  private readonly byRef = new Map<string, Footprint>();
  private readonly byUuid = new Map<string, Footprint>();
  private readonly byNode = new WeakMap<Node, Footprint>();
  private readonly layerNames = new Map<string, string>();

  constructor(board: Pick<BoardFile, "text" | "scan">, opts: { file: string; stem: string; projectVars?: Record<string, string>; today?: string } = { file: "", stem: "" }) {
    const nodes = parseHeads(board, new Set(["layers", "title_block", "property"]));
    for (const { node } of nodes) {
      if (node[0] === "layers") {
        for (const l of node.slice(1)) if (Array.isArray(l) && typeof l[1] === "string") this.layerNames.set(l[1], typeof l[3] === "string" ? utf8(l[3]) : l[1]);
      }
    }
    // BOARD::ResolveTextVar's order: the file's names, the title block, the board's properties, the project's variables.
    const set = (k: string, v: string) => {
      if (!this.board.has(k)) this.board.set(k, v);
    };
    set("FILENAME", opts.file ? opts.file.split(/[\\/]/).pop()! : "");
    set("FILEPATH", opts.file);
    set("PROJECTNAME", opts.stem);
    const tb = nodes.find((n) => n.node[0] === "title_block")?.node ?? null;
    const tbv = (k: string) => {
      const v = tb ? value(find(tb, k)) : null;
      return v === null ? "" : utf8(v);
    };
    set("TITLE", tbv("title"));
    set("ISSUE_DATE", tbv("date"));
    set("CURRENT_DATE", opts.today ?? localDate());
    set("REVISION", tbv("rev"));
    set("COMPANY", tbv("company"));
    const comments = new Map<string, string>();
    if (tb) for (const c of findAll(tb, "comment")) if (typeof c[1] === "string" && typeof c[2] === "string") comments.set(c[1], utf8(c[2]));
    for (let n = 1; n <= 9; n++) set(`COMMENT${n}`, comments.get(String(n)) ?? "");
    for (const { node } of nodes) if (node[0] === "property" && typeof node[1] === "string" && typeof node[2] === "string") set(utf8(node[1]), utf8(node[2]));
    for (const [k, v] of Object.entries(opts.projectVars ?? {})) if (typeof v === "string") set(k, v);
  }

  /** Index a footprint (the judge parses each once): its fields, its pads' nets and pin names. */
  addFootprint(fp: Node): void {
    const id = typeof fp[1] === "string" ? utf8(fp[1]) : "";
    const colon = id.indexOf(":");
    const fields = new Map<string, string>();
    const pads = new Map<string, { net: string | null; pin: string | null }>();
    for (const c of fp.slice(1)) {
      if (!Array.isArray(c)) continue;
      if (c[0] === "property" && typeof c[1] === "string" && typeof c[2] === "string") fields.set(utf8(c[1]), utf8(c[2]));
      else if (c[0] === "fp_text" && (c[1] === "reference" || c[1] === "value") && typeof c[2] === "string") fields.set(c[1] === "reference" ? "Reference" : "Value", utf8(c[2]));
      else if (c[0] === "pad" && typeof c[1] === "string") {
        const net = find(c, "net");
        // KiCad 8 and 9: (net 3 "GND"); KiCad 10: (net "GND").
        const name = net ? (typeof net[2] === "string" ? net[2] : typeof net[1] === "string" && !/^\d+$/.test(net[1]) ? net[1] : null) : null;
        const pin = value(find(c, "pinfunction"));
        if (!pads.has(utf8(c[1]))) pads.set(utf8(c[1]), { net: name === null ? null : utf8(name), pin: pin === null ? null : utf8(pin) });
      }
    }
    const uuid = value(find(fp, "uuid"));
    const f: Footprint = { ref: fields.get("Reference") ?? "", uuid, lib: colon >= 0 ? id.slice(0, colon) : "", name: colon >= 0 ? id.slice(colon + 1) : id, layer: layerOf(fp), fields, pads };
    if (f.ref && !this.byRef.has(f.ref)) this.byRef.set(f.ref, f);
    if (uuid) this.byUuid.set(uuid, f);
    this.byNode.set(fp, f);
  }

  layerName(layer: string): string {
    return this.layerNames.get(layer) ?? layer;
  }

  private footprintToken(f: Footprint, token: string, textLayer: string | null): string | null {
    if (token === "REFERENCE") return f.fields.get("Reference") ?? f.ref;
    if (token === "VALUE") return f.fields.get("Value") ?? "";
    if (token === "LAYER") return this.layerName(textLayer ?? f.layer);
    if (token === "FOOTPRINT_LIBRARY") return f.lib;
    if (token === "FOOTPRINT_NAME") return f.name;
    const m = /^(SHORT_NET_NAME|NET_NAME|PIN_NAME|NET_CLASS)\((.*)\)$/.exec(token);
    if (m) {
      const pad = f.pads.get(m[2]);
      if (!pad || m[1] === "NET_CLASS") return null; // a net's class is the project's netclass rules: not read here
      if (m[1] === "PIN_NAME") return pad.pin ?? "";
      const net = pad.net ?? "";
      return m[1] === "SHORT_NET_NAME" ? net.slice(net.lastIndexOf("/") + 1) : net;
    }
    return f.fields.has(token) ? f.fields.get(token)! : null;
  }

  private boardToken(token: string): string | null {
    const colon = token.indexOf(":");
    if (colon > 0) {
      const ref = token.slice(0, colon);
      const f = this.byUuid.get(ref) ?? this.byRef.get(ref);
      const v = f ? this.footprintToken(f, token.slice(colon + 1), null) : null;
      if (v !== null) return v;
    }
    return this.board.has(token) ? this.board.get(token)! : null;
  }

  /** The resolver for a text on `layer`: a board text's, or (with `fp`, indexed by addFootprint) a footprint text's. */
  resolver(layer: string, fp?: Node): Resolve {
    const f = fp ? this.byNode.get(fp) : undefined;
    return (token) => {
      if (token === "LAYER") return this.layerName(layer);
      if (f) {
        const v = this.footprintToken(f, token, layer);
        if (v !== null) return v;
      }
      return this.boardToken(token);
    };
  }

  /** The board-level names a new text may use: its title block's, its properties' and its project's. */
  names(): string[] {
    return [...this.board.keys()];
  }
}

function localDate(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
