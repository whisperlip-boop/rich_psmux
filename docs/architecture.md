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
