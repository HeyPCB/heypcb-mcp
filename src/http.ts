/**
 * What every REST call the local tools make shares: a non-ok response or a
 * network failure as a refusal the agent can act on, and a request signal
 * that also times out.
 */
import { asRefusal, refusal, type Refusal } from "./refusal.ts";

export type ResponseRefusalOptions = {
  /** A read can be sent again. A write that may already have landed cannot. */
  idempotent?: boolean;
};

/** A refusal from a response that was not ok: the API's own when it sent one. */
export async function responseRefusal(res: Response, what: string, opts: ResponseRefusalOptions = {}): Promise<Refusal> {
  const body = await res.json().catch(() => null);
  const passed = asRefusal(body, res.status);
  if (passed) return passed;
  if (res.status === 401 || res.status === 403) {
    return refusal("not_allowed", `HeyPCB refused ${what} (HTTP ${res.status}).`, "Check that this sign-in may use HeyPCB's API (Settings → Devices & API keys), then call the tool again.", { status: res.status });
  }
  if (res.status === 404) return refusal("not_found", `HeyPCB has no ${what.replace(/^the /, "")} for that project.`, "Check the project id with list_projects, then call the tool again.", { status: 404 });
  if (res.status === 429) return refusal("rate_limited", "HeyPCB is asking for fewer requests for a moment.", "Wait a minute, then call the tool again.", { retryable: true, status: 429 });
  if (res.status >= 500) {
    const wroteNothing = !!body && typeof body === "object" && (body as { written?: unknown }).written === false;
    const retryable = opts.idempotent === true || wroteNothing;
    return refusal(
      "server_unavailable",
      `HeyPCB could not finish ${what} (HTTP ${res.status}).`,
      retryable ? "Call the tool again in a minute." : "It may have finished. Check whether it arrived (list_projects, or the files already there) before calling the tool again.",
      { retryable, status: res.status }
    );
  }
  return refusal("refused", `HeyPCB refused ${what} (HTTP ${res.status}).`, "Check the tool's arguments, then call it again.", { status: res.status });
}

export function networkRefusal(err: unknown, what: string): Refusal {
  const name = (err as Error)?.name;
  if (name === "TimeoutError") {
    return refusal("timed_out", `${what} took too long.`, "Check this computer's internet connection, then call the tool again.", { retryable: true });
  }
  if (name === "AbortError") {
    return refusal("cancelled", `${what} was cancelled.`, "Call the tool again if you still want it.", { retryable: false });
  }
  const code = (err as { cause?: { code?: unknown }; code?: unknown })?.cause?.code ?? (err as { code?: unknown })?.code;
  const detail = typeof code === "string" && code.length > 0 ? code : "the connection failed";
  return refusal("network_error", `HeyPCB could not be reached for ${what} (${detail}).`, "Check this computer's internet connection, then call the tool again.", { retryable: true });
}

/** A request that failed before a connection opened sent nothing. */
export function neverSent(err: unknown): boolean {
  const code = ((err as { cause?: { code?: unknown } })?.cause?.code ?? (err as { code?: unknown })?.code) as string | undefined;
  return code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "UND_ERR_CONNECT_TIMEOUT";
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export async function* chunksOf(body: ReadableStream<Uint8Array> | null): AsyncIterable<Uint8Array> {
  if (!body) return;
  const reader = body.getReader();
  let finished = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        return;
      }
      if (value) yield value;
    }
  } finally {
    // Stopping early must cancel the download. releaseLock alone leaves it running.
    if (finished) reader.releaseLock();
    else await reader.cancel().catch(() => {});
  }
}

/** `signal` or a timeout, whichever comes first (AbortSignal.any is Node 20+). */
export function anySignal(signal: AbortSignal, ms: number): AbortSignal {
  const ctl = new AbortController();
  const timer = setTimeout(() => {
    signal.removeEventListener("abort", stop);
    ctl.abort(new DOMException("The operation timed out.", "TimeoutError"));
  }, ms);
  const stop = () => {
    clearTimeout(timer);
    ctl.abort(signal.reason);
  };
  if (signal.aborted) stop();
  else signal.addEventListener("abort", stop, { once: true });
  timer.unref?.();
  return ctl.signal;
}
