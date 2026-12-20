/**
 * upload_project with a KiCad project (upload_kicad_project until 2026-11-29): which files go into the zip (the KiCad
 * plugin's own list), the refusals (outside the folder, over 50 MB, several
 * projects), and the import call (multipart, Idempotency-Key, the same key on
 * a retry), and local-only dry-run previews of the same file collection.
 * Boards from other tools: upload-boards.test.ts and upload-board.test.ts;
 * Altium sheets with no board: upload-sheets.test.ts.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Auth } from "../src/auth.ts";
import { CredentialStore } from "../src/credentials.ts";
import { collectProject, locateProject } from "../src/kicad-files.ts";
import { saveExport, uploadProject } from "../src/local-tools.ts";
import { RefusalError } from "../src/refusal.ts";
import { buildZip, ZipLimitError } from "../src/zip.ts";
import { startFakeHeypcb } from "./fake-heypcb.ts";
import { configFor, readZip, TEST_KEY, tmpDir } from "./helpers.ts";

const closers: Array<() => Promise<void>> = [];
after(async () => {
  for (const c of closers) await c();
});

const sch = (sheets: string[] = []) =>
  `(kicad_sch (version 20250114) (generator "eeschema")\n` +
  sheets.map((f, i) => `  (sheet (at 10 10) (size 20 20) (property "Sheetname" "S${i}") (property "Sheetfile" "${f}"))\n`).join("") +
  `)\n`;

async function write(root: string, rel: string, text: string | Buffer) {
  const p = path.join(root, ...rel.split("/"));
  await fsp.mkdir(path.dirname(p), { recursive: true });
  await fsp.writeFile(p, text);
}

/** A project with a hierarchy, local libraries, and everything the upload must leave out. */
async function makeProject(): Promise<string> {
  const root = path.join(tmpDir(), "led-blinker");
  await write(root, "board.kicad_pro", '{"meta": {"filename": "board.kicad_pro"}}');
  await write(root, "board.kicad_pcb", "(kicad_pcb (version 20250114) (generator pcbnew))\n");
  await write(root, "board.kicad_sch", sch(["sub/power.kicad_sch", "missing.kicad_sch"]));
  await write(root, "sub/power.kicad_sch", sch(["../shared.kicad_sch"]));
  await write(root, "shared.kicad_sch", sch(["sub/power.kicad_sch"])); // a loop is walked once
  await write(root, "board.kicad_dru", "(version 1)\n");
  await write(root, "board.kicad_prl", "{}");
  await write(root, "fp-info-cache", "x");
  await write(root, "sym-lib-table", '(sym_lib_table (version 7)\n  (lib (name "my") (type "KiCad") (uri "${KIPRJMOD}/libs/my.kicad_sym") (options "") (descr ""))\n  (lib (name "Device") (type "KiCad") (uri "${KICAD10_SYMBOL_DIR}/Device.kicad_sym") (options "") (descr ""))\n)\n');
  await write(root, "fp-lib-table", '(fp_lib_table (version 7)\n  (lib (name "my") (type "KiCad") (uri "${KIPRJMOD}/libs/my.pretty") (options "") (descr ""))\n)\n');
  await write(root, "libs/my.kicad_sym", "(kicad_symbol_lib (version 20241209))\n");
  await write(root, "libs/my.pretty/R.kicad_mod", "(footprint R)\n");
  await write(root, "libs/my.pretty/C.kicad_mod", "(footprint C)\n");
  await write(root, "libs/my.pretty/readme.txt", "not a footprint");
  await write(root, "libs/my.pretty/R.step", "a 3D model");
  await write(root, "3d/part.step", "a 3D model");
  await write(root, "board-backups/board-2026-10-11.zip", "old");
  await write(root, "_autosave-board.kicad_pcb", "autosave");
  await write(root, "notes.txt", "notes");
  return root;
}

async function zipProject(root: string, wrapper = ""): Promise<string> {
  const files: Array<{ path: string; data: Buffer }> = [];
  const visit = async (dir: string, prefix = "") => {
    for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await visit(full, rel);
      else files.push({ path: wrapper ? `${wrapper}/${rel}` : rel, data: await fsp.readFile(full) });
    }
  };
  await visit(root);
  const archive = path.join(tmpDir(), "shared-project.zip");
  await fsp.writeFile(archive, buildZip(files));
  return archive;
}

const EXPECTED = [
  "board.kicad_pcb",
  "board.kicad_dru",
  "board.kicad_pro",
  "board.kicad_sch",
  "fp-lib-table",
  "libs/my.kicad_sym",
  "libs/my.pretty/C.kicad_mod",
  "libs/my.pretty/R.kicad_mod",
  "shared.kicad_sch",
  "sub/power.kicad_sch",
  "sym-lib-table",
];

test("collects exactly the plugin's file list: board first, the hierarchy, lib tables and project-local libraries", async () => {
  const root = await makeProject();
  const col = await collectProject(root, "board");
  assert.deepEqual(
    col.files.map((f) => f.path),
    EXPECTED
  );
  assert.deepEqual(col.missing, [{ path: "missing.kicad_sch", kind: "schematic" }], "a sheet the schematic names but the folder lacks is reported");
  assert.equal(col.totalBytes, col.files.reduce((n, f) => n + f.bytes, 0));
});

test("the zip holds those files and only those, byte for byte, readable by Python's zipfile too", async () => {
  const root = await makeProject();
  const col = await collectProject(root, "board");
  const zip = buildZip(col.files.map((f) => ({ path: f.path, data: f.data })));
  const entries = readZip(zip);
  assert.deepEqual([...entries.keys()], [...EXPECTED].sort());
  for (const f of col.files) assert.ok(entries.get(f.path)!.equals(await fsp.readFile(path.join(root, ...f.path.split("/")))), f.path);
  assert.ok(buildZip(col.files.map((f) => ({ path: f.path, data: f.data }))).equals(zip), "the same files give the same bytes");
  let python: string | null = null;
  try {
    python = execFileSync("python3", ["-c", "import sys,zipfile,io; z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())); assert z.testzip() is None; print('\\n'.join(z.namelist()))"], { input: zip, encoding: "utf8" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (python !== null) assert.deepEqual(python.trim().split("\n"), [...EXPECTED].sort());
});

test("finds the project from its folder, a parent folder, or one of its files", async () => {
  const root = await makeProject();
  assert.deepEqual(await locateProject(root), { root, stem: "board" });
  assert.deepEqual(await locateProject(path.dirname(root)), { root, stem: "board" });
  assert.deepEqual(await locateProject(path.join(root, "board.kicad_pcb")), { root, stem: "board" });
  const home = path.dirname(path.dirname(root));
  assert.deepEqual(await locateProject("~/" + path.relative(home, root), home), { root, stem: "board" });
});

test("project discovery refusals shorten only paths inside the home folder", async (t) => {
  const base = tmpDir();
  const home = path.join(base, "home");
  t.mock.method(os, "homedir", () => home);
  for (const [input, displayed] of [
    [home, "~"],
    [path.join(home, "boards", "project"), path.join("~", "boards", "project")],
    [home + "-other" + path.sep + "board", home + "-other" + path.sep + "board"],
    [path.join(base, "elsewhere", "board"), path.join(base, "elsewhere", "board")],
    [path.join(home, "..drafts", "board"), path.join("~", "..drafts", "board")],
  ]) {
    await assert.rejects(locateProject(input), (err: unknown) => {
      assert.ok(err instanceof RefusalError);
      assert.equal(err.refusal.code, "not_found");
      assert.equal(err.refusal.error, `${displayed} does not exist on this computer.`);
      return true;
    });
  }
});

test("collection refusals retain outside paths sharing the home-folder prefix", async (t) => {
  const home = path.join(tmpDir(), "home");
  t.mock.method(os, "homedir", () => home);
  const root = home + "-other";
  await fsp.mkdir(root);
  await assert.rejects(collectProject(root, "board"), (err: unknown) => {
    assert.ok(err instanceof RefusalError);
    assert.equal(err.refusal.code, "no_board");
    assert.equal(err.refusal.error, `${path.join(root, "board")} has no .kicad_pcb and no .kicad_sch to upload.`);
    return true;
  });
});

test("two projects in one folder are refused with the candidates", async () => {
  const root = await makeProject();
  await write(root, "other.kicad_pro", "{}");
  await assert.rejects(locateProject(root), (e: unknown) => e instanceof RefusalError && e.refusal.code === "several_projects" && (e.refusal.candidates as string[]).length === 2);
});

test("a link that leads outside the project folder refuses the whole upload", async (t) => {
  if (process.platform === "win32") return t.skip("symlinks need privileges on Windows");
  const root = await makeProject();
  const outside = tmpDir();
  await write(outside, "secret.kicad_mod", "(footprint secret)");
  await fsp.rm(path.join(root, "libs", "my.pretty"), { recursive: true });
  await fsp.symlink(outside, path.join(root, "libs", "my.pretty"));
  await assert.rejects(collectProject(root, "board"), (e: unknown) => e instanceof RefusalError && e.refusal.code === "unsafe_path");
});

test("a sheet path that climbs out of the project folder is refused", async () => {
  const root = await makeProject();
  await write(root, "board.kicad_sch", sch(["../../elsewhere/x.kicad_sch"]));
  await assert.rejects(collectProject(root, "board"), (e: unknown) => e instanceof RefusalError && e.refusal.code === "unsafe_path");
});

test("more than 50 MB is refused, naming the largest files", async () => {
  const root = await makeProject();
  await write(root, "libs/my.kicad_sym", Buffer.alloc(51 * 1024 * 1024, 0x41));
  await assert.rejects(collectProject(root, "board"), (e: unknown) => {
    assert.ok(e instanceof RefusalError);
    assert.equal(e.refusal.code, "project_too_large");
    assert.equal((e.refusal.largest as Array<{ path: string }>)[0].path, "libs/my.kicad_sym");
    return true;
  });
});

function ctxFor(mcpUrl: string, home?: string) {
  const config = configFor(mcpUrl, { HEYPCB_API_KEY: TEST_KEY });
  return { config, auth: new Auth(config, new CredentialStore(path.join(tmpDir(), "c.json"))), home };
}

/** Include ignored files and workspace state, not just the upload's selected files. */
async function snapshot(root: string, prefix = ""): Promise<Record<string, Buffer | null>> {
  const out: Record<string, Buffer | null> = {};
  for (const entry of await fsp.readdir(path.join(root, prefix), { withFileTypes: true })) {
    const rel = path.join(prefix, entry.name);
    if (entry.isDirectory()) {
      out[rel] = null;
      Object.assign(out, await snapshot(root, rel));
    } else out[rel] = await fsp.readFile(path.join(root, rel));
  }
  return out;
}

test("one call fills an empty project and matches every digest, even if the PUT reply is lost", async () => {
  const root = await makeProject();
  const archive = await zipProject(root, "shared");
  const fake = await startFakeHeypcb({ acceptTokens: new Set([TEST_KEY]), dropPutReply: true });
  closers.push(fake.close);
  const ctx = ctxFor(fake.mcpUrl);
  const args = { path: root, project: "empty" };
  fake.projects.set(args.project, { revision: 0, files: new Map(), stem: "board" });
  const preview = await uploadProject(ctx, { ...args, dry_run: true });
  assert.match(String(preview.structuredContent?.next), /upload_project.*dry_run: false/);
  assert.equal(fake.requests.length, 0);
  const waiting = await uploadProject(ctx, { ...args, verify_only: true });
  assert.equal(waiting.structuredContent?.code, "project_mismatch");
  assert.equal(fake.requests.length, 1);
  const sent = await uploadProject(ctx, args);
  assert.equal(sent.structuredContent?.status, "uploaded", JSON.stringify(sent.structuredContent));
  assert.equal(sent.structuredContent?.verified, true);
  assert.equal(sent.structuredContent?.adopted, null);
  assert.equal(sent.structuredContent?.fileCount, EXPECTED.length);
  assert.equal(sent.structuredContent?.webUrl, ctx.config.webBase + "/p/empty");
  const again = await uploadProject(ctx, { ...args, path: archive });
  assert.equal(again.structuredContent?.status, "already_present");
  const checked = await uploadProject(ctx, { ...args, verify_only: true });
  assert.equal(checked.structuredContent?.verified, true);
  fake.editFile("empty", "board.kicad_pcb", "newer online board");
  const old = await uploadProject(ctx, args);
  assert.equal(old.structuredContent?.code, "project_mismatch");
  assert.equal(old.structuredContent?.written, false);
  assert.deepEqual(old.structuredContent?.differences, {
    matched: EXPECTED.length - 1, changed: { count: 1, paths: ["board.kicad_pcb"] },
    missingOnline: { count: 0, paths: [] }, onlyOnline: { count: 0, paths: [] },
  });
  fake.projects.get("empty")!.files.delete("board.kicad_pcb");
  for (let i = 0; i < 15; i++) fake.editFile("empty", "remote" + i + ".kicad_mod", "remote");
  const different = await uploadProject(ctx, { ...args, verify_only: true });
  const report = different.structuredContent?.differences as { onlyOnline: { count: number; paths: string[] }; missingOnline: unknown };
  assert.deepEqual(report.missingOnline, { count: 1, paths: ["board.kicad_pcb"] });
  assert.equal(report.onlyOnline.count, 15);
  assert.equal(report.onlyOnline.paths.length, 10);
  assert.equal(fake.requests.filter((r) => r.method === "PUT").length, 1);
  assert.equal(fake.imports.length, 0);
  await assert.rejects(fsp.stat(path.join(root, ".heypcb")), { code: "ENOENT" });
});

test("a first sync keeps a concurrent edit and distinguishes a failed board read from a failed save", async () => {
  const root = await makeProject();
  const fake = await startFakeHeypcb({ acceptTokens: new Set([TEST_KEY]), firstSyncAdopted: false });
  closers.push(fake.close);
  const ctx = ctxFor(fake.mcpUrl);
  for (const project of ["race", "saved"]) fake.projects.set(project, { revision: 0, files: new Map(), stem: "board" });
  const fetch = ctx.auth.fetch.bind(ctx.auth);
  ctx.auth.fetch = async (url, init) => {
    if (init?.method === "PUT" && String(url).includes("/race/")) fake.editFile("race", "other.kicad_pcb", "remote");
    return fetch(url, init);
  };
  const conflict = await uploadProject(ctx, { path: root, project: "race" });
  assert.equal(conflict.structuredContent?.code, "sync_conflict");
  assert.equal(fake.projects.get("race")!.files.get("other.kicad_pcb")!.toString(), "remote");
  const sent = await uploadProject(ctx, { path: await zipProject(root, "shared"), project: "saved" });
  assert.equal(sent.structuredContent?.verified, true);
  assert.equal(sent.structuredContent?.adopted, false);
  assert.match(String(sent.structuredContent?.note), /Files saved and verified/);
});

test("malformed upload destinations and verification requests never create a project", async () => {
  const fake = await startFakeHeypcb({ acceptTokens: new Set([TEST_KEY]) });
  closers.push(fake.close);
  const root = await makeProject();
  for (const args of [{ project: "" }, { project: ".." }, { project: null }, { project: "id", name: "new" },
    { verify_only: true }, { verify_only: "true" }, { project: "id", verify_only: true, dry_run: true }]) {
    const result = await uploadProject(ctxFor(fake.mcpUrl), { path: root, ...args });
    assert.equal(result.isError, true);
  }
  assert.equal(fake.requests.length, 0);
});

test("dry_run previews the collection without authentication, network requests or file writes", async (t) => {
  const root = await makeProject();
  await write(root, ".heypcbignore", "libs/my.pretty/C.kicad_mod\n");
  await write(root, ".heypcb/workspace.json", '{"keep":"existing workspace"}\n');
  await write(root, ".gitignore", "existing-entry\n");
  const before = await snapshot(root);
  const config = configFor("http://127.0.0.1:9/mcp");
  const store = new CredentialStore(path.join(tmpDir(), "credentials.json"));
  const auth = new Auth(config, store);
  const bearer = t.mock.method(auth, "bearer", async () => { throw new Error("Preview must not authenticate"); });
  const network = t.mock.method(globalThis, "fetch", async () => { throw new Error("Preview must not use the network"); });

  const res = await uploadProject({ config, auth }, { path: root, dry_run: true });
  assert.equal(res.isError, undefined, JSON.stringify(res.structuredContent));
  const out = res.structuredContent as {
    dry_run: boolean; preview: { root: string; files: Array<{ path: string; bytes: number }>; fileCount: number; bytes: number };
    skipped: Array<{ path: string; reason: string }>; missing: Array<{ path: string; kind: string }>; note: string;
  };
  assert.equal(out.dry_run, true);
  assert.equal(out.preview.root, root);
  const expected = EXPECTED.filter((f) => f !== "libs/my.pretty/C.kicad_mod");
  assert.deepEqual(out.preview.files, await Promise.all(expected.map(async (file) => ({ path: file, bytes: (await fsp.stat(path.join(root, file))).size }))));
  assert.equal(out.preview.fileCount, expected.length);
  assert.equal(out.preview.bytes, out.preview.files.reduce((n, f) => n + f.bytes, 0));
  assert.deepEqual(out.skipped, [{ path: "libs/my.pretty/C.kicad_mod", reason: "heypcbignore" }]);
  assert.deepEqual(out.missing, [{ path: "missing.kicad_sch", kind: "schematic" }]);
  assert.match(out.note, /nothing was uploaded and no project was created/);
  for (const key of ["project", "webUrl", "uploaded"]) assert.ok(!(key in out), key);
  assert.equal(bearer.mock.callCount(), 0);
  assert.equal(network.mock.callCount(), 0);
  assert.deepEqual(await snapshot(root), before);
  assert.deepEqual(await fsp.readdir(store.dir), []);
});

test("a wrapped KiCad ZIP previews and uploads the same selected project without extraction", async (t) => {
  const root = await makeProject();
  await write(root, ".heypcbignore", "libs/my.pretty/C.kicad_mod\n");
  const archive = await zipProject(root, "shared");
  const archiveDirBefore = await snapshot(path.dirname(archive));
  const config = configFor("http://127.0.0.1:9/mcp");
  const store = new CredentialStore(path.join(tmpDir(), "credentials.json"));
  const auth = new Auth(config, store);
  const bearer = t.mock.method(auth, "bearer", async () => {
    throw new Error("Preview must not authenticate");
  });
  const network = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Preview must not use the network");
  });

  const preview = await uploadProject({ config, auth }, { path: archive, dry_run: true });

  assert.equal(preview.isError, undefined, JSON.stringify(preview.structuredContent));
  const body = preview.structuredContent as {
    format: string;
    preview: {
      root: string;
      stem: string;
      files: Array<{ path: string; bytes: number }>;
      bytes: number;
      archiveBytes: number;
    };
    skipped: Array<{ path: string; reason: string }>;
    missing: Array<{ path: string; kind: string }>;
    note: string;
  };
  assert.equal(body.format, "kicad");
  assert.equal(body.preview.root, `${archive}!/shared`);
  assert.equal(body.preview.stem, "board");
  assert.equal(body.preview.archiveBytes, (await fsp.stat(archive)).size);
  assert.deepEqual(
    body.preview.files.map((file) => file.path),
    EXPECTED.filter((file) => file !== "libs/my.pretty/C.kicad_mod")
  );
  assert.deepEqual(body.missing, [{ path: "missing.kicad_sch", kind: "schematic" }]);
  assert.ok(body.skipped.some((entry) => entry.path === "libs/my.pretty/C.kicad_mod" && entry.reason === "heypcbignore"));
  assert.ok(body.skipped.some((entry) => entry.path === "3d/part.step" && entry.reason === "3d_model"));
  assert.match(body.note, /nothing was extracted or uploaded/);
  assert.equal(bearer.mock.callCount(), 0);
  assert.equal(network.mock.callCount(), 0);
  assert.deepEqual(await snapshot(path.dirname(archive)), archiveDirBefore);

  bearer.mock.restore();
  network.mock.restore();
  const fake = await startFakeHeypcb({ acceptTokens: new Set([TEST_KEY]) });
  closers.push(fake.close);
  const uploaded = await uploadProject(ctxFor(fake.mcpUrl), { path: archive });
  assert.equal(uploaded.isError, undefined, JSON.stringify(uploaded.structuredContent));
  const result = uploaded.structuredContent as {
    format: string;
    uploaded: { files: string[]; archiveBytes: number; zipBytes: number };
  };
  assert.equal(result.format, "kicad");
  assert.deepEqual(result.uploaded.files, body.preview.files.map((file) => file.path));
  const request = fake.requests.find((entry) => entry.path === "/v1/projects/import")!;
  const form = await new Response(new Uint8Array(request.body), {
    headers: { "content-type": String(request.headers["content-type"]) },
  }).formData();
  const sent = readZip(Buffer.from(await (form.get("file") as Blob).arrayBuffer()));
  assert.deepEqual([...sent.keys()], [...result.uploaded.files].sort());
  assert.ok(!sent.has("3d/part.step"));
  assert.ok(!sent.has("board-backups/board-2026-10-11.zip"));
  assert.ok(!sent.has(".heypcbignore"));
});

test("a KiCad ZIP saved by save_export uploads again without manual extraction", async () => {
  const root = await makeProject();
  const archive = await zipProject(root);
  const exported = await fsp.readFile(archive);
  const fake = await startFakeHeypcb({
    acceptTokens: new Set([TEST_KEY]),
    exportAnswer: {
      status: 200,
      headers: {
        "content-type": "application/zip",
        "content-disposition": 'attachment; filename="downloaded-project.zip"',
      },
      body: exported,
    },
  });
  closers.push(fake.close);
  const home = tmpDir();
  const ctx = ctxFor(fake.mcpUrl, home);

  const saved = await saveExport(ctx, {
    project: "prj_source",
    kind: "kicad",
    dir: "~/downloads",
  });
  assert.equal(saved.isError, undefined, JSON.stringify(saved.structuredContent));
  const savedPath = (saved.structuredContent as { path: string }).path;
  const uploaded = await uploadProject(ctx, { path: savedPath });

  assert.equal(uploaded.isError, undefined, JSON.stringify(uploaded.structuredContent));
  const result = uploaded.structuredContent as {
    project: { id: string };
    format: string;
    uploaded: { files: string[] };
  };
  assert.equal(result.project.id, "prj_123");
  assert.equal(result.format, "kicad");
  assert.deepEqual(result.uploaded.files, EXPECTED);
  assert.equal(
    fake.requests.filter((request) => request.path === "/v1/projects/prj_source/exports/kicad").length,
    1
  );
  assert.equal(
    fake.requests.filter((request) => request.path === "/v1/projects/import").length,
    1
  );
});

test("a ZIP containing only one KiCad board follows the existing board-only project behavior", async () => {
  const archive = path.join(tmpDir(), "board-only.zip");
  await fsp.writeFile(
    archive,
    buildZip([{ path: "standalone.kicad_pcb", data: Buffer.from("(kicad_pcb)\n") }])
  );

  const result = await uploadProject(ctxFor("http://127.0.0.1:9/mcp"), {
    path: archive,
    dry_run: true,
  });

  assert.equal(result.isError, undefined, JSON.stringify(result.structuredContent));
  const body = result.structuredContent as {
    preview: { stem: string; files: Array<{ path: string }> };
  };
  assert.equal(body.preview.stem, "standalone");
  assert.deepEqual(body.preview.files.map((file) => file.path), ["standalone.kicad_pcb"]);
});

test("KiCad ZIP safety refusals happen before authentication or network access", async (t) => {
  const valid = [
    { path: "board.kicad_pro", data: Buffer.from("{}") },
    { path: "board.kicad_pcb", data: Buffer.from("(kicad_pcb)") },
  ];
  const unsafe = [
    {
      name: "traversal",
      zip: buildZip([...valid, { path: "../outside.txt", data: Buffer.from("secret") }]),
      code: "unsafe_archive_path",
    },
    {
      name: "absolute path",
      zip: buildZip([...valid, { path: "/outside.txt", data: Buffer.from("secret") }]),
      code: "unsafe_archive_path",
    },
    {
      name: "duplicate entry",
      zip: buildZip([...valid, valid[0]]),
      code: "invalid_project_archive",
    },
    {
      name: "several projects",
      zip: buildZip([...valid, { path: "other.kicad_pro", data: Buffer.from("{}") }]),
      code: "several_projects",
    },
  ];
  const unsupported = buildZip(valid);
  const local = unsupported.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  const central = unsupported.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  unsupported.writeUInt16LE(99, local + 8);
  unsupported.writeUInt16LE(99, central + 10);
  unsafe.push({ name: "unsupported compression", zip: unsupported, code: "invalid_project_archive" });
  const encrypted = buildZip(valid);
  const encryptedLocal = encrypted.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  const encryptedCentral = encrypted.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  encrypted.writeUInt16LE(encrypted.readUInt16LE(encryptedLocal + 6) | 1, encryptedLocal + 6);
  encrypted.writeUInt16LE(encrypted.readUInt16LE(encryptedCentral + 8) | 1, encryptedCentral + 8);
  unsafe.push({ name: "encrypted entry", zip: encrypted, code: "invalid_project_archive" });
  unsafe.push({
    name: "case collision",
    zip: buildZip([
      ...valid,
      { path: "Notes.txt", data: Buffer.from("one") },
      { path: "notes.txt", data: Buffer.from("two") },
    ]),
    code: "invalid_project_archive",
  });
  unsafe.push({
    name: "oversized entry",
    zip: buildZip([
      ...valid,
      { path: "huge.bin", data: Buffer.alloc(51 * 1024 * 1024) },
    ]),
    code: "invalid_project_archive",
  });
  unsafe.push({
    name: "too many entries",
    zip: buildZip([
      ...valid,
      ...Array.from({ length: 4095 }, (_, index) => ({
        path: `notes/${index}.txt`,
        data: Buffer.alloc(0),
      })),
    ]),
    code: "invalid_project_archive",
  });

  const ctx = ctxFor("http://127.0.0.1:9/mcp");
  const bearer = t.mock.method(ctx.auth, "bearer", async () => {
    throw new Error("Unsafe previews must not authenticate");
  });
  const network = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Unsafe previews must not use the network");
  });
  for (const scenario of unsafe) {
    const archive = path.join(tmpDir(), `${scenario.name.replaceAll(" ", "-")}.zip`);
    await fsp.writeFile(archive, scenario.zip);
    const result = await uploadProject(ctx, { path: archive, dry_run: true });
    assert.equal(result.isError, true, scenario.name);
    assert.equal((result.structuredContent as { code: string }).code, scenario.code, scenario.name);
  }
  assert.equal(bearer.mock.callCount(), 0);
  assert.equal(network.mock.callCount(), 0);
});

test("a ZIP with a symbolic-link entry is refused", async () => {
  const zip = buildZip([
    { path: "board.kicad_pro", data: Buffer.from("{}") },
    { path: "board.kicad_pcb", data: Buffer.from("(kicad_pcb)") },
  ]);
  const central = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  zip.writeUInt32LE((0o120777 << 16) >>> 0, central + 38);
  const archive = path.join(tmpDir(), "symlink.zip");
  await fsp.writeFile(archive, zip);
  const result = await uploadProject(ctxFor("http://127.0.0.1:9/mcp"), {
    path: archive,
    dry_run: true,
  });
  assert.equal(result.isError, true);
  assert.equal((result.structuredContent as { code: string }).code, "invalid_project_archive");
});

test("ZIPs made by macOS Finder or the zip command are read: metadata entries, empty files, UTF-8 names without bit 11", async () => {
  const zip = buildZip([
    { path: "плата.kicad_pro", data: Buffer.from("{}") },
    { path: "плата.kicad_pcb", data: Buffer.from("(kicad_pcb)") },
    { path: "__MACOSX/._плата.kicad_pro", data: Buffer.from("AppleDouble") },
    { path: "._плата.kicad_pcb", data: Buffer.from("AppleDouble") },
    { path: ".gitkeep", data: Buffer.alloc(0) },
  ]);
  // Info-ZIP's zip writes UTF-8 names without setting bit 11.
  let at = 0;
  while (zip.readUInt32LE(at) === 0x04034b50) {
    zip.writeUInt16LE(zip.readUInt16LE(at + 6) & ~0x0800, at + 6);
    at += 30 + zip.readUInt16LE(at + 26) + zip.readUInt32LE(at + 18);
  }
  while (zip.readUInt32LE(at) === 0x02014b50) {
    zip.writeUInt16LE(zip.readUInt16LE(at + 8) & ~0x0800, at + 8);
    at += 46 + zip.readUInt16LE(at + 28) + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  const archive = path.join(tmpDir(), "finder.zip");
  await fsp.writeFile(archive, zip);

  const result = await uploadProject(ctxFor("http://127.0.0.1:9/mcp"), { path: archive, dry_run: true });

  assert.equal(result.isError, undefined, JSON.stringify(result.structuredContent));
  const body = result.structuredContent as {
    preview: { stem: string; files: Array<{ path: string }> };
    skipped: Array<{ path: string; reason: string }>;
  };
  assert.equal(body.preview.stem, "плата");
  assert.deepEqual(body.preview.files.map((file) => file.path), ["плата.kicad_pcb", "плата.kicad_pro"]);
  assert.deepEqual(body.skipped, [
    { path: "._плата.kicad_pcb", reason: "macos_metadata" },
    { path: ".gitkeep", reason: "not_project_file" },
    { path: "__MACOSX/._плата.kicad_pro", reason: "macos_metadata" },
  ]);
});

test("invalid dry_run values are refused before authentication or upload", async (t) => {
  const ctx = ctxFor("http://127.0.0.1:9/mcp");
  const bearer = t.mock.method(ctx.auth, "bearer", async () => { throw new Error("Invalid preview arguments must not authenticate"); });
  const network = t.mock.method(globalThis, "fetch", async () => { throw new Error("Invalid preview arguments must not upload"); });
  for (const dry_run of ["true", "false", null, 1, {}, []]) {
    const res = await uploadProject(ctx, { path: "/not-needed", dry_run });
    assert.equal(res.isError, true);
    assert.equal((res.structuredContent as { code: string }).code, "bad_dry_run");
  }
  assert.equal(bearer.mock.callCount(), 0);
  assert.equal(network.mock.callCount(), 0);
});

for (const scenario of ["ambiguous", "unsafe", "too_large"] as const) {
  test(`dry_run preserves collection refusals: ${scenario}`, async (t) => {
    const root = await makeProject();
    if (scenario === "ambiguous") await write(root, "other.kicad_pro", "{}");
    if (scenario === "unsafe") await write(root, "board.kicad_sch", sch(["../../outside.kicad_sch"]));
    if (scenario === "too_large") await write(root, "libs/my.kicad_sym", Buffer.alloc(51 * 1024 * 1024, 0x41));
    const codes = { ambiguous: "several_projects", unsafe: "unsafe_path", too_large: "project_too_large" };
    const ctx = ctxFor("http://127.0.0.1:9/mcp");
    const bearer = t.mock.method(ctx.auth, "bearer", async () => { throw new Error("Preview must not authenticate"); });
    const network = t.mock.method(globalThis, "fetch", async () => { throw new Error("Preview must not use the network"); });
    const res = await uploadProject(ctx, { path: root, dry_run: true });
    assert.equal(res.isError, true);
    assert.equal((res.structuredContent as { code: string }).code, codes[scenario]);
    assert.equal(bearer.mock.callCount(), 0);
    assert.equal(network.mock.callCount(), 0);
  });
}

for (const dry_run of [undefined, false]) {
  test(`uploads the zip unchanged with dry_run ${dry_run === undefined ? "omitted" : "false"}`, async () => {
    const fake = await startFakeHeypcb({ acceptTokens: new Set([TEST_KEY]) });
    closers.push(fake.close);
    const root = await makeProject();
    const ctx = ctxFor(fake.mcpUrl);
    const preview = await uploadProject(ctx, { path: root, dry_run: true });
    assert.equal(fake.requests.length, 0, "preview sends nothing even when signed in");
    const res = await uploadProject(ctx, { path: root, ...(dry_run === undefined ? {} : { dry_run }) });
    assert.equal(res.isError, undefined, JSON.stringify(res.structuredContent));
    const out = res.structuredContent as { project: { id: string }; webUrl: string; format: string; uploaded: { files: string[] } };
    assert.equal(out.project.id, "prj_123");
    assert.equal(out.webUrl, `${fake.url}/p/prj_123`);
    assert.equal(out.format, "kicad");
    assert.deepEqual(out.uploaded.files, EXPECTED);
    assert.ok(!("dry_run" in out) && !("preview" in out), "normal upload results keep their existing shape");
    assert.deepEqual((preview.structuredContent as { preview: { files: Array<{ path: string }> } }).preview.files.map((f) => f.path), out.uploaded.files);

    const req = fake.requests.find((r) => r.path === "/v1/projects/import")!;
    assert.equal(req.headers.authorization, `Bearer ${TEST_KEY}`);
    assert.match(String(req.headers["idempotency-key"]), /^[0-9a-f-]{36}$/);
    const form = await new Response(new Uint8Array(req.body), { headers: { "content-type": String(req.headers["content-type"]) } }).formData();
    assert.equal(form.get("name"), "board");
    const file = form.get("file") as Blob & { name?: string };
    assert.equal(file.name, "board.zip");
    assert.equal(file.type, "application/zip");
    assert.deepEqual([...readZip(Buffer.from(await file.arrayBuffer())).keys()], [...EXPECTED].sort());
  });
}

test("an upload recollects files changed after a preview", async () => {
  const fake = await startFakeHeypcb({ acceptTokens: new Set([TEST_KEY]) });
  closers.push(fake.close);
  const root = await makeProject();
  const ctx = ctxFor(fake.mcpUrl);
  await write(root, ".heypcbignore", "libs/my.pretty/C.kicad_mod\n");
  const preview = await uploadProject(ctx, { path: root, dry_run: true });
  const before = (preview.structuredContent as { preview: { files: Array<{ path: string }> } }).preview.files;
  assert.ok(!before.some((f) => f.path === "libs/my.pretty/C.kicad_mod"));

  await write(root, ".heypcbignore", "");
  await write(root, "libs/my.pretty/R.kicad_mod", "(footprint Updated)\n");
  const uploaded = await uploadProject(ctx, { path: root });
  assert.equal(uploaded.isError, undefined);
  assert.deepEqual((uploaded.structuredContent as { uploaded: { files: string[] } }).uploaded.files, EXPECTED);
  const req = fake.requests.find((r) => r.path === "/v1/projects/import")!;
  const form = await new Response(new Uint8Array(req.body), { headers: { "content-type": String(req.headers["content-type"]) } }).formData();
  const files = readZip(Buffer.from(await (form.get("file") as Blob).arrayBuffer()));
  assert.equal(files.get("libs/my.pretty/R.kicad_mod")!.toString(), "(footprint Updated)\n");
  assert.ok(files.has("libs/my.pretty/C.kicad_mod"));
});

test("a 503 that wrote nothing is sent again with the SAME key; a timeout is never re-sent; a refusal is passed through", async () => {
  const fake = await startFakeHeypcb({
    acceptTokens: new Set([TEST_KEY]),
    importAnswers: [
      { status: 503, body: { ok: false, code: "engine_unavailable", error: "busy", fix: "retry", retryable: true, written: false } },
      { status: 200, body: { ok: true, project: { id: "prj_retry", name: "board", revision: null } } },
    ],
  });
  closers.push(fake.close);
  const root = await makeProject();
  const res = await uploadProject(ctxFor(fake.mcpUrl), { path: root, name: "LED blinker" });
  assert.equal((res.structuredContent as { project: { id: string } }).project.id, "prj_retry");
  const keys = fake.requests.filter((r) => r.path === "/v1/projects/import").map((r) => r.headers["idempotency-key"]);
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);

  const timedOut = await startFakeHeypcb({
    acceptTokens: new Set([TEST_KEY]),
    importAnswers: [{ status: 504, body: { ok: false, code: "import_timeout", error: "The design engine may still be importing this file.", fix: "Check your boards in a moment.", retryable: true } }],
  });
  closers.push(timedOut.close);
  const late = await uploadProject(ctxFor(timedOut.mcpUrl), { path: root });
  assert.equal((late.structuredContent as { code: string }).code, "import_timeout");
  assert.equal(late.structuredContent?.retryable, false);
  assert.match(String(late.structuredContent?.fix), /list_projects.*verify_only/);
  assert.equal(timedOut.requests.filter((r) => r.path === "/v1/projects/import").length, 1, "a timeout may have imported it: never sent twice");

  const refusing = await startFakeHeypcb({
    acceptTokens: new Set([TEST_KEY]),
    importAnswers: [{ status: 402, body: { ok: false, code: "project_limit", error: "Your plan's boards are used up.", fix: "Upgrade in Settings → Plan & billing.", retryable: false } }],
  });
  closers.push(refusing.close);
  const refused = await uploadProject(ctxFor(refusing.mcpUrl), { path: root });
  assert.equal(refused.isError, true);
  assert.equal((refused.structuredContent as { code: string }).code, "project_limit");
  assert.equal((refused.structuredContent as { fix: string }).fix, "Upgrade in Settings → Plan & billing.");
});

test("a bare 500 on import is not sent again and is not marked retryable", async () => {
  const fake = await startFakeHeypcb({
    acceptTokens: new Set([TEST_KEY]),
    importAnswers: [{ status: 500, body: { oops: true } }],
  });
  closers.push(fake.close);
  const res = await uploadProject(ctxFor(fake.mcpUrl), { path: await makeProject() });
  const body = res.structuredContent as { code: string; retryable: boolean; fix: string };
  assert.equal(body.code, "server_unavailable");
  assert.equal(body.retryable, false);
  assert.match(body.fix, /list_projects/);
  assert.equal(fake.requests.filter((r) => r.path === "/v1/projects/import").length, 1);
});

test("more files than one zip can name is a ZipLimitError, not a raw crash", () => {
  const entries = Array.from({ length: 0x10000 }, (_, i) => ({ path: `f${i}.txt`, data: Buffer.alloc(0) }));
  assert.throws(() => buildZip(entries), (err: unknown) => err instanceof ZipLimitError);
});
