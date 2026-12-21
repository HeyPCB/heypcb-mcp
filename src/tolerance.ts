/** Small deterministic corner sweeps on fresh exports. Never alter CAD values. */
import { z } from "zod";
import type { BoardToolContext } from "./board-tools.ts";
import { field, localTool, readIntent, stop, validated } from "./design-intent.ts";
import { projectFiles, inputsOf } from "./kicad-local.ts";
import { okResult, RefusalError } from "./refusal.ts";
import { simulationRequest, runTransient } from "./native-simulation.ts";

const variable = z.strictObject({ ref: field, percent: z.number().positive().lt(100) });
const sweep = simulationRequest.extend({
  tolerances: z
    .array(variable)
    .min(1)
    .max(3)
    .describe("One to three distinct automatic R/C/L references with symmetric tolerances in percent."),
  retryStepsMs: z
    .array(z.number().positive())
    .max(3)
    .optional()
    .describe("Optional alternative time steps for incomplete traces only, in order."),
});
export const TOLERANCE_TOOL = localTool(
  "simulate_tolerances",
  "Check component tolerance corners",
  "Run a nominal KiCad/ngspice simulation and every high/low combination of up to three passives. Same inputs as simulate_circuit_local plus tolerances. Incomplete traces cannot pass. No edits.",
  sweep,
  true,
);

export function corners(items: z.infer<typeof variable>[]) {
  if (new Set(items.map((x) => x.ref)).size !== items.length)
    stop("duplicate_reference", "Vary each component only once.");
  return [
    new Map<string, number>(),
    ...Array.from(
      { length: 2 ** items.length },
      (_, mask) =>
        new Map(items.map(({ ref, percent }, i) => [ref, 1 + ((mask & (1 << i) ? 1 : -1) * percent) / 100] as const)),
    ),
  ];
}

export async function simulateTolerances(ctx: BoardToolContext, args: unknown, signal?: AbortSignal) {
  const { tolerances, retryStepsMs = [], ...base } = validated(sweep, args);
  for (const step of retryStepsMs)
    if (base.stopMs / step < 10 || base.stopMs / step > 100000)
      stop("step_limit", "Retry steps must give 10 to 100000 time steps.");
  const p = await projectFiles(base.path, ctx.home);
  const revision = async () => JSON.stringify([await inputsOf("erc", p, false), (await readIntent(p.root))?.revision]);
  const initial = await revision();
  const runs = [];
  let identity: string | undefined;
  let bindings;
  for (const scale of corners(tolerances)) {
    const attempts = [];
    let result;
    for (const stepMs of new Set([base.stepMs ?? base.stopMs / 10000, ...retryStepsMs])) {
      signal?.throwIfAborted();
      try {
        result = await runTransient(ctx, { ...base, stepMs }, signal, scale);
        const key = JSON.stringify([result.schematicSha256, result.intentRevision, result.bindings.models]);
        if (identity !== undefined && identity !== key)
          stop("project_changed", "Schematic, model or intent changed between corners.");
        identity = key;
        bindings = {
          schematicSha256: result.schematicSha256,
          intentRevision: result.intentRevision,
          models: result.bindings.models,
          omissions: result.bindings.omissions,
        };
        attempts.push({ stepMs, status: "complete" });
        break;
      } catch (e) {
        signal?.throwIfAborted();
        if (!(e instanceof RefusalError) || e.refusal.code !== "incomplete_simulation") throw e;
        attempts.push({ stepMs, status: e.refusal.code, diagnostic: e.refusal.diagnostic });
      }
    }
    runs.push({
      nominal: scale.size === 0,
      multipliers: Object.fromEntries(scale),
      attempts,
      complete: !!result,
      passed: result?.passed ?? null,
      measurements: result?.measurements,
      checks: result?.checks,
      warnings: result?.warnings,
    });
  }
  if ((await revision()) !== initial) stop("project_changed", "Circuit inputs changed while checking tolerances.");
  const measurements = runs.flatMap((run) => run.measurements ?? []);
  const complete = runs.every((r) => r.complete);
  const passed = runs.some((r) => r.passed === false) ? false : runs.every((r) => r.passed === true) ? true : null;
  const ranges = [...new Set(measurements.map((row) => row.net).concat(base.probes))].map((net) => {
    const rows = measurements.filter((row) => row.net === net);
    return {
      net,
      ...Object.fromEntries(
        (["minV", "maxV", "meanV", "frequencyHz", "dutyPercent"] as const).map((key) => {
          const nums = rows.flatMap((r) => (r[key] === null ? [] : [r[key]]));
          return [key, nums.length ? { min: Math.min(...nums), max: Math.max(...nums), measured: nums.length } : null];
        }),
      ),
    };
  });
  return okResult({
    passed,
    complete,
    bindings,
    ranges,
    runs,
    note: "Nominal and endpoint combinations only. Ranges include completed measurements only. Check warnings, missing cycles, timestep sensitivity and model assumptions. Interior extrema, temperature and physical hardware are unverified.",
  });
}
