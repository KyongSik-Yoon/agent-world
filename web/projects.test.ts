import { describe, expect, test } from "bun:test";
import type { AgentView, ProjectSummary, WorldSnapshot } from "../shared/types.ts";
import { FullStreamTracker } from "../server/watch-stream.ts";
import { compactExcerpt, projectAttentionCount, removableAnnex, reportState } from "./projects.ts";

function makeAgent(id: string, status: AgentView["status"]): AgentView {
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
  };
}

describe("projectAttentionCount", () => {
  test("코디네이터와 소속 워커 중 blocked·done 인 에이전트 수만 집계한다", () => {
    const project: ProjectSummary = {
      id: "p-1",
      name: "결제 개편",
      repos: [{ path: "/tmp/app" }],
      coordinatorPaneId: "coord",
      members: [
        { paneId: "w-1", role: "API", joinedAt: 1 },
        { paneId: "w-2", role: "UI", joinedAt: 2 },
        { paneId: "w-3", role: "QA", joinedAt: 3 },
      ],
      autoReport: true,
      createdAt: 1,
      updatedAt: 1,
    };
    const agents = [
      makeAgent("coord", "done"),
      makeAgent("w-1", "blocked"),
      makeAgent("w-2", "working"),
      makeAgent("w-3", "idle"),
      makeAgent("outsider", "blocked"),
    ];
    expect(projectAttentionCount(project, agents)).toBe(2);
  });
});

describe("reportState", () => {
  const base: ProjectSummary = { id: "p", name: "p", repos: [], coordinatorPaneId: "c", members: [], autoReport: true, createdAt: 1, updatedAt: 1 };
  test("설정과 반장의 지금 상태를 함께 본다", () => {
    const idle = makeAgent("c", "idle");
    expect(reportState({ ...base, autoReport: false, quietWorkerPush: true }, idle)).toBe("off");
    expect(reportState({ ...base, coordinatorPaneId: undefined }, undefined)).toBe("no-lead");
    expect(reportState(base, undefined)).toBe("offline");
    expect(reportState(base, { ...idle, paneId: undefined })).toBe("offline");
    expect(reportState(base, makeAgent("c", "blocked"))).toBe("blocked");
    expect(reportState({ ...base, quietWorkerPush: false }, idle)).toBe("on");
    expect(reportState(base, makeAgent("c", "working"))).toBe("quiet");
  });
});

describe("FullStreamTracker 프로젝트 경량 패치 불변식", () => {
  test("projects 배열이 바뀌지 않은 유휴 틱에서는 dirty=false 로 SSE 전송을 0회로 유지한다", () => {
    const tracker = new FullStreamTracker();
    const projects: ProjectSummary[] = [
      {
        id: "p-1",
        name: "멀티레포",
        repos: [{ path: "/tmp/a" }, { path: "/tmp/b" }],
        coordinatorPaneId: "coord",
        members: [{ paneId: "w-1", joinedAt: 1 }],
        autoReport: true,
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const snap1: WorldSnapshot = {
      at: 1000,
      herdr: true,
      control: true,
      workspaces: [],
      tabs: [],
      panes: [],
      agents: [makeAgent("coord", "idle"), makeAgent("w-1", "idle")],
      usage: [],
      projects,
    };
    expect(tracker.diff(snap1, false).dirty).toBe(true);

    // 같은 projects 참조로 다음 틱이 오면 dirty=false 여야 한다.
    const snap2: WorldSnapshot = { ...snap1, at: 2000 };
    expect(tracker.diff(snap2, true).dirty).toBe(false);

    // 프로젝트 목록이 바뀌면 그 틱에서만 projects 패치를 내보낸다.
    const snap3: WorldSnapshot = {
      ...snap1,
      at: 3000,
      projects: [{ ...projects[0]!, name: "멀티레포 v2", updatedAt: 3000 }],
    };
    const diff3 = tracker.diff(snap3, true);
    expect(diff3.dirty).toBe(true);
    expect(diff3.patch?.projects?.[0]?.name).toBe("멀티레포 v2");
  });
});

interface ListenerEntry {
  fn: (e?: unknown) => void;
  once: boolean;
}

class ProjMiniNode {
  tagName: string;
  className = "";
  attrs: Record<string, string> = {};
  dataset: Record<string, string> = {};
  childNodes: Array<ProjMiniNode | string> = [];
  parentNode: ProjMiniNode | null = null;
  style: Record<string, string> & { setProperty: (k: string, v: string) => void } = Object.assign(
    {} as Record<string, string>,
    {
      setProperty(k: string, v: string) {
        (this as unknown as Record<string, string>)[k] = v;
      },
    },
  );
  hidden = false;
  disabled = false;
  readOnly = false;
  open = false;
  checked = false;
  popoverOpen = false;
  title = "";
  placeholder = "";
  value = "";
  scrollHeight = 40;
  clientHeight = 40;
  offsetHeight = 42;
  rectReads = 0;
  listeners: Record<string, ListenerEntry[]> = {};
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
  get parentElement(): ProjMiniNode | null {
    return this.parentNode;
  }
  get firstChild(): ProjMiniNode | string | null {
    return this.childNodes[0] ?? null;
  }
  get firstElementChild(): ProjMiniNode | null {
    return this.children[0] ?? null;
  }
  get nextSibling(): ProjMiniNode | string | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  get children(): ProjMiniNode[] {
    return this.childNodes.filter((c): c is ProjMiniNode => c instanceof ProjMiniNode);
  }
  get isConnected(): boolean {
    let cur: ProjMiniNode | null = this;
    while (cur) {
      if (cur.tagName === "BODY") return true;
      cur = cur.parentNode;
    }
    return false;
  }
  setAttribute(k: string, v: string): void {
    this.attrs[k] = v;
    if (k === "hidden") this.hidden = true;
    if (k === "open") this.open = true;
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
  toggleAttribute(k: string, force?: boolean): boolean {
    const on = force ?? !(k in this.attrs);
    if (on) this.attrs[k] = "";
    else delete this.attrs[k];
    return on;
  }
  append(...nodes: Array<ProjMiniNode | string>): void {
    for (const n of nodes) {
      if (n instanceof ProjMiniNode) {
        if (n.tagName === "#FRAGMENT") {
          for (const sub of [...n.childNodes]) this.append(sub);
          n.childNodes = [];
        } else {
          n.remove();
          n.parentNode = this;
          this.childNodes.push(n);
        }
      } else {
        this.childNodes.push(n);
      }
    }
  }
  appendChild<T extends ProjMiniNode | string>(node: T): T {
    this.append(node);
    return node;
  }
  insertBefore<T extends ProjMiniNode | string>(node: T, ref: ProjMiniNode | string | null): T {
    if (node instanceof ProjMiniNode) {
      node.remove();
      node.parentNode = this;
    }
    const idx = ref ? this.childNodes.indexOf(ref) : -1;
    if (idx >= 0) this.childNodes.splice(idx, 0, node);
    else this.childNodes.push(node);
    return node;
  }
  replaceChildren(...nodes: Array<ProjMiniNode | string>): void {
    for (const c of this.childNodes) if (c instanceof ProjMiniNode) c.parentNode = null;
    this.childNodes = [];
    this.append(...nodes);
  }
  remove(): void {
    if (!this.parentNode) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
    this.parentNode = null;
  }
  addEventListener(
    type: string,
    fn: (e?: unknown) => void,
    opts?: { signal?: AbortSignal; once?: boolean; capture?: boolean } | boolean,
  ): void {
    const o = typeof opts === "object" && opts !== null ? opts : undefined;
    if (o?.signal?.aborted) return;
    const entry: ListenerEntry = { fn, once: Boolean(o?.once) };
    (this.listeners[type] ??= []).push(entry);
    o?.signal?.addEventListener("abort", () => {
      this.listeners[type] = (this.listeners[type] ?? []).filter((x) => x !== entry);
    });
  }
  dispatch(type: string, event: unknown = {}): void {
    const list = [...(this.listeners[type] ?? [])];
    for (const entry of list) {
      if (entry.once) {
        this.listeners[type] = (this.listeners[type] ?? []).filter((x) => x !== entry);
      }
      entry.fn(event);
      if ((event as { stopped?: boolean }).stopped) break;
    }
  }
  selectionStart = 0;
  setSelectionRange(start: number): void {
    this.selectionStart = start;
  }
  matches(sel: string): boolean {
    if (sel === ":popover-open") return this.popoverOpen;
    if (sel.startsWith(".")) return this.classList.contains(sel.slice(1));
    return this.tagName === sel.toUpperCase();
  }
  showPopover(): void {
    this.popoverOpen = true;
  }
  hidePopover(): void {
    this.popoverOpen = false;
  }
  showModal(): void {
    this.open = true;
  }
  close(): void {
    if (!this.open) return;
    this.open = false;
    this.dispatch("close");
  }
  click(): void {
    this.dispatch("click");
  }
  focus(): void {}
  blur(): void {}
  cloneNode(): ProjMiniNode {
    return new ProjMiniNode(this.tagName.toLowerCase());
  }
  scrollIntoView(): void {}
  getBoundingClientRect(): { left: number; top: number; right: number; bottom: number; width: number; height: number } {
    this.rectReads += 1;
    return { left: 10, top: 20, right: 210, bottom: 50, width: 200, height: 30 };
  }
  querySelector(sel: string): ProjMiniNode | null {
    return this.querySelectorAll(sel)[0] ?? null;
  }
  querySelectorAll(sel: string): ProjMiniNode[] {
    const out: ProjMiniNode[] = [];
    const matchNode = (node: ProjMiniNode): boolean => {
      if (sel.startsWith(".")) return node.classList.contains(sel.slice(1));
      if (sel.startsWith("[") && sel.endsWith("]")) {
        const [k, v] = sel.slice(1, -1).split("=");
        return v === undefined ? k! in node.attrs : node.attrs[k!] === v.replace(/^"|"$/g, "");
      }
      return node.tagName === sel.toUpperCase();
    };
    const walk = (node: ProjMiniNode): void => {
      for (const c of node.childNodes) {
        if (!(c instanceof ProjMiniNode)) continue;
        if (matchNode(c)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  get textContent(): string {
    return this.childNodes.map((c) => (typeof c === "string" ? c : c.textContent)).join("");
  }
  set textContent(text: string) {
    this.childNodes = [text];
  }
}

function setupProjectsDomEnv() {
  const g = globalThis as Record<string, unknown>;
  const prev = {
    document: g.document,
    window: g.window,
    addEventListener: g.addEventListener,
    visualViewport: g.visualViewport,
    innerHeight: g.innerHeight,
    localStorage: g.localStorage,
    matchMedia: g.matchMedia,
    getComputedStyle: g.getComputedStyle,
    ResizeObserver: g.ResizeObserver,
    requestAnimationFrame: g.requestAnimationFrame,
    fetch: g.fetch,
    location: g.location,
    HTMLElement: g.HTMLElement,
  };

  const body = new ProjMiniNode("body");
  const store = new Map<string, string>();
  const winListeners: Record<string, ListenerEntry[]> = {};
  const vvListeners: Record<string, ListenerEntry[]> = {};
  const addTargetListener = (
    bag: Record<string, ListenerEntry[]>,
    type: string,
    fn: (e?: unknown) => void,
    opts?: { signal?: AbortSignal; once?: boolean } | boolean,
  ) => {
    const o = typeof opts === "object" && opts !== null ? opts : undefined;
    if (o?.signal?.aborted) return;
    const entry: ListenerEntry = { fn, once: Boolean(o?.once) };
    (bag[type] ??= []).push(entry);
    o?.signal?.addEventListener("abort", () => {
      bag[type] = (bag[type] ?? []).filter((x) => x !== entry);
    });
  };
  const emitBag = (bag: Record<string, ListenerEntry[]>, type: string) => {
    for (const entry of [...(bag[type] ?? [])]) {
      if (entry.once) bag[type] = (bag[type] ?? []).filter((x) => x !== entry);
      entry.fn({});
    }
  };

  let roCreated = 0;
  const fetchUrls: string[] = [];

  g.HTMLElement = ProjMiniNode;
  g.document = {
    documentElement: { lang: "ko" },
    body,
    activeElement: null,
    createElement: (tag: string) => new ProjMiniNode(tag),
    createElementNS: (_ns: string, tag: string) => new ProjMiniNode(tag),
    createDocumentFragment: () => new ProjMiniNode("#fragment"),
    createTextNode: (text: string) => text,
  };
  g.window = {
    addEventListener: (t: string, fn: (e?: unknown) => void, opts?: { signal?: AbortSignal; once?: boolean } | boolean) =>
      addTargetListener(winListeners, t, fn, opts),
  };
  g.addEventListener = (t: string, fn: (e?: unknown) => void, opts?: { signal?: AbortSignal; once?: boolean } | boolean) =>
    addTargetListener(winListeners, t, fn, opts);
  g.visualViewport = {
    addEventListener: (t: string, fn: (e?: unknown) => void, opts?: { signal?: AbortSignal; once?: boolean } | boolean) =>
      addTargetListener(vvListeners, t, fn, opts),
  };
  g.innerHeight = 800;
  g.localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  };
  g.matchMedia = () => ({ matches: false, addEventListener: () => {} });
  g.getComputedStyle = () => ({ lineHeight: "20px", paddingTop: "8px", paddingBottom: "8px" });
  g.ResizeObserver = class {
    constructor() {
      roCreated += 1;
    }
    observe(): void {}
    disconnect(): void {}
  };
  g.requestAnimationFrame = () => 1;
  g.location = { hash: "", pathname: "/", search: "" };
  g.fetch = (async (input: unknown) => {
    const url = String(input);
    fetchUrls.push(url);
    let data: unknown = { ok: true };
    if (url.startsWith("/api/projects/detail")) {
      data = {
        project: { id: "p-1", name: "결제 개편", repos: [], members: [], autoReport: true, createdAt: 1, updatedAt: 1 },
        instructions: "",
        memory: "",
        instructionsPath: "/tmp/INSTRUCTIONS.md",
        memoryPath: "/tmp/MEMORY.md",
        ctlPath: "/tmp/ctl",
      };
    } else if (url.startsWith("/api/kinds")) {
      data = { kinds: [{ kind: "claude", installed: true }] };
    } else if (url.startsWith("/api/models")) {
      data = { models: [], efforts: [] };
    } else if (url.startsWith("/api/dirs")) {
      data = { dirs: ["/tmp/app"] };
    }
    return new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;

  return {
    body,
    fetchUrls,
    store,
    emitWindow(type: string) {
      emitBag(winListeners, type);
    },
    get roCreated() {
      return roCreated;
    },
    winResizeCount() {
      return (winListeners.resize ?? []).length;
    },
    emitWinResize() {
      emitBag(winListeners, "resize");
    },
    emitVvResize() {
      emitBag(vvListeners, "resize");
    },
    restore() {
      g.document = prev.document;
      g.window = prev.window;
      g.addEventListener = prev.addEventListener;
      g.visualViewport = prev.visualViewport;
      g.innerHeight = prev.innerHeight;
      g.localStorage = prev.localStorage;
      g.matchMedia = prev.matchMedia;
      g.getComputedStyle = prev.getComputedStyle;
      g.ResizeObserver = prev.ResizeObserver;
      g.requestAnimationFrame = prev.requestAnimationFrame;
      g.fetch = prev.fetch;
      g.location = prev.location;
      g.HTMLElement = prev.HTMLElement;
    },
  };
}

function makeRichSnapshot(overrides?: { w1Activity?: string; coordStatus?: AgentView["status"]; coordReply?: string }): WorldSnapshot {
  const coord: AgentView = {
    ...makeAgent("coord", overrides?.coordStatus ?? "done"),
    title: "반장 세션",
    lastReply: overrides?.coordReply ?? "## 반장 보고\n\n세부 응답 본문입니다.",
  };
  const w1: AgentView = {
    ...makeAgent("w-1", "working"),
    title: "API 주민",
    activity: { kind: "tool", name: "Bash", text: overrides?.w1Activity ?? "npm test", at: "2026-12-24T00:00:00Z" },
  };
  const w2: AgentView = {
    ...makeAgent("w-2", "idle"),
    title: "UI 주민",
    lastReply: "UI 완료",
  };
  const project: ProjectSummary = {
    id: "p-1",
    name: "결제 개편",
    description: "멀티레포 마을",
    repos: [{ path: "/tmp/app", label: "app" }],
    coordinatorPaneId: "coord",
    members: [
      { paneId: "w-1", role: "API", joinedAt: 1 },
      { paneId: "w-2", role: "UI", joinedAt: 2 },
    ],
    autoReport: true,
    createdAt: 1,
    updatedAt: 1,
  };
  return {
    at: 2000,
    herdr: true,
    control: true,
    workspaces: [],
    tabs: [],
    panes: [],
    agents: [coord, w1, w2],
    usage: [],
    projects: [project],
  };
}

describe("ProjectsModal 회귀 검증 (항목 1·3·4)", () => {
  test("항목 1: 반장 대화 입력창에서 여러 번 input·전송해도 ResizeObserver 생성은 1회에 머문다", async () => {
    const env = setupProjectsDomEnv();
    try {
      const { ProjectsModal } = await import("./projects.ts");
      let snap = makeRichSnapshot();
      const modal = new ProjectsModal({
        snapshot: () => snap,
        selectAgent: () => {},
        openTerminal: () => {},
        openDiff: () => {},
        toast: () => {},
      });
      modal.open("p-1");
      expect(env.roCreated).toBe(1);

      const dlg = env.body.querySelector("dialog")!;
      const input = dlg.querySelector(".proj-compose-in")!;
      const composeBox = dlg.querySelector(".proj-compose")!;
      const sendBtn = composeBox.querySelectorAll("button").at(-1)!;

      // 상태 창의 입력줄과 같은 상자: 붙이기 단추·한 줄에서 시작하는 글 칸·보내기가 모두 .compose 의 바로 아래에 있다.
      expect(composeBox.classList.contains("compose")).toBe(true);
      expect(input.attrs.rows).toBe("1");
      expect(composeBox.querySelector(".attach")!.parentElement).toBe(composeBox);
      for (const el of [input, sendBtn]) expect(el.parentElement).toBe(composeBox);

      // input 이벤트를 여러 번 발생시켜도 ResizeObserver 가 추가 생성되지 않는다.
      for (let i = 1; i <= 5; i += 1) {
        input.value = `지시 ${i}`;
        input.dispatch("input");
      }
      expect(env.roCreated).toBe(1);

      // 전송(post /api/prompt + fitCompose) 후에도 ResizeObserver 는 1회 그대로다.
      sendBtn.click();
      await new Promise((r) => setTimeout(r, 0));
      expect(env.fetchUrls.some((u) => u === "/api/prompt")).toBe(true);
      expect(input.value).toBe("");
      expect(env.roCreated).toBe(1);

      // 다시 입력하고 전송해도 여전히 1회다.
      input.value = "두 번째 지시";
      input.dispatch("input");
      sendBtn.click();
      await new Promise((r) => setTimeout(r, 0));
      expect(input.value).toBe("");
      expect(env.roCreated).toBe(1);

      modal.close();
    } finally {
      env.restore();
    }
  });

  test("항목 3: 주민 activity.text 변화 sync 시 반장 입력창·펼친 prose·열린 spawn-worker 폼·미변경 주민 행 DOM 참조가 유지되고 변경된 행만 갱신된다", async () => {
    const env = setupProjectsDomEnv();
    try {
      const { ProjectsModal } = await import("./projects.ts");
      let snap = makeRichSnapshot({ w1Activity: "npm test", coordStatus: "done" });
      const modal = new ProjectsModal({
        snapshot: () => snap,
        selectAgent: () => {},
        openTerminal: () => {},
        openDiff: () => {},
        toast: () => {},
      });
      modal.open("p-1");

      const dlg = env.body.querySelector("dialog")!;
      // 1) 반장 응답 전문 펼치기
      const expandBtn = dlg.querySelectorAll("button").find((b) => b.textContent.includes("응답 전문 펼치기"))!;
      expandBtn.click();

      // 2) 새 주민(spawn-worker) 폼 열기
      const spawnWorkerBtn = dlg.querySelectorAll("button").find((b) => b.textContent.includes("새 주민"))!;
      spawnWorkerBtn.click();

      const composeBoxBefore = dlg.querySelector(".proj-compose")!;
      const composeInputBefore = dlg.querySelector(".proj-compose-in")!;
      composeInputBefore.value = "작성 중인 반장 지시";
      const proseElBefore = dlg.querySelector(".proj-reply-full")!;
      const spawnFormBefore = dlg.querySelector(".proj-subpanel")!;
      const spawnPromptBefore = spawnFormBefore.querySelector("textarea")!;
      spawnPromptBefore.value = "작성 중인 새 주민 첫 지시";
      const rowsBefore = dlg.querySelectorAll(".proj-worker");
      expect(rowsBefore.length).toBe(2);
      const w1RowBefore = rowsBefore[0]!;
      const w1TileBefore = w1RowBefore.querySelector(".proj-person-head")!.children[0]!;
      const w2RowBefore = rowsBefore[1]!;

      // 3) w-1 의 activity.text 만 바뀐 새 스냅샷으로 sync() — 행과 SVG 타일 DOM 까지 제자리 재사용한다.
      snap = makeRichSnapshot({ w1Activity: "bun test --watch", coordStatus: "done" });
      modal.sync(snap);

      expect(dlg.querySelector(".proj-compose")).toBe(composeBoxBefore);
      expect(dlg.querySelector(".proj-compose-in")).toBe(composeInputBefore);
      expect(composeInputBefore.value).toBe("작성 중인 반장 지시");
      expect(dlg.querySelector(".proj-reply-full")).toBe(proseElBefore);
      expect(dlg.querySelector(".proj-subpanel")).toBe(spawnFormBefore);
      expect(spawnPromptBefore.value).toBe("작성 중인 새 주민 첫 지시");

      const rowsAfter = dlg.querySelectorAll(".proj-worker");
      expect(rowsAfter.length).toBe(2);
      expect(rowsAfter[0]).toBe(w1RowBefore);
      expect(rowsAfter[0]!.querySelector(".proj-person-head")!.children[0]).toBe(w1TileBefore);
      expect(rowsAfter[0]!.textContent).toContain("bun test --watch");
      expect(rowsAfter[1]).toBe(w2RowBefore);

      // 4) 반장 status 가 바뀌어도 lastReply 가 같으면 펼친 prose DOM 과 입력창 참조가 그대로 유지된다.
      snap = makeRichSnapshot({ w1Activity: "bun test --watch", coordStatus: "working" });
      modal.sync(snap);
      expect(dlg.querySelector(".proj-reply-full")).toBe(proseElBefore);
      expect(dlg.querySelector(".proj-compose-in")).toBe(composeInputBefore);

      // 5) 닫기 시 개요 캐시가 모두 초기화되어 Detached DOM 참조가 남지 않는다.
      modal.close();
      const internal = modal as unknown as {
        coordProseCache: unknown;
        workerRows: Map<string, unknown>;
        coordSubFormEl: unknown;
        workerSubFormEl: unknown;
        coordComposeEl: unknown;
      };
      expect(internal.coordProseCache).toBeUndefined();
      expect(internal.workerRows.size).toBe(0);
      expect(internal.coordSubFormEl).toBeUndefined();
      expect(internal.workerSubFormEl).toBeUndefined();
      expect(internal.coordComposeEl).toBeUndefined();
    } finally {
      env.restore();
    }
  });

  test("항목 4: dirCombo.detach() 후 window.resize·dlg.scroll·visualViewport 리스너가 반응하지 않고, 탭 전환 시 ProjectsModal 도 콤보를 정리한다", async () => {
    const env = setupProjectsDomEnv();
    try {
      const { dirCombo } = await import("./dir-combo.ts");
      const { ProjectsModal } = await import("./projects.ts");

      const dlg = new ProjMiniNode("dialog");
      const combo = dirCombo();
      const comboInput = combo.input as unknown as ProjMiniNode;
      const comboList = combo.list as unknown as ProjMiniNode;

      combo.attach(dlg as unknown as HTMLDialogElement);
      comboList.popoverOpen = true;

      env.emitWinResize();
      dlg.dispatch("scroll");
      env.emitVvResize();
      expect(comboInput.rectReads).toBe(3);

      // detach() 호출 시 팝오버를 닫고 모든 리스너를 즉시 해제한다.
      combo.detach();
      expect(comboList.popoverOpen).toBe(false);

      comboList.popoverOpen = true;
      env.emitWinResize();
      dlg.dispatch("scroll");
      env.emitVvResize();
      expect(comboInput.rectReads).toBe(3);

      // ProjectsModal 설정 탭 진입 시 콤보가 등록되고, 개요 탭 전환 시 detach 되어 리스너 누수가 없다.
      const baseWinResize = env.winResizeCount();
      const snap = makeRichSnapshot();
      const modal = new ProjectsModal({
        snapshot: () => snap,
        selectAgent: () => {},
        openTerminal: () => {},
        openDiff: () => {},
        toast: () => {},
      });
      modal.open("p-1");
      const modalDlg = env.body.querySelector("dialog")!;
      const tabs = modalDlg.querySelectorAll(".proj-tab");
      const settingsTab = tabs.find((b) => b.textContent === "설정")!;
      const overviewTab = tabs.find((b) => b.textContent === "개요 · 반장")!;

      settingsTab.click();
      expect(env.winResizeCount()).toBe(baseWinResize + 1);
      overviewTab.click();
      expect(env.winResizeCount()).toBe(baseWinResize);

      modal.close();
    } finally {
      env.restore();
    }
  });

  test("상단 헤더: 마을이 1개면 콤보박스를 숨기고 마을 이름 제목을, 2개 이상이면 콤보박스를 표시한다", async () => {
    const env = setupProjectsDomEnv();
    try {
      const { ProjectsModal } = await import("./projects.ts");
      let snap = makeRichSnapshot();
      const modal = new ProjectsModal({
        snapshot: () => snap,
        selectAgent: () => {},
        openTerminal: () => {},
        openDiff: () => {},
        toast: () => {},
      });

      modal.open("p-1");
      const dlg = env.body.querySelector("dialog")!;
      const headMain = dlg.querySelector(".proj-head-main")!;
      const titleEl = headMain.querySelector("b")!;
      const selectEl = headMain.querySelector(".proj-select")!;

      // 마을 1개: 콤보박스 숨김 + 헤더 제목에 마을 이름 표시.
      expect(selectEl.hidden).toBe(true);
      expect(titleEl.hidden).toBe(false);
      expect(titleEl.textContent).toBe("결제 개편");

      // 마을이 2개로 늘어나면: 제목 숨김 + 콤보박스 표시.
      const secondProject: ProjectSummary = {
        ...snap.projects![0]!,
        id: "p-2",
        name: "빌드 마을",
      };
      snap = { ...snap, projects: [snap.projects![0]!, secondProject] };
      modal.sync(snap);
      expect(selectEl.hidden).toBe(false);
      expect(titleEl.hidden).toBe(true);
      expect(selectEl.querySelectorAll("option").map((o) => o.textContent)).toEqual(["결제 개편", "빌드 마을"]);

      // 새 마을 만들기 버튼 클릭: 콤보박스 숨김 + 제목에 "마을" 표시.
      dlg.querySelector(".proj-new-btn")!.click();
      expect(selectEl.hidden).toBe(true);
      expect(titleEl.hidden).toBe(false);
      expect(titleEl.textContent).toBe("마을");

      modal.close();
    } finally {
      env.restore();
    }
  });

  test("base-select 지원 환경에서 새 반장·주민 폼의 모든 콤보박스가 <button><selectedcontent> 를 유지하며 옵션을 교체한다", async () => {
    const env = setupProjectsDomEnv();
    const g = globalThis as Record<string, unknown>;
    const prevCss = g.CSS;
    g.CSS = { supports: (prop: string, val: string) => prop === "appearance" && val === "base-select" };
    try {
      const { ProjectsModal } = await import("./projects.ts");
      const snap = makeRichSnapshot();
      const modal = new ProjectsModal({
        snapshot: () => snap,
        selectAgent: () => {},
        openTerminal: () => {},
        openDiff: () => {},
        toast: () => {},
      });

      modal.open("p-1", { subMode: "spawn-worker" });
      await Bun.sleep(20);
      const dlg = env.body.querySelector("dialog")!;
      const form = dlg.querySelector(".proj-subpanel")!;
      const selects = form.querySelectorAll("select");
      expect(selects.length).toBe(4);
      for (const sel of selects) {
        const btn = sel.childNodes[0];
        expect(btn instanceof ProjMiniNode && btn.tagName === "BUTTON").toBe(true);
        expect((btn as ProjMiniNode).querySelector("selectedcontent")).not.toBeNull();
        expect(sel.querySelectorAll("option").length).toBeGreaterThanOrEqual(1);
      }

      modal.close();
    } finally {
      if (prevCss === undefined) delete g.CSS;
      else g.CSS = prevCss;
      env.restore();
    }
  });
});

function keyEvent(key: string) {
  return {
    key,
    isComposing: false,
    prevented: false,
    stopped: false,
    preventDefault() {
      this.prevented = true;
    },
    stopImmediatePropagation() {
      this.stopped = true;
    },
  };
}

const byText = (root: ProjMiniNode, text: string) => root.querySelectorAll("button").find((b) => b.textContent.includes(text))!;
const settle = () => Bun.sleep(5);

async function openModal(env: ReturnType<typeof setupProjectsDomEnv>, first: WorldSnapshot) {
  const { ProjectsModal } = await import("./projects.ts");
  let snap = first;
  const toasts: string[] = [];
  const modal = new ProjectsModal({
    snapshot: () => snap,
    selectAgent: () => {},
    openTerminal: () => {},
    openDiff: () => {},
    toast: (title) => toasts.push(title),
  });
  modal.open("p-1");
  await settle();
  return {
    modal,
    toasts,
    dlg: env.body.querySelectorAll("dialog").at(-1)!,
    push(next: WorldSnapshot) {
      snap = next;
      modal.sync(next);
    },
  };
}

/** 노드가 DOM 에서 빠지거나 자리를 옮긴 횟수를 센다(그때마다 초점과 휴대폰 자판이 풀린다). */
function countDetach(node: ProjMiniNode): () => number {
  let n = 0;
  const remove = node.remove.bind(node);
  node.remove = () => {
    n += 1;
    remove();
  };
  return () => n;
}

describe("스냅샷 갱신 중 입력 유지", () => {
  test("관리 패널이 열린 주민의 활동·시간·상태·제목이 바뀌어도 입력 칸은 같은 자리의 같은 DOM 이다", async () => {
    const env = setupProjectsDomEnv();
    try {
      const base = makeRichSnapshot();
      const p2: ProjectSummary = { ...base.projects![0]!, id: "p-2", name: "빌드 마을", members: [] };
      const withW1 = (patch: Partial<AgentView>, projects = [base.projects![0]!, p2]): WorldSnapshot => ({
        ...base,
        projects,
        agents: base.agents.map((a) => (a.id === "w-1" ? { ...a, branch: "feat/w", ...patch } : a)),
      });
      const { modal, dlg, push } = await openModal(env, withW1({}));
      byText(dlg.querySelectorAll(".proj-worker")[0]!, "관리").click();

      const row = dlg.querySelectorAll(".proj-worker")[0]!;
      const panel = row.querySelector(".proj-member-edit")!;
      const input = panel.querySelector("input")!;
      const select = panel.querySelector("select")!;
      const closeBtn = byText(row, "닫기");
      input.value = "작성 중인 역할";
      select.value = "p-2";
      const moved = [row, panel, input].map(countDetach);

      push(withW1({ activity: { kind: "tool", name: "Bash", text: "bun test --watch", at: "2026-12-24T00:00:01Z" }, statusSince: 5, title: "새 제목", branch: "feat/x" }));
      expect(row.textContent).toContain("bun test --watch");
      expect(row.textContent).toContain("새 제목");
      expect(row.textContent).toContain("feat/x");
      expect(byText(row, "닫기")).toBe(closeBtn);

      // idle 은 정렬에서 뒤로 가지만, 편집하는 동안에는 줄이 움직이지 않는다.
      push(withW1({ status: "idle" }));
      push({ ...withW1({}), agents: base.agents.filter((a) => a.id !== "w-1") });
      expect(row.textContent).toContain("종료됨");
      push(withW1({}, [base.projects![0]!, { ...p2, name: "빌드 마을 2" }]));

      expect(dlg.querySelectorAll(".proj-worker")[0]).toBe(row);
      expect(row.querySelector("input")).toBe(input);
      expect(input.value).toBe("작성 중인 역할");
      expect(select.value).toBe("p-2");
      expect(select.textContent).toContain("빌드 마을 2");
      expect(moved.map((n) => n())).toEqual([0, 0, 0]);

      // 조작이 잠깐 끊겼다 돌아와도 적던 값이 남는다.
      push({ ...withW1({}), control: false });
      expect(dlg.querySelector(".proj-member-edit")).toBeNull();
      push(withW1({}));
      expect(dlg.querySelector(".proj-member-edit")!.querySelector("input")!.value).toBe("작성 중인 역할");
      modal.close();
    } finally {
      env.restore();
    }
  });

  test("합류 폼은 후보의 제목·브랜치가 바뀌거나 후보가 드나들어도 고른 것과 적던 역할을 지킨다", async () => {
    const env = setupProjectsDomEnv();
    try {
      const base = makeRichSnapshot();
      const x1 = { ...makeAgent("x-1", "idle"), title: "후보 하나" };
      const x2 = { ...makeAgent("x-2", "idle"), title: "후보 둘" };
      const { modal, dlg, push } = await openModal(env, { ...base, agents: [...base.agents, x1, x2] });
      byText(dlg, "합류").click();
      const form = dlg.querySelector(".proj-subpanel")!;
      const [item1] = form.querySelectorAll(".proj-pick-item");
      const check = item1!.querySelector("input")!;
      const role = item1!.querySelector(".proj-role-in")!;
      check.checked = true;
      check.dispatch("change");
      role.value = "리뷰어";
      const moved = [form, item1!, role].map(countDetach);

      const x3 = { ...makeAgent("x-3", "idle"), title: "후보 셋" };
      push({ ...base, agents: [...base.agents, { ...x1, title: "바뀐 제목", branch: "feat/y", status: "working" }, x3] });
      expect(dlg.querySelector(".proj-subpanel")).toBe(form);
      const items = form.querySelectorAll(".proj-pick-item");
      expect(items.length).toBe(2);
      expect(items[0]).toBe(item1);
      expect(items[0]!.textContent).toContain("바뀐 제목");
      expect(items[0]!.textContent).toContain("feat/y");
      expect(items[1]!.textContent).toContain("후보 셋");
      expect([check.checked, role.value, role.hidden]).toEqual([true, "리뷰어", false]);
      expect(moved.map((n) => n())).toEqual([0, 0, 0]);
      modal.close();
    } finally {
      env.restore();
    }
  });

  test("반장 승격 폼은 후보 제목이 바뀌거나 후보가 늘어도 고른 주민과 체크를 지킨다", async () => {
    const env = setupProjectsDomEnv();
    try {
      const rich = makeRichSnapshot();
      const base: WorldSnapshot = { ...rich, projects: [{ ...rich.projects![0]!, coordinatorPaneId: undefined }] };
      const { modal, dlg, push } = await openModal(env, base);
      const row = dlg.querySelector(".proj-promote-row")!;
      const select = row.querySelector("select")!;
      const brief = row.querySelector("input")!;
      select.value = "w-2";
      brief.checked = false;
      const moved = [row, select].map(countDetach);

      push({ ...base, agents: [makeAgent("x-1", "idle"), ...base.agents.map((a) => (a.id === "w-2" ? { ...a, title: "UI 새 제목" } : a))] });
      expect(dlg.querySelector(".proj-promote-row")).toBe(row);
      expect([select.value, brief.checked]).toEqual(["w-2", false]);
      expect(select.textContent).toContain("UI 새 제목");
      expect(select.querySelectorAll("option").length).toBe(4);
      expect(moved.map((n) => n())).toEqual([0, 0]);
      modal.close();
    } finally {
      env.restore();
    }
  });
});

function docServer() {
  const state = { memory: "처음", at: 1, posts: [] as string[], details: 0 };
  const project = (): ProjectSummary => ({ ...makeRichSnapshot().projects![0]!, memoryUpdatedAt: state.at });
  const snap = (): WorldSnapshot => ({ ...makeRichSnapshot(), projects: [project()] });
  const install = () => {
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      let data: unknown = { ok: true };
      if (url.startsWith("/api/projects/detail")) {
        state.details += 1;
        // 실제 서버처럼 문서 시각은 파일 mtime 이라 요약의 시각과 조금 다르다.
        data = { project: project(), instructions: "", memory: state.memory, instructionsPath: "/i", memoryPath: "/m", memoryUpdatedAt: state.at - 0.5, ctlPath: "/c", mcpPath: "/mcp" };
      } else if (url === "/api/projects/docs") {
        state.memory = (JSON.parse(String(init!.body)) as { text: string }).text;
        state.at += 1;
        state.posts.push(state.memory);
        data = { ok: true, project: project() };
      }
      return new Response(JSON.stringify(data), { headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
  };
  return { state, snap, install };
}

async function openMemory(env: ReturnType<typeof setupProjectsDomEnv>, server: ReturnType<typeof docServer>) {
  server.install();
  const m = await openModal(env, server.snap());
  m.dlg.querySelectorAll(".proj-tab").find((b) => b.textContent === "수첩")!.click();
  await settle();
  byText(m.dlg, "편집").click();
  const area = m.dlg.querySelector("textarea")!;
  const type = (text: string) => {
    area.value = text;
    area.dispatch("input");
  };
  return { ...m, area, type, badge: m.dlg.querySelector(".proj-unsaved")!, alert: m.dlg.querySelector(".proj-conflict")! };
}

describe("마을 문서 초안", () => {
  test("초안을 쓰는 사이 반장이 수첩에 덧붙이면 글 칸은 그대로 두고 충돌을 알리며, 덮어쓰기를 골라야 저장한다", async () => {
    const env = setupProjectsDomEnv();
    try {
      const server = docServer();
      const { modal, dlg, area, type, badge, alert, push } = await openMemory(env, server);
      expect(area.value).toBe("처음");
      expect([badge.hidden, alert.hidden]).toEqual([true, true]);
      type("내 초안");
      expect([badge.hidden, alert.hidden]).toEqual([false, true]);

      server.state.memory = "처음\n반장 기록";
      server.state.at = 9;
      push(server.snap());
      await settle();
      expect(dlg.querySelector("textarea")).toBe(area);
      expect(area.value).toBe("내 초안");
      expect(alert.hidden).toBe(false);

      byText(dlg, "저장").click();
      await settle();
      expect(server.state.posts).toEqual([]);

      byText(alert, "덮어쓰기").click();
      await settle();
      expect(server.state.posts).toEqual(["내 초안"]);
      expect([badge.hidden, alert.hidden, area.value]).toEqual([true, true, "내 초안"]);
      modal.close();
    } finally {
      env.restore();
    }
  });

  test("스냅샷이 아직 알리지 않은 기록도 저장 직전에 잡아내고, 최신본 불러오기는 초안을 버리고 최신 글을 보인다", async () => {
    const env = setupProjectsDomEnv();
    try {
      const server = docServer();
      const { modal, dlg, area, type, badge, alert, toasts } = await openMemory(env, server);
      type("내 초안");
      server.state.memory = "몰래 바뀐 글";
      byText(dlg, "저장").click();
      await settle();
      expect(server.state.posts).toEqual([]);
      expect(toasts).toContain("저장하지 않았습니다");
      expect(alert.hidden).toBe(false);

      byText(alert, "최신본 불러오기").click();
      expect([area.value, badge.hidden, alert.hidden]).toEqual(["몰래 바뀐 글", true, true]);
      modal.close();
    } finally {
      env.restore();
    }
  });

  test("문서 시각이 그대로인 틱에는 본문을 다시 읽지 않고, 내가 저장한 것은 충돌로 보지 않는다", async () => {
    const env = setupProjectsDomEnv();
    try {
      const server = docServer();
      const { modal, dlg, area, type, alert, push } = await openMemory(env, server);
      const before = server.state.details;
      for (let i = 0; i < 5; i += 1) push(server.snap());
      await settle();
      expect(server.state.details).toBe(before);

      type("저장할 글");
      byText(dlg, "저장").click();
      await settle();
      type("저장할 글 + 이어 쓴 글");
      push(server.snap());
      await settle();
      expect(server.state.posts).toEqual(["저장할 글"]);
      expect([area.value, alert.hidden]).toEqual(["저장할 글 + 이어 쓴 글", true]);
      modal.close();
    } finally {
      env.restore();
    }
  });

  test("설정 탭은 늦게 온 상세 응답에 폼을 새로 만들지 않고 MCP 안내만 채운다", async () => {
    const env = setupProjectsDomEnv();
    try {
      const server = docServer();
      server.install();
      const { modal, dlg } = await openModal(env, server.snap());
      (modal as unknown as { detailCache: Map<string, unknown> }).detailCache.clear();
      dlg.querySelectorAll(".proj-tab").find((b) => b.textContent === "설정")!.click();
      const form = dlg.querySelector("form")!;
      const name = form.querySelector("input")!;
      name.value = "고치는 중";
      expect(dlg.querySelector(".proj-mcp-details")).toBeNull();
      await settle();
      expect(dlg.querySelector(".proj-mcp-details")).not.toBeNull();
      expect(dlg.querySelector("form")).toBe(form);
      expect(form.querySelector("input")).toBe(name);
      expect(name.value).toBe("고치는 중");
      modal.close();
    } finally {
      env.restore();
    }
  });
});

describe("마을 창 초안 영속화", () => {
  const KEY = "agent-world.project-drafts";
  type Env = ReturnType<typeof setupProjectsDomEnv>;
  const saved = (env: Env) => JSON.parse(env.store.get(KEY) ?? "{}") as Record<string, { text: string; base?: string }>;
  const tab = (dlg: ProjMiniNode, name: string) => dlg.querySelectorAll(".proj-tab").find((b) => b.textContent === name)!;
  const type = (el: ProjMiniNode, text: string) => {
    el.value = text;
    el.dispatch("input");
  };

  test("반장에게 적던 지시는 400ms 뒤·pagehide·닫을 때 저장되고, 새로 연 창에서 되살아나며, 보내면 지워진다", async () => {
    const env = setupProjectsDomEnv();
    try {
      const first = await openModal(env, makeRichSnapshot());
      const input = first.dlg.querySelector(".proj-compose-in")!;
      type(input, "하나");
      expect(env.store.has(KEY)).toBe(false);
      await Bun.sleep(450);
      expect(saved(env)["p-1:compose"]?.text).toBe("하나");
      type(input, "하나 둘");
      env.emitWindow("pagehide");
      expect(saved(env)["p-1:compose"]?.text).toBe("하나 둘");
      type(input, "하나 둘 셋");
      first.modal.close();
      expect(saved(env)["p-1:compose"]?.text).toBe("하나 둘 셋");

      const again = await openModal(env, makeRichSnapshot());
      const { dlg } = again;
      const box = dlg.querySelector(".proj-compose-in")!;
      expect(box.value).toBe("하나 둘 셋");
      // 탭을 옮겼다 와도, 스냅샷이 새로 와도 그대로다.
      tab(dlg, "설정").click();
      tab(dlg, "개요 · 반장").click();
      const live = dlg.querySelector(".proj-compose-in")!;
      again.push(makeRichSnapshot({ w1Activity: "다른 일" }));
      expect(dlg.querySelector(".proj-compose-in")).toBe(live);
      expect(live.value).toBe("하나 둘 셋");

      // 보내는 사이 이어 쓴 글만 남는다.
      dlg.querySelector(".proj-compose")!.querySelectorAll("button").at(-1)!.click();
      type(live, "하나 둘 셋 넷");
      await settle();
      expect(live.value).toBe(" 넷");
      again.modal.close();
      expect(saved(env)["p-1:compose"]?.text).toBe(" 넷");
      again.modal.open("p-1");
      const last = env.body.querySelectorAll("dialog").at(-1)!;
      last.querySelector(".proj-compose")!.querySelectorAll("button").at(-1)!.click();
      await settle();
      expect(env.store.has(KEY)).toBe(false);
      again.modal.close();
    } finally {
      env.restore();
    }
  });

  test("새로 연 창의 수첩 초안은 기준 본문을 기억해 그사이 바뀐 것을 충돌로 알리고, 최신본을 불러오면 지워진다", async () => {
    const env = setupProjectsDomEnv();
    try {
      const server = docServer();
      const first = await openMemory(env, server);
      first.type("내 초안");
      first.modal.close();
      expect(saved(env)["p-1:memory"]).toMatchObject({ text: "내 초안", base: "처음" });

      server.state.memory = "반장이 고친 글";
      server.state.at = 9;
      const { modal, area, badge, alert } = await openMemory(env, server);
      expect([area.value, badge.hidden, alert.hidden]).toEqual(["내 초안", false, false]);
      byText(alert, "최신본 불러오기").click();
      expect(area.value).toBe("반장이 고친 글");
      expect(env.store.has(KEY)).toBe(false);
      modal.close();
    } finally {
      env.restore();
    }
  });

  test("저장을 마치거나 마을을 없애면 그 마을의 초안을 지운다", async () => {
    const env = setupProjectsDomEnv();
    try {
      const other = { text: "남의 초안", at: Date.now() };
      env.store.set(KEY, JSON.stringify({ "p-9:compose": other }));
      const server = docServer();
      const { modal, dlg, type: write } = await openMemory(env, server);
      write("저장할 글");
      env.emitWindow("pagehide");
      expect(Object.keys(saved(env)).sort()).toEqual(["p-1:memory", "p-9:compose"]);
      byText(dlg, "저장").click();
      await settle();
      expect(server.state.posts).toEqual(["저장할 글"]);
      expect(saved(env)).toEqual({ "p-9:compose": other });

      write("또 적은 글");
      tab(dlg, "개요 · 반장").click();
      type(dlg.querySelector(".proj-compose-in")!, "적던 지시");
      env.emitWindow("pagehide");
      expect(Object.keys(saved(env)).length).toBe(3);
      tab(dlg, "설정").click();
      const remove = byText(dlg, "마을 없애기");
      remove.click();
      remove.click();
      await settle();
      expect(saved(env)).toEqual({ "p-9:compose": other });
      modal.close();
    } finally {
      env.restore();
    }
  });
});

describe("반장·주민 띄우기 폼", () => {
  const KEY = "agent-world.project-drafts";
  type Env = ReturnType<typeof setupProjectsDomEnv>;
  type SavedSpawn = { text: string; spawn?: Record<string, unknown> };
  const saved = (env: Env) => JSON.parse(env.store.get(KEY) ?? "{}") as Record<string, SavedSpawn>;
  const tab = (dlg: ProjMiniNode, name: string) => dlg.querySelectorAll(".proj-tab").find((b) => b.textContent === name)!;
  const coordForm = (dlg: ProjMiniNode) => dlg.querySelector(".proj-coord")!.querySelector(".proj-subpanel")!;
  const workerForm = (dlg: ProjMiniNode) => dlg.querySelector(".proj-workers")!.querySelector(".proj-subpanel")!;
  const coordBtn = (dlg: ProjMiniNode) => byText(dlg.querySelector(".proj-coord")!.querySelector(".proj-sec-head")!, "새 반장");
  const headBtn = (dlg: ProjMiniNode, name: string) => byText(dlg.querySelector(".proj-workers")!.querySelector(".proj-sec-head")!, name);
  const field = (form: ProjMiniNode, name: string) => {
    const label = form.querySelectorAll(".field").find((f) => f.children[0]!.textContent.startsWith(name))!;
    return label.children[1]!;
  };
  const set = (el: ProjMiniNode, value: string) => {
    el.value = value;
    el.dispatch(el.tagName === "SELECT" ? "change" : "input");
  };

  /** 반장이 없고 폴더가 둘인 마을과, 똑같이 생긴 다른 마을. */
  function noLead(patch: Partial<ProjectSummary> = {}): WorldSnapshot {
    const base = makeRichSnapshot();
    const { coordinatorPaneId: _none, ...rest } = base.projects![0]!;
    const project: ProjectSummary = { ...rest, repos: [{ path: "/tmp/app", label: "app" }, { path: "/tmp/web", label: "web" }], members: [rest.members[0]!], ...patch };
    return { ...base, projects: [project, { ...project, id: "p-2", name: "다른 마을" }] };
  }

  /** 하네스 둘과 codex 모델 하나를 주고, 띄우기 요청의 본문을 모은다. */
  function spawnServer(): { bodies: Array<Record<string, unknown>>; fail?: string } {
    const state: { bodies: Array<Record<string, unknown>>; fail?: string } = { bodies: [] };
    const next = globalThis.fetch;
    const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/kinds") return json({ kinds: [{ kind: "claude", installed: true }, { kind: "codex", installed: true }] });
      if (url === "/api/models?kind=codex") return json({ models: [{ id: "gpt-x", label: "GPT X", efforts: ["low", "high"] }], efforts: [] });
      if (url === "/api/projects/spawn") {
        state.bodies.push(JSON.parse(String(init!.body)));
        return state.fail ? json({ error: state.fail }, 502) : json({ ok: true, spawned: { name: "새 이름" } });
      }
      return next(input as string, init);
    }) as unknown as typeof fetch;
    return state;
  }

  async function pickModel(form: ProjMiniNode): Promise<void> {
    set(field(form, "하네스"), "codex");
    await settle();
    set(field(form, "모델"), "gpt-x");
    set(field(form, "Effort"), "high");
  }
  const picks = (form: ProjMiniNode) => ["대상 집", "하네스", "모델", "Effort"].map((n) => field(form, n).value);
  const PICKED = ["/tmp/web", "codex", "gpt-x", "high"];
  const submit = async (form: ProjMiniNode) => {
    form.dispatch("submit", { preventDefault() {} });
    await settle();
  };

  test("반장 폼을 적는 중에 아래에서 합류·새 주민을 여닫거나 제출해도 반장 폼은 자리도 글도 그대로다", async () => {
    const env = setupProjectsDomEnv();
    try {
      spawnServer();
      const { modal, dlg, push } = await openModal(env, noLead());
      coordBtn(dlg).click();
      await settle();
      const form = coordForm(dlg);
      const goal = field(form, "첫 목표");
      set(goal, "결제 개편을 이끌어 줘");
      const moved = countDetach(form);
      const same = () => {
        expect(coordForm(dlg)).toBe(form);
        expect(goal.value).toBe("결제 개편을 이끌어 줘");
        expect(moved()).toBe(0);
      };

      headBtn(dlg, "합류").click();
      expect(workerForm(dlg).textContent).toContain("기존 주민 합류");
      same();
      headBtn(dlg, "새 주민").click();
      expect(workerForm(dlg).textContent).toContain("새 주민 추가");
      same();
      byText(workerForm(dlg), "닫기").click();
      expect(workerForm(dlg)).toBeNull();
      same();

      headBtn(dlg, "합류").click();
      const check = workerForm(dlg).querySelector(".proj-pick-item")!.querySelector("input")!;
      check.checked = true;
      byText(workerForm(dlg), "선택한 주민 합류").click();
      await settle();
      expect(workerForm(dlg)).toBeNull();
      same();

      headBtn(dlg, "새 주민").click();
      await settle();
      await submit(workerForm(dlg));
      expect(workerForm(dlg)).toBeNull();
      same();

      // 조작이 잠깐 끊겨 폼이 감춰졌다가도 같은 것이 나온다.
      push({ ...noLead(), control: false });
      expect(coordForm(dlg)).toBeNull();
      push(noLead());
      expect(coordForm(dlg)).toBe(form);
      expect(goal.value).toBe("결제 개편을 이끌어 줘");
      modal.close();
    } finally {
      env.restore();
    }
  });

  test("새 주민을 적는 중에 새 반장을 여닫아도, 반장이 생겨 반장 폼만 접혀도 주민 폼은 그대로다", async () => {
    const env = setupProjectsDomEnv();
    try {
      spawnServer();
      const { modal, dlg, push } = await openModal(env, noLead());
      headBtn(dlg, "새 주민").click();
      await settle();
      const form = workerForm(dlg);
      set(field(form, "첫 지시"), "API 를 맡아 줘");
      const moved = countDetach(form);
      coordBtn(dlg).click();
      expect(coordForm(dlg).textContent).toContain("새 반장 띄우기");
      byText(coordForm(dlg), "닫기").click();
      expect(coordForm(dlg)).toBeNull();
      coordBtn(dlg).click();
      push(noLead({ coordinatorPaneId: "coord" }));
      expect(coordForm(dlg)).toBeNull();
      // 반장이 다시 없어져도 접힌 채다.
      push(noLead());
      expect(coordForm(dlg)).toBeNull();
      expect(workerForm(dlg)).toBe(form);
      expect(field(form, "첫 지시").value).toBe("API 를 맡아 줘");
      expect(moved()).toBe(0);
      modal.close();
    } finally {
      env.restore();
    }
  });

  test("반장 폼의 글과 고른 것은 닫기·탭·마을 전환·새로 연 창에서도 되살아나고, 띄우기에 성공해야 지워진다", async () => {
    const env = setupProjectsDomEnv();
    try {
      const server = spawnServer();
      const { modal, dlg } = await openModal(env, noLead());
      coordBtn(dlg).click();
      await settle();
      const first = coordForm(dlg);
      set(field(first, "대상 집"), "/tmp/web");
      await pickModel(first);
      // 고르기만 한 것은 초안이 아니다.
      env.emitWindow("pagehide");
      expect(env.store.has(KEY)).toBe(false);
      set(field(first, "첫 목표"), "이끌어 줘");
      expect(env.store.has(KEY)).toBe(false);
      await Bun.sleep(450);
      expect(saved(env)["p-1:spawn-coord"]).toMatchObject({ text: "이끌어 줘", spawn: { repoPath: "/tmp/web", kind: "codex", model: "gpt-x", effort: "high" } });

      const reopened = async (root: ProjMiniNode) => {
        expect(coordForm(root)).toBeNull();
        coordBtn(root).click();
        await settle();
        const form = coordForm(root);
        expect(field(form, "첫 목표").value).toBe("이끌어 줘");
        expect(picks(form)).toEqual(PICKED);
        return form;
      };
      byText(first, "닫기").click();
      await reopened(dlg);
      tab(dlg, "설정").click();
      tab(dlg, "개요 · 반장").click();
      await reopened(dlg);

      const village = dlg.querySelector(".proj-select")!;
      set(village, "p-2");
      coordBtn(dlg).click();
      await settle();
      expect(field(coordForm(dlg), "첫 목표").value).toBe("");
      set(village, "p-1");
      await reopened(dlg);
      modal.close();

      const again = await openModal(env, noLead());
      const form = await reopened(again.dlg);
      server.fail = "herdr 가 거절했습니다";
      await submit(form);
      expect(coordForm(again.dlg)).toBe(form);
      expect(form.querySelector(".dlg-error")!.textContent).toBe("herdr 가 거절했습니다");
      expect(saved(env)["p-1:spawn-coord"]?.text).toBe("이끌어 줘");

      server.fail = undefined;
      await submit(form);
      expect(server.bodies.at(-1)).toMatchObject({ projectId: "p-1", asCoordinator: true, repoPath: "/tmp/web", kind: "codex", model: "gpt-x", effort: "high", prompt: "이끌어 줘" });
      expect(env.store.has(KEY)).toBe(false);
      expect(coordForm(again.dlg)).toBeNull();
      coordBtn(again.dlg).click();
      await settle();
      expect(field(coordForm(again.dlg), "첫 목표").value).toBe("");
      again.modal.close();
    } finally {
      env.restore();
    }
  });

  test("새 주민 폼은 워크트리·브랜치·역할까지 되살리고, 목록이 오기 전에 글을 고쳐도 고른 모델을 잃지 않는다", async () => {
    const env = setupProjectsDomEnv();
    try {
      const server = spawnServer();
      const first = await openModal(env, noLead());
      headBtn(first.dlg, "새 주민").click();
      await settle();
      const form = workerForm(first.dlg);
      set(field(form, "대상 집"), "/tmp/web");
      await pickModel(form);
      set(field(form, "브랜치"), "feat/pay");
      set(field(form, "기준 브랜치"), "develop");
      set(field(form, "역할"), "백엔드");
      first.modal.close();
      expect(saved(env)["p-1:spawn-worker"]).toMatchObject({ text: "", spawn: { worktree: true, branch: "feat/pay", base: "develop", role: "백엔드" } });

      const { modal, dlg } = await openModal(env, noLead());
      // 새로 연 창의 첫 폼: 하네스 목록은 아직 오지 않았다.
      modal.open("p-1", { subMode: "spawn-worker" });
      const next = workerForm(dlg);
      expect(field(next, "하네스").value).toBe("");
      set(field(next, "첫 지시"), "API 부터");
      const wt = next.querySelector(".check")!.querySelector("input")!;
      expect(wt.checked).toBe(true);
      wt.checked = false;
      wt.dispatch("change");
      expect(next.querySelector(".field-pair")!.hidden).toBe(true);
      await settle();
      expect(picks(next)).toEqual(PICKED);
      byText(next, "닫기").click();

      headBtn(dlg, "새 주민").click();
      await settle();
      const last = workerForm(dlg);
      expect(["브랜치", "기준 브랜치", "역할", "첫 지시"].map((n) => field(last, n).value)).toEqual(["feat/pay", "develop", "백엔드", "API 부터"]);
      expect(last.querySelector(".check")!.querySelector("input")!.checked).toBe(false);
      expect(last.querySelector(".field-pair")!.hidden).toBe(true);
      expect(picks(last)).toEqual(PICKED);
      await submit(last);
      expect(server.bodies.at(-1)).toMatchObject({ asCoordinator: false, worktree: false, branch: "feat/pay", role: "백엔드", model: "gpt-x", effort: "high" });
      expect(env.store.has(KEY)).toBe(false);
      modal.close();
    } finally {
      env.restore();
    }
  });

  test("목록이 오기 전에 띄워도 초안에서 고른 것을 보내되, 없어진 하네스의 모델은 보내지 않는다", async () => {
    const env = setupProjectsDomEnv();
    try {
      const server = spawnServer();
      const draft = (kind: string) => ({ text: "지시", spawn: { repoPath: "/tmp/gone", kind, model: "gpt-x", effort: "high" }, at: Date.now() });
      env.store.set(KEY, JSON.stringify({ "p-1:spawn-coord": draft("codex"), "p-1:spawn-worker": draft("removed") }));
      const { modal, dlg } = await openModal(env, noLead());
      coordBtn(dlg).click();
      expect(field(coordForm(dlg), "하네스").value).toBe("");
      await submit(coordForm(dlg));
      // 마을에서 빠진 폴더는 되살리지 않는다.
      expect(server.bodies.at(-1)).toMatchObject({ kind: "codex", model: "gpt-x", effort: "high" });
      expect(server.bodies.at(-1)!.repoPath).not.toBe("/tmp/gone");

      headBtn(dlg, "새 주민").click();
      const form = workerForm(dlg);
      // 브라우저는 목록의 첫 하네스를 고른 채로 둔다(가짜 DOM 은 비워 둔다).
      field(form, "하네스").value = "claude";
      await submit(form);
      expect(server.bodies.at(-1)).toMatchObject({ kind: "claude", model: "", effort: "", prompt: "지시" });
      modal.close();
    } finally {
      env.restore();
    }
  });

  test("마을을 없애면 그 마을의 띄우기 초안도 지운다", async () => {
    const env = setupProjectsDomEnv();
    try {
      const draft = { text: "지시", spawn: {}, at: Date.now() };
      env.store.set(KEY, JSON.stringify({ "p-1:spawn-coord": draft, "p-1:spawn-worker": draft, "p-2:spawn-coord": draft }));
      const { modal, dlg } = await openModal(env, noLead());
      tab(dlg, "설정").click();
      const remove = byText(dlg, "마을 없애기");
      remove.click();
      remove.click();
      await settle();
      expect(saved(env)).toEqual({ "p-2:spawn-coord": draft });
      modal.close();
    } finally {
      env.restore();
    }
  });

  test("띄우는 사이 다른 마을로 옮겼으면 그 마을에서 적던 폼은 접지 않는다", async () => {
    const env = setupProjectsDomEnv();
    try {
      spawnServer();
      const { modal, dlg } = await openModal(env, noLead());
      coordBtn(dlg).click();
      await settle();
      set(field(coordForm(dlg), "첫 목표"), "첫 마을");
      coordForm(dlg).dispatch("submit", { preventDefault() {} });
      set(dlg.querySelector(".proj-select")!, "p-2");
      coordBtn(dlg).click();
      const other = coordForm(dlg);
      set(field(other, "첫 목표"), "둘째 마을");
      await settle();
      expect(coordForm(dlg)).toBe(other);
      env.emitWindow("pagehide");
      expect(Object.keys(saved(env))).toEqual(["p-2:spawn-coord"]);
      modal.close();
    } finally {
      env.restore();
    }
  });
});

describe("주민 세션 닫기", () => {
  /** w-1 이 별채(ws-link)에 혼자 사는 스냅샷. */
  function annexSnap(patch: Partial<AgentView> = {}, extra: Partial<WorldSnapshot> = {}): WorldSnapshot {
    const base = makeRichSnapshot();
    const space = (id: string, linked: boolean) => ({ id, label: id, number: 1, focused: false, managed: true, worktree: { linked, repoKey: "r" } });
    const pane = (id: string, workspaceId: string) => ({ id, workspaceId, tabId: "t", title: id, cwd: "/tmp" });
    return {
      ...base,
      workspaces: [space("ws-1", false), space("ws-link", true)],
      panes: [pane("coord", "ws-1"), pane("w-2", "ws-1"), pane("w-1", "ws-link"), pane("sh-1", "ws-link")],
      agents: base.agents.map((a) => (a.id === "w-1" ? { ...a, workspaceId: "ws-link", status: "idle", ...patch } : a)),
      ...extra,
    };
  }

  /** /api/close 의 본문을 모은다. fail 을 주면 그 말로 거절한다. */
  function closeServer(): { bodies: unknown[]; fail?: string } {
    const state: { bodies: unknown[]; fail?: string } = { bodies: [] };
    const next = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      if (String(input) !== "/api/close") return next(input as string, init);
      state.bodies.push(JSON.parse(String(init!.body)));
      return new Response(JSON.stringify(state.fail ? { error: state.fail } : { ok: true }), { status: state.fail ? 502 : 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    return state;
  }

  function panelOf(dlg: ProjMiniNode, title: string) {
    const row = dlg.querySelectorAll(".proj-worker").find((r) => r.textContent.includes(title))!;
    if (!row.querySelector(".proj-member-edit")) byText(row, "관리").click();
    const panel = dlg.querySelector(".proj-member-edit")!;
    const annexRow = panel.querySelector(".check")!;
    return { panel, close: panel.querySelector(".danger")!, annexRow, annex: annexRow.querySelector("input")!, note: panel.querySelector(".proj-hint")! };
  }

  test("별채는 워크트리 스페이스이고 다른 에이전트가 없을 때만 철거할 수 있다", () => {
    const snap = annexSnap();
    const w1 = snap.agents.find((a) => a.id === "w-1")!;
    expect(removableAnnex(w1, snap)).toEqual({ workspaceId: "ws-link", terminals: 1 });
    expect(removableAnnex(snap.agents.find((a) => a.id === "w-2")!, snap)).toBeUndefined();
    expect(removableAnnex(w1, { ...snap, agents: [...snap.agents, { ...makeAgent("x", "idle"), workspaceId: "ws-link" }] })).toBeUndefined();
    expect(removableAnnex({ ...w1, paneId: undefined }, snap)).toBeUndefined();
  });

  test("두 번 눌러야 pane 을 닫고, 일하는 중이면 중단된다고 알리며, 서버가 명단에서 빼면 줄이 사라진다", async () => {
    const env = setupProjectsDomEnv();
    try {
      const server = closeServer();
      const { modal, dlg, push, toasts } = await openModal(env, annexSnap());
      const { panel, close, annexRow, note } = panelOf(dlg, "API 주민");
      expect([close.textContent, annexRow.hidden, note.hidden]).toEqual(["세션 닫기", true, true]);
      close.click();
      expect([close.textContent, annexRow.hidden, note.hidden]).toEqual(["정말 닫을까요?", false, true]);

      // 확인을 기다리는 사이 일을 시작하면 처음부터 다시 묻는다.
      push(annexSnap({ status: "working" }));
      expect(dlg.querySelector(".proj-member-edit")).toBe(panel);
      expect(close.textContent).toBe("세션 닫기");
      close.click();
      expect(note.hidden).toBe(false);
      expect(note.textContent).toBe("진행 중인 작업이 중단됩니다.");
      push(annexSnap({ status: "working", title: "API 주민 2" }));
      expect(close.textContent).toBe("정말 닫을까요?");
      expect(server.bodies).toEqual([]);
      close.click();
      close.click();
      await settle();
      expect(server.bodies).toEqual([{ kind: "pane", id: "w-1" }]);
      expect(toasts).toEqual(["세션을 닫았습니다"]);
      expect(dlg.querySelector(".proj-member-edit")).toBeNull();

      const after = annexSnap();
      push({ ...after, agents: after.agents.filter((a) => a.id !== "w-1"), projects: [{ ...after.projects![0]!, members: [{ paneId: "w-2", joinedAt: 2 }] }] });
      expect(dlg.querySelectorAll(".proj-worker").length).toBe(1);
      modal.close();
    } finally {
      env.restore();
    }
  });

  test("철거를 고르면 스페이스와 워크트리를 닫고, 거절되면 까닭을 알린 뒤 처음으로 돌아간다", async () => {
    const env = setupProjectsDomEnv();
    try {
      const server = closeServer();
      server.fail = "커밋하지 않은 변경이 있습니다";
      const { modal, dlg, push, toasts } = await openModal(env, annexSnap());
      const { close, annexRow, annex, note } = panelOf(dlg, "API 주민");
      const pick = () => {
        close.click();
        annex.checked = true;
        annex.dispatch("change");
      };
      pick();
      expect(close.textContent).toBe("정말 닫고 철거할까요?");
      expect(note.textContent).toBe("같은 별채의 터미널 1개도 함께 닫힙니다.");
      close.click();
      await settle();
      expect(server.bodies).toEqual([{ kind: "workspace", id: "ws-link", removeWorktree: true }]);
      expect(toasts).toEqual(["세션을 닫지 못했습니다"]);
      expect([close.textContent, annex.checked, annexRow.hidden, close.disabled]).toEqual(["세션 닫기", false, true, false]);

      // 고른 뒤 그 별채에 다른 주민이 들어오면 철거를 거두고 다시 묻는다.
      pick();
      const crowded = annexSnap();
      push({ ...crowded, agents: [...crowded.agents, { ...makeAgent("x", "idle"), workspaceId: "ws-link" }] });
      expect([close.textContent, annex.checked, annexRow.hidden]).toEqual(["세션 닫기", false, true]);
      push(annexSnap());
      server.fail = undefined;
      pick();
      close.click();
      await settle();
      expect(toasts.at(-1)).toBe("세션을 닫고 워크트리를 철거했습니다");
      modal.close();
    } finally {
      env.restore();
    }
  });

  test("본채 주민에게는 철거를 권하지 않고, 이미 꺼진 주민에게는 닫기를 보이지 않는다", async () => {
    const env = setupProjectsDomEnv();
    try {
      const { modal, dlg, push } = await openModal(env, annexSnap());
      const { close, annexRow } = panelOf(dlg, "UI 주민");
      close.click();
      expect([close.hidden, annexRow.hidden]).toEqual([false, true]);
      const snap = annexSnap();
      push({ ...snap, agents: snap.agents.filter((a) => a.id !== "w-2") });
      expect([close.hidden, close.textContent]).toEqual([true, "세션 닫기"]);
      push({ ...snap, control: false });
      expect(dlg.querySelector(".proj-member-edit")).toBeNull();
      modal.close();
    } finally {
      env.restore();
    }
  });
});

describe("경로 콤보", () => {
  const g = globalThis as Record<string, unknown>;
  const focus = (node: unknown) => {
    (g.document as { activeElement: unknown }).activeElement = node;
  };
  const rect = (top: number) => () => ({ left: 10, top, right: 210, bottom: top + 30, width: 200, height: 30 });

  async function makeCombo() {
    const { dirCombo } = await import("./dir-combo.ts");
    const combo = dirCombo();
    const input = combo.input as unknown as ProjMiniNode;
    const list = combo.list as unknown as ProjMiniNode;
    focus(input);
    return { input, list };
  }

  test("가상 자판이 가린 만큼 빼고 자리를 잡는다", async () => {
    const env = setupProjectsDomEnv();
    try {
      const { input, list } = await makeCombo();
      // 화면 800 중 자판이 400 을 가렸다. 아래가 남아 보이지만 실제로는 위로 펼쳐야 한다.
      Object.assign(g.visualViewport as object, { height: 400, offsetTop: 0 });
      input.getBoundingClientRect = rect(300);
      input.dispatch("click");
      await settle();
      expect(list.popoverOpen).toBe(true);
      expect([list.style.top, list.style.translate, list.style.maxHeight]).toEqual(["296px", "0 -100%", "288px"]);

      // 화면이 밀려 올라가면 같은 칸도 아래로 펼칠 수 있다.
      Object.assign(g.visualViewport as object, { offsetTop: 280 });
      input.dispatch("input");
      await settle();
      expect([list.style.top, list.style.translate, list.style.maxHeight]).toEqual(["334px", "", "320px"]);
    } finally {
      env.restore();
    }
  });

  test("목록은 mousedown 만 막고, 빈 결과와 오류에는 고를 수 없는 한 줄을 띄운다", async () => {
    const env = setupProjectsDomEnv();
    try {
      const { input, list } = await makeCombo();
      expect(list.listeners.pointerdown).toBeUndefined();
      const down = keyEvent("");
      list.dispatch("mousedown", down);
      expect(down.prevented).toBe(true);

      globalThis.fetch = (async () => new Response(JSON.stringify({ dirs: [] }), { headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
      input.dispatch("input");
      await settle();
      expect([list.popoverOpen, list.children.length, list.textContent]).toEqual([true, 1, "맞는 폴더가 없습니다"]);
      input.dispatch("keydown", keyEvent("ArrowDown"));
      const enter = keyEvent("Enter");
      input.dispatch("keydown", enter);
      expect([enter.stopped, list.popoverOpen]).toEqual([false, false]);

      globalThis.fetch = (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch;
      input.dispatch("input");
      await settle();
      expect([list.popoverOpen, list.textContent]).toEqual([true, "폴더 목록을 읽지 못했습니다"]);
    } finally {
      env.restore();
    }
  });

  for (const where of ["새 마을", "설정"] as const) {
    test(`${where}: 목록에서 고르는 Enter 는 고르기만 하고, 다음 Enter 가 폼 제출 없이 추가한다`, async () => {
      const env = setupProjectsDomEnv();
      try {
        const { modal, dlg } = await openModal(env, makeRichSnapshot());
        if (where === "설정") dlg.querySelectorAll(".proj-tab").find((b) => b.textContent === "설정")!.click();
        else dlg.querySelector(".proj-new-btn")!.click();
        const input = dlg.querySelector(".combo-input")!;
        const repos = () => dlg.querySelectorAll(".proj-repo-item").length;
        const before = repos();
        focus(input);
        globalThis.fetch = (async () => new Response(JSON.stringify({ dirs: ["/tmp/other"] }), { headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
        input.dispatch("input");
        await settle();
        input.dispatch("keydown", keyEvent("ArrowDown"));
        const pick = keyEvent("Enter");
        input.dispatch("keydown", pick);
        expect([pick.prevented, input.value, repos()]).toEqual([true, "/tmp/other", before]);

        const add = keyEvent("Enter");
        input.dispatch("keydown", add);
        expect([add.prevented, input.value, repos()]).toEqual([true, "", before + 1]);
        modal.close();
      } finally {
        env.restore();
      }
    });
  }
});

describe("자동 보고 UI 와 반장 확인 대기", () => {
  for (const where of ["새 마을", "설정"] as const) {
    test(`${where}: 자동 보고를 끄면 알림 억제를 값은 둔 채 잠그고, 다시 켜면 푼다`, async () => {
      const env = setupProjectsDomEnv();
      try {
        const { modal, dlg } = await openModal(env, makeRichSnapshot());
        if (where === "설정") dlg.querySelectorAll(".proj-tab").find((b) => b.textContent === "설정")!.click();
        else dlg.querySelector(".proj-new-btn")!.click();
        const quietRow = dlg.querySelector(".proj-quiet")!;
        const quiet = quietRow.querySelector("input")!;
        const auto = dlg.querySelectorAll(".check").find((c) => c.textContent.includes("반장에게 자동 보고"))!.querySelector("input")!;
        expect(quietRow.textContent).toContain("자동 보고가 켜져 있어야 동작합니다.");
        expect([auto.checked, quiet.checked, quiet.disabled]).toEqual([true, true, false]);
        auto.checked = false;
        auto.dispatch("change");
        expect([quiet.checked, quiet.disabled]).toEqual([true, true]);
        auto.checked = true;
        auto.dispatch("change");
        expect([quiet.checked, quiet.disabled]).toEqual([true, false]);
        modal.close();
      } finally {
        env.restore();
      }
    });
  }

  test("반장이 막히면 배지·안내가 바뀌고 보내기가 잠기며, 글 칸과 적던 글은 그대로다가 풀리면 보낼 수 있다", async () => {
    const env = setupProjectsDomEnv();
    try {
      const { modal, dlg, push } = await openModal(env, makeRichSnapshot({ coordStatus: "idle" }));
      const flag = () => dlg.querySelector(".proj-flag")!.textContent;
      const coordText = () => dlg.querySelector(".proj-coord")!.textContent;
      const input = dlg.querySelector(".proj-compose-in")!;
      const send = dlg.querySelector(".proj-compose")!.querySelectorAll("button").at(-1)!;
      const prompts = () => env.fetchUrls.filter((u) => u === "/api/prompt").length;
      input.value = "적던 지시";
      expect(flag()).toBe("자동 보고·알림 억제 활성");
      expect(send.disabled).toBe(false);

      push(makeRichSnapshot({ coordStatus: "blocked" }));
      expect(flag()).toBe("자동 보고 대기 (반장 확인 대기)");
      expect(coordText()).toContain("지시를 보낼 수 없습니다");
      expect(dlg.querySelectorAll("button").some((b) => b.textContent === "질문·권한 답하기")).toBe(true);
      expect(send.disabled).toBe(true);
      input.dispatch("keydown", { key: "Enter", preventDefault() {} });
      await settle();
      expect(prompts()).toBe(0);
      expect(dlg.querySelector(".proj-compose-in")).toBe(input);
      expect(input.value).toBe("적던 지시");

      push(makeRichSnapshot({ coordStatus: "idle" }));
      expect(coordText()).not.toContain("지시를 보낼 수 없습니다");
      expect(send.disabled).toBe(false);
      send.click();
      await settle();
      expect(prompts()).toBe(1);
      expect([input.value, send.disabled]).toEqual(["", false]);

      const gone = makeRichSnapshot();
      push({ ...gone, agents: gone.agents.filter((a) => a.id !== "coord") });
      expect(flag()).toBe("자동 보고 대기 (반장 오프라인)");
      modal.close();
    } finally {
      env.restore();
    }
  });
});

describe("마을 창 요약 추출 동치성 및 타일·슬롯 제자리 갱신", () => {
  test("compactExcerpt 는 긴 문자열·앞뒤 공백·다중 개행·경계 길이에서 replace+trim+slice 와 100% 동치다", () => {
    const cases = [
      "",
      "   \n\t  ",
      "  hello\n\n\tworld  ",
      `  ${"a".repeat(139)}  b  `,
      `  ${"a".repeat(139)}   `,
      `  ${"가나다\n\r\t ".repeat(1500)}끝`,
      "first\u00a0\u00a0second\nthird",
    ];
    for (const input of cases) {
      expect(compactExcerpt(input, 140)).toBe(input.replace(/\s+/g, " ").trim().slice(0, 140));
    }
  });

  test("반장·주민의 활동·상태 갱신 시 SVG 타일을 재사용하고, 차림(model)이 바뀔 때만 교체한다", async () => {
    const env = setupProjectsDomEnv();
    try {
      const base = makeRichSnapshot({ coordStatus: "working", w1Activity: "step 1" });
      const { modal, dlg, push } = await openModal(env, base);

      const coordHead = dlg.querySelector(".proj-coord")!.querySelector(".proj-person-head")!;
      const coordTile0 = coordHead.children[0]!;
      const w1Head = dlg.querySelectorAll(".proj-worker")[0]!.querySelector(".proj-person-head")!;
      const w1Tile0 = w1Head.children[0]!;

      // 활동·상태만 바뀔 때는 반장·주민 타일 노드가 그대로 유지된다.
      push({
        ...base,
        agents: base.agents.map((a) =>
          a.id === "coord"
            ? { ...a, activity: { kind: "tool", name: "Read", text: "다른 파일 읽기", at: "2026-12-24T00:01:00Z" } }
            : a.id === "w-1"
              ? { ...a, activity: { kind: "tool", name: "Bash", text: "step 2", at: "2026-12-24T00:01:00Z" } }
              : a,
        ),
      });
      expect(coordHead.children[0]).toBe(coordTile0);
      expect(w1Head.children[0]).toBe(w1Tile0);
      expect(dlg.querySelector(".proj-coord")!.textContent).toContain("다른 파일 읽기");
      expect(dlg.querySelectorAll(".proj-worker")[0]!.textContent).toContain("step 2");

      // 차림(model → haiku)이 바뀌면 타일이 새로 교체된다.
      push({
        ...base,
        agents: base.agents.map((a) =>
          a.id === "coord" ? { ...a, model: "claude-haiku-4-5" } : a.id === "w-1" ? { ...a, model: "claude-haiku-4-5" } : a,
        ),
      });
      expect(coordHead.children[0]).not.toBe(coordTile0);
      expect(w1Head.children[0]).not.toBe(w1Tile0);

      modal.close();
    } finally {
      env.restore();
    }
  });
});
