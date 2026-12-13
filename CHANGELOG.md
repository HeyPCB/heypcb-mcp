# Changelog

Releases of `@heypcb/mcp`, newest first. HeyPCB's own tools live on its
remote server and change there, whichever version of this package you run.
Each release also lists the tool changes since the previous release that an
agent will notice.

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
