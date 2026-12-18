# Rich psmux 1.1.6 - main-thread stall: evidence and fix plan (inv-stall, 2026-12-18)

Read-only investigation at main = 347c56d (v1.1.5). No source edited. Log files read only:
%APPDATA%\rich-psmux\logs\app.log (4,871,621 B, 50,588 lines, 2026-12-07..12-18) and app.1.log.
Every claim is tagged PROVEN (log line or file:line) or GUESS.

## Verdict
NOT SUFFICIENT. The one-day 1.1.5 log does not contain a single stall of the 5-22 s class, so it cannot
prove where those stalls come from. It is enough to lock WP1 and WP2 as the direction (see "What can be
locked"), not enough to lock WP3 scope or to justify events.jsonl rotation as a stall fix.

## 1. Log evidence, 1.1.5 era
Era = 2026-12-17T06:39:27Z (first start after install) .. 2026-12-18T02:17Z, about 19.6 h, 2 runs
(06:39:27Z, 07:37:19Z), only 1,395 log lines (12-16 alone had 7,646): light use. PROVEN (app.log 49482-50588).

| call site | text in line | count | duration | file size | timestamps (Z) |
|---|---|---|---|---|---|
| pollHooks stat/open/read/close, sessionManager.ts:1235-1258 | slow sync file I/O: hook events | 3 | 1631 / 1581 / 2044 ms | 3,106 / 5,427 / 20,231 B | 12-17 08:05:11.541, 08:05:22.356, 08:06:38.605 |
| log() stat+append, logger.ts:93-96 | slow sync file I/O: app log | 0 | - | app.log 4.87 MB | - |
| hang watch (>= 5 s), diag.ts:436-448 | main thread blocked | 0 | - | - | - |
| lag probe (> 1 s), index.ts:2003-2012 | main event loop blocked | 3 | 1071 / 1629 / 3788 ms | - | 12-17 08:05:11.562, 08:06:38.634, 16:11:02.186 |

- PROVEN: lag lines 1 and 2 follow slow lines 1 and 3 by 21-29 ms, so those two blocks are pollHooks.
- PROVEN: the 3788 ms block (12-17T16:11:02Z, app idle, no other line for hours, CPU 0.0-0.1 %) has no
  slow line next to it. Not attributed. GUESS: an un-timed sync fs call on a timer (section 2) or a
  timer pause of the machine without a suspend event.
- PROVEN: file size is not the driver. A 3 KB file stalled 1.6 s; a full replay of the old long file
  (15,722 records) took 29-88 ms (app.log "hook 15722 records replayed in 29 ms", 12-17T07:37:21Z).
- All 28 "main thread blocked" / 26 "responsive again" lines in app.log are older builds:
  2026-12-16 (02:15-04:15Z, 07:10Z, 07:41Z) and 2026-12-17 04:43Z, 04:56Z. Lag lines per day:
  12-15: 2 (max 2665 ms), 12-16: 69 (max 22672 ms), 12-17: 17 (max 6490 ms, before the 1.1.5 start).
- hooks events.jsonl today (%APPDATA%\rich-psmux\hooks): 29,790 B (active session), 481,734 B (idle since
  12-15), 118 / 118 / 100 B (October leftovers). The long file of the previous session was deleted with
  its session (appData.ts:115-129; log line "app files removed" 12-17T08:17:45Z).

Older evidence that still stands (PROVEN, app.log 42461-42475, 12-16T03:59:33-56Z): inside one
heartbeat-less interval of 23.6 s the main thread wrote per-record hook lines 2.8 s, 6.2 s, 10.5 s and
3.1 s apart. The loop between two such lines (sessionManager.ts:1267-1273) does no I/O except log()
(teams/hookState.ts imports no fs), so each log() call (logger.ts:93-96) itself took seconds.

## 2. Synchronous fs reachable on the main thread (timer or per-event)
Timed by a 1.1.5 warn line:
- logger.ts:93-96 log(): statSync + renameSync (over 5 MB) + appendFileSync per line; 269 call sites.
- sessionManager.ts:1235, 1246-1257 pollHooks(): every 700 ms per tab (:374, HOOK_POLL_MS :127), also
  from typeText (:1035) and terminate (:1365). It already reads from an offset (:1241-1252).
Not timed (a stall here shows only as an unattributed lag line):
- index.ts:1076-1079 refreshRunning, every 2.5 s (:1938): readdirSync (appData.ts:105) + readFileSync
  per session (appData.ts:91).
- index.ts:556-572 refreshDetached, every 10 s (:1939): same two, plus existsSync (:479) and
  newestJsonl (:490-493, readdirSync + statSync per .jsonl of a project folder, via :512-514).
- history/indexer.ts:441-447 saveCache, every 30 s when dirty (:244): JSON.stringify + writeFileSync +
  renameSync of history-index.json (732,225 B today).
- appData.ts:264 UiStateStore.flush (500 ms after a UI event, :269) -> writeJsonAtomic :132-137.
- sessionManager.ts:1306-1309 saveCache (labels) from relabel :1220-1229 (called in pollHooks :1282,
  also :360, :862, :1195); sessionManager.ts:1168 writeMeta -> appData.ts:98 (lead session change).
- index.ts:1491 existsSync(appIcon) per notification; addons.ts:70-74 realpathSync x2 + statSync per
  addon asset request (:166); index.ts:1328 statSync and :1415 statSync on user actions.
- diag.ts:343 writeFileSync per refused launch (second-instance, index.ts:2083).
Startup or user-action only (not a stall source in steady state): settings.ts:291-311,
historyMeta.ts:56, update/service.ts:403/502/515-518, clips.ts:26-52, psmux/execShim.ts:59-65,
diag.ts:83-139, sessionManager.ts:530-535, :1301, indexer.ts:436. No execSync/spawnSync in src/main.
Off the main thread already: diag.ts:466 (hang-watch worker), usage.ts:277 (async).

## 3. 2026-12-14 about 18:41 local (09:41Z)
PROVEN
- 09:24:30-09:41:27Z: more than 150 gaps over 1.5 s between consecutive main-thread log lines, among
  them 13.4 s (09:25:17), 14.4 s (09:30:52), 17.4 s (09:34:46), 12.6 s (09:36:42), 9.9 s and 7.0 s
  (09:40:50, 09:40:57), 9.7 s (09:41:24). The window had been stalling for 17 minutes.
- Last line of the old process: 09:41:26.895Z (a hook line). No quit line after it.
- Launch 1: 09:41:32.852Z logger ready, 32.972 update cache, 32.990 addon loaded, then nothing: it never
  reached "app ready". Launch 2: 09:41:48.413Z, app ready at 48.508, restore 1/1 at 09:41:52.421Z.
- The app has no exit path that skips logging: uncaughtException / unhandledRejection only log
  (index.ts:2192-2193), render-process-gone logs (index.ts:1908-1911), window close goes through
  window-all-closed -> app.quit -> before-quit (index.ts:2191, 2155-2190). The hang watch only observes
  (diag.ts:471-472). So nothing in the app code can remove the window silently.
- Electron 45.0.0 (node_modules/electron/dist/version) contains the strings "Lock file can not be
  created" and "Lock file exists but is writable" (1 hit each in electron.exe), and the data folder has
  a 0-byte file "lockfile" whose time is the start of the current run. So the single-instance lock on
  Windows includes a lock file that the running process holds open.
- Since 1.1.3 (12-15): 0 "ended without a clean quit", 0 single-instance, 0 second-instance lines. No
  recurrence of the vanish.
GUESS
- Why launch 1 showed nothing (fits the lead's hypothesis, medium confidence): the old process had lost
  its windows but had not finished exiting and still held "lockfile". Launch 1 found no window to notify
  and could not create the lock file, so requestSingleInstanceLock returned false and 1.1.2 quit without
  a log line. The process was gone before 09:41:48, so launch 2 got the lock. A process whose thread sits
  in a blocked kernel file call cannot finish exiting until that call returns, which fits the file
  stalls. Source: my recollection of Chromium process_singleton_win.cc; not run on Electron 45.
  1.1.2 wrote no line on a lost lock or on second-instance, so the log cannot separate this from "old
  process alive, hung, still answering as the lock holder".
- What made the window vanish: unknown. Candidates, none proven: (a) the hung process was terminated from
  outside (OS or another process); (b) a close request made on the "Not responding" window was carried
  out later and the process died before or while logging (log() drops write errors, logger.ts:101);
  (c) the single-instance code of a new launch killed the hung instance - only possible if launch 1 was
  started while the window was still visible, which the testimony denies; (d) a native crash with no
  WER record (rca-rich found none).
- 1.1.5 would now record a recurrence (run marker, lock lines, hang watch) and launch 1 would wait up to
  8 s and then show a notice (index.ts:2038-2075) instead of nothing.

## 4. Fix plan
WP1 - pollHooks without sync fs (P1). File: src/main/psmux/sessionManager.ts (:1232-1287, callers :374,
:1035, :1365) + its unit test. fs/promises open/stat/read at the existing offset, one read in flight
per tab (a tick that finds one running does nothing), typeText and terminate await a fresh read.
Risks: double-applied records if two reads overlap; the approval check in typeText (:1031-1037) must
still see a record written just before; offset must advance only after a successful read.
- AC1: `rg -n "statSync|openSync|readSync|closeSync" src/main/psmux/sessionManager.ts` has no hit
  inside pollHooks.
- AC2: unit test, fake read delayed 3 s: the timer tick returns in < 50 ms, 5 overlapping ticks start
  exactly 1 read, and afterwards every record is applied exactly once in file order.
- AC3: unit test: a last line without newline is not consumed and is applied on the next tick; a file
  shorter than the offset restarts from 0.
- AC4: unit test: append an approval record, call typeText at once -> it is refused.

WP2 - logger without sync fs on the hot path (P1). Files: src/main/logger.ts, src/main/index.ts (exit
hooks, diagnostics export :1695), logger unit test. log() only formats and queues (time stamp taken at
the call, as now); one serialized async append of the whole queue at a time; size tracked in memory
(one stat at init) and rotation inside the same chain; flushLogSync() at process 'exit', will-quit,
window 'session-end' (index.ts:1947) and in the uncaughtException handler; `await flushLog()` before
the diagnostics export reads the files; queue cap with one "N lines dropped" line.
Risks: lines still queued are lost on a hard kill or native crash, and during a file stall that can be
seconds of lines (the hang-watch worker writes on its own, diag.ts:466, so block lines survive);
main lines and worker lines can land out of time order (already true today); a launch that loses the
lock logs and quits at once (index.ts:2073, 2090) and needs the exit flush; tests that read the file
right after log() must await the flush; with 4 libuv pool threads, several stalled fs calls delay other
async fs work (window stays responsive).
- AC1: `rg -n "appendFileSync|statSync|renameSync" src/main/logger.ts` hits only initLogger and the
  exit flush.
- AC2: unit test, fake append delayed 3 s: 1000 log() calls return in < 50 ms total; after
  `await flushLog()` the file holds the 1000 lines in call order.
- AC3: unit test: crossing 5 MB creates app.1.log; lines in app.1.log + app.log = lines logged, none
  twice.
- AC4: unit test: queue N lines, call flushLogSync() without awaiting -> all N on disk; a second call
  adds nothing.
- AC5: unit test: with the append never resolving, more lines than the cap leave one "lines dropped"
  line and memory stays bounded.
- AC6: `npm run typecheck` and `npm test` pass.

WP3 - other timer-path sync fs (P2, by code reading only, no log line names them). Files:
src/main/index.ts (:479, :486-498, :1071-1079, :542-572, :1491), src/main/appData.ts (:88-112,
:132-137, :264), src/main/history/indexer.ts (:441-447), src/main/psmux/sessionManager.ts (:1289-1313).
Async versions for the 2.5 s / 10 s / 30 s timers and the debounced saves, one write in flight per file,
sync flush kept only in before-quit (uiStore.flush index.ts:2173, indexer.stop :2171).
Risks: write ordering for the atomic tmp+rename files (two saves racing on the same .tmp name), state
read while a save is pending, quit before a pending save lands.
- AC1: `rg -n "Sync\(" src/main/index.ts src/main/appData.ts src/main/history/indexer.ts` lists no call
  reachable from refreshRunning, refreshDetached, the indexer save timer or UiStateStore.schedule.
- AC2: unit test per store: two saves issued back to back leave the second value on disk and no .tmp.
- AC3: unit test: flush at quit writes the latest value even with an async save pending.

WP4 - events.jsonl rotation: NOT recommended for 1.1.6 as a stall fix. PROVEN not the driver (section 1).
The writers are separate node processes that append (src/hook/hookRecorder.ts:37), so a rotation by the
app can lose an approval record. The file is removed when its session ends. Lead decision.

Post-release check (not a merge gate): after one working day on 1.1.6 with a team session,
`grep -c "main thread blocked" app.log` for the 1.1.6 era is 0.

## What can be locked / what is missing
- Lock now: WP1 + WP2. Grounds: 12-16 proof that log() took seconds inside one pollHooks run, and the
  12-17 proof that pollHooks itself blocks 1.6-2.0 s on a 3 KB file. Whatever makes the file calls slow,
  async calls keep the window responsive.
- Missing: (1) a stall of 5 s or more captured under 1.1.5 with a slow line beside it (0 hang-watch lines
  in 19.6 h of light use); (2) timing on the un-timed sites of section 2 (one 3.8 s block unattributed);
  (3) why file calls in the app data folder stall at all (GUESS: on-access scanning of files reopened per
  line, or disk load from parallel test/typecheck runs); (4) what ended the process on 12-14.

## Commands run (all read-only)
- `grep -c` per pattern on app.log / app.1.log -> counts in section 1 and 3.
- `grep -n "slow sync file I/O" app.log` -> 3 lines; `grep -n -E "main thread (blocked|responsive again)"` -> 54 lines.
- `grep -n "main event loop blocked"` filtered to the era -> 3 lines; per-day count and max via awk.
- awk gap scan of 12-14 09:24:30-09:41:27Z; `sed -n` of app.log 31300-31345, 42461-42475, 49895-50014, 50240-50264.
- `grep "records replayed in" app.log` -> replay timings.
- `ls -la` of %APPDATA%\rich-psmux, logs, hooks, cache, sessions -> sizes.
- `grep -c -a -F "Lock file can not be created" node_modules/electron/dist/electron.exe` -> 1.
- Grep of src/main for *Sync fs calls and their callers (section 2). No test, build or linter was run.
