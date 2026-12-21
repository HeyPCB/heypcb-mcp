/** Always read the connections interpreted by KiCad, independently of the generator. */
import { promises as fs } from "node:fs";
import path from "node:path";
import { runCli, type KicadCli } from "./kicad-cli.ts";
import { find, findAll, parse, value, type Node } from "./sexpr.ts";
import { stop } from "./design-intent.ts";

export function decodeNets(text: string) {
  const root = parse(text);
  const components = find(root, "components"),
    nets = find(root, "nets");
  if (!components || !nets) stop("invalid_netlist", "KiCad did not export components and nets.");
  const get = (n: Node, k: string) => value(find(n, k)) ?? "";
  const parts = new Map<string, { value: string; footprint: string; pins: Map<string, string> }>();
  for (const c of findAll(components, "comp")) {
    const ref = get(c, "ref");
    if (!ref || parts.has(ref)) stop("ambiguous_symbol", "Missing or duplicated reference in exported netlist.");
    parts.set(ref, { value: get(c, "value"), footprint: get(c, "footprint"), pins: new Map() });
  }
  const names = new Set<string>();
  for (const n of findAll(nets, "net")) {
    const name = get(n, "name");
    names.add(name);
    for (const item of findAll(n, "node")) {
      const ref = get(item, "ref"),
        pin = get(item, "pin"),
        p = parts.get(ref);
      if (!p || !pin || !name || (p.pins.has(pin) && p.pins.get(pin) !== name))
        stop("ambiguous_pin", "Invalid connection for " + ref + "." + pin);
      p.pins.set(pin, name);
    }
  }
  return { parts, names };
}
export async function netlist(cli: KicadCli, dir: string, sch: string, signal?: AbortSignal) {
  const out = path.join(dir, "generated.net");
  const r = await runCli(cli, ["sch", "export", "netlist", "--format", "kicadsexpr", "-o", out, sch], {
    cwd: dir,
    signal,
    timeoutMs: 60000,
  });
  if (r.code || (await fs.stat(out).catch(() => null))?.isFile() !== true)
    stop(
      "netlist_failed",
      "KiCad could not export the circuit.",
      "Open the sheet in KiCad and resolve any library or hierarchy errors.",
    );
  return decodeNets(await fs.readFile(out, "utf8"));
}
