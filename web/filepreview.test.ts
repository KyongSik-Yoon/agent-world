import { beforeEach, describe, expect, it } from "bun:test";

// web/i18n.ts·web/key.ts 는 모듈 로드 시 document 와 location 을 읽는다.
if (typeof globalThis.document === "undefined") {
  (globalThis as unknown as { document: { documentElement: { lang: string } } }).document = {
    documentElement: { lang: "ko" },
  };
}
if (typeof globalThis.location === "undefined") {
  (globalThis as unknown as { location: { hash: string; pathname: string; search: string } }).location = {
    hash: "",
    pathname: "/",
    search: "",
  };
}
if (typeof globalThis.window === "undefined") {
  (globalThis as unknown as { window: { addEventListener: () => void } }).window = {
    addEventListener() {},
  };
}

const { clearReplyCachesForTest, getCachedFullReply, rememberFullReply, replyCacheKey } = await import("./filepreview.ts");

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
