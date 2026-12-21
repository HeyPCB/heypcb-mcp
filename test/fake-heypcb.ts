/**
 * A fake HeyPCB API host for the tests and the local smoke run: a real MCP
 * server on POST /mcp (the official SDK, stateless Streamable HTTP, as the
 * contract's remote server is), the device-code and token endpoints, and the
 * REST routes the local tools call — the import, exports, the project file
 * API (revisions, 409 on a stale base) — and a charge ledger
 * keyed by idempotency key. Everything it receives is recorded; each import
 * upload also parsed (`imports`): the file as sent, its name and type.
 */
import { buildZip } from "../src/zip.ts";
import http from "node:http";
import { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ErrorCode, GetPromptRequestSchema, ListPromptsRequestSchema, ListToolsRequestSchema, McpError, type Prompt, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { createHash, webcrypto } from "node:crypto";
import { readZip } from "./helpers.ts";
import type { RotationModel } from "./fake-rotation.ts";

// The SDK's SERVER transport (only this fake uses it) reads the global
// `crypto`, which Node 18 does not define without a flag.
if (!(globalThis as { crypto?: unknown }).crypto) (globalThis as { crypto?: unknown }).crypto = webcrypto;

export const REMOTE_TOOLS: Tool[] = [
  {
    name: "echo",
    title: "Echo",
    description: "Answers with what it was sent. Free.",
    inputSchema: { type: "object", properties: { text: { type: "string", description: "Anything." }, n: { type: "integer", minimum: 0 } }, required: ["text"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "slow",
    description: "Sends progress, then waits until it is cancelled or `finishAfterMs` passes.",
    inputSchema: { type: "object", properties: { steps: { type: "integer" }, finishAfterMs: { type: "integer" } } },
  },
  {
    name: "refuse",
    description: "Always answers a refusal.",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
  },
  {
    name: "bad_params",
    description: "Always answers a JSON-RPC InvalidParams error.",
    inputSchema: { type: "object", properties: {} },
  },
];

/** Tools that work on a project's files in the fake: they change the board and report the revision, parts and charge. */
export const DESIGN_TOOLS: Tool[] = [
  {
    name: "edit_board",
    description: "Appends `text` to the project's board on HeyPCB (a design change).",
    inputSchema: { type: "object", properties: { project: { type: "string" }, text: { type: "string" } }, required: ["project"] },
    annotations: { readOnlyHint: false },
  },
  {
    name: "add_parts",
    description: "Adds parts to the board; names them in _meta.heypcb.parts.",
    inputSchema: { type: "object", properties: { project: { type: "string" }, parts: { type: "array", items: { type: "string" } } }, required: ["project"] },
    annotations: { readOnlyHint: false },
  },
  {
    name: "read_board",
    description: "Reads the project's board as HeyPCB has it.",
    inputSchema: { type: "object", properties: { project: { type: "string" } }, required: ["project"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "whoami",
    description: "Your account and balance.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  },
];

/** Circuit World's search and its copy into the account, as the remote server answers them (fetch_circuit_world_board calls the copy). */
export const WORLD_TOOLS: Tool[] = [
  {
    name: "search_circuit_world",
    description: "Finds published Circuit World boards; each row says its licence and, for an imported board, where it came from.",
    inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: "clone_circuit_world_board",
    description: "Copies a published Circuit World board into the account as a new project; answers status running while it copies.",
    inputSchema: { type: "object", properties: { id: { type: "string" }, publication: { type: "object" }, name: { type: "string" } }, required: ["id"] },
    annotations: { readOnlyHint: false, idempotentHint: false },
  },
];

/** A board's checkpoint and Circuit World's publish, as push_project calls them (2026-12-20). */
export const PUBLISH_TOOLS: Tool[] = [
  {
    name: "save_checkpoint",
    description: "Saves the whole board under a label, so restore_board can bring it back.",
    inputSchema: { type: "object", properties: { project: { type: "string" }, label: { type: "string" } }, required: ["project"] },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: "publish_board",
    description: "Publishes the board to Circuit World, or updates it with a new version and its notes.",
    inputSchema: { type: "object", properties: { project: { type: "string" }, notes: { type: "string" }, title: { type: "string" }, license: { type: "string" }, tags: { type: "array", items: { type: "string" } } }, required: ["project"] },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  },
  {
    name: "get_publication",
    description: "Reads whether the board is on Circuit World, with its newest version.",
    inputSchema: { type: "object", properties: { project: { type: "string" } }, required: ["project"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "get_publish_result",
    description: "Collects a publish that was still running.",
    inputSchema: { type: "object", properties: { handle: { type: "string" } }, required: ["handle"] },
    annotations: { readOnlyHint: true },
  },
];

/** Everything the fake's MCP server lists. */
export const FAKE_TOOLS: Tool[] = [...REMOTE_TOOLS, ...DESIGN_TOOLS, ...WORLD_TOOLS, ...PUBLISH_TOOLS];

/** publish_board's answers: `running` answers of status running first (get_publish_result then finishes it), or `refusal` every time; `checkpointRefusal` for save_checkpoint. */
export type PublishScript = { running?: number; refusal?: Record<string, unknown>; checkpointRefusal?: Record<string, unknown> };

/**
 * The fake's Circuit World copy: `running` answers of status running first,
 * then a project holding `files` (the copy is made once per board id), or
 * `refusal` every time. Its answer carries only the fields HeyPCB's own
 * clone answer has, with proposeUrl and next: no source. `rows` are what
 * search_circuit_world answers (`author` and `sourceUrl` on an imported
 * board).
 */
export type CloneScript = { archive?: Buffer; wrongUrl?: boolean; redirect?: boolean; running?: number; files?: Record<string, string | Buffer>; refusal?: Record<string, unknown>; licence?: string; rows?: Array<Record<string, unknown>> };

/** The prompts the fake remote offers (unless `noPrompts`). */
export const FAKE_PROMPTS: Prompt[] = [
  { name: "design_board", title: "Design a board", description: "Design a board from a brief.", arguments: [{ name: "brief", description: "What the board does.", required: true }] },
  { name: "review_board", description: "Review a board.", arguments: [{ name: "project", required: true }] },
];

export const REFUSAL = { ok: false, code: "wallet_empty", error: "Your HeyPCB balance is used up.", fix: "Add credit in Settings → Plan & billing, then call build_board again.", retryable: false };

export type Recorded = { method: string; path: string; headers: http.IncomingHttpHeaders; body: Buffer; sync?: { baseRevision: string; files: Array<{ path: string }>; delete: string[] } };

/** What one POST /v1/projects/import carried: the multipart `file` part as sent, the `name` field, the key. */
export type ImportUpload = { fileName: string; type: string; data: Buffer; name: string | null; idempotencyKey: string | null };

/**
 * One tool's calls answered on an event stream written by hand, as HeyPCB's
 * own server writes it: a `: keepalive` comment at once, then `every`, then
 * `then`. The SDK server the fake otherwise uses sends no comments, and
 * cannot break a stream halfway.
 */
export type StreamScript = {
  /** The tool (or with `method` "prompts/get", the prompt) whose calls are scripted. */
  name: string;
  method?: "tools/call" | "prompts/get";
  /** Send no response at all, not even its headers: the request just hangs. */
  noHeaders?: boolean;
  /** `count` times, `ms` apart: a `: keepalive` comment ("beat") or a progress notification ("progress"). */
  every?: { ms: number; count: number; send: "beat" | "progress" };
  /** Then: the answer ("done"), the connection dropped, the stream ended with no answer, or nothing more on an open connection. */
  then: "answer" | "drop" | "end" | "silent";
};

export type FakeOptions = {
  firstSyncAdopted?: boolean;
  /** Bearers /mcp and /v1 accept. Anything else is 401 token_expired. */
  acceptTokens?: Set<string>;
  /** Answers for POST /oauth/token, in order (the last repeats). */
  tokenAnswers?: Array<{ status: number; body: Record<string, unknown> }>;
  /** The server's refresh rotation, modelled (fake-rotation.ts): refresh grants and revokes go to it instead. */
  rotation?: RotationModel;
  deviceCodeAnswer?: { status: number; body: Record<string, unknown> };
  /** Answers for POST /v1/projects/import, in order (the last repeats). */
  importAnswers?: Array<{ status: number; body: Record<string, unknown> }>;
  exportAnswer?: { status: number; headers: Record<string, string>; body: Buffer | string };
  /** /mcp answers this status to everything (to test transport failures). */
  mcpStatus?: number;
  /** Lose one tool's reply after dispatch, without breaking discovery. */
  mcpCallFault?: { name: string; status?: number };
  /** Answer a tool's calls on a scripted event stream (to break or quiet it halfway): one script per name. */
  mcpStream?: StreamScript | StreamScript[];
  /** Offer the project file API (default true). */
  filesApi?: boolean;
  dropPutReply?: boolean;
  manifestAfterPutFault?: boolean;
  /** The next N manifest reads of a project that has a revision fail (503), then they answer again. */
  manifestFaults?: number;
  /** Called once a sync has landed, before its reply. */
  afterPut?: () => void;
  /** After a PUT, answer this many manifest reads, then 503 the rest: put()'s own read-back lands, the pull after it fails. */
  manifestReadsAfterPut?: number;
  /** Answer the next `times` file PUTs (default 1) with a 409 of this code and nothing written: the idempotency layer's or a refusal's. */
  put409?: { code: string; times?: number; omitWritten?: boolean; status?: number };
  duringDownload?: (rel: string) => Promise<void> | void;
  omitBilling?: boolean;
  /** Price per tool call (the ledger charges once per idempotency key). */
  prices?: Record<string, number>;
  /** Leave `_meta.heypcb.revision` out of results (the client then asks the file list). */
  omitRevision?: boolean;
  /** Offer no prompts capability (an older remote server). */
  noPrompts?: boolean;
  /** Called while a design tool runs, before it answers (to act "during the call"). */
  duringCall?: (tool: string) => Promise<void> | void;
  /** clone_circuit_world_board's answers. */
  clone?: CloneScript;
  /** save_checkpoint's and publish_board's answers. */
  publish?: PublishScript;
};

export type FakeProject = { revision: number; files: Map<string, Buffer>; stem: string };

export type Fake = {
  url: string;
  mcpUrl: string;
  requests: Recorded[];
  rpc: Array<{ method?: string; id?: unknown; params?: Record<string, unknown> }>;
  /** JSON-RPC ids of tools/call requests the fake saw cancelled. */
  cancelled: unknown[];
  /** Each call `mcpStream` answered: its JSON-RPC id, and whether its connection has closed. */
  streams: Array<{ id: unknown; closed: boolean }>;
  /** Every import upload, parsed, in the order it arrived. */
  imports: ImportUpload[];
  /** Each clone_circuit_world_board call's arguments, in order, and the `_meta` it came with. */
  clones: Array<Record<string, unknown>>;
  cloneMeta: Array<Record<string, unknown>>;
  /** Each save_checkpoint, publish_board and get_publish_result call's arguments, in order. */
  checkpoints: Array<Record<string, unknown>>;
  publishes: Array<Record<string, unknown>>;
  publishResults: Array<Record<string, unknown>>;
  opts: FakeOptions;
  projects: Map<string, FakeProject>;
  /** Idempotency key → amount charged. */
  ledger: Map<string, number>;
  /** Change a file on HeyPCB's side, as an edit on the web would. */
  editFile: (id: string, path: string, data: string | Buffer) => void;
  revisionOf: (id: string) => string;
  close: () => Promise<void>;
};

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function json(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}

/** A call answered as `script` says (StreamScript). A response left open ends when the fake closes. */
async function scripted(res: http.ServerResponse, call: { id?: unknown; params?: { _meta?: { progressToken?: unknown } } }, script: StreamScript): Promise<void> {
  if (script.noHeaders) return;
  const frame = (message: unknown) => `event: message\ndata: ${JSON.stringify(message)}\n\n`;
  res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store" });
  res.write(": keepalive\n\n");
  const every = script.every;
  for (let i = 1; every && i <= every.count; i++) {
    await new Promise((r) => setTimeout(r, every.ms));
    if (res.destroyed) return;
    const progress = { jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: call.params?._meta?.progressToken, progress: i, total: every.count } };
    res.write(every.send === "beat" ? ": keepalive\n\n" : frame(progress));
  }
  const result = script.method === "prompts/get" ? { messages: [] } : { content: [{ type: "text", text: "done" }] };
  if (script.then === "answer") res.end(frame({ jsonrpc: "2.0", id: call.id, result }));
  else if (script.then === "drop") res.socket?.destroy();
  else if (script.then === "end") res.end();
}

export async function startFakeHeypcb(opts: FakeOptions = {}): Promise<Fake> {
  const requests: Recorded[] = [];
  const rpc: Fake["rpc"] = [];
  const cancelled: unknown[] = [];
  const streams: Fake["streams"] = [];
  const imports: ImportUpload[] = [];
  const clones: Array<Record<string, unknown>> = [];
  const cloneMeta: Array<Record<string, unknown>> = [];
  const checkpoints: Array<Record<string, unknown>> = [];
  const publishes: Array<Record<string, unknown>> = [];
  const publishResults: Array<Record<string, unknown>> = [];
  let versions = 0;
  let manifestReadsAfterPut = 0;
  let latestVersion: Record<string, unknown> | null = null;
  const inflight = new Map<string, AbortController>();
  let tokenIdx = 0;
  let importIdx = 0;
  const projects = new Map<string, FakeProject>();
  const ledger = new Map<string, number>();
  const syncReplies = new Map<string, { signature: string; answer: Record<string, unknown> }>();
  let balance = 100;
  const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
  const rev = (p: FakeProject) => `r${p.revision}`;
  const listing = (p: FakeProject) => ({ ok: true, revision: rev(p), files: [...p.files].map(([path, data]) => ({ path, sha256: sha(data), bytes: data.length })) });
  const editFile = (id: string, path: string, data: string | Buffer) => {
    const p = projects.get(id)!;
    p.files.set(path, Buffer.from(data));
    p.revision++;
  };

  const bearerOk = (req: http.IncomingMessage) => {
    const h = req.headers.authorization ?? "";
    const tok = h.startsWith("Bearer ") ? h.slice(7) : "";
    return !opts.acceptTokens || opts.acceptTokens.has(tok);
  };
  const unauthorized = (res: http.ServerResponse) =>
    json(res, 401, { ok: false, code: "token_expired", error: "This access token has expired.", fix: "Refresh it.", retryable: false }, { "www-authenticate": 'Bearer error="invalid_token"' });

  function mcpServer(): Server {
    const s = new Server({ name: "fake-heypcb", version: "0.0.0" }, { capabilities: opts.noPrompts ? { tools: {} } : { tools: {}, prompts: {} }, instructions: "Fake HeyPCB remote: use echo." });
    s.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: FAKE_TOOLS }));
    if (!opts.noPrompts) {
      s.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: FAKE_PROMPTS }));
      s.setRequestHandler(GetPromptRequestSchema, async (req) => {
        const p = FAKE_PROMPTS.find((x) => x.name === req.params.name);
        if (!p) throw new McpError(ErrorCode.InvalidParams, `Unknown prompt: ${req.params.name}`);
        const args = req.params.arguments ?? {};
        for (const a of p.arguments ?? []) if (a.required && !args[a.name]) throw new McpError(ErrorCode.InvalidParams, `${a.name} is required`);
        return { description: p.description, messages: [{ role: "user", content: { type: "text", text: `${p.name}: ${JSON.stringify(args)}` } }] };
      });
    }
    s.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
      const args = (req.params.arguments ?? {}) as Record<string, unknown>;
      const name = req.params.name;
      if (DESIGN_TOOLS.some((t) => t.name === name)) return designTool(name, args, (req.params._meta ?? {}) as Record<string, unknown>);
      if (name === "clone_circuit_world_board") return cloneTool(args, (req.params._meta ?? {}) as Record<string, unknown>);
      if (PUBLISH_TOOLS.some((t) => t.name === name)) return publishTool(name, args);
      if (name === "search_circuit_world") {
        const boards = opts.clone?.rows ?? [];
        const found = { ok: true, query: String(args.query ?? ""), boards, total: boards.length, offset: 0, nextOffset: null, next: [] };
        return { content: [{ type: "text", text: JSON.stringify(found) }], structuredContent: found, _meta: { heypcb: { billing: { charged: 0.01, balance, unit: "USD" } } } };
      }
      switch (req.params.name) {
        case "search_parts":
        case "find_part_model":
        case "echo":
          return { content: [{ type: "text", text: JSON.stringify(args) }], structuredContent: { echoed: args, meta: req.params._meta ?? null } };
        case "refuse":
          return { isError: true, content: [{ type: "text", text: JSON.stringify(REFUSAL) }], structuredContent: REFUSAL };
        case "bad_params":
          throw new McpError(ErrorCode.InvalidParams, "brief is required");
        case "slow": {
          const ctl = new AbortController();
          inflight.set(String(extra.requestId), ctl);
          const token = req.params._meta?.progressToken;
          const steps = Number(args.steps ?? 3);
          for (let i = 1; i <= steps; i++) {
            if (token !== undefined) await extra.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: i, total: steps, message: `step ${i}` } });
          }
          const finish = Number(args.finishAfterMs ?? 0);
          await new Promise<void>((resolve) => {
            ctl.signal.addEventListener("abort", () => resolve(), { once: true });
            if (finish > 0) setTimeout(resolve, finish);
          });
          inflight.delete(String(extra.requestId));
          return { content: [{ type: "text", text: ctl.signal.aborted ? "cancelled" : "done" }] };
        }
        default:
          throw new McpError(ErrorCode.MethodNotFound, `no tool ${req.params.name}`);
      }
    });
    return s;
  }

  function publishTool(name: string, args: Record<string, unknown>) {
    const answer = (body: Record<string, unknown>) =>
      body.ok === false ? { isError: true, content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body } : { content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body };
    const script = opts.publish ?? {};
    const finished = (call: Record<string, unknown>) => {
      versions++;
      latestVersion = { number: versions, rev: "A", publishedAt: new Date().toISOString(), notes: call.notes ?? null };
      const worldUrl = "http://x/world/b/w0r1dboard01";
      return { ok: true, project: call.project, first: versions === 1, worldId: "w0r1dboard01", webUrl: worldUrl, version: { number: versions, rev: "A", notes: call.notes ?? null, changes: "unchanged", changed: [] }, next: [`Published version ${versions} on Circuit World: ${worldUrl}.`] };
    };
    if (name === "save_checkpoint") {
      checkpoints.push(args);
      if (script.checkpointRefusal) return answer(script.checkpointRefusal);
      const p = projects.get(String(args.project ?? ""));
      if (!p) return answer({ ok: false, code: "not_found", error: "no such project", fix: "", retryable: false });
      return answer({ ok: true, status: "finished", project: args.project, checkpoint: { id: `cp${checkpoints.length}`, label: args.label ?? null, revision: rev(p) } });
    }
    if (name === "get_publication") {
      return answer({ ok: true, project: args.project, published: versions > 0, publication: versions > 0 ? { worldId: "w0r1dboard01", webUrl: "http://x/world/b/w0r1dboard01", versionCount: versions, latestVersion } : null });
    }
    if (name === "publish_board") {
      publishes.push(args);
      if (script.refusal) return answer(script.refusal);
      if (publishes.length <= (script.running ?? 0)) {
        const handle = `mcp.publish.00000000-0000-4000-8000-${String(publishes.length).padStart(12, "0")}`;
        return answer({ ok: true, status: "running", project: args.project, handle, next: [`Call get_publish_result with {"handle": "${handle}"} in half a minute.`] });
      }
      return answer(finished(args));
    }
    publishResults.push(args);
    return answer(finished(publishes[publishes.length - 1] ?? {}));
  }

  function cloneTool(args: Record<string, unknown>, meta: Record<string, unknown>) {
    clones.push(args);
    cloneMeta.push(meta);
    const script = opts.clone ?? {};
    const id = String(args.id ?? "");
    if (script.refusal) return { isError: true, content: [{ type: "text", text: JSON.stringify(script.refusal) }], structuredContent: script.refusal };
    if (args.local === true) {
      const downloadUrl = url + "/api/world/asset/" + (script.wrongUrl ? "another" : id) + "/kicad.zip";
      const ticket = { ok: true, kind: "catalogue", worldId: id, downloadUrl, downloadAuthorization: "HeyPCB-Clone abc.def", licence: script.licence ?? "CC-BY-4.0" };
      return { content: [{ type: "text", text: JSON.stringify(ticket) }], structuredContent: ticket };
    }
    const calls = clones.filter((c) => c.id === id).length;
    if (calls <= (script.running ?? 0)) {
      const running = { ok: true, status: "running", worldId: id, note: "HeyPCB is still copying this board.", next: [`Call clone_circuit_world_board with {"id": "${id}"} again in half a minute.`] };
      return { content: [{ type: "text", text: JSON.stringify(running) }], structuredContent: running };
    }
    const projectId = `prj_world_${id}`;
    if (!projects.has(projectId)) {
      const files = new Map<string, Buffer>(Object.entries(script.files ?? { "board.kicad_pcb": "(kicad_pcb (version 20241229))\n" }).map(([k, v]) => [k, Buffer.from(v)]));
      const pro = [...files.keys()].find((f) => /\.kicad_(pro|pcb)$/.test(f) && !f.includes("/"));
      projects.set(projectId, { revision: 1, files, stem: pro ? pro.replace(/\.kicad_(pro|pcb)$/, "") : "board" });
    }
    // HeyPCB's answer: ok, the clone's own fields (no source), proposeUrl and next.
    const done = { ok: true, projectId, worldId: id, kind: "catalogue", name: "VME WREN", reused: false, licence: script.licence ?? "CERN-OHL-S-2.0", webUrl: `http://x/p/${projectId}`, worldUrl: `http://x/world/b/${id}`, proposeUrl: `http://x/world/propose/${projectId}`, next: [`The copy is the user's own project ${projectId}.`] };
    return { content: [{ type: "text", text: JSON.stringify(done) }], structuredContent: done, _meta: { heypcb: { billing: { charged: 0.1, balance, unit: "USD" } } } };
  }

  async function designTool(name: string, args: Record<string, unknown>, meta: Record<string, unknown>) {
    const h = (meta.heypcb ?? {}) as { maxCost?: number; idempotencyKey?: string };
    const price = opts.prices?.[name] ?? 0;
    const key = h.idempotencyKey ?? "";
    const replay = key !== "" && ledger.has(key);
    if (!replay && typeof h.maxCost === "number" && price > h.maxCost) {
      const r = { ok: false, code: "over_max_cost", error: `${name} costs ${price}, more than maxCost ${h.maxCost}.`, fix: "Raise the cap.", retryable: false };
      return { isError: true, content: [{ type: "text", text: JSON.stringify(r) }], structuredContent: r, _meta: { heypcb: { billing: { charged: 0, balance, unit: "USD" } } } };
    }
    const billing = () => {
      let charged = 0;
      if (!replay && price > 0) {
        ledger.set(key, price);
        balance -= price;
        charged = price;
      }
      return { charged, balance, unit: "USD" };
    };
    if (name === "whoami") return { content: [{ type: "text", text: JSON.stringify({ ok: true, balance }) }], structuredContent: { ok: true, balance }, ...(opts.omitBilling ? {} : { _meta: { heypcb: { billing: billing() } } }) };
    const p = projects.get(String(args.project ?? ""));
    if (!p) {
      const r = { ok: false, code: "not_found", error: "no such project", fix: "", retryable: false };
      return { isError: true, content: [{ type: "text", text: JSON.stringify(r) }], structuredContent: r };
    }
    await opts.duringCall?.(name);
    const board = `${p.stem}.kicad_pcb`;
    if (name === "edit_board" || name === "add_parts") {
      if (!replay) {
        const text = name === "edit_board" ? String(args.text ?? "(edited)") : `(parts ${(args.parts as string[] | undefined)?.join(" ") ?? ""})`;
        const cur = (p.files.get(board) ?? Buffer.from("(kicad_pcb\n)\n")).toString("utf8");
        editFile(String(args.project), board, cur.replace(/\)\s*$/, `  ${text}\n)\n`));
      }
    }
    const heypcb: Record<string, unknown> = opts.omitBilling ? {} : { billing: billing() };
    if (!opts.omitRevision) heypcb.revision = rev(p);
    if (name === "add_parts") heypcb.parts = args.parts ?? [];
    const out = { ok: true, board: p.files.get(board)?.toString("utf8") ?? null };
    return { content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out, _meta: { heypcb } };
  }

  const server = http.createServer(async (req, res) => {
    const body = await readBody(req);
    const url = new URL(req.url ?? "/", "http://x");
    const recorded: Recorded = { method: req.method ?? "", path: url.pathname, headers: req.headers, body };
    requests.push(recorded);
    try {
      if (url.pathname.startsWith("/api/world/asset/")) {
        if (req.headers.authorization !== "HeyPCB-Clone abc.def") return unauthorized(res);
        if (opts.clone?.redirect) {
          res.writeHead(302, { location: "/other" });
          res.end();
          return;
        }
        const zip = opts.clone?.archive ?? buildZip(Object.entries(opts.clone?.files ?? {}).map(([path, bytes]) => ({ path, data: Buffer.from(bytes) })));
        res.writeHead(200, { "Content-Type": "application/zip; charset=binary" });
        res.write(zip);
        res.end();
        return;
      }
      if (url.pathname === "/mcp") {
        if (opts.mcpStatus) return json(res, opts.mcpStatus, { ok: false, code: "not_found", error: "There's nothing at this address.", fix: "HeyPCB is at https://heypcb.ai.", retryable: false });
        if (!bearerOk(req)) return unauthorized(res);
        if (req.method !== "POST") {
          res.writeHead(405, { allow: "POST" });
          return res.end();
        }
        const parsed = JSON.parse(body.toString("utf8"));
        for (const m of Array.isArray(parsed) ? parsed : [parsed]) {
          rpc.push(m);
          if (m.method === "notifications/cancelled") {
            cancelled.push(m.params?.requestId);
            inflight.get(String(m.params?.requestId))?.abort();
          }
        }
        const fault = opts.mcpCallFault;
        if (fault && parsed.method === "tools/call" && parsed.params?.name === fault.name) {
          if (fault.status) {
            res.writeHead(fault.status, { "content-type": "text/plain" });
            return res.end("upstream reply lost");
          }
          return res.destroy();
        }
        const script = [opts.mcpStream ?? []].flat().find((s) => parsed.method === (s.method ?? "tools/call") && parsed.params?.name === s.name);
        if (script) {
          const seen = { id: parsed.id as unknown, closed: false };
          streams.push(seen);
          res.on("close", () => (seen.closed = true));
          return void scripted(res, parsed, script);
        }
        const s = mcpServer();
        const t = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        res.on("close", () => {
          t.close().catch(() => {});
          s.close().catch(() => {});
        });
        await s.connect(t);
        await t.handleRequest(req, res, parsed);
        return;
      }
      if (url.pathname === "/oauth/device/code" && req.method === "POST") {
        const a = opts.deviceCodeAnswer ?? {
          status: 200,
          body: { device_code: "hpcb_dc_fake", user_code: "BCDF-GHJK", verification_uri: "http://x/connect", verification_uri_complete: "http://x/connect?code=BCDF-GHJK", expires_in: 900, interval: 5 },
        };
        return json(res, a.status, a.body);
      }
      if (url.pathname === "/oauth/token" && req.method === "POST" && opts.rotation) {
        const form = new URLSearchParams(body.toString("utf8"));
        if (form.get("grant_type") === "refresh_token") return await opts.rotation.answer(form.get("refresh_token") ?? "", res, json);
      }
      if (url.pathname === "/oauth/revoke" && req.method === "POST" && opts.rotation) {
        opts.rotation.revoke(new URLSearchParams(body.toString("utf8")).get("token") ?? "");
        return json(res, 200, {});
      }
      if (url.pathname === "/oauth/token" && req.method === "POST") {
        const list = opts.tokenAnswers ?? [{ status: 400, body: { error: "invalid_grant" } }];
        const a = list[Math.min(tokenIdx++, list.length - 1)];
        if (a.status === 200 && typeof a.body.access_token === "string") opts.acceptTokens?.add(a.body.access_token);
        return json(res, a.status, a.body);
      }
      if (url.pathname === "/oauth/revoke" && req.method === "POST") return json(res, 200, {});
      if (url.pathname === "/v1/me") {
        if (!bearerOk(req)) return unauthorized(res);
        return json(res, 200, { ok: true, user: { id: "u1", email: "ada@example.com", name: "Ada" }, plan: { id: "pro", name: "Pro" } });
      }
      if (url.pathname === "/v1/projects/import" && req.method === "POST") {
        if (!bearerOk(req)) return unauthorized(res);
        const upload = await importUpload(body, req.headers);
        if (upload) imports.push(upload);
        const list = opts.importAnswers ?? [{ status: 200, body: { ok: true, project: { id: `prj_${123 + projects.size}`, name: "fake", revision: "r1" } } }];
        const a = list[Math.min(importIdx++, list.length - 1)];
        const id = (a.body.project as { id?: string } | undefined)?.id;
        if (a.status === 200 && id) {
          // Keep what was uploaded, as the server's copy of the project: a zip's
          // files, or one board file under its own name (the real import converts it).
          const zipped = upload && /\.zip$/i.test(upload.fileName);
          const files = zipped ? readZip(upload.data) : new Map<string, Buffer>(upload ? [[upload.fileName, upload.data]] : []);
          const pro = [...files.keys()].find((f) => /\.kicad_(pro|pcb|sch)$/.test(f) && !f.includes("/"));
          projects.set(id, { revision: 1, files, stem: pro ? pro.replace(/\.kicad_(pro|pcb|sch)$/, "") : upload && !zipped ? upload.fileName.replace(/\.[^.]+$/, "") : "board" });
        }
        return json(res, a.status, a.body);
      }
      const ex = /^\/v1\/projects\/([^/]+)\/exports\/([a-z]+)$/.exec(url.pathname);
      if (ex && req.method === "GET") {
        if (!bearerOk(req)) return unauthorized(res);
        const a = opts.exportAnswer ?? { status: 200, headers: { "content-type": "application/zip", "content-disposition": `attachment; filename="${ex[1]}-${ex[2]}.zip"` }, body: Buffer.from("PK-fake-export") };
        res.writeHead(a.status, a.headers);
        return res.end(a.body);
      }
      const fm = /^\/v1\/projects\/([^/]+)\/files(?:\/(.+))?$/.exec(url.pathname);
      if (fm && opts.filesApi !== false) {
        if (!bearerOk(req)) return unauthorized(res);
        const p = projects.get(decodeURIComponent(fm[1]));
        if (!p) return json(res, 404, { ok: false, code: "not_found", error: "no such project", fix: "", retryable: false });
        if (req.method === "GET" && fm[2] === "manifest") {
          if (opts.manifestReadsAfterPut !== undefined && p.revision > 1 && manifestReadsAfterPut++ >= opts.manifestReadsAfterPut) return json(res, 503, { ok: false, code: "runner_unavailable", error: "manifest unavailable", fix: "", retryable: true });
          if (opts.manifestFaults && p.revision > 0) {
            opts.manifestFaults--;
            return json(res, 503, { ok: false, code: "runner_unavailable", error: "manifest unavailable", fix: "", retryable: true });
          }
          if (opts.manifestAfterPutFault && p.revision > 1) return json(res, 503, { ok: false, code: "runner_unavailable", error: "manifest unavailable", fix: "", retryable: true });
          return json(res, 200, p.revision === 0 ? { ok: true, revision: null, files: [] } : listing(p));
        }
        if (fm[2] && req.method === "GET") {
          const rel = fm[2].split("/").map(decodeURIComponent).join("/");
          const data = p.files.get(rel);
          if (!data) return json(res, 404, { ok: false, code: "not_found", error: "no such file", fix: "", retryable: false });
          await opts.duringDownload?.(rel);
          res.writeHead(200, { "content-type": "application/octet-stream" });
          return res.end(data);
        }
        if (!fm[2] && req.method === "GET") return json(res, 400, { ok:false, code:"format_unsupported", error:"files is a zip route", fix:"use manifest", written:false });
        if (!fm[2] && req.method === "PUT") {
          if (!String(req.headers["content-type"]).startsWith("multipart/form-data")) return json(res, 400, { ok:false, code:"sync_body_unreadable", error:"sync is multipart", fix:"send zip and manifest", written:false });
          const form = await new Response(new Uint8Array(body), { headers: { "content-type": String(req.headers["content-type"]) } }).formData();
          const raw = form.get("manifest"); const upload = form.get("file");
          if (typeof raw !== "string" || !upload || typeof upload === "string" || form.get("mode") !== "replace") return json(res,422,{ok:false,code:"bad_upload",error:"missing zip/manifest/mode",fix:"",written:false});
          const b = JSON.parse(raw) as { baseRevision:string; board:{path:string;sha256:string;source:string}|null; files:Array<{path:string;sha256:string}> };
          recorded.sync = { baseRevision:b.baseRevision, files:b.files, delete:[] };
          if (opts.put409 && (opts.put409.times ?? 1) > 0) {
            opts.put409.times = (opts.put409.times ?? 1) - 1;
            return json(res, opts.put409.status ?? 409, { ok: false, code: opts.put409.code, error: `answered ${opts.put409.code}`, fix: "", retryable: false, ...(opts.put409.omitWritten ? {} : { written: false }) });
          }
          const syncKey = String(req.headers["idempotency-key"] ?? "");
          const signature = JSON.stringify(b);
          const prior = syncReplies.get(syncKey);
          if (syncKey && prior) {
            if (prior.signature !== signature) return json(res,409,{ok:false,code:"idempotency_key_reused",error:"changed body",fix:"",written:false});
            if (opts.dropPutReply) { res.socket?.destroy(); return; }
            return json(res,200,prior.answer);
          }
          if (b.baseRevision !== (p.revision === 0 ? null : rev(p))) return json(res,409,{ok:false,code:"sync_conflict",error:"HeyPCB changed",fix:"",written:false,serverRevision:rev(p)});
          const incoming = readZip(Buffer.from(await upload.arrayBuffer()));
          const boardFile = b.board?.path;
          const boardOk = b.board == null
            ? ![...incoming.keys()].some((name) => name.endsWith(".kicad_pcb") && !name.includes("/"))
            : b.board.source === "disk" && typeof boardFile === "string" && incoming.has(boardFile) && b.board.sha256 === sha(incoming.get(boardFile)!);
          if (!boardOk || b.files.length !== incoming.size || b.files.some((f) => !incoming.has(f.path) || sha(incoming.get(f.path)!) !== f.sha256)) return json(res,422,{ok:false,code:"bad_manifest",error:"manifest differs from zip",fix:"",written:false});
          recorded.sync.delete = [...p.files.keys()].filter((f) => !incoming.has(f));
          p.files = incoming; p.revision++;
          const answer = {ok:true,revision:rev(p),unchanged:false,changed:b.files.map((f) => f.path),removed:recorded.sync.delete,
            ...(p.revision === 1 ? {adopted: {ok: opts.firstSyncAdopted ?? true}} : {})};
          if (syncKey) syncReplies.set(syncKey,{signature,answer});
          opts.afterPut?.();
          if (opts.dropPutReply) { res.socket?.destroy(); return; }
          return json(res,200,answer);
        }
      }
      json(res, 404, { ok: false, code: "not_found", error: "nothing here", fix: "", retryable: false });
    } catch (err) {
      // Fixed message only. The catch binding is the exception itself, and
      // writing it into the body (String(err) included its text) sends that
      // detail to the caller. The test run still sees it on stderr.
      console.error("[fake-heypcb]", err);
      if (!res.headersSent) json(res, 500, { ok: false, code: "fake_error", error: "The fake HeyPCB host failed.", fix: "", retryable: true });
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as AddressInfo).port;
  const url = `http://127.0.0.1:${port}`;
  return {
    url,
    mcpUrl: `${url}/mcp`,
    requests,
    rpc,
    cancelled,
    streams,
    imports,
    clones,
    cloneMeta,
    checkpoints,
    publishes,
    publishResults,
    opts,
    projects,
    ledger,
    editFile,
    revisionOf: (id) => rev(projects.get(id)!),
    close: () =>
      new Promise<void>((r) => {
        for (const c of inflight.values()) c.abort();
        server.closeAllConnections?.();
        server.close(() => r());
      }),
  };
}

/** The `file` part of an import upload and its `name` field, or null when it is not multipart with a file. */
async function importUpload(body: Buffer, headers: http.IncomingHttpHeaders): Promise<ImportUpload | null> {
  const type = String(headers["content-type"] ?? "");
  if (!type.startsWith("multipart/form-data")) return null;
  const form = await new Response(new Uint8Array(body), { headers: { "content-type": type } }).formData();
  const file = form.get("file");
  if (!file || typeof file === "string") return null;
  const name = form.get("name");
  const key = headers["idempotency-key"];
  return {
    fileName: (file as Blob & { name?: string }).name ?? "",
    type: file.type,
    data: Buffer.from(await file.arrayBuffer()),
    name: typeof name === "string" ? name : null,
    idempotencyKey: typeof key === "string" ? key : null,
  };
}
