# Next updates and deferred items - Rich and Pixel (sorted by ceo, accepted by the user 2026-12-16)
Sources: Rich docs/backlog.md, Pixel docs/architecture.md (1.0.4 backlog A/B, 8.5, 8.6, 8g), latest resume notes,
`shortcut:` comments. Items closed on 2026-12-16 are left out. ASCII only (write hook).

## Rich - next update (1.1.5)
- DEFECT window loss of 2026-12-14: find the cause (no behaviour change until found). backlog.md:8-9
- DEFECT teammate left in the lead window after break-pane gave up keeps its split share, never gets the card size. :34
- DEFECT no-answer notice false positive (instance still starting, or exit > 8 s); a "busy" ack would separate them. :44-46
- DEFECT wait ending and restarting in one hook batch keeps the old timer; reminder may come early. src/renderer/tabs.ts:139
- LIMIT lead pane shrunk only in height is not restored (width only). :30-31
- LIMIT nudge: window stays one column narrow if the last attempt fails. :32-33
- TEST unit test for the width episode counter.
- DOC commit the uncommitted Rich resume notes.

## Rich - user checks on the installed 1.1.4
- Lead pane width restore with 4+ teammates ("giving up" in the log = report).
- System menu (Alt+Space), title-bar right-click, held title-bar press, no-answer dialog, save dialog, About layout
  in long locales.

## Rich - later
- Automatic handling of a hung instance; stack of the hung thread in the hang-watch line.
- Usage: stale statusline value after restart until the first refresh; one-window record blanks the other row.
- Lines printed while the lead pane was narrow stay wrapped.
- Log mask edges: 8.3 short folder name, URL-encoded profile path, quoted value with spaces, accepted edge shapes.
- Old app.log files (1.1.3 and older) keep typed-text fragments (export strips them; files not rewritten).
- 12 `shortcut:` limits (teammates > 32, lines > 256 KB, worker log rotation, PATH changed after session creation,
  pid reuse, clock jump, execShim argument shapes ...): act only when reported.

## Pixel - next update (1.0.5)
- FEATURE expressions: angry, scolded, apologetic; define the trigger first (e.g. lead sends change requests;
  rework caused by the lead = lead apologetic).
- FEATURE visible growth progress (points to the next level). Thresholds stay 25 / 100 / 300 / 800 (user decision).
- FEATURE more chair kinds, independent of growth.
- CHECK growth counting: are teammates' commits and tokens counted, and into which folder (the `count` flag was
  not traced).
- DEFECT duplicate-name panes keyed by pane id: desk not stable across restarts (review n3).
- DEFECT gone lead keeps standing while any pane remains (8.5 item 44).
- DEFECT door nits: called-off turn-round, doorFree not released, back-dated out act (8.5 item 41).
- DEFECT vitest flake: 20 s timeouts in pixel-sky / pixel-kasi under load.
- CLEANUP remove dead addNames (officeStore.ts:162) and move its tests.
- TEST vacuum give-way with a real walk (n4); wall wiring, coats south shift, fireworks south start; balloon tests;
  banner/clock no-shared-pixel test over all clock states and seollalBunting.

- NITS from the 1.0.4 final review (cr-pixel2 round 2): N1 model/vacuum.ts:74 approachOf treats a desk as 2x1, use
  tilesOf(d.at, deskSize(lay, d)) (latent); N2 office/validate.ts:49 the dock exemption also skips rule 10, comment
  names bounds only, no broken-fixture test that other props still fail; N3 pixel-vacuum full runs only for the
  0-8 tier; N4 pixel-scene no longer pins the LIT hover and OFF non-hover grids; N5 stale comment model/away.ts:76
  and the 8.10 run time (measured 12.6-40.1 s).
- MINOR (QA round 2): pet and robot can rest on one tile briefly (once in 72 h simulated); let stepVac give way when
  the pet's resting tile equals its own.
- FLAKE list now also has pixel-shoulder (20 s timeout under load).
- DOC 8.10 P4 "developer checks first" (1)-(3) have no record.

## Pixel - user checks on the installed 1.0.4
- Away card really appears (Win+L, minimize, 5 min); bulb state survives a restart.
- White dock against light walls / light themes; HUD hover ring on near-white floors (cursor is the only cue there).

## Pixel - later
- Dark-mode scene; pause/stop from the info card (security review before any build); core "tab closed" signal and
  cards fallback after add-on failure (both need Rich core changes).
- 13 px clock with the N0/N2 certificate slots moved.
- More emotions (panic, eureka, relief ...), costumes and mascot enrichment, theme per folder, southern-hemisphere
  season, regional events.
- Idea list 8.5 (about 30 unscheduled items: stuck alert, usage forecast, waiting queue, session report, mini mode ...).
- Known limits from 1.0.1-1.0.2: background-subagent tool starts counted as the lead's; add-on errors not in the
  log file; an open info card blocks hover and clicks.
- Taskbar shows the default Electron icon (cause not investigated).

## To reconcile (docs disagree)
- Bidi override characters in file names, and the wording review of fil / es-419 / ml / gu: open in Pixel
  architecture.md:7495-7497, done (R7, R8) in Rich backlog.md. Check and fix the stale doc.
- Pixel architecture.md 8.6 lists for 1.0.1 / 1.0.2 carry no done marks; some may already be finished.
