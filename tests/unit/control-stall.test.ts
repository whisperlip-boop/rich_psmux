// control mode 멈춤 감지: 늦게 돈 타이머(main 루프 막힘)는 한 번 다시 재고, 제때 돈 타이머는 예전처럼 끊는다.
import { EventEmitter } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ControlClient, STALL_LATE_MS } from '../../src/main/controlMode/client';

class FakeProc extends EventEmitter {
  pid = 1;
  exitCode: number | null = null;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  stdin = Object.assign(new EventEmitter(), { writable: true, write: vi.fn(), end: vi.fn() });
  kill = vi.fn();
}
let proc: FakeProc;
vi.mock('node:child_process', () => ({ spawn: () => proc }));

const STALL = 15000;

describe('ControlClient stall timer', () => {
  const logs: string[] = [];
  let gone: string[] = [];
  let c: ControlClient;
  beforeEach(() => {
    vi.useFakeTimers();
    logs.length = 0;
    gone = [];
    proc = new FakeProc();
    c = new ControlClient({ psmuxPath: 'psmux', session: 's', env: {}, log: (_l, m) => void logs.push(m), stallMs: STALL });
    c.on('disconnected', (r: string) => gone.push(r));
    c.start();
  });
  afterEach(() => vi.useRealTimers());

  /** 타이머가 돌기 전에 시계만 앞당겨 main 루프가 막혔다가 풀린 상황을 흉내 낸다. */
  const blockFor = (ms: number): void => void vi.setSystemTime(Date.now() + ms);
  const reply = (num: number): void => void proc.stdout.emit('data', Buffer.from(`%begin 1 ${num} 1\n%end 1 ${num} 1\n`));

  it('an on-time timer with no response disconnects exactly as before', () => {
    void c.command('list-panes', 60000);
    vi.advanceTimersByTime(STALL - 1);
    expect(gone).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(gone).toEqual([`stalled: no response for ${STALL}ms (head: list-panes)`]);
  });

  it('a timer that fired late re-arms once instead of disconnecting', () => {
    void c.command('list-panes', 60000);
    blockFor(STALL_LATE_MS + 500);
    vi.advanceTimersByTime(STALL);
    expect(gone).toEqual([]);
    expect(logs.some((l) => l.includes('stall timer fired') && l.includes('late'))).toBe(true);
    // 다시 잰 뒤에도 응답이 없으면 끊는다
    vi.advanceTimersByTime(STALL);
    expect(gone).toHaveLength(1);
    expect(gone[0]).toMatch(/^stalled: no response/);
  });

  it('re-arms only once per silence, even if the second timer is late too', () => {
    void c.command('list-panes', 60000);
    blockFor(STALL_LATE_MS + 500);
    vi.advanceTimersByTime(STALL);
    blockFor(STALL_LATE_MS + 500);
    vi.advanceTimersByTime(STALL);
    expect(gone).toHaveLength(1);
  });

  it('a response ends the silence, so a later late timer may re-arm again', () => {
    void c.command('list-panes', 60000);
    void c.command('list-windows', 60000);
    blockFor(STALL_LATE_MS + 500);
    vi.advanceTimersByTime(STALL);
    reply(0); // list-panes 응답 → list-windows가 남아 새 침묵 시작
    blockFor(STALL_LATE_MS + 500);
    vi.advanceTimersByTime(STALL);
    expect(gone).toEqual([]);
    vi.advanceTimersByTime(STALL);
    expect(gone).toHaveLength(1);
  });

  it('a lateness at or under the threshold still disconnects', () => {
    void c.command('list-panes', 60000);
    blockFor(STALL_LATE_MS);
    vi.advanceTimersByTime(STALL);
    expect(gone).toHaveLength(1);
  });
});
