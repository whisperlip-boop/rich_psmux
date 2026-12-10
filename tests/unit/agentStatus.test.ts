// 사무실 상태 카드 접기(CARD-1): 도구 열기·닫기 순서, 차례 끝, replay, 상태 우선순위, 경과 시작, 최근 활동, 시간 표기.

import { describe, expect, it } from 'vitest';

import type { ActivityEvent } from '../../src/shared/activity';
import { agentStatus, foldActivity, formatElapsed, type ActivityMap } from '../../src/renderer/agentStatus';

const P = '%1';
const ev = (t: number, src: ActivityEvent['src'], kind: string, extra: Partial<ActivityEvent> = {}): ActivityEvent => ({ t, pane: P, src, kind, ...extra });
const pane = (over: Partial<{ working: boolean; waiting: boolean; waitingAt: number | null; doneAt: number | null }> = {}) =>
  ({ working: false, waiting: false, waitingAt: null, doneAt: null, ...over });
const fold = (evs: ActivityEvent[], map: ActivityMap = new Map()): ActivityMap => foldActivity(map, evs, false);
const status = (map: ActivityMap, p = pane(), disconnected = false) => agentStatus(map.get(P), p, disconnected);

describe('agentStatus fold', () => {
  it('opens a tool from the hook, fills the argument from the transcript and keeps the earlier time', () => {
    const m = fold([ev(100, 'hook', 'PreToolUse', { tool: 'Bash', toolUseId: 'a' }), ev(105, 'transcript', 'toolUse', { tool: 'Bash', toolUseId: 'a', detail: 'npm test' })]);
    expect(status(m)).toEqual({ state: 'working', tool: 'Bash npm test', since: 100, last: 'Bash npm test' });
  });
  it('closes by id from either source, also when the close arrives before the open', () => {
    expect(status(fold([ev(100, 'hook', 'PreToolUse', { tool: 'Bash', toolUseId: 'a' }), ev(110, 'hook', 'PostToolUse', { toolUseId: 'a' })])).tool).toBeNull();
    expect(status(fold([ev(100, 'transcript', 'toolUse', { tool: 'Read', toolUseId: 'a' }), ev(110, 'transcript', 'toolResult', { toolUseId: 'a', ok: false })])).tool).toBeNull();
    // the hook close first, the transcript open later (separate batches)
    const m = fold([ev(110, 'hook', 'PostToolUseFailure', { toolUseId: 'a' })]);
    fold([ev(100, 'transcript', 'toolUse', { tool: 'Read', toolUseId: 'a', detail: 'x.ts' })], m);
    expect(status(m)).toEqual({ state: 'idle', tool: null, since: null, last: 'Read x.ts' });
    // PermissionDenied closes too
    expect(status(fold([ev(100, 'hook', 'PreToolUse', { tool: 'Bash', toolUseId: 'b' }), ev(101, 'hook', 'PermissionDenied', { toolUseId: 'b' })])).tool).toBeNull();
  });
  it('a turn end closes older tools and ignores a late open older than it, but not a newer tool', () => {
    for (const end of ['Stop', 'StopFailure', 'SessionEnd', 'UserPromptSubmit']) {
      const m = fold([ev(100, 'hook', 'PreToolUse', { tool: 'Bash', toolUseId: 'a' }), ev(200, 'hook', end)]);
      fold([ev(150, 'transcript', 'toolUse', { tool: 'Grep', toolUseId: 'b' })], m);
      expect(status(m).tool).toBeNull();
    }
    const m = fold([ev(100, 'transcript', 'userPrompt'), ev(110, 'hook', 'PreToolUse', { tool: 'Bash', toolUseId: 'a' })]);
    expect(status(m)).toMatchObject({ state: 'working', tool: 'Bash', since: 110 });
  });
  it('a turn start read late from the transcript does not re-open a tool its hook already closed', () => {
    const m = fold([ev(100, 'hook', 'UserPromptSubmit'), ev(110, 'hook', 'PreToolUse', { tool: 'Bash', toolUseId: 'a' }), ev(115, 'hook', 'PostToolUse', { toolUseId: 'a' })]);
    fold([ev(101, 'transcript', 'userPrompt'), ev(109, 'transcript', 'toolUse', { tool: 'Bash', toolUseId: 'a' })], m);
    expect(status(m).tool).toBeNull();
  });
  it('a subagent tool that arrives after the lead Stop does not show on the lead card', () => {
    const m = fold([ev(100, 'hook', 'Stop'), ev(110, 'hook', 'PreToolUse', { tool: 'Bash', toolUseId: 's', sub: true })]);
    expect(status(m).tool).toBeNull();
  });
  it('a late-read older turn start does not wake the lead after its Stop', () => {
    const m = fold([ev(100, 'hook', 'Stop'), ev(50, 'transcript', 'userPrompt'), ev(110, 'hook', 'PreToolUse', { tool: 'Bash', toolUseId: 's', sub: true })]);
    expect(status(m).tool).toBeNull();
  });
  it('replay resets the pane map', () => {
    const m = fold([ev(100, 'hook', 'PreToolUse', { tool: 'Bash', toolUseId: 'a' }), ev(100, 'transcript', 'text', { text: 'old' })]);
    foldActivity(m, [ev(300, 'transcript', 'text', { text: 'new' })], true);
    expect(status(m)).toEqual({ state: 'idle', tool: null, since: null, last: 'new' });
    expect(foldActivity(m, [], true).size).toBe(0);
  });
  it('ignores malformed events and events without a tool id for tool tracking', () => {
    const bad = [null, { pane: 1, t: 1, kind: 'toolUse' }, { pane: P, t: Number.NaN, kind: 'toolUse' }] as unknown as ActivityEvent[];
    const m = fold([...bad, ev(100, 'hook', 'PreToolUse', { tool: 'Bash' })]);
    expect(status(m).tool).toBeNull();
  });
  it('state precedence: disconnected > approval > question > working > idle', () => {
    const m = fold([ev(100, 'hook', 'PreToolUse', { tool: 'Bash', toolUseId: 'a' }), ev(120, 'transcript', 'toolUse', { tool: 'AskUserQuestion', toolUseId: 'q' })]);
    const all = pane({ working: true, waiting: true, waitingAt: 130, doneAt: 50 });
    expect(status(m, all, true)).toEqual({ state: 'disconnected', tool: null, since: null, last: 'AskUserQuestion' });
    expect(status(m, all)).toMatchObject({ state: 'approval', since: 130 });
    expect(status(m, pane({ working: true }))).toMatchObject({ state: 'question', tool: 'AskUserQuestion', since: 120 });
    fold([ev(140, 'hook', 'PostToolUse', { toolUseId: 'q' })], m);
    expect(status(m)).toMatchObject({ state: 'working', tool: 'Bash', since: 100 });
    fold([ev(150, 'hook', 'Stop')], m);
    expect(status(m, pane({ doneAt: 150 }))).toMatchObject({ state: 'idle', tool: null, since: 150 });
    expect(agentStatus(undefined, pane(), false)).toEqual({ state: 'idle', tool: null, since: null, last: null });
  });
  it('elapsed restarts with each state', () => {
    const m = fold([ev(100, 'hook', 'UserPromptSubmit')]);
    expect(status(m, pane({ working: true })).since).toBe(100);
    fold([ev(110, 'hook', 'PreToolUse', { tool: 'Bash', toolUseId: 'a' })], m);
    expect(status(m, pane({ working: true })).since).toBe(110);
    expect(status(m, pane({ waiting: true, waitingAt: 115 })).since).toBe(115);
    fold([ev(120, 'hook', 'PostToolUse', { toolUseId: 'a' })], m);
    expect(status(m, pane({ working: true })).since).toBe(100);
    fold([ev(130, 'hook', 'Stop')], m);
    expect(status(m, pane({ doneAt: 130 })).since).toBe(130);
    // output after the turn ended is not timed from the old turn start
    expect(status(m, pane({ working: true, doneAt: 130 }))).toMatchObject({ state: 'working', since: null });
    // idle after a new turn without its Stop (Esc interrupt) is not timed from the previous Stop
    fold([ev(140, 'hook', 'UserPromptSubmit')], m);
    expect(status(m, pane({ doneAt: 130 }))).toMatchObject({ state: 'idle', since: null });
  });
  it('last activity: newest text first line or tool use, else none', () => {
    const m = fold([ev(100, 'transcript', 'text', { text: 'first line\nsecond' }), ev(90, 'transcript', 'toolUse', { tool: 'Read', toolUseId: 'a', detail: 'a.ts' })]);
    expect(status(m).last).toBe('first line');
    fold([ev(110, 'transcript', 'toolUse', { tool: 'Edit', toolUseId: 'b', detail: 'b.ts' }), ev(111, 'transcript', 'thinking', { text: 'hidden' })], m);
    expect(status(m).last).toBe('Edit b.ts');
    expect(status(fold([ev(1, 'hook', 'PreToolUse', { tool: 'Bash', toolUseId: 'a' })])).last).toBeNull();
    expect(status(fold([ev(1, 'transcript', 'text', { text: 'x'.repeat(300) })])).last).toHaveLength(120);
  });
});

describe('formatElapsed', () => {
  it('m:ss under an hour, h:mm:ss from an hour, never negative', () => {
    expect(formatElapsed(0)).toBe('0:00');
    expect(formatElapsed(59_999)).toBe('0:59');
    expect(formatElapsed(61_000)).toBe('1:01');
    expect(formatElapsed(3_599_000)).toBe('59:59');
    expect(formatElapsed(3_600_000)).toBe('1:00:00');
    expect(formatElapsed(3_661_000)).toBe('1:01:01');
    expect(formatElapsed(-5000)).toBe('0:00');
  });
});
