// 앱이 멈추거나 사라졌을 때 원인을 app.log에서 찾기 위한 진단 도우미(Electron 의존 없음, 단위 테스트 대상).

import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';

import type { ProcessMetric } from 'electron';

import { errMsg, log } from './logger';

/** 기동 감시가 끝난 뒤 main 이벤트 루프가 이 값(ms) 넘게 멈추면 경고. */
export const LAG_REPORT_MS = 1000;
/** 긴 멈춤이 이어져도 로그가 넘치지 않게 경고 줄 사이 최소 간격(ms). */
export const LAG_REPORT_GAP_MS = 5000;

/**
 * 이번 멈춤을 기록할지.
 *
 * Args:
 *   lag: 이번 타이머 지연(ms).
 *   now: 현재 시각(ms).
 *   lastAt: 마지막으로 기록한 시각(ms, 없으면 0).
 */
export function lagReportDue(lag: number, now: number, lastAt: number): boolean {
  return lag > LAG_REPORT_MS && now - lastAt >= LAG_REPORT_GAP_MS;
}

const mb = (bytes: number): number => Math.round(bytes / 1048576);

/** process.memoryUsage() 요약(MB). */
export function memSummary(m: Pick<NodeJS.MemoryUsage, 'rss' | 'heapUsed' | 'external'>): string {
  return `rss ${mb(m.rss)} MB, heap ${mb(m.heapUsed)} MB, ext ${mb(m.external)} MB`;
}

/**
 * app.getAppMetrics() 요약: 프로세스 종류별 개수·CPU %·working set(MB).
 * CPU %는 Electron이 직전 getAppMetrics 호출 이후 평균으로 주는 값이다(첫 호출은 0).
 */
export function metricsSummary(list: Pick<ProcessMetric, 'type' | 'cpu' | 'memory'>[]): string {
  const by = new Map<string, { n: number; cpu: number; ws: number }>();
  for (const p of list) {
    const s = by.get(p.type) ?? { n: 0, cpu: 0, ws: 0 };
    s.n++;
    s.cpu += p.cpu.percentCPUUsage;
    s.ws += p.memory.workingSetSize; // KB
    by.set(p.type, s);
  }
  return [...by].map(([t, s]) => `${t} x${s.n} cpu ${s.cpu.toFixed(1)}% ws ${Math.round(s.ws / 1024)} MB`).join(', ') || 'none';
}

/**
 * 앱 ready 때 호출: 이전 실행 표지가 남아 있으면(정상 종료 will-quit에서 지우지 못함) 경고 1줄을 남기고 이번 실행 표지로 덮어쓴다.
 * 읽기·쓰기 실패는 기록만 하고 기동을 막지 않는다.
 *
 * Args:
 *   file: 표지 파일(<앱 데이터>/run-marker.json).
 *   pid: 이번 프로세스 id.
 *   version: 앱 버전.
 *   startedAt: 이번 실행 시작 시각.
 */
export function noteRunStart(file: string, pid: number, version: string, startedAt: Date): void {
  let text: string | null = null;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('warn', `run marker read failed: ${errMsg(e)}`);
  }
  if (text !== null) {
    try {
      const p = JSON.parse(text) as { pid?: unknown; version?: unknown; startedAt?: unknown };
      // 파일 내용은 그대로 찍지 않는다(줄바꿈 등은 JSON 문자열로 이스케이프)
      log('warn', `previous run (pid ${Number(p.pid)}, version ${JSON.stringify(p.version)}, started at ${JSON.stringify(p.startedAt)}) ended without a clean quit`);
    } catch {
      log('warn', 'previous run ended without a clean quit (run marker unreadable)');
    }
  }
  try {
    writeFileSync(file, JSON.stringify({ pid, version, startedAt: startedAt.toISOString() }));
  } catch (e) {
    log('warn', `run marker write failed: ${errMsg(e)}`);
  }
}

/** 정상 종료(will-quit) 때 표지를 지운다. 실패는 기록만. */
export function clearRunMarker(file: string): void {
  try {
    unlinkSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('warn', `run marker delete failed: ${errMsg(e)}`);
  }
}
