/**
 * The local MCP server the agent talks to over stdio: the remote server's
 * tools 1:1 (or their names while it cannot be asked), plus the local
 * tools. A remote tool's call is forwarded with its progress and its
 * cancellation, and its result comes back as the remote server sent it —
 * with two additions only:
 *
 * - `_meta.heypcb.idempotencyKey` and `maxCost` on the way out (billing.ts);
 * - when the call's `project` is bound to a folder here (open_kicad_project),
 *   the folder is synced around it (workspace.ts): changes here pushed
 *   before; after a call the server marks as changing the design
 *   (`readOnlyHint: false`), HeyPCB's changes pulled back.
 *   What changed here is added as `_meta.heypcb.local` and one text line.
 *
 * Every request to the remote server also names the agent driving this one,
 * as it named itself at `initialize` (remote.ts `AGENT_HEADER`).
 */
import path from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ErrorCode, GetPromptRequestSchema, ListPromptsRequestSchema, ListToolsRequestSchema, McpError, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { KICAD_PROMPT, KICAD_WORKFLOW, kicadPrompt } from "./kicad-prompt.ts";
import { Auth } from "./auth.ts";
import { heypcbMeta, Spend } from "./billing.ts";
import { OFFLINE_CATALOG } from "./catalog.ts";
import type { Config } from "./config.ts";
import { CredentialStore } from "./credentials.ts";
import { callLocalTool, LOCAL_TOOL_NAMES, LOCAL_TOOLS, projectId } from "./local-tools.ts";
import { RefusalError, refusalResult, type Refusal } from "./refusal.ts";
import { agentHeader, Remote, type Progress } from "./remote.ts";
import { callSerialTool, SerialPorts, SERIAL_TOOL_NAMES, SERIAL_TOOLS } from "./serial.ts";
import { VERSION } from "./version.ts";
import { WorldRows } from "./world-fetch.ts";
import { FileApi, filesOf, mergePulls, NEW_SUFFIX, pull, push, Workspace, WORKSPACE_DIR, Workspaces, type PullResult, type PushResult } from "./workspace.ts";

// Keep local and hosted workflow examples opt-in.
export const LOCAL_NOTE =
  "Choose your own PCB design method, including native KiCad, Python or any suitable tools. No HeyPCB call is required. " +
  "Optional local checks include verify_design_contract, evaluate_routing_quality, compare_designs and simulate_tolerances. Preserve original requirements and report unchecked items. " +
  "lookup_board_part can preview parts and 3D model queries locally. Hosted calls can sync linked projects or cost money. Get authorization for transfers, charges, delegation and publishing. " +
  "The heypcb_workflows prompt includes optional examples and hosted guidance.";

export const GUIDES = { name: "heypcb_workflows", description: "Optional local workflows, file sync and hosted service instructions." };
export const WORKFLOW_GUIDE =
  "This is HeyPCB's local MCP server (@heypcb/mcp). For an existing board (a Circuit World board, or a KiCad project in a folder here) and a small change, the fast path stays on this computer, on boards of any size: " +
  "fetch_circuit_world_board (a Circuit World board into a new folder) → board_facts_local → render_local → check_local kind drc_erc (the before report) → add_text_local (silkscreen text at a checked clear spot) → check_local kind drc_erc with compare: true (what the change added or removed) → export_local kind fab (Gerbers, BOM.csv, CPL.csv). " +
  "For local work fetch with id and dir only, using the original ZIP. For a checked label copy preview add_text_local directly on the checkout. After review use add_text_local with the reviewed exact x/y, sourceSha256 and new packageDir. That completes the copy, edit, checks, export, report and hash review together. With an untouched original folder available, skip the separate render and both check calls. After editing, use export_local kind fab with baseline (original folder), verify true and top (PNG path) for fresh checks of both versions, differences, files and image in one call. For one centered horizontal silk label include labelReportDir to recheck the saved label, compare the actual Gerber strokes, audit both CSVs and write REPORT.md. Inspect labelEvidence and checks. " +
  "Sign-in is needed only for fetch_circuit_world_board and HeyPCB's remote tools; the rest is KiCad's kicad-cli here, free. " +
  "Which text tool: add_text_local, the fast path's, for text on any silkscreen or fab side (F/B.SilkS, F/B.Fab), placed exact, nearest or auto, as a byte-exact splice that needs no KiCad Python; " +
  "label_local for a short front label that KiCad 10's pcbnew places and verifies before it is written (preview it first, then apply with its applyRevision). " +
  KICAD_WORKFLOW + " " +
  "For local PCB repairs use repair_local with just path first (no upload). To sync a KiCad project, call open_kicad_project with its folder first and use the `project` id it returns: " +
  "every HeyPCB tool then keeps that folder in sync (your edits go up before a call, HeyPCB's come back after it, with backups). " +
  "To push a KiCad project here to HeyPCB, or to publish it to Circuit World as a new version with notes, call push_project with its folder: one call, like git push and a release, never the website. " +
  "For a one-off upload from this computer call upload_project with path. After a preview, omit dry_run to send. It handles ZIPs and manifests locally. Keep file bytes and base64 out of chat. " +
  "If create_project already made an empty KiCad project, pass its id as project to upload_project. To check an uncertain transfer pass path, project and verify_only: true. A preview timeout is no reason to resend. " +
  "It also adds save_export (HeyPCB's files to a folder here), " +
  "check_local / export_local (KiCad's own DRC, ERC and exports via kicad-cli, free), restore_local and unbind_kicad_project (stop syncing a folder). " +
  "serial_list_ports, serial_open, serial_read, serial_write and serial_close talk to a real board on a serial port here (macOS and Linux): nothing of it passes through HeyPCB. " +
  "A tool that answers ok:false explains itself in `error` and says what to do in `fix`.";

export type ServeOptions = {
  config: Config | null;
  /** When the configuration itself is unusable, every tool answers this. */
  configRefusal?: Refusal;
  store: CredentialStore;
  /** How long to wait for the remote server before answering `initialize` (ms). */
  startupWaitMs?: number;
  /** The most this server process may spend (--max-spend); null for no cap. */
  maxSpend?: number | null;
  /** Test seams. */
  serial?: SerialPorts;
  localSeams?: { pollMs?: number; cloneDeadlineMs?: number; progressMs?: number };
  home?: string;
  cwd?: string;
  auth?: Auth;
  log?: (line: string) => void;
};

export type Running = { server: Server; remote: Remote | null; spend: Spend; close: () => Promise<void> };

type LocalReport = {
  root: string;
  pushed?: string[];
  local_files_changed?: string[];
  deleted_here?: string[];
  open_in_kicad?: string[];
  conflicts?: string[];
  kept?: string[];
  backup?: string | null;
  sync_error?: Refusal;
};

function report(ws: Workspace, pushed: PushResult | null, pulled: PullResult | null): LocalReport {
  const r: LocalReport = { root: ws.root };
  if (pushed?.pushed.length) r.pushed = pushed.pushed;
  if (pulled) {
    if (pulled.changed.length) r.local_files_changed = pulled.changed;
    if (pulled.deleted.length) r.deleted_here = pulled.deleted;
    if (pulled.openInKicad.length) r.open_in_kicad = pulled.openInKicad;
    if (pulled.conflicts.length) r.conflicts = pulled.conflicts;
    if (pulled.kept.length) r.kept = pulled.kept;
    if (pulled.backup) r.backup = pulled.backup;
  }
  return r;
}

/** The files a pull that failed partway already wrote or removed here, as the local report names them. */
function failedPullReport(r: Refusal): Pick<LocalReport, "local_files_changed" | "deleted_here"> {
  const { changed, deleted } = filesOf(r);
  return { ...(changed.length ? { local_files_changed: changed } : {}), ...(deleted.length ? { deleted_here: deleted } : {}) };
}

/** One sentence for the agent: what changed in the folder, and what the user must do in KiCad. */
function localLine(r: LocalReport): string | null {
  const parts: string[] = [];
  const changed = [...(r.local_files_changed ?? []), ...(r.deleted_here ?? [])];
  if (changed.length) {
    parts.push(`HeyPCB updated ${changed.join(", ")} in ${r.root} (the old copies are in ${path.join(WORKSPACE_DIR, "backup")}).`);
    parts.push(r.open_in_kicad?.length ? `${r.open_in_kicad.join(", ")} ${r.open_in_kicad.length === 1 ? "is" : "are"} open in KiCad: tell the user to reload (File → Revert) before editing, or a save there will overwrite these changes.` : "Tell the user to reload them in KiCad if they are open.");
  }
  if (r.sync_error) parts.push(`The folder is not fully synced: ${r.sync_error.error} ${r.sync_error.fix}`);
  return parts.length ? parts.join(" ") : null;
}

function withMeta(result: CallToolResult, add: Record<string, unknown>, line: string | null): CallToolResult {
  const meta = (result._meta ?? {}) as Record<string, unknown>;
  return {
    ...result,
    content: line ? [...(result.content ?? []), { type: "text", text: line }] : result.content,
    _meta: { ...meta, heypcb: { ...heypcbMeta(meta), ...add } },
  };
}

export async function startServer(transport: Transport, opts: ServeOptions): Promise<Running> {
  const log = opts.log ?? ((line: string) => process.stderr.write(`[heypcb-mcp] ${line}\n`));
  const config = opts.config;
  const auth = config ? (opts.auth ?? new Auth(config, opts.store)) : null;
  const remote = config && auth ? new Remote(config, auth) : null;
  const spend = new Spend(opts.maxSpend ?? null);
  // This session's serial ports (serial.ts): open until serial_close, or until this server stops.
  const serial = opts.serial ?? new SerialPorts();
  const workspaces = config ? new Workspaces(path.join(opts.store.dir, "workspaces.json"), config.apiBase) : null;
  const api = config && auth ? new FileApi({ config, auth }) : null;
  // The boards search_circuit_world answered through this server: fetch_circuit_world_board records where one came from.
  const worldRows = new WorldRows();

  if (remote) {
    // Ask the remote server for its tools before answering `initialize`, for a
    // moment only: a slow network must not stall the agent's startup.
    const first = remote.connect().catch((err) => {
      log(`not connected to ${config!.mcpUrl.href} yet: ${remote.translate(err).error}`);
    });
    await Promise.race([first, new Promise((r) => setTimeout(r, opts.startupWaitMs ?? 4000))]);
  }

  const instructions = LOCAL_NOTE;
  const server = new Server({ name: "heypcb", version: VERSION }, { capabilities: { tools: { listChanged: true }, prompts: {} }, instructions });

  let initialized = false;
  let advertised = "";
  const toolList = (): Tool[] => {
    const remoteTools = (remote?.tools ?? OFFLINE_CATALOG).filter((t) => !LOCAL_TOOL_NAMES.has(t.name) && !SERIAL_TOOL_NAMES.has(t.name));
    return [...remoteTools, ...LOCAL_TOOLS, ...SERIAL_TOOLS];
  };
  const notifyIfChanged = () => {
    const now = JSON.stringify(toolList());
    if (initialized && now !== advertised) {
      advertised = now;
      server.sendToolListChanged().catch(() => {});
    }
  };
  server.oninitialized = () => {
    initialized = true;
  };
  if (remote) {
    remote.onToolsChanged = notifyIfChanged;
    // The agent's own name for itself, from its `initialize`, on each request
    // from then on: HeyPCB's history says "with Claude Code on <this computer>".
    remote.agent = () => agentHeader(server.getClientVersion());
  }

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    if (remote && !remote.connected) await remote.tryConnect();
    const tools = toolList();
    advertised = JSON.stringify(tools);
    return { tools };
  });

  // The native workflow is available even before login. Keep remote pagination intact.
  server.setRequestHandler(ListPromptsRequestSchema, async (req, extra) => {
    const cursor = req.params?.cursor;
    const page = remote ? await remote.listPrompts(cursor, extra.signal) : { prompts: [] };
    const prompts = page.prompts.filter(p => p.name !== KICAD_PROMPT.name && p.name !== GUIDES.name);
    if (cursor === undefined) prompts.unshift(KICAD_PROMPT, GUIDES);
    return { ...page, prompts };
  });

  server.setRequestHandler(GetPromptRequestSchema, async (req, extra) => {
    if (req.params.name === GUIDES.name) {
      const text = [WORKFLOW_GUIDE, remote?.instructions].filter(Boolean).join("\n\n");
      return { messages: [{ role: "user", content: { type: "text", text } }] };
    }
    if (req.params.name === KICAD_PROMPT.name) return kicadPrompt(req.params.arguments);
    if (!remote) {
      const r = opts.configRefusal;
      throw new McpError(ErrorCode.InternalError, r ? `${r.error} ${r.fix}` : "HeyPCB is not configured.");
    }
    return remote.getPrompt(req.params.name, req.params.arguments, extra.signal);
  });

  server.setRequestHandler(CallToolRequestSchema, async (req, extra): Promise<CallToolResult> => {
    const { name } = req.params;
    const args = req.params.arguments as Record<string, unknown> | undefined;
    // A board on this computer's serial port: no HeyPCB sign-in, no configuration, nothing sent anywhere.
    if (SERIAL_TOOL_NAMES.has(name)) return callSerialTool(serial, name, args, extra.signal);
    if (!config || !auth || !remote || !workspaces || !api) return refusalResult(opts.configRefusal!);
    const token = req.params._meta?.progressToken;
    const relay = (p: Progress) => {
      if (token === undefined) return;
      extra
        .sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: p.progress, ...(p.total !== undefined ? { total: p.total } : {}), ...(p.message !== undefined ? { message: p.message } : {}) } })
        .catch(() => {});
    };
    // A local tool gets the link to HeyPCB, this session's spend and the call's own _meta (fetch_circuit_world_board
    // clones through them, under the caller's maxCost and idempotency key), the search rows seen, and the call's progress.
    if (LOCAL_TOOL_NAMES.has(name)) {
      const meta = req.params._meta as Record<string, unknown> | undefined;
      return callLocalTool({ config, auth, workspaces, home: opts.home, cwd: opts.cwd, remote, spend, meta, worldRows, progress: relay, ...opts.localSeams }, name, args, extra.signal);
    }
    const prepared = spend.prepare(name, req.params._meta as Record<string, unknown> | undefined);
    if ("refusal" in prepared) return refusalResult(prepared.refusal);
    const meta = prepared.meta;
    const forward = () => remote.callTool(name, args, { signal: extra.signal, onProgress: relay, meta });

    const id = projectId(args?.project);
    let ws: Workspace | null;
    try { ws = id ? await workspaces.forProject(id) : null; }
    catch (err) {
      if (err instanceof RefusalError) return refusalResult(err.refusal);
      throw err;
    }
    let result: CallToolResult;
    if (!ws) {
      result = await forward();
      await spend.record(result, name, meta);
    } else {
      // The server's own word on whether this tool changes the design; unknown (offline catalog) counts as changing.
      const tool = remote.tools?.find((t) => t.name === name);
      const mutating = tool?.annotations?.readOnlyHint !== true;
      const usageLog = path.join(ws.dir, "usage.log");
      const run = async (): Promise<CallToolResult> => {
        let pushed: PushResult;
        // A read whose push could not make the pull the folder owes still reads HeyPCB's copy: the edits here wait.
        let readSyncError: Refusal | null = null;
        // ws.closed: unbound, or bound to another project, since this call found it. It runs on HeyPCB only.
        const doPush = async (): Promise<PushResult> => (ws.closed ? { pushed: [], deleted: [] } : push(ws, api, { signal: extra.signal }));
        try {
          pushed = mutating ? await doPush() : await ws.lock.run(doPush);
        } catch (err) {
          if (!(err instanceof RefusalError)) throw err;
          if (!mutating && err.refusal.code === "pull_failed") readSyncError = err.refusal;
          else if (err.refusal.code !== "workspace_unbound") return refusalResult(err.refusal);
          pushed = { pushed: [], deleted: [] }; // unbound meanwhile: the call runs on HeyPCB only
        }
        const res = await forward();
        await spend.record(res, name, meta, ws.closed ? undefined : usageLog);
        // A pull the folder owed from an earlier push ran inside push(): the files it changed here are reported, with
        // the reload line, on a read too.
        const owed = pushed.owed ?? null;
        if (!mutating || res.isError || ws.closed) {
          if (readSyncError) {
            const local: LocalReport = { root: ws.root, sync_error: readSyncError, ...failedPullReport(readSyncError) };
            return withMeta(res, { local }, localLine(local));
          }
          if (owed && (owed.changed.length || owed.deleted.length)) {
            const local = report(ws, pushed, owed);
            return withMeta(res, { local }, localLine(local));
          }
          return pushed.pushed.length ? withMeta(res, { local: report(ws, pushed, null) }, null) : res;
        }
        let pulled: PullResult | null = null;
        const local = report(ws, pushed, owed);
        try {
          pulled = await pull(ws, api, { knownRevision: typeof heypcbMeta(res._meta).revision === "string" ? (heypcbMeta(res._meta).revision as string) : null, signal: extra.signal });
          Object.assign(local, report(ws, pushed, mergePulls(owed, pulled)));
        } catch (err) {
          if (!(err instanceof RefusalError)) throw err;
          local.sync_error = err.refusal;
          const failed = failedPullReport(err.refusal);
          if (failed.local_files_changed) local.local_files_changed = [...new Set([...(local.local_files_changed ?? []), ...failed.local_files_changed])];
          if (failed.deleted_here) local.deleted_here = [...new Set([...(local.deleted_here ?? []), ...failed.deleted_here])];
        }
        if (pulled?.conflicts.length) {
          // HeyPCB's change landed beside the user's own save: the call did its work, but the folder needs a decision.
          return refusalResult({
            ok: false,
            code: "kicad_saved_during_call",
            error: `${name} finished on HeyPCB, but ${pulled.conflicts.join(", ")} ${pulled.conflicts.length === 1 ? "was" : "were"} also saved here (in KiCad?) while it ran, so HeyPCB's version was written beside ${pulled.conflicts.length === 1 ? "it" : "them"} as ${NEW_SUFFIX} instead of overwriting.`,
            fix: "Ask the user which to keep, then call open_kicad_project with this folder and on_conflict \"take_heypcb\" (use HeyPCB's version; theirs is backed up) or \"keep_local\" (keep theirs; HeyPCB's change is replaced). Until then the folder does not sync.",
            retryable: false,
            local,
            result: res.structuredContent ?? res.content,
          });
        }
        return withMeta(res, { local }, localLine(local));
      };
      // A changing call holds the folder for its whole length; a read only for its push.
      result = mutating ? await ws.lock.run(run) : await run();
    }

    if (name === "whoami" && !result.isError) result = withMeta(result, { session: spend.summary() }, spend.line());
    if (name === "search_circuit_world") worldRows.note(result);
    // A call that reached the remote server may have shown it has (other) tools now.
    notifyIfChanged();
    return result;
  });

  await server.connect(transport);
  return {
    server,
    remote,
    spend,
    close: async () => {
      // A renewal in flight writes its answer first: stopping mid-request leaves a token the server may have spent (#2424).
      await auth?.settle();
      await serial.closeAll();
      await remote?.close();
      await server.close();
    },
  };
}
