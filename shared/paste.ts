// 프론트엔드(붙여넣기·입력)와 백엔드(/api/prompt·/api/keys)가 함께 쓰는 긴 글 판정 기준.
// 한글·유니코드 기호가 많은 로그(예: Android 진단 로그)는 글자 수가 10,000자 미만이어도 UTF-8 바이트나 줄 수가 커서
// 터미널(PTY) 붙여넣기가 오래 걸린다. 세 기준 중 하나라도 넘으면 .txt 파일 첨부 경로로 전환한다.

/** 글자 수(UTF-16 코드 유닛) 기준. */
export const LARGE_PASTE_CHARS = 10_000;
/** UTF-8 바이트 크기 기준(한글·유니코드 혼재 로그 방어). */
export const LARGE_PASTE_BYTES = 20_000;
/** 개행(`\n`) 수 기준(짧은 줄이 수백 줄 쌓인 로그 방어). */
export const LARGE_PASTE_LINES = 150;

const ENCODER = new TextEncoder();

function hasManyLines(text: string, limit: number): boolean {
  let count = 0;
  for (let pos = -1; (pos = text.indexOf("\n", pos + 1)) !== -1; ) {
    if (++count >= limit) return true;
  }
  return false;
}

/**
 * 터미널 입력창에 그대로 넣기에는 너무 긴 글인지 판정한다.
 * 짧은 평문 입력에서는 TextEncoder 할당 없이 즉시 false 를 돌려준다.
 */
export function isLargeText(text: string): boolean {
  if (!text) return false;
  if (text.length >= LARGE_PASTE_CHARS) return true;
  if (hasManyLines(text, LARGE_PASTE_LINES)) return true;
  // UTF-16 코드 유닛 하나는 UTF-8 에서 최대 3바이트(서로게이트 쌍은 2유닛→4바이트)이므로
  // length * 3 이 임계값 미만이면 인코딩하지 않고도 바이트 기준을 넘지 않음을 보장할 수 있다.
  if (text.length * 3 < LARGE_PASTE_BYTES) return false;
  return ENCODER.encode(text).length >= LARGE_PASTE_BYTES;
}
