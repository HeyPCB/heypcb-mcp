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

## Choose your design tools

The agent chooses how to design, edit and route the board. It can use native
KiCad, Python, another toolchain or any combination. A saved KiCad project
is enough to run the local checks below. No HeyPCB account or project
upload is needed. Detailed workflow examples are available on request in
the `heypcb_workflows` prompt.

### Verify one design or compare alternatives

Give `verify_design_contract` a saved project and requirements independent
of the design under test. For example, check a clock board with these arguments.

```json
{
  "path": "~/boards/clock",
  "requiredParts": [
    {"ref":"R3","value":"56k","pads":[{"pad":"1","net":"/RATE"},{"pad":"2","net":"/TIMING"}]}
  ],
  "limits": {
    "widthMm":58,"heightMm":42,"maxVias":0,"minTrackWidthMm":0.35,
    "trackLayers":["F.Cu"],"maxOverlapMm":0,"maxWarnings":0
  }
}
```

The check uses the saved checklist too, when present. A caller cannot remove
its requirements by submitting a subset. It runs KiCad ERC, schematic
parity and DRC on both stored and refilled copper. Limit checks cover the
estimated outline box (default tolerance 0.01 mm), track layers, minimum
width, vias, overlap, unique length (`maxLengthMm`) and warnings. A symbol
requirement checks root-sheet library IDs. A missing symbol on the root
sheet remains unverified. Set `simulation` to the arguments of
`simulate_circuit_local` without `path` for a nominal performance check.

Read `passed` separately from `ok`. A measured failure returns false.
Missing evidence returns null, including when there are no independent
criteria or when saved performance targets have no simulation. Check
`automatedPassed`, `pending` and `manual` for the distinction. Free-text
instructions stay with the reviewer. Review warnings, project rule exclusions,
placement and physical fit before fabrication.

For `compare_designs`, replace `path` with `"paths":["~/boards/a","~/boards/b"]`.
Supply two to five different projects. The first is the baseline for deltas.
Inspect each candidate's results and refusals. Compare like requirements and
project rules. A shorter trace can still be a poor choice electrically.

For fast geometry measurements, `evaluate_routing_quality` takes `path`,
optional exact `nets`, `offset` and `limit`. Totals cover the whole selection.
It measures repeated collinear track length once per net and layer when
calculating unique length, even for different widths. Arcs are sampled.
Bends count two straight segments meeting at their endpoints in different
directions. Plane geometry and electrical performance need separate checks.

### Simulate tolerances

Use the same arguments as `simulate_circuit_local`, with
`"tolerances":[{"ref":"C3","percent":20}]`. For one to three automatic
R, C or L bindings, `simulate_tolerances` runs nominal and every combination
of minimum and maximum values. Each corner runs locally with fresh inputs.
No files in the design are edited. Add `"retryStepsMs":[0.125,0.1,0.2]`
to retry incomplete traces at explicit step sizes. A completed run that
misses a target remains a failure. Inspect `complete`, each attempt and
the model warnings. Check the step count and allow enough client time for
multiple simulations. Endpoint sampling can miss interior extrema.

### Search for a fitted part or 3D model

Call `lookup_board_part` with `{"path":"~/boards/clock","ref":"U1","kind":"model"}`
to preview the unrotated pad geometry for HeyPCB's `find_part_model` API.
Use `"kind":"part"` for `search_parts`, which uses the MPN or fitted value.
An explicit `query` can provide a more precise value and package. Preview
is local and free. Unsupported pad shapes need measured boxes supplied
directly to `find_part_model`.

Inspect the outgoing arguments first. Only with permission for the
transfer and charge, repeat the same call with `sendRevision` set to
the preview's `revision`. This sends one displayed query to HeyPCB.
It does not send the project or sync the folder. Normal API sign-in,
pricing and spending controls apply. Check the returned candidates,
geometry, transform and licence. A separate `get_part_model` call
with the selected key and SHA-256 obtains a short-lived STEP link.
Downloading the model can incur a separate charge.

## Design with native KiCad and HeyPCB

Install the [local server](#the-local-server-this-package) and choose the
`design_with_kicad` prompt with a brief and optional project path. In Codex
or any client without a prompt picker, ask directly.

> Keep my motor controller in KiCad. Use Python for layout. Check that U1
> is still fitted and pad 9 is on VM. Show me the board and review it with
> HeyPCB before I order.

Save the files in KiCad first. Your agent can call `review_kicad_project`
before and after an edit with the same expectations.

```json
{
  "path": "~/boards/motor",
  "requiredParts": [
    { "ref": "U1", "value": "DRV8316RRGFR", "pads": [{ "pad": "9", "net": "VM" }] }
  ]
}
```

Use the exact board net name, including a sheet prefix if present. You can
also require an exact `footprint` library ID. An absent, duplicated, unfitted
or BOM-excluded required part fails the review even when KiCad finds no
open connections. With neither a saved nor a supplied list, `requirements.passed` is null.
The tool compares the saved fields only. It cannot prove that a part is
genuine, that every requirement was supplied or that the circuit will work.

The review runs KiCad with zone refill, schematic parity and ERC, compares
prior reports, and lists footprints without model references. It needs a
board, a root schematic and kicad-cli with refill and parity support. It
stores reports under `.heypcb/checks` and leaves the CAD files alone.
`localPassed` covers local checks only. Inspect warnings and the render.

`hosted.next` suggests separate calls. Nothing is uploaded or billed by
the review. With your permission, `open_kicad_project` uploads and binds
the project. Subsequent project calls sync files. The suggested stock
check uses one board unless you pass a different `quantity`. Use HeyPCB for parts,
placement, routing and sourcing, then run `check_board` with `verify` and
`fab`. Hosted calls can cost money. Recheck locally after a sync and
resolve any missing checks or fabrication blockers before ordering.

### From an independent brief to a local test

Start with a dedicated folder. `save_design_intent` writes a versioned checklist
to `.heypcb/design-intent.json`. A call with just `path` reads it. To replace
it, send the complete `intent` with `expectedRevision` from that read. Keep one
design per folder. Review checks the saved references, values, footprints
and pad nets automatically, even if you add checks for the current turn.
Mechanical constraints remain instructions for review. Simulation limits
are checked separately when you run the simulator.

For example, save this divider before creating either CAD file.

```json
{
  "path": "~/boards/divider",
  "intent": {
    "brief": "Divide 5 V in half at a high-impedance output.",
    "requiredParts": [
      {"ref":"J1","symbol":"Connector_Generic:Conn_01x03","value":"IN GND OUT","footprint":"Connector_PinHeader_2.54mm:PinHeader_1x03_P2.54mm_Vertical","pads":[{"pad":"1","net":"VIN"},{"pad":"2","net":"GND"},{"pad":"3","net":"/OUT"}]},
      {"ref":"R1","symbol":"Device:R","value":"10k","footprint":"Resistor_SMD:R_0603_1608Metric","pads":[{"pad":"1","net":"VIN"},{"pad":"2","net":"/OUT"}]},
      {"ref":"R2","symbol":"Device:R","value":"10k","footprint":"Resistor_SMD:R_0603_1608Metric","pads":[{"pad":"1","net":"/OUT"},{"pad":"2","net":"GND"}]}
    ],
    "performance": [{"net":"/OUT","metric":"meanV","fromMs":2,"min":2.49,"max":2.51}]
  }
}
```

Call `create_schematic_local` with the same path and `name: "Divider"`.
It creates a new KiCad 10 project and a single editable, label-wired sheet
in an empty folder or one containing only `.heypcb`. It accepts up to 64
single-unit symbols. Supply `parts` explicitly or include the full symbol,
footprint and pin map in the saved list. Use a leading slash for root-sheet
labels, plain names for global nets, and `~` for an intentional no-connect.
List actual external supplies in `powerNets` only when ERC needs a power
flag. KiCad exports the netlist for pin-by-pin comparison before saving.
Inspect the sheet for visual readability. The tool creates no PCB.
For nonstandard library installations, set `KICAD10_SYMBOL_DIR` and
`KICAD10_FOOTPRINT_DIR` in the server environment.

Run `simulate_circuit_local` with the following arguments.

```json
{
  "path":"~/boards/divider","ground":"GND","supplies":[{"net":"VIN","volts":5,"riseMs":1}],
  "devices":[{"ref":"J1","kind":"omit","reason":"External connection represented by the voltage source"}],
  "probes":["/OUT"],"stopMs":10
}
```

Simulation needs a standalone KiCad sheet and ngspice on PATH or at
`HEYPCB_NGSPICE`. It exports connectivity with KiCad in a temporary folder,
interprets ordinary numbered two-pin R, C and L parts with positive values,
and requires explicit bindings for other devices. Use literal values and
net names. Supply `kind: "link"` with `closed`, `"switch"` with `closeMs` and
`openMs`, or `"diode"` with the anode and cathode pin numbers. External
subcircuits are opt-in. Set `HEYPCB_SPICE_MODELS` to an absolute, separate
directory of trusted, reviewed simulator libraries. Keep untrusted project
files out of it. A subcircuit binding takes `ref`, `kind: "subcircuit"`,
`modelFile` (a simple .lib, .cir or .mod filename), `name` and `pins` in
the model's port order. Check the vendor model and package pinout.
The tool never runs a project-supplied control script. Use standalone
libraries without nested includes. It runs a transient for up to 60 s of
simulated time with a 60 s process limit. Its response includes model
hashes, omissions, warnings and decimated samples. Additional `targets`
and saved `performance` limits both apply. Limits accept min and/or max
with optional fromMs and toMs. The five metrics are frequencyHz,
dutyPercent, minV, maxV and meanV. A missing cycle fails a frequency
target. With no limits the verdict is null. Review initialization,
thresholds, warnings and the physical circuit before relying on a result.

For a placed PCB, `inspect_geometry_local` accepts `refs`, `net`, `offset`,
`limit` and a rectangular `probe` with center x/y, width, height and optional
side and clearance in mm. It reports pad centers and estimated free space
from the outline and bounding boxes. Check detailed clearances with KiCad.

Use `route_nets_local` with `path` and ordered `nets` such as `["/OUT"]`
to preview a bounded, single-layer grid search. It targets KiCad airwires
on F.Cu or B.Cu with accessible pad, track or via endpoints. It can add
tracks only. It cannot change layers, tune pairs, move parts or rip up
existing copper. Review the proposed points, untouched nets, DRC counts
and stored-fill checks. To save, close the board in KiCad and repeat
the same arguments with `applyRevision` from the preview. A different
board, rule set or route requires a new preview. Apply writes a backup
before the atomic swap. Always review the saved project again.

## Two ways to design

| | You say | Your agent calls |
|---|---|---|
| **Let HeyPCB design it** | "Build a USB-C powered board for …" | `build_board`, `get_board`, `check_board`, `export`. HeyPCB's server does the engineering: Inky's design agent, parts, placement, routing, DRC/ERC and fab checks. |
| **Let your agent design it** | "Add an LDO and wire it to the MCU" | Parts and blocks: `search_parts`, `get_part`, `add_parts`, `add_block`, `connect`, `get_netlist`. Layout: `set_board_outline`, `set_board_rules`, `move_part`, `lock_parts`, `add_ground_pour`, `get_board_layout`. Use `check_board` to review findings and suggested fixes (`fixWith`) before ordering. |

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

Codex asks before it runs a tool that removes or replaces work, such as
`place_parts`, or one that hands work to Inky, such as `ask_inky`.
`codex exec` cannot ask, so it stops at the first one. To let Codex run
HeyPCB's tools without asking, add the one line
`default_tools_approval_mode = "approve"` directly below the
`[mcp_servers.heypcb]` line that command wrote in `~/.codex/config.toml`,
or pass it to one run:

```sh
codex exec -c mcp_servers.heypcb.default_tools_approval_mode=approve "Design a USB-C LED board"
```

Running `codex mcp add heypcb` again writes that table afresh, without the
line.

### Which one do I need?

| | Remote server | Local server (this package) |
|---|:---:|:---:|
| Install | nothing | Node.js 18+ |
| All HeyPCB tools | ✅ | ✅ |
| Work on a KiCad project in its own folder, edits synced back | ❌ | ✅ `open_kicad_project` |
| Upload a copy of a KiCad project folder/ZIP, an Altium, Eagle or EasyEDA board, or Altium schematic sheets, from your disk | ✅ `import_project` (your agent runs a curl) | ✅ `upload_project` |
| Save Gerbers, BOM, CPL, STEP to a folder | ❌ | ✅ `save_export` |
| Place a front silkscreen label locally with KiCad 10 and pcbnew | ❌ | ✅ `label_local` |
| Fetch a Circuit World board into a folder, add a silkscreen text and make order files here, on boards of any size | ❌ | ✅ `fetch_circuit_world_board`, `add_text_local`, `export_local` |
| Checked local PCB repairs with KiCad 10, free and offline | ❌ | ✅ `repair_local` |
| KiCad's own DRC/ERC and exports, free and offline | ❌ | ✅ `check_local`, `export_local` |

Use the remote server unless you use Codex or need one of the local tools.

## Pick up a board or start one

Choose a prompt in your agent’s MCP prompt menu, or ask in plain language.

| Prompt | Example |
|---|---|
| `design_board` | “Design a USB-C temperature logger with a 30 × 20 mm outline.” |
| `iterate_board` | “On Logger, move J1 to the left edge. Keep the mounting holes fixed. Show me the diff.” |
| `prompt_inky` | “Have Inky add a status LED to Logger.” Supply the project to continue it. Leaving it out starts a new board. Inky turns are billed. |
| `circuit_world` | “Find open-source temperature loggers and show me their open issues.” Leave out the change to browse only. |
| `review_board` | “Review Logger without changing it.” |
| `find_part` | “Find a temperature sensor in stock with a 3.3 V I²C interface.” |

To contribute a fix, give `circuit_world` a board or issue URL and a change.
Your agent works on a licensed copy, saves a checkpoint, checks its edits and
drafts a pull request. Review and send it on Circuit World. For boards imported
from GitHub, the upstream repository is where changes merge.

Clients that write files can use `open_upload`, `upload_part` and `get_upload`
to resume at the server’s byte offset. Use `import_upload` for a new board.
For a replacement, stage the zip on the target project and pass its KiCad sync
manifest to `sync_project`. Keep the original base revision through the edit.
If a write is still running, use its result handle to collect it once.

## Tools

These tools use the HeyPCB MCP endpoint at `https://api.heypcb.ai/mcp`.
Both setups use `tools/list` to discover the current tools and schemas and
`tools/call` to run them. Access depends on your account, permissions and
project. The EasyEDA and Altium tools also need their respective clients.

Before connecting, the local server shows a summary of the remote tools.
It replaces those summaries with the server's list when connected and adds
[local tools](#the-local-server-this-package) for files and devices.

HeyPCB charges for design and engineering work through `build_board`,
`ask_inky`, `answer_decision`, `check_board`, `route_board`, `place_parts`
and `preview_placement`. Use `estimate` to check supported operations first.
`run_board_script` is billed by engine seconds. `easyeda_step` and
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
3D model file 5¢. See [current API prices](https://api.heypcb.ai/v1/prices)
for data and engineering rates. Usage limits apply.

<details>
<summary><b>Let HeyPCB design it</b></summary>

| Tool | What it does |
|---|---|
| `whoami` | Your HeyPCB account, plan, balance and what can run. |
| `list_projects` | Your HeyPCB boards: id, name, last update, web link. |
| `create_project` | Create an empty HeyPCB board project. |
| `build_board` | Design a whole PCB from a plain-language brief: schematic, parts, placement, routing and checks. |
| `ask_inky` | Ask a question, edit a board, or review and start independent private remixes. |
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

**Private remixes.** Send `ask_inky` an owned workspace project and a single message such as `/remix\nShorten the arms.\nAdd prop guards.\nAdd two motors.` Use two or three changes. Review returns the split and `baseRevision` without changing a board. Show the user what will be created. Each copy starts a separate billed Inky turn.

With approval, send the same message and project, the returned `baseRevision` and `remix: { copies: 3, requestId: "<a new UUID>" }`. Use the approved count. The original stays unchanged. Follow each returned project and turn with `wait_for_turn`. If a start is uncertain, inspect the listed boards and chats first. Keep the same request ID for recovery within the API's 24-hour idempotency window.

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
| `source_parts` | Find orderable LCSC matches for unsourced parts. |
| `connect` | Connect pins (REF.PIN) into named nets. |
| `disconnect` | Remove pins from every net they are on. |
| `list_blocks` | HeyPCB's proven circuit blocks (USB-C power, regulators, MCU modules…). Costs 1¢ a read. |
| `add_block` | Add a proven circuit block to the design. |
| `set_net_class` | Set a net class: width, clearance, current, impedance, differential pairs. |
| `rename_net` | Rename a net. |
| `set_no_connect` | Mark pins no-connect, or take the mark off. |
| `get_netlist` | Every net with its pins, class, drivers and current grade. |
| `get_design_summary` | The design in one compact read: parts, nets, counts, unsourced parts. |
| `get_schematic` | One schematic page as text, with the page list. |
| `tidy_schematic` | Rearrange symbols on the schematic. |
| `get_capable_pins` | Which MCU pins can carry a function (UART, I2C, SPI, PWM…) and are free. |

</details>

<details>
<summary><b>Design it yourself: the board</b></summary>

| Tool | What it does |
|---|---|
| `set_board_outline` | Set the board's outline in mm (rect, rounded, circle, polygon…), with corner mounting holes. |
| `set_board_rules` | Set the copper layers, HDI, metal core or flex, thickness, colours and finish, and the design rules, e.g. JLCPCB's. |
| `move_part` | Move parts to coordinates, by an offset, beside a pin or against an edge. |
| `lock_parts` | Pin parts where they are so place_parts keeps them. |
| `unlock_parts` | Release locked parts. |
| `set_placement_rules` | Say where parts go: edges, locks, caps by a pin, signal chains, rings and grids. |
| `tidy_placement` | Tidy a placed board: twins side by side, rows, the grid, graded before it writes. |
| `add_ground_pour` | Pour the GND plane once routing is finished. |
| `add_pour` | Pour copper on any net and layer, once routing is finished. |
| `remove_pour` | Take a copper pour off the board. |
| `add_keepout` | Keep an area clear of tracks, vias, pads, pours or parts. |
| `rip_up_net` | Delete a net's tracks and vias so it can be routed again. |
| `stitch_vias` | Stitch a net's pours together with a grid of vias. |
| `tune_lengths` | Match trace lengths on a bus or differential pair and check the result. |
| `add_text` | Write text on the board (silkscreen, copper or mask). |
| `edit_text` | Move, resize or reword text already on the board. |
| `add_mounting_hole` | Put a screw hole (M2–M4) on the board. |
| `add_fiducials` | Put fiducial marks for machine assembly near the board's corners. |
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
| `check_placement` | Check part placement and review suggested fixes. |
| `check_routing` | Grade routed copper against pairs, matched lengths and impedance the net classes state. |
| `undo` | Undo the last change to a project. |
| `list_history` | Every change the board can go back through, and what redo can put back. |
| `get_changes` | What each recent edit changed and whose it was: an Inky chat, a person, KiCad or another agent. |
| `restore_board` | Put the board back to any point in its history, in one guarded call. |
| `redo` | Put back changes undo or restore_board took back. |
| `save_checkpoint` | Save the whole board under a label, past the 50 changes the history keeps. |
| `delete_checkpoint` | Delete a saved checkpoint. |
| `get_edit_result` | Collect an edit that was still running, without sending it again. |
| `get_guide` | Read the usage guide for a design task. |

</details>

<details>
<summary><b>Import, stock and production</b></summary>

| Tool | What it does |
|---|---|
| `import_project` | Get an upload link and instructions for importing a file as a new HeyPCB project. |
| `check_stock` | Says whether this board can be built N times: stock, order quantity, price and alternates for each BOM line. Costs 2¢ a stock check. |
| `production_pack` | Prepare a ZIP of production files for the requested quantity and list its contents. |
| `search_circuit_world` | Finds published Circuit World boards that match what the user wants. Costs 1¢ a search. |
| `clone_circuit_world_board` | Copies a published Circuit World board into the user's account as a new project. Costs 10¢ a copy. |
| `get_circuit_world_activity` | Read public issues, suggested fixes and pull requests for a Circuit World board. |
| `get_publication` | Read whether a board is published to Circuit World and what publishing it would do. |
| `publish_board` | Publish a board to Circuit World, or publish a new version with release notes. |
| `get_publish_result` | Collect a pending publish without repeating it. |
| `list_circuit_world_versions` | List a Circuit World board’s versions, newest first, with their notes. |
| `unpublish_board` | Take a board off Circuit World, with its versions, when the owner asks. |

</details>

<details>
<summary><b>KiCad files and uploads</b></summary>

| Tool | What it does |
|---|---|
| `get_manifest` | Read the tracked KiCad file list and hashes at the current revision. |
| `download_project` | Read a tracked file or zip as base64 at a specific revision. |
| `open_upload` | Start a resumable upload for a new board or an existing project. |
| `upload_part` | Send a chunk of bytes to a staged upload. |
| `get_upload` | Check how many bytes the server has received. |
| `cancel_upload` | Discard a staged upload. |
| `import_upload` | Create a board from a completed upload. |
| `sync_project` | Replace the project’s KiCad files at the given base revision. |
| `attach_file` | Keep a completed upload in the board’s uploads folder. |
| `import_reference_mesh` | Add an uploaded GLB to the product at its current document revision. |

</details>

<details>
<summary><b>Conversations, revisions and usage</b></summary>

| Tool | What it does |
|---|---|
| `get_project` | Read the current board revision, history head, editing role and editor link. |
| `compare_revisions` | Inspect changes between two revisions of a board. |
| `list_threads` | Find a board’s Inky conversations and running turns. |
| `get_thread` | Read messages and decisions from a board conversation. |
| `get_turn` | Check the status and result of one Inky turn immediately. |
| `revert_turn` | Take back a specific Inky turn at a verified history head. |
| `get_revert_result` | Collect a pending revert without repeating it. |
| `get_upload_result` | Collect a pending import, sync or attachment without repeating it. |
| `get_usage` | Page through the account’s usage ledger. |
| `get_prices` | Read HeyPCB’s engine and data prices. |
| `get_engine_job` | Check the settlement of one engine run. |

</details>

<details>
<summary><b>Copper, scripts and the schematic</b></summary>

| Tool | What it does |
|---|---|
| `tidy_tracks` | Simplify routed tracks while preserving clearance. |
| `list_board_scripts` | Find board scripts available to your account for a similar task. |
| `run_board_script` | Try a Python script on a copy of the board. Only changes that pass the board checks can be applied. |
| `redraw_schematic` | Regenerate the schematic from the design and review connectivity and ERC results. |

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
| `try_product_script` | Preview a scripted part on a copy of the product before saving it. |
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

Builds and simulations are free within your account's limits. Simulation
support depends on the board's MCU. Check `get_firmware` for your board and
`simulate_firmware` for the supported inputs and outputs.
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
same names, schemas, results, progress and cancellation. It also adds tools that work with your local files.

| Tool | What it does |
|---|---|
| `open_kicad_project` | Binds a KiCad project folder on this computer to one HeyPCB project, so every HeyPCB tool works on it and its edits land back in the folder ([see below](#working-on-a-kicad-project-in-its-own-folder)). |
| `unbind_kicad_project` | Stops syncing a folder `open_kicad_project` bound: removes `.heypcb/workspace.json` and nothing else. The KiCad files, backups and the HeyPCB project stay ([see below](#working-on-a-kicad-project-in-its-own-folder)). |
| `push_project` | Pushes a KiCad project folder to HeyPCB in one call, like `git push`, and with `publish: true` puts it on Circuit World as a new version with your message as its notes ([see below](#pushing-a-project-and-publishing-it-to-circuit-world)). It sends nothing when HeyPCB's copy changed since the last sync. |
| `upload_project` | [Uploads a new copy, fills an empty KiCad project, or verifies the files in an existing one](#upload-a-project-in-one-call). A KiCad project folder or existing project ZIP is collected (board, schematic hierarchy, `.kicad_pro`, `.kicad_dru`, library tables and project-local libraries, but not 3D models, backups or `.kicad_prl`). ZIPs are validated in memory and safely repacked, never extracted or sent unchanged. A board from Altium (`.PcbDoc`), Eagle (`.brd`) or EasyEDA (`.json`, `.epro`) is sent as it is, and HeyPCB converts it into a KiCad project ([see below](#uploading-a-board-from-altium-eagle-or-easyeda)). Altium schematic sheets with no board (a `.SchDoc`, or the `.PrjPcb` or folder of a project with no `.PcbDoc` here) come in as a schematic-only project, the schematic drawn over a new blank board ([see below](#uploading-altium-schematic-sheets-with-no-board)). At most 50 MB. Returns the project id and its web link. Pass `dry_run: true` to preview the files without signing in or uploading. |
| `upload_kicad_project` | The former name of `upload_project`, kept so existing setups and allow-lists keep working: the same tool. |
| `save_export` | Saves Gerbers, the KiCad project, BOM, pick-and-place (CPL) or STEP into a folder here, atomically, and returns the file's path. |
| `label_local` | Find room for one front silkscreen label. Apply a reviewed preview with a backup and staged KiCad readback. For text on the back or a fab layer, or at a spot you name, use `add_text_local`. |
| `repair_local` | Preview targeted PCB fixes offline. Apply selected edits with a backup and refilled KiCad 10 DRC before and after. |
| `verify_design_contract` | Check independent requirements, stored and refilled copper, parity, ERC and optional simulation. |
| `compare_designs` | Evaluate two to five project folders with the same checks and report differences. |
| `evaluate_routing_quality` | Measure straight track overlap, length, vias, bends and widths per net. |
| `simulate_tolerances` | Sweep passive component tolerances with local ngspice. |
| `lookup_board_part` | Preview a parts or STEP search for a fitted reference. An explicit send uses the priced HeyPCB API. |
| `save_design_intent` | Save, read or revise an independent local checklist of parts, pad nets and performance targets. |
| `create_schematic_local` | Generate a new single sheet from KiCad 10 libraries and check the exported netlist and ERC. |
| `inspect_geometry_local` | Inspect absolute pad locations, courtyard bounds and estimated room for a placement. |
| `route_nets_local` | Preview and apply additive single-layer routes with KiCad 10 DRC, revision guards and a backup. |
| `simulate_circuit_local` | Run a local ngspice transient on a KiCad netlist with explicit device bindings and test limits. |
| `review_kicad_project` | Check saved and supplied required parts and pad nets on the native board, run refilled DRC, schematic parity and ERC, and see which HeyPCB checks to run next. Free and local. |
| `check_local` | KiCad's own DRC, ERC or both at once (`drc_erc`) on the project here, with `kicad-cli`: free, no network. Each report is kept in `.heypcb/checks/`, so the same files answer at once, and `compare: true` lists the findings new and gone since the last check ([see below](#change-an-existing-board-on-this-computer)). A fast pre-check; `check_board` stays the full verification. |
| `export_local` | Gerbers (+ drill, plated and non-plated apart), BOM, pick-and-place or STEP from the project here, with `kicad-cli`, or every order file at once (`fab`: the Gerbers zip, `BOM.csv` and `CPL.csv`). The BOM has one row per distinct part, with the design's own part numbers; the CPL places those parts, in a board house's columns ([see below](#change-an-existing-board-on-this-computer)). `name` names a single output. |
| `restore_local` | Puts back files a sync backed up before HeyPCB's changes replaced them. |
| `fetch_circuit_world_board` | Checks out a catalogue board's original ZIP directly into a new folder. Ask for `hosted: true` to create a hosted project and download its files. The ordinary clone price applies. |
| `board_facts_local` | What a KiCad project here is, from its files alone: format, copper layers, outline, footprints, pads, vias, tracks, zones, nets, sheets and title blocks. About a second on a 70 MB board. |
| `render_local` | A picture of the board here from KiCad's 3D renderer, top or bottom, saved as a PNG and shown to your agent. A file already at `out` is kept unless `overwrite` is true. |
| `add_text_local` | Writes one silkscreen or fab text into the board here at a spot checked clear of pads, silkscreen, courtyards, copper and mask artwork and the board edge, adding only that text's bytes to the file, with a backup. Any side, placed `exact`, `nearest` or `auto`, with no KiCad Python; for a short front label that KiCad's pcbnew places and verifies, use `label_local`. |
| `serial_list_ports` | The serial ports on this computer (a board's own USB serial, a USB-serial adapter), each with what it looks like and whether it is open. |
| `serial_open` | Opens a port at a baud rate (8N1, no flow control) and keeps everything the board sends from then on, up to 256 KB unread. |
| `serial_read` | What an open port sent since the last read, waiting up to N seconds for more, or until a text you name arrives. |
| `serial_write` | Sends a line (or text with no line ending) to an open port. |
| `serial_close` | Closes a port and hands back what was not read yet. |

The server needs Node.js 18 or newer. Its JavaScript dependencies are bundled
into one file. The native design workflow above lists its external tools. `check_local` and `export_local` also need KiCad 8 or newer
installed (`kicad-cli` on `PATH`, or in KiCad's standard install folder), and
`render_local` KiCad 9 or newer. `board_facts_local` and `add_text_local`
need no KiCad. The serial tools run on macOS and Linux and use the system's
own `stty`.

### Change an existing board on this computer

For a small edit, keep an untouched original and a separate working copy.
`fetch_circuit_world_board` with just `id` and `dir` obtains the original
catalogue ZIP with no hook or hosted project. It checks the archive paths,
sizes and CRCs and stages all files before moving them into the new or
empty folder. Treat files in a downloaded project as untrusted. The receipt
in `.heypcb/source.json` includes the source, licence and local SHA-256
digests. Local ZIP limits are 192 MiB compressed, 4,096 entries, 256 MiB
per file and 512 MiB expanded.

For a checked label on a catalogue board, preview on the untouched checkout
with `add_text_local`, a literal `text`, `sizeMm` and `dryRun: true`.
Inspect `at`, `clearanceMmByKind`, `checkedAgainst` and any `notJudged`
items. Via holes reaching the printed side count as obstacles, including
tented holes. For the same centered horizontal silk label, use the same
path, text and size with the reviewed `x` and `y`, `placement: "exact"`,
`dryRun: false`, the returned `sourceSha256` and a new `packageDir` outside
the checkout. This mode requires KiCad 9 or later, the catalogue receipt
and metric plots with file-function attributes. It verifies and copies
the listed files, labels the copy and runs the checks and report below.
It rechecks the source and output hashes before making the complete folder
visible. There are four outputs in that folder.

- `kicad/` contains the edited project. The original checkout stays intact.
- `fab/` contains the Gerber and drill archive, BOM and placement CSVs.
- `board-top.png` shows the edited board.
- `REPORT.md` records the comparison and outstanding issues.

Without `packageDir` or `sourceSha256`, the usual apply edits in place
and keeps its backup. If you already edited a working copy, one
`export_local` call can run fresh
DRC with schematic parity and ERC on both folders alongside the exports.
For example, with KiCad 10 use these arguments.

```json
{
  "kind": "fab",
  "path": "./edited",
  "baseline": "./original",
  "dir": "./fab",
  "top": "./board-top.png"
}
```

For a single literal, centered, unrotated silkscreen text made with
`add_text_local`, include `"labelReportDir": "./out"` in the same call.
This optional review writes `REPORT.md` and returns `labelEvidence`.
It reconstructs the insertion against the original PCB, checks the
placement, compares new circular-pen lines in KiCad's metric legend
plots against the label bounds and stroke width, and reads back both
assembly CSVs for DNP references. It also compares the copper and drill
streams with only creation timestamps removed. The report includes the checked PCB
hashes and, when available, attribution from the matching original
checkout receipt. Read the checks and review any outstanding issues.
The stroke comparison does not assess print quality. If the tracked
project inputs differ apart from the PCB, the edit is outside this
scope or the plot is unsupported, the review stops before saving the
batch. Omit `labelReportDir` to export more general edits.

Use `verify: true` without a baseline to check the edited project alone.
A failed check process or a change to tracked project inputs stops the
batch before saving files. Design violations still produce outputs. Read
`checks.passed`, counts and finding differences before considering fabrication.
These checks use stored fills and bypass saved reports. Use the individual
steps below for retained reports, custom settings or edits in place.

1. `fetch_circuit_world_board` takes the board's `id` and a new `dir`.
   A name, explicit publication, `hosted: true` or a search identifying a
   published user project selects the hosted workflow. It creates or reuses
   a project and checks each file against its manifest. Use `hosted: false`
   for the original archive only. Both routes respect spending limits.
2. `board_facts_local` and `render_local` show what the board is.
3. `check_local` with `kind: "drc_erc"`, before the change. DRC and ERC run at
   the same time. DRC also compares the board with its schematic; when
   kicad-cli cannot read the schematic, the board is checked alone and
   `schematicParity` says why. Each report is kept in `.heypcb/checks/`, keyed
   by the files it read, the KiCad version and the flags. This one is the
   "before" that step 5 compares with.
4. `add_text_local` with `text`, `sizeMm` and `x`, `y` (or no `x`, `y` to let it
   choose). It keeps the text's box, measured as KiCad's stroke font draws it,
   clear of what it would print over, moves it to the nearest clear spot
   within `maxMoveMm` (`placement: "nearest"`, the default), and splices one
   `gr_text` into the file: every other byte stays as it was, so the zone fills
   need no refill. Texts are measured as KiCad prints them: `${TITLE}` or a
   project text variable is expanded first, and one it cannot expand is taken
   as wide. It refuses while KiCad has the board open and keeps the original
   beside it as `.heypcb-<id>.kicad_pcb.bak`. `dryRun: true` previews the spot.
   It takes either side and the fab layers and needs no KiCad Python; for a
   short front label that KiCad 10's own pcbnew places and verifies before it
   is written, use `label_local` ([below](#repair-a-local-board)) instead.
5. `check_local` with `kind: "drc_erc"` and `compare: true`, after the change.
   The unchanged schematic's ERC answers from its kept report. The result
   lists the findings that are new and those that are gone since step 3's
   report of the same project. A check during which a file changed (a save
   in KiCad) is refused `board_changed` and not kept.
   The DRC's `compare.verdict` is one line to quote, for example "The change
   added 0 findings at the changed items and removed 0; no finding elsewhere
   differs between the two runs." It also names a finding both checks hold at
   the changed items whose measured value moved, such as a length taken
   further out of range. `compare.change` lists the board items
   whose bytes differ between the two checks, each with its box.
   `compare.atChange` lists the findings new and gone at those items, each
   with `why`: it names a changed item, it is on a net whose copper changed,
   or it lies within 3 mm of a changed item. A skew finding is there too when
   it is measured against such a net or its rule measures one, since KiCad
   names only the offending net's items. `compare.elsewhere` counts the
   rest by rule. Those name only items whose bytes did not change, away from
   the change: KiCad's DRC gives some rules, such as `length_out_of_range`,
   otherwise from run to run on the same board, so they cannot come from the
   change.
6. `export_local` with `kind: "fab"` writes the Gerbers and drill zip,
   `BOM.csv` and `CPL.csv` into `exports/`, the files `kind: "gerbers"`,
   `"bom"` and `"cpl"` write one at a time. The zip holds the plated and the
   non-plated holes in separate Excellon files. `BOM.csv` is one row per
   distinct part, grouped by KiCad itself: Comment (the value), Designator
   (every reference, comma-joined), Footprint, Quantity, then the part fields
   the design's symbols have, found by their names whatever their case
   (Manufacturer; MPN from `MPN`, `Manufacturer Part Number` or `Part
   Number`; `LCSC Part #` from `LCSC`, `LCSC Part` or `JLCPCB Part #`; a
   Digi-Key or Mouser number under its own name; Description). `CPL.csv`
   places the parts `BOM.csv` lists: Designator, Mid X, Mid Y, Layer (Top or
   Bottom), Rotation, Value, Footprint, in mm and in the frame the Gerbers are
   plotted in. A part marked Do Not Populate or excluded from the BOM, in the
   schematic or on the board alone, a fiducial and a part whose footprint has
   no copper pad (a screw: nothing an assembler places) are in neither file,
   as in HeyPCB's own export; a footprint with no symbol in the schematic has
   no CPL row. Each file's `leftOut` in the answer names what it left out
   and why. `notFittedByField` names the parts a field of the design's own
   (say `Mounted: No`) calls not fitted: KiCad does not read such a field, so
   they stay in; mark them Do Not Populate in KiCad to leave them out.
   Rotations are KiCad's on the top. A part on the bottom gets
   (180 − KiCad's angle) mod 360: the part seen from the bottom, as JLCPCB
   reads a bottom row and as HeyPCB's own export writes it (the answer's
   `rotation` says so). HeyPCB's per-part corrections, which need each
   part's LCSC number and the factory's land, are not made: check
   rotations in the board house's preview.

Each kicad-cli run leaves the project's `.kicad_prl` as it found it: KiCad
writes one into the project folder when it loads a board, and these tools put
it back. A project's own `exports/` folder is made wherever the project is.

`check_local` sends progress every 10 seconds while KiCad runs. If your agent
gives up on a long call, raise its tool timeout (Claude Code:
`MCP_TOOL_TIMEOUT=600000`).

### Repair a local board

For a **front silkscreen label** on a local board, call `label_local` with
`{"path":"/path/to/project","text":"Rev 2","sizeMm":1.5}`. Use plain ASCII
letters, digits, spaces or `. + - _ / : ( )`. The height defaults to 1.5 mm.
KiCad 10 and its matching pcbnew Python bindings must be installed. The tool
uses KiCad's bundled Python on macOS or Windows and /usr/bin/python3 on Linux.

Review the center coordinates, size and proposed margin. The search uses
KiCad's outline, glyph bounds and conservative obstacle boxes. It can miss
valid spots, especially near rotated parts. It cannot account for every
component overhang, mask expansion or manufacturing rule. Close KiCad and
repeat the same arguments with `applyRevision` set to the returned `revision`
in the same session. KiCad reopens the staged board and verifies the text.
The client then writes the board atomically and returns the backup path.
The edit retains all existing board bytes, including cached fills. It neither
refills copper zones nor runs DRC. Reload, refill and run DRC, then inspect
the plotted legend and mask before ordering. If a response is lost, check
the board before retrying. Preview refuses an identical front label.
For text on the back or a fab layer, at a spot you name, or on a computer
without KiCad's pcbnew Python, use `add_text_local`
([above](#change-an-existing-board-on-this-computer)) instead.

For local PCB repairs, start with `repair_local` before opening a synced
project. Use a saved KiCad 8 or newer board, its matching `.kicad_pro` and
any `.kicad_dru` rules in the same folder. Install KiCad 10 or newer.

1. Call `repair_local` with just `{"path":"/path/to/project"}`. This runs a
   zone-refilled DRC with all track errors on a temporary copy. The project stays unchanged.
   Review up to 64 proposals, their nets, coordinates and supporting findings.
   Possible edits include a short crossing spur, gap, clipped endpoint,
   wrong layer, trace width, misplaced two-pin passive or through via.
   See `viaStyle` for the evidence behind via dimensions. Nearby peers
   with matching routing layers and widths can outweigh a distant same-net
   sample. Conflicting peers at the same distance can prevent a proposal
   and appear under `viaConflicts`. Sizes and drills are in millimetres.
2. Inspect `geometryReview` separately. Two overlapping copper ends can
   conduct even though their centerlines do not meet. These suggestions
   may reflect intentional routing. Include a geometry ID only if the
   proposed bend matches design intent. Such a repair can leave the error
   count unchanged. All repairs still require no new DRC findings.
3. Check the proposed geometry against the intended circuit. Close KiCad.
   In the same MCP session, call the tool with the same `path`, the
   returned `revision` as `applyRevision` and an `ids` array of chosen IDs.
4. The server stages all selected changes together. It refuses stale inputs,
   new DRC findings, an increase in opens, or selected errors that remain.
   A successful write returns before and after counts and a private sibling
   backup. To undo, close KiCad and copy the backup over the PCB.

The default is all or nothing. To allow a partial repair, include
`"allowPartial":true` on apply. If the full selection fails DRC verification,
the server splits it into smaller groups. Each trial starts from the original
and checks the entire proposed combination. It starts up to 13 checks and
stops starting retries after 40 seconds. A running check can take longer.
The server writes once at most. Check `applied`, `deferred`, `partial`,
`checks` and `budgetReached`. Preview again before tackling deferred edits.
The search follows preview order and may miss other workable combinations.

Only the board, project settings and custom rule file go into the temporary
check. Verify project-specific libraries, schematic parity, design intent and
remaining violations separately. A DRC improvement alone cannot certify a
board for manufacture. The tool leaves cached zone fills untouched on disk.
Refill and inspect them in KiCad before export.

### Which requests leave this computer?

The local server uses these routes on the configured HeyPCB API host.

| Request | When the client uses it |
|---|---|
| `POST /mcp` | Connect, discover tools and prompts, and send MCP requests. |
| `GET /mcp` | The MCP SDK checks for a separate event stream. HeyPCB returns events with the POST request. |
| `POST /oauth/device/code` | Start device sign-in. |
| `POST /oauth/token` | Complete sign-in or renew it. |
| `POST /oauth/revoke` | Revoke the saved sign-in on logout. |
| `GET /v1/me` | Check the account after sign-in or with `status`. |
| `POST /v1/projects/import` | Upload a copy with `upload_project` or create a project when binding a folder. |
| `GET /v1/projects/{id}/files/manifest` | Verify an upload, check which project files changed, or list a Circuit World copy's files for `fetch_circuit_world_board`. |
| `GET /v1/projects/{id}/files/{path}` | Download a project file during sync or `fetch_circuit_world_board`. |
| `PUT /v1/projects/{id}/files` | Fill an empty KiCad project or upload local changes during sync. |
| `GET /v1/projects/{id}/exports/{kind}` | Download a file with `save_export`. |

Native design and verification, part lookup previews, upload previews, `label_local`, `repair_local`, `check_local`, `export_local`,
`render_local`, `board_facts_local`, `add_text_local`, `restore_local`,
`unbind_kicad_project` and the serial tools run locally. They send no files
or serial data to HeyPCB. A later sync can upload restored or repaired project files.
`fetch_circuit_world_board` calls the remote `clone_circuit_world_board`.
For local checkout it downloads `/api/world/asset/{id}/kicad.zip` from the
configured web origin using only the temporary download grant. Redirects
are refused. Hosted copies poll while the copy is running, then use the
project manifest and file endpoints.

### Upload a project in one call

Call `upload_project` with just `path` to create a new copy. The client
collects the files and sends the ZIP directly to HeyPCB. Keep file contents,
base64 chunks and manifests out of chat.

If you already created an empty project with `create_project` and
`source: "kicad"`, give its id to `upload_project` along with the local path.

```json
{ "path": "~/boards/sensor", "project": "abc123def456" }
```

For this first sync the client checks the destination, sends one ZIP with
its manifest and compares every path and SHA-256 digest. An exact match
returns `already_present` without another write. Different files or a
concurrent edit stop the upload. This leaves the folder unbound.

If a reply is lost or a preview times out, check the saved files with
`upload_project` in verification mode. This reads the manifest without
sending files. If you need the project id, find the copy in `list_projects`.

```json
{ "path": "~/boards/sensor", "project": "abc123def456", "verify_only": true }
```

`verified: true` means the selected files match. A mismatch reports the
number of matches and up to ten paths each for changed, missing and
online-only files, along with each category's total. If `adopted` is false,
HeyPCB saved the files but could not read them into the design. A null
value means the import status is unknown. Publishing on Circuit World
requires a separate action.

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
# Run HeyPCB's tools without asking first. `codex exec` cannot ask, and
# without this line it stops at the first tool Codex asks about.
default_tools_approval_mode = "approve"

# To keep the question for every tool but one, delete the line above and
# approve that one tool instead (`codex exec` then stops at the next tool
# Codex asks about, so a run needs a table for each one it reaches):
# [mcp_servers.heypcb.tools.place_parts]
# approval_mode = "approve"
```

Each board edit is still in the board's undo history, and engine runs are
charged as usual. A firmware file that `write_firmware_file` replaces is not
in that history, and a checkpoint that `delete_checkpoint` deletes does not
come back.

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
  The same choice resolves an edit made on heypcb.ai and here at once.

Sync transfers project files. It does not install additional parts into
local KiCad libraries.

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

### Pushing a project and publishing it to Circuit World

Ask your agent to push the project (`push_project` with its folder, and a
`message` saying what changed). It works like `git push`:

- **a folder not bound yet** goes up as a new HeyPCB project and is bound to
  it, as `open_kicad_project` does;
- **a bound folder** sends only the files changed since its last sync. First it
  saves a checkpoint of HeyPCB's copy, labelled with your message, so
  `restore_board` can undo the push;
- **when HeyPCB's copy changed since the last sync** (an edit on heypcb.ai,
  a chat turn) and nothing changed here, HeyPCB's changes come here and the
  push is up to date. When files here changed too, nothing is sent and the
  answer is `push_rejected`, naming both sides. Choose which copy wins with
  `open_kicad_project` and `on_conflict` (`keep_local` or `take_heypcb`),
  then push again;
- **an empty project you name** (made with `create_project`) is filled from
  the folder;
- **a folder never bound to the project you name** replaces that project's
  files only with `replace: true`, after you agree: HeyPCB then holds exactly
  this folder's KiCad files. Its board is saved as a checkpoint first.

With `publish: true` the push then publishes the board to Circuit World, or
adds a new version to it, with your message as the version's notes. A first
publish needs a `title` and a `license` you chose. If the publish is refused,
the push still stands and the answer says why. A publish still running after
about 45 seconds comes back as a handle, which `get_publish_result`
collects. Your agent publishes only when you ask, and a run with no one to
ask does not publish.

`push_project` takes KiCad projects only. An Altium, Eagle or EasyEDA board
goes up with `upload_project`, and `publish_board` publishes the project it
makes.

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

- **Verification** reads saved project files and stores reports under `.heypcb/checks`. Part lookup reads the selected board. An authorized search sends the previewed fields to HeyPCB.
- **Native design** reads and writes a local checklist, reads installed KiCad libraries,
  creates new CAD files in a dedicated folder, measures board geometry, and runs
  local KiCad and ngspice checks in temporary folders. Only the simulator reads
  the trusted model directory. See [the local workflow](#from-an-independent-brief-to-a-local-test).


- **Reads** a project's files when you call `upload_project`,
  `open_kicad_project`, `label_local`, `repair_local`, `check_local`, `export_local`,
  `render_local`, `board_facts_local` or `add_text_local`, and before each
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
  backing up the old ones in `.heypcb/backup/`), `.heypcb/` itself and
  `exports/` for `export_local`. It never writes outside the project folder
  there, never through a link that leads out of it, and never over a file
  you changed since the last sync.
- **Writes** the selected PCB on a successful `label_local`, `route_nets_local` or `repair_local` apply, or an
  `add_text_local` call without `dryRun`, and saves
  the original beside it as `.heypcb-<id>.kicad_pcb.bak`. Preview never
  changes the project. Temporary DRC files are removed after each check.
- **Writes**, in the project folder, the reports `check_local` keeps in
  `.heypcb/checks/` (with a `.heypcb/.gitignore` so git leaves them alone),
  each DRC's with the items of the board it read (`board-<hash>.json`, about
  2.6 MB for a 70 MB board, the newest ten boards kept),
  and `render_local`'s and `export_local`'s files in `exports/`; a
  `.kicad_prl` that kicad-cli writes there is removed again or put back.
  `fetch_circuit_world_board` writes only into the new or empty folder you
  name, once every file is in, and never into a folder that holds keys or
  sign-ins (`~/.ssh`, `~/.aws`, this package's sign-in folder, …).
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
again. A dropped connection is noticed at once. A silent connection times out after 90 seconds by default.

## Billing

Tools cost what the same work costs on heypcb.ai, from the same account and
wallet. `estimate` prices an operation before it runs. `whoami` shows the
balance and, from the local server, what this session has spent. The data
reads (parts, stock, datasheets, the web, Circuit World and the libraries)
cost 1¢ to 10¢ each, as [Tools](#tools) lists; a trial's free usage pays
for them first. Sending a `lookup_board_part` preview with `sendRevision` costs
the underlying search or model match price. Local verification is free.
`fetch_circuit_world_board`
makes its Circuit World copy at `clone_circuit_world_board`'s price.

To restrict spending, pass `--max-spend` for the session or
`_meta.heypcb.maxCost` for one call. Any limit, including zero, blocks
potentially charged calls locally. A positive limit does not authorize
spending up to that amount. Free reads such as `whoami`, `estimate` and
`get_board` still work, as do the free local tools; either limit blocks
`fetch_circuit_world_board`.

If a write's reply is lost, read the board back before repeating it. A
second call can incur another charge. The session total includes only
reported charges and says when no measurements are available.

## Troubleshooting

| Problem | Fix |
|---|---|
| Every tool says to sign in | Run `npx @heypcb/mcp login`, or set `HEYPCB_API_KEY`. Check with `npx @heypcb/mcp status`. |
| Claude Desktop can't find `npx` | It starts servers with a short `PATH`. Put the full path from `which npx` in `command`. |
| `codex exec` stops with "MCP tool call requires approval" | Codex asks before tools that remove or replace work, such as `place_parts`, or hand work to Inky, and `codex exec` cannot ask. Add `default_tools_approval_mode = "approve"` directly below `[mcp_servers.heypcb]` in `~/.codex/config.toml`, or pass `-c mcp_servers.heypcb.default_tools_approval_mode=approve` to the run. |
| Codex says to sign in after `login` worked | Codex starts servers with a short environment. If you set `HEYPCB_CONFIG_DIR` or `XDG_CONFIG_HOME`, pass it on: `codex mcp add heypcb --env HEYPCB_CONFIG_DIR=… -- npx -y @heypcb/mcp`. That writes heypcb's table afresh, so add `default_tools_approval_mode = "approve"` again, directly below its first line. |
| Running `npx @heypcb/mcp` in a terminal prints a hint and waits | That's expected: your agent starts the server, not you. Add it to your agent as shown above. |
| A long call stops with `remote_timeout` | It may still be running on HeyPCB. Read its state (`wait_for_turn` for a turn, `get_board` for a board) before calling it again, or raise `HEYPCB_MCP_TIMEOUT_MS`. |
| A call says the connection broke or went silent | The network dropped while it ran. Call a read again. For a write (`write_outcome_unknown`), make the read `inspectWith` names first: the write may have landed. |

## Source

The [public repository](https://github.com/HeyPCB/heypcb-mcp) welcomes
issues and pull requests. See `CONTRIBUTING.md` for development instructions
and `SECURITY.md` for private security reports. Each release includes npm
provenance linking the package to the commit and build that produced it.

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
