# Rich psmux architecture notes

This repo keeps its requirements in `SPEC.md` and `ui-spec.md`. This file holds design sections that span modules.
Earlier office/add-on designs live in the Pixel add-on repo (`docs/architecture.md` §3.11–3.13).

## 1. Dock portrait at half size + agent status card (CARD-1; architect 2026-12-10; Rich 1.1.1)

User request: in the office dock the portrait is too big since the 16-row default (§3.12 in the add-on repo). Draw it at
50 %, at the top of the left slot, and use the freed space below it for a status card for that pane's agent (state,
tool running now, elapsed time, one line of last activity). Reference: the user's as-is / to-be screenshots.

### 1.1 Ownership (decision)

- **Rich only. No add-on change**, so Pixel 1.0.0 and 1.0.1 behave the same. Verified: Pixel's `drawPortrait`
  (`addon/pixel/src/index.ts`) and `.pixel-portrait` CSS are unchanged in its uncommitted 1.0.1 diff. The add-on draws
  at k = ⌊min(boxW·dpr / w, boxH·dpr / h)⌋ into whatever host box Rich gives it, centred, and redraws on resize.
- Rich shrinks the **host box** it hands over; Rich renders the **status card** from data it already has (tab state +
  the activity feed). The card does not depend on any add-on.
- With no add-on there is no office view and nothing changes. An add-on that draws no portrait: the host stays empty
  (`:empty` hides it) and the card moves to the top of the column.

### 1.2 Structure and sizing

```
.office__dock-body
 ├─ .office__side      width 112 (as today), height calc(100% - var(--dock-extra, 0px)), column, gap 8,
 │   │                 container-type: size, overflow hidden
 │   ├─ .office__portrait   = the host (portraitRef), fixed 56 × 124 css, centred horizontally; its child
 │   │                      is top-aligned (`.office__portrait > * { align-items: flex-start }`)
 │   └─ .office__status     StatusCard, flex 1, min-height 0 (rendered only after the first measure)
 └─ <Card> (terminal, unchanged)
```

- The `--dock-extra` height rule moves from `.office__portrait` to `.office__side` (keeps the banner fix of §3.12 P2
  for the card's show/hide). P1 (host given only after measure) is unchanged.
- **Sizing rule**: host fixed at 56 × 124 css (half the slot width). The portrait no longer follows the dock height.
  The add-on's crop is not always 15 × 26: over all looks it is 13-17 wide and 25-31 tall, so k depends on the look:
  k = ⌊min(56·dpr / w, 124·dpr / h)⌋. A shorter host (98) loses a step for some looks (the default 13 × 25 look drops
  from 4 to 3 at dpr 1); 124 keeps every look's step at Windows scale 1 to 3.5.

| dpr | crop 15 × 26: k → css w×h | crop 13 × 25 (default look): k → css w×h |
|---|---|---|
| 1 | 3 → 45×78 | 4 → 52×100 |
| 1.25 | 4 → 48×83 | 5 → 52×100 |
| 1.5 | 5 → 50×87 | 6 → 52×100 |
| 2 | 7 → 52.5×91 | 8 → 52×100 |

- **Card hidden** when the column is shorter than 228 css (124 + 8 gap + 96 card minimum), by a CSS container query
  `@container (max-height: 227.98px) { .office__status { display: none } }`. Under 242 css
  (`max-height: 241.98px`) the activity line drops to one line. Arithmetic, not measured: the 5-row dock
  (column about 155) hides it; the 16-row default (column about 327–366) shows a card about 195–235 css tall. The 96
  minimum is the designer's to change. When there is no card and the host is empty, the whole left column is hidden
  by CSS (`:has`). Other row-drop rules from the visual spec are not implemented; card width is 112.
- State label wraps to two lines (with a `title`); tool and activity lines use `dir="auto"`. Disconnected hides the
  tool and time rows.
- Collapsed dock: the whole body is not rendered (as today), so the card unmounts and its timer stops.

### 1.3 Status card data (pane = the dock target `pane` in `OfficeView`)

New subscription: `OfficeView` calls `host.subscribeActivity(tab.tabId, cb)` (the existing `ActivityHub`; no new IPC,
no polling). The hub turns the main feed on only for the visible office tab, as today. Adding a second subscriber makes
main re-send the replay once; Pixel's model is replay-safe (same as a tab switch).

Pure module `src/renderer/agentStatus.ts` folds events per pane (memory only, per `OfficeView`; `replay = true` resets
the map then folds). Events apply in arrival order; a close or turn end wins over an open of the same id or older time.

| Field | Source | Rule | No data |
|---|---|---|---|
| State | `tab.status`, `PaneViewDto.waiting`/`working`, open tools | disconnected (tab reconnecting/ended/error) > approval (`waiting`) > question (an open tool named `AskUserQuestion`) > working (`working` or any open tool) > idle | idle |
| Tool now | transcript `toolUse` / hook `PreToolUse` (open, by `toolUseId`); `toolResult`, `PostToolUse`, `PostToolUseFailure`, `PermissionDenied` (close by id); `Stop`, `StopFailure`, `SessionEnd`, `UserPromptSubmit`, transcript `userPrompt` close all older | newest open tool: `tool` + `detail` (≤120, from the transcript event), one line | "—" |
| Elapsed | event times (epoch ms, same machine) | approval: now − `waitingAt`; question / tool: now − tool open `t`; working without tool: now − turn start (latest `UserPromptSubmit`/`userPrompt`); idle: now − `doneAt`; disconnected: hidden. Format `m:ss`, `h:mm:ss` from 1 h (digits only, no i18n). 1 s `setInterval` only while `visible` and a start time exists | hidden |
| Last activity | newest transcript `text` (`text`, first line ≤120) or `toolUse` (`tool` + `detail`) | one line, ellipsis, full text in `title` | "—" |

- Prose questions ("lead ends a turn with a question") stay the add-on's detector (`askOf`, Pixel §3.11); the card does
  not copy it. The card's "question" covers the `AskUserQuestion` tool only.
- Fold as implemented: closed tool ids are cleared only on `Stop` / `StopFailure` / `SessionEnd`; the idle clock is
  hidden when a turn started after the last `Stop`; in the working state after a turn end there is no clock; no
  re-render per activity batch while the dock is collapsed.
- An event older than the 500-event ring (feed.ts `RING_MAX`) is not replayed: a long tool started before a remount shows
  "—" until its next event.
- **Privacy**: the card shows `text`/`detail` on screen only (allowed). **`tail` is not used.** Nothing from events
  is logged, stored or sent; the fold never builds error messages from event content (the hub logs `e.message`).

### 1.4 i18n

One new key, added to `ko.ts` first (`MsgKey = keyof typeof ko`) and to every full locale (`es-ES` inherits es-419):
`status.question` — en "Waiting for your answer". Reused: `status.working`, `status.idle`, `status.approval`,
`status.disconnected`. Card label reuses the dock name text (`@name` / pane id). No field labels; "—" and the
elapsed clock need no key.

### 1.5 Accessibility

- `.office__status` is `role="group"` with `aria-label` = the dock name text (`@ceo`).
- State uses `StatusDot` (shape + `aria-label`, not colour only) plus visible text; new kind `question` with glyph `?`.
- No `aria-live`: `working` flips on terminal output bursts and the clock ticks every second; nothing is announced.
  Ellipsis is CSS only, so screen readers read the full line.

### 1.6 Work packages (one developer; C1 and C2 in parallel, C3 after both)

| WP | Files | Done when |
|---|---|---|
| C1 sizing | `OfficeView.tsx` (dock-body markup only), `styles.css`, `tests/unit/addons.test.ts` (CSS pin at line ~396 moves to `.office__side`) | Host is 56 × 124 at the top of a 112 column; `--dock-extra` on the column; container query hides `.office__status` under 228; typecheck + unit pass. |
| C2 fold | new `src/renderer/agentStatus.ts`, new `tests/unit/agentStatus.test.ts` | Unit: open/close by id from hook and transcript in either order; turn end closes older tools; replay resets; state precedence incl. `AskUserQuestion`; elapsed start per state; `formatElapsed` 0, 59 s, 61 s, 3600 s; last-activity pick and "—". |
| C3 card | new `components/StatusCard.tsx`, `OfficeView.tsx` (subscribe + render), `StatusDot.tsx` (`question`), `styles.css` (designer's layout), `src/shared/i18n/*.ts` (`status.question`) | Card renders the four fields for the dock target; timer stops when hidden or collapsed; unsubscribes on unmount; grep `StatusKind` users still compile; typecheck + full unit pass. |

Manual (in the app, Pixel 1.0.0 and 1.0.1): portrait at dpr 1 and 1.5 is about half of 1.1.1's and does not change on
dock drag, banner show/dismiss or first mount; 16-row dock shows the card, 5-row hides it; a Bash run shows the tool
and a ticking clock; an approval prompt and an `AskUserQuestion` show their states; after Stop it shows idle with time
since done; switching the target pane swaps the card at once; the main log has no card text (search a unique phrase).

### 1.7 Risks

- `pane.working` comes from terminal output (`WORKING_WINDOW_MS`), so state can flicker working/idle between bursts;
  an open tool keeps it "working". An interrupted tool closes only if Claude Code writes an error `toolResult` (I
  believe it does; not verified); otherwise the next turn end closes it.
- No conflict with the history-stop diff (App, MenuDialogs, api, preload, main); `src/shared/i18n/*` could conflict if
  that work adds keys.
- Screenshot pixels could not be mapped to a dpr; the sizes above are arithmetic from the add-on code.

### 1.8 Unverified

- Whether Claude Code raises a permission prompt for `AskUserQuestion`; if it does, "approval" masks "question".
- That an interrupted tool writes an error `toolResult` (see 1.7).

## 2. Hung-instance launch notice, hang watch before ready, diagnostics export (R2a, R6a, R12; architect 2026-12-16; Rich 1.1.4 WP2)

Line numbers refer to `feat/1.1.4` on 2026-12-16. No new module, dependency or setting: pure helpers in
`src/main/diag.ts` (unit-tested), wiring in `src/main/index.ts`, and one button in the About dialog for R12.

### 2.1 R2a: notice when the running instance does not answer (notice only, nothing is killed)

Evidence (read in the Electron v45.0.0 patch and Chromium 156.0.8078.48 source, not observed live):
`requestSingleInstanceLock` sends `WM_COPYDATA` by `SendMessageTimeout(SMTO_ABORTIFHUNG, 20 s)`
(`chrome_process_finder.cc`). On timeout with the window still alive it reports "hung"; if that thread has a visible
window Chromium asks `DisplayShouldKillMessageBox`, which Electron's `process_singleton.patch` stubs to
`return false`, so the call returns false ("quit silently") and kills nothing. So the 28 s = up to 20 s inside the
first lock call (about 0 s when Windows already flags the window as hung) + our 8 s `retryLock` (`LOCK_WAIT_MS`,
`index.ts:80`) that never sees an ack. The 20 s is Chromium's and cannot be changed from JS. Decision: keep our 8 s
(it exists for an instance that is still exiting; skipping it would call such an instance "not responding"). The
notice appears when the launch gives up today: about 8 s after launch, at most about 28 s.

Who shows it: the refused launch (B), because the running instance (A) is blocked. B waits for `app.whenReady()`
(system locale and dialogs are reliable only after ready), calls `setLang(effectiveLang())` (B only reads
settings), shows a native `dialog.showMessageBox` without a parent window, then quits.
Telling cases apart (B sees only the ack and the lock): healthy A acks during the retry → silent quit (as today);
exiting A frees the lock → B starts (as today); starting A acks once its window exists (normally well under 8 s) →
silent; no ack and no lock after the full retry → notice. No notice when the ack channel is not trusted
(`ackCleared` false) or the retry did not run (the `hasSingleInstanceLock()` guard, or `retryLock` threw).

Changes:
- `diag.ts`: `lockNoAnswer(retried: boolean, ackTrusted: boolean, acked: boolean): boolean` =
  `retried && ackTrusted && !acked` (called only when the lock was not obtained).
- `index.ts` `acquireSingleInstanceLock` (:2017): returns `'locked' | 'refused' | 'noAnswer'`; the existing quit log
  line says `it answered` / `gave up` / `no answer, showing a notice before quitting`. Callers: `gotLock` (:82) and the branch (:2055).
- `index.ts` :2055: `'refused'` → `app.quit()` as today; `'noAnswer'` → `app.whenReady()` → `dialog.showMessageBox({
  type: 'warning', title: 'Rich psmux', message: tr('launch.noAnswer'), detail: tr('launch.noAnswer.detail'),
  buttons: [tr('common.close')], noLink: true })`, `.catch` logs, `.finally(() => app.quit())`.
- i18n: `launch.noAnswer` "Rich psmux is already running but is not responding."; `launch.noAnswer.detail` "This
  launch was closed. Wait until the open Rich psmux window responds, then try again." Reused: `common.close`. The
  title is the product name, not translated (as in the About heading).

Edge cases: a running 1.1.2 or older writes no ack → false notice (only when an old build runs next to 1.1.4); A
recovers while the notice is open → it stays until closed; several launches → one notice each; A hung with NO visible
window (before its window exists or after it closed): Chromium kills A (`RESULT_CODE_HUNG`) and B starts. That is
existing behaviour, unchanged here, and relevant to R2b.
Test without a hang: `lockNoAnswer` truth table in `tests/unit/diag.test.ts`; `retryLock` tests stay.

### 2.2 R6a: hang watch from the lock on, not from ready

Today `startHangWatch()` and its heartbeat sit in `startLagProbe()` (:1975, :1986), which starts at ready.
Decision: call `startHangWatch()` as the first statement of the `gotLock` branch (`index.ts:2057`, before
`clearLockAcks`, crash dump pruning and `crashReporter.start`) and feed it with its own `setInterval(beat, 500).unref()`;
remove the `startHangWatch()` call and `beat()` from `startLagProbe`. Not in B: its main thread sleeps on purpose in
`retryLock` and would write false "blocked" lines into the shared app.log.
No new failure mode: `startHangWatch` already catches a throwing `new Worker` and logs worker errors; the worker is
`unref`ed; `SharedArrayBuffer` / `Atomics` already run before ready (`retryLock`). If Node timers do not fire while
Chromium initialises before ready (not verified), a stretch over 5 s is logged as "main thread blocked": true in that
no JS ran, and it is the record R1 needs. Update the comments at `diag.ts:262-264`, `:307-308` and `index.ts:1964`.
Test: wiring only; existing `hangStep` / `HANG_WATCH_SRC` tests stay; typecheck.

### 2.3 R12: Export Diagnostics (About dialog, Logs row, next to "Open Log Folder")

Flow: button → `window.ctd.exportDiagnostics()` → IPC `app:exportDiagnostics` (next to `app:openLogs`, :1671) →
`dialog.showSaveDialog(win, { title: tr('dialog.exportDiagnostics'), defaultPath:
'rich-psmux-diagnostics-<yyyyMMdd-HHmmss>.txt', filters: [{ name: tr('dialog.textFiles'), extensions: ['txt'] }] })`
→ build the text → one `fs.promises.writeFile` to the chosen path → `ExportDiagnosticsResultDto { ok: boolean;
canceled: boolean }` → About status line. No network, no upload, no Explorer window. One log line:
`diagnostics exported (<n> bytes)` or `diagnostics export failed: <errCode>`.
File content (UTF-8 text), in order:
1. Header: app version, Electron, Chromium, `os.release()`, `process.arch`, export time (ISO). No host or user name.
2. `== crash dumps ==`: every `*.dmp` in `<data>/Crashpad/reports` as `name  size bytes  mtime ISO`, newest first, or
   `(none)` / `(list failed: <code>)`. Dump files are only listed, never read or copied.
3. `== app.1.log ==` then `== app.log ==`: the last 5 MiB of each (cut at the first newline after the start), or
   `(missing)`. The hang-watch lines are already in these files and are not extracted again.
Masking: every log line and dump name goes through `homeMask(os.homedir())` again (lines from 1.1.3 and older and the
worker's lines were written unmasked; the mask is idempotent), then `secretMask`, which replaces `sk-ant-…`, the value
after `Bearer` / `Authorization:`, JWT-shaped `eyJ….….…`, and `token|access_token|refresh_token|api_key|password|secret`
`=`/`:` values with `<redacted>`. No `log(` call writes a token today (grep); this is a backstop.
Size bound: at most 2 × 5 MiB of log plus a few hundred bytes.
Changes: `diag.ts` `listCrashDumps(dir)`, `readTail(file, maxBytes)`, `secretMask(s)`,
`diagnosticsText(header, dumps, logs, home)` (pure); `index.ts` handler; `src/shared/api.ts` DTO + method;
`src/preload/index.ts`; `AboutDialog.tsx` second button in the Logs row with `safeIpc(…, t('action.exportDiagnostics'))`.
i18n: `about.exportDiagnostics` "Export Diagnostics…"; `about.exportDone` "Diagnostics saved.";
`about.exportFailed` "Couldn't save the diagnostics file."; `action.exportDiagnostics` "export diagnostics";
`dialog.exportDiagnostics` "Export Diagnostics"; `dialog.textFiles` "Text Files". `Dict` is `Record<MsgKey, …>`, so every
locale file needs the new keys for the typecheck: English placeholder there until the translator runs (both items).
Edge cases: cancel → no file, no message; write failure → `about.exportFailed`; a log rotated during the export → that
section may miss a few lines; masking 10 MiB can block main briefly (the lag probe logs anything over 1 s). Not
masked: a projects folder name built from the 8.3 short path (backlog), paths outside the profile, session and agent
names.
Test: `diagnosticsText` masks `\`, `/`, 8.3 and encoded profile forms and each secret shape, keeps section order and
`(none)` / `(missing)`; `readTail` cuts at a newline and respects the bound; `listCrashDumps` sorts and skips non-`.dmp`.

### 2.4 Work packages (one developer; W1, W2, W3 independent, any order)

| WP | Files | Done when |
|---|---|---|
| W1 R2a | `diag.ts`, `index.ts` (:82, :2017-2058), `i18n/*.ts`, `tests/unit/diag.test.ts` | truth table passes; typecheck; quit line shows the three outcomes |
| W2 R6a | `index.ts` (:1964-1986, :2057), `diag.ts` comments | typecheck + unit pass; `startHangWatch` called once, only in the `gotLock` branch |
| W3 R12 | `diag.ts`, `index.ts`, `api.ts`, `preload/index.ts`, `AboutDialog.tsx`, `i18n/*.ts`, `tests/unit/diag.test.ts` | the tests above; typecheck; build |

### 2.5 Unverified

- The Electron/Chromium path is read from source, not run. The 20 s + 8 s split of the observed 28 s is inferred.
- Whether Node timers fire before `ready` in the Electron main process.

## 3. Lead context fill beside the Usage title (CTX; architect 2026-12-22; Rich 1.1.9)

User request: show the context-window fill of the shown tab's lead session after the usage title:
`Usage (ctx: 42%)` / `사용량 (ctx: 42%)`. No bar, tooltip or setting. No value → only `Usage`. Teammates are not shown.
Status: built on `feat/1.1.9` (X1-X3 plus a review fix round), uncommitted (2026-12-22). Final code review: ctx title
APPROVE WITH COMMENTS (0 blocker, 0 major; open minors m9, m10 accepted as known limits, 3.4). QA PASS WITH NOTES,
design conformance checked, deviations accepted and written in below; the live checklist (3.10) is still pending. Last developer run: `tsc` exit 0, vitest 43 files, 1078 passed, 1 skipped. Line numbers in 3.1-3.8 refer to
the tree before the build (HEAD `fbc2af6`); built locations are listed in 3.9. Decision record: `docs/adr/0001-lead-context-record.md`.

### 3.1 Source field (Claude Code status line input)

Source: Claude Code docs, "Customize your status line", https://code.claude.com/docs/en/statusline (read through a web
search summary on 2026-12-22, not the full page).
- `context_window.used_percentage`: percent of the context window in use, precomputed by Claude Code (input tokens
  only). The docs say it **can be null early in a session** (before the first API answer).
- `session_id` (top level): the conversation id. Rich already reads the same field from hook input
  (`src/hook/hookRecorder.ts:23`).
- Assumption (third-party package notes only): the field exists from Claude Code 2.1.6. Older versions send no
  `context_window` → nothing is written → nothing shown.
- Rule: `context_window` not an object → no write. `used_percentage` not a finite number (null, string, NaN) → record
  with `pct: null` (hidden). Out of 0-100 → clamped with the existing `pctOf` (`src/shared/usage.ts:101`), same as
  the 5-hour / 7-day values.

### 3.2 Data path

```
lead claude ──stdin JSON──> statusLine.js <usage.json> "<ctx file>" <lead pane digits>
                             ├─ rate_limits → usage.json (unchanged, src/hook/statusLine.ts:24-37)
                             └─ TMUX_PANE == "%"+digits ? → hooks/<session>.ctx.json {v,at,sid,pct} (atomic)
TabSession (main), existing 2 s POLL_MS tick → async readFile → ctxRec → state().leadCtx
  → existing IPC 'tab:state' (index.ts:266) → App tabs[active].leadCtx → UsageArea title text
```

1. **Command** (`TabSession.writeLeadSettings`, `sessionManager.ts:534-541`): when `statusLine` is set and
   `leadPaneId` matches `/^%\d+$/`, append ` "<ctx file with />" <digits>` to the command, e.g.
   `... statusLine.js "C:/…/usage.json" "C:/…/hooks/<session>.ctx.json" 3`. Digits only: a bare `%3` on a
   command line is open to `%` expansion by the shell Claude Code uses. The base command stays as built in
   `index.ts:234-241`; `launchLead` (:426) and `restartLead` (:461, called from `index.ts:1873-1875`) both pass
   through `leadLine` → `writeLeadSettings`, so both get the arguments. Lead pane id is known there (`launchLead` uses
   `this.leadPaneId!`, `restartLead` checks `lead`).
2. **Writer** (`src/hook/statusLine.ts`): argv `[usage.json, ctxFile?, paneDigits?]`. If `ctxFile` is present,
   `paneDigits` matches `/^\d{1,6}$/`, `process.env.TMUX_PANE === '%' + paneDigits` and
   `parseContextInput(raw)` returns a record → `writeTextAtomicSync(ctxFile, body)`. The argv / pane check is the pure
   `ctxTarget(process.argv.slice(2), process.env)` in `src/shared/usage.ts` (as built: `statusLine.ts` runs on import,
   so a helper there cannot be unit-tested). Independent of the rate-limit
   branch (an API-key account has no `rate_limits` but still gets ctx). Always writes when the lead matches (no merge,
   no read): the latest record wins, so `/clear` and compaction drops show at once. Exit 0 and empty stdout as today.
3. **File**: `sessionFiles()` (`appData.ts:30-37`) gains `ctx: join(dataDir, 'hooks', '<session>.ctx.json')`.
   Body: `{"v":1,"at":<epoch ms>,"sid":"<uuid>","pct":<0-100|null>}`. Single writer per file (the tab's lead), atomic
   rename with the existing Windows retry (generalise `writeUsageAtomicSync`, `usageFile.ts:52-69`, into
   `writeTextAtomicSync(file, text)`; the usage writer calls it with `bodyOf(rec)`). Its unique tmp name
   (`usageFile.ts:14-16`) is kept; `tmpFor` (`appData.ts:132`) is not used: `appData.ts` imports the logger, and the
   script must not (`usageFile.ts:1`).
   Removed with the other session files by `removeSessionFiles` (`appData.ts:115-129`, iterates `sessionFiles`).
4. **Main read**: `TabSession` keeps `ctxRec: CtxRecord | null`. The existing `POLL_MS` interval
   (`sessionManager.ts:376`) also calls `void this.pollCtx()` (no new timer, no watcher: `UsageTracker`'s watcher
   is on the data dir root, `usage.ts:187`, and does not see `hooks/`). `pollCtx`: single flight (flag like
   `teamPolling`, :1159); `readFile(ctx, 'utf8')` async; ENOENT → `ctxRec = null`; other error → keep the last record,
   log `[<session>] lead context read failed: <code>` once per new code (pattern of `leadMiss`, :516-518); slow
   read → `slowIoNote('lead context', ms, bytes, 'async')` as in `readHooks` (:1264-1267); `parseCtxRecord(raw)`
   null (format change) → `ctxRec = null`. Skip when `closing`. Emit state only if the shown value changed.
   As built (fix round): the interval calls `pollTick()`, which calls `scheduleRefresh(0)` and `pollCtx()` (still one
   timer, none added). `pollCtx` returns at once (no read) when `closing`, the tab's purpose is not `'conversation'`,
   or `ctxWritable` is false. `ctxWritable` = the tab is attached to an existing session (an attached tab never gets
   the status line command from `writeLeadSettings`, yet its 1.1.9 lead may be writing: this keeps "the value returns
   after an app restart") OR this tab appended the ctx arguments in `writeLeadSettings`. Everything after the check
   (read, slow-I/O note, `state()`, emit decision) is inside one outer `try / catch / finally`: the single-flight flag
   always resets and `pollCtx` never rejects (catch logs `[<session>] lead context: <message>`). "Changed" = the
   ROUNDED value (the text on screen) differs from `ctxEmitted`, the rounded value last emitted for the tab; `emitState`
   records `ctxEmitted` on every emit, whatever its cause. No emit if `closing` was set during the read. The error code
   memory resets on a successful read or ENOENT, so a code that returns later logs again.
5. **State**: `TabState` (`sessionManager.ts:51-78`) and `TabStateDto` (`api.ts:35-61`) gain
   `leadCtx: number | null`. `state()` (:282-303) computes it with the pure
   `leadCtxOf(ctxRec, this.leadSessionId, leadRunning, this.ctxMinAt)` where `leadRunning = !leadExited && !leadGone &&
   purpose === 'conversation'` and `ctxMinAt` is the restart floor (3.4). Because it is computed in `state()`, every existing `emitState` (lead id change :1183,
   lead exit :504, …) re-evaluates it; no extra wiring.
6. **Renderer**: `App.tsx:880` passes `ctx={account?.loggedIn === false ? null : cur?.leadCtx ?? null}` (`cur` =
   `tabs[active]`, :840) to `UsageArea`. As built: the expression is the pure `shownCtx(account, tab)` in
   `UsageArea.tsx` (logged out → null; account not yet known counts as logged in; no shown tab → null), called at
   `App.tsx:880`. `UsageArea.tsx:144` renders `{usageTitle(ctx)}` instead of
   `{t('usage.title')}`: pure `usageTitle(ctx)` = `t('usage.title')` when `ctx` is null, otherwise
   `` `${t('usage.title')} (ctx: ${Math.round(ctx)}%)` `` (value already clamped to 0-100). Same text in every UI
   language: integer, then `%`, no space, no Intl formatting (user's literal `(ctx: 00%)`; lead ruling 4).
   Inside the existing `.usage__title` span, so it ellipsizes with the title (`styles.css:148`); the section
   `aria-label` stays `t('usage.title')`. No CSS change. Tab switch = `cur` changes → re-render; the update tab and
   a login tab have no value → plain title.
7. **Add-on boundary**: `TabStateDto` reaches add-ons only through `update(tab, …)` (`addonApi.ts:40`, called at
   `OfficeView.tsx:114`). Strip the field there (`const { leadCtx: _, ...addonTab } = tab`, memoised on `tab`).
   As built: `useMemo(() => { const { leadCtx: _, ...rest } = tab; return rest as TabStateDto; }, [tab])`. The cast
   is needed because `update` is typed with `TabStateDto` from `api.ts` (through `addonApi.ts`, which stays unchanged),
   and that type now declares `leadCtx`. So the declared type says the field exists while the runtime object lacks
   it: add-ons must not read `leadCtx`. A future add-on API version should type `update` with
   `Omit<TabStateDto, 'leadCtx'>` and drop the cast.
   `addonApi.ts`, `ADDON_API_VERSION` (:10), `usageRelay.ts` unchanged. Pixel's type copy (taken from Rich 1.1.3)
   lacks the field, so the runtime object keeps matching it.

### 3.3 Identity (record → lead of this tab only)

- **Tab**: one file per tab (`<session>` = `tabId`, `sessionManager.ts:243-245`), named in that tab's own `--settings`
  file (`hooks/<session>.settings.json`). Two tabs in the same folder have different session names → different
  files; the folder (cwd) is not used.
- **Lead vs teammate**: teammates that inherit the lead's `--settings` run the same command, but their `TMUX_PANE`
  differs → the writer skips. This keeps one writer per file (no "last write wins" race as in usage.json,
  docs/backlog.md).
- **Conversation**: main shows a record only if `rec.sid === leadSessionId` (from `sessions/<pid>.json`,
  `pollTeamOnce` :1175-1184, restored from meta at :259-263). A teammate record that slipped through, or a record of
  a previous conversation, never matches.
- `/clear`: new `session_id` → the old record no longer matches → hidden until the new lead id is known (a lead
  `SessionStart` hook triggers `pollTeam` at once, :1304-1309) and a new record arrives.
- Compaction: same id (assumption, unconfirmed); the next record carries the lower value and wins.
- Resume (`-r`): whatever id the running Claude reports is both `rec.sid` and the id `findLeadSessionId` reads for the
  lead pid → they match.
- Detach / reattach: the session keeps writing the file while detached; the new `TabSession` reads it on its first
  tick and shows it if the id matches.

### 3.4 Lifetime and staleness rule

`leadCtx = pct` iff a record exists, `pct !== null`, `sid === leadSessionId` (both known), the lead is running and
`rec.at >= minAt`; otherwise null (hidden). `minAt` is `TabSession.ctxMinAt` (default 0), the time of the last
restart-chip press that went through. Follows the **latest** record, never a maximum. Why: the record is per
conversation and the writer overwrites it on every status line run, so the stale cases are "other conversation" (id
check), "no Claude in the lead pane" (exit / gone flags), both already tracked by `TabSession`, and "the record of the
process that just ended": right after the restart chip the new conversation id is not known yet, so the id check alone
would show the previous conversation's value; the floor `minAt` hides it.

| Case | Result |
|---|---|
| Session just started, no record / `pct: null` | hidden |
| Lead program exits (`leadExited`) or pane gone (`leadGone`) | hidden; file stays until the next record |
| Tab closed / session ended | file removed with the session files; `TabSession` gone |
| App restart, lead still running same conversation | shown from the file on the first tick (≤ 2 s) |
| App restart, lead conversation changed or exited | hidden (id mismatch / exit flag) |
| User restart (restart chip, `restartLead`) | `ctxMinAt = Date.now()` is set before the first emit: the previous conversation's value is hidden at once and stays hidden until a record written after the press matches the new lead id |
| Restart skipped (a program runs at press time, or Claude is found alive) | the previous floor is restored and state is emitted again: a surviving lead keeps its value |
| Lead relaunched by hand in the pane (`claude` typed after exit) | `trackLeadExit` sees the flip to running and sets `lastTeamPoll = 0` + `pollTeam()` (same two lines as the lead `SessionStart` path): a new conversation id replaces the old one at once and the id mismatch hides the old record. No floor here: the exit detection can flip back for a lead that never exited, and then the same record must show again |
| Logout / account switch (`UsageTracker.reset`, `usage.ts:158-168`) | not account data: file kept; the title hides it while logged out (App passes null) |
| Lead started by Rich ≤ 1.1.8 (old command, attached after upgrade) | **known limit**: no file → hidden until the lead is restarted from 1.1.9 |
| Hand relaunch, the new Claude has not written its `sessions/<pid>.json` yet when the flip is seen | **known limit** (m9): the immediate `pollTeam` finds no new id, so the old value can show until the next settled team poll (`TEAM_POLL_SETTLED_MS`, 10 s). When Claude writes `sessions/<pid>.json` after start is not known, so how often this case occurs is not known |
| Lead exits, the user starts `claude` by hand and presses the restart chip before the 2 s poll has seen the program | **known limit** (m10): the skip path of `restartLead` restores the floor but does not re-check the lead id (`sessionManager.ts:503-508`), and `trackLeadExit` sees no flip because `restartLead` already cleared `leadExited` (:491), so the old value can show for up to 10 s (`TEAM_POLL_SETTLED_MS`) |
| Hand-typed resume of the same conversation without `--settings` | **known limit**: same `sid`, no status line writer, so the last value stays |

### 3.5 Failure paths

- Missing `context_window` (older Claude Code) → no write → hidden. Malformed / null → `pct: null` → hidden.
  Out of range → clamped.
- `TMUX_PANE` missing in the status line process → no write → hidden (see 3.11). The user sees the title stay
  `Usage` / `사용량` with no ctx part and no error or notice. No fallback by cwd or agent name: they cannot tell the
  lead from a teammate in the same folder.
- Half-written file: not possible (tmp + rename); a foreign or truncated file fails `parseCtxRecord` → hidden.
- Rename blocked because main is reading: writer retries up to 4 times (about 200 ms, as `usageFile.ts:56-67`), then
  gives up silently (no log in the script; the next run writes again).
- Main read error other than ENOENT (lock, permission): keep the last value, one warn line per new error code.
- Slow disk: async read only, never sync on a timer; single flight so ticks do not pile up; slow note as `readHooks`.

### 3.6 Privacy

The file holds `v`, `at` (epoch ms), `sid` (conversation UUID, validated by `SESSION_ID_RE`, `ids.ts:7`) and `pct`.
No prompt or transcript text, no path, no account id. The same `sid` is already stored in `hooks/<session>.events.jsonl`
and `sessions/<session>.json`. The command line adds the ctx file path (under the app data folder; already the case for
`usage.json` and the events file) and a pane number. Nothing is logged from the record; the warn line has the error
code only. Update the header comments of `statusLine.ts:1-4` and `usage.ts:1-2` (they say no session id is handled).

### 3.7 Public surface

- Changed: `TabStateDto.leadCtx: number | null` (`api.ts`), `TabState.leadCtx`, `sessionFiles().ctx`, status line
  script argv (two optional trailing arguments; one-argument calls behave as today).
- New pure functions in `src/shared/usage.ts`: `parseContextInput(raw): { sid: string; pct: number | null } | null`,
  `parseCtxRecord(raw): CtxRecord | null` (a numeric `pct` out of 0-100 in the file is clamped, not rejected),
  `leadCtxOf(rec, leadSid, leadRunning, minAt = 0): number | null`, `ctxTarget(args, env): string | null`; in
  `UsageArea.tsx`: `usageTitle(ctx)`, `shownCtx(account, tab): number | null`. In `usageFile.ts`: `writeTextAtomicSync(file, text)`.
- Unchanged: IPC channels (no new one; `tab:state` carries the field), preload, i18n keys and locale files (`ctx` is a
  literal; `usage.title` reused), settings, `addonApi.ts`, `ADDON_API_VERSION`, `usageRelay.ts`, usage.json format.

### 3.8 Out of scope

Teammate or per-pane values, a bar, tooltip, colour levels, a setting, add-on exposure, values for sessions not started
by Rich 1.1.9, the 1M / 200k window size, writing the value into the visible Claude status line.

### 3.9 Work packages (one developer; X1 → X2 → X3; X3's `usageTitle` part may start in parallel)

| WP | Content | Files | Est. lines src / tests | Tests | Depends |
|---|---|---|---|---|---|
| X1 writer | `parseContextInput`, `parseCtxRecord`, `leadCtxOf`, `writeTextAtomicSync`; argv + pane check in the script; header comments | `shared/usage.ts`, `main/usageFile.ts`, `hook/statusLine.ts` | 55 / 70 | `usage.test.ts`: field missing / not object → null; `used_percentage` null, string, NaN → pct null; 150 → 100, -3 → 0; bad or missing `session_id` → null; `parseCtxRecord` round trip, wrong `v`, bad sid, bad pct; `leadCtxOf` truth table (no rec, sid mismatch, lead unknown, not running, pct null, value). Script identity check as a pure helper `ctxTarget(argv, env)` (match, other pane, no env, `%3` arg rejected, missing args) | — |
| X2 main | `sessionFiles.ctx`; command args in `writeLeadSettings`; `pollCtx` on the POLL_MS tick; `leadCtx` in `TabState` / `TabStateDto` | `main/appData.ts`, `main/psmux/sessionManager.ts`, `shared/api.ts` | 45 / 35 | `lead-restart.test.ts`: settings command ends with `"…/hooks/<s>.ctx.json" <digits>` for launch and restart, absent when no statusLine; `sessions-tabs.test.ts`: `removeSessionFiles` removes the ctx file; fixtures in `attach.test.ts` / `sessions-tabs.test.ts` get `leadCtx: null` | X1 |
| X3 renderer | `usageTitle`, prop `ctx`, App wiring (null when logged out), strip at `OfficeView.tsx:114` | `renderer/components/UsageArea.tsx`, `renderer/App.tsx`, `renderer/components/OfficeView.tsx` | 15 / 25 | `usage.test.ts`: `usageTitle` for null → `Usage`, 41.6 → `Usage (ctx: 42%)`, 0 → `Usage (ctx: 0%)`, 100 → `Usage (ctx: 100%)` in en, and the same `(ctx: 42%)` suffix in de or tr (whose Intl percent differs: `42 %` / `%42`) to pin that the number text does not follow the locale; add-on receives no `leadCtx` (existing add-on host test file) | X2 (type) |

Total about 115 source + 130 test lines. Typecheck + unit after each package.

As built (2026-12-22, uncommitted): `shared/usage.ts:217-297` (`CtxRecord`, `parseContextInput`, `parseCtxRecord`,
`leadCtxOf` (four arguments, :279-282), `ctxTarget`; now imports `SESSION_ID_RE` from `shared/ids.ts`, which has no
imports); `main/usageFile.ts:51-53,66` (`writeUsageAtomicSync` calls `writeTextAtomicSync`); `hook/statusLine.ts:40-45`;
`main/appData.ts:37`; `sessionManager.ts` (after the fix round): fields :228-242 (`ctxMinAt` :235, `ctxWritable` :240,
`ctxEmitted` :242; set at :287 and :579), `state` :323, `emitState` :334-338, tick :400 -> `pollTick` :1287,
`restartLead` floor :494-495 and skip-path restore :507, `trackLeadExit` hand-relaunch recheck :534-539, command
:577-580 (`writeLeadSettings`), `pollCtx` :1296-1326; `api.ts:63`; `UsageArea.tsx:24-31` (`usageTitle`, `shownCtx`),
:159; `App.tsx:880`; `OfficeView.tsx:113-123`.
Tests: `usage.test.ts` (parsers, `ctxTarget`, `writeTextAtomicSync`, the bundled script run with fake stdin and
`TMUX_PANE`, `leadCtxOf` rows with `minAt`, `shownCtx`, `usageTitle` in en / ko / de / tr); `lead-ctx.test.ts` (new:
`pollCtx` -> `state().leadCtx`, ENOENT, warn once per code, single flight, closing, restart chip floor, skipped
restart, hand relaunch recheck, flag reset and no rejection when `state()` / emit throws, emits only on a changed
rounded value (incl. a lead id change during the read), `ctxWritable` skip (login tab, new tab before the ctx
arguments, attached tab reads), `pollTick` wiring with no new timer, and the settings command with and without lead
pane / statusLine);
`lead-restart.test.ts` (exact launch and restart command now ends with `"<ctx file>" 0`; its `fake()` stubs `pollTeam`
so no real `~/.claude` is read); `sessions-tabs.test.ts`
(`removeSessionFiles` removes the ctx file); `attach.test.ts` / `sessions-tabs.test.ts` fixtures (`leadCtx: null`);
`addons.test.ts` (source pin of the strip; no DOM env).

### 3.10 Verification

- Unit (no Claude): the X1-X3 tests above cover parsing, attribution (pane check, sid check), staleness
  (`leadCtxOf`), title text for value / no value, and the add-on strip. Tab switch is `cur` → prop: one App-level
  check if an App render test exists, otherwise manual.
- Manual with a fake writer (no Claude): run `statusLine.js` with a JSON on stdin and `TMUX_PANE` set, check the file;
  edit the file's `pct` / `sid` while the app runs and watch the title within 2 s.
- Live checklist for the user on an installed 1.1.9 build (needs a real Claude session; data folder =
  `%APPDATA%\rich-psmux`):
  1. **`TMUX_PANE` reaches the status line process**: open a new tab, send one prompt; within a few seconds the title
     reads `Usage (ctx: N%)` and `hooks\<session>.ctx.json` exists. If the file never appears, the title stays `Usage`
     (no error): `TMUX_PANE` is missing and the feature cannot work as designed.
  2. **First record after `/clear`**: run `/clear` in the lead; the ctx part disappears or drops, and after the next
     prompt shows a low value (never the old higher one).
  3. **Compaction keeps `session_id`**: run `/compact`; the ctx part stays visible (not hidden for longer than one
     prompt) and shows a lower value. If it hides until the next prompt, compaction changed the id (harmless).
  4. **A teammate pane does not change the lead value**: in a tab with teammates working, the value moves only with
     the lead's own turns; the file's `sid` stays the lead's.
  5. **Two tabs in one folder**: open two tabs on the same folder, prompt them differently; switching tabs shows two
     different values.
  6. Also: restart the app with a lead running → the value returns within 2 s; log out → the ctx part hides; a lead
     started by 1.1.8 shows no ctx until restarted (known limit).
  7. **Restart chip**: exit Claude in the lead, press the restart chip (new conversation): the ctx part stays hidden
     until the new lead's first value.
  8. **Hand relaunch**: exit Claude, type `claude` by hand in the lead pane: the old value disappears within about
     10 s (known limit, 3.4).

### 3.11 Risks

- If psmux does not pass `TMUX_PANE` to the status line process, the feature shows nothing (safe failure). The hook
  mapper already falls back when it is missing (`hookState.ts:59-61`), so it is not always present for hooks.
- One more `tab:state` emit per changed value (at most one per 2 s per tab) and one more add-on `update` call with
  unchanged data.
- One small async read per tab every 2 s while connected.
- Emit skip: resolved in the fix round. `pollCtx` now compares the rounded value with `ctxEmitted` (the last rounded
  value emitted for the tab, recorded in `emitState`), so a lead id change during the read no longer hides a change.
- Residual staleness after a hand relaunch: the known limits m9, m10 and the same-conversation resume in 3.4.

### 3.12 Rulings (lead, Gate 1, 2026-12-22)

1. Logged out: the ctx part is hidden (App passes null).
2. Carrier: `TabStateDto.leadCtx`, stripped at the add-on boundary (ADR-0001).
3. Leads started by 1.1.8 or older: no value until the lead is restarted (known limit, 3.4).
4. Percent text: `Math.round` of the clamped value + `%`, identical in every UI language (3.2 step 6).
5. `TMUX_PANE` missing: show nothing (3.5); first item of the live checklist (3.10).

### 3.13 Unverified

- Exact docs wording (read via search summary); the first Claude Code version with `context_window`.
- That compaction keeps the `session_id`; that teammates inherit `--settings` (harmless either way).
- That `TMUX_PANE` is set in the status line process.

### 3.14 `/compact` button in the usage head — considered and not built (2026-12-22)

- Request: a 24 px icon button between the title and the time (`[Usage (ctx: 42%)] [compact] [time] [refresh]`)
  that types `/compact` + Enter in the shown tab's lead pane. User rule: if there is no room, no button.
- Width (minimum sidebar 200 px): content width 175 px (200 − 1 border − 24 padding); title cap 139 → 109 px.
  Title + ` (ctx: 100%)` at 11 px semibold clips in 8 of 31 locales: ru 137.8 (−28.8), uk 129.9 (−20.9),
  ta 128.3 (−19.3), ml 126.0 (−17.0), vi 122.7 (−13.7), id 119.0 (−10.0), sv 117.0 (−8.0), te 113.6 (−4.6).
  All fit from 229 px; the default 240 px fits all. Measured with WPF text layout, not Chromium.
- Decision (user, final): not added. Rich 1.1.9 ships the ctx text only (3.1-3.13).
- A future attempt would need:
  1. Send path through the card input chain (`enqueue` + fresh hook read + `deliverNow`, `sessionManager.ts:1035`,
     :1045-1058, :1061), lead pane only, one IPC.
  2. A main-side enable rule: lead running and idle (no output, no approval wait, no open tool), hooks required.
  3. Live checks of the unverified points: `SessionStart` after `/compact`, `/compact` mid-turn, autocomplete Enter.
