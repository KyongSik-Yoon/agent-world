import { describe, expect, test } from "bun:test";
import { CoverGate } from "./cover-gate.ts";

function make(): { gate: CoverGate<number>; full: number[]; light: number[] } {
  const full: number[] = [];
  const light: number[] = [];
  return { gate: new CoverGate<number>((v) => full.push(v), (v) => light.push(v)), full, light };
}

describe("CoverGate", () => {
  test("덮이지 않았으면(데스크톱 포함) 올 때마다 바로 다 반영한다", () => {
    const { gate, full, light } = make();
    gate.push(1);
    gate.push(2);
    gate.setCovered(false);
    expect(full).toEqual([1, 2]);
    expect(light).toEqual([]);
  });

  test("덮인 동안에는 가벼운 것만 하고, 걷힐 때 최신 것만 한 번 반영한다", () => {
    const { gate, full, light } = make();
    gate.push(1);
    gate.setCovered(true);
    gate.push(2);
    gate.push(3);
    gate.setCovered(true);
    expect(full).toEqual([1]);
    expect(light).toEqual([2, 3]);
    gate.setCovered(false);
    gate.setCovered(false);
    expect(full).toEqual([1, 3]);
    gate.push(4);
    expect(full).toEqual([1, 3, 4]);
  });

  test("덮인 동안 온 것이 없으면 걷혀도 아무것도 하지 않는다", () => {
    const { gate, full } = make();
    gate.push(1);
    gate.setCovered(true);
    gate.setCovered(false);
    expect(full).toEqual([1]);
  });

  test("덮인 채로 밀린 것을 먼저 반영할 수 있고, 반영하다 다시 불려도 한 번뿐이다", () => {
    const full: number[] = [];
    const gate: CoverGate<number> = new CoverGate<number>(
      (v) => {
        full.push(v);
        gate.flush();
      },
      () => {},
    );
    gate.setCovered(true);
    gate.push(1);
    gate.flush();
    gate.setCovered(false);
    expect(full).toEqual([1]);
  });
});
