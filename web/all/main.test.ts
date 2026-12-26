import { afterAll, expect, jest, test } from "bun:test";
import type { AllOp } from "../../shared/types.ts";

type El = HTMLElement & { dispatch(type: string, e: Record<string, unknown>): void };

// main.ts 는 읽히는 순간 화면에 붙어 돌기 시작한다 — 한 번 읽어 한 흐름으로 본다.
const g = globalThis as unknown as Record<string, unknown>;
const doc = document as unknown as Record<string, unknown>;
const prev = { fetch: g.fetch, addEventListener: g.addEventListener };
const prevDoc = { body: doc.body, getElementById: doc.getElementById, createElementNS: doc.createElementNS };
const byId = new Map<string, El>();
const el = (id: string): El => {
  if (!byId.has(id)) byId.set(id, document.createElement("div") as unknown as El);
  return byId.get(id)!;
};
/** 서버의 답: 상태 코드, 또는 이어서 밀어 넣을 수 있는 흐름. */
let answer: () => Promise<unknown>;
let asked = 0;

afterAll(() => {
  jest.useRealTimers();
  Object.assign(g, prev);
  Object.assign(doc, prevDoc);
});

test("열쇠 창을 닫아도, 서버와 끊겨도, 닿지 않는 섬을 눌러도 막다른 화면이 되지 않는다", async () => {
  jest.useFakeTimers();
  g.addEventListener = () => {};
  g.fetch = () => {
    asked += 1;
    return answer();
  };
  doc.body = document.createElement("body");
  doc.getElementById = el;
  doc.createElementNS = (_ns: string, tag: string) => document.createElement(tag);
  Object.assign(el("grid").style, { getPropertyValue: () => "", setProperty: () => {} });
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 50; i += 1) await Promise.resolve();
  };
  const conn = el("conn");
  const button = (): El => conn.children[1] as El;
  const dialog = el("key-dialog") as unknown as HTMLDialogElement;

  // 1) 중계가 열쇠를 모른다고 한다 — 창을 닫아도 다시 여는 단추가 남는다.
  answer = async () => ({ status: 401 });
  await import("./main.ts");
  await settle();
  expect(dialog.open).toBe(true);
  el("key-cancel").click();
  expect([dialog.open, conn.hidden, button().hidden, button().textContent]).toEqual([false, false, false, "열쇠 입력"]);
  button().click();
  expect(dialog.open).toBe(true);

  // 2) 열쇠를 넣었는데 서버에 닿지 않는다 — 기다리지 않고 바로 다시 붙을 수 있다.
  answer = async () => {
    throw new Error("offline");
  };
  (el("key-input") as unknown as HTMLInputElement).value = "a".repeat(32);
  el("key-form").dispatch("submit", { preventDefault() {} });
  await settle();
  expect([dialog.open, button().textContent, asked]).toEqual([false, "다시 연결", 2]);

  let push!: (ops: AllOp[]) => void;
  answer = async () => ({
    ok: true,
    status: 200,
    body: new ReadableStream<Uint8Array>({
      start: (c) => {
        push = (ops) => c.enqueue(new TextEncoder().encode(`data:${JSON.stringify(ops)}\n\n`));
      },
    }),
  });
  button().click();
  await settle();
  expect([asked, conn.hidden]).toEqual([3, true]);
  // 직접 붙었으니 걸려 있던 재시도는 돌지 않는다.
  jest.advanceTimersByTime(10_000);
  expect(asked).toBe(3);

  // 3) 닿지 않는 섬을 누르면 무슨 일인지 알리고, 닿으면 걷는다.
  const world = (state: string): AllOp => ({ t: "w", w: { id: "http://b", url: "http://b", name: "거실 PC", state, lots: [], agents: [] } }) as unknown as AllOp;
  push([world("down")]);
  await settle();
  const isle = el("grid").children[0]!;
  const tap = (): void => el("grid").dispatch("click", { target: { closest: () => isle }, preventDefault() {} });
  tap();
  expect([conn.hidden, button().hidden]).toEqual([false, true]);
  expect(conn.textContent).toContain("거실 PC 에 닿지 않습니다");
  push([world("open")]);
  await settle();
  expect(conn.hidden).toBe(true);
  // 그대로 닿지 않으면 잠시 뒤 스스로 걷힌다.
  push([world("down")]);
  await settle();
  tap();
  expect(conn.hidden).toBe(false);
  jest.advanceTimersByTime(8000);
  expect(conn.hidden).toBe(true);
});
