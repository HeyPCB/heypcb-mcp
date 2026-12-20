/** Apply a reviewed silk label to a new copy of an unmodified checkout.
 * The source stays untouched. Publish the whole review directory at once. */
import { promises as fs } from "node:fs";
import path from "node:path";
import type { BoardToolContext } from "./board-tools.ts";
import { addTextLocal } from "./board-edit.ts";
import { sha256 } from "./board-scan.ts";
import { expandHome } from "./kicad-files.ts";
import { exportLocal, projectFiles } from "./kicad-local.ts";
import { okResult, refusal, RefusalError } from "./refusal.ts";
import { pathInside, refuseProtected, resolveTargetDir, writeInside } from "./safe-path.ts";
import { cataloguePath } from "./world-fetch.ts";

function reject(error: string): never {
  throw new RefusalError(refusal("bad_arguments", error, "Use an intact local Circuit World checkout, the preview's exact position and sourceSha256, and a new packageDir.", { written: false }));
}

async function readFile(root: string, name: string, limit: number) {
  const file = await pathInside(root, name);
  const stat = await fs.lstat(file).catch(() => null);
  if (!stat?.isFile() || stat.size > limit) reject("Missing, unsafe or oversized checkout file.");
  return fs.readFile(file);
}

export async function labelPackage(ctx: BoardToolContext, args: Record<string, unknown>, signal?: AbortSignal) {
  const { packageDir, sourceSha256, ...edit } = args;
  if (typeof packageDir !== "string" || !packageDir.trim() || typeof sourceSha256 !== "string" ||
      edit.dryRun !== false || edit.placement !== "exact" || typeof edit.x !== "number" || typeof edit.y !== "number" ||
      !["F.SilkS", "B.SilkS"].includes(String(edit.layer ?? "F.SilkS")) ||
      (edit.rotationDeg ?? 0) !== 0 || (edit.justify ?? "center") !== "center") {
    reject("A checked copy requires dryRun false and exact placement of a centered, horizontal silk label.");
  }
  const input = await projectFiles(edit.path, ctx.home);
  if (!input.board || !input.schematic) reject("The checkout must contain a KiCad project with a board and schematic.");
  const source = await fs.realpath(input.root);
  await refuseProtected(source, ctx);
  const board = path.basename(input.board);
  const raw = await readFile(source, ".heypcb/source.json", 4 * 1024 ** 2);
  let receipt;
  try { receipt = JSON.parse(raw.toString("utf8")); } catch { reject("Invalid checkout receipt."); }
  if (receipt?.local !== true || !Array.isArray(receipt.files) || receipt.files.length > 4096) reject("Expected a local checkout receipt.");
  const files = new Map<string, string>();
  let total = 0;
  for (const f of receipt.files) {
    if (typeof f?.path !== "string" || !cataloguePath(f.path) || files.has(f.path) || !Number.isSafeInteger(f.bytes) ||
        f.bytes < 0 || f.bytes > 256 * 1024 ** 2 || typeof f.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(f.sha256)) reject("Invalid checkout entry.");
    files.set(f.path, f.sha256);
    total += f.bytes;
  }
  if (total > 512 * 1024 ** 2 || files.get(board) !== sourceSha256 || !files.has(path.basename(input.schematic))) reject("The checkout does not match the supplied source digest or project.");
  const target = path.resolve(ctx.cwd ?? process.cwd(), expandHome(packageDir.trim(), ctx.home));
  const within = (root: string) => target === root || target.startsWith(root + path.sep);
  if (within(source) || within(path.resolve(input.root))) reject("Keep the output outside the original checkout.");
  const parent = await resolveTargetDir(path.dirname(target), ctx);
  const dest = path.join(parent, path.basename(target));
  await refuseProtected(dest, ctx);
  if (dest === source || dest.startsWith(source + path.sep)) reject("Keep the output outside the original checkout.");
  const ensureNew = async () => {
    const exists = await fs.lstat(dest).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") throw err;
      return null;
    });
    if (exists) reject("The package destination already exists.");
  };
  await ensureNew();
  const staging = await fs.mkdtemp(path.join(parent, ".heypcb-label-"));
  const work = path.join(staging, "kicad");
  let moved = false;
  try {
    await fs.mkdir(work);
    await fs.mkdir(path.join(staging, "fab"));
    const verify = async (copy: boolean, editedHash?: string) => {
      let available = total;
      for (const [name, digest] of files) {
        signal?.throwIfAborted();
        const bytes = await readFile(source, name, Math.min(available, 256 * 1024 ** 2));
        available -= bytes.length;
        if (sha256(bytes) !== digest) reject("A source file differs from the checkout receipt.");
        if (copy) {
          if (await writeInside(work, name, bytes) !== path.join(work, name)) reject("Conflicting project filenames.");
        } else {
          const hash = sha256(await readFile(work, name, bytes.length + 8192));
          if (hash !== (name === board ? editedHash : digest)) reject("An output file differs from the expected edit.");
        }
      }
      if (available !== 0) reject("Checkout size mismatch.");
    };
    await verify(true);
    const added = await addTextLocal(ctx, { ...edit, path: path.join(work, board) }, signal);
    const saved = added.structuredContent as { sha256: { before: string; after: string }; backup: string };
    if (saved.sha256.before !== sourceSha256) reject("The project changed after preview.");
    // The unedited original is the backup. Only unlink our private staging copy.
    await fs.unlink(saved.backup);
    const exported = await exportLocal(ctx, {
      path: path.join(work, board), baseline: input.board, kind: "fab", verify: true,
      dir: path.join(staging, "fab"), top: path.join(staging, "board-top.png"), labelReportDir: staging,
    }, signal);
    const result = exported.structuredContent as { files: { path: string; sha256: string }[]; labelEvidence: unknown; checks: unknown; kicad: string };
    await verify(false, saved.sha256.after);
    if (!raw.equals(await readFile(source, ".heypcb/source.json", raw.length))) reject("The checkout receipt changed.");
    const outputs = result.files.map(f => ({ ...f, path: path.join(dest, path.relative(staging, f.path)) }));
    for (const f of result.files) {
      if (sha256(await fs.readFile(f.path)) !== f.sha256) reject("An exported file changed.");
    }
    await ensureNew();
    signal?.throwIfAborted();
    await fs.rename(staging, dest);
    moved = true;
    return okResult({
      written: true, dir: dest, board: path.join(dest, "kicad", board), sourceFilesRechecked: files.size,
      unchangedProjectFiles: files.size - 1, sha256: saved.sha256, files: outputs, kicad: result.kicad,
      labelEvidence: result.labelEvidence, checks: result.checks,
      note: "Reviewed copy complete. Read REPORT.md and the checks before use. A change in an electrical finding is not a repair. The original PCB and all other checkout files were rehashed after export.",
    });
  } catch (err) {
    if (err instanceof RefusalError) {
      // Never advertise files from a staging directory that is about to be discarded.
      const { code, error, fix } = err.refusal;
      throw new RefusalError(refusal(code, error.replaceAll(staging, "(temporary copy)") + " The temporary package was discarded.", fix, { written: false }));
    }
    throw err;
  } finally {
    if (!moved) await fs.rm(staging, { force: true, recursive: true });
  }
}
