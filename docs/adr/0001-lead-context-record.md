# ADR-0001: Lead context fill is kept in one per-tab file written only by the lead

Status: accepted (lead, Gate 1, 2026-12-22). Contract: architecture.md section 3 (Rich 1.1.9).

## Context
Rich 1.1.9 shows `Usage (ctx: NN%)` for the lead session of the shown tab. The value comes from
`context_window.used_percentage` in the Claude Code status line input, which every Claude process that has Rich's
`--settings` file runs: each tab's lead and, if they inherit the settings, its teammates. Unlike the account-wide rate
limits, the value is per conversation. usage.json already has "two sessions writing at the same moment, the last
write wins" (docs/backlog.md), and its writer skips unchanged values (`mergeRecord`, src/shared/usage.ts:78-85).

## Decision
The tab's `--settings` file passes the status line script two more arguments: the tab's file
`hooks/<session>.ctx.json` and the lead pane number. The script writes `{v, at, sid, pct}` there, atomically, only when
its `TMUX_PANE` is the lead pane. Main reads the file on the tab's existing 2 s poll and shows `pct` only when `sid`
equals the tab's known lead conversation id and the lead is running. The value travels in `TabStateDto.leadCtx`.

## Alternatives considered
- Keyed map inside usage.json: every lead and teammate would write the same file, so the last-write-wins race drops
  values; the main-process refresh writes usage.json through `bodyOf`, which would erase the map; it mixes per-session
  data into a file that is deleted on account switch.
- One file per conversation id (`ctx/<sid>.json`), no extra arguments: works for leads started before 1.1.9, but
  teammates leave a file each with no owner to delete them, and main needs a new watcher or a scan of that folder.
- Separate IPC channel instead of a `TabStateDto` field: one more channel, preload method and renderer map, plus a
  snapshot on renderer reload; the tab state already carries per-tab values and is re-sent on reload.

## Consequences
- One writer per file: no merge, no race; the latest record wins, so `/clear` and compaction drops show at once.
- Cleanup comes free with `removeSessionFiles` (the file is part of `sessionFiles`).
- Known limit: leads started by Rich 1.1.8 or older (attached after the upgrade) show no value until the lead is
  restarted.
- Depends on `TMUX_PANE` reaching the status line process; if it does not, the title stays "Usage" with no ctx part
  and no error (first live check, architecture.md 3.10).
- `TabStateDto` gains a field that the renderer strips before handing the tab to add-ons; the add-on API is unchanged.
