import { describe, expect, test } from "bun:test";
import * as THREE from "three";
import type { AgentView, WorldSnapshot } from "../../shared/types.ts";

function makeAgent(id: string, over: Partial<AgentView> = {}): AgentView {
  return {
    id,
    paneId: id,
    vendor: "claude",
    workspaceId: "ws-1",
    workspaceLabel: "app",
    workspaceNumber: 1,
    title: id,
    status: "idle",
    statusSource: "herdr",
    focused: false,
    cwd: "/tmp/app",
    hasLog: false,
    recent: [],
    statusSince: 1000,
    subagents: 0,
    ...over,
  };
}

function makeSnapshot(agents: AgentView[], at = 1000): WorldSnapshot {
  return {
    at,
    herdr: true,
    control: true,
    workspaces: [{ id: "ws-1", number: 1, label: "app", cwd: "/tmp/app", kind: "repo", repo: undefined } as unknown as WorldSnapshot["workspaces"][number]],
    tabs: [],
    panes: [],
    agents,
    usage: [],
    projects: [],
  };
}

/**
 * WebGL 컨텍스트 없이 WorldScene 의 sync·setCovered·select·setFilter 실제 경로(신규 Actor 생성 포함)를 검증한다.
 */
async function withSceneHarness(
  run: (ctx: {
    scene: import("./scene.ts").WorldScene;
    actors: Map<string, import("./actor.ts").Actor>;
    counts: { rebuild: number; labelSign: number; signal: number; restage: number; scheduleFrame: number; pauseLoop: number };
  }) => void,
): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  const prev = {
    location: g.location,
    matchMedia: g.matchMedia,
    document: g.document,
    window: g.window,
    ResizeObserver: g.ResizeObserver,
    requestAnimationFrame: g.requestAnimationFrame,
    cancelAnimationFrame: g.cancelAnimationFrame,
    HTMLElement: g.HTMLElement,
  };

  class FakeEl {
    tagName: string;
    className = "";
    style: Record<string, string> & { setProperty: (k: string, v: string) => void } = Object.assign(
      {} as Record<string, string>,
      {
        setProperty(k: string, v: string) {
          (this as unknown as Record<string, string>)[k] = v;
        },
      },
    );
    dataset: Record<string, string> = {};
    attrs: Record<string, string> = {};
    children: FakeEl[] = [];
    parentNode: FakeEl | null = null;
    textContent = "";
    title = "";
    type = "";
    hidden = false;
    width = 0;
    height = 0;
    constructor(tag: string) {
      this.tagName = tag.toUpperCase();
    }
    setAttribute(k: string, v: string): void {
      this.attrs[k] = v;
    }
    hasAttribute(k: string): boolean {
      return k in this.attrs;
    }
    toggleAttribute(k: string, force?: boolean): boolean {
      const on = force ?? !(k in this.attrs);
      if (on) this.attrs[k] = "";
      else delete this.attrs[k];
      return on;
    }
    append(...nodes: Array<FakeEl | string>): void {
      for (const n of nodes) {
        if (n instanceof FakeEl) {
          n.parentNode = this;
          this.children.push(n);
        }
      }
    }
    replaceChildren(...nodes: Array<FakeEl | string>): void {
      this.children = [];
      this.append(...nodes);
    }
    remove(): void {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    }
    addEventListener(): void {}
    getContext(): Record<string, unknown> {
      return {
        createLinearGradient: () => ({ addColorStop: () => {} }),
        fillRect: () => {},
        fillStyle: "",
      };
    }
    classList = {
      toggle: () => false,
      add: () => {},
      remove: () => {},
      contains: () => false,
    };
  }

  g.HTMLElement = FakeEl;
  g.location = { search: "", hash: "", pathname: "/" };
  g.matchMedia = () => ({ matches: false, addEventListener: () => {} });
  g.document = {
    documentElement: { lang: "ko" },
    body: new FakeEl("body"),
    hidden: false,
    visibilityState: "visible",
    hasFocus: () => true,
    createElement: (tag: string) => new FakeEl(tag),
    createElementNS: (_ns: string, tag: string) => new FakeEl(tag),
    createTextNode: (text: string) => text,
    addEventListener: () => {},
  };
  g.window = { devicePixelRatio: 1, addEventListener: () => {} };
  g.ResizeObserver = class {
    observe(): void {}
    disconnect(): void {}
  };
  g.requestAnimationFrame = () => 1;
  g.cancelAnimationFrame = () => {};

  try {
    const { WorldScene } = await import("./scene.ts");
    const { buildLayout } = await import("./layout.ts");

    const counts = { rebuild: 0, labelSign: 0, signal: 0, restage: 0, scheduleFrame: 0, pauseLoop: 0 };
    const actors = new Map<string, import("./actor.ts").Actor>();
    const instance = Object.create(WorldScene.prototype) as Record<string, unknown>;
    const threeScene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(36, 1, 0.5, 600);
    camera.position.set(0, 34, 44);
    const controls = { target: new THREE.Vector3(0, 0.5, 0), maxDistance: 130, update: () => {} };

    Object.assign(instance, {
      scene: threeScene,
      camera,
      controls,
      env: {
        group: new THREE.Group(),
        rebuild: () => {
          counts.rebuild += 1;
        },
        labelSign: () => {
          counts.labelSign += 1;
          return false;
        },
        setSignal: () => {
          counts.signal += 1;
        },
      },
      labels: { attach: () => {}, detach: () => {} },
      actors,
      actorList: [],
      hitList: [],
      shells: new Map(),
      shellKey: "",
      placeKey: "",
      coordKey: "",
      lastProjects: undefined,
      layout: buildLayout([]),
      layoutKey: null,
      selectedId: null,
      hoveredId: null,
      flight: null,
      home: null,
      covered: false,
      pendingSnapshot: null,
      pendingSelectFly: false,
      filterPass: null,
      filterDirty: false,
      parked: false,
      released: false,
      labelsDirty: 0,
      lastInputAt: 0,
      easeUntil: 0,
      shadowAt: 0,
      timer: undefined,
      raf: 0,
      dueAt: 0,
      chained: false,
      idling: false,
      skip: 0,
      clock: { getDelta: () => 0.016, elapsedTime: 0 },
      inset: { left: 0, right: 0, bottom: 0 },
      shiftX: 0,
      shiftY: 0,
      container: { clientWidth: 1200, clientHeight: 800 },
      callbacks: { onSelect: () => {}, onHover: () => {}, onPlot: () => {} },
    });

    instance.overview = () => {};
    instance.scheduleFrame = () => {
      counts.scheduleFrame += 1;
    };
    instance.pauseLoop = () => {
      counts.pauseLoop += 1;
      instance.parked = true;
    };
    instance.restage = () => {
      counts.restage += 1;
      const id = instance.selectedId as string | null;
      if (id && actors.has(id)) {
        instance.flight = { target: new THREE.Vector3(1, 0.8, 1), distance: 21, at: performance.now() };
      }
    };

    run({ scene: instance as unknown as import("./scene.ts").WorldScene, actors, counts });
  } finally {
    g.location = prev.location;
    g.matchMedia = prev.matchMedia;
    g.document = prev.document;
    g.window = prev.window;
    g.ResizeObserver = prev.ResizeObserver;
    g.requestAnimationFrame = prev.requestAnimationFrame;
    g.cancelAnimationFrame = prev.cancelAnimationFrame;
    g.HTMLElement = prev.HTMLElement;
  }
}

describe("WorldScene 숨겨진 장면 sync 보류 및 복귀 정합성", () => {
  test("초기 레이아웃이 잡힌 뒤 covered=true 인 동안 sync 를 보류하고, setCovered(false) 에서 최신 스냅샷을 1회 반영한다", () =>
    withSceneHarness(({ scene, actors, counts }) => {
      const a1 = makeAgent("a1", { status: "idle" });

      // 1) 초기 레이아웃(layoutKey === null) 전에는 covered=true 여도 첫 sync 를 보류하지 않고 무대를 짓는다.
      scene.setCovered(true);
      scene.sync(makeSnapshot([a1], 1000));
      expect(counts.rebuild).toBe(1);
      expect(counts.signal).toBe(1);
      expect(actors.get("a1")!.view.status).toBe("idle");

      // 2) 초기 레이아웃 이후 covered=true 인 동안에는 sync 가 3D/이름표 갱신을 수행하지 않고 pendingSnapshot 만 저장한다.
      scene.sync(makeSnapshot([makeAgent("a1", { status: "working" })], 2000));
      scene.sync(makeSnapshot([makeAgent("a1", { status: "done" })], 3000));
      expect(counts.labelSign).toBe(0);
      expect(counts.signal).toBe(1);
      expect(actors.get("a1")!.view.status).toBe("idle");

      // 3) setCovered(false) 로 걷히면 보류 중이던 최신 스냅샷(done)만 즉시 1회 sync 한다.
      scene.setCovered(false);
      expect(counts.signal).toBe(2);
      expect(counts.labelSign).toBe(1);
      expect(actors.get("a1")!.view.status).toBe("done");
      expect(counts.scheduleFrame).toBe(1);
    }));

  test("covered=true 중 pendingSnapshot 으로 새로 합류한 에이전트의 선택·카메라 이동·필터가 setCovered(false) 복귀 시 누락 없이 반영된다", () =>
    withSceneHarness(({ scene, actors, counts }) => {
      const a1 = makeAgent("a1", { status: "idle" });
      const a2 = makeAgent("a2", { status: "working" });

      // 1) 초기 레이아웃 구축(a1 만 존재)
      scene.sync(makeSnapshot([a1], 1000));
      expect(actors.has("a1")).toBe(true);
      expect(actors.has("a2")).toBe(false);

      // 2) 화면을 덮은 뒤 a2 가 새로 합류한 스냅샷이 도착하고, covered 중에 a2 선택(fly=true)과 필터를 적용한다.
      scene.setCovered(true);
      scene.sync(makeSnapshot([a1, a2], 2000));
      scene.select("a2", true);
      scene.setFilter((v) => v.status === "working");

      // 덮여 있는 동안에는 신규 Actor 생성·카메라 restage·필터 적용이 모두 보류된다.
      expect(actors.has("a2")).toBe(false);
      expect(counts.restage).toBe(0);
      expect(actors.get("a1")!.muted).toBe(false);

      // 3) setCovered(false) 로 걷히면 pendingSnapshot flush 로 a2 가 생성되고, selected·muted·카메라 비행이 일관되게 반영된다.
      scene.setCovered(false);
      expect(actors.has("a2")).toBe(true);
      expect(actors.get("a2")!.view.status).toBe("working");
      expect(actors.get("a2")!.selected).toBe(true);
      expect(actors.get("a1")!.selected).toBe(false);
      expect(actors.get("a2")!.muted).toBe(false);
      expect(actors.get("a1")!.muted).toBe(true);
      expect(counts.restage).toBe(1);
      expect((scene as unknown as { flight: unknown }).flight).not.toBeNull();

      // 4) covered=true 중에 필터를 null 로 해제해도 복귀 시 모든 액터의 muted 가 false 로 복원된다.
      scene.setCovered(true);
      scene.setFilter(null);
      expect(actors.get("a1")!.muted).toBe(true);
      scene.setCovered(false);
      expect(actors.get("a1")!.muted).toBe(false);
      expect(actors.get("a2")!.muted).toBe(false);
    }));

  test("sync() 가 working·blocked 상태 변화를 추적해 정적 대기에서 작업 중으로 바뀔 때 장면을 깨운다", () =>
    withSceneHarness(({ scene, counts }) => {
      const internal = scene as unknown as {
        hasWorking: boolean;
        deepAmbient: boolean;
        timer: unknown;
        wake: () => void;
      };
      let woke = 0;
      const origWake = internal.wake.bind(scene);
      internal.wake = () => {
        woke += 1;
        origWake();
      };

      scene.sync(makeSnapshot([makeAgent("a1", { status: "idle" })], 1000));
      expect(internal.hasWorking).toBe(false);
      expect(woke).toBe(0);

      // 완전 정적 대기(deepAmbient) 상태에서 작업 중 에이전트가 생기면 즉시 wake() 로 깨어난다.
      internal.deepAmbient = true;
      scene.sync(makeSnapshot([makeAgent("a1", { status: "working" })], 2000));
      expect(internal.hasWorking).toBe(true);
      expect(woke).toBe(1);
      expect(counts.signal).toBe(2);
    }));
});
