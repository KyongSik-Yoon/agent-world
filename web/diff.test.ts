import { describe, expect, test } from "bun:test";
import type { DiffView } from "../shared/diff.ts";
import type { AgentView } from "../shared/types.ts";

class MiniEl {
  tagName: string;
  className = "";
  attrs: Record<string, string> = {};
  dataset: Record<string, string> = {};
  children: Array<MiniEl | string> = [];
  parentNode: MiniEl | null = null;
  style: Record<string, string> = {};
  hidden = false;
  disabled = false;
  checked = false;
  tabIndex = 0;
  value = "";
  scrollTop = 0;
  clientHeight = 400;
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
  get isConnected(): boolean {
    let cur: MiniEl | null = this;
    while (cur) {
      if (cur.tagName === "BODY") return true;
      cur = cur.parentNode;
    }
    return false;
  }
  get nextElementSibling(): MiniEl | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.children.indexOf(this);
    for (let i = idx + 1; i < this.parentNode.children.length; i += 1) {
      const c = this.parentNode.children[i];
      if (c instanceof MiniEl) return c;
    }
    return null;
  }
  get lastElementChild(): MiniEl | null {
    for (let i = this.children.length - 1; i >= 0; i -= 1) {
      const c = this.children[i];
      if (c instanceof MiniEl) return c;
    }
    return null;
  }
  dispatchEvent(e: { type: string }): boolean {
    for (const fn of this.listeners[e.type] ?? []) fn(e);
    return true;
  }
  setAttribute(k: string, v: string): void {
    this.attrs[k] = v;
    if (k === "hidden") this.hidden = true;
  }
  toggleAttribute(k: string, force?: boolean): boolean {
    const on = force ?? !(k in this.attrs);
    if (on) this.attrs[k] = "";
    else delete this.attrs[k];
    return on;
  }
  append(...nodes: Array<MiniEl | string>): void {
    for (const n of nodes) {
      if (n instanceof MiniEl) {
        if (n.tagName === "#FRAGMENT") {
          for (const sub of [...n.children]) this.append(sub);
          n.children = [];
        } else {
          n.remove();
          n.parentNode = this;
          this.children.push(n);
        }
      } else {
        this.children.push(n);
      }
    }
  }
  prepend(...nodes: Array<MiniEl | string>): void {
    for (let i = nodes.length - 1; i >= 0; i -= 1) {
      const n = nodes[i]!;
      if (n instanceof MiniEl) {
        n.remove();
        n.parentNode = this;
      }
      this.children.unshift(n);
    }
  }
  before(...nodes: Array<MiniEl | string>): void {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx < 0) return;
    for (const n of nodes) {
      if (n instanceof MiniEl) {
        n.remove();
        n.parentNode = this.parentNode;
      }
    }
    this.parentNode.children.splice(idx, 0, ...nodes);
  }
  after(...nodes: Array<MiniEl | string>): void {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx < 0) return;
    for (const n of nodes) {
      if (n instanceof MiniEl) {
        n.remove();
        n.parentNode = this.parentNode;
      }
    }
    this.parentNode.children.splice(idx + 1, 0, ...nodes);
  }
  appendChild<T extends MiniEl | string>(node: T): T {
    this.append(node);
    return node;
  }
  replaceChildren(...nodes: Array<MiniEl | string>): void {
    for (const c of this.children) if (c instanceof MiniEl) c.parentNode = null;
    this.children = [];
    this.append(...nodes);
  }
  remove(): void {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }
  addEventListener(type: string, fn: (e?: unknown) => void): void {
    (this.listeners[type] ??= []).push(fn);
  }
  focus(): void {}
  showModal(): void {}
  close(): void {
    for (const fn of this.listeners.close ?? []) fn();
  }
  contains(node: unknown): boolean {
    if (node === this) return true;
    return this.children.some((c) => c instanceof MiniEl && c.contains(node));
  }
  getBoundingClientRect(): { top: number; bottom: number; left: number; right: number; width: number; height: number } {
    return { top: this.top, bottom: this.top + 20, left: 0, right: 400, width: 400, height: 20 };
  }
  querySelector(sel: string): MiniEl | null {
    const cls = sel.startsWith(".") ? sel.slice(1) : "";
    for (const c of this.children) {
      if (!(c instanceof MiniEl)) continue;
      if ((cls && c.classList.contains(cls)) || (!cls && c.tagName === sel.toUpperCase())) return c;
      const hit = c.querySelector(sel);
      if (hit) return hit;
    }
    return null;
  }
  querySelectorAll(sel: string): MiniEl[] {
    const out: MiniEl[] = [];
    const cls = sel.startsWith(".") ? sel.slice(1) : "";
    for (const c of this.children) {
      if (!(c instanceof MiniEl)) continue;
      if ((cls && c.classList.contains(cls)) || (!cls && c.tagName === sel.toUpperCase())) out.push(c);
      out.push(...c.querySelectorAll(sel));
    }
    return out;
  }
  get textContent(): string {
    return this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("");
  }
  set textContent(text: string) {
    this.children = [text];
  }
}

describe("DiffReader 미렌더 파일 댓글 이동(nextNote · wake)", () => {
  test("아직 그려지지 않은(!u.drawn) 파일의 댓글로 nextNote 이동 시 wake 이후 decorate 가 호출되어 댓글이 DOM 에 붙고 스크롤된다", async () => {
    const g = globalThis as Record<string, unknown>;
    const prev = {
      document: g.document,
      window: g.window,
      localStorage: g.localStorage,
      fetch: g.fetch,
      location: g.location,
      ResizeObserver: g.ResizeObserver,
      matchMedia: g.matchMedia,
      visualViewport: g.visualViewport,
      hasVv: "visualViewport" in g,
    };

    const store = new Map<string, string>();
    const body = new MiniEl("body");
    g.document = {
      documentElement: { lang: "ko" },
      visibilityState: "visible",
      hidden: false,
      activeElement: null,
      body,
      createElement: (tag: string) => new MiniEl(tag),
      createElementNS: (_ns: string, tag: string) => new MiniEl(tag),
      createDocumentFragment: () => new MiniEl("#fragment"),
      createTextNode: (text: string) => text,
    };
    g.window = { getSelection: () => null, addEventListener: () => {} };
    g.localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    };
    g.location = { hash: "", pathname: "/", search: "", reload: () => {} };
    g.ResizeObserver = class {
      observe(): void {}
      disconnect(): void {}
    };
    g.matchMedia = () => ({ matches: false });
    g.visualViewport = undefined;

    // 2개의 파일: 첫 번째 파일이 DRAW_ROWS(600)을 넘겨 두 번째 파일은 초기 drawSome 에서 미렌더(!drawn) 상태로 남는다.
    const bigLines = Array.from({ length: 650 }, (_, i) => `+line ${i + 1}`);
    const diffView: DiffView = {
      sig: "sig-1",
      base: "main",
      branch: "feat/test",
      files: [
        {
          path: "src/first.ts",
          status: "modified",
          add: 650,
          del: 0,
          hash: "h1",
          sha1: "sha1-1",
          sha256: "sha256-1",
          hunks: [{ o: 1, n: 1, head: "", lines: bigLines }],
        },
        {
          path: "src/second.ts",
          status: "modified",
          add: 2,
          del: 0,
          hash: "h2",
          sha1: "sha1-2",
          sha256: "sha256-2",
          hunks: [{ o: 1, n: 1, head: "", lines: ["+const x = 1;", "+const y = 2;"] }],
        },
      ],
    };

    // 두 번째 파일(미렌더 상태가 될 파일)의 줄에 초안 댓글을 미리 저장한다.
    store.set(
      "agent-world.diff-drafts",
      JSON.stringify({
        "/tmp/repo\nfeat/test": {
          at: Date.now(),
          text: "",
          notes: [{ path: "src/second.ts", rows: [{ k: "add", n: 1, t: "const x = 1;" }], body: "여기 확인 필요" }],
          seen: {},
        },
      }),
    );

    g.fetch = (async (url: string) => {
      if (String(url).includes("/api/diff/mr")) {
        return new Response(JSON.stringify({ why: "none" }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify(diffView), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;

    try {
      const { DiffReader } = await import("./diff.ts");
      const reader = new DiffReader();
      reader.canSend = () => true;
      reader.onSend = async () => {};
      const agent = { id: "a1", title: "테스트", vendor: "claude", status: "idle", cwd: "/tmp/repo", paneId: "p1" } as unknown as AgentView;
      reader.open(agent);
      for (let i = 0; i < 15; i += 1) await Promise.resolve();

      const internal = reader as unknown as {
        files: Array<{ f: { path: string }; drawn: boolean; folded: boolean }>;
        rowOf: WeakMap<object, MiniEl>;
        draft: () => { notes: object[] } | undefined;
        main: MiniEl;
        nextNote: () => void;
        drawTimer: ReturnType<typeof setTimeout> | undefined;
      };
      // 백그라운드 drawSome 타이머가 돌기 전에 second.ts 가 미렌더(!drawn) 상태임을 확인한다.
      clearTimeout(internal.drawTimer);
      const second = internal.files.find((u) => u.f.path === "src/second.ts")!;
      expect(second.drawn).toBe(false);
      expect(second.folded).toBe(false);
      const note = internal.draft()!.notes[0]!;
      expect(internal.rowOf.get(note)?.isConnected).toBe(false);

      // nextNote() 호출 → wake(second) 로 second.ts 가 그려지고 decorate() 로 댓글이 DOM 에 붙으며 스크롤된다.
      internal.nextNote();
      expect(second.drawn).toBe(true);
      const noteEl = internal.rowOf.get(note);
      expect(noteEl?.isConnected).toBe(true);
      expect(noteEl?.textContent).toContain("여기 확인 필요");

      // 스크롤 이동이 실제로 일어났는지(초기 0에서 보정됨) 확인한다.
      noteEl!.top = 500;
      internal.main.scrollTop = 0;
      internal.nextNote();
      expect(internal.main.scrollTop).toBeGreaterThan(0);

      (reader as unknown as { dlg?: MiniEl }).dlg?.close();
    } finally {
      g.document = prev.document;
      g.window = prev.window;
      g.localStorage = prev.localStorage;
      g.fetch = prev.fetch;
      g.location = prev.location;
      g.ResizeObserver = prev.ResizeObserver;
      g.matchMedia = prev.matchMedia;
      if (prev.hasVv) g.visualViewport = prev.visualViewport;
      else delete g.visualViewport;
    }
  });
});

describe("DiffReader 적던 줄 댓글 지키기와 답하러 가기", () => {
  const VIEW: DiffView = {
    sig: "sig-1",
    base: "main",
    branch: "feat/test",
    files: [{ path: "src/a.ts", status: "modified", add: 2, del: 0, hash: "h1", sha1: "s1", sha256: "s2", hunks: [{ o: 1, n: 1, head: "", lines: ["+const x = 1;", "+const y = 2;"] }] }],
  };
  const agent = { id: "a1", title: "테스트", vendor: "claude", status: "idle", cwd: "/tmp/repo", paneId: "p1" } as unknown as AgentView;
  interface Inside {
    dlg?: MiniEl;
    main: MiniEl;
    about: MiniEl;
    bar: MiniEl;
    files: Array<{ lines: object[] }>;
    pick: object | undefined;
    editRow: MiniEl | undefined;
    asked: object | undefined;
    ui: { count: MiniEl };
    desc: { src: object[]; mr: string; pick: object | undefined; edit: MiniEl | undefined; keepEdit: () => void };
    setPick: (pick: object | undefined) => void;
    draft: () => { notes: Array<{ path: string; body: string; mr?: string }> } | undefined;
  }
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 15; i += 1) await Promise.resolve();
  };

  async function withReader(run: (reader: import("./diff.ts").DiffReader, inside: Inside, doc: { activeElement: unknown }) => Promise<void> | void): Promise<void> {
    const g = globalThis as Record<string, unknown>;
    const names = ["document", "window", "localStorage", "fetch", "location", "ResizeObserver", "matchMedia", "getComputedStyle", "visualViewport"];
    const prev = names.map((n) => [n, n in g, g[n]] as const);
    const store = new Map<string, string>();
    const doc = {
      documentElement: { lang: "ko" },
      visibilityState: "visible",
      hidden: false,
      activeElement: null as unknown,
      body: new MiniEl("body"),
      createElement: (tag: string) => new MiniEl(tag),
      createElementNS: (_ns: string, tag: string) => new MiniEl(tag),
      createDocumentFragment: () => new MiniEl("#fragment"),
      createTextNode: (text: string) => text,
    };
    const focus = MiniEl.prototype.focus;
    MiniEl.prototype.focus = function (this: MiniEl) {
      doc.activeElement = this;
    };
    Object.assign(g, {
      document: doc,
      window: { getSelection: () => null, addEventListener: () => {} },
      localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) },
      location: { hash: "", pathname: "/", search: "", reload: () => {} },
      ResizeObserver: class {
        observe(): void {}
        disconnect(): void {}
      },
      matchMedia: () => ({ matches: false }),
      getComputedStyle: () => ({ lineHeight: "20px", paddingTop: "10px", paddingBottom: "10px" }),
      visualViewport: undefined,
      fetch: async (url: string) => new Response(JSON.stringify(String(url).includes("/api/diff/mr") ? { why: "none" } : VIEW), { status: 200, headers: { "content-type": "application/json" } }),
    });
    try {
      const { DiffReader } = await import("./diff.ts");
      const reader = new DiffReader();
      reader.canSend = () => true;
      reader.onSend = async () => {};
      reader.open(agent);
      await flush();
      const inside = reader as unknown as Inside;
      await run(reader, inside, doc);
      inside.dlg?.close();
    } finally {
      MiniEl.prototype.focus = focus;
      for (const [n, had, v] of prev) {
        if (had) g[n] = v;
        else delete g[n];
      }
    }
  }

  /** 첫 줄에 댓글 칸을 열고 글을 적는다. */
  async function write(inside: Inside, body: string): Promise<MiniEl> {
    const line = inside.files[0]!.lines[0]!;
    inside.setPick({ a: line, b: line });
    await flush();
    const input = inside.editRow!.querySelector("textarea")!;
    input.value = body;
    return input;
  }
  /** Esc 를 누른다. 창이 막지 않으면 브라우저처럼 닫는다. */
  function esc(inside: Inside): boolean {
    let stopped = false;
    const dlg = inside.dlg!;
    for (const fn of dlg.listeners.cancel ?? []) fn({ preventDefault: () => (stopped = true) });
    if (!stopped) dlg.close();
    return stopped;
  }

  test("보내는 단추는 휴대폰에 보일 짧은 글(data-short)을 달고, 읽어 주는 문구와 그림은 그대로 둔다", async () => {
    await withReader((_reader, inside) => {
      const send = inside.dlg!.querySelector(".foot-send")!;
      expect(send.attrs["data-short"]).toBe("보내기");
      expect(send.children.length).toBe(2); // 그림 + 문구
      expect(send.textContent).toBe("코멘트 보내기");
    });
  });

  test("줄 댓글 칸은 글 칸과 [달기][취소]를 한 상자(.compose)에 담고, 범위를 넓혀도 적던 글을 옮긴다", async () => {
    await withReader(async (_reader, inside) => {
      const input = await write(inside, "적던 말");
      const box = input.parentNode!;
      expect(box.className).toBe("compose");
      expect(box.parentNode).toBe(inside.editRow!);
      const acts = box.children[1] as MiniEl;
      expect(acts.className).toBe("compose-acts");
      expect(acts.children.map((c) => (c as MiniEl).textContent)).toEqual(["달기", "취소"]);

      const [a, b] = inside.files[0]!.lines;
      inside.setPick({ a: a!, b: b! });
      await flush();
      const wider = inside.editRow!.querySelector("textarea")!;
      expect(wider).not.toBe(input);
      expect(wider.value).toBe("적던 말");
    });
  });

  test("닫기 단추·바깥 클릭으로 닫아도 적던 댓글이 남아 다시 열면 보인다", async () => {
    await withReader(async (reader, inside) => {
      const ways = [
        (dlg: MiniEl) => dlg.querySelectorAll("button").find((b) => b.attrs["aria-label"] === "닫기")!.listeners.click![0]!(),
        (dlg: MiniEl) => dlg.listeners.click!.forEach((fn) => fn({ target: dlg, clientX: -10, clientY: -10 })),
      ];
      for (const [i, leave] of ways.entries()) {
        await write(inside, `적던 말 ${i}`);
        leave(inside.dlg!);
        expect(reader.isOpen).toBe(false);
        reader.open(agent);
        await flush();
        expect(inside.draft()!.notes.map((n) => n.body)).toContain(`적던 말 ${i}`);
        expect(inside.main.textContent).toContain(`적던 말 ${i}`);
        expect(inside.ui.count.textContent).toBe(`줄 댓글 ${i + 1}개`);
      }
    });
  });

  test("닫힘 이벤트보다 새 창이 먼저 열려도 적던 댓글이 남는다", async () => {
    await withReader(async (reader, inside) => {
      await write(inside, "적던 말");
      // 브라우저의 close 이벤트는 뒤늦게 온다.
      const old = inside.dlg!;
      const late = old.close;
      old.close = () => {};
      reader.open(agent);
      late.call(old);
      await flush();
      expect(reader.isOpen).toBe(true);
      expect(inside.draft()!.notes.map((n) => n.body)).toEqual(["적던 말"]);
    });
  });

  test("글이 있으면 첫 Esc 는 칸에서만 나오고, 다음 Esc 는 글을 남기고 닫는다. 빈 칸의 Esc 는 칸을 접는다", async () => {
    await withReader(async (reader, inside, doc) => {
      await write(inside, "  ");
      expect(esc(inside)).toBe(true);
      expect(inside.pick).toBeUndefined();
      expect(inside.draft()!.notes).toEqual([]);

      const input = await write(inside, "적던 말");
      expect(doc.activeElement).toBe(input);
      expect(esc(inside)).toBe(true);
      expect(reader.isOpen).toBe(true);
      expect(doc.activeElement).toBe(inside.main);
      expect(inside.editRow!.querySelector("textarea")!.value).toBe("적던 말");

      expect(esc(inside)).toBe(false);
      expect(reader.isOpen).toBe(false);
      reader.open(agent);
      await flush();
      expect(inside.draft()!.notes.map((n) => n.body)).toEqual(["적던 말"]);
    });
  });

  test("MR 설명에 적던 댓글도 창을 닫을 때 남는다", async () => {
    await withReader(async (reader, inside) => {
      const edit = new MiniEl("div");
      const input = new MiniEl("textarea");
      input.value = "설명에 적던 말";
      edit.append(input);
      Object.assign(inside.desc, { src: [{ k: "ctx", n: 1, t: "설명 첫 줄" }], mr: "MR !1", pick: { from: 1, to: 1 }, edit });
      inside.dlg!.close();
      reader.open(agent);
      await flush();
      expect(inside.draft()!.notes).toMatchObject([{ mr: "MR !1", body: "설명에 적던 말" }]);
    });
  });

  test("질문을 기다리는 동안 '답하러 가기'를 누르면 적던 것을 남기고 닫은 뒤 그 에이전트로 간다", async () => {
    await withReader(async (reader, inside) => {
      const went: Array<[string, boolean]> = [];
      reader.onAnswer = (a) => went.push([a.id, reader.isOpen]);
      inside.asked = { reply: undefined, started: true };
      reader.sync([{ ...agent, status: "blocked" } as AgentView]);
      const go = inside.bar.querySelector("button")!;
      expect(go.textContent).toBe("답하러 가기");
      await write(inside, "적던 말");
      go.listeners.click![0]!();
      expect(went).toEqual([["a1", false]]);
      reader.open(agent);
      await flush();
      expect(inside.draft()!.notes.map((n) => n.body)).toEqual(["적던 말"]);
    });
  });

  describe("글에서 고른 MR", () => {
    const labAgent = { ...agent, repo: { forge: "gitlab", host: "gitlab.example.com", path: "farm/barn" } } as AgentView;
    const review = (id: number, over: object = {}): DiffView["review"] => ({ forge: "gitlab", id, shown: true, picked: true, at: "abc123456", here: "main", ...over });
    const mrView = (id: number, over: object = {}): DiffView => ({ ...VIEW, sig: `mr-${id}`, branch: `feat/${id}`, review: review(id, over) });

    /** 서버 흉내: 부른 주소를 적고, 답은 시험이 정한다. hold 를 주면 풀 때까지 답하지 않는다. */
    async function withServer(answer: (q: URLSearchParams) => DiffView, run: (x: { reader: import("./diff.ts").DiffReader; inside: Inside & Record<string, MiniEl>; asked: URLSearchParams[]; hold: () => () => void }) => Promise<void>): Promise<void> {
      await withReader(async (reader, inside) => {
        const asked: URLSearchParams[] = [];
        let gate: Promise<void> | undefined;
        (globalThis as Record<string, unknown>).fetch = async (url: string) => {
          const q = new URL(String(url), "http://x").searchParams;
          const mr = String(url).includes("/api/diff/mr");
          q.set("api", mr ? "mr" : "diff");
          asked.push(q);
          if (!mr && gate) await gate;
          const id = Number(q.get("mr"));
          return new Response(JSON.stringify(mr ? (id > 0 && id !== 99 ? { mr: { forge: "gitlab", id, title: `제목 ${id}`, url: `https://gitlab.example.com/farm/barn/-/merge_requests/${id}`, body: "", target: "main", draft: false } } : { why: "failed" }) : answer(q)), { status: 200, headers: { "content-type": "application/json" } });
        };
        const hold = (): (() => void) => {
          let free = (): void => {};
          gate = new Promise((done) => (free = done));
          return () => {
            gate = undefined;
            free();
          };
        };
        await run({ reader, inside: inside as Inside & Record<string, MiniEl>, asked, hold });
      });
    }
    const both = (q: URLSearchParams): DiffView => (Number(q.get("mr")) > 0 ? mrView(Number(q.get("mr"))) : VIEW);
    const button = (el: MiniEl, label: string): MiniEl => el.querySelectorAll("button").find((b) => b.textContent === label)!;
    const settle = async (): Promise<void> => {
      for (let i = 0; i < 4; i += 1) await flush();
    };

    test("열려 있으면 같은 창에서 바로 불러오는 안내로 바꾸고, 고른 번호라고 밝혀 묻는다", async () => {
      await withServer(both, async ({ reader, inside, asked, hold }) => {
        const dlg = inside.dlg;
        const free = hold();
        reader.open(labAgent, { mr: 1398 });
        expect(inside.dlg).toBe(dlg);
        expect(inside.main.textContent).toBe("MR !1398 변경을 불러오는 중…");
        expect(Object.fromEntries(asked[0]!)).toMatchObject({ mr: "1398", explicit: "1" });
        // 불러오는 사이 같은 것을 또 눌러도 다시 묻지 않는다.
        reader.open(labAgent, { mr: 1398 });
        expect(asked.length).toBe(1);
        free();
        await settle();
        expect(inside.target!.textContent).toContain("선택한 MR !1398 의 변경입니다.");
        expect(inside.target!.textContent).not.toContain("이 세션이 읽고 있는");
        expect(inside.mrLink!.hidden).toBe(false);
        expect((inside.mrLink as unknown as { href: string }).href).toBe("https://gitlab.example.com/farm/barn/-/merge_requests/1398");
        expect(asked.filter((q) => q.get("api") === "mr").every((q) => q.get("explicit") === "1" && q.get("mr") === "1398")).toBe(true);
      });
    });

    test("GitHub 이면 PR 이라고 적는다", async () => {
      await withServer(both, async ({ reader, inside, hold }) => {
        inside.dlg!.close();
        const free = hold();
        reader.open({ ...labAgent, repo: { forge: "github", host: "github.com", path: "farm/barn" } } as AgentView, { mr: 42 });
        expect(inside.main.textContent).toBe("PR #42 변경을 불러오는 중…");
        free();
        await settle();
      });
    });

    test("폴더의 변경과 오가고, 세션이 읽는 MR 로도 돌아간다", async () => {
      const answer = (q: URLSearchParams): DiffView => {
        const mr = Number(q.get("mr") ?? 7);
        if (mr <= 0) return { ...VIEW, review: { forge: "gitlab", id: 7, shown: false } };
        return mr === 7 ? mrView(7, { picked: undefined }) : mrView(mr, { session: 7 });
      };
      await withServer(answer, async ({ reader, inside, asked }) => {
        reader.open(labAgent, { mr: 12 });
        await settle();
        const labels = (): string[] => inside.target!.querySelectorAll("button").map((b) => b.textContent);
        expect(labels()).toEqual(["폴더의 변경 보기", "MR !7 보기"]);

        button(inside.target!, "폴더의 변경 보기").listeners.click![0]!();
        await settle();
        expect(asked.findLast((q) => q.get("api") === "diff")!.get("mr")).toBe("-7");
        expect(asked.findLast((q) => q.get("api") === "diff")!.has("explicit")).toBe(false);
        expect(labels()).toEqual(["MR !7 보기", "MR !12 보기"]);

        button(inside.target!, "MR !7 보기").listeners.click![0]!();
        await settle();
        expect(inside.target!.textContent).toContain("이 세션이 읽고 있는 MR !7 의 변경입니다.");
        expect(labels()).toEqual(["폴더의 변경 보기", "MR !12 보기"]);

        button(inside.target!, "MR !12 보기").listeners.click![0]!();
        await settle();
        expect(inside.target!.textContent).toContain("선택한 MR !12 의 변경입니다.");
      });
    });

    test("적던 댓글은 그 변경의 것으로 남고, 다른 MR 의 초안과 섞이지 않는다", async () => {
      await withServer(both, async ({ reader, inside }) => {
        const bodies = (): string[] => inside.draft()!.notes.map((n) => n.body);
        await write(inside, "폴더에 적던 말");
        reader.open(labAgent, { mr: 12 });
        await settle();
        expect(bodies()).toEqual([]);
        await write(inside, "12 에 적던 말");
        reader.open(labAgent, { mr: 13 });
        await settle();
        expect(bodies()).toEqual([]);
        reader.open(labAgent, { mr: 12 });
        await settle();
        expect(bodies()).toEqual(["12 에 적던 말"]);
        expect(inside.main.textContent).toContain("12 에 적던 말");
        button(inside.target!, "폴더의 변경 보기").listeners.click![0]!();
        await settle();
        expect(bodies()).toEqual(["폴더에 적던 말"]);
      });
    });

    test("보내는 글은 지금 보는 MR 과 그 커밋을 못 박는다", async () => {
      await withServer(both, async ({ reader, inside }) => {
        const sent: string[] = [];
        reader.onSend = async (_a, text) => void sent.push(text);
        for (const id of [12, 13]) {
          reader.open(labAgent, { mr: id });
          await settle();
          await write(inside, `${id} 에 묻는 말`);
          (inside as unknown as { keepEdit: () => void }).keepEdit();
          await (inside as unknown as { send: () => Promise<void> }).send();
        }
        expect(sent.length).toBe(2);
        expect(sent[0]).toContain("MR !12 에 단 코멘트입니다.");
        expect(sent[0]).toContain("(MR !12)");
        expect(sent[0]).toContain("git show abc123456:<path>");
        expect(sent[0]).not.toContain("지금 리뷰하는");
        expect(sent[1]).toContain("(MR !13)");
        expect(sent[1]).toContain("13 에 묻는 말");
        expect(sent[1]).not.toContain("12 에 묻는 말");
      });
    });

    test("코드를 가져오지 못했으면 설명 칸을 열고, 설명도 못 읽었으면 저장소 주소로 바깥 링크를 만든다", async () => {
      const absent = (q: URLSearchParams): DiffView => (Number(q.get("mr")) > 0 ? { ...mrView(Number(q.get("mr")), { absent: true, at: undefined }), files: [] } : VIEW);
      await withServer(absent, async ({ reader, inside, asked }) => {
        reader.open(labAgent, { mr: 99 });
        await settle();
        expect(inside.dlg!.dataset.side).toBe("about");
        expect(inside.main.textContent).toContain("선택한 MR !99 의 코드를 가져오지 못했습니다.");
        expect(inside.mrLink!.hidden).toBe(false);
        expect((inside.mrLink as unknown as { href: string }).href).toBe("https://gitlab.example.com/farm/barn/-/merge_requests/99");
        // 다시 읽으면(R) 새로 받아 본다.
        const n = asked.length;
        (inside as unknown as { reload: () => void }).reload();
        expect(inside.main.textContent).toBe("MR !99 변경을 불러오는 중…");
        await settle();
        expect(Object.fromEntries(asked[n]!)).toMatchObject({ mr: "99", explicit: "1", fresh: "1" });
      });
    });

    test("늦게 온 앞 MR 의 답은 버린다", async () => {
      await withServer(both, async ({ reader, inside, hold }) => {
        const free = hold();
        reader.open(labAgent, { mr: 12 });
        reader.open(labAgent, { mr: 13 });
        free();
        await settle();
        expect(inside.target!.textContent).toContain("MR !13");
        expect(inside.target!.textContent).not.toContain("선택한 MR !12");
      });
    });
  });
});
