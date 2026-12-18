import { describe, expect, test } from "bun:test";
import type { AgentView, WorldSnapshot } from "../shared/types.ts";
import { parseStreamMode, projectWatchAgent, WatchStreamTracker } from "./watch-stream.ts";

function makeAgent(overrides: Partial<AgentView> = {}): AgentView {
  return {
    id: "w1:p1",
    vendor: "agy",
    paneId: "w1:p1",
    workspaceId: "w1",
    workspaceLabel: "jarvis",
    workspaceNumber: 1,
    name: "agy-1",
    title: "자비스 개발",
    status: "idle",
    statusSource: "herdr",
    focused: false,
    cwd: "/tmp/jarvis",
    hasLog: true,
    recent: [{ kind: "text", name: "", text: "이전 응답입니다.", at: "2026-12-18T00:00:00Z" }],
    lastReply: "이전 응답입니다.",
    statusSince: 1_000,
    logUpdatedAt: 1_000,
    subagents: 0,
    ...overrides,
  };
}

function makeSnapshot(agents: AgentView[], at = 1_000, extra: Partial<WorldSnapshot> = {}): WorldSnapshot {
  const base: WorldSnapshot = {
    at,
    herdr: true,
    control: true,
    workspaces: [{ id: "w1", number: 1, label: "jarvis", focused: true, managed: true }],
    tabs: [{ id: "w1:t1", workspaceId: "w1", label: "tab 1", number: 1 }],
    panes: [],
    agents,
    usage: [],
  };
  return Object.assign(base, extra);
}

describe("경량 보고 SSE 스트림(mode=watch)", () => {
  test("mode 쿼리 해석은 watch 만 경량 모드로 받고 나머지는 full 로 호환한다", () => {
    expect(parseStreamMode("watch")).toBe("watch");
    expect(parseStreamMode(" WATCH ")).toBe("watch");
    expect(parseStreamMode(null)).toBe("full");
    expect(parseStreamMode("")).toBe("full");
    expect(parseStreamMode("full")).toBe("full");
    expect(parseStreamMode("unknown")).toBe("full");
  });

  test("working 중 도구 호출·중간 텍스트·토큰·웹 메타 변화에는 패치를 보내지 않고 상태 전환 시에만 보낸다", () => {
    const tracker = new WatchStreamTracker();

    // 1) 초기 스냅샷: idle
    const init = tracker.diff(makeSnapshot([makeAgent()], 1_000), false);
    expect(init.dirty).toBe(true);
    expect(init.snapshot.agents[0]?.lastReply).toBe("이전 응답입니다.");
    expect(init.snapshot.agents[0]?.lastTextAt).toBe("2026-12-18T00:00:00Z");

    // 2) 유휴 상태에서 usage·tabs·focused·logUpdatedAt 만 바뀜 -> dirty=false (패치 0건)
    const idleNoise = tracker.diff(
      makeSnapshot(
        [makeAgent({ focused: true, contextTokens: 12345, logUpdatedAt: 2_000 })],
        2_000,
        { tabs: [{ id: "w1:t1", workspaceId: "w1", label: "changed tab", number: 1 }] },
      ),
      true,
    );
    expect(idleNoise.dirty).toBe(false);
    expect(idleNoise.patch.agents).toEqual([]);

    // 3) idle -> working 전환 -> 패치 1건
    const started = tracker.diff(makeSnapshot([makeAgent({ status: "working", statusSince: 3_000 })], 3_000), true);
    expect(started.dirty).toBe(true);
    expect(started.patch.agents).toHaveLength(1);
    expect(started.patch.agents[0]?.status).toBe("working");
    expect(started.patch.agents[0]?.lastReply).toBe("이전 응답입니다.");

    // 4) working 중 도구 호출·중간 텍스트·최종 텍스트 선행 기록이 와도 패치 0건
    const midWork = tracker.diff(
      makeSnapshot(
        [
          makeAgent({
            status: "working",
            contextTokens: 99_999,
            activity: { kind: "tool", name: "run_command", text: "gradle test", at: "2026-12-18T00:01:00Z" },
            recent: [
              { kind: "user", name: "", text: "고쳐 줘", at: "2026-12-18T00:00:30Z" },
              { kind: "tool", name: "run_command", text: "gradle test", at: "2026-12-18T00:01:00Z" },
              { kind: "text", name: "", text: "중간 안내입니다.", at: "2026-12-18T00:01:10Z" },
            ],
            lastReply: "중간 안내입니다.",
            logUpdatedAt: 4_000,
          }),
        ],
        4_000,
      ),
      true,
    );
    expect(midWork.dirty).toBe(false);
    expect(midWork.patch.agents).toEqual([]);

    // 5) working -> done 완료 전환 -> 최종 응답과 lastTextAt 을 실어 패치 1건
    const done = tracker.diff(
      makeSnapshot(
        [
          makeAgent({
            status: "done",
            recent: [
              { kind: "user", name: "", text: "고쳐 줘", at: "2026-12-18T00:00:30Z" },
              { kind: "text", name: "", text: "수정을 마쳤습니다.", at: "2026-12-18T00:01:20Z" },
            ],
            lastReply: "수정을 마쳤습니다.",
            logUpdatedAt: 5_000,
          }),
        ],
        5_000,
      ),
      true,
    );
    expect(done.dirty).toBe(true);
    expect(done.patch.agents).toHaveLength(1);
    expect(done.patch.agents[0]?.status).toBe("done");
    expect(done.patch.agents[0]?.lastReply).toBe("수정을 마쳤습니다.");
    expect(done.patch.agents[0]?.lastTextAt).toBe("2026-12-18T00:01:20Z");
    expect(done.patch.agents[0]?.logUpdatedAt).toBe(5_000);
  });

  test("컴팩션(compacted·summarized·lastCompact)과 확인 대기(blocked pending·ask) 필드를 정확히 투영한다", () => {
    const compacted = projectWatchAgent(
      makeAgent({
        status: "idle",
        summarized: true,
        recent: [
          { kind: "text", name: "", text: "직전 응답", at: "2026-12-18T00:00:00Z" },
          { kind: "compact", name: "", text: "요약됨", at: "2026-12-18T00:05:00Z" },
        ],
      }),
    );
    expect(compacted.summarized).toBe(true);
    expect(compacted.lastCompact).toBe(true);
    expect(compacted.lastTextAt).toBe("2026-12-18T00:00:00Z");

    const blocked = projectWatchAgent(
      makeAgent({
        status: "blocked",
        ask: {
          card: 1,
          questions: [{ kind: "choice", multiSelect: false, question: "계속 진행할까요?", options: [{ label: "예" }, { label: "아니오" }] }],
        },
        pending: {
          tool: "Bash",
          detail: "git push",
          asksUser: false,
          at: "2026-12-18T00:06:00Z",
        },
      }),
    );
    expect(blocked.status).toBe("blocked");
    expect(blocked.ask?.questions[0]?.question).toBe("계속 진행할까요?");
    expect(blocked.pending?.tool).toBe("Bash");
  });

  test("세션 추가·제거 시 order 변경을 감지해 패치를 발행한다", () => {
    const tracker = new WatchStreamTracker();
    tracker.diff(makeSnapshot([makeAgent({ id: "w1:p1" }), makeAgent({ id: "w2:p1" })], 1_000), false);

    const removed = tracker.diff(makeSnapshot([makeAgent({ id: "w1:p1" })], 2_000), true);
    expect(removed.dirty).toBe(true);
    expect(removed.patch.order).toEqual(["w1:p1"]);
    expect(removed.patch.agents).toEqual([]);
  });
});
