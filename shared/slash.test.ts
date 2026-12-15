import { describe, expect, test } from "bun:test";
import { composeWithLeadingSlash, parseLeadingSlash, splitLargeSlashPrompt } from "./slash.ts";

describe("슬래시 스킬 판별", () => {
  test("일반 슬래시 스킬과 플러그인 네임스페이스 스킬을 인식한다", () => {
    expect(parseLeadingSlash("/kickoff")).toEqual({ command: "/kickoff", inlineArgs: "", tail: "" });
    expect(parseLeadingSlash("  /sam-deslop --check  ")).toEqual({ command: "/sam-deslop", inlineArgs: "--check", tail: "" });
    expect(parseLeadingSlash("/desk-review:simplify-review 이 부분 확인\n둘째 줄")).toEqual({
      command: "/desk-review:simplify-review",
      inlineArgs: "이 부분 확인",
      tail: "둘째 줄",
    });
  });

  test("파일 경로·URL 경로·주석·일반 문장은 슬래시 스킬로 오인하지 않는다", () => {
    expect(parseLeadingSlash("/home/sam/dev/file.ts 봐 줘")).toBeUndefined();
    expect(parseLeadingSlash("/api/prompt 에서 500 에러")).toBeUndefined();
    expect(parseLeadingSlash("// 주석입니다")).toBeUndefined();
    expect(parseLeadingSlash("/ 공백 뒤에 글")).toBeUndefined();
    expect(parseLeadingSlash("일반 코멘트\n/kickoff")).toBeUndefined();
  });
});

describe("슬래시 스킬 상단 배치 조합", () => {
  const comments = "Comments on lines of your last reply:\n\nL3\n```\n3 foo\n```\n수정해 줘";

  test("단독 스킬은 본문과 공백 한 칸으로 이어 프롬프트 맨 앞에 둔다", () => {
    expect(composeWithLeadingSlash("/kickoff", comments, "Also:")).toBe(`/kickoff ${comments}`);
  });

  test("인자가 있는 스킬은 첫 줄을 유지하고 본문을 그 아래에 붙인다", () => {
    expect(composeWithLeadingSlash("/kickoff 댓글 반영해서 브리프 잡아 줘", comments, "Also:")).toBe(
      `/kickoff 댓글 반영해서 브리프 잡아 줘\n\n${comments}`,
    );
  });

  test("첫 줄이 단독 스킬이고 둘째 줄에 추가 설명이 있으면 스킬을 맨 앞에 두고 추가 설명은 뒤에 보존한다", () => {
    expect(composeWithLeadingSlash("/kickoff\n- A 유지\n- B 제외", comments, "Also:")).toBe(
      `/kickoff ${comments}\n\nAlso:\n\n- A 유지\n- B 제외`,
    );
  });

  test("슬래시 스킬이 아니면 undefined 를 돌려준다", () => {
    expect(composeWithLeadingSlash("나머지는 그대로 진행", comments, "Also:")).toBeUndefined();
  });
});

describe("대용량 슬래시 프롬프트 분리", () => {
  test("슬래시 토큰만 파일 밖으로 남기고 인자와 본문을 분리한다", () => {
    expect(splitLargeSlashPrompt("/kickoff 브리프 잡아 줘\n\n긴 본문")).toEqual({
      prefix: "/kickoff",
      body: "브리프 잡아 줘\n\n긴 본문",
    });
    expect(splitLargeSlashPrompt("/kickoff")).toBeUndefined();
    expect(splitLargeSlashPrompt("일반 긴 글\n둘째 줄")).toBeUndefined();
  });
});
