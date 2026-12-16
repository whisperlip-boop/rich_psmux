// 대화 기록(JSONL) 한 줄 → 활동 이벤트. 순수 로직. 형식이 문서화되지 않아 모르는 줄·필드는 조용히 건너뛴다.
// 실측(2026-12-02, 키 이름만): 같은 message.id의 줄들은 usage가 같음(709/709) → 첫 줄만 센다. thinking은 대부분 빈 값(1187/1255)
// → 'text'가 대신한다. Bash "Exit code N" 결과는 모두 is_error:true(18/18). SendMessage 입력은 to·message(문자열 또는 객체)·summary.

import { basename, isAbsolute, relative } from 'node:path';

import type { ActivityEvent } from '../../shared/activity';
import { TOOL_USE_ID_RE as ID_RE } from '../../shared/ids';

/** 칸이 정해지기 전 이벤트. */
export type TranscriptEvent = Omit<ActivityEvent, 'pane'>;

/** 줄 사이에 이어지는 해석 상태. */
export interface TranscriptCtx {
  /** 탭 작업 폴더(편집 파일 상대 경로 기준). */
  folder: string;
  /** 이미 센 assistant message.id(usage 중복 제거, 오래된 것부터 지움). */
  seen: Set<string>;
}

const SEEN_MAX = 2000;
const DETAIL_MAX = 120;
const PATH_MAX = 500;
const PROMPT_MAX = 500;
const MESSAGE_MAX = 4000;
const TAIL_MAX = 8000;
const TODOS_MAX = 30;
const TODO_SUBJECT_MAX = 80;
const NAME_MAX = 80;
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : null);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
/** 제어 문자(C0의 줄바꿈·탭 제외, DEL, C1, 줄·문단 구분자, bidi 덮어쓰기·격리)를 지우고 자른다. 잘린 끝의 짝 잃은 서로게이트는 버린다. */
const clean = (s: string, n: number): string =>
  s.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, n).replace(/[\uD800-\uDBFF]$/, '');
/** 한 줄 값(경로·파일 이름): 줄바꿈·탭도 지운다. */
const cleanLine = (s: string, n: number): string => clean(s.replace(/[\n\r\t]/g, ''), n);
/** 첫 비어 있지 않은 줄(≤n). 없으면 undefined. */
function firstLine(v: unknown, n = DETAIL_MAX): string | undefined {
  if (typeof v !== 'string') return undefined;
  const line = v.split(/\r?\n/).find((l) => l.trim());
  return line ? clean(line, n) || undefined : undefined;
}
/** 블록 끝 ≤TAIL_MAX자(추가 기능이 차례 끝 질문을 찾는 데 씀). 길면 앞을 자르고 '…', 자른 앞의 짝 잃은 서로게이트는 버린다. */
function tailOf(s: string): string {
  const c = clean(s, Infinity);
  return c.length <= TAIL_MAX ? c : `…${c.slice(-TAIL_MAX).replace(/^[\uDC00-\uDFFF]/, '')}`;
}
/** 이름 값(도구·hook 이벤트·알림 종류): 첫 줄, 제어 문자 제거, ≤80자. 비면 undefined. */
export const nameOf = (v: unknown): string | undefined => firstLine(v, NAME_MAX);

/** 받아들이는 시각 범위: 2020-01-01 ~ 지금 + 1일. */
export const TIME_MIN = Date.UTC(2020, 0, 1);
const TIME_FUTURE_MS = 24 * 3600 * 1000;
/** 범위 안의 유한한 시각인지. 밖이면 그 이벤트를 버린다(다시 보내기 정렬과 추가 기능의 시간 계산이 깨지지 않게). */
export function saneTime(t: number, now: number): boolean {
  return Number.isFinite(t) && t >= TIME_MIN && t <= now + TIME_FUTURE_MS;
}
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

function toolEvents(b: Obj, t: number, ctx: TranscriptCtx): TranscriptEvent[] {
  const tool = firstLine(b.name, NAME_MAX);
  if (!tool) return [];
  const id = str(b.id);
  const input = obj(b.input) ?? {};
  const base = { t, src: 'transcript' as const, tool, ...(id && ID_RE.test(id) ? { toolUseId: id } : {}) };
  const ev: TranscriptEvent = { ...base, kind: 'toolUse' };
  const file = str(input.file_path) ?? str(input.notebook_path);
  if (file) {
    ev.detail = cleanLine(basename(file), DETAIL_MAX);
    if (EDIT_TOOLS.has(tool)) {
      const rel = relative(ctx.folder, file);
      ev.path = cleanLine(rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : file, PATH_MAX);
    }
  } else if (SHELL_TOOLS.has(tool)) {
    ev.detail = firstLine(input.command);
  } else {
    ev.detail = firstLine(str(input.pattern) ?? str(input.query) ?? str(input.url) ?? str(input.subject) ?? str(input.description) ?? str(input.to));
  }
  if (!ev.detail) delete ev.detail;
  const out = [ev];
  if (tool === 'SendMessage') {
    const to = firstLine(input.to, NAME_MAX);
    const text = str(input.message) ?? str(input.summary);
    if (to) out.push({ ...base, kind: 'message', to, ...(text?.trim() ? { text: clean(text, MESSAGE_MAX) } : {}) });
  } else if (tool === 'TodoWrite' && Array.isArray(input.todos)) {
    const todos = input.todos.slice(0, TODOS_MAX).flatMap((x) => {
      const o = obj(x);
      const subject = firstLine(o?.content ?? o?.subject, TODO_SUBJECT_MAX);
      return subject ? [{ subject, status: firstLine(o?.status, 20) ?? '' }] : [];
    });
    out.push({ ...base, kind: 'todos', todos });
  }
  return out;
}

/**
 * 대화 기록 한 줄을 활동 이벤트로 바꾼다. type이 assistant·user인 줄만 본다(api-request-blob 등 같은 블록을 담은 다른 줄은 무시).
 *
 * Args:
 *   text: JSON 한 줄(잘리지 않은 줄).
 *   ctx: 이어지는 해석 상태(seen을 직접 고친다).
 *   now: timestamp가 없거나 틀릴 때 쓸 시각.
 *
 * Returns:
 *   이벤트 목록(모르는 줄·깨진 줄이면 빈 목록).
 */
export function parseTranscriptLine(text: string, ctx: TranscriptCtx, now: number): TranscriptEvent[] {
  let j: Obj | null;
  try {
    j = obj(JSON.parse(text));
  } catch {
    return [];
  }
  const m = obj(j?.message);
  if (!j || !m || (j.type !== 'assistant' && j.type !== 'user') || j.isMeta === true) return [];
  // timestamp가 없으면 읽은 시각, 있는데 틀리거나 범위 밖이면 줄 전체를 버린다
  const t = j.timestamp === undefined ? now : typeof j.timestamp === 'string' ? Date.parse(j.timestamp) : NaN;
  if (!saneTime(t, now)) return [];
  const out: TranscriptEvent[] = [];
  const blocks = Array.isArray(m.content) ? m.content.map(obj).filter((b): b is Obj => !!b) : [];
  if (j.type === 'assistant') {
    // 응답 하나가 블록마다 한 줄로 나뉘고 usage는 줄마다 같다(실측) → 처음 본 줄만
    const id = str(m.id);
    const u = obj(m.usage);
    if (id && u && !ctx.seen.has(id)) {
      ctx.seen.add(id);
      if (ctx.seen.size > SEEN_MAX) ctx.seen.delete(ctx.seen.values().next().value as string);
      out.push({ t, src: 'transcript', kind: 'usage', tokens: { in: num(u.input_tokens), out: num(u.output_tokens), cacheRead: num(u.cache_read_input_tokens), cacheWrite: num(u.cache_creation_input_tokens) } });
    }
    for (const b of blocks) {
      if (b.type === 'tool_use') out.push(...toolEvents(b, t, ctx));
      else if (b.type === 'thinking' || b.type === 'text') {
        const line = firstLine(b.type === 'thinking' ? b.thinking : b.text);
        if (line) out.push({ t, src: 'transcript', kind: b.type, text: line, ...(b.type === 'text' ? { tail: tailOf(b.text as string) } : {}) });
      }
    }
    return out;
  }
  if (typeof m.content === 'string') {
    if (m.content.trim()) out.push({ t, src: 'transcript', kind: 'userPrompt', text: clean(m.content, PROMPT_MAX) });
    return out;
  }
  let prompt = '';
  for (const b of blocks) {
    if (b.type === 'tool_result') {
      const id = str(b.tool_use_id);
      out.push({ t, src: 'transcript', kind: 'toolResult', ...(id && ID_RE.test(id) ? { toolUseId: id } : {}), ok: b.is_error !== true });
    } else if (b.type === 'text' && !prompt && str(b.text)?.trim()) {
      prompt = b.text as string;
    }
  }
  if (prompt) out.push({ t, src: 'transcript', kind: 'userPrompt', text: clean(prompt, PROMPT_MAX) });
  return out;
}
