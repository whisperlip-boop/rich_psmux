// 앱이 멈추거나 사라졌을 때 원인을 app.log에서 찾기 위한 진단 도우미(Electron 의존 없음, 단위 테스트 대상).

import type { ProcessMetric } from 'electron';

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
