import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it, vi } from 'vitest';

import { flushLog, initLogger, log, slowIoNote } from '../../src/main/logger';

describe('log', () => {
  const dir = mkdtempSync(join(tmpdir(), 'log-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('masks the user folder in every line (\\, / and 8.3 forms, the projects folder name) and leaves other lines as they are', async () => {
    initLogger(dir);
    const home = homedir().replace(/[\\/]+$/, '');
    const parent = home.slice(0, home.search(/[\\/][^\\/]*$/));
    const encoded = home.replace(/[^A-Za-z0-9]/g, '-');
    log('warn', `read failed: ${home}\\a.json; ${home.replace(/\\/g, '/')}/b; ${parent}\\ABCDEF~1\\c; ${parent}\\SOMEON~1.ELS\\e; projects\\${encoded}-proj\\d.jsonl`);
    log('info', 'plain line D:\\work\\x');
    await flushLog();
    const lines = readFileSync(join(dir, 'app.log'), 'utf8').trimEnd().split('\n');
    expect(lines[0]).toMatch(/\[warn\] read failed: %USERPROFILE%\\a\.json; %USERPROFILE%\/b; %USERPROFILE%\\c; %USERPROFILE%\\e; projects\\%USERPROFILE%-proj\\d\.jsonl$/);
    expect(lines[1]).toMatch(/\[info\] plain line D:\\work\\x$/);
  });
});

describe('slow sync file I/O note', () => {
  const dir = mkdtempSync(join(tmpdir(), 'slow-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('warns only above 1 s, with the file kind and size; the app log warning rides on the next line', async () => {
    expect(slowIoNote('hook events', 1000, 5)).toBeNull();
    expect(slowIoNote('hook events', 1001, 5)).toBe('slow sync file I/O: hook events took 1001 ms (file 5 bytes)');
    expect(slowIoNote('hook events', 1001, 5, 'async')).toBe('slow async file I/O: hook events took 1001 ms (file 5 bytes)');
    initLogger(dir);
    const now = vi.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValueOnce(1500);
    log('info', 'first');
    await flushLog();
    now.mockRestore();
    const file = join(dir, 'app.log');
    // 마지막 느린 쓰기의 경고도 flushLog가 쓴다(진단 내보내기에 들어가게). 경고만 쓴 묶음은 다시 재지 않아 한 줄뿐
    expect(readFileSync(file, 'utf8').match(/slow async file I\/O: app log took 1500 ms/g)).toHaveLength(1);
    log('info', 'second');
    await flushLog();
    const lines = readFileSync(file, 'utf8').trimEnd().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[1]).toMatch(/\[warn\] slow async file I\/O: app log took 1500 ms \(file 0 bytes\)$/);
    expect(lines[2]).toMatch(/\[info\] second$/);
  });
});
