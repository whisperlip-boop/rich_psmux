// main ↔ renderer 공용 타입(preload가 노출하는 window.ctd).

import type { ActivityEvent } from './activity';
import type { Lang } from './i18n';
import type { UsageDto } from './usage';

export type { UsageDto } from './usage';

/** 카드 이름표. */
export interface PaneLabelView {
  name: string;
  color: string;
  textColor: string;
  agentType?: string;
  isLead: boolean;
  source: 'lead' | 'config' | 'hook' | 'cache' | 'fallback';
}

/** 칸 상태. */
export interface PaneViewDto {
  paneId: string;
  windowId: string;
  cols: number;
  rows: number;
  label: PaneLabelView;
  working: boolean;
  waiting: boolean;
  /** 승인 대기를 시작한 hook 시각(epoch ms, 대기 중이 아니면 null). 재연결 때 다시 읽은 오래된 대기를 새 알림으로 보지 않는 기준. */
  waitingAt: number | null;
  /** 마지막 차례 종료(Stop·StopFailure) hook 시각(epoch ms). 없으면 null. 렌더러가 증가를 보고 알림·읽지 않음을 정한다. */
  doneAt: number | null;
}

/** 탭 상태. */
export interface TabStateDto {
  tabId: string;
  session: string;
  folder: string;
  status: 'starting' | 'connected' | 'reconnecting' | 'ended' | 'error';
  leadPaneId: string | null;
  /** 에이전트 없는 Claude만 탭(탭 바 ▾ 메뉴, 리드 명령 `claude`). 탭 툴팁에 표시. */
  plain: boolean;
  teamName: string | null;
  panes: PaneViewDto[];
  error?: string;
  hooksEnabled: boolean;
  /** 리드에서 실행 중인 대화 ID(모르면 null). 사이드바 강조·중복 실행 방지 기준. */
  leadSessionId: string | null;
  /** -r 로 이어간 원래 대화 ID(새 대화면 null). 이어가기 안내 배너 표시 기준. */
  resumeSessionId: string | null;
  /** 리드 칸 종료(세션은 살아 있음). */
  leadGone: boolean;
  /** 리드 칸은 살아 있고 리드 프로그램(Claude Code)만 끝나 셸로 돌아옴(리드 카드 다시 시작 칩). */
  leadExited: boolean;
  /** 종료 처리 중. */
  terminating: boolean;
  createdAt: number;
  /** 탭 용도: 일반 대화 / 로그인 전용(칸에서 claude auth login 실행). */
  purpose: 'conversation' | 'login';
  /** 로그인 탭: 프로세스가 끝났는데 로그인이 확인되지 않음(카드 배너). */
  loginFailed: boolean;
  /** 리드 대화의 컨텍스트 창 사용률(0~100, 사용량 제목 옆 표시). 모르면 null. 추가 기능에는 넘기지 않는다(OfficeView에서 뺌). */
  leadCtx: number | null;
}

/** 사이드바 대화 항목. */
export interface HistoryItemDto {
  sessionId: string;
  /** 제목(없으면 null → 폴더명 + 시각으로 대체 표시). */
  title: string | null;
  cwd: string | null;
  /** 폴더 그룹 키(대소문자 무시). */
  folderKey: string;
  folderName: string;
  mtimeMs: number;
  /** 첫 레코드 시각(없으면 null). 정렬 "생성 날짜"는 없으면 mtimeMs로 대체. */
  createdMs: number | null;
  kind: 'session' | 'lead' | 'sdk';
  /** 이 대화(리드)에 묶인 팀원 대화 파일 수. */
  mates: number;
  /** 앱 저장소 키(`<프로젝트 폴더>/<파일>`, 인덱서 keyOf와 같음). 이름 변경·보관 기준. */
  key: string;
  /** 앱에서 바꾼 표시 이름. 없으면 null. */
  customTitle: string | null;
  /** 보관함에 있는지. */
  archived: boolean;
  /** 검색용: 마지막 git 브랜치·assistant 모델, 첫 사람 입력 앞부분(최대 200자). 없으면 null. */
  gitBranch: string | null;
  model: string | null;
  preview: string | null;
}

/** 히스토리 목록 상태. */
export interface HistoryDto {
  status: 'loading' | 'ready' | 'error';
  items: HistoryItemDto[];
  error?: string;
}

/** 실행 중인 대화(사이드바 ◐ 분리됨 판정용). */
export interface RunningDto {
  sessionId: string;
  psmuxSession: string | null;
  /** 앱이 만든 세션인지. */
  ours: boolean;
  /** Claude Code 프로세스 ID(세션 끊기 확인 문구용, 대상 결정은 main). main은 항상 채운다. */
  pid?: number;
  /** psmux 안에서 실행 중인지(tmux 필드 있음). 있는데 psmuxSession이 null이면 이름 형식이 맞지 않아 끊기 대상이 아니다. */
  inPsmux?: boolean;
}

/** 탭 없는 앱 세션: 탭을 닫았지만 psmux 세션이 살아 있고 대화 기록이 없어 히스토리 행이 없는 세션. 있을 때만 사이드바에 보인다. */
export interface DetachedSessionDto {
  session: string;
  folder: string;
  folderName: string;
  createdAt: number;
  /** Claude만 탭(에이전트 없음)이었는지. */
  plain: boolean;
}

/** 저장된 화면 상태(내용은 렌더러가 검증). */
export interface UiStateDto {
  collapsed: string[];
  tabs: Record<string, unknown>;
  /** 사이드바 전체 접힘. */
  sidebarCollapsed: boolean;
  /** 사이드바 폭(px). */
  sidebarWidth: number;
  /** 히스토리 필터(렌더러가 parseFilter로 검증). */
  historyFilter: Record<string, string>;
}

/** 잠자기 막기: 끔 / 에이전트가 작업하는 동안 / 항상. */
export type KeepAwakeMode = 'off' | 'agent' | 'on';

/** 테마 설정값. system = OS(prefers-color-scheme) 추종. */
export type ThemeMode = 'light' | 'dark' | 'system';

/** 설정 대화상자에서 바꿀 수 있는 값. 경로의 빈 값은 기본값(자동 탐색·~/.claude/projects·psmux 기본 셸). */
export interface EditableSettings {
  psmuxPath: string;
  pwshPath: string;
  leadCommand: string;
  historyDir: string;
  fontFamily: string;
  fontSize: number;
  theme: ThemeMode;
  showSdkSessions: boolean;
  /** 시작 시 업데이트 확인(기본 꺼짐: 켜야만 시작 시 네트워크·명령 호출). */
  checkUpdatesOnStartup: boolean;
  /** 카드 아래 입력 막대 표시(끄면 터미널에 직접 입력). */
  showInputBar: boolean;
  /** 에이전트 차례 끝·승인 대기 때 Windows 알림(창이 활성이 아닐 때만, 소리 없음). */
  notifications: boolean;
  /** 컴퓨터 잠자기 막기(기본 끔). */
  keepAwake: KeepAwakeMode;
  /** 방해 금지 시작·끝(HH:MM 현지 시각, 둘 다 빈 값 = 끔). */
  quietStart: string;
  quietEnd: string;
}

/** 항목별 오류(현재 UI 언어). */
export type SettingsErrors = Partial<Record<keyof EditableSettings, string>>;

/** 설정 대화상자 표시용: 현재 값 + 빈 값일 때 쓰이는 기본값 안내. */
export interface SettingsView {
  values: EditableSettings;
  defaults: { psmuxDetected: string | null; historyDir: string; leadCommand: string; fontFamily: string; fontSize: number };
  /** 마지막 새 세션에서 지금 설정된 PowerShell 경로를 적용하지 못했으면 그 안내(현재 UI 언어). */
  shellWarning: string | null;
}

/** 설정 저장 결과. */
export interface SaveSettingsResult {
  ok: boolean;
  errors: SettingsErrors;
  view?: SettingsView;
}

/** 즉시 적용되는 화면 설정. */
export interface AppearanceDto {
  fontSize: number;
  fontFamily: string;
  theme: ThemeMode;
  showInputBar: boolean;
}

/** 계정 영역: 읽기 전용 표시값만. */
export interface AccountDto {
  email: string | null;
  org: string | null;
  /** 로그인 상태: claude auth status의 loggedIn, 확인 못 하면 이메일 유무. */
  loggedIn: boolean;
  /** PATH에서 claude 실행 파일을 찾았는지(로그인·로그아웃 가능 여부). */
  cliAvailable: boolean;
}

/** 대화 삭제 미리보기: 함께 휴지통으로 갈 다른 파일 수, 삭제할 수 없으면 사유. */
export interface TrashPreviewDto {
  ok: boolean;
  /** 대화 파일 외에 함께 이동할 팀원·서브에이전트 기록 수. */
  extra: number;
  /** 함께 이동할 대화 폴더 수(<대화 ID> 아래 서브에이전트 기록·도구 결과 등). */
  folders: number;
  error?: string;
  /** 폴더 그룹 미리보기만: 건너뛸 대화 수(열림·실행 중·이동 불가), 지울 대화 ID. */
  skipped?: number;
  sessionIds?: string[];
}

/** 대화 삭제 결과. */
export interface TrashResultDto {
  ok: boolean;
  moved: number;
  failed: number;
  /** 실패·거부 안내(현재 UI 언어 한 줄). */
  error?: string;
}

/** 본문 검색 결과. cancelled = 다른 검색·취소로 멈춤(렌더러는 결과를 버림). hits = 찾은 대화와 일치 부분 앞뒤 글. */
export interface ContentSearchResultDto {
  ok: boolean;
  cancelled: boolean;
  hits: { sessionId: string; snippet: string }[];
}

/** 로그 폴더 열기 결과. 실패하면 ok=false와 열려던 경로(안내 문구용). */
export interface OpenLogsResultDto {
  ok: boolean;
  path: string;
}

/** 진단 내보내기 결과. 취소면 canceled=true(안내 없음), 실패면 ok=false·canceled=false. */
export interface ExportDiagnosticsResultDto {
  ok: boolean;
  canceled: boolean;
}

/** 히스토리 "세션 끊기…" 결과. */
export interface HistoryStopDto {
  ok: boolean;
  /** 거부·실패 안내(현재 UI 언어 한 줄). */
  error?: string;
  /** 기록된 psmux 세션은 없고 Claude Code 프로세스(이 pid)는 확인됨: 확인 후 terminateHistory(id, true)로 강제 종료할 수 있다. */
  forcePid?: number;
}

/** 에이전트 정의 하나. */
export interface AgentEntryDto {
  file: string;
  scope: 'global' | 'project';
  name: string | null;
  description: string | null;
  /** 형식 오류 안내(정상이면 null). */
  error: string | null;
  /** 이 에이전트를 리더로 볼 때: 본문에 나오는 목록 이름. */
  referenced: string[];
  /** 본문이 참조하지만 목록에 없는 이름. */
  missing: string[];
}

/** Agents 대화상자 데이터(읽기 전용 조사 결과). */
export interface AgentsDto {
  globalDir: string;
  projectDir: string | null;
  projectFolder: string | null;
  agents: AgentEntryDto[];
  /** 개수 상한(200)으로 일부만 읽음. */
  truncated: boolean;
  teams: { enabled: boolean; source: string | null; teammateMode: string | null };
  leadCommand: string;
  /** 리드 명령이 `claude --agent X`면 X, 아니면 null(직접 지정). */
  leadName: string | null;
}

/** 로그아웃 결과. */
export interface LogoutResultDto {
  ok: boolean;
  error?: string;
  /** 성공했지만 알릴 것(예: 로그아웃됨, CLI 상태 확인 불가). 현재 UI 언어. */
  notice?: string;
  account: AccountDto;
}

/** 열린 psmux 세션 목록 항목. app = 앱이 만든 세션(메타 있음), tabId = 지금 탭으로 열려 있으면 그 탭. */
export interface PsmuxSessionDto {
  name: string;
  app: boolean;
  tabId: string | null;
}

/** 언어 변경 결과. language = 적용된 언어(실패면 바뀌기 전 언어). */
export interface SetLanguageResultDto {
  ok: boolean;
  language: Lang;
  error?: string;
}

/** 앱 정보. */
export interface AppInfoDto {
  version: string;
  electron: string;
  chrome: string;
}

/** 앱 초기값. */
export interface InitDto {
  fontSize: number;
  fontFamily: string;
  theme: ThemeMode;
  showInputBar: boolean;
  account: AccountDto;
  recentFolders: string[];
  /** 사용자 홈 폴더(탭 바 ▾ 메뉴 "홈"). */
  homeDir: string;
  tabs: TabStateDto[];
  history: HistoryDto;
  running: RunningDto[];
  /** 탭 없는 앱 세션. */
  detached: DetachedSessionDto[];
  uiState: UiStateDto;
  /** 사용량: usage.json의 마지막 값. 없으면 세 값 모두 null. */
  usage: UsageDto;
  /** 불러온 추가 기능(없거나 --no-addons면 null). */
  addon: AddonDto | null;
}

/** 검증을 통과한 추가 기능(rpaddon:// 주소는 main이 만든다). */
export interface AddonDto {
  id: string;
  name: string;
  version: string;
  entryUrl: string;
  styleUrl: string | null;
}

/** 세션 열기 결과. tab이 있으면 새로 연 탭, tabId만 있으면 이미 열린 탭으로 전환. */
export interface OpenResult {
  ok: boolean;
  tab?: TabStateDto;
  tabId?: string;
  error?: string;
  /** 실행 중으로 보여 거부했지만 사용자가 확인 후 강제로 이어갈 수 있음(pid 재사용 오판 대비). */
  canForce?: boolean;
  /** 열렸지만 알릴 것이 있음(예: 설정한 셸이 적용되지 않음). 현재 UI 언어. */
  warning?: string;
}

/** 업데이트 확인 대상(표 행 순서 고정: app → pixel → pwsh → psmux → claude). pixel은 그 추가 기능이 설치돼 있을 때만. 이름은 고유명사라 번역하지 않는다. */
export type UpdateItemId = 'app' | 'pixel' | 'pwsh' | 'psmux' | 'claude';
/** 실행 단계 없이 GitHub 릴리스 페이지만 여는 행. */
export type UpdateReleaseId = 'app' | 'pixel';
/** 업데이트 실행 단계(실행 순서 고정: claude → psmux → pwsh). app은 릴리스 페이지만 연다. */
export type UpdateStepId = 'claude' | 'psmux' | 'pwsh';
/** 행 상태: 확인 전 / 확인 중 / 최신 / 업데이트 가능 / 설치됨·적용 대기(PowerShell 7 MSIX, 창을 모두 닫으면 완료) / 미설치 / 공개 릴리스 없음(404, 실패 아님) / 확인 실패. */
export type UpdateRowStatus = 'unknown' | 'checking' | 'latest' | 'available' | 'pending' | 'notInstalled' | 'noRelease' | 'failed';
/** 확인 실패 사유(렌더러가 about.reason.*로 번역). notFound(HTTP 404)는 조회 결과에만 있고 행에는 noRelease 상태로 간다(fetchFail). */
export type UpdateFailReason = 'timeout' | 'network' | 'rateLimited' | 'wingetMissing' | 'unexpected' | 'notFound';

/** 업데이트 표 한 행. 버전이 없으면 null(— 표시). */
export interface UpdateRowDto {
  id: UpdateItemId;
  /** 추가 기능 행의 표시 이름(manifest name). 없으면 고정 이름. */
  name?: string;
  installed: string | null;
  latest: string | null;
  status: UpdateRowStatus;
  reason?: UpdateFailReason;
}

/** 실행 단계 하나의 상태. */
export interface UpdateStepDto {
  id: UpdateStepId;
  status: 'pending' | 'running' | 'ok' | 'failed' | 'skipped';
}

/** 업데이트 실행(한 번에 하나). stopped = 사용자가 중지. */
export interface UpdateRunDto {
  status: 'running' | 'done' | 'stopped';
  steps: UpdateStepDto[];
  /** 종료 코드 0인 단계 중 재확인에서 적용 대기(pending)가 아닌 것. */
  ok: number;
  /** 종료 코드 0이지만 재확인에서 행이 적용 대기(pending)로 남은 단계(재시작 뒤 완료). ok와 겹치지 않는다. */
  staged: number;
  fail: number;
  /** 끝났지만 실행 뒤 재확인이 아직 staged를 정하지 못함(PowerShell 7 단계 성공 시만). 이 동안 요약 대신 확인 중을 보인다. */
  rechecking?: boolean;
}

/** 업데이트 확인·실행 상태(main이 가진 값, 대화상자를 닫았다 열어도 유지). */
export interface UpdateStateDto {
  rows: UpdateRowDto[];
  /** 확인 진행 중(행 하나라도). */
  checking: boolean;
  /** 업데이트 시작 처리 중(psmux 세션 닫는 중). 이 동안 확인·업데이트 버튼은 비활성. */
  starting: boolean;
  /** 마지막 확인 완료 시각(ms, 캐시 포함). 없으면 null. */
  checkedAt: number | null;
  /** 진행 중이거나 마지막으로 끝난 실행. 없으면 null. */
  run: UpdateRunDto | null;
  /** Claude Code 업데이트가 이번 실행에서 성공했는지(재확인 뒤 "재시작 후 적용" 안내). */
  claudeUpdated: boolean;
  /** 시작 시 확인에서 찾은 업데이트 수(설정 켬일 때만, 시작 시 확인 전·실패면 null). 배너 기준. */
  startupAvailable: number | null;
}

/** 업데이트 시작 결과. busy = 이미 실행 중, closeFailed = 세션을 닫지 못해 시작하지 않음, invalid = 실행할 수 없는 항목. */
export interface UpdateStartDto {
  ok: boolean;
  error?: 'busy' | 'closeFailed' | 'invalid';
}

type Unsub = () => void;

/** preload API. */
export interface CtdApi {
  /** 첫 화면 값. 세션 복원을 기다리지 않는다(복원한 탭은 붙는 대로 onTabState로 온다). */
  init(): Promise<InitDto>;
  /** 시작 시 세션 복원(모든 세션 붙기 시도)이 끝나면 resolve. init 뒤에 부른다. */
  restored(): Promise<void>;
  pickFolder(): Promise<string | null>;
  /** 첨부 버튼용 파일 선택(여러 개). 취소면 빈 배열. */
  pickFiles(kind: 'image' | 'any'): Promise<string[]>;
  /** 폴더 추가용 폴더 선택. 취소면 null. */
  pickAddDir(): Promise<string | null>;
  /** 클립보드 이미지를 PNG로 저장하고 경로를 돌려준다. noImage: 읽을 수 있는 이미지가 아예 없음(추측성 붙여넣기에서는 조용히 무시). */
  saveClipboardImage(): Promise<{ ok: boolean; path?: string; error?: string; noImage?: boolean }>;
  /** 드롭한 파일·폴더의 절대 경로(얻지 못하면 빈 문자열). */
  pathForFile(file: File): string;
  /** plain = 에이전트 없이 `claude`만 실행(탭 바 ▾ 메뉴). */
  newSession(folder: string, plain?: boolean): Promise<OpenResult>;
  openHistory(sessionId: string, force?: boolean): Promise<OpenResult>;
  refreshHistory(): void;
  detachTab(tabId: string): Promise<boolean>;
  terminateTab(tabId: string): Promise<boolean>;
  saveCollapsed(folderKeys: string[]): void;
  saveTabUi(session: string, ui: unknown): void;
  /** 사이드바 접힘 저장(ui-state.json). */
  saveSidebarCollapsed(collapsed: boolean): void;
  /** 사이드바 폭 저장(ui-state.json). */
  saveSidebarWidth(width: number): void;
  /** 히스토리 필터 저장(ui-state.json). */
  saveHistoryFilter(filter: unknown): void;
  sendInput(tabId: string, pane: string, text: string): Promise<boolean>;
  sendKeys(tabId: string, pane: string, data: string): void;
  /** 입력 막대를 숨긴 카드에 파일 드롭: 한 줄 글자만 칸에 넣는다(Enter 없음). 승인 대기 중·종료 처리 중이면 false. */
  typeText(tabId: string, pane: string, text: string): Promise<boolean>;
  resizePane(tabId: string, pane: string, cols: number, rows: number): void;
  requestResync(tabId: string, pane: string): void;
  paneInfo(tabId: string, pane: string): Promise<Record<string, string | number | null> | null>;
  requestStop(tabId: string, pane: string, name: string): Promise<boolean>;
  /** 사무실 보기: 탭 활동 피드 구독 켜기·끄기(추가 기능이 있을 때만 main이 받음). */
  subscribeActivity(tabId: string, on: boolean): void;
  onActivity(cb: (tabId: string, events: ActivityEvent[], replay: boolean) => void): Unsub;
  /** 사무실 보기: 칸에 보이는 화면(일반 텍스트, 마지막 60줄). 실패·시간 초과면 null. */
  capturePane(tabId: string, pane: string): Promise<string | null>;
  /** 사무실 보기: 추가 기능 실패 알림(reportFailure)을 app.log 한 줄로(main이 문구를 정리). */
  addonFailed(message: string): void;
  /** 끝난 리드를 같은 칸·폴더에서 다시 실행(resume=true면 -r). 리드가 끝난 상태가 아니면 false. */
  restartLead(tabId: string, resume: boolean): Promise<boolean>;
  reconnect(tabId: string): void;
  onTabState(cb: (s: TabStateDto) => void): Unsub;
  onTabClosed(cb: (tabId: string) => void): Unsub;
  onHistory(cb: (h: HistoryDto) => void): Unsub;
  onRunning(cb: (r: RunningDto[]) => void): Unsub;
  /** 탭 없는 앱 세션 목록이 바뀌었을 때. */
  onDetached(cb: (d: DetachedSessionDto[]) => void): Unsub;
  onOutput(cb: (tabId: string, pane: string, data: Uint8Array) => void): Unsub;
  onResync(cb: (tabId: string, pane: string, data: string) => void): Unsub;
  onSize(cb: (tabId: string, pane: string, cols: number, rows: number) => void): Unsub;
  getSettings(): Promise<SettingsView>;
  /** 지금 UI 언어(설정값, 없으면 Windows 표시 언어를 등록된 모든 언어 중 하나로 매핑, 없으면 FALLBACK_LANG). 첫 렌더 전에 부른다. */
  getLanguage(): Promise<Lang>;
  /** UI 언어 저장·적용(main 문구도 이 언어로 바뀌고 열린 탭 상태를 다시 보낸다). */
  setLanguage(lang: Lang): Promise<SetLanguageResultDto>;
  saveSettings(values: EditableSettings): Promise<SaveSettingsResult>;
  onAppearance(cb: (a: AppearanceDto) => void): Unsub;
  getAccount(): Promise<AccountDto>;
  /** psmux 세션 목록. ok=false면 목록 조회 실패(error에 사유). */
  listSessions(): Promise<{ ok: boolean; sessions: PsmuxSessionDto[]; error?: string }>;
  /** 앱이 만든 세션에 연결(이미 열린 탭이면 그 탭 ID). */
  openAppSession(name: string): Promise<OpenResult>;
  appInfo(): Promise<AppInfoDto>;
  /** 에이전트 알림 요청(Windows 알림, 소리 없음). main이 설정 꺼짐·창 활성이면 무시한다. */
  notify(tabId: string, pane: string, title: string, body: string): void;
  /** 알림 클릭: 그 탭·카드로 전환. */
  onFocusPane(cb: (tabId: string, pane: string) => void): Unsub;
  /** 로그 폴더(<앱 데이터>/logs) 열기. 실패하면 ok=false와 그 경로. */
  openLogs(): Promise<OpenLogsResultDto>;
  /** 진단 내보내기: 저장 대화 상자 → 머리글·크래시 덤프 목록·로그 꼬리(사용자 폴더·인증 값 가림)를 .txt 한 개로. 보내지 않는다. */
  exportDiagnostics(): Promise<ExportDiagnosticsResultDto>;
  /** 사용량 ↻: /api/oauth/usage 1회 조회 후 표시 상태. 실패는 error에 현재 UI 언어 한 줄. */
  refreshUsage(): Promise<UsageDto>;
  onUsage(cb: (u: UsageDto) => void): Unsub;
  /** 히스토리 항목 메뉴: 표시 이름 변경(빈 값이면 원래 제목). */
  renameHistory(key: string, title: string): Promise<boolean>;
  /** 히스토리 항목 메뉴: 대화 ID 또는 이어가기 명령을 클립보드에. */
  copyHistory(sessionId: string, what: 'id' | 'resume'): Promise<boolean>;
  /** 본문 검색(사이드바 Enter): 목록의 대화 파일에서 사람 입력·assistant 텍스트를 찾는다. 새 검색은 이전 검색을 멈춘다. */
  searchContent(query: string): Promise<ContentSearchResultDto>;
  /** 진행 중인 본문 검색 멈춤. */
  cancelContentSearch(): void;
  /** 본문 검색 진행(마친 파일 수, 전체 수). */
  onContentProgress(cb: (done: number, total: number) => void): Unsub;
  /** 보관/보관 해제. */
  archiveHistory(key: string, archived: boolean): Promise<boolean>;
  /** 삭제 전 확인(함께 이동할 파일 수, 삭제 불가 사유). */
  trashPreview(sessionId: string): Promise<TrashPreviewDto>;
  /** 대화와 팀원·서브에이전트 기록을 휴지통으로 이동. */
  trashHistory(sessionId: string): Promise<TrashResultDto>;
  /** 폴더 그룹 삭제 전 확인: 보이는 대화 중 지울 수 있는 것과 건너뛸 수. */
  trashGroupPreview(sessionIds: string[]): Promise<TrashPreviewDto>;
  /** 폴더 그룹의 대화들을 휴지통으로 이동(각각 이동 직전 다시 확인, 막힌 대화는 건너뜀). */
  trashGroup(sessionIds: string[]): Promise<TrashResultDto>;
  /**
   * 세션 끊기: 탭 없는 실행 중 대화를 끝낸다(앱 세션 = 팀 종료 요청 후 kill-session, 외부 psmux = kill-session, psmux 밖 = 프로세스 종료). 대상은 main이 찾고 실행 직전에 다시 확인한다.
   * 기록된 외부 psmux 세션이 목록에 없고 Claude Code 프로세스가 확인되면 ok=false + forcePid(session-gone)를 돌려준다. 사용자가 그 pid로
   * 확인하면 force=true로 다시 보내고, main은 모든 확인을 다시 한 뒤 지금 대상 pid가 제안한 pid와 같을 때만 프로세스를 끝낸다(다르면 새 pid로 다시 제안).
   */
  terminateHistory(sessionId: string, force?: boolean): Promise<HistoryStopDto>;
  /** 탭 없는 앱 세션에 다시 연결(새 탭). */
  attachDetached(session: string): Promise<OpenResult>;
  /** 탭 없는 앱 세션 끊기: 대화 기록이 없으므로 종료 요청 없이 kill-session. */
  stopDetached(session: string): Promise<HistoryStopDto>;
  /** 로그아웃: claude auth logout. */
  logout(): Promise<LogoutResultDto>;
  /** 로그인 탭 열기: 새 탭에서 claude auth login. 이미 있으면 그 탭. */
  login(): Promise<OpenResult>;
  /** Agents 설정: 에이전트 정의·팀 기능 상태(읽기 전용). tabId = 활성 탭(그 작업 폴더의 프로젝트 정의도 읽음). */
  listAgents(tabId: string | null): Promise<AgentsDto>;
  /** 리더 저장: 리드 명령을 `claude --agent <name>`으로. */
  setLeadAgent(name: string): Promise<{ ok: boolean; error?: string; leadCommand?: string }>;
  /** 예시 에이전트 템플릿을 클립보드에. */
  copyAgentTemplate(): Promise<boolean>;
  /** 에이전트 폴더 열기(없으면 ~/.claude). */
  openAgentsFolder(): Promise<boolean>;
  /** 현재 리드 명령(새 세션 메뉴의 "리더: …" 표시). */
  getLeadCommand(): Promise<string>;
  /** 계정 상태가 바뀌었을 때(로그인 탭 성공 등). */
  onAccount(cb: (a: AccountDto) => void): Unsub;
  /** 업데이트 표·실행 상태(24시간 캐시가 있으면 그 결과 포함). 네트워크·명령 호출 없음. */
  updateState(): Promise<UpdateStateDto>;
  /** 업데이트 확인(캐시 무시, 모든 항목 병렬). 진행 중이면 같은 확인을 기다린다. */
  checkUpdates(): Promise<UpdateStateDto>;
  /** 업데이트 전에 닫아야 하는 psmux 세션 수("열린 psmux 세션…" 목록 전체, 앱 밖 세션 포함). 조회 실패면 ok=false. */
  updateSessionCount(): Promise<{ ok: boolean; count: number }>;
  /** 체크한 단계 실행 시작(PowerShell 7·psmux가 있으면 main이 먼저 모든 psmux 세션을 닫는다). */
  startUpdate(steps: UpdateStepId[]): Promise<UpdateStartDto>;
  /** 실행 중지: 현재 프로세스 종료, 남은 단계 미실행. */
  stopUpdate(): void;
  /** Rich psmux(기본) 또는 추가 기능의 릴리스 페이지를 기본 브라우저로(주소는 main 고정값, 알 수 없는 id는 false). */
  openReleasePage(id?: UpdateReleaseId): Promise<boolean>;
  /** 터미널 링크를 기본 브라우저로(main이 http·https만 허용, 그 외는 false). */
  openLink(url: string): Promise<boolean>;
  onUpdateState(cb: (s: UpdateStateDto) => void): Unsub;
  /** 업데이트 명령 출력(stdout·stderr 바이트 그대로). */
  onUpdateOutput(cb: (data: Uint8Array) => void): Unsub;
}
