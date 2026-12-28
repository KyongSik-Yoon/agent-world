import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AgentStatus, AgentView, WorldSnapshot } from "../shared/types.ts";
import { Pusher, suppressedWorkerDone } from "./push.ts";
import {
  PROJECT_INSTRUCTIONS_MAX,
  PROJECT_MEMORY_MAX,
  ProjectError,
  ProjectReporter,
  ProjectStore,
  buildCoordinatorBrief,
  buildWorkerBrief,
  projectRoutes,
  writeClaudeMcpConfig,
  type ControlBridge,
} from "./projects.ts";
import type { World } from "./world.ts";

let workDir = "";
let repoA = "";
let repoB = "";
let repoUnlinked = "";

function makeAgent(id: string, status: AgentView["status"], extra?: Partial<AgentView>): AgentView {
  return {
    id,
    paneId: id,
    vendor: "claude",
    workspaceId: "ws-1",
    workspaceLabel: "backend",
    workspaceNumber: 1,
    title: `agent-${id}`,
    status,
    statusSource: "herdr",
    focused: false,
    cwd: repoA,
    hasLog: true,
    recent: [],
    statusSince: Date.now(),
    subagents: 0,
    ...extra,
  };
}

function makeSnapshot(agents: AgentView[]): WorldSnapshot {
  return {
    at: Date.now(),
    herdr: true,
    control: true,
    workspaces: [{ id: "ws-1", label: "backend", number: 1, focused: true, managed: true }],
    tabs: [],
    panes: agents.map((a) => ({ id: a.id, workspaceId: "ws-1", tabId: "t-1", title: a.title, cwd: a.cwd, agentId: a.id })),
    agents,
    usage: [],
  };
}

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), "aw-projects-test-"));
  repoA = join(workDir, "repo-backend");
  repoB = join(workDir, "repo-frontend");
  repoUnlinked = join(workDir, "repo-other");
  await Promise.all([mkdir(repoA), mkdir(repoB), mkdir(repoUnlinked)]);
});

afterEach(async () => {
  if (workDir) await rm(workDir, { recursive: true, force: true });
});

describe("ProjectStore", () => {
  test("멀티 저장소 프로젝트 생성·영속화·메모리 캐시 참조 동등성을 유지한다", async () => {
    const storeDir = join(workDir, "state");
    const store = new ProjectStore({ dir: storeDir });
    const created = await store.create({
      name: "결제 개편",
      description: "백엔드·프론트 동시 개편",
      repos: [
        { path: repoA, label: "backend", defaultBase: "main" },
        { path: repoB, label: "frontend" },
        { path: repoA, label: "duplicate" },
      ],
      instructions: "공통 규칙: API 변경 시 MEMORY.md 에 스펙을 남긴다.",
    });

    expect(created.repos.length).toBe(2);
    expect(created.repos[0]?.label).toBe("backend");
    expect(created.autoReport).toBe(true);

    // 변경이 없을 때 list() 는 직전과 같은 배열 참조를 반환해 유휴 틱 직렬화를 막는다.
    const ref1 = store.list();
    const ref2 = store.list();
    expect(ref1).toBe(ref2);

    // 새 인스턴스로 디스크에서 복원해도 그대로 읽힌다.
    const reloaded = new ProjectStore({ dir: storeDir });
    await reloaded.load();
    expect(reloaded.list().length).toBe(1);
    expect(reloaded.get(created.id)?.name).toBe("결제 개편");
    const docs = await reloaded.readDocs(created.id);
    expect(docs.instructions).toContain("API 변경");
  });

  test("기존 세션 편입·역할 편집·프로젝트 이동·코디네이터 승격·제외가 동작한다", async () => {
    const store = new ProjectStore({ dir: join(workDir, "state") });
    const p1 = await store.create({ name: "P1", repos: [repoA] });
    const p2 = await store.create({ name: "P2", repos: [repoB] });

    const { project: afterAdd, added } = await store.addMembers(p1.id, [
      { paneId: "w1:p1", role: "백엔드" },
      { paneId: "w1:p2", role: "프론트" },
    ]);
    expect(added).toEqual(["w1:p1", "w1:p2"]);
    expect(afterAdd.members.length).toBe(2);

    // 워커 역할 수정
    const afterRole = await store.updateMember(p1.id, "w1:p1", { role: "API 코어" });
    expect(afterRole.members.find((m) => m.paneId === "w1:p1")?.role).toBe("API 코어");

    // 워커를 코디네이터로 승격하면 members 에서 중복 제거된다.
    const afterCoord = await store.assignCoordinator(p1.id, "w1:p1");
    expect(afterCoord.coordinatorPaneId).toBe("w1:p1");
    expect(afterCoord.members.some((m) => m.paneId === "w1:p1")).toBe(false);

    // 다른 프로젝트로 이동
    await store.updateMember(p1.id, "w1:p2", { moveToProjectId: p2.id });
    expect(store.get(p1.id)?.members.length).toBe(0);
    expect(store.get(p2.id)?.members.some((m) => m.paneId === "w1:p2")).toBe(true);

    // 제외
    await store.removeMember(p2.id, "w1:p2");
    expect(store.get(p2.id)?.members.length).toBe(0);
  });

  test("removePanes 는 닫힌 pane 을 모든 마을의 주민·반장에서 한 번의 쓰기로 빼고, 해당이 없으면 쓰지 않는다", async () => {
    const storeDir = join(workDir, "state");
    const store = new ProjectStore({ dir: storeDir });
    const a = await store.create({ name: "가", repos: [{ path: repoA }] });
    const b = await store.create({ name: "나", repos: [{ path: repoB }] });
    const c = await store.create({ name: "다", repos: [{ path: repoB }] });
    await store.assignCoordinator(a.id, "p-lead");
    await store.addMembers(a.id, [{ paneId: "p-1" }, { paneId: "p-2", role: "UI" }]);
    await store.addMembers(b.id, [{ paneId: "p-1" }, { paneId: "p-lead" }]);
    await store.addMembers(c.id, [{ paneId: "p-9" }]);

    let writes = 0;
    const inner = store as unknown as { persist(): Promise<void> };
    const persist = inner.persist.bind(store);
    inner.persist = () => {
      writes += 1;
      return persist();
    };

    const before = store.list();
    expect(await store.removePanes([])).toBe(0);
    expect(await store.removePanes(["p-none"])).toBe(0);
    expect(writes).toBe(0);
    expect(store.list()).toBe(before);

    const untouched = store.need(c.id);
    expect(await store.removePanes(new Set(["p-1", "p-lead"]))).toBe(2);
    expect(writes).toBe(1);
    expect(store.need(c.id)).toBe(untouched);

    const reloaded = new ProjectStore({ dir: storeDir });
    await reloaded.load();
    expect(reloaded.need(a.id).coordinatorPaneId).toBeUndefined();
    expect(reloaded.need(a.id).members.map((m) => [m.paneId, m.role])).toEqual([["p-2", "UI"]]);
    expect(reloaded.need(b.id).members).toEqual([]);
    expect(reloaded.need(c.id).members.map((m) => m.paneId)).toEqual(["p-9"]);
  });

  test("지침·메모리 길이 상한을 넘기면 거절하고, appendMemory 가 타임스탬프 섹션을 쌓는다", async () => {
    const store = new ProjectStore({ dir: join(workDir, "state") });
    const p = await store.create({ name: "한도 테스트", repos: [repoA] });
    await expect(store.writeInstructions(p.id, "a".repeat(PROJECT_INSTRUCTIONS_MAX + 1))).rejects.toThrow(ProjectError);
    await expect(store.writeMemory(p.id, "b".repeat(PROJECT_MEMORY_MAX + 1))).rejects.toThrow(ProjectError);

    await store.appendMemory(p.id, "결정 1: JWT 만료는 15분으로 고정");
    await store.appendMemory(p.id, "결정 2: 프론트는 refresh 쿠키 사용");
    const docs = await store.readDocs(p.id);
    expect(docs.memory).toContain("결정 1");
    expect(docs.memory).toContain("결정 2");
  });

  test("브리프 생성기에 연결 저장소·CLI·지침·메모리가 포함된다", async () => {
    const store = new ProjectStore({ dir: join(workDir, "state") });
    const p = await store.create({
      name: "통합 플랫폼",
      repos: [
        { path: repoA, label: "backend" },
        { path: repoB, label: "frontend" },
      ],
      instructions: "모든 변경에 테스트를 붙인다.",
      memory: "v2 스키마 확정",
    });
    const docs = await store.readDocs(p.id);
    const coordBrief = buildCoordinatorBrief(p, docs, { ctlPath: "/abs/scripts/project-ctl.ts", initialGoal: "결제 흐름 정리", hasMcp: true });
    expect(coordBrief).toContain("bun /abs/scripts/project-ctl.ts overview");
    expect(coordBrief).toContain("bun /abs/scripts/project-ctl.ts retire");
    expect(coordBrief).toContain("worker_retire");
    expect(coordBrief).toContain("모든 변경에 테스트를 붙인다.");
    expect(coordBrief).toContain("v2 스키마 확정");
    expect(coordBrief).toContain("결제 흐름 정리");

    const workerBrief = buildWorkerBrief(p, docs, { role: "프론트 UI", task: "결제 폼 구현" });
    expect(workerBrief).toContain("프론트 UI");
    expect(workerBrief).toContain("결제 폼 구현");
    expect(workerBrief).toContain("v2 스키마 확정");
  });
});

describe("ProjectReporter", () => {
  test("워커 working → done/blocked 전이를 배치로 묶어 코디네이터에게 1회 보고한다", async () => {
    const store = new ProjectStore({ dir: join(workDir, "state") });
    const p = await store.create({ name: "배치 테스트", repos: [repoA], autoReport: true });
    await store.assignCoordinator(p.id, "coord-1");
    await store.addMembers(p.id, [
      { paneId: "w-1", role: "백엔드" },
      { paneId: "w-2", role: "프론트" },
    ]);

    const sent: Array<{ paneId: string; text: string }> = [];
    const reporter = new ProjectReporter(
      store,
      async (paneId, text) => {
        sent.push({ paneId, text });
      },
      { batchMs: 30 },
    );

    try {
      // 초기 스냅샷(priming)에서는 보고하지 않는다.
      reporter.observe(
        makeSnapshot([
          makeAgent("coord-1", "idle"),
          makeAgent("w-1", "working"),
          makeAgent("w-2", "working"),
        ]),
      );
      await Bun.sleep(60);
      expect(sent.length).toBe(0);

      // 두 워커가 동시에 완료/막힘으로 바뀌면 1건의 배치 보고로 합쳐진다.
      reporter.observe(
        makeSnapshot([
          makeAgent("coord-1", "idle"),
          makeAgent("w-1", "done", { lastReply: "API 엔드포인트 완료" }),
          makeAgent("w-2", "blocked", { pending: { tool: "Bash", detail: "npm run migrate", asksUser: false, at: "" } }),
        ]),
      );
      await Bun.sleep(70);
      expect(sent.length).toBe(1);
      expect(sent[0]?.paneId).toBe("coord-1");
      expect(sent[0]?.text).toContain("API 엔드포인트 완료");
      expect(sent[0]?.text).toContain("npm run migrate");
    } finally {
      reporter.dispose();
    }
  });

  test("코디네이터가 blocked 이거나 autoReport 가 꺼져 있으면 보고하지 않는다", async () => {
    const store = new ProjectStore({ dir: join(workDir, "state") });
    const p = await store.create({ name: "차단 테스트", repos: [repoA], autoReport: false });
    await store.assignCoordinator(p.id, "coord-1");
    await store.addMembers(p.id, [{ paneId: "w-1" }]);

    const sent: string[] = [];
    const reporter = new ProjectReporter(
      store,
      async (_paneId, text) => {
        sent.push(text);
      },
      { batchMs: 20 },
    );
    try {
      reporter.observe(makeSnapshot([makeAgent("coord-1", "idle"), makeAgent("w-1", "working")]));
      reporter.observe(makeSnapshot([makeAgent("coord-1", "idle"), makeAgent("w-1", "done", { lastReply: "끝" })]));
      await Bun.sleep(50);
      expect(sent.length).toBe(0);
    } finally {
      reporter.dispose();
    }
  });

  test("autoReport 대상이 없으면 prevStatus 를 적재하지 않고, 나중에 켠 직후 기존 done 오보고 없이 이후 전이만 보고한다", async () => {
    const store = new ProjectStore({ dir: join(workDir, "state") });
    const p = await store.create({ name: "지연 활성화", repos: [repoA], autoReport: false });
    await store.assignCoordinator(p.id, "coord-1");
    await store.addMembers(p.id, [{ paneId: "w-1", role: "워커" }]);

    const sent: Array<{ paneId: string; text: string }> = [];
    const reporter = new ProjectReporter(
      store,
      async (paneId, text) => {
        sent.push({ paneId, text });
      },
      { batchMs: 25 },
    );
    const internal = reporter as unknown as {
      prevStatus: Map<string, AgentStatus>;
      latestSnapshot: WorldSnapshot | undefined;
      primed: boolean;
    };

    try {
      // 1) autoReport 꺼짐: 조기 반환하며 prevStatus·latestSnapshot 미적재
      reporter.observe(makeSnapshot([makeAgent("coord-1", "idle"), makeAgent("w-1", "working"), makeAgent("outsider", "working")]));
      expect(internal.prevStatus.size).toBe(0);
      expect(internal.latestSnapshot).toBeUndefined();
      expect(internal.primed).toBe(false);

      // 2) autoReport 켠 직후 첫 틱에 w-1 이 이미 done 이어도 priming 단계라 오보고하지 않으며, 비소속 outsider 는 prevStatus 에 쌓이지 않는다.
      await store.update(p.id, { autoReport: true });
      reporter.observe(
        makeSnapshot([
          makeAgent("coord-1", "idle"),
          makeAgent("w-1", "done", { lastReply: "이미 끝난 작업" }),
          makeAgent("outsider", "working"),
        ]),
      );
      await Bun.sleep(50);
      expect(sent.length).toBe(0);
      expect(internal.primed).toBe(true);
      expect([...internal.prevStatus.keys()]).toEqual(["w-1"]);

      // 3) 그다음 working → done 전이는 정상 보고된다.
      reporter.observe(makeSnapshot([makeAgent("coord-1", "idle"), makeAgent("w-1", "working"), makeAgent("outsider", "done")]));
      reporter.observe(
        makeSnapshot([
          makeAgent("coord-1", "idle"),
          makeAgent("w-1", "done", { lastReply: "새 작업 완료" }),
          makeAgent("outsider", "done"),
        ]),
      );
      await Bun.sleep(60);
      expect(sent.length).toBe(1);
      expect(sent[0]?.paneId).toBe("coord-1");
      expect(sent[0]?.text).toContain("새 작업 완료");

      // 4) 다시 autoReport 를 끄면 prevStatus·latestSnapshot·primed 가 즉시 정리된다.
      await store.update(p.id, { autoReport: false });
      reporter.observe(makeSnapshot([makeAgent("coord-1", "idle"), makeAgent("w-1", "working")]));
      expect(internal.prevStatus.size).toBe(0);
      expect(internal.latestSnapshot).toBeUndefined();
      expect(internal.primed).toBe(false);
    } finally {
      reporter.dispose();
      expect(internal.latestSnapshot).toBeUndefined();
    }
  });
});

describe("projectRoutes 스코프 보안", () => {
  test("코디네이터 CLI 는 프로젝트에 연결되지 않은 저장소 스폰과 타 소속 워커 제어를 차단한다", async () => {
    const store = new ProjectStore({ dir: join(workDir, "state") });
    const p = await store.create({ name: "보안 테스트", repos: [repoA] });
    await store.addMembers(p.id, [{ paneId: "w-in", role: "워커" }]);

    const sentPrompts: Array<{ paneId: string; prompt: string }> = [];
    const bridge: ControlBridge = {
      sendPrompt: async (paneId, prompt) => {
        sentPrompts.push({ paneId, prompt });
      },
      stopAgent: async () => {},
      spawnAgent: async () => ({ workspaceId: "ws-2", paneId: "w-new", name: "claude-2" }),
    };

    const snap = makeSnapshot([makeAgent("w-in", "idle"), makeAgent("w-out", "idle")]);
    const worldStub = {
      has: async (_kind: string, id: string) => id === "w-in" || id === "w-out",
      snapshot: async () => snap,
      replyText: async () => ({ text: "응답 원문", truncated: false }),
      diffView: async () => undefined,
      planText: async () => undefined,
    } as unknown as World;

    const routes = projectRoutes({
      store,
      world: worldStub,
      bridge,
      readonly: false,
      guarded: (h) => h,
      json: (body, status = 200) => new Response(JSON.stringify(body), { status }),
      refresh: () => {},
      fresh: async () => snap,
    });

    // 1) 미연결 저장소로의 스폰은 403 거절
    const badSpawn = await routes["/api/projects/ctl/spawn"]!.POST!(
      new Request("http://127.0.0.1/api/projects/ctl/spawn", {
        method: "POST",
        body: JSON.stringify({ project: p.id, repo: repoUnlinked, prompt: "테스트" }),
      }),
    );
    expect(badSpawn.status).toBe(403);

    // 2) 미소속 워커에 send 는 403 거절
    const badSend = await routes["/api/projects/ctl/send"]!.POST!(
      new Request("http://127.0.0.1/api/projects/ctl/send", {
        method: "POST",
        body: JSON.stringify({ project: p.id, paneId: "w-out", prompt: "몰래 지시" }),
      }),
    );
    expect(badSend.status).toBe(403);

    // 3) 소속 워커에 send 는 200 허용
    const okSend = await routes["/api/projects/ctl/send"]!.POST!(
      new Request("http://127.0.0.1/api/projects/ctl/send", {
        method: "POST",
        body: JSON.stringify({ project: p.id, paneId: "w-in", prompt: "테스트 돌려줘" }),
      }),
    );
    expect(okSend.status).toBe(200);
    expect(sentPrompts).toEqual([{ paneId: "w-in", prompt: "테스트 돌려줘" }]);

    // 4) 미소속 워커 read 는 403 거절
    const badRead = await routes["/api/projects/ctl/read"]!.GET!(
      new Request(`http://127.0.0.1/api/projects/ctl/read?project=${p.id}&pane=w-out`),
    );
    expect(badRead.status).toBe(403);
  });

  test("스폰 시 waitAgentReady 는 경량 world.has 로 대기하고(예외 재시도 포함) 준비 시점에 fresh 를 1회만 호출한다", async () => {
    const store = new ProjectStore({ dir: join(workDir, "state") });
    const p = await store.create({ name: "스폰 대기", repos: [repoA] });

    const sentPrompts: Array<{ paneId: string; prompt: string }> = [];
    let briefFails = false;
    const bridge: ControlBridge = {
      sendPrompt: async (paneId, prompt, opts) => {
        expect(opts?.booting).toBe(true);
        if (briefFails) throw new Error("아직 켜지는 중");
        sentPrompts.push({ paneId, prompt });
      },
      stopAgent: async () => {},
      spawnAgent: async () => ({ workspaceId: "ws-2", paneId: "w-spawned", name: "claude-2" }),
    };

    const snap = makeSnapshot([makeAgent("w-spawned", "idle")]);
    let hasCalls = 0;
    let freshCalls = 0;
    const worldStub = {
      has: async (kind: string, id: string) => {
        if (kind !== "agent" || id !== "w-spawned") return false;
        hasCalls += 1;
        if (hasCalls === 1) throw new Error("transient herdr error");
        if (hasCalls === 2) return false;
        return true;
      },
      snapshot: async () => snap,
      replyText: async () => undefined,
      diffView: async () => undefined,
      planText: async () => undefined,
    } as unknown as World;

    const routes = projectRoutes({
      store,
      world: worldStub,
      bridge,
      readonly: false,
      guarded: (h) => h,
      json: (body, status = 200) => new Response(JSON.stringify(body), { status }),
      refresh: () => {},
      fresh: async () => {
        freshCalls += 1;
        return snap;
      },
    });

    const res = await routes["/api/projects/ctl/spawn"]!.POST!(
      new Request("http://127.0.0.1/api/projects/ctl/spawn", {
        method: "POST",
        body: JSON.stringify({ project: p.id, repo: repoA, role: "백엔드", prompt: "구현해 줘" }),
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { briefed: boolean; spawned: { paneId: string } };
    expect(body.briefed).toBe(true);
    expect(body.spawned.paneId).toBe("w-spawned");
    expect(hasCalls).toBe(3);
    expect(freshCalls).toBe(1);
    expect(sentPrompts.length).toBe(1);
    expect(sentPrompts[0]?.paneId).toBe("w-spawned");

    // 첫 지시가 끝내 안 들어가도 띄우기는 성공이고, 까닭을 함께 돌려준다.
    briefFails = true;
    const failed = await routes["/api/projects/ctl/spawn"]!.POST!(
      new Request("http://127.0.0.1/api/projects/ctl/spawn", { method: "POST", body: JSON.stringify({ project: p.id, repo: repoA, prompt: "구현해 줘" }) }),
    );
    expect(failed.status).toBe(200);
    expect(await failed.json()).toMatchObject({ briefed: false, briefError: "아직 켜지는 중" });
  });
});

describe("푸시 집계(suppressedWorkerDone) 및 Claude MCP 자동 주입", () => {
  test("코디네이터가 온라인·비차단이고 autoReport+quietWorkerPush 가 켜진 프로젝트 워커만 done 푸시 억제 대상이 된다", () => {
    const snap = makeSnapshot([
      makeAgent("coord-ok", "idle"),
      makeAgent("w-quiet", "done"),
      makeAgent("coord-blocked", "blocked"),
      makeAgent("w-loud", "done"),
      makeAgent("w-offline-coord", "done"),
    ]);
    snap.projects = [
      {
        id: "p-ok",
        name: "정상",
        repos: [{ path: repoA }],
        coordinatorPaneId: "coord-ok",
        members: [{ paneId: "w-quiet", joinedAt: 1 }],
        autoReport: true,
        quietWorkerPush: true,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "p-blocked",
        name: "코디 막힘",
        repos: [{ path: repoA }],
        coordinatorPaneId: "coord-blocked",
        members: [{ paneId: "w-loud", joinedAt: 1 }],
        autoReport: true,
        quietWorkerPush: true,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "p-offline",
        name: "코디 오프라인",
        repos: [{ path: repoA }],
        coordinatorPaneId: "coord-gone",
        members: [{ paneId: "w-offline-coord", joinedAt: 1 }],
        autoReport: true,
        quietWorkerPush: true,
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const suppressed = suppressedWorkerDone(snap);
    expect(suppressed?.has("w-quiet")).toBe(true);
    expect(suppressed?.has("coord-ok")).toBe(false);
    expect(suppressed?.has("w-loud")).toBe(false);
    expect(suppressed?.has("w-offline-coord")).toBe(false);

    // 프로젝트가 없으면 할당 없이 null 반환
    const empty = makeSnapshot([makeAgent("a", "done")]);
    expect(suppressedWorkerDone(empty)).toBeNull();
  });

  test("Pusher.observe 는 done 전이가 없는 틱에서 억제 집합을 계산하지 않고, 실제 done 전이 시에만 지연 계산해 정확히 억제한다", async () => {
    const prevState = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = join(workDir, "push-state");
    try {
      const pusher = new Pusher(false);
      const sent: Array<{ id: string; title: string }> = [];
      (pusher as unknown as { send: (_t: unknown, payload: { id: string; title: string }) => Promise<void> }).send = async (
        _t,
        payload,
      ) => {
        sent.push(payload);
      };

      const point = Buffer.alloc(65);
      point[0] = 4;
      await pusher.add({
        endpoint: "https://push.example.test/lazy-suppress",
        p256dh: point.toString("base64url"),
        auth: Buffer.alloc(16, 3).toString("base64url"),
        lang: "ko",
      });

      const projects: NonNullable<WorldSnapshot["projects"]> = [
        {
          id: "p-auto",
          name: "자동 보고 마을",
          repos: [{ path: repoA }],
          coordinatorPaneId: "coord-ok",
          members: [{ paneId: "w-quiet", joinedAt: 1 }],
          autoReport: true,
          quietWorkerPush: true,
          createdAt: 1,
          updatedAt: 1,
        },
      ];

      let projectReads = 0;
      const makeTrackedSnap = (agents: AgentView[]): WorldSnapshot => {
        const snap = makeSnapshot(agents);
        Object.defineProperty(snap, "projects", {
          enumerable: true,
          get() {
            projectReads += 1;
            return projects;
          },
        });
        return snap;
      };

      // 1) 초기 priming 틱 및 유휴 틱: done 전이 없음 → projects 조회 0회
      pusher.observe(makeTrackedSnap([makeAgent("coord-ok", "idle"), makeAgent("w-quiet", "working"), makeAgent("w-solo", "working")]));
      pusher.observe(makeTrackedSnap([makeAgent("coord-ok", "idle"), makeAgent("w-quiet", "working"), makeAgent("w-solo", "working")]));
      expect(projectReads).toBe(0);

      // 2) blocked 전이 틱: done 이 아니므로 억제 계산 없이 푸시 발송 → projects 조회 여전히 0회
      pusher.observe(
        makeTrackedSnap([
          makeAgent("coord-ok", "idle"),
          makeAgent("w-quiet", "blocked", { pending: { tool: "Bash", detail: "승인", asksUser: false, at: "" } }),
          makeAgent("w-solo", "working"),
        ]),
      );
      await Bun.sleep(20);
      expect(projectReads).toBe(0);
      expect(sent.map((s) => s.id)).toEqual(["w-quiet"]);

      // 3) working 복귀 후 w-quiet·w-solo 동시 done 전이: 억제 집합을 1회만 계산하고 w-quiet 은 억제, w-solo 만 발송
      sent.length = 0;
      pusher.observe(makeTrackedSnap([makeAgent("coord-ok", "idle"), makeAgent("w-quiet", "working"), makeAgent("w-solo", "working")]));
      expect(projectReads).toBe(0);

      pusher.observe(
        makeTrackedSnap([
          makeAgent("coord-ok", "idle"),
          makeAgent("w-quiet", "done", { lastReply: "조용히 완료" }),
          makeAgent("w-solo", "done", { lastReply: "단독 완료" }),
        ]),
      );
      await Bun.sleep(20);
      expect(projectReads).toBe(1);
      expect(sent.map((s) => s.id)).toEqual(["w-solo"]);
    } finally {
      if (prevState === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = prevState;
    }
  });

  test("Claude 신규 코디네이터용 mcp.json 을 프로젝트 폴더에 생성하고 stdio MCP 서버가 initialize·tools/list 에 응답한다", async () => {
    const store = new ProjectStore({ dir: join(workDir, "state") });
    const p = await store.create({ name: "MCP 테스트", repos: [repoA] });
    const cfgPath = await writeClaudeMcpConfig(store, p.id);
    const cfg = (await Bun.file(cfgPath).json()) as {
      mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }>;
    };
    const srv = cfg.mcpServers["agent-world-project"];
    expect(srv?.env.AGENT_WORLD_PROJECT_ID).toBe(p.id);
    expect(srv?.args[0]).toContain("scripts/project-mcp.ts");

    // stdio MCP 서버 기동 및 initialize / tools/list 프로토콜 실동작 검증
    const proc = Bun.spawn([process.execPath, srv!.args[0]!], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, AGENT_WORLD_PROJECT_ID: p.id },
    });
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } })}\n`);
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
    proc.stdin.end();
    const out = await new Response(proc.stdout).text();
    const lines = out
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { id: number; result?: { tools?: Array<{ name: string }>; serverInfo?: { name: string } } });
    expect(lines.find((l) => l.id === 1)?.result?.serverInfo?.name).toBe("agent-world-project");
    const toolNames = lines.find((l) => l.id === 2)?.result?.tools?.map((t) => t.name) ?? [];
    expect(toolNames).toContain("project_overview");
    expect(toolNames).toContain("worker_spawn");
    expect(toolNames).toContain("worker_retire");
    expect(toolNames).toContain("memory_append");
  });

  test("POST /api/projects/ctl/retire 는 코디네이터·타 프로젝트(403)와 working·blocked(409)를 차단하고, 기본 퇴장·close 닫기·오프라인 정리를 처리한다", async () => {
    const store = new ProjectStore({ dir: join(workDir, "state") });
    const p1 = await store.create({ name: "마을1", repos: [repoA] });
    const p2 = await store.create({ name: "마을2", repos: [repoB] });
    await store.assignCoordinator(p1.id, "coord-1");
    await store.addMembers(p1.id, [
      { paneId: "w-working", role: "작업중" },
      { paneId: "w-blocked", role: "대기중" },
      { paneId: "w-done", role: "완료" },
      { paneId: "w-idle", role: "유휴" },
      { paneId: "w-unknown", role: "미상" },
      { paneId: "w-offline", role: "오프라인" },
    ]);
    await store.addMembers(p2.id, [{ paneId: "w-other", role: "타마을" }]);

    const closedPanes: string[] = [];
    const bridge: ControlBridge = {
      sendPrompt: async () => {},
      stopAgent: async () => {},
      spawnAgent: async () => ({ workspaceId: "ws-x", paneId: "p-x", name: "claude-x" }),
      closePane: async (paneId) => {
        closedPanes.push(paneId);
        // closePane 내부 panesClosed 로 이미 명단에서 빠진 상황(멱등성)도 함께 검증한다.
        await store.removePanes([paneId]);
        return { closed: true, scope: paneId === "w-idle" ? "workspace" : "pane" };
      },
    };

    const snap = makeSnapshot([
      makeAgent("coord-1", "idle"),
      makeAgent("w-working", "working"),
      makeAgent("w-blocked", "blocked"),
      makeAgent("w-done", "done"),
      makeAgent("w-idle", "idle"),
      makeAgent("w-unknown", "unknown"),
      makeAgent("w-other", "done"),
    ]);
    const worldStub = {
      has: async () => true,
      snapshot: async () => snap,
    } as unknown as World;

    const routes = projectRoutes({
      store,
      world: worldStub,
      bridge,
      readonly: false,
      guarded: (h) => h,
      json: (body, status = 200) => new Response(JSON.stringify(body), { status }),
      refresh: () => {},
      fresh: async () => snap,
    });

    const retire = (body: Record<string, unknown>) =>
      routes["/api/projects/ctl/retire"]!.POST!(
        new Request("http://127.0.0.1/api/projects/ctl/retire", { method: "POST", body: JSON.stringify(body) }),
      );

    // (1) 코디네이터 본인·타 프로젝트·미소속 패인은 403 거절
    expect((await retire({ project: p1.id, paneId: "coord-1" })).status).toBe(403);
    expect((await retire({ project: p1.id, paneId: "w-other" })).status).toBe(403);
    expect((await retire({ project: p1.id, paneId: "w-stranger" })).status).toBe(403);

    // (2) working·blocked 상태 주민은 409 거절
    expect((await retire({ project: p1.id, paneId: "w-working" })).status).toBe(409);
    expect((await retire({ project: p1.id, paneId: "w-blocked", close: true })).status).toBe(409);
    expect(closedPanes).toEqual([]);

    // (3) 기본 retire(close: false) 는 closePane 호출 없이 명단에서만 제거
    const rDone = await retire({ project: p1.id, paneId: "w-done" });
    expect(rDone.status).toBe(200);
    expect(await rDone.json()).toMatchObject({ ok: true, paneId: "w-done", closed: false });
    expect(closedPanes).toEqual([]);
    expect(store.get(p1.id)?.members.some((m) => m.paneId === "w-done")).toBe(false);

    // (4a) close: true (온라인 idle → workspace scope, 멱등 제거)
    const rIdle = await retire({ project: p1.id, paneId: "w-idle", close: true });
    expect(rIdle.status).toBe(200);
    expect(await rIdle.json()).toMatchObject({ ok: true, paneId: "w-idle", closed: true, scope: "workspace" });
    expect(closedPanes).toEqual(["w-idle"]);
    expect(store.get(p1.id)?.members.some((m) => m.paneId === "w-idle")).toBe(false);

    // (4b) close: true (온라인 unknown → pane scope)
    const rUnknown = await retire({ project: p1.id, paneId: "w-unknown", close: true });
    expect(rUnknown.status).toBe(200);
    expect(await rUnknown.json()).toMatchObject({ ok: true, paneId: "w-unknown", closed: true, scope: "pane" });
    expect(closedPanes).toEqual(["w-idle", "w-unknown"]);

    // (4c) close: true (오프라인 → closePane 미호출, 명단만 멱등 제거, closed: false)
    const rOffline = await retire({ project: p1.id, paneId: "w-offline", close: true });
    expect(rOffline.status).toBe(200);
    expect(await rOffline.json()).toMatchObject({ ok: true, paneId: "w-offline", closed: false });
    expect(closedPanes).toEqual(["w-idle", "w-unknown"]);
    expect(store.get(p1.id)?.members.some((m) => m.paneId === "w-offline")).toBe(false);
  });
});

describe("스폰 진단·offline 구분·trust 전달 회귀 검증", () => {
  test("overview·read 는 pane 생존 여부(no_agent vs pane_closed)와 screenTail·trust_prompt 원인을 구분해 내려준다", async () => {
    const store = new ProjectStore({ dir: join(workDir, "state-diag") });
    const p = await store.create({ name: "진단 마을", repos: [repoA] });
    await store.addMembers(p.id, [
      { paneId: "w-alive-no-agent", role: "빈 셸" },
      { paneId: "w-closed", role: "닫힌 패인" },
      { paneId: "w-trust-blocked", role: "신뢰 대기" },
    ]);

    const agyTrustScreen = [
      "Accessing workspace:",
      "/home/sam/.herdr/worktrees/clara-apm/feat-a",
      "Do you trust the contents of this project?",
      "> Yes, I trust this folder",
      "  No, exit",
      "  ↑/↓ Navigate · enter Confirm",
    ].join("\n");
    const deletedCwdScreen = [
      "sam-p14s ❯ claude --effort high",
      "The current directory no longer exists (it was deleted or moved).",
      "sam-p14s ✗",
    ].join("\n");

    const snap: WorldSnapshot = {
      ...makeSnapshot([makeAgent("w-trust-blocked", "blocked")]),
      panes: [
        { id: "w-alive-no-agent", workspaceId: "ws-orphan", tabId: "t1", cwd: "/tmp/wt (deleted)", title: "bash" },
        { id: "w-trust-blocked", workspaceId: "ws-1", tabId: "t1", cwd: "/tmp/wt-a", title: "agy" },
      ],
    };

    const bridge: ControlBridge = {
      sendPrompt: async () => {},
      stopAgent: async () => {},
      spawnAgent: async () => ({ workspaceId: "ws-x", paneId: "w-x", name: "claude-x" }),
      readScreen: async (paneId) => (paneId === "w-alive-no-agent" ? deletedCwdScreen : paneId === "w-trust-blocked" ? agyTrustScreen : undefined),
    };
    const worldStub = {
      has: async () => false,
      snapshot: async () => snap,
      replyText: async () => undefined,
      diffView: async () => undefined,
      planText: async () => undefined,
    } as unknown as World;

    const routes = projectRoutes({
      store,
      world: worldStub,
      bridge,
      readonly: false,
      guarded: (h) => h,
      json: (body, status = 200) => new Response(JSON.stringify(body), { status }),
      refresh: () => {},
      fresh: async () => snap,
    });

    // 1) overview: pane 생존(no_agent) vs pane 닫힘(pane_closed) 구분
    const ov = await routes["/api/projects/ctl/overview"]!.GET!(new Request(`http://127.0.0.1/api/projects/ctl/overview?project=${p.id}`));
    expect(ov.status).toBe(200);
    const ovJson = (await ov.json()) as { workers: Array<Record<string, unknown>> };
    expect(ovJson.workers.find((w) => w.paneId === "w-alive-no-agent")).toMatchObject({
      online: false,
      paneAlive: true,
      status: "offline",
      offlineReason: "no_agent",
      workspaceId: "ws-orphan",
      cwd: "/tmp/wt (deleted)",
    });
    expect(ovJson.workers.find((w) => w.paneId === "w-closed")).toMatchObject({
      online: false,
      paneAlive: false,
      status: "offline",
      offlineReason: "pane_closed",
    });

    // 2) read (no_agent): screenTail 로 종료 원인 화면 노출
    const rNoAgent = await routes["/api/projects/ctl/read"]!.GET!(
      new Request(`http://127.0.0.1/api/projects/ctl/read?project=${p.id}&pane=w-alive-no-agent`),
    );
    expect(await rNoAgent.json()).toMatchObject({
      worker: { paneId: "w-alive-no-agent", online: false, paneAlive: true, offlineReason: "no_agent" },
      screenTail: expect.stringContaining("current directory no longer exists"),
    });

    // 3) read (blocked + pending/ask/plan 없음): trust_prompt + screenTail 노출
    const rTrust = await routes["/api/projects/ctl/read"]!.GET!(
      new Request(`http://127.0.0.1/api/projects/ctl/read?project=${p.id}&pane=w-trust-blocked`),
    );
    expect(await rTrust.json()).toMatchObject({
      worker: { paneId: "w-trust-blocked", online: true, status: "blocked" },
      blockedReason: "trust_prompt",
      screenTail: expect.stringContaining("Do you trust the contents of this project?"),
    });
  });

  test("스폰 시 trust 옵션 전달 및 브리핑 실패(신뢰 대기·타임아웃·패인 종료) 진단을 정확히 돌려준다", async () => {
    const store = new ProjectStore({ dir: join(workDir, "state-spawn-diag") });
    const p = await store.create({ name: "스폰 진단", repos: [repoA] });

    const trustFlags: boolean[] = [];
    let readyResult = true;
    let panePresent = true;
    let screenText = "";
    let sendErr: (Error & { code?: string }) | undefined;

    const bridge: ControlBridge = {
      sendPrompt: async () => {
        if (sendErr) throw sendErr;
      },
      stopAgent: async () => {},
      readScreen: async () => screenText,
      spawnAgent: async (opts) => {
        trustFlags.push(opts.trust === true);
        return { workspaceId: "ws-n", paneId: `w-n-${trustFlags.length}`, name: `agy-${trustFlags.length}` };
      },
    };
    const worldStub = {
      has: async () => readyResult,
      snapshot: async () => makeSnapshot([]),
      replyText: async () => undefined,
      diffView: async () => undefined,
      planText: async () => undefined,
    } as unknown as World;

    const routes = projectRoutes({
      store,
      world: worldStub,
      bridge,
      readonly: false,
      guarded: (h) => h,
      json: (body, status = 200) => new Response(JSON.stringify(body), { status }),
      refresh: () => {},
      fresh: async () => ({
        ...makeSnapshot([]),
        panes: panePresent ? [{ id: `w-n-${trustFlags.length}`, workspaceId: "ws-n", tabId: "t1", cwd: repoA, title: "" }] : [],
      }),
      spawnReadyMs: 30,
      spawnPollMs: 10,
    });

    const doSpawn = (extra: Record<string, unknown> = {}) =>
      routes["/api/projects/ctl/spawn"]!.POST!(
        new Request("http://127.0.0.1/api/projects/ctl/spawn", {
          method: "POST",
          body: JSON.stringify({ project: p.id, repo: repoA, worktree: true, kind: "agy", prompt: "작업", ...extra }),
        }),
      );

    // 1) trust: true 전달 + 신뢰 프롬프트 agent_blocked 시 blockedReason/screenTail 포함
    sendErr = Object.assign(new Error("새 폴더/저장소 신뢰 승인을 기다리는 중입니다."), { code: "agent_blocked" });
    screenText = "Do you trust the contents of this project?\n> Yes, I trust this folder\n↑/↓ Navigate · enter Confirm";
    const r1 = await doSpawn({ trust: true });
    expect(r1.status).toBe(200);
    expect(await r1.json()).toMatchObject({
      briefed: false,
      briefCode: "agent_blocked",
      blockedReason: "trust_prompt",
      screenTail: expect.stringContaining("Yes, I trust this folder"),
    });
    expect(trustFlags).toEqual([true]);

    // 2) waitAgentReady 타임아웃 + pane 살아있고 신뢰 프롬프트 화면 → agent_blocked + trust_prompt
    sendErr = undefined;
    readyResult = false;
    panePresent = true;
    screenText = "Trust this repository?\n❯ No, exit\n  Yes, I trust this repository\nenter to confirm · esc to cancel";
    const r2 = await doSpawn();
    expect(await r2.json()).toMatchObject({
      briefed: false,
      briefCode: "agent_blocked",
      blockedReason: "trust_prompt",
      screenTail: expect.stringContaining("Trust this repository?"),
    });
    expect(trustFlags).toEqual([true, false]);

    // 3) waitAgentReady 타임아웃 + pane 자체가 닫힘 → pane_closed
    panePresent = false;
    screenText = "";
    const r3 = await doSpawn();
    expect(await r3.json()).toMatchObject({
      briefed: false,
      briefCode: "pane_closed",
      briefError: expect.stringContaining("닫혔습니다"),
    });
  });
});
