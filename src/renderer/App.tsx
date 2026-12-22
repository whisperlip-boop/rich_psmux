// 앱 루트: [사이드바 240] | [탭 바 36 / 카드 그리드]. 탭별 상태(레이아웃·비율·활성 카드·카드 자리)를 따로 기억하고
// 세션 이름 키로 앱 데이터에 저장해 재시작 후에도 복원한다.

import { useEffect, useMemo, useRef, useState } from 'preact/hooks';

import type { AddonDef, AddonLabels } from '../shared/addonApi';
import type { AccountDto, DetachedSessionDto, HistoryDto, HistoryItemDto, OpenResult, RunningDto, TabStateDto, UpdateItemId, UpdateStateDto, UsageDto } from '../shared/api';
import { leadAgentName } from '../shared/agents';
import { getLang, stripEndPunct, type Lang, type MsgKey } from '../shared/i18n';
import { clampSidebarWidth, SIDEBAR_DEFAULT_W } from '../shared/sidebar';
import { addDirCommand, DragHoverTracker, INSERT_EVENT, mentionsFor, type InsertDetail } from '../shared/attach';
import { createAddonRuntime, LABELS_EN, loadAddonScript, resolveLabels, type AddonRuntime } from './addonHost';
import { AboutDialog } from './components/AboutDialog';
import { AccountArea } from './components/AccountArea';
import { AgentsDialog } from './components/AgentsDialog';
import { CardGrid } from './components/CardGrid';
import { LanguageDialog } from './components/LanguageDialog';
import { OfficeView } from './components/OfficeView';
import { EndSessionDialog, LogoutDialog, RenameDialog, stopSessionMessage, TrashDialog, trashMessage } from './components/MenuDialogs';
import { SessionsDialog } from './components/SessionsDialog';
import { SettingsDialog } from './components/SettingsDialog';
import { Sidebar } from './components/Sidebar';
import { SidebarHandle } from './components/SidebarHandle';
import { TabBar } from './components/TabBar';
import { UpdateCard } from './components/UpdateCard';
import { shownCtx, UsageArea } from './components/UsageArea';
import { useDialogKeys } from './dialog';
import { DEFAULT_FILTER, displayTitle, isFreshTab, originalTitle, parseFilter, stopTarget, tabConversationId, type HistoryFilter, type StopTarget } from './history';
import { applyLang, t, tx } from './i18n';
import { safeIpc } from './ipc';
import { DEFAULT_TAB_UI, folderName, layoutFromCode, officeShown, tabTitles, type LayoutId, type TabUi } from './layout';
import { errorNotice, type ErrorNotice } from './notice';
import { updateSlots, type Slot } from './slots';
import { addDirLeadPane, agentEvents, clipName, ctrlWAllowed, endedWaits, insertByCreatedAt, markUnread, nextActiveAfterClose, normalizeSavedTabUi, remindWait, settleDone, tabAcceptsInput, TabTimers, toSavedTabUi, waitKey, type AgentEvent } from './tabs';
import { applyTheme } from './theme';
import { disposeTab, disposeTerminal, isAppShortcut, resetUpdateTerminal, setActiveTab, setTerminalFont, wireTerminalEvents } from './terminals';
import { cardState, UPDATE_TAB } from './update';

const INFO_LABELS: Record<string, MsgKey> = {
  session: 'info.session', folder: 'info.folder', pane: 'info.pane', window: 'info.window', size: 'info.size', command: 'info.command',
  name: 'info.name', agentType: 'info.agentType', mapping: 'info.mapping', team: 'info.team', lead: 'info.lead',
};

/** 제목줄 로고(빌드가 넣는 40×40 data URL, 테스트 등 번들 밖에서는 빈 값). */
const LOGO_URL = typeof __LOGO_DATA_URL__ === 'string' ? __LOGO_DATA_URL__ : '';
const CANCEL_BTN = '.modal__actions .btn-secondary';

/** 세션 끊기 확인 창 상태: 대화와 확인 창을 열 때 정한 대상(문구·끊는 중 표시용). */
interface StopAsk {
  item: HistoryItemDto;
  target: StopTarget;
  /** main이 강제 종료를 제안한 pid(psmux 세션이 목록에 없음). 확인하면 force로 다시 요청한다. */
  forcePid?: number;
}

/** 앱 루트 컴포넌트. */
export function App() {
  const [tabs, setTabs] = useState<Record<string, TabStateDto>>({});
  const [order, setOrder] = useState<string[]>([]);
  const [active, setActive] = useState<string | null>(null);
  const [ui, setUi] = useState<Record<string, TabUi>>({});
  const [bannerDone, setBannerDone] = useState<Record<string, boolean>>({});
  /** 탭별 Windows 알림 끄기(탭 우클릭 메뉴, 세션 이름 키로 저장). */
  const [muted, setMuted] = useState<Record<string, boolean>>({});
  /** 리드가 차례를 끝냈는데 아직 보지 않은 탭. 그 탭을 창이 활성인 채로 보면 지운다(저장하지 않음). */
  const [unread, setUnread] = useState<ReadonlySet<string>>(new Set());
  const [recent, setRecent] = useState<string[]>([]);
  const [homeDir, setHomeDir] = useState('');
  const [busy, setBusy] = useState(false);
  /** 오류 배너(메시지 + 그래도 이어가기 대상). setError는 항상 통째로 교체한다(이어가기 대상은 지워짐). */
  const [notice, setNotice] = useState<ErrorNotice | null>(null);
  const setError = (message: string | null): void => setNotice(errorNotice(message));
  /** 실행 중으로 보여 거부된 대화(오류 줄의 "그래도 이어가기"로 강제 이어가기). */
  /** "그래도 이어가기" 확인 대화상자 대상 대화. */
  const [confirmForce, setConfirmForce] = useState<string | null>(null);
  /** 파일 드래그 중 놓을 대상 카드(활성 탭 안). */
  const [drop, setDrop] = useState<{ tabId: string; pane: string } | null>(null);
  /** 카드 아래 입력 막대 표시(설정). 끄면 터미널에 직접 입력하고 파일 드롭은 터미널 입력 줄에 글자로 넣는다. */
  const [showInputBar, setShowInputBar] = useState(true);
  const [info, setInfo] = useState<Record<string, string | number | null> | null>(null);
  const [confirmEnd, setConfirmEnd] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [account, setAccount] = useState<AccountDto | null>(null);
  const [usage, setUsage] = useState<UsageDto | null>(null);
  /** 계정 메뉴에서 연 대화상자. */
  const [dialog, setDialog] = useState<'settings' | 'language' | 'agents' | 'sessions' | 'about' | null>(null);
  /** UI 언어. 문구는 shared/i18n의 현재 언어를 읽고, 이 state는 바뀔 때 전체를 다시 그리는 용도(main.tsx가 첫 렌더 전에 적용). */
  const [lang, setLangState] = useState<Lang>(getLang);
  /** 현재 리드 명령(새 세션 메뉴·첫 화면의 "리더" 표시). */
  const [leadCommand, setLeadCommand] = useState<string | null>(null);
  /** 히스토리 항목 메뉴 대화상자. */
  const [renaming, setRenaming] = useState<HistoryItemDto | null>(null);
  /** 삭제 확인: item = 대화 하나, group = 폴더 그룹(지울 대화 ID·건너뛸 수). */
  const [trashing, setTrashing] = useState<{ item: HistoryItemDto | null; group: { name: string; ids: string[]; skipped: number } | null; extra: number; folders: number; busy: boolean } | null>(null);
  /** 세션 끊기 확인 대상과 끊는 중인 대상 키(alias로 묶인 두 행이 같은 세션이라 세션 이름·pid 기준). */
  const [stopAsk, setStopAsk] = useState<StopAsk | null>(null);
  const [stopping, setStopping] = useState<ReadonlySet<string>>(new Set());
  /** 탭 없는 앱 세션 끊기 확인 대상. */
  const [stopDetachedAsk, setStopDetachedAsk] = useState<DetachedSessionDto | null>(null);
  /** 로그아웃 확인. */
  const [logoutOpen, setLogoutOpen] = useState<{ busy: boolean } | null>(null);
  const [loginBusy, setLoginBusy] = useState(false);
  /** 사이드바 전체 접힘(ui-state.json에 저장). */
  const [sidebarHidden, setSidebarHidden] = useState(false);
  const sidebarHiddenRef = useRef(false);
  /** 사이드바 폭(px, ui-state.json에 저장). */
  const [sidebarWidth, setSidebarWidth] = useState(SIDEBAR_DEFAULT_W);
  /** 히스토리 필터(ui-state.json에 저장). */
  const [historyFilter, setHistoryFilter] = useState<HistoryFilter>(DEFAULT_FILTER);
  const [history, setHistory] = useState<HistoryDto>({ status: 'loading', items: [] });
  const [running, setRunning] = useState<RunningDto[]>([]);
  /** 탭 없는 앱 세션: 있을 때만 사이드바 맨 위 그룹. */
  const [detached, setDetached] = useState<DetachedSessionDto[]>([]);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  /** 업데이트 확인·실행 상태(main 원본). */
  const [upd, setUpd] = useState<UpdateStateDto | null>(null);
  /** 업데이트 표 체크(확인이 끝날 때마다 업데이트 가능 행으로 다시 계산, 그 사이 사용자가 바꾼 값은 유지). */
  const [updChecked, setUpdChecked] = useState<Set<UpdateItemId>>(new Set());
  const updCheckedAt = useRef<number | null | undefined>(undefined);
  /** @update 카드가 있는 탭(세션 탭 ID 또는 UPDATE_TAB). 없으면 null. */
  const [updHost, setUpdHost] = useState<string | null>(null);
  const updHostRef = useRef<string | null>(null);
  updHostRef.current = updHost;
  /** 시작 시 업데이트 배너를 닫았는지(이번 실행 동안). */
  const [updBannerDone, setUpdBannerDone] = useState(false);
  /** Update 탭 ×: 카드 [닫기]와 같은 처리(실행 중이면 중단 확인)를 카드에 요청하는 횟수. */
  const [updCloseReq, setUpdCloseReq] = useState(0);
  /** 추가 기능(등록 값 + 창구). 오류가 나면 null(이번 실행 동안 토글 없이 카드만, 저장된 보기는 그대로). */
  const [addon, setAddon] = useState<{ def: AddonDef; rt: AddonRuntime } | null>(null);
  /** 등록한 추가 기능이 꺼졌는지(오류 줄 안내는 실행마다 한 번). */
  const addonFailed = useRef(false);
  const panesSeen = useRef<Record<string, Set<string>>>({});
  // 탭별 카드 자리(생성 순서 고정·동명 팀원 자리 재사용). 탭 상태와 같은 렌더에서 함께 반영됨
  const slots = useRef<Record<string, Slot[]>>({});
  /** 앱 데이터에서 읽은 탭 화면 상태(처음 그 탭을 볼 때 적용). */
  const saved = useRef<Record<string, unknown>>({});
  const lastSaved = useRef<Record<string, string>>({});
  const closed = useRef<Set<string>>(new Set());
  const createdAt = useRef<Record<string, number>>({});
  /**
   * 시작 복원 중 활성 탭을 자동으로 고르는 중인지. 복원 탭은 붙는 순서대로 오므로, 사용자가 아직 누르지 않았으면 가장 먼저 만든 탭을
   * 활성으로 맞춘다(예전처럼 init에 모두 실려 올 때와 같은 결과). 첫 클릭·키 입력이나 복원 완료 때 끈다(쓰는 중인 탭을 빼앗지 않게).
   */
  const autoActive = useRef(true);
  /** 탭별 직전 상태(렌더 전에 상태가 여러 번 와도 알림이 겹치지 않게 렌더와 별개로 바로 갱신)와 처음 본 시각. */
  const lastState = useRef<Record<string, TabStateDto>>({});
  const firstSeen = useRef<Record<string, number>>({});
  /** 탭별 차례 끝 대기 타이머(settleDone: DONE_SETTLE_MS마다 doneDecision으로 다시 판단). */
  const doneTimers = useRef(new TabTimers());
  /** 탭·칸별 승인 대기 다시 알림 타이머(remindWait: 대기가 끝나거나 탭을 닫으면 취소). */
  const waitTimers = useRef(new TabTimers());
  // 키 처리기에서 최신 값을 쓰기 위한 참조
  // 토글 툴팁·하단 영역 문구는 추가 기능이 현재 언어로 준다(본체는 i18n 키를 늘리지 않음, 틀린 항목은 고정 영어)
  const addonLabels: AddonLabels | null = useMemo(() => (addon ? resolveLabels(addon.def, lang) : null), [addon, lang]);
  const addonReady = !!addon;
  const live = useRef({ order, active, ui, busy, tabs, showInputBar, muted, addon, addonReady, addonLabels });
  live.current = { order, active, ui, busy, tabs, showInputBar, muted, addon, addonReady, addonLabels };

  /** 탭 바와 같은 표시 이름(같은 폴더면 "이름 (2)", 로그인 탭은 고정 이름). */
  const tabName = (s: TabStateDto): string => {
    if (s.purpose === 'login') return t('tab.login');
    const ids = live.current.order.filter((id) => id === s.tabId || live.current.tabs[id]);
    const i = ids.indexOf(s.tabId);
    return i < 0 ? folderName(s.folder) : tabTitles(ids.map((id) => (id === s.tabId ? s : live.current.tabs[id]).folder))[i];
  };

  /** Windows 알림 요청: 창이 비활성이고 탭 알림이 켜져 있을 때만(설정은 main이 확인). 이름은 잘라 제목 길이 제한을 넘지 않게. */
  const notifyAgent = (s: TabStateDto, pane: string, body: MsgKey): void => {
    if (document.hasFocus() || live.current.muted[s.tabId]) return;
    const agent = s.panes.find((p) => p.paneId === pane)?.label.name ?? '';
    window.ctd.notify(s.tabId, pane, t('notify.title', { tab: clipName(tabName(s)), agent: clipName(agent) }), t(body));
  };

  /**
   * 차례 끝·승인 대기. 승인 대기 알림은 바로. 리드 차례 끝은 팀이 조용해질 때까지 기다린 뒤(settleDone, 팀 실행 중 리드가 팀원 메시지마다
   * 차례를 끝내는 소음 방지) 그때 보고 있지 않으면 읽지 않음 표시(알림 설정·끄기와 무관)와 Windows 알림 요청. 새 차례 끝은 기다림을 대신한다.
   * 승인 대기가 5분 이어지면 같은 알림 경로로 한 번 더 알린다(remindWait).
   */
  const onAgentEvents = (s: TabStateDto, evs: AgentEvent[]): void => {
    const approval = evs.find((e) => e.kind === 'approval');
    if (approval) notifyAgent(s, approval.pane, 'notify.approval');
    for (const e of evs) {
      if (e.kind === 'approval') remindWait(waitTimers.current, s.tabId, e.pane, () => lastState.current[s.tabId], (cur) => notifyAgent(cur, e.pane, 'notify.stillWaiting'));
    }
    const done = evs.find((e) => e.kind === 'done');
    const doneAt = s.panes.find((p) => p.paneId === done?.pane)?.doneAt;
    if (!done || doneAt == null) return;
    settleDone(doneTimers.current, s.tabId, doneAt, () => lastState.current[s.tabId], Date.now, (cur) => {
      setUnread((u) => markUnread(u, cur.tabId, [done], document.hasFocus() && live.current.active === cur.tabId));
      notifyAgent(cur, done.pane, 'notify.done');
    });
  };

  const applyTab = (s: TabStateDto): void => {
    if (closed.current.has(s.tabId)) return; // 닫은 탭의 늦은 상태
    // 처음 보는 탭: 저장된 레이아웃·비율·카드 자리 복원
    if (!(s.tabId in slots.current)) {
      const sv = normalizeSavedTabUi(saved.current[s.session]);
      slots.current[s.tabId] = sv.slots;
      setUi((x) => (x[s.tabId] ? x : { ...x, [s.tabId]: sv.ui }));
      if (sv.bannerDone) setBannerDone((b) => ({ ...b, [s.tabId]: true }));
      // 같은 실행 안에서 분리 후 다시 연 탭은 메모리 값이 최신(saved는 시작 때 읽은 값이라 그 뒤 알림 켜기·끄기를 모름)
      setMuted((m) => (s.tabId in m ? m : { ...m, [s.tabId]: sv.muted }));
    }
    firstSeen.current[s.tabId] ??= Date.now();
    const evs = agentEvents(lastState.current[s.tabId], s, firstSeen.current[s.tabId]);
    for (const p of endedWaits(lastState.current[s.tabId], s)) waitTimers.current.cancel(waitKey(s.tabId, p));
    lastState.current[s.tabId] = s;
    if (evs.length) onAgentEvents(s, evs);
    // 사라진 칸의 터미널 폐기
    const prev = panesSeen.current[s.tabId] ?? new Set<string>();
    const now = new Set(s.panes.map((p) => p.paneId));
    for (const p of prev) if (!now.has(p)) disposeTerminal(s.tabId, p);
    panesSeen.current[s.tabId] = now;
    slots.current[s.tabId] = updateSlots(slots.current[s.tabId] ?? [], s.panes.map((p) => ({ paneId: p.paneId, name: p.label.source === 'fallback' ? null : p.label.name })));
    // 첫 팀원 카드가 생기면 이어가기 안내 배너를 숨긴다
    // 리드 칸 확정 전 상태(leadPaneId null)에서는 판단하지 않는다(리드 칸을 팀원으로 오인)
    if (s.resumeSessionId && s.leadPaneId && s.panes.some((p) => p.paneId !== s.leadPaneId)) setBannerDone((b) => (b[s.tabId] ? b : { ...b, [s.tabId]: true }));
    // 로그인 탭: 다시 실행 중(실패 해제)이면 닫았던 실패 배너를 되살려, 또 실패하면 다시 보이게 한다
    if (s.purpose === 'login' && !s.loginFailed) {
      setBannerDone((b) => {
        if (!b[s.tabId]) return b;
        const next = { ...b };
        delete next[s.tabId];
        return next;
      });
    }
    setTabs((t) => ({ ...t, [s.tabId]: s }));
    createdAt.current[s.tabId] = s.createdAt;
    setOrder((o) => insertByCreatedAt(o, s.tabId, s.createdAt, (x) => createdAt.current[x]));
    setActive((a) => {
      if (a === null) return s.tabId;
      const at = createdAt.current[a];
      return autoActive.current && at !== undefined && s.createdAt < at ? s.tabId : a;
    });
  };

  const removeTab = (tabId: string): void => {
    closed.current.add(tabId);
    disposeTab(tabId);
    delete panesSeen.current[tabId];
    delete slots.current[tabId];
    delete lastSaved.current[tabId];
    for (const p of endedWaits(lastState.current[tabId], undefined)) waitTimers.current.cancel(waitKey(tabId, p));
    delete lastState.current[tabId];
    delete firstSeen.current[tabId];
    doneTimers.current.cancel(tabId);
    setUnread((u) => {
      if (!u.has(tabId)) return u;
      const n = new Set(u);
      n.delete(tabId);
      return n;
    });
    const { order: o, active: a } = live.current;
    // @update 카드가 있던 탭이 닫히면(업데이트 전 세션 정리 등) 카드는 Update 탭으로 옮긴다(D8)
    if (updHostRef.current === tabId) {
      setUpdHost(UPDATE_TAB);
      setActive(UPDATE_TAB);
    } else {
      setActive(nextActiveAfterClose(o, tabId, a));
    }
    setOrder((x) => x.filter((id) => id !== tabId));
    setTabs((t) => {
      const n = { ...t };
      delete n[tabId];
      return n;
    });
  };

  const runOpen = async (fn: () => Promise<OpenResult>, sessionId: string | null = null): Promise<boolean> => {
    if (live.current.busy) return false;
    setNotice(null);
    setBusy(true);
    const r = await safeIpc(fn, { ok: false, error: t('app.openFailed') } as OpenResult, undefined, t('action.openSession'));
    setBusy(false);
    if (!r.ok) {
      // 이어가기 대상은 실행 중으로 보여 거부된 이어가기에서만 붙는다
      setNotice(errorNotice(r.error ?? t('app.openFailed'), r.canForce && sessionId ? sessionId : null));
      return false;
    }
    if (r.warning) setError(r.warning);
    // 사용자가 연 탭: 뒤늦게 붙은 복원 탭이 활성을 가져가지 않게
    autoActive.current = false;
    if (r.tab) {
      closed.current.delete(r.tab.tabId);
      applyTab(r.tab);
      setActive(r.tab.tabId);
    } else if (r.tabId) {
      setActive(r.tabId);
    }
    return true;
  };

  /** 새 세션. folder가 없으면 폴더 대화상자, plain이면 에이전트 없이 `claude`만(탭 바 ▾ 메뉴). */
  const startSession = async (folder?: string, plain = false): Promise<void> => {
    if (live.current.busy) return;
    setError(null);
    const f = folder ?? (await safeIpc(() => window.ctd.pickFolder(), null, setError, t('action.pickFolder')));
    if (!f) return;
    if (await runOpen(() => window.ctd.newSession(f, plain))) {
      setRecent((rs) => [f, ...rs.filter((x) => x.toLowerCase() !== f.toLowerCase())].slice(0, 10));
    }
  };

  const openConversation = (sessionId: string, force = false): void => {
    void runOpen(() => window.ctd.openHistory(sessionId, force), sessionId);
  };

  /** 탭 안에서 첨부를 받을 카드: 지정 칸 → 활성 카드 → 리드 → 첫 카드. 입력을 받을 수 없는 탭이면 null. */
  const targetPane = (tabId: string, hovered: string | null): string | null => {
    const t = live.current.tabs[tabId];
    if (!tabAcceptsInput(t)) return null;
    const has = (p: string | null | undefined): p is string => !!p && t.panes.some((x) => x.paneId === p);
    const cand = [hovered, live.current.ui[tabId]?.activePane, t.leadPaneId, t.panes[0]?.paneId];
    return cand.find(has) ?? null;
  };

  const insertInto = (detail: InsertDetail): void => {
    window.dispatchEvent(new CustomEvent<InsertDetail>(INSERT_EVENT, { detail }));
  };

  /** 폴더 추가: 리드 카드 입력창에 /add-dir <경로>(따옴표 없음, 입력창이 비어 있을 때만). */
  const addDir = async (tabId: string): Promise<void> => {
    const lead = addDirLeadPane(live.current.tabs[tabId]);
    if (!lead) return;
    const dir = await safeIpc(() => window.ctd.pickAddDir(), null, setError, t('action.pickFolder'));
    if (!dir) return;
    // 선택 창이 열려 있는 동안 리드 칸이 끝났거나 탭이 끊기거나 닫혔을 수 있다
    if (addDirLeadPane(live.current.tabs[tabId]) !== lead) {
      setError(t('app.addDirBusy'));
      return;
    }
    const q = addDirCommand(dir);
    if (!q.ok) {
      setError(q.reason);
      return;
    }
    insertInto({ tabId, pane: lead, text: q.text, command: true });
  };

  /** 대화 ID·이어가기 명령 복사(성공은 조용히, 실패만 오류 줄). */
  const copyHistory = (item: HistoryItemDto, what: 'id' | 'resume'): void => {
    void safeIpc(() => window.ctd.copyHistory(item.sessionId, what), false, setError, t('action.copy'));
  };

  /** 사용량 ↻. IPC 자체가 실패하면 영역 안 한 줄로 알린다. */
  /** 이름 변경 저장(빈 값 = 원래 제목). */
  const saveRename = (item: HistoryItemDto, title: string): void => {
    setRenaming(null);
    void safeIpc(() => window.ctd.renameHistory(item.key, title), false, setError, t('action.rename'));
  };
  const setArchived = (item: HistoryItemDto, archived: boolean): void => {
    void safeIpc(() => window.ctd.archiveHistory(item.key, archived), false, setError, t(archived ? 'action.archive' : 'action.unarchive'));
  };
  /** 삭제: main에서 함께 옮길 파일 수·삭제 가능 여부를 먼저 확인하고 확인 창을 연다. */
  const askTrash = async (item: HistoryItemDto): Promise<void> => {
    const p = await safeIpc(() => window.ctd.trashPreview(item.sessionId), null, setError, t('action.trashPreview'));
    if (!p) return;
    if (!p.ok) {
      setError(p.error ?? t('app.cantDelete'));
      return;
    }
    setTrashing({ item, group: null, extra: p.extra, folders: p.folders, busy: false });
  };
  /** 폴더 그룹 삭제: 보이는 대화 중 지울 수 있는 것만 main이 고른다. 하나도 없으면 사유를 오류 줄로 알린다. */
  const askTrashGroup = async (name: string, items: HistoryItemDto[]): Promise<void> => {
    const p = await safeIpc(() => window.ctd.trashGroupPreview(items.map((it) => it.sessionId)), null, setError, t('action.trashPreview'));
    if (!p) return;
    if (!p.ok || !p.sessionIds?.length) {
      setError(p.error ?? t('app.cantDelete'));
      return;
    }
    setTrashing({ item: null, group: { name, ids: p.sessionIds, skipped: p.skipped ?? 0 }, extra: p.extra, folders: p.folders, busy: false });
  };
  const doTrash = async (): Promise<void> => {
    const cur = trashing;
    if (!cur || cur.busy) return;
    setTrashing({ ...cur, busy: true });
    const { item, group } = cur;
    const r = await safeIpc(() => (group ? window.ctd.trashGroup(group.ids) : window.ctd.trashHistory(item?.sessionId ?? '')), null, setError, t('action.trash'));
    setTrashing(null);
    if (r && !r.ok) setError(r.error ?? t('app.trashFailed'));
    // 지운 행(대화상자를 연 요소)이 사라지면 포커스가 body로 가므로 목록의 첫 항목으로 옮긴다
    window.setTimeout(() => {
      if (document.activeElement === document.body) document.querySelector<HTMLElement>('.hist [data-nav]')?.focus();
    }, 0);
  };
  /** 세션 끊기 확인 열기: 지금 실행 목록으로 대상(문구용)을 정한다. 그새 대상이 없어졌으면 열지 않고 오류 줄로 알린다. */
  const askStop = (item: HistoryItemDto): void => {
    const target = stopTarget(item.sessionId, tabList, running);
    // main의 'not-running' 안내와 같은 문구(그새 끝났거나 탭으로 열림)
    if (target) setStopAsk({ item, target });
    else setError(t('stop.notRunning'));
  };
  /** 세션 끊기: 실패는 오류 줄 한 줄. 끊는 중에는 같은 대상을 다시 요청하지 않는다(main도 같은 작업으로 묶음). */
  const doStop = async ({ item, target, forcePid }: StopAsk): Promise<void> => {
    setStopAsk(null);
    if (stopping.has(target.key)) return;
    setStopping((s) => new Set(s).add(target.key));
    // 확인 창을 띄운 사이 상태가 바뀌었어도 main에 보내 거부 사유를 안내받는다(대상은 main이 다시 찾음)
    const r = await safeIpc(() => window.ctd.terminateHistory(item.sessionId, forcePid !== undefined), null, setError, t('action.stopSession'));
    setStopping((s) => {
      const n = new Set(s);
      n.delete(target.key);
      return n;
    });
    // psmux 세션이 없으면 강제 종료를 한 번 더 묻는다. 그사이 어떤 대화상자든(.modal: 앱의 모든 확인 창 공용) 열려 있으면 그 위에 띄우지 않고
    // 오류 줄로만 알린다(사용자가 읽고 있는 다른 창에서 이 pid의 종료를 확인하지 않게). pid가 바뀌어 다시 제안되면 새 pid로 다시 묻는다
    if (r && !r.ok && r.forcePid !== undefined && document.querySelector('.modal') === null) setStopAsk({ item, target, forcePid: r.forcePid });
    else if (r && !r.ok) setError(r.error ?? t('stop.error'));
  };
  /** 탭 없는 앱 세션 다시 연결(새 탭). */
  const attachDetached = (d: DetachedSessionDto): void => {
    void runOpen(() => window.ctd.attachDetached(d.session));
  };
  /** 탭 없는 앱 세션 끊기(doStop과 같은 패턴, 끊는 중 키 = 세션 이름). */
  const doStopDetached = async (d: DetachedSessionDto): Promise<void> => {
    setStopDetachedAsk(null);
    if (stopping.has(d.session)) return;
    setStopping((s) => new Set(s).add(d.session));
    const r = await safeIpc(() => window.ctd.stopDetached(d.session), null, setError, t('action.stopSession'));
    setStopping((s) => {
      const n = new Set(s);
      n.delete(d.session);
      return n;
    });
    if (r && !r.ok) setError(r.error ?? t('stop.error'));
  };
  const doLogout = async (): Promise<void> => {
    if (!logoutOpen || logoutOpen.busy) return;
    setLogoutOpen({ busy: true });
    const r = await safeIpc(() => window.ctd.logout(), null, setError, t('action.logout'));
    setLogoutOpen(null);
    if (!r) return;
    setAccount(r.account);
    if (!r.ok) setError(r.error ?? t('app.logoutFailed'));
    else if (r.notice) setError(r.notice);
  };
  const doLogin = async (): Promise<void> => {
    if (loginBusy) return;
    setLoginBusy(true);
    await runOpen(() => window.ctd.login());
    setLoginBusy(false);
  };
  /**
   * 언어 선택(대화상자 항목): main에 저장(검증·main 문구 언어 전환·탭 상태 다시 보내기)한 뒤 화면 전체에 바로 적용한다.
   * 지금 언어를 다시 고르면 저장하지 않는다(설정 파일에 사용자가 고른 값만 남기는 규칙 유지).
   */
  const pickLanguage = async (next: Lang): Promise<void> => {
    setDialog(null);
    if (next === lang) return;
    const r = await safeIpc(() => window.ctd.setLanguage(next), null, setError, t('action.changeLanguage'));
    if (!r) return;
    if (!r.ok) {
      if (r.error) setError(r.error);
      return;
    }
    applyLang(r.language);
    setLangState(r.language);
  };

  /**
   * 사이드바 접기·펼치기. 카드 크기는 각 카드의 ResizeObserver가 fit → resize-window로 다시 맞춘다.
   * 누른 버튼이 사라지므로 반대쪽 버튼(펼치기 ↔ 접기)으로 포커스를 옮긴다.
   */
  const toggleSidebar = (): void => {
    // 부수 효과(저장·포커스)는 상태 업데이터 밖에서. 키 처리기는 오래된 클로저라 ref로 현재 값을 읽는다
    const next = !sidebarHiddenRef.current;
    sidebarHiddenRef.current = next;
    setSidebarHidden(next);
    window.ctd.saveSidebarCollapsed(next);
    window.setTimeout(() => document.querySelector<HTMLElement>(next ? '.tabbar__expand' : '.sidebar__toggle')?.focus(), 0);
  };

  const refreshUsage = async (): Promise<void> => {
    const u = await safeIpc(() => window.ctd.refreshUsage(), null);
    setUsage((prev) => u ?? (prev ? { ...prev, error: t('usage.fetchFailed') } : prev));
  };

  const detach = (tabId: string): void => {
    if (live.current.tabs[tabId]?.terminating) return; // 종료 처리 중(Ctrl+W 포함)
    void safeIpc(() => window.ctd.detachTab(tabId), false, setError, t('action.detachTab'));
  };

  useEffect(() => {
    const offs: (() => void)[] = [];
    // init은 세션 복원을 기다리지 않고, 복원 탭은 붙는 대로 tab:state로 온다. 그래서 init을 부르기 전에 구독하고,
    // init 응답 전에 온 이벤트는 쌓아 두었다가 저장된 탭 화면 상태(saved)를 읽은 직후, init 값보다 먼저 온 순서대로 적용한다
    let early: (() => void)[] | null = [];
    const later = <A extends unknown[]>(fn: (...a: A) => void) => (...a: A): void => {
      if (early) early.push(() => fn(...a));
      else fn(...a);
    };
    const listOffs = [
      window.ctd.onTabState(later(applyTab)),
      window.ctd.onTabClosed(later(removeTab)),
      window.ctd.onHistory(later(setHistory)),
      window.ctd.onRunning(later(setRunning)),
      window.ctd.onDetached(later(setDetached)),
      window.ctd.onUsage(later(setUsage)),
      window.ctd.onAccount(later(setAccount)),
    ];
    offs.push(...listOffs);
    // 카드가 생기기 전 칸 출력은 terminals.ts 대기 버퍼에 쌓이고, 카드가 생기면 capture-pane 재동기화로 다시 그린다
    wireTerminalEvents();
    // 첫 클릭·키 입력 뒤에는 복원 탭이 와도 활성 탭을 바꾸지 않는다
    const userActed = (): void => { autoActive.current = false; };
    window.addEventListener('pointerdown', userActed, { capture: true, once: true });
    window.addEventListener('keydown', userActed, { capture: true, once: true });
    offs.push(() => {
      window.removeEventListener('pointerdown', userActed, { capture: true });
      window.removeEventListener('keydown', userActed, { capture: true });
    });
    void safeIpc(() => window.ctd.init(), null, (m) => setError(t('app.restart', { msg: stripEndPunct(m) })), t('action.startApp')).then((init) => {
      if (!init) {
        // 시작 실패: 예전처럼 탭·목록을 반영하지 않는다(쌓인 이벤트를 버리고 구독 해제)
        early = null;
        listOffs.forEach((f) => f());
        return;
      }
      // 쌓인 이벤트는 init 응답 이전에 보낸 것(init 값과 같거나 더 오래됨): 저장된 탭 화면 상태만 먼저 읽고 반영한 뒤 init 값으로 덮는다
      // (반대로 하면 탭 상태가 과거로 돌아가 지난 승인 알림이 다시 뜰 수 있음)
      saved.current = init.uiState.tabs;
      const queued = early ?? [];
      early = null;
      queued.forEach((f) => f());
      setTerminalFont(init.fontSize, init.fontFamily);
      applyTheme(init.theme);
      setShowInputBar(init.showInputBar);
      setAccount(init.account);
      setUsage(init.usage);
      void safeIpc(() => window.ctd.updateState(), null).then((s) => { if (s) setUpd(s); });
      offs.push(window.ctd.onUpdateState(setUpd));
      setRecent(init.recentFolders);
      setHomeDir(init.homeDir);
      setCollapsed(new Set(init.uiState.collapsed));
      setSidebarHidden(init.uiState.sidebarCollapsed === true);
      sidebarHiddenRef.current = init.uiState.sidebarCollapsed === true;
      setSidebarWidth(clampSidebarWidth(init.uiState.sidebarWidth));
      setHistoryFilter(parseFilter(init.uiState.historyFilter));
      void safeIpc(() => window.ctd.getLeadCommand(), null).then(setLeadCommand);
      setHistory(init.history);
      setRunning(init.running);
      setDetached(init.detached);
      init.tabs.forEach(applyTab);
      // 추가 기능: 등록되면 PIXEL 토글이 생긴다. 실패·시간 초과면 아무것도 바뀌지 않는다(카드만)
      if (init.addon) {
        void loadAddonScript(init.addon).then((def) => {
          if (!def) return;
          setAddon({ def, rt: createAddonRuntime({
            selectPane: (tabId, pane) => {
              if (live.current.tabs[tabId]?.panes.some((p) => p.paneId === pane)) setUi((x) => ({ ...x, [tabId]: { ...(x[tabId] ?? DEFAULT_TAB_UI), activePane: pane } }));
            },
            selectTab: (tabId) => {
              if (!live.current.tabs[tabId]) return;
              autoActive.current = false;
              setActive(tabId);
            },
            activeTab: () => live.current.active,
          }, init.addon?.styleUrl ?? null) });
        });
      }
      // 복원이 끝나기 전에는 빈 화면 안내(세션 시작 버튼)를 띄우지 않는다. 복원이 끝나면 활성 탭 자동 선택도 끝낸다
      void safeIpc(() => window.ctd.restored(), undefined).then(() => {
        autoActive.current = false;
        setReady(true);
      });
      // 알림 클릭: main이 창을 앞으로 가져온 뒤 그 탭·카드로 전환(이미 닫은 탭이면 무시)
      offs.push(window.ctd.onFocusPane((tabId, pane) => {
        const tb = live.current.tabs[tabId];
        if (!tb) return;
        autoActive.current = false;
        setActive(tabId);
        if (tb.panes.some((p) => p.paneId === pane)) setUi((x) => ({ ...x, [tabId]: { ...(x[tabId] ?? DEFAULT_TAB_UI), activePane: pane } }));
      }));
      // 설정 저장 즉시 적용: 글꼴·크기·테마·입력 막대(카드 본문이 커지면 카드의 ResizeObserver가 fit)
      offs.push(window.ctd.onAppearance((a) => {
        setTerminalFont(a.fontSize, a.fontFamily);
        applyTheme(a.theme);
        setShowInputBar(a.showInputBar);
      }));
    });
    return () => offs.forEach((f) => f());
  }, []);

  // 창 전체 드래그앤드롭: 파일·폴더를 놓으면 대상 카드 입력창 커서 위치에 @"경로"(공백 구분). 놓은 곳이 카드면 그 카드, 아니면 활성 카드.
  // 입력 막대를 숨겼으면 같은 글을 그 카드의 터미널 입력 줄에 넣는다(Enter 없음)
  useEffect(() => {
    const isFiles = (e: DragEvent): boolean => !!e.dataTransfer && [...e.dataTransfer.types].includes('Files');
    const hoveredPane = (e: DragEvent, tabId: string): string | null => {
      const card = (e.target as Element | null)?.closest?.('.card') as HTMLElement | null;
      return card && card.closest(`.tab-page[data-tab="${CSS.escape(tabId)}"]`) ? card.dataset.pane ?? null : null;
    };
    // 취소(Esc·창 밖) 때 dragleave 짝이 안 맞아 점선이 남는 문제: 창 밖 이탈 즉시 + dragover 1초 없으면 해제(안전망. 경계에서 dragover가 200ms 넘게 빠질 수 있음)
    const hover = new DragHoverTracker(() => setDrop(null));
    const onEnter = (e: DragEvent): void => {
      if (isFiles(e)) hover.enter();
    };
    const onOver = (e: DragEvent): void => {
      if (!isFiles(e)) return;
      e.preventDefault(); // 기본 동작(파일 열기·이동) 막기
      hover.over();
      const a = live.current.active;
      const pane = a ? targetPane(a, hoveredPane(e, a)) : null;
      if (e.dataTransfer) e.dataTransfer.dropEffect = pane ? 'copy' : 'none';
      setDrop((d) => (pane && a ? (d && d.tabId === a && d.pane === pane ? d : { tabId: a, pane }) : null));
    };
    const onLeave = (e: DragEvent): void => {
      if (!isFiles(e)) return;
      hover.leave(e.relatedTarget === null);
    };
    const onEnd = (): void => hover.reset();
    const onDrop = (e: DragEvent): void => {
      if (!isFiles(e)) return;
      e.preventDefault();
      hover.reset();
      const a = live.current.active;
      const pane = a ? targetPane(a, hoveredPane(e, a)) : null;
      if (!a || !pane) {
        setError(t(a ? 'app.tabNoInput' : 'app.openSessionFirst'));
        return;
      }
      const toTerminal = !live.current.showInputBar;
      // 터미널에 직접 넣을 때 승인 대기 중인 칸은 글자가 선택지로 읽힐 수 있어 거부(main도 다시 확인)
      if (toTerminal && live.current.tabs[a]?.panes.some((p) => p.paneId === pane && p.waiting)) {
        setError(t('app.dropWaiting'));
        return;
      }
      const files = [...(e.dataTransfer?.files ?? [])];
      const paths = files.map((f) => window.ctd.pathForFile(f));
      const missing = paths.filter((p) => !p).length;
      const m = mentionsFor(paths.filter(Boolean));
      const problems = [...m.rejected, ...(missing ? [t('app.dropPathUnread', { n: missing })] : [])];
      if (problems.length) setError(problems.join('\n'));
      if (!m.text) return;
      setUi((x) => ({ ...x, [a]: { ...(x[a] ?? DEFAULT_TAB_UI), activePane: pane } }));
      if (!toTerminal) {
        insertInto({ tabId: a, pane, text: m.text });
        return;
      }
      // 끝 공백: 다음 입력이 경로에 붙지 않게(입력 막대의 insertAt과 같은 목적)
      void safeIpc(() => window.ctd.typeText(a, pane, `${m.text} `), null, setError, t('action.sendMessage')).then((ok) => {
        if (ok === false) setError(t(live.current.tabs[a]?.panes.some((p) => p.paneId === pane && p.waiting) ? 'app.dropWaiting' : 'app.tabNoInput'));
      });
    };
    window.addEventListener('dragenter', onEnter, true);
    window.addEventListener('dragover', onOver, true);
    window.addEventListener('dragleave', onLeave, true);
    window.addEventListener('drop', onDrop, true);
    window.addEventListener('dragend', onEnd, true);
    return () => {
      hover.dispose();
      window.removeEventListener('dragenter', onEnter, true);
      window.removeEventListener('dragover', onOver, true);
      window.removeEventListener('dragleave', onLeave, true);
      window.removeEventListener('drop', onDrop, true);
      window.removeEventListener('dragend', onEnd, true);
    };
  }, []);

  // "그래도 이어가기" 확인 창·종료 확인 창: 취소 포커스, Esc 닫기, 닫히면 연 버튼으로 포커스 복귀
  useDialogKeys(!!confirmForce, () => setConfirmForce(null), CANCEL_BTN);
  useDialogKeys(!!confirmEnd, () => setConfirmEnd(null), CANCEL_BTN);
  // 칸 정보 창도 같은 처리(동적 autoFocus는 Chromium이 무시)
  useDialogKeys(!!info, () => setInfo(null));

  // 업데이트 확인이 끝날 때마다(캐시 포함) 체크를 업데이트 가능 행으로 다시 맞춘다(D4 기본 체크)
  useEffect(() => {
    if (!upd || updCheckedAt.current === upd.checkedAt) return;
    updCheckedAt.current = upd.checkedAt;
    setUpdChecked(new Set(upd.rows.filter((r) => r.status === 'available').map((r) => r.id)));
  }, [upd?.checkedAt]);

  /**
   * 업데이트 시작됨: 앱 정보를 닫고 @update 카드를 연다. psmux·PowerShell 7 실행은 세션을 모두 닫았으므로 항상 Update 탭(§9.2-4,
   * tab:closed 반영 순서에 기대지 않음). Claude Code만이면 활성 세션 탭 그리드 맨 뒤, 탭이 없거나 사무실 보기면 Update 탭(D8).
   */
  const openUpdateCard = (needsClose: boolean): void => {
    setDialog(null);
    const { active: a, tabs: tb, ui: u, addonReady: ready } = live.current;
    const host = !needsClose && a && tb[a] && !officeShown(ready, u[a], tb[a]) ? a : UPDATE_TAB;
    setUpdHost(host);
    setActive(host);
  };
  const closeUpdateCard = (): void => {
    setUpdHost(null);
    resetUpdateTerminal();
    if (live.current.active === UPDATE_TAB) setActive(live.current.order[0] ?? null);
  };

  // @update 카드는 카드 그리드에만 붙는다: 카드가 있는 탭이 사무실 보기가 되면(토글·추가 기능 등록) Update 탭으로 옮긴다
  useEffect(() => {
    if (updHost && updHost !== UPDATE_TAB && officeShown(addonReady, ui[updHost], tabs[updHost])) setUpdHost(UPDATE_TAB);
  }, [updHost, ui, tabs, addonReady]);

  /**
   * 등록한 추가 기능의 오류(mountOffice·update·setPortraitHost가 던짐): 이번 실행 동안 토글을 숨기고 모든 탭을 카드로, 오류 줄에 한 번 알린다.
   * 사무실 탭이 여러 개면 같은 렌더에서 여러 번 불릴 수 있어 처음 한 번만 처리한다. logged = reportFailure(main이 이미 한 줄 남김).
   */
  const failAddon = (e: unknown, logged = false): void => {
    if (!logged) console.error(`addon failed, cards only until restart: ${e instanceof Error ? e.message : String(e)}`);
    if (addonFailed.current) return;
    addonFailed.current = true;
    setError((live.current.addonLabels ?? LABELS_EN).failed);
    live.current.addon?.rt.dispose();
    setAddon(null);
  };
  useEffect(() => { addon?.rt.setUsage(usage); }, [addon, usage]);

  /** PIXEL 토글: 탭의 보기를 카드 ↔ 사무실로(탭별 저장). */
  const togglePixel = (tabId: string): void => {
    setUi((x) => {
      const u = x[tabId] ?? DEFAULT_TAB_UI;
      return { ...x, [tabId]: { ...u, view: u.view === 'office' ? 'cards' : 'office' } };
    });
  };

  // 활성 탭만 터미널에 그린다(비활성 탭은 버퍼만)
  useEffect(() => setActiveTab(active), [active]);

  // 탭 화면 상태 저장(세션 이름 키). 바뀐 탭만 보낸다
  useEffect(() => {
    for (const id of order) {
      const t = tabs[id];
      const u = ui[id];
      if (!t || !u) continue;
      const v = toSavedTabUi(u, slots.current[id] ?? [], !!bannerDone[id], !!muted[id]);
      const j = JSON.stringify(v);
      if (lastSaved.current[id] === j) continue;
      lastSaved.current[id] = j;
      window.ctd.saveTabUi(t.session, v);
    }
  }, [ui, tabs, order, bannerDone, muted]);

  // 읽지 않음 해제: 그 탭이 활성이고 창이 활성일 때(탭 전환 또는 창으로 돌아옴)
  useEffect(() => {
    const clear = (): void => {
      const a = live.current.active;
      if (!a || !document.hasFocus()) return;
      setUnread((u) => {
        if (!u.has(a)) return u;
        const n = new Set(u);
        n.delete(a);
        return n;
      });
    };
    clear();
    window.addEventListener('focus', clear);
    return () => window.removeEventListener('focus', clear);
  }, [active]);

  // 단축키. 캡처 단계에서 먼저 받아 터미널과 충돌하지 않게 한다.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const inTerm = !!(document.activeElement as HTMLElement | null)?.closest('.xterm');
      const k = e.key.toLowerCase();
      const { order: o, active: a } = live.current;
      if (e.ctrlKey && !e.altKey && k === 'tab') {
        e.preventDefault();
        if (o.length > 1 && a) {
          const i = o.indexOf(a);
          setActive(o[(i + (e.shiftKey ? o.length - 1 : 1)) % o.length]);
        }
        return;
      }
      // Ctrl+T / Ctrl+W 는 터미널 밖에서만(Claude Code의 Ctrl+T 작업 목록과 충돌 방지), Shift를 더하면 항상
      if (e.ctrlKey && !e.altKey && k === 't' && (e.shiftKey || !inTerm)) {
        e.preventDefault();
        void startSession();
        return;
      }
      // Ctrl+W는 탭 바·사이드바(텍스트 입력 제외)에서만, Ctrl+Shift+W는 항상
      if (e.ctrlKey && !e.altKey && k === 'w' && (e.shiftKey || ctrlWAllowed(document.activeElement))) {
        e.preventDefault();
        if (a) detach(a);
        return;
      }
      // Ctrl+Shift+B: 사이드바 접기·펼치기(터미널 포커스여도 앱이 처리, isAppShortcut)
      if (e.ctrlKey && e.shiftKey && !e.altKey && k === 'b') {
        e.preventDefault();
        toggleSidebar();
        return;
      }
      const lay = e.ctrlKey && e.shiftKey && !e.altKey ? layoutFromCode(e.code) : null;
      if (lay !== null) {
        e.preventDefault();
        // 사무실 보기에서는 1~5가 없으므로 무시(저장된 레이아웃은 그대로)
        if (a && !officeShown(live.current.addonReady, live.current.ui[a], live.current.tabs[a])) setLayout(a, lay);
        return;
      }
      if (e.key === 'F6' && isAppShortcut(e)) {
        e.preventDefault();
        cycleZone(e.shiftKey);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  const setLayout = (tabId: string, layout: LayoutId): void => {
    setUi((x) => ({ ...x, [tabId]: { ...(x[tabId] ?? DEFAULT_TAB_UI), layout } }));
  };

  const toggleGroup = (key: string): void => {
    setCollapsed((c) => {
      const n = new Set(c);
      if (n.has(key)) n.delete(key);
      else n.add(key);
      window.ctd.saveCollapsed([...n]);
      return n;
    });
  };

  // F6: 사이드바 → 탭 바 → 활성 카드 입력창 순으로 구역 이동
  const cycleZone = (back: boolean): void => {
    const { active: a, ui: u } = live.current;
    const targets: (() => HTMLElement | null)[] = [
      () => document.querySelector<HTMLElement>('.sidebar button:not(:disabled)'),
      () => document.querySelector<HTMLElement>('.tab.is-active') ?? document.querySelector<HTMLElement>('.tab-new'),
      () => {
        const page = a ? document.querySelector<HTMLElement>(`.tab-page[data-tab="${CSS.escape(a)}"]`) : null;
        const pane = a ? u[a]?.activePane : null;
        const card = (pane && page?.querySelector<HTMLElement>(`.card[data-pane="${CSS.escape(pane)}"]`)) || page?.querySelector<HTMLElement>('.card:not(.card--update)');
        // 카드 안 첫 textarea는 xterm 내부 입력용. 입력 막대를 숨기면 그 터미널 입력으로 간다(@update 터미널은 입력을 받지 않아 제외)
        // 사무실 보기에서 하단 영역을 접으면 카드가 없으므로 펼치기 버튼으로 간다
        return card?.querySelector<HTMLElement>('.composer textarea') ?? card?.querySelector<HTMLElement>('.card__term textarea') ?? page?.querySelector<HTMLElement>('.office__collapse') ?? null;
      },
    ];
    const cur = document.activeElement as HTMLElement | null;
    const zone = cur?.closest('.sidebar') ? 0 : cur?.closest('.tabbar') ? 1 : cur?.closest('.card, .office') ? 2 : -1;
    const next = zone < 0 ? 0 : (zone + (back ? targets.length - 1 : 1)) % targets.length;
    targets[next]()?.focus();
  };

  const showInfo = async (tabId: string, pane: string): Promise<void> => {
    setInfo(await safeIpc(() => window.ctd.paneInfo(tabId, pane), null, setError, t('action.paneInfo')));
  };

  const tabList = order.map((id) => tabs[id]).filter((t): t is TabStateDto => !!t);
  const cur = active ? tabs[active] : undefined;
  const now = new Date();
  const titleOf = (t: TabStateDto): string | null => {
    const id = tabConversationId(t)?.toLowerCase();
    const it = id ? history.items.find((x) => x.sessionId.toLowerCase() === id) : undefined;
    return it ? displayTitle(it, now) : null;
  };
  const endTab = confirmEnd ? tabs[confirmEnd] : undefined;
  const curOffice = !!cur && officeShown(addonReady, ui[cur.tabId], cur);
  // 활동 피드는 보이는 사무실 탭 하나만(대화 기록 읽기도 그 탭만)
  const officeTab = curOffice && cur ? cur.tabId : null;
  useEffect(() => { addon?.rt.setOfficeTab(officeTab); }, [addon, officeTab]);
  const updCard = updHost ? <UpdateCard run={upd?.run ?? null} onClose={closeUpdateCard} closeRequest={updCloseReq} /> : null;
  const updTabState = cardState(upd?.run ?? null);
  const updBanner = !updBannerDone && (upd?.startupAvailable ?? 0) > 0;
  /** 리드 카드 배너: 로그인 탭 실패 안내 또는 이어가기 안내(팀원은 복원되지 않음). */
  const cardBanner = (tab: TabStateDto, dismissed: boolean): string | null => {
    if (tab.purpose === 'login') return tab.loginFailed && !dismissed ? t('banner.loginFailed') : null;
    return tab.resumeSessionId && !dismissed && !tab.panes.some((p) => p.paneId !== tab.leadPaneId) ? t('banner.resume') : null;
  };

  return (
    <div class="shell">
      {/* 앱이 그리는 제목줄(Windows titleBarOverlay): 끌어서 창 이동·더블클릭 최대화. 오른쪽 창 버튼 자리는 비운다. 장식이라 읽지 않음 */}
      <div class="titlebar" aria-hidden="true">
        <div class="titlebar__drag">
          <span class="titlebar__logo" style={{ backgroundImage: `url("${LOGO_URL}")` }} />
          <span class="titlebar__title">Rich psmux</span>
        </div>
      </div>
      <div class="app" style={{ '--sidebar-w': `${sidebarWidth}px` }}>
        <Sidebar history={history} running={running} tabs={tabList} activeConversation={cur ? tabConversationId(cur) : null}
          collapsed={collapsed} onToggle={toggleGroup} onOpen={openConversation} onNew={(f) => void startSession(f)}
          onRetry={() => window.ctd.refreshHistory()} recent={recent} busy={busy}
          onRename={setRenaming} onArchive={setArchived} onCopy={copyHistory} onTrash={(it) => void askTrash(it)} onTrashGroup={(name, items) => void askTrashGroup(name, items)} onStop={askStop} stopping={stopping}
          detached={detached} onAttachDetached={attachDetached} onStopDetached={setStopDetachedAsk}
          hidden={sidebarHidden} onCollapse={toggleSidebar}
          filter={historyFilter} onFilter={(f) => { setHistoryFilter(f); window.ctd.saveHistoryFilter(f); }}
        leadLabel={leadCommand === null ? null : leadAgentName(leadCommand) ?? t('app.leadCustom', { cmd: leadCommand })}
          footer={<>
            <UsageArea usage={usage} loggedIn={account?.loggedIn ?? true} onRefresh={refreshUsage} ctx={shownCtx(account, cur)} />
            <AccountArea account={account} onSettings={() => setDialog('settings')} onLanguage={() => setDialog('language')} onAgents={() => setDialog('agents')} onSessions={() => setDialog('sessions')} onAbout={() => setDialog('about')}
              onLogout={() => setLogoutOpen({ busy: false })} onLogin={() => void doLogin()} loginBusy={loginBusy || busy}
              onRefresh={() => void safeIpc(() => window.ctd.getAccount(), null).then((a) => { if (a) setAccount(a); })} />
          </>} />
        {/* 사이드바 폭 조절(접힌 동안은 숨김, 펼치면 저장된 폭) */}
        {!sidebarHidden && <SidebarHandle width={sidebarWidth} onCommit={(w) => { setSidebarWidth(w); window.ctd.saveSidebarWidth(w); }} />}
        <main class="main">
          <TabBar tabs={tabList} active={active} titleOf={titleOf} onSelect={setActive} onNew={() => void startSession()}
            recent={recent} homeDir={homeDir} busy={busy} onNewPlain={(f) => void startSession(f, true)}
            onDetach={detach} onTerminate={setConfirmEnd} isFresh={(tb) => isFreshTab(tb, history.items)} onExpand={sidebarHidden ? toggleSidebar : null}
            unread={unread} muted={muted} onToggleMute={(id) => setMuted((m) => ({ ...m, [id]: !m[id] }))}
            layout={cur ? (ui[cur.tabId] ?? DEFAULT_TAB_UI).layout : null} onLayout={(l) => { if (cur) setLayout(cur.tabId, l); }}
            extraTab={updHost === UPDATE_TAB ? { id: UPDATE_TAB, label: t('update.tabName'), kind: updTabState === 'running' ? 'working' : updTabState === 'failed' ? 'disconnected' : 'idle' } : null}
            onCloseExtra={() => { setActive(UPDATE_TAB); setUpdCloseReq((n) => n + 1); }}
            pixel={addon && addonLabels && cur && cur.purpose !== 'login' ? { on: curOffice, title: curOffice ? addonLabels.cards : addonLabels.office } : null}
            onPixel={() => { if (cur) togglePixel(cur.tabId); }} />
          {notice && (
            <div class="error-banner" role="alert">
              <span>{notice.message}</span>
              <span class="error-banner__actions">
                {notice.forceSid && <button class="btn-secondary" disabled={busy} onClick={() => setConfirmForce(notice.forceSid)}>{t('app.forceResume')}</button>}
                <button aria-label={t('common.close')} onClick={() => setNotice(null)}>×</button>
              </span>
            </div>
          )}
          {/* 시작 시 업데이트 알림(토스트 아님, 포커스를 가져가지 않음). Tab 순서는 카드 그리드 앞 */}
          {updBanner && (
            <div class="update-banner" role="status" aria-live="polite">
              <span class="card__banner-icon" aria-hidden="true">ℹ</span>
              <span class="update-banner__text">{t('update.bannerText', { n: upd?.startupAvailable ?? 0 })}</span>
              <button class="btn-secondary update-banner__view" onClick={() => { setUpdBannerDone(true); setDialog('about'); }}>{t('update.bannerView')}</button>
              <button class="icon-btn icon-btn--24" title={t('update.bannerDismiss')} aria-label={t('update.bannerDismiss')} onClick={() => setUpdBannerDone(true)}>×</button>
            </div>
          )}
          {tabList.map((t) => {
            const common = {
              tab: t, ui: ui[t.tabId] ?? DEFAULT_TAB_UI, onUi: (u: TabUi) => setUi((x) => ({ ...x, [t.tabId]: u })),
              onInfo: (p: string) => void showInfo(t.tabId, p),
              banner: cardBanner(t, !!bannerDone[t.tabId]),
              onDismissBanner: () => setBannerDone((b) => ({ ...b, [t.tabId]: true })),
              dropPane: drop && drop.tabId === t.tabId ? drop.pane : null, onError: setError, showInputBar,
              onAddDir: addDirLeadPane(t) ? () => void addDir(t.tabId) : null,
            };
            return (
              <div key={t.tabId} class="tab-page" data-tab={t.tabId} role="tabpanel" style={t.tabId === cur?.tabId ? undefined : { display: 'none' }}>
                {/* 사무실 보기는 카드 그리드를 숨기지 않고 내린다(카드가 다시 붙어야 각 칸 터미널이 돌아옴, architecture §4.6) */}
                {addon && addonLabels && officeShown(addonReady, common.ui, t)
                  ? <OfficeView {...common} def={addon.def} host={addon.rt.host} labels={addonLabels} visible={t.tabId === cur?.tabId} onFail={failAddon} />
                  : <CardGrid {...common} slots={slots.current[t.tabId]} extra={updHost === t.tabId ? updCard : null} />}
              </div>
            );
          })}
          {updHost === UPDATE_TAB && (
            <div class="tab-page" data-tab={UPDATE_TAB} role="tabpanel" style={active === UPDATE_TAB ? undefined : { display: 'none' }}>
              <div class="grid-wrap"><div class="grid lay-1 no-main">{updCard}</div></div>
            </div>
          )}
          {ready && !tabList.length && updHost !== UPDATE_TAB && (
            <div class="welcome">
              <h1>Rich psmux</h1>
              <p>{tx('app.welcome', { cmd: <code>{leadCommand ?? 'claude --agent ceo'}</code> })}</p>
              <button class="btn-primary" disabled={busy} onClick={() => void startSession()}>{t(busy ? 'common.opening' : 'common.pickFolder')}</button>
            </div>
          )}
        </main>
        {info && (
          <div class="modal" onClick={() => setInfo(null)}>
            <div class="modal__box" role="dialog" aria-modal="true" aria-label={t('info.title')} onClick={(e) => e.stopPropagation()}>
              <h2>{t('info.title')}</h2>
              <table>
                <tbody>{Object.entries(info).map(([k, v]) => <tr key={k}><th>{k in INFO_LABELS ? t(INFO_LABELS[k]) : k}</th><td>{v ?? '-'}</td></tr>)}</tbody>
              </table>
              <button class="btn-secondary" autoFocus onClick={() => setInfo(null)}>{t('common.close')}</button>
            </div>
          </div>
        )}
        {confirmForce && (
          <div class="modal" onClick={() => setConfirmForce(null)}>
            <div class="modal__box" role="alertdialog" aria-modal="true" aria-label={t('app.forceResume')} onClick={(e) => e.stopPropagation()}>
              <p class="modal__text">{t('app.forceConfirm')}</p>
              <div class="modal__actions">
                <button class="btn-secondary" onClick={() => setConfirmForce(null)}>{t('common.cancel')}</button>
                <button class="btn-danger" onClick={() => { const sid = confirmForce; setConfirmForce(null); openConversation(sid, true); }}>{t('app.resume')}</button>
              </div>
            </div>
          </div>
        )}
        {dialog === 'language' && <LanguageDialog current={lang} onPick={(l) => void pickLanguage(l)} onClose={() => setDialog(null)} />}
        {dialog === 'settings' && <SettingsDialog onClose={() => { setDialog(null); void safeIpc(() => window.ctd.getLeadCommand(), null).then((c) => { if (c !== null) setLeadCommand(c); }); }} />}
      {dialog === 'agents' && <AgentsDialog tabId={cur && cur.purpose !== 'login' ? cur.tabId : null} onClose={() => setDialog(null)} onSaved={setLeadCommand} />}
        {dialog === 'sessions' && (
          <SessionsDialog onClose={() => setDialog(null)} onOpen={(name) => {
            setDialog(null);
            void runOpen(() => window.ctd.openAppSession(name));
          }} />
        )}
        {dialog === 'about' && (
          <AboutDialog state={upd} checked={updChecked} onClose={() => setDialog(null)} onStarted={openUpdateCard}
            onToggle={(id, on) => setUpdChecked((c) => { const n = new Set(c); if (on) n.add(id); else n.delete(id); return n; })} />
        )}
        {renaming && <RenameDialog item={renaming} original={originalTitle(renaming, now)} onSave={(t) => saveRename(renaming, t)} onClose={() => setRenaming(null)} />}
        {trashing && <TrashDialog text={trashing.group ? t('trash.groupMessage', { n: trashing.group.ids.length, folder: trashing.group.name }) : trashMessage(displayTitle(trashing.item as HistoryItemDto, now), trashing.extra)}
          count={trashing.group?.ids.length} skipped={trashing.group?.skipped} folders={trashing.folders} busy={trashing.busy} onConfirm={() => void doTrash()} onClose={() => setTrashing(null)} />}
        {logoutOpen && <LogoutDialog openTabs={tabList.filter((t) => t.purpose !== 'login').length} busy={logoutOpen.busy} onConfirm={() => void doLogout()} onClose={() => setLogoutOpen(null)} />}
        {endTab && (
          <EndSessionDialog label={t('app.endTab')} message={t('app.endTabConfirm')} sub={endTab.folder}
            onClose={() => setConfirmEnd(null)}
            onConfirm={() => { const id = endTab.tabId; setConfirmEnd(null); void safeIpc(() => window.ctd.terminateTab(id), false, setError, t('action.endTeam')); }} />
        )}
        {stopAsk && (
          <EndSessionDialog label={t('app.stopSession')} message={stopSessionMessage(stopAsk.target, stopAsk.forcePid)} sub={displayTitle(stopAsk.item, now)} confirmText={t('app.stop')}
            onClose={() => setStopAsk(null)} onConfirm={() => void doStop(stopAsk)} />
        )}
        {stopDetachedAsk && (
          <EndSessionDialog label={t('app.stopSession')} message={t('stop.askDetached', { name: stopDetachedAsk.session })} sub={stopDetachedAsk.folder} confirmText={t('app.stop')}
            onClose={() => setStopDetachedAsk(null)} onConfirm={() => void doStopDetached(stopDetachedAsk)} />
        )}
      </div>
    </div>
  );
}
