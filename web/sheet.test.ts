import { describe, expect, test } from "bun:test";
import { swipeToClose } from "./sheet.ts";

type Handler = (e: unknown) => void;

/** 서랍 하나와 그 안에서 따로 스크롤되는 두 곳. 손가락을 40px 내렸을 때 서랍이 따라 내려왔는지를 본다. */
function setup() {
  const on: Record<string, Handler> = {};
  const classes = new Set<string>();
  const sheet = {
    style: { transform: "" },
    classList: { add: (c: string) => classes.add(c), remove: (c: string) => classes.delete(c) },
    addEventListener: (type: string, fn: Handler) => (on[type] = fn),
    getBoundingClientRect: () => ({ height: 500, top: 300 }),
  };
  const area = () => {
    const el = { scrollTop: 0, contains: (n: unknown) => n === el, closest: () => null };
    return el;
  };
  const list = area();
  const other = area();
  swipeToClose(sheet as unknown as HTMLElement, [list, other] as unknown as HTMLElement[], () => true, () => {});
  const pull = (target: unknown): boolean => {
    const at = (y: number, timeStamp: number) => ({ touches: [{ clientX: 10, clientY: y }], target, timeStamp, preventDefault: () => {} });
    on.touchstart!(at(100, 0));
    on.touchmove!(at(120, 50));
    on.touchmove!(at(140, 100));
    const dragged = classes.has("dragging");
    on.touchcancel!({ timeStamp: 500 });
    return dragged;
  };
  return { list, other, pull };
}

describe("swipeToClose", () => {
  test("스크롤되는 곳이 맨 위에 있거나 그 밖을 잡으면 서랍이 끌린다", () => {
    const { list, other, pull } = setup();
    expect(pull(list)).toBe(true);
    expect(pull(other)).toBe(true);
    list.scrollTop = 50;
    other.scrollTop = 50;
    expect(pull({ closest: () => null })).toBe(true); // 손잡이·검색칸
  });

  test("펼친 고르기 목록을 넘기는 손가락에는 서랍이 끌려가지 않는다", () => {
    const { pull } = setup();
    expect(pull({ closest: (q: string) => (q === "select" ? {} : null) })).toBe(false);
  });

  test("안에서 내려 보던 중이면, 거슬러 올리는 손가락에 서랍이 닫히지 않는다", () => {
    const { list, other, pull } = setup();
    other.scrollTop = 30;
    expect(pull(other)).toBe(false);
    expect(pull(list)).toBe(true); // 다른 곳의 스크롤 자리는 상관없다
  });
});
