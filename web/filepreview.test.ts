import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { awaitReplyFiles, clearReplyCachesForTest, getCachedFullReply, getCachedReplyFiles, rememberFullReply, replyCacheKey, retryReplyFiles } from "./filepreview.ts";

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

describe("awaitReplyFiles", () => {
  const REPLY = "`web/a.ts` 를 고쳤습니다.";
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
  /** 화면이 그릴 때마다 하는 것처럼 부른다. */
  const draw = (who: object, reply = REPLY, still = () => true): void => void awaitReplyFiles(who, "a1", reply, still, () => (drawn += 1));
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
    [asked, online, drawn] = [0, false, 0];
    page.watchers.clear();
    page.visibilityState = "visible";
    world.document = page;
    world.fetch = (async () => {
      asked += 1;
      if (!online) throw new TypeError("Failed to fetch");
      return { ok: true, json: async () => ({ files: [] }) };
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
    retryReplyFiles();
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
    retryReplyFiles();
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
});
