/**
 * The remote server's tool NAMES, listed while it cannot be asked (not signed
 * in yet, or unreachable), so an agent still sees what HeyPCB does and gets a
 * refusal that says how to connect when it calls one. As soon as the remote
 * server answers, its own list replaces this one (names, schemas and
 * descriptions 1:1) and the client is told the list changed.
 *
 * Only names and one-line summaries live here — never schemas or logic: the
 * remote server owns those.
 */
import type { Tool } from "@modelcontextprotocol/sdk/types.js";

const OFFLINE = " (HeyPCB is not connected yet: calling this explains how to sign in. The full description arrives once it is.)";

const NAMES: Array<[string, string]> = [
  ["whoami", "Your HeyPCB account, plan, balance and what can run."],
  ["list_projects", "Your HeyPCB boards: id, name, last update, web link."],
  ["create_project", "Create an empty HeyPCB board project."],
  ["build_board", "Design a whole PCB from a plain-language brief: schematic, parts, placement, routing and checks."],
  ["ask_inky", "One turn of Inky, HeyPCB's design agent, on a project: a question or an edit."],
  ["wait_for_turn", "Wait for a running Inky turn and return its result."],
  ["answer_decision", "Answer a decision Inky asked for (for example approve the layout)."],
  ["get_board", "Board facts: layers, size, parts, nets, routed %, DRC/ERC counts, fab readiness, web link."],
  ["get_board_image", "A picture of the PCB (top or bottom), a schematic page or the 3D view."],
  ["check_board", "Run DRC, ERC and the placement check, the full verification, or the fab check, with findings."],
  ["route_board", "Autoroute the board, or only the nets you name, and return the result."],
  ["place_parts", "Re-place the board's parts."],
  ["export", "Gerbers, KiCad project, BOM, pick-and-place or STEP as a short-lived download link."],
  ["read_design", "Read the design or a schematic/board file's text for inspection."],
  ["undo", "Undo the last change to a project."],
  ["estimate", "The price of an operation before running it."],
  ["import_project", "Imports a board file from this computer as a new HeyPCB project, with its parts, nets, tracks and vias."],
  // The design harness: your agent designs the board itself with HeyPCB's
  // parts library, proven blocks and checks. Free, rate-limited.
  ["search_parts", "Find real, orderable parts: LCSC stock and price, verified footprints, KiCad symbols. Costs 1¢ a search."],
  ["get_part", "A part's pins and facts: an LCSC part card, a KiCad symbol's pins, or a part on the board. Costs 1¢ a part (a part on your own board is free)."],
  ["add_parts", "Add parts to the board's design; the board places them."],
  ["remove_parts", "Delete parts from the design and the board."],
  ["set_part_value", "Change one part's value in place."],
  ["source_parts", "Give every unsourced part an orderable LCSC part."],
  ["connect", "Connect pins (REF.PIN) into named nets."],
  ["disconnect", "Remove pins from every net they are on."],
  ["list_blocks", "HeyPCB's proven circuit blocks (USB-C power, regulators, MCU modules…). Costs 1¢ a read."],
  ["add_block", "Add a proven circuit block to the design."],
  ["set_net_class", "Set a net class: width, clearance, current, impedance, differential pairs."],
  ["rename_net", "Rename a net."],
  ["set_no_connect", "Toggle a no-connect flag on a pin."],
  ["get_netlist", "Every net with its pins, class, drivers and current grade."],
  ["get_design_summary", "The design in one compact read: parts, nets, counts, unsourced parts."],
  ["get_schematic", "One schematic page as text, with the page list."],
  ["get_capable_pins", "Which MCU pins can carry a function (UART, I2C, SPI, PWM…) and are free."],
  // The board layout tools: your agent shapes and lays out the board itself.
  // Free, rate-limited; check_board's findings each name the call that fixes them.
  ["set_board_outline", "Set the board's outline in mm (rect, rounded, circle, polygon…), with corner mounting holes."],
  ["set_board_rules", "Set the copper layers, HDI, metal core or flex, thickness, colours and finish, and the design rules, e.g. JLCPCB's."],
  ["move_part", "Move parts on the board: x/y, a shift, beside a pin, against an edge; a routed board keeps its routing."],
  ["lock_parts", "Pin parts where they are so place_parts keeps them."],
  ["unlock_parts", "Release locked parts."],
  ["add_ground_pour", "Pour the GND plane once routing is finished."],
  ["add_text", "Write text on the board (silkscreen, copper or mask)."],
  ["add_mounting_hole", "Put a screw hole (M2–M4) on the board."],
  ["get_board_layout", "The layout in one read: outline, layers, rules, every part's place, rotation, side and box."],
  // Seeing, placement intent, history, copper and the playbook (2026-10-15).
  ["preview_board", "A CAD view of the board: chosen layers, highlighted nets and parts, open connections, cropped."],
  ["inspect_net", "A net measured: status, copper per layer, vias, every open connection pin to pin."],
  ["inspect_part", "A part measured: place, edge gaps, neighbours, open pins, the nearest cap to each supply pin."],
  ["check_placement", "Grade the placement: decoupling, crystals, connectors at edges; each finding names its fix."],
  ["set_placement_rules", "Say where parts go: edges, locks, caps by a pin, signal chains, rings and grids."],
  ["preview_placement", "Plan a re-place on a copy and show it before anything moves."],
  ["apply_placement", "Land a previewed placement plan exactly, as one undoable change."],
  ["list_history", "Every change the board can go back through, and what redo can put back."],
  ["restore_board", "Put the board back to any point in its history, in one guarded call."],
  ["redo", "Put back changes undo or restore_board took back."],
  ["save_checkpoint", "Save the whole board under a label, past the 50 changes the history keeps."],
  ["delete_checkpoint", "Delete a saved checkpoint."],
  ["rip_up_net", "Delete a net's tracks and vias so it can be routed again."],
  ["add_pour", "Pour copper on any net and layer, once routing is finished."],
  ["remove_pour", "Take a copper pour off the board."],
  ["add_keepout", "Keep an area clear of tracks, vias, pads, pours or parts."],
  ["stitch_vias", "Stitch a net's pours together with a grid of vias."],
  ["tidy_tracks", "Straightens tracks already on the board: collinear fragments become one segment, and a staircase becomes one exact 0/45/90 run when it still clears."],
  ["tune_lengths", "Match lengths of a bus or a differential pair with meanders, kept only when DRC holds."],
  ["check_routing", "Grade routed copper against pairs, matched lengths and impedance the net classes state."],
  // A script of the agent's own when the router stalls (2026-11-16).
  ["run_board_script", "Runs a Python script against a scratch copy of the board and applies it only when the accept gate says the board is no worse."],
  ["tidy_silkscreen", "Re-place every silkscreen designator beside its part, clear of pads and openings."],
  ["rename_part", "Rename a designator everywhere: design, nets, schematic and board."],
  ["tidy_schematic", "Re-lay the schematic's hand-placed symbols with HeyPCB's own layout."],
  ["redraw_schematic", "Draws the schematic again from the design, then checks the netlist, updates the board and runs ERC."],
  ["check_stock", "Says whether this board can be built N times: stock, order quantity, price and alternates for each BOM line. Costs 2¢ a stock check."],
  ["list_board_scripts", "Lists board scripts that made a board like this one better, from HeyPCB's shared library and this account's kept scripts."],
  ["production_pack", "Builds everything needed to make this board N times as one zip, and says what is in it."],
  ["get_product_design", "Reads the board's product document and its latest build before either is changed."],
  ["get_case_constraints", "Says what the enclosure needs from the board, and whether the placement already satisfies each need."],
  ["set_part_height", "Records the measured height of one part, and optionally its mating plug's opening, so the case uses that height."],
  ["set_product_brief", "Records what this product is and what the user decided, so later builds start from those words."],
  ["generate_enclosure", "Designs and builds the case for this board, or revises the case it has, and checks it."],
  ["configure_product", "Changes the product at its current revision in one save and one build."],
  ["try_product_script", "Tries a build123d script part on a scratch copy of the product before it is saved."],
  ["get_product_build", "Reads a product build's verdict, findings and files, or where a build that is still running is."],
  ["list_product_versions", "Lists the product document's saved versions, newest first."],
  ["restore_product_version", "Restores the product document to a saved version as a new revision, then builds it."],
  // The board's firmware: its files, pins, build and simulator (2026-11-19).
  ["get_firmware", "Reads the board's code in one pass: files, project kind, MCU, where it is built and the last build."],
  ["read_firmware_file", "Reads one file of the board's code as text, with the version a later write must name."],
  ["write_firmware_file", "Writes one file of the board's code, or this board's starter PlatformIO project."],
  ["get_firmware_pins", "Lists the MCU pins, buses and what the design puts on them, so firmware is written for this board."],
  ["build_firmware", "Compiles the board's firmware on HeyPCB's engine and returns errors, sizes and the files it made."],
  ["simulate_firmware", "Builds the board's firmware and runs it on a simulated copy of this board for a bounded time."],
  ["get_guide", "The playbook for designing a board with these tools yourself."],
  ["stop_turn", "Stop a running Inky turn at its next step."],
  // Inky designing inside an EasyEDA Pro project, for the HeyPCB for EasyEDA helper (2026-11-07).
  ["easyeda_step", "One step of Inky designing inside the user's EasyEDA Pro project, for the HeyPCB for EasyEDA helper."],
  // Inky working inside an Altium Designer session, for HeyPCB for Altium (2026-11-22).
  ["altium_step", "One step of Inky working inside the Altium Designer session on the user's PC, for HeyPCB for Altium."],
  // The models an admin's or founder's Altium step may name (2026-11-28).
  ["altium_models", "The models this account may name in altium_step, for HeyPCB for Altium's model picker."],
  // The HeyPCB for Altium app's update check (2026-12-01).
  ["altium_update", "Whether a newer HeyPCB for Altium app is offered to this account, and where to fetch it."],
  // A part's datasheet found and read on no board, for an agent inside another editor (2026-11-22).
  ["find_datasheet", "Finds a part's datasheet PDF on the web and returns the text of its first pages. Costs 5¢ a search."],
  ["read_datasheet", "Reads the text of a datasheet PDF at a public web address. Costs 1¢ a datasheet."],
  ["web_search", "Searches the web and reads the first results, for an agent whose editor holds no HeyPCB board. Costs 2¢ a search."],
  ["read_page", "Reads one public web page as text. Costs 1¢ a page."],
  // Circuit World: a published board found, and one its licence lets go copied into your account (2026-11-29).
  ["search_circuit_world", "Finds published Circuit World boards that match what the user wants. Costs 1¢ a search."],
  ["clone_circuit_world_board", "Copies a published Circuit World board into the user's account as a new project. Costs 10¢ a copy."],
  // HeyPCB's libraries: footprints, symbols and parts as KiCad text, a land and a pin table, with their licence (2026-12-13).
  ["search_library", "Searches KiCad's footprints and symbols, the HeyPCB library and HeyPCB Verified by package, name or part number. Costs 1¢ a search."],
  ["get_library_item", "Reads one footprint, symbol or part as KiCad text plus its land (pads in mm) or its pin table, with its licence. Costs 1¢ a read."],
  // A part's real 3D model by its footprint's land, and a link to its STEP file, on no board (2026-12-13).
  ["find_part_model", "The real 3D model HeyPCB holds for a footprint, from its pads: ranked candidates with the transform that places each and its licence. Costs 1¢ a match."],
  ["get_part_model", "A short-lived download link to a model's STEP file, with its licence. Costs 5¢ a file, when its link serves it."],
];

export const OFFLINE_CATALOG: Tool[] = NAMES.map(([name, summary]) => ({
  name,
  description: summary + OFFLINE,
  inputSchema: { type: "object", properties: {}, additionalProperties: true },
}));
