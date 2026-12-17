/**
 * The stored sign-in: `credentials.json`, mode 0600, in
 *   - `%APPDATA%\heypcb\` on Windows,
 *   - `$XDG_CONFIG_HOME/heypcb/` (default `~/.config/heypcb/`) elsewhere,
 *   - `$HEYPCB_CONFIG_DIR/` when that is set.
 *
 * One file, one entry per API host (`accounts["https://api.heypcb.ai"]`), so
 * a dev server's sign-in is never sent to production or the other way round.
 *
 * Every write is atomic (a 0600 temp file in the same folder, fsync, rename),
 * and every change that ROTATES a token is made under `credentials.json.lock`:
 * several agents on one computer each run their own `@heypcb/mcp`, and a
 * refresh token is rotated on every use — two processes rotating the same one
 * would look like a stolen token to the server (a spent refresh token
 * presented again ends the whole sign-in) and sign both out. Under the lock a
 * process re-reads the file first and adopts a rotation another process
 * already made.
 *
 * The lock names its holder (process id, computer, a random id), and the
 * holder touches it every few seconds while it holds it, so a slow rotation
 * keeps its lock however long its request takes. A waiter breaks a lock only
 * when its holder is gone: a process id no longer running on this computer,
 * or a lock nobody has touched for half a minute that the waiter itself then
 * watches stay untouched. Releasing removes the lock only while it is still
 * this holder's. Before #2424 the lock was broken as stale after 30 s — the
 * token request's own timeout — so a second process could present the same
 * refresh token while the first one's rotation still ran, and the first
 * one's release then removed the second one's lock.
 */
import { promises as fsp, readlinkSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomBytes } from "node:crypto";
import { sleep } from "./http.ts";
import { refusal, RefusalError } from "./refusal.ts";

export type StoredAccount = {
  clientId: string;
  refreshToken: string;
  accessToken: string | null;
  /** ISO time the access token stops working. */
  accessTokenExpiresAt: string | null;
  scope: string;
  signedInAt: string;
  email?: string | null;
  /**
   * A renewal of `refreshToken` was sent and its answer never read: it timed
   * out, the connection dropped after the request went, the server answered
   * 5xx, or the process stopped while it waited. The server may have spent
   * the token. Written BEFORE each send, so a process killed mid-request
   * leaves it behind; `Auth.rotate` (auth.ts) reads it.
   */
  renewal?: Renewal;
};

/**
 * `sentAt`: when the first unanswered send of this refresh token went (the
 * server's 120 s re-rotation window counts from its first rotation).
 * `sends`: how many sends of it may have reached the server (at most 2: the
 * rotation and its one re-rotation). `id`: the latest send's own id, so a
 * process whose answer arrives after another process sent again does not
 * write over that one's answer.
 */
export type Renewal = { sentAt: string; sends: number; id: string };

export type CredentialsFile = { version: 1; accounts: Record<string, StoredAccount> };

export function configDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home: string = os.homedir()): string {
  if (env.HEYPCB_CONFIG_DIR && env.HEYPCB_CONFIG_DIR.trim()) return path.resolve(env.HEYPCB_CONFIG_DIR.trim());
  if (platform === "win32") {
    const appData = (env.APPDATA || "").trim();
    return path.join(appData || path.join(home, "AppData", "Roaming"), "heypcb");
  }
  const xdg = (env.XDG_CONFIG_HOME || "").trim();
  // The XDG spec ignores a relative XDG_CONFIG_HOME.
  return path.join(xdg && path.isAbsolute(xdg) ? xdg : path.join(home, ".config"), "heypcb");
}

export function credentialsPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(configDir(env), "credentials.json");
}

/**
 * The lock's times. A holder touches its lock every `beatMs`. A lock is old
 * once untouched for `staleMs` — six missed beats, a time about the holder
 * and not about how long its request takes — and a waiter breaks an old lock
 * whose holder may still be running only after watching it stay untouched
 * for `confirmMs` itself: a computer waking from sleep finds every lock old
 * at once, before the live holder's next beat. A waiter gives up after
 * `waitMs` with a retryable refusal, and never presents a token it could not
 * lock.
 */
export type LockTimes = { beatMs: number; staleMs: number; confirmMs: number; waitMs: number };
export const LOCK_TIMES: LockTimes = { beatMs: 5_000, staleMs: 30_000, confirmMs: 12_000, waitMs: 20_000 };

/**
 * One call's own times, over the store's: `heartbeatMs` is `beatMs`. A
 * `staleMs` given without a beat beats six times inside it, as the defaults do.
 */
type LockOptions = { staleMs?: number; waitMs?: number; heartbeatMs?: number };

/**
 * What a lock file says about its holder: its process id, the computer, the
 * PID namespace on Linux (`pidns`), and the holder's own random id. 0.1.8
 * and older wrote `<pid> <iso>`: no computer, no namespace, no id.
 */
type LockOwner = { pid: number | null; host: string | null; pidns: string; id: string | null };

function readOwner(text: string): LockOwner {
  try {
    const o = JSON.parse(text) as { pid?: unknown; host?: unknown; pidns?: unknown; id?: unknown } | null;
    if (o && typeof o === "object") {
      return {
        pid: typeof o.pid === "number" ? o.pid : null,
        host: typeof o.host === "string" ? o.host : null,
        pidns: typeof o.pidns === "string" ? o.pidns : "",
        id: typeof o.id === "string" ? o.id : null,
      };
    }
  } catch {
    /* the old format */
  }
  const m = /^(\d+)(?:\s|$)/.exec(text);
  return { pid: m ? Number(m[1]) : null, host: null, pidns: "", id: null };
}

/**
 * This process's PID namespace on Linux, or "" elsewhere (or unreadable). A
 * container or a sandboxed app sharing the hostname and this folder sees its
 * own process ids: another namespace's pid is never asked about here.
 */
export const PIDNS: string = (() => {
  if (process.platform !== "linux") return "";
  try {
    return readlinkSync("/proc/self/ns/pid");
  } catch {
    return "";
  }
})();

/** Whether process `pid` may be running on this computer: false only when it certainly is not. */
function processRuns(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: it runs, as another user.
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * The holder is certainly gone: a process of this computer, and of this PID
 * namespace, that no longer runs. An old lock names neither; it was written
 * here (0.1.8 and older kept no lock anywhere else), so its process id is
 * asked here too.
 */
function holderGone(owner: LockOwner): boolean {
  if (owner.pid === null) return false;
  if (owner.host !== null && (owner.host !== os.hostname() || owner.pidns !== PIDNS)) return false;
  return !processRuns(owner.pid);
}

/** What `withLock` hands the function it runs. */
export type HeldLock = {
  /** The lock is still this holder's: nobody broke it and took it over. */
  held(): Promise<boolean>;
};

function isRenewal(v: unknown): v is Renewal {
  const r = v as Partial<Renewal> | null;
  return !!r && typeof r.sentAt === "string" && Number.isFinite(Date.parse(r.sentAt)) && typeof r.sends === "number" && r.sends >= 1 && typeof r.id === "string";
}

function isAccount(v: unknown): v is StoredAccount {
  if (!v || typeof v !== "object") return false;
  const a = v as Record<string, unknown>;
  return typeof a.refreshToken === "string" && a.refreshToken.length > 0 && typeof a.clientId === "string";
}

/**
 * An account as read. A `renewal` that is not one (a hand edit, a torn
 * future format) reads as two sends long ago, never as none: it may have
 * reached the server, and presenting its token again could end the sign-in.
 */
function readAccount(a: StoredAccount): StoredAccount {
  if (a.renewal === undefined || isRenewal(a.renewal)) return a;
  return { ...a, renewal: { sentAt: new Date(0).toISOString(), sends: 2, id: "unreadable" } };
}

export class CredentialStore {
  readonly file: string;
  private readonly lockTimes: LockTimes;
  constructor(file: string, opts: { lockTimes?: Partial<LockTimes> } = {}) {
    this.file = file;
    this.lockTimes = { ...LOCK_TIMES, ...opts.lockTimes };
  }

  get dir(): string {
    return path.dirname(this.file);
  }

  get lockFile(): string {
    return this.file + ".lock";
  }

  /** The whole file; an absent or unreadable file is an empty one (never thrown). */
  async read(): Promise<CredentialsFile> {
    let text: string;
    try {
      text = await fsp.readFile(this.file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, accounts: {} };
      throw new RefusalError(
        refusal("credentials_unreadable", `HeyPCB could not read its sign-in file ${this.file} (${(err as Error).message}).`, "Check the file's permissions, or delete it and run `npx @heypcb/mcp login` again.")
      );
    }
    await this.tightenMode();
    try {
      const parsed = JSON.parse(text) as Partial<CredentialsFile>;
      const accounts: Record<string, StoredAccount> = {};
      for (const [base, acc] of Object.entries(parsed.accounts ?? {})) if (isAccount(acc)) accounts[base] = readAccount(acc);
      return { version: 1, accounts };
    } catch {
      process.stderr.write(`[heypcb-mcp] ${this.file} is not valid JSON; treating it as signed out.\n`);
      return { version: 1, accounts: {} };
    }
  }

  async account(base: string): Promise<StoredAccount | null> {
    return (await this.read()).accounts[base] ?? null;
  }

  /** Write `accounts[base]` (or remove it with `null`). Call under `withLock` when rotating. */
  async put(base: string, account: StoredAccount | null): Promise<void> {
    await this.quarantineUnreadable();
    const cur = await this.read();
    if (account) cur.accounts[base] = account;
    else delete cur.accounts[base];
    if (Object.keys(cur.accounts).length === 0) {
      await fsp.rm(this.file, { force: true });
      return;
    }
    await this.writeAtomic(JSON.stringify(cur, null, 2) + "\n");
  }

  private async writeAtomic(text: string): Promise<void> {
    await fsp.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const tmp = path.join(this.dir, `.credentials.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
    const fh = await fsp.open(tmp, "wx", 0o600);
    try {
      await fh.writeFile(text, "utf8");
      await fh.sync();
    } finally {
      await fh.close();
    }
    try {
      if (process.platform !== "win32") await fsp.chmod(tmp, 0o600);
      await fsp.rename(tmp, this.file);
    } catch (err) {
      await fsp.rm(tmp, { force: true });
      throw err;
    }
  }

  /**
   * A file that does not parse is moved aside before a write replaces it, so
   * the bytes are not destroyed. A missing file is left missing.
   */
  private async quarantineUnreadable(): Promise<void> {
    let text: string;
    try {
      text = await fsp.readFile(this.file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    try {
      JSON.parse(text);
    } catch {
      const broken = `${this.file}.broken`;
      try {
        await fsp.rename(this.file, broken);
      } catch {
        await fsp.copyFile(this.file, broken);
        await fsp.rm(this.file, { force: true });
      }
    }
  }

  /** A file someone loosened is put back to 0600 (POSIX only). */
  private async tightenMode(): Promise<void> {
    if (process.platform === "win32") return;
    try {
      const st = await fsp.stat(this.file);
      if ((st.mode & 0o077) !== 0) {
        await fsp.chmod(this.file, 0o600);
        process.stderr.write(`[heypcb-mcp] ${this.file} was readable by other users; set it back to 0600.\n`);
      }
    } catch {
      /* gone meanwhile */
    }
  }

  /**
   * Run `fn` holding `credentials.json.lock` (one process at a time on this
   * computer). `fn` is handed the lock, to ask before a write whether it is
   * still this holder's.
   */
  async withLock<T>(fn: (lock: HeldLock) => Promise<T>, opts: LockOptions = {}): Promise<T> {
    await fsp.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const lockPath = this.lockFile;
    const { confirmMs } = this.lockTimes;
    const staleMs = opts.staleMs ?? this.lockTimes.staleMs;
    const waitMs = opts.waitMs ?? this.lockTimes.waitMs;
    const beatMs = opts.heartbeatMs ?? (opts.staleMs !== undefined ? Math.max(1, Math.floor(opts.staleMs / 6)) : this.lockTimes.beatMs);
    const id = randomBytes(9).toString("hex");
    const started = Date.now();
    // The old lock this waiter watches: its mtime, and since when the waiter has seen it unchanged.
    let watched: { mtimeMs: number; since: number } | null = null;
    for (;;) {
      try {
        const fh = await fsp.open(lockPath, "wx", 0o600);
        try {
          await fh.writeFile(JSON.stringify({ pid: process.pid, host: os.hostname(), pidns: PIDNS, id, at: new Date().toISOString() }) + "\n");
        } catch (err) {
          // A lock that names nobody (a full disk) is not left for others to wait out.
          await fh.close().catch(() => {});
          await fsp.rm(lockPath, { force: true });
          throw err;
        }
        await fh.close();
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
      let text: string;
      let mtimeMs: number;
      try {
        [text, mtimeMs] = await Promise.all([fsp.readFile(lockPath, "utf8"), fsp.stat(lockPath).then((st) => st.mtimeMs)]);
      } catch {
        continue; // released meanwhile
      }
      // A lock created but not yet written is its holder's first instant: never judged.
      let gone = text.length > 0 && holderGone(readOwner(text));
      if (!gone && Date.now() - mtimeMs > staleMs) {
        if (!watched || watched.mtimeMs !== mtimeMs) watched = { mtimeMs, since: Date.now() };
        gone = Date.now() - watched.since >= confirmMs;
      } else if (!gone) {
        watched = null;
      }
      if (gone) {
        await this.breakLock(text);
        watched = null;
        continue;
      }
      if (Date.now() - started > waitMs) {
        throw new RefusalError(
          refusal("credentials_busy", "Another HeyPCB process on this computer is holding the sign-in file.", "Call the tool again in a few seconds.", { retryable: true })
        );
      }
      await sleep(50 + Math.floor(Math.random() * 100));
    }

    // Whose the lock is now. A read that fails for another reason than "gone" (EMFILE, EBUSY) is not a lost lock: that beat is skipped.
    const whose = async (): Promise<"mine" | "other" | "unknown"> => {
      try {
        return readOwner(await fsp.readFile(lockPath, "utf8")).id === id ? "mine" : "other";
      } catch (err) {
        return (err as NodeJS.ErrnoException).code === "ENOENT" ? "other" : "unknown";
      }
    };
    let lost = false;
    const beat = setInterval(() => {
      void (async () => {
        if (lost) return;
        const w = await whose();
        if (w === "other") lost = true;
        if (w !== "mine") return;
        const t = new Date();
        await fsp.utimes(lockPath, t, t).catch(() => {});
      })();
    }, beatMs);
    beat.unref();
    // Asked once more after a moment when the read failed; still unreadable reads as not held.
    const settled = async () => {
      const w = await whose();
      if (w !== "unknown") return w;
      await sleep(50);
      return whose();
    };
    try {
      return await fn({ held: async () => !lost && (await settled()) === "mine" });
    } finally {
      clearInterval(beat);
      // Still unreadable: left for the age rule, never removed unseen.
      if ((await settled()) === "mine") await fsp.rm(lockPath, { force: true });
    }
  }

  /**
   * Remove the lock judged gone, and never one made since. Breaking takes a
   * second, short lock first (`credentials.json.lock.break`, made with `wx`),
   * so one waiter breaks at a time; it reads the lock again under it and
   * removes it only while it is still the one judged. Nothing else removes a
   * lock but its own holder, so between that read and the removal no other
   * lock can take its place: of two waiters that judged one dead lock, the
   * second finds the first's fresh lock and leaves it.
   */
  private async breakLock(judged: string): Promise<void> {
    const guard = this.lockFile + ".break";
    try {
      await (await fsp.open(guard, "wx", 0o600)).close();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") return;
      // Held for an instant: one older than this was left by a breaker that died.
      try {
        if (Date.now() - (await fsp.stat(guard)).mtimeMs > BREAK_GUARD_STALE_MS) await fsp.rm(guard, { force: true });
      } catch {
        /* gone meanwhile */
      }
      return;
    }
    try {
      let now: string | null = null;
      try {
        now = await fsp.readFile(this.lockFile, "utf8");
      } catch {
        /* gone meanwhile */
      }
      if (now === judged) await fsp.rm(this.lockFile, { force: true });
    } finally {
      await fsp.rm(guard, { force: true });
    }
  }
}

/** The breaking guard is held for two file operations; one this old was left by a process that died holding it. */
const BREAK_GUARD_STALE_MS = 10_000;
