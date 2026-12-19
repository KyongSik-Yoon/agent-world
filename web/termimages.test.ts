import { describe, expect, test } from "bun:test";

import { IMAGE_CELL, bindKittyImageLabels, kittyColorFromRule, kittyRowIndex, parseKittyLine, shotRowsKey } from "./termimages.ts";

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
    expect(parseKittyLine(line)).toEqual({ id: "rgb(21,254,179)", row: 7, cols: 2 });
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
    expect(totals.get(shotRowsKey("wFB:p1", "rgb(21,254,179)", 2))).toBe(8);

    // 라벨 줄이 스크롤 밖으로 밀려나도 기존 매핑과 총 줄 수가 유지된다.
    bindKittyImageLabels("wFB:p1", lines.slice(4), ids, totals);
    expect(ids.get("wFB:p1\0rgb(21,254,179)")).toBe(14);
    expect(totals.get(shotRowsKey("wFB:p1", "rgb(21,254,179)", 2))).toBe(8);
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
    expect(totals.get(shotRowsKey("wFB:p1", "rgb(21,254,180)", 1))).toBe(2);
  });

  test("사용자 프롬프트 바로 위에 출력된 테두리 없는 Kitty 이미지와 아래 ⎿ [Image #15] 상자 이미지 모두 같은 번호에 묶인다", () => {
    const ids = new Map<string, number>();
    const totals = new Map<string, number>();
    const lines = [
      "✻ Churned for 4m 27s · done 3:35 PM",
      "  8 commands",
      "",
      `\x1b[0m\x1b[38;2;21;254;184m${IMAGE_CELL}\u0305\u0305${IMAGE_CELL}\u0305\u030D`,
      `\x1b[0m\x1b[38;2;21;254;184m${IMAGE_CELL}\u034B\u0305${IMAGE_CELL}\u034B\u030D`,
      "",
      "\x1b[0m\x1b[38;2;50;100;235m▌\x1b[0m 이번엔 되더라 근데 터미널의 응답을 오면 알려준다더니",
      "\x1b[0m\x1b[38;2;120;120;120m  ⎿ \xa0\x1b[0m[Image #15]",
      "  \x1b[0m\x1b[38;2;120;120;120m╭───────────────────────────╮\x1b[0m",
      `  │\x1b[38;2;21;254;183m${IMAGE_CELL}\u0305\u0305${IMAGE_CELL}\u0305\u030D\x1b[0m│`,
      `  │\x1b[38;2;21;254;183m${IMAGE_CELL}\u033F\u0305${IMAGE_CELL}\u033F\u030D\x1b[0m│`,
      "  \x1b[0m\x1b[38;2;120;120;120m╰───────────────────────────╯\x1b[0m",
    ];
    bindKittyImageLabels("wFB:p1", lines, ids, totals);
    expect(ids.get("wFB:p1\0rgb(21,254,184)")).toBe(15);
    expect(totals.get(shotRowsKey("wFB:p1", "rgb(21,254,184)", 2))).toBe(11);
    expect(ids.get("wFB:p1\0rgb(21,254,183)")).toBe(15);
    expect(totals.get(shotRowsKey("wFB:p1", "rgb(21,254,183)", 2))).toBe(8);
  });

  test("턴 경계(✻ ...) 너머의 이전 미매칭 Kitty 이미지는 다음 턴의 [Image #15] 에 잘못 묶이지 않는다", () => {
    const ids = new Map<string, number>();
    const totals = new Map<string, number>();
    const lines = [
      `\x1b[0m\x1b[38;2;21;254;180m${IMAGE_CELL}\u0305\u0305`,
      "✻ Churned for 1m · done 3:35 PM",
      "▌ 다음 질문",
      "  ⎿ [Image #15]",
      `  │\x1b[38;2;21;254;183m${IMAGE_CELL}\u0305\u0305\x1b[0m│`,
    ];
    bindKittyImageLabels("wFB:p1", lines, ids, totals);
    expect(ids.has("wFB:p1\0rgb(21,254,180)")).toBe(false);
    expect(ids.get("wFB:p1\0rgb(21,254,183)")).toBe(15);
  });

  test("같은 그림을 크게 그렸다 작게 그려도 줄 수를 섞지 않고, 아랫테두리를 본 크기만 확정한다", () => {
    const rows = ["\u0305", "\u030D", "\u030E", "\u0310"];
    const box = (cols: number, n: number, closed: boolean) => [
      "  ⎿ [Image #3]",
      `  ╭${"─".repeat(cols)}╮`,
      ...rows.slice(0, n).map((r) => `  │\x1b[38;2;1;2;3m${`${IMAGE_CELL}${r}\u0305`.repeat(cols)}\x1b[0m│`),
      ...(closed ? [`  \x1b[38;2;9;9;9m╰${"─".repeat(cols)}╯\x1b[0m`] : [""]),
    ];
    const ids = new Map<string, number>();
    const totals = new Map<string, number>();
    const whole = new Set<string>();
    const big = shotRowsKey("p", "rgb(1,2,3)", 12);
    const small = shotRowsKey("p", "rgb(1,2,3)", 4);
    bindKittyImageLabels("p", box(12, 4, false), ids, totals, whole);
    expect(totals.get(big)).toBe(4);
    expect(whole.has(big)).toBe(false);
    bindKittyImageLabels("p", box(4, 2, true), ids, totals, whole);
    expect(totals.get(small)).toBe(2);
    expect(whole.has(small)).toBe(true);
    expect(totals.get(big)).toBe(4);
    bindKittyImageLabels("p", box(12, 4, true), ids, totals, whole);
    expect(whole.has(big)).toBe(true);
    // 나뉜 화면: 아랫테두리 줄에 옆 창의 글이 이어진다. 옆 창의 다른 상자를 제 테두리로 알지 않는다.
    const split = new Set<string>();
    bindKittyImageLabels("p", [...box(4, 2, true).slice(0, -1), `  ╰${"─".repeat(4)}╯      │ ╰──╯ diff`], ids, totals, split);
    expect(split.has(small)).toBe(true);
    split.clear();
    bindKittyImageLabels("p", [...box(4, 2, true).slice(0, -1), "             │ ╰──╯ diff"], ids, totals, split);
    expect(split.size).toBe(0);
  });
});
