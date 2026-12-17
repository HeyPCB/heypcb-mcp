/**
 * The serial tools (src/serial.ts): which paths are serial ports, what a
 * listing shows, the refusals (no argument coerced), and sessions against
 * REAL terminal devices — pseudo-terminal pairs python3 opens, their far ends
 * boards that stay silent until this test tells one to speak, and answer
 * each line they are sent. Silent boards matter: a port left blocking held a
 * worker thread per read and stalled this process's file reads and DNS (the
 * #3502 review), which a chatty fake board never showed.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { lookup } from "node:dns/promises";
import { promises as fsp } from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CredentialStore } from "../src/credentials.ts";
import { startServer } from "../src/server.ts";
import { callSerialTool, isSerialPath, portKind, SerialPorts, SERIAL_TOOLS } from "../src/serial.ts";
import { tmpDir } from "./helpers.ts";

const cleanups: Array<() => Promise<void> | void> = [];
after(async () => {
  for (const c of cleanups.reverse()) await c();
});

const answer = (r: Awaited<ReturnType<typeof callSerialTool>>) => r.structuredContent as Record<string, unknown>;

test("a serial port's path, and nothing else: no disk, no terminal session unless a test asks, no climbing out of /dev", () => {
  for (const p of ["/dev/cu.usbmodem14101", "/dev/cu.usbserial-0001", "/dev/tty.SLAB_USBtoUART"]) assert.ok(isSerialPath(p, "darwin"), p);
  for (const p of ["/dev/disk0", "/dev/rdisk2", "/dev/tty", "/dev/cu.", "/dev/cu.x/../disk0", "/etc/passwd", "/dev/ttyACM0", "/dev/ttys004"]) assert.ok(!isSerialPath(p, "darwin"), p);
  for (const p of ["/dev/ttyACM0", "/dev/ttyUSB1", "/dev/ttyAMA0", "/dev/ttyS0", "/dev/rfcomm0", "/dev/serial/by-id/usb-Raspberry_Pi_Pico_E6614103E7-if00"]) assert.ok(isSerialPath(p, "linux"), p);
  for (const p of ["/dev/sda", "/dev/tty", "/dev/tty0", "/dev/mem", "/dev/pts/7", "/dev/serial/by-id/../../sda", "/dev/ttyACM0\0"]) assert.ok(!isSerialPath(p, "linux"), p);
  // A pseudo-terminal is a terminal session on this computer: opened only where a test asks.
  assert.ok(isSerialPath("/dev/ttys004", "darwin", { allowPseudoTerminals: true }));
  assert.ok(isSerialPath("/dev/pts/7", "linux", { allowPseudoTerminals: true }));
  assert.ok(!isSerialPath("COM3", "win32"));
  assert.equal(portKind("cu.usbmodem14101"), "usb-cdc");
  assert.equal(portKind("ttyUSB0"), "usb-serial");
  assert.equal(portKind("cu.Bluetooth-Incoming-Port"), "bluetooth");
});

test("a listing: a Mac's call-out devices only, each with what it looks like; none is said with what to try", async () => {
  const ports = new SerialPorts({ platform: "darwin", readdir: async () => ["cu.usbmodem14101", "tty.usbmodem14101", "cu.usbserial-0001", "disk0", "cu.Bluetooth-Incoming-Port"] });
  const out = answer(await callSerialTool(ports, "serial_list_ports", {}));
  assert.equal(out.ok, true);
  assert.deepEqual(out.ports, [
    { port: "/dev/cu.Bluetooth-Incoming-Port", kind: "bluetooth", open: false },
    { port: "/dev/cu.usbmodem14101", kind: "usb-cdc", open: false },
    { port: "/dev/cu.usbserial-0001", kind: "usb-serial", open: false },
  ]);
  const none = answer(await callSerialTool(new SerialPorts({ platform: "darwin", readdir: async () => ["disk0"] }), "serial_list_ports", {}));
  assert.deepEqual(none.ports, []);
  assert.match(String(none.note), /data cable/);
});

test("refused by name: Windows, a disk, a terminal session, a port not open, a port not there", async () => {
  const win = answer(await callSerialTool(new SerialPorts({ platform: "win32" }), "serial_list_ports", {}));
  assert.equal(win.code, "serial_platform_unsupported");
  assert.match(String(win.fix), /WSL/);
  const mac = new SerialPorts({ platform: "darwin" });
  assert.equal(answer(await callSerialTool(mac, "serial_open", { port: "/dev/disk0", baud: 115200 })).code, "not_a_serial_port");
  const session = answer(await callSerialTool(mac, "serial_open", { port: "/dev/ttys004", baud: 115200 }));
  assert.equal(session.code, "not_a_serial_port");
  assert.match(String(session.error), /terminal session/);
  const ports = new SerialPorts();
  assert.equal(answer(await callSerialTool(ports, "serial_read", { port: "/dev/ttyACM9" })).code, "port_not_open");
  assert.equal(answer(await callSerialTool(ports, "serial_write", { port: "/dev/ttyACM9", text: "x" })).code, "port_not_open");
  if (process.platform === "darwin" || process.platform === "linux") {
    const gone = answer(await callSerialTool(ports, "serial_open", { port: process.platform === "darwin" ? "/dev/cu.no-such-board" : "/dev/ttyACM97", baud: 115200 }));
    assert.equal(gone.code, "port_not_found");
  }
});

test("honoured or refused, never coerced: a wait, a text and a line ending the tools do not take", async () => {
  const ports = new SerialPorts();
  const code = async (name: string, args: Record<string, unknown>) => answer(await callSerialTool(ports, name, args)).code;
  assert.equal(await code("serial_read", { port: "/dev/ttyACM0", seconds: 120 }), "invalid_arguments", "a wait past 30 s is refused, never clamped");
  assert.equal(await code("serial_read", { port: "/dev/ttyACM0", seconds: "5" }), "invalid_arguments");
  assert.equal(await code("serial_read", { port: "/dev/ttyACM0", until: "" }), "invalid_arguments");
  assert.equal(await code("serial_write", { port: "/dev/ttyACM0", text: "x", newline: "lfcr" }), "invalid_arguments", "an unknown line ending is refused, never lf");
  assert.equal(await code("serial_write", { port: "/dev/ttyACM0", text: "x".repeat(4097) }), "invalid_arguments");
  assert.equal(await code("serial_open", { port: "/dev/ttyACM0" }), "invalid_arguments");
});

/**
 * Boards on pseudo-terminals: one per argument, each silent until told. Its
 * stdin takes `say <i> <text>` (written to board i with CRLF); each line a
 * board is sent is answered `got:<line>`. Each slave's name is printed on
 * its own line.
 */
const BOARDS_PY = String.raw`
import os, pty, select, sys
n = int(sys.argv[1])
pairs = [pty.openpty() for _ in range(n)]
for m, s in pairs:
    sys.stdout.write(os.ttyname(s) + "\n")
sys.stdout.flush()
bufs = [b""] * n
masters = [m for m, _ in pairs]
while True:
    r, _, _ = select.select(masters + [sys.stdin], [], [], 30)
    if not r:
        break
    for f in r:
        if f is sys.stdin:
            line = sys.stdin.readline()
            if not line:
                sys.exit(0)
            _, i, text = line.rstrip("\n").split(" ", 2)
            os.write(masters[int(i)], text.encode() + b"\r\n")
        else:
            i = masters.index(f)
            try:
                b = os.read(f, 256)
            except OSError:
                continue
            bufs[i] += b
            while b"\n" in bufs[i]:
                ln, bufs[i] = bufs[i].split(b"\n", 1)
                os.write(f, b"got:" + ln.strip(b"\r") + b"\r\n")
`;

const python = spawnSync("python3", ["-c", "import pty, select"], { stdio: "ignore" }).status === 0;
const SKIP = !(process.platform === "darwin" || process.platform === "linux") ? "serial ports open on macOS and Linux" : !python ? "python3 (with pty) is not on this machine" : false;

/** `n` silent boards; `say(i, text)` makes board i send a line. */
async function boards(n: number): Promise<{ paths: string[]; say: (i: number, text: string) => void; proc: ChildProcess }> {
  const proc = spawn("python3", ["-c", BOARDS_PY, String(n)], { stdio: ["pipe", "pipe", "inherit"] });
  cleanups.push(() => void proc.kill());
  const paths = await new Promise<string[]>((resolve, reject) => {
    let out = "";
    proc.stdout!.on("data", (b: Buffer) => {
      out += b.toString();
      const lines = out.split("\n").filter(Boolean);
      if (lines.length >= n) resolve(lines.slice(0, n));
    });
    proc.on("exit", (code) => reject(new Error(`the boards exited ${code}`)));
  });
  return { paths, proc, say: (i, text) => void proc.stdin!.write(`say ${i} ${text}\n`) };
}

const within = async <T,>(ms: number, p: Promise<T>, what: string): Promise<T> => {
  let t: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, reject) => (t = setTimeout(() => reject(new Error(`${what} took over ${ms} ms`)), ms)))]);
  } finally {
    clearTimeout(t);
  }
};

test("a session through the MCP server with no HeyPCB configuration: open, read the boot line, write a line, read the answer, close", { skip: SKIP }, async () => {
  const b = await boards(1);
  const [port] = b.paths;
  const dir = tmpDir();
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const running = await startServer(serverSide, {
    config: null,
    configRefusal: { ok: false, code: "bad_config", error: "x", fix: "y", retryable: false },
    store: new CredentialStore(path.join(dir, "c.json")),
    serial: new SerialPorts({ allowPseudoTerminals: true }),
    log: () => {},
  });
  const client = new Client({ name: "t", version: "1" }, { capabilities: {} });
  await client.connect(clientSide);
  cleanups.push(async () => {
    await client.close();
    await running.close();
  });
  const names = (await client.listTools()).tools.map((t) => t.name);
  for (const t of SERIAL_TOOLS) assert.ok(names.includes(t.name), `${t.name} is listed`);
  const call = async (name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })).structuredContent as Record<string, unknown>;

  const opened = await call("serial_open", { port, baud: 115200 });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal((await call("serial_open", { port, baud: 115200 })).alreadyOpen, true);
  b.say(0, "boot ok");
  const boot = await call("serial_read", { port, seconds: 5, until: "boot ok" });
  assert.equal(boot.stoppedBy, "until", JSON.stringify(boot));
  assert.equal(boot.text, "boot ok", "the text ends with until; the line's end waits for the next read");
  assert.equal((await call("serial_read", { port, seconds: 0 })).text, "\r\n");

  assert.equal((await call("serial_write", { port, text: "ping" })).written, 5, "ping and its newline");
  const reply = await call("serial_read", { port, seconds: 5, until: "got:ping\r\n" });
  assert.equal(reply.stoppedBy, "until", JSON.stringify(reply));
  assert.equal(reply.text, "got:ping\r\n");

  // A line that arrives while nobody reads is kept for the next read.
  await call("serial_write", { port, text: "two", newline: "crlf" });
  await new Promise((r) => setTimeout(r, 300));
  assert.match(String((await call("serial_read", { port, seconds: 0 })).text), /got:two\r\n/);

  assert.equal((await call("serial_close", { port })).closed, true);
  assert.equal((await call("serial_read", { port })).code, "port_not_open");
});

test("silent boards hold no thread: with five ports open and quiet, this process's file reads and DNS answer at once, and each closes at once", { skip: SKIP }, async () => {
  const b = await boards(5);
  const ports = new SerialPorts({ allowPseudoTerminals: true });
  for (const p of b.paths) assert.equal(answer(await callSerialTool(ports, "serial_open", { port: p, baud: 115200 })).ok, true);
  await new Promise((r) => setTimeout(r, 200));
  await within(1_000, fsp.readFile(new URL(import.meta.url)), "a file read beside five silent ports");
  await within(1_000, lookup("localhost"), "a DNS lookup beside five silent ports");
  // A read of what is there now is answered now, not when a board speaks.
  await within(1_000, callSerialTool(ports, "serial_read", { port: b.paths[0], seconds: 0 }), "a read with nothing there");
  for (const p of b.paths) await within(1_000, callSerialTool(ports, "serial_close", { port: p }), `closing ${p}`);
});

test("closed and opened again, the board's first line reaches the new session; until ends the text it returns", { skip: SKIP }, async () => {
  const b = await boards(1);
  const [port] = b.paths;
  const ports = new SerialPorts({ allowPseudoTerminals: true });
  for (let i = 0; i < 3; i++) {
    assert.equal(answer(await within(2_000, callSerialTool(ports, "serial_open", { port, baud: 115200 }), `open ${i + 1}`)).ok, true);
    if (i < 2) await within(2_000, callSerialTool(ports, "serial_close", { port }), `close ${i + 1}`);
  }
  b.say(0, "boot ok then more");
  const first = answer(await callSerialTool(ports, "serial_read", { port, seconds: 3, until: "boot ok" }));
  assert.equal(first.text, "boot ok", "the boot line was not taken by a read left from an earlier session");
  const rest = answer(await callSerialTool(ports, "serial_read", { port, seconds: 0 }));
  assert.equal(rest.text, " then more\r\n");
  await callSerialTool(ports, "serial_close", { port });
});

test("two opens of one port at once: one port, opened once, closed once", { skip: SKIP }, async () => {
  const b = await boards(1);
  const [port] = b.paths;
  const ports = new SerialPorts({ allowPseudoTerminals: true });
  const [x, y] = await Promise.all([callSerialTool(ports, "serial_open", { port, baud: 115200 }), callSerialTool(ports, "serial_open", { port, baud: 115200 })]);
  assert.deepEqual([answer(x).ok, answer(y).ok], [true, true]);
  assert.equal([answer(x).alreadyOpen, answer(y).alreadyOpen].filter(Boolean).length, 1, "the second waited for the first and found it open");
  b.say(0, "hello");
  assert.equal(answer(await callSerialTool(ports, "serial_read", { port, seconds: 3, until: "hello" })).text, "hello", "one reader: the line is not split between two");
  assert.equal(answer(await callSerialTool(ports, "serial_close", { port })).closed, true);
  assert.equal(answer(await callSerialTool(ports, "serial_close", { port })).code, "port_not_open");
});
