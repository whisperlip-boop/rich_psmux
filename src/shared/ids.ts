// main·renderer 공용 식별자 규칙.

/** Claude Code 도구 호출 ID(tool_use_id) 형식. 내용이 아니라 ID만 받는다. */
export const TOOL_USE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** Claude Code 대화 ID(uuid) 형식. 명령에 붙이거나 IPC로 받기 전 검증용. */
export const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
