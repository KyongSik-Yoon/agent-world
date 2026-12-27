import { describe, expect, test } from "bun:test";

import { applySgr, css, displayCols, plain, setPalette, splitAtCol, splitColumns, styleKey, tailStyle, trimTrailing } from "./term-ansi.ts";
import * as whole from "./term.ts";

describe("칸 세기", () => {
  test("한글·그림 글자·VS16 은 두 칸, 결합 문자는 0칸이고 끝 공백은 세지 않는다", () => {
    expect(displayCols("abc")).toBe(3);
    expect(displayCols("한글 ab  ")).toBe(7);
    expect(displayCols("✅ ok")).toBe(5);
    expect(displayCols("⚠️ ok")).toBe(5);
    expect(displayCols("e\u0301")).toBe(1);
  });

  test("trimRightGap 은 20칸 넘는 공백 뒤의 오른쪽 정렬 글을 빼고 센다", () => {
    const line = `left${" ".repeat(30)}right`;
    expect(displayCols(line)).toBe(39);
    expect(displayCols(line, true)).toBe(4);
  });
});

describe("줄 가르기", () => {
  test("splitColumns 와 splitAtCol 은 색상 코드를 잃지 않고 한글 칸에 맞춰 같은 자리를 가른다", () => {
    const line = "\x1b[31m한글\x1b[0m│ab";
    for (const split of [splitColumns, splitAtCol]) {
      const [left, right] = split(line, 4);
      expect(plain(left)).toBe("한글");
      expect(plain(right)).toBe("│ab");
      expect(left + right).toBe(line);
    }
  });

  test("trimTrailing 이 뗀 꼬리의 색상 코드는 tailStyle 로 다음 줄에 이어진다", () => {
    const line = "\x1b[1;34m고른 줄   \x1b[0m  ";
    const trimmed = trimTrailing(line);
    expect(trimmed).toBe("\x1b[1;34m고른 줄");
    const bold = applySgr({}, [1, 34]);
    expect(styleKey(tailStyle(bold, line.slice(trimmed.length)))).toBe(styleKey({}));
    // 뗄 것이 없으면 같은 문자열을 그대로 돌려준다.
    expect(trimTrailing("ab")).toBe("ab");
  });
});

describe("테마 색", () => {
  test("setPalette 로 넣은 색이 16색 코드에 쓰인다", () => {
    const colors = Array.from({ length: 16 }, (_, i) => `#0000${i.toString(16).padStart(2, "0")}`);
    try {
      setPalette(colors);
      expect(css(applySgr({}, [31]))).toContain(colors[1]!);
      expect(css(applySgr({}, [38, 5, 12]))).toContain(colors[12]!);
    } finally {
      setPalette([]);
    }
  });
});

test("term.ts 는 나누기 전에 내보내던 이름을 모두 그대로 내보낸다", () => {
  const names = [
    "ClickGate", "HoverSender", "InputCaret", "TermKeys", "TermMouse", "TermOverlay", "TermScreen",
    "applyScreenShift", "applySgr", "bannerRanges", "blankColumns", "boxForm", "classifyInput", "codeToKey", "createStackPaneCaches",
    "displayCols", "dropColumns", "findSplitRegion", "footerStart", "gridRanges", "isTable", "keyToInput", "liftSideBoxes",
    "loadTermTheme", "mapFlowCell", "markInput", "matchRows", "panelLines", "panelLinesMapped", "patchLine", "plainText",
    "rawDisplayCols", "renderLine", "renderPanel", "sameLineMetrics", "shotRanges", "splitColumns", "splitRightBorder",
    "stackPanes", "undropCol", "unfoldLine",
  ];
  expect(Object.keys(whole).sort()).toEqual(names.sort());
});
