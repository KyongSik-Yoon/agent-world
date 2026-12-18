import { describe, expect, test } from "bun:test";

import { IMAGE_CELL, bindKittyImageLabels, kittyColorFromRule, kittyRowIndex, parseKittyLine } from "./termimages.ts";

describe("termimages", () => {
  test("Kitty 행 결합 문자를 0-based 행 번호로 복원한다", () => {
    expect(kittyRowIndex("\u0305\u0305")).toBe(0);
    expect(kittyRowIndex("\u030D\u0305")).toBe(1);
    expect(kittyRowIndex("\u033F\u0305")).toBe(7);
    expect(kittyRowIndex("\u034C\u0305")).toBe(11);
    expect(kittyRowIndex("")).toBe(-1);
  });

  test("CSS rule 에서 전경색을 추출한다", () => {
    expect(kittyColorFromRule("color:rgb(21,254,179);")).toBe("rgb(21,254,179)");
    expect(kittyColorFromRule("background:#000;color:rgb(1,2,3);font-weight:700;")).toBe("rgb(1,2,3)");
    expect(kittyColorFromRule("background:#000;")).toBe("");
  });

  test("ANSI 줄에서 Kitty 이미지 ID 와 행 번호를 읽는다", () => {
    const line = `  \x1b[0m\x1b[38;2;120;120;120m│\x1b[0m\x1b[38;2;21;254;179m${IMAGE_CELL}\u033F\u0305${IMAGE_CELL}\u033F\u030D\x1b[0m\x1b[38;2;120;120;120m│\x1b[0m`;
    expect(parseKittyLine(line)).toEqual({ id: "rgb(21,254,179)", row: 7 });
  });

  test("⎿ [Image #14] 라벨과 아래 박스 안의 Kitty 이미지 ID·총 줄 수를 짝짓고 스크롤 뒤에도 기억한다", () => {
    const ids = new Map<string, number>();
    const totals = new Map<string, number>();
    const lines = [
      "\x1b[0m\x1b[38;2;50;100;235m▌\x1b[0m 했어. 흠 보니까",
      "\x1b[0m\x1b[38;2;120;120;120m  ⎿ \xa0\x1b[0m[Image #14]",
      "  \x1b[0m\x1b[38;2;120;120;120m╭─────────────────────────╮\x1b[0m",
      `  │\x1b[38;2;21;254;179m${IMAGE_CELL}\u0305\u0305${IMAGE_CELL}\u0305\u030D\x1b[0m│`,
      `  │\x1b[38;2;21;254;179m${IMAGE_CELL}\u030D\u0305${IMAGE_CELL}\u030D\u030D\x1b[0m│`,
      `  │\x1b[38;2;21;254;179m${IMAGE_CELL}\u033F\u0305${IMAGE_CELL}\u033F\u030D\x1b[0m│`,
      "  \x1b[0m\x1b[38;2;120;120;120m╰─────────────────────────╯\x1b[0m",
    ];
    bindKittyImageLabels("wFB:p1", lines, ids, totals);
    expect(ids.get("wFB:p1\0rgb(21,254,179)")).toBe(14);
    expect(totals.get("wFB:p1\0rgb(21,254,179)")).toBe(8);

    // 라벨 줄이 스크롤 밖으로 밀려나도 기존 매핑과 총 줄 수가 유지된다.
    bindKittyImageLabels("wFB:p1", lines.slice(4), ids, totals);
    expect(ids.get("wFB:p1\0rgb(21,254,179)")).toBe(14);
    expect(totals.get("wFB:p1\0rgb(21,254,179)")).toBe(8);
  });

  test("라벨이 없는 Kitty 이미지 블록은 엉뚱한 번호에 묶이지 않는다", () => {
    const ids = new Map<string, number>();
    const totals = new Map<string, number>();
    const lines = [
      `\x1b[38;2;21;254;180m${IMAGE_CELL}\u0305\u0305\x1b[0m`,
      `\x1b[38;2;21;254;180m${IMAGE_CELL}\u030D\u0305\x1b[0m`,
    ];
    bindKittyImageLabels("wFB:p1", lines, ids, totals);
    expect(ids.size).toBe(0);
    expect(totals.get("wFB:p1\0rgb(21,254,180)")).toBe(2);
  });
});
