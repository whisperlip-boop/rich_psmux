// 시간을 재지 않던 동기 파일 I/O 자리(1.1.6 WP3-lite): 1 s를 넘으면 자리마다 다른 이름으로 경고 한 줄, 아니면 줄 없음.
// 고정값은 모두 합성 데이터.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

import { fileInside } from '../../src/main/addons';
import { writeJsonAtomic } from '../../src/main/appData';
import { lockAckWriter } from '../../src/main/diag';

const logs = vi.hoisted(() => [] as string[]);
vi.mock('../../src/main/logger', async (orig) => ({ ...(await orig<typeof import('../../src/main/logger')>()), log: (l: string, m: string) => void logs.push(`${l} ${m}`) }));

const tmp = mkdtempSync(join(tmpdir(), 'slow-sync-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
afterEach(() => {
  vi.restoreAllMocks();
  logs.length = 0;
});
/** 다음 두 Date.now를 0과 ms로: 재는 구간 앞뒤. */
const took = (ms: number): void => void vi.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValueOnce(ms);

describe('slow sync file I/O on the un-timed sites', () => {
  it('writeJsonAtomic names the job (ui state save) and the bytes written; 1000 ms leaves no line', () => {
    took(1000);
    writeJsonAtomic(join(tmp, 'a', 'ui.json'), { a: 1 }, 'ui state save');
    expect(logs).toEqual([]);
    took(1500);
    writeJsonAtomic(join(tmp, 'a', 'ui.json'), { a: 1 }, 'ui state save');
    expect(logs).toEqual([`warn slow sync file I/O: ui state save took 1500 ms (file ${JSON.stringify({ a: 1 }, null, 2).length} bytes)`]);
  });

  it('lock ack write and addon file check have their own labels', () => {
    took(1200);
    lockAckWriter(tmp)(1234);
    const dir = join(tmp, 'addon');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'main.js'), '');
    took(2000);
    expect(fileInside(dir, 'main.js')).not.toBeNull();
    expect(logs).toEqual([
      'warn slow sync file I/O: lock ack write took 1200 ms (file 0 bytes)',
      'warn slow sync file I/O: addon file check took 2000 ms (file 0 bytes)',
    ]);
  });
});
