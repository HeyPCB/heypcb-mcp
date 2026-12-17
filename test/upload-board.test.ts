/**
 * upload_project with a board from another tool (2026-11-29, #4358): an
 * Altium .PcbDoc (alone, from its project's folder or its .PrjPcb), an Eagle
 * .brd and an EasyEDA .json / .epro go to /v1/projects/import as they are —
 * one file, its own name and bytes, no zip; a sheet of an Altium project
 * whose board is here, a file of no board's kind and a board over 50 MB are
 * refused by name; several boards ask which; the tool's old name,
 * upload_kicad_project, still answers. Altium sheets with no board are
 * upload-sheets.test.ts (2026-11-30).
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import path from "node:path";
import { Auth } from "../src/auth.ts";
import { boardFormat, boardInFolder, designAtFile, projectBoards } from "../src/board-files.ts";
import { locateProject } from "../src/kicad-files.ts";
import { CredentialStore } from "../src/credentials.ts";
import { callLocalTool, LOCAL_TOOL_ALIASES, LOCAL_TOOL_NAMES, LOCAL_TOOLS, openKicadProject, uploadProject } from "../src/local-tools.ts";
import { RefusalError } from "../src/refusal.ts";
import { startFakeHeypcb } from "./fake-heypcb.ts";
import { configFor, readZip, TEST_KEY, tmpDir } from "./helpers.ts";

const closers: Array<() => Promise<void>> = [];
after(async () => {
  for (const c of closers) await c();
});

async function write(root: string, rel: string, data: string | Buffer) {
  const p = path.join(root, ...rel.split("/"));
  await fsp.mkdir(path.dirname(p), { recursive: true });
  await fsp.writeFile(p, data);
}

/** The first bytes of an OLE2 compound file (what a binary .PcbDoc is), then some of its own. */
const PCBDOC = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(4096, 7)]);

/** An Altium project folder as Altium leaves it: the project, its sheets, one board, and History and outputs. */
async function altiumProject(): Promise<string> {
  const root = path.join(tmpDir(), "Motor Driver");
  await write(root, "Motor Driver.PrjPcb", "[Document1]\r\nDocumentPath=Main.SchDoc\r\n[Document2]\r\nDocumentPath=PCB\\Motor Driver.PcbDoc\r\n");
  await write(root, "Main.SchDoc", Buffer.alloc(2048, 1));
  await write(root, "PCB/Motor Driver.PcbDoc", PCBDOC);
  await write(root, "History/Motor Driver~1.PcbDoc", Buffer.alloc(64, 2));
  await write(root, "Project Outputs for Motor Driver/old.PcbDoc", Buffer.alloc(64, 3));
  return root;
}

function ctxFor(mcpUrl: string, home?: string) {
  const config = configFor(mcpUrl, { HEYPCB_API_KEY: TEST_KEY });
  return { config, auth: new Auth(config, new CredentialStore(path.join(tmpDir(), "c.json"))), home };
}

async function sentFile(fake: Awaited<ReturnType<typeof startFakeHeypcb>>) {
  const req = fake.requests.filter((r) => r.path === "/v1/projects/import").at(-1)!;
  const form = await new Response(new Uint8Array(req.body), { headers: { "content-type": String(req.headers["content-type"]) } }).formData();
  const file = form.get("file") as Blob & { name?: string };
  return { req, name: form.get("name"), file, bytes: Buffer.from(await file.arrayBuffer()) };
}

test("a .PcbDoc goes as it is: one file, its own name and bytes, no zip; the result says what was sent", async () => {
  const fake = await startFakeHeypcb({ acceptTokens: new Set([TEST_KEY]) });
  closers.push(fake.close);
  const root = await altiumProject();
  const board = path.join(root, "PCB", "Motor Driver.PcbDoc");
  const res = await uploadProject(ctxFor(fake.mcpUrl), { path: board });
  assert.equal(res.isError, undefined, JSON.stringify(res.structuredContent));
  const out = res.structuredContent as { project: { id: string }; webUrl: string; uploaded: Record<string, unknown>; next: string[] };
  assert.equal(out.project.id, "prj_123");
  assert.equal(out.webUrl, `${fake.url}/p/prj_123`);
  // Merged with the public package's result (2026-12-13): its root and files beside what was sent.
  assert.deepEqual(out.uploaded, { root: path.dirname(board), files: ["Motor Driver.PcbDoc"], path: board, file: "Motor Driver.PcbDoc", format: "altium", bytes: PCBDOC.length });
  assert.match(out.next.join(" "), /get_board/);
  const sent = await sentFile(fake);
  assert.equal(sent.req.headers.authorization, `Bearer ${TEST_KEY}`);
  assert.match(String(sent.req.headers["idempotency-key"]), /^[0-9a-f-]{36}$/);
  assert.equal(sent.file.name, "Motor Driver.PcbDoc");
  assert.equal(sent.file.type, "application/octet-stream");
  assert.ok(sent.bytes.equals(PCBDOC), "the bytes on disk, unchanged");
  assert.equal(sent.name, "Motor Driver", "the board's name, from its file");
});

test("an Altium project's folder or its .PrjPcb is the one board it holds; History and outputs are passed by", async () => {
  const root = await altiumProject();
  const board = path.join(root, "PCB", "Motor Driver.PcbDoc");
  assert.equal((await boardInFolder(root))?.path, board);
  const fromProject = await designAtFile(path.join(root, "Motor Driver.PrjPcb"));
  assert.ok(fromProject && "board" in fromProject);
  assert.equal(fromProject.board.path, board);
  // Two boards: the one the project lists; with none listed, the agent is asked.
  await write(root, "Panel.PcbDoc", PCBDOC);
  assert.equal((await boardInFolder(root))?.path, board, "the project's own board, not the panel beside it");
  await fsp.rm(path.join(root, "Motor Driver.PrjPcb"));
  await assert.rejects(boardInFolder(root), (e: unknown) => {
    assert.ok(e instanceof RefusalError);
    assert.equal(e.refusal.code, "several_projects");
    assert.deepEqual(e.refusal.candidates, ["Panel.PcbDoc", path.join("PCB", "Motor Driver.PcbDoc")]);
    assert.match(e.refusal.fix, /upload_project/);
    return true;
  });
});

test("through the folder: a KiCad project still wins; a folder with only an Altium board sends that board", async () => {
  const fake = await startFakeHeypcb({ acceptTokens: new Set([TEST_KEY]) });
  closers.push(fake.close);
  const root = await altiumProject();
  const res = await uploadProject(ctxFor(fake.mcpUrl), { path: root, name: "Driver rev B" });
  assert.equal(res.isError, undefined, JSON.stringify(res.structuredContent));
  const sent = await sentFile(fake);
  // The project's folder holds its board, so the board goes zipped with the .PrjPcb and the sheet it lists, as
  // the public package sends an Altium project since 0.1.9 (merged 2026-12-13): a blank board then takes its sheets.
  assert.equal(sent.file.name, "Motor Driver.zip");
  assert.deepEqual([...readZip(sent.bytes).keys()].sort(), ["Main.SchDoc", "Motor Driver.PrjPcb", "PCB/Motor Driver.PcbDoc"]);
  assert.equal(sent.name, "Driver rev B");
  // A folder that holds only the board sends that board.
  const alone = path.join(tmpDir(), "Only board");
  await write(alone, "Motor Driver.PcbDoc", PCBDOC);
  await uploadProject(ctxFor(fake.mcpUrl), { path: alone });
  assert.equal((await sentFile(fake)).file.name, "Motor Driver.PcbDoc");
  // A KiCad project beside it is the project, zipped as before.
  await write(root, "board.kicad_pro", "{}");
  await write(root, "board.kicad_pcb", "(kicad_pcb (version 20250114) (generator pcbnew))\n");
  await uploadProject(ctxFor(fake.mcpUrl), { path: root });
  assert.equal((await sentFile(fake)).file.name, "board.zip");
});

test("Eagle and EasyEDA boards go as they are too, each with its own name", async () => {
  const fake = await startFakeHeypcb({ acceptTokens: new Set([TEST_KEY]) });
  closers.push(fake.close);
  const dir = tmpDir();
  for (const [file, type, format] of [
    ["sensor.brd", "application/octet-stream", "eagle"],
    ["PCB_sensor_2026-11-29.json", "application/json", "easyeda"],
    ["sensor.epro", "application/octet-stream", "easyeda"],
  ] as const) {
    await write(dir, file, `board ${file}`);
    const res = await uploadProject(ctxFor(fake.mcpUrl), { path: path.join(dir, file) });
    assert.equal(res.isError, undefined, JSON.stringify(res.structuredContent));
    assert.equal((res.structuredContent as { uploaded: { format: string } }).uploaded.format, format);
    const sent = await sentFile(fake);
    assert.equal(sent.file.name, file);
    assert.equal(sent.file.type, type);
    assert.equal(sent.bytes.toString(), `board ${file}`);
  }
  assert.deepEqual(["x.PcbDoc", "x.PCBDOC", "x.brd", "x.json", "x.epro", "x.epro2", "x.kicad_pcb", "x.pdf"].map(boardFormat), ["altium", "altium", "eagle", "easyeda", "easyeda", "easyeda", null, null]);
});

test("refused by name: a sheet of a project whose board is here, a file of no board's kind, a board over 50 MB, a folder with none", async () => {
  const fake = await startFakeHeypcb({ acceptTokens: new Set([TEST_KEY]) });
  closers.push(fake.close);
  const root = await altiumProject();
  const code = async (p: string) => {
    const res = await uploadProject(ctxFor(fake.mcpUrl), { path: p });
    assert.equal(res.isError, true, p);
    return res.structuredContent as { code: string; fix: string };
  };
  const sch = await code(path.join(root, "Main.SchDoc"));
  assert.equal(sch.code, "altium_schematic_only");
  assert.match(sch.fix, /\.PcbDoc/);
  await write(root, "notes.pdf", "%PDF");
  // The public package's code for it since 0.1.9 (merged 2026-12-13), the import's own.
  assert.equal((await code(path.join(root, "notes.pdf"))).code, "unsupported_file_type");
  const big = path.join(tmpDir(), "huge.PcbDoc");
  const fh = await fsp.open(big, "w");
  await fh.truncate(51 * 1024 * 1024);
  await fh.close();
  assert.equal((await code(big)).code, "project_too_large");
  const empty = tmpDir();
  await write(empty, "readme.txt", "nothing here");
  const none = await code(empty);
  assert.equal(none.code, "no_project");
  assert.match(none.fix, /\.PcbDoc/);
  assert.equal(fake.requests.filter((r) => r.path === "/v1/projects/import").length, 0, "nothing was sent");
});

test("the old name still answers, and both are listed", async () => {
  const fake = await startFakeHeypcb({ acceptTokens: new Set([TEST_KEY]) });
  closers.push(fake.close);
  const root = await altiumProject();
  assert.deepEqual({ ...LOCAL_TOOL_ALIASES }, { upload_kicad_project: "upload_project" });
  const listed = LOCAL_TOOLS.map((t) => t.name);
  // Listed as the public package lists it since 0.1.9 (merged 2026-12-13), so allow-lists that name it keep working.
  assert.ok(listed.includes("upload_project") && listed.includes("upload_kicad_project"));
  assert.ok(LOCAL_TOOL_NAMES.has("upload_kicad_project"), "routed here, never to the remote server");
  const res = await callLocalTool(ctxFor(fake.mcpUrl), "upload_kicad_project", { path: path.join(root, "PCB", "Motor Driver.PcbDoc") });
  assert.equal(res.isError, undefined, JSON.stringify(res.structuredContent));
  assert.equal((await sentFile(fake)).file.name, "Motor Driver.PcbDoc");
});

test("a .PrjPcb's board is found as Windows finds it: any case, a name in UTF-8 or UTF-16 (the review of #4509)", async () => {
  // Altium writes the path on Windows, which ignores case: the disk's own spelling is the board.
  const root = path.join(tmpDir(), "Driver");
  await write(root, "PCB/Motor Driver.PcbDoc", PCBDOC);
  await write(root, "Panel.PcbDoc", PCBDOC);
  await write(root, "Driver.PrjPcb", "[Document1]\r\nDocumentPath=pcb\\MOTOR DRIVER.pcbdoc\r\n");
  const board = path.join(root, "PCB", "Motor Driver.PcbDoc");
  assert.deepEqual(await projectBoards(path.join(root, "Driver.PrjPcb")), [board]);
  assert.equal((await boardInFolder(root))?.path, board, "the listed board, not the panel beside it");
  // A board named in Japanese, the project saved as UTF-8 (with and without a BOM) or UTF-16.
  const jp = path.join(tmpDir(), "基板");
  await write(jp, "PCB/基板.PcbDoc", PCBDOC);
  const line = "[Document1]\r\nDocumentPath=PCB\\基板.PcbDoc\r\n";
  for (const bytes of [
    Buffer.from(line, "utf8"),
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(line, "utf8")]),
    Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(line, "utf16le")]),
  ]) {
    await write(jp, "基板.PrjPcb", bytes);
    assert.deepEqual(await projectBoards(path.join(jp, "基板.PrjPcb")), [path.join(jp, "PCB", "基板.PcbDoc")]);
  }
  // An ANSI project (latin1) still reads.
  const ansi = path.join(tmpDir(), "Säge");
  await write(ansi, "Säge.PcbDoc", PCBDOC);
  await write(ansi, "Säge.PrjPcb", Buffer.from("DocumentPath=Säge.PcbDoc\r\n", "latin1"));
  assert.deepEqual(await projectBoards(path.join(ansi, "Säge.PrjPcb")), [path.join(ansi, "Säge.PcbDoc")]);
});

test("a board in a folder that is a link is followed, as a board path named outright is", async (t) => {
  if (process.platform === "win32") return t.skip("symlinks need privileges on Windows");
  const shared = tmpDir();
  await write(shared, "Board.PcbDoc", PCBDOC);
  const root = tmpDir();
  await fsp.symlink(path.join(shared, "Board.PcbDoc"), path.join(root, "Board.PcbDoc"));
  const found = await boardInFolder(root);
  assert.equal(found?.path, path.join(root, "Board.PcbDoc"));
  assert.equal(found?.bytes, PCBDOC.length);
});

test("check_local and open_kicad_project on a .SchDoc point at its board, never at a call that refuses it", async () => {
  const root = await altiumProject();
  await assert.rejects(locateProject(path.join(root, "Main.SchDoc")), (e: unknown) => {
    assert.ok(e instanceof RefusalError);
    assert.equal(e.refusal.code, "not_kicad");
    assert.match(e.refusal.fix, /call upload_project with its board \(\.PcbDoc\) when that is on this computer, or else with this path/);
    return true;
  });
});

test("open_kicad_project on an Altium board names the tool that takes it", async () => {
  const fake = await startFakeHeypcb({ acceptTokens: new Set([TEST_KEY]) });
  closers.push(fake.close);
  const root = await altiumProject();
  const res = await openKicadProject(ctxFor(fake.mcpUrl), { path: path.join(root, "PCB", "Motor Driver.PcbDoc") });
  assert.equal(res.isError, true);
  const r = res.structuredContent as { code: string; fix: string };
  assert.equal(r.code, "not_kicad");
  assert.match(r.fix, /upload_project/);
});
