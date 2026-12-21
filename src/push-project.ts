/**
 * `push_project` (2026-12-20): `git push` and a GitHub release for a KiCad
 * project folder on this computer, in one call.
 *
 * The folder's binding (workspace.ts) is its remote: a bound folder sends the
 * files changed since its last sync against the revision it last saw, a
 * folder not bound yet becomes a new HeyPCB project, and a folder pushed
 * into a project it was never bound to replaces that project's files only
 * when the call says `replace: true` after the user agreed. Nothing is
 * overwritten silently:
 *
 * - HeyPCB's copy moved on since the folder last synced (an edit on the web,
 *   a turn): `push_rejected`, nothing sent, "fetch first" with
 *   open_kicad_project, as git refuses a push that is not a fast-forward.
 * - Before an upload that changes an existing project, a checkpoint
 *   (`save_checkpoint`, labelled with the message) keeps HeyPCB's copy as
 *   it was, so `restore_board` can undo the push.
 * - With `publish: true` the board then goes to Circuit World through the
 *   remote `publish_board`, the message as the new version's notes. The
 *   push stands when the publish is refused: the refusal rides the answer
 *   as `publish_refused`, its fix first in `next`.
 *
 * KiCad projects only. An Altium, Eagle or EasyEDA board is converted on
 * upload into a project of HeyPCB's own, which a later push from the same
 * file could not update: `push_needs_kicad_folder` names upload_project.
 */
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { Spend } from "./billing.ts";
import { locateUpload } from "./board-files.ts";
import { projectUrl } from "./config.ts";
import { tilde } from "./kicad-files.ts";
import type { LocalContext } from "./local-tools.ts";
import { okResult, refusal, RefusalError, refusalResult, type Refusal } from "./refusal.ts";
import { Remote } from "./remote.ts";
import { conflictRefusal, FileApi, filesOf, ignoreInGit, localChanges, mergePulls, owedPull, pull, push, reportingOwed, settlePending, withOwed, Workspace, WORKSPACE_DIR, type PullResult, type PushResult, type Workspaces } from "./workspace.ts";

/** The longest message: the Circuit World version notes' own bound (MAX_VERSION_NOTES on the server). */
export const MAX_PUSH_MESSAGE = 2000;
/** How recent a version with this push's very notes must be for a push that sent nothing to be read as a retry. */
const RETRY_WINDOW_MS = 30 * 60_000;
/** save_checkpoint's label bound. */
const LABEL_MAX = 120;
const LISTING = ["title", "summary", "tags", "license", "includeCode", "credit"] as const;
const FORMAT_NAMES: Record<string, string> = { altium: "an Altium board", eagle: "an Eagle board", easyeda: "an EasyEDA board", kicad_zip: "a ZIP of a KiCad project" };

export const PUSH_PROJECT_TOOL: Tool = {
  name: "push_project",
  title: "Push a KiCad project, and publish it",
  description:
    "Push a KiCad project folder on this computer to HeyPCB in one call, like git push, and with publish: true put it on Circuit World as a new version, like a release. " +
    "Use it when the user asks to push, upload, sync, update or publish their KiCad project or Circuit World board; never drive the HeyPCB website for this. " +
    "A bound folder (open_kicad_project, or an earlier push) sends the files changed since its last sync. A folder not bound yet becomes a NEW project, or fills the empty project `project` names; it replaces an existing project's files only with `replace: true`, after the user agreed. " +
    "When HeyPCB's copy and files here both changed since the last sync, it sends nothing and answers push_rejected: ask the user, then open_kicad_project with on_conflict. " +
    "It saves a checkpoint labelled with `message` before it changes an existing project, so restore_board can undo the push. " +
    "With publish: true it then calls publish_board with `message` as the version's notes; a first publish needs a title and licence the owner chose (get_publication lists them). Publish only when the owner asked; in a run with no one to ask, do not publish, and say so in your last message. " +
    "KiCad only: an Altium, Eagle or EasyEDA board goes up with upload_project. Free. " +
    "Returns the project, its revision, the files sent, the checkpoint and, when published, the Circuit World link and version or a running handle.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "The KiCad project's folder, or its .kicad_pro / .kicad_pcb / .kicad_sch file. Absolute, or starting with ~/." },
      project: {
        type: "string",
        description: "The HeyPCB project to push to. Leave it out for a bound folder (its binding names it) and to push a folder not bound yet as a new project. Name an existing project only with replace: true.",
      },
      message: {
        type: "string",
        maxLength: MAX_PUSH_MESSAGE,
        description: "What changed, in the user's words, like a commit message. It labels the checkpoint saved before the upload, and with publish: true it is the Circuit World version's notes.",
      },
      replace: {
        type: "boolean",
        description: "Only with `project`, for a folder not bound yet, after the user agreed that this folder's files replace that project's: HeyPCB then holds exactly this folder's KiCad files. Its board is saved as a checkpoint first. Default false.",
      },
      name: { type: "string", description: "The new HeyPCB project's name, on a first push. Default: the KiCad project's file name." },
      publish: {
        type: "boolean",
        description: "Also publish the pushed board to Circuit World (publish_board), with `message` as the new version's notes. Only when the owner asked to publish or update their Circuit World board. Default false.",
      },
      title: { type: "string", description: "publish: true only. The listing's title; required on a first publish, kept on an update when left out." },
      summary: { type: "string", description: "publish: true only. What the board is and does; kept on an update when left out." },
      tags: { type: "array", items: { type: "string" }, description: "publish: true only. Up to 8 lowercase tags; kept on an update when left out." },
      license: { type: "string", description: "publish: true only. A licence id from get_publication's offer, as the owner chose it; required on a first publish." },
      includeCode: { type: "boolean", description: "publish: true only. Publish the board's code folders too (true) or keep them home (false)." },
      credit: { type: "array", items: { type: "string" }, description: "publish: true only. Contributor ids to credit, from get_publication's offer.contributors." },
    },
    required: ["path"],
    additionalProperties: false,
  },
  annotations: { title: "Push a KiCad project, and publish it", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
};

/** What local-tools.ts lends: the server's one workspace registry, and how a folder is first bound. */
export type PushDeps = {
  workspaces: Workspaces;
  bindNew: (root: string, stem: string, name: unknown, signal?: AbortSignal) => Promise<{ ws: Workspace; uploaded: string[]; pulled: PullResult; gitignored: boolean }>;
};

type Args = {
  project: string | null;
  message: string | null;
  replace: boolean;
  publish: boolean;
  listing: Record<string, unknown>;
};

const ID = /^[A-Za-z0-9._-]{1,128}$/;

function argsOf(raw: Record<string, unknown>): Args | Refusal {
  const project = raw.project === undefined ? null : typeof raw.project === "string" && ID.test(raw.project.trim()) ? raw.project.trim() : undefined;
  if (project === undefined) return refusal("bad_project", "`project` is not a HeyPCB project id.", "Pass the id list_projects or an earlier push returned, or leave `project` out.", { written: false });
  let message: string | null = null;
  if (raw.message !== undefined) {
    if (typeof raw.message !== "string") return refusal("bad_message", "`message` must be text.", "Write what changed in a sentence or two.", { written: false });
    message = raw.message.trim() || null;
    if (message && message.length > MAX_PUSH_MESSAGE) {
      return refusal("message_too_long", `\`message\` has ${message.length} characters; a push message, which becomes the Circuit World version's notes, holds at most ${MAX_PUSH_MESSAGE}.`, `Shorten it to ${MAX_PUSH_MESSAGE} characters or fewer and call push_project again.`, { written: false });
    }
  }
  for (const flag of ["replace", "publish"] as const) {
    if (raw[flag] !== undefined && typeof raw[flag] !== "boolean") return refusal("bad_flag", `\`${flag}\` must be true or false.`, `Pass ${flag}: true or leave it out.`, { written: false });
  }
  const listing: Record<string, unknown> = {};
  for (const k of LISTING) if (raw[k] !== undefined) listing[k] = raw[k];
  if (Object.keys(listing).length && raw.publish !== true) {
    return refusal("listing_without_publish", `${Object.keys(listing).join(", ")} ${Object.keys(listing).length === 1 ? "is" : "are"} the Circuit World listing's, and this push does not publish.`, "Add publish: true when the owner asked to publish, or leave the listing fields out.", { written: false });
  }
  return { project, message, replace: raw.replace === true, publish: raw.publish === true, listing };
}

/** A tool result's JSON: its structuredContent, or its first text read as JSON. */
function bodyOf(res: CallToolResult): Record<string, unknown> {
  if (res.structuredContent && typeof res.structuredContent === "object") return res.structuredContent as Record<string, unknown>;
  const text = res.content?.find((c) => c.type === "text") as { text?: string } | undefined;
  try {
    const j = JSON.parse(text?.text ?? "{}");
    return j && typeof j === "object" && !Array.isArray(j) ? j : {};
  } catch {
    return {};
  }
}

type Called = { ok: true; body: Record<string, unknown> } | { ok: false; refusal: Refusal };

/** One remote tool call under this session's spend, with a key of its own (the caller's key is the push's, not each step's). */
async function call(ctx: LocalContext, remote: Remote, tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<Called> {
  const spend = ctx.spend ?? new Spend(null);
  const meta = ctx.meta ? { ...ctx.meta, heypcb: { ...((ctx.meta.heypcb as Record<string, unknown> | undefined) ?? {}), idempotencyKey: undefined } } : undefined;
  const prepared = spend.prepare(tool, meta);
  if ("refusal" in prepared) return { ok: false, refusal: { ...prepared.refusal, written: false } };
  let res: CallToolResult;
  try {
    // The remote tool's own progress goes on to the client, so a client that resets its timeout on progress waits.
    const onProgress = ctx.progress ? (pr: { message?: string }) => ctx.progress?.({ progress: 0, message: pr.message ?? `${tool} is running` }) : undefined;
    res = await remote.callTool(tool, args, { signal, meta: prepared.meta, ...(onProgress ? { onProgress } : {}) });
  } catch (err) {
    if (signal?.aborted) throw err;
    return { ok: false, refusal: remote.translate(err) };
  }
  await spend.record(res, tool, prepared.meta);
  const body = bodyOf(res);
  if (res.isError) {
    const r = body as Partial<Refusal>;
    return { ok: false, refusal: { ...body, ok: false, code: typeof r.code === "string" ? r.code : "refused", error: typeof r.error === "string" ? r.error : `${tool} was refused.`, fix: typeof r.fix === "string" ? r.fix : "", retryable: r.retryable === true } };
  }
  return { ok: true, body };
}

/** The tracked files HeyPCB's listing holds differently from what this folder last synced, and those it no longer holds. */
function changedOn(ws: Workspace, latest: { files: Array<{ path: string; sha256: string }> }): string[] {
  const now = new Map(latest.files.map((f) => [f.path, f.sha256]));
  const out = latest.files.filter((f) => ws.state.files[f.path]?.remote !== f.sha256).map((f) => f.path);
  for (const rel of Object.keys(ws.state.files)) if (!now.has(rel)) out.push(rel);
  return out.sort();
}

/**
 * Whether this push is a retry of one that already published. The caller asks only when the call sent nothing and
 * carries a message, and this folder's last publish asked with those notes at its current revision (any edit, here or
 * on HeyPCB through any pull, moves the revision; a pull the folder owed from its own push does not); here the board's newest version must have that very message as its notes, from the
 * last RETRY_WINDOW_MS. publish_board makes a version on every call and the remote keeps no record of a client's
 * key, so a call retried after its reply was lost would otherwise publish the same board twice. When so, the answer
 * names that version and nothing is published. A read that fails publishes as asked.
 */
async function alreadyPublished(ctx: LocalContext, remote: Remote, id: string, message: string | null, answer: Record<string, unknown>, next: string[], signal?: AbortSignal): Promise<boolean> {
  const c = await call(ctx, remote, "get_publication", { project: id }, signal);
  if (!c.ok || c.body.published !== true) return false;
  const pub = (c.body.publication ?? {}) as Record<string, unknown>;
  const latest = (pub.latestVersion ?? null) as { number?: unknown; rev?: unknown; publishedAt?: unknown; notes?: unknown } | null;
  if (!latest || (latest.notes ?? null) !== message || typeof latest.publishedAt !== "string") return false;
  const age = Date.now() - Date.parse(latest.publishedAt);
  if (!(age >= 0 && age <= RETRY_WINDOW_MS)) return false;
  answer.published = null;
  answer.already_published = { worldId: pub.worldId ?? null, webUrl: pub.webUrl ?? null, version: { number: latest.number ?? null, rev: latest.rev ?? null, notes: latest.notes ?? null, publishedAt: latest.publishedAt } };
  next.unshift(`Already on Circuit World: Version ${String(latest.number ?? "?")} ${message === null ? "has no notes, like this call," : "has these very notes,"} published ${Math.round(age / 60_000)} min ago, and the board has not changed since this folder asked for it, so it was read as a retry and nothing was published again. If the owner wants another version anyway, call publish_board with {"project": "${id}"}.`);
  return true;
}

/**
 * The pull after a push that landed: any failure there (a refusal, a file KiCad holds open) is the follow-up's,
 * nested, never the push's, which stands. The push already moved the folder's revision, so a full pull is owed:
 * the workspace records it (a cancelled call too, which then stops), and the next pull of any tool makes it.
 */
export async function pullAfter(ws: Workspace, run: () => Promise<PullResult>, signal?: AbortSignal): Promise<{ pulled: PullResult | null; syncError?: Refusal }> {
  try {
    return { pulled: await run() }; // a pull that fails records itself as owed (pull())
  } catch (err) {
    if (signal?.aborted) throw err;
    const syncError = err instanceof RefusalError ? err.refusal : refusal("pull_failed", `Bringing HeyPCB's copy back here failed: ${(err as Error)?.message ?? String(err)}`, "Close the file in KiCad if it holds it, then call open_kicad_project with this path.", { written: false });
    return { pulled: null, syncError };
  }
}

function checkpointLabel(message: string | null): string {
  const first = (message ?? "").split("\n")[0].replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  const label = first ? `Before push: ${first}` : "Before a push from this computer";
  return label.length > LABEL_MAX ? `${label.slice(0, LABEL_MAX - 1)}…` : label;
}

function foreignRefusal(format: string, file: string): Refusal {
  const what = FORMAT_NAMES[format] ?? "not a KiCad project folder";
  return refusal(
    "push_needs_kicad_folder",
    `push_project keeps a KiCad project's folder in step with HeyPCB, and ${tilde(file)} is ${what}.`,
    format === "kicad_zip"
      ? "Unzip it and call push_project with the folder, or call upload_project with the ZIP for a one-off copy on HeyPCB."
      : "Call upload_project with this path: HeyPCB converts it into a new KiCad project (each upload makes another). Then publish_board with that project's id, when the owner asks to publish.",
    { written: false, format }
  );
}

export async function pushProject(ctx: LocalContext, raw: Record<string, unknown>, deps: PushDeps, signal?: AbortSignal): Promise<CallToolResult> {
  const a = argsOf(raw);
  if ("code" in a) return refusalResult(a);
  const target = await locateUpload(String(raw.path ?? ""), ctx.home);
  if (target.format !== "kicad") return refusalResult(foreignRefusal(target.format, target.file));
  await ctx.auth.bearer();
  const { root, stem } = target;
  const api = new FileApi(ctx);
  const say = (message: string) => ctx.progress?.({ progress: 0, message });

  const found = await Workspace.load(root);
  if (found && found.state.apiBase !== ctx.config.apiBase) {
    return refusalResult(refusal("bound_elsewhere", `This folder is bound to a project on ${found.state.apiBase}, not ${ctx.config.apiBase}.`, "Call open_kicad_project again with `rebind: true` to bind it to a new project here (it uploads the files again).", { root, written: false }));
  }
  if (found && found.state.stem !== stem) {
    return refusalResult(refusal("bound_to_other_project", `This folder is bound to the KiCad project ${found.state.stem}, not ${stem}.`, `Pass ${found.state.stem}.kicad_pro as \`path\`, or open_kicad_project with \`rebind: true\` to bind ${stem} instead.`, { root, bound: found.state.stem, written: false }));
  }
  if (found && a.project && a.project !== found.state.projectId) {
    return refusalResult(
      refusal(
        "push_other_project",
        `This folder syncs with HeyPCB project ${found.state.projectId}, not ${a.project}.`,
        `Leave \`project\` out to push to ${found.state.projectId}. To push this folder to ${a.project} instead, ask the user, call unbind_kicad_project, then push_project with project ${a.project} and replace: true.`,
        { root, bound: found.state.projectId, written: false }
      )
    );
  }
  if (a.replace && (found || !a.project)) {
    return refusalResult(
      refusal(
        "bad_replace",
        found ? `replace is for a folder not bound yet, and this one syncs with project ${found.state.projectId}.` : "replace needs `project`, the HeyPCB project whose files this folder replaces.",
        found ? "Call push_project without replace: a bound folder's push sends what changed here." : "Name the project with `project`, or leave replace out to push this folder as a new project.",
        { written: false }
      )
    );
  }

  const ownRemote = ctx.remote ? null : new Remote(ctx.config, ctx.auth);
  const remote = ctx.remote ?? ownRemote!;
  try {
    let ws: Workspace;
    let binding: "new" | "existing" | "replaced" | "filled";
    let pushed: PushResult = { pushed: [], deleted: [] };
    let pulled: PullResult | null = null;
    let checkpoint: Record<string, unknown> | null = null;
    let gitignored = false;
    let syncError: Refusal | null = null;
    const saveCheckpoint = async (project: string): Promise<Refusal | null> => {
      say("Saving a checkpoint of HeyPCB's copy");
      const c = await call(ctx, remote, "save_checkpoint", { project, label: checkpointLabel(a.message) }, signal);
      if (!c.ok) return { ...c.refusal, written: false, fix: `${c.refusal.fix} Nothing was pushed: push_project saves the checkpoint before it uploads.`.trim() };
      const cp = (c.body.checkpoint ?? {}) as Record<string, unknown>;
      checkpoint = { id: cp.id ?? null, label: cp.label ?? checkpointLabel(a.message) };
      return null;
    };

    if (!found && !a.project) {
      say(`Uploading ${stem} as a new HeyPCB project`);
      const b = await deps.bindNew(root, stem, raw.name, signal);
      ws = b.ws;
      binding = "new";
      pushed = { pushed: b.uploaded, deleted: [] };
      pulled = b.pulled;
      gitignored = b.gitignored;
    } else if (!found && a.project) {
      const id = a.project;
      say(`Reading HeyPCB project ${id}`);
      // null: an empty project (create_project's), which this folder fills with nothing to replace.
      const listing = await api.inspect(id, signal);
      if (listing && !a.replace) {
        return refusalResult(
          refusal(
            "push_not_bound",
            `This folder is not bound to HeyPCB project ${id}, so push_project cannot tell which side changed: pushing would replace ${id}'s files with these.`,
            `Ask the user. To replace ${id}'s files with this folder's, call push_project again with replace: true (its board is saved as a checkpoint first, so restore_board can bring it back, and KiCad files only HeyPCB has are deleted). To push this folder as a new HeyPCB project, leave \`project\` out.`,
            { written: false, project: id, root }
          )
        );
      }
      // One board per project: a project whose board has another name would end up holding two.
      const theirs = (listing?.files ?? []).map((f) => f.path).find((rel) => !rel.includes("/") && rel.endsWith(".kicad_pcb") && rel !== `${stem}.kicad_pcb`);
      if (theirs) {
        return refusalResult(
          refusal(
            "push_other_board",
            `Project ${id}'s board is ${theirs}, and this folder's is ${stem}.kicad_pcb, so this folder cannot replace it file for file.`,
            `Push this folder as a new HeyPCB project (leave \`project\` out), or rename the KiCad project here to ${theirs.replace(/\.kicad_pcb$/, "")} first, with the user's agreement.`,
            { written: false, project: id, board: theirs }
          )
        );
      }
      if (listing) {
        const stop = await saveCheckpoint(id);
        if (stop) return refusalResult(stop);
      }
      const fresh = new Workspace(root, { version: 1, projectId: id, apiBase: ctx.config.apiBase, stem, revision: listing?.revision ?? null, files: {}, conflicts: [], boundAt: new Date().toISOString() });
      await fresh.save({ create: true });
      gitignored = await ignoreInGit(root);
      ws = await deps.workspaces.adopt(fresh);
      binding = listing ? "replaced" : "filled";
      const bound = ws;
      say(listing ? `Replacing project ${id}'s files with this folder's` : `Filling the empty project ${id} with this folder's files`);
      ({ pushed, pulled, syncError = null } = await bound.lock.run(async (): Promise<{ pushed: PushResult; pulled: PullResult | null; syncError?: Refusal }> => {
        let p: PushResult;
        try {
          // The folder's whole collection against the revision just read: HeyPCB then holds exactly these files, and
          // a change there since is a sync_conflict with nothing replaced. Never a merge: no file only HeyPCB has is
          // brought into the folder.
          const sending = new Set((await localChanges(bound)).col.files.map((f) => f.path));
          p = await push(bound, api, { signal });
          p = { ...p, deleted: (listing?.files ?? []).map((f) => f.path).filter((rel) => !sending.has(rel)).sort() };
        } catch (err) {
          const r = err instanceof RefusalError ? err.refusal : null;
          // Written or not, nobody can say yet (a lost reply, a dropped connection): the folder stays bound with this
          // push pending, so the next push replays it under the same key and it lands once.
          if (bound.state.pendingSync) {
            if (r) {
              throw new RefusalError({
                ...r,
                fix: `${r.fix} This folder stays bound to ${id} with the push pending: call push_project again without \`replace\`, which sends this same write again, so it lands once.`.trim(),
              });
            }
            throw err;
          }
          // Nothing replaced: the folder goes back to unbound, as it came, and the fix names moves for an unbound folder.
          await deps.workspaces.unbind(bound).catch(() => {});
          if (r?.code === "sync_converts_engine_project") {
            // The engine's own fix names a button in the HeyPCB editor; the moves this server holds come first.
            throw new RefusalError({
              ...r,
              written: false,
              fix: `Ask the user. Over MCP, a folder does not yet replace a board HeyPCB designed from its own design: push this folder as a new HeyPCB project (call push_project again without \`project\`), or open project ${id} in the HeyPCB editor, choose Update from KiCad files, and confirm "Use my KiCad files as the source" there.`,
            });
          }
          if (r?.code === "workspace_conflict") {
            throw new RefusalError({
              ...r,
              code: "push_rejected",
              written: false,
              error: `Rejected: HeyPCB's copy of project ${id} changed after push_project read it, so nothing was replaced. This folder is not bound.`,
              fix: `Ask the user whether this folder should still replace ${id}'s files as they are now; with their yes, call push_project again with project ${id} and replace: true (it reads the project again and saves a new checkpoint).`,
            });
          }
          throw err;
        }
        return { pushed: p, ...(await pullAfter(bound, () => pull(bound, api, { full: true, signal }), signal)) };
      }));
    } else {
      ws = await deps.workspaces.adopt(found!);
      binding = "existing";
      const bound = ws;
      const out = await bound.lock.run(async (): Promise<Refusal | { pushed: PushResult; pulled: PullResult | null; syncError?: Refusal }> => {
        const id = bound.state.projectId;
        // A file changed on both sides waits for the user's choice: nothing is read, saved or sent first.
        if (bound.state.conflicts.length) {
          return {
            ...conflictRefusal(bound, `${bound.state.conflicts.join(", ")} changed on HeyPCB and here since the last sync, and which copy to keep is still the user's choice, so nothing was pushed.`),
            written: false,
          };
        }
        // An earlier send whose reply was lost is read back first; then the pull an earlier push still owes, whose
        // files are HeyPCB's, not edits made here.
        const landedThen = await settlePending(bound, api, signal);
        let owed: PullResult | null = null;
        if (bound.state.pullOwed) {
          say("Bringing HeyPCB's copy of the last push here");
          owed = await owedPull(bound, api, signal);
          if (bound.state.conflicts.length) {
            return withOwed({ ...conflictRefusal(bound, `${bound.state.conflicts.join(", ")} changed on HeyPCB and here since the last sync, so nothing was pushed.`), written: false }, owed);
          }
        }
        return reportingOwed(owed, async (): Promise<Refusal | { pushed: PushResult; pulled: PullResult | null; syncError?: Refusal }> => {
          say(`Reading HeyPCB project ${id}`);
          const latest = await api.list(id, signal);
          const changes = await localChanges(bound);
          const changedHere = [...changes.put.map((f) => f.path), ...changes.del];
          // A push cut off after it was sent (pendingSync) moved the revision itself: push() replays it under its own
          // key, and the server's base-revision check still refuses anything else that changed there.
          if (latest.revision !== bound.state.revision && !bound.state.pendingSync) {
            // Nothing here to send: HeyPCB's changes come here, as any call on a bound project brings them, and the
            // push is up to date (a publish goes on).
            if (!changedHere.length) {
              say("Bringing HeyPCB's changes here");
              return { pushed: { pushed: [], deleted: [] }, pulled: mergePulls(owed, await pull(bound, api, { signal })) };
            }
            const theirs = changedOn(bound, latest);
            return withOwed(refusal(
              "push_rejected",
              `Rejected: HeyPCB's copy of project ${id} changed (revision ${latest.revision}${theirs.length ? `: ${theirs.slice(0, 8).join(", ")}` : ""}) since this folder last synced (${bound.state.revision ?? "never"}), and ${changedHere.slice(0, 8).join(", ")} changed here, so nothing was sent. Pushing now would overwrite HeyPCB's changes.`,
              "Ask the user which copy wins, then call open_kicad_project with this path and on_conflict: \"keep_local\" sends the files changed here and keeps HeyPCB's changes to the others (a file changed on both sides takes this folder's copy); \"take_heypcb\" brings HeyPCB's copy here instead (these files are backed up in .heypcb/backup/ first). Then call push_project again.",
              { written: false, project: id, revision: latest.revision, synced: bound.state.revision, changed_here: changedHere, changed_on_heypcb: theirs, root }
            ), owed);
          }
          if (!changedHere.length) return { pushed: { pushed: landedThen, deleted: [] }, pulled: owed };
          const stop = await saveCheckpoint(id);
          if (stop) return withOwed(stop, owed);
          say(`Uploading ${changes.put.length + changes.del.length} changed file${changes.put.length + changes.del.length === 1 ? "" : "s"}`);
          const p = await push(bound, api, { signal });
          const after = await pullAfter(bound, () => pull(bound, api, { signal }), signal);
          return { pushed: { ...p, pushed: [...new Set([...landedThen, ...p.pushed])] }, ...after, pulled: mergePulls(owed, after.pulled) };
        });
      });
      if ("code" in out) return refusalResult(out);
      ({ pushed, pulled } = out);
      syncError = out.syncError ?? null;
    }

    const id = ws.state.projectId;
    const upToDate = binding === "existing" && !pushed.pushed.length && !pushed.deleted.length;
    // A pull that failed partway already wrote some of HeyPCB's files here: they are named, so KiCad reloads them.
    const failedPull = filesOf(syncError);
    const answer: Record<string, unknown> = {
      project: { id, revision: ws.state.revision },
      webUrl: projectUrl(ctx.config, id),
      root,
      binding,
      upToDate,
      pushed: pushed.pushed,
      deleted_on_heypcb: pushed.deleted,
      local_files_changed: [...new Set([...(pulled?.changed ?? []), ...failedPull.changed])],
      deleted_here: [...new Set([...(pulled?.deleted ?? []), ...failedPull.deleted])],
      ...(pulled?.openInKicad.length ? { open_in_kicad: pulled.openInKicad } : {}),
      ...(pulled?.kept.length ? { kept: pulled.kept } : {}),
      ...(pulled?.backup ? { backup: pulled.backup } : {}),
      ...(pulled?.conflicts.length ? { conflicts: pulled.conflicts } : {}),
      ...(typeof pushed.adopted === "boolean" ? { adopted: pushed.adopted } : ws.state.adopted !== undefined ? { adopted: ws.state.adopted } : {}),
      ...(syncError ? { sync_error: syncError } : {}),
      checkpoint,
      message: a.message,
      ...(gitignored ? { gitignore: `added ${WORKSPACE_DIR}/ to .gitignore` } : {}),
    };
    const next: string[] = [];
    if (syncError) next.push(`The push landed, but bringing HeyPCB's copy back here failed: ${syncError.error} Call open_kicad_project with this path: it brings the whole of HeyPCB's copy here, which this folder still owes.${failedPull.changed.length ? ` HeyPCB's copy of ${failedPull.changed.join(", ")} came here before it failed: tell the user to reload ${failedPull.changed.length === 1 ? "it" : "them"} in KiCad (File → Revert) before saving.` : ""}`);
    const unread = pushed.adopted === false || ws.state.adopted === false;
    const unknown = !unread && ws.state.adopted === null;
    if (unknown) next.push(`The sync's reply was lost and read back, so whether HeyPCB read these files into its design is not known. Inspect project ${id} (get_design_summary) before publishing it.`);
    if (unread) next.push(`HeyPCB saved these files but could not read them into its design. Inspect project ${id} (get_design_summary) before editing or publishing it.`);
    if (pulled?.deleted.length) next.push(`HeyPCB no longer has ${pulled.deleted.join(", ")}, so ${pulled.deleted.length === 1 ? "it was" : "they were"} removed here${pulled.backup ? `, backed up in ${pulled.backup}` : ""}.`);
    if (upToDate && pulled?.changed.length) next.push(`Nothing here to push. HeyPCB's changes came here: ${pulled.changed.join(", ")}; reload them in KiCad.`);
    else if (upToDate) next.push(`Everything is up to date: project ${id} already has this folder's files.`);
    else if (checkpoint) next.push(`restore_board with {"project": "${id}", "checkpoint": "${String((checkpoint as Record<string, unknown>).id ?? "<id>")}"} undoes this push.`);

    if (a.publish && unknown) {
      answer.published = null;
      answer.publish_refused = refusal("push_adoption_unknown", "Not published: the sync's reply was lost, so whether HeyPCB read the pushed files into its design is not known.", `Inspect project ${id} first; when the board is right and the owner still wants it out, call publish_board with {"project": "${id}"}.`, { written: false });
      next.unshift("The push landed; it was not published, because whether HeyPCB read the files into its design is not known.");
    } else if (a.publish && unread) {
      // A board HeyPCB could not read into its design is never published on a guess: the owner looks first.
      answer.published = null;
      answer.publish_refused = refusal("push_not_adopted", "Not published: HeyPCB could not read the pushed files into its design.", `Inspect project ${id} first; when the board is right and the owner still wants it out, call publish_board with {"project": "${id}"}.`, { written: false });
      next.unshift(`The push landed; it was not published, because HeyPCB could not read the files into its design.`);
    } else if (
      a.publish && upToDate && ws.state.publishing && ws.state.publishing.notes === (a.message ?? null) && ws.state.publishing.revision === ws.state.revision
      && (await alreadyPublished(ctx, remote, id, a.message ?? null, answer, next, signal))
    ) {
      // A push that sent nothing, whose very notes Circuit World published minutes ago: a retried call, read back.
    } else if (a.publish) {
      say("Publishing to Circuit World");
      // Recorded before asking: a retry whose reply was lost knows it asked at this very revision. Only an aid to
      // that read-back: a record that cannot be written (the folder unbound meanwhile, a disk error) never stops a
      // publish the owner asked for, nor hides the push that landed.
      await ws.lock
        .run(async () => {
          if (ws.state.revision) ws.state.publishing = { revision: ws.state.revision, notes: a.message ?? null };
          else delete ws.state.publishing;
          await ws.save();
        })
        .catch(() => {});
      const pub = await publish(ctx, remote, { project: id, ...(a.message ? { notes: a.message } : {}), ...a.listing }, signal);
      if (pub.ok) {
        answer.published = pub.body;
        const lines = Array.isArray(pub.body.next) ? (pub.body.next as unknown[]).filter((l): l is string => typeof l === "string") : [];
        next.unshift(...lines);
      } else {
        answer.published = null;
        answer.publish_refused = pub.refusal;
        next.unshift(`The push landed; the publish did not: ${pub.refusal.error} ${pub.refusal.fix}`.trim());
      }
    } else {
      next.push(`To put this on Circuit World as a new version, call push_project again with publish: true, or publish_board with {"project": "${id}"}, when the owner asks.`);
    }
    answer.next = next;
    return okResult(answer);
  } finally {
    await ownRemote?.close();
  }
}

/**
 * publish_board, once. It waits on HeyPCB for up to about 45 s and then answers `running` with a handle, so a client
 * that gives up on a call after a minute is never left without the push's answer: the handle goes back in
 * `published`, and get_publish_result collects it (never publishing again).
 */
function publish(ctx: LocalContext, remote: Remote, args: Record<string, unknown>, signal?: AbortSignal): Promise<Called> {
  return call(ctx, remote, "publish_board", args, signal);
}

