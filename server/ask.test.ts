import { describe, expect, test } from "bun:test";

import { askedQuestions, fitAnswers } from "./ask.ts";

describe("화면에서 보낸 질문 카드의 답", () => {
  const questions = askedQuestions([
    { question: "어느 쪽?", header: "방향", kind: "choice", options: [{ label: "2" }, { label: "나" }], multiSelect: false },
    { question: "몇 개?", kind: "number", options: [], multiSelect: false, min: 1, max: 5 },
  ])!;

  test("머리말을 읽는다", () => expect(questions[0]!.header).toBe("방향"));
  test("쓴 글은 풀이하지 않고 그대로 간다", () => expect(fitAnswers(questions, { "어느 쪽?": " 2 ", "몇 개?": "3" })).toEqual({ "어느 쪽?": "2", "몇 개?": "3" }));
  test("빠진 질문·남는 열쇠·빈 답·범위 밖 숫자는 받지 않는다", () => {
    expect(fitAnswers(questions, { "어느 쪽?": "나" })).toBeUndefined();
    expect(fitAnswers(questions, { "어느 쪽?": "나", "몇 개?": "3", 덤: "x" })).toBeUndefined();
    expect(fitAnswers(questions, { "어느 쪽?": " ", "몇 개?": "3" })).toBeUndefined();
    expect(fitAnswers(questions, { "어느 쪽?": "나", "몇 개?": "9" })).toBeUndefined();
    expect(fitAnswers(questions, { "어느 쪽?": "나", "몇 개?": "셋" })).toBeUndefined();
    expect(fitAnswers(questions, ["나", "3"])).toBeUndefined();
  });
});
