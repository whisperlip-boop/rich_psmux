# Next versions after Rich 1.1.5 / Pixel 1.0.5 (sorted by ceo 2026-12-17; replaces backlog_rich-pixel_2026-12-16.md)
Sources: the 2026-12-16 backlog, reports of 2026-12-17 (rca-window, cr-final-rich5, qa-rich5, dev-pixel5, arch-pixel5,
des-pixel5), Rich docs/backlog.md, Pixel docs/architecture.md 8.11. ASCII only. Items closed in 1.1.5 / 1.0.5 left out.

## Rich - next update (1.1.6)
- FIX UI-thread stalls of 5-22 s (cause of the "Not responding" window, 2026-12-14 and 12-16): move log() and
  pollHooks file I/O off the UI thread (async or worker logger with exit flush), rotate hooks events.jsonl.
  PRECONDITION: read the 1.1.5 "slow sync file I/O" warn lines from a real week first (which file, how long).
- INVESTIGATE what ended the process on 2026-12-14: (a) Electron single-instance handling killed the hung instance on
  relaunch, (b) user End task. Needs the user's memory of 18:41 local, or a throwaway Electron repro.
- LIMIT break-pane retry every 30 s is unbounded; a missing reply can hold that tab's refresh up to 10 s per retry.
  Act when a real "giving up" line appears in a log.
- LIMIT nudge: stays one column narrow if the second restore also fails on the last attempt.
- LIMIT busy ack: unknown whether Electron delivers second-instance before ready / while quitting; if not, a launch
  in that phase still shows the no-answer notice (same as 1.1.4).

## Rich - user checks on the installed 1.1.5
- Lead pane width AND height restore with 4+ teammates; relaunch while the app is starting or quitting (no notice
  expected); app.log lines "slow sync file I/O" after a heavy team session.
- Still open from 1.1.4: system menu (Alt+Space), title-bar right-click, held title-bar press, no-answer dialog,
  save dialog, About layout in long locales.

## Rich - later
- Automatic handling of a hung instance; stack of the hung thread in the hang-watch line.
- Usage: stale statusline value after restart until the first refresh; one-window record blanks the other row.
- Lines printed while the lead pane was narrow stay wrapped.
- Log mask edges (8.3 short names, URL-encoded profile path, quoted values with spaces); old app.log files keep
  typed-text fragments.
- 12 `shortcut:` limits: act only when reported. Taskbar shows the default Electron icon (cause not investigated).

## Pixel - next update (1.0.6)
- FEATURE character variety (user 2026-12-17: characters are individual but still look alike): expressions, poses,
  outfits, items. Proposal: Pixel repo docs/resume/des-variety_pixel-1.0.6-characters.md (designer, in progress).
  User references are in the git-ignored kairo\ folder: inspiration only, never copied, never committed.
- ART thin desk monitors (user 2026-12-17, "some day, not urgent"): today's monitor is as thick as a monitor plus
  the PC body; wanted a thin LCD-like panel seen from front and back (user reference: the monitor-only crop the user is adding to
  the kairo\ folder as Image3, taken from Image2.jpg, front and back views; inspiration only). KEEP the current screen effects and the blinking light on the back.
  Preview first. Check desk footprint, the cup/kit positions on the desk and every test that pins monitor pixels.
- Character variety: user questions still open (share of existing looks that may change, idle habits seated only
  or not, traits that are off-limits); recommended scope = idle habits, hair shapes past the head box, height
  -1/0/+1 px, resting faces and facial hair.
- TUNE after the user has seen 1.0.5 live (previews were waived): bulb filament contrast (white on yellow glass is
  about 1.3:1), growth arrow/number, chair kinds, expression poses (seated angry with crossed arms), expression
  trigger set B false hits (word-list guess), mascot rate (about 1.5/hour, about 2 min).
- CHECK growth band over props in layouts other than the default 4-member room.
- LIMIT a single mascot can sparkle if the 5th completion lands seconds before it enters.
- LIMIT mascot kit items reach up to 6 px sideways / 12 px up but the free-space check covers 3 tiles.
- TEST the pet half of the mascot stop-tile test may pass without the fix (robot half is proven).
- LIMIT panes without hooks count nothing toward growth (commits, tokens, tasks).

## Pixel - user checks on the installed 1.0.5
- Mascot actually appears 1-2 times an hour while a teammate is present; bulb filament motion is visible; growth
  number counts down; chairs differ per desk; an exited lead walks out; calendar date number position.
- Still open from 1.0.4: away card (Win+L, minimize, 5 min); bulb state after restart; white dock on light walls.

## Pixel - later
- Dark-mode scene; pause/stop from the info card (security review first); core "tab closed" signal and cards
  fallback after add-on failure (need Rich core changes).
- 13 px clock; more emotions (panic, eureka, relief ...), theme per folder, southern-hemisphere season, regional
  events; idea list 8.5 (about 30 unscheduled items).
- Known limits from 1.0.1-1.0.2: background-subagent tool starts counted as the lead's; add-on errors not in the
  log file; an open info card blocks hover and clicks.

## Assessment (ceo)
After 1.1.5 / 1.0.5 no known defect is open in either product except the Rich UI-thread stall, which is the one item
worth a 1.1.6. Pixel's remaining work is taste (character variety, tuning from live use), not defects.
