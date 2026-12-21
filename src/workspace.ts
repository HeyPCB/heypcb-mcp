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
import { collectProject, MAX_PROJECT_BYTES, type Collection } from "./kicad-files.ts";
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
  pendingSync?: {
    key: string;
    signature: string;
    /** What that send carried: its base and the snapshot's [path, sha256], so a later send can read it back. */
    base?: string | null;
    sent?: Array<[string, string]>;
    del?: string[];
  };
  /**
   * Whether HeyPCB read the last synced files into its design, as that sync said (false: saved, not read). null: the
   * sync's reply was lost and read back, so nobody can say; a publish waits for a sync that does.
   */
  adopted?: boolean | null;
  /**
   * A full pull is owed: a push landed and no pull has completed since (the revision already moved past its files),
   * or a pull failed at the revision the folder has.
   */
  pullOwed?: boolean;
  /**
   * The publish push_project last asked for, recorded before it asks: the folder's revision then and the notes (null:
   * none). A retried call whose publish reply was lost is read back only at that very revision (nothing changed
   * since, here or on HeyPCB, through any pull).
   */
  publishing?: { revision: string; notes: string | null };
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
      || (s.pendingSync !== undefined && (!s.pendingSync || typeof s.pendingSync.key !== "string" || typeof s.pendingSync.signature !== "string"
        || (s.pendingSync.base !== undefined && s.pendingSync.base !== null && typeof s.pendingSync.base !== "string")
        || (s.pendingSync.sent !== undefined && (!Array.isArray(s.pendingSync.sent) || s.pendingSync.sent.some((e: unknown) => !Array.isArray(e) || e.length !== 2 || typeof e[0] !== "string" || !safeRel(e[0]) || typeof e[1] !== "string")))
        || (s.pendingSync.del !== undefined && (!Array.isArray(s.pendingSync.del) || s.pendingSync.del.some((d: unknown) => typeof d !== "string" || !safeRel(d))))))
      || (s.adopted !== undefined && s.adopted !== null && typeof s.adopted !== "boolean")
      || (s.pullOwed !== undefined && typeof s.pullOwed !== "boolean")
      || (s.publishing !== undefined && (!s.publishing || typeof s.publishing !== "object" || typeof s.publishing.revision !== "string" || (s.publishing.notes !== null && typeof s.publishing.notes !== "string")))) {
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
  async put(id: string, baseRevision: string | null, files: Array<{ path: string; data: Buffer; sha256: string }>, del: string[], signal?: AbortSignal, key: string = randomUUID()): Promise<{ conflict: false; listing: Listing; adopted?: boolean; recovered?: true } | { conflict: true; revision: string | null }> {
    const board = files.filter((f) => f.path.endsWith(".kicad_pcb") && !f.path.includes("/"));
    if (board.length > 1) throw new RefusalError(refusal("no_single_board", "A sync needs at most one board file.", "Keep a single board in the project folder before syncing.", { written: false }));
    const form = new FormData();
    form.set("manifest", JSON.stringify({ baseRevision, board: board.length === 1 ? { path: board[0].path, sha256: board[0].sha256, source: "disk" } : null, files: files.map((f) => ({ path: f.path, sha256: f.sha256 })), kicadVersion: null }));
    form.set("mode", "replace");
    const zip = buildZip(files);
    if (zip.length > MAX_PROJECT_BYTES) throw new RefusalError(refusal("project_too_large", "The project ZIP exceeds 50 MiB.", "Exclude unneeded files with .heypcbignore before uploading.", { written: false, zipBytes: zip.length }));
    form.set("file", new Blob([new Uint8Array(zip)], { type: "application/zip" }), "project.zip");
    const recover = async (): Promise<{ conflict: false; listing: Listing; recovered: true }> => {
      const seen = await this.list(id, signal).catch(() => null);
      if (seen && !fileDifferences(seen, files) && del.every((p) => !seen.files.some((f) => f.path === p))) return { conflict: false, listing: seen, recovered: true };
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
      const r = (await res.clone().json().catch(() => null)) as { code?: unknown; revision?: unknown; serverRevision?: unknown } | null;
      const code = typeof r?.code === "string" ? r.code : null;
      // The original PUT may still be running or have landed. Read its outcome before sending anything else.
      if (code === "idempotency_in_flight" || code === "idempotency_outcome_unknown") return recover();
      // Any other 409 but the stale base (a routing job running, …) is its own refusal, never "HeyPCB changed".
      if (code && code !== "sync_conflict") throw new RefusalError(await responseRefusal(res, "the upload of your changes"));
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
    if (!listing || typeof body?.revision !== "string" || listing.revision !== body.revision) {
      // The reply came and said whether HeyPCB read the files: that answer stands through the read-back.
      const back = await recover();
      return typeof body?.adopted?.ok === "boolean" ? { ...back, adopted: body.adopted.ok } : back;
    }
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

export function conflictRefusal(ws: Workspace, what: string): Refusal {
  return refusal(
    "workspace_conflict",
    what,
    "Ask the user which copy to keep, then call open_kicad_project with this `path` and `on_conflict`: \"take_heypcb\" (HeyPCB's copy replaces the files here; they are backed up in .heypcb/backup/ first) or \"keep_local\" (the files here replace HeyPCB's).",
    { path: ws.root, conflicts: ws.state.conflicts }
  );
}

/**
 * `adopted`: whether HeyPCB read the files into its design, when the sync said (false: saved, not read). `owed`: the
 * pull this folder owed from an earlier push, made before this one.
 */
export type PushResult = { pushed: string[]; deleted: string[]; adopted?: boolean; owed?: PullResult };
export type PullResult = { changed: string[]; deleted: string[]; conflicts: string[]; openInKicad: string[]; kept: string[]; backup: string | null };

/**
 * The full pull a folder owes, made before anything is sent (pull() is full while pullOwed is set). Any failure is a
 * refusal, `pull_failed`, naming the move that clears it, and the pull stays owed; nothing was sent.
 */
export async function owedPull(ws: Workspace, api: FileApi, signal?: AbortSignal): Promise<PullResult> {
  try {
    return await pull(ws, api, { signal });
  } catch (err) {
    if (signal?.aborted || (err instanceof RefusalError && err.refusal.code === "workspace_unbound")) throw err;
    const cause = err instanceof RefusalError ? err.refusal : null;
    throw new RefusalError(refusal(
      "pull_failed",
      `This folder owes a full pull of HeyPCB's copy (an earlier one failed partway), and it failed again (${cause ? cause.error : (err as Error)?.message ?? String(err)}), so nothing was sent: a push before it would drop HeyPCB's files.`,
      cause?.fix || "Close the file in KiCad if it holds it open, then call the tool again; open_kicad_project with this path makes the pull on its own.",
      {
        written: false,
        ...(cause ? { cause: cause.code, ...(typeof cause.retryable === "boolean" ? { retryable: cause.retryable } : {}) } : {}),
        ...(cause?.local_files_changed ? { local_files_changed: cause.local_files_changed, deleted_here: cause.deleted_here ?? [] } : {}),
      }
    ));
  }
}

/** The files a failed pull already wrote (`local_files_changed`) and removed (`deleted_here`) here, from its refusal. */
export function filesOf(r: Refusal | null | undefined): { changed: string[]; deleted: string[] } {
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  return { changed: strings(r?.local_files_changed), deleted: strings(r?.deleted_here) };
}

/** A refusal after an owed pull carries what that pull did here: it may have replaced, removed or backed up files. */
export function withOwed(r: Refusal, owed: PullResult | null): Refusal {
  if (!owed || (!owed.changed.length && !owed.deleted.length && !owed.backup)) return r;
  return { ...r, local_files_changed: owed.changed, deleted_here: owed.deleted, ...(owed.backup ? { backup: owed.backup } : {}) };
}

/** Run `step`; a refusal it throws goes on carrying the owed pull's files. */
export async function reportingOwed<T>(owed: PullResult | null, step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (err) {
    if (owed && err instanceof RefusalError) throw new RefusalError(withOwed(err.refusal, owed));
    throw err;
  }
}

/** Two pulls of one call as one answer: the owed pull first, then the pull after the push. */
export function mergePulls(a: PullResult | null | undefined, b: PullResult | null | undefined): PullResult | null {
  if (!a) return b ?? null;
  if (!b) return a;
  const u = (x: string[], y: string[]) => [...new Set([...x, ...y])];
  return { changed: u(a.changed, b.changed), deleted: u(a.deleted, b.deleted), conflicts: b.conflicts, openInKicad: u(a.openInKicad, b.openInKicad), kept: u(a.kept, b.kept), backup: b.backup ?? a.backup };
}

/** What a push would send: the tracked files whose bytes changed here since the last sync, and those deleted here. */
export async function localChanges(ws: Workspace): Promise<{ col: Collection; put: Collection["files"]; del: string[] }> {
  const col = await collectProject(ws.root, ws.state.stem);
  const local = new Map(col.files.map((f) => [f.path, f]));
  const put = col.files.filter((f) => ws.state.files[f.path]?.local !== f.sha256);
  const del: string[] = [];
  for (const rel of Object.keys(ws.state.files)) if (!local.has(rel) && !(await exists(ws.abs(rel)))) del.push(rel);
  return { col, put, del };
}

/** Send the files changed here. `force`: against HeyPCB's current revision, whatever changed there (keep_local). */
/**
 * Whether a sync's refusal is HeyPCB's final answer with nothing written, so its key is no longer pending. It says
 * `written: false`; or it is a 4xx (route_job_running, a bad manifest, …), which the idempotency layer stores
 * against the key for a day. Not write_outcome_unknown, a 5xx that may have landed, or a lost connection.
 * `carried`: the key was already pending from a send that may have landed. Then a refusal from the layers in front
 * of the idempotency store (sign-in, access, the rate limit, the store itself: 401, 403, 404, 429, any 5xx, or
 * anything retryable) says nothing about that first send, even with `written: false`, and the key stays pending.
 */
export function refusedUnwritten(r: Refusal, carried = false): boolean {
  const status = (r as { status?: unknown }).status;
  // Its `written: false` is about itself (idempotency_unavailable, a rate limit), never about the first send.
  if (carried && (r.retryable === true || status === 401 || status === 403 || status === 404 || status === 429 || (typeof status === "number" && status >= 500))) return false;
  if (r.written === false) return true;
  if (r.code === "write_outcome_unknown" || r.written === null || r.written === true) return false;
  return typeof status === "number" && status >= 400 && status < 500;
}

export async function push(ws: Workspace, api: FileApi, opts: { force?: boolean; signal?: AbortSignal } = {}): Promise<PushResult> {
  // The pull after an earlier push failed, so this folder still owes HeyPCB's copy of that push (a board the engine
  // made, a normalised file). It comes first: a push now would send a snapshot without it and HeyPCB would drop it,
  // and the files that pull half wrote would read as edits made here.
  // A call with nothing to send leaves the folder as it is (a read goes straight to HeyPCB); the pull after a
  // changing call, or the next sync, makes it. An earlier send whose reply was lost is read back first: the owed pull
  // would otherwise compare HeyPCB's copy of that send with the records from before it.
  let owed: PullResult | undefined;
  let landed: string[] = [];
  if (!opts.force && !ws.state.conflicts.length) {
    const { put, del } = await localChanges(ws);
    if (put.length || del.length) {
      landed = await settlePending(ws, api, opts.signal);
      if (ws.state.pullOwed) owed = await owedPull(ws, api, opts.signal);
    }
  }
  const r = await reportingOwed(owed ?? null, () => pushNow(ws, api, opts, owed));
  return landed.length ? { ...r, pushed: [...new Set([...landed, ...r.pushed])] } : r;
}

/** What a sync is: its base and its complete snapshot, so a retry of the same send is known by it. */
function syncSignature(base: string | null, files: Array<{ path: string; sha256: string }>, del: string[]): string {
  return sha256(Buffer.from(JSON.stringify({ base, files: files.map((f) => [f.path, f.sha256]), del })));
}

/**
 * An earlier send whose reply was lost, read back before anything else is sent or pulled. The same send again (the
 * folder unchanged since) is left to replay under its key. Otherwise: not landed (HeyPCB still at its base), the key
 * goes; landed (HeyPCB holds exactly that snapshot at a new revision), it is this folder's own write, recorded as the
 * base, with its adoption unknown and its pull owed; and HeyPCB moved but holds something else (that send normalised,
 * or another change: nobody can tell), the user decides, and the key stays. Returns the paths that send changed.
 */
export async function settlePending(ws: Workspace, api: FileApi, signal?: AbortSignal): Promise<string[]> {
  const old = ws.state.pendingSync;
  if (!old?.sent || !old.del) return [];
  const { col, del } = await localChanges(ws);
  if (old.signature === syncSignature(ws.state.revision, col.files, del)) return [];
  const seen = await api.list(ws.state.projectId, signal);
  if (seen.revision === old.base) {
    delete ws.state.pendingSync;
    await ws.save();
    return [];
  }
  const differs = fileDifferences(seen, old.sent.map(([p, sha]) => ({ path: p, sha256: sha })));
  if (differs) {
    const which = [...differs.changed.paths, ...differs.missingOnline.paths, ...differs.onlyOnline.paths];
    throw new RefusalError(refusal(
      "write_outcome_unknown",
      `An earlier send from this folder lost its reply, and HeyPCB's copy (revision ${seen.revision}) now differs from what it sent (${which.slice(0, 8).join(", ")}): it may be that send, rewritten by HeyPCB, or another change, and nobody can tell which. Nothing was sent.`,
      "Ask the user which copy wins, then call open_kicad_project with this path and on_conflict: \"keep_local\" sends the files here over HeyPCB's, \"take_heypcb\" brings HeyPCB's here (the files here are backed up).",
      { written: false, revision: seen.revision }
    ));
  }
  const changed = [...old.sent.filter(([p, sha]) => ws.state.files[p]?.local !== sha).map(([p]) => p), ...old.del];
  for (const [p, sha] of old.sent) ws.state.files[p] = { local: sha, remote: sha };
  for (const p of old.del) delete ws.state.files[p];
  ws.state.revision = seen.revision;
  ws.state.adopted = null; // that sync's answer was lost
  ws.state.pullOwed = true; // and so was the pull after it
  delete ws.state.pendingSync;
  await ws.save();
  return changed;
}

async function pushNow(ws: Workspace, api: FileApi, opts: { force?: boolean; signal?: AbortSignal }, owed: PullResult | undefined): Promise<PushResult> {
  if (!opts.force && ws.state.conflicts.length) {
    throw new RefusalError(conflictRefusal(ws, `HeyPCB changed ${ws.state.conflicts.join(", ")} while the copy here changed too, so syncing waits until one of them is chosen (HeyPCB's copy is beside each as ${NEW_SUFFIX}).`));
  }
  const { col, put, del } = await localChanges(ws);
  if (!put.length && !del.length && !opts.force) return { pushed: [], deleted: [], ...(owed ? { owed } : {}) };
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
  const signature = syncSignature(base, sentFiles, del);
  const carried = ws.state.pendingSync?.signature === signature;
  const pending = carried && ws.state.pendingSync
    ? ws.state.pendingSync
    : { key: randomUUID(), signature, base, sent: sentFiles.map((f): [string, string] => [f.path, f.sha256]), del };
  ws.state.pendingSync = pending;
  await ws.save();
  let r: Awaited<ReturnType<FileApi["put"]>>;
  try {
    r = await api.put(ws.state.projectId, base, sentFiles, del, opts.signal, pending.key);
  } catch (err) {
    // A refusal that says nothing was written is final: the write is no longer pending, and a later push gets a new
    // key (the idempotency layer would replay this refusal to the old one for a day). One that may have landed
    // (write_outcome_unknown, a lost connection) keeps its key, so the next push replays it once.
    if (err instanceof RefusalError && refusedUnwritten(err.refusal, carried)) {
      delete ws.state.pendingSync;
      await ws.save();
    }
    throw err;
  }
  if (r.conflict) {
    // sync_conflict is the server's final answer, and nothing was written: the write is no longer pending
    // (push_project reads a pendingSync as a push that may have landed).
    delete ws.state.pendingSync;
    await ws.save();
    throw new RefusalError(conflictRefusal(ws, `HeyPCB's copy of this project changed (revision ${r.revision ?? "?"}) since this folder last synced (${ws.state.revision ?? "?"}), and files here changed too: ${[...put.map((f) => f.path), ...del].join(", ")}. Nothing was overwritten.`));
  }
  delete ws.state.pendingSync;
  const remote = new Map(r.listing.files.map((f) => [f.path, f.sha256]));
  for (const f of put) ws.state.files[f.path] = { local: f.sha256, remote: remote.get(f.path) ?? f.sha256 };
  for (const rel of del) delete ws.state.files[rel];
  ws.state.revision = r.listing.revision;
  // A reply read back says nothing about it: unknown (null), never an older answer, and never a pass.
  if (typeof r.adopted === "boolean") ws.state.adopted = r.adopted;
  else if (r.recovered) ws.state.adopted = null;
  else delete ws.state.adopted;
  // HeyPCB's copy of this write (a file the engine made or normalised) is owed here until a pull completes: a cancel,
  // a failure or a crash before then leaves it owed, and the next send makes it first.
  ws.state.pullOwed = true;
  await ws.save();
  return { pushed: put.map((f) => f.path), deleted: del, ...(typeof r.adopted === "boolean" ? { adopted: r.adopted } : {}), ...(owed ? { owed } : {}) };
}

/**
 * Bring HeyPCB's changes here. `knownRevision`: the revision a tool result
 * reported; when it is the one already synced, nothing is asked. `full`:
 * compare every file even when the revision is the synced one (after a
 * forced push, which moves the revision past changes not yet pulled).
 * `takeHeypcb`: HeyPCB's copy wins over edits here too (they are backed up).
 */
export async function pull(ws: Workspace, api: FileApi, opts: PullOptions = {}): Promise<PullResult> {
  // A pull that fails partway (a file KiCad holds open, a lost download, a cancel) puts the records back as they were,
  // except the files it did write or remove, which hold HeyPCB's bytes now; and a full pull is owed, which the next
  // pull of any tool makes. Never a record half-changed (a conflict's remote without its entry), and never a file it
  // wrote read as an edit made here.
  const before = structuredClone(ws.state);
  const progress: PullProgress = { applied: new Map(), resolved: new Set(), listed: null };
  try {
    return await pullOnce(ws, api, opts, progress);
  } catch (err) {
    // Still owed when it was (push() marks it when its write lands), and owed when it failed at the revision the
    // folder already has: a later pull there would see nothing new and skip. At any other revision the next pull
    // compares every file anyway.
    const owed = before.pullOwed === true || (progress.listed !== null && progress.listed === before.revision);
    ws.state = { ...before };
    if (owed) ws.state.pullOwed = true;
    for (const [rel, sha] of progress.applied) {
      if (sha === null) delete ws.state.files[rel];
      else ws.state.files[rel] = { local: sha, remote: sha };
    }
    // A file it replaced with HeyPCB's copy is no longer a conflict (take_heypcb, or a conflict whose edit here went).
    if (progress.resolved.size) {
      ws.state.conflicts = ws.state.conflicts.filter((c) => !progress.resolved.has(c));
      for (const rel of progress.resolved) {
        if (before.conflicts.includes(rel)) await fsp.rm(await pathInside(ws.root, rel + NEW_SUFFIX), { force: true }).catch(() => {});
      }
    }
    await ws.save().catch(() => {});
    if (opts.signal?.aborted) throw err;
    const changed = [...progress.applied].filter(([, sha]) => sha !== null).map(([rel]) => rel);
    const removed = [...progress.applied].filter(([, sha]) => sha === null).map(([rel]) => rel);
    const said = err instanceof RefusalError
      ? err.refusal
      : refusal("pull_failed", `Bringing HeyPCB's copy here failed: ${(err as Error)?.message ?? String(err)}`, "Close the file in KiCad if it holds it open, then call the tool again.", { written: false });
    throw new RefusalError(changed.length || removed.length ? { ...said, local_files_changed: changed, deleted_here: removed } : said);
  }
}

/**
 * What a pull did before it failed: `applied`, each file it wrote (its sha, now here and on HeyPCB) or removed (null);
 * `resolved`, the files it replaced with HeyPCB's copy; `listed`, the revision HeyPCB listed (null before that).
 */
type PullProgress = { applied: Map<string, string | null>; resolved: Set<string>; listed: string | null };

type PullOptions = { knownRevision?: string | null; full?: boolean; takeHeypcb?: boolean; signal?: AbortSignal };

async function pullOnce(ws: Workspace, api: FileApi, opts: PullOptions, progress: PullProgress): Promise<PullResult> {
  const out: PullResult = { changed: [], deleted: [], conflicts: [], openInKicad: [], kept: [], backup: null };
  const full = opts.full || opts.takeHeypcb || ws.state.pullOwed === true;
  if (!full && opts.knownRevision && opts.knownRevision === ws.state.revision) return out;
  const listing = await api.list(ws.state.projectId, opts.signal);
  progress.listed = listing.revision;
  const applied = progress.applied;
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
      applied.set(step.path, step.sha);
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
    applied.set(step.path, step.sha);
    progress.resolved.add(step.path);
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
    applied.set(rel, null);
    out.deleted.push(rel);
  }

  if (opts.takeHeypcb) for (const rel of ws.state.conflicts) await fsp.rm(await pathInside(ws.root, rel + NEW_SUFFIX), { force: true });
  ws.state.conflicts = [...conflicts].sort();
  ws.state.revision = listing.revision;
  delete ws.state.pullOwed;
  if (opts.takeHeypcb) delete ws.state.pendingSync;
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
