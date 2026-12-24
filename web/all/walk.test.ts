import { afterEach, beforeEach, describe, expect, test } from "bun:test";

describe("web/all/walk 조기 종료 방어", () => {
  const g = globalThis as Record<string, unknown>;
  const saved = {
    location: g.location,
    matchMedia: g.matchMedia,
    document: g.document,
    requestAnimationFrame: g.requestAnimationFrame,
  };

  let queued: Array<(t: number) => void>;

  beforeEach(() => {
    queued = [];
    g.location = { search: "" };
    g.matchMedia = () => ({ matches: false });
    g.document = { hidden: false };
    g.requestAnimationFrame = (cb: (t: number) => void) => {
      queued.push(cb);
      return queued.length;
    };
  });

  afterEach(() => {
    g.location = saved.location;
    g.matchMedia = saved.matchMedia;
    g.document = saved.document;
    g.requestAnimationFrame = saved.requestAnimationFrame;
  });

  test("예약된 프레임 전에 모든 걷기가 settle 되면 루프를 즉시 멈추고 다시 예약하지 않는다", async () => {
    const { walk, settle, counters } = await import(`./walk.ts?early=${Date.now()}`);
    const el = { style: { transform: "", willChange: "" } } as unknown as HTMLElement;

    walk(el, 10, 0);
    expect(queued.length).toBe(1);

    // rAF 실행 전에 걷기를 취소한다.
    settle(el);
    expect(el.style.transform).toBe("");
    expect(el.style.willChange).toBe("");

    // t - last 가 FPS 간격보다 작더라도 walks.size === 0 이면 즉시 종료하고 재예약하지 않는다.
    const cb = queued.shift()!;
    cb(5);
    expect(queued.length).toBe(0);
    expect(counters.frames).toBe(0);

    // running 이 false 로 복구되었으므로 이후 새 walk 가 정상적으로 프레임을 예약한다.
    walk(el, 12, 0);
    expect(queued.length).toBe(1);
    settle(el);
  });
});
