/** A preview is entirely local. A matching revision selects one existing
 * hosted API tool, using the same identity and spending checks as a direct call. */
import { z } from "zod";
import { boardParts } from "./assembly.ts";
import type { BoardToolContext } from "./board-tools.ts";
import { field, localTool, stop, validated } from "./design-intent.ts";
import { readBoard, sha256, utf8, type BoardFile } from "./board-scan.ts";
import { find, findAll, value, type Node } from "./sexpr.ts";
import { layerOf, layersOf, placementOf, point } from "./board-model.ts";
import { projectFiles } from "./kicad-local.ts";
import { okResult, refusalResult } from "./refusal.ts";

const request = z.strictObject({
  path: z.string().min(1),
  ref: field.max(64),
  kind: z.enum(["part", "model"]),
  query: field.max(120).optional().describe("Override the MPN or fitted value for part search only."),
  sendRevision: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional()
    .describe(
      "Omit for a free local preview. Only with authorization, repeat with this revision to send the displayed query to HeyPCB. Charges can apply.",
    ),
});
export const LOOKUP_TOOL = {
  ...localTool("lookup_board_part", "Preview a component or STEP search", "", request),
  description:
    "Preview a part or 3D model query from a KiCad footprint by reference, for free. Only sendRevision sends it to the HeyPCB search_parts or find_part_model API. Costs may apply. Never uploads a board or downloads a file. Use get_part_model separately for a licensed STEP link.",
  annotations: { openWorldHint: true, destructiveHint: false, readOnlyHint: true, idempotentHint: false },
};

const round = (n: number) => Math.round(n * 1e6) / 1e6;
function modelPad(fp: Node, n: Node) {
  const center = point(find(n, "at")),
    size = point(find(n, "size"));
  const drill = find(n, "drill");
  const back = layerOf(fp) === "B.Cu";
  const layers = layersOf(n);
  const layer =
    n[2] === "thru_hole"
      ? "through"
      : n[2] === "np_thru_hole"
        ? "npth"
        : layers.includes(layerOf(fp))
          ? "top"
          : layers.includes(back ? "F.Cu" : "B.Cu")
            ? "bottom"
            : null;
  const angle = ((placementOf(n).deg - placementOf(fp).deg) * Math.PI) / 180;
  const shape = String(n[3]);
  if (
    !center ||
    !size ||
    !layer ||
    find(n, "padstack") ||
    !["circle", "oval", "rect", "roundrect", "trapezoid", "chamfered_rect"].includes(shape) ||
    value(drill) === "oval" ||
    find(n, "chamfer")
  )
    stop(
      "unsupported_land",
      "Cannot represent this pad accurately.",
      "Use find_part_model directly with measured local pad boxes.",
    );
  const c = Math.abs(Math.cos(angle)),
    s = Math.abs(Math.sin(angle));
  const [a, b] = size;
  const w = shape === "oval" ? Math.min(a, b) + Math.abs(a - b) * (a > b ? c : s) : a * c + b * s;
  const h = shape === "oval" ? Math.min(a, b) + Math.abs(a - b) * (a > b ? s : c) : b * c + a * s;
  const diameter = drill ? Number(value(drill)) : undefined;
  const number = utf8(value(n) ?? "");
  if (
    number.length > 32 ||
    !center.every((x) => Math.abs(x) <= 500) ||
    ![w, h].every((x) => x >= 0.001 && round(x) <= 200) ||
    (diameter !== undefined && !(diameter > 0 && diameter <= 200))
  )
    stop("unsupported_land", "Pad measurements exceed the model search limits.");
  return {
    number,
    x: center[0],
    y: back ? -center[1] : center[1],
    w: round(w),
    h: round(h),
    shape,
    layer,
    ...(diameter === undefined ? {} : { drill: diameter }),
  };
}

export function prepareQuery(board: BoardFile, a: z.infer<typeof request>) {
  const matches: Node[] = [];
  boardParts(board, (p, fp) => {
    if (p.ref === a.ref) matches.push(fp);
  });
  if (matches.length !== 1) stop("ambiguous_reference", "Expected exactly one footprint for " + a.ref);
  const fp = matches[0];
  const property = (key: string) =>
    utf8(value(findAll(fp, "property").find((t) => value(t)?.toLowerCase() === key) ?? null, 2) ?? "").trim();
  const fitted = property("value");
  const fpid = utf8(value(fp) ?? "");
  if (a.kind === "part") {
    const query = a.query ?? (property("mpn") || property("manufacturer part number") || fitted);
    if (!query || query.length > 120 || /[\x00-\x1f]/.test(query))
      stop("invalid_query", "Provide a single-line part query up to 120 characters.");
    return { tool: "search_parts", args: { query } } as const;
  }
  if (a.query) stop("bad_arguments", "A text query applies only to a part search.");
  const pads = findAll(fp, "pad");
  if (!pads.length || pads.length > 2000 || fpid.length > 200 || fitted.length > 200)
    stop("unsupported_land", "Footprint is outside the model search limits.");
  return {
    tool: "find_part_model",
    args: { ref: a.ref, fpid, value: fitted, units: "mm", pads: pads.map((n) => modelPad(fp, n)) },
  } as const;
}

export async function lookupBoardPart(ctx: BoardToolContext, args: unknown, signal?: AbortSignal) {
  const a = validated(request, args),
    p = await projectFiles(a.path, ctx.home);
  if (!p.board) stop("board_missing", "Select a saved KiCad PCB.");
  const b = await readBoard(p.board);
  const preview = prepareQuery(b, a);
  const revision = sha256(Buffer.from(JSON.stringify([ctx.config.apiBase, b.sha256, a.ref, preview])));
  if (!a.sendRevision)
    return okResult({
      sent: false,
      revision,
      boardSha256: b.sha256,
      ...preview,
      note: "Review the exact query and pricing before sending. Match candidates are suggestions. Verify the package, transform and licence before using get_part_model.",
    });
  if (revision !== a.sendRevision)
    stop("lookup_changed", "The board, service or request changed.", "Preview the current arguments again.");
  if (!ctx.remote || !ctx.spend) stop("remote_unavailable", "HeyPCB is unavailable.", "Check the server connection.");
  const prepared = ctx.spend.prepare(preview.tool, ctx.meta);
  if ("refusal" in prepared) return refusalResult(prepared.refusal);
  signal?.throwIfAborted();
  const result = await ctx.remote.callTool(preview.tool, preview.args, {
    signal,
    meta: prepared.meta,
    onProgress: ctx.progress,
  });
  await ctx.spend.record(result, preview.tool, prepared.meta);
  return result;
}
