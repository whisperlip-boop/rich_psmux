// 추가 기능에 주는 사용량: 렌더러 표시와 같은 기준(liveWindow)으로 재설정 시각이 지난 창은 지금 값이 아니므로 null로 준다.
// 앱이 열려 있는 동안 창이 지나면 다음 갱신을 기다리지 않고 한 번 다시 알린다(가장 이른 재설정 시각까지, 최대 60 s마다 깨는 타이머).
// 창이 있을 때만 깨고, 실제로 창이 지났을 때만 알린다.

import { liveWindow, type UsageDto } from '../shared/usage';

/**
 * 다시 확인하는 최대 간격(ms). setTimeout은 단조 시계로 재므로 벽시계가 앞으로 옮겨지면(수동 변경·시간 동기화) 처음 정한 지연이
 * 재설정 시각보다 한참 늦게 끝날 수 있다: 이 간격마다 깨어 벽시계로 다시 본다.
 */
export const RELAY_WAKE_MS = 60_000;

/** 지난 창을 null로 바꾼 값(모양은 그대로). 바뀐 창이 없으면 같은 객체. */
function liveUsage(d: UsageDto, now: number): UsageDto {
  const fiveHour = liveWindow(d.fiveHour, now);
  const sevenDay = liveWindow(d.sevenDay, now);
  const model = liveWindow(d.model, now);
  return fiveHour === d.fiveHour && sevenDay === d.sevenDay && model === d.model ? d : { ...d, fiveHour, sevenDay, model };
}

/** 아직 지나지 않은 창 중 가장 이른 재설정 시각(없으면 null). */
function nextExpiry(d: UsageDto, now: number): number | null {
  const ts = [d.fiveHour, d.sevenDay, d.model].map((w) => w?.resetsAt).filter((t): t is number => typeof t === 'number' && t > now);
  return ts.length ? Math.min(...ts) : null;
}

/**
 * 추가 기능용 사용량 전달기.
 *
 * Args:
 *   emit: 추가 기능에 알리기(onUsage 구독자들). null은 알리지 않는다(이전과 같음).
 *
 * Returns:
 *   set: 본체의 새 값(usage:update). get: 지금 기준 값(host.usage()). dispose: 타이머 정리.
 */
export function createUsageRelay(emit: (u: UsageDto) => void): { set(u: UsageDto | null): void; get(): UsageDto | null; dispose(): void } {
  let last: UsageDto | null = null;
  let sent: UsageDto | null = null;
  /** 마지막으로 내준 걸러진 값과 그 원본: 원본과 지난 창이 그대로면 같은 객체를 돌려준다(같은 객체로 바뀜을 보는 추가 기능용). */
  let view: UsageDto | null = null;
  let viewOf: UsageDto | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const get = (): UsageDto | null => {
    if (!last) return null;
    const v = liveUsage(last, Date.now());
    if (view && viewOf === last && v.fiveHour === view.fiveHour && v.sevenDay === view.sevenDay && v.model === view.model) return view;
    view = v;
    viewOf = last;
    return v;
  };
  const send = (): void => {
    const v = get();
    sent = v;
    if (v) emit(v);
  };
  const arm = (): void => {
    if (timer) clearTimeout(timer);
    timer = null;
    const now = Date.now();
    const at = last ? nextExpiry(last, now) : null;
    if (at === null) return;
    timer = setTimeout(() => {
      timer = null;
      // 지난 창이 생겼을 때만 알린다(일찍 깨었거나 아직 지난 창이 없으면 get()이 같은 객체를 돌려줌)
      if (get() !== sent) send();
      arm();
    }, Math.min(at - now, RELAY_WAKE_MS));
  };

  return {
    set: (u) => {
      // 정리된 뒤(오류로 끈 추가 기능)에 늦게 온 값은 받지 않는다: 타이머를 다시 걸지 않게
      if (disposed) return;
      // 같은 값이 또 오면 알리지 않는다: ↻ 뒤에 본체가 usage:update로 한 번, 응답(refreshUsage 반환)으로 한 번 같은 값을 주기 때문
      // 그 사이 창이 지났는데 타이머가 아직 안 깼으면(절전 뒤 등) 지난 창을 null로 바꾼 값을 지금 한 번 알린다
      if (u && last && JSON.stringify(u) === JSON.stringify(last)) {
        if (get() !== sent) send();
        return;
      }
      last = u;
      send();
      arm();
    },
    get,
    dispose: () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
