import { describe, expect, test } from "bun:test";
import type { ReviewReport } from "../shared/types.ts";

interface Box {
  className: string;
  value: string;
  parentNode: Box | null;
  children: Box[];
}

describe("ReviewReader 푸터", () => {
  test("글 칸과 보내는 단추는 한 상자(.compose)에, 스킬 표시는 상자 밖에 두고, 다시 그려도 적던 말을 지킨다", async () => {
    const g = globalThis as Record<string, unknown>;
    const prev = g.ResizeObserver;
    g.ResizeObserver = class {
      observe(): void {}
      disconnect(): void {}
    };
    try {
      const { ReviewReader } = await import("./review.ts");
      const inside = new ReviewReader() as unknown as {
        foot: Box;
        note: Box;
        sendBtn: Box;
        slashBadge: Box;
        renderFoot: (report: ReviewReport, canPick: boolean) => void;
      };
      inside.foot = document.createElement("footer") as unknown as Box;
      const report: ReviewReport = { summary: "", items: [], at: 1 };
      inside.renderFoot(report, true);
      const box = inside.note.parentNode!;
      expect(box.className).toBe("compose");
      expect(box.children).toEqual([inside.note, inside.sendBtn]);
      expect(box.parentNode).toBe(inside.foot);
      expect(inside.slashBadge.parentNode).toBe(inside.foot);

      const first = inside.note;
      first.value = "적던 말";
      inside.renderFoot(report, true);
      expect(inside.note).not.toBe(first);
      expect(inside.note.value).toBe("적던 말");
    } finally {
      g.ResizeObserver = prev;
    }
  });
});
