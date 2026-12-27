import { describe, expect, jest, test } from "bun:test";
import type { AgentView, ProjectSummary, WorldSnapshot } from "../shared/types.ts";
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

class HudMiniNode {
  tagName: string;
  className = "";
  attrs: Record<string, string> = {};
  dataset: Record<string, string> = {};
  childNodes: Array<HudMiniNode | string> = [];
  parentNode: HudMiniNode | null = null;
  style: Record<string, string> & { setProperty: (k: string, v: string) => void; removeProperty: (k: string) => void } = Object.assign(
    {} as Record<string, string>,
    {
      setProperty(k: string, v: string) {
        (this as unknown as Record<string, string>)[k] = v;
      },
      removeProperty(k: string) {
        delete (this as unknown as Record<string, string>)[k];
      },
    },
  );
  hidden = false;
  disabled = false;
  innerHTML = "";
  title = "";
  value = "";
  placeholder = "";
  enterKeyHint = "";
  scrollTop = 0;
  clientWidth = 0;
  clientHeight = 500;
  offsetHeight = 40;
  scrollHeight = 40;
  listeners: Record<string, Array<(e?: unknown) => void>> = {};
  classList = {
    add: (...cs: string[]) => {
      const set = new Set(this.className.split(" ").filter(Boolean));
      for (const c of cs) set.add(c);
      this.className = [...set].join(" ");
    },
    remove: (...cs: string[]) => {
      const set = new Set(this.className.split(" ").filter(Boolean));
      for (const c of cs) set.delete(c);
      this.className = [...set].join(" ");
    },
    toggle: (c: string, force?: boolean) => {
      const set = new Set(this.className.split(" ").filter(Boolean));
      const on = force ?? !set.has(c);
      if (on) set.add(c);
      else set.delete(c);
      this.className = [...set].join(" ");
      return on;
    },
    contains: (c: string) => this.className.split(" ").includes(c),
  };
  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }
  get parentElement(): HudMiniNode | null {
    return this.parentNode;
  }
  get children(): HudMiniNode[] {
    return this.childNodes.filter((c): c is HudMiniNode => c instanceof HudMiniNode);
  }
  get childElementCount(): number {
    return this.children.length;
  }
  get isConnected(): boolean {
    return true;
  }
  hasChildNodes(): boolean {
    return this.childNodes.length > 0;
  }
  setAttribute(k: string, v: string): void {
    this.attrs[k] = v;
    if (k === "hidden") this.hidden = true;
    if (k.startsWith("data-")) {
      const prop = k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
      this.dataset[prop] = v;
    }
  }
  hasAttribute(k: string): boolean {
    return k in this.attrs;
  }
  getAttribute(k: string): string | null {
    return k in this.attrs ? this.attrs[k]! : null;
  }
  removeAttribute(k: string): void {
    delete this.attrs[k];
  }
  scrollIntoView(): void {}
  popovers = 0;
  showPopover(): void {
    this.popovers += 1;
  }
  toggleAttribute(k: string, force?: boolean): boolean {
    const on = force ?? !(k in this.attrs);
    if (on) this.attrs[k] = "";
    else delete this.attrs[k];
    return on;
  }
  append(...nodes: Array<HudMiniNode | string>): void {
    for (const n of nodes) {
      if (n instanceof HudMiniNode) {
        n.remove();
        n.parentNode = this;
      }
      this.childNodes.push(n);
    }
  }
  appendChild<T extends HudMiniNode | string>(node: T): T {
    this.append(node);
    return node;
  }
  replaceChildren(...nodes: Array<HudMiniNode | string>): void {
    for (const c of this.childNodes) if (c instanceof HudMiniNode) c.parentNode = null;
    this.childNodes = [];
    this.append(...nodes);
  }
  replaceWith(node: HudMiniNode): void {
    if (!this.parentNode) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    if (idx >= 0) {
      node.parentNode = this.parentNode;
      this.parentNode.childNodes[idx] = node;
      this.parentNode = null;
    }
  }
  remove(): void {
    if (!this.parentNode) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
    this.parentNode = null;
  }
  addEventListener(type: string, fn: (e?: unknown) => void): void {
    (this.listeners[type] ??= []).push(fn);
  }
  contains(node: unknown): boolean {
    if (node === this) return true;
    return this.childNodes.some((c) => c instanceof HudMiniNode && c.contains(node));
  }
  isEqualNode(other: unknown): boolean {
    return other instanceof HudMiniNode && other.tagName === this.tagName && other.textContent === this.textContent;
  }
  querySelector(): null {
    return null;
  }
  getBoundingClientRect() {
    return { left: 0, right: 400, top: 0, bottom: 40, width: 400, height: 40 };
  }
  focus(): void {}
  blur(): void {}
  select(): void {}
  cloneNode(deep = false): HudMiniNode {
    const copy = new HudMiniNode(this.tagName);
    copy.className = this.className;
    copy.attrs = { ...this.attrs };
    copy.dataset = { ...this.dataset };
    copy.innerHTML = this.innerHTML;
    if (deep) {
      for (const c of this.childNodes) {
        copy.append(c instanceof HudMiniNode ? c.cloneNode(true) : c);
      }
    }
    return copy;
  }
  get textContent(): string {
    return this.childNodes.map((c) => (typeof c === "string" ? c : c.textContent)).join("");
  }
  set textContent(text: string) {
    this.childNodes = [text];
  }
}

function makeHudAgent(id: string, status: AgentView["status"] = "idle", activityText?: string): AgentView {
  return {
    id,
    paneId: id,
    vendor: "claude",
    workspaceId: "ws-1",
    workspaceLabel: "app",
    workspaceNumber: 1,
    title: id,
    status,
    statusSource: "herdr",
    focused: false,
    cwd: "/tmp/app",
    hasLog: false,
    recent: [],
    statusSince: 1000,
    subagents: 0,
    ...(activityText ? { activity: { kind: "tool" as const, name: "Bash", text: activityText, at: "2026-12-24T00:00:00Z" } } : {}),
  };
}

/** 가짜 화면을 깔고 Hud 를 다루는 body 를 돌린 뒤 되돌린다. */
async function withHudDom(body: (byId: Map<string, HudMiniNode>, page: HudMiniNode) => Promise<void>): Promise<void> {
  jest.useFakeTimers();
  const g = globalThis as Record<string, unknown>;
  const prev = {
    document: g.document,
    window: g.window,
    localStorage: g.localStorage,
    matchMedia: g.matchMedia,
    ResizeObserver: g.ResizeObserver,
    IntersectionObserver: g.IntersectionObserver,
    HTMLElement: g.HTMLElement,
    HTMLDivElement: g.HTMLDivElement,
    location: g.location,
    getComputedStyle: g.getComputedStyle,
    addEventListener: g.addEventListener,
    requestAnimationFrame: g.requestAnimationFrame,
    cancelAnimationFrame: g.cancelAnimationFrame,
  };

  const byId = new Map<string, HudMiniNode>();
  for (const id of [
    "chips",
    "project-bar",
    "filter-bar",
    "roster-list",
    "detail",
    "conn",
    "next-count",
    "btn-next",
    "btn-usage",
    "search",
    "search-clear",
    "toasts",
    "topbar",
    "roster",
  ]) {
    byId.set(id, new HudMiniNode(id === "search" ? "input" : "div"));
  }
  byId.get("filter-bar")!.hidden = true;
  const page = new HudMiniNode("body");

  g.HTMLElement = HudMiniNode;
  g.HTMLDivElement = HudMiniNode;
  g.document = {
    documentElement: { lang: "ko", style: { setProperty: () => {} }, classList: { toggle: () => false } },
    body: page,
    hidden: false,
    title: "",
    activeElement: null,
    getElementById: (id: string) => byId.get(id) ?? null,
    createElement: (tag: string) => new HudMiniNode(tag),
    createElementNS: (_ns: string, tag: string) => new HudMiniNode(tag),
    createDocumentFragment: () => new HudMiniNode("#fragment"),
    createTextNode: (text: string) => ({
      data: text,
      get textContent() {
        return this.data;
      },
    }),
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => null,
  };
  g.window = { innerWidth: 1200, innerHeight: 800, getSelection: () => null, addEventListener: () => {} };
  g.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  g.matchMedia = () => ({ matches: false, addEventListener: () => {} });
  g.ResizeObserver = class {
    observe(): void {}
    disconnect(): void {}
  };
  g.IntersectionObserver = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
  g.location = { hash: "", pathname: "/", search: "" };
  g.getComputedStyle = () => ({ fontSize: "12px", paddingTop: "10px", paddingBottom: "10px", lineHeight: "20px" });
  g.addEventListener = () => {};
  g.requestAnimationFrame = () => 1;
  g.cancelAnimationFrame = () => {};

  try {
    await body(byId, page);
  } finally {
    jest.useRealTimers();
    g.document = prev.document;
    g.window = prev.window;
    g.localStorage = prev.localStorage;
    g.matchMedia = prev.matchMedia;
    g.ResizeObserver = prev.ResizeObserver;
    g.IntersectionObserver = prev.IntersectionObserver;
    g.HTMLElement = prev.HTMLElement;
    g.HTMLDivElement = prev.HTMLDivElement;
    g.location = prev.location;
    g.getComputedStyle = prev.getComputedStyle;
    g.addEventListener = prev.addEventListener;
    g.requestAnimationFrame = prev.requestAnimationFrame;
    g.cancelAnimationFrame = prev.cancelAnimationFrame;
  }
}

describe("Hud 프로젝트 필터 · 프로젝트 바 캐시 동치성 (항목 5)", () => {
  test("동일 projects 참조 틱에서 coordinatorIds·projectBar 를 재할당하지 않고 O(1) 프로젝트 필터 동치성을 유지한다", () =>
    withHudDom(async (byId) => {
      const { Hud } = await import("./hud.ts");
      let activeFilter: ((a: AgentView) => boolean) | null = null;
      const hud = new Hud({
        onSelect: () => {},
        onHover: () => {},
        onFilter: (fn) => {
          activeFilter = fn;
        },
        onAction: () => {},
      });

      const projects: ProjectSummary[] = [
        {
          id: "p1",
          name: "마을1",
          repos: [{ path: "/tmp/app" }],
          coordinatorPaneId: "c1",
          members: [{ paneId: "w1", joinedAt: 1 }],
          autoReport: true,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: "pEmpty",
          name: "빈마을",
          repos: [],
          members: [],
          autoReport: true,
          createdAt: 2,
          updatedAt: 2,
        },
      ];
      const agents1 = [makeHudAgent("c1", "idle"), makeHudAgent("w1", "working", "step 1"), makeHudAgent("outsider", "idle")];
      const snap1: WorldSnapshot = {
        at: 1000,
        herdr: true,
        control: true,
        workspaces: [],
        tabs: [],
        panes: [],
        agents: agents1,
        usage: [],
        projects,
      };
      hud.update(snap1);

      const internal = hud as unknown as {
        coordinatorIds: Set<string>;
      };
      const coordSetBefore = internal.coordinatorIds;
      expect(coordSetBefore.has("c1")).toBe(true);
      const bar = byId.get("project-bar")!;
      const barButtonsBefore = [...bar.children];
      expect(barButtonsBefore.length).toBe(3); // 전체 + 마을1 + 빈마을

      // 1) 같은 projects 참조로 w1 활동만 바뀐 다음 틱: coordinatorIds 참조와 project-bar DOM 이 그대로 유지된다.
      const snap2: WorldSnapshot = {
        ...snap1,
        at: 2000,
        agents: [agents1[0]!, makeHudAgent("w1", "working", "step 2"), agents1[2]!],
      };
      hud.update(snap2);
      expect(internal.coordinatorIds).toBe(coordSetBefore);
      expect(bar.children[0]).toBe(barButtonsBefore[0]);
      expect(bar.children[1]).toBe(barButtonsBefore[1]);

      // 2) 프로젝트 필터 동치성: p1 은 반장(c1)과 주민(w1)만 통과, outsider 는 제외.
      hud.setProjectFilter("p1");
      expect(activeFilter).not.toBeNull();
      expect(activeFilter!(agents1[0]!)).toBe(true);
      expect(activeFilter!(agents1[1]!)).toBe(true);
      expect(activeFilter!(agents1[2]!)).toBe(false);
      expect(hud.rosterOrder).toEqual(["w1", "c1"]);

      // 3) 빈 마을(pEmpty) 필터는 모든 에이전트를 제외한다.
      hud.setProjectFilter("pEmpty");
      expect(activeFilter!(agents1[0]!)).toBe(false);
      expect(hud.rosterOrder).toEqual([]);

      // 4) 존재하지 않는 마을 필터는 통과 처리(원래 동작과 동치)를 유지한다.
      hud.setProjectFilter("missing-project");
      expect(activeFilter!(agents1[2]!)).toBe(true);
      expect(hud.rosterOrder.length).toBe(3);

      // 5) 새 projects 참조로 p1 멤버에 outsider 가 추가되면 coordinatorIds 와 필터 대상이 즉시 갱신된다.
      hud.setProjectFilter("p1");
      const projectsNext: ProjectSummary[] = [
        {
          ...projects[0]!,
          coordinatorPaneId: "w1",
          members: [{ paneId: "outsider", joinedAt: 2 }],
          updatedAt: 3000,
        },
        projects[1]!,
      ];
      hud.update({ ...snap2, at: 3000, projects: projectsNext });
      expect(internal.coordinatorIds).not.toBe(coordSetBefore);
      expect(internal.coordinatorIds.has("w1")).toBe(true);
      expect(internal.coordinatorIds.has("c1")).toBe(false);
      expect(activeFilter!(agents1[0]!)).toBe(false);
      expect(activeFilter!(agents1[1]!)).toBe(true);
      expect(activeFilter!(agents1[2]!)).toBe(true);
    }));
});

function snapOf(agents: AgentView[], over: Partial<WorldSnapshot> = {}): WorldSnapshot {
  return { at: 1000, herdr: true, control: true, workspaces: [], tabs: [], panes: [], agents, usage: [], ...over };
}

const click = (node: HudMiniNode | undefined): void => {
  for (const fn of node!.listeners.click ?? []) fn();
};

describe("Hud 거르기 표시와 풀기", () => {
  const village: ProjectSummary = {
    id: "p1",
    name: "마을1",
    repos: [],
    members: [
      { paneId: "a1", joinedAt: 1 },
      { paneId: "a2", joinedAt: 1 },
    ],
    autoReport: true,
    createdAt: 1,
    updatedAt: 1,
  };

  const setup = async (snap: WorldSnapshot) => {
    const { Hud } = await import("./hud.ts");
    const seen = { selected: [] as Array<string | null>, filters: [] as Array<((a: AgentView) => boolean) | null>, builds: 0 };
    const hud = new Hud({
      onSelect: (id) => {
        seen.selected.push(id);
        // 상태 창까지 그리지 않고 고른 것만 옮긴다.
        (hud as unknown as { selectedId: string | null }).selectedId = id;
      },
      onHover: () => {},
      onFilter: (fn) => seen.filters.push(fn),
      onAction: () => {},
      onBuild: () => (seen.builds += 1),
    });
    hud.update(snap);
    return { hud, seen };
  };

  test("상태·마을·검색 중 하나라도 켜지면 몇 명 보는 중인지 알리고, 누르면 셋을 한 번에 푼다", () =>
    withHudDom(async (byId, page) => {
      const { hud, seen } = await setup(snapOf([makeHudAgent("a1", "working"), makeHudAgent("a2"), makeHudAgent("b1")], { projects: [village] }));
      const bar = byId.get("filter-bar")!;
      const search = byId.get("search")!;
      expect(bar.hidden).toBe(true);
      expect(page.hasAttribute("data-filtered")).toBe(false);

      hud.setProjectFilter("p1");
      expect(bar.hidden).toBe(false);
      expect(bar.textContent).toContain("2/3명 보는 중");
      expect(page.hasAttribute("data-filtered")).toBe(true);

      search.value = "a";
      for (const fn of search.listeners.input!) fn();
      click(byId.get("chips")!.children[3]); // 깔때기·확인 필요·완료 다음의 작업 중
      expect(bar.textContent).toContain("1/3명 보는 중");
      expect(hud.rosterOrder).toEqual(["a1"]);

      const before = seen.filters.length;
      click(bar);
      expect(seen.filters.slice(before)).toEqual([null]);
      expect(search.value).toBe("");
      expect(hud.rosterOrder.length).toBe(3);
      expect(bar.hidden).toBe(true);
      expect(page.hasAttribute("data-filtered")).toBe(false);
    }));

  test("거른 결과가 없으면 빈 목록에서 바로 풀 수 있다", () =>
    withHudDom(async (byId) => {
      const { hud } = await setup(snapOf([makeHudAgent("a1")]));
      const search = byId.get("search")!;
      search.value = "없는이름";
      for (const fn of search.listeners.input!) fn();
      const cta = byId.get("roster-list")!.children[0]!.children[0]!;
      expect(cta.textContent).toBe("필터 모두 풀기");
      click(cta);
      expect(hud.rosterOrder).toEqual(["a1"]);
    }));

  test("에이전트가 없을 때의 집 짓기 단추는 조작할 수 있는 월드에서만 나온다", () =>
    withHudDom(async (byId) => {
      const { hud, seen } = await setup(snapOf([]));
      const list = byId.get("roster-list")!;
      const cta = list.children[0]!.children[0]!;
      expect(cta.textContent).toBe("집 짓기");
      click(cta);
      expect(seen.builds).toBe(1);

      hud.update(snapOf([], { control: false }));
      expect(list.children[0]!.children.length).toBe(0);
      hud.update(snapOf([], { herdr: false }));
      expect(list.children[0]!.children.length).toBe(0);
    }));

  test("검색 입력란의 Enter 는 목록의 첫 줄을, ↓ 는 고른 줄의 아래를 고른다", () =>
    withHudDom(async (byId) => {
      const { seen } = await setup(snapOf([makeHudAgent("a1"), makeHudAgent("a2"), makeHudAgent("b1")]));
      const search = byId.get("search")!;
      const press = (key: string): void => {
        for (const fn of search.listeners.keydown!) fn({ key, preventDefault() {}, stopPropagation() {} });
      };
      search.value = "a";
      for (const fn of search.listeners.input!) fn();
      press("Enter");
      press("ArrowDown");
      expect(seen.selected).toEqual(["a1", "a2"]);
    }));
});

describe("Hud 연결 표시", () => {
  test("끊긴 동안만 단추가 되고, 휴대폰 폭에서만 최상위 층의 띠로 한 번 뜬다", () =>
    withHudDom(async (byId) => {
      const media = { matches: false, addEventListener: () => {} };
      (globalThis as Record<string, unknown>).matchMedia = () => media;
      const { Hud } = await import("./hud.ts");
      const hud = new Hud({ onSelect: () => {}, onHover: () => {}, onFilter: () => {}, onAction: () => {} });
      const conn = byId.get("conn")!;
      hud.setConnection("down", "끊김");
      expect(conn.attrs).toEqual({ role: "button", tabindex: "0" });
      hud.setConnection("live", "연결됨");
      expect(conn.attrs).toEqual({});
      media.matches = true;
      hud.setConnection("down", "끊김");
      hud.setConnection("down", "끊김");
      expect([conn.attrs.popover, conn.popovers]).toEqual(["manual", 1]);
      hud.setConnection("live", "연결됨");
      expect(conn.attrs).toEqual({});
    }));
});

describe("Hud 휴대폰에서 큰 창에 덮인 동안", () => {
  test("온 스냅샷은 들고만 있어 목록을 고치지 않고, 다음 update 에서 한 번에 맞춘다", () =>
    withHudDom(async (byId) => {
      const { Hud } = await import("./hud.ts");
      const hud = new Hud({ onSelect: () => {}, onHover: () => {}, onFilter: () => {}, onAction: () => {} });
      const snap = (status: AgentView["status"]): WorldSnapshot =>
        ({ agents: [makeHudAgent("a1", status)], panes: [], workspaces: [], tabs: [], projects: [] }) as unknown as WorldSnapshot;
      const rowStatus = (): string | undefined => {
        const find = (n: HudMiniNode): HudMiniNode | undefined => (n.classList.contains("row") ? n : n.children.map(find).find(Boolean));
        return find(byId.get("roster-list")!)?.dataset.status;
      };
      hud.update(snap("idle"));
      expect(rowStatus()).toBe("idle");
      hud.setVeiled(true);
      const next = snap("working");
      hud.hold(next);
      expect(rowStatus()).toBe("idle");
      expect(hud.latest).toBe(next);
      hud.update(next);
      hud.setVeiled(false);
      expect(rowStatus()).toBe("working");
    }));
});
