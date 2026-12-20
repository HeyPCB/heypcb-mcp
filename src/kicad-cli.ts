/**
 * KiCad's own `kicad-cli` for the free local tools (kicad-local.ts runs
 * them: check_local, export_local, render_local), no network: finding it,
 * running it (a kill or a time limit reached is `kicad_cli_timeout`), its
 * DRC flags, its DRC / ERC report read strictly, and its exports.
 * `check_local` is a fast pre-check, not HeyPCB's verification —
 * `check_board` stays the full check.
 *
 * kicad-cli is looked for on PATH, then where KiCad installs it. KiCad 8 is
 * the oldest supported (it added `--format json` to DRC/ERC, `sch export
 * bom` and stored plot settings for `export gerbers`); a file KiCad 8 did
 * not write yet (older format) is refused before anything runs.
 */
import { execFile } from "node:child_process";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { bomArgs, bomPlan, boardParts, finishBom, finishCpl, posArgs, sheetParts, type BoardParts, type BomDone, type CplDone, type SheetParts } from "./assembly.ts";
import { readBoard } from "./board-scan.ts";
import { refusal, RefusalError } from "./refusal.ts";
import { fileVersion } from "./sexpr.ts";

export const MIN_KICAD_MAJOR = 8;
/** The first file format versions KiCad 8 wrote. */
export const MIN_FILE_VERSION = { kicad_pcb: 20240108, kicad_sch: 20231120 } as const;

const INSTALL_FIX =
  "Install KiCad 8 or newer from https://www.kicad.org/download/ (kicad-cli comes with it), or put kicad-cli on PATH; then call the tool again. check_board (on HeyPCB) works without it.";

export type KicadCli = { bin: string; version: string; major: number };

async function isFile(p: string): Promise<boolean> {
  try {
    return (await fsp.stat(p)).isFile();
  } catch {
    return false;
  }
}

/** Where kicad-cli may be, best first. */
export async function cliCandidates(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Promise<string[]> {
  const exe = platform === "win32" ? "kicad-cli.exe" : "kicad-cli";
  const out = (env.PATH ?? env.Path ?? "")
    .split(path.delimiter)
    .filter(Boolean)
    .map((d) => path.join(d, exe));
  if (platform === "darwin") {
    out.push("/Applications/KiCad/KiCad.app/Contents/MacOS/kicad-cli", path.join(os.homedir(), "Applications/KiCad/KiCad.app/Contents/MacOS/kicad-cli"));
  } else if (platform === "win32") {
    for (const base of [env.ProgramFiles ?? "C:\\Program Files", env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, "Programs") : ""].filter(Boolean)) {
      const kicad = path.join(base, "KiCad");
      // Newest version folder first (C:\Program Files\KiCad\9.0\bin).
      const versions = (await fsp.readdir(kicad).catch(() => [] as string[])).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      for (const v of versions) out.push(path.join(kicad, v, "bin", exe));
    }
  } else {
    out.push("/usr/bin/kicad-cli", "/usr/local/bin/kicad-cli", "/snap/bin/kicad.kicad-cli");
  }
  return [...new Set(out)];
}

export type RunResult = { code: number; stdout: string; stderr: string };

export function run(bin: string, args: string[], opts: { signal?: AbortSignal; timeoutMs?: number; cwd?: string } = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { signal: opts.signal, timeout: opts.timeoutMs ?? 300_000, cwd: opts.cwd, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code as number) : -1) : 0;
      if (err && code === -1) return reject(err);
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

/**
 * `run`, with a kill said as a refusal: kicad-cli stopped by its time limit
 * (or killed from outside, say for memory) is `kicad_cli_timeout`, one that
 * could not start is `kicad_cli_failed`. The caller's own cancellation is
 * rethrown as it is.
 */
export async function runCli(cli: KicadCli, args: string[], opts: { signal?: AbortSignal; timeoutMs?: number; cwd?: string } = {}): Promise<RunResult> {
  const timeoutMs = opts.timeoutMs ?? 300_000;
  try {
    return await run(cli.bin, args, { ...opts, timeoutMs });
  } catch (err) {
    if (opts.signal?.aborted) throw err;
    const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
    const what = args.slice(0, 3).filter((a) => !a.startsWith("-")).join(" ");
    if (e.killed || e.signal) {
      throw new RefusalError(
        refusal(
          "kicad_cli_timeout",
          e.killed ? `kicad-cli ${what} did not finish within ${(timeoutMs / 1000).toFixed(timeoutMs < 10_000 ? 1 : 0)} s, so it was stopped.` : `kicad-cli ${what} was stopped by ${e.signal} before it finished (out of memory?).`,
          "Nothing was measured or written. Close other programs that use a lot of memory, then call the tool again; a big board's check takes about a minute.",
          { kicad: cli.version, retryable: true, timeoutMs }
        )
      );
    }
    throw new RefusalError(refusal("kicad_cli_failed", `kicad-cli could not be started (${e.code ?? e.message}).`, INSTALL_FIX, { kicad: cli.version }));
  }
}

let cached: Promise<KicadCli> | null = null;

/** Forget the kicad-cli found (tests: a fake one put on PATH). */
export function resetKicadCliCache(): void {
  cached = null;
  flagsFound.clear();
}

/**
 * Which optional `pcb drc` flags this kicad-cli has, from its own --help
 * (KiCad 8 lacks --refill-zones). `unread` says why --help could not be run
 * (it timed out, was killed, would not start): then neither flag is known to
 * be there, and the next call asks again rather than remember a guess.
 */
export type DrcFlags = { refillZones: boolean; schematicParity: boolean; unread?: string };
const flagsFound = new Map<string, Promise<DrcFlags>>();

export function drcFlags(cli: KicadCli, timeoutMs = 30_000): Promise<DrcFlags> {
  let found = flagsFound.get(cli.bin);
  if (!found) {
    const probe: Promise<DrcFlags> = run(cli.bin, ["pcb", "drc", "--help"], { timeoutMs }).then(
      (r) => {
        const help = `${r.stdout}\n${r.stderr}`;
        return { refillZones: help.includes("--refill-zones"), schematicParity: help.includes("--schematic-parity") };
      },
      (err: NodeJS.ErrnoException & { killed?: boolean; signal?: string | null }) => {
        if (flagsFound.get(cli.bin) === probe) flagsFound.delete(cli.bin);
        const why = err.killed ? `it did not answer within ${Math.round(timeoutMs / 1000)} s` : err.signal ? `it was stopped by ${err.signal}` : `it could not be started (${err.code ?? err.message})`;
        return { refillZones: false, schematicParity: false, unread: why };
      }
    );
    found = probe;
    flagsFound.set(cli.bin, found);
  }
  return found;
}

/** The kicad-cli to use and its version. Throws RefusalError when there is none, or only one older than KiCad 8. */
export function findKicadCli(): Promise<KicadCli> {
  cached ??= locate().catch((err) => {
    cached = null; // installed meanwhile? look again next time
    throw err;
  });
  return cached;
}

async function locate(): Promise<KicadCli> {
  let tooOld: KicadCli | null = null;
  for (const bin of await cliCandidates()) {
    if (!(await isFile(bin))) continue;
    let r: RunResult;
    try {
      r = await run(bin, ["version"], { timeoutMs: 30_000 });
    } catch {
      continue;
    }
    const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(r.stdout);
    if (r.code !== 0 || !m) continue;
    const cli = { bin, version: m[0], major: Number(m[1]) };
    if (cli.major >= MIN_KICAD_MAJOR) return cli;
    tooOld ??= cli;
  }
  if (tooOld) {
    throw new RefusalError(refusal("kicad_too_old", `The kicad-cli here is KiCad ${tooOld.version} (${tooOld.bin}); the local tools need KiCad ${MIN_KICAD_MAJOR} or newer.`, INSTALL_FIX, { kicad: tooOld.version }));
  }
  throw new RefusalError(refusal("kicad_cli_missing", "kicad-cli (KiCad's command line) was not found on this computer.", INSTALL_FIX));
}

/** Refuse a board or schematic in a format older than KiCad 8 before running anything on it. */
export async function checkFileVersion(file: string): Promise<number | null> {
  const ext = path.extname(file).slice(1) as keyof typeof MIN_FILE_VERSION;
  const min = MIN_FILE_VERSION[ext];
  const handle = await fsp.open(file, "r");
  let head: string;
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(4096), 0, 4096, 0);
    head = buffer.toString("utf8", 0, bytesRead);
  } finally {
    await handle.close();
  }
  const v = fileVersion(head);
  if (min && v !== null && v < min) {
    throw new RefusalError(
      refusal("kicad_file_too_old", `${path.basename(file)} is in an older KiCad format (version ${v}); the local tools read KiCad 8 files and newer.`, `Open the project in KiCad 8 or newer and save it (that upgrades the file), then call the tool again.`, {
        file: path.basename(file),
        version: v,
      })
    );
  }
  return v;
}

export function failed(what: string, r: RunResult, cli: KicadCli): RefusalError {
  const said = (r.stderr || r.stdout).trim().split("\n").slice(-6).join("\n");
  const newer = /newer|future|unsupported/i.test(said);
  return new RefusalError(
    refusal(
      newer ? "kicad_file_too_new" : "kicad_cli_failed",
      newer ? `KiCad ${cli.version} here cannot read this project: it was saved by a newer KiCad.` : `kicad-cli could not ${what} (exit ${r.code}).`,
      newer ? "Install the KiCad version the project was saved with (or newer), then call the tool again." : "Open the project in KiCad to see the problem, fix it, then call the tool again.",
      { kicad: cli.version, output: said.slice(0, 2000) }
    )
  );
}

/** A DRC or ERC finding. `uuid` is the KiCad item's own id from the report: kept reports hold it, so compare can tell which item a finding names. */
export type Finding = { severity: string; type: string; message: string; where: Array<{ text: string; x?: number; y?: number; sheet?: string; uuid?: string }> };
export type CheckReport = {
  kind: "drc" | "erc";
  source: "kicad-cli";
  kicad: string;
  file: string;
  passed: boolean;
  counts: { errors: number; warnings: number; unconnected?: number; parity?: number };
  findings: Finding[];
  truncated: number;
};

const MAX_FINDINGS = 100;

type RawItem = { description?: unknown; pos?: { x?: unknown; y?: unknown }; uuid?: unknown };
type RawViolation = { description?: unknown; type?: unknown; severity?: unknown; items?: unknown };

function invalidReport(kind: "drc" | "erc", file: string, kicad: string): RefusalError {
  return new RefusalError(
    refusal("kicad_report_invalid", `KiCad ${kicad} did not provide a readable ${kind.toUpperCase()} report for ${file}.`, "No passing check was established. Open the project in KiCad and rerun the check; update this client if KiCad's report format has changed.", { kicad, file })
  );
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A missing or unfamiliar report must never turn into zero findings. */
function violations(value: unknown): value is RawViolation[] {
  return Array.isArray(value) && value.every((v) =>
    record(v) && typeof v.description === "string" && typeof v.type === "string" &&
    (v.severity === "error" || v.severity === "warning" || v.severity === "ignore") &&
    (v.items === undefined || (Array.isArray(v.items) && v.items.every((i) => record(i))))
  );
}

function finding(v: RawViolation, sheet?: string): Finding {
  const items = Array.isArray(v.items) ? (v.items as RawItem[]) : [];
  return {
    severity: String(v.severity ?? "error"),
    type: String(v.type ?? "unknown"),
    message: String(v.description ?? ""),
    where: items.map((i) => ({
      text: String(i.description ?? ""),
      ...(typeof i.pos?.x === "number" ? { x: i.pos.x } : {}),
      ...(typeof i.pos?.y === "number" ? { y: i.pos.y } : {}),
      ...(sheet ? { sheet } : {}),
      ...(typeof i.uuid === "string" && i.uuid ? { uuid: i.uuid } : {}),
    })),
  };
}

/** KiCad's DRC / ERC JSON report as findings, errors first. */
export function readReport(kind: "drc" | "erc", json: unknown, file: string, kicad: string, max = MAX_FINDINGS): CheckReport {
  if (!record(json)) throw invalidReport(kind, file, kicad);
  const j = json;
  const all: Finding[] = [];
  const counts: CheckReport["counts"] = { errors: 0, warnings: 0 };
  if (kind === "drc") {
    if (!violations(j.violations) || !violations(j.unconnected_items) || !violations(j.schematic_parity)) throw invalidReport(kind, file, kicad);
    const v = j.violations;
    const u = j.unconnected_items;
    const p = j.schematic_parity;
    all.push(...v.map((x) => finding(x)), ...u.map((x) => finding(x)), ...p.map((x) => finding(x)));
    counts.unconnected = u.length;
    counts.parity = p.length;
  } else {
    if (!Array.isArray(j.sheets)) throw invalidReport(kind, file, kicad);
    for (const s of j.sheets) {
      if (!record(s) || typeof s.path !== "string" || !violations(s.violations)) throw invalidReport(kind, file, kicad);
      for (const x of s.violations) all.push(finding(x, s.path));
    }
  }
  for (const f of all) {
    if (f.severity === "error") counts.errors++;
    else if (f.severity === "warning") counts.warnings++;
  }
  const rank = (s: string) => (s === "error" ? 0 : s === "warning" ? 1 : 2);
  all.sort((a, b) => rank(a.severity) - rank(b.severity));
  return { kind, source: "kicad-cli", kicad, file, passed: counts.errors === 0, counts, findings: all.slice(0, max), truncated: Math.max(0, all.length - max) };
}

/** Exit status and complete report validation both precede any success. */
export function readCheckResult(kind: "drc" | "erc", result: RunResult, text: string | null, file: string, cli: KicadCli, max = MAX_FINDINGS): CheckReport {
  // We do not request --exit-code-violations: findings are in the JSON and
  // successful DRC/ERC runs return zero even when they find violations.
  if (result.code !== 0 || text === null) throw failed(kind === "drc" ? "run DRC on the board" : "run ERC on the schematic", result, cli);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw invalidReport(kind, file, cli.version);
  }
  return readReport(kind, json, file, cli.version, max);
}

async function tmpDir(): Promise<string> {
  return fsp.mkdtemp(path.join(os.tmpdir(), "heypcb-kicad-"));
}

/** The kicad-cli arguments of one check: DRC with the schematic compared and the zones refilled (in memory only) when asked. */
export function checkArgs(kind: "drc" | "erc", out: string, file: string, opts: { refillZones?: boolean; schematicParity?: boolean } = {}): string[] {
  if (kind === "erc") return ["sch", "erc", "--format", "json", "--severity-all", "--units", "mm", "-o", out, file];
  return ["pcb", "drc", "--format", "json", "--severity-all", "--units", "mm", ...(opts.schematicParity ? ["--schematic-parity"] : []), ...(opts.refillZones ? ["--refill-zones"] : []), "-o", out, file];
}

export const LOCAL_EXPORT_KINDS = ["gerbers", "bom", "cpl", "step"] as const;
export type LocalExportKind = (typeof LOCAL_EXPORT_KINDS)[number];

/**
 * What one call's exports read once and share (export_local kind fab runs
 * its BOM and CPL side by side): the board's footprints, the schematic's
 * symbols and the BOM made, each kept as the promise of it, so an export
 * that asks for one while another export is making it waits for that one
 * instead of making its own.
 */
export type ExportShared = { board?: Promise<BoardParts>; sheet?: Promise<SheetParts>; bom?: Promise<BomDone> };

/** The project's files an export reads, and what it shares with the other exports of its call. */
type ExportProject = { board: string | null; schematic: string | null; shared?: ExportShared };

/** kicad-cli wrote a BOM or placement file other than the one asked for: nothing is made of it. */
function unreadable(what: string, err: unknown, cli: KicadCli): RefusalError {
  return new RefusalError(
    refusal("kicad_export_unreadable", `kicad-cli ${cli.version} wrote a ${what} this tool could not read (${(err as Error).message}), so nothing was saved.`, "Update @heypcb/mcp (KiCad's format may have changed), then call export_local again; meanwhile export the file in KiCad itself.", {
      kicad: cli.version,
    })
  );
}

function boardOf(file: string, shared: ExportShared): Promise<BoardParts> {
  return (shared.board ??= readBoard(file).then(boardParts));
}

/** The references the board marks Do Not Populate, sorted: kind fab's `boardDnp`, read from the footprints its exports read. */
export async function boardDnp(board: string, shared: ExportShared = {}): Promise<string[]> {
  return [...new Set((await boardOf(board, shared)).parts.filter((p) => p.dnp).map((p) => p.ref))].sort();
}

/**
 * Whether the board's Gerber plot settings use the drill/place file origin,
 * from the file's first 4 MiB (the settings come before any footprint): the
 * drill files never wait for a whole 70 MB board to be read.
 */
async function auxOriginOf(file: string): Promise<boolean> {
  const fh = await fsp.open(file, "r");
  try {
    const buf = Buffer.alloc(4 * 1024 * 1024);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const m = /\(pcbplotparams\b[\s\S]*?\(useauxorigin\s+([a-z]+)\s*\)/.exec(buf.subarray(0, bytesRead).toString("latin1"));
    return m !== null && (m[1] === "yes" || m[1] === "true");
  } finally {
    await fh.close();
  }
}

function sheetOf(schematic: string, shared: ExportShared): Promise<SheetParts> {
  return (shared.sheet ??= sheetParts(path.dirname(schematic), path.basename(schematic).replace(/\.kicad_sch$/i, "")));
}

/** BOM.csv made once a call (assembly.ts): kicad-cli's grouped BOM of the schematic's own part fields, finished with the board's flags. */
function makeBom(cli: KicadCli, files: ExportProject, signal: AbortSignal | undefined, shared: ExportShared): Promise<BomDone> {
  return (shared.bom ??= bomOf(cli, files, signal, shared));
}

async function bomOf(cli: KicadCli, files: ExportProject, signal: AbortSignal | undefined, shared: ExportShared): Promise<BomDone> {
  const schematic = files.schematic!;
  const sheet = await sheetOf(schematic, shared);
  const board = files.board ? await boardOf(files.board, shared) : null;
  const plan = bomPlan(sheet);
  // A temp folder of its own: the export that started it is not the only one waiting for it.
  const dir = await tmpDir();
  const raw = path.join(dir, "kicad-bom.csv");
  let text: string;
  try {
    const r = await runCli(cli, bomArgs(plan, raw, schematic), { signal, cwd: path.dirname(schematic), timeoutMs: 600_000 });
    if (r.code !== 0) throw failed("export bom", r, cli);
    text = await fsp.readFile(raw, "utf8").catch(() => {
      throw failed("export bom", { code: 0, stdout: "", stderr: "kicad-cli wrote no file" }, cli);
    });
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
  try {
    return finishBom(text, plan, sheet, board);
  } catch (err) {
    throw unreadable("BOM", err, cli);
  }
}

/**
 * Run one export into a fresh temp folder; returns the files made (for
 * gerbers: every Gerber and drill file, for the caller to zip) and, for the
 * BOM, the CPL and the drill files, what the answer says of them (`facts`).
 * The caller removes `dir`. The Gerbers are plotted with the board's own plot
 * settings, its plated and non-plated holes in separate Excellon files
 * (`--excellon-separate-th`, as HeyPCB's own order files and the factory's
 * KiCad guide have them: merged, plating is only an Excellon comment), in
 * the frame the plot settings use: their drill/place file origin when they
 * use it, so the drill files and the CPL line up with the Gerbers. `plot`
 * makes one of kind gerbers' two parts alone (the Gerbers, or the drill
 * files), for kind fab to run them side by side.
 */
export async function runExport(kind: LocalExportKind, files: ExportProject, signal?: AbortSignal, plot?: "gerbers" | "drill"): Promise<{ dir: string; files: string[]; kicad: string; facts?: Record<string, unknown> }> {
  const cli = await findKicadCli();
  const input = kind === "bom" ? files.schematic : files.board;
  if (!input) {
    throw new RefusalError(
      refusal("nothing_to_export", kind === "bom" ? "This project has no schematic (.kicad_sch) to make a BOM from." : "This project has no board (.kicad_pcb) yet.", kind === "bom" ? "Draw the schematic first." : "Make the board first (in KiCad, or update the PCB from the schematic).")
    );
  }
  await checkFileVersion(input);
  const shared = files.shared ?? {};
  const dir = await tmpDir();
  const run = async (args: string[]) => {
    const r = await runCli(cli, args, { signal, cwd: path.dirname(input), timeoutMs: 600_000 });
    if (r.code !== 0) throw failed(`export ${kind}`, r, cli);
  };
  try {
    let facts: Record<string, unknown> | undefined;
    if (kind === "gerbers") {
      if (plot !== "drill") await run(["pcb", "export", "gerbers", "--board-plot-params", "-o", dir + path.sep, input]);
      if (plot !== "gerbers") {
        const aux = await auxOriginOf(input);
        await run(["pcb", "export", "drill", "--format", "excellon", "--excellon-separate-th", ...(aux ? ["--drill-origin", "plot"] : []), "-o", dir + path.sep, input]);
        facts = { origin: aux ? "drillPlaceOrigin" : "absolute" };
      }
    } else if (kind === "bom") {
      const bom = await makeBom(cli, files, signal, shared);
      await fsp.writeFile(path.join(dir, "bom.csv"), bom.csv);
      facts = bom.facts;
    } else if (kind === "cpl") {
      const board = await boardOf(input, shared);
      // Only the parts BOM.csv lists are placed: kind cpl alone makes the BOM too, and keeps it to itself; kind fab's
      // CPL job waits for its BOM job's. Only finishing the placements needs it, so kicad-cli exports them meanwhile. A
      // schematic kicad-cli cannot make a BOM of leaves the placements held to the board's own flags, and said (kind
      // fab, whose BOM job then fails, refuses).
      const bomMade: Promise<{ bom: BomDone } | { err: unknown } | null> = files.schematic ? makeBom(cli, files, signal, shared).then((bom) => ({ bom }), (err: unknown) => ({ err })) : Promise.resolve(null);
      const raw = path.join(dir, "kicad-pos.csv");
      let text: string;
      try {
        await run(posArgs(raw, input, board.auxOrigin));
        text = await fsp.readFile(raw, "utf8").catch(() => {
          throw failed("export cpl", { code: 0, stdout: "", stderr: "kicad-cli wrote no file" }, cli);
        });
      } catch (err) {
        // The BOM's kicad-cli is let finish first: none of this call's runs outlives its answer (each writes the .kicad_prl).
        await bomMade;
        throw err;
      } finally {
        await fsp.rm(raw, { force: true });
      }
      const made = await bomMade;
      let bom: BomDone | null = null;
      let bomNotMade: string | null = null;
      if (made && "err" in made) {
        if (!(made.err instanceof RefusalError) || signal?.aborted) throw made.err;
        bomNotMade = made.err.refusal.error;
      } else if (made) bom = made.bom;
      const sheet = bom ? await sheetOf(files.schematic!, shared) : null;
      let cpl: CplDone;
      try {
        cpl = finishCpl(text, board, bom, sheet);
      } catch (err) {
        throw unreadable("placement file", err, cli);
      }
      await fsp.writeFile(path.join(dir, "cpl.csv"), cpl.csv);
      facts = { ...cpl.facts, ...(bomNotMade ? { bomNotMade } : {}) };
    } else {
      await run(["pcb", "export", "step", "--subst-models", "-o", path.join(dir, "board.step"), input]);
    }
    signal?.throwIfAborted();
    const made = (await fsp.readdir(dir)).sort();
    if (!made.length) throw failed(`export ${kind}`, { code: 0, stdout: "", stderr: "kicad-cli wrote no file" }, cli);
    return { dir, files: made, kicad: cli.version, ...(facts ? { facts } : {}) };
  } catch (err) {
    await fsp.rm(dir, { recursive: true, force: true });
    throw err;
  }
}
