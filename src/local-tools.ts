/**
 * The tools only a LOCAL server can offer, because they touch this
 * computer's files:
 *
 * - `open_kicad_project`  bind a KiCad project folder to one HeyPCB project
 *   and keep the two in step (workspace.ts); the usual way in.
 * - `upload_project`       a one-off copy on HeyPCB of a KiCad project, or of
 *   an Altium, Eagle or EasyEDA board (board-files.ts), which HeyPCB converts,
 *   or of Altium schematic sheets with no board (board-files.ts, 2026-11-30).
 *   `upload_kicad_project`, its old name, is the same tool.
 * - `save_export`          a HeyPCB export saved to a folder here.
 * - `install_parts`        HeyPCB parts into the project's own libraries (library.ts).
 * - `check_local`, `export_local`  KiCad's own kicad-cli, free, no network (kicad-cli.ts).
 * - `restore_local`        put back files a sync backed up.
 *
 * The REST calls use the same bearer the proxy uses; none of these does any
 * design work itself.
 */
import { randomUUID } from "node:crypto";
import { promises as fsp } from "node:fs";
import path from "node:path";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Auth } from "./auth.ts";
import { projectUrl, type Config } from "./config.ts";
import { anySignal, chunksOf, networkRefusal, neverSent, responseRefusal, sleep } from "./http.ts";
import { runCheck, runExport, LOCAL_EXPORT_KINDS, type LocalExportKind } from "./kicad-cli.ts";
import { collectBoard, designAtFile, designInFolder, listedBoardPaths, locateUpload, projectBoards, realPath, within, type AltiumSheets, type BoardFormat, type ForeignDesign, type UploadTarget } from "./board-files.ts";
import { collectKicadArchive } from "./kicad-archive.ts";
import { collectProject, expandHome, locateProject, MAX_PROJECT_BYTES, tilde, type Collection } from "./kicad-files.ts";
import { okResult, refusal, RefusalError, refusalResult, type Refusal } from "./refusal.ts";
import { resolveTargetDir, safeFileName, writeAtomic } from "./safe-path.ts";
import { FileApi, ignoreInGit, keepLocal, listBackups, NEW_SUFFIX, pull, push, restore, Workspace, WORKSPACE_DIR, Workspaces } from "./workspace.ts";
import { buildZip, ZipLimitError } from "./zip.ts";

export const EXPORT_KINDS = ["gerbers", "kicad", "bom", "cpl", "step"] as const;
type ExportKind = (typeof EXPORT_KINDS)[number];
const EXPORT_EXT: Record<ExportKind, string> = { gerbers: ".zip", kicad: ".zip", bom: ".csv", cpl: ".csv", step: ".step" };

const PATH_PROP = { type: "string", description: "The KiCad project's folder, or its .kicad_pro / .kicad_pcb / .kicad_sch file. Absolute, or starting with ~/." } as const;

const UPLOAD_SCHEMA: Tool["inputSchema"] = {
  type: "object",
  properties: {
    path: {
      type: "string",
      description: "The project's folder, a KiCad project .zip, or one file of it: a KiCad .kicad_pro / .kicad_pcb / .kicad_sch, an Altium .PrjPcb, .PcbDoc or .SchDoc, an Eagle (or KiCad 3) .brd, or an EasyEDA .json / .epro. Absolute, or starting with ~/.",
    },
    name: { type: "string", description: "The project's name on HeyPCB. Default: the project's or board's file name." },
    dry_run: { type: "boolean", default: false, description: "Preview the upload locally without signing in, sending files or creating a project. Default false." },
  },
  required: ["path"],
  additionalProperties: false,
};
const UPLOAD_ANNOTATIONS = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

const ALL_LOCAL_TOOLS: Tool[] = [
  {
    name: "open_kicad_project",
    title: "Open a KiCad project",
    description:
      "Work on a KiCad project on this computer with HeyPCB's tools, keeping it a normal KiCad project in its own folder. " +
      "The first call binds the folder to a new HeyPCB project: it UPLOADS the project's files (the board, every schematic sheet, the .kicad_pro, .kicad_dru, lib tables and project-local libraries — never 3D models, backups or anything .heypcbignore names) and writes .heypcb/workspace.json. Tell the user their files go to HeyPCB. " +
      "Later calls reuse the binding and sync both ways. From then on, every HeyPCB tool called with the returned `project` id syncs this folder: changes saved here go up before the call; files a call changes come back after it (the old ones backed up in .heypcb/backup/), and the result's local_files_changed says what to reload in KiCad. A file saved in KiCad while a call ran is never overwritten: HeyPCB's version lands beside it as <file>.heypcb-new and syncing waits for `on_conflict`. " +
      "Free. Returns `project` (use it as `project` in the other tools), the web link and what synced.",
    inputSchema: {
      type: "object",
      properties: {
        path: PATH_PROP,
        name: { type: "string", description: "The project's name on HeyPCB, when it is bound the first time. Default: the KiCad project's file name." },
        on_conflict: {
          type: "string",
          enum: ["take_heypcb", "keep_local"],
          description: "Only after a workspace_conflict, with the user's choice: take_heypcb (HeyPCB's copy replaces the files here, which are backed up first) or keep_local (the files here replace HeyPCB's).",
        },
        rebind: { type: "boolean", description: "Bind the folder to a NEW HeyPCB project even though it is bound already (uploads it again). Default false." },
      },
      required: ["path"],
      additionalProperties: false,
    },
    annotations: { title: "Open a KiCad project", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "unbind_kicad_project",
    title: "Stop syncing a KiCad folder",
    description:
      "Stop syncing a folder that open_kicad_project bound to a HeyPCB project. `project` must be the id the folder is bound to, as a check that the right binding goes. " +
      "It removes .heypcb/workspace.json and nothing else: the KiCad files, .heypcb/backup/, usage.log, any .heypcb-new copies and the project on HeyPCB all stay. " +
      "Later calls with that project id run on HeyPCB without touching this folder. Calling open_kicad_project on the folder again binds it to a NEW HeyPCB project. " +
      "Free, local, no sign-in.",
    inputSchema: {
      type: "object",
      properties: {
        path: PATH_PROP,
        project: { type: "string", description: "The id of the HeyPCB project the folder is bound to, as open_kicad_project returned it." },
      },
      required: ["path", "project"],
      additionalProperties: false,
    },
    annotations: { title: "Stop syncing a KiCad folder", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "upload_project",
    title: "Upload a board or project",
    description:
      "Upload a board or project from this computer to HeyPCB as a NEW, separate HeyPCB project (a copy: nothing syncs back). To work on a KiCad project in its folder, use open_kicad_project instead. " +
      "`path` is the project's folder, one of its files, or a KiCad project's ZIP (never unpacked; only the project's files go up); ~ is your home folder. " +
      "A KiCad project goes up zipped: the board, the root schematic and every sub-sheet it names, the .kicad_pro, .kicad_dru, sym-lib-table / fp-lib-table and the project-local libraries they name — " +
      "never 3D models, backups, .kicad_prl or what .heypcbignore names. " +
      "A board from another tool goes up as it is and HeyPCB converts it into a KiCad project on import: an Altium .PcbDoc, an Eagle (or KiCad 3) .brd, an EasyEDA .json or .epro. " +
      "An Altium project's folder or .PrjPcb whose .PcbDoc is here sends the .PrjPcb with the .PcbDoc and .SchDoc files it lists; HeyPCB converts the board, and reads the sheets only onto a board with nothing on it yet. " +
      "With no board here (a .SchDoc, or the .PrjPcb or folder of a project with no .PcbDoc here), Altium sheets come in as a schematic-only project: HeyPCB reads their parts and connections and draws the schematic, over a new blank board with no layout. A project's sheets go zipped with its .PrjPcb: the project file, every .SchDoc it lists, and the sheets their sheet symbols name that it does not list. A .SchDoc, or a folder of them, that a .PrjPcb lists (one in its folder, in a folder beside it or in the two above) goes with the rest of the project's; a .SchDoc no project lists goes as it is, with the sheets its sheet symbols name; a folder with no project sends every .SchDoc in it, read as one design. A sheet the design needs (one the project lists, or one a sheet symbol names) that is not here, or lies outside the folder the upload holds, stops the upload. " +
      "At most 50 MB. Free; the new project counts toward the plan's board limit. " +
      "Returns the new project's id (use it as `project` in the other tools), its web link, the format and the files sent. Each upload makes a new project. " +
      "With dry_run: true, only preview the selected files and their byte sizes, file count and total uncompressed bytes, skipped files and missing references. " +
      "No sign-in, network requests or file writes; no project is created. Missing references remain informational. A later upload collects the files again.",
    inputSchema: UPLOAD_SCHEMA,
    annotations: { title: "Upload a board or project", ...UPLOAD_ANNOTATIONS },
  },
  {
    name: "upload_kicad_project",
    title: "Upload a board or project (old name)",
    description: "The former name of upload_project: the same tool, arguments and result, for KiCad, Altium, Eagle and EasyEDA files alike. Call upload_project instead.",
    inputSchema: UPLOAD_SCHEMA,
    annotations: { title: "Upload a board or project (old name)", ...UPLOAD_ANNOTATIONS },
  },
  {
    name: "save_export",
    title: "Save an export to disk",
    description:
      "Download a HeyPCB project's manufacturing or design files and save them into a folder on this computer. " +
      "kind: gerbers (fab zip with drill files), kicad (the KiCad project as a zip), bom (CSV), cpl (pick-and-place CSV), step (3D model). " +
      "`dir` is created if it is inside your home folder; a folder elsewhere must already exist and be writable. An existing file is kept: the new one gets -2, -3… unless `overwrite` is true. " +
      "Free (on a trial, design-file downloads count as on the web). Returns the saved file's absolute path.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "The HeyPCB project id (or its https://heypcb.ai/p/<id> link)." },
        kind: { type: "string", enum: [...EXPORT_KINDS], description: "What to export." },
        dir: { type: "string", description: "The folder to save into. Absolute, or starting with ~/." },
        overwrite: { type: "boolean", description: "Replace a file of the same name instead of saving beside it. Default false." },
      },
      required: ["project", "kind", "dir"],
      additionalProperties: false,
    },
    annotations: { title: "Save an export to disk", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "install_parts",
    title: "Install parts into the project's libraries",
    description:
      "Copy HeyPCB parts — symbol, footprint and 3D model — into the KiCad project's own libraries (heypcb.kicad_sym, heypcb.pretty/, heypcb.3dshapes/) and add a `heypcb` library to its sym-lib-table and fp-lib-table with ${KIPRJMOD} paths, so the project opens with every part resolved on a computer without HeyPCB. " +
      "Symbols merge by name (never duplicated); a part already installed is updated only when HeyPCB's files changed. On a folder bound with open_kicad_project, add_parts and add_block run this by themselves. " +
      "`parts`: LCSC codes (C2040) or HeyPCB part ids from search_parts / get_part. Returns each part's heypcb:<symbol> and heypcb:<footprint> ids. " +
      "Until HeyPCB's API serves part assets, calling this refuses before it writes anything (parts_assets_unsupported).",
    inputSchema: {
      type: "object",
      properties: {
        path: PATH_PROP,
        parts: { type: "array", items: { type: "string", minLength: 1, maxLength: 64 }, minItems: 1, maxItems: 50, description: "LCSC codes or HeyPCB part ids." },
      },
      required: ["path", "parts"],
      additionalProperties: false,
    },
    annotations: { title: "Install parts into the project's libraries", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "check_local",
    title: "KiCad DRC / ERC here",
    description:
      "Run KiCad's own DRC (kind drc, on the .kicad_pcb) or ERC (kind erc, on the root .kicad_sch) on the project here with kicad-cli: free, no network, nothing uploaded. " +
      "A fast pre-check after edits; check_board on HeyPCB stays the full verification (placement, power, fab readiness). Needs KiCad 8 or newer installed. " +
      "Returns passed, counts {errors, warnings, unconnected} and findings [{severity, type, message, where:[{text, x, y}]}] (mm), errors first.",
    inputSchema: {
      type: "object",
      properties: { path: PATH_PROP, kind: { type: "string", enum: ["drc", "erc"], description: "drc (the board) or erc (the schematic)." } },
      required: ["path", "kind"],
      additionalProperties: false,
    },
    annotations: { title: "KiCad DRC / ERC here", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "export_local",
    title: "Export with KiCad here",
    description:
      "Make manufacturing files from the project here with KiCad's kicad-cli: free, no network. kind: gerbers (a zip of the Gerbers, with the board's own plot settings, and the drill files), bom (CSV from the schematic), cpl (pick-and-place CSV, mm, both sides), step (3D model). " +
      "`dir` defaults to the project's exports/ folder; an existing file is kept (the new one gets -2, -3…) unless `overwrite` is true. Needs KiCad 8 or newer. For HeyPCB's own fab-checked files use save_export.",
    inputSchema: {
      type: "object",
      properties: {
        path: PATH_PROP,
        kind: { type: "string", enum: [...LOCAL_EXPORT_KINDS], description: "What to export." },
        dir: { type: "string", description: "The folder to save into. Default: <project>/exports." },
        overwrite: { type: "boolean", description: "Replace a file of the same name. Default false." },
      },
      required: ["path", "kind"],
      additionalProperties: false,
    },
    annotations: { title: "Export with KiCad here", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "restore_local",
    title: "Restore files a sync replaced",
    description:
      "Put back the project files a sync backed up before HeyPCB's changes replaced them (.heypcb/backup/<revision>/). Without `revision` it lists the backups. " +
      "What is there now is backed up first, so a restore can be undone the same way; the restored files go to HeyPCB with the next sync. Free, local.",
    inputSchema: {
      type: "object",
      properties: { path: PATH_PROP, revision: { type: "string", description: "The backup to restore, from the list this tool returns without it." } },
      required: ["path"],
      additionalProperties: false,
    },
    annotations: { title: "Restore files a sync replaced", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
];

// The parts-assets route is not on the public API yet. The tool stays listed
// and refuses before it writes; the library code is what it will call once the route exists.
export const LOCAL_TOOLS = ALL_LOCAL_TOOLS;
/**
 * The old names a local tool answers to (2026-11-29): `upload_kicad_project`
 * became `upload_project` when it took boards from Altium, Eagle and EasyEDA.
 * Both are listed (as since 0.1.9), so allow-lists that name either keep
 * working; this routes the old one to the same tool.
 */
export const LOCAL_TOOL_ALIASES: Readonly<Record<string, string>> = { upload_kicad_project: "upload_project" };
export const LOCAL_TOOL_NAMES = new Set([...LOCAL_TOOLS.map((t) => t.name), ...Object.keys(LOCAL_TOOL_ALIASES)]);

/** `workspaces` is the server's one registry (it holds each folder's lock); a caller without one gets its own. */
export type LocalContext = { config: Config; auth: Auth; workspaces?: Workspaces; home?: string; cwd?: string };

function registry(ctx: LocalContext): Workspaces {
  ctx.workspaces ??= new Workspaces(path.join(ctx.auth.store.dir, "workspaces.json"), ctx.config.apiBase);
  return ctx.workspaces;
}

type Created = { id: string; name: string; revision: string | null };
type Imported = Created & { col: Collection; zipBytes: number };
/** A board sent as it is, and the bytes that went: measured from what was read, never the size found earlier. */
type SentBoard = Created & { bytes: number };

/** A collection's files as one zip, refused over the import's cap. */
function zipped(col: Collection): Buffer {
  let zip: Buffer;
  try {
    zip = buildZip(col.files.map((f) => ({ path: f.path, data: f.data })));
  } catch (err) {
    if (err instanceof ZipLimitError) {
      throw new RefusalError(refusal("project_too_large", "This project has more than 65,535 files, which is more than one zip can hold.", "Remove files the project does not need (or name them in .heypcbignore), then call the tool again."));
    }
    throw err;
  }
  if (zip.length > MAX_PROJECT_BYTES) {
    throw new RefusalError(
      refusal("project_too_large", `This project zips to ${(zip.length / 1e6).toFixed(1)} MB; HeyPCB takes at most 50 MB.`, "Remove large files the project does not need from its folder (or name them in .heypcbignore), then call the tool again.", {
        zipBytes: zip.length,
      })
    );
  }
  return zip;
}

const projectName = (nameArg: unknown, stem: string) => (typeof nameArg === "string" && nameArg.trim() ? nameArg.trim().slice(0, 120) : stem);

/** Upload a KiCad project as a new HeyPCB project. Throws RefusalError. */
async function importProject(ctx: LocalContext, root: string, stem: string, nameArg: unknown, signal?: AbortSignal): Promise<Imported> {
  const col = await collectProject(root, stem);
  const zip = zipped(col);
  const created = await postImport(ctx, { name: `${stem}.zip`, type: "application/zip", data: zip }, projectName(nameArg, stem), signal);
  return { ...created, col, zipBytes: zip.length };
}

/** POST one file to the import, which makes it a new HeyPCB project. Throws RefusalError. */
async function postImport(ctx: LocalContext, file: { name: string; type: string; data: Buffer }, name: string, signal?: AbortSignal): Promise<Created> {
  // One key for every attempt of THIS upload. Sent again only when the
  // first try certainly changed nothing — a connection that never opened,
  // or a 502/503 saying `written: false`. A timeout (504, 524, or no
  // answer) may have imported it: the server stores only definite answers,
  // so a resend could make a second project. That is the agent's call,
  // after list_projects.
  const key = randomUUID();
  let res: Response | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(file.data)], { type: file.type }), file.name);
    form.append("name", name);
    try {
      res = await ctx.auth.fetch(`${ctx.config.apiBase}/v1/projects/import`, {
        method: "POST",
        headers: { accept: "application/json", "idempotency-key": key },
        body: form,
        signal: signal ? anySignal(signal, 180_000) : AbortSignal.timeout(180_000),
      });
    } catch (err) {
      if (err instanceof RefusalError || signal?.aborted) throw err;
      if (attempt === 0 && neverSent(err)) {
        await sleep(2_000);
        continue;
      }
      const r = networkRefusal(err, "the upload");
      throw new RefusalError(neverSent(err) ? r : { ...r, retryable: false, fix: "It may have arrived: call list_projects and look for it before uploading again." });
    }
    if (attempt === 0 && (res.status === 502 || res.status === 503)) {
      const said = (await res.clone().json().catch(() => null)) as { written?: unknown } | null;
      if (said?.written === false) {
        await sleep(3_000);
        continue;
      }
    }
    break;
  }
  if (!res) throw new RefusalError(refusal("upload_failed", "The upload could not be sent.", "Call the tool again in a minute."));
  if (!res.ok) throw new RefusalError(await responseRefusal(res, "the upload"));
  const body = (await res.json().catch(() => null)) as { project?: { id?: unknown; name?: unknown; revision?: unknown } } | null;
  const id = typeof body?.project?.id === "string" ? body.project.id : "";
  if (!id) throw new RefusalError(refusal("upload_unconfirmed", "HeyPCB answered the upload without a project id.", "Call list_projects to see whether it arrived before uploading again."));
  return {
    id,
    name: typeof body?.project?.name === "string" ? body.project.name : name,
    revision: typeof body?.project?.revision === "string" ? body.project.revision : null,
  };
}

/**
 * A board from another tool, its one file sent as it is under its own name
 * (2026-11-29, #4358): HeyPCB's import reads the bytes and converts them with
 * KiCad's importer. A lone Altium sheet goes the same way (2026-11-30).
 * Throws RefusalError.
 */
async function importBoard(ctx: LocalContext, board: { path: string; fileName: string }, nameArg: unknown, signal?: AbortSignal): Promise<SentBoard> {
  let data: Buffer;
  try {
    data = await fsp.readFile(board.path);
  } catch (err) {
    throw new RefusalError(
      refusal("project_file_unreadable", `HeyPCB could not read ${tilde(board.path)} (${(err as NodeJS.ErrnoException).code ?? (err as Error).message}).`, "Check that the file is readable and not open in another program that locks it, then call the tool again.")
    );
  }
  // Read whole, then measured again: a file that grew past the limit since it was found is refused, never cut.
  if (data.length > MAX_PROJECT_BYTES) {
    throw new RefusalError(refusal("project_too_large", `${tilde(board.path)} is ${(data.length / 1e6).toFixed(1)} MB; HeyPCB takes at most 50 MB.`, "Check with the user that this is the board itself and not an export or an archive of the project.", { bytes: data.length }));
  }
  const stem = board.fileName.replace(/\.[^.]+$/, "") || board.fileName;
  const name = typeof nameArg === "string" && nameArg.trim() ? nameArg.trim().slice(0, 120) : stem;
  const sent = await postImport(ctx, { name: board.fileName, type: board.fileName.toLowerCase().endsWith(".json") ? "application/json" : "application/octet-stream", data }, name, signal);
  return { ...sent, bytes: data.length };
}

/** The most a zip of Altium sheets may hold unpacked: what HeyPCB's import, like the dashboard's folder upload, unpacks at most. The zip itself is held to 50 MB. */
const MAX_SHEETS_UNPACKED_BYTES = 200 * 1024 * 1024;

function sheetUnreadable(rel: string, err: unknown): RefusalError {
  return new RefusalError(
    refusal("project_file_unreadable", `HeyPCB could not read ${rel} (${(err as NodeJS.ErrnoException).code ?? (err as Error).message}).`, "Check that the file is readable and not open in another program that locks it, then call the tool again.", { path: rel })
  );
}

function sheetsTooLarge(s: AltiumSheets, error: string, extra: Record<string, unknown>): RefusalError {
  return new RefusalError(
    refusal(
      "project_too_large",
      error,
      s.project || s.name
        ? `These are ${s.project ? `the sheets ${path.basename(s.project)} lists and the sheets their` : `${path.basename(s.sheets[0])} and the sheets its`} sheet symbols name, which the import reads together. Ask the user to take large pictures out of the sheets in Altium, then call upload_project again.`
        : "Ask the user to move the sheets that are not part of this design out of the folder (or pass a folder that holds only the design's sheets), then call upload_project again.",
      extra
    )
  );
}

const SHEETS_UNPACK_LIMIT = `more than ${MAX_SHEETS_UNPACKED_BYTES / (1024 * 1024)} MB, more than HeyPCB's import unpacks`;

/**
 * Zipped sheets' files measured before anything is read: each one's path in
 * the zip, its real path held to the folder, its size, and their total held
 * to what the import unpacks. The upload and its `dry_run` both measure here,
 * so a preview refuses what the upload refuses before reading (2026-12-15).
 * Throws RefusalError.
 */
async function measureSheets(s: AltiumSheets, root: string): Promise<{ files: Array<{ file: string; rel: string; bytes: number }>; total: number }> {
  let realRoot: string;
  try {
    realRoot = await realPath(root);
  } catch (err) {
    throw sheetUnreadable(tilde(root), err);
  }
  // A path goes as Windows writes it, its accents composed: the import compares it with the project's text, and a Mac may
  // keep them decomposed on disk. Two files whose paths differ only so (on a disk that keeps both) go under the disk's own spellings.
  const onDisk = [...(s.project ? [s.project] : []), ...s.sheets].map((file) => ({ file, raw: path.relative(root, file).split(path.sep).join("/") }));
  const composed = new Map<string, number>();
  for (const { raw } of onDisk) composed.set(raw.normalize("NFC"), (composed.get(raw.normalize("NFC")) ?? 0) + 1);
  const files: Array<{ file: string; rel: string; bytes: number }> = [];
  let total = 0;
  for (const { file, raw } of onDisk) {
    const rel = composed.get(raw.normalize("NFC")) === 1 ? raw.normalize("NFC") : raw;
    let real: string;
    let bytes: number;
    try {
      real = await realPath(file);
      bytes = (await fsp.stat(file)).size;
    } catch (err) {
      throw sheetUnreadable(rel, err);
    }
    // A link that leads out of the folder stops the upload, as in a KiCad project: nothing partial is sent.
    if (!within(realRoot, real)) {
      throw new RefusalError(
        refusal("unsafe_path", `${rel} is a link to a file outside the project's folder, so HeyPCB does not upload it.`, "Replace the link with the file itself (copy it into the project's folder), then call upload_project again.", { path: rel })
      );
    }
    total += bytes;
    if (total > MAX_SHEETS_UNPACKED_BYTES) throw sheetsTooLarge(s, `These Altium files add up to ${SHEETS_UNPACK_LIMIT}.`, { totalBytes: total });
    files.push({ file, rel, bytes });
  }
  return { files, total };
}

/**
 * Altium schematic sheets with no board (2026-11-30): a lone sheet sent as it
 * is, or the project's .PrjPcb and its sheets — a folder's sheets, when it
 * holds no project, or a top sheet and its child sheets — zipped under their
 * paths below `root`, as the dashboard zips a folder. HeyPCB's import reads them into a schematic-only
 * project. Every size is checked before anything is read (`measureSheets`); what went is
 * measured from what was read. Throws RefusalError.
 */
async function importSheets(ctx: LocalContext, s: AltiumSheets, nameArg: unknown, signal?: AbortSignal): Promise<Created & { uploaded: Record<string, unknown> }> {
  if (s.root === null) {
    const sheet = s.sheets[0];
    const sent = await importBoard(ctx, { path: sheet, fileName: path.basename(sheet) }, nameArg, signal);
    return { ...sent, uploaded: { path: sheet, file: path.basename(sheet), format: "altium_schematic", bytes: sent.bytes } };
  }
  const root = s.root;
  const { files } = await measureSheets(s, root);
  const entries: Array<{ path: string; data: Buffer }> = [];
  let read = 0;
  for (const { file, rel } of files) {
    let data: Buffer;
    try {
      data = await fsp.readFile(file);
    } catch (err) {
      throw sheetUnreadable(rel, err);
    }
    // Measured again as read: a file that grew past the limit since it was found is refused, never cut.
    read += data.length;
    if (read > MAX_SHEETS_UNPACKED_BYTES) throw sheetsTooLarge(s, `These Altium files add up to ${SHEETS_UNPACK_LIMIT}.`, { totalBytes: read });
    entries.push({ path: rel, data });
  }
  const zip = buildZip(entries);
  if (zip.length > MAX_PROJECT_BYTES) {
    throw sheetsTooLarge(s, `These Altium files zip to ${(zip.length / 1e6).toFixed(1)} MB; HeyPCB takes at most 50 MB.`, { zipBytes: zip.length });
  }
  const stem = (s.name ?? (s.project ? path.basename(s.project).replace(/\.prjpcb$/i, "") : path.basename(root))) || "sheets";
  const name = typeof nameArg === "string" && nameArg.trim() ? nameArg.trim().slice(0, 120) : stem;
  const sent = await postImport(ctx, { name: `${stem}.zip`, type: "application/zip", data: zip }, name, signal);
  return { ...sent, uploaded: { root, files: entries.map((e) => e.path), format: "altium_schematic", bytes: read, zipBytes: zip.length } };
}

/** A tool body that may throw RefusalError, as a tool result. */
async function guarded(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof RefusalError) return refusalResult(err.refusal);
    throw err;
  }
}

const CONVERTED: Record<BoardFormat, string> = {
  altium: "HeyPCB converted the Altium board into a KiCad project on its server; it does not read Altium schematics (.SchDoc). save_export with kind kicad brings the converted project here.",
  eagle: "HeyPCB converted the .brd board into a KiCad project on its server. save_export with kind kicad brings the converted project here.",
  easyeda: "HeyPCB converted the EasyEDA board into a KiCad project on its server. save_export with kind kicad brings the converted project here.",
};

/**
 * What `upload_project`'s path names: a design of another tool's — a board,
 * or Altium sheets — by a file's name or in a folder with no KiCad project,
 * else a KiCad project as `locateProject` finds it. Throws RefusalError.
 */
async function foreignDesign(input: string, home: string | undefined): Promise<ForeignDesign | { kicad: { root: string; stem: string } }> {
  const trimmed = input.trim();
  if (trimmed) {
    const abs = path.resolve(expandHome(trimmed, home));
    const st = await fsp.stat(abs).catch(() => null);
    if (st?.isFile()) {
      const design = await designAtFile(abs);
      if (design) return design;
      if (!/\.(?:kicad_pro|kicad_pcb|kicad_sch)$/i.test(abs)) {
        throw new RefusalError(
          refusal(
            "not_a_board",
            `${tilde(abs)} is not a board or project file HeyPCB imports.`,
            "Pass a KiCad project's folder or its .kicad_pro / .kicad_pcb / .kicad_sch; an Altium .PcbDoc, .SchDoc, .PrjPcb or project folder; an Eagle .brd; or an EasyEDA .json or .epro."
          )
        );
      }
    } else if (st?.isDirectory()) {
      try {
        return { kicad: await locateProject(trimmed, home) };
      } catch (err) {
        if (!(err instanceof RefusalError) || err.refusal.code !== "no_project") throw err;
        const design = await designInFolder(abs);
        if (design) return design;
        throw new RefusalError(
          refusal(
            "no_project",
            `HeyPCB found no KiCad project, no board from Altium, Eagle or EasyEDA and no Altium schematic in ${tilde(abs)}.`,
            "Pass the folder that holds the project (its .kicad_pro, or its .PcbDoc or .SchDoc sheets), or the file itself: .kicad_pcb, .PcbDoc, .SchDoc, .brd, .json or .epro."
          )
        );
      }
    }
  }
  return { kicad: await locateProject(input, home) };
}

/** What `upload_project` sends: a KiCad project, a KiCad project's ZIP, a board (alone, or with its Altium project), or Altium sheets with no board. */
type UploadDesign = UploadTarget | { format: "altium_schematic"; sheets: AltiumSheets };
type BoardTarget = Extract<UploadTarget, { file: string }>;
/** What the reading of Altium designs answered: sheets, or a board to send alone, and what the result says of it. */
type Read = { sheets: AltiumSheets; notes: string[] } | { board: BoardTarget; notes: string[] };

/** A board that `designAtFile` / `designInFolder` found, as `collectBoard` takes one file. */
function boardTarget(b: { path: string; fileName: string; format: BoardFormat }): BoardTarget {
  return { format: b.format, root: path.dirname(b.path), stem: b.fileName.replace(/\.[^.]+$/, "") || b.fileName, file: b.path };
}

/** A design the reading of Altium designs found: sheets, or a board to send alone. */
function fromForeign(design: ForeignDesign): Read {
  if ("sheets" in design) return { sheets: design.sheets, notes: design.sheets.notes };
  return { board: boardTarget(design.board), notes: design.notes ?? [] };
}

function asUpload(read: Read): { design: UploadDesign; notes: string[] } {
  return "sheets" in read ? { design: { format: "altium_schematic", sheets: read.sheets }, notes: read.notes } : { design: read.board, notes: read.notes };
}

/**
 * Whether an Altium project's board goes zipped with it: a board it lists is
 * here (`projectBoards`, false for a search that failed), and every board it
 * lists lies in the project's own folder, really and where the zip's
 * collector looks for it (`listedBoardPaths`).
 */
async function boardsInOwnFolder(prj: string): Promise<boolean> {
  let boards: string[];
  try {
    boards = await projectBoards(prj);
  } catch {
    return false;
  }
  if (!boards.length) return false;
  const root = path.dirname(prj);
  const realRoot = await realPath(root).catch(() => root);
  for (const b of boards) {
    if (!within(realRoot, await realPath(b).catch(() => b))) return false;
  }
  for (const at of await listedBoardPaths(prj)) if (!within(path.resolve(root), path.resolve(at))) return false;
  return true;
}

/**
 * What `upload_project`'s path names. `locateUpload` (board-files.ts) decides
 * first: a KiCad project, a KiCad ZIP, a board, an Altium project with its
 * board. Where it refuses because it found nothing it takes — a `.SchDoc`, a
 * folder with no project or board it knows — the reading of Altium designs
 * that also takes sheets with no board (`foreignDesign`, 2026-11-30) looks
 * again; a refusal of its own (a sheet of a project whose board is here, a
 * folder too large to search, a sheet the design needs that is missing) is
 * the answer then. Throws RefusalError.
 */
async function locateForUpload(input: string, home: string | undefined): Promise<{ design: UploadDesign; notes: string[] }> {
  try {
    const target = await locateUpload(input, home);
    // An Altium project goes zipped with its board only when that board is in its folder. With none here (its sheets, or a
    // board found by its name), one a search cannot tell, or one the project lists elsewhere (sent alone, as the project
    // says), the reading of Altium designs decides from what was named: the folder, or the .PrjPcb.
    if (target.format === "altium" && /\.prjpcb$/i.test(target.file) && !(await boardsInOwnFolder(target.file))) {
      const found = await foreignDesign(input, home);
      if (!("kicad" in found)) return asUpload(fromForeign(found));
    }
    return { design: target, notes: [] };
  } catch (err) {
    if (!(err instanceof RefusalError) || (err.refusal.code !== "unsupported_file_type" && err.refusal.code !== "no_project")) throw err;
    let found: ForeignDesign | { kicad: { root: string; stem: string } };
    try {
      found = await foreignDesign(input, home);
    } catch (again) {
      // Nothing more was found: the first search's words stand, naming the sheets this tool now takes too.
      if (again instanceof RefusalError && (again.refusal.code === "not_a_board" || again.refusal.code === "not_kicad")) throw err;
      if (again instanceof RefusalError && again.refusal.code === "no_project") {
        throw new RefusalError(
          refusal(
            "no_project",
            `HeyPCB found no KiCad project, no board from Altium, Eagle or EasyEDA and no Altium schematic in ${tilde(path.resolve(expandHome(input.trim(), home)))}.`,
            "Pass the folder that holds the project's .kicad_pro or .PrjPcb (or its .PcbDoc or .SchDoc files), or the file itself: .kicad_pcb, .PcbDoc, .SchDoc, .brd, or EasyEDA's .json / .epro."
          )
        );
      }
      throw again;
    }
    if ("kicad" in found) throw err;
    return asUpload(fromForeign(found));
  }
}

/**
 * `collectBoard`, and for an Altium project it finds no board in (none
 * listed, or none where the project says), the project read as the import
 * reads it (`designAtFile`): its board found as Windows finds it, sent alone,
 * or its sheets (2026-11-30).
 */
async function collectOrRead(t: BoardTarget, input: string, home: string | undefined): Promise<{ col: Awaited<ReturnType<typeof collectBoard>>; notes: string[] } | { sheets: AltiumSheets; notes: string[] }> {
  try {
    return { col: await collectBoard(t), notes: [] };
  } catch (err) {
    // An Altium project whose board this collector does not find (listed in another case, or not in the listing it reads),
    // or whose board is over 50 MB: the reading of Altium designs answers, its sheets or a refusal that says how to bring them in.
    if (!(err instanceof RefusalError) || (err.refusal.code !== "no_board" && err.refusal.code !== "project_too_large") || !/\.prjpcb$/i.test(t.file)) throw err;
    const found = await foreignDesign(input, home);
    if ("kicad" in found) throw err;
    const read = fromForeign(found);
    if ("sheets" in read) return read;
    return { col: await collectBoard(read.board), notes: read.notes };
  }
}

/**
 * The files Altium sheets would send, for `dry_run`: measured as the upload
 * measures them before reading (`measureSheets`, the lone sheet as
 * `importBoard` takes it), refused where it refuses, nothing read past
 * sizes and nothing sent. The zip's own 50 MB is measured only when it is
 * built: past 50 MB unpacked, a note says so.
 */
async function sheetsPreview(s: AltiumSheets): Promise<{ root: string; stem: string; files: Array<{ path: string; bytes: number }>; bytes: number; notes: string[] }> {
  if (s.root === null) {
    const sheet = s.sheets[0];
    let bytes: number;
    try {
      bytes = (await fsp.stat(sheet)).size;
    } catch (err) {
      throw sheetUnreadable(tilde(sheet), err);
    }
    if (bytes > MAX_PROJECT_BYTES) {
      throw new RefusalError(
        refusal("project_too_large", `${tilde(sheet)} is ${(bytes / 1e6).toFixed(1)} MB; HeyPCB takes at most 50 MB.`, "Check with the user that this is the schematic itself and not an export or an archive of the project.", { bytes })
      );
    }
    const stem = (s.name ?? path.basename(sheet).replace(/\.schdoc$/i, "")) || "sheets";
    return { root: path.dirname(sheet), stem, files: [{ path: path.basename(sheet), bytes }], bytes, notes: [] };
  }
  const { files, total } = await measureSheets(s, s.root);
  const stem = (s.name ?? (s.project ? path.basename(s.project).replace(/\.prjpcb$/i, "") : path.basename(s.root))) || "sheets";
  const notes =
    total > MAX_PROJECT_BYTES
      ? [`These files add up to ${(total / 1e6).toFixed(1)} MB unpacked. HeyPCB takes at most 50 MB zipped, and the zip's size is known only once it is built, when they are sent.`]
      : [];
  return { root: s.root, stem, files: files.map((f) => ({ path: f.rel, bytes: f.bytes })), bytes: total, notes };
}

const ALTIUM_PROJECT_NOTE =
  "HeyPCB converted the project's Altium board into a KiCad project on its server. A board with nothing on it yet (no parts, tracks or zones) takes its circuit from the project's sheets sent with it; a board with parts is converted as it is. save_export with kind kicad brings the converted project here.";
const BOARD_NEXT = "Call get_board with the project id to see what came in (its parts, nets, tracks and vias), then check_board.";
const SHEETS_NEXT =
  "Call get_design_summary with the project id to see the parts and nets HeyPCB read from the sheets, then get_board: the board is new, with no layout from Altium, and a part with no footprint is not on it yet.";
const PREVIEW_NOTE = "Preview only: nothing was uploaded and no project was created. A later upload collects the files again.";

export function uploadProject(ctx: LocalContext, args: Record<string, unknown>, signal?: AbortSignal): Promise<CallToolResult> {
  return guarded(async () => {
    if (args.dry_run !== undefined && typeof args.dry_run !== "boolean") {
      return refusalResult(refusal("bad_dry_run", "`dry_run` must be a boolean.", "Pass dry_run: true to preview, or false (or omit it) to upload."));
    }
    const dryRun = args.dry_run === true;
    if (!dryRun) await ctx.auth.bearer(); // signed in? (before any work)
    let { design: target, notes } = await locateForUpload(String(args.path ?? ""), ctx.home);
    // An Altium project with no board here may be its sheets.
    let col: Awaited<ReturnType<typeof collectBoard>> | null = null;
    if (target.format !== "kicad" && target.format !== "kicad_zip" && target.format !== "altium_schematic") {
      const got = await collectOrRead(target, String(args.path ?? ""), ctx.home);
      if ("sheets" in got) target = { format: "altium_schematic", sheets: got.sheets };
      else col = got.col;
      notes = [...notes, ...got.notes];
    }
    if (target.format === "altium_schematic") {
      const sheets = target.sheets;
      if (dryRun) {
        const p = await sheetsPreview(sheets);
        const said = [...notes, ...p.notes];
        return okResult({
          dry_run: true,
          format: "altium_schematic",
          preview: { root: p.root, stem: p.stem, files: p.files, fileCount: p.files.length, bytes: p.bytes },
          ...(said.length ? { notes: said } : {}),
          note: PREVIEW_NOTE,
        });
      }
      const sent = await importSheets(ctx, sheets, args.name, signal);
      return okResult({
        project: { id: sent.id, name: sent.name, revision: sent.revision },
        webUrl: projectUrl(ctx.config, sent.id),
        format: "altium_schematic",
        uploaded: sent.uploaded,
        ...(notes.length ? { notes } : {}),
        next: [SHEETS_NEXT],
      });
    }
    if (dryRun) {
      const archive = target.format === "kicad_zip" ? await collectKicadArchive(target.file, ctx.home) : null;
      const c = archive?.collection ?? (target.format === "kicad" ? await collectProject(target.root, target.stem) : col!);
      return okResult({
        dry_run: true,
        format: target.format === "kicad_zip" ? "kicad" : target.format,
        preview: {
          root: c.root,
          stem: c.stem,
          files: c.files.map((f) => ({ path: f.path, bytes: f.bytes })),
          fileCount: c.files.length,
          bytes: c.totalBytes,
          ...(archive ? { archiveBytes: archive.archiveBytes } : {}),
        },
        skipped: c.skipped,
        missing: c.missing,
        ...(notes.length ? { notes } : {}),
        note: archive
          ? "Preview only: the archive was inspected in memory; nothing was extracted or uploaded and no project was created. A later upload reads and validates it again."
          : PREVIEW_NOTE,
      });
    }
    if (target.format === "kicad_zip") {
      const archive = await collectKicadArchive(target.file, ctx.home);
      const c = archive.collection;
      const zip = zipped(c);
      const created = await postImport(
        ctx,
        { name: `${c.stem}.zip`, type: "application/zip", data: zip },
        projectName(args.name, c.stem),
        signal
      );
      return okResult({
        project: created,
        webUrl: projectUrl(ctx.config, created.id),
        format: "kicad",
        uploaded: {
          root: c.root,
          files: c.files.map((f) => f.path),
          bytes: c.totalBytes,
          archiveBytes: archive.archiveBytes,
          zipBytes: zip.length,
        },
        skipped: c.skipped,
        missing: c.missing,
        note: "The supplied ZIP was validated and repacked; only the selected KiCad project files were uploaded.",
      });
    }
    if (target.format === "kicad") {
      const imp = await importProject(ctx, target.root, target.stem, args.name, signal);
      return okResult({
        project: { id: imp.id, name: imp.name, revision: imp.revision },
        webUrl: projectUrl(ctx.config, imp.id),
        format: "kicad",
        uploaded: { root: target.root, files: imp.col.files.map((f) => f.path), bytes: imp.col.totalBytes, zipBytes: imp.zipBytes },
        skipped: imp.col.skipped,
        missing: imp.col.missing,
      });
    }
    const c = col!;
    // One board file goes as it is, under its own name: the import reads the name to know the format. An EasyEDA .json says it is JSON.
    const one = c.files[0];
    const file = c.zip
      ? { name: `${c.stem}.zip`, type: "application/zip", data: zipped(c) }
      : { name: one.path, type: one.path.toLowerCase().endsWith(".json") ? "application/json" : "application/octet-stream", data: one.data };
    const created = await postImport(ctx, file, projectName(args.name, c.stem), signal);
    return okResult({
      project: created,
      webUrl: projectUrl(ctx.config, created.id),
      format: target.format,
      uploaded: {
        root: c.root,
        files: c.files.map((f) => f.path),
        bytes: c.totalBytes,
        ...(c.zip ? { zipBytes: file.data.length } : { path: one.abspath, file: one.path, format: target.format }),
      },
      skipped: c.skipped,
      missing: c.missing,
      ...(notes.length ? { notes } : {}),
      note: c.zip && target.format === "altium" ? ALTIUM_PROJECT_NOTE : CONVERTED[target.format],
      next: [BOARD_NEXT],
    });
  });
}

/** The tool's name until 2026-11-29 (`LOCAL_TOOL_ALIASES`). */
export const uploadKicadProject = uploadProject;

export function openKicadProject(ctx: LocalContext, args: Record<string, unknown>, signal?: AbortSignal): Promise<CallToolResult> {
  return guarded(async () => {
    await ctx.auth.bearer();
    const onConflict = args.on_conflict;
    if (onConflict !== undefined && onConflict !== "take_heypcb" && onConflict !== "keep_local") {
      return refusalResult(refusal("bad_on_conflict", "`on_conflict` must be take_heypcb or keep_local.", "Ask the user which copy to keep, then call open_kicad_project again."));
    }
    const { root, stem } = await locateProject(String(args.path ?? ""), ctx.home);
    const api = new FileApi(ctx);
    let ws = args.rebind === true ? null : await Workspace.load(root);
    if (ws && ws.state.apiBase !== ctx.config.apiBase) {
      return refusalResult(
        refusal("bound_elsewhere", `This folder is bound to a project on ${ws.state.apiBase}, not ${ctx.config.apiBase}.`, "Call open_kicad_project again with `rebind: true` to bind it to a new project here (it uploads the files again).", { root })
      );
    }
    if (ws && ws.state.stem !== stem) {
      return refusalResult(
        refusal("bound_to_other_project", `This folder is bound to the KiCad project ${ws.state.stem}, not ${stem}.`, `Pass ${ws.state.stem}.kicad_pro as \`path\`, or \`rebind: true\` to bind ${stem} instead.`, { root, bound: ws.state.stem })
      );
    }

    if (!ws) {
      const imp = await importProject(ctx, root, stem, args.name, signal);
      let listing;
      try {
        listing = await api.list(imp.id, signal);
      } catch (err) {
        if (err instanceof RefusalError && (err.refusal.status === 404 || err.refusal.status === 405)) {
          throw new RefusalError(
            refusal(
              "workspace_unsupported",
              `HeyPCB made the project ${imp.id} from this folder, but this HeyPCB server does not offer file sync yet, so the folder cannot be bound to it.`,
              "Use the project id with HeyPCB's tools as an uploaded copy (save_export brings files back), or update with `npx -y @heypcb/mcp@latest` and try again later.",
              { project: imp.id, webUrl: projectUrl(ctx.config, imp.id) }
            )
          );
        }
        throw err;
      }
      const remote = new Map(listing.files.map((f) => [f.path, f.sha256]));
      const files: Workspace["state"]["files"] = {};
      for (const f of imp.col.files) {
        const r = remote.get(f.path);
        if (r) files[f.path] = { local: f.sha256, remote: r };
      }
      ws = new Workspace(root, { version: 1, projectId: imp.id, apiBase: ctx.config.apiBase, stem, revision: listing.revision, files, conflicts: [], boundAt: new Date().toISOString() });
      await ws.save({ create: true });
      const gitignored = await ignoreInGit(root);
      ws = await registry(ctx).adopt(ws);
      const bound = ws;
      // Whatever HeyPCB made on import (a board for a schematic-only project) comes down now.
      const pulled = await bound.lock.run(() => pull(bound, api, { full: true, signal }));
      return okResult({
        project: { id: imp.id, name: imp.name, revision: bound.state.revision },
        webUrl: projectUrl(ctx.config, imp.id),
        root,
        binding: "new",
        uploaded: { files: imp.col.files.map((f) => f.path), bytes: imp.col.totalBytes },
        local_files_changed: pulled.changed,
        skipped: imp.col.skipped,
        missing: imp.col.missing,
        ...(gitignored ? { gitignore: `added ${WORKSPACE_DIR}/ to .gitignore` } : {}),
      });
    }

    const bound = await registry(ctx).adopt(ws);
    return bound.lock.run(async () => {
      let pushed, pulled;
      if (onConflict === "keep_local") {
        pushed = await keepLocal(bound, api, signal);
        pulled = await pull(bound, api, { full: true, signal });
      } else if (onConflict === "take_heypcb") {
        pulled = await pull(bound, api, { takeHeypcb: true, signal });
        pushed = await push(bound, api, { signal });
      } else {
        pushed = await push(bound, api, { signal });
        pulled = await pull(bound, api, { signal });
      }
      return okResult({
        project: { id: bound.state.projectId, revision: bound.state.revision },
        webUrl: projectUrl(ctx.config, bound.state.projectId),
        root,
        binding: "existing",
        pushed: pushed.pushed,
        deleted_on_heypcb: pushed.deleted,
        local_files_changed: pulled.changed,
        deleted_here: pulled.deleted,
        open_in_kicad: pulled.openInKicad,
        conflicts: bound.state.conflicts,
        backup: pulled.backup,
      });
    });
  });
}

/** A project id, or the id inside a web link to it. */
export function projectId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let s = raw.trim();
  const m = /\/p\/([^/?#]+)/.exec(s);
  if (m && /^https?:\/\//.test(s)) {
    try {
      s = decodeURIComponent(m[1]);
    } catch {
      return null;
    }
  }
  return /^[A-Za-z0-9._-]{1,128}$/.test(s) ? s : null;
}

/** The file name a Content-Disposition header gives, or null. */
export function dispositionName(header: string | null): string | null {
  if (!header) return null;
  const star = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(header);
  if (star) {
    try {
      return decodeURIComponent(star[2].trim().replace(/^"|"$/g, ""));
    } catch {
      /* fall through to the plain form */
    }
  }
  const plain = /filename\s*=\s*("((?:[^"\\]|\\.)*)"|[^;]+)/i.exec(header);
  if (!plain) return null;
  return plain[2] !== undefined ? plain[2].replace(/\\(.)/g, "$1") : plain[1].trim();
}

export function saveExport(ctx: LocalContext, args: Record<string, unknown>, signal?: AbortSignal): Promise<CallToolResult> {
  return guarded(async () => {
    await ctx.auth.bearer();
    const id = projectId(args.project);
    if (!id) return refusalResult(refusal("bad_project", "`project` is not a HeyPCB project id.", "Pass the id list_projects or upload_project returned (or the project's https://heypcb.ai/p/<id> link)."));
    const kind = String(args.kind ?? "") as ExportKind;
    if (!EXPORT_KINDS.includes(kind)) return refusalResult(refusal("bad_kind", `\`kind\` must be one of ${EXPORT_KINDS.join(", ")}.`, "Call save_export again with one of those kinds."));
    const dir = await resolveTargetDir(args.dir, { home: ctx.home, cwd: ctx.cwd, protectedDirs: [ctx.auth.store.dir] });
    let res: Response;
    try {
      res = await ctx.auth.fetch(`${ctx.config.apiBase}/v1/projects/${encodeURIComponent(id)}/exports/${kind}`, {
        headers: { accept: "*/*" },
        signal: signal ? anySignal(signal, 600_000) : AbortSignal.timeout(600_000),
      });
    } catch (err) {
      if (err instanceof RefusalError || signal?.aborted) throw err;
      return refusalResult(networkRefusal(err, "the export"));
    }
    if (!res.ok) return refusalResult(await responseRefusal(res, `the ${kind} export`, { idempotent: true }));
    const name = safeFileName(dispositionName(res.headers.get("content-disposition")), `${id}-${kind}${EXPORT_EXT[kind]}`);
    const saved = await writeAtomic(dir, name, chunksOf(res.body), args.overwrite === true);
    return okResult({ ...saved, kind, project: id, contentType: res.headers.get("content-type") });
  });
}

export function installPartsTool(ctx: LocalContext, args: Record<string, unknown>, signal?: AbortSignal): Promise<CallToolResult> {
  return Promise.resolve(refusalResult(refusal("parts_assets_unsupported", "The current HeyPCB API does not serve installable part assets. Nothing was installed.", "Keep the project's existing libraries; use downloaded KiCad project files until part assets are supported.", { written: false, retryable: false })));
}

/** The board and root schematic of the project a path names. */
async function projectFiles(input: unknown, home?: string): Promise<{ root: string; stem: string; board: string | null; schematic: string | null }> {
  const { root, stem } = await locateProject(String(input ?? ""), home);
  const has = (p: string) =>
    fsp.stat(p).then(
      (s) => s.isFile(),
      () => false
    );
  const board = path.join(root, `${stem}.kicad_pcb`);
  const schematic = path.join(root, `${stem}.kicad_sch`);
  return { root, stem, board: (await has(board)) ? board : null, schematic: (await has(schematic)) ? schematic : null };
}

export function checkLocal(ctx: LocalContext, args: Record<string, unknown>, signal?: AbortSignal): Promise<CallToolResult> {
  return guarded(async () => {
    const kind = args.kind;
    if (kind !== "drc" && kind !== "erc") return refusalResult(refusal("bad_kind", "`kind` must be drc or erc.", "Call check_local again with kind drc (the board) or erc (the schematic)."));
    const p = await projectFiles(args.path, ctx.home);
    const file = kind === "drc" ? p.board : p.schematic;
    if (!file) {
      return refusalResult(refusal("nothing_to_check", kind === "drc" ? "This project has no board (.kicad_pcb) to run DRC on." : "This project has no schematic (.kicad_sch) to run ERC on.", kind === "drc" ? "Run ERC (kind erc) instead, or make the board first." : "Run DRC (kind drc) instead."));
    }
    const report = await runCheck(kind, file, signal);
    return okResult({ ...report, note: "KiCad's own check on the files here; run check_board on HeyPCB for the full verification." });
  });
}

const LOCAL_EXPORT_NAME: Record<LocalExportKind, (stem: string) => string> = {
  gerbers: (s) => `${s}-gerbers.zip`,
  bom: (s) => `${s}-bom.csv`,
  cpl: (s) => `${s}-cpl.csv`,
  step: (s) => `${s}.step`,
};

export function exportLocal(ctx: LocalContext, args: Record<string, unknown>, signal?: AbortSignal): Promise<CallToolResult> {
  return guarded(async () => {
    const kind = String(args.kind ?? "") as LocalExportKind;
    if (!LOCAL_EXPORT_KINDS.includes(kind)) return refusalResult(refusal("bad_kind", `\`kind\` must be one of ${LOCAL_EXPORT_KINDS.join(", ")}.`, "Call export_local again with one of those kinds."));
    const p = await projectFiles(args.path, ctx.home);
    const dir = await resolveTargetDir(typeof args.dir === "string" && args.dir.trim() ? args.dir : path.join(p.root, "exports"), { home: ctx.home, cwd: ctx.cwd, protectedDirs: [ctx.auth.store.dir] });
    const made = await runExport(kind, p, signal);
    try {
      const name = LOCAL_EXPORT_NAME[kind](p.stem);
      let chunks: AsyncIterable<Uint8Array>;
      if (kind === "gerbers") {
        const entries = await Promise.all(made.files.map(async (f) => ({ path: f, data: await fsp.readFile(path.join(made.dir, f)) })));
        const zip = buildZip(entries);
        chunks = (async function* () {
          yield zip;
        })();
      } else {
        const data = await fsp.readFile(path.join(made.dir, made.files[0]));
        chunks = (async function* () {
          yield data;
        })();
      }
      const saved = await writeAtomic(dir, name, chunks, args.overwrite === true);
      return okResult({ ...saved, kind, kicad: made.kicad, ...(kind === "gerbers" ? { files: made.files } : {}) });
    } finally {
      await fsp.rm(made.dir, { recursive: true, force: true });
    }
  });
}

export function restoreLocal(ctx: LocalContext, args: Record<string, unknown>): Promise<CallToolResult> {
  return guarded(async () => {
    const { root } = await locateProject(String(args.path ?? ""), ctx.home);
    const ws = await Workspace.load(root);
    if (!ws) return refusalResult(refusal("not_bound", "This folder is not bound to HeyPCB, so it has no sync backups.", "Bind it with open_kicad_project first."));
    const bound = await registry(ctx).adopt(ws);
    if (typeof args.revision !== "string" || !args.revision.trim()) return okResult({ root, backups: await listBackups(bound) });
    const revision = args.revision.trim();
    return bound.lock.run(async () => okResult({ root, ...(await restore(bound, revision)), note: "Reload the restored files in KiCad if they are open. They go to HeyPCB with the next sync." }));
  });
}

export function unbindKicadProject(ctx: LocalContext, args: Record<string, unknown>): Promise<CallToolResult> {
  return guarded(async () => {
    const id = projectId(args.project);
    if (!id) return refusalResult(refusal("bad_project", "`project` must be the id of the HeyPCB project the folder is bound to.", "Pass the `project` id open_kicad_project returned for this folder."));
    const { root } = await locateProject(String(args.path ?? ""), ctx.home);
    const notBound = () => okResult({ root, project: id, unbound: false, note: "This folder is not bound to a HeyPCB project, so nothing changed." });
    const otherBinding = (ws: Workspace): Refusal | null => {
      if (ws.state.apiBase !== ctx.config.apiBase) {
        return refusal("bound_elsewhere", `This folder is bound to a project on ${ws.state.apiBase}, not ${ctx.config.apiBase}.`, "Nothing was changed. Unbind it with HeyPCB set to that server.", { root });
      }
      if (ws.state.projectId !== id) {
        return refusal("project_mismatch", `This folder is bound to the HeyPCB project ${ws.state.projectId}, not ${id}.`, `Nothing was changed. If the user wants this folder to stop syncing, pass project ${ws.state.projectId}.`, { root, bound: ws.state.projectId });
      }
      return null;
    };
    const found = await Workspace.load(root);
    if (!found) return notBound();
    const refused = otherBinding(found);
    if (refused) return refusalResult(refused);
    const workspaces = registry(ctx);
    // Under the lock calls on this folder hold, so none of them is halfway
    // through a sync. If a call opens the folder while this one waits, wait
    // on that call's lock instead.
    for (;;) {
      const held = await workspaces.held(found);
      const result = await held.lock.run(async (): Promise<CallToolResult | null> => {
        if ((await workspaces.held(found)) !== held) return null;
        const current = await Workspace.load(root);
        if (!current) return notBound();
        const changed = otherBinding(current);
        if (changed) return refusalResult(changed);
        await workspaces.unbind(held);
        const conflicts = current.state.conflicts.map((rel) => ({ path: rel, heypcb_copy: rel + NEW_SUFFIX }));
        return okResult({
          root,
          project: id,
          unbound: true,
          ...(conflicts.length ? { conflicts } : {}),
          note:
            `Calls with ${id} now run on HeyPCB without syncing this folder; the HeyPCB project is unchanged. ` +
            (conflicts.length ? `Both copies of ${conflicts.map((c) => c.path).join(", ")} stay: the file here and HeyPCB's version beside it as ${NEW_SUFFIX}. ` : "") +
            "Calling open_kicad_project on this folder again binds it to a new HeyPCB project.",
        });
      });
      if (result) return result;
    }
  });
}

export async function callLocalTool(ctx: LocalContext, name: string, args: Record<string, unknown> | undefined, signal?: AbortSignal): Promise<CallToolResult> {
  const a = args ?? {};
  switch (name) {
    case "open_kicad_project":
      return openKicadProject(ctx, a, signal);
    case "upload_project":
    case "upload_kicad_project":
      return uploadProject(ctx, a, signal);
    case "save_export":
      return saveExport(ctx, a, signal);
    case "install_parts":
      return installPartsTool(ctx, a, signal);
    case "check_local":
      return checkLocal(ctx, a, signal);
    case "export_local":
      return exportLocal(ctx, a, signal);
    case "restore_local":
      return restoreLocal(ctx, a);
    case "unbind_kicad_project":
      return unbindKicadProject(ctx, a);
  }
  throw new Error(`not a local tool: ${name}`);
}
