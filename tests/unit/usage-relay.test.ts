// 추가 기능에 주는 사용량(1.1.7 R9): 재설정 시각이 지난 창은 지금 값으로 주지 않고(null), 앱이 열려 있는 동안 창이 지나면
// 한 번 다시 알린다. 지금 창은 그대로 전달한다.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createUsageRelay, RELAY_WAKE_MS } from '../../src/renderer/usageRelay';
import type { UsageDto } from '../../src/shared/usage';

const T0 = 1_800_000_000_000;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});
afterEach(() => vi.useRealTimers());

const dto = (o: Partial<UsageDto>): UsageDto => ({ fiveHour: null, sevenDay: null, model: null, updatedAt: T0 - 1000, error: null, ...o });

describe('add-on usage relay', () => {
  it('a live usage passes unchanged (same object), and null is not emitted', () => {
    const got: UsageDto[] = [];
    const r = createUsageRelay((u) => got.push(u));
    expect(r.get()).toBeNull();
    r.set(null);
    expect(got).toEqual([]);
    const u = dto({ fiveHour: { pct: 91, resetsAt: T0 + 3600_000 }, sevenDay: { pct: 40, resetsAt: null }, model: { label: 'M', pct: 5, resetsAt: T0 + 86400_000 } });
    r.set(u);
    expect(got).toHaveLength(1);
    expect(got[0]).toBe(u);
    expect(r.get()).toBe(u);
    r.dispose();
  });

  it('an expired window is not delivered as current: set() and get() give null for it, shape kept', () => {
    const got: UsageDto[] = [];
    const r = createUsageRelay((u) => got.push(u));
    r.set(dto({ fiveHour: { pct: 95, resetsAt: T0 - 1 }, sevenDay: { pct: 40, resetsAt: T0 + 86400_000 }, model: { label: 'M', pct: 9, resetsAt: T0 } }));
    expect(got).toEqual([dto({ fiveHour: null, sevenDay: { pct: 40, resetsAt: T0 + 86400_000 }, model: null })]);
    expect(r.get()).toEqual(got[0]);
    r.dispose();
  });

  it('a window that expires while open triggers exactly one update; the next expiry triggers the next one', () => {
    const got: UsageDto[] = [];
    const r = createUsageRelay((u) => got.push(u));
    const u = dto({ fiveHour: { pct: 95, resetsAt: T0 + 60_000 }, sevenDay: { pct: 92, resetsAt: T0 + 120_000 } });
    r.set(u);
    expect(got).toHaveLength(1);
    vi.advanceTimersByTime(59_999);
    expect(got).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(got).toHaveLength(2);
    expect(got[1]).toMatchObject({ fiveHour: null, sevenDay: { pct: 92 } });
    expect(r.get()).toMatchObject({ fiveHour: null });
    vi.advanceTimersByTime(60_000);
    expect(got).toHaveLength(3);
    expect(got[2]).toMatchObject({ fiveHour: null, sevenDay: null });
    vi.advanceTimersByTime(10 * 86400_000);
    expect(got).toHaveLength(3);
    r.dispose();
  });

  it('early wake-up (wall clock moved back): no emit, re-armed, then exactly one emit at the real expiry', () => {
    const got: UsageDto[] = [];
    const r = createUsageRelay((u) => got.push(u));
    r.set(dto({ fiveHour: { pct: 95, resetsAt: T0 + 60_000 } }));
    vi.setSystemTime(T0 - 30_000); // 타이머는 60 s 뒤에 깨지만 그때 벽시계는 T0 + 30 s
    vi.advanceTimersByTime(60_000);
    expect(got).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(29_999);
    expect(got).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(got).toHaveLength(2);
    expect(got[1]).toMatchObject({ fiveHour: null });
    expect(vi.getTimerCount()).toBe(0);
    r.dispose();
  });

  it('far-future reset: wakes every 60 s without emitting, then exactly one emit at expiry', () => {
    const got: UsageDto[] = [];
    const r = createUsageRelay((u) => got.push(u));
    const R = T0 + 30 * 86400_000; // setTimeout 최대 지연(약 24.8일)보다 멀다
    r.set(dto({ sevenDay: { pct: 50, resetsAt: R } }));
    vi.advanceTimersByTime(R - T0 - 1);
    expect(got).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(got).toHaveLength(2);
    expect(got[1]).toMatchObject({ sevenDay: null });
    r.dispose();
  });

  it(`wall clock moved forward past the reset: the push comes within ${RELAY_WAKE_MS / 1000} s, not after the old delay`, () => {
    const got: UsageDto[] = [];
    const r = createUsageRelay((u) => got.push(u));
    r.set(dto({ sevenDay: { pct: 92, resetsAt: T0 + 6 * 86400_000 } }));
    vi.setSystemTime(T0 + 6 * 86400_000 + 1);
    vi.advanceTimersByTime(RELAY_WAKE_MS);
    expect(got).toHaveLength(2);
    expect(got[1]).toMatchObject({ sevenDay: null });
    r.dispose();
  });

  it('set() after dispose() is ignored: no emit and no timer', () => {
    const got: UsageDto[] = [];
    const r = createUsageRelay((u) => got.push(u));
    r.dispose();
    r.set(dto({ fiveHour: { pct: 95, resetsAt: T0 + 60_000 } }));
    expect(got).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('get() returns the same filtered object until the usage or its expiry state changes', () => {
    const got: UsageDto[] = [];
    const r = createUsageRelay((u) => got.push(u));
    r.set(dto({ fiveHour: { pct: 95, resetsAt: T0 - 1 }, sevenDay: { pct: 40, resetsAt: T0 + 60_000 } }));
    const a = r.get();
    expect(r.get()).toBe(a);
    expect(got[0]).toBe(a);
    vi.advanceTimersByTime(60_000); // sevenDay도 지남 → 새 객체 한 번
    const b = r.get();
    expect(b).not.toBe(a);
    expect(b).toMatchObject({ fiveHour: null, sevenDay: null });
    expect(r.get()).toBe(b);
    expect(got[1]).toBe(b);
    r.dispose();
  });

  it('refresh delivers the same value twice (usage:update event + invoke reply, different objects): one emit; a changed value still emits', () => {
    const got: UsageDto[] = [];
    const r = createUsageRelay((u) => got.push(u));
    const mk = (pct: number): UsageDto => dto({ fiveHour: { pct, resetsAt: T0 + 3600_000 }, model: { label: 'M', pct: 5, resetsAt: null } });
    r.set(mk(50));
    r.set(mk(50));
    expect(got).toHaveLength(1);
    r.set(mk(51));
    expect(got).toHaveLength(2);
    r.set(mk(51));
    expect(got).toHaveLength(2);
    r.set(null);
    r.set(mk(51)); // after a clear the same value is new again
    expect(got).toHaveLength(3);
    expect(vi.getTimerCount()).toBe(1);
    r.dispose();
  });

  it('a duplicate value after a window expired (timer late, e.g. after a suspend) re-sends the live value once', () => {
    const got: UsageDto[] = [];
    const r = createUsageRelay((u) => got.push(u));
    const mk = (): UsageDto => dto({ fiveHour: { pct: 95, resetsAt: T0 + 60_000 }, sevenDay: { pct: 40, resetsAt: T0 + 86400_000 } });
    r.set(mk());
    r.set(mk());
    expect(got).toHaveLength(1); // a plain duplicate emits nothing
    vi.setSystemTime(T0 + 60_001); // the wall clock passed the reset; the timer has not fired
    r.set(mk());
    expect(got).toHaveLength(2);
    expect(got[1]).toMatchObject({ fiveHour: null, sevenDay: { pct: 40 } });
    r.set(mk());
    expect(got).toHaveLength(2);
    vi.advanceTimersByTime(RELAY_WAKE_MS); // the late timer must not emit the same expiry again
    expect(got).toHaveLength(2);
    r.dispose();
  });

  it('a new set() re-arms the timer (the old expiry no longer fires) and dispose() stops it', () => {
    const got: UsageDto[] = [];
    const r = createUsageRelay((u) => got.push(u));
    r.set(dto({ fiveHour: { pct: 95, resetsAt: T0 + 60_000 } }));
    r.set(dto({ fiveHour: { pct: 3, resetsAt: T0 + 5 * 3600_000 } }));
    vi.advanceTimersByTime(60_000);
    expect(got).toHaveLength(2);
    r.dispose();
    vi.advanceTimersByTime(5 * 3600_000);
    expect(got).toHaveLength(2);
  });
});
