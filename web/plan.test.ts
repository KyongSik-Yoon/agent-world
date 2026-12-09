import { describe, expect, test } from "bun:test";
import { composeNotes, noteBlock } from "./plan.ts";

describe("마지막 응답 줄 댓글 조합", () => {
  const reply = [
    "4줄 브리프",
    "- 목표: 대형 장비 지원",
    "- ClickHouse 메모리: 50%",
    "- NATS 한도: 기본값 유지",
  ].join("\n");

  test("줄 댓글 없이 코멘트만 적으면 원문 그대로 돌려준다", () => {
    expect(composeNotes("reply", "", reply, [], "  A단계 착수해 줘  ")).toBe("A단계 착수해 줘");
  });

  test("줄 댓글을 달면 파일명 없이 L줄 형식으로 원문을 인용한다", () => {
    const out = composeNotes("reply", "", reply, [{ from: 3, to: 3, body: "40%로 낮춰 줘" }], "나머지는 그대로 진행");
    expect(out).toContain("Comments on lines of your last reply (each quoting the lines as they were):");
    expect(out).toContain("L3\n```\n3 - ClickHouse 메모리: 50%\n```\n40%로 낮춰 줘");
    expect(out).toEndWith("Also:\n\n나머지는 그대로 진행");
  });

  test("문서·플랜은 기존처럼 파일명:줄 형식을 유지한다", () => {
    expect(noteBlock("CURRENT.md", { from: 2, to: 4, body: "확인" }, ["a", "b", "c"])).toStartWith("CURRENT.md:2–4\n```");
    const out = composeNotes("plan", "plan.md", reply, [{ from: 1, to: 2, body: "수정" }], "");
    expect(out).toContain("Comments on lines of the plan file (line numbers are the file's, each quoting the lines as they were):");
    expect(out).toContain("plan.md:1–2\n```");
  });

  test("원문에 코드 울타리가 들어 있으면 더 긴 백틱으로 감싼다", () => {
    const out = noteBlock("", { from: 1, to: 2, body: "코드 확인" }, ["```ts", "const x = 1;"]);
    expect(out).toStartWith("L1–2\n````\n");
    expect(out).toContain("\n````\n코드 확인");
  });
});
