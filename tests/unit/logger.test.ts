import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it, vi } from 'vitest';

import { initLogger, log, slowIoNote } from '../../src/main/logger';

describe('log', () => {
  const dir = mkdtempSync(join(tmpdir(), 'log-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('masks the user folder in every line (\\, / and 8.3 forms, the projects folder name) and leaves other lines as they are', () => {
    initLogger(dir);
    const home = homedir().replace(/[\\/]+$/, '');
    const parent = home.slice(0, home.search(/[\\/][^\\/]*$/));
    const encoded = home.replace(/[^A-Za-z0-9]/g, '-');
    log('warn', `read failed: ${home}\\a.json; ${home.replace(/\\/g, '/')}/b; ${parent}\\ABCDEF~1\\c; ${parent}\\SOMEON~1.ELS\\e; projects\\${encoded}-proj\\d.jsonl`);
    log('info', 'plain line D:\\work\\x');
    const lines = readFileSync(join(dir, 'app.log'), 'utf8').trimEnd().split('\n');
    expect(lines[0]).toMatch(/\[warn\] read failed: %USERPROFILE%\\a\.json; %USERPROFILE%\/b; %USERPROFILE%\\c; %USERPROFILE%\\e; projects\\%USERPROFILE%-proj\\d\.jsonl$/);
    expect(lines[1]).toMatch(/\[info\] plain line D:\\work\\x$/);
  });
});

describe('slow sync file I/O note', () => {
  const dir = mkdtempSync(join(tmpdir(), 'slow-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('warns only above 1 s, with the file kind and size; the app log warning rides on the next line', () => {
    expect(slowIoNote('hook events', 1000, 5)).toBeNull();
    expect(slowIoNote('hook events', 1001, 5)).toBe('slow sync file I/O: hook events took 1001 ms (file 5 bytes)');
    initLogger(dir);
    const now = vi.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValueOnce(1500);
    log('info', 'first');
    now.mockRestore();
    const file = join(dir, 'app.log');
    expect(readFileSync(file, 'utf8')).not.toMatch(/slow/); // 같은 호출에서 두 번째로 쓰지 않는다
    log('info', 'second');
    const lines = readFileSync(file, 'utf8').trimEnd().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[1]).toMatch(/\[warn\] slow sync file I\/O: app log took 1500 ms \(file 0 bytes\)$/);
    expect(lines[2]).toMatch(/\[info\] second$/);
  });
});
