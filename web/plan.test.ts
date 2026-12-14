import { describe, expect, test } from "bun:test";
import { composeNotes, noteBlock, replyFingerprint, unitAt } from "./plan-text.ts";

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

  test("활동 로그 원문도 파일명 없이 L줄 형식으로 인용한다", () => {
    const out = composeNotes("activity", "", reply, [{ from: 2, to: 3, body: "이 부분 확인" }], "");
    expect(out).toContain("Comments on lines of the activity log entry (each quoting the lines as they were):");
    expect(out).toContain("L2–3\n```");
  });

  test("원문에 코드 울타리가 들어 있으면 더 긴 백틱으로 감싼다", () => {
    const out = noteBlock("", { from: 1, to: 2, body: "코드 확인" }, ["```ts", "const x = 1;"]);
    expect(out).toStartWith("L1–2\n````\n");
    expect(out).toContain("\n````\n코드 확인");
  });
});

describe("줄이 든 칸 찾기", () => {
  const units = [
    { from: 1, to: 1 },
    { from: 3, to: 5 },
    { from: 4, to: 4 },
    { from: 8, to: 9 },
  ];
  test("그 줄 이전에 시작한 마지막 칸을 고른다(겹치면 안쪽)", () => {
    expect(unitAt(units, 1)).toBe(0);
    expect(unitAt(units, 3)).toBe(1);
    expect(unitAt(units, 4)).toBe(2);
    expect(unitAt(units, 9)).toBe(3);
  });
  test("칸 사이 빈 줄은 앞 칸, 범위 밖은 양 끝 칸", () => {
    expect(unitAt(units, 2)).toBe(0);
    expect(unitAt(units, 0)).toBe(0);
    expect(unitAt(units, 99)).toBe(3);
  });
  test("이진 탐색이 빈 배열·중복 시작 줄·대용량 목록에서 선형 탐색과 동일하다", () => {
    expect(unitAt([], 5)).toBe(0);
    const dup = [
      { from: 2, to: 10 },
      { from: 2, to: 4 },
      { from: 2, to: 2 },
      { from: 5, to: 8 },
      { from: 5, to: 6 },
    ];
    expect(unitAt(dup, 1)).toBe(0);
    expect(unitAt(dup, 2)).toBe(2);
    expect(unitAt(dup, 4)).toBe(2);
    expect(unitAt(dup, 5)).toBe(4);
    expect(unitAt(dup, 9)).toBe(4);

    const large = Array.from({ length: 500 }, (_, i) => ({ from: i * 2 + 1, to: i * 2 + 2 }));
    const linear = (line: number) => {
      let at = 0;
      for (let i = 0; i < large.length; i += 1) if (large[i]!.from <= line) at = i;
      return at;
    };
    for (let line = 0; line <= 1005; line += 1) {
      expect(unitAt(large, line)).toBe(linear(line));
    }
  });
});

describe("마지막 응답 경량 지문", () => {
  test("긴 응답 원문을 짧은 길이:해시 문자열로 요약하고 내용 변화를 구분한다", () => {
    const base = "응답 본문 줄입니다.\n".repeat(400);
    const fp1 = replyFingerprint(base);
    const fp2 = replyFingerprint(base);
    const edited = `${base.slice(0, -2)}!\n`;
    const grown = `${base}추가 줄`;
    expect(fp1).toBe(fp2);
    expect(fp1.startsWith(`${base.length}:`)).toBe(true);
    expect(fp1.length).toBeLessThan(32);
    expect(replyFingerprint(edited)).not.toBe(fp1);
    expect(replyFingerprint(grown)).not.toBe(fp1);
  });
});
