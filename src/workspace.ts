/**
 * A bound workspace: a KiCad project folder on this computer tied to ONE
 * HeyPCB project, which shadows it. HeyPCB's tools keep running on the
 * server; this module keeps the two copies in step around each call:
 *
 * - push, before a call: the tracked files (the set `upload_project` sends
 *   for a KiCad project, see kicad-files.ts) whose bytes changed here since
 *   the last sync go up in one `PUT /v1/projects/{id}/files` that names the
 *   revision they were based on. If HeyPCB's copy moved on meanwhile (an
 *   edit on the web) the server answers 409 and nothing is overwritten on
 *   either side (`workspace_conflict`).
 * - pull, after a call that changed the design: the files whose hash on
 *   HeyPCB differs from the one last synced come down. The file here is
 *   copied to `.heypcb/backup/<revision>/` first and replaced atomically
 *   (temp file + rename). A file that was ALSO changed here since the push —
 *   saved in KiCad while the call ran — is never overwritten: HeyPCB's
 *   version is written beside it as `<file>.heypcb-new` and further syncs
 *   stop until the conflict is resolved (`open_kicad_project` with
 *   `on_conflict`).
 *
 * State lives in `<project>/.heypcb/workspace.json`. For each file it keeps
 * two hashes — the bytes here and the bytes on HeyPCB at the last sync —
 * because the server may store a file normalised; comparing each side with
 * its own last-seen hash never mistakes that for an edit.
 *
 * The current file API:
 *   GET /v1/projects/{id}/files/manifest → { ok, revision, files }
 *   GET /v1/projects/{id}/files/{path} → file bytes
 *   PUT /v1/projects/{id}/files → multipart zip + manifest + mode=replace
 * A complete snapshot preserves unchanged files; baseRevision guards it.
 */
import { createHash, randomUUID } from "node:crypto";
import { promises as fsp } from "node:fs";
import path from "node:path";
import type { Auth } from "./auth.ts";
import type { Config } from "./config.ts";
import { anySignal, networkRefusal, responseRefusal } from "./http.ts";
import { collectProject, MAX_PROJECT_BYTES } from "./kicad-files.ts";
import { refusal, RefusalError, type Refusal } from "./refusal.ts";
import { pathInside, writeInside } from "./safe-path.ts";
import { buildZip } from "./zip.ts";

export const WORKSPACE_DIR = ".heypcb";
export const WORKSPACE_FILE = "workspace.json";
export const NEW_SUFFIX = ".heypcb-new";
const INDEX_LOCK_STALE_MS = 30_000;
const INDEX_LOCK_WAIT_MS = 35_000;

export type FileRecord = { local: string; remote: string };

export type WorkspaceState = {
  version: 1;
  projectId: string;
  apiBase: string;
  /** The KiCad project's file stem: `<stem>.kicad_pro`. */
  stem: string;
  /** HeyPCB's revision at the last sync. */
  revision: string | null;
  files: Record<string, FileRecord>;
  /** Files with a `<file>.heypcb-new` beside them, waiting to be resolved. */
  conflicts: string[];
  boundAt: string;
  pendingSync?: { key: string; signature: string };
};

export type ApiContext = { config: Config; auth: Auth };

function sha256(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Run one task at a time per workspace: a pull must never interleave with another call's push. */
class Lock {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.catch(() => {});
    return next;
  }
}

export class Workspace {
  readonly root: string;
  state: WorkspaceState;
  readonly lock = new Lock();
  /** Set once the folder is unbound or bound to another project: a call still holding this object must not sync it. */
  closed = false;

  constructor(root: string, state: WorkspaceState) {
    this.root = root;
    this.state = state;
  }

  get dir(): string {
    return path.join(this.root, WORKSPACE_DIR);
  }

  static file(root: string): string {
    return path.join(root, WORKSPACE_DIR, WORKSPACE_FILE);
  }

  /** The binding in `root`, or null for a missing file. An unreadable binding is a refusal. */
  static async load(root: string): Promise<Workspace | null> {
    let text: string;
    try {
      text = await fsp.readFile(await pathInside(root, `${WORKSPACE_DIR}/${WORKSPACE_FILE}`), "utf8");
    } catch (err) {
      if (err instanceof RefusalError) throw err;
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new RefusalError(
        refusal(
          "workspace_unreadable",
          `HeyPCB could not read ${path.join(WORKSPACE_DIR, WORKSPACE_FILE)} in ${root} (${(err as NodeJS.ErrnoException).code ?? (err as Error).message}).`,
          "Check the workspace file and folder permissions, or resolve the reported filesystem error, then call open_kicad_project again."
        )
      );
    }
    let s: WorkspaceState;
    try {
      s = JSON.parse(text);
    } catch {
      s = {} as WorkspaceState;
    }
    if (s?.version !== 1 || typeof s.projectId !== "string" || !s.projectId || typeof s.apiBase !== "string" || typeof s.stem !== "string" || !safeRel(s.stem) || s.stem.includes("/") || !s.files || typeof s.files !== "object" || Array.isArray(s.files)
      || Object.entries(s.files).some(([rel, f]) => !safeRel(rel) || !f || typeof f.local !== "string" || typeof f.remote !== "string")
      || (s.conflicts !== undefined && (!Array.isArray(s.conflicts) || s.conflicts.some((rel) => typeof rel !== "string" || !safeRel(rel))))
      || (s.pendingSync !== undefined && (!s.pendingSync || typeof s.pendingSync.key !== "string" || typeof s.pendingSync.signature !== "string"))) {
      throw new RefusalError(
        refusal("workspace_unreadable", `${path.join(WORKSPACE_DIR, WORKSPACE_FILE)} in ${root} is not a HeyPCB workspace file this version reads.`, "Call open_kicad_project again with `rebind: true` to bind the folder afresh (it uploads the project as a new HeyPCB project).")
      );
    }
    s.conflicts = Array.isArray(s.conflicts) ? s.conflicts : [];
    return new Workspace(root, s);
  }

  /** Refuses once the folder was unbound, or bound to another project, while a call held this Workspace: that call stops syncing it. */
  async assertBound(): Promise<void> {
    const now = this.closed ? null : await Workspace.load(this.root);
    if (now && now.state.projectId === this.state.projectId && now.state.apiBase === this.state.apiBase) return;
    this.closed = true;
    throw new RefusalError(
      refusal(
        "workspace_unbound",
        `${this.root} was unbound, or bound to another project, while this call was syncing it, so nothing more was synced there.`,
        "Nothing on HeyPCB was undone. Later calls with this project run on HeyPCB without syncing this folder."
      )
    );
  }

  /** Write the binding. Only open_kicad_project makes a new one (`create`): a sync never brings back one that was removed or replaced while it ran. */
  async save(opts: { create?: boolean } = {}): Promise<void> {
    if (!opts.create) await this.assertBound();
    await writeInside(this.root, `${WORKSPACE_DIR}/${WORKSPACE_FILE}`, Buffer.from(JSON.stringify(this.state, null, 2) + "\n"));
  }

  abs(rel: string): string {
    if (!safeRel(rel)) throw new RefusalError(refusal("unsafe_path", "A tracked workspace path is not project-relative.", "Nothing was changed; reopen a valid KiCad project."));
    return path.join(this.root, ...rel.split("/"));
  }
}

/** Whether two paths are one folder, however each is spelled (a link, /var and /private/var, another case). */
async function sameFolder(a: string, b: string): Promise<boolean> {
  if (a === b) return true;
  try {
    const [x, y] = await Promise.all([fsp.stat(a, { bigint: true }), fsp.stat(b, { bigint: true })]);
    return x.dev === y.dev && x.ino === y.ino;
  } catch {
    return false;
  }
}

/** `.heypcb/` in the project's .gitignore when the folder is inside a git work tree. */
export async function ignoreInGit(root: string): Promise<boolean> {
  let dir = root;
  for (;;) {
    try {
      await fsp.lstat(path.join(dir, ".git"));
      break;
    } catch {
      const up = path.dirname(dir);
      if (up === dir) return false;
      dir = up;
    }
  }
  const file = await pathInside(root, ".gitignore");
  const text = await fsp.readFile(file, "utf8").catch(() => "");
  if (text.split(/\r?\n/).some((l) => /^\/?\.heypcb\/?$/.test(l.trim()))) return false;
  await writeInside(root, ".gitignore", Buffer.from((text && !text.endsWith("\n") ? text + "\n" : text) + `${WORKSPACE_DIR}/\n`));
  return true;
}

export type RemoteFile = { path: string; sha256: string; bytes?: number };
export type Listing = { revision: string; files: RemoteFile[] };

/** Compare every path and digest. Keep the reply bounded even for a large project. */
export function fileDifferences(listing: Listing | null, files: RemoteFile[]) {
  const hashes = new Map(listing?.files.map((f) => [f.path, f.sha256]));
  const changed: string[] = [];
  const missingOnline: string[] = [];
  for (const file of files) {
    const hash = hashes.get(file.path);
    if (hash === undefined) missingOnline.push(file.path);
    else if (hash !== file.sha256) changed.push(file.path);
    hashes.delete(file.path);
  }
  if (!changed.length && !missingOnline.length && !hashes.size) return null;
  const summary = (paths: string[]) => ({ count: paths.length, paths: paths.slice(0, 10) });
  return { matched: files.length - changed.length - missingOnline.length,
    changed: summary(changed), missingOnline: summary(missingOnline), onlyOnline: summary([...hashes.keys()]) };
}

function listingOf(body: unknown): Listing | null {
  const b = body as { revision?: unknown; files?: unknown } | null;
  if (!b || typeof b.revision !== "string" || !Array.isArray(b.files)) return null;
  if (b.files.some((f) => !f || typeof f.path !== "string" || !safeRel(f.path) || typeof f.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(f.sha256))) return null;
  if (new Set(b.files.map((f) => f.path)).size !== b.files.length) return null;
  return { revision: b.revision, files: b.files as RemoteFile[] };
}

/** The REST half of the file API. Every failure is a RefusalError. */
export class FileApi {
  constructor(private readonly ctx: ApiContext) {}

  private url(id: string, tail = ""): string {
    return `${this.ctx.config.apiBase}/v1/projects/${encodeURIComponent(id)}/files${tail}`;
  }

  private async fetch(url: string, init: RequestInit, what: string, signal?: AbortSignal, ms = 120_000): Promise<Response> {
    try {
      return await this.ctx.auth.fetch(url, { ...init, signal: signal ? anySignal(signal, ms) : AbortSignal.timeout(ms) });
    } catch (err) {
      if (err instanceof RefusalError || signal?.aborted) throw err;
      throw new RefusalError(networkRefusal(err, what));
    }
  }

  /** Only a confirmed, empty first-sync target has no revision. */
  async inspect(id: string, signal?: AbortSignal): Promise<Listing | null> {
    const res = await this.fetch(this.url(id, "/manifest"), { headers: { accept: "application/json" } }, "the project's file list", signal);
    if (!res.ok) throw new RefusalError(await responseRefusal(res, "the project's file list", { idempotent: true }));
    const body = await res.json().catch(() => null);
    if (body?.ok === true && body.revision === null && Array.isArray(body.files) && body.files.length === 0) return null;
    const listing = listingOf(body);
    if (!listing) throw new RefusalError(refusal("bad_answer", "HeyPCB answered the file list in a shape this version does not read.", "Update with `npx -y @heypcb/mcp@latest`, then call the tool again."));
    return listing;
  }

  async list(id: string, signal?: AbortSignal): Promise<Listing> {
    const listing = await this.inspect(id, signal);
    if (!listing) throw new RefusalError(refusal("empty_project", "This project has no synced files yet.", "Check the project id and the first upload before syncing."));
    return listing;
  }

  async download(id: string, rel: string, signal?: AbortSignal): Promise<Buffer> {
    if (!safeRel(rel)) throw new RefusalError(refusal("unsafe_path", "The file path is not project-relative.", "Read a path from the project's manifest."));
    const res = await this.fetch(this.url(id, `/${rel.split("/").map(encodeURIComponent).join("/")}`), { headers: { accept: "*/*" } }, `${rel}`, signal, 300_000);
    if (!res.ok) throw new RefusalError(await responseRefusal(res, `the file ${rel}`, { idempotent: true }));
    return Buffer.from(await res.arrayBuffer());
  }

  /** Upload changed files and deletions against `baseRevision`. A 409 comes back as `conflict`, not thrown. */
  async put(id: string, baseRevision: string | null, files: Array<{ path: string; data: Buffer; sha256: string }>, del: string[], signal?: AbortSignal, key: string = randomUUID()): Promise<{ conflict: false; listing: Listing; adopted?: boolean } | { conflict: true; revision: string | null }> {
    const board = files.filter((f) => f.path.endsWith(".kicad_pcb") && !f.path.includes("/"));
    if (board.length > 1) throw new RefusalError(refusal("no_single_board", "A sync needs at most one board file.", "Keep a single board in the project folder before syncing."));
    const form = new FormData();
    form.set("manifest", JSON.stringify({ baseRevision, board: board.length === 1 ? { path: board[0].path, sha256: board[0].sha256, source: "disk" } : null, files: files.map((f) => ({ path: f.path, sha256: f.sha256 })), kicadVersion: null }));
    form.set("mode", "replace");
    const zip = buildZip(files);
    if (zip.length > MAX_PROJECT_BYTES) throw new RefusalError(refusal("project_too_large", "The project ZIP exceeds 50 MiB.", "Exclude unneeded files with .heypcbignore before uploading.", { zipBytes: zip.length }));
    form.set("file", new Blob([new Uint8Array(zip)], { type: "application/zip" }), "project.zip");
    const recover = async (): Promise<{ conflict: false; listing: Listing }> => {
      const seen = await this.list(id, signal).catch(() => null);
      if (seen && !fileDifferences(seen, files) && del.every((p) => !seen.files.some((f) => f.path === p))) return { conflict: false, listing: seen };
      throw new RefusalError(refusal("write_outcome_unknown", "The sync reply was lost; the project may already have changed on HeyPCB.", "Do not upload again blindly. Read the project's manifest and resolve which copy to keep first.", { written: null, retryable: false, project: id, idempotencyKey: key }));
    };
    let res: Response;
    try {
      res = await this.ctx.auth.fetch(this.url(id), { method: "PUT", headers: { accept: "application/json", "idempotency-key": key }, body: form, signal: signal ? anySignal(signal, 300_000) : AbortSignal.timeout(300_000) });
    } catch (err) {
      if (err instanceof RefusalError) throw err;
      return recover();
    }
    if (res.status === 409) {
      const b = (await res.json().catch(() => null)) as { revision?: unknown } | null;
      const r = b as { revision?: unknown; serverRevision?: unknown };
      return { conflict: true, revision: typeof r?.serverRevision === "string" ? r.serverRevision : typeof r?.revision === "string" ? r.revision : null };
    }
    if (!res.ok) {
      const said = await res.clone().json().catch(() => null) as { written?: unknown } | null;
      if (res.status >= 500 && said?.written !== false) return recover();
      throw new RefusalError(await responseRefusal(res, "the upload of your changes"));
    }
    // A sync response names its revision, not a file list. Read back the
    // actual manifest, including any normalization, before recording a base.
    const body = await res.json().catch(() => null) as { revision?: unknown; adopted?: { ok?: unknown } } | null;
    const listing = await this.list(id, signal).catch(() => null);
    if (!listing || typeof body?.revision !== "string" || listing.revision !== body.revision) return recover();
    return { conflict: false, listing, ...(typeof body.adopted?.ok === "boolean" ? { adopted: body.adopted.ok } : {}) };
  }
}

/** A server path that is safe to write under the project: relative, no `..`, not into .heypcb/ or .git/. */
export function safeRel(rel: string): boolean {
  if (!rel || rel.length > 1024 || /[\x00-\x1f\x7f\\]/.test(rel) || rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) return false;
  const parts = rel.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) return false;
  return parts[0] !== WORKSPACE_DIR && parts[0] !== ".git";
}

async function readIfFile(p: string): Promise<Buffer | null> {
  try {
    const st = await fsp.lstat(p);
    if (!st.isFile()) throw new RefusalError(refusal("workspace_unreadable", "A tracked workspace file is not a regular file.", "Keep regular project files in the workspace; nothing was replaced."));
    return await fsp.readFile(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return null;
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await fsp.lstat(p);
    return true;
  } catch {
    return false;
  }
}

/** KiCad holds `~<name>.lck` beside a file it has open. */
async function openInKicad(abs: string): Promise<boolean> {
  return exists(path.join(path.dirname(abs), `~${path.basename(abs)}.lck`));
}

function backupName(revision: string | null): string {
  return (revision ?? "unsynced").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 100) || "unsynced";
}

function conflictRefusal(ws: Workspace, what: string): Refusal {
  return refusal(
    "workspace_conflict",
    what,
    "Ask the user which copy to keep, then call open_kicad_project with this `path` and `on_conflict`: \"take_heypcb\" (HeyPCB's copy replaces the files here; they are backed up in .heypcb/backup/ first) or \"keep_local\" (the files here replace HeyPCB's).",
    { path: ws.root, conflicts: ws.state.conflicts }
  );
}

export type PushResult = { pushed: string[]; deleted: string[] };
export type PullResult = { changed: string[]; deleted: string[]; conflicts: string[]; openInKicad: string[]; kept: string[]; backup: string | null };

/** Send the files changed here. `force`: against HeyPCB's current revision, whatever changed there (keep_local). */
export async function push(ws: Workspace, api: FileApi, opts: { force?: boolean; signal?: AbortSignal } = {}): Promise<PushResult> {
  if (!opts.force && ws.state.conflicts.length) {
    throw new RefusalError(conflictRefusal(ws, `HeyPCB changed ${ws.state.conflicts.join(", ")} while the copy here changed too, so syncing waits until one of them is chosen (HeyPCB's copy is beside each as ${NEW_SUFFIX}).`));
  }
  const col = await collectProject(ws.root, ws.state.stem);
  const local = new Map(col.files.map((f) => [f.path, f]));
  const put = col.files.filter((f) => ws.state.files[f.path]?.local !== f.sha256);
  const del: string[] = [];
  for (const rel of Object.keys(ws.state.files)) if (!local.has(rel) && !(await exists(ws.abs(rel)))) del.push(rel);
  if (!put.length && !del.length && !opts.force) return { pushed: [], deleted: [] };
  const latest = opts.force ? await api.list(ws.state.projectId, opts.signal) : null;
  const base = latest ? latest.revision : ws.state.revision;
  // The current endpoint replaces a complete snapshot. In an explicit
  // keep-local resolution only locally changed files win; preserve other
  // web changes while constructing that complete snapshot.
  let sentFiles: Array<{ path: string; data: Buffer; sha256: string }> = col.files;
  if (latest) {
    const changed = new Set(put.map((f) => f.path));
    const merged = new Map<string, { path: string; data: Buffer; sha256: string }>(put.map((f) => [f.path, f]));
    for (const f of latest.files) if (!changed.has(f.path) && !del.includes(f.path)) {
      const data = await api.download(ws.state.projectId, f.path, opts.signal);
      if (sha256(data) !== f.sha256) throw new RefusalError(refusal("download_corrupt", "A sync source changed while it was downloaded.", "Read the project again before syncing.", { retryable: true }));
      merged.set(f.path, { path: f.path, data, sha256: f.sha256 });
    }
    sentFiles = [...merged.values()];
  }
  const signature = sha256(Buffer.from(JSON.stringify({ base, files: sentFiles.map((f) => [f.path, f.sha256]), del })));
  if (ws.state.pendingSync?.signature !== signature) ws.state.pendingSync = { key: randomUUID(), signature };
  await ws.save();
  const r = await api.put(ws.state.projectId, base, sentFiles, del, opts.signal, ws.state.pendingSync.key);
  if (r.conflict) {
    throw new RefusalError(conflictRefusal(ws, `HeyPCB's copy of this project changed (revision ${r.revision ?? "?"}) since this folder last synced (${ws.state.revision ?? "?"}), and files here changed too: ${[...put.map((f) => f.path), ...del].join(", ")}. Nothing was overwritten.`));
  }
  delete ws.state.pendingSync;
  const remote = new Map(r.listing.files.map((f) => [f.path, f.sha256]));
  for (const f of put) ws.state.files[f.path] = { local: f.sha256, remote: remote.get(f.path) ?? f.sha256 };
  for (const rel of del) delete ws.state.files[rel];
  ws.state.revision = r.listing.revision;
  await ws.save();
  return { pushed: put.map((f) => f.path), deleted: del };
}

/**
 * Bring HeyPCB's changes here. `knownRevision`: the revision a tool result
 * reported; when it is the one already synced, nothing is asked. `full`:
 * compare every file even when the revision is the synced one (after a
 * forced push, which moves the revision past changes not yet pulled).
 * `takeHeypcb`: HeyPCB's copy wins over edits here too (they are backed up).
 */
export async function pull(ws: Workspace, api: FileApi, opts: { knownRevision?: string | null; full?: boolean; takeHeypcb?: boolean; signal?: AbortSignal } = {}): Promise<PullResult> {
  const out: PullResult = { changed: [], deleted: [], conflicts: [], openInKicad: [], kept: [], backup: null };
  const full = opts.full || opts.takeHeypcb;
  if (!full && opts.knownRevision && opts.knownRevision === ws.state.revision) return out;
  const listing = await api.list(ws.state.projectId, opts.signal);
  if (!full && listing.revision === ws.state.revision) return out;
  // Validate every prospective target before any partial pull or deletion.
  for (const rel of new Set([...Object.keys(ws.state.files), ...ws.state.conflicts, ...listing.files.map((f) => f.path)])) await pathInside(ws.root, rel);

  const backupRel = `${WORKSPACE_DIR}/backup/${backupName(ws.state.revision)}`;
  const backup = async (rel: string, data: Buffer) => {
    await writeInside(ws.root, `${backupRel}/${rel}`, data);
    out.backup = path.join(ws.root, ...backupRel.split("/"));
  };
  const conflicts = new Set(opts.takeHeypcb ? [] : ws.state.conflicts);
  const onServer = new Set<string>();
  // Download and check every file before the first write. A later failure
  // must not leave the earlier files already replaced.
  type Staged =
    | { kind: "synced"; path: string; sha: string }
    | { kind: "conflict"; path: string; data: Buffer; remote: string; local: string }
    | { kind: "replace"; path: string; data: Buffer; sha: string; abs: string; recLocal: string; seenSha: string | null };
  const staged: Staged[] = [];

  for (const f of listing.files) {
    if (!safeRel(f.path)) continue;
    onServer.add(f.path);
    const rec = ws.state.files[f.path];
    const abs = await pathInside(ws.root, f.path);
    const cur = await readIfFile(abs);
    const curSha = cur ? sha256(cur) : null;
    if (curSha === f.sha256) {
      staged.push({ kind: "synced", path: f.path, sha: f.sha256 });
      continue;
    }
    if (rec && rec.remote === f.sha256 && !opts.takeHeypcb) continue; // unchanged on HeyPCB
    const data = await api.download(ws.state.projectId, f.path, opts.signal);
    if (sha256(data) !== f.sha256) {
      throw new RefusalError(refusal("download_corrupt", `${f.path} arrived from HeyPCB with different bytes than HeyPCB listed.`, "Call the tool again; nothing here was overwritten.", { retryable: true }));
    }
    await ws.assertBound(); // the download took time: is the folder still this project's?
    // Changed here since the last sync (a save in KiCad while the call ran, or before it): never overwrite.
    const current = await readIfFile(await pathInside(ws.root, f.path));
    const currentSha = current ? sha256(current) : null;
    const editedHere = currentSha !== curSha || (current !== null && (!rec || currentSha !== rec.local));
    if (editedHere && !opts.takeHeypcb) {
      staged.push({ kind: "conflict", path: f.path, data, remote: f.sha256, local: rec?.local ?? "" });
      continue;
    }
    staged.push({ kind: "replace", path: f.path, data, sha: f.sha256, abs, recLocal: rec?.local ?? "", seenSha: currentSha });
  }

  for (const step of staged) {
    if (step.kind === "synced") {
      ws.state.files[step.path] = { local: step.sha, remote: step.sha };
      continue;
    }
    if (step.kind === "conflict") {
      await writeInside(ws.root, step.path + NEW_SUFFIX, step.data);
      ws.state.files[step.path] = { local: step.local, remote: step.remote };
      conflicts.add(step.path);
      out.conflicts.push(step.path);
      continue;
    }
    const current = await readIfFile(await pathInside(ws.root, step.path));
    if (current) await backup(step.path, current);
    const afterBackup = await readIfFile(await pathInside(ws.root, step.path));
    if ((afterBackup ? sha256(afterBackup) : null) !== step.seenSha) {
      await writeInside(ws.root, step.path + NEW_SUFFIX, step.data);
      ws.state.files[step.path] = { local: step.recLocal, remote: step.sha };
      conflicts.add(step.path);
      out.conflicts.push(step.path);
      continue;
    }
    await writeInside(ws.root, step.path, step.data);
    if (await openInKicad(step.abs)) out.openInKicad.push(step.path);
    ws.state.files[step.path] = { local: step.sha, remote: step.sha };
    conflicts.delete(step.path);
    out.changed.push(step.path);
  }

  await ws.assertBound();
  for (const rel of Object.keys(ws.state.files)) {
    if (onServer.has(rel)) continue;
    const rec = ws.state.files[rel];
    delete ws.state.files[rel];
    const cur = await readIfFile(await pathInside(ws.root, rel));
    if (!cur) continue;
    if (sha256(cur) !== rec.local && !opts.takeHeypcb) {
      out.kept.push(rel); // HeyPCB removed a file that changed here: the file stays, and the next push sends it again
      continue;
    }
    await backup(rel, cur);
    await fsp.rm(await pathInside(ws.root, rel), { force: true });
    out.deleted.push(rel);
  }

  if (opts.takeHeypcb) for (const rel of ws.state.conflicts) await fsp.rm(await pathInside(ws.root, rel + NEW_SUFFIX), { force: true });
  ws.state.conflicts = [...conflicts].sort();
  ws.state.revision = listing.revision;
  await ws.save();
  return out;
}

/** Drop the `.heypcb-new` copies and send the files here over HeyPCB's (keep_local). */
export async function keepLocal(ws: Workspace, api: FileApi, signal?: AbortSignal): Promise<PushResult> {
  for (const rel of ws.state.conflicts) await fsp.rm(await pathInside(ws.root, rel + NEW_SUFFIX), { force: true });
  // A conflicted file's `local` hash is stale on purpose: forget it so the file goes up.
  for (const rel of ws.state.conflicts) if (ws.state.files[rel]) ws.state.files[rel].local = "";
  ws.state.conflicts = [];
  await ws.save();
  return push(ws, api, { force: true, signal });
}

export type Backup = { revision: string; path: string; files: number; savedAt: string };

export async function listBackups(ws: Workspace): Promise<Backup[]> {
  const dir = await pathInside(ws.root, `${WORKSPACE_DIR}/backup`);
  const out: Backup[] = [];
  for (const name of await fsp.readdir(dir).catch(() => [] as string[])) {
    const p = await pathInside(ws.root, `${WORKSPACE_DIR}/backup/${name}`);
    const st = await fsp.stat(p).catch(() => null);
    if (!st?.isDirectory()) continue;
    out.push({ revision: name, path: p, files: (await filesUnder(p)).length, savedAt: st.mtime.toISOString() });
  }
  return out.sort((a, b) => (a.savedAt < b.savedAt ? 1 : -1));
}

async function filesUnder(dir: string, prefix = ""): Promise<string[]> {
  const out: string[] = [];
  for (const d of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const rel = prefix ? `${prefix}/${d.name}` : d.name;
    if (d.isDirectory()) out.push(...(await filesUnder(path.join(dir, d.name), rel)));
    else if (d.isFile()) out.push(rel);
  }
  return out;
}

/**
 * Copy a backup back over the project's files. What is there now is backed
 * up first (as `before-restore-<time>`), so a restore can itself be undone.
 * The restored files reach HeyPCB with the next sync, like any edit here.
 */
export async function restore(ws: Workspace, revision: string): Promise<{ restored: string[]; savedCurrentAs: string | null }> {
  const name = backupName(revision);
  const src = await pathInside(ws.root, `${WORKSPACE_DIR}/backup/${name}`);
  const files = (await filesUnder(src)).filter(safeRel);
  if (!files.length) {
    const have = (await listBackups(ws)).map((b) => b.revision);
    throw new RefusalError(refusal("no_backup", `There is no backup "${revision}" in ${path.join(ws.dir, "backup")}.`, have.length ? `Pass one of: ${have.slice(0, 10).join(", ")}.` : "Nothing has been backed up yet: HeyPCB backs files up before it overwrites them.", { backups: have }));
  }
  const stamp = `before-restore-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  let saved = false;
  for (const rel of files) {
    const cur = await readIfFile(await pathInside(ws.root, rel));
    if (cur) {
      await writeInside(ws.root, `${WORKSPACE_DIR}/backup/${stamp}/${rel}`, cur);
      saved = true;
    }
    await writeInside(ws.root, rel, await fsp.readFile(await pathInside(ws.root, `${WORKSPACE_DIR}/backup/${name}/${rel}`)));
  }
  return { restored: files, savedCurrentAs: saved ? stamp : null };
}

/**
 * Which workspace a project id is bound to: the ones opened in this process,
 * then an index beside the sign-in (`workspaces.json`), so a binding made
 * in an earlier session still syncs. An index entry is trusted only when the
 * folder's own workspace.json still names that project on this API host.
 */
export class Workspaces {
  private readonly open = new Map<string, Workspace>();
  constructor(
    private readonly indexFile: string,
    private readonly apiBase: string
  ) {}

  private key(id: string): string {
    return `${this.apiBase} ${id}`;
  }

  private async index(): Promise<Record<string, string>> {
    try {
      const j = JSON.parse(await fsp.readFile(this.indexFile, "utf8"));
      return j && typeof j === "object" ? j : {};
    } catch {
      return {};
    }
  }

  /** Serialize one read-modify-write of the shared index across MCP processes. */
  private async withIndexLock<T>(fn: () => Promise<T>): Promise<T> {
    const dir = path.dirname(this.indexFile);
    const lock = this.indexFile + ".lock";
    const recoveryPrefix = path.basename(lock) + ".recover.";
    const started = Date.now();
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    for (;;) {
      try {
        const fh = await fsp.open(lock, "wx", 0o600);
        try {
          await fh.writeFile(`${process.pid} ${new Date().toISOString()}\n`);
          await fh.close();
        } catch (err) {
          await fh.close().catch(() => {});
          await fsp.rm(lock, { force: true });
          throw err;
        }
        const recoveryClaims = (await fsp.readdir(dir)).filter((name) =>
          name.startsWith(recoveryPrefix)
        );
        let recoveryActive = false;
        for (const name of recoveryClaims) {
          const claim = path.join(dir, name);
          try {
            const st = await fsp.stat(claim);
            if (Date.now() - st.mtimeMs > INDEX_LOCK_STALE_MS) {
              await fsp.rm(claim, { force: true });
            }
            else recoveryActive = true;
          } catch (claimErr) {
            if ((claimErr as NodeJS.ErrnoException).code !== "ENOENT") throw claimErr;
          }
        }
        if (recoveryActive) {
          // A stale-lock recovery that started before this lock was created is
          // still settling. Yield so it cannot mistake this lock for the old one.
          await fsp.rm(lock, { force: true });
          await new Promise((resolve) =>
            setTimeout(resolve, 50 + Math.floor(Math.random() * 100))
          );
          continue;
        }
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        const recovery = `${lock}.recover.${process.pid}.${randomUUID()}`;
        try {
          // A hard link is a stable snapshot of the lock inode. Recovery only
          // removes the lock if it is still that same stale file. While this
          // claim exists, a newly created lock yields before entering.
          await fsp.link(lock, recovery);
          const [claimed, current] = await Promise.all([
            fsp.stat(recovery),
            fsp.stat(lock),
          ]);
          if (
            claimed.dev === current.dev &&
            claimed.ino === current.ino &&
            Date.now() - claimed.mtimeMs > INDEX_LOCK_STALE_MS
          ) {
            await fsp.rm(lock, { force: true });
          }
        } catch (staleErr) {
          if ((staleErr as NodeJS.ErrnoException).code !== "ENOENT") throw staleErr;
        } finally {
          await fsp.rm(recovery, { force: true });
        }
        if (Date.now() - started > INDEX_LOCK_WAIT_MS) {
          throw new RefusalError(
            refusal(
              "workspace_index_busy",
              "Another HeyPCB process on this computer is updating the local workspace index.",
              "Call the tool again in a few seconds.",
              { retryable: true }
            )
          );
        }
        await new Promise((resolve) =>
          setTimeout(resolve, 50 + Math.floor(Math.random() * 100))
        );
      }
    }
    const heartbeat = setInterval(() => {
      const now = new Date();
      void fsp.utimes(lock, now, now).catch(() => {});
    }, Math.floor(INDEX_LOCK_STALE_MS / 3));
    heartbeat.unref();
    try {
      return await fn();
    } finally {
      clearInterval(heartbeat);
      await fsp.rm(lock, { force: true });
    }
  }

  /** Replace the complete index atomically; a failed write keeps the old one. */
  private async writeIndex(index: Record<string, string>): Promise<void> {
    const dir = path.dirname(this.indexFile);
    const tmp = path.join(
      dir,
      `.${path.basename(this.indexFile)}.${process.pid}.${randomUUID()}.tmp`
    );
    try {
      const fh = await fsp.open(tmp, "wx", 0o600);
      try {
        await fh.writeFile(JSON.stringify(index, null, 2) + "\n", "utf8");
        await fh.sync();
      } finally {
        await fh.close();
      }
      if (process.platform !== "win32") await fsp.chmod(tmp, 0o600);
      await fsp.rename(tmp, this.indexFile);
    } catch (err) {
      await fsp.rm(tmp, { force: true });
      throw err;
    }
  }

  /** The open Workspace for `id`, unless a sync found its folder unbound since (then it is dropped). */
  private live(id: string): Workspace | undefined {
    const ws = this.open.get(id);
    if (!ws?.closed) return ws;
    this.open.delete(id);
    return undefined;
  }

  async forProject(id: string): Promise<Workspace | null> {
    const known = this.live(id);
    if (known) {
      const current = await Workspace.load(known.root);
      if (!current || current.state.projectId !== id || current.state.apiBase !== this.apiBase) {
        this.forget(id);
        return null;
      }
      return known;
    }
    const root = (await this.index())[this.key(id)];
    if (typeof root !== "string") return null;
    const ws = await Workspace.load(root);
    if (!ws || ws.state.projectId !== id || ws.state.apiBase !== this.apiBase) return null;
    this.open.set(id, ws);
    return ws;
  }

  /** The same Workspace object for a folder this process already opened (so its lock is shared). */
  async adopt(ws: Workspace): Promise<Workspace> {
    for (const [id, open] of this.open) {
      if (open.root === ws.root && id !== ws.state.projectId) this.forget(id);
    }
    const known = this.live(ws.state.projectId);
    if (known && known.root === ws.root) {
      known.state = ws.state;
      ws = known;
    } else {
      this.open.set(ws.state.projectId, ws);
    }
    await this.withIndexLock(async () => {
      // Re-read only after taking the lock so an earlier process's update is
      // part of the snapshot this process replaces.
      const idx = await this.index();
      const key = this.key(ws.state.projectId);
      let changed = false;
      for (const [indexed, root] of Object.entries(idx)) {
        if (root === ws.root && indexed !== key) {
          delete idx[indexed];
          changed = true;
        }
      }
      if (idx[key] !== ws.root) {
        idx[key] = ws.root;
        changed = true;
      }
      if (changed) await this.writeIndex(idx);
    });
    return ws;
  }

  forget(id: string): void {
    const ws = this.open.get(id);
    if (ws) ws.closed = true;
    this.open.delete(id);
  }

  /** The Workspace this process syncs `ws`'s folder through (its lock is the one running calls hold), or `ws` when none is open. */
  async held(ws: Workspace): Promise<Workspace> {
    const open = this.live(ws.state.projectId);
    return open && (await sameFolder(open.root, ws.root)) ? open : ws;
  }

  /**
   * Stop syncing `ws`'s folder: its workspace.json and every index entry for
   * the folder go, and an open Workspace for it is closed. The design files,
   * .heypcb/backup/, usage.log and any .heypcb-new copies stay, and so does
   * a copy of the folder bound to the same project. Call it holding the lock
   * of `held(ws)`.
   */
  async unbind(ws: Workspace): Promise<void> {
    try {
      await fsp.unlink(await pathInside(ws.root, `${WORKSPACE_DIR}/${WORKSPACE_FILE}`));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    ws.closed = true;
    const open = this.live(ws.state.projectId);
    if (open && (await sameFolder(open.root, ws.root))) this.forget(ws.state.projectId);
    // A failure past this point leaves only an index entry, which forProject
    // already ignores once the folder's workspace.json is gone.
    await this.withIndexLock(async () => {
      const idx = await this.index();
      let changed = false;
      for (const [key, root] of Object.entries(idx)) {
        if (await sameFolder(root, ws.root)) {
          delete idx[key];
          changed = true;
        }
      }
      if (changed) await this.writeIndex(idx);
    });
  }
}
