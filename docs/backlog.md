# Rich psmux backlog

## 1.1.4 backlog

Recorded at the 1.1.3 release (2026-12-15). Line numbers in entries marked done or added in 1.1.4 refer to
`feat/1.1.4` on 2026-12-16; the others refer to the 1.1.3 release commit.

- **Window loss of 2026-12-14** (R1, waiting): find the cause from the 1.1.3 diagnostics (app.log lines, local crash
  dumps, hang-watch lines) before changing any behaviour.
- **Launch against a hung instance** (R2a done in 1.1.4): the refused launch shows a "not responding" notice and
  quits; nothing is killed (`acquireSingleInstanceLock`, `lockNoAnswer`, `src/main/index.ts:2062`). Still open: any
  automatic handling of the hung instance, not without knowing what it does to the running sessions.
- **Profile paths in the local log** (R3, done in 1.1.4) in one place instead of per line: `log()`
  (`src/main/logger.ts:21` homeMask) masks the user folder in every line (`\` and `/` forms, the MSYS / WSL spelling,
  the 8.3 short form of its last folder, the encoded projects folder name such as `C--Users-<name>`, and the
  percent-encoded file-URL spelling) as `%USERPROFILE%`. The hang-watch worker writes app.log on its own but its lines
  hold only counts and times, so it is not masked.
- **argv mask** (R4, done in 1.1.4): forward-slash and 8.3 (short name) forms of the profile path are masked
  (`argvSummary`, `src/main/diag.ts:36`, through homeMask).
- **Ack cleanup** (R5, done in 1.1.4): `lock-ack` / `lock-ack-<pid>` names are matched with a regex
  (`clearLockAcks`, `src/main/diag.ts:348`).
- **Hang watch** (R6a done in 1.1.4): it starts as soon as the single-instance lock is held, before `ready`
  (`src/main/index.ts:2089`). Still open: the line has no stack of the hung thread.
- **Bidi override characters in file names** (R7, done in 1.1.4): `clean` (`src/main/activity/transcript.ts:37`)
  drops U+202A-202E and U+2066-2069.
- **Usage value drifts down after a reload** (R13, done in 1.1.4): a stale statusline record no longer lowers a live
  window (`mergeWindow`, `src/shared/usage.ts:53`; cause in `docs/resume/rca-usage_2026-12-16_10-40-57.md`).
- **Usage after a restart, known limit**: until the startup refresh succeeds, a stale statusline value can still show
  (the statusline writer does not merge; only the reader does).
- **Lead pane width, known limits** (fixed in 1.1.4 by `reapplyNarrowed`, `src/main/psmux/sessionManager.ts`): a pane
  shrunk only in height is not restored (width only, because of the N-1 rows quirk).
- **Lead pane width nudge, known limit**: if the restoring resize-window after the cols-1 nudge fails on the last
  attempt, the window stays one column narrow until the card size changes.
- **Teammate left in the lead's window** after break-pane gave up keeps its split share and never gets its card size.
- **Lines printed while the lead pane was narrow** stay wrapped (Claude Code hard-wraps them); only new output is wide.
- **Usage record with one window**: a record that holds only one window blanks the other row (as before 1.1.4).
- **Wording review** (R8, done in 1.1.4): fil, es-419, ml, gu.
- **Diagnostics export** (R12, done in 1.1.4): About > Logs > Export Diagnostics (`app:exportDiagnostics`,
  `src/main/index.ts:1685`; text built by `diagnosticsText`, `src/main/diag.ts:249`).
- **Log mask, known limit**: a projects folder name built from the 8.3 short path (e.g. `C--Users-SOMEON-1-proj`) is not
  masked (`src/main/logger.ts:34` matches only the encoded long name).
- **Log mask, known limit**: the URL-encoded form of the profile path with encoded separators (`C:%5CUsers%5C<name>`)
  is not masked (`src/main/logger.ts:21` homeMask).
- **No-answer notice, false positive**: the notice also shows when the running instance is still starting (no window
  yet, so no ack) or takes more than 8 s to exit (`src/main/index.ts:2062`). A "busy" ack from the running instance
  would tell these apart.
- **Diagnostics secret mask, known limit**: a quoted value with spaces (`password: "two words"`) is redacted only up
  to the first space (`secretMask`, `src/main/diag.ts:206`).
- **Export and log masks, accepted edges** (gate3 final review): the export's head-line cut keeps made-up shapes the
  old logs never had (`head=send-keys #abc`, a tab after the name, `_` or a digit in the name); `PWD=` lines are
  redacted as `pwd`; a `#` in the home folder name is not covered in its file-URL form.
- **Old app.log fragments**: app.log files written by 1.1.3 and older still hold typed-text and pane-content
  fragments from control-mode lines (`head=`, `(head: `, `lines [`). The diagnostics export strips them; the log
  files themselves are not rewritten.
- **False "main thread blocked" lines (R9, checked in code)**: no dialog the app opens can cause one: every dialog in
  `src/main` is the async Promise form (no `*Sync` dialog), and there is no `Menu.popup`, tray or app menu (the window
  menu is removed). The hang watch writes its first line about 4-6 s after the heartbeat stops (`hangStep`,
  `src/main/diag.ts:394`), not 8 s. Still not verified on a live app: the system menu (Alt+Space), right-click on the
  title bar, a held title-bar press.
