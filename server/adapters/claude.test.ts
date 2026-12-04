import { describe, expect, test } from "bun:test";

import { claudeReader } from "./claude.ts";

describe("claudeReader continued-in", () => {
  test("continued-in 부기 행을 걸러내지 않고 새 세션 id 를 기록하며 즉시 ready 로 본다", () => {
    const nextId = "547e48ad-f3ba-4576-8956-f47585a204e8";
    const line = JSON.stringify({
      type: "continued-in",
      timestamp: "2026-12-04T07:11:27.119Z",
      sessionId: "c24a7798-93e8-4666-8e2d-6270202970be",
      continuedInSessionId: nextId,
    });
    expect(claudeReader.want?.(line)).toBe(true);
    const state = claudeReader.init();
    claudeReader.feed(state, JSON.parse(line), 0);
    expect(state.continuedIn).toBe(nextId);
    expect(claudeReader.ready(state)).toBe(true);
  });

  test("UUID 형식이 아닌 continuedInSessionId 는 무시한다", () => {
    const line = JSON.stringify({
      type: "continued-in",
      continuedInSessionId: "not-a-uuid",
    });
    const state = claudeReader.init();
    claudeReader.feed(state, JSON.parse(line), 0);
    expect(state.continuedIn).toBeUndefined();
    expect(claudeReader.ready(state)).toBe(false);
  });
});
