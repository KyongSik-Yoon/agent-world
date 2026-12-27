import { describe, expect, test } from "bun:test";

import { artCols, gridRanges, isTable, logoCols, panelLines, splitRightBorder, unfoldLine } from "./term-layout.ts";

describe("gridRanges·isTable", () => {
  test("상자로 두른 표는 한 묶음이고 표로 읽는다", () => {
    const box = ["┌─────┬─────┐", "│ a   │ b   │", "├─────┼─────┤", "│ 1   │ 2   │", "└─────┴─────┘"];
    const lines = ["앞 글", ...box, "뒤 글"];
    expect(gridRanges(lines, lines.length)).toEqual([[1, 6]]);
    expect(isTable(box)).toBe(true);
  });

  test("외곽선 없는 표는 마지막 칸이 빈 줄이 끼어도 한 묶음으로 남는다", () => {
    const lines = [" 이름 │ 뜻  │ 비고", "──────┼─────┼─────", " 가   │ 하나│ 첫째", "      │ 둘  │", " 나   │ 셋  │ 둘째"];
    expect(gridRanges(lines, lines.length)).toEqual([[0, 5]]);
    expect(isTable(lines)).toBe(true);
  });

  test("글 상자는 묶음이지만 표가 아니고, 안이 빈 상자와 여느 글은 묶지 않는다", () => {
    const dialog = ["╭──────────────╮", "│ 진행할까요?  │", "│ 1. 네        │", "╰──────────────╯"];
    expect(gridRanges(dialog, dialog.length)).toEqual([[0, 4]]);
    expect(isTable(dialog)).toBe(false);
    expect(gridRanges(["╭────╮", "│    │", "╰────╯"], 3)).toEqual([]);
    expect(gridRanges(["그냥 글", "a | b 라는 글"], 2)).toEqual([]);
  });
});

describe("글 상자 줄", () => {
  test("panelLines 는 폭 때문에 넘어간 글만 앞줄에 잇고 목록 줄은 그대로 둔다", () => {
    const joined = panelLines(["│ 이 문장은 상자의 폭을 다 채우고 다음 │", "│ 줄로넘어갔습니다                     │"]);
    expect(joined[0]).toContain("다음 줄로넘어갔습니다");
    expect(joined[1]).toBeNull();
    const list = panelLines(["│ 1. 네     │", "│ 2. 아니요 │"]);
    expect(list.every((line) => line !== null)).toBe(true);
  });

  test("splitRightBorder 는 테두리 앞 공백을 걷고, 테두리가 없으면 줄을 그대로 둔다", () => {
    expect(splitRightBorder("│ 글     │  ")).toEqual(["│ 글", "│"]);
    expect(splitRightBorder("│ 글\x1b[2m   │")).toEqual(["│ 글\x1b[2m", "│"]);
    expect(splitRightBorder("테두리 없음")).toEqual(["테두리 없음", ""]);
  });
});

describe("상태줄 펴기", () => {
  test("unfoldLine 은 로고 칸을 떼고 긴 공백만 세 칸으로 줄이며 색상 코드는 남긴다", () => {
    expect(unfoldLine(`▐█▌ main${" ".repeat(12)}\x1b[33m42%\x1b[0m`, 4)).toBe("main   \x1b[33m42%\x1b[0m");
    expect(unfoldLine("a  b", 0)).toBe("a  b");
  });

  test("logoCols 는 블록 글자 둘부터 로고로 보고, artCols 는 하나뿐인 줄의 붙은 글자까지 친다", () => {
    expect(logoCols("▐█▌ main")).toBe(3);
    expect(logoCols("▘ main")).toBe(0);
    expect(artCols("▘~ main")).toBe(2);
    expect(artCols("main")).toBe(0);
  });
});
