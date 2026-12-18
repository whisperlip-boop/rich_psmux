// 원자적 저장의 임시 파일 이름(1.1.7 R3): 종료가 늦어진 이전 실행과 새 실행이 같은 파일을 동시에 저장해도 서로의 임시 파일을
// 덮지 않게 실행(pid)마다 다른 이름을 쓴다. 고정 이름 <file>.tmp가 다른 쪽에 잡혀 있어도 저장은 성공하고, 실패하면 임시 파일을 남기지 않는다.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { writeJsonAtomic } from '../../src/main/appData';
import { SettingsStore } from '../../src/main/settings';

const logs = vi.hoisted(() => [] as string[]);
vi.mock('../../src/main/logger', async (orig) => ({ ...(await orig<typeof import('../../src/main/logger')>()), log: (l: string, m: string) => void logs.push(`${l} ${m}`) }));

const root = mkdtempSync(join(tmpdir(), 'atomic-tmp-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
let dir = '';
beforeEach(() => {
  dir = join(root, `d${n++}`);
  mkdirSync(dir, { recursive: true });
  logs.length = 0;
});

/** 다른 프로세스가 고정 이름 임시 파일을 쓰는 중인 것처럼: 같은 이름의 폴더를 만들어 그 이름으로는 쓸 수 없게 한다. */
const occupyFixedTmp = (file: string): void => mkdirSync(`${file}.tmp`);

describe('atomic save temp file is per process', () => {
  it('writeJsonAtomic: saves although <file>.tmp is taken, leaves no temp file of its own', () => {
    const file = join(dir, 'ui-state.json');
    occupyFixedTmp(file);
    writeJsonAtomic(file, { a: 1 }, 'ui state save');
    expect(logs).toEqual([]);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ a: 1 });
    expect(readdirSync(dir).sort()).toEqual(['ui-state.json', 'ui-state.json.tmp']);
  });

  it('writeJsonAtomic: a failed rename removes its temp file', () => {
    const file = join(dir, 'ui-state.json');
    mkdirSync(file);
    writeFileSync(join(file, 'x'), ''); // 대상이 비어 있지 않은 폴더 → rename 실패
    writeJsonAtomic(file, { a: 1 }, 'ui state save');
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^warn ui state save failed: /);
    expect(readdirSync(dir)).toEqual(['ui-state.json']);
  });

  it('SettingsStore.update: saves although settings.json.tmp is taken', () => {
    const file = join(dir, 'settings.json');
    occupyFixedTmp(file);
    const s = new SettingsStore(file);
    s.update({ keepAwake: 'on' });
    expect(logs.filter((l) => l.includes('settings save failed'))).toEqual([]);
    expect(existsSync(file)).toBe(true);
    expect(new SettingsStore(file).get().keepAwake).toBe('on');
  });
});
