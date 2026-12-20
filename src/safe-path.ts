/**
 * Where `save_export` and the local tools that write a folder
 * (`fetch_circuit_world_board`, `export_local`, `render_local`) may write,
 * judged on where the bytes would really land (the real path, every link
 * resolved), never on how the path is spelled:
 *
 * - inside your home folder, or inside the folder this server runs in (its
 *   working folder, the agent's own when the agent starts it; never a disk's
 *   top, where some clients start their servers): allowed; missing folders
 *   are created (2026-12-20: a benchmark's agent worked in
 *   /Users/Shared/…/L1 and its fetch into L1/out/kicad was refused);
 * - outside both: only into a folder that already exists and is writable;
 * - a path spelled inside your home folder whose links lead outside it (and
 *   outside the working folder) is refused (`symlink_escape`): no link is
 *   followed into another place. A link in the working folder that leads
 *   elsewhere is judged where it leads, as any path outside both;
 * - a few folders that hold secrets (~/.ssh, ~/.gnupg, ~/.aws, …, and this
 *   package's own sign-in folder) are refused wherever they are reached from.
 *
 * The file itself is written atomically: a fresh temp file created with
 * O_EXCL in the target folder (it can never follow a planted link). With
 * `overwrite`, it is renamed over the final name — a rename replaces a link
 * at that name rather than writing through it. Without, it is hard-linked to
 * the first unused numbered name, or renamed over an empty file claimed with
 * O_EXCL where the filesystem has no hard links; neither follows a link or
 * replaces a file another call has just saved.
 */
import { constants as FS, promises as fsp } from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomBytes } from "node:crypto";
import { refusal, RefusalError } from "./refusal.ts";
import { expandHome } from "./kicad-files.ts";

const SECRET_DIRS = [".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".config/gcloud", ".config/heypcb", "Library/Keychains", "AppData/Roaming/heypcb"];

function inside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

/** macOS and Windows treat directory names as the same letters in another case. */
function fold(p: string, platform: NodeJS.Platform): string {
  return platform === "darwin" || platform === "win32" ? p.toLowerCase() : p;
}

function insideOn(child: string, parent: string, platform: NodeJS.Platform): boolean {
  return inside(fold(child, platform), fold(parent, platform));
}

function tilde(p: string, home: string): string {
  return inside(p, home) ? "~" + p.slice(home.length) : p;
}

async function realOrNull(p: string): Promise<string | null> {
  try {
    return await fsp.realpath(p);
  } catch {
    return null;
  }
}

/**
 * Refuses `real` (a path with every link resolved, which need not exist) when
 * it is one of the folders that hold secrets, this package's sign-in folder
 * (`protectedDirs`) or inside one, wherever it was reached from. Nothing is
 * made or read but the protected folders' own real paths.
 */
export async function refuseProtected(real: string, opts: { home?: string; extraSecretDirs?: string[]; protectedDirs?: string[]; platform?: NodeJS.Platform } = {}): Promise<void> {
  const home = path.resolve(opts.home ?? os.homedir());
  const platform = opts.platform ?? process.platform;
  const realHome = (await realOrNull(home)) ?? home;
  for (const s of [...SECRET_DIRS, ...(opts.extraSecretDirs ?? [])]) {
    const secret = path.join(realHome, ...s.split("/"));
    if (insideOn(real, secret, platform)) {
      throw new RefusalError(refusal("protected_dir", `HeyPCB does not write into ${tilde(secret, realHome)}: it holds keys or sign-ins.`, "Choose another folder for `dir`, such as ~/Downloads or the project's own folder."));
    }
  }
  for (const p of opts.protectedDirs ?? []) {
    const realP = (await realOrNull(p)) ?? path.resolve(p);
    if (insideOn(real, realP, platform)) {
      throw new RefusalError(refusal("protected_dir", `HeyPCB does not write into ${tilde(realP, realHome)}: it holds this computer's HeyPCB sign-in.`, "Choose another folder for `dir`, such as ~/Downloads or the project's own folder."));
    }
  }
}

export type TargetOptions = {
  home?: string;
  /** The folder this server runs in (default `process.cwd()`): relative paths start there, and a missing folder may be made inside it. */
  cwd?: string;
  extraSecretDirs?: string[];
  protectedDirs?: string[];
  platform?: NodeJS.Platform;
  /** false: check the folder and answer its real path without making anything (it may not exist yet). Default true. */
  make?: boolean;
};

/**
 * The working folder a missing folder may be made in: the server's own, unless
 * it is a disk's top (`/`, `C:\`), which would let every folder on the disk in.
 */
function workFolder(cwd: string): string | null {
  return path.parse(cwd).root === cwd ? null : cwd;
}

/**
 * The real folder to write into, created if it is missing and inside home or
 * the working folder (unless `make` is false). Throws RefusalError with a fix
 * the agent can act on.
 */
export async function resolveTargetDir(input: unknown, opts: TargetOptions = {}): Promise<string> {
  const home = path.resolve(opts.home ?? os.homedir());
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  const platform = opts.platform ?? process.platform;
  if (typeof input !== "string" || !input.trim()) {
    throw new RefusalError(refusal("bad_dir", "`dir` is empty.", "Pass the folder to save into as `dir` (an absolute path, or ~/…)."));
  }
  const abs = path.resolve(cwd, expandHome(input.trim(), home));
  const realHome = (await realOrNull(home)) ?? home;
  const work = workFolder(cwd);
  const realWork = work ? ((await realOrNull(work)) ?? work) : null;

  // The nearest folder that exists, and what is still to be made under it.
  let existing = abs;
  const rest: string[] = [];
  for (;;) {
    try {
      await fsp.lstat(existing);
      break;
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) break;
      rest.unshift(path.basename(existing));
      existing = parent;
    }
  }
  const realExisting = await realOrNull(existing);
  if (!realExisting) {
    throw new RefusalError(refusal("bad_dir", `${tilde(abs, home)} cannot be reached (a broken link on the way).`, "Pass a folder that exists, or one inside your home folder."));
  }
  if (rest.some((p) => p === "." || p === "..")) throw new RefusalError(refusal("bad_dir", `${input} is not a plain folder path.`, "Pass an absolute folder path."));
  const real = path.join(realExisting, ...rest);
  const lexicallyHome = inside(abs, home) || inside(abs, realHome);
  const reallyHome = inside(real, realHome);
  // The working folder by its real path: what is made there lands there, wherever the agent spelled it from.
  const reallyWork = realWork !== null && inside(real, realWork);

  await refuseProtected(real, { home, extraSecretDirs: opts.extraSecretDirs, protectedDirs: opts.protectedDirs, platform });
  if (lexicallyHome && !reallyHome && !reallyWork) {
    throw new RefusalError(
      refusal("symlink_escape", `${tilde(abs, home)} is inside your home folder, but a link on the way leads to ${real}, outside it.`, "Pass the real folder you mean as `dir` (no links), or a folder inside your home folder.")
    );
  }
  if (!reallyHome && !reallyWork) {
    if (rest.length) {
      const where = realWork ? `outside your home folder and the folder this server runs in (${realWork})` : "outside your home folder";
      throw new RefusalError(
        refusal(
          "outside_home_missing",
          `${real} does not exist, and ${where} HeyPCB only writes into a folder that already exists.`,
          `Create the folder first, or pass a folder inside your home folder${realWork ? ` or inside ${realWork}` : ""} (it is created for you).`
        )
      );
    }
    try {
      await fsp.access(real, FS.W_OK);
    } catch {
      throw new RefusalError(refusal("not_writable", `${real} is not writable by you.`, "Choose a folder you can write to, such as ~/Downloads."));
    }
  }
  if (!rest.length) {
    const st = await fsp.stat(real);
    if (!st.isDirectory()) throw new RefusalError(refusal("not_a_folder", `${tilde(real, realHome)} is a file, not a folder.`, "Pass a folder as `dir`; the file name comes from HeyPCB."));
    return real;
  }
  if (opts.make === false) return real;
  // Inside home or the working folder: make what is missing, one level at a time, never through a link.
  let cur = realExisting;
  for (const part of rest) {
    cur = path.join(cur, part);
    try {
      await fsp.mkdir(cur, { mode: 0o755 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    const st = await fsp.lstat(cur);
    if (!st.isDirectory()) {
      throw new RefusalError(refusal("symlink_escape", `${tilde(cur, realHome)} appeared as a link or a file while HeyPCB was making it.`, "Pass a plain folder as `dir`."));
    }
  }
  return cur;
}

const RESERVED_FILE_NAME = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;
const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** The longest prefix fitting `max` UTF-8 bytes, preserving whole graphemes. */
function clipBytes(value: string, max: number): string {
  let out = "";
  let bytes = 0;
  for (const { segment } of GRAPHEMES.segment(value)) {
    bytes += Buffer.byteLength(segment);
    if (bytes > max) break;
    out += segment;
  }
  return out;
}

/** A file name from a server, made safe: one name, no folders, no control characters. */
export function safeFileName(raw: string | null | undefined, fallback: string): string {
  let name = String(raw ?? "");
  name = name.split(/[\\/]/).pop() ?? "";
  name = name.replace(/[\p{Cc}\p{Cf}<>:"|?*]/gu, "").trim();
  name = name.replace(/^\.+/, "").replace(/[. ]+$/, "");
  if (RESERVED_FILE_NAME.test(name)) name = "_" + name;
  if (!name) name = fallback;
  if (Buffer.byteLength(name) > 200) {
    const full = path.extname(name);
    const ext = Buffer.byteLength(full) <= 16 ? full : "";
    const stem = clipBytes(name.slice(0, name.length - ext.length), 200 - Buffer.byteLength(ext)).replace(/[. ]+$/, "");
    name = (stem || "export") + ext;
    // Clipping before an oversized grapheme can expose a reserved basename.
    if (RESERVED_FILE_NAME.test(name)) name = "_" + name;
  }
  return name;
}

/**
 * What `link` answers when the folder's filesystem has no hard links, as
 * opposed to EEXIST (the name is taken): ENOTSUP from exFAT and FAT32 on
 * macOS (measured), EPERM from Linux's vfat (link(2)), ENOTSUP, EOPNOTSUPP
 * or ENOSYS from shares and FUSE filesystems, and EISDIR on Windows, libuv's
 * name for the ERROR_INVALID_FUNCTION such a volume answers (not measured).
 * Falling back on a code that meant something else costs nothing: the
 * fallback never replaces a file either.
 */
const NO_HARD_LINKS = new Set(["ENOTSUP", "EOPNOTSUPP", "EPERM", "ENOSYS", "EISDIR"]);

const errCode = (err: unknown) => (err as NodeJS.ErrnoException).code ?? "filesystem error";

function publishFailed(dir: string, code: string): RefusalError {
  return new RefusalError(refusal("export_publish_failed", `Could not save the export in ${dir} (${code}). No existing file was replaced.`, "Pass another folder you can write to as `dir`, then call the tool again."));
}

/**
 * What a rename or a remove answers on Windows while a virus scanner or an
 * indexer holds the file for a moment; npm's graceful-fs retries the same
 * codes. Four retries, 750 ms in all, before the error stands.
 */
const BUSY = new Set(["EPERM", "EBUSY", "EACCES"]);

async function retryBusy<T>(op: () => Promise<T>): Promise<T> {
  for (let wait = 50; ; wait *= 2) {
    try {
      return await op();
    } catch (err) {
      if (wait > 400 || !BUSY.has(errCode(err))) throw err;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}

/**
 * Publish the finished file `tmp` as `name`, or `name-2.ext`, `name-3.ext`…:
 * the first name nobody holds at the moment of publication, so two calls
 * saving the same name at once each keep their own file. A hard link claims
 * the name and its contents in one step. Where the filesystem has no hard
 * links (exFAT, FAT32, many shares), an exclusive create claims the name as
 * an empty file and the rename then puts the contents over that claim; a
 * process killed between the two leaves that empty file, never part of an
 * export.
 */
async function publishNew(dir: string, name: string, tmp: string, bytes: number): Promise<{ path: string; cleanupWarning?: string }> {
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  let linkable = true;
  for (let i = 1; i < 1000; i++) {
    const candidate = path.join(dir, i === 1 ? name : `${base}-${i}${ext}`);
    if (linkable) {
      try {
        await fsp.link(tmp, candidate);
        return await retryBusy(() => fsp.rm(tmp)).then(
          () => ({ path: candidate }),
          () => ({ path: candidate, cleanupWarning: `The export was saved successfully, but its temporary hard link could not be removed: ${tmp}` })
        );
      } catch (err) {
        const code = errCode(err);
        if (code === "EEXIST") continue;
        if (!NO_HARD_LINKS.has(code)) throw publishFailed(dir, code);
        linkable = false;
      }
    }
    try {
      // The claim: an exclusive create fails while anything, even a link, holds the name.
      await (await fsp.open(candidate, "wx")).close();
    } catch (err) {
      if (errCode(err) === "EEXIST") continue;
      throw publishFailed(dir, errCode(err));
    }
    try {
      await retryBusy(() => fsp.rename(tmp, candidate));
      return { path: candidate };
    } catch (err) {
      const [left, now] = await Promise.all([fsp.lstat(tmp).catch(() => null), fsp.lstat(candidate).catch(() => null)]);
      // A rename on a share can land and still answer an error: the temp file gone and the export's bytes at the name is a save.
      if (!left && now?.isFile() && now.size === bytes) return { path: candidate };
      // Give the name back while the export is still in the temp file and the name still holds the empty claim.
      if (left && now?.size === 0) await fsp.rm(candidate, { force: true }).catch(() => {});
      throw publishFailed(dir, errCode(err));
    }
  }
  throw new RefusalError(refusal("too_many_copies", `${dir} already holds 999 copies of ${name}.`, "Pass `overwrite: true`, or another folder as `dir`."));
}

/**
 * Write a stream to `dir/name` atomically. Returns the final path and size.
 * With overwrite false, publish under the first unused numbered name
 * (`publishNew`). A cleanup failure after publication returns success with a
 * warning: the completed destination already exists and must not be
 * reported as lost.
 */
export async function writeAtomic(dir: string, name: string, chunks: AsyncIterable<Uint8Array>, overwrite = true): Promise<{ path: string; bytes: number; cleanupWarning?: string }> {
  let finalPath = path.join(dir, name);
  let cleanupWarning: string | undefined;
  try {
    const st = await fsp.lstat(finalPath);
    if (overwrite && st.isDirectory()) throw new RefusalError(refusal("not_a_folder", `${finalPath} is a folder.`, "Pass another folder as `dir`, or remove that folder."));
  } catch (err) {
    if (err instanceof RefusalError) throw err;
  }
  const tmp = path.join(dir, `.${clipBytes(name, 60)}.${randomBytes(6).toString("hex")}.part`);
  const fh = await fsp.open(tmp, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL, 0o644);
  let bytes = 0;
  try {
    for await (const chunk of chunks) {
      await fh.write(chunk);
      bytes += chunk.length;
    }
    await fh.sync();
    await fh.close();
    if (overwrite) await fsp.rename(tmp, finalPath);
    else ({ path: finalPath, cleanupWarning } = await publishNew(dir, name, tmp, bytes));
    const dirHandle = await fsp.open(dir, "r").catch(() => null);
    if (dirHandle) {
      await dirHandle.sync().catch(() => {});
      await dirHandle.close().catch(() => {});
    }
  } catch (err) {
    await fh.close().catch(() => {});
    await fsp.rm(tmp, { force: true });
    throw err;
  }
  return { path: finalPath, bytes, ...(cleanupWarning ? { cleanupWarning } : {}) };
}

/**
 * Write `data` to `root/rel` atomically, making the folders on the way. Every
 * folder must really be inside `root` (no link leads out), and `rel` is a
 * plain relative POSIX path. For a project's own files and its .heypcb/ folder.
 */
export async function writeInside(root: string, rel: string, data: Uint8Array): Promise<string> {
  const parts = rel.split("/");
  if (!rel || path.isAbsolute(rel) || rel.includes("\\") || parts.some((p) => p === "" || p === "." || p === "..")) {
    throw new RefusalError(refusal("unsafe_path", `${rel} is not a plain path inside the project.`, "Nothing was written; report this to HeyPCB."));
  }
  const realRoot = await fsp.realpath(root);
  let dir = realRoot;
  for (const part of parts.slice(0, -1)) {
    dir = path.join(dir, part);
    try {
      await fsp.mkdir(dir, { mode: 0o755 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    const real = await fsp.realpath(dir);
    if (!inside(real, realRoot)) {
      throw new RefusalError(refusal("symlink_escape", `${parts.slice(0, -1).join("/")} in the project folder is a link to ${real}, outside it.`, "Replace the link with a real folder, then call the tool again."));
    }
    dir = real;
  }
  const saved = await writeAtomic(dir, parts[parts.length - 1], (async function* () {
    yield data;
  })());
  return saved.path;
}

/** Existing workspace paths are never read or removed through symlinked parents. */
export async function pathInside(root: string, rel: string): Promise<string> {
  const parts = rel.split("/");
  if (!rel || path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel) || /[\\\x00-\x1f\x7f]/.test(rel) || parts.some((p) => !p || p === "." || p === "..")) {
    throw new RefusalError(refusal("unsafe_path", "A workspace path is not project-relative.", "Nothing was changed; reopen a valid KiCad project."));
  }
  let cur = await fsp.realpath(root);
  for (const part of parts) {
    cur = path.join(cur, part);
    try {
      if ((await fsp.lstat(cur)).isSymbolicLink()) throw new RefusalError(refusal("symlink_escape", `${rel} passes through a symbolic link.`, "Replace the link with a file or folder inside the project."));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  return cur;
}
