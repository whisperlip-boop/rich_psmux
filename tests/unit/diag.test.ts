// 멈춤·종료 진단 도우미: 멈춤 경고 간격 제한, 메모리·프로세스 요약, 비정상 종료 표지, 크래시 덤프 정리.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { argvSummary, clearRunMarker, LAG_REPORT_GAP_MS, LAG_REPORT_MS, lagReportDue, lockAckReader, lockAckWriter, memSummary, metricsSummary, noteRunStart, pruneCrashDumps, retryLock } from '../../src/main/diag';

const logs: string[] = [];
vi.mock('../../src/main/logger', () => ({ log: (l: string, m: string) => void logs.push(`${l} ${m}`), errMsg: (e: unknown) => String(e) }));

describe('lagReportDue', () => {
  it('reports only lags above the threshold', () => {
    expect(lagReportDue(LAG_REPORT_MS, 100_000, 0)).toBe(false);
    expect(lagReportDue(LAG_REPORT_MS + 1, 100_000, 0)).toBe(true);
  });
  it('allows at most one line per gap', () => {
    const t = 100_000;
    expect(lagReportDue(30_000, t + LAG_REPORT_GAP_MS - 1, t)).toBe(false);
    expect(lagReportDue(30_000, t + LAG_REPORT_GAP_MS, t)).toBe(true);
  });
});

describe('argvSummary', () => {
  it('hides the user folder, truncates items to 120 chars and keeps at most 8', () => {
    const home = 'C:\\Users\\someone';
    expect(argvSummary(['c:\\users\\someone\\AppData\\Local\\Programs\\x.exe', '--flag'], home)).toBe(JSON.stringify(['%USERPROFILE%\\AppData\\Local\\Programs\\x.exe', '--flag']));
    expect(argvSummary(['a'.repeat(200)], home)).toBe(JSON.stringify(['a'.repeat(120)]));
    expect(argvSummary(Array.from({ length: 10 }, (_, i) => `a${i}`), home)).toBe(`${JSON.stringify(['a0', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7'])} +2 more`);
    expect(argvSummary(['line\nbreak'], '')).toBe('["line\\nbreak"]');
  });
});

describe('memSummary / metricsSummary', () => {
  it('formats memory in MB', () => {
    expect(memSummary({ rss: 210 * 1048576, heapUsed: 80.4 * 1048576, external: 12.6 * 1048576 })).toBe('rss 210 MB, heap 80 MB, ext 13 MB');
  });
  it('groups processes by type with count, summed cpu and working set', () => {
    const p = (type: string, cpu: number, wsKb: number) => ({ type, cpu: { percentCPUUsage: cpu }, memory: { workingSetSize: wsKb } }) as Parameters<typeof metricsSummary>[0][number];
    expect(metricsSummary([p('Browser', 12.34, 204800), p('Tab', 1, 102400), p('Utility', 0.5, 10240), p('Utility', 0.25, 10240)]))
      .toBe('Browser x1 cpu 12.3% ws 200 MB, Tab x1 cpu 1.0% ws 100 MB, Utility x2 cpu 0.8% ws 20 MB');
    expect(metricsSummary([])).toBe('none');
  });
});

describe('run marker', () => {
  let dir = '';
  let file = '';
  const t0 = new Date('2026-12-14T09:00:00.000Z');
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'diag-'));
    file = join(dir, 'run-marker.json');
    logs.length = 0;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('first start and a start after a clean quit log nothing and write the marker', () => {
    noteRunStart(file, 11, '1.1.3', t0);
    expect(logs).toEqual([]);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ pid: 11, version: '1.1.3', startedAt: t0.toISOString() });
    clearRunMarker(file);
    expect(existsSync(file)).toBe(false);
    noteRunStart(file, 12, '1.1.3', t0);
    expect(logs).toEqual([]);
  });

  it('a leftover marker logs one warn line and is overwritten', () => {
    noteRunStart(file, 11, '1.1.2', t0);
    noteRunStart(file, 22, '1.1.3', new Date('2026-12-14T10:00:00.000Z'));
    expect(logs).toEqual(['warn previous run (pid 11, version "1.1.2", started at "2026-12-14T09:00:00.000Z") ended without a clean quit']);
    expect(JSON.parse(readFileSync(file, 'utf8')).pid).toBe(22);
  });

  it('a corrupt marker still warns, and fs failures never throw', () => {
    writeFileSync(file, '{"pid":1,"ver');
    noteRunStart(file, 33, '1.1.3', t0);
    expect(logs).toEqual(['warn previous run ended without a clean quit (run marker unreadable)']);
    expect(JSON.parse(readFileSync(file, 'utf8')).pid).toBe(33);
    // 표지 경로가 폴더면 읽기·쓰기·지우기 모두 실패 → 기록만
    logs.length = 0;
    const bad = join(dir, 'as-dir');
    mkdirSync(bad);
    expect(() => noteRunStart(bad, 44, '1.1.3', t0)).not.toThrow();
    expect(() => clearRunMarker(bad)).not.toThrow();
    expect(logs.map((l) => l.split(':')[0])).toEqual(['warn run marker read failed', 'warn run marker write failed', 'warn run marker delete failed']);
    clearRunMarker(join(dir, 'missing.json'));
    expect(logs).toHaveLength(3);
  });
});

describe('pruneCrashDumps', () => {
  let dir = '';
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dumps-'));
    logs.length = 0;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('keeps the newest dumps by mtime and leaves other files alone', () => {
    for (let i = 1; i <= 7; i++) {
      const f = join(dir, `d${i}.dmp`);
      writeFileSync(f, 'x');
      utimesSync(f, 1_700_000_000 + i, 1_700_000_000 + i);
    }
    writeFileSync(join(dir, 'metadata'), 'm');
    pruneCrashDumps(dir, 5);
    expect(readdirSync(dir).sort()).toEqual(['d3.dmp', 'd4.dmp', 'd5.dmp', 'd6.dmp', 'd7.dmp', 'metadata']);
    expect(logs).toEqual([`info crash dumps: 7 on disk (newest ${new Date(1_700_000_007_000).toISOString()}), removed 2 beyond the newest 5`]);
  });

  it('a missing folder or no dumps logs nothing', () => {
    pruneCrashDumps(join(dir, 'nope'), 5);
    pruneCrashDumps(dir, 5);
    expect(logs).toEqual([]);
  });
});

describe('retryLock', () => {
  /** 가짜 시계: sleep과 느린 잠금 요청만 시간을 움직인다. */
  const clock = () => {
    let t = 1_000;
    return { now: () => t, sleep: (ms: number) => void (t += ms), pass: (ms: number) => void (t += ms) };
  };

  it('returns the wait once the lock is obtained, with numbered retries', () => {
    const c = clock();
    const tries: number[] = [];
    expect(retryLock((n) => (tries.push(n), n === 3), c.sleep, c.now, 500, 8000)).toBe(1500);
    expect(tries).toEqual([1, 2, 3]);
  });

  it('gives up after the bounded wait when the lock never frees', () => {
    const c = clock();
    let tries = 0;
    expect(retryLock(() => (tries++, false), c.sleep, c.now, 500, 8000)).toBeNull();
    expect(tries).toBe(16);
    expect(c.now() - 1_000).toBe(8000);
  });

  it('a slow lock request starts no retry past the bound', () => {
    const c = clock();
    let tries = 0;
    expect(retryLock(() => (tries++, c.pass(3000), false), c.sleep, c.now, 500, 8000)).toBeNull();
    // 시도 시작 시각(경과): 500, 4000, 7500. 다음은 11000 + 500 > 8000이라 멈춤
    expect(tries).toBe(3);
  });

  it('stops before the next request once stop() is true (running instance answered)', () => {
    const c = clock();
    let tries = 0;
    let checks = 0;
    expect(retryLock(() => (tries++, false), c.sleep, c.now, 500, 8000, () => ++checks === 2)).toBeNull();
    expect(tries).toBe(1);
    expect(c.now() - 1_000).toBe(1000);
  });
});

describe('single-instance ack', () => {
  let dir = '';
  let file = '';
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ack-'));
    file = join(dir, 'lock-ack');
    logs.length = 0;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('matches only the pid the running instance wrote; the writer overwrites', () => {
    const write = lockAckWriter(file);
    const seen = lockAckReader(file, 4242);
    expect(seen()).toBe(false); // 아직 없음(ENOENT)은 기록하지 않는다
    write(1111); // 이전 실행의 확인
    expect(seen()).toBe(false);
    write(4242);
    expect(readFileSync(file, 'utf8')).toBe('4242');
    expect(seen()).toBe(true);
    expect(logs).toEqual([]);
  });

  it('ignores a pid that is not a positive integer (older launches send none)', () => {
    const write = lockAckWriter(file);
    for (const v of [undefined, null, '4242', 0, -1, 1.5, NaN]) write(v);
    expect(existsSync(file)).toBe(false);
  });

  it('an unreadable ack is false and logged once', () => {
    mkdirSync(file); // 폴더라 읽을 수 없다
    const seen = lockAckReader(file, 4242);
    expect(seen()).toBe(false);
    expect(seen()).toBe(false);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^warn single-instance ack read failed: /);
  });

  it('a failed write is logged once and never throws', () => {
    const write = lockAckWriter(join(dir, 'missing', 'lock-ack'));
    write(4242);
    write(4242);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^warn single-instance ack write failed: /);
  });
});
