/**
 * A bound workspace end to end, through the local server against the fake
 * host: binding, the sync round trip, the conflict refusal and both ways
 * out of it, the save-during-a-call guard, backups and restore, existing
 * local libraries, and a server without the file API.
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
import { Auth, deviceLogin, logout } from "../src/auth.ts";
import { RefusalError } from "../src/refusal.ts";
import { FileApi, Workspace, Workspaces, pull, ignoreInGit, WORKSPACE_DIR } from "../src/workspace.ts";
import { CLEAN_DRC, CLEAN_ERC, installFakeKicadCli } from "./fake-kicad-cli.ts";
import { startFakeHeypcb, type FakeOptions } from "./fake-heypcb.ts";
import { configFor, copyFixture, TEST_KEY, tmpDir } from "./helpers.ts";

const cleanups: Array<() => Promise<void>> = [];
after(async () => {
  for (const c of cleanups.reverse()) await c().catch(() => {});
});

async function setup(fakeOpts: FakeOptions = {}, serveOpts: { maxSpend?: number } = {}) {
  const fake = await startFakeHeypcb(fakeOpts);
  cleanups.push(fake.close);
  const home = tmpDir();
  const store = new CredentialStore(path.join(home, ".config", "heypcb", "credentials.json"));
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const running = await startServer(serverSide, { config: configFor(fake.mcpUrl, { HEYPCB_API_KEY: TEST_KEY }), store, startupWaitMs: 5000, log: () => {}, home, maxSpend: serveOpts.maxSpend });
  const client = new Client({ name: "test-agent", version: "1.0.0" }, { capabilities: {} });
  await client.connect(clientSide);
  cleanups.push(async () => {
    await client.close();
    await running.close();
  });
  const call = async (name: string, args: Record<string, unknown> = {}, meta?: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: args, ...(meta ? { _meta: meta } : {}) })) as CallToolResult;
  const config = configFor(fake.mcpUrl, { HEYPCB_API_KEY: TEST_KEY });
  return { fake, home, client, call, running, api: new FileApi({ config, auth: new Auth(config, store) }) };
}

const sc = (r: CallToolResult) => r.structuredContent as Record<string, any>;
const read = (root: string, rel: string) => fsp.readFile(path.join(root, ...rel.split("/")), "utf8");
const puts = (fake: { requests: Array<{ method: string; path: string; body: Buffer; sync?: { baseRevision: string; files: Array<{ path: string }>; delete: string[] } }> }) =>
  fake.requests.filter((r) => r.method === "PUT" && r.path.endsWith("/files")).map((r) => r.sync!);

async function bound(fakeOpts: FakeOptions = {}, serveOpts: { maxSpend?: number } = {}) {
  const s = await setup(fakeOpts, serveOpts);
  const root = await copyFixture("blinky2", s.home);
  await fsp.mkdir(path.join(s.home, "projects", ".git")); // the projects folder is a git work tree
  const opened = await s.call("open_kicad_project", { path: root });
  assert.equal(opened.isError, undefined, JSON.stringify(opened.structuredContent));
  return { ...s, root, id: sc(opened).project.id as string, opened };
}

test("the README lists exactly the API requests the client makes for sign-in, sync and export", async () => {
  const { fake, home, root, id, call } = await bound({
    acceptTokens: new Set([TEST_KEY]),
    tokenAnswers: [{ status: 200, body: { access_token: "access", refresh_token: "refresh", expires_in: 3600 } }],
  });
  const config = configFor(fake.mcpUrl);
  const store = new CredentialStore(path.join(home, "device.json"));
  await deviceLogin(config, store, { print: () => {}, openBrowser: () => false, sleep: async () => {} });
  assert.equal((await logout(config, store)).revoked, true);

  await fsp.appendFile(path.join(root, "blinky.kicad_pcb"), "\n");
  assert.equal((await call("add_parts", { project: id, parts: ["C2040"] })).isError, undefined);
  assert.equal((await call("save_export", { project: id, kind: "kicad", dir: home })).isError, undefined);

  const readme = await fsp.readFile("README.md", "utf8");
  const documented = [...readme.matchAll(/^\| `([A-Z]+ \/[^`]+)` \|/gm)].map((m) => m[1]);
  const observed = fake.requests.map((r) => {
    const route = r.path.replace(`/projects/${id}/`, "/projects/{id}/")
      .replace("/files/blinky.kicad_pcb", "/files/{path}")
      .replace("/exports/kicad", "/exports/{kind}");
    return `${r.method} ${route}`;
  });
  assert.deepEqual([...new Set(observed)].sort(), documented.sort());
});

test("open_kicad_project uploads once, writes the binding and .gitignore, and reuses it on the next call", async () => {
  const { fake, root, id, opened, call } = await bound();
  assert.equal(sc(opened).binding, "new");
  assert.ok(sc(opened).uploaded.files.includes("sub/power.kicad_sch"));
  const state = JSON.parse(await read(root, `${WORKSPACE_DIR}/workspace.json`));
  assert.equal(state.projectId, id);
  assert.equal(state.stem, "blinky");
  assert.equal(state.revision, fake.revisionOf(id));
  assert.ok(state.files["blinky.kicad_pcb"].local);
  assert.match(await read(root, ".gitignore"), /^\.heypcb\/$/m);

  const again = await call("open_kicad_project", { path: path.join(root, "blinky.kicad_pro") });
  assert.equal(sc(again).binding, "existing");
  assert.equal(sc(again).project.id, id);
  assert.equal(fake.requests.filter((r) => r.path === "/v1/projects/import").length, 1, "no second project");
  assert.deepEqual(puts(fake), [], "nothing changed, nothing sent");
});

test("workspace loading distinguishes missing files from filesystem read failures", async (t) => {
  const root = tmpDir();
  assert.equal(await Workspace.load(root), null);
  await fsp.mkdir(path.join(root, WORKSPACE_DIR));
  assert.equal(await Workspace.load(root), null);
  await fsp.writeFile(Workspace.file(root), "existing workspace bytes");
  let code = "EACCES";
  t.mock.method(fsp, "readFile", async () => {
    throw Object.assign(new Error("simulated filesystem read failure"), { code });
  });
  for (code of ["EACCES", "EPERM", "EIO", "EISDIR"]) {
    await assert.rejects(Workspace.load(root), (err: unknown) => {
      assert.ok(err instanceof RefusalError);
      assert.equal(err.refusal.code, "workspace_unreadable");
      assert.ok(err.refusal.error.includes(code));
      assert.match(err.refusal.fix, /permissions|filesystem/i);
      assert.doesNotMatch(err.refusal.fix, /rebind|upload/i);
      return true;
    });
  }
});

test("unreadable workspaces refuse reopening without another import or a changed binding", async (t) => {
  const { fake, root, id, call } = await bound();
  const file = Workspace.file(root);
  const original = await fsp.readFile(file, "utf8");
  const board = await read(root, "blinky.kicad_pcb");
  const requests = fake.requests.length;
  const readFile = fsp.readFile;
  let code = "EACCES";
  const mocked = t.mock.method(fsp, "readFile", async (...args: Parameters<typeof fsp.readFile>) => {
    if (args[0] === file) throw Object.assign(new Error("workspace read failed"), { code });
    return readFile(...args);
  });
  for (code of ["EACCES", "EIO"]) {
    const result = await call("open_kicad_project", { path: root });
    assert.equal(result.isError, true);
    assert.equal(sc(result).code, "workspace_unreadable");
    assert.ok(sc(result).error.includes(code));
    assert.equal(fake.requests.length, requests, "no requests after the binding read fails");
    assert.equal(await readFile(file, "utf8"), original, "the original binding is unchanged");
    assert.equal(await read(root, "blinky.kicad_pcb"), board);
  }
  mocked.mock.restore();
  const reopened = await call("open_kicad_project", { path: root });
  assert.equal(reopened.isError, undefined, JSON.stringify(reopened.structuredContent));
  assert.equal(sc(reopened).binding, "existing");
  assert.equal(sc(reopened).project.id, id);
  assert.equal(fake.requests.filter((r) => r.path === "/v1/projects/import").length, 1);
});

test("explicit rebinding still creates a new project when the old workspace cannot be read", async (t) => {
  const { fake, root, id, call } = await bound();
  const file = Workspace.file(root);
  const readFile = fsp.readFile;
  let attemptedReads = 0;
  const mocked = t.mock.method(fsp, "readFile", async (...args: Parameters<typeof fsp.readFile>) => {
    // The old binding cannot be read; the new one, once written, can.
    if (args[0] === file && JSON.parse(String(await readFile(file, "utf8"))).projectId === id) {
      attemptedReads++;
      throw Object.assign(new Error("workspace read failed"), { code: "EACCES" });
    }
    return readFile(...args);
  });
  const result = await call("open_kicad_project", { path: root, rebind: true });
  assert.equal(result.isError, undefined, JSON.stringify(result.structuredContent));
  assert.equal(sc(result).binding, "new");
  assert.notEqual(sc(result).project.id, id);
  assert.equal(attemptedReads, 0, "explicit rebinding does not load the old workspace");
  assert.equal(fake.requests.filter((r) => r.path === "/v1/projects/import").length, 2);
  mocked.mock.restore();
  assert.equal(JSON.parse(await fsp.readFile(file, "utf8")).projectId, sc(result).project.id);
});

test("concurrent workspace registries preserve both bindings with a private atomic index", async () => {
  const home = tmpDir();
  const index = path.join(home, ".config", "heypcb", "workspaces.json");
  const apiBase = "https://api.heypcb.ai";
  const state = (projectId: string): ConstructorParameters<typeof Workspace>[1] => ({
    version: 1,
    projectId,
    apiBase,
    stem: "board",
    revision: null,
    files: {},
    conflicts: [],
    boundAt: new Date().toISOString(),
  });
  const rootA = path.join(home, "a");
  const rootB = path.join(home, "b");
  await Promise.all([
    new Workspaces(index, apiBase).adopt(new Workspace(rootA, state("prj_a"))),
    new Workspaces(index, apiBase).adopt(new Workspace(rootB, state("prj_b"))),
  ]);

  assert.deepEqual(JSON.parse(await fsp.readFile(index, "utf8")), {
    [`${apiBase} prj_a`]: rootA,
    [`${apiBase} prj_b`]: rootB,
  });
  if (process.platform !== "win32") {
    assert.equal((await fsp.stat(index)).mode & 0o777, 0o600);
  }
  assert.deepEqual(
    (await fsp.readdir(path.dirname(index))).filter(
      (name) => name !== "workspaces.json"
    ),
    [],
    "no lock or temporary file remains"
  );
});

test("a stale workspace-index lock is recovered", async () => {
  const home = tmpDir();
  const index = path.join(home, "config", "workspaces.json");
  const lock = index + ".lock";
  await fsp.mkdir(path.dirname(index), { recursive: true });
  await fsp.writeFile(lock, "ended process\n");
  const old = new Date(Date.now() - 60_000);
  await fsp.utimes(lock, old, old);
  const apiBase = "https://api.heypcb.ai";
  const ws = new Workspace(path.join(home, "board"), {
    version: 1,
    projectId: "prj_after_stale_lock",
    apiBase,
    stem: "board",
    revision: null,
    files: {},
    conflicts: [],
    boundAt: new Date().toISOString(),
  });

  await new Workspaces(index, apiBase).adopt(ws);

  assert.equal(
    JSON.parse(await fsp.readFile(index, "utf8"))[
      `${apiBase} prj_after_stale_lock`
    ],
    ws.root
  );
  await assert.rejects(fsp.stat(lock), (err: NodeJS.ErrnoException) => err.code === "ENOENT");
});

test("a failed atomic workspace-index replacement keeps the previous index", async (t) => {
  const home = tmpDir();
  const index = path.join(home, "config", "workspaces.json");
  const apiBase = "https://api.heypcb.ai";
  const first = new Workspace(path.join(home, "first"), {
    version: 1,
    projectId: "prj_first",
    apiBase,
    stem: "board",
    revision: null,
    files: {},
    conflicts: [],
    boundAt: new Date().toISOString(),
  });
  const registry = new Workspaces(index, apiBase);
  await registry.adopt(first);
  const before = await fsp.readFile(index);
  const rename = fsp.rename;
  t.mock.method(fsp, "rename", async (...args: Parameters<typeof fsp.rename>) => {
    const to = args[1];
    if (to === index) {
      throw Object.assign(new Error("simulated replacement failure"), {
        code: "EIO",
      });
    }
    return rename(...args);
  });
  const second = new Workspace(path.join(home, "second"), {
    version: 1,
    projectId: "prj_second",
    apiBase,
    stem: "board",
    revision: null,
    files: {},
    conflicts: [],
    boundAt: new Date().toISOString(),
  });

  await assert.rejects(registry.adopt(second), /simulated replacement failure/);

  assert.deepEqual(await fsp.readFile(index), before);
  assert.deepEqual(
    (await fsp.readdir(path.dirname(index))).filter(
      (name) => name !== "workspaces.json"
    ),
    [],
    "the lock and failed temporary file are removed"
  );
});

test("rebinding evicts the old project mapping before it can sync the folder again", async () => {
  const { fake, home, root, id: oldId, call } = await bound();
  const rebound = await call("open_kicad_project", { path: root, rebind: true });
  assert.equal(rebound.isError, undefined, JSON.stringify(rebound.structuredContent));
  const newId = sc(rebound).project.id as string;
  assert.notEqual(newId, oldId);
  assert.equal(JSON.parse(await read(root, `${WORKSPACE_DIR}/workspace.json`)).projectId, newId);

  const index = JSON.parse(await fsp.readFile(path.join(home, ".config", "heypcb", "workspaces.json"), "utf8")) as Record<string, string>;
  const entriesForRoot = Object.entries(index).filter(([, indexedRoot]) => indexedRoot === root);
  assert.equal(entriesForRoot.length, 1);
  assert.ok(entriesForRoot[0][0].endsWith(` ${newId}`));

  const localEdit = "(kicad_pcb (version 20240108) (after rebind local edit))\n";
  await fsp.writeFile(path.join(root, "blinky.kicad_pcb"), localEdit);
  const putsBefore = puts(fake).length;
  const callsBefore = fake.rpc.filter((r) => r.method === "tools/call").length;

  const oldCall = await call("read_board", { project: oldId });
  assert.equal(oldCall.isError, undefined, JSON.stringify(oldCall.structuredContent));
  assert.equal(fake.rpc.filter((r) => r.method === "tools/call").length, callsBefore + 1, "the old project call still reaches HeyPCB");
  assert.equal(puts(fake).length, putsBefore, "the old project no longer syncs this folder");
  assert.notEqual(fake.projects.get(oldId)!.files.get("blinky.kicad_pcb")!.toString(), localEdit);
  assert.equal(JSON.parse(await read(root, `${WORKSPACE_DIR}/workspace.json`)).projectId, newId, "the old call cannot restore its stale binding");

  const newCall = await call("read_board", { project: newId });
  assert.equal(newCall.isError, undefined, JSON.stringify(newCall.structuredContent));
  assert.equal(puts(fake).length, putsBefore + 1, "the new project still syncs this folder");
  assert.equal(fake.projects.get(newId)!.files.get("blinky.kicad_pcb")!.toString(), localEdit);
});

test("a cached project mapping is ignored when the folder's binding changed elsewhere", async () => {
  const { fake, root, id, call } = await bound();
  const file = Workspace.file(root);
  const state = JSON.parse(await fsp.readFile(file, "utf8"));
  state.projectId = "prj_rebound_elsewhere";
  await fsp.writeFile(file, JSON.stringify(state, null, 2) + "\n");
  const localEdit = "(kicad_pcb (version 20240108) (changed after external rebind))\n";
  await fsp.writeFile(path.join(root, "blinky.kicad_pcb"), localEdit);
  const putsBefore = puts(fake).length;
  const callsBefore = fake.rpc.filter((r) => r.method === "tools/call").length;

  const result = await call("read_board", { project: id });
  assert.equal(result.isError, undefined, JSON.stringify(result.structuredContent));
  assert.equal(fake.rpc.filter((r) => r.method === "tools/call").length, callsBefore + 1, "the remote call still runs");
  assert.equal(puts(fake).length, putsBefore, "the stale cached mapping does not sync");
  assert.notEqual(fake.projects.get(id)!.files.get("blinky.kicad_pcb")!.toString(), localEdit);
  assert.equal(JSON.parse(await fsp.readFile(file, "utf8")).projectId, "prj_rebound_elsewhere");
});

test("sync round trip: an edit here goes up before the call, HeyPCB's change comes back after it, with a backup", async () => {
  const { fake, root, id, call } = await bound();
  const before = await read(root, "blinky.kicad_pcb");
  const edited = before.replace(/\)\s*$/, "  (gr_text \"local edit\" (at 105 95) (layer \"F.SilkS\"))\n)\n");
  await fsp.writeFile(path.join(root, "blinky.kicad_pcb"), edited);

  const res = await call("edit_board", { project: id, text: "(server edit)" });
  assert.equal(res.isError, undefined, JSON.stringify(res.structuredContent));
  const sent = puts(fake);
  assert.equal(sent.length, 1);
  assert.ok(sent[0].files.some((f) => f.path === "blinky.kicad_pcb"));
  assert.ok(sent[0].files.some((f) => f.path === "sub/power.kicad_sch"), "replace sync carries the complete snapshot");

  const now = await read(root, "blinky.kicad_pcb");
  assert.match(now, /local edit/, "the local edit is part of what came back");
  assert.match(now, /\(server edit\)/);
  const local = (res._meta as any).heypcb.local;
  assert.deepEqual(local.local_files_changed, ["blinky.kicad_pcb"]);
  assert.ok(local.backup, "a backup was made");
  const backups = await fsp.readdir(path.join(root, WORKSPACE_DIR, "backup"));
  assert.equal(await read(root, `${WORKSPACE_DIR}/backup/${backups[0]}/blinky.kicad_pcb`), edited, "the backup is the file as it was");
  const text = (res.content as Array<{ text: string }>).map((c) => c.text).join("\n");
  assert.match(text, /HeyPCB updated blinky\.kicad_pcb/);

  // A read-only call does not pull, and with nothing changed sends nothing.
  const r2 = await call("read_board", { project: id });
  assert.equal(r2.isError, undefined);
  assert.equal(puts(fake).length, 1);
});

test("without a revision in the result, the file list says what changed", async () => {
  const { root, id, call } = await bound({ omitRevision: true });
  const res = await call("edit_board", { project: id, text: "(no rev)" });
  assert.equal(res.isError, undefined);
  assert.match(await read(root, "blinky.kicad_pcb"), /\(no rev\)/);
});

test("an edit on HeyPCB and one here: workspace_conflict, nothing overwritten; take_heypcb resolves it with a backup", async () => {
  const { fake, root, id, call } = await bound();
  fake.editFile(id, "blinky.kicad_pcb", "(kicad_pcb (version 20240108) (web edit))\n");
  await fsp.writeFile(path.join(root, "blinky.kicad_pcb"), "(kicad_pcb (version 20240108) (local edit))\n");

  const res = await call("edit_board", { project: id });
  assert.equal(res.isError, true);
  assert.equal(sc(res).code, "workspace_conflict");
  assert.match(sc(res).fix, /on_conflict/);
  assert.match(await read(root, "blinky.kicad_pcb"), /local edit/);
  assert.match(fake.projects.get(id)!.files.get("blinky.kicad_pcb")!.toString(), /web edit/);

  const took = await call("open_kicad_project", { path: root, on_conflict: "take_heypcb" });
  assert.equal(took.isError, undefined, JSON.stringify(took.structuredContent));
  assert.match(await read(root, "blinky.kicad_pcb"), /web edit/);
  const backup = sc(took).backup as string;
  assert.match(await fsp.readFile(path.join(backup, "blinky.kicad_pcb"), "utf8"), /local edit/);
  // Synced again: the next call goes through.
  assert.equal((await call("edit_board", { project: id })).isError, undefined);
});

test("keep_local sends the files here over HeyPCB's, and still brings down HeyPCB's other changes", async () => {
  const { fake, root, id, call } = await bound();
  fake.editFile(id, "blinky.kicad_pcb", "(kicad_pcb (web))\n");
  fake.editFile(id, "blinky.kicad_dru", "(version 1)\n(rule web)\n");
  await fsp.writeFile(path.join(root, "blinky.kicad_pcb"), "(kicad_pcb (mine))\n");
  assert.equal(sc(await call("edit_board", { project: id })).code, "workspace_conflict");

  const kept = await call("open_kicad_project", { path: root, on_conflict: "keep_local" });
  assert.equal(kept.isError, undefined, JSON.stringify(kept.structuredContent));
  assert.equal(fake.projects.get(id)!.files.get("blinky.kicad_pcb")!.toString(), "(kicad_pcb (mine))\n");
  assert.match(await read(root, "blinky.kicad_dru"), /rule web/, "a file only HeyPCB changed still comes down");
});

test("a save in KiCad while the call runs is never overwritten: .heypcb-new beside it, and syncing waits for a choice", async () => {
  let root = "";
  const { fake, id, call, ...s } = await bound({
    duringCall: async (tool) => {
      if (tool === "edit_board") await fsp.writeFile(path.join(root, "blinky.kicad_pcb"), "(kicad_pcb (saved in kicad))\n");
    },
  });
  root = s.root;
  const res = await call("edit_board", { project: id, text: "(server)" });
  assert.equal(res.isError, true);
  assert.equal(sc(res).code, "kicad_saved_during_call");
  assert.equal(await read(root, "blinky.kicad_pcb"), "(kicad_pcb (saved in kicad))\n", "the user's save is untouched");
  assert.match(await read(root, "blinky.kicad_pcb.heypcb-new"), /\(server\)/);
  assert.ok(sc(res).result, "the call's own result is still there");

  const next = await call("read_board", { project: id });
  assert.equal(sc(next).code, "workspace_conflict", "no sync until it is resolved");

  const kept = await call("open_kicad_project", { path: root, on_conflict: "keep_local" });
  assert.equal(kept.isError, undefined, JSON.stringify(kept.structuredContent));
  await assert.rejects(fsp.stat(path.join(root, "blinky.kicad_pcb.heypcb-new")));
  assert.equal(fake.projects.get(id)!.files.get("blinky.kicad_pcb")!.toString(), "(kicad_pcb (saved in kicad))\n");
});

test("a file open in KiCad (its lock file is there) is updated and named for a reload", async () => {
  const { root, id, call } = await bound();
  await fsp.writeFile(path.join(root, "~blinky.kicad_pcb.lck"), "{}");
  const res = await call("edit_board", { project: id });
  assert.deepEqual((res._meta as any).heypcb.local.open_in_kicad, ["blinky.kicad_pcb"]);
  assert.match((res.content as Array<{ text: string }>).at(-1)!.text, /open in KiCad: tell the user to reload/);
});

async function filesUnder(dir: string, prefix = ""): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) Object.assign(out, await filesUnder(path.join(dir, e.name), rel));
    else out[rel] = await fsp.readFile(path.join(dir, e.name), "utf8");
  }
  return out;
}

test("unbind_kicad_project stops syncing the folder and leaves its files, backups and the HeyPCB project alone", async () => {
  const { fake, home, root, id, call } = await bound();
  const other = path.join(home, "projects", "other");
  await fsp.cp(root, other, { recursive: true, filter: (src) => !src.includes(WORKSPACE_DIR) });
  const otherOpened = await call("open_kicad_project", { path: other });
  assert.equal(otherOpened.isError, undefined, JSON.stringify(otherOpened.structuredContent));
  await fsp.mkdir(path.join(root, WORKSPACE_DIR, "backup", "r1"), { recursive: true });
  await fsp.writeFile(path.join(root, WORKSPACE_DIR, "backup", "r1", "blinky.kicad_pcb"), "(kicad_pcb (backed up))\n");
  await fsp.appendFile(path.join(root, WORKSPACE_DIR, "usage.log"), "earlier call\n");
  const before = await filesUnder(root);

  const res = await call("unbind_kicad_project", { path: root, project: id });

  assert.equal(res.isError, undefined, JSON.stringify(res.structuredContent));
  assert.equal(sc(res).unbound, true);
  assert.equal(sc(res).project, id);
  const after = await filesUnder(root);
  assert.equal(after[`${WORKSPACE_DIR}/workspace.json`], undefined, "the binding is gone");
  delete before[`${WORKSPACE_DIR}/workspace.json`];
  assert.deepEqual(after, before, "the KiCad files, backups and usage log are untouched");
  const index = JSON.parse(await fsp.readFile(path.join(home, ".config", "heypcb", "workspaces.json"), "utf8")) as Record<string, string>;
  assert.deepEqual(Object.values(index), [other], "only the other folder's binding is left");

  // The old id still works, on HeyPCB only: nothing goes up, nothing comes back.
  await fsp.writeFile(path.join(root, "blinky.kicad_pcb"), "(kicad_pcb (version 20240108) (edited after unbind))\n");
  const local = await filesUnder(root);
  const putsBefore = puts(fake).length;
  const read_ = await call("read_board", { project: id });
  assert.equal(read_.isError, undefined, JSON.stringify(read_.structuredContent));
  const edit = await call("edit_board", { project: id, text: "(server edit)" });
  assert.equal(edit.isError, undefined, JSON.stringify(edit.structuredContent));
  assert.equal(puts(fake).length, putsBefore);
  assert.deepEqual(await filesUnder(root), local, "no file in the folder changed, not even usage.log");
  assert.match(fake.projects.get(id)!.files.get("blinky.kicad_pcb")!.toString(), /\(server edit\)/, "the call ran on HeyPCB");

  const again = await call("unbind_kicad_project", { path: root, project: id });
  assert.equal(again.isError, undefined, JSON.stringify(again.structuredContent));
  assert.equal(sc(again).unbound, false);

  const reopened = await call("open_kicad_project", { path: root });
  assert.equal(reopened.isError, undefined, JSON.stringify(reopened.structuredContent));
  assert.equal(sc(reopened).binding, "new");
  assert.notEqual(sc(reopened).project.id, id);
});

test("unbind_kicad_project refuses a project id or server the folder is not bound to, changing nothing", async () => {
  const { home, root, id, call } = await bound();
  const file = Workspace.file(root);
  const binding = await fsp.readFile(file, "utf8");
  const indexBefore = JSON.parse(await fsp.readFile(path.join(home, ".config", "heypcb", "workspaces.json"), "utf8"));

  const wrong = await call("unbind_kicad_project", { path: root, project: "prj_someone_else" });
  assert.equal(wrong.isError, true);
  assert.equal(sc(wrong).code, "project_mismatch");
  assert.equal(sc(wrong).bound, id);
  const bad = await call("unbind_kicad_project", { path: root, project: "not a project id!" });
  assert.equal(sc(bad).code, "bad_project");
  const state = JSON.parse(binding);
  state.apiBase = "https://staging.example";
  await fsp.writeFile(file, JSON.stringify(state, null, 2) + "\n");
  const elsewhere = await call("unbind_kicad_project", { path: root, project: id });
  assert.equal(sc(elsewhere).code, "bound_elsewhere");
  assert.equal(await fsp.readFile(file, "utf8"), JSON.stringify(state, null, 2) + "\n");
  assert.deepEqual(JSON.parse(await fsp.readFile(path.join(home, ".config", "heypcb", "workspaces.json"), "utf8")), indexBefore, "the index is unchanged");
});

test("unbinding a copy of a bound folder leaves the original bound and syncing", async () => {
  const { fake, home, root, id, call } = await bound();
  const copy = path.join(home, "projects", "copy");
  await fsp.cp(root, copy, { recursive: true });
  const original = await fsp.readFile(Workspace.file(root), "utf8");

  const res = await call("unbind_kicad_project", { path: copy, project: id });

  assert.equal(sc(res).unbound, true);
  await assert.rejects(fsp.stat(Workspace.file(copy)), (err: NodeJS.ErrnoException) => err.code === "ENOENT");
  assert.equal(await fsp.readFile(Workspace.file(root), "utf8"), original);
  const index = JSON.parse(await fsp.readFile(path.join(home, ".config", "heypcb", "workspaces.json"), "utf8")) as Record<string, string>;
  assert.deepEqual(Object.values(index), [root]);
  await fsp.writeFile(path.join(root, "blinky.kicad_pcb"), "(kicad_pcb (version 20240108) (edited in the original))\n");
  const putsBefore = puts(fake).length;
  assert.equal((await call("read_board", { project: id })).isError, undefined);
  assert.equal(puts(fake).length, putsBefore + 1, "the original still syncs");
});

test("an unbind through a link to the folder waits for a call syncing it, and that call does not bring the binding back", async () => {
  let during: (() => Promise<void>) | null = null;
  const { home, root, id, call } = await bound({
    duringCall: async () => {
      const d = during;
      during = null;
      await d?.();
    },
  });
  const link = path.join(home, "link-to-board");
  await fsp.symlink(root, link);
  let unbind: Promise<CallToolResult> | undefined;
  let settledDuringCall = true;
  during = async () => {
    let settled = false;
    unbind = call("unbind_kicad_project", { path: link, project: id });
    void unbind.then(() => (settled = true));
    await new Promise((r) => setTimeout(r, 200));
    settledDuringCall = settled;
  };

  const edit = await call("edit_board", { project: id, text: "(server edit)" });

  assert.equal(edit.isError, undefined, JSON.stringify(edit.structuredContent));
  assert.equal(settledDuringCall, false, "the unbind waited for the running call");
  assert.match(await read(root, "blinky.kicad_pcb"), /\(server edit\)/, "the running call finished its sync");
  const res = await unbind!;
  assert.equal(sc(res).unbound, true, JSON.stringify(sc(res)));
  await assert.rejects(fsp.stat(Workspace.file(root)), (err: NodeJS.ErrnoException) => err.code === "ENOENT");
});

test("calls on the old project while the folder is rebound neither pull into it nor write the old binding back", async () => {
  let during: (() => Promise<void>) | null = null;
  const { fake, root, id, call } = await bound({
    duringCall: async () => {
      const d = during;
      during = null;
      await d?.();
    },
  });
  const before = await read(root, "blinky.kicad_pcb");
  let queued: Promise<CallToolResult> | undefined;
  let newId = "";
  during = async () => {
    // A second call on the old project, waiting for the folder behind this one.
    queued = call("edit_board", { project: id, text: "(queued edit)" });
    await new Promise((r) => setTimeout(r, 200));
    const rebound = await call("open_kicad_project", { path: root, rebind: true });
    newId = sc(rebound).project.id;
  };

  const running = await call("edit_board", { project: id, text: "(server edit)" });
  const waited = await queued!;

  assert.equal(running.isError, undefined, JSON.stringify(running.structuredContent));
  assert.equal(waited.isError, undefined, JSON.stringify(waited.structuredContent));
  // Both end as plain HeyPCB calls: no sync was tried, so none failed.
  assert.equal((running._meta as any)?.heypcb?.local?.sync_error, undefined, JSON.stringify(running._meta));
  assert.equal((waited._meta as any)?.heypcb?.local, undefined, JSON.stringify(waited._meta));
  assert.ok(newId && newId !== id);
  assert.match(fake.projects.get(id)!.files.get("blinky.kicad_pcb")!.toString(), /\(queued edit\)/, "both calls ran on HeyPCB");
  assert.equal(await read(root, "blinky.kicad_pcb"), before, "neither call's change came into the folder");
  assert.equal(JSON.parse(await read(root, `${WORKSPACE_DIR}/workspace.json`)).projectId, newId);
});

test("a rebind while a call pulls into the folder stops that pull before it writes", async () => {
  let during: (() => Promise<void>) | null = null;
  const { root, id, call } = await bound({
    duringDownload: async () => {
      const d = during;
      during = null;
      await d?.();
    },
  });
  const before = await read(root, "blinky.kicad_pcb");
  let newId = "";
  during = async () => {
    newId = sc(await call("open_kicad_project", { path: root, rebind: true })).project.id;
  };

  const res = await call("edit_board", { project: id, text: "(server edit)" });

  assert.equal(res.isError, undefined, JSON.stringify(res.structuredContent));
  const syncError = (res._meta as any).heypcb.local.sync_error;
  assert.equal(syncError.code, "workspace_unbound");
  assert.equal(syncError.retryable, false, "the edit ran and was billed: never ask for it again");
  assert.doesNotMatch(syncError.fix, /again:/);
  assert.equal(await read(root, "blinky.kicad_pcb"), before, "nothing of the old project came into the folder");
  assert.equal(JSON.parse(await read(root, `${WORKSPACE_DIR}/workspace.json`)).projectId, newId);
});

test("a binding removed by hand while a call runs is not written back, and syncs again once it is put back", async () => {
  let root = "";
  let removed = false;
  const { fake, id, call, ...s } = await bound({
    duringCall: async () => {
      if (removed) return;
      removed = true;
      await fsp.rm(Workspace.file(root));
    },
  });
  root = s.root;
  const binding = await fsp.readFile(Workspace.file(root), "utf8");
  const before = await read(root, "blinky.kicad_pcb");

  const res = await call("edit_board", { project: id, text: "(server edit)" });

  assert.equal(res.isError, undefined, JSON.stringify(res.structuredContent));
  assert.equal((res._meta as any).heypcb.local.sync_error.code, "workspace_unbound");
  assert.equal(await read(root, "blinky.kicad_pcb"), before);
  await assert.rejects(fsp.stat(Workspace.file(root)), (err: NodeJS.ErrnoException) => err.code === "ENOENT");

  // Put back (an undo in Finder): the next call finds it and syncs, bringing HeyPCB's edit down.
  await fsp.writeFile(Workspace.file(root), binding);
  const next = await call("edit_board", { project: id, text: "(second edit)" });
  assert.equal(next.isError, undefined, JSON.stringify(next.structuredContent));
  assert.match(await read(root, "blinky.kicad_pcb"), /\(second edit\)/);
  assert.equal(fake.projects.get(id)!.files.get("blinky.kicad_pcb")!.toString(), await read(root, "blinky.kicad_pcb"));
});

test("a binding removed just before a call uploads: the call runs on HeyPCB only", async (t) => {
  const { fake, root, id, call } = await bound();
  const board = path.join(root, "blinky.kicad_pcb");
  await fsp.writeFile(board, "(kicad_pcb (version 20240108) (edited here))\n");
  const readFile = fsp.readFile;
  let armed = true;
  t.mock.method(fsp, "readFile", async (...args: Parameters<typeof fsp.readFile>) => {
    // While the upload collects the board, the binding goes.
    if (armed && args[0] === board) {
      armed = false;
      await fsp.rm(Workspace.file(root));
    }
    return readFile(...args);
  });
  const putsBefore = puts(fake).length;

  const res = await call("edit_board", { project: id, text: "(server edit)" });

  assert.equal(armed, false, "the upload read the board");
  assert.equal(res.isError, undefined, JSON.stringify(res.structuredContent));
  assert.equal(puts(fake).length, putsBefore, "nothing was uploaded");
  assert.match(fake.projects.get(id)!.files.get("blinky.kicad_pcb")!.toString(), /\(server edit\)/, "the call ran on HeyPCB");
  assert.equal(await readFile(board, "utf8"), "(kicad_pcb (version 20240108) (edited here))\n", "and nothing came back");
  await assert.rejects(fsp.stat(Workspace.file(root)), (err: NodeJS.ErrnoException) => err.code === "ENOENT");
});

test("unbind_kicad_project keeps both copies of a file in conflict and names them", async () => {
  const { root, id, call } = await bound();
  const file = Workspace.file(root);
  const state = JSON.parse(await fsp.readFile(file, "utf8"));
  state.conflicts = ["blinky.kicad_pcb"];
  await fsp.writeFile(file, JSON.stringify(state, null, 2) + "\n");
  await fsp.writeFile(path.join(root, "blinky.kicad_pcb.heypcb-new"), "(kicad_pcb (heypcb's copy))\n");
  const mine = await read(root, "blinky.kicad_pcb");

  const res = await call("unbind_kicad_project", { path: root, project: id });

  assert.equal(res.isError, undefined, JSON.stringify(res.structuredContent));
  assert.deepEqual(sc(res).conflicts, [{ path: "blinky.kicad_pcb", heypcb_copy: "blinky.kicad_pcb.heypcb-new" }]);
  assert.equal(await read(root, "blinky.kicad_pcb"), mine);
  assert.equal(await read(root, "blinky.kicad_pcb.heypcb-new"), "(kicad_pcb (heypcb's copy))\n");
});

test("a Workspace dropped by a rebind or an unbind is closed, so a call still holding it does not sync", async () => {
  const home = tmpDir();
  const apiBase = "https://api.heypcb.ai";
  const root = path.join(home, "board");
  await fsp.mkdir(root, { recursive: true });
  const state = (projectId: string): ConstructorParameters<typeof Workspace>[1] => ({ version: 1, projectId, apiBase, stem: "board", revision: null, files: {}, conflicts: [], boundAt: new Date().toISOString() });
  const registry = new Workspaces(path.join(home, "workspaces.json"), apiBase);
  const a = await registry.adopt(new Workspace(root, state("prj_a")));
  await a.save({ create: true });
  const b = await registry.adopt(new Workspace(root, state("prj_b")));
  await b.save({ create: true });
  assert.equal(a.closed, true, "the rebind closed the old project's Workspace");
  assert.equal(b.closed, false);
  assert.equal(await registry.forProject("prj_a"), null);
  await registry.unbind(b);
  assert.equal(b.closed, true);
  assert.equal(await registry.forProject("prj_b"), null);
  await assert.rejects(fsp.stat(Workspace.file(root)), (err: NodeJS.ErrnoException) => err.code === "ENOENT");
});

test("a sync never writes back a binding that was removed or replaced meanwhile", async () => {
  const root = tmpDir();
  const state = (projectId: string): ConstructorParameters<typeof Workspace>[1] => ({ version: 1, projectId, apiBase: "https://api.heypcb.ai", stem: "board", revision: null, files: {}, conflicts: [], boundAt: new Date().toISOString() });
  const ws = new Workspace(root, state("prj_a"));
  await ws.save({ create: true });
  await ws.save();
  await fsp.rm(Workspace.file(root));
  await assert.rejects(ws.save(), (err: RefusalError) => err.refusal.code === "workspace_unbound");
  await assert.rejects(fsp.stat(Workspace.file(root)), (err: NodeJS.ErrnoException) => err.code === "ENOENT");
  const other = new Workspace(root, state("prj_b"));
  await other.save({ create: true });
  const stale = new Workspace(root, state("prj_a"));
  await assert.rejects(stale.save(), (err: RefusalError) => err.refusal.code === "workspace_unbound");
  assert.equal(JSON.parse(await fsp.readFile(Workspace.file(root), "utf8")).projectId, "prj_b");
});

test("restore_local lists the backups and puts one back, backing up what it replaces", async () => {
  const { root, id, call } = await bound();
  const original = await read(root, "blinky.kicad_pcb");
  await call("edit_board", { project: id, text: "(change 1)" });
  const list = await call("restore_local", { path: root });
  const backups = sc(list).backups as Array<{ revision: string }>;
  assert.equal(backups.length, 1);

  const res = await call("restore_local", { path: root, revision: backups[0].revision });
  assert.equal(res.isError, undefined, JSON.stringify(res.structuredContent));
  assert.equal(await read(root, "blinky.kicad_pcb"), original);
  assert.match(sc(res).savedCurrentAs, /^before-restore-/);
  assert.match(await read(root, `${WORKSPACE_DIR}/backup/${sc(res).savedCurrentAs}/blinky.kicad_pcb`), /\(change 1\)/);

  const missing = await call("restore_local", { path: root, revision: "nope" });
  assert.equal(sc(missing).code, "no_backup");
});

test("a cached install_parts call stays local and add_parts syncs only project files", async () => {
  const { root, id, call, client, fake } = await bound();
  assert.ok(!(await client.listTools()).tools.some((t) => t.name === "install_parts"));
  const original = await read(root, "sym-lib-table");
  const before = fake.requests.length;
  const refused = await call("install_parts", { path: root, parts: ["C2040"] });
  assert.equal(sc(refused).code, "parts_assets_unsupported");
  assert.equal(sc(refused).written, false);
  assert.equal(fake.requests.length, before, "the local path must never reach HeyPCB");
  const res = await call("add_parts", { project: id, parts: ["C2040"] });
  assert.equal(res.isError, undefined);
  assert.equal((res._meta as any).heypcb.local.install_failed, undefined);
  assert.match(await read(root, "blinky.kicad_pcb"), /C2040/);
  assert.equal(await read(root, "sym-lib-table"), original);
  await assert.rejects(fsp.stat(path.join(root, "heypcb.kicad_sym")));
});

test("a binding made in an earlier session still syncs: the index finds the folder by project id", async () => {
  const s = await setup();
  const root = await copyFixture("blinky2", s.home);
  const id = sc(await s.call("open_kicad_project", { path: root })).project.id;
  // A second server process with the same sign-in folder, which never called open_kicad_project.
  const [c, srv] = InMemoryTransport.createLinkedPair();
  const store = new CredentialStore(path.join(s.home, ".config", "heypcb", "credentials.json"));
  const running = await startServer(srv, { config: configFor(s.fake.mcpUrl, { HEYPCB_API_KEY: TEST_KEY }), store, startupWaitMs: 5000, log: () => {}, home: s.home });
  const client = new Client({ name: "t2", version: "1" }, { capabilities: {} });
  await client.connect(c);
  cleanups.push(async () => {
    await client.close();
    await running.close();
  });
  await client.callTool({ name: "edit_board", arguments: { project: id, text: "(from session 2)" } });
  assert.match(await read(root, "blinky.kicad_pcb"), /from session 2/);
});

test("a server without the file API: workspace_unsupported, naming the project it made", async () => {
  const s = await setup({ filesApi: false });
  const root = await copyFixture("blinky2", s.home);
  const res = await s.call("open_kicad_project", { path: root });
  assert.equal(sc(res).code, "workspace_unsupported");
  assert.ok(sc(res).project);
  await assert.rejects(fsp.stat(path.join(root, WORKSPACE_DIR, "workspace.json")), "no binding written");
});

test(".heypcbignore keeps files local", async () => {
  const s = await setup();
  const root = await copyFixture("blinky2", s.home);
  await fsp.writeFile(path.join(root, ".heypcbignore"), "# private\nsub/\n");
  const res = await s.call("open_kicad_project", { path: root });
  assert.ok(!sc(res).uploaded.files.includes("sub/power.kicad_sch"));
  assert.ok(sc(res).skipped.some((x: { path: string; reason: string }) => x.path === "sub/power.kicad_sch" && x.reason === "heypcbignore"));
});


test("sync uses the real manifest, file-path and multipart snapshot contract", async () => {
  const { fake, root, id, call } = await bound();
  await fsp.writeFile(path.join(root, "blinky.kicad_pcb"), "(kicad_pcb (local))\n");
  assert.equal((await call("edit_board", { project: id })).isError, undefined);
  assert.ok(fake.requests.some((r) => r.path.endsWith("/files/manifest")));
  const put = fake.requests.find((r) => r.method === "PUT")!;
  assert.match(String(put.headers["content-type"]), /^multipart\/form-data/);
  assert.ok(put.sync!.files.length > 1, "replace carries unchanged sheets and libraries too");
  assert.ok(!fake.requests.some((r) => r.path.endsWith("/files/content")));
  const legacy = await fetch(`${fake.url}/v1/projects/${id}/files`, { method: "PUT", headers: { authorization: `Bearer ${TEST_KEY}`, "content-type": "application/json" }, body: "{}" });
  assert.equal(legacy.status, 400);
  assert.equal((await legacy.json() as {code:string}).code, "sync_body_unreadable");
});

test("a committed sync whose reply drops is read back, never automatically resent", async () => {
  const { fake, root, id, call } = await bound({ dropPutReply: true });
  await fsp.writeFile(path.join(root, "blinky.kicad_pcb"), "(kicad_pcb (local))\n");
  assert.equal((await call("read_board", { project: id })).isError, undefined);
  assert.equal(puts(fake).length, 1);
  assert.equal(fake.projects.get(id)!.files.get("blinky.kicad_pcb")!.toString(), "(kicad_pcb (local))\n");
});

test("an unreadable outcome refuses further work and preserves the logical sync key", async () => {
  const { fake, root, id, call } = await bound({ dropPutReply: true, manifestAfterPutFault: true });
  await fsp.writeFile(path.join(root, "blinky.kicad_pcb"), "(kicad_pcb (local))\n");
  const lost = await call("edit_board", { project: id });
  assert.equal(sc(lost).code, "write_outcome_unknown");
  assert.equal(sc(lost).written, null);
  assert.equal(sc(lost).retryable, false);
  assert.equal(puts(fake).length, 1);
  assert.equal(fake.rpc.filter((r) => r.method === "tools/call").length, 0, "no design call follows an unknown sync");
  fake.opts.dropPutReply = false; fake.opts.manifestAfterPutFault = false;
  assert.equal((await call("read_board", { project: id })).isError, undefined);
  const keys = fake.requests.filter((r) => r.method === "PUT").map((r) => r.headers["idempotency-key"]);
  assert.equal(keys.length, 2); assert.equal(keys[0], keys[1]);
  assert.equal(fake.projects.get(id)!.revision, 2, "explicit recovery reuses the committed sync rather than writing again");
});

test("a KiCad save during download is kept beside the incoming server copy", async () => {
  let root = "";
  const s = await bound({ duringDownload: async (rel) => {
    if (rel === "blinky.kicad_pcb") await fsp.writeFile(path.join(root, rel), "(kicad_pcb (saved during download))\n");
  }});
  root = s.root;
  const result = await s.call("edit_board", { project: s.id, text: "(server)" });
  assert.equal(sc(result).code, "kicad_saved_during_call");
  assert.match(await read(root, "blinky.kicad_pcb"), /saved during download/);
  assert.match(await read(root, "blinky.kicad_pcb.heypcb-new"), /server/);
});

test("pull deletion refuses a parent symlink before any project file changes", async () => {
  const { root, fake, id, api, home } = await bound();
  const outside = path.join(home, "outside"); await fsp.mkdir(outside);
  await fsp.writeFile(path.join(outside, "power.kicad_sch"), "external bytes");
  await fsp.rm(path.join(root, "sub"), {recursive:true}); await fsp.symlink(outside, path.join(root, "sub"), "dir");
  fake.projects.get(id)!.files.delete("sub/power.kicad_sch"); fake.projects.get(id)!.revision++;
  const board = await read(root, "blinky.kicad_pcb");
  const ws = await Workspace.load(root);
  await assert.rejects(pull(ws!, api), (e:any) => e.refusal?.code === "symlink_escape");
  assert.equal(await fsp.readFile(path.join(outside, "power.kicad_sch"), "utf8"), "external bytes");
  assert.equal(await read(root, "blinky.kicad_pcb"), board);
});

test("malicious persisted paths and a linked gitignore are refused without outside writes", async () => {
  const { root, home } = await bound();
  const stateFile = path.join(root, WORKSPACE_DIR, "workspace.json"); const original = await fsp.readFile(stateFile, "utf8");
  for (const field of ["files", "conflicts"]) {
    const state = JSON.parse(original);
    if (field === "files") state.files["../external.kicad_sch"] = {local:"x",remote:"x"};
    else state.conflicts = ["../external.kicad_sch"];
    await fsp.writeFile(stateFile, JSON.stringify(state));
    await assert.rejects(Workspace.load(root), (e:any) => e.refusal?.code === "workspace_unreadable");
  }
  await fsp.writeFile(stateFile, original);
  const outside = path.join(home,"outside-ignore"); await fsp.writeFile(outside,"keep");
  await fsp.rm(path.join(root,".gitignore")); await fsp.symlink(outside,path.join(root,".gitignore"));
  await assert.rejects(ignoreInGit(root), (e:any) => e.refusal?.code === "symlink_escape");
  assert.equal(await fsp.readFile(outside,"utf8"),"keep");
});

test("a schematic-only project syncs without a board file", async () => {
  const s = await setup();
  const root = path.join(s.home, "projects", "sch-only");
  await fsp.mkdir(root, { recursive: true });
  await fsp.writeFile(path.join(root, "only.kicad_pro"), "{}\n");
  await fsp.writeFile(path.join(root, "only.kicad_sch"), "(kicad_sch (version 20231120))\n");
  const opened = await s.call("open_kicad_project", { path: root });
  assert.equal(opened.isError, undefined, JSON.stringify(opened.structuredContent));
  const files = sc(opened).uploaded.files as string[];
  assert.ok(files.includes("only.kicad_sch"));
  assert.ok(!files.includes("only.kicad_pcb"));
  await fsp.writeFile(path.join(root, "only.kicad_sch"), "(kicad_sch (version 20231120) (generator eeschema))\n");
  const again = await s.call("open_kicad_project", { path: root });
  assert.equal(again.isError, undefined, JSON.stringify(again.structuredContent));
  const sent = puts(s.fake);
  assert.equal(sent.length, 1);
  assert.ok(!sent[0].files.some((f) => f.path.endsWith(".kicad_pcb")));
});

test("a corrupt later download writes none of the files already fetched", async () => {
  const { root, id, api, fake } = await bound();
  const project = fake.projects.get(id)!;
  project.files.set("blinky.kicad_pcb", Buffer.from("(kicad_pcb changed-board)\n"));
  project.files.set("blinky.kicad_sch", Buffer.from("(kicad_sch changed-sch)\n"));
  project.revision++;
  const beforePcb = await read(root, "blinky.kicad_pcb");
  const beforeSch = await read(root, "blinky.kicad_sch");
  const ws = await Workspace.load(root);
  const orig = api.download.bind(api);
  let downloads = 0;
  api.download = async (projectId, rel, signal) => {
    const data = await orig(projectId, rel, signal);
    downloads++;
    if (downloads > 1) return Buffer.from("not-the-listed-bytes");
    return data;
  };
  await assert.rejects(pull(ws!, api), (err: unknown) => err instanceof RefusalError && err.refusal.code === "download_corrupt");
  assert.ok(downloads >= 2);
  assert.equal(await read(root, "blinky.kicad_pcb"), beforePcb);
  assert.equal(await read(root, "blinky.kicad_sch"), beforeSch);
});

test("native review reads a bound folder locally and hands off to the normal project sync", { skip: process.platform === "win32" }, async t => {
  const cli = await installFakeKicadCli();
  t.after(() => cli.restore());
  await cli.set({ drc: [CLEAN_DRC], erc: [CLEAN_ERC] });
  const { root, id, call, fake } = await bound();
  const file = path.join(root, "blinky.kicad_pcb");
  await fsp.appendFile(file, "\n");
  const before = fake.requests.length;
  const review = (ref: string) => call("review_kicad_project", { path: root, requiredParts: [{ ref }] });
  const clean = sc(await review("R1"));
  assert.equal(clean.localPassed, true, JSON.stringify(clean));
  assert.equal(clean.hosted.state, "not_run");
  assert.deepEqual(clean.hosted.next.find((c: { tool: string }) => c.tool === "check_stock"), { tool: "check_stock", args: { project: id, quantity: 1 } });
  assert.deepEqual(clean.hosted.next.at(-1), { tool: "check_board", args: { project: id, kind: "fab" } });
  const missing = sc(await review("U1"));
  assert.equal(missing.checks.passed, true);
  assert.equal(missing.localPassed, false);
  assert.equal(missing.requirements.issues[0].reason, "missing_part");
  assert.equal(fake.requests.length, before);
  assert.equal((await call("read_board", { project: id })).isError, undefined);
  assert.equal(puts(fake).length, 1);
  assert.ok(puts(fake)[0].files.every(f => !f.path.includes(".heypcb")));
});
