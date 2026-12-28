import { describe, expect, test } from "bun:test";
import type { AgentView, WorldSnapshot } from "../shared/types.ts";
import { buildProjectRoleMap, diffSnapshotRest, FullStreamTracker, parseStreamMode, projectWatchAgent, sameWatchAgent, WatchStreamTracker } from "./watch-stream.ts";
import { sameAgentView, sameValue } from "./world.ts";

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

  test("sameWatchAgent 구조 비교로 유휴 틱에서 JSON.stringify 를 호출하지 않고 needSnapshot=false 일 때 snapshot 생성을 생략한다", () => {
    const tracker = new WatchStreamTracker();
    const snap1 = makeSnapshot([makeAgent()], 1_000);
    const init = tracker.diff(snap1, false);
    expect(init.snapshot).toBeDefined();

    const origStringify = JSON.stringify;
    let stringifyCalls = 0;
    JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
      stringifyCalls += 1;
      return origStringify(...args);
    }) as typeof JSON.stringify;
    try {
      const idle = tracker.diff(makeSnapshot([makeAgent({ logUpdatedAt: 2_000 })], 2_000), true, false);
      expect(idle.dirty).toBe(false);
      expect(idle.snapshot).toBeUndefined();
      expect(stringifyCalls).toBe(0);

      const withSnap = tracker.diff(makeSnapshot([makeAgent({ logUpdatedAt: 3_000 })], 3_000), true, true);
      expect(withSnap.dirty).toBe(false);
      expect(withSnap.snapshot?.agents).toHaveLength(1);
      expect(stringifyCalls).toBe(0);
    } finally {
      JSON.stringify = origStringify;
    }

    const a = projectWatchAgent(makeAgent({ status: "done", logUpdatedAt: 100 }));
    const b = projectWatchAgent(makeAgent({ status: "done", logUpdatedAt: 200 }));
    expect(sameWatchAgent(a, b)).toBe(true);
    expect(sameWatchAgent(a, projectWatchAgent(makeAgent({ status: "done", title: "변경됨" })))).toBe(false);
    expect(sameWatchAgent(a, projectWatchAgent(makeAgent({ status: "done" }), undefined, "worker"))).toBe(false);
  });

  test("프로젝트 반장(leader)·워커(worker)·단독(생략) 역할을 경량 투영하고 역할 변경 시에만 패치를 발행한다", () => {
    const tracker = new WatchStreamTracker();
    const agents = [
      makeAgent({ id: "w1:leader", name: "lead-1" }),
      makeAgent({ id: "w1:worker", name: "work-1" }),
      makeAgent({ id: "w1:solo", name: "solo-1" }),
    ];
    const projects: NonNullable<WorldSnapshot["projects"]> = [
      {
        id: "p1",
        name: "마을 A",
        repos: [{ path: "/tmp/repo-a", label: "a" }],
        coordinatorPaneId: "w1:leader",
        // 같은 paneId 가 코디네이터와 멤버에 중복돼도 leader 가 우선해야 한다.
        members: [
          { paneId: "w1:leader", role: "중복", joinedAt: 1 },
          { paneId: "w1:worker", role: "백엔드", joinedAt: 1 },
        ],
        autoReport: true,
        quietWorkerPush: true,
        createdAt: 1,
        updatedAt: 1,
      },
    ];

    expect(buildProjectRoleMap(undefined)).toBeNull();
    expect(buildProjectRoleMap([])).toBeNull();
    const roleMap = buildProjectRoleMap(projects)!;
    expect(roleMap.get("w1:leader")).toBe("leader");
    expect(roleMap.get("w1:worker")).toBe("worker");
    expect(roleMap.get("w1:solo")).toBeUndefined();

    // 1) 초기 스냅샷: 반장=leader, 워커=worker, 단독=필드 생략
    const init = tracker.diff(makeSnapshot(agents, 1_000, { projects }), false);
    expect(init.snapshot.agents.map((a) => [a.id, a.projectRole])).toEqual([
      ["w1:leader", "leader"],
      ["w1:worker", "worker"],
      ["w1:solo", undefined],
    ]);
    expect("projectRole" in init.snapshot.agents[2]!).toBe(false);

    // 2) 같은 불변 projects 참조로 유휴 틱 → dirty=false, 패치 0건
    const idle = tracker.diff(makeSnapshot(agents, 2_000, { projects }), true, false);
    expect(idle.dirty).toBe(false);
    expect(idle.patch.agents).toEqual([]);

    // 3) 워커가 반장으로 승격되고 기존 반장이 탈퇴 → 역할이 바뀐 2건만 패치에 실린다.
    const promoted: NonNullable<WorldSnapshot["projects"]> = [
      {
        ...projects[0]!,
        coordinatorPaneId: "w1:worker",
        members: [],
        updatedAt: 3,
      },
    ];
    const changed = tracker.diff(makeSnapshot(agents, 3_000, { projects: promoted }), true, false);
    expect(changed.dirty).toBe(true);
    expect(changed.patch.agents.map((a) => [a.id, a.projectRole])).toEqual([
      ["w1:leader", undefined],
      ["w1:worker", "leader"],
    ]);
  });
});

describe("전체 SSE 스트림 증분 추적(FullStreamTracker · diffSnapshotRest)", () => {
  test("유휴 틱에서 JSON.stringify 0회·dirty=false 를 유지하고 바뀐 최상위 필드만 패치에 싣는다", () => {
    const tracker = new FullStreamTracker();
    const baseSnap = makeSnapshot([makeAgent()], 1_000, {
      herdr: false,
      herdrError: { ko: "연결 끊김", en: "disconnected" },
      session: "dev",
      reservedNames: ["agy-1"],
    });
    expect(tracker.diff(baseSnap, false).dirty).toBe(true);

    const origStringify = JSON.stringify;
    let stringifyCalls = 0;
    JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
      stringifyCalls += 1;
      return origStringify(...args);
    }) as typeof JSON.stringify;
    try {
      // 동일 내용 + logUpdatedAt 만 바뀐 경우: dirty=false, JSON.stringify 0회
      const unchanged = tracker.diff(
        makeSnapshot([makeAgent({ logUpdatedAt: 2_000 })], 2_000, {
          herdr: false,
          herdrError: { ko: "연결 끊김", en: "disconnected" },
          session: "dev",
          reservedNames: ["agy-1"],
        }),
        true,
      );
      expect(unchanged.dirty).toBe(false);
      expect(unchanged.patch).toBeUndefined();
      expect(stringifyCalls).toBe(0);

      // usage 만 바뀌면 패치에 workspaces·tabs·panes·reservedNames 없이 usage 만 담긴다.
      const usageChanged = tracker.diff(
        makeSnapshot([makeAgent()], 3_000, {
          herdr: false,
          herdrError: { ko: "연결 끊김", en: "disconnected" },
          session: "dev",
          reservedNames: ["agy-1"],
          usage: [{ vendor: "agy", windows: [{ usedPct: 25 }] }],
        }),
        true,
      );
      expect(usageChanged.dirty).toBe(true);
      expect(usageChanged.patch).toEqual({
        at: 3_000,
        order: ["w1:p1"],
        agents: [],
        usage: [{ vendor: "agy", windows: [{ usedPct: 25 }] }],
      });
      expect(stringifyCalls).toBe(0);
    } finally {
      JSON.stringify = origStringify;
    }

    // 선택 필드(herdrError·session)가 undefined 로 사라지면 null 패치를 내려 클라이언트 옛 값을 지우고, 다음 틱은 dirty=false 다.
    const cleared = tracker.diff(
      makeSnapshot([makeAgent()], 4_000, {
        herdr: true,
        herdrError: undefined,
        session: undefined,
        reservedNames: ["agy-1"],
        usage: [{ vendor: "agy", windows: [{ usedPct: 25 }] }],
      }),
      true,
    );
    expect(cleared.dirty).toBe(true);
    expect(cleared.patch).toEqual({
      at: 4_000,
      order: ["w1:p1"],
      agents: [],
      herdr: true,
      herdrError: null as unknown as WorldSnapshot["herdrError"],
      session: null as unknown as WorldSnapshot["session"],
    });

    const settled = tracker.diff(
      makeSnapshot([makeAgent()], 5_000, {
        herdr: true,
        herdrError: undefined,
        session: undefined,
        reservedNames: ["agy-1"],
        usage: [{ vendor: "agy", windows: [{ usedPct: 25 }] }],
      }),
      true,
    );
    expect(settled.dirty).toBe(false);
  });

  test("sameValue 는 NaN 을 동등하게 다루고 diffSnapshotRest 는 캐시 복제로 제자리 변이 오염을 막는다", () => {
    expect(sameValue(Number.NaN, Number.NaN)).toBe(true);
    expect(sameValue({ v: Number.NaN }, { v: Number.NaN })).toBe(true);
    expect(sameValue(0, -0)).toBe(true);

    const ws = [{ id: "w1", number: 1, label: "a", focused: true, managed: true }];
    const first = diffSnapshotRest(undefined, {
      herdr: true,
      control: true,
      workspaces: ws,
      tabs: [],
      panes: [],
      usage: [],
    });
    // 원본 배열을 제자리 변이해도 캐시(stored)가 오염되지 않아 변경을 감지한다.
    ws[0]!.label = "mutated";
    const second = diffSnapshotRest(first.stored, {
      herdr: true,
      control: true,
      workspaces: ws,
      tabs: [],
      panes: [],
      usage: [],
    });
    expect(second.changed).toBe(true);
    expect(second.patch.workspaces?.[0]?.label).toBe("mutated");
  });

  test("diffSnapshotRest 는 불변 projects 참조를 복제 없이 유지해 유휴 틱에서 O(1) 통과하고 교체 시 패치를 만든다", () => {
    const projects: NonNullable<WorldSnapshot["projects"]> = [
      {
        id: "p1",
        name: "마을 A",
        repos: [{ path: "/tmp/repo-a", label: "a" }],
        coordinatorPaneId: "w1:p0",
        members: [{ paneId: "w1:p1", role: "백엔드", joinedAt: 1 }],
        autoReport: true,
        quietWorkerPush: true,
        createdAt: 1,
        updatedAt: 1,
      },
    ];

    const first = diffSnapshotRest(undefined, {
      herdr: true,
      control: true,
      workspaces: [],
      tabs: [],
      panes: [],
      usage: [],
      projects,
    });
    expect(first.changed).toBe(true);
    expect(first.stored.projects).toBe(projects);

    // 같은 불변 projects 참조로 유휴 틱 호출 → 참조 유지 + changed=false
    const idle = diffSnapshotRest(first.stored, {
      herdr: true,
      control: true,
      workspaces: [],
      tabs: [],
      panes: [],
      usage: [],
      projects,
    });
    expect(idle.changed).toBe(false);
    expect(idle.patch).toEqual({});
    expect(idle.stored.projects).toBe(projects);

    // 새 불변 projects 배열로 교체 → changed=true 및 패치 생성 + 새 참조 저장
    const nextProjects: NonNullable<WorldSnapshot["projects"]> = [
      { ...projects[0]!, name: "마을 A (수정)", updatedAt: 2 },
    ];
    const updated = diffSnapshotRest(idle.stored, {
      herdr: true,
      control: true,
      workspaces: [],
      tabs: [],
      panes: [],
      usage: [],
      projects: nextProjects,
    });
    expect(updated.changed).toBe(true);
    expect(updated.patch.projects).toBe(nextProjects);
    expect(updated.stored.projects).toBe(nextProjects);

    // 교체 후 같은 새 참조로 재호출 → 다시 유휴 통과
    const settled = diffSnapshotRest(updated.stored, {
      herdr: true,
      control: true,
      workspaces: [],
      tabs: [],
      panes: [],
      usage: [],
      projects: nextProjects,
    });
    expect(settled.changed).toBe(false);
    expect(settled.stored.projects).toBe(nextProjects);
  });

  test("sameValue 와 sameAgentView 는 Object.keys 배열 할당 없이 undefined·NaN·null-prototype·logUpdatedAt 의미론을 정확히 비교한다", () => {
    const origKeys = Object.keys;
    let keysCalls = 0;
    Object.keys = ((...args: Parameters<typeof Object.keys>) => {
      keysCalls += 1;
      return origKeys(...args);
    }) as typeof Object.keys;
    try {
      const a = makeAgent({
        paneLabel: undefined,
        ask: {
          card: 1,
          questions: [{ kind: "choice", multiSelect: false, question: "진행할까요?", options: [{ label: "예", description: undefined }] }],
        },
        pending: { tool: "Bash", detail: "git status", asksUser: false, at: "2026-12-18T00:00:00Z" },
      });
      const b: AgentView = structuredClone(a);
      delete b.paneLabel;
      delete b.ask!.questions[0]!.options[0]!.description;
      b.logUpdatedAt = 999_999;

      expect(sameAgentView(a, b)).toBe(true);
      expect(sameValue({ x: Number.NaN, y: undefined }, { x: Number.NaN })).toBe(true);
      expect(sameValue({ x: 1 }, { x: 1, extra: "v" })).toBe(false);
      expect(sameValue({ x: 1, extra: "v" }, { x: 1 })).toBe(false);

      // 프로토타입 키(toString)가 own 프로퍼티로 들어온 경우와 null-prototype 객체도 정확히 구분한다.
      const protoOwn = { toString: "custom" };
      expect(sameValue({}, protoOwn)).toBe(false);
      expect(sameValue(protoOwn, {})).toBe(false);
      const nullProtoA = Object.assign(Object.create(null), { k: [1, { n: Number.NaN }] });
      const nullProtoB = Object.assign(Object.create(null), { k: [1, { n: Number.NaN }] });
      expect(sameValue(nullProtoA, nullProtoB)).toBe(true);

      // diffSnapshotRest 역시 유휴 비교 중 Object.keys 를 호출하지 않는다.
      const r1 = diffSnapshotRest(undefined, { herdr: true, control: true, workspaces: [], tabs: [], panes: [], usage: [] });
      const r2 = diffSnapshotRest(r1.stored, { herdr: true, control: true, workspaces: [], tabs: [], panes: [], usage: [] });
      expect(r2.changed).toBe(false);

      expect(keysCalls).toBe(0);
    } finally {
      Object.keys = origKeys;
    }
  });

  test("FullStreamTracker 는 불변(frozen) AgentView 의 참조를 그대로 보관해 다음 유휴 틱에서 O(1) 참조 동일로 통과하고 가변 뷰는 방어 복제한다", () => {
    const tracker = new FullStreamTracker();
    const frozenAgent = Object.freeze({
      ...makeAgent({ id: "p-frozen" }),
      recent: Object.freeze([Object.freeze({ kind: "text" as const, name: "", text: "고정 응답", at: "2026-12-18T00:00:00Z" })]) as unknown as AgentView["recent"],
    });
    const mutableAgent = makeAgent({ id: "p-mutable" });

    expect(tracker.diff(makeSnapshot([frozenAgent, mutableAgent], 1_000), false).dirty).toBe(true);

    // 내부 캐시에 frozenAgent 는 동일 참조가 그대로 보관되고, mutableAgent 는 복제본이 보관된다.
    const sent = (tracker as unknown as { sentAgents: Map<string, AgentView> }).sentAgents;
    expect(sent.get("p-frozen")).toBe(frozenAgent);
    expect(sent.get("p-mutable")).not.toBe(mutableAgent);

    // 같은 frozenAgent 참조로 유휴 틱 통과 → dirty=false, 참조 유지
    const idle = tracker.diff(makeSnapshot([frozenAgent, mutableAgent], 2_000), true);
    expect(idle.dirty).toBe(false);
    expect(sent.get("p-frozen")).toBe(frozenAgent);

    // mutableAgent 의 recent 를 제자리 변이해도 방어 복제 덕분에 변경을 놓치지 않는다.
    mutableAgent.recent[0]!.error = true;
    const mutated = tracker.diff(makeSnapshot([frozenAgent, mutableAgent], 3_000), true);
    expect(mutated.dirty).toBe(true);
    expect(mutated.patch?.agents.map((a) => a.id)).toEqual(["p-mutable"]);
  });
});
