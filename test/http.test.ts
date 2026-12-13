import { test } from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { anySignal, chunksOf, networkRefusal, responseRefusal } from "../src/http.ts";

/** Keep the process alive while the helper's unref'ed timer runs, with a bounded wait. */
function untilAborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", done);
      reject(new Error("signal did not abort"));
    }, 2_000);
    signal.addEventListener("abort", done, { once: true });
  });
}

test("anySignal releases the parent listener before notifying timeout observers", async (t) => {
  const parent = new AbortController();
  t.after(() => parent.abort());
  const signal = anySignal(parent.signal, 5);
  assert.equal(getEventListeners(parent.signal, "abort").length, 1);
  let listenersAtAbort = -1;
  signal.addEventListener("abort", () => {
    listenersAtAbort = getEventListeners(parent.signal, "abort").length;
  }, { once: true });
  await untilAborted(signal);
  assert.equal(parent.signal.aborted, false);
  assert.ok(signal.reason instanceof DOMException);
  assert.equal(signal.reason.name, "TimeoutError");
  assert.equal(listenersAtAbort, 0);
  assert.equal(getEventListeners(parent.signal, "abort").length, 0);
  const reason = signal.reason;
  parent.abort(new Error("cancelled after timeout"));
  assert.equal(signal.reason, reason, "the first abort reason is retained");
});

test("anySignal does not accumulate parent listeners across repeated timeouts", async (t) => {
  const parent = new AbortController();
  t.after(() => parent.abort());
  for (let i = 0; i < 12; i++) await untilAborted(anySignal(parent.signal, 5));
  assert.equal(parent.signal.aborted, false);
  assert.equal(getEventListeners(parent.signal, "abort").length, 0);
});

test("anySignal propagates parent cancellation before the timeout", async () => {
  const parent = new AbortController();
  const signal = anySignal(parent.signal, 5);
  const reason = new Error("cancelled by caller");
  let notifications = 0;
  signal.addEventListener("abort", () => notifications++, { once: true });
  parent.abort(reason);
  assert.equal(signal.aborted, true);
  assert.equal(signal.reason, reason);
  assert.equal(getEventListeners(parent.signal, "abort").length, 0);
  await delay(15);
  assert.equal(signal.reason, reason);
  assert.equal(notifications, 1);
});

test("anySignal handles an already-aborted parent without adding a listener", () => {
  const parent = new AbortController();
  const reason = new Error("already cancelled");
  parent.abort(reason);
  const signal = anySignal(parent.signal, 5);
  assert.equal(signal.aborted, true);
  assert.equal(signal.reason, reason);
  assert.equal(getEventListeners(parent.signal, "abort").length, 0);
});

test("anySignal timeout preserves unrelated listeners and other active signals", async (t) => {
  const parent = new AbortController();
  t.after(() => parent.abort());
  let notifications = 0;
  const unrelated = () => notifications++;
  parent.signal.addEventListener("abort", unrelated, { once: true });
  const timedOut = anySignal(parent.signal, 5);
  const waiting = anySignal(parent.signal, 10_000);
  await untilAborted(timedOut);
  assert.equal(waiting.aborted, false);
  const remaining = getEventListeners(parent.signal, "abort");
  assert.equal(remaining.length, 2);
  assert.ok(remaining.includes(unrelated));
  assert.equal(notifications, 0);
  const timeoutReason = timedOut.reason;
  const cancellation = new Error("cancel remaining work");
  parent.abort(cancellation);
  assert.equal(waiting.aborted, true);
  assert.equal(waiting.reason, cancellation);
  assert.equal(timedOut.reason, timeoutReason);
  assert.equal(notifications, 1);
  assert.equal(getEventListeners(parent.signal, "abort").length, 0);
});

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

test("a bare server error is retryable only for an idempotent call", async () => {
  const read = await responseRefusal(jsonResponse(500, { oops: true }), "the file list", { idempotent: true });
  assert.equal(read.code, "server_unavailable");
  assert.equal(read.retryable, true);
  const write = await responseRefusal(jsonResponse(500, { oops: true }), "the upload");
  assert.equal(write.retryable, false);
  assert.match(write.fix, /list_projects/);
  const unwritten = await responseRefusal(jsonResponse(503, { written: false }), "the upload");
  assert.equal(unwritten.retryable, true);
  const said = await responseRefusal(jsonResponse(504, { ok: false, code: "import_timeout", error: "maybe imported", fix: "Check your boards.", retryable: true }), "the upload");
  assert.equal(said.code, "import_timeout");
  assert.equal(said.retryable, true);
});

test("a timeout is retryable and a cancellation is not, without the raw error text", () => {
  const timed = networkRefusal(Object.assign(new Error("https://api.example/secret timed out"), { name: "TimeoutError" }), "the upload");
  assert.equal(timed.code, "timed_out");
  assert.equal(timed.retryable, true);
  assert.doesNotMatch(timed.error, /secret/);
  const cancelled = networkRefusal(Object.assign(new Error("https://api.example/secret aborted"), { name: "AbortError" }), "the upload");
  assert.equal(cancelled.code, "cancelled");
  assert.equal(cancelled.retryable, false);
  assert.doesNotMatch(cancelled.error, /secret/);
  const down = networkRefusal(Object.assign(new Error("https://api.example/secret failed"), { cause: { code: "ECONNRESET" } }), "the upload");
  assert.equal(down.code, "network_error");
  assert.match(down.error, /ECONNRESET/);
  assert.doesNotMatch(down.error, /secret/);
});

test("chunksOf cancels the body when reading stops early", async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1]));
      controller.enqueue(new Uint8Array([2]));
    },
    cancel() {
      cancelled = true;
    },
  });
  for await (const chunk of chunksOf(body)) {
    assert.equal(chunk[0], 1);
    break;
  }
  assert.equal(cancelled, true);
});
