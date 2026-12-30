import { describe, expect, jest, test } from "bun:test";
import type { WorldSnapshot } from "../shared/types.ts";

class MiniNode {
  tagName: string;
  className = "";
  attrs: Record<string, string> = {};
  dataset: Record<string, string> = {};
  childNodes: Array<MiniNode | string> = [];
  parentNode: MiniNode | null = null;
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
  title = "";
  placeholder = "";
  enterKeyHint = "";
  value = "";
  scrollTop = 0;
  clientHeight = 500;
  offsetHeight = 40;
  scrollHeight = 40;
  top = 0;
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
  get parentElement(): MiniNode | null {
    return this.parentNode;
  }
  get firstChild(): MiniNode | string | null {
    return this.childNodes[0] ?? null;
  }
  get nextSibling(): MiniNode | string | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  get children(): MiniNode[] {
    return this.childNodes.filter((c): c is MiniNode => c instanceof MiniNode);
  }
  get lastElementChild(): MiniNode | undefined {
    return this.children.at(-1);
  }
  get isConnected(): boolean {
    let cur: MiniNode | null = this;
    while (cur) {
      if (cur.tagName === "BODY") return true;
      cur = cur.parentNode;
    }
    return false;
  }
  hasChildNodes(): boolean {
    return this.childNodes.length > 0;
  }
  get nextElementSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const kids = this.parentNode.children;
    const idx = kids.indexOf(this);
    return idx >= 0 && idx + 1 < kids.length ? kids[idx + 1]! : null;
  }
  hasAttribute(k: string): boolean {
    return k in this.attrs;
  }
  getAttribute(k: string): string | null {
    return this.attrs[k] ?? null;
  }
  setAttribute(k: string, v: string): void {
    this.attrs[k] = v;
    if (k === "hidden") this.hidden = true;
    if (k.startsWith("data-")) {
      const prop = k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
      this.dataset[prop] = v;
    }
  }
  toggleAttribute(k: string, force?: boolean): boolean {
    const on = force ?? !(k in this.attrs);
    if (on) this.attrs[k] = "";
    else delete this.attrs[k];
    return on;
  }
  append(...nodes: Array<MiniNode | string>): void {
    for (const n of nodes) {
      if (n instanceof MiniNode) {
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
  appendChild<T extends MiniNode | string>(node: T): T {
    this.append(node);
    return node;
  }
  insertBefore<T extends MiniNode | string>(node: T, ref: MiniNode | string | null): T {
    if (node instanceof MiniNode) {
      node.remove();
      node.parentNode = this;
    }
    const idx = ref ? this.childNodes.indexOf(ref) : -1;
    if (idx >= 0) this.childNodes.splice(idx, 0, node);
    else this.childNodes.push(node);
    return node;
  }
  replaceChildren(...nodes: Array<MiniNode | string>): void {
    for (const c of this.childNodes) if (c instanceof MiniNode) c.parentNode = null;
    this.childNodes = [];
    this.append(...nodes);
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
  dispatch(type: string, event: unknown = {}): void {
    for (const fn of this.listeners[type] ?? []) fn(event);
  }
  dispatchEvent(event: { type: string }): boolean {
    this.dispatch(event.type, event);
    return true;
  }
  contains(node: unknown): boolean {
    if (node === this) return true;
    return this.childNodes.some((c) => c instanceof MiniNode && c.contains(node));
  }
  querySelectorAll(sel: string): MiniNode[] {
    const out: MiniNode[] = [];
    const cls = sel.startsWith(".") ? sel.slice(1) : "";
    const walk = (node: MiniNode): void => {
      for (const c of node.children) {
        if ((cls && c.classList.contains(cls)) || (!cls && c.tagName === sel.toUpperCase())) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel: string): MiniNode | null {
    const cls = sel.startsWith(".") ? sel.slice(1) : "";
    for (const c of this.childNodes) {
      if (!(c instanceof MiniNode)) continue;
      if ((cls && c.classList.contains(cls)) || (!cls && c.tagName === sel.toUpperCase())) return c;
      const hit = c.querySelector(sel);
      if (hit) return hit;
    }
    return null;
  }
  getBoundingClientRect(): { top: number; bottom: number; left: number; right: number; width: number; height: number } {
    return { top: this.top, bottom: this.top + this.offsetHeight, left: 0, right: 400, width: 400, height: this.offsetHeight };
  }
  focus(): void {}
  blur(): void {}
  showModal(): void {}
  close(): void {
    this.dispatch("close");
  }
  cloneNode(deep = false): MiniNode {
    const copy = new MiniNode(this.tagName);
    copy.className = this.className;
    copy.attrs = { ...this.attrs };
    copy.dataset = { ...this.dataset };
    if (deep) {
      for (const c of this.childNodes) {
        copy.append(c instanceof MiniNode ? c.cloneNode(true) : c);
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

function linearFindPinned(
  children: ArrayLike<{ dataset?: { k?: string }; getBoundingClientRect: () => { top: number } }>,
  viewTop: number,
  viewBottom: number,
): { key: string; top: number } | null | undefined {
  for (let i = 0; i < children.length; i += 1) {
    const row = children[i]!;
    const k = row.dataset?.k;
    if (!k) continue;
    const top = row.getBoundingClientRect().top;
    if (top >= viewTop) return top < viewBottom ? { key: k, top } : null;
  }
  return undefined;
}

describe("findPinnedLogRow 이진 탐색 동치성 및 복잡도", () => {
  test("빈 목록·경계 조건·보조 요소(spacer·log-detail)·500개 행에서 선형 스캔과 100% 동치이며 O(log N) 호출을 유지한다", async () => {
    const g = globalThis as Record<string, unknown>;
    const prevMM = g.matchMedia;
    g.matchMedia = () => ({ matches: false, addEventListener: () => {} });
    try {
      const { findPinnedLogRow } = await import("./detail.ts");

      // 1) 빈 목록
      expect(findPinnedLogRow([], 100, 500)).toBeUndefined();

      // 2) topSpacer + 500개 <li> + 중간 li.log-detail(data-k 없음) + botSpacer
      let rectReads = 0;
      const makeRow = (top: number, k?: string) =>
        ({
          dataset: k ? { k } : {},
          getBoundingClientRect: () => {
            rectReads += 1;
            return { top };
          },
        }) as unknown as Element;

      const list: Element[] = [makeRow(-200)]; // topSpacer
      let y = -100;
      for (let i = 0; i < 500; i += 1) {
        list.push(makeRow(y, `log:row-${i}`));
        y += 28;
        if (i === 250) {
          list.push(makeRow(y)); // li.log-detail (data-k 없음)
          y += 180;
        }
      }
      list.push(makeRow(y)); // botSpacer

      const cases: Array<[number, number]> = [
        [-500, -400], // 첫 요소가 이미 viewBottom 아래 → null
        [-500, 0], // 첫 요소가 바로 잡힘
        [-100, 300], // 정확히 첫 행 top 과 일치
        [0, 400], // 중간
        [250 * 28 - 100 + 28, 250 * 28 + 500], // li.log-detail 의 top 에 딱 걸림 → 다음 data-k 행 선택
        [y - 28, y + 100], // 마지막 행
        [y, y + 100], // botSpacer 만 위/안 → undefined
        [y + 500, y + 900], // 마지막 요소까지 viewTop 위 → undefined
      ];

      for (const [vt, vb] of cases) {
        rectReads = 0;
        const got = findPinnedLogRow(list, vt, vb);
        expect(rectReads).toBeLessThanOrEqual(14);
        const want = linearFindPinned(list as unknown as ArrayLike<{ dataset?: { k?: string }; getBoundingClientRect: () => { top: number } }>, vt, vb);
        expect(got).toEqual(want);
      }
    } finally {
      g.matchMedia = prevMM;
    }
  });
});

describe("DetailPanel capInput · 닫기 정리 · 초안 디바운스", () => {
  function setupDetailEnv() {
    const g = globalThis as Record<string, unknown>;
    const prev = {
      document: g.document,
      window: g.window,
      localStorage: g.localStorage,
      fetch: g.fetch,
      location: g.location,
      ResizeObserver: g.ResizeObserver,
      IntersectionObserver: g.IntersectionObserver,
      matchMedia: g.matchMedia,
      getComputedStyle: g.getComputedStyle,
      addEventListener: g.addEventListener,
      requestAnimationFrame: g.requestAnimationFrame,
      cancelAnimationFrame: g.cancelAnimationFrame,
      HTMLElement: g.HTMLElement,
      HTMLButtonElement: g.HTMLButtonElement,
    };

    const store = new Map<string, string>();
    let setItemCalls = 0;
    const body = new MiniNode("body");
    const docListeners: Record<string, Array<(e?: unknown) => void>> = {};
    const winListeners: Record<string, Array<(e?: unknown) => void>> = {};

    g.HTMLElement = MiniNode;
    g.HTMLButtonElement = MiniNode;
    const docObj = {
      documentElement: { lang: "ko", style: { setProperty: () => {} }, classList: { toggle: () => false } },
      head: new MiniNode("head"),
      body,
      hidden: false,
      visibilityState: "visible",
      activeElement: null,
      createElement: (tag: string) => new MiniNode(tag),
      createElementNS: (_ns: string, tag: string) => new MiniNode(tag),
      createDocumentFragment: () => new MiniNode("#fragment"),
      createTextNode: (text: string) => text,
      addEventListener: (t: string, fn: (e?: unknown) => void) => {
        (docListeners[t] ??= []).push(fn);
      },
      removeEventListener: (t: string, fn: (e?: unknown) => void) => {
        docListeners[t] = (docListeners[t] ?? []).filter((x) => x !== fn);
      },
      querySelector: () => null,
      hasFocus: () => true,
    };
    g.document = docObj;
    g.window = {
      getSelection: () => null,
      addEventListener: (t: string, fn: (e?: unknown) => void) => {
        (winListeners[t] ??= []).push(fn);
      },
      removeEventListener: () => {},
    };
    g.addEventListener = (t: string, fn: (e?: unknown) => void) => {
      (winListeners[t] ??= []).push(fn);
    };
    g.localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        setItemCalls += 1;
        store.set(k, v);
      },
      removeItem: (k: string) => store.delete(k),
    };
    g.location = { hash: "", pathname: "/", search: "", reload: () => {} };
    g.ResizeObserver = class {
      observe(): void {}
      disconnect(): void {}
    };
    g.IntersectionObserver = class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    };
    g.matchMedia = () => ({ matches: false, addEventListener: () => {} });
    g.getComputedStyle = () => ({ paddingTop: "10px", paddingBottom: "10px", lineHeight: "20px" });
    g.requestAnimationFrame = () => 1;
    g.cancelAnimationFrame = () => {};
    g.fetch = (async (input: unknown) => {
      const url = String(input);
      const bodyData = url.startsWith("/api/skills") ? { skills: [] } : { ok: true, id: "file-1" };
      return new Response(JSON.stringify(bodyData), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;

    return {
      body,
      store,
      get setItemCalls() {
        return setItemCalls;
      },
      resetSetCalls() {
        setItemCalls = 0;
      },
      emitWindow(type: string) {
        for (const fn of winListeners[type] ?? []) fn();
      },
      emitVisibility(hidden: boolean) {
        docObj.hidden = hidden;
        docObj.visibilityState = hidden ? "hidden" : "visible";
        for (const fn of docListeners.visibilitychange ?? []) fn();
      },
      restore() {
        g.document = prev.document;
        g.window = prev.window;
        g.localStorage = prev.localStorage;
        g.fetch = prev.fetch;
        g.location = prev.location;
        g.ResizeObserver = prev.ResizeObserver;
        g.IntersectionObserver = prev.IntersectionObserver;
        g.matchMedia = prev.matchMedia;
        g.getComputedStyle = prev.getComputedStyle;
        g.addEventListener = prev.addEventListener;
        g.requestAnimationFrame = prev.requestAnimationFrame;
        g.cancelAnimationFrame = prev.cancelAnimationFrame;
        g.HTMLElement = prev.HTMLElement;
        g.HTMLButtonElement = prev.HTMLButtonElement;
      },
    };
  }

  function makeSnapshot(): WorldSnapshot {
    return {
      control: true,
      agents: [
        {
          id: "a1",
          paneId: "p1",
          workspaceId: "w1",
          workspaceLabel: "repo",
          workspaceNumber: 1,
          title: "에이전트 1",
          vendor: "claude",
          status: "working",
          cwd: "/tmp/repo",
          lastPrompt: "지시 1",
          lastReply: "응답 1",
          recent: [],
          hasLog: false,
        },
        {
          id: "a2",
          paneId: "p2",
          workspaceId: "w1",
          workspaceLabel: "repo",
          workspaceNumber: 1,
          title: "에이전트 2",
          vendor: "claude",
          status: "idle",
          cwd: "/tmp/repo",
          lastPrompt: "",
          lastReply: "",
          recent: [],
          hasLog: false,
        },
      ],
      panes: [],
      tabs: [],
      workspaces: [],
    } as unknown as WorldSnapshot;
  }

  test("capInput 은 maxHeight 가 바뀌면 fitCompose(input, true) 를 호출해 높이를 다시 맞춘다", async () => {
    const env = setupDetailEnv();
    try {
      const { DetailPanel } = await import("./detail.ts");
      const root = new MiniNode("aside");
      env.body.append(root);
      const panel = new DetailPanel(root as unknown as HTMLElement, { act: () => {}, toast: () => {} });
      panel.render(makeSnapshot(), "a1");

      const internal = panel as unknown as {
        input: MiniNode;
        head: MiniNode;
        dock: MiniNode;
        capInput: () => void;
      };
      // 모바일 키보드가 올라와 창 높이가 200px 로 줄어든 상태
      root.clientHeight = 200;
      internal.head.offsetHeight = 40;
      internal.dock.offsetHeight = 100;
      internal.input.offsetHeight = 40;
      internal.input.value = "줄1\n줄2\n줄3";
      internal.input.scrollHeight = 140;
      internal.input.clientHeight = 80;
      internal.capInput();
      expect(internal.input.style.maxHeight).toBe("80px");
      expect(internal.input.style.height).toBe("100px");

      // 키보드가 닫혀 창 높이가 600px 로 커지면 maxHeight 가 220px 로 바뀌고 fitCompose 로 높이를 재측정한다.
      root.clientHeight = 600;
      internal.input.scrollHeight = 160;
      internal.input.clientHeight = 140;
      internal.input.offsetHeight = 142;
      internal.dock.offsetHeight = 202;
      internal.capInput();
      expect(internal.input.style.maxHeight).toBe("220px");
      expect(internal.input.style.height).toBe("162px");
    } finally {
      env.restore();
    }
  });

  test("selectedId === null 닫기 시 headTile 로고 비활성화, headKey/headTile/sectionOf 초기화, body DOM 정리가 수행된다", async () => {
    const env = setupDetailEnv();
    try {
      const { DetailPanel } = await import("./detail.ts");
      const root = new MiniNode("aside");
      env.body.append(root);
      const panel = new DetailPanel(root as unknown as HTMLElement, { act: () => {}, toast: () => {} });
      const snap = makeSnapshot();
      panel.render(snap, "a1");

      const internal = panel as unknown as {
        headKey: string;
        headTile: MiniNode | undefined;
        body: MiniNode;
        sectionOf: { prompt?: unknown; reply?: unknown };
      };
      const tileBefore = internal.headTile!;
      expect(internal.headKey).not.toBe("");
      expect(tileBefore).toBeDefined();
      expect(internal.body.hasChildNodes()).toBe(true);
      expect(internal.sectionOf.reply).toBeDefined();

      // 닫기(selectedId === null)
      panel.render(snap, null);
      expect(root.hidden).toBe(true);
      expect(internal.headKey).toBe("");
      expect(internal.headTile).toBeUndefined();
      expect(tileBefore.hasAttribute("data-active")).toBe(false);
      expect(internal.body.hasChildNodes()).toBe(false);
      expect(internal.sectionOf.prompt).toBeUndefined();
      expect(internal.sectionOf.reply).toBeUndefined();
    } finally {
      env.restore();
    }
  });

  const all = (root: MiniNode, hit: (el: MiniNode) => boolean): MiniNode[] => root.children.flatMap((c) => [...(hit(c) ? [c] : []), ...all(c, hit)]);
  const byClass = (root: MiniNode, cls: string) => all(root, (el) => el.classList.contains(cls));
  const byTag = (root: MiniNode, tag: string) => all(root, (el) => el.tagName === tag);

  /** 제보된 지시: 응답의 18째 줄에 단 댓글. */
  async function quotedPrompt(kind: "reply" | "activity"): Promise<string> {
    const { composeNotes } = await import("./plan-text.ts");
    const reply = [...Array.from({ length: 17 }, (_, i) => `줄 ${i + 1}`), "`isBusy` 는 **GitLab 이슈로 등록** 하고 *나중에* [!1400](https://gitlab.example.com/farm/barn/-/merge_requests/1400) 과 `!1401`, `src/a.ts` 에서"].join("\n");
    return composeNotes(kind, "", reply, [{ from: 18, to: 18, body: "**지금** 하자" }], "MR !1402 도 확인");
  }

  function expectQuoted(box: MiniNode): void {
    expect(byClass(box, "cite-at").map((el) => el.textContent)).toEqual(["L18"]);
    const quote = byClass(box, "cite-body")[0]!;
    expect(quote.textContent).toStartWith("isBusy 는 GitLab 이슈로 등록 하고 나중에 !1400 과 !1401");
    expect(byTag(quote, "B").map((el) => el.textContent)).toEqual(["GitLab 이슈로 등록"]);
    expect(byTag(quote, "I").map((el) => el.textContent)).toEqual(["나중에"]);
    expect(byTag(quote, "CODE").map((el) => el.textContent)).toEqual(["isBusy", "!1401", "src/a.ts"]);
    expect(byTag(box, "PRE")).toEqual([]);
    expect(all(box, (el) => "data-mr-open" in el.attrs).map((el) => el.attrs["data-mr-open"])).toEqual(["1400", "1401", "1402"]);
    // 누른 링크가 어느 주민의 것인지 이 표식으로 찾는다. 파일 단추는 마지막 응답에만 둔다.
    expect(box.dataset.fileAgent).toBe("a1");
    expect(byClass(box, "file-ref")).toEqual([]);
  }

  /** 불러 본 주소와 복사한 글을 모은다. */
  function watch(activityText = "") {
    const g = globalThis as Record<string, unknown>;
    const prevNav = g.navigator;
    const urls: string[] = [];
    const copied: string[] = [];
    g.navigator = { clipboard: { writeText: async (text: string) => void copied.push(text) } };
    const next = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      urls.push(String(input));
      return String(input).startsWith("/api/activity?") ? Response.json({ text: activityText }) : next(input as string, init);
    }) as unknown as typeof fetch;
    return { urls, copied, restore: () => void (g.navigator = prevNav) };
  }

  const repo = { forge: "gitlab", host: "gitlab.example.com", path: "farm/barn" } as const;

  test("마지막 지시의 줄 댓글 인용은 응답처럼 꾸며 그리고, 파일을 묻지 않은 채 MR 만 잇고, 복사는 원문이다", async () => {
    const env = setupDetailEnv();
    const seen = watch();
    try {
      const { DetailPanel } = await import("./detail.ts");
      const root = new MiniNode("aside");
      env.body.append(root);
      const panel = new DetailPanel(root as unknown as HTMLElement, { act: () => {}, toast: () => {} });
      const prompt = await quotedPrompt("reply");
      const snap = (patch: object): WorldSnapshot => {
        const s = makeSnapshot();
        s.agents = [{ ...s.agents[0]!, status: "done", lastPrompt: prompt, lastReply: "", lastReplyTruncated: true, ...patch }];
        return s;
      };
      const section = () => (panel as unknown as { sectionOf: { prompt?: { el: MiniNode } } }).sectionOf.prompt!.el;
      panel.render(snap({ repo }), "a1");
      const first = section();
      expectQuoted(byClass(first, "prose")[0]!);
      await Bun.sleep(5);
      expect(seen.urls.filter((u) => /reply|file/.test(u))).toEqual([]);

      // 같은 지시면 스냅샷이 새로 와도 다시 그리지 않는다. 저장소를 뒤늦게 알거나 잃었을 때만 다시 그린다.
      panel.render(snap({ repo: { ...repo }, status: "working" }), "a1");
      expect(section()).toBe(first);
      byTag(first, "BUTTON").find((b) => b.textContent.includes("복사"))!.dispatch("click");
      expect(seen.copied).toEqual([prompt]);
      panel.render(snap({}), "a1");
      expect(section()).not.toBe(first);
      expect(all(section(), (el) => "data-mr-open" in el.attrs)).toEqual([]);
    } finally {
      seen.restore();
      env.restore();
    }
  });

  test("활동 로그에서 펼친 지시도 같은 모양이고, 응답은 MR 만 잇고, 한 번만 그린다", async () => {
    const env = setupDetailEnv();
    const prompt = await quotedPrompt("activity");
    const seen = watch(prompt);
    try {
      const { DetailPanel } = await import("./detail.ts");
      const root = new MiniNode("aside");
      env.body.append(root);
      const panel = new DetailPanel(root as unknown as HTMLElement, { act: () => {}, toast: () => {} });
      const snap = makeSnapshot();
      const items = [
        { kind: "user", at: "2026-12-28T00:00:00Z", text: "Comments on lines" },
        { kind: "text", at: "2026-12-28T00:00:01Z", text: "응답" },
      ];
      snap.agents = [{ ...snap.agents[0]!, repo, recent: items } as unknown as WorldSnapshot["agents"][number]];
      panel.render(snap, "a1");
      const log = (panel as unknown as { activityLog: { toggleLog(id: string, item: object, n: number): void; logDetail(id: string, item: object, n: number): MiniNode } }).activityLog;
      log.toggleLog("a1", items[0]!, 0);
      await Bun.sleep(5);
      const detail = log.logDetail("a1", items[0]!, 0);
      expectQuoted(byClass(detail, "prose")[0]!);
      expect(log.logDetail("a1", items[0]!, 0)).toBe(detail);
      byTag(detail, "BUTTON").find((b) => b.textContent.includes("복사"))!.dispatch("click");
      expect(seen.copied).toEqual([prompt]);

      // 에이전트가 쓴 글에는 줄 댓글을 풀지 않는다. MR 은 잇는다.
      log.toggleLog("a1", items[1]!, 0);
      await Bun.sleep(5);
      const said = log.logDetail("a1", items[1]!, 0);
      expect(byClass(said, "cite")).toEqual([]);
      expect(all(said, (el) => "data-mr-open" in el.attrs).map((el) => el.attrs["data-mr-open"])).toEqual(["1402"]);
      expect(seen.urls.filter((u) => /reply|file/.test(u))).toEqual([]);
    } finally {
      seen.restore();
      env.restore();
    }
  });

  test("input 초안 저장은 300ms 디바운스되고 blur·세션 전환·submit·pagehide 시 즉시 동기 플러시된다", async () => {
    jest.useFakeTimers();
    const env = setupDetailEnv();
    try {
      const { DetailPanel } = await import("./detail.ts");
      const { COMPOSE_DRAFTS_KEY } = await import("./draft.ts");
      const root = new MiniNode("aside");
      env.body.append(root);
      const panel = new DetailPanel(root as unknown as HTMLElement, { act: () => {}, toast: () => {} });
      const snap = makeSnapshot();
      panel.render(snap, "a1");

      const internal = panel as unknown as {
        input: MiniNode;
        submit: () => Promise<void>;
      };
      env.resetSetCalls();

      // 1) 연속 input 은 즉시 storage 에 쓰지 않고 300ms 뒤 1회만 쓴다.
      internal.input.value = "안";
      internal.input.dispatch("input");
      internal.input.value = "안녕";
      internal.input.dispatch("input");
      expect(env.setItemCalls).toBe(0);

      jest.advanceTimersByTime(300);
      expect(env.setItemCalls).toBe(1);
      expect(JSON.parse(env.store.get(COMPOSE_DRAFTS_KEY)!).p1.text).toBe("안녕");

      // 2) blur 시 대기 타이머를 취소하고 즉시 동기 플러시한다.
      env.resetSetCalls();
      internal.input.value = "안녕 블러";
      internal.input.dispatch("input");
      expect(env.setItemCalls).toBe(0);
      internal.input.dispatch("blur");
      expect(env.setItemCalls).toBe(1);
      expect(JSON.parse(env.store.get(COMPOSE_DRAFTS_KEY)!).p1.text).toBe("안녕 블러");
      // 타이머는 취소되었으므로 300ms 후 추가 쓰기 없음
      jest.advanceTimersByTime(300);
      expect(env.setItemCalls).toBe(1);

      // 3) 세션 전환(a1 -> a2) 시 대기 중이던 a1 초안을 즉시 저장하고 a2 로 전환한다.
      env.resetSetCalls();
      internal.input.value = "전환 전 초안";
      internal.input.dispatch("input");
      expect(env.setItemCalls).toBe(0);
      panel.render(snap, "a2");
      expect(env.setItemCalls).toBe(1);
      expect(JSON.parse(env.store.get(COMPOSE_DRAFTS_KEY)!).p1.text).toBe("전환 전 초안");
      jest.advanceTimersByTime(300);
      expect(env.setItemCalls).toBe(1);

      // 4) pagehide 시 a2 의 대기 초안을 즉시 동기 플러시한다.
      env.resetSetCalls();
      internal.input.value = "페이지 종료 전 초안";
      internal.input.dispatch("input");
      expect(env.setItemCalls).toBe(0);
      env.emitWindow("pagehide");
      expect(env.setItemCalls).toBe(1);
      expect(JSON.parse(env.store.get(COMPOSE_DRAFTS_KEY)!).p2.text).toBe("페이지 종료 전 초안");
      jest.advanceTimersByTime(300);
      expect(env.setItemCalls).toBe(1);

      // 5) submit 시 대기 초안을 플러시하고 전송 성공 후 보낸 글이 초안에서 정리된다.
      internal.input.value = "보낼 메시지";
      internal.input.dispatch("input");
      await internal.submit();
      const savedAfterSubmit = env.store.get(COMPOSE_DRAFTS_KEY);
      const parsed = savedAfterSubmit ? (JSON.parse(savedAfterSubmit) as Record<string, { text: string }>) : {};
      expect(parsed.p2).toBeUndefined();
      // 잔여 타이머가 전송 후 다시 쓰지 않는다.
      jest.advanceTimersByTime(300);
      const savedLater = env.store.get(COMPOSE_DRAFTS_KEY);
      const parsedLater = savedLater ? (JSON.parse(savedLater) as Record<string, { text: string }>) : {};
      expect(parsedLater.p2).toBeUndefined();
    } finally {
      jest.useRealTimers();
      env.restore();
    }
  });

  test("상태 창 닫기 및 setDock(null) 시 초안·첨부는 주민별로 보관되고 표시 DOM·확대 모달·알림·skills 가 정리되며 재오픈 시 복원되고 pane 소멸 시 URL 이 해제된다", async () => {
    const env = setupDetailEnv();
    const prevCreate = URL.createObjectURL;
    const prevRevoke = URL.revokeObjectURL;
    let urlSeq = 0;
    const revoked: string[] = [];
    URL.createObjectURL = () => `blob:shot-${++urlSeq}`;
    URL.revokeObjectURL = (url: string) => {
      revoked.push(url);
    };
    try {
      const { DetailPanel } = await import("./detail.ts");
      const { COMPOSE_DRAFTS_KEY } = await import("./draft.ts");
      const root = new MiniNode("aside");
      env.body.append(root);
      const panel = new DetailPanel(root as unknown as HTMLElement, { act: () => {}, toast: () => {} });
      const snap = makeSnapshot();
      panel.render(snap, "a1");

      const internal = panel as unknown as {
        input: MiniNode;
        note: MiniNode;
        shotsEl: MiniNode;
        shots: Array<{ id?: string; url?: string; el: MiniNode }>;
        shotDlg: { dlg: MiniNode; url: string } | null;
        skills: { isOpen: boolean; agent: string | null };
        attach: (files: File[]) => boolean;
        openShotPreview: (url: string) => void;
        setNote: (text: string, tone: "" | "err" | "wait") => void;
      };

      // 1) a1 에서 슬래시 입력(초안+스킬 팝업), 안내 문구, 첨부 이미지 + 확대 모달 준비
      internal.input.value = "/te";
      internal.input.dispatch("input");
      expect(internal.skills.isOpen).toBe(true);
      expect(internal.skills.agent).toBe("a1");

      internal.setNote("임시 오류", "err");
      expect(internal.note.hidden).toBe(false);

      const img1 = new File([new Uint8Array([1, 2, 3])], "a.png", { type: "image/png" });
      expect(internal.attach([img1])).toBe(true);
      expect(internal.shots.length).toBe(1);
      const url1 = internal.shots[0]!.url!;
      internal.openShotPreview(url1);
      expect(internal.shotDlg).not.toBeNull();

      // 2) 상태 창 닫기(selectedId === null) -> 초안 저장 + 표시 영역·확대 모달·note·skills 정리(첨부는 p1 용으로 보관 유지)
      panel.render(snap, null);
      expect(JSON.parse(env.store.get(COMPOSE_DRAFTS_KEY)!).p1.text).toBe("/te");
      expect(internal.input.value).toBe("");
      expect(internal.shots.length).toBe(0);
      expect(internal.shotsEl.hidden).toBe(true);
      expect(internal.shotDlg).toBeNull();
      expect(revoked).toEqual([]);
      expect(internal.note.textContent).toBe("");
      expect(internal.note.hidden).toBe(true);
      expect(internal.skills.isOpen).toBe(false);
      expect(internal.skills.agent).toBeNull();

      // 3) a1 재오픈 시 저장된 초안과 첨부가 함께 복원된다.
      panel.render(snap, "a1");
      expect(internal.input.value).toBe("/te");
      expect(internal.skills.agent).toBe("a1");
      expect(internal.shots.length).toBe(1);
      expect(internal.shots[0]!.url).toBe(url1);
      expect(internal.shotsEl.hidden).toBe(false);

      // 4) 읽기 전용 전환(setDock(null) 경로)에서도 표시 DOM·확대 모달·note·skills 가 정리되고 제어 복귀 시 복원된다.
      internal.input.value = "/ro";
      internal.input.dispatch("input");
      expect(internal.skills.isOpen).toBe(true);
      internal.setNote("읽기 전용 전 오류", "err");
      internal.openShotPreview(url1);
      expect(internal.shotDlg).not.toBeNull();

      panel.render({ ...snap, control: false }, "a1", true);
      expect(JSON.parse(env.store.get(COMPOSE_DRAFTS_KEY)!).p1.text).toBe("/ro");
      expect(internal.input.value).toBe("");
      expect(internal.shots.length).toBe(0);
      expect(internal.shotsEl.hidden).toBe(true);
      expect(internal.shotDlg).toBeNull();
      expect(internal.note.textContent).toBe("");
      expect(internal.note.hidden).toBe(true);
      expect(internal.skills.isOpen).toBe(false);
      expect(internal.skills.agent).toBeNull();

      // 제어 복귀 후 a1 의 pane 이 스냅샷에서 사라지면 보관 첨부가 프루닝되고 Object URL 이 해제된다.
      panel.render(snap, "a1", true);
      expect(internal.input.value).toBe("/ro");
      expect(internal.shots.length).toBe(1);

      panel.render({ ...snap, agents: [snap.agents[1]!] }, "a2", true);
      expect(revoked).toContain(url1);
    } finally {
      URL.createObjectURL = prevCreate;
      URL.revokeObjectURL = prevRevoke;
      env.restore();
    }
  });

  test("대상 전환(!sameTarget) 및 패널 닫힘(selectedId === null) 시 projectCache 가 초기화되어 Detached DOM 이 남지 않는다", async () => {
    const env = setupDetailEnv();
    try {
      const { DetailPanel } = await import("./detail.ts");
      const root = new MiniNode("aside");
      env.body.append(root);
      const panel = new DetailPanel(root as unknown as HTMLElement, { act: () => {}, toast: () => {} });
      const snap: WorldSnapshot = {
        ...makeSnapshot(),
        projects: [
          {
            id: "p-1",
            name: "결제 개편",
            repos: [{ path: "/tmp/repo" }],
            coordinatorPaneId: "a1",
            members: [{ paneId: "a2", joinedAt: 1 }],
            autoReport: true,
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      };

      const internal = panel as unknown as {
        projectCache: { sig: string; el: unknown } | undefined;
      };

      panel.render(snap, "a1");
      expect(internal.projectCache).toBeDefined();
      const cachedA1 = internal.projectCache;

      // 대상 전환(a1 -> a2): 이전 a1 캐시가 초기화되고 a2 용 새 캐시로 교체된다.
      panel.render(snap, "a2");
      expect(internal.projectCache).toBeDefined();
      expect(internal.projectCache).not.toBe(cachedA1);

      // 패널 닫힘(selectedId === null): projectCache 가 undefined 로 비워진다.
      panel.render(snap, null);
      expect(internal.projectCache).toBeUndefined();
    } finally {
      env.restore();
    }
  });

  /** a1 에게 보낸 지시의 응답을 붙들어 두는 상태 창. release 로 성공·실패를 정한다. */
  async function setupSending(env: ReturnType<typeof setupDetailEnv>) {
    const replies: Array<(res: Response) => void> = [];
    const base = globalThis.fetch;
    globalThis.fetch = ((input: unknown, init?: RequestInit) =>
      String(input).startsWith("/api/prompt") ? new Promise<Response>((r) => replies.push(r)) : base(input as string, init)) as unknown as typeof fetch;
    const { DetailPanel } = await import("./detail.ts");
    const root = new MiniNode("aside");
    env.body.append(root);
    const toasts: Array<{ title: string; text: string; onClick?: () => void }> = [];
    const acts: unknown[] = [];
    const panel = new DetailPanel(root as unknown as HTMLElement, {
      act: (action) => acts.push(action),
      toast: (title, text, _color, onClick) => toasts.push({ title, text, onClick }),
    });
    const internal = panel as unknown as { input: MiniNode; note: MiniNode; sendBtn: MiniNode; sent: Map<string, unknown>; submit: () => Promise<void> };
    const json = (body: unknown, status: number): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    return {
      panel,
      internal,
      toasts,
      acts,
      ok: () => replies.shift()!(json({ ok: true }, 200)),
      fail: () => replies.shift()!(json({ error: "herdr 가 응답하지 않습니다" }, 502)),
    };
  }

  test("보내는 중에 다른 주민으로 옮긴 뒤 실패하면 지금 칸은 그대로 두고, 누르면 그 주민으로 가는 알림을 띄운다", async () => {
    const env = setupDetailEnv();
    try {
      const { panel, internal, toasts, acts, fail } = await setupSending(env);
      const snap = makeSnapshot();
      panel.render(snap, "a1");
      internal.input.value = "a1 에게 보낼 글";
      const done = internal.submit();
      panel.render(snap, "a2");
      internal.input.value = "a2 에 쓰던 글";
      fail();
      await done;

      expect(internal.note.hidden).toBe(true);
      expect(internal.note.textContent).toBe("");
      expect(internal.input.value).toBe("a2 에 쓰던 글");
      expect(toasts.length).toBe(1);
      expect(toasts[0]!.title).toContain("에이전트 1");
      expect(toasts[0]!.text).toContain("herdr 가 응답하지 않습니다");
      toasts[0]!.onClick!();
      expect(acts).toEqual([{ type: "select", id: "a1" }]);
      // 보내지 못한 글은 그 주민의 초안에 남아 있다.
      panel.render(snap, "a1");
      expect(internal.input.value).toBe("a1 에게 보낼 글");
    } finally {
      env.restore();
    }
  });

  test("같은 주민을 보고 있을 때 실패하면 입력창 아래에 적고 알림은 띄우지 않는다", async () => {
    const env = setupDetailEnv();
    try {
      const { panel, internal, toasts, fail } = await setupSending(env);
      panel.render(makeSnapshot(), "a1");
      internal.input.value = "보낼 글";
      const done = internal.submit();
      fail();
      await done;
      expect(internal.note.hidden).toBe(false);
      expect(internal.note.textContent).toContain("herdr 가 응답하지 않습니다");
      expect(internal.note.dataset.tone).toBe("err");
      expect(internal.input.value).toBe("보낼 글");
      expect(toasts).toEqual([]);
    } finally {
      env.restore();
    }
  });

  test("보내는 동안 단추는 '보내는 중…'으로 잠기고 끝나면 돌아온다. 다른 주민의 단추는 잠기지 않는다", async () => {
    const env = setupDetailEnv();
    try {
      const { panel, internal, ok, fail } = await setupSending(env);
      const snap = makeSnapshot();
      panel.render(snap, "a1");
      const label = (): [string, boolean] => [internal.sendBtn.textContent, internal.sendBtn.disabled];
      expect(label()).toEqual(["보내기", false]);
      for (const end of [ok, fail]) {
        internal.input.value = "지시";
        const done = internal.submit();
        expect(label()).toEqual(["보내는 중…", true]);
        panel.render(snap, "a2");
        expect(label()).toEqual(["보내기", false]);
        panel.render(snap, "a1");
        expect(label()).toEqual(["보내는 중…", true]);
        end();
        await done;
        expect(label()).toEqual(["보내기", false]);
      }
    } finally {
      env.restore();
    }
  });

  test("다른 주민으로 옮겨도 받은 흔적을 이어서 살핀다: 12초가 지나면 한 번 알리고, 돌아오면 적어 두고, 받으면 지운다", async () => {
    const env = setupDetailEnv();
    const realNow = Date.now;
    try {
      const { panel, internal, toasts, ok } = await setupSending(env);
      const make = (lastPrompt: string): WorldSnapshot => {
        const s = makeSnapshot();
        Object.assign(s.agents[0]!, { hasLog: true, lastPrompt });
        return s;
      };
      panel.render(make("지시 1"), "a1");
      internal.input.value = "새 지시";
      const done = internal.submit();
      ok();
      await done;
      panel.render(make("지시 1"), "a2");
      expect(internal.sent.has("p1")).toBe(true);
      expect(toasts).toEqual([]);

      Date.now = () => realNow() + 13_000;
      panel.render(make("지시 1"), "a2");
      panel.render(make("지시 1"), "a2");
      expect(toasts.map((x) => x.title)).toEqual(["에이전트 1"]);
      expect(toasts[0]!.text).toContain("아직 받은 흔적이 없습니다");
      expect(internal.note.hidden).toBe(true);

      panel.render(make("지시 1"), "a1");
      expect(internal.note.textContent).toContain("아직 받은 흔적이 없습니다");

      panel.render(make("지시 1"), "a2");
      panel.render(make("새 지시"), "a2");
      expect(toasts.at(-1)).toMatchObject({ title: "에이전트가 받았습니다", text: "에이전트 1" });
      expect(internal.sent.size).toBe(0);
    } finally {
      Date.now = realNow;
      env.restore();
    }
  });

  test("받은 흔적이 없다는 경고가 이미 떠 있으면 스냅샷이 더 와도 DOM 을 다시 쓰지 않는다", async () => {
    const env = setupDetailEnv();
    const realNow = Date.now;
    try {
      const { panel, internal } = await setupSending(env);
      const snap = makeSnapshot();
      Object.assign(snap.agents[0]!, { hasLog: true, lastPrompt: "지시 1" });
      panel.render(snap, "a1");
      panel.trackSent("p1", "새 지시", snap.agents[0]);
      Date.now = () => realNow() + 13_000;
      panel.hold(snap);
      expect(internal.note.textContent).toContain("아직 받은 흔적이 없습니다");
      expect(internal.note.hidden).toBe(false);

      let writes = 0;
      const text = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(internal.note), "textContent")!;
      Object.defineProperty(internal.note, "textContent", {
        configurable: true,
        get: () => text.get!.call(internal.note),
        set: (v: string) => {
          writes += 1;
          text.set!.call(internal.note, v);
        },
      });
      panel.hold(snap);
      panel.render(snap, "a1", true);
      expect(writes).toBe(0);

      // 덮인 동안에도 닿은 것은 알아채고 경고를 거둔다.
      panel.hold({ ...snap, agents: [{ ...snap.agents[0]!, lastPrompt: "새 지시" }, ...snap.agents.slice(1)] });
      expect(internal.sent.size).toBe(0);
      expect(internal.note.hidden).toBe(true);
      expect(writes).toBe(1);
    } finally {
      Date.now = realNow;
      env.restore();
    }
  });

  test("사라진 주민과 오래 보지 않은 주민의 추적은 지운다", async () => {
    const env = setupDetailEnv();
    const realNow = Date.now;
    try {
      const { panel, internal } = await setupSending(env);
      const snap = makeSnapshot();
      Object.assign(snap.agents[0]!, { hasLog: true });
      panel.render(snap, "a2");
      panel.trackSent("p1", "줄 댓글", snap.agents[0]);
      expect(internal.sent.has("p1")).toBe(true);
      panel.render({ ...snap, agents: [snap.agents[1]!] }, "a2");
      expect(internal.sent.size).toBe(0);

      panel.trackSent("p1", "줄 댓글", snap.agents[0]);
      Date.now = () => realNow() + 11 * 60_000;
      panel.render(snap, "a2", true);
      expect(internal.sent.size).toBe(0);
    } finally {
      Date.now = realNow;
      env.restore();
    }
  });

  test("주민별 첨부는 전환 시 유지되고, 3주민 LRU 상한 초과 및 스냅샷 pane 소멸 시 Object URL 이 해제된다", async () => {
    const env = setupDetailEnv();
    const prevCreate = URL.createObjectURL;
    const prevRevoke = URL.revokeObjectURL;
    let urlSeq = 0;
    const revoked: string[] = [];
    URL.createObjectURL = () => `blob:lru-${++urlSeq}`;
    URL.revokeObjectURL = (url: string) => {
      revoked.push(url);
    };
    try {
      const { DetailPanel } = await import("./detail.ts");
      const root = new MiniNode("aside");
      env.body.append(root);
      const panel = new DetailPanel(root as unknown as HTMLElement, { act: () => {}, toast: () => {} });
      const make4Snap = (): WorldSnapshot =>
        ({
          control: true,
          agents: [1, 2, 3, 4].map((n) => ({
            id: `a${n}`,
            paneId: `p${n}`,
            workspaceId: "w1",
            workspaceLabel: "repo",
            workspaceNumber: 1,
            title: `에이전트 ${n}`,
            vendor: "claude",
            status: "idle",
            cwd: "/tmp/repo",
            lastPrompt: "",
            lastReply: "",
            recent: [],
            hasLog: false,
          })),
          panes: [],
          tabs: [],
          workspaces: [],
        }) as unknown as WorldSnapshot;
      const snap = make4Snap();
      const internal = panel as unknown as {
        shots: Array<{ id?: string; url?: string; file?: File; el: MiniNode }>;
        shotsByPane: Map<string, Array<{ id?: string; url?: string; file?: File; el: MiniNode }>>;
        shotsEl: MiniNode;
        attach: (files: File[]) => boolean;
      };
      const img = (name: string) => new File([new Uint8Array([1, 2, 3])], name, { type: "image/png" });

      // a1, a2, a3 각각 첨부
      panel.render(snap, "a1");
      internal.attach([img("1.png")]);
      const u1 = internal.shots[0]!.url!;

      panel.render(snap, "a2");
      expect(internal.shots.length).toBe(0);
      internal.attach([img("2.png")]);
      const u2 = internal.shots[0]!.url!;

      panel.render(snap, "a3");
      internal.attach([img("3.png")]);
      const u3 = internal.shots[0]!.url!;

      // a1 을 다시 보면 LRU 순위가 [p2, p3, p1] 로 갱신되고 a1 첨부가 복원된다.
      panel.render(snap, "a1");
      expect(internal.shots.length).toBe(1);
      expect(internal.shots[0]!.url).toBe(u1);
      expect(internal.shotsEl.hidden).toBe(false);
      expect(revoked).toEqual([]);

      // 4번째 주민 a4 에 첨부하면 가장 오래전에 본 p2 가 퇴출되고 u2 가 revokeObjectURL 된다.
      panel.render(snap, "a4");
      internal.attach([img("4.png")]);
      const u4 = internal.shots[0]!.url!;
      expect(internal.shotsByPane.size).toBe(3);
      expect(internal.shotsByPane.has("p2")).toBe(false);
      expect(revoked).toEqual([u2]);

      // a2 로 돌아가면 비어 있고, a3·a1·a4 는 남아 있다.
      panel.render(snap, "a2");
      expect(internal.shots.length).toBe(0);
      expect(internal.shotsEl.hidden).toBe(true);

      // 스냅샷에서 a3 이 사라지면 p3 보관 첨부가 프루닝되고 u3 이 해제된다.
      panel.render({ ...snap, agents: snap.agents.filter((a) => a.id !== "a3") }, "a4");
      expect(internal.shotsByPane.has("p3")).toBe(false);
      expect(revoked).toEqual([u2, u3]);
      expect(internal.shots[0]!.url).toBe(u4);
    } finally {
      URL.createObjectURL = prevCreate;
      URL.revokeObjectURL = prevRevoke;
      env.restore();
    }
  });

  test("업로드 실패 시 재시도 칩을 유지하고 전송을 막으며, 재시도 성공 시 File 참조를 해제하고 타 주민 전환 중 완료/실패도 주민을 격리한다", async () => {
    const env = setupDetailEnv();
    const prevCreate = URL.createObjectURL;
    const prevRevoke = URL.revokeObjectURL;
    let urlSeq = 0;
    const revoked: string[] = [];
    URL.createObjectURL = () => `blob:retry-${++urlSeq}`;
    URL.revokeObjectURL = (url: string) => {
      revoked.push(url);
    };
    const uploads: Array<{ url: string; resolve: (res: Response) => void }> = [];
    const promptBodies: unknown[] = [];
    const baseFetch = globalThis.fetch;
    globalThis.fetch = ((input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("/api/file")) {
        return new Promise<Response>((resolve) => uploads.push({ url, resolve }));
      }
      if (url.startsWith("/api/prompt")) {
        promptBodies.push(JSON.parse(String(init?.body ?? "{}")));
        return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } }));
      }
      return baseFetch(input as string, init);
    }) as unknown as typeof fetch;

    try {
      const { DetailPanel } = await import("./detail.ts");
      const root = new MiniNode("aside");
      env.body.append(root);
      const panel = new DetailPanel(root as unknown as HTMLElement, { act: () => {}, toast: () => {} });
      const snap = makeSnapshot();
      const internal = panel as unknown as {
        input: MiniNode;
        note: MiniNode;
        sendBtn: MiniNode;
        shots: Array<{ id?: string; url?: string; file?: File; error?: string; uploading: boolean; el: MiniNode; retryBtn: MiniNode }>;
        shotsByPane: Map<string, Array<{ id?: string; url?: string; file?: File; error?: string; uploading: boolean; el: MiniNode; retryBtn: MiniNode }>>;
        shotsEl: MiniNode;
        attach: (files: File[]) => boolean;
        submit: () => Promise<void>;
      };

      // 1) a1 에서 업로드 시작 후 a2 로 전환 -> a1 업로드가 실패해도 a2 화면(note·sendBtn·shots)을 오염시키지 않는다.
      panel.render(snap, "a1");
      const f1 = new File([new Uint8Array([1, 2, 3])], "fail.png", { type: "image/png" });
      expect(internal.attach([f1])).toBe(true);
      const u1 = internal.shots[0]!.url!;
      expect(uploads.length).toBe(1);

      panel.render(snap, "a2");
      uploads.shift()!.resolve(new Response(JSON.stringify({ error: "서버 저장 실패" }), { status: 500, headers: { "content-type": "application/json" } }));
      await new Promise((r) => setTimeout(r, 0));

      expect(internal.shots.length).toBe(0);
      expect(internal.note.hidden).toBe(true);
      expect(internal.sendBtn.disabled).toBe(false);

      // 2) a1 으로 돌아오면 실패 상태(.shot.failed, title, .shot-retry)가 복원되고 전송 버튼이 잠긴다.
      panel.render(snap, "a1");
      expect(internal.shots.length).toBe(1);
      const shot = internal.shots[0]!;
      expect(shot.error).toBe("서버 저장 실패");
      expect(shot.file).toBe(f1);
      expect(shot.el.classList.contains("failed")).toBe(true);
      expect(shot.el.title).toBe("서버 저장 실패");
      expect(shot.retryBtn.hidden).toBe(false);
      expect(internal.sendBtn.disabled).toBe(true);

      // Enter 경로(submit)에서도 실패 첨부가 있으면 안내하고 /api/prompt 를 보내지 않는다.
      internal.input.value = "확인해 줘";
      await internal.submit();
      expect(promptBodies.length).toBe(0);
      expect(internal.note.dataset.tone).toBe("err");
      expect(internal.note.textContent).toContain("올리지 못한 파일");

      // 3) "다시 시도" 클릭 -> 보관된 File 로 uploadFile 재시도 -> 성공 시 File 참조 해제 및 전송 가능
      shot.retryBtn.dispatch("click");
      expect(uploads.length).toBe(1);
      expect(shot.uploading).toBe(true);
      expect(shot.el.classList.contains("busy")).toBe(true);
      expect(shot.el.classList.contains("failed")).toBe(false);
      uploads.shift()!.resolve(new Response(JSON.stringify({ id: "file-ok-1" }), { status: 200, headers: { "content-type": "application/json" } }));
      await new Promise((r) => setTimeout(r, 0));

      expect(shot.id).toBe("file-ok-1");
      expect(shot.file).toBeUndefined();
      expect(shot.error).toBeUndefined();
      expect(shot.retryBtn.hidden).toBe(true);
      expect(internal.sendBtn.disabled).toBe(false);

      // 4) 전송 성공 시 첨부가 정리되고 u1 이 revokeObjectURL 된다.
      await internal.submit();
      expect(promptBodies).toEqual([{ paneId: "p1", text: "확인해 줘", files: ["file-ok-1"] }]);
      expect(internal.shots.length).toBe(0);
      expect(internal.shotsByPane.has("p1")).toBe(false);
      expect(revoked).toContain(u1);

      // 5) 실패 칩의 × 삭제 시 Object URL 및 File 참조가 해제되고 전송 잠금이 풀린다.
      const f2 = new File([new Uint8Array([9, 8, 7])], "drop.png", { type: "image/png" });
      internal.attach([f2]);
      const shot2 = internal.shots[0]!;
      const u2 = shot2.url!;
      uploads.shift()!.resolve(new Response(JSON.stringify({ error: "오류" }), { status: 500, headers: { "content-type": "application/json" } }));
      await new Promise((r) => setTimeout(r, 0));
      expect(internal.sendBtn.disabled).toBe(true);

      const delBtn = shot2.el.querySelector(".shot-del")!;
      delBtn.dispatch("click");
      expect(internal.shots.length).toBe(0);
      expect(shot2.file).toBeUndefined();
      expect(revoked).toContain(u2);
      expect(internal.sendBtn.disabled).toBe(false);

      // 6) 전송 중 다른 주민(a2)으로 전환한 뒤 a1 전송이 성공하면 a1 첨부만 정리되고 Object URL 이 해제된다.
      let resolvePrompt: ((res: Response) => void) | undefined;
      const curFetch = globalThis.fetch;
      globalThis.fetch = ((input: unknown, init?: RequestInit) => {
        if (String(input).startsWith("/api/prompt")) {
          return new Promise<Response>((r) => {
            resolvePrompt = r;
          });
        }
        return curFetch(input as string, init);
      }) as unknown as typeof fetch;

      const f3 = new File([new Uint8Array([3, 3, 3])], "cross.png", { type: "image/png" });
      internal.attach([f3]);
      const u3 = internal.shots[0]!.url!;
      uploads.shift()!.resolve(new Response(JSON.stringify({ id: "file-ok-3" }), { status: 200, headers: { "content-type": "application/json" } }));
      await new Promise((r) => setTimeout(r, 0));

      internal.input.value = "a1 비동기 전송";
      const sendingDone = internal.submit();
      panel.render(snap, "a2");
      const f4 = new File([new Uint8Array([4, 4, 4])], "a2.png", { type: "image/png" });
      internal.attach([f4]);
      const u4 = internal.shots[0]!.url!;
      uploads.shift()!.resolve(new Response(JSON.stringify({ id: "file-ok-4" }), { status: 200, headers: { "content-type": "application/json" } }));
      await new Promise((r) => setTimeout(r, 0));

      resolvePrompt!(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } }));
      await sendingDone;
      expect(internal.shotsByPane.has("p1")).toBe(false);
      expect(revoked).toContain(u3);
      // a2 의 첨부는 건드리지 않고 그대로 유지된다.
      expect(internal.shots.length).toBe(1);
      expect(internal.shots[0]!.url).toBe(u4);
    } finally {
      URL.createObjectURL = prevCreate;
      URL.revokeObjectURL = prevRevoke;
      env.restore();
    }
  });

  test("질문 카드(AskDraft) 답안은 400ms 디바운스 영속화되고 pagehide·visibilitychange 플러시, 재시작 복원, 불일치 정리, 전송·프루닝 삭제가 동작한다", async () => {
    jest.useFakeTimers();
    const env = setupDetailEnv();
    try {
      const { DetailPanel } = await import("./detail.ts");
      const { ASK_DRAFTS_KEY } = await import("./draft.ts");

      const askQuestions = [
        {
          question: "배포 환경",
          kind: "choice" as const,
          multiSelect: false,
          options: [{ label: "스테이징" }, { label: "운영" }],
        },
        {
          question: "메모",
          kind: "text" as const,
          multiSelect: false,
          options: [],
        },
      ];
      const makeAskSnap = (withCard = true, questions = askQuestions): WorldSnapshot => {
        const s = makeSnapshot();
        Object.assign(s.agents[0]!, {
          status: withCard ? "blocked" : "working",
          ask: withCard ? { card: 777, questions } : undefined,
        });
        return s;
      };

      // 1) 선택·입력 시 즉시 쓰지 않고 400ms 디바운스 후 1회 저장한다(sending 필드는 저장하지 않음).
      const root1 = new MiniNode("aside");
      env.body.append(root1);
      const panel1 = new DetailPanel(root1 as unknown as HTMLElement, { act: () => {}, toast: () => {} });
      panel1.render(makeAskSnap(true), "a1");
      env.resetSetCalls();

      const body1 = (panel1 as unknown as { body: MiniNode }).body;
      const opts1 = body1.querySelectorAll(".aq-opt");
      const inputs1 = body1.querySelectorAll("textarea");
      opts1[0]!.dispatch("click");
      inputs1[1]!.value = "배포 전 백업";
      inputs1[1]!.dispatch("input");
      expect(env.setItemCalls).toBe(0);

      jest.advanceTimersByTime(400);
      expect(env.setItemCalls).toBe(1);
      const saved1 = JSON.parse(env.store.get(ASK_DRAFTS_KEY)!) as Record<string, Record<string, unknown>>;
      expect(saved1["p1:777"]).toMatchObject({ picks: [["스테이징"], []], text: ["", "배포 전 백업"] });
      expect("sending" in saved1["p1:777"]!).toBe(false);

      // 2) pagehide 및 visibilitychange(hidden) 시 보류 타이머를 취소하고 즉시 플러시한다.
      env.resetSetCalls();
      inputs1[1]!.value = "페이지 종료 직전 메모";
      inputs1[1]!.dispatch("input");
      expect(env.setItemCalls).toBe(0);
      env.emitWindow("pagehide");
      expect(env.setItemCalls).toBe(1);
      jest.advanceTimersByTime(400);
      expect(env.setItemCalls).toBe(1);

      env.resetSetCalls();
      inputs1[1]!.value = "탭 숨김 직전 메모";
      inputs1[1]!.dispatch("input");
      expect(env.setItemCalls).toBe(0);
      env.emitVisibility(true);
      expect(env.setItemCalls).toBe(1);
      jest.advanceTimersByTime(400);
      expect(env.setItemCalls).toBe(1);

      // 3) 새 DetailPanel(새로고침)에서 같은 paneId:card 가 열리면 초안이 복원되고 sending 은 false 다.
      const root2 = new MiniNode("aside");
      env.body.append(root2);
      const panel2 = new DetailPanel(root2 as unknown as HTMLElement, { act: () => {}, toast: () => {} });
      panel2.render(makeAskSnap(true), "a1");
      const draft2 = (panel2 as unknown as { askDrafts: Map<string, { picks: string[][]; text: string[]; sending: boolean }> }).askDrafts.get("p1:777");
      expect(draft2).toEqual({ picks: [["스테이징"], []], text: ["", "탭 숨김 직전 메모"], sending: false });

      // 4) 질문 개수가 달라진 카드에서는 불일치 저장 초안을 무시하고 저장소에서 정리한다.
      const root3 = new MiniNode("aside");
      env.body.append(root3);
      const panel3 = new DetailPanel(root3 as unknown as HTMLElement, { act: () => {}, toast: () => {} });
      panel3.render(makeAskSnap(true, [askQuestions[0]!]), "a1");
      const draft3 = (panel3 as unknown as { askDrafts: Map<string, { picks: string[][]; text: string[]; sending: boolean }> }).askDrafts.get("p1:777");
      expect(draft3).toEqual({ picks: [[]], text: [""], sending: false });
      expect(env.store.has(ASK_DRAFTS_KEY)).toBe(false);

      // 5) 답 전송 성공 시 메모리와 저장소에서 즉시 지운다.
      const body2 = (panel2 as unknown as { body: MiniNode }).body;
      const aqForm2 = body2.querySelector(".aq-form")!;
      const sendBtn2 = aqForm2.querySelectorAll("button").find((b) => b.classList.contains("primary"))!;
      // 다시 저장소 채운 뒤 전송
      const opts2 = aqForm2.querySelectorAll(".aq-opt");
      opts2[1]!.dispatch("click");
      jest.advanceTimersByTime(400);
      expect(env.store.has(ASK_DRAFTS_KEY)).toBe(true);
      sendBtn2.dispatch("click");
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      expect(env.store.has(ASK_DRAFTS_KEY)).toBe(false);

      // 6) herdr 일시 단절(!herdr && agents.length === 0) 스냅샷에서는 저장 초안을 지우지 않고 보호한다.
      const root4 = new MiniNode("aside");
      env.body.append(root4);
      const panel4 = new DetailPanel(root4 as unknown as HTMLElement, { act: () => {}, toast: () => {} });
      panel4.render(makeAskSnap(true), "a1");
      const opts4 = (panel4 as unknown as { body: MiniNode }).body.querySelectorAll(".aq-opt");
      opts4[0]!.dispatch("click");
      jest.advanceTimersByTime(400);
      expect(env.store.has(ASK_DRAFTS_KEY)).toBe(true);

      panel4.render({ ...makeAskSnap(false), herdr: false, agents: [] }, null);
      expect(env.store.has(ASK_DRAFTS_KEY)).toBe(true);

      // 7) 카드가 정상 스냅샷에서 사라지면(프루닝) 저장소에서도 정리한다.
      panel4.render(makeAskSnap(false), "a1");
      expect(env.store.has(ASK_DRAFTS_KEY)).toBe(false);
    } finally {
      jest.useRealTimers();
      env.restore();
    }
  });
});

describe("DetailPanel 스트리밍 응답 클램프 캐시 및 복사 정합성", () => {
  test("clampStreamingMarkdown 은 상단 32줄 또는 2,400자에서 안정적으로 자르고 열린 코드 펜스를 안전하게 닫는다", async () => {
    const g = globalThis as Record<string, unknown>;
    const prevMM = g.matchMedia;
    g.matchMedia = () => ({ matches: false, addEventListener: () => {} });
    try {
      const { clampStreamingMarkdown } = await import("./detail.ts");

      // 1) 32줄·2,400자 이하는 원문을 그대로 돌려준다.
      const shortMd = "줄 1\n줄 2\n줄 3";
      expect(clampStreamingMarkdown(shortMd)).toBe(shortMd);

      // 2) 32줄 초과는 정확히 상단 32줄만 남기고, 뒤에 토큰이 계속 붙어도 결과가 완전히 동일하다.
      const lines40 = Array.from({ length: 40 }, (_, i) => `라인 ${i + 1}`).join("\n");
      const lines80 = `${lines40}\n${Array.from({ length: 40 }, (_, i) => `추가 ${i + 41}`).join("\n")}`;
      const cut40 = clampStreamingMarkdown(lines40);
      const cut80 = clampStreamingMarkdown(lines80);
      expect(cut40.split("\n").length).toBe(32);
      expect(cut40).toBe(cut80);

      // 3) 한 줄이 2,400자를 넘으면 2,400자에서 자르고 꼬리 추가에도 불변이다.
      const longLine1 = "가".repeat(2600);
      const longLine2 = `${longLine1}나나다라`;
      const charCut1 = clampStreamingMarkdown(longLine1);
      const charCut2 = clampStreamingMarkdown(longLine2);
      expect(charCut1.length).toBe(2400);
      expect(charCut1).toBe(charCut2);

      // 4) 잘린 위치에 열린 ```ts 펜스가 있으면 자동으로 ``` 를 붙여 닫는다.
      const openBacktick = [...Array.from({ length: 28 }, (_, i) => `설명 ${i + 1}`), "```ts", "const a = 1;", "const b = 2;", "const c = 3;", "const d = 4;", "```"].join("\n");
      const clampedCode = clampStreamingMarkdown(openBacktick);
      expect(clampedCode.endsWith("\n```")).toBe(true);
      expect(clampedCode).toBe(clampStreamingMarkdown(`${openBacktick}\n꼬리 문장`));

      // 5) ~~~ 및 ````(내부 ``` 포함) 펜스도 짝에 맞게 닫고, 이미 닫힌 펜스에는 덧붙이지 않는다.
      const openTilde = [...Array.from({ length: 29 }, (_, i) => `줄 ${i + 1}`), "~~~~python", "x = 1", "y = 2", "z = 3", "~~~~"].join("\n");
      expect(clampStreamingMarkdown(openTilde).endsWith("\n~~~~")).toBe(true);

      const nestedFence = [...Array.from({ length: 26 }, (_, i) => `줄 ${i + 1}`), "````md", "```ts", "const x = 1;", "```", "계속", "더", "````"].join("\n");
      expect(clampStreamingMarkdown(nestedFence).endsWith("\n````")).toBe(true);

      const closedFence = ["```ts", "const a = 1;", "```", ...Array.from({ length: 35 }, (_, i) => `본문 ${i + 1}`)].join("\n");
      expect(clampStreamingMarkdown(closedFence).endsWith("\n```")).toBe(false);
    } finally {
      g.matchMedia = prevMM;
    }
  });

  test("접힌 working 스트리밍 중 상단이 굳으면 섹션 DOM 을 재사용하고, 복사 버튼은 최신 원문 전체를 복사하며, 완료·펼치기 시 전체를 렌더한다", async () => {
    const g = globalThis as Record<string, unknown>;
    const prevNav = g.navigator;
    const copied: string[] = [];
    g.navigator = {
      clipboard: {
        writeText: (text: string) => {
          copied.push(text);
          return Promise.resolve();
        },
      },
    };
    // 위 describe 의 setupDetailEnv 를 재사용하기 위해 최소 DOM 환경을 구성한다.
    const prev = {
      document: g.document,
      window: g.window,
      localStorage: g.localStorage,
      fetch: g.fetch,
      location: g.location,
      ResizeObserver: g.ResizeObserver,
      IntersectionObserver: g.IntersectionObserver,
      matchMedia: g.matchMedia,
      getComputedStyle: g.getComputedStyle,
      addEventListener: g.addEventListener,
      requestAnimationFrame: g.requestAnimationFrame,
      cancelAnimationFrame: g.cancelAnimationFrame,
      HTMLElement: g.HTMLElement,
    };
    const body = new MiniNode("body");
    g.HTMLElement = MiniNode;
    g.document = {
      documentElement: { lang: "ko", style: { setProperty: () => {} }, classList: { toggle: () => false } },
      head: new MiniNode("head"),
      body,
      hidden: false,
      visibilityState: "visible",
      activeElement: null,
      createElement: (tag: string) => new MiniNode(tag),
      createElementNS: (_ns: string, tag: string) => new MiniNode(tag),
      createDocumentFragment: () => new MiniNode("#fragment"),
      createTextNode: (text: string) => text,
      addEventListener: () => {},
      removeEventListener: () => {},
      querySelector: () => null,
      hasFocus: () => true,
    };
    g.window = { getSelection: () => null, addEventListener: () => {}, removeEventListener: () => {} };
    g.addEventListener = () => {};
    g.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
    g.location = { hash: "", pathname: "/", search: "", reload: () => {} };
    g.ResizeObserver = class {
      observe(): void {}
      disconnect(): void {}
    };
    g.IntersectionObserver = class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    };
    g.matchMedia = () => ({ matches: false, addEventListener: () => {} });
    g.getComputedStyle = () => ({ paddingTop: "10px", paddingBottom: "10px", lineHeight: "20px" });
    g.requestAnimationFrame = () => 1;
    g.cancelAnimationFrame = () => {};
    g.fetch = (async () => new Response(JSON.stringify({ files: [], skills: [] }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;

    try {
      const { DetailPanel } = await import("./detail.ts");
      const root = new MiniNode("aside");
      body.append(root);
      const panel = new DetailPanel(root as unknown as HTMLElement, { act: () => {}, toast: () => {} });
      const internal = panel as unknown as {
        open: { prompt: boolean; reply: boolean; screen: boolean };
        sectionOf: { reply?: { el: MiniNode; displayText: string; renderText: string } };
      };
      const makeSnap = (status: "working" | "done", lastReply: string): WorldSnapshot =>
        ({
          control: true,
          agents: [
            {
              id: "a1",
              paneId: "p1",
              workspaceId: "w1",
              workspaceLabel: "repo",
              workspaceNumber: 1,
              title: "에이전트 1",
              vendor: "claude",
              status,
              cwd: "/tmp/repo",
              lastPrompt: "",
              lastReply,
              recent: [],
              hasLog: false,
            },
          ],
          panes: [],
          tabs: [],
          workspaces: [],
        }) as unknown as WorldSnapshot;

      const findBtn = (rootEl: MiniNode, label: string): MiniNode => {
        const stack = [...rootEl.children];
        while (stack.length > 0) {
          const cur = stack.shift()!;
          if (cur.tagName === "BUTTON" && cur.textContent.includes(label)) return cur;
          stack.push(...cur.children);
        }
        throw new Error(`button not found: ${label}`);
      };

      // 1) 초기 렌더(기본 펼침 상태) 후 사용자가 '접기' 단추를 눌러 접은 상태(.prose.clamp)로 만든다.
      const reply40 = Array.from({ length: 40 }, (_, i) => `응답 줄 ${i + 1}`).join("\n");
      const reply60 = `${reply40}\n${Array.from({ length: 20 }, (_, i) => `꼬리 토큰 ${i + 41}`).join("\n")}`;

      panel.render(makeSnap("working", reply40), "a1");
      const openSection = internal.sectionOf.reply!.el;
      findBtn(openSection, "접기").dispatch("click");
      expect(internal.open.reply).toBe(false);

      const firstSection = internal.sectionOf.reply!.el;
      expect(firstSection.textContent).not.toContain("응답 줄 40");

      // 꼬리에 20줄이 더 붙어도 상단 32줄이 동일하므로 <section> DOM 이 그대로 재사용된다.
      panel.render(makeSnap("working", reply60), "a1");
      expect(internal.sectionOf.reply!.el).toBe(firstSection);
      expect(internal.sectionOf.reply!.displayText).toBe(reply60);

      // 재사용된 섹션의 복사 버튼을 눌러도 최신 원문(60줄 전체)이 복사된다.
      findBtn(firstSection, "복사").dispatch("click");
      expect(copied).toEqual([reply60]);

      // working → done 전환 시 전체 60줄이 즉시 렌더된다.
      panel.render(makeSnap("done", reply60), "a1");
      expect(internal.sectionOf.reply!.el).not.toBe(firstSection);
      expect(internal.sectionOf.reply!.el.textContent).toContain("꼬리 토큰 60");

      // 다시 working 스트리밍에서 펼치기 버튼 클릭 시에도 전체 원문이 즉시 렌더된다.
      const reply80 = `${reply60}\n${Array.from({ length: 20 }, (_, i) => `후속 토큰 ${i + 61}`).join("\n")}`;
      panel.render(makeSnap("working", reply80), "a1");
      const clampedSection = internal.sectionOf.reply!.el;
      expect(clampedSection.textContent).not.toContain("후속 토큰 80");
      findBtn(clampedSection, "펼치기").dispatch("click");
      expect(internal.open.reply).toBe(true);
      expect(internal.sectionOf.reply!.el.textContent).toContain("후속 토큰 80");
    } finally {
      g.navigator = prevNav;
      g.document = prev.document;
      g.window = prev.window;
      g.localStorage = prev.localStorage;
      g.fetch = prev.fetch;
      g.location = prev.location;
      g.ResizeObserver = prev.ResizeObserver;
      g.IntersectionObserver = prev.IntersectionObserver;
      g.matchMedia = prev.matchMedia;
      g.getComputedStyle = prev.getComputedStyle;
      g.addEventListener = prev.addEventListener;
      g.requestAnimationFrame = prev.requestAnimationFrame;
      g.cancelAnimationFrame = prev.cancelAnimationFrame;
      g.HTMLElement = prev.HTMLElement;
    }
  });

  test("긴 응답·지시·명령 결과 섹션 헤더(.sec-head)는 스크롤(scrollTop > 0) 시에만 .sec-scrolled/.stuck 을 켜고 맨 위·닫힘 시 정리한다", async () => {
    const g = globalThis as Record<string, unknown>;
    const prev = {
      document: g.document,
      window: g.window,
      localStorage: g.localStorage,
      fetch: g.fetch,
      location: g.location,
      ResizeObserver: g.ResizeObserver,
      IntersectionObserver: g.IntersectionObserver,
      matchMedia: g.matchMedia,
      getComputedStyle: g.getComputedStyle,
      addEventListener: g.addEventListener,
      requestAnimationFrame: g.requestAnimationFrame,
      cancelAnimationFrame: g.cancelAnimationFrame,
      HTMLElement: g.HTMLElement,
    };

    const body = new MiniNode("body");
    g.HTMLElement = MiniNode;
    g.document = {
      documentElement: { lang: "ko", style: { setProperty: () => {} }, classList: { toggle: () => false } },
      head: new MiniNode("head"),
      body,
      hidden: false,
      visibilityState: "visible",
      activeElement: null,
      createElement: (tag: string) => new MiniNode(tag),
      createElementNS: (_ns: string, tag: string) => new MiniNode(tag),
      createDocumentFragment: () => new MiniNode("#fragment"),
      createTextNode: (text: string) => text,
      addEventListener: () => {},
      removeEventListener: () => {},
      querySelector: () => null,
      hasFocus: () => true,
    };
    g.window = { getSelection: () => null, addEventListener: () => {}, removeEventListener: () => {} };
    g.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
    g.fetch = (async () => new Response(JSON.stringify({ files: [], skills: [] }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
    g.location = { hash: "", pathname: "/", search: "", reload: () => {} };
    g.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
    g.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
    g.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} });
    g.getComputedStyle = () => ({ lineHeight: "20px", paddingTop: "0px", paddingBottom: "0px" });
    g.addEventListener = () => {};
    g.requestAnimationFrame = () => 1;
    g.cancelAnimationFrame = () => {};

    try {
      const { DetailPanel } = await import("./detail.ts");
      const root = new MiniNode("aside");
      body.append(root);
      const panel = new DetailPanel(root as unknown as HTMLElement, { act: () => {}, toast: () => {} });
      const internal = panel as unknown as {
        body: MiniNode;
        replySections: {
          sectionOf: { prompt?: { el: MiniNode; mark: MiniNode }; reply?: { el: MiniNode; mark: MiniNode } };
          commandCache?: { el: MiniNode; mark: MiniNode };
        };
      };
      const snap = (lastReply: string): WorldSnapshot =>
        ({
          at: 1,
          herdr: true,
          agents: [
            {
              id: "a1",
              paneId: "w1:p1",
              workspaceId: "w1",
              workspaceLabel: "ws",
              workspaceNumber: 1,
              title: "agent",
              vendor: "claude",
              status: "done",
              statusSince: 1,
              lastPrompt: "긴 지시 본문",
              lastReply,
              lastCommand: "/context",
              lastCommandOutput: "context output",
              recent: [],
              hasLog: false,
            },
          ],
          panes: [],
          tabs: [],
          workspaces: [],
        }) as unknown as WorldSnapshot;

      panel.render(snap("첫 번째 응답"), "a1");
      const dBody = internal.body;
      const replySec = internal.replySections.sectionOf.reply!;
      const promptSec = internal.replySections.sectionOf.prompt!;
      const cmdSec = internal.replySections.commandCache!;

      expect(replySec.mark.className).toBe("sec-top");
      expect(replySec.el.children[0]).toBe(replySec.mark);
      const replyHead = replySec.el.children[1]!;
      expect(replyHead.tagName).toBe("H3");
      expect(replyHead.className).toContain("sec-head");
      expect(replyHead.children[1]!.className).toBe("sec-acts");

      // 맨 위(scrollTop === 0)에서는 .sec-scrolled 도 .stuck 도 켜지지 않아 sticky 합성 층을 만들지 않는다.
      expect(dBody.classList.contains("sec-scrolled")).toBe(false);
      expect(replyHead.classList.contains("stuck")).toBe(false);

      // 아래로 스크롤해 reply 의 sec-top 이 body 상단 위로 넘어가면 .sec-scrolled 와 .stuck 이 켜진다.
      let replyMarkTop = 20;
      let promptMarkTop = 80;
      let cmdMarkTop = 80;
      dBody.getBoundingClientRect = () => ({ top: 60, bottom: 600, height: 540, width: 360, left: 0, right: 360 });
      replySec.mark.getBoundingClientRect = () => ({ top: replyMarkTop, bottom: replyMarkTop, height: 0, width: 332, left: 14, right: 346 });
      promptSec.mark.getBoundingClientRect = () => ({ top: promptMarkTop, bottom: promptMarkTop, height: 0, width: 332, left: 14, right: 346 });
      cmdSec.mark.getBoundingClientRect = () => ({ top: cmdMarkTop, bottom: cmdMarkTop, height: 0, width: 332, left: 14, right: 346 });

      dBody.scrollTop = 300;
      dBody.dispatch("scroll");
      expect(dBody.classList.contains("sec-scrolled")).toBe(true);
      expect(replyHead.classList.contains("stuck")).toBe(true);
      expect(promptSec.el.children[1]!.classList.contains("stuck")).toBe(false);

      // 다시 위로 올려 sec-top 이 body 안으로 돌아오면 .stuck 만 해제되고, scrollTop === 0 이면 .sec-scrolled 도 꺼진다.
      replyMarkTop = 90;
      dBody.scrollTop = 20;
      dBody.dispatch("scroll");
      expect(dBody.classList.contains("sec-scrolled")).toBe(true);
      expect(replyHead.classList.contains("stuck")).toBe(false);

      dBody.scrollTop = 0;
      dBody.dispatch("scroll");
      expect(dBody.classList.contains("sec-scrolled")).toBe(false);

      // 스크롤된 상태에서 응답이 교체돼도 새 섹션에 즉시 .stuck 이 반영된다.
      dBody.scrollTop = 300;
      replyMarkTop = 20;
      dBody.dispatch("scroll");
      panel.render(snap("두 번째 응답"), "a1");
      const nextReplySec = internal.replySections.sectionOf.reply!;
      nextReplySec.mark.getBoundingClientRect = () => ({ top: 10, bottom: 10, height: 0, width: 332, left: 14, right: 346 });
      dBody.dispatch("scroll");
      expect(nextReplySec.el.children[1]!.classList.contains("stuck")).toBe(true);

      // 패널 닫힘(selectedId=null) 시 .sec-scrolled 와 .stuck 이 모두 해제된다.
      panel.render(snap("두 번째 응답"), null);
      expect(dBody.classList.contains("sec-scrolled")).toBe(false);
      expect(nextReplySec.el.children[1]!.classList.contains("stuck")).toBe(false);

      // 읽기 선행·쓰기 후행(Layout Thrashing 방지) 및 대상 전환 시 scrollTop=0 리셋 전 조기 레이아웃 읽기 방지 검증.
      const snap2 = (): WorldSnapshot => {
        const base = snap("긴 응답 A");
        const second = { ...base.agents[0]!, id: "a2", paneId: "w1:p2", title: "agent2", lastReply: "긴 응답 B" };
        return { ...base, agents: [base.agents[0]!, second] };
      };
      panel.render(snap2(), "a1");
      const rSec = internal.replySections.sectionOf.reply!;
      const pSec = internal.replySections.sectionOf.prompt!;
      const cSec = internal.replySections.commandCache!;
      const ops: string[] = [];
      dBody.getBoundingClientRect = () => {
        ops.push("read:body");
        return { top: 60, bottom: 600, height: 540, width: 360, left: 0, right: 360 };
      };
      for (const [label, sec] of [["cmd", cSec], ["prompt", pSec], ["reply", rSec]] as const) {
        sec.mark.getBoundingClientRect = () => {
          ops.push(`read:${label}`);
          return { top: label === "reply" ? 10 : 80, bottom: 80, height: 0, width: 332, left: 14, right: 346 };
        };
        const head = sec.el.children[1]!;
        const origToggle = head.classList.toggle;
        head.classList.toggle = (c: string, force?: boolean) => {
          ops.push(`write:${label}:${c}`);
          return origToggle(c, force);
        };
      }
      const origBodyAdd = dBody.classList.add;
      dBody.classList.add = (...cs: string[]) => {
        ops.push(`write:body:${cs.join(",")}`);
        origBodyAdd(...cs);
      };

      dBody.scrollTop = 300;
      dBody.dispatch("scroll");
      const firstWrite = ops.findIndex((o) => o.startsWith("write:"));
      const lastRead = ops.findLastIndex((o) => o.startsWith("read:"));
      expect(firstWrite).toBeGreaterThan(lastRead);
      expect(dBody.classList.contains("sec-scrolled")).toBe(true);

      // 스크롤된 a1(scrollTop=300)에서 a2로 전환 시 scrollTop 이 0으로 리셋되므로 syncSticky 가 getBoundingClientRect 나 .sec-scrolled 추가를 일으키지 않는다.
      ops.length = 0;
      panel.render(snap2(), "a2");
      expect(dBody.scrollTop).toBe(0);
      expect(dBody.classList.contains("sec-scrolled")).toBe(false);
      expect(ops.some((o) => o === "read:body" || o === "write:body:sec-scrolled")).toBe(false);

      // 닫힌 상태(selectedId=null)에서 후속 SSE 틱이 반복돼도 preview.clear() 를 재실행하지 않고 수신 추적만 이어 간다.
      const internalFull = panel as unknown as { preview: { clear: () => void }; delivery: { confirmAll: (s: WorldSnapshot) => void } };
      let clearCalls = 0;
      let confirmCalls = 0;
      const origClear = internalFull.preview.clear.bind(internalFull.preview);
      internalFull.preview.clear = () => {
        clearCalls += 1;
        origClear();
      };
      const origConfirm = internalFull.delivery.confirmAll.bind(internalFull.delivery);
      internalFull.delivery.confirmAll = (s: WorldSnapshot) => {
        confirmCalls += 1;
        origConfirm(s);
      };
      panel.render(snap2(), null);
      expect(clearCalls).toBe(1);
      expect(confirmCalls).toBe(1);
      panel.render(snap2(), null);
      panel.render(snap2(), null);
      expect(clearCalls).toBe(1);
      expect(confirmCalls).toBe(3);
    } finally {
      g.document = prev.document;
      g.window = prev.window;
      g.localStorage = prev.localStorage;
      g.fetch = prev.fetch;
      g.location = prev.location;
      g.ResizeObserver = prev.ResizeObserver;
      g.IntersectionObserver = prev.IntersectionObserver;
      g.matchMedia = prev.matchMedia;
      g.getComputedStyle = prev.getComputedStyle;
      g.addEventListener = prev.addEventListener;
      g.requestAnimationFrame = prev.requestAnimationFrame;
      g.cancelAnimationFrame = prev.cancelAnimationFrame;
      g.HTMLElement = prev.HTMLElement;
    }
  });

  test("활동 로그 행의 :hover 는 (hover: hover) 에서만 적용되고, 터치 기기 스크롤에서는 scrolling 클래스를 토글하지 않는다", async () => {
    const css = await Bun.file(new URL("./style.css", import.meta.url)).text();
    expect(css).toMatch(/@media\s*\(hover:\s*hover\)\s*\{\s*\.d-body:not\(\.scrolling\)\s*\.log\s*>\s*li\.more:hover\s*\{/);

    const g = globalThis as Record<string, unknown>;
    const prev = {
      document: g.document,
      window: g.window,
      localStorage: g.localStorage,
      fetch: g.fetch,
      location: g.location,
      ResizeObserver: g.ResizeObserver,
      IntersectionObserver: g.IntersectionObserver,
      matchMedia: g.matchMedia,
      getComputedStyle: g.getComputedStyle,
      addEventListener: g.addEventListener,
      requestAnimationFrame: g.requestAnimationFrame,
      cancelAnimationFrame: g.cancelAnimationFrame,
      HTMLElement: g.HTMLElement,
    };

    const run = async (hover: boolean): Promise<{ afterScroll: boolean; afterMove: boolean }> => {
      const body = new MiniNode("body");
      g.HTMLElement = MiniNode;
      g.document = {
        documentElement: { lang: "ko", style: { setProperty: () => {} }, classList: { toggle: () => false } },
        head: new MiniNode("head"),
        body,
        hidden: false,
        visibilityState: "visible",
        activeElement: null,
        createElement: (tag: string) => new MiniNode(tag),
        createElementNS: (_ns: string, tag: string) => new MiniNode(tag),
        createDocumentFragment: () => new MiniNode("#fragment"),
        createTextNode: (text: string) => text,
        addEventListener: () => {},
        removeEventListener: () => {},
        querySelector: () => null,
        hasFocus: () => true,
      };
      g.window = { getSelection: () => null, addEventListener: () => {}, removeEventListener: () => {} };
      g.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
      g.fetch = (async () => new Response(JSON.stringify({ files: [], skills: [] }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
      g.location = { hash: "", pathname: "/", search: "", reload: () => {} };
      g.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
      g.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
      g.matchMedia = (q: string) => ({ matches: q === "(hover: hover)" ? hover : false, addEventListener: () => {}, removeEventListener: () => {} });
      g.getComputedStyle = () => ({ lineHeight: "20px", paddingTop: "0px", paddingBottom: "0px" });
      g.addEventListener = () => {};
      g.requestAnimationFrame = () => 1;
      g.cancelAnimationFrame = () => {};

      const { DetailPanel } = await import("./detail.ts");
      const root = new MiniNode("aside");
      body.append(root);
      const panel = new DetailPanel(root as unknown as HTMLElement, { act: () => {}, toast: () => {} });
      const dBody = (panel as unknown as { body: MiniNode }).body;
      dBody.dispatch("scroll");
      const afterScroll = dBody.classList.contains("scrolling");
      dBody.dispatch("pointermove");
      const afterMove = dBody.classList.contains("scrolling");
      return { afterScroll, afterMove };
    };

    try {
      expect(await run(false)).toEqual({ afterScroll: false, afterMove: false });
      expect(await run(true)).toEqual({ afterScroll: true, afterMove: false });
    } finally {
      g.document = prev.document;
      g.window = prev.window;
      g.localStorage = prev.localStorage;
      g.fetch = prev.fetch;
      g.location = prev.location;
      g.ResizeObserver = prev.ResizeObserver;
      g.IntersectionObserver = prev.IntersectionObserver;
      g.matchMedia = prev.matchMedia;
      g.getComputedStyle = prev.getComputedStyle;
      g.addEventListener = prev.addEventListener;
      g.requestAnimationFrame = prev.requestAnimationFrame;
      g.cancelAnimationFrame = prev.cancelAnimationFrame;
      g.HTMLElement = prev.HTMLElement;
    }
  });
});
