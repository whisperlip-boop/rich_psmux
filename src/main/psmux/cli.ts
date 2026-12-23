// control mode 밖에서 필요한 psmux CLI 호출(세션 생성·확인·목록). 셸을 거치지 않는 execFile.

import { execFile } from 'node:child_process';

import { log } from '../logger';
import { cleanEnv } from './env';

/** CLI 결과. */
export interface CliResult {
  code: number;
  out: string;
  err: string;
  /** psmux가 실제로 stderr에 쓴 내용(err은 비었을 때 실행 오류 메시지로 채워짐). */
  stderr: string;
  /** 제한 시간을 넘겨 프로세스가 강제 종료됐는지. */
  timedOut: boolean;
  /** 프로세스가 실제로 실행돼 종료 코드를 남겼는지(실행 실패·시간 초과·신호 종료면 false, 그때 code는 1로 채운 값). */
  exited: boolean;
  /** 호출부터 끝날 때까지(ms). */
  ms: number;
}

/** 이보다 오래 main을 막은 psmux 프로세스 생성만 로그에 남긴다(ms, 실측 보통 13~60). */
const SLOW_SPAWN_MS = 100;

/**
 * psmux CLI 1회 실행.
 *
 * Args:
 *   psmux: 실행 파일 경로.
 *   args: 인자(셸 해석 없음).
 *   timeoutMs: 제한 시간.
 */
export function psmuxCli(psmux: string, args: string[], timeoutMs = 15000): Promise<CliResult> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    execFile(psmux, args, { env: cleanEnv(), encoding: 'utf8', timeout: timeoutMs, windowsHide: true }, (error, stdout, stderr) => {
      const exited = !error || typeof (error as NodeJS.ErrnoException).code === 'number';
      const code = error ? (exited ? Number((error as NodeJS.ErrnoException).code) : 1) : 0;
      const timedOut = !!error && (error as { killed?: boolean }).killed === true;
      const rawErr = (stderr ?? '').trim();
      resolve({ code, out: (stdout ?? '').trim(), err: rawErr || (error ? error.message : ''), stderr: rawErr, timedOut, exited, ms: Date.now() - t0 });
    });
    // 프로세스 생성(CreateProcess)은 main 스레드를 막는다: 느린 경우만 남겨 기동 지연의 원인인지 로그로 확인한다
    const ms = Date.now() - t0;
    if (ms >= SLOW_SPAWN_MS) log('warn', `psmux ${args[0] ?? ''} spawn blocked main ${ms} ms`);
  });
}

/** 세션 존재 확인(없는 이름으로 -CC 연결하면 새 세션이 생기므로 연결 전에 반드시 확인). */
export async function hasSession(psmux: string, name: string): Promise<boolean> {
  return (await psmuxCli(psmux, ['has-session', '-t', name])).code === 0;
}

/** 세션 존재 확인 결과: unknown은 확인하지 못한 것(없다는 뜻이 아님). */
export type SessionPresence = 'present' | 'missing' | 'unknown';

/**
 * 세션 존재를 세 갈래로 확인한다. 없는 세션의 has-session은 exit 1(실측: 출력 없음)이므로 "없음"은 프로세스가 실제로 exit 1로 끝났을 때만 인정한다
 * (서버가 없을 때 무엇을 쓰는지는 측정하지 않았으므로 출력 내용은 조건으로 쓰지 않는다). 시간 초과(디스크·main 멈춤 때 실제로 있었음)·실행 실패·그 밖의 종료 코드는 unknown이고 경고 로그를 남긴다.
 * 탭을 끝내거나 파일을 지우는 판단은 missing일 때만 한다.
 */
export async function checkSession(psmux: string, name: string): Promise<SessionPresence> {
  const r = await psmuxCli(psmux, ['has-session', '-t', name]);
  if (r.code === 0) return 'present';
  if (r.exited && r.code === 1 && !r.timedOut) return 'missing';
  log('warn', `[${name}] has-session inconclusive: code=${r.code} exited=${r.exited} timedOut=${r.timedOut} elapsed=${r.ms} ms stderr=${r.stderr.slice(0, 120)}${r.stderr ? '' : ` error=${r.err.slice(0, 120)}`}`);
  return 'unknown';
}

/** 세션 이름 목록(조회 전용). */
export async function listSessionNames(psmux: string): Promise<string[]> {
  const r = await psmuxCli(psmux, ['list-sessions', '-F', '#{session_name}']);
  if (r.code !== 0) return [];
  return r.out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}
