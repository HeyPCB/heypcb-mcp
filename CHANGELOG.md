# Changelog

Releases of `@heypcb/mcp`, newest first. HeyPCB's own tools live on its
remote server and change there, whichever version of this package you run.
Each release also lists the tool changes since the previous release that an
agent will notice.

## 0.4.0

Author: tinker33

- Choose any design method. Detailed local and hosted workflows are available through the optional `heypcb_workflows` prompt.
- Check saved projects with `verify_design_contract`. Compare two to five candidates with `compare_designs`.
- Measure per-net trace length, overlap, bends, widths and vias with `evaluate_routing_quality`.
- Sweep one to three passive components with `simulate_tolerances` using local ngspice and explicit retry steps.
- Preview the API query for a fitted reference with `lookup_board_part`. Sending the reviewed revision uses the existing HeyPCB parts or 3D model service. Charges may apply.

## 0.3.0

Author: tinker33

- Save the original brief, fitted parts, pad nets and performance limits with `save_design_intent`. Local review checks the saved parts even when the caller leaves them out.
- Create an editable KiCad 10 sheet from installed libraries with `create_schematic_local`. Verify pins against the exported netlist and run ERC before saving.
- Measure absolute pads, courtyards and estimated placement space with `inspect_geometry_local`.
- Preview and apply single-layer tracks with `route_nets_local`. KiCad checks both refilled and stored copper before a revision-guarded write with a backup.
- Run `simulate_circuit_local` against an exported netlist with ngspice. Compare voltage, frequency and duty cycle with saved limits. External subcircuits need a trusted model directory.

## 0.2.0

Author: tinker33

- Use the new `design_with_kicad` prompt to keep your agent working in
  native KiCad with Python and bring in HeyPCB for engineering checks,
  routing assistance and sourcing.
- `review_kicad_project` checks required parts, footprints and pad nets
  alongside KiCad DRC with refill, schematic parity and ERC. It reports
  missing 3D model references and suggests the next HeyPCB calls.
  The review runs locally without sign-in, upload or charges.

- `push_project` pushes a KiCad project folder to HeyPCB in one call, like
  `git push`. A folder not bound yet becomes a new project. A bound folder
  sends what changed, after a checkpoint labelled with your `message`.
  When HeyPCB's copy moved on since the last sync and files here changed
  too, it sends nothing (`push_rejected`, naming both sides; choose with
  `open_kicad_project`'s `on_conflict`). With nothing changed here,
  HeyPCB's changes come here. An empty project is filled. A folder
  replaces a project it was never bound to only with `replace: true`, and
  then HeyPCB holds exactly its KiCad files.
  With `publish: true` it then publishes the board to Circuit World, the
  message as the new version's notes; one still running comes back as a
  handle for `get_publish_result`. A retried push that already published
  names that version instead of publishing it twice, and files HeyPCB
  could not read into its design are not published. KiCad projects only:
  an Altium, Eagle or EasyEDA board is refused by name
  (`push_needs_kicad_folder`) and goes up with `upload_project`.
- A sync answered 409 for anything but a stale base (a routing job running,
  a write with this key still in flight) is no longer reported as "HeyPCB
  changed": an in-flight write is read back, any other refusal keeps its
  own words. A sync refused with nothing written no longer stays pending.
- A bound folder recovers from a lost reply or a failed step without losing
  work. A pull that fails partway (a file KiCad holds open) keeps what it
  wrote and is made in full before the next send. A send whose reply was
  lost is read back before another goes on top of it. `push_project`
  holds a publish when it cannot tell whether HeyPCB read the files into
  its design, and reads a retried publish back instead of making a second
  version.

## 0.1.16

- `upload_project` now also fills an empty KiCad project in one call.
  Pass its id as `project`. The client sends the ZIP and manifest directly,
  checks the saved files and refuses to overwrite a different project.
  Use `verify_only: true` with the id and path to check a previous upload.
  An uncertain import no longer suggests retrying the write.

- Five more of HeyPCB's remote tools are in the tool list: `get_publication`,
  `publish_board`, `get_publish_result`, `list_circuit_world_versions` and
  `unpublish_board`. An agent can now publish a board to Circuit World,
  update it with a new version and its notes, list its versions and take
  it down, without the website.

- Label reviews accept KiCad 9's drill-file timestamp format. A new
  timestamp alone no longer fails the comparison. Changed drill commands,
  changed copper and missing layers still fail it.

- The local tools make a missing output folder when it lands inside the
  folder the server runs in (an agent's working folder), as they already did
  inside your home folder. Outside both, a folder must still exist. Keys
  and this computer's HeyPCB sign-in stay refused.

- The server's instructions lead with the local fast path (fetch, facts,
  render, checks, text, fab files on this computer), then HeyPCB's remote
  instructions.

- `add_text_local` measures clearance by obstacle type, including via
  holes on the printed side. On a fresh Circuit World checkout use
  `packageDir` and the preview's `sourceSha256` to apply the reviewed
  label to a new copy and get the checks, exports, render and report.

- For a centered horizontal silk label made by `add_text_local`,
  `export_local` with `kind: "fab"`, `baseline` and `labelReportDir` can
  verify the saved edit, compare silkscreen strokes, audit both assembly
  files and write a review alongside the exports.

- `export_local` with `kind: "fab"` overlaps plotting, drilling and assembly
  exports. Add `verify: true` for fresh DRC with parity and ERC, `baseline`
  for a comparison against an untouched project, and `top` for a PNG.
  Review the returned findings before sending files for fabrication.

- Local BOM and placement exports now omit references explicitly marked Do
  Not Populate on the PCB, including flags absent from the schematic.

- `export_local`'s `BOM.csv` (`kind: "fab"` or `"bom"`) is one row per
  distinct part, grouped by KiCad itself: Comment, Designator, Footprint,
  Quantity, then the design's own part fields where its symbols have them
  (Manufacturer, MPN, `LCSC Part #`, a supplier's number, Description),
  found by their names whatever their case. On the 70 MB VME-WREN board that
  is 121 rows where it was 1,504, the rows HeyPCB's own export makes of it.
  A fiducial, a part marked Do Not Populate or excluded from the BOM and a
  part with no copper pad (a screw) are left out. `CPL.csv` has a board
  house's columns (Designator, Mid X, Mid Y, Layer, Rotation, Value,
  Footprint) and places only the parts the BOM lists. A part on the bottom
  gets JLCPCB's angle for it, seen from the bottom:
  (180 − KiCad's angle) mod 360, as HeyPCB's own export writes it. The
  Gerbers zip holds the plated and non-plated holes in separate drill
  files. A board whose plot settings use the drill/place file origin gets
  its drill files and CPL in that frame too: its drill file was in KiCad's
  page frame, off its Gerbers. Each answer says what its file left out and
  why (`leftOut`), and names the parts a design field such as
  `Mounted: No` calls not fitted (`notFittedByField`), which stay in.

- Added `label_local` to find space for one front silkscreen label with
  KiCad 10 and pcbnew. Review the placement, then apply with staged readback
  and a backup. The edit preserves existing copper and cached pours.

- Added `repair_local` for offline KiCad PCB repair. Preview proposals
  before applying selected edits with a backup and refilled DRC. Review
  overlapping trace ends separately, inspect local via style evidence and
  opt into verified partial repairs with `allowPartial`.
- **Big existing boards, worked on here.** New local tools take a board
  from Circuit World, or a KiCad folder, to order files on this computer,
  on boards of any size (measured on the 70 MB, 12-layer VME-WREN board):
  - `fetch_circuit_world_board` now defaults to the original catalogue ZIP
    on disk with just id and dir. It stages the download and records the source
    and hashes in `.heypcb/source.json`. Use `hosted: true` to keep the
    project-copy workflow.
  - `board_facts_local` reads the board and schematic from their files, with
    no KiCad: layers, outline, parts, pads, vias, tracks, zones, nets, sheets.
  - `render_local` saves a picture of the board from KiCad's 3D renderer and
    shows it to your agent. A file already at `out` is kept unless
    `overwrite` is true.
  - `add_text_local` writes a silkscreen or fab text at a spot it checks is
    clear (pads, silkscreen, courtyards, copper and mask artwork, dimensions,
    targets, tables and pictures, the board edge; a drawing it cannot
    measure is listed as `notJudged`), adding only that text's bytes to the
    file, so the zone fills need no refill. Texts are measured as KiCad
    prints them, their text variables (`${TITLE}`, the project's own)
    expanded; a variable the board does not define is refused in the new
    text (`unknown_text_variable`). It keeps a backup and refuses while
    KiCad has the board open. It takes either side and the fab layers, at a
    spot you name or one it picks, with no KiCad Python; `label_local` stays
    the tool for a short front label that KiCad's pcbnew places and
    verifies, and the two descriptions and the server's instructions say
    which to use.
- `check_local` takes `kind: "drc_erc"` (DRC and ERC at the same time),
  `refillZones`, `schematicParity` (on when the project has a schematic; when
  kicad-cli cannot read that schematic, the board is checked alone and the
  answer says why) and `compare`. Every report is kept in `.heypcb/checks/`: the same files answer
  at once, and `compare: true` lists the findings new and gone since the same
  project's last report, so check before a change and after it. A check
  during which a file changed is refused (`board_changed`) and not kept. It
  sends progress while KiCad runs, and a kicad-cli stopped by its time limit
  now answers `kicad_cli_timeout` instead of an error.
- `check_local`'s DRC `compare` now says first what the change did at the
  changed items, read from the board files before and after: `verdict` (one
  line to quote), `change` (the items whose bytes differ, with their boxes),
  `atChange` (the findings new and gone there, each with why) and
  `elsewhere` (the rest, by rule, on items the change did not touch: KiCad
  gives some rules, such as length findings, otherwise from run to run on
  the same board). Each DRC keeps the items of its board beside its report
  for this (about 2.6 MB for a 70 MB board). The existing fields keep their
  meaning, with one change to their values: a silkscreen overlap the compare
  counts at the change is no longer paired away as resampled. When the change
  can move findings anywhere (another file the check reads, or a board-wide
  setting, changed), they are exactly as before.
- `export_local` takes `kind: "fab"` (the Gerbers zip, `BOM.csv` and
  `CPL.csv` in one call; if KiCad fails on one, none is saved) and `name`
  for a single output's file name. Its
  default folder, the project's own `exports/`, is now made for a project
  outside your home folder too (it was refused, `outside_home_missing`).
- `check_local` and `export_local` no longer leave a `.kicad_prl` behind:
  kicad-cli writes one into the project when it loads a board, and it is now
  removed again, or put back as it was.

- The tool list now omits `install_parts`, which always refused requests.
  Older clients with a cached tool list still get a local refusal. Adding
  parts to a board continues to sync project files.
- The README distinguishes remote tools, API requests made by the client
  and operations that stay on your computer.

## 0.1.15

### This package

- **A lost connection is noticed within 90 seconds, not after 10
  minutes.** When the network dropped while a HeyPCB tool ran, its reply
  was lost, but the call kept waiting for it until its whole 10-minute
  budget ran out, and only then said `write_outcome_unknown` (cause
  `remote_timeout`). The MCP SDK this package uses sees a broken response
  stream and lets it go, and a connection that dies without a reset says
  nothing at all. Now each call's reply is watched as it comes. HeyPCB's
  server sends a sign of life at least every 15 seconds while a call runs,
  so a stream that breaks, or ends without the answer, is reported at once,
  and one that sends nothing for 90 seconds is reported then. A write still
  answers `write_outcome_unknown` naming the read to make first (its cause
  is now `remote_unreachable`). It is never sent again, and it is not
  cancelled on HeyPCB: a turn or routing job it started runs on, to be
  collected. A read answers `remote_unreachable`, retryable. Only that
  call ends; others running at the same time carry on. A long call that
  keeps sending progress or signs of life runs as long as it needs, and
  `HEYPCB_MCP_TIMEOUT_MS` still bounds one that sends no progress.
- **Fewer sign-outs after a renewal goes wrong.** About one sign-in in ten
  through this package ended with HeyPCB's server treating a renewal as a
  stolen token, for two reasons. Both are fixed:
  - When several agents on one computer renewed at once, a renewal that
    took 30 seconds or longer could have its lock taken by another process.
    That process then sent the same token again. Now the process holding
    the lock keeps it until it is done, however long that takes. Another
    process takes the lock only when the holder has stopped running, or
    when the lock has gone 30 seconds untouched and then 12 more while the
    other process watched it.
  - When a renewal's answer never arrived (a timeout, a dropped connection,
    a gateway error, or the agent stopping this package while it waited),
    the package kept the old token. It sent that token again later, often
    too late for the server to accept it. Now the package records each
    renewal before it sends it. If the answer is lost, it sends the token
    once more within the 120 seconds the server allows. If that is not
    possible, it ends the sign-in as a normal sign-out and asks you to run
    `npx @heypcb/mcp login`. It no longer sends a token that the server
    would treat as stolen.
- A renewal that never left your computer (no network, connection refused,
  a TLS handshake that failed, a 503 from the server) leaves your sign-in
  unchanged, as before.
- When the agent stops this package while a renewal is in progress, the
  package waits up to 12 seconds for the answer and saves it.
- **Talk to a real board over a serial port.** Five new local tools,
  `serial_list_ports`, `serial_open`, `serial_read`, `serial_write` and
  `serial_close`, open a serial port on this computer at a baud rate, keep
  what the board sends (up to 256 KB unread), send it a line and close it.
  They run on macOS and Linux with no extra install (the system's `stty`
  sets the line), need no HeyPCB sign-in, and send nothing to HeyPCB. On
  Windows they refuse by name and point at WSL.
- **Upload Altium schematic sheets with no board.** `upload_project` also
  takes a `.SchDoc`, or the `.PrjPcb` or folder of an Altium project whose
  board (`.PcbDoc`) is not on this computer, which 0.1.14 refused
  (`unsupported_file_type`, `no_board`). HeyPCB reads the sheets' parts
  and connections into a new schematic-only project, the schematic drawn
  over a new blank board. A project's sheets go zipped with its `.PrjPcb`:
  the project file, every sheet it lists, and any sheet their sheet symbols
  name that it does not list; nothing else of the folder. A sheet a project
  lists, or a folder of them below or beside the project's, goes with the
  rest of them, since Altium connects a project's sheets as one design and
  one alone would come in cut off. A sheet that is not where the project
  says is looked for by its name in the folder uploaded, or, for a sheet
  or a folder of sheets named beside their project, only in the project's
  folder and the sheets'; a named folder's sheets the project does not take
  are named in the result. A sheet no project lists goes as it is,
  zipped with the sheets its own sheet symbols name when it has any. A
  folder with no project sends every sheet in it, read as one design, and
  the result says so. A project whose board is here imports from the board,
  wherever the project lists it; a board over 50 MB, which HeyPCB cannot
  take, no longer stops its sheets when one of them is named.
  Refused by name, nothing sent: a sheet the design needs (one the project
  lists, or one a sheet symbol names) that is not on this computer or lies
  outside the folder the upload holds, a sheet of a project whose board is
  here (upload the board: it brings the layout too), more than 200 sheets,
  a project file HeyPCB's import would misread (saved as UTF-16, or as
  UTF-8 naming a sheet it would not find), one over 4 MB or one it cannot
  read, two boards of the name a project lists, and a folder a search could
  not read or would have to enter more than 5,000 folders of
  (`folder_too_large`). A project file or folder above the sheets that
  cannot be read is named in a note and does not stop the upload.
  `dry_run: true` previews the sheets by the paths and sizes the upload
  sends, and refuses what the upload refuses before it reads anything: a
  link out of the folder, more than 200 MB in all, a sheet it cannot
  measure.
- **A board's folder is searched whole, or refused by name.** A folder
  searched for a board that holds more than 5,000 folders, or one it
  cannot read, is refused naming the move (pass the design's own folder)
  instead of being decided from the part of it the search read. Files are
  never counted: a folder of 5,000 exported files is searched whole.
- **A folder the first search finds nothing in is read whole, or refused
  by name.** When `upload_project` finds no KiCad project, Altium project or
  board in a folder, it reads the folder again as HeyPCB's import reads one,
  to 5,000 folders: an Altium design there (its sheets, or a board found by
  its name) is sent; a folder it could not read whole is refused naming the
  move (`folder_too_large`, `project_file_unreadable`) instead of
  `no_project`.
- **An Altium project's documents are found as Windows finds them.** A
  `.PrjPcb` that lists its board or sheets in another case or accents than
  the disk spells them now goes zipped with them, under the disk's own
  names; one saved as UTF-16 sends the board it lists, as it is. A board
  the project lists outside its own folder is sent alone, as the project
  says.
- **A hidden file is no board.** In a folder, macOS's `._` twin of a board
  (written beside each file on FAT and network volumes) is passed by; 0.1.14
  counted it, and asked which board was meant.
- **Exports saved at the same time keep every file.** Before, two
  `save_export` or `export_local` calls saving the same name could both pick
  it, and the second file replaced the first while both calls reported
  success. Without
  `overwrite`, each export now takes its name when the finished file is saved:
  `board.zip`, then `board-2.zip`, and so on. This works on exFAT and FAT32
  drives and on shares without hard links too. If the temporary file cannot be
  removed afterwards, the result still gives the saved path, with a
  `cleanupWarning`. Contributed by Simran Kaur
  ([mightysimran](https://github.com/mightysimran)) in
  [heypcb-mcp#36](https://github.com/HeyPCB/heypcb-mcp/pull/36).
- **`upload_project` says what to call next.** A board's result carries
  `next` (`get_board`, then `check_board`), Altium sheets' their own, and
  what the second reading of a folder or project found is said in `notes`.
  A board sent as it is also names its `path`, `file` and `format` in
  `uploaded`.

### HeyPCB's tools

- `find_part_model` and `get_part_model`: a part's real 3D model, found
  from its footprint's pads (with the transform that places it and its
  licence), and a ten-minute link to its STEP file. 1¢ a match that finds a
  model, 5¢ a file when its link serves it; the same file again that day
  costs nothing.
## 0.1.14

### This package

- **Prompts are passed on.** HeyPCB's remote server now offers prompts
  (`design_board`, `review_board`, `find_part`). The local server offers
  the prompts capability and passes `prompts/list` and `prompts/get` to the
  remote server unchanged, so an agent using `npx @heypcb/mcp` sees them too.
  Not signed in, or a remote server with no prompts: the list is empty, and a
  get says why.
- **The README and the offline tool list say what the data reads cost.**
  They said nothing, which read as free. Each priced tool now states its
  price: 1¢ for `search_parts`, `get_part`, `list_blocks`,
  `read_datasheet`, `read_page`, `search_circuit_world`, `search_library`
  and `get_library_item`; 2¢ for `check_stock` and `web_search`; 5¢ for
  `find_datasheet`; 10¢ for `clone_circuit_world_board`. The same read
  again that UTC day, a refusal or a read that found nothing costs nothing.
- **`search_library` and `get_library_item` are in the offline tool list
  and the README.** They search and read KiCad's footprints and symbols, the
  HeyPCB library and HeyPCB Verified.

### HeyPCB's tools (remote, since 0.1.11)

- New: `search_library`, `get_library_item`.
- The data reads above are priced per use.

The offline tool list and the README also name, from this release on, the
tools the server added after 0.1.8 that no release here had listed (0.1.13's
code-quality pass, first published in this release):

- **The board's firmware** (2026-11-19): `get_firmware`, `read_firmware_file`,
  `write_firmware_file`, `get_firmware_pins`, `build_firmware` and
  `simulate_firmware`. Your agent writes a board's firmware against its real
  pin map, builds it on HeyPCB, and runs it on a simulated copy of the board,
  reading back serial output, pin changes and LED activity. Builds and runs
  are free within the account's limits.
- **A case for the board** (2026-11-16): `get_product_design`,
  `get_case_constraints`, `set_part_height`, `set_product_brief`,
  `generate_enclosure`, `configure_product`, `try_product_script`,
  `get_product_build`, `list_product_versions` and `restore_product_version`.
- **Finishing and making the board** (2026-11-16): `run_board_script` and
  `list_board_scripts` (a Python script of the agent's own, judged before it
  lands), `redraw_schematic`, `tidy_tracks`, `check_stock` (stock at a build
  quantity) and `production_pack` (every file to make the board N times).
- `import_project` (2026-11-29): a board file on the computer an agent runs
  on, imported as a new project through a ten-minute upload link and one
  `curl`, for an agent connected to the remote server with no local package.
- `easyeda_step` (2026-11-07), for HeyPCB for EasyEDA, and `altium_step`,
  `altium_models` and `altium_update` (2026-11-22 to 2026-12-01), for HeyPCB
  for Altium.

## 0.1.13

Tagged, never published to npm (the publish step failed). Code-quality fixes
from a full review; its changes ship in 0.1.14.

## 0.1.12

Tagged, never published to npm (the publish step failed). Dependabot and
CodeQL security alerts closed; its changes ship in 0.1.14.

## 0.1.11

### This package

- **Every push to `main` is a release.** CI publishes the next patch version
  to npm with provenance unless `package.json` names a newer one, tags the
  commit `v<version>` and makes its GitHub release, opening with this
  file's section for that version. Before, a push published only when its
  version was new, and GitHub releases were made by hand (0.1.7 to 0.1.10
  got theirs afterwards). A re-run of a released commit publishes nothing, and a run whose
  commit is no longer `main`'s tip leaves the release to the newer run.
- **README pictures of the hexapod controller, in today's heypcb.ai
  editor.** The editor's PCB and schematic, an `ask_inky` session from
  Claude Code that added four M3 mounting holes (65 × 48 → 83 × 48 mm,
  nothing moved), the board before and after, and `preview_board` on its
  I2C bus. They replace the pictures of the ATtiny85 strip.

The package's code is the same as in 0.1.10.

## 0.1.10

### This package

- **The README opens with a new cover.** It shows a real board: a hexapod
  controller that Inky designed on heypcb.ai from one brief, with the brief,
  what `get_board` reports about the board, and its labelled 3D view. GitHub
  shows a dark version to readers in dark mode.
- **Plainer README text.** The opening, the billing caps, the ZIP upload
  limits, part-library installation and what happens when a connection drops
  are rewritten in plain words. No behaviour changed.

The package's code is the same as in 0.1.9; this release updates the README
that npm shows.

## 0.1.9

### This package

- **`unbind_kicad_project` stops syncing a folder.** It removes the folder's
  `.heypcb/workspace.json` and its entry in `workspaces.json`, and nothing
  else: the KiCad files, backups, `.heypcb-new` copies and the HeyPCB project
  stay. Calls with that project id keep running on HeyPCB without touching
  the folder. A copy of the folder bound to the same project keeps syncing.
- **A sync stops when its folder is unbound or rebound under it.** Before
  each file it writes into the folder, and before it saves the binding, a
  sync checks that the folder is still bound to its project. When it is
  not, the sync stops there (`workspace_unbound`) and the old binding is not
  written back. The call itself still runs on HeyPCB.
- **Rebinding a local KiCad folder no longer leaves its old project able to
  sync it.** After `open_kicad_project` uses `rebind: true`, calls with the
  old project id still run on HeyPCB but no longer upload, download or
  rewrite files in the folder now bound to the new project.
- **Concurrent local MCP processes keep every workspace binding.** Updates to
  `workspaces.json` are serialized across processes and replace the index
  atomically, so one agent binding a folder cannot lose another agent's
  simultaneous binding or leave a partial index behind.
- **`upload_project` accepts existing KiCad project ZIPs.** Archives are
  validated entirely in memory and repacked with only the selected project
  files, so unsafe paths, links, ambiguous projects, unsupported compression
  and archive bombs are refused without extraction. Root-level projects and
  one wrapper folder are supported, including local-only `dry_run` previews.
  ZIPs made by macOS Finder or the `zip` command work as they are.
- **`upload_project` takes boards from Altium, Eagle and EasyEDA.** It was
  `upload_kicad_project`, which refused anything but KiCad (`not_kicad`).
  An Altium `.PcbDoc`, an Eagle or KiCad 3 `.brd`, an EasyEDA `.json` or an
  EasyEDA Pro `.epro` / `.epro2` now goes up as it is, and HeyPCB's import
  converts it into a KiCad project, as the dashboard's import does. An
  Altium project's folder or `.PrjPcb` sends the `.PrjPcb` with the
  `.PcbDoc` and `.SchDoc` files it lists, zipped. A KiCad project uploads
  exactly as before, and a folder is still searched for one first. The
  result now says the `format`. The same rules hold for every format:
  nothing outside the folder, at most 50 MB, nothing `.heypcbignore` names.
  A file that is no project or board is refused as `unsupported_file_type`
  (it was `not_kicad`); `open_kicad_project` and the other KiCad tools still
  take KiCad projects only.
- **`upload_kicad_project` still works**: it is listed as the old name of
  `upload_project` and runs the same tool, so setups and allow-lists that
  name it keep working.
- **`dry_run` previews an upload** without signing in or sending files.
  Pass `dry_run: true` to `upload_project` (or the old name). It works
  for KiCad projects and for Altium, Eagle and EasyEDA boards.
- **Long export file names are cut safely.** `save_export` cut a long name
  by characters, so a name in a multi-byte script could still be too long
  for the disk, or end in half a character. It now cuts the name to 200
  bytes on a whole character and keeps the extension.
- **An unreadable workspace file no longer uploads the folder again.** When
  `.heypcb/workspace.json` could not be read (permissions, a disk error),
  the folder looked unbound and `open_kicad_project` uploaded it as a new
  project. It now refuses with `workspace_unreadable` and names the error.
- **A project link with a broken `%` escape no longer throws.** It reads as
  no project id, where it used to fail the call with an exception.
- **Refusals shorten only paths inside your home folder.** A path that only
  began with the home folder's name, such as `/Users/ann2/board` for the
  user `ann`, was shown as `~2/board`. It is now shown in full.
- **A timed-out request no longer leaves a listener behind** on the abort
  signal it was given, so timeouts under one signal no longer pile them up.

## 0.1.8

### This package

- **`fast-uri` 3.1.9.** The copy of `fast-uri` bundled with the MCP SDK's
  JSON Schema validator moves from 3.1.8 to 3.1.9. The new version fixes
  four advisories: GHSA-wjr9-j795-jxcr, GHSA-w74x-v6f9-j3xg,
  GHSA-xhq7-xmqj-769h and GHSA-333x-w4r6-6crp. None of them could be reached
  in this package. `fast-uri` only resolves references inside tool schemas
  from HeyPCB's own server, and the package checks hosts with the standard
  `URL` parser. Nothing else in the package changed.

### HeyPCB's remote server

- `set_board_rules` accepts smaller rules, down to what JLCPCB builds at all
  for the board's layer count. On 1–2 layers the floor is 0.10 mm track and
  clearance and a 0.25/0.15 mm via with a 0.05 mm ring. On 4 or more layers
  it is 0.09 mm track and clearance, with the same via. The floor was
  0.127 mm with a 0.45/0.30 mm via. A value under the floor is still refused
  (`below_fab_floor`), never clamped. `fab: "jlcpcb"` still applies 0.127 mm
  and 0.45/0.30 mm vias. At JLCPCB, 0.10 mm track and space is still
  standard price. Two of the new values cost more there. A via under 0.45 mm
  across with a 0.20–0.25 mm hole, or any via hole under 0.20 mm, is a paid
  option. 0.09 mm track and space adds 20% to the order on 4–8 layers and
  30% on 10 or more.
- `check_board` handles a clearance finding between pads of the same footprint
  differently. It now suggests `set_board_rules` with a clearance as low as
  0.10 mm, where it used to stop at 0.127 mm.

## 0.1.7

### This package

- **Names the agent that drives it.** After your agent's `initialize`, every
  request to HeyPCB carries the agent's own name (its `clientInfo` title,
  else its name; one line, at most 80 characters) in an `X-HeyPCB-Agent`
  header. A board's history then reads "with Claude Code on <computer>"
  instead of "with an agent on <computer>". With a personal key, the history
  names neither.
- **Codex uses the local server.** Since codex-cli 0.165, Codex cannot sign
  in to the remote server. The README gives Codex the local server in one
  paste (`codex mcp add heypcb -- npx -y @heypcb/mcp && npx -y @heypcb/mcp login`)
  and a troubleshooting row for Codex's short environment.
- The tool list shown before you sign in describes `route_board`,
  `get_netlist`, `set_board_rules` and `move_part` as they work now.
- The README lists every HeyPCB tool. The duplicate Environment and
  Development sections are gone.

### HeyPCB's remote server

- `move_part` on a routed board keeps the routing. It takes only the track
  segments the move would leave hanging. Its result names the nets the move
  left open (`unconnected.nets`) and the `route_board` call, with `nets` and
  `groundPlane: false`, that routes only those, keeping every other track,
  via and pour. On an imported board the copper is its author's: the move
  takes none of it, and the result counts what now ends in the air
  (`dangling.new`).
- `get_netlist` gives each net's current grade where its class states a
  current: `ok`, `thin`, `undersized`, `no_width` or `no_layer`, with the
  current, the width, its capacity and the width the current needs.
  `currentGraded: false` means not graded, never a pass.
- `set_board_rules` sets the board's construction and look: `flex` (a
  polyimide FPC board), `coverlay`, `thicknessMm`, `copperOz`, `material`,
  `maskColor`, `silkColor` and `finish`. On a flex board, `fab: "jlcpcb"`
  applies JLCPCB's FPC rules.
- `get_board` names all of a board's stages, including `artwork` (artwork and
  no parts) and `unmeasured` (copper with no DRC of the board as it stands,
  or a read that failed; never a pass).
- HeyPCB's sign-in answer (401) gives Codex users the step to run, from any
  version of this package.

## 0.1.6 and earlier

Each earlier release is described by its release commit in this
repository's history.
