// 사무실 하단 상태 카드용 활동 접기(architecture.md §1.3). 순수 로직(단위 테스트 대상). 메모리에만 두고 내용은 로그·저장하지 않는다.

import type { ActivityEvent } from '../shared/activity';
import type { PaneViewDto } from '../shared/api';
import type { StatusKind } from './components/StatusDot';

/** 카드가 보여 주는 상태(StatusKind 중 칸 하나에 쓰는 것). */
export type AgentState = Extract<StatusKind, 'disconnected' | 'approval' | 'question' | 'working' | 'idle'>;

interface OpenTool {
  tool: string;
  detail?: string;
  /** 처음 열린 시각(hook·대화 기록 중 이른 쪽). */
  t: number;
}

/** 칸 하나의 접은 활동. */
export interface PaneActivity {
  /** 열린 도구(toolUseId → 도구). */
  open: Map<string, OpenTool>;
  /** 닫힌 id(닫기가 먼저 와도 늦은 열기를 무시). 차례 끝(Stop·StopFailure·SessionEnd)에 비운다. */
  closed: Set<string>;
  /** 최근 차례 시작(UserPromptSubmit·userPrompt). */
  turnAt: number | null;
  /** 최근 차례 끝(이 시각 이전에 열린 도구는 닫힌 것으로 본다). */
  endAt: number;
  /** 리드가 차례 끝(Stop 등) 뒤 쉬는 중(새 차례 시작이나 리드의 PreToolUse가 오면 false). */
  rest: boolean;
  /** 최근 활동 한 줄과 그 시각. */
  last: { line: string; t: number } | null;
}

/** 칸 ID → 접은 활동. OfficeView마다 하나. */
export type ActivityMap = Map<string, PaneActivity>;

/** 카드에 그릴 값. */
export interface AgentStatus {
  state: AgentState;
  /** 지금 도는 도구(이름 + 짧은 인자). 없으면 null. */
  tool: string | null;
  /** 지금 상태가 시작된 시각(epoch ms). 모르거나 끊김이면 null. */
  since: number | null;
  last: string | null;
}

const TOOL_CLOSE = new Set(['toolResult', 'PostToolUse', 'PostToolUseFailure', 'PermissionDenied']);
const TURN_END = new Set(['Stop', 'StopFailure', 'SessionEnd', 'UserPromptSubmit', 'userPrompt']);
const TURN_START = new Set(['UserPromptSubmit', 'userPrompt']);
const LINE_MAX = 120;

const toolLine = (tool: string, detail: string | undefined): string => (detail ? `${tool} ${detail}` : tool).slice(0, LINE_MAX);

function paneOf(map: ActivityMap, pane: string): PaneActivity {
  let a = map.get(pane);
  if (!a) map.set(pane, (a = { open: new Map(), closed: new Set(), turnAt: null, endAt: Number.NEGATIVE_INFINITY, rest: false, last: null }));
  return a;
}

function setLast(a: PaneActivity, line: string, t: number): void {
  if (line && (!a.last || t >= a.last.t)) a.last = { line, t };
}

/**
 * 활동 이벤트 묶음을 칸별로 접는다(도착 순서대로). 같은 id의 닫기나 더 늦은 차례 끝이 열기를 이긴다.
 *
 * Args:
 *   map: 접은 활동(제자리에서 바꾼다).
 *   evs: main이 보낸 묶음.
 *   replay: true면 map을 비우고 접는다(main 보관분 다시 보내기).
 *
 * Returns:
 *   같은 map.
 */
export function foldActivity(map: ActivityMap, evs: readonly ActivityEvent[], replay: boolean): ActivityMap {
  if (replay) map.clear();
  for (const e of evs) {
    // main이 정규화했지만 IPC 경계라 모양만 확인한다(내용으로 오류 문구를 만들지 않는다)
    if (!e || typeof e.pane !== 'string' || typeof e.t !== 'number' || !Number.isFinite(e.t) || typeof e.kind !== 'string') continue;
    const a = paneOf(map, e.pane);
    const id = typeof e.toolUseId === 'string' && e.toolUseId ? e.toolUseId : null;
    if (e.kind === 'toolUse' || e.kind === 'PreToolUse') {
      const tool = typeof e.tool === 'string' ? e.tool : '';
      const detail = typeof e.detail === 'string' && e.detail ? e.detail : undefined;
      if (e.kind === 'toolUse' && tool) setLast(a, toolLine(tool, detail), e.t);
      if (e.kind === 'PreToolUse' && e.sub !== true) a.rest = false;
      // 리드가 Stop한 뒤 늦게 오는 서브에이전트 도구는 리드 카드에 열지 않는다(add-on이 sub를 채울 때만 동작)
      if (!id || !tool || a.closed.has(id) || e.t <= a.endAt || (e.sub === true && a.rest)) continue;
      const prev = a.open.get(id);
      // hook과 대화 기록이 같은 도구를 따로 연다: 이른 시각을 지키고 인자(대화 기록에만 있음)를 채운다
      a.open.set(id, { tool, detail: detail ?? prev?.detail, t: prev ? Math.min(prev.t, e.t) : e.t });
    } else if (TOOL_CLOSE.has(e.kind)) {
      if (!id) continue;
      a.open.delete(id);
      a.closed.add(id);
    } else if (TURN_END.has(e.kind)) {
      if (e.t >= a.endAt) a.rest = !TURN_START.has(e.kind); // 늦게 읽힌 옛 이벤트는 쉬는 상태를 바꾸지 않는다(endAt 갱신 전에 비교)
      if (e.t > a.endAt) a.endAt = e.t;
      for (const [k, o] of a.open) if (o.t <= e.t) a.open.delete(k);
      // 차례 시작은 대화 기록에서 늦게 읽힐 수 있어(hook이 이미 닫은 도구가 뒤따라 옴) 닫힌 id를 차례 끝(Stop 등)에만 비운다
      if (!TURN_START.has(e.kind)) a.closed.clear();
      else if (a.turnAt === null || e.t > a.turnAt) a.turnAt = e.t;
    } else if (e.kind === 'text' && typeof e.text === 'string') {
      setLast(a, e.text.split('\n', 1)[0].trim().slice(0, LINE_MAX), e.t);
    }
  }
  return map;
}

/** 가장 늦게 열린 도구(name을 주면 그 이름만). */
function newestOpen(a: PaneActivity | undefined, name?: string): OpenTool | null {
  let best: OpenTool | null = null;
  for (const o of a?.open.values() ?? []) if ((!name || o.tool === name) && (!best || o.t >= best.t)) best = o;
  return best;
}

/**
 * 칸 하나의 카드 값. 상태 우선순위: 끊김 > 승인 대기 > 질문(열린 AskUserQuestion) > 작업 중(출력 중이거나 열린 도구) > 대기.
 *
 * Args:
 *   a: 그 칸의 접은 활동(없으면 아직 이벤트 없음).
 *   pane: 그 칸의 상태(working·waiting·waitingAt·doneAt).
 *   disconnected: 탭이 끊김(reconnecting·ended·error).
 */
export function agentStatus(a: PaneActivity | undefined, pane: Pick<PaneViewDto, 'working' | 'waiting' | 'waitingAt' | 'doneAt'>,
  disconnected: boolean): AgentStatus {
  const last = a?.last?.line ?? null;
  if (disconnected) return { state: 'disconnected', tool: null, since: null, last };
  const top = newestOpen(a);
  const tool = top ? toolLine(top.tool, top.detail) : null;
  if (pane.waiting) return { state: 'approval', tool, since: pane.waitingAt, last };
  const ask = newestOpen(a, 'AskUserQuestion');
  if (ask) return { state: 'question', tool, since: ask.t, last };
  if (top) return { state: 'working', tool, since: top.t, last };
  // 차례 시작도 endAt을 올리므로 같으면 진행 중. 차례 끝 뒤의 출력(사용자 셸 명령 등)은 지난 차례 시작부터 세지 않는다
  if (pane.working) return { state: 'working', tool: null, since: a && a.turnAt !== null && a.turnAt >= a.endAt ? a.turnAt : null, last };
  // 지난 Stop 뒤에 새 차례가 시작됐는데 대기면(Esc 중단 등 Stop 없음) 지난 차례 끝부터 세지 않는다
  const stale = pane.doneAt !== null && !!a && a.turnAt !== null && a.turnAt > pane.doneAt;
  return { state: 'idle', tool: null, since: stale ? null : pane.doneAt, last };
}

/** 경과 시간 m:ss(1시간부터 h:mm:ss). 음수(시계 차이)는 0. */
export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const ss = String(s % 60).padStart(2, '0');
  if (s < 3600) return `${Math.floor(s / 60)}:${ss}`;
  return `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${ss}`;
}
