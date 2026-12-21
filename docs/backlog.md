# Rich psmux backlog

## 1.1.4 backlog

Recorded at the 1.1.3 release (2026-12-15). Line numbers in entries marked done or added in 1.1.4 refer to
`feat/1.1.4` on 2026-12-16; the others refer to the 1.1.3 release commit.

- **Window loss of 2026-12-14** (R1, waiting): find the cause from the 1.1.3 diagnostics (app.log lines, local crash
  dumps, hang-watch lines) before changing any behaviour. 1.1.5 adds one warn line per sync file I/O call over 1 s
  (`slow sync file I/O: app log|hook events took N ms (file N bytes)`, `slowIoNote`, `src/main/logger.ts`).
  1.1.6 makes those two async (`log()` queues, one append at a time, `flushLogSync` on the quit paths; `pollHooks`
  reads with one read per tab in flight); their notes now say `slow async file I/O: app log|hook events took N ms` and
  are not main-thread blocks. The remaining timer and per-event sync sites stay sync but carry their own label: `running list:
  session metas`, `detached list: meta folder`, `detached list: metas and conversation probe`, `conversation file
  check`, `projects .jsonl scan`, `history index save`, `ui state save`, `history meta save`, `[<session>] meta save`, `label cache save`,
  `notification icon check`, `addon file check`, `lock ack write`. Known limit: lines queued at a hard kill or native
  crash are lost (the hang-watch worker still writes its own lines); a batch already being written at quit can land
  after the lines `flushLogSync` writes, or be lost if the process ends first. A stalled hook read holds that tab's
  input chain (`typeText` and queued input wait for the read in flight), so file-drop text and later card input for
  that tab wait until the disk answers; 1.1.5 froze the whole window in the same case.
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
- **Usage after a restart** (R6a, done in 1.1.7): the statusline writer merges into usage.json with the same rule
  (`mergeRecord`, `src/shared/usage.ts`; `src/hook/statusLine.ts`) and does not write when no window was taken, so the
  file never holds a lower same-window value with a fresh time. A window whose reset time has passed shows "—"
  (`liveWindow` in `usageView`). Known limit: two sessions writing at the same moment, the last write wins.
- **Lead pane height** (done in 1.1.5): a pane shrunk only in height is restored too; N-1 rows still counts as the
  wanted size (`needsReapply`, `src/main/psmux/panes.ts`).
- **Lead pane width nudge** (done in 1.1.5): a failed restore after the cols-1 nudge is retried once in the same attempt
  (`reapplyNarrowed`, `src/main/psmux/sessionManager.ts`). Known limit: if that retry fails too on the last attempt of
  the episode, the window stays one column narrow until the card size changes.
- **Teammate left in the lead's window** (done in 1.1.5): after 3 failed break-panes it is retried every 30 s
  (`BREAK_RETRY_MS`, `refreshOnce`), so it gets its card size once a break succeeds. Retry failures after giving up are
  not logged; the success line is. Known limit: the 30 s retry has no end. If the real failure is a missing reply, each
  retry can hold that tab's refresh for up to the command timeout (10 s) and can add a control-mode warn line
  (`no response for commands before #N`); revisit when a real "giving up" line shows up in a log.
- **Width re-apply episode counter** (test added in 1.1.5): `tests/unit/pane-reapply.test.ts`.
- **Lines printed while the lead pane was narrow** stay wrapped (Claude Code hard-wraps them); only new output is wide.
- **Dev-run taskbar icon** (R7, environment cause, not code): Windows takes it from the Start Menu shortcut that owns
  the dev AUMID `dev.local.rich-psmux.dev` (`Electron.lnk`); its icon was set to `src/img/logo2.ico`. Installed builds were correct.
- **Usage record with one window** (R6b, done in 1.1.7): it updates only that row; the other keeps its last value
  while its window is live (`mergeWindow(cur, null)`), in the tracker and in the file.
- **Wording review** (R8, done in 1.1.4): fil, es-419, ml, gu.
- **Diagnostics export** (R12, done in 1.1.4): About > Logs > Export Diagnostics (`app:exportDiagnostics`,
  `src/main/index.ts:1685`; text built by `diagnosticsText`, `src/main/diag.ts:249`).
- **Log mask, known limit**: a projects folder name built from the 8.3 short path (e.g. `C--Users-SOMEON-1-proj`) is not
  masked (`src/main/logger.ts:34` matches only the encoded long name).
- **Log mask, known limit**: the URL-encoded form of the profile path with encoded separators (`C:%5CUsers%5C<name>`)
  is not masked (`src/main/logger.ts:21` homeMask).
- **No-answer notice, false positive** (done in 1.1.5): a running instance with no window yet or quitting answers with
  a "busy" ack (`<pid> busy` in `lock-ack-<pid>`, `lockAckWriter`, `src/main/diag.ts`); the refused launch keeps waiting
  and quits without the notice if the lock does not free. Busy is answered for at most 60 s after process start or
  quit start (`lockAnswer`); past that no ack is written, so a startup stuck without a window still gets the notice.
  The refused launch deletes each busy ack it reads and counts busy only if one came in the last 2 s of its wait
  (`busyFresh`), so an instance that answered and then hung still gets the notice. The answer to the last lock request
  is read once after the wait (`retryLock`). Known limit: an answer written after that read (the running instance slow
  to handle the last request), or a last busy answer older than 2 s because the last request itself was slow, is
  missed, so a slow but answering instance can still get the notice. Not verified on a live app: whether Electron
  delivers `second-instance` before `ready` and while quitting (if not, a launch in those phases still gets the
  notice). A 1.1.4 launch refused by a 1.1.5 instance treats the busy ack as no answer, as before.
- **Approval reminder after a restarted wait** (done in 1.1.5): the wait start time no longer moves on follow-up records
  of the same wait (`applyHookRecord`), so a wait that ends and restarts inside one hook batch is a new wait in the
  renderer (`agentEvents`, `src/renderer/tabs.ts`): new approval notice and a new 5 min reminder timer.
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
- **Quit overlap, app.log (done in 1.1.8; 1.1.7 R3 review m5)**: the old and the new instance share app.log until the
  old one exits; their independent size counters could rotate twice and overwrite app.1.log (diagnostic loss only).
  Now both rotation paths re-stat app.log first and rotate only if it is still over 5 MB (`writeBatch`,
  `flushLogSync` in `src/main/logger.ts`). Known limit: lines of the two instances can still interleave, and the
  narrow gap between the stat and the rename is not closed.
- **Quit overlap, ui state (known limit; 1.1.7 R3 qa F2)**: a ui change made in the last 500 ms before close can be
  lost when the user relaunches during a quit stall (the new instance reads the older ui-state.json; the old one
  writes its pending save late and the new one's next save wins). The quit flush writes only a pending save.
- **Usage after an account switch (1.1.7 R6, known limits)**: logout, a confirmed login, and a different account seen in
  the same run clear the usage display and delete usage.json (`UsageTracker.reset`). A Claude session of the old
  account that keeps running still writes its values (last writer wins, as in 1.1.6). A switch made outside the app is
  seen only when the app next reads the account (menu, account refresh).
- **logger-queue tests (done in 1.1.8; 1.1.7 R11 review)**: the two line-count tests in
  `tests/unit/logger-queue.test.ts` now pin Date.now (no slow-write note can appear), and the single `flushLog()`
  calls before a file read loop until it returns true (the 3 s timeout).
- **Relaunch during a slow quit** (R3, done in 1.1.7): before-quit detaches, clears its own run marker and releases the
  single-instance lock before the sync file work, so a relaunch during a stalled quit gets the lock and a window
  (`src/main/index.ts` before-quit; atomic saves use `<file>.<pid>.tmp`, `tmpFor` in `src/main/appData.ts`).
- **Usage for add-ons** (R9, done in 1.1.7): an expired window arrives as null and one onUsage comes when a window
  expires while the app is open (`src/renderer/usageRelay.ts`).
- **Duplicate onUsage after a refresh** (done in 1.1.8): a manual refresh gave the renderer the same value twice (the
  `usage:update` event and the `usage:refresh` reply, two objects), so add-ons got two onUsage. The relay now ignores
  a value equal to the last one (`set` in `src/renderer/usageRelay.ts`).
