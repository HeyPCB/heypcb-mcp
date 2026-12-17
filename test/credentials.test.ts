import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { configDir, CredentialStore, PIDNS, type LockTimes, type StoredAccount } from "../src/credentials.ts";
import { RefusalError } from "../src/refusal.ts";
import { tmpDir, sleep } from "./helpers.ts";

const acc = (rt: string): StoredAccount => ({
  clientId: "heypcb-mcp",
  refreshToken: rt,
  accessToken: null,
  accessTokenExpiresAt: null,
  scope: "account:read",
  signedInAt: "2026-10-11T00:00:00.000Z",
});

test("where the sign-in lives: XDG on Linux, ~/.config elsewhere, %APPDATA% on Windows, HEYPCB_CONFIG_DIR over all", () => {
  assert.equal(configDir({}, "linux", "/home/ada"), path.join("/home/ada", ".config", "heypcb"));
  assert.equal(configDir({}, "darwin", "/Users/ada"), path.join("/Users/ada", ".config", "heypcb"));
  assert.equal(configDir({ XDG_CONFIG_HOME: "/xdg" }, "linux", "/home/ada"), path.join("/xdg", "heypcb"));
  assert.equal(configDir({ XDG_CONFIG_HOME: "relative/xdg" }, "linux", "/home/ada"), path.join("/home/ada", ".config", "heypcb"), "a relative XDG_CONFIG_HOME is ignored");
  assert.equal(configDir({ APPDATA: "C:\\Users\\ada\\AppData\\Roaming" }, "win32", "C:\\Users\\ada"), path.join("C:\\Users\\ada\\AppData\\Roaming", "heypcb"));
  assert.equal(configDir({ HEYPCB_CONFIG_DIR: "/custom" }, "linux", "/home/ada"), path.resolve("/custom"));
});

test("the file is written 0600 in a 0700 folder, atomically, one entry per API host", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX modes");
  const dir = path.join(tmpDir(), "heypcb");
  const store = new CredentialStore(path.join(dir, "credentials.json"));
  await store.put("https://api.heypcb.ai", acc("hpcb_rt_PROD"));
  await store.put("http://127.0.0.1:3000", acc("hpcb_rt_DEV"));
  assert.equal((await fsp.stat(store.file)).mode & 0o777, 0o600);
  assert.equal((await fsp.stat(dir)).mode & 0o777, 0o700);
  assert.equal((await store.account("https://api.heypcb.ai"))?.refreshToken, "hpcb_rt_PROD");
  assert.equal((await store.account("http://127.0.0.1:3000"))?.refreshToken, "hpcb_rt_DEV");
  assert.deepEqual((await fsp.readdir(dir)).sort(), ["credentials.json"], "no temp file is left behind");
  await store.put("http://127.0.0.1:3000", null);
  assert.equal(await store.account("http://127.0.0.1:3000"), null);
  assert.ok(await store.account("https://api.heypcb.ai"));
  await store.put("https://api.heypcb.ai", null);
  await assert.rejects(fsp.stat(store.file), "the last entry removed removes the file");
});

test("a file someone made readable by others is set back to 0600 when read", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX modes");
  const store = new CredentialStore(path.join(tmpDir(), "credentials.json"));
  await store.put("https://api.heypcb.ai", acc("hpcb_rt_X"));
  await fsp.chmod(store.file, 0o644);
  const write = process.stderr.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    await store.read();
  } finally {
    process.stderr.write = write;
  }
  assert.equal((await fsp.stat(store.file)).mode & 0o777, 0o600);
});

test("a missing or corrupt file reads as signed out, never as an error", async () => {
  const store = new CredentialStore(path.join(tmpDir(), "credentials.json"));
  assert.deepEqual(await store.read(), { version: 1, accounts: {} });
  await fsp.writeFile(store.file, "{not json", { mode: 0o600 });
  const write = process.stderr.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    assert.deepEqual(await store.read(), { version: 1, accounts: {} });
  } finally {
    process.stderr.write = write;
  }
});

test("the lock lets one holder in at a time, and a stale lock is broken", async () => {
  const store = new CredentialStore(path.join(tmpDir(), "credentials.json"));
  const order: string[] = [];
  await Promise.all(
    ["a", "b", "c"].map((name) =>
      store.withLock(async () => {
        order.push(`${name}+`);
        await sleep(20);
        order.push(`${name}-`);
      })
    )
  );
  for (let i = 0; i < order.length; i += 2) assert.equal(order[i].slice(0, 1), order[i + 1].slice(0, 1), `no overlap: ${order.join(" ")}`);
  // A lock left by a process that died 31 s ago is not waited on.
  const lock = store.file + ".lock";
  await fsp.writeFile(lock, "999999");
  const old = new Date(Date.now() - 31_000);
  await fsp.utimes(lock, old, old);
  const t0 = Date.now();
  await store.withLock(async () => {});
  assert.ok(Date.now() - t0 < 2000);
});

const FAST: LockTimes = { beatMs: 40, staleMs: 200, confirmMs: 150, waitMs: 5_000 };

/** The id of a process that has exited (and been reaped). */
async function deadPid(): Promise<number> {
  const p = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise((r) => p.on("exit", r));
  return p.pid!;
}

test("a holder keeps its lock fresh however long it holds it: a waiter is kept out for the whole hold, never for a stale time (#2424)", async () => {
  const file = path.join(tmpDir(), "credentials.json");
  const a = new CredentialStore(file, { lockTimes: FAST });
  const b = new CredentialStore(file, { lockTimes: FAST });
  const order: string[] = [];
  let entered!: () => void;
  const inA = new Promise<void>((r) => (entered = r));
  const holding = a.withLock(async () => {
    order.push("a+");
    entered();
    await sleep(1_000); // five stale times
    order.push("a-");
  });
  await inA;
  await b.withLock(async () => {
    order.push("b+");
  });
  await holding;
  assert.deepEqual(order, ["a+", "a-", "b+"]);
});

test("a lock whose process has exited is broken at once; one whose process runs but stopped touching it, only after the waiter watched it stay untouched", async () => {
  const file = path.join(tmpDir(), "credentials.json");
  const lock = file + ".lock";
  const store = new CredentialStore(file, { lockTimes: FAST });
  // A process of this computer that is gone, its lock touched just now.
  await fsp.writeFile(lock, JSON.stringify({ pid: await deadPid(), host: os.hostname(), pidns: PIDNS, id: "gone" }) + "\n");
  let t0 = Date.now();
  await store.withLock(async () => {});
  assert.ok(Date.now() - t0 < FAST.staleMs, `broken at once (${Date.now() - t0} ms)`);

  // 0.1.8's lock format, of a process that runs (this one), untouched for a while: an old holder that stopped beating.
  await fsp.writeFile(lock, `${process.pid} ${new Date().toISOString()}\n`);
  const old = new Date(Date.now() - 10_000);
  await fsp.utimes(lock, old, old);
  t0 = Date.now();
  await store.withLock(async () => {});
  const waited = Date.now() - t0;
  assert.ok(waited >= FAST.confirmMs && waited < 2_000, `watched for the confirm time, then broken (${waited} ms)`);

  // Another computer's lock, fresh: waited for, not broken.
  await fsp.writeFile(lock, JSON.stringify({ pid: 1, host: "another-computer", id: "x" }) + "\n");
  const short = new CredentialStore(file, { lockTimes: { ...FAST, waitMs: 300 } });
  const beat = setInterval(() => {
    const t = new Date();
    fsp.utimes(lock, t, t).catch(() => {});
  }, 40);
  try {
    await assert.rejects(short.withLock(async () => {}), (e: unknown) => e instanceof RefusalError && e.refusal.code === "credentials_busy" && e.refusal.retryable === true);
  } finally {
    clearInterval(beat);
  }
  assert.match(await fsp.readFile(lock, "utf8"), /another-computer/, "left alone");
});

test("a holder whose lock was taken over knows it, and its release leaves the new holder's lock in place", async () => {
  const file = path.join(tmpDir(), "credentials.json");
  const lock = file + ".lock";
  const store = new CredentialStore(file, { lockTimes: FAST });
  const theirs = JSON.stringify({ pid: process.pid, host: os.hostname(), pidns: PIDNS, id: "the-new-holder" }) + "\n";
  await store.withLock(async (held) => {
    assert.equal(await held.held(), true);
    await fsp.rm(lock);
    await fsp.writeFile(lock, theirs);
    assert.equal(await held.held(), false);
  });
  assert.equal(await fsp.readFile(lock, "utf8"), theirs);
});

test("waiters racing to break one dead lock: one of them holds it at a time", async () => {
  const file = path.join(tmpDir(), "credentials.json");
  await fsp.writeFile(file + ".lock", JSON.stringify({ pid: await deadPid(), host: os.hostname(), pidns: PIDNS, id: "gone" }) + "\n");
  const inside: string[] = [];
  let overlap = false;
  await Promise.all(
    ["a", "b", "c", "d", "e"].map((name) =>
      new CredentialStore(file, { lockTimes: FAST }).withLock(async () => {
        if (inside.length) overlap = true;
        inside.push(name);
        await sleep(30);
        inside.pop();
      })
    )
  );
  assert.equal(overlap, false);
  await assert.rejects(fsp.stat(file + ".lock"), "released");
  assert.deepEqual((await fsp.readdir(path.dirname(file))).filter((f) => f.endsWith(".break")), [], "the breaking guard is gone");
});

test("a lock of another PID namespace is never judged by its process id here", async () => {
  const file = path.join(tmpDir(), "credentials.json");
  const lock = file + ".lock";
  // The same computer's name, another namespace's process (a container, a sandboxed app): its pid means nothing here.
  // It keeps its lock fresh, so only the pid could break it — and here the pid is one that has exited.
  await fsp.writeFile(lock, JSON.stringify({ pid: await deadPid(), host: os.hostname(), pidns: "pid:[4026531999]", id: "x" }) + "\n");
  const store = new CredentialStore(file, { lockTimes: { ...FAST, waitMs: 300 } });
  const beat = setInterval(() => {
    const t = new Date();
    fsp.utimes(lock, t, t).catch(() => {});
  }, 40);
  try {
    await assert.rejects(store.withLock(async () => {}), (e: unknown) => e instanceof RefusalError && e.refusal.code === "credentials_busy");
  } finally {
    clearInterval(beat);
  }
  assert.match(await fsp.readFile(lock, "utf8"), /4026531999/, "left alone");
});

test("a lock this holder cannot read for a moment is not given up: it keeps beating and is still held", async (t) => {
  if (process.platform === "win32" || process.getuid?.() === 0) return t.skip("POSIX modes, not root");
  const file = path.join(tmpDir(), "credentials.json");
  const lock = file + ".lock";
  const store = new CredentialStore(file, { lockTimes: FAST });
  await store.withLock(async (held) => {
    await fsp.chmod(lock, 0o000); // every read now fails EACCES
    await sleep(FAST.beatMs * 4);
    await fsp.chmod(lock, 0o600);
    assert.equal(await held.held(), true);
  });
  await assert.rejects(fsp.stat(lock), "released");
});

test("a renewal marker that is not one reads as two sends long ago, never as none", async () => {
  const store = new CredentialStore(path.join(tmpDir(), "credentials.json"));
  await store.put("https://api.heypcb.ai", { ...acc("hpcb_rt_X"), renewal: { sentAt: "yesterday", sends: 1, id: "x" } });
  const read = await store.account("https://api.heypcb.ai");
  assert.equal(read?.renewal?.sends, 2);
  assert.equal(Date.parse(read!.renewal!.sentAt), 0);
});

test("a live credentials lock is refreshed, so another process does not steal it", async () => {
  const store = new CredentialStore(path.join(tmpDir(), "credentials.json"));
  const lock = store.file + ".lock";
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const held = store.withLock(() => gate, { staleMs: 80, heartbeatMs: 25, waitMs: 500 });
  await sleep(120);
  const age = Date.now() - (await fsp.stat(lock)).mtimeMs;
  assert.ok(age < 70, `lock age ${age}ms`);
  let entered = false;
  await assert.rejects(
    store.withLock(async () => {
      entered = true;
    }, { staleMs: 80, heartbeatMs: 25, waitMs: 40 }),
    (err: unknown) => err instanceof RefusalError && err.refusal.code === "credentials_busy"
  );
  assert.equal(entered, false);
  release();
  await held;
});

test("writing over an unreadable sign-in file keeps the old bytes aside", async () => {
  const store = new CredentialStore(path.join(tmpDir(), "credentials.json"));
  await fsp.mkdir(store.dir, { recursive: true });
  await fsp.writeFile(store.file, "{not json", { mode: 0o600 });
  await store.put("https://api.heypcb.ai", acc("hpcb_rt_NEW"));
  assert.equal((await store.account("https://api.heypcb.ai"))?.refreshToken, "hpcb_rt_NEW");
  assert.equal(await fsp.readFile(store.file + ".broken", "utf8"), "{not json");
});
