import { appendFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { findLeadSessionId, findTeamConfig, leadSessionPids, readTeamConfig, resolveSafe, scanTranscriptTeam, setClaudeHomeForTest } from '../../src/main/claudeHome';
import { applyHookRecord, emptyHookState, parseHookLine } from '../../src/main/teams/hookState';
import { colorFor, hashColor, LEAD_COLOR, leadNameFromCommand, matchesLeadTmux, PALETTE, resolveLabels, sanitizeConfig, teamNameFor, textColorFor } from '../../src/main/teams/paneMapper';

const RAW_CONFIG = {
  name: 'session-2bff0bfd',
  leadSessionId: '2bff0bfd-c982-4f75-9486-8d9160530bd2',
  members: [
    { name: 'team-lead', agentType: 'team-lead', tmuxPaneId: 'leader', backendType: 'in-process', prompt: 'secret body' },
    { name: 'pm', agentType: 'pm', tmuxPaneId: '%5', color: 'yellow', backendType: 'tmux', prompt: 'body' },
    { name: 'dev-tagfinder', agentType: 'developer', tmuxPaneId: '', color: 'red' },
    { bogus: true },
    null,
  ],
};

describe('sanitizeConfig', () => {
  it('keeps only needed fields and tolerates garbage', () => {
    const c = sanitizeConfig(RAW_CONFIG);
    expect(c.members).toHaveLength(3);
    expect(c.members[0].isLead).toBe(true);
    expect(JSON.stringify(c)).not.toContain('secret body');
    expect(sanitizeConfig(null).members).toEqual([]);
    expect(sanitizeConfig({ members: 'x' }).members).toEqual([]);
  });
});

describe('colors and names', () => {
  it('uses the fixed palette for named colors, hex as-is, else FNV-1a % 10', () => {
    expect(PALETTE).toHaveLength(10);
    expect(colorFor('pm', 'yellow')).toBe('#F1C232');
    expect(colorFor('pm', 'RED')).toBe('#E06666');
    expect(colorFor('pm', '#123abc')).toBe('#123ABC');
    expect(PALETTE).toContain(hashColor('anything'));
    expect(colorFor('qa', undefined)).toBe(hashColor('qa'));
    expect(hashColor('qa')).toBe(hashColor('qa'));
    expect(colorFor('x', 'nonsense')).toBe(hashColor('x'));
  });
  it('picks label text color by luminance (0.179)', () => {
    for (const c of PALETTE) expect(textColorFor(c)).toBe('#1F2328');
    expect(textColorFor('#123ABC')).toBe('#FFFFFF');
    expect(textColorFor('#FFFFFF')).toBe('#1F2328');
    expect(textColorFor('bad')).toBe('#1F2328');
  });
  it('extracts the --agent name', () => {
    expect(leadNameFromCommand('claude --agent ceo')).toBe('ceo');
    expect(leadNameFromCommand('claude --agent=lead2 -r abc')).toBe('lead2');
    expect(leadNameFromCommand("claude --agent 'my lead'")).toBe('my lead');
    expect(leadNameFromCommand('claude')).toBe('claude'); // Claude만 탭(탭 바 ▾ 메뉴)의 카드 이름
    expect(leadNameFromCommand('claude --model opus')).toBe('lead');
  });
  it('matches lead tmux field and team name', () => {
    expect(matchesLeadTmux('ctd-a-1:@1.%1', 'ctd-a-1', '%1')).toBe(true);
    expect(matchesLeadTmux('ctd-a-1:@1.%12', 'ctd-a-1', '%1')).toBe(false);
    expect(matchesLeadTmux('ctd-a-10:@1.%1', 'ctd-a-1', '%1')).toBe(false);
    expect(matchesLeadTmux(undefined, 'ctd-a-1', null)).toBe(false);
    expect(teamNameFor('2bff0bfd-c982')).toBe('session-2bff0bfd');
    expect(teamNameFor('x')).toBeNull();
  });
});

describe('resolveLabels', () => {
  const config = sanitizeConfig(RAW_CONFIG);
  it('maps lead, config panes, hook hints, cache, fallback', () => {
    const { labels, cache } = resolveLabels({
      panes: ['%1', '%5', '%6', '%7', '%8'], leadPaneId: '%1', leadName: 'ceo', config,
      cache: { '%7': { name: 'qa', color: '#000000', textColor: '#FFFFFF', isLead: false, source: 'config' } },
      hints: { '%6': { agentType: 'developer' } },
    });
    expect(LEAD_COLOR).toBe('#CF222E');
    expect(labels['%1']).toMatchObject({ name: 'ceo', color: LEAD_COLOR, isLead: true, source: 'lead' });
    expect(labels['%5']).toMatchObject({ name: 'pm', source: 'config', color: '#F1C232', textColor: '#1F2328' });
    expect(labels['%6']).toMatchObject({ name: 'dev-tagfinder', source: 'hook' });
    expect(labels['%7']).toMatchObject({ name: 'qa', source: 'cache' });
    expect(labels['%8']).toMatchObject({ name: '%8', source: 'fallback', color: 'transparent' });
    expect(Object.keys(cache).sort()).toEqual(['%1', '%5', '%6', '%7']);
  });
  it('keeps names from cache after the config is deleted', () => {
    const first = resolveLabels({ panes: ['%5'], leadPaneId: '%1', leadName: 'ceo', config, cache: {}, hints: {} });
    const after = resolveLabels({ panes: ['%5'], leadPaneId: '%1', leadName: 'ceo', config: null, cache: first.cache, hints: {} });
    expect(after.labels['%5']).toMatchObject({ name: 'pm', source: 'cache' });
  });
  it('does not guess when agentType is ambiguous', () => {
    const cfg = sanitizeConfig({ members: [{ name: 'd1', agentType: 'developer', tmuxPaneId: '' }, { name: 'd2', agentType: 'developer', tmuxPaneId: '' }] });
    const { labels } = resolveLabels({ panes: ['%3'], leadPaneId: '%1', leadName: 'ceo', config: cfg, cache: {}, hints: { '%3': { agentType: 'developer' } } });
    expect(labels['%3'].source).toBe('fallback');
  });
});

describe('hookState', () => {
  it('marks approval waiting from PermissionRequest / permission_prompt and clears on progress', () => {
    const st = emptyHookState();
    expect(applyHookRecord(st, { t: 1, event: 'SessionStart', sid: 's-lead', agentType: 'ceo' }, '%1', 'ceo')).toBe('%1');
    expect(applyHookRecord(st, { t: 2, event: 'PermissionRequest', sid: 's-lead', toolName: 'Bash' }, '%1', 'ceo')).toBe('%1');
    expect(st.waiting['%1']).toBe(2);
    applyHookRecord(st, { t: 3, event: 'PostToolUse', sid: 's-lead' }, '%1', 'ceo');
    expect(st.waiting['%1']).toBeUndefined();
    applyHookRecord(st, { t: 4, event: 'Notification', pane: '%5', sid: 's-pm', agentType: 'pm', notificationType: 'permission_prompt' }, '%1', 'ceo');
    expect(st.waiting['%5']).toBe(4);
    expect(st.hints['%5']).toEqual({ agentType: 'pm', teammateName: undefined });
    applyHookRecord(st, { t: 5, event: 'Notification', sid: 's-pm', notificationType: 'idle_prompt' }, '%1', 'ceo');
    expect(st.waiting['%5']).toBeUndefined();
  });
  it('keeps the wait start for follow-up records of the same wait; a wait after a clear gets a new start', () => {
    const st = emptyHookState();
    applyHookRecord(st, { t: 2, event: 'PermissionRequest', pane: '%5' }, '%1', 'ceo');
    applyHookRecord(st, { t: 3, event: 'Notification', pane: '%5', notificationType: 'permission_prompt' }, '%1', 'ceo');
    expect(st.waiting['%5']).toBe(2);
    applyHookRecord(st, { t: 4, event: 'PostToolUse', pane: '%5' }, '%1', 'ceo');
    applyHookRecord(st, { t: 5, event: 'PermissionRequest', pane: '%5' }, '%1', 'ceo');
    expect(st.waiting['%5']).toBe(5);
  });
  it('records the last turn end (Stop / StopFailure) per pane and keeps it', () => {
    const st = emptyHookState();
    applyHookRecord(st, { t: 10, event: 'Stop', pane: '%1' }, '%1', 'ceo');
    expect(st.done['%1']).toBe(10);
    applyHookRecord(st, { t: 20, event: 'UserPromptSubmit', pane: '%1' }, '%1', 'ceo');
    expect(st.done['%1']).toBe(10);
    applyHookRecord(st, { t: 30, event: 'StopFailure', pane: '%3' }, '%1', 'ceo');
    expect(st.done['%3']).toBe(30);
    // 늦게 도착한 오래된 기록이 값을 되돌리지 않음
    applyHookRecord(st, { t: 5, event: 'Stop', pane: '%1' }, '%1', 'ceo');
    expect(st.done['%1']).toBe(10);
  });
  it('a sub record keeps the pane hint but still applies waiting', () => {
    const st = emptyHookState();
    applyHookRecord(st, { t: 1, event: 'SessionStart', pane: '%5', sid: 's-dev', agentType: 'developer', teammateName: 'dev' }, '%1', 'ceo');
    applyHookRecord(st, { t: 2, event: 'PermissionRequest', pane: '%5', agentType: 'Explore', sub: true }, '%1', 'ceo');
    expect(st.hints['%5']).toEqual({ agentType: 'developer', teammateName: 'dev' });
    expect(st.waiting['%5']).toBe(2);
  });
  it('a first-ever sub record maps pane and sid but writes no hint until a non-sub record', () => {
    const st = emptyHookState();
    expect(applyHookRecord(st, { t: 1, event: 'PreToolUse', pane: '%5', sid: 's-x', agentType: 'Explore', sub: true }, '%1', 'ceo')).toBe('%5');
    expect(st.sidToPane['s-x']).toBe('%5');
    expect(st.hints['%5']).toBeUndefined();
    applyHookRecord(st, { t: 2, event: 'PreToolUse', pane: '%5', sid: 's-x', agentType: 'developer' }, '%1', 'ceo');
    expect(st.hints['%5']).toEqual({ agentType: 'developer', teammateName: undefined });
  });
  it('sub and non-sub records clear waiting and set done identically', () => {
    for (const sub of [undefined, true] as const) {
      const st = emptyHookState();
      const extra = sub ? { sub } : {};
      applyHookRecord(st, { t: 1, event: 'PermissionRequest', pane: '%5' }, '%1', 'ceo');
      applyHookRecord(st, { t: 2, event: 'PostToolUse', pane: '%5', ...extra }, '%1', 'ceo');
      expect(st.waiting['%5']).toBeUndefined();
      applyHookRecord(st, { t: 3, event: 'Stop', pane: '%5', ...extra }, '%1', 'ceo');
      applyHookRecord(st, { t: 2, event: 'StopFailure', pane: '%5', ...extra }, '%1', 'ceo');
      expect(st.done['%5']).toBe(3);
    }
  });
  it('counts tools in flight per pane: each end event closes one, a turn end closes all', () => {
    const st = emptyHookState();
    const ev = (event: string, pane = '%1') => applyHookRecord(st, { t: 1, event, pane }, '%1', 'ceo');
    ev('PreToolUse'); ev('PreToolUse'); ev('PreToolUse', '%5');
    ev('PostToolUse');
    expect(st.inTool).toEqual({ '%1': 1, '%5': 1 });
    ev('PermissionDenied'); ev('PostToolUseFailure');
    expect(st.inTool['%1']).toBeUndefined();
    ev('PreToolUse'); ev('Stop');
    expect(st.inTool['%1']).toBeUndefined();
    expect(st.inTool['%5']).toBe(1);
  });
  it('returns null for events that cannot be mapped', () => {
    expect(applyHookRecord(emptyHookState(), { t: 1, event: 'Stop', sid: 'zzz', agentType: 'qa' }, '%1', 'ceo')).toBeNull();
  });
  it('parses lines defensively', () => {
    expect(parseHookLine('{"t":1,"event":"Stop","pane":"%2"}')).toMatchObject({ event: 'Stop', pane: '%2' });
    expect(parseHookLine('{"t":"x","event":"Stop"}')).toBeNull();
    expect(parseHookLine('{broken')).toBeNull();
  });
});

describe('claudeHome (read-only layer)', () => {
  let dir = '';
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'ctd-home-'));
    mkdirSync(join(dir, 'sessions'));
    mkdirSync(join(dir, 'teams', 'session-2bff0bfd'), { recursive: true });
    writeFileSync(join(dir, 'sessions', '111.json'), JSON.stringify({ sessionId: 'aaaa1111-x', tmux: 'other:@1.%1', updatedAt: 5 }));
    writeFileSync(join(dir, 'sessions', '222.json'), JSON.stringify({ sessionId: '2bff0bfd-c982', tmux: 'ctd-x-abc123:@1.%1', updatedAt: 9 }));
    writeFileSync(join(dir, 'sessions', '222.deadbeef.key'), 'SECRET');
    writeFileSync(join(dir, 'sessions', '333.json'), '{truncated');
    // 리드 칸 환경을 물려받은 SDK 관찰자: 더 최근이어도 리드가 아니다
    writeFileSync(join(dir, 'sessions', '444.json'), JSON.stringify({ sessionId: 'cccc3333-obs', tmux: 'ctd-x-abc123:@1.%1', updatedAt: 99, entrypoint: 'sdk-cli' }));
    writeFileSync(join(dir, 'sessions', '555.json'), JSON.stringify({ sessionId: 'dddd4444-cli', tmux: 'ctd-y-abc123:@1.%1', updatedAt: 1, entrypoint: 'cli' }));
    // 같은 세션의 다른 칸(%11): '.%1'로 끝나지 않으므로 리드가 아니다
    writeFileSync(join(dir, 'sessions', '666.json'), JSON.stringify({ sessionId: 'ffff6666-mate', tmux: 'ctd-x-abc123:@2.%11', updatedAt: 100, entrypoint: 'cli' }));
    writeFileSync(join(dir, 'teams', 'session-2bff0bfd', 'config.json'), JSON.stringify(RAW_CONFIG));
    setClaudeHomeForTest(dir);
  });
  afterAll(() => {
    setClaudeHomeForTest(null);
    rmSync(dir, { recursive: true, force: true });
  });
  it('refuses secrets and paths outside the root', () => {
    expect(() => resolveSafe('.credentials.json')).toThrow(/secret/);
    expect(() => resolveSafe('sessions', '222.deadbeef.key')).toThrow(/secret/);
    expect(() => resolveSafe('..', 'x')).toThrow(/outside/);
    expect(resolveSafe('teams', 'a', 'config.json')).toContain('config.json');
  });
  it('finds the lead session by tmux field and reads the team config', async () => {
    expect(await findLeadSessionId('ctd-x-abc123', '%1')).toBe('2bff0bfd-c982');
    expect(await findLeadSessionId('ctd-none', '%1')).toBeNull();
    const cfg = await readTeamConfig('session-2bff0bfd');
    expect(cfg?.members.map((m) => m.name)).toEqual(['team-lead', 'pm', 'dev-tagfinder']);
    expect(await readTeamConfig('../escape')).toBeNull();
    expect(await readTeamConfig('session-missing')).toBeNull();
  });
  it('accepts only CLI sessions as the lead (SDK observers on the lead pane are skipped)', async () => {
    expect(await findLeadSessionId('ctd-x-abc123', '%1')).toBe('2bff0bfd-c982');
    expect(await findLeadSessionId('ctd-y-abc123', '%1')).toBe('dddd4444-cli');
  });
  it('lists lead-pane CLI pids only (not other entrypoints, pane %11 or other sessions)', async () => {
    expect(await leadSessionPids('ctd-x-abc123', '%1')).toEqual([222]);
    expect(await leadSessionPids('ctd-x-abc123', '%11')).toEqual([666]);
    expect(await leadSessionPids('ctd-none', '%1')).toEqual([]);
  });
  it('finds the team config under an earlier lead session id after the id changed', async () => {
    expect((await findTeamConfig(['2bff0bfd-c982', 'eeee5555-new']))?.name).toBe('session-2bff0bfd');
    expect((await findTeamConfig(['2bff0bfd-c982']))?.config.members.map((m) => m.name)).toEqual(['team-lead', 'pm', 'dev-tagfinder']);
    expect(await findTeamConfig(['eeee5555-new', 'x'])).toBeNull();
    expect(await findTeamConfig([])).toBeNull();
  });
  it('reads the team name from the lead transcript when the creator id is not in the lead id history', async () => {
    // 리드 ID 이력(appendLeadId 50개)에 팀을 만든 ID가 없어도 기록의 toolUseResult.team_name으로 찾는다
    const sid = '1550642e-f26e-40b0-8e48-f1b506e3b5cc';
    mkdirSync(join(dir, 'projects', 'D--work'), { recursive: true });
    const file = join(dir, 'projects', 'D--work', `${sid}.jsonl`);
    writeFileSync(file, [
      JSON.stringify({ type: 'system', tools: { team_name: { description: 'Deprecated; ignored.', type: 'string' } } }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', input: { name: 'dev', team_name: 'ignored-input' } }] } }),
      JSON.stringify({ type: 'user', toolUseResult: { name: 'dev', color: 'blue', team_name: 'session-2bff0bfd' } }),
      JSON.stringify({ type: 'user', toolUseResult: { team_name: '../escape' } }),
      '{"type":"user","toolUseResult":{"team_name":"session-partial"',
    ].join('\n'));
    expect(await findTeamConfig(['eeee5555-new', sid])).toBeNull();
    const first = await scanTranscriptTeam(sid, null);
    expect(first).toMatchObject({ dir: 'D--work', name: 'session-2bff0bfd' });
    expect(await readTeamConfig(first?.name ?? '')).not.toBeNull();
    // 쓰는 도중의 마지막 줄은 다음 호출에서 이어 읽는다
    appendFileSync(file, '}}\n');
    expect(await scanTranscriptTeam(sid, first)).toMatchObject({ name: 'session-partial' });
    expect(await scanTranscriptTeam('2bff0bfd-c982', null)).toBeNull();
    // 처음 읽기는 파일 전체: 끝에서 2MB보다 앞에 있는 팀 이름도 찾는다(긴 줄은 잘려 건너뛰어도 다음 줄은 읽는다)
    const big = 'aaaaaaaa-0000-4000-8000-000000000001';
    writeFileSync(join(dir, 'projects', 'D--work', `${big}.jsonl`), [
      JSON.stringify({ type: 'user', toolUseResult: { team_name: 'session-far-back' } }),
      JSON.stringify({ type: 'user', pad: 'x'.repeat(3 * 1024 * 1024) }),
      JSON.stringify({ type: 'assistant', message: { content: 'no team here' } }),
      '',
    ].join('\n'));
    expect(await scanTranscriptTeam(big, null)).toMatchObject({ name: 'session-far-back' });
    expect(await scanTranscriptTeam('00000000-0000-0000-0000-000000000000', null)).toBeNull();
  });
});
