import { describe, expect, test } from "bun:test";
import { claudeComposer, composerDraft, squash, stripDimAnsi } from "./composer.ts";

const RULE = "\x1b[0m\x1b[38;2;50;100;235m" + "─".repeat(80) + "\x1b[0m\r";

describe("stripDimAnsi / claudeComposer", () => {
  test("추천 답변(SGR dim 2)을 무시해 빈 입력창으로 읽는다", () => {
    const screen = [
      RULE,
      "❯\u00a0\x1b[0m\x1b[2m응 1단계 바로 시작해줘\x1b[0m\r",
      RULE,
    ].join("\n");
    const box = claudeComposer(screen);
    expect(box).toBeDefined();
    expect(squash(box!)).toBe("❯");
    // 추천 답변에 포함된 단어("시작")가 아직 입력되지 않았을 때 오매칭되지 않는다.
    expect(squash(box!).includes("시작")).toBe(false);
  });

  test("트루컬러(38;2;r;g;b / 48;2;r;g;b)의 2 를 dim 으로 오인하지 않는다", () => {
    const text = "\x1b[38;2;33;33;33m\x1b[48;2;237;237;237m❯ 시작\x1b[0m";
    expect(stripDimAnsi(text)).toBe("❯ 시작");
  });

  test("사용자가 입력한 글 뒤의 dim 자동완성 꼬리만 무시한다", () => {
    const screen = [
      RULE,
      "❯\u00a0시작\x1b[0m\x1b[2m해줘\x1b[0m\r",
      RULE,
    ].join("\n");
    const box = claudeComposer(screen)!;
    expect(squash(box)).toBe("❯시작");
    expect(composerDraft(box, "시작")).toBe(false);
  });

  test("사용자가 실제로 입력해 둔 쓰던 글은 그대로 감지해 보호한다", () => {
    const screen = [
      RULE,
      "❯\u00a0이전 메모 시작\r",
      RULE,
    ].join("\n");
    const box = claudeComposer(screen)!;
    expect(squash(box)).toBe("❯이전메모시작");
    expect(composerDraft(box, "시작")).toBe(true);
  });

  test("여러 줄에 걸친 dim 추천 답변과 22 해제 코드를 처리한다", () => {
    const screen = [
      RULE,
      "❯\u00a0\x1b[2m첫 줄 추천\r",
      "둘째 줄 추천\x1b[22m\x1b[0m\r",
      RULE,
    ].join("\n");
    expect(squash(claudeComposer(screen)!)).toBe("❯");
  });

  test("평문 화면 입력도 기존처럼 동작한다", () => {
    const screen = ["─".repeat(40), "❯ hello", "─".repeat(40)].join("\n");
    const box = claudeComposer(screen)!;
    expect(squash(box)).toBe("❯hello");
    expect(composerDraft(box, "hello")).toBe(false);
    expect(composerDraft(box, "world")).toBe(true);
  });
});
