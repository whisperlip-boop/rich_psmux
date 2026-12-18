// hook 이벤트 읽기(pollHooks)가 main 스레드를 막지 않는지: 비동기 읽기, 탭당 읽기 하나, 순서·부분 줄·승인 대기 확인.
// 고정값은 모두 합성 데이터.

import { appendFileSync, mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

import { TabSession } from '../../src/main/psmux/sessionManager';

vi.mock('../../src/main/logger', () => ({ log: () => undefined, errMsg: (e: unknown) => String(e), slowIoNote: () => null }));
/** open 횟수와 지연(ms): 느린 디스크 흉내. countSync가 켜진 동안의 동기 파일 호출 수(main을 막는 호출). */
const gate = vi.hoisted(() => ({ delayMs: 0, opens: 0, countSync: false, syncCalls: 0 }));
vi.mock('node:fs', async (orig) => {
  const m = await orig<typeof import('node:fs')>();
  const counted = <F extends (...a: never[]) => unknown>(f: F): F => ((...a: Parameters<F>) => {
    if (gate.countSync) gate.syncCalls++;
    return f(...a);
  }) as F;
  return {
    ...m,
    readFileSync: counted(m.readFileSync), statSync: counted(m.statSync), lstatSync: counted(m.lstatSync), fstatSync: counted(m.fstatSync),
    openSync: counted(m.openSync), readSync: counted(m.readSync), existsSync: counted(m.existsSync), readdirSync: counted(m.readdirSync),
    writeFileSync: counted(m.writeFileSync), mkdirSync: counted(m.mkdirSync),
  };
});
vi.mock('node:fs/promises', async (orig) => {
  const m = await orig<typeof import('node:fs/promises')>();
  return {
    ...m,
    open: async (...a: Parameters<typeof m.open>) => {
      gate.opens++;
      if (gate.delayMs) await new Promise((r) => setTimeout(r, gate.delayMs));
      return m.open(...a);
    },
  };
});

const tmp = mkdtempSync(join(tmpdir(), 'hook-poll-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
afterEach(() => {
  vi.useRealTimers();
  gate.delayMs = 0;
  gate.opens = 0;
  gate.countSync = false;
  gate.syncCalls = 0;
});

let n = 0;
const make = (): { s: TabSession; raw: Record<string, unknown>; file: string; poll: () => Promise<void> } => {
  const s = new TabSession({ psmux: 'psmux', folder: 'D:\\w', leadCommand: 'claude --agent ceo', dataDir: join(tmp, `d${n++}`), hookCommand: '"node" "hook.js"' });
  const raw = s as unknown as Record<string, unknown>;
  raw.leadPaneId = '%0';
  const file = raw.hookEventsFile as string;
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, '');
  return { s, raw, file, poll: () => (raw.pollHooks as () => Promise<void>).call(s) };
};
/** 실제 stat이 끝나 open(지연 타이머)까지 간 뒤에 가짜 시계를 돌린다(setImmediate는 가짜가 아님). */
const untilOpens = async (k: number): Promise<void> => {
  while (gate.opens < k) await new Promise((r) => setImmediate(r));
};
const rec = (t: number, event: string, pane: string, extra: Record<string, unknown> = {}): string => `${JSON.stringify({ t, event, pane, ...extra })}\n`;
const applied = (s: TabSession): number[] => {
  const got: number[] = [];
  s.on('hooks', (items: { rec: { t: number } }[]) => got.push(...items.map((i) => i.rec.t)));
  return got;
};

describe('pollHooks', () => {
  it('a slow read (3 s) does not block the tick; 5 overlapping ticks start one read; records applied once, in file order', async () => {
    const { s, file, poll } = make();
    const got = applied(s);
    writeFileSync(file, rec(1, 'PreToolUse', '%1') + rec(2, 'PreToolUse', '%2') + rec(3, 'Stop', '%1'));
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    gate.delayMs = 3000;
    const ticks: Promise<void>[] = [];
    // 막지 않음을 기계 부하와 무관하게 본다(벽시계 한도 대신): 틱부터 읽기가 끝날 때까지 동기 파일 호출이 하나도 없고,
    // 틱이 돌아온 시점에 느린 읽기는 아직 끝나지 않았다(가짜 시계라 3 s 지연은 돌리기 전까지 끝나지 않음)
    gate.countSync = true;
    for (let i = 0; i < 5; i++) ticks.push(poll());
    expect(got).toEqual([]);
    await untilOpens(1);
    expect(got).toEqual([]);
    await vi.advanceTimersByTimeAsync(3000);
    await Promise.all(ticks);
    gate.countSync = false;
    expect(gate.syncCalls).toBe(0);
    expect(gate.opens).toBe(1);
    expect(got).toEqual([1, 2, 3]);
    // 다음 회차는 새 기록만
    appendFileSync(file, rec(4, 'PreToolUse', '%3'));
    gate.delayMs = 0;
    await poll();
    expect(got).toEqual([1, 2, 3, 4]);
  });

  it('a last line without a newline waits for the next tick; a file shorter than the offset restarts from 0', async () => {
    const { s, file, poll } = make();
    const got = applied(s);
    const second = rec(2, 'PreToolUse', '%2');
    writeFileSync(file, rec(1, 'PreToolUse', '%1') + second.slice(0, 10));
    await poll();
    expect(got).toEqual([1]);
    appendFileSync(file, second.slice(10));
    await poll();
    expect(got).toEqual([1, 2]);
    truncateSync(file, 0);
    writeFileSync(file, rec(5, 'Stop', '%1'));
    await poll();
    expect(got).toEqual([1, 2, 5]);
  });

  it('a read that finishes after detach applies nothing', async () => {
    const { s, file, poll } = make();
    const got = applied(s);
    writeFileSync(file, rec(1, 'PreToolUse', '%1'));
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    gate.delayMs = 3000;
    const p = poll();
    await untilOpens(1);
    s.detach();
    await vi.advanceTimersByTimeAsync(3000);
    await p;
    expect(got).toEqual([]);
  });

  it('typeText is refused right after an approval record, also while a stale read is in flight', async () => {
    const { s, raw, file, poll } = make();
    raw.panes = new Map([['%1', {}]]);
    const sent: unknown[] = [];
    raw.runCommands = async (c: unknown) => { sent.push(c); return true; };
    appendFileSync(file, rec(1, 'PermissionRequest', '%1'));
    expect(await s.typeText('%1', 'hello')).toBe(false);
    // 승인 끝 → 입력 허용
    appendFileSync(file, rec(2, 'PreToolUse', '%1'));
    expect(await s.typeText('%1', 'hello')).toBe(true);
    expect(sent).toHaveLength(1);
    // 진행 중인 읽기(크기를 이미 본 뒤)가 있을 때 승인 기록이 붙으면 그 읽기만으로는 못 본다 → 끝난 뒤 새로 읽어야 한다
    appendFileSync(file, rec(3, 'PreToolUse', '%1'));
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    gate.delayMs = 3000;
    const stale = poll();
    appendFileSync(file, rec(4, 'PermissionRequest', '%1'));
    const typed = s.typeText('%1', 'hello');
    const before = gate.opens;
    await untilOpens(before + 1);
    await vi.advanceTimersByTimeAsync(3000);
    await stale;
    await untilOpens(before + 2);
    await vi.advanceTimersByTimeAsync(3000);
    expect(await typed).toBe(false);
    expect(sent).toHaveLength(1);
  });

  it('typeText keeps its place in the input chain while its hook read is pending: a later sendInput goes after it', async () => {
    const { s, raw, file } = make();
    raw.panes = new Map([['%1', {}]]);
    const sent: string[] = [];
    raw.runCommands = async (c: string[]) => { sent.push(c.join(' ')); return true; };
    appendFileSync(file, rec(1, 'PreToolUse', '%1'));
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    gate.delayMs = 3000;
    const typed = s.typeText('%1', 'typed');
    const input = s.sendInput('%1', 'later');
    await untilOpens(1);
    await vi.advanceTimersByTimeAsync(3000);
    expect(await typed).toBe(true);
    await vi.advanceTimersByTimeAsync(1000); // 본문과 Enter 사이 간격
    expect(await input).toBe(true);
    expect(sent.length).toBeGreaterThanOrEqual(2);
    expect(sent[0]).toContain('typed');
    expect(sent.slice(1).join('\n')).toContain('later');
    expect(sent.slice(1).join('\n')).not.toContain('typed');
  });
});
