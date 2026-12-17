/**
 * Renewing a stored sign-in against the server's own rotation rules
 * (fake-rotation.ts): two processes renewing at once, an answer lost after
 * the server rotated, a process stopped mid-renewal, failures that never
 * left this computer — and in none of them is a spent refresh token sent
 * blindly again (#2424).
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { promises as fsp } from "node:fs";
import http from "node:http";
import { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Auth, mayHaveReached, RESEND_PAUSE_MS, type FetchLike } from "../src/auth.ts";
import { CredentialStore, type LockTimes } from "../src/credentials.ts";
import { RefusalError } from "../src/refusal.ts";
import { startFakeHeypcb } from "./fake-heypcb.ts";
import { RotationModel } from "./fake-rotation.ts";
import { configFor, tmpDir } from "./helpers.ts";

const FIRST = "hpcb_rt_ONEabcdefghijk";
const FIRST_ACCESS = "hpcb_at_ONEabcdefghijk";
const gen = (n: number) => ({ access: `hpcb_at_GEN${n}abcdefghijk`, refresh: `hpcb_rt_GEN${n}abcdefghijk` });
/** Lock times short enough for a test: a holder that stopped beating would be broken in under half a second. */
const FAST_LOCK: LockTimes = { beatMs: 50, staleMs: 300, confirmMs: 150, waitMs: 8_000 };
const CHILD = fileURLToPath(new URL("./renew-child.js", import.meta.url));

const closers: Array<() => Promise<void>> = [];
after(async () => {
  for (const c of closers) await c();
});

async function fakeWith(model: RotationModel) {
  const fake = await startFakeHeypcb({ rotation: model });
  closers.push(fake.close);
  return fake;
}

/** A stored sign-in whose access token has ended, so the next call renews. */
async function signedIn(file: string, base: string): Promise<CredentialStore> {
  const store = new CredentialStore(file);
  await store.put(base, {
    clientId: "heypcb-mcp",
    refreshToken: FIRST,
    accessToken: FIRST_ACCESS,
    accessTokenExpiresAt: new Date(Date.now() - 1000).toISOString(),
    scope: "account:read",
    signedInAt: new Date().toISOString(),
  });
  return store;
}

/** Run `fn` with this package's stderr lines collected instead of printed. */
async function quiet<T>(fn: () => Promise<T>): Promise<{ value: T; lines: string[] }> {
  const lines: string[] = [];
  const write = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => (lines.push(String(chunk)), true)) as typeof process.stderr.write;
  try {
    return { value: await fn(), lines };
  } finally {
    process.stderr.write = write;
  }
}

type ChildRun = { proc: ChildProcess; started: Promise<void>; result: Promise<{ ok: boolean; token?: string; code?: string } | null>; exited: Promise<void> };

/** Another process renewing the same file (renew-child.ts). */
function child(mcpUrl: string, file: string, lockTimes: LockTimes = FAST_LOCK): ChildRun {
  const proc = spawn(process.execPath, [CHILD, mcpUrl, file, FIRST_ACCESS, JSON.stringify(lockTimes)], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let onStart!: () => void;
  const started = new Promise<void>((r) => (onStart = r));
  proc.stdout!.on("data", (c: Buffer) => {
    out += c.toString("utf8");
    if (out.includes('"started"')) onStart();
  });
  proc.stderr!.resume();
  const exited = new Promise<void>((r) => proc.on("exit", () => r()));
  const result = exited.then(() => {
    const last = out.trim().split("\n").filter(Boolean).pop() ?? "";
    const parsed = last ? (JSON.parse(last) as { ok?: boolean; token?: string; code?: string; started?: boolean }) : null;
    return parsed && "ok" in parsed ? (parsed as { ok: boolean; token?: string; code?: string }) : null;
  });
  return { proc, started, result, exited };
}

test("two processes renewing at once against a slow token endpoint: the refresh token is sent once, the second adopts the first's answer, and the sign-in lives", async () => {
  const model = new RotationModel(FIRST);
  model.faults.push({ kind: "slow", ms: 1_200 });
  const fake = await fakeWith(model);
  const config = configFor(fake.mcpUrl);
  const file = path.join(tmpDir(), "credentials.json");
  await signedIn(file, config.apiBase);

  // The answer takes four times the lock's stale time: only a holder that keeps its lock fresh keeps the second process out.
  const runs = [child(fake.mcpUrl, file), child(fake.mcpUrl, file)];
  const results = await Promise.all(runs.map((r) => r.result));
  assert.deepEqual(results, [
    { ok: true, token: gen(1).access },
    { ok: true, token: gen(1).access },
  ]);
  assert.equal(model.presented(FIRST), 1, "the refresh token was sent once");
  assert.deepEqual(
    model.log.map((l) => l.outcome),
    ["rotated"]
  );
  assert.equal(model.ended, null);
  const acc = await new CredentialStore(file).account(config.apiBase);
  assert.equal(acc?.refreshToken, gen(1).refresh);
  assert.equal(acc?.renewal, undefined, "an answered renewal leaves no marker");
  await assert.rejects(fsp.stat(file + ".lock"), "the lock is released");
});

test("an answer lost after the server rotated: the token is sent once more inside the server's window, the server re-rotates, and the sign-in lives", async () => {
  const model = new RotationModel(FIRST);
  model.faults.push({ kind: "drop" });
  const fake = await fakeWith(model);
  const config = configFor(fake.mcpUrl);
  const file = path.join(tmpDir(), "credentials.json");
  const store = await signedIn(file, config.apiBase);
  const slept: number[] = [];
  const auth = new Auth(config, store, { sleep: async (ms) => void slept.push(ms) });

  const { value: token, lines } = await quiet(() => auth.bearer());
  assert.equal(token, gen(2).access);
  assert.deepEqual(
    model.log.map((l) => l.outcome),
    ["rotated", "regrace"]
  );
  assert.deepEqual(slept, [RESEND_PAUSE_MS]);
  assert.ok(lines.some((l) => /no answer/.test(l) && /send 1 of 2/.test(l)), lines.join(""));
  const acc = await store.account(config.apiBase);
  assert.equal(acc?.refreshToken, gen(2).refresh);
  assert.equal(acc?.refreshToken, model.live);
  assert.equal(acc?.renewal, undefined);

  // The kept token is the live one: the next renewal is an ordinary rotation.
  assert.equal(await auth.renew(gen(2).access), gen(3).access);
  assert.equal(model.ended, null);
  assert.equal(model.presented(gen(1).refresh), 0, "the child the lost answer carried is never sent");
});

test("a gateway's 502 after the server rotated is a lost answer too, and is recovered the same way", async () => {
  const model = new RotationModel(FIRST);
  model.faults.push({ kind: "rotateThen", status: 502 });
  const fake = await fakeWith(model);
  const config = configFor(fake.mcpUrl);
  const store = await signedIn(path.join(tmpDir(), "credentials.json"), config.apiBase);
  const auth = new Auth(config, store, { sleep: async () => {} });
  const { value } = await quiet(() => auth.bearer());
  assert.equal(value, gen(2).access);
  assert.deepEqual(
    model.log.map((l) => l.outcome),
    ["rotated", "regrace"]
  );
  assert.equal(model.ended, null);
});

test("a second lost answer ends the sign-in as this client's own sign-out: never a third send, never a reuse", async () => {
  const model = new RotationModel(FIRST);
  model.faults.push({ kind: "drop" }, { kind: "drop" });
  const fake = await fakeWith(model);
  const config = configFor(fake.mcpUrl);
  const store = await signedIn(path.join(tmpDir(), "credentials.json"), config.apiBase);
  const auth = new Auth(config, store, { sleep: async () => {} });

  const { value: err } = await quiet(() => auth.bearer().then(() => null, (e: unknown) => e));
  assert.ok(err instanceof RefusalError, String(err));
  assert.equal(err.refusal.code, "signed_out");
  assert.match(err.refusal.error, /had to end/);
  assert.match(err.refusal.fix, /npx @heypcb\/mcp login/);
  assert.equal(model.presented(FIRST), 2, "sent twice, never a third time");
  assert.equal(model.ended, "client", "ended by the client's revoke, not as a reuse");
  assert.equal(await store.account(config.apiBase), null, "forgotten here");
  assert.equal(auth.missing().code, "signed_out");
});

/** A process killed while the server holds its renewal's answer, after the server rotated. */
async function killedMidRenewal() {
  const model = new RotationModel(FIRST);
  let release!: () => void;
  model.faults.push({ kind: "hold", until: new Promise<void>((r) => (release = r)) });
  const rotated = new Promise<void>((r) => (model.onRotated = r));
  const fake = await fakeWith(model);
  const config = configFor(fake.mcpUrl);
  const file = path.join(tmpDir(), "credentials.json");
  await signedIn(file, config.apiBase);
  const run = child(fake.mcpUrl, file, { beatMs: 5_000, staleMs: 30_000, confirmMs: 12_000, waitMs: 20_000 });
  await rotated;
  run.proc.kill("SIGKILL");
  await run.exited;
  release();
  return { model, config, file };
}

test("a process stopped mid-renewal leaves its marker and its lock; the next process breaks the dead lock at once and re-sends inside the window", async (t) => {
  if (process.platform === "win32") return t.skip("SIGKILL");
  const { model, config, file } = await killedMidRenewal();
  const left = await new CredentialStore(file).account(config.apiBase);
  assert.equal(left?.refreshToken, FIRST);
  assert.equal(left?.renewal?.sends, 1, "the send was marked before it went");
  await fsp.stat(file + ".lock");

  const t0 = Date.now();
  const auth = new Auth(config, new CredentialStore(file), { sleep: async () => {} });
  assert.equal(await auth.renew(FIRST_ACCESS), gen(2).access);
  assert.ok(Date.now() - t0 < 3_000, `a lock whose process is gone is not waited out (${Date.now() - t0} ms)`);
  assert.deepEqual(
    model.log.map((l) => l.outcome),
    ["rotated", "regrace"]
  );
  assert.equal(model.ended, null);
  assert.equal((await new CredentialStore(file).account(config.apiBase))?.refreshToken, model.live);
});

test("a process stopped mid-renewal, and the next renewal past the server's window: the token is not sent again, and the sign-in ends as a sign-out", async (t) => {
  if (process.platform === "win32") return t.skip("SIGKILL");
  const { model, config, file } = await killedMidRenewal();
  const auth = new Auth(config, new CredentialStore(file), { sleep: async () => {}, now: () => Date.now() + 100_000 });
  const { value: err } = await quiet(() => auth.renew(FIRST_ACCESS).then(() => null, (e: unknown) => e));
  assert.ok(err instanceof RefusalError && err.refusal.code === "signed_out", String(err));
  assert.match(err.refusal.error, /window/);
  assert.equal(model.presented(FIRST), 1, "the maybe-spent token was not sent again");
  assert.equal(model.ended, "client");
  assert.equal(await new CredentialStore(file).account(config.apiBase), null);
});

test("a renewal the server answered 503 to (it rotated nothing) keeps the token as it was: no marker, and the next call renews normally", async () => {
  const model = new RotationModel(FIRST);
  model.faults.push({ kind: "status", status: 503, body: { error: "temporarily_unavailable" } });
  const fake = await fakeWith(model);
  const config = configFor(fake.mcpUrl);
  const store = await signedIn(path.join(tmpDir(), "credentials.json"), config.apiBase);
  const auth = new Auth(config, store, { sleep: async () => {} });
  await assert.rejects(auth.bearer(), (e: unknown) => e instanceof RefusalError && e.refusal.code === "auth_unavailable" && e.refusal.retryable === true && /503 temporarily_unavailable/.test(e.refusal.error));
  const acc = await store.account(config.apiBase);
  assert.equal(acc?.refreshToken, FIRST);
  assert.equal(acc?.renewal, undefined);
  assert.equal(await auth.bearer(), gen(1).access);
  assert.equal(model.ended, null);
});

test("a renewal that never left this computer (connection refused) keeps the token unmarked, however many times it fails", async () => {
  const model = new RotationModel(FIRST);
  const fake = await fakeWith(model);
  const config = configFor(fake.mcpUrl);
  const store = await signedIn(path.join(tmpDir(), "credentials.json"), config.apiBase);
  let refuse = 3;
  const fetchImpl: FetchLike = async (input, init) => {
    if (refuse-- > 0) throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), { code: "ECONNREFUSED", syscall: "connect" }) });
    return fetch(input, init);
  };
  const auth = new Auth(config, store, { fetch: fetchImpl, sleep: async () => {}, now: () => Date.now() });
  for (let i = 0; i < 3; i++) {
    await assert.rejects(auth.bearer(), (e: unknown) => e instanceof RefusalError && e.refusal.code === "auth_unavailable" && /ECONNREFUSED/.test(e.refusal.error));
    assert.equal((await store.account(config.apiBase))?.renewal, undefined);
  }
  assert.equal(await auth.bearer(), gen(1).access);
  assert.deepEqual(
    model.log.map((l) => l.outcome),
    ["rotated"]
  );
});

test("an answer read after another process sent the token again is not written over that process's send", async () => {
  const model = new RotationModel(FIRST);
  const fake = await fakeWith(model);
  const config = configFor(fake.mcpUrl);
  const file = path.join(tmpDir(), "credentials.json");
  const store = await signedIn(file, config.apiBase);
  const other = new CredentialStore(file);
  const fetchImpl: FetchLike = async (input, init) => {
    const res = await fetch(input, init);
    // Meanwhile another process re-sent the same token and marked it as its own send.
    const acc = (await other.account(config.apiBase))!;
    await other.put(config.apiBase, { ...acc, renewal: { ...acc.renewal!, sends: 2, id: "another-process" } });
    return res;
  };
  const auth = new Auth(config, store, { fetch: fetchImpl, sleep: async () => {} });
  const { value, lines } = await quiet(() => auth.bearer());
  assert.equal(value, gen(1).access, "this call still gets the access token it was answered");
  const acc = await store.account(config.apiBase);
  assert.equal(acc?.refreshToken, FIRST, "the file is left to the later send");
  assert.equal(acc?.renewal?.id, "another-process");
  assert.ok(lines.some((l) => /another process renewed/.test(l)));
});

test("settle() waits for a renewal in flight, so a stopping process writes its answer", async () => {
  const model = new RotationModel(FIRST);
  model.faults.push({ kind: "slow", ms: 300 });
  const fake = await fakeWith(model);
  const config = configFor(fake.mcpUrl);
  const store = await signedIn(path.join(tmpDir(), "credentials.json"), config.apiBase);
  const auth = new Auth(config, store);
  const pending = auth.bearer();
  await new Promise((r) => setTimeout(r, 50));
  await auth.settle(5_000);
  assert.equal((await store.account(config.apiBase))?.refreshToken, gen(1).refresh, "written before settle returned");
  assert.equal(await pending, gen(1).access);
  await auth.settle(5_000); // nothing in flight: returns at once
});

test("what may have reached the server, from Node's own fetch failures: refused is not sent; a dropped connection and a timeout may have been", async () => {
  // Refused: a port nothing listens on.
  const closed = http.createServer();
  await new Promise<void>((r) => closed.listen(0, "127.0.0.1", () => r()));
  const port = (closed.address() as AddressInfo).port;
  await new Promise<void>((r) => closed.close(() => r()));
  const refused = await fetch(`http://127.0.0.1:${port}/oauth/token`, { method: "POST", body: "x" }).then(() => null, (e: unknown) => e);
  assert.ok(refused, "the request failed");
  assert.equal(mayHaveReached(refused), false, `refused: ${String((refused as { cause?: unknown }).cause)}`);
  assert.equal(mayHaveReached(Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("getaddrinfo ENOTFOUND api.heypcb.ai"), { code: "ENOTFOUND" }) })), false);

  // Dropped after the request arrived, and no answer in time.
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.url === "/drop") res.destroy();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  closers.push(
    () =>
      new Promise<void>((r) => {
        server.closeAllConnections?.();
        server.close(() => r());
      })
  );
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const dropped = await fetch(`${base}/drop`, { method: "POST", body: "x" }).then(() => null, (e: unknown) => e);
  assert.equal(mayHaveReached(dropped), true, `dropped: ${String((dropped as { cause?: unknown }).cause)}`);
  const timedOut = await fetch(`${base}/hang`, { method: "POST", body: "x", signal: AbortSignal.timeout(100) }).then(() => null, (e: unknown) => e);
  assert.equal(mayHaveReached(timedOut), true, "a timeout may come after the server rotated");
  assert.equal(mayHaveReached(new Error("something else")), true, "an unknown failure is never taken as unsent");

  // Codes that are "before the request" only from connect(): on an open or reused socket the request may be delivered.
  const failed = (cause: Record<string, unknown>) => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(String(cause.message ?? "x")), cause) });
  assert.equal(mayHaveReached(failed({ code: "ETIMEDOUT", syscall: "connect" })), false);
  assert.equal(mayHaveReached(failed({ code: "ETIMEDOUT", syscall: "read" })), true, "read ETIMEDOUT");
  assert.equal(mayHaveReached(failed({ code: "EHOSTUNREACH", syscall: "write" })), true, "write EHOSTUNREACH");
  assert.equal(mayHaveReached(failed({ code: "ECONNREFUSED" })), true, "no syscall named: not taken as unsent");
  // The TLS handshake: nothing of the request goes before it completes.
  assert.equal(mayHaveReached(failed({ code: "ECONNRESET", message: "Client network socket disconnected before secure TLS connection was established" })), false);
  assert.equal(mayHaveReached(failed({ code: "ECONNRESET", message: "read ECONNRESET", syscall: "read" })), true);
  assert.equal(mayHaveReached(failed({ code: "ERR_SSL_WRONG_VERSION_NUMBER" })), false);
  assert.equal(mayHaveReached(failed({ code: "EPROTO" })), false);
  // Every address tried in turn: unsent only when every attempt was.
  const attempt = (code: string, syscall: string) => Object.assign(new Error(`${syscall} ${code}`), { code, syscall });
  const all = (errors: Error[]) => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new AggregateError(errors, "all failed"), { code: "ETIMEDOUT" }) });
  assert.equal(mayHaveReached(all([attempt("ETIMEDOUT", "connect"), attempt("ECONNREFUSED", "connect")])), false);
  assert.equal(mayHaveReached(all([attempt("ETIMEDOUT", "connect"), attempt("ECONNRESET", "read")])), true);
});
