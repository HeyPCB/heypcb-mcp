/**
 * A fake `kicad-cli` for the tests that hold how the local tools call
 * KiCad: a shell script first on PATH that runs a small Node program. It
 * records every call's arguments (`calls()`), can wait before it answers
 * (`sleepMs`, or `sleepOn` for some commands alone), and writes what each command writes: a DRC or ERC report
 * from a queue (one report a call, the last repeating), Gerbers and drill
 * files (plated and non-plated apart when asked), a BOM of R1 under the
 * columns asked for, KiCad 10's pos CSV of R1 and R2, a STEP file, and a
 * render (the PNG it is given); each run
 * leaves `<stem>.kicad_prl` beside its input, as KiCad 10's does. `version`
 * and `--help` answer at once (or `--help` dies by a signal: `helpCrash`).
 * `appendDuring` adds bytes to a file while a DRC or ERC runs, as a save in
 * KiCad would; `failOn` and `failWithArg` fail a command as kicad-cli does.
 * POSIX only (the script is /bin/sh).
 */
import { promises as fsp, readFileSync } from "node:fs";
import path from "node:path";
import { resetKicadCliCache } from "../src/kicad-cli.ts";
import { tmpDir } from "./helpers.ts";

export type FakeCliConfig = {
  version?: string;
  /** `pcb drc --help`'s text (default: KiCad 10's flags). */
  drcHelp?: string;
  sleepMs?: number;
  /** Wait this long instead for commands starting with these words. */
  sleepOn?: { words: string; ms: number };
  /** DRC reports, one a call, the last repeating. */
  drc?: unknown[];
  erc?: unknown[];
  /** The PNG a render writes. */
  png?: string;
  /** Exit with this code (and write nothing) for commands starting with these words. */
  failOn?: { words: string; code: number };
  /** Exit with this code, saying `stderr`, for any command that has this argument (a DRC with --schematic-parity whose schematic will not load). */
  failWithArg?: { arg: string; code: number; stderr?: string };
  /** `pcb drc --help` is killed by SIGKILL instead of answering. */
  helpCrash?: boolean;
  /** While a DRC or ERC runs (before its report is written), append `text` to `file`. */
  appendDuring?: { file: string; text: string };
};

export const KICAD10_DRC_HELP = "Usage: pcb drc [--help] [--output OUTPUT_FILE] [--format FORMAT] [--all-track-errors] [--schematic-parity] [--units UNITS] [--severity-all] [--exit-code-violations] [--refill-zones] [--save-board] INPUT_FILE";
export const KICAD8_DRC_HELP = "Usage: pcb drc [--help] [--output OUTPUT_FILE] [--format FORMAT] [--all-track-errors] [--schematic-parity] [--units UNITS] [--severity-all] [--exit-code-violations] INPUT_FILE";

export const CLEAN_DRC = { violations: [], unconnected_items: [], schematic_parity: [] };
export const CLEAN_ERC = { sheets: [{ path: "/", violations: [] }] };

const PROGRAM = String.raw`
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(readFileSync(path.join(here, "config.json"), "utf8"));
const args = process.argv.slice(2);
appendFileSync(path.join(here, "calls.jsonl"), JSON.stringify({ args, at: Date.now() }) + "\n");
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const input = args[args.length - 1];
const next = (kind) => {
  const list = cfg[kind] ?? [];
  const counter = path.join(here, kind + ".count");
  const n = existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0;
  writeFileSync(counter, String(n + 1));
  return list.length ? list[Math.min(n, list.length - 1)] : null;
};
// A real kicad-cli writes the project's .kicad_prl whenever it loads a board or a schematic.
const touchPrl = () => {
  if (!/\.kicad_(pcb|sch)$/.test(input)) return;
  const stem = path.basename(input).replace(/\.kicad_(pcb|sch)$/, "");
  writeFileSync(path.join(path.dirname(input), stem + ".kicad_prl"), "{\"written by\": \"fake kicad-cli\"}\n");
};
const finish = () => {
  if (args[0] === "version") return process.stdout.write((cfg.version ?? "10.0.8") + "\n");
  if (!args.includes("--help")) touchPrl();
  if (cfg.failOn && args.join(" ").startsWith(cfg.failOn.words)) { process.stderr.write("fake failure\n"); process.exit(cfg.failOn.code); }
  if (cfg.failWithArg && args.includes(cfg.failWithArg.arg)) { process.stderr.write((cfg.failWithArg.stderr ?? "fake failure") + "\n"); process.exit(cfg.failWithArg.code); }
  if (args[0] === "pcb" && args[1] === "drc" && args.includes("--help")) {
    if (cfg.helpCrash) process.kill(process.pid, "SIGKILL");
    return process.stdout.write(cfg.drcHelp + "\n");
  }
  if (cfg.appendDuring && ((args[0] === "pcb" && args[1] === "drc") || (args[0] === "sch" && args[1] === "erc"))) appendFileSync(cfg.appendDuring.file, cfg.appendDuring.text);
  if (args[0] === "pcb" && args[1] === "drc") return writeFileSync(opt("-o"), JSON.stringify(next("drc") ?? { violations: [], unconnected_items: [], schematic_parity: [] }));
  if (args[0] === "sch" && args[1] === "erc") return writeFileSync(opt("-o"), JSON.stringify(next("erc") ?? { sheets: [] }));
  if (args[0] === "pcb" && args[1] === "render") return copyFileSync(cfg.png, opt("-o"));
  if (args[0] === "pcb" && args[2] === "gerbers") { const d = opt("-o"); mkdirSync(d, { recursive: true }); writeFileSync(path.join(d, "board-F_Cu.gtl"), "G04 fake*\n"); writeFileSync(path.join(d, "board-Edge_Cuts.gm1"), "G04 fake*\n"); return; }
  if (args[0] === "pcb" && args[2] === "drill") { const d = opt("-o"); mkdirSync(d, { recursive: true }); for (const f of args.includes("--excellon-separate-th") ? ["board-PTH.drl", "board-NPTH.drl"] : ["board.drl"]) writeFileSync(path.join(d, f), "M48\n"); return; }
  // KiCad 10.0.8's pos CSV: strings quoted, a quote inside one not escaped.
  if (args[0] === "pcb" && args[2] === "pos") return writeFileSync(opt("-o"), 'Ref,Val,Package,PosX,PosY,Rot,Side\n"R1","1k","R_0603",110.000000,-100.000000,0.000000,top\n"R2","1k","R_0603",120.000000,-100.000000,-90.000000,top\n');
  // R1's row under the labels asked for: a column past the first four reads "<label> of R1".
  if (args[0] === "sch" && args[2] === "bom") {
    const labels = (opt("--labels") ?? "Refs,Value,Footprint,Qty,DNP").split(",");
    const cell = { Comment: "1k", Designator: "R1", Footprint: "blinky:R_0603", Quantity: "1" };
    return writeFileSync(opt("-o"), [labels, labels.map((l, i) => cell[l] ?? (i > 3 ? l + " of R1" : ""))].map((r) => r.map((c) => '"' + c + '"').join(",")).join("\n") + "\n");
  }
  if (args[0] === "pcb" && args[2] === "step") return writeFileSync(opt("-o"), "ISO-10303-21;\n");
  process.stderr.write("fake kicad-cli: unknown command " + args.join(" ") + "\n");
  process.exit(2);
};
// Only real work waits: finding the binary and reading its flags answer at once.
setTimeout(finish, args[0] === "version" || args.includes("--help") ? 0 : cfg.sleepOn && args.join(" ").startsWith(cfg.sleepOn.words) ? cfg.sleepOn.ms : cfg.sleepMs ?? 0);
`;

export type FakeCli = {
  dir: string;
  calls: () => Array<{ args: string[]; at: number }>;
  set: (cfg: FakeCliConfig) => Promise<void>;
  restore: () => void;
};

/** Put a fake kicad-cli first on this process's PATH (and forget the one found before). */
export async function installFakeKicadCli(cfg: FakeCliConfig = {}): Promise<FakeCli> {
  const dir = tmpDir("heypcb-fake-kicad-");
  await fsp.writeFile(path.join(dir, "shim.mjs"), PROGRAM);
  await fsp.writeFile(path.join(dir, "kicad-cli"), `#!/bin/sh\nexec "${process.execPath}" "${path.join(dir, "shim.mjs")}" "$@"\n`, { mode: 0o755 });
  const set = async (c: FakeCliConfig) => {
    await fsp.writeFile(path.join(dir, "config.json"), JSON.stringify({ drcHelp: KICAD10_DRC_HELP, ...c }));
    for (const k of ["drc", "erc"]) await fsp.rm(path.join(dir, `${k}.count`), { force: true });
  };
  await set(cfg);
  const before = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${before ?? ""}`;
  resetKicadCliCache();
  return {
    dir,
    set,
    calls: () => {
      let text = "";
      try {
        text = readFileSync(path.join(dir, "calls.jsonl"), "utf8");
      } catch {
        return [];
      }
      return text.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    },
    restore: () => {
      process.env.PATH = before;
      resetKicadCliCache();
    },
  };
}
