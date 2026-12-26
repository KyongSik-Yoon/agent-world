import { describe, expect, test } from "bun:test";
import type { AgentView, ProjectSummary, WorldSnapshot } from "../shared/types.ts";
import { FullStreamTracker } from "../server/watch-stream.ts";
import { projectAttentionCount } from "./projects.ts";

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
    }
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
      const w2RowBefore = rowsBefore[1]!;

      // 3) w-1 의 activity.text 만 바뀐 새 스냅샷으로 sync()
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
      expect(rowsAfter[0]).not.toBe(w1RowBefore);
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
        subFormEl: unknown;
        coordComposeEl: unknown;
      };
      expect(internal.coordProseCache).toBeUndefined();
      expect(internal.workerRows.size).toBe(0);
      expect(internal.subFormEl).toBeUndefined();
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
