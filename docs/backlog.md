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
- **Diagnostics tail, broken first character**: when the 5 MiB window holds no newline, `readTail`
  (`src/main/diag.ts:190`) keeps the cut first character, which can decode as U+FFFD.
- **Not verified**: a native menu or file dialog held open over 8 s may log a false "main thread blocked" line.
