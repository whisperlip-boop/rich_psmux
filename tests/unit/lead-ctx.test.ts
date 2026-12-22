// 리드 컨텍스트 사용률(Rich 1.1.9): TabSession이 POLL_MS 회차마다 hooks/<세션>.ctx.json을 비동기로 읽어
// state().leadCtx를 정하는지(대화 ID·리드 실행 여부·ENOENT·읽기 오류), --settings의 statusLine 명령에 ctx 인자가 붙는지.
// 고정값은 모두 합성 데이터.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TabSession, type SessionOptions, type TabState } from '../../src/main/psmux/sessionManager';

const logs = vi.hoisted(() => [] as string[]);
vi.mock('../../src/main/logger', () => ({ log: (_l: string, m: string) => { logs.push(m); }, errMsg: (e: unknown) => String(e), slowIoNote: () => null }));
/** readFile 호출 수와 붙잡아 둘 약속(느린 디스크 흉내, 시계 없이). countSync가 켜진 동안의 동기 파일 호출 수. */
const gate = vi.hoisted(() => ({ reads: 0, hold: null as Promise<void> | null, countSync: false, syncCalls: 0 }));
vi.mock('node:fs', async (orig) => {
  const m = await orig<typeof import('node:fs')>();
  const counted = <F extends (...a: never[]) => unknown>(f: F): F => ((...a: Parameters<F>) => {
    if (gate.countSync) gate.syncCalls++;
    return f(...a);
  }) as F;
  return { ...m, readFileSync: counted(m.readFileSync), statSync: counted(m.statSync), existsSync: counted(m.existsSync), openSync: counted(m.openSync), readSync: counted(m.readSync) };
});
vi.mock('node:fs/promises', async (orig) => {
  const m = await orig<typeof import('node:fs/promises')>();
  return {
    ...m,
    readFile: (async (...a: Parameters<typeof m.readFile>) => {
      gate.reads++;
      if (gate.hold) await gate.hold;
      return m.readFile(...a);
    }) as typeof m.readFile,
  };
});

const SID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const SID2 = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

const tmp = mkdtempSync(join(tmpdir(), 'lead-ctx-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
beforeEach(() => { logs.length = 0; });
afterEach(() => {
  gate.reads = 0;
  gate.hold = null;
  gate.countSync = false;
  gate.syncCalls = 0;
});

let n = 0;
/** 연결 없이 리드 칸·대화 ID만 맞춘 세션(private 필드는 테스트에서만 직접 맞춘다). */
const make = (o: Partial<SessionOptions> = {}) => {
  const dataDir = join(tmp, `d${n++}`);
  const s = new TabSession({ psmux: 'psmux', folder: 'D:\\w', leadCommand: 'claude --agent ceo', dataDir, hookCommand: null, ...o });
  const raw = s as unknown as Record<string, unknown>;
  raw.leadPaneId = '%3';
  raw.leadSessionId = SID;
  // 이 탭이 ctx 인자를 넣어 리드를 실행한 것으로 본다(writeLeadSettings가 켜는 값, 아래 'ctx 파일을 쓸 리드가 없으면' 테스트가 따로 확인)
  raw.ctxWritable = true;
  const file = raw.ctxFile as string;
  mkdirSync(join(file, '..'), { recursive: true });
  const states: TabState[] = [];
  s.on('state', (st: TabState) => states.push(st));
  const poll = (): Promise<void> => (raw.pollCtx as () => Promise<void>).call(s);
  const put = (rec: Record<string, unknown>): void => writeFileSync(file, JSON.stringify({ v: 1, at: 1, sid: SID, pct: 42, ...rec }));
  return { s, raw, file, states, poll, put, dataDir };
};

describe('리드 컨텍스트 읽기(pollCtx → state().leadCtx)', () => {
  it('같은 대화의 기록이면 값, 바뀔 때만 상태를 낸다', async () => {
    const { s, states, poll, put } = make();
    expect(s.state().leadCtx).toBeNull(); // 아직 읽지 않음
    put({ pct: 41.6 });
    await poll();
    expect(s.state().leadCtx).toBe(41.6);
    expect(states.map((x) => x.leadCtx)).toEqual([41.6]);
    await poll(); // 같은 값 → 상태를 다시 내지 않음
    expect(states).toHaveLength(1);
    put({ pct: 12 }); // 최신 기록이 이긴다(더 낮아도)
    await poll();
    expect(states.map((x) => x.leadCtx)).toEqual([41.6, 12]);
  });

  it('대화 ID가 다르거나(팀원·이전 대화) 리드 대화를 모르면 숨김', async () => {
    const a = make();
    a.put({ sid: SID2 });
    await a.poll();
    expect(a.s.state().leadCtx).toBeNull();
    expect(a.states).toEqual([]);
    const b = make();
    b.raw.leadSessionId = null;
    b.put({});
    await b.poll();
    expect(b.s.state().leadCtx).toBeNull();
  });

  it('pct null(첫 응답 전)·형식이 다른 파일이면 숨김', async () => {
    const { s, file, poll, put } = make();
    put({ pct: null });
    await poll();
    expect(s.state().leadCtx).toBeNull();
    put({});
    await poll();
    expect(s.state().leadCtx).toBe(42);
    writeFileSync(file, '{"v":2}');
    await poll();
    expect(s.state().leadCtx).toBeNull();
  });

  it('리드 종료·리드 칸 없음이면 숨기고, 다시 돌면 같은 기록을 보인다', async () => {
    const { s, raw, poll, put } = make();
    put({});
    await poll();
    expect(s.state().leadCtx).toBe(42);
    raw.leadExited = true;
    expect(s.state().leadCtx).toBeNull();
    raw.leadExited = false;
    raw.leadGone = true;
    expect(s.state().leadCtx).toBeNull();
    raw.leadGone = false;
    expect(s.state().leadCtx).toBe(42);
  });

  it('다시 시작 칩 뒤에는 그 전 기록(끝난 프로세스의 값)을 보이지 않고, 다시 시작 뒤 기록부터 보인다', async () => {
    const { s, raw, file, poll, put } = make();
    put({ at: 10, pct: 90 });
    await poll();
    expect(s.state().leadCtx).toBe(90);
    // 리드 프로그램 종료 → 칩. 누른 시점의 칸은 셸, 리드 Claude 프로세스 없음
    raw.leadExited = true;
    raw.panes = new Map([['%3', { paneId: '%3', windowId: '@0', width: 80, height: 24, dead: false, windowPanes: 1, command: 'pwsh' }]]);
    raw.cmd = async () => ({ ok: true, lines: ['pwsh'] });
    raw.leadClaudeAlive = async () => false;
    raw.runCommands = async () => true;
    expect(await s.restartLead(false, null)).toBe(true);
    expect(raw.leadSessionId).toBe(SID); // 새 대화 ID는 아직 모른다
    expect(s.state().leadCtx).toBeNull();
    await poll(); // 같은 파일을 다시 읽어도 옛 기록
    expect(s.state().leadCtx).toBeNull();
    // 다시 시작 뒤 쓴 기록(at이 다시 시작 시각 이상)은 보인다
    writeFileSync(file, JSON.stringify({ v: 1, at: raw.ctxMinAt as number, sid: SID, pct: 5 }));
    await poll();
    expect(s.state().leadCtx).toBe(5);
  });

  it('로그인 탭은 기록이 있어도 숨김', async () => {
    const { s, poll, put } = make({ purpose: 'login' });
    put({});
    await poll();
    expect(s.state().leadCtx).toBeNull();
  });

  it('기록 뒤 파일이 없어지면(ENOENT) 비운다', async () => {
    const { s, file, states, poll, put } = make();
    put({});
    await poll();
    rmSync(file);
    await poll();
    expect(s.state().leadCtx).toBeNull();
    expect(states.map((x) => x.leadCtx)).toEqual([42, null]);
    expect(logs.filter((l) => l.includes('lead context'))).toEqual([]); // 없음은 오류가 아니다
  });

  it('ENOENT 밖의 읽기 오류는 지난 값을 지키고, 오류 코드마다 경고 한 줄(경로 없음)', async () => {
    const { s, file, poll, put, dataDir } = make();
    put({});
    await poll();
    rmSync(file);
    mkdirSync(file); // 읽기가 EISDIR로 실패하는 자리
    await poll();
    await poll();
    expect(s.state().leadCtx).toBe(42);
    const warns = logs.filter((l) => l.includes('lead context read failed'));
    expect(warns).toEqual([`[${s.session}] lead context read failed: EISDIR`]);
    expect(warns.join('')).not.toContain(dataDir);
    rmSync(file, { recursive: true });
    put({ pct: 7 }); // 읽기가 회복되면 새 값, 같은 오류가 다시 나면 다시 한 줄
    await poll();
    expect(s.state().leadCtx).toBe(7);
    rmSync(file);
    mkdirSync(file);
    await poll();
    expect(logs.filter((l) => l.includes('lead context read failed'))).toHaveLength(2);
  });

  it('읽기는 한 번에 하나(느린 디스크에서 회차가 쌓이지 않음), 동기 파일 호출 없음', async () => {
    const { s, poll, put } = make();
    put({});
    let release!: () => void;
    gate.hold = new Promise<void>((r) => { release = r; });
    gate.countSync = true;
    const first = poll();
    await poll(); // 진행 중이면 바로 끝난다
    await poll();
    expect(gate.reads).toBe(1);
    release();
    await first;
    expect(gate.syncCalls).toBe(0);
    expect(s.state().leadCtx).toBe(42);
    gate.hold = null;
    await poll(); // 끝난 뒤에는 다시 읽는다
    expect(gate.reads).toBe(2);
  });

  it('분리·종료 중이면 읽지 않고, 읽는 사이 분리되면 상태를 내지 않는다', async () => {
    const a = make();
    a.put({});
    a.raw.closing = true;
    await a.poll();
    expect(gate.reads).toBe(0);
    const b = make();
    b.put({});
    let release!: () => void;
    gate.hold = new Promise<void>((r) => { release = r; });
    const p = b.poll();
    b.raw.closing = true;
    release();
    await p;
    expect(b.states).toEqual([]);
  });
});

describe('리드 컨텍스트 읽기: 상태 내기·오류·읽지 않는 탭(fix round 1)', () => {
  it('m3/m5: 화면 글자(정수)가 바뀔 때만 상태를 낸다(소수만 바뀌면 내지 않음)', async () => {
    const { states, poll, put } = make();
    put({ pct: 41.6 });
    await poll();
    put({ pct: 41.8 });
    await poll();
    put({ pct: 42.4 });
    await poll();
    expect(states.map((x) => x.leadCtx)).toEqual([41.6]);
    put({ pct: 42.6 });
    await poll();
    expect(states.map((x) => x.leadCtx)).toEqual([41.6, 42.6]);
  });

  it('m3: 읽는 사이 리드 ID가 바뀌어도(같은 pct) 마지막으로 낸 값과 비교해 새 값을 낸다', async () => {
    const { s, raw, states, poll, put } = make();
    put({ sid: SID2, pct: 42 });
    let release!: () => void;
    gate.hold = new Promise<void>((r) => { release = r; });
    const p = poll();
    raw.leadSessionId = SID2; // pollTeam이 상태를 내기 전에 읽기가 끝나는 경우
    release();
    await p;
    expect(s.state().leadCtx).toBe(42);
    expect(states.map((x) => x.leadCtx)).toEqual([42]);
  });

  it('m3: 다른 경로로 이미 낸 값과 같으면 다시 내지 않는다', async () => {
    const { s, raw, states, poll, put } = make();
    put({});
    raw.ctxRec = { v: 1, at: 1, sid: SID, pct: 42 };
    (raw.emitState as () => void).call(s); // 예: 리드 ID 변경으로 낸 상태
    await poll();
    expect(states.map((x) => x.leadCtx)).toEqual([42]);
  });

  it('m1/m2: 상태 계산·상태 내기가 던져도 pollCtx는 거부하지 않고 경고 한 줄, 다음 회차는 다시 읽는다', async () => {
    const { s, raw, poll, put } = make();
    put({});
    raw.emitState = () => { throw new Error('listener failed'); };
    await expect(poll()).resolves.toBeUndefined();
    expect(logs).toContain(`[${s.session}] lead context: Error: listener failed`);
    raw.state = () => { throw new Error('state failed'); };
    await expect(poll()).resolves.toBeUndefined();
    expect(logs).toContain(`[${s.session}] lead context: Error: state failed`);
    expect(raw.ctxPolling).toBe(false);
    await poll();
    expect(gate.reads).toBe(3);
  });

  it('m4: ctx 파일을 쓸 리드가 없으면(로그인 탭, ctx 인자 없이 만든 새 탭) 읽지 않는다', async () => {
    const login = make({ purpose: 'login' });
    login.put({});
    await login.poll();
    const plain = make();
    plain.raw.ctxWritable = false; // statusLine 없이 만든 새 탭의 시작 값
    plain.put({});
    await plain.poll();
    expect(gate.reads).toBe(0);
    // 이 탭이 ctx 인자를 넣어 리드를 실행하면(launch·restart 모두 writeLeadSettings) 읽는다
    (plain.raw.leadLine as (r: string | null, sl: string | null) => string).call(plain.s, null, '"node" "statusLine.js" "u.json"');
    await plain.poll();
    expect(gate.reads).toBe(1);
    expect(plain.s.state().leadCtx).toBe(42);
  });

  it('m4: 새 탭은 ctx 인자를 넣기 전에는 읽지 않고, 기존 세션에 붙은 탭은 처음부터 읽는다(앱 재시작·분리 뒤 1.1.9 리드)', async () => {
    const dataDir = join(tmp, `d${n++}`);
    const fresh = new TabSession({ psmux: 'psmux', folder: 'D:\\w', leadCommand: 'claude --agent ceo', dataDir, hookCommand: null, statusLineCommand: '"node" "s.js" "u.json"' });
    const attached = new TabSession({ psmux: 'psmux', folder: 'D:\\w', leadCommand: 'claude --agent ceo', dataDir, hookCommand: null, attachName: 'ctd-w-000001' });
    await ((fresh as unknown as Record<string, unknown>).pollCtx as () => Promise<void>).call(fresh);
    expect(gate.reads).toBe(0);
    await ((attached as unknown as Record<string, unknown>).pollCtx as () => Promise<void>).call(attached);
    expect(gate.reads).toBe(1);
  });

  it('m6: 기존 POLL_MS 회차가 칸 목록 맞추기와 pollCtx를 같이 부르고, pollCtx는 타이머를 만들지 않는다', async () => {
    const { s, raw, poll, put } = make();
    put({});
    const calls: string[] = [];
    const realPoll = raw.pollCtx;
    raw.scheduleRefresh = (ms: number) => { calls.push(`refresh ${ms}`); };
    raw.pollCtx = async () => { calls.push('ctx'); };
    (raw.pollTick as () => void).call(s);
    expect(calls).toEqual(['refresh 0', 'ctx']);
    raw.pollCtx = realPoll;
    const si = vi.spyOn(globalThis, 'setInterval');
    const st = vi.spyOn(globalThis, 'setTimeout');
    try {
      await poll();
      expect(si).not.toHaveBeenCalled();
      expect(st).not.toHaveBeenCalled();
    } finally {
      si.mockRestore();
      st.mockRestore();
    }
    // POLL_MS 타이머는 하나뿐이고 그 회차가 pollTick이다(source pin: start()는 연결 없이 부를 수 없음)
    const src = readFileSync(join(__dirname, '../../src/main/psmux/sessionManager.ts'), 'utf8');
    expect(src.match(/\bPOLL_MS\)\);/g)).toHaveLength(1);
    expect(src).toMatch(/this\.timers\.push\(setInterval\(\(\) => this\.pollTick\(\), POLL_MS\)\);/);
  });
});

describe('리드 컨텍스트: 건너뛴 다시 시작·손으로 다시 실행(fix round 1 m8, qa M1)', () => {
  /** 리드 칸 하나를 흉내 낸다(command: 폴링이 본 칸의 프로그램). */
  const paneWith = (raw: Record<string, unknown>, command: string): void => {
    raw.panes = new Map([['%3', { paneId: '%3', windowId: '@0', width: 80, height: 24, dead: false, windowPanes: 1, command }]]);
  };

  it('m8: 누른 시점에 칸에서 프로그램이 돌거나 Claude가 살아 있어 다시 시작을 건너뛰면, 살아 있는 리드의 값을 계속 보인다', async () => {
    for (const [now, alive] of [['claude', false], ['pwsh', true]] as const) {
      const { s, raw, states, poll, put } = make();
      put({ at: 10, pct: 42 });
      await poll();
      raw.leadExited = true;
      paneWith(raw, 'pwsh');
      raw.cmd = async () => ({ ok: true, lines: [now] });
      raw.leadClaudeAlive = async () => alive;
      raw.runCommands = async () => true;
      expect(await s.restartLead(false, null)).toBe(false);
      expect(s.state().leadCtx).toBe(42);
      expect(states.at(-1)?.leadCtx).toBe(42); // 렌더러도 마지막으로 받은 상태에서 값을 본다
      await poll();
      expect(s.state().leadCtx).toBe(42);
    }
  });

  it('qa M1: 손으로 다시 실행해 리드가 다시 돌면 리드 대화 ID를 바로 다시 확인한다(새 대화면 옛 기록 숨김, 같은 대화면 그대로)', async () => {
    for (const [nextSid, shown] of [[SID2, null], [SID, 42]] as const) {
      const { s, raw, poll, put } = make();
      put({ pct: 42 });
      await poll();
      raw.leadExited = true;
      raw.lastTeamPoll = 12345;
      // pollTeam이 sessions/<pid>.json에서 찾은 리드 대화 ID(기존 경로 그대로, 여기서는 결과만 흉내)
      let teamPolls = 0;
      raw.pollTeam = async () => {
        teamPolls++;
        expect(raw.lastTeamPoll).toBe(0); // 확정 뒤 10초 간격을 건너뛰고 바로 확인
        raw.leadSessionId = nextSid;
      };
      raw.leadClaudeAlive = async () => false;
      paneWith(raw, 'claude'); // 칸에서 사용자가 claude를 직접 실행
      await (raw.trackLeadExit as () => Promise<void>).call(s);
      expect(raw.leadExited).toBe(false);
      expect(teamPolls).toBe(1);
      expect(s.state().leadCtx).toBe(shown);
    }
  });
});

describe('--settings statusLine 명령의 ctx 인자', () => {
  const SL = '"node" "statusLine.js" "C:/data/usage.json"';
  const settings = (raw: Record<string, unknown>): Record<string, unknown> => JSON.parse(readFileSync(raw.hookSettingsFile as string, 'utf8')) as Record<string, unknown>;

  it('리드 칸 번호(숫자만)와 / 구분자 ctx 파일 경로를 붙인다', () => {
    const { s, raw } = make({ statusLineCommand: SL });
    (raw.leadLine as (r: string | null, sl: string | null) => string).call(s, null, SL);
    const ctx = (raw.ctxFile as string).replace(/\\/g, '/');
    expect(ctx.endsWith(`/hooks/${s.session}.ctx.json`)).toBe(true);
    expect(settings(raw).statusLine).toEqual({ type: 'command', command: `${SL} "${ctx}" 3` });
  });

  it('statusLine이 없으면 statusLine 항목도 인자도 없고, 리드 칸을 모르면 인자 없이 옛 명령', () => {
    const a = make({ hookCommand: '"node" "hook.js"' });
    (a.raw.leadLine as (r: string | null, sl: string | null) => string).call(a.s, null, null);
    expect(settings(a.raw).statusLine).toBeUndefined();
    const b = make();
    b.raw.leadPaneId = null;
    (b.raw.leadLine as (r: string | null, sl: string | null) => string).call(b.s, null, SL);
    expect(settings(b.raw).statusLine).toEqual({ type: 'command', command: SL });
  });
});
