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

  test("라이트·자동·ANSI·256색 테마의 비-dim 회색 제안 문구를 사용자 초안으로 오인하지 않는다", () => {
    const cases = [
      // 라이트 자동 테마 실세션(wG4·wG5·wH4)
      "❯\u00a0\x1b[0m\x1b[38;2;120;120;120m파이프라인 48547 결과 확인해 주세요\x1b[0m",
      // light / light-daltonized 테마 실측
      "❯\u00a0\x1b[38;2;95;95;95m이 이름표로 확정하고 1단계 시작해줘\x1b[39m",
      // light-ansi 테마 실측
      "❯\u00a0\x1b[90mCI 결과를 지금 확인해 드릴까요?\x1b[39m",
      // 256색 회색(bright black 8, grayscale ramp 244)
      "❯\u00a0\x1b[38;5;244m테스트 돌려줘\x1b[39m",
      "❯\u00a0\x1b[38;5;8m테스트 돌려줘\x1b[0m",
      // 커서 역상(7m) + 회색 제안 조합
      "❯\u00a0\x1b[7m\x1b[38;2;120;120;120m이\x1b[27m 이름들로 바꿀 곳 전부 찾아줘\x1b[0m",
      // 프롬프트 기호와 제안 문구가 하나의 회색 span 으로 묶인 경우
      "\x1b[0m\x1b[38;2;120;120;120m❯\u00a0다음 단계 진행해줘\x1b[0m",
      // 콜론 서브파라미터 표기(ISO-8613-6)
      "❯\u00a0\x1b[38:2::120:120:120m제안 문구\x1b[0m",
    ];
    for (const line of cases) {
      const state = claudeComposerState([RULE, line, RULE].join("\n"));
      expect(state).toMatchObject({ overflow: false, shellMode: false, empty: true, hasDraft: false });
      expect(squash(state!.text)).toBe("❯");
    }

    // 여러 줄에 걸친 회색 제안 문구도 비어 있는 것으로 인식한다.
    const multiLine = [
      RULE,
      "❯\u00a0\x1b[0m\x1b[38;2;120;120;120m첫 줄 제안 문구",
      "둘째 줄 제안 문구\x1b[0m",
      RULE,
    ].join("\n");
    expect(claudeComposerState(multiLine)).toMatchObject({ empty: true, hasDraft: false });

    // 사용자가 일부 입력한 뒤 붙은 회색 자동완성 꼬리만 제거하고 사용자 입력은 유지한다.
    const tail = [RULE, "❯\u00a0시작\x1b[0m\x1b[38;2;120;120;120m해줘\x1b[0m", RULE].join("\n");
    const tailState = claudeComposerState(tail)!;
    expect(tailState).toMatchObject({ empty: false, hasDraft: true });
    expect(squash(tailState.text)).toBe("❯시작");
    expect(composerDraft(tailState.text, "시작")).toBe(false);
  });

  test("working 중 회색 프롬프트 기호(❯)와 실제 본문색·유채색 사용자 입력은 정확히 보존한다", () => {
    // wH6:p1 실세션: 작업 중 빈 입력창의 회색 프롬프트 기호
    const workingEmpty = [RULE, "\x1b[0m\x1b[38;2;120;120;120m❯\u00a0\x1b[0m", RULE].join("\n");
    const emptyState = claudeComposerState(workingEmpty)!;
    expect(emptyState).toMatchObject({ overflow: false, shellMode: false, empty: true, hasDraft: false });
    expect(squash(emptyState.text)).toBe("❯");

    // 회색 ❯ 뒤에 사용자가 /model(파랑 강조)이나 !로 시작하는 평문을 입력한 경우에도 ❯ 를 유지한다.
    const workingSlash = [RULE, "\x1b[0m\x1b[38;2;120;120;120m❯\u00a0\x1b[0m\x1b[38;2;76;76;238m/model\x1b[0m", RULE].join("\n");
    expect(squash(claudeComposer(workingSlash)!)).toBe("❯/model");

    const workingBang = [RULE, "\x1b[0m\x1b[38;2;120;120;120m❯\u00a0\x1b[0m!1402 확인", RULE].join("\n");
    expect(claudeComposerState(workingBang)).toMatchObject({ shellMode: false, empty: false, hasDraft: true });
    expect(squash(claudeComposer(workingBang)!)).toBe("❯!1402확인");

    // 어두운 검정 본문(33,33,33), 밝은 흰색 본문(230,230,230), ANSI 37m 은 고스트로 오인하지 않는다.
    for (const fg of ["38;2;33;33;33", "38;2;230;230;230", "37", "38;2;76;76;238"]) {
      const screen = [RULE, `❯\u00a0\x1b[${fg}m사용자가 친 초안\x1b[0m`, RULE].join("\n");
      expect(claudeComposerState(screen)).toMatchObject({ empty: false, hasDraft: true });
    }
  });

  test("역방향 스캔은 상단 대량 ANSI 로그와 짧은 구분선을 건너뛰고 맨 아래 입력창 2개 가로줄만 정확히 읽는다", () => {
    const noise = Array.from({ length: 120 }, (_, i) =>
      i % 10 === 0
        ? `\x1b[38;2;120;120;120m─── 섹션 ${i} ───\x1b[0m`
        : `\x1b[38;2;33;33;33m대화 본문 ${i}: ! for shell mode 가 본문에 있어도 무시\x1b[0m`,
    );
    const screen = [...noise, RULE, "❯\u00a0마지막 지시 초안", RULE, "  ⏵⏵ auto mode on"].join("\n");
    expect(claudeComposerState(screen)).toMatchObject({
      overflow: false,
      shellMode: false,
      empty: false,
      hasDraft: true,
    });
    expect(squash(claudeComposer(screen)!)).toBe("❯마지막지시초안");

    // 가로줄이 1개뿐이면 입력창이 아직 그려지지 않은 것으로 undefined 를 돌려준다.
    expect(claudeComposerState([...noise, RULE, "❯\u00a0미완성"].join("\n"))).toBeUndefined();
  });
});
