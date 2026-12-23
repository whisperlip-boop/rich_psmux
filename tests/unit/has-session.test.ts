// checkSession: 없는 세션(exit 1, 실측)만 missing. 시간 초과·실행 실패·그 밖의 종료 코드는 unknown이고 경고를 남긴다.

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { checkSession, psmuxCli } from '../../src/main/psmux/cli';

const logs: string[] = [];
vi.mock('../../src/main/logger', () => ({ log: (l: string, m: string) => void logs.push(`${l} ${m}`), errMsg: (e: unknown) => String(e) }));

type Done = (err: (Error & { code?: number | string; killed?: boolean }) | null, stdout: string, stderr: string) => void;
const exec = vi.hoisted(() => ({ run: null as null | ((done: Done) => void) }));
vi.mock('node:child_process', () => ({
  execFile: (_f: string, _a: string[], _o: unknown, done: Done) => { exec.run?.(done); },
}));

const fail = (props: { code?: number | string | null; killed?: boolean }, stderr = ''): ((d: Done) => void) =>
  (done) => done(Object.assign(new Error('Command failed: psmux has-session'), props) as never, '', stderr);

beforeEach(() => { logs.length = 0; });

describe('checkSession', () => {
  it('exit 0 -> present', async () => {
    exec.run = (d) => d(null, '', '');
    expect(await checkSession('psmux', 's')).toBe('present');
  });

  it('exit 1 with no output (what psmux prints for a missing session) -> missing, no warning', async () => {
    exec.run = fail({ code: 1 });
    expect(await checkSession('psmux', 's')).toBe('missing');
    expect(logs).toEqual([]);
  });

  it('timeout kill -> unknown, logged with code/timedOut/elapsed', async () => {
    exec.run = fail({ code: null as never, killed: true });
    expect(await checkSession('psmux', 's')).toBe('unknown');
    expect(logs[0]).toMatch(/^warn \[s\] has-session inconclusive: code=1 exited=false timedOut=true elapsed=\d+ ms/);
  });

  it('spawn failure (string code) -> unknown', async () => {
    exec.run = fail({ code: 'ENOENT' });
    expect(await checkSession('psmux', 's')).toBe('unknown');
    expect(logs[0]).toContain('exited=false timedOut=false');
    expect(logs[0]).toContain('stderr= error=Command failed'); // stderr가 비면 실행 오류 메시지를 덧붙인다
  });

  it('other exit code -> unknown', async () => {
    exec.run = fail({ code: 2 }, 'x'.repeat(300));
    expect(await checkSession('psmux', 's')).toBe('unknown');
    expect(logs[0]).toContain('code=2 exited=true');
    expect(logs[0].length).toBeLessThan(260); // stderr은 120자까지만
    expect(logs[0]).not.toContain('error='); // psmux가 쓴 stderr가 있으면 실행 오류 메시지로 바꾸지 않는다
  });
});

describe('psmuxCli result flags', () => {
  it('reports exited/timedOut/ms without changing code mapping (non-numeric -> 1)', async () => {
    exec.run = fail({ code: 'EPERM' });
    const r = await psmuxCli('psmux', ['x']);
    expect(r).toMatchObject({ code: 1, exited: false, timedOut: false });
    expect(typeof r.ms).toBe('number');
  });
});
