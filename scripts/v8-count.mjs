// V8 측정(1.1.2 C1, 임시): hook 기록 파일을 대화(sid)별로 세어 서브에이전트 표시(sub)가 믿을 만한지 본다.
// 출력에는 이벤트 이름·도구 이름·agent 유형·개수·시각만 쓴다(sid·경로·본문 없음). 결정 후 지운다.
// 사용: node scripts/v8-count.mjs <hooks/<세션>.events.jsonl> [더 많은 파일...]

import { readFileSync } from 'node:fs';

const files = process.argv.slice(2);
if (files.length === 0) {
  console.error('usage: node scripts/v8-count.mjs <events.jsonl> [...]');
  process.exit(2);
}

/** @type {Map<string, object[]>} */
const runs = new Map();
let bad = 0;
for (const f of files) {
  for (const line of readFileSync(f, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let r;
    try { r = JSON.parse(line); } catch { bad++; continue; }
    if (typeof r?.event !== 'string' || typeof r.t !== 'number') { bad++; continue; }
    const key = typeof r.sid === 'string' ? r.sid : '(no sid)';
    if (!runs.has(key)) runs.set(key, []);
    runs.get(key).push(r);
  }
}

const clock = (t) => new Date(t).toTimeString().slice(0, 8);
const typeOf = (r) => (typeof r.agentType === 'string' ? r.agentType.replace(/[^\w.-]/g, '?').slice(0, 40) : '-');
let n = 0;
for (const recs of [...runs.values()].sort((a, b) => a[0].t - b[0].t)) {
  recs.sort((a, b) => a.t - b.t);
  n++;
  // 리드 유형 = sub가 false인 Stop에 붙은 유형(리드는 --agent로 떠서 Stop에 자기 유형이 있다)
  const leadStop = recs.find((r) => r.event === 'Stop' && r.sub === false);
  const leadType = leadStop ? typeOf(leadStop) : '?';
  const counts = new Map();
  let noSub = 0, subStarts = 0, afterStop = 0, suspect = 0, subStop = 0, leadIdle = false;
  for (const r of recs) {
    const k = `${r.event}${r.toolName ? `(${r.toolName})` : ''} sub=${r.sub ?? 'none'} type=${typeOf(r)}`;
    counts.set(k, (counts.get(k) ?? 0) + 1);
    if (typeof r.sub !== 'boolean') { noSub++; continue; }
    if (r.sub) {
      if (r.event === 'Stop') subStop++;
      if (r.event !== 'PreToolUse') continue;
      subStarts++;
      if (leadIdle) afterStop++;
    } else {
      if (r.event === 'Stop') leadIdle = true;
      else if (r.event === 'UserPromptSubmit' || r.event === 'PreToolUse') leadIdle = false;
      // sub=false인데 리드와 다른 유형의 도구 기록 = 서브에이전트 기록을 놓쳤을 가능성
      if ((r.event === 'PreToolUse' || r.event === 'PostToolUse') && leadStop && typeOf(r) !== leadType) suspect++;
    }
  }
  console.log(`run ${n}: start ${clock(recs[0].t)}, ${recs.length} records, lead type ${leadType}`);
  for (const [k, c] of [...counts].sort()) console.log(`  ${String(c).padStart(4)}  ${k}`);
  console.log(`  subagent tool starts (sub=true PreToolUse): ${subStarts}`);
  console.log(`  of those, after the lead's Stop and before its next prompt/tool: ${afterStop}`);
  console.log(`  suspected misses (sub=false tool record, type differs from lead): ${suspect}`);
  console.log(`  Stop with sub=true: ${subStop}`);
  if (noSub) console.log(`  records without sub (probe off or older build): ${noSub}`);
}
if (bad) console.log(`unreadable lines: ${bad}`);
