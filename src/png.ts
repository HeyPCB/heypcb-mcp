/**
 * Just enough PNG to hand an agent a smaller picture than the one saved:
 * read an 8-bit, non-interlaced PNG (what kicad-cli's `pcb render` writes),
 * shrink it by a whole factor, averaging each block of pixels, and write it
 * back as RGB. node:zlib does the compression; nothing else is bundled.
 * Anything else (16-bit, palette, interlaced) reads as null, and the caller
 * says so rather than guessing.
 */
import { deflateSync, inflateSync } from "node:zlib";
import { crc32 } from "./zip.ts";

export type Image = { width: number; height: number; channels: number; data: Uint8Array };

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** The size a PNG says it is, from its header alone. */
export function pngSize(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 24 || !buf.subarray(0, 8).equals(SIGNATURE) || buf.toString("latin1", 12, 16) !== "IHDR") return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/**
 * The pixels per inch KiCad gives a PNG it draws (a board's reference
 * image), from its pHYs chunk as wxWidgets reads it: per metre, a whole
 * number of pixels per centimetre × 2.54, rounded; a unit-less one as
 * written; neither (or 1 or less), 300. Measured on pcbnew 10.0.8
 * (2026-12-19): 2835 per metre is 71, 11811 is 300, 23622 is 599, 200
 * unit-less is 200, none is 300. Null when `buf` is not a PNG.
 */
export function pngPpi(buf: Buffer): number | null {
  if (!pngSize(buf)) return null;
  let pos = 8;
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("latin1", pos + 4, pos + 8);
    if (type === "IDAT" || type === "IEND") break;
    if (type === "pHYs" && len >= 9 && pos + 17 <= buf.length) {
      const x = buf.readUInt32BE(pos + 8);
      const unit = buf[pos + 16];
      const res = unit === 1 ? Math.floor(x / 100) : x;
      if (res > 1) return unit === 1 ? Math.round(res * 2.54) : res;
      return 300;
    }
    pos += 12 + len;
  }
  return 300;
}

export function decodePng(buf: Buffer): Image | null {
  if (!pngSize(buf)) return null;
  let pos = 8;
  let width = 0;
  let height = 0;
  let channels = 0;
  const idat: Buffer[] = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("latin1", pos + 4, pos + 8);
    const body = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      const depth = body[8];
      const color = body[9];
      if (depth !== 8 || body[12] !== 0 || !(color in CHANNELS)) return null;
      channels = CHANNELS[color];
    } else if (type === "IDAT") idat.push(body);
    else if (type === "IEND") break;
    pos += 12 + len;
  }
  if (!width || !height || !channels || width * height > 64e6) return null;
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(idat));
  } catch {
    return null;
  }
  const stride = width * channels;
  if (raw.length < height * (stride + 1)) return null;
  const out = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const row = y * stride;
    const up = row - stride;
    if (f > 4) return null;
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? out[row + i - channels] : 0;
      const b = y > 0 ? out[up + i] : 0;
      const c = y > 0 && i >= channels ? out[up + i - channels] : 0;
      const v = raw[src + i];
      out[row + i] = (f === 0 ? v : f === 1 ? v + a : f === 2 ? v + b : f === 3 ? v + ((a + b) >> 1) : v + paeth(a, b, c)) & 0xff;
    }
  }
  return { width, height, channels, data: out };
}

/** Shrink by a whole `factor`, each output pixel the mean of its block, as RGB. */
export function shrink(img: Image, factor: number): Image {
  const f = Math.max(1, Math.floor(factor));
  const w = Math.max(1, Math.floor(img.width / f));
  const h = Math.max(1, Math.floor(img.height / f));
  const out = new Uint8Array(w * h * 3);
  const ch = img.channels;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let n = 0;
      for (let dy = 0; dy < f; dy++) {
        const row = (y * f + dy) * img.width * ch;
        for (let dx = 0; dx < f; dx++) {
          const i = row + (x * f + dx) * ch;
          if (ch >= 3) {
            r += img.data[i];
            g += img.data[i + 1];
            b += img.data[i + 2];
          } else {
            r += img.data[i];
            g += img.data[i];
            b += img.data[i];
          }
          n++;
        }
      }
      const o = (y * w + x) * 3;
      out[o] = Math.round(r / n);
      out[o + 1] = Math.round(g / n);
      out[o + 2] = Math.round(b / n);
    }
  }
  return { width: w, height: h, channels: 3, data: out };
}

function chunk(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])) >>> 0, 0);
  return Buffer.concat([head, body, crc]);
}

/** An RGB (or RGBA) image as a PNG, each row filtered the way that leaves the smallest bytes. */
export function encodePng(img: Image): Buffer {
  if (img.channels !== 3 && img.channels !== 4) throw new Error("encodePng takes RGB or RGBA");
  const ch = img.channels;
  const stride = img.width * ch;
  const raw = Buffer.alloc(img.height * (stride + 1));
  const cand = [Buffer.alloc(stride), Buffer.alloc(stride), Buffer.alloc(stride), Buffer.alloc(stride)];
  for (let y = 0; y < img.height; y++) {
    const row = y * stride;
    let best = 0;
    let bestScore = Infinity;
    for (let f = 0; f < 4; f++) {
      const c = cand[f];
      let score = 0;
      for (let i = 0; i < stride; i++) {
        const v = img.data[row + i];
        const a = i >= ch ? img.data[row + i - ch] : 0;
        const b = y > 0 ? img.data[row - stride + i] : 0;
        const cc = y > 0 && i >= ch ? img.data[row - stride + i - ch] : 0;
        const p = f === 0 ? v : f === 1 ? v - a : f === 2 ? v - b : v - paeth(a, b, cc);
        c[i] = p & 0xff;
        const s = c[i];
        score += s < 128 ? s : 256 - s;
      }
      if (score < bestScore) {
        bestScore = score;
        best = f;
      }
    }
    raw[y * (stride + 1)] = best === 3 ? 4 : best;
    cand[best].copy(raw, y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(img.width, 0);
  ihdr.writeUInt32BE(img.height, 4);
  ihdr[8] = 8;
  ihdr[9] = ch === 4 ? 6 : 2;
  return Buffer.concat([SIGNATURE, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw, { level: 6 })), chunk("IEND", Buffer.alloc(0))]);
}

/** A PNG no larger than `maxSide` on its longer side: itself when it already is, else shrunk; null when it cannot be read. */
export function fitPng(buf: Buffer, maxSide: number): { png: Buffer; width: number; height: number; scaled: boolean } | null {
  const size = pngSize(buf);
  if (!size) return null;
  if (Math.max(size.width, size.height) <= maxSide) return { png: buf, ...size, scaled: false };
  const img = decodePng(buf);
  if (!img) return null;
  const small = shrink(img, Math.ceil(Math.max(img.width, img.height) / maxSide));
  return { png: encodePng(small), width: small.width, height: small.height, scaled: true };
}
