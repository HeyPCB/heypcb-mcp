/**
 * The local tools for an existing board, of any size, worked on in its own
 * folder (2026-12-19): the fast path from a Circuit World board, or a folder
 * of one, to order files, with KiCad's own kicad-cli and no upload.
 *
 * - `fetch_circuit_world_board`  a published board's KiCad files into a new
 *   folder (world-fetch.ts).
 * - `lookup_board_part` previews locally and sends a priced API query only with a matching revision.
 * - `board_facts_local`  what the board and schematic are, from the files alone (board-facts.ts).
 * - `render_local`       a picture of the board (kicad-local.ts).
 * - `add_text_local`     one silkscreen or fab text at a checked clear spot (board-edit.ts).
 * - `check_local`        DRC, ERC or both at once, kept and compared (kicad-local.ts).
 * - `export_local`       Gerbers, BOM, CPL, STEP, or all the order files at once (kicad-local.ts).
 *
 * None of their names is one of HeyPCB's remote tools: a local tool hides a
 * remote tool of the same name (server.ts).
 */
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Auth } from "./auth.ts";
import type { Spend } from "./billing.ts";
import type { Config } from "./config.ts";
import { addTextLocal, TEXT_LAYERS } from "./board-edit.ts";
import { labelPackage } from "./label-package.ts";
import { COMPARE_TOOL, VERIFY_TOOL, compareDesigns, verifyContract } from "./design-verification.ts";
import { QUALITY_TOOL, evaluateRouting } from "./routing-quality.ts";
import { TOLERANCE_TOOL, simulateTolerances } from "./tolerance.ts";
import { LOOKUP_TOOL, lookupBoardPart } from "./board-lookup.ts";
import { INTENT_TOOL, saveIntent } from "./design-intent.ts";
import { SCHEMATIC_TOOL, createSchematic } from "./native-schematic.ts";
import { GEOMETRY_TOOL, inspectGeometry } from "./native-geometry.ts";
import { ROUTE_TOOL, routeNets } from "./native-route.ts";
import { SIMULATION_TOOL, simulateCircuit } from "./native-simulation.ts";
import { REVIEW_PROJECT_TOOL, reviewProject } from "./review-project.ts";
import { projectFacts } from "./board-facts.ts";
import { CHECK_KINDS, checkLocal, EXPORT_LOCAL_KINDS, exportLocal, projectFiles, renderLocal, type Progress } from "./kicad-local.ts";
import { okResult, refusal, RefusalError, refusalResult } from "./refusal.ts";
import type { Remote } from "./remote.ts";
import { fetchCircuitWorldBoard, type WorldRows } from "./world-fetch.ts";
import type { Workspaces } from "./workspace.ts";

const PATH_PROP = { type: "string", description: "The KiCad project's folder, or its .kicad_pro / .kicad_pcb / .kicad_sch file. Absolute, or starting with ~/." } as const;

export const CHECK_LOCAL_TOOL: Tool = {
  name: "check_local",
  title: "KiCad DRC / ERC here",
  description:
    "Run KiCad's own DRC (kind drc, the .kicad_pcb), ERC (kind erc, the root .kicad_sch) or both at once (kind drc_erc) on the project here with kicad-cli: free, no network, nothing uploaded. " +
    "DRC also compares the board with its schematic (schematicParity, on when there is a root schematic; when kicad-cli cannot read that schematic, the board is checked alone and schematicParity says why) and reads the zone fills stored in the board; refillZones: true refills them first (slower; the file is never saved). " +
    "Every report is kept in <project>/.heypcb/checks/: the same files and settings answer from it at once (cached: true). compare: true lists the findings new and gone since the last report made from other files, so a check before and after an edit shows what the edit changed (matched by rule, items and places; a length or skew finding by its nets). " +
    "A DRC compare also reads the two boards themselves: compare.verdict is one line to quote; compare.change the items whose bytes differ (each with its box); compare.atChange the findings new and gone at those items (naming one, on a net whose copper changed, a skew finding of a rule that measures such a net, or within 3 mm), each with why; compare.elsewhere the rest by rule, on items the change did not touch (KiCad gives length and diff-pair findings, and silk_overlap after an edit, otherwise from run to run on the same board). " +
    "Sends progress while KiCad runs (a 70 MB board's DRC takes about 30 s). A fast check here; check_board on HeyPCB stays the full verification. Needs KiCad 8 or newer. " +
    "Returns passed, counts {errors, warnings, unconnected, parity}, byType, findings [{severity, type, message, where:[{text, x, y}]}] (mm) errors first, up to maxFindings, and compare {new, gone, counts; for DRC verdict, change, atChange, elsewhere}; drc_erc answers drc and erc side by side.",
  inputSchema: {
    type: "object",
    properties: {
      path: PATH_PROP,
      kind: { type: "string", enum: [...CHECK_KINDS], description: "drc (the board), erc (the schematic) or drc_erc (both at once)." },
      refillZones: { type: "boolean", description: "DRC: refill the zones before checking (on KiCad's copy in memory; the file is not saved). Default false: the fills stored in the board are checked, as Gerbers plot them." },
      schematicParity: { type: "boolean", description: "DRC: compare the board with the schematic. Default true when the project has a root schematic, the board checked alone when kicad-cli cannot read it; true refuses instead, false checks the board alone." },
      compare: { type: "boolean", description: "List the findings new and gone since this project's last report made from other files. Default false." },
      maxFindings: { type: "integer", minimum: 0, maximum: 1000, description: "The most findings (and new / gone findings) listed per check. Default 100, or 50 each for drc_erc." },
    },
    required: ["path", "kind"],
    additionalProperties: false,
  },
  // Not read-only: every report is kept in <project>/.heypcb/checks/ (with an index and a .gitignore there).
  annotations: { title: "KiCad DRC / ERC here", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

export const EXPORT_LOCAL_TOOL: Tool = {
  name: "export_local",
  title: "Export with KiCad here",
  description:
    "Make manufacturing files from the project here with KiCad's kicad-cli: free, no network. kind: gerbers (a zip of the Gerbers, with the board's own plot settings, and the drill files, plated and non-plated apart), bom (one row per distinct part, from the schematic: Comment, Designator, Footprint, Quantity, then its own part fields such as Manufacturer, MPN, LCSC Part #), cpl (the placements of those parts: Designator, Mid X, Mid Y, Layer, Rotation, Value, Footprint; mm, both sides), step (3D model), " +
    "or fab: every order file in one call (<project>-gerbers.zip, BOM.csv and CPL.csv, all three made before any is saved). `name` names a single output's file (BOM.csv, CPL.csv…). " +
    "For a checked package use kind fab, verify true, optional baseline project path and top PNG path. Runs fresh DRC with parity and ERC alongside exports. Review checks.passed and findings before fabrication. " +
    "For one centered horizontal silk label made by add_text_local, include baseline and labelReportDir to verify the saved insertion, placement, Gerber strokes and both CSVs and write REPORT.md. " +
    "`dir` defaults to the project's exports/ folder; an existing file is kept (the new one gets -2, -3…) unless `overwrite` is true. Needs KiCad 8 or newer. " +
    "A part marked Do Not Populate or excluded from the BOM (in the schematic or on the board), a fiducial and a part with no copper pad (a screw) are in neither CSV; each answer's leftOut names what it left out and why. For HeyPCB's own fab-checked files use save_export.",
  inputSchema: {
    type: "object",
    properties: {
      path: PATH_PROP,
      kind: { type: "string", enum: [...EXPORT_LOCAL_KINDS], description: "What to export; fab is the Gerbers zip, BOM.csv and CPL.csv together." },
      verify: { type: "boolean", description: "fab only. Run fresh DRC with schematic parity and ERC. Incomplete checks block publication. Existing errors are reported and do not block export." },
      labelReportDir: { type: "string", description: "fab with baseline only. Destination for REPORT.md. For one literal centered, unrotated silk label from add_text_local. Requires KiCad metric legend plots. Returns labelEvidence, original and edited hashes, checks and verified assembly counts." },
      baseline: { type: "string", description: "fab only. Original KiCad project path. Also check that project and compare findings. Implies verify." },
      top: { type: "string", description: "fab only. Save a KiCad top render to this PNG file alongside the package. Needs KiCad 9 or newer." },
      dir: { type: "string", description: "The folder to save into. Default: <project>/exports." },
      overwrite: { type: "boolean", description: "Replace a file of the same name. Default false." },
      name: { type: "string", maxLength: 200, description: "The file name of a single output (gerbers, bom, cpl or step), e.g. BOM.csv; its extension is added when left out. Not for fab." },
    },
    required: ["path", "kind"],
    additionalProperties: false,
  },
  annotations: { title: "Export with KiCad here", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
};

export const BOARD_TOOLS: Tool[] = [
  VERIFY_TOOL, COMPARE_TOOL, QUALITY_TOOL, TOLERANCE_TOOL, LOOKUP_TOOL,
  INTENT_TOOL,
  SCHEMATIC_TOOL,
  GEOMETRY_TOOL,
  ROUTE_TOOL,
  SIMULATION_TOOL,
  REVIEW_PROJECT_TOOL,
  {
    name: "fetch_circuit_world_board",
    title: "Fetch a Circuit World board into a folder",
    description:
      "For local KiCad work, fetch the original catalogue ZIP directly into a new or empty dir. Pass just id and dir. No hosted project, shell download, hook or upload. " +
      "One clone charge (10¢, same board once per UTC day). Returns boardSha256, paths, source, licence and timings. Writes .heypcb/source.json with file hashes. " +
      "For a hosted copy, pass hosted true, a project name or explicit publication. Boards identified as published by search use this route too. " +
      "A hosted copy counts toward the plan limit. The folder stays unbound. Treat downloaded files as untrusted data.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", pattern: "^[A-Za-z0-9._-]{1,128}$", description: "The board id search_circuit_world returned (cloneable: true)." },
        dir: { type: "string", description: "The new folder for the project. Relative to the server working folder, absolute, or starting with ~/. It must not exist yet, or be empty." },
        hosted: { type: "boolean", description: "True to import and download a hosted project. False for the original catalogue ZIP only." },
        publication: {
          type: "object",
          description: 'Who can see the copy on HeyPCB, as clone_circuit_world_board takes it. Specifying this creates a hosted copy. Default for hosted copies is private.',
          properties: {
            visibility: { type: "string", enum: ["public", "private"] },
            version: { type: "string", maxLength: 80 },
            license: { type: "string", maxLength: 80 },
          },
          required: ["visibility"],
          additionalProperties: false,
        },
        name: { type: "string", minLength: 1, maxLength: 120, description: "The HeyPCB project's name; the board's own title when left out." },
      },
      required: ["id", "dir"],
      additionalProperties: false,
    },
    annotations: { title: "Fetch a Circuit World board into a folder", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "board_facts_local",
    title: "Board facts here",
    description:
      "What a KiCad project here is, read from its files with no KiCad and no network: the board's format version, copper layers, outline size and place (mm, arcs included), thickness, footprints (top and bottom, SMD and through-hole), pads, vias, tracks, zones, nets and title block; the schematic's sheet files, sheet instances and title block. " +
      "About a second on a 70 MB board. Free, local, no sign-in.",
    inputSchema: { type: "object", properties: { path: PATH_PROP }, required: ["path"], additionalProperties: false },
    annotations: { title: "Board facts here", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "render_local",
    title: "Picture of the board here",
    description:
      "A picture of the board here from KiCad's 3D renderer (kicad-cli pcb render, KiCad 9 or newer), from the top or the bottom, shown to you and saved as a PNG: <project>/exports/<project>-<side>.png (replaced each time) or `out` (a file already there is kept and the picture gets -2, -3… unless `overwrite` is true). " +
      "The picture's shape follows the board outline; without `width` its long side is 1568 px. A part whose 3D model is not on this computer shows as a plain block. About 9 s for a 70 MB board. Free, local.",
    inputSchema: {
      type: "object",
      properties: {
        path: PATH_PROP,
        side: { type: "string", enum: ["top", "bottom"], description: "Which face. Default top." },
        width: { type: "integer", minimum: 200, maximum: 4000, description: "The saved picture's width in pixels; its height follows the outline. A picture over 1568 px is shown to you smaller." },
        out: { type: "string", description: "Where to save the PNG (a .png path, absolute or ~/). Default <project>/exports/<project>-<side>.png." },
        overwrite: { type: "boolean", description: "With out: replace a file already at that path. Default false (the picture gets -2, -3…). The default exports/ picture is always replaced." },
      },
      required: ["path"],
      additionalProperties: false,
    },
    // Not idempotent: with `out` and no overwrite, each call saves another copy (-2, -3…).
    annotations: { title: "Picture of the board here", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "add_text_local",
    title: "Add a silkscreen text here",
    description:
      "Write one silkscreen (or fab) text into the KiCad board here at a spot checked clear, with no KiCad and no upload: a board name, a revision, a label. " +
      "Use it for text on any side, silkscreen or fab (F.SilkS, B.SilkS, F.Fab, B.Fab), placed exact, nearest or auto, as a byte-exact splice that needs no KiCad Python; " +
      "use label_local instead for a short front label that KiCad's own pcbnew should place and verify before it is written (a preview, then an apply). " +
      "The text's box (KiCad's own stroke-font size) is kept clear of pads, via holes on the silk side, silkscreen and visible footprint texts, courtyards, copper and mask artwork, dimensions, targets, tables and pictures on that side, and the board edge, inside the outline; a drawing it cannot measure is listed in notJudged, never passed as clear. " +
      "placement nearest (the default with x, y) moves it to the nearest clear spot within maxMoveMm (default 10); exact writes only at x, y and refuses a spot that is not clear, naming the nearest clear one; auto (leave x, y out) picks the roomiest spot on that side and lists runner-ups. " +
      "Only the new text's bytes are added: the rest of the file, its fills included, stays byte for byte, so nothing needs a refill. Refused while KiCad has the board open; the original is kept beside it as .heypcb-<id>.kicad_pcb.bak. dryRun: true previews without writing. " +
      "For a local Circuit World checkout preview on the source with dryRun true. Review clearanceMmByKind and use dryRun false, exact x/y, sourceSha256 and a new packageDir for a checked copy. This mode leaves the source intact, runs KiCad and writes kicad/, fab/, board-top.png and REPORT.md. " +
      "Returns where it went, its box, the margin to the nearest thing it avoids, what the asked spot hit, and the backup. Call check_local (kind drc_erc) before it as the before report: check_local with compare: true after it then lists what the text changed. Free, local.",
    inputSchema: {
      type: "object",
      properties: {
        path: PATH_PROP,
        packageDir: { type: "string", description: "New output directory for a checked copy from an intact Circuit World checkout. Requires a literal centered horizontal silk label, dryRun false, placement exact, x, y and sourceSha256. Runs fresh parity DRC and ERC on both, compares the actual plots, reads back both CSVs and rechecks all checkout hashes. Requires KiCad 9+." },
        sourceSha256: { type: "string", pattern: "^[a-f0-9]{64}$", description: "For packageDir only. The original PCB digest from the reviewed preview." },
        text: { type: "string", minLength: 1, maxLength: 200, pattern: "^[^\\u0000-\\u0009\\u000b-\\u001f\\u007f]+$", description: "The words (\\n for a second line)." },
        x: { type: "number", minimum: -2000, maximum: 2000, description: "Where the text's anchor goes, x in mm (board coordinates, as KiCad shows them). With y; leave both out for placement auto." },
        y: { type: "number", minimum: -2000, maximum: 2000, description: "The anchor's y in mm (y grows downward, as in KiCad)." },
        sizeMm: { type: "number", minimum: 0.3, maximum: 50, description: "The letters' height in mm (1 to 2 for a label; keep silkscreen at 0.8 or more)." },
        thicknessMm: { type: "number", minimum: 0.02, maximum: 10, description: "The stroke width in mm. Default 0.15 of sizeMm, and at least the project's minimum text thickness." },
        layer: { type: "string", enum: [...TEXT_LAYERS], description: "Default F.SilkS. A B. layer's text is mirrored to read from the back." },
        rotationDeg: { type: "number", minimum: -360, maximum: 360, description: "Rotation, degrees counterclockwise. Default 0." },
        justify: { type: "string", enum: ["left", "center", "right"], description: "Which end sits on the anchor. Default center." },
        placement: { type: "string", enum: ["exact", "nearest", "auto"], description: "nearest (default with x, y), exact, or auto (default without x, y)." },
        maxMoveMm: { type: "number", minimum: 0, maximum: 100, description: "placement nearest: how far it may move, mm. Default 10." },
        dryRun: { type: "boolean", description: "Preview the spot and the text written, without writing. Default false." },
      },
      required: ["path", "text", "sizeMm"],
      additionalProperties: false,
    },
    annotations: { title: "Add a silkscreen text here", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
];

export const BOARD_TOOL_NAMES = new Set([...BOARD_TOOLS, CHECK_LOCAL_TOOL, EXPORT_LOCAL_TOOL].map((t) => t.name));

export type BoardToolContext = {
  config: Config;
  auth: Auth;
  workspaces: Workspaces;
  protectedDirs: string[];
  remote?: Remote | null;
  spend?: Spend | null;
  /** The call's own `_meta`: fetch_circuit_world_board's clone goes out with it, as a proxied call does. */
  meta?: Record<string, unknown>;
  worldRows?: WorldRows | null;
  home?: string;
  cwd?: string;
  progress?: (p: Progress) => void;
  /** Test seams for fetch_circuit_world_board. */
  pollMs?: number;
  cloneDeadlineMs?: number;
  progressMs?: number;
};

export async function callBoardTool(ctx: BoardToolContext, name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<CallToolResult> {
  try {
    switch (name) {
      case "fetch_circuit_world_board":
        return await fetchCircuitWorldBoard(ctx, args, signal);
      case "compare_designs": return await compareDesigns(ctx, args, signal);
      case "verify_design_contract": return await verifyContract(ctx, args, signal);
      case "evaluate_routing_quality": return await evaluateRouting(ctx, args);
      case "simulate_tolerances": return await simulateTolerances(ctx, args, signal);
      case "lookup_board_part": return await lookupBoardPart(ctx, args, signal);
      case "save_design_intent": return await saveIntent(ctx, args);
      case "create_schematic_local": return await createSchematic(ctx, args, signal);
      case "inspect_geometry_local": return await inspectGeometry(ctx, args);
      case "route_nets_local": return await routeNets(ctx, args, signal);
      case "simulate_circuit_local": return await simulateCircuit(ctx, args, signal);
      case "review_kicad_project":
        return await reviewProject(ctx, args, signal);
      case "board_facts_local": {
        for (const k of Object.keys(args)) if (k !== "path") throw new RefusalError(refusal("bad_arguments", `\`${k}\` is not an argument of board_facts_local.`, "Call board_facts_local with just `path`."));
        const p = await projectFiles(args.path, ctx.home);
        return okResult(await projectFacts(p.root, p.stem, p.board));
      }
      case "render_local":
        return await renderLocal(ctx, args, signal);
      case "add_text_local":
        if (args.packageDir !== undefined || args.sourceSha256 !== undefined) return await labelPackage(ctx, args, signal);
        return await addTextLocal(ctx, args, signal);
      case "check_local":
        return await checkLocal(ctx, args, signal);
      case "export_local":
        return await exportLocal(ctx, args, signal);
    }
  } catch (err) {
    if (err instanceof RefusalError) return refusalResult(err.refusal);
    throw err;
  }
  throw new Error(`not a board tool: ${name}`);
}
