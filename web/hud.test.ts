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
  get firstChild(): HudMiniNode | string | null {
    return this.childNodes[0] ?? null;
  }
  get nextSibling(): HudMiniNode | string | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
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
  insertBefore<T extends HudMiniNode | string>(node: T, ref: HudMiniNode | string | null): T {
    if (node instanceof HudMiniNode) {
      node.remove();
      node.parentNode = this;
    }
    if (ref === null) {
      this.childNodes.push(node);
    } else {
      const idx = this.childNodes.indexOf(ref);
      if (idx >= 0) this.childNodes.splice(idx, 0, node);
      else this.childNodes.push(node);
    }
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

  const docVisListeners: Array<() => void> = [];
  const docState = { hidden: false };
  g.HTMLElement = HudMiniNode;
  g.HTMLDivElement = HudMiniNode;
  g.document = {
    documentElement: { lang: "ko", style: { setProperty: () => {} }, classList: { toggle: () => false } },
    body: page,
    get hidden() {
      return docState.hidden;
    },
    set hidden(v: boolean) {
      docState.hidden = v;
    },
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
    addEventListener: (type: string, fn: () => void) => {
      if (type === "visibilitychange") docVisListeners.push(fn);
    },
    removeEventListener: (type: string, fn: () => void) => {
      if (type === "visibilitychange") {
        const i = docVisListeners.indexOf(fn);
        if (i >= 0) docVisListeners.splice(i, 1);
      }
    },
    dispatchVisibility: () => {
      for (const fn of [...docVisListeners]) fn();
    },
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
      const [selBefore, openBefore] = bar.children;
      const optionsBefore = [...selBefore!.children];
      expect(optionsBefore.map((o) => o.textContent)).toEqual(["전체 마을 (2)", "마을1 (2)", "빈마을"]);

      // 1) 같은 projects 참조로 w1 활동만 바뀐 다음 틱: coordinatorIds 참조와 project-bar DOM 이 그대로 유지된다.
      const snap2: WorldSnapshot = {
        ...snap1,
        at: 2000,
        agents: [agents1[0]!, makeHudAgent("w1", "working", "step 2"), agents1[2]!],
      };
      hud.update(snap2);
      expect(internal.coordinatorIds).toBe(coordSetBefore);
      expect(bar.children).toEqual([selBefore!, openBefore!]);
      expect(selBefore!.children.every((o, i) => o === optionsBefore[i])).toBe(true);

      // 2) 프로젝트 필터 동치성: p1 은 반장(c1)과 주민(w1)만 통과, outsider 는 제외.
      hud.setProjectFilter("p1");
      expect(activeFilter).not.toBeNull();
      expect(activeFilter!(agents1[0]!)).toBe(true);
      expect(activeFilter!(agents1[1]!)).toBe(true);
      expect(activeFilter!(agents1[2]!)).toBe(false);
      expect(hud.rosterOrder).toEqual(["c1", "w1"]); // 반장이 맨 위 그룹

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

describe("Hud 모바일 접힌 목록(setRosterVisible) 갱신 보류 및 복귀 동기화", () => {
  test("rosterVisible=false 인 동안 칩·알림수·제목·필터 표시는 갱신하되 숨겨진 목록·프로젝트 바·경과 시간은 건너뛰고, 열릴 때 1회 동기화한다", () =>
    withHudDom(async (byId, page) => {
      const realNow = Date.now;
      let now = 60_000;
      Date.now = () => now;
      try {
        const { Hud } = await import("./hud.ts");
        const hud = new Hud({ onSelect: () => {}, onHover: () => {}, onFilter: () => {}, onAction: () => {} });
        const projects: ProjectSummary[] = [
          {
            id: "p1",
            name: "마을1",
            repos: [],
            members: [{ paneId: "a1", joinedAt: 1 }],
            autoReport: true,
            createdAt: 1,
            updatedAt: 1,
          },
        ];
        const snap1 = snapOf([makeHudAgent("a1", "idle")], { projects, session: "main" });
        hud.update(snap1);

        const list = byId.get("roster-list")!;
        const bar = byId.get("project-bar")!;
        const chips = byId.get("chips")!;
        const nextCount = byId.get("next-count")!;
        const nextBtn = byId.get("btn-next")!;
        const findRow = (id: string): HudMiniNode | undefined =>
          list.children.find((n) => n.classList.contains("row") && n.textContent.includes(id));

        expect(findRow("a1")?.dataset.status).toBe("idle");
        const sel = bar.children[0]!;
        expect(sel.children.length).toBe(2); // 전체 + 마을1
        const optionBefore = sel.children[1];

        // 1) 모바일에서 목록 서랍을 접는다(rosterVisible = false).
        hud.setRosterVisible(false);

        // 2) 스냅샷이 갱신(a1=done, a2=blocked 추가, 마을2 추가)되고 프로젝트 필터도 켠다.
        const projects2: ProjectSummary[] = [
          ...projects,
          { id: "p2", name: "마을2", repos: [], members: [{ paneId: "a2", joinedAt: 2 }], autoReport: true, createdAt: 2, updatedAt: 2 },
        ];
        const snap2 = snapOf(
          [makeHudAgent("a1", "done"), makeHudAgent("a2", "blocked")],
          { projects: projects2, session: "main" },
        );
        hud.update(snap2);
        hud.setProjectFilter("p1");

        // 바깥에 드러나는 칩 수·다음 확인·제목·필터 속성은 즉시 최신값이어야 한다.
        expect(nextCount.textContent).toBe("2");
        expect(nextBtn.dataset.hot).toBe("true");
        expect(document.title).toBe("(2) Agent World — main");
        expect(page.hasAttribute("data-filtered")).toBe(true);
        expect(chips.getAttribute("aria-description")).toBeTruthy();

        // 숨겨진 #roster 내부(#roster-list, #project-bar)는 건드리지 않아 직전 상태가 그대로 남아야 한다.
        expect(findRow("a1")?.dataset.status).toBe("idle");
        expect(findRow("a2")).toBeUndefined();
        expect(sel.children.length).toBe(2);
        expect(sel.children[1]).toBe(optionBefore);
        expect(sel.dataset.active).toBe("");

        // 3) 15초 경과 타이머(refreshAges)가 돌아도 숨겨진 목록 행의 경과 시간은 갱신하지 않는다.
        const ageEl = findRow("a1")!.children.find((c) => c.classList.contains("age"))!;
        const ageBefore = ageEl.textContent;
        now += 5 * 60_000;
        jest.advanceTimersByTime(15_000);
        expect(ageEl.textContent).toBe(ageBefore);

        // 4) 서랍이 열리면(setRosterVisible(true)) 보류된 프로젝트 바·목록·경과 시간이 즉시 1회 동기화된다.
        hud.setRosterVisible(true);
        expect(sel.children.length).toBe(3); // 전체 + 마을1 + 마을2
        expect(sel.children[1]).toBe(optionBefore);
        expect([sel.value, sel.dataset.active]).toEqual(["p1", "true"]);
        expect(findRow("a1")?.dataset.status).toBe("done");
        expect(findRow("a2")).toBeUndefined(); // p1 필터가 켜져 있으므로 a1 만 표시
        expect(byId.get("filter-bar")!.hidden).toBe(false);
        expect(byId.get("filter-bar")!.textContent).toContain("1/2명 보는 중");
        expect(ageEl.textContent).not.toBe(ageBefore);
      } finally {
        Date.now = realNow;
      }
    }));

  test("rosterVisible=false 로 rosterDirty 가 켜진 상태에서 rosterStep() 을 호출하면 먼저 목록을 동기화해 최신 순서를 반환한다", () =>
    withHudDom(async () => {
      const { Hud } = await import("./hud.ts");
      const hud = new Hud({ onSelect: () => {}, onHover: () => {}, onFilter: () => {}, onAction: () => {} });
      hud.update(snapOf([makeHudAgent("a1", "idle")]));
      expect(hud.rosterOrder).toEqual(["a1"]);

      hud.setRosterVisible(false);
      hud.update(snapOf([makeHudAgent("a1", "idle"), makeHudAgent("a2", "blocked")]));
      // 아직 보류 중이라 rosterOrder 는 묵은 상태
      expect(hud.rosterOrder).toEqual(["a1"]);

      // rosterStep(1) 호출 시 즉시 renderRoster() 를 반영해 blocked 우선순위인 a2 를 먼저 돌려준다.
      expect(hud.rosterStep(1)).toBe("a2");
      expect(hud.rosterOrder).toEqual(["a2", "a1"]);
    }));

  test("rosterVisible=false 로 rosterDirty 가 켜진 상태에서 rosterAt(index) 를 호출하면 먼저 목록을 동기화해 최신 순서를 반환한다", () =>
    withHudDom(async () => {
      const { Hud } = await import("./hud.ts");
      const hud = new Hud({ onSelect: () => {}, onHover: () => {}, onFilter: () => {}, onAction: () => {} });
      hud.update(snapOf([makeHudAgent("a1", "idle")]));
      expect(hud.rosterAt(0)).toBe("a1");

      hud.setRosterVisible(false);
      hud.update(snapOf([makeHudAgent("a1", "idle"), makeHudAgent("a2", "blocked")]));
      expect(hud.rosterOrder).toEqual(["a1"]);

      // Alt+1..9 경로에서 호출하는 rosterAt() 도 즉시 목록을 동기화한다.
      expect(hud.rosterAt(0)).toBe("a2");
      expect(hud.rosterAt(1)).toBe("a1");
      expect(hud.rosterAt(2)).toBeUndefined();
    }));
});

describe("Hud 마을 고르기 칸과 마을 열기 단추", () => {
  const makeProject = (id: string, name: string, memberIds: string[], coordinatorPaneId?: string): ProjectSummary => ({
    id,
    name,
    repos: [{ path: `/tmp/${id}` }],
    ...(coordinatorPaneId ? { coordinatorPaneId } : {}),
    members: memberIds.map((paneId, i) => ({ paneId, joinedAt: i + 1 })),
    autoReport: true,
    createdAt: 1,
    updatedAt: 1,
  });

  const pick = (sel: HudMiniNode, value: string): void => {
    sel.value = value;
    for (const fn of sel.listeners.change ?? []) fn();
  };

  test("고르기·인원 증감·이름 변경에도 select 와 option 은 같은 노드로 글자만 바뀌고, 열기 단추는 마을을 고른 동안만 선다", () =>
    withHudDom(async (byId) => {
      const { Hud } = await import("./hud.ts");
      const opened: string[] = [];
      const hud = new Hud({ onSelect: () => {}, onHover: () => {}, onFilter: () => {}, onAction: () => {}, onOpenProject: (id) => opened.push(id) });
      const agents = [makeHudAgent("a1", "idle"), makeHudAgent("a2", "working")];
      const p1 = makeProject("p1", "마을A", ["a1"]);
      const p2 = makeProject("p2", "마을B", []);
      hud.update(snapOf(agents, { projects: [p1, p2] }));

      const bar = byId.get("project-bar")!;
      const [sel, open] = bar.children as [HudMiniNode, HudMiniNode];
      expect(bar.hidden).toBe(false);
      expect([sel.tagName, sel.className, sel.getAttribute("aria-label")]).toEqual(["SELECT", "project-filter-sel", "마을별 보기"]);
      const options = [...sel.children];
      expect(options.map((o) => [o.getAttribute("value"), o.textContent])).toEqual([
        ["", "전체 마을 (2)"],
        ["p1", "마을A (1)"],
        ["p2", "마을B"],
      ]);
      expect([sel.value, sel.dataset.active, open.hidden]).toEqual(["", "", true]);
      click(open); // 숨은 단추는 눌려도 아무 마을도 열지 않는다
      expect(opened).toEqual([]);

      // 고르면 그 마을만 거르고 열기 단추가 선다.
      pick(sel, "p1");
      expect(hud.rosterOrder).toEqual(["a1"]);
      expect([sel.value, sel.dataset.active, open.hidden]).toEqual(["p1", "true", false]);
      expect([open.title, open.getAttribute("aria-label")]).toEqual(["마을A 마을 열기", "마을A 마을 열기"]);

      // 펼쳐 둔 동안 스냅샷이 와도 노드를 빼거나 다시 끼우지 않는다.
      let moved = 0;
      for (const o of options) {
        const remove = o.remove.bind(o);
        o.remove = () => {
          moved += 1;
          remove();
        };
      }
      hud.update(snapOf(agents, { projects: [makeProject("p1", "결제마을", ["a1", "a2"]), p2] }));
      expect(moved).toBe(0);
      expect(bar.children[0]).toBe(sel);
      expect(sel.children.every((o, i) => o === options[i])).toBe(true);
      expect(options[1]!.textContent).toBe("결제마을 (2)");
      expect(sel.value).toBe("p1");
      expect(open.getAttribute("aria-label")).toBe("결제마을 마을 열기");

      // 열기 단추는 거르기를 바꾸지 않고 마을 창만 연다.
      click(open);
      expect(opened).toEqual(["p1"]);
      expect(sel.value).toBe("p1");

      // 다른 길("모두 풀기")로 풀어도 칸이 따라온다.
      click(byId.get("filter-bar"));
      expect([sel.value, sel.dataset.active, open.hidden]).toEqual(["", "", true]);
      pick(sel, "p2");
      expect(hud.rosterOrder).toEqual([]);
      pick(sel, "");
      expect(hud.rosterOrder.length).toBe(2);
      expect([sel.dataset.active, open.hidden]).toEqual(["", true]);
    }));

  test("마을이 늘고 순서가 바뀌고 사라져도 남은 option 은 재사용하고, 고른 마을이 사라지면 전체로 돌아간다", () =>
    withHudDom(async (byId) => {
      const { Hud } = await import("./hud.ts");
      const hud = new Hud({ onSelect: () => {}, onHover: () => {}, onFilter: () => {}, onAction: () => {} });
      const internal = hud as unknown as { projectOptions: Map<string, unknown> };
      const bar = byId.get("project-bar")!;
      const p1 = makeProject("p1", "마을1", ["a1"]);
      const p2 = makeProject("p2", "마을2", []);
      const p3 = makeProject("p3", "마을3", []);
      hud.update(snapOf([makeHudAgent("a1")], { projects: [p1, p2] }));
      const [sel, open] = bar.children as [HudMiniNode, HudMiniNode];
      const [all, , opt2] = sel.children;
      pick(sel, "p1");

      hud.update(snapOf([makeHudAgent("a1")], { projects: [p3, p2] }));
      expect(sel.children.map((o) => o.textContent)).toEqual(["전체 마을 (2)", "마을3", "마을2"]);
      expect(sel.children[0]).toBe(all!);
      expect(sel.children[2]).toBe(opt2!);
      expect([...internal.projectOptions.keys()].sort()).toEqual(["", "p2", "p3"]);
      expect([sel.value, sel.dataset.active, open.hidden]).toEqual(["", "", true]);

      hud.update(snapOf([makeHudAgent("a1")], { projects: [] }));
      expect([bar.hidden, bar.children.length, internal.projectOptions.size]).toEqual([true, 0, 0]);

      // 다시 생기면 새로 짓는다.
      hud.update(snapOf([makeHudAgent("a1")], { projects: [p1] }));
      expect(bar.hidden).toBe(false);
      expect(bar.children[0]!.children.map((o) => o.textContent)).toEqual(["전체 마을 (1)", "마을1 (1)"]);
    }));

  test("15초 경과 시간 타이머는 veiled(큰 읽기 창 덮임) 또는 document.hidden 시 정지하고 복귀 시 즉시 갱신·재개한다", () =>
    withHudDom(async () => {
      const { Hud } = await import("./hud.ts");
      const hud = new Hud({ onSelect: () => {}, onHover: () => {}, onFilter: () => {}, onAction: () => {} });
      hud.update(snapOf([makeHudAgent("a1", "idle")]));

      const internal = hud as unknown as { ageTimer: unknown; refreshAges: () => void };
      let calls = 0;
      const orig = internal.refreshAges.bind(hud);
      internal.refreshAges = () => {
        calls += 1;
        orig();
      };

      expect(internal.ageTimer).toBeDefined();
      jest.advanceTimersByTime(15_000);
      expect(calls).toBe(1);

      // 모바일 큰 읽기 창 덮임(veiled=true): 타이머 자체를 정지해 60초 동안 깨어나지 않는다.
      hud.setVeiled(true);
      expect(internal.ageTimer).toBeUndefined();
      jest.advanceTimersByTime(60_000);
      expect(calls).toBe(1);

      // 덮임 해제 시 즉시 1회 갱신하고 타이머를 재개한다.
      hud.setVeiled(false);
      expect(calls).toBe(2);
      expect(internal.ageTimer).toBeDefined();
      jest.advanceTimersByTime(15_000);
      expect(calls).toBe(3);

      // 탭 숨김(document.hidden=true): 타이머 정지 → 복귀 시 즉시 갱신·재개.
      const doc = globalThis.document as unknown as { hidden: boolean; dispatchVisibility: () => void };
      doc.hidden = true;
      doc.dispatchVisibility();
      expect(internal.ageTimer).toBeUndefined();
      jest.advanceTimersByTime(60_000);
      expect(calls).toBe(3);

      doc.hidden = false;
      doc.dispatchVisibility();
      expect(calls).toBe(4);
      expect(internal.ageTimer).toBeDefined();

      // 모바일에서 목록 서랍이 접히고 선택된 상태 창도 없으면(3D 메인만 노출) 15초 타이머를 멈춘다.
      hud.setRosterVisible(false);
      expect(internal.ageTimer).toBeUndefined();
      jest.advanceTimersByTime(60_000);
      expect(calls).toBe(4);

      // 상태 창을 열면(select) 타이머가 다시 켜지고, 닫으면(select(null)) 다시 멈춘다.
      hud.select("a1");
      expect(internal.ageTimer).toBeDefined();
      jest.advanceTimersByTime(15_000);
      expect(calls).toBe(5);
      hud.select(null);
      expect(internal.ageTimer).toBeUndefined();

      // 목록 서랍을 다시 펼치면 타이머가 재개된다.
      hud.setRosterVisible(true);
      expect(internal.ageTimer).toBeDefined();
    }));
});

describe("Hud 목록 맨 위의 반장 그룹", () => {
  const village = (id: string, coordinatorPaneId: string | undefined, memberIds: string[] = []): ProjectSummary => ({
    id,
    name: id,
    repos: [],
    ...(coordinatorPaneId ? { coordinatorPaneId } : {}),
    members: memberIds.map((paneId) => ({ paneId, joinedAt: 1 })),
    autoReport: true,
    createdAt: 1,
    updatedAt: 1,
  });
  const agent = (id: string, status: AgentView["status"], over: Partial<AgentView> = {}): AgentView => ({ ...makeHudAgent(id, status), ...over });
  const setup = async () => {
    const { Hud } = await import("./hud.ts");
    return new Hud({ onSelect: () => {}, onHover: () => {}, onFilter: () => {}, onAction: () => {} });
  };
  const isHead = (n: HudMiniNode): boolean => n.classList.contains("group-head");
  /** 가짜 화면의 글 노드는 객체라 textContent 로 합쳐지지 않는다 — 머리글의 글 노드를 직접 읽는다. */
  const headText = (n: HudMiniNode): string => (n.childNodes[1] as unknown as { data: string }).data;
  /** 화면에 선 그대로: 머리글은 글, 줄은 제목(= id). */
  const layout = (list: HudMiniNode): string[] => list.children.map((n) => (isHead(n) ? `[${headText(n)}]` : n.children[1]!.textContent));

  test("반장은 상태 순서(같으면 작업 중은 집 번호, 나머지는 최근 순, id 순)로 맨 위에 모이고 rosterOrder 가 화면과 같다", () =>
    withHudDom(async (byId) => {
      const hud = await setup();
      const coords = [
        agent("c-unknown", "unknown"),
        agent("c-idle-b", "idle", { statusSince: 5000 }),
        agent("c-idle-a", "idle", { statusSince: 5000 }),
        agent("c-idle-new", "idle", { statusSince: 9000 }),
        agent("c-work-9", "working", { workspaceNumber: 9, statusSince: 9000 }),
        agent("c-work-2", "working", { workspaceNumber: 2, statusSince: 1000 }),
        agent("c-done", "done"),
        agent("c-blocked", "blocked"),
      ];
      const others = [agent("w-idle", "idle"), agent("w-blocked", "blocked"), agent("w-work", "working")];
      hud.update(snapOf([...others, ...coords], { projects: coords.map((c, i) => village(`p${i}`, c.id)) }));

      expect(layout(byId.get("roster-list")!)).toEqual([
        "[반장 8]",
        "c-blocked",
        "c-done",
        "c-work-2",
        "c-work-9",
        "c-idle-new",
        "c-idle-a",
        "c-idle-b",
        "c-unknown",
        "[확인 필요 1]",
        "w-blocked",
        "[작업 중 1]",
        "w-work",
        "[대기 1]",
        "w-idle",
      ]);
      expect(hud.rosterOrder).toEqual(layout(byId.get("roster-list")!).filter((x) => !x.startsWith("[")));
      // Alt+숫자와 검색의 Enter·↓ 가 쓰는 길.
      expect(hud.rosterAt(0)).toBe("c-blocked");
      expect(hud.rosterAt(8)).toBe("w-blocked");
      expect(hud.rosterStep(1)).toBe("c-blocked");
      expect(hud.rosterStep(-1)).toBe("w-idle");
    }));

  test("마을·상태·검색으로 거르면 통과한 반장만 세고, 하나도 없으면 머리글을 세우지 않는다", () =>
    withHudDom(async (byId) => {
      const hud = await setup();
      const list = byId.get("roster-list")!;
      const projects = [village("p1", "c1", ["w1"]), village("p2", "c2"), village("p3", undefined, ["w3"])];
      hud.update(snapOf([agent("c1", "working"), agent("c2", "idle"), agent("w1", "working"), agent("w3", "idle")], { projects }));
      expect(layout(list)).toEqual(["[반장 2]", "c1", "c2", "[작업 중 1]", "w1", "[대기 1]", "w3"]);

      hud.setProjectFilter("p1");
      expect(layout(list)).toEqual(["[반장 1]", "c1", "[작업 중 1]", "w1"]);
      hud.setProjectFilter("p3"); // 반장이 없는 마을
      expect(layout(list)).toEqual(["[대기 1]", "w3"]);
      expect(hud.rosterOrder).toEqual(["w3"]);
      hud.setProjectFilter(null);

      const statusChips = byId.get("chips")!.children;
      click(statusChips[4]); // 깔때기·확인 필요·완료·작업 중 다음의 대기
      expect(layout(list)).toEqual(["[반장 1]", "c2", "[대기 1]", "w3"]);
      click(statusChips[4]);

      const search = byId.get("search")!;
      const type = (q: string): void => {
        search.value = q;
        for (const fn of search.listeners.input!) fn({});
      };
      type("w");
      expect(layout(list).some((x) => x.startsWith("[반장"))).toBe(false);
      type("c2");
      expect(layout(list)).toEqual(["[반장 1]", "c2"]);
      type("");

      // 반장 없는 월드에는 그룹이 없다.
      hud.update(snapOf([agent("c1", "working")], { projects: [] }));
      expect(layout(list)).toEqual(["[작업 중 1]", "c1"]);
    }));

  test("반장을 세우고 거두고 넘겨도 머리글과 줄은 같은 노드로 자리만 옮긴다", () =>
    withHudDom(async (byId) => {
      const hud = await setup();
      const list = byId.get("roster-list")!;
      const agents = [agent("a1", "working", { workspaceNumber: 1 }), agent("a2", "working", { workspaceNumber: 2 })];
      const rowOf = (id: string): HudMiniNode => list.children.find((n) => !isHead(n) && n.children[1]!.textContent === id)!;

      hud.update(snapOf(agents, { projects: [village("p1", undefined, ["a1", "a2"])] }));
      expect(layout(list)).toEqual(["[작업 중 2]", "a1", "a2"]);
      const [row1, row2] = [rowOf("a1"), rowOf("a2")];
      expect(row2.dataset.coord).toBe("");

      // 세우기: 에이전트 객체는 그대로고 마을만 바뀐 스냅샷이다.
      hud.update(snapOf(agents, { projects: [village("p1", "a2", ["a1"])] }));
      expect(layout(list)).toEqual(["[반장 1]", "a2", "[작업 중 1]", "a1"]);
      const head = list.children[0]!;
      expect(head.classList.contains("coord-head")).toBe(true);
      expect(rowOf("a1")).toBe(row1);
      expect(rowOf("a2")).toBe(row2);
      expect(row2.dataset.coord).toBe("1");

      // 넘기기.
      hud.update(snapOf(agents, { projects: [village("p1", "a1", ["a2"])] }));
      expect(layout(list)).toEqual(["[반장 1]", "a1", "[작업 중 1]", "a2"]);
      expect(list.children[0]).toBe(head);
      expect(rowOf("a1")).toBe(row1);
      expect([row1.dataset.coord, row2.dataset.coord]).toEqual(["1", ""]);

      // 거뒀다가 다시 둘을 세워도 머리글은 처음 그 노드다.
      hud.update(snapOf(agents, { projects: [village("p1", undefined, ["a1", "a2"])] }));
      expect(layout(list)).toEqual(["[작업 중 2]", "a1", "a2"]);
      expect(list.children.includes(head)).toBe(false);
      hud.update(snapOf(agents, { projects: [village("p1", "a1"), village("p2", "a2")] }));
      expect(layout(list)).toEqual(["[반장 2]", "a1", "a2"]);
      expect(list.children[0]).toBe(head);
      expect(rowOf("a1")).toBe(row1);
      expect(rowOf("a2")).toBe(row2);

      // 순서가 그대로인 스냅샷은 목록을 다시 끼우지 않는다.
      let replaced = 0;
      const replace = list.replaceChildren.bind(list);
      list.replaceChildren = (...nodes) => {
        replaced += 1;
        replace(...nodes);
      };
      hud.update(snapOf(agents.map((a) => ({ ...a, title: a.title })), { projects: [village("p1", "a1"), village("p2", "a2")] }));
      expect(replaced).toBe(0);
    }));
});
