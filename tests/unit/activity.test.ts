// 활동 피드(WP3): 대화 기록 해석, hook 이벤트 변환, 꼬리 읽기 한도·경로 제한, 구독 수명(main 피드·렌더러 허브).
// 고정값은 모두 합성 데이터(실제 대화 기록을 복사하지 않음).

import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildSync } from 'esbuild';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

import { ActivityFeed, hookEvent, INITIAL_TAIL_BYTES, MAX_TAILS, RING_MAX, type FeedDeps } from '../../src/main/activity/feed';
import { parseTranscriptLine, type TranscriptCtx } from '../../src/main/activity/transcript';
import { locateTranscript, projectDirName, setClaudeHomeForTest } from '../../src/main/claudeHome';
import { TabSession } from '../../src/main/psmux/sessionManager';
import { parseHookLine, type HookRecord } from '../../src/main/teams/hookState';
import { ActivityHub } from '../../src/renderer/addonHost';
import type { ActivityEvent } from '../../src/shared/activity';

vi.mock('../../src/main/logger', () => ({ log: () => undefined, errMsg: (e: unknown) => String(e) }));
/** readFail가 있으면 대화 기록을 끝까지 읽은 뒤 그 오류를 던진다(읽기 실패 경로의 로그 검사용). */
const io = vi.hoisted(() => ({ readFail: null as Error | null }));
vi.mock('../../src/main/claudeHome', async (orig) => {
  const m = await orig<typeof import('../../src/main/claudeHome')>();
  return {
    ...m,
    readProjectRange: async (...a: Parameters<typeof m.readProjectRange>): Promise<void> => {
      await m.readProjectRange(...a);
      if (io.readFail) throw io.readFail;
    },
  };
});

const tmp = mkdtempSync(join(tmpdir(), 'ctd-activity-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
afterEach(() => setClaudeHomeForTest(null));

const FOLDER = 'D:\\work\\proj';
const TS = '2026-12-02T07:00:00.000Z';
const T = Date.parse(TS);
const ctx = (): TranscriptCtx => ({ folder: FOLDER, seen: new Set() });
const line = (o: unknown): string => JSON.stringify(o);
const asst = (id: string, content: unknown[], usage: unknown = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 7 }): string =>
  line({ type: 'assistant', timestamp: TS, message: { id, role: 'assistant', content, usage } });
const user = (content: unknown, extra: Record<string, unknown> = {}): string => line({ type: 'user', timestamp: TS, message: { role: 'user', content }, ...extra });

describe('대화 기록 해석', () => {
  it('도구 사용: 파일 이름·명령 첫 줄·검색어, 편집 파일은 폴더 기준 상대 경로', () => {
    const c = ctx();
    const evs = parseTranscriptLine(asst('m1', [
      { type: 'tool_use', id: 'toolu_1', name: 'Edit', input: { file_path: 'D:\\work\\proj\\src\\a.ts', old_string: 'x', new_string: 'y' } },
      { type: 'tool_use', id: 'toolu_2', name: 'Read', input: { file_path: 'C:\\other\\b.md' } },
      { type: 'tool_use', id: 'toolu_3', name: 'Bash', input: { command: '\n  npm test\nsecond line', description: 'd' } },
      { type: 'tool_use', id: 'toolu_4', name: 'Grep', input: { pattern: 'foo.*bar', path: '.' } },
      { type: 'tool_use', id: 'toolu_5', name: 'Write', input: { file_path: 'C:\\outside\\c.txt', content: 'z' } },
    ]), c, T);
    const uses = evs.filter((e) => e.kind === 'toolUse');
    expect(uses).toEqual([
      { t: T, src: 'transcript', kind: 'toolUse', tool: 'Edit', toolUseId: 'toolu_1', detail: 'a.ts', path: join('src', 'a.ts') },
      { t: T, src: 'transcript', kind: 'toolUse', tool: 'Read', toolUseId: 'toolu_2', detail: 'b.md' },
      { t: T, src: 'transcript', kind: 'toolUse', tool: 'Bash', toolUseId: 'toolu_3', detail: 'npm test' },
      { t: T, src: 'transcript', kind: 'toolUse', tool: 'Grep', toolUseId: 'toolu_4', detail: 'foo.*bar' },
      { t: T, src: 'transcript', kind: 'toolUse', tool: 'Write', toolUseId: 'toolu_5', detail: 'c.txt', path: 'C:\\outside\\c.txt' },
    ]);
  });

  it('도구 결과: is_error 없으면 성공, true면 실패', () => {
    const evs = parseTranscriptLine(user([
      { type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' },
      { type: 'tool_result', tool_use_id: 'toolu_2', content: 'Exit code 1', is_error: true },
    ], { toolUseResult: { stdout: '' } }), ctx(), T);
    expect(evs).toEqual([
      { t: T, src: 'transcript', kind: 'toolResult', toolUseId: 'toolu_1', ok: true },
      { t: T, src: 'transcript', kind: 'toolResult', toolUseId: 'toolu_2', ok: false },
    ]);
  });

  it('usage는 message.id마다 한 번(응답이 여러 줄로 나뉨)', () => {
    const c = ctx();
    const a = parseTranscriptLine(asst('m1', [{ type: 'thinking', thinking: '', signature: 's' }]), c, T);
    const b = parseTranscriptLine(asst('m1', [{ type: 'text', text: 'Done.' }]), c, T);
    const d = parseTranscriptLine(asst('m2', [{ type: 'text', text: 'Next.' }], { input_tokens: 1, output_tokens: -3 }), c, T);
    expect(a.filter((e) => e.kind === 'usage')).toEqual([{ t: T, src: 'transcript', kind: 'usage', tokens: { in: 10, out: 5, cacheRead: 100, cacheWrite: 7 } }]);
    expect(b.filter((e) => e.kind === 'usage')).toEqual([]);
    // 음수·빠진 값은 0
    expect(d.find((e) => e.kind === 'usage')?.tokens).toEqual({ in: 1, out: 0, cacheRead: 0, cacheWrite: 0 });
  });

  it('usage 중복 제거 목록은 한도 안에서 오래된 것부터 지운다', () => {
    const c = ctx();
    for (let i = 0; i < 2100; i++) parseTranscriptLine(asst(`m${i}`, []), c, T);
    expect(c.seen.size).toBe(2000);
    expect(c.seen.has('m0')).toBe(false);
    expect(c.seen.has('m2099')).toBe(true);
  });

  it('thinking이 비었으면(가려짐) thinking 없이 text 첫 줄만', () => {
    const evs = parseTranscriptLine(asst('m1', [
      { type: 'thinking', thinking: '', signature: 's' },
      { type: 'text', text: '\n\nFirst line\nsecond' },
    ]), ctx(), T);
    expect(evs.filter((e) => e.kind !== 'usage')).toEqual([{ t: T, src: 'transcript', kind: 'text', text: 'First line', tail: 'First line\nsecond' }]);
    const th = parseTranscriptLine(asst('m2', [{ type: 'thinking', thinking: 'Plan A\nmore' }]), ctx(), T);
    expect(th.filter((e) => e.kind === 'thinking')).toEqual([{ t: T, src: 'transcript', kind: 'thinking', text: 'Plan A' }]);
  });

  it('SendMessage: 받는 이름과 본문(≤4000), 객체 message면 summary', () => {
    const long = 'x'.repeat(5000);
    const evs = parseTranscriptLine(asst('m1', [
      { type: 'tool_use', id: 'toolu_1', name: 'SendMessage', input: { to: 'qa', summary: 's', message: `hello\n${long}` } },
      { type: 'tool_use', id: 'toolu_2', name: 'SendMessage', input: { to: 'team-lead', summary: 'approve', message: { type: 'shutdown_response', approve: true } } },
    ]), ctx(), T);
    const msgs = evs.filter((e) => e.kind === 'message');
    expect(msgs[0]).toMatchObject({ kind: 'message', tool: 'SendMessage', toolUseId: 'toolu_1', to: 'qa' });
    expect(msgs[0].text).toHaveLength(4000);
    expect(msgs[0].text?.startsWith('hello\nxx')).toBe(true);
    expect(msgs[1]).toMatchObject({ to: 'team-lead', text: 'approve' });
    expect(evs.find((e) => e.kind === 'toolUse' && e.toolUseId === 'toolu_1')?.detail).toBe('qa');
  });

  it('TodoWrite → todos(≤30개, 제목 ≤80), TaskCreate는 제목이 detail', () => {
    const todos = Array.from({ length: 40 }, (_, i) => ({ content: `${'t'.repeat(100)}${i}`, status: i ? 'pending' : 'in_progress', activeForm: 'f' }));
    const evs = parseTranscriptLine(asst('m1', [
      { type: 'tool_use', id: 'toolu_1', name: 'TodoWrite', input: { todos } },
      { type: 'tool_use', id: 'toolu_2', name: 'TaskCreate', input: { subject: 'Build feed', description: 'long' } },
    ]), ctx(), T);
    const td = evs.find((e) => e.kind === 'todos')?.todos ?? [];
    expect(td).toHaveLength(30);
    expect(td[0]).toEqual({ subject: 't'.repeat(80), status: 'in_progress' });
    expect(evs.find((e) => e.tool === 'TaskCreate')?.detail).toBe('Build feed');
  });

  it('사용자 입력: 문자열(≤500)·text 블록, isMeta는 건너뜀', () => {
    expect(parseTranscriptLine(user('y'.repeat(900)), ctx(), T)).toEqual([{ t: T, src: 'transcript', kind: 'userPrompt', text: 'y'.repeat(500) }]);
    expect(parseTranscriptLine(user([{ type: 'text', text: 'hi\u0007 there' }]), ctx(), T)).toEqual([{ t: T, src: 'transcript', kind: 'userPrompt', text: 'hi there' }]);
    expect(parseTranscriptLine(user('caveat', { isMeta: true }), ctx(), T)).toEqual([]);
  });

  it('깨진 줄·모르는 줄·같은 블록을 담은 다른 줄은 빈 목록, timestamp가 없으면 now', () => {
    const c = ctx();
    expect(parseTranscriptLine('{"type":"assistant","message":{"content":[{"type":"tool_u', c, T)).toEqual([]);
    expect(parseTranscriptLine('not json', c, T)).toEqual([]);
    expect(parseTranscriptLine('null', c, T)).toEqual([]);
    expect(parseTranscriptLine(line({ type: 'api-request-blob', message: { content: [{ type: 'tool_use', id: 'x', name: 'Bash', input: {} }] } }), c, T)).toEqual([]);
    expect(parseTranscriptLine(line({ type: 'assistant', message: { content: 'oops' } }), c, T)).toEqual([]);
    expect(parseTranscriptLine(line({ type: 'assistant', message: { content: [null, 3, { type: 'tool_use', input: 'bad' }, { type: 'tool_use', name: 'X', id: 'bad id!', input: null }] } }), c, T + 42))
      .toEqual([{ t: T + 42, src: 'transcript', kind: 'toolUse', tool: 'X' }]);
  });

  it('발췌의 제어 문자를 지우고 120자로 자른다', () => {
    const evs = parseTranscriptLine(asst('m1', [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: `echo \u001b[31m${'a'.repeat(300)}` } }]), ctx(), T);
    const d = evs.find((e) => e.kind === 'toolUse')?.detail ?? '';
    expect(d).toHaveLength(120);
    expect(/[\x00-\x1f]/.test(d)).toBe(false);
  });

  it('도구 이름은 80자·제어 문자 제거, 경로·파일 이름은 줄바꿈·탭·C1까지 지운다', () => {
    const evs = parseTranscriptLine(asst('m1', [
      { type: 'tool_use', id: 'toolu_1', name: `Ed\u001bit${'n'.repeat(300)}`, input: {} },
      { type: 'tool_use', id: 'toolu_2', name: 'Edit', input: { file_path: 'D:\\work\\proj\\a\tb\u0085\nc.ts' } },
      { type: 'tool_use', id: 'toolu_3', name: '\u0007', input: {} },
    ]), ctx(), T);
    const uses = evs.filter((e) => e.kind === 'toolUse');
    expect(uses).toHaveLength(2);
    expect(uses[0].tool).toHaveLength(80);
    expect(uses[0].tool?.startsWith('Edit')).toBe(true);
    expect(uses[1]).toMatchObject({ tool: 'Edit', detail: 'abc.ts', path: 'abc.ts' });
  });

  it('줄·문단 구분자를 지우고, 자른 끝의 짝 잃은 서로게이트는 버린다', () => {
    const text = (s: string): string | undefined => parseTranscriptLine(user(s), ctx(), T)[0]?.text;
    expect(text('a\u2028b\u2029c\u009b')).toBe('abc');
    expect(text(`${'x'.repeat(499)}😀`)).toBe('x'.repeat(499));
  });

  it("text의 tail: 8000자까지는 정리한 블록 전체, 넘으면 '…' + 끝 8000자(서로게이트를 쪼개지 않음), 다른 종류에는 없다", () => {
    const tail = (s: string): string | undefined => parseTranscriptLine(asst('m1', [{ type: 'text', text: s }]), ctx(), T).find((e) => e.kind === 'text')?.tail;
    expect(tail('  Pick one:\r\n- a\u001b\r- b\u2028?\n\n')).toBe('Pick one:\n- a\n- b?');
    const exact = `${'q'.repeat(7999)}?`;
    expect(tail(exact)).toBe(exact);
    const long = `${'h'.repeat(3000)}${'e'.repeat(7999)}?`;
    expect(tail(long)).toBe(`…${'e'.repeat(7999)}?`);
    // 자른 자리가 서로게이트 쌍 가운데면 짝 잃은 low 서로게이트를 버린다
    const pair = tail(`${'x'.repeat(10)}😀${'b'.repeat(7999)}`) ?? '';
    expect(pair).toBe(`…${'b'.repeat(7999)}`);
    expect(/^…[\uDC00-\uDFFF]/.test(pair)).toBe(false);
    // 첫 줄 발췌(120자)는 그대로
    const ev = parseTranscriptLine(asst('m1', [{ type: 'text', text: `${'w'.repeat(300)}\nend?` }]), ctx(), T).find((e) => e.kind === 'text');
    expect(ev?.text).toBe('w'.repeat(120));
    expect(ev?.tail).toBe(`${'w'.repeat(300)}\nend?`);
    const all = parseTranscriptLine(asst('m2', [
      { type: 'thinking', thinking: 'Plan?' },
      { type: 'tool_use', id: 'toolu_1', name: 'SendMessage', input: { to: 'qa', message: 'Ready?' } },
      { type: 'text', text: '   ' },
    ]), ctx(), T);
    expect(all.map((e) => e.kind)).toEqual(['usage', 'thinking', 'toolUse', 'message']);
    expect(all.some((e) => 'tail' in e)).toBe(false);
    expect(parseTranscriptLine(user('Why?'), ctx(), T).some((e) => 'tail' in e)).toBe(false);
  });
});

describe('hook 기록 → 이벤트', () => {
  it('이벤트 이름·알림 종류·도구·tool_use_id', () => {
    expect(hookEvent({ t: T + 5, event: 'Notification', notificationType: 'permission_prompt' }, '%3', T)).toEqual({ t: T + 5, pane: '%3', src: 'hook', kind: 'Notification:permission_prompt' });
    expect(hookEvent({ t: T + 6, event: 'PostToolUseFailure', toolName: 'Bash', toolUseId: 'toolu_9' }, '%1', T)).toEqual({ t: T + 6, pane: '%1', src: 'hook', kind: 'PostToolUseFailure', tool: 'Bash', toolUseId: 'toolu_9' });
  });

  it('이름 값은 80자·제어 문자 제거, 이벤트 이름이 비면 버린다', () => {
    const ev = hookEvent({ t: T, event: `Pre\u001bTool${'e'.repeat(100000)}`, notificationType: 'x'.repeat(500), toolName: `B\u2028${'b'.repeat(10000)}` }, '%1', T);
    expect(ev?.kind).toBe(`PreTool${'e'.repeat(73)}:${'x'.repeat(80)}`);
    expect(ev?.tool).toBe(`B${'b'.repeat(79)}`);
    expect(hookEvent({ t: T, event: '\u0007' }, '%1', T)).toBeNull();
  });

  it('시각이 2020년 이전·1일 넘게 미래·틀린 값이면 버린다(hook·대화 기록 모두)', () => {
    const DAY = 86400000;
    expect(hookEvent({ t: -2208988800000, event: 'Stop' }, '%1', T)).toBeNull();
    expect(hookEvent({ t: Date.UTC(2019, 11, 31), event: 'Stop' }, '%1', T)).toBeNull();
    expect(hookEvent({ t: T + 2 * DAY, event: 'Stop' }, '%1', T)).toBeNull();
    expect(hookEvent({ t: 8640000000000000, event: 'Stop' }, '%1', T)).toBeNull();
    expect(hookEvent({ t: Date.UTC(2020, 0, 1), event: 'Stop' }, '%1', T)?.t).toBe(Date.UTC(2020, 0, 1));
    expect(hookEvent({ t: T + DAY - 1, event: 'Stop' }, '%1', T)?.t).toBe(T + DAY - 1);
    const at = (ts: unknown): ReturnType<typeof parseTranscriptLine> => parseTranscriptLine(line({ type: 'user', timestamp: ts, message: { content: 'x' } }), ctx(), T);
    expect(at('1900-01-01T00:00:00Z')).toEqual([]);
    expect(at('+275760-09-13T00:00:00.000Z')).toEqual([]);
    expect(at('not a date')).toEqual([]);
    expect(at(12345)).toEqual([]);
    expect(at(new Date(T + 3600000).toISOString())[0]?.t).toBe(T + 3600000);
  });

  it('parseHookLine: tool_use_id는 ID 형식(≤64)만 받는다', () => {
    expect(parseHookLine('{"t":1,"event":"PreToolUse","toolUseId":"toolu_01AB"}')?.toolUseId).toBe('toolu_01AB');
    expect(parseHookLine('{"t":1,"event":"PreToolUse","toolUseId":"a b"}')).not.toHaveProperty('toolUseId');
    expect(parseHookLine(`{"t":1,"event":"PreToolUse","toolUseId":"${'a'.repeat(65)}"}`)).not.toHaveProperty('toolUseId');
    // 기존 기록(필드 없음)은 그대로
    expect(parseHookLine('{"t":1,"event":"Stop","pane":"%2"}')).toEqual({ t: 1, event: 'Stop', sid: undefined, pane: '%2', agentType: undefined, teammateName: undefined, notificationType: undefined, toolName: undefined });
    // 시각이 무한대면 버린다(다시 보내기 정렬이 깨지지 않게)
    expect(parseHookLine('{"t":1e999,"event":"Stop"}')).toBeNull();
  });
});

describe('TabSession: 추가 hook·hooks 이벤트·화면 캡처', () => {
  const fake = (activityHooks?: boolean) => {
    const dataDir = mkdtempSync(join(tmp, 'ts-'));
    const s = new TabSession({ psmux: 'psmux', folder: FOLDER, leadCommand: 'claude --agent ceo', dataDir, hookCommand: '"node" "hook.js"', activityHooks });
    return { s, raw: s as unknown as Record<string, unknown> };
  };

  it('추가 기능이 없으면 v1.0.5와 같은 hook 목록, 있으면 PostToolUseFailure·PreCompact만 더한다', () => {
    const base = ['SessionStart', 'UserPromptSubmit', 'Stop', 'StopFailure', 'TeammateIdle', 'Notification', 'SessionEnd', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'PermissionDenied'];
    const keys = (x: ReturnType<typeof fake>): string[] => Object.keys((x.raw.hookSettings as (c: string) => Record<string, unknown>).call(x.s, 'cmd'));
    expect(keys(fake())).toEqual(base);
    expect(keys(fake(true))).toEqual([...base, 'PostToolUseFailure', 'PreCompact']);
  });

  it('도구 호출 ID 기록 플래그는 추가 기능이 있을 때만 hook 명령에 붙는다', () => {
    const cmd = (x: ReturnType<typeof fake>): string => {
      const h = (x.raw.hookSettings as (c: string) => Record<string, { hooks: { command: string }[] }[]>).call(x.s, '"node" "hook.js"');
      return h.PreToolUse[0].hooks[0].command;
    };
    const plain = fake();
    expect(cmd(plain)).toBe(`"node" "hook.js" "${(plain.raw.hookEventsFile as string).replace(/\\/g, '/')}"`);
    expect(cmd(fake(true))).toMatch(/" --tool-use-id$/);
  });

  it("'hooks'는 듣는 곳이 있을 때만, 칸을 찾은 기록만", () => {
    const { s, raw } = fake();
    raw.leadPaneId = '%0';
    const file = raw.hookEventsFile as string;
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, `${line({ t: 1, event: 'PreToolUse', pane: '%2', sid: 'x', toolName: 'Read', toolUseId: 'toolu_1' })}\n${line({ t: 2, event: 'Stop' })}\n`);
    const got: unknown[] = [];
    s.on('hooks', (items: unknown) => got.push(items));
    (raw.pollHooks as () => void).call(s);
    expect(got).toEqual([[{ rec: expect.objectContaining({ event: 'PreToolUse', toolUseId: 'toolu_1' }), pane: '%2' }]]);
  });

  it('captureText: -p -J, 마지막 60줄, 실패·모르는 칸이면 null', async () => {
    const { s, raw } = fake();
    const cmds: string[] = [];
    raw.panes = new Map([['%1', {}]]);
    raw.cmd = async (c: string) => { cmds.push(c); return { ok: true, lines: Array.from({ length: 80 }, (_, i) => `L${i}`) }; };
    const text = await s.captureText('%1');
    expect(cmds).toEqual(['capture-pane -p -J -t %1']);
    expect(text?.split('\n')).toHaveLength(60);
    expect(text?.startsWith('L20\n')).toBe(true);
    expect(await s.captureText('%9')).toBeNull();
    expect(await s.captureText('%1; kill-server')).toBeNull();
    raw.cmd = async () => ({ ok: false, lines: ['timeout'] });
    expect(await s.captureText('%1')).toBeNull();
  });
});

describe('hookRecorder 기록 형식', () => {
  // 앱 out/을 건드리지 않게 임시 폴더로 따로 묶는다
  const js = join(tmp, 'rec', 'hookRecorder.cjs');
  buildSync({ entryPoints: [join(__dirname, '../../src/hook/hookRecorder.ts')], outfile: js, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' });
  const base = { hook_event_name: 'PreToolUse', session_id: 'sid-1', tool_name: 'Bash', tool_use_id: 'toolu_01X', tool_input: { command: 'secret' }, cwd: 'C:\\x' };
  const run = (flag: string[], extra: Record<string, unknown> = {}): Record<string, unknown> => {
    const out = join(tmp, 'rec', `ev-${flag.length}-${Object.keys(extra).length}.jsonl`);
    execFileSync(process.execPath, [js, out, ...flag], { input: JSON.stringify({ ...base, ...extra }), env: { ...process.env, TMUX_PANE: '%3' } });
    return JSON.parse(readFileSync(out, 'utf8').trim()) as Record<string, unknown>;
  };

  it('플래그 없으면 v1.0.5와 같은 필드(toolUseId 없음), 있으면 toolUseId·sub만 더한다. 입력·경로는 어느 쪽도 기록하지 않는다', () => {
    const v105 = ['t', 'event', 'sid', 'pane', 'toolName'];
    const plain = run([]);
    expect(Object.keys(plain)).toEqual(v105);
    expect(plain).toMatchObject({ event: 'PreToolUse', sid: 'sid-1', pane: '%3', toolName: 'Bash' });
    const withId = run(['--tool-use-id']);
    expect(Object.keys(withId)).toEqual([...v105, 'toolUseId', 'sub']);
    expect(withId.toolUseId).toBe('toolu_01X');
    expect(withId.sub).toBe(false);
    expect(JSON.stringify([plain, withId])).not.toMatch(/secret|C:/);
  }, 30000);

  it('sub: 입력에 문자열 agent_id가 있을 때만 true, ID 자체는 남기지 않는다. 플래그 없으면 sub도 없다', () => {
    const inSub = { agent_id: 'a1b2c3d4e5f6a7b8c', agent_type: 'general-purpose' };
    const withId = run(['--tool-use-id'], inSub);
    expect(withId).toMatchObject({ sub: true, agentType: 'general-purpose' });
    expect(JSON.stringify(withId)).not.toContain(inSub.agent_id);
    expect(run([], inSub)).not.toHaveProperty('sub');
    expect(run(['--tool-use-id'], { agent_id: 7 }).sub).toBe(false);
  }, 30000);
});

describe('v8-count (1.1.2 C1 측정, 임시)', () => {
  it('대화별로 세고, 리드 Stop 뒤 서브에이전트 도구 시작·놓친 기록 의심을 따로 센다. sid는 출력하지 않는다', () => {
    const f = join(tmp, 'v8.jsonl');
    const L = (t: number, event: string, sub: boolean | undefined, agentType?: string, toolName?: string): string =>
      JSON.stringify({ t, event, sid: 'sid-secret', agentType, toolName, sub });
    writeFileSync(f, [
      L(1, 'PreToolUse', false, 'ceo', 'Agent'),
      L(2, 'PreToolUse', true, 'general-purpose', 'Bash'),
      L(3, 'Stop', false, 'ceo'),
      L(4, 'PreToolUse', true, 'general-purpose', 'Bash'),
      L(5, 'PostToolUse', false, 'general-purpose', 'Bash'),
      L(6, 'UserPromptSubmit', false, 'ceo'),
      L(7, 'PreToolUse', true, 'general-purpose', 'Bash'),
      L(8, 'Stop', undefined, 'ceo'),
      '{broken',
    ].join('\n'));
    const out = execFileSync(process.execPath, [join(__dirname, '../../scripts/v8-count.mjs'), f], { encoding: 'utf8' });
    expect(out).toMatch(/run 1: .*8 records, lead type ceo/);
    expect(out).toContain('subagent tool starts (sub=true PreToolUse): 3');
    expect(out).toContain('before its next prompt/tool: 1');
    expect(out).toContain('type differs from lead): 1');
    expect(out).toContain('records without sub (probe off or older build): 1');
    expect(out).toContain('unreadable lines: 1');
    expect(out).not.toContain('sid-secret');
  });
});

describe('locateTranscript 경로 제한', () => {
  it('대화 ID 형식이 아니거나 projects 밖 폴더면 읽지 않는다', async () => {
    const home = join(tmp, 'loc', '.claude');
    mkdirSync(join(home, 'projects', 'p'), { recursive: true });
    mkdirSync(join(home, 'secret'), { recursive: true });
    const sid = '11111111-2222-3333-4444-555555555555';
    writeFileSync(join(home, 'secret', `${sid}.jsonl`), 'x\n');
    writeFileSync(join(home, 'projects', 'p', `${sid}.jsonl`), 'abc\n');
    setClaudeHomeForTest(home);
    expect(await locateTranscript('../../secret/x', null)).toBeNull();
    // preferDir가 projects 밖이면 그 폴더는 거부되고 projects 안에서만 찾는다
    expect(await locateTranscript(sid, '../secret')).toEqual({ dir: 'p', file: `${sid}.jsonl`, size: 4 });
    expect(await locateTranscript('99999999-2222-3333-4444-555555555555', 'p')).toBeNull();
  });
});

describe('ActivityFeed', () => {
  const SID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const setup = (name: string, extra: Partial<FeedDeps> = {}) => {
    const home = join(tmp, name, '.claude');
    const dir = join(home, 'projects', projectDirName(FOLDER));
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${SID}.jsonl`);
    writeFileSync(file, '');
    setClaudeHomeForTest(home);
    const sent: { evs: ActivityEvent[]; replay: boolean }[] = [];
    const st = { panes: ['%0', '%1'], alive: true };
    const deps: FeedDeps = { session: 's', folder: FOLDER, livePanes: () => st.panes, send: (evs, replay) => sent.push({ evs, replay }), alive: () => st.alive, now: () => T, ...extra };
    const feed = new ActivityFeed(deps);
    /** 칸마다 다른 대화 ID의 기록 파일(i번째 ID). */
    const sidFile = (i: number): { sid: string; file: string } => {
      const sid = `aaaaaaaa-bbbb-cccc-dddd-${String(i).padStart(12, '0')}`;
      return { sid, file: join(dir, `${sid}.jsonl`) };
    };
    return { feed, file, sent, st, sidFile };
  };
  const hook = (rec: Partial<HookRecord> & { event: string }, pane = '%1') => ({ rec: { t: T, sid: SID, ...rec }, pane });
  /** 보낸 묶음이 n개가 될 때까지(부하 중에도 시간 대신 결과로 기다림). */
  const sentN = (sent: unknown[], n: number, timeout = 5000) => vi.waitFor(() => expect(sent.length).toBeGreaterThanOrEqual(n), { timeout });

  it('구독 전에는 읽지도 보내지도 않고, 구독하면 hook+대화 기록을 시각 순 replay, 이후 새 줄은 live', async () => {
    const { feed, file, sent } = setup('f1');
    appendFileSync(file, `${asst('m1', [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'a.ts' } }])}\n`);
    feed.onHooks([hook({ t: T + 5, event: 'PreToolUse', toolName: 'Read' })]);
    expect(sent).toEqual([]);
    feed.subscribe(true);
    await sentN(sent, 1);
    expect(sent).toHaveLength(1);
    expect(sent[0].replay).toBe(true);
    expect(sent[0].evs.map((e) => [e.src, e.kind, e.pane])).toEqual([
      ['transcript', 'usage', '%1'], ['transcript', 'toolUse', '%1'], ['hook', 'PreToolUse', '%1'],
    ]);
    appendFileSync(file, `${user([{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'x' }])}\n{"type":"user","mess`);
    await feed.tick();
    await sentN(sent, 2);
    expect(sent[1]).toEqual({ replay: false, evs: [{ t: T, pane: '%1', src: 'transcript', kind: 'toolResult', toolUseId: 'toolu_1', ok: true }] });
    // 쓰는 도중의 줄은 끝날 때까지 기다린다
    appendFileSync(file, `age":{"content":"go"},"timestamp":"${TS}"}\n`);
    await feed.tick();
    await sentN(sent, 3);
    expect(sent[2].evs).toEqual([{ t: T, pane: '%1', src: 'transcript', kind: 'userPrompt', text: 'go' }]);
    feed.onHooks([hook({ t: T + 9, event: 'Stop' })]);
    expect(sent[3]).toEqual({ replay: false, evs: [{ t: T + 9, pane: '%1', src: 'hook', kind: 'Stop' }] });
    feed.dispose();
  });

  it('구독을 끄면 더 읽거나 보내지 않고, 다시 켜면 이어 읽고 replay', async () => {
    const { feed, file, sent } = setup('f2');
    feed.onHooks([hook({ event: 'SessionStart' })]);
    feed.subscribe(true);
    await sentN(sent, 1);
    feed.subscribe(false);
    expect(feed.subscribed).toBe(false);
    appendFileSync(file, `${user('later')}\n`);
    feed.onHooks([hook({ t: T + 3, event: 'Stop' })]);
    await feed.tick();
    expect(sent).toHaveLength(1);
    feed.subscribe(true);
    await sentN(sent, 2);
    expect(sent).toHaveLength(2);
    expect(sent[1].replay).toBe(true);
    expect(sent[1].evs.map((e) => e.kind)).toEqual(['SessionStart', 'userPrompt', 'Stop']);
    feed.dispose();
  });

  it('없는 칸의 대화 기록은 읽지 않고, 닫힌 탭이면 스스로 멈춘다', async () => {
    const { feed, file, sent, st } = setup('f3');
    appendFileSync(file, `${user('hello')}\n`);
    feed.onHooks([hook({ event: 'SessionStart' }, '%7')]);
    feed.subscribe(true);
    await sentN(sent, 1);
    // 이 탭에 없는 칸(%7)의 이벤트는 replay에도 없다
    expect(sent[0].evs).toEqual([]);
    feed.onHooks([hook({ t: T, event: 'PreToolUse' }, '%999'), hook({ t: T, event: 'Stop' }, '%1')]);
    expect(sent[1].evs.map((e) => [e.pane, e.kind])).toEqual([['%1', 'Stop']]);
    st.alive = false;
    await feed.tick();
    expect(feed.subscribed).toBe(false);
    expect((feed as unknown as { timer: unknown }).timer).toBeNull();
  });

  it('렌더러가 없어지거나 창이 닫히면 main이 모든 피드를 끈다(타이머 없음)', async () => {
    const { feed, sent } = setup('f10');
    feed.onHooks([hook({ event: 'SessionStart' })]);
    feed.subscribe(true);
    await sentN(sent, 1);
    expect((feed as unknown as { timer: unknown }).timer).not.toBeNull();
    feed.subscribe(false);
    expect((feed as unknown as { timer: unknown }).timer).toBeNull();
    // index.ts의 연결: 두 처리기 모두 stopActivity를 부르고, stopActivity는 모든 탭의 피드를 끈다
    // core.autocrlf 체크아웃(CRLF)에서도 맞게 줄 끝을 맞춘 뒤 비교
    const src = readFileSync(join(__dirname, '../../src/main/index.ts'), 'utf8').replace(/\r\n/g, '\n');
    expect(src).toMatch(/function stopActivity\(\): void \{\n\s+for \(const t of tabs\.values\(\)\) feeds\.get\(t\)\?\.subscribe\(false\);/);
    expect(src).toMatch(/'render-process-gone', \(_e, d\) => \{\n[^\n]*\n\s+stopActivity\(\);/);
    expect(src).toMatch(/win\.on\('closed', \(\) => \{\n\s+win = null;\n\s+stopActivity\(\);/);
  });

  it('처음에는 끝부분(256KB)만, 한 줄 256KB 넘는 줄은 건너뜀, 보관은 500개', async () => {
    const { feed, file, sent } = setup('f4');
    appendFileSync(file, `${user('old')}\n`);
    const filler = `${user('f'.repeat(1000))}\n`;
    appendFileSync(file, filler.repeat(Math.ceil(INITIAL_TAIL_BYTES / filler.length) + 5));
    appendFileSync(file, `${user('z'.repeat(300 * 1024))}\n${user('recent')}\n`);
    feed.onHooks([hook({ event: 'SessionStart' })]);
    feed.subscribe(true);
    await sentN(sent, 1);
    const texts = sent[0].evs.map((e) => e.text?.slice(0, 6));
    expect(texts).not.toContain('old');
    expect(texts).not.toContain('zzzzzz');
    expect(texts[texts.length - 1]).toBe('recent');
    feed.onHooks(Array.from({ length: RING_MAX + 50 }, (_, i) => hook({ t: T + 1000 + i, event: 'PreToolUse' })));
    feed.subscribe(true);
    await sentN(sent, 2);
    expect(sent[sent.length - 1].evs).toHaveLength(RING_MAX);
    feed.dispose();
  });

  it('밀린 양이 1MB를 넘으면 앞부분을 건너뛰고 줄 경계부터', async () => {
    const { feed, file, sent } = setup('f5');
    feed.onHooks([hook({ event: 'SessionStart' })]);
    feed.subscribe(true);
    await sentN(sent, 1);
    const filler = `${user('g'.repeat(2000))}\n`;
    appendFileSync(file, `${user('first')}\n${filler.repeat(600)}${user('last')}\n`);
    await feed.tick();
    await sentN(sent, 2);
    const live = sent[sent.length - 1].evs;
    expect(live.map((e) => e.text)).not.toContain('first');
    expect(live[live.length - 1].text).toBe('last');
    expect(live.length).toBeLessThan(601);
    feed.dispose();
  });

  it('보관 한도는 시각 기준: 여러 칸 꼬리가 한꺼번에 들어와도 최근 hook과 칸마다 최신 이벤트가 남는다', async () => {
    const { feed, sent, st, sidFile } = setup('f6');
    st.panes = ['%1', '%2', '%3'];
    for (let p = 1; p <= 3; p++) {
      const { sid, file } = sidFile(p);
      const lines = Array.from({ length: 250 }, (_, i) => line({ type: 'user', timestamp: new Date(T + i * 10 + p).toISOString(), message: { content: `p${p}-${i}` } }));
      writeFileSync(file, `${lines.join('\n')}\n`);
      feed.onHooks([{ rec: { t: T, event: 'SessionStart', sid }, pane: `%${p}` }]);
    }
    feed.onHooks([{ rec: { t: T + 9000, event: 'PermissionRequest', sid: sidFile(2).sid }, pane: '%2' }]);
    feed.subscribe(true);
    await sentN(sent, 1);
    const evs = sent[0].evs;
    expect(evs).toHaveLength(RING_MAX);
    expect(evs[evs.length - 1]).toMatchObject({ kind: 'PermissionRequest', pane: '%2' });
    for (let p = 1; p <= 3; p++) expect(evs.some((e) => e.text === `p${p}-249`)).toBe(true);
    feed.dispose();
  });

  it('tail은 보관·replay에서 칸마다 가장 새 text 하나에만, live 묶음은 새 text마다 싣고, 읽기 실패를 포함해 로그에는 남기지 않는다', async () => {
    const logs: string[] = [];
    const { feed, sent, st, sidFile } = setup('f9', { logger: (_l, msg) => logs.push(msg) });
    st.panes = ['%1', '%2'];
    const say = (id: string, text: string, dt: number): string =>
      line({ type: 'assistant', timestamp: new Date(T + dt).toISOString(), message: { id, role: 'assistant', content: [{ type: 'text', text }] } });
    const f1 = sidFile(1);
    const f2 = sidFile(2);
    writeFileSync(f1.file, `${say('a1', 'one?', 1)}\n${say('a2', 'two?', 2)}\n`);
    writeFileSync(f2.file, `${say('b1', 'other?', 1)}\n`);
    feed.onHooks([{ rec: { t: T, event: 'SessionStart', sid: f1.sid }, pane: '%1' }, { rec: { t: T, event: 'SessionStart', sid: f2.sid }, pane: '%2' }]);
    feed.subscribe(true);
    await sentN(sent, 1);
    const tails = (evs: ActivityEvent[]): [string, string | undefined][] => evs.filter((e) => e.kind === 'text').map((e) => [e.pane, e.tail]);
    expect(tails(sent[0].evs)).toEqual([['%1', undefined], ['%2', 'other?'], ['%1', 'two?']]);
    expect(sent[0].evs.find((e) => e.text === 'one?')).not.toHaveProperty('tail');
    // live: 한 번에 읽은 새 text는 모두 tail을 싣는다(보관에서 지워도 보낸 묶음은 그대로). 256KB 넘는 text 줄은 오늘처럼 건너뛴다(오류 없음)
    appendFileSync(f1.file, `${say('a0', `big ${'z'.repeat(300 * 1024)}`, 3)}\n${say('a3', 'three?', 4)}\n${say('a4', 'four?', 5)}\n`);
    await feed.tick();
    await sentN(sent, 2);
    expect(tails(sent[1].evs)).toEqual([['%1', 'three?'], ['%1', 'four?']]);
    // 늦게 들어온 더 오래된 text는 최신 tail을 밀어내지 않는다
    appendFileSync(f1.file, `${say('a5', 'late?', 0)}\n`);
    await feed.tick();
    await sentN(sent, 3);
    // 읽기 실패: 오류 메시지에 경로·본문이 있어도 로그에는 코드만. 실패 전에 해석한 이벤트는 보관된다
    appendFileSync(f1.file, `${say('a6', 'five?', 6)}\n`);
    io.readFail = Object.assign(new Error(`EIO: read ${f1.file} five? four?`), { code: 'EIO' });
    try {
      await feed.tick();
    } finally {
      io.readFail = null;
    }
    await sentN(sent, 4);
    expect(tails(sent[3].evs)).toEqual([['%1', 'five?']]);
    expect(logs).toContain('[s] activity transcript read failed for %1: EIO');
    feed.subscribe(true);
    await sentN(sent, 5);
    const replay = sent[4].evs.filter((e) => e.tail !== undefined);
    expect(replay.map((e) => [e.pane, e.tail])).toEqual([['%2', 'other?'], ['%1', 'five?']]);
    expect(sent[1].evs.map((e) => e.tail)).toEqual(['three?', 'four?']);
    expect(logs.length).toBeGreaterThan(2);
    for (const m of logs) expect(m).not.toMatch(/one\?|two\?|three\?|four\?|five\?|other\?|late\?|zzz|\.jsonl/);
    feed.dispose();
  });

  it('읽는 도중 구독을 꺼도 읽은 이벤트는 보관돼 다음 replay에 들어간다', async () => {
    const { feed, file, sent } = setup('f7');
    appendFileSync(file, `${user('during')}\n`);
    feed.onHooks([hook({ event: 'SessionStart' })]);
    feed.subscribe(true);
    feed.subscribe(false);
    await vi.waitFor(() => expect((feed as unknown as { busy: boolean }).busy).toBe(false));
    expect(sent).toEqual([]);
    feed.subscribe(true);
    await sentN(sent, 1);
    expect(sent[0].evs.map((e) => e.kind)).toEqual(['SessionStart', 'userPrompt']);
    feed.dispose();
  });

  it('대화 기록이 없으면 10초마다만 다시 찾고 로그는 한 번', async () => {
    const clock = { now: T };
    const logs: string[] = [];
    const { feed, sent, sidFile } = setup('f8', { now: () => clock.now, logger: (_l, m) => logs.push(m) });
    const { sid, file } = sidFile(8);
    feed.onHooks([{ rec: { t: T, event: 'SessionStart', sid }, pane: '%1' }]);
    feed.subscribe(true);
    await sentN(sent, 1);
    writeFileSync(file, `${user('found')}\n`);
    clock.now += 5000;
    await feed.tick();
    expect(sent.flatMap((b) => b.evs).some((e) => e.text === 'found')).toBe(false);
    clock.now += 5000;
    await feed.tick();
    await sentN(sent, 2);
    expect(sent[1].evs.map((e) => e.text)).toEqual(['found']);
    expect(logs.filter((m) => m.includes('missing'))).toHaveLength(1);
    // 로그에 경로·폴더 이름이 없다
    expect(logs.join('\n')).not.toMatch(/projects|work|proj|\\/);
    feed.dispose();
  });

  it('한 번에 읽는 대화 기록은 MAX_TAILS(32)개까지', async () => {
    const { feed, sent, st, sidFile } = setup('f9');
    st.panes = Array.from({ length: 33 }, (_, i) => `%${i + 10}`);
    for (let i = 0; i < 33; i++) {
      const { sid, file } = sidFile(100 + i);
      writeFileSync(file, `${user(`pane${i}`)}\n`);
      feed.onHooks([{ rec: { t: T, event: 'SessionStart', sid }, pane: `%${i + 10}` }]);
    }
    feed.subscribe(true);
    await sentN(sent, 1, 25000);
    expect(sent[0].evs.filter((e) => e.kind === 'userPrompt')).toHaveLength(MAX_TAILS);
    feed.dispose();
  }, 30000);
});

describe('ActivityHub(렌더러 구독 수명)', () => {
  const make = () => {
    const calls: [string, boolean][] = [];
    const hub = new ActivityHub((id, on) => calls.push([id, on]));
    return { hub, calls };
  };

  it('보이는 사무실 탭 + 구독자가 있을 때 그 탭만 켜고, 없으면 끈다', () => {
    const { hub, calls } = make();
    const offA = hub.add('A', () => undefined);
    hub.add('B', () => undefined);
    expect(calls).toEqual([]);
    hub.setOfficeTab('A');
    expect(calls).toEqual([['A', true]]);
    hub.setOfficeTab('B');
    expect(calls.slice(1)).toEqual([['A', false], ['B', true]]);
    hub.setOfficeTab(null);
    expect(calls.slice(3)).toEqual([['B', false]]);
    hub.setOfficeTab('A');
    offA();
    offA();
    expect(calls.slice(4)).toEqual([['A', true], ['A', false]]);
  });

  it('창이 안 보이면 끄고 다시 보이면 켠다, 같은 탭 구독자가 늘면 replay를 다시 요청', () => {
    const { hub, calls } = make();
    hub.add('A', () => undefined);
    hub.setOfficeTab('A');
    hub.setDocVisible(false);
    hub.setDocVisible(true);
    hub.add('A', () => undefined);
    expect(calls).toEqual([['A', true], ['A', false], ['A', true], ['A', true]]);
    hub.dispose();
    expect(calls[calls.length - 1]).toEqual(['A', false]);
  });

  it('켜 둔 탭의 묶음만 전달, 구독자 오류는 다른 구독자를 막지 않는다', () => {
    const { hub } = make();
    const got: [number, boolean][] = [];
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    hub.add('A', () => { throw new Error('boom'); });
    hub.add('A', (evs, replay) => got.push([evs.length, replay]));
    const ev: ActivityEvent = { t: 1, pane: '%1', src: 'hook', kind: 'Stop' };
    hub.deliver('A', [ev], false);
    hub.setOfficeTab('A');
    hub.deliver('B', [ev], true);
    hub.deliver('A', [ev, ev], true);
    expect(got).toEqual([[2, true]]);
    expect(err).toHaveBeenCalledTimes(1);
    err.mockRestore();
  });
});
