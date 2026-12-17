/**
 * upload_project with Altium schematic sheets and no board (2026-11-30): the
 * engine reads them since #4673, so the client sends them instead of refusing.
 * A lone .SchDoc goes as it is; a project's sheets go zipped with its .PrjPcb
 * and the sheets their sheet symbols name (from its folder, its .PrjPcb, one
 * of its sheets, or a folder of them below or beside it); a folder with no
 * project sends every sheet in it. A project whose board is here imports from
 * it, wherever the project says it is; a sheet of it is refused toward the
 * board. A sheet the design needs that is not here or outside the upload's
 * folder, a project file the import would misread, a folder a search could
 * not read whole, and two projects in one folder are refused by name, nothing
 * sent. The sheets are real Altium sheets (altium-sheet.ts), read here as the
 * import reads them.
 */
import { test, after, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, promises as fsp } from "node:fs";
import path from "node:path";
import { Auth } from "../src/auth.ts";
import { designAtFile, designInFolder, onDisk, projectSheets } from "../src/board-files.ts";
import { CredentialStore } from "../src/credentials.ts";
import { LOCAL_TOOLS, uploadProject } from "../src/local-tools.ts";
import { RefusalError } from "../src/refusal.ts";
import { parentSheet, SchSheet, sheet } from "./altium-sheet.ts";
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

/** A file of `bytes` that takes no disk (a sparse file): only its size is ever read. */
async function sized(root: string, rel: string, bytes: number) {
  const p = path.join(root, ...rel.split("/"));
  await fsp.mkdir(path.dirname(p), { recursive: true });
  const fh = await fsp.open(p, "w");
  await fh.truncate(bytes);
  await fh.close();
}

/** `count` empty folders in `dir`, made a few hundred at a time. */
async function folders(dir: string, count: number) {
  for (let i = 0; i < count; i += 500) {
    await Promise.all(Array.from({ length: Math.min(500, count - i) }, (_, j) => fsp.mkdir(path.join(dir, `obj${i + j}`), { recursive: true })));
  }
}

function prjpcb(...docs: string[]): string {
  return ["[Design]", "HierarchyMode=0", ...docs.flatMap((d, i) => [`[Document${i + 1}]`, `DocumentPath=${d}`])].join("\r\n") + "\r\n";
}

/**
 * An Altium project with sheets and no board here, as a person might have it:
 * the project at the top lists its sheets (one in a subfolder, written in
 * another case than the disk's) and a board that was never copied; Altium's
 * History, an output folder and a sheet the project does not list sit beside
 * them.
 */
async function sheetsProject(): Promise<string> {
  const root = path.join(tmpDir(), "Lamp");
  await write(root, "Lamp.PrjPcb", prjpcb("Main.SchDoc", "sheets\\POWER.SchDoc", "PCB\\Lamp.PcbDoc"));
  await write(root, "Main.SchDoc", sheet(1));
  await write(root, "Sheets/Power.SchDoc", sheet(2));
  await write(root, "History/Main~1.SchDoc", sheet(3));
  await write(root, "Project Outputs for Lamp/Main.SchDoc", sheet(4));
  await write(root, "Old/Scratch.SchDoc", sheet(5));
  return root;
}

/** What the project's folder sends: the .PrjPcb and the sheets it lists (their sheet symbols name no other). */
const LAMP_FILES = ["Lamp.PrjPcb", "Main.SchDoc", "Sheets/Power.SchDoc"];

function ctxFor(mcpUrl: string, home?: string) {
  const config = configFor(mcpUrl, { HEYPCB_API_KEY: TEST_KEY });
  return { config, auth: new Auth(config, new CredentialStore(path.join(tmpDir(), "c.json"))), home };
}

type Fake = Awaited<ReturnType<typeof startFakeHeypcb>>;

async function sentFile(fake: Fake) {
  const req = fake.requests.filter((r) => r.path === "/v1/projects/import").at(-1)!;
  const form = await new Response(new Uint8Array(req.body), { headers: { "content-type": String(req.headers["content-type"]) } }).formData();
  const file = form.get("file") as Blob & { name?: string };
  return { req, name: form.get("name"), file, bytes: Buffer.from(await file.arrayBuffer()) };
}

/** The upload of `p`, which must succeed. */
async function uploaded(fake: Fake, p: string, name?: string) {
  const res = await uploadProject(ctxFor(fake.mcpUrl), { path: p, ...(name ? { name } : {}) });
  assert.equal(res.isError, undefined, `${p}: ${JSON.stringify(res.structuredContent)}`);
  return res.structuredContent as { project: { id: string }; uploaded: Record<string, unknown> & { files?: string[]; file?: string }; notes?: string[]; next: string[] };
}

async function refused(fake: Fake, p: string) {
  const res = await uploadProject(ctxFor(fake.mcpUrl), { path: p });
  assert.equal(res.isError, true, `${p}: ${JSON.stringify(res.structuredContent)}`);
  return res.structuredContent as { code: string; error: string; fix: string; [k: string]: unknown };
}

const imports = (fake: Fake) => fake.requests.filter((r) => r.path === "/v1/projects/import").length;

async function fake(): Promise<Fake> {
  const f = await startFakeHeypcb({ acceptTokens: new Set([TEST_KEY]) });
  closers.push(f.close);
  return f;
}

const lockable = process.platform !== "win32" && process.getuid?.() !== 0;

test("a lone .SchDoc no project lists goes as it is: one file, its own name and bytes, no zip", async () => {
  const f = await fake();
  // In a folder of its own: the look for a project above reads the folders beside the sheet's, which here are the test's own.
  const dir = path.join(tmpDir(), "Sensor");
  await write(dir, "Sensor.SchDoc", sheet(7));
  const p = path.join(dir, "Sensor.SchDoc");
  const out = await uploaded(f, p);
  assert.equal(out.project.id, "prj_123");
  assert.deepEqual(out.uploaded, { path: p, file: "Sensor.SchDoc", format: "altium_schematic", bytes: sheet(7).length });
  assert.equal(out.notes, undefined);
  assert.match(out.next.join(" "), /get_design_summary/);
  const sent = await sentFile(f);
  assert.equal(sent.file.name, "Sensor.SchDoc");
  assert.equal(sent.file.type, "application/octet-stream");
  assert.ok(sent.bytes.equals(sheet(7)), "the bytes on disk, unchanged");
  assert.equal(sent.name, "Sensor", "the sheet's name, from its file");
  // A board beside it, with no project to say whose it is: the sheet still goes alone, and the result names the board.
  await write(dir, "Sensor.PcbDoc", sheet(8));
  const beside = await uploaded(f, p);
  assert.equal(beside.uploaded.file, "Sensor.SchDoc");
  assert.deepEqual(beside.notes, ["The sheet's folder also holds Sensor.PcbDoc. If that is this design's board, upload_project with it brings its layout too."]);
});

test("a project's folder is zipped as the import reads it: its .PrjPcb and every sheet it lists, nothing else", async () => {
  const f = await fake();
  const root = await sheetsProject();
  const out = await uploaded(f, root);
  assert.deepEqual(out.uploaded.files, LAMP_FILES);
  assert.equal(out.uploaded.root, root);
  assert.equal(out.uploaded.format, "altium_schematic");
  const sent = await sentFile(f);
  assert.equal(sent.file.name, "Lamp.zip");
  assert.equal(sent.file.type, "application/zip");
  assert.equal(sent.name, "Lamp", "the project's name, from its .PrjPcb");
  const zip = readZip(sent.bytes);
  assert.deepEqual([...zip.keys()].sort(), [...LAMP_FILES].sort(), "no History copy, no output, no sheet the project does not list");
  for (const file of LAMP_FILES) assert.ok(zip.get(file)!.equals(await fsp.readFile(path.join(root, ...file.split("/")))), file);
  assert.equal(out.uploaded.bytes, [...zip.values()].reduce((n, b) => n + b.length, 0));
  assert.equal(out.uploaded.zipBytes, sent.bytes.length);
  assert.deepEqual(out.notes, ["Lamp.PrjPcb lists a board found neither where it says nor by name in its folder (PCB/Lamp.PcbDoc), so its schematic came in without it, over a new blank board."]);
  // Its .PrjPcb is the same upload.
  await uploaded(f, path.join(root, "Lamp.PrjPcb"), "Lamp rev C");
  const again = await sentFile(f);
  assert.deepEqual([...readZip(again.bytes).keys()].sort(), [...LAMP_FILES].sort());
  assert.equal(again.name, "Lamp rev C");
});

test("a sheet a project lists, or a folder of them below it, goes with the rest of its project's", async () => {
  const f = await fake();
  const root = await sheetsProject();
  for (const named of ["Main.SchDoc", "Sheets/Power.SchDoc"]) {
    const out = await uploaded(f, path.join(root, ...named.split("/")));
    assert.deepEqual(out.uploaded.files, LAMP_FILES, named);
    assert.equal(out.notes![0], `${path.posix.basename(named)} is one of the 2 sheets Lamp.PrjPcb lists: they went together, with the project file, because Altium connects a project's sheets as one design.`);
    assert.equal((await sentFile(f)).file.name, "Lamp.zip");
  }
  // The folder the project keeps its sheets in: no .PrjPcb inside, the one above lists them.
  const below = await uploaded(f, path.join(root, "Sheets"));
  assert.deepEqual(below.uploaded.files, LAMP_FILES);
  assert.equal(below.uploaded.root, root);
  assert.equal(
    below.notes![0],
    "Sheets holds sheets of Lamp.PrjPcb, in a folder above it: the 2 sheets the project lists went together, with the project file, because Altium connects a project's sheets as one design."
  );
  // Named in another case than the disk's, on a disk that ignores case: the same folder, the same project.
  if (existsSync(path.join(root, "SHEETS"))) assert.deepEqual((await uploaded(f, path.join(root, "SHEETS"))).uploaded.files, LAMP_FILES);
  // A sheet no project lists, beside them, still goes alone.
  const lone = await uploaded(f, path.join(root, "Old", "Scratch.SchDoc"));
  assert.equal(lone.uploaded.file, "Scratch.SchDoc");
  assert.equal((await sentFile(f)).file.name, "Scratch.SchDoc");
});

test("a sheet, or a folder of sheets, of a project kept in a folder beside them goes with that project, from the folder holding both", async () => {
  const f = await fake();
  const root = path.join(tmpDir(), "Lamp");
  await write(root, "Project/Lamp.PrjPcb", prjpcb("..\\Sheets\\Main.SchDoc", "..\\Sheets\\Power.SchDoc"));
  await write(root, "Sheets/Main.SchDoc", sheet(1));
  await write(root, "Sheets/Power.SchDoc", sheet(2));
  // A sheet in the folder the project does not list, and another design's board in a folder beside: neither goes, and the board is not named.
  await write(root, "Sheets/Test.SchDoc", sheet(3));
  await write(root, "Robot/Robot.PcbDoc", "board");
  const files = ["Project/Lamp.PrjPcb", "Sheets/Main.SchDoc", "Sheets/Power.SchDoc"];
  const named = await uploaded(f, path.join(root, "Sheets", "Main.SchDoc"));
  assert.deepEqual(named.uploaded.files, files);
  assert.equal(named.uploaded.root, root);
  assert.deepEqual(named.notes, ["Main.SchDoc is one of the 2 sheets Lamp.PrjPcb lists: they went together, with the project file, because Altium connects a project's sheets as one design."]);
  assert.equal((await sentFile(f)).file.name, "Lamp.zip");
  const folder = await uploaded(f, path.join(root, "Sheets"));
  assert.deepEqual(folder.uploaded.files, files);
  assert.deepEqual(folder.notes, [
    "Sheets holds sheets of Lamp.PrjPcb, in a folder beside it: the 2 sheets the project lists went together, with the project file, because Altium connects a project's sheets as one design.",
    "Test.SchDoc, in Sheets, did not go: Lamp.PrjPcb does not list it, and no sheet symbol in its sheets names it. If it is a design of its own, upload_project with it alone.",
  ]);
});

test("beside a project, a sheet it lists that is not where it says is looked for by name only in the project's folder and the sheets', never in another design's folder", async () => {
  const f = await fake();
  const root = path.join(tmpDir(), "Work");
  await write(root, "Lamp/Lamp.PrjPcb", prjpcb("..\\LampSheets\\Main.SchDoc", "..\\LampSheets\\Power.SchDoc"));
  await write(root, "LampSheets/Main.SchDoc", sheet(1));
  // Lamp's Power.SchDoc has gone; another design beside it has one of that name.
  await write(root, "Other/Power.SchDoc", sheet(9));
  const r = await refused(f, path.join(root, "LampSheets", "Main.SchDoc"));
  assert.equal(r.code, "import_incomplete_schematic");
  assert.match(r.error, /Lamp\.PrjPcb lists a schematic sheet found neither where it says nor by name in .*Lamp or .*LampSheets: Power\.SchDoc\./);
  // Found by name in the project's own folder, it goes.
  await write(root, "Lamp/Power.SchDoc", sheet(2));
  const ok = await uploaded(f, path.join(root, "LampSheets", "Main.SchDoc"));
  assert.deepEqual(ok.uploaded.files, ["Lamp/Lamp.PrjPcb", "LampSheets/Main.SchDoc", "Lamp/Power.SchDoc"]);
});

test("a project file above that cannot be read, which may be any project at all, is named in a note and does not stop the upload", async () => {
  const f = await fake();
  const top = tmpDir();
  await sized(top, "Big.PrjPcb", 4 * 1024 * 1024 + 1);
  await write(top, "lamp/Main.SchDoc", sheet(1));
  const one = await uploaded(f, path.join(top, "lamp", "Main.SchDoc"));
  assert.equal(one.uploaded.file, "Main.SchDoc");
  assert.equal(one.notes?.length, 1);
  assert.match(one.notes![0], /^HeyPCB did not read .*Big\.PrjPcb \(4\.2 MB, more than a project file HeyPCB reads\), so whether it lists this sheet was not checked\.$/);
  const folder = await uploaded(f, path.join(top, "lamp"));
  assert.deepEqual([...readZip((await sentFile(f)).bytes).keys()], ["Main.SchDoc"]);
  assert.match(folder.notes![0], /so whether it lists these sheets was not checked\.$/);
  // Two such, one in a folder beside the sheet's: one note names both.
  await sized(top, "other/Huge.PrjPcb", 4 * 1024 * 1024 + 1);
  const two = await uploaded(f, path.join(top, "lamp", "Main.SchDoc"));
  assert.equal(two.notes?.length, 1);
  assert.match(
    two.notes![0],
    /^HeyPCB could not read 2 folders or project files near this sheet: .*Big\.PrjPcb \(4\.2 MB, more than a project file HeyPCB reads\) and .*Huge\.PrjPcb \(4\.2 MB, more than a project file HeyPCB reads\)\. Whether a project among them lists it was not checked\.$/
  );
  // Beside the sheet, it may be the sheet's own project: refused, as before.
  await sized(top, "lamp/Lamp.PrjPcb", 4 * 1024 * 1024 + 1);
  assert.equal((await refused(f, path.join(top, "lamp", "Main.SchDoc"))).code, "project_file_unreadable");
});

test("a folder of sheets with no project sends every sheet in it, past Altium's History and macOS's ._ twins", async () => {
  const f = await fake();
  const root = path.join(tmpDir(), "Sheets only");
  await write(root, "Top.SchDoc", sheet(1));
  await write(root, "Sub/Child.SchDoc", sheet(2));
  await write(root, "History/Top~1.SchDoc", sheet(3));
  await write(root, "notes.txt", "not sent");
  // What macOS writes beside each file on a FAT or network volume: no sheet, and no board either.
  await write(root, "._Top.SchDoc", Buffer.alloc(4096, 0));
  await write(root, "._Board.PcbDoc", Buffer.alloc(4096, 0));
  const out = await uploaded(f, root);
  const sent = await sentFile(f);
  assert.equal(sent.file.name, "Sheets only.zip");
  assert.deepEqual([...readZip(sent.bytes).keys()].sort(), ["Sub/Child.SchDoc", "Top.SchDoc"]);
  assert.equal(sent.name, "Sheets only", "the folder's name");
  assert.deepEqual(out.notes, [
    'No Altium project (.PrjPcb) lists these sheets, so all 2 went as one design: each sheet that no other sheet\'s sheet symbol names is read as a top sheet of it, and a copy no sheet symbol names ("Copy of X", "X_backup") is left out. If they are separate designs, upload_project each .SchDoc on its own.',
  ]);
});

test("a folder of sheets past what the import reads as one design is refused by its code", async () => {
  const f = await fake();
  const root = path.join(tmpDir(), "Many");
  for (let i = 0; i < 201; i++) await write(root, `S${i}.SchDoc`, sheet(1));
  const r = await refused(f, root);
  assert.equal(r.code, "altium_schematic_unsupported");
  assert.match(r.error, /has more than 200 sheets, counting the sheets its sheet symbols name: more than HeyPCB's import reads as one design, so nothing was sent\./);
  assert.equal(imports(f), 0);
});

test("a project whose board is here imports from it; a sheet or a folder of its sheets is refused toward it, and moving a blank board out clears that", async () => {
  const f = await fake();
  const root = await sheetsProject();
  await write(root, "PCB/Lamp.PcbDoc", sheet(9));
  for (const p of [root, path.join(root, "Lamp.PrjPcb")]) {
    const out = await uploaded(f, p);
    // The board is in the project's folder, so it goes zipped with the .PrjPcb and the sheets it lists, as the public
    // package sends an Altium project since 0.1.9 (merged 2026-12-13): a blank board then takes its circuit from them.
    const sent = await sentFile(f);
    assert.equal(sent.file.name, "Lamp.zip", p);
    assert.deepEqual([...readZip(sent.bytes).keys()].sort(), ["Lamp.PrjPcb", "Main.SchDoc", "PCB/Lamp.PcbDoc", "Sheets/Power.SchDoc"], p);
    assert.match(String((out as { note?: unknown }).note), /A board with nothing on it yet \(no parts, tracks or zones\) takes its circuit from the project's sheets/, p);
  }
  const r = await refused(f, path.join(root, "Main.SchDoc"));
  assert.equal(r.code, "altium_schematic_only");
  assert.match(r.error, /Main\.SchDoc is a sheet of Lamp\.PrjPcb, whose board \(.*PCB[\\/]Lamp\.PcbDoc\) is on this computer/);
  assert.match(r.fix, /upload_project again with the board, .*Lamp\.PcbDoc, or the project's \.PrjPcb/);
  assert.match(r.fix, /If that board is still blank \(a new project's empty \.PcbDoc\), or HeyPCB's import refuses it, ask the user to move it out of the project's folder/);
  const folder = await refused(f, path.join(root, "Sheets"));
  assert.equal(folder.code, "altium_schematic_only");
  assert.match(folder.error, /Sheets holds sheets of Lamp\.PrjPcb, whose board/);
  assert.equal(imports(f), 2, "only the project with its board went, twice");
  // The blank board moved out, as the fix says: the project's folder sends its sheets.
  await fsp.rename(path.join(root, "PCB", "Lamp.PcbDoc"), path.join(tmpDir(), "Lamp.PcbDoc"));
  assert.deepEqual((await uploaded(f, root)).uploaded.files, LAMP_FILES);
});

test("a project's board is found wherever the project says, or by its name in its folder; one it does not list is named, from its folder as from its .PrjPcb", async () => {
  const f = await fake();
  // Listed beside the project's folder, out of reach of a search of the folder itself.
  const top = tmpDir();
  const lamp = path.join(top, "Lamp");
  await write(lamp, "Lamp.PrjPcb", prjpcb("Main.SchDoc", "Power.SchDoc", "..\\Layout\\Lamp.PcbDoc"));
  await write(lamp, "Main.SchDoc", sheet(1));
  await write(lamp, "Power.SchDoc", sheet(2));
  await write(top, "Layout/Lamp.PcbDoc", sheet(9));
  for (const p of [lamp, path.join(lamp, "Lamp.PrjPcb")]) {
    const out = await uploaded(f, p);
    assert.equal(out.uploaded.path, path.join(top, "Layout", "Lamp.PcbDoc"), p);
    assert.match(out.notes![0], /^Lamp\.PrjPcb also lists 2 schematic sheets, which a board's import does not read/);
  }
  const r = await refused(f, path.join(lamp, "Main.SchDoc"));
  assert.equal(r.code, "altium_schematic_only");
  assert.match(r.error, /whose board \(.*Layout[\\/]Lamp\.PcbDoc\) is on this computer/);
  // Moved inside its folder since the project last saved where it is: found by its name.
  const moved = path.join(tmpDir(), "Moved");
  await write(moved, "Moved.PrjPcb", prjpcb("Main.SchDoc", "PCB\\Moved.PcbDoc"));
  await write(moved, "Main.SchDoc", sheet(1));
  await write(moved, "Layout/Moved.PcbDoc", sheet(9));
  const m = await uploaded(f, path.join(moved, "Moved.PrjPcb"));
  assert.equal(m.uploaded.path, path.join(moved, "Layout", "Moved.PcbDoc"));
  assert.match(m.notes![0], /^Moved\.PrjPcb also lists a schematic sheet, which/);
  assert.equal((await refused(f, path.join(moved, "Main.SchDoc"))).code, "altium_schematic_only");
  // Two of that name equally near: which is the board is the user's to say, never the first in name order.
  await write(moved, "Rev2/Moved.PcbDoc", sheet(8));
  const two = await refused(f, path.join(moved, "Moved.PrjPcb"));
  assert.equal(two.code, "several_projects");
  assert.match(two.error, /holds 2 boards named Moved\.PcbDoc, the board Moved\.PrjPcb lists, so HeyPCB cannot tell which board you mean\./);
  assert.deepEqual(two.candidates, [path.join("Layout", "Moved.PcbDoc"), path.join("Rev2", "Moved.PcbDoc")]);
  // Renamed: no board of the listed name here, so the sheets go, and the result names the board the project does not list. Its
  // folder gives the same answer: a board the folder's one project does not list never stands in for that project's sheets.
  const renamed = path.join(tmpDir(), "Renamed");
  await write(renamed, "Renamed.PrjPcb", prjpcb("Main.SchDoc", "PCB\\Renamed.PcbDoc"));
  await write(renamed, "Main.SchDoc", sheet(1));
  await write(renamed, "Layout/Other.PcbDoc", sheet(9));
  for (const p of [path.join(renamed, "Renamed.PrjPcb"), renamed]) {
    const n = await uploaded(f, p);
    assert.deepEqual(n.uploaded.files, ["Renamed.PrjPcb", "Main.SchDoc"], p);
    assert.deepEqual(
      n.notes,
      [
        "Renamed.PrjPcb lists a board found neither where it says nor by name in its folder (PCB/Renamed.PcbDoc), so its schematic came in without it, over a new blank board.",
        "The project's folder also holds Layout/Other.PcbDoc, which Renamed.PrjPcb does not list. If that is this design's board, upload_project with it brings its layout too.",
      ],
      p
    );
  }
});

test("a project only claims a sheet it lists where the sheet is: an unrelated project above with a sheet of the same name does not", async () => {
  const f = await fake();
  const dl = tmpDir();
  await write(dl, "Robot.PrjPcb", prjpcb("Sheet1.SchDoc", "Sheet2.SchDoc"));
  await write(dl, "lamp/Sheet1.SchDoc", sheet(1));
  await write(dl, "other/Sheet2.SchDoc", sheet(2));
  const one = await uploaded(f, path.join(dl, "lamp", "Sheet1.SchDoc"));
  assert.equal(one.uploaded.file, "Sheet1.SchDoc");
  assert.equal((await sentFile(f)).file.name, "Sheet1.SchDoc");
  await uploaded(f, path.join(dl, "lamp"));
  const sent = await sentFile(f);
  assert.equal(sent.file.name, "lamp.zip");
  assert.deepEqual([...readZip(sent.bytes).keys()], ["Sheet1.SchDoc"], "no Robot.PrjPcb, no sheet from another folder");
});

test("a project's folder below the folder named: the upload holds the folder named, so sheets the project lists beside its own folder go", async () => {
  const f = await fake();
  const root = path.join(tmpDir(), "Lamp");
  await write(root, "Project/Lamp.PrjPcb", prjpcb("..\\Sheets\\Main.SchDoc", "..\\Sheets\\Power.SchDoc"));
  await write(root, "Sheets/Main.SchDoc", sheet(1));
  await write(root, "Sheets/Power.SchDoc", sheet(2));
  const out = await uploaded(f, root);
  assert.equal(out.uploaded.root, root);
  assert.deepEqual(out.uploaded.files, ["Project/Lamp.PrjPcb", "Sheets/Main.SchDoc", "Sheets/Power.SchDoc"]);
  // Its .PrjPcb alone names a folder that does not hold them: refused, naming the move.
  const r = await refused(f, path.join(root, "Project", "Lamp.PrjPcb"));
  assert.equal(r.code, "unsafe_path");
  assert.match(r.fix, /a folder that holds both Lamp\.PrjPcb and that sheet/);
  assert.equal(imports(f), 1);
});

test("a folder named that holds the project is the upload: a sheet the project lists that is not where it says is found by its name anywhere in it, as the import finds one in the dashboard's zip of it", async () => {
  const f = await fake();
  const root = path.join(tmpDir(), "Lamp");
  await write(root, "Project/Lamp.PrjPcb", prjpcb("..\\Sheets\\Main.SchDoc", "..\\Sheets\\Usb.SchDoc"));
  await write(root, "Sheets/Main.SchDoc", sheet(1));
  // Moved out of Sheets, still in the folder named.
  await write(root, "Moved/Usb.SchDoc", sheet(2));
  // A board the project does not list, in the folder named: the project decides, and the board is named in a note.
  await write(root, "Layout/Other.PcbDoc", "board");
  const out = await uploaded(f, root);
  assert.equal(out.uploaded.root, root);
  assert.deepEqual(out.uploaded.files, ["Project/Lamp.PrjPcb", "Sheets/Main.SchDoc", "Moved/Usb.SchDoc"]);
  assert.deepEqual(out.notes, ["Lamp also holds Layout/Other.PcbDoc, which Lamp.PrjPcb does not list. If that is this design's board, upload_project with it brings its layout too."]);
});

test("a project deep in the folder named is found before any loose sheet is gathered: its sheets go with it, two such ask which", async () => {
  const f = await fake();
  const root = path.join(tmpDir(), "repo");
  await write(root, "a/b/c/d/Lamp.PrjPcb", prjpcb("Main.SchDoc"));
  await write(root, "a/b/c/d/Main.SchDoc", sheet(1));
  await write(root, "notes/Stray.SchDoc", sheet(2));
  const out = await uploaded(f, root);
  assert.deepEqual(out.uploaded.files, ["Lamp.PrjPcb", "Main.SchDoc"]);
  assert.equal(out.uploaded.root, path.join(root, "a", "b", "c", "d"));
  await write(root, "e/f/g/h/Old.PrjPcb", prjpcb("Main.SchDoc"));
  await write(root, "e/f/g/h/Main.SchDoc", sheet(3));
  const which = await refused(f, root);
  assert.equal(which.code, "several_projects");
  assert.equal(imports(f), 1);
});

test("a sheet the project lists that is not here stops the upload, under the import's own code; nothing is sent", async () => {
  const f = await fake();
  const root = await sheetsProject();
  await write(root, "Lamp.PrjPcb", prjpcb("Main.SchDoc", "Sheets\\Power.SchDoc", "USB.SchDoc", "Sensors\\IMU.SchDoc"));
  for (const p of [root, path.join(root, "Lamp.PrjPcb"), path.join(root, "Main.SchDoc")]) {
    const r = await refused(f, p);
    assert.equal(r.code, "import_incomplete_schematic", p);
    assert.match(r.error, /Lamp\.PrjPcb lists 2 schematic sheets found neither where it says nor by name in .*Lamp: USB\.SchDoc, IMU\.SchDoc\. HeyPCB imports an Altium design only whole, so nothing was sent\./);
    assert.deepEqual(r.missing, ["USB.SchDoc", "IMU.SchDoc"]);
    assert.match(r.fix, /copy them into .*Lamp, beside Lamp\.PrjPcb; then call upload_project again/);
  }
  // Found by its name in the folder, as the import finds a listed sheet.
  await write(root, "Moved/usb.schdoc", sheet(6));
  await write(root, "Sensors/IMU.SchDoc", sheet(8));
  assert.deepEqual(
    (await projectSheets(path.join(root, "Lamp.PrjPcb"))).found.map((file) => path.relative(root, file)),
    ["Main.SchDoc", path.join("Sheets", "Power.SchDoc"), path.join("Moved", "usb.schdoc"), path.join("Sensors", "IMU.SchDoc")]
  );
  await uploaded(f, root);
  assert.deepEqual([...readZip((await sentFile(f)).bytes).keys()].sort(), ["Lamp.PrjPcb", "Main.SchDoc", "Moved/usb.schdoc", "Sensors/IMU.SchDoc", "Sheets/Power.SchDoc"]);
  assert.equal(imports(f), 1, "only the whole project went");
});

test("a sheet is found where the import finds one: in a backups folder, which only a board search passes by", async () => {
  const f = await fake();
  const root = path.join(tmpDir(), "Lamp");
  await write(root, "Lamp.PrjPcb", prjpcb("Main.SchDoc", "Old\\Power.SchDoc"));
  await write(root, "Main.SchDoc", sheet(1));
  await write(root, "Lamp-backups/Power.SchDoc", sheet(2));
  assert.deepEqual((await uploaded(f, root)).uploaded.files, ["Lamp.PrjPcb", "Main.SchDoc", "Lamp-backups/Power.SchDoc"]);
});

test("a listed sheet outside the folder the upload holds is refused by name, a copy inside or not; the folder holding both sends it", async () => {
  const f = await fake();
  const top = tmpDir();
  const root = path.join(top, "Lamp");
  await write(root, "Lamp.PrjPcb", prjpcb("Main.SchDoc", "..\\Common\\Power.SchDoc"));
  await write(root, "Main.SchDoc", sheet(1));
  await write(top, "Common/Power.SchDoc", sheet(2));
  for (const p of [root, path.join(root, "Lamp.PrjPcb"), path.join(root, "Main.SchDoc")]) {
    const r = await refused(f, p);
    assert.equal(r.code, "unsafe_path", p);
    assert.match(r.error, /Power\.SchDoc, a sheet Lamp\.PrjPcb lists, is outside .*Lamp, and an upload holds only that folder, so nothing was sent\./);
    assert.match(r.fix, /a folder that holds both Lamp\.PrjPcb and that sheet, or ask the user to move the sheet into .*Lamp/);
    assert.equal(r.path, "Power.SchDoc");
  }
  // A copy of its name inside is not the sheet the project names: still refused.
  await write(root, "Power.SchDoc", sheet(3));
  assert.equal((await refused(f, root)).code, "unsafe_path");
  await fsp.rm(path.join(root, "Power.SchDoc"));
  assert.equal(imports(f), 0);
  // The folder that holds both: the project's path is kept, so the import finds the sheet where the project says.
  await uploaded(f, top);
  assert.deepEqual([...readZip((await sentFile(f)).bytes).keys()].sort(), ["Common/Power.SchDoc", "Lamp/Lamp.PrjPcb", "Lamp/Main.SchDoc"]);
  // Moved in, as the fix says: found by its name.
  await fsp.rename(path.join(top, "Common", "Power.SchDoc"), path.join(root, "Power.SchDoc"));
  await uploaded(f, root);
  assert.deepEqual([...readZip((await sentFile(f)).bytes).keys()].sort(), ["Lamp.PrjPcb", "Main.SchDoc", "Power.SchDoc"]);
});

test("links: a sheet that is a link out of the folder is refused; a folder reached through a link is the folder it leads to", { skip: process.platform === "win32" && "symlinks need privileges on Windows" }, async () => {
  const f = await fake();
  const top = tmpDir();
  const root = path.join(top, "Lamp");
  await write(root, "Lamp.PrjPcb", prjpcb("Main.SchDoc", "Power.SchDoc"));
  await write(root, "Main.SchDoc", sheet(1));
  await write(top, "Common/Power.SchDoc", sheet(2));
  await fsp.symlink(path.join(top, "Common", "Power.SchDoc"), path.join(root, "Power.SchDoc"));
  const link = await refused(f, root);
  assert.equal(link.code, "unsafe_path");
  assert.match(link.error, /Power\.SchDoc is a link to a file outside the project's folder/);
  assert.equal(imports(f), 0, "nothing went");
  // The project's `..` goes up from where its folder really is, not from the link that reached it.
  const real = path.join(top, "real");
  await write(real, "Lamp/Lamp.PrjPcb", prjpcb("Main.SchDoc", "..\\Layout\\Lamp.PcbDoc"));
  await write(real, "Lamp/Main.SchDoc", sheet(1));
  await write(real, "Layout/Lamp.PcbDoc", sheet(9));
  const via = path.join(top, "via");
  await fsp.symlink(path.join(real, "Lamp"), via);
  for (const p of [path.join(via, "Lamp.PrjPcb"), via]) assert.equal((await uploaded(f, p)).uploaded.path, path.join(real, "Layout", "Lamp.PcbDoc"), p);
  assert.equal((await refused(f, path.join(via, "Main.SchDoc"))).code, "altium_schematic_only");
  // Two boards in a folder reached through a link, its project listing one by a path through `..`: the same file, so that one goes.
  const proj = path.join(top, "proj");
  await write(proj, "Boards.PrjPcb", prjpcb("..\\proj\\Boards\\A.PcbDoc"));
  await write(proj, "Boards/A.PcbDoc", sheet(9));
  await write(proj, "Boards/B.PcbDoc", sheet(8));
  const alias = path.join(top, "alias");
  await fsp.symlink(proj, alias);
  assert.equal((await uploaded(f, alias)).uploaded.path, path.join(alias, "Boards", "A.PcbDoc"));
});

test("two projects with sheets in one folder ask which, nothing sent; a .PrjPcb with neither board nor sheet here is refused", async () => {
  const f = await fake();
  const root = tmpDir();
  await write(root, "A/A.PrjPcb", prjpcb("Main.SchDoc"));
  await write(root, "A/Main.SchDoc", sheet(1));
  await write(root, "B/B.PrjPcb", prjpcb("Main.SchDoc"));
  await write(root, "B/Main.SchDoc", sheet(2));
  const which = await refused(f, root);
  assert.equal(which.code, "several_projects");
  assert.deepEqual(which.candidates, [path.join("A", "A.PrjPcb"), path.join("B", "B.PrjPcb")]);
  assert.match(which.fix, /\.PrjPcb (?:\(or \.PcbDoc\) )?of the project you mean/);
  // Each project's own folder, or its own sheet, is one design.
  const a = await designInFolder(path.join(root, "A"));
  assert.ok(a && "sheets" in a);
  assert.deepEqual(a.sheets.sheets, [path.join(root, "A", "Main.SchDoc")]);
  const b = await designAtFile(path.join(root, "B", "Main.SchDoc"));
  assert.ok(b && "sheets" in b);
  assert.equal(b.sheets.project, path.join(root, "B", "B.PrjPcb"));
  await write(root, "C/C.PrjPcb", prjpcb("PCB\\C.PcbDoc", "Notes.txt"));
  const none = await refused(f, path.join(root, "C", "C.PrjPcb"));
  assert.equal(none.code, "no_board");
  assert.match(none.error, /lists no schematic sheet \(\.SchDoc\), and no board \(\.PcbDoc\) found where it says or by name in its folder/);
  assert.equal(imports(f), 0);
});

test("a project file is read as the import reads it, or refused by name: too large, unreadable, or text the import would misread", async () => {
  const f = await fake();
  // Larger than any project file the import reads: refused before it is read, never taken for one that lists nothing.
  const big = tmpDir();
  await sized(big, "Big.PrjPcb", 4 * 1024 * 1024 + 1);
  await write(big, "Main.SchDoc", sheet(1));
  for (const p of [big, path.join(big, "Big.PrjPcb"), path.join(big, "Main.SchDoc")]) {
    const r = await refused(f, p);
    assert.equal(r.code, "project_file_unreadable", p);
    assert.match(r.error, /Big\.PrjPcb is 4\.2 MB, larger than any Altium project file HeyPCB reads \(4 MB\), so it was not read and nothing was sent\./);
    assert.equal(r.bytes, 4 * 1024 * 1024 + 1);
  }
  // Saved as UTF-8 with a name outside ASCII: the import, reading ANSI text, would not find that sheet.
  const utf8 = tmpDir();
  await write(utf8, "Lamp.PrjPcb", Buffer.from(prjpcb("Main.SchDoc", "Résumé.SchDoc"), "utf8"));
  await write(utf8, "Main.SchDoc", sheet(1));
  await write(utf8, "Résumé.SchDoc", sheet(2));
  const u = await refused(f, utf8);
  assert.equal(u.code, "project_file_unreadable");
  assert.match(u.error, /is saved as UTF-8 text, and HeyPCB's import reads an Altium project file as ANSI text, so it would not find this sheet: Résumé\.SchDoc\. Nothing was sent\./);
  assert.deepEqual(u.sheets, ["Résumé.SchDoc"]);
  // Saved as UTF-16: the import would see no sheet listed at all.
  const utf16 = tmpDir();
  await write(utf16, "Lamp.PrjPcb", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(prjpcb("Main.SchDoc"), "utf16le")]));
  await write(utf16, "Main.SchDoc", sheet(1));
  const w = await refused(f, utf16);
  assert.equal(w.code, "project_file_unreadable");
  assert.match(w.error, /is saved as UTF-16 text/);
  assert.equal(imports(f), 0, "nothing went");
  // ANSI text with an accented name, or UTF-8 whose names are all ASCII (a BOM included): read alike, so they go.
  const ansi = tmpDir();
  await write(ansi, "Säge.PrjPcb", Buffer.from(prjpcb("Säge.SchDoc"), "latin1"));
  await write(ansi, "Säge.SchDoc", sheet(1));
  assert.deepEqual((await uploaded(f, ansi)).uploaded.files, ["Säge.PrjPcb", "Säge.SchDoc"]);
  const bom = tmpDir();
  await write(bom, "Lamp.PrjPcb", Buffer.from("\ufeff" + prjpcb("Main.SchDoc"), "utf8"));
  await write(bom, "Main.SchDoc", sheet(1));
  assert.deepEqual((await uploaded(f, bom)).uploaded.files, ["Lamp.PrjPcb", "Main.SchDoc"]);
  // UTF-8 with an accent in a folder's name only: the import, missing the path, finds the sheet by its name, the same file, so it goes.
  const folder = tmpDir();
  await write(folder, "Lamp.PrjPcb", Buffer.from(prjpcb("Schémas\\Main.SchDoc"), "utf8"));
  await write(folder, "Schémas/Main.SchDoc", sheet(1));
  assert.deepEqual((await uploaded(f, folder)).uploaded.files, ["Lamp.PrjPcb", "Schémas/Main.SchDoc"]);
});

test("a folder beside the sheet's that cannot be read is named in a note, never refused: a project there may list the sheet", { skip: !lockable && "file modes do not lock out this user" }, async () => {
  const f = await fake();
  const top = tmpDir();
  await write(top, "lamp/Main.SchDoc", sheet(1));
  await fsp.mkdir(path.join(top, "Locked"));
  await fsp.chmod(path.join(top, "Locked"), 0o000);
  try {
    const out = await uploaded(f, path.join(top, "lamp", "Main.SchDoc"));
    assert.equal(out.uploaded.file, "Main.SchDoc");
    assert.equal(out.notes?.length, 1);
    assert.match(out.notes![0], /^HeyPCB could not read .*Locked \(EACCES\), so a project there that lists this sheet was not looked for\.$/);
  } finally {
    await fsp.chmod(path.join(top, "Locked"), 0o755);
  }
});

test("a project file that cannot be read is refused by name, never taken for one that lists nothing", { skip: !lockable && "file modes do not lock out this user" }, async () => {
  const f = await fake();
  const dir = tmpDir();
  await write(dir, "Locked.PrjPcb", prjpcb("Main.SchDoc"));
  await write(dir, "Main.SchDoc", sheet(1));
  await fsp.chmod(path.join(dir, "Locked.PrjPcb"), 0o000);
  try {
    const r = await refused(f, dir);
    assert.equal(r.code, "project_file_unreadable");
    assert.match(r.error, /could not read .*Locked\.PrjPcb \(EACCES\), so it cannot tell what this Altium project holds, and nothing was sent\./);
    assert.equal(imports(f), 0);
  } finally {
    await fsp.chmod(path.join(dir, "Locked.PrjPcb"), 0o644);
  }
});

test("a folder a search needs that cannot be read is refused by name, never taken for an empty one", { skip: !lockable && "file modes do not lock out this user" }, async () => {
  const f = await fake();
  const root = path.join(tmpDir(), "Lamp");
  await write(root, "Lamp.PrjPcb", prjpcb("Main.SchDoc", "PCB\\Lamp.PcbDoc"));
  await write(root, "Main.SchDoc", sheet(1));
  await write(root, "Locked/Lamp.PcbDoc", sheet(9));
  await fsp.chmod(path.join(root, "Locked"), 0o000);
  try {
    const folder = await refused(f, root);
    assert.equal(folder.code, "project_file_unreadable");
    assert.match(folder.error, /^HeyPCB could not read .*Locked \(EACCES\), in .*Lamp, so it could not tell which design it holds, and nothing was sent\.$/);
    for (const p of [path.join(root, "Lamp.PrjPcb"), path.join(root, "Main.SchDoc")]) {
      const r = await refused(f, p);
      assert.equal(r.code, "project_file_unreadable", p);
      assert.match(r.error, /could not read .*Locked \(EACCES\), in .*Lamp, so it could not tell where Lamp\.PrjPcb's board, Lamp\.PcbDoc, is, and nothing was sent\./, p);
    }
    assert.equal(imports(f), 0, "the sheets never went over a blank board");
  } finally {
    await fsp.chmod(path.join(root, "Locked"), 0o755);
  }
  // Readable again: the board in it is the project's, found by its name.
  assert.equal((await uploaded(f, path.join(root, "Lamp.PrjPcb"))).uploaded.path, path.join(root, "Locked", "Lamp.PcbDoc"));
});

test("a board the project lists that cannot be measured is refused by name, never taken for an empty one", async () => {
  const root = tmpDir();
  await write(root, "Lamp.PrjPcb", prjpcb("Main.SchDoc", "PCB\\Lamp.PcbDoc"));
  await write(root, "Main.SchDoc", sheet(1));
  await write(root, "PCB/Lamp.PcbDoc", sheet(9));
  const stat = fsp.stat;
  let seen = 0;
  // Found, then unreadable when measured (a file locked or moved in between).
  fsp.stat = (async (p: Parameters<typeof stat>[0], ...rest: unknown[]) => {
    if (path.basename(String(p)) === "Lamp.PcbDoc" && ++seen > 1) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    return (stat as (...a: unknown[]) => unknown)(p, ...rest);
  }) as typeof fsp.stat;
  try {
    await assert.rejects(designAtFile(path.join(root, "Main.SchDoc")), (e: unknown) => {
      assert.ok(e instanceof RefusalError);
      assert.equal(e.refusal.code, "project_file_unreadable");
      assert.match(e.refusal.error, /could not read .*Lamp\.PcbDoc \(EACCES\), the board Lamp\.PrjPcb lists, so nothing was sent\./);
      return true;
    });
  } finally {
    fsp.stat = stat;
  }
});

test("a name the Mac keeps decomposed is the name the project writes composed, and goes composed", async () => {
  const f = await fake();
  const dir = tmpDir();
  await write(dir, "Lamp.PrjPcb", Buffer.from(prjpcb("Résumé.SchDoc"), "latin1"));
  await write(dir, "Re\u0301sume\u0301.SchDoc", sheet(1));
  const out = await uploaded(f, dir);
  assert.deepEqual(out.uploaded.files, ["Lamp.PrjPcb", "Résumé.SchDoc"]);
  assert.deepEqual([...readZip((await sentFile(f)).bytes).keys()].sort(), ["Lamp.PrjPcb", "Résumé.SchDoc"]);
});

test("sizes are measured before anything is read: past what the import unpacks, refused with the move that clears it", async () => {
  const f = await fake();
  const huge = tmpDir();
  await write(huge, "Huge.PrjPcb", prjpcb("Main.SchDoc"));
  await sized(huge, "Main.SchDoc", 201 * 1024 * 1024);
  const r = await refused(f, huge);
  assert.equal(r.code, "project_too_large");
  assert.match(r.error, /add up to more than 200 MB, more than HeyPCB's import unpacks/);
  assert.match(r.fix, /These are the sheets Huge\.PrjPcb lists and the sheets their sheet symbols name, which the import reads together\. Ask the user to take large pictures out of the sheets in Altium/);
  assert.ok((r.totalBytes as number) > 200 * 1024 * 1024);
  const loose = path.join(tmpDir(), "Loose");
  await sized(loose, "A.SchDoc", 201 * 1024 * 1024);
  await write(loose, "B.SchDoc", sheet(1));
  const l = await refused(f, loose);
  assert.equal(l.code, "project_too_large");
  assert.match(l.fix, /move the sheets that are not part of this design out of the folder/);
  // One sheet named outright, over the server's 50 MB.
  assert.equal((await refused(f, path.join(loose, "A.SchDoc"))).code, "project_too_large");
  assert.equal(imports(f), 0);
});

type Preview = {
  dry_run: boolean;
  format: string;
  preview: { root: string; stem: string; files: Array<{ path: string; bytes: number }>; fileCount: number; bytes: number };
  notes?: string[];
  note: string;
};

/** upload_project's dry run of `p`, which must neither sign in nor send anything. */
async function previewed(t: TestContext, p: string) {
  const ctx = ctxFor("http://127.0.0.1:9/mcp");
  const bearer = t.mock.method(ctx.auth, "bearer", async () => {
    throw new Error("Preview must not authenticate");
  });
  const network = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Preview must not use the network");
  });
  try {
    const res = await uploadProject(ctx, { path: p, dry_run: true });
    assert.equal(bearer.mock.callCount(), 0);
    assert.equal(network.mock.callCount(), 0);
    return res;
  } finally {
    bearer.mock.restore();
    network.mock.restore();
  }
}

test("dry_run previews the sheets the upload sends: the same paths, as the upload spells them, and the same sizes", async (t) => {
  const f = await fake();
  const root = await sheetsProject();
  const res = await previewed(t, root);
  assert.equal(res.isError, undefined, JSON.stringify(res.structuredContent));
  const out = res.structuredContent as Preview;
  assert.equal(out.dry_run, true);
  assert.equal(out.format, "altium_schematic");
  assert.equal(out.preview.root, root);
  assert.equal(out.preview.stem, "Lamp");
  assert.deepEqual(out.preview.files, await Promise.all(LAMP_FILES.map(async (file) => ({ path: file, bytes: (await fsp.stat(path.join(root, ...file.split("/")))).size }))));
  assert.equal(out.preview.fileCount, LAMP_FILES.length);
  assert.equal(out.preview.bytes, out.preview.files.reduce((n, x) => n + x.bytes, 0));
  assert.match(out.note, /nothing was uploaded and no project was created/);
  assert.equal(imports(f), 0);
  const sent = await uploaded(f, root);
  assert.deepEqual(sent.uploaded.files, out.preview.files.map((x) => x.path), "what the upload then sends");
  assert.equal(sent.uploaded.bytes, out.preview.bytes);
  assert.deepEqual(out.notes, sent.notes);
  // A name the Mac keeps decomposed: previewed composed, as it goes.
  const dir = tmpDir();
  await write(dir, "Lamp.PrjPcb", Buffer.from(prjpcb("Résumé.SchDoc"), "latin1"));
  await write(dir, "Résumé.SchDoc", sheet(1));
  const composed = (await previewed(t, dir)).structuredContent as Preview;
  assert.deepEqual(composed.preview.files.map((x) => x.path), ["Lamp.PrjPcb", "Résumé.SchDoc"]);
  // A lone sheet: the one file, as it goes.
  const lone = path.join(tmpDir(), "Sensor");
  await write(lone, "Sensor.SchDoc", sheet(7));
  const one = (await previewed(t, path.join(lone, "Sensor.SchDoc"))).structuredContent as Preview;
  assert.deepEqual(one.preview, { root: lone, stem: "Sensor", files: [{ path: "Sensor.SchDoc", bytes: sheet(7).length }], fileCount: 1, bytes: sheet(7).length });
});

test("dry_run refuses what the upload refuses before it reads: a link out of the folder, past what the import unpacks, a sheet it cannot measure", async (t) => {
  const refusalOf = (res: Awaited<ReturnType<typeof uploadProject>>) => {
    assert.equal(res.isError, true, JSON.stringify(res.structuredContent));
    return res.structuredContent as { code: string; error: string; fix: string; [k: string]: unknown };
  };
  if (process.platform !== "win32") {
    const top = tmpDir();
    const root = path.join(top, "Lamp");
    await write(root, "Lamp.PrjPcb", prjpcb("Main.SchDoc", "Power.SchDoc"));
    await write(root, "Main.SchDoc", sheet(1));
    await write(top, "Common/Power.SchDoc", sheet(2));
    await fsp.symlink(path.join(top, "Common", "Power.SchDoc"), path.join(root, "Power.SchDoc"));
    const link = refusalOf(await previewed(t, root));
    assert.equal(link.code, "unsafe_path");
    assert.match(link.error, /Power\.SchDoc is a link to a file outside the project's folder/);
  }
  const huge = tmpDir();
  await write(huge, "Huge.PrjPcb", prjpcb("Main.SchDoc"));
  await sized(huge, "Main.SchDoc", 201 * 1024 * 1024);
  const big = refusalOf(await previewed(t, huge));
  assert.equal(big.code, "project_too_large");
  assert.match(big.error, /add up to more than 200 MB, more than HeyPCB's import unpacks/);
  assert.match(big.fix, /These are the sheets Huge\.PrjPcb lists/);
  // Over the zip's 50 MB unpacked and under the 200: previewed, saying the zip is measured only once it is built.
  const mid = tmpDir();
  await write(mid, "Mid.PrjPcb", prjpcb("Main.SchDoc"));
  await sized(mid, "Main.SchDoc", 60 * 1024 * 1024);
  const midOut = (await previewed(t, mid)).structuredContent as Preview;
  assert.equal(midOut.preview.bytes, 60 * 1024 * 1024 + prjpcb("Main.SchDoc").length);
  assert.ok(midOut.notes?.some((n) => /add up to 62\.9 MB unpacked\. HeyPCB takes at most 50 MB zipped, and the zip's size is known only once it is built/.test(n)), JSON.stringify(midOut.notes));
  // Found, then unreadable when measured (a file locked or moved in between): refused by name, never counted as 0 bytes.
  const root = tmpDir();
  await write(root, "Lamp.PrjPcb", prjpcb("Main.SchDoc"));
  await write(root, "Main.SchDoc", sheet(1));
  const stat = fsp.stat;
  let seen = 0;
  let failAt = Infinity;
  fsp.stat = (async (p: Parameters<typeof stat>[0], ...rest: unknown[]) => {
    if (path.basename(String(p)) === "Main.SchDoc" && ++seen >= failAt) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    return (stat as (...a: unknown[]) => unknown)(p, ...rest);
  }) as typeof fsp.stat;
  try {
    // Counted once, then the last measure fails: the preview's, after the sheet was found.
    assert.equal((await previewed(t, root)).isError, undefined);
    failAt = seen + seen;
    const unreadable = refusalOf(await previewed(t, root));
    assert.equal(unreadable.code, "project_file_unreadable");
    assert.equal(unreadable.error, "HeyPCB could not read Main.SchDoc (EACCES).");
    assert.equal(unreadable.path, "Main.SchDoc");
  } finally {
    fsp.stat = stat;
  }
});

test("the sheets a listed sheet's sheet symbols name go with it, though the project does not list them; a name in a note does not", async () => {
  const f = await fake();
  const root = path.join(tmpDir(), "Amp");
  await write(root, "Amp.PrjPcb", prjpcb("Main.SchDoc"));
  await write(root, "Main.SchDoc", parentSheet(1, ["Child.SchDoc", "Power"], "see Unrelated.SchDoc"));
  await write(root, "Child.SchDoc", parentSheet(2, ["Sub\\GrandChild.SchDoc"]));
  await write(root, "Sub/GrandChild.SchDoc", sheet(3));
  // Named without its extension, as a sheet symbol may: the import reads it as Power.SchDoc.
  await write(root, "Power.SchDoc", sheet(7));
  await write(root, "Unrelated.SchDoc", sheet(4));
  // A sheet of the child's name deeper down: the one at the path the sheet symbol gives goes, as the import finds it.
  await write(root, "Old/Child.SchDoc", sheet(5));
  const out = await uploaded(f, root);
  assert.deepEqual(out.uploaded.files, ["Amp.PrjPcb", "Main.SchDoc", "Child.SchDoc", "Power.SchDoc", "Sub/GrandChild.SchDoc"]);
  assert.deepEqual(out.notes, [
    "Child.SchDoc, Power.SchDoc and GrandChild.SchDoc went too, though Amp.PrjPcb does not list them: sheet symbols in its sheets name them, and the import reads a sheet's child sheets.",
  ]);
  // An ASCII sheet keeps its records as lines, and a name outside ANSI in its UTF-8 copy.
  const ascii = path.join(tmpDir(), "Ascii");
  await write(ascii, "Top.PrjPcb", prjpcb("Top.SchDoc"));
  const top = new SchSheet();
  top.part("R1", "Part1");
  top.sheetSymbol("??.SchDoc", "電源.SchDoc");
  await write(ascii, "Top.SchDoc", top.ascii());
  await write(ascii, "電源.SchDoc", sheet(6));
  const a = await uploaded(f, ascii);
  assert.deepEqual(a.uploaded.files, ["Top.PrjPcb", "Top.SchDoc", "電源.SchDoc"]);
  assert.deepEqual(a.notes, ["電源.SchDoc went too, though Top.PrjPcb does not list it: a sheet symbol in its sheets names it, and the import reads a sheet's child sheets."]);
});

test("a child sheet that is not here, or lies outside the folder, stops the upload by name before anything is sent", async () => {
  const f = await fake();
  const top = tmpDir();
  const root = path.join(top, "Amp");
  await write(root, "Amp.PrjPcb", prjpcb("Main.SchDoc"));
  await write(root, "Main.SchDoc", parentSheet(1, ["Missing.SchDoc"]));
  for (const p of [root, path.join(root, "Amp.PrjPcb"), path.join(root, "Main.SchDoc")]) {
    const r = await refused(f, p);
    assert.equal(r.code, "import_incomplete_schematic", p);
    assert.match(r.error, /^A sheet symbol in Amp\.PrjPcb's sheets names a sheet found neither where it says nor by name in .*Amp: Missing\.SchDoc\. HeyPCB imports an Altium design only whole, so nothing was sent\.$/);
    assert.deepEqual(r.missing, ["Missing.SchDoc"]);
  }
  // One that names no file at all.
  const blank = new SchSheet();
  blank.sheetSymbol("");
  await write(root, "Main.SchDoc", blank.binary());
  assert.deepEqual((await refused(f, root)).missing, ["(a sheet symbol in Main.SchDoc)"]);
  // Outside the folder, with a copy of its name inside: the copy is never taken for it.
  await write(root, "Main.SchDoc", parentSheet(1, ["..\\Common\\Child.SchDoc"]));
  await write(top, "Common/Child.SchDoc", sheet(2));
  await write(root, "Old/Child.SchDoc", sheet(3));
  const out = await refused(f, root);
  assert.equal(out.code, "unsafe_path");
  assert.match(out.error, /Child\.SchDoc, a sheet a sheet symbol in Amp\.PrjPcb's sheets names, is outside .*Amp, and an upload holds only that folder, so nothing was sent\./);
  // A top sheet no project lists, its child not beside it: refused the same way.
  const lone = path.join(tmpDir(), "Top");
  await write(lone, "Top.SchDoc", parentSheet(1, ["Child.SchDoc"]));
  const t = await refused(f, path.join(lone, "Top.SchDoc"));
  assert.equal(t.code, "import_incomplete_schematic");
  assert.match(t.error, /^A sheet symbol in Top\.SchDoc names a sheet found neither where it says nor by name in /);
  assert.equal(imports(f), 0);
});

test("a top sheet no project lists goes zipped with the sheets its sheet symbols name, and no other", async () => {
  const f = await fake();
  const dir = path.join(tmpDir(), "Sensor");
  await write(dir, "Top.SchDoc", parentSheet(1, ["Child.SchDoc"]));
  await write(dir, "Child.SchDoc", sheet(2));
  await write(dir, "Other.SchDoc", sheet(3));
  const out = await uploaded(f, path.join(dir, "Top.SchDoc"));
  assert.deepEqual(out.uploaded.files, ["Top.SchDoc", "Child.SchDoc"]);
  assert.equal(out.uploaded.root, dir);
  assert.deepEqual(out.notes, ["Top.SchDoc's sheet symbols name Child.SchDoc: it went with it, zipped, as the import reads a sheet with its child sheets."]);
  const sent = await sentFile(f);
  assert.equal(sent.file.name, "Top.zip");
  assert.equal(sent.name, "Top", "the top sheet's name");
  assert.deepEqual([...readZip(sent.bytes).keys()].sort(), ["Child.SchDoc", "Top.SchDoc"]);
  // The child, named alone, names no sheet: it goes as it is.
  assert.equal((await uploaded(f, path.join(dir, "Child.SchDoc"))).uploaded.file, "Child.SchDoc");
});

test("a search counts the folders it enters, never the files: a folder of more folders than it enters is refused by name, never decided from part of it", async () => {
  const f = await fake();
  const repo = path.join(tmpDir(), "repo");
  await write(repo, "docs/Example.SchDoc", sheet(1));
  await fsp.mkdir(path.join(repo, "firmware"), { recursive: true });
  for (let i = 0; i < 5100; i += 300) {
    await Promise.all(Array.from({ length: Math.min(300, 5100 - i) }, (_, j) => fsp.writeFile(path.join(repo, "firmware", `f${i + j}.c`), "")));
  }
  await write(repo, "hardware/Lamp.PrjPcb", prjpcb("Main.SchDoc"));
  await write(repo, "hardware/Main.SchDoc", sheet(2));
  // 5,100 files in one folder are read whole: the repository's one project goes.
  const whole = await uploaded(f, repo);
  assert.deepEqual(whole.uploaded.files, ["Lamp.PrjPcb", "Main.SchDoc"]);
  assert.equal(whole.uploaded.root, path.join(repo, "hardware"));
  // More folders than a search enters: refused, never the stray sheet or the project found before the cut.
  await folders(path.join(repo, "build"), 5001);
  const r = await refused(f, repo);
  assert.equal(r.code, "folder_too_large");
  assert.match(r.error, /holds more folders than HeyPCB searches \(5,000\), so it could not tell which design it holds, and nothing was sent\./);
  assert.match(r.fix, /the design's own folder/);
  // A project whose board is not where it says, its folder past a search: where the board is goes untold, so nothing goes.
  await write(repo, "Big.PrjPcb", prjpcb("hardware\\Main.SchDoc", "PCB\\Lamp.PcbDoc"));
  const b = await refused(f, path.join(repo, "Big.PrjPcb"));
  assert.equal(b.code, "folder_too_large");
  assert.match(b.error, /so it could not tell where Big\.PrjPcb's board, Lamp\.PcbDoc, is, and nothing was sent\./);
  assert.equal(imports(f), 1, "only the first upload went");
  // The design's own folder goes.
  assert.deepEqual((await uploaded(f, path.join(repo, "hardware"))).uploaded.files, ["Lamp.PrjPcb", "Main.SchDoc"]);
});

test("a document listed by its absolute path, as Altium lists one on another drive, is looked for there; a network path never is", async () => {
  const f = await fake();
  const top = tmpDir();
  const lamp = path.join(top, "Lamp");
  await write(top, "Layout/Lamp.PcbDoc", sheet(9));
  await write(lamp, "Lamp.PrjPcb", prjpcb("Main.SchDoc", path.join(top, "Layout", "Lamp.PcbDoc")));
  await write(lamp, "Main.SchDoc", sheet(1));
  assert.equal((await uploaded(f, path.join(lamp, "Lamp.PrjPcb"))).uploaded.path, path.join(top, "Layout", "Lamp.PcbDoc"));
  assert.equal((await refused(f, path.join(lamp, "Main.SchDoc"))).code, "altium_schematic_only");
  // A sheet listed so, outside the folder the upload holds: refused as outside it, not taken for missing.
  await write(lamp, "Lamp.PrjPcb", prjpcb("Main.SchDoc", path.join(top, "Common", "Power.SchDoc")));
  await write(top, "Common/Power.SchDoc", sheet(2));
  assert.equal((await refused(f, lamp)).code, "unsafe_path");
  assert.equal(imports(f), 1);
  // A network or device path a downloaded project names: looking would sign in to that computer, so nothing is looked at.
  const readdir = fsp.readdir;
  const listed: string[] = [];
  fsp.readdir = ((p: Parameters<typeof readdir>[0], ...rest: unknown[]) => {
    listed.push(String(p));
    return (readdir as (...a: unknown[]) => unknown)(p, ...rest);
  }) as typeof fsp.readdir;
  try {
    for (const unc of ["//server/share/Lamp.PcbDoc", "//?/C:/Lamp/Main.SchDoc", "//./pipe/x"]) assert.equal(await onDisk(lamp, unc), null, unc);
  } finally {
    fsp.readdir = readdir;
  }
  assert.deepEqual(listed, [], "no folder listed");
  // Listed so, the board is then looked for by its name in the project's folder, as any board not where its project says.
  await write(lamp, "Lamp.PrjPcb", prjpcb("Main.SchDoc", "\\\\server\\share\\PCB\\Lamp.PcbDoc"));
  await write(lamp, "PCB/Lamp.PcbDoc", sheet(9));
  assert.equal((await uploaded(f, path.join(lamp, "Lamp.PrjPcb"))).uploaded.path, path.join(lamp, "PCB", "Lamp.PcbDoc"));
});

test("a board over 50 MB, which no call imports, does not hold back its project's sheets: one of them named outright brings them", async () => {
  const f = await fake();
  const root = path.join(tmpDir(), "Lamp");
  await write(root, "Lamp.PrjPcb", prjpcb("Main.SchDoc", "Power.SchDoc", "PCB\\Lamp.PcbDoc"));
  await write(root, "Main.SchDoc", sheet(1));
  await write(root, "Power.SchDoc", sheet(2));
  await sized(root, "PCB/Lamp.PcbDoc", 51 * 1024 * 1024);
  for (const p of [root, path.join(root, "Lamp.PrjPcb")]) {
    const r = await refused(f, p);
    assert.equal(r.code, "project_too_large", p);
    assert.match(r.fix, /call upload_project with one of its sheets \(\.SchDoc\): its sheets then come in, over a new blank board/, p);
  }
  const out = await uploaded(f, path.join(root, "Main.SchDoc"));
  assert.deepEqual(out.uploaded.files, ["Lamp.PrjPcb", "Main.SchDoc", "Power.SchDoc"]);
  assert.equal(
    out.notes!.at(-1),
    "Lamp.PrjPcb's board, PCB/Lamp.PcbDoc, is 53.5 MB, more than the 50 MB HeyPCB takes, so the project's sheets came in without it, over a new blank board."
  );
  assert.equal(imports(f), 1);
});

test("the tool's words say Altium sheets import (open_kicad_project's are in upload-board.test.ts)", () => {
  const upload = LOCAL_TOOLS.find((t) => t.name === "upload_project")!;
  assert.doesNotMatch(upload.description!, /does not convert|only the board/);
  assert.match(upload.description!, /Altium sheets come in as a schematic-only project/);
  assert.match(upload.description!, /the sheets their sheet symbols name/);
  assert.match(upload.description!, /a folder with no project sends every \.SchDoc in it, read as one design/);
  assert.match(String((upload.inputSchema.properties as Record<string, { description: string }>).path.description), /\.SchDoc/);
});
