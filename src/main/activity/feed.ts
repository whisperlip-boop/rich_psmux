// 탭 하나의 활동 피드: hook 기록(이미 읽은 것) + 대화 기록 꼬리 → ActivityEvent 묶음. 추가 기능이 있을 때만 만든다.
// 대화 기록은 구독 중(사무실 보기가 보일 때)에만 1초마다 읽는다. ~/.claude는 claudeHome.ts로만 읽기 전용 접근.
// 로그에는 이벤트 수·칸·크기만 남기고 경로·발췌(detail·text·tail·todos·path)는 남기지 않는다.

import type { ActivityEvent } from '../../shared/activity';
import { locateTranscript, projectDirName, readProjectRange, statProjectFile } from '../claudeHome';
import { JsonlSplitter } from '../history/lineSplitter';
import { log, type LogLevel } from '../logger';
import type { HookRecord } from '../teams/hookState';
import { nameOf, parseTranscriptLine, saneTime, type TranscriptCtx } from './transcript';

/** 탭당 보관하는 최근 이벤트(구독 때 다시 보냄). */
export const RING_MAX = 500;
/** 대화 기록 확인 간격. */
export const TAIL_MS = 1000;
/** 처음 읽을 때 파일 끝에서 거슬러 읽는 바이트. */
export const INITIAL_TAIL_BYTES = 256 * 1024;
/** 한 번에 파일 하나에서 읽는 최대 바이트(넘게 쌓였으면 앞부분은 건너뜀). */
export const MAX_READ_BYTES = 1024 * 1024;
/** 줄당 보관 바이트. 넘는 줄(큰 도구 결과 등)은 건너뛴다. */
export const MAX_LINE_BYTES = 256 * 1024;
/** 한 번에 읽는 대화 기록 수(칸 수) 상한. */
export const MAX_TAILS = 32;
/** 대화 기록을 찾지 못했을 때 다시 찾기까지(폴더 훑기 반복 방지). */
export const LOCATE_RETRY_MS = 10000;

/** 피드가 쓰는 탭 정보·출구. */
export interface FeedDeps {
  /** 로그 접두어(세션 이름). */
  session: string;
  folder: string;
  /** 지금 있는 칸. */
  livePanes(): string[];
  /** 렌더러로 보낸다(tab:activity). */
  send(events: ActivityEvent[], replay: boolean): void;
  /** 탭이 아직 열려 있는지(닫힌 탭의 타이머 정리). */
  alive(): boolean;
  now?(): number;
  logger?(level: LogLevel, msg: string): void;
}

interface Tail {
  dir: string | null;
  /** 다음 읽을 위치(-1: 아직 안 읽음). */
  off: number;
  /** off가 줄 중간(다음에 첫 개행까지 버림). */
  mid: boolean;
  retryAt: number;
  /** "찾지 못함"을 이미 로그에 남겼는지(10초마다 반복하지 않게). */
  warned: boolean;
}

/**
 * hook 기록 1건 → 이벤트. 이름 값은 대화 기록 쪽과 같은 nameOf(≤80자·제어 문자 제거, 기록 파일은 신뢰하지 않는 입력).
 *
 * Returns:
 *   이벤트. 이벤트 이름이 비거나 시각이 범위 밖(saneTime)이면 null.
 */
export function hookEvent(rec: HookRecord, pane: string, now: number): ActivityEvent | null {
  const event = nameOf(rec.event);
  if (!event || !saneTime(rec.t, now)) return null;
  const nt = nameOf(rec.notificationType);
  const tool = nameOf(rec.toolName);
  return {
    t: rec.t, pane, src: 'hook',
    kind: nt ? `${event}:${nt}` : event,
    ...(tool ? { tool } : {}),
    ...(rec.toolUseId ? { toolUseId: rec.toolUseId } : {}),
    ...(rec.sub ? { sub: true } : {}),
  };
}

/** 탭 하나의 활동 피드. */
export class ActivityFeed {
  private ring: ActivityEvent[] = [];
  /** 칸 → 마지막으로 본 대화 ID(hook 기록 기준, /clear 뒤 새 ID로 바뀜). */
  private paneSid = new Map<string, string>();
  private tails = new Map<string, Tail>();
  private readonly ctx: TranscriptCtx;
  private on = false;
  /** 구독 뒤 다시 보내기를 마쳤는지(그 전 이벤트는 다시 보내기에 들어감). */
  private replayed = false;
  private gen = 0;
  private busy = false;
  private timer: NodeJS.Timeout | null = null;
  private liveCount = 0;
  private liveBatches = 0;

  constructor(private readonly deps: FeedDeps) {
    this.ctx = { folder: deps.folder, seen: new Set() };
  }

  /** 구독 중인지. */
  get subscribed(): boolean {
    return this.on;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private log(level: LogLevel, msg: string): void {
    (this.deps.logger ?? log)(level, `[${this.deps.session}] activity ${msg}`);
  }

  /** TabSession 'hooks' 이벤트: 칸을 찾은 hook 기록. 구독하지 않아도 보관한다(파일 읽기 없음). */
  onHooks(items: { rec: HookRecord; pane: string }[]): void {
    const now = this.now();
    this.push(items.flatMap(({ rec, pane }) => {
      if (rec.sid) this.paneSid.set(pane, rec.sid);
      const ev = hookEvent(rec, pane, now);
      return ev ? [ev] : [];
    }));
  }

  /**
   * 구독을 켜거나 끈다. 켜면 대화 기록을 한 번 읽은 뒤 보관한 이벤트를 다시 보내고(replay=true) 이후 새 이벤트를 보낸다.
   * 이미 켜져 있을 때 다시 켜면 다시 보내기만 한 번 더 한다(새 구독자용).
   */
  subscribe(on: boolean): void {
    if (!on) {
      if (!this.on) return;
      this.on = false;
      this.gen++;
      if (this.timer) clearInterval(this.timer);
      this.timer = null;
      this.log('info', `off (${this.liveCount} live events in ${this.liveBatches} batches)`);
      return;
    }
    const first = !this.on;
    this.on = true;
    this.replayed = false;
    const g = ++this.gen;
    if (first) {
      this.liveCount = 0;
      this.liveBatches = 0;
      this.timer = setInterval(() => void this.tick(), TAIL_MS);
    }
    void this.tick().then(() => {
      if (g !== this.gen || !this.on) return;
      this.replayed = true;
      // 들어온 순서(hook·대화 기록 섞임)가 아니라 시각 순으로(같은 시각은 들어온 순서 유지)
      const evs = this.livePanesOnly([...this.ring].sort((a, b) => a.t - b.t));
      this.log('info', `on, replay ${evs.length} events`);
      this.deps.send(evs, true);
    });
  }

  /** 정리(타이머 멈춤). */
  dispose(): void {
    this.subscribe(false);
  }

  private push(evs: ActivityEvent[]): void {
    if (!evs.length) return;
    this.ring.push(...evs);
    if (evs.some((e) => e.tail !== undefined)) this.keepNewestTails();
    // 들어온 순서가 아니라 시각 순으로 오래된 것부터 버린다(구독 직후 여러 칸 꼬리가 한꺼번에 들어와도 최근 hook이 남게)
    if (this.ring.length > RING_MAX) {
      this.ring.sort((a, b) => a.t - b.t);
      this.ring.splice(0, this.ring.length - RING_MAX);
    }
    if (!this.on || !this.replayed) return;
    const live = this.livePanesOnly(evs);
    if (!live.length) return;
    this.liveCount += live.length;
    this.liveBatches++;
    this.deps.send(live.length > RING_MAX ? live.slice(-RING_MAX) : live, false);
  }

  /**
   * 보관에서는 칸마다 가장 새(시각, 같으면 나중에 들어온) 이벤트에만 tail을 남긴다(본문 ≤8000자가 칸 수만큼만 메모리에 남게).
   * 지운 사본으로 바꿔 끼운다: 같은 객체가 이번 live 묶음에도 들어 있어 거기엔 tail이 남아야 한다.
   */
  private keepNewestTails(): void {
    const newest = new Map<string, number>();
    this.ring.forEach((e, i) => {
      const j = newest.get(e.pane);
      if (e.tail !== undefined && (j === undefined || e.t >= this.ring[j].t)) newest.set(e.pane, i);
    });
    this.ring.forEach((e, i) => {
      if (e.tail === undefined || newest.get(e.pane) === i) return;
      const c = { ...e };
      delete c.tail;
      this.ring[i] = c;
    });
  }

  /** 지금 이 탭에 있는 칸의 이벤트만(TMUX_PANE이 이 탭에 없는 칸이거나 이미 닫힌 칸이면 보내지 않음). */
  private livePanesOnly(evs: ActivityEvent[]): ActivityEvent[] {
    const live = new Set(this.deps.livePanes());
    return evs.filter((e) => live.has(e.pane));
  }

  /** 구독 중인 칸들의 대화 기록에서 새 줄을 읽는다. 겹쳐 돌지 않는다. 테스트용으로 공개. */
  async tick(): Promise<void> {
    if (!this.on) return;
    if (!this.deps.alive()) {
      this.dispose();
      return;
    }
    if (this.busy) return;
    this.busy = true;
    const out: ActivityEvent[] = [];
    try {
      const live = new Set(this.deps.livePanes());
      let n = 0;
      // shortcut: MAX_TAILS를 넘는 칸은 매번 같은 칸이 빠진다(돌아가며 읽지 않음). 팀원이 32명을 넘는 일이 생기면 순환시킨다
      for (const [pane, sid] of this.paneSid) {
        if (!live.has(pane)) continue;
        if (++n > MAX_TAILS) break;
        await this.readTail(pane, sid, out);
      }
      // /clear로 바뀐 지난 대화 ID의 읽기 상태는 버린다
      const sids = new Set(this.paneSid.values());
      for (const sid of this.tails.keys()) if (!sids.has(sid)) this.tails.delete(sid);
    } finally {
      this.busy = false;
    }
    // 읽는 도중 구독을 꺼도 보관한다(읽은 위치·usage 중복 표시는 이미 앞으로 감). 보내기는 push가 정한다
    this.push(out);
  }

  private async readTail(pane: string, sid: string, out: ActivityEvent[]): Promise<void> {
    let tl = this.tails.get(sid);
    if (!tl) {
      tl = { dir: null, off: -1, mid: false, retryAt: 0, warned: false };
      this.tails.set(sid, tl);
    }
    const now = this.now();
    try {
      if (!tl.dir) {
        if (now < tl.retryAt) return;
        const f = await locateTranscript(sid, projectDirName(this.deps.folder));
        if (!f) {
          tl.retryAt = now + LOCATE_RETRY_MS;
          if (!tl.warned) this.log('info', `transcript missing for ${pane}`);
          tl.warned = true;
          return;
        }
        tl.dir = f.dir;
        tl.warned = false;
        this.log('info', `transcript open for ${pane}`);
      }
      const file = `${sid}.jsonl`;
      const st = await statProjectFile(tl.dir, file);
      if (!st) {
        // 옮겨졌거나 지워짐 → 다음에 다시 찾는다. 읽은 위치는 둔다(다시 찾은 파일이 줄지 않았으면 이어 읽어 같은 이벤트를 다시 보내지 않게)
        tl.dir = null;
        return;
      }
      let start = tl.off;
      let skip = tl.mid;
      if (start < 0 || start > st.size) {
        // 처음이거나 파일이 줄어듦(다시 쓰임) → 끝부분만
        start = Math.max(0, st.size - INITIAL_TAIL_BYTES);
        skip = start > 0;
      } else if (st.size - start > MAX_READ_BYTES) {
        this.log('info', `${pane} skipped ${st.size - start - MAX_READ_BYTES} bytes`);
        start = st.size - MAX_READ_BYTES;
        skip = true;
      }
      if (start >= st.size) {
        tl.off = start;
        return;
      }
      const sp = new JsonlSplitter(start, ({ text, truncated }) => {
        // shortcut: 잘린 줄(큰 도구 결과)은 버린다. 성공·실패는 hook PostToolUse·PostToolUseFailure(tool_use_id)로 알 수 있다
        if (!truncated) for (const e of parseTranscriptLine(text, this.ctx, now)) out.push({ ...e, pane });
        return true;
      }, MAX_LINE_BYTES, skip);
      await readProjectRange(tl.dir, file, start, st.size, (b) => sp.push(b));
      tl.off = sp.lastEnd >= 0 ? sp.lastEnd : sp.parseStart >= 0 ? sp.parseStart : start;
      tl.mid = sp.lastEnd < 0 && sp.parseStart < 0;
    } catch (e) {
      // 오류 메시지에는 전체 경로가 들어 있어 코드만 남긴다
      this.log('warn', `transcript read failed for ${pane}: ${(e as NodeJS.ErrnoException).code ?? 'error'}`);
      // 일시 오류일 수 있어 읽은 위치는 둔다(파일이 줄었으면 다음 읽기에서 끝부분부터)
      tl.dir = null;
      tl.retryAt = now + LOCATE_RETRY_MS;
    }
  }
}
