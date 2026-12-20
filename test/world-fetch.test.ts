/**
 * fetch_circuit_world_board through the local server against the fake host:
 * the clone answered running and then done (one idempotency key for all of
 * it), every file checked against the manifest's sha256 and moved into place
 * only once all are in, source.json with the source search_circuit_world's
 * row named (the clone answer names none, as the server's does not), progress
 * while a big file downloads, and the refusals — a corrupt download leaves
 * nothing, a manifest path that climbs out is refused, a folder in use or one
 * that holds secrets is refused before anything is asked, signed out is
 * refused, the clone's own refusal passes through, a copy still running past
 * the deadline is said so, and a spend cap, the session's or the call's own
 * `_meta.heypcb.maxCost`, stops it as it stops any priced call.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { promises as fsp } from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { CredentialStore } from "../src/credentials.ts";
import { startServer } from "../src/server.ts";
import { startFakeHeypcb, type FakeOptions } from "./fake-heypcb.ts";
import { configFor, TEST_KEY, tmpDir } from "./helpers.ts";

const cleanups: Array<() => Promise<void>> = [];
after(async () => {
  for (const c of cleanups.reverse()) await c().catch(() => {});
});

const BOARD = '(kicad_pcb\n\t(version 20241229)\n\t(gr_text "Ω" (at 1 1 0) (layer "F.SilkS"))\n)\n';
const FILES = { "vme-wren.kicad_pcb": BOARD, "vme-wren.kicad_pro": "{}\n", "vme-wren.kicad_sch": "(kicad_sch (version 20231120))\n", "sub/power.kicad_sch": "(kicad_sch (version 20231120))\n", "wren.pretty/R.kicad_mod": "(footprint \"R\")\n" };

async function setup(fakeOpts: FakeOptions = {}, serve: { signedOut?: boolean; maxSpend?: number; seams?: { cloneDeadlineMs?: number; progressMs?: number }; storeDir?: (home: string) => string } = {}) {
  const fake = await startFakeHeypcb({ acceptTokens: new Set([TEST_KEY]), ...fakeOpts });
  cleanups.push(fake.close);
  const home = tmpDir();
  const store = new CredentialStore(path.join(serve.storeDir?.(home) ?? path.join(home, ".config", "heypcb"), "credentials.json"));
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const config = configFor(fake.mcpUrl, serve.signedOut ? {} : { HEYPCB_API_KEY: TEST_KEY });
  const running = await startServer(serverSide, { config, store, startupWaitMs: 5000, log: () => {}, home, maxSpend: serve.maxSpend, localSeams: { pollMs: 10, ...serve.seams } });
  const client = new Client({ name: "test-agent", version: "1.0.0" }, { capabilities: {} });
  await client.connect(clientSide);
  cleanups.push(async () => {
    await client.close();
    await running.close();
  });
  const progress: string[] = [];
  const call = async (args: Record<string, unknown>, meta?: Record<string, unknown>) =>
    (await client.request({ method: "tools/call", params: { name: "fetch_circuit_world_board", arguments: args, ...(meta ? { _meta: meta } : {}) } }, CallToolResultSchema, { onprogress: (p) => progress.push(String(p.message)) })) as CallToolResult;
  const search = async (query: string) => (await client.request({ method: "tools/call", params: { name: "search_circuit_world", arguments: { query } } }, CallToolResultSchema)) as CallToolResult;
  return { fake, home, call, search, progress, running, store };
}

const sc = (r: CallToolResult) => r.structuredContent as Record<string, any>;
const sha = (s: string) => createHash("sha256").update(Buffer.from(s)).digest("hex");
const exists = (p: string) => fsp.stat(p).then(() => true, () => false);

// A search row as search_circuit_world answers it for an imported catalogue board.
const ROW = { id: "c554718fb7bf", title: "VME WREN", summary: "A VME board", tags: [], licence: "CERN-OHL-S-2.0", cloneable: true, kind: "catalogue", parts: 1508, nets: 1800, layers: 12, sizeMm: { w: 160.1, h: 233.5 }, author: "KiCad", sourceUrl: "https://gitlab.com/kicad/code/kicad/-/tree/master/demos/vme-wren", match: "words", pictureUrl: "http://x/p.png", webUrl: "http://x/world/b/c554718fb7bf" };

test("fetch_circuit_world_board waits out the copy, checks every file and puts the project in a new folder", async () => {
  const { fake, home, call, search, progress, running } = await setup({ clone: { running: 2, files: FILES, rows: [ROW] } });
  // The agent found the board with search_circuit_world, through this server: its row says where the design came from.
  assert.equal((await search("vme wren")).isError, undefined);
  const dir = path.join(home, "boards", "vme-wren");
  const r = await call({ hosted: true, id: "c554718fb7bf", dir });
  assert.equal(r.isError, undefined, JSON.stringify(r.structuredContent));
  const b = sc(r);
  assert.equal(b.dir, dir);
  assert.equal(b.projectId, "prj_world_c554718fb7bf");
  assert.equal(b.files, 5);
  assert.equal(b.board, "vme-wren.kicad_pcb");
  assert.equal(b.licence, "CERN-OHL-S-2.0");
  assert.equal(b.ms.cloneCalls, 3, "two running answers, then the copy");
  assert.deepEqual(fake.clones.map((c) => c.id), ["c554718fb7bf", "c554718fb7bf", "c554718fb7bf"], "always the same id, never another board");
  assert.deepEqual(fake.clones[0].publication, { visibility: "private" });
  const keys = fake.cloneMeta.map((m) => (m.heypcb as { idempotencyKey?: string } | undefined)?.idempotencyKey);
  assert.ok(typeof keys[0] === "string" && keys.every((k) => k === keys[0]), `one idempotency key for the copy and its polls: ${keys.join(", ")}`);
  for (const [rel, text] of Object.entries(FILES)) assert.equal(await fsp.readFile(path.join(dir, ...rel.split("/")), "utf8"), text, rel);
  const source = JSON.parse(await fsp.readFile(path.join(dir, ".heypcb", "source.json"), "utf8"));
  assert.equal(source.worldId, "c554718fb7bf");
  assert.equal(source.licence, "CERN-OHL-S-2.0");
  // The clone's answer names no source: what source.json says came from the search row.
  assert.equal(Object.keys(fake.opts.clone ?? {}).includes("source"), false);
  assert.deepEqual(source.source, { sourceUrl: ROW.sourceUrl, author: "KiCad", from: "search_circuit_world" });
  assert.equal(source.sourceWhy, undefined);
  assert.deepEqual(b.source, source.source);
  assert.equal(source.heypcb.projectId, "prj_world_c554718fb7bf");
  assert.equal(source.heypcb.revision, "r1");
  assert.equal(source.files.find((f: { path: string }) => f.path === "vme-wren.kicad_pcb").sha256, sha(BOARD));
  assert.equal(await fsp.readFile(path.join(dir, ".heypcb", ".gitignore"), "utf8"), "*\n");
  assert.ok(!(await fsp.readdir(path.dirname(dir))).some((n) => n.includes(".heypcb-fetch-")), "no staging folder left");
  assert.ok(!(await exists(path.join(dir, ".heypcb", "workspace.json"))), "not bound");
  assert.ok(progress.some((m) => m.startsWith("Still copying")) && progress.some((m) => m.startsWith("Downloaded 5 of 5")), progress.join(" | "));
  assert.equal(running.spend.summary().charged, 0.11, "the search's 1¢ and the copy's 10¢, the copy's counted as a proxied call's");
  // An empty folder is taken too.
  const empty = path.join(home, "boards", "empty");
  await fsp.mkdir(empty);
  assert.equal((await call({ id: "c554718fb7bf", dir: empty })).isError, undefined);
  assert.ok(await exists(path.join(empty, "vme-wren.kicad_pcb")));
});

test("with no search for the board through this server, source.json says the source is not known, and why", async () => {
  const s = await setup({ clone: { files: FILES } });
  const dir = path.join(s.home, "boards", "nosearch");
  const r = await s.call({ hosted: true, id: "c554718fb7bf", dir });
  assert.equal(r.isError, undefined, JSON.stringify(r.structuredContent));
  const source = JSON.parse(await fsp.readFile(path.join(dir, ".heypcb", "source.json"), "utf8"));
  assert.equal(source.source, null);
  assert.match(source.sourceWhy, /clone answer names no source/);
  assert.match(sc(r).sourceWhy, /search_circuit_world/);
  assert.equal(source.worldUrl, "http://x/world/b/c554718fb7bf");
});

test("the call's own _meta: its maxCost stops the priced clone before anything is sent; its idempotency key goes with every poll", async () => {
  const s = await setup({ clone: { running: 1, files: FILES } });
  const dir = path.join(s.home, "boards", "capped", "wren");
  for (const maxCost of [0, 1]) {
    const r = await s.call({ id: "c1", dir }, { heypcb: { maxCost } });
    assert.equal(r.isError, true);
    assert.equal(sc(r).code, "spend_cap_unsupported", "as a proxied clone_circuit_world_board with the same _meta is refused");
    assert.equal(sc(r).written, false);
  }
  assert.equal(sc(await s.call({ id: "c1", dir }, { heypcb: { maxCost: -1 } })).code, "bad_spend_cap");
  assert.equal(s.fake.clones.length, 0, "nothing sent, nothing charged");
  assert.equal(await exists(path.join(s.home, "boards")), false, "no folder made");
  const ok = await s.call({ hosted: true, id: "c1", dir }, { heypcb: { idempotencyKey: "agent-key-1" } });
  assert.equal(ok.isError, undefined, JSON.stringify(ok.structuredContent));
  assert.deepEqual(s.fake.cloneMeta.map((m) => (m.heypcb as { idempotencyKey?: string }).idempotencyKey), ["agent-key-1", "agent-key-1"], "the agent's key on the copy and on its poll");
});

test("a copy still running at the deadline is clone_still_running, with nothing written", async () => {
  const s = await setup({ clone: { running: 99, files: FILES } }, { seams: { cloneDeadlineMs: 1 } });
  const dir = path.join(s.home, "boards", "slow");
  const r = await s.call({ hosted: true, id: "slow", dir });
  assert.equal(sc(r).code, "clone_still_running");
  assert.equal(sc(r).retryable, true);
  assert.equal(sc(r).written, false);
  assert.match(sc(r).fix, /fetch_circuit_world_board again with the same id and dir/);
  assert.ok(s.fake.clones.length >= 1);
  assert.equal(await exists(dir), false);
  assert.equal(s.fake.requests.some((q) => /\/files\//.test(q.path)), false, "no file list asked for");
});

test("a folder that holds secrets, or this computer's sign-in, is refused as dir itself, even missing or empty", async () => {
  const s = await setup({ clone: { files: FILES } }, { storeDir: (home) => path.join(home, "signin") });
  await fsp.mkdir(path.join(s.home, ".aws"));
  for (const dir of [path.join(s.home, ".ssh"), path.join(s.home, ".aws"), path.join(s.home, ".ssh", "sub"), path.join(s.home, "signin")]) {
    const r = await s.call({ id: "c1", dir });
    assert.equal(sc(r).code, "protected_dir", `${dir}: ${JSON.stringify(sc(r))}`);
    assert.match(sc(r).fix, /dir/);
  }
  assert.match(sc(await s.call({ id: "c1", dir: path.join(s.home, "signin") })).error, /sign-in/);
  assert.equal(s.fake.clones.length, 0, "nothing asked of HeyPCB");
  assert.equal(await exists(path.join(s.home, ".ssh")), false, "~/.ssh was not made");
  assert.deepEqual(await fsp.readdir(path.join(s.home, ".aws")), [], "~/.aws stays empty");
  assert.equal(await exists(path.join(s.home, "signin")), false);
});

test("a file that takes long to download still sends progress meanwhile", async () => {
  const s = await setup({ clone: { files: FILES }, duringDownload: (rel) => (rel === "vme-wren.kicad_pcb" ? new Promise((r) => setTimeout(r, 900)) : undefined) }, { seams: { progressMs: 100 } });
  const r = await s.call({ hosted: true, id: "big", dir: path.join(s.home, "boards", "big") });
  assert.equal(r.isError, undefined, JSON.stringify(r.structuredContent));
  const during = s.progress.filter((m) => m.startsWith("Downloading 5 files"));
  assert.ok(during.length >= 4, `progress while the board file was on its way: ${s.progress.join(" | ")}`);
  assert.ok(during.some((m) => /: [1-4] done/.test(m)), "the count so far");
});

test("a file that arrives with other bytes than the manifest says leaves nothing written", async () => {
  let projects: Map<string, { files: Map<string, Buffer> }> | null = null;
  const s = await setup({
    clone: { files: FILES },
    // The fake serves the bytes it held when a download began. Four go at once, so the fifth file is asked for
    // only after one of them was answered: change it while the first is served.
    duringDownload: (rel) => {
      if (rel !== "wren.pretty/R.kicad_mod") projects!.get("prj_world_b1")!.files.set("wren.pretty/R.kicad_mod", Buffer.from("(footprint \"R\") ; changed\n"));
    },
  });
  projects = s.fake.projects as unknown as typeof projects;
  const dir = path.join(s.home, "boards", "b1");
  const r = await s.call({ hosted: true, id: "b1", dir });
  assert.equal(r.isError, true);
  assert.equal(sc(r).code, "download_corrupt");
  assert.equal(sc(r).written, false);
  assert.ok(!(await exists(dir)), "the folder was never made");
  assert.deepEqual(await fsp.readdir(path.join(s.home, "boards")), [], "and no staging folder is left");
});

test("a manifest path that climbs out of the project is refused before any file is fetched", async () => {
  const s = await setup({ clone: { files: { ...FILES, "../evil.sh": "rm -rf ~\n" } } });
  const dir = path.join(s.home, "boards", "evil");
  const r = await s.call({ hosted: true, id: "evil", dir });
  assert.equal(sc(r).code, "unsafe_path");
  assert.ok(!(await exists(dir)));
  assert.ok(!(await exists(path.join(s.home, "boards", "evil.sh"))));
  assert.equal(s.fake.requests.filter((q) => q.method === "GET" && /\/files\/(?!manifest)/.test(q.path)).length, 0, "no file was downloaded");
});

test("a folder that already holds files is refused before the copy is asked for", async () => {
  const s = await setup({ clone: { files: FILES } });
  const dir = path.join(s.home, "boards", "used");
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, "notes.txt"), "mine\n");
  const r = await s.call({ id: "c1", dir });
  assert.equal(sc(r).code, "target_not_empty");
  assert.match(sc(r).fix, /fetch_circuit_world_board/);
  assert.equal(s.fake.clones.length, 0, "nothing asked of HeyPCB, nothing charged");
  assert.equal(await fsp.readFile(path.join(dir, "notes.txt"), "utf8"), "mine\n");
});

test("signed out: sign_in_required, and nothing is asked of HeyPCB", async () => {
  const s = await setup({ clone: { files: FILES } }, { signedOut: true });
  const r = await s.call({ id: "c1", dir: path.join(s.home, "boards", "x") });
  assert.equal(sc(r).code, "sign_in_required");
  assert.equal(s.fake.clones.length, 0);
});

test("the clone's own refusal reaches the agent as the clone said it, and a spend cap stops the call before it is sent", async () => {
  const refusal = { ok: false, code: "import_not_reusable", error: "This board's licence grants no copy.", fix: "Pick a board whose search_circuit_world row says cloneable: true.", retryable: false, written: false };
  const s = await setup({ clone: { refusal } });
  const dir = path.join(s.home, "boards", "nc");
  const r = await s.call({ id: "nc", dir });
  assert.equal(r.isError, true);
  assert.deepEqual(sc(r), refusal);
  assert.ok(!(await exists(dir)));
  const capped = await setup({ clone: { files: FILES } }, { maxSpend: 1 });
  const c = await capped.call({ id: "c1", dir: path.join(capped.home, "boards", "c1") });
  assert.equal(sc(c).code, "spend_cap_unsupported");
  assert.equal(capped.fake.clones.length, 0);
});

test("id and dir fetch one bounded, streamed catalogue ZIP without exposing its authorization", async () => {
  const s = await setup({ clone: { files: FILES, rows: [ROW] } });
  await s.search("wren");
  const dir = path.join(s.home, "original");
  const result = await s.call({ id: ROW.id, dir });
  const body = sc(result);
  assert.equal(result.isError, undefined, JSON.stringify(body));
  assert.deepEqual(s.fake.clones, [{ id: ROW.id, local: true }]);
  assert.equal(body.local, true);
  assert.equal(body.projectId, null);
  assert.equal(body.boardSha256, sha(FILES["vme-wren.kicad_pcb"]));
  const receipt = await fsp.readFile(path.join(dir, ".heypcb/source.json"), "utf8");
  assert.doesNotMatch(receipt + JSON.stringify(result) + JSON.stringify(s.progress), /abc\.def|downloadAuthorization/);
  assert.equal(JSON.parse(receipt).files.length, Object.keys(FILES).length);
  for (const [file, text] of Object.entries(FILES)) assert.equal(await fsp.readFile(path.join(dir, file), "utf8"), text);
  assert.equal(s.fake.requests.filter(r => r.path.endsWith("/kicad.zip")).length, 1);
  assert.ok(!s.fake.requests.some(r => r.path.includes("/files/")));
});

test("ZIP checkout rejects a swapped URL, redirects, broken archives and reserved paths without a hosted retry", async () => {
  const cases: NonNullable<FakeOptions["clone"]>[] = [
    { wrongUrl: true }, { redirect: true }, { archive: Buffer.from("bad zip") },
    { files: { ...FILES, "../escape": "" } }, { files: { ...FILES, ".GiT/config": "bad" } },
    { files: { ...FILES, ".claude/settings.json": "{}" } }, { files: { "notes.txt": "" } },
  ];
  for (const clone of cases) {
    const s = await setup({ clone });
    const dir = path.join(s.home, "checkout");
    const result = await s.call({ id: ROW.id, dir });
    assert.equal(result.isError, true);
    assert.doesNotMatch(JSON.stringify(result), /abc\.def/);
    assert.equal(await exists(dir), false);
    assert.equal(s.fake.clones.length, 1);
    assert.ok(!s.fake.requests.some(r => r.path === "/other" || r.path.includes("another/")));
  }
});

test("a project name, publication or known published board keeps the hosted route", async () => {
  const s = await setup({ clone: { files: FILES, rows: [{ ...ROW, kind: "published" }] } });
  await s.search("wren");
  for (const args of [{ id: ROW.id }, { id: "a", name: "My board" }, { id: "b", publication: { visibility: "private" } }]) {
    assert.equal(sc(await s.call({ ...args, dir: path.join(s.home, args.id) })).local, false);
  }
  assert.equal(sc(await s.call({ id: "c", hosted: false, name: "no", dir: s.home })).code, "bad_arguments");
  assert.equal(s.fake.clones.length, 3);
});
