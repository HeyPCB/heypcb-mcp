/** Local KiCad repair proposals. Use refilled DRC evidence and identify
 * overlapping trace ends separately, even when KiCad considers them connected. Coordinates stay in integer nm until the final patch.
 * A proposal changes a small set of source spans, never a reserialized PCB. */
import { createHash, randomUUID } from "node:crypto";
import { find, findAll, parse, value, type Node } from "./sexpr.ts";

export type Issue = { type: string; severity: string; ids: string[]; aggregate?: { rule: string; nets: string[]; excess: number } };
type Point = [number, number];
type Item = { id: string; node: Node; net: string; layer: string; a: Point; locked: boolean };
type Track = Item & { b: Point; width: number };
type Via = Item & { size: number; drill: number };
type Pin = Item & { footprint: Node };
type Patch = { start: number; end: number; text: string };
export type Proposal = {
  id: string; kind: string; nets: string[]; atMm: Point; change: string;
  evidence: Issue[]; patches: Patch[];
  geometry?: { tipIds: string[]; gapMm: number; widthMm: number; layer: string };
  viaStyle?: ViaStyle;
};

type ViaStyle = { basis: string; samples: number; sizeMm: number; drillMm: number; alternatives: string[] };
export type ViaConflict = { net: string; atMm: Point; styles: string[] };
const heads = new Set(["segment", "via", "footprint", "net", "group", "arc"]);
const field = (n: Node, key: string) => value(find(n, key)) ?? "";
const mm = (n: number) => n / 1e6;
const coords = (p: Point): Point => [mm(p[0]), mm(p[1])];
const xy = (p: Point) => coords(p).join(" ");
const delta = (p: Point, q: Point): Point => [p[0] - q[0], p[1] - q[1]];
const dist = (a: Point, b: Point) => Math.hypot(...delta(a, b));
const same = (a: Point, b: Point) => a[0] === b[0] && a[1] === b[1];
const length = (s: Node, key: string) => Math.round(parseFloat(field(s, key)) * 1e6);
const cross = (a: Point, b: Point) => a[0] * b[1] - a[1] * b[0];
const aligned = (a: Point, b: Point) => {
  const [x, y] = delta(a, b);
  return !x || !y || Math.abs(x) === Math.abs(y);
};
function point(n: Node, key: string): Point {
  const pos = find(n, key);
  return [1, 2].map(i => Math.round(parseFloat(value(pos, i) ?? "") * 1e6)) as Point;
}
function push<T>(map: Map<string, T[]>, k: string, item: T) {
  const rows = map.get(k);
  if (rows) rows.push(item);
  else map.set(k, [item]);
}
function onLine(p: Point, s: Track) {
  return cross(delta(s.b, s.a), delta(p, s.a)) === 0 &&
    p.every((x, i) => x >= Math.min(s.a[i], s.b[i]) && x <= Math.max(s.a[i], s.b[i]));
}

export function proposals(text: string, issues: Issue[], conflicts: ViaConflict[] = []): Proposal[] {
  const spans = new WeakMap<Node, [number, number]>();
  const root = parse(text, { keep: heads, spans });
  if (root[0] !== "kicad_pcb") throw new Error("Expected a KiCad PCB");
  const names = new Map(findAll(root, "net").map(n => [value(n), value(n, 2)]));
  const groups = new Set(findAll(root, "group").flatMap(g => find(g, "members")?.slice(1) ?? []));
  function locked(n: Node) {
    return groups.has(field(n, "uuid")) || n.includes("locked") || (!!find(n, "locked") && field(n, "locked") !== "no");
  }
  // Some converted projects repeat pad UUIDs. Keep their geometry as
  // obstacles but never use a non-unique identifier as repair evidence.
  const ambiguous = new Set<string>();
  const inventory = new Map<string, Item>();
  const tracks = new Map<string, Track[]>(), vias = new Map<string, Via[]>(), pins = new Map<string, Pin[]>();
  const ends = new Map<string, Track[]>();
  const net = (s: Node) => names.get(field(s, "net")) ?? field(s, "net");
  const key = (n: string, p: Point) => JSON.stringify([n, ...p]);
  function item(node: Node, a: Point): Item {
    const id = field(node, "uuid");
    if (id && inventory.has(id)) ambiguous.add(id);
    const it = { node, id, net: net(node), layer: field(node, "layer"), locked: locked(node) || !id, a };
    if (id) inventory.set(id, it);
    return it;
  }
  for (const n of findAll(root, "segment")) {
    const t = { ...item(n, point(n, "start")), b: point(n, "end"), width: length(n, "width") };
    if (!t.net) continue;
    push(tracks, t.net, t);
    for (const p of [t.a, t.b]) push(ends, key(t.net, p), t);
  }
  for (const n of findAll(root, "via")) {
    const v = { ...item(n, point(n, "at")), size: length(n, "size"), drill: length(n, "drill") };
    if (v.net) push(vias, v.net, v);
  }
  for (const fp of findAll(root, "footprint")) {
    const [x, y] = point(fp, "at");
    const rad = Number(value(find(fp, "at"), 3)) * Math.PI / 180;
    for (const n of findAll(fp, "pad")) {
      const [u, v] = point(n, "at");
      const a: Point = [x + Math.round(u * Math.cos(rad) + v * Math.sin(rad)), y + Math.round(v * Math.cos(rad) - u * Math.sin(rad))];
      const pad = { ...item(n, a), footprint: fp, layer: field(n, "layers") };
      if (pad.id) inventory.set(pad.id, pad);
      if (pad.net) push(pins, pad.net, pad);
    }
  }
  for (const id of ambiguous) inventory.delete(id);
  const byId = new Map<string, Issue[]>();
  for (const f of issues) if (!f.ids.some(id => ambiguous.has(id))) for (const id of f.ids) push(byId, id, f);
  function evidence(id: string, ...types: string[]) {
    return (byId.get(id) ?? []).filter(f => types.includes(f.type) && f.severity === "error");
  }
  function patch(n: Node, str: string): Patch {
    const [start, end] = spans.get(n)!;
    return { start, end, text: str };
  }
  const raw = (n: Node) => text.slice(...spans.get(n)!);
  const replace = (n: Node, k: string, s: string) => patch(find(n, k)!, '(' + k + ' ' + s + ')');
  const results = new Map<string, Proposal>();
  function offer(kind: string, change: string, at: Point, items: Item[], proof: Issue[], patches: Patch[],
    extra: Pick<Proposal, "geometry" | "viaStyle"> = {}) {
    if ((!proof.length && !extra.geometry) || items.some(t => t.locked || ambiguous.has(t.id) || !t.net) || !at.every(Number.isSafeInteger)) return;
    const id = createHash("sha256").update(JSON.stringify([kind, items.map(t => t.id), change])).digest("hex").slice(0, 16);
    results.set(id, { id, kind, change, atMm: coords(at), nets: [...new Set(items.map(t => t.net))], patches, evidence: proof, ...extra });
  }
  function insert(node: Node, overrides: Record<string, string>, netSource?: Node): Patch {
    // Clone the proven local style, including via pad removal and tenting.
    const end = spans.get(node)![1];
    const edits = Object.entries({ ...overrides, uuid: '"' + randomUUID() + '"' }).map(([k, v]) => replace(node, k, v));
    if (netSource) edits.push(patch(find(node, "net")!, raw(find(netSource, "net")!)));
    const start = spans.get(node)![0];
    return { start: end, end, text: "\n\t" + applyPatches(raw(node), edits.map(e => ({ ...e, start: e.start - start, end: e.end - start }))) };
  }

  const signalOpens = new Map<string, Issue[]>();
  for (const issue of issues) {
    if (issue.type !== "unconnected_items" || issue.severity !== "error" || issue.ids.length !== 2) continue;
    const [left, right] = issue.ids.map(id => inventory.get(id));
    if (left?.net && left.net === right?.net) push(signalOpens, left.net, issue);
  }
  const allVias = [...vias.values()].flat();
  const through = (v: Via) => v.node[1] !== "blind" && v.node[1] !== "micro" &&
    field(v.node, "layers") === "F.Cu" && value(find(v.node, "layers"), 2) === "B.Cu" &&
    v.size > 0 && v.drill > 0;
  // A dense escape can use a smaller pad than a distant via on the same
  // signal. Compare both layers and widths before falling back to net style.
  const profile = (net: string, p: Point, layers: boolean) => (ends.get(key(net, p)) ?? [])
    .map(t => (layers ? t.layer + "/" : "") + t.width).sort().join(",");
  const style = (v: Via) => [mm(v.size), mm(v.drill)].join("/");
  const equivalent = (a: Via, b: Via) => style(a) === style(b) &&
    field(a.node, "remove_unused_layers") === field(b.node, "remove_unused_layers") &&
    field(a.node, "keep_end_layers") === field(b.node, "keep_end_layers");
  function exemplar(n: string, site: Point, exclude?: Via) {
    const matches = (v: Via) => v !== exclude && through(v) && !ambiguous.has(v.id) &&
      !byId.get(v.id)?.some(issue => issue.severity === "error") &&
      (!exclude || v.size === exclude.size || v.drill === exclude.drill);
    const own = (vias.get(n) ?? []).filter(matches);
    const local = allVias.filter(v => matches(v) && dist(v.a, site) <= 5e6)
      .sort((a, b) => dist(a.a, site) - dist(b.a, site));
    const variants = (rows: Via[]) => [...new Set(rows.map(style))].sort();
    function choose(rows: Via[], basis: string) {
      const peer = rows[0];
      if (!rows.every(v => equivalent(v, peer))) {
        if (conflicts.length < 64) conflicts.push({ net: n, atMm: coords(site), styles: variants(rows).slice(0, 8) });
        return;
      }
      const alternatives = variants([...own, ...local]).filter(s => s !== style(peer)).slice(0, 8);
      return { peer, viaStyle: { basis, samples: rows.length, sizeMm: mm(peer.size), drillMm: mm(peer.drill), alternatives } };
    }
    for (const layers of [true, false]) {
      const target = profile(n, site, layers);
      if (!target) continue;
      const nearby = local.filter(v => profile(v.net, v.a, layers) === target);
      if (nearby.length < 2) continue;
      const limit = dist(nearby[1].a, site);
      // Include ties and equally near same-net evidence. A disagreement at
      // this distance is unresolved, even if more distant vias agree.
      return choose(local.filter(v => dist(v.a, site) <= limit &&
        (v.net === n || profile(v.net, v.a, layers) === target)), layers ? "local layers and widths" : "local widths");
    }
    if (own.length) return choose(own, "same net");
    const all = allVias.filter(matches);
    if (all.length >= 2) return choose(all, "board consensus");
  }
  for (const v of allVias) {
    const proof = evidence(v.id, "annular_width", "via_diameter", "drill_out_of_range", "hole_size", "via_hole_larger_than_via");
    if (!proof.length || !through(v)) continue;
    const match = exemplar(v.net, v.a, v), peer = match?.peer;
    if (!peer || (peer.size !== v.size && peer.drill !== v.drill)) continue;
    const k = peer.size !== v.size ? "size" : "drill";
    if (peer[k] !== v[k]) offer("via_" + k, "Match through vias, " + k + " " + mm(v[k]) + " → " + mm(peer[k]) + " mm",
      v.a, [v], proof, [replace(v.node, k, String(mm(peer[k])))], { viaStyle: match.viaStyle });
  }

  const adjacent = (t: Track, p: Point) => (ends.get(key(t.net, p)) ?? []).filter(u => u !== t && u.layer === t.layer);
  const loose = new Map<string, { p: Point; t: Track }[]>();
  const touchingVia = (n: string, p: Point) => (vias.get(n) ?? []).some(v => same(v.a, p));
  for (const [n, list] of tracks) {
    for (const t of list) {
      const width = evidence(t.id, "track_width");
      if (width.length) {
        const neighbours = [t.a, t.b].flatMap(p => adjacent(t, p));
        const style = new Set((neighbours.length ? neighbours : list.filter(u => u !== t)).map(u => u.width));
        const w = [...style][0];
        if (style.size === 1 && w > 0 && w !== t.width)
          offer("track_width", "Match trace widths " + mm(t.width) + " → " + mm(w) + " mm", t.a, [t], width,
            [replace(t.node, "width", String(mm(w)))]);
      }
      const crossing = evidence(t.id, "tracks_crossing", "shorting_items");
      if (crossing.length && dist(t.a, t.b) <= 1e6 && list.length < 2000) {
        for (const [p, q] of [[t.a, t.b], [t.b, t.a]]) {
          if (adjacent(t, q).length || touchingVia(n, q)) continue;
          const other = crossing.flatMap(f => f.ids).map(id => inventory.get(id)).find(o => o && o.net !== n);
          if (!other || !other.net || t.layer !== other.layer) continue;
          const hit = (tracks.get(other.net) ?? []).find(u => u.id === other.id);
          if (hit && onLine(q, hit) && list.some(u => u !== t && t.layer === u.layer && onLine(p, u) &&
            cross(delta(u.a, u.b), delta(hit.a, hit.b)) === 0 && cross(delta(u.a, u.b), delta(p, q)) !== 0))
            offer("bridge", "Remove crossing spur to " + other.net + " at " + xy(q) + " mm", p, [t], crossing, [patch(t.node, "")]);
        }
      }
      if (!signalOpens.has(n) || list.length > 512) continue;
      // An isolated track on another layer can have both of its endpoints
      // exactly on the two matching, open track ends on a single layer.
      const open = evidence(t.id, "unconnected_items");
      if ((open.length || byId.get(t.id)?.some(f => f.type === "track_dangling")) && !touchingVia(n, t.a) && !touchingVia(n, t.b)) {
        const [a, b] = [t.a, t.b].map(p => (ends.get(key(n, p)) ?? []).filter(s => s !== t));
        if (a.length === 1 && b.length === 1 && a[0] !== b[0] && a[0].layer !== t.layer &&
            a[0].layer === b[0].layer && /^([FB]|In[0-9]+)\.Cu$/.test(a[0].layer) &&
            a[0].width === t.width && b[0].width === t.width && !a[0].locked && !b[0].locked) {
          // Depending on connectivity order, KiCad may name the two
          // neighbours in the open and flag the isolated piece as dangling.
          const proof = open.length ? open : signalOpens.get(n)!.filter(f =>
            f.ids.includes(a[0].id) && f.ids.includes(b[0].id));
          offer("trace_layer", "Match both open neighbors on " + a[0].layer, t.a, [t], proof,
            [replace(t.node, "layer", JSON.stringify(a[0].layer))]);
        }
      }
      for (const p of [t.a, t.b]) {
        if (adjacent(t, p).length || touchingVia(n, p)) continue;
        if ((pins.get(n) ?? []).some(pin => same(p, pin.a) && [t.layer, "*.Cu"].includes(pin.layer))) continue;
        if (list.some(u => u !== t && t.layer === u.layer && onLine(p, u))) continue;
        push(loose, n, { p, t });
      }
    }
  }
  const layerOpens = new Set([...results.values()].filter(c => c.kind === "trace_layer").flatMap(c => c.evidence));
  for (const [n, tips] of loose) {
    const proof = signalOpens.get(n)!;
    // A detached via can account for a second open on this net. Only
    // the open between the two tracks can identify the intended junction.
    const viaIds = new Set((vias.get(n) ?? []).map(v => v.id));
    const trackOpens = proof.filter(f => !f.ids.some(id => viaIds.has(id)));
    // Arc ends, teardrops and off-centre pad entries can look like
    // extra tips. Disambiguate by both KiCad item IDs and geometry.
    if (trackOpens.length !== 1 || layerOpens.has(trackOpens[0]) || proof.length > 2) continue;
    const [junction] = trackOpens;
    const possible = tips.length === 2 ? tips : tips.filter(x => junction.ids.includes(x.t.id));
    const pairs = possible.flatMap((a, i) => possible.slice(i + 1)
      .filter(b => a.t !== b.t && (a.t.layer === b.t.layer ?
        aligned(a.p, b.p) && dist(a.p, b.p) <= 5e6 : same(a.p, b.p)))
      .map(b => [a, b]));
    if (pairs.length !== 1) continue;
    const [{ p, t }, { p: q, t: u }] = pairs[0];
    if (t === u || t.locked || u.locked || (!junction.ids.includes(t.id) && !junction.ids.includes(u.id))) continue;
    if (same(p, q) && t.layer !== u.layer) {
      // A displaced via leaves two coincident tips and an orphan. Avoid
      // adding a second via when the original can be put back in place.
      const orphan = (vias.get(n) ?? []).filter(v => through(v) && dist(p, v.a) <= 2e6 &&
        !(pins.get(n) ?? []).some(pin => dist(pin.a, v.a) < v.size) &&
        !tracks.get(n)!.some(s => onLine(v.a, s)));
      if (orphan.length) {
        if (orphan.length === 1 && proof.every(f => f === junction || f.ids.includes(orphan[0].id)) &&
            (evidence(orphan[0].id, "unconnected_items", "hole_to_hole", "clearance", "shorting_items").length ||
            byId.get(orphan[0].id)?.some(f => f.type === "via_dangling") ||
            // A project can have dangling-via reporting disabled. Both
            // endpoints must be named by the same open in that case.
            [t, u].every(track => junction.ids.includes(track.id))))
          offer("via_position", "Return the isolated via to " + xy(p) + " mm", orphan[0].a, orphan, proof,
            [replace(orphan[0].node, "at", xy(p))]);
        continue;
      }
      if (proof.length !== 1) continue;
      const match = exemplar(n, p), peer = match?.peer;
      if (peer && !peer.locked && !find(peer.node, "zone_layer_connections")?.slice(1).length)
        offer("missing_via", "Join " + t.layer + " to " + u.layer + " with a " + mm(peer.size) + "/" + mm(peer.drill) + " mm via",
          p, [t, u], proof, [insert(peer.node, { at: xy(p) }, t.node)], { viaStyle: match.viaStyle });
    } else if (proof.length === 1 && t.layer === u.layer && t.width === u.width && dist(p, q) <= 5e6 && aligned(p, q) && !same(p, q)) {
      const collinear = [t, u].filter(s => cross(delta(s.a, s.b), delta(p, q)) === 0);
      if (collinear.length === 1) {
        const s = collinear[0], here = s === t ? p : q, target = s === t ? q : p;
        const end = same(s.a, here) ? "start" : "end";
        if (dist(target, end === "start" ? s.b : s.a) <= dist(s.a, s.b)) continue;
        offer("trace_end", "Extend the " + t.layer + " endpoint to " + xy(target) + " mm", here, [s], proof,
          [replace(s.node, end, xy(target))]);
      } else {
        offer("gap", "Join " + t.layer + " to " + xy(q) + " mm at " + mm(t.width) + " mm width", p, [t, u], proof,
          [insert(t.node, { start: xy(p), end: xy(q) })]);
      }
    }
  }

  // Move a passive only when two independent open pins agree on one translation.
  for (const ps of pins.values()) for (const pin of ps) {
    const fp = pin.footprint, pads = findAll(fp, "pad");
    if (pads.length !== 2 || pads[0] !== pin.node || locked(fp)) continue;
    const ref = findAll(fp, "property").find(p => value(p) === "Reference");
    if (!ref || !/^[RCL]\d+$/i.test(value(ref, 2) ?? "")) continue;
    const b = inventory.get(field(pads[1], "uuid")) as Pin | undefined;
    if (!b || b.net === pin.net || pin.layer !== b.layer || !["F.Cu", "B.Cu"].includes(pin.layer)) continue;
    const proof = [pin, b].map(it => evidence(it.id, "unconnected_items"));
    if (!proof.every(x => x.length === 1)) continue;
    const vectors = (p: Pin) => (loose.get(p.net) ?? []).filter(x => !x.t.locked && x.t.layer === p.layer).map(x => delta(x.p, p.a));
    const matches = vectors(pin).filter(d => Math.hypot(...d) <= 3e6 && vectors(b).some(v => same(v, d)));
    if (matches.length !== 1) continue;
    const at = find(fp, "at")!, pos = point(fp, "at"), [x, y] = matches[0];
    const target: Point = [pos[0] + x, pos[1] + y];
    offer("passive", "Move " + value(ref, 2) + " to " + xy(target) + " mm", pos, [pin, b], proof.flat(),
      [replace(fp, "at", xy(target) + (value(at, 3) ? " " + value(at, 3) : ""))]);
  }
  // Two round trace caps can overlap across a small break. KiCad still
  // reports continuity. Only extend a unique straight continuation into an
  // existing bend. Never infer an extra segment, route change or pad entry.
  const arcNets = new Set(findAll(root, "arc").map(net));
  const busyNets = new Set([...results.values()].flatMap(c => c.nets));
  for (const [n, list] of tracks) {
    if (signalOpens.has(n) || busyNets.has(n) || arcNets.has(n) || list.length < 2 || list.length > 256) continue;
    const tips: { p: Point; t: Track }[] = [];
    for (const t of list) for (const p of [t.a, t.b]) {
      if (ends.get(key(n, p))!.length !== 1 || !(t.width > 0) || t.locked || !t.id || ambiguous.has(t.id)) continue;
      if ((vias.get(n) ?? []).some(v => dist(v.a, p) <= v.size / 2 + t.width)) continue;
      if ((pins.get(n) ?? []).some(pin => {
        const size = find(pin.node, "size");
        const radius = Math.hypot(Number(value(size, 1)), Number(value(size, 2))) * 5e5;
        return dist(pin.a, p) <= radius + t.width;
      })) continue;
      if (list.some(u => u !== t && u.layer === t.layer && onLine(p, u))) continue;
      tips.push({ p, t });
    }
    const pairs = tips.flatMap(a => tips.filter(b => b.t !== a.t && a.t.layer === b.t.layer &&
      dist(a.p, b.p) <= Math.min(150000, (a.t.width + b.t.width) / 2)).map(b => [a, b]));
    if (pairs.length !== 2) continue; // one pair, both directions
    for (const [{ p, t }, { p: q, t: u }] of pairs) {
      const gap = dist(p, q), vec = delta(p, q);
      // Do not propose tiny CAD rounding offsets. The endpoint must
      // have left the radius of the other copper cap.
      if (gap <= t.width / 2 || gap >= t.width || t.width !== u.width ||
          cross(delta(t.a, t.b), vec) !== 0 || cross(delta(u.a, u.b), vec) === 0 ||
          !aligned(t.a, t.b) || !aligned(u.a, u.b)) continue;
      const fromCorner = delta(same(u.a, q) ? u.b : u.a, q);
      if (vec[0] * fromCorner[0] + vec[1] * fromCorner[1] > 0) continue; // acute return
      const start = same(t.a, p);
      if (dist(start ? t.b : t.a, q) <= dist(t.a, t.b)) continue;
      offer("trace_end", "Overlapping caps, no reported open. Extend " + t.layer + " to the bend at " + xy(q) + " mm",
        p, [t, u], [], [replace(t.node, start ? "start" : "end", xy(q))],
        { geometry: { tipIds: [t.id, u.id], gapMm: mm(gap), widthMm: mm(t.width), layer: t.layer } });
    }
  }
  return [...results.values()];
}

/** Use original byte order, orientation and precision everywhere outside the approved spans. */
export function applyPatches(text: string, patches: Patch[]): string {
  let cursor = 0;
  const parts = [];
  for (const p of [...patches].sort((a, b) => a.start - b.start)) {
    if (p.start < cursor || p.end < p.start || p.end > text.length) throw new Error("Overlapping repair candidates");
    parts.push(text.slice(cursor, p.start), p.text);
    cursor = p.end;
  }
  parts.push(text.slice(cursor));
  return parts.join("");
}
