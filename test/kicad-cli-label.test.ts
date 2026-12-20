import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { Auth } from "../src/auth.ts";
import { CredentialStore } from "../src/credentials.ts";
import { findKicadCli } from "../src/kicad-cli.ts";
import { callLocalTool } from "../src/local-tools.ts";
import { configFor, copyFixture, tmpDir } from "./helpers.ts";

function label(home: string, root: string) {
  const config = configFor("https://example.invalid/mcp");
  const ctx = { home, config, auth: new Auth(config, new CredentialStore(path.join(home, ".config", "c.json"))) };
  return async (extra = {}) => (await callLocalTool(ctx, "label_local", { path: root, text: "Rev 2", ...extra })).structuredContent!;
}

test("label_local refuses markup, hidden lines, arbitrary coordinates and invalid approvals before opening a project", async () => {
  const call = label("/unused", "/unused");
  for (const args of [{ text: "a\nb" }, { text: " " }, { text: '${FOO}' }, { text: '") (via' },
    { x: 5 }, { sizeMm: 0.1 }, { sizeMm: 10.001 }, { sizeMm: 1.0001 }, { applyRevision: true }, { layer: "F.Cu" }])
    assert.equal((await call(args)).code, "bad_arguments");
});

test("real label_local reopens a staged text, preserves every unrelated byte and refuses duplicate, stale and locked edits", async t => {
  const cli = await findKicadCli().catch(err => {
    if (process.env.HEYPCB_REQUIRE_KICAD_CLI === "1") throw err;
    return null;
  });
  if (!cli) return t.skip("kicad-cli is not installed");
  if (cli.major > 10) return t.skip("requires KiCad 10 pcbnew");
  const home = tmpDir();
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const root = await copyFixture("blinky2", home);
  const pcb = path.join(root, "blinky.kicad_pcb"), pro = path.join(root, "blinky.kicad_pro");
  const original = await fs.readFile(pcb, "utf8");
  const call = label(home, root);
  const preview = await call();
  if (cli.major < 10) {
    assert.equal(preview.code, "kicad_too_old");
    assert.equal(await fs.readFile(pcb, "utf8"), original);
    return;
  }
  assert.equal(preview.ok, true, JSON.stringify(preview));
  assert.equal(preview.written, false);
  assert.equal(preview.drcRun, false);
  assert.equal(await fs.readFile(pcb, "utf8"), original);
  const args = { applyRevision: preview.revision };
  for (const change of [{ text: "Rev 3" }, { sizeMm: 2 }])
    assert.equal((await call({ ...args, ...change })).code, "label_stale");
  await fs.appendFile(pro, "\n");
  assert.equal((await call(args)).code, "label_stale");
  const fresh = { applyRevision: (await call()).revision };
  const lock = path.join(root, "~blinky.kicad_pcb.lck");
  await fs.writeFile(lock, "open");
  assert.equal((await call(fresh)).code, "repair_busy");
  assert.equal(await fs.readFile(pcb, "utf8"), original);
  await fs.unlink(lock);
  const applied = await call(fresh);
  assert.equal(applied.written, true, JSON.stringify(applied));
  assert.equal(await fs.readFile(String(applied.backup), "utf8"), original);
  const written = await fs.readFile(pcb, "utf8");
  assert.match(written, /\(gr_text "Rev 2" .*\(layer "F.SilkS"\)/);
  assert.equal(written.replace(/\n\t\(gr_text "Rev 2" .*\n/, ""), original);
  assert.equal((await call(fresh)).code, "label_stale");
  assert.equal((await call()).code, "label_refused");
  assert.equal((await call({ text: "Wide".repeat(15), sizeMm: 10 })).code, "label_refused");
  assert.equal((await fs.readdir(root)).filter(n => n.endsWith(".bak")).length, 1);
  assert.equal(await fs.readFile(pcb, "utf8"), written);
});
