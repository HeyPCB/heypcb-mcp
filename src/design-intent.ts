/** User-supplied requirements are independent of the generated CAD files. */
import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { BoardToolContext } from "./board-tools.ts";
import { sha256 } from "./board-scan.ts";
import { refusal, RefusalError, okResult } from "./refusal.ts";
import { resolveTargetDir, writeAtomic } from "./safe-path.ts";

export const field = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[^\x00-\x1f\x7f]+$/);
export const part = z.strictObject({
  ref: field.describe("Fitted reference, e.g. U1."),
  value: field.optional(),
  footprint: field.optional(),
  symbol: field.optional().describe("Library ID for schematic generation."),
  pads: z
    .array(z.strictObject({ pad: field, net: field }))
    .min(1)
    .max(512)
    .optional()
    .describe("Exact board net names, including any sheet path."),
});
export const target = z.strictObject({
  net: field,
  metric: z.enum(["frequencyHz", "dutyPercent", "minV", "maxV", "meanV"]),
  min: z.number().optional(),
  max: z.number().optional(),
  fromMs: z.number().nonnegative().optional(),
  toMs: z.number().positive().optional(),
});
const intent = z.strictObject({
  brief: z.string().trim().min(1).max(4096),
  requiredParts: z.array(part).min(1).max(256),
  constraints: z.array(field).max(100).optional().describe("Mechanical and layout instructions for human review."),
  performance: z.array(target).max(64).optional().describe("Simulation limits, checked explicitly by simulate_circuit_local."),
});
export type Intent = z.infer<typeof intent>;
export type Target = z.infer<typeof target>;
const request = z.strictObject({
  path: z.string().min(1).describe("Single-project folder. Can be new."),
  intent: intent.optional().describe("Omit to read the current checklist and revision."),
  expectedRevision: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional()
    .describe("Required when replacing an existing checklist."),
});

export function localTool(
  name: string,
  title: string,
  description: string,
  schema: z.ZodType,
  readOnly = false,
  replaces = false,
): Tool {
  return {
    name,
    title,
    description: description + " Local only, no upload or charge.",
    inputSchema: z.toJSONSchema(schema, { target: "draft-7" }) as Tool["inputSchema"],
    annotations: { readOnlyHint: readOnly, destructiveHint: replaces, openWorldHint: false },
  };
}
export const INTENT_TOOL = localTool(
  "save_design_intent",
  "Keep the original design checklist",
  "Save a brief, fitted parts, pad nets and optional performance limits in .heypcb/design-intent.json. Review automatically checks saved parts. Use path alone to read. Replacements require the last revision.",
  request,
  false,
  true,
);

export function stop(
  code: string,
  message: string,
  fix = "Correct the arguments and try again.",
  extra: Record<string, unknown> = {},
): never {
  throw new RefusalError(refusal(code, message, fix, extra));
}
export function validated<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const r = schema.safeParse(input);
  if (!r.success) {
    const e = r.error.issues[0];
    stop("bad_arguments", e.path.join(".") + " " + e.message);
  }
  return r.data;
}

export function checkTargets(rows: Target[]) {
  for (const r of rows) {
    if (
      (r.min === undefined && r.max === undefined) ||
      (r.min !== undefined && r.max !== undefined && r.min > r.max) ||
      (r.toMs !== undefined && (r.fromMs ?? 0) >= r.toMs)
    )
      stop("invalid_measurement_target", "Provide min or max and an increasing measurement window.");
  }
}
function validateIntent(v: Intent) {
  if (new Set(v.requiredParts.map((p) => p.ref)).size !== v.requiredParts.length)
    stop("duplicate_reference", "Each reference must occur once.");
  for (const p of v.requiredParts)
    if (p.pads && new Set(p.pads.map((t) => t.pad)).size !== p.pads.length)
      stop("duplicate_pad", p.ref + " has duplicate pad requirements.");
  checkTargets(v.performance ?? []);
  return v;
}

const fileName = "design-intent.json";
const maxBytes = 1024 * 1024;
async function intentDir(root: string, make: boolean) {
  const dir = path.join(root, ".heypcb");
  if (make)
    await fs.mkdir(dir, { mode: 0o700 }).catch((e) => {
      if (e.code !== "EEXIST") throw e;
    });
  const st = await fs.lstat(dir).catch((e) => {
    if (e.code !== "ENOENT") throw e;
  });
  if (!st) return null;
  if (!st.isDirectory() || (await fs.realpath(dir)) !== dir)
    stop("unsafe_intent", "Expected a real .heypcb folder.", "Remove the link or use an ordinary project copy.");
  return dir;
}
export async function readIntent(root: string) {
  const dir = await intentDir(root, false);
  if (!dir) return null;
  const file = path.join(dir, fileName);
  const st = await fs.lstat(file).catch((e) => {
    if (e.code !== "ENOENT") throw e;
  });
  if (!st) return null;
  if (!st.isFile() || st.nlink !== 1 || st.size > maxBytes) stop("unsafe_intent", "Expected an ordinary checklist up to 1 MiB.");
  const bytes = await fs.readFile(file);
  try {
    const stored = z.strictObject({ version: z.literal(1), intent }).parse(JSON.parse(bytes.toString()));
    return { revision: sha256(bytes), intent: validateIntent(stored.intent) };
  } catch {
    stop(
      "invalid_intent",
      "The saved checklist cannot be validated.",
      "Inspect .heypcb/design-intent.json. A broken checklist cannot be silently skipped.",
    );
  }
}

export async function saveIntent(ctx: BoardToolContext, args: unknown) {
  const a = validated(request, args);
  const root = await resolveTargetDir(a.path, { ...ctx, make: !!a.intent });
  if (!a.intent) return okResult({ saved: false, ...((await readIntent(root)) ?? { intent: null, revision: null }) });
  const bytes = Buffer.from(JSON.stringify({ version: 1, intent: validateIntent(a.intent) }, null, 2) + "\n");
  if (bytes.length > maxBytes) stop("intent_too_large", "Limit the checklist to 1 MiB.");
  const dir = (await intentDir(root, true))!;
  const lock = path.join(dir, fileName + ".lock");
  const handle = await fs
    .open(lock, "wx", 0o600)
    .catch(() => stop("intent_busy", "Cannot lock the checklist.", "Check permissions or wait for the other writer."));
  try {
    const current = await readIntent(root);
    const revision = sha256(bytes);
    if (current?.revision === revision) return okResult({ saved: false, unchanged: true, revision });
    if (current?.revision !== a.expectedRevision)
      stop("intent_changed", "The saved checklist differs.", "Read with path only before replacing.", {
        revision: current?.revision ?? null,
      });
    const result = await writeAtomic(
      dir,
      fileName,
      (async function* () {
        yield bytes;
      })(),
      !!current,
    );
    return okResult({ saved: true, revision, path: result.path, parts: a.intent.requiredParts.length });
  } finally {
    await handle.close();
    await fs.unlink(lock);
  }
}
