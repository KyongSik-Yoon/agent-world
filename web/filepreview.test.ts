import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { FilePreviewModal, awaitFullReply, awaitReplyFiles, cancelReplyAwait, clearReplyCachesForTest, getCachedFullReply, getCachedReplyFiles, rememberFullReply, replyCacheKey, retryReplies } from "./filepreview.ts";

describe("replyCacheKey", () => {
  it("keeps short replies exact and compresses long replies to a fixed-size fingerprint", () => {
    const shortKey = replyCacheKey("a1", "hello world");
    expect(shortKey).toBe("a1\u000011\u0000hello world");

    const longA = "A".repeat(128 * 1024);
    const keyA = replyCacheKey("a1", longA);
    expect(keyA.length).toBeLessThan(300);

    // 변경 위치(앞/중간/뒤/길이)에 따라 키가 달라진다.
    const longHead = "B" + longA.slice(1);
    const longMid = longA.slice(0, 64 * 1024) + "B" + longA.slice(64 * 1024 + 1);
    const longTail = longA.slice(0, -1) + "B";
    const longLen = longA + "A";

    expect(replyCacheKey("a1", longHead)).not.toBe(keyA);
    expect(replyCacheKey("a1", longMid)).not.toBe(keyA);
    expect(replyCacheKey("a1", longTail)).not.toBe(keyA);
    expect(replyCacheKey("a1", longLen)).not.toBe(keyA);
    expect(replyCacheKey("a2", longA)).not.toBe(keyA);
  });
});

describe("fullReplyCache bounds", () => {
  beforeEach(() => {
    clearReplyCachesForTest();
  });

  it("evicts oldest entries beyond the 16-entry cap", () => {
    for (let i = 0; i < 18; i += 1) {
      rememberFullReply(`a-${i}`, `clip-${i}`, `full-${i}`);
    }
    expect(getCachedFullReply("a-0", "clip-0")).toBeUndefined();
    expect(getCachedFullReply("a-1", "clip-1")).toBeUndefined();
    expect(getCachedFullReply("a-2", "clip-2")).toBe("full-2");
    expect(getCachedFullReply("a-17", "clip-17")).toBe("full-17");
  });

  it("evicts oldest entries when total character budget (2M chars) is exceeded", () => {
    // 각 항목 512K자 → 4개면 2M자 이내, 5개째에 가장 오래된 항목이 밀려난다.
    const chunk = "x".repeat(512 * 1024);
    for (let i = 0; i < 4; i += 1) {
      rememberFullReply(`big-${i}`, `clip-${i}`, `${i}${chunk.slice(1)}`);
    }
    expect(getCachedFullReply("big-0", "clip-0")).toBeDefined();
    expect(getCachedFullReply("big-3", "clip-3")).toBeDefined();

    rememberFullReply("big-4", "clip-4", `4${chunk.slice(1)}`);
    expect(getCachedFullReply("big-0", "clip-0")).toBeUndefined();
    expect(getCachedFullReply("big-1", "clip-1")).toBeDefined();
    expect(getCachedFullReply("big-4", "clip-4")).toBeDefined();
  });
});

describe("awaitReplyFiles · awaitFullReply", () => {
  const REPLY = "`web/a.ts` 를 고쳤습니다.";
  const CLIPPED = "긴 응답의 앞부분…";
  const FULL = "긴 응답의 앞부분과 뒷부분";
  const world = globalThis as { fetch: typeof fetch; document?: unknown };
  const kept = { fetch: world.fetch, document: world.document };
  const page = {
    visibilityState: "visible",
    watchers: new Set<() => void>(),
    addEventListener: (_: string, f: () => void) => page.watchers.add(f),
    removeEventListener: (_: string, f: () => void) => page.watchers.delete(f),
    turn(state: "visible" | "hidden") {
      page.visibilityState = state;
      for (const f of [...page.watchers]) f();
    },
  };
  let asked = 0;
  let online = false;
  let drawn = 0;
  /** 서버가 지금 마지막 응답이라고 답하는 글. */
  let served = FULL;
  let got: string[] = [];
  /** 화면이 그릴 때마다 하는 것처럼 부른다. */
  const draw = (who: object, reply = REPLY, still = () => true): void => void awaitReplyFiles(who, "a1", reply, still, () => (drawn += 1));
  const drawLong = (who: object, still = () => true): void => void awaitFullReply(who, "a1", CLIPPED, still, (full) => got.push(full));
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 30; i += 1) await Promise.resolve();
  };
  const pass = async (ms: number): Promise<void> => {
    jest.advanceTimersByTime(ms);
    await settle();
  };

  beforeEach(() => {
    clearReplyCachesForTest();
    jest.useFakeTimers();
    [asked, online, drawn, served, got] = [0, false, 0, FULL, []];
    page.watchers.clear();
    page.visibilityState = "visible";
    world.document = page;
    world.fetch = (async (url: string) => {
      asked += 1;
      if (!online) throw new TypeError("Failed to fetch");
      return { ok: true, json: async () => (url.startsWith("/api/reply-text") ? { text: served } : { files: [] }) };
    }) as unknown as typeof fetch;
  });
  afterEach(() => {
    jest.useRealTimers();
    world.fetch = kept.fetch;
    if (kept.document === undefined) delete world.document;
    else world.document = kept.document;
  });

  it("받으면 한 번만 다시 그리고 기억한다", async () => {
    online = true;
    const who = {};
    draw(who);
    draw(who);
    await settle();
    expect([asked, drawn]).toEqual([1, 1]);
    expect(getCachedReplyFiles("a1", REPLY)).toEqual({ files: [] });
  });

  it("실패하면 쉬었다 묻고, 쉬는 동안에는 몇 번을 다시 그려도 묻지 않는다", async () => {
    const who = {};
    for (let i = 0; i < 50; i += 1) {
      draw(who);
      await settle();
    }
    expect(asked).toBe(1);
    const at: number[] = [];
    for (let s = 1; s <= 200; s += 1) {
      const before = asked;
      await pass(1000);
      if (asked > before) at.push(s);
    }
    expect(at).toEqual([3, 13, 43, 103, 163]);
    expect(drawn).toBe(0);
  });

  it("서버와 다시 이어지면 쉬던 것을 바로 묻는다", async () => {
    draw({});
    await settle();
    online = true;
    retryReplies();
    await settle();
    expect([asked, drawn]).toEqual([2, 1]);
    await pass(600_000);
    expect(asked).toBe(2);
  });

  it("화면이 가려져 있으면 보일 때까지 묻지 않는다", async () => {
    draw({});
    await settle();
    page.turn("hidden");
    await pass(3_600_000);
    retryReplies();
    await settle();
    expect(asked).toBe(1);
    online = true;
    page.turn("visible");
    await settle();
    expect([asked, drawn, page.watchers.size]).toEqual([2, 1, 0]);
  });

  it("그 응답을 더 보지 않으면 그만둔다", async () => {
    let looking = true;
    draw({}, REPLY, () => looking);
    await settle();
    looking = false;
    await pass(600_000);
    expect([asked, drawn]).toEqual([1, 0]);
  });

  it("다른 응답에 다녀와도 창마다 하나만 돈다", async () => {
    const who = {};
    const other = "`web/b.ts` 를 고쳤습니다.";
    for (let i = 0; i < 10; i += 1) for (const reply of [other, REPLY]) {
      draw(who, reply);
      await settle();
    }
    const before = asked;
    await pass(3000);
    expect(asked - before).toBe(1);
  });

  it("끊긴 채 연 긴 응답은 잘린 글을 전문으로 기억하지 않고, 다시 이어지면 뒷부분을 받는다", async () => {
    const who = {};
    for (let i = 0; i < 50; i += 1) {
      drawLong(who);
      await settle();
    }
    expect([asked, got, getCachedFullReply("a1", CLIPPED)]).toEqual([1, [], undefined]);
    await pass(3000);
    expect(asked).toBe(2);
    online = true;
    retryReplies();
    await settle();
    expect([asked, got, getCachedFullReply("a1", CLIPPED)]).toEqual([3, [FULL], FULL]);
    await pass(600_000);
    expect(asked).toBe(3);
  });

  it("그 사이 새로 온 응답의 글을 옛 응답의 전문으로 받지 않는다", async () => {
    let looking = true;
    [online, served] = [true, "전혀 다른 새 응답"];
    drawLong({}, () => looking);
    await settle();
    expect([asked, got, getCachedFullReply("a1", CLIPPED)]).toEqual([1, [], undefined]);
    // 새 상태가 와서 화면이 새 응답을 보면 옛 물음은 끝난다.
    looking = false;
    await pass(600_000);
    expect([asked, got]).toEqual([1, []]);
  });

  it("한 창이 파일 목록과 전문을 함께 기다려도 서로 끊지 않는다", async () => {
    const who = {};
    draw(who, CLIPPED);
    drawLong(who);
    await settle();
    online = true;
    retryReplies();
    await settle();
    expect([drawn, got]).toEqual([1, [FULL]]);
  });

  it("에이전트·응답 전환이나 취소 시 이전 대기 루프와 visibilitychange 리스너가 즉시 정리된다", async () => {
    const who = {};
    // 같은 창에서 여러 에이전트·응답을 연속 전환해도 대기 중인 visibilitychange 리스너는 1개만 남는다.
    for (let i = 0; i < 12; i += 1) {
      awaitReplyFiles(who, `a-${i}`, `\`web/f${i}.ts\` 수정`, () => true, () => (drawn += 1));
      await settle();
      expect(page.watchers.size).toBe(1);
    }

    // 창 닫기·전환 취소 호출 시 리스너가 즉시 0이 되고 시간이 지나도 재시도하지 않는다.
    const beforeCancel = asked;
    cancelReplyAwait(who);
    await settle();
    expect(page.watchers.size).toBe(0);
    await pass(120_000);
    expect(asked).toBe(beforeCancel);

    // 화면이 가려진(hidden) 상태에서 still() 이 false 가 되면 깨울 때 누수 없이 종료된다.
    let alive = true;
    awaitReplyFiles(who, "a-hidden", "`web/h.ts` 수정", () => alive, () => (drawn += 1));
    await settle();
    expect(page.watchers.size).toBe(1);
    page.turn("hidden");
    alive = false;
    await pass(3_000);
    expect(page.watchers.size).toBe(0);
  });
});

describe("FilePreviewModal fetchList 스테일 응답·abort 방지", () => {
  class MiniEl {
    tagName: string;
    className = "";
    attrs: Record<string, string> = {};
    children: Array<MiniEl | string> = [];
    hidden = false;
    disabled = false;
    scrollTop = 0;
    isConnected = true;
    listeners: Record<string, Array<(e?: unknown) => void>> = {};
    classList = {
      toggle: () => false,
    };
    constructor(tag: string) {
      this.tagName = tag.toUpperCase();
    }
    setAttribute(k: string, v: string): void {
      this.attrs[k] = v;
    }
    append(...nodes: Array<MiniEl | string>): void {
      for (const n of nodes) this.children.push(n);
    }
    replaceChildren(...nodes: Array<MiniEl | string>): void {
      this.children = [...nodes];
    }
    addEventListener(type: string, fn: (e?: unknown) => void): void {
      (this.listeners[type] ??= []).push(fn);
    }
    remove(): void {
      this.isConnected = false;
    }
    focus(): void {}
    showModal(): void {}
    close(): void {
      for (const fn of this.listeners.close ?? []) fn();
    }
    querySelectorAll(): MiniEl[] {
      return [];
    }
    get textContent(): string {
      return this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("");
    }
    set textContent(text: string) {
      this.children = [text];
    }
  }

  it("모달을 다시 열거나 닫으면 이전 fetchList 요청이 abort 되고 늦게 도착한 응답·오류가 새 모달을 덮어쓰지 않는다", async () => {
    const g = globalThis as Record<string, unknown>;
    const prev = { document: g.document, fetch: g.fetch, location: g.location, HTMLElement: g.HTMLElement };
    const body = new MiniEl("body");
    g.HTMLElement = MiniEl;
    g.document = {
      documentElement: { lang: "ko" },
      activeElement: null,
      body,
      createElement: (tag: string) => new MiniEl(tag),
      createElementNS: (_ns: string, tag: string) => new MiniEl(tag),
      createDocumentFragment: () => new MiniEl("#fragment"),
      createTextNode: (text: string) => text,
    };
    g.location = { hash: "", pathname: "/", search: "", reload: () => {} };

    const pending: Array<{ url: string; signal?: AbortSignal; resolve: (res: Response) => void; reject: (err: unknown) => void }> = [];
    g.fetch = ((input: unknown, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        pending.push({ url: String(input), signal: init?.signal ?? undefined, resolve, reject });
      })) as unknown as typeof fetch;

    try {
      clearReplyCachesForTest();
      const modal = new FilePreviewModal();
      const agent = { id: "a1", title: "에이전트", vendor: "claude", status: "done", cwd: "/tmp", lastReply: "first reply" } as unknown as import("../shared/types.ts").AgentView;

      // 1) 첫 openList 호출 -> fetchList 요청 1 대기
      modal.openList(agent);
      expect(pending.length).toBe(1);
      const req1 = pending[0]!;
      expect(req1.url).toContain("/api/reply-files?agent=a1");
      expect(req1.signal?.aborted).toBe(false);

      // 2) 같은 에이전트로 새 모달을 다시 열면 이전 fetchList 가 abort 되고 새 요청 2가 발행된다.
      modal.openList({ ...agent, lastReply: "second reply" });
      expect(req1.signal?.aborted).toBe(true);
      expect(pending.length).toBe(2);
      const req2 = pending[1]!;
      expect(req2.signal?.aborted).toBe(false);

      // 3) 이전 요청 1이 늦게 성공 응답을 돌려줘도 새 모달의 상태·파일 목록을 덮어쓰지 않는다.
      req1.resolve(
        new Response(JSON.stringify({ files: [{ path: "stale.ts", name: "stale.ts", rel: "stale.ts", ext: "ts", kind: "text", size: 10, mtime: 1 }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
      expect(pending.length).toBe(2); // stale.ts 에 대한 loadFile 이 호출되지 않음

      // 4) 모달을 닫으면 진행 중인 요청 2도 abort 되고, 뒤늦은 오류가 나도 무시된다.
      modal.close();
      expect(req2.signal?.aborted).toBe(true);
      req2.reject(new Error("aborted"));
      await Promise.resolve();
      expect(modal.isOpen).toBe(false);
    } finally {
      g.document = prev.document;
      g.fetch = prev.fetch;
      g.location = prev.location;
      g.HTMLElement = prev.HTMLElement;
    }
  });
});
