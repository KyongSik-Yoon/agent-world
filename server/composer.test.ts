import { describe, expect, test } from "bun:test";
import { claudeComposer, claudeComposerState, composerDraft, squash, stripDimAnsi } from "./composer.ts";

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

  test("상단 가로줄이 '─── ↑ 41 more ───…' 로 바뀐 오버플로우 입력창을 인식한다", () => {
    const topOverflow = "\x1b[38;2;50;100;235m─── ↑ 41 more " + "─".repeat(60) + "\x1b[0m";
    const screen = [
      "이전 응답 줄",
      topOverflow,
      "42번째 줄 내용",
      "! 본문 중간의 느낌표 줄",
      "마지막 줄 꼬리표식",
      RULE,
      "  ⏵⏵ auto mode on (shift+tab to cycle)",
    ].join("\n");
    const state = claudeComposerState(screen);
    expect(state).toBeDefined();
    expect(state!.overflow).toBe(true);
    expect(state!.shellMode).toBe(false);
    expect(state!.empty).toBe(false);
    expect(state!.hasDraft).toBe(true);
    expect(state!.text).toContain("마지막 줄 꼬리표식");
    expect(claudeComposer(screen)).toBe(state!.text);

    // 오버플로우 상태에서 하단 힌트가 `! for shell mode` 이면 shellMode=true 로 판별한다.
    const shellOverflowScreen = [
      topOverflow,
      "echo line 42",
      RULE,
      "  ! for shell mode",
    ].join("\n");
    expect(claudeComposerState(shellOverflowScreen)).toMatchObject({
      overflow: true,
      shellMode: true,
      empty: false,
      hasDraft: true,
    });
  });

  test("claudeComposerState 는 빈 입력창·내장 안내 문구·셸 모드('!')·초안을 정확히 구분한다", () => {
    // 빈 일반 입력창 + 회색 내장 안내 문구(2.1.358 실측 38;2;120;120;120)
    const placeholder = [
      RULE,
      '❯\u00a0\x1b[38;2;120;120;120mTry "fix typecheck errors"\x1b[39m',
      RULE,
    ].join("\n");
    expect(claudeComposerState(placeholder)).toMatchObject({
      overflow: false,
      shellMode: false,
      empty: true,
      hasDraft: false,
    });

    // 빈 셸 모드 입력창
    const emptyShell = [
      RULE,
      '!\u00a0\x1b[38;2;120;120;120mTry "fix typecheck errors"\x1b[39m',
      RULE,
      "  ! for shell mode",
    ].join("\n");
    expect(claudeComposerState(emptyShell)).toMatchObject({
      overflow: false,
      shellMode: true,
      empty: true,
      hasDraft: false,
    });

    // 초안이 있는 셸 모드 입력창
    const dirtyShell = [RULE, "!\u00a0git status", RULE, "  ! for shell mode"].join("\n");
    expect(claudeComposerState(dirtyShell)).toMatchObject({
      overflow: false,
      shellMode: true,
      empty: false,
      hasDraft: true,
    });
  });

  test("composerDraft 는 셸 모드('!') 프롬프트에서 허용된 셸 명령과 일반 지시 충돌·기존 초안을 구분한다", () => {
    expect(composerDraft("!\u00a0git pull", "!gitpull")).toBe(false);
    expect(composerDraft("!\u00a0[Pasted text #1 +5 lines]", "!gitpull")).toBe(false);
    expect(composerDraft("!\u00a0ls !git pull", "!gitpull")).toBe(true);
    // 일반 지시(선두 '!' 아님)인데 셸 모드라면 무조건 초안·모드 충돌로 거절한다.
    expect(composerDraft("!\u00a0hello", "hello")).toBe(true);
    expect(composerDraft("!\u00a0[Pasted text #1 +5 lines]", "hello")).toBe(true);
  });
});
