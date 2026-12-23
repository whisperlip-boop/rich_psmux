# Rich psmux

**A Windows desktop shell for Claude Code Agent Teams running on psmux.**

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Platform: Windows 11 x64](https://img.shields.io/badge/platform-Windows%2011%20x64-0078D6.svg)
![Electron 45](https://img.shields.io/badge/Electron-45-47848F.svg)

<img src="docs/mainwindow.png" alt="Main window" width="70%">

> 한국어 요약은 [아래](#한국어-요약)에 있습니다.

## Overview

Rich psmux is a Windows GUI for watching and driving Claude Code **Agent Teams** that run inside [psmux](https://github.com/psmux/psmux), all from a single desktop window.

- **One card = one teammate.** Each card shows that teammate's Claude Code screen (terminal) and has its own input box.
- **One tab = one psmux session** (= one team).
- The app attaches to the session through psmux **control mode**, receives the screen output and sends keystrokes. Claude Code itself still runs inside psmux exactly as usual.

What it does **not** do:

- It does not call the Anthropic API directly and has no conversation engine of its own. It does not handle authentication or billing itself.
  - Exceptions: a usage query (`GET /api/oauth/usage`) once at startup (when logged in) and when you click the usage **↻** button, and login/logout, which simply runs the Claude Code CLI (`claude auth login/logout/status`).
- No other network access, except the update check (see **Check for Updates** below): only when you click **Check for Updates** or turn on **Check for updates at startup**, the app reads the latest version string from the npm registry (Claude Code) and GitHub Releases (Rich psmux, and Pixel psmux when that add-on is installed) and runs `winget list` for PowerShell 7 and psmux. winget itself then contacts Microsoft's servers (the winget package index at `cdn.winget.microsoft.com` and the Microsoft Store catalog) and sends them the package Id and your region code. The app sends no tokens or user data.
- Files under `~/.claude` are **read only** (conversation history, team configuration, account email/organization, and the login token when usage is queried). The token is never stored, logged, or refreshed.
  - Exception: **deleting** a conversation (after confirmation) moves its `.jsonl` file and conversation folder to the Windows Recycle Bin (never a permanent delete).

## Features

- **New session** — pick a project folder; the app creates a psmux session and starts the lead (default `claude --agent ceo`).
- **Teammate cards** — added automatically (`@name` and team color), layouts with 1–5 cards, a per-card input box (Shift+Enter for a newline). No card header: the `@name` tag sits on the top edge of the input box so the terminal gets the most space.

<img src="docs/cardlayout.png" alt="Card layouts" width="60%">

- **History sidebar** — lists Claude Code conversations from all projects, grouped by folder, with search and a filter (status / recent activity / grouping / sort). Click one to resume it in a new tab. Rename, archive, stop session and delete from the **⋮** menu. Collapse with Ctrl+Shift+B, drag the edge to resize.

<img src="docs/historysidebar.png" alt="History sidebar" width="25%">

- **Tabs** — use several sessions at once; detach (session stays alive) or end. Live sessions are restored when you reopen the app. The **▾** button next to **[+]** starts plain `claude` (no agents) in your home folder, a recent folder, or any folder.
- **Attachments** — drag and drop files/folders, image/file buttons, paste images with Ctrl+V, add folders to the lead with `/add-dir`.
- **Card search and links** — Ctrl+Shift+F on a card searches its terminal, including scrollback (Enter / Shift+Enter for next / previous match, **Match Case**, Esc closes). Hyperlinks printed in a card's terminal (http and https only) open in the default browser after a confirmation; plain URL text is not clickable.
- **Restart chip** — when Claude Code exits in the lead pane (for example after `/exit`), the lead card shows **Restart** (new conversation in the same folder) and **Resume** (continue the previous conversation). Nothing restarts automatically.
- **Notifications** — a silent Windows notification when a team has finished or an agent needs your approval, only while Rich psmux is not the active window; click it to go to that tab and card. One reminder when an agent is still waiting for approval after 5 minutes. A tab whose agent finished while you were away shows a dot, and the tab bar shows how many tabs are unread.
- **Account area** — login email and organization, log in / log out, settings, light / dark / system theme.
- **Agent Settings** — lists agent definitions in `~/.claude/agents` and the project's `.claude/agents` (format errors are flagged), chooses the leader, and checks the teammate definitions it refers to and whether the team feature is on. The app never writes definition files.

<img src="docs/agentsetting.png" alt="Agent Settings" width="45%">

- **Usage bars** (session limit / weekly all models / weekly per model) — updated from the statusline of the Claude Code instances the app starts, once at startup, and on **↻** (subscription accounts only). Colors change at 70 % / 90 % / 100 %. The title also shows how full the context window of the current tab's lead is, e.g. **Usage (ctx: 42%)**.

<img src="docs/usage.png" alt="Usage bars" width="25%">

- **Check for Updates** — account **⋯** → **About** shows a table of Rich psmux, PowerShell 7, psmux and Claude Code with the installed version, the latest version and a status (**Up to date** / **Update available** / **Not installed** / **Check failed**).
  - **Check for Updates** checks all four at once (30 seconds per item, results cached for 24 hours). Rows that are **Update available** are checked by default; **Update** runs the checked items one at a time in a fixed order (Claude Code → psmux → PowerShell 7) and keeps going if one fails.
  - The commands (`claude update`, `winget upgrade --id … --exact`) run in a visible read-only **@update** terminal card, so you can see winget output, administrator (UAC) prompts and errors. **Stop** ends the current step and skips the rest.
  - Updating PowerShell 7 or psmux requires closing **all** running psmux sessions, including ones opened outside the app; the app asks first ("Close and Continue") and conversation history is kept.
  - After a Claude Code update, open sessions use the new version only after they restart.
  - The Rich psmux row only opens the GitHub release page in your browser; the app does not download or install itself. The same goes for the Pixel psmux row, which appears only when that add-on is installed.
  - Optional **Check for updates at startup** (Settings → **Updates**, off by default): checks once at startup and shows a banner when updates are available. It connects to the npm registry and GitHub Releases and runs winget (which contacts Microsoft's servers, as described above); nothing else.
- **Logs** — account **⋯** → **About** → **Open Log Folder**, or **Export Diagnostics…** to save a text report of the local logs for troubleshooting (user folder, credentials, typed text and pane content are masked or left out). Crash dumps are kept on this PC only and never uploaded.
- **31 UI languages** — see below.

## Add-ons

Rich psmux can load an add-on. [Pixel psmux](https://github.com/whisperlip-boop/pixel_psmux) is one: it adds a pixel-art office view of your team, turned on with the **PIXEL** toggle in the tab bar of a session tab.

- Add-ons live in `%APPDATA%\rich-psmux\addons\<id>`; an add-on's own installer puts it there. Without an add-on nothing changes.
- An add-on that needs a newer Rich psmux than the installed one is not loaded.
- To start once without any add-on, run `"%LOCALAPPDATA%\Programs\rich-psmux\Rich psmux.exe" --no-addons`.

## Supported languages

English · 한국어 · 日本語 · 中文（简体） · 中文（繁體） · Español (Latinoamérica) · Español (España) · Português (Brasil) · Français · Deutsch · Italiano · Nederlands · Indonesia · Filipino · Tiếng Việt · Türkçe · Русский · Українська · Dansk · Svenska · Norsk bokmål · Suomi · हिन्दी · বাংলা · தமிழ் · తెలుగు · मराठी · ગુજરાતી · ಕನ್ನಡ · മലയാളം · ਪੰਜਾਬੀ

- Pick one from the account **⋯** menu → **Language…**; it applies to every screen immediately, without a restart.
- Until you pick one, the app follows the Windows display language: an exact match, otherwise the main variant of the same language (e.g. `es-MX` → Spanish (Latin America), `pt-PT` → Portuguese (Brazil), `zh-HK` → Chinese (Traditional), `bn-BD` → Bengali, `no` → Norwegian Bokmål), otherwise English.
- Terminal contents, the card input placeholder and the **[Send]** button are not translated.
- Adding a language takes one dictionary file plus one registry line — see [docs/i18n.md](docs/i18n.md) (in Korean).

## Prerequisites

| Item | Details | Check |
|---|---|---|
| OS | Windows 11 (x64) | `winver` |
| PowerShell 7 | e.g. Microsoft Store install (`%LOCALAPPDATA%\Microsoft\WindowsApps\pwsh.exe`). Teammate panes start through a small helper script, so the pane shell's execution policy must allow local scripts (not `Restricted` or `AllSigned`) | `pwsh --version`, `Get-ExecutionPolicy` (check in the shell your panes use) |
| psmux | `winget install psmux` (a version with control mode support) | `psmux -V` |
| Claude Code | CLI installed and logged in. Environment variable `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1`, setting `teammateMode: auto` | `claude --version`, `claude auth status` |
| Agent definitions | `~/.claude/agents/*.md` (e.g. ceo, pm, developer …). If the lead command is `claude --agent ceo`, a `ceo` definition must exist | `Get-ChildItem ~/.claude/agents/*.md` |
| Node.js (recommended) | The hook that detects "waiting for permission approval" runs with `node` from PATH. Without it, a fallback is used that is not verified | `node --version` |
| winget (App Installer, for **Check for Updates**) | Needed to check and update PowerShell 7 and psmux from **About**. Without it those two rows show **Check failed** (Claude Code and Rich psmux still work) | `winget --version` |

The **Agent Settings** dialog also shows whether the team feature is on and where the flag was found.

## Installation

### Download the installer

1. Download `Rich-psmux-Setup-<version>.exe` from the [Releases page](https://github.com/whisperlip-boop/rich_psmux/releases) and run it. It installs for the current user without administrator rights.
   - The installer is not code-signed, so SmartScreen may warn you (**More info** → **Run anyway**).
   - The setup language follows Windows (Korean or English).
2. The setup wizard:
   - **License** — accept the MIT license.
   - **Prerequisites** — checks for psmux, PowerShell 7, Claude Code and winget. Each missing item gets a checkbox (checked by default) with the command it will run; uncheck it to install the item yourself later.
     - psmux: `winget install --id marlocarlo.psmux -e`
     - PowerShell 7: `winget install --id Microsoft.PowerShell -e` (its own installer may ask for administrator approval)
     - Claude Code: Anthropic's official installer, `irm https://claude.ai/install.ps1 | iex`
   - **Install** — copies the app to `%LOCALAPPDATA%\Programs\rich-psmux`, creates Start menu and desktop shortcuts, then runs the checked items one by one in console windows.
   - **Finish** — shows the result for each item and whether agent definitions (`%USERPROFILE%\.claude\agents`) and Agent Teams are set up. Setup never changes your `~/.claude` settings or environment variables; it only tells you what to do. The log is `%APPDATA%\rich-psmux\logs\installer.log`.
3. Silent install: `Rich-psmux-Setup-<version>.exe /S` installs or updates the app only (no prerequisite checks or installs).
4. **Uninstall:** Windows Settings → Apps → "Rich psmux" → Uninstall. psmux, PowerShell 7, Claude Code and `~/.claude` are not touched. App data (`%APPDATA%\rich-psmux`) is kept; delete it manually if needed.

### Build from source

```powershell
git clone https://github.com/whisperlip-boop/rich_psmux.git
cd rich_psmux
npm install
npm run dist     # → dist\Rich-psmux-Setup-<version>.exe
```

Then run the generated installer.

## Usage

### Quick start

1. Open the app from the shortcut.
2. Click **[+ New Session]**, or **[Select Folder…]** in the middle of the window, and pick a project folder.
3. The lead starts in the first card (default `claude --agent ceo`). Type your request in the card's input box.

### Cards and input

- When the lead spawns teammates, a card is added for each one (`@name`, team color). Choose a layout with 1–5 cards.
- Each card has its own input box. Enter sends, Shift+Enter inserts a newline. The card menu **⋮** is to the right of **[Send]**: **Ask the CEO to Stop This Teammate** (teammate cards), **Clear Output (Screen Only)**, **Pane Numbers & Session Info**, **Add Folder…**. It closes when you click outside it, press Esc or switch windows.

### Tabs

- Each tab is a psmux session; you can run several at once.
- The tab **×** (Ctrl+Shift+W) detaches and keeps the psmux session alive; **End…** in the tab's right-click menu terminates it.
- Exception: a tab that has no conversation yet is **ended** by ×, because there is nothing to come back to and a leftover session would keep the project folder locked. The × tooltip says which will happen.
- **▾** next to **[+]** — "Claude only (no agents)": plain `claude` in your home folder, a recent folder, or a folder you pick. Resuming that conversation from history keeps it agent-free.
- Running teams in several tabs at once multiplies Claude usage by the number of tabs (a warning appears on the tab bar when 2 or more tabs are working).
- If the connection to psmux drops, the tab's cards show **Disconnected** with a **[Reconnect]** button. While the psmux session is still alive, the app keeps reconnecting by itself; the tab ends only when psmux reports that the session is gone. **[Reconnect]** tries again at once.
- **Mute Notifications** in the tab's right-click menu silences that tab's notifications.

### History sidebar

- Click a conversation to resume it in a new tab. If the app still has a detached session for it, it reattaches instead of starting a new one.
- **⋮** menu (or right-click / Shift+F10): rename, archive, **Stop Session…** (for a conversation running without a tab), delete, **Copy Session ID**, **Copy Resume Command**.
- A folder header's menu has **Delete…**, which moves every conversation shown under that folder to the Recycle Bin; conversations that are open or running are skipped.
- Search matches titles, folder, git branch, model and the first message. Press Enter to search inside conversation text.
- **Sessions without a tab** — shown at the top only when they exist: app sessions whose tab was closed but that are still alive and have no conversation yet. Click to reconnect, or **⋮ → Stop Session…** to end it and free the folder.
- Rename and archive are stored in the app only and are not reflected in Claude Code's `/resume` list.

### Attachments

- Drag and drop files or folders onto a card, or use the image/file buttons.
- Paste an image with Ctrl+V (saved as PNG; the path is inserted).
- Add a folder to the lead with `/add-dir`, then pick the confirmation option (1. Yes, for this session …) in the card.

### Account

- The account area at the bottom of the sidebar shows the login email and organization.
- **Log In / Log Out** are in the account **⋯** menu. Log In runs `claude auth login` in a card in a new tab. Logging out does not close open tabs.

### App data

`%APPDATA%\rich-psmux`: `settings.json`, `ui-state.json`, `sessions\`, `hooks\`, `clips\` (pasted images, deleted after 7 days), `cache\update-check.json` (last update check, 24 hours), `logs\app.log`, `addons\` (add-ons), `exec-shim\` (teammate pane helper script), `Crashpad\` (crash dumps, newest 5 kept, never uploaded).

## Settings

Account area **⋯** → **Settings…**

<img src="docs/settings.png" alt="Account menu" width="25%">

<details>
<summary>Settings reference</summary>

| Item | Default | When it applies |
|---|---|---|
| psmux path | Empty = auto-detect from PATH, then the winget default location | From the next new session |
| PowerShell 7 path | Empty = psmux default shell | From the next new session. Applied as `default-shell` for that session only, so every pane starts in this shell. Only `pwsh.exe` or `powershell.exe` are supported |
| Lead command | `claude --agent ceo` (empty = default) | From the next new session |
| History path | `~/.claude/projects` | Reloaded as soon as you save. The app only reads this folder. A drive root is rejected |
| Show SDK (sdk-cli) conversations | Off | Immediately |
| Check for updates at startup (**Updates**) | Off | From the next start. When on, checks once at startup (reuses a result younger than 24 hours) and shows a banner if updates are available |
| Terminal font / size | `"D2Coding", "Cascadia Mono", Consolas, "Malgun Gothic", monospace` / 13 | Immediately |
| Theme | Light | Immediately (System follows Windows). The terminal area is black in both themes |
| Show input bar under each card | On | Immediately. When off, you type directly in the terminal; attachments, **Send** and the card menu are hidden |
| Show a Windows notification when an agent finishes or needs approval (**Notifications and sleep**) | On | Immediately |
| Quiet hours | Empty (off) | Immediately. No notifications or taskbar flashes between the two times (local time, may cross midnight) |
| Keep the computer awake | Off | Immediately. Off / While agents are working / Always. The screen can still turn off, and closing the lid or choosing Sleep still puts the computer to sleep |
| Language (account **⋯** → **Language…**) | Windows display language, matched to a supported language, otherwise English | Immediately, including open dialogs, tabs and app messages |

- Paths are saved only when empty (default) or an existing absolute path; invalid values show an error and are not saved.
- Settings are stored only in the app data folder; nothing is written to `~/.claude`.
- The lead command is rejected if it contains app-reserved options such as `-r`, `-c`, `--settings` or characters such as `&`, `;`, `|`, `#`.
- Save network (UNC) paths one at a time: right after an unresponsive one is checked, another may be rejected for about 20 seconds.

</details>

## Development

| Script | What it does |
|---|---|
| `npm run dev` | Build, then run Electron |
| `npm start` | Run Electron on the existing build |
| `npm test` | Unit tests (vitest) |
| `npm run itest` | psmux integration tests (creates and cleans up real psmux sessions, no Claude calls) |
| `npm run itest:intl` | Checks every UI language's date/number formatting in the real Electron runtime |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run build` | Type check + bundle into `out\` |
| `npm run dist` | Type check + production bundle + NSIS installer → `dist\Rich-psmux-Setup-<version>.exe` |

Requirements: Node.js LTS and npm, plus the [Prerequisites](#prerequisites) to run the app.

| Path | Role |
|---|---|
| `src/main` | Electron main process: psmux control mode client, sessions, history, settings |
| `src/preload` | Minimal API exposed to the renderer |
| `src/renderer` | UI (Preact, xterm.js) |
| `src/shared` | Shared types, i18n dictionaries and pure logic |
| `src/hook` | Hook recorder for "waiting for permission approval" detection, usage statusline recorder |

<details>
<summary>Build and packaging notes</summary>

- Bundling uses esbuild (`scripts/build.mjs`); packaging uses electron-builder (NSIS, no code signing). Hook scripts live outside the asar (`resources\app.asar.unpacked\out\hook`) so an external `node` can read them.
- The installer and window icon is `src/img/logo2.ico`.
- Environment variables used only in development runs (`CTD_USER_DATA_DIR`, `CTD_AUTOSTART_FOLDER`, `CTD_LEAD_COMMAND`, `CTD_TEST_PICK_*`, etc.) are ignored by the installed app.

</details>

## Known limitations

<details>
<summary>psmux behavior differences the app works around</summary>

| Behavior | How the app handles it |
|---|---|
| `send-keys -l` / `-H` are delivered but return `%error command timed out` | That error from these two forms is treated as success |
| Window ID in window notifications is always `@1`; some changes produce no layout notification | Notifications are only a "changed" signal; the real list is re-read with `list-panes` |
| `resize-pane -x/-y` doesn't work or gives a different size | Not used (`resize-window` instead) |
| `-CC -t <name>` ignores the target and creates a new session | Checked with `has-session` first, then `attach -t` |
| `paste-buffer` commands return `unknown command` in control mode | Bracketed paste markers are sent directly with `send-keys -H` |
| `'\''` quoting is not supported; double quotes handle only `\"` and `\\` | Single quotes are split into separate arguments |
| `new-session` inherits the caller's environment variables (SHELL, CLAUDE_*, etc.) | Those variables are cleared when launching psmux |
| With `resize-window -y N`, the pane is sometimes N-1 rows | The real size is read back and the terminal row count is matched |
| `S-Enter` is sent as the same value as `M-Enter` | Claude Code panes use bracketed paste; pwsh panes use `C-j` between lines |
| After a teammate exits, its pane remains with `pane_dead=1` | Only dead panes inside the app's sessions are cleaned up |
| CLI `list-panes -a` also lists panes of other sessions | Only `list-panes -s -t <session>` is used |

</details>

<details>
<summary>Claude Code</summary>

- If the input contains an `@"file path"` reference, Enter may be consumed by autocomplete, so the app sends an `End` key right before Enter.
- `/add-dir` fails if the path is quoted, so the app inserts it without quotes.
- A drive root is inserted as `@"C:/"` (a trailing `\"` may be read as an escape).

</details>

<details>
<summary>Other</summary>

- No code signing (SmartScreen warning).
- The title bar is drawn by the app; the minimize/maximize/close buttons use Electron `titleBarOverlay`. Windows only.
- If the clipboard holds only the `PNG` format without a bitmap, Electron cannot read the image and Ctrl+V does nothing. Most capture tools (Win+Shift+S, etc.) also put a bitmap on the clipboard.
- psmux sessions not created by the app appear by name only in **Running psmux Sessions…** and cannot be attached.
- Deleting a conversation moves the conversation and teammate `.jsonl` files and conversation folders to the Recycle Bin. Conversations that are open in a tab or running cannot be deleted.
- Log In / Log Out use `claude` from PATH (.exe, or .cmd from an npm install). If it cannot be found, the menu items are disabled.
- Check for Updates reads winget output by the package Id row and exit code only (it works with any Windows display language). Anything it cannot read is shown as **Check failed**, never as **Up to date**. PowerShell 7 / psmux installed outside winget show **Check failed**.
- An elevated installer started by winget (after a UAC prompt) may keep running after **Stop**; the step is still marked failed.

</details>

## License

MIT — see [`LICENSE`](LICENSE).

Open-source software this app uses or works with:

| Component | License | Notes |
|---|---|---|
| [psmux](https://github.com/psmux/psmux) | MIT | Installed separately (not bundled) |
| [Electron](https://www.electronjs.org/) | MIT | Bundled in the installer (`LICENSE.electron.txt`, `LICENSES.chromium.html`) |
| [xterm.js](https://xtermjs.org/) (`@xterm/xterm`, `addon-fit`, `addon-search`, `addon-unicode11`) | MIT | Included in the renderer bundle |
| [Preact](https://preactjs.com/) | MIT | Included in the renderer bundle |
| [electron-builder](https://www.electron.build/) | MIT | Build tool (not included in the installer) |
| [NSIS](https://nsis.sourceforge.io/) | zlib/libpng | Generates the installer/uninstaller |

Rich psmux is an independent project. It is not affiliated with, endorsed by, or sponsored by the psmux project or its authors; "psmux" in the name only describes what the app works with. psmux is not bundled or modified — install it yourself (`winget install psmux`); it is used under its own MIT license.

Claude and Claude Code are products of Anthropic. Claude Code is not bundled or redistributed — install it from Anthropic's official channels; it is used under Anthropic's own terms. This project is not affiliated with or endorsed by Anthropic.

---

## 한국어 요약

Rich psmux는 psmux에서 돌아가는 Claude Code **Agent Teams**를 데스크톱 창 하나에서 보고 조작하는 Windows용 GUI입니다. 팀원 한 명이 카드 하나, 탭 하나가 psmux 세션 하나입니다. 앱은 psmux **control mode**로 세션에 붙어 화면을 받고 키를 보내며, Claude Code는 원래대로 psmux 안에서 실행됩니다.

- Anthropic API를 직접 부르지 않고 자체 대화 엔진도 없습니다. 예외: 사용량 조회 `GET /api/oauth/usage`(기동 시 1회 + ↻ 클릭 시), 로그인·로그아웃은 `claude auth login/logout/status` CLI 실행.
- `~/.claude`는 읽기만 합니다. 예외: 대화 삭제 시 확인 후 `.jsonl`과 대화 폴더를 Windows 휴지통으로 옮김(영구 삭제 없음).
- 그 밖의 네트워크 접속은 업데이트 확인뿐입니다: **업데이트 확인**을 누르거나 **시작 시 업데이트 확인**을 켰을 때만 npm registry(Claude Code)·GitHub Releases(Rich psmux, 설치돼 있으면 Pixel psmux)에서 최신 버전 문자열을 읽고 PowerShell 7·psmux에 대해 `winget list`를 실행합니다. 이때 winget이 Microsoft 서버(winget 패키지 색인 `cdn.winget.microsoft.com`, Microsoft Store 카탈로그)에 접속해 패키지 Id와 지역 코드를 보냅니다. 앱은 토큰·사용자 데이터를 보내지 않습니다.
- UI 언어 31개 지원: 계정 ⋯ → **언어…**에서 선택하면 재시작 없이 바로 바뀝니다(기본값은 Windows 표시 언어).

### 사전 준비

- Windows 11 (x64), PowerShell 7(`pwsh --version`). 팀원 칸이 작은 도우미 스크립트로 시작하므로 칸 셸의 실행 정책이 로컬 스크립트를 허용해야 합니다(`Restricted`·`AllSigned` 불가, 칸이 쓰는 셸에서 `Get-ExecutionPolicy`로 확인)
- psmux: `winget install psmux` (control mode 지원 버전, `psmux -V`)
- Claude Code CLI 설치·로그인, `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1`, `teammateMode: auto`
- 에이전트 정의 `~/.claude/agents/*.md` — 리드 명령이 `claude --agent ceo`면 `ceo` 정의 필요
- Node.js 권장 — 권한 승인 대기 감지 hook을 PATH의 `node`로 실행
- winget(앱 설치 관리자) — 앱 정보의 업데이트 확인에서 PowerShell 7·psmux를 확인·업데이트할 때 필요(없으면 두 행은 "확인 실패")

### 설치

1. [Releases](https://github.com/whisperlip-boop/rich_psmux/releases)에서 `Rich-psmux-Setup-<버전>.exe`를 받아 실행합니다. 관리자 권한 없이 `%LOCALAPPDATA%\Programs\rich-psmux`에 설치됩니다. 코드 서명이 없어 SmartScreen 경고가 뜨면 "추가 정보" → "실행".
2. 설치 마법사: MIT 라이선스 동의 → 필수 구성 요소 확인(psmux·PowerShell 7·Claude Code·winget, 없는 항목은 체크하면 앱 설치 후 콘솔 창에서 설치) → 설치 → 완료(항목별 결과, 에이전트 정의·Agent Teams 안내, 로그 `%APPDATA%\rich-psmux\logs\installer.log`). `~/.claude` 설정과 환경 변수는 바꾸지 않습니다. `/S`는 앱만 설치·업데이트합니다.
3. 소스 빌드: `git clone` → `npm install` → `npm run dist` → `dist\Rich-psmux-Setup-<버전>.exe`.
4. 제거: Windows 설정 → 앱 → "Rich psmux". psmux·PowerShell 7·Claude Code·`~/.claude`는 건드리지 않고, `%APPDATA%\rich-psmux`(앱 데이터)는 남으므로 필요하면 직접 삭제하세요.

### 사용법

1. **[+ 새 세션]** 또는 가운데 **폴더 선택…** → 프로젝트 폴더 선택 → 첫 카드에서 리드 실행.
2. 팀원 카드는 자동 추가되며 레이아웃 1~5, 카드별 입력창(Shift+Enter 줄바꿈). 카드 ⋮ 메뉴: **이 팀원 종료 요청**(팀원 카드)·**출력 지우기 (화면만)**·**칸 번호·세션 정보**·**폴더 추가…**. 카드에서 Ctrl+Shift+F로 스크롤백까지 터미널 검색, 터미널에 출력된 하이퍼링크(http·https만)는 확인 후 기본 브라우저로 열림(일반 URL 글자는 클릭되지 않음). 리드 칸에서 Claude Code가 끝나면(`/exit` 등) 리드 카드에 **다시 시작**(같은 폴더에서 새 대화)·**이어서 시작**(이전 대화 계속)이 뜨며 자동으로 다시 시작하지는 않습니다.
3. 탭은 분리(세션 유지)/종료, 앱을 다시 열면 살아 있는 세션 복원. **[+]** 옆 **▾**는 에이전트 없이 `claude`만 실행. psmux 연결이 끊기면 카드에 **연결이 끊어졌습니다**와 **다시 연결** 버튼이 뜨고, psmux 세션이 살아 있는 동안 앱이 스스로 다시 연결합니다(psmux가 세션이 없다고 답할 때만 탭이 끝남). **다시 연결**은 바로 다시 시도합니다.
4. 왼쪽 사이드바에서 대화 검색·필터·⋮ 메뉴(이름 변경·보관·세션 끊기·삭제·**세션 ID 복사**·**이어가기 명령 복사**), 클릭하면 새 탭에서 이어가기. 검색은 제목·폴더·git 브랜치·모델·첫 메시지에 맞추고, Enter를 누르면 대화 본문까지 찾습니다. 폴더 머리글 메뉴의 **삭제…**는 그 폴더에 보이는 대화를 한 번에 휴지통으로 옮깁니다(열려 있거나 실행 중인 대화는 건너뜀). 접기 Ctrl+Shift+B.
5. 첨부: 드래그, 이미지 Ctrl+V, 리드에 `/add-dir`.
6. 계정 ⋯ 메뉴: 설정, 에이전트 설정, 언어, 로그인·로그아웃. 사용량 막대는 자동 갱신, ↻로 수동 갱신(구독 계정만). 제목에 현재 탭 리드의 컨텍스트 사용률이 함께 보입니다(예: **사용량 (ctx: 42%)**).
7. 알림: Rich psmux가 활성 창이 아닐 때 팀이 끝나거나 에이전트가 승인을 기다리면 소리 없는 Windows 알림(클릭하면 그 탭·카드로 이동), 승인 대기가 5분 이어지면 한 번 더 알림. 자리를 비운 사이 끝난 탭은 점으로 표시되고 탭 바에 개수가 보입니다. 탭 오른쪽 클릭 → **알림 끄기**로 탭별 끄기. 설정 → **알림·절전**에서 **에이전트가 차례를 마치거나 승인을 기다리면 Windows 알림 표시**, **방해 금지 시간**, **컴퓨터 잠자기 막기**를 정합니다. 설정의 **각 카드 아래에 입력창 표시**를 끄면 터미널에 바로 입력합니다.
8. 로그: 계정 ⋯ → **앱 정보** → **로그 폴더 열기**, **진단 정보 내보내기…**(사용자 폴더·인증 정보·입력한 글·칸 내용은 가리거나 뺀 텍스트 보고서). 크래시 덤프는 이 PC에만 남고 업로드하지 않습니다.
9. 업데이트 확인: 계정 ⋯ → **앱 정보**에서 Rich psmux·PowerShell 7·psmux·Claude Code의 설치/최신 버전과 상태(최신·업데이트 가능·미설치·확인 실패)를 보고 **업데이트 확인** → **업데이트**. 업데이트 가능 항목은 기본 체크, Claude Code → psmux → PowerShell 7 순으로 하나씩 실행되며 출력은 읽기 전용 **@update** 카드에 보입니다(실패해도 다음 항목 진행, 중지 가능). PowerShell 7·psmux 업데이트는 앱 밖 세션을 포함한 모든 psmux 세션을 닫아야 하며(확인 후 진행, 대화 기록은 남음), Claude Code는 열린 세션을 재시작해야 새 버전이 적용됩니다. Rich psmux 행과 Pixel psmux 행(추가 기능이 설치돼 있을 때만 보임)은 GitHub 릴리스 페이지를 브라우저로 열기만 합니다. 설정 → **업데이트**의 **시작 시 업데이트 확인**(기본 꺼짐)을 켜면 시작할 때 한 번 확인하고 업데이트가 있으면 배너를 띄웁니다.

### 추가 기능

Rich psmux는 추가 기능을 불러올 수 있습니다. [Pixel psmux](https://github.com/whisperlip-boop/pixel_psmux)는 팀을 픽셀 아트 사무실로 보여 주는 추가 기능으로, 세션 탭의 탭 바에 있는 **PIXEL** 토글로 켭니다. 추가 기능은 `%APPDATA%\rich-psmux\addons\<id>`에 있으며(추가 기능의 설치 프로그램이 넣음), 설치된 Rich psmux보다 새 버전을 요구하는 추가 기능은 불러오지 않습니다. 추가 기능 없이 한 번 시작하려면 `"%LOCALAPPDATA%\Programs\rich-psmux\Rich psmux.exe" --no-addons`로 실행하세요.

설정·알려진 제약·개발 구조의 상세 내용은 위 영어 섹션을 참고하세요.

### 라이선스

MIT — [`LICENSE`](LICENSE). Rich psmux는 독립 프로젝트로, psmux 프로젝트·작성자나 Anthropic과 제휴·보증 관계가 없습니다. 이름의 "psmux"는 함께 동작하는 대상을 나타낼 뿐입니다. psmux(MIT)와 Claude Code(Anthropic 약관)는 이 앱에 포함·재배포되지 않으며 각자 따로 설치합니다.
