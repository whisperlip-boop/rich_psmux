// 상태 표시: 색만으로 구분하지 않고 모양(● ○ ◐ ! ? ✕) + aria-label을 함께 쓴다.

import type { MsgKey } from '../../shared/i18n';
import { t } from '../i18n';

/** 상태 종류. question = 열린 AskUserQuestion(사무실 상태 카드만 씀). */
export type StatusKind = 'working' | 'idle' | 'detached' | 'approval' | 'question' | 'disconnected';

const LABEL: Record<StatusKind, MsgKey> = {
  working: 'status.working', idle: 'status.idle', detached: 'status.detached', approval: 'status.approval', question: 'status.question',
  disconnected: 'status.disconnected',
};

const GLYPH: Partial<Record<StatusKind, string>> = { approval: '!', question: '?', disconnected: '✕' };

/** 상태 점. */
export function StatusDot({ kind }: { kind: StatusKind }) {
  return (
    <span class={`sdot sdot--${kind}`} role="img" aria-label={t(LABEL[kind])} title={t(LABEL[kind])}>
      {GLYPH[kind] ?? ''}
    </span>
  );
}

/** 상태 이름(툴팁용). */
export function statusLabel(kind: StatusKind): string {
  return t(LABEL[kind]);
}
