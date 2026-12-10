// 카드 배치: tmux 표준 레이아웃 5종 선택기. 순수 로직(단위 테스트 대상).

/** 레이아웃 번호(선택기 1~5). */
export type LayoutId = 1 | 2 | 3 | 4 | 5;

/** 레이아웃 정의. */
export const LAYOUTS: { id: LayoutId; name: string }[] = [
  { id: 1, name: 'even-horizontal' },
  { id: 2, name: 'even-vertical' },
  { id: 3, name: 'main-horizontal' },
  { id: 4, name: 'main-vertical' },
  { id: 5, name: 'tiled' },
];

/** 기본 레이아웃(main-horizontal). */
export const DEFAULT_LAYOUT: LayoutId = 3;

/** 리드 영역(main)이 있는 레이아웃(3·4). 분할 비율 조절 대상. */
export type MainLayoutId = 3 | 4;

/** 리드 영역 비율(%) 기본값·범위·키보드 1회 이동량(분할 경계선). */
export const DEFAULT_MAIN_RATIO = 50;
export const MIN_MAIN_RATIO = 25;
export const MAX_MAIN_RATIO = 75;
export const MAIN_RATIO_STEP = 2;

/** 경계선 드래그가 끝났음을 카드에 알리는 window 이벤트(detail = 탭 ID). 카드는 이때 칸 크기를 다시 맞춘다. */
export const SPLIT_END_EVENT = 'ctd:split-end';

/** 탭별 화면 상태(탭 단위로 기억). */
export interface TabUi {
  layout: LayoutId;
  /** 활성 카드(마지막으로 클릭·입력한 카드). */
  activePane: string | null;
  /** 리드 영역 비율(%). 3·4는 방향이 달라 따로 기억한다. */
  mainRatio: Record<MainLayoutId, number>;
  /** 보기(추가 기능이 있을 때만 사무실). 없으면 카드. 추가 기능이 없어도 저장값은 그대로 둔다(다시 설치하면 복원). */
  view?: 'cards' | 'office';
  /** 사무실 하단 영역 높이(px)·접힘. 바꾼 적이 없으면 없음(저장 파일에도 넣지 않음). */
  dockH?: number;
  dockCollapsed?: boolean;
}

/** 탭 화면 상태 기본값. */
export const DEFAULT_TAB_UI: TabUi = {
  layout: DEFAULT_LAYOUT,
  activePane: null,
  mainRatio: { 3: DEFAULT_MAIN_RATIO, 4: DEFAULT_MAIN_RATIO },
};

/** 사무실 하단 영역 높이 저장값 상한(px)·키보드 1회 이동량·최소로 보장할 터미널 줄 수(Card가 칸을 5줄 아래로 줄이지 않음)·기본 줄 수. */
export const MAX_DOCK_H = 2000;
export const DOCK_H_STEP = 16;
export const DOCK_MIN_ROWS = 5;
export const DOCK_DEFAULT_ROWS = 16;

/** 저장된 하단 영역 높이 검증: 유한수면 0~MAX_DOCK_H 정수, 아니면 없음(= 기본 높이). */
export function normalizeDockH(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(Math.min(MAX_DOCK_H, Math.max(0, v))) : undefined;
}

/**
 * 터미널 rows줄이 다 보이는 하단 영역 높이(기본 rows = 최소 DOCK_MIN_ROWS, 기본 높이는 DOCK_DEFAULT_ROWS로). 글꼴·입력 막대·배너에 따라
 * 달라서 그려진 하단 영역에서 잰다.
 *
 * Args:
 *   dockH: 지금 하단 영역 높이(테두리 포함).
 *   termH: 지금 터미널 영역(.card__term) 높이. dockH − termH = 머리줄·여백·카드 입력 막대 등.
 *   cellH: 터미널 한 줄 높이.
 *   rows: 보일 터미널 줄 수.
 */
export function dockMinHeight(dockH: number, termH: number, cellH: number, rows = DOCK_MIN_ROWS): number {
  return Math.ceil(dockH - termH + rows * cellH);
}

/** 보일 하단 영역 높이: 저장값(없으면 기본 def, 생략하면 최소)을 [최소, 최대]로. 최대가 최소보다 작으면 최소(무대가 조금 줄어듦). */
export function dockHeight(stored: number | undefined, min: number, max: number, def = min): number {
  return Math.round(Math.max(min, Math.min(stored ?? def, max, MAX_DOCK_H)));
}

/**
 * 배너 때문에 하단 영역이 늘어난 높이(= 지금 높이 − 배너가 없을 때 높이). 초상화 자리는 이만큼 빼서 배너가 잠깐 떠도 크기가 그대로다.
 * 최소·기본 높이에 걸려 있으면 배너 높이, 사용자가 더 키워 둔 높이면 터미널이 배너를 흡수해 0.
 *
 * Args:
 *   stored: 저장된 하단 영역 높이(없으면 기본).
 *   min: 잰 최소 높이(배너 포함).
 *   def: 잰 기본 높이(배너 포함).
 *   banner: 배너가 카드에 더한 높이(여백 포함).
 *   max: 최대 높이(사무실 높이 − 무대 최소 높이).
 *
 * Returns:
 *   0 이상의 정수 px.
 */
export function dockExtra(stored: number | undefined, min: number, def: number, banner: number, max: number): number {
  return dockHeight(stored, min, max, def) - dockHeight(stored, min - banner, max, def - banner);
}

/** 이 탭을 사무실로 그리는지: 추가 기능이 준비됐고, 저장된 보기가 사무실이고, 로그인 탭이 아님. */
export function officeShown(addonReady: boolean, ui: TabUi | undefined, tab: { purpose?: string } | undefined): boolean {
  return addonReady && ui?.view === 'office' && !!tab && tab.purpose !== 'login';
}

/** 하단 영역 대상 칸: 활성 카드 → 리드 → 첫 칸(카드 보기와 같은 "선택한 에이전트"). 칸이 없으면 null. */
export function dockTarget(panes: string[], leadPaneId: string | null, activePane: string | null): string | null {
  return [activePane, leadPaneId].find((p) => !!p && panes.includes(p)) ?? panes[0] ?? null;
}

/** 선택기 툴팁. */
export function layoutTooltip(id: LayoutId): string {
  return `${LAYOUTS[id - 1].name} — Ctrl+Shift+${id}`;
}

/** 키 이벤트 code(Digit1~5, Numpad1~5)를 레이아웃 번호로. 해당 없으면 null. */
export function layoutFromCode(code: string): LayoutId | null {
  const m = /^(?:Digit|Numpad)([1-5])$/.exec(code);
  return m ? (Number(m[1]) as LayoutId) : null;
}

/** 저장값을 레이아웃 번호로(이전 버전 값·잘못된 값은 기본값). */
export function normalizeLayout(v: unknown): LayoutId {
  return v === 1 || v === 2 || v === 3 || v === 4 || v === 5 ? v : DEFAULT_LAYOUT;
}

/** 분할 경계선이 있는 레이아웃(3·4)인지. */
export function isMainLayout(id: LayoutId): id is MainLayoutId {
  return id === 3 || id === 4;
}

/** 비율을 25~75%로 제한(소수 1자리). 숫자가 아니면 기본값. */
export function clampMainRatio(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return DEFAULT_MAIN_RATIO;
  return Math.round(Math.min(MAX_MAIN_RATIO, Math.max(MIN_MAIN_RATIO, v)) * 10) / 10;
}

/** 탭의 해당 레이아웃 리드 비율(저장값이 없거나 잘못되면 기본값). */
export function getMainRatio(ui: TabUi, layout: MainLayoutId): number {
  return clampMainRatio(ui.mainRatio?.[layout]);
}

/** 해당 레이아웃의 리드 비율만 바꾼 새 탭 상태(다른 레이아웃 값은 유지). */
export function withMainRatio(ui: TabUi, layout: MainLayoutId, ratio: number): TabUi {
  return { ...ui, mainRatio: { ...DEFAULT_TAB_UI.mainRatio, ...ui.mainRatio, [layout]: clampMainRatio(ratio) } };
}

/**
 * 포인터 위치를 리드 비율로. 경계선 가운데가 포인터를 따라가도록 경계선 폭의 절반을 뺀다.
 *
 * Args:
 *   pos: 분할 축의 포인터 좌표(경계선을 잡은 위치 보정 후).
 *   start: 그리드 내용 영역 시작 좌표(padding 안쪽).
 *   size: 그리드 내용 영역 길이(padding 제외).
 *   gap: 경계선 폭.
 *
 * Returns:
 *   25~75%로 제한한 비율. 영역이 경계선보다 작으면 기본값.
 */
export function ratioFromPointer(pos: number, start: number, size: number, gap: number): number {
  const avail = size - gap;
  if (!(avail > 0)) return DEFAULT_MAIN_RATIO;
  return clampMainRatio(((pos - start - gap / 2) / avail) * 100);
}

/** 경계선 키 입력(↑←: 리드 축소, ↓→: 확대, Home: 50%, End: 75%)을 새 비율로. 해당 키가 아니면 null. */
export function ratioFromKey(key: string, current: number): number | null {
  if (key === 'Home') return DEFAULT_MAIN_RATIO;
  if (key === 'End') return MAX_MAIN_RATIO;
  if (key === 'ArrowUp' || key === 'ArrowLeft') return clampMainRatio(current - MAIN_RATIO_STEP);
  if (key === 'ArrowDown' || key === 'ArrowRight') return clampMainRatio(current + MAIN_RATIO_STEP);
  return null;
}

/** tiled: 열 = ceil(√n), 행 = ceil(n/열). */
export function tiledGrid(n: number): { cols: number; rows: number } {
  const count = Math.max(1, n);
  const cols = Math.ceil(Math.sqrt(count));
  return { cols, rows: Math.ceil(count / cols) };
}

/**
 * 카드를 리드 자리와 나머지로 나눈다. 리드는 3·4에서 main 자리, 1·2·5에서 첫 자리.
 * 나머지는 자리 고정 순서(slots.ts) 그대로.
 *
 * Args:
 *   ordered: 자리 순서로 정렬된 칸 ID.
 *   leadPaneId: 리드 칸(없으면 리드 자리 비움).
 *
 * Returns:
 *   main: 리드 칸 또는 null, rest: 나머지 칸.
 */
export function splitLead(ordered: string[], leadPaneId: string | null): { main: string | null; rest: string[] } {
  const main = leadPaneId && ordered.includes(leadPaneId) ? leadPaneId : null;
  return { main, rest: ordered.filter((p) => p !== main) };
}

/** 폴더 경로의 마지막 이름(끝 구분자 무시). 드라이브 루트처럼 이름이 없으면 경로 그대로. */
export function folderName(f: string): string {
  return f.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || f;
}

/** 같은 폴더 탭이 여러 개면 "이름 (2)"처럼 구분한 표시 이름. */
export function tabTitles(folders: string[]): string[] {
  const base = folders.map(folderName);
  const seen = new Map<string, number>();
  return base.map((b) => {
    const k = b.toLowerCase();
    const n = (seen.get(k) ?? 0) + 1;
    seen.set(k, n);
    return n === 1 ? b : `${b} (${n})`;
  });
}
