// 앱 로그: <앱 데이터>/logs/app.log (5MB 넘으면 app.1.log로 교체). 대화 내용(입출력 본문)은 기록하지 않는다.
// 쓰기는 main 스레드를 막지 않게 비동기(줄을 모아 한 번에 하나씩 이어 쓰기). 종료 경로는 flushLogSync로 남은 줄을 쓴다.

import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { appendFile, rename, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** 로그 수준. */
export type LogLevel = 'info' | 'warn' | 'error';

const MAX_BYTES = 5 * 1024 * 1024;
/** 쓰기 대기 줄 상한(글자 수). 디스크가 멈춰 쓰기가 끝나지 않아도 메모리가 계속 늘지 않게, 넘는 줄은 버리고 개수만 한 줄로 남긴다. */
export const QUEUE_MAX_CHARS = 2 * 1024 * 1024;
let logFile: string | null = null;
let echo = false;
/** 느린 app.log 쓰기 경고 줄(다음 묶음 앞에 쓴다). */
let slowNote = '';
/** app.log 크기: initLogger에서 한 번 stat, 이후 이 프로세스가 쓴 만큼 더한다(감시 워커가 쓴 몇 줄은 세지 않음). */
let size = 0;
/** 아직 쓰기를 시작하지 않은 줄과 그 글자 수. */
let queue: string[] = [];
let queuedChars = 0;
/** 대기 줄이 상한을 넘어 버린 줄 수(다음 묶음 끝에 한 줄로 남긴다). */
let dropped = 0;
/** 진행 중인 비동기 쓰기(한 번에 하나). */
let writing: Promise<void> | null = null;
let drainScheduled = false;

/** 동기 파일 I/O가 이보다 오래 걸리면 경고 한 줄(2026-12-14 창 사라짐 진단: main 멈춤이 파일 I/O에서 오는지). */
export const SLOW_IO_MS = 1000;

/** 느린 파일 I/O 경고 문구(빠르면 null). kind는 파일 종류만 받는다(경로를 남기지 않음). mode async는 main을 막지 않은 비동기 호출(멈춤으로 세지 않게 구분). */
export function slowIoNote(kind: string, ms: number, bytes: number, mode: 'sync' | 'async' = 'sync'): string | null {
  return ms > SLOW_IO_MS ? `slow ${mode} file I/O: ${kind} took ${ms} ms (file ${bytes} bytes)` : null;
}

/**
 * 사용자 폴더를 %USERPROFILE%로 가리는 함수(정규식은 한 번만 만든다, 대소문자 무시): 구분자는 \·/ 둘 다(겹쳐도), 마지막 이름은 8.3 짧은 형태(ABCDEF~1)도.
 * shortcut: 짧은 형태는 같은 부모 아래 아무 `이름~숫자`나 가리고(다른 사용자 폴더도), 부모 폴더의 짧은 형태는 보지 않는다. 오탐이 문제가 되면 GetShortPathName 값과 비교한다.
 *
 * Args:
 *   home: 사용자 폴더(os.homedir()). 비면 그대로 돌려주는 함수.
 */
export function homeMask(home: string): (v: string) => string {
  const parts = home.replace(/[\\/]+$/, '').split(/[\\/]+/);
  const last = parts.pop();
  if (!last) return (v) => v;
  const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // 이름 바로 뒤가 이름 글자면 다른 폴더(C:\Users\abc, ab.old, ab-old)라 가리지 않는다. 문장 끝 '.'·'-'는 이름이 아니다
  // 첫 이름이 빈 사용자 폴더(UNC·POSIX)는 구분자 줄의 첫 글자에서만 시작한다: 줄 가운데 시작점마다 끝까지 훑으면 긴 \ · / 줄에서 이차 시간.
  // 이름 뒤의 구분자 줄은 그 이름이 맞은 곳에서 한 번만 훑으므로 선형
  const head = parts.map((p) => `${p ? esc(p) : '(?<![\\\\/])'}[\\\\/]+`).join('');
  // MSYS·WSL 표기(/c/Users/…, /mnt/c/Users/…)도: 드라이브 문자는 사용자 폴더의 것
  const drive = /^[A-Za-z]:$/.test(parts[0] ?? '') ? `|(?:/mnt)?/${parts[0][0]}/${parts.slice(1).map((p) => `${esc(p)}/+`).join('')}` : '';
  // 8.3 형태는 부모가 두 단계 이상(C:\Users)일 때만: 부모가 없거나 드라이브뿐이면 `blocked ~5 s`·C:\PROGRA~1까지 가린다
  const short = parts.length >= 2 ? '|[^\\\\/~.]{1,6}~\\d+(?:\\.[^\\\\/.\\s]{1,3})?' : ''; // 확장자(FIRST~1.LAS)까지
  const path = `(?:${head}${drive})(?:${esc(last)}(?![A-Za-z0-9_~]|[.-][A-Za-z0-9_~])${short})`;
  // projects 아래 폴더 이름(claudeHome.projectDirName 규칙: 영숫자 아닌 글자 → '-')도. 이름에 영숫자가 없으면 이름이 드러나지 않아 뺀다
  const encoded = /[A-Za-z0-9]/.test(last) ? `|${[...parts, last].join('\\').replace(/[^A-Za-z0-9]/g, '-')}(?![A-Za-z0-9])` : '';
  // 8.3 짧은 경로로 만든 projects 폴더 이름(C--Users-SOMEON-1-proj: '~'·'_'도 '-'): 위 short와 같은 조건·같은 shortcut.
  // 짧은 이름 확장자(-ELS)는 이름에 '.'이 있을 때만: 없으면 뒤의 짧은 폴더 이름(-abc)까지 먹지 않게.
  // 이름 앞 '-'(_someone → -SOMEO-1)는 받되 영숫자가 하나는 있어야 한다(C--Users---1은 그대로)
  const encShort = short ? `|${[...parts, ''].join('\\').replace(/[^A-Za-z0-9]/g, '-')}-{0,5}[A-Za-z0-9][A-Za-z0-9-]{0,5}-\\d+${last.includes('.') ? '(?:-[A-Za-z0-9]{1,3})?' : ''}(?![A-Za-z0-9])` : '';
  // 구분자까지 퍼센트 인코딩한 표기(C%3A%5CUsers%5Csomeone, C:%5CUsers…, %2F, 소문자 hex): 각 이름은 그대로 또는 인코딩한 꼴, 8.3 형태도.
  // 이름 뒤 %20·%80-%FF(공백·영어 밖 글자)는 이름이 이어지는 것(다른 폴더)이라 가리지 않고, 그 밖의 %xx(%5C·%26·%22 등)는 경계다
  const either = (s: string): string => {
    let e = s;
    try {
      e = encodeURIComponent(s);
    } catch { /* 짝 잃은 서로게이트: 인코딩한 꼴만 건너뛴다 */ }
    return e === s ? esc(s) : `(?:${esc(s)}|${esc(e)})`;
  };
  // 구분자는 인코딩한 꼴·그대로인 꼴이 섞여도(VS Code URI file:///c%3A/Users/…). 모두 그대로인 경로는 앞의 path가 먼저 가린다.
  // 첫 이름이 빈 사용자 폴더는 head와 같이 구분자 줄의 첫 글자에서만 시작한다(선형)
  // 8.3 형태는 위 short와 같되 확장자에 '%'를 받지 않는다: 둘째 단계라 첫 단계가 넣은 %USERPROFILE%(SOME_O~1.%US…)를 먹지 않게
  const shortPct = short ? '|[^\\\\/~.]{1,6}~\\d+(?:\\.[^\\\\/.\\s%]{1,3})?' : '';
  const pct = `|${parts.map((p) => `${p ? either(p) : '(?<![\\\\/]|%5C|%2F)'}(?:%5C|%2F|[\\\\/])+`).join('')}(?:${either(last)}(?![A-Za-z0-9_~]|[.-][A-Za-z0-9_~]|%(?:20|[89A-F][0-9A-F]))${shortPct})`;
  // file URL의 퍼센트 인코딩 표기(file:///C:/Users/John%20Smith): 공백·영어 밖 글자가 든 이름일 때만 위 표기와 다르다
  const slashed = [...parts, last].join('/');
  let url = slashed;
  try {
    url = encodeURI(slashed);
  } catch { /* 짝 잃은 서로게이트가 든 이름: 이 표기만 건너뛰고 나머지 표기는 가린다 */ }
  const fileUrl = url !== slashed ? `|${esc(url)}(?![A-Za-z0-9_~%]|[.-][A-Za-z0-9_~])` : '';
  // 1.1.7까지의 표기 먼저, 8.3 projects 이름·인코딩 구분자 표기는 둘째 단계: 둘째 단계는 가리기를 더할 뿐이라
  // 붙어 있는 꼴(C:%5CUsers%5CSOME_O~1.C:\Users\some_one)에서 넓은 매치가 앞 표기를 먹어 이름이 남는 일이 없다
  const re = new RegExp(`${path}${encoded}${fileUrl}`, 'gi');
  const re2 = new RegExp(`${encShort}${pct}`.slice(1), 'gi');
  return (v) => v.replace(re, '%USERPROFILE%').replace(re2, '%USERPROFILE%');
}

/** 모든 줄에서 사용자 폴더를 가린다(app.log는 진단으로 공유될 수 있다). homedir 실패면 가리지 않는다. */
let hideHome: (v: string) => string = (v) => v;
try {
  hideHome = homeMask(homedir());
} catch { /* 사용자 폴더를 모름 */ }

/**
 * 로그 파일 위치를 정한다.
 *
 * Args:
 *   dir: 로그 폴더.
 *   echoToConsole: 콘솔에도 출력(개발용).
 */
export function initLogger(dir: string, echoToConsole = false): void {
  // 다시 부르면(테스트) 남은 줄은 이전 파일에 쓴다
  flushLogSync();
  mkdirSync(dir, { recursive: true });
  logFile = join(dir, 'app.log');
  echo = echoToConsole;
  try {
    size = statSync(logFile).size;
  } catch {
    size = 0; // 파일 없음
  }
}

/** 로그 파일 경로(initLogger 전이면 null). main 스레드 밖 감시 워커가 같은 파일에 쓰려고 쓴다. */
export function logFilePath(): string | null {
  return logFile;
}

/** 한 줄 기록(쓰기 대기열에 넣기만 한다, 시각은 부른 때). 기록 실패는 앱 동작을 막지 않는다. */
export function log(level: LogLevel, msg: string): void {
  let text = msg;
  try {
    text = hideHome(msg);
  } catch { /* 가리기 실패해도 줄은 남긴다 */ }
  const line = `${new Date().toISOString()} [${level}] ${text}\n`;
  if (echo || !logFile) (level === 'error' ? console.error : console.log)(line.trimEnd());
  if (!logFile) return;
  // 한 번 버리기 시작하면 다음 묶음까지 모두 버린다: 짧은 줄이 끼어 "버린 줄" 표시보다 앞에 놓이지 않게
  if (dropped || queuedChars + line.length > QUEUE_MAX_CHARS) {
    dropped++;
  } else {
    queue.push(line);
    queuedChars += line.length;
  }
  // 같은 차례에 부른 줄을 한 번에 쓰게 다음 차례에 시작한다(버린 줄만 있어도: 표시 줄을 쓰고 버리기를 끝내게)
  if (!writing && !drainScheduled) {
    drainScheduled = true;
    setImmediate(drain);
  }
}

/** 쓸 묶음을 꺼낸다: 느림 경고 + 대기 줄 + (버린 줄이 있으면) 그 개수 한 줄. 버린 줄은 대기 줄 뒤·다음 줄 앞의 것이라 순서가 맞다. */
function takeBatch(): string {
  let text = slowNote + queue.join('');
  if (dropped) text += `${new Date().toISOString()} [warn] log: ${dropped} lines dropped (write queue full)\n`;
  slowNote = '';
  queue = [];
  queuedChars = 0;
  dropped = 0;
  return text;
}

/** 교체 파일 이름(app.1.log). */
function rotated(file: string): string {
  return file.replace(/\.log$/, '.1.log');
}

function drain(): void {
  drainScheduled = false;
  if (writing || !logFile || (!queue.length && !dropped && !slowNote)) return;
  const file = logFile;
  // 경고 줄만 쓰는 묶음은 다시 재지 않는다(느린 디스크에서 경고가 경고를 끝없이 부르지 않게)
  const noteOnly = !queue.length && !dropped;
  const text = takeBatch();
  writing = writeBatch(file, text, noteOnly).finally(() => {
    writing = null;
    drain();
  });
}

/** 묶음 하나를 비동기로 쓴다(교체 포함). 느리면 경고를 다음 묶음(줄이 없어도 바로 이어지는 묶음)에 쓴다. Never rejects: 디스크 오류는 무시한다. */
async function writeBatch(file: string, text: string, noteOnly: boolean): Promise<void> {
  const t0 = Date.now();
  const before = size;
  // 5MB를 넘었으면 app.1.log로 교체. 실패하면 다음 묶음에서 다시 시도(파일이 없으면 크기만 0으로)
  // 교체 전에 실제 크기를 다시 본다: 종료 겹침 때 다른 인스턴스가 이미 교체했으면 또 교체해 app.1.log를 덮어쓰지 않는다
  if (size > MAX_BYTES) {
    try {
      const real = (await stat(file)).size;
      if (real > MAX_BYTES) {
        await rename(file, rotated(file));
        size = 0;
      } else {
        size = real;
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') size = 0;
    }
  }
  try {
    await appendFile(file, text);
    size += Buffer.byteLength(text);
  } catch { /* 디스크 오류 무시 */ }
  const note = noteOnly ? null : slowIoNote('app log', Date.now() - t0, before, 'async');
  if (note) slowNote += `${new Date().toISOString()} [warn] ${note}\n`;
}

/** flushLog가 기다리는 최대 시간(ms). 디스크가 멈춰 있어도 진단 내보내기가 멈추지 않게 그 뒤에는 디스크에 있는 것으로 진행한다. */
export const FLUSH_WAIT_MS = 3000;

/** 지금까지 부른 줄이 모두 쓰일 때까지 기다린다(진단 내보내기가 파일을 읽기 전, 테스트). 최대 FLUSH_WAIT_MS, 그 안에 끝나지 않으면 false. */
export async function flushLog(): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const all = (async (): Promise<void> => {
    while (logFile && (writing || queue.length || dropped || slowNote)) {
      if (!writing) drain();
      await writing;
    }
  })();
  const done = await Promise.race([all.then(() => true), new Promise<boolean>((r) => { timer = setTimeout(() => r(false), FLUSH_WAIT_MS); })]);
  clearTimeout(timer);
  return done;
}

/**
 * 아직 쓰기를 시작하지 않은 줄을 동기로 쓴다(프로세스 종료 경로 전용: exit·will-quit·session-end·uncaughtException). 여러 번 불러도 된다.
 * 진행 중인 비동기 묶음은 그대로 둔다: 다시 쓰면 줄이 두 번 남는다. 그 묶음이 종료 전에 끝나지 않으면 잃고, 끝나면 이 줄들보다 뒤에 놓일 수 있다.
 */
export function flushLogSync(): void {
  if (!logFile || (!queue.length && !dropped && !slowNote)) return;
  const text = takeBatch();
  try {
    // 비동기 묶음이 쓰는 중이면 교체하지 않는다: 그 묶음의 rename이 뒤에 와서 방금 만든 app.1.log를 덮어쓸 수 있다
    // 실제 크기를 다시 본다(writeBatch와 같은 이유: 다른 인스턴스가 이미 교체했을 수 있음)
    if (!writing && size > MAX_BYTES) {
      const real = statSync(logFile).size;
      if (real > MAX_BYTES) {
        renameSync(logFile, rotated(logFile));
        size = 0;
      } else {
        size = real;
      }
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') size = 0; // 파일 없음: 다음 줄이 새로 만든다. 그 밖은 다음에 다시
  }
  try {
    appendFileSync(logFile, text);
    size += Buffer.byteLength(text);
  } catch { /* 디스크 오류 무시 */ }
}

/** 예외 메시지만 꺼낸다(스택은 error 수준에서만). */
export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
