/**
 * A bounded ZIP reader for user-supplied KiCad archives. Nothing is extracted:
 * validated regular entries are read in memory, the KiCad project is collected
 * with the same rules as a folder, and local-tools.ts repacks only those files.
 */
import { createHash } from "node:crypto";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { inflateRawSync } from "node:zlib";
import {
  excluded,
  expandHome,
  ignoreMatcher,
  MAX_PROJECT_BYTES,
  tilde,
  tooLarge,
  type Collection,
  type ProjectFile,
} from "./kicad-files.ts";
import { refusal, RefusalError } from "./refusal.ts";
import { localLibraryUris, sheetFiles } from "./sexpr.ts";
import { crc32 } from "./zip.ts";

const MAX_ARCHIVE_ENTRIES = 4096;
const MAX_ARCHIVE_NAME_BYTES = 1024;
const MAX_ARCHIVE_BYTES = 100 * 1024 * 1024;
const MAX_ARCHIVE_UNCOMPRESSED_BYTES = 100 * 1024 * 1024;
const MAX_EOCD_SEARCH = 65_557;
const PROJECT_EXTS = [".kicad_pro", ".kicad_pcb", ".kicad_sch"] as const;

type ArchiveEntry = { path: string; data: Buffer; bytes: number };

export type ArchiveCollection = {
  archive: string;
  archiveBytes: number;
  collection: Collection;
};

function invalidArchive(file: string, detail: string): RefusalError {
  return new RefusalError(
    refusal(
      "invalid_project_archive",
      `${tilde(file)} is not a safe supported KiCad project ZIP (${detail}).`,
      "Create a normal, unencrypted ZIP containing one KiCad project, then call the tool again."
    )
  );
}

function unsafeEntry(file: string, name: string): RefusalError {
  return new RefusalError(
    refusal(
      "unsafe_archive_path",
      `${tilde(file)} contains an unsafe archive path: ${JSON.stringify(name)}.`,
      "Create a new ZIP whose entries use project-relative paths without '..', absolute paths, drive prefixes, backslashes or control characters.",
      { path: name }
    )
  );
}

function checkedName(file: string, raw: Buffer): string {
  if (raw.length === 0 || raw.length > MAX_ARCHIVE_NAME_BYTES) {
    throw invalidArchive(file, `an entry name is ${raw.length} bytes`);
  }
  // Names are read as UTF-8 whether or not bit 11 says so: Info-ZIP's `zip`
  // (macOS, Linux) writes UTF-8 names without setting it. A name in another
  // code page is refused rather than guessed.
  let name: string;
  try {
    name = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    throw invalidArchive(file, "an entry name is not valid UTF-8");
  }
  const pathName = name.endsWith("/") ? name.slice(0, -1) : name;
  if (
    !pathName ||
    name.includes("\\") ||
    name.startsWith("/") ||
    /^[A-Za-z]:/.test(name) ||
    pathName.split("/").some((part) => part === "" || part === "." || part === "..") ||
    [...name].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f)
  ) {
    throw unsafeEntry(file, name);
  }
  return name.normalize("NFC");
}

function findEocd(file: string, zip: Buffer): number {
  const first = Math.max(0, zip.length - MAX_EOCD_SEARCH);
  for (let at = zip.length - 22; at >= first; at--) {
    if (zip.readUInt32LE(at) !== 0x06054b50) continue;
    const commentBytes = zip.readUInt16LE(at + 20);
    if (at + 22 + commentBytes === zip.length) return at;
  }
  throw invalidArchive(file, "the ZIP end record is missing");
}

function entryData(
  file: string,
  zip: Buffer,
  localOffset: number,
  compressedBytes: number,
  expectedName: Buffer,
  expectedFlags: number,
  expectedMethod: number
): Buffer {
  if (localOffset < 0 || localOffset + 30 > zip.length || zip.readUInt32LE(localOffset) !== 0x04034b50) {
    throw invalidArchive(file, "an entry has an invalid local header");
  }
  const nameBytes = zip.readUInt16LE(localOffset + 26);
  const extraBytes = zip.readUInt16LE(localOffset + 28);
  if (
    zip.readUInt16LE(localOffset + 6) !== expectedFlags ||
    zip.readUInt16LE(localOffset + 8) !== expectedMethod
  ) {
    throw invalidArchive(file, "an entry's local and central settings differ");
  }
  const dataAt = localOffset + 30 + nameBytes + extraBytes;
  if (dataAt > zip.length || dataAt + compressedBytes > zip.length) {
    throw invalidArchive(file, "an entry extends beyond the archive");
  }
  if (!zip.subarray(localOffset + 30, localOffset + 30 + nameBytes).equals(expectedName)) {
    throw invalidArchive(file, "an entry's local and central names differ");
  }
  return zip.subarray(dataAt, dataAt + compressedBytes);
}

// The upload limits remain independent of the larger read-only catalogue download.
export function readCatalogueZip(zip: Buffer): Map<string, ArchiveEntry> {
  return readEntries("Circuit World", zip, 256 * 1024 * 1024, 512 * 1024 * 1024);
}

function readEntries(file: string, zip: Buffer, entryLimit = MAX_PROJECT_BYTES, totalLimit = MAX_ARCHIVE_UNCOMPRESSED_BYTES): Map<string, ArchiveEntry> {
  const eocd = findEocd(file, zip);
  if (zip.readUInt16LE(eocd + 4) !== 0 || zip.readUInt16LE(eocd + 6) !== 0) {
    throw invalidArchive(file, "multi-disk ZIPs are unsupported");
  }
  const entriesOnDisk = zip.readUInt16LE(eocd + 8);
  const entryCount = zip.readUInt16LE(eocd + 10);
  const centralBytes = zip.readUInt32LE(eocd + 12);
  const centralAt = zip.readUInt32LE(eocd + 16);
  if (entryCount === 0xffff || centralBytes === 0xffffffff || centralAt === 0xffffffff) {
    throw invalidArchive(file, "ZIP64 archives are unsupported");
  }
  if (entriesOnDisk !== entryCount || entryCount > MAX_ARCHIVE_ENTRIES) {
    throw invalidArchive(file, `the archive contains more than ${MAX_ARCHIVE_ENTRIES} entries`);
  }
  if (centralAt + centralBytes > eocd) throw invalidArchive(file, "the central directory is invalid");

  const out = new Map<string, ArchiveEntry>();
  const normalized = new Set<string>();
  let total = 0;
  let at = centralAt;
  for (let i = 0; i < entryCount; i++) {
    if (at + 46 > eocd || zip.readUInt32LE(at) !== 0x02014b50) {
      throw invalidArchive(file, "the central directory is truncated");
    }
    const madeBy = zip.readUInt16LE(at + 4);
    const flags = zip.readUInt16LE(at + 8);
    const method = zip.readUInt16LE(at + 10);
    const expectedCrc = zip.readUInt32LE(at + 16);
    const compressedBytes = zip.readUInt32LE(at + 20);
    const uncompressedBytes = zip.readUInt32LE(at + 24);
    const nameBytes = zip.readUInt16LE(at + 28);
    const extraBytes = zip.readUInt16LE(at + 30);
    const commentBytes = zip.readUInt16LE(at + 32);
    const externalAttributes = zip.readUInt32LE(at + 38);
    const localOffset = zip.readUInt32LE(at + 42);
    const next = at + 46 + nameBytes + extraBytes + commentBytes;
    if (next > eocd) throw invalidArchive(file, "the central directory is truncated");
    if (flags & 0x0001) throw invalidArchive(file, "encrypted entries are unsupported");
    if (flags & ~0x080e) throw invalidArchive(file, "an entry uses unsupported ZIP flags");
    if (method !== 0 && method !== 8) {
      throw invalidArchive(file, `compression method ${method} is unsupported`);
    }
    if (
      compressedBytes === 0xffffffff ||
      uncompressedBytes === 0xffffffff ||
      localOffset === 0xffffffff
    ) {
      throw invalidArchive(file, "ZIP64 entries are unsupported");
    }
    const rawName = zip.subarray(at + 46, at + 46 + nameBytes);
    const name = checkedName(file, rawName);
    const directory = name.endsWith("/") || (externalAttributes & 0x10) !== 0;
    const unixMode = madeBy >> 8 === 3 ? (externalAttributes >>> 16) & 0xffff : 0;
    const fileType = unixMode & 0o170000;
    if (fileType === 0o120000) throw invalidArchive(file, `${name} is a symbolic link`);
    if (fileType && fileType !== 0o100000 && fileType !== 0o040000) {
      throw invalidArchive(file, `${name} is not a regular file or directory`);
    }
    const collisionPath = name.endsWith("/") ? name.slice(0, -1) : name;
    const collisionKey = collisionPath.toLocaleLowerCase("en-US").normalize("NFC");
    if (normalized.has(collisionKey)) {
      throw invalidArchive(file, `${name} duplicates or collides with another entry`);
    }
    normalized.add(collisionKey);
    if (directory || fileType === 0o040000) {
      at = next;
      continue;
    }
    if (uncompressedBytes > entryLimit) {
      throw invalidArchive(file, `${name} expands beyond ${entryLimit / 1048576} MiB`);
    }
    total += uncompressedBytes;
    if (total > totalLimit) {
      throw invalidArchive(file, `the archive expands beyond ${totalLimit / 1048576} MiB`);
    }
    const compressed = entryData(
      file,
      zip,
      localOffset,
      compressedBytes,
      rawName,
      flags,
      method
    );
    let data: Buffer;
    try {
      data = method === 0
        ? Buffer.from(compressed)
        : inflateRawSync(compressed, { maxOutputLength: Math.max(1, uncompressedBytes) });
    } catch {
      throw invalidArchive(file, `${name} cannot be decompressed safely`);
    }
    if (data.length !== uncompressedBytes || crc32(data) !== expectedCrc) {
      throw invalidArchive(file, `${name} has an invalid size or checksum`);
    }
    out.set(name, { path: name, data, bytes: data.length });
    at = next;
  }
  if (at !== centralAt + centralBytes) throw invalidArchive(file, "the central directory size is inconsistent");
  return out;
}

/** What macOS adds to a ZIP it makes: the `__MACOSX/` folder and AppleDouble `._name` files. */
function macMetadata(name: string): boolean {
  const parts = name.split("/");
  return parts[0] === "__MACOSX" || parts[parts.length - 1].startsWith("._");
}

function projectCandidate(entries: Map<string, ArchiveEntry>, archive: string): { root: string; stem: string } {
  const shallow = [...entries.keys()].filter(
    (name) => name.split("/").length <= 2 && !excluded(name)
  );
  const candidates = new Map<string, string>();
  for (const name of shallow) {
    const lower = name.toLowerCase();
    const ext = [".kicad_pro", ".kicad_pcb"].find((candidate) => lower.endsWith(candidate));
    if (!ext) continue;
    const root = path.posix.dirname(name) === "." ? "" : path.posix.dirname(name);
    const stem = path.posix.basename(name).slice(0, -ext.length);
    candidates.set(`${root}\0${stem.toLocaleLowerCase("en-US")}`, name);
  }
  let found = [...candidates.values()];
  if (found.length === 0) {
    found = shallow.filter((name) => name.toLowerCase().endsWith(".kicad_sch"));
  }
  if (found.length > 1) {
    throw new RefusalError(
      refusal(
        "several_projects",
        `${tilde(archive)} contains several possible KiCad projects, so HeyPCB cannot tell which one you mean.`,
        "Create a ZIP containing one KiCad project, then call the tool again.",
        { candidates: found.slice(0, 10) }
      )
    );
  }
  if (found.length === 1) {
    const selected = found[0];
    const ext = PROJECT_EXTS.find((candidate) => selected.toLowerCase().endsWith(candidate))!;
    return {
      root: path.posix.dirname(selected) === "." ? "" : path.posix.dirname(selected),
      stem: path.posix.basename(selected).slice(0, -ext.length),
    };
  }
  throw new RefusalError(
    refusal(
      "no_project",
      `HeyPCB found no KiCad project at the root of ${tilde(archive)} or inside one wrapper folder.`,
      "Create a ZIP containing one .kicad_pro, .kicad_pcb or .kicad_sch at its root or inside one wrapper folder."
    )
  );
}

class ArchiveWalker {
  readonly files = new Map<string, ProjectFile>();
  readonly skipped: Array<{ path: string; reason: string }> = [];
  readonly missing: Array<{ path: string; kind: string }> = [];
  readonly ignored: (rel: string) => boolean;

  constructor(
    readonly archive: string,
    readonly entries: Map<string, ArchiveEntry>,
    readonly root: string
  ) {
    const ignore = entries.get(this.full(".heypcbignore"));
    this.ignored = ignore ? ignoreMatcher(ignore.data.toString("utf8")) : () => false;
  }

  full(rel: string): string {
    return this.root ? `${this.root}/${rel}` : rel;
  }

  resolve(base: string, raw: string): string {
    const name = raw.replace(/\\/g, "/");
    if (name.startsWith("/") || /^[A-Za-z]:\//.test(name)) {
      throw unsafeEntry(this.archive, raw);
    }
    const rel = path.posix.normalize(path.posix.join(base, name));
    if (rel === ".." || rel.startsWith("../")) throw unsafeEntry(this.archive, raw);
    return rel;
  }

  add(rel: string, kind: string): string | null {
    const why = excluded(rel) ?? (this.ignored(rel) ? "heypcbignore" : null);
    if (why) {
      this.skipped.push({ path: rel, reason: why });
      return null;
    }
    if (this.files.has(rel)) return rel;
    const entry = this.entries.get(this.full(rel));
    if (!entry) {
      this.missing.push({ path: rel, kind });
      return null;
    }
    this.files.set(rel, {
      path: rel,
      abspath: `${this.archive}!/${entry.path}`,
      bytes: entry.bytes,
      sha256: createHash("sha256").update(entry.data).digest("hex"),
      kind,
      data: entry.data,
    });
    return rel;
  }
}

function addSheets(w: ArchiveWalker, rootSch: string): void {
  const queue = [rootSch];
  const seen = new Set<string>();
  while (queue.length) {
    const current = queue.shift()!;
    if (seen.has(current)) continue;
    seen.add(current);
    if (seen.size > 512) throw tooLarge(MAX_PROJECT_BYTES + 1, []);
    const added = w.add(current, "schematic");
    if (!added) continue;
    let children: string[];
    try {
      children = sheetFiles(w.files.get(added)!.data.toString("utf8"));
    } catch {
      continue;
    }
    for (const child of children) queue.push(w.resolve(path.posix.dirname(current), child));
  }
}

function addLibrary(w: ArchiveWalker, relUri: string): void {
  const rel = w.resolve("", relUri);
  const exact = w.entries.get(w.full(rel));
  if (exact) {
    w.add(rel, "symbol_library");
    if (rel.toLowerCase().endsWith(".lib")) {
      const dcm = rel.slice(0, -4) + ".dcm";
      if (w.entries.has(w.full(dcm))) w.add(dcm, "symbol_library");
    }
    return;
  }
  const prefix = w.full(rel).replace(/\/$/, "") + "/";
  const children = [...w.entries.keys()]
    .filter((name) => name.startsWith(prefix) && !name.slice(prefix.length).includes("/"))
    .sort();
  if (children.length === 0) {
    w.missing.push({ path: rel, kind: "symbol_library" });
    return;
  }
  for (const full of children) {
    const lower = full.toLowerCase();
    if (!lower.endsWith(".kicad_mod") && !lower.endsWith(".kicad_sym")) continue;
    const child = w.root ? full.slice(w.root.length + 1) : full;
    w.add(child, lower.endsWith(".kicad_mod") ? "footprint" : "symbol_library");
  }
}

function collectEntries(archive: string, archiveBytes: number, all: Map<string, ArchiveEntry>): ArchiveCollection {
  const entries = new Map([...all].filter(([name]) => !macMetadata(name)));
  const { root, stem } = projectCandidate(entries, archive);
  const w = new ArchiveWalker(archive, entries, root);
  w.add(`${stem}.kicad_pcb`, "board");
  w.add(`${stem}.kicad_pro`, "project");
  w.add(`${stem}.kicad_dru`, "rules");
  const rootSch = `${stem}.kicad_sch`;
  if (entries.has(w.full(rootSch))) addSheets(w, rootSch);
  for (const [table, kind] of [
    ["sym-lib-table", "sym_lib_table"],
    ["fp-lib-table", "fp_lib_table"],
  ] as const) {
    const rel = w.add(table, kind);
    if (!rel) continue;
    for (const [, uri] of localLibraryUris(w.files.get(rel)!.data.toString("utf8"))) addLibrary(w, uri);
  }
  const files = [...w.files.values()].sort(
    (a, b) =>
      (a.kind === "board" ? 0 : 1) - (b.kind === "board" ? 0 : 1) ||
      (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  );
  if (!files.some((entry) => entry.kind === "board" || entry.kind === "schematic")) {
    throw new RefusalError(
      refusal(
        "no_board",
        `${tilde(archive)} has no selected .kicad_pcb and no .kicad_sch to upload.`,
        "Add the project's board or root schematic to the ZIP, then call the tool again."
      )
    );
  }
  const selected = new Set(files.map((entry) => w.full(entry.path)));
  const alreadySkipped = new Set(w.skipped.map((entry) => entry.path));
  for (const name of entries.keys()) {
    if (selected.has(name)) continue;
    const inside = !root || name.startsWith(root + "/");
    const rel = inside ? (root ? name.slice(root.length + 1) : name) : name;
    if (alreadySkipped.has(rel)) continue;
    const reason = inside
      ? excluded(rel) ?? (w.ignored(rel) ? "heypcbignore" : "not_project_file")
      : "outside_project";
    w.skipped.push({ path: rel, reason });
    alreadySkipped.add(rel);
  }
  for (const name of all.keys()) if (macMetadata(name)) w.skipped.push({ path: name, reason: "macos_metadata" });
  w.skipped.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const missing = w.missing.filter(
    (entry) => !["project", "rules", "sym_lib_table", "fp_lib_table", "board"].includes(entry.kind)
  );
  const totalBytes = files.reduce((sum, entry) => sum + entry.bytes, 0);
  if (totalBytes > MAX_PROJECT_BYTES) {
    throw tooLarge(
      totalBytes,
      [...files]
        .sort((a, b) => b.bytes - a.bytes)
        .slice(0, 3)
        .map((entry) => ({ path: entry.path, bytes: entry.bytes }))
    );
  }
  return {
    archive,
    archiveBytes,
    collection: {
      root: root ? `${archive}!/${root}` : `${archive}!/`,
      stem,
      files,
      totalBytes,
      skipped: w.skipped,
      missing,
    },
  };
}

export async function collectKicadArchive(input: string, home: string = os.homedir()): Promise<ArchiveCollection> {
  const archive = path.resolve(expandHome(input.trim(), home));
  let st: import("node:fs").Stats;
  try {
    st = await fsp.stat(archive);
  } catch {
    throw new RefusalError(
      refusal("not_found", `${tilde(archive)} does not exist on this computer.`, "Check the path, then call the tool again.")
    );
  }
  if (!st.isFile() || !archive.toLowerCase().endsWith(".zip")) {
    throw invalidArchive(archive, "the path is not a .zip file");
  }
  if (st.size > MAX_ARCHIVE_BYTES) {
    throw new RefusalError(
      refusal(
        "project_archive_too_large",
        `${tilde(archive)} is ${(st.size / 1e6).toFixed(1)} MB; the local archive reader accepts at most 100 MiB.`,
        "Create a smaller project ZIP or remove unrelated files from it, then call the tool again.",
        { zipBytes: st.size }
      )
    );
  }
  const zip = await fsp.readFile(archive);
  return collectEntries(archive, zip.length, readEntries(archive, zip));
}
