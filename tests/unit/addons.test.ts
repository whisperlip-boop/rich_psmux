// 추가 기능 슬롯: manifest 검증·폴더 탐색, rpaddon:// 경로 처리(허용 목록·경로 이탈), 등록 값·문구 검증, 탭 보기 상태 저장.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { addonDto, addonFailLine, addonFilePath, FAIL_LINE_MAX, fileInside, loadAddon, serveAddon, validateManifest, type LoadedAddon } from '../../src/main/addons';
import { ADDON_API_VERSION, type AddonHost } from '../../src/shared/addonApi';
import type { AddonDto } from '../../src/shared/api';
import { isAddonDef, LABELS_EN, LOAD_SAFETY_TIMEOUT_MS, loadAddonScript, mountHost, resolveLabels } from '../../src/renderer/addonHost';
import { DEFAULT_TAB_UI, DOCK_DEFAULT_ROWS, DOCK_MIN_ROWS, dockExtra, dockHeight, dockMinHeight, dockTarget, MAX_DOCK_H, normalizeDockH, officeShown } from '../../src/renderer/layout';
import { normalizeSavedTabUi, toSavedTabUi } from '../../src/renderer/tabs';

const tmp = mkdtempSync(join(tmpdir(), 'ctd-addons-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const MANIFEST = { id: 'pixel', name: 'Pixel psmux', version: '0.1.0', apiVersion: ADDON_API_VERSION, minAppVersion: '1.0.5', entry: 'office.js', style: 'office.css' };

/** root/<folder>에 manifest와 파일을 만든다. */
function addonDir(root: string, folder: string, manifest: unknown, files: string[] = ['office.js', 'office.css']): string {
  const dir = join(root, folder);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'manifest.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest));
  for (const f of files) writeFileSync(join(dir, f), `/* ${f} */`);
  return dir;
}

describe('manifest validation', () => {
  const ok = (m: unknown, folder = 'pixel', app = '1.0.5') => validateManifest(m, folder, app);
  const err = (m: unknown, folder = 'pixel', app = '1.0.5'): string => {
    const r = ok(m, folder, app);
    return 'error' in r ? r.error : '';
  };
  it('accepts a valid manifest; style is optional', () => {
    expect(ok(MANIFEST)).toEqual({ manifest: MANIFEST });
    expect(ok({ ...MANIFEST, style: undefined })).toEqual({ manifest: { ...MANIFEST, style: null } });
    expect(ok({ ...MANIFEST, minAppVersion: '1.0.0' }, 'pixel', '1.1.0')).toHaveProperty('manifest');
  });
  it('rejects non-objects and bad ids', () => {
    expect(err(null)).toBe('manifest is not an object');
    expect(err([MANIFEST])).toBe('manifest is not an object');
    expect(err({ ...MANIFEST, id: 'Pixel' }, 'Pixel')).toBe('bad id');
    expect(err({ ...MANIFEST, id: 'a'.repeat(33) }, 'a'.repeat(33))).toBe('bad id');
    expect(err({ ...MANIFEST, id: '../x' }, '../x')).toBe('bad id');
    expect(err(MANIFEST, 'other')).toBe('id does not match folder name');
  });
  it('rejects wrong apiVersion and too-new minAppVersion', () => {
    expect(err({ ...MANIFEST, apiVersion: 2 })).toMatch(/apiVersion 2 not supported/);
    expect(err({ ...MANIFEST, apiVersion: '1' })).toMatch(/apiVersion/);
    expect(err({ ...MANIFEST, minAppVersion: '1.1.0' })).toMatch(/needs app 1\.1\.0/);
    expect(err({ ...MANIFEST, minAppVersion: 'soon' })).toBe('bad minAppVersion');
    expect(err({ ...MANIFEST, version: 7 })).toBe('bad version');
    expect(err({ ...MANIFEST, name: '' })).toBe('bad name');
    expect(err({ ...MANIFEST, name: 'a\nb' })).toBe('bad name');
  });
  it('rejects entry/style that are not plain .js/.css file names', () => {
    for (const entry of ['../office.js', 'sub/office.js', 'sub\\office.js', 'office.css', 'office.js.map', 'C:office.js', '']) expect(err({ ...MANIFEST, entry })).toBe('bad entry');
    for (const style of ['../x.css', 'x.js', 5]) expect(err({ ...MANIFEST, style })).toBe('bad style');
  });
});

describe('add-on discovery', () => {
  it('returns null quietly when the folder does not exist', () => {
    expect(loadAddon(join(tmp, 'missing'), '1.0.5')).toBeNull();
  });
  it('skips invalid add-ons and loads the first valid one by folder name', () => {
    const root = join(tmp, 'scan');
    addonDir(root, 'a-bad-json', '{ nope');
    addonDir(root, 'b-api', { ...MANIFEST, id: 'b-api', apiVersion: 99 });
    addonDir(root, 'c-nofile', { ...MANIFEST, id: 'c-nofile' }, ['office.css']);
    addonDir(root, 'd-big', `${JSON.stringify({ ...MANIFEST, id: 'd-big' })}${' '.repeat(17 * 1024)}`);
    addonDir(root, 'e-ok', { ...MANIFEST, id: 'e-ok' });
    addonDir(root, 'f-ok', { ...MANIFEST, id: 'f-ok' });
    writeFileSync(join(root, 'stray.txt'), 'not a folder');
    const a = loadAddon(root, '1.0.5');
    expect(a?.manifest.id).toBe('e-ok');
    expect(a?.dir).toBe(join(root, 'e-ok'));
  });
  it('accepts a manifest saved with a UTF-8 BOM', () => {
    const root = join(tmp, 'bom');
    addonDir(root, 'pixel', `\uFEFF${JSON.stringify(MANIFEST)}`);
    expect(loadAddon(root, '1.0.5')?.manifest.id).toBe('pixel');
  });
  it('rejects an entry that is a folder, not a file', () => {
    const root = join(tmp, 'dirent');
    const dir = addonDir(root, 'pixel', MANIFEST, ['office.css']);
    mkdirSync(join(dir, 'office.js'));
    expect(loadAddon(root, '1.0.5')).toBeNull();
  });
  it('builds rpaddon:// urls for the renderer', () => {
    const a: LoadedAddon = { dir: tmp, manifest: { ...MANIFEST, style: null } };
    expect(addonDto(a)).toEqual({ id: 'pixel', name: 'Pixel psmux', version: '0.1.0', entryUrl: 'rpaddon://pixel/office.js', styleUrl: null });
  });
});

describe('rpaddon:// path handling', () => {
  const root = join(tmp, 'serve');
  const dir = addonDir(root, 'pixel', MANIFEST);
  writeFileSync(join(root, 'secret.js'), 'outside');
  const a: LoadedAddon = { dir, manifest: MANIFEST };
  it('serves only the manifest entry and style', () => {
    expect(addonFilePath(a, 'rpaddon://pixel/office.js')).toMatch(/office\.js$/);
    expect(addonFilePath(a, 'rpaddon://pixel/office.css')).toMatch(/office\.css$/);
    expect(addonFilePath(a, 'rpaddon://pixel/office.js?v=1')).toMatch(/office\.js$/);
    expect(addonFilePath(a, 'rpaddon://pixel/manifest.json')).toBeNull();
    expect(addonFilePath(a, 'rpaddon://pixel/')).toBeNull();
    expect(addonFilePath(a, 'rpaddon://pixel/office.js.map')).toBeNull();
  });
  it('refuses path traversal, encoded separators, other hosts and malformed urls', () => {
    for (const url of [
      'rpaddon://pixel/../secret.js', 'rpaddon://pixel/..%2fsecret.js', 'rpaddon://pixel/..%5csecret.js', 'rpaddon://pixel/%2e%2e/secret.js',
      'rpaddon://pixel/..\\secret.js', 'rpaddon://pixel/sub/office.js', 'rpaddon://pixel//office.js', 'rpaddon://pixel/OFFICE.JS',
      'rpaddon://other/office.js', 'rpaddon://user@pixel/office.js', 'rpaddon://pixel:81/office.js', 'file:///' + join(dir, 'office.js'),
      'https://pixel/office.js', 'rpaddon:pixel/office.js', 'not a url', '',
    ]) expect(addonFilePath(a, url), url).toBeNull();
  });
  it('refuses a listed file that was replaced by a link pointing outside the folder', (ctx) => {
    const d2 = addonDir(join(tmp, 'link'), 'pixel', MANIFEST, ['office.css']);
    try {
      symlinkSync(join(root, 'secret.js'), join(d2, 'office.js'), 'file');
    } catch {
      ctx.skip(); // Windows without symlink privilege: cannot create the fixture (containment is also covered by the fileInside test)
    }
    expect(addonFilePath({ dir: d2, manifest: MANIFEST }, 'rpaddon://pixel/office.js')).toBeNull();
  });
  it('containment: a real file outside the add-on folder is refused even when it exists', () => {
    expect(fileInside(dir, 'office.js')).toMatch(/office\.js$/);
    expect(fileInside(dir, '../secret.js')).toBeNull();
    expect(fileInside(dir, join('..', 'pixel', '..', 'secret.js'))).toBeNull();
    expect(fileInside(dir, '')).toBeNull();
    expect(fileInside(dir, 'missing.js')).toBeNull();
  });
  it('refuses a listed name that is a junction to a folder outside (no privilege needed)', () => {
    const d3 = addonDir(join(tmp, 'junction'), 'pixel', MANIFEST, ['office.css']);
    mkdirSync(join(tmp, 'outside'), { recursive: true });
    writeFileSync(join(tmp, 'outside', 'x.js'), 'outside');
    symlinkSync(join(tmp, 'outside'), join(d3, 'office.js'), 'junction');
    expect(addonFilePath({ dir: d3, manifest: MANIFEST }, 'rpaddon://pixel/office.js')).toBeNull();
    expect(loadAddon(join(tmp, 'junction'), '1.0.5')).toBeNull();
  });
  it('responds 200 with a content type for listed files and 404 otherwise', async () => {
    const js = await serveAddon(a, 'rpaddon://pixel/office.js');
    expect(js.status).toBe(200);
    expect(js.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(await js.text()).toBe('/* office.js */');
    expect((await serveAddon(a, 'rpaddon://pixel/office.css')).headers.get('content-type')).toBe('text/css; charset=utf-8');
    expect((await serveAddon(a, 'rpaddon://pixel/../secret.js')).status).toBe(404);
    expect((await serveAddon(a, 'rpaddon://pixel/manifest.json')).status).toBe(404);
  });
});

describe('add-on registration checks (renderer)', () => {
  const def = { apiVersion: ADDON_API_VERSION, id: 'pixel', labels: () => ({}), minSceneHeight: 388, mountOffice: () => ({}) };
  it('accepts a matching def and rejects wrong version, id or shape', () => {
    expect(isAddonDef(def, 'pixel')).toBe(true);
    expect(isAddonDef({ ...def, minSceneHeight: 0 }, 'pixel')).toBe(true);
    expect(isAddonDef({ ...def, apiVersion: 2 }, 'pixel')).toBe(false);
    expect(isAddonDef(def, 'other')).toBe(false);
    expect(isAddonDef({ ...def, mountOffice: 'x' }, 'pixel')).toBe(false);
    for (const minSceneHeight of [undefined, '388', -1, Number.NaN, Infinity]) expect(isAddonDef({ ...def, minSceneHeight }, 'pixel')).toBe(false);
    expect(isAddonDef(null, 'pixel')).toBe(false);
  });
  it('labels: keeps valid fields, falls back per field to fixed English, never throws', () => {
    const l = { office: 'o', cards: 'c', dockCollapse: 'dc', dockExpand: 'de', dockHeight: 'dh', failed: 'f' };
    expect(resolveLabels({ labels: () => ({ ...l, extra: 1 }) }, 'ko')).toEqual(l);
    expect(resolveLabels({ labels: () => ({ ...l, cards: 5, office: '  ', failed: 'x'.repeat(201) }) as never }, 'ko'))
      .toEqual({ ...l, cards: LABELS_EN.cards, office: LABELS_EN.office, failed: LABELS_EN.failed });
    expect(resolveLabels({ labels: () => { throw new Error('boom'); } }, 'ko')).toEqual(LABELS_EN);
    expect(resolveLabels({ labels: () => null as never }, 'ko')).toEqual(LABELS_EN);
    expect(LABELS_EN.failed).toBe('Pixel view could not load. Showing cards.');
  });
  it('passes the current language to labels()', () => {
    let got = '';
    resolveLabels({ labels: (lang) => { got = lang; return {} as never; } }, 'ja');
    expect(got).toBe('ja');
  });
});

describe('reportFailure (1.1.2, R2)', () => {
  it('mountHost: first call only, non-string → empty, ignored after close, other host members kept', () => {
    const base = { lang: () => 'ko' } as unknown as AddonHost;
    const got: string[] = [];
    const a = mountHost(base, (m) => got.push(m));
    expect(a.host.lang()).toBe('ko');
    a.host.reportFailure?.('boom');
    a.host.reportFailure?.('again');
    const b = mountHost(base, (m) => got.push(m));
    b.host.reportFailure?.(42 as never);
    const c = mountHost(base, (m) => got.push(m));
    c.close();
    c.host.reportFailure?.('late');
    expect(got).toEqual(['boom', '']);
    expect(base).not.toHaveProperty('reportFailure');
  });
  it('addonFailLine: one line, control and line-separator characters removed, at most 300 characters', () => {
    expect(addonFailLine('pixel', 'tick failed')).toBe('addon pixel failed: tick failed');
    expect(addonFailLine('pixel', 'a\nb\r\n\tc\x1b[31m\u2028d\x85')).toBe('addon pixel failed: a b c [31m d');
    expect(addonFailLine('pixel', 'a\u202eb\u2066c\u2069d')).toBe('addon pixel failed: a b c d');
    expect(addonFailLine('pixel', 7)).toBe('addon pixel failed: (no message)');
    expect(addonFailLine('pixel', ' \n ')).toBe('addon pixel failed: (no message)');
    const long = addonFailLine('pixel', 'x'.repeat(5000));
    expect(long).toHaveLength(FAIL_LINE_MAX);
    expect(long.startsWith('addon pixel failed: x')).toBe(true);
    // 자른 끝에 짝 잃은 서로게이트를 남기지 않는다
    expect(addonFailLine('pixel', `${'x'.repeat(279)}😀`)).toHaveLength(FAIL_LINE_MAX - 1);
  });
});

describe('add-on script loading (renderer, ADR-0006)', () => {
  type El = { src?: string; href?: string; rel?: string; onload?: () => void; onerror?: () => void; removed: boolean; remove(): void };
  type Win = { setTimeout(f: () => void, ms: number): unknown; clearTimeout(t: unknown): void; __richPsmuxRegisterAddon?: (def: unknown) => void };
  const def = { apiVersion: ADDON_API_VERSION, id: 'pixel', labels: () => ({}), minSceneHeight: 400, mountOffice: () => ({}) };
  const DTO: AddonDto = { id: 'pixel', name: 'Pixel psmux', version: '0.1.0', entryUrl: 'rpaddon://pixel/office.js', styleUrl: 'rpaddon://pixel/office.css' };
  let win: Win;
  let script: El;
  let link: El | undefined;
  let warns: string[];
  beforeEach(() => {
    vi.useFakeTimers();
    warns = [];
    link = undefined;
    // node 환경: 로더가 쓰는 만큼만 window·document를 흉내 낸다(타이머는 가짜 타이머로 넘긴다)
    win = { setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>) };
    const make = (): El => ({ removed: false, remove() { this.removed = true; } });
    vi.stubGlobal('window', win);
    vi.stubGlobal('document', {
      createElement: (tag: string) => (tag === 'script' ? (script = make()) : (link = make())),
      head: { appendChild: () => undefined },
    });
    vi.spyOn(console, 'warn').mockImplementation((m: unknown) => void warns.push(String(m)));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  /** 로더를 시작하고, 지금까지 결과(없으면 'pending')를 돌려주는 함수를 함께 준다. */
  function start(dto: AddonDto = DTO): () => Promise<unknown> {
    let got: unknown = 'pending';
    void loadAddonScript(dto).then((v) => { got = v; });
    return async () => {
      await Promise.resolve();
      await Promise.resolve();
      return got;
    };
  }

  it('registration while the script runs (before load) succeeds; the later load event changes nothing', async () => {
    const result = start();
    expect(script.src).toBe(DTO.entryUrl);
    win.__richPsmuxRegisterAddon!(def);
    script.onload!();
    expect(await result()).toBe(def);
    expect(win.__richPsmuxRegisterAddon).toBeUndefined();
    expect(link!.removed).toBe(false);
    expect(script.removed).toBe(false);
    expect(warns).toEqual([]);
  });
  it('a load event without a registration fails at once (cards only, style removed)', async () => {
    const result = start();
    script.onload!();
    expect(await result()).toBeNull();
    expect(warns).toEqual(['addon pixel: script loaded without registering; cards only']);
    expect(link!.removed).toBe(true);
    expect(script.removed).toBe(true);
    expect(win.__richPsmuxRegisterAddon).toBeUndefined();
  });
  it('a script error fails at once', async () => {
    const result = start();
    script.onerror!();
    expect(await result()).toBeNull();
    expect(warns).toEqual(['addon pixel: script failed to load; cards only']);
    expect(link!.removed).toBe(true);
  });
  it('a rejected registration still fails with its own reason', async () => {
    const result = start();
    win.__richPsmuxRegisterAddon!({ ...def, apiVersion: ADDON_API_VERSION + 1 });
    script.onload!();
    expect(await result()).toBeNull();
    expect(warns).toEqual(['addon pixel: registration rejected (apiVersion, id or shape); cards only']);
  });
  it('a fetch that never loads fails only after the 30 s safety timeout', async () => {
    expect(LOAD_SAFETY_TIMEOUT_MS).toBe(30000);
    const result = start();
    await vi.advanceTimersByTimeAsync(LOAD_SAFETY_TIMEOUT_MS - 1);
    expect(await result()).toBe('pending');
    expect(warns).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result()).toBeNull();
    expect(warns).toEqual(['addon pixel: did not load within 30 s; cards only']);
  });
  it('a late registration after a failure is ignored (one result per add-on)', async () => {
    const result = start();
    const register = win.__richPsmuxRegisterAddon!;
    script.onload!();
    register(def);
    script.onerror!();
    await vi.advanceTimersByTimeAsync(LOAD_SAFETY_TIMEOUT_MS);
    expect(await result()).toBeNull();
    expect(warns).toEqual(['addon pixel: script loaded without registering; cards only']);
    expect(win.__richPsmuxRegisterAddon).toBeUndefined();
  });
  it('a registration arriving after the 30 s safety timeout is ignored', async () => {
    const result = start();
    const register = win.__richPsmuxRegisterAddon!;
    await vi.advanceTimersByTimeAsync(LOAD_SAFETY_TIMEOUT_MS);
    register(def);
    script.onload!();
    expect(await result()).toBeNull();
    expect(warns).toEqual(['addon pixel: did not load within 30 s; cards only']);
    expect(script.removed).toBe(true);
  });
  it('an add-on without a style fails the same way (no link made or removed)', async () => {
    const result = start({ ...DTO, styleUrl: null });
    script.onload!();
    expect(await result()).toBeNull();
    expect(warns).toEqual(['addon pixel: script loaded without registering; cards only']);
    expect(script.removed).toBe(true);
    expect(link).toBeUndefined();
  });
});

describe('office view state (per tab)', () => {
  const slots = [{ paneId: '%0', name: 'ceo' }];
  it('saves exactly the v1.0.5 shape when the office view was never used', () => {
    const v = toSavedTabUi({ layout: 3, activePane: null, mainRatio: { 3: 50, 4: 50 }, view: 'cards' }, slots, false, false);
    expect(Object.keys(v)).toEqual(['layout', 'activePane', 'mainRatio', 'slots', 'bannerDone', 'muted']);
    expect(normalizeSavedTabUi(JSON.parse(JSON.stringify(v))).ui).toStrictEqual(DEFAULT_TAB_UI);
  });
  it('round-trips the view, dock height and collapse state', () => {
    const ui = { layout: 2 as const, activePane: '%1', mainRatio: { 3: 50, 4: 50 }, view: 'office' as const, dockH: 200, dockCollapsed: true };
    const v = toSavedTabUi(ui, slots, false, false);
    expect(v).toMatchObject({ view: 'office', dockH: 200, dockCollapsed: true, layout: 2 });
    expect(normalizeSavedTabUi(JSON.parse(JSON.stringify(v))).ui).toStrictEqual(ui);
  });
  it('normalizes bad saved values to the defaults (absent keys)', () => {
    expect(normalizeSavedTabUi({ view: 'grid', dockH: 'tall', dockCollapsed: 'yes' }).ui).toStrictEqual(DEFAULT_TAB_UI);
    expect(normalizeSavedTabUi({ dockH: Number.NaN }).ui).toStrictEqual(DEFAULT_TAB_UI);
    expect(normalizeSavedTabUi({ dockH: 5 }).ui.dockH).toBe(5);
    expect(normalizeSavedTabUi({ dockH: -3 }).ui.dockH).toBe(0);
    expect(normalizeDockH('5')).toBeUndefined();
    expect(normalizeSavedTabUi({ dockH: 1e9 }).ui.dockH).toBe(MAX_DOCK_H);
    expect(normalizeSavedTabUi({ dockH: 333.6 }).ui.dockH).toBe(334);
  });
  it('dock minimum = measured chrome + 5 terminal rows (rounded up)', () => {
    expect(DOCK_MIN_ROWS).toBe(5);
    // measured at font 13 with the input bar: dock 168, terminal area 54, cell 15.6 -> chrome 114 + 78
    expect(dockMinHeight(168, 54, 15.6)).toBe(192);
    // input bar off: chrome 62
    expect(dockMinHeight(168, 106, 15.6)).toBe(140);
    expect(dockMinHeight(300, 186, 15.61)).toBe(193);
  });
  it('dock default = the same formula with 16 rows, measured from the same dock', () => {
    expect(DOCK_DEFAULT_ROWS).toBe(16);
    // same font-13 fixture: chrome 114 + 16 x 15.6 = 363.6
    expect(dockMinHeight(168, 54, 15.6, DOCK_DEFAULT_ROWS)).toBe(364);
    // a banner (+40 chrome) raises min and default alike
    expect(dockMinHeight(208, 54, 15.6, DOCK_DEFAULT_ROWS) - dockMinHeight(168, 54, 15.6, DOCK_DEFAULT_ROWS)).toBe(40);
    expect(dockMinHeight(208, 54, 15.6) - dockMinHeight(168, 54, 15.6)).toBe(40);
  });
  it('dock height: stored value clamped to [min, max], min wins when max < min, default = min', () => {
    expect(dockHeight(undefined, 192, 216)).toBe(192);
    expect(dockHeight(200, 192, 216)).toBe(200);
    expect(dockHeight(150, 192, 216)).toBe(192);
    expect(dockHeight(600, 192, 216)).toBe(216);
    expect(dockHeight(600, 222, 216)).toBe(222);
    expect(dockHeight(undefined, 222, 216)).toBe(222);
    expect(dockHeight(5000, 192, Number.POSITIVE_INFINITY)).toBe(MAX_DOCK_H);
    expect(dockHeight(200.4, 192, 216)).toBe(200);
  });
  it('dock height before the first measure (min = DOCK_FIRST_H 240): a tall saved value is capped by the office max', () => {
    expect(dockHeight(1500, 240, 604 - 388)).toBe(240);
    expect(dockHeight(1500, 240, 900 - 388)).toBe(512);
    expect(dockHeight(100, 240, 512)).toBe(240);
    expect(dockHeight(undefined, 240, Number.POSITIVE_INFINITY)).toBe(240);
    // pre-measure default DOCK_FIRST_DEF_H 400: clamped by the office max like the real one, the 240 floor still wins
    expect(dockHeight(undefined, 240, Number.POSITIVE_INFINITY, 400)).toBe(400);
    expect(dockHeight(undefined, 240, 900 - 388, 400)).toBe(400);
    expect(dockHeight(undefined, 240, 600 - 388, 400)).toBe(240);
    expect(dockHeight(undefined, 240, 700 - 388, 400)).toBe(312);
    expect(dockHeight(1500, 240, 900 - 388, 400)).toBe(512);
  });
  it('dock height with a default: no stored value -> def clamped to [min, max], stored wins, max < min -> min', () => {
    expect(dockHeight(undefined, 192, 1000, 400)).toBe(400);
    expect(dockHeight(undefined, 192, 300, 400)).toBe(300);
    expect(dockHeight(undefined, 192, 150, 400)).toBe(192);
    expect(dockHeight(250, 192, 1000, 400)).toBe(250);
    expect(dockHeight(100, 192, 1000, 400)).toBe(192);
    expect(dockHeight(undefined, 192, 1000, 100)).toBe(192);
  });
  it('dockExtra: what the banners add to the dock (the portrait slot leaves it out)', () => {
    // at the minimum (min 192 + banner 40): the whole banner
    expect(dockExtra(undefined, 232, 232, 40, 600)).toBe(40);
    // at the default (400 + 40)
    expect(dockExtra(undefined, 232, 440, 40, 1000)).toBe(40);
    // dragged taller than the dock with the banner: the terminal absorbs it
    expect(dockExtra(272, 232, 232, 40, 600)).toBe(0);
    expect(dockExtra(500, 232, 440, 40, 1000)).toBe(0);
    // dragged between min without and with the banner: only the part above the stored height
    expect(dockExtra(200, 232, 232, 40, 600)).toBe(32);
    // clamped by max on both sides
    expect(dockExtra(undefined, 232, 440, 40, 380)).toBe(0);
    // max below the minimum: min wins on both sides, so still the banner
    expect(dockExtra(undefined, 232, 232, 40, 150)).toBe(40);
    // no banner
    expect(dockExtra(undefined, 192, 400, 0, 1000)).toBe(0);
    expect(dockExtra(300, 192, 192, 0, 600)).toBe(0);
    // two banners
    expect(dockExtra(undefined, 272, 272, 80, 600)).toBe(80);
  });
  it('OfficeView hands the portrait host only after the dock is measured and leaves banners out of the slot (no DOM env: source pin)', () => {
    const src = readFileSync(join(__dirname, '../../src/renderer/components/OfficeView.tsx'), 'utf8');
    expect(src).toMatch(/setPortraitHost\(collapsed \|\| !measured \? null : portraitRef\.current\);[\s\S]{0,80}\}, \[collapsed, measured\]\);/);
    expect(src).toMatch(/const measured = box\.min !== null;/);
    expect(src).toMatch(/'--dock-extra': `\$\{extraOf\(ui\.dockH\)\}px`/);
    expect(src).toMatch(/dockExtra\(stored, box\.min, box\.defH, box\.banner, maxH\)/);
    // a drag that saves nothing does not re-render: onEnd restores the value onMove wrote
    expect(src).toMatch(/if \(d\.next !== Math\.round\(d\.h\)\) onUi\(\{ \.\.\.ui, dockH: d\.next \}\);\r?\n(\s*\/\/[^\r\n]*\r?\n)?\s*else dockRef\.current\?\.style\.setProperty\('--dock-extra', `\$\{extraOf\(ui\.dockH\)\}px`\);/);
    // D1: 16-row default, pre-measure floor 240 and default 400
    expect(src).toMatch(/const dockH = dockHeight\(ui\.dockH, box\.min \?\? DOCK_FIRST_H, maxH, box\.defH \?\? DOCK_FIRST_DEF_H\);/);
    expect(src).toMatch(/const DOCK_FIRST_H = 240;/);
    expect(src).toMatch(/const DOCK_FIRST_DEF_H = 400;/);
    const css = readFileSync(join(__dirname, '../../src/renderer/styles.css'), 'utf8');
    // CARD-1: the banner height rule sits on the left column; the portrait host is a fixed 56 x 124 (half the 16-row scale; smallest height that keeps every look's k)
    expect(css).toMatch(/\.office__side \{[^}]*align-self: flex-start;[^}]*height: calc\(100% - var\(--dock-extra, 0px\)\);[^}]*container-type: size;/);
    expect(css).toMatch(/\.office__portrait \{[^}]*width: 56px; height: 124px;/);
    expect(css).toMatch(/@container \(max-height: 227\.98px\) \{ \.office__status \{ display: none; \} \}/);
    // the add-on's centred picture is top-aligned without changing the host size; nothing to show hides the column (portraitRef stays mounted)
    // must out-rank the add-on's `.pixel-portrait { align-items: center }` (same specificity, loaded after app.css)
    expect(css).toMatch(/\.office__side \.office__portrait > \* \{ align-items: flex-start; \}/);
    expect(css).toMatch(/\.office__side:not\(:has\(> \.office__status\)\) \{ display: none; \}/);
    // the host is handed over before paint (the add-on draws synchronously), still only after the measure
    expect(src).toMatch(/useLayoutEffect\(\(\) => \{\s*try \{\s*inst\.current\?\.setPortraitHost\(collapsed \|\| !measured/);
    expect(src).toMatch(/<div class="office__side">\s*<div class="office__portrait" ref=\{portraitRef\} \/>/);
  });
  it('OfficeView hands add-ons the tab without leadCtx, memoised on the tab (no DOM env: source pin)', () => {
    const src = readFileSync(join(__dirname, '../../src/renderer/components/OfficeView.tsx'), 'utf8');
    expect(src).toMatch(/const addonTab = useMemo\(\(\) => \{\s*const \{ leadCtx: _, \.\.\.rest \} = tab;\s*return rest as TabStateDto;\s*\}, \[tab\]\);/);
    expect(src).toMatch(/inst\.current\?\.update\(addonTab, \{ target, visible \}\);[\s\S]{0,80}\}, \[addonTab, target, visible\]\);/);
    // the only add-on call that receives the tab object
    expect(src.match(/\.update\(/g)).toHaveLength(1);
    expect(src).not.toMatch(/mountOffice\([^)]*tab[,)]/);
  });
  it('shows the office only with a ready add-on, office view and a non-login tab', () => {
    const office = { ...DEFAULT_TAB_UI, view: 'office' as const };
    expect(officeShown(true, office, {})).toBe(true);
    expect(officeShown(false, office, {})).toBe(false);
    expect(officeShown(true, DEFAULT_TAB_UI, {})).toBe(false);
    expect(officeShown(true, office, { purpose: 'login' })).toBe(false);
    expect(officeShown(true, office, undefined)).toBe(false);
    expect(officeShown(true, undefined, {})).toBe(false);
  });
  it('dock target: active card, else lead, else first pane', () => {
    expect(dockTarget(['%0', '%1'], '%0', '%1')).toBe('%1');
    expect(dockTarget(['%0', '%1'], '%0', '%9')).toBe('%0');
    expect(dockTarget(['%0', '%1'], null, null)).toBe('%0');
    expect(dockTarget(['%2'], '%0', null)).toBe('%2');
    expect(dockTarget([], '%0', '%0')).toBeNull();
  });
});
