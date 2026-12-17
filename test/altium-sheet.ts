/**
 * Altium schematic sheets as Altium keeps them, for the upload tests: a
 * binary SchDoc is an OLE2 compound file (MS-CFB) whose `FileHeader` stream
 * holds a header record and then each record as a 32-bit length and its
 * NUL-ended `|KEY=VALUE|` list; an ASCII SchDoc is the same lists, a line
 * each. A record's place after the header is what `OWNERINDEX` names. Written
 * as HeyPCB's import's own tests write them (altium_fixture.py
 * `compound_file`, `SchSheet`), so the client's reader is held to the bytes
 * the import reads.
 */

const SECTOR = 512;
const MINI = 64;
const CUTOFF = 4096;
const ENDOFCHAIN = 0xfffffffe;
const FREESECT = 0xffffffff;
const FATSECT = 0xfffffffd;
const NOSTREAM = 0xffffffff;
const MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

export const SCH_BINARY_HEADER = "Protel for Windows - Schematic Capture Binary File Version 5.0";
export const SCH_ASCII_HEADER = "Protel for Windows - Schematic Capture Ascii File Version 5.0";

type Node = { name: string; kind: 1 | 2 | 5; children: number[]; data: Buffer | null; left: number; right: number; child: number; start: number; size: number };

function words(values: number[]): Buffer {
  const out = Buffer.alloc(values.length * 4);
  values.forEach((v, i) => out.writeUInt32LE(v, i * 4));
  return out;
}

function padded(b: Buffer): Buffer {
  return Buffer.concat([b, Buffer.alloc((SECTOR - (b.length % SECTOR)) % SECTOR)]);
}

/**
 * An OLE2 compound file (version 3, 512-byte sectors) holding `streams`
 * (`"Board6/Data"` → bytes): storages made from the paths, streams under the
 * 4096-byte cutoff in the mini stream, the rest in regular sectors, each
 * storage's children a right-leaning chain in the format's name order.
 */
export function compoundFile(streams: Record<string, Buffer>): Buffer {
  const node = (name: string, kind: Node["kind"], data: Buffer | null): Node => ({ name, kind, children: [], data, left: NOSTREAM, right: NOSTREAM, child: NOSTREAM, start: ENDOFCHAIN, size: 0 });
  const nodes: Node[] = [node("Root Entry", 5, null)];
  const index = new Map<string, number>([["", 0]]);
  for (const [p, data] of Object.entries(streams)) {
    const parts = p.split("/");
    for (let depth = 1; depth <= parts.length; depth++) {
      const key = parts.slice(0, depth).join("/");
      if (index.has(key)) continue;
      const last = depth === parts.length;
      nodes.push(node(parts[depth - 1], last ? 2 : 1, last ? data : null));
      index.set(key, nodes.length - 1);
      nodes[index.get(parts.slice(0, depth - 1).join("/"))!].children.push(nodes.length - 1);
    }
  }
  const upper = (i: number) => nodes[i].name.toUpperCase();
  for (const n of nodes) {
    n.children.sort((a, b) => nodes[a].name.length - nodes[b].name.length || (upper(a) < upper(b) ? -1 : upper(a) > upper(b) ? 1 : 0));
    if (n.children.length) n.child = n.children[0];
    for (let i = 0; i + 1 < n.children.length; i++) nodes[n.children[i]].right = n.children[i + 1];
  }

  const mini: Buffer[] = [];
  let miniLen = 0;
  const minifat: number[] = [];
  const large: Array<{ i: number; data: Buffer }> = [];
  nodes.forEach((n, i) => {
    if (n.kind !== 2) return;
    const data = n.data!;
    if (!data.length) {
      n.start = ENDOFCHAIN;
      n.size = 0;
    } else if (data.length < CUTOFF) {
      const first = minifat.length;
      const count = Math.ceil(data.length / MINI);
      for (let s = first + 1; s < first + count; s++) minifat.push(s);
      minifat.push(ENDOFCHAIN);
      mini.push(data, Buffer.alloc(count * MINI - data.length));
      miniLen += count * MINI;
      n.start = first;
      n.size = data.length;
    } else {
      large.push({ i, data });
      n.size = data.length;
    }
  });

  const sectors = (bytes: number) => Math.ceil(bytes / SECTOR);
  const dirN = sectors(nodes.length * 128);
  const minifatN = sectors(minifat.length * 4);
  const miniN = sectors(miniLen);
  const dataN = dirN + minifatN + miniN + large.reduce((n, l) => n + sectors(l.data.length), 0);
  let fatN = 1;
  while (fatN * (SECTOR / 4) < dataN + fatN) fatN++;
  if (fatN > 109) throw new Error("a test sheet this large needs a DIFAT sector, which this writer does not write");
  const fat = new Array<number>(fatN * (SECTOR / 4)).fill(FREESECT);
  for (let s = 0; s < fatN; s++) fat[s] = FATSECT;
  let cursor = fatN;
  const chain = (count: number): number => {
    if (!count) return ENDOFCHAIN;
    const first = cursor;
    for (let s = first; s < first + count - 1; s++) fat[s] = s + 1;
    fat[first + count - 1] = ENDOFCHAIN;
    cursor += count;
    return first;
  };
  const dirStart = chain(dirN);
  const minifatStart = chain(minifatN);
  const miniStart = chain(miniN);
  for (const l of large) nodes[l.i].start = chain(sectors(l.data.length));
  nodes[0].start = miniLen ? miniStart : ENDOFCHAIN;
  nodes[0].size = miniLen;

  const entries: Buffer[] = [];
  for (const n of nodes) {
    const name = Buffer.concat([Buffer.from(n.name, "utf16le"), Buffer.alloc(2)]);
    if (name.length > 64) throw new Error(`a stream name is at most 31 characters: ${n.name}`);
    const e = Buffer.alloc(128);
    name.copy(e);
    e.writeUInt16LE(name.length, 64);
    e[66] = n.kind;
    e[67] = 1;
    e.writeUInt32LE(n.left, 68);
    e.writeUInt32LE(n.right, 72);
    e.writeUInt32LE(n.child, 76);
    e.writeUInt32LE(n.kind !== 1 ? n.start : 0, 116);
    e.writeBigUInt64LE(BigInt(n.kind !== 1 ? n.size : 0), 120);
    entries.push(e);
  }
  while ((entries.length * 128) % SECTOR) {
    const e = Buffer.alloc(128);
    e.writeUInt32LE(NOSTREAM, 68);
    e.writeUInt32LE(NOSTREAM, 72);
    e.writeUInt32LE(NOSTREAM, 76);
    entries.push(e);
  }

  const header = Buffer.alloc(SECTOR);
  MAGIC.copy(header);
  [0x3e, 3, 0xfffe, 9, 6].forEach((v, i) => header.writeUInt16LE(v, 24 + 2 * i));
  header.writeUInt32LE(fatN, 44);
  header.writeUInt32LE(dirStart, 48);
  [0, CUTOFF, minifat.length ? minifatStart : ENDOFCHAIN, minifatN, ENDOFCHAIN, 0].forEach((v, i) => header.writeUInt32LE(v, 52 + 4 * i));
  for (let i = 0; i < 109; i++) header.writeUInt32LE(i < fatN ? i : FREESECT, 76 + 4 * i);

  return Buffer.concat([
    header,
    words(fat),
    padded(Buffer.concat(entries)),
    ...(minifat.length ? [padded(words(minifat))] : []),
    ...(miniLen ? [padded(Buffer.concat(mini))] : []),
    ...large.map((l) => padded(l.data)),
  ]);
}

export type SchRecord = Record<string, string | number>;

/** One record's `|KEY=VALUE|` list: latin1, but UTF-8 under a `%UTF8%` key, as Altium writes both copies of a name. */
function recordBytes(r: SchRecord): Buffer {
  const parts: Buffer[] = [Buffer.from("|", "latin1")];
  for (const [k, v] of Object.entries(r)) {
    parts.push(Buffer.from(`${k}=`, "latin1"), Buffer.from(String(v), k.startsWith("%UTF8%") ? "utf8" : "latin1"), Buffer.from("|", "latin1"));
  }
  return Buffer.concat(parts);
}

/** A binary SchDoc stream: each record a 32-bit length and its NUL-ended list. */
export function schRecords(records: SchRecord[]): Buffer {
  return Buffer.concat(
    records.map((r) => {
      const body = Buffer.concat([recordBytes(r), Buffer.alloc(1)]);
      const length = Buffer.alloc(4);
      length.writeUInt32LE(body.length);
      return Buffer.concat([length, body]);
    })
  );
}

/** One SchDoc's records in order; each method returns the record's index, which a later record's `OWNERINDEX` names. */
export class SchSheet {
  readonly records: SchRecord[] = [];

  constructor() {
    // The sheet's own record first, as every real sheet has it.
    this.add(31, { SHEETSTYLE: 9, SYSTEMFONT: 1 });
  }

  add(kind: number, props: SchRecord = {}): number {
    this.records.push({ RECORD: kind, ...props });
    return this.records.length - 1;
  }

  /** A part with its designator, its library name telling one test sheet from another. */
  part(ref: string, lib: string): number {
    const c = this.add(1, { LIBREFERENCE: lib, CURRENTPARTID: 1, PARTCOUNT: 2, DISPLAYMODE: 0, DISPLAYMODECOUNT: 1 });
    this.add(34, { OWNERINDEX: c, NAME: "Designator", TEXT: ref });
    return c;
  }

  /** A sheet symbol naming `file` (and, with `utf8`, its UTF-8 copy): its sheet name (32) and its file name (33), each owned by it. */
  sheetSymbol(file: string, utf8?: string): number {
    const s = this.add(15, { XSIZE: 40, YSIZE: 60, "LOCATION.X": 100, "LOCATION.Y": 100 + 100 * this.records.length });
    this.add(32, { OWNERINDEX: s, TEXT: file.replace(/\.schdoc$/i, "") });
    this.add(33, { OWNERINDEX: s, TEXT: file, ...(utf8 ? { "%UTF8%TEXT": utf8 } : {}) });
    return s;
  }

  /** A text note on the sheet, owned by no sheet symbol. */
  note(text: string): number {
    return this.add(4, { TEXT: text, "LOCATION.X": 10, "LOCATION.Y": 10 });
  }

  binary(): Buffer {
    return compoundFile({ FileHeader: schRecords([{ HEADER: SCH_BINARY_HEADER, WEIGHT: this.records.length }, ...this.records]) });
  }

  ascii(): Buffer {
    const lines = [recordBytes({ HEADER: SCH_ASCII_HEADER }), ...this.records.map(recordBytes)];
    return Buffer.concat(lines.flatMap((l) => [l, Buffer.from("\r\n", "latin1")]));
  }
}

/** A binary sheet with one part, told from another by `n`; it names no other sheet. */
export function sheet(n: number): Buffer {
  const s = new SchSheet();
  s.part(`R${n}`, `Part${n}`);
  return s.binary();
}

/** A binary sheet whose sheet symbols name `children`; `note`, a text note naming a file, which no sheet symbol does. */
export function parentSheet(n: number, children: string[], note = ""): Buffer {
  const s = new SchSheet();
  s.part(`R${n}`, `Part${n}`);
  for (const c of children) s.sheetSymbol(c);
  if (note) s.note(note);
  return s.binary();
}
