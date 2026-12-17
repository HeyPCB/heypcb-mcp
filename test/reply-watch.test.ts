/**
 * A remote call whose connection breaks or goes quiet halfway is answered at
 * once (a quiet one after the idle limit), never only when the call's whole
 * budget runs out; a long call that keeps speaking runs to its answer. The
 * fake answers on event streams written as HeyPCB's own server writes them
 * (fake-heypcb.ts StreamScript): a `: keepalive` at once, then the script.
 *
 * Before reply-watch.ts each lost reply here waited out the call's budget
 * (10 minutes; measured at 6 s with the budget set to 6 s): the SDK's
 * transport reports a broken stream to `onerror` and keeps the request
 * waiting.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import { CALL_IDLE_MS, loadConfig } from "../src/config.ts";
import { CredentialStore } from "../src/credentials.ts";
import { startServer } from "../src/server.ts";
import { startFakeHeypcb, type Fake, type StreamScript } from "./fake-heypcb.ts";
import { configFor, sleep, TEST_KEY, tmpDir, until } from "./helpers.ts";

const cleanups: Array<() => Promise<void>> = [];
after(async () => {
  for (const c of cleanups.reverse()) await c().catch(() => {});
});

/** The local server against a fake whose named calls answer as scripted; the call's budget is the default 10 minutes. */
async function setup(script: StreamScript | StreamScript[], idleMs = CALL_IDLE_MS) {
  const fake = await startFakeHeypcb({ acceptTokens: new Set([TEST_KEY]), mcpStream: script });
  cleanups.push(fake.close);
  const config = { ...configFor(fake.mcpUrl, { HEYPCB_API_KEY: TEST_KEY }), callIdleMs: idleMs };
  assert.equal(config.callTimeoutMs, 10 * 60 * 1000);
  const dir = tmpDir();
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const running = await startServer(serverSide, { config, store: new CredentialStore(path.join(dir, "credentials.json")), startupWaitMs: 5000, log: () => {}, home: dir });
  const client = new Client({ name: "test-agent", version: "1.0.0" }, { capabilities: {} });
  await client.connect(clientSide);
  cleanups.push(async () => {
    await client.close();
    await running.close();
  });
  return { fake, client };
}

type Lost = { code: string; cause?: string; error: string; fix: string; retryable: boolean; inspectWith?: unknown };

/** A call, how long it took to answer, and its refusal. */
async function timed(client: Client, name: string, args: Record<string, unknown>): Promise<{ ms: number; r: Lost }> {
  const t0 = performance.now();
  const res = await client.callTool({ name, arguments: args });
  return { ms: performance.now() - t0, r: res.structuredContent as Lost };
}

const callsOf = (fake: Fake, name: string) => fake.rpc.filter((m) => m.method === "tools/call" && m.params?.name === name).length;

/** The call's work on HeyPCB is left to finish: no cancellation reaches it, now or a moment later. */
async function notCancelled(fake: Fake) {
  await sleep(300);
  assert.deepEqual(fake.cancelled, [], "a lost reply never cancels the call it belonged to");
  assert.equal(fake.rpc.filter((m) => m.method === "notifications/cancelled").length, 0);
}

test("the idle limit is a minute and a half: a dead connection is noticed well within two minutes", () => {
  const r = loadConfig({});
  assert.ok(r.ok);
  assert.equal(r.config.callIdleMs, 90_000);
  assert.ok(r.config.callIdleMs <= 2 * 60_000 && r.config.callIdleMs < r.config.callTimeoutMs);
});

test("a write whose connection drops mid-call is answered at once: outcome unknown, never sent again, never cancelled", async () => {
  const { client, fake } = await setup({ name: "slow", every: { ms: 50, count: 2, send: "progress" }, then: "drop" });
  const { ms, r } = await timed(client, "slow", { project: "prj_1" });
  assert.ok(ms < 5_000, `answered after ${Math.round(ms)} ms, not after the idle limit or the call's budget`);
  assert.equal(r.code, "write_outcome_unknown");
  assert.equal(r.cause, "remote_unreachable");
  assert.equal(r.retryable, false);
  assert.match(r.fix, /Do not repeat slow/);
  assert.deepEqual(r.inspectWith, { tool: "get_design_summary", args: { project: "prj_1" } });
  assert.equal(callsOf(fake, "slow"), 1, "the write is never replayed");
  await notCancelled(fake);
  // The link was not dropped for it: the next call goes through on a new connection.
  const next = await client.callTool({ name: "echo", arguments: { text: "after" } });
  assert.deepEqual((next.structuredContent as { echoed: unknown }).echoed, { text: "after" });
});

test("a read whose stream ends without its answer is a retryable refusal at once", async () => {
  const { client, fake } = await setup({ name: "echo", every: { ms: 50, count: 1, send: "beat" }, then: "end" });
  const { ms, r } = await timed(client, "echo", { text: "x" });
  assert.ok(ms < 5_000, `answered after ${Math.round(ms)} ms`);
  assert.equal(r.code, "remote_unreachable");
  assert.equal(r.retryable, true);
  assert.match(r.error, /closed before the answer came while echo ran, so the reply was lost/);
  assert.match(r.fix, /call the tool again/);
  assert.equal(callsOf(fake, "echo"), 1);
});

test("a read whose connection breaks after progress says so, and is retryable", async () => {
  const { client } = await setup({ name: "echo", every: { ms: 50, count: 2, send: "progress" }, then: "drop" });
  const { ms, r } = await timed(client, "echo", { text: "x" });
  assert.ok(ms < 5_000, `answered after ${Math.round(ms)} ms`);
  assert.equal(r.code, "remote_unreachable");
  assert.equal(r.retryable, true);
  assert.match(r.error, /The connection to HeyPCB's MCP server broke \(.+\) while echo ran/);
});

test("a write whose connection goes quiet mid-call is answered after the idle limit, its connection closed, its work not cancelled", async () => {
  const idle = 400;
  const { client, fake } = await setup({ name: "slow", every: { ms: 50, count: 2, send: "progress" }, then: "silent" }, idle);
  const { ms, r } = await timed(client, "slow", { project: "prj_1" });
  assert.ok(ms >= 100 + idle - 20, `not before the idle limit: ${Math.round(ms)} ms`);
  assert.ok(ms < 100 + idle + 4_000, `answered after ${Math.round(ms)} ms, not after the call's budget`);
  assert.equal(r.code, "write_outcome_unknown");
  assert.equal(r.cause, "remote_unreachable");
  assert.deepEqual(r.inspectWith, { tool: "get_design_summary", args: { project: "prj_1" } });
  assert.equal(callsOf(fake, "slow"), 1, "the write is never replayed");
  await until(() => fake.streams[0]?.closed === true);
  await notCancelled(fake);
});

test("a read whose response never starts is answered after the idle limit, saying the connection went quiet", async () => {
  const idle = 400;
  const { client, fake } = await setup({ name: "echo", noHeaders: true, then: "silent" }, idle);
  const { ms, r } = await timed(client, "echo", { text: "x" });
  assert.ok(ms >= idle - 20 && ms < idle + 4_000, `answered after ${Math.round(ms)} ms`);
  assert.equal(r.code, "remote_unreachable");
  assert.equal(r.retryable, true);
  assert.match(r.error, /went silent for 0\.\d s while echo ran, so the reply was lost/);
  await until(() => fake.streams[0]?.closed === true);
  await notCancelled(fake);
});

for (const send of ["progress", "beat"] as const) {
  test(`a long call that keeps sending ${send === "beat" ? "keepalive comments only" : "progress"} runs past the idle limit to its answer`, async () => {
    const idle = 300;
    const { client } = await setup({ name: "slow", every: { ms: 100, count: 12, send }, then: "answer" }, idle);
    const seen: number[] = [];
    const t0 = performance.now();
    const res = await client.callTool({ name: "slow", arguments: { project: "prj_1" } }, undefined, { onprogress: (p) => seen.push(p.progress) });
    const ms = performance.now() - t0;
    assert.deepEqual(res.content, [{ type: "text", text: "done" }], JSON.stringify(res.structuredContent));
    assert.ok(ms >= 1_100, `the call ran ${Math.round(ms)} ms, well past the ${idle} ms limit`);
    assert.deepEqual(seen, send === "progress" ? [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] : [], "its progress reached the agent");
  });
}

test("one call's lost reply fails only that call: another still running on the same link gets its answer", async () => {
  const idle = 300;
  const { client, fake } = await setup(
    [
      { name: "slow", every: { ms: 100, count: 10, send: "progress" }, then: "answer" },
      { name: "echo", every: { ms: 50, count: 1, send: "beat" }, then: "silent" },
    ],
    idle
  );
  const long = client.callTool({ name: "slow", arguments: { project: "prj_1" } });
  const lost = timed(client, "echo", { text: "x" });
  const { r } = await lost;
  assert.equal(r.code, "remote_unreachable");
  assert.deepEqual((await long).content, [{ type: "text", text: "done" }], "the other call ran to its answer");
  assert.equal(fake.streams.length, 2);
});

test("a prompt whose connection goes quiet is answered after the idle limit, saying so", async () => {
  const idle = 400;
  const { client } = await setup({ name: "design_board", method: "prompts/get", then: "silent" }, idle);
  const t0 = performance.now();
  await assert.rejects(client.getPrompt({ name: "design_board", arguments: { brief: "a blinky" } }), (err: unknown) => {
    assert.ok(err instanceof McpError);
    assert.match(err.message, /went silent for 0\.\d s while the prompt design_board was read, so the reply was lost\. Check this computer's internet connection, then ask for the prompt again\./);
    return true;
  });
  assert.ok(performance.now() - t0 < idle + 4_000);
});
