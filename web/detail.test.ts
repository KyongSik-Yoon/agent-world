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
  hasAttribute(k: string): boolean {
    return k in this.attrs;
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
  contains(node: unknown): boolean {
    if (node === this) return true;
    return this.childNodes.some((c) => c instanceof MiniNode && c.contains(node));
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
    };

    const store = new Map<string, string>();
    let setItemCalls = 0;
    const body = new MiniNode("body");
    const docListeners: Record<string, Array<(e?: unknown) => void>> = {};
    const winListeners: Record<string, Array<(e?: unknown) => void>> = {};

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
      addEventListener: (t: string, fn: (e?: unknown) => void) => {
        (docListeners[t] ??= []).push(fn);
      },
      removeEventListener: (t: string, fn: (e?: unknown) => void) => {
        docListeners[t] = (docListeners[t] ?? []).filter((x) => x !== fn);
      },
      querySelector: () => null,
      hasFocus: () => true,
    };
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

  test("상태 창 닫기 및 setDock(null) 시 초안은 저장되되 input.value·첨부 이미지·확대 모달·알림·skills 가 정리되고 재오픈 시 초안이 복원된다", async () => {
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

      // 2) 상태 창 닫기(selectedId === null) -> 초안 저장 + 입력창·첨부·모달·note·skills 모두 정리
      panel.render(snap, null);
      expect(JSON.parse(env.store.get(COMPOSE_DRAFTS_KEY)!).p1.text).toBe("/te");
      expect(internal.input.value).toBe("");
      expect(internal.shots.length).toBe(0);
      expect(internal.shotsEl.hidden).toBe(true);
      expect(internal.shotDlg).toBeNull();
      expect(revoked).toContain(url1);
      expect(internal.note.textContent).toBe("");
      expect(internal.note.hidden).toBe(true);
      expect(internal.skills.isOpen).toBe(false);
      expect(internal.skills.agent).toBeNull();

      // 3) a1 재오픈 시 저장된 초안이 복원된다.
      panel.render(snap, "a1");
      expect(internal.input.value).toBe("/te");
      expect(internal.skills.agent).toBe("a1");

      // 4) 읽기 전용 전환(setDock(null) 경로)에서도 동일하게 초안 저장 후 입력·첨부·모달·note·skills 정리 및 복원
      internal.input.value = "/ro";
      internal.input.dispatch("input");
      expect(internal.skills.isOpen).toBe(true);
      internal.setNote("읽기 전용 전 오류", "err");
      const img2 = new File([new Uint8Array([4, 5, 6])], "b.png", { type: "image/png" });
      expect(internal.attach([img2])).toBe(true);
      const url2 = internal.shots[0]!.url!;
      internal.openShotPreview(url2);
      expect(internal.shotDlg).not.toBeNull();

      panel.render({ ...snap, control: false }, "a1", true);
      expect(JSON.parse(env.store.get(COMPOSE_DRAFTS_KEY)!).p1.text).toBe("/ro");
      expect(internal.input.value).toBe("");
      expect(internal.shots.length).toBe(0);
      expect(internal.shotsEl.hidden).toBe(true);
      expect(internal.shotDlg).toBeNull();
      expect(revoked).toContain(url2);
      expect(internal.note.textContent).toBe("");
      expect(internal.note.hidden).toBe(true);
      expect(internal.skills.isOpen).toBe(false);
      expect(internal.skills.agent).toBeNull();

      // 다시 제어 가능 상태로 돌아오면 초안이 복원된다.
      panel.render(snap, "a1", true);
      expect(internal.input.value).toBe("/ro");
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

      // 1) 초기 렌더(기본 펼침 상태) 후 사용자가 '접기' 단추를 눌러 접은 상태(.prose.clamp)로 만든다.
      const reply40 = Array.from({ length: 40 }, (_, i) => `응답 줄 ${i + 1}`).join("\n");
      const reply60 = `${reply40}\n${Array.from({ length: 20 }, (_, i) => `꼬리 토큰 ${i + 41}`).join("\n")}`;

      panel.render(makeSnap("working", reply40), "a1");
      const openSection = internal.sectionOf.reply!.el;
      const collapseBtn = openSection.children[0]!.children.find((c) => c.tagName === "BUTTON" && c.textContent.includes("접기"))!;
      collapseBtn.dispatch("click");
      expect(internal.open.reply).toBe(false);

      const firstSection = internal.sectionOf.reply!.el;
      expect(firstSection.textContent).not.toContain("응답 줄 40");

      // 꼬리에 20줄이 더 붙어도 상단 32줄이 동일하므로 <section> DOM 이 그대로 재사용된다.
      panel.render(makeSnap("working", reply60), "a1");
      expect(internal.sectionOf.reply!.el).toBe(firstSection);
      expect(internal.sectionOf.reply!.displayText).toBe(reply60);

      // 재사용된 섹션의 복사 버튼을 눌러도 최신 원문(60줄 전체)이 복사된다.
      const head = firstSection.children[0]!;
      const copyBtn = head.children.find((c) => c.tagName === "BUTTON" && c.textContent.includes("복사"))!;
      copyBtn.dispatch("click");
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
      const expandBtn = clampedSection.children[0]!.children.find((c) => c.tagName === "BUTTON" && c.textContent.includes("펼치기"))!;
      expandBtn.dispatch("click");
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
});
