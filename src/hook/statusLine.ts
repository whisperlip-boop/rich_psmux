// Claude Code statusLine 명령으로 실행되는 사용량 기록기. stdin JSON에서 rate_limits(5시간·7일 사용률·재설정 시각)와
// 받은 시각만 앱 데이터 폴더의 usage.json에 원자적으로 기록한다(기존 파일 값에 창별로 합쳐서). 비용·세션 ID·cwd·모델 등 다른 필드는 기록하지 않는다.
// 리드 칸에서 실행될 때만(TMUX_PANE == "%"+리드 칸 번호) context_window 사용률과 대화 ID를 탭별 ctx 파일에 따로 기록한다(합치지 않고 덮어씀).
// stdout에는 아무것도 쓰지 않는다(statusline 표시 없음). 어떤 경우에도 exit 0으로 끝나 Claude 동작을 막지 않는다.
// 사용: <node|electron(ELECTRON_RUN_AS_NODE=1)> statusLine.js <usage.json 경로> [<ctx 파일 경로> <리드 칸 번호(숫자)>]

import { readUsageForMerge, writeTextAtomicSync, writeUsageAtomicSync } from '../main/usageFile';
import { ctxTarget, mergeRecord, parseContextInput, parseStatusLineInput, type CtxRecord } from '../shared/usage';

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
  const raw = Buffer.concat(chunks).toString('utf8');
  const rec = parseStatusLineInput(raw, now);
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
  // rate_limits와 따로(API 키 계정은 rate_limits가 없어도 ctx는 있다). 쓰는 쪽이 리드 하나라 읽지 않고 최신 값으로 덮어쓴다
  const ctxFile = ctxTarget(process.argv.slice(2), process.env);
  const ctx = ctxFile ? parseContextInput(raw) : null;
  if (ctxFile && ctx) {
    const body: CtxRecord = { v: 1, at: now, sid: ctx.sid, pct: ctx.pct };
    try {
      writeTextAtomicSync(ctxFile, JSON.stringify(body));
    } catch { /* 다음 statusline 실행이 다시 쓴다 */ }
  }
  process.exit(0);
});
