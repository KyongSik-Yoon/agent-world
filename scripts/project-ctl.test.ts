import { describe, expect, test } from "bun:test";

import { buildSpawnBody, parseArgs } from "./project-ctl.ts";
import { screenTail, trustPromptDetail } from "../server/world-terminal.ts";

describe("project-ctl.ts 인자 파싱 및 spawn 요청 본문", () => {
  test("--trust 플래그가 지정된 경우에만 trust: true 를 싣고 미지정·false 시 생략한다", () => {
    const withTrust = parseArgs([
      "spawn",
      "--project",
      "proj-1",
      "--repo",
      "/tmp/repo",
      "--kind",
      "claude",
      "--model",
      "opus",
      "--effort",
      "high",
      "--worktree",
      "--branch",
      "feat/a",
      "--base",
      "main",
      "--trust",
      "--role",
      "백엔드",
      "--label",
      "wt-a",
      "--prompt",
      "구현해 줘",
    ]);
    expect(buildSpawnBody("proj-1", withTrust.flags)).toEqual({
      project: "proj-1",
      repo: "/tmp/repo",
      prompt: "구현해 줘",
      kind: "claude",
      model: "opus",
      effort: "high",
      role: "백엔드",
      label: "wt-a",
      branch: "feat/a",
      base: "main",
      worktree: true,
      trust: true,
      codeMode: false,
      twin: false,
      yolo: false,
    });

    const withoutTrust = parseArgs(["spawn", "--project", "proj-1", "--repo", "/tmp/repo", "--worktree", "--prompt", "hi"]);
    const bodyNoTrust = buildSpawnBody("proj-1", withoutTrust.flags);
    expect(bodyNoTrust.trust).toBeUndefined();
    expect(bodyNoTrust.worktree).toBe(true);

    const trustEqFalse = parseArgs(["spawn", "--project", "proj-1", "--repo", "/tmp/repo", "--trust=false", "--prompt", "hi"]);
    expect(buildSpawnBody("proj-1", trustEqFalse.flags).trust).toBeUndefined();

    const trustEqTrue = parseArgs(["spawn", "--project", "proj-1", "--repo", "/tmp/repo", "--trust=true", "--prompt", "hi"]);
    expect(buildSpawnBody("proj-1", trustEqTrue.flags).trust).toBe(true);
  });
});

describe("trustPromptDetail·screenTail 순수 판별", () => {
  test("Claude·AGY·Codex·Sakana 신뢰 승인 프롬프트를 감지하고 일반 화면·지나간 스크롤백은 무시한다", () => {
    const claudeTrust = [
      "────────────────────────────────────────",
      " Trust this repository?",
      " /tmp/repo",
      " ❯ No, exit",
      "   Yes, I trust this repository",
      " enter to confirm · esc to cancel",
    ].join("\n");
    expect(trustPromptDetail(claudeTrust)).toBe("Trust this repository?");

    const agyTrust = [
      "Accessing workspace:",
      "/home/sam/.herdr/worktrees/clara-apm/feat-x",
      "Do you trust the contents of this project?",
      "Antigravity CLI requires permission to read, edit, and execute files here.",
      "> Yes, I trust this folder",
      "  No, exit",
      "  ↑/↓ Navigate · enter Confirm",
      "   status 1",
      "   status 2",
      "   status 3",
    ].join("\n");
    expect(trustPromptDetail(agyTrust)).toBe("Do you trust the contents of this project?");

    const codexTrust = "Do you trust the contents of this directory?\n> Yes, I trust this directory\nenter to confirm";
    expect(trustPromptDetail(codexTrust)).toBe("Do you trust the contents of this directory?");

    const sakanaTrust = "Trust the contents of /tmp/repo? [y/N]";
    expect(trustPromptDetail(sakanaTrust)).toBe("Trust the contents of /tmp/repo? [y/N]");

    // 일반 질문 창이나 이미 지나간 오래된 신뢰 문구는 무시해야 한다.
    const normalAsk = "Question 1/1: 어떤 방식으로 할까요?\n> 1. A\n  ↑/↓ Navigate · enter Select · esc Skip";
    expect(trustPromptDetail(normalAsk)).toBeUndefined();

    const staleTrust = [
      "Trust this repository?",
      "Yes, I trust this repository",
      ...Array.from({ length: 15 }, (_, i) => `일반 응답 줄 ${i + 1}`),
    ].join("\n");
    expect(trustPromptDetail(staleTrust)).toBeUndefined();
  });

  test("screenTail 은 ANSI 이스케이프와 빈 줄을 걷어 내고 끝부분 요약만 남긴다", () => {
    const raw = "\x1b[31m에러 1\x1b[0m\n\n  \n줄 2\n줄 3\n줄 4\n";
    expect(screenTail(raw, 2, 100)).toBe("줄 3\n줄 4");
    expect(screenTail("\n   \n")).toBeUndefined();
    expect(screenTail("a".repeat(50), 5, 10)).toBe("a".repeat(10));
  });
});
