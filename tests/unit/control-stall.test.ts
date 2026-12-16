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
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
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
  /** 시계를 ms 앞당기고, 그때 돈 타이머가 setImmediate(진짜, poll 뒤)로 미룬 판단까지 돌린다. */
  const advance = async (ms: number): Promise<void> => {
    vi.advanceTimersByTime(ms);
    await new Promise<void>((r) => setImmediate(r));
  };
  const reply = (num: number): void => void proc.stdout.emit('data', Buffer.from(`%begin 1 ${num} 1\n%end 1 ${num} 1\n`));

  it('an on-time timer with no response disconnects exactly as before', async () => {
    void c.command('list-panes', 60000);
    await advance(STALL - 1);
    expect(gone).toEqual([]);
    await advance(1);
    expect(gone).toEqual([`stalled: no response for ${STALL}ms (head: list-panes)`]);
  });

  it('a stall on a typed-text command logs the command name only (typed text can be a password)', async () => {
    void c.command(`send-keys -t %3 -l 'my s3cret words'`, 60000).catch(() => undefined);
    await advance(STALL);
    expect(gone).toEqual([`stalled: no response for ${STALL}ms (head: send-keys)`]);
    expect([...gone, ...logs].join('\n')).not.toContain('s3cret');
  });

  it('drift detail logs line counts and lengths, not the pane content or the typed text', async () => {
    // 표지(nonce)가 머리에 있는데 다른 내용의 블록이 오면 어긋남(drift): 본문은 칸 내용일 수 있다
    void c.barrier();
    void c.command(`send-keys -t %3 -l 'my s3cret words'`, 60000).catch(() => undefined);
    proc.stdout.emit('data', Buffer.from('%begin 1 0 1\npane c0ntent line\nsecond\n%end 1 0 1\n'));
    await advance(0);
    const all = [...gone, ...logs].join('\n');
    expect(all).toMatch(/drift detail: block end 2 lines \(lengths 17, 6\); queue 2 head=display-message #/);
    expect(all).not.toContain('c0ntent');
    expect(all).not.toContain('s3cret');
  });

  it('a timer that fired late re-arms once instead of disconnecting', async () => {
    void c.command('list-panes', 60000);
    blockFor(STALL_LATE_MS + 500);
    await advance(STALL);
    expect(gone).toEqual([]);
    expect(logs.some((l) => l.includes('stall timer fired') && l.includes('late'))).toBe(true);
    // 다시 잰 뒤에도 응답이 없으면 끊는다
    await advance(STALL);
    expect(gone).toHaveLength(1);
    expect(gone[0]).toMatch(/^stalled: no response/);
  });

  it('re-arms only once per silence, even if the second timer is late too', async () => {
    void c.command('list-panes', 60000);
    blockFor(STALL_LATE_MS + 500);
    await advance(STALL);
    blockFor(STALL_LATE_MS + 500);
    await advance(STALL);
    expect(gone).toHaveLength(1);
  });

  it('a response ends the silence, so a later late timer may re-arm again', async () => {
    void c.command('list-panes', 60000);
    void c.command('list-windows', 60000);
    blockFor(STALL_LATE_MS + 500);
    await advance(STALL);
    reply(0); // list-panes 응답 → list-windows가 남아 새 침묵 시작
    blockFor(STALL_LATE_MS + 500);
    await advance(STALL);
    expect(gone).toEqual([]);
    await advance(STALL);
    expect(gone).toHaveLength(1);
  });

  it('output already queued when the timer fires is read before the disconnect decision', async () => {
    void c.command('list-panes', 60000);
    vi.advanceTimersToNextTimer(); // 멈춤 타이머만 돈다(판단은 setImmediate로 미뤄짐)
    expect(gone).toEqual([]);
    reply(0); // poll 단계에서 읽힌 응답
    await advance(0);
    expect(gone).toEqual([]);
    expect(logs.some((l) => l.includes('stall timer fired'))).toBe(false);
  });

  it('a reply between the timer and its deferred decision keeps the newly armed timer', async () => {
    void c.command('list-panes', 60000);
    void c.command('list-windows', 60000);
    vi.advanceTimersToNextTimer(); // 멈춤 타이머만 돈다(판단은 setImmediate로 미뤄짐)
    reply(0); // list-panes 응답 → resetStall이 list-windows용 새 타이머를 건다
    await advance(0); // 미뤄진 옛 판단은 버려져야 한다
    expect(gone).toEqual([]);
    await advance(STALL - 1);
    expect(gone).toEqual([]);
    await advance(1);
    expect(gone).toEqual([`stalled: no response for ${STALL}ms (head: list-windows)`]);
  });

  it('a lateness at or under the threshold still disconnects', async () => {
    void c.command('list-panes', 60000);
    blockFor(STALL_LATE_MS);
    await advance(STALL);
    expect(gone).toHaveLength(1);
  });
});
