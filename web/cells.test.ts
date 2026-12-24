import { describe, expect, test } from "bun:test";
import { CELL_SHEET_CSS, drawnClass } from "./cells.ts";

describe("둥근 모서리(╭╮╯╰) 렌더링 규칙", () => {
  test("네 모서리 모두 blk 클래스와 정원 radial-gradient + 0.5px 겹침 직선 토막 규칙을 생성한다", () => {
    const cases: Array<[ch: string, sel: string, at: string, hSide: string, vSide: string]> = [
      ["╭", "b256d", "100% 100%", "right 0.5px", "top"],
      ["╮", "b256e", "0 100%", "left 0.5px", "top"],
      ["╯", "b256f", "0 0", "left 0.5px", "bottom"],
      ["╰", "b2570", "100% 0", "right 0.5px", "bottom"],
    ];
    const rules = CELL_SHEET_CSS.split("\n");
    for (const [ch, sel, at, hSide, vSide] of cases) {
      expect(drawnClass(ch)).toBe(`blk ${sel}`);
      const rule = rules.find((r) => r.startsWith(`.term .${sel}{`));
      expect(rule).toBeDefined();
      expect(rule).toContain(`radial-gradient(circle at ${at},`);
      expect(rule).toContain(`${hSide} ${vSide} calc(var(--term-line,1.22)*0.5em - 0.5px)`);
      expect(rule).toContain("linear-gradient(currentColor,currentColor)");
      // SVG 마스크(타원 찌그러짐·단차 원인)와 border(배율 1.5 내림 스냅 원인)를 쓰지 않는다.
      expect(rule).not.toContain("mask:");
      expect(rule).not.toContain("border-");
    }
  });

  test("점선·대각선과 일반 직선 상자 문자는 기존 규칙을 유지한다", () => {
    expect(drawnClass("─")).toBe("blk b2500");
    expect(drawnClass("│")).toBe("blk b2502");
    expect(drawnClass("┄")).toBe("blk b2504");
    expect(drawnClass("╱")).toBe("blk b2571");
    expect(CELL_SHEET_CSS).toContain(".term .b2504{background:currentColor;-webkit-mask:");
    expect(CELL_SHEET_CSS).toContain(".term .b2571{background:currentColor;-webkit-mask:");
  });
});
