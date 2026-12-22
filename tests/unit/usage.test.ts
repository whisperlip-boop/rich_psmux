import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { build } from 'esbuild';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { accountSwitched, autoRefreshUsage, fetchOauthUsage, UsageTracker, type FetchUsageResult } from '../../src/main/usage';
import { readUsageForMerge, writeTextAtomicSync, writeUsageAtomic, writeUsageAtomicSync } from '../../src/main/usageFile';
import { formatAgo, pctText, shownCtx, usageLevel, usageTitle, usageView, usageWarn } from '../../src/renderer/components/UsageArea';
import { formatPercent, getLang, setLang } from '../../src/shared/i18n';
import { ctxTarget, leadCtxOf, liveWindow, mergeRecord, mergeWindow, parseContextInput, parseCtxRecord, parseOauthUsage, parseStatusLineInput, parseUsageRecord, usageEmpty, type CtxRecord, type UsageRecord } from '../../src/shared/usage';

const logs = vi.hoisted(() => [] as string[]);
vi.mock('../../src/main/logger', () => ({ log: (_l: string, m: string) => { logs.push(m); }, errMsg: (e: unknown) => String(e) }));

const TOKEN = 'sk-ant-oat01-FAKE-TOKEN-DO-NOT-LEAK-1234567890';
const tmp = mkdtempSync(join(tmpdir(), 'ctd-usage-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
beforeEach(() => { logs.length = 0; });

let n = 0;
const dir = (): string => {
  const d = join(tmp, `d${n++}`);
  mkdirSync(d, { recursive: true });
  return d;
};

/** Claude Code 2.1.310 statusline 입력 모양(rate_limits 외 필드 포함). */
function statusInput(rl?: unknown): string {
  return JSON.stringify({
    session_id: '11111111-2222-3333-4444-555555555555', cwd: 'C:\\secret\\proj', transcript_path: 'C:\\t.jsonl',
    model: { id: 'claude-x', display_name: 'X' }, cost: { total_cost_usd: 1.23 }, workspace: { current_dir: 'C:\\secret\\proj' },
    ...(rl === undefined ? {} : { rate_limits: rl }),
  });
}

/** 2026-10-26 실제 /api/oauth/usage 응답과 같은 구조(값은 가짜). */
function oauthBody(): Record<string, unknown> {
  return {
    five_hour: { utilization: 8, resets_at: '2026-10-26T10:00:00.000000+00:00', limit_dollars: null, used_dollars: null, remaining_dollars: null, locked_reason: null },
    seven_day: { utilization: 2, resets_at: '2026-10-30T00:00:00+00:00', limit_dollars: null, used_dollars: null, remaining_dollars: null, locked_reason: null },
    seven_day_oauth_apps: null, seven_day_opus: null, seven_day_sonnet: null, seven_day_cowork: null,
    extra_usage: { is_enabled: false, utilization: null, currency: 'USD' },
    limits: [
      { kind: 'session', group: 'session', scope: null, severity: 'normal', percent: 8, resets_at: '2026-10-26T10:00:00Z', is_active: true },
      { kind: 'weekly_all', group: 'weekly', scope: null, severity: 'normal', percent: 2, resets_at: '2026-10-30T00:00:00Z', is_active: false },
      { kind: 'weekly_scoped', group: 'weekly', scope: { model: { id: null, display_name: 'Fable' }, surface: null }, severity: 'normal', percent: 1, resets_at: '2026-10-30T00:00:00Z', is_active: false },
    ],
    spend: { used: { amount_minor: 0, currency: 'USD', exponent: 2 }, percent: 0 },
  };
}

describe('statusline 입력 파싱', () => {
  it('rate_limits의 사용률·재설정 시각(epoch 초 → ms)과 받은 시각만 남긴다', () => {
    const rec = parseStatusLineInput(statusInput({ five_hour: { used_percentage: 3.4, resets_at: 1793000000 }, seven_day: { used_percentage: 0, resets_at: 1793500000 } }), 1700);
    expect(rec).toEqual({ v: 1, at: 1700, fiveHour: { pct: 3.4, resetsAt: 1793000000000 }, sevenDay: { pct: 0, resetsAt: 1793500000000 } });
    const s = JSON.stringify(rec);
    for (const leak of ['session_id', '1111', 'secret', 'cost', 'transcript', 'claude-x']) expect(s).not.toContain(leak);
  });

  it('rate_limits가 없거나(API 키 계정·첫 응답 전) 형식이 다르면 null', () => {
    expect(parseStatusLineInput(statusInput(), 1)).toBeNull();
    expect(parseStatusLineInput(statusInput(null), 1)).toBeNull();
    expect(parseStatusLineInput(statusInput({ five_hour: { used_percentage: 'x' } }), 1)).toBeNull();
    expect(parseStatusLineInput('{not json', 1)).toBeNull();
    expect(parseStatusLineInput('', 1)).toBeNull();
  });

  it('한쪽만 있어도 기록하고, 범위 밖 값은 0~100으로 자르고, 재설정 시각이 없으면 null', () => {
    expect(parseStatusLineInput(statusInput({ seven_day: { used_percentage: 140 } }), 5)).toEqual({ v: 1, at: 5, fiveHour: null, sevenDay: { pct: 100, resetsAt: null } });
    expect(parseStatusLineInput(statusInput({ five_hour: { used_percentage: -3, resets_at: 'bad' } }), 5)?.fiveHour).toEqual({ pct: 0, resetsAt: null });
  });

  it('usage.json 다시 읽기: 형식이 맞는 값만', () => {
    const rec: UsageRecord = { v: 1, at: 10, fiveHour: { pct: 5, resetsAt: 20 }, sevenDay: null };
    expect(parseUsageRecord(JSON.stringify(rec))).toEqual(rec);
    expect(parseUsageRecord(JSON.stringify({ ...rec, v: 2 }))).toBeNull();
    expect(parseUsageRecord(JSON.stringify({ ...rec, fiveHour: null }))).toBeNull();
    expect(parseUsageRecord('{')).toBeNull();
  });
});

describe('usage.json 원자적 기록', () => {
  it('임시 파일 없이 교체되고, 레코드 외 필드는 쓰지 않는다', () => {
    const d = dir();
    const f = join(d, 'usage.json');
    writeUsageAtomicSync(f, { v: 1, at: 1, fiveHour: { pct: 1, resetsAt: null }, sevenDay: null });
    const extra = { v: 1, at: 2, fiveHour: { pct: 2, resetsAt: null }, sevenDay: null, token: TOKEN } as UsageRecord;
    writeUsageAtomicSync(f, extra);
    expect(readdirSync(d)).toEqual(['usage.json']);
    const raw = readFileSync(f, 'utf8');
    expect(raw).not.toContain(TOKEN);
    expect(parseUsageRecord(raw)?.at).toBe(2);
  });

  it('폴더가 없으면 만든다', () => {
    const f = join(dir(), 'a', 'b', 'usage.json');
    writeUsageAtomicSync(f, { v: 1, at: 3, fiveHour: null, sevenDay: { pct: 9, resetsAt: 1 } });
    expect(existsSync(f)).toBe(true);
  });

  it('main용 비동기 기록: 교체·허용 필드만, 실패하면 예외 + 임시 파일 삭제(재시도 없음)', async () => {
    const d = dir();
    const f = join(d, 'usage.json');
    await writeUsageAtomic(f, { v: 1, at: 7, fiveHour: { pct: 7, resetsAt: null }, sevenDay: null, token: TOKEN } as UsageRecord);
    expect(readdirSync(d)).toEqual(['usage.json']);
    expect(readFileSync(f, 'utf8')).not.toContain(TOKEN);
    expect(parseUsageRecord(readFileSync(f, 'utf8'))?.at).toBe(7);
    // 대상 이름이 폴더면 rename 실패
    const bad = join(d, 'isdir');
    mkdirSync(bad);
    await expect(writeUsageAtomic(bad, { v: 1, at: 8, fiveHour: { pct: 1, resetsAt: null }, sevenDay: null })).rejects.toThrow();
    expect(readdirSync(d).filter((x) => x.endsWith('.tmp'))).toEqual([]);
  });
});

describe('statusline 스크립트(번들 실행, 가짜 stdin)', () => {
  let script = '';
  beforeAll(async () => {
    script = join(tmp, 'statusLine.js');
    await build({ entryPoints: [join(process.cwd(), 'src', 'hook', 'statusLine.ts')], outfile: script, bundle: true, platform: 'node', format: 'cjs', target: 'node22', logLevel: 'silent' });
  });
  const run = (out: string, input: string) => spawnSync(process.execPath, [script, out], { input, encoding: 'utf8', timeout: 15000 });

  it('rate_limits만 기록하고 stdout은 비운다', () => {
    const d = dir();
    const f = join(d, 'usage.json');
    const before = Date.now();
    const r = run(f, statusInput({ five_hour: { used_percentage: 12, resets_at: 4102444800 }, seven_day: { used_percentage: 34, resets_at: 4102531200 } }));
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(readdirSync(d)).toEqual(['usage.json']);
    const raw = readFileSync(f, 'utf8');
    const j = JSON.parse(raw) as Record<string, unknown>;
    expect(Object.keys(j).sort()).toEqual(['at', 'fiveHour', 'sevenDay', 'v']);
    expect(j.fiveHour).toEqual({ pct: 12, resetsAt: 4102444800000 });
    expect(j.at as number).toBeGreaterThanOrEqual(before);
    for (const leak of ['1111', 'secret', 'cost', 'claude-x']) expect(JSON.stringify({ ...j, at: 0 })).not.toContain(leak); // every field but the clock value `at` (a number, checked above)
  });

  it('rate_limits가 없거나 깨진 입력이면 파일을 만들지 않고 0으로 끝난다(기존 값 유지)', () => {
    const d = dir();
    const f = join(d, 'usage.json');
    for (const input of [statusInput(), '{broken', '']) {
      const r = run(f, input);
      expect(r.status).toBe(0);
      expect(r.stdout).toBe('');
    }
    expect(existsSync(f)).toBe(false);
    writeFileSync(f, JSON.stringify({ v: 1, at: 1, fiveHour: { pct: 50, resetsAt: null }, sevenDay: null }));
    run(f, statusInput());
    expect(parseUsageRecord(readFileSync(f, 'utf8'))?.fiveHour?.pct).toBe(50);
  });

  it('입력이 1MB를 넘으면 기록하지 않고 바로 0으로 끝난다', () => {
    const d = dir();
    const f = join(d, 'usage.json');
    const big = statusInput({ five_hour: { used_percentage: 5 } }).replace('"cwd"', `"pad":"${'x'.repeat(1_100_000)}","cwd"`);
    const t0 = Date.now();
    const r = run(f, big);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(Date.now() - t0).toBeLessThan(10000);
    expect(existsSync(f)).toBe(false);
  });

  it('R6a: 같은 창의 더 낮은 캐시 값은 파일의 ↻ 값을 덮지 않고 at도 올리지 않는다(재시작 뒤에도 ↻ 값)', async () => {
    const d = dir();
    const f = join(d, 'usage.json');
    const R = Math.floor((Date.now() + 3600_000) / 1000); // statusline은 epoch 초
    const saved: UsageRecord = { v: 1, at: Date.now() - 60_000, fiveHour: { pct: 42, resetsAt: R * 1000 }, sevenDay: { pct: 20, resetsAt: R * 1000 + 86400_000 } };
    writeUsageAtomicSync(f, saved);
    const r = run(f, statusInput({ five_hour: { used_percentage: 40, resets_at: R }, seven_day: { used_percentage: 19, resets_at: R + 86400 } }));
    expect(r.status).toBe(0);
    expect(parseUsageRecord(readFileSync(f, 'utf8'))).toEqual(saved);
    // 재시작: 메모리 값 없이 파일만 읽어도 ↻ 값
    const t = new UsageTracker(f, async () => ({ ok: false, error: 'x', reason: 'x' }));
    await t.start();
    expect(t.get()).toMatchObject({ fiveHour: { pct: 42 }, sevenDay: { pct: 20 }, updatedAt: saved.at });
    t.stop();
  });

  it('R6a: 새 창이나 더 높은 값은 받아 기록한다', () => {
    const d = dir();
    const f = join(d, 'usage.json');
    const R = Math.floor((Date.now() + 3600_000) / 1000);
    writeUsageAtomicSync(f, { v: 1, at: 1, fiveHour: { pct: 42, resetsAt: R * 1000 }, sevenDay: { pct: 20, resetsAt: (R + 86400) * 1000 } });
    run(f, statusInput({ five_hour: { used_percentage: 3, resets_at: R + 5 * 3600 }, seven_day: { used_percentage: 21, resets_at: R + 86400 } }));
    const j = parseUsageRecord(readFileSync(f, 'utf8'))!;
    expect(j.fiveHour).toEqual({ pct: 3, resetsAt: (R + 5 * 3600) * 1000 });
    expect(j.sevenDay).toEqual({ pct: 21, resetsAt: (R + 86400) * 1000 });
    expect(j.at).toBeGreaterThan(1);
  });

  it('R6b: 한 창만 든 입력은 그 창만 바꾸고 다른 창의 파일 값은 지킨다', () => {
    const d = dir();
    const f = join(d, 'usage.json');
    const R = Math.floor((Date.now() + 3600_000) / 1000);
    writeUsageAtomicSync(f, { v: 1, at: 1, fiveHour: { pct: 10, resetsAt: R * 1000 }, sevenDay: { pct: 30, resetsAt: (R + 86400) * 1000 } });
    run(f, statusInput({ five_hour: { used_percentage: 12, resets_at: R } }));
    const j = parseUsageRecord(readFileSync(f, 'utf8'))!;
    expect(j.fiveHour).toEqual({ pct: 12, resetsAt: R * 1000 });
    expect(j.sevenDay).toEqual({ pct: 30, resetsAt: (R + 86400) * 1000 });
  });

  it('F1: 한 창은 같은 값, 다른 창은 더 낮은 캐시 값이면 쓰지 않는다(at을 올리지 않음)', () => {
    const d = dir();
    const f = join(d, 'usage.json');
    const R = Math.floor((Date.now() + 3600_000) / 1000);
    // 7d는 ↻ 값(ms, ISO에서 온 소수 초)과 statusline(초)의 재설정 시각이 1초 안에서 다르다
    const saved: UsageRecord = { v: 1, at: Date.now() - 60_000, fiveHour: { pct: 80, resetsAt: R * 1000 }, sevenDay: { pct: 50, resetsAt: (R + 86400) * 1000 + 500 } };
    writeUsageAtomicSync(f, saved);
    run(f, statusInput({ five_hour: { used_percentage: 40, resets_at: R }, seven_day: { used_percentage: 50, resets_at: R + 86400 } }));
    expect(parseUsageRecord(readFileSync(f, 'utf8'))).toEqual(saved);
    // 같은 값만 든 기록도 새 값이 아니다
    run(f, statusInput({ five_hour: { used_percentage: 80, resets_at: R }, seven_day: { used_percentage: 50, resets_at: R + 86400 } }));
    expect(parseUsageRecord(readFileSync(f, 'utf8'))).toEqual(saved);
  });

  it('m3: 이미 지난 창의 값만 든 입력은 쓰지 않는다(파일이 없어도, at도 올리지 않음)', () => {
    const d = dir();
    const f = join(d, 'usage.json');
    const past = Math.floor((Date.now() - 3600_000) / 1000);
    run(f, statusInput({ five_hour: { used_percentage: 87, resets_at: past } }));
    expect(existsSync(f)).toBe(false);
    const saved: UsageRecord = { v: 1, at: 5, fiveHour: { pct: 10, resetsAt: (past + 7200) * 1000 }, sevenDay: null };
    writeUsageAtomicSync(f, saved);
    run(f, statusInput({ five_hour: { used_percentage: 87, resets_at: past }, seven_day: { used_percentage: 50, resets_at: past } }));
    expect(parseUsageRecord(readFileSync(f, 'utf8'))).toEqual(saved);
  });

  it('계정 바뀜: reset 뒤 새 계정의 한 창 기록은 다른 창을 이전 계정 값이 아니라 빈 값으로 둔다(파일·표시)', async () => {
    const d = dir();
    const f = join(d, 'usage.json');
    const R = Math.floor((Date.now() + 3600_000) / 1000);
    writeUsageAtomicSync(f, { v: 1, at: Date.now() - 60_000, fiveHour: { pct: 80, resetsAt: R * 1000 }, sevenDay: { pct: 55, resetsAt: (R + 86400) * 1000 } }); // 계정 A
    const t = new UsageTracker(f, async () => ({ ok: false, error: 'x', reason: 'x' }));
    await t.start();
    expect(t.get()).toMatchObject({ fiveHour: { pct: 80 }, sevenDay: { pct: 55 } });
    await t.reset('logout');
    expect(existsSync(f)).toBe(false);
    expect(t.get()).toMatchObject({ fiveHour: null, sevenDay: null, updatedAt: null });
    expect(logs).toContain('usage reset (logout): display cleared, usage file removed');
    // 계정 B의 첫 statusline: 5h만, A와 같은 재설정 시각의 더 낮은 값
    run(f, statusInput({ five_hour: { used_percentage: 10, resets_at: R } }));
    const j = parseUsageRecord(readFileSync(f, 'utf8'))!;
    expect(j).toMatchObject({ fiveHour: { pct: 10 }, sevenDay: null });
    await t.reload();
    expect(t.get()).toMatchObject({ fiveHour: { pct: 10 }, sevenDay: null });
    // 파일이 이미 없어도 reset은 실패하지 않는다
    rmSync(f, { force: true });
    await t.reset('login');
    expect(logs.filter((l) => l.includes('usage file remove failed'))).toEqual([]);
    t.stop();
  });

  it('m4: 지금 파일을 읽지 못하면(잠김·권한 등, 없음·깨짐 제외) 이번 기록은 건너뛴다', () => {
    const d = dir();
    const f = join(d, 'usage.json');
    expect(readUsageForMerge(f)).toBeNull(); // 없음 → 새로 씀
    writeFileSync(f, '{broken');
    expect(readUsageForMerge(f)).toBeNull(); // 깨짐 → 덮어씀
    const rec: UsageRecord = { v: 1, at: 7, fiveHour: { pct: 1, resetsAt: null }, sevenDay: null };
    writeUsageAtomicSync(f, rec);
    expect(readUsageForMerge(f)).toEqual(rec);
    const asDir = join(d, 'locked');
    mkdirSync(asDir); // 읽기가 ENOENT 아닌 오류(EISDIR)로 실패하는 자리
    expect(readUsageForMerge(asDir)).toBeUndefined();
  });

  it('출력 경로 인자가 없어도 실패하지 않는다', () => {
    const r = spawnSync(process.execPath, [script], { input: statusInput({ five_hour: { used_percentage: 1 } }), encoding: 'utf8', timeout: 15000 });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
  });
});

const SID = '11111111-2222-3333-4444-555555555555';
const SID2 = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

/** statusline 입력에 context_window를 붙인다(cw가 undefined면 필드 없음). */
function ctxInput(cw?: unknown, extra: Record<string, unknown> = {}): string {
  const j = JSON.parse(statusInput()) as Record<string, unknown>;
  return JSON.stringify({ ...j, ...(cw === undefined ? {} : { context_window: cw }), ...extra });
}

describe('리드 컨텍스트 입력·기록 파싱', () => {
  it('context_window.used_percentage와 session_id만 꺼낸다', () => {
    expect(parseContextInput(ctxInput({ used_percentage: 41.6, context_window_size: 200000 }))).toEqual({ sid: SID, pct: 41.6 });
  });

  it('context_window가 없거나 객체가 아니거나 입력이 깨지면 null(기록하지 않음)', () => {
    expect(parseContextInput(ctxInput())).toBeNull();
    for (const cw of [null, 42, 'x', [1]]) expect(parseContextInput(ctxInput(cw))).toBeNull();
    expect(parseContextInput('{broken')).toBeNull();
    expect(parseContextInput('')).toBeNull();
    expect(parseContextInput('[]')).toBeNull();
  });

  it('사용률이 숫자가 아니면 pct null, 범위 밖은 0~100으로 자른다', () => {
    // JSON에는 NaN을 쓸 수 없어 문자열 'NaN'으로 대신한다
    for (const v of [null, '42', 'NaN', undefined, {}]) expect(parseContextInput(ctxInput({ used_percentage: v }))).toEqual({ sid: SID, pct: null });
    expect(parseContextInput(ctxInput({ used_percentage: 150 }))?.pct).toBe(100);
    expect(parseContextInput(ctxInput({ used_percentage: -3 }))?.pct).toBe(0);
  });

  it('session_id가 없거나 형식이 다르면 null', () => {
    expect(parseContextInput(ctxInput({ used_percentage: 5 }, { session_id: undefined }))).toBeNull();
    for (const sid of ['', 'abc', 42, null, `${SID}x`]) expect(parseContextInput(ctxInput({ used_percentage: 5 }, { session_id: sid }))).toBeNull();
  });

  it('ctx 기록 다시 읽기: 형식이 맞는 값만', () => {
    const rec: CtxRecord = { v: 1, at: 10, sid: SID, pct: 42 };
    expect(parseCtxRecord(JSON.stringify(rec))).toEqual(rec);
    expect(parseCtxRecord(JSON.stringify({ ...rec, pct: null }))).toEqual({ ...rec, pct: null });
    expect(parseCtxRecord(JSON.stringify({ ...rec, pct: 140 }))?.pct).toBe(100);
    expect(parseCtxRecord(JSON.stringify({ ...rec, v: 2 }))).toBeNull();
    expect(parseCtxRecord(JSON.stringify({ ...rec, sid: 'bad' }))).toBeNull();
    expect(parseCtxRecord(JSON.stringify({ ...rec, pct: '42' }))).toBeNull();
    expect(parseCtxRecord(JSON.stringify({ ...rec, pct: undefined }))).toBeNull();
    expect(parseCtxRecord(JSON.stringify({ ...rec, at: 'x' }))).toBeNull();
    expect(parseCtxRecord('{')).toBeNull();
  });

  it('leadCtxOf: 기록이 있고 값이 있고 같은 대화이고 리드가 돌 때만 값', () => {
    const rec: CtxRecord = { v: 1, at: 1, sid: SID, pct: 42 };
    expect(leadCtxOf(rec, SID, true)).toBe(42);
    expect(leadCtxOf({ ...rec, pct: 0 }, SID, true)).toBe(0);
    expect(leadCtxOf(null, SID, true)).toBeNull(); // 기록 없음
    expect(leadCtxOf(rec, SID2, true)).toBeNull(); // 다른 대화(팀원·이전 대화)
    expect(leadCtxOf(rec, null, true)).toBeNull(); // 리드 대화 모름
    expect(leadCtxOf(rec, SID, false)).toBeNull(); // 리드 종료·칸 없음·로그인 탭
    expect(leadCtxOf({ ...rec, pct: null }, SID, true)).toBeNull(); // 첫 응답 전
    expect(leadCtxOf({ ...rec, at: 9 }, SID, true, 10)).toBeNull(); // 다시 시작 칩 전에 쓴 기록(끝난 프로세스)
    expect(leadCtxOf({ ...rec, at: 10 }, SID, true, 10)).toBe(42); // 다시 시작 뒤 기록
  });

  it('ctxTarget: 리드 칸(TMUX_PANE == "%"+숫자)일 때만 ctx 파일', () => {
    const args = ['u.json', 'c.json', '3'];
    expect(ctxTarget(args, { TMUX_PANE: '%3' })).toBe('c.json');
    expect(ctxTarget(args, { TMUX_PANE: '%4' })).toBeNull(); // 팀원 칸
    expect(ctxTarget(args, { TMUX_PANE: '%33' })).toBeNull();
    expect(ctxTarget(args, {})).toBeNull(); // TMUX_PANE 없음
    expect(ctxTarget(['u.json', 'c.json', '%3'], { TMUX_PANE: '%3' })).toBeNull(); // % 붙은 인자는 받지 않음
    expect(ctxTarget(['u.json', 'c.json', '1234567'], { TMUX_PANE: '%1234567' })).toBeNull();
    expect(ctxTarget(['u.json', 'c.json'], { TMUX_PANE: '%3' })).toBeNull(); // 칸 번호 없음
    expect(ctxTarget(['u.json'], { TMUX_PANE: '%3' })).toBeNull(); // 옛 명령(인자 하나)
    expect(ctxTarget([], { TMUX_PANE: '%3' })).toBeNull();
    expect(ctxTarget(['u.json', '', '3'], { TMUX_PANE: '%3' })).toBeNull();
  });

  it('writeTextAtomicSync: 임시 파일 없이 내용 그대로 교체, usage.json 본문은 허용 필드만 같은 바이트', () => {
    const d = dir();
    const f = join(d, 'x.ctx.json');
    writeTextAtomicSync(f, 'a');
    writeTextAtomicSync(f, '{"v":1}');
    expect(readdirSync(d)).toEqual(['x.ctx.json']);
    expect(readFileSync(f, 'utf8')).toBe('{"v":1}');
    const u = join(d, 'usage.json');
    writeUsageAtomicSync(u, { v: 1, at: 5, fiveHour: { pct: 1, resetsAt: 2 }, sevenDay: null, token: TOKEN } as UsageRecord);
    expect(readFileSync(u, 'utf8')).toBe('{"v":1,"at":5,"fiveHour":{"pct":1,"resetsAt":2},"sevenDay":null}');
  });
});

describe('statusline 스크립트: 리드 컨텍스트 기록(번들 실행, 가짜 stdin·TMUX_PANE)', () => {
  let script = '';
  beforeAll(async () => {
    script = join(tmp, 'statusLine-ctx.js');
    await build({ entryPoints: [join(process.cwd(), 'src', 'hook', 'statusLine.ts')], outfile: script, bundle: true, platform: 'node', format: 'cjs', target: 'node22', logLevel: 'silent' });
  });
  /** 테스트 러너가 psmux 안에서 돌아도 TMUX_PANE을 물려받지 않게 지정한 값만 쓴다. */
  const run = (args: string[], input: string, pane?: string) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.TMUX_PANE;
    if (pane !== undefined) env.TMUX_PANE = pane;
    return spawnSync(process.execPath, [script, ...args], { input, encoding: 'utf8', timeout: 15000, env });
  };

  it('리드 칸이면 {v,at,sid,pct}만 기록하고 stdout은 비운다(rate_limits 없는 API 키 계정도)', () => {
    const d = dir();
    const c = join(d, 'hooks', 's1.ctx.json');
    const r = run([join(d, 'usage.json'), c, '3'], ctxInput({ used_percentage: 41.6 }), '%3');
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(readdirSync(join(d, 'hooks'))).toEqual(['s1.ctx.json']);
    const j = JSON.parse(readFileSync(c, 'utf8')) as Record<string, unknown>;
    expect(Object.keys(j)).toEqual(['v', 'at', 'sid', 'pct']);
    expect(j).toMatchObject({ v: 1, sid: SID, pct: 41.6 });
    expect(typeof j.at).toBe('number');
    for (const leak of ['secret', 'cost', 'claude-x', 'transcript']) expect(JSON.stringify(j)).not.toContain(leak);
    expect(existsSync(join(d, 'usage.json'))).toBe(false);
  });

  it('최신 기록이 이긴다(더 낮은 값·null도 덮어씀)', () => {
    const d = dir();
    const c = join(d, 's.ctx.json');
    const u = join(d, 'usage.json');
    run([u, c, '7'], ctxInput({ used_percentage: 80 }), '%7');
    run([u, c, '7'], ctxInput({ used_percentage: 12 }), '%7');
    expect(parseCtxRecord(readFileSync(c, 'utf8'))?.pct).toBe(12);
    run([u, c, '7'], ctxInput({ used_percentage: null }, { session_id: SID2 }), '%7');
    expect(parseCtxRecord(readFileSync(c, 'utf8'))).toMatchObject({ sid: SID2, pct: null });
  });

  it('팀원 칸·TMUX_PANE 없음·context_window 없음·% 붙은 인자·옛 명령(인자 하나)이면 ctx 파일을 만들지 않는다', () => {
    const d = dir();
    const c = join(d, 's.ctx.json');
    const u = join(d, 'usage.json');
    const cases: [string[], string, string | undefined][] = [
      [[u, c, '3'], ctxInput({ used_percentage: 5 }), '%4'],
      [[u, c, '3'], ctxInput({ used_percentage: 5 }), undefined],
      [[u, c, '3'], ctxInput(), '%3'],
      [[u, c, '%3'], ctxInput({ used_percentage: 5 }), '%3'],
      [[u], ctxInput({ used_percentage: 5 }), '%3'],
    ];
    for (const [args, input, pane] of cases) {
      const r = run(args, input, pane);
      expect(r.status).toBe(0);
      expect(r.stdout).toBe('');
    }
    expect(readdirSync(d)).toEqual([]);
  });

  it('ctx 인자가 붙어도 usage.json 기록은 인자 하나일 때와 같은 바이트(at 제외)', () => {
    const R = 4102444800;
    const input = ctxInput({ used_percentage: 30 }, { rate_limits: { five_hour: { used_percentage: 12, resets_at: R }, seven_day: { used_percentage: 34, resets_at: R + 86400 } } });
    const d1 = dir();
    const d2 = dir();
    run([join(d1, 'usage.json')], input, '%3');
    run([join(d2, 'usage.json'), join(d2, 's.ctx.json'), '3'], input, '%3');
    const norm = (f: string): string => readFileSync(f, 'utf8').replace(/"at":\d+/, '"at":0');
    expect(norm(join(d2, 'usage.json'))).toBe(norm(join(d1, 'usage.json')));
    expect(norm(join(d1, 'usage.json'))).toBe('{"v":1,"at":0,"fiveHour":{"pct":12,"resetsAt":4102444800000},"sevenDay":{"pct":34,"resetsAt":4102531200000}}');
    expect(parseCtxRecord(readFileSync(join(d2, 's.ctx.json'), 'utf8'))?.pct).toBe(30);
  });
});

describe('/api/oauth/usage 응답 파싱', () => {
  it('실제 응답 구조: five_hour·seven_day utilization, 모델별은 limits weekly_scoped의 display_name(Fable)', () => {
    const u = parseOauthUsage(oauthBody());
    expect(u?.fiveHour).toEqual({ pct: 8, resetsAt: Date.parse('2026-10-26T10:00:00Z') });
    expect(u?.sevenDay?.pct).toBe(2);
    expect(u?.model).toEqual({ label: 'Fable', pct: 1, resetsAt: Date.parse('2026-10-30T00:00:00Z') });
  });

  it('weekly_scoped가 여러 개면 사용률이 높은 것', () => {
    const b = oauthBody();
    (b.limits as unknown[]).push({ kind: 'weekly_scoped', scope: { model: { display_name: 'Opus' } }, percent: 40, resets_at: null });
    expect(parseOauthUsage(b)?.model).toEqual({ label: 'Opus', pct: 40, resetsAt: null });
  });

  it('구형 seven_day_opus·sonnet 대체, limits만 있는 응답 대체', () => {
    const b = oauthBody();
    delete b.limits;
    b.seven_day_sonnet = { utilization: 7, resets_at: null };
    expect(parseOauthUsage(b)?.model).toEqual({ label: 'Sonnet', pct: 7, resetsAt: null });
    const only = { limits: oauthBody().limits };
    const u = parseOauthUsage(only);
    expect(u?.fiveHour?.pct).toBe(8);
    expect(u?.sevenDay?.pct).toBe(2);
  });

  it('모델 이름이 이상하면 모델별 값 없음, 5시간·7일이 모두 없으면 형식 변경(null)', () => {
    const b = oauthBody();
    (b.limits as Record<string, unknown>[])[2].scope = { model: { display_name: 'x\u0007y' } };
    expect(parseOauthUsage(b)?.model).toBeNull();
    expect(parseOauthUsage({ something: 1 })).toBeNull();
    expect(parseOauthUsage(null)).toBeNull();
    expect(parseOauthUsage([])).toBeNull();
  });
});

describe('fetchOauthUsage(가짜 자격 증명·가짜 fetch)', () => {
  const creds = (o: unknown): string => {
    const f = join(dir(), '.credentials.json');
    writeFileSync(f, typeof o === 'string' ? o : JSON.stringify(o));
    return f;
  };
  const okFetch = (status = 200, body: unknown = oauthBody()) => vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
  const noLeak = (...vals: unknown[]): void => {
    for (const v of vals) expect(JSON.stringify(v) ?? '').not.toContain(TOKEN);
    expect(logs.join('\n')).not.toContain(TOKEN);
  };

  it('Bearer 토큰·beta 헤더로 1회 GET, 결과에는 사용률만', async () => {
    const f = okFetch();
    const r = await fetchOauthUsage({ credentialsFile: creds({ claudeAiOauth: { accessToken: TOKEN, expiresAt: Date.now() + 3600000, refreshToken: 'rt-SECRET' } }), fetchImpl: f as unknown as typeof fetch });
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.anthropic.com/api/oauth/usage');
    expect(init.method).toBe('GET');
    const h = init.headers as Record<string, string>;
    expect(h.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(h['anthropic-beta']).toBe('oauth-2025-04-20');
    expect(r.ok && r.data.model?.label).toBe('Fable');
    noLeak(r);
    expect(JSON.stringify(r)).not.toContain('rt-SECRET');
  });

  it('expiresAt이 지났으면 호출하지 않고 만료 안내(refresh 없음)', async () => {
    const f = okFetch();
    const r = await fetchOauthUsage({ credentialsFile: creds({ claudeAiOauth: { accessToken: TOKEN, expiresAt: 1000, refreshToken: 'rt' } }), fetchImpl: f as unknown as typeof fetch, now: 2000 });
    expect(f).not.toHaveBeenCalled();
    expect(r).toMatchObject({ ok: false });
    expect(!r.ok && r.error).toContain('토큰 만료');
    noLeak(r);
  });

  it('파일 없음·토큰 없음·깨진 JSON(토큰 포함) → 안내만, 원문·토큰 없음', async () => {
    const f = okFetch();
    const missing = await fetchOauthUsage({ credentialsFile: join(tmp, 'nope', '.credentials.json'), fetchImpl: f as unknown as typeof fetch });
    expect(!missing.ok && missing.error).toContain('파일이 없습니다');
    const noToken = await fetchOauthUsage({ credentialsFile: creds({ claudeAiOauth: {} }), fetchImpl: f as unknown as typeof fetch });
    expect(noToken.ok).toBe(false);
    // V8 JSON.parse 오류 메시지에는 입력 일부가 들어간다 → 그대로 쓰면 토큰이 샐 수 있음
    const broken = await fetchOauthUsage({ credentialsFile: creds(`{"claudeAiOauth":{"accessToken":"${TOKEN}" oops`), fetchImpl: f as unknown as typeof fetch });
    expect(broken.ok).toBe(false);
    expect(!broken.ok && broken.reason).toBe('credentials: unreadable (invalid json)');
    const header = await fetchOauthUsage({ credentialsFile: creds({ claudeAiOauth: { accessToken: `${TOKEN}\r\nX: y` } }), fetchImpl: f as unknown as typeof fetch });
    expect(header.ok).toBe(false);
    expect(f).not.toHaveBeenCalled();
    noLeak(missing, noToken, broken, header);
  });

  it('401·429·500·형식 변경·네트워크 오류·시간 초과 → 한국어 한 줄, 원인에는 상태 코드만', async () => {
    const file = creds({ claudeAiOauth: { accessToken: TOKEN, expiresAt: Date.now() + 3600000 } });
    const call = (fetchImpl: unknown, timeoutMs?: number) => fetchOauthUsage({ credentialsFile: file, fetchImpl: fetchImpl as typeof fetch, timeoutMs });
    const r401 = await call(okFetch(401, { error: { message: `bad token ${TOKEN}` } }));
    expect(r401).toMatchObject({ ok: false, reason: 'http 401' });
    expect(!r401.ok && r401.error).toContain('인증 실패(401)');
    expect(await call(okFetch(429, {}))).toMatchObject({ ok: false, reason: 'http 429' });
    expect(await call(okFetch(500, {}))).toMatchObject({ ok: false, reason: 'http 500' });
    const fmt = await call(okFetch(200, { totally: 'different' }));
    expect(fmt).toMatchObject({ ok: false, reason: 'unexpected response format' });
    const notJson = await call(vi.fn(async () => new Response('<html>', { status: 200 })));
    expect(notJson).toMatchObject({ ok: false, reason: 'unexpected response format' });
    const net = await call(vi.fn(async () => { throw Object.assign(new TypeError(`fetch failed ${TOKEN}`), { cause: { code: 'ENOTFOUND' } }); }));
    expect(net).toMatchObject({ ok: false, reason: 'network: ENOTFOUND' });
    const slow = vi.fn((_u: string, init: RequestInit) => new Promise<Response>((_res, rej) => {
      init.signal?.addEventListener('abort', () => rej(init.signal?.reason));
    }));
    const to = await call(slow, 50);
    expect(to).toMatchObject({ ok: false, reason: 'network: timeout' });
    noLeak(r401, fmt, notJson, net, to);
  });

  it('바깥 취소(로그아웃): 요청을 바로 끊고 시간 초과와 구분해 aborted로 실패', async () => {
    const file = creds({ claudeAiOauth: { accessToken: TOKEN, expiresAt: Date.now() + 3600000 } });
    // 실제 fetch처럼: 이미 꺼진 신호면 바로 거부, 아니면 abort 때 거부
    let started: () => void = () => undefined;
    const slow = vi.fn((_u: string, init: RequestInit) => new Promise<Response>((_res, rej) => {
      if (init.signal?.aborted) { rej(init.signal.reason); return; }
      init.signal?.addEventListener('abort', () => rej(init.signal?.reason));
      started();
    }));
    const ac = new AbortController();
    const begun = new Promise<void>((r) => { started = r; });
    const p = fetchOauthUsage({ credentialsFile: file, fetchImpl: slow as unknown as typeof fetch, timeoutMs: 10_000, signal: ac.signal });
    await begun; // 요청이 나간 뒤에 끊는다(시간 초과 10초 전에 끝나야 함)
    ac.abort();
    expect(await p).toMatchObject({ ok: false, reason: 'aborted' });
    // 이미 꺼진 신호면 fetch를 부르지 않고 끝난다
    const pre = new AbortController();
    pre.abort();
    const never = vi.fn(async () => new Response('{}', { status: 200 }));
    expect(await fetchOauthUsage({ credentialsFile: file, fetchImpl: never as unknown as typeof fetch, signal: pre.signal })).toMatchObject({ ok: false, reason: 'aborted' });
    expect(never).not.toHaveBeenCalled();
  });
});

describe('UsageTracker', () => {
  it('reset: a refresh still in flight cannot write the old account back after the reset', async () => {
    const f = join(dir(), 'usage.json');
    let release: (() => void) | null = null;
    const t = new UsageTracker(f, () => new Promise<FetchUsageResult>((res) => {
      // 끊김(abort)을 무시하고 늦게 성공하는 가짜: reset이 기다리지 않으면 이 값이 파일에 남는다
      release = () => res({ ok: true, data: { fiveHour: { pct: 77, resetsAt: null }, sevenDay: null, model: null } });
    }));
    await t.start();
    const p = t.refresh({ silent: true });
    await new Promise((r) => setTimeout(r, 5));
    const done = t.reset('login');
    release!();
    await done;
    await p;
    expect(existsSync(f)).toBe(false);
    expect(t.get().fiveHour).toBeNull();
    t.stop();
  });

  it('accountSwitched: only a change between two known accounts (not logout, not the first read)', () => {
    expect(accountSwitched(undefined, 'a@x')).toBe(false);
    expect(accountSwitched(null, 'b@x')).toBe(false);
    expect(accountSwitched('a@x', null)).toBe(false);
    expect(accountSwitched('a@x', 'a@x')).toBe(false);
    expect(accountSwitched('a@x', 'b@x')).toBe(true);
  });

  const rec = (at: number, pct: number): UsageRecord => ({ v: 1, at, fiveHour: { pct, resetsAt: null }, sevenDay: { pct: pct / 2, resetsAt: null } });

  it('재시작: 저장된 마지막 값·시각을 그대로 읽고, 같거나 오래된 레코드는 무시', async () => {
    const f = join(dir(), 'usage.json');
    writeUsageAtomicSync(f, rec(1000, 30));
    const t = new UsageTracker(f, async () => ({ ok: false, error: 'x', reason: 'x' }));
    await t.start();
    expect(t.get()).toEqual({ fiveHour: { pct: 30, resetsAt: null }, sevenDay: { pct: 15, resetsAt: null }, model: null, updatedAt: 1000, error: null });
    writeUsageAtomicSync(f, rec(900, 99));
    await t.reload();
    expect(t.get().fiveHour?.pct).toBe(30);
    writeUsageAtomicSync(f, rec(2000, 40));
    await t.reload();
    expect(t.get()).toMatchObject({ fiveHour: { pct: 40 }, updatedAt: 2000 });
    t.stop();
  });

  it('같은 창의 더 낮은 statusline 값은 ↻ 값을 덮지 않고, 새 창 값은 받는다', async () => {
    const f = join(dir(), 'usage.json');
    const R = Date.now() + 3600_000;
    const t = new UsageTracker(f, async (): Promise<FetchUsageResult> => ({ ok: true, data: { fiveHour: { pct: 42, resetsAt: R }, sevenDay: null, model: null } }));
    await t.start();
    await t.refresh();
    await new Promise((r) => setTimeout(r, 5));
    writeUsageAtomicSync(f, { v: 1, at: Date.now(), fiveHour: { pct: 40, resetsAt: R - 500 }, sevenDay: null });
    await t.reload();
    expect(t.get().fiveHour).toEqual({ pct: 42, resetsAt: R });
    await new Promise((r) => setTimeout(r, 5));
    writeUsageAtomicSync(f, { v: 1, at: Date.now(), fiveHour: { pct: 3, resetsAt: R + 5 * 3600_000 }, sevenDay: null });
    await t.reload();
    expect(t.get().fiveHour).toEqual({ pct: 3, resetsAt: R + 5 * 3600_000 });
    t.stop();
  });

  it('mergeWindow: 이미 지난 창의 값은 받지 않는다(지금 창이 살아 있으면 지금 값, 지금 값도 없거나 지났으면 null)', () => {
    const now = 1_000_000_000_000;
    const R2 = now + 3600_000;
    const old = { pct: 80, resetsAt: R2 - 5 * 3600_000 };
    expect(mergeWindow({ pct: 3, resetsAt: R2 }, old, now)).toEqual({ pct: 3, resetsAt: R2 });
    expect(mergeWindow({ pct: 3, resetsAt: now - 1 }, old, now)).toBeNull(); // 둘 다 지난 창: 지난 값은 받지 않는다(1.1.7 m3)
    expect(mergeWindow({ pct: 3, resetsAt: R2 }, { pct: 80, resetsAt: null }, now)).toEqual({ pct: 80, resetsAt: null });
    expect(mergeWindow(null, old, now)).toBeNull(); // 지금 값 없음 + 지난 창
    expect(mergeWindow({ pct: 3, resetsAt: null }, old, now)).toEqual({ pct: 3, resetsAt: null }); // 재설정 시각 모르는 지금 값은 지킨다
  });

  it('R6b: 한 창만 든 기록은 그 창만 바꾸고 다른 창은 마지막 값을 지킨다', async () => {
    const f = join(dir(), 'usage.json');
    const R = Date.now() + 3600_000;
    const t = new UsageTracker(f, async (): Promise<FetchUsageResult> => ({ ok: true, data: { fiveHour: { pct: 10, resetsAt: R }, sevenDay: { pct: 30, resetsAt: R + 86400_000 }, model: null } }));
    await t.start();
    await t.refresh();
    await new Promise((r) => setTimeout(r, 5));
    writeUsageAtomicSync(f, { v: 1, at: Date.now(), fiveHour: { pct: 12, resetsAt: R }, sevenDay: null });
    await t.reload();
    expect(t.get()).toMatchObject({ fiveHour: { pct: 12, resetsAt: R }, sevenDay: { pct: 30, resetsAt: R + 86400_000 } });
    await new Promise((r) => setTimeout(r, 5));
    writeUsageAtomicSync(f, { v: 1, at: Date.now(), fiveHour: null, sevenDay: { pct: 31, resetsAt: R + 86400_000 } });
    await t.reload();
    expect(t.get()).toMatchObject({ fiveHour: { pct: 12, resetsAt: R }, sevenDay: { pct: 31 } });
    t.stop();
  });

  it('R6b: mergeWindow(cur, null)은 살아 있는 cur를 지키고 지난 창이면 비운다', () => {
    const now = 1_000_000_000_000;
    const live = { pct: 30, resetsAt: now + 1 };
    expect(mergeWindow(live, null, now)).toBe(live);
    expect(mergeWindow({ pct: 30, resetsAt: null }, null, now)).toEqual({ pct: 30, resetsAt: null });
    expect(mergeWindow({ pct: 30, resetsAt: now }, null, now)).toBeNull();
    expect(mergeWindow(null, null, now)).toBeNull();
  });

  it('R6a: 모두 거른 기록(같은 창의 더 낮은 값)은 갱신 시각도 올리지 않는다', async () => {
    const f = join(dir(), 'usage.json');
    const R = Date.now() + 3600_000;
    const t = new UsageTracker(f, async (): Promise<FetchUsageResult> => ({ ok: true, data: { fiveHour: { pct: 42, resetsAt: R }, sevenDay: null, model: null } }));
    await t.start();
    const at0 = (await t.refresh()).updatedAt;
    await new Promise((r) => setTimeout(r, 5));
    const updates: unknown[] = [];
    t.on('update', (u) => updates.push(u));
    writeUsageAtomicSync(f, { v: 1, at: Date.now(), fiveHour: { pct: 40, resetsAt: R }, sevenDay: null });
    await t.reload();
    expect(t.get()).toMatchObject({ fiveHour: { pct: 42 }, updatedAt: at0 });
    expect(updates).toEqual([]);
    t.stop();
  });

  it('F1: mergeRecord는 값을 바꾼 창이 있을 때만 받는다(같은 값·더 낮은 값만이면 null)', () => {
    const now = 1_000_000_000_000;
    const R = now + 3600_000;
    const cur = { fiveHour: { pct: 80, resetsAt: R }, sevenDay: { pct: 50, resetsAt: R + 86400_000 } };
    expect(mergeRecord(cur, { v: 1, at: now, fiveHour: { pct: 40, resetsAt: R }, sevenDay: { pct: 50, resetsAt: R + 86400_000 - 900 } }, now)).toBeNull();
    expect(mergeRecord(cur, { v: 1, at: now, fiveHour: null, sevenDay: { pct: 50, resetsAt: null } }, now)).toBeNull(); // 재설정 시각 모름이어도 같은 값
    expect(mergeRecord(cur, { v: 1, at: now, fiveHour: { pct: 81, resetsAt: R }, sevenDay: { pct: 50, resetsAt: R + 86400_000 } }, now)).toMatchObject({ fiveHour: { pct: 81 }, sevenDay: { pct: 50 } });
    expect(mergeRecord(cur, { v: 1, at: now, fiveHour: { pct: 80, resetsAt: R + 5 * 3600_000 }, sevenDay: null }, now)).toMatchObject({ fiveHour: { pct: 80, resetsAt: R + 5 * 3600_000 } }); // 같은 %라도 새 창
    expect(mergeRecord(null, { v: 1, at: now, fiveHour: { pct: 80, resetsAt: R }, sevenDay: null }, now)).toMatchObject({ fiveHour: { pct: 80 } });
  });

  it('m3: 재시작 때 파일의 창이 모두 지났으면 값도 갱신 시각도 비운다', async () => {
    const f = join(dir(), 'usage.json');
    const past = Date.now() - 60_000;
    writeUsageAtomicSync(f, { v: 1, at: past - 3600_000, fiveHour: { pct: 87, resetsAt: past }, sevenDay: { pct: 40, resetsAt: past } });
    const t = new UsageTracker(f, async () => ({ ok: false, error: 'x', reason: 'x' }));
    await t.start();
    expect(t.get()).toMatchObject({ fiveHour: null, sevenDay: null, updatedAt: null });
    t.stop();
  });

  it('R6a: 재설정 시각이 지난 창은 "—"로 보인다(지난 창의 값을 지금 값처럼 보이지 않음)', () => {
    const now = 1_000_000_000_000;
    const u = { fiveHour: { pct: 87, resetsAt: now - 1 }, sevenDay: { pct: 40, resetsAt: now + 1 }, model: { label: 'M', pct: 9, resetsAt: now }, updatedAt: now - 3600_000, error: null };
    const v = usageView(u, true, now);
    expect(v).toMatchObject({ fiveHour: null, sevenDay: { pct: 40 }, model: null, updatedAt: now - 3600_000 });
    expect(pctText(v.fiveHour)).toBe('—');
    expect(liveWindow({ pct: 1, resetsAt: null }, now)).toEqual({ pct: 1, resetsAt: null });
  });

  it('mergeWindow 경계: 재설정 시각 차이 정확히 60 s는 같은 창, now == resetsAt은 지난 창', () => {
    const now = 1_000_000_000_000;
    const R = now + 3600_000;
    const cur = { pct: 42, resetsAt: R };
    expect(mergeWindow(cur, { pct: 40, resetsAt: R + 60_000 }, now)).toBe(cur);
    expect(mergeWindow(cur, { pct: 40, resetsAt: R + 60_001 }, now)).toEqual({ pct: 40, resetsAt: R + 60_001 });
    expect(mergeWindow(cur, { pct: 90, resetsAt: now }, now)).toBe(cur); // next가 지금 막 지난 창
    const next = { pct: 1, resetsAt: R };
    expect(mergeWindow({ pct: 42, resetsAt: now }, next, now)).toBe(next); // cur가 지금 막 지난 창
  });

  it('받은 시각이 미래면 지금으로 잘라 반영하고, 그 뒤 정상 기록도 받는다', async () => {
    const f = join(dir(), 'usage.json');
    const t = new UsageTracker(f, async () => ({ ok: false, error: 'x', reason: 'x' }));
    await t.start();
    const before = Date.now();
    writeUsageAtomicSync(f, rec(before + 10 * 60_000, 20));
    await t.reload();
    const u1 = t.get();
    expect(u1.fiveHour?.pct).toBe(20);
    expect(u1.updatedAt!).toBeLessThanOrEqual(Date.now());
    expect(u1.updatedAt!).toBeGreaterThanOrEqual(before);
    await new Promise((r) => setTimeout(r, 5));
    writeUsageAtomicSync(f, rec(Date.now(), 21));
    await t.reload();
    expect(t.get().fiveHour?.pct).toBe(21);
    t.stop();
  });

  it('↻ 실패 안내는 그 뒤 statusline 새 값이 오면 지운다', async () => {
    const f = join(dir(), 'usage.json');
    writeUsageAtomicSync(f, rec(1000, 30));
    const t = new UsageTracker(f, async () => ({ ok: false, error: '인증 실패(401) — …', reason: 'http 401' }));
    await t.start();
    expect((await t.refresh()).error).toContain('401');
    writeUsageAtomicSync(f, rec(Date.now(), 31));
    await t.reload();
    expect(t.get()).toMatchObject({ fiveHour: { pct: 31 }, error: null });
    t.stop();
  });

  it('파일이 없으면 빈 상태(영역 숨김), 깨진 파일은 무시', async () => {
    const f = join(dir(), 'usage.json');
    const t = new UsageTracker(f, async () => ({ ok: false, error: 'x', reason: 'x' }));
    await t.start();
    expect(usageEmpty(t.get())).toBe(true);
    writeFileSync(f, '{"v":1,');
    await t.reload();
    expect(usageEmpty(t.get())).toBe(true);
    t.stop();
  });

  it('파일 감시: statusline이 기록하면 update 이벤트', async () => {
    const f = join(dir(), 'usage.json');
    const t = new UsageTracker(f, async () => ({ ok: false, error: 'x', reason: 'x' }));
    await t.start();
    const got = new Promise<unknown>((res) => t.once('update', res));
    writeUsageAtomicSync(f, rec(Date.now(), 12));
    await expect(Promise.race([got, new Promise((_r, rej) => setTimeout(() => rej(new Error('no update')), 5000))])).resolves.toMatchObject({ fiveHour: { pct: 12 } });
    t.stop();
  });

  it('↻: 연타해도 1회만 조회, 성공하면 모델별 포함 3개 갱신·5시간/7일은 usage.json에 기록', async () => {
    const f = join(dir(), 'usage.json');
    let calls = 0;
    const t = new UsageTracker(f, async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 30));
      return { ok: true, data: parseOauthUsage(oauthBody())! };
    });
    await t.start();
    const [a, b] = await Promise.all([t.refresh(), t.refresh()]);
    expect(calls).toBe(1);
    expect(a).toEqual(b);
    expect(a.model?.label).toBe('Fable');
    expect(a.error).toBeNull();
    const saved = parseUsageRecord(readFileSync(f, 'utf8'));
    expect(saved?.fiveHour?.pct).toBe(8);
    expect(Object.keys(JSON.parse(readFileSync(f, 'utf8')) as object).sort()).toEqual(['at', 'fiveHour', 'sevenDay', 'v']);
    await t.refresh();
    expect(calls).toBe(2);
    t.stop();
  });

  it('↻ 실패: 기존 값은 그대로 두고 안내 한 줄만', async () => {
    const f = join(dir(), 'usage.json');
    writeUsageAtomicSync(f, rec(1000, 30));
    const t = new UsageTracker(f, async (): Promise<FetchUsageResult> => ({ ok: false, error: '토큰 만료 — Claude Code에서 갱신 후 다시 시도하세요.', reason: 'credentials: token expired (not refreshed by design)' }));
    await t.start();
    const d = await t.refresh();
    expect(d).toMatchObject({ fiveHour: { pct: 30 }, model: null, error: expect.stringContaining('토큰 만료') });
    expect(logs.some((l) => l.includes('usage refresh failed: credentials: token expired'))).toBe(true);
    t.stop();
  });

  it('토큰 비누출: 실제 fetchOauthUsage 경로 전체(성공·401·네트워크 오류)에서 IPC 페이로드·이벤트·로그·usage.json에 토큰 0건', async () => {
    const f = join(dir(), 'usage.json');
    const cf = join(dir(), '.credentials.json');
    writeFileSync(cf, JSON.stringify({ claudeAiOauth: { accessToken: TOKEN, refreshToken: 'rt', expiresAt: Date.now() + 3600000 } }));
    const fetches: unknown[] = [
      async () => new Response(JSON.stringify(oauthBody()), { status: 200 }),
      async () => new Response(JSON.stringify({ error: TOKEN }), { status: 401 }),
      async () => { throw new Error(`boom ${TOKEN}`); },
    ];
    for (const fetchImpl of fetches) {
      const t = new UsageTracker(f, () => fetchOauthUsage({ credentialsFile: cf, fetchImpl: fetchImpl as typeof fetch }));
      const events: unknown[] = [];
      t.on('update', (d) => events.push(d));
      await t.start();
      const payload = await t.refresh();
      t.stop();
      const all = [JSON.stringify(payload), JSON.stringify(events), logs.join('\n'), existsSync(f) ? readFileSync(f, 'utf8') : ''].join('\n');
      expect(all.split(TOKEN).length - 1).toBe(0);
    }
    expect(logs.some((l) => l.includes('usage refresh ok'))).toBe(true);
    expect(logs.some((l) => l.includes('http 401'))).toBe(true);
  });
});

describe('자동 1회 갱신(기동·로그인 직후)', () => {
  const rec = (at: number, pct: number): UsageRecord => ({ v: 1, at, fiveHour: { pct, resetsAt: null }, sevenDay: { pct: pct / 2, resetsAt: null } });

  /** 실패만 돌려주는 가짜 fetcher(30ms 지연)와 호출 횟수. */
  function failingTracker(f: string): { t: UsageTracker; calls: () => number } {
    let n = 0;
    const t = new UsageTracker(f, async (): Promise<FetchUsageResult> => {
      n++;
      await new Promise((r) => setTimeout(r, 30));
      return { ok: false, error: '네트워크 오류', reason: 'network: ENOTFOUND' };
    });
    return { t, calls: () => n };
  }

  it('실패는 조용히: 기존 값 유지·안내 없음·이벤트 없음·warn 1줄', async () => {
    const f = join(dir(), 'usage.json');
    writeUsageAtomicSync(f, rec(1000, 30));
    const { t, calls } = failingTracker(f);
    await t.start();
    const events: unknown[] = [];
    t.on('update', (d) => events.push(d));
    expect(await autoRefreshUsage(t, async () => true, 'startup')).toBe(true);
    expect(calls()).toBe(1);
    expect(events).toHaveLength(0);
    expect(t.get()).toMatchObject({ fiveHour: { pct: 30 }, model: null, updatedAt: 1000, error: null });
    expect(logs.filter((l) => l.includes('usage auto refresh failed: network: ENOTFOUND'))).toHaveLength(1);
    expect(logs.filter((l) => l.includes('usage auto refresh start (startup)'))).toHaveLength(1);
    expect(logs.some((l) => l.includes('usage refresh failed'))).toBe(false);
    t.stop();
  });

  it('자동 진행 중 ↻ 합류: 같은 요청을 기다리고(조회 1회), ↻ 기준으로 실패 안내 표시', async () => {
    const { t, calls } = failingTracker(join(dir(), 'usage.json'));
    await t.start();
    const auto = autoRefreshUsage(t, async () => true, 'startup');
    await new Promise((r) => setImmediate(r)); // isLoggedIn이 끝나 자동 조회가 fetcher에서 기다리는 시점
    expect(calls()).toBe(1);
    const manual = await t.refresh();
    expect(await auto).toBe(true);
    expect(calls()).toBe(1);
    expect(manual.error).toBe('네트워크 오류');
    expect(t.get().error).toBe('네트워크 오류');
    expect(logs.filter((l) => l.includes('usage refresh failed: network: ENOTFOUND'))).toHaveLength(1);
    expect(logs.some((l) => l.includes('usage auto refresh failed'))).toBe(false);
    t.stop();
  });

  it('↻ 진행 중 자동 합류: 같은 요청(조회 1회), 여전히 ↻ 취급(안내 표시)', async () => {
    const { t, calls } = failingTracker(join(dir(), 'usage.json'));
    await t.start();
    const [manual, auto] = await Promise.all([t.refresh(), t.refresh({ silent: true })]);
    expect(calls()).toBe(1);
    expect(manual).toEqual(auto);
    expect(manual.error).toBe('네트워크 오류');
    expect(logs.filter((l) => l.includes('usage refresh failed: network: ENOTFOUND'))).toHaveLength(1);
    expect(logs.some((l) => l.includes('usage auto refresh failed'))).toBe(false);
    t.stop();
  });

  it('조회 중 로그아웃(clear): 진행 중 요청을 끊고, 그 뒤 새 조회는 끊긴 요청에 합류하지 않는다', async () => {
    const f = join(dir(), 'usage.json');
    const seen: AbortSignal[] = [];
    const t = new UsageTracker(f, (signal): Promise<FetchUsageResult> => {
      seen.push(signal);
      if (seen.length === 1) {
        // 첫 요청은 끊길 때까지 기다린다(끊기지 않으면 테스트 시간 초과)
        return new Promise((res) => { signal.addEventListener('abort', () => res({ ok: false, error: 'x', reason: 'aborted' }), { once: true }); });
      }
      return Promise.resolve({ ok: true, data: parseOauthUsage(oauthBody())! });
    });
    await t.start();
    const first = t.refresh({ silent: true });
    await new Promise((r) => setImmediate(r));
    t.clear();
    expect(seen[0].aborted).toBe(true);
    // 끊는 중에 들어온 새 조회: 이전 요청의 결과를 받지 않고 새 요청(2번째)을 보낸다
    const second = await t.refresh();
    expect(seen).toHaveLength(2);
    expect(second).toMatchObject({ fiveHour: { pct: 8 }, error: null });
    expect(usageEmpty(await first)).toBe(true);
    expect(logs.some((l) => l.includes('usage refresh result discarded (logged out during request, aborted)'))).toBe(true);
    t.stop();
  });

  it('조회 중 로그아웃(clear): 끝난 결과는 버리고 표시·usage.json에 반영하지 않는다', async () => {
    const f = join(dir(), 'usage.json');
    let release: () => void = () => undefined;
    let calls = 0;
    const t = new UsageTracker(f, async (): Promise<FetchUsageResult> => {
      calls++;
      if (calls === 1) await new Promise<void>((r) => { release = r; });
      return { ok: true, data: parseOauthUsage(oauthBody())! };
    });
    await t.start();
    const auto = autoRefreshUsage(t, async () => true, 'login');
    await new Promise((r) => setImmediate(r));
    expect(calls).toBe(1);
    t.clear();
    release();
    expect(await auto).toBe(true);
    expect(usageEmpty(t.get())).toBe(true);
    expect(existsSync(f)).toBe(false);
    expect(logs.some((l) => l.includes('usage refresh result discarded'))).toBe(true);
    // 그 뒤 새 조회는 정상 반영
    expect(await t.refresh()).toMatchObject({ fiveHour: { pct: 8 }, model: { label: 'Fable' }, error: null });
    expect(parseUsageRecord(readFileSync(f, 'utf8'))?.fiveHour?.pct).toBe(8);
    t.stop();
  });

  it('로그아웃·판정 실패면 조회하지 않는다', async () => {
    const f = join(dir(), 'usage.json');
    let calls = 0;
    const t = new UsageTracker(f, async (): Promise<FetchUsageResult> => { calls++; return { ok: true, data: parseOauthUsage(oauthBody())! }; });
    await t.start();
    expect(await autoRefreshUsage(t, async () => false, 'startup')).toBe(false);
    expect(await autoRefreshUsage(t, async () => { throw new Error('cli'); }, 'startup')).toBe(false);
    expect(calls).toBe(0);
    expect(usageEmpty(t.get())).toBe(true);
    expect(logs.some((l) => l.includes('usage auto refresh skipped (startup): logged out'))).toBe(true);
    // 로그인 상태면 같은 경로로 3개 막대 갱신
    expect(await autoRefreshUsage(t, async () => true, 'login')).toBe(true);
    expect(calls).toBe(1);
    expect(t.get()).toMatchObject({ fiveHour: { pct: 8 }, model: { label: 'Fable' }, error: null });
    t.stop();
  });
});

describe('표시 형식', () => {
  it('n분 전', () => {
    const now = 10_000_000;
    expect(formatAgo(null, now)).toBe('');
    expect(formatAgo(now - 30_000, now)).toBe('방금');
    expect(formatAgo(now + 5000, now)).toBe('방금');
    expect(formatAgo(now - 5 * 60_000, now)).toBe('5분 전');
    expect(formatAgo(now - 3 * 3600_000, now)).toBe('3시간 전');
    expect(formatAgo(now - 50 * 3600_000, now)).toBe('2일 전');
  });

  it('경고 색 판정은 표시값(반올림) 기준', () => {
    expect(usageWarn(null)).toBe(false);
    expect(usageWarn({ pct: 69.4, resetsAt: null })).toBe(false);
    expect(usageWarn({ pct: 69.5, resetsAt: null })).toBe(true);
    expect(usageWarn({ pct: 69.6, resetsAt: null })).toBe(true);
    expect(usageWarn({ pct: 100, resetsAt: null })).toBe(true);
  });

  it('막대 색 4단계: 70 미만 ok, 70~89 warn, 90~99 high, 100 limit(반올림 기준)', () => {
    const lv = (pct: number) => usageLevel({ pct, resetsAt: null });
    expect(usageLevel(null)).toBeNull();
    expect(lv(0)).toBe('ok');
    expect(lv(69.4)).toBe('ok');
    expect(lv(69.5)).toBe('warn');
    expect(lv(89.4)).toBe('warn');
    expect(lv(89.5)).toBe('high');
    expect(lv(99.4)).toBe('high');
    expect(lv(99.5)).toBe('limit');
    expect(lv(100)).toBe('limit');
    expect(lv(120)).toBe('limit');
  });

  it('퍼센트: 반올림, 값 없으면 —', () => {
    expect(pctText(null)).toBe('—');
    expect(pctText({ pct: 3.4, resetsAt: null })).toBe('3%');
    expect(pctText({ pct: 99.6, resetsAt: null })).toBe('100%');
  });

  it('제목에 붙일 값(App): 로그아웃이면 null, 계정 정보 전이면 로그인으로 보고 탭 값, 0은 그대로', () => {
    expect(shownCtx({ loggedIn: false }, { leadCtx: 42 })).toBeNull();
    expect(shownCtx({ loggedIn: true }, { leadCtx: 42 })).toBe(42);
    expect(shownCtx(null, { leadCtx: 42 })).toBe(42);
    expect(shownCtx({ loggedIn: true }, { leadCtx: 0 })).toBe(0);
    expect(shownCtx({ loggedIn: true }, { leadCtx: null })).toBeNull();
    expect(shownCtx({ loggedIn: true }, undefined)).toBeNull(); // 보이는 탭 없음(업데이트 탭 등)
  });

  it('제목: 리드 컨텍스트가 있으면 " (ctx: N%)"(정수 반올림), 없으면 제목만. 숫자는 언어와 무관하게 같은 글자', () => {
    const before = getLang();
    try {
      setLang('en');
      expect(usageTitle(null)).toBe('Usage');
      expect(usageTitle(41.6)).toBe('Usage (ctx: 42%)');
      expect(usageTitle(0)).toBe('Usage (ctx: 0%)');
      expect(usageTitle(100)).toBe('Usage (ctx: 100%)');
      setLang('ko');
      expect(usageTitle(null)).toBe('사용량');
      expect(usageTitle(41.6)).toBe('사용량 (ctx: 42%)');
      // de·tr은 Intl 퍼센트 표기가 다르다(42 %·%42): 제목 숫자는 그것을 따르지 않는다
      for (const [lang, title] of [['de', 'Nutzung'], ['tr', 'Kullanım']] as const) {
        setLang(lang);
        expect(formatPercent(42)).not.toBe('42%');
        expect(usageTitle(41.6)).toBe(`${title} (ctx: 42%)`);
        expect(usageTitle(null)).toBe(title);
      }
    } finally {
      setLang(before);
    }
  });
});
