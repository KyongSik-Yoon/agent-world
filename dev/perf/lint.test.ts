import { describe, expect, it } from "bun:test";
import { lintCssText } from "./lint.ts";

describe("화면 성능 린트 — 모바일 배터리·GPU 회귀 방지", () => {
  it("데스크톱 dialog::backdrop 에 블러가 있는데 모바일에서 backdrop-filter: none 으로 끄지 않으면 잡는다", () => {
    const css = `
dialog.dlg::backdrop {
  /* perf-ok: 데스크톱 대화 창이 떠 있는 동안만 */
  backdrop-filter: blur(3px);
}
`;
    const found = lintCssText("web/style.css", css);
    expect(found.length).toBe(1);
    expect(found[0]!.message).toContain("모바일(@media max-width)에서 backdrop-filter: none");
  });

  it("모바일 미디어 쿼리에서 dialog.dlg::backdrop 의 backdrop-filter 를 none 으로 끄면 통과한다", () => {
    const css = `
dialog.dlg::backdrop {
  /* perf-ok: 데스크톱 대화 창이 떠 있는 동안만 */
  backdrop-filter: blur(3px);
}
@media (max-width: 760px) {
  dialog.dlg::backdrop {
    backdrop-filter: none;
  }
}
`;
    expect(lintCssText("web/style.css", css)).toEqual([]);
  });

  it("모바일 미디어 쿼리 안에 backdrop-filter 를 새로 넣으면 잡는다", () => {
    const css = `
@media (max-width: 760px) {
  .sheet {
    backdrop-filter: blur(12px);
  }
}
`;
    const found = lintCssText("web/style.css", css);
    expect(found.length).toBe(1);
    expect(found[0]!.message).toContain("모바일 미디어 쿼리 안의 backdrop-filter");
  });

  it("높이가 70dvh 이상인 큰 dialog 에 plan-dlg·rv-dlg 클래스가 없으면 잡는다", () => {
    const bad = `
dialog.dlg.custom-big {
  height: 92dvh;
}
`;
    const found = lintCssText("web/style.css", bad);
    expect(found.length).toBe(1);
    expect(found[0]!.message).toContain("plan-dlg/rv-dlg 클래스가 없다");

    const good = `
dialog.dlg.plan-dlg.custom-big {
  height: 92dvh;
}
`;
    expect(lintCssText("web/style.css", good)).toEqual([]);
  });
});
