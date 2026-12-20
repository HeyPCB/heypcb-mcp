/**
 * save_export: where it may write (judged on the real path), the file name
 * from the server made safe, never overwriting unless asked, the atomic
 * write, and the API's refusals passed through.
 */
import { test, after, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Auth } from "../src/auth.ts";
import { CredentialStore } from "../src/credentials.ts";
import { dispositionName, projectId, saveExport } from "../src/local-tools.ts";
import { resolveTargetDir, safeFileName, writeAtomic } from "../src/safe-path.ts";
import { RefusalError } from "../src/refusal.ts";
import { startFakeHeypcb } from "./fake-heypcb.ts";
import { configFor, TEST_KEY, tmpDir } from "./helpers.ts";

const closers: Array<() => Promise<void>> = [];
const body = async function* () { yield Buffer.from("new export"); };

/** Contents that all wait until `count` of them have started, so their writes reach publication together. */
function together(count: number) {
  let arrived = 0;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { release = resolve; });
  return async function* (text: string) {
    if (++arrived === count) release();
    await ready;
    yield Buffer.from(text);
  };
}

/** `link` answers as on a filesystem with no hard links (exFAT and FAT32 on macOS answer ENOTSUP). */
function noHardLinks(t: TestContext, code = "ENOTSUP") {
  return t.mock.method(fsp, "link", async () => { throw Object.assign(new Error("hard links not supported"), { code }); });
}

test("an occupied directory name receives a numbered export", async () => {
  const dir = tmpDir();
  await fsp.mkdir(path.join(dir, "board.zip"));
  const saved = await writeAtomic(dir, "board.zip", body(), false);
  assert.equal(path.basename(saved.path), "board-2.zip");
  assert.equal(await fsp.readFile(saved.path, "utf8"), "new export");
  assert.ok((await fsp.stat(path.join(dir, "board.zip"))).isDirectory());
});

test("failed exclusive publication preserves existing exports and removes temporary files", async (t) => {
  const dir = tmpDir();
  await fsp.writeFile(path.join(dir, "board.zip"), "existing");
  // EIO is a failing disk, not a filesystem without hard links: no fallback, a refusal.
  t.mock.method(fsp, "link", async () => { throw Object.assign(new Error("i/o error"), { code: "EIO" }); });
  await refusedWith(writeAtomic(dir, "board.zip", body(), false), "export_publish_failed");
  assert.equal(await fsp.readFile(path.join(dir, "board.zip"), "utf8"), "existing");
  assert.deepEqual(await fsp.readdir(dir), ["board.zip"]);
});

test("a folder without hard links gets the next numbered name by an exclusive claim, never over an existing export", async (t) => {
  for (const code of ["ENOTSUP", "EOPNOTSUPP", "EPERM", "ENOSYS", "EISDIR"]) {
    const dir = tmpDir();
    await fsp.writeFile(path.join(dir, "board.zip"), "existing");
    const link = noHardLinks(t, code);
    const saved = await writeAtomic(dir, "board.zip", body(), false);
    assert.equal(link.mock.callCount(), 1, `${code}: after one refusal, link is not tried again`);
    link.mock.restore();
    assert.equal(path.basename(saved.path), "board-2.zip", code);
    assert.equal(saved.cleanupWarning, undefined, code);
    assert.equal(await fsp.readFile(saved.path, "utf8"), "new export", code);
    assert.equal(await fsp.readFile(path.join(dir, "board.zip"), "utf8"), "existing", code);
    assert.deepEqual((await fsp.readdir(dir)).sort(), ["board-2.zip", "board.zip"], `${code}: no temporary file or empty claim is left`);
  }
});

test("two exports at once on a folder without hard links each keep their own file", { timeout: 10_000 }, async (t) => {
  const dir = tmpDir();
  noHardLinks(t);
  // Hold the first rename until the other writer reaches its own: the second
  // writer then finds only the first one's empty claim at board.zip, the
  // moment a name chosen before publication would have been reused.
  const rename = fsp.rename;
  let renames = 0;
  let secondArrived!: () => void;
  const second = new Promise<void>((resolve) => { secondArrived = resolve; });
  t.mock.method(fsp, "rename", async (from: string, to: string) => {
    if (++renames === 1) await second;
    else secondArrived();
    return rename(from, to);
  });
  const content = together(2);
  const saved = await Promise.all([
    writeAtomic(dir, "board.zip", content("first"), false),
    writeAtomic(dir, "board.zip", content("second"), false),
  ]);
  assert.equal(renames, 2);
  assert.deepEqual(saved.map((s) => path.basename(s.path)).sort(), ["board-2.zip", "board.zip"]);
  assert.equal(await fsp.readFile(saved[0].path, "utf8"), "first");
  assert.equal(await fsp.readFile(saved[1].path, "utf8"), "second");
  assert.deepEqual((await fsp.readdir(dir)).sort(), ["board-2.zip", "board.zip"]);
});

test("a failed rename over the claim takes the empty claim back and keeps existing exports", async (t) => {
  const dir = tmpDir();
  await fsp.writeFile(path.join(dir, "board.zip"), "existing");
  noHardLinks(t);
  const rename = t.mock.method(fsp, "rename", async () => { throw Object.assign(new Error("busy"), { code: "EBUSY" }); });
  await refusedWith(writeAtomic(dir, "board.zip", body(), false), "export_publish_failed");
  assert.equal(rename.mock.callCount(), 5, "a busy rename is tried four more times before the refusal");
  assert.equal(await fsp.readFile(path.join(dir, "board.zip"), "utf8"), "existing");
  assert.deepEqual(await fsp.readdir(dir), ["board.zip"], "neither the temporary file nor the empty board-2.zip claim is left");
});

test("a rename a scanner holds up for a moment still saves the export", async (t) => {
  const dir = tmpDir();
  noHardLinks(t);
  const rename = fsp.rename;
  let calls = 0;
  t.mock.method(fsp, "rename", async (from: string, to: string) => {
    if (++calls <= 2) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    return rename(from, to);
  });
  const saved = await writeAtomic(dir, "board.zip", body(), false);
  assert.equal(calls, 3);
  assert.equal(path.basename(saved.path), "board.zip");
  assert.equal(await fsp.readFile(saved.path, "utf8"), "new export");
  assert.deepEqual(await fsp.readdir(dir), ["board.zip"]);
});

test("a rename that lands but answers an error is reported as the save it is", async (t) => {
  const dir = tmpDir();
  noHardLinks(t);
  const rename = fsp.rename;
  t.mock.method(fsp, "rename", async (from: string, to: string) => {
    await rename(from, to);
    throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT" });
  });
  const saved = await writeAtomic(dir, "board.zip", body(), false);
  assert.equal(path.basename(saved.path), "board.zip");
  assert.equal(await fsp.readFile(saved.path, "utf8"), "new export");
  assert.deepEqual(await fsp.readdir(dir), ["board.zip"]);
});

test("exhausted filename candidates refuse without leaving a temporary export", async (t) => {
  const dir = tmpDir();
  let attempts = 0;
  t.mock.method(fsp, "link", async () => { attempts++; throw Object.assign(new Error("exists"), { code: "EEXIST" }); });
  await refusedWith(writeAtomic(dir, "board.zip", body(), false), "too_many_copies");
  assert.equal(attempts, 999);
  assert.deepEqual(await fsp.readdir(dir), []);
});

test("cleanup failure reports successful publication with a warning", async (t) => {
  const dir = tmpDir();
  const mock = t.mock.method(fsp, "rm", async () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); });
  const saved = await writeAtomic(dir, "board.zip", body(), false);
  mock.mock.restore();
  assert.equal(await fsp.readFile(saved.path, "utf8"), "new export");
  assert.match(saved.cleanupWarning!, /saved successfully/);
  const temporary = (await fsp.readdir(dir)).filter((name) => name.endsWith(".part"));
  assert.equal(temporary.length, 1);
  await fsp.rm(path.join(dir, temporary[0]));
});

test("independent processes preserve exports targeting the same filename", async () => {
  const dir = tmpDir();
  const moduleUrl = new URL("../src/safe-path.js", import.meta.url).href;
  const script = `import { writeAtomic } from ${JSON.stringify(moduleUrl)}; const result = await writeAtomic(process.argv[1], "board.zip", (async function*(){ yield Buffer.from(process.argv[2]); })(), false); console.log(JSON.stringify(result));`;
  const run = promisify(execFile);
  const results = await Promise.all(["first", "second"].map((text) => run(process.execPath, ["--input-type=module", "--eval", script, dir, text])));
  const paths = results.map((result) => JSON.parse(result.stdout).path as string);
  assert.equal(new Set(paths).size, 2);
  assert.deepEqual((await Promise.all(paths.map((file) => fsp.readFile(file, "utf8")))).sort(), ["first", "second"]);
  assert.deepEqual((await fsp.readdir(dir)).sort(), ["board-2.zip", "board.zip"]);
});

test("concurrent save_export calls return separate complete downloads, with hard links or without", async (t) => {
  for (const hardLinks of [true, false]) {
    const { ctx, home } = await exportFake({ status: 200, headers: {
      "content-type": "application/zip",
      "content-disposition": 'attachment; filename="board.zip"',
    }, body: Buffer.from("downloaded export") });
    const link = hardLinks ? null : noHardLinks(t);
    const results = await Promise.all([1, 2].map(() => saveExport(ctx, {
      project: "prj_1", kind: "kicad", dir: path.join(home, "downloads"),
    })));
    link?.mock.restore();
    for (const result of results) assert.equal(result.isError, undefined, JSON.stringify(result.structuredContent));
    const paths = results.map((result) => (result.structuredContent as { path: string }).path);
    assert.equal(new Set(paths).size, 2);
    for (const file of paths) assert.equal(await fsp.readFile(file, "utf8"), "downloaded export");
    assert.deepEqual((await fsp.readdir(path.join(home, "downloads"))).sort(), ["board-2.zip", "board.zip"], `hard links: ${hardLinks}`);
  }
});
test("concurrent export publication preserves both completed files", async () => {
  const dir = tmpDir();
  const content = together(2);
  const saved = await Promise.all([
    writeAtomic(dir, "board.zip", content("first"), false),
    writeAtomic(dir, "board.zip", content("second"), false),
  ]);
  assert.deepEqual(saved.map((s) => path.basename(s.path)).sort(), ["board-2.zip", "board.zip"]);
  assert.deepEqual((await Promise.all(saved.map((s) => fsp.readFile(s.path, "utf8")))).sort(), ["first", "second"]);
  assert.deepEqual((await fsp.readdir(dir)).sort(), ["board-2.zip", "board.zip"]);
});
after(async () => {
  for (const c of closers) await c();
});

function layout() {
  const base = tmpDir();
  return { base, home: path.join(base, "home"), outside: path.join(base, "outside") };
}

async function refusedWith(p: Promise<unknown>, code: string) {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof RefusalError, String(e));
    assert.equal(e.refusal.code, code, e.refusal.error);
    assert.ok(e.refusal.fix.length > 0);
    return true;
  });
}

test("secret folders are refused when only the letter case differs on a case-insensitive system", async () => {
  const { home } = layout();
  await fsp.mkdir(home, { recursive: true });
  await refusedWith(resolveTargetDir(path.join(home, ".SSH", "out"), { home, platform: "darwin" }), "protected_dir");
  await refusedWith(resolveTargetDir(path.join(home, ".Config", "HeyPCB", "out"), { home, platform: "darwin" }), "protected_dir");
  await refusedWith(resolveTargetDir(path.join(home, "library", "Keychains"), { home, platform: "darwin" }), "protected_dir");
  await refusedWith(resolveTargetDir(path.join(home, "custom-config", "sub"), { home, platform: "darwin", protectedDirs: [path.join(home, "Custom-Config")] }), "protected_dir");
  const allowed = await resolveTargetDir(path.join(home, ".SSH", "out"), { home, platform: "linux" });
  assert.equal(allowed, path.join(home, ".SSH", "out"));
});

test("inside home: a missing folder is created; outside home: only an existing, writable one", async () => {
  const { home, outside } = layout();
  await fsp.mkdir(home, { recursive: true });
  const made = await resolveTargetDir("~/exports/rev-a", { home });
  assert.equal(made, path.join(home, "exports", "rev-a"));
  assert.ok((await fsp.stat(made)).isDirectory());
  await refusedWith(resolveTargetDir(path.join(outside, "new"), { home }), "outside_home_missing");
  await fsp.mkdir(outside, { recursive: true });
  assert.equal(await resolveTargetDir(outside, { home }), outside);
});

test("inside the folder the server runs in, a missing folder is created too; a disk's top is no such folder", async (t) => {
  const { home, outside } = layout();
  const work = path.join(outside, "L1");
  await fsp.mkdir(home, { recursive: true });
  await fsp.mkdir(work, { recursive: true });
  // The benchmark's dir: two missing levels under the agent's own folder, outside home.
  const made = await resolveTargetDir(path.join(work, "out", "kicad"), { home, cwd: work });
  assert.equal(made, path.join(work, "out", "kicad"));
  assert.ok((await fsp.stat(made)).isDirectory());
  assert.equal(await resolveTargetDir("rel/sub", { home, cwd: work }), path.join(work, "rel", "sub"), "a relative dir starts there");
  // Checked without making: the real path it would be, and nothing on disk.
  assert.equal(await resolveTargetDir(path.join(work, "later", "x"), { home, cwd: work, make: false }), path.join(work, "later", "x"));
  assert.equal(await fsp.stat(path.join(work, "later")).then(() => true, () => false), false);
  // Beside it, outside home: today's rule, and the fix names both places.
  await refusedWith(resolveTargetDir(path.join(outside, "L2", "out"), { home, cwd: work }), "outside_home_missing");
  await assert.rejects(resolveTargetDir(path.join(outside, "L2", "out"), { home, cwd: work }), (e: unknown) => e instanceof RefusalError && e.refusal.fix.includes(work));
  // A server started at the disk's top gives no folder: the rule stays home's alone.
  await refusedWith(resolveTargetDir(path.join(outside, "L3", "out"), { home, cwd: path.parse(outside).root }), "outside_home_missing");
  // The folders that hold secrets are refused there as anywhere.
  await refusedWith(resolveTargetDir(path.join(work, "signin", "x"), { home, cwd: work, protectedDirs: [path.join(work, "signin")] }), "protected_dir");
  if (process.platform === "win32") return t.skip("symlinks need privileges on Windows");
  // A link in the working folder that leads elsewhere is judged where it leads: an existing writable folder is fine, a missing one is not made.
  const away = path.join(outside, "away");
  await fsp.mkdir(away);
  await fsp.symlink(away, path.join(work, "link"));
  assert.equal(await resolveTargetDir(path.join(work, "link"), { home, cwd: work }), away);
  await refusedWith(resolveTargetDir(path.join(work, "link", "new"), { home, cwd: work }), "outside_home_missing");
  assert.equal(await fsp.stat(path.join(away, "new")).then(() => true, () => false), false);
});

test("no link is followed out of the home folder, and secret folders are refused", async (t) => {
  if (process.platform === "win32") return t.skip("symlinks need privileges on Windows");
  const { home, outside } = layout();
  await fsp.mkdir(home, { recursive: true });
  await fsp.mkdir(outside, { recursive: true });
  await fsp.symlink(outside, path.join(home, "escape"));
  await refusedWith(resolveTargetDir("~/escape", { home }), "symlink_escape");
  await refusedWith(resolveTargetDir("~/escape/deeper", { home }), "symlink_escape");
  await refusedWith(resolveTargetDir("~/.ssh", { home }), "protected_dir");
  await refusedWith(resolveTargetDir("~/.config/heypcb", { home }), "protected_dir");
  await fsp.mkdir(path.join(home, "custom-config"), { recursive: true });
  await refusedWith(resolveTargetDir("~/custom-config/sub", { home, protectedDirs: [path.join(home, "custom-config")] }), "protected_dir");
  // A link that stays inside home is fine: the bytes land inside home.
  await fsp.mkdir(path.join(home, "real"), { recursive: true });
  await fsp.symlink(path.join(home, "real"), path.join(home, "alias"));
  assert.equal(await resolveTargetDir("~/alias", { home }), path.join(home, "real"));
  await fsp.writeFile(path.join(home, "file.txt"), "x");
  await refusedWith(resolveTargetDir("~/file.txt", { home }), "not_a_folder");
  await refusedWith(resolveTargetDir("", { home }), "bad_dir");
});

test("a read-only folder outside home is refused", async (t) => {
  if (process.platform === "win32" || process.getuid?.() === 0) return t.skip("POSIX permissions, not as root");
  const { home, outside } = layout();
  await fsp.mkdir(home, { recursive: true });
  await fsp.mkdir(outside, { recursive: true, mode: 0o555 });
  await fsp.chmod(outside, 0o555);
  try {
    await refusedWith(resolveTargetDir(outside, { home }), "not_writable");
  } finally {
    await fsp.chmod(outside, 0o755);
  }
});

test("the server's file name is reduced to one safe name", () => {
  assert.equal(safeFileName("../../evil.zip", "f.zip"), "evil.zip");
  assert.equal(safeFileName("..\\..\\evil.zip", "f.zip"), "evil.zip");
  assert.equal(safeFileName(".bashrc", "f.zip"), "bashrc");
  assert.equal(safeFileName("a‮cod.zip", "f.zip"), "acod.zip");
  assert.equal(safeFileName("", "f.zip"), "f.zip");
  assert.equal(safeFileName("..", "f.zip"), "f.zip");
  assert.equal(safeFileName("CON.txt", "f.zip"), "_CON.txt");
  assert.equal(dispositionName('attachment; filename="led blinker-gerbers.zip"'), "led blinker-gerbers.zip");
  assert.equal(dispositionName("attachment; filename*=UTF-8''r%C3%A9v%20A.zip; filename=\"rev A.zip\""), "rév A.zip");
  assert.equal(dispositionName("attachment; filename=plain.csv"), "plain.csv");
  assert.equal(dispositionName(null), null);
  assert.equal(projectId("prj_123"), "prj_123");
  assert.equal(projectId("https://heypcb.ai/p/prj_123?tab=pcb"), "prj_123");
  assert.equal(projectId("../etc"), null);
});

test("project links reject malformed escapes while preserving valid project IDs", () => {
  for (const [input, expected] of [
    ["https://heypcb.ai/p/%", null],
    ["https://heypcb.ai/p/%2", null],
    ["https://heypcb.ai/p/%GG", null],
    ["https://heypcb.ai/p/%E0%A4%A", null],
    ["https://heypcb.ai/p/%FF", null],
    ["https://heypcb.ai/p/%ED%A0%80", null],
    ["prj_123", "prj_123"],
    ["  prj_123  ", "prj_123"],
    ["https://heypcb.ai/p/prj%5F123", "prj_123"],
    ["https://heypcb.ai/p/prj%2D123%2Erev", "prj-123.rev"],
    ["https://heypcb.ai/p/prj_123?tab=pcb#view", "prj_123"],
    ["https://heypcb.ai/p/prj%5F123?tab=pcb#view", "prj_123"],
    ["https://heypcb.ai/p/prj%2F123", null],
    ["https://heypcb.ai/p/%25", null],
    ["https://heypcb.ai/p/%E6%9D%BF", null],
    ["../etc", null],
    ["", null],
    [null, null],
    [123, null],
  ] as const) assert.equal(projectId(input), expected, JSON.stringify(input));
});

async function exportFake(answer?: { status: number; headers: Record<string, string>; body: Buffer | string }) {
  const fake = await startFakeHeypcb({ acceptTokens: new Set([TEST_KEY]), exportAnswer: answer });
  closers.push(fake.close);
  const config = configFor(fake.mcpUrl, { HEYPCB_API_KEY: TEST_KEY });
  const { home } = layout();
  await fsp.mkdir(home, { recursive: true });
  return { fake, home, ctx: { config, auth: new Auth(config, new CredentialStore(path.join(tmpDir(), "c.json"))), home } };
}

test("save_export refuses malformed project links before requests or directory creation", async () => {
  const { ctx, home, fake } = await exportFake();
  const dir = path.join(home, "not-created");
  for (const suffix of ["%", "%2", "%GG", "%E0%A4%A", "%FF", "%ED%A0%80"]) {
    const res = await saveExport(ctx, { project: `https://heypcb.ai/p/${suffix}`, kind: "gerbers", dir });
    assert.equal(res.isError, true);
    const out = res.structuredContent as { ok: boolean; code: string; fix: string };
    assert.equal(out.ok, false);
    assert.equal(out.code, "bad_project");
    assert.ok(out.fix.length > 0);
  }
  assert.equal(fake.requests.length, 0, "invalid project links send no requests");
  await assert.rejects(fsp.stat(dir), { code: "ENOENT" });
  assert.deepEqual(await fsp.readdir(home), [], "argument validation leaves the destination unchanged");
});

test("oversized export names fit 200 UTF-8 bytes without splitting graphemes or repeating extensions", () => {
  for (const [raw, expected] of [
    ["a".repeat(196) + ".zip", "a".repeat(196) + ".zip"],
    ["a".repeat(197) + ".zip", "a".repeat(196) + ".zip"],
    ["板".repeat(150) + ".zip", "板".repeat(65) + ".zip"],
    ["😀".repeat(120) + ".zip", "😀".repeat(49) + ".zip"],
    ["e\u0301".repeat(80) + ".zip", "e\u0301".repeat(65) + ".zip"],
    ["a" + "e\u0301".repeat(80) + ".zip", "a" + "e\u0301".repeat(65) + ".zip"],
    ["🇮🇳".repeat(40) + ".zip", "🇮🇳".repeat(24) + ".zip"],
    ["板".repeat(100) + ".abcdefghijklmno", "板".repeat(61) + ".abcdefghijklmno"],
    ["板".repeat(100) + ".数据", "板".repeat(64) + ".数据"],
    ["board." + "x".repeat(250), "board." + "x".repeat(194)],
    ["board." + "界".repeat(70), "board." + "界".repeat(64)],
    ["板".repeat(100), "板".repeat(66)],
    ["e" + "\u0301".repeat(300) + ".zip", "export.zip"],
    ["CONe" + "\u0301".repeat(300) + ".zip", "_CON.zip"],
    ["a. " + "e" + "\u0301".repeat(300) + ".zip", "a.zip"],
  ]) {
    const name = safeFileName(raw, "f.zip");
    assert.equal(name, expected, `input: ${Buffer.byteLength(raw)} bytes`);
    assert.ok(Buffer.byteLength(name) <= 200, `${Buffer.byteLength(name)} bytes`);
    assert.equal(Buffer.from(name, "utf8").toString("utf8"), name, "no surrogate is split");
  }
});

test("atomic export writes use a byte-bounded temporary name with whole accents", async () => {
  const dir = tmpDir();
  const name = "a" + "e\u0301".repeat(65) + ".zip";
  const body = Buffer.from("export bytes");
  async function* chunks() {
    const files = await fsp.readdir(dir);
    assert.equal(files.length, 1);
    const match = /^\.(.*)\.[0-9a-f]{12}\.part$/.exec(files[0]);
    assert.ok(match, files[0]);
    assert.ok(Buffer.byteLength(match[1]) <= 60);
    assert.equal(match[1], "a" + "e\u0301".repeat(19));
    yield body;
  }
  const out = await writeAtomic(dir, name, chunks());
  assert.equal(out.path, path.join(dir, name));
  assert.equal(out.bytes, body.length);
  assert.deepEqual(await fsp.readFile(out.path), body);
  assert.deepEqual(await fsp.readdir(dir), [name], "the temporary file was renamed");
});

test("save_export writes long UTF-8 server filenames, numbers copies and preserves overwrite behavior", async () => {
  const body = Buffer.from("PK\u0003\u0004unicode gerbers");
  const raw = "板".repeat(150) + ".zip";
  const { ctx, home } = await exportFake({ status: 200, headers: {
    "content-type": "application/zip",
    "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(raw)}`,
  }, body });
  const dir = path.join(home, "fab");
  for (const [overwrite, expected] of [
    [false, "板".repeat(65) + ".zip"],
    [false, "板".repeat(65) + "-2.zip"],
    [true, "板".repeat(65) + ".zip"],
  ] as const) {
    const res = await saveExport(ctx, { project: "prj_1", kind: "gerbers", dir, overwrite });
    assert.equal(res.isError, undefined, JSON.stringify(res.structuredContent));
    const out = res.structuredContent as { path: string; bytes: number };
    assert.equal(out.path, path.join(dir, expected));
    assert.equal(out.bytes, body.length);
    assert.deepEqual(await fsp.readFile(out.path), body);
  }
  assert.deepEqual((await fsp.readdir(dir)).sort(), ["板".repeat(65) + ".zip", "板".repeat(65) + "-2.zip"].sort());
});

test("saves the export atomically under the server's name, never over an existing file unless asked", async () => {
  const body = Buffer.from("PK\u0003\u0004gerbers");
  const { ctx, home, fake } = await exportFake({ status: 200, headers: { "content-type": "application/zip", "content-disposition": 'attachment; filename="../../led-gerbers.zip"' }, body });
  const first = await saveExport(ctx, { project: "prj_1", kind: "gerbers", dir: "~/fab" });
  assert.equal(first.isError, undefined, JSON.stringify(first.structuredContent));
  const out = first.structuredContent as { path: string; bytes: number };
  assert.equal(out.path, path.join(home, "fab", "led-gerbers.zip"));
  assert.equal(out.bytes, body.length);
  assert.ok((await fsp.readFile(out.path)).equals(body));
  const second = await saveExport(ctx, { project: "prj_1", kind: "gerbers", dir: "~/fab" });
  assert.equal((second.structuredContent as { path: string }).path, path.join(home, "fab", "led-gerbers-2.zip"));
  const third = await saveExport(ctx, { project: "prj_1", kind: "gerbers", dir: "~/fab", overwrite: true });
  assert.equal((third.structuredContent as { path: string }).path, path.join(home, "fab", "led-gerbers.zip"));
  assert.deepEqual((await fsp.readdir(path.join(home, "fab"))).sort(), ["led-gerbers-2.zip", "led-gerbers.zip"], "no .part file is left");
  const req = fake.requests.find((r) => r.path === "/v1/projects/prj_1/exports/gerbers")!;
  assert.equal(req.headers.authorization, `Bearer ${TEST_KEY}`);
});

test("a refusal from the export is passed through; bad arguments are refused before anything is fetched", async () => {
  const refusalBody = { ok: false, code: "trial_downloads_used", error: "Your trial's five design-file downloads are used.", fix: "Choose a plan in Settings → Plan & billing.", retryable: false };
  const { ctx, fake } = await exportFake({ status: 402, headers: { "content-type": "application/json" }, body: JSON.stringify(refusalBody) });
  const res = await saveExport(ctx, { project: "prj_1", kind: "bom", dir: "~/out" });
  assert.equal(res.isError, true);
  assert.equal((res.structuredContent as { code: string }).code, "trial_downloads_used");
  assert.equal((res.structuredContent as { fix: string }).fix, refusalBody.fix);
  const before = fake.requests.length;
  for (const [args, code] of [
    [{ project: "prj_1", kind: "pdf", dir: "~/out" }, "bad_kind"],
    [{ project: "../x", kind: "bom", dir: "~/out" }, "bad_project"],
    [{ project: "prj_1", kind: "bom", dir: "~/.ssh" }, "protected_dir"],
  ] as const) {
    const r = await saveExport(ctx, args as Record<string, unknown>);
    assert.equal((r.structuredContent as { code: string }).code, code);
  }
  assert.equal(fake.requests.length, before, "nothing was fetched for a refused argument");
});
