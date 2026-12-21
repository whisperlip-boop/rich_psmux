// 앱이 멈추거나 사라졌을 때 원인을 app.log에서 찾기 위한 진단 도우미(Electron 의존 없음, 단위 테스트 대상).

import { readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

import type { ProcessMetric } from 'electron';

import { errMsg, homeMask, log, logFilePath, slowIoNote } from './logger';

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

/**
 * 다른 실행의 명령줄 요약(누가 띄웠는지 진단용): 최대 8개, 각 120자, 사용자 폴더는 %USERPROFILE%로 가린다. 줄바꿈 등은 JSON으로 이스케이프.
 *
 * Args:
 *   items: argv 또는 작업 폴더.
 *   home: 사용자 폴더(os.homedir()).
 */
export function argvSummary(items: readonly string[], home: string): string {
  const hide = homeMask(home);
  const shown = items.slice(0, 8).map((v) => hide(String(v)).slice(0, 120));
  return JSON.stringify(shown) + (items.length > 8 ? ` +${items.length - 8} more` : '');
}

/** fs 오류는 코드만 남긴다(메시지에는 사용자 폴더 아래 전체 경로가 들어 있다). 코드가 없으면 메시지. */
export function errCode(e: unknown): string {
  return (e as NodeJS.ErrnoException | null)?.code ?? errMsg(e);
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
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('warn', `run marker read failed: ${errCode(e)}`);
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
    log('warn', `run marker write failed: ${errCode(e)}`);
  }
}

/**
 * 정상 종료(before-quit·will-quit·session-end) 때 이 실행이 쓴 표지만 지운다. 종료가 늦어지는 사이 잠금을 넘겨받은 새 실행의
 * 표지를 지우지 않게 pid를 본다(지우면 그 다음 기동이 비정상 종료를 놓침). 못 읽거나 깨진 표지는 예전처럼 지운다. 실패는 기록만.
 *
 * Args:
 *   file: 표지 경로.
 *   pid: 이 실행의 pid.
 */
export function clearRunMarker(file: string, pid: number): void {
  let owner = NaN;
  try {
    owner = Number((JSON.parse(readFileSync(file, 'utf8')) as { pid?: unknown }).pid);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
  }
  if (Number.isFinite(owner) && owner !== pid) {
    log('info', `run marker kept (written by pid ${owner}, not this instance)`);
    return;
  }
  try {
    unlinkSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('warn', `run marker delete failed: ${errCode(e)}`);
  }
}

/**
 * 크래시 덤프(*.dmp)를 최신 keep개만 남긴다. 업로드하지 않는 덤프를 Crashpad가 스스로 지우는지 확인하지 못해 직접 정리한다.
 * Crashpad 처리기가 시작되기 전에 부른다. 덤프가 있으면 개수·최신 시각을 1줄 남기고, 실패는 기록만 한다.
 *
 * Args:
 *   dir: 덤프 폴더(<crashDumps>/reports).
 *   keep: 남길 개수.
 */
export function pruneCrashDumps(dir: string, keep: number): void {
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.dmp'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('warn', `crash dump list failed: ${errCode(e)}`);
    return;
  }
  const files: { p: string; t: number }[] = [];
  for (const n of names) {
    try {
      files.push({ p: join(dir, n), t: statSync(join(dir, n)).mtimeMs });
    } catch { /* 그사이 사라짐 */ }
  }
  if (files.length === 0) return;
  files.sort((a, b) => b.t - a.t);
  let removed = 0;
  for (const f of files.slice(keep)) {
    try {
      unlinkSync(f.p);
      removed++;
    } catch (e) {
      log('warn', `crash dump delete failed: ${errCode(e)}`);
    }
  }
  log('info', `crash dumps: ${files.length} on disk (newest ${new Date(files[0].t).toISOString()}), removed ${removed} beyond the newest ${keep}`);
}

/**
 * 진단 내보내기용 크래시 덤프 목록: `이름  크기 bytes  수정 시각`, 최신 먼저. 덤프 내용은 읽지 않는다.
 *
 * Returns:
 *   줄 목록. 없으면 ['(none)'], 목록 실패면 ['(list failed: 코드)'].
 */
export function listCrashDumps(dir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.dmp'));
  } catch (e) {
    return [(e as NodeJS.ErrnoException).code === 'ENOENT' ? '(none)' : `(list failed: ${errCode(e)})`];
  }
  const files: { n: string; size: number; t: number }[] = [];
  for (const n of names) {
    try {
      const st = statSync(join(dir, n));
      files.push({ n, size: st.size, t: st.mtimeMs });
    } catch { /* 그사이 사라짐 */ }
  }
  if (files.length === 0) return ['(none)'];
  files.sort((a, b) => b.t - a.t);
  return files.map((f) => `${f.n}  ${f.size} bytes  ${new Date(f.t).toISOString()}`);
}

/** 진단 내보내기에 넣을 로그 파일마다의 최대 크기(끝부분, 5 MiB). */
export const DIAG_LOG_TAIL_BYTES = 5 * 1024 * 1024;

/**
 * 파일 끝 maxBytes 이하를 UTF-8로 읽는다. 앞을 잘랐으면 첫 줄바꿈 뒤부터(잘린 줄·쪼개진 글자를 버린다).
 *
 * Returns:
 *   내용(앞을 잘랐는데 창 안에 줄바꿈이 없으면 생략 표시 한 줄), 파일이 없으면 null. 그 밖의 읽기 오류는 던진다.
 */
export async function readTail(file: string, maxBytes: number): Promise<string | null> {
  let fh: FileHandle;
  try {
    fh = await open(file, 'r');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  try {
    const size = (await fh.stat()).size;
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    const { bytesRead } = await fh.read(buf, 0, buf.length, start);
    const got = buf.subarray(0, bytesRead);
    if (start === 0) return got.toString('utf8');
    const nl = got.indexOf(0x0a);
    // 창 안에 줄바꿈이 없으면 잘린 한 줄뿐: 쪼개진 글자·앞이 잘려 가리기를 피한 토큰을 내보내지 않는다
    return nl < 0 ? '(line longer than the tail limit, omitted)' : got.subarray(nl + 1).toString('utf8');
  } finally {
    await fh.close();
  }
}

/** 인증 정보처럼 보이는 값을 <redacted>로(진단 내보내기의 안전망: 지금 log()가 토큰을 쓰는 곳은 없다). */
export function secretMask(s: string): string {
  // 구분자 뒤 공백은 한 칸까지만(` ?`, KEY_QUOTED만 공백·탭 8개까지): 값이 빈 `token=` 다음 줄·다음 낱말을 가리지 않게. 따옴표 앞 `\`는 이스케이프된 JSON(`{\"accessToken\":\"x\"}`)
  return s
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, '<redacted>')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, '<redacted>')
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '<redacted>')
    // 반복 길이 제한·연속 문자열 맨 앞에서만 시작: `a-a-a…`·`eyJ-eyJ-…` 같은 긴 줄에서 시작점마다 끝까지 훑는 이차 시간을 막는다
    .replace(/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '<redacted>')
    // URL 속 자격 증명(scheme://user:pass@host): 비밀번호만. `://`에서 시작해 앞 글자(-xhttp, 2.https, 긴 scheme)와 무관하다
    .replace(/(:\/\/[^\s:@/]+:)[^\s@/]+@/g, '$1<redacted>@')
    .replace(/\b(authorization\\?["']? ?[:=] ?\\?["']?)(?:(?:bearer|basic) +)?[^\s"',;\\]+/gi, '$1<redacted>')
    // 헤더 밖의 Bearer는 인증 방식 표기(대문자 B)와 토큰 모양(16자 이상)일 때만: 산문의 "bearer of"는 그대로
    .replace(/\b(Bearer +)[A-Za-z0-9._~+/-]{16,}=*/g, '$1<redacted>')
    // 쿠키 값은 `a=1; b=2`처럼 이어지므로 줄 끝까지
    .replace(/\b((?:set-)?cookie\\?["']? ?[:=] ?)[^\r\n]+/gi, '$1<redacted>')
    // 키 규칙은 두 번: 한 낱말 값(KEY_WORD) 다음에 따옴표 값·넓은 구분자(KEY_QUOTED). 뒤 단계는 <redacted>를 더할 뿐이라
    // 넓은 매치가 다음 키를 먹어 그 값이 남는 일(password: "a token": "x")이 없다
    .replace(KEY_WORD, keyValue)
    .replace(KEY_QUOTED, keyValue);
}

// 키워드에서 바로 시작한다(앞 낱말은 어차피 그대로 둔다): 긴 키(ENV_…_ACCESS_TOKEN)도 걸리고, 글자 줄에서 시작점마다 되짚지 않는다.
// 키워드 뒤 숫자 꼬리(token2, api_key_2)까지. 글자 꼬리는 받지 않는다(secretary, tokens)
const SECRET_KEY = String.raw`((?:token|secret(?:[_-]?(?:access[_-]?)?key)?|password|passwd|passphrase|pwd|credentials?|private[_-]?key|access[_-]?key|api[_-]?key)(?:[_-]?\d{1,3})?)`;
/** 구분자 뒤 공백 한 칸, 값은 한 낱말. */
const KEY_WORD = new RegExp(String.raw`${SECRET_KEY}(\\?["']? ?[:=] ?\\?["']?)([^\s"',;&<\\]+)`, 'gi');
/**
 * 구분자 뒤 공백·탭 8개까지(줄 맞춤 `password:   x`, 줄바꿈은 넘지 않는다). 따옴표로 연 값은 닫는 따옴표까지(공백 포함, 이스케이프된
 * 따옴표는 건너뛴다), 닫지 않았으면 줄 끝까지. 이스케이프된 JSON(\")은 \\\"가 값 안 따옴표·\"가 닫는 따옴표(\t 같은 한 겹 이스케이프는 값).
 * 따옴표 분기는 서로 다른 첫 글자로만 갈려 되짚지 않는다(값 길이에 선형).
 */
const KEY_QUOTED = new RegExp(String.raw`${SECRET_KEY}(\\?["']? ?[:=][ \t]{0,8}\\?["']?)((?<=\\")(?:[^"\\\r\n]|\\\\(?:\\\\|\\"|[^"\\\r\n])|\\[^"\\\r\n])+|(?<=[^\\]")(?:[^"\\\r\n]|\\.)+|(?<=')(?:[^'\\\r\n]|\\.)+|[^\s"',;&<\\]+)`, 'gi');

/** 키 규칙의 바꿈: 값만 가리고, 개수·앱 이유 문구는 남긴다. */
function keyValue(m: string, k: string, sep: string, v: string, off: number, all: string): string {
  // input_tokens=12 같은 개수는 값이 숫자뿐이라 남긴다
  if (/tokens?$/i.test(k) && /^\d+$/.test(v)) return m;
  // 앱이 스스로 남기는 이유 문구(usage.ts "credentials: file not found" 등)는 비밀이 아니다
  if (/^credentials?$/i.test(k)) {
    APP_CRED_REASON.lastIndex = off + k.length + sep.length;
    if (APP_CRED_REASON.test(all)) return m;
  }
  return `${k}${sep}<redacted>`;
}

/** usage.ts가 쓰는 "credentials: …" 이유 문구의 시작(sticky: 값 자리에서만 본다). */
const APP_CRED_REASON = /(?:file not found|no usable access token|token expired|unreadable \()/y;

/**
 * 진단 내보내기 파일 내용: 머리글, 크래시 덤프 목록, 로그 꼬리 순. 전체를 사용자 폴더 가리기(옛 줄·워커 줄은 가리지 않고 쓰였다) →
 * secretMask 순으로 한 번 더 거른다.
 *
 * Args:
 *   header: 머리글 줄(버전 등, 호스트·사용자 이름 없음).
 *   dumps: listCrashDumps 결과.
 *   logs: 이름과 내용(없으면 null → '(missing)').
 *   home: 사용자 폴더(os.homedir()).
 */
export function diagnosticsText(header: readonly string[], dumps: readonly string[], logs: readonly { name: string; text: string | null }[], home: string): string {
  const parts = [...header, '', '== crash dumps ==', ...dumps];
  for (const l of logs) parts.push('', `== ${l.name} ==`, l.text === null ? '(missing)' : l.text.replace(/\n$/, ''));
  // 1.1.3 이하 control mode 줄은 큐 머리 명령의 인자(입력한 글자)·응답 블록 본문(칸 내용)을 담았다: 그 자리부터 줄 끝까지 뺀다.
  // 명령 이름은 남기고, 1.1.4 형태(`(head: list-panes)`, `head=send-keys #5`)는 인자가 없어 그대로 둔다
  const text = parts.join('\n')
    .replace(/( lines \[)[^\n]*/g, '$1<omitted>')
    .replace(/( head=|\(head: )([A-Za-z-]+) (?!#[\w-]*(?:\n|$))[^\n]*/g, '$1$2 <omitted>');
  return secretMask(homeMask(home)(`${text}\n`));
}

/**
 * 단일 실행 잠금을 다시 시도한다(동기). 첫 시도가 실패한 뒤에만 부른다.
 *
 * Args:
 *   tryLock: 잠금 요청(attempt = 1부터 재시도 번호). 얻으면 true.
 *   sleep: 동기 대기.
 *   now: 현재 시각(ms).
 *   stepMs: 시도 간격.
 *   maxMs: 최대 대기. 다음 시도가 이 시간을 넘기면 멈춘다.
 *   stop: 대기마다 시도 전에 확인. true면 더 기다리지 않는다(실행 중인 앱이 이 실행을 받았다고 알림).
 *     끝내 못 얻으면 마지막 요청의 답을 읽게 한 번 더 부른다(결과는 쓰지 않음, 호출 쪽이 답을 기록).
 *
 * Returns:
 *   잠금을 얻기까지 걸린 ms, 끝내 못 얻었거나 stop이면 null.
 */
export function retryLock(tryLock: (attempt: number) => boolean, sleep: (ms: number) => void, now: () => number, stepMs: number, maxMs: number, stop: () => boolean = () => false): number | null {
  const t0 = now();
  for (let attempt = 1; now() - t0 + stepMs <= maxMs; attempt++) {
    sleep(stepMs);
    if (stop()) return null;
    if (tryLock(attempt)) return now() - t0;
  }
  stop(); // 루프 안의 stop()은 요청 전에만 돌아 마지막 요청의 답을 읽지 못한다
  return null;
}

/**
 * 잠금을 끝내 못 얻은 실행이 "실행 중인 앱이 응답하지 않음" 안내를 띄울지. 재시도를 끝까지 했고(retryLock이 돌았음),
 * 확인 파일을 믿을 수 있는데(옛 확인을 지웠음) 확인이 오지 않았을 때만. 아무것도 끝내지 않는다.
 *
 * Args:
 *   retried: 재시도가 돌았는지(hasSingleInstanceLock 가드를 지났고 retryLock이 던지지 않음).
 *   ackTrusted: 이 pid의 옛 확인 파일을 지웠는지.
 *   acked: 실행 중인 앱이 확인을 썼는지(busy 확인 포함: 기동·종료 중이어도 앱은 응답하고 있다).
 */
export function lockNoAnswer(retried: boolean, ackTrusted: boolean, acked: boolean): boolean {
  return retried && ackTrusted && !acked;
}

/** 기동·종료 중이라고(busy) 답하는 최대 시간(ms). 이보다 길면 멈춘 것으로 보고 답하지 않아 거절된 실행이 "응답 없음" 안내를 띄운다. */
export const LOCK_BUSY_MAX_MS = 60_000;

/**
 * 실행 중인 앱이 second-instance에 줄 답. 창이 떠 있으면 'ok', 기동(창 전)·종료가 LOCK_BUSY_MAX_MS 안이면 'busy',
 * 그보다 길면(창을 만들기 전에 기동이 멈춤 등) null(답하지 않음).
 *
 * Args:
 *   hasWindow: 창이 있는지.
 *   upMs: 프로세스 시작부터 지난 ms(ready 전 기동도 포함).
 *   quitMs: 종료 시작부터 지난 ms. 종료 중이 아니면 null.
 */
export function lockAnswer(hasWindow: boolean, upMs: number, quitMs: number | null): 'ok' | 'busy' | null {
  if (quitMs !== null) return quitMs < LOCK_BUSY_MAX_MS ? 'busy' : null;
  if (hasWindow) return 'ok';
  return upMs < LOCK_BUSY_MAX_MS ? 'busy' : null;
}

/** 거절된 실행이 busy 답을 믿는 시간(ms): 마지막 busy 뒤로 이만큼 새 답이 없으면 응답하지 않는 것으로 본다(답 뒤에 멈춘 앱). */
export const LOCK_BUSY_FRESH_MS = 2000;

/** 마지막 busy 답(lastBusyAt, 없으면 null)이 아직 믿을 만한지. */
export function busyFresh(lastBusyAt: number | null, now: number): boolean {
  return lastBusyAt !== null && now - lastBusyAt < LOCK_BUSY_FRESH_MS;
}

/** 거절된 실행 하나의 확인 파일(<앱 데이터>/lock-ack-<pid>). 실행마다 따로 두어 여러 실행이 서로의 확인을 덮어쓰지 않는다. */
const ackFile = (dir: string, pid: number): string => join(dir, `lock-ack-${pid}`);

/**
 * 실행 중인 앱 쪽: 잠금에 거절된 실행에게 "받았다"를 알리는 확인 파일 쓰기(그 실행의 pid 이름, 내용도 pid).
 * busy(창이 아직 없거나 종료 중)면 내용이 `<pid> busy`: 거절된 실행은 기다리기를 계속하되 "응답 없음" 안내는 띄우지 않는다.
 * 쓰기 실패는 처음 한 번만 기록하고, 그 실행은 예전처럼 재시도 끝까지 기다린다.
 *
 * Args:
 *   dir: 앱 데이터 폴더.
 */
export function lockAckWriter(dir: string): (pid: unknown, busy?: boolean) => void {
  let warned = false;
  return (pid, busy = false) => {
    // 다른 프로세스가 보낸 값이고 파일 이름이 된다: 양의 정수만 쓴다(1.1.2 이하는 pid를 보내지 않는다)
    if (!Number.isSafeInteger(pid) || (pid as number) <= 0) return;
    const t0 = Date.now();
    try {
      // 1.1.4 이하의 거절된 실행은 내용이 pid와 같을 때만 확인으로 보므로 busy는 예전처럼 끝까지 기다린다
      writeFileSync(ackFile(dir, pid as number), busy ? `${pid} busy` : String(pid));
    } catch (e) {
      if (!warned) log('warn', `single-instance ack write failed: ${errCode(e)}`);
      warned = true;
    }
    const note = slowIoNote('lock ack write', Date.now() - t0, 0);
    if (note) log('warn', note);
  };
}

/**
 * 거절된 실행 쪽: 이 실행의 확인 파일 상태. 첫 요청 전에 clearLockAcks(dir, pid)로 지워 둬야 한다(pid 재사용으로 남은 옛 확인).
 * 파일 없음은 정상(아직 확인 전). 그 밖의 읽기 실패는 처음 한 번만 기록하고 null.
 * busy는 읽은 뒤 지운다: 재시도마다 새 답이 있어야 busy로 보고, 멈춘 앱이 남긴 옛 busy를 계속 읽지 않는다.
 *
 * Args:
 *   dir: 앱 데이터 폴더.
 *   pid: 이 실행의 pid.
 *
 * Returns:
 *   'ok'(창이 떠 있는 앱이 받음), 'busy'(앱은 응답하지만 기동·종료 중), 확인이 없거나 읽을 수 없으면 null.
 */
export function lockAckReader(dir: string, pid: number): () => 'ok' | 'busy' | null {
  let warned = false;
  return () => {
    try {
      const s = readFileSync(ackFile(dir, pid), 'utf8').trim();
      if (s !== `${pid} busy`) return s === String(pid) ? 'ok' : null;
      try {
        unlinkSync(ackFile(dir, pid));
      } catch { /* 못 지우면 다음 읽기에서 다시 busy: 예전처럼 안내 없이 끝날 뿐 */ }
      return 'busy';
    } catch (e) {
      if (!warned && (e as NodeJS.ErrnoException).code !== 'ENOENT') {
        warned = true;
        log('warn', `single-instance ack read failed: ${errCode(e)}`);
      }
      return null;
    }
  };
}

/**
 * 확인 파일 지우기: pid가 있으면 그 실행의 것만(거절된 실행이 요청 전·끝날 때), 없으면 전부(잠금을 얻은 앱이 기동 때, 쌓이지 않게).
 * 실패(없음 제외)는 한 번만 기록한다.
 *
 * Returns:
 *   남은 파일이 없으면 true. false면 옛 확인이 남았을 수 있어 확인을 믿지 않는다.
 */
export function clearLockAcks(dir: string, pid?: number): boolean {
  let names: string[];
  try {
    names = pid === undefined ? readdirSync(dir).filter((n) => /^lock-ack(-\d+)?$/.test(n)) : [`lock-ack-${pid}`];
  } catch (e) {
    log('warn', `single-instance ack list failed: ${errCode(e)}`);
    return false;
  }
  let ok = true;
  for (const n of names) {
    try {
      unlinkSync(join(dir, n));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
      if (ok) log('warn', `single-instance ack delete failed: ${errCode(e)}`);
      ok = false;
    }
  }
  return ok;
}

/** main 스레드 멈춤 감시 상태(감시 워커가 1 s마다 갱신). */
export interface HangState {
  /** 마지막으로 본 심장박동 카운터. */
  beat: number;
  /** 박동 없이 연속으로 깬 횟수(≈초). */
  missed: number;
  /** 다음 줄을 남길 missed 값(5, 10, 20, 40 ...). */
  next: number;
  /** 마지막으로 박동을 본 시각(ms). */
  since: number;
}

/**
 * 감시 워커가 1 s마다 깰 때 부른다. 남길 줄(없으면 null)을 돌려주고 s를 갱신한다.
 * 멈춤 길이는 벽시계 차이가 아니라 박동 없이 깬 횟수로 센다: 절전·시계 변경은 한 번 빠진 박동으로만 보여 줄이 남지 않는다.
 * 워커 소스에 toString으로 들어가므로 바깥 식별자(상수·import)를 쓰지 않는다.
 * 보장 범위: 첫 줄은 멈춤 시작 4~6 s 뒤에 나오므로 6 s 이상 멈춤만 줄이 확실하다. "~N s"는 실제보다 최대 2 s 짧거나 1 s 길 수 있다
 * (정확한 ms는 lag probe 줄). "since"는 워커가 마지막으로 박동을 본 깨어남이라 실제 시작보다 ±1 s.
 * 프로세스 전체가 처음 4~6 s 안에 얼거나 죽으면, 그리고 단일 실행 잠금을 얻기 전(거절된 실행 포함)에는 줄이 없다.
 *
 * Args:
 *   s: 감시 상태(제자리 갱신).
 *   beat: 지금 심장박동 카운터.
 *   now: 지금 시각(ms, 줄에 넣는 시작 시각에만 쓴다).
 */
export function hangStep(s: HangState, beat: number, now: number): string | null {
  if (beat !== s.beat) {
    const back = s.missed >= 5 ? `main thread responsive again after ~${s.missed} s blocked (no heartbeat since ${new Date(s.since).toISOString()})` : null;
    s.beat = beat;
    s.missed = 0;
    s.next = 5;
    s.since = now;
    return back;
  }
  if (++s.missed < s.next) return null;
  s.next *= 2;
  return `main thread blocked ~${s.missed} s (no heartbeat since ${new Date(s.since).toISOString()})`;
}

/**
 * 감시 워커 소스. 별도 파일 대신 eval 소스로 둬 esbuild 번들·asar 안에서도 경로 걱정 없이 로드된다.
 * 1 s마다 깨어 박동을 비교하고, 줄마다 appendFileSync 한 번(log()와 같은 형식)으로 쓴다. 쓰기 실패는 무시(logger와 같음).
 * shortcut: 로그 교체(5MB)는 main의 log()만 한다. 워커 줄은 많아야 몇 줄이라 그대로 둔다.
 */
export const HANG_WATCH_SRC = `
const { workerData } = require('node:worker_threads');
const { appendFileSync } = require('node:fs');
const hangStep = ${hangStep.toString()};
const beats = new Int32Array(workerData.sab);
const s = { beat: Atomics.load(beats, 0), missed: 0, next: 5, since: Date.now() };
for (;;) {
  Atomics.wait(beats, 1, 0, 1000);
  const line = hangStep(s, Atomics.load(beats, 0), Date.now());
  if (!line) continue;
  try {
    appendFileSync(workerData.file, new Date().toISOString() + ' [warn] ' + line + '\\n');
  } catch { /* 디스크 오류 무시 */ }
}`;

/**
 * main 스레드 멈춤을 main 밖(워커 스레드)에서 기록한다. main이 멈춘 채 강제 종료돼도 줄이 이미 디스크에 있게.
 * 관찰만 한다: 아무것도 끝내거나 다시 띄우지 않는다. 워커는 종료를 붙잡지 않는다(unref). 워커 오류는 1줄 남기고 감시만 멈춘다.
 * 돌려준 함수(심장박동)를 main이 1 s 이하 간격으로 불러야 한다. 잠금을 얻은 직후(ready 전) 한 번만 시작한다:
 * 거절된 실행은 retryLock에서 일부러 잠들어 공용 app.log에 거짓 멈춤 줄을 남기므로 시작하지 않는다.
 */
export function startHangWatch(): () => void {
  const file = logFilePath();
  if (!file) return () => {};
  try {
    const beats = new Int32Array(new SharedArrayBuffer(8)); // [0] 박동 카운터, [1] 워커가 잠드는 자리(늘 0)
    const w = new Worker(HANG_WATCH_SRC, { eval: true, workerData: { sab: beats.buffer, file } });
    w.on('error', (e) => log('warn', `hang watch stopped: ${errMsg(e)}`));
    w.unref();
    return () => void Atomics.add(beats, 0, 1);
  } catch (e) {
    log('warn', `hang watch not started: ${errMsg(e)}`);
    return () => {};
  }
}
