// 카드 ⋮ 메뉴 바깥 닫기(watchMenuClose): 바깥 누름·Esc·창 포커스 잃음에 닫고, 메뉴·⋮ 버튼 안의 누름은 버튼·항목 동작에 맡긴다.
// DOM 테스트 환경이 없어 창은 듣는 함수를 모으는 가짜, 요소는 contains만 흉내 낸다. 고정값은 모두 합성 데이터.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { watchMenuClose } from '../../src/renderer/components/Card';

type Listener = (e: unknown) => void;

/** addEventListener·removeEventListener만 있는 가짜 창. fire는 등록된 함수를 그 순서대로 부른다(바깥 누름이 막히지 않음을 흉내). */
function fakeWin() {
  const map = new Map<string, Set<Listener>>();
  return {
    addEventListener: (type: string, f: Listener) => { if (!map.has(type)) map.set(type, new Set()); map.get(type)!.add(f); },
    removeEventListener: (type: string, f: Listener) => { map.get(type)?.delete(f); },
    fire: (type: string, e: unknown = {}) => { for (const f of [...(map.get(type) ?? [])]) f(e); },
    count: () => [...map.values()].reduce((n, s) => n + s.size, 0),
  } as unknown as Window & { fire(type: string, e?: unknown): void; count(): number };
}

/** 메뉴를 감싼 요소 흉내: inside에 든 대상만 안쪽. */
const wrapOf = (...inside: object[]): Node => ({ contains: (n: unknown) => inside.includes(n as object) }) as unknown as Node;

describe('카드 ⋮ 메뉴 바깥 닫기', () => {
  const button = {};
  const item = {};
  const terminal = {};
  const input = {};
  const otherCard = {};
  const tabBar = {};
  const sidebar = {};

  it('메뉴 밖(터미널·입력창·다른 카드·탭 바·사이드바)을 누르면 닫는다(누름은 막지 않음)', () => {
    for (const target of [terminal, input, otherCard, tabBar, sidebar]) {
      const win = fakeWin();
      const closed: boolean[] = [];
      watchMenuClose(win, () => wrapOf(button, item), (r) => closed.push(r));
      let prevented = false;
      win.fire('pointerdown', { target, preventDefault: () => { prevented = true; }, stopPropagation: () => { prevented = true; } });
      expect(closed).toEqual([false]);
      expect(prevented).toBe(false);
    }
  });

  it('⋮ 버튼·메뉴 항목 누름은 닫지 않는다(버튼 토글·항목 동작이 닫음: 닫혔다 다시 열리지 않게)', () => {
    const win = fakeWin();
    const closed: boolean[] = [];
    watchMenuClose(win, () => wrapOf(button, item), (r) => closed.push(r));
    win.fire('pointerdown', { target: button });
    win.fire('pointerdown', { target: item });
    expect(closed).toEqual([]);
  });

  it('Esc는 닫고 ⋮ 버튼으로 포커스를 돌려준다, 다른 키는 그대로. 창 포커스를 잃으면 닫는다', () => {
    const win = fakeWin();
    const closed: boolean[] = [];
    watchMenuClose(win, () => wrapOf(button), (r) => closed.push(r));
    win.fire('keydown', { key: 'a' });
    win.fire('keydown', { key: 'Enter' });
    expect(closed).toEqual([]);
    win.fire('keydown', { key: 'Escape' });
    win.fire('blur');
    expect(closed).toEqual([true, false]);
  });

  it('다른 카드의 ⋮ 버튼을 누르면 처음 메뉴는 닫힌다(그 카드 메뉴 안이라 그 카드는 토글로 열림)', () => {
    const win = fakeWin();
    const buttonB = {};
    const a: boolean[] = [];
    const b: boolean[] = [];
    watchMenuClose(win, () => wrapOf(button), (r) => a.push(r));
    // B는 아직 닫혀 있어 듣지 않는다. B의 ⋮ 누름은 A 메뉴 밖
    win.fire('pointerdown', { target: buttonB });
    expect(a).toEqual([false]);
    expect(b).toEqual([]);
  });

  it('해제하면 듣는 함수가 남지 않는다(카드가 많아도 쌓이지 않음), 해제 뒤 이벤트는 닫기를 부르지 않는다', () => {
    const win = fakeWin();
    const closed: boolean[] = [];
    const stops = Array.from({ length: 20 }, () => watchMenuClose(win, () => wrapOf(button), (r) => closed.push(r)));
    expect(win.count()).toBe(60);
    for (const stop of stops) stop();
    expect(win.count()).toBe(0);
    win.fire('pointerdown', { target: terminal });
    win.fire('keydown', { key: 'Escape' });
    win.fire('blur');
    expect(closed).toEqual([]);
  });

  it('메뉴 요소가 아직 없으면(null) 바깥으로 보고 닫는다', () => {
    const win = fakeWin();
    const closed: boolean[] = [];
    watchMenuClose(win, () => null, (r) => closed.push(r));
    win.fire('pointerdown', { target: button });
    expect(closed).toEqual([false]);
  });

  it('Card는 메뉴가 열린 동안만 window에 붙이고 정리 함수를 effect로 돌려준다(no DOM env: source pin)', () => {
    const src = readFileSync(join(__dirname, '../../src/renderer/components/Card.tsx'), 'utf8');
    expect(src).toMatch(/useEffect\(\(\) => \{\s*if \(!menuOpen\) return;\s*return watchMenuClose\(window, \(\) => menuRef\.current, \(refocus\) => \{\s*setMenuOpen\(false\);\s*if \(refocus\) menuBtnRef\.current\?\.focus\(\);\s*\}\);\s*\}, \[menuOpen\]\);/);
    // 감싼 요소는 ⋮ 버튼과 메뉴 목록을 모두 담는다
    expect(src).toMatch(/<div class="menu" ref=\{menuRef\}>\s*<button ref=\{menuBtnRef\}[^>]*onClick=\{\(\) => setMenuOpen\(!menuOpen\)\}>/);
  });
});
