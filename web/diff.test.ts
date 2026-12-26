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
    const names = ["document", "window", "localStorage", "fetch", "location", "ResizeObserver", "matchMedia", "visualViewport"];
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
});
