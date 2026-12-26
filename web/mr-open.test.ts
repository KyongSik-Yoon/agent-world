import { afterAll, beforeAll, expect, test } from "bun:test";
import { mrClickOf } from "./mr-open.ts";

class El {
  dataset: Record<string, string>;
  constructor(readonly tagName: string, dataset: Record<string, string>, readonly parent?: El) {
    this.dataset = dataset;
  }
  closest(sel: string): El | null {
    const key = sel === "[data-mr-open]" ? "mrOpen" : "fileAgent";
    return key in this.dataset ? this : (this.parent?.closest(sel) ?? null);
  }
}
const g = globalThis as Record<string, unknown>;
const prev = g.Element;
beforeAll(() => void (g.Element = El));
afterAll(() => void (g.Element = prev));

const box = new El("DIV", { fileAgent: "p1" });
const link = new El("CODE", {}, new El("A", { mrOpen: "1398" }, box));
const button = new El("BUTTON", { mrOpen: "42" }, box);
const click = (target: El, over: object = {}): MouseEvent => ({ target, button: 0, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, defaultPrevented: false, ...over }) as unknown as MouseEvent;

test("링크를 그냥 누르면 변경 읽기로, 새 탭으로 여는 손짓이면 브라우저에 맡긴다", () => {
  expect(mrClickOf(click(link))).toEqual({ agentId: "p1", id: 1398 });
  for (const over of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }, { defaultPrevented: true }]) expect(mrClickOf(click(link, over))).toBeUndefined();
});

test("단추는 갈 바깥 주소가 없으니 수정키와 함께 눌러도 연다", () => {
  expect(mrClickOf(click(button, { ctrlKey: true }))).toEqual({ agentId: "p1", id: 42 });
});

test("MR 이 아닌 것이나 어느 에이전트의 글인지 모르는 것은 건드리지 않는다", () => {
  expect(mrClickOf(click(box))).toBeUndefined();
  expect(mrClickOf(click(new El("BUTTON", { mrOpen: "42" })))).toBeUndefined();
});
