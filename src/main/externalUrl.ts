// 터미널 링크(OSC 8 등)를 기본 브라우저로 열기 전 검증. 터미널 출력은 신뢰할 수 없다.

/**
 * 외부 브라우저로 열어도 되는 주소면 정규화한 href를 돌려준다(http·https만).
 *
 * Args:
 *   raw: renderer에서 받은 값.
 *
 * Returns:
 *   정규화된 href. 문자열이 아니거나 8192자 초과·파싱 실패·다른 스킴·사용자 정보 포함이면 null.
 *   file:·사용자 지정 스킴은 프로그램 실행 경로가 될 수 있고, user@host 형태는 다른 사이트로 위장할 수 있어 거부.
 */
export function webUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 8192) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    return u.href;
  } catch {
    return null;
  }
}
