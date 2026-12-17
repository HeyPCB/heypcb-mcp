/**
 * Who this process is signed in as, and the bearer for the next request.
 *
 * Two ways in, in this order:
 *   1. `HEYPCB_API_KEY` — a personal key (`hpcb_pk_…`) made in heypcb.ai
 *      Settings → Devices & API keys. Sent as it is; never refreshed.
 *   2. A stored sign-in from `npx @heypcb/mcp login` (the device code,
 *      RFC 8628, client `heypcb-mcp`): a 1-hour access token and a rotating
 *      refresh token in credentials.json (credentials.ts).
 *
 * A refresh is single-flight inside the process AND across processes (the
 * file lock): the server treats a rotated refresh token presented again as
 * theft and ends the whole sign-in.
 *
 * A renewal whose answer was never read is not replayed blindly (#2424). The
 * house rule is never to auto-replay a timed-out non-idempotent request. A
 * refresh is the one request the server makes safe to present once more:
 * contract amendment A9 re-rotates a spent refresh token presented again
 * within 120 s of its rotation, ONCE, for exactly this client, and treats any
 * other second use as theft. So the store records each send before it goes
 * (`StoredAccount.renewal`), and is read back before each decision. A send
 * that may have reached the server and came back with no answer is sent that
 * one more time, inside the window. The server refuses a refresh unrotated
 * once it has held it 20 s, so the first send can never overtake its own
 * re-send after this client's 30 s timeout. A token that cannot be sent again
 * safely — its one re-send spent, or the window gone by — ends the sign-in
 * here and on the server as this client's own sign-out, never as a reuse.
 */
import os from "node:os";
import { randomBytes } from "node:crypto";
import { CLIENT_ID, SCOPES, settingsKeysUrl, type Config } from "./config.ts";
import { CredentialStore, type HeldLock, type StoredAccount } from "./credentials.ts";
import { refusal, RefusalError, type Refusal } from "./refusal.ts";

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

/** Seconds of slack before an access token's own end: renew a little early. */
const EARLY_S = 60;

/** The token request's own timeout. */
export const TOKEN_TIMEOUT_MS = 30_000;
/**
 * A renewal whose answer was lost is sent again only this soon after its
 * first send: the server re-rotates within 120 s of the rotation, and the
 * margin covers the re-send's own trip.
 */
export const RESEND_WITHIN_MS = 90_000;
/** The pause before that one re-send. */
export const RESEND_PAUSE_MS = 2_000;
/** How long a stopping process waits for a renewal in flight (`Auth.settle`). */
export const SETTLE_MS = 12_000;
/** The rotation and its one re-rotation: the most sends of one refresh token that may reach the server. */
const MAX_SENDS = 2;

/**
 * Failures that happen before a byte of the request leaves this computer,
 * wherever they are raised: no address (the name lookup), undici's own
 * connect timeout, a certificate refused during the TLS handshake (no request
 * byte is sent before the handshake completes).
 */
const NOT_SENT_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "EAI_FAIL",
  "EAI_NONAME",
  "EAI_NODATA",
  "UND_ERR_CONNECT_TIMEOUT",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "EPROTO",
]);
/**
 * Failures that are before the request only when the `connect` system call
 * raised them: refused, no route, the connect timing out. The same codes on
 * an open connection — a reused keep-alive socket, a network change
 * mid-request — can come after the request was delivered.
 */
const NOT_SENT_ON_CONNECT = new Set(["ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "ENETDOWN", "EHOSTDOWN", "EADDRNOTAVAIL", "ETIMEDOUT"]);
/** Node's words for a connection reset during the TLS handshake. */
const RESET_IN_HANDSHAKE = /before secure TLS connection was established/;

/** One failure's own code says it happened before the request left. */
function unsentByCode(e: { code: string; syscall?: unknown; message?: unknown }): boolean {
  if (NOT_SENT_CODES.has(e.code) || e.code.startsWith("ERR_SSL_") || e.code.startsWith("ERR_TLS_")) return true;
  if (NOT_SENT_ON_CONNECT.has(e.code)) return e.syscall === "connect";
  return e.code === "ECONNRESET" && typeof e.message === "string" && RESET_IN_HANDSHAKE.test(e.message);
}

/**
 * 5xx answers that say the server did not do the work: 503 (the token
 * endpoint's own answer when its records or rate limits cannot be reached,
 * and a host with no instance up), and Cloudflare's "the origin was never
 * reached" (521 down, 522 connect timeout, 523 unreachable, 525/526 TLS).
 * Every other 5xx — 500, a gateway's 502 or 504, Cloudflare's 520 and 524 —
 * may come after the server rotated.
 */
const NOT_DONE_STATUSES = new Set([503, 521, 522, 523, 525, 526]);

/**
 * Whether a request that threw may have reached the server. Only a failure
 * whose own code places it before the request left is "no"; our own timeout,
 * a connection dropped mid-request, an unknown failure are all "maybe". The
 * fetch's TypeError is judged by its cause, and an AggregateError (every
 * address tried in turn) by all of its attempts.
 */
export function mayHaveReached(err: unknown, depth = 0): boolean {
  if (!err || typeof err !== "object" || depth > 4) return true;
  const e = err as { code?: unknown; syscall?: unknown; message?: unknown; cause?: unknown; errors?: unknown };
  if (Array.isArray(e.errors) && e.errors.length > 0) return e.errors.some((x) => mayHaveReached(x, depth + 1));
  if (typeof e.code === "string") return !unsentByCode({ code: e.code, syscall: e.syscall, message: e.message });
  return e.cause === undefined ? true : mayHaveReached(e.cause, depth + 1);
}

export function signInFix(config: Pick<Config, "webBase">): string {
  return (
    "Sign in one of two ways, then call this tool again: " +
    "(1) run `npx @heypcb/mcp login` in a terminal and approve the code it shows at " +
    `${config.webBase}/connect (no restart needed); or ` +
    `(2) make a personal key in HeyPCB Settings → Devices & API keys (${settingsKeysUrl(config)}), ` +
    "set it as HEYPCB_API_KEY in this MCP server's configuration, and restart the server."
  );
}

export function signInRequired(config: Pick<Config, "webBase">): Refusal {
  return refusal("sign_in_required", "HeyPCB is not signed in on this computer.", signInFix(config));
}

export function signedOut(config: Pick<Config, "webBase">): Refusal {
  return refusal(
    "signed_out",
    "Your HeyPCB sign-in on this computer has ended: it expired, was removed in Settings, or was signed out.",
    signInFix(config)
  );
}

export function apiKeyRefused(config: Pick<Config, "webBase">, code: string): Refusal {
  return refusal(
    "api_key_refused",
    `HeyPCB refused the personal key in HEYPCB_API_KEY (${code}): it has expired, was deleted, or is mistyped.`,
    `Make a new key in HeyPCB Settings → Devices & API keys (${settingsKeysUrl(config)}), put it in HEYPCB_API_KEY and restart this MCP server — or remove HEYPCB_API_KEY and run \`npx @heypcb/mcp login\` instead.`
  );
}

export function authUnavailable(detail: string): Refusal {
  return refusal("auth_unavailable", `HeyPCB's sign-in server could not be reached (${detail}).`, "Check this computer's internet connection, then call the tool again.", {
    retryable: true,
  });
}

/** The sign-in ended here because a renewal's answer was lost and its token could not be sent again safely. */
export function renewalLost(config: Pick<Config, "webBase">, detail: string): Refusal {
  return refusal(
    "signed_out",
    `Your HeyPCB sign-in on this computer had to end: renewing it got no answer (${detail}), so the server may already have used up its token, and sending that token again would have ended the sign-in as a stolen one.`,
    signInFix(config)
  );
}

function fresh(acc: StoredAccount, now: number): boolean {
  if (!acc.accessToken || !acc.accessTokenExpiresAt) return false;
  const end = Date.parse(acc.accessTokenExpiresAt);
  return Number.isFinite(end) && end - EARLY_S * 1000 > now;
}

export type TokenAnswer = { access_token: string; refresh_token: string; expires_in: number; scope?: string; token_type?: string };

function isTokenAnswer(v: unknown): v is TokenAnswer {
  const t = v as Partial<TokenAnswer> | null;
  return !!t && typeof t.access_token === "string" && typeof t.refresh_token === "string" && typeof t.expires_in === "number";
}

/** A fresh account from a token answer: no `renewal`, since the answer was read. */
export function accountFromTokens(t: TokenAnswer, now: number, prev?: Partial<StoredAccount>): StoredAccount {
  return {
    clientId: CLIENT_ID,
    refreshToken: t.refresh_token,
    accessToken: t.access_token,
    accessTokenExpiresAt: new Date(now + t.expires_in * 1000).toISOString(),
    scope: t.scope ?? prev?.scope ?? SCOPES.join(" "),
    signedInAt: prev?.signedInAt ?? new Date(now).toISOString(),
    email: prev?.email ?? null,
  };
}

/** POST a form to an OAuth endpoint; the JSON answer and its status, or throws on the network. */
export async function postForm(
  fetchImpl: FetchLike,
  config: Pick<Config, "apiBase" | "userAgent">,
  pathname: string,
  form: Record<string, string>,
  timeoutMs = TOKEN_TIMEOUT_MS
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetchImpl(config.apiBase + pathname, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json", "user-agent": config.userAgent },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, body: body && typeof body === "object" ? body : {} };
}

export type AuthState = { kind: "api_key" } | { kind: "stored"; email: string | null; scope: string } | { kind: "none" };

export type AuthOptions = {
  fetch?: FetchLike;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** The token request's timeout (default TOKEN_TIMEOUT_MS). */
  tokenTimeoutMs?: number;
};

/** How one send of a refresh token came back. */
type Sent =
  | { kind: "answer"; status: number; body: Record<string, unknown> }
  /** Certainly never reached the server: the token is unspent. */
  | { kind: "unsent"; detail: string }
  /** May have reached the server, and no answer was read: the token may be spent. */
  | { kind: "lost"; detail: string };

export class Auth {
  readonly config: Config;
  readonly store: CredentialStore;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly tokenTimeoutMs: number;
  private inflight: Promise<string> | null = null;
  /** This process saw the server end the stored sign-in (so "signed out", not "never signed in"). */
  private ended = false;

  constructor(config: Config, store: CredentialStore, opts: AuthOptions = {}) {
    this.config = config;
    this.store = store;
    this.fetchImpl = opts.fetch ?? ((input, init) => fetch(input, init));
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
    this.tokenTimeoutMs = opts.tokenTimeoutMs ?? TOKEN_TIMEOUT_MS;
  }

  /**
   * Wait (at most `maxMs`) for a renewal in flight to finish, so a process
   * that is stopping writes the answer it was waiting for instead of
   * leaving a spent token behind. The default outlasts undici's 10 s connect
   * timeout: a renewal still connecting when the process stops ends as
   * "never sent" and its mark is undone, rather than leaving a mark for a
   * token that never left. Never throws.
   */
  async settle(maxMs = SETTLE_MS): Promise<void> {
    const pending = this.inflight;
    if (!pending) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([pending.then(() => {}, () => {}), new Promise<void>((r) => (timer = setTimeout(r, maxMs)))]);
    clearTimeout(timer);
  }

  async state(): Promise<AuthState> {
    if (this.config.apiKey) return { kind: "api_key" };
    const acc = await this.store.account(this.config.apiBase);
    return acc ? { kind: "stored", email: acc.email ?? null, scope: acc.scope } : { kind: "none" };
  }

  /** Whether any credential is there to try (a key, or a stored sign-in for this host). */
  async hasCredentials(): Promise<boolean> {
    const has = (await this.state()).kind !== "none";
    if (has) this.ended = false;
    return has;
  }

  /** The refusal for "no credential to send": never signed in, or the sign-in ended. */
  missing(): Refusal {
    return this.ended ? signedOut(this.config) : signInRequired(this.config);
  }

  /** The bearer for the next request. Throws RefusalError when there is none to give. */
  async bearer(): Promise<string> {
    const key = this.config.apiKey;
    if (key) {
      if (!/^hpcb_[a-z]{2}_[A-Za-z0-9]{8,}$/.test(key)) {
        throw new RefusalError(
          refusal(
            "bad_api_key",
            "HEYPCB_API_KEY does not look like a HeyPCB key (they start with hpcb_pk_).",
            `Copy the key again from HeyPCB Settings → Devices & API keys (${settingsKeysUrl(this.config)}) into HEYPCB_API_KEY and restart this MCP server.`
          )
        );
      }
      return key;
    }
    const acc = await this.store.account(this.config.apiBase);
    if (!acc) throw new RefusalError(this.missing());
    this.ended = false;
    if (fresh(acc, this.now())) return acc.accessToken!;
    return this.rotate(null);
  }

  /**
   * The server answered 401 to `rejected`. A newer access token (refreshing
   * once if needed), or the refusal that says why there is none.
   */
  async renew(rejected: string, code = "token_expired"): Promise<string> {
    if (this.config.apiKey) throw new RefusalError(apiKeyRefused(this.config, code));
    const acc = await this.store.account(this.config.apiBase);
    if (!acc) throw new RefusalError(signedOut(this.config));
    if (acc.accessToken !== rejected && fresh(acc, this.now())) return acc.accessToken!;
    return this.rotate(rejected);
  }

  private rotate(rejected: string | null): Promise<string> {
    if (this.inflight) return this.inflight;
    this.inflight = this.store
      .withLock((lock) => this.rotateLocked(rejected, lock))
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }

  /**
   * One renewal under the lock. Each pass re-reads the file (another process
   * may have rotated, or left a send unanswered), decides whether the stored
   * refresh token may be sent, marks the send, sends, and settles what came
   * back. A lost answer loops once, to the re-send; nothing else loops.
   */
  private async rotateLocked(rejected: string | null, lock: HeldLock): Promise<string> {
    const base = this.config.apiBase;
    for (;;) {
      const acc = await this.store.account(base);
      if (!acc) throw new RefusalError(signedOut(this.config));
      if (acc.accessToken && acc.accessToken !== rejected && fresh(acc, this.now())) return acc.accessToken;

      const prior = acc.renewal;
      if (prior && (prior.sends >= MAX_SENDS || this.now() - Date.parse(prior.sentAt) > RESEND_WITHIN_MS)) {
        const why = prior.sends >= MAX_SENDS ? "twice, the second time inside the server's re-send window" : "and the server's window for sending it again has passed";
        return this.abandon(acc, why);
      }
      const id = randomBytes(9).toString("hex");
      const marked: StoredAccount = { ...acc, renewal: { sentAt: prior?.sentAt ?? new Date(this.now()).toISOString(), sends: (prior?.sends ?? 0) + 1, id } };
      await this.store.put(base, marked);
      // The lock was taken over while this process was stopped (never in normal running): send nothing.
      if (!(await lock.held())) {
        await this.putIfUnchanged(marked, acc);
        throw new RefusalError(
          refusal("credentials_busy", "Another HeyPCB process on this computer took over the sign-in file.", "Call the tool again in a few seconds.", { retryable: true })
        );
      }

      const sent = await this.send(acc);
      if (sent.kind === "unsent" || (sent.kind === "answer" && NOT_DONE_STATUSES.has(sent.status))) {
        // Certainly not rotated: the token is as it was, and so is the file.
        await this.putIfUnchanged(marked, acc);
        const error = sent.kind === "answer" && typeof sent.body.error === "string" ? ` ${sent.body.error}` : "";
        throw new RefusalError(authUnavailable(sent.kind === "unsent" ? sent.detail : `the token endpoint answered ${sent.status}${error}`));
      }
      if (sent.kind === "lost" || sent.status >= 500 || (sent.status === 200 && !isTokenAnswer(sent.body))) {
        // The server may have rotated: the marker stays. Re-read, pause, and the next pass sends once more inside the window, or ends the sign-in.
        const detail = sent.kind === "lost" ? sent.detail : `the token endpoint answered ${sent.status} with no tokens`;
        process.stderr.write(`[heypcb-mcp] renewing the sign-in got no answer (${detail}); send ${marked.renewal!.sends} of ${MAX_SENDS}.\n`);
        if (marked.renewal!.sends >= MAX_SENDS) return this.abandon(marked, `twice: ${detail}`);
        await this.sleep(RESEND_PAUSE_MS);
        continue;
      }
      if (sent.status === 200 && isTokenAnswer(sent.body)) {
        const next = accountFromTokens(sent.body, this.now(), acc);
        if (!(await this.putIfUnchanged(marked, next))) {
          // Another process sent this token again after us; its answer is the one the server kept. Ours still opens this call.
          process.stderr.write("[heypcb-mcp] another process renewed the sign-in meanwhile; keeping its tokens.\n");
        }
        return next.accessToken!;
      }
      const error = typeof sent.body.error === "string" ? sent.body.error : "";
      if ((sent.status === 400 || sent.status === 401) && (error === "invalid_grant" || error === "invalid_client" || error === "access_denied")) {
        // The sign-in is over on the server: forget it here too, unless the file has moved on to another token meanwhile.
        const cur = await this.store.account(base);
        if (cur && cur.refreshToken === acc.refreshToken) await this.store.put(base, null);
        this.ended = true;
        throw new RefusalError(signedOut(this.config));
      }
      // Any other 4xx (a rate limit, a refused parameter) is answered before the server rotates anything: the token is unspent.
      await this.putIfUnchanged(marked, acc);
      throw new RefusalError(authUnavailable(`the token endpoint answered ${sent.status}${error ? ` ${error}` : ""}`));
    }
  }

  /** Send the stored refresh token once. Never throws. */
  private async send(acc: StoredAccount): Promise<Sent> {
    try {
      const answer = await postForm(
        this.fetchImpl,
        this.config,
        "/oauth/token",
        { grant_type: "refresh_token", refresh_token: acc.refreshToken, client_id: acc.clientId },
        this.tokenTimeoutMs
      );
      return { kind: "answer", ...answer };
    } catch (err) {
      const detail = describeFailure(err);
      return mayHaveReached(err) ? { kind: "lost", detail } : { kind: "unsent", detail };
    }
  }

  /**
   * Write `next` only if the file still holds `expected`'s refresh token and
   * send (another process's later send, or its rotation, wins). Whether it
   * was written.
   */
  private async putIfUnchanged(expected: StoredAccount, next: StoredAccount): Promise<boolean> {
    const cur = await this.store.account(this.config.apiBase);
    if (!cur || cur.refreshToken !== expected.refreshToken || cur.renewal?.id !== expected.renewal?.id) return false;
    await this.store.put(this.config.apiBase, next);
    return true;
  }

  /**
   * The stored refresh token cannot be sent again safely: end the sign-in as
   * this client's own sign-out (RFC 7009; the server records `client`, not
   * `refresh_reuse`), forget it here, and say why. The revoke is best effort.
   */
  private async abandon(acc: StoredAccount, why: string): Promise<never> {
    try {
      await postForm(this.fetchImpl, this.config, "/oauth/revoke", { token: acc.refreshToken, token_type_hint: "refresh_token", client_id: acc.clientId }, 10_000);
    } catch {
      /* the local copy goes whatever the server said */
    }
    const cur = await this.store.account(this.config.apiBase);
    if (cur && cur.refreshToken === acc.refreshToken) await this.store.put(this.config.apiBase, null);
    this.ended = true;
    process.stderr.write(`[heypcb-mcp] the sign-in was ended: a renewal got no answer ${why}.\n`);
    throw new RefusalError(renewalLost(this.config, `sent ${why}`));
  }

  /**
   * `fetch` with the bearer added, renewing once on a 401. Bodies must be
   * re-sendable (a string, bytes or FormData) — every caller here sends one.
   */
  async fetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
    const send = (token: string) => {
      const headers = new Headers(init.headers ?? {});
      headers.set("authorization", `Bearer ${token}`);
      if (!headers.has("user-agent")) headers.set("user-agent", this.config.userAgent);
      return this.fetchImpl(input, { ...init, headers });
    };
    const token = await this.bearer();
    const res = await send(token);
    if (res.status !== 401) return res;
    const code = await refusalCode(res);
    const next = await this.renew(token, code ?? "token_expired");
    const again = await send(next);
    if (again.status === 401 && !this.config.apiKey) {
      throw new RefusalError(signedOut(this.config));
    }
    return again;
  }
}

/** A failed request in a few words: its message and, when there is one, the code under it. */
function describeFailure(err: unknown): string {
  const e = err as { name?: unknown; message?: unknown; cause?: { code?: unknown } } | null;
  if (e && e.name === "TimeoutError") return "no answer in time";
  const message = typeof e?.message === "string" && e.message ? e.message : "network failure";
  const code = typeof e?.cause?.code === "string" ? e.cause.code : null;
  return code && !message.includes(code) ? `${message}: ${code}` : message;
}

async function refusalCode(res: Response): Promise<string | null> {
  try {
    const body = (await res.clone().json()) as { code?: unknown };
    return typeof body?.code === "string" ? body.code : null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* The device code sign-in (RFC 8628) and sign-out                     */
/* ------------------------------------------------------------------ */

export type DeviceLoginIo = {
  print: (line: string) => void;
  /** Open the approval page in a browser; false when it could not. */
  openBrowser: ((url: string) => boolean) | null;
  sleep?: (ms: number) => Promise<void>;
  fetch?: FetchLike;
  now?: () => number;
  deviceName?: string;
};

export function defaultDeviceName(): string {
  const host = os.hostname().replace(/[\p{Cc}\p{Cf}]/gu, " ").trim();
  return (host || "This computer").slice(0, 80);
}

class LoginError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LoginError";
  }
}

export { LoginError };

/** Is `url` on one of our own origins (A8: the client opens only WEB_BASE and API_BASE)? */
function ownOrigin(config: Pick<Config, "apiBase" | "webBase">, url: string): boolean {
  try {
    const o = new URL(url).origin;
    return o === config.webBase || o === config.apiBase;
  } catch {
    return false;
  }
}

export async function deviceLogin(config: Config, store: CredentialStore, io: DeviceLoginIo): Promise<{ email: string | null; scope: string }> {
  const fetchImpl = io.fetch ?? ((i, n) => fetch(i, n));
  const sleep = io.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = io.now ?? Date.now;
  let start: { status: number; body: Record<string, unknown> };
  try {
    start = await postForm(fetchImpl, config, "/oauth/device/code", {
      client_id: CLIENT_ID,
      scope: SCOPES.join(" "),
      device_name: io.deviceName ?? defaultDeviceName(),
    });
  } catch (err) {
    throw new LoginError(`Could not reach ${config.apiBase} (${(err as Error).message}). Check your internet connection and try again.`);
  }
  const b = start.body;
  if (start.status !== 200 || typeof b.device_code !== "string" || typeof b.user_code !== "string") {
    const why = typeof b.error_description === "string" ? b.error_description : typeof b.error === "string" ? b.error : typeof b.code === "string" ? `${b.code}: ${String(b.error ?? "")}` : `HTTP ${start.status}`;
    const fix = typeof b.fix === "string" ? ` ${b.fix}` : "";
    throw new LoginError(`HeyPCB did not start the sign-in (${why}).${fix}`);
  }
  const userCode = b.user_code;
  const page = typeof b.verification_uri_complete === "string" ? b.verification_uri_complete : typeof b.verification_uri === "string" ? b.verification_uri : `${config.webBase}/connect`;
  const plainPage = typeof b.verification_uri === "string" ? b.verification_uri : `${config.webBase}/connect`;
  const trusted = ownOrigin(config, page);
  io.print("");
  io.print(`  To sign in to HeyPCB, open:  ${trusted ? page : plainPage}`);
  io.print(`  and check that it shows this code:  ${userCode}`);
  io.print("");
  if (trusted && io.openBrowser) {
    if (io.openBrowser(page)) io.print("  (Opened it in your browser.)");
  }
  io.print("  Waiting for you to approve it… (Ctrl+C to stop)");

  let interval = Math.max(1, Number(b.interval) || 5);
  const deadline = now() + Math.max(30, Number(b.expires_in) || 900) * 1000;
  for (;;) {
    await sleep(interval * 1000);
    if (now() > deadline) throw new LoginError("The code expired before it was approved. Run `npx @heypcb/mcp login` again.");
    let poll: { status: number; body: Record<string, unknown> };
    try {
      poll = await postForm(fetchImpl, config, "/oauth/token", {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: b.device_code,
        client_id: CLIENT_ID,
      });
    } catch {
      continue; // a dropped poll is retried at the next interval
    }
    if (poll.status === 200 && isTokenAnswer(poll.body)) {
      const tokens = poll.body;
      const email = await whoEmail(fetchImpl, config, tokens.access_token);
      const acc = accountFromTokens(tokens, now(), { email });
      await store.withLock(() => store.put(config.apiBase, acc));
      return { email, scope: acc.scope };
    }
    const error = typeof poll.body.error === "string" ? poll.body.error : "";
    if (error === "authorization_pending") continue;
    if (error === "slow_down" || poll.status === 429) {
      interval += 5;
      continue;
    }
    if (error === "access_denied") throw new LoginError("The sign-in was denied on heypcb.ai. Run `npx @heypcb/mcp login` again if that was a mistake.");
    if (error === "expired_token") throw new LoginError("The code expired before it was approved. Run `npx @heypcb/mcp login` again.");
    if (poll.status >= 500) continue;
    const desc = typeof poll.body.error_description === "string" ? `: ${poll.body.error_description}` : "";
    throw new LoginError(`HeyPCB refused the sign-in (${error || `HTTP ${poll.status}`}${desc}).`);
  }
}

async function whoEmail(fetchImpl: FetchLike, config: Config, token: string): Promise<string | null> {
  try {
    const res = await fetchImpl(config.apiBase + "/v1/me", {
      headers: { authorization: `Bearer ${token}`, accept: "application/json", "user-agent": config.userAgent },
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await res.json().catch(() => null)) as { user?: { email?: unknown } } | null;
    return typeof body?.user?.email === "string" ? body.user.email : null;
  } catch {
    return null;
  }
}

/**
 * Forget the stored sign-in for this host, revoking it on the server first
 * (RFC 7009: revoking either token ends the whole session). The local copy is
 * removed whatever the server answered.
 */
export async function logout(config: Config, store: CredentialStore, opts: { fetch?: FetchLike } = {}): Promise<{ hadStored: boolean; revoked: boolean }> {
  const fetchImpl = opts.fetch ?? ((i, n) => fetch(i, n));
  return store.withLock(async () => {
    const acc = await store.account(config.apiBase);
    if (!acc) return { hadStored: false, revoked: false };
    let revoked = false;
    try {
      const r = await postForm(fetchImpl, config, "/oauth/revoke", {
        token: acc.refreshToken,
        token_type_hint: "refresh_token",
        client_id: acc.clientId,
      });
      revoked = r.status === 200;
    } catch {
      revoked = false;
    }
    await store.put(config.apiBase, null);
    return { hadStored: true, revoked };
  });
}
