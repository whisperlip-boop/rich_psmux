// 멈춤·종료 진단 도우미: 멈춤 경고 간격 제한, 메모리·프로세스 요약.
import { describe, expect, it } from 'vitest';

import { LAG_REPORT_GAP_MS, LAG_REPORT_MS, lagReportDue, memSummary, metricsSummary } from '../../src/main/diag';

describe('lagReportDue', () => {
  it('reports only lags above the threshold', () => {
    expect(lagReportDue(LAG_REPORT_MS, 100_000, 0)).toBe(false);
    expect(lagReportDue(LAG_REPORT_MS + 1, 100_000, 0)).toBe(true);
  });
  it('allows at most one line per gap', () => {
    const t = 100_000;
    expect(lagReportDue(30_000, t + LAG_REPORT_GAP_MS - 1, t)).toBe(false);
    expect(lagReportDue(30_000, t + LAG_REPORT_GAP_MS, t)).toBe(true);
  });
});

describe('memSummary / metricsSummary', () => {
  it('formats memory in MB', () => {
    expect(memSummary({ rss: 210 * 1048576, heapUsed: 80.4 * 1048576, external: 12.6 * 1048576 })).toBe('rss 210 MB, heap 80 MB, ext 13 MB');
  });
  it('groups processes by type with count, summed cpu and working set', () => {
    const p = (type: string, cpu: number, wsKb: number) => ({ type, cpu: { percentCPUUsage: cpu }, memory: { workingSetSize: wsKb } }) as Parameters<typeof metricsSummary>[0][number];
    expect(metricsSummary([p('Browser', 12.34, 204800), p('Tab', 1, 102400), p('Utility', 0.5, 10240), p('Utility', 0.25, 10240)]))
      .toBe('Browser x1 cpu 12.3% ws 200 MB, Tab x1 cpu 1.0% ws 100 MB, Utility x2 cpu 0.8% ws 20 MB');
    expect(metricsSummary([])).toBe('none');
  });
});
