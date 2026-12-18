// 추가 기능 불러오기: rpaddon:// 스크립트·스타일을 넣고 window.__richPsmuxRegisterAddon(def) 등록을 기다린 뒤 AddonHost 창구를 만든다.
// 추가 기능의 오류가 본체를 깨지 않게 등록 값을 검증하고, 콜백 호출은 모두 try/catch로 감싼다.

import type { ActivityEvent } from '../shared/activity';
import { ADDON_API_VERSION, type AddonDef, type AddonHost, type AddonLabels } from '../shared/addonApi';
import type { AddonDto } from '../shared/api';
import { getLang } from '../shared/i18n';
import type { UsageDto } from '../shared/usage';
import { createUsageRelay } from './usageRelay';

declare global {
  interface Window {
    __richPsmuxRegisterAddon?: (def: unknown) => void;
  }
}

/**
 * 스크립트가 끝내 불러와지지 않을 때(가져오기 멈춤)만 쓰는 안전 시간. 넘으면 추가 기능 없이(카드만).
 * 등록 실패는 load 이벤트로 바로 안다(ADR-0006): 시작 직후 부하에서 가져오기만 6.5 s까지 걸려 5 s 제한이 실패를 냈다.
 */
export const LOAD_SAFETY_TIMEOUT_MS = 30000;

/** 등록 값 검증: 계약 버전·id·필수 함수·무대 최소 높이(0 이상 유한수). */
export function isAddonDef(v: unknown, id: string): v is AddonDef {
  const d = v as Partial<AddonDef> | null;
  return !!d && typeof d === 'object' && d.apiVersion === ADDON_API_VERSION && d.id === id && typeof d.labels === 'function' && typeof d.mountOffice === 'function'
    && typeof d.minSceneHeight === 'number' && Number.isFinite(d.minSceneHeight) && d.minSceneHeight >= 0;
}

/** 추가 기능 문구가 없거나 틀릴 때 쓰는 고정 영어 문구(본체는 i18n 키를 늘리지 않음, "PIXEL"처럼 고정 표시). */
export const LABELS_EN: AddonLabels = {
  office: 'Switch to office view',
  cards: 'Switch to card view',
  dockCollapse: 'Collapse terminal',
  dockExpand: 'Expand terminal',
  dockHeight: 'Terminal height',
  failed: 'Pixel view could not load. Showing cards.',
};

/** 추가 기능 문구(현재 언어). labels()가 던지거나 항목이 비어 있거나 200자를 넘으면 그 항목만 LABELS_EN(추가 기능 값은 신뢰하지 않는 입력). */
export function resolveLabels(def: Pick<AddonDef, 'labels'>, lang: string): AddonLabels {
  let o: Record<string, unknown> | null = null;
  try {
    const v: unknown = def.labels(lang);
    if (v && typeof v === 'object') o = v as Record<string, unknown>;
  } catch (e) {
    console.warn(`addon labels() failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  const pick = (k: keyof AddonLabels): string => {
    const x = o?.[k];
    return typeof x === 'string' && x.trim() && x.length <= 200 ? x : LABELS_EN[k];
  };
  return { office: pick('office'), cards: pick('cards'), dockCollapse: pick('dockCollapse'), dockExpand: pick('dockExpand'), dockHeight: pick('dockHeight'), failed: pick('failed') };
}

/**
 * 추가 기능 스크립트를 넣고 등록을 기다린다. 한 번만 받는다(등록 뒤 전역 함수 제거).
 *
 * Args:
 *   dto: main이 검증한 추가 기능.
 *
 * Returns:
 *   등록 값. 불러오기 실패·등록 없이 불러와짐(loaded without registering, ADR-0006)·안전 시간 초과·잘못된 등록이면
 *   null(콘솔 경고 → main 로그).
 */
export function loadAddonScript(dto: AddonDto): Promise<AddonDef | null> {
  return new Promise((res) => {
    let done = false;
    let link: HTMLLinkElement | null = null;
    const script = document.createElement('script');
    const finish = (def: AddonDef | null, why?: string): void => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      delete window.__richPsmuxRegisterAddon;
      if (why) console.warn(`addon ${dto.id}: ${why}; cards only`);
      // 불러오지 못한 추가 기능의 스타일이 카드 보기에 남지 않게
      if (!def) link?.remove();
      // 정리일 뿐: 이미 시작된 가져오기가 취소된다는 보장은 없다(늦은 등록은 위 done과 전역 제거로 무시)
      if (!def) script.remove();
      res(def);
    };
    const timer = window.setTimeout(() => finish(null, `did not load within ${LOAD_SAFETY_TIMEOUT_MS / 1000} s`), LOAD_SAFETY_TIMEOUT_MS);
    window.__richPsmuxRegisterAddon = (def) => (isAddonDef(def, dto.id) ? finish(def) : finish(null, 'registration rejected (apiVersion, id or shape)'));
    if (dto.styleUrl) {
      link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = dto.styleUrl;
      link.onerror = () => console.warn(`addon ${dto.id}: style failed to load`);
      document.head.appendChild(link);
    }
    script.src = dto.entryUrl;
    script.onerror = () => finish(null, 'script failed to load');
    // 등록은 스크립트 실행 중에 동기로 한다(계약). load는 실행 뒤에 오므로 그때까지 등록이 없으면 실패
    script.onload = () => finish(null, 'script loaded without registering');
    document.head.appendChild(script);
  });
}

/** 창구가 본체에 부탁하는 일(App이 제공). */
export interface HostOps {
  selectPane(tabId: string, pane: string): void;
  selectTab(tabId: string): void;
  activeTab(): string | null;
}

/** 창구 + 본체 쪽 알림(사용량·보이는 사무실 탭)·정리. */
export interface AddonRuntime {
  host: AddonHost;
  setUsage(u: UsageDto | null): void;
  /** 지금 보이는 사무실 보기 탭(없으면 null). 활동 피드 구독을 정한다. */
  setOfficeTab(tabId: string | null): void;
  dispose(): void;
}

type ActivityCb = (evs: ActivityEvent[], replay: boolean) => void;

/**
 * 활동 피드 구독 관리(순수 로직). main 구독은 "보이는 사무실 탭 + 창이 보임 + 그 탭 구독자 있음"일 때 그 탭 하나만 켠다
 * (대화 기록 읽기는 이때만). 다른 탭으로 바꾸면 이전 탭을 끄고, 조건이 다시 맞으면 켠다(main이 replay를 다시 보냄).
 */
export class ActivityHub {
  private subs = new Map<string, Set<ActivityCb>>();
  private officeTab: string | null = null;
  private docVisible = true;
  /** main에 구독을 켜 둔 탭. */
  private on: string | null = null;

  /**
   * Args:
   *   setSub: main 구독 켜기·끄기(activity:subscribe).
   */
  constructor(private readonly setSub: (tabId: string, on: boolean) => void) {}

  /** 추가 기능 구독. 해제 함수를 돌려준다(여러 번 불러도 한 번만). */
  add(tabId: string, cb: ActivityCb): () => void {
    if (typeof tabId !== 'string' || typeof cb !== 'function') return () => undefined;
    let set = this.subs.get(tabId);
    if (!set) this.subs.set(tabId, (set = new Set()));
    set.add(cb);
    // 이미 켜진 탭에 구독자가 늘면 그 구독자도 replay를 받도록 다시 켠다
    if (this.on === tabId) this.setSub(tabId, true);
    else this.sync();
    let done = false;
    return () => {
      if (done) return;
      done = true;
      set.delete(cb);
      if (!set.size && this.subs.get(tabId) === set) this.subs.delete(tabId);
      this.sync();
    };
  }

  setOfficeTab(tabId: string | null): void {
    this.officeTab = tabId;
    this.sync();
  }

  setDocVisible(v: boolean): void {
    this.docVisible = v;
    this.sync();
  }

  /** main에서 온 묶음을 켜 둔 탭의 구독자에게. 다른 탭(끄기 전에 보낸 늦은 묶음)은 버린다. */
  deliver(tabId: string, evs: ActivityEvent[], replay: boolean): void {
    if (tabId !== this.on || !Array.isArray(evs)) return;
    for (const cb of [...(this.subs.get(tabId) ?? [])]) {
      try {
        cb(evs, replay === true);
      } catch (e) {
        console.error(`addon activity listener failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  dispose(): void {
    this.subs.clear();
    this.sync();
  }

  private sync(): void {
    const t = this.officeTab;
    const want = t && this.docVisible && this.subs.get(t)?.size ? t : null;
    if (want === this.on) return;
    if (this.on) this.setSub(this.on, false);
    this.on = want;
    if (want) this.setSub(want, true);
  }
}

/**
 * mount 하나에 주는 창구: 공용 창구에 그 mount의 reportFailure를 더한다(공용 창구에는 탭 구분이 없어서).
 *
 * Args:
 *   host: 공용 창구.
 *   onReport: 처음 한 번만 불린다(문자열이 아니면 빈 문자열, 4 KB까지). close() 뒤의 호출은 버린다.
 *
 * Returns:
 *   mount에 줄 창구와 unmount 때 부를 close.
 */
export function mountHost(host: AddonHost, onReport: (message: string) => void): { host: AddonHost; close(): void } {
  let done = false;
  return {
    host: {
      ...host,
      reportFailure: (message) => {
        if (done) return;
        done = true;
        onReport(typeof message === 'string' ? message.slice(0, 4096) : '');
      },
    },
    close: () => { done = true; },
  };
}

const currentTheme = (): 'light' | 'dark' => (document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light');

/** 리스너 묶음: 추가 기능 콜백 오류는 콘솔로만(본체 흐름은 계속). */
function listeners<T>(): { add(cb: (v: T) => void): () => void; emit(v: T): void } {
  const set = new Set<(v: T) => void>();
  return {
    add: (cb) => {
      set.add(cb);
      return () => set.delete(cb);
    },
    emit: (v) => {
      for (const cb of set) {
        try {
          cb(v);
        } catch (e) {
          console.error(`addon listener failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    },
  };
}

/**
 * AddonHost 창구를 만든다. 언어·테마는 <html lang>·data-theme 변화를 지켜본다(i18n.ts applyLang, theme.ts가 바꿈).
 *
 * Args:
 *   ops: App이 제공하는 탭·칸 전환.
 */
export function createAddonRuntime(ops: HostOps, styleUrl: string | null): AddonRuntime {
  const lang = listeners<string>();
  const theme = listeners<'light' | 'dark'>();
  const usage = listeners<UsageDto>();
  // 지난 창은 null로, 창이 지나면 한 번 다시 알린다(렌더러 표시와 같은 기준)
  const usageRelay = createUsageRelay(usage.emit);
  let last = { lang: getLang() as string, theme: currentTheme() };
  const mo = new MutationObserver(() => {
    const now = { lang: getLang() as string, theme: currentTheme() };
    if (now.lang !== last.lang) lang.emit(now.lang);
    if (now.theme !== last.theme) theme.emit(now.theme);
    last = now;
  });
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['lang', 'data-theme'] });
  const hub = new ActivityHub((tabId, on) => window.ctd.subscribeActivity(tabId, on));
  const offActivity = window.ctd.onActivity((tabId, evs, replay) => hub.deliver(tabId, evs, replay));
  // 창이 최소화 등으로 안 보이면 대화 기록 읽기도 멈춘다
  const onVisibility = (): void => hub.setDocVisible(document.visibilityState === 'visible');
  document.addEventListener('visibilitychange', onVisibility);
  onVisibility();
  const host: AddonHost = {
    lang: () => getLang(),
    onLang: lang.add,
    theme: currentTheme,
    onTheme: theme.add,
    usage: () => usageRelay.get(),
    onUsage: usage.add,
    listAgents: (tabId) => window.ctd.listAgents(tabId),
    subscribeActivity: (tabId, cb) => hub.add(tabId, cb),
    capturePane: (tabId, pane) => (typeof tabId === 'string' && typeof pane === 'string' ? window.ctd.capturePane(tabId, pane) : Promise.resolve(null)),
    selectPane: (tabId, pane) => ops.selectPane(tabId, pane),
    focusDock: () => {
      const a = ops.activeTab();
      const dock = a ? document.querySelector<HTMLElement>(`.tab-page[data-tab="${CSS.escape(a)}"] .office__dock`) : null;
      (dock?.querySelector<HTMLElement>('.composer textarea') ?? dock?.querySelector<HTMLElement>('.card__term textarea'))?.focus();
    },
    sendKeys: (tabId, pane, data) => window.ctd.sendKeys(tabId, pane, data),
    selectTab: (tabId) => ops.selectTab(tabId),
    requestStop: (tabId, pane, name) => window.ctd.requestStop(tabId, pane, name),
  };
  return {
    host,
    setUsage: (u) => usageRelay.set(u),
    setOfficeTab: (tabId) => hub.setOfficeTab(tabId),
    // 오류로 끈 뒤에는 추가 기능 스타일도 뗀다(카드만 남음)
    dispose: () => {
      mo.disconnect();
      usageRelay.dispose();
      hub.dispose();
      offActivity();
      document.removeEventListener('visibilitychange', onVisibility);
      if (styleUrl) document.querySelector(`link[rel="stylesheet"][href="${CSS.escape(styleUrl)}"]`)?.remove();
    },
  };
}
