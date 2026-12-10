// 사무실 보기 추가 기능이 받는 활동 이벤트(main/activity가 hook 기록·대화 기록 꼬리를 정규화). 발췌는 길이 제한, 로그·저장 안 함.

/** 칸 하나의 활동 이벤트 1건. */
export interface ActivityEvent {
  /** epoch ms(hook 기록 시각 또는 대화 기록 timestamp). */
  t: number;
  /** 칸 ID(%N). 칸을 모르는 이벤트는 보내지 않는다. */
  pane: string;
  src: 'hook' | 'transcript';
  /**
   * hook: 이벤트 이름('PreToolUse', 'Notification:permission_prompt' 등).
   * transcript: 'toolUse' | 'toolResult' | 'usage' | 'thinking' | 'text' | 'message' | 'todos' | 'userPrompt'.
   */
  kind: string;
  tool?: string;
  toolUseId?: string;
  /** hook only: fired inside a subagent (Claude Code agent_id present). */
  sub?: boolean;
  /** ≤120자: 파일 이름, 명령 첫 줄, 검색어, 작업 제목. */
  detail?: string;
  /** 편집한 파일. 탭 폴더 안이면 상대 경로. */
  path?: string;
  /** toolResult: !is_error. */
  ok?: boolean;
  /** 'usage': message.id 기준 중복 제거. */
  tokens?: { in: number; out: number; cacheRead: number; cacheWrite: number };
  /** 'message': 받는 이름. */
  to?: string;
  /** 'thinking'·'text': 첫 줄 ≤120, 'userPrompt' ≤500, 'message' ≤4000. */
  text?: string;
  /**
   * 'text'만: 같은 text 블록의 끝(다른 발췌처럼 CRLF → LF, 제어 문자 제거, 앞뒤 공백 제거). 8000자를 넘으면 앞을 잘라 '…' + 최대 8000자.
   * main 보관(다시 보내기)에는 칸마다 가장 새 'text' 이벤트에만 남고, live 묶음은 새 이벤트마다 싣는다. 지원 여부 = typeof tail === 'string'.
   */
  tail?: string;
  /** 'todos': ≤30개, subject ≤80. */
  todos?: { subject: string; status: string }[];
}
