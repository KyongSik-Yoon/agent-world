import { describe, expect, it } from "bun:test";
import { quietHeavier, quietProblems, quietSample, unionLength, type TraceEvent } from "./quiet.ts";

const ev = (name: string, ts: number, dur: number, tid = 1, args?: object): TraceEvent => ({ name, ph: "X", ts, dur, pid: 7, tid, args });
const MAIN = new Set(["7:1"]);

describe("조용한 시나리오의 초당 지표", () => {
  it("품거나 겹친 구간은 한 번만 센다", () => {
    expect(unionLength([[10, 20], [0, 5], [12, 15], [18, 30]])).toBe(25);
    expect(unionLength([])).toBe(0);
  });

  it("GC 는 main 에서 빼고 따로 적으며, 품은 GC 이벤트를 두 번 세지 않는다", () => {
    const s = quietSample([ev("MajorGC", 0, 90_000), ev("V8.GC_MARK_COMPACTOR", 1000, 80_000), ev("MinorGC", 200_000, 10_000)], MAIN, 10, 150, 2 * 1024 * 1024);
    expect(s.gc).toBeCloseTo(10);
    expect(s.main).toBeCloseTo(5);
    expect(s.heapMb).toBe(2);
  });

  it("메인 스레드의 스타일·타이머만 세고, 바뀐 요소가 없는 스타일 확인은 뺀다", () => {
    const s = quietSample(
      [ev("UpdateLayoutTree", 0, 5, 1, { elementCount: 40 }), ev("UpdateLayoutTree", 9, 5, 1, { elementCount: 0 }), ev("TimerFire", 20, 5), ev("TimerFire", 30, 5, 2), ev("MinorGC", 40, 5000, 2)],
      MAIN,
      2,
      10,
      0,
    );
    expect(s).toMatchObject({ styles: 0.5, styleEls: 20, timers: 0.5, gc: 0, main: 5 });
  });

  it("횟수 상한을 넘으면 실패다", () => {
    const x = { main: 0, gc: 50, heapMb: 9, styles: 1.2, styleEls: 900, timers: 3 };
    expect(quietProblems(x, { styles: 2, timers: 4 })).toEqual([]);
    expect(quietProblems(x, { styles: 1, timers: 2 })).toHaveLength(2);
  });
});

describe("기준과의 비교", () => {
  it("+3ms/s 와 +30% 를 다 넘고 과반 회차가 같은 쪽일 때만 경고한다", () => {
    expect(quietHeavier([10, 10, 10], [14, 15, 14])).toContain("+4.0ms/s");
    expect(quietHeavier([1, 1, 1], [3.5, 3.5, 3.5])).toBeNull();
    expect(quietHeavier([40, 40, 40], [48, 48, 48])).toBeNull();
    expect(quietHeavier([10, 20, 1, 2], [9, 19, 20, 20])).toBeNull();
  });

  it("기준이 0 이면 +3ms/s 만 본다", () => {
    expect(quietHeavier([0, 0, 0], [3, 3, 3])).toBeNull();
    expect(quietHeavier([0, 0, 0], [3.5, 4, 4])).not.toBeNull();
    expect(quietHeavier([], [9])).toBeNull();
  });
});
