import { describe, expect, test } from "bun:test";

import { agyLook, shortModelLabel, tileLook } from "./brands.ts";

describe("agyLook 과 tileLook", () => {
  test("Orchestrator 힌트와 Helium 원소 체급을 타일 열쇠에 반영한다", () => {
    expect(agyLook("gemini-4-neon", true)).toEqual({ tier: "neon", orchestrator: true });
    expect(tileLook({ vendor: "agy", model: "gemini-4-neon", orchestrator: true })).toBe("agy-orch+neon");

    expect(agyLook("gemini-helium", true)).toEqual({ tier: "helium", orchestrator: true });
    expect(tileLook({ vendor: "agy", model: "gemini-helium", orchestrator: true })).toBe("agy-orch+helium");
    expect(tileLook({ vendor: "agy", model: "gemini-helium" })).toBe("agy+helium");

    expect(agyLook("gemini-pro-orchestrator-neon")).toEqual({ tier: "neon", orchestrator: true });
    expect(tileLook({ vendor: "agy", model: "gemini-pro-orchestrator-neon" })).toBe("agy-orch+neon");
    expect(tileLook({ vendor: "agy", model: "Orchestrator (Neon High → Helium High)" })).toBe("agy-orch+neon");
    expect(tileLook({ vendor: "agy", model: "gemini-pro-orchestrator" })).toBe("agy-orch+carbon");
  });
});

describe("shortModelLabel", () => {
  test("agy 의 Gemini 모델은 앞의 gemini- 만 떼고 3P·다른 하네스 모델명은 그대로 둔다", () => {
    expect(shortModelLabel("agy", "gemini-4-neon")).toBe("4-neon");
    expect(shortModelLabel("agy", "gemini-helium")).toBe("helium");
    expect(shortModelLabel("agy", "claude-opus-4-6")).toBe("claude-opus-4-6");
    expect(shortModelLabel("claude", "gemini-4-neon")).toBe("gemini-4-neon");
  });
});
