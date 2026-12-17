/**
 * Serial ports on THIS computer (2026-11-19): a real board on the user's
 * desk, talked to by the agent — the ports there are, one opened at a baud
 * rate, what it sent for a few seconds, a line written to it, closed. The
 * bytes go between this process and the port only: nothing of a serial
 * session passes through HeyPCB, and no HeyPCB sign-in is needed.
 *
 * No native module: this package ships as one bundled file. A serial port on
 * macOS and Linux is a terminal device, so it is opened as a file —
 * non-blocking, never as the controlling terminal — and its line is set up by
 * the system's own `stty` naming the device's PATH (`-f` on a Mac, `-F` on
 * Linux). Never by handing stty the open descriptor as its stdin: a child's
 * stdin is made blocking, the flag is the open file's, and a blocking port
 * held one of Node's four worker threads per read until the board spoke —
 * four silent boards stalled every file read and DNS lookup of this process
 * (the #3502 review, measured). A reader polls the port from the moment it
 * opens (non-blocking reads, EAGAIN when it is quiet), so nothing the board
 * prints between two reads is lost, up to `SERIAL_BUFFER_BYTES`, the rest
 * counted. A port is closed once, after the read in flight has returned.
 * Windows has no `stty`: refused by name, with WSL's own serial devices as
 * the way.
 *
 * Only a device that names itself a serial port is opened (`isSerialPath`),
 * that resolves to one (a by-id link to an ACM device, never to a disk), and
 * that is a terminal: never a disk, and never a pseudo-terminal — those are
 * this computer's terminal sessions, the agent's own among them, whose input
 * a reader would steal (a test opens one by asking, `allowPseudoTerminals`).
 *
 * Every argument is honoured or refused, never coerced: a line ending, a
 * wait, a text the tool does not take is a named refusal.
 */
import { spawn } from "node:child_process";
import { close as fsClose, constants as FS, open as fsOpen, promises as fsp, read as fsRead, realpathSync, write as fsWrite } from "node:fs";
import path from "node:path";
import { isatty } from "node:tty";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { okResult, refusal, refusalResult, type Refusal } from "./refusal.ts";

/** What one port keeps unread; past it the oldest bytes are dropped and counted. */
export const SERIAL_BUFFER_BYTES = 256 * 1024;
/** What one read (and a close's leftover) hands back at most. */
export const SERIAL_READ_MAX_BYTES = 64 * 1024;
/** The longest one read waits. */
export const SERIAL_READ_MAX_S = 30;
/** One write's text. */
export const SERIAL_WRITE_MAX_CHARS = 4096;
/** One `until`'s text. */
export const SERIAL_UNTIL_MAX_CHARS = 200;
/** How long a write may wait for the port to take its bytes. */
const WRITE_WAIT_MS = 5_000;
/** How often the reader looks for bytes. */
const POLL_MS = 10;
const BAUD_MIN = 50;
const BAUD_MAX = 4_000_000;
/** The rates every UART driver takes, named when a rate is refused. */
const STANDARD_BAUDS = [1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600];
const NEWLINES = { lf: "\n", crlf: "\r\n", cr: "\r", none: "" } as const;
type Newline = keyof typeof NEWLINES;

const PORT_PROP = { type: "string", description: "The port's device path, as serial_list_ports gives it (e.g. /dev/cu.usbmodem14101 on a Mac, /dev/ttyACM0 on Linux)." } as const;

export const SERIAL_TOOLS: Tool[] = [
  {
    name: "serial_list_ports",
    title: "List serial ports here",
    description:
      "The serial ports on THIS computer (a board's own USB serial — RP2040, ESP32-S3/C3, STM32, an Arduino — or a USB-serial adapter: CP210x, CH340, FTDI), each with its device path, what kind it looks like, and whether this session has it open. Talk to one with serial_open, serial_read, serial_write and serial_close. Runs here: nothing passes through HeyPCB. Free.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { title: "List serial ports here", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "serial_open",
    title: "Open a serial port",
    description:
      "Open a serial port on this computer at a baud rate (8 data bits, no parity, 1 stop bit, no flow control), and keep it open for this session: from now on everything the board sends is kept (up to 256 KB unread) for serial_read. Opening the port of an Arduino-style board usually resets it, so its boot lines arrive first. A port already open here is set to the new baud rate. Runs here: nothing passes through HeyPCB. Free.",
    inputSchema: {
      type: "object",
      properties: {
        port: PORT_PROP,
        baud: { type: "integer", description: "The baud rate, e.g. 115200 (the firmware's Serial.begin / monitor_speed).", minimum: BAUD_MIN, maximum: BAUD_MAX },
      },
      required: ["port", "baud"],
      additionalProperties: false,
    },
    annotations: { title: "Open a serial port", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "serial_read",
    title: "Read from a serial port",
    description: `What an open port sent since the last read (at most 64 KB a call), waiting up to seconds for more (default 2, at most ${SERIAL_READ_MAX_S}) — or until the text named in until arrives, which ends the text returned. Returns the text (UTF-8; a byte that is not becomes U+FFFD), its byte count, why it stopped (until, time, full, gone), what is still unread, and bytes dropped while nobody read. Runs here. Free.`,
    inputSchema: {
      type: "object",
      properties: {
        port: PORT_PROP,
        seconds: { type: "number", description: `How long to wait for more, from 0 (what is there now) to ${SERIAL_READ_MAX_S}. Default 2.`, minimum: 0, maximum: SERIAL_READ_MAX_S },
        until: { type: "string", description: "Stop as soon as this text has arrived (e.g. \"ready\" or \"\\n\"); the read still ends at seconds.", minLength: 1, maxLength: SERIAL_UNTIL_MAX_CHARS },
      },
      required: ["port"],
      additionalProperties: false,
    },
    annotations: { title: "Read from a serial port", readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "serial_write",
    title: "Write to a serial port",
    description: `Send text to an open serial port, with a line ending (newline: lf, the default; crlf; cr; or none). Returns the bytes written; read the board's answer with serial_read. At most ${SERIAL_WRITE_MAX_CHARS} characters a call; a port that takes nothing for 5 s is answered with how much it took. Runs here. Free.`,
    inputSchema: {
      type: "object",
      properties: {
        port: PORT_PROP,
        text: { type: "string", description: "The characters to send (a command, e.g. \"help\").", maxLength: SERIAL_WRITE_MAX_CHARS },
        newline: { type: "string", enum: Object.keys(NEWLINES), description: "What ends it: lf (\\n, the default), crlf (\\r\\n), cr (\\r) or none." },
      },
      required: ["port", "text"],
      additionalProperties: false,
    },
    annotations: { title: "Write to a serial port", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "serial_close",
    title: "Close a serial port",
    description: "Close a serial port this session opened, and hand back what it sent that was not read yet (up to 64 KB, the rest counted). Every port closes by itself when this MCP server stops. Runs here. Free.",
    inputSchema: { type: "object", properties: { port: PORT_PROP }, required: ["port"], additionalProperties: false },
    annotations: { title: "Close a serial port", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

export const SERIAL_TOOL_NAMES = new Set(SERIAL_TOOLS.map((t) => t.name));

/** A pseudo-terminal's path: a terminal session on this computer, never a serial port of its own. */
export function isPseudoTerminal(p: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === "darwin" ? /^\/dev\/ttys\d{1,4}$/.test(p) : /^\/dev\/pts\/\d{1,5}$/.test(p);
}

/**
 * A path that names a serial port and nothing else: a Mac's call-out and
 * dial-in devices, Linux's USB, ACM, UART, Bluetooth and by-id names — and,
 * where the caller asks (a test), a pseudo-terminal.
 */
export function isSerialPath(p: string, platform: NodeJS.Platform = process.platform, opts: { allowPseudoTerminals?: boolean } = {}): boolean {
  if (p.includes("\0") || path.posix.normalize(p) !== p) return false;
  if (isPseudoTerminal(p, platform)) return opts.allowPseudoTerminals === true;
  if (platform === "darwin") return /^\/dev\/(?:cu|tty)\.[A-Za-z0-9._-]+$/.test(p);
  if (platform === "linux") {
    return (
      /^\/dev\/tty(?:ACM|USB|AMA|S|THS|XRUSB|mxc)\d{1,3}$/.test(p) ||
      /^\/dev\/rfcomm\d{1,3}$/.test(p) ||
      /^\/dev\/serial\/by-(?:id|path)\/[A-Za-z0-9:._+-]+$/.test(p)
    );
  }
  return false;
}

/** What a port's name says it is. */
export function portKind(name: string): string {
  if (/usbmodem|ttyACM/i.test(name)) return "usb-cdc";
  if (/usbserial|SLAB_USBtoUART|wchusbserial|ttyUSB|FTDI|CP210|CH34/i.test(name)) return "usb-serial";
  if (/Bluetooth|rfcomm/i.test(name)) return "bluetooth";
  if (/ttyAMA|ttyS\d|ttyTHS|ttymxc/i.test(name)) return "uart";
  return "other";
}

type Port = {
  /** The device as one key: its real path (a by-id link resolved), a Mac's dial-in twin as its call-out device. */
  key: string;
  /** The path it was opened by, as the agent names it. */
  path: string;
  fd: number;
  baud: number;
  chunks: Buffer[];
  queued: number;
  /** Bytes ever taken from the front of the queue (read or dropped): the absolute index of its first byte. */
  base: number;
  dropped: number;
  /** Why the reader stopped (the device went away, the port was closed), or null while it runs. */
  gone: string | null;
  closed: boolean;
  decoder: TextDecoder;
  timer: ReturnType<typeof setTimeout> | null;
  /** The read in flight: a close waits for it, so no read is left on the device for the next session. */
  reading: Promise<void> | null;
  waiters: Set<() => void>;
};

export type SerialDeps = {
  platform?: NodeJS.Platform;
  /** The `stty` to run (a test may point it elsewhere); default the system's. */
  stty?: string;
  readdir?: (dir: string) => Promise<string[]>;
  /** Open pseudo-terminals too: a test's virtual board. Never on for an agent. */
  allowPseudoTerminals?: boolean;
};

/** This session's open ports, by device. */
export class SerialPorts {
  private readonly ports = new Map<string, Port>();
  /** Opens in flight by device: a second open of the same device waits for the first. */
  private readonly opening = new Map<string, Promise<unknown>>();
  private readonly platform: NodeJS.Platform;
  private readonly stty: string;
  private readonly readdir: (dir: string) => Promise<string[]>;
  private readonly allowPty: boolean;

  constructor(deps: SerialDeps = {}) {
    this.platform = deps.platform ?? process.platform;
    this.stty = deps.stty ?? "stty";
    this.readdir = deps.readdir ?? ((d) => fsp.readdir(d));
    this.allowPty = deps.allowPseudoTerminals === true;
  }

  private unsupported(): Refusal | null {
    if (this.platform === "darwin" || this.platform === "linux") return null;
    return refusal(
      "serial_platform_unsupported",
      `Serial ports are opened on macOS and Linux; this computer runs ${this.platform}.`,
      "On Windows, run the agent in WSL (usbipd-win attaches the board's USB device to it as /dev/ttyACM0 or /dev/ttyUSB0), or tell the user to open the port in a serial monitor."
    );
  }

  /** The device a path names, as one key: a by-id link resolved, a Mac's tty.* twin as its cu.* device; null when it is not there. */
  private keyOf(p: string): string | null {
    let real: string;
    try {
      real = realpathSync(p);
    } catch {
      return null;
    }
    return this.platform === "darwin" ? real.replace(/^\/dev\/tty\.(?=[^/]+$)/, "/dev/cu.") : real;
  }

  /** An open port by any name of its device. */
  private find(p: string): Port | null {
    for (const port of this.ports.values()) if (port.path === p) return port;
    const key = this.keyOf(p);
    return key ? (this.ports.get(key) ?? null) : null;
  }

  async list(): Promise<Record<string, unknown>> {
    const no = this.unsupported();
    if (no) throw no;
    const found = new Map<string, { port: string; kind: string; name?: string }>();
    if (this.platform === "darwin") {
      // The call-out device (cu.*): the dial-in twin (tty.*) waits for carrier on open.
      for (const n of (await this.readdir("/dev").catch(() => [])).filter((n) => n.startsWith("cu.")).sort()) found.set(`/dev/${n}`, { port: `/dev/${n}`, kind: portKind(n) });
    } else {
      for (const n of (await this.readdir("/dev").catch(() => [])).filter((n) => /^(?:ttyACM|ttyUSB|ttyAMA|ttyTHS|ttyXRUSB|rfcomm)\d+$/.test(n)).sort()) {
        found.set(`/dev/${n}`, { port: `/dev/${n}`, kind: portKind(n) });
      }
      // A USB device's own name, where udev gave it one (by-id links to ../../ttyACM0).
      for (const n of await this.readdir("/dev/serial/by-id").catch(() => [] as string[])) {
        const target = await fsp.realpath(`/dev/serial/by-id/${n}`).catch(() => null);
        if (target && found.has(target)) found.set(target, { ...found.get(target)!, name: n });
      }
    }
    const ports = [...found.values()].map((p) => {
      const open = this.ports.get(p.port);
      return { ...p, open: !!open && !open.gone, ...(open && !open.gone ? { baud: open.baud, openedAs: open.path } : {}) };
    });
    return {
      ports,
      ...(ports.length
        ? {}
        : { note: this.platform === "darwin" ? "No /dev/cu.* port: plug the board in with a data cable (a charge-only cable shows no port), or install its USB-serial adapter's driver." : "No serial device: plug the board in with a data cable; the user may need to be in the dialout (or uucp) group to open it." }),
    };
  }

  async open(p: string, baud: number): Promise<Record<string, unknown>> {
    const no = this.unsupported();
    if (no) throw no;
    if (isPseudoTerminal(p, this.platform) && !this.allowPty) {
      throw refusal("not_a_serial_port", `${p} is a pseudo-terminal: a terminal session on this computer, not a serial port.`, "Pass a port serial_list_ports lists (a board's /dev/cu.* or /dev/ttyACM* device).");
    }
    if (!isSerialPath(p, this.platform, { allowPseudoTerminals: this.allowPty })) {
      throw refusal("not_a_serial_port", `${p} is not a serial port's device path.`, "Pass a port serial_list_ports lists (e.g. /dev/cu.usbmodem14101 or /dev/ttyACM0).");
    }
    if (!Number.isInteger(baud) || baud < BAUD_MIN || baud > BAUD_MAX) throw refusal("bad_baud", `baud ${baud} is not a whole number from ${BAUD_MIN} to ${BAUD_MAX}.`, "Pass the firmware's own rate, e.g. 115200.");
    const key = this.keyOf(p);
    if (!key) throw refusal("port_not_found", `${p} is not there (unplugged, or another name).`, "Call serial_list_ports for the ports there are now.");
    // A by-id link (or any name) must lead to a serial device, never to a disk.
    if (key !== p && !isSerialPath(key, this.platform, { allowPseudoTerminals: this.allowPty }) && !(this.platform === "darwin" && /^\/dev\/cu\./.test(key))) {
      throw refusal("not_a_serial_port", `${p} leads to ${key}, which is not a serial port.`, "Pass a port serial_list_ports lists.");
    }
    // One open of a device at a time: a second waits for the first, then finds the port open.
    const before = this.opening.get(key);
    const run = (before ?? Promise.resolve()).catch(() => undefined).then(() => this.openNow(p, key, baud));
    this.opening.set(key, run);
    try {
      return await run;
    } finally {
      if (this.opening.get(key) === run) this.opening.delete(key);
    }
  }

  private async openNow(p: string, key: string, baud: number): Promise<Record<string, unknown>> {
    const have = this.ports.get(key);
    if (have && !have.gone) {
      if (have.baud !== baud) {
        await this.configure(have.path, baud);
        have.baud = baud;
      }
      return { port: p, baud, open: true, alreadyOpen: true, ...(have.path !== p ? { openedAs: have.path } : {}), unread: have.queued };
    }
    if (have) await this.forget(have, "closed");
    const st = await fsp.stat(p).catch((e: NodeJS.ErrnoException) => {
      throw refusal(e.code === "ENOENT" ? "port_not_found" : "port_unreadable", e.code === "ENOENT" ? `${p} is not there (unplugged, or another name).` : `${p} could not be read: ${e.message}`, "Call serial_list_ports for the ports there are now.");
    });
    if (!st.isCharacterDevice()) throw refusal("not_a_serial_port", `${p} is not a device.`, "Pass a port serial_list_ports lists.");
    let fd: number;
    try {
      // A raw descriptor, this session's until serial_close (a FileHandle would be closed by the collector).
      fd = await openFd(p, FS.O_RDWR | FS.O_NOCTTY | FS.O_NONBLOCK);
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e.code === "EBUSY") throw refusal("port_busy", `${p} is open in another program (a serial monitor, an IDE, a flasher).`, "Tell the user to close the other program's connection to the port, then call serial_open again.", { retryable: true });
      if (e.code === "EACCES" || e.code === "EPERM") {
        throw refusal("port_permission", `This user may not open ${p}.`, this.platform === "linux" ? "Tell the user to add themselves to the port's group (dialout, or uucp) and log in again." : "Tell the user to allow this terminal access to the device, or close what holds it.");
      }
      throw refusal("port_open_failed", `${p} could not be opened: ${e.message}`, "Call serial_list_ports; if the port is there, unplug the board and plug it in again.");
    }
    if (!isatty(fd)) {
      await closeFd(fd);
      throw refusal("not_a_serial_port", `${p} is not a terminal device, so it is not a serial port.`, "Pass a port serial_list_ports lists.");
    }
    try {
      await this.configure(p, baud);
    } catch (err) {
      await closeFd(fd);
      throw err;
    }
    const port: Port = { key, path: p, fd, baud, chunks: [], queued: 0, base: 0, dropped: 0, gone: null, closed: false, decoder: new TextDecoder("utf-8"), timer: null, reading: null, waiters: new Set() };
    this.ports.set(key, port);
    this.poll(port);
    return { port: p, baud, open: true, settings: "8N1, raw, no flow control" };
  }

  /**
   * The line settings, by the system's own stty naming the device's path —
   * never the open descriptor as its stdin, which a child's spawn makes
   * blocking for this process too. The settings hold while this session's
   * descriptor keeps the device open.
   */
  private configure(p: string, baud: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.stty, [this.platform === "darwin" ? "-f" : "-F", p, String(baud), "raw", "-echo", "clocal", "cs8", "-cstopb", "-parenb", "-crtscts"], { stdio: ["ignore", "ignore", "pipe"] });
      let err = "";
      child.stderr?.on("data", (b: Buffer) => (err += b.toString("utf8")));
      child.on("error", (e) => reject(refusal("stty_missing", `The system's stty could not run (${e.message}), so the port's line could not be set up.`, "Tell the user this computer needs stty (part of every macOS and Linux) on the PATH.")));
      child.on("close", (code) => {
        if (code === 0) return resolve();
        const said = err.trim().slice(0, 200) || `stty exited ${code}`;
        // A rate no driver takes is the rate's fault; anything else is the port's (an I/O error, a device that refuses the call).
        if (!STANDARD_BAUDS.includes(baud) && /speed|baud|invalid argument/i.test(said)) {
          reject(refusal("bad_baud", `${p} did not take ${baud} baud: ${said}.`, `Use a standard rate: ${STANDARD_BAUDS.slice(3).join(", ")}.`));
        } else {
          reject(refusal("port_setup_failed", `${p} did not take its line settings (${baud} baud, 8N1): ${said}.`, "Call serial_list_ports: it may not be the board's port (a UART with nothing behind it fails so). Unplug the board and plug it in again, or choose another port."));
        }
      });
    });
  }

  /** The reader: non-blocking reads until the port is quiet, then again in POLL_MS; one read in flight at a time. */
  private poll(port: Port): void {
    const buf = Buffer.alloc(16 * 1024);
    const once = async () => {
      for (;;) {
        let n: number;
        try {
          n = await readFd(port.fd, buf);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === "EAGAIN" || code === "EWOULDBLOCK" || code === "EINTR") return;
          port.gone ??= code === "EIO" || code === "ENXIO" ? "the device went away (unplugged, or the board reset its USB)" : `reading failed: ${(err as Error).message}`;
          return;
        }
        if (n <= 0) return;
        this.keep(port, Buffer.from(buf.subarray(0, n)));
        if (n < buf.length) return;
      }
    };
    const tick = () => {
      port.timer = null;
      if (port.closed || port.gone) return;
      port.reading = once().finally(() => {
        port.reading = null;
        for (const w of port.waiters) w();
        if (!port.closed && !port.gone) port.timer = setTimeout(tick, POLL_MS);
      });
    };
    port.timer = setTimeout(tick, 0);
  }

  private keep(port: Port, chunk: Buffer): void {
    port.chunks.push(chunk);
    port.queued += chunk.length;
    while (port.queued > SERIAL_BUFFER_BYTES && port.chunks.length) {
      const over = port.queued - SERIAL_BUFFER_BYTES;
      const first = port.chunks[0];
      const cut = Math.min(first.length, over);
      if (cut === first.length) port.chunks.shift();
      else port.chunks[0] = first.subarray(cut);
      port.queued -= cut;
      port.base += cut;
      port.dropped += cut;
    }
  }

  /** The unread bytes from `from` (an index into the queue) to its end, as one buffer. */
  private slice(port: Port, from: number): Buffer {
    const parts: Buffer[] = [];
    let at = 0;
    for (const c of port.chunks) {
      if (at + c.length > from) parts.push(at >= from ? c : c.subarray(from - at));
      at += c.length;
    }
    return Buffer.concat(parts);
  }

  private take(port: Port, max: number): Buffer {
    const out: Buffer[] = [];
    let got = 0;
    while (port.chunks.length && got < max) {
      const c = port.chunks[0];
      if (got + c.length <= max) {
        out.push(c);
        got += c.length;
        port.chunks.shift();
      } else {
        out.push(c.subarray(0, max - got));
        port.chunks[0] = c.subarray(max - got);
        got = max;
      }
    }
    port.queued -= got;
    port.base += got;
    return Buffer.concat(out, got);
  }

  private held(p: string): Port {
    const port = this.find(p);
    if (!port) throw refusal("port_not_open", `${p} is not open in this session.`, `Call serial_open with {"port": "${p}", "baud": 115200} (the firmware's rate) first.`);
    return port;
  }

  async read(p: string, seconds: number, until: string | null, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const port = this.held(p);
    const deadline = Date.now() + seconds * 1000;
    const needle = until === null ? null : Buffer.from(until, "utf8");
    // Where the search for `until` goes on from, as an absolute byte index: only new bytes are searched each time.
    let searched = port.base;
    let end = -1;
    let stopped: "until" | "time" | "gone" | "full" | "cancelled" = "time";
    for (;;) {
      if (needle) {
        const from = Math.max(0, searched - port.base - (needle.length - 1));
        const at = this.slice(port, from).indexOf(needle);
        if (at >= 0) {
          end = from + at + needle.length;
          stopped = end <= SERIAL_READ_MAX_BYTES ? "until" : "full";
          break;
        }
        searched = port.base + port.queued;
      }
      if (port.queued >= SERIAL_READ_MAX_BYTES) {
        stopped = "full";
        break;
      }
      if (port.gone) {
        stopped = "gone";
        break;
      }
      if (signal?.aborted) {
        stopped = "cancelled";
        break;
      }
      const left = deadline - Date.now();
      if (left <= 0) break;
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(t);
          port.waiters.delete(done);
          resolve();
        };
        const t = setTimeout(done, Math.min(left, 250));
        port.waiters.add(done);
      });
    }
    // An until that arrived is the end of the text handed back; what follows it waits for the next read.
    const bytes = this.take(port, stopped === "until" ? end : SERIAL_READ_MAX_BYTES);
    const text = port.decoder.decode(bytes, { stream: true });
    const dropped = port.dropped;
    port.dropped = 0;
    const out: Record<string, unknown> = {
      port: p,
      text,
      bytes: bytes.length,
      stoppedBy: stopped,
      ...(port.queued ? { more: port.queued } : {}),
      ...(stopped === "full" && needle ? { note: "The unread text is longer than one read: read again for the rest (until was not reached in this text)." } : {}),
      ...(dropped ? { droppedBytes: dropped, dropNote: `${dropped} bytes arrived while nobody read and were dropped (a port keeps ${SERIAL_BUFFER_BYTES / 1024} KB unread): read more often.` } : {}),
      open: !port.gone,
    };
    if (port.gone) {
      out.closed = port.gone;
      await this.forget(port, port.gone);
    }
    return out;
  }

  async write(p: string, text: string, newline: Newline, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const port = this.held(p);
    if (port.gone) {
      const why = port.gone;
      await this.forget(port, why);
      throw refusal("port_gone", `${p} is no longer there: ${why}.`, "Call serial_list_ports, then serial_open the port again.");
    }
    const data = Buffer.from(text + NEWLINES[newline], "utf8");
    let at = 0;
    const until = Date.now() + WRITE_WAIT_MS;
    while (at < data.length) {
      try {
        at += await writeFd(port.fd, data, at);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "EAGAIN" && code !== "EWOULDBLOCK" && code !== "EINTR") {
          throw refusal("write_failed", `Writing to ${p} failed after ${at} of ${data.length} bytes: ${(err as Error).message}.`, "Call serial_read to see what the board did, then serial_write again.", { written: at });
        }
        if (signal?.aborted || Date.now() >= until) {
          throw refusal("write_stalled", `${p} took ${at} of ${data.length} bytes and then nothing for ${WRITE_WAIT_MS / 1000} s: the board is not reading its input.`, "Call serial_read to see what the board is doing; send the rest only when it reads again.", { written: at });
        }
        await new Promise((r) => setTimeout(r, POLL_MS));
      }
    }
    return { port: p, written: data.length };
  }

  async close(p: string): Promise<Record<string, unknown>> {
    const port = this.held(p);
    const left = this.take(port, SERIAL_READ_MAX_BYTES);
    const notShown = port.queued;
    const text = port.decoder.decode(left);
    await this.forget(port, "closed");
    return { port: p, closed: true, ...(left.length ? { unread: text, unreadBytes: left.length } : {}), ...(notShown ? { unreadNotShown: notShown } : {}) };
  }

  /** Every port this session opened, closed (the server is stopping). */
  async closeAll(): Promise<void> {
    await Promise.all([...this.ports.values()].map((port) => this.forget(port, "closed")));
  }

  /** A port closed once: its reader stopped, the read in flight let return, then its descriptor closed. */
  private async forget(port: Port, why: string): Promise<void> {
    if (port.closed) return;
    port.closed = true;
    port.gone ??= why;
    if (port.timer) clearTimeout(port.timer);
    port.timer = null;
    for (const w of port.waiters) w();
    if (this.ports.get(port.key) === port) this.ports.delete(port.key);
    // Non-blocking, so the read in flight returns at once (EAGAIN): closing under it would leave it on the device.
    await port.reading?.catch(() => undefined);
    await closeFd(port.fd);
  }
}

/* A raw descriptor's own calls: non-blocking, so a read with nothing there is EAGAIN at once. */
const openFd = (p: string, flags: number) => new Promise<number>((resolve, reject) => fsOpen(p, flags, (err, fd) => (err ? reject(err) : resolve(fd))));
const readFd = (fd: number, buf: Buffer) => new Promise<number>((resolve, reject) => fsRead(fd, buf, 0, buf.length, null, (err, n) => (err ? reject(err) : resolve(n))));
const writeFd = (fd: number, data: Buffer, at: number) =>
  new Promise<number>((resolve, reject) => fsWrite(fd, data, at, data.length - at, null, (err, n) => (err ? reject(err) : resolve(n))));
const closeFd = (fd: number) => new Promise<void>((resolve) => fsClose(fd, () => resolve()));

/** An argument the tool does not take, refused by name with the rule it broke. */
const badArgument = (error: string, fix: string): Refusal => refusal("invalid_arguments", error, fix);

/** One of the serial tools, as an MCP result: its answer, or its refusal. Every argument checked here: the handler does not read the schema. */
export async function callSerialTool(ports: SerialPorts, name: string, args: Record<string, unknown> | undefined, signal?: AbortSignal): Promise<CallToolResult> {
  const a = args ?? {};
  const port = typeof a.port === "string" && a.port ? a.port : null;
  try {
    switch (name) {
      case "serial_list_ports":
        return okResult(await ports.list());
      case "serial_open":
        if (!port || typeof a.baud !== "number") return refusalResult(badArgument("serial_open needs port (a path) and baud (a number).", "Call serial_list_ports for the port, then serial_open with it and the firmware's baud rate, e.g. 115200."));
        return okResult(await ports.open(port, a.baud));
      case "serial_read": {
        if (!port) return refusalResult(badArgument("serial_read needs port.", "Pass the port serial_open opened."));
        if (a.seconds !== undefined && (typeof a.seconds !== "number" || !Number.isFinite(a.seconds) || a.seconds < 0 || a.seconds > SERIAL_READ_MAX_S)) {
          return refusalResult(badArgument(`seconds must be a number from 0 to ${SERIAL_READ_MAX_S}.`, `Pass seconds between 0 and ${SERIAL_READ_MAX_S}, and read again for longer.`));
        }
        if (a.until !== undefined && (typeof a.until !== "string" || !a.until || a.until.length > SERIAL_UNTIL_MAX_CHARS)) {
          return refusalResult(badArgument(`until must be text of 1 to ${SERIAL_UNTIL_MAX_CHARS} characters.`, "Pass the text to wait for, or leave until out."));
        }
        return okResult(await ports.read(port, typeof a.seconds === "number" ? a.seconds : 2, typeof a.until === "string" ? a.until : null, signal));
      }
      case "serial_write": {
        if (!port || typeof a.text !== "string") return refusalResult(badArgument("serial_write needs port and text.", "Pass the port serial_open opened and the text to send."));
        if (a.text.length > SERIAL_WRITE_MAX_CHARS) return refusalResult(badArgument(`text is ${a.text.length} characters; one write takes at most ${SERIAL_WRITE_MAX_CHARS}.`, "Send it in several writes."));
        if (a.newline !== undefined && !(typeof a.newline === "string" && a.newline in NEWLINES)) {
          return refusalResult(badArgument(`newline ${JSON.stringify(a.newline)} is not one of ${Object.keys(NEWLINES).join(", ")}.`, "Pass lf, crlf, cr or none."));
        }
        return okResult(await ports.write(port, a.text, (a.newline as Newline | undefined) ?? "lf", signal));
      }
      case "serial_close":
        if (!port) return refusalResult(badArgument("serial_close needs port.", "Pass the port serial_open opened."));
        return okResult(await ports.close(port));
    }
  } catch (err) {
    if (err && typeof err === "object" && (err as Refusal).ok === false && typeof (err as Refusal).code === "string") return refusalResult(err as Refusal);
    return refusalResult(refusal("serial_failed", `The serial port call failed: ${err instanceof Error ? err.message : String(err)}`, "Call serial_list_ports, then try again."));
  }
  return refusalResult(refusal("unknown_tool", `${name} is not a serial tool.`, "Call serial_list_ports."));
}
