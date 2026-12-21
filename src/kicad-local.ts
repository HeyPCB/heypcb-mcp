/**
 * The local tools that run KiCad's own `kicad-cli` on a project here, free
 * and offline: `check_local` (DRC, ERC, or both at once with a before/after
 * comparison), `export_local` (one output, or every order file at once) and
 * `render_local` (a picture of the board).
 *
 * check_local keeps every report it makes under `<project>/.heypcb/checks/`,
 * keyed by a hash of what the check reads (the board, `.kicad_pro`,
 * `.kicad_dru`, the schematic sheets, the lib tables and the project's own
 * libraries), the KiCad version and the flags: the same inputs answer from
 * the kept report, and `compare` sets a report against the last one made
 * from other inputs. A finding is matched by its rule, its items and their
 * places (0.01 mm); a length or skew finding by its rule and nets, because
 * KiCad picks a different sample item of a net from run to run.
 *
 * A DRC's check also keeps the rows of the board it read (board-diff.ts):
 * a DRC compare says first what the change did at the changed items
 * (`atChange`), then what differs elsewhere on items it did not touch
 * (`elsewhere`), and a `verdict` line that says both.
 *
 * A kicad-cli run sends a progress notification every 10 s: an agent's MCP
 * client gives up on a request after 60 s by default unless progress resets
 * it, and a 70 MB board's DRC takes about 30 s, with zones refilled 70 s.
 */
import { createHash } from "node:crypto";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { boardDnp, checkArgs, checkFileVersion, drcFlags, failed, findKicadCli, readCheckResult, runCli, runExport, LOCAL_EXPORT_KINDS, type CheckReport, type DrcFlags, type ExportShared, type Finding, type KicadCli, type LocalExportKind } from "./kicad-cli.ts";
import { locateProject } from "./kicad-files.ts";
import { okResult, refusal, RefusalError, type Refusal } from "./refusal.ts";
import { pathInside, resolveTargetDir, safeFileName, writeAtomic, writeInside } from "./safe-path.ts";
import { localLibraryUris } from "./sexpr.ts";
import { sheetFacts } from "./board-facts.ts";
import { boardOfBytes, parseHeads, readBoard, type BoardFile } from "./board-scan.ts";
import { boardChange, boardItems, changeSummary, netOfItem, nothingChanged, packItems, unpackItems, Placer, type BoardItems, type Change } from "./board-diff.ts";
import { emptyBox, grow, isEmpty, layerOf, placementOf, shapeRuns, IDENTITY, type Box } from "./board-model.ts";
import { fitPng } from "./png.ts";
import { WORKSPACE_DIR } from "./workspace.ts";
import { compareFabrication, countAssembly, inspectLabel, labelReport, silkEvidence } from "./label-report.ts";
import { buildZip } from "./zip.ts";

export type Progress = { progress: number; total?: number; message?: string };
export type KicadContext = { home?: string; cwd?: string; protectedDirs: string[]; progress?: (p: Progress) => void };

/** One progress counter a call's notifications share, so their values only ever rise. */
export class Reporter {
  private n = 0;
  constructor(private readonly send?: (p: Progress) => void) {}
  say(message: string): void {
    if (!this.send) return;
    try {
      this.send({ progress: ++this.n, message });
    } catch {
      /* a lost notification is not the call's failure */
    }
  }
  /** Says `label` now and every `everyMs` until `work` settles; a function label is read again each time (a count so far). */
  async during<T>(label: string | (() => string), work: Promise<T>, everyMs = 10_000): Promise<T> {
    const t0 = Date.now();
    const now = () => (typeof label === "string" ? label : label());
    this.say(`${now()}…`);
    const timer = setInterval(() => this.say(`${now()} (${Math.round((Date.now() - t0) / 1000)} s)`), everyMs);
    timer.unref?.();
    try {
      return await work;
    } finally {
      clearInterval(timer);
    }
  }
}

function bad(tool: string, error: string, fix = `Call ${tool} again with the arguments its schema describes.`): never {
  throw new RefusalError(refusal("bad_arguments", error, fix));
}

function onlyArgs(tool: string, args: Record<string, unknown>, allowed: string[]): void {
  for (const k of Object.keys(args)) if (!allowed.includes(k)) bad(tool, `\`${k}\` is not an argument of ${tool}.`);
}

const sha = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const r2 = (v: number | undefined) => (typeof v === "number" ? Math.round(v * 100) / 100 : null);

/** The board and root schematic of the project a path names. */
export async function projectFiles(input: unknown, home?: string): Promise<{ root: string; stem: string; board: string | null; schematic: string | null }> {
  const { root, stem } = await locateProject(String(input ?? ""), home);
  const has = (p: string) =>
    fsp.stat(p).then(
      (s) => s.isFile(),
      () => false
    );
  const board = path.join(root, `${stem}.kicad_pcb`);
  const schematic = path.join(root, `${stem}.kicad_sch`);
  return { root, stem, board: (await has(board)) ? board : null, schematic: (await has(schematic)) ? schematic : null };
}

// ---------------------------------------------------------------------------
// What a check reads, hashed.
// ---------------------------------------------------------------------------

async function shaOf(root: string, rel: string): Promise<string> {
  try {
    return sha(await fsp.readFile(path.join(root, ...rel.split("/"))));
  } catch {
    return "missing";
  }
}

/** A lib table and the files of the project's own libraries it names. */
async function libraryFiles(root: string, table: "fp-lib-table" | "sym-lib-table"): Promise<string[]> {
  const text = await fsp.readFile(path.join(root, table), "utf8").catch(() => null);
  if (text === null) return [];
  const out: string[] = [table];
  for (const [, rel] of localLibraryUris(text)) {
    const abs = path.resolve(root, rel);
    const relHere = path.relative(root, abs);
    if (relHere.startsWith("..") || path.isAbsolute(relHere)) continue;
    const st = await fsp.stat(abs).catch(() => null);
    if (!st) continue;
    const posix = relHere.split(path.sep).join("/");
    if (st.isDirectory()) {
      for (const name of (await fsp.readdir(abs).catch(() => [] as string[])).sort()) if (/\.kicad_mod$/i.test(name)) out.push(`${posix}/${name}`);
    } else out.push(posix);
  }
  return out;
}

export async function inputsOf(kind: "drc" | "erc", p: { root: string; stem: string }, parity: boolean, known: Record<string, string> = {}): Promise<Record<string, string>> {
  const rels = new Set<string>([`${p.stem}.kicad_pro`]);
  if (kind === "drc") {
    rels.add(`${p.stem}.kicad_pcb`);
    rels.add(`${p.stem}.kicad_dru`);
    for (const f of await libraryFiles(p.root, "fp-lib-table")) rels.add(f);
  }
  if (kind === "erc" || parity) {
    for (const f of (await sheetFacts(p.root, p.stem)).files) rels.add(f);
    for (const f of await libraryFiles(p.root, "sym-lib-table")) rels.add(f);
  }
  const out: Record<string, string> = {};
  for (const rel of [...rels].sort()) out[rel] = known[rel] ?? (await shaOf(p.root, rel));
  return out;
}

// ---------------------------------------------------------------------------
// The kept reports.
// ---------------------------------------------------------------------------

const CHECKS = `${WORKSPACE_DIR}/checks`;
const KEEP_REPORTS = 40;
/** The boards whose rows are kept: those of the newest DRC reports' boards (about 2 MB a 70 MB board). */
const KEEP_BOARDS = 10;
/** A board's rows not yet named by the index (a check still running beside) are left alone this long. */
const BOARD_ROWS_GRACE_MS = 10 * 60_000;
const boardRowsRel = (sha: string) => `${CHECKS}/board-${sha.slice(0, 24)}.json`;

type Stored = {
  version: 1;
  kind: "drc" | "erc";
  key: string;
  kicad: string;
  flags: string;
  file: string;
  inputs: Record<string, string>;
  at: string;
  ms: number;
  report: { passed: boolean; counts: CheckReport["counts"]; findings: Finding[] };
};
/** One kept report in the folder's index. `file` is the board or root schematic it checked: two projects can share a folder. */
type Entry = { kind: "drc" | "erc"; key: string; file: string; flags: string; kicad: string; at: string; usedAt: string; inputs: Record<string, string> };

/** One project's index at a time in this process: two checks at once must not drop each other's entry. */
const indexLocks = new Map<string, Promise<unknown>>();
function underIndexLock<T>(root: string, fn: () => Promise<T>): Promise<T> {
  const prev = indexLocks.get(root) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  indexLocks.set(
    root,
    next.catch(() => {})
  );
  return next;
}

class Reports {
  constructor(private readonly root: string) {}

  private async readJson(rel: string): Promise<unknown> {
    try {
      return JSON.parse(await fsp.readFile(await pathInside(this.root, rel), "utf8"));
    } catch {
      return null;
    }
  }

  async load(kind: "drc" | "erc", key: string): Promise<Stored | null> {
    const s = (await this.readJson(`${CHECKS}/${kind}-${key}.json`)) as Stored | null;
    if (!s || s.version !== 1 || s.kind !== kind || s.key !== key || !s.report || !Array.isArray(s.report.findings) || typeof s.report.passed !== "boolean") return null;
    return s;
  }

  private async index(): Promise<Entry[]> {
    const j = (await this.readJson(`${CHECKS}/index.json`)) as { reports?: unknown } | null;
    return Array.isArray(j?.reports) ? (j!.reports as Entry[]).filter((e) => e && typeof e.key === "string" && typeof e.usedAt === "string") : [];
  }

  private async write(rel: string, data: unknown): Promise<void> {
    const fresh = !(await fsp.lstat(path.join(this.root, WORKSPACE_DIR)).then(
      () => true,
      () => false
    ));
    await writeInside(this.root, rel, Buffer.from(JSON.stringify(data)));
    // A folder of this tool's own: git leaves it alone without the project's .gitignore changing.
    if (fresh) await writeInside(this.root, `${WORKSPACE_DIR}/.gitignore`, Buffer.from("*\n")).catch(() => {});
  }

  /** Keep `s`; null when kept, else why it could not be (the check still answers). */
  async save(s: Stored): Promise<string | null> {
    try {
      await this.write(`${CHECKS}/${s.kind}-${s.key}.json`, s);
      return null;
    } catch (err) {
      return err instanceof RefusalError ? err.refusal.error : String((err as NodeJS.ErrnoException).code ?? (err as Error).message);
    }
  }

  /** The newest report of the same file, kind and flags made from other inputs, before `s` is marked used. */
  async previous(s: Stored): Promise<Entry | null> {
    const all = await this.index();
    return all.filter((e) => e.file === s.file && e.kind === s.kind && e.flags === s.flags && e.kicad === s.kicad && e.key !== s.key).sort((a, b) => (a.usedAt < b.usedAt ? 1 : -1))[0] ?? null;
  }

  /** The newest DRC report kept of `file` as it was when its bytes hashed to `sha` (any flags), or null. */
  async drcOf(file: string, sha: string): Promise<Entry | null> {
    return (await this.index()).filter((e) => e.kind === "drc" && e.file === file && e.inputs?.[file] === sha).sort((a, b) => (a.usedAt < b.usedAt ? 1 : -1))[0] ?? null;
  }

  async touch(s: Stored): Promise<void> {
    await underIndexLock(this.root, async () => {
      const all = (await this.index()).filter((e) => !(e.kind === s.kind && e.key === s.key));
      all.push({ kind: s.kind, key: s.key, file: s.file, flags: s.flags, kicad: s.kicad, at: s.at, usedAt: new Date().toISOString(), inputs: s.inputs });
      all.sort((a, b) => (a.usedAt < b.usedAt ? 1 : -1));
      for (const old of all.splice(KEEP_REPORTS)) await fsp.rm(await pathInside(this.root, `${CHECKS}/${old.kind}-${old.key}.json`), { force: true }).catch(() => {});
      await this.write(`${CHECKS}/index.json`, { version: 1, reports: all }).catch(() => {});
      await this.pruneBoardRows(all).catch(() => {});
    });
  }

  /** The rows kept of the board whose bytes hash to `sha`, or null. */
  async boardRows(sha: string): Promise<BoardItems | null> {
    return unpackItems(await this.readJson(boardRowsRel(sha)), sha);
  }

  async hasBoardRows(sha: string): Promise<boolean> {
    try {
      return (await fsp.stat(await pathInside(this.root, boardRowsRel(sha)))).isFile();
    } catch {
      return false;
    }
  }

  /** Keep a board's rows beside its report; a failure only costs a later compare its places. */
  async keepBoardRows(items: BoardItems): Promise<boolean> {
    return this.write(boardRowsRel(items.sha), packItems(items)).then(
      () => true,
      () => false
    );
  }

  /** Remove the rows of boards no longer among the newest DRC reports' (none written in the last ten minutes). */
  private async pruneBoardRows(entries: Entry[]): Promise<void> {
    const keep = new Set<string>();
    for (const e of entries) {
      if (keep.size >= KEEP_BOARDS) break;
      const sha = e.kind === "drc" ? e.inputs?.[e.file] : undefined;
      if (sha && sha !== "missing") keep.add(sha.slice(0, 24));
    }
    const dir = await pathInside(this.root, CHECKS);
    for (const name of await fsp.readdir(dir).catch(() => [] as string[])) {
      const m = /^board-([0-9a-f]{24})\.json$/.exec(name);
      if (!m || keep.has(m[1])) continue;
      const file = path.join(dir, name);
      const st = await fsp.lstat(file).catch(() => null);
      if (st?.isFile() && Date.now() - st.mtimeMs > BOARD_ROWS_GRACE_MS) await fsp.rm(file, { force: true }).catch(() => {});
    }
  }
}

/**
 * The DRC report kept of a board as it was when its bytes hashed to `sha`
 * (add_text_local asks before it writes: is there a "before" for compare?).
 */
export async function keptDrcOf(root: string, boardFile: string, sha: string): Promise<{ reportId: string; ranAt: string; flags: string } | null> {
  const e = await new Reports(root).drcOf(path.basename(boardFile), sha);
  return e ? { reportId: `drc-${e.key}`, ranAt: e.at, flags: e.flags } : null;
}

// ---------------------------------------------------------------------------
// Comparing two reports.
// ---------------------------------------------------------------------------

/** Findings whose sample items KiCad picks afresh each run: matched by rule and nets (repair-local.ts reads them so too). */
const BY_NET = new Set(["length_out_of_range", "diff_pair_uncoupled_length_too_long", "skew_out_of_range", "diff_pair_gap_out_of_range"]);

const netsOf = (f: Finding) => [...new Set(f.where.map((w) => netOfItem(w.text) ?? "").filter(Boolean))].sort();

export function signature(f: Finding): string {
  if (BY_NET.has(f.type)) {
    const nets = netsOf(f);
    // "Length out of range (max length 32.0000 mm; actual 32.0021 mm)": the rule without the measured value.
    if (nets.length) return JSON.stringify([f.severity, f.type, f.message.replace(/;\s*actual\s+-?[\d.]+\s*\w*\)?\s*$/i, ""), nets]);
  }
  return JSON.stringify([f.severity, f.type, f.message, f.where.map((w) => [w.text, r2(w.x), r2(w.y), w.sheet ?? ""]).sort()]);
}

/**
 * Findings KiCad samples by the order it walks the board's items: after a
 * change to the drawings (one gr_text added to the 70 MB VME-WREN board,
 * 2026-12-19) it reports another pair of the same overlapping silkscreen
 * (199 silk_overlap findings before and after, 37 of them other pairs),
 * while two runs on one unchanged file report the same pairs.
 */
const RESAMPLED = new Set(["silk_overlap"]);

function apart(a: Finding, b: Finding): number {
  let d = Infinity;
  for (const p of a.where) for (const q of b.where) if (typeof p.x === "number" && typeof p.y === "number" && typeof q.x === "number" && typeof q.y === "number") d = Math.min(d, Math.hypot(p.x - q.x, p.y - q.y));
  return d;
}

/** Where a finding is against the change: why it is at the change, or null when it is away, on items the change did not touch. */
export type Place = (f: Finding, side: "new" | "gone") => string | null;

export type FindingsDiff = {
  added: Finding[];
  gone: Finding[];
  same: number;
  resampled: Record<string, number>;
  /** With `place`: the findings at the change (among added and gone), and why each is. */
  why: Map<Finding, string>;
  /** The resampled findings themselves, paired away from added and gone. */
  resampledAdded: Finding[];
  resampledGone: Finding[];
  /** Findings both reports hold by rule and nets whose measured value moved, and (with `place`) why the pair is at the change. */
  remeasured: Array<{ before: Finding; after: Finding; why: string | null }>;
};

/**
 * The findings of two reports set against each other. With `place`, each finding the two do not share is placed
 * against the change first, and only one away from it may be paired as resampled: a silk_overlap at the changed
 * items is the change's, whatever KiCad sampled elsewhere.
 */
export function diffFindings(before: Finding[], after: Finding[], place?: Place): FindingsDiff {
  const pool = new Map<string, Finding[]>();
  for (const f of before) {
    const k = signature(f);
    const list = pool.get(k);
    if (list) list.push(f);
    else pool.set(k, [f]);
  }
  const added: Finding[] = [];
  const remeasured: FindingsDiff["remeasured"] = [];
  let same = 0;
  for (const f of after) {
    const list = pool.get(signature(f));
    if (list?.length) {
      const was = list.pop()!;
      if (BY_NET.has(f.type) && was.message !== f.message) remeasured.push({ before: was, after: f, why: null });
      same++;
    } else added.push(f);
  }
  let gone = [...pool.values()].flat();
  const why = new Map<Finding, string>();
  if (place) {
    for (const f of added) {
      const w = place(f, "new");
      if (w) why.set(f, w);
    }
    for (const f of gone) {
      const w = place(f, "gone");
      if (w) why.set(f, w);
    }
    for (const r of remeasured) r.why = place(r.after, "new") ?? place(r.before, "gone");
  }
  // A resampled kind: each new finding paired with the nearest gone one of its kind is the same problem sampled
  // otherwise. What is left over is new (or gone): when the count rose, the ones farthest from any gone one.
  const resampled: Record<string, number> = {};
  const resampledAdded: Finding[] = [];
  const resampledGone: Finding[] = [];
  for (const type of RESAMPLED) {
    const a = added.filter((f) => f.type === type && !why.has(f));
    const g = gone.filter((f) => f.type === type && !why.has(f));
    if (!a.length || !g.length) continue;
    const pairs: Array<[number, number, number]> = [];
    a.forEach((f, i) => g.forEach((h, j) => pairs.push([apart(f, h), i, j])));
    pairs.sort((x, y) => x[0] - y[0]);
    const usedA = new Set<number>();
    const usedG = new Set<number>();
    for (const [, i, j] of pairs) {
      if (usedA.size === Math.min(a.length, g.length)) break;
      if (usedA.has(i) || usedG.has(j)) continue;
      usedA.add(i);
      usedG.add(j);
    }
    resampled[type] = usedA.size;
    const dropA = new Set([...usedA].map((i) => a[i]));
    const dropG = new Set([...usedG].map((j) => g[j]));
    resampledAdded.push(...dropA);
    resampledGone.push(...dropG);
    for (let k = added.length - 1; k >= 0; k--) if (dropA.has(added[k])) added.splice(k, 1);
    gone = gone.filter((f) => !dropG.has(f));
  }
  const rank = (s: string) => (s === "error" ? 0 : s === "warning" ? 1 : 2);
  gone.sort((a, b) => rank(a.severity) - rank(b.severity));
  return { added, gone, same, resampled, why, resampledAdded, resampledGone, remeasured };
}

/** A finding as the answer shows it: the item ids its kept report holds are left out. */
function lean(f: Finding): Finding {
  return f.where.some((w) => w.uuid) ? { ...f, where: f.where.map(({ uuid: _uuid, ...w }) => w) } : f;
}

/** The kinds whose count moved, before and after. */
function kindsChanged(before: Finding[], after: Finding[]): Record<string, { before: number; after: number }> {
  const a = byType(before, Infinity);
  const b = byType(after, Infinity);
  const out: Record<string, { before: number; after: number }> = {};
  for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) if ((a[k] ?? 0) !== (b[k] ?? 0)) out[k] = { before: a[k] ?? 0, after: b[k] ?? 0 };
  return out;
}

function byType(findings: Finding[], top = 25): Record<string, number> {
  const m = new Map<string, number>();
  for (const f of findings) m.set(f.type, (m.get(f.type) ?? 0) + 1);
  return Object.fromEntries([...m].sort((a, b) => b[1] - a[1]).slice(0, top));
}

/**
 * kicad-cli writes the project's local settings (`<stem>.kicad_prl`) when it
 * loads a board, for DRC as for a render (KiCad 10.0.8, 2026-12-19): taken
 * before a run and put back after it, so a check or an export leaves the
 * project as it found it.
 */
class PrlKept {
  private constructor(
    private readonly file: string,
    private readonly before: Buffer | null
  ) {}
  static async take(root: string, stem: string): Promise<PrlKept> {
    const file = path.join(root, `${stem}.kicad_prl`);
    return new PrlKept(file, await fsp.readFile(file).catch(() => null));
  }
  /** Put it back; what was done, or null when kicad-cli left it alone. */
  async restore(): Promise<string | null> {
    const after = await fsp.readFile(this.file).catch(() => null);
    if (this.before === null && after !== null) {
      await fsp.rm(this.file, { force: true }).catch(() => {});
      return `kicad-cli made ${path.basename(this.file)}; it was removed again.`;
    }
    if (this.before && after && !this.before.equals(after)) {
      await fsp.writeFile(this.file, this.before).catch(() => {});
      return `kicad-cli rewrote ${path.basename(this.file)}; it was put back as it was.`;
    }
    return null;
  }
}

/** The project's own exports/ folder, made when it is missing: inside the project, wherever the project is. */
async function projectExports(root: string, ctx: KicadContext): Promise<string> {
  const opts = { home: ctx.home, cwd: ctx.cwd, protectedDirs: ctx.protectedDirs };
  const real = await resolveTargetDir(root, opts);
  try {
    await fsp.mkdir(path.join(real, "exports"), { mode: 0o755 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  return resolveTargetDir(path.join(real, "exports"), opts);
}

// ---------------------------------------------------------------------------
// check_local
// ---------------------------------------------------------------------------

export const CHECK_KINDS = ["drc", "erc", "drc_erc"] as const;

/** `parityAsked`: schematicParity: true was passed, so a parity check kicad-cli cannot run refuses the DRC instead of checking the board alone. */
type Plan = { root: string; stem: string; cli: KicadCli; refill: boolean; parity: boolean; parityAsked: boolean; parityWhy: string | null; compare: boolean; max: number; signal?: AbortSignal; progress: Reporter };

/** How a DRC with --schematic-parity ended when kicad-cli could not finish it: its exit and the last of what it said. */
type ParityFailure = { exit: number; said: string };

/**
 * DRC runs with parity that kicad-cli could not finish while the board alone
 * checked, by project folder and the key of what they read: the same files
 * again go straight to the board alone (a failed run on a 70 MB board still
 * loads the board). For this server's life; the newest 200.
 */
const parityFailures = new Map<string, ParityFailure>();
const parityKeyOf = (root: string, key: string) => `${root}\0${key}`;

function parityFailedWhy(stem: string, f: ParityFailure): string {
  return `kicad-cli could not compare the board with ${stem}.kicad_sch (pcb drc --schematic-parity exited ${f.exit}: ${f.said.split("\n").at(-1)!.slice(0, 300)}), so the board was checked alone`;
}

function parityRefusal(stem: string, f: ParityFailure, cli: KicadCli): RefusalError {
  const newer = /newer|future|unsupported/i.test(f.said);
  return new RefusalError(
    refusal(
      newer ? "kicad_file_too_new" : "kicad_cli_failed",
      `kicad-cli could not compare the board with ${stem}.kicad_sch (pcb drc --schematic-parity exited ${f.exit}${newer ? `; the schematic looks saved by a KiCad newer than ${cli.version}` : ""}), so nothing was checked.`,
      `Call check_local again with schematicParity: false to check the board alone. To compare it with its schematic, open ${stem}.kicad_sch in KiCad, fix what kicad-cli could not read (output), then call check_local again.`,
      { kicad: cli.version, schematic: `${stem}.kicad_sch`, output: f.said.slice(0, 2000) }
    )
  );
}

/** The board a DRC read: its bytes scanned, and its rows (with every uuid on it when the check compares). */
type BoardRead = { board: BoardFile; items: BoardItems };
type Ran = { stored: Stored; cached: boolean; keptError: string | null; key: string; read: BoardRead | null };

/** A board's rows from bytes already read; null when the local board tools cannot read it (the DRC still runs). */
function rowsOf(file: string, bytes: Buffer, sha256: string, uuids: boolean): BoardRead | null {
  try {
    const board = boardOfBytes(file, bytes, { sha256 });
    return { board, items: boardItems(board, { uuids }) };
  } catch {
    return null;
  }
}

/** One check's report: the kept one for these files and flags, or run now and kept. A DRC with parity that kicad-cli could not finish answers its failure instead, for the caller to decide. */
async function keptOrRun(kind: "drc" | "erc", file: string, plan: Plan, parity: boolean, refill: boolean, fresh = false): Promise<Ran | { parityFailed: ParityFailure; key: string }> {
  const t0 = Date.now();
  const flags = kind === "drc" ? `refill=${refill} parity=${parity}` : "erc";
  // A DRC reads the board once: its hash goes into the key, and its rows are kept beside the report for a later compare.
  const bytes = kind === "drc" ? await fsp.readFile(file).catch(() => null) : null;
  const boardSha = bytes ? sha(bytes) : null;
  const inputs = await inputsOf(kind, plan, parity, boardSha ? { [path.basename(file)]: boardSha } : {});
  const key = sha(Buffer.from(JSON.stringify({ v: 1, kind, kicad: plan.cli.version, flags, inputs }))).slice(0, 24);
  const reports = new Reports(plan.root);
  const kept = fresh ? null : await reports.load(kind, key);
  if (kept) {
    // A compare needs the board's rows and uuids; a report an earlier version kept has no rows beside it yet.
    let read: BoardRead | null = null;
    const missing = bytes && boardSha ? !(await reports.hasBoardRows(boardSha)) : false;
    if (bytes && boardSha && (plan.compare || missing)) read = rowsOf(file, bytes, boardSha, plan.compare);
    if (read && missing) await reports.keepBoardRows(read.items);
    return { stored: kept, cached: true, keptError: null, key, read };
  }
  const failedBefore = !fresh && parity ? parityFailures.get(parityKeyOf(plan.root, key)) : undefined;
  if (failedBefore) return { parityFailed: failedBefore, key };
  let stored: Stored;
  let read: BoardRead | null = null;
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "heypcb-kicad-"));
  try {
    const out = path.join(dir, `${kind}.json`);
    const label = `${kind.toUpperCase()} on ${path.basename(file)}${refill ? " (zones refilled)" : ""}${kind === "drc" && !parity && plan.parity ? " without the schematic" : ""}`;
    const running = plan.progress.during(label, runCli(plan.cli, checkArgs(kind, out, file, { refillZones: refill, schematicParity: parity }), { signal: plan.signal, cwd: path.dirname(file), timeoutMs: refill ? 600_000 : 300_000 }));
    running.catch(() => {});
    // The board's rows are made while kicad-cli runs (about half a second on a 70 MB board): it is another process.
    if (bytes && boardSha && !fresh) read = rowsOf(file, bytes, boardSha, plan.compare);
    const r = await running;
    const text = await fsp.readFile(out, "utf8").catch(() => null);
    // A schematic kicad-cli cannot load (a parse error, a merge marker, a newer format) fails the whole run.
    if (parity && (r.code !== 0 || text === null)) return { parityFailed: { exit: r.code, said: (r.stderr || r.stdout || "it wrote no report").trim().split("\n").slice(-6).join("\n") }, key };
    const report = readCheckResult(kind, r, text, path.basename(file), plan.cli, Infinity);
    // The files hashed again now that KiCad is done: one saved meanwhile (in KiCad, by a parallel add_text_local)
    // leaves a report of either version, which must not be kept, or answered, as the version hashed before.
    const now = await inputsOf(kind, plan, parity);
    const moved = [...new Set([...Object.keys(inputs), ...Object.keys(now)])].filter((f) => inputs[f] !== now[f]).sort();
    if (moved.length) {
      throw new RefusalError(
        refusal("board_changed", `${moved.join(", ")} changed while KiCad's ${kind.toUpperCase()} read the project, so its report could be of either version: it was neither kept nor answered.`, "Call check_local again once nothing else is saving the project (KiCad, or another HeyPCB call still running): it checks the files as they are then.", {
          retryable: true,
          changedFiles: moved,
          kind,
        })
      );
    }
    stored = { version: 1, kind, key, kicad: plan.cli.version, flags, file: path.basename(file), inputs, at: new Date().toISOString(), ms: Date.now() - t0, report: { passed: report.passed, counts: report.counts, findings: report.findings } };
    plan.progress.say(`${kind.toUpperCase()} done: ${report.counts.errors} errors, ${report.counts.warnings} warnings`);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
  // A fresh run (export_local's verification) keeps nothing. The board's rows are written beside the report, not
  // after it: a check's time is KiCad's, not its files'.
  const [keptError] = fresh ? [null] : await Promise.all([reports.save(stored), read ? reports.keepBoardRows(read.items) : null]);
  return { stored, cached: false, keptError, key, read };
}

// ---------------------------------------------------------------------------
// A DRC compare placed against the change on the board.
// ---------------------------------------------------------------------------

type Placed = { change: Change; placer: Placer; after: BoardItems; from: "kept" | "backup" };

/**
 * add_text_local, label_local and repair_local keep the board they change beside it as
 * `.heypcb-<id>.kicad_pcb.bak`: the board before, for a report kept with no rows (an earlier version's).
 */
async function rowsFromBackup(root: string, sha256: string): Promise<BoardItems | null> {
  const names = (await fsp.readdir(root).catch(() => [] as string[])).filter((n) => /^\.heypcb-[^/\\]+\.kicad_pcb\.bak$/.test(n));
  const dated = await Promise.all(names.map(async (n) => ({ n, st: await fsp.lstat(path.join(root, n)).catch(() => null) })));
  for (const { n } of dated.filter((d) => d.st?.isFile()).sort((a, b) => b.st!.mtimeMs - a.st!.mtimeMs).slice(0, 5)) {
    const buf = await fsp.readFile(path.join(root, n)).catch(() => null);
    if (!buf || sha(buf) !== sha256) continue;
    try {
      return boardItems(boardOfBytes(path.join(root, n), buf, { sha256 }));
    } catch {
      return null;
    }
  }
  return null;
}

/** The change between the boards two DRC reports read, and a placer for their findings; or why there is none. */
async function againstTheBoard(plan: Plan, reports: Reports, before: Stored, after: Stored, changedFiles: string[], read: BoardRead | null): Promise<Placed | { why: string }> {
  const rel = after.file;
  const was = before.inputs[rel];
  const now = after.inputs[rel];
  if (!was || !now || was === "missing" || now === "missing") return { why: `${rel} is not among the files both reports read` };
  let board: BoardFile;
  let items: BoardItems;
  if (read && read.board.sha256 === now && read.items.uuids) ({ board, items } = read);
  else {
    try {
      board = await readBoard(path.join(plan.root, rel));
    } catch (err) {
      return { why: `${rel} could not be read here (${err instanceof RefusalError ? err.refusal.error : (err as Error).message})` };
    }
    if (board.sha256 !== now) return { why: `${rel} changed on disk after this check ran (saved in KiCad, or by another call): check_local again checks it as it is then` };
    items = boardItems(board, { uuids: true });
  }
  let from: Placed["from"] = "kept";
  let then = was === now ? items : await reports.boardRows(was);
  if (!then) {
    then = await rowsFromBackup(plan.root, was);
    from = "backup";
  }
  if (!then) return { why: `the board as it was for drc-${before.key} is not kept here: that report was made by a version of check_local that kept no board items beside it, or of a board the local board tools cannot read` };
  const change = boardChange(then, items, { otherFiles: changedFiles.filter((f) => f !== rel), refilled: after.flags.includes("refill=true") });
  // Both reports' findings: a skew finding is placed by every net its rule is seen to measure.
  const placer = new Placer(change, items as BoardItems & { uuids: Map<string, number> }, board, [...before.report.findings, ...after.report.findings]);
  return { change, placer, after: items, from };
}

/**
 * Why KiCad gives a rule otherwise on the same bytes, for the rules seen doing it. Not skew: a skew finding names
 * only its own net's items though it is measured against the rule's longest net, and one elsewhere is on a rule
 * that measures no changed net (`Placer`).
 */
const VARIES: Array<[RegExp, string]> = [
  [/^(length_out_of_range|diff_pair_uncoupled_length_too_long|diff_pair_gap_out_of_range)$/, "KiCad measures a net's length or a pair's coupling from items it samples afresh each run, so a net near its limit comes and goes"],
  [/^silk_overlap$/, "KiCad reports another sample of the same overlapping silkscreen after any change to the board's drawings"],
];

const count = (n: number, what = "finding") => `${n} ${what}${n === 1 ? "" : "s"}`;

/** A finding both runs hold, measured to another value, as the verdict names it: "length_out_of_range on LED, from 20.5 to 25 mm". */
function remeasuredOne(r: { before: Finding; after: Finding }): string {
  // The value `signature` leaves out of the match: the message's last "actual".
  const value = (m: string) => /;\s*actual\s+(-?[\d.]+)\s*(\w*)\)?\s*$/i.exec(m);
  const a = value(r.before.message);
  const b = value(r.after.message);
  const nets = netsOf(r.after);
  const on = nets.length ? ` on ${nets.join(" and ")}` : "";
  return a && b ? `${r.after.type}${on}, from ${Number(a[1])} to ${Number(b[1])}${b[2] ? ` ${b[2]}` : ""}` : `${r.after.type}${on}`;
}

/** Up to three remeasured findings named, then how many more. */
function remeasuredList(list: Array<{ before: Finding; after: Finding }>): string {
  return list.slice(0, 3).map(remeasuredOne).join(", ") + (list.length > 3 ? `, and ${list.length - 3} more` : "");
}

/** The compare's placed fields: what the change did at the changed items, what differs elsewhere, and the verdict. */
function placedFields(placed: Placed | { why: string }, d: FindingsDiff, max: number): Record<string, unknown> {
  if ("why" in placed) {
    return {
      atChange: null,
      atChangeWhy: placed.why,
      verdict: `${count(d.added.length)} new and ${d.gone.length} gone since the report before; ${placed.why}, so they could not be placed against the change.`,
    };
  }
  const c = placed.change;
  const none = nothingChanged(c);
  // With the change anywhere nothing was placed (oneCheck): every finding left after silk_overlap's pairing is the change's.
  const anywhere = c.anywhere.length ? `the change can move findings anywhere: ${c.anywhere[0]}` : null;
  const whyOf = (f: Finding) => d.why.get(f) ?? anywhere;
  const atNew = d.added.filter((f) => whyOf(f));
  const atGone = d.gone.filter((f) => whyOf(f));
  const elseNew = anywhere ? [] : [...d.added.filter((f) => !d.why.has(f)), ...d.resampledAdded];
  const elseGone = anywhere ? [] : [...d.gone.filter((f) => !d.why.has(f)), ...d.resampledGone];
  const remAt = d.remeasured.filter((r) => r.why || anywhere).map((r) => ({ ...r, why: r.why ?? anywhere }));
  const remElse = d.remeasured.length - remAt.length;
  const byRule = new Map<string, { new: number; gone: number }>();
  for (const [list, side] of [
    [elseNew, "new"],
    [elseGone, "gone"],
  ] as const) {
    for (const f of list) {
      const r = byRule.get(f.type) ?? { new: 0, gone: 0 };
      r[side]++;
      byRule.set(f.type, r);
    }
  }
  const rules = [...byRule].sort((a, b) => b[1].new + b[1].gone - (a[1].new + a[1].gone) || (a[0] < b[0] ? -1 : 1));
  const k = elseNew.length + elseGone.length;
  const resampled = d.resampledAdded.length;
  const seen = rules.map(([r, n]) => `${r} (${n.new} new, ${n.gone} gone)`);
  const reasons = VARIES.filter(([re]) => rules.some(([r]) => re.test(r))).map(([, why]) => why);
  const skew = byRule.has("skew_out_of_range") ? " (and no skew finding of a rule that measures such a net)" : "";
  const note = !k
    ? null
    : none
      ? `No item on the board changed (its bytes differ only outside its items), so every finding that differs is KiCad's run-to-run variation: ${seen.join(", ")}.${reasons.length ? ` ${reasons.join("; ")}.` : ""}`
      : `KiCad's DRC gives some rules differently from run to run on the same board: here ${seen.join(", ")}.${reasons.length ? ` ${reasons.join("; ")}.` : ""} Each of these findings names only items whose bytes are the same before and after, none on a net whose copper changed${skew}, each item and place more than ${c.marginMm} mm from every changed item, so they cannot come from the change.`;
  const shown = (f: Finding) => ({ ...lean(f), why: whyOf(f)! });
  const n = atNew.length;
  const m = atGone.length;
  // A finding both runs hold at the changed items can be the change's too: a length the change took further out of range.
  const was = remAt.length === 1 ? "was" : "were";
  const verdict = c.anywhere.length
    ? `The change can move findings anywhere on the board (${c.anywhere[0]}), so all ${n} new and ${m} gone ${n + m === 1 ? "finding is" : "findings are"} counted as the change's: none is set aside as run-to-run variation.${remAt.length ? ` ${count(remAt.length)} both runs hold ${was} measured to another value (${remeasuredList(remAt)}).` : ""}`
    : none
      ? k
        ? `No item on the board changed, so the two runs differ only by KiCad's run-to-run variation: ${count(k)}, on items nothing touched.`
        : "No item on the board changed, and the two runs found the same."
      : `The change added ${count(n)} at the changed items and removed ${m}; ${remAt.length ? `${count(remAt.length)} at the changed items ${was} measured to another value (${remeasuredList(remAt)}); ` : ""}${k ? `${count(k)} elsewhere ${k === 1 ? "differs" : "differ"} between the two runs, all on items the change did not touch` : "no finding elsewhere differs between the two runs"}.`;
  return {
    verdict,
    change: { ...changeSummary(c, placed.after), ...(placed.from === "backup" ? { before: "read from the board's .heypcb-*.kicad_pcb.bak backup" } : {}) },
    atChange: {
      // With the change anywhere, the silk_overlap pairs KiCad sampled otherwise are counted here, as compare.resampled counts them.
      counts: { new: n, gone: m, ...(remAt.length ? { remeasured: remAt.length } : {}), ...(anywhere && resampled ? { resampled } : {}) },
      new: atNew.slice(0, max).map(shown),
      gone: atGone.slice(0, max).map(shown),
      ...(n > max ? { newTruncated: n - max } : {}),
      ...(m > max ? { goneTruncated: m - max } : {}),
      ...(remAt.length
        ? {
            remeasured: remAt.slice(0, max).map((r) => ({ type: r.after.type, nets: netsOf(r.after), before: r.before.message, after: r.after.message, why: r.why })),
            remeasuredNote: "Findings both runs hold by rule and net, measured to another value, each at the changed items as its why says.",
          }
        : {}),
    },
    elsewhere: {
      counts: { new: elseNew.length, gone: elseGone.length, ...(resampled && !anywhere ? { resampled } : {}), ...(remElse ? { remeasured: remElse } : {}) },
      byRule: Object.fromEntries(rules),
      ...(note ? { note } : {}),
    },
  };
}

async function oneCheck(kind: "drc" | "erc", file: string, plan: Plan): Promise<Record<string, unknown>> {
  const t0 = Date.now();
  // Each check's own file: in drc_erc a schematic too old to read refuses the ERC, and the DRC still runs.
  await checkFileVersion(file);
  const refill = kind === "drc" && plan.refill;
  let parity = kind === "drc" && plan.parity;
  let why = plan.parityWhy;
  let ran = await keptOrRun(kind, file, plan, parity, refill);
  if ("parityFailed" in ran) {
    // Asked for, a parity check kicad-cli cannot run is the answer. On by default, it must not cost the board its
    // DRC (check_local ran no parity before it was the default): the board is checked alone, and says why.
    if (plan.parityAsked) throw parityRefusal(plan.stem, ran.parityFailed, plan.cli);
    const failure = ran.parityFailed;
    const parityKey = parityKeyOf(plan.root, ran.key);
    parity = false;
    why = parityFailedWhy(plan.stem, failure);
    ran = await keptOrRun(kind, file, plan, false, refill);
    if ("parityFailed" in ran) throw new Error("a DRC without parity cannot fail parity");
    parityFailures.delete(parityKey);
    parityFailures.set(parityKey, failure);
    if (parityFailures.size > 200) parityFailures.delete(parityFailures.keys().next().value as string);
  }
  const { stored, cached, keptError, key, read } = ran;
  const reports = new Reports(plan.root);
  const prev = plan.compare && !keptError ? await reports.previous(stored) : null;
  if (!keptError) await reports.touch(stored).catch(() => {});
  const all = stored.report.findings;
  const counts: Record<string, number> = { ...stored.report.counts };
  if (kind === "drc" && !parity) delete counts.parity;
  const out: Record<string, unknown> = {
    kind,
    source: "kicad-cli",
    kicad: stored.kicad,
    file: stored.file,
    passed: stored.report.passed,
    counts,
    byType: byType(all),
    findings: all.slice(0, plan.max).map(lean),
    truncated: Math.max(0, all.length - plan.max),
    reportId: `${kind}-${key}`,
    cached,
    ranAt: stored.at,
    ranMs: stored.ms,
    ...(kind === "drc" ? { refilledZones: refill, schematicParity: parity ? { ran: true } : { ran: false, why } } : {}),
    ...(keptError ? { kept: false, keptError } : {}),
  };
  if (plan.compare) {
    if (keptError) out.compare = { against: null, why: `Reports could not be kept in ${CHECKS} (${keptError}), so there is nothing to compare with.` };
    else if (!prev && cached) {
      out.compare = {
        against: { reportId: `${kind}-${key}`, ranAt: stored.at, changedFiles: [], sameFiles: true },
        counts: { new: 0, gone: 0, same: all.length },
        new: [],
        gone: [],
        note: `The files this ${kind.toUpperCase()} reads are the ones its kept report was made from: nothing changed.`,
        verdict: "Nothing changed since the kept report: the same files, the same report.",
      };
    } else if (!prev) {
      out.compare = {
        against: null,
        why: `No earlier ${kind.toUpperCase()} report of ${stored.file} with these settings is kept here (${CHECKS}), so there is no "before" to compare with. A before and after takes a check_local before the change (this report is now that "before" for the next one) and one after it with compare: true.`,
      };
    }
    else {
      const before = await reports.load(kind, prev.key);
      if (!before) out.compare = { against: null, why: "The earlier report is no longer kept." };
      else {
        const t1 = Date.now();
        const changedFiles = [...new Set([...Object.keys(before.inputs), ...Object.keys(stored.inputs)])].filter((f) => before.inputs[f] !== stored!.inputs[f]).sort();
        // A DRC's findings are placed against what changed on the board, read from the two boards' items. With the
        // change anywhere none can be shown away from it, so none is placed: silk_overlap is paired as it is without
        // the board's items, and every finding left is the change's (placedFields).
        const placed = kind === "drc" ? await againstTheBoard(plan, reports, before, stored, changedFiles, read) : null;
        const onBoard = placed && "change" in placed && !placed.change.anywhere.length ? placed : null;
        const place: Place | undefined = onBoard ? (nothingChanged(onBoard.change) ? () => null : (f, side) => onBoard.placer.place(f, side)) : undefined;
        const d = diffFindings(before.report.findings, all, place);
        const lengthOnly = [...d.added, ...d.gone].some((f) => BY_NET.has(f.type));
        const resampled = Object.values(d.resampled).reduce((n, v) => n + v, 0);
        out.compare = {
          against: { reportId: `${kind}-${prev.key}`, ranAt: before.at, changedFiles },
          counts: { new: d.added.length, gone: d.gone.length, same: d.same, ...(resampled ? { resampled } : {}), before: { errors: before.report.counts.errors, warnings: before.report.counts.warnings }, after: { errors: stored.report.counts.errors, warnings: stored.report.counts.warnings } },
          ...(resampled ? { resampled: d.resampled, resampledNote: "After a change to the board's drawings KiCad reports another sample of the same silkscreen overlaps. A new finding of that kind is paired with a gone one (the nearest first, as many as both have) and counted as resampled, not new; when the count rose, the ones left over, farthest from any gone one, are listed as new. kindsChanged says which kinds' counts moved." } : {}),
          kindsChanged: kindsChanged(before.report.findings, all),
          new: d.added.slice(0, plan.max).map(lean),
          gone: d.gone.slice(0, plan.max).map(lean),
          ...(d.added.length > plan.max ? { newTruncated: d.added.length - plan.max } : {}),
          ...(d.gone.length > plan.max ? { goneTruncated: d.gone.length - plan.max } : {}),
          ...(lengthOnly ? { note: "A length or skew finding can come and go between two runs of the same board (KiCad measures a net from a different sample each time): read those against the nets the change touched." } : {}),
          ...(placed ? placedFields(placed, d, plan.max) : {}),
          ...(placed ? { placeMs: Date.now() - t1 } : {}),
        };
      }
    }
  }
  out.ms = Date.now() - t0;
  return out;
}

function asRefusal(err: unknown): Refusal | null {
  return err instanceof RefusalError ? err.refusal : null;
}

export async function checkLocal(ctx: KicadContext, args: Record<string, unknown>, signal?: AbortSignal): Promise<CallToolResult> {
  const t0 = Date.now();
  onlyArgs("check_local", args, ["path", "kind", "refillZones", "schematicParity", "compare", "maxFindings"]);
  const kind = args.kind;
  if (kind !== "drc" && kind !== "erc" && kind !== "drc_erc") {
    throw new RefusalError(refusal("bad_kind", "`kind` must be drc, erc or drc_erc.", "Call check_local again with kind drc (the board), erc (the schematic) or drc_erc (both at once)."));
  }
  for (const k of ["refillZones", "schematicParity", "compare"]) if (args[k] !== undefined && typeof args[k] !== "boolean") bad("check_local", `\`${k}\` must be true or false.`);
  const max = args.maxFindings === undefined ? (kind === "drc_erc" ? 50 : 100) : Number(args.maxFindings);
  if (!Number.isInteger(max) || max < 0 || max > 1000) bad("check_local", "`maxFindings` must be a whole number from 0 to 1000.");
  if (kind === "erc" && (args.refillZones !== undefined || args.schematicParity !== undefined)) bad("check_local", "refillZones and schematicParity are DRC settings; kind erc checks the schematic only.");
  const p = await projectFiles(args.path, ctx.home);
  const wantDrc = kind !== "erc";
  if ((kind === "drc" && !p.board) || (kind === "erc" && !p.schematic) || (kind === "drc_erc" && !p.board && !p.schematic)) {
    return refuse(
      refusal(
        "nothing_to_check",
        kind === "erc" ? "This project has no schematic (.kicad_sch) to run ERC on." : kind === "drc" ? "This project has no board (.kicad_pcb) to run DRC on." : "This project has neither a board nor a schematic to check.",
        kind === "erc" ? "Run DRC (kind drc) instead." : kind === "drc" ? "Run ERC (kind erc) instead, or make the board first." : "Pass the project's folder or its .kicad_pro."
      )
    );
  }
  // drc_erc on a project with a schematic alone: a DRC setting asked for has no board to apply to, whatever this KiCad has.
  if (wantDrc && !p.board && (args.refillZones === true || args.schematicParity === true)) {
    return refuse(refusal("nothing_to_check", `${args.refillZones === true ? "refillZones" : "schematicParity"} is a DRC setting, and this project has no board (.kicad_pcb) to run DRC on.`, "Call check_local again without refillZones and schematicParity (kind erc checks the schematic), or make the board first."));
  }
  const cli = await findKicadCli();
  const flags: DrcFlags = wantDrc && p.board ? await drcFlags(cli) : { refillZones: false, schematicParity: false };
  // --help that could not be run says nothing about this KiCad's flags: a flag asked for is refused as unknown
  // (the next call asks kicad-cli again), never as one this KiCad lacks.
  const unread = (flag: string) =>
    refusal("kicad_cli_failed", `kicad-cli pcb drc --help could not be read here (${flags.unread}), so whether this KiCad ${cli.version} has ${flag} is not known; nothing was checked.`, `Call check_local again (kicad-cli is asked again), or without the setting that needs ${flag}.`, { kicad: cli.version, retryable: true });
  if (args.refillZones === true && !flags.refillZones) {
    if (flags.unread) return refuse(unread("--refill-zones"));
    return refuse(refusal("kicad_flag_unsupported", `The kicad-cli here (KiCad ${cli.version}) cannot refill zones before DRC (its pcb drc has no --refill-zones).`, "Call check_local again without refillZones (the check reads the fills stored in the board), or install KiCad 9 or newer.", { kicad: cli.version }));
  }
  let parity = false;
  let parityWhy: string | null = null;
  if (args.schematicParity === true) {
    if (!p.schematic) return refuse(refusal("nothing_to_check", "schematicParity compares the board with its schematic, and this project has no root schematic (.kicad_sch).", "Call check_local again without schematicParity."));
    if (!flags.schematicParity && flags.unread) return refuse(unread("--schematic-parity"));
    if (!flags.schematicParity) return refuse(refusal("kicad_flag_unsupported", `The kicad-cli here (KiCad ${cli.version}) cannot compare the board with the schematic (no --schematic-parity).`, "Call check_local again without schematicParity.", { kicad: cli.version }));
    parity = true;
  } else if (args.schematicParity === false) parityWhy = "schematicParity was false";
  else if (!p.schematic) parityWhy = "the project has no root schematic";
  else if (flags.unread) parityWhy = `kicad-cli's DRC flags could not be read (pcb drc --help: ${flags.unread}); the next check asks again`;
  else if (!flags.schematicParity) parityWhy = `KiCad ${cli.version}'s pcb drc has no --schematic-parity`;
  else parity = true;
  // Parity reads the root schematic: one in a format older than the local tools read is refused when parity was
  // asked for, and turns the default off (the board is checked alone). Each check's own file is checked in oneCheck.
  if (parity && wantDrc && p.board && p.schematic) {
    const tooOld = await checkFileVersion(p.schematic).then(
      () => null,
      (err: unknown) => {
        if (err instanceof RefusalError) return err.refusal;
        throw err;
      }
    );
    if (tooOld && args.schematicParity === true) return refuse({ ...tooOld, fix: `${tooOld.fix} Or call check_local again with schematicParity: false to check the board alone.` });
    if (tooOld) {
      parity = false;
      parityWhy = `${path.basename(p.schematic)} is in a KiCad format older than KiCad 8's (version ${tooOld.version}), which the local tools do not read; open it in KiCad 8 or newer and save it to compare the board with it`;
    }
  }

  const plan: Plan = { root: p.root, stem: p.stem, cli, refill: args.refillZones === true, parity, parityAsked: args.schematicParity === true, parityWhy, compare: args.compare === true, max, signal, progress: new Reporter(ctx.progress) };
  const note = "KiCad's own check on the files here; run check_board on HeyPCB for the full verification.";
  const prl = await PrlKept.take(p.root, p.stem);
  if (kind !== "drc_erc") {
    let one: Record<string, unknown>;
    let prlNote: string | null;
    try {
      one = await oneCheck(kind, kind === "drc" ? p.board! : p.schematic!, plan);
    } finally {
      prlNote = await prl.restore();
    }
    return okResult({ ...one, ...(prlNote ? { prl: prlNote } : {}), note });
  }
  // DRC and ERC at once: the time of the slower one, not of both.
  const [drc, erc] = await Promise.allSettled([p.board ? oneCheck("drc", p.board, plan) : Promise.reject(new RefusalError(refusal("nothing_to_check", "This project has no board (.kicad_pcb) to run DRC on.", "Make the board first."))), p.schematic ? oneCheck("erc", p.schematic, plan) : Promise.reject(new RefusalError(refusal("nothing_to_check", "This project has no schematic (.kicad_sch) to run ERC on.", "Draw the schematic first.")))]);
  const prlNote = await prl.restore();
  if (signal?.aborted) throw signal.reason ?? new Error("cancelled");
  for (const s of [drc, erc]) if (s.status === "rejected" && !asRefusal(s.reason)) throw s.reason;
  const slot = (s: PromiseSettledResult<Record<string, unknown>>) => (s.status === "fulfilled" ? s.value : asRefusal(s.reason)!);
  const notRun = [drc.status === "rejected" ? "drc" : null, erc.status === "rejected" ? "erc" : null].filter((k): k is string => !!k);
  if (notRun.length === 2) return refuse({ ...asRefusal((drc as PromiseRejectedResult).reason)!, erc: asRefusal((erc as PromiseRejectedResult).reason) });
  const passed = notRun.length ? null : (slot(drc).passed as boolean) && (slot(erc).passed as boolean);
  return okResult({ kind: "drc_erc", passed, ...(notRun.length ? { notRun } : {}), drc: slot(drc), erc: slot(erc), ms: Date.now() - t0, ...(prlNote ? { prl: prlNote } : {}), note });
}

function refuse(r: Refusal): never {
  throw new RefusalError(r);
}

// ---------------------------------------------------------------------------
// export_local
// ---------------------------------------------------------------------------

export const EXPORT_LOCAL_KINDS = [...LOCAL_EXPORT_KINDS, "fab"] as const;
const DEFAULT_NAME: Record<LocalExportKind, (stem: string) => string> = {
  gerbers: (s) => `${s}-gerbers.zip`,
  bom: (s) => `${s}-bom.csv`,
  cpl: (s) => `${s}-cpl.csv`,
  step: (s) => `${s}.step`,
};
const EXT: Record<LocalExportKind, RegExp> = { gerbers: /\.zip$/i, bom: /\.csv$/i, cpl: /\.csv$/i, step: /\.(step|stp)$/i };
const ADD_EXT: Record<LocalExportKind, string> = { gerbers: ".zip", bom: ".csv", cpl: ".csv", step: ".step" };

function nameFor(kind: LocalExportKind, raw: unknown, stem: string): string {
  if (raw === undefined) return DEFAULT_NAME[kind](stem);
  if (typeof raw !== "string" || !raw.trim()) bad("export_local", "`name` must be a file name.");
  if (/[\\/]/.test(raw)) bad("export_local", "`name` is a file name only; pass the folder as `dir`.");
  let name = safeFileName(raw.trim(), DEFAULT_NAME[kind](stem));
  if (!/\.[A-Za-z0-9]{1,5}$/.test(name)) name += ADD_EXT[kind];
  if (!EXT[kind].test(name)) bad("export_local", `\`name\` ${JSON.stringify(raw)} does not end in ${ADD_EXT[kind]}, the kind ${kind}'s file.`, `Call export_local again with a name ending in ${ADD_EXT[kind]}, or leave name out.`);
  return name;
}

type Made = { kind: LocalExportKind | "top" | "report"; data: Buffer; kicad: string; files?: string[]; facts?: Record<string, unknown> };
type Saved = { path: string; bytes: number; sha256: string; kind: string; kicad: string; files?: string[]; cleanupWarning?: string; [fact: string]: unknown };

/**
 * One output made by kicad-cli and read into memory (the Gerbers and drill files zipped), its temp folder gone.
 * `shared` is what the outputs of one call read once: kind fab's CPL places the parts its BOM made.
 */
async function makeOne(kind: LocalExportKind, p: { board: string | null; schematic: string | null }, progress: Reporter, signal?: AbortSignal, shared: ExportShared = {}): Promise<Made> {
  const made = await progress.during(`Exporting ${kind}`, runExport(kind, { ...p, shared }, signal));
  try {
    const data = kind === "gerbers" ? buildZip(await Promise.all(made.files.map(async (f) => ({ path: f, data: await fsp.readFile(path.join(made.dir, f)) })))) : await fsp.readFile(path.join(made.dir, made.files[0]));
    return { kind, data, kicad: made.kicad, ...(kind === "gerbers" ? { files: made.files } : {}), ...(made.facts ? { facts: made.facts } : {}) };
  } finally {
    await fsp.rm(made.dir, { recursive: true, force: true });
  }
}

async function saveOne(made: Made, dir: string, name: string, overwrite: boolean): Promise<Saved> {
  const saved = await writeAtomic(
    dir,
    name,
    (async function* () {
      yield made.data;
    })(),
    overwrite
  );
  return { ...saved, sha256: sha(made.data), kind: made.kind, kicad: made.kicad, ...(made.files ? { files: made.files } : {}), ...made.facts };
}

// Independent temp folders make a missing drill file a failure even if the plot succeeded.
async function plotFiles(part: "gerbers" | "drill", p: LocalProject, progress: Reporter, signal?: AbortSignal) {
  const made = await progress.during(`Exporting ${part}`, runExport("gerbers", p, signal, part));
  try {
    const entries = await Promise.all(made.files.map(async f => ({ path: f, data: await fsp.readFile(path.join(made.dir, f)) })));
    return { entries, kicad: made.kicad, facts: made.facts };
  } finally {
    await fsp.rm(made.dir, { recursive: true, force: true });
  }
}

type LocalProject = Awaited<ReturnType<typeof projectFiles>>;

// One queue owns all children of this call. Drain running jobs on failure
// before restoring the shared .kicad_prl or publishing any of the files.
async function runJobs(jobs: (() => Promise<void>)[], signal?: AbortSignal) {
  const slots = Math.max(1, Math.min(jobs.length, 5, Math.floor(os.totalmem() / (4 * 1024 ** 3)), os.cpus().length));
  let failure: { reason: unknown } | undefined;
  async function worker() {
    while (!failure) {
      const job = jobs.shift();
      if (!job) return;
      try {
        signal?.throwIfAborted();
        await job();
      } catch (reason) {
        failure ??= { reason };
      }
    }
  }
  await Promise.all(Array.from({ length: slots }, worker));
  if (failure) throw failure.reason;
  signal?.throwIfAborted();
}

async function fabChecks(p: LocalProject, progress: Reporter, signal?: AbortSignal) {
  if (!p.board || !p.schematic) bad("export_local", "Verification requires a board and root schematic for each project.");
  const cli = await findKicadCli();
  if (!(await drcFlags(cli)).schematicParity) {
    throw new RefusalError(refusal("bad_arguments", "This KiCad cannot confirm support for schematic parity.", "Use KiCad with --schematic-parity, or run check_local separately and omit verification."));
  }
  await checkFileVersion(p.board);
  await checkFileVersion(p.schematic);
  const plan: Plan = { ...p, cli, refill: false, parity: true, parityAsked: true, parityWhy: null, compare: false, max: 0, signal, progress };
  const reports = new Map<"drc" | "erc", Stored>();
  const run = (kind: "drc" | "erc") => async () => {
    const result = await keptOrRun(kind, (kind === "drc" ? p.board : p.schematic)!, plan, kind === "drc", false, true);
    if ("parityFailed" in result) throw parityRefusal(p.stem, result.parityFailed, cli);
    reports.set(kind, result.stored);
  };
  return { drc: run("drc"), erc: run("erc"), reports };
}

type Checks = Awaited<ReturnType<typeof fabChecks>>;

function checkSummary(after: Checks, before?: Checks) {
  const summarize = (kind: "drc" | "erc") => {
    const current = after.reports.get(kind)!;
    const previous = before?.reports.get(kind);
    const summary = { passed: current.report.passed, counts: current.report.counts, ms: current.ms, byType: byType(current.report.findings) };
    if (!previous) return summary;
    const { added, gone, same, resampled } = diffFindings(previous.report.findings, current.report.findings);
    return {
      ...summary, baseline: previous.report.counts, same, resampled, added: added.length, gone: gone.length,
      firstAdded: added.slice(0, 5).map(lean), firstGone: gone.slice(0, 5).map(lean),
    };
  };
  const drc = summarize("drc"), erc = summarize("erc");
  return { passed: drc.passed && erc.passed, drc, erc, schematicParity: true, refilledZones: false, cached: false };
}

export async function exportLocal(ctx: KicadContext, args: Record<string, unknown>, signal?: AbortSignal): Promise<CallToolResult> {
  const t0 = Date.now();
  onlyArgs("export_local", args, ["path", "kind", "dir", "overwrite", "name", "verify", "baseline", "top", "labelReportDir"]);
  const kind = String(args.kind ?? "");
  if (!(EXPORT_LOCAL_KINDS as readonly string[]).includes(kind)) throw new RefusalError(refusal("bad_kind", `\`kind\` must be one of ${EXPORT_LOCAL_KINDS.join(", ")}.`, "Call export_local again with one of those kinds."));
  if (args.overwrite !== undefined && typeof args.overwrite !== "boolean") bad("export_local", "`overwrite` must be true or false.");
  if (kind !== "fab" && (args.verify !== undefined || args.baseline !== undefined || args.top !== undefined)) bad("export_local", "verify, baseline and top require kind fab.");
  if (args.labelReportDir !== undefined && (kind !== "fab" || typeof args.labelReportDir !== "string" || !args.labelReportDir.trim() || args.baseline === undefined)) {
    bad("export_local", "labelReportDir needs a destination directory, kind fab and an unedited baseline.");
  }
  if (args.verify !== undefined && typeof args.verify !== "boolean") bad("export_local", "verify must be true or false.");
  if (args.baseline !== undefined && (typeof args.baseline !== "string" || !args.baseline.trim() || args.verify === false)) bad("export_local", "A baseline requires verification and a project path.");
  if (args.top !== undefined && (typeof args.top !== "string" || !/\.png$/i.test(args.top.trim()))) bad("export_local", "top must be a .png file path.");
  if (kind === "fab" && args.name !== undefined) bad("export_local", "kind fab makes three files with fixed names (<project>-gerbers.zip, BOM.csv, CPL.csv); `name` is for one output.", "Call export_local again without name, or with a single kind (gerbers, bom, cpl, step) and name.");
  const p = await projectFiles(args.path, ctx.home);
  const dir = typeof args.dir === "string" && args.dir.trim() ? await resolveTargetDir(args.dir, { home: ctx.home, cwd: ctx.cwd, protectedDirs: ctx.protectedDirs }) : await projectExports(p.root, ctx);
  const overwrite = args.overwrite === true;
  const progress = new Reporter(ctx.progress);
  if (kind !== "fab") {
    const k = kind as LocalExportKind;
    const name = nameFor(k, args.name, p.stem);
    const prl = await PrlKept.take(p.root, p.stem);
    let saved: Saved;
    let prlNote: string | null;
    try {
      saved = await saveOne(await makeOne(k, p, progress, signal), dir, name, overwrite);
    } finally {
      prlNote = await prl.restore();
    }
    return okResult({ ...saved, ms: Date.now() - t0, ...(prlNote ? { prl: prlNote } : {}) });
  }
  if (!p.board || !p.schematic) {
    throw new RefusalError(
      refusal(
        "nothing_to_export",
        !p.board ? "This project has no board (.kicad_pcb) to make order files from." : "kind fab makes the BOM from the schematic, and this project has no root schematic (.kicad_sch).",
        !p.board ? "Make the board first." : "Call export_local with kind gerbers and then kind cpl for the board's files; a BOM needs the schematic."
      )
    );
  }
  const top = typeof args.top === "string" ? {
    dir: await resolveTargetDir(path.dirname(args.top.trim()), { home: ctx.home, cwd: ctx.cwd, protectedDirs: ctx.protectedDirs }),
    name: safeFileName(path.basename(args.top.trim()), "board-top.png"),
  } : null;
  const baseline = args.baseline === undefined ? null : await projectFiles(args.baseline, ctx.home);
  const verify = args.verify === true || baseline !== null;
  const after = verify ? await fabChecks(p, progress, signal) : null;
  const before = baseline ? await fabChecks(baseline, progress, signal) : undefined;
  const inputs = await inputsOf("drc", p, true);
  const original = baseline ? await inputsOf("drc", baseline, true) : null;
  const reportDir = typeof args.labelReportDir === "string"
    ? await resolveTargetDir(args.labelReportDir, { home: ctx.home, cwd: ctx.cwd, protectedDirs: ctx.protectedDirs }) : null;
  const boardFile = path.basename(p.board);
  if (reportDir && original) {
    if (inputs[boardFile] === original[boardFile] || JSON.stringify({ ...inputs, [boardFile]: "" }) !== JSON.stringify({ ...original, [boardFile]: "" })) {
      bad("export_local", "A label report requires a changed board and identical tracked project inputs apart from that PCB.");
    }
  }
  const info = reportDir && original && baseline
    ? await inspectLabel(baseline.board!, p.board, original[boardFile], inputs[boardFile]) : null;
  const made: Made[] = [];
  const jobs: (() => Promise<void>)[] = [];
  if (after) jobs.push(after.drc);
  if (before) jobs.push(before.drc);
  const plots = new Map<string, Awaited<ReturnType<typeof plotFiles>>>();
  for (const part of ["gerbers", "drill"] as const) jobs.push(async () => {
    plots.set(part, await plotFiles(part, p, progress, signal));
  });
  if (top) jobs.push(async () => {
    const image = await renderBytes(p.board!, p.root, "top", undefined, progress, signal);
    made[3] = { data: image.png, kind: "top", kicad: image.cli.version };
  });
  if (reportDir && baseline) jobs.push(async () => {
    plots.set("reference", await plotFiles("gerbers", baseline, progress, signal));
  });
  if (reportDir && baseline) jobs.push(async () => {
    plots.set("referenceDrill", await plotFiles("drill", baseline, progress, signal));
  });
  if (after) jobs.push(after.erc);
  if (before) jobs.push(before.erc);
  // The two assembly exports share the board's footprints, the schematic's symbols and the BOM made, each read or made
  // once: the CPL places the parts the BOM lists, so it waits for the BOM job's BOM. Their lifetime is this call only.
  const shared: ExportShared = {};
  for (const kind of ["bom", "cpl"] as const) jobs.push(async () => {
    made[kind === "bom" ? 1 : 2] = await makeOne(kind, p, progress, signal, shared);
  });
  const prl = await PrlKept.take(p.root, p.stem);
  const refPrl = baseline ? await PrlKept.take(baseline.root, baseline.stem) : null;
  let prlNote: string | null;
  let evidence;
  const outputs = [
    { dir, name: `${p.stem}-gerbers.zip` }, { dir, name: "BOM.csv" }, { dir, name: "CPL.csv" }, ...(top ? [top] : []),
  ];
  let checks;
  try {
    await runJobs(jobs, signal);
    const gerbers = plots.get("gerbers")!;
    const drill = plots.get("drill")!;
    const entries = [...gerbers.entries, ...drill.entries];
    const names = entries.map(e => e.path).sort();
    if (new Set(names).size !== names.length) throw new RefusalError(refusal("export_publish_failed", "Conflicting Gerber and drill filenames.", "Review the board's plot settings."));
    made[0] = { kind: "gerbers", data: buildZip(entries), files: names, kicad: gerbers.kicad, ...(drill.facts ? { facts: drill.facts } : {}) };
    checks = after ? checkSummary(after, before) : undefined;
    if (reportDir && info && checks) {
      const reference = plots.get("reference")!.entries;
      const gerber = {
        ...silkEvidence(reference, gerbers.entries, info.label, info.origin),
        ...compareFabrication([...reference, ...plots.get("referenceDrill")!.entries], entries),
      };
      const skip = new Set(await boardDnp(p.board, shared));
      const counts = { bom: countAssembly(made[1].data, skip, "bom"), cpl: countAssembly(made[2].data, skip, "cpl"), dnp: [...skip].sort() };
      evidence = { ...info, gerber, bom: counts.bom, cpl: counts.cpl, dnpExcluded: counts.dnp.length };
      const report = labelReport(info, gerber, counts, checks, gerbers.kicad);
      made.push({ kind: "report", data: Buffer.from(report), kicad: gerbers.kicad });
      outputs.push({ dir: reportDir, name: "REPORT.md" });
    }
    if (JSON.stringify(inputs) !== JSON.stringify(await inputsOf("drc", p, true)) ||
        (baseline && JSON.stringify(original) !== JSON.stringify(await inputsOf("drc", baseline, true)))) {
      throw new RefusalError(refusal("board_changed", "Project inputs changed during export. No files saved.", "Retry once both projects are stable.", { written: false, retryable: true }));
    }
  } finally {
    prlNote = await prl.restore();
    await refPrl?.restore();
  }
  signal?.throwIfAborted();
  const skipped = await boardDnp(p.board, shared);
  const files: Saved[] = [];
  for (const [i, { dir, name }] of outputs.entries()) {
    try {
      files.push(await saveOne(made[i], dir, name, overwrite));
    } catch (err) {
      if (!files.length) throw err;
      // A file saved and then one that could not be: the refusal says which are on disk.
      const r = err instanceof RefusalError ? err.refusal : refusal("export_publish_failed", `Could not save ${name} in ${dir} (${(err as NodeJS.ErrnoException).code ?? (err as Error).message}).`, "Pass another folder you can write to as `dir`, then call export_local again.");
      const kept = files.map((f) => path.basename(f.path));
      throw new RefusalError({
        ...r,
        error: `${r.error} ${kept.join(" and ")} ${kept.length > 1 ? "were" : "was"} saved before it; ${outputs.slice(i).map(o => o.name).join(" and ")} ${outputs.length - i > 1 ? "were" : "was"} not.`,
        saved: files.map((f) => f.path),
        notSaved: outputs.slice(i).map(o => o.name),
      });
    }
  }
  return okResult({
    kind: "fab",
    dir,
    files,
    kicad: files[0].kicad,
    ...(checks ? { checks } : {}),
    ...(evidence ? { labelEvidence: evidence } : {}),
    boardDnp: { count: skipped.length, refs: skipped.slice(0, 100), truncated: Math.max(0, skipped.length - 100) },
    boardSha256: inputs[path.basename(p.board)],
    ...(baseline && original ? { baselineSha256: original[path.basename(baseline.board!)] } : {}),
    ms: Date.now() - t0,
    ...(prlNote ? { prl: prlNote } : {}),
    note:
      "Gerbers are plotted from the zone fills stored in the board, with the plated and non-plated holes in separate Excellon files. BOM.csv is one row per distinct part (Comment, Designator, Footprint, Quantity, then the design's own part fields: files[1].fields names them); CPL.csv places those parts (Designator, Mid X, Mid Y, Layer, Rotation, Value, Footprint; mm, both sides, in the Gerbers' frame). " +
      "A part marked Do Not Populate or excluded from the BOM, in the schematic or on the board, a fiducial and a part with no copper pad to solder (a screw) are in neither; each file's leftOut says which parts it left out and why, and notFittedByField which parts a field of the design's own says are not fitted, which stay in. Rotations are KiCad's on the top and, on the bottom, (180 - KiCad's) mod 360: the part seen from the bottom, as JLCPCB reads it (files[2].rotation). HeyPCB's own per-part corrections are not made: check rotations in the board house's preview. check_board on HeyPCB stays the full fab check.",
  });
}

// ---------------------------------------------------------------------------
// render_local
// ---------------------------------------------------------------------------

/** The long side of the picture an agent is shown: Claude's own limit, so nothing is shrunk twice. */
const MODEL_SIDE = 1568;

/** The board outline's box (Edge.Cuts, the board's and inside footprints), or null when there is none. */
export async function outlineBox(boardFile: string): Promise<Box | null> {
  const board = await readBoard(boardFile);
  const b = emptyBox();
  for (const { node } of parseHeads(board, new Set(["gr_line", "gr_rect", "gr_circle", "gr_arc", "gr_poly", "gr_curve", "footprint"]))) {
    if (node[0] === "footprint") {
      const pl = placementOf(node);
      for (const c of node.slice(1)) if (Array.isArray(c) && typeof c[0] === "string" && c[0].startsWith("fp_") && layerOf(c) === "Edge.Cuts") for (const run of shapeRuns(c, pl) ?? []) for (const pt of run) grow(b, pt);
    } else if (layerOf(node) === "Edge.Cuts") for (const run of shapeRuns(node, IDENTITY) ?? []) for (const pt of run) grow(b, pt);
  }
  return isEmpty(b) ? null : b;
}

async function renderBytes(board: string, root: string, side: string, requested: unknown, progress: Reporter, signal?: AbortSignal) {
  const cli = await findKicadCli();
  if (cli.major < 9) throw new RefusalError(refusal("kicad_too_old", `kicad-cli pcb render came with KiCad 9; the one here is KiCad ${cli.version}.`, "Install KiCad 9 or newer, or use get_board_image on HeyPCB for a picture.", { kicad: cli.version }));
  await checkFileVersion(board);
  const box = await outlineBox(board);
  const aspect = box ? (box.y2 - box.y1) / Math.max(1e-6, box.x2 - box.x1) : 900 / 1600;
  let width: number;
  let height: number;
  if (typeof requested === "number") {
    width = requested;
    height = Math.round(width * aspect);
  } else if (aspect > 1) {
    height = MODEL_SIDE;
    width = Math.round(MODEL_SIDE / aspect);
  } else {
    width = MODEL_SIDE;
    height = Math.round(MODEL_SIDE * aspect);
  }
  // Held to 4000 px a side, the outline's shape kept.
  const over = Math.max(width, height) / 4000;
  if (over > 1) {
    width = Math.round(width / over);
    height = Math.round(height / over);
  }
  width = Math.max(100, width);
  height = Math.max(100, height);
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "heypcb-render-"));
  let png: Buffer;
  try {
    const shot = path.join(tmp, "render.png");
    const r = await progress.during(`Rendering the ${side} of ${path.basename(board)}`, runCli(cli, ["pcb", "render", "--side", side as string, "--width", String(width), "--height", String(height), "--quality", "basic", "--background", "opaque", "-o", shot, board], { signal, cwd: root, timeoutMs: 300_000 }));
    if (r.code !== 0) throw failed("render the board", r, cli);
    png = await fsp.readFile(shot).catch(() => {
      throw failed("render the board", { code: 0, stdout: "", stderr: "kicad-cli wrote no picture" }, cli);
    });
    return { png, width, height, cli, box };
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
}

export async function renderLocal(ctx: KicadContext, args: Record<string, unknown>, signal?: AbortSignal): Promise<CallToolResult> {
  const t0 = Date.now();
  onlyArgs("render_local", args, ["path", "side", "width", "out", "overwrite"]);
  const side = args.side ?? "top";
  if (side !== "top" && side !== "bottom") bad("render_local", "`side` must be top or bottom.");
  if (args.overwrite !== undefined && typeof args.overwrite !== "boolean") bad("render_local", "`overwrite` must be true or false.");
  if (args.width !== undefined && (typeof args.width !== "number" || !Number.isInteger(args.width) || args.width < 200 || args.width > 4000)) bad("render_local", "`width` must be a whole number of pixels from 200 to 4000.");
  const p = await projectFiles(args.path, ctx.home);
  if (!p.board) throw new RefusalError(refusal("nothing_to_render", "This project has no board (.kicad_pcb) to render.", "Make the board first."));
  let dir: string;
  let name: string;
  if (args.out !== undefined) {
    if (typeof args.out !== "string" || !/\.png$/i.test(args.out.trim())) bad("render_local", "`out` must be a .png file path.");
    const out = (args.out as string).trim();
    dir = await resolveTargetDir(path.dirname(out), { home: ctx.home, cwd: ctx.cwd, protectedDirs: ctx.protectedDirs });
    name = safeFileName(path.basename(out), `${p.stem}-${side}.png`);
  } else {
    dir = await projectExports(p.root, ctx);
    name = `${p.stem}-${side}.png`;
  }
  const prl = await PrlKept.take(p.root, p.stem);
  let prlNote: string | null;
  let shot: Awaited<ReturnType<typeof renderBytes>>;
  try {
    shot = await renderBytes(p.board, p.root, side as string, args.width, new Reporter(ctx.progress), signal);
  } finally {
    prlNote = await prl.restore();
  }
  const { png, width, height, cli, box } = shot;
  // The project's own exports/<stem>-<side>.png is this tool's and is replaced each time; a file at a path the
  // caller named is kept (the picture gets -2, -3…) unless overwrite is true, as export_local and save_export do.
  const saved = await writeAtomic(
    dir,
    name,
    (async function* () {
      yield png;
    })(),
    args.out === undefined || args.overwrite === true
  );
  const fit = fitPng(png, MODEL_SIDE);
  const body = {
    ok: true,
    path: saved.path,
    bytes: saved.bytes,
    side,
    requested: { width, height },
    ...(fit ? { shown: { width: fit.width, height: fit.height, scaled: fit.scaled } } : { shown: null, why: "The picture could not be read back to show here; open the saved file." }),
    outlineMm: box ? { width: Math.round((box.x2 - box.x1) * 100) / 100, height: Math.round((box.y2 - box.y1) * 100) / 100 } : null,
    kicad: cli.version,
    ...(prlNote ? { prl: prlNote } : {}),
    ms: Date.now() - t0,
    note: "KiCad's 3D render (basic quality, the board's own colours). A part whose 3D model is missing on this computer shows as a plain block or not at all.",
  };
  const content: CallToolResult["content"] = [];
  if (fit) content.push({ type: "image", data: fit.png.toString("base64"), mimeType: "image/png" });
  content.push({ type: "text", text: JSON.stringify(body) });
  return { content, structuredContent: body };
}
