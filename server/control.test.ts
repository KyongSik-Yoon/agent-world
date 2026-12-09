import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { controlRoutes } from "./control.ts";
import type { World } from "./world.ts";

interface RpcCall {
  method: string;
  params: Record<string, unknown>;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function startMockHerdr(
  handler: (method: string, params: Record<string, unknown>) => { result?: unknown; error?: { code: string; message: string } },
): Promise<{ calls: RpcCall[]; socketPath: string }> {
  const dir = await mkdtemp(join(tmpdir(), "agent-world-herdr-"));
  const socketPath = join(dir, "herdr.sock");
  const calls: RpcCall[] = [];
  const server: Server = createServer((socket) => {
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const req = JSON.parse(buf.slice(0, nl)) as { id: string; method: string; params: Record<string, unknown> };
      calls.push({ method: req.method, params: req.params });
      const reply = handler(req.method, req.params);
      socket.end(`${JSON.stringify({ id: req.id, ...reply })}\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  const prevSocket = process.env.HERDR_SOCKET_PATH;
  process.env.HERDR_SOCKET_PATH = socketPath;
  cleanups.push(async () => {
    if (prevSocket === undefined) delete process.env.HERDR_SOCKET_PATH;
    else process.env.HERDR_SOCKET_PATH = prevSocket;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  return { calls, socketPath };
}

function makeRoutes(worldOverrides: Partial<World> = {}, extra: { registerScreenReader?: (reader: (paneId: string) => string | undefined) => void } = {}) {
  const world = {
    hasPane: async () => true,
    has: async () => true,
    waitingOnCard: async () => false,
    markSeen: () => true,
    promptSent: () => {},
    holding: () => false,
    stopRequested: () => {},
    stopCancelled: () => {},
    ...worldOverrides,
  } as unknown as World;
  return controlRoutes({
    world,
    readonly: false,
    guarded: (h) => h,
    json: (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
    refresh: () => {},
    fresh: async () => undefined,
    stillDone: () => true,
    registerScreenReader: extra.registerScreenReader,
  });
}

async function readEvent(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<{ event: string; data: Record<string, unknown> } | null> {
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return null;
    buf += dec.decode(value, { stream: true });
    const sep = buf.indexOf("\n\n");
    if (sep >= 0) {
      const frame = buf.slice(0, sep);
      const event = /^event:\s*(.+)$/m.exec(frame)?.[1] ?? "";
      const raw = /^data:\s*(.+)$/m.exec(frame)?.[1] ?? "{}";
      return { event, data: JSON.parse(raw) as Record<string, unknown> };
    }
  }
}

describe("controlRoutes 터미널 공유 폴러 및 스냅샷 중복 제거", () => {
  test("같은 (pane, back) 다중 구독은 herdrTerm IPC 를 공유하고 모두 닫히면 폴링을 즉시 멈춘다", async () => {
    let screenText = "line1\nline2\nline3\nline4";
    const { calls } = await startMockHerdr((method) => {
      if (method === "pane.read") return { result: { read: { text: screenText } } };
      return { result: { snapshot: { workspaces: [], tabs: [], panes: [{ pane_id: "p1", workspace_id: "w1", tab_id: "t1" }], agents: [] } } };
    });

    const routes = makeRoutes();
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const res1 = await routes["/api/term"]!.GET!(new Request("http://localhost/api/term?pane=p1&live=1", { signal: ac1.signal }));
    const res2 = await routes["/api/term"]!.GET!(new Request("http://localhost/api/term?pane=p1", { signal: ac2.signal }));

    const r1 = res1.body!.getReader();
    const r2 = res2.body!.getReader();

    const ev1 = await readEvent(r1);
    const ev2 = await readEvent(r2);
    expect(ev1).toEqual({ event: "screen", data: { text: screenText } });
    expect(ev2).toEqual({ event: "screen", data: { text: screenText } });

    // 한 줄만 바뀌면 두 구독자 모두 lines 이벤트를 받고, pane.read 는 공유 폴러 한 번만 돈다.
    const readsBefore = calls.filter((c) => c.method === "pane.read").length;
    screenText = "line1\nchanged\nline3\nline4";
    const diff1 = await readEvent(r1);
    const diff2 = await readEvent(r2);
    expect(diff1).toEqual({ event: "lines", data: { set: [[1, "changed"]] } });
    expect(diff2).toEqual({ event: "lines", data: { set: [[1, "changed"]] } });

    const readsDuring = calls.filter((c) => c.method === "pane.read").length - readsBefore;
    // 공유 폴러이므로 구독자 2명에 대해 최대 1~2회 폴링만 발생해야 한다(독립 폴러면 2배).
    expect(readsDuring).toBeLessThanOrEqual(2);

    // 두 구독자를 모두 닫으면 공유 폴러 타이머가 정리돼 더 이상 pane.read 가 호출되지 않는다.
    ac1.abort();
    ac2.abort();
    await r1.cancel();
    await r2.cancel();
    await Bun.sleep(50);
    const readsAfterStop = calls.filter((c) => c.method === "pane.read").length;
    await Bun.sleep(160);
    expect(calls.filter((c) => c.method === "pane.read").length).toBe(readsAfterStop);
  });

  test("pane_not_found 시 모든 구독자에 gone 을 보내고 폴러를 즉시 종료한다", async () => {
    let gone = false;
    const { calls } = await startMockHerdr((method) => {
      if (method === "pane.read") {
        if (gone) return { error: { code: "pane_not_found", message: "missing" } };
        return { result: { read: { text: "hello" } } };
      }
      return { result: { snapshot: { workspaces: [], tabs: [], panes: [], agents: [] } } };
    });

    const routes = makeRoutes();
    const res = await routes["/api/term"]!.GET!(new Request("http://localhost/api/term?pane=p1&live=1"));
    const reader = res.body!.getReader();
    expect(await readEvent(reader)).toEqual({ event: "screen", data: { text: "hello" } });

    gone = true;
    const ev = await readEvent(reader);
    expect(ev?.event).toBe("gone");
    expect(await readEvent(reader)).toBeNull();

    const countAtEnd = calls.filter((c) => c.method === "pane.read").length;
    await Bun.sleep(150);
    expect(calls.filter((c) => c.method === "pane.read").length).toBe(countAtEnd);
  });

  test("/api/prompt 와 /api/worktree 는 session.snapshot 을 한 번만 조회한다", async () => {
    const { calls } = await startMockHerdr((method) => {
      if (method === "session.snapshot") {
        return {
          result: {
            snapshot: {
              workspaces: [
                { workspace_id: "ws-main", number: 1, label: "main", worktree: { repo_key: "repo", repo_root: "/tmp", is_linked_worktree: false } },
                { workspace_id: "ws-link", number: 2, label: "link", worktree: { repo_key: "repo", repo_root: "/tmp", is_linked_worktree: true } },
              ],
              tabs: [],
              panes: [{ pane_id: "p1", workspace_id: "ws-main", tab_id: "t1" }],
              agents: [{ pane_id: "p1", workspace_id: "ws-main", tab_id: "t1", agent: "codex", agent_status: "idle" }],
            },
          },
        };
      }
      if (method === "agent.prompt") return { result: {} };
      if (method === "worktree.create") return { result: { workspace: { workspace_id: "ws-new" } } };
      return { result: {} };
    });

    const routes = makeRoutes();
    // tryFastOpen 워밍업 스냅샷이 겹치지 않도록 한 번 호출 후 카운트를 초기화한다.
    await routes["/api/prompt"]!.POST!(
      new Request("http://localhost/api/prompt", { method: "POST", body: JSON.stringify({ paneId: "p1", text: "hi" }) }),
    );
    await Bun.sleep(30);
    calls.length = 0;

    const promptRes = await routes["/api/prompt"]!.POST!(
      new Request("http://localhost/api/prompt", { method: "POST", body: JSON.stringify({ paneId: "p1", text: "hello" }) }),
    );
    expect(promptRes.status).toBe(200);
    expect(calls.filter((c) => c.method === "session.snapshot").length).toBe(1);

    calls.length = 0;
    const wtRes = await routes["/api/worktree"]!.POST!(
      new Request("http://localhost/api/worktree", { method: "POST", body: JSON.stringify({ workspaceId: "ws-link" }) }),
    );
    expect(wtRes.status).toBe(200);
    expect(calls.filter((c) => c.method === "session.snapshot").length).toBe(1);
    const wtCall = calls.find((c) => c.method === "worktree.create");
    expect(wtCall?.params.workspace_id).toBe("ws-main");
  });

  test("TermPoller 가 읽은 최신 화면(back=0)을 ANSI 제거 평문으로 registerScreenReader 에 노출한다", async () => {
    const ansiScreen = "\x1b[1mQuestion 1/1: Q?\x1b[0m\n> 1. Alpha\n  \x1b[2m↑/↓ Navigate · enter Select · esc Skip\x1b[0m";
    await startMockHerdr((method) => {
      if (method === "pane.read") return { result: { read: { text: ansiScreen } } };
      return { result: { snapshot: { workspaces: [], tabs: [], panes: [{ pane_id: "p1", workspace_id: "w1", tab_id: "t1" }], agents: [] } } };
    });

    let readCached: ((paneId: string) => string | undefined) | undefined;
    const routes = makeRoutes({}, { registerScreenReader: (r) => (readCached = r) });
    expect(readCached).toBeDefined();
    expect(readCached!("p1")).toBeUndefined();

    const ac = new AbortController();
    const res = await routes["/api/term"]!.GET!(new Request("http://localhost/api/term?pane=p1", { signal: ac.signal }));
    const reader = res.body!.getReader();
    await readEvent(reader);

    expect(readCached!("p1")).toBe("Question 1/1: Q?\n> 1. Alpha\n  ↑/↓ Navigate · enter Select · esc Skip");
    expect(readCached!("p-other")).toBeUndefined();

    // 구독이 닫혀 폴러가 정리되면 undefined 로 돌아간다.
    ac.abort();
    await reader.cancel();
    await Bun.sleep(30);
    expect(readCached!("p1")).toBeUndefined();
  });

  test("/api/ask/answer 는 AGY 답 확인 폴링에서 answerLanded 의 next 커서를 전진시킨다", async () => {
    await startMockHerdr(() => ({
      result: { snapshot: { workspaces: [], tabs: [], panes: [{ pane_id: "p1", workspace_id: "w1", tab_id: "t1" }], agents: [] } },
    }));

    const seenFroms: number[] = [];
    const routes = makeRoutes({
      askCard: async () => ({
        card: 10,
        questions: [{ question: "Q1?", kind: "choice", options: [{ label: "Alpha" }], multiSelect: false }],
      }),
      answerAsk: async () => ({ kind: "agy", log: "/tmp/fake.jsonl", from: 100 }),
      answerLanded: async (_kind, _log, from) => {
        seenFroms.push(from);
        if (seenFroms.length === 1) return { status: undefined, next: 240 };
        if (seenFroms.length === 2) return { status: undefined, next: 380 };
        return { status: "yes", next: 450 };
      },
    });

    const res = await routes["/api/ask/answer"]!.POST!(
      new Request("http://localhost/api/ask/answer", {
        method: "POST",
        body: JSON.stringify({ paneId: "p1", card: 10, answers: { "Q1?": "Alpha" } }),
      }),
    );
    expect(res.status).toBe(200);
    expect(seenFroms).toEqual([100, 240, 380]);
  });
});
