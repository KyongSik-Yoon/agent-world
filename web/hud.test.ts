import { describe, expect, test } from "bun:test";
import { detailHeaderToastBox, type ToastRect } from "./hud.ts";

const rect = (left: number, right: number, top: number, height = 30): ToastRect => ({
  left,
  right,
  top,
  bottom: top + height,
  width: right - left,
  height,
});

describe("detailHeaderToastBox", () => {
  test("모바일 전체 폭에서 좌측 햄버거·우측 닫기 단추 사이 중앙에만 얹고 단추 상단선에 맞춘다", () => {
    const box = detailHeaderToastBox(
      390,
      { left: 0, right: 390, width: 390 },
      { top: 6, bottom: 60 },
      [rect(15, 49, 13)],
      rect(341, 375, 13),
    );
    expect(box).toEqual({ top: 13, left: 49, right: 49, overHead: true });
  });

  test("뒤로 가기 단추까지 보이면 두 단추 중 가장 오른쪽 끝까지 피한다", () => {
    const box = detailHeaderToastBox(
      390,
      { left: 0, right: 390, width: 390 },
      { top: 6, bottom: 60 },
      [rect(15, 49, 13), rect(59, 93, 13)],
      rect(341, 375, 13),
    );
    expect(box).toEqual({ top: 13, left: 93, right: 49, overHead: true });
  });

  test("좁은 데스크톱 상태 창에서는 좌측 단추가 없으면 왼쪽을 채우고 우측 확대·닫기 묶음을 피한다", () => {
    const box = detailHeaderToastBox(
      900,
      { left: 500, right: 900, width: 400 },
      { top: 0, bottom: 56 },
      [rect(0, 0, 0, 0)],
      rect(810, 888, 12),
    );
    expect(box).toEqual({ top: 12, left: 500, right: 90, overHead: true });
  });

  test("중앙 가용 폭이 140px 미만이면 좌우 단추를 가리지 않게 머리 바로 아래로 내린다", () => {
    const box = detailHeaderToastBox(
      240,
      { left: 0, right: 240, width: 240 },
      { top: 6, bottom: 60 },
      [rect(15, 65, 13)],
      rect(180, 225, 13),
    );
    expect(box).toEqual({ top: 66, left: 0, right: 0, overHead: false });
  });
});
