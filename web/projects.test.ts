import { describe, expect, test } from "bun:test";
import type { AgentView, ProjectSummary, WorldSnapshot } from "../shared/types.ts";
import { FullStreamTracker } from "../server/watch-stream.ts";
import { projectAttentionCount } from "./projects.ts";

function makeAgent(id: string, status: AgentView["status"]): AgentView {
  return {
    id,
    paneId: id,
    vendor: "claude",
    workspaceId: "ws-1",
    workspaceLabel: "app",
    workspaceNumber: 1,
    title: id,
    status,
    statusSource: "herdr",
    focused: false,
    cwd: "/tmp/app",
    hasLog: false,
    recent: [],
    statusSince: 1000,
    subagents: 0,
  };
}

describe("projectAttentionCount", () => {
  test("코디네이터와 소속 워커 중 blocked·done 인 에이전트 수만 집계한다", () => {
    const project: ProjectSummary = {
      id: "p-1",
      name: "결제 개편",
      repos: [{ path: "/tmp/app" }],
      coordinatorPaneId: "coord",
      members: [
        { paneId: "w-1", role: "API", joinedAt: 1 },
        { paneId: "w-2", role: "UI", joinedAt: 2 },
        { paneId: "w-3", role: "QA", joinedAt: 3 },
      ],
      autoReport: true,
      createdAt: 1,
      updatedAt: 1,
    };
    const agents = [
      makeAgent("coord", "done"),
      makeAgent("w-1", "blocked"),
      makeAgent("w-2", "working"),
      makeAgent("w-3", "idle"),
      makeAgent("outsider", "blocked"),
    ];
    expect(projectAttentionCount(project, agents)).toBe(2);
  });
});

describe("FullStreamTracker 프로젝트 경량 패치 불변식", () => {
  test("projects 배열이 바뀌지 않은 유휴 틱에서는 dirty=false 로 SSE 전송을 0회로 유지한다", () => {
    const tracker = new FullStreamTracker();
    const projects: ProjectSummary[] = [
      {
        id: "p-1",
        name: "멀티레포",
        repos: [{ path: "/tmp/a" }, { path: "/tmp/b" }],
        coordinatorPaneId: "coord",
        members: [{ paneId: "w-1", joinedAt: 1 }],
        autoReport: true,
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const snap1: WorldSnapshot = {
      at: 1000,
      herdr: true,
      control: true,
      workspaces: [],
      tabs: [],
      panes: [],
      agents: [makeAgent("coord", "idle"), makeAgent("w-1", "idle")],
      usage: [],
      projects,
    };
    expect(tracker.diff(snap1, false).dirty).toBe(true);

    // 같은 projects 참조로 다음 틱이 오면 dirty=false 여야 한다.
    const snap2: WorldSnapshot = { ...snap1, at: 2000 };
    expect(tracker.diff(snap2, true).dirty).toBe(false);

    // 프로젝트 목록이 바뀌면 그 틱에서만 projects 패치를 내보낸다.
    const snap3: WorldSnapshot = {
      ...snap1,
      at: 3000,
      projects: [{ ...projects[0]!, name: "멀티레포 v2", updatedAt: 3000 }],
    };
    const diff3 = tracker.diff(snap3, true);
    expect(diff3.dirty).toBe(true);
    expect(diff3.patch?.projects?.[0]?.name).toBe("멀티레포 v2");
  });
});
