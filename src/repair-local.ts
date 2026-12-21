/** Preview a targeted local repair and stage only explicitly selected edits.
 * Run KiCad in private scratch directories using the same project and custom
 * rules on both sides. No shell, network, schematic rewrite or board re-save. */
import { constants, promises as fs } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { findKicadCli, MIN_FILE_VERSION, readCheckResult, run, type KicadCli } from "./kicad-cli.ts";
import { locateProject } from "./kicad-files.ts";
import { applyPatches, proposals, type Issue, type Proposal, type ViaConflict } from "./repair-geometry.ts";
import { okResult, refusal, RefusalError } from "./refusal.ts";
import { resolveTargetDir } from "./safe-path.ts";
import { fileVersion } from "./sexpr.ts";
import { Workspace, type Workspaces } from "./workspace.ts";

const again = "Preview this operation again on the current project.";
function stop(code: string, error: string, fix = again, details: Record<string, unknown> = {}): never {
  throw new RefusalError(refusal(code, error, fix, { written: false, ...details }));
}
type Location = { root: string; stem: string };
export type Context = { home?: string; cwd?: string; protectedDirs: string[]; workspaces: Workspaces };
type Snapshot = { text: string; project: Buffer; rules?: Buffer; revision: string; mode: number };
export type Inspection = { issues: Issue[]; errors: number; warnings: number; opens: number };
type Plan = { before: Inspection; candidates: Proposal[] };
const maxCandidates = 64;
const boardFile = (loc: Location) => path.join(loc.root, loc.stem + ".kicad_pcb");

async function input(file: string, optional = false) {
  const st = await fs.lstat(file).catch(err => {
    if (optional && err.code === "ENOENT") return null;
    stop("repair_input_missing", "Cannot read " + path.basename(file), "Provide the board and its matching .kicad_pro and any project rules.");
  });
  if (!st) return;
  if (!st.isFile() || st.nlink !== 1 || st.size > 128 * 1024 * 1024)
    stop("repair_input_invalid", "Expected an ordinary, unlinked file up to 128 MiB.", "Use a complete local copy of the project.");
  const f = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const actual = await f.stat();
    if (st.ino !== actual.ino || st.dev !== actual.dev) stop("repair_stale", "A project file changed while opening it.");
    return { data: await f.readFile(), mode: actual.mode & 0o777 };
  } finally {
    await f.close();
  }
}
async function snapshot(loc: Location, cli: KicadCli): Promise<Snapshot> {
  if (await fs.realpath(loc.root) !== loc.root) stop("repair_stale", "The project directory changed.");
  const base = path.join(loc.root, loc.stem);
  const board = (await input(boardFile(loc)))!;
  const project = (await input(base + ".kicad_pro"))!.data;
  const rules = (await input(base + ".kicad_dru", true))?.data;
  const settings = JSON.parse(project.toString("utf8"))?.board?.design_settings;
  if (!settings || typeof settings !== "object" || Array.isArray(settings))
    stop("repair_input_invalid", "The KiCad project has no board design settings.", "Restore the matching .kicad_pro.");
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(board.data);
  if ((fileVersion(text) ?? 0) < MIN_FILE_VERSION.kicad_pcb)
    stop("kicad_file_too_old", "Repair needs a KiCad 8 or newer PCB.", "Upgrade a copy of this project in KiCad.");
  const revision = createHash("sha256").update(JSON.stringify([loc.root, loc.stem, cli.version, board.mode,
    ...[board.data, project, rules].map(bytes => bytes && createHash("sha256").update(bytes).digest("hex"))
  ])).digest("hex");
  return { text, project, rules, revision, mode: board.mode };
}

// KiCad reports a sample of the copper for whole-net length checks.
// Refill can change the sample UUIDs. Match only known English rule forms
// by the complete rule and nets, and reject any increase in violation.
export function readIssue(v: {
  type: string; severity: string; description?: string; items?: { uuid?: string; description?: string }[];
}): Issue {
  const items = v.items ?? [];
  const issue: Issue = { type: v.type, severity: v.severity,
    ids: items.map(i => i.uuid).filter((id): id is string => !!id && typeof id === "string").sort() };
  if (v.type === "length_out_of_range" || v.type === "diff_pair_uncoupled_length_too_long") {
    const match = /^(.*(min|max)(?:imum)? (?:uncoupled )?length ([0-9.]+) mm); actual ([0-9.]+) mm\)$/.exec(v.description ?? "");
    const nets = items.map(({ description = "" }) =>
      /^(?:Via|Track(?: \(arc\))?) \[(.+)\] on /.exec(description)?.[1] ??
      /^(?:PTH )?Pad \S+ \[(.+)\] of \S+(?: on |$)/.exec(description)?.[1] ?? "");
    if (match && nets.length && nets.every(Boolean)) {
      const excess = (Number(match[4]) - Number(match[3])) * (match[2] === "min" ? -1 : 1);
      if (excess > 0) issue.aggregate = { rule: match[1], nets: [...new Set(nets)].sort(), excess };
    }
  }
  return issue;
}

export async function inspect(cli: KicadCli, stem: string, files: Snapshot, signal?: AbortSignal, refill = true): Promise<Inspection> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "heypcb-repair-"));
  try {
    const file = path.join(dir, stem + ".kicad_pcb"), out = path.join(dir, "report.json");
    await fs.writeFile(file, files.text);
    await fs.writeFile(path.join(dir, stem + ".kicad_pro"), files.project);
    if (files.rules) await fs.writeFile(path.join(dir, stem + ".kicad_dru"), files.rules);
    const result = await run(cli.bin, ["pcb", "drc", ...(refill ? ["--refill-zones"] : []), "--all-track-errors", "--format", "json", "--severity-all", "--units", "mm", "-o", out, file], { signal, cwd: dir });
    const text = await fs.readFile(out, "utf8").catch(() => null);
    const check = readCheckResult("drc", result, text, path.basename(file), cli);
    // check.findings is capped for display. The guard needs every row and its item IDs.
    const raw = JSON.parse(text!);
    const issues: Issue[] = [...raw.violations, ...raw.unconnected_items, ...raw.schematic_parity]
      .filter(v => v.severity !== "ignore")
      .map(readIssue);
    return { issues, errors: check.counts.errors, warnings: check.counts.warnings, opens: check.counts.unconnected! };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function counts({ errors, warnings, opens }: Inspection) {
  return { errors, warnings, opens };
}
function signature(f: Issue) {
  return JSON.stringify([f.severity, f.type, f.aggregate ? [f.aggregate.rule, f.aggregate.nets] : f.ids]);
}
export function improves(before: Inspection, after: Inspection, edits: Pick<Proposal, "kind" | "geometry" | "evidence">[]): boolean {
  if (!edits.length || after.errors > before.errors || after.opens > before.opens || after.warnings > before.warnings) return false;
  // An overlapping cap already conducts. Only this explicitly identified
  // geometry repair may pass without reducing the DRC error count.
  if (after.errors === before.errors && !edits.every(e =>
    e.kind === "trace_end" && e.geometry && !e.evidence.length)) return false;
  const prior = new Map<string, number[]>();
  const remaining = new Set<string>();
  for (const issue of before.issues) {
    const k = signature(issue);
    const rows = prior.get(k) ?? [];
    rows.push(issue.aggregate?.excess ?? 0);
    prior.set(k, rows);
  }
  for (const rows of prior.values()) rows.sort((a, b) => a - b);
  for (const issue of after.issues) {
    const k = signature(issue);
    const rows = prior.get(k);
    if (!rows?.length) return false;
    const excess = issue.aggregate?.excess ?? 0;
    if (excess === 0) rows.pop();
    else {
      const idx = rows.findIndex(old => old >= excess);
      if (idx < 0) return false;
      rows.splice(idx, 1);
    }
    remaining.add(k);
  }
  return edits.every(e => e.evidence.every(issue => !remaining.has(signature(issue))));
}

type Staged = { edits: Proposal[]; text: string; after: Inspection };

/** Start with the complete selection. On an explicit opt-in, bisect refused
 * groups and keep only a verified combination. Every probe starts from the
 * original bytes, so offsets never drift. A failed CLI call aborts the whole
 * operation. Only the caller can commit, once, after the final check. */
export async function stageRepairs(original: string, before: Inspection, selected: Proposal[],
  allowPartial: boolean, check: (text: string) => Promise<Inspection>) {
  let checks = 0;
  let last: Inspection = before;
  let accepted: Staged | undefined;
  const deadline = Date.now() + 40_000;
  const budget = () => checks < 13 && Date.now() < deadline;
  const pending = [selected];
  const rejected = new Set<string>();
  while (pending.length && (!checks || budget())) {
    const group = pending.shift()!;
    const edits: Proposal[] = [...(accepted?.edits ?? []), ...group];
    // Accepting the left half can make the next trial identical to its
    // rejected parent. Do not retry it or depend on nondeterministic DRC.
    const key = edits.map(e => e.id).join(",");
    if (!rejected.has(key)) {
      const text = applyPatches(original, edits.flatMap(c => c.patches));
      last = await check(text);
      checks++;
      if (improves(before, last, edits)) {
        accepted = { edits, text, after: last };
        continue;
      }
      rejected.add(key);
    }
    if (allowPartial && group.length > 1) {
      const middle = Math.ceil(group.length / 2);
      pending.unshift(group.slice(0, middle), group.slice(middle));
    }
  }
  const deferred = selected.filter(c => !accepted?.edits.includes(c)).map(c => c.id);
  return { accepted, checks, deferred, budgetReached: pending.length > 0, last };
}

// Only remember previews in this process. Every use requires the same full
// project fingerprint. No input board, model output or user-supplied patches.
const plans = new Map<string, Plan>();
async function commit(loc: Location, cli: KicadCli, initial: Snapshot, updated: string, signal?: AbortSignal) {
  const file = boardFile(loc);
  const id = randomUUID();
  const backup = path.join(loc.root, ".heypcb-" + id + ".kicad_pcb.bak");
  const pending = path.join(loc.root, ".heypcb-" + id + ".tmp");
  const lock = file + ".heypcb-repair.lock";
  const exclusive = await fs.open(lock, "wx", 0o600).catch(() =>
    stop("repair_busy", "Cannot lock this board for a repair.", "Check folder permissions and whether another repair holds " + lock + "."));
  let backedUp = false, committed = false;
  try {
    await fs.access(file, constants.W_OK);
    await fs.writeFile(pending, updated, { flag: "wx", mode: initial.mode });
    await fs.writeFile(backup, initial.text, { flag: "wx", mode: 0o600 });
    backedUp = true;
    const current = await snapshot(loc, cli);
    if (initial.revision !== current.revision) stop("repair_stale", "The project changed during verification.");
    for (const name of ["~" + path.basename(file) + ".lck", "~" + loc.stem + ".kicad_pro.lck"]) {
      const open = await fs.lstat(path.join(loc.root, name)).catch(err => { if (err.code !== "ENOENT") throw err; });
      if (open) stop("repair_busy", "KiCad has this project open.", "Save and close the board in KiCad before applying.");
    }
    signal?.throwIfAborted();
    await fs.rename(pending, file);
    committed = true;
    return backup;
  } finally {
    if (backedUp && !committed) await fs.unlink(backup).catch(() => {});
    await exclusive.close().catch(() => {});
    await Promise.all([pending, lock].map(f => fs.unlink(f).catch(() => {})));
  }
}

// Both local writers bind approval to the board, project, rules and KiCad
// version. Serialize the final re-read, backup and atomic swap identically.
export async function prepareLocalEdit(ctx: Context, input: string) {
  const loc = await locateProject(input, ctx.home);
  loc.root = await resolveTargetDir(loc.root, ctx);
  const cli = await findKicadCli();
  if (cli.major < 10) stop("kicad_too_old", "Local edits need KiCad 10.", "Install KiCad 10.");
  const files = await snapshot(loc, cli);
  return { loc, cli, files };
}

export async function saveLocalEdit(ctx: Context, loc: Location, cli: KicadCli, files: Snapshot, text: string, signal?: AbortSignal): Promise<string> {
  const ws = await Workspace.load(loc.root);
  const write = () => commit(loc, cli, files, text, signal);
  return ws ? (await ctx.workspaces.held(ws)).lock.run(write) : write();
}

export async function repairLocal(ctx: Context, args: Record<string, unknown>, signal?: AbortSignal) {
  if (typeof args.path !== "string" || !args.path.trim() ||
      Object.keys(args).some(k => !["path", "applyRevision", "ids", "allowPartial"].includes(k)))
    stop("bad_arguments", "Expected a KiCad project path and optional applyRevision with ids.");
  const apply = args.applyRevision !== undefined || args.ids !== undefined;
  if (args.allowPartial !== undefined && (!apply || typeof args.allowPartial !== "boolean"))
    stop("bad_arguments", "allowPartial must be a boolean and is only valid on apply.");
  if (apply && (typeof args.applyRevision !== "string" || !/^[a-f0-9]{64}$/.test(args.applyRevision) ||
      !Array.isArray(args.ids) || !args.ids.length || args.ids.length > maxCandidates ||
      args.ids.some(id => typeof id !== "string" || !/^[a-f0-9]{16}$/.test(id)) || new Set(args.ids).size !== args.ids.length))
    stop("bad_arguments", "Applying needs a preview revision and distinct candidate IDs.");
  try {
    const { loc, cli, files } = await prepareLocalEdit(ctx, args.path);
    const { revision } = files;
    if (!apply) {
      const before = await inspect(cli, loc.stem, files, signal);
      const viaConflicts: ViaConflict[] = [];
      const found = proposals(files.text, before.issues, viaConflicts);
      // Keep inferred repairs separate. Existing clients may approve every
      // DRC candidate. That must never also select a geometry-only edit.
      const candidates = found.slice(0, maxCandidates);
      const visible = candidates.map(({ patches, ...row }) => row);
      plans.delete(revision);
      if (plans.size >= 8) plans.delete(plans.keys().next().value!);
      if (candidates.length) plans.set(revision, { before, candidates });
      return okResult({ written: false, revision, kicad: cli.version, refilledZones: true,
        before: counts(before), candidates: visible.filter(row => !row.geometry),
        geometryReview: visible.filter(row => row.geometry),
        moreCandidates: found.length - candidates.length, viaConflicts,
        note: "Check geometryReview separately. These overlaps can be intentional and have no reported open. Include their IDs only after checking the intended bend. Review competing via styles. Pass revision as applyRevision and chosen ids. Set allowPartial to true to salvage verified subsets if the whole batch fails." });
    }
    const plan = plans.get(revision);
    if (revision !== args.applyRevision || !plan) stop("repair_stale", "The board, rules or preview changed or expired.");
    const ids = new Set(args.ids as string[]);
    const selected = plan.candidates.filter(c => ids.has(c.id));
    if (selected.length !== ids.size) stop("bad_arguments", "An ID is not in this preview.");
    const stage = await stageRepairs(files.text, plan.before, selected, args.allowPartial === true,
      text => inspect(cli, loc.stem, { ...files, text }, signal));
    const summary = { before: counts(plan.before), after: counts(stage.accepted?.after ?? stage.last),
      kicad: cli.version, refilledZones: true, checks: stage.checks, deferred: stage.deferred, budgetReached: stage.budgetReached };
    if (!stage.accepted)
      stop("repair_rejected", "No verified repair could be written.", "Review the geometry or try a smaller selection.", summary);
    const { edits, text } = stage.accepted;
    const backup = await saveLocalEdit(ctx, loc, cli, files, text, signal);
    plans.delete(revision);
    return okResult({ ...summary, written: true, backup, applied: edits.map(c => c.id), partial: !!stage.deferred.length, file: boardFile(loc),
      sha256: createHash("sha256").update(text).digest("hex"),
      note: stage.deferred.length
        ? "Only the applied IDs were written. Preview again before considering deferred repairs."
        : "Verified with local PCB DRC. Review design intent and any remaining findings. Reload the board in KiCad." });
  } catch (err) {
    if (err instanceof RefusalError) throw err;
    if (signal?.aborted) throw err;
    stop("repair_failed", "Could not read, stage or verify the local repair.", "Check file permissions, KiCad project settings and valid board syntax.");
  }
}
