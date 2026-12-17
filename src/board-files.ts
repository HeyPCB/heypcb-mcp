/**
 * Designs from other tools for `upload_project`. Two readers, merged from the
 * package's two lines on 2026-12-13: `locateUpload` and `collectBoard` (the
 * public package's, 0.1.9, the section at the end of this file) decide first;
 * where they find nothing they take, local-tools.ts asks the reading below,
 * which also takes Altium sheets with no board (`designAtFile`,
 * `designInFolder`).
 *
 * A design from another tool, sent to HeyPCB's import (2026-11-29, #4358;
 * Altium sheets since 2026-11-30): an Altium board (`.PcbDoc`, or the one an
 * Altium project folder or its `.PrjPcb` names), an Eagle `.brd`, an EasyEDA
 * `.json` or `.epro`, and Altium schematic sheets with no board. The import
 * converts a board with KiCad's own importers, keeping its tracks, vias and
 * zones, and reads Altium sheets itself (KiCad 10 reads no `.SchDoc`) into a
 * schematic-only project: their parts and connections over a new blank
 * board. Nothing is converted here.
 *
 * - A board goes as it is, one file, and nothing but that file is read. A
 *   file is taken by its name, case-blind as the server reads it. Any
 *   `.json` goes: the server reads its bytes and refuses one that is no
 *   EasyEDA board by what it is.
 * - A folder with no KiCad project (KiCad's own search runs first,
 *   kicad-files.ts `locateProject`) is searched to three folders deep, past
 *   hidden folders and files, backups, Altium's `History`, previews, logs
 *   and outputs: one `.PcbDoc` is the board; several, the one a `.PrjPcb`
 *   there lists where it says, else the agent is asked which
 *   (`several_projects`, with the candidates). Then an Eagle `.brd`, then an
 *   EasyEDA `.epro` / `.epro2` / `PCB_*.json`. A board the one Altium
 *   project with sheets there does not list is no answer for that folder:
 *   the project decides, as from its `.PrjPcb`. With no board, the Altium
 *   project there, searched as deep as its sheets are (eight folders).
 * - An Altium project's board is the `.PcbDoc` it lists, found where the
 *   project says (case-blind, as Windows finds it) or else by its name in
 *   the project's folder, when one alone is nearest the top: the same answer
 *   from the project's folder, its `.PrjPcb` and its sheets. A project whose
 *   board is here imports from it; its sheets are sent only when it has
 *   none here.
 * - A project's sheets go zipped, as the dashboard zips its folder holding
 *   only what the import reads: the `.PrjPcb`, every `.SchDoc` it lists, and
 *   the sheets their sheet symbols name, read from each sheet as the import
 *   reads it (`sheetRefs`) and each found as the import finds it
 *   (`findSheet`). A `.SchDoc` named outright goes with its project's when a
 *   `.PrjPcb` beside it, in one of the two folders above, or in a folder
 *   beside its own lists it where it is (Altium connects a project's sheets
 *   as one design, so one of them alone would come in cut off); otherwise as
 *   it is, zipped with the sheets its sheet symbols name when it has any. A
 *   folder with no project sends every sheet in it, as one design, unless a
 *   project above it, or in a folder beside it, lists them, which then goes
 *   as for a sheet named outright. A board over the server's 50 MB does not
 *   stop a sheet named outright.
 * - Refused by name, nothing sent: a sheet, or a folder of sheets, of a
 *   project whose board is here (`altium_schematic_only`); a sheet the
 *   project lists, or a sheet symbol names, that is not here
 *   (`import_incomplete_schematic`, the import's own code: it reads a design
 *   only whole) or that lies outside the folder the upload holds
 *   (`unsafe_path`, a copy of its name inside never taken for it; so does a
 *   link leading out of it, when local-tools.ts makes the zip); a design of
 *   more than 200 sheets (`altium_schematic_unsupported`, the import's own);
 *   a project file that cannot be read as the import reads it, or a folder
 *   a search needed that cannot be read (`project_file_unreadable`); a
 *   `.PrjPcb` that lists no board and no sheet here (`no_board`); a folder
 *   named outright with more folders in it than a search enters
 *   (`folder_too_large`); a file over the server's 50 MB.
 * - A network or device path a project or a sheet names (`\\server\share`)
 *   is never looked at: on Windows, looking signs in to that computer.
 */
import { promises as fsp, realpath as realpathWalk, type Dirent } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expandHome, findFiles, locateProject, MAX_PROJECT_BYTES, several as severalFound, tilde, tooLarge as tooLargeRefusal, Walker, type Collection, type NameTest } from "./kicad-files.ts";
import { refusal, RefusalError } from "./refusal.ts";

export type BoardFormat = "altium" | "eagle" | "easyeda";
export type BoardFile = { path: string; fileName: string; format: BoardFormat; bytes: number };

/**
 * Altium schematic sheets for the import. `root` null: one sheet, sent as it
 * is. Otherwise a zip of `project` (when the sheets are a project's) and
 * `sheets`, each under its path below `root`.
 */
export type AltiumSheets = {
  root: string | null;
  project: string | null;
  /** Absolute, as the disk spells them. */
  sheets: string[];
  /** What the result says beyond what went. */
  notes: string[];
  /** The project's name on HeyPCB when it is neither the project's nor the folder's: a top sheet's, zipped with its child sheets. */
  name?: string;
};

/** What a path names for the import, when it is no KiCad project. `notes`: what the result says beyond what went. */
export type ForeignDesign = { board: BoardFile; notes?: string[] } | { sheets: AltiumSheets };

/** What a file's name says it is, or null for a name the import does not take as a board. */
export function boardFormat(name: string): BoardFormat | null {
  const n = name.toLowerCase();
  if (n.endsWith(".pcbdoc")) return "altium";
  if (n.endsWith(".brd")) return "eagle";
  if (n.endsWith(".json") || n.endsWith(".epro") || n.endsWith(".epro2")) return "easyeda";
  return null;
}

/**
 * The folders a search for a board or a project here never enters: hidden
 * ones, node_modules, backups, editors' autosaves, and what Altium fills with
 * history, previews, logs and outputs.
 */
const SKIP_DIRS = /^(node_modules|\..*|.*-backups|#auto_saved_files#|history|__previews|__macosx|project outputs.*|project logs.*)$/i;
/**
 * The folders HeyPCB's import passes by when it reads sheets
 * (altium_import.py `_SKIP_DIRS`), and no other: sheets are found here as the
 * import finds them, so a sheet it reads is never called missing here, and
 * none is sent that it would pass by.
 */
const IMPORT_SKIPS = /^(history|__previews|project logs for .*|project outputs for .*|__macosx|\..*)$/i;
const ALTIUM_PROJECT = /\.prjpcb$/i;
const ALTIUM_BOARD = /\.pcbdoc$/i;
const ALTIUM_SCHEMATIC = /\.schdoc$/i;
const EASYEDA_IN_FOLDER = /(\.epro2?$|^pcb_.*\.json$)/i;
const isProject = (n: string) => ALTIUM_PROJECT.test(n);
const isBoard = (n: string) => ALTIUM_BOARD.test(n);
const isSheet = (n: string) => ALTIUM_SCHEMATIC.test(n);
/** How deep a folder is searched for a board, and for the project with sheets that claims it. */
const BOARD_DEPTH = 3;
/** How deep a folder is searched for sheets, for a project with sheets when it holds no board, and for a listed sheet or board by its name (the import's own search has no limit). */
const SHEET_DEPTH = 8;
/** How many folders above a sheet or a folder named outright are searched for the project that lists it. */
const PROJECT_LEVELS_UP = 2;
/** The largest project file HeyPCB's import reads (4 MiB); Altium writes kilobytes. */
const MAX_PROJECT_FILE_BYTES = 4 * 1024 * 1024;
/** The largest sheet HeyPCB's import reads (64 MiB, altium_sch.py MAX_SHEET_BYTES). */
const MAX_SHEET_BYTES = 64 * 1024 * 1024;
/** The most sheets HeyPCB's import reads as one design (altium_sch.py MAX_SHEETS). */
const MAX_SHEETS = 200;

const BOARD_FIX = "Pass the board file itself — an Altium .PcbDoc, an Eagle .brd, an EasyEDA .json or .epro — or its project's folder.";
const WHICH_PROJECT_FIX = "Call upload_project again with `path` set to the .PrjPcb of the project you mean.";

/** The characters Python's `str.strip()` and `\s` take for white space (`str.isspace`), which the import reads records with. */
const PY_SPACE = "\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const PY_STRIP = new RegExp(`^[${PY_SPACE}]+|[${PY_SPACE}]+$`, "g");
const PY_LEADING_INT = new RegExp(`^[${PY_SPACE}]*([-+]?[0-9]+)`);

/** `s.strip()`, as Python strips it. */
function pyStrip(s: string): string {
  return s.replace(PY_STRIP, "");
}

// --- the search --------------------------------------------------------------------

/** How many folders one search enters before it stops; the files of every folder it enters are all read. */
const SEARCH_FOLDERS = 5000;
const SEARCH_FOLDERS_WORDS = "5,000";

/**
 * What a search found, in name order: the files; whether it stopped before a
 * folder for its budget (`cut`); the folders it could not read, with why. A
 * folder that cannot be read is no empty one, so whoever decides from a
 * search that did not read all it was asked to refuses rather than guess.
 */
type Search = { files: string[]; cut: boolean; unread: Array<{ dir: string; why: string }> };

function errWhy(err: unknown): string {
  return (err as NodeJS.ErrnoException)?.code ?? (err as Error)?.message ?? String(err);
}

async function walk(dir: string, test: (name: string) => boolean, depth: number, skip: RegExp, s: Search & { left: number }): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (err) {
    s.unread.push({ dir, why: errWhy(err) });
    return;
  }
  const sorted = entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const d of sorted) {
    // A hidden file is no design file: among them macOS's `._` twin of each file on a FAT or network volume, which the dashboard skips too.
    if (d.name.startsWith(".") || !test(d.name)) continue;
    const p = path.join(dir, d.name);
    // A link is followed, as a board path named outright is: the board is the file it leads to.
    if (d.isFile() || (d.isSymbolicLink() && (await fsp.stat(p).catch(() => null))?.isFile())) s.files.push(p);
  }
  if (depth <= 0) return;
  for (const d of sorted) {
    if (!d.isDirectory() || skip.test(d.name)) continue;
    // Only a folder entered is charged: a folder of many files is read whole, and never called too large for them.
    if (s.left <= 0) {
      s.cut = true;
      return;
    }
    s.left--;
    await walk(path.join(dir, d.name), test, depth - 1, skip, s);
  }
}

/** The files below `dir` whose names pass `test`, to `depth` folders down, past `skip`'s folders, in name order (`Search`). */
async function search(dir: string, test: (name: string) => boolean, depth: number, skip = SKIP_DIRS): Promise<Search> {
  const s = { files: [] as string[], cut: false, unread: [] as Search["unread"], left: SEARCH_FOLDERS };
  await walk(dir, test, depth, skip, s);
  return { files: s.files, cut: s.cut, unread: s.unread };
}

/** The refusal for a search that did not read all of `dir`, when what it was asked (`what`) depends on all of it; null for one that did. */
function incomplete(s: Search, dir: string, what: string): RefusalError | null {
  if (s.cut) {
    return new RefusalError(
      refusal(
        "folder_too_large",
        `${tilde(dir)} holds more folders than HeyPCB searches (${SEARCH_FOLDERS_WORDS}), so it could not tell ${what}, and nothing was sent.`,
        "Call upload_project again with the design's own folder (the one that holds its .PrjPcb, its .PcbDoc or its sheets), or with that file itself.",
        { searched: SEARCH_FOLDERS }
      )
    );
  }
  if (s.unread.length) {
    const u = s.unread[0];
    return new RefusalError(
      refusal(
        "project_file_unreadable",
        `HeyPCB could not read ${tilde(u.dir)} (${u.why})${u.dir === dir ? "" : `, in ${tilde(dir)}`}, so it could not tell ${what}, and nothing was sent.`,
        "Check that the folder is readable by the program running HeyPCB (on a Mac, that it may read this folder), or call upload_project again with the design's own folder or file.",
        { path: tilde(u.dir), unread: s.unread.length }
      )
    );
  }
  return null;
}

/** Said in a refusal of what a search did not find, when it did not read all it was asked to (`Search`). */
function partly(s: Search | null): string {
  if (s?.cut) return ` (HeyPCB searches only its first ${SEARCH_FOLDERS_WORDS} folders)`;
  if (s?.unread.length) return ` (HeyPCB could not read ${tilde(s.unread[0].dir)})`;
  return "";
}

/** `search`, for a folder named outright: what it holds is decided from all of it, never from part, so a search that could not read all of it is refused by name. */
async function filesIn(dir: string, test: (name: string) => boolean, depth: number, skip = SKIP_DIRS): Promise<string[]> {
  const s = await search(dir, test, depth, skip);
  const refused = incomplete(s, dir, "which design it holds");
  if (refused) throw refused;
  return s.files;
}

// --- paths -------------------------------------------------------------------------

async function isFile(p: string): Promise<boolean> {
  return (await fsp.stat(p).catch(() => null))?.isFile() === true;
}

/** Whether `p` lies below `root` (a path, links not followed). */
export function within(root: string, p: string): boolean {
  const rel = path.relative(root, p);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

/**
 * A path with every link resolved, by Node's JavaScript walk: the native call
 * behind `fs.promises.realpath` fails (EISDIR) on some Windows RAM and
 * virtual drives where reading the file works.
 */
export function realPath(p: string): Promise<string> {
  return new Promise((resolve, reject) => realpathWalk(p, (err, real) => (err ? reject(err) : resolve(real))));
}

/** The file a path is, whatever spelling or link reaches it: its device and inode (its real path where the disk keeps none). */
async function fileId(p: string): Promise<string | null> {
  const st = await fsp.stat(p, { bigint: true }).catch(() => null);
  if (!st) return null;
  return st.ino === 0n ? `real:${await realPath(p).catch(() => path.resolve(p))}` : `${st.dev}:${st.ino}`;
}

/** A name as Windows compares it: case-blind, and blind to how its accents are composed (a Mac keeps either form on disk). */
function fold(name: string): string {
  return name.normalize("NFC").toLowerCase();
}

/**
 * `rel` under `base` as the disk spells it, matched segment by segment as
 * Windows (where Altium wrote the path) matches it, case-blind; null when it
 * is not there. The disk's own spelling, so a path a project lists compares
 * equal to the one a folder listing found, on any filesystem. `..` goes up
 * from where a folder really is, as the file system goes up from a link. A
 * document on another drive, which Altium lists by its absolute path
 * (`D:\…`), is looked for there, on this computer's terms (a Windows drive is
 * no path on a Mac). A network or device path (`\\server\share\…`,
 * `\\?\…`, its `\` made `/`) is never looked at: on Windows, looking would
 * sign in to the computer a downloaded project names.
 */
export async function onDisk(base: string, rel: string): Promise<string | null> {
  if (rel.startsWith("//")) return null;
  let at = base;
  const native = rel.split("/").join(path.sep);
  if (path.isAbsolute(native)) {
    at = path.parse(native).root;
    rel = native.slice(at.length).split(path.sep).join("/");
  }
  for (const seg of rel.split("/").filter((s) => s && s !== ".")) {
    if (seg === "..") {
      at = path.dirname(await realPath(at).catch(() => at));
      continue;
    }
    let names: string[];
    try {
      names = await fsp.readdir(at);
    } catch {
      return null;
    }
    const hit = names.find((n) => n === seg) ?? names.find((n) => fold(n) === fold(seg));
    if (!hit) return null;
    at = path.join(at, hit);
  }
  return at;
}

/**
 * A folder as the disk has it: every link resolved, each name spelled as the
 * disk spells it. Every path found below it then compares equal to the same
 * file reached through a project's listing, whatever case, accents or link
 * the folder was named with. The real path as given where a folder on the way
 * cannot be listed.
 */
async function canonical(dir: string): Promise<string> {
  const real = await realPath(dir).catch(() => path.resolve(dir));
  const root = path.parse(real).root;
  return (await onDisk(root, path.relative(root, real).split(path.sep).join("/"))) ?? real;
}

/** A file in its `canonical` folder, its name as the disk spells it; the file itself, a link or not, is the one named. */
async function canonicalFile(file: string): Promise<string> {
  const dir = await canonical(path.dirname(file));
  const name = path.basename(file);
  const names = await fsp.readdir(dir).catch(() => [] as string[]);
  return path.join(dir, names.find((n) => n === name) ?? names.find((n) => fold(n) === fold(name)) ?? name);
}

/** The files named as `rel` ends among `files` (case- and accent-blind) that lie nearest the top, in search order: the first is the one the import picks. */
function nearest(files: string[], rel: string): string[] {
  const name = fold(path.posix.basename(rel));
  const named = files.filter((f) => fold(path.basename(f)) === name);
  const depth = (f: string) => f.split(path.sep).length;
  const top = Math.min(...named.map(depth));
  return named.filter((f) => depth(f) === top);
}

/** Whether `p`, below `root`, lies in a folder HeyPCB's import passes by when it reads sheets. */
function skippedBelow(root: string, p: string): boolean {
  return path
    .relative(root, path.dirname(p))
    .split(path.sep)
    .some((seg) => seg !== "" && IMPORT_SKIPS.test(seg));
}

/** Whether `dir` is the home folder, one above it, or a disk's top: too wide to search for a project in every folder it holds. */
function tooWide(dir: string): boolean {
  const home = os.homedir();
  return path.parse(dir).root === dir || fold(dir) === fold(home) || within(dir, home);
}

// --- project files -----------------------------------------------------------------

/**
 * A project file's text: UTF-8 when its bytes are UTF-8 (a BOM dropped),
 * UTF-16 by its BOM, else latin1 (Altium's ANSI files). A board named in
 * Japanese is a path on disk only when it is read in the encoding it was
 * written in (the review of #4509).
 */
function projectText(bytes: Buffer): string {
  if (isUtf16(bytes)) return new TextDecoder(bytes[0] === 0xff ? "utf-16le" : "utf-16be").decode(bytes.subarray(2));
  const body = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? bytes.subarray(3) : bytes;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    return body.toString("latin1");
  }
}

function isUtf16(bytes: Buffer): boolean {
  return (bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff);
}

async function projectBytes(prj: string): Promise<Buffer> {
  let st: import("node:fs").Stats;
  try {
    st = await fsp.stat(prj);
  } catch (err) {
    throw unreadableProject(prj, err);
  }
  if (st.size > MAX_PROJECT_FILE_BYTES) {
    throw new RefusalError(
      refusal(
        "project_file_unreadable",
        `${tilde(prj)} is ${(st.size / 1e6).toFixed(1)} MB, larger than any Altium project file HeyPCB reads (4 MB), so it was not read and nothing was sent.`,
        "Check with the user what this file is. If it is not the project's own .PrjPcb, ask them to move it out of the folder, then call upload_project again.",
        { bytes: st.size, reason: `${(st.size / 1e6).toFixed(1)} MB, more than a project file HeyPCB reads` }
      )
    );
  }
  try {
    return await fsp.readFile(prj);
  } catch (err) {
    throw unreadableProject(prj, err);
  }
}

function unreadableProject(prj: string, err: unknown): RefusalError {
  return new RefusalError(
    refusal(
      "project_file_unreadable",
      `HeyPCB could not read ${tilde(prj)} (${errWhy(err)}), so it cannot tell what this Altium project holds, and nothing was sent.`,
      "Check that the file is readable and not open in another program that locks it, then call upload_project again.",
      { reason: errWhy(err) }
    )
  );
}

/** One `DocumentPath=` line, as HeyPCB's import matches it (altium_sch.py `_project_settings`): the key as Altium writes it, the value to the line's end. */
const DOCUMENT_PATH = new RegExp(`^[${PY_SPACE}]*DocumentPath[${PY_SPACE}]*=[${PY_SPACE}]*(.+?)[${PY_SPACE}]*$`, "s");

/**
 * Each document line of a project file, as read here (`doc`, in the file's
 * own encoding, `projectText`) and as HeyPCB's import reads it (`imported`,
 * latin1, null where it reads no document on that line, and on every line
 * of a UTF-16 file), each with `\` made `/`. The two readings split at the
 * same bytes, so their lines pair up.
 */
function documentLines(bytes: Buffer): Array<{ doc: string; imported: string | null }> {
  const ours = projectText(bytes).split("\n");
  const theirs = isUtf16(bytes) ? null : bytes.toString("latin1").split("\n");
  const out: Array<{ doc: string; imported: string | null }> = [];
  ours.forEach((line, i) => {
    const m = DOCUMENT_PATH.exec(line);
    if (!m) return;
    const t = theirs ? DOCUMENT_PATH.exec(theirs[i] ?? "") : null;
    out.push({ doc: m[1].replace(/\\/g, "/"), imported: t ? t[1].replace(/\\/g, "/") : null });
  });
  return out;
}

/**
 * The documents an Altium project lists (its `DocumentPath=` lines), as it
 * writes them with `\` made `/`. A project file that cannot be read is
 * refused by name, never taken for one that lists nothing.
 */
async function projectDocuments(prj: string): Promise<string[]> {
  return documentLines(await projectBytes(prj)).map((d) => d.doc);
}

/** A folder, or a project file, that a look for the project above the path named could not read. */
type Unread = { path: string; why: string; folder: boolean };

/** A project file that could not be read, above the folder named: said in a note, never a refusal (it may be any project at all). */
function unreadProjectFile(err: unknown, prj: string): Unread {
  if (!(err instanceof RefusalError) || err.refusal.code !== "project_file_unreadable") throw err;
  return { path: prj, why: String(err.refusal.reason ?? "unreadable"), folder: false };
}

/** What a look for the project above could not read (`what`, "this sheet" or "these sheets"), said once: the one thing, or a count naming three. */
function unreadNotes(unread: Unread[], what: string): string[] {
  if (!unread.length) return [];
  if (unread.length === 1) {
    const u = unread[0];
    return [
      u.folder
        ? `HeyPCB could not read ${tilde(u.path)} (${u.why}), so a project there that lists ${what} was not looked for.`
        : `HeyPCB did not read ${tilde(u.path)} (${u.why}), so whether it lists ${what} was not checked.`,
    ];
  }
  const items = sentence(unread.map((u) => `${tilde(u.path)} (${u.why})`));
  return [`HeyPCB could not read ${unread.length} folders or project files near ${what}: ${items}. Whether a project among them lists ${what === "this sheet" ? "it" : "them"} was not checked.`];
}

// --- boards ------------------------------------------------------------------------

function several(found: string[], base: string, what: string, which = "board", fix = "Call upload_project again with `path` set to the board file you mean."): RefusalError {
  return new RefusalError(
    refusal("several_projects", `${tilde(base)} holds ${found.length} ${what}, so HeyPCB cannot tell which ${which} you mean.`, fix, {
      candidates: found.slice(0, 10).map((f) => path.relative(base, f) || path.basename(f)),
    })
  );
}

/**
 * The `.PcbDoc` boards an Altium project lists that are here, as the disk
 * spells them: each where the project says; else, `byName`, the one of its
 * name nearest the top of the project's folder (a board moved with its
 * project). Several equally near are refused (`several_projects`), and so is
 * a board not found in a search that did not read all of the folder: it may
 * be in the rest. `notHere`: listed, found neither way, as the project
 * writes them.
 */
async function listedBoards(prj: string, byName = true): Promise<{ found: string[]; notHere: string[] }> {
  const root = path.dirname(prj);
  const out = { found: [] as string[], notHere: [] as string[] };
  let inFolder: Search | null = null;
  for (const rel of (await projectDocuments(prj)).filter(isBoard)) {
    const at = await onDisk(root, rel);
    let hit = at && (await isFile(at)) ? at : null;
    if (!hit && byName) {
      inFolder ??= await search(root, isBoard, SHEET_DEPTH);
      const near = nearest(inFolder.files, rel);
      if (near.length > 1) throw several(near, root, `boards named ${path.posix.basename(rel)}, the board ${path.basename(prj)} lists`);
      hit = near[0] ?? null;
      const refused = hit ? null : incomplete(inFolder, root, `where ${path.basename(prj)}'s board, ${path.posix.basename(rel)}, is`);
      if (refused) throw refused;
    }
    if (!hit) out.notHere.push(rel);
    else if (!out.found.includes(hit)) out.found.push(hit);
  }
  return out;
}

/** The `.PcbDoc` boards an Altium project lists that are here (`listedBoards`). */
export async function projectBoards(prj: string): Promise<string[]> {
  return (await listedBoards(prj)).found;
}

async function asBoard(abs: string): Promise<BoardFile> {
  const format = boardFormat(abs);
  if (!format) throw new RefusalError(refusal("not_a_board", `${tilde(abs)} is not a board file HeyPCB imports.`, BOARD_FIX));
  const st = await fsp.stat(abs);
  if (!st.isFile()) throw new RefusalError(refusal("not_a_board", `${tilde(abs)} is not a file.`, BOARD_FIX));
  if (st.size > MAX_PROJECT_BYTES) {
    throw new RefusalError(
      refusal(
        "project_too_large",
        `${tilde(abs)} is ${(st.size / 1e6).toFixed(1)} MB; HeyPCB takes at most 50 MB.`,
        "Check with the user that this is the board itself and not an export or an archive of the project: a board file over 50 MB cannot be imported.",
        { bytes: st.size }
      )
    );
  }
  return { path: abs, fileName: path.basename(abs), format, bytes: st.size };
}

/** The one board a FOLDER holds, or null when it holds none of these. Throws RefusalError for several. */
export async function boardInFolder(dir: string): Promise<BoardFile | null> {
  const altium = await filesIn(dir, isBoard, BOARD_DEPTH);
  if (altium.length === 1) return asBoard(altium[0]);
  if (altium.length > 1) {
    // The board an Altium project here lists where it says, when exactly one is: the same file, whatever path reached it.
    const listed = new Set<string>();
    for (const prj of await filesIn(dir, isProject, BOARD_DEPTH)) {
      for (const b of (await listedBoards(prj, false)).found) {
        const id = await fileId(b);
        if (id) listed.add(id);
      }
    }
    const chosen: string[] = [];
    for (const a of altium) if (listed.has((await fileId(a)) ?? "")) chosen.push(a);
    if (chosen.length === 1) return asBoard(chosen[0]);
    throw several(chosen.length > 1 ? chosen : altium, dir, "Altium boards (.PcbDoc)");
  }
  for (const [test, what] of [
    [(n: string) => /\.brd$/i.test(n), "Eagle boards (.brd)"],
    [(n: string) => EASYEDA_IN_FOLDER.test(n), "EasyEDA designs (.epro, PCB_*.json)"],
  ] as const) {
    const found = await filesIn(dir, test, BOARD_DEPTH);
    if (found.length === 1) return asBoard(found[0]);
    if (found.length > 1) throw several(found, dir, what);
  }
  return null;
}

// --- a sheet, read as the import reads it ------------------------------------------

const CFB_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const ENDOFCHAIN = 0xfffffffe;
const NOSTREAM = 0xffffffff;
const MAXREGSECT = 0xfffffffa;
/** The largest stream the import reads from a compound file (altium_import.py STREAM_MAX_BYTES). */
const STREAM_MAX_BYTES = 16 * 1024 * 1024;
/** The most records the import reads from one sheet (altium_sch.py MAX_RECORDS). */
const MAX_RECORDS = 400_000;
const BINARY_HEADER = "protel for windows - schematic capture binary file version 5.0";
const ASCII_HEADER = "protel for windows - schematic capture ascii file version 5.0";
const SHEET_SYMBOL = 15;
const SHEET_FILE_NAME = 33;

/**
 * One stream at the top of an OLE2 compound file (MS-CFB), read as HeyPCB's
 * import reads it (altium_import.py `CompoundFile`): every chain capped and
 * never repeated, every sector inside the file. Null for none, and for a file
 * the import would not read (it refuses that sheet by name).
 */
function cfbStream(data: Buffer, name: string): Buffer | null {
  if (data.length < 512 || !data.subarray(0, 8).equals(CFB_MAGIC)) return null;
  const major = data.readUInt16LE(26);
  const shift = data.readUInt16LE(30);
  const miniShift = data.readUInt16LE(32);
  if (!((major === 3 && shift === 9) || (major === 4 && shift === 12)) || miniShift !== 6) return null;
  const ssz = 2 ** shift;
  const msz = 2 ** miniShift;
  const cutoff = data.readUInt32LE(56);
  const nsect = Math.max(0, Math.floor((data.length - 1) / ssz));
  const nFat = data.readUInt32LE(44);
  const firstDir = data.readUInt32LE(48);
  const firstMini = data.readUInt32LE(60);
  const nMini = data.readUInt32LE(64);
  const firstDifat = data.readUInt32LE(68);
  const nDifat = data.readUInt32LE(72);
  if (nFat > nsect || nMini > nsect || nDifat > nsect) return null;
  const sector = (sid: number): Buffer => {
    if (sid > MAXREGSECT || sid >= nsect) throw new Error(`sector ${sid} is outside the file`);
    const block = data.subarray((sid + 1) * ssz, (sid + 2) * ssz);
    return block.length === ssz ? block : Buffer.concat([block, Buffer.alloc(ssz - block.length)]);
  };
  const words = (buf: Buffer): number[] => {
    const out: number[] = [];
    for (let i = 0; i + 4 <= buf.length; i += 4) out.push(buf.readUInt32LE(i));
    return out;
  };
  const chain = (start: number, table: number[], limit: number): number[] => {
    const out: number[] = [];
    const seen = new Set<number>();
    for (let sid = start; sid !== ENDOFCHAIN; sid = table[sid]) {
      if (sid > MAXREGSECT || sid >= table.length || seen.has(sid) || out.length >= limit) throw new Error("a sector chain leaves the file or repeats");
      seen.add(sid);
      out.push(sid);
    }
    return out;
  };
  try {
    const fatSids = words(data.subarray(76, 76 + 109 * 4)).filter((s) => s <= MAXREGSECT);
    const seenDifat = new Set<number>();
    for (let sid = firstDifat; sid <= MAXREGSECT && fatSids.length < nFat; ) {
      if (seenDifat.has(sid) || seenDifat.size > nDifat) return null;
      seenDifat.add(sid);
      const entries = words(sector(sid));
      for (const s of entries.slice(0, -1)) if (s <= MAXREGSECT) fatSids.push(s);
      sid = entries[entries.length - 1];
    }
    const fat: number[] = [];
    for (const s of fatSids.slice(0, nFat)) for (const w of words(sector(s))) fat.push(w);
    const dirBytes = Buffer.concat(chain(firstDir, fat, nsect).map(sector));
    const dir: Array<{ name: string; kind: number; left: number; right: number; child: number; start: number; size: number }> = [];
    for (let off = 0; off + 128 <= dirBytes.length; off += 128) {
      const nameLen = Math.min(dirBytes.readUInt16LE(off + 64), 64);
      dir.push({
        name: dirBytes.subarray(off, off + Math.max(0, nameLen - 2)).toString("utf16le"),
        kind: dirBytes[off + 66],
        left: dirBytes.readUInt32LE(off + 68),
        right: dirBytes.readUInt32LE(off + 72),
        child: dirBytes.readUInt32LE(off + 76),
        start: dirBytes.readUInt32LE(off + 116),
        size: major === 3 ? dirBytes.readUInt32LE(off + 120) : Number(dirBytes.readBigUInt64LE(off + 120)),
      });
    }
    if (!dir.length || dir[0].kind !== 5) return null;
    const minifat = firstMini <= MAXREGSECT && nMini ? words(Buffer.concat(chain(firstMini, fat, nMini).map(sector))) : [];
    // The root's child of that name, its sibling tree walked whole, compared case-blind as the format compares names.
    const want = name.toUpperCase();
    const stack = [dir[0].child];
    const visited = new Set<number>();
    let node = -1;
    while (stack.length && node < 0) {
      const i = stack.pop()!;
      if (i === NOSTREAM || i >= dir.length || visited.has(i)) continue;
      visited.add(i);
      if (dir[i].name.toUpperCase() === want) node = i;
      else stack.push(dir[i].left, dir[i].right);
    }
    if (node < 0 || dir[node].kind !== 2) return null;
    const { start, size } = dir[node];
    if (size > STREAM_MAX_BYTES) return null;
    if (size === 0) return Buffer.alloc(0);
    let bytes: Buffer;
    if (size < cutoff) {
      const root = dir[0];
      if (root.size > STREAM_MAX_BYTES * 4) return null;
      const mini = Buffer.concat((root.size ? chain(root.start, fat, Math.floor(root.size / ssz) + 1) : []).map(sector)).subarray(0, root.size);
      bytes = Buffer.concat(chain(start, minifat, Math.floor(size / msz) + 1).map((s) => mini.subarray(s * msz, (s + 1) * msz)));
    } else {
      bytes = Buffer.concat(chain(start, fat, Math.floor(size / ssz) + 1).map(sector));
    }
    return bytes.length < size ? null : bytes.subarray(0, size);
  } catch {
    return null;
  }
}

type Props = Map<string, string>;

/**
 * One `|KEY=VALUE|…` list as the import reads it (altium_import.py
 * `parse_properties`): keys trimmed and upper-cased; values trimmed, UTF-8
 * under a `%UTF8%` key and latin1 under any other; the first of a repeated
 * key kept.
 */
function properties(body: Buffer): Props {
  if (body.length && body[body.length - 1] === 0) body = body.subarray(0, body.length - 1);
  const props: Props = new Map();
  for (let from = 0; from <= body.length; ) {
    const bar = body.indexOf(0x7c, from);
    const to = bar < 0 ? body.length : bar;
    const token = body.subarray(from, to);
    from = to + 1;
    const eq = token.indexOf(0x3d);
    if (eq < 0) continue;
    const key = pyStrip(token.subarray(0, eq).toString("latin1")).toUpperCase();
    if (!key || props.has(key)) continue;
    const value = token.subarray(eq + 1);
    props.set(key, pyStrip(key.startsWith("%UTF8%") ? value.toString("utf8") : value.toString("latin1")));
  }
  return props;
}

/** A record's whole number as KiCad's importer reads one (its leading digits, altium_sch.py `_int`), -1 for none. */
function leadingInt(p: Props, key: string): number {
  const m = PY_LEADING_INT.exec(p.get(key) ?? "");
  return m ? Number(m[1]) : -1;
}

/** A binary stream's header record and the records after it by index, a record in Altium's binary form null (altium_sch.py `_stream_records`); null for a stream the import would not read. */
function streamRecords(blob: Buffer): { header: Props | null; records: Array<Props | null> } | null {
  const records: Array<Props | null> = [];
  let header: Props | null = null;
  let first = true;
  let pos = 0;
  while (blob.length - pos >= 4) {
    const word = blob.readUInt32LE(pos);
    pos += 4;
    const length = word & 0xffffff;
    if (length > blob.length - pos) return null;
    const rec = word >>> 24 ? null : properties(blob.subarray(pos, pos + length));
    pos += length;
    if (first) {
      header = rec;
      first = false;
      continue;
    }
    records.push(rec);
    if (records.length > MAX_RECORDS) return null;
  }
  return pos === blob.length ? { header, records } : null;
}

/** An ASCII sheet's sections, each its header and its records by index (altium_sch.py `_ascii_sections`); null past the records the import reads. */
function asciiSections(text: string): Array<{ header: Props; records: Props[] }> | null {
  const sections: Array<{ header: Props; records: Props[] }> = [];
  // Python's str.splitlines, over latin1 text.
  for (const line of text.split(/\r\n|[\n\r\v\f\x1c\x1d\x1e\x85]/)) {
    if (!line.includes("=")) continue;
    const props = properties(Buffer.from(line, "latin1"));
    if (!props.size) continue;
    if (props.has("HEADER")) {
      sections.push({ header: props, records: [] });
      continue;
    }
    const last = sections[sections.length - 1];
    if (!last) continue;
    last.records.push(props.has("RECORD") ? props : new Map());
    if (last.records.length > MAX_RECORDS) return null;
  }
  return sections;
}

/**
 * The file each sheet symbol on a sheet names, as HeyPCB's import reads a
 * sheet (altium_sch.py `read_sheet`): a sheet-file-name record (33) owned by
 * a sheet symbol (15), its `%UTF8%TEXT` copy first, the last such record of a
 * symbol kept; "" for a symbol that names none. A file name in a note on the
 * sheet is no such record. Null for a sheet that cannot be read here, or that
 * the import would not read (it refuses that one by name when it comes).
 */
async function sheetRefs(p: string): Promise<string[] | null> {
  const st = await fsp.stat(p).catch(() => null);
  if (!st?.isFile() || st.size > MAX_SHEET_BYTES) return null;
  const data = await fsp.readFile(p).catch(() => null);
  if (!data) return null;
  let records: Array<Props | null>;
  if (data.subarray(0, 8).equals(CFB_MAGIC)) {
    const blob = cfbStream(data, "FileHeader");
    const read = blob ? streamRecords(blob) : null;
    if (!read || pyStrip(read.header?.get("HEADER") ?? "").toLowerCase() !== BINARY_HEADER) return null;
    records = read.records;
  } else {
    const sections = asciiSections(data.toString("latin1"));
    if (!sections?.length || pyStrip(sections[0].header.get("HEADER") ?? "").toLowerCase() !== ASCII_HEADER) return null;
    records = sections[0].records;
  }
  if (records.some((r) => r === null)) return null;
  const symbols = new Map<number, string>();
  records.forEach((r, i) => {
    if (r && leadingInt(r, "RECORD") === SHEET_SYMBOL) symbols.set(i, "");
  });
  for (const r of records) {
    if (!r || leadingInt(r, "RECORD") !== SHEET_FILE_NAME) continue;
    const owner = leadingInt(r, "OWNERINDEX");
    if (symbols.has(owner)) symbols.set(owner, pyStrip(r.has("%UTF8%TEXT") ? r.get("%UTF8%TEXT")! : (r.get("TEXT") ?? "")));
  }
  return [...symbols.values()];
}

// --- sheets ------------------------------------------------------------------------

type Located = { at: string } | { outside: string } | { missing: string };

/**
 * The sheet a project or a sheet symbol names (`text`, as written), found as
 * HeyPCB's import finds it in an upload of `bound` (altium_sch.py
 * `_Project.locate`): ".SchDoc" added to a name without it; the file at that
 * path from `near`, case-blind; else, when that is not there or lies in a
 * folder the import passes by, the one of its name nearest the top of the
 * folders looked in (`inBound`: their sheets — `bound`, when it is the folder
 * named; the project's folder and the named sheets', when a sheet or a folder
 * of sheets was named, never the rest of `bound`). A file the path names that lies
 * outside `bound` is `outside`: no upload of it holds that file, and a copy
 * of its name inside is never taken for it.
 */
async function findSheet(text: string, near: string, bound: string, inBound: () => Promise<string[]>): Promise<Located> {
  const written = pyStrip(text.replace(/\\/g, "/"));
  const rel = isSheet(written) ? written : `${written}.SchDoc`;
  const at = await onDisk(near, rel);
  const there = at && (await isFile(at)) ? at : null;
  if (there && !within(bound, there)) return { outside: there };
  if (there && !skippedBelow(bound, there)) return { at: there };
  const hit = nearest(await inBound(), rel)[0];
  return hit ? { at: hit } : { missing: path.posix.basename(written) || written };
}

/** The sheets in `dirs`, as the import's search finds them, in that order, searched once when first asked for. */
function sheetsIn(dirs: string[]): { files: () => Promise<string[]>; search: () => Search | null } {
  let s: Search | null = null;
  return {
    files: async () => {
      if (!s) {
        const all: Search = { files: [], cut: false, unread: [] };
        for (const d of dirs) {
          const one = await search(d, isSheet, SHEET_DEPTH, IMPORT_SKIPS);
          all.files.push(...one.files.filter((f) => !all.files.includes(f)));
          all.cut ||= one.cut;
          all.unread.push(...one.unread);
        }
        s = all;
      }
      return s.files;
    },
    search: () => s,
  };
}

/**
 * The `.SchDoc` sheets an Altium project lists, as an upload of `bound` (the
 * project's folder, or a folder above or around it) carries them
 * (`findSheet`): `found`, deduplicated; `each`, the file for each sheet
 * listed, in order (null for one missing or outside); `missing` (names) and
 * `outside` (files).
 */
export async function projectSheets(
  prj: string,
  bound = path.dirname(prj),
  inBound = sheetsIn([bound])
): Promise<{ found: string[]; each: Array<string | null>; missing: string[]; outside: string[] }> {
  const out = { found: [] as string[], each: [] as Array<string | null>, missing: [] as string[], outside: [] as string[] };
  for (const rel of (await projectDocuments(prj)).filter(isSheet)) {
    const w = await findSheet(rel, path.dirname(prj), bound, inBound.files);
    out.each.push("at" in w ? w.at : null);
    if ("outside" in w) {
      if (!out.outside.includes(w.outside)) out.outside.push(w.outside);
    } else if ("missing" in w) out.missing.push(w.missing);
    else if (!out.found.includes(w.at)) out.found.push(w.at);
  }
  return out;
}

/** The `.SchDoc` sheets an Altium project lists that are where it says, wherever that is. */
async function listedWhereItSays(prj: string): Promise<string[]> {
  const out: string[] = [];
  for (const rel of (await projectDocuments(prj)).filter(isSheet)) {
    const at = await onDisk(path.dirname(prj), rel);
    if (at && (await isFile(at))) out.push(at);
  }
  return out;
}

function tooManySheets(where: string): RefusalError {
  return new RefusalError(
    refusal(
      "altium_schematic_unsupported",
      `The design in ${tilde(where)} has more than ${MAX_SHEETS} sheets, counting the sheets its sheet symbols name: more than HeyPCB's import reads as one design, so nothing was sent.`,
      "Tell the user HeyPCB imports an Altium design of at most 200 sheets. If the folder holds several designs, call upload_project with one design's .PrjPcb, or its own folder.",
      { maxSheets: MAX_SHEETS }
    )
  );
}

/**
 * The sheets that the sheet symbols of `from` name, and theirs in turn, that
 * `from` does not hold, each found as the import finds it in an upload of
 * `bound` (`findSheet`). Each sheet is read, one at a time, only to find
 * them. `missing`: names of the ones found nowhere ("(a sheet symbol in X)"
 * for one that names none); `outside`: files outside `bound`.
 */
async function childSheets(from: string[], bound: string, inBound: () => Promise<string[]>): Promise<{ found: string[]; missing: string[]; outside: string[] }> {
  const have = new Set(from);
  const out = { found: [] as string[], missing: [] as string[], outside: [] as string[] };
  const queue = [...from];
  while (queue.length) {
    const parent = queue.shift()!;
    for (const ref of (await sheetRefs(parent)) ?? []) {
      if (!ref) {
        out.missing.push(`(a sheet symbol in ${path.basename(parent)})`);
        continue;
      }
      const w = await findSheet(ref, path.dirname(parent), bound, inBound);
      if ("outside" in w) {
        if (!out.outside.includes(w.outside)) out.outside.push(w.outside);
      } else if ("missing" in w) out.missing.push(w.missing);
      else if (!have.has(w.at)) {
        if (have.size >= MAX_SHEETS) throw tooManySheets(bound);
        have.add(w.at);
        out.found.push(w.at);
        queue.push(w.at);
      }
    }
  }
  return out;
}

/**
 * Refuses the sheets a design's sheet symbols name that an upload of `bound`
 * would not hold: one found nowhere (`import_incomplete_schematic`, as the
 * import refuses it) or one outside the folder (`unsafe_path`). `whose`: the
 * sheets that name them, for the sentence; `lookedIn`: where they were looked
 * for by name.
 */
function refuseChildren(kids: { missing: string[]; outside: string[] }, bound: string, whose: string, inBound: Search | null, lookedIn = tilde(bound)): void {
  const missing = [...new Set(kids.missing)];
  if (missing.length) {
    const one = missing.length === 1;
    throw new RefusalError(
      refusal(
        "import_incomplete_schematic",
        `${one ? `A sheet symbol in ${whose} names a sheet` : `Sheet symbols in ${whose} name ${missing.length} sheets`} found neither where ${one ? "it says" : "they say"} nor by name in ${lookedIn}${partly(inBound)}: ${missing.slice(0, 12).join(", ")}. HeyPCB imports an Altium design only whole, so nothing was sent.`,
        `Ask the user where ${one ? "that sheet is" : "those sheets are"}, and copy ${one ? "it" : "them"} into ${tilde(bound)}; then call upload_project again. A sheet symbol that names no file needs its file name set in Altium.`,
        { missing: missing.slice(0, 50) }
      )
    );
  }
  if (kids.outside.length) {
    const first = kids.outside[0];
    throw new RefusalError(
      refusal(
        "unsafe_path",
        `${tilde(first)}, a sheet a sheet symbol in ${whose} names, is outside ${tilde(bound)}, and an upload holds only that folder, so nothing was sent.`,
        `Ask the user to move the sheet into ${tilde(bound)}, or to keep this design's sheets in a folder of their own (a folder with no .PrjPcb sends every sheet in it as one design); then call upload_project again.`,
        { path: path.basename(first), outside: kids.outside.slice(0, 10).map((p) => tilde(p)) }
      )
    );
  }
}

/** A path below `root` as an upload's zip carries it: `/`-separated, its accents composed. */
function zipped(root: string, p: string): string {
  return path.relative(root, p).split(path.sep).join("/").normalize("NFC");
}

/**
 * Where HeyPCB's import finds a sheet a project names, in an upload holding
 * `upload` (paths from its top, as the zip carries them, in the import's
 * order): altium_sch.py `_Project.locate` — the path from the project's
 * folder (`near`), then that path case-blind, then the file of its name
 * nearest the top. Null for none.
 */
function importFinds(text: string, near: string, upload: string[]): string | null {
  let rel = pyStrip(text.replace(/\\/g, "/"));
  if (!rel) return null;
  if (!isSheet(rel)) rel += ".SchDoc";
  const cand = path.posix.isAbsolute(rel) ? null : path.posix.normalize(path.posix.join(near, rel));
  if (cand && cand !== ".." && !cand.startsWith("../")) {
    const hit = upload.find((u) => u === cand) ?? upload.find((u) => u.toLowerCase() === cand.toLowerCase());
    if (hit) return hit;
  }
  const name = path.posix.basename(rel).toLowerCase();
  return upload.filter((u) => path.posix.basename(u).toLowerCase() === name).sort((a, b) => a.split("/").length - b.split("/").length)[0] ?? null;
}

/** The import's order of an upload's files: Python's path order, part by part. */
function byParts(a: string, b: string): number {
  const x = a.split("/");
  const y = b.split("/");
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return x.length - y.length;
}

/** Up to three things, joined for a sentence: "A", "A and B", "A, B and C", "A, B, C and 2 more". */
function sentence(items: string[]): string {
  const shown = items.slice(0, 3);
  if (items.length > 3) return `${shown.join(", ")} and ${items.length - 3} more`;
  return shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}` : (shown[0] ?? "");
}

/** Up to three files' names, joined for a sentence. */
function namesOf(files: string[]): string {
  return sentence(files.map((f) => path.basename(f)));
}

// --- projects ----------------------------------------------------------------------

/** A sheet, or a folder of sheets, named outright that took its project's sheets with it. */
type Named = { sheet: string } | { folder: string };

/** The move that brings a project's sheets in when its board here cannot be imported. */
const BOARD_OUT_MOVE = "ask the user to move it out of the project's folder, then call upload_project again with the project's folder: its sheets then come in, over a new blank board.";

/** Said of a board over the server's 50 MB that belongs to a project with sheets: how to bring them in without it. */
const SHEETS_WITHOUT_BOARD = "To bring in the project's schematic without its layout, call upload_project with one of its sheets (.SchDoc): its sheets then come in, over a new blank board.";

/** What a board's import of a project that also lists sheets says: a board's conversion reads no sheet. */
function blankBoardNote(prj: string, sheets: number): string {
  const n = sheets === 1 ? "a schematic sheet" : `${sheets} schematic sheets`;
  return `${path.basename(prj)} also lists ${n}, which a board's import does not read. If get_board shows no parts, the board was still blank (a new project's empty .PcbDoc): ${BOARD_OUT_MOVE}`;
}

/**
 * What an Altium project brings in: its board when that is here
 * (`listedBoards`), else its sheets as an upload of `bound` holds them; null
 * when it lists neither. A sheet or a folder of sheets named outright
 * (`named`) of a project whose board is here is refused: such a project
 * imports from its board, and sending that instead of what was named would
 * surprise. A board over the server's 50 MB, which no call imports, does not
 * stop a sheet named outright: the sheets go without it. Throws RefusalError.
 */
async function projectDesign(prj: string, bound: string, named: Named | null): Promise<ForeignDesign | null> {
  const name = path.basename(prj);
  const boards = await listedBoards(prj);
  const listedSheets = (await projectDocuments(prj)).filter(isSheet).length;
  const importable: string[] = [];
  const tooLarge: Array<{ board: string; bytes: number }> = [];
  for (const board of boards.found) {
    let bytes: number;
    try {
      bytes = (await fsp.stat(board)).size;
    } catch (err) {
      throw new RefusalError(
        refusal(
          "project_file_unreadable",
          `HeyPCB could not read ${tilde(board)} (${errWhy(err)}), the board ${name} lists, so nothing was sent.`,
          "Check that the file is readable and not open in another program that locks it, then call upload_project again."
        )
      );
    }
    if (bytes > MAX_PROJECT_BYTES) tooLarge.push({ board, bytes });
    else importable.push(board);
  }
  if (named && importable.length) {
    const board = importable[0];
    const what = "sheet" in named ? `${tilde(named.sheet)} is a sheet of ${name}` : `${tilde(named.folder)} holds sheets of ${name}`;
    throw new RefusalError(
      refusal(
        "altium_schematic_only",
        `${what}, whose board (${tilde(board)}) is on this computer, and HeyPCB imports such a project from its board: its sheets are read only when it has none here.`,
        `Call upload_project again with the board, ${tilde(board)}, or the project's .PrjPcb: the board's parts, nets, tracks and vias come in. If that board is still blank (a new project's empty .PcbDoc), or HeyPCB's import refuses it, ${BOARD_OUT_MOVE}`
      )
    );
  }
  if (!named && boards.found.length) {
    if (boards.found.length > 1) throw several(boards.found, path.dirname(prj), "boards this Altium project lists");
    if (tooLarge.length) {
      const { board, bytes } = tooLarge[0];
      throw new RefusalError(
        refusal(
          "project_too_large",
          `${tilde(board)}, the board ${name} lists, is ${(bytes / 1e6).toFixed(1)} MB; HeyPCB takes at most 50 MB.`,
          `Check with the user that this is the board itself and not an export (Altium can embed 3D models in a board): a board file over 50 MB cannot be imported.${listedSheets ? ` ${SHEETS_WITHOUT_BOARD}` : ""}`,
          { bytes }
        )
      );
    }
    return { board: await asBoard(boards.found[0]), ...(listedSheets ? { notes: [blankBoardNote(prj, listedSheets)] } : {}) };
  }
  const sheets = await sheetsOfProject(prj, bound, named, boards.notHere, tooLarge);
  return sheets ? { sheets } : null;
}

/**
 * An Altium project's sheets, with no board of it here to import, as an
 * upload of `bound` holds them: the `.PrjPcb`, every sheet it lists, and the
 * sheets their sheet symbols name that it does not list (`childSheets`),
 * which the import reads with them. Null when it lists no sheet. Throws
 * RefusalError when a sheet it lists or a sheet symbol names is not here or
 * lies outside `bound` (the import reads a design only whole, and refuses a
 * missing sheet under the same code), when the design has more sheets than
 * the import reads, or when the import would not read the project file as
 * it is.
 */
async function sheetsOfProject(
  prj: string,
  bound: string,
  named: Named | null,
  boardsNotHere: string[],
  tooLarge: Array<{ board: string; bytes: number }>
): Promise<AltiumSheets | null> {
  const name = path.basename(prj);
  // A sheet not where the project says is looked for by its name where the import of this upload would look: in `bound`, the folder
  // named, when the project or its folder was named (the dashboard's zip of that folder holds all of it). For a sheet or a folder of
  // sheets named outright, `bound` is the folder that holds them and their project, which this chose and which may hold other designs
  // and their sheets of that name: there, only the project's folder and the named sheets' folder.
  const own = path.dirname(prj);
  const namedDir = named ? ("sheet" in named ? path.dirname(named.sheet) : named.folder) : null;
  const looks = !namedDir ? [bound] : namedDir !== own && !within(own, namedDir) ? [own, namedDir] : [own];
  const lookedIn = looks.map((d) => tilde(d)).join(" or ");
  const inBound = sheetsIn(looks);
  const listed = await projectSheets(prj, bound, inBound);
  if (!listed.each.length) return null;
  if (listed.found.length > MAX_SHEETS) throw tooManySheets(bound);
  const kids = await childSheets(listed.found, bound, inBound.files);
  if (listed.missing.length) {
    const names = [...new Set(listed.missing)];
    const one = names.length === 1;
    const alsoKids = [...new Set(kids.missing)];
    throw new RefusalError(
      refusal(
        "import_incomplete_schematic",
        `${name} lists ${one ? "a schematic sheet" : `${names.length} schematic sheets`} found neither where it says nor by name in ${lookedIn}${partly(inBound.search())}: ${names.slice(0, 12).join(", ")}.${alsoKids.length ? ` Sheet symbols in its sheets name more not found: ${alsoKids.slice(0, 12).join(", ")}.` : ""} HeyPCB imports an Altium design only whole, so nothing was sent.`,
        `Ask the user where ${one ? "that sheet is" : "those sheets are"}, and copy ${one ? "it" : "them"} into ${tilde(path.dirname(prj))}, beside ${name}; then call upload_project again.`,
        { missing: [...names, ...alsoKids].slice(0, 50) }
      )
    );
  }
  if (listed.outside.length) {
    const first = listed.outside[0];
    throw new RefusalError(
      refusal(
        "unsafe_path",
        `${tilde(first)}, a sheet ${name} lists, is outside ${tilde(bound)}, and an upload holds only that folder, so nothing was sent.`,
        `Call upload_project with a folder that holds both ${name} and that sheet, or ask the user to move the sheet into ${tilde(path.dirname(prj))}; then call upload_project again.`,
        { path: path.basename(first), outside: listed.outside.slice(0, 10).map((p) => tilde(p)) }
      )
    );
  }
  refuseChildren(kids, bound, `${name}'s sheets`, inBound.search(), lookedIn);
  const sheets = [...listed.found, ...kids.found];
  let root = path.dirname(prj);
  for (const s of sheets) while (!within(root, s) && path.dirname(root) !== root) root = path.dirname(root);
  // HeyPCB's import reads a project file as ANSI text (latin1), and finds each sheet it lists among the sheets sent (`importFinds`). A
  // project saved as UTF-8 that names a sheet outside ASCII, or saved as UTF-16 (whose lines it does not read at all, its net settings
  // among them), is refused here when the import would not find the sheet this sends for it: before an upload it would refuse or misread.
  const bytes = await projectBytes(prj);
  const upload = sheets.map((s) => zipped(root, s)).sort(byParts);
  const near = zipped(root, path.dirname(prj));
  const ours = documentLines(bytes).filter((d) => isSheet(d.doc));
  const unread = ours.filter((d, i) => {
    const file = listed.each[i];
    if (!file) return false;
    const listedThere = d.imported !== null && isSheet(d.imported);
    return !listedThere || importFinds(d.imported!, near, upload) !== zipped(root, file);
  });
  if (unread.length) {
    const names = unread.map((d) => path.posix.basename(d.doc));
    const these = names.length === 1 ? "this sheet" : "these sheets";
    const encoding = isUtf16(bytes) ? "UTF-16" : projectText(bytes) !== bytes.toString("latin1") ? "UTF-8" : null;
    throw new RefusalError(
      refusal(
        "project_file_unreadable",
        encoding
          ? `${tilde(prj)} is saved as ${encoding} text, and HeyPCB's import reads an Altium project file as ANSI text, so it would not find ${these}: ${names.slice(0, 6).join(", ")}. Nothing was sent.`
          : `HeyPCB's import would not find ${these} where ${name} lists ${names.length === 1 ? "it" : "them"}, among the sheets sent: ${names.slice(0, 6).join(", ")}. Nothing was sent.`,
        encoding
          ? "Tell the user: HeyPCB imports these sheets once their names in the project are plain ASCII (renamed in Altium) or the project file is saved as ANSI text. If the project has a board (.PcbDoc), upload_project with it imports the board."
          : "Ask the user to open the project in Altium and save it, so it lists each sheet where it is now; then call upload_project again.",
        { sheets: names.slice(0, 50) }
      )
    );
  }
  const notes: string[] = [];
  const n = listed.found.length;
  const together = "because Altium connects a project's sheets as one design";
  if (named && "sheet" in named) {
    notes.push(
      n > 1
        ? `${path.basename(named.sheet)} is one of the ${n} sheets ${name} lists: they went together, with the project file, ${together}.`
        : `${path.basename(named.sheet)} is the one sheet ${name} lists: it went with the project file, whose settings name its nets.`
    );
  } else if (named) {
    const where = within(path.dirname(prj), named.folder) ? "above" : "beside";
    notes.push(`${path.basename(named.folder)} holds sheets of ${name}, in a folder ${where} it: the ${n === 1 ? "sheet" : `${n} sheets`} the project lists went together, with the project file, ${together}.`);
    // The folder's other sheets, which the project neither lists nor reaches through a sheet symbol, are named: the folder did not go whole.
    const sent = new Set<string>();
    for (const s of sheets) sent.add((await fileId(s)) ?? s);
    const left: string[] = [];
    for (const s of (await search(named.folder, isSheet, SHEET_DEPTH, IMPORT_SKIPS)).files) if (!sent.has((await fileId(s)) ?? s)) left.push(s);
    if (left.length) {
      const one = left.length === 1;
      notes.push(
        `${namesOf(left)}, in ${path.basename(named.folder)}, did not go: ${name} does not list ${one ? "it" : "them"}, and no sheet symbol in its sheets names ${one ? "it" : "them"}. If ${one ? "it is a design of its own, upload_project with it alone" : "they are another design, upload_project with their own .PrjPcb, or with them in a folder of their own"}.`
      );
    }
  }
  if (kids.found.length) {
    const one = kids.found.length === 1;
    notes.push(
      `${namesOf(kids.found)} went too, though ${name} does not list ${one ? "it" : "them"}: ${one ? "a sheet symbol in its sheets names it" : "sheet symbols in its sheets name them"}, and the import reads a sheet's child sheets.`
    );
  }
  const fromProject = (p: string) => path.relative(path.dirname(prj), p).split(path.sep).join("/");
  if (tooLarge.length) {
    notes.push(`${name}'s board, ${fromProject(tooLarge[0].board)}, is ${(tooLarge[0].bytes / 1e6).toFixed(1)} MB, more than the 50 MB HeyPCB takes, so the project's sheets came in without it, over a new blank board.`);
  }
  if (boardsNotHere.length) {
    notes.push(`${name} lists a board found neither where it says nor by name in its folder (${boardsNotHere.slice(0, 3).join(", ")}), so its schematic came in without it, over a new blank board.`);
  }
  // Boards where a sheet was looked for by name (`looks`): never elsewhere in a `bound` this chose, which may hold other designs.
  const others: string[] = [];
  for (const d of looks) {
    for (const b of (await search(d, isBoard, BOARD_DEPTH)).files) if (!others.includes(b) && !tooLarge.some((t) => t.board === b)) others.push(b);
  }
  if (others.length) {
    const where =
      looks.length > 1 ? "The project's folder and the sheets' also hold" : looks[0] === own ? "The project's folder also holds" : `${path.basename(looks[0])} also holds`;
    const fromBound = (p: string) => path.relative(bound, p).split(path.sep).join("/");
    notes.push(`${where} ${others.slice(0, 3).map(fromBound).join(", ")}, which ${name} does not list. If that is this design's board, upload_project with it brings its layout too.`);
  }
  return { root, project: prj, sheets, notes };
}

/**
 * The `.PrjPcb` files where a project that lists a sheet named outright, or a
 * folder of its sheets, may be, one or two folders above it (`dir`): those in
 * `dir`, and with `beside`, those in the folders `dir` holds too (a project's
 * sheets are often kept in a folder beside the project's own), unless `dir`
 * is the home folder, one above it or a disk's top. A folder that could not
 * be read goes in `unread`; a search cut short (`what` it was for) is said in
 * `notes`.
 */
async function projectsAt(dir: string, beside: boolean, unread: Unread[], notes: string[], what: string): Promise<string[]> {
  const s = await search(dir, isProject, beside && !tooWide(dir) ? 1 : 0);
  for (const u of s.unread) unread.push({ path: u.dir, why: u.why, folder: true });
  if (s.cut) notes.push(`${tilde(dir)} holds more folders than HeyPCB searches (${SEARCH_FOLDERS_WORDS}), so a project in one of them that lists ${what} was not looked for.`);
  return s.files;
}

/**
 * The project that lists a `.SchDoc` named outright, and the folder an upload
 * of it holds (`bound`): a `.PrjPcb` beside it, else in the nearer of the two
 * folders above, or in a folder beside its own, listing this very file where
 * it is. One beside it may also have lost track of where the sheet is (the
 * import then finds it by its name); a name alone is no claim on a sheet in
 * another folder. Null for none; several are refused. A project file above
 * the sheet's folder that cannot be read is said in `notes`, never refused.
 */
async function projectListing(sheet: string, notes: string[]): Promise<{ prj: string; bound: string } | null> {
  const id = await fileId(sheet);
  if (!id) return null;
  const unread: Unread[] = [];
  try {
    let dir = path.dirname(sheet);
    for (let up = 0; up <= PROJECT_LEVELS_UP; up++) {
      const mine: string[] = [];
      for (const prj of up === 0 ? await filesIn(dir, isProject, 0) : await projectsAt(dir, up === 1, unread, notes, "this sheet")) {
        let sheets: string[];
        try {
          sheets = up === 0 ? (await projectSheets(prj)).found : await listedWhereItSays(prj);
        } catch (err) {
          if (up === 0) throw err;
          unread.push(unreadProjectFile(err, prj));
          continue;
        }
        for (const s of sheets) {
          if ((await fileId(s)) === id) {
            mine.push(prj);
            break;
          }
        }
      }
      if (mine.length > 1) throw several(mine, dir, "Altium projects (.PrjPcb) that list this sheet", "project", WHICH_PROJECT_FIX);
      if (mine.length === 1) return { prj: mine[0], bound: dir };
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return null;
  } finally {
    notes.push(...unreadNotes(unread, "this sheet"));
  }
}

/**
 * The project in one of the two folders above `dir`, or in a folder beside
 * it, that lists, where it says, a sheet inside `dir` (a project whose sheets
 * are kept in a folder of their own), and the folder an upload of it holds.
 * Null for none; several are refused; one that cannot be read is said in
 * `notes`.
 */
async function projectAbove(dir: string, notes: string[]): Promise<{ prj: string; bound: string } | null> {
  const unread: Unread[] = [];
  try {
    let at = dir;
    for (let up = 1; up <= PROJECT_LEVELS_UP; up++) {
      const parent = path.dirname(at);
      if (parent === at) break;
      at = parent;
      const mine: string[] = [];
      for (const prj of await projectsAt(at, up === 1, unread, notes, "these sheets")) {
        if (within(dir, prj)) continue; // one inside the folder named was read already
        try {
          if ((await listedWhereItSays(prj)).some((s) => within(dir, s))) mine.push(prj);
        } catch (err) {
          unread.push(unreadProjectFile(err, prj));
        }
      }
      if (mine.length > 1) throw several(mine, at, "Altium projects (.PrjPcb) that list sheets in this folder", "project", WHICH_PROJECT_FIX);
      if (mine.length === 1) return { prj: mine[0], bound: at };
    }
    return null;
  } finally {
    notes.push(...unreadNotes(unread, "these sheets"));
  }
}

/**
 * A `.SchDoc` no project lists: sent as it is, or, when its sheet symbols
 * name sheets in its folder (`childSheets`), zipped with them and no project
 * file, as the import reads a sheet with its child sheets. The result names
 * the boards beside it that may be its design's. Throws RefusalError for a
 * sheet over the server's 50 MB, and for a sheet its sheet symbols name that
 * is not in its folder (`refuseChildren`).
 */
async function loneSheet(abs: string, notes: string[]): Promise<AltiumSheets> {
  const st = await fsp.stat(abs);
  if (st.size > MAX_PROJECT_BYTES) {
    throw new RefusalError(
      refusal("project_too_large", `${tilde(abs)} is ${(st.size / 1e6).toFixed(1)} MB; HeyPCB takes at most 50 MB.`, "Check with the user that this is the schematic itself and not an export or an archive of the project.", {
        bytes: st.size,
      })
    );
  }
  const dir = path.dirname(abs);
  const beside = await filesIn(dir, isBoard, 0);
  if (beside.length) notes.push(`The sheet's folder also holds ${namesOf(beside)}. If that is this design's board, upload_project with it brings its layout too.`);
  const inDir = sheetsIn([dir]);
  const kids = await childSheets([abs], dir, inDir.files);
  refuseChildren(kids, dir, path.basename(abs), inDir.search());
  if (!kids.found.length) return { root: null, project: null, sheets: [abs], notes };
  notes.unshift(`${path.basename(abs)}'s sheet symbols name ${namesOf(kids.found)}: ${kids.found.length === 1 ? "it" : "they"} went with it, zipped, as the import reads a sheet with its child sheets.`);
  return { root: dir, project: null, sheets: [abs, ...kids.found], notes, name: path.basename(abs).replace(/\.schdoc$/i, "") };
}

function withNotes(design: ForeignDesign, notes: string[]): ForeignDesign {
  if (!notes.length) return design;
  if ("board" in design) return { ...design, notes: [...(design.notes ?? []), ...notes] };
  return { sheets: { ...design.sheets, notes: [...design.sheets.notes, ...notes] } };
}

/**
 * What a FILE path names for the import when it is no KiCad file: a board,
 * or Altium sheets. Null for anything else. Throws RefusalError for an
 * Altium project that lists neither a board nor a sheet here, and for the
 * refusals above.
 */
export async function designAtFile(abs: string): Promise<ForeignDesign | null> {
  if (ALTIUM_PROJECT.test(abs)) {
    const prj = await canonicalFile(abs);
    const design = await projectDesign(prj, path.dirname(prj), null);
    if (design) return design;
    throw new RefusalError(
      refusal(
        "no_board",
        `${tilde(abs)} lists no schematic sheet (.SchDoc), and no board (.PcbDoc) found where it says or by name in its folder.`,
        "Pass the folder that holds the project's .PcbDoc or .SchDoc sheets, or one of those files itself."
      )
    );
  }
  if (ALTIUM_SCHEMATIC.test(abs)) {
    const sheet = await canonicalFile(abs);
    const notes: string[] = [];
    const listing = await projectListing(sheet, notes);
    const design = listing ? await projectDesign(listing.prj, listing.bound, { sheet }) : null;
    return design ? withNotes(design, notes) : { sheets: await loneSheet(sheet, notes) };
  }
  return boardFormat(abs) ? { board: await asBoard(abs) } : null;
}

/**
 * What a FOLDER with no KiCad project holds for the import: its one board
 * (with what the project with sheets there says of it), else the Altium
 * project there (its board, or its sheets), else the sheets of a project
 * above or beside it that lists them, else every sheet in it; null for none.
 * Throws RefusalError for several projects (one import is one design), for a
 * folder a search could not read whole, and for the refusals above.
 */
export async function designInFolder(input: string): Promise<ForeignDesign | null> {
  const dir = await canonical(input);
  let board: BoardFile | null;
  try {
    board = await boardInFolder(input);
  } catch (err) {
    // A board too large to import, of the one project with sheets here: the refusal says how to bring the sheets in without it.
    if (err instanceof RefusalError && err.refusal.code === "project_too_large" && (await projectsWithSheets(dir, BOARD_DEPTH, SKIP_DIRS).catch(() => [])).length === 1) {
      throw new RefusalError({ ...err.refusal, fix: `${err.refusal.fix} ${SHEETS_WITHOUT_BOARD}` });
    }
    throw err;
  }
  if (board) return boardWithProject(board, dir);
  const projects = await projectsWithSheets(dir, SHEET_DEPTH, IMPORT_SKIPS);
  if (projects.length > 1) throw several(projects, dir, "Altium projects (.PrjPcb) with schematic sheets", "project", WHICH_PROJECT_FIX);
  if (projects.length === 1) return projectDesign(projects[0], dir, null);
  const loose = await filesIn(dir, isSheet, SHEET_DEPTH, IMPORT_SKIPS);
  if (!loose.length) return null;
  const notes: string[] = [];
  const above = await projectAbove(dir, notes);
  if (above) {
    const design = await projectDesign(above.prj, above.bound, { folder: dir });
    if (design) return withNotes(design, notes);
  }
  if (loose.length > MAX_SHEETS) throw tooManySheets(dir);
  // Every sheet the loose sheets' sheet symbols name is among them, or found as the import finds it: one not here stops the upload.
  const kids = await childSheets(loose, dir, async () => loose);
  refuseChildren(kids, dir, "these sheets", null);
  const sheets = [...loose, ...kids.found];
  if (sheets.length > 1) {
    notes.unshift(
      `No Altium project (.PrjPcb) lists these sheets, so all ${sheets.length} went as one design: each sheet that no other sheet's sheet symbol names is read as a top sheet of it, and a copy no sheet symbol names ("Copy of X", "X_backup") is left out. If they are separate designs, upload_project each .SchDoc on its own.`
    );
  }
  return { sheets: { root: dir, project: null, sheets, notes } };
}

/**
 * The board a folder holds, with what the Altium project with sheets there
 * says of it: the one that lists it (where it says, or by its name) gets the
 * blank-board note; when the one project with sheets lists another board, or
 * none, that project decides instead, as from its `.PrjPcb` (its sheets go,
 * this board named in a note).
 */
async function boardWithProject(board: BoardFile, dir: string): Promise<ForeignDesign> {
  const projects = await projectsWithSheets(dir, BOARD_DEPTH, SKIP_DIRS);
  if (!projects.length) return { board };
  const id = await fileId(board.path);
  const owners: Array<{ prj: string; sheets: number }> = [];
  for (const prj of projects) {
    const docs = await projectDocuments(prj);
    for (const d of docs.filter(isBoard)) {
      const at = await onDisk(path.dirname(prj), d);
      const mine = at && (await isFile(at)) ? (await fileId(at)) === id : fold(path.posix.basename(d)) === fold(board.fileName);
      if (mine) {
        owners.push({ prj, sheets: docs.filter(isSheet).length });
        break;
      }
    }
  }
  if (owners.length === 1) return { board, notes: [blankBoardNote(owners[0].prj, owners[0].sheets)] };
  if (!owners.length && projects.length === 1) {
    const design = await projectDesign(projects[0], dir, null);
    if (design) return design;
  }
  return { board };
}

/** The Altium projects in a folder (to `depth` folders deep, past `skip`'s folders) that list schematic sheets. */
async function projectsWithSheets(dir: string, depth: number, skip: RegExp): Promise<string[]> {
  const out: string[] = [];
  for (const prj of await filesIn(dir, isProject, depth, skip)) {
    if ((await projectDocuments(prj)).some(isSheet)) out.push(prj);
  }
  return out;
}

// --- the public package's reader (0.1.9): locateUpload, collectBoard ---------------------

/*
 * Boards from other design tools, which `upload_project` sends as they are:
 * HeyPCB's import converts each into a KiCad project on its server, as the
 * dashboard's import does. Nothing is converted here.
 *
 * - One board file goes up alone, byte for byte: an Altium board
 *   (`.PcbDoc`), an Eagle or KiCad 3 board (`.brd`), EasyEDA's PCB file
 *   (`.json`) or an EasyEDA Pro project (`.epro`, `.epro2`).
 * - An Altium project (its `.PrjPcb`, or the folder it is in) goes up
 *   zipped: the `.PrjPcb` and the boards (`.PcbDoc`) and sheets (`.SchDoc`)
 *   it lists, resolved against its folder. The import converts the board
 *   the project lists. It reads no Altium sheet (KiCad converts none), but
 *   counts them, to refuse a board with no parts whose design is still on
 *   its sheets rather than land it empty.
 *
 * A folder is searched for a KiCad project first, exactly as before
 * (kicad-files.ts `locateProject`); only a folder with none is searched for
 * these: the folder itself, then three levels down, past the folders Altium
 * fills with history, previews, logs and outputs. In a folder, EasyEDA's PCB
 * file counts only under the name EasyEDA exports it as (`PCB_*.json`), so
 * a settings file is never taken for a board.
 *
 * The KiCad rules hold here too, on the same walker: nothing outside the
 * folder (`unsafe_path`), at most 50 MB (`project_too_large`), and never a
 * backup or what `.heypcbignore` names.
 */
/** What a path names: a KiCad project, or another tool's board file or Altium project (`file`). */
export type UploadTarget =
  | { format: "kicad"; root: string; stem: string }
  | { format: "kicad_zip"; root: string; stem: string; file: string }
  | { format: BoardFormat; root: string; stem: string; file: string };
export type BoardCollection = Collection & { zip: boolean };

const BOARD_FILES: Array<[RegExp, BoardFormat]> = [
  [/\.pcbdoc$/, "altium"],
  [/\.brd$/, "eagle"],
  [/\.(?:json|epro2?)$/, "easyeda"],
];
/** What Altium keeps beside a project: its document history, previews, logs and outputs. */
const ALTIUM_DIRS = /^(history|__previews|project logs for .*|project outputs for .*)$/i;
/** Where a `.PrjPcb` lists its documents, relative to itself and with `\` separators. */
const LISTED_DOCUMENT = /^\s*DocumentPath\s*=\s*(.+?)\s*$/gim;
const ALTIUM_DOCS: Record<string, string> = { ".pcbdoc": "board", ".schdoc": "schematic" };

const PATH_FIX =
  "Pass the project's folder, a KiCad project .zip, or its file: a KiCad .kicad_pro / .kicad_pcb / .kicad_sch, an Altium .PrjPcb, .PcbDoc or .SchDoc, an Eagle .brd, or an EasyEDA .json / .epro.";

const formatOf = (lower: string): BoardFormat | null => BOARD_FILES.find(([re]) => re.test(lower))?.[1] ?? null;
// A hidden file is no design file in a folder: among them macOS's `._` twin of each file on a FAT or network volume.
const isFolderBoard: NameTest = (lower) => !lower.startsWith(".") && formatOf(lower) !== null && (!lower.endsWith(".json") || lower.startsWith("pcb_"));
const isFolderProject: NameTest = (lower) => !lower.startsWith(".") && isProject(lower);

function fileTarget(abs: string): UploadTarget {
  const name = path.basename(abs);
  const lower = name.toLowerCase();
  const stem = name.replace(/\.[^.]+$/, "");
  if (lower.endsWith(".zip")) {
    return { format: "kicad_zip", root: path.dirname(abs), stem, file: abs };
  }
  if (isProject(lower)) return { format: "altium", root: path.dirname(abs), stem, file: abs };
  const format = formatOf(lower);
  if (format) return { format, root: path.dirname(abs), stem, file: abs };
  if (lower.endsWith(".schdoc")) {
    throw new RefusalError(
      refusal(
        "unsupported_file_type",
        `${tilde(abs)} is an Altium schematic, and HeyPCB converts only Altium boards (.PcbDoc).`,
        "Pass the board's .PcbDoc, or the Altium project's folder or .PrjPcb. For a schematic with no board yet: open the project in KiCad 10 (File > Import Non-KiCad Project), save it, and upload that folder."
      )
    );
  }
  throw new RefusalError(refusal("unsupported_file_type", `${tilde(abs)} is not a project or board file HeyPCB imports.`, PATH_FIX));
}

/** What `input` names for an upload: the KiCad project `locateProject` finds, else another tool's board. */
export async function locateUpload(input: string, home: string = os.homedir()): Promise<UploadTarget> {
  if (typeof input !== "string" || !input.trim()) throw new RefusalError(refusal("bad_path", "`path` is empty.", PATH_FIX));
  try {
    return { format: "kicad", ...(await locateProject(input, home)) };
  } catch (err) {
    if (!(err instanceof RefusalError) || (err.refusal.code !== "not_kicad" && err.refusal.code !== "no_project")) throw err;
  }
  const abs = path.resolve(expandHome(input.trim(), home));
  const st = await fsp.stat(abs).catch(() => null);
  if (st?.isFile()) return fileTarget(abs);
  if (!st?.isDirectory()) throw new RefusalError(refusal("unsupported_file_type", `${tilde(abs)} is neither a folder nor a project or board file.`, PATH_FIX));
  for (const depth of [0, 3]) {
    const projects = await findFiles(abs, isFolderProject, depth, ALTIUM_DIRS);
    if (projects.length === 1) return fileTarget(projects[0]);
    if (projects.length > 1) throw severalFound(projects, abs, ".PrjPcb", "Call the tool again with `path` set to the .PrjPcb (or .PcbDoc) of the project you mean.");
    const boards = await findFiles(abs, isFolderBoard, depth, ALTIUM_DIRS);
    if (boards.length === 1) return fileTarget(boards[0]);
    if (boards.length > 1) throw severalFound(boards, abs, "board", "Call the tool again with `path` set to the board file you mean.");
  }
  throw new RefusalError(
    refusal(
      "no_project",
      `HeyPCB found no project or board to upload in ${tilde(abs)}.`,
      "Pass the folder that holds the project's .kicad_pro or .PrjPcb, or the board file itself: .kicad_pcb, .PcbDoc, .brd, or EasyEDA's .json / .epro."
    )
  );
}

/**
 * The boards and sheets a `.PrjPcb` lists, each where `collectBoard` looks
 * for it: found as Windows, where Altium wrote the path, finds it (case-blind,
 * the disk's own spelling, `onDisk`), else the path as written. A network or
 * device path (`//server/share`) is never looked at (on Windows, looking
 * signs in to that computer): its `at` is null.
 */
async function listedDocuments(prjpcb: string, data: Buffer): Promise<Array<{ name: string; kind: string; at: string | null }>> {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    text = data.toString("latin1"); // what older Altium writes
  }
  const base = path.dirname(prjpcb);
  const out: Array<{ name: string; kind: string; at: string | null }> = [];
  for (const m of text.matchAll(LISTED_DOCUMENT)) {
    const name = m[1].replace(/\\/g, "/");
    const kind = ALTIUM_DOCS[path.posix.extname(name).toLowerCase()];
    if (!kind) continue;
    if (name.startsWith("//")) {
      out.push({ name, kind, at: null });
      continue;
    }
    const target = path.isAbsolute(name) || /^[A-Za-z]:\//.test(name) ? name : path.join(base, ...name.split("/"));
    out.push({ name, kind, at: path.normalize((await onDisk(base, name)) ?? target) });
  }
  return out;
}

/** Where `collectBoard` looks for the boards (`.PcbDoc`) a `.PrjPcb` lists; none for a project file it cannot read. */
export async function listedBoardPaths(prjpcb: string): Promise<string[]> {
  const data = await fsp.readFile(prjpcb).catch(() => null);
  if (!data) return [];
  return (await listedDocuments(prjpcb, data)).flatMap((d) => (d.kind === "board" && d.at ? [d.at] : []));
}

/** Every board and sheet a `.PrjPcb` lists; its libraries, output jobs and fabrication outputs stay here. */
async function addAltiumDocuments(w: Walker, prjpcb: string, data: Buffer): Promise<void> {
  for (const d of await listedDocuments(prjpcb, data)) {
    if (d.at === null) w.missing.push({ path: d.name, kind: d.kind });
    else await w.add(d.at, d.kind);
  }
}

/** The files a board or an Altium project sends; `zip` false for one board file, sent as it is. */
export async function collectBoard(t: Extract<UploadTarget, { file: string }>): Promise<BoardCollection> {
  const w = new Walker(t.root);
  await w.init();
  const zip = isProject(t.file.toLowerCase());
  const rel = await w.add(t.file, zip ? "project" : "board");
  if (rel && zip) await addAltiumDocuments(w, t.file, w.files.get(rel)!.data);
  const files = [...w.files.values()].sort((a, b) => (a.kind === "board" ? 0 : 1) - (b.kind === "board" ? 0 : 1) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (!files.some((f) => f.kind === "board")) {
    throw new RefusalError(
      zip
        ? refusal("no_board", `${tilde(t.file)} lists no Altium board (.PcbDoc) in its folder, and HeyPCB converts the board, not the sheets.`, "Add the board to the project in Altium and save it, or pass the board's .PcbDoc itself, then call the tool again.", { missing: w.missing })
        : refusal("no_board", `HeyPCB did not send ${tilde(t.file)}.`, "Pass the board file itself, not a backup or a link that leads nowhere, and not one .heypcbignore names.", { skipped: w.skipped })
    );
  }
  const total = files.reduce((n, f) => n + f.bytes, 0);
  if (total > MAX_PROJECT_BYTES) {
    throw tooLargeRefusal(
      total,
      [...files].sort((a, b) => b.bytes - a.bytes).slice(0, 3).map((f) => ({ path: f.path, bytes: f.bytes }))
    );
  }
  return { root: w.root, stem: t.stem, files, totalBytes: total, skipped: w.skipped, missing: w.missing, zip };
}
