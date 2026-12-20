import { describe, expect, test } from "bun:test";

import { agyLook, tileLook } from "./brands.ts";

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
