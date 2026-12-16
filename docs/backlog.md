# Rich psmux backlog

## 1.1.4 backlog

Recorded at the 1.1.3 release (2026-12-15). Line numbers refer to the 1.1.3 release commit.

- **Window loss of 2026-12-14**: find the cause from the 1.1.3 diagnostics (app.log lines, local crash dumps,
  hang-watch lines) before changing any behaviour.
- **Launch against a hung instance**: today the launch is lost silently after about 28 s. Design the handling;
  no automatic kill of the hung instance without knowing what it does to the running sessions.
- **Profile paths in the local log**: done in 1.1.4 in one place instead of per line: `log()` (`src/main/logger.ts`)
  masks the user folder in every line (`\` and `/` forms, the 8.3 short form of its last folder, and the encoded
  projects folder name such as `C--Users-<name>`) as `%USERPROFILE%`. This covers the `app ready (data=...)` line and
  the `failed: ${errMsg(e)}` lines, which keep their full messages. The hang-watch worker writes app.log on its own
  but its lines hold only counts and times, so it is not masked.
- **argv mask**: also mask forward-slash and 8.3 (short name) forms of the profile path (`argvSummary`,
  `src/main/diag.ts:35`).
- **Ack cleanup**: match the `lock-ack-<pid>` file names with a regex instead of a prefix (`src/main/diag.ts:229`).
- **Hang watch**: nothing is logged before `ready`; the line has no stack of the hung thread.
- **Bidi override characters in file names**: `clean` in `src/main/activity/transcript.ts:38` keeps U+202A-202E and
  U+2066-2069.
- **Usage value drifts down after a reload** (user, 2026-12-15): right after a reload the usage shows the correct
  value; some time later it shows 1-2 % less. Seen on a capture: session limit 29 % at "resets in 1 h 39 min", then
  28 % at "1 h 38 min", both stamped "just now", weekly rows unchanged at 40 % and 38 %; the user says other rows
  drift too. Find the cause before changing anything (suspects, none checked: the
  cached usage file against the live answer, a second source overwriting the first, rounding on one of the paths).
- **Wording review**: fil, es-419, ml, gu.
- **Log mask, known limit**: a projects folder name built from the 8.3 short path (e.g. `C--Users-SOMEON-1-proj`) is not
  masked (`src/main/logger.ts:29` matches only the encoded long name).
- **No-answer notice, false positive**: the notice also shows when the running instance is still starting (no window
  yet, so no ack) or takes more than 8 s to exit (`src/main/index.ts:2072`). A "busy" ack from the running instance
  would tell these apart.
- **Diagnostics secret mask, known limit**: a quoted value with spaces (`password: "two words"`) is redacted only up
  to the first space (`src/main/diag.ts` secretMask).
- **Old app.log fragments**: app.log files written by 1.1.3 and older still hold typed-text and pane-content
  fragments from control-mode lines (`head=`, `(head: `, `lines [`). The diagnostics export strips them; the log
  files themselves are not rewritten.
- **Log mask, known limit**: the URL-encoded form of the profile path (`C:%5CUsers%5C<name>`) is not masked
  (`src/main/logger.ts` homeMask).
- **False "main thread blocked" lines (R9, checked in code)**: no dialog the app opens can cause one: every dialog in
  `src/main` is the async Promise form (no `*Sync` dialog), and there is no `Menu.popup`, tray or app menu (the window
  menu is removed). The hang watch writes its first line about 4-6 s after the heartbeat stops (`hangStep`), not 8 s.
  Still not verified on a live app: the system menu (Alt+Space), right-click on the title bar, a held title-bar press.
