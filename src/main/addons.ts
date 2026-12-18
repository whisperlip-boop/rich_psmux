// 추가 기능(add-on) 슬롯: <userData>/addons/<id>/manifest.json 검증 + rpaddon://<id>/<파일> 로 manifest의 entry·style 두 파일만 제공.
// 추가 기능은 렌더러 코드뿐(ADR-0001). 검증 실패는 warn 한 줄 남기고 무시한다(카드 보기만). 슬롯은 하나(폴더 이름 순 첫 유효 항목).

import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';

import { ADDON_API_VERSION } from '../shared/addonApi';
import type { AddonDto } from '../shared/api';
import { errMsg, log, slowIoNote } from './logger';
import { compareVersions, normalizeVersion } from './update/check';

/** 추가 기능 파일을 내주는 스킴(ready 전에 privileged 등록). */
export const ADDON_SCHEME = 'rpaddon';
const ID_RE = /^[a-z0-9-]{1,32}$/;
const FILE_RE = /^[A-Za-z0-9_.-]+\.(js|css)$/;
const MANIFEST_MAX = 16 * 1024;
const NAME_MAX = 64;

/** 검증한 manifest.json. */
export interface AddonManifest {
  id: string;
  name: string;
  version: string;
  apiVersion: number;
  minAppVersion: string;
  entry: string;
  style: string | null;
}

/** 불러온 추가 기능(폴더 + manifest). */
export interface LoadedAddon {
  dir: string;
  manifest: AddonManifest;
}

/**
 * manifest 값 검증(파일 존재는 보지 않음).
 *
 * Args:
 *   raw: JSON.parse 결과.
 *   folder: 추가 기능 폴더 이름(id와 같아야 함).
 *   appVersion: 앱 버전(minAppVersion 이상이어야 함).
 *
 * Returns:
 *   manifest 또는 거부 사유(로그용 영어).
 */
export function validateManifest(raw: unknown, folder: string, appVersion: string): { manifest: AddonManifest } | { error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'manifest is not an object' };
  const o = raw as Record<string, unknown>;
  if (typeof o.id !== 'string' || !ID_RE.test(o.id)) return { error: 'bad id' };
  if (o.id !== folder) return { error: 'id does not match folder name' };
  if (typeof o.name !== 'string' || !o.name.trim() || o.name.length > NAME_MAX || /[\x00-\x1f\x7f]/.test(o.name)) return { error: 'bad name' };
  const version = normalizeVersion(o.version);
  if (!version) return { error: 'bad version' };
  if (o.apiVersion !== ADDON_API_VERSION) return { error: `apiVersion ${String(o.apiVersion).slice(0, 20)} not supported (need ${ADDON_API_VERSION})` };
  const minApp = normalizeVersion(o.minAppVersion);
  const cmp = minApp ? compareVersions(minApp, appVersion) : null;
  if (cmp === null) return { error: 'bad minAppVersion' };
  if (cmp > 0) return { error: `needs app ${minApp} or later (app is ${appVersion})` };
  if (typeof o.entry !== 'string' || !FILE_RE.test(o.entry) || !o.entry.endsWith('.js')) return { error: 'bad entry' };
  const style = o.style ?? null;
  if (style !== null && (typeof style !== 'string' || !FILE_RE.test(style) || !style.endsWith('.css'))) return { error: 'bad style' };
  return { manifest: { id: o.id, name: o.name.trim(), version, apiVersion: o.apiVersion, minAppVersion: minApp!, entry: o.entry, style } };
}

/** 폴더 안의 일반 파일이면 실제 경로, 아니면 null(심볼릭 링크가 폴더 밖을 가리키면 거부). */
export function fileInside(dir: string, name: string): string | null {
  const t0 = Date.now();
  try {
    const root = realpathSync(dir);
    const real = realpathSync(join(dir, name));
    const rel = relative(root, real);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
    return statSync(real).isFile() ? real : null;
  } catch {
    return null;
  } finally {
    // 동기 I/O 시간 진단(추가 기능 파일 요청마다)
    const note = slowIoNote('addon file check', Date.now() - t0, 0);
    if (note) log('warn', note);
  }
}

/**
 * 추가 기능 폴더를 찾아 첫 유효 항목을 불러온다. 폴더가 없으면 조용히 null(v1.0.5와 같은 로그).
 *
 * Args:
 *   root: 추가 기능 폴더(<userData>/addons).
 *   appVersion: 앱 버전.
 *   quiet: true면 로그를 남기지 않는다(업데이트 확인의 설치 상태 조회).
 *
 * Returns:
 *   불러온 추가 기능 또는 null.
 */
export function loadAddon(root: string, appVersion: string, quiet = false): LoadedAddon | null {
  // quiet: 불러오지 않고 설치 상태만 볼 때(업데이트 확인) 같은 로그를 반복하지 않는다
  const say = quiet ? (): void => undefined : log;
  let names: string[];
  try {
    names = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') say('warn', `addons: cannot read folder: ${errMsg(e)}`);
    return null;
  }
  for (const name of names) {
    const dir = join(root, name);
    const why = ((): string | LoadedAddon => {
      const mf = join(dir, 'manifest.json');
      let raw: unknown;
      try {
        if (statSync(mf).size > MANIFEST_MAX) return 'manifest.json too large';
        // 메모장·PowerShell 5가 붙이는 UTF-8 BOM은 JSON.parse가 거부하므로 뗀다
        raw = JSON.parse(readFileSync(mf, 'utf8').replace(/^\uFEFF/, ''));
      } catch (e) {
        return `manifest.json unreadable: ${errMsg(e).split('\n')[0].slice(0, 160)}`;
      }
      const v = validateManifest(raw, name, appVersion);
      if ('error' in v) return v.error;
      for (const f of [v.manifest.entry, v.manifest.style]) if (f !== null && !fileInside(dir, f)) return `${f} missing or not a regular file inside the folder`;
      return { dir, manifest: v.manifest };
    })();
    if (typeof why !== 'string') {
      say('info', `addon loaded ${why.manifest.id} ${why.manifest.version}`);
      return why;
    }
    say('warn', `addon rejected ${name.slice(0, 64)}: ${why}`);
  }
  return null;
}

/** 렌더러에 넘길 값. */
export function addonDto(a: LoadedAddon): AddonDto {
  const url = (f: string): string => `${ADDON_SCHEME}://${a.manifest.id}/${f}`;
  return { id: a.manifest.id, name: a.manifest.name, version: a.manifest.version, entryUrl: url(a.manifest.entry), styleUrl: a.manifest.style ? url(a.manifest.style) : null };
}

/** reportFailure 로그 한 줄 최대 길이(시각·수준 머리 제외). */
export const FAIL_LINE_MAX = 300;

/**
 * 추가 기능 실패 알림(reportFailure)의 로그 한 줄. 문구는 추가 기능이 준 값이라 믿지 않는다:
 * 제어 문자·줄 구분 문자·양방향 제어 문자(로그 줄을 보이는 순서로 뒤집지 않게)는 공백으로, 문자열이 아니거나 비면 "(no message)", 줄 전체를 FAIL_LINE_MAX자로 자른다.
 */
export function addonFailLine(id: string, message: unknown): string {
  const m = typeof message === 'string' ? message.slice(0, 4 * FAIL_LINE_MAX).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g, ' ').trim() : '';
  return `addon ${id} failed: ${m || '(no message)'}`.slice(0, FAIL_LINE_MAX).replace(/[\uD800-\uDBFF]$/, '');
}

/**
 * rpaddon:// 요청 주소를 내줄 파일 경로로. manifest의 entry·style과 정확히 같은 이름만 허용한다(그 밖·.. ·인코딩·하위 폴더는 null).
 *
 * Args:
 *   a: 불러온 추가 기능.
 *   url: 요청 주소.
 *
 * Returns:
 *   폴더 안 실제 파일 경로 또는 null.
 */
export function addonFilePath(a: LoadedAddon, url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== `${ADDON_SCHEME}:` || u.hostname !== a.manifest.id || u.username || u.password || u.port) return null;
  const name = u.pathname.slice(1);
  if (name !== a.manifest.entry && name !== a.manifest.style) return null;
  // 불러온 뒤 파일이 링크로 바뀌었을 수 있어 요청마다 다시 확인한다
  return fileInside(a.dir, name);
}

/** rpaddon:// 처리기. 허용하지 않은 주소·읽기 실패는 404. */
export async function serveAddon(a: LoadedAddon, url: string): Promise<Response> {
  const file = addonFilePath(a, url);
  if (!file) {
    log('warn', `addon: refused ${url.slice(0, 200)}`);
    return new Response(null, { status: 404 });
  }
  try {
    const type = file.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8';
    return new Response(await readFile(file), { headers: { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
  } catch (e) {
    log('warn', `addon: read failed ${url.slice(0, 200)}: ${errMsg(e)}`);
    return new Response(null, { status: 404 });
  }
}
