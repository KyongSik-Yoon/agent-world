import { describe, expect, test } from "bun:test";
import * as THREE from "three";
import { muteLook } from "./mute.ts";
import { isTap, nearestHit, pressStart, TOUCH_SNAP_PX } from "./pick.ts";

const at = (x: number, pointerType = "touch", isPrimary = true) => ({ clientX: x, clientY: 0, pointerType, isPrimary, button: 0 });

describe("누르기 판정", () => {
  test("손가락은 12px, 마우스는 5px 까지 밀려도 누르기다", () => {
    const touch = pressStart(at(0));
    expect(isTap(touch, at(12))).toBe(true);
    expect(isTap(touch, at(13))).toBe(false);
    const mouse = pressStart(at(0, "mouse"));
    expect(isTap(mouse, at(5, "mouse"))).toBe(true);
    expect(isTap(mouse, at(6, "mouse"))).toBe(false);
  });

  test("둘째 손가락이 닿으면 어느 쪽을 떼도 누르기가 아니다", () => {
    pressStart(at(0));
    const down = pressStart(at(80, "touch", false));
    expect(down).toBeNull();
    expect(isTap(down, at(0))).toBe(false);
    expect(isTap(down, at(80, "touch", false))).toBe(false);
  });
});

describe("nearestHit", () => {
  const W = 400;
  const H = 400;
  // 원점에서 -z 를 보는 카메라. 거리 10 에서 화면 높이 400px 이 20 단위라 한 단위가 20px 이다.
  const camera = new THREE.PerspectiveCamera(90, 1, 0.1, 100);
  camera.updateMatrixWorld();
  const box = (x: number, z = -10): THREE.Mesh => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 0.001));
    mesh.position.set(x, 0, z);
    mesh.updateMatrixWorld();
    return mesh;
  };

  test("상자 가장자리에서 24px 안이면 잡고, 넘으면 놓는다", () => {
    const mesh = box(0); // 화면에서 가로 180~220
    expect(nearestHit([mesh], camera, W, H, 220 + 23, 200, TOUCH_SNAP_PX)).toBe(mesh);
    expect(nearestHit([mesh], camera, W, H, 220 + 25, 200, TOUCH_SNAP_PX)).toBeNull();
  });

  test("둘 다 닿으면 가까운 쪽을, 겹친 자리면 가운데가 가까운 쪽을 고른다", () => {
    const left = box(0);
    const right = box(4); // 260~300
    expect(nearestHit([left, right], camera, W, H, 236, 200, TOUCH_SNAP_PX)).toBe(left);
    expect(nearestHit([left, right], camera, W, H, 244, 200, TOUCH_SNAP_PX)).toBe(right);
    const over = box(0.5); // 190~230
    expect(nearestHit([left, over], camera, W, H, 212, 200, TOUCH_SNAP_PX)).toBe(over);
  });

  test("카메라 뒤의 캐릭터는 잡지 않는다", () => {
    expect(nearestHit([box(0, 10)], camera, W, H, 200, 200, TOUCH_SNAP_PX)).toBeNull();
  });
});

test("걸러진 확인 필요는 다른 상태보다 또렷하고 이름표 자리도 먼저 잡는다", () => {
  const blocked = muteLook("blocked");
  for (const status of ["working", "done", "idle", "unknown"] as const) {
    const other = muteLook(status);
    expect(blocked.dim).toBeLessThan(other.dim);
    expect(blocked.ring).toBeGreaterThan(other.ring);
    expect(blocked.pillar).toBeGreaterThan(other.pillar);
    expect(blocked.rank).toBeLessThan(other.rank);
  }
});
