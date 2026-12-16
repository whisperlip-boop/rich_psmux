import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { initLogger, log } from '../../src/main/logger';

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
