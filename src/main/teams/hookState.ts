// Claude Code hook 이벤트 → 칸별 승인 대기 상태·이름 힌트. 순수 로직(단위 테스트 대상).
// 실측: --settings hooks가 리드·팀원 모두에 적용됨.

import { TOOL_USE_ID_RE } from '../../shared/ids';
import type { PaneHint } from './paneMapper';

/** hookRecorder가 앱 폴더에 남기는 한 줄(본문·경로 없음). */
export interface HookRecord {
  t: number;
  event: string;
  sid?: string;
  pane?: string;
  agentType?: string;
  teammateName?: string;
  notificationType?: string;
  toolName?: string;
  /** 도구 호출 ID(≤64자, 내용 아님). */
  toolUseId?: string;
  /** 서브에이전트 안에서 발생한 기록(원본 값이 true일 때만). */
  sub?: true;
}

/** 칸별 승인 대기 상태·마지막 차례 종료 시각. */
export interface HookState {
  /** 칸별 승인 대기 시작 시각(대기가 끝나지 않은 동안 뒤따르는 대기 기록은 바꾸지 않음). */
  waiting: Record<string, number>;
  /** 칸별 마지막 Stop·StopFailure 시각(차례 끝 알림·읽지 않음 표시 기준, 지우지 않음). */
  done: Record<string, number>;
  hints: Record<string, PaneHint>;
  sidToPane: Record<string, string>;
  /** 칸별 끝나지 않은 도구 수(PreToolUse - 끝 이벤트). 0보다 크면 그 칸의 Claude가 도구를 실행 중이다. */
  inTool: Record<string, number>;
}

/** 빈 상태. */
export function emptyHookState(): HookState {
  return { waiting: {}, done: {}, hints: {}, sidToPane: {}, inTool: {} };
}

// 승인 대기를 끝내는 이벤트(도구가 실행됐거나 차례가 끝남)
const CLEARING = new Set(['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionDenied', 'UserPromptSubmit', 'Stop', 'StopFailure', 'SessionEnd', 'TeammateIdle']);
// 도구 하나를 끝내는 이벤트 / 그 칸의 모든 도구를 끝내는 이벤트(차례 끝·새 차례·종료). toolUseId는 활동 hook일 때만 있어 개수로 센다
const TOOL_END = new Set(['PostToolUse', 'PostToolUseFailure', 'PermissionDenied']);
const TURN_END = new Set(['SessionStart', 'UserPromptSubmit', 'Stop', 'StopFailure', 'SessionEnd']);

/**
 * hook 기록 1건을 상태에 반영한다.
 *
 * Args:
 *   st: 현재 상태(직접 수정).
 *   rec: hook 기록.
 *   leadPaneId: 리드 칸(칸 정보가 없는 리드 이벤트 매핑용).
 *   leadAgentType: 리드 agent 이름(예: ceo).
 *
 * Returns:
 *   이 기록이 적용된 칸 ID(찾지 못하면 null).
 */
export function applyHookRecord(st: HookState, rec: HookRecord, leadPaneId: string | null, leadAgentType: string): string | null {
  let pane = rec.pane && /^%\d+$/.test(rec.pane) ? rec.pane : undefined;
  if (!pane && rec.sid) pane = st.sidToPane[rec.sid];
  if (!pane && leadPaneId && rec.agentType === leadAgentType) pane = leadPaneId;
  if (!pane) return null;
  if (rec.sid) st.sidToPane[rec.sid] = pane;
  // 서브에이전트 타입(Explore 등)이 팀원 칸의 타입을 덮어쓰지 않게 한다.
  if (!rec.sub && pane !== leadPaneId && (rec.agentType || rec.teammateName)) {
    const h = st.hints[pane] ?? {};
    st.hints[pane] = { agentType: rec.agentType ?? h.agentType, teammateName: rec.teammateName ?? h.teammateName };
  }
  if (rec.event === 'PermissionRequest' || (rec.event === 'Notification' && rec.notificationType === 'permission_prompt')) {
    // 대기 시작 시각: 같은 요청의 뒤따르는 기록은 바꾸지 않아, 렌더러가 값이 바뀐 것을 새 대기로 본다(한 묶음 안에서 끝나고 다시 시작한 대기)
    st.waiting[pane] ??= rec.t;
  } else if (CLEARING.has(rec.event) || (rec.event === 'Notification' && rec.notificationType === 'idle_prompt')) {
    delete st.waiting[pane];
  }
  if (rec.event === 'Stop' || rec.event === 'StopFailure') st.done[pane] = Math.max(st.done[pane] ?? 0, rec.t);
  if (rec.event === 'PreToolUse') st.inTool[pane] = (st.inTool[pane] ?? 0) + 1;
  else if (TURN_END.has(rec.event) || (TOOL_END.has(rec.event) && (st.inTool[pane] ?? 0) <= 1)) delete st.inTool[pane];
  else if (TOOL_END.has(rec.event)) st.inTool[pane]--;
  return pane;
}

/** JSON 한 줄을 HookRecord로 방어적으로 해석한다. 형식이 틀리면 null. */
export function parseHookLine(line: string): HookRecord | null {
  try {
    const o = JSON.parse(line) as Record<string, unknown>;
    if (typeof o.event !== 'string' || typeof o.t !== 'number' || !Number.isFinite(o.t)) return null;
    const s = (k: string): string | undefined => (typeof o[k] === 'string' ? (o[k] as string) : undefined);
    const id = s('toolUseId');
    return {
      t: o.t, event: o.event, sid: s('sid'), pane: s('pane'), agentType: s('agentType'), teammateName: s('teammateName'), notificationType: s('notificationType'), toolName: s('toolName'),
      ...(id && TOOL_USE_ID_RE.test(id) ? { toolUseId: id } : {}),
      ...(o.sub === true ? { sub: true as const } : {}),
    };
  } catch {
    return null;
  }
}
