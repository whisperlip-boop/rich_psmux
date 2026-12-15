# Rich psmux backlog

## 1.1.4 backlog

Recorded at the 1.1.3 release (2026-12-15). Line numbers refer to the 1.1.3 release commit.

- **Window loss of 2026-12-14**: find the cause from the 1.1.3 diagnostics (app.log lines, local crash dumps,
  hang-watch lines) before changing any behaviour.
- **Launch against a hung instance**: today the launch is lost silently after about 28 s. Design the handling;
  no automatic kill of the hung instance without knowing what it does to the running sessions.
- **Profile paths in the local log**: mask the full data folder in the `app ready (data=...)` line
  (`src/main/index.ts:2102`) and the about 34 `failed: ${errMsg(e)}` file-system log lines under `src/main/` that
  print profile paths (log `diag.errCode` instead).
- **argv mask**: also mask forward-slash and 8.3 (short name) forms of the profile path (`argvSummary`,
  `src/main/diag.ts:35`).
- **Ack cleanup**: match the `lock-ack-<pid>` file names with a regex instead of a prefix (`src/main/diag.ts:229`).
- **Hang watch**: nothing is logged before `ready`; the line has no stack of the hung thread.
- **Bidi override characters in file names**: `clean` in `src/main/activity/transcript.ts:38` keeps U+202A-202E and
  U+2066-2069.
- **Wording review**: fil, es-419, ml, gu.
- **Not verified**: a native menu or file dialog held open over 8 s may log a false "main thread blocked" line.
