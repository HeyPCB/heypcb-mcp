/**
 * A KiCad board read as BYTES, for the local board tools (board-tools.ts):
 * the file is held as a Buffer and read through a latin1 view of it, one
 * character a byte, so every offset below is a byte offset and an edit can
 * splice the Buffer itself, leaving every other byte as it was. A UTF-8
 * read would not do: a non-ASCII text or net name makes the string shorter
 * than the file (2,668 characters on the 70 MB VME-WREN board, 2026-12-19).
 *
 * `scanTop` finds every top-level node's span with one pass that counts
 * brackets and skips strings (about 0.1 s on that board). Only the nodes a
 * tool needs are then parsed one by one (`parseNode`); zones (37% of that
 * board) and embedded files (22%) never are.
 */
import { createHash } from "node:crypto";
import { promises as fsp } from "node:fs";
import path from "node:path";
import { refusal, RefusalError } from "./refusal.ts";
import { fileVersion, parse, type Node } from "./sexpr.ts";

/** The largest board these tools read whole. */
export const MAX_BOARD_BYTES = 256 * 1024 * 1024;
/** The first board format KiCad 8 wrote, and the newest these tools were checked against (KiCad 10.0). */
export const OLDEST_BOARD_VERSION = 20240108;
export const NEWEST_CHECKED_BOARD_VERSION = 20260206;

export type TopNode = { head: string; start: number; end: number };
export type Scan = { head: string; start: number; end: number; nodes: TopNode[] };

const HEAD = /^\(\s*([^\s()"]+)/;

/** Every top-level node of an s-expression file, by byte offset in its latin1 view. Throws on unbalanced input. */
export function scanTop(text: string): Scan {
  const nodes: TopNode[] = [];
  let depth = 0;
  let start = -1;
  let rootStart = -1;
  let rootEnd = -1;
  const n = text.length;
  for (let i = 0; i < n; i++) {
    const c = text.charCodeAt(i);
    if (c === 34) {
      // A string: skip to its closing quote, past escaped characters.
      for (i++; i < n; i++) {
        const d = text.charCodeAt(i);
        if (d === 92) i++;
        else if (d === 34) break;
      }
      if (i >= n) throw new Error("an unterminated string");
      continue;
    }
    if (c === 40) {
      if (rootEnd >= 0) throw new Error(`input after the root list at byte ${i}`);
      depth++;
      if (depth === 1) rootStart = i;
      else if (depth === 2) start = i;
    } else if (c === 41) {
      if (depth === 0) throw new Error(`an unbalanced ')' at byte ${i}`);
      if (depth === 2) nodes.push({ head: HEAD.exec(text.slice(start, start + 80))?.[1] ?? "", start, end: i + 1 });
      depth--;
      if (depth === 0) rootEnd = i + 1;
    } else if (depth === 0 && c > 32) {
      throw new Error(`text outside the root list at byte ${i}`);
    }
  }
  if (rootStart < 0 || rootEnd < 0) throw new Error("no complete root list");
  return { head: HEAD.exec(text.slice(rootStart, rootStart + 80))?.[1] ?? "", start: rootStart, end: rootEnd, nodes };
}

export function parseNode(text: string, node: { start: number; end: number }): Node {
  return parse(text.slice(node.start, node.end));
}

/** A string read through the latin1 view, as the UTF-8 text it is. */
export function utf8(latin1: string): string {
  return /[\x80-\xff]/.test(latin1) ? Buffer.from(latin1, "latin1").toString("utf8") : latin1;
}

/** A number as KiCad writes one: at most `decimals` places, no trailing zeros, never an exponent. */
export function fmtNum(n: number, decimals = 6): string {
  if (!Number.isFinite(n)) throw new Error(`not a finite number: ${n}`);
  let s = n.toFixed(decimals);
  if (s.includes(".")) s = s.replace(/0+$/, "").replace(/\.$/, "");
  return s === "-0" ? "0" : s;
}

/** A string as KiCad quotes one. */
export function quote(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;
}

export type BoardFile = {
  file: string;
  root: string;
  stem: string;
  buf: Buffer;
  /** The latin1 view: text.length === buf.length. */
  text: string;
  sha256: string;
  version: number | null;
  scan: Scan;
  mode: number;
};

export function sha256(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Read a .kicad_pcb whole and find its top-level nodes. Throws RefusalError. */
export async function readBoard(file: string, opts: { minVersion?: number } = {}): Promise<BoardFile> {
  const st = await fsp.lstat(file).catch(() => null);
  if (!st) throw new RefusalError(refusal("nothing_to_read", `${path.basename(file)} is not in ${path.dirname(file)}.`, "Pass the project's folder or its .kicad_pcb file; make the board in KiCad first if there is none."));
  if (!st.isFile()) throw new RefusalError(refusal("board_unreadable", `${path.basename(file)} is not a regular file (a link or a folder).`, "Pass the project's folder holding the board file itself, not a link to it."));
  if (st.size > MAX_BOARD_BYTES) {
    throw new RefusalError(refusal("board_too_large", `${path.basename(file)} is ${(st.size / 1e6).toFixed(0)} MB; the local board tools read at most ${MAX_BOARD_BYTES / (1024 * 1024)} MiB.`, "Check with the user that this is the board itself, not an export, then open it in KiCad instead.", { bytes: st.size }));
  }
  return boardOfBytes(file, await fsp.readFile(file), { ...opts, mode: st.mode & 0o777 });
}

/** A .kicad_pcb's bytes read as `readBoard` reads the file (check_local reads the board once, for its hash and its rows). Throws RefusalError. */
export function boardOfBytes(file: string, buf: Buffer, opts: { minVersion?: number; mode?: number; sha256?: string } = {}): BoardFile {
  if (buf.length > MAX_BOARD_BYTES) {
    throw new RefusalError(refusal("board_too_large", `${path.basename(file)} is ${(buf.length / 1e6).toFixed(0)} MB; the local board tools read at most ${MAX_BOARD_BYTES / (1024 * 1024)} MiB.`, "Check with the user that this is the board itself, not an export, then open it in KiCad instead.", { bytes: buf.length }));
  }
  const text = buf.toString("latin1");
  const version = fileVersion(text.slice(0, 4096));
  if (!/^\s*\(\s*kicad_pcb[\s)]/.test(text.slice(0, 200))) {
    throw new RefusalError(refusal("not_a_board", `${path.basename(file)} is not a KiCad board file (it does not begin with kicad_pcb).`, "Pass the KiCad project's folder, or its .kicad_pcb file."));
  }
  const min = opts.minVersion ?? OLDEST_BOARD_VERSION;
  if (version !== null && version < min) {
    throw new RefusalError(
      refusal("kicad_file_too_old", `${path.basename(file)} is in an older KiCad format (version ${version}); the local board tools read KiCad 8 files and newer.`, "Open the project in KiCad 8 or newer and save it (that upgrades the file), then call the tool again.", {
        file: path.basename(file),
        version,
      })
    );
  }
  let scan: Scan;
  try {
    scan = scanTop(text);
  } catch (err) {
    throw new RefusalError(refusal("board_unreadable", `${path.basename(file)} is not a complete KiCad board file (${(err as Error).message}).`, "Open the board in KiCad: if it loads, save it again there, then call the tool again.", { file: path.basename(file) }));
  }
  return { file, root: path.dirname(file), stem: path.basename(file).replace(/\.kicad_pcb$/i, ""), buf, text, sha256: opts.sha256 ?? sha256(buf), version, scan, mode: opts.mode ?? 0o644 };
}

/** The top-level nodes with one of `heads`, parsed. */
export function parseHeads(board: Pick<BoardFile, "text" | "scan">, heads: ReadonlySet<string>): Array<{ node: Node; top: TopNode }> {
  const out: Array<{ node: Node; top: TopNode }> = [];
  for (const top of board.scan.nodes) if (heads.has(top.head)) out.push({ node: parseNode(board.text, top), top });
  return out;
}
