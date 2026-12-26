// 손가락·마우스로 캐릭터를 고르는 판정. 누를 때와 뗄 때 한 번씩만 셈한다(장면 프레임에 얹지 않는다).
import * as THREE from "three";

/** 누른 자리에서 이만큼(px)까지 움직인 것은 끌기가 아니라 누르기로 본다. 손가락은 눌리며 밀려 마우스보다 넉넉하게 둔다. */
const TAP_SLOP_PX = 5;
const TOUCH_TAP_SLOP_PX = 12;
/** 손가락이 캐릭터를 빗나갔을 때 이만큼(px) 안의 가장 가까운 캐릭터를 고른다. */
export const TOUCH_SNAP_PX = 24;

export interface Press {
  x: number;
  y: number;
}

type Pointer = Pick<PointerEvent, "clientX" | "clientY" | "pointerType" | "isPrimary">;

/**
 * 누르기의 시작 자리. 둘째 손가락이 닿으면 null 이다 — 벌리기·두 손가락 이동은 어느 손가락을 먼저 떼든 누르기가 아니다.
 * isPrimary 는 닿아 있는 다른 손가락이 없을 때 온 첫 손가락에만 켜지고, 마우스에는 늘 켜져 있다.
 */
export function pressStart(e: Pointer): Press | null {
  return e.isPrimary ? { x: e.clientX, y: e.clientY } : null;
}

export function isTap(down: Press | null, e: Pointer & Pick<PointerEvent, "button">): boolean {
  if (!down || !e.isPrimary || e.button !== 0) return false;
  return Math.hypot(e.clientX - down.x, e.clientY - down.y) <= (e.pointerType === "touch" ? TOUCH_TAP_SLOP_PX : TAP_SLOP_PX);
}

const corner = new THREE.Vector3();

/**
 * 화면 좌표 (x, y)(캔버스 왼쪽 위 기준 px)에서 reach 안에 있는 가장 가까운 상자. 거리는 상자가 화면에서 차지하는 네모까지 잰다 —
 * 가까이 다가가 크게 보이는 캐릭터도 가장자리에서 같은 여유를 갖는다. 네모가 겹치면 가운데가 더 가까운 쪽이다.
 */
export function nearestHit(hits: readonly THREE.Mesh[], camera: THREE.Camera, width: number, height: number, x: number, y: number, reach: number): THREE.Mesh | null {
  let best: THREE.Mesh | null = null;
  let bestGap = reach;
  let bestCenter = Infinity;
  for (const mesh of hits) {
    if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
    const box = mesh.geometry.boundingBox!;
    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;
    let behind = false;
    for (let i = 0; i < 8 && !behind; i += 1) {
      corner.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z);
      corner.applyMatrix4(mesh.matrixWorld).applyMatrix4(camera.matrixWorldInverse);
      // 카메라 뒤의 점은 화면에 뒤집혀 비친다.
      if (corner.z >= 0) behind = true;
      corner.applyMatrix4(camera.projectionMatrix);
      const px = ((corner.x + 1) / 2) * width;
      const py = ((1 - corner.y) / 2) * height;
      left = Math.min(left, px);
      right = Math.max(right, px);
      top = Math.min(top, py);
      bottom = Math.max(bottom, py);
    }
    if (behind) continue;
    const gap = Math.hypot(Math.max(left - x, 0, x - right), Math.max(top - y, 0, y - bottom));
    const center = Math.hypot((left + right) / 2 - x, (top + bottom) / 2 - y);
    if (gap < bestGap || (gap === bestGap && center < bestCenter)) {
      best = mesh;
      bestGap = gap;
      bestCenter = center;
    }
  }
  return best;
}
