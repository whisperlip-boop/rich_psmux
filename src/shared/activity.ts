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
  /** 'todos': ≤30개, subject ≤80. */
  todos?: { subject: string; status: string }[];
}
