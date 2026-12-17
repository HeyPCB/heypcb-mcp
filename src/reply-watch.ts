/**
 * Noticing that a remote call's reply was lost as soon as it is: a broken
 * connection at once and a silent one after `idleMs`, never only when the
 * call's whole budget (`callTimeoutMs`, 10 minutes) runs out.
 *
 * HeyPCB answers a tools/call on an event stream of its own: a `: keepalive`
 * comment at once and every 15 s while the call runs, progress as it comes,
 * the answer last, then the stream's end. The MCP SDK's transport reads that
 * stream, and when it breaks halfway (the connection reset or closed, the
 * stream ended before the answer, undici's own 300 s body timeout) the SDK
 * reports the error to `onerror` and forgets it. It resumes a stream only
 * from an event id, and HeyPCB, which keeps no session, sends none. So the
 * request waited for an answer that could no longer come, until its own
 * timeout. A connection that dies without a reset (Wi-Fi gone, a router
 * that forgot it) reports nothing at all.
 *
 * The transport's fetch is `ReplyWatch.fetch`. A call sent through
 * `CallWatch.run` is found there by AsyncLocalStorage, and its POST's
 * response must show a byte at least every `idleMs`. Silence that long, a
 * broken stream, or one that ended without the answer ends that call, and
 * only that call, at once. Its work on HeyPCB is left running: the
 * cancellation the SDK sends for it is kept here, since a cancellation
 * stops the turn or job a call started, and a lost reply is read back,
 * never undone or sent again.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";

export type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

/** How a call's reply was lost. */
export type ReplyLoss =
  | { kind: "silent"; quietMs: number } // no byte for that long
  | { kind: "broken"; error: unknown } // the stream failed
  | { kind: "unanswered" }; // the stream ended before the answer

type RequestId = string | number;

const current = new AsyncLocalStorage<CallWatch>();

/** One remote call: a signal for its request, aborted by the caller's or when the reply is lost. */
export class CallWatch {
  /** Why the reply was lost; null while it may still come. */
  lost: ReplyLoss | null = null;
  /** The call's JSON-RPC id, once its POST is sent. */
  requestId: RequestId | undefined;
  private readonly ctl = new AbortController();
  private settled = false;
  private readonly onSettle: Array<() => void> = [];

  /** The signal for the SDK's request: the caller's own, and this call's. */
  signal(caller?: AbortSignal): AbortSignal {
    if (caller) {
      const pass = () => this.ctl.abort(caller.reason);
      if (caller.aborted) pass();
      else {
        caller.addEventListener("abort", pass, { once: true });
        this.whenSettled(() => caller.removeEventListener("abort", pass));
      }
    }
    return this.ctl.signal;
  }

  /** Send the call (`send` makes the SDK's request) with its reply watched. */
  run<T>(send: () => Promise<T>): Promise<T> {
    const sent = current.run(this, send);
    const settle = () => {
      this.settled = true;
      for (const f of this.onSettle.splice(0)) f();
    };
    sent.then(settle, settle);
    return sent;
  }

  whenSettled(f: () => void): void {
    if (this.settled) f();
    else this.onSettle.push(f);
  }

  /**
   * End the call, its reply lost: the SDK fails the request with an McpError
   * it passes on as it is (it would make any other reason a timeout). False
   * when the call has already settled.
   */
  lose(loss: ReplyLoss): boolean {
    if (this.settled || this.lost) return false;
    this.lost = loss;
    this.ctl.abort(new McpError(ErrorCode.ConnectionClosed, "HeyPCB's reply was lost on the way."));
    return true;
  }
}

/** The JSON-RPC message a POST carries, when its body is one. */
function messageOf(body: unknown): { method?: unknown; id?: unknown; params?: { requestId?: unknown } } | null {
  if (typeof body !== "string") return null;
  try {
    const m = JSON.parse(body);
    return m && typeof m === "object" && !Array.isArray(m) ? m : null;
  } catch {
    return null;
  }
}

function idOf(v: unknown): RequestId | undefined {
  return typeof v === "string" || typeof v === "number" ? v : undefined;
}

/** A transport's fetch that watches the reply of each call sent through `CallWatch.run`. */
export class ReplyWatch {
  /** Lost calls: the cancellation the SDK sends for one is answered here, never sent. */
  private readonly keep = new Set<RequestId>();

  constructor(
    private readonly base: FetchLike,
    private readonly idleMs: number
  ) {}

  readonly fetch: FetchLike = (url, init) => {
    const msg = messageOf(init?.body);
    if (msg?.method === "notifications/cancelled") {
      const id = idOf(msg.params?.requestId);
      if (id !== undefined && this.keep.delete(id)) return Promise.resolve(new Response(null, { status: 202 }));
    }
    const call = current.getStore();
    const id = typeof msg?.method === "string" ? idOf(msg.id) : undefined;
    // The call's own request: the first a CallWatch sends (a redirect sends it again). A
    // tools/list a notification on its stream starts, and a cancellation, run as they are.
    if (!call || id === undefined || (call.requestId !== undefined && call.requestId !== id)) return this.base(url, init);
    call.requestId = id;
    return this.watch(call, id, url, init);
  };

  private async watch(call: CallWatch, id: RequestId, url: string | URL, init: RequestInit | undefined): Promise<Response> {
    const ctl = new AbortController();
    let judged = false; // settled, lost or closed: nothing left to decide
    let last = performance.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      judged = true;
      clearTimeout(timer);
    };
    // The SDK closing its transport aborts what it sent: passed on to the request sent here.
    const transport = init?.signal;
    const closed = () => {
      stop();
      ctl.abort(transport?.reason);
    };
    const release = () => transport?.removeEventListener("abort", closed);
    if (transport?.aborted) closed();
    else transport?.addEventListener("abort", closed, { once: true });
    call.whenSettled(stop);

    const lose = (loss: ReplyLoss) => {
      if (judged) return;
      stop();
      this.keep.add(id);
      if (!call.lose(loss)) this.keep.delete(id);
      ctl.abort(new Error("HeyPCB's reply was lost on the way.")); // and the connection is closed
    };
    // A timer runs before the I/O already waiting in the same turn of the event
    // loop; setImmediate reads that first, so a busy moment in this process is
    // not taken for silence on the line.
    const arm = (ms: number) => {
      timer = setTimeout(() => setImmediate(check), ms);
      timer.unref?.();
    };
    const check = () => {
      if (judged) return;
      const quiet = performance.now() - last;
      if (quiet < this.idleMs) return arm(this.idleMs - quiet);
      lose({ kind: "silent", quietMs: quiet });
    };
    // Whether the answer was in what an ended stream held is the SDK's to read. It
    // has read every event by the next turn of the event loop (it is all promise
    // jobs), and the call has settled by then if the answer was there.
    const ended = (loss: ReplyLoss) => setImmediate(() => lose(loss));

    arm(this.idleMs);
    let res: Response;
    try {
      res = await this.base(url, { ...init, signal: ctl.signal });
    } catch (err) {
      release();
      stop();
      throw err; // the SDK fails the call with it, unless it was lost here first
    }
    last = performance.now();
    if (!res.ok) {
      // An answer: the SDK makes it the call's error.
      release();
      stop();
      return res;
    }
    if (!res.body) {
      release();
      ended({ kind: "unanswered" });
      return res;
    }
    const events = (res.headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream");
    const reader = res.body.getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(c) {
        let next: ReadableStreamReadResult<Uint8Array>;
        try {
          next = await reader.read();
        } catch (error) {
          release();
          // An event stream is closed, not failed, so the SDK still reads every event that
          // came before the break (failing it would drop them); a JSON body fails, and the
          // SDK fails the call with it.
          try {
            if (events) c.close();
            else c.error(error);
          } catch {
            /* cancelled meanwhile */
          }
          ended({ kind: "broken", error });
          return;
        }
        if (next.done) {
          release();
          try {
            c.close();
          } catch {
            /* cancelled meanwhile */
          }
          ended({ kind: "unanswered" });
          return;
        }
        last = performance.now();
        try {
          c.enqueue(next.value);
        } catch {
          /* cancelled meanwhile */
        }
      },
      cancel(reason) {
        release();
        stop();
        return reader.cancel(reason);
      },
    });
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  }
}
