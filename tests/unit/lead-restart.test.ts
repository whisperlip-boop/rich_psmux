// 다시 시작 칩: 리드 칸이 살아 있는 채 Claude Code만 끝나 셸로 돌아왔을 때만 표시, 눌렀을 때만 같은 칸·폴더에서 리드 명령(-r) 실행.

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { inputToCommands } from '../../src/main/controlMode/quote';
import { TabSession, type SessionOptions } from '../../src/main/psmux/sessionManager';
import { applyHookRecord, type HookState } from '../../src/main/teams/hookState';

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
/** 칩을 눌렀을 때 리드 칸에 입력돼야 하는 명령: 탭 폴더로 이동(실패하면 멈춤) + 리드 명령을 한 줄로. */
const expected = (lead: string): string[] => inputToCommands('%0', `Set-Location -LiteralPath 'D:\\work dir' -ErrorAction Stop; ${lead}`);

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

/** 연결 없이 칸 목록·입력만 흉내 낸 세션(private 필드는 테스트에서만 직접 맞춘다). */
function fake(o: Partial<SessionOptions> = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'lr-'));
  dirs.push(dataDir);
  const s = new TabSession({ psmux: 'psmux', folder: 'D:\\work dir', leadCommand: 'claude --agent ceo', dataDir, hookCommand: null, ...o });
  const raw = s as unknown as Record<string, unknown>;
  const sent: string[] = [];
  raw.leadPaneId = '%0';
  raw.runCommands = async (cmds: string[]) => { sent.push(...cmds); return true; };
  // 누른 시점 확인(display-message)은 칸의 지금 프로그램을 돌려준다. now로 폴링 값과 다르게 둘 수 있다
  const pane = { now: '', claude: false };
  raw.cmd = async () => ({ ok: true, lines: [pane.now] });
  // 리드 칸 Claude Code 프로세스 생존(sessions/<pid>.json) 대신
  raw.leadClaudeAlive = async () => pane.claude;
  // 리드가 다시 돌면 리드 ID를 바로 다시 확인한다(1.1.9). 실제 ~/.claude를 읽지 않게 막는다(lead-ctx.test.ts가 따로 확인)
  raw.pollTeam = async () => undefined;
  const run = async (command: string): Promise<boolean> => {
    pane.now = command;
    raw.panes = new Map([['%0', { paneId: '%0', windowId: '@0', width: 80, height: 24, dead: false, windowPanes: 1, command }]]);
    await (raw.trackLeadExit as () => Promise<void>).call(s);
    return s.state().leadExited;
  };
  return { s, raw, sent, run, pane };
}

describe('다시 시작 칩(리드 프로그램 종료)', () => {
  it('프로그램을 본 뒤 셸로 돌아오면 표시, 다시 프로그램이면 내림', async () => {
    const { run } = fake();
    expect(await run('pwsh')).toBe(false); // 리드 실행 전 셸
    expect(await run('claude')).toBe(false);
    expect(await run('')).toBe(false); // 모르는 값은 상태를 바꾸지 않는다
    expect(await run('pwsh')).toBe(true);
    expect(await run('node')).toBe(false); // 사용자가 셸에서 직접 다시 실행
  });

  it('프로그램을 보기 전에는 셸이 오래 보여도 표시하지 않는다(늦게 뜨는 Claude에 두 번 실행 방지)', async () => {
    const { run } = fake();
    expect(await run('pwsh')).toBe(false);
    expect(await run('pwsh')).toBe(false);
  });

  it('로그인 탭에는 표시하지 않는다', async () => {
    const { run } = fake({ purpose: 'login' });
    await run('claude');
    expect(await run('pwsh')).toBe(false);
  });

  it('리드 칸 Claude Code가 살아 있으면 hook·도구가 띄운 pwsh가 보여도 표시하지 않고, Restart도 입력하지 않는다', async () => {
    const { s, sent, run, pane } = fake();
    await run('claude');
    pane.claude = true; // PreToolUse hook이 pwsh로 도는 중
    expect(await run('pwsh')).toBe(false);
    pane.claude = false; // Claude Code 종료
    expect(await run('pwsh')).toBe(true);
    pane.claude = true; // 폴링 사이에 같은 칸에서 Claude가 다시 뜸(아직 hook pwsh가 보임)
    expect(await s.restartLead(false, null)).toBe(false);
    expect(sent).toEqual([]);
  });

  it('리드 칸 도구 실행 중(PreToolUse 뒤 끝 이벤트 전)에는 세션 파일 조회가 실패해도 표시하지 않는다(1.1.2 오탐)', async () => {
    const { raw, run } = fake();
    const hook = (event: string) => applyHookRecord(raw.hook as HookState, { t: Date.now(), event, pane: '%0' }, '%0', 'ceo');
    await run('claude');
    hook('PreToolUse');
    expect(await run('pwsh')).toBe(false); // 조회 false(pane.claude=false)라도 도구가 띄운 pwsh
    raw.leadPids = [process.pid]; // 마지막으로 찾은 리드 pid가 살아 있음
    expect(await run('pwsh')).toBe(false);
    raw.leadPids = [0x7ffffff0]; // 마지막으로 찾은 리드 pid가 죽음 = 도구 도중 비정상 종료
    expect(await run('pwsh')).toBe(true);
  });

  it('도구가 끝난 뒤(진행 중인 도구 없음) 조회가 false면 그대로 종료로 표시한다', async () => {
    const { raw, run } = fake();
    const hook = (event: string) => applyHookRecord(raw.hook as HookState, { t: Date.now(), event, pane: '%0' }, '%0', 'ceo');
    await run('claude');
    hook('PreToolUse');
    hook('PostToolUse');
    expect(await run('pwsh')).toBe(true);
  });

  it('생존 확인을 기다리는 사이 Restart를 눌러도 끝난 확인이 칩을 되살리지 않는다', async () => {
    const { s, raw, sent, run } = fake();
    await run('claude');
    await run('pwsh');
    let release: (v: boolean) => void = () => {};
    raw.leadClaudeAlive = () => new Promise<boolean>((r) => { release = r; });
    const polling = run('pwsh'); // 폴링이 세션 파일을 읽는 중
    raw.leadClaudeAlive = async () => false;
    expect(await s.restartLead(false, null)).toBe(true);
    release(false);
    expect(await polling).toBe(false);
    expect(sent).toEqual(expected('claude --agent ceo'));
  });

  it('Restart는 탭 폴더로 이동 후 -r 없이, 두 번 눌러도 한 번만', async () => {
    const { s, sent, run } = fake();
    await run('claude');
    await run('pwsh');
    expect(await s.restartLead(false, null)).toBe(true);
    expect(s.state().leadExited).toBe(false);
    expect(await s.restartLead(false, null)).toBe(false);
    expect(sent).toEqual(expected('claude --agent ceo'));
    // 다시 시작 직후 폴링이 아직 셸을 봐도 칩을 되살리지 않는다
    expect(await run('pwsh')).toBe(false);
  });

  it('누른 시점에 칸에서 프로그램이 돌고 있으면 입력하지 않고 칩만 내린다', async () => {
    const { s, sent, run, pane } = fake();
    await run('claude');
    await run('pwsh');
    pane.now = 'claude'; // 폴링 사이에 사용자가 직접 claude 실행
    expect(await s.restartLead(false, null)).toBe(false);
    expect(sent).toEqual([]);
    expect(s.state().leadExited).toBe(false);
    expect(await run('claude')).toBe(false);
    expect(await run('pwsh')).toBe(true); // 그 claude가 끝나면 다시 표시
  });

  it('Resume은 마지막 리드 대화 ID로 -r, ID를 모르면 -r만(대화 선택)', async () => {
    const a = fake();
    a.raw.leadSessionId = ID;
    await a.run('claude');
    await a.run('pwsh');
    await a.s.restartLead(true, null);
    expect(a.sent).toEqual(expected(`claude --agent ceo -r ${ID}`));

    const b = fake();
    b.raw.leadSessionId = 'bad; rm -rf'; // 형식이 틀린 ID는 명령에 넣지 않는다
    await b.run('claude');
    await b.run('pwsh');
    await b.s.restartLead(true, null);
    expect(b.sent).toEqual(expected('claude --agent ceo -r'));
  });

  it('입력이 실패하면 false, 칸이 셸이면 다음 폴링에서 칩이 다시 뜬다', async () => {
    const { s, raw, run } = fake();
    await run('claude');
    await run('pwsh');
    raw.runCommands = async () => false;
    expect(await s.restartLead(false, null)).toBe(false);
    expect(s.state().leadExited).toBe(false);
    expect(await run('pwsh')).toBe(true);
  });

  it('기존 세션에 붙은 탭: 누를 때 받은 statusLine과 hook을 --settings에 넣는다', async () => {
    const { s, raw, sent, run } = fake({ attachName: 'ctd-x-000001', hookCommand: '"node" "hook.js"' });
    expect(await run('pwsh')).toBe(true); // 붙은 세션은 리드를 이미 실행한 것으로 본다
    expect(await s.restartLead(false, '"node" "statusLine.js" "u.json"')).toBe(true);
    const file = raw.hookSettingsFile as string;
    expect(sent).toEqual(expected(`claude --agent ceo --settings '${file}'`));
    const json = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    // 1.1.9: 리드만 컨텍스트를 기록하게 ctx 파일과 리드 칸 번호(숫자만)를 붙인다
    const ctx = (raw.ctxFile as string).replace(/\\/g, '/');
    expect(ctx.endsWith('/hooks/ctd-x-000001.ctx.json')).toBe(true);
    expect(json.statusLine).toEqual({ type: 'command', command: `"node" "statusLine.js" "u.json" "${ctx}" 0` });
    expect(json.hooks).toBeTruthy();
  });

  it('새 리드 실행(launchLead)도 statusLine 명령에 ctx 파일과 리드 칸 번호를 붙인다', async () => {
    const { s, raw, sent } = fake({ statusLineCommand: '"node" "statusLine.js" "u.json"' });
    await (raw.launchLead as () => Promise<void>).call(s);
    const file = raw.hookSettingsFile as string;
    expect(sent).toEqual(inputToCommands('%0', `claude --agent ceo --settings '${file}'`));
    const json = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    const ctx = (raw.ctxFile as string).replace(/\\/g, '/');
    expect(json.statusLine).toEqual({ type: 'command', command: `"node" "statusLine.js" "u.json" "${ctx}" 0` });
  });

  it('기존 세션에 붙은 탭도 설정한 셸(pwsh 외 이름)을 셸로 본다', async () => {
    expect(await fake({ attachName: 'ctd-x-000001', shell: 'C:/tools/nu.exe' }).run('nu')).toBe(true);
    expect(await fake({ attachName: 'ctd-x-000001' }).run('nu')).toBe(false);
  });
});
