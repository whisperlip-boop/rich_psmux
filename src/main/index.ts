// Electron main: 창 생성, IPC, 탭 세션 관리. 렌더러는 sandbox + contextIsolation, Node 접근은 preload API로만.

import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { homedir, release, uptime } from 'node:os';
import { isAbsolute, join, parse, resolve } from 'node:path';

import { app, BrowserWindow, clipboard, crashReporter, dialog, ipcMain, nativeImage, nativeTheme, Notification, powerMonitor, powerSaveBlocker, protocol, shell, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';

import type {
  AccountDto, AgentsDto, AppearanceDto, ContentSearchResultDto, DetachedSessionDto, EditableSettings, HistoryDto, ExportDiagnosticsResultDto, HistoryStopDto, LogoutResultDto, OpenLogsResultDto, OpenResult, PsmuxSessionDto, RunningDto, SaveSettingsResult, SettingsView,
  SetLanguageResultDto, TrashPreviewDto, TrashResultDto, UpdateStateDto, UsageDto,
} from '../shared/api';
import { AGENT_NAME_RE, AGENT_TEMPLATE, leadCommandFor, PLAIN_LEAD_COMMAND, resumeCommand } from '../shared/agents';
import { pickClipImage } from '../shared/attach';
import { getLang, isLang, langFromLocales, msg, resolveMsg, setLang, tr, type Lang, type Msg } from '../shared/i18n';
import { SESSION_ID_RE } from '../shared/ids';
import { CONTENT_QUERY_MAX, CONTENT_QUERY_MIN } from '../shared/search';
import { ActivityFeed } from './activity/feed';
import { ADDON_SCHEME, addonDto, addonFailLine, loadAddon, serveAddon } from './addons';
import { listMetaSessions, readSessionMeta, removeSessionFiles, UiStateStore, type SessionMeta } from './appData';
import { listAgents } from './agentsScan';
import { AuthCache, type AuthCheckResult } from './authCache';
import { isShellCommand, LOGOUT_TIMEOUT_MS, loggedInFrom, parseAuthStatus, runClaude, STATUS_TIMEOUT_MS, stepLogin, type LoginWatch } from './auth';
import {
  agentsDir, claudeHomeDir, listRunningSessionFiles, projectDirName, projectsDir, readAccount, readProjectRange, readRunningSessionFile, resolveProjects, setProjectsDir,
} from './claudeHome';
import { cleanupClips, saveClipPng } from './clips';
import { selectDetached, sessionHasConversation } from './detached';
import { argvSummary, busyFresh, clearLockAcks, clearRunMarker, DIAG_LOG_TAIL_BYTES, diagnosticsText, errCode, lagReportDue, listCrashDumps, lockAckReader, lockAckWriter, lockAnswer, lockNoAnswer, memSummary, metricsSummary, noteRunStart, pruneCrashDumps, readTail, retryLock, startHangWatch } from './diag';
import { searchContent, type SearchToken } from './history/contentSearch';
import { HistoryIndexer } from './history/indexer';
import { HistoryMetaStore } from './historyMeta';
import { KeepAwake } from './keepAwake';
import { toHistoryDtos } from './history/list';
import { checkKillable, isDefinitiveRefusal, judgeOwner, killProcessTree, queryProcess, resolveAbsentSession, type KillCheckDeps } from './history/procKill';
import {
  buildRunning, dropPreBoot, filterExcluded, findRunning, lowerBootFloor, takeForceOffer, isKillablePid, sessionFileOwns, isSafeSessionName, pidAlive, planStop, stopFailMessage, type RunningConversation, type StopFailCode, type StopPlan,
} from './history/running';
import { webUrl } from './externalUrl';
import { errMsg, flushLog, flushLogSync, initLogger, log, slowIoNote } from './logger';
import { checkSession, hasSession, psmuxCli } from './psmux/cli';
import { asarUnpackedPath, cleanEnv, probeDir, probeExecutable, resolveClaude, resolveNode, resolvePsmux, resolveWinget, unreachableMsg, unreachableReason } from './psmux/env';
import { ensureExecShim, isWindowsPowerShell, policyBlocksShim, readExecutionPolicy } from './psmux/execShim';
import { TabSession, type TabState } from './psmux/sessionManager';
import { classifySessions, isAppSessionName, parseListSessions, selectRestorable, staleSessions } from './psmux/sessionName';
import { DEFAULT_SETTINGS, leadCommandError, noticeAllowed, pushRecent, SettingsStore, validateSettings, type Settings } from './settings';
import { movableSummary, moveToTrash, planTrash, trashOrder } from './trash';
import { accountSwitched, autoRefreshUsage, UsageTracker } from './usage';
import { releasePageUrl, UpdateService } from './update/service';
import { USAGE_FILE } from './usageFile';

// 앱 데이터 = %APPDATA%\rich-psmux (package.json name과 같음, 명시적으로 고정)
// CTD_USER_DATA_DIR: 검증 자동화용(개발 전용) 격리 폴더. Electron은 APPDATA 환경변수를 무시하므로 ready 전에 경로를 직접 바꾼다.
// 설치본에서는 무시한다. 드라이브가 있는 절대 경로만 쓰고(상대·드라이브 상대 경로는 실행 위치에 따라 달라짐),
// 폴더를 못 만들면 기본 경로로 돌아간다(로거 준비 전이라 예외가 나면 아무 기록 없이 앱이 죽음)
const devUserDataRaw = app.isPackaged ? '' : (process.env.CTD_USER_DATA_DIR ?? '').trim();
let devUserData: string | null = null;
let devUserDataWarn: string | null = null;
if (devUserDataRaw) {
  // Windows에서 '/x'·'(역슬래시)x'는 isAbsolute여도 현재 드라이브 기준이라 거부. 루트가 'C:' + 구분자(3글자)여야 함
  const root = parse(devUserDataRaw).root;
  if (!isAbsolute(devUserDataRaw) || !/^[A-Za-z]:/.test(root) || root.length !== 3) {
    devUserDataWarn = `CTD_USER_DATA_DIR ignored (needs an absolute path with a drive): ${devUserDataRaw}`;
  } else {
    try {
      mkdirSync(devUserDataRaw, { recursive: true });
      devUserData = devUserDataRaw;
    } catch (e) {
      devUserDataWarn = `CTD_USER_DATA_DIR ignored (cannot create folder: ${errMsg(e)}): ${devUserDataRaw}`;
    }
  }
}
app.setPath('userData', devUserData ?? join(app.getPath('appData'), 'rich-psmux'));
const dataDir = app.getPath('userData');
initLogger(join(dataDir, 'logs'), !app.isPackaged);
log('info', `startup: logger ready at process uptime ${Math.round(process.uptime() * 1000)} ms`);
if (devUserDataWarn) log('warn', devUserDataWarn);
/** 단일 실행 잠금을 못 얻었을 때 다시 시도하는 간격(ms)과 최대 대기(ms). */
const LOCK_RETRY_MS = 500;
const LOCK_WAIT_MS = 8000;
/** main 멈춤 감시의 심장박동 간격(ms). 워커가 1 s마다 보므로 그보다 짧게. */
const HANG_BEAT_MS = 500;
// 설정·화면 상태·애드온을 읽기 전에 잠금부터 잡는다(기다린 끝에 얻으면 이전 실행이 끝난 뒤의 상태를 읽는다)
const lockResult = acquireSingleInstanceLock();
/** app ready 시각(기동 시간 진단 로그의 기준). */
let readyAt = 0;
const sinceReady = (): number => Date.now() - readyAt;
/** 기동 직후 main 이벤트 루프 멈춤 감시 기간·간격·경고 기준(ms). */
const LAG_PROBE_MS = 60_000;
const LAG_TICK_MS = 100;
/** 기동 감시가 끝난 뒤의 감시 간격(ms). */
const LAG_IDLE_TICK_MS = 1000;
const LAG_WARN_MS = 500;
/** 실행 중 표지(ready 때 쓰고 will-quit에서 지움). 다음 기동 때 남아 있으면 비정상 종료로 기록. */
const RUN_MARKER = join(dataDir, 'run-marker.json');
/** 기동 때 남겨 둘 최신 크래시 덤프 수. */
const CRASH_DUMPS_KEEP = 5;
const settings = new SettingsStore(join(dataDir, 'settings.json'));
const uiStore = new UiStateStore(join(dataDir, 'ui-state.json'));
const indexer = new HistoryIndexer(join(dataDir, 'cache', 'history-index.json'));
// 히스토리 항목 표시 이름·보관 목록. ~/.claude 는 바꾸지 않는다
const historyMeta = new HistoryMetaStore(join(dataDir, 'history-meta.json'));
// 사용량: statusline 스크립트가 쓰는 usage.json 감시 + ↻ 수동 갱신. 첫 app:init 때 저장값을 읽고 감시를 시작한다
const usageFile = join(dataDir, USAGE_FILE);
const usage = new UsageTracker(usageFile);
let usageReady: Promise<void> | null = null;
/** 기동 직후 자동 1회 갱신(첫 app:init 뒤 한 번만, 렌더러 새로고침으로 다시 부르지 않음). */
let startupUsage: Promise<boolean> | null = null;
usage.on('update', (d: UsageDto) => send('usage:update', d));
setProjectsDir(settings.get().historyDir);
nativeTheme.themeSource = settings.get().theme;
const tabs = new Map<string, TabSession>();
let win: BrowserWindow | null = null;
let history: HistoryDto = { status: 'loading', items: [] };
let running: RunningConversation[] = [];
let runningJson = '';
let restoring: Promise<void> | null = null;
/**
 * 시작 복원으로 붙는 중인 세션 이름. 붙기가 끝날 때까지 렌더러에 탭 상태를 보내지 않는다
 * (실패하면 지금처럼 탭이 아예 생기지 않게. 성공하면 restoreSessions가 그때 상태를 보낸다).
 */
const restoringTabs = new Set<string>();
/** 렌더러에 알린 탭(붙는 중인 복원 탭 제외), 만든 순서. */
const shownTabs = (): TabSession[] => orderedTabs().filter((t) => !restoringTabs.has(t.tabId));
/** 시작 복원에서 동시에 붙는 세션 수(실측: 6개를 한꺼번에 붙이면 main이 0.6~2.8초씩 멈추고 psmux CLI가 서버에서 줄을 섬). */
const RESTORE_CONCURRENCY = 2;
/** 창 첫 그리기(ready-to-show)를 기다리는 최대 시간(ms). 이벤트가 오지 않아도(최소화로 시작 등) 복원은 시작한다. */
const FIRST_PAINT_WAIT_MS = 3000;
/** 창이 처음 그려졌을 때(또는 FIRST_PAINT_WAIT_MS 뒤) resolve. 시작 복원은 이 뒤에 시작한다(createWindow에서 설정). */
let firstPaint: Promise<void> = Promise.resolve();
/** 같은 대화를 연달아 클릭해도 세션을 두 번 만들지 않게 진행 중인 열기를 공유한다. */
const opening = new Map<string, Promise<OpenResult>>();
/** 진행 중인 붙기(세션 이름 → 결과). attachSession이 같은 세션을 동시에 두 번 붙지 않게 공유하고, 끝나면 지운다. */
const attaching = new Map<string, Promise<OpenResult>>();
/** 히스토리 "세션 끊기…" 작업 하나: 앱 세션이면 탭 없는 연결, 결과. */
interface StopJob { conn: TabSession | null; done: Promise<HistoryStopDto> }
/** 끊는 중인 대상(psmux 세션 이름 또는 `pid:<n>` → 작업). 그 사이 탭으로 붙거나 두 번 끊지 않게 한다. */
const stopping = new Map<string, StopJob>();
/**
 * 끊기에서 확정적으로 거부된(pid 재사용·Claude 아닌 이미지) 세션 파일: pid → 그때의 sessions/<pid>.json 수정 시각.
 * 실행 목록에서 빼서 삭제·이어가기가 막히지 않게 한다. 메모리에만 두고(~/.claude는 쓰지 않음), 수정 시각이 바뀌면 무효.
 */
const notRunning = new Map<number, number>();
/** 부팅 시각 하한(epoch ms, 늦어지지 않음): 이보다 먼저 쓰인 세션 파일은 실행 목록에서 뺀다. */
let bootFloor = Infinity;
/** 세션 끊기에서 강제 종료를 제안한 대상: 대화 ID(소문자) → pid. force 요청은 같은 pid일 때만 종료한다. */
const forceOffers = new Map<string, number>();
const RUNNING_POLL_MS = 2500;
/** 탭 없는 앱 세션 마지막 목록과 그 JSON(바뀌었을 때만 보낸다). */
let detached: DetachedSessionDto[] = [];
let detachedJson = '';
/** refreshDetached 세대 번호: 겹친 호출 중 마지막 것만 결과를 보낸다. */
let detachedGen = 0;
const DETACHED_POLL_MS = 10_000;
/**
 * 업데이트 확인·실행(앱 정보). 결과는 <앱 데이터>/cache/update-check.json에 24시간 캐시. 시작 시 확인은 설정이 켜져 있을 때만(app ready 뒤).
 * psmux·PowerShell 7 단계가 있으면 실행 전에 모든 psmux 세션을 닫고, 실행이 끝날 때까지 psmux를 실행하는 기능을 막는다(교체 중인 exe를 잠그지 않게).
 */
const updates = new UpdateService({
  appVersion: app.getVersion(), cacheFile: join(dataDir, 'cache', 'update-check.json'),
  // 잠금(sessionsLocked) 전에 시작한 붙기(시작 복원·진행 중 재연결)가 끝난 뒤 닫는다: 탭 등록 전이던 세션이 닫기에서 빠져 교체 중 psmux를 실행하지 않게.
  // 붙기 작업은 예외로 끝날 수도 있어(설정 단계 예외) 결과와 무관하게 모두 끝나기만 기다린다
  resolveClaude, resolveWinget, closeSessions: async () => {
    await Promise.allSettled([restoring, ...attaching.values()]);
    return closeAllSessionsForUpdate();
  },
  onState: (s: UpdateStateDto) => send('update:state', s), onOutput: (d: Uint8Array) => send('update:output', d),
  // 확인할 때마다 폴더를 다시 읽는다(설치·제거가 재시작 없이 다음 확인에 반영). 안전 모드면 추가 기능 행 없음
  addon: () => (noAddons ? null : loadAddon(addonRoot, app.getVersion(), true)?.manifest ?? null),
});
/** 업데이트가 psmux를 쓰지 못하게 막는 동안의 안내(현재 UI 언어). */
const updateBusyError = (): string => tr('update.busy');

// 검증 자동화용(개발 전용) 환경변수: 지정 폴더로 세션 자동 생성, 프롬프트 1회 입력, 스크린샷 저장, 자동 종료
// 설치본(app.isPackaged)에서는 무시: 환경변수만으로 세션이 종료되거나 명령이 바뀌지 않게 함
const devEnv: NodeJS.ProcessEnv = app.isPackaged ? {} : process.env;
const AUTO = {
  folder: devEnv.CTD_AUTOSTART_FOLDER,
  prompt: devEnv.CTD_AUTOPROMPT,
  shot: devEnv.CTD_SCREENSHOT,
  shotDelayMs: Number(devEnv.CTD_SCREENSHOT_DELAY_MS ?? 45000),
  quit: devEnv.CTD_AUTOQUIT === '1',
  killOnQuit: devEnv.CTD_KILL_ON_QUIT === '1',
  leadCommand: devEnv.CTD_LEAD_COMMAND,
  /** 파일 선택 창 대신 쓸 경로('|' 구분) / 폴더 추가 선택 창 대신 쓸 폴더. 네이티브 창은 자동화로 조작할 수 없어서. */
  pickFiles: devEnv.CTD_TEST_PICK_FILES,
  pickDir: devEnv.CTD_TEST_PICK_DIR,
  /** 종료 정리(잠금을 놓은 뒤 파일 작업 전)를 이만큼(ms, 최대 60 s) 동기로 멈춘다: 느린 디스크에서 종료가 늦어질 때의 재실행 검증용. */
  quitStallMs: Math.min(60_000, Math.max(0, Number(devEnv.CTD_TEST_QUIT_STALL_MS) || 0)),
};

// 추가 기능(최대 1개, ADR-0001). 스킴은 ready 전에만 등록할 수 있어 여기서 바로 찾고, 있을 때만 등록한다(없으면 v1.0.5와 같음).
// --no-addons·RICH_PSMUX_NO_ADDONS=1: 안전 모드. RICH_PSMUX_ADDON_DIR: 개발용 폴더(설치본에서는 무시)
const noAddons = process.argv.includes('--no-addons') || process.env.RICH_PSMUX_NO_ADDONS === '1';
if (noAddons) log('info', 'addons disabled (--no-addons)');
const addonRoot = devEnv.RICH_PSMUX_ADDON_DIR ? resolve(devEnv.RICH_PSMUX_ADDON_DIR) : join(dataDir, 'addons');
const addon = noAddons ? null : loadAddon(addonRoot, app.getVersion());
if (addon) protocol.registerSchemesAsPrivileged([{ scheme: ADDON_SCHEME, privileges: { standard: true, secure: true } }]);

/** 붙여넣기 이미지 바이트 상한(메모리·디스크 보호). */
const MAX_CLIP_BYTES = 64 * 1024 * 1024;

/** 이미지 첨부 버튼 필터. */
const IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'];

function send(channel: string, ...args: unknown[]): void {
  if (win && !win.isDestroyed()) win.webContents.send(channel, ...args);
}

/**
 * out/hook/<name>을 외부 node로 실행하는 명령 앞부분. 스크립트가 없으면 null.
 * node는 PATH의 node(호출부에서 1번만 찾아 넘김), 없으면 Electron을 node 모드로. what은 로그용 기능 이름.
 */
function nodeScriptCommand(name: string, what: string, node: string | null): string | null {
  // 설치본: 외부 node는 asar 안 파일을 읽지 못하므로 asarUnpack된 사본(app.asar.unpacked)을 쓴다
  const script = asarUnpackedPath(join(__dirname, '..', 'hook', name)).replace(/\\/g, '/');
  if (!existsSync(script)) {
    log('warn', `${name} missing; ${what} disabled`);
    return null;
  }
  if (node) return `"${node.replace(/\\/g, '/')}" "${script}"`;
  // node가 없으면 Electron을 node 모드로(bash 문법). Claude Code가 hook을 어떤 셸로 실행하는지 확인하지 못해 미검증(README 알려진 제약)
  log('warn', `node not found on PATH; ${what} falls back to ELECTRON_RUN_AS_NODE (unverified)`);
  return `ELECTRON_RUN_AS_NODE=1 "${process.execPath.replace(/\\/g, '/')}" "${script}"`;
}

/**
 * 리드에 붙일 hook(승인 대기 감지)·statusLine(사용량) 명령. PATH의 node는 한 번만 찾는다(where.exe 1회).
 *
 * Args:
 *   withStatusLine: statusLine도 만들지(재연결은 리드를 다시 실행하지 않으므로 불필요. 다시 시작 칩은 누를 때 따로 구한다).
 */
async function leadScriptCommands(withStatusLine: boolean): Promise<{ hook: string | null; statusLine: string | null }> {
  const useHooks = settings.get().useHooks;
  if (!useHooks && !withStatusLine) return { hook: null, statusLine: null };
  const node = await resolveNode();
  const hook = useHooks ? nodeScriptCommand('hookRecorder.js', 'approval hook', node) : null;
  const base = withStatusLine ? nodeScriptCommand('statusLine.js', 'usage statusline', node) : null;
  return { hook, statusLine: base ? `${base} "${usageFile.replace(/\\/g, '/')}"` : null };
}

/** 잠자기 막기. 시스템 잠자기만 막고 화면은 꺼질 수 있다(prevent-app-suspension). */
const keepAwake = new KeepAwake({ start: () => powerSaveBlocker.start('prevent-app-suspension'), stop: (id) => powerSaveBlocker.stop(id) });

/** 설정과 열린 탭의 작업 여부로 잠자기 막기를 다시 정한다(탭 상태 변경·탭 닫기·설정 저장·시작 때). */
function refreshKeepAwake(): void {
  // 종료 중에는 release 뒤 늦게 온 탭 상태가 다시 막기를 잡지 않게
  if (quitting) return;
  const working = [...tabs.values()].some((t) => t.state().panes.some((p) => p.working));
  keepAwake.update(settings.get().keepAwake, working);
}

/** 탭별 활동 피드(추가 기능이 있을 때만). 닫힌 탭의 피드는 스스로 멈춘다(alive). */
const feeds = new WeakMap<TabSession, ActivityFeed>();

/** 받는 렌더러가 없어졌을 때 모든 탭의 대화 기록 읽기를 멈춘다(구독은 렌더러만 끄므로). */
function stopActivity(): void {
  for (const t of tabs.values()) feeds.get(t)?.subscribe(false);
}

function wireTab(t: TabSession): void {
  t.on('state', (s: TabState) => {
    refreshKeepAwake();
    // 이미 닫은 탭(분리·종료)의 늦은 상태는 보내지 않는다(렌더러에 탭이 되살아나지 않게). 붙는 중인 복원 탭도 아직 보내지 않는다
    if (tabs.get(t.tabId) === t && !restoringTabs.has(t.tabId)) send('tab:state', s);
    // Claude만 탭의 대화 ID를 기억해 두면 히스토리에서 다시 열 때도 에이전트 없이 열린다
    if (t.plain && s.leadSessionId) uiStore.markPlainSession(s.leadSessionId);
  });
  // 붙는 중인 복원 탭의 화면 데이터는 보내지 않는다: 렌더러에 아직 카드가 없고(실패하면 대기 버퍼만 남음), 카드가 생기면 capture-pane으로 다시 그린다
  const shown = (): boolean => !restoringTabs.has(t.tabId);
  // Buffer는 공유 풀의 일부일 수 있어 IPC 직렬화 전에 필요한 바이트만 복사한다
  t.on('output', (pane: string, data: Buffer) => { if (shown()) send('pane:output', t.tabId, pane, new Uint8Array(data)); });
  t.on('resync', (pane: string, data: string) => { if (shown()) send('pane:resync', t.tabId, pane, data); });
  t.on('size', (pane: string, cols: number, rows: number) => { if (shown()) send('pane:size', t.tabId, pane, cols, rows); });
  // 사무실 보기 활동 피드: 추가 기능이 있을 때만(없으면 hook 기록을 모으지도, 대화 기록을 읽지도 않음)
  // 받아들인 한계(리드 결정): 추가 기능과 함께 실행한 리드는 추가 기능을 지워도 다시 시작할 때까지 추가 hook을 유지한다.
  // main은 렌더러 등록 전에 추가 기능을 불러오므로, 스크립트가 등록에 실패해도 hook 기록은 메모리에 모인다(대화 기록은 구독이 없어 읽지 않음)
  if (addon) {
    const feed = new ActivityFeed({
      session: t.session, folder: t.folder, livePanes: () => t.paneIds(),
      send: (events, replay) => send('tab:activity', t.tabId, events, replay),
      alive: () => tabs.get(t.tabId) === t,
    });
    feeds.set(t, feed);
    t.on('hooks', (items: Parameters<ActivityFeed['onHooks']>[0]) => feed.onHooks(items));
  }
}

/** 탭 세션을 등록·시작한다. 실패하면 정리 후 오류 결과. */
async function startTab(t: TabSession, what: string): Promise<OpenResult> {
  tabs.set(t.tabId, t);
  wireTab(t);
  try {
    await t.start();
    if (t.shellWarning) {
      lastShellWarning = { path: settings.get().pwshPath, message: t.shellWarning };
      return { ok: true, tab: t.state(), warning: resolveMsg(t.shellWarning) };
    }
    if (t.isNewSession && settings.get().pwshPath) lastShellWarning = null; // 같은 설정으로 적용에 성공하면 경고 해제
    return { ok: true, tab: t.state() };
  } catch (e) {
    log('error', `${what} failed: ${errMsg(e)}`);
    if (t.shellWarning) lastShellWarning = { path: settings.get().pwshPath, message: t.shellWarning };
    t.detach();
    tabs.delete(t.tabId);
    return { ok: false, error: tr('open.failed', { err: errMsg(e) }) };
  }
}

/**
 * 새 세션(새 탭). resumeSessionId가 있으면 리드 명령 뒤에 -r <id>를 붙여 그 대화를 이어간다.
 * plain이면 설정의 리드 명령 대신 `claude`만 실행한다(에이전트 없음).
 */
async function newSession(folder: string, resumeSessionId?: string, plain = false): Promise<OpenResult> {
  if (updates.sessionsLocked) return { ok: false, error: updateBusyError() };
  const s = settings.get();
  // 끊긴 네트워크 폴더가 main을 멈추지 않게 비동기 + 시간 제한
  const dir = folder ? await probeDir(folder) : 'missing';
  const dirWhy = unreachableMsg(dir);
  if (dirWhy) return { ok: false, error: tr('sess.folderUnreachable', { why: dirWhy, folder }) };
  if (dir !== 'ok') return { ok: false, error: tr('sess.folderMissing', { folder }) };
  // CTD_LEAD_COMMAND: 검증 자동화용 덮어쓰기(Claude 호출 없이 GUI 확인)
  const leadCommand = AUTO.leadCommand ?? (plain ? PLAIN_LEAD_COMMAND : s.leadCommand);
  // 이전 버전에서 저장한 여러 명령짜리 리드 명령도 막는다(-r·--settings가 마지막 명령에 붙음)
  const leadErr = AUTO.leadCommand ? null : leadCommandError(leadCommand);
  if (leadErr) return { ok: false, error: tr('open.fixLead', { err: leadErr }) };
  const psmux = await resolvePsmux(s.psmuxPath);
  if (!psmux) return { ok: false, error: tr('open.psmuxInstall') };
  // 설정 저장 뒤 파일이 지워졌을 수 있어 세션을 만들 때 다시 확인한다
  if (s.pwshPath) {
    const r = await probeExecutable(s.pwshPath);
    const why = unreachableReason(r);
    if (why) return { ok: false, error: tr('open.pwshUnreachable', { why, path: s.pwshPath }) };
    if (r !== 'ok') return { ok: false, error: tr('open.pwshMissing', { path: s.pwshPath }) };
  }
  // CTD_LEAD_COMMAND(검증용 가짜 리드)에는 --settings를 붙이지 않는다
  const { hook, statusLine } = AUTO.leadCommand ? { hook: null, statusLine: null } : await leadScriptCommands(true);
  let t: TabSession;
  try {
    t = new TabSession({ psmux, folder, leadCommand, dataDir, hookCommand: hook, activityHooks: !!addon, statusLineCommand: statusLine, resumeSessionId, shell: s.pwshPath || null });
  } catch (e) {
    return { ok: false, error: errMsg(e) };
  }
  if (resumeSessionId) log('info', `[${t.session}] resume conversation ${resumeSessionId.slice(0, 8)} in ${folder}`);
  if (plain) {
    log('info', `[${t.session}] plain claude (no agents) in ${folder}`);
    if (resumeSessionId) uiStore.markPlainSession(resumeSessionId);
  }
  const r = await startTab(t, 'new session');
  if (r.ok) settings.update({ recentFolders: pushRecent(s.recentFolders, folder) });
  return r;
}

/** 이미 있는 탭으로 전환하는 결과. 그 탭이 아직 붙는 중이면 붙기 결과를 기다린다(렌더러가 모르는 탭 ID를 받지 않게. 실패면 실패 결과). */
function existingTabResult(tabId: string): Promise<OpenResult> {
  return attaching.get(tabId) ?? Promise.resolve({ ok: true, tabId });
}

/**
 * 살아 있는 앱 세션에 다시 연결(복원·◐ 재연결). 폴더·리드 명령은 메타 값을 쓴다(리드 이름 @ceo 기준).
 * 같은 세션을 붙는 중이면(복원 중 히스토리 클릭 등) 그 작업을 공유한다(TabSession·-CC 연결이 둘 생기지 않게).
 */
function attachSession(name: string, restore?: RestorePaths): Promise<OpenResult> {
  let p = attaching.get(name);
  if (!p) {
    p = attachSessionOnce(name, restore).then((r) => {
      announceRestored(name, r);
      return r;
    }, (e: unknown) => {
      restoringTabs.delete(name);
      throw e;
    }).finally(() => attaching.delete(name));
    attaching.set(name, p);
  }
  return p;
}

/** 시작 복원이 세션마다 다시 찾지 않게 한 번 찾아 넘기는 값(psmux·hook 명령). 넘기면 방금 list-sessions로 본 세션으로 보고 has-session도 건너뛴다. */
interface RestorePaths { psmux: string; hook: string | null }

/**
 * 시작 복원 대상이던 세션의 붙기가 끝났을 때(복원·히스토리 클릭 어느 쪽이든) 막아 둔 탭 상태를 렌더러에 보낸다.
 * 실패면 보내지 않아 지금처럼 탭이 생기지 않는다.
 */
function announceRestored(name: string, r: OpenResult): void {
  if (!restoringTabs.delete(name)) return;
  const t = tabs.get(name);
  if (!r.ok || !t) return;
  send('tab:state', t.state());
  log('info', `[${name}] startup: session interactive (tab sent to renderer) +${sinceReady()} ms since app ready`);
}

async function attachSessionOnce(name: string, restore?: RestorePaths): Promise<OpenResult> {
  const existing = tabs.get(name);
  if (existing) return { ok: true, tabId: existing.tabId };
  if (updates.sessionsLocked) return { ok: false, error: updateBusyError() };
  if (stopping.has(name)) return { ok: false, error: tr('open.stopping') };
  const meta = readSessionMeta(dataDir, name);
  const psmux = restore?.psmux ?? await resolvePsmux(settings.get().psmuxPath);
  if (!meta || !psmux) return { ok: false, error: tr('open.reattachFailed', { name, why: msg(!meta ? 'open.noMeta' : 'open.noPsmux') }) };
  // 메타의 용도도 넘긴다: 로그인 세션에 다시 붙으면 로그인 탭으로 표시·감시
  const purpose = meta.purpose ?? 'conversation';
  const hook = purpose === 'login' ? null : restore ? restore.hook : (await leadScriptCommands(false)).hook;
  // shell: 붙는 세션에는 적용하지 않고 리드 종료 판정(다시 시작 칩)에만 쓴다
  const t = new TabSession({ psmux, folder: meta.folder, leadCommand: meta.leadCommand, dataDir, hookCommand: hook, activityHooks: !!addon, attachName: name, purpose, listed: !!restore, shell: settings.get().pwshPath || null });
  log('info', `[${name}] attaching (lead ${meta.leadPaneId ?? '?'}, resume ${meta.resumeSessionId?.slice(0, 8) ?? '-'})`);
  const r = await startTab(t, `attach ${name}`);
  if (r.ok && purpose === 'login') watchLogin(t);
  void refreshDetached();
  return r;
}

/**
 * 앱 시작 시 복원: list-sessions 중 ctd- 접두사 + 메타가 있는 세션만 연결한다.
 * 목록 조회에 성공했을 때만, 세션이 없어진 메타의 앱 파일을 정리한다.
 */
async function restoreSessions(): Promise<void> {
  const psmux = await resolvePsmux(settings.get().psmuxPath);
  if (!psmux) return;
  const r = await psmuxCli(psmux, ['list-sessions', '-F', '#{session_name}']);
  const metas = listMetaSessions(dataDir);
  const live = parseListSessions(r.code, r.out, r.err);
  if (live === null) {
    log('warn', `restore: list-sessions failed (code ${r.code}: ${r.err.slice(0, 120)}); nothing restored, no cleanup`);
    return;
  }
  if (r.code !== 0) log('info', 'restore: no psmux server running (0 sessions)');
  for (const n of staleSessions(live, metas)) {
    removeSessionFiles(dataDir, n);
    uiStore.removeTab(n);
  }
  // 로그인 전용 탭의 세션은 복원하지 않고 정리한다(로그인 확인 흐름이 앱 실행 사이에 이어지지 않음)
  const loginLeft = selectRestorable(live, metas).filter((n) => readSessionMeta(dataDir, n)?.purpose === 'login');
  for (const n of loginLeft) {
    await psmuxCli(psmux, ['kill-session', '-t', n]);
    removeSessionFiles(dataDir, n);
    uiStore.removeTab(n);
    log('info', `restore: login session ${n} closed`);
  }
  const names = selectRestorable(live, metas)
    .filter((n) => !loginLeft.includes(n))
    .map((n) => ({ n, at: readSessionMeta(dataDir, n)?.createdAt ?? 0 }))
    .sort((a, b) => a.at - b.at)
    .map((x) => x.n);
  const skipped = live.filter((n) => isAppSessionName(n) && !names.includes(n));
  log('info', `restore: ${names.length} session(s) [${names.join(', ')}]${skipped.length ? `, skipped (no app data): ${skipped.join(', ')}` : ''}`);
  // 경로는 한 번만 찾는다(세션마다 where.exe 2회 → 0회). 복원할 세션이 없으면 찾지 않는다.
  // restoringTabs에 넣기 전에 찾아서, 찾다가 예외가 나도 이름이 막힌 채 남지 않게 한다
  const paths: RestorePaths | undefined = names.length ? { psmux, hook: (await leadScriptCommands(false)).hook } : undefined;
  // 세션마다 붙는 대로 렌더러에 알린다(announceRestored, 가장 느린 세션을 기다리지 않음). 탭 순서는 렌더러가 createdAt으로 맞춘다.
  // 경로를 찾는 사이 사용자가 이미 연(또는 여는 중인) 세션은 넣지 않는다(보이는 탭의 상태·출력을 막지 않게)
  for (const n of names) if (!tabs.has(n) && !attaching.has(n)) restoringTabs.add(n);
  // 프로세스 생성이 main 스레드를 막고 psmux 서버도 CLI를 하나씩 처리하므로 한꺼번에 붙지 않고 RESTORE_CONCURRENCY개씩, 오래된 탭부터 붙는다
  const results: OpenResult[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < names.length) {
      const i = next++;
      const n = names[i];
      // 사용자가 먼저 연(또는 여는 중인) 세션(히스토리 클릭 등)은 그 붙기가 맡는다
      if (!restoringTabs.has(n)) {
        results[i] = tabs.has(n) ? { ok: true, tabId: n } : { ok: false, error: 'attach requested elsewhere did not succeed' };
        continue;
      }
      // 하나가 예외로 끝나도 나머지 복원·복원 완료 알림(app:restored)을 끊지 않는다. 실패 기록은 아래 warn 줄
      results[i] = await attachSession(n, paths).catch((e: unknown): OpenResult => ({ ok: false, error: errMsg(e) }));
    }
  };
  await Promise.all(Array.from({ length: RESTORE_CONCURRENCY }, worker));
  results.forEach((x, i) => { if (!x.ok) log('warn', `restore ${names[i]} failed: ${x.error}`); });
  log('info', `startup: all sessions interactive (${results.filter((x) => x.ok).length}/${names.length} tab(s) sent to renderer) +${sinceReady()} ms since app ready`);
  await refreshDetached();
  log('info', `startup: restore finished +${sinceReady()} ms since app ready (${results.filter((x) => x.ok).length}/${names.length} attached)`);
}

/** 대화 기록(.jsonl)이 있는지: 인덱스에 있거나, 인덱스 갱신이 늦을 수 있어 파일이 바로 있는지도 본다. */
function hasConversationFile(sessionId: string, folder: string): boolean {
  if (indexer.find(sessionId)) return true;
  const t0 = Date.now();
  try {
    return existsSync(resolveProjects(projectDirName(folder), `${sessionId}.jsonl`));
  } catch {
    return false;
  } finally {
    // 1 s 넘는 동기 I/O는 경고 한 줄(lag probe 줄만 남는 멈춤이 어느 자리인지 가리려고). 이하 같은 꼴의 줄도 같다
    const note = slowIoNote('conversation file check', Date.now() - t0, 0);
    if (note) log('warn', note);
  }
}

/** 그 작업 폴더의 projects 폴더에서 가장 최근 .jsonl 수정 시각. 폴더가 없거나 읽지 못하면 null. */
function newestJsonl(folder: string): number | null {
  const t0 = Date.now();
  try {
    const dir = resolveProjects(projectDirName(folder));
    let newest: number | null = null;
    for (const f of readdirSync(dir)) {
      if (!f.toLowerCase().endsWith('.jsonl')) continue;
      try {
        const m = statSync(join(dir, f)).mtimeMs;
        if (newest === null || m > newest) newest = m;
      } catch { /* 읽는 사이 지워진 파일 */ }
    }
    return newest;
  } catch {
    return null;
  } finally {
    const note = slowIoNote('projects .jsonl scan', Date.now() - t0, 0);
    if (note) log('warn', note);
  }
}

/** newestJsonl 결과 캐시(폴더 이름 → 시각). 한 번의 목록 갱신 안에서 같은 폴더를 여러 메타가 쓸 때 다시 읽지 않는다. */
type JsonlCache = Map<string, number | null>;

/**
 * 세션에 대화 기록이 있는지(탭 ×·탭 없는 세션 목록·끊기가 같은 규칙을 쓴다). ids에는 아는 대화 ID를 모두 넣는다.
 * cache를 주면 폴더별 최근 .jsonl 시각을 그 안에서 한 번만 읽는다.
 */
function conversationProbe(folder: string, createdAt: number, ids: (string | null | undefined)[], cache?: JsonlCache): boolean {
  const newest = (f: string): number | null => {
    if (!cache) return newestJsonl(f);
    const k = projectDirName(f);
    if (!cache.has(k)) cache.set(k, newestJsonl(f));
    return cache.get(k) ?? null;
  };
  return sessionHasConversation({ ids, folder, createdAt, hasFile: hasConversationFile, newestJsonl: newest });
}

/** 그 psmux 세션에서 실행 중인 대화 ID(실행 목록 기준, 없으면 undefined). */
const runningIdOf = (session: string): string | undefined => running.find((r) => r.psmuxSession === session)?.sessionId;

/** 메타로 본 세션의 대화 기록 여부(탭 없는 세션 목록·끊기). 리드 대화 ID는 지난 것(/clear 전)까지 모두 본다. */
function metaHasConversation(meta: SessionMeta, name: string, cache?: JsonlCache): boolean {
  return conversationProbe(meta.folder, meta.createdAt, [meta.resumeSessionId, ...(meta.leadSessionIds ?? []), meta.leadSessionId, runningIdOf(name)], cache);
}

/**
 * 대화 기록이 없는 탭(탭 ×: 분리 대신 종료): 이어간 대화가 아니고, 칸이 리드 하나뿐이고(나눈 칸에는 셸 작업이 있을 수 있음),
 * 아는 대화 ID(탭·메타의 지난 ID 포함, 실행 목록)의 기록이 없음. ID를 하나도 모를 때만 세션 생성 뒤 수정된 .jsonl로 판정.
 */
function isFreshTab(t: TabSession): boolean {
  const st = t.state();
  if (st.resumeSessionId || st.panes.length > 1) return false;
  // 다시 연결한 직후에는 탭이 리드 대화 ID를 아직 못 찾았을 수 있어 메타·실행 목록의 값도 본다(대화가 있는 세션을 끝내지 않게)
  const meta = readSessionMeta(dataDir, st.session);
  const ids = [st.leadSessionId, ...t.knownLeadIds(), ...(meta?.leadSessionIds ?? []), meta?.leadSessionId, meta?.resumeSessionId, runningIdOf(st.session)];
  return !conversationProbe(st.folder, st.createdAt, ids);
}

/** 탭 없는 앱 세션 목록을 다시 세어 바뀌었으면 렌더러에 보낸다. 사라진 세션의 메타 정리는 복원 때만 한다. */
async function refreshDetached(): Promise<void> {
  try {
    await refreshDetachedInner();
  } catch (e) {
    // 호출부가 모두 void라 여기서 삼키고 기록한다(다음 폴링에서 다시 센다)
    log('warn', `detached sessions refresh failed: ${errMsg(e)}`);
  }
}

/** refreshDetached 본체. 겹쳐 불리면 마지막 호출만 결과를 보낸다(세대 번호). */
async function refreshDetachedInner(): Promise<void> {
  // 업데이트 중에는 psmux를 실행하지 않는다(교체 중인 psmux.exe를 잠그지 않게). 지난 목록을 그대로 둔다
  if (updates.sessionsLocked) return;
  const gen = ++detachedGen;
  const t0 = Date.now();
  const metas = listMetaSessions(dataDir);
  const metaNote = slowIoNote('detached list: meta folder', Date.now() - t0, 0);
  if (metaNote) log('warn', metaNote);
  let out: DetachedSessionDto[] = [];
  // 후보가 없으면 psmux를 부르지 않는다
  if (metas.some((n) => !tabs.has(n))) {
    const psmux = await resolvePsmux(settings.get().psmuxPath);
    if (gen !== detachedGen) return;
    // psmux를 찾지 못하면 다시 연결·끊기도 할 수 없으므로 빈 목록을 보낸다(옛 행을 남기지 않게)
    if (psmux) {
      const r = await psmuxCli(psmux, ['list-sessions', '-F', '#{session_name}']);
      if (gen !== detachedGen) return;
      const live = parseListSessions(r.code, r.out, r.err);
      // 조회 실패: 지난 목록을 그대로 둔다
      if (live === null) return;
      const cache: JsonlCache = new Map();
      const t1 = Date.now();
      const sel = selectDetached({
        // 복원 목록에 오른 뒤 TabSession을 만들기 전인 세션도 탭으로 본다(잠깐 "탭 없는 세션"으로 보이지 않게)
        metas, live, isTab: (n) => tabs.has(n) || stopping.has(n) || restoringTabs.has(n), metaOf: (n) => readSessionMeta(dataDir, n), hasConversation: (m, n) => metaHasConversation(m, n, cache),
      });
      // 메타 읽기 + 대화 기록 확인(그 안의 .jsonl 확인이 느리면 그 줄도 따로 남는다)
      const selNote = slowIoNote('detached list: metas and conversation probe', Date.now() - t1, 0);
      if (selNote) log('warn', selNote);
      out = sel.detached;
    }
  }
  detached = out;
  const j = JSON.stringify(out);
  if (j !== detachedJson) {
    detachedJson = j;
    send('session:detached', out);
  }
}

/** 탭 없는 앱 세션 끊기: 대화 기록이 없으니 리드에 종료 요청 문장을 보내지 않고(보내면 그 문장으로 대화가 생긴다) 바로 kill-session. */
async function stopOrphan(name: string): Promise<HistoryStopDto> {
  if (updates.sessionsLocked) return { ok: false, error: updateBusyError() };
  const fail = (code: StopFailCode): HistoryStopDto => {
    log('warn', `detached stop ${name} refused: ${code}`);
    return { ok: false, error: stopFailMessage(code) };
  };
  if (!isAppSessionName(name) || !isSafeSessionName(name)) return fail('bad-name');
  if (tabs.has(name)) return fail('tab-open');
  const cur = stopping.get(name);
  if (cur) return cur.done;
  const job: StopJob = { conn: null, done: Promise.resolve({ ok: false }) };
  stopping.set(name, job);
  job.done = (async (): Promise<HistoryStopDto> => {
    const meta = readSessionMeta(dataDir, name);
    if (!meta) return fail('no-meta');
    // 목록을 본 뒤 대화가 생겼을 수 있다: 대화가 있으면 여기서 kill하지 않고 히스토리 행의 끊기(종료 요청 후 종료)로 보낸다
    if (metaHasConversation(meta, name)) return fail('has-conversation');
    const psmux = await resolvePsmux(settings.get().psmuxPath);
    if (!psmux) return fail('no-psmux');
    // 정확히 같은 이름이 지금 목록에 있을 때만(-t 접두어 일치로 다른 세션을 끝내지 않게)
    const before = await psmuxCli(psmux, ['list-sessions', '-F', '#{session_name}']);
    const found = parseListSessions(before.code, before.out, before.err);
    if (found === null || !found.includes(name)) return fail('not-found');
    // 목록을 읽는 사이(await) 탭으로 붙었으면 끝내지 않는다(attachSession은 stopping을 보고 거부하지만 한 번 더)
    if (tabs.has(name)) return fail('tab-open');
    const r = await psmuxCli(psmux, ['kill-session', '-t', name]);
    log('info', `[${name}] detached session killed (no conversation) code=${r.code}`);
    // 목록 조회 실패를 "사라짐"으로 보면 살아 있는 세션의 메타를 지울 수 있다 → 조회 실패면 still-alive로 두고 파일을 남긴다
    if ((await sessionGone(psmux, name)) !== true) return fail('still-alive');
    removeSessionFiles(dataDir, name);
    uiStore.removeTab(name);
    return { ok: true };
  })().catch((e: unknown): HistoryStopDto => {
    log('error', `detached stop ${name} failed: ${errMsg(e)}`);
    return { ok: false, error: stopFailMessage('error') };
  }).finally(() => {
    stopping.delete(name);
    void refreshDetached();
    void refreshRunning();
  });
  return job.done;
}

/**
 * 업데이트(psmux·PowerShell 7) 전 정리: "열린 psmux 세션…" 목록에 보이는 세션 전부(앱 탭·탭 없는 앱 세션·앱 밖 세션)를 닫고
 * psmux 서버를 멈춘다. 종료 요청 문장은 보내지 않는다(대화 기록 .jsonl은 그대로 남는다). 다 닫혔는지 목록으로 다시 확인한다.
 *
 * Returns:
 *   남은 세션이 없으면 true. 목록 조회 실패·남은 세션이 있으면 false(업데이트를 시작하지 않음).
 */
async function closeAllSessionsForUpdate(): Promise<boolean> {
  // 탭(로그인 탭 포함): 재연결 루프가 서버를 다시 띄우지 않게 먼저 연결을 끊고 세션을 끝낸다
  for (const t of orderedTabs()) {
    try {
      await t.kill();
    } catch (e) {
      log('warn', `[${t.session}] kill for update failed: ${errMsg(e)}`);
    }
    uiStore.removeTab(t.session);
    if (tabs.get(t.tabId) === t) tabs.delete(t.tabId);
    dropNotice(t.tabId);
    send('tab:closed', t.tabId);
    log('info', `[${t.session}] tab closed for update`);
  }
  // 탭이 모두 닫혔으면 에이전트 모드의 유예를 기다리지 않고 바로 푼다(항상 모드는 그대로 유지)
  if (!tabs.size && settings.get().keepAwake === 'agent') keepAwake.release();
  else refreshKeepAwake();
  // 히스토리 "세션 끊기…" 중이던 탭 없는 연결(-CC 프로세스)도 끊는다
  for (const j of stopping.values()) j.conn?.detach();
  const psmux = await resolvePsmux(settings.get().psmuxPath);
  if (!psmux) {
    log('info', 'update: psmux not found; no sessions to close');
    return true;
  }
  const r = await psmuxCli(psmux, ['list-sessions', '-F', '#{session_name}']);
  const live = parseListSessions(r.code, r.out, r.err);
  if (live === null) {
    log('warn', `update: session list failed (code ${r.code}); not closing`);
    return false;
  }
  for (const n of live) {
    const k = await psmuxCli(psmux, ['kill-session', '-t', n]);
    log('info', `update: kill-session ${n} code=${k.code}${isAppSessionName(n) ? '' : ' (external)'}`);
  }
  // 세션이 0개여도 서버가 남아 있을 수 있다(기본 소켓만: 목록에 보이지 않는 다른 -L 이름공간 서버는 건드리지 않는다)
  const ks = await psmuxCli(psmux, ['kill-server']);
  log('info', `update: kill-server code=${ks.code}`);
  const after = await psmuxCli(psmux, ['list-sessions', '-F', '#{session_name}']);
  const left = parseListSessions(after.code, after.out, after.err);
  if (left === null || left.length) {
    log('warn', `update: sessions still open after close (${left === null ? `list failed code ${after.code}` : left.join(', ')})`);
    return false;
  }
  for (const n of live) {
    if (!isAppSessionName(n)) continue;
    removeSessionFiles(dataDir, n);
    uiStore.removeTab(n);
  }
  // 서버 프로세스가 끝나며 exe 잠금이 풀릴 시간
  await new Promise((res) => setTimeout(res, 1000));
  void refreshRunning();
  detached = [];
  detachedJson = '[]';
  send('session:detached', detached);
  return true;
}

/** 탭 순서: 세션 생성 시각 순(복원 후에도 같은 순서). */
function orderedTabs(): TabSession[] {
  return [...tabs.values()].sort((a, b) => a.state().createdAt - b.state().createdAt);
}

/** 마지막 새 세션에서 설정한 셸을 적용하지 못한 기록(경로가 바뀌면 무효). 안내는 보여 줄 때 현재 언어로 번역한다. */
let lastShellWarning: { path: string; message: Msg } | null = null;
/** 자동 탐색한 psmux 위치(where.exe 호출이라 처음 한 번만). */
let psmuxDetected: string | null | undefined;
/** 설정 저장 직렬화: 검증이 비동기라 연속 저장의 적용 순서가 뒤바뀌지 않게(마지막 저장이 최종값). */
let saveChain: Promise<unknown> = Promise.resolve();

async function settingsView(): Promise<SettingsView> {
  const s = settings.get();
  psmuxDetected ??= await resolvePsmux('');
  return {
    values: { psmuxPath: s.psmuxPath, pwshPath: s.pwshPath, leadCommand: s.leadCommand, historyDir: s.historyDir, fontFamily: s.fontFamily, fontSize: s.fontSize, theme: s.theme, showSdkSessions: s.showSdkSessions, checkUpdatesOnStartup: s.checkUpdatesOnStartup, showInputBar: s.showInputBar, notifications: s.notifications, keepAwake: s.keepAwake, quietStart: s.quietStart, quietEnd: s.quietEnd },
    defaults: {
      psmuxDetected, historyDir: join(claudeHomeDir(), 'projects'),
      leadCommand: DEFAULT_SETTINGS.leadCommand, fontFamily: DEFAULT_SETTINGS.fontFamily, fontSize: DEFAULT_SETTINGS.fontSize,
    },
    shellWarning: lastShellWarning && s.pwshPath && lastShellWarning.path === s.pwshPath ? resolveMsg(lastShellWarning.message) : null,
  };
}

/** 설정 저장: 검증 → 저장 → 즉시 적용(글꼴·테마·입력 막대·히스토리 경로·sdk 표시). psmux·pwsh·리드 명령은 다음 세션부터. */
function saveSettings(raw: unknown): Promise<SaveSettingsResult> {
  const p = saveChain.then(() => saveSettingsNow(raw));
  saveChain = p.catch(() => undefined);
  return p;
}

async function saveSettingsNow(raw: unknown): Promise<SaveSettingsResult> {
  const { values, errors } = await validateSettings(raw);
  if (!values) {
    log('warn', `settings rejected: ${Object.keys(errors).join(', ')}`);
    return { ok: false, errors };
  }
  const prev = settings.get();
  const next: Settings = settings.update(values satisfies EditableSettings);
  const changed = (Object.keys(values) as (keyof EditableSettings)[]).filter((k) => prev[k] !== next[k]);
  log('info', `settings saved (changed: ${changed.join(', ') || 'none'})`);
  if (prev.theme !== next.theme) {
    nativeTheme.themeSource = next.theme;
    applyWindowTheme();
  }
  if (prev.theme !== next.theme || prev.fontSize !== next.fontSize || prev.fontFamily !== next.fontFamily || prev.showInputBar !== next.showInputBar) {
    send('settings:appearance', { fontSize: next.fontSize, fontFamily: next.fontFamily, theme: next.theme, showInputBar: next.showInputBar } satisfies AppearanceDto);
  }
  if (prev.keepAwake !== next.keepAwake) refreshKeepAwake();
  if (prev.historyDir !== next.historyDir) {
    history = { status: 'loading', items: [] };
    send('history:update', history);
    void indexer.restart(() => setProjectsDir(next.historyDir)).catch((e) => log('error', `history restart failed: ${errMsg(e)}`));
  } else if (prev.showSdkSessions !== next.showSdkSessions && indexer.ready) {
    publishHistory();
  }
  return { ok: true, errors: {}, view: await settingsView() };
}

/** Windows 표시 언어(선호 언어 목록의 첫 값, 없으면 앱 로케일) 기준 기본 UI 언어. app ready 뒤에만 부른다. */
function systemLang(): Lang {
  return langFromLocales([...app.getPreferredSystemLanguages(), app.getLocale()]);
}

/** 설정의 언어, 고르지 않았으면 시스템 언어. */
function effectiveLang(): Lang {
  return settings.get().language || systemLang();
}

/**
 * UI 언어 변경: 검증 → 저장(사용자가 고른 값만 settings.json에 남음) → main 문구 언어 전환 →
 * 열린 탭 상태·사용량을 다시 보내 이미 표시 중인 main 안내(탭 오류·사용량 오류)도 새 언어로 바꾼다.
 */
function setLanguage(raw: unknown): SetLanguageResultDto {
  if (!isLang(raw)) {
    log('warn', 'language rejected: unknown value');
    return { ok: false, language: getLang(), error: tr('set.language') };
  }
  settings.update({ language: raw });
  setLang(raw);
  log('info', `language set: ${raw}`);
  for (const t of shownTabs()) send('tab:state', t.state());
  send('usage:update', usage.get());
  return { ok: true, language: raw };
}

/**
 * 계정 표시값과 로그인 상태. 이메일·조직은 ~/.claude.json, 로그인 여부는 claude auth status(JSON의 loggedIn만)를 쓰고
 * CLI가 없거나 실패하면 이메일 유무로 판정한다. 값 자체는 로그에 남기지 않는다(있음/없음·종료 코드만).
 * CLI 확인은 30초 캐시: 시작·⋯ 메뉴는 캐시를 바로 쓰고(오래됐으면 뒤에서 갱신 후 account:update), 로그아웃·로그인 확인은 fresh로 기다린다.
 *
 * Args:
 *   opts: fresh면 CLI 확인을 다시 실행하고 기다린다.
 */
async function loadAccount(opts: { fresh?: boolean } = {}): Promise<AccountDto> {
  if (opts.fresh) await auth.refresh(true);
  else if (auth.stale(AUTH_TTL_MS)) {
    // 시작·메뉴 열기를 막지 않게 CLI 확인은 뒤에서 하고, 끝나면 바뀐 값을 account:update로 보낸다
    void auth.refresh().then(async () => send('account:update', await accountDto()));
  }
  return accountDto();
}

/** CLI 확인 캐시 유효 시간(ms). */
const AUTH_TTL_MS = 30000;

/** where claude + claude auth status 1회(약 0.3~0.5초). 출력 본문은 남기지 않는다. */
async function runAuthCheck(): Promise<AuthCheckResult> {
  const cli = await resolveClaude();
  if (!cli) return { cli: null, status: null, statusReason: 'no cli' };
  const r = await runClaude(cli, ['auth', 'status', '--json'], STATUS_TIMEOUT_MS);
  const status = parseAuthStatus(r.stdout);
  if (status === null) log('warn', `claude auth status unreadable (exit ${r.code ?? r.reason ?? '?'}); falling back to account file`);
  return { cli, status, statusReason: status === null ? (r.reason ?? `exit ${r.code ?? '?'}`) : null };
}

/** CLI 확인 캐시(진행 중 공유·force 대기 1개 공유·예외 시 "모름", authCache.ts). */
const auth = new AuthCache(runAuthCheck, (e) => log('warn', `claude auth check failed: ${e instanceof Error ? e.name : 'error'}`));

/** 기동 시 자동 갱신용 로그인 판정: CLI 확인(진행 중이면 그 결과)을 기다린 뒤 계정 영역과 같은 기준으로 본다. */
async function startupLoggedIn(): Promise<boolean> {
  if (auth.stale(AUTH_TTL_MS)) await auth.refresh();
  return (await accountDto()).loggedIn;
}

/** 이 실행에서 마지막으로 본 계정 이메일(메모리에만: 파일·로그에 남기지 않는다). 아직 못 봤으면 undefined. */
let seenAccount: string | null | undefined;

/** 계정 표시값: ~/.claude.json(빠름) + CLI 캐시. 캐시가 아직 없으면 이메일 유무로 판정하고 CLI는 없는 것으로 본다. */
async function accountDto(): Promise<AccountDto> {
  const a = await readAccount();
  // 앱 밖에서 계정이 바뀌면(/login·claude auth login) 이전 계정 사용량이 새 계정 값처럼 남지 않게 비운다
  if (accountSwitched(seenAccount, a.email)) void usage.reset('account changed');
  seenAccount = a.email;
  const cache = auth.get();
  const loggedIn = loggedInFrom(cache?.status ?? null, a.email);
  log('info', `account read (email: ${a.email ? 'yes' : 'no'}, org: ${a.org ? 'yes' : 'no'}, cli: ${cache ? (cache.cli ? 'yes' : 'no') : 'pending'}, loggedIn: ${loggedIn})`);
  return { ...a, loggedIn, cliAvailable: !!cache?.cli };
}


/** 로그아웃: claude auth logout(셸 없이, 15초 제한) → 계정 다시 읽기 → 사용량 표시 비우기. 열린 탭은 닫지 않는다. */
async function logout(): Promise<LogoutResultDto> {
  const cli = await resolveClaude();
  if (!cli) return { ok: false, error: tr('main.noCli'), account: await loadAccount({ fresh: true }) };
  const r = await runClaude(cli, ['auth', 'logout'], LOGOUT_TIMEOUT_MS);
  log('info', `auth logout ${r.timedOut ? 'timed out' : `exit ${r.code ?? r.reason ?? '?'}`}`);
  await auth.refresh(true);
  const cache = auth.get();
  // logout이 0으로 끝났는데 status를 읽지 못하면(비JSON·비0) 로그아웃된 것으로 본다. 이메일 유무로 대신 판정하지 않음.
  // 단 status 확인이 시간 초과로 끝났으면 상태를 모르는 것이므로 성공으로 보지 않는다
  if (r.code === 0 && cache?.status === null && cache.statusReason === 'timeout') {
    const account = await accountDto();
    send('account:update', account);
    return { ok: false, account, error: tr('logout.unverifiedTimeout') };
  }
  const unverified = r.code === 0 && cache?.status === null;
  if (unverified && cache) auth.set({ ...cache, status: false });
  const account = await accountDto();
  send('account:update', account);
  if (account.loggedIn) {
    return { ok: false, account, error: r.timedOut ? tr('logout.timeout') : tr('logout.unverifiedCode', { code: String(r.code ?? '?') }) };
  }
  await usage.reset('logout');
  return unverified ? { ok: true, account, notice: tr('logout.doneUnverified') } : { ok: true, account };
}

/** 열려 있는 로그인 탭(동시에 1개). */
function loginTab(): TabSession | undefined {
  return [...tabs.values()].find((t) => t.state().purpose === 'login');
}

/**
 * 로그인 탭: 새 psmux 세션의 칸에서 claude auth login을 실행한다(hook·statusLine 없음). 카드 터미널에서 브라우저 열기·코드 입력을 한다.
 * 칸이 셸로 돌아오면 계정을 다시 읽어 로그인됐으면 탭을 닫고, 아니면 카드에 안내를 띄운 채 감시를 계속한다(다시 실행하면 다시 확인).
 */
async function openLogin(): Promise<OpenResult> {
  const existing = loginTab();
  if (existing) return { ok: true, tabId: existing.tabId };
  if (updates.sessionsLocked) return { ok: false, error: updateBusyError() };
  const s = settings.get();
  const cli = await resolveClaude();
  if (!cli) return { ok: false, error: tr('main.noCli') };
  const psmux = await resolvePsmux(s.psmuxPath);
  if (!psmux) return { ok: false, error: tr('open.psmuxInstall') };
  // 작업 폴더는 앱 데이터 아래(세션 이름이 ctd-login-…이 되고, 프로젝트 폴더에 아무것도 남기지 않음)
  const folder = join(dataDir, 'login');
  mkdirSync(folder, { recursive: true });
  // pwsh 문법: 작은따옴표 경로(변수 확장 없음, '는 ''로) + 호출 연산자
  const leadCommand = `& '${cli.replace(/'/g, "''")}' auth login`;
  let t: TabSession;
  try {
    t = new TabSession({ psmux, folder, leadCommand, dataDir, hookCommand: null, statusLineCommand: null, shell: s.pwshPath || null, purpose: 'login' });
  } catch (e) {
    return { ok: false, error: errMsg(e) };
  }
  const r = await startTab(t, 'login');
  if (r.ok) watchLogin(t);
  return r;
}

/** 로그인 칸 감시 주기(ms). 칸 명령은 TabSession이 주기적으로 읽어 둔 값을 쓴다(추가 psmux 호출 없음). */
const LOGIN_POLL_MS = 1000;

function watchLogin(t: TabSession): void {
  let w: LoginWatch = { sawProgram: false, since: Date.now() };
  let checking = false;
  const timer = setInterval(() => {
    if (tabs.get(t.tabId) !== t) {
      clearInterval(timer);
      return;
    }
    const lead = t.state().leadPaneId;
    if (!lead || checking) return;
    const cmd = String(t.paneInfo(lead).command ?? '');
    const shellNow = isShellCommand(cmd, settings.get().pwshPath || null);
    if (!shellNow && cmd.trim()) t.setLoginFailed(false); // 다시 실행 중이면 안내를 내린다
    const step = stepLogin(w, cmd, shellNow, Date.now());
    w = step.w;
    if (!step.done) return;
    checking = true;
    void (async () => {
      const a = await loadAccount({ fresh: true });
      send('account:update', a);
      if (a.loggedIn) {
        clearInterval(timer);
        log('info', `[${t.session}] login confirmed; closing login tab`);
        // 이전 계정 사용량을 비운 뒤(파일 포함) 사용량 1회(실패는 조용히). 탭 닫기를 기다리게 하지 않는다
        void usage.reset('login').then(() => autoRefreshUsage(usage, async () => a.loggedIn, 'login'));
        await closeTab(t, true);
      } else {
        log('info', `[${t.session}] login process ended but not logged in`);
        t.setLoginFailed(true);
        // 사용자가 칸에서 다시 실행하면 그 프로세스가 끝날 때 다시 확인한다
        w = { sawProgram: false, since: Number.POSITIVE_INFINITY };
      }
      checking = false;
    })();
  }, LOGIN_POLL_MS);
}


/** 대화(와 팀원)가 탭으로 열려 있거나, 여는 중이거나, 실행 중이면 삭제할 수 없는 사유. */
function trashBlockReason(sessionIds: string[]): string | null {
  const ids = new Set(sessionIds.map((x) => x.toLowerCase()));
  const has = (v: string | null | undefined): boolean => !!v && ids.has(v.toLowerCase());
  if ([...tabs.values()].some((t) => { const s = t.state(); return has(s.leadSessionId) || has(s.resumeSessionId); })) {
    return tr('trash.blockTab');
  }
  // 이어가기 세션을 만드는 중(아직 탭 없음)
  if ([...opening.keys()].some((k) => ids.has(k))) return tr('trash.blockOpening');
  if (running.some((r) => has(r.sessionId))) return tr('trash.blockRunning');
  return null;
}

/** 삭제 전 확인: 함께 옮길 파일 수와 삭제 불가 사유. */
async function trashPreview(sessionId: string): Promise<TrashPreviewDto> {
  await refreshRunning();
  return previewOne(sessionId);
}

/** 대화 하나의 삭제 전 확인(실행 목록 갱신은 호출자가 한 번만). */
async function previewOne(sessionId: string): Promise<TrashPreviewDto> {
  const plan = await planTrash(projectsDir(), indexer.items(), sessionId);
  if (!plan) return { ok: false, extra: 0, folders: 0, error: tr('trash.notFound') };
  const blocked = trashBlockReason(plan.sessionIds);
  const sum = await movableSummary(projectsDir(), plan);
  const base = { extra: sum.extra, folders: sum.folders };
  if (blocked) return { ok: false, ...base, error: blocked };
  return sum.mainOk ? { ok: true, ...base } : { ok: false, ...base, error: tr('trash.unsafe') };
}

/**
 * 대화 삭제(~/.claude 읽기 전용 원칙의 예외): 대화·팀원 .jsonl과 각 대화 폴더(서브에이전트 기록·도구 결과)를 휴지통으로 옮긴다. 부분 실패면 성공분만 반영하고 한 줄 안내.
 * 끝나면 인덱스·캐시·앱 저장소(이름·보관) 항목을 바로 정리하고 목록을 다시 보낸다.
 */
async function trashConversation(sessionId: string): Promise<TrashResultDto> {
  await refreshRunning();
  const r = await trashOne(sessionId);
  // 이동을 시도했으면(moved + failed > 0) 목록을 다시 보낸다. 찾지 못함·삭제 불가로 끝났으면 그대로
  if (r.moved + r.failed > 0) publishHistory();
  return r;
}

/** 대화 하나를 휴지통으로(실행 목록 갱신·목록 다시 보내기는 호출자). 이동 직전에 삭제 불가 여부를 다시 확인한다. */
async function trashOne(sessionId: string): Promise<TrashResultDto> {
  const root = projectsDir();
  const plan = await planTrash(root, indexer.items(), sessionId);
  if (!plan) return { ok: false, moved: 0, failed: 0, error: tr('trash.notFound') };
  const blocked = trashBlockReason(plan.sessionIds);
  if (blocked) return { ok: false, moved: 0, failed: 0, error: blocked };
  const out = await moveToTrash(root, trashOrder(plan), (p) => shell.trashItem(p));
  const moved = new Set(out.moved);
  const gone = [plan.main, ...plan.mates].filter((x) => moved.has(x.path)).map((x) => x.key);
  indexer.removeFiles(gone);
  historyMeta.forget(gone);
  const failed = out.failed.length + out.refused.length;
  log('info', `history trash: moved ${out.moved.length}, failed ${out.failed.length}, refused ${out.refused.length}`);
  // 안전상 거부(정션·심볼릭 링크·모양 불일치)와 이동 실패(잠김·권한)를 구분해 안내한다
  if (out.refused.includes(plan.main.path)) return { ok: false, moved: out.moved.length, failed, error: tr('trash.unsafe') };
  if (!moved.has(plan.main.path)) return { ok: false, moved: out.moved.length, failed, error: tr('trash.moveFailed') };
  if (failed) {
    const parts = [out.failed.length ? tr('trash.partFailed', { n: out.failed.length }) : '', out.refused.length ? tr('trash.partRefused', { n: out.refused.length }) : ''].filter(Boolean);
    return { ok: false, moved: out.moved.length, failed, error: tr('trash.partial', { parts: parts.join(tr('common.listSep')) }) };
  }
  return { ok: true, moved: out.moved.length, failed: 0 };
}

/**
 * 폴더 그룹 삭제 전 확인: 보이는 대화 각각을 확인해 지울 수 있는 것만 모은다(실행 목록은 한 번만 갱신).
 * skipped = 열림·실행 중·이동 불가로 건너뛸 수, sessionIds = 지울 대화. 하나도 없으면 ok: false + 첫 사유.
 */
async function trashGroupPreview(ids: string[]): Promise<TrashPreviewDto> {
  await refreshRunning();
  const r = { extra: 0, folders: 0, skipped: 0, sessionIds: [] as string[] };
  let error: string | undefined;
  for (const id of ids) {
    const p = await previewOne(id);
    if (!p.ok) {
      r.skipped++;
      error ??= p.error;
      continue;
    }
    r.extra += p.extra;
    r.folders += p.folders;
    r.sessionIds.push(id);
  }
  return r.sessionIds.length ? { ok: true, ...r } : { ok: false, ...r, error: error ?? tr('trash.notFound') };
}

/** 폴더 그룹 삭제: 대화마다 trashOne(이동 직전 다시 확인, 그새 막힌 대화는 건너뜀). 실행 목록 갱신·목록 보내기는 한 번. */
async function trashGroup(ids: string[]): Promise<TrashResultDto> {
  await refreshRunning();
  let done = 0;
  let moved = 0;
  let failed = 0;
  let thrown = 0;
  let lastError: string | undefined;
  for (const id of ids) {
    // 한 대화의 예외로 나머지·요약 로그를 건너뛰지 않는다(못 지운 것으로 센다)
    try {
      const r = await trashOne(id);
      moved += r.moved;
      failed += r.failed;
      if (r.ok) done++;
      else lastError = r.error;
    } catch (e) {
      thrown++;
      lastError = tr('trash.moveFailed');
      log('warn', `history trash group: one conversation failed (${errMsg(e)})`);
    }
  }
  if (moved + failed + thrown > 0) publishHistory();
  log('info', `history trash group: ${done}/${ids.length} conversations moved (files moved ${moved}, failed ${failed}, errors ${thrown})`);
  // 1개짜리 그룹은 '1개 중 1개' 대신 한 줄 삭제와 같은 사유를 보여 준다
  if (done < ids.length) return { ok: false, moved, failed, error: ids.length === 1 ? (lastError ?? tr('trash.moveFailed')) : tr('trash.groupPartial', { n: ids.length - done, total: ids.length }) };
  return { ok: true, moved, failed };
}

/** psmux 세션 목록(계정 메뉴): 앱 세션(메타 있음)은 탭 전환·재연결 대상, 그 밖은 이름만. */
async function listPsmuxSessions(): Promise<{ ok: boolean; sessions: PsmuxSessionDto[]; error?: string }> {
  if (updates.sessionsLocked) return { ok: false, sessions: [], error: updateBusyError() };
  const psmux = await resolvePsmux(settings.get().psmuxPath);
  if (!psmux) return { ok: false, sessions: [], error: tr('psmux.notFound') };
  const r = await psmuxCli(psmux, ['list-sessions', '-F', '#{session_name}']);
  const live = parseListSessions(r.code, r.out, r.err);
  if (live === null) {
    log('warn', `session list failed (code ${r.code}: ${r.err.slice(0, 120)})`);
    return { ok: false, sessions: [], error: tr('sessions.readFailed') };
  }
  return { ok: true, sessions: classifySessions(live, (n) => readSessionMeta(dataDir, n) !== null, new Set(tabs.keys())) };
}

function publishHistory(): void {
  history = { status: 'ready', items: toHistoryDtos(indexer.items(), settings.get().showSdkSessions, historyMeta.get()) };
  send('history:update', history);
}

function runningDto(): RunningDto[] {
  return running.map((r) => ({ sessionId: r.sessionId, psmuxSession: r.psmuxSession, ours: r.ours, pid: r.pid, inPsmux: r.inPsmux }));
}

/** 실행 중인 대화 목록을 다시 읽고 바뀌었으면 렌더러에 알린다. */
async function refreshRunning(): Promise<RunningConversation[]> {
  try {
    // shortcut: 앱 시작 전에 시계가 앞으로 60초 넘게 바뀌었으면 첫 하한부터 늦어 살아 있는 세션을 숨길 수 있다, 그런 보고가 있으면 OS 부팅 시각(LastBootUpTime) 조회로 바꾼다
    bootFloor = lowerBootFloor(bootFloor, Date.now(), uptime());
    const files = filterExcluded(dropPreBoot(await listRunningSessionFiles(), sessionFileMtime, bootFloor), notRunning, sessionFileMtime);
    const t0 = Date.now();
    const metas = new Set(listMetaSessions(dataDir));
    running = buildRunning(files, pidAlive, (ps) => {
      const ours = isAppSessionName(ps) && metas.has(ps);
      return { ours, resumeSessionId: ours ? readSessionMeta(dataDir, ps)?.resumeSessionId : undefined };
    });
    const note = slowIoNote('running list: session metas', Date.now() - t0, 0);
    if (note) log('warn', note);
  } catch (e) {
    log('warn', `running sessions read failed: ${errMsg(e)}`);
  }
  // 실행 목록에서 빠진 대화의 강제 종료 제안은 버린다
  for (const k of [...forceOffers.keys()]) if (!running.some((r) => r.sessionId.toLowerCase() === k)) forceOffers.delete(k);
  const dto = runningDto();
  const j = JSON.stringify(dto);
  if (j !== runningJson) {
    runningJson = j;
    send('history:running', dto);
  }
  return running;
}

const eqi = (a: string | null | undefined, b: string): boolean => !!a && a.toLowerCase() === b.toLowerCase();

/**
 * 대화 클릭: 이미 탭이면 전환 → 앱 세션에서 실행 중이면 재연결 → 다른 곳에서 실행 중이면 거부 → 아니면 새 탭에서 -r.
 */
async function openHistory(sessionId: string, force: boolean): Promise<OpenResult> {
  if (updates.sessionsLocked) return { ok: false, error: updateBusyError() };
  const open = [...tabs.values()].find((t) => { const st = t.state(); return eqi(st.leadSessionId, sessionId) || eqi(st.resumeSessionId, sessionId); });
  if (open) return existingTabResult(open.tabId);
  const r = findRunning(await refreshRunning(), sessionId);
  if (r) {
    if (r.psmuxSession && tabs.has(r.psmuxSession)) return existingTabResult(r.psmuxSession);
    if (r.ours && r.psmuxSession) return attachSession(r.psmuxSession);
    // 같은 대화를 두 프로세스가 이어 쓰면 기록이 섞인다(중복 실행 금지).
    // 판정은 sessions/<pid>.json + pid 생존이라 pid가 재사용되면 오판할 수 있어, 사용자가 확인 후 강제로 이어갈 수 있게 한다
    if (!force) {
      const where = r.psmuxSession ? msg('open.wherePsmux', { name: r.psmuxSession }) : msg('open.whereOther');
      return { ok: false, canForce: true, error: tr('open.runningElsewhere', { where }) };
    }
    log('warn', `resume ${sessionId.slice(0, 8)} forced by user (running entry pid-based, psmux=${r.psmuxSession ?? '-'})`);
  }
  // 앱이 이 대화를 이어가던(또는 새로 시작한) 세션을 분리해 두었고 아직 살아 있으면(Claude는 끝났더라도) 새로 만들지 않고 그 세션에 붙는다(세션 누수 방지)
  const detached = await findDetachedResumeSession(sessionId);
  if (detached) return attachSession(detached);
  const item = indexer.find(sessionId);
  if (!item) return { ok: false, error: tr('open.notInHistory') };
  if (!item.cwd) return { ok: false, error: tr('open.noCwd') };
  // 에이전트 없이 열었던 대화는 그대로 에이전트 없이 이어간다(설정의 리드 명령을 붙이지 않음)
  return newSession(item.cwd, sessionId, uiStore.isPlainSession(sessionId));
}

/**
 * 메타의 resumeSessionId 또는 리드 대화 ID(지난 ID 목록 포함)가 이 대화인, 탭으로 열려 있지 않은 살아 있는 앱 세션. 없으면 null.
 * 새로 시작한 대화를 분리해 둔 경우도 새 세션을 만들지 않고 그 세션에 붙게 한다(세션 누수 방지).
 */
async function findDetachedResumeSession(sessionId: string): Promise<string | null> {
  const psmux = await resolvePsmux(settings.get().psmuxPath);
  if (!psmux) return null;
  for (const name of listMetaSessions(dataDir)) {
    if (tabs.has(name)) continue;
    const meta = readSessionMeta(dataDir, name);
    const ids = [meta?.resumeSessionId, meta?.leadSessionId, ...(meta?.leadSessionIds ?? [])];
    if (!ids.some((id) => eqi(id, sessionId))) continue;
    if (await hasSession(psmux, name)) return name;
  }
  return null;
}

/**
 * 히스토리 "세션 끊기…": 실행 중이고 탭으로 열려 있지 않은 대화의 세션을 끝낸다. 대상(앱 세션·외부 psmux 세션·psmux 밖 프로세스)은
 * 렌더러가 보낸 대화 ID로 main이 실행 목록에서 직접 찾고 실행 직전에 다시 확인한다. 같은 대상(alias 행 포함)의 요청은 같은 작업을 기다린다.
 * force: 외부 psmux 세션이 목록에 없을 때 Claude Code 프로세스 강제 종료를 사용자가 확인함(실행 시점에 모든 확인을 다시 한다).
 */
async function stopDetached(sessionId: string, force = false): Promise<HistoryStopDto> {
  if (updates.sessionsLocked) return { ok: false, error: updateBusyError() };
  const sid = sessionId.slice(0, 8);
  const fail = (code: StopFailCode): HistoryStopDto => {
    log('warn', `history stop ${sid} refused: ${code}`);
    return { ok: false, error: stopFailMessage(code) };
  };
  if (opening.has(sessionId.toLowerCase())) return fail('opening');
  const list = await refreshRunning();
  const plan = planStop(sessionId, list, [...tabs.values()].map((t) => t.state()));
  // 다른 요청의 작업에 합류하면 그 작업의 강제 종료 제안(pid)을 이 요청의 제안으로 돌려주지 않는다(제안은 그 요청 ID에만 기록됨)
  const joined = (done: Promise<HistoryStopDto>): Promise<HistoryStopDto> => done.then(({ forcePid: _drop, ...r }) => r);
  if (typeof plan === 'string') {
    // planStop이 거부했어도(끊는 도중 목록이 바뀌어 미실행·탭 열림으로 보일 수 있음) alias 행 등 같은 대상을 이미 끊는 중이면 그 결과를 기다린다
    const name = findRunning(list, sessionId)?.psmuxSession;
    const cur = name ? stopping.get(name) : undefined;
    return cur ? joined(cur.done) : fail(plan);
  }
  const cur = stopping.get(plan.key);
  if (cur) return joined(cur.done);
  // 확인 창에 보여 준 pid와 지금 대상이 같을 때만 강제 종료(다르면 아래에서 지금 pid로 다시 제안)
  const allowForce = takeForceOffer(forceOffers, sessionId, plan.pid, force);
  if (force && !allowForce) log('warn', `history stop ${sid}: force not matched to an offer, re-checking`);
  // 목록을 읽는 사이(await) 같은 대상이 열리기 시작했거나 탭이 됐을 수 있다 → 등록 직후, 시작 전에 다시 본다(여기부터 시작까지 await 없음)
  const job: StopJob = { conn: null, done: Promise.resolve({ ok: false }) };
  stopping.set(plan.key, job);
  const raced = stopRace(plan, list);
  if (raced) {
    stopping.delete(plan.key);
    return fail(raced);
  }
  job.done = runStop(plan, job, allowForce).then((code): HistoryStopDto => {
    if (code === null) {
      log('info', `history stop ${sid}: ${plan.kind} closed${allowForce ? ' (forced)' : ''}`);
      return { ok: true };
    }
    if (code !== 'session-gone') return fail(code);
    // 렌더러는 이 pid로 확인 창을 띄우고 force로 다시 요청한다(main은 다시 찾은 대상이 이 pid일 때만 끝냄)
    forceOffers.set(sessionId.toLowerCase(), plan.pid);
    return { ...fail(code), forcePid: plan.pid };
  }, (e) => {
    log('error', `history stop ${sid} (${plan.kind}) failed: ${errMsg(e)}`);
    return { ok: false, error: stopFailMessage('error') };
  }).finally(() => {
    stopping.delete(plan.key);
    void refreshDetached();
  });
  return job.done;
}

/** 같은 대상(alias 행 포함: 같은 psmux 세션 또는 같은 pid)의 대화가 지금 열리는 중이거나 탭이면 사유 코드, 아니면 null. */
function stopRace(plan: StopPlan, list: RunningConversation[]): StopFailCode | null {
  const same = (r: RunningConversation): boolean => (plan.psmuxSession !== null ? r.psmuxSession === plan.psmuxSession : r.pid === plan.pid);
  const ids = new Set([plan.sessionId, ...[...list, ...running].filter(same).map((r) => r.sessionId)].map((id) => id.toLowerCase()));
  if ([...ids].some((id) => opening.has(id))) return 'opening';
  // 붙는 중인 세션(시작 복원·재연결)도 열린 탭으로 본다(곧 붙을 세션을 끊지 않게)
  if (plan.psmuxSession !== null && (attaching.has(plan.psmuxSession) || restoringTabs.has(plan.psmuxSession))) return 'tab-open';
  const open = [...tabs.values()].some((t) => {
    const st = t.state();
    return (plan.psmuxSession !== null && st.session === plan.psmuxSession)
      || (!!st.leadSessionId && ids.has(st.leadSessionId.toLowerCase())) || (!!st.resumeSessionId && ids.has(st.resumeSessionId.toLowerCase()));
  });
  return open ? 'tab-open' : null;
}

/** stopDetached 본체: 방식별로 끊고, 실행 목록에서 빠질 때까지 짧게 다시 읽어 렌더러에 바로 알린다. null = 성공. */
async function runStop(plan: StopPlan, job: StopJob, force: boolean): Promise<StopFailCode | null> {
  const code = plan.kind === 'process' ? await stopProcess(plan) : await stopPsmux(plan, job, force);
  // 끝난 뒤 Claude 프로세스가 사라지기까지 잠깐 걸릴 수 있어 몇 번 다시 읽는다(2.5초 폴링을 기다리지 않게).
  // 거부·실패면 기다리지 않고 한 번만 다시 읽는다(확정 거부로 실행 목록에서 빠진 행을 바로 반영)
  if (code !== null) {
    await refreshRunning();
    return code;
  }
  for (let i = 0; i < 5; i++) {
    const still = (await refreshRunning()).some((r) => (plan.psmuxSession !== null ? r.psmuxSession === plan.psmuxSession : r.pid === plan.pid));
    if (!still) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  return code;
}

/**
 * 앱 세션: 탭 ⋮ "종료…"와 같은 경로(탭 없이 붙어 리드에 팀 종료 요청 → 최대 30초 → kill-session). 외부 psmux 세션: 목록 확인 후 kill-session.
 * 외부 세션이 목록에 없으면(다른 psmux 서버·남은 세션 파일) 프로세스를 확인해 강제 종료를 제안하고, force면 다시 확인한 뒤 종료한다.
 */
async function stopPsmux(plan: StopPlan, job: StopJob, force: boolean): Promise<StopFailCode | null> {
  const name = plan.psmuxSession;
  if (!name || !isSafeSessionName(name)) return 'bad-name';
  const psmux = await resolvePsmux(settings.get().psmuxPath);
  if (!psmux) return 'no-psmux';
  if (plan.kind === 'psmux') {
    // 정확히 같은 이름이 지금 목록에 있을 때만(-t 접두어 일치로 다른 세션을 끝내지 않게). 조회 실패는 list-failed
    const absent = await resolveAbsentSession(await sessionGone(psmux, name), force, () => checkStopProcess(plan), () => killVerified(plan.pid));
    if (absent !== 'present') return absent;
    // pid가 재사용돼 남은 세션 파일이 같은 이름의 새 세션을 가리킬 수 있다 → 세션 파일을 확인할 수 없으면 끊지 않는다
    const owner = await checkPsmuxOwner(plan);
    if (owner !== null) return owner === 'unknown' ? 'pid-mismatch' : owner;
    const r = await psmuxCli(psmux, ['kill-session', '-t', name]);
    log('info', `history stop: external psmux kill-session code=${r.code}`);
    // 목록 조회 실패를 "사라짐"으로 보지 않는다(살아 있는 세션을 끊긴 것으로 보고하지 않게)
    return (await sessionGone(psmux, name)) === true ? null : 'still-alive';
  }
  const meta = readSessionMeta(dataDir, name);
  if (!meta) return 'no-meta';
  // 앱 세션은 메타로 대상을 정하므로 세션 파일 pid를 확인할 수 없으면 확인만 건너뛴다(어긋남이 확인되면 거부)
  const owner = await checkPsmuxOwner(plan);
  if (owner === 'unknown') log('info', `[${name}] history stop: owner check=skipped`);
  else if (owner !== null) return owner;
  const purpose = meta.purpose ?? 'conversation';
  const t = new TabSession({ psmux, folder: meta.folder, leadCommand: meta.leadCommand, dataDir, hookCommand: purpose === 'login' ? null : (await leadScriptCommands(false)).hook, attachName: name, purpose });
  job.conn = t;
  log('info', `[${name}] history stop: attaching without a tab`);
  try {
    await t.start();
  } catch (e) {
    t.detach();
    log('warn', `[${name}] history stop: attach failed: ${errMsg(e)}`);
    return 'attach-failed';
  }
  try {
    if (purpose === 'login') {
      // 로그인 세션에 종료 요청 문장을 보내면 로그인 프롬프트 입력이 되므로 바로 끝낸다(closeTab의 로그인 탭과 같음)
      await t.kill();
      log('info', `[${name}] history stop: login session killed`);
    } else {
      const requested = await t.terminate();
      log('info', `[${name}] history stop: shutdown request ${requested ? 'sent' : 'skipped'}`);
    }
  } finally {
    t.detach(); // terminate가 중간에 예외로 끝나도 -CC 연결을 남기지 않는다(kill 경로에서는 이미 끊김)
  }
  // 정확한 이름으로 확인(-t 접두어 일치 아님). 목록 조회 실패는 still-alive로 두어 탭 상태를 지우지 않는다
  const gone = (await sessionGone(psmux, name)) === true;
  if (gone) uiStore.removeTab(name);
  return gone ? null : 'still-alive';
}

/** 세션이 psmux 목록에서 사라졌는지(정확히 같은 이름). 목록 조회에 실패하면 null(모름). */
async function sessionGone(psmux: string, name: string): Promise<boolean | null> {
  const r = await psmuxCli(psmux, ['list-sessions', '-F', '#{session_name}']);
  const live = parseListSessions(r.code, r.out, r.err);
  return live === null ? null : !live.includes(name);
}

/**
 * psmux 밖 Claude Code: sessions/<pid>.json·생존을 다시 확인하고, 프로세스 정보(이름·명령줄·생성 시각·앱 조상 여부)로
 * pid 재사용·앱 자신의 조상을 거른 뒤 taskkill /T /F.
 */
async function stopProcess(plan: StopPlan): Promise<StopFailCode | null> {
  return (await checkStopProcess(plan)) ?? killVerified(plan.pid);
}

const killCheckDeps: KillCheckDeps = {
  readSessionFile: readRunningSessionFile,
  alive: pidAlive,
  fileMtime: sessionFileMtime,
  query: (pid) => queryProcess(pid, process.pid),
  exclude: excludeRunning,
  selfPids: [process.pid, process.ppid],
};

/** taskkill 직전 확인(psmux 밖은 tmux 없음, 사라진 외부 세션은 기록된 그 세션 이름이어야 함). null = 통과. */
async function checkStopProcess(plan: StopPlan): Promise<StopFailCode | null> {
  const refused = await checkKillable(plan.pid, new Set([plan.sessionId.toLowerCase()]), plan.psmuxSession, killCheckDeps);
  if (refused) log('warn', `history stop: pid ${plan.pid} check=${refused}`);
  return refused;
}

/** checkStopProcess를 통과한 pid의 트리 종료. 끝나기를 잠깐 기다리고, 남아 있으면 kill-failed. */
async function killVerified(pid: number): Promise<StopFailCode | null> {
  const killed = await killProcessTree(pid);
  for (let i = 0; i < 10 && pidAlive(pid); i++) await new Promise((r) => setTimeout(r, 300));
  log('info', `history stop: taskkill pid ${pid} exit=${killed ? 0 : 'nonzero'}`);
  return pidAlive(pid) ? 'kill-failed' : null;
}

/** sessions/<pid>.json 수정 시각(ms). 없거나 읽지 못하면 null. */
function sessionFileMtime(pid: number): number | null {
  try {
    return statSync(join(claudeHomeDir(), 'sessions', `${pid}.json`)).mtimeMs;
  } catch {
    return null;
  }
}

/** 확정 거부된 세션 파일을 다음 재조회부터 실행 목록에서 뺀다. */
function excludeRunning(pid: number, mtimeMs: number): void {
  notRunning.set(pid, mtimeMs);
  log('info', `history stop: pid ${pid} excluded from running list`);
}

/**
 * psmux 경로(외부 psmux·앱 세션)의 세션 파일 pid 확인. 'unknown' = pid·세션 파일이 없어 확인 불가, null = 통과.
 * <pid>.json이 이 대화(alias 포함)·이 psmux 세션·같은 pid를 가리키지 않으면 pid-mismatch(파일 내용 불일치라 제외 캐시에는 넣지 않음).
 * 생성 시각 불일치(judgeOwner)는 확정 거부로 실행 목록에서 뺀다.
 */
async function checkPsmuxOwner(plan: StopPlan): Promise<StopFailCode | 'unknown' | null> {
  const pid = plan.pid;
  const file = isKillablePid(pid) ? await readRunningSessionFile(pid) : null;
  if (!file) return 'unknown';
  // alias 행이면 plan.sessionId는 이어간 원래 ID이고 파일에는 새 ID가 있으므로, 같은 세션·같은 pid 행의 ID를 모두 인정한다
  const ids = new Set([plan.sessionId, ...running.filter((r) => r.pid === pid && r.psmuxSession === plan.psmuxSession).map((r) => r.sessionId)].map((id) => id.toLowerCase()));
  if (!sessionFileOwns(file, pid, ids, plan.psmuxSession)) {
    log('warn', `history stop: pid ${pid} check=pid-mismatch (session file)`);
    return 'pid-mismatch';
  }
  const mtimeMs = sessionFileMtime(pid);
  if (mtimeMs === null) return 'unknown';
  const info = await queryProcess(pid, process.pid);
  if (info === 'gone') return 'not-running';
  if (info === null) return 'error';
  const refused = judgeOwner(info, mtimeMs);
  if (refused) {
    log('warn', `history stop: pid ${pid} check=${refused}`);
    if (isDefinitiveRefusal(refused, info)) excludeRunning(pid, mtimeMs);
  }
  return refused;
}

/** 탭을 닫는다: 분리(세션 유지) 또는 종료 후. 세션이 이미 없으면 앱 파일도 정리. */
async function closeTab(t: TabSession, terminate: boolean): Promise<boolean> {
  // 종료 처리 중에는 분리·중복 종료를 받지 않는다(종료가 끝나면 탭이 닫힘)
  if (t.state().terminating) return false;
  let how = terminate ? 'terminated' : 'detached';
  if (t.state().purpose === 'login') {
    // 로그인 탭은 분리해도 남길 이유가 없고, 종료 요청 문장을 로그인 프롬프트에 보내면 안 되므로 바로 세션을 끝낸다
    await t.kill();
    uiStore.removeTab(t.session);
  } else if (terminate) {
    await t.terminate();
    uiStore.removeTab(t.session);
  } else if (isFreshTab(t)) {
    // 대화 기록이 없는 탭: 분리해 둘 이유가 없고, 종료 요청 문장을 보내면 그 문장으로 대화가 생기므로 바로 세션을 끝낸다(로그인 탭과 같음)
    await t.kill();
    uiStore.removeTab(t.session);
    how = 'killed (no conversation)';
  } else {
    t.detach();
    const psmux = await resolvePsmux(settings.get().psmuxPath);
    // 끝난 세션의 탭을 닫으면(세션 없음 확인) 그 앱 파일도 정리
    // 확인하지 못한 경우(시간 초과 등)는 세션이 살아 있을 수 있으므로 앱 파일·탭 기록을 지우지 않는다
    if (t.state().status === 'ended' && psmux && (await checkSession(psmux, t.session)) === 'missing') {
      removeSessionFiles(dataDir, t.session);
      uiStore.removeTab(t.session);
    }
  }
  if (tabs.get(t.tabId) === t) tabs.delete(t.tabId);
  dropNotice(t.tabId);
  refreshKeepAwake();
  log('info', `[${t.session}] tab closed (${how})`);
  send('tab:closed', t.tabId);
  void refreshRunning();
  void refreshDetached();
  return true;
}

// IPC 인자 검증(렌더러 입력은 신뢰 경계 밖)
const isStr = (v: unknown, max = 100000): v is string => typeof v === 'string' && v.length <= max;
const isPane = (v: unknown): v is string => typeof v === 'string' && /^%\d+$/.test(v);
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0 && v < 10000;
const isSid = (v: unknown): v is string => typeof v === 'string' && SESSION_ID_RE.test(v);
const isSidList = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.length <= 10000 && v.every(isSid);
/** 대소문자 무시 중복 제거(중복 ID가 거짓 "일부 실패"를 만들지 않게). */
const uniqSids = (ids: string[]): string[] => [...new Map(ids.map((x) => [x.toLowerCase(), x])).values()];
/** 폴더면 true(없거나 파일이면 false). */
function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}
function tabOf(id: unknown): TabSession | null {
  return typeof id === 'string' ? tabs.get(id) ?? null : null;
}

/** 진행 중인 본문 검색(새 검색·취소 요청이 오면 멈춘다). */
let contentToken: SearchToken | null = null;

/**
 * 사이드바 본문 검색: 지금 목록에 보이는 대화(보관 포함, 팀원 제외)의 파일을 최근 순으로 읽는다. 검색어·본문은 기록하지 않는다.
 *
 * Returns:
 *   cancelled = 다른 검색·취소로 멈춤(렌더러는 결과를 버림).
 */
async function runContentSearch(query: string): Promise<ContentSearchResultDto> {
  if (contentToken) contentToken.cancelled = true;
  const token: SearchToken = { cancelled: false };
  contentToken = token;
  const listed = new Set(history.items.map((i) => i.sessionId));
  const targets = indexer.items().filter((i) => listed.has(i.sessionId)).sort((a, b) => b.mtimeMs - a.mtimeMs);
  const t0 = Date.now();
  try {
    const r = await searchContent(readProjectRange, targets, query, token, (done, total) => { if (contentToken === token) send('history:searchProgress', done, total); });
    log('info', `content search: ${r.scanned}/${targets.length} files, ${r.hits.length} hits, ${r.failed} unreadable, ${Date.now() - t0} ms${token.cancelled ? ', cancelled' : ''}`);
    return { ok: true, cancelled: token.cancelled, hits: r.hits };
  } catch (e) {
    log('warn', `content search failed: ${errMsg(e)}`);
    return { ok: false, cancelled: false, hits: [] };
  } finally {
    if (contentToken === token) contentToken = null;
  }
}

/**
 * 팀원 칸 exec shim의 칸 셸 실행 정책 확인(로그만): 설정의 PowerShell, 없으면 psmux 기본 셸. 로컬 .ps1을 막으면 경고.
 */
async function checkShimPolicy(): Promise<void> {
  let shell = settings.get().pwshPath;
  if (!shell) {
    const psmux = await resolvePsmux(settings.get().psmuxPath);
    const r = psmux ? await psmuxCli(psmux, ['show-options', '-gv', 'default-shell']) : null;
    shell = r && r.code === 0 ? r.out.split(/\r?\n/)[0]?.trim() ?? '' : '';
  }
  if (!shell) return;
  // Windows PowerShell 5.1은 팀원 명령의 &&를 해석하지 못한다(실행 정책과 무관)
  if (isWindowsPowerShell(shell)) {
    log('warn', `teammate panes need PowerShell 7: pane shell is Windows PowerShell (${shell}), which cannot run the Claude Code teammate command`);
    return;
  }
  const policy = await readExecutionPolicy(shell, cleanEnv());
  if (policy && policyBlocksShim(policy)) log('warn', `exec shim may be blocked: execution policy ${policy} for ${shell}; Claude Code teammate panes may fail to start`);
}

/** 탭별 마지막 Windows 알림. 참조를 쥐고 있어야 알림 센터에서 눌러도 클릭 처리기가 남는다. 같은 탭의 새 알림은 이전 것을 닫고 바꾼다. */
const notices = new Map<string, Notification>();

/** 닫은 탭의 알림을 알림 센터에서 지우고 참조를 놓는다(탭 닫기·업데이트 전 세션 정리). */
function dropNotice(tabId: string): void {
  notices.get(tabId)?.close();
  notices.delete(tabId);
}

/**
 * 에이전트 알림(렌더러가 차례 끝·승인 대기·5분 대기 다시 알림을 요청). 설정이 꺼졌거나 방해 금지 시간이거나 창이 활성이면 띄우지 않는다.
 * 클릭하면 창을 앞으로 가져오고 렌더러에 그 탭·카드로 전환을 요청한다.
 *
 * Returns:
 *   알림을 띄웠는지.
 */
function showAgentNotice(tabId: string, pane: string, title: string, body: string): boolean {
  if (!win || win.isDestroyed() || !noticeAllowed(settings.get(), win.isFocused(), new Date()) || !Notification.isSupported()) return false;
  notices.get(tabId)?.close();
  const t0 = Date.now();
  const hasIcon = existsSync(appIcon);
  const note = slowIoNote('notification icon check', Date.now() - t0, 0);
  if (note) log('warn', note);
  const n = new Notification({ title, body, silent: true, ...(hasIcon ? { icon: appIcon } : {}) });
  n.on('click', () => {
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    send('app:focusPane', tabId, pane);
  });
  n.on('failed', (_e, err) => log('warn', `notification failed: ${String(err).slice(0, 200)}`));
  notices.set(tabId, n);
  n.show();
  win.flashFrame(true);
  log('info', `[${tabId}] notification shown (${pane})`);
  return true;
}

function registerIpc(): void {
  ipcMain.handle('app:init', async () => {
    // 복원은 기다리지 않는다: 복원 탭은 붙는 대로 tab:state로 가고(렌더러는 init 전에 구독), 탭 없는 세션 목록은 복원 끝에 session:detached로 간다
    restoring ??= firstPaint.then(() => restoreSessions()).catch((e) => log('error', `restore failed: ${errMsg(e)}`));
    await refreshRunning();
    usageReady ??= usage.start().catch((e) => log('warn', `usage start failed: ${errMsg(e)}`));
    await usageReady;
    const s = settings.get();
    const init = {
      fontSize: s.fontSize, fontFamily: s.fontFamily, theme: s.theme, showInputBar: s.showInputBar, account: await loadAccount(), recentFolders: s.recentFolders, homeDir: app.getPath('home'),
      tabs: shownTabs().map((t) => t.state()), history, running: runningDto(), detached, uiState: uiStore.get(), usage: usage.get(),
      addon: addon ? addonDto(addon) : null,
    };
    if (!startupUsage) log('info', `startup: init answered (${init.tabs.length} tab(s) already shown) +${sinceReady()} ms since app ready`);
    // 기동 시 1회: 렌더러가 init 응답(현재 값)을 받은 뒤 결과가 usage:update로 간다(CLI 확인·네트워크를 기다리므로 응답보다 늦음)
    startupUsage ??= autoRefreshUsage(usage, startupLoggedIn, 'startup');
    return init;
  });
  // 시작 복원이 끝날 때까지 기다린다(렌더러는 그 전에는 빈 화면 안내를 띄우지 않는다). 복원 실패도 끝난 것으로 본다(restoring은 reject하지 않음)
  ipcMain.handle('app:restored', async () => {
    await restoring;
  });
  // ↻: /api/oauth/usage 1회(진행 중이면 같은 요청을 기다림). 반환값에는 사용률·시각·안내 문구만 있다
  ipcMain.handle('usage:refresh', () => usage.refresh());
  // 설정
  ipcMain.handle('settings:get', () => settingsView());
  ipcMain.handle('settings:save', (_e, raw: unknown) => saveSettings(raw));
  // UI 언어: 렌더러가 첫 렌더 전에 읽고, 언어 선택 대화상자에서 바꾼다
  ipcMain.handle('settings:language', () => getLang());
  ipcMain.handle('settings:setLanguage', (_e, lang: unknown) => setLanguage(lang));
  // 계정·세션 목록·앱 정보
  ipcMain.handle('account:get', () => loadAccount());
  // 로그아웃·로그인
  ipcMain.handle('auth:logout', () => logout());
  ipcMain.handle('auth:login', () => openLogin());
  // Agents 설정(읽기 전용 조사 + 리드 명령 저장만. ~/.claude 에는 쓰지 않는다)
  ipcMain.handle('agents:list', async (_e, tabId: unknown): Promise<AgentsDto> => {
    // 프로젝트 폴더는 렌더러가 준 경로가 아니라 main의 탭 상태에서 꺼낸다(로그인 탭 제외)
    const st = typeof tabId === 'string' ? tabs.get(tabId)?.state() : undefined;
    const folder = st && st.purpose !== 'login' ? st.folder : null;
    const r = await listAgents(folder, settings.get().leadCommand);
    log('info', `agents list: ${r.agents.length} file(s) (errors ${r.agents.filter((a) => a.error).length}, project ${r.projectDir ? 'yes' : 'no'}, teams ${r.teams.enabled ? 'on' : 'off'})`);
    return r;
  });
  ipcMain.handle('agents:setLead', (_e, name: unknown) => {
    if (typeof name !== 'string' || !AGENT_NAME_RE.test(name)) return { ok: false, error: tr('agents.badName') };
    const leadCommand = leadCommandFor(name);
    const err = leadCommandError(leadCommand);
    if (err) return { ok: false, error: err };
    settings.update({ leadCommand });
    log('info', `lead agent set: ${name}`);
    return { ok: true, leadCommand };
  });
  ipcMain.handle('agents:copyTemplate', () => {
    clipboard.writeText(AGENT_TEMPLATE);
    return true;
  });
  ipcMain.handle('agents:openFolder', async () => {
    // agents가 폴더가 아니면(없음·같은 이름의 파일) 그 파일을 실행하지 않도록 ~/.claude를 연다
    const dir = isDirectory(agentsDir()) ? agentsDir() : claudeHomeDir();
    const r = await shell.openPath(dir);
    if (r) log('warn', 'agents folder open failed');
    return !r;
  });
  ipcMain.handle('agents:leadCommand', () => settings.get().leadCommand);

  // 업데이트 확인(앱 정보). 상태는 main이 갖고 update:state로 보낸다. 단계 목록은 main이 다시 검사한다
  ipcMain.handle('update:state', () => updates.state());
  ipcMain.handle('update:check', () => updates.check());
  ipcMain.handle('update:sessionCount', async () => {
    // psmux를 찾지 못하면 열린 세션도 없다(번역된 오류 문구로 판단하지 않는다)
    if (!(await resolvePsmux(settings.get().psmuxPath))) return { ok: true, count: 0 };
    const r = await listPsmuxSessions();
    return { ok: r.ok, count: r.sessions.length };
  });
  ipcMain.handle('update:start', (_e, steps: unknown) => updates.start(steps));
  ipcMain.on('update:stop', () => updates.stop());
  // 주소는 고정값(응답의 html_url 등 외부 값을 열지 않는다). renderer는 행 id만 보낸다
  ipcMain.handle('update:openRelease', async (_e, id: unknown) => {
    const url = releasePageUrl(id);
    if (!url) {
      log('warn', 'update: release page refused (unknown id)');
      return false;
    }
    try {
      await shell.openExternal(url);
      log('info', `update: release page opened (${typeof id === 'string' ? id : 'app'})`);
      return true;
    } catch (e) {
      log('warn', `update: release page open failed: ${errMsg(e)}`);
      return false;
    }
  });
  // 터미널 링크 클릭(renderer에서 확인 후). 스킴 검증은 main에서
  ipcMain.handle('link:open', async (_e, url: unknown) => {
    const href = webUrl(url);
    if (!href) {
      // 주소 전체는 남기지 않는다(토큰이 섞일 수 있음). 스킴만
      const scheme = typeof url === 'string' ? (/^[a-z][a-z0-9+.-]{0,31}:/i.exec(url)?.[0] ?? 'unparsable') : typeof url;
      log('warn', `link: rejected url (scheme ${scheme})`);
      return false;
    }
    try {
      await shell.openExternal(href);
      log('info', 'link: opened');
      return true;
    } catch {
      // openExternal 오류 문구에 주소가 섞이지 않는다고 확신할 수 없어 고정 문구만
      log('warn', 'link: open failed');
      return false;
    }
  });
  // 히스토리 항목 메뉴(키·ID는 main에서 형식 검증)
  // 인덱스에 있는 대화의 키만 받는다(없는 키로 저장소가 불어나지 않게)
  const indexedKey = (key: unknown): boolean => typeof key === 'string' && indexer.items().some((i) => i.key === key);
  ipcMain.handle('history:rename', (_e, key: unknown, title: unknown) => {
    if (!indexedKey(key) || !historyMeta.rename(key, typeof title === 'string' ? title : '')) return false;
    publishHistory();
    return true;
  });
  // 이어가기 명령은 앱이 이어갈 때와 같은 리드 명령(에이전트 없이 연 대화는 claude)
  ipcMain.handle('history:copy', (_e, sid: unknown, what: unknown) => {
    if (!isSid(sid) || (what !== 'id' && what !== 'resume')) return false;
    let text = sid;
    if (what === 'resume') {
      const item = indexer.find(sid);
      text = resumeCommand(uiStore.isPlainSession(sid) ? PLAIN_LEAD_COMMAND : settings.get().leadCommand, sid, item?.cwd ?? null);
    }
    clipboard.writeText(text);
    log('info', `history: copied ${what} for ${sid.slice(0, 8)}`);
    return true;
  });
  ipcMain.handle('history:searchContent', (_e, q: unknown) =>
    (isStr(q, CONTENT_QUERY_MAX) && q.trim().length >= CONTENT_QUERY_MIN ? runContentSearch(q) : { ok: false, cancelled: false, hits: [] } satisfies ContentSearchResultDto));
  ipcMain.on('history:cancelSearch', () => { if (contentToken) contentToken.cancelled = true; });
  ipcMain.handle('history:archive', (_e, key: unknown, archived: unknown) => {
    if (!indexedKey(key) || !historyMeta.setArchived(key, archived)) return false;
    publishHistory();
    return true;
  });
  ipcMain.handle('history:trashPreview', (_e, sid: unknown): Promise<TrashPreviewDto> | TrashPreviewDto =>
    (isSid(sid) ? trashPreview(sid) : { ok: false, extra: 0, folders: 0, error: tr('ipc.badSessionId') }));
  ipcMain.handle('history:trash', (_e, sid: unknown): Promise<TrashResultDto> | TrashResultDto =>
    (isSid(sid) ? trashConversation(sid) : { ok: false, moved: 0, failed: 0, error: tr('ipc.badSessionId') }));
  ipcMain.handle('history:trashGroupPreview', (_e, ids: unknown): Promise<TrashPreviewDto> | TrashPreviewDto =>
    (isSidList(ids) ? trashGroupPreview(uniqSids(ids)) : { ok: false, extra: 0, folders: 0, error: tr('ipc.badSessionId') }));
  ipcMain.handle('history:trashGroup', (_e, ids: unknown): Promise<TrashResultDto> | TrashResultDto =>
    (isSidList(ids) ? trashGroup(uniqSids(ids)) : { ok: false, moved: 0, failed: 0, error: tr('ipc.badSessionId') }));
  // 세션 끊기: 렌더러는 대화 ID(+ 강제 종료 확인 여부)만 보낸다(psmux 세션 이름·pid는 main이 실행 목록에서 찾음)
  ipcMain.handle('history:terminate', (_e, sid: unknown, force: unknown): Promise<HistoryStopDto> | HistoryStopDto =>
    (isSid(sid) ? stopDetached(sid, force === true) : { ok: false, error: tr('ipc.badSessionId') }));
  // 탭 없는 앱 세션: 다시 연결(새 탭)·끊기(종료 요청 없이 kill-session). 이름은 앱 세션 형식만 받는다
  ipcMain.handle('session:attach', (_e, name: unknown): Promise<OpenResult> | OpenResult =>
    (isStr(name, 200) && isAppSessionName(name) ? attachSession(name) : { ok: false, error: tr('ipc.badSessionId') }));
  ipcMain.handle('session:stopDetached', (_e, name: unknown): Promise<HistoryStopDto> | HistoryStopDto =>
    (isStr(name, 200) && isAppSessionName(name) ? stopOrphan(name) : { ok: false, error: tr('ipc.badSessionId') }));
  ipcMain.handle('psmux:sessions', () => listPsmuxSessions());
  ipcMain.handle('psmux:open', async (_e, name: unknown) => {
    if (!isStr(name, 200) || !isAppSessionName(name)) return { ok: false, error: tr('ipc.appSessionOnly') };
    const existing = tabs.get(name);
    if (existing) return existingTabResult(existing.tabId);
    if (updates.sessionsLocked) return { ok: false, error: updateBusyError() };
    const psmux = await resolvePsmux(settings.get().psmuxPath);
    // 없는 이름으로 연결하면 psmux가 새 세션을 만든다 → 먼저 확인
    if (!psmux || !(await hasSession(psmux, name))) return { ok: false, error: tr('ipc.sessionGone', { name }) };
    return attachSession(name);
  });
  ipcMain.handle('app:openLogs', async (): Promise<OpenLogsResultDto> => {
    const dir = join(dataDir, 'logs');
    try {
      const r = await shell.openPath(dir);
      if (!r) return { ok: true, path: dir };
      log('warn', `log folder open failed: ${r}`);
    } catch (e) {
      log('warn', `log folder open failed: ${errMsg(e)}`);
    }
    return { ok: false, path: dir };
  });
  ipcMain.handle('app:exportDiagnostics', async (e: IpcMainInvokeEvent): Promise<ExportDiagnosticsResultDto> => {
    try {
      const w = BrowserWindow.fromWebContents(e.sender);
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
      const opts = { title: tr('dialog.exportDiagnostics'), defaultPath: `rich-psmux-diagnostics-${stamp}.txt`, filters: [{ name: tr('dialog.textFiles'), extensions: ['txt'] }] };
      const r = await (w ? dialog.showSaveDialog(w, opts) : dialog.showSaveDialog(opts));
      if (r.canceled || !r.filePath) return { ok: false, canceled: true };
      const logs = join(dataDir, 'logs');
      const header = [`Rich psmux ${app.getVersion()}`, `Electron ${process.versions.electron}, Chromium ${process.versions.chrome}`, `OS ${release()} ${process.arch}`, `exported ${new Date().toISOString()}`];
      const tails: { name: string; text: string | null }[] = [];
      // 아직 쓰지 않은 줄까지 넣는다(로그 쓰기는 비동기). 디스크가 멈춰 다 쓰지 못했으면 머리에 한 줄로 알린다
      if (!(await flushLog())) header.push('note: app.log tail may be incomplete (log writes still pending)');
      for (const name of ['app.1.log', 'app.log']) tails.push({ name, text: await readTail(join(logs, name), DIAG_LOG_TAIL_BYTES) });
      const text = diagnosticsText(header, listCrashDumps(join(dataDir, 'Crashpad', 'reports')), tails, homedir());
      await writeFile(r.filePath, text, 'utf8');
      log('info', `diagnostics exported (${Buffer.byteLength(text)} bytes)`);
      return { ok: true, canceled: false };
    } catch (err) {
      log('warn', `diagnostics export failed: ${errCode(err)}`);
      return { ok: false, canceled: false };
    }
  });
  ipcMain.on('app:notify', (_e: IpcMainEvent, tabId: unknown, pane: unknown, title: unknown, body: unknown) => {
    if (tabOf(tabId) && isPane(pane) && isStr(title, 300) && isStr(body, 300)) showAgentNotice(tabId as string, pane, title, body);
  });
  ipcMain.handle('app:info', () => ({ version: app.getVersion(), electron: process.versions.electron, chrome: process.versions.chrome }));
  ipcMain.handle('history:open', async (_e, sid: unknown, force: unknown) => {
    if (!isSid(sid)) return { ok: false, error: tr('ipc.badSessionId') };
    const key = sid.toLowerCase();
    const cur = opening.get(key);
    if (cur) return cur;
    const p = openHistory(sid, force === true).finally(() => opening.delete(key));
    opening.set(key, p);
    return p;
  });
  ipcMain.on('history:refresh', () => {
    if (history.status === 'error') {
      history = { status: 'loading', items: [] };
      send('history:update', history);
    }
    void indexer.scanAll().then(() => { if (indexer.ready) publishHistory(); });
  });
  ipcMain.handle('tab:detach', async (_e, tabId: unknown) => {
    const t = tabOf(tabId);
    return t ? closeTab(t, false) : false;
  });
  ipcMain.handle('tab:terminate', async (_e, tabId: unknown) => {
    const t = tabOf(tabId);
    return t ? closeTab(t, true) : false;
  });
  ipcMain.on('ui:collapsed', (_e: IpcMainEvent, keys: unknown) => uiStore.setCollapsed(keys));
  ipcMain.on('ui:sidebar', (_e: IpcMainEvent, v: unknown) => uiStore.setSidebarCollapsed(v));
  ipcMain.on('ui:sidebarWidth', (_e: IpcMainEvent, v: unknown) => uiStore.setSidebarWidth(v));
  ipcMain.on('ui:filter', (_e: IpcMainEvent, v: unknown) => uiStore.setHistoryFilter(v));
  ipcMain.on('ui:tab', (_e: IpcMainEvent, session: unknown, ui: unknown) => { if (typeof session === 'string' && tabs.has(session)) uiStore.setTab(session, ui); });
  ipcMain.handle('dialog:pickFolder', async (e: IpcMainInvokeEvent) => {
    const w = BrowserWindow.fromWebContents(e.sender);
    const r = await dialog.showOpenDialog(w!, { title: tr('dialog.pickProject'), properties: ['openDirectory'] });
    return r.canceled ? null : r.filePaths[0] ?? null;
  });
  // 이미지·파일 첨부 버튼(여러 개 선택)
  ipcMain.handle('dialog:pickFiles', async (e: IpcMainInvokeEvent, kind: unknown) => {
    if (AUTO.pickFiles) return AUTO.pickFiles.split('|').filter(Boolean);
    const w = BrowserWindow.fromWebContents(e.sender);
    const image = kind === 'image';
    const r = await dialog.showOpenDialog(w!, {
      title: tr(image ? 'dialog.attachImages' : 'dialog.attachFiles'), properties: ['openFile', 'multiSelections'],
      filters: image ? [{ name: tr('dialog.images'), extensions: IMAGE_EXTS }, { name: tr('dialog.allFiles'), extensions: ['*'] }] : [{ name: tr('dialog.allFiles'), extensions: ['*'] }],
    });
    return r.canceled ? [] : r.filePaths;
  });
  // 폴더 추가(/add-dir)
  ipcMain.handle('dialog:pickAddDir', async (e: IpcMainInvokeEvent) => {
    if (AUTO.pickDir) return AUTO.pickDir;
    const w = BrowserWindow.fromWebContents(e.sender);
    const r = await dialog.showOpenDialog(w!, { title: tr('dialog.addDir'), properties: ['openDirectory'] });
    return r.canceled ? null : r.filePaths[0] ?? null;
  });
  // Ctrl+V 이미지: 시스템 클립보드 이미지를 PNG(무손실)로 앱 데이터 clips에 저장
  ipcMain.handle('clip:saveImage', async () => {
    try {
      // PNG는 바이트 그대로(픽셀 동일), JPEG(image/jpeg 또는 Windows 'JFIF' 원시 형식)만 있으면 nativeImage로 PNG 변환
      const items = await clipboard.read();
      const src = pickClipImage(items.map((i) => i.types));
      if (!src) {
        const types = [...new Set(items.flatMap((i) => i.types))];
        const anyImage = types.some((t) => t.startsWith('image/'));
        log('warn', `clip image: ${anyImage ? 'unsupported format' : 'no image'} [${types.join(', ').slice(0, 300)}]`);
        return anyImage ? { ok: false, error: tr('clip.unsupported') } : { ok: false, error: tr('clip.none'), noImage: true };
      }
      const blob = (await items[src.index].getType(src.type)) as Blob;
      if (blob.size > MAX_CLIP_BYTES) {
        log('warn', `clip image too large: ${blob.size} bytes (${src.type})`);
        return { ok: false, error: tr('clip.tooLarge', { mb: MAX_CLIP_BYTES / 1024 / 1024 }) };
      }
      let buf: Buffer = Buffer.from(await blob.arrayBuffer());
      if (!src.png) {
        const img = nativeImage.createFromBuffer(buf);
        buf = img.isEmpty() ? Buffer.alloc(0) : img.toPNG();
      }
      if (!buf.length) {
        log('warn', `clip image: could not decode ${src.type} (${blob.size} bytes)`);
        return { ok: false, error: tr('clip.unreadable') };
      }
      return { ok: true, path: saveClipPng(dataDir, buf) };
    } catch (e) {
      log('error', `clip image save failed: ${errMsg(e)}`);
      return { ok: false, error: tr('clip.saveFailedErr', { err: errMsg(e) }) };
    }
  });
  ipcMain.handle('session:new', async (_e, folder: unknown, plain: unknown) => (isStr(folder, 1000) ? newSession(folder, undefined, plain === true) : { ok: false, error: tr('ipc.badFolder') }));
  ipcMain.handle('pane:input', async (_e, tabId: unknown, pane: unknown, text: unknown) => {
    const t = tabOf(tabId);
    return !!t && isPane(pane) && isStr(text) ? t.sendInput(pane, text) : false;
  });
  ipcMain.handle('pane:type', async (_e, tabId: unknown, pane: unknown, text: unknown) => {
    const t = tabOf(tabId);
    return !!t && isPane(pane) && isStr(text, 20000) ? t.typeText(pane, text) : false;
  });
  ipcMain.on('pane:keys', (_e: IpcMainEvent, tabId: unknown, pane: unknown, data: unknown) => {
    const t = tabOf(tabId);
    if (t && isPane(pane) && isStr(data, 20000)) void t.sendKeys(pane, data);
  });
  ipcMain.on('pane:resize', (_e: IpcMainEvent, tabId: unknown, pane: unknown, cols: unknown, rows: unknown) => {
    const t = tabOf(tabId);
    if (t && isPane(pane) && isInt(cols) && isInt(rows)) void t.resizePane(pane, cols, rows);
  });
  ipcMain.on('pane:resync', (_e: IpcMainEvent, tabId: unknown, pane: unknown) => {
    const t = tabOf(tabId);
    if (t && isPane(pane)) void t.resync(pane);
  });
  ipcMain.on('tab:reconnect', (_e: IpcMainEvent, tabId: unknown) => tabOf(tabId)?.reconnectNow());
  if (addon) {
    ipcMain.on('activity:subscribe', (_e: IpcMainEvent, tabId: unknown, on: unknown) => {
      const t = tabOf(tabId);
      if (t && typeof on === 'boolean') feeds.get(t)?.subscribe(on);
    });
    ipcMain.handle('pane:capture', async (_e, tabId: unknown, pane: unknown) => {
      const t = tabOf(tabId);
      return t && isPane(pane) ? t.captureText(pane) : null;
    });
    // 실행당 한 줄: 추가 기능 코드는 window.ctd를 직접 부를 수 있어 렌더러 쪽 mount당 한 번(mountHost)은 경계가 아니다.
    // 첫 알림이 이미 모든 탭을 이번 실행 동안 카드로 바꾸므로 그 뒤 알림은 버린다
    let failLogged = false;
    ipcMain.on('addon:failed', (_e: IpcMainEvent, message: unknown) => {
      if (failLogged) return;
      failLogged = true;
      log('error', addonFailLine(addon.manifest.id, message));
    });
  }
  ipcMain.handle('pane:info', (_e, tabId: unknown, pane: unknown) => {
    const t = tabOf(tabId);
    return t && isPane(pane) ? t.paneInfo(pane) : null;
  });
  ipcMain.handle('lead:restart', async (_e, tabId: unknown, resume: unknown) => {
    const t = tabOf(tabId);
    if (!t || typeof resume !== 'boolean') return false;
    // 기존 세션에 붙은 탭은 statusLine 명령을 갖고 있지 않으므로 새 탭과 같은 방식으로 누를 때 구한다
    const statusLine = AUTO.leadCommand ? null : (await leadScriptCommands(true)).statusLine;
    return t.restartLead(resume, statusLine);
  });
  ipcMain.handle('pane:stop', async (e: IpcMainInvokeEvent, tabId: unknown, pane: unknown, name: unknown) => {
    const t = tabOf(tabId);
    if (!t || !isPane(pane) || !isStr(name, 200)) return false;
    const w = BrowserWindow.fromWebContents(e.sender);
    const r = await dialog.showMessageBox(w!, {
      // 메뉴·상태 문구는 현재 UI 언어
      type: 'question', buttons: [tr('stopMate.confirm'), tr('common.cancel')], defaultId: 1, cancelId: 1,
      title: tr('card.stopMate'), message: tr('stopMate.message', { name }),
      detail: tr('stopMate.detail'),
    });
    return r.response === 0 ? t.requestStop(pane) : false;
  });
}

/** 창 배경(첫 그리기·크기 조절 때 보이는 색): 테마의 bg.app. */
function windowBackground(): string {
  return nativeTheme.shouldUseDarkColors ? '#0D1117' : '#FBFBF9';
}

/** 앱이 그리는 제목줄 높이(px). 렌더러 .titlebar와 같아야 한다. */
const TITLE_BAR_H = 32;

/** 제목줄 오버레이(최소화·최대화·닫기) 색: 배경 bg.sidebar, 기호 text.primary. */
function titleBarOverlay(): { color: string; symbolColor: string; height: number } {
  const dark = nativeTheme.shouldUseDarkColors;
  return { color: dark ? '#010409' : '#F5F4EF', symbolColor: dark ? '#E6EDF3' : '#1F2328', height: TITLE_BAR_H };
}

/** 테마가 바뀌면(설정·OS) 창 배경과 제목줄 버튼 색을 함께 맞춘다. */
function applyWindowTheme(): void {
  if (!win || win.isDestroyed()) return;
  win.setBackgroundColor(windowBackground());
  win.setTitleBarOverlay(titleBarOverlay());
}

/** 창 아이콘 경로(설치본은 asarUnpack 사본: Windows 아이콘 로더는 asar 안을 읽지 못함). */
const appIcon = asarUnpackedPath(join(__dirname, '..', 'assets', 'app.ico'));

function createWindow(): void {
  win = new BrowserWindow({
    // 최소 내용 폭 1028 = 사이드바 240 + 그리드 padding 24 + 경계선 12 + (카드 360 + 세로 스크롤바 16)×2: 레이아웃 4(50%)에서
    // 팀원 열에 스크롤바가 생겨도 팀원 카드 ≥ 360(실측: 1021 → 357, 1028 → 361)
    // 크기·최소 크기는 창 테두리를 뺀 내용 영역 기준(useContentSize). 테두리 포함 기준이면 위 계산보다 좁아짐
    // 최소 높이 676 = 앱 영역 644 + 앱이 그리는 제목줄 32(제목줄이 내용 영역 안으로 들어옴). 644: 사무실 보기 무대 ≥ 400(pixel minSceneHeight)
    // dpr 1·글꼴 13·입력 막대 켬: 사무실 영역 = 644 − 탭 바 36 = 608, 하단 영역 최소 = 머리줄·카드 테두리·여백·입력 막대 115 + 터미널 5줄×18 = 205
    // → 무대 403(640이면 399). +4는 다른 배율·글꼴의 소수점 줄 높이 여유
    width: 1600, height: 1000, minWidth: 1028, minHeight: 644 + TITLE_BAR_H, useContentSize: true,
    title: 'Rich psmux',
    // 제목줄은 렌더러가 그린다(왼쪽 logo1 + 제목). 최소화·최대화·닫기는 Windows 기본 오버레이(Windows 전용 기능)
    titleBarStyle: 'hidden',
    titleBarOverlay: titleBarOverlay(),
    // 창·작업표시줄 아이콘(logo2.ico). 설치본은 exe 아이콘과 같지만, 개발 실행(electron.exe)에서도 같게 보이도록 지정
    ...(existsSync(appIcon) ? { icon: appIcon } : {}),
    backgroundColor: windowBackground(),
    webPreferences: {
      preload: join(__dirname, '..', 'preload', 'index.js'),
      contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false,
    },
  });
  win.removeMenu();
  // 테마가 '시스템'일 때 OS 설정이 바뀌면 창 배경·제목줄 버튼 색도 맞춘다
  nativeTheme.on('updated', () => applyWindowTheme());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.on('render-process-gone', (_e, d) => {
    log('error', `renderer gone: ${d.reason} (exitCode ${d.exitCode})`);
    stopActivity();
  });
  // 렌더러가 멈췄는지(창 "응답 없음"이 main인지 렌더러인지 구분용)
  win.on('unresponsive', () => log('warn', 'window unresponsive (renderer not responding)'));
  win.on('responsive', () => log('info', 'window responsive again'));
  // 창은 만들 때 바로 보이고(show 기본값 true) 첫 그리기 전에는 backgroundColor 한 색만 보인다.
  // 실측: 렌더러는 멈추지 않았는데 복원 중 main이 멈춘 동안 첫 그리기가 +5.2초까지 늦었다(main 스레드가 창 표시에 관여) → 복원은 첫 그리기 뒤에
  const w = win;
  firstPaint = new Promise<void>((res) => {
    w.once('ready-to-show', () => {
      log('info', `startup: window ready-to-show +${sinceReady()} ms since app ready`);
      res();
    });
    setTimeout(res, FIRST_PAINT_WAIT_MS).unref();
  });
  win.webContents.once('did-finish-load', () => log('info', `startup: renderer loaded +${sinceReady()} ms since app ready`));
  win.webContents.on('console-message', (e) => {
    if (e.level === 'error' || e.level === 'warning') log(e.level === 'error' ? 'error' : 'warn', `[renderer] ${e.message.slice(0, 500)}`);
  });
  void win.loadFile(join(__dirname, '..', 'renderer', 'index.html'));
  // 히스토리 인덱스: 창과 별개로 시작(첫 스캔이 끝나면 목록을 보냄)
  indexer.on('update', () => publishHistory());
  indexer.on('error', (msg: string) => {
    if (indexer.ready) return;
    history = { status: 'error', items: [], error: msg };
    send('history:update', history);
  });
  void indexer.start();
  setInterval(() => void refreshRunning(), RUNNING_POLL_MS);
  setInterval(() => void refreshDetached(), DETACHED_POLL_MS);
  // 알림 때 켠 작업 표시줄 깜박임은 창이 활성이 되면 끈다
  win.on('focus', () => win?.flashFrame(false));
  win.on('closed', () => {
    win = null;
    stopActivity();
  });
  // Windows 종료·로그오프는 will-quit을 건너뛴다: 비정상 종료로 기록되지 않게 여기서도 표지를 지운다
  win.on('session-end', () => {
    if (!markerCleared) clearRunMarker(RUN_MARKER, process.pid);
    flushLogSync();
  });
  if (AUTO.folder) win.webContents.once('did-finish-load', () => void runAuto());
}

async function runAuto(): Promise<void> {
  log('info', `[auto] start session in ${AUTO.folder}`);
  const r = await newSession(AUTO.folder!);
  if (!r.ok || !r.tab) {
    log('error', `[auto] failed: ${r.error}`);
    return;
  }
  send('tab:state', r.tab);
  const t = tabs.get(r.tab.tabId)!;
  // 검증 자동화: 이번 실행이 만든 세션만 정리 대상으로 기록
  autoTabs.add(t.tabId);
  if (AUTO.prompt) {
    // CEO 입력창이 준비될 때까지 기다린 뒤 입력창 경로(sendInput)로 1회 전송
    setTimeout(() => {
      const lead = t.state().leadPaneId;
      if (lead) void t.sendInput(lead, AUTO.prompt!).then((ok) => log('info', `[auto] prompt sent ok=${ok}`));
    }, Number(devEnv.CTD_AUTOPROMPT_DELAY_MS ?? 25000));
  }
  if (AUTO.shot) {
    setTimeout(async () => {
      try {
        const img = await win!.webContents.capturePage();
        writeFileSync(AUTO.shot!, img.toPNG());
        log('info', `[auto] screenshot saved ${AUTO.shot}`);
        writeFileSync(AUTO.shot!.replace(/\.png$/i, '.state.json'), JSON.stringify(t.state(), null, 2));
      } catch (e) {
        log('error', `[auto] screenshot failed: ${errMsg(e)}`);
      }
      if (AUTO.quit) app.quit();
    }, AUTO.shotDelayMs);
  }
}

/**
 * 기동 직후 LAG_PROBE_MS 동안 main 이벤트 루프 멈춤을 잰다. 타이머가 LAG_WARN_MS 넘게 늦으면 경고 1줄, 끝나면 요약 1줄.
 * 그 뒤에는 LAG_IDLE_TICK_MS 간격으로 계속 재고, LAG_REPORT_MS 넘는 멈춤은 메모리·프로세스 요약과 함께 경고(LAG_REPORT_GAP_MS에 최대 1줄).
 * 시스템 절전 중의 시간은 멈춤으로 세지 않는다. main 밖 멈춤 감시(startHangWatch)는 이보다 먼저, 잠금을 얻을 때 따로 시작한다.
 * 창 "응답 없음"이 main 스레드 멈춤(동기 작업·프로세스 생성)인지 단순 대기인지 로그로 구분하려는 진단.
 */
function startLagProbe(): void {
  let last = Date.now();
  let max = 0;
  let stalls = 0;
  let startup = true;
  let reportedAt = 0;
  let tick = LAG_TICK_MS;
  let asleep = false;
  powerMonitor.on('suspend', () => (asleep = true));
  powerMonitor.on('resume', () => {
    asleep = false;
    last = Date.now();
  });
  const probe = (): void => {
    const now = Date.now();
    const lag = now - last - tick;
    last = now;
    if (asleep) return;
    if (!startup) {
      if (!lagReportDue(lag, now, reportedAt)) return;
      reportedAt = now;
      log('warn', `main event loop blocked ~${lag} ms (${memSummary(process.memoryUsage())}; ${metricsSummary(app.getAppMetrics())})`);
      return;
    }
    max = Math.max(max, lag);
    if (lag > LAG_WARN_MS) {
      stalls++;
      log('warn', `startup: main event loop blocked ~${lag} ms (+${sinceReady()} ms since app ready)`);
    }
  };
  const fast = setInterval(probe, tick).unref();
  setTimeout(() => {
    startup = false;
    log('info', `startup: main loop probe done (max lag ${max} ms, ${stalls} stall(s) > ${LAG_WARN_MS} ms in ${LAG_PROBE_MS / 1000} s)`);
    clearInterval(fast);
    tick = LAG_IDLE_TICK_MS;
    last = Date.now();
    setInterval(probe, tick).unref();
  }, LAG_PROBE_MS).unref();
}

/**
 * 단일 실행 잠금. 못 얻으면 이전 실행이 끝나 가는 중일 수 있어(창이 사라진 뒤에도 프로세스가 몇 초 남음) LOCK_WAIT_MS까지 다시 시도한다.
 * ready 전에 동기로 기다린다(창이 없어 화면 영향 없음, 기다리는 사이 ready 처리가 먼저 돌지 않음).
 * 이전 실행이 정상이면 시도마다 second-instance를 받으므로 재시도에는 lockRetry 표시를 붙인다.
 * 정상인 실행은 <앱 데이터>/lock-ack-<이 실행의 pid>를 써서 답하고, 그 답을 보면 기다리지 않고 바로 끝낸다.
 * 기동·종료 중인 실행은 busy로 답한다: 끝까지 기다리되, 못 얻어도 "응답 없음" 안내는 띄우지 않는다.
 */
function acquireSingleInstanceLock(): 'locked' | 'refused' | 'noAnswer' {
  const pid = process.pid;
  // 같은 pid였던 예전 실행의 확인이 남아 있으면 지운다. 못 지우면 확인을 믿지 않고 예전처럼 재시도 끝까지 기다린다
  const ackCleared = clearLockAcks(dataDir, pid);
  if (app.requestSingleInstanceLock({ pid })) return 'locked';
  const t0 = Date.now();
  const who = `argv ${argvSummary(process.argv, homedir())}, ppid ${process.ppid}`;
  let waited: number | null = null;
  let acked = false;
  let busyAt: number | null = null;
  let retried = false;
  const ackSeen = ackCleared ? lockAckReader(dataDir, pid) : () => null;
  // 실패한 요청 뒤에도 잠금을 가진 것으로 보이면 Electron 동작이 예상과 다른 것: 다시 시도하지 않고 예전처럼 끝낸다(두 실행 방지)
  if (!app.hasSingleInstanceLock()) {
    try {
      const cell = new Int32Array(new SharedArrayBuffer(4));
      waited = retryLock((n) => app.requestSingleInstanceLock({ lockRetry: n, pid }), (ms) => void Atomics.wait(cell, 0, 0, ms), Date.now, LOCK_RETRY_MS, LOCK_WAIT_MS, () => {
        const a = ackSeen();
        if (a === 'busy') busyAt = Date.now();
        return (acked = a === 'ok');
      });
      retried = true;
    } catch (e) {
      log('warn', `startup: single-instance lock retry failed: ${errCode(e)}`);
    }
  }
  if (waited !== null) {
    log('info', `startup: single-instance lock obtained after ${waited} ms (the previous instance exited; ${who})`);
    return 'locked';
  }
  // 대기 끝 무렵까지 busy 답이 이어졌을 때만 응답 중으로 본다(처음 몇 번 답한 뒤 멈춘 앱은 안내)
  const busy = busyFresh(busyAt, Date.now());
  const noAnswer = lockNoAnswer(retried, ackCleared, acked || busy);
  clearLockAcks(dataDir, pid);
  // 로거는 모듈 맨 위에서 이미 준비됨. 이 줄이 없으면 잠금을 못 얻은 실행은 'logger ready' 뒤 아무 기록 없이 끝난다
  log('info', `startup: single-instance lock is held by a running instance; ${acked ? 'it answered' : busy ? 'it answered busy (starting or quitting)' : noAnswer ? 'no answer, showing a notice before quitting' : 'gave up'} after ${Date.now() - t0} ms, this launch quits (${who})`);
  return noAnswer ? 'noAnswer' : 'refused';
}

const ackLaunch = lockAckWriter(dataDir);
app.on('second-instance', (_e, argv, cwd, data) => {
  const d = data as { lockRetry?: unknown; pid?: unknown } | null;
  // 창이 떠 있고 종료 중이 아닐 때만 받았다고 답한다. 기동·종료 중(LOCK_BUSY_MAX_MS 안)이면 busy로 답해 거절된 실행은 잠금을
  // 계속 다시 시도하고, 끝내 못 얻어도 "응답 없음" 안내를 띄우지 않는다. 그보다 오래면 답하지 않는다(창 없이 멈춘 기동 등)
  const answer = lockAnswer(!!win, process.uptime() * 1000, quitting ? Date.now() - quitAt : null);
  if (answer) ackLaunch(d?.pid, answer === 'busy');
  // 잠금 재시도가 보낸 반복 알림: 첫 알림에서 이미 기록하고 창을 앞으로 가져왔다
  if (d?.lockRetry) return;
  log('info', `second-instance: another launch was refused by the single-instance lock; focusing the window (argv ${argvSummary(argv, homedir())}, cwd ${argvSummary([cwd], homedir())})`);
  win?.focus();
});
if (lockResult === 'refused') {
  app.quit();
} else if (lockResult === 'noAnswer') {
  // 실행 중인 앱이 응답하지 않음: 알리기만 하고 끝낸다(아무것도 끝내지 않음). 언어·대화 상자는 ready 뒤에야 믿을 수 있다
  void app.whenReady().then(() => {
    setLang(effectiveLang());
    return dialog.showMessageBox({ type: 'warning', title: 'Rich psmux', message: tr('launch.noAnswer'), detail: tr('launch.noAnswer.detail'), buttons: [tr('common.close')], noLink: true });
  }).catch((e: unknown) => log('warn', `startup: no-answer notice failed: ${errMsg(e)}`)).finally(() => app.quit());
} else {
  // main 멈춤 감시는 ready를 기다리지 않고 잠금을 얻은 즉시(기동 중 멈춤도 기록). 실패는 startHangWatch가 기록만 하고 기동을 막지 않는다
  setInterval(startHangWatch(), HANG_BEAT_MS).unref();
  // 이전 실행들이 남긴 확인 파일 정리(창이 뜨기 전이라 아직 이 앱이 쓴 확인은 없다)
  clearLockAcks(dataDir);
  // 네이티브 크래시 덤프는 <앱 데이터>/Crashpad에만 남긴다(업로드·전송 없음: submitURL 없음, uploadToServer false).
  // ready 전에 시작해야 한다. 잠금을 얻은 뒤에 해서, 곧 끝날 두 번째 실행이 실행 중인 앱의 덤프를 지우지 않게 한다
  try {
    const crashDir = join(dataDir, 'Crashpad');
    pruneCrashDumps(join(crashDir, 'reports'), CRASH_DUMPS_KEEP);
    app.setPath('crashDumps', crashDir);
    crashReporter.start({ uploadToServer: false });
  } catch (e) {
    log('warn', `crash reporter start failed: ${errMsg(e)}`);
  }
  app.on('child-process-gone', (_e, d) => {
    log(d.reason === 'clean-exit' ? 'info' : 'warn', `child process gone: type=${d.type} reason=${d.reason} exitCode=${d.exitCode} name=${d.name ?? '-'}`);
  });
  void app.whenReady().then(() => {
    readyAt = Date.now();
    log('info', `startup: app ready at process uptime ${Math.round(process.uptime() * 1000)} ms`);
    noteRunStart(RUN_MARKER, process.pid, app.getVersion(), new Date(Date.now() - process.uptime() * 1000));
    // 정상 종료 경로. 잠금을 못 얻은 실행이 실행 중인 앱의 표지를 지우지 않게 ready 뒤에만 건다.
    // 외부 강제 종료는 여기 오지 않아 다음 실행에서 경고가 남는다(OS 종료·로그오프는 창의 session-end에서 지움)
    // before-quit에서 이미 지웠으면 다시 읽고 지우지 않는다(그 사이 잠금을 얻은 새 실행의 표지를 건드리지 않게)
    app.on('will-quit', () => { if (!markerCleared) clearRunMarker(RUN_MARKER, process.pid); });
    startLagProbe();
    // 시스템 로케일은 ready 뒤에만 정확하다. IPC·창보다 먼저 정해 첫 메시지부터 이 언어로 만든다
    setLang(effectiveLang());
    log('info', `ui language: ${getLang()}${settings.get().language ? '' : ' (system)'}`);
    // Windows 알림이 설치본 바로 가기와 같은 앱으로 보이게. 설치본 값은 package.json build.appId와 반드시 같아야 한다
    // 개발·테스트 실행(설치본 아님)은 다른 ID: 같은 ID면 알림 클릭이 앱 경로 없는 electron.exe 활성화기로 가서 빈 Electron 창이 뜬다
    app.setAppUserModelId(app.isPackaged ? 'dev.local.rich-psmux' : 'dev.local.rich-psmux.dev');
    // Claude Code 2.1.329+ 팀원 칸 명령의 exec용 shim(세션을 열기 전에 준비, 앱 세션 PATH 맨 앞에 둔다)
    try {
      ensureExecShim(dataDir);
    } catch (e) {
      log('warn', `exec shim write failed: ${errMsg(e)}`);
    }
    void checkShimPolicy().catch((e) => log('warn', `exec shim policy check failed: ${errMsg(e)}`));
    if (addon) protocol.handle(ADDON_SCHEME, (req) => serveAddon(addon, req.url));
    registerIpc();
    cleanupClips(dataDir);
    createWindow();
    log('info', `startup: window created +${sinceReady()} ms since app ready`);
    refreshKeepAwake();
    // 설정이 꺼져 있으면 아무 호출도 하지 않는다(캐시 파일만 읽어 둠)
    updates.startup(settings.get().checkUpdatesOnStartup);
    log('info', `app ready (data=${dataDir}, sessionData=${app.getPath('sessionData')})`);
  });
}

let quitting = false;
/** 종료를 시작한 시각(quitting과 함께 정함, second-instance busy 답의 시간 제한). */
let quitAt = 0;
/** 검증 자동화(CTD_AUTOSTART_FOLDER)로 이번 실행이 만든 탭. */
const autoTabs = new Set<string>();
/** 업데이트 실행 중 종료: 현재 단계 프로세스를 끝내는 처리를 한 번만 한다. */
let updateQuitHandled = false;
/** 종료 정리를 이미 했는지(업데이트 실행 중 종료는 quitting만 먼저 켜고 정리는 다시 온 before-quit에서 한다). */
let quitCleaned = false;
/** before-quit에서 실행 표지를 지웠는지(will-quit·session-end는 다시 지우지 않는다). */
let markerCleared = false;
app.on('before-quit', (e) => {
  // 잠금을 못 얻은 실행은 아무것도 시작하지 않았다. 정리(특히 uiStore.flush)를 하면 실행 중인 앱의 화면 상태를 옛 값으로 덮어쓴다
  if (lockResult !== 'locked') return;
  // 업데이트 단계를 끝내는 동안에도 거절된 재실행에 busy로 답하게 먼저 켠다
  if (!quitting) {
    quitting = true;
    quitAt = Date.now();
  }
  if (updates.running && !updateQuitHandled) {
    // 숨은 winget·claude 자식 프로세스를 남기지 않게 중지와 같은 방식으로 끝낸 뒤(최대 수 초) 다시 종료
    updateQuitHandled = true;
    e.preventDefault();
    log('info', 'quit requested during update run; ending current step');
    void updates.shutdown().finally(() => app.quit());
    return;
  }
  if (quitCleaned) return;
  quitCleaned = true;
  keepAwake.release();
  if (contentToken) contentToken.cancelled = true;
  usage.stop();
  const autoList = [...tabs.values()].filter((t) => autoTabs.has(t.tabId));
  if (AUTO.killOnQuit && autoList.length) {
    // 세션을 끝내는 동안은 잠금을 쥐고 있는다(새 실행이 끝나 가는 세션을 복원하지 않게)
    indexer.stop();
    uiStore.flush();
    // 검증 자동화에서 이번 실행이 만든 ctd- 세션만 정리(복원한 세션은 분리만)
    // Claude가 팀 폴더 등을 스스로 정리하도록 /exit 후 잠시 기다렸다가 세션 종료
    e.preventDefault();
    for (const t of tabs.values()) if (!autoTabs.has(t.tabId)) t.detach();
    const all = autoList;
    void Promise.all(all.map((t) => { const l = t.state().leadPaneId; return l ? t.sendInput(l, '/exit') : Promise.resolve(false); }))
      .then(() => new Promise((r) => setTimeout(r, 6000)))
      .then(() => Promise.all(all.map((t) => t.kill())))
      .finally(() => app.quit());
    return;
  }
  // 연결부터 끊는다: 메모리 작업뿐(stdin 닫기 요청·타이머 정리, 파일·프로세스 대기 없음)이라 잠금을 놓기 전에 해도 멈추지 않고,
  // 잠금을 넘겨받은 새 실행과 같은 세션에 -CC 클라이언트 둘이 붙는 시간을 줄인다
  for (const t of tabs.values()) t.detach();
  // 히스토리 "세션 끊기…" 중이던 탭 없는 연결도 끊는다(-CC 프로세스가 남지 않게, 세션은 다음 실행 때 다시 보임)
  for (const j of stopping.values()) j.conn?.detach();
  // 아래 동기 파일 작업(화면 상태·히스토리 캐시 저장)이 느린 디스크에서 멈춰도 재실행이 바로 잠금을 얻어 창을 띄우게 지금 놓는다.
  // 표지를 먼저 지워 새 실행이 이 실행을 비정상 종료로 기록하지 않게 한다(새 실행이 쓴 표지는 pid가 달라 will-quit이 지우지 않음)
  clearRunMarker(RUN_MARKER, process.pid);
  markerCleared = true;
  app.releaseSingleInstanceLock();
  log('info', 'quit: single-instance lock released');
  if (AUTO.quitStallMs) {
    log('info', `quit: test stall ${AUTO.quitStallMs} ms (CTD_TEST_QUIT_STALL_MS)`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, AUTO.quitStallMs);
  }
  indexer.stop();
  uiStore.flush();
});
app.on('window-all-closed', () => app.quit());
// 로그 쓰기는 비동기라 종료 경로에서 남은 줄을 동기로 쓴다. 잠금을 못 얻은 실행도 거친다(ready 뒤에만 거는 will-quit과 따로)
// quit은 모든 will-quit 처리(실행 표지 지우기의 경고 줄 등) 뒤에 온다
app.on('will-quit', flushLogSync);
app.on('quit', flushLogSync);
process.on('exit', flushLogSync);
process.on('uncaughtException', (e) => {
  log('error', `uncaught: ${e.stack ?? e.message}`);
  flushLogSync();
});
process.on('unhandledRejection', (e) => log('error', `unhandled rejection: ${errMsg(e)}`));
