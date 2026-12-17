# @heypcb/mcp

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/HeyPCB/heypcb-mcp/main/docs/images/cover-dark.png">
    <img src="https://raw.githubusercontent.com/HeyPCB/heypcb-mcp/main/docs/images/cover-light.png" width="830" alt="Brief in. Board out. On the left, the brief: build a hexapod controller with 18 standard PWM servo outputs, an external regulated 5 to 6 V servo supply, and USB-C for programming. Below it, Inky 1.0 made the schematic, parts, placement and routing, and get_board reports 65 by 48 mm, 47 parts, 87 nets, 151 of 151 connections routed, 0 DRC errors, ready to order. On the right, HeyPCB's 3D view of that board from above, with the USB-C connector J1, the two PCA9685 servo drivers U2 and U3, the STM32G0B1 microcontroller U1, the servo power terminal J2 and the 18 servo headers J3 to J20 labelled. Below, the install command: claude mcp add --transport http heypcb https://api.heypcb.ai/mcp">
  </picture>
</p>
<p align="center"><sub>Inky, HeyPCB's design agent, designed this board on heypcb.ai from that one brief: an STM32G0B1, two PCA9685 servo drivers and 18 servo headers on 65 × 48 mm, all 151 connections routed. HeyPCB's fab check says ready to order (16 checks passed, 2 warnings; DRC: 0 errors, 26 warnings). <code>build_board</code> runs the same agent.</sub></p>

HeyPCB for AI agents. Add HeyPCB to Claude Code, Codex, Cursor or Claude
Desktop and design real KiCad boards from your agent.

HeyPCB's server can do the engineering for you, or your agent can design
the board itself with HeyPCB's parts library, proven circuit blocks and
checks. Either way, your agent can look at what it built (`preview_board`),
measure it (`inspect_net`, `inspect_part`, `check_placement`) and go back
through the board's history (`list_history`, `restore_board`, `redo`).
Every tool is listed under [Tools](#tools).

## Two ways to design

| | You say | Your agent calls |
|---|---|---|
| **Let HeyPCB design it** | "Build a USB-C powered board for …" | `build_board`, `get_board`, `check_board`, `export`. HeyPCB's server does the engineering: Inky's design agent, parts, placement, routing, DRC/ERC and fab checks. |
| **Let your agent design it** | "Add an LDO and wire it to the MCU" | Parts and blocks: `search_parts`, `get_part`, `add_parts`, `add_block`, `connect`, `get_netlist`. Layout: `set_board_outline`, `set_board_rules`, `move_part`, `lock_parts`, `add_ground_pour`, `get_board_layout`. Then `check_board` until the board is fab-ready. Each finding names the call that fixes it (`fixWith`). |

### On heypcb.ai

The same board in the heypcb.ai editor, forked from its Circuit World
page: the PCB, with Inky's chat panel on the left, and one section of the
schematic, the first PCA9685 servo driver:

![The hexapod controller's PCB in the heypcb.ai editor: Inky's chat panel on the left, the 65 by 48 mm two-layer board in the middle with the STM32G0B1 U1, the PCA9685 drivers U2 and U3, USB-C J1 at the top edge, the servo power terminal J2 at the bottom and the servo headers around the edges, all routed, with ground pours; the editor's tools on the right, and 0 airwires and 26 DRC warnings in the bar below](https://raw.githubusercontent.com/HeyPCB/heypcb-mcp/main/docs/images/hexapod-pcb.png)

![One section of the hexapod controller's schematic in the heypcb.ai editor, "I/O expander 1 — PCA9685": the PCA9685PW U2 with I2C_SCL and I2C_SDA pulled up to 3V3 by R3 and R4 (4.7k), its OE pin on PWM_OE_N pulled up by R5 (10k), A0 to A5 tied to GND, decoupling C4 (100nF) and C8 (4.7uF), and LED0 to LED8 driving the PWM pins of the left legs' nine servos: the headers J4 to J11 drawn here, and J3 for L1's coxa, which has a section of its own](https://raw.githubusercontent.com/HeyPCB/heypcb-mcp/main/docs/images/hexapod-schematic.png)

### Change it by asking

From Claude Code, on a fork of the same board: the request, Claude's
`ask_inky` call, and its answer once Inky finished; the whole exchange took
4 minutes 47 seconds. Cut at the dashed lines: first Claude's reads of the
board and the checkpoint it saved, then the `wait_for_turn` calls while
Inky worked and the checks Claude made of its own:

![A Claude Code session: the request to add four M3 mounting holes to the hexapod controller, one in each corner, making the board bigger as needed and keeping the parts and routing where they are; Claude's call to heypcb's Ask Inky tool with that request in more detail; and, below a dashed line, Claude's answer: the board went from 65 by 48 to 83 by 48 mm, with a 9 mm strip added on the left and right so the USB-C port and terminal block stay at the edge; holes H1 to H4 are 3.2 mm non-plated M3 holes at (4.5, 4.5), (78.5, 4.5), (4.5, 43.5) and (78.5, 43.5); the ground fills still cover only the original area; all 47 original parts are where they were, with 753 tracks and 149 vias; 0 DRC errors, 151 of 151 connections routed, the same 26 warnings; and the fab check now reads 15 checks passed, 2 warnings, one of them new and not yet identified](https://raw.githubusercontent.com/HeyPCB/heypcb-mcp/main/docs/images/hexapod-ask-inky.png)

The board before and after, at the same scale:

![get_board_image's 3D render of the hexapod controller before and after the change, at the same scale: before, 65 by 48 mm; after, 83 by 48 mm, with every part in the same place and a bare 9 mm strip on the left and right, each with two M3 mounting holes, one in each corner](https://raw.githubusercontent.com/HeyPCB/heypcb-mcp/main/docs/images/hexapod-before-after.png)

## Quick start

HeyPCB runs the MCP server for you at `https://api.heypcb.ai/mcp` (Streamable
HTTP, OAuth sign-in in your browser). Nothing to install:

```sh
claude mcp add --transport http heypcb https://api.heypcb.ai/mcp
```

[![Add to Cursor](https://cursor.com/deeplink/mcp-install-dark.svg)](https://cursor.com/install-mcp?name=heypcb&config=eyJ1cmwiOiJodHRwczovL2FwaS5oZXlwY2IuYWkvbWNwIn0%3D)

claude.ai (as a custom connector) takes the same URL. Codex cannot sign in
to the remote server: since codex-cli 0.165 it refuses an approval page on
a different origin from the issuer. Give Codex the local server instead.
This one line adds it and signs it in with a code:

```sh
codex mcp add heypcb -- npx -y @heypcb/mcp && npx -y @heypcb/mcp login
```

### Which one do I need?

| | Remote server | Local server (this package) |
|---|:---:|:---:|
| Install | nothing | Node.js 18+ |
| All HeyPCB tools | ✅ | ✅ |
| Work on a KiCad project in its own folder, edits synced back | ❌ | ✅ `open_kicad_project` |
| Upload a copy of a KiCad project folder/ZIP, an Altium, Eagle or EasyEDA board, or Altium schematic sheets, from your disk | ✅ `import_project` (your agent runs a curl) | ✅ `upload_project` |
| Save Gerbers, BOM, CPL, STEP to a folder | ❌ | ✅ `save_export` |
| HeyPCB parts in the project's own libraries | ❌ | `install_parts` refuses until the parts-assets API exists |
| KiCad's own DRC/ERC and exports, free and offline | ❌ | ✅ `check_local`, `export_local` |

Use the remote server unless you use Codex or need one of the local tools.

## Tools

Both servers offer every tool below, with the same names; the local server
adds [its own](#the-local-server-this-package). Each tool's full description
and input schema come from the server itself, so your agent always reads the
current ones.

Seven tools run paid engine work, at what the same work costs on heypcb.ai:
`build_board`, `ask_inky`, `answer_decision`, `check_board`, `route_board`,
`place_parts` and `preview_placement` (`estimate` prices them first).
`run_board_script` is billed by engine seconds, and `easyeda_step` and
`altium_step` are billed like an Inky turn.

The data reads are priced per use, from the same balance:

| Price | Tools |
|---|---|
| 1¢ | `search_parts` (a search), `get_part` (a part), `list_blocks` (a read), `read_datasheet` (a datasheet), `read_page` (a page), `search_circuit_world` (a search), `search_library` (a search), `get_library_item` (a read), `find_part_model` (a match) |
| 2¢ | `check_stock` (a stock check), `web_search` (a search) |
| 5¢ | `find_datasheet` (a search), `get_part_model` (a file, when its link serves it) |
| 10¢ | `clone_circuit_world_board` (a copy) |

The same read again that UTC day, a refusal, a limit or a read that found
nothing costs nothing. Opening a Circuit World picture link costs 1¢, and a
3D model file 5¢. Each tool states its price in its own description, and
`GET https://api.heypcb.ai/v1/prices` lists every price. Every other tool
says it is free in its own description; the design and layout tools are
rate-limited.

<details>
<summary><b>Let HeyPCB design it</b></summary>

| Tool | What it does |
|---|---|
| `whoami` | Your HeyPCB account, plan, balance and what can run. |
| `list_projects` | Your HeyPCB boards: id, name, last update, web link. |
| `create_project` | Create an empty HeyPCB board project. |
| `build_board` | Design a whole PCB from a plain-language brief: schematic, parts, placement, routing and checks. |
| `ask_inky` | One turn of Inky, HeyPCB's design agent, on a project: a question or an edit. |
| `wait_for_turn` | Wait for a running Inky turn and return its result. |
| `stop_turn` | Stop a running Inky turn at its next step. |
| `answer_decision` | Answer a decision Inky asked for (for example approve the layout). |
| `get_board` | Board facts: layers, size, parts, nets, routed %, DRC/ERC counts, fab readiness, web link. |
| `get_board_image` | A picture of the PCB (top or bottom), a schematic page or the 3D view. |
| `check_board` | Run DRC, ERC and the placement check, the full verification, or the fab check, with findings. |
| `route_board` | Autoroute the board, or only the nets you name, and return the result. |
| `place_parts` | Re-place the board's parts. |
| `preview_placement` | Plan a re-place on a copy and show it before anything moves. |
| `apply_placement` | Land a previewed placement plan exactly, as one undoable change. |
| `export` | Gerbers, KiCad project, BOM, pick-and-place or STEP as a short-lived download link. |
| `read_design` | Read the design or a schematic/board file's text for inspection. |
| `estimate` | The price of an operation before running it. |

</details>

<details>
<summary><b>Design it yourself: parts and circuit</b></summary>

| Tool | What it does |
|---|---|
| `search_parts` | Find real, orderable parts: LCSC stock and price, verified footprints, KiCad symbols. Costs 1¢ a search. |
| `get_part` | A part's pins and facts: an LCSC part card, a KiCad symbol's pins, or a part on the board. Costs 1¢ a part (a part on your own board is free). |
| `search_library` | Searches KiCad's footprints and symbols, the HeyPCB library and HeyPCB Verified by package, name or part number. Costs 1¢ a search. |
| `get_library_item` | Reads one footprint, symbol or part as KiCad text plus its land (pads in mm) or its pin table, with its licence. Costs 1¢ a read. |
| `find_part_model` | The real 3D model HeyPCB holds for a footprint, from its pads: ranked candidates with the transform that places each and its licence. Costs 1¢ a match. |
| `get_part_model` | A short-lived download link to a model's STEP file, with its licence. Costs 5¢ a file, when its link serves it. |
| `add_parts` | Add parts to the board's design; the board places them. |
| `remove_parts` | Delete parts from the design and the board. |
| `set_part_value` | Change one part's value in place. |
| `rename_part` | Rename a designator everywhere: design, nets, schematic and board. |
| `source_parts` | Give every unsourced part an orderable LCSC part. |
| `connect` | Connect pins (REF.PIN) into named nets. |
| `disconnect` | Remove pins from every net they are on. |
| `list_blocks` | HeyPCB's proven circuit blocks (USB-C power, regulators, MCU modules…). Costs 1¢ a read. |
| `add_block` | Add a proven circuit block to the design. |
| `set_net_class` | Set a net class: width, clearance, current, impedance, differential pairs. |
| `rename_net` | Rename a net. |
| `set_no_connect` | Toggle a no-connect flag on a pin. |
| `get_netlist` | Every net with its pins, class, drivers and current grade. |
| `get_design_summary` | The design in one compact read: parts, nets, counts, unsourced parts. |
| `get_schematic` | One schematic page as text, with the page list. |
| `tidy_schematic` | Re-lay the schematic's hand-placed symbols with HeyPCB's own layout. |
| `get_capable_pins` | Which MCU pins can carry a function (UART, I2C, SPI, PWM…) and are free. |

</details>

<details>
<summary><b>Design it yourself: the board</b></summary>

| Tool | What it does |
|---|---|
| `set_board_outline` | Set the board's outline in mm (rect, rounded, circle, polygon…), with corner mounting holes. |
| `set_board_rules` | Set the copper layers, HDI, metal core or flex, thickness, colours and finish, and the design rules, e.g. JLCPCB's. |
| `move_part` | Move parts on the board: x/y, a shift, beside a pin, against an edge; a routed board keeps its routing. |
| `lock_parts` | Pin parts where they are so place_parts keeps them. |
| `unlock_parts` | Release locked parts. |
| `set_placement_rules` | Say where parts go: edges, locks, caps by a pin, signal chains, rings and grids. |
| `add_ground_pour` | Pour the GND plane once routing is finished. |
| `add_pour` | Pour copper on any net and layer, once routing is finished. |
| `remove_pour` | Take a copper pour off the board. |
| `add_keepout` | Keep an area clear of tracks, vias, pads, pours or parts. |
| `rip_up_net` | Delete a net's tracks and vias so it can be routed again. |
| `stitch_vias` | Stitch a net's pours together with a grid of vias. |
| `tune_lengths` | Match lengths of a bus or a differential pair with meanders, kept only when DRC holds. |
| `add_text` | Write text on the board (silkscreen, copper or mask). |
| `add_mounting_hole` | Put a screw hole (M2–M4) on the board. |
| `tidy_silkscreen` | Re-place every silkscreen designator beside its part, clear of pads and openings. |

</details>

<details>
<summary><b>See, measure and go back</b></summary>

| Tool | What it does |
|---|---|
| `get_board_layout` | The layout in one read: outline, layers, rules, every part's place, rotation, side and box. |
| `preview_board` | A CAD view of the board: chosen layers, highlighted nets and parts, open connections, cropped. |
| `inspect_net` | A net measured: status, copper per layer, vias, every open connection pin to pin. |
| `inspect_part` | A part measured: place, edge gaps, neighbours, open pins, the nearest cap to each supply pin. |
| `check_placement` | Grade the placement: decoupling, crystals, connectors at edges; each finding names its fix. |
| `check_routing` | Grade routed copper against pairs, matched lengths and impedance the net classes state. |
| `undo` | Undo the last change to a project. |
| `list_history` | Every change the board can go back through, and what redo can put back. |
| `restore_board` | Put the board back to any point in its history, in one guarded call. |
| `redo` | Put back changes undo or restore_board took back. |
| `save_checkpoint` | Save the whole board under a label, past the 50 changes the history keeps. |
| `delete_checkpoint` | Delete a saved checkpoint. |
| `get_guide` | The playbook for designing a board with these tools yourself. |

</details>

<details>
<summary><b>Import, stock and production</b></summary>

| Tool | What it does |
|---|---|
| `import_project` | Imports a board file from this computer as a new HeyPCB project, with its parts, nets, tracks and vias. |
| `check_stock` | Says whether this board can be built N times: stock, order quantity, price and alternates for each BOM line. Costs 2¢ a stock check. |
| `production_pack` | Builds everything needed to make this board N times as one zip, and says what is in it. |
| `search_circuit_world` | Finds published Circuit World boards that match what the user wants. Costs 1¢ a search. |
| `clone_circuit_world_board` | Copies a published Circuit World board into the user's account as a new project. Costs 10¢ a copy. |

</details>

<details>
<summary><b>Copper, scripts and the schematic</b></summary>

| Tool | What it does |
|---|---|
| `tidy_tracks` | Straightens tracks already on the board: collinear fragments become one segment, and a staircase becomes one exact 0/45/90 run when it still clears. |
| `list_board_scripts` | Lists board scripts that made a board like this one better, from HeyPCB's shared library and this account's kept scripts. |
| `run_board_script` | Runs a Python script against a scratch copy of the board and applies it only when the accept gate says the board is no worse. |
| `redraw_schematic` | Draws the schematic again from the design, then checks the netlist, updates the board and runs ERC. |

</details>

<details>
<summary><b>The product and its case</b></summary>

| Tool | What it does |
|---|---|
| `get_product_design` | Reads the board's product document and its latest build before either is changed. |
| `get_case_constraints` | Says what the enclosure needs from the board, and whether the placement already satisfies each need. |
| `set_part_height` | Records the measured height of one part, and optionally its mating plug's opening, so the case uses that height. |
| `set_product_brief` | Records what this product is and what the user decided, so later builds start from those words. |
| `generate_enclosure` | Designs and builds the case for this board, or revises the case it has, and checks it. |
| `configure_product` | Changes the product at its current revision in one save and one build. |
| `try_product_script` | Tries a build123d script part on a scratch copy of the product before it is saved. |
| `get_product_build` | Reads a product build's verdict, findings and files, or where a build that is still running is. |
| `list_product_versions` | Lists the product document's saved versions, newest first. |
| `restore_product_version` | Restores the product document to a saved version as a new revision, then builds it. |

</details>

<details>
<summary><b>Firmware</b></summary>

| Tool | What it does |
|---|---|
| `get_firmware` | Reads the board's code in one pass: files, project kind, MCU, where it is built and the last build. |
| `read_firmware_file` | Reads one file of the board's code as text, with the version a later write must name. |
| `write_firmware_file` | Writes one file of the board's code, or this board's starter PlatformIO project. |
| `get_firmware_pins` | Lists the MCU pins, buses and what the design puts on them, so firmware is written for this board. |
| `build_firmware` | Compiles the board's firmware on HeyPCB's engine and returns errors, sizes and the files it made. |
| `simulate_firmware` | Builds the board's firmware and runs it on a simulated copy of this board for a bounded time. |

Builds and simulations are free (60 an hour). RP2040, RP2350 and AVR
boards run on HeyPCB's server; STM32F0/F1/F4/F7/G0/G4/H7/L0/L4, nRF52840 and nRF52832 boards on the
engine's Renode; ESP32-C3, the classic ESP32 and the ESP32-S3 on QEMU (serial,
pins, buttons and I2C parts; no typed serial); the ESP32-C6 on QEMU as serial
output only. Another MCU is built, not simulated.
Writing code comes with paid plans; building and simulating are open to an
account exactly when the editor's Code tab offers it Build and Simulate.
When the real board is on your desk, the serial tools of this package talk
to it ([see below](#talking-to-a-board-on-a-serial-port)).

</details>

<details>
<summary><b>Datasheets, the web, EasyEDA and Altium</b></summary>

| Tool | What it does |
|---|---|
| `find_datasheet` | Finds a part's datasheet PDF on the web and returns the text of its first pages. Costs 5¢ a search. |
| `read_datasheet` | Reads the text of a datasheet PDF at a public web address. Costs 1¢ a datasheet. |
| `web_search` | Searches the web and reads the first results, for an agent whose editor holds no HeyPCB board. Costs 2¢ a search. |
| `read_page` | Reads one public web page as text. Costs 1¢ a page. |
| `easyeda_step` | One step of Inky designing inside the user's EasyEDA Pro project, for the HeyPCB for EasyEDA helper. |
| `altium_step` | One step of Inky working inside the Altium Designer session on the user's PC, for HeyPCB for Altium. |
| `altium_models` | The models this account may name in altium_step, for HeyPCB for Altium's model picker. |
| `altium_update` | Whether a newer HeyPCB for Altium app is offered to this account, and where to fetch it. |

</details>

`preview_board` shows your agent what it built. Here it highlights the
hexapod controller's I2C bus, from the STM32G0B1 to both PCA9685 drivers:

![preview_board's picture of the hexapod controller: every track dimmed, and the two I2C nets, I2C_SCL and I2C_SDA, drawn bright cyan from the STM32G0B1 U1 to the PCA9685 drivers U2 and U3 and the pull-up resistors R3 and R4](https://raw.githubusercontent.com/HeyPCB/heypcb-mcp/main/docs/images/hexapod-preview-board.png)

## The local server (this package)

`npx -y @heypcb/mcp` runs a small MCP server on your computer (stdio). It
passes every HeyPCB tool through to the remote server unchanged, with the
same names, schemas, results, progress and cancellation. It has no design
logic of its own. It adds the tools that need your files:

| Tool | What it does |
|---|---|
| `open_kicad_project` | Binds a KiCad project folder on this computer to one HeyPCB project, so every HeyPCB tool works on it and its edits land back in the folder ([see below](#working-on-a-kicad-project-in-its-own-folder)). |
| `unbind_kicad_project` | Stops syncing a folder `open_kicad_project` bound: removes `.heypcb/workspace.json` and nothing else. The KiCad files, backups and the HeyPCB project stay ([see below](#working-on-a-kicad-project-in-its-own-folder)). |
| `upload_project` | Imports a project from this computer as a new, separate HeyPCB project: a one-off copy. A KiCad project folder or existing project ZIP is collected (board, schematic hierarchy, `.kicad_pro`, `.kicad_dru`, library tables and project-local libraries, but not 3D models, backups or `.kicad_prl`). ZIPs are validated in memory and safely repacked, never extracted or sent unchanged. A board from Altium (`.PcbDoc`), Eagle (`.brd`) or EasyEDA (`.json`, `.epro`) is sent as it is, and HeyPCB converts it into a KiCad project ([see below](#uploading-a-board-from-altium-eagle-or-easyeda)). Altium schematic sheets with no board (a `.SchDoc`, or the `.PrjPcb` or folder of a project with no `.PcbDoc` here) come in as a schematic-only project, the schematic drawn over a new blank board ([see below](#uploading-altium-schematic-sheets-with-no-board)). At most 50 MB. Returns the project id and its web link. Pass `dry_run: true` to preview the files without signing in or uploading. |
| `upload_kicad_project` | The former name of `upload_project`, kept so existing setups and allow-lists keep working: the same tool. |
| `save_export` | Saves Gerbers, the KiCad project, BOM, pick-and-place (CPL) or STEP into a folder here, atomically, and returns the file's path. |
| `install_parts` | Refuses before writing until the server exposes a supported parts-assets API. |
| `check_local` | KiCad's own DRC or ERC on the project here, with `kicad-cli`: free, no network. A fast pre-check; `check_board` stays the full verification. |
| `export_local` | Gerbers (+ drill), BOM, pick-and-place or STEP from the project here, with `kicad-cli`. |
| `restore_local` | Puts back files a sync backed up before HeyPCB's changes replaced them. |
| `serial_list_ports` | The serial ports on this computer (a board's own USB serial, a USB-serial adapter), each with what it looks like and whether it is open. |
| `serial_open` | Opens a port at a baud rate (8N1, no flow control) and keeps everything the board sends from then on, up to 256 KB unread. |
| `serial_read` | What an open port sent since the last read, waiting up to N seconds for more, or until a text you name arrives. |
| `serial_write` | Sends a line (or text with no line ending) to an open port. |
| `serial_close` | Closes a port and hands back what was not read yet. |

It needs Node.js 18 or newer and nothing else. Everything it uses is bundled
into one file. `check_local` and `export_local` also need KiCad 8 or newer
installed (`kicad-cli` on `PATH`, or in KiCad's standard install folder).
The serial tools run on macOS and Linux and use the system's own `stty`.

### Preview an upload

Ask your agent to call `upload_project` with:

```json
{
  "path": "~/boards/sensor",
  "dry_run": true
}
```

The result has `dry_run: true` and `preview: { root, files, fileCount, bytes }`:
`files` lists project-relative paths and their byte sizes, and `bytes` is the
total uncompressed size. `skipped` lists excluded files with their reasons;
`missing` lists missing references and does not block the preview.

The preview uses the same project collector, `.heypcbignore`, exclusions and
collection checks as an upload. It needs no sign-in, makes no network requests
or file writes, and creates no online project or workspace binding. It describes
the files as they are now: a later upload collects them again. Omit `dry_run`
or set it to `false` to upload normally.

### Upload an existing KiCad ZIP

Pass a `.zip` made by `save_export` or another KiCad project archive directly:

```json
{
  "path": "~/Downloads/shared-project.zip",
  "dry_run": true
}
```

The project can sit at the archive root or inside one wrapper folder. The
ZIP must hold one project: if it holds several `.kicad_pro`/`.kicad_pcb`
projects, it is refused and the refusal lists them. Entries must be stored
or deflated, not encrypted, with UTF-8 names. The `__MACOSX/` folder and
`._` files that macOS adds are skipped.

A ZIP is refused if it has:

- unsafe or duplicate paths, links, or unsupported compression;
- a name over 1,024 bytes, more than 4,096 entries, or an entry over 50 MiB;
- more than 100 MiB, packed or unpacked.

The archive is inspected entirely in memory. HeyPCB never extracts it into
your folders and never uploads it unchanged: the tool follows the selected
schematic and local-library references, applies `.heypcbignore` and the normal
backup/model exclusions, then builds a fresh ZIP containing only those files.
The final upload remains limited to 50 MiB.

### 1. Sign in (once per computer)

**Option A: sign in with a code**

```sh
npx @heypcb/mcp login
```

It opens heypcb.ai/connect and shows a code; check the page shows the same
code and approve. The sign-in is stored in `~/.config/heypcb/credentials.json`
(`%APPDATA%\heypcb\credentials.json` on Windows), readable only by you. A
running server picks it up on its next call, without a restart.

**Option B: use a personal key**

Make one in **heypcb.ai → Settings → Devices & API keys** and give it to the
server as `HEYPCB_API_KEY` (examples below). A key is used instead of a
stored sign-in while it is set.

> [!TIP]
> Without either, the server still starts. Upload previews and the offline
> local tools work; tools that need sign-in explain these two ways to sign in.

### 2. Add it to your agent

#### Claude Code

```sh
claude mcp add heypcb -- npx -y @heypcb/mcp
# or with a personal key instead of `login`:
claude mcp add heypcb -e HEYPCB_API_KEY=hpcb_pk_… -- npx -y @heypcb/mcp
```

#### Cursor

[![Add to Cursor](https://cursor.com/deeplink/mcp-install-dark.svg)](https://cursor.com/install-mcp?name=heypcb&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIkBoZXlwY2IvbWNwIl19)

Or add it by hand to `.cursor/mcp.json` in your project (or `~/.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "heypcb": {
      "command": "npx",
      "args": ["-y", "@heypcb/mcp"]
    }
  }
}
```

#### Codex

In `~/.codex/config.toml`:

```toml
[mcp_servers.heypcb]
command = "npx"
args = ["-y", "@heypcb/mcp"]
# env = { HEYPCB_API_KEY = "hpcb_pk_…" }
```

#### Claude Desktop

In `claude_desktop_config.json` (Settings → Developer → Edit Config):

```json
{
  "mcpServers": {
    "heypcb": {
      "command": "npx",
      "args": ["-y", "@heypcb/mcp"],
      "env": { "HEYPCB_API_KEY": "hpcb_pk_…" }
    }
  }
}
```

### 3. Try it

Ask your agent, for example:

- "Upload my KiCad project at `~/boards/sensor` to HeyPCB and run the full check."
- "Preview and upload the KiCad project ZIP at `~/Downloads/sensor.zip`."
- "Upload my Altium board `~/altium/lamp/lamp.PcbDoc` to HeyPCB and show me its tracks."
- "Save the Gerbers and BOM for that project into `~/boards/sensor/fab`."
- "Open my KiCad project at `~/boards/sensor`, add a 3.3 V LDO and route the board."

### Working on a KiCad project in its own folder

Ask your agent to open the project (`open_kicad_project` with its folder).
The first time, the folder is uploaded as a new HeyPCB project and bound to
it in `.heypcb/workspace.json` (added to `.gitignore` when the folder is in a
git repository). From then on, every HeyPCB tool called on that project
keeps the folder in sync:

- **before a call**, a changed project is uploaded as a complete zip against its last synced revision;
- **after a call that changes the design**, the files HeyPCB changed come
  back. The old ones are copied to `.heypcb/backup/<revision>/` first, and
  the result tells your agent which files to reload in KiCad;
- **a file you save in KiCad while a call runs is never overwritten**:
  HeyPCB's version is written beside it as `<file>.heypcb-new`, and syncing
  waits until you choose (`on_conflict: "take_heypcb"` or `"keep_local"`).
  The same choice resolves an edit made on heypcb.ai and here at once;
- `install_parts` is listed and refuses before it writes anything, because
  the API does not yet serve the part files it needs.

The project stays a normal KiCad project: open it in KiCad at any time.
List files you never want uploaded in a `.heypcbignore` next to the
`.kicad_pro` (one gitignore-style pattern a line).

To stop syncing a folder, ask your agent to unbind it
(`unbind_kicad_project` with the folder and its project id). Only
`.heypcb/workspace.json` is removed: your KiCad files, `.heypcb/backup/`, any
`.heypcb-new` copies and the project on HeyPCB stay, and calls with that
project id keep working on HeyPCB without touching the folder. Opening the
folder again binds it to a new HeyPCB project. Unbinding is not
`rebind: true`, which uploads the folder as a new project and keeps syncing
it to that one, and not `restore_local`, which puts files back from a backup
and keeps the binding. It never deletes the project on HeyPCB.

### Uploading a board from Altium, Eagle or EasyEDA

Ask your agent to upload it (`upload_project` with the file or its folder).
HeyPCB's server converts the board into a KiCad project on import: nothing
is converted on your computer, and the result is a new HeyPCB project (bring
the converted KiCad project back with `save_export`, kind `kicad`). What
goes up:

| `path` | Sent |
|---|---|
| an Altium board, `.PcbDoc` | that file, as it is |
| an Altium project folder, or its `.PrjPcb`, with its board in that folder | the `.PrjPcb` and the `.PcbDoc` and `.SchDoc` files it lists, zipped. HeyPCB converts the board, and reads the sheets only onto a board with nothing on it yet. |
| an Eagle (or KiCad 3) board, `.brd` | that file, as it is |
| an EasyEDA PCB file `.json`, or an EasyEDA Pro project `.epro` (or `.epro2`) | that file, as it is |

In a folder, a KiCad project is still found first. Otherwise the folder
(then up to three levels below it, past Altium's History, `__Previews`,
Project Logs and Project Outputs folders) must hold one `.PrjPcb`, or one
board file; EasyEDA's PCB file counts there under the name EasyEDA exports
it as, `PCB_<name>.json`. Altium schematic sheets with no board go up too
(next section).

### Uploading Altium schematic sheets with no board

Ask your agent to upload the sheets (`upload_project` with a `.SchDoc`, or
with the `.PrjPcb` or folder of a project whose `.PcbDoc` is not on this
computer). HeyPCB reads the sheets' parts and connections into a new
schematic-only project: the schematic drawn over a new blank board, with no
layout from Altium. What goes up:

| `path` | Sent |
|---|---|
| a project's `.PrjPcb`, or its folder, with no `.PcbDoc` here | the `.PrjPcb`, every `.SchDoc` it lists and the sheets their sheet symbols name, zipped |
| a `.SchDoc` that a project lists (a `.PrjPcb` in its folder, in a folder beside it or in the two above) | the rest of that project's sheets with it, zipped as above |
| a `.SchDoc` no project lists | that sheet as it is, zipped with the sheets its sheet symbols name when it has any |
| a folder of `.SchDoc` files with no project | every sheet in it, read as one design |

Refused by name, with nothing sent: a sheet the design needs (one the
project lists, or one a sheet symbol names) that is not on this computer or
lies outside the folder the upload holds; a sheet of a project whose board
is here (upload the board: it brings the layout too); more than 200 sheets;
a project file HeyPCB's import would misread; and a folder with more than
5,000 folders to search (`folder_too_large`).

### Talking to a board on a serial port

HeyPCB's `build_firmware` and `simulate_firmware` build a board's firmware
and run it on a simulated copy of the board. When the real board is on your
desk, the serial tools let your agent talk to it from this computer: list
the ports, open one at the firmware's baud rate, read what the board prints,
send it a command, close it.

```text
serial_list_ports                        → /dev/cu.usbmodem14101 (usb-cdc)
serial_open  {port, baud: 115200}
serial_read  {port, seconds: 3, until: "ready"}
serial_write {port, text: "status"}
serial_read  {port, seconds: 2}
serial_close {port}
```

They run on macOS and Linux, with no extra install: the port is opened as
the terminal device it is and set up with the system's own `stty`. On
Windows, run your agent in WSL (usbipd-win attaches the board's USB device
there as `/dev/ttyACM0` or `/dev/ttyUSB0`). They need no HeyPCB sign-in, and
nothing a serial session sends or receives goes to HeyPCB. Flashing the
board is still yours: `build_firmware`'s answer says which file to flash and
how.

### Commands

```text
npx -y @heypcb/mcp          run the MCP server on stdio (what your agent runs)
     --max-spend <amount>   block potentially charged calls until server-side caps are supported
npx @heypcb/mcp login       sign in with a code (--no-browser prints the link only)
npx @heypcb/mcp logout      sign out here and end that sign-in on HeyPCB
npx @heypcb/mcp status      who this computer is signed in as
```

<details>
<summary><b>Environment variables</b></summary>

| Variable | Meaning |
|---|---|
| `HEYPCB_API_KEY` | A personal key (`hpcb_pk_…`). Used instead of a stored sign-in. |
| `HEYPCB_MCP_URL` | The remote server. Default `https://api.heypcb.ai/mcp`. |
| `HEYPCB_API_BASE` | The API host for sign-in and the local tools. Default: the MCP URL's host, and it must be that host. |
| `HEYPCB_WEB_BASE` | Where project links point. Default `https://heypcb.ai`. |
| `HEYPCB_CONFIG_DIR` | Where the sign-in is stored. |
| `HEYPCB_MCP_TIMEOUT_MS` | How long one remote call may run without progress. Default 10 minutes. |

</details>

### What it does with your computer

- **Reads** a project's files when you call `upload_project`,
  `open_kicad_project`, `check_local` or `export_local`, and before each
  HeyPCB call on a bound project: only the project's own files listed
  above (for a board from another tool, the board file, or the Altium
  project's files), minus what `.heypcbignore` names. **A bound project's files are
  uploaded to HeyPCB**, again whenever you change them. A file or link that
  leads outside the project folder stops the upload; nothing partial is sent.
  For Altium sheets, `upload_project` also reads the Altium project files
  (`.PrjPcb`) in a sheet's folder, in the two above it and in the folders
  beside its own (never beside your home folder or a disk's top), to find
  the project that lists it, and each sheet it sends, for the child sheets
  its sheet symbols name. It never looks at a network path a project names.
- **Writes**, in a bound project folder, the files HeyPCB changed (after
  backing up the old ones in `.heypcb/backup/`), `.heypcb/` itself, the
  `heypcb` libraries and lib-table entries `install_parts` adds, and
  `exports/` for `export_local`. It never writes outside the project folder
  there, never through a link that leads out of it, and never over a file
  you changed since the last sync.
- **Writes** other files only when you call `save_export`: inside your home
  folder (it creates missing folders), or into an existing folder elsewhere
  that you can write to. It never follows a link out of your home folder,
  never writes into folders that hold keys (`~/.ssh`, `~/.aws`, …), never
  overwrites a file unless you pass `overwrite: true` (not even one another
  export saved a moment before), and writes through a temp file, so an
  export never appears half-written.
- **Opens a serial port** only when you call `serial_open`, and only a
  device that names itself a serial port and is a terminal device: never a
  disk, and never a terminal session on this computer (a pseudo-terminal,
  such as the one your agent runs in). It keeps the port open for the session, until
  `serial_close` or until the server stops, and sends what it reads only to
  your agent.
- **Your sign-in** is only ever sent to the API host it was issued by, over
  https (plain http only to `localhost`). Refreshes are coordinated between
  every copy of the server running on your computer, so two agents never
  spend the same refresh token.
- **Names your agent and this computer** to HeyPCB, so a board's history
  can say "Sam, with Claude Code on Sams-MacBook-Pro": `login` sends this
  computer's name (its hostname), and every request the name your agent
  gives itself when it starts the server (Claude Code calls itself "Claude
  Code"). With a personal key, the history names neither.

If a connection drops after an edit starts, the edit may still complete.
The server then returns `write_outcome_unknown` with `inspectWith`, which
names the read to make before sending another edit. It never repeats that
write by itself. Reads are safe to retry. An operation that is still
running is picked up with its existing turn, job or handle, not started
again. A dropped connection is noticed at once. One that goes silent is
noticed after 90 seconds, since HeyPCB's server sends a sign of life at
least every 15 seconds while a call runs.

## Billing

Tools cost what the same work costs on heypcb.ai, from the same account and
wallet. `estimate` prices an operation before it runs. `whoami` shows the
balance and, from the local server, what this session has spent. The data
reads (parts, stock, datasheets, the web, Circuit World and the libraries)
cost 1¢ to 10¢ each, as [Tools](#tools) lists; a trial's free usage pays
for them first. The local tools are free.

You can set a spending cap: `--max-spend` for the whole session, or
`_meta.heypcb.maxCost` on one call. HeyPCB's server cannot enforce these
caps yet, so while any cap is set (even zero), the local server refuses
every call that might be charged and sends nothing. Free reads such as
`whoami`, `estimate` and `get_board` still work, and so do the local tools.
Without a cap, nothing changes.

The local server sends a key with each call, but that key does not stop
HeyPCB from charging twice. If a write's reply is lost, read the board back
before you send the write again; never just resend it. The session's
spending total counts only charges the server reported. If the server sent
no billing data, the total says it was not measured; it does not show zero.

## Troubleshooting

| Problem | Fix |
|---|---|
| Every tool says to sign in | Run `npx @heypcb/mcp login`, or set `HEYPCB_API_KEY`. Check with `npx @heypcb/mcp status`. |
| Claude Desktop can't find `npx` | It starts servers with a short `PATH`. Put the full path from `which npx` in `command`. |
| Codex says to sign in after `login` worked | Codex starts servers with a short environment. If you set `HEYPCB_CONFIG_DIR` or `XDG_CONFIG_HOME`, pass it on: `codex mcp add heypcb --env HEYPCB_CONFIG_DIR=… -- npx -y @heypcb/mcp`. |
| Running `npx @heypcb/mcp` in a terminal prints a hint and waits | That's expected: your agent starts the server, not you. Add it to your agent as shown above. |
| A long call stops with `remote_timeout` | It may still be running on HeyPCB. Read its state (`wait_for_turn` for a turn, `get_board` for a board) before calling it again, or raise `HEYPCB_MCP_TIMEOUT_MS`. |
| A call says the connection broke or went silent | The network dropped while it ran. Call a read again. For a write (`write_outcome_unknown`), make the read `inspectWith` names first: the write may have landed. |

## Source

The source is at https://github.com/HeyPCB/heypcb-mcp. Issues and pull
requests are welcome there; see `CONTRIBUTING.md`, and send security
reports as described in `SECURITY.md`. Every push to its `main` branch is
a release: its CI publishes the package to npm with provenance, so npm
links each version to the commit and the build that made it, and tags the
commit with a GitHub release. HeyPCB's own repository keeps a copy of the
package and merges this repository's `main` into it; a release can also
arrive from there as one commit, only on top of everything already here.

<details>
<summary><b>Development</b></summary>

The package has its own pnpm lockfile and is its own workspace root.

```sh
pnpm install --ignore-workspace --frozen-lockfile
pnpm run typecheck
pnpm run test          # node --test against a fake HeyPCB host
pnpm run build         # dist/cli.js, one bundled file
pnpm run test:smoke    # the built file over stdio
```

Releasing: merge to `main` in heypcb-mcp. Its CI publishes the next patch
version to npm, with provenance, tags the commit `v<version>` and makes the
GitHub release, with GitHub's list of the pull requests in it. For another
version, bump `version` in `package.json` and `src/version.ts` (a test holds
them equal) past the newest on npm; add a `CHANGELOG.md` section for that
version and the release opens with it. `[skip ci]` in the commit message
releases nothing.

</details>

## Changes

What each release changed is in
[CHANGELOG.md](https://github.com/HeyPCB/heypcb-mcp/blob/main/CHANGELOG.md).

## License

MIT; see `LICENSE`. The bundled packages' notices are in
`dist/THIRD-PARTY-NOTICES.txt` in the published package.
