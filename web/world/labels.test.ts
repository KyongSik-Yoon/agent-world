import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as THREE from "three";

class MockEl {
  className = "";
  style: Record<string, string> = {};
  children: MockEl[] = [];
  parentNode: MockEl | null = null;
  append(...nodes: MockEl[]): void {
    for (const n of nodes) {
      n.parentNode = this;
      this.children.push(n);
    }
  }
  remove(): void {
    if (!this.parentNode) return;
    const i = this.parentNode.children.indexOf(this);
    if (i >= 0) this.parentNode.children.splice(i, 1);
    this.parentNode = null;
  }
}

describe("web/world/labels 크기 목록 축소 시 즉시 복원", () => {
  const g = globalThis as Record<string, unknown>;
  const saved = {
    document: g.document,
    ResizeObserver: g.ResizeObserver,
  };

  beforeEach(() => {
    g.document = {
      body: { hasAttribute: () => false },
      createElement: () => new MockEl(),
    };
    g.ResizeObserver = class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    };
  });

  afterEach(() => {
    g.document = saved.document;
    g.ResizeObserver = saved.ResizeObserver;
  });

  test("sizes 길이가 줄어 label.level >= sizes.length 가 되면 RESTORE_MS 를 기다리지 않고 즉시 복원한다", async () => {
    const { LabelLayer } = await import(`./labels.ts?restore=${Date.now()}`);
    const layer = new LabelLayer();
    layer.setSize(800, 600);

    const camera = new THREE.PerspectiveCamera(45, 800 / 600, 0.1, 100);
    camera.position.set(0, 0, 10);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld(true);
    camera.updateProjectionMatrix();

    // 같은 화면 좌표에 두 이름표를 둔다: blocker(우선순위 높음)가 target 을 level 1 로 밀어낸다.
    const anchorA = new THREE.Object3D();
    anchorA.position.set(0, 0, 0);
    anchorA.updateMatrixWorld(true);

    const anchorB = new THREE.Object3D();
    anchorB.position.set(0, 0, 0);
    anchorB.updateMatrixWorld(true);

    const blockerEl = new MockEl();
    layer.attach({
      el: blockerEl as unknown as HTMLElement,
      anchor: anchorA,
      order: "a",
      rank: () => 0,
      sizes: () => [[100, 40]],
    });

    let currentSizes: Array<readonly [number, number]> = [
      [100, 40],
      [40, 20],
    ];
    const levels: number[] = [];
    const targetEl = new MockEl();
    layer.attach({
      el: targetEl as unknown as HTMLElement,
      anchor: anchorB,
      order: "b",
      rank: () => 5,
      sizes: () => currentSizes,
      hideable: () => false,
      setLevel: (lvl: number) => levels.push(lvl),
    });

    // 1단계: blocker 와 겹쳐 target 이 level 1 로 내려간다.
    layer.update(camera, 1000, true);
    expect(levels).toEqual([1]);

    // 2단계: blocker 를 치우고 target 의 sizes 길이를 1로 줄인다(level 1 >= sizes.length 1).
    layer.detach(blockerEl as unknown as HTMLElement);
    currentSizes = [[60, 20]];

    // RESTORE_MS(450ms)보다 훨씬 짧은 10ms 뒤에도 즉시 level 0 으로 복원되고 화면에 표시되어야 한다.
    const waiting = layer.update(camera, 1010, true);
    expect(waiting).toBe(false);
    expect(levels).toEqual([1, 0]);
    expect(targetEl.parentNode?.style.visibility).toBe("");
  });
});
