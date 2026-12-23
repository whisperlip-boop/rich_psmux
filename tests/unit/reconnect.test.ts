// 재연결: has-session 시간 초과·실행 실패는 "세션 없음"이 아니다(끝내지 않고 재시도), 정말 없을 때만 ended,
// ended에서 [다시 연결]이 실제로 1회 시도하고 연결·루프가 겹치지 않는다.

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { sessionFiles } from '../../src/main/appData';
import type { SessionPresence } from '../../src/main/psmux/cli';
import { TabSession } from '../../src/main/psmux/sessionManager';

const logs: string[] = [];
vi.mock('../../src/main/logger', async (orig) => ({ ...(await orig<typeof import('../../src/main/logger')>()), log: (l: string, m: string) => void logs.push(`${l} ${m}`) }));
const presence = vi.hoisted(() => ({ next: vi.fn<() => Promise<SessionPresence>>() }));
vi.mock('../../src/main/psmux/cli', async (orig) => ({ ...(await orig<typeof import('../../src/main/psmux/cli')>()), checkSession: () => presence.next(), psmuxCli: async () => ({ code: 0, out: '', err: '', stderr: '', timedOut: false, exited: true, ms: 0 }) }));

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

/** 연결 없이 재연결 경로만 흉내 낸 세션(private 필드·메서드는 테스트에서만 직접 다룬다). connect는 호출 횟수만 센다. */
function fake(status: string, client: object | null) {
  const dataDir = mkdtempSync(join(tmpdir(), 'rc-'));
  dirs.push(dataDir);
  const s = new TabSession({ psmux: 'psmux', folder: 'D:\\w', leadCommand: 'claude --agent ceo', dataDir, hookCommand: null });
  const raw = s as unknown as Record<string, unknown>;
  raw.status = status;
  raw.client = client;
  let connects = 0;
  const gate: { release: (() => void) | null; wait: Promise<void> | null } = { release: null, wait: null };
  raw.connect = async (): Promise<void> => {
    connects++;
    if (gate.wait) await gate.wait;
    raw.client = { close: () => undefined };
    raw.status = 'connected';
  };
  raw.refresh = async () => {};
  raw.reapplySizes = async () => {};
  raw.resyncAfterReconnect = async () => {};
  /** connect를 release() 때까지 붙잡아 둔다(시도 도중 상태를 보기 위해). */
  const hold = (): void => { gate.wait = new Promise<void>((r) => { gate.release = r; }); };
  return { s, raw, connects: () => connects, hold, release: () => gate.release?.(), status: () => (raw.status as string), timers: () => (raw.timers as unknown[]).length };
}

beforeEach(() => {
  vi.useFakeTimers();
  logs.length = 0;
  presence.next.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('reconnect loop: existence check outcome', () => {
  it('has-session timeout / failure (unknown) keeps the tab reconnecting and retries; a later present reconnects', async () => {
    const dead = {};
    const f = fake('connected', dead);
    presence.next.mockResolvedValueOnce('unknown').mockResolvedValueOnce('unknown').mockResolvedValue('present');
    void (f.raw.onDisconnected as (c: object, r: string) => Promise<void>).call(f.s, dead, 'protocol drift');
    expect(f.status()).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(1000); // 1차: unknown
    expect(f.status()).toBe('reconnecting');
    expect(f.connects()).toBe(0);
    await vi.advanceTimersByTimeAsync(2000); // 2차: unknown
    expect(f.status()).toBe('reconnecting');
    expect(f.connects()).toBe(0);
    await vi.advanceTimersByTimeAsync(4000); // 3차: present
    expect(f.connects()).toBe(1);
    expect(f.status()).toBe('connected');
    expect(logs.some((l) => l.includes('reconnected'))).toBe(true);
    expect(logs.some((l) => l.includes('tab ended'))).toBe(false);
    f.s.detach();
  });

  it('connect() does not end the tab or attach when the existence check is inconclusive', async () => {
    const s = new TabSession({ psmux: 'psmux', folder: 'D:\\w', leadCommand: 'claude --agent ceo', dataDir: mkdtempSync(join(tmpdir(), 'rc-')), hookCommand: null });
    dirs.push((s as unknown as { opts: { dataDir: string } }).opts.dataDir);
    presence.next.mockResolvedValueOnce('unknown');
    await expect((s as unknown as { connect: () => Promise<void> }).connect()).rejects.toThrow(/could not confirm/);
    expect(s.state().status).not.toBe('ended');
    presence.next.mockResolvedValueOnce('missing');
    await expect((s as unknown as { connect: () => Promise<void> }).connect()).rejects.toThrow();
    expect(s.state().status).toBe('ended');
  });

  it('a truly missing session ends the tab, stops the loop and logs one line', async () => {
    const dead = {};
    const f = fake('connected', dead);
    presence.next.mockResolvedValue('missing');
    void (f.raw.onDisconnected as (c: object, r: string) => Promise<void>).call(f.s, dead, 'closed');
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.status()).toBe('ended');
    expect(f.connects()).toBe(0);
    expect(f.timers()).toBe(0);
    expect(f.raw.reconnecting).toBe(false);
    expect(logs.filter((l) => l.includes('no longer exists, tab ended')).length).toBe(1);
    await vi.advanceTimersByTimeAsync(30000); // 루프는 끝났다: 더 묻지 않는다
    expect(presence.next).toHaveBeenCalledTimes(1);
  });
});

describe('reconnectNow from ended', () => {
  it('with a live session starts one real attempt that reconnects and restarts the periodic work', async () => {
    const f = fake('ended', null);
    presence.next.mockResolvedValue('present');
    f.s.reconnectNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.connects()).toBe(1);
    expect(f.status()).toBe('connected');
    expect(f.timers()).toBeGreaterThan(0);
    expect(f.raw.reconnecting).toBe(false);
    f.s.detach();
  });

  it('with a missing session stays ended and does not connect', async () => {
    const f = fake('ended', null);
    presence.next.mockResolvedValue('missing');
    f.s.reconnectNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.connects()).toBe(0);
    expect(f.status()).toBe('ended');
    expect(f.raw.reconnecting).toBe(false);
  });

  it('with an inconclusive check stays ended after one attempt (no hidden retry loop); pressing again retries', async () => {
    const f = fake('ended', null);
    presence.next.mockResolvedValueOnce('unknown').mockResolvedValue('present');
    f.s.reconnectNow();
    await vi.advanceTimersByTimeAsync(30000);
    expect(presence.next).toHaveBeenCalledTimes(1);
    expect(f.status()).toBe('ended');
    f.s.reconnectNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.status()).toBe('connected');
    f.s.detach();
  });

  it('pressed twice (double click) creates only one client', async () => {
    const f = fake('ended', null);
    presence.next.mockResolvedValue('present');
    f.hold();
    f.s.reconnectNow();
    f.s.reconnectNow();
    await vi.advanceTimersByTimeAsync(0);
    f.s.reconnectNow(); // 시도 도중에도
    await vi.advanceTimersByTimeAsync(0);
    expect(f.connects()).toBe(1);
    f.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.connects()).toBe(1);
    expect(f.status()).toBe('connected');
    f.s.detach();
  });

  it('does nothing while connected, closing or terminating', async () => {
    presence.next.mockResolvedValue('present');
    const a = fake('connected', {});
    a.s.reconnectNow();
    const b = fake('ended', null);
    b.s.detach();
    b.s.reconnectNow();
    const c = fake('ended', null);
    (c.raw as { terminating: boolean }).terminating = true;
    c.s.reconnectNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(a.connects() + b.connects() + c.connects()).toBe(0);
    expect(presence.next).not.toHaveBeenCalled();
  });

  it('a disconnect right after a manual reconnect finished starts the normal loop', async () => {
    const f = fake('ended', null);
    presence.next.mockResolvedValue('present');
    f.hold();
    f.s.reconnectNow();
    await vi.advanceTimersByTimeAsync(0);
    f.release();
    await vi.advanceTimersByTimeAsync(0);
    const c = f.raw.client as object;
    // 시도가 끝난 뒤의 끊김: 실행 중인 루프가 없으므로 일반 루프 1개가 돈다
    void (f.raw.onDisconnected as (c: object, r: string) => Promise<void>).call(f.s, c, 'lost');
    expect(f.status()).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.connects()).toBe(2);
    f.s.detach();
  });

  it('a disconnect while the attempt is still running does not start a second loop; the running one retries', async () => {
    const f = fake('ended', null);
    presence.next.mockResolvedValue('present');
    let releaseRefresh: () => void = () => undefined;
    let refreshes = 0;
    f.raw.refresh = async (): Promise<void> => { if (refreshes++ === 0) await new Promise<void>((r) => { releaseRefresh = r; }); };
    f.s.reconnectNow();
    await vi.advanceTimersByTimeAsync(0); // connect 끝, refresh에서 대기
    expect(f.connects()).toBe(1);
    void (f.raw.onDisconnected as (c: object, r: string) => Promise<void>).call(f.s, f.raw.client as object, 'lost');
    expect(f.status()).toBe('reconnecting');
    releaseRefresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.connects()).toBe(1); // 겹친 루프가 바로 연결하지 않았다
    await vi.advanceTimersByTimeAsync(2000); // 실행 중이던 루프가 백오프 뒤 한 번 더 시도
    expect(f.connects()).toBe(2);
    expect(f.status()).toBe('connected');
    f.s.detach();
  });

  it('closes the client of an attempt that failed after connect, so the next attempt cannot leak it', async () => {
    const dead = {};
    const f = fake('connected', dead);
    presence.next.mockResolvedValue('present');
    const closed: string[] = [];
    let n = 0;
    // 실제 ControlClient.close처럼 닫으면 disconnected가 나와 onDisconnected로 이어진다
    f.raw.connect = async (): Promise<void> => {
      const id = `c${++n}`;
      const c: { close: (r?: string) => void } = {
        close: (r) => { closed.push(`${id}:${r}`); void (f.raw.onDisconnected as (c: object, r: string) => Promise<void>).call(f.s, c, String(r)); },
      };
      f.raw.client = c;
      f.raw.status = 'connected';
    };
    let refreshes = 0;
    f.raw.refresh = async (): Promise<void> => { if (refreshes++ === 0) throw new Error('disk stall'); };
    void (f.raw.onDisconnected as (c: object, r: string) => Promise<void>).call(f.s, dead, 'lost');
    await vi.advanceTimersByTimeAsync(1000); // 1차: connect 후 refresh 실패 -> 그 클라이언트를 닫는다
    expect(closed).toEqual(['c1:reconnect failed after connect']);
    expect(f.status()).toBe('reconnecting');
    expect(f.raw.client).toBeNull();
    await vi.advanceTimersByTimeAsync(2000); // 2차: 성공
    expect(n).toBe(2);
    expect(closed.length).toBe(1);
    expect(f.status()).toBe('connected');
    f.s.detach();
  });

  it('kill() keeps the app files unless the session is confirmed missing', async () => {
    for (const [result, kept] of [['unknown', true], ['present', true], ['missing', false]] as const) {
      const f = fake('connected', { close: () => undefined });
      const meta = sessionFiles((f.raw.opts as { dataDir: string }).dataDir, f.s.session).meta;
      mkdirSync(dirname(meta), { recursive: true });
      writeFileSync(meta, '{}');
      presence.next.mockResolvedValue(result);
      await f.s.kill();
      expect(existsSync(meta), result).toBe(kept);
    }
  });
});
