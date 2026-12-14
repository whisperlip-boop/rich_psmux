// 사무실 하단 왼쪽 열의 상태 카드(초상화 아래): 상태·지금 도구·상태 경과 시간·최근 활동 한 줄. 활동 내용은 화면에만 쓴다(로그 금지).

import { useEffect, useRef, useState } from 'preact/hooks';

import { formatElapsed, type AgentStatus } from '../agentStatus';
import { StatusDot, statusLabel } from './StatusDot';

interface StatusCardProps {
  /** 하단 머리줄과 같은 이름(@name 또는 칸 ID). 그룹 이름으로 읽힌다. */
  name: string;
  status: AgentStatus;
  /** 보이는 탭일 때만 시계를 돌린다. */
  visible: boolean;
}

/** 상태 카드. 상태가 자주 바뀌고 시계가 매초 바뀌므로 aria-live는 쓰지 않는다. */
export function StatusCard({ name, status, visible }: StatusCardProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [now, setNow] = useState(() => Date.now());
  const ticking = visible && status.since !== null;
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    // 높이가 모자라 숨었거나(container query, offsetParent 없음) 창이 안 보이면 다시 그리지 않는다. 다시 보이면 1초 안에 맞춰진다
    const id = setInterval(() => { if (!document.hidden && ref.current?.offsetParent) setNow(Date.now()); }, 1000);
    return () => clearInterval(id);
  }, [ticking]);
  const { state, tool, since, last } = status;
  return (
    <div ref={ref} class={`office__status office__status--${state}`} role="group" aria-label={name}>
      {/* 점이 aria-label로 상태를 읽으므로 같은 글자는 한 번만 읽히게 숨긴다 */}
      <div class="office__status-state"><StatusDot kind={state} /><span aria-hidden="true" title={statusLabel(state)}>{statusLabel(state)}</span></div>
      {state !== 'disconnected' && <div class={`office__status-tool${tool ? '' : ' office__status-none'}`} dir="auto" title={tool ?? undefined}>{tool ?? '—'}</div>}
      {since !== null && <div class="office__status-time">{formatElapsed(now - since)}</div>}
      <div class={`office__status-act${last ? '' : ' office__status-none'}`} dir="auto"><span title={last ?? undefined}>{last ?? '—'}</span></div>
    </div>
  );
}
