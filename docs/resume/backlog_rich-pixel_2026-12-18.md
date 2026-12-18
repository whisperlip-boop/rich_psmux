# Next versions after Rich 1.1.6 / Pixel 1.0.6 (sorted by ceo 2026-12-18; replaces backlog_rich-pixel_2026-12-17.md)
Sources: the 2026-12-17 backlog, reports of 2026-12-18 (inv-stall, cr-stall, qa-stall, g3-stall, des-review,
cr-variety, qa-variety, g3-variety), Rich docs/backlog.md, Pixel docs/architecture.md 8.12. ASCII only.

## Rich - next update (1.1.7)
- READ one real week of 1.1.6 app.log: "slow sync file I/O: <label>" (11 labelled sync sites) and "slow async file
  I/O" lines. Goal: why file calls stall at all (guess: on-access scanning or disk load) and which site caused the
  unattributed 3.8 s block of 2026-12-17. Then decide whether the 2.5 s / 10 s / 30 s timers and debounced saves
  go async (inv-stall plan WP3).
- INVESTIGATE 2026-12-14: user testimony = the hung window vanished by itself, relaunch 1 showed nothing, relaunch 2
  worked. Fits "windowless old process still held the lockfile" (guess). What removed the window is unknown.
  Needs a throwaway Electron 45 repro.
- LIMITS new in 1.1.6: queued log lines lost on hard kill / native crash; the batch in flight at quit can land
  after the exit lines or be lost; a stalled hook read holds that tab's input chain; diagnostics export after a
  3 s flush timeout carries a "tail may be incomplete" header.
- LIMITS kept: break-pane retry every 30 s unbounded; nudge stays one column narrow if the last restore fails;
  busy ack unknown before ready / while quitting.

## Rich - user checks on the installed 1.1.6
- No "Not responding" window under a heavy team session; app.log shows the new slow-I/O labels.
- Still open: lead pane width AND height restore with 4+ teammates; system menu (Alt+Space), title-bar
  right-click, held title-bar press, no-answer dialog, save dialog, About layout in long locales.

## Rich - later
- Automatic handling of a hung instance; stack of the hung thread in the hang-watch line.
- Usage: stale statusline value after restart; one-window record blanks the other row.
- Lines printed while the lead pane was narrow stay wrapped. Log mask edges. Taskbar shows the default Electron icon.

## Pixel - next update (1.0.7)
- FEATURE prop actions (user 2026-12-18): today a member walks to a prop and only stands looking. Wanted: take a
  book from the shelf and read, take a can from the vending machine and drink, brew coffee at the pot and drink,
  make copies at the copier. Estimate: Pixel docs/resume/est-prop-actions_pixel-1.0.7.md. All four = L (about 10
  frames / 14 files / 900 lines); cheapest = book + coffee at the existing coffee spot = S. All props are on the
  west wall (back view), so every action needs a turn-to-the-room step. Copier exists only in 9+ slot offices and
  is not a walk target; the pot has no spot of its own. Preview first. User decision on scope still open.
- ART thin desk monitors (user 2026-12-17, not urgent): thin LCD-like panel front and back; keep screen effects
  and the blinking back light. Preview first.
- VARIETY follow-ups: in-app check of desk occlusion, neighbour overlap, back wall; full beard on vivid hair reads
  as a balaclava; spiky on short brown hair may read as ears; hair2 hidden under role hats; lash hidden under
  brows; leanBack elbows vs grey chair back; seated sitRead / stretch were dropped (rework if wanted).
- TUNE from live 1.0.5 / 1.0.6 use: bulb filament contrast, chair kinds, expression poses, trigger set B false
  hits, mascot rate, habit share (measured 5.5 % seated / 8.4 % standing of idle time).
- LIMITS kept: single mascot sparkle timing; mascot kit items vs free-space check; pet half of the mascot
  stop-tile test; panes without hooks count nothing toward growth; no way to see points to the next growth level
  (indicator removed on the user's request).

## Pixel - user checks on the installed 1.0.6
- HUD without the growth indicator; new looks (hair, heights, facial hair); idle habits seated and standing.
- Still open: away card (Win+L, minimize, 5 min); bulb state after restart; white dock on light walls.

## Pixel - later
- Dark-mode scene; pause/stop from the info card (security review first); core "tab closed" signal (Rich core).
- 13 px clock; more emotions; theme per folder; southern-hemisphere season; regional events; idea list 8.5.
