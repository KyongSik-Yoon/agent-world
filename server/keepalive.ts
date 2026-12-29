/** 기본 SSE keepalive 간격(ms). 웹 브라우저 및 keepalive 미지정 클라이언트 호환용. */
export const DEFAULT_KEEPALIVE_MS = 15_000;

/** 허용하는 최소·최대 keepalive 간격(ms). 모바일 대기 절전(45~60초)은 허용하되 과도한 값은 막는다. */
export const MIN_KEEPALIVE_MS = 5_000;
export const MAX_KEEPALIVE_MS = 120_000;

/**
 * SSE `?keepalive=<초>` 쿼리 값을 밀리초로 해석한다.
 * 없거나 숫자가 아니면 [fallbackMs](기본 [DEFAULT_KEEPALIVE_MS])를 쓰고, 범위 밖이면 [MIN_KEEPALIVE_MS]..[MAX_KEEPALIVE_MS]로 자른다.
 */
export function parseKeepaliveMs(raw: string | null | undefined, fallbackMs = DEFAULT_KEEPALIVE_MS): number {
  if (!raw) return fallbackMs;
  const trimmed = raw.trim();
  if (!trimmed) return fallbackMs;
  const sec = Number(trimmed);
  if (!Number.isFinite(sec) || sec <= 0) return fallbackMs;
  const ms = Math.round(sec * 1_000);
  return Math.min(MAX_KEEPALIVE_MS, Math.max(MIN_KEEPALIVE_MS, ms));
}

/** 마지막 전송([lastSentAt]) 뒤 [keepaliveMs] 이상 조용했을 때만 keepalive 핑을 보낸다. */
export function shouldSendKeepalive(lastSentAt: number, now: number, keepaliveMs: number): boolean {
  return now - lastSentAt >= keepaliveMs;
}
