import { ErrorCode, McpError, type GetPromptResult, type Prompt } from "@modelcontextprotocol/sdk/types.js";

export const KICAD_PROMPT: Prompt = {
  name: "design_with_kicad",
  description: "Design in native KiCad with Python and HeyPCB engineering tools. Local files stay local until you authorize sync.",
  arguments: [
    { name: "brief", description: "Board requirements or requested change", required: true },
    { name: "path", description: "Local KiCad project folder, if already known" },
  ],
};

export const KICAD_WORKFLOW =
  "Choose your own implementation and verification methods. Native KiCad, Python with pcbnew and external design tools are all valid. " +
  "Preserve the brief independently and keep existing work intact. Any saved KiCad candidate can be checked with verify_design_contract, " +
  "compared with compare_designs or measured with evaluate_routing_quality. Use simulation when trusted models and test limits are available. " +
  "For optional parts or 3D lookup, lookup_board_part previews the exact API query. Obtain authorization before sending, spending, syncing, delegating or publishing.";

export function kicadPrompt(args?: Record<string, string>): GetPromptResult {
  if (!args?.brief?.trim()) throw new McpError(ErrorCode.InvalidParams, "brief is required");
  const text = [
    "Design brief: " + args.brief,
    ...(args.path ? ["KiCad project: " + args.path] : []),
    KICAD_WORKFLOW,
    "Optional checks include review_kicad_project locally and check_board or check_stock on HeyPCB. With permission, open_kicad_project binds a folder for two-way sync. New local edits can go up before a hosted call.",
    "Report the method, the checks that ran on the final files, assumptions, failures and missing evidence. Stop on sync conflicts and preserve both copies.",
  ].join("\n\n");
  return { messages: [{ role: "user", content: { type: "text", text } }] };
}
