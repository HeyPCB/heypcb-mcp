/**
 * push_project (2026-12-20) end to end, through the local server against the
 * fake host: a first push binds the folder as a new project; a bound folder
 * sends only what changed, after a checkpoint labelled with the message; a
 * copy that moved on HeyPCB is rejected with nothing sent ("fetch first");
 * a folder never bound replaces a named project only with replace: true;
 * publish: true publishes with the message as the version's notes, waits
 * out a running publish, and leaves the push standing when the publish is
 * refused; another tool's board is refused by name.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { CredentialStore } from "../src/credentials.ts";
import { startServer } from "../src/server.ts";
import { createHash } from "node:crypto";
import { PUSH_PROJECT_TOOL, pullAfter } from "../src/push-project.ts";
import { pull, Workspace, type FileApi } from "../src/workspace.ts";
import { startFakeHeypcb, type FakeOptions } from "./fake-heypcb.ts";
import { configFor, copyFixture, FIXTURES, TEST_KEY, tmpDir } from "./helpers.ts";

const cleanups: Array<() => Promise<void>> = [];
after(async () => {
  for (const c of cleanups.reverse()) await c().catch(() => {});
});

async function setup(fakeOpts: FakeOptions = {}) {
  const fake = await startFakeHeypcb(fakeOpts);
  cleanups.push(fake.close);
  const home = tmpDir();
  const store = new CredentialStore(path.join(home, ".config", "heypcb", "credentials.json"));
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const running = await startServer(serverSide, { config: configFor(fake.mcpUrl, { HEYPCB_API_KEY: TEST_KEY }), store, startupWaitMs: 5000, log: () => {}, home, localSeams: { pollMs: 5 } });
  const client = new Client({ name: "test-agent", version: "1.0.0" }, { capabilities: {} });
  await client.connect(clientSide);
  cleanups.push(async () => {
    await client.close();
    await running.close();
  });
  const call = async (name: string, args: Record<string, unknown> = {}) => (await client.callTool({ name, arguments: args })) as CallToolResult;
  return { fake, home, call };
}

const sc = (r: CallToolResult) => r.structuredContent as Record<string, any>;
const read = (root: string, rel: string) => fsp.readFile(path.join(root, ...rel.split("/")), "utf8");
const puts = (fake: Awaited<ReturnType<typeof setup>>["fake"]) => fake.requests.filter((r) => r.method === "PUT" && r.path.endsWith("/files")).map((r) => r.sync!);
/** Where in the fake's request log a tool call arrived (its /mcp POST), or -1. */
const callAt = (fake: Awaited<ReturnType<typeof setup>>["fake"], tool: string) =>
  fake.requests.findIndex((r) => r.path === "/mcp" && r.body.toString("utf8").includes(`"name":"${tool}"`));

async function bound(fakeOpts: FakeOptions = {}) {
  const s = await setup(fakeOpts);
  const root = await copyFixture("blinky2", s.home);
  const opened = await s.call("open_kicad_project", { path: root });
  assert.equal(opened.isError, undefined, JSON.stringify(opened.structuredContent));
  return { ...s, root, id: sc(opened).project.id as string };
}

test("its description routes a push and a Circuit World update here, says publish waits on the owner, and stays under 1400 characters", () => {
  const d = String(PUSH_PROJECT_TOOL.description);
  assert.ok(d.length <= 1400, `${d.length} characters`);
  for (const words of ["git push", "release", "never drive the HeyPCB website", "push_rejected", "checkpoint", "Publish only when the owner asked", "do not publish, and say so", "upload_project"]) {
    assert.ok(d.includes(words), words);
  }
});

test("a folder not bound yet goes up as a new HeyPCB project and is bound to it: nothing to checkpoint, nothing published", async () => {
  const s = await setup();
  const root = await copyFixture("blinky2", s.home);
  const r = await s.call("push_project", { path: root, message: "First push." });
  assert.equal(r.isError, undefined, JSON.stringify(r.structuredContent));
  const b = sc(r);
  assert.equal(b.binding, "new");
  assert.equal(s.fake.imports.length, 1);
  assert.equal(b.checkpoint, null);
  assert.equal(s.fake.checkpoints.length, 0);
  assert.ok(b.pushed.includes("blinky.kicad_pcb"));
  assert.equal(JSON.parse(await read(root, ".heypcb/workspace.json")).projectId, b.project.id);
  assert.equal(s.fake.publishes.length, 0);
  assert.match(b.next.at(-1), /publish: true/);
});

test("a bound folder sends only what changed, against the revision it last saw, after a checkpoint labelled with the message; then it is up to date", async () => {
  const s = await bound();
  const before = s.fake.revisionOf(s.id);
  await fsp.appendFile(path.join(s.root, "blinky.kicad_pcb"), "\n");
  const r = await s.call("push_project", { path: s.root, message: "Moved R1 left.\nTo make room for the connector." });
  assert.equal(r.isError, undefined, JSON.stringify(r.structuredContent));
  const b = sc(r);
  assert.equal(b.binding, "existing");
  assert.deepEqual(b.pushed, ["blinky.kicad_pcb"]);
  assert.deepEqual(s.fake.checkpoints, [{ project: s.id, label: "Before push: Moved R1 left." }]);
  assert.equal(b.checkpoint.label, "Before push: Moved R1 left.");
  assert.ok(callAt(s.fake, "save_checkpoint") >= 0 && callAt(s.fake, "save_checkpoint") < s.fake.requests.findIndex((q) => q.method === "PUT"), "the checkpoint is saved before the upload");
  const sent = puts(s.fake);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].baseRevision, before);
  assert.deepEqual(sent[0].files.map((f) => f.path).filter((p) => p === "blinky.kicad_pcb"), ["blinky.kicad_pcb"]);
  assert.equal(b.project.revision, s.fake.revisionOf(s.id));
  assert.notEqual(b.project.revision, before);
  assert.match(b.next.join(" "), /restore_board/);

  const again = sc(await s.call("push_project", { path: s.root, message: "Nothing new." }));
  assert.equal(again.upToDate, true);
  assert.deepEqual(again.pushed, []);
  assert.equal(again.checkpoint, null);
  assert.equal(puts(s.fake).length, 1, "no upload");
  assert.equal(s.fake.checkpoints.length, 1, "no checkpoint");
});

test("HeyPCB's copy and the folder both changed since the last sync: rejected with nothing sent, both sides named, and the on_conflict choice as the fix", async () => {
  const s = await bound();
  s.fake.editFile(s.id, "blinky.kicad_pcb", "(kicad_pcb (edited on the web))\n");
  await fsp.appendFile(path.join(s.root, "blinky.kicad_sch"), "\n");
  const here = await read(s.root, "blinky.kicad_sch");
  const r = await s.call("push_project", { path: s.root, message: "m", publish: true, title: "Blinky", license: "MIT" });
  assert.equal(r.isError, true);
  const b = sc(r);
  assert.equal(b.code, "push_rejected");
  assert.equal(b.written, false);
  assert.equal(b.revision, s.fake.revisionOf(s.id));
  assert.deepEqual(b.changed_here, ["blinky.kicad_sch"]);
  assert.deepEqual(b.changed_on_heypcb, ["blinky.kicad_pcb"]);
  assert.match(b.fix, /open_kicad_project with this path and on_conflict: "keep_local" .*"take_heypcb"/);
  assert.equal(puts(s.fake).length, 0);
  assert.equal(s.fake.checkpoints.length, 0);
  assert.equal(s.fake.publishes.length, 0);
  assert.equal(await read(s.root, "blinky.kicad_sch"), here);

  // The move it names clears it: keep_local sends the sheet and keeps HeyPCB's board, then the push is up to date.
  const kept = await s.call("open_kicad_project", { path: s.root, on_conflict: "keep_local" });
  assert.equal(kept.isError, undefined, JSON.stringify(sc(kept)));
  assert.equal(await read(s.root, "blinky.kicad_pcb"), "(kicad_pcb (edited on the web))\n");
  assert.equal(sc(await s.call("push_project", { path: s.root })).upToDate, true);
});

test("HeyPCB moved and nothing here changed: its changes come here, the push is up to date, and a publish goes on", async () => {
  const s = await bound();
  s.fake.editFile(s.id, "blinky.kicad_pcb", "(kicad_pcb (edited on the web))\n");
  const r = await s.call("push_project", { path: s.root, message: "Publish the web's edit", publish: true, title: "Blinky", license: "MIT" });
  assert.equal(r.isError, undefined, JSON.stringify(sc(r)));
  const b = sc(r);
  assert.equal(b.upToDate, true);
  assert.deepEqual(b.pushed, []);
  assert.deepEqual(b.local_files_changed, ["blinky.kicad_pcb"]);
  assert.equal(await read(s.root, "blinky.kicad_pcb"), "(kicad_pcb (edited on the web))\n");
  assert.equal(puts(s.fake).length, 0);
  assert.equal(s.fake.checkpoints.length, 0, "nothing of HeyPCB's is changed, so nothing to checkpoint");
  assert.equal(s.fake.publishes.length, 1);
  assert.equal(b.project.revision, s.fake.revisionOf(s.id));
});

test("a file changed on both sides waits for the user's choice: refused before anything is read, saved or sent", async () => {
  const s = await bound();
  const file = path.join(s.root, ".heypcb", "workspace.json");
  const state = JSON.parse(await fsp.readFile(file, "utf8"));
  await fsp.writeFile(file, JSON.stringify({ ...state, conflicts: ["blinky.kicad_pcb"] }));
  await fsp.appendFile(path.join(s.root, "blinky.kicad_pcb"), "\n");
  const before = s.fake.requests.length;
  const r = await s.call("push_project", { path: s.root, message: "m", publish: true, title: "Blinky", license: "MIT" });
  assert.equal(r.isError, true);
  const b = sc(r);
  assert.equal(b.code, "workspace_conflict");
  assert.equal(b.written, false);
  assert.match(b.fix, /on_conflict/);
  assert.deepEqual(b.conflicts, ["blinky.kicad_pcb"]);
  assert.equal(s.fake.requests.length, before, "no request at all");
  assert.equal(s.fake.checkpoints.length, 0);
});

test("a push cut off after it was sent is replayed under its own key, never rejected as HeyPCB's change nor written twice", async () => {
  const s = await bound({ dropPutReply: true, manifestAfterPutFault: true });
  await fsp.writeFile(path.join(s.root, "blinky.kicad_pcb"), "(kicad_pcb (local))\n");
  const lost = await s.call("push_project", { path: s.root, message: "Moved R1" });
  assert.equal(lost.isError, true);
  assert.equal(sc(lost).code, "write_outcome_unknown");
  assert.equal(s.fake.projects.get(s.id)!.revision, 2, "the first push landed");
  s.fake.opts.dropPutReply = false;
  s.fake.opts.manifestAfterPutFault = false;
  const again = await s.call("push_project", { path: s.root, message: "Moved R1" });
  assert.equal(again.isError, undefined, JSON.stringify(sc(again)));
  assert.deepEqual(sc(again).pushed, ["blinky.kicad_pcb"]);
  const keys = s.fake.requests.filter((r) => r.method === "PUT").map((r) => r.headers["idempotency-key"]);
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1], "the replay is the same write");
  assert.equal(s.fake.projects.get(s.id)!.revision, 2, "written once");
  assert.equal(sc(again).project.revision, s.fake.revisionOf(s.id));
});

test("a sync the server refused (409) leaves nothing pending: the next push is rejected with nothing sent, not replayed", async () => {
  // Measured on a local stack 2026-12-20: open_kicad_project's sync got a 409, kept its sync key, and push_project
  // took that for a push cut off in flight, so it saved a checkpoint and sent a PUT bound to fail.
  const s = await bound();
  s.fake.editFile(s.id, "blinky.kicad_pcb", "(kicad_pcb (edited on the web))\n");
  await fsp.appendFile(path.join(s.root, "blinky.kicad_pcb"), "\n");
  const opened = await s.call("open_kicad_project", { path: s.root });
  assert.equal(sc(opened).code, "workspace_conflict");
  const state = JSON.parse(await fsp.readFile(path.join(s.root, ".heypcb", "workspace.json"), "utf8"));
  assert.equal(state.pendingSync, undefined, "a refused write is not pending");
  const putsBefore = puts(s.fake).length;
  const r = await s.call("push_project", { path: s.root, message: "m" });
  assert.equal(sc(r).code, "push_rejected");
  assert.equal(puts(s.fake).length, putsBefore, "nothing sent");
  assert.equal(s.fake.checkpoints.length, 0);
});

test("publish: true publishes after the push with the message as the version's notes", async () => {
  const s = await bound();
  await fsp.appendFile(path.join(s.root, "blinky.kicad_pcb"), "\n");
  const r = await s.call("push_project", { path: s.root, message: "Moved R1.", publish: true, title: "Blinky", license: "CERN-OHL-S-2.0", tags: ["led"] });
  assert.equal(r.isError, undefined, JSON.stringify(r.structuredContent));
  const b = sc(r);
  assert.deepEqual(s.fake.publishes, [{ project: s.id, notes: "Moved R1.", title: "Blinky", license: "CERN-OHL-S-2.0", tags: ["led"] }]);
  assert.ok(callAt(s.fake, "publish_board") > s.fake.requests.findIndex((q) => q.method === "PUT"), "the publish comes after the upload");
  assert.equal(b.published.version.number, 1);
  assert.equal(b.published.version.notes, "Moved R1.");
  assert.match(b.next[0], /^Published version 1 on Circuit World/);
});

test("a publish still running when publish_board answers hands its handle back at once: no wait inside the call", async () => {
  const s = await bound({ publish: { running: 1 } });
  await fsp.appendFile(path.join(s.root, "blinky.kicad_pcb"), "\n");
  const r = await s.call("push_project", { path: s.root, message: "Moved R1.", publish: true, title: "Blinky", license: "CERN-OHL-S-2.0" });
  assert.equal(r.isError, undefined, JSON.stringify(sc(r)));
  const b = sc(r);
  assert.equal(b.published.status, "running");
  assert.match(b.published.handle, /^mcp\.publish\./);
  assert.equal(s.fake.publishResults.length, 0, "never collected inside the push");
  assert.match(b.next[0], /get_publish_result/);
  assert.deepEqual(b.pushed, ["blinky.kicad_pcb"], "the push itself landed");
});

test("a refused publish leaves the push standing: publish_refused carries the refusal, and its fix leads next", async () => {
  const choice = { ok: false, code: "publish_choice", error: "A first publish needs a title and a licence the owner chose.", fix: "Ask the owner. With no one to ask, do not publish, and say so in your last message.", retryable: false, written: false };
  const s = await bound({ publish: { refusal: choice } });
  await fsp.appendFile(path.join(s.root, "blinky.kicad_pcb"), "\n");
  const r = await s.call("push_project", { path: s.root, message: "m", publish: true });
  assert.equal(r.isError, undefined);
  const b = sc(r);
  assert.deepEqual(b.pushed, ["blinky.kicad_pcb"]);
  assert.equal(b.published, null);
  assert.equal(b.publish_refused.code, "publish_choice");
  assert.match(b.next[0], /^The push landed; the publish did not: .*do not publish, and say so/);
});

test("a folder never bound to the named project is refused push_not_bound; with replace: true its files replace the project's after a checkpoint, and it is bound", async () => {
  const s = await setup();
  const root = await copyFixture("blinky2", s.home);
  const up = await s.call("upload_project", { path: root });
  assert.equal(up.isError, undefined, JSON.stringify(up.structuredContent));
  const project = sc(up).project.id as string;
  await fsp.appendFile(path.join(root, "blinky.kicad_pcb"), "\n");

  const refused = await s.call("push_project", { path: root, project });
  assert.equal(refused.isError, true);
  assert.equal(sc(refused).code, "push_not_bound");
  assert.match(sc(refused).fix, /replace: true/);
  await assert.rejects(fsp.access(path.join(root, ".heypcb", "workspace.json")));
  assert.equal(puts(s.fake).length, 0);
  assert.equal(s.fake.checkpoints.length, 0);

  // A sheet only HeyPCB has: a replace leaves HeyPCB holding exactly this folder's files, and never brings it here.
  s.fake.editFile(project, "old.kicad_sch", "(kicad_sch (old))\n");
  const r = await s.call("push_project", { path: root, project, replace: true, message: "Replace with my folder." });
  assert.equal(r.isError, undefined, JSON.stringify(r.structuredContent));
  const b = sc(r);
  assert.equal(b.binding, "replaced");
  assert.deepEqual(b.deleted_on_heypcb, ["old.kicad_sch"]);
  assert.equal(s.fake.projects.get(project)!.files.has("old.kicad_sch"), false);
  await assert.rejects(fsp.access(path.join(root, "old.kicad_sch")), "a file only HeyPCB had is not brought into the folder");
  assert.deepEqual(s.fake.checkpoints, [{ project, label: "Before push: Replace with my folder." }]);
  assert.equal(puts(s.fake).length, 1);
  assert.equal(s.fake.projects.get(project)!.files.get("blinky.kicad_pcb")!.toString("utf8"), await read(root, "blinky.kicad_pcb"));
  assert.equal(JSON.parse(await read(root, ".heypcb/workspace.json")).projectId, project);
});

test("an empty project (create_project's) is filled from the folder with no replace and nothing to checkpoint", async () => {
  const s = await setup();
  const root = await copyFixture("blinky2", s.home);
  s.fake.projects.set("prjempty0001", { revision: 0, files: new Map(), stem: "blinky" });
  const r = await s.call("push_project", { path: root, project: "prjempty0001", message: "First files" });
  assert.equal(r.isError, undefined, JSON.stringify(sc(r)));
  const b = sc(r);
  assert.equal(b.binding, "filled");
  assert.equal(s.fake.checkpoints.length, 0);
  assert.deepEqual(b.deleted_on_heypcb, []);
  assert.equal(s.fake.projects.get("prjempty0001")!.files.get("blinky.kicad_pcb")!.toString("utf8"), await read(root, "blinky.kicad_pcb"));
  assert.equal(JSON.parse(await read(root, ".heypcb/workspace.json")).projectId, "prjempty0001");
});

test("replace into a board HeyPCB designed from its own design: the engine's convert refusal comes back with moves this server holds, the folder unbound", async () => {
  const s = await setup();
  const root = await copyFixture("blinky2", s.home);
  const up = await s.call("upload_project", { path: root });
  const project = sc(up).project.id as string;
  s.fake.opts.put409 = { code: "sync_converts_engine_project" };
  const r = await s.call("push_project", { path: root, project, replace: true, message: "Mine" });
  assert.equal(r.isError, true);
  assert.equal(sc(r).code, "sync_converts_engine_project");
  assert.equal(sc(r).written, false);
  assert.match(sc(r).fix, /push_project again without `project`/);
  assert.match(sc(r).fix, /Update from KiCad files/);
  await assert.rejects(fsp.access(path.join(root, ".heypcb", "workspace.json")), "the folder goes back to unbound");
});

test("a 409 that is not a stale base is no conflict: a routing job's passes through, and an in-flight write is read back and kept pending", async () => {
  const s = await bound();
  await fsp.appendFile(path.join(s.root, "blinky.kicad_pcb"), "\n");
  s.fake.opts.put409 = { code: "route_job_running" };
  const busy = await s.call("push_project", { path: s.root, message: "m" });
  assert.equal(sc(busy).code, "route_job_running");
  assert.doesNotMatch(String(sc(busy).error), /changed since/);

  s.fake.opts.put409 = { code: "idempotency_in_flight" };
  const flight = await s.call("push_project", { path: s.root, message: "m" });
  assert.equal(sc(flight).code, "write_outcome_unknown");
  const state = JSON.parse(await read(s.root, ".heypcb/workspace.json"));
  assert.equal(typeof state.pendingSync?.key, "string", "a write that may still land stays pending");
});

test("a replace refused because HeyPCB changed after it was read: push_rejected naming replace again, the folder unbound, never open_kicad_project", async () => {
  const s = await setup();
  const root = await copyFixture("blinky2", s.home);
  const project = sc(await s.call("upload_project", { path: root })).project.id as string;
  s.fake.opts.put409 = { code: "sync_conflict" };
  const r = await s.call("push_project", { path: root, project, replace: true, message: "Mine" });
  assert.equal(sc(r).code, "push_rejected");
  assert.equal(sc(r).written, false);
  assert.match(sc(r).fix, /replace: true/);
  assert.doesNotMatch(sc(r).fix, /open_kicad_project/);
  await assert.rejects(fsp.access(path.join(root, ".heypcb", "workspace.json")));
});

test("a replace whose outcome nobody knows stays bound with its key pending, and the next push sends that same write once", async () => {
  const s = await setup();
  const root = await copyFixture("blinky2", s.home);
  const project = sc(await s.call("upload_project", { path: root })).project.id as string;
  await fsp.appendFile(path.join(root, "blinky.kicad_pcb"), "\n");
  s.fake.opts.put409 = { code: "idempotency_outcome_unknown" };
  const r = await s.call("push_project", { path: root, project, replace: true, message: "Mine" });
  assert.equal(sc(r).code, "write_outcome_unknown");
  assert.match(sc(r).fix, /stays bound .* without `replace`/);
  const state = JSON.parse(await read(root, ".heypcb/workspace.json"));
  assert.equal(state.projectId, project);
  const key = state.pendingSync?.key;
  assert.equal(typeof key, "string");

  const again = await s.call("push_project", { path: root, message: "Mine" });
  assert.equal(again.isError, undefined, JSON.stringify(sc(again)));
  const sent = s.fake.requests.filter((q) => q.method === "PUT").map((q) => q.headers["idempotency-key"]);
  assert.equal(sent[sent.length - 1], key, "the same write, under the same key");
  assert.equal(s.fake.projects.get(project)!.files.get("blinky.kicad_pcb")!.toString("utf8"), await read(root, "blinky.kicad_pcb"));
});

test("a sync refused with written false leaves nothing pending, so the next push neither skips its checks nor replays that refusal", async () => {
  const s = await bound();
  await fsp.appendFile(path.join(s.root, "blinky.kicad_pcb"), "\n");
  s.fake.opts.put409 = { code: "sync_converts_engine_project" };
  const r = await s.call("push_project", { path: s.root, message: "m" });
  assert.equal(sc(r).code, "sync_converts_engine_project");
  assert.equal(JSON.parse(await read(s.root, ".heypcb/workspace.json")).pendingSync, undefined);
});

test("a file HeyPCB removed is reported where the push removed it here, with its backup", async () => {
  const s = await bound();
  const p = s.fake.projects.get(s.id)!;
  p.files.delete("blinky.kicad_sch");
  p.revision++;
  const r = await s.call("push_project", { path: s.root });
  assert.equal(r.isError, undefined, JSON.stringify(sc(r)));
  const b = sc(r);
  assert.deepEqual(b.deleted_here, ["blinky.kicad_sch"]);
  await assert.rejects(fsp.access(path.join(s.root, "blinky.kicad_sch")));
  assert.ok(b.next.some((l: string) => /no longer has blinky\.kicad_sch/.test(l)), JSON.stringify(b.next));
});

test("a pull that fails after the push landed keeps the push's answer, with the failure nested and the publish still made", async () => {
  const s = await bound({ manifestReadsAfterPut: 1 });
  await fsp.appendFile(path.join(s.root, "blinky.kicad_pcb"), "\n");
  const r = await s.call("push_project", { path: s.root, message: "Moved R1.", publish: true, title: "Blinky", license: "MIT" });
  assert.equal(r.isError, undefined, JSON.stringify(sc(r)));
  const b = sc(r);
  assert.deepEqual(b.pushed, ["blinky.kicad_pcb"]);
  assert.equal(typeof b.sync_error?.code, "string");
  assert.match(b.next.join(" "), /push landed, but bringing HeyPCB's copy back here failed/);
  assert.equal(s.fake.publishes.length, 1);
});

test("files HeyPCB saved but could not read into its design are never published on a guess", async () => {
  const s = await setup({ firstSyncAdopted: false });
  const root = await copyFixture("blinky2", s.home);
  s.fake.projects.set("prjempty0002", { revision: 0, files: new Map(), stem: "blinky" });
  const r = await s.call("push_project", { path: root, project: "prjempty0002", message: "First", publish: true, title: "Blinky", license: "MIT" });
  assert.equal(r.isError, undefined, JSON.stringify(sc(r)));
  const b = sc(r);
  assert.equal(b.adopted, false);
  assert.equal(b.published, null);
  assert.equal(b.publish_refused.code, "push_not_adopted");
  assert.equal(s.fake.publishes.length, 0);

  // A retry sends nothing, and the folder still remembers the design was not read: held again.
  const again = sc(await s.call("push_project", { path: root, message: "First", publish: true, title: "Blinky", license: "MIT" }));
  assert.equal(again.upToDate, true);
  assert.equal(again.adopted, false);
  assert.equal(again.publish_refused.code, "push_not_adopted");
  assert.equal(s.fake.publishes.length, 0);
});

test("a push retried after its publish landed reads it back and publishes nothing twice; other notes publish a new version", async () => {
  const s = await bound();
  await fsp.appendFile(path.join(s.root, "blinky.kicad_pcb"), "\n");
  const first = await s.call("push_project", { path: s.root, message: "Moved R1.", publish: true, title: "Blinky", license: "MIT" });
  assert.equal(first.isError, undefined, JSON.stringify(sc(first)));
  const retried = await s.call("push_project", { path: s.root, message: "Moved R1.", publish: true });
  const b = sc(retried);
  assert.equal(b.upToDate, true);
  assert.equal(b.already_published.version.number, 1);
  assert.match(b.next[0], /^Already on Circuit World: Version 1/);
  assert.equal(s.fake.publishes.length, 1);
  const other = await s.call("push_project", { path: s.root, message: "Republish with a new note.", publish: true });
  assert.equal(sc(other).published.version.number, 2);
  assert.equal(s.fake.publishes.length, 2);
});

test("a 4xx refusal with no written field is final too: nothing pending on a bound push, and a refused replace unbinds", async () => {
  const s = await bound();
  await fsp.appendFile(path.join(s.root, "blinky.kicad_pcb"), "\n");
  s.fake.opts.put409 = { code: "route_job_running", omitWritten: true };
  assert.equal(sc(await s.call("push_project", { path: s.root, message: "m" })).code, "route_job_running");
  assert.equal(JSON.parse(await read(s.root, ".heypcb/workspace.json")).pendingSync, undefined);

  const root = await copyFixture("blinky2", path.join(s.home, "other"));
  const project = sc(await s.call("upload_project", { path: root })).project.id as string;
  s.fake.opts.put409 = { code: "route_job_running", omitWritten: true };
  const r = await s.call("push_project", { path: root, project, replace: true, message: "Mine" });
  assert.equal(sc(r).code, "route_job_running");
  await assert.rejects(fsp.access(path.join(root, ".heypcb", "workspace.json")), "unbound: nothing was written");
});

test("the retry read-back never stops a real publish: not after the call brought HeyPCB's changes, not with other notes", async () => {
  const s = await bound();
  await fsp.appendFile(path.join(s.root, "blinky.kicad_pcb"), "\n");
  assert.equal(sc(await s.call("push_project", { path: s.root, message: "Fix", publish: true, title: "Blinky", license: "MIT" })).published.version.number, 1);
  s.fake.editFile(s.id, "blinky.kicad_pcb", "(kicad_pcb (edited on the web))\n");
  const b = sc(await s.call("push_project", { path: s.root, message: "Fix", publish: true }));
  assert.deepEqual(b.local_files_changed, ["blinky.kicad_pcb"]);
  assert.equal(b.published.version.number, 2, "HeyPCB's edit came here, so this is a new board to publish");
  assert.equal(sc(await s.call("push_project", { path: s.root, publish: true })).published.version.number, 3, "no notes after a version with notes: a new version");
  assert.equal(sc(await s.call("push_project", { path: s.root, publish: true })).already_published?.version.number, 3, "the same call again is its retry");
  assert.equal(s.fake.publishes.length, 3);
});

test("a pull failing after the push landed leaves a full pull owed, and the next open_kicad_project makes it", async () => {
  const s = await bound({ manifestReadsAfterPut: 1 });
  await fsp.appendFile(path.join(s.root, "blinky.kicad_pcb"), "\n");
  const b = sc(await s.call("push_project", { path: s.root, message: "m" }));
  assert.equal(typeof b.sync_error?.code, "string");
  assert.match(b.next.join(" "), /open_kicad_project with this path: it brings the whole of HeyPCB's copy here/);
  assert.equal(JSON.parse(await read(s.root, ".heypcb/workspace.json")).pullOwed, true);

  // HeyPCB normalised a file at the same revision: only a full pull brings it.
  delete s.fake.opts.manifestReadsAfterPut;
  s.fake.projects.get(s.id)!.files.set("blinky.kicad_pro", Buffer.from("{\"normalised\": true}\n"));
  const opened = await s.call("open_kicad_project", { path: s.root });
  assert.equal(opened.isError, undefined, JSON.stringify(sc(opened)));
  assert.equal(await read(s.root, "blinky.kicad_pro"), "{\"normalised\": true}\n");
  assert.equal(JSON.parse(await read(s.root, ".heypcb/workspace.json")).pullOwed, undefined);
});

test("pullAfter nests any failure, a file KiCad holds open included, and stops only for a cancelled call", async () => {
  const root = tmpDir();
  const ws = new Workspace(root, { version: 1, projectId: "p1", apiBase: "http://x", stem: "blinky", revision: "r2", files: {}, conflicts: [], boundAt: new Date().toISOString() });
  await ws.save({ create: true });
  const busy = Object.assign(new Error("EBUSY: resource busy or locked, open 'blinky.kicad_pcb'"), { code: "EBUSY" });
  const r = await pullAfter(ws, async () => { throw busy; });
  assert.equal(r.pulled, null);
  assert.equal(r.syncError?.code, "pull_failed");
  assert.match(String(r.syncError?.error), /EBUSY/);
  const stop = new AbortController();
  stop.abort();
  await assert.rejects(pullAfter(ws, async () => { throw busy; }, stop.signal), /EBUSY/);
});

test("a pull that fails partway keeps the files it wrote as synced at HeyPCB's bytes; it is owed only at the revision the folder has", async () => {
  const root = tmpDir();
  const h = (b: string) => createHash("sha256").update(b).digest("hex");
  await fsp.writeFile(path.join(root, "a.kicad_sch"), "A1");
  // A new file HeyPCB made, in a folder that refuses the write, as a file KiCad holds open does.
  await fsp.mkdir(path.join(root, "sub"));
  await fsp.chmod(path.join(root, "sub"), 0o555);
  const ws = new Workspace(root, {
    version: 1, projectId: "p1", apiBase: "http://x", stem: "a", revision: "r1", conflicts: [], boundAt: new Date().toISOString(),
    files: { "a.kicad_sch": { local: h("A1"), remote: h("A1") } },
  });
  await ws.save({ create: true });
  const bodies: Record<string, string> = { "a.kicad_sch": "A2", "sub/b.kicad_pcb": "B2" };
  let revision = "r2";
  const api = {
    list: async () => ({ revision, files: Object.entries(bodies).map(([p, b]) => ({ path: p, sha256: h(b) })) }),
    download: async (_id: string, rel: string) => Buffer.from(bodies[rel]),
  } as unknown as FileApi;
  await assert.rejects(pull(ws, api), (err: unknown) => {
    const r = (err as { refusal?: Record<string, unknown> }).refusal;
    assert.equal(r?.code, "pull_failed", "a raw file error is a refusal");
    assert.deepEqual(r?.local_files_changed, ["a.kicad_sch"], "it names what it already wrote here");
    return true;
  });
  assert.equal(await fsp.readFile(path.join(root, "a.kicad_sch"), "utf8"), "A2");
  assert.deepEqual(ws.state.files["a.kicad_sch"], { local: h("A2"), remote: h("A2") });
  assert.equal(ws.state.files["sub/b.kicad_pcb"], undefined);
  assert.equal(ws.state.revision, "r1");
  assert.equal(ws.state.pullOwed, undefined, "at a new revision the next pull compares every file anyway");

  // HeyPCB changes a.kicad_sch again before the next pull: it is taken, never a conflict (nobody edited it here).
  await fsp.chmod(path.join(root, "sub"), 0o755);
  bodies["a.kicad_sch"] = "A3";
  revision = "r3";
  const r = await pull(ws, api);
  assert.deepEqual(r.conflicts, []);
  assert.deepEqual(r.changed.sort(), ["a.kicad_sch", "sub/b.kicad_pcb"]);
  assert.equal(ws.state.revision, "r3");

  // Failing at the revision the folder has (a full pull: take_heypcb here) is owed, and a conflict it resolved goes.
  await fsp.writeFile(path.join(root, "a.kicad_sch"), "mine");
  await fsp.writeFile(path.join(root, "a.kicad_sch.heypcb-new"), "A4");
  ws.state.conflicts = ["a.kicad_sch"];
  bodies["a.kicad_sch"] = "A4";
  bodies["sub/c.kicad_pcb"] = "C1";
  await fsp.chmod(path.join(root, "sub"), 0o555);
  await assert.rejects(pull(ws, api, { takeHeypcb: true }));
  await fsp.chmod(path.join(root, "sub"), 0o755);
  assert.equal(await fsp.readFile(path.join(root, "a.kicad_sch"), "utf8"), "A4");
  assert.deepEqual(ws.state.conflicts, [], "a file replaced with HeyPCB's copy is no longer a conflict");
  await assert.rejects(fsp.stat(path.join(root, "a.kicad_sch.heypcb-new")));
  assert.equal(ws.state.pullOwed, true);
});

test("a landed push owes its pull until one completes: a read that pushed leaves it owed, and the next sync makes it", async () => {
  const s = await bound();
  await fsp.appendFile(path.join(s.root, "blinky.kicad_pcb"), "\n");
  const res = await s.call("read_board", { project: s.id });
  assert.deepEqual((res._meta as any).heypcb.local.pushed, ["blinky.kicad_pcb"]);
  assert.equal(JSON.parse(await read(s.root, ".heypcb/workspace.json")).pullOwed, true);
  // HeyPCB normalised a file at the revision that read pushed: only the owed full pull brings it.
  s.fake.projects.get(s.id)!.files.set("blinky.kicad_pro", Buffer.from("{\"normalised\": true}\n"));
  const r = sc(await s.call("push_project", { path: s.root }));
  assert.deepEqual(r.local_files_changed, ["blinky.kicad_pro"], JSON.stringify(r));
  assert.equal(JSON.parse(await read(s.root, ".heypcb/workspace.json")).pullOwed, undefined);
});

test("an owed pull is made by a push with nothing to send, and its retry of a publish that landed is read back, never published twice", async () => {
  const s = await bound({ manifestReadsAfterPut: 1 });
  await fsp.appendFile(path.join(s.root, "blinky.kicad_pcb"), "\n");
  const first = sc(await s.call("push_project", { path: s.root, message: "Fix", publish: true, title: "Blinky", license: "MIT" }));
  assert.equal(typeof first.sync_error?.code, "string");
  assert.equal(first.published.version.number, 1);

  // The same call again (its reply was lost): HeyPCB normalised a file at the revision this folder pushed.
  delete s.fake.opts.manifestReadsAfterPut;
  s.fake.projects.get(s.id)!.files.set("blinky.kicad_pro", Buffer.from("{\"normalised\": true}\n"));
  const retried = sc(await s.call("push_project", { path: s.root, message: "Fix", publish: true }));
  assert.deepEqual(retried.local_files_changed, ["blinky.kicad_pro"], "the owed pull was made");
  assert.doesNotMatch(retried.next.join(" "), /Everything is up to date/);
  assert.equal(retried.already_published.version.number, 1);
  assert.equal(s.fake.publishes.length, 1);
  assert.equal(JSON.parse(await read(s.root, ".heypcb/workspace.json")).pullOwed, undefined);
});

test("a design HeyPCB did not read stays held when HeyPCB's board moves (a write there is no read), until a sync says otherwise", async () => {
  const s = await setup({ firstSyncAdopted: false });
  const root = await copyFixture("blinky2", s.home);
  s.fake.projects.set("prjempty0003", { revision: 0, files: new Map(), stem: "blinky" });
  assert.equal(sc(await s.call("push_project", { path: root, project: "prjempty0003", publish: true, title: "Blinky", license: "MIT" })).publish_refused.code, "push_not_adopted");
  s.fake.editFile("prjempty0003", "blinky.kicad_pcb", "(kicad_pcb (renumbered on HeyPCB))\n");
  const still = sc(await s.call("push_project", { path: root, publish: true }));
  assert.equal(still.adopted, false);
  assert.equal(still.publish_refused?.code, "push_not_adopted", JSON.stringify(still));
  assert.equal(s.fake.publishes.length, 0);
  // A sync with no word on it (the fake answers only a project's first) leaves it unsaid, not false.
  await fsp.appendFile(path.join(root, "blinky.kicad_sch"), "\n");
  const next = sc(await s.call("push_project", { path: root, publish: true }));
  assert.equal(next.adopted, undefined);
  assert.equal(next.published.version.number, 1);
});

test("an adoption a read-back cannot tell holds the publish: a lost reply is neither the older answer nor a pass", async () => {
  const s = await setup({ firstSyncAdopted: false });
  const root = await copyFixture("blinky2", s.home);
  s.fake.projects.set("prjempty0004", { revision: 0, files: new Map(), stem: "blinky" });
  assert.equal(sc(await s.call("push_project", { path: root, project: "prjempty0004" })).adopted, false);
  s.fake.opts.dropPutReply = true;
  await fsp.appendFile(path.join(root, "blinky.kicad_sch"), "\n");
  const lost = sc(await s.call("push_project", { path: root, message: "m", publish: true }));
  assert.deepEqual(lost.pushed, ["blinky.kicad_sch"], JSON.stringify(lost));
  assert.equal(lost.adopted, null);
  assert.equal(lost.publish_refused.code, "push_adoption_unknown");
  assert.equal(s.fake.publishes.length, 0);
});

test("a folder that owes a pull makes it before it pushes: HeyPCB's normalised file is kept there and comes here, never sent back", async () => {
  for (const tool of ["push_project", "open_kicad_project"] as const) {
    const s = await bound({ manifestReadsAfterPut: 1 });
    await fsp.appendFile(path.join(s.root, "blinky.kicad_pcb"), "\n");
    assert.equal(typeof sc(await s.call("push_project", { path: s.root, message: "m" })).sync_error?.code, "string");
    delete s.fake.opts.manifestReadsAfterPut;
    const normalised = "{\"normalised\": true}\n";
    s.fake.projects.get(s.id)!.files.set("blinky.kicad_pro", Buffer.from(normalised));
    await fsp.appendFile(path.join(s.root, "blinky.kicad_sch"), "\n");
    const before = puts(s.fake).length;
    const r = sc(await s.call(tool, { path: s.root, ...(tool === "push_project" ? { message: "sheet" } : {}) }));
    assert.deepEqual(r.pushed, ["blinky.kicad_sch"], `${tool}: ${JSON.stringify(r)}`);
    assert.ok(r.local_files_changed.includes("blinky.kicad_pro"), `${tool}: the owed pull is reported`);
    assert.equal(s.fake.projects.get(s.id)!.files.get("blinky.kicad_pro")!.toString("utf8"), normalised, `${tool}: HeyPCB keeps its file`);
    assert.equal(await read(s.root, "blinky.kicad_pro"), normalised);
    assert.equal(puts(s.fake).length, before + 1);
  }
});

test("a key carried from a send that may have landed stays pending through a refusal from in front of the store (a rate limit)", async () => {
  const s = await bound();
  await fsp.appendFile(path.join(s.root, "blinky.kicad_pcb"), "\n");
  s.fake.opts.put409 = { code: "idempotency_outcome_unknown" };
  assert.equal(sc(await s.call("push_project", { path: s.root, message: "m" })).code, "write_outcome_unknown");
  const key = JSON.parse(await read(s.root, ".heypcb/workspace.json")).pendingSync.key;
  s.fake.opts.put409 = { code: "rate_limited", status: 429, omitWritten: true };
  assert.equal(sc(await s.call("push_project", { path: s.root, message: "m" })).code, "rate_limited");
  assert.equal(JSON.parse(await read(s.root, ".heypcb/workspace.json")).pendingSync?.key, key, "still pending: the first send may have landed");
  // The store's own 503 says written false about itself, not about the first send.
  s.fake.opts.put409 = { code: "idempotency_unavailable", status: 503 };
  assert.equal(sc(await s.call("push_project", { path: s.root, message: "m" })).code, "idempotency_unavailable");
  assert.equal(JSON.parse(await read(s.root, ".heypcb/workspace.json")).pendingSync?.key, key, "still pending after a 503 written false");
  const done = await s.call("push_project", { path: s.root, message: "m" });
  assert.equal(done.isError, undefined, JSON.stringify(sc(done)));
  const sent = s.fake.requests.filter((q) => q.method === "PUT").map((q) => q.headers["idempotency-key"]);
  assert.equal(sent[sent.length - 1], key);
});

test("a retry is read back only at the revision its publish was asked at: an edit on HeyPCB since, brought by any pull, publishes", async () => {
  for (const via of ["the owed pull", "open_kicad_project"] as const) {
    const s = await bound(via === "the owed pull" ? { manifestReadsAfterPut: 1 } : {});
    await fsp.appendFile(path.join(s.root, "blinky.kicad_pcb"), "\n");
    assert.equal(sc(await s.call("push_project", { path: s.root, message: "Fix", publish: true, title: "Blinky", license: "MIT" })).published.version.number, 1);
    delete s.fake.opts.manifestReadsAfterPut;
    s.fake.editFile(s.id, "blinky.kicad_pro", "{\"edited\": \"on HeyPCB\"}\n");
    if (via === "open_kicad_project") assert.equal((await s.call("open_kicad_project", { path: s.root })).isError, undefined);
    const again = sc(await s.call("push_project", { path: s.root, message: "Fix", publish: true }));
    assert.equal(again.already_published, undefined, `${via}: ${JSON.stringify(again)}`);
    assert.equal(again.published.version.number, 2, via);
  }
});

test("a refusal after an owed pull names what that pull did here, for push_project and open_kicad_project", async () => {
  for (const tool of ["push_project", "open_kicad_project"] as const) {
    const s = await bound({ manifestReadsAfterPut: 1 });
    await fsp.appendFile(path.join(s.root, "blinky.kicad_pcb"), "\n");
    assert.equal(typeof sc(await s.call("push_project", { path: s.root, message: "m" })).sync_error?.code, "string");
    delete s.fake.opts.manifestReadsAfterPut;
    const files = s.fake.projects.get(s.id)!.files;
    files.set("blinky.kicad_pro", Buffer.from("{\"normalised\": true}\n"));
    files.set("blinky.kicad_sch", Buffer.from("(kicad_sch (changed on HeyPCB))\n"));
    await fsp.appendFile(path.join(s.root, "blinky.kicad_sch"), "\n");
    const r = sc(await s.call(tool, { path: s.root }));
    assert.equal(r.code, "workspace_conflict", `${tool}: ${JSON.stringify(r)}`);
    assert.ok(r.local_files_changed?.includes("blinky.kicad_pro"), `${tool}: ${JSON.stringify(r)}`);
  }
});

test("a sync reply that came and said HeyPCB read the files keeps that answer through a read-back, and publishes", async () => {
  const s = await setup({});
  const root = await copyFixture("blinky2", s.home);
  s.fake.projects.set("prjempty0005", { revision: 0, files: new Map(), stem: "blinky" });
  s.fake.opts.manifestFaults = 1;
  const r = sc(await s.call("push_project", { path: root, project: "prjempty0005", publish: true, title: "Blinky", license: "MIT" }));
  assert.equal(r.adopted, true, JSON.stringify(r));
  assert.equal(r.published.version.number, 1);
});

test("a read through the proxy on a folder owing a pull and holding edits makes that pull first and reports it, with the reload line", async () => {
  const s = await bound({ manifestReadsAfterPut: 1 });
  await fsp.appendFile(path.join(s.root, "blinky.kicad_pcb"), "\n");
  assert.equal(typeof sc(await s.call("push_project", { path: s.root, message: "m" })).sync_error?.code, "string");
  delete s.fake.opts.manifestReadsAfterPut;
  s.fake.projects.get(s.id)!.files.set("blinky.kicad_pro", Buffer.from("{\"normalised\": true}\n"));
  await fsp.appendFile(path.join(s.root, "blinky.kicad_sch"), "\n");
  const res = await s.call("read_board", { project: s.id });
  assert.equal(res.isError, undefined, JSON.stringify(res.structuredContent));
  const local = (res._meta as any)?.heypcb?.local;
  assert.deepEqual(local?.local_files_changed, ["blinky.kicad_pro"], JSON.stringify(res._meta));
  assert.deepEqual(local?.pushed, ["blinky.kicad_sch"]);
  assert.equal(await read(s.root, "blinky.kicad_pro"), "{\"normalised\": true}\n");
  assert.equal(s.fake.projects.get(s.id)!.files.get("blinky.kicad_pro")!.toString("utf8"), "{\"normalised\": true}\n", "HeyPCB keeps its file");
});

test("a retried publish with no notes is read back too, never a second version", async () => {
  const s = await bound();
  await fsp.appendFile(path.join(s.root, "blinky.kicad_pcb"), "\n");
  const first = await s.call("push_project", { path: s.root, publish: true, title: "Blinky", license: "MIT" });
  assert.equal(s.fake.publishes.length, 1, JSON.stringify(sc(first)));
  const again = sc(await s.call("push_project", { path: s.root, publish: true }));
  assert.equal(again.already_published?.version.number, 1, JSON.stringify(again));
  assert.match(again.next[0], /has no notes, like this call/);
  assert.equal(s.fake.publishes.length, 1);
});

test("a publish record that cannot be written never stops the publish or hides the push that landed", async () => {
  const s = await bound();
  await fsp.appendFile(path.join(s.root, "blinky.kicad_pcb"), "\n");
  const real = Workspace.prototype.save;
  let saves = 0;
  Workspace.prototype.save = async function (this: Workspace) {
    if (this.state.publishing && ++saves === 1) throw new Error("disk full");
    return real.call(this);
  };
  try {
    const r = sc(await s.call("push_project", { path: s.root, message: "m", publish: true, title: "Blinky", license: "MIT" }));
    assert.deepEqual(r.pushed, ["blinky.kicad_pcb"], JSON.stringify(r));
    assert.equal(r.published?.version.number, 1);
  } finally {
    Workspace.prototype.save = real;
  }
});

test("a folder whose owed pull keeps failing: a read with nothing to send is untouched, a read still reads HeyPCB, a push is refused as pull_failed", async () => {
  const s = await bound({ manifestReadsAfterPut: 1 });
  await fsp.appendFile(path.join(s.root, "blinky.kicad_pcb"), "\n");
  assert.equal(typeof sc(await s.call("push_project", { path: s.root, message: "m" })).sync_error?.code, "string");
  // The manifest stays unreadable, so the owed pull cannot be made.
  const quiet = await s.call("read_board", { project: s.id });
  assert.equal(quiet.isError, undefined);
  assert.equal((quiet._meta as any)?.heypcb?.local, undefined, "nothing to send: nothing done here");
  await fsp.appendFile(path.join(s.root, "blinky.kicad_sch"), "\n");
  const before = puts(s.fake).length;
  const read = await s.call("read_board", { project: s.id });
  assert.equal(read.isError, undefined, JSON.stringify(read.structuredContent));
  assert.equal((read._meta as any).heypcb.local.sync_error.code, "pull_failed");
  const pushed = sc(await s.call("push_project", { path: s.root, message: "m2" }));
  assert.equal(pushed.code, "pull_failed", JSON.stringify(pushed));
  assert.equal(pushed.written, false);
  assert.equal(puts(s.fake).length, before, "nothing was sent");
});

test("a send that may have landed is read back before a new send replaces its key: the folder's own write is never 'HeyPCB changed'", async () => {
  const s = await bound();
  await fsp.appendFile(path.join(s.root, "blinky.kicad_pcb"), "\n");
  s.fake.opts.dropPutReply = true;
  s.fake.opts.afterPut = () => { s.fake.opts.manifestFaults = 1; delete s.fake.opts.afterPut; };
  assert.equal(sc(await s.call("push_project", { path: s.root, message: "m" })).code, "write_outcome_unknown");
  delete s.fake.opts.dropPutReply;
  await fsp.appendFile(path.join(s.root, "blinky.kicad_sch"), "\n");
  const r = sc(await s.call("push_project", { path: s.root, message: "m2" }));
  assert.deepEqual(r.pushed, ["blinky.kicad_pcb", "blinky.kicad_sch"], JSON.stringify(r));
  const files = s.fake.projects.get(s.id)!.files;
  assert.equal(files.get("blinky.kicad_pcb")!.toString("utf8"), await read(s.root, "blinky.kicad_pcb"));
  assert.equal(files.get("blinky.kicad_sch")!.toString("utf8"), await read(s.root, "blinky.kicad_sch"));
  assert.equal(JSON.parse(await read(s.root, ".heypcb/workspace.json")).pendingSync, undefined);
});

test("a lost send HeyPCB holds differently (rewritten, or another change) is never guessed: nothing is sent, the key stays, the user's choice clears it", async () => {
  for (const choice of ["keep_local", "take_heypcb"] as const) {
    const s = await bound();
    await fsp.appendFile(path.join(s.root, "blinky.kicad_pcb"), "\n");
    s.fake.opts.dropPutReply = true;
    s.fake.opts.afterPut = () => {
      s.fake.opts.manifestFaults = 1;
      s.fake.projects.get(s.id)!.files.set("blinky.kicad_pro", Buffer.from("{\"normalised\": true}\n"));
      delete s.fake.opts.afterPut;
    };
    assert.equal(sc(await s.call("push_project", { path: s.root, message: "m" })).code, "write_outcome_unknown");
    delete s.fake.opts.dropPutReply;
    const key = JSON.parse(await read(s.root, ".heypcb/workspace.json")).pendingSync.key;
    await fsp.appendFile(path.join(s.root, "blinky.kicad_sch"), "\n");
    const before = puts(s.fake).length;
    const r = sc(await s.call("push_project", { path: s.root, message: "m2" }));
    assert.equal(r.code, "write_outcome_unknown", JSON.stringify(r));
    assert.match(r.error, /blinky\.kicad_pro/);
    assert.match(r.fix, /on_conflict/);
    assert.equal(puts(s.fake).length, before, "nothing was sent");
    assert.equal(JSON.parse(await read(s.root, ".heypcb/workspace.json")).pendingSync?.key, key);
    const chosen = await s.call("open_kicad_project", { path: s.root, on_conflict: choice });
    assert.equal(chosen.isError, undefined, `${choice}: ${JSON.stringify(sc(chosen))}`);
    assert.equal(JSON.parse(await read(s.root, ".heypcb/workspace.json")).pendingSync, undefined, choice);
  }
});

test("a folder owing a pull and holding a lost send reads that send back first: its own write is never a conflict", async () => {
  const s = await bound();
  await fsp.appendFile(path.join(s.root, "blinky.kicad_pcb"), "\n");
  s.fake.opts.dropPutReply = true;
  s.fake.opts.afterPut = () => { s.fake.opts.manifestFaults = 1; delete s.fake.opts.afterPut; };
  assert.equal(sc(await s.call("push_project", { path: s.root, message: "m" })).code, "write_outcome_unknown");
  delete s.fake.opts.dropPutReply;
  const ws = JSON.parse(await read(s.root, ".heypcb/workspace.json"));
  ws.pullOwed = true; // a read through the proxy had pushed before, and never pulls
  await fsp.writeFile(path.join(s.root, ".heypcb", "workspace.json"), JSON.stringify(ws));
  await fsp.appendFile(path.join(s.root, "blinky.kicad_pcb"), "\n"); // the same file again
  const r = sc(await s.call("push_project", { path: s.root, message: "m2" }));
  assert.equal(r.code, undefined, JSON.stringify(r));
  assert.deepEqual(r.pushed, ["blinky.kicad_pcb"]);
  assert.deepEqual(r.conflicts, undefined);
  assert.equal(s.fake.projects.get(s.id)!.files.get("blinky.kicad_pcb")!.toString("utf8"), await read(s.root, "blinky.kicad_pcb"));
});

test("a pending send whose kept paths leave the folder is refused as unreadable, never written into the records", async () => {
  const s = await bound();
  const ws = JSON.parse(await read(s.root, ".heypcb/workspace.json"));
  ws.pendingSync = { key: "k".repeat(16), signature: "s", base: "r1", sent: [["../outside.kicad_pcb", "a".repeat(64)]], del: [] };
  await fsp.writeFile(path.join(s.root, ".heypcb", "workspace.json"), JSON.stringify(ws));
  await assert.rejects(Workspace.load(s.root), (err: unknown) => (err as { refusal?: { code?: string } }).refusal?.code === "workspace_unreadable");
});

test("the arguments a push cannot honour are refused before anything is sent", async () => {
  const s = await bound();
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ project: "someone_else" }, "push_other_project"],
    [{ replace: true }, "bad_replace"],
    [{ title: "Blinky" }, "listing_without_publish"],
    [{ message: "x".repeat(2001) }, "message_too_long"],
  ];
  for (const [args, code] of cases) {
    const r = await s.call("push_project", { path: s.root, ...args });
    assert.equal(sc(r).code, code, JSON.stringify(args));
    assert.equal(sc(r).written, false);
  }
  assert.equal(puts(s.fake).length, 0);
  assert.equal(s.fake.checkpoints.length, 0);
});

test("an Altium, Eagle or EasyEDA board, or a ZIP, is refused by name and points at upload_project", async () => {
  const s = await setup();
  for (const [file, format] of [["blinky.brd", "eagle"], ["blinky.epro", "easyeda"]] as const) {
    const r = await s.call("push_project", { path: path.join(FIXTURES, "boards", file) });
    assert.equal(r.isError, true);
    assert.equal(sc(r).code, "push_needs_kicad_folder");
    assert.equal(sc(r).format, format);
    assert.match(sc(r).fix, /upload_project/);
  }
  assert.equal(s.fake.requests.filter((q) => q.path.startsWith("/v1/")).length, 0);
});
