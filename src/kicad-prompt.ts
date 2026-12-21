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
  "For native KiCad design, keep the editable KiCad files in their folder. Use your own Python, pcbnew, geometry and routing tools. " +
  "Use save_design_intent to read or keep the original brief, requiredParts, pad nets and performance targets. Never overwrite it to silence a failure. " +
  "Use create_schematic_local for a new label-wired sheet in an empty folder. Use inspect_geometry_local on the saved board and route_nets_local to preview selected airwires. " +
  "Inspect the preview before applying its revision. Use simulate_circuit_local for circuits with explicit trusted models and limits. Save edits before checking. " +
  "Run review_kicad_project with the saved checklist or explicit requiredParts before and after edits, and inspect render_local. " +
  "With upload permission, use open_kicad_project to bind the folder. Use its project id for HeyPCB calls, which sync files. " +
  "Review hosted costs first. Do not publish or delegate the design unless requested.";

export function kicadPrompt(args?: Record<string, string>): GetPromptResult {
  if (!args?.brief?.trim()) throw new McpError(ErrorCode.InvalidParams, "brief is required");
  const text = [
    "Design brief: " + args.brief,
    ...(args.path ? ["KiCad project: " + args.path] : []),
    KICAD_WORKFLOW,
    "For an existing board inspect board_facts_local and save a baseline. Keep existing placement, copper and user edits unless the brief changes them. For a new board create the native project and schematic locally.",
    "With authorized HeyPCB access, resolve critical components before layout using search_parts, get_part, read_datasheet and list_blocks. Confirm each pin map and land pattern. Record any part you cannot source or place. Do not infer requirements solely from what survived in the board.",
    "When synced, save_checkpoint before risky changes. Use check_placement before routing. Use inspect_net and check_routing against the declared constraints. Use route_board on selected nets only if routing assistance is wanted. Reload changed files before editing. Stop on sync conflicts and preserve both copies.",
    "Run the authorized hosted checks with check_board kind verify, check_stock and check_board kind fab. Recheck the final local files after sync. Report local results, excluded findings, hosted revision, missing checks and fabrication blockers separately. A routed board may still be incomplete. Export with export_local when requested.",
  ].join("\n\n");
  return { messages: [{ role: "user", content: { type: "text", text } }] };
}
