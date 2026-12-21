// app.log 쓰기가 main 스레드를 막지 않는지: 대기열 + 한 번에 하나의 비동기 쓰기, 메모리 크기로 교체, 종료 동기 쓰기, 대기열 상한.
// 고정값은 모두 합성 데이터.

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

/** appendFile 호출 수, 지연(ms), 붙잡기(풀 때까지 끝나지 않음): 느리거나 멈춘 디스크 흉내. */
const gate = vi.hoisted(() => ({ calls: 0, delayMs: 0, hold: null as Promise<void> | null, renameHold: null as Promise<void> | null }));
vi.mock('node:fs/promises', async (orig) => {
  const m = await orig<typeof import('node:fs/promises')>();
  return {
    ...m,
    appendFile: async (...a: Parameters<typeof m.appendFile>) => {
      gate.calls++;
      if (gate.hold) await gate.hold;
      if (gate.delayMs) await new Promise((r) => setTimeout(r, gate.delayMs));
      return m.appendFile(...a);
    },
    rename: async (...a: Parameters<typeof m.rename>) => {
      if (gate.renameHold) await gate.renameHold;
      return m.rename(...a);
    },
  };
});

const tmp = mkdtempSync(join(tmpdir(), 'log-queue-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  gate.calls = 0;
  gate.delayMs = 0;
  gate.hold = null;
  gate.renameHold = null;
});

let n = 0;
/** 모듈 상태(대기열·진행 중 쓰기)가 테스트끼리 섞이지 않게 매번 새로 불러온다. */
const fresh = async (): Promise<{ L: typeof import('../../src/main/logger'); dir: string; file: string }> => {
  vi.resetModules();
  const L = await import('../../src/main/logger');
  const dir = join(tmp, `d${n++}`);
  L.initLogger(dir);
  return { L, dir, file: join(dir, 'app.log') };
};
const lines = (file: string): string[] => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);
const untilCalls = async (k: number): Promise<void> => {
  while (gate.calls < k) await new Promise((r) => setImmediate(r));
};

describe('app log queue', () => {
  it('1000 log() calls return in < 200 ms while each append takes 3 s; after flushLog the file holds them in call order', async () => {
    const { L, file } = await fresh();
    // 로거는 묶음이 1 s를 넘으면 자기 경고 줄(과 그 줄을 쓰는 묶음)을 더한다: 줄 수·쓰기 횟수가 부하에 따라 달라지지 않게 Date.now를 고정한다
    vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    gate.delayMs = 3000;
    let spent = 0;
    for (let i = 0; i < 1000; i++) {
      const t0 = performance.now();
      L.log('info', `line ${i}`);
      spent += performance.now() - t0;
      // 첫 줄의 쓰기가 시작된 뒤 나머지가 대기열에 쌓이게
      if (i === 0) await untilCalls(1);
    }
    expect(spent).toBeLessThan(200);
    await vi.advanceTimersByTimeAsync(3000);
    await untilCalls(2);
    await vi.advanceTimersByTimeAsync(3000);
    // 두 묶음이 끝난 뒤라 flushLog는 남은 것 없이 바로 끝난다(기다림 상한 타이머도 가짜라 먼저 부르면 상한에서 끝난다)
    await L.flushLog();
    const got = lines(file);
    expect(got).toHaveLength(1000);
    got.forEach((l, i) => expect(l).toMatch(new RegExp(`^\\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z \\[info\\] line ${i}$`)));
    expect(gate.calls).toBe(2); // 첫 줄 1번 + 나머지 999줄 한 묶음
  });

  it('crossing 5 MB moves app.log to app.1.log (size taken from the existing file at init); no line lost or repeated', async () => {
    const { L, dir, file } = await fresh();
    const pad = 'x'.repeat(5000);
    // 이미 5 MB에 가까운 파일: 크기는 initLogger의 stat 한 번으로 안다
    writeFileSync(file, `${'old\n'.repeat(1024 * 1024 + 1000)}`);
    L.initLogger(dir);
    for (let b = 0; b < 4; b++) {
      for (let i = 0; i < 100; i++) L.log('info', `id ${b * 100 + i} ${pad}`);
      // 부하로 묶음이 FLUSH_WAIT_MS(3 s)를 넘으면 flushLog는 false로 먼저 돌아온다: 쓰기가 정말 끝날 때까지 다시 기다린다
      while (!(await L.flushLog()));
    }
    const old = lines(join(dir, 'app.1.log'));
    const cur = lines(file);
    expect(old.length).toBeGreaterThan(0);
    // 묶음 하나가 1 s를 넘으면(전체 테스트 부하) 로거가 설계대로 자기 경고 줄을 남긴다: 그 줄만 허용하고 나머지는 모두 id 줄이어야 한다
    const rest = [...old, ...cur].filter((l) => !l.startsWith('old'));
    const isSlowNote = (l: string): boolean => / \[warn\] slow async file I\/O: app log took \d+ ms \(file \d+ bytes\)$/.test(l);
    const ids = rest.filter((l) => !isSlowNote(l)).map((l) => Number(/ id (\d+) /.exec(l)?.[1]));
    expect(ids).toEqual(Array.from({ length: 400 }, (_, i) => i));
    expect(old.filter((l) => l === 'old')).toHaveLength(1024 * 1024 + 1000);
    expect(cur.some((l) => l === 'old')).toBe(false);
  });

  it('flushLogSync writes every queued line at once; a second call adds nothing and the async writer does not repeat them', async () => {
    const { L, file } = await fresh();
    for (let i = 0; i < 50; i++) L.log('warn', `q ${i}`);
    L.flushLogSync();
    expect(lines(file).map((l) => l.replace(/^\S+ /, ''))).toEqual(Array.from({ length: 50 }, (_, i) => `[warn] q ${i}`));
    const bytes = readFileSync(file).length;
    L.flushLogSync();
    expect(readFileSync(file).length).toBe(bytes);
    await new Promise((r) => setImmediate(r));
    await L.flushLog();
    expect(readFileSync(file).length).toBe(bytes);
    expect(gate.calls).toBe(0);
  });

  it('with the append never finishing, lines over the cap are dropped and leave exactly one "lines dropped" line', async () => {
    const { L, file } = await fresh();
    let release = (): void => undefined;
    gate.hold = new Promise((r) => { release = r; });
    L.log('info', 'stuck');
    await untilCalls(1);
    const msg = 'y'.repeat(1000);
    const per = `${new Date().toISOString()} [info] ${msg} 00000\n`.length;
    const total = Math.floor(L.QUEUE_MAX_CHARS / per) + 500;
    for (let i = 0; i < total; i++) L.log('info', `${msg} ${String(i).padStart(5, '0')}`);
    // 상한 아래에 들어갈 짧은 줄도 버린다: 남으면 버린 줄들보다 늦은 줄이 표시보다 앞에 놓인다
    L.log('info', 'tiny');
    L.flushLogSync();
    const got = lines(file);
    const dropLines = got.filter((l) => / \[warn\] log: \d+ lines dropped \(write queue full\)$/.test(l));
    expect(dropLines).toHaveLength(1);
    expect(got.some((l) => l.endsWith(' tiny'))).toBe(false);
    const kept = got.filter((l) => l.includes(msg));
    const droppedCount = Number(/log: (\d+) lines dropped/.exec(dropLines[0])?.[1]);
    expect(kept.length + droppedCount).toBe(total + 1);
    expect(droppedCount).toBeGreaterThanOrEqual(500);
    // 메모리 상한: 대기열에 있던 글자 수가 상한 이하
    expect(kept.reduce((a, l) => a + l.length + 1, 0)).toBeLessThanOrEqual(L.QUEUE_MAX_CHARS);
    // 남은 줄은 순서대로, 버린 줄 표시는 그 뒤
    expect(kept.map((l) => Number(l.slice(-5)))).toEqual(Array.from({ length: kept.length }, (_, i) => i));
    expect(got.at(-1)).toBe(dropLines[0]);
    release();
    await L.flushLog();
  });

  it('flushLogSync does not rotate while an async batch is rotating; app.1.log keeps the old lines', async () => {
    const { L, dir, file } = await fresh();
    const OLD = 1_400_000; // 'old\n' x OLD = 5.6 MB > 5 MB
    writeFileSync(file, 'old\n'.repeat(OLD));
    L.initLogger(dir);
    let release = (): void => undefined;
    gate.renameHold = new Promise((r) => { release = r; });
    L.log('info', 'a');
    await new Promise((r) => setImmediate(r)); // 비동기 묶음이 rename에서 멈춤
    L.log('info', 'b');
    L.flushLogSync();
    expect(existsSync(join(dir, 'app.1.log'))).toBe(false);
    release();
    // 부하로 쓰기가 FLUSH_WAIT_MS(3 s)를 넘으면 flushLog는 false로 먼저 돌아온다: 쓰기가 정말 끝날 때까지 다시 기다린다
    while (!(await L.flushLog()));
    const all = [...lines(join(dir, 'app.1.log')), ...lines(file)];
    expect(all.filter((l) => l === 'old')).toHaveLength(OLD);
    expect(all.filter((l) => / \[info\] [ab]$/.test(l))).toHaveLength(2);
  });

  // 종료 겹침: 옛 인스턴스와 새 인스턴스가 같은 app.log를 쓴다(각자 모듈 상태 = 각자 크기 계산). 둘 다 시작할 때 5 MB 넘는 파일을 본다
  for (const syncSecond of [false, true]) {
    it(`two instances on one app.log (${syncSecond ? 'second writes sync' : 'second writes async'}): the second does not rotate again, app.1.log keeps the old lines`, async () => {
      const A = await fresh();
      const OLD = 1_400_000; // 'old\n' x OLD = 5.6 MB > 5 MB
      writeFileSync(A.file, 'old\n'.repeat(OLD));
      A.L.initLogger(A.dir);
      vi.resetModules();
      const B = await import('../../src/main/logger');
      B.initLogger(A.dir); // A가 아직 교체하기 전: 둘 다 5 MB 넘는 크기를 안다
      A.L.log('info', 'from A');
      while (!(await A.L.flushLog())); // A가 교체하고 새 app.log에 쓴다
      expect(lines(join(A.dir, 'app.1.log')).filter((l) => l === 'old')).toHaveLength(OLD);
      B.log('info', 'from B');
      if (syncSecond) B.flushLogSync();
      else while (!(await B.flushLog()));
      const all = [...lines(join(A.dir, 'app.1.log')), ...lines(A.file)];
      expect(all.filter((l) => l === 'old')).toHaveLength(OLD); // 두 번째 교체가 app.1.log를 덮어썼다면 여기서 줄어든다
      expect(lines(A.file).some((l) => l === 'old')).toBe(false);
      expect(all.filter((l) => / \[info\] from [AB]$/.test(l))).toHaveLength(2);
    });
  }

  it('flushLog gives up after FLUSH_WAIT_MS when the append never finishes and says so (false); a finished flush says true', async () => {
    const { L } = await fresh();
    let release = (): void => undefined;
    gate.hold = new Promise((r) => { release = r; });
    L.log('info', 'stuck');
    await untilCalls(1);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let done: boolean | null = null;
    const p = L.flushLog().then((ok) => { done = ok; });
    await vi.advanceTimersByTimeAsync(L.FLUSH_WAIT_MS - 1);
    expect(done).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(done).toBe(false);
    vi.useRealTimers();
    release();
    expect(await L.flushLog()).toBe(true);
  });

  it('a single line longer than the cap with no write in flight still gets its "lines dropped" line written, and logging resumes', async () => {
    const { L, file } = await fresh();
    vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000); // 느림 경고 줄이 끼지 않게(위 첫 테스트와 같은 이유)
    L.log('info', 'z'.repeat(L.QUEUE_MAX_CHARS + 1));
    // flushLog 없이 다음 차례들만 돈다: 표시 줄 쓰기가 스스로 시작돼야 한다
    for (let i = 0; i < 5 && gate.calls < 1; i++) await new Promise((r) => setImmediate(r));
    expect(gate.calls).toBe(1);
    L.log('info', 'after');
    while (!(await L.flushLog())); // 3 s 상한에 걸리면 다시 기다린다
    const got = lines(file);
    expect(got).toHaveLength(2);
    expect(got[0]).toMatch(/ \[warn\] log: 1 lines dropped \(write queue full\)$/);
    expect(got[1]).toMatch(/ \[info\] after$/);
  });

  it('a batch holding only the slow-write warning is not timed again (no chain of warnings on a slow disk)', async () => {
    const { L, file } = await fresh();
    // 첫 묶음도, 경고만 쓰는 다음 묶음도 1.5 s 걸린 것으로: 다시 재면 경고가 두 줄이 된다
    vi.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValueOnce(1500).mockReturnValueOnce(0).mockReturnValueOnce(1500);
    L.log('info', 'first');
    await L.flushLog();
    vi.restoreAllMocks();
    await L.flushLog();
    const got = lines(file);
    expect(got).toHaveLength(2);
    expect(got[1]).toMatch(/ \[warn\] slow async file I\/O: app log took 1500 ms \(file 0 bytes\)$/);
  });
});
