/** Verification is independent of the tool which produced the candidate. */
import { promises as fs } from "node:fs";
import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { BoardToolContext } from "./board-tools.ts";
import { field, part, localTool, readIntent, stop, validated } from "./design-intent.ts";
import { projectFiles, inputsOf, checkLocal } from "./kicad-local.ts";
import { reviewProject } from "./review-project.ts";
import { geometry } from "./native-geometry.ts";
import { routingQuality } from "./routing-quality.ts";
import { readBoard, sha256 } from "./board-scan.ts";
import { okResult, RefusalError } from "./refusal.ts";
import { runTransient, simulationRequest } from "./native-simulation.ts";
import { find, findAll, parse, value } from "./sexpr.ts";

const limits = z.strictObject({
  widthMm: z.number().positive().optional(),
  heightMm: z.number().positive().optional(),
  sizeToleranceMm: z.number().nonnegative().optional().describe("Outline box tolerance. Defaults to 0.01 mm."),
  maxVias: z.number().int().nonnegative().optional(),
  minTrackWidthMm: z.number().positive().optional(),
  maxOverlapMm: z.number().nonnegative().optional(),
  maxLengthMm: z.number().nonnegative().optional(),
  trackLayers: z.array(field).min(1).max(32).optional(),
  maxWarnings: z.number().int().nonnegative().optional(),
});
const common = {
  requiredParts: z
    .array(part)
    .min(1)
    .max(256)
    .optional()
    .describe(
      "External expectations, in addition to any saved checklist. Exact references, values, footprints, root symbols and pad nets.",
    ),
  limits: limits.optional(),
  simulation: simulationRequest
    .omit({ path: true })
    .optional()
    .describe("Optional nominal simulation. All saved performance targets also apply."),
};
const one = z.strictObject({ path: z.string().min(1), ...common });
const many = z.strictObject({ paths: z.array(z.string().min(1)).min(2).max(5), ...common });
export const VERIFY_TOOL = localTool(
  "verify_design_contract",
  "Verify a KiCad design against its brief",
  "Verify a saved or supplied checklist with ERC, stored and refilled DRC, schematic parity, optional layout limits and nominal simulation. Missing evidence returns null. Free text stays for human review. Writes only check reports.",
  one,
);
export const COMPARE_TOOL = localTool(
  "compare_designs",
  "Compare KiCad candidates",
  "Run the same checks and optional requirements on 2–5 designs. Show changes from the first, including connectivity, warnings, track length, overlap, vias and bends. No preferred authoring tool or automatic winner. Writes local check reports.",
  many,
);

function unpack(r: CallToolResult) {
  if (r.isError || !r.structuredContent)
    stop(
      String(r.structuredContent?.code ?? "incomplete_checks"),
      String(r.structuredContent?.error ?? "No check result."),
      String(r.structuredContent?.fix ?? "Review KiCad files."),
    );
  return r.structuredContent;
}
type Counts = { errors: number; warnings: number; unconnected: number; parity: number };
type Report = { counts: Counts; findings?: unknown };
type Input = z.infer<typeof one>;
type Metric = ReturnType<typeof routingQuality>["total"];

export function testLimits(
  l: z.infer<typeof limits>,
  m: Metric,
  layers: string[],
  width: number | null,
  height: number | null,
  warnings: number,
) {
  const results: { name: string; actual: unknown; expected: unknown; passed: boolean | null }[] = [];
  function check(
    name: string,
    actual: number | null,
    expected: number | undefined,
    type: "min" | "max" | "equal" = "max",
  ) {
    if (expected === undefined) return;
    results.push({
      name,
      actual,
      expected,
      passed:
        actual === null
          ? null
          : type === "equal"
            ? Math.abs(actual - expected) <= (l.sizeToleranceMm ?? 0.01) + 1e-8
            : type === "min"
              ? actual >= expected
              : actual <= expected,
    });
  }
  check("widthMm", width, l.widthMm, "equal");
  check("heightMm", height, l.heightMm, "equal");
  check("minTrackWidthMm", m.minWidthMm, l.minTrackWidthMm, "min");
  check("maxVias", m.vias, l.maxVias);
  check("maxOverlapMm", m.overlapMm, l.maxOverlapMm);
  check("maxLengthMm", m.uniqueLengthMm, l.maxLengthMm);
  check("maxWarnings", warnings, l.maxWarnings);
  if (l.trackLayers)
    results.push({
      name: "trackLayers",
      actual: layers,
      expected: l.trackLayers,
      passed: layers.length ? layers.every((x) => l.trackLayers!.includes(x)) : null,
    });
  return results;
}
async function fingerprint(p: Awaited<ReturnType<typeof projectFiles>>) {
  return sha256(Buffer.from(JSON.stringify([await inputsOf("drc", p, true), (await readIntent(p.root))?.revision])));
}
export function verdict(states: (boolean | null)[]) {
  return states.includes(false) ? false : states.length && states.every((v) => v === true) ? true : null;
}

async function verify(ctx: BoardToolContext, a: Input, signal?: AbortSignal) {
  const p = await projectFiles(a.path, ctx.home);
  if (!p.board || !p.schematic) stop("incomplete_project", "Both the saved PCB and schematic are required.");
  const revision = await fingerprint(p),
    saved = await readIntent(p.root);
  const board = await readBoard(p.board);
  const text = board.buf.toString();
  const { total: metrics, layers } = routingQuality(text);
  const box = geometry(text).bounds;
  const widthMm = box ? Number((box.x2 - box.x1).toFixed(6)) : null,
    heightMm = box ? Number((box.y2 - box.y1).toFixed(6)) : null;
  const requirements = [...(saved?.intent.requiredParts ?? []), ...(a.requiredParts ?? [])];
  const symbolChecks = requirements.filter((t) => t.symbol);
  const symbols = [];
  if (symbolChecks.length) {
    const sheet = parse(await fs.readFile(p.schematic, "utf8"));
    const list = findAll(sheet, "symbol");
    for (const s of symbolChecks) {
      const matches = list.filter((n) =>
        findAll(n, "property").some((prop) => value(prop) === "Reference" && value(prop, 2) === s.ref),
      );
      const actual = matches.map((n) => value(find(n, "lib_id")) ?? "");
      symbols.push({
        ref: s.ref,
        expected: s.symbol,
        actual,
        passed: actual.length ? actual.every((v) => v === s.symbol) : null,
      });
    }
  }
  const stored = unpack(
    await checkLocal(
      ctx,
      { path: p.board, kind: "drc", schematicParity: true, refillZones: false, maxFindings: 10 },
      signal,
    ),
  );
  const review = unpack(await reviewProject(ctx, { path: p.board, requiredParts: a.requiredParts }, signal));
  const reports = review.checks as { drc: Report; erc: Report };
  const copper = stored as Report;
  if (!reports?.drc?.counts || !reports?.erc?.counts || !copper.counts)
    stop("incomplete_checks", "Required KiCad evidence is missing.", "Resolve the skipped check and retry.", {
      checks: reports,
    });
  const filled = reports.drc.counts,
    erc = reports.erc.counts,
    raw = copper.counts;
  const warnings = erc.warnings + Math.max(filled.warnings, raw.warnings);
  const tests = testLimits(a.limits ?? {}, metrics, layers, widthMm, heightMm, warnings);
  const states: (boolean | null)[] = [
    review.localPassed === true ? true : review.localPassed === false ? false : null,
    stored.passed === true && raw.unconnected === 0 && raw.parity === 0,
    ...symbols.map((s) => s.passed),
    ...tests.map((t) => t.passed),
  ];
  const pending: string[] = [];
  if (!requirements.length && !tests.length && !a.simulation) {
    pending.push("No independent requirements supplied");
    states.push(null);
  }
  let simulation;
  if (a.simulation) {
    const result = await runTransient(ctx, { ...a.simulation, path: p.schematic }, signal);
    simulation = { passed: result.passed, checks: result.checks, bindings: result.bindings, warnings: result.warnings };
    states.push(result.passed);
    if (result.passed === null) pending.push("Simulation lacks targets");
  } else if (saved?.intent.performance?.length) {
    states.push(null);
    pending.push("Saved performance targets were not simulated");
  }
  const manual = saved?.intent.constraints ?? [];
  const automatedPassed = verdict(states);
  if ((await fingerprint(p)) !== revision || review.boardSha256 !== board.sha256)
    stop("project_changed", "Candidate changed during verification.");
  return {
    path: p.board,
    revision,
    boardSha256: board.sha256,
    intentRevision: saved?.revision ?? null,
    automatedPassed,
    passed: manual.length && automatedPassed === true ? null : automatedPassed,
    pending,
    manual,
    requirements: review.requirements,
    symbols,
    limits: tests,
    simulation,
    missingModelReferences: review.missingModelReferences,
    checks: { stored: raw, refilled: filled, erc },
    findings: { stored: copper.findings, refilled: reports.drc.findings, erc: reports.erc.findings },
    geometry: { widthMm, heightMm, layers },
    routing: metrics,
    warnings,
  };
}

const note =
  "Only explicit criteria are tested. Null means incomplete. Manual constraints require review. Outline box and arc lengths are estimates. Warnings use ERC plus the larger DRC count. No sourcing, model fit, physical or manufacturing certification.";
export async function verifyContract(ctx: BoardToolContext, args: unknown, signal?: AbortSignal) {
  return okResult({ ...(await verify(ctx, validated(one, args), signal)), note });
}

export async function compareDesigns(ctx: BoardToolContext, args: unknown, signal?: AbortSignal) {
  const { paths, ...checks } = validated(many, args);
  const projects = await Promise.all(paths.map((p) => projectFiles(p, ctx.home)));
  if (new Set(projects.map((p) => p.board ?? p.root)).size !== paths.length)
    stop("duplicate_candidate", "Select different candidates.");
  const candidates = [];
  for (const path of paths) {
    signal?.throwIfAborted();
    try {
      candidates.push(await verify(ctx, { path, ...checks }, signal));
    } catch (e) {
      signal?.throwIfAborted();
      if (!(e instanceof RefusalError) || e.refusal.code === "project_changed") throw e;
      candidates.push({ path, passed: null, refusal: e.refusal });
    }
  }
  const first = candidates[0];
  const deltas = [];
  for (const [i, c] of candidates.entries()) {
    if ("revision" in c && (await fingerprint(projects[i])) !== c.revision)
      stop("project_changed", "A candidate changed during comparison.");
    if (!("routing" in first) || !("routing" in c)) {
      deltas.push(null);
      continue;
    }
    const metrics = ["uniqueLengthMm", "overlapMm", "vias", "segments", "arcs", "bends"] as const;
    deltas.push({
      ...Object.fromEntries(metrics.map((k) => [k, Number((c.routing[k] - first.routing[k]).toFixed(6))])),
      warnings: c.warnings - first.warnings,
      errors: c.checks.refilled.errors - first.checks.refilled.errors,
      opens: c.checks.refilled.unconnected - first.checks.refilled.unconnected,
    });
  }
  const sameSavedIntent = candidates.every((c) => "intentRevision" in c && c.intentRevision === null)
    ? null
    : candidates.every(
        (c) => "intentRevision" in c && "intentRevision" in first && c.intentRevision === first.intentRevision,
      );
  return okResult({
    candidates,
    deltas,
    sameSavedIntent,
    note:
      "Deltas are relative to the first candidate. Different saved requirements or rules can affect results. Shorter routes alone do not establish superiority. " +
      note,
  });
}
