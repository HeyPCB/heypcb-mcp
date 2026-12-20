import { test } from "node:test";
import assert from "node:assert/strict";
import { ignoreMatcher } from "../src/kicad-files.ts";
import { fileVersion } from "../src/sexpr.ts";

test("fileVersion reads a KiCad file's format version", () => {
  assert.equal(fileVersion("(kicad_pcb\n  (version 20240108)\n  (generator pcbnew))"), 20240108);
  assert.equal(fileVersion('(kicad_sch (version 20231120) (generator "eeschema"))'), 20231120);
  assert.equal(fileVersion("(nothing)"), null);
});

test(".heypcbignore patterns: folders, globs, anchored and not", () => {
  const m = ignoreMatcher("# comment\nsecret/\n*.kicad_dru\n/libs/private.kicad_sym\n**/draft-*.kicad_sch\n");
  assert.ok(m("secret/a.kicad_sch"));
  assert.ok(m("deep/secret/a.kicad_sch"));
  assert.ok(m("board.kicad_dru"));
  assert.ok(m("libs/private.kicad_sym"));
  assert.ok(!m("x/libs/private.kicad_sym"));
  assert.ok(m("sheets/draft-1.kicad_sch"));
  assert.ok(m("draft-1.kicad_sch"));
  assert.ok(!m("board.kicad_pcb"));
  assert.ok(!m("secretive.kicad_sch"));
});
