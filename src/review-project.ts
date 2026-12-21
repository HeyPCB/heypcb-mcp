/** A check of the saved native design, including requirements absent from both
 * KiCad files. Hosted checks are separate, visible calls with normal sync and billing. */
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { boardParts } from "./assembly.ts";
import { readBoard, utf8, type BoardFile } from "./board-scan.ts";
import type { BoardToolContext } from "./board-tools.ts";
import { checkLocal, inputsOf, projectFiles } from "./kicad-local.ts";
import { okResult, refusal, refusalResult, RefusalError } from "./refusal.ts";
import { find, findAll, value } from "./sexpr.ts";
import { Workspace } from "./workspace.ts";

const field = z.string().trim().min(1).max(256);
const part = z.strictObject({
  ref: field.describe("Required fitted reference, e.g. U1."),
  value: field.optional().describe("Exact KiCad Value field, not a substring or a stock check."),
  footprint: field.optional().describe("Exact footprint library ID including the library prefix."),
  pads: z.array(z.strictObject({ pad: field, net: field })).min(1).max(512).optional()
    .describe("Pad numbers and exact board net names, including any sheet path."),
});
const request = z.strictObject({
  path: z.string().min(1).describe("Absolute KiCad project folder or project file."),
  quantity: z.number().int().positive().optional().describe("Boards for the suggested stock check. Defaults to one."),
  requiredParts: z.array(part).min(1).max(256).optional()
    .describe("Carry these expectations forward from the brief or earlier design, including parts missing from the files."),
});

export const REVIEW_PROJECT_TOOL: Tool = {
  name: "review_kicad_project",
  title: "Review a native KiCad project",
  description: "After editing in KiCad or Python, check required parts and pad nets against the saved PCB, run KiCad DRC with refill, schematic parity and ERC, and compare with prior reports. Lists missing model references and the next HeyPCB calls. Local only, free, no upload. Keeps reports under .heypcb/checks. Requires a board, root schematic and kicad-cli with refill and parity support. A local pass does not certify manufacturing or the whole brief.",
  inputSchema: z.toJSONSchema(request, { target: "draft-7" }) as Tool["inputSchema"],
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

type Required = z.infer<typeof part>;
type Issue = { ref: string; reason: string; pad?: string; expected?: string; actual?: string[] };

export function inspectRequirements(board: BoardFile, required: Required[]) {
  const wanted = new Map(required.map(p => [p.ref, p]));
  const seen = new Set<string>();
  const missingModels: string[] = [];
  const issues: Issue[] = [];
  const { parts } = boardParts(board, (p, fp) => {
    const { ref } = p;
    if (ref && !p.dnp && p.copperPads && !p.fiducial && !findAll(fp, "model").some(m => value(m)?.trim())) missingModels.push(ref);
    const want = wanted.get(ref);
    if (!want) return;
    if (seen.has(ref)) {
      issues.push({ ref, reason: "duplicate_reference" });
      return;
    }
    seen.add(ref);
    if (p.dnp) issues.push({ ref, reason: "do_not_populate" });
    if (p.excluded) issues.push({ ref, reason: "excluded_from_bom" });
    if (!p.copperPads) issues.push({ ref, reason: "no_copper_pads" });
    const prop = findAll(fp, "property").find(x => value(x) === "Value") ?? findAll(fp, "fp_text").find(x => value(x) === "value");
    const actual = utf8(value(prop ?? null, 2) ?? "");
    if (want.value && actual !== want.value) issues.push({ ref, reason: "value_mismatch", expected: want.value, actual: [actual] });
    if (want.footprint && p.footprint !== want.footprint) issues.push({ ref, reason: "footprint_mismatch", expected: want.footprint, actual: [p.footprint] });
    if (!want.pads) return;
    const nets = new Map<string, Set<string>>();
    for (const pad of findAll(fp, "pad")) {
      if (pad[2] === "np_thru_hole" || !find(pad, "layers")?.some(l => typeof l === "string" && l.endsWith(".Cu"))) continue;
      const number = utf8(value(pad) ?? "");
      const net = find(pad, "net");
      // 8 and 9 carry a numeric ID and a name. 10 stores just the name.
      const name = utf8(value(net, net && net.length > 2 ? 2 : 1) ?? "");
      if (!nets.has(number)) nets.set(number, new Set());
      nets.get(number)!.add(name);
    }
    for (const { pad, net } of want.pads) {
      const found = nets.get(pad);
      if (!found || found.size !== 1 || !found.has(net)) {
        issues.push({ ref, pad, reason: found ? "net_mismatch" : "missing_pad", expected: net, actual: [...(found ?? [])] });
      }
    }
  });
  for (const ref of wanted.keys()) if (!seen.has(ref)) issues.push({ ref, reason: "missing_part" });
  return {
    footprints: parts.length,
    requirements: { checked: required.length, passed: required.length ? !issues.length : null, issues: issues.slice(0, 50), totalIssues: issues.length },
    missingModelReferences: { count: missingModels.length, refs: missingModels.slice(0, 50) },
  };
}

export async function reviewProject(ctx: BoardToolContext, args: Record<string, unknown>, signal?: AbortSignal) {
  const parsed = request.safeParse(args);
  if (!parsed.success) return refusalResult(refusal("bad_arguments", parsed.error.issues[0].message, "Supply path and optionally requiredParts with ref, value, footprint and pads [{pad,net}]."));
  const required = parsed.data.requiredParts ?? [];
  if (new Set(required.map(p => p.ref)).size !== required.length) {
    return refusalResult(refusal("bad_arguments", "A required reference occurs twice.", "Group all pad checks for each ref in a single entry."));
  }
  const p = await projectFiles(parsed.data.path, ctx.home);
  if (!p.board || !p.schematic) {
    return refusalResult(refusal("incomplete_project", "Review needs both the PCB and root schematic.", "Save both files with the same stem, or run check_local on the available file."));
  }
  const board = await readBoard(p.board);
  const before = await inputsOf("drc", p, true, { [p.stem + ".kicad_pcb"]: board.sha256 });
  let inventory;
  try {
    inventory = inspectRequirements(board, required);
  } catch (err) {
    if (err instanceof RefusalError) throw err;
    return refusalResult(refusal("inventory_failed", String(err), "Check footprint references and flags in KiCad, then save and retry."));
  }
  const checks = await checkLocal(ctx, { path: p.board, kind: "drc_erc", schematicParity: true, refillZones: true, compare: true, maxFindings: 10 }, signal);
  if (checks.isError) return checks;
  const result = checks.structuredContent!;
  const ws = await Workspace.load(p.root);
  const bound = ws && ws.state.stem === p.stem && ws.state.apiBase === ctx.config.apiBase ? ws.state : null;
  // Only point at a project that will really sync this folder on the next
  // call. A copied .heypcb directory is not a binding for the copy.
  const registered = bound ? await ctx.workspaces.forProject(bound.projectId) : null;
  const project = registered?.root === p.root ? bound?.projectId : undefined;
  const after = await inputsOf("drc", p, true);
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    return refusalResult(refusal("project_changed", "Files changed during review.", "Finish saving the KiCad project and run review_kicad_project again.", { retryable: true }));
  }
  const drc = result.drc as { counts?: { unconnected: number; parity: number } };
  const localPassed = result.passed === false || inventory.requirements.passed === false ? false
    : result.passed !== true || !drc.counts ? null : drc.counts.unconnected === 0 && drc.counts.parity === 0;
  const next = project && !bound?.conflicts.length && !bound?.pendingSync && !bound?.pullOwed
    ? [{ tool: "check_placement", args: { project } }, { tool: "check_routing", args: { project } },
       { tool: "check_board", args: { project, kind: "verify" } }, { tool: "check_stock", args: { project, quantity: parsed.data.quantity ?? 1 } },
       { tool: "check_board", args: { project, kind: "fab" } }]
    : [{ tool: "open_kicad_project", args: { path: p.root } }];
  return okResult({
    localPassed, boardSha256: board.sha256, ...inventory, checks: result,
    hosted: { state: "not_run", next },
    note: "Local results only. Missing model references need visual review. Requirements cover only the supplied fields. Hosted calls sync project files and may incur charges. Use only with authorization. Rerun after any edit or sync.",
  });
}
