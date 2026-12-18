// Claude Code statusLine 명령으로 실행되는 사용량 기록기. stdin JSON에서 rate_limits(5시간·7일 사용률·재설정 시각)와
// 받은 시각만 앱 데이터 폴더의 usage.json에 원자적으로 기록한다(기존 파일 값에 창별로 합쳐서). 비용·세션 ID·cwd·모델 등 다른 필드는 기록하지 않는다.
// stdout에는 아무것도 쓰지 않는다(statusline 표시 없음). 어떤 경우에도 exit 0으로 끝나 Claude 동작을 막지 않는다.
// 사용: <node|electron(ELECTRON_RUN_AS_NODE=1)> statusLine.js <usage.json 경로>

import { readUsageForMerge, writeUsageAtomicSync } from '../main/usageFile';
import { mergeRecord, parseStatusLineInput } from '../shared/usage';

/** stdin 상한. 실제 statusline JSON은 수 KB라 넘으면 기록하지 않고 끝낸다(잘린 JSON을 해석하지 않음). */
const MAX_INPUT = 1024 * 1024;
/** stdin이 끝나지 않을 때 보호 종료 시간. */
const GUARD_MS = 15000;

const out = process.argv[2];
const chunks: Buffer[] = [];
let size = 0;
setTimeout(() => process.exit(0), GUARD_MS);
process.stdin.on('error', () => process.exit(0));
process.stdin.on('data', (d: Buffer) => {
  size += d.length;
  if (size > MAX_INPUT) process.exit(0);
  chunks.push(d);
});
process.stdin.on('end', () => {
  const now = Date.now();
  const rec = parseStatusLineInput(Buffer.concat(chunks).toString('utf8'), now);
  // 파일 값(↻ 결과 또는 다른 세션 기록)에 창별로 합친다: 세션이 캐시한 더 낮은 값이 덮지 않고, 한 창만 든 기록이 다른 창을 지우지 않게.
  // 받아들인 창이 없으면 쓰지 않는다(at을 올리면 옛 값이 방금 받은 값처럼 보임). 동시에 쓰는 세션끼리는 마지막 기록이 이긴다.
  // 지금 파일을 읽지 못하면(잠김·권한) 건너뛴다. 이 프로세스에는 로그가 없다(stdout은 비워야 하고 실패는 조용히 끝낸다)
  const cur = out && rec ? readUsageForMerge(out) : undefined;
  const merged = rec && cur !== undefined ? mergeRecord(cur, rec, now) : null;
  if (out && merged) {
    try {
      writeUsageAtomicSync(out, merged);
    } catch { /* 기록 실패가 Claude 동작을 막지 않게 무시 */ }
  }
  process.exit(0);
});
