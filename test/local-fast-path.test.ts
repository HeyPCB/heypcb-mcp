/**
 * The fast path the optional prompt (WORKFLOW_GUIDE) give an agent with an
 * existing board and a small change, called in the note's own order through
 * the server, against the fake host (a Circuit World copy of the KiCad 10
 * fixture) and the fake kicad-cli: fetch → facts → render → check (the
 * before report) → add the text → check with compare → order files. The
 * check after the edit has a before to compare with; add_text_local says so.
 * First, which text tool WORKFLOW_GUIDE and the two descriptions say is for
 * what: label_local or add_text_local.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { CredentialStore } from "../src/credentials.ts";
import { LOCAL_TOOLS } from "../src/local-tools.ts";
import { encodePng } from "../src/png.ts";
import { WORKFLOW_GUIDE, startServer } from "../src/server.ts";
import { startFakeHeypcb } from "./fake-heypcb.ts";
import { CLEAN_DRC, CLEAN_ERC, installFakeKicadCli } from "./fake-kicad-cli.ts";
import { configFor, FIXTURES, TEST_KEY, tmpDir } from "./helpers.ts";

const posix = process.platform !== "win32";
const skip = { skip: posix ? false : "the fake kicad-cli is a POSIX shell script" };
const fakeCli = posix ? await installFakeKicadCli() : null;
const cleanups: Array<() => Promise<void> | void> = [];
after(async () => {
  for (const c of cleanups.reverse()) await c();
  fakeCli?.restore();
});

/** Every file of a fixture project, by its path inside it. */
async function filesOf(dir: string, rel = ""): Promise<Record<string, Buffer>> {
  const out: Record<string, Buffer> = {};
  for (const e of await fsp.readdir(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) Object.assign(out, await filesOf(dir, r));
    else out[r] = await fsp.readFile(path.join(dir, r));
  }
  return out;
}

/** The tools of WORKFLOW_GUIDE's fast path, in its order: the first word of each step between its arrows. */
function fastPath(note: string): string[] {
  const from = note.indexOf("fetch_circuit_world_board");
  const to = note.indexOf("export_local", from);
  return note
    .slice(from, note.indexOf(" ", to))
    .split("→")
    .map((step) => step.trim().split(/\s/)[0]);
}

test("WORKFLOW_GUIDE and both text tools say when to use add_text_local and when label_local", () => {
  const description = (name: string) => String(LOCAL_TOOLS.find((t) => t.name === name)?.description ?? "");
  const label = description("label_local");
  const add = description("add_text_local");
  // Each description names the other tool, and what sends the agent there.
  assert.match(label, /short front label \(F\.SilkS[^;]*pcbnew should place and verify[^;]*; for the back, a fab layer, a spot you name \(exact or nearest\)[^.]*, use add_text_local\./);
  assert.match(add, /any side, silkscreen or fab \(F\.SilkS, B\.SilkS, F\.Fab, B\.Fab\), placed exact, nearest or auto, as a byte-exact splice that needs no KiCad Python; use label_local instead for a short front label/);
  // WORKFLOW_GUIDE: the fast path names add_text_local, and one sentence after it says which text tool is for what.
  assert.ok(fastPath(WORKFLOW_GUIDE).includes("add_text_local"));
  const which = WORKFLOW_GUIDE.indexOf("Which text tool: ");
  assert.ok(which > WORKFLOW_GUIDE.indexOf("export_local kind fab"), "said after the fast path, so its steps stay as they are");
  assert.match(WORKFLOW_GUIDE.slice(which), /^Which text tool: add_text_local, the fast path's, for text on any silkscreen or fab side[^;]*exact, nearest or auto, as a byte-exact splice that needs no KiCad Python; label_local for a short front label that KiCad 10's pcbnew places and verifies/);
});

test("WORKFLOW_GUIDE's fast path, step by step in its order, ends with a comparison that has a before", skip, async () => {
  const steps = fastPath(WORKFLOW_GUIDE);
  assert.deepEqual(steps, ["fetch_circuit_world_board", "board_facts_local", "render_local", "check_local", "add_text_local", "check_local", "export_local"]);
  assert.ok(steps.indexOf("check_local") < steps.indexOf("add_text_local"), "a check before the edit, so compare has a before");

  const home = tmpDir();
  const png = path.join(home, "shot.png");
  await fsp.writeFile(png, encodePng({ width: 40, height: 30, channels: 3, data: new Uint8Array(40 * 30 * 3).fill(90) }));
  await fakeCli!.set({ drc: [CLEAN_DRC], erc: [CLEAN_ERC], png });
  const fake = await startFakeHeypcb({
    acceptTokens: new Set([TEST_KEY]),
    clone: { running: 1, files: await filesOf(path.join(FIXTURES, "blinky10")), rows: [{ id: "c554718fb7bf", title: "Blinky", licence: "CC-BY-4.0", cloneable: true, kind: "catalogue", author: "KiCad", sourceUrl: "https://gitlab.com/kicad/code/kicad/-/tree/master/demos/blinky" }] },
  });
  cleanups.push(fake.close);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const running = await startServer(serverSide, { config: configFor(fake.mcpUrl, { HEYPCB_API_KEY: TEST_KEY }), store: new CredentialStore(path.join(home, ".config", "heypcb", "credentials.json")), startupWaitMs: 5000, log: () => {}, home, localSeams: { pollMs: 10 } });
  const client = new Client({ name: "test-agent", version: "1.0.0" }, { capabilities: {} });
  await client.connect(clientSide);
  cleanups.push(async () => {
    await client.close();
    await running.close();
  });
  assert.ok(!client.getInstructions()?.includes(WORKFLOW_GUIDE));
  const guide = await client.getPrompt({ name: "heypcb_workflows" });
  assert.ok(JSON.stringify(guide.messages).includes(WORKFLOW_GUIDE.slice(0, 100)));
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.request({ method: "tools/call", params: { name, arguments: args } }, CallToolResultSchema)) as CallToolResult;
    assert.equal(r.isError, undefined, `${name}: ${JSON.stringify(r.structuredContent)}`);
    return r.structuredContent as Record<string, any>;
  };

  assert.equal((await call("search_circuit_world", { query: "blinky" })).boards.length, 1);
  const dir = path.join(home, "boards", "blinky");
  const seen: Record<string, Array<Record<string, any>>> = {};
  for (const step of steps) {
    const n = (seen[step] ??= []).length;
    let body: Record<string, any>;
    switch (step) {
      case "fetch_circuit_world_board":
        body = await call(step, { id: "c554718fb7bf", dir });
        break;
      case "board_facts_local":
      case "render_local":
        body = await call(step, { path: dir });
        break;
      case "check_local":
        body = await call(step, { path: dir, kind: "drc_erc", ...(n ? { compare: true } : {}) });
        break;
      case "add_text_local":
        body = await call(step, { path: dir, text: "WREN rev A", sizeMm: 1, x: 115, y: 106 });
        break;
      case "export_local":
        body = await call(step, { path: dir, kind: "fab" });
        break;
      default:
        throw new Error(`a step this test does not know: ${step}`);
    }
    seen[step].push(body);
  }

  const fetched = seen.fetch_circuit_world_board[0];
  assert.deepEqual(fetched.source, { sourceUrl: "https://gitlab.com/kicad/code/kicad/-/tree/master/demos/blinky", author: "KiCad", from: "search_circuit_world" });
  assert.equal(seen.board_facts_local[0].board.version, 20260206);
  const [before, afterEdit] = seen.check_local;
  const text = seen.add_text_local[0];
  assert.equal(text.written, true);
  assert.equal(text.beforeReport, before.drc.reportId, "add_text_local names the before report it found kept");
  assert.match(text.next[0], new RegExp(`kept from before it \\(${before.drc.reportId}\\)`));
  // The comparison after the edit is against the check before it: the board changed, the schematic did not.
  assert.equal(afterEdit.drc.compare.against.reportId, before.drc.reportId);
  assert.deepEqual(afterEdit.drc.compare.against.changedFiles, ["blinky.kicad_pcb"]);
  assert.deepEqual([afterEdit.drc.compare.counts.new, afterEdit.drc.compare.counts.gone], [0, 0]);
  assert.equal(afterEdit.erc.cached, true);
  assert.equal(afterEdit.erc.compare.against.sameFiles, true);
  assert.deepEqual(seen.export_local[0].files.map((f: { path: string }) => path.basename(f.path)), ["blinky-gerbers.zip", "BOM.csv", "CPL.csv"]);
  assert.match(await fsp.readFile(path.join(dir, "blinky.kicad_pcb"), "utf8"), /\(gr_text "WREN rev A"/);
});
