// 앱 로그: <앱 데이터>/logs/app.log (5MB 넘으면 app.1.log로 교체). 대화 내용(입출력 본문)은 기록하지 않는다.

import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** 로그 수준. */
export type LogLevel = 'info' | 'warn' | 'error';

const MAX_BYTES = 5 * 1024 * 1024;
let logFile: string | null = null;
let echo = false;
/** 느린 app.log 쓰기 경고 줄(다음 줄과 함께 쓴다). */
let slowNote = '';

/** 동기 파일 I/O가 이보다 오래 걸리면 경고 한 줄(2026-12-14 창 사라짐 진단: main 멈춤이 파일 I/O에서 오는지). */
export const SLOW_IO_MS = 1000;

/** 느린 동기 파일 I/O 경고 문구(빠르면 null). kind는 파일 종류만 받는다(경로를 남기지 않음). */
export function slowIoNote(kind: string, ms: number, bytes: number): string | null {
  return ms > SLOW_IO_MS ? `slow sync file I/O: ${kind} took ${ms} ms (file ${bytes} bytes)` : null;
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
  const head = parts.map((p) => `${esc(p)}[\\\\/]+`).join('');
  // MSYS·WSL 표기(/c/Users/…, /mnt/c/Users/…)도: 드라이브 문자는 사용자 폴더의 것
  const drive = /^[A-Za-z]:$/.test(parts[0] ?? '') ? `|(?:/mnt)?/${parts[0][0]}/${parts.slice(1).map((p) => `${esc(p)}/+`).join('')}` : '';
  // 8.3 형태는 부모가 두 단계 이상(C:\Users)일 때만: 부모가 없거나 드라이브뿐이면 `blocked ~5 s`·C:\PROGRA~1까지 가린다
  const short = parts.length >= 2 ? '|[^\\\\/~.]{1,6}~\\d+(?:\\.[^\\\\/.\\s]{1,3})?' : ''; // 확장자(FIRST~1.LAS)까지
  const path = `(?:${head}${drive})(?:${esc(last)}(?![A-Za-z0-9_~]|[.-][A-Za-z0-9_~])${short})`;
  // projects 아래 폴더 이름(claudeHome.projectDirName 규칙: 영숫자 아닌 글자 → '-')도. 이름에 영숫자가 없으면 이름이 드러나지 않아 뺀다
  const encoded = /[A-Za-z0-9]/.test(last) ? `|${[...parts, last].join('\\').replace(/[^A-Za-z0-9]/g, '-')}(?![A-Za-z0-9])` : '';
  // file URL의 퍼센트 인코딩 표기(file:///C:/Users/John%20Smith): 공백·영어 밖 글자가 든 이름일 때만 위 표기와 다르다
  const slashed = [...parts, last].join('/');
  let url = slashed;
  try {
    url = encodeURI(slashed);
  } catch { /* 짝 잃은 서로게이트가 든 이름: 이 표기만 건너뛰고 나머지 표기는 가린다 */ }
  const fileUrl = url !== slashed ? `|${esc(url)}(?![A-Za-z0-9_~%]|[.-][A-Za-z0-9_~])` : '';
  const re = new RegExp(`${path}${encoded}${fileUrl}`, 'gi');
  return (v) => v.replace(re, '%USERPROFILE%');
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
  mkdirSync(dir, { recursive: true });
  logFile = join(dir, 'app.log');
  echo = echoToConsole;
}

/** 로그 파일 경로(initLogger 전이면 null). main 스레드 밖 감시 워커가 같은 파일에 쓰려고 쓴다. */
export function logFilePath(): string | null {
  return logFile;
}

/** 한 줄 기록. 기록 실패는 앱 동작을 막지 않는다. */
export function log(level: LogLevel, msg: string): void {
  let text = msg;
  try {
    text = hideHome(msg);
  } catch { /* 가리기 실패해도 줄은 남긴다 */ }
  const line = `${new Date().toISOString()} [${level}] ${text}\n`;
  if (echo || !logFile) (level === 'error' ? console.error : console.log)(line.trimEnd());
  if (!logFile) return;
  try {
    const t0 = Date.now();
    let size = 0;
    try {
      size = statSync(logFile).size;
      if (size > MAX_BYTES) renameSync(logFile, logFile.replace(/\.log$/, '.1.log'));
    } catch { /* 파일 없음 */ }
    appendFileSync(logFile, slowNote + line);
    slowNote = '';
    // log()를 다시 부르거나 느린 디스크에 동기 쓰기를 한 번 더 하지 않게 경고는 다음 줄과 함께 쓴다
    const note = slowIoNote('app log', Date.now() - t0, size);
    if (note) slowNote = `${new Date().toISOString()} [warn] ${note}\n`;
  } catch { /* 디스크 오류 무시 */ }
}

/** 예외 메시지만 꺼낸다(스택은 error 수준에서만). */
export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
