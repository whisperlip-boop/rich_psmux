// 멈춤·종료 진단 도우미: 멈춤 경고 간격 제한, 메모리·프로세스 요약, 비정상 종료 표지, 크래시 덤프 정리.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { argvSummary, busyFresh, clearLockAcks, clearRunMarker, DIAG_LOG_TAIL_BYTES, diagnosticsText, HANG_WATCH_SRC, hangStep, type HangState, LAG_REPORT_GAP_MS, LAG_REPORT_MS, lagReportDue, listCrashDumps, lockAckReader, lockAckWriter, lockAnswer, lockNoAnswer, memSummary, metricsSummary, noteRunStart, pruneCrashDumps, readTail, retryLock, secretMask } from '../../src/main/diag';
import { homeMask } from '../../src/main/logger';

const logs: string[] = [];
vi.mock('../../src/main/logger', async (orig) => ({ ...(await orig<typeof import('../../src/main/logger')>()), log: (l: string, m: string) => void logs.push(`${l} ${m}`), errMsg: (e: unknown) => String(e) }));

/**
 * 같은 일을 여러 번 돌려 이 프로세스가 쓴 CPU 시간(user+system, ms)의 최솟값과 그 결과를 돌려준다. 선형성 검사는 알고리즘 비용을
 * 재야 하는데, 벽시계 시간은 부하가 큰 전체 실행에서 CPU를 기다린 시간까지 더해 선형 코드도 상한을 넘는다(5번 중 가장 빠른 것도
 * 788 ms로 잰 적이 있다). CPU 시간은 기다린 시간을 세지 않는다. 이차·되짚기 코드는 CPU를 계속 쓰므로 상한을 넘는다.
 * 한 번이 상한의 4배를 넘으면 더 돌리지 않는다(진짜 회귀는 한 번에 실패하고, 반환값도 상한을 넘는다).
 * (vitest 기본 forks 풀이라 테스트 파일마다 프로세스가 따로다. 해상도는 약 15 ms.)
 */
function bestCpuMs<T>(runs: number, limitMs: number, fn: () => T): { ms: number; out: T } {
  let ms = Infinity;
  let out!: T;
  for (let i = 0; i < runs; i++) {
    const c0 = process.cpuUsage();
    out = fn();
    const c = process.cpuUsage(c0);
    const one = (c.user + c.system) / 1000;
    ms = Math.min(ms, one);
    if (one > 4 * limitMs) break;
  }
  return { ms, out };
}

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
    // 접두가 아닌 곳·여러 번 나와도 모두 가린다(정규식 문자는 글자 그대로)
    expect(argvSummary(['--dir=C:\\Users\\someone\\a;c:\\users\\SOMEONE\\b'], home)).toBe(JSON.stringify(['--dir=%USERPROFILE%\\a;%USERPROFILE%\\b']));
    expect(argvSummary(['C:\\Users\\a.b\\x', 'C:\\Users\\aXb'], 'C:\\Users\\a.b')).toBe(JSON.stringify(['%USERPROFILE%\\x', 'C:\\Users\\aXb']));
  });

  it('also hides the forward-slash and 8.3 short-name forms of the user folder', () => {
    const home = 'C:\\Users\\someone.else';
    expect(argvSummary(['C:/Users/someone.else/a', 'c:\\users//SOMEON~1.ELS\\b', '--x=C:/Users/SOMEON~12.ELS/c', 'C:\\Users\\Public\\d', 'D:\\Users\\someone.else', 'abc~1'], home))
      .toBe(JSON.stringify(['%USERPROFILE%/a', '%USERPROFILE%\\b', '--x=%USERPROFILE%/c', 'C:\\Users\\Public\\d', 'D:\\Users\\someone.else', 'abc~1']));
    expect(argvSummary(['/home/me/x', 'me'], '/home/me/')).toBe(JSON.stringify(['%USERPROFILE%/x', 'me']));
    // 이름으로 시작하는 다른 폴더는 그대로, 8.3 확장자까지 가린다
    expect(argvSummary(['C:\\Users\\ab;', 'C:\\Users\\abc\\x', 'C--Users-ab-proj', 'C--Users-abc-x', 'C:\\Users\\FIRST~1.LAS\\y'], 'C:\\Users\\ab'))
      .toBe(JSON.stringify(['%USERPROFILE%;', 'C:\\Users\\abc\\x', '%USERPROFILE%-proj', 'C--Users-abc-x', '%USERPROFILE%\\y']));
    // 문장 끝 '.'·'-'(끝·공백 앞)는 가리고, ab.old·ab-old·ab_1·abc 형제 폴더는 그대로
    expect(argvSummary(['read C:\\Users\\ab.', 'C:\\Users\\ab. x', 'C:\\Users\\ab-', 'C:\\Users\\ab- x', 'C:\\Users\\ab.old', 'C:\\Users\\ab-old', 'C:\\Users\\ab_1', 'C:\\Users\\abc'], 'C:\\Users\\ab'))
      .toBe(JSON.stringify(['read %USERPROFILE%.', '%USERPROFILE%. x', '%USERPROFILE%-', '%USERPROFILE%- x', 'C:\\Users\\ab.old', 'C:\\Users\\ab-old', 'C:\\Users\\ab_1', 'C:\\Users\\abc']));
    // MSYS·WSL 표기는 사용자 폴더의 드라이브로, 같은 오른쪽 경계
    expect(argvSummary(['/c/Users/ab/x', '/mnt/c/Users/ab.', '/C/Users/AB', '/c/Users/abc/x', '/d/Users/ab/x', '/mnt/d/Users/ab'], 'C:\\Users\\ab'))
      .toBe(JSON.stringify(['%USERPROFILE%/x', '%USERPROFILE%.', '%USERPROFILE%', '/c/Users/abc/x', '/d/Users/ab/x', '/mnt/d/Users/ab']));
    expect(argvSummary(['/e/Users/ab/x'], 'E:\\Users\\ab')).toBe(JSON.stringify(['%USERPROFILE%/x']));
  });

  it('a home name with a lone surrogate does not throw and its plain forms are still masked', () => {
    const home = 'C:\\Users\\ab\uD800c';
    expect(() => argvSummary([`${home}\\x`], home)).not.toThrow();
    expect(argvSummary([`${home}\\x`, 'C:/Users/ab\uD800c/y'], home)).toBe(JSON.stringify(['%USERPROFILE%\\x', '%USERPROFILE%/y']));
  });

  it('uses the 8.3 form only under a real parent folder, and masks the percent-encoded file-URL spelling', () => {
    // 부모가 드라이브뿐이거나 없으면 8.3 가리기를 하지 않는다
    expect(argvSummary(['C:\\PROGRA~1\\y', 'C:\\x\\z'], 'C:\\x')).toBe(JSON.stringify(['C:\\PROGRA~1\\y', '%USERPROFILE%\\z']));
    expect(argvSummary(['main thread blocked ~5 s'], 'x')).toBe(JSON.stringify(['main thread blocked ~5 s']));
    const sp = 'C:\\Users\\John Smith';
    expect(argvSummary(['file:///C:/Users/John%20Smith/a.txt', 'file:///c:/users/john%20smith', 'file:///C:/Users/John%20Smith2/x', 'C:\\Users\\John Smith\\b'], sp))
      .toBe(JSON.stringify(['file:///%USERPROFILE%/a.txt', 'file:///%USERPROFILE%', 'file:///C:/Users/John%20Smith2/x', '%USERPROFILE%\\b']));
    expect(argvSummary(['file:///C:/Users/%ED%99%8D%EA%B8%B8%EB%8F%99/x', 'file:///C:/Users/%ed%99%8d%ea%b8%b8%eb%8f%99/y'], 'C:\\Users\\홍길동'))
      .toBe(JSON.stringify(['file:///%USERPROFILE%/x', 'file:///%USERPROFILE%/y']));
  });

  it('masks the projects folder name built from the 8.3 short path; other encoded names stay', () => {
    const home = 'C:\\Users\\someone';
    expect(argvSummary(['projects\\C--Users-SOMEON-1-proj\\a.jsonl', 'c--users-someon-12', 'C--Users-SOME-O-1-x', 'C--Users-SOMEON-1-abc'], home))
      .toBe(JSON.stringify(['projects\\%USERPROFILE%-proj\\a.jsonl', '%USERPROFILE%', '%USERPROFILE%-x', '%USERPROFILE%-abc']));
    // 짧은 이름 확장자(-ELS)는 이름에 '.'이 있을 때만
    expect(argvSummary(['C--Users-SOMEON-1-ELS-proj', 'C--Users-SOMEON-1-proj'], 'C:\\Users\\someone.else'))
      .toBe(JSON.stringify(['%USERPROFILE%-proj', '%USERPROFILE%-proj']));
    const keep = ['C--Users-Public-proj', 'C--Users-SOMEON-1x', 'D--Users-SOMEON-1-proj', 'C--Users-someone2-x', 'C--Users--1', 'build-1', 'C--Users-SOMEONX-1'];
    expect(argvSummary(keep, home)).toBe(JSON.stringify(keep));
    // 영숫자 아닌 글자로 시작하는 이름(_someone → _SOMEO~1 → -SOMEO-1)
    expect(argvSummary(['C--Users--SOMEO-1-proj', 'C--Users---AB-2'], 'C:\\Users\\_someone')).toBe(JSON.stringify(['%USERPROFILE%-proj', '%USERPROFILE%']));
    const keepDash = ['C--Users--1', 'C--Users---1', 'C--Users------1-x', 'a -- b-1', 'C--Users--', 'x--y-1'];
    expect(argvSummary(keepDash, 'C:\\Users\\_someone')).toBe(JSON.stringify(keepDash));
    // 부모가 드라이브뿐이면 짧은 형태를 보지 않는다(path 쪽과 같은 규칙)
    expect(argvSummary(['C--PROGRA-1-x'], 'C:\\x')).toBe(JSON.stringify(['C--PROGRA-1-x']));
  });

  it('masks the profile path with percent-encoded separators (%5C, %2F, %3A, either hex case)', () => {
    const home = 'C:\\Users\\someone';
    expect(argvSummary([
      'C:%5CUsers%5Csomeone%5Cx', 'c%3a%5cusers%5csomeone', 'C%3A%2FUsers%2Fsomeone%2Fx', 'C:%5C%5CUsers%5C%5Csomeone%5C%5Cx',
      '?p=C%3A%5CUsers%5Csomeone%26q=1', 'C%3A%5CUsers%5CSOMEON~1%5Cx', 'C%3A%5CUsers%5Csomeone.', 'C%3A%5CUsers%5Csomeone%22',
    ], home)).toBe(JSON.stringify([
      '%USERPROFILE%%5Cx', '%USERPROFILE%', '%USERPROFILE%%2Fx', '%USERPROFILE%%5C%5Cx',
      '?p=%USERPROFILE%%26q=1', '%USERPROFILE%%5Cx', '%USERPROFILE%.', '%USERPROFILE%%22',
    ]));
    // 이름이 이어지는 꼴(글자·%20·영어 밖 글자 바이트)·다른 드라이브·다른 폴더는 그대로
    const keep = ['C%3A%5CUsers%5Csomeone2', 'C%3A%5CUsers%5Csomeone%20else', 'C%3A%5CUsers%5Csomeone%C3%A9', 'C%3A%5CUsers%5Csomeone.old',
      'D%3A%5CUsers%5Csomeone', 'C%3A%5CUsers%5CPublic', 'C%3A%5CUserssomeone', 'C%3AUsers%5Csomeone'];
    expect(argvSummary(keep, home)).toBe(JSON.stringify(keep));
    // 이름 자체가 인코딩된 꼴(공백·영어 밖 글자)
    expect(argvSummary(['C%3A%5CUsers%5CJohn%20Smith%5Cx', 'C%3A%5CUsers%5CJohn%20Smith2', 'C%3A%5CUsers%5CJohn%20Smith%20Jr'], 'C:\\Users\\John Smith'))
      .toBe(JSON.stringify(['%USERPROFILE%%5Cx', 'C%3A%5CUsers%5CJohn%20Smith2', 'C%3A%5CUsers%5CJohn%20Smith%20Jr']));
    expect(argvSummary(['C%3A%5CUsers%5C%ed%99%8d%ea%b8%b8%eb%8f%99%5Cx'], 'C:\\Users\\홍길동')).toBe(JSON.stringify(['%USERPROFILE%%5Cx']));
    // 그대로인 구분자와 섞인 꼴(VS Code URI의 file:///c%3A/Users/…)
    expect(argvSummary(['file:///c%3A/Users/someone/proj', 'C%3A\\Users\\someone', 'C:%5CUsers\\someone', 'C:/Users%2Fsomeone'], home))
      .toBe(JSON.stringify(['file:///%USERPROFILE%/proj', '%USERPROFILE%', '%USERPROFILE%', '%USERPROFILE%']));
    expect(argvSummary(['file:///c%3A/Users/John%20Smith/x'], 'C:\\Users\\John Smith')).toBe(JSON.stringify(['file:///%USERPROFILE%/x']));
    // 짝 잃은 서로게이트가 든 이름: 던지지 않고 인코딩하지 않은 이름의 꼴은 가린다
    expect(argvSummary(['C%3A%5CUsers%5Cab\uD800c%5Cx'], 'C:\\Users\\ab\uD800c')).toBe(JSON.stringify(['%USERPROFILE%%5Cx']));
  });

  it('homeMask stays linear on long runs of encoded separators and 8.3-like digits', () => {
    const hide = homeMask('C:\\Users\\someone');
    // 1 MiB에 2 s: 선형이면 15 ms 안팎(부하에도 10배 넘게 여유), 이차면 수 분(상한 없는 %2F 반복은 4만 자에 0.27 s였다)
    const MB1 = 1024 * 1024;
    const LIMIT_MS = 2000;
    for (const unit of ['%5C', 'C%3A%5C', 'C%3A/', 'C%3A%5CUsers', 'C--Users-a-1b', '1', 'C:\\Users\\', '%2F']) {
      const run = unit.repeat(Math.ceil(MB1 / unit.length));
      const t0 = performance.now();
      expect(hide(run)).toBe(run);
      expect(performance.now() - t0).toBeLessThan(LIMIT_MS);
    }
    for (const run of [`C%3A%5CUsers${'%5C'.repeat(MB1 / 3)}x`, `C--Users-a-${'1'.repeat(MB1)}x`, `C--Users-${'-'.repeat(MB1)}x`, 'C--Users--'.repeat(MB1 / 10), `C--Users--a-${'1'.repeat(MB1)}x`]) {
      const t0 = performance.now();
      expect(hide(run)).toBe(run);
      expect(performance.now() - t0).toBeLessThan(LIMIT_MS);
    }
    // 첫 이름이 빈 POSIX 폴더: 인코딩 구분자 반복 상한이 없으면 시작점마다 끝까지 훑는다
    const run = '%2F'.repeat(MB1 / 3);
    const t0 = performance.now();
    expect(homeMask('/home/me')(run)).toBe(run);
    expect(performance.now() - t0).toBeLessThan(LIMIT_MS);
    expect(homeMask('/home/me')('x=%2Fhome%2Fme%2Fa')).toBe('x=%USERPROFILE%%2Fa');
  });

  it('homeMask stays linear when the home starts with a separator (UNC, POSIX) and still masks those homes', () => {
    // 128 KiB에 2 s: 선형이면 1 ms 안팎, 구분자 반복 상한이 없으면 시작점마다 끝까지 훑어 수 초 이상(32 KiB에 0.8 s였다)
    const KB128 = 128 * 1024;
    const LIMIT_MS = 2000;
    for (const [home, run] of [['\\\\server\\share\\someone', '\\'.repeat(KB128)], ['\\\\server\\share\\someone', '/'.repeat(KB128)], ['/home/me', '/'.repeat(KB128)],
      ['\\\\server\\share\\someone', '%5C'.repeat(KB128 / 3)], ['/home/me', '%2F/'.repeat(KB128 / 4)], ['/home/me', `/home${'/'.repeat(KB128)}x`]]) {
      const hide = homeMask(home);
      const t0 = performance.now();
      expect(hide(run)).toBe(run);
      expect(performance.now() - t0).toBeLessThan(LIMIT_MS);
    }
    const unc = homeMask('\\\\server\\share\\someone');
    expect(unc('a \\\\server\\share\\someone\\x b \\\\\\\\server\\\\share\\\\someone\\\\y c //server/share/someone/z')).toBe('a %USERPROFILE%\\x b %USERPROFILE%\\\\y c %USERPROFILE%/z');
    expect(unc('\\\\server\\share\\someone2 \\\\server\\other\\someone')).toBe('\\\\server\\share\\someone2 \\\\server\\other\\someone');
    expect(homeMask('/home/me')('cd /home/me/x //home//me/y')).toBe('cd %USERPROFILE%/x %USERPROFILE%/y');
  });

  it('homeMask never leaves a form unmasked that the plain rules mask: a glued 8.3-encoded or %-encoded form does not swallow it', () => {
    expect(homeMask('C:\\Users\\some_one')('C:%5CUsers%5CSOME_O~1.C:\\Users\\some_one')).toBe('%USERPROFILE%.%USERPROFILE%');
    expect(homeMask('C:\\Users\\someone.else')('C--Users-SOMEON-1-xC:\\Users\\someone.else')).toBe('%USERPROFILE%%USERPROFILE%');
    expect(homeMask('C:\\Users\\someone')('C%3A%5CUsers%5CSOMEON~1C:\\Users\\someone\\x')).toBe('%USERPROFILE%%USERPROFILE%\\x');
  });

  it('homeMask masks any number of separators in a row (9 and 16), plain and percent-encoded, for drive, POSIX and UNC homes', () => {
    for (const n of [9, 16]) {
      const b = '\\'.repeat(n);
      const s = '/'.repeat(n);
      expect(homeMask('C:\\Users\\someone')(`a C:${b}Users${b}someone\\x b C:${s}Users${s}someone`)).toBe('a %USERPROFILE%\\x b %USERPROFILE%');
      expect(homeMask('/home/me')(`a ${s}home${s}me/x b ${b}home${b}me`)).toBe('a %USERPROFILE%/x b %USERPROFILE%');
      expect(homeMask('\\\\server\\share\\someone')(`a ${b}server${b}share${b}someone\\x b ${s}server${s}share${s}someone`)).toBe('a %USERPROFILE%\\x b %USERPROFILE%');
      const e = '%5C'.repeat(n);
      expect(homeMask('C:\\Users\\someone')(`C%3A${e}Users${e}someone%5Cx`)).toBe('%USERPROFILE%%5Cx');
      expect(homeMask('/home/me')(`${'%2F'.repeat(n)}home${'%2f'.repeat(n)}me%2Fx`)).toBe('%USERPROFILE%%2Fx');
      expect(homeMask('\\\\server\\share\\someone')(`${e}server${e}share${e}someone`)).toBe('%USERPROFILE%');
    }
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
    clearRunMarker(file, 11);
    expect(existsSync(file)).toBe(false);
    noteRunStart(file, 12, '1.1.3', t0);
    expect(logs).toEqual([]);
  });

  it('R3: clear deletes only a marker written by the given pid (a relaunched instance keeps its marker)', () => {
    noteRunStart(file, 22, '1.1.7', t0);
    clearRunMarker(file, 11); // 늦게 끝난 이전 실행(pid 11)의 will-quit
    expect(JSON.parse(readFileSync(file, 'utf8')).pid).toBe(22);
    expect(logs).toEqual(['info run marker kept (written by pid 22, not this instance)']);
    // 새 실행이 다음에 기동해도 거짓 "clean quit 없음" 줄이 없다
    clearRunMarker(file, 22);
    expect(existsSync(file)).toBe(false);
    logs.length = 0;
    noteRunStart(file, 33, '1.1.7', t0);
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
    expect(() => clearRunMarker(bad, 44)).not.toThrow();
    expect(logs.map((l) => l.split(':')[0])).toEqual(['warn run marker read failed', 'warn run marker write failed', 'warn run marker delete failed']);
    clearRunMarker(join(dir, 'missing.json'), 44);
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

describe('lockNoAnswer', () => {
  it('shows the notice only when the retry ran, the ack channel is trusted and no ack came', () => {
    const all: [boolean, boolean, boolean][] = [];
    for (const r of [false, true]) for (const t of [false, true]) for (const a of [false, true]) all.push([r, t, a]);
    // 재시도 안 함(가드·retryLock 예외), 옛 확인을 못 지움, 확인이 옴 → 모두 조용히 끝낸다
    expect(all.filter(([r, t, a]) => lockNoAnswer(r, t, a))).toEqual([[true, true, false]]);
  });
});

describe('lockAnswer', () => {
  it('ok with a window; busy while starting or quitting for up to 60 s; then no answer (hung without a window)', () => {
    expect(lockAnswer(true, 5_000_000, null)).toBe('ok');
    expect(lockAnswer(false, 59_999, null)).toBe('busy');
    expect(lockAnswer(false, 60_000, null)).toBeNull(); // 창을 만들기 전에 멈춘 기동
    expect(lockAnswer(true, 5_000_000, 59_999)).toBe('busy');
    expect(lockAnswer(true, 5_000_000, 60_000)).toBeNull(); // 끝나지 않는 종료
  });
});

describe('busyFresh', () => {
  it('trusts a busy answer only for 2 s, so an instance that answered then hung gets the notice', () => {
    expect(busyFresh(null, 10_000)).toBe(false);
    expect(busyFresh(8_001, 10_000)).toBe(true);
    expect(busyFresh(8_000, 10_000)).toBe(false);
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
    let checks = 0;
    expect(retryLock(() => (tries++, false), c.sleep, c.now, 500, 8000, () => (checks++, false))).toBeNull();
    expect(tries).toBe(16);
    expect(checks).toBe(17); // 요청마다 전에 한 번 + 마지막 요청의 답을 읽는 한 번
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
  const ack = (pid: number): string => join(dir, `lock-ack-${pid}`);
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ack-'));
    logs.length = 0;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('each refused launch sees only its own ack', () => {
    const write = lockAckWriter(dir);
    const seen = lockAckReader(dir, 4242);
    expect(seen()).toBeNull(); // 아직 없음(ENOENT)은 기록하지 않는다
    write(1111); // 다른 실행의 확인
    expect(seen()).toBeNull();
    write(4242);
    expect(readFileSync(ack(4242), 'utf8')).toBe('4242');
    expect(seen()).toBe('ok');
    expect(logs).toEqual([]);
  });

  it('a starting or quitting instance answers busy; a later ready answer replaces it', () => {
    const write = lockAckWriter(dir);
    const seen = lockAckReader(dir, 4242);
    write(4242, true);
    expect(readFileSync(ack(4242), 'utf8')).toBe('4242 busy');
    expect(seen()).toBe('busy');
    expect(seen()).toBeNull(); // 읽은 busy는 지워진다: 다음 재시도에는 새 답이 있어야 한다
    write(4242);
    expect(seen()).toBe('ok');
    writeFileSync(ack(4242), '4242 b'); // 쓰는 도중 읽힌 조각은 확인이 아니다
    expect(seen()).toBeNull();
  });

  it('two readers and one writer never starve each other, whatever the order', () => {
    const write = lockAckWriter(dir);
    const a = lockAckReader(dir, 100);
    const b = lockAckReader(dir, 200);
    // 두 실행의 요청이 엇갈려 들어와도(쓰기 A, 쓰기 B, 읽기 A, 쓰기 A, 읽기 B …) 각자 자기 확인을 본다
    write(100);
    write(200);
    expect(a()).toBe('ok');
    write(100);
    expect(b()).toBe('ok');
    expect(a()).toBe('ok');
  });

  it('a stale ack for this pid from before the launch is ignored once cleared', () => {
    writeFileSync(ack(4242), '4242'); // pid가 재사용된 예전 실행의 확인
    writeFileSync(ack(5555), '5555');
    expect(clearLockAcks(dir, 4242)).toBe(true);
    expect(lockAckReader(dir, 4242)()).toBeNull();
    expect(existsSync(ack(5555))).toBe(true); // 다른 실행의 확인은 그대로
    expect(clearLockAcks(dir, 4242)).toBe(true); // 이미 없음은 성공, 기록 없음
    expect(logs).toEqual([]);
  });

  it('the lock holder clears every leftover ack at startup', () => {
    writeFileSync(ack(1), '1');
    writeFileSync(ack(2), '2');
    writeFileSync(join(dir, 'lock-ack'), '3'); // 1.1.3 개발판의 공용 파일
    writeFileSync(join(dir, 'lock-ack-1.bak'), 'x'); // 이름이 다르면 남긴다
    writeFileSync(join(dir, 'lock-acks'), 'x');
    writeFileSync(join(dir, 'settings.json'), '{}');
    expect(clearLockAcks(dir)).toBe(true);
    expect(readdirSync(dir).sort()).toEqual(['lock-ack-1.bak', 'lock-acks', 'settings.json']);
    expect(clearLockAcks(join(dir, 'missing'))).toBe(false);
    expect(logs).toEqual(['warn single-instance ack list failed: ENOENT']);
  });

  it('a stale ack that cannot be deleted is reported once per call (the caller then ignores acks)', () => {
    mkdirSync(join(ack(4242), 'x'), { recursive: true }); // 지울 수 없는 항목(폴더)
    mkdirSync(ack(5555));
    expect(clearLockAcks(dir, 4242)).toBe(false);
    expect(clearLockAcks(dir)).toBe(false);
    expect(logs).toHaveLength(2);
    expect(logs[0]).toMatch(/^warn single-instance ack delete failed: E[A-Z]+$/);
  });

  it('ignores a pid that is not a positive integer (older launches send none)', () => {
    const write = lockAckWriter(dir);
    for (const v of [undefined, null, '4242', 0, -1, 1.5, NaN, '../x']) write(v);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('an unreadable ack is null and logged once, with the error code only', () => {
    mkdirSync(ack(4242)); // 폴더라 읽을 수 없다
    const seen = lockAckReader(dir, 4242);
    expect(seen()).toBeNull();
    expect(seen()).toBeNull();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^warn single-instance ack read failed: E[A-Z]+$/);
  });

  it('a failed write is logged once, with the error code only, and never throws', () => {
    const write = lockAckWriter(join(dir, 'missing'));
    write(4242);
    write(4242);
    expect(logs).toEqual(['warn single-instance ack write failed: ENOENT']);
  });
});

describe('hangStep', () => {
  const T0 = Date.UTC(2026, 11, 15, 1, 0, 0);
  const since = new Date(T0).toISOString();
  const fresh = (): HangState => ({ beat: 0, missed: 0, next: 5, since: T0 });
  /** 박동 없이 n번 깨우고, 나온 줄을 깬 순서(1부터)와 함께 돌려준다. */
  const idle = (s: HangState, n: number): [number, string][] => {
    const out: [number, string][] = [];
    for (let i = 1; i <= n; i++) {
      const line = hangStep(s, s.beat, T0 + i * 1000);
      if (line) out.push([i, line]);
    }
    return out;
  };

  it('logs at 5 missed wake-ups, then only at 10, 20, 40 ...', () => {
    const s = fresh();
    expect(idle(s, 80)).toEqual([5, 10, 20, 40, 80].map((n) => [n, `main thread blocked ~${n} s (no heartbeat since ${since})`]));
  });
  it('logs one resume line with the total when the heartbeat returns, then starts over', () => {
    const s = fresh();
    idle(s, 12);
    expect(hangStep(s, 1, T0 + 13_000)).toBe(`main thread responsive again after ~12 s blocked (no heartbeat since ${since})`);
    expect(s).toEqual({ beat: 1, missed: 0, next: 5, since: T0 + 13_000 });
    expect(hangStep(s, 2, T0 + 14_000)).toBeNull();
  });
  it('stays silent for gaps shorter than 5 wake-ups (one missed tick after sleep / resume)', () => {
    const s = fresh();
    expect(idle(s, 1)).toEqual([]);
    expect(hangStep(s, 1, T0 + 2000)).toBeNull();
    expect(idle(s, 4)).toEqual([]);
    expect(hangStep(s, 2, T0 + 7000)).toBeNull();
  });
  it('counts wake-ups, not wall-clock time (clock jumps between 4 wake-ups log nothing)', () => {
    const s = fresh();
    for (const dt of [3_600_000, -3_600_000, 86_400_000, 1]) expect(hangStep(s, 0, T0 + dt)).toBeNull();
  });
  it('is self-contained so the worker source can embed it with toString', () => {
    const embedded = new Function(`return ${hangStep.toString()}`)() as typeof hangStep;
    const s = fresh();
    for (let i = 0; i < 4; i++) expect(embedded(s, 0, T0)).toBeNull();
    expect(embedded(s, 0, T0)).toBe(`main thread blocked ~5 s (no heartbeat since ${since})`);
  });
  it('worker source parses (compiled, not run)', () => {
    expect(() => new Function(HANG_WATCH_SRC)).not.toThrow();
  });
});

describe('diagnostics export', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'diag-x-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('secretMask redacts token-like values and keeps ordinary text', () => {
    const fake = 'sk-ant-api03-FAKE_only-for-test';
    const jwt = 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJ0ZXN0In0.c2lnbmF0dXJl';
    const out = secretMask(`key ${fake}; Authorization: Bearer abc.def; Bearer xyz123xyz123xyz123; ${jwt}; access_token=t0k3n&x=1; "refreshToken":"r3fr3sh"; password: hunter2; tokens: 5`);
    for (const s of [fake, 'abc.def', 'xyz123xyz123xyz123', jwt, 't0k3n', 'r3fr3sh', 'hunter2']) expect(out).not.toContain(s);
    expect(out).toContain('x=1');
    expect(out).toContain('tokens: 5');
    expect(secretMask(out)).toBe(out); // 두 번 걸러도 같다
  });

  it('secretMask covers cookies, x-api-key, credentials, passwd, private_key and GitHub token shapes; leaves counts and the next line alone', () => {
    // 소스에 토큰 모양 문자열을 두지 않으려고 실행 중에 만든다
    const ghp = `${'ghp'}_${'Q'.repeat(36)}`;
    const pat = `${'github'}_pat_${'Q'.repeat(30)}_${'R'.repeat(20)}`;
    const out = secretMask([
      'Cookie: sid=c00k1e; theme=dark', 'set-cookie: x=s3t', 'x-api-key: k3yval', 'credentials=cr3d', 'credential: cr3d2',
      'passwd=pw0rd', '"private_key":"pk3y"', `push ${ghp} done`, `pat ${pat} done`,
      'output_token=12', 'input_tokens: 345', 'token=', 'next line stays',
    ].join('\n'));
    for (const s of ['c00k1e', 'dark', 's3t', 'k3yval', 'cr3d', 'pw0rd', 'pk3y', ghp, pat]) expect(out).not.toContain(s);
    expect(out).toContain('push <redacted> done');
    expect(out).toContain('output_token=12');
    expect(out).toContain('input_tokens: 345');
    expect(out).toContain('token=\nnext line stays');
    expect(secretMask('ghp_short and ghp_')).toBe('ghp_short and ghp_');
  });

  it('secretMask masks keys longer than 40 characters and keeps counts and words like "secretary"', () => {
    const key = `MY_${'VERY_LONG_'.repeat(5)}ENV_ACCESS_TOKEN`; // 69자
    expect(key.length).toBeGreaterThan(60);
    const out = secretMask(`${key}=l0ngv4l\ntokens: 5\ninput_tokens=12\nsecretary: bob`);
    expect(out).not.toContain('l0ngv4l');
    expect(out).toContain(`${key}=<redacted>`);
    expect(out).toContain('tokens: 5\ninput_tokens=12\nsecretary: bob');
  });

  it('secretMask covers pwd, passphrase, *_key forms and digit suffixes; keeps the app\'s own credentials reason lines', () => {
    const out = secretMask([
      'pwd=pw1', 'passphrase: pp2', 'AWS_SECRET_ACCESS_KEY=sak3', 'secret_key=sk4', 'secret-key: sk5', 'aws_access_key=ak6',
      'api_key_2=ak7', 'apikey3: ak8', 'token2=tk9', 'private-key=pk10',
    ].join('\n'));
    for (const s of ['pw1', 'pp2', 'sak3', 'sk4', 'sk5', 'ak6', 'ak7', 'ak8', 'tk9', 'pk10']) expect(out).not.toContain(s);
    expect(out).toContain('AWS_SECRET_ACCESS_KEY=<redacted>');
    const keep = [
      'usage refresh failed: credentials: file not found', 'credentials: no usable access token',
      'credentials: token expired (not refreshed by design)', 'credentials: unreadable (EACCES)',
      'tokens: 5', 'input_tokens=12', 'secretary: bob',
    ].join('\n');
    expect(secretMask(keep)).toBe(keep);
    expect(secretMask('credentials: hunter2')).toBe('credentials: <redacted>');
  });

  it('secretMask stays linear on long runs of words joined by - or . (no quadratic backtracking)', () => {
    // 약 4 MiB: 예전 키 규칙(시작점마다 40자 되짚기)이면 1 s를 넘는 크기, 고친 뒤에는 수십 ms. CPU 시간(5번 중 최솟값, bestCpuMs)으로 잰다
    const MB4 = 4 * 1024 * 1024;
    for (const unit of ['a', 'passwor', 'a_', 'token', 'a-', 'a.', 'eyJ-']) {
      const run = unit.repeat(Math.ceil(MB4 / unit.length));
      const { ms, out } = bestCpuMs(5, 500, () => secretMask(run));
      expect(out).toBe(run);
      expect(ms, unit).toBeLessThan(500);
    }
  });

  it('secretMask covers escaped-JSON keys, api-key, URL passwords and AWS key ids; prose "bearer" stays', () => {
    const aws = `${'AKIA'}${'Q'.repeat(16)}`;
    const out = secretMask([
      String.raw`{\"accessToken\":\"esc4p3d\",\"x\":1}`, 'api-key: k3y2', 'git https://me:p4ss@host.example/x.git', `id ${aws} end`,
      'the bearer of bad news', 'Bearer short', String.raw`{\"authorization\":\"Bearer abc\"}`,
    ].join('\n'));
    for (const s of ['esc4p3d', 'k3y2', 'p4ss', aws]) expect(out).not.toContain(s);
    expect(out).toContain(String.raw`{\"authorization\":\"<redacted>\"}`);
    expect(out).toContain(String.raw`\"accessToken\":\"<redacted>\",\"x\":1`);
    expect(out).toContain('https://me:<redacted>@host.example/x.git');
    // scheme 앞 글자·긴 scheme과 무관하게 비밀번호를 가린다
    const urls = ['curl -xhttp://me:pw1@proxy', '-Uhttps://me:pw2@host', '2.https://me:pw3@host', `${'s'.repeat(40)}://me:pw4@host`];
    const masked = secretMask(urls.join('\n'));
    for (const s of ['pw1', 'pw2', 'pw3', 'pw4']) expect(masked).not.toContain(s);
    expect(masked).toContain('-xhttp://me:<redacted>@proxy');
    expect(out).toContain('the bearer of bad news');
    expect(out).toContain('Bearer short');
  });

  it('secretMask redacts the whole quoted value with spaces (double, single, escaped quotes, escaped JSON) and stops at the line end', () => {
    expect(secretMask('password: "two words"')).toBe('password: "<redacted>"');
    expect(secretMask("password: 'two words' end")).toBe("password: '<redacted>' end");
    expect(secretMask('"password":"a b","token":"c d","x":1')).toBe('"password":"<redacted>","token":"<redacted>","x":1');
    expect(secretMask('password="a b" token=\'c d\' next words')).toBe('password="<redacted>" token=\'<redacted>\' next words');
    // 값 안의 이스케이프된 따옴표·역슬래시
    expect(secretMask(String.raw`password: "say \"hi there\" now" end`)).toBe('password: "<redacted>" end');
    expect(secretMask(String.raw`password: 'it\'s a secret' end`)).toBe("password: '<redacted>' end");
    expect(secretMask(String.raw`password: "ends with \\" end`)).toBe('password: "<redacted>" end');
    // 이스케이프된 JSON 안(따옴표는 \", 값 안 따옴표는 \\\")
    expect(secretMask(String.raw`{\"password\":\"two words\",\"x\":1}`)).toBe(String.raw`{\"password\":\"<redacted>\",\"x\":1}`);
    expect(secretMask(String.raw`{\"password\":\"a \\\"b c\\\" d\",\"x\":1}`)).toBe(String.raw`{\"password\":\"<redacted>\",\"x\":1}`);
    expect(secretMask(String.raw`{\"password\":\"a\\\\\",\"x\":1}`)).toBe(String.raw`{\"password\":\"<redacted>\",\"x\":1}`);
    expect(secretMask(String.raw`{\"password\":\"abc\tdef g\nh\",\"x\":1}`)).toBe(String.raw`{\"password\":\"<redacted>\",\"x\":1}`);
    // 닫는 따옴표가 없으면 줄 끝까지(다음 줄은 그대로, CRLF도)
    expect(secretMask('password: "two words and more\nnext line stays')).toBe('password: "<redacted>\nnext line stays');
    expect(secretMask("token='a b\r\nnext line stays")).toBe("token='<redacted>\r\nnext line stays");
    // 빈 값·개수·앱 이유 문구·비슷한 낱말은 그대로
    const keep = ['password: ""', '"input_tokens": "12"', 'credentials: "file not found"', 'tokens: "a b"', 'secretary: "bob smith"', 'the password is "two words"'].join('\n');
    expect(secretMask(keep)).toBe(keep);
    const out = secretMask('password: "two words"\ntoken=\'x y\'');
    expect(secretMask(out)).toBe(out); // 두 번 걸러도 같다
  });

  it('secretMask never shows a value the one-word rule hides: a wider value or separator does not swallow the next key', () => {
    for (const line of [
      'password: "abc token": "hunter2"', "password='abc secret'=hunter2", // S1: 따옴표 값이 다음 키를 먹는 꼴
      'pwd:  token="hunter2"', 'password:  token: hunter2', 'secret:\tAPI_TOKEN = hunter2', // S2: 넓은 구분자 뒤 다음 키
      'credentials: "token expired, password=hunter2 and more', 'credentials: "file not found token": "hunter2"', // S3: 앱 이유 문구 안
    ]) expect(secretMask(line), line).not.toContain('hunter2');
  });

  it('secretMask allows up to 8 spaces or tabs after the separator; an empty value still leaves the next line alone', () => {
    expect(secretMask('token:  "a b"')).toBe('token:  "<redacted>"');
    expect(secretMask('password:\t\thunter2 next')).toBe('password:\t\t<redacted> next');
    expect(secretMask('api_key =        k3y')).toBe('api_key =        <redacted>');
    expect(secretMask('"password":   "a b", "x": 1')).toBe('"password":   "<redacted>", "x": 1');
    const keep = ['token:  \nnext line stays', 'tokens:   5', 'input_token:    12', 'the password  is long', 'secretary:   bob', 'credentials:   file not found', `password:${' '.repeat(9)}far`].join('\n');
    expect(secretMask(keep)).toBe(keep);
  });

  it('secretMask stays linear on long quoted values and runs of quoted keys', () => {
    // 1 MiB에 2 s: 선형이면 가장 느린 것(콜백이 많은 token=" 줄)도 70 ms 안팎이라 부하에도 10배 넘게 여유, 이차면 수 분. CPU 시간(bestCpuMs)으로 잰다
    const MB1 = 1024 * 1024;
    const LIMIT_MS = 2000;
    for (const [run, want] of [
      [`password: "${'a b\\"'.repeat(MB1 / 4)}`, 'password: "<redacted>'],
      [`{\\"password\\":\\"${'a \\\\\\"'.repeat(MB1 / 6)}`, '{\\"password\\":\\"<redacted>'],
      [`{\\"password\\":\\"${'\\t a\\\\b'.repeat(MB1 / 7)}`, '{\\"password\\":\\"<redacted>'],
      // 값마다 다음 키 앞 따옴표에서 끝난다: token="token= 짝마다 하나
      ['token="'.repeat(150_000), 'token="<redacted>"'.repeat(75_000)],
      [`token='${"\\'".repeat(MB1 / 2)}`, "token='<redacted>"],
    ]) {
      const { ms, out } = bestCpuMs(3, LIMIT_MS, () => secretMask(run));
      expect(out).toBe(want);
      expect(ms, want.slice(0, 20)).toBeLessThan(LIMIT_MS);
    }
  });

  it('diagnosticsText keeps the section order, marks missing parts and masks profile paths and secrets', () => {
    const home = 'C:\\Users\\someone';
    const log = `a C:\\Users\\someone\\x\nb C:/Users/someone/y\nc C:\\Users\\SOMEON~1\\z\nd projects\\C--Users-someone-proj\ne sk-ant-api03-FAKE\n`;
    const out = diagnosticsText(['Rich psmux 1.1.4'], ['(none)'], [{ name: 'app.1.log', text: null }, { name: 'app.log', text: log }], home);
    expect(out).toBe([
      'Rich psmux 1.1.4', '', '== crash dumps ==', '(none)', '', '== app.1.log ==', '(missing)', '', '== app.log ==',
      'a %USERPROFILE%\\x', 'b %USERPROFILE%/y', 'c %USERPROFILE%\\z', 'd projects\\%USERPROFILE%-proj', 'e <redacted>', '',
    ].join('\n'));
    expect(out.toLowerCase()).not.toContain('someone');
  });

  it('diagnosticsText cuts the typed text and pane content of old control-mode lines', () => {
    const log = [
      `[cc s] drift detail: block end 3 lines ["pane secret text", "x"]; queue 1 head=send-keys -t %3 -l 'typed words' #5`,
      `[cc s] closed: stalled: no response for 15000ms (head: send-keys -t %3 -l 'typed words')`,
      'ordinary line stays',
      // 1.1.4 형태: 명령 이름뿐이라 그대로
      '[cc s] disconnected: stalled: no response for 15000ms (head: list-panes)',
      '[cc s] drift detail: block end 2 lines (lengths 17, 6); queue 2 head=display-message #4',
    ].join('\n');
    const out = diagnosticsText([], [], [{ name: 'app.log', text: log }], '');
    expect(out).not.toContain('typed words');
    expect(out).not.toContain('pane secret text');
    expect(out).toContain('[cc s] drift detail: block end 3 lines [<omitted>\n');
    expect(out).toContain('(head: send-keys <omitted>\nordinary line stays\n');
    expect(out).toContain('(head: list-panes)\n');
    expect(out).toContain('queue 2 head=display-message #4\n');
  });

  it('readTail returns null for a missing file, the whole file when small, and at most maxBytes cut at a newline', async () => {
    const f = join(dir, 'app.log');
    expect(await readTail(f, 100)).toBeNull();
    writeFileSync(f, 'one\ntwo\n');
    expect(await readTail(f, 100)).toBe('one\ntwo\n');
    writeFileSync(f, `${'x'.repeat(50)}\n${'y'.repeat(20)}\nlast\n`);
    const t = await readTail(f, 30);
    expect(t).toBe(`${'y'.repeat(20)}\nlast\n`); // 77바이트 중 끝 30바이트 창은 x줄 끝에서 시작 → 첫 줄바꿈 뒤부터
    expect(Buffer.byteLength(t!)).toBeLessThanOrEqual(30);
    // 실제 한도(5 MiB): 그보다 큰 로그도 끝 5 MiB 이하만
    writeFileSync(f, `${'z'.repeat(99)}\n`.repeat(Math.ceil(DIAG_LOG_TAIL_BYTES / 100) + 500));
    const big = await readTail(f, DIAG_LOG_TAIL_BYTES);
    expect(Buffer.byteLength(big!)).toBeLessThanOrEqual(DIAG_LOG_TAIL_BYTES);
    expect(Buffer.byteLength(big!)).toBeGreaterThan(DIAG_LOG_TAIL_BYTES - 100);
    expect(big!.startsWith('z')).toBe(true);
  });

  it('readTail: exactly maxBytes is returned whole; a cut window with no newline becomes a marker line', async () => {
    const f = join(dir, 'app.log');
    writeFileSync(f, `${'a'.repeat(29)}\n`);
    expect(await readTail(f, 30)).toBe(`${'a'.repeat(29)}\n`);
    writeFileSync(f, `x\n${'한'.repeat(40)}`); // 마지막 줄이 창보다 길고 창이 글자 중간에서 시작
    expect(await readTail(f, 31)).toBe('(line longer than the tail limit, omitted)');
  });

  it('listCrashDumps lists .dmp only, newest first, with size and time; (none) when empty or missing', () => {
    expect(listCrashDumps(join(dir, 'missing'))).toEqual(['(none)']);
    expect(listCrashDumps(dir)).toEqual(['(none)']);
    writeFileSync(join(dir, 'file'), 'x');
    expect(listCrashDumps(join(dir, 'file'))).toEqual([expect.stringMatching(/^\(list failed: E[A-Z]+\)$/)]);
    rmSync(join(dir, 'file'));
    writeFileSync(join(dir, 'old.dmp'), 'ab');
    writeFileSync(join(dir, 'new.DMP'), 'abcd');
    writeFileSync(join(dir, 'notes.txt'), 'x');
    utimesSync(join(dir, 'old.dmp'), new Date(1000_000), new Date(1000_000));
    utimesSync(join(dir, 'new.DMP'), new Date(2000_000), new Date(2000_000));
    expect(listCrashDumps(dir)).toEqual([`new.DMP  4 bytes  ${new Date(2000_000).toISOString()}`, `old.dmp  2 bytes  ${new Date(1000_000).toISOString()}`]);
  });
});
