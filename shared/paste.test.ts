import { describe, expect, test } from "bun:test";

import { LARGE_PASTE_BYTES, LARGE_PASTE_CHARS, LARGE_PASTE_LINES, isLargeText } from "./paste.ts";

describe("isLargeText", () => {
  test("일반 짧은 글과 빈 문자열은 false 다", () => {
    expect(isLargeText("")).toBe(false);
    expect(isLargeText("안녕하세요. 로그 확인해 줘.")).toBe(false);
    expect(isLargeText("a".repeat(LARGE_PASTE_CHARS - 1))).toBe(false);
  });

  test("글자 수 임계값(10,000자) 이상이면 true 다", () => {
    expect(isLargeText("a".repeat(LARGE_PASTE_CHARS))).toBe(true);
  });

  test("글자 수가 10,000자 미만이어도 한글·유니코드 UTF-8 바이트가 20KB 이상이면 true 다", () => {
    // 한글 1글자는 UTF-8 3바이트 → 7,000자는 21,000바이트
    const korean = "가".repeat(Math.ceil(LARGE_PASTE_BYTES / 3));
    expect(korean.length).toBeLessThan(LARGE_PASTE_CHARS);
    expect(isLargeText(korean)).toBe(true);
  });

  test("개행이 150줄 이상인 멀티라인 로그는 길이가 짧아도 true 다", () => {
    const lines = Array.from({ length: LARGE_PASTE_LINES + 1 }, (_, i) => `06:38:${String(i % 60).padStart(2, "0")} · log`).join("\n");
    expect(lines.length).toBeLessThan(LARGE_PASTE_CHARS);
    expect(isLargeText(lines)).toBe(true);
  });
});
