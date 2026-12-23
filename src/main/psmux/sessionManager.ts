// 탭 1개 = psmux 세션 1개의 수명 관리: 생성·연결·칸 추적(칸=창 분리)·크기 동기화·입력·재동기화·재연결.
// Electron에 의존하지 않는다(통합 테스트 스크립트에서도 그대로 사용).

import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { open, readFile, stat, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';

import { isPlainLeadCommand, pwshQuote } from '../../shared/agents';
import { msg, resolveMsg, tr, type Msg } from '../../shared/i18n';
import { SESSION_ID_RE } from '../../shared/ids';
import { leadCtxOf, parseCtxRecord, type CtxRecord } from '../../shared/usage';
import { appendLeadId, readSessionMeta, removeSessionFiles, sessionFiles, writeSessionMeta } from '../appData';
import { isShellCommand } from '../auth';
import { findLeadSessionId, findTeamConfig, leadSessionPids, readTeamConfig, scanTranscriptTeam, type TranscriptTeam } from '../claudeHome';
import { ControlClient, type CommandResult } from '../controlMode/client';
import { assertSafeToken, inputToCommands, isTypeableLine, literalCommands, splitSubmit, tokensToCommands, xtermDataToTokens } from '../controlMode/quote';
import { pidOwnAlive } from '../history/running';
import { errMsg, log, slowIoNote } from '../logger';
import { applyHookRecord, emptyHookState, parseHookLine, type HookRecord, type HookState } from '../teams/hookState';
import { fallbackLabel, leadNameFromCommand, resolveLabels, teamNameFor, type PaneLabel, type TeamConfig } from '../teams/paneMapper';
import { checkSession as checkSessionPresence, psmuxCli } from './cli';
import { cleanEnv, probeDir, unreachableMsg } from './env';
import { ensureExecShim, envPath, sessionPath } from './execShim';
import { OutputBatcher } from './outputBatcher';
import { clampSize, diffPanes, LIST_PANES_FORMAT, multilineModeFor, needsReapply, panesToBreak, parseListPanes, sharesWindowAsGuest, shellMatches, shellOptionPath, type PaneInfo } from './panes';
import { makeSessionName } from './sessionName';

/** 탭 연결 상태. */
export type TabStatus = 'starting' | 'connected' | 'reconnecting' | 'ended' | 'error';

/** 탭 용도: 일반 대화 / 로그인 전용. */
export type SessionPurpose = 'conversation' | 'login';

/** 렌더러로 보내는 칸 상태. */
export interface PaneView {
  paneId: string;
  windowId: string;
  cols: number;
  rows: number;
  label: PaneLabel;
  working: boolean;
  waiting: boolean;
  /** 승인 대기를 시작한 hook 시각. 대기 중이 아니면 null. */
  waitingAt: number | null;
  /** 마지막 차례 종료(Stop·StopFailure) hook 시각. 없으면 null. */
  doneAt: number | null;
}

/** 렌더러로 보내는 탭 상태. */
export interface TabState {
  tabId: string;
  session: string;
  folder: string;
  status: TabStatus;
  leadPaneId: string | null;
  /** 에이전트 없는 Claude만 탭(리드 명령이 `claude`뿐). 탭 툴팁·대화 재개 모드 기록용. */
  plain: boolean;
  teamName: string | null;
  panes: PaneView[];
  error?: string;
  hooksEnabled: boolean;
  /** 리드 칸에서 실행 중인 Claude Code 대화 ID(sessions/<pid>.json 기준, 모르면 null). */
  leadSessionId: string | null;
  /** -r 로 이어간 원래 대화 ID(새 대화면 null). */
  resumeSessionId: string | null;
  /** 리드 칸이 종료됨(세션은 살아 있음). 연결 끊김과 구분해 표시. */
  leadGone: boolean;
  /** 리드 칸은 살아 있고 리드 프로그램(Claude Code)만 끝나 셸로 돌아옴. 리드 카드의 다시 시작 칩 기준. */
  leadExited: boolean;
  /** 종료 요청 처리 중. */
  terminating: boolean;
  createdAt: number;
  /** 탭 용도(로그인 전용 탭이면 'login'). */
  purpose: SessionPurpose;
  /** 로그인 탭: 로그인 프로세스가 끝났는데 로그인이 확인되지 않음. */
  loginFailed: boolean;
  /** 리드 대화의 컨텍스트 창 사용률(0~100). 기록이 없거나 다른 대화의 기록이거나 리드가 돌고 있지 않으면 null. */
  leadCtx: number | null;
}

/** 세션 생성 옵션. */
export interface SessionOptions {
  psmux: string;
  folder: string;
  leadCommand: string;
  dataDir: string;
  /** hook 실행 명령 앞부분(예: "C:/node.exe" "C:/app/hookRecorder.js"). null이면 hook 미사용. */
  hookCommand: string | null;
  /** 사무실 보기 추가 기능이 있을 때만: hook에 PostToolUseFailure·PreCompact를 더 등록한다(새로 실행하는 리드부터). */
  activityHooks?: boolean;
  /** 사용량 statusLine 전체 명령(예: "C:/node.exe" "C:/app/statusLine.js" "C:/data/usage.json"). 없으면 statusLine 미지정. */
  statusLineCommand?: string | null;
  /** 기존 세션에 붙을 때 이름(없으면 새로 만듦). 이때 folder·leadCommand는 메타 값을 넘긴다. */
  attachName?: string;
  /** 새 세션에서 이어갈 대화 ID(리드 명령 뒤에 -r <id>). */
  resumeSessionId?: string;
  /** 셸 실행 파일(설정의 pwsh 경로). 새 세션이면 세션 default-shell로 지정한다(applyShell, 없으면 psmux 기본 셸). 기존 세션에 붙을 때는 리드 종료 판정(셸인지)에만 쓴다. 리드 명령은 pwsh 문법으로 입력된다. */
  shell?: string | null;
  /** 탭 용도. 'login'이면 리드 명령이 claude auth login(hook·statusLine 없음). 기본 'conversation'. */
  purpose?: SessionPurpose;
  /**
   * 방금 list-sessions로 있음을 확인한 세션(시작 복원). 첫 연결의 has-session을 건너뛴다(프로세스 1개 절약).
   * 그 사이 세션이 사라져도 `-CC attach -t`는 exit 1로 끝나고 세션을 만들지 않는다(client.ts 실측) → 연결 실패로 처리된다.
   */
  listed?: boolean;
}

/** 종료 요청 후 팀원 칸이 사라질 때까지 기다리는 최대 시간. */
const TERMINATE_WAIT_MS = 30000;
/** 카드 입력의 텍스트와 마지막 Enter(·End) 사이 간격: 작업 중인 Claude Code가 둘을 한 덩어리(붙여넣기)로 읽어 제출하지 않는 것 방지(실측). */
const SUBMIT_DELAY_MS = 150;

const WORKING_WINDOW_MS = 2500;
const QUIET_AFTER_RESIZE_MS = 1500;
/** 재연결 뒤 재동기화 전 무출력 대기(이 시간 동안 출력이 없으면 캡처) / 최대 대기 / 두 번째 재동기화까지 시간. */
const RESYNC_QUIET_MS = 300;
const RESYNC_QUIET_MAX_MS = 2000;
const RESYNC_AGAIN_MS = 1500;
const POLL_MS = 2000;
const TEAM_POLL_MS = 1500;
/** 매핑이 확정된 뒤(리드 sessionId 확인 + 모든 칸 이름 확정)의 팀 config 확인 간격. */
const TEAM_POLL_SETTLED_MS = 10000;
/** 창 분리 실패 시 재시도 상한. */
const MAX_PANE_OP_ATTEMPTS = 3;
/** dead 칸 정리 실패 시 재시도 간격(매 2초 무한 반복 방지). */
const DEAD_RETRY_MS = 30000;
/** 창 분리를 MAX_PANE_OP_ATTEMPTS번 실패한 칸을 다시 시도하는 간격(포기한 채면 리드 창에 남은 팀원 칸이 카드 크기를 끝내 못 받음). */
const BREAK_RETRY_MS = 30000;
/** 포기한 뒤의 느린 재시도 상한(약 5분). 넘으면 칸이 사라질 때까지 더 하지 않는다. */
const BREAK_RETRY_MAX = 10;
const HOOK_POLL_MS = 700;
/** captureText 시간 제한·돌려줄 최대 줄 수. */
const CAPTURE_TIMEOUT_MS = 2000;
const CAPTURE_MAX_LINES = 60;
/** hook 기록을 한 번에 이보다 많이 읽으면(복원 때 파일 전체 재생) 기록마다 남기지 않고 요약 한 줄만 로그에 남긴다. */
const HOOK_LOG_PER_RECORD_MAX = 20;
/** 칸이 생긴 뒤 이 시간 안에 죽으면 경고 로그(팀원 실행 실패가 앱 로그에 보이게, 정리 동작은 그대로). */
const QUICK_DEATH_MS = 15000;


/**
 * psmux 세션 하나를 관리한다.
 * 이벤트: 'state'(TabState), 'output'(pane, Buffer), 'resync'(pane, string), 'size'(pane, cols, rows),
 * 'hooks'({ rec, pane }[]: 칸을 찾은 hook 기록, 듣는 곳이 있을 때만)
 */
export class TabSession extends EventEmitter {
  readonly tabId: string;
  readonly session: string;
  private client: ControlClient | null = null;
  private status: TabStatus = 'starting';
  /** 사용자 안내(번역은 state()에서: 언어를 바꾸면 다시 보낸 상태에 새 언어로 들어간다). */
  private error: Msg | undefined;
  private panes = new Map<string, PaneInfo>();
  private desired = new Map<string, { cols: number; rows: number }>();
  private labels: Record<string, PaneLabel> = {};
  private labelCache: Record<string, PaneLabel> = {};
  private leadPaneId: string | null = null;
  private leadSessionId: string | null = null;
  /** 리드에서 본 대화 ID 전부(본 순서, 메타 leadSessionIds와 같음). /clear 뒤에도 지난 대화를 알아보는 데 쓴다. */
  private leadSessionIds: string[] = [];
  private teamName: string | null = null;
  private teamConfig: TeamConfig | null = null;
  /** 리드 대화 기록에서 이어 읽은 팀 이름(대화 ID별). */
  private transcriptTeam: { sid: string; scan: TranscriptTeam } | null = null;
  /** pollTeam 실행 중(겹침 방지). */
  private teamPolling = false;
  private lastOutput = new Map<string, number>();
  private quietUntil = new Map<string, number>();
  /** 칸별 마지막 출력 도착 시각(재동기화 전 무출력 대기용, quietUntil과 무관하게 항상 갱신). */
  private lastArrival = new Map<string, number>();
  /** 현재 연결이 준비된 시각(재연결 뒤 무출력 대기는 이 시각부터 센다). */
  private connectedAt = 0;
  /** 재연결 뒤 보정 재동기화 타이머(칸별). 다른 주기 타이머와 섞이지 않게 따로 관리한다. */
  private resyncAgainTimers = new Map<string, NodeJS.Timeout>();
  private working = new Set<string>();
  private hook: HookState = emptyHookState();
  private hookOffset = 0;
  /** 진행 중인 hook 읽기(탭당 하나). 주기 회차는 이것이 있으면 새로 읽지 않는다. */
  private hookReading: Promise<void> | null = null;
  // 순번(firstSeq·lastSeq)은 진단용 추가 인자(앱은 쓰지 않음, 통합 테스트가 재동기화 순서 추적에 사용)
  private readonly out = new OutputBatcher((pane, data, firstSeq, lastSeq) => this.emit('output', pane, data, firstSeq, lastSeq));
  private paneOpFailures = new Map<string, number>();
  /** 칸이 처음 보인 시각(빨리 닫힌 칸 경고용). 기존 세션에 붙은 직후 처음 본 칸은 넣지 않는다. */
  private paneAddedAt = new Map<string, number>();
  /** 칸 목록을 한 번이라도 반영했는지(붙기 직후 첫 목록 구분). */
  private listedOnce = false;
  private deadRetryAt = new Map<string, number>();
  /** 창 분리를 포기한 칸의 다음 시도 시각. */
  private breakRetryAt = new Map<string, number>();
  private lastTeamPoll = 0;
  private timers: NodeJS.Timeout[] = [];
  private refreshTimer: NodeJS.Timeout | null = null;
  private refreshing: Promise<void> | null = null;
  /** 카드 입력(deliver) 순서 보장용 체인. */
  private inputQueue: Promise<unknown> = Promise.resolve();
  private refreshAgain = false;
  /** 기존 세션에 붙은 뒤 뒤에서 도는 PATH 갱신(never rejects). kill이 끝나기를 기다린다. */
  private shimPending: Promise<void> | null = null;
  private closing = false;
  private reconnectDelay = 1000;
  /** 재연결 루프가 돌고 있는지(루프·제어 클라이언트가 둘 이상 생기지 않게 하는 보호). */
  private reconnecting = false;
  /** 설정한 셸을 이 세션에 적용하지 못했을 때 사용자 안내(한국어). 적용됐거나 설정이 없으면 null. */
  shellWarning: Msg | null = null;

  /** 이 탭이 새로 만든 세션인지(기존 세션 연결이면 false). */
  get isNewSession(): boolean {
    return !this.opts.attachName;
  }

  /** 작업 폴더. */
  get folder(): string {
    return this.opts.folder;
  }

  /** 지금 있는 칸 ID. */
  paneIds(): string[] {
    return [...this.panes.keys()];
  }
  private wakeReconnect: (() => void) | null = null;
  private readonly leadName: string;
  /** 에이전트 없는 Claude만 탭(▾ 메뉴). 재연결·복원 때는 메타의 leadCommand로 다시 판정된다. */
  readonly plain: boolean;
  private readonly cacheFile: string;
  private readonly hookSettingsFile: string;
  private readonly hookEventsFile: string;
  private readonly ctxFile: string;
  /** 리드가 statusline으로 남긴 최신 컨텍스트 기록(없거나 형식이 다르면 null). */
  private ctxRec: CtxRecord | null = null;
  /** pollCtx 실행 중(겹침 방지). */
  private ctxPolling = false;
  /** 마지막으로 로그에 남긴 ctx 파일 읽기 오류 코드(바뀔 때만 로그). */
  private ctxReadError: string | null = null;
  /** 마지막으로 다시 시작 칩을 누른 시각(epoch ms). 이보다 먼저 쓴 ctx 기록은 끝난 리드 프로세스의 값이라 보이지 않는다. */
  private ctxMinAt = 0;
  /**
   * ctx 파일을 쓰는 리드가 있을 수 있는지: 이 탭이 ctx 인자를 넣어 리드를 실행했거나(writeLeadSettings), 기존 세션에 붙었을 때
   * (앞 실행·분리 전의 1.1.9 리드가 쓰고 있을 수 있음). 아니면 아무도 쓰지 않으니 읽지 않는다.
   */
  private ctxWritable: boolean;
  /** 마지막으로 낸 상태의 리드 컨텍스트(화면 글자와 같은 정수). 이것이 바뀔 때만 pollCtx가 상태를 낸다. */
  private ctxEmitted: number | null = null;
  private readonly resumeSessionId: string | null;
  private createdAt = Date.now();
  private leadGone = false;
  /**
   * 리드 칸에서 셸이 아닌 프로그램을 본 적이 있는지(그 뒤 셸이면 leadExited). 기존 세션에 붙을 때는 리드를 이미 실행한 것으로 본다.
   * 로그인 감시와 달리 시간 유예는 두지 않는다: 늦게 뜨는 Claude에 칩이 떠 리드가 두 번 실행되지 않게(첫 폴링 전에 죽으면 칩 없음).
   */
  private leadSawProgram: boolean;
  private leadExited = false;
  /** 마지막 세션 파일 조회에서 찾은 리드 pid(도구 도중 종료 판단용, 리드 SessionStart에 비움). */
  private leadPids: number[] = [];
  /** 마지막으로 로그에 남긴 리드 조회 실패 이유(바뀔 때만 로그). */
  private leadMiss: string | null = null;
  private terminating = false;
  private loginFailed = false;
  private readonly purpose: SessionPurpose;

  constructor(private readonly opts: SessionOptions) {
    super();
    this.session = opts.attachName ?? makeSessionName(opts.folder, randomBytes(3).toString('hex'));
    assertSafeToken(this.session);
    this.tabId = this.session;
    // 리드 이름(@ceo)은 세션을 만들 때의 명령 기준(재연결·복원 때는 호출부가 메타의 leadCommand를 넘김)
    this.leadName = leadNameFromCommand(opts.leadCommand);
    this.plain = isPlainLeadCommand(opts.leadCommand);
    if (opts.resumeSessionId !== undefined && !SESSION_ID_RE.test(opts.resumeSessionId)) throw new Error('invalid session id');
    let resume = opts.resumeSessionId ?? null;
    if (opts.attachName) {
      const meta = readSessionMeta(opts.dataDir, this.session);
      if (meta) {
        this.leadPaneId = meta.leadPaneId;
        resume = meta.resumeSessionId ?? null;
        if (meta.createdAt) this.createdAt = meta.createdAt;
        // 기록해 둔 리드 대화 ID로 시작한다: 복원 직후에도 × 안내·히스토리 강조·끊기 거부가 main과 같게(pollTeam이 바뀐 ID를 찾으면 갱신).
        // 같은 ID면 pollTeam이 팀 이름을 다시 정하지 않으므로 함께 채운다
        this.leadSessionIds = meta.leadSessionIds ?? [];
        if (meta.leadSessionId) {
          this.leadSessionId = meta.leadSessionId;
          this.teamName = teamNameFor(meta.leadSessionId);
        }
      }
    }
    this.resumeSessionId = resume;
    this.leadSawProgram = !!opts.attachName;
    this.ctxWritable = !!opts.attachName;
    this.purpose = opts.purpose ?? 'conversation';
    const files = sessionFiles(opts.dataDir, this.session);
    this.cacheFile = files.labels;
    this.hookSettingsFile = files.hookSettings;
    this.hookEventsFile = files.hookEvents;
    this.ctxFile = files.ctx;
    this.loadCache();
  }

  /** 리드에서 본 대화 ID 전부(복사본, 렌더러로 보내지 않는 main 전용 값). */
  knownLeadIds(): string[] {
    return [...this.leadSessionIds];
  }

  /** 현재 상태 스냅샷. */
  state(): TabState {
    const panes: PaneView[] = [...this.panes.values()].filter((p) => !p.dead).map((p) => ({
      paneId: p.paneId,
      windowId: p.windowId,
      cols: p.width,
      rows: p.height,
      label: this.labels[p.paneId] ?? fallbackLabel(p.paneId),
      working: this.working.has(p.paneId),
      waiting: this.hook.waiting[p.paneId] !== undefined,
      waitingAt: this.hook.waiting[p.paneId] ?? null,
      doneAt: this.hook.done[p.paneId] ?? null,
    }));
    // 리드 카드를 항상 맨 앞에
    panes.sort((a, b) => (a.paneId === this.leadPaneId ? -1 : b.paneId === this.leadPaneId ? 1 : Number(a.paneId.slice(1)) - Number(b.paneId.slice(1))));
    return {
      tabId: this.tabId, session: this.session, folder: this.opts.folder, status: this.status,
      leadPaneId: this.leadPaneId, plain: this.plain, teamName: this.teamName, panes, error: this.error ? resolveMsg(this.error) : undefined,
      hooksEnabled: this.opts.hookCommand !== null,
      leadSessionId: this.leadSessionId, resumeSessionId: this.resumeSessionId, leadGone: this.leadGone, leadExited: this.leadExited,
      terminating: this.terminating, createdAt: this.createdAt, purpose: this.purpose, loginFailed: this.loginFailed,
      leadCtx: leadCtxOf(this.ctxRec, this.leadSessionId, !this.leadExited && !this.leadGone && this.purpose === 'conversation', this.ctxMinAt),
    };
  }

  /** 로그인 탭 결과 표시. 바뀌었을 때만 상태를 낸다. */
  setLoginFailed(v: boolean): void {
    if (this.loginFailed === v) return;
    this.loginFailed = v;
    this.emitState();
  }

  private emitState(): void {
    const s = this.state();
    this.ctxEmitted = s.leadCtx === null ? null : Math.round(s.leadCtx);
    this.emit('state', s);
  }

  private setStatus(s: TabStatus, error?: Msg): void {
    this.status = s;
    this.error = error;
    this.emitState();
  }

  /**
   * 새 세션을 만들고 리드 명령을 실행한 뒤 연결한다(attachName이 있으면 기존 세션에 연결만).
   *
   * Raises:
   *   Error: 폴더가 없거나 psmux 세션 생성에 실패했을 때.
   */
  async start(): Promise<void> {
    const fresh = !this.opts.attachName;
    if (fresh) {
      // 끊긴 네트워크 폴더가 main을 멈추지 않게 비동기 + 시간 제한
      const dir = await probeDir(this.opts.folder);
      const why = unreachableMsg(dir);
      if (why) throw new Error(tr('sess.folderUnreachable', { why, folder: this.opts.folder }));
      if (dir !== 'ok') throw new Error(tr('sess.folderMissing', { folder: this.opts.folder }));
      const r = await psmuxCli(this.opts.psmux, ['new-session', '-d', '-s', this.session, '-x', '200', '-y', '50', '-c', this.opts.folder]);
      if (r.code !== 0) throw new Error(tr('sess.createFailed', { err: r.err || String(r.code) }));
      log('info', `[${this.session}] created in ${this.opts.folder}`);
      if (this.opts.shell) this.shellWarning = await this.applyShell(this.opts.shell);
    }
    try {
      const t0 = Date.now();
      await this.connect(!this.opts.listed);
      const tConnect = Date.now();
      if (fresh) {
        await this.applyShimPath(true);
      } else {
        // 기존 세션: PATH 갱신(psmux CLI, 기동 중에는 서버가 바빠 수 초)은 기다리지 않고, 읽어 보는 확인도 하지 않는다.
        // 대신 칸 목록을 바로 받아 탭을 알릴 때 카드가 함께 생기게 한다(폴링·출력을 기다리지 않음)
        this.shimPending = this.applyShimPath(false).then(
          (applied) => log('info', `[${this.session}] startup: shim path ${applied ? 'applied' : 'not applied'} after ${Date.now() - tConnect} ms (background)`),
          (e: unknown) => log('warn', `[${this.session}] exec shim not applied: ${errMsg(e)}`),
        );
        await this.refresh();
        // has-session을 건너뛴 경우 사라진 세션도 준비 대기 시간 초과(1.5초)로 connect를 통과할 수 있다: 그 사이 연결이 끊겼으면 붙기 실패로 끝낸다
        // (칸이 아직 0개인 정상 세션은 연결이 살아 있어 통과. 분리·종료 중이면 지금처럼 그대로 둔다)
        if (!this.client && !this.closing) throw new Error('control mode connection lost while attaching');
        log('info', `[${this.session}] startup: attach connect ${tConnect - t0} ms${this.opts.listed ? ' (has-session skipped)' : ''}, first pane list ${Date.now() - tConnect} ms`);
      }
      if (fresh) {
        await this.refresh();
        this.leadPaneId = [...this.panes.keys()][0] ?? null;
        if (!this.leadPaneId) throw new Error(tr('sess.noPane'));
        this.writeMeta();
        this.relabel();
        this.emitState();
        await this.launchLead();
      }
    } catch (e) {
      // 방금 만든 우리 세션이 반쯤 열린 채 남지 않게 정리(기존 세션 연결 실패는 세션을 건드리지 않음)
      if (fresh) await this.kill();
      throw e;
    }
    this.startTimers();
  }

  /** 주기 작업 시작. 시작하는 사이 분리·종료됐으면(detach가 타이머를 이미 정리함) 새로 만들지 않고, 이미 돌고 있으면 겹치지 않는다. */
  private startTimers(): void {
    if (this.closing || this.timers.length > 0) return;
    this.timers.push(setInterval(() => this.pollTick(), POLL_MS));
    this.timers.push(setInterval(() => void this.pollTeam(), TEAM_POLL_MS));
    this.timers.push(setInterval(() => this.updateWorking(), 500));
    if (this.opts.hookCommand) this.timers.push(setInterval(() => void this.pollHooks(), HOOK_POLL_MS));
  }

  /**
   * 설정한 셸(설정의 pwsh 경로)을 이 세션에만 적용한다: set-option -t <세션> default-shell → 첫 칸 respawn-pane -k → pane_current_command 확인.
   * SHELL 환경변수 주입은 psmux 서버가 이미 떠 있으면 무시되므로 쓰지 않는다. 이후 분할 칸(팀원)도 이 default-shell로 뜬다.
   *
   * Returns:
   *   적용됐으면 null, 아니면 사용자 안내(번역 전 문구). 실패해도 세션은 psmux 기본 셸로 계속 쓴다.
   */
  private async applyShell(shell: string): Promise<Msg | null> {
    const p = this.opts.psmux;
    const set = await psmuxCli(p, ['set-option', '-t', this.session, 'default-shell', shellOptionPath(shell)]);
    const panes = async (): Promise<string[][]> =>
      (await psmuxCli(p, ['list-panes', '-s', '-t', this.session, '-F', '#{pane_id} #{pane_current_command}'])).out.split(/\r?\n/).map((l) => l.trim().split(' ')).filter((x) => x[0]);
    const first = (await panes())[0]?.[0];
    let current = '';
    if (set.code === 0 && first) {
      const rs = await psmuxCli(p, ['respawn-pane', '-k', '-t', first]);
      if (rs.code === 0) {
        // 새 셸 프로세스가 뜰 때까지 잠깐 확인(최대 약 5초)
        for (let i = 0; i < 25; i++) {
          await new Promise((res) => setTimeout(res, 200));
          current = (await panes()).find((x) => x[0] === first)?.slice(1).join(' ') ?? '';
          if (shellMatches(current, shell)) {
            log('info', `[${this.session}] shell applied: ${shell}`);
            return null;
          }
        }
      } else {
        log('warn', `[${this.session}] respawn-pane failed (code ${rs.code}: ${rs.err.slice(0, 120)})`);
      }
    } else {
      log('warn', `[${this.session}] set default-shell failed (code ${set.code}: ${set.err.slice(0, 120)}, first pane ${first ?? '-'})`);
    }
    log('warn', `[${this.session}] shell not applied: expected ${shell}, pane runs ${current || 'unknown'}`);
    // 지정한 실행 파일이 바로 끝나면(셸이 아님 등) 하나뿐인 칸이 닫혀 세션이 사라진다 → 원인을 알리고 실패 처리
    if ((await checkSessionPresence(p, this.session)) === 'missing') {
      this.shellWarning = msg('sess.shellClosed', { shell });
      throw new Error(resolveMsg(this.shellWarning));
    }
    // 세션이 살아 있으면 psmux 기본 셸로 되돌려 계속 쓴다(리드 명령은 pwsh 문법)
    await psmuxCli(p, ['set-option', '-u', '-t', this.session, 'default-shell']);
    if (first) await psmuxCli(p, ['respawn-pane', '-k', '-t', first]);
    return msg('sess.shellNotApplied', { current: current || msg('sess.unknown') });
  }

  private async launchLead(): Promise<void> {
    this.leadSawProgram = false;
    const statusLine = this.opts.statusLineCommand ?? null;
    await this.runCommands(inputToCommands(this.leadPaneId!, this.leadLine(this.resumeSessionId, statusLine)));
    log('info', `[${this.session}] lead launched on ${this.leadPaneId} (hooks=${this.opts.hookCommand !== null}, statusline=${statusLine !== null})`);
  }

  /**
   * 리드 명령 줄(-r·--settings 포함). --settings 파일도 이때 다시 쓴다.
   *
   * Args:
   *   resume: 이어갈 대화 ID(형식 검증된 값만). null이면 새 대화, 'pick'이면 ID 없이 -r(Claude Code 대화 선택 화면).
   *   statusLine: 사용량 statusLine 명령(없으면 null).
   */
  private leadLine(resume: string | null, statusLine: string | null): string {
    let cmd = this.opts.leadCommand;
    // 대화 ID는 생성자·restartLead에서 형식 검증됨(명령 주입 방지)
    if (resume) cmd += resume === 'pick' ? ' -r' : ` -r ${resume}`;
    if (this.opts.hookCommand || statusLine) {
      this.writeLeadSettings(statusLine);
      cmd += ` --settings ${pwshQuote(this.hookSettingsFile)}`;
    }
    return cmd;
  }

  /**
   * 다시 시작 칩: 끝난 리드를 같은 칸·같은 폴더에서 다시 실행한다(사용자가 눌렀을 때만, 자동 재시작 없음).
   *
   * Args:
   *   resume: true면 마지막 리드 대화를 -r로 이어간다(ID를 모르면 -r만: 대화 선택 화면).
   *   statusLine: 사용량 statusLine 명령(누를 때 호출부가 구함: 기존 세션에 붙은 탭은 옵션에 없음). 없으면 null.
   *
   * Returns:
   *   명령을 입력했으면 true. 리드가 끝난 상태가 아니거나(이미 다시 시작함 등) 누른 시점에 칸이 셸이 아니면 false(칩만 내림).
   */
  async restartLead(resume: boolean, statusLine: string | null): Promise<boolean> {
    const lead = this.leadPaneId;
    if (!this.leadExited || this.terminating || this.leadGone || !lead || !this.panes.has(lead)) return false;
    const last = this.leadSessionId ?? this.resumeSessionId;
    const id = !resume ? null : last && SESSION_ID_RE.test(last) ? last : 'pick';
    // 칩을 바로 내려 두 번 눌러도 한 번만 실행되게 한다(입력 중 폴링이 지난 감시 상태로 칩을 되살리지 않게 감시도 새로)
    this.leadExited = false;
    this.leadSawProgram = false;
    // 리드 대화 ID는 새 Claude가 뜬 뒤에야 바뀐다: 그 사이 끝난 프로세스의 기록(같은 ID)이 새 대화 값처럼 보이지 않게
    const prevCtxMinAt = this.ctxMinAt;
    this.ctxMinAt = Date.now();
    this.emitState();
    // 폴링 값은 최대 2초 늦다: 그 사이 칸에서 프로그램(직접 실행한 claude 등)이 떴으면 그 입력으로 들어가지 않게 지금 다시 확인
    const r = await this.cmd(`display-message -p -t ${lead} '#{pane_current_command}'`);
    const now = r.ok ? (r.lines[0] ?? '').trim() : '';
    const shell = isShellCommand(now, this.opts.shell ?? null);
    const alive = shell && ((await this.leadClaudeAlive()) || this.leadMidTool());
    if (!shell || alive) {
      log('info', `[${this.session}] lead restart skipped: pane ${lead} runs ${now || 'unknown'}${alive ? ', claude alive' : ''}`);
      // 칩은 내린 채 둔다. 확인만 실패했고 칸이 여전히 셸이면 다음 폴링에서 칩이 다시 뜬다
      this.leadSawProgram = true;
      // 다시 시작하지 않았으니 살아 있는 리드의 기록을 다음 기록까지 숨기지 않는다
      this.ctxMinAt = prevCtxMinAt;
      this.emitState();
      return false;
    }
    // 사용자가 셸에서 다른 폴더로 옮겼어도 탭 폴더에서 시작한다. 폴더로 못 가면(삭제·끊긴 네트워크) -ErrorAction Stop이 같은 줄의 리드 명령을 막는다
    const line = `Set-Location -LiteralPath ${pwshQuote(this.opts.folder)} -ErrorAction Stop; ${this.leadLine(id, statusLine)}`;
    const ok = await this.runCommands(inputToCommands(lead, line));
    // 입력하지 못했으면 칸은 그대로 셸이다: 다음 폴링에서 칩이 다시 뜨게 한다(시간 유예가 없어 그대로 두면 칩이 영영 안 뜸)
    if (!ok) this.leadSawProgram = true;
    const how = id === null ? 'new conversation' : id === 'pick' ? 'resume picker' : 'resume';
    log(ok ? 'info' : 'warn', `[${this.session}] lead restart by user (${how}, statusline=${statusLine !== null}) ${ok ? 'typed' : 'failed to type'}`);
    return ok;
  }

  /** 리드 칸이 살아 있는 채 리드 프로그램만 끝나 셸로 돌아왔는지 갱신한다(프로그램을 본 뒤 셸이고 리드 칸 Claude Code 프로세스가 없으면 종료). */
  private async trackLeadExit(): Promise<void> {
    const cmd = this.leadPaneId ? (this.panes.get(this.leadPaneId)?.command ?? '') : '';
    if (!cmd.trim()) return;
    const shell = isShellCommand(cmd, this.opts.shell ?? null);
    if (!shell) this.leadSawProgram = true;
    // pane_current_command는 가장 최근 하위 프로세스라 Claude가 hook·도구로 띄운 pwsh도 셸로 보인다
    const alive = shell && this.leadSawProgram && this.purpose !== 'login' && ((await this.leadClaudeAlive()) || this.leadMidTool());
    // 기다리는 사이 restartLead가 감시를 새로 했을 수 있어 지금 값으로 다시 판정
    const exited = shell && this.leadSawProgram && this.purpose !== 'login' && !alive;
    if (exited === this.leadExited) return;
    this.leadExited = exited;
    log('info', `[${this.session}] lead program ${exited ? 'exited' : 'running'} on ${this.leadPaneId} (${cmd}${alive ? ', claude alive' : ''})`);
    // 손으로 다시 실행한 리드는 새 대화일 수 있다(--settings가 없으면 SessionStart hook도 없음): 리드 ID를 바로 다시 확인해
    // 옛 대화의 ctx 기록이 ID 불일치로 숨게 한다. 바닥값(ctxMinAt)은 두지 않는다: 종료 판정이 되돌아온 같은 리드는 그대로 보여야 함
    if (!exited) {
      this.lastTeamPoll = 0;
      void this.pollTeam();
    }
    this.emitState();
  }

  /** 리드 칸에 등록된 Claude Code(sessions/<pid>.json) 프로세스가 살아 있는지. */
  private async leadClaudeAlive(): Promise<boolean> {
    let readError: string | null = null;
    const pids = await leadSessionPids(this.session, this.leadPaneId, (code) => { readError ??= code; });
    // shortcut: a same-user process that reuses the pid still counts as Claude, confirm image and creation time (as stopProcess does, src/main/index.ts:1254-1272) if that shows up
    const alive = pids.some(pidOwnAlive);
    // 읽기 실패가 섞인 조회는 살아 있는 리드 파일을 빠뜨렸을 수 있어(남은 옛 파일의 죽은 pid만 보임) 캐시를 바꾸지 않는다
    if (pids.length && (alive || !readError)) this.leadPids = pids;
    // 살아 있는 리드를 못 찾은 이유(1.1.2 오탐 원인 미확정 진단). 바뀔 때만 1줄
    const miss = alive ? null : readError ? `read error ${readError}` : pids.length ? 'registered pid not running' : 'no matching entry';
    if (miss && miss !== this.leadMiss) log('info', `[${this.session}] lead Claude lookup on ${this.leadPaneId}: ${miss}`);
    this.leadMiss = miss;
    return alive;
  }

  /**
   * 리드 칸 Claude가 도구를 실행 중인지(hook PreToolUse 뒤 끝 이벤트 전). 그동안 칸에 보이는 셸은 도구가 띄운 것이다.
   * 마지막으로 찾은 리드 pid가 모두 죽었으면 도구 도중 비정상 종료로 보고 false.
   */
  private leadMidTool(): boolean {
    const lead = this.leadPaneId;
    if (!lead || !(this.hook.inTool[lead] > 0)) return false;
    // shortcut: with no pid seen yet (no successful lookup since the lead started), a crash mid-tool keeps the banner hidden until the next turn-ending hook; record the pid from pollTeam's lookup if that shows up
    return !this.leadPids.length || this.leadPids.some(pidOwnAlive);
  }

  /** 리드 --settings 파일: hook(승인 대기 감지)과 statusLine(사용량) 중 있는 것만 넣는다. */
  private writeLeadSettings(statusLine: string | null): void {
    mkdirSync(join(this.opts.dataDir, 'hooks'), { recursive: true });
    const out: Record<string, unknown> = {};
    if (this.opts.hookCommand) out.hooks = this.hookSettings(this.opts.hookCommand);
    // 사용량 기록 전용: 스크립트가 stdout을 비워 statusline은 표시되지 않는다(사용자 statusLine 설정은 이 세션에서 가려짐)
    // 리드 칸 번호를 넘겨 리드만 ctx 파일을 쓰게 한다(--settings를 물려받은 팀원은 TMUX_PANE이 달라 건너뜀).
    // %는 명령줄에서 셸 확장 대상이라 숫자만 넘긴다
    const digits = /^%(\d+)$/.exec(this.leadPaneId ?? '')?.[1];
    const command = statusLine && digits ? `${statusLine} "${this.ctxFile.replace(/\\/g, '/')}" ${digits}` : statusLine;
    if (command !== statusLine) this.ctxWritable = true;
    if (command) out.statusLine = { type: 'command', command };
    writeFileSync(this.hookSettingsFile, JSON.stringify(out, null, 2));
  }

  private hookSettings(hookCommand: string): Record<string, unknown> {
    // 추가 기능이 있을 때만 도구 호출 ID도 기록(없으면 명령·기록이 v1.0.5와 같음)
    const command = `${hookCommand} "${this.hookEventsFile.replace(/\\/g, '/')}"${this.opts.activityHooks ? ' --tool-use-id' : ''}`;
    const h = [{ type: 'command', command, timeout: 10 }];
    const withMatcher = [{ matcher: '*', hooks: h }];
    const plain = [{ hooks: h }];
    const hooks = {
      SessionStart: plain, UserPromptSubmit: plain, Stop: plain, StopFailure: plain, TeammateIdle: plain, Notification: plain, SessionEnd: plain,
      PreToolUse: withMatcher, PostToolUse: withMatcher, PermissionRequest: withMatcher, PermissionDenied: withMatcher,
      ...(this.opts.activityHooks ? { PostToolUseFailure: withMatcher, PreCompact: plain } : {}),
    };
    return hooks;
  }

  /**
   * 이 세션의 새 칸 PATH 맨 앞에 exec shim 폴더를 둔다(세션 환경만, -g 아님). Claude Code 2.1.329+ 팀원 칸 명령의 exec를 PowerShell에서 풀기 위해.
   * base는 앱이 psmux에 넘기는 정리된 환경의 PATH(앱이 만든 세션의 칸은 이 PATH로 뜬다). shim 파일이 지워졌거나 바뀌었으면 다시 쓴다.
   * PATH를 모르거나 shim을 쓰지 못하면 건드리지 않는다. 이미 떠 있는 칸(리드)에는 영향이 없다. psmux는 Path·PATH를 같은 변수로 다룬다(실측).
   * shortcut: 기존 세션에 붙을 때도 base는 지금 앱의 PATH다(세션에는 읽을 수 있는 자기 PATH가 없음). 세션을 만든 뒤 사용자 PATH가 바뀌었으면
   * 새 칸은 바뀐 PATH를 받는다. 세션별 PATH를 기록해야 할 일이 생기면 세션 메타에 남긴다.
   */
  private async applyShimPath(verify: boolean): Promise<boolean> {
    if (this.closing) return false;
    let dir: string;
    try {
      dir = ensureExecShim(this.opts.dataDir);
    } catch (e) {
      log('warn', `[${this.session}] exec shim not applied: ${errMsg(e)}`);
      return false;
    }
    const base = envPath(cleanEnv());
    const value = sessionPath(dir, base?.value);
    if (!base || !value) {
      log('warn', `[${this.session}] exec shim not applied: PATH unknown`);
      return false;
    }
    const r = await psmuxCli(this.opts.psmux, ['set-environment', '-t', this.session, base.key, value]);
    if (r.code !== 0) {
      log('warn', `[${this.session}] exec shim not applied: set-environment code=${r.code} ${r.err.slice(0, 120)}`);
      return false;
    }
    // 그대로 들어갔는지 확인(새 세션만, 로그에는 PATH 내용 대신 길이만). 진단용이라 시작을 기다리게 하지 않는다
    if (!verify) return true;
    void psmuxCli(this.opts.psmux, ['show-environment', '-t', this.session, base.key]).then((back) => {
      const got = back.code === 0 ? back.out.replace(/^[^=]*=/, '') : null;
      if (got !== value) log('warn', `[${this.session}] exec shim PATH read back differs (set ${value.length} chars, read ${got === null ? `code=${back.code}` : `${got.length} chars`})`);
    });
    return true;
  }

  /** 칸이 생긴 지 QUICK_DEATH_MS 안에 죽거나 사라졌으면 경고 1줄(리드 제외, 종료 처리 중 제외, 칸마다 1번). */
  private noteQuickDeath(id: string): void {
    const t0 = this.paneAddedAt.get(id);
    this.paneAddedAt.delete(id);
    if (t0 === undefined || id === this.leadPaneId || this.terminating) return;
    const ms = Date.now() - t0;
    if (ms <= QUICK_DEATH_MS) log('warn', `[${this.session}] pane ${id} closed ${Math.round(ms / 100) / 10}s after it was added`);
  }

  /** control mode 연결. checkSession이 false면 has-session을 건너뛴다(시작 복원의 첫 연결만, SessionOptions.listed). */
  private async connect(checkSession = true): Promise<void> {
    if (checkSession) {
      const presence = await checkSessionPresence(this.opts.psmux, this.session);
      if (presence === 'missing') {
        this.setStatus('ended', msg('sess.gone'));
        throw new Error(tr('sess.notFound', { name: this.session }));
      }
      // 확인하지 못했으면(시간 초과 등) 없다고 단정하지 않고 연결도 하지 않는다: 호출부가 다시 시도한다
      if (presence === 'unknown') throw new Error('could not confirm that the session exists');
    }
    // has-session을 기다리는 사이 분리·종료(업데이트 전 세션 닫기 등)됐으면 -CC 프로세스를 띄우지 않는다
    if (this.closing) throw new Error('detached while connecting');
    const c = new ControlClient({ psmuxPath: this.opts.psmux, session: this.session, env: cleanEnv(), log });
    this.client = c;
    c.on('output', (pane: string, data: Buffer, seq: number) => this.onOutput(pane, data, seq));
    c.on('notify', (name: string) => {
      if (name !== 'subscription-changed') this.scheduleRefresh(150);
    });
    // ready 전에 끊기면 reject → 호출부(start/재연결 루프)가 처리. 그 전에는 onDisconnected를 타지 않아 재연결 루프가 중첩되지 않음
    let readyDone = false;
    const ready = new Promise<void>((res, rej) => {
      const t = setTimeout(() => { readyDone = true; res(); }, 1500);
      c.once('ready', () => { clearTimeout(t); readyDone = true; res(); });
      c.once('disconnected', (reason: string) => {
        if (readyDone) return;
        clearTimeout(t);
        readyDone = true;
        rej(new Error(`control mode connection failed: ${reason}`));
      });
    });
    c.on('disconnected', (reason: string) => { if (readyDone) void this.onDisconnected(c, reason); });
    c.start();
    try {
      await ready;
    } catch (e) {
      if (this.client === c) this.client = null;
      throw e;
    }
    // 연결을 기다리는 사이 detach됐으면 방금 띄운 -CC 프로세스가 남지 않게 닫는다
    if (this.closing) {
      c.close('detached while connecting');
      if (this.client === c) this.client = null;
      throw new Error('detached while connecting');
    }
    this.reconnectDelay = 1000;
    this.connectedAt = Date.now();
    this.setStatus('connected');
  }

  private async onDisconnected(c: ControlClient, reason: string): Promise<void> {
    if (this.client !== c || this.closing) return;
    this.client = null;
    this.setStatus('reconnecting', msg('sess.reconnecting', { reason }));
    // 이미 재연결이 돌고 있으면(시도 중 새 연결이 다시 끊김) 그쪽이 이번 시도를 실패로 보고 이어서 다시 시도한다: 루프를 겹치지 않는다
    if (this.reconnecting) return;
    await this.reconnectLoop(false);
  }

  /**
   * 재연결 루프(세션이 없다고 확인되거나 연결될 때까지, 백오프). 한 번에 하나만 돈다.
   *
   * Args:
   *   manual: 카드 [다시 연결]로 끝남(ended) 상태에서 시작: 기다리지 않고 바로 1회 시도하고, 세션 확인 불가·연결 실패면
   *     상태를 그대로(ended) 두고 멈춘다(다시 누르면 재시도). 그 사이 연결이 다시 끊겨 reconnecting이 되면 일반 루프로 이어간다.
   */
  private async reconnectLoop(manual: boolean): Promise<void> {
    this.reconnecting = true;
    try {
      let immediate = manual;
      while (!this.closing) {
        if (!immediate) {
          await new Promise<void>((r) => {
            const t = setTimeout(() => { this.wakeReconnect = null; r(); }, this.reconnectDelay);
            this.wakeReconnect = () => { clearTimeout(t); this.wakeReconnect = null; r(); };
          });
          this.reconnectDelay = Math.min(this.reconnectDelay * 2, 10000);
          if (this.closing) return;
        }
        immediate = false;
        if ((await this.reconnectOnce()) !== 'retry') return;
        if (manual && this.status !== 'reconnecting') return;
      }
    } finally {
      this.reconnecting = false;
    }
  }

  /**
   * 재연결 1회: 존재 확인 → 연결 → 칸 목록 → 크기·화면 재동기화.
   *
   * Returns:
   *   connected: 연결됨. ended: 세션이 없다고 확인돼 탭을 끝냄. retry: 확인 불가·연결 실패(없다고 단정할 수 없으므로 다시 시도).
   */
  private async reconnectOnce(): Promise<'connected' | 'ended' | 'retry'> {
    try {
      // 확인하지 못했으면(시간 초과 등 이유는 checkSession이 로그) 세션이 살아 있을 수 있으므로 끝내지도 연결하지도 않는다(없는 이름으로 -CC 연결은 새 세션을 만든다)
      const presence = await checkSessionPresence(this.opts.psmux, this.session);
      if (presence === 'unknown') return 'retry';
      if (presence === 'missing') {
        log('info', `[${this.session}] reconnect: psmux session no longer exists, tab ended`);
        this.setStatus('ended', msg('sess.ended'));
        this.stopTimers();
        return 'ended';
      }
      await this.connect(false);
      await this.refresh();
      // 크기를 먼저 맞추고(줄바꿈이 바뀌므로) 그다음 캡처한다
      await this.reapplySizes();
      await Promise.all([...this.panes.keys()].map((p) => this.resyncAfterReconnect(p)));
      // 위 await 중 새 연결이 다시 끊겼으면 성공이 아니다(그 끊김은 이 루프가 이어받는다)
      if (!this.client && !this.closing) throw new Error('connection lost during reconnect');
      // 끝남 상태에서 멈췄던 주기 작업을 다시 시작한다(끊김 중 재연결은 멈추지 않았으므로 겹치지 않음)
      this.startTimers();
      log('info', `[${this.session}] reconnected`);
      return 'connected';
    } catch (e) {
      log('warn', `[${this.session}] reconnect failed: ${errMsg(e)}`);
      // 연결된 뒤에 실패했으면 이 시도가 연 클라이언트가 남아 다음 시도가 덮어쓰며 새지 않게 닫는다
      // (닫으면 onDisconnected가 client를 비우고 reconnecting으로 바꾸며, 루프가 돌고 있어 새 루프는 생기지 않는다)
      this.client?.close('reconnect failed after connect');
      return 'retry';
    }
  }

  /** 끊긴 동안 버려진 리사이즈 요청을 다시 적용한다. 이미 맞으면 실제 크기만 렌더러에 다시 알린다. */
  private async reapplySizes(): Promise<void> {
    for (const [pane, want] of this.desired) {
      const p = this.panes.get(pane);
      if (!p) continue;
      if (p.width !== want.cols || p.height !== want.rows) await this.applySize(pane);
      else this.emit('size', pane, p.width, p.height);
    }
  }

  /**
   * 재연결 직후 재동기화. psmux가 캡처 전에 만들어진 출력을 캡처 응답 뒤에 늦게 보내 같은 줄이 두 번 그려질 수 있어,
   * 연결 후·마지막 출력 후 둘 다 잠잠할 때까지(최대 2초) 기다린 뒤 캡처하고, 첫 캡처 1.5초 뒤에 무조건 한 번 더 캡처해
   * 중복이 남아도 그 안에 화면을 바로잡는다.
   */
  private async resyncAfterReconnect(pane: string): Promise<void> {
    const client = this.client;
    await this.waitQuiet(pane);
    if (this.client !== client || this.closing) return;
    await this.resync(pane);
    clearTimeout(this.resyncAgainTimers.get(pane));
    this.resyncAgainTimers.set(pane, setTimeout(() => {
      this.resyncAgainTimers.delete(pane);
      if (this.client === client && !this.closing && this.panes.has(pane)) void this.resync(pane);
    }, RESYNC_AGAIN_MS));
  }

  /**
   * 연결 후 RESYNC_QUIET_MS가 지나고 칸 출력도 RESYNC_QUIET_MS 동안 없을 때까지(최대 RESYNC_QUIET_MAX_MS) 기다린다.
   * 새 연결에서 아직 출력이 안 왔을 뿐인 상태를 "잠잠함"으로 오판하지 않게 연결 시각도 함께 본다.
   */
  private async waitQuiet(pane: string): Promise<void> {
    const until = Date.now() + RESYNC_QUIET_MAX_MS;
    for (;;) {
      const now = Date.now();
      const idle = now - Math.max(this.lastArrival.get(pane) ?? 0, this.connectedAt);
      if (idle >= RESYNC_QUIET_MS || now >= until || this.closing) return;
      await new Promise((r) => setTimeout(r, Math.min(RESYNC_QUIET_MS - idle, until - now)));
    }
  }

  private cmd(c: string, timeoutMs?: number): Promise<CommandResult> {
    if (!this.client) return Promise.resolve({ ok: false, lines: ['not connected'] });
    return this.client.command(c, timeoutMs);
  }

  private async runCommands(cmds: string[]): Promise<boolean> {
    // stdin 쓰기 순서 = 실행 순서이므로 한꺼번에 보내고 결과만 모은다. 끝에 표지를 붙여 응답 큐 어긋남을 바로 잡는다
    const client = this.client;
    if (!client) return false;
    const [rs, aligned] = await Promise.all([Promise.all(cmds.map((c) => this.cmd(c))), client.barrier()]);
    const bad = rs.findIndex((r) => !r.ok);
    if (bad >= 0) log('warn', `[${this.session}] command failed: ${cmds[bad].split(' ').slice(0, 3).join(' ')} -> ${rs[bad].lines.join(' | ').slice(0, 200)}`);
    // 표지 실패는 응답 정렬 문제일 뿐 명령은 이미 실행됐으므로 성공으로 본다(false면 호출부가 재전송해 중복 입력)
    if (!aligned) {
      // 정렬이 어긋났을 수 있으니 바로 refresh(표지 2연속 확인, 실패 시 재연결)로 확인한다
      log('warn', `[${this.session}] nonce barrier failed after ${cmds.length} commands`);
      this.scheduleRefresh(0);
    }
    return bad < 0;
  }

  private onOutput(pane: string, data: Buffer, seq: number): void {
    const now = Date.now();
    this.lastArrival.set(pane, now);
    if ((this.quietUntil.get(pane) ?? 0) < now) this.lastOutput.set(pane, now);
    this.out.push(pane, data, seq);
    if (!this.panes.has(pane)) this.scheduleRefresh(50);
  }

  private updateWorking(): void {
    const now = Date.now();
    let changed = false;
    for (const id of this.panes.keys()) {
      const w = now - (this.lastOutput.get(id) ?? 0) < WORKING_WINDOW_MS;
      if (w !== this.working.has(id)) {
        changed = true;
        if (w) this.working.add(id);
        else this.working.delete(id);
      }
    }
    if (changed) this.emitState();
  }

  private scheduleRefresh(delayMs: number): void {
    if (this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.refresh();
    }, delayMs);
  }

  /** list-panes로 실제 칸 목록을 맞추고, 새 칸은 창 분리·크기 지정, dead 칸은 정리한다. */
  async refresh(): Promise<void> {
    if (this.refreshing) {
      this.refreshAgain = true;
      return this.refreshing;
    }
    this.refreshing = (async () => {
      do {
        this.refreshAgain = false;
        await this.refreshOnce();
      } while (this.refreshAgain);
    })().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  private async refreshOnce(): Promise<void> {
    const client = this.client;
    if (!client) return;
    // 응답 밀림 감지: 표지 응답으로 큐를 맞추고, 그래도 안 맞으면 재연결(client.ts 주석)
    // 표지 한 번 실패(내용 불일치 등)는 한 번 더 확인하고 그래도 안 맞을 때만 다시 연결
    if (!(await client.barrier()) && (this.client !== client || !(await client.barrier()))) {
      if (this.client !== client) return;
      log('warn', `[${this.session}] protocol drift: nonce barrier failed twice in refresh`);
      client.close('protocol drift (nonce mismatch)');
      return;
    }
    const r = await this.cmd(`list-panes -s -t ${this.session} -F ${LIST_PANES_FORMAT}`);
    if (!r.ok) return;
    let list = parseListPanes(r.lines);
    // 세션에는 항상 칸이 1개 이상 있다. 빈 목록은 비정상 응답으로 보고 카드를 지우지 않는다
    if (list.length === 0) {
      log('warn', `[${this.session}] list-panes returned no panes (${r.lines.length} lines); ignored`);
      return;
    }
    // Claude 팀원 종료 뒤 칸이 pane_dead=1로 남음 → 우리 세션 안의 dead 칸만 정리(카드는 diff에서 바로 빠짐)
    // 리드 칸은 정리·창 분리 둘 다 같은 기준으로 판단한다(리드 미확정이면 첫 칸)
    // 재연결·복원인데 메타에 리드 칸이 없으면(손상 등) 첫 칸을 리드로 본다(앱은 세션을 만들 때 첫 칸에서 리드를 실행함)
    if (this.leadPaneId === null && this.opts.attachName && list[0]) this.leadPaneId = list[0].paneId;
    const lead = this.leadPaneId ?? list[0]?.paneId ?? null;
    const gone = this.leadPaneId !== null && !list.some((x) => x.paneId === this.leadPaneId && !x.dead);
    if (gone !== this.leadGone) {
      this.leadGone = gone;
      log('info', `[${this.session}] lead pane ${this.leadPaneId} ${gone ? 'gone' : 'back'}`);
      this.emitState();
    }
    if (list.some((x) => x.dead)) await this.cleanupDead(list, lead);
    // 창을 같이 쓰는 칸은 크기 재적용 구간을 새로 센다(분리 전 목록 기준: 분리 뒤 목록에서는 보이지 않음)
    for (const x of list) if (x.windowPanes > 1) this.paneOpFailures.delete(`size ${x.paneId}`);
    // 칸 = 창 1개. 리드 창을 나눠 생긴 팀원 칸은 자기 창으로 옮긴다
    const breakNow = Date.now();
    const toBreak = panesToBreak(list, lead).filter((id) => this.canRetry(`break ${id}`) || breakNow >= (this.breakRetryAt.get(id) ?? Infinity));
    if (toBreak.length) {
      for (const id of toBreak) {
        const b = await this.cmd(`break-pane -d -s ${id}`);
        this.notePaneOp(`break ${id}`, b.ok, `break-pane ${id}`, b.lines);
        if (this.canRetry(`break ${id}`)) this.breakRetryAt.delete(id);
        else if ((this.paneOpFailures.get(`break ${id}`) ?? 0) >= MAX_PANE_OP_ATTEMPTS + BREAK_RETRY_MAX) {
          // 느린 재시도도 한도를 채웠다: 더 하지 않는다(칸이 사라지면 diff.removed가 횟수를 지워 새로 센다)
          this.breakRetryAt.delete(id);
          log('warn', `[${this.session}] break-pane ${id} still failing after ${BREAK_RETRY_MAX} retries; no more retries`);
        } else this.breakRetryAt.set(id, Date.now() + BREAK_RETRY_MS);
      }
      const r2 = await this.cmd(`list-panes -s -t ${this.session} -F ${LIST_PANES_FORMAT}`);
      const l2 = r2.ok ? parseListPanes(r2.lines) : [];
      if (l2.length) list = l2;
    }
    const diff = diffPanes(this.panes, list);
    this.panes = new Map(list.filter((p) => !p.dead).map((p) => [p.paneId, p]));
    for (const id of diff.removed) {
      this.out.drop(id);
      this.desired.delete(id);
      clearTimeout(this.resyncAgainTimers.get(id));
      this.resyncAgainTimers.delete(id);
      this.lastOutput.delete(id);
      this.quietUntil.delete(id);
      this.lastArrival.delete(id);
      this.deadRetryAt.delete(id);
      this.breakRetryAt.delete(id);
      this.paneOpFailures.delete(`size ${id}`);
      this.paneOpFailures.delete(`break ${id}`);
      this.working.delete(id);
      delete this.hook.waiting[id];
      delete this.hook.done[id];
      delete this.hook.inTool[id];
      this.noteQuickDeath(id);
    }
    const capStart = Date.now();
    const caps: Promise<void>[] = [];
    for (const p of diff.added) {
      log('info', `[${this.session}] pane added ${p.paneId} ${p.windowId} ${p.width}x${p.height}`);
      // 기존 세션에 붙은 직후 처음 본 칸은 방금 생긴 칸이 아니다
      if (this.listedOnce || !this.opts.attachName) this.paneAddedAt.set(p.paneId, Date.now());
      caps.push(this.resync(p.paneId));
    }
    // 기동 시간 진단: 기존 세션에 붙은 뒤 첫 칸 캡처에 걸린 시간(세션당 1줄)
    if (!this.listedOnce && this.opts.attachName && caps.length) {
      void Promise.all(caps).then(() => log('info', `[${this.session}] startup: initial capture ${caps.length} pane(s) ${Date.now() - capStart} ms`));
    }
    this.listedOnce = true;
    if (diff.removed.length) log('info', `[${this.session}] panes removed ${diff.removed.join(',')}`);
    for (const p of diff.changed) this.emit('size', p.paneId, p.width, p.height);
    if (diff.added.length || diff.removed.length || diff.changed.length) {
      this.relabel();
      this.emitState();
    }
    // 'size' 알림 뒤에 둬야 렌더러가 마지막에 받는 크기가 다시 적용한 크기가 된다
    await this.reapplyNarrowed();
    // 세션 파일 읽기(재시도 120 ms 포함)가 새 칸 캡처를 늦추지 않게 마지막에
    await this.trackLeadExit();
  }

  /**
   * dead 칸 정리. control mode kill-pane은 ok를 돌려줘도 칸이 남으므로, 칸 = 창 구조를 이용해 창을 지운다.
   * 순서: control mode kill-window → list-panes로 확인 → 남으면 CLI kill-window(세션 범위 지정) → 확인.
   * 다른 칸과 창을 같이 쓰는 dead 칸·리드 칸은 창을 지우지 않는다(살아 있는 칸·세션까지 닫히지 않게).
   * 실패하면 로그는 1회만 남기고 30초 뒤 다시 시도한다.
   */
  private async cleanupDead(list: PaneInfo[], lead: string | null): Promise<void> {
    const now = Date.now();
    for (const p of list.filter((x) => x.dead)) {
      const retryAt = this.deadRetryAt.get(p.paneId);
      if (retryAt !== undefined && retryAt > now) continue;
      if (retryAt === undefined) this.noteQuickDeath(p.paneId);
      const steps: string[] = [];
      let gone = false;
      if (p.windowPanes === 1 && p.paneId !== lead) {
        const r = await this.cmd(`kill-window -t ${p.windowId}`);
        steps.push(`cc kill-window ${r.ok ? 'ok' : r.lines.join(' ').slice(0, 80)}`);
        gone = !(await this.paneListed(p.paneId));
        if (!gone) {
          const c = await psmuxCli(this.opts.psmux, ['kill-window', '-t', `${this.session}:${p.windowId}`]);
          steps.push(`cli kill-window code=${c.code}`);
          gone = !(await this.paneListed(p.paneId));
        }
      } else if (p.paneId !== lead) {
        const r = await this.cmd(`kill-pane -t ${p.paneId}`);
        steps.push(`cc kill-pane ${r.ok ? 'ok' : r.lines.join(' ').slice(0, 80)}`);
        gone = !(await this.paneListed(p.paneId));
      } else {
        steps.push('lead pane: not killed');
      }
      if (gone) {
        this.deadRetryAt.delete(p.paneId);
        log('info', `[${this.session}] dead pane ${p.paneId} (${p.windowId}) removed: ${steps.join(', ')}`);
      } else {
        if (retryAt === undefined) log('warn', `[${this.session}] dead pane ${p.paneId} (${p.windowId}) still listed: ${steps.join(', ')}; retry every ${DEAD_RETRY_MS / 1000}s`);
        this.deadRetryAt.set(p.paneId, now + DEAD_RETRY_MS);
      }
    }
  }

  private async paneListed(pane: string): Promise<boolean> {
    const r = await this.cmd(`list-panes -s -t ${this.session} -F '#{pane_id}'`);
    // 응답이 없으면 "남아 있음"으로 본다(지웠다고 잘못 판단하지 않게)
    return !r.ok || r.lines.some((l) => l.trim() === pane);
  }

  private canRetry(op: string): boolean {
    return (this.paneOpFailures.get(op) ?? 0) < MAX_PANE_OP_ATTEMPTS;
  }

  private notePaneOp(op: string, ok: boolean, what: string, lines: string[]): void {
    if (ok) {
      this.paneOpFailures.delete(op);
      log('info', `[${this.session}] ${what}: ok`);
      return;
    }
    const n = (this.paneOpFailures.get(op) ?? 0) + 1;
    this.paneOpFailures.set(op, n);
    // 포기한 뒤의 느린 재시도(BREAK_RETRY_MS) 실패는 기록하지 않는다(성공하면 위의 ok 줄)
    if (n <= MAX_PANE_OP_ATTEMPTS) log('warn', `[${this.session}] ${what} failed (${n}/${MAX_PANE_OP_ATTEMPTS}${n >= MAX_PANE_OP_ATTEMPTS ? `, giving up; retry every ${BREAK_RETRY_MS / 1000}s` : ''}): ${lines.join(' ').slice(0, 200)}`);
  }

  /**
   * 카드 크기에 맞춰 칸 크기를 바꾼다(resize-window). 실제 크기는 list-panes로 확인해 'size'로 알린다.
   *
   * Args:
   *   pane: 칸 ID.
   *   cols: xterm fit 계산 열 수.
   *   rows: xterm fit 계산 행 수.
   */
  async resizePane(pane: string, cols: number, rows: number): Promise<void> {
    assertSafeToken(pane);
    this.desired.set(pane, clampSize(cols, rows));
    this.paneOpFailures.delete(`size ${pane}`); // 새 카드 크기는 다시 적용 시도 횟수를 새로 센다
    await this.applySize(pane);
  }

  /**
   * 창에 혼자 남았는데 크기가 카드가 원한 크기와 다른 칸에 크기를 다시 적용한다(팀원이 리드 창을 나눴다가 떠난 뒤 등, 기준은 needsReapply).
   * 구간(카드 크기 변경 또는 창을 같이 쓰는 칸으로 보인 뒤부터)마다 성공 여부와 관계없이 최대 MAX_PANE_OP_ATTEMPTS번:
   * 다시 적용할 때마다 무언가 칸을 또 좁히더라도 2초마다 끝없이 반복하지 않는다.
   * 예외: 한도를 채운 뒤에도 칸이 정확히 한 열 좁으면(줄이기 뒤 되돌리기 실패) 되돌리기만 최대 MAX_PANE_OP_ATTEMPTS번 더 한다.
   */
  private async reapplyNarrowed(): Promise<void> {
    for (const p of [...this.panes.values()]) {
      const op = `size ${p.paneId}`;
      if (p.windowPanes > 1) continue; // 구간 초기화는 refreshOnce가 분리 전 목록으로 한다
      const want = this.desired.get(p.paneId);
      if (!want || !needsReapply(p, want)) continue;
      // 구간의 마지막 시도가 한 열 줄인 채 끝났으면(되돌리기 실패) 다음 refresh에서 되돌리기만 다시 한다(줄이지 않음, 최대 MAX_PANE_OP_ATTEMPTS번 더)
      const used = this.paneOpFailures.get(op) ?? 0;
      const restoreOnly = used >= MAX_PANE_OP_ATTEMPTS;
      if (restoreOnly && (p.width !== want.cols - 1 || used >= 2 * MAX_PANE_OP_ATTEMPTS)) continue;
      let got = await this.applySize(p.paneId);
      let step = 'resize-window';
      // psmux가 혼자 남은 칸을 창 크기로 넓히지 않고 같은 크기 resize-window를 무시할 때 대비: 한 열 줄였다 되돌린다
      // (resize-pane -x는 psmux에서 동작하지 않음, README 실측 표)
      if (!restoreOnly && got && needsReapply(got, want) && this.desired.get(p.paneId) === want) {
        await this.cmd(`resize-window -t ${got.windowId} -x ${want.cols - 1} -y ${want.rows}`);
        got = await this.applySize(p.paneId);
        // 되돌리기가 실패해 한 열 좁은 채면 한 번 더 되돌린다(구간의 마지막 시도면 카드 크기가 바뀔 때까지 좁은 채 남음)
        if (got?.width === want.cols - 1 && this.desired.get(p.paneId) === want) got = await this.applySize(p.paneId);
        step = 'resize-window nudge';
      }
      // 크기 응답이 없었거나(연결 끊김·시간 초과) 그 사이 카드 크기가 바뀌었으면 시도로 세지 않는다
      if (!got || this.desired.get(p.paneId) !== want) continue;
      const n = (this.paneOpFailures.get(op) ?? 0) + 1;
      this.paneOpFailures.set(op, n);
      const fixed = !needsReapply(got, want);
      const end = n >= MAX_PANE_OP_ATTEMPTS ? (fixed ? (n > MAX_PANE_OP_ATTEMPTS ? ', restored' : ', limit reached') : got.width === want.cols - 1 && n < 2 * MAX_PANE_OP_ATTEMPTS ? ', one column narrow: restore again next refresh' : ', giving up') : '';
      log('info', `[${this.session}] re-apply size ${p.paneId} ${p.windowId} (${n}/${n > MAX_PANE_OP_ATTEMPTS ? 2 * MAX_PANE_OP_ATTEMPTS : MAX_PANE_OP_ATTEMPTS}): ${p.width}x${p.height} want ${want.cols}x${want.rows}, ${fixed ? `fixed by ${step}` : `still ${got.width}x${got.height}`}${end}`);
    }
  }

  /** 카드가 원한 크기를 칸의 창에 적용한다. 실제 크기를 읽어 왔으면 그 크기의 칸 정보, 아니면 undefined. */
  private async applySize(pane: string): Promise<PaneInfo | undefined> {
    const want = this.desired.get(pane);
    const info = this.panes.get(pane);
    if (!want || !info) return undefined;
    // 리드 창을 같이 쓰는 팀원 칸(창 분리 전·분리 실패)이 창 크기를 바꾸면 리드 칸까지 카드 폭으로 줄어든다. 분리 뒤 reapplyNarrowed가 적용
    if (sharesWindowAsGuest(info, this.leadPaneId ?? [...this.panes.keys()][0] ?? null)) {
      log('info', `[${this.session}] resize ${pane} skipped: ${info.windowId} has ${info.windowPanes} panes`);
      this.emit('size', pane, info.width, info.height);
      return undefined;
    }
    this.quietUntil.set(pane, Date.now() + QUIET_AFTER_RESIZE_MS);
    const r = await this.cmd(`resize-window -t ${info.windowId} -x ${want.cols} -y ${want.rows}`);
    if (!r.ok) log('warn', `[${this.session}] resize ${pane} failed: ${r.lines.join(' ')}`);
    const chk = await this.cmd(`list-panes -t ${info.windowId} -F ${LIST_PANES_FORMAT}`);
    const actual = chk.ok ? parseListPanes(chk.lines).find((p) => p.paneId === pane) : undefined;
    // await 사이에 칸이 사라졌으면(refresh가 제거) 되살리지 않는다
    const cur = this.panes.get(pane);
    if (actual && cur) {
      const next = { ...cur, width: actual.width, height: actual.height };
      this.panes.set(pane, next);
      if (actual.width !== want.cols || actual.height !== want.rows) log('info', `[${this.session}] ${pane} size wanted ${want.cols}x${want.rows} got ${actual.width}x${actual.height}`);
      this.emit('size', pane, actual.width, actual.height);
      return next;
    }
    return undefined;
  }

  /** 입력창 텍스트 전송(한 줄/여러 줄). 빈 입력은 보내지 않는다. 종료 처리 중에는 받지 않는다. */
  async sendInput(pane: string, text: string): Promise<boolean> {
    if (this.terminating) return false;
    return this.deliver(pane, text, true);
  }

  /** 텍스트 전송(차례 보장). clearWaiting이면 승인 대기 표시를 지운다(사용자 입력일 때만). */
  private deliver(pane: string, text: string, clearWaiting: boolean): Promise<boolean> {
    // 텍스트와 Enter 사이에 간격이 생기므로 입력끼리 섞이지 않게(앞 입력의 Enter 전에 다음 텍스트가 끼지 않게) 차례로 보낸다
    return this.enqueue(() => this.deliverNow(pane, text, clearWaiting));
  }

  /** 카드 입력 체인에 작업을 붙인다(앞 작업이 실패해도 다음 작업은 실행). */
  private enqueue(fn: () => Promise<boolean>): Promise<boolean> {
    const run = this.inputQueue.then(fn);
    this.inputQueue = run.catch(() => undefined);
    return run;
  }

  /**
   * 입력 막대를 숨긴 카드에 파일을 놓았을 때: 한 줄 글자만 칸에 넣고 End·Enter는 보내지 않는다(제출은 사용자가).
   * 카드 입력과 같은 체인을 써서 다른 입력의 본문과 Enter 사이에 끼지 않는다. 승인 대기 중인 칸은 글자가 선택지로 읽힐 수 있어 거부한다.
   */
  async typeText(pane: string, text: string): Promise<boolean> {
    const blocked = (): boolean => this.terminating || this.hook.waiting[pane] !== undefined;
    // 바깥 확인은 동기로 바로 체인에 넣는다(뒤에 온 입력에 앞지르지 않게). 승인 대기는 기억한 값이 이미 끝났을 수 있어 새로 읽은 뒤 체인 안에서만 본다
    if (!isTypeableLine(text) || this.terminating) return false;
    return this.enqueue(async () => {
      // 앞 입력을 기다리는 사이 승인 프롬프트가 떴거나 종료가 시작됐을 수 있어 보내기 직전에 다시 확인.
      // 승인 대기는 700ms 주기 hook 읽기로만 알 수 있어 방금 뜬 승인 프롬프트를 놓치지 않게 새 기록을 먼저 읽는다(새로 붙은 줄만).
      // 읽기는 체인 안에서 기다린다: 밖에서 기다리면 뒤에 온 입력이 이 입력을 앞지른다
      if (this.opts.hookCommand && !this.terminating) await this.pollHooksFresh();
      if (blocked() || !this.panes.has(pane)) return false;
      log('info', `[${this.session}] type -> ${pane} (${text.length} chars, no submit)`);
      return this.runCommands(literalCommands(pane, text));
    });
  }

  /** 텍스트 전송 본체: 본문 → (End) → Enter를 SUBMIT_DELAY_MS 간격으로. */
  private async deliverNow(pane: string, text: string, clearWaiting: boolean): Promise<boolean> {
    if (!this.panes.has(pane)) return false;
    // pwsh 칸은 여러 줄을 C-j로(붙여넣기 안 CR을 줄마다 실행), Claude Code 칸은 bracketed paste
    let command = this.panes.get(pane)?.command;
    if (/[\r\n]/.test(text)) {
      // 폴링 값은 최대 2초 늦어 방금 종료·시작한 프로그램을 놓칠 수 있으므로 여러 줄일 때만 직전에 다시 확인
      const r = await this.cmd(`display-message -p -t ${pane} '#{pane_current_command}'`);
      const fresh = r.ok ? (r.lines[0] ?? '').trim() : '';
      const cur = this.panes.get(pane);
      // 프로그램 이름 형태일 때만 반영(응답이 어긋나 다른 명령의 출력이 온 경우 캐시를 오염시키지 않게)
      if (/^[A-Za-z0-9_.-]+$/.test(fresh) && cur) {
        command = fresh;
        this.panes.set(pane, { ...cur, command: fresh });
      }
    }
    const cmds = inputToCommands(pane, text, multilineModeFor(command));
    if (!cmds.length) return false;
    log('info', `[${this.session}] input -> ${pane} (${text.length} chars, ${cmds.length} cmds)`);
    // @ 참조가 있어 Enter 앞에 End를 넣은 경우(실호출 검증용 추적)
    if (cmds.some((c) => c.endsWith(' End'))) log('info', `[${this.session}] input -> ${pane}: End before Enter (@ reference)`);
    if (clearWaiting && this.hook.waiting[pane] !== undefined) {
      delete this.hook.waiting[pane];
      this.emitState();
    }
    const batches = splitSubmit(pane, cmds);
    for (let i = 0; i < batches.length; i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, SUBMIT_DELAY_MS));
      // 앞 묶음(본문)이 실패했으면 Enter를 보내지 않는다(일부만 들어간 입력·빈 프롬프트 제출 방지)
      if (!(await this.runCommands(batches[i]))) return false;
    }
    return true;
  }

  /** 터미널 직접 키 입력(xterm onData). */
  async sendKeys(pane: string, data: string): Promise<boolean> {
    if (this.terminating || !this.panes.has(pane) || !data) return false;
    const toks = xtermDataToTokens(data);
    // 승인 프롬프트는 Enter/Esc로 끝나므로 그때 대기 표시를 지운다(hook 해제 이벤트가 늦을 수 있음)
    if (toks.some((t) => t.type === 'key' && (t.name === 'Enter' || t.name === 'Escape')) && this.hook.waiting[pane] !== undefined) {
      delete this.hook.waiting[pane];
      this.emitState();
    }
    return this.runCommands(tokensToCommands(pane, toks));
  }

  /**
   * 칸에 보이는 화면을 일반 텍스트로(capture-pane -p -J, 색 없음). 사무실 보기의 선택지 확인용.
   *
   * Returns:
   *   마지막 CAPTURE_MAX_LINES줄. 연결 안 됨·실패·시간 초과(2초)면 null.
   */
  async captureText(pane: string): Promise<string | null> {
    if (!/^%\d+$/.test(pane) || !this.panes.has(pane)) return null;
    const r = await this.cmd(`capture-pane -p -J -t ${pane}`, CAPTURE_TIMEOUT_MS);
    return r.ok ? r.lines.slice(-CAPTURE_MAX_LINES).join('\n') : null;
  }

  /** capture-pane -p -e 로 칸 화면을 다시 그릴 데이터를 만든다(연결 직후·끊김 뒤·요청 시). */
  async resync(pane: string): Promise<void> {
    if (!/^%\d+$/.test(pane)) return;
    this.quietUntil.set(pane, Date.now() + QUIET_AFTER_RESIZE_MS);
    const capP = this.cmd(`capture-pane -p -e -t ${pane}`);
    const curP = this.cmd(`display-message -p -t ${pane} '#{cursor_x} #{cursor_y}'`);
    const cap = await capP;
    if (!cap.ok) return;
    // 캡처 응답 직후 동기 구간에서 처리: 캡처보다 먼저 도착한 출력은 지금(캡처 전에) 내보내고, 뒤에 온 출력은 캡처 다음에 그린다.
    // 커서 응답까지 기다리면 그 사이 배처 타이머가 캡처 뒤 출력을 먼저 내보내 화면 지우기에 덮인다
    if (cap.seq !== undefined) this.out.flushBefore(pane, cap.seq);
    this.emit('resync', pane, '\x1b[0m\x1b[H\x1b[2J' + cap.lines.join('\r\n') + '\x1b[0m', cap.seq);
    // 커서 위치는 응답 시점의 스트림 순번으로 배처에 넣어 앞뒤 출력과 순서를 맞춘다
    const cur = await curP;
    const m = cur.ok ? /^(\d+) (\d+)$/.exec((cur.lines[0] ?? '').trim()) : null;
    if (m && this.panes.has(pane)) {
      this.out.push(pane, Buffer.from(`\x1b[${Number(m[2]) + 1};${Number(m[1]) + 1}H`), cur.seq ?? Number.MAX_SAFE_INTEGER);
    }
  }

  /** 칸·세션 정보(⋮ 메뉴). */
  paneInfo(pane: string): Record<string, string | number | null> {
    const p = this.panes.get(pane);
    const l = this.labels[pane];
    return {
      session: this.session, folder: this.opts.folder, pane, window: p?.windowId ?? null,
      size: p ? `${p.width}x${p.height}` : null, command: p?.command ?? null,
      name: l?.name ?? null, agentType: l?.agentType ?? null, mapping: l?.source ?? null,
      team: this.teamName, lead: this.leadPaneId,
    };
  }

  /** 팀원 종료 요청: 리드에게 자연어로 요청한다('@'는 파일 자동완성을 띄우므로 쓰지 않음). */
  async requestStop(pane: string): Promise<boolean> {
    const l = this.labels[pane];
    if (!this.leadPaneId || pane === this.leadPaneId || !l || l.source === 'fallback') return false;
    return this.sendInput(this.leadPaneId, `Please shut down the teammate named ${l.name}.`);
  }

  /** 팀 매핑 갱신. 첫 기록 읽기가 길어져도 다음 회차와 겹쳐 오래된 결과가 나중에 쓰이지 않게 한 번에 하나만 돈다. */
  private async pollTeam(): Promise<void> {
    if (this.teamPolling) return;
    this.teamPolling = true;
    try {
      await this.pollTeamOnce();
    } finally {
      this.teamPolling = false;
    }
  }

  private async pollTeamOnce(): Promise<void> {
    // 매핑이 확정되면 ~/.claude 전수 파싱을 10초 간격으로 줄인다(새 칸이 생겨 %N이 보이면 다시 1.5초)
    const settled = this.leadSessionId !== null && this.panes.size > 0 && [...this.panes.keys()].every((p) => this.labels[p] && this.labels[p].source !== 'fallback');
    const now = Date.now();
    if (settled && now - this.lastTeamPoll < TEAM_POLL_SETTLED_MS) return;
    this.lastTeamPoll = now;
    try {
      const sid = await findLeadSessionId(this.session, this.leadPaneId);
      if (sid && sid !== this.leadSessionId) {
        this.leadSessionId = sid;
        this.leadSessionIds = appendLeadId(this.leadSessionIds, sid);
        // teamName은 여기서 바꾸지 않는다: /clear 뒤에도 팀 폴더는 팀을 만든 때의 이름 그대로라 아래 후보 확인이 정한다
        // 분리 뒤에도 메타로 이 세션의 대화 ID를 알 수 있게(탭 없는 세션 판정·히스토리 클릭 재연결)
        this.writeMeta();
        log('info', `[${this.session}] lead session ${sid.slice(0, 8)}`);
        this.emitState();
      }
      // 팀 폴더 이름은 팀을 만든 때의 리드 대화 ID라 지금 ID와 다를 수 있다. 후보를 매번 앞에서부터 확인해
      // 새 팀 설정이 생기거나 한 번 읽기에 실패해도 다음 회차에 맞는 팀으로 돌아온다
      const fromLog = await this.transcriptTeamName();
      let cfg: TeamConfig | null = null;
      let name: string | null = null;
      for (const n of new Set([fromLog, this.leadSessionId ? teamNameFor(this.leadSessionId) : null, this.teamName])) {
        cfg = n ? await readTeamConfig(n) : null;
        if (cfg) {
          name = n;
          break;
        }
      }
      if (!cfg && this.leadSessionId) {
        const found = await findTeamConfig([...this.leadSessionIds, this.leadSessionId]);
        if (found) ({ name, config: cfg } = found);
      }
      const renamed = name !== null && name !== this.teamName;
      if (renamed) {
        log('info', `[${this.session}] team=${name}${name === fromLog ? ' (lead transcript)' : ''}`);
        this.teamName = name;
      }
      if (JSON.stringify(cfg) !== JSON.stringify(this.teamConfig)) {
        this.teamConfig = cfg;
        this.relabel();
        this.emitState();
      } else if (renamed) {
        this.emitState();
      }
    } catch (e) {
      log('warn', `[${this.session}] team poll: ${errMsg(e)}`);
    }
  }

  /** 리드 대화 기록에서 이어 읽은 팀 이름(대화 ID가 바뀌면 처음부터). 읽기 실패는 이번 회차만 지난 값으로 넘긴다. */
  private async transcriptTeamName(): Promise<string | null> {
    const sid = this.leadSessionId;
    if (!sid) return null;
    const prev = this.transcriptTeam?.sid === sid ? this.transcriptTeam.scan : null;
    try {
      const scan = await scanTranscriptTeam(sid, prev);
      this.transcriptTeam = scan ? { sid, scan } : null;
      return scan?.name ?? null;
    } catch (e) {
      log('warn', `[${this.session}] lead transcript read: ${errMsg(e)}`);
      return prev?.name ?? null;
    }
  }

  private relabel(): void {
    const { labels, cache } = resolveLabels({
      panes: [...this.panes.keys()], leadPaneId: this.leadPaneId, leadName: this.leadName,
      config: this.teamConfig, cache: this.labelCache, hints: this.hook.hints,
    });
    this.labels = labels;
    if (JSON.stringify(cache) !== JSON.stringify(this.labelCache)) {
      this.labelCache = cache;
      this.saveCache();
    }
  }

  /** POLL_MS 회차: 칸 목록 맞추기와 리드 컨텍스트 읽기(타이머 하나로 같이). */
  private pollTick(): void {
    this.scheduleRefresh(0);
    void this.pollCtx();
  }

  /**
   * 리드 컨텍스트 기록 읽기(POLL_MS 회차마다, 비동기·한 번에 하나). 없으면(ENOENT) 비우고, 그 밖의 읽기 실패는 지난 값을 지킨다
   * (잠김은 곧 풀린다). 화면 글자(정수)가 마지막으로 낸 상태와 달라질 때만 상태를 낸다. Never rejects.
   */
  private async pollCtx(): Promise<void> {
    if (this.ctxPolling || this.closing || this.purpose !== 'conversation' || !this.ctxWritable) return;
    this.ctxPolling = true;
    try {
      const t0 = Date.now();
      let raw = '';
      try {
        raw = await readFile(this.ctxFile, 'utf8');
        this.ctxRec = parseCtxRecord(raw);
        this.ctxReadError = null;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code ?? 'unknown';
        if (code === 'ENOENT') {
          this.ctxRec = null;
          this.ctxReadError = null;
        } else if (code !== this.ctxReadError) {
          this.ctxReadError = code;
          log('warn', `[${this.session}] lead context read failed: ${code}`);
        }
      }
      const note = slowIoNote('lead context', Date.now() - t0, raw.length, 'async');
      if (note) log('warn', `[${this.session}] ${note}`);
      // 읽는 사이 분리·종료됐으면 닫힌 탭 상태를 다시 보내지 않는다. 읽는 사이 리드 ID가 바뀌어도 마지막으로 낸 값과 비교하므로 놓치지 않는다
      const ctx = this.state().leadCtx;
      if (!this.closing && (ctx === null ? null : Math.round(ctx)) !== this.ctxEmitted) this.emitState();
    } catch (e) {
      log('warn', `[${this.session}] lead context: ${errMsg(e)}`);
    } finally {
      this.ctxPolling = false;
    }
  }

  /** hook 기록 읽기. 읽기가 진행 중이면 새로 시작하지 않고 그 읽기를 돌려준다(겹친 회차가 같은 기록을 두 번 적용하지 않게). Never rejects. */
  private pollHooks(): Promise<void> {
    if (this.hookReading) return this.hookReading;
    const run = this.readHooks().catch((e: unknown) => log('warn', `[${this.session}] hook events: ${errMsg(e)}`)).finally(() => { this.hookReading = null; });
    this.hookReading = run;
    return run;
  }

  /** 지금 이후에 시작한 읽기를 기다린다: 진행 중인 읽기는 방금 붙은 기록 전에 크기를 봤을 수 있어 끝난 뒤 한 번 더 읽는다. */
  private async pollHooksFresh(): Promise<void> {
    if (this.hookReading) await this.hookReading;
    await this.pollHooks();
  }

  private async readHooks(): Promise<void> {
    const t0 = Date.now();
    let size = 0;
    try { size = (await stat(this.hookEventsFile)).size; } catch { return; }
    // stat·open·read 시간(진단, 호출당 한 줄). 비동기라 main을 막지 않으므로 동기 경고와 구분한다
    const noteSlow = (): void => {
      const note = slowIoNote('hook events', Date.now() - t0, size, 'async');
      if (note) log('warn', `[${this.session}] ${note}`);
    };
    if (size < this.hookOffset) this.hookOffset = 0;
    if (size === this.hookOffset) return noteSlow();
    let text = '';
    let fh: FileHandle | null = null;
    try {
      fh = await open(this.hookEventsFile, 'r');
      const buf = Buffer.alloc(size - this.hookOffset);
      const { bytesRead } = await fh.read(buf, 0, buf.length, this.hookOffset);
      const lastNl = buf.subarray(0, bytesRead).lastIndexOf(0x0a);
      if (lastNl < 0) return;
      text = buf.subarray(0, lastNl + 1).toString('utf8');
      this.hookOffset += lastNl + 1;
    } catch (e) {
      log('warn', `[${this.session}] hook events read failed: ${errMsg(e)}`);
      return;
    } finally {
      await fh?.close().catch(() => undefined);
      noteSlow();
    }
    // 읽는 사이 분리·종료됐으면 닫힌 탭 상태를 다시 보내지 않는다(동기 읽기일 때는 타이머 정리 뒤 읽기가 없었다)
    if (this.closing) return;
    const recs = text.split('\n').map(parseHookLine).filter((r): r is HookRecord => r !== null);
    // 복원 때 수천 건을 재생하면 기록마다 한 줄은 로그만 키운다 → 큰 묶음은 요약 한 줄만
    const perRecordLog = recs.length <= HOOK_LOG_PER_RECORD_MAX;
    let touched = false;
    let leadStarted = false;
    // 듣는 곳(사무실 보기 활동 피드)이 있을 때만 모은다
    const applied: { rec: HookRecord; pane: string }[] | null = this.listenerCount('hooks') ? [] : null;
    for (const rec of recs) {
      const pane = applyHookRecord(this.hook, rec, this.leadPaneId, this.leadName);
      if (pane) touched = true;
      if (pane && applied) applied.push({ rec, pane });
      if (rec.event === 'SessionStart' && pane !== null && pane === this.leadPaneId) leadStarted = true;
      if (perRecordLog) log('info', `[${this.session}] hook ${rec.event}${rec.notificationType ? `/${rec.notificationType}` : ''} pane=${pane ?? '?'} (env pane=${rec.pane ?? '-'})`);
    }
    // 리드의 새 대화 시작(/clear·재개 등) → sessionId가 바뀌었을 수 있어 바로 다시 확인(묶음당 한 번)
    if (leadStarted) {
      // 새로 뜬 리드일 수 있어 지난 pid로 도구 도중 종료를 판정하지 않게 한다
      this.leadPids = [];
      this.lastTeamPoll = 0;
      void this.pollTeam();
    }
    if (touched) {
      this.relabel();
      this.emitState();
    }
    if (applied?.length) this.emit('hooks', applied);
    if (!perRecordLog) log('info', `[${this.session}] hook ${recs.length} records replayed in ${Date.now() - t0} ms`);
  }

  private writeMeta(): void {
    writeSessionMeta(this.opts.dataDir, {
      session: this.session, folder: this.opts.folder, leadPaneId: this.leadPaneId, leadCommand: this.opts.leadCommand,
      createdAt: this.createdAt, resumeSessionId: this.resumeSessionId ?? undefined,
      leadSessionId: this.leadSessionId ?? undefined,
      ...(this.leadSessionIds.length ? { leadSessionIds: this.leadSessionIds } : {}),
      ...(this.purpose === 'login' ? { purpose: 'login' as const } : {}),
    });
  }

  private loadCache(): void {
    try {
      const c = JSON.parse(readFileSync(this.cacheFile, 'utf8')) as Record<string, PaneLabel>;
      if (c && typeof c === 'object') this.labelCache = c;
    } catch { /* 캐시 없음 */ }
  }

  private saveCache(): void {
    // 동기 I/O 시간 진단(hook 읽기 뒤 relabel에서도 불린다). 세션 메타 저장은 writeJsonAtomic이 따로 잰다
    const t0 = Date.now();
    let bytes = 0;
    try {
      mkdirSync(join(this.opts.dataDir, 'cache'), { recursive: true });
      const text = JSON.stringify(this.labelCache, null, 2);
      bytes = Buffer.byteLength(text);
      writeFileSync(this.cacheFile, text);
    } catch (e) {
      log('warn', `[${this.session}] label cache save failed: ${errMsg(e)}`);
    }
    const note = slowIoNote('label cache save', Date.now() - t0, bytes);
    if (note) log('warn', `[${this.session}] ${note}`);
  }

  private stopTimers(): void {
    for (const t of this.resyncAgainTimers.values()) clearTimeout(t);
    this.resyncAgainTimers.clear();
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  /**
   * 카드 [다시 연결] 버튼. 재연결 대기 중이면 기다리지 않고 바로 다시 시도하고, 루프가 없는 끝남(ended) 상태면
   * 실제로 1회 시도한다(세션이 정말 없으면 그대로 ended). 종료·분리 중이거나 이미 시도 중이면 아무것도 하지 않는다.
   */
  reconnectNow(): void {
    this.reconnectDelay = 1000;
    if (this.reconnecting) {
      this.wakeReconnect?.();
      return;
    }
    if (this.closing || this.terminating || this.client || this.status !== 'ended') return;
    void this.reconnectLoop(true);
  }

  /** 현재 control mode 프로세스 ID(통합 테스트에서 끊김 재현용). */
  get controlPid(): number | undefined {
    return this.client?.pid;
  }

  /** 연결만 끊는다(psmux 세션은 유지 = detach). */
  detach(): void {
    this.closing = true;
    this.stopTimers();
    this.client?.close();
    this.client = null;
  }

  /** psmux 세션까지 종료하고 이 세션의 앱 파일(메타·캐시·hook)을 지운다(명시적 종료·테스트 정리 전용). */
  async kill(): Promise<void> {
    this.detach();
    // 뒤에서 돌던 PATH 갱신(psmux CLI)이 끝난 뒤 닫는다: 업데이트 전 닫기 뒤에 psmux 프로세스가 남아 exe 교체를 막지 않게
    await this.shimPending;
    const r = await psmuxCli(this.opts.psmux, ['kill-session', '-t', this.session]);
    log('info', `[${this.session}] kill-session code=${r.code}`);
    // 세션이 남아 있으면 앱 파일을 지우지 않는다(다음 실행 때 복원·정리 대상)
    // 확인하지 못한 경우(unknown)도 지우지 않는다
    if ((await checkSessionPresence(this.opts.psmux, this.session)) === 'missing') removeSessionFiles(this.opts.dataDir, this.session);
  }

  /**
   * 탭 종료: 리드에서 Claude Code가 돌고 있으면 팀 종료를 요청하고, 팀원 칸이 사라지거나 제한 시간이 지나면 세션을 끝낸다.
   *
   * Returns:
   *   종료 요청 메시지를 보냈는지.
   */
  async terminate(): Promise<boolean> {
    if (this.terminating) return false;
    this.terminating = true;
    this.emitState();
    // 탭 없이 막 붙어 바로 종료하는 경우(히스토리 "세션 종료…")는 칸 목록·승인 대기 기록을 아직 읽지 않았으므로 먼저 맞춘다
    if (this.client && this.panes.size === 0) {
      await this.refresh();
      if (this.opts.hookCommand) await this.pollHooksFresh();
    }
    let requested = false;
    const lead = this.leadPaneId;
    const cmd = lead ? this.panes.get(lead)?.command ?? '' : '';
    // 리드 칸이 셸뿐이면(Claude 종료됨) 요청할 상대가 없으므로 바로 종료
    if (lead && this.client && !this.leadGone && multilineModeFor(cmd) !== 'ctrlj') {
      // 리드가 권한 승인 프롬프트에 떠 있으면 텍스트+Enter가 기본 선택지(승인)로 처리될 수 있다 → 먼저 Esc로 닫는다.
      // 승인 대기 표시는 hook 이벤트가 정리하게 두고 여기서는 지우지 않는다
      if (this.hook.waiting[lead] !== undefined) {
        await this.runCommands(tokensToCommands(lead, xtermDataToTokens('\x1b')));
        log('info', `[${this.session}] terminate: lead was waiting for approval; sent Escape first`);
        await new Promise((r) => setTimeout(r, 300));
      }
      requested = await this.deliver(lead, 'Please shut down all teammates and clean up the team now. The session will be closed right after.', false);
      log('info', `[${this.session}] terminate: shutdown request sent=${requested}`);
      const until = Date.now() + TERMINATE_WAIT_MS;
      while (requested && Date.now() < until && [...this.panes.keys()].some((p) => p !== lead)) {
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    // 기다리는 사이 밖에서 detach됐으면(앱 종료) 세션은 남긴다: "앱을 끄면 탭 없는 연결은 끊고 세션은 남는다"
    if (this.closing) return requested;
    await this.kill();
    return requested;
  }
}
