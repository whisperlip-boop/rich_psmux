// 사무실 보기(추가 기능): [추가 기능 무대] + [하단 영역: 초상화 자리 | 대상 칸 카드(본체 Card)].
// App이 카드 그리드 대신 그린다(숨김이 아니라 교체: 카드가 다시 붙어야 터미널이 돌아감). 대상 = TabUi.activePane(카드 보기와 공유).
// 터미널은 terminals.ts가 가지고 있어 Card가 그 칸의 xterm을 하단으로 옮겨 붙이고 칸 크기를 맞춘다.

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';

import type { AddonDef, AddonHost, AddonLabels, OfficeInstance } from '../../shared/addonApi';
import type { TabStateDto } from '../../shared/api';
import { mountHost } from '../addonHost';
import { agentStatus, foldActivity, type ActivityMap } from '../agentStatus';
import { t } from '../i18n';
import { safeIpc } from '../ipc';
import { DOCK_DEFAULT_ROWS, DOCK_H_STEP, DOCK_MIN_ROWS, dockExtra, dockHeight, dockMinHeight, dockTarget, SPLIT_END_EVENT, type TabUi } from '../layout';
import { getTerminal } from '../terminals';
import { Card } from './Card';
import { StatusCard } from './StatusCard';

/** 처음 잴 때까지만 쓰는 하단 영역 최소 높이(px): 터미널 영역이 보여야 잴 수 있다. 재고 나면 잰 5줄 높이가 최소. */
const DOCK_FIRST_H = 240;
/** 처음 잴 때까지만 쓰는 기본 높이(px, 최대로 줄임): 보통 창은 잰 16줄 높이 근처로 열려 잰 뒤 크게 바뀌지 않는다. */
const DOCK_FIRST_DEF_H = 400;

interface OfficeViewProps {
  tab: TabStateDto;
  def: AddonDef;
  host: AddonHost;
  labels: AddonLabels;
  ui: TabUi;
  onUi: (ui: TabUi) => void;
  /** 이 탭이 보이는 탭인지(추가 기능은 숨겨진 탭의 애니메이션을 멈춘다). */
  visible: boolean;
  /** 추가 기능 오류(mountOffice·update가 던짐, 또는 reportFailure = logged true): App이 카드 보기로 돌아간다. */
  onFail: (e: unknown, logged?: boolean) => void;
  onInfo: (pane: string) => void;
  banner: string | null;
  onDismissBanner: () => void;
  dropPane: string | null;
  onError: (msg: string) => void;
  showInputBar: boolean;
  onAddDir: (() => void) | null;
}

/** 탭 하나의 사무실 화면. */
export function OfficeView({ tab, def, host, labels, ui, onUi, visible, onFail, onInfo, banner, onDismissBanner, dropPane, onError, showInputBar, onAddDir }: OfficeViewProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const portraitRef = useRef<HTMLDivElement>(null);
  const inst = useRef<OfficeInstance | null>(null);
  const failRef = useRef(onFail);
  failRef.current = onFail;
  const drag = useRef<{ pointerId: number; y: number; h: number; next: number } | null>(null);
  const disconnected = tab.status === 'reconnecting' || tab.status === 'ended' || tab.status === 'error';
  const target = dockTarget(tab.panes.map((p) => p.paneId), tab.leadPaneId, ui.activePane);
  const pane = target ? tab.panes.find((p) => p.paneId === target) : undefined;
  const collapsed = !!ui.dockCollapsed;
  const dockName = pane ? (pane.label.source === 'fallback' ? pane.paneId : `@${pane.label.name}`) : '';
  // 상태 카드용 활동(칸별로 접은 값, 메모리만). 묶음이 오면 다시 그린다
  const activity = useRef<ActivityMap>(new Map());
  const [, setActivityTick] = useState(0);
  const collapsedRef = useRef(collapsed);
  collapsedRef.current = collapsed;
  /**
   * 잰 값(재기 전에는 null): min = 터미널 5줄, defH = 16줄(기본)이 보이는 하단 영역 높이. office = 사무실 화면 높이,
   * banner = 배너가 카드에 더한 높이.
   */
  const [box, setBox] = useState<{ min: number | null; defH: number | null; office: number; banner: number }>({ min: null, defH: null, office: 0, banner: 0 });
  const maxH = box.office > 0 ? box.office - def.minSceneHeight : Number.POSITIVE_INFINITY;
  const minH = box.min ?? 0;
  const measured = box.min !== null;
  // 저장값은 사용자가 바꿀 때만 쓴다(창을 잠시 줄여도 고른 높이를 잃지 않게). 보일 때만 [최소, 최대]로 맞춘다(재기 전에는 DOCK_FIRST_H·DOCK_FIRST_DEF_H)
  const dockH = dockHeight(ui.dockH, box.min ?? DOCK_FIRST_H, maxH, box.defH ?? DOCK_FIRST_DEF_H);
  // 초상화 자리는 배너가 더한 높이를 뺀다(배너가 떴다 사라져도 초상화 정수 배율이 튀지 않게)
  const extraOf = (stored: number | undefined): number =>
    (box.min === null || box.defH === null ? 0 : dockExtra(stored, box.min, box.defH, box.banner, maxH));

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    // 추가 기능이 스스로 알린 실패: 로그 한 줄은 main이(문구 정리), 카드 전환·실패 문구는 App이
    const mh = mountHost(host, (message) => {
      window.ctd.addonFailed(message);
      failRef.current(null, true);
    });
    try {
      inst.current = def.mountOffice(el, { tabId: tab.tabId, host: mh.host });
    } catch (e) {
      mh.close();
      failRef.current(e);
      return;
    }
    return () => {
      mh.close();
      const i = inst.current;
      inst.current = null;
      try {
        i?.unmount();
      } catch (e) {
        console.error(`addon unmount failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    };
  }, [def, host, tab.tabId]);
  // 추가 기능과 같은 활동 허브를 구독한다(새 IPC 없음, main 피드는 보이는 사무실 탭만 켜짐). 구독이 늘면 main이 replay를 다시 보낸다
  useEffect(() => {
    activity.current = new Map();
    return host.subscribeActivity(tab.tabId, (evs, replay) => {
      foldActivity(activity.current, evs, replay);
      // 접혀 있으면 카드가 없으니 다시 그리지 않는다(펼치면 ui 변경으로 다시 그려 접어 둔 값이 바로 보임)
      if (!collapsedRef.current) setActivityTick((n) => n + 1);
    });
  }, [host, tab.tabId]);
  // 리드 컨텍스트 사용률은 추가 기능 계약 밖이라 빼고 넘긴다(addonApi 그대로: 추가 기능의 TabStateDto 사본에는 이 필드가 없어 실제 값도 그 모양에 맞춘다)
  const addonTab = useMemo(() => {
    const { leadCtx: _, ...rest } = tab;
    return rest as TabStateDto;
  }, [tab]);
  useEffect(() => {
    try {
      inst.current?.update(addonTab, { target, visible });
    } catch (e) {
      failRef.current(e);
    }
  }, [addonTab, target, visible]);
  // 잰 뒤에만 초상화 자리를 준다(재기 전 임시 높이 DOCK_FIRST_H로 한 번 그렸다가 줄어드는 것 방지). 잰 뒤에는 최소가 바뀌어도 다시 주지 않는다.
  // 그리기 전(layout effect)에 준다: 추가 기능이 동기로 그리므로 카드가 빈 자리 위에 한 프레임 그려지지 않는다
  useLayoutEffect(() => {
    try {
      inst.current?.setPortraitHost(collapsed || !measured ? null : portraitRef.current);
    } catch (e) {
      failRef.current(e);
    }
  }, [collapsed, measured]);

  // 하단 영역 최소 높이·사무실 높이 재기. 터미널 영역(입력 막대·배너가 바뀌면 커지고 줄어듦)과 xterm 화면(글꼴이 바뀌면 바뀜),
  // 사무실 화면(창 크기)을 지켜본다. 터미널은 Card가 나중에 붙일 수 있어(복원 직후 등) 잴 때마다 다시 찾고, 처음 잴 때까지 프레임마다 다시 본다.
  // 숨겨진 탭(높이 0)은 건너뛰고 보일 때 사무실 화면 크기 변화로 다시 잰다
  useEffect(() => {
    const root = rootRef.current;
    const dock = dockRef.current;
    if (!root || !dock) return;
    const watched = new Set<Element>();
    let frame = 0;
    let tries = 0;
    const measure = (): void => {
      const term = dock.querySelector<HTMLElement>('.card__term');
      const screen = term?.querySelector<HTMLElement>('.xterm-screen') ?? null;
      for (const el of [term, screen]) {
        if (el && !watched.has(el)) {
          watched.add(el);
          ro.observe(el);
        }
      }
      const office = root.clientHeight;
      if (!office) return;
      const rows = pane ? getTerminal(tab.tabId, pane.paneId)?.term.rows ?? 0 : 0;
      const termH = term?.getBoundingClientRect().height ?? 0;
      // 최소(5줄)와 기본(16줄)은 같은 번에 같은 식으로 잰다
      const at = screen && rows > 0 && termH > 0
        ? (n: number): number => dockMinHeight(dock.getBoundingClientRect().height, termH, screen.getBoundingClientRect().height / rows, n)
        : null;
      const min = at ? at(DOCK_MIN_ROWS) : null;
      const defH = at ? at(DOCK_DEFAULT_ROWS) : null;
      // 배너가 뜨면 터미널이 줄어 위 ResizeObserver가 부르므로 min과 같은 번에 잰다(둘이 어긋난 한 프레임이 없게)
      let banner = 0;
      for (const el of dock.querySelectorAll<HTMLElement>('.card__banner')) {
        const cs = getComputedStyle(el);
        banner += el.getBoundingClientRect().height + (parseFloat(cs.marginTop) || 0) + (parseFloat(cs.marginBottom) || 0);
      }
      setBox((b) => {
        const next = { min: min ?? b.min, defH: defH ?? b.defH, office, banner };
        return next.min === b.min && next.defH === b.defH && next.office === b.office && next.banner === b.banner ? b : next;
      });
      // ResizeObserver도 measure를 부르므로 이전 예약을 지워 재시도 사슬을 하나로 유지(언마운트 뒤 남는 프레임 방지)
      cancelAnimationFrame(frame);
      if (min === null && pane && !collapsed && tries++ < 120) frame = requestAnimationFrame(measure);
    };
    const ro = new ResizeObserver(measure);
    ro.observe(root);
    measure();
    return () => {
      cancelAnimationFrame(frame);
      ro.disconnect();
    };
  }, [collapsed, tab.tabId, pane?.paneId]);
  // 드래그 중에는 높이만 바꾸고(재렌더·칸 크기 변경 없음, 카드 분할선과 같은 data-splitting), 끝날 때 저장 + 카드에 크기 재계산 알림
  const onDown = (e: PointerEvent): void => {
    if (e.button !== 0) return;
    // 그려진 높이에서 시작한다(저장값이 지금 최대보다 크면 그만큼 헛돌지 않게)
    const h = dockRef.current?.getBoundingClientRect().height ?? dockH;
    drag.current = { pointerId: e.pointerId, y: e.clientY, h, next: h };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    if (dockRef.current) dockRef.current.dataset.splitting = '1';
    e.preventDefault();
  };
  const onMove = (e: PointerEvent): void => {
    const d = drag.current;
    if (!d || e.pointerId !== d.pointerId) return;
    d.next = dockHeight(d.h + d.y - e.clientY, minH, maxH);
    if (dockRef.current) {
      dockRef.current.style.height = `${d.next}px`;
      dockRef.current.style.setProperty('--dock-extra', `${extraOf(d.next)}px`);
    }
  };
  const onEnd = (e: PointerEvent): void => {
    const d = drag.current;
    if (!d || e.pointerId !== d.pointerId) return;
    drag.current = null;
    if (dockRef.current) delete dockRef.current.dataset.splitting;
    if (d.next !== Math.round(d.h)) onUi({ ...ui, dockH: d.next });
    // 저장하지 않으면 다시 그려지지 않으므로 onMove가 직접 쓴 값을 되돌린다(배너가 있으면 초상화 자리가 40px 커진 채 남지 않게)
    else dockRef.current?.style.setProperty('--dock-extra', `${extraOf(ui.dockH)}px`);
    window.dispatchEvent(new CustomEvent(SPLIT_END_EVENT, { detail: tab.tabId }));
  };
  // ↑: 키우기, ↓: 줄이기, Home: 기본 높이(저장값을 지워 잰 16줄 높이를 따라가게)
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Home') {
      e.preventDefault();
      if (ui.dockH !== undefined) onUi({ ...ui, dockH: undefined });
      return;
    }
    const next = e.key === 'ArrowUp' ? dockH + DOCK_H_STEP : e.key === 'ArrowDown' ? dockH - DOCK_H_STEP : null;
    if (next === null) return;
    e.preventDefault();
    const h = dockHeight(next, minH, maxH);
    if (h !== dockH) onUi({ ...ui, dockH: h });
  };

  return (
    <div class="office" ref={rootRef}>
      <div class="office__stage" ref={stageRef} />
      <div class={`office__dock${collapsed ? ' is-collapsed' : ''}`} ref={dockRef} style={collapsed ? undefined : { height: `${dockH}px`, '--dock-extra': `${extraOf(ui.dockH)}px` }}>
        {/* 경계선: 하단 영역 윗변에 걸친 24px 띠(머리줄 오른쪽 접기 버튼은 비움) */}
        {!collapsed && (
          <div class="office__handle" role="separator" tabIndex={0} aria-label={labels.dockHeight} title={labels.dockHeight} aria-orientation="horizontal"
            aria-valuemin={minH} aria-valuemax={dockHeight(Number.POSITIVE_INFINITY, minH, maxH)} aria-valuenow={dockH}
            onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onEnd} onPointerCancel={onEnd} onLostPointerCapture={onEnd} onKeyDown={onKey}
            onDblClick={() => { if (ui.dockH !== undefined) onUi({ ...ui, dockH: undefined }); }} />
        )}
        <div class="office__bar">
          <span class="office__name">{dockName}</span>
          <button class="icon-btn icon-btn--24 office__collapse" aria-expanded={!collapsed} title={collapsed ? labels.dockExpand : labels.dockCollapse}
            aria-label={collapsed ? labels.dockExpand : labels.dockCollapse} onClick={() => onUi({ ...ui, dockCollapsed: !collapsed })}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true"><path d={collapsed ? 'M6 15l6-6 6 6' : 'M6 9l6 6 6-6'} /></svg>
          </button>
        </div>
        {!collapsed && (
          <div class="office__dock-body">
            <div class="office__side">
              <div class="office__portrait" ref={portraitRef} />
              {/* 잰 뒤에만(초상화 자리가 비어 있는 동안 카드가 위에 그려졌다 내려가지 않게) */}
              {pane && measured && <StatusCard key={pane.paneId} name={dockName} status={agentStatus(activity.current.get(pane.paneId), pane, disconnected)} visible={visible} />}
            </div>
            {pane ? (
              <Card key={pane.paneId} tabId={tab.tabId} pane={pane} active disconnected={disconnected} locked={tab.terminating}
                banner={pane.paneId === tab.leadPaneId ? banner : null} onDismissBanner={onDismissBanner}
                dropTarget={dropPane === pane.paneId} onError={onError} showInputBar={showInputBar} onAddDir={onAddDir}
                onRestartLead={pane.paneId === tab.leadPaneId && tab.leadExited && !tab.terminating && !disconnected
                  ? (resume) => void safeIpc(() => window.ctd.restartLead(tab.tabId, resume), false, onError, t('action.restartLead')) : null}
                onActivate={() => { if (ui.activePane !== pane.paneId) onUi({ ...ui, activePane: pane.paneId }); }}
                onInfo={onInfo} onReconnect={() => window.ctd.reconnect(tab.tabId)} />
            ) : (
              <div class="grid-empty">{t(tab.status === 'starting' ? 'grid.starting' : disconnected ? 'card.disconnected' : tab.leadGone ? 'grid.leadGone' : 'grid.waiting')}</div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
