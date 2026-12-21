// 리드 칸 크기 재적용(reapplyNarrowed)의 구간별 시도 횟수·한 열 줄였다 되돌리기, 창 분리를 포기한 칸의 느린 재시도.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

import { needsReapply, parseListPanes, type PaneInfo } from '../../src/main/psmux/panes';
import { TabSession } from '../../src/main/psmux/sessionManager';

const logs: string[] = [];
vi.mock('../../src/main/logger', async (orig) => ({ ...(await orig<typeof import('../../src/main/logger')>()), log: (l: string, m: string) => void logs.push(`${l} ${m}`) }));

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
afterEach(() => vi.restoreAllMocks());

type Reply = { ok: boolean; lines: string[] };

/**
 * 연결 없이 psmux 명령만 흉내 낸 세션. 칸 목록은 rows(`%id @win w h dead windowPanes cmd`), resize-window는 onResize가 정한다.
 * private 필드·메서드는 테스트에서만 직접 다룬다.
 */
function fake(rows: string[]) {
  const dataDir = mkdtempSync(join(tmpdir(), 'pr-'));
  dirs.push(dataDir);
  const s = new TabSession({ psmux: 'psmux', folder: 'D:\\w', leadCommand: 'claude --agent ceo', dataDir, hookCommand: null });
  const raw = s as unknown as Record<string, unknown>;
  const sim = {
    rows,
    sent: [] as string[],
    /** resize-window 처리(기본: 그 창의 칸 크기를 요청대로). false를 돌려주면 실패 응답. */
    onResize: (win: string, x: number, y: number): boolean => {
      sim.rows = sim.rows.map((r) => { const f = r.split(' '); return f[1] === win ? [f[0], f[1], x, y, ...f.slice(4)].join(' ') : r; });
      return true;
    },
    breakOk: false,
    listOk: true,
  };
  raw.leadPaneId = '%0';
  raw.client = { barrier: async () => true };
  raw.trackLeadExit = async () => {};
  raw.relabel = () => {};
  raw.resync = async () => {};
  raw.cmd = async (c: string): Promise<Reply> => {
    sim.sent.push(c);
    let m = /^resize-window -t (@\d+) -x (\d+) -y (\d+)$/.exec(c);
    if (m) return { ok: sim.onResize(m[1], Number(m[2]), Number(m[3])), lines: [] };
    if (c.startsWith('list-panes -s ')) return { ok: true, lines: sim.rows };
    m = /^list-panes -t (@\d+) /.exec(c);
    if (m) return { ok: sim.listOk, lines: sim.listOk ? sim.rows.filter((r) => r.split(' ')[1] === m![1]) : [] };
    m = /^break-pane -d -s (%\d+)$/.exec(c);
    if (m) {
      if (!sim.breakOk) return { ok: false, lines: ['failed'] };
      const id = m[1];
      sim.rows = sim.rows.map((r) => { const f = r.split(' '); return f[0] === id ? [id, '@9', f[2], f[3], f[4], 1, ...f.slice(6)].join(' ') : [...f.slice(0, 5), 1, ...f.slice(6)].join(' '); });
      return { ok: true, lines: [] };
    }
    return { ok: true, lines: [] };
  };
  const setPanes = (): void => { raw.panes = new Map(parseListPanes(sim.rows).map((p) => [p.paneId, p])); };
  setPanes();
  const reapply = (): Promise<void> => (raw.reapplyNarrowed as () => Promise<void>).call(s);
  const refresh = (): Promise<void> => (raw.refreshOnce as () => Promise<void>).call(s);
  const resizes = (): number => sim.sent.filter((c) => c.startsWith('resize-window')).length;
  const lead = (): PaneInfo => (raw.panes as Map<string, PaneInfo>).get('%0')!;
  (raw.desired as Map<string, { cols: number; rows: number }>).set('%0', { cols: 120, rows: 40 });
  return { s, raw, sim, setPanes, reapply, refresh, resizes, lead };
}

describe('re-apply episode counter', () => {
  it('stops after 3 counted attempts; a new card size or a shared window starts a new episode', async () => {
    const f = fake(['%0 @0 80 40 0 1 claude']);
    f.sim.onResize = () => true; // psmux가 크기를 무시해 폭이 그대로
    for (let i = 0; i < 3; i++) await f.reapply();
    const n = f.resizes();
    expect(n).toBe(9); // 시도마다 resize-window, 한 열 줄이기, 되돌리기
    await f.reapply();
    expect(f.resizes()).toBe(n); // 구간 한도: 더 시도하지 않는다
    await f.s.resizePane('%0', 120, 40); // 새 카드 크기 = 새 구간
    const m = f.resizes();
    await f.reapply();
    expect(f.resizes()).toBeGreaterThan(m);
    await f.reapply();
    await f.reapply();
    const k = f.resizes();
    await f.reapply();
    expect(f.resizes()).toBe(k);
    // 팀원이 리드 창을 나눴다가 같은 refresh에서 분리됨: 분리 전 목록에서 창을 같이 쓴 리드는 새 구간
    f.sim.rows = ['%0 @0 80 40 0 2 claude', '%1 @0 40 40 0 2 claude'];
    f.sim.breakOk = true;
    await f.refresh();
    expect(f.resizes()).toBeGreaterThan(k);
  });

  it('an attempt without a size answer does not count', async () => {
    const f = fake(['%0 @0 80 40 0 1 claude']);
    f.sim.listOk = false;
    for (let i = 0; i < 5; i++) await f.reapply();
    expect(f.resizes()).toBe(5); // 매번 시도(응답 없음은 세지 않음), 크기를 모르니 한 열 줄이기는 하지 않는다
  });

  it('restores a pane shrunk only in height (N-1 rows stays accepted)', async () => {
    const f = fake(['%0 @0 120 20 0 1 claude']);
    await f.reapply();
    expect(f.lead()).toMatchObject({ width: 120, height: 40 });
    const g = fake(['%0 @0 120 39 0 1 claude']);
    await g.reapply();
    expect(g.resizes()).toBe(0);
  });

  it('a failed restore after the one-column nudge is retried once, so the window is not left one column narrow', async () => {
    const f = fake(['%0 @0 80 40 0 1 claude']);
    const calls: number[] = [];
    const base = f.sim.onResize;
    f.sim.onResize = (win, x, y) => {
      calls.push(x);
      if (calls.length === 1) return true; // 같은 크기 무시: 폭 그대로
      if (calls.length === 3) return false; // 한 열 줄인 뒤 되돌리기 실패
      return base(win, x, y);
    };
    await f.reapply();
    expect(calls).toEqual([120, 119, 120, 120]);
    expect(f.lead().width).toBe(120);
  });

  it('both restores fail on the last attempt of the episode: the next refresh restores the one-column-narrow pane, without another nudge, and the extra attempts are bounded', async () => {
    const f = fake(['%0 @0 80 40 0 1 claude']);
    const failures = f.raw.paneOpFailures as Map<string, number>;
    failures.set('size %0', 2); // the last attempt of the episode
    const calls: number[] = [];
    let restoreOk = false;
    const base = f.sim.onResize;
    f.sim.onResize = (win, x, y) => {
      calls.push(x);
      if (calls.length === 1) return true; // same size ignored: width unchanged
      if (x === 120 && !restoreOk) return false; // every restore after the nudge fails
      return base(win, x, y);
    };
    await f.reapply();
    expect(calls).toEqual([120, 119, 120, 120]);
    expect(f.lead().width).toBe(119);
    restoreOk = true;
    const n = f.resizes();
    await f.reapply();
    expect(f.lead().width).toBe(120);
    expect(calls.slice(4)).toEqual([120]); // restore only, no nudge
    expect(f.resizes()).toBe(n + 1);
    await f.reapply();
    expect(f.resizes()).toBe(n + 1); // fixed: nothing more

    // a restore that keeps failing is retried only a bounded number of times
    const g = fake(['%0 @0 80 40 0 1 claude']);
    (g.raw.paneOpFailures as Map<string, number>).set('size %0', 2);
    let k = 0;
    const gBase = g.sim.onResize;
    g.sim.onResize = (win, x, y) => (++k === 1 ? true : x === 120 ? false : gBase(win, x, y));
    for (let i = 0; i < 12; i++) await g.reapply();
    expect(g.lead().width).toBe(119);
    expect(g.resizes()).toBe(4 + 3); // first attempt (nudge) + 3 restore-only attempts
  });
});

describe('needsReapply rows', () => {
  const p = (h: number): PaneInfo => ({ paneId: '%1', windowId: '@1', width: 120, height: h, dead: false, windowPanes: 1, command: 'claude' });
  it('height differs by more than the N-1 quirk', () => {
    expect(needsReapply(p(20), { cols: 120, rows: 40 })).toBe(true);
    expect(needsReapply(p(41), { cols: 120, rows: 40 })).toBe(true);
    expect(needsReapply(p(39), { cols: 120, rows: 40 })).toBe(false);
  });
});

describe('break-pane retry after giving up', () => {
  it('retries a teammate left in the lead window every 30 s instead of never', async () => {
    const f = fake(['%0 @0 80 40 0 2 claude', '%1 @0 40 40 0 2 claude']);
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const breaks = (): number => f.sim.sent.filter((c) => c.startsWith('break-pane')).length;
    for (let i = 0; i < 4; i++) await f.refresh();
    expect(breaks()).toBe(3); // 3번 실패 뒤 포기
    now += 29_000;
    await f.refresh();
    expect(breaks()).toBe(3);
    now += 1_000;
    await f.refresh();
    expect(breaks()).toBe(4); // 30초 뒤 다시
    await f.refresh();
    expect(breaks()).toBe(4);
    expect(logs.filter((l) => /break-pane %1 failed/.test(l))).toHaveLength(3); // 포기한 뒤의 실패는 기록하지 않는다
    now += 30_000;
    f.sim.breakOk = true;
    (f.raw.desired as Map<string, { cols: number; rows: number }>).set('%1', { cols: 100, rows: 30 }); // 카드가 원한 크기(창 공유 중이라 적용 못 함)
    const before = f.sim.sent.length;
    await f.refresh();
    expect(breaks()).toBe(5);
    expect((f.raw.panes as Map<string, PaneInfo>).get('%1')).toMatchObject({ windowId: '@9', windowPanes: 1, width: 100, height: 30 });
    expect(f.sim.sent.slice(before)).toContain('resize-window -t @9 -x 100 -y 30'); // 분리된 팀원이 카드 크기를 받는다
    expect((f.raw.breakRetryAt as Map<string, number>).size).toBe(0);
  });

  it('stops after 10 slow retries with one warn line; a removed pane (new episode) starts a fresh count', async () => {
    const f = fake(['%0 @0 80 40 0 2 claude', '%1 @0 40 40 0 2 claude']);
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const breaks = (): number => f.sim.sent.filter((c) => c.startsWith('break-pane')).length;
    const gaveUp = (): number => logs.filter((l) => /break-pane %1.*no more retries/.test(l)).length;
    logs.length = 0;
    for (let i = 0; i < 3; i++) await f.refresh(); // 3 failed attempts: giving up
    for (let i = 0; i < 10; i++) {
      now += 30_000;
      await f.refresh();
    }
    expect(breaks()).toBe(13); // 3 + 10 retries
    expect(gaveUp()).toBe(1);
    for (let i = 0; i < 5; i++) {
      now += 30_000;
      await f.refresh();
    }
    expect(breaks()).toBe(13); // no more retries
    expect(gaveUp()).toBe(1);
    expect((f.raw.breakRetryAt as Map<string, number>).size).toBe(0);
    // the pane goes away and a new one with the same id shows up: fresh count
    f.sim.rows = ['%0 @0 80 40 0 1 claude'];
    await f.refresh();
    f.sim.rows = ['%0 @0 80 40 0 2 claude', '%1 @0 40 40 0 2 claude'];
    await f.refresh();
    expect(breaks()).toBe(14);
  });
});
