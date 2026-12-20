/** Append one checked PCB_TEXT without serializing any existing object. */
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { run } from "./kicad-cli.ts";
import { okResult, refusal, RefusalError } from "./refusal.ts";
import { prepareLocalEdit, saveLocalEdit, type Context } from "./repair-local.ts";

// This fixed read-only probe runs with isolated Python on a private copy.
// Words are data in argv, never Python source. Use KiCad's glyph bounds,
// board polygons and actual item positions even if silk DRC rules are off.
const probe = String.raw`
import json, sys
import pcbnew as k

def locate(board, words, height, expected):
    outline = k.SHAPE_POLY_SET()
    if not board.GetBoardPolygonOutlines(outline, False):
        return {"error": "KiCad could not establish a closed outline."}
    if not board.GetEnabledLayers().Contains(k.F_SilkS):
        return {"error": "The front silkscreen layer is disabled."}
    label = k.PCB_TEXT(board)
    label.SetLayer(k.F_SilkS)
    label.SetText(words)
    size = k.FromMM(height)
    stroke = k.FromMM(round(height * 0.15, 4))
    label.SetTextSize(k.VECTOR2I(size, size))
    label.SetTextThickness(stroke)
    label.SetPosition(k.VECTOR2I(0, 0))
    box = label.GetBoundingBox()
    dx = max(abs(box.GetLeft()), abs(box.GetRight())) + stroke
    dy = max(abs(box.GetTop()), abs(box.GetBottom())) + stroke
    blocks = []
    def block(item):
        b = item.GetBoundingBox()
        blocks.append((b.GetLeft(), b.GetTop(), b.GetRight(), b.GetBottom()))
    # Scan the actual outline segments, including cutouts. A single rectangle
    # drawing's bounding box would otherwise rule out the whole interior.
    for i in range(outline.OutlineCount()):
        for ring in [outline.COutline(i)] + [outline.CHole(i,j) for j in range(outline.HoleCount(i))]:
            for j in range(ring.PointCount()):
                a, b = ring.CPoint(j), ring.CPoint((j+1) % ring.PointCount())
                blocks.append((min(a.x,b.x), min(a.y,b.y), max(a.x,b.x), max(a.y,b.y)))
    layers = (k.F_SilkS, k.F_Mask, k.F_CrtYd)
    seen = 0
    for item in board.GetDrawings():
        if isinstance(item, k.PCB_TEXT) and item.GetLayer() == k.F_SilkS and item.GetText() == words:
            if not expected or str(item.m_Uuid.AsString()) != expected:
                return {"error": "An identical front label already exists. No duplicate was added."}
            seen += 1
            if item.GetTextHeight() != size or item.GetTextThickness() != stroke or item.IsMirrored():
                return {"error": "The staged text did not match the requested style."}
            pos = item.GetPosition()
            continue
        if item.GetLayer() in layers:
            block(item)
    if expected and seen != 1:
        return {"error": "KiCad could not verify the staged label."}
    for foot in board.GetFootprints():
        if foot.GetLayer() == k.F_Cu:
            body = foot.GetBoundingBox(False)
            blocks.append((body.GetLeft(), body.GetTop(), body.GetRight(), body.GetBottom()))
        for pad in foot.Pads():
            block(pad)
        for item in list(foot.GraphicalItems()) + list(foot.GetFields()):
            if item.GetLayer() in layers and (not hasattr(item, "IsVisible") or item.IsVisible()):
                block(item)
    for track in board.GetTracks():
        if isinstance(track, k.PCB_VIA):
            block(track)
    for zone in board.Zones():
        if any(zone.GetLayerSet().Contains(layer) for layer in layers):
            block(zone)
    bounds = board.GetBoardEdgesBoundingBox()
    for margin in (1.0, 0.5, 0.25):
        mx, my = dx + k.FromMM(margin), dy + k.FromMM(margin)
        x0, x1 = bounds.GetLeft() + mx, bounds.GetRight() - mx
        y0, y1 = bounds.GetTop() + my, bounds.GetBottom() - my
        step = max(500000, (y1 - y0)//1000)
        for y in range(y0, y1 + 1, step):
            left = x0
            gaps = []
            for a, b in sorted((l-mx, r+mx) for l,t,r,d in blocks if t-my <= y <= d+my):
                if a > left:
                    gaps.append((left, min(a, x1)))
                left = max(left, b)
                if left > x1:
                    break
            if left < x1:
                gaps.append((left, x1))
            for l, r in sorted(gaps, key=lambda g: g[0]-g[1]):
                x = (l+r)//2
                if l < r and outline.Contains(k.VECTOR2I(x,y)):
                    if expected and (pos.x != x or pos.y != y):
                        return {"error": "The staged position changed."}
                    return {"x": x/1e6, "y": y/1e6, "stroke": stroke/1e6, "margin": margin, "blocks": len(blocks)}
    return {"error": "No free position found."}

if not k.GetBuildVersion().startswith("10."):
    raise RuntimeError("KiCad 10 pcbnew required")
board = k.LoadBoard(sys.argv[1])
print(json.dumps(locate(board, sys.argv[2], float(sys.argv[3]), sys.argv[4])))
`;

type Placement = { x: number; y: number; stroke: number; margin: number; blocks: number };
type Preview = { uuid: string; at: Placement };
const previews = new Map<string, Preview>();
const retry = "Preview label_local again with path, text and optional sizeMm.";
function stop(code: string, error: string, fix = retry): never {
  throw new RefusalError(refusal(code, error, fix, { written: false }));
}

async function check(project: Awaited<ReturnType<typeof prepareLocalEdit>>, board: string, words: string,
  height: number, expected: string, signal?: AbortSignal): Promise<Placement> {
  const { loc, cli, files } = project;
  const python = process.platform === "darwin"
    ? path.resolve(path.dirname(await fs.realpath(cli.bin)), "../Frameworks/Python.framework/Versions/Current/bin/python3")
    : process.platform === "win32" ? path.join(path.dirname(cli.bin), "python.exe") : "/usr/bin/python3";
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "heypcb-label-"));
  try {
    const stem = path.join(dir, loc.stem);
    await fs.writeFile(stem + ".kicad_pcb", board);
    await fs.writeFile(stem + ".kicad_pro", files.project);
    if (files.rules) await fs.writeFile(stem + ".kicad_dru", files.rules);
    const r = await run(python, ["-I", "-c", probe, stem + ".kicad_pcb", words, String(height), expected],
      { signal, cwd: dir, timeoutMs: 90_000 });
    if (r.code !== 0) stop("label_probe_failed", "KiCad could not inspect this board.",
      "Use KiCad 10 with its matching pcbnew Python module and a valid PCB.");
    const result = JSON.parse(r.stdout);
    if (result.error) stop("label_refused", result.error, "Inspect existing text, the outline and available space in KiCad.");
    if (![result.x, result.y, result.stroke, result.margin, result.blocks].every(Number.isFinite))
      stop("label_probe_failed", "No verified position returned.");
    return result;
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function labelLocal(ctx: Context, args: Record<string, unknown>, signal?: AbortSignal) {
  const { path: input, text, sizeMm = 1.5, applyRevision } = args;
  if (typeof input !== "string" || !input.trim() || typeof text !== "string" || !text.trim() ||
      text.length > 64 || /[^A-Za-z0-9 .+_/:()-]/.test(text) || typeof sizeMm !== "number" ||
      !(sizeMm >= 0.8 && sizeMm <= 10 && Number(sizeMm.toFixed(3)) === sizeMm) ||
      Object.keys(args).some(k => !["path", "text", "sizeMm", "applyRevision"].includes(k)) ||
      (applyRevision !== undefined && (typeof applyRevision !== "string" || !/^[a-f0-9]{64}$/.test(applyRevision))))
    stop("bad_arguments", "Expected path, plain label text, optional sizeMm (0.8–10, up to 3 decimal places) and optional applyRevision.");
  try {
    const project = await prepareLocalEdit(ctx, input);
    const { loc, files, cli } = project;
    const revision = createHash("sha256").update(JSON.stringify([files.revision, text, sizeMm])).digest("hex");
    const common = { text, sizeMm, layer: "F.SilkS", kicad: cli.version, drcRun: false };
    if (applyRevision === undefined) {
      const at = await check(project, files.text, text, sizeMm, "", signal);
      previews.delete(revision);
      if (previews.size >= 8) previews.delete(previews.keys().next().value!);
      previews.set(revision, { uuid: randomUUID(), at });
      return okResult({ ...common, written: false, revision, atMm: at,
        note: "Review the proposed center. Bounding boxes are conservative. Close KiCad and pass the same arguments with applyRevision to write. Check DRC and plotted silk separately." });
    }
    const plan = previews.get(revision);
    if (applyRevision !== revision || !plan) stop("label_stale", "The label, project or preview changed or expired.");
    const { uuid, at } = plan;
    // A restricted text alphabet excludes KiCad markup, variables and escapes.
    const node = '(gr_text "' + text + '" (at ' + at.x + ' ' + at.y + ') (layer "F.SilkS") (uuid "' + uuid +
      '") (effects (font (size ' + sizeMm + ' ' + sizeMm + ') (thickness ' + at.stroke + '))))';
    const end = files.text.trimEnd().length - 1;
    if (files.text[end] !== ")") stop("label_refused", "Expected the end of a KiCad board.");
    const updated = files.text.slice(0, end) + "\n\t" + node + "\n" + files.text.slice(end);
    const verified = await check(project, updated, text, sizeMm, uuid, signal);
    if (verified.x !== at.x || verified.y !== at.y || verified.stroke !== at.stroke)
      stop("label_stale", "The approved placement could not be reproduced.");
    const backup = await saveLocalEdit(ctx, loc, cli, files, updated, signal);
    previews.delete(revision);
    return okResult({ ...common, written: true, backup, uuid, atMm: verified,
      file: path.join(loc.root, loc.stem + ".kicad_pcb"), sha256: createHash("sha256").update(updated).digest("hex"),
      note: "KiCad read back this text on the staged board. The original board bytes and cached fills were preserved. Reload, refill and check DRC and the plotted legend before fabrication." });
  } catch (err) {
    if (err instanceof RefusalError || signal?.aborted) throw err;
    stop("label_failed", "Could not inspect or apply this label.", "Check permissions, KiCad 10 and its pcbnew Python installation.");
  }
}
