import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:net";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AgentView, WorldSnapshot } from "../shared/types.ts";
import { controlRoutes, diffScreen, sanitizeClaudePrompt, shellQuote, withTwinPrefix } from "./control.ts";
import { ProjectStore, projectRoutes, type ControlBridge } from "./projects.ts";
import { appendRecord } from "./record.ts";
import type { ShellAgentMark } from "./seen.ts";
import { sakanaTrustState, World } from "./world.ts";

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

function makeRoutes(
  worldOverrides: Partial<World> = {},
  extra: { registerScreenReader?: (reader: (paneId: string) => string | undefined) => void; agents?: Array<Partial<AgentView>>; stillDone?: boolean; registerBridge?: (bridge: ControlBridge) => void; panesClosed?: (paneIds: string[]) => Promise<unknown>; bootPromptMs?: number } = {},
) {
  const world = {
    hasPane: async () => true,
    has: async () => true,
    waitingOnCard: async () => false,
    markSeen: () => true,
    promptSent: () => {},
    holding: () => false,
    stopRequested: () => {},
    stopCancelled: () => {},
    isTwin: () => false,
    setTwin: () => {},
    agentStarted: () => {},
    shellAgent: () => undefined,
    shellAgentStarted: () => {},
    shellAgentRemoved: () => {},
    renameShellAgent: () => {},
    shellStatus: () => undefined,
    shellStopped: () => {},
    ...worldOverrides,
  } as unknown as World;
  return controlRoutes({
    world,
    readonly: false,
    guarded: (h) => h,
    json: (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
    refresh: () => {},
    fresh: async () => (extra.agents ? ({ agents: extra.agents } as WorldSnapshot) : undefined),
    stillDone: () => extra.stillDone ?? true,
    registerScreenReader: extra.registerScreenReader,
    registerBridge: extra.registerBridge,
    panesClosed: extra.panesClosed,
    bootPromptMs: extra.bootPromptMs,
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

  test("/api/file 로 올린 파일은 종류에 따라 Claude 에는 [Image #N] 붙임이나 글 끝의 경로로, 다른 하네스에는 경로로 들어간다", async () => {
    const cache = await mkdtemp(join(tmpdir(), "agent-world-cache-"));
    const prevCache = process.env.XDG_CACHE_HOME;
    process.env.XDG_CACHE_HOME = cache;
    cleanups.push(async () => {
      if (prevCache === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = prevCache;
      await rm(cache, { recursive: true, force: true });
    });
    // Claude Code 입력창 흉내: 이미지 경로만 붙여넣으면 [Image #N] 으로 달고, 그 밖의 글은 그대로 쌓고, Enter 에 비운다.
    let box = "";
    let shots = 0;
    const { calls } = await startMockHerdr((method, params) => {
      if (method === "session.snapshot") {
        return {
          result: {
            snapshot: {
              workspaces: [],
              tabs: [],
              panes: [],
              agents: [
                { pane_id: "claude", workspace_id: "w", tab_id: "t", agent: "claude", agent_status: "idle" },
                { pane_id: "codex", workspace_id: "w", tab_id: "t", agent: "codex", agent_status: "idle" },
              ],
            },
          },
        };
      }
      if (method === "pane.send_input") {
        const typed = typeof params.text === "string" ? params.text : "";
        if (/^\S+\/images\/\S+\.png$/.test(typed)) box += `[Image #${(shots += 1)}] `;
        else box += typed;
        if (Array.isArray(params.keys) && params.keys.includes("enter")) box = "";
      }
      if (method === "pane.read") return { result: { read: { text: `${"─".repeat(40)}\n❯ ${box}\n${"─".repeat(40)}\n` } } };
      return { result: {} };
    });
    const routes = makeRoutes();
    const upload = async (pane: string, name: string, bytes: ArrayBuffer) => {
      const res = await routes["/api/file"]!.POST!(new Request(`http://localhost/api/file?pane=${pane}&name=${encodeURIComponent(name)}`, { method: "POST", body: bytes }));
      return (await res.json()) as { id?: string; image?: boolean; code?: string };
    };
    const send = (paneId: string, text: string, files: string[]) =>
      routes["/api/prompt"]!.POST!(new Request("http://localhost/api/prompt", { method: "POST", body: JSON.stringify({ paneId, text, files }) }));
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).buffer;
    const pdf = new TextEncoder().encode("%PDF-1.7 ...").buffer as ArrayBuffer;

    expect((await upload("claude", "x.txt", new ArrayBuffer(0))).code).toBe("empty");
    const shot = await upload("claude", "화면.png", png);
    const doc = await upload("claude", "분기 보고서.pdf", pdf);
    expect(shot.image).toBe(true);
    expect(doc.image).toBe(false);
    const shotPath = join(cache, "agent-world", "images", shot.id!);
    const docPath = join(cache, "agent-world", "files", doc.id!);
    expect(doc.id!.endsWith("-분기_보고서.pdf")).toBe(true);

    // Claude: 이미지는 경로만 따로 붙여넣고, 문서 경로는 글 끝에 실어 한 번에 넣은 뒤 Enter.
    calls.length = 0;
    expect((await send("claude", "이거 요약해 줘", [shot.id!, doc.id!])).status).toBe(200);
    const typed = calls.filter((c) => c.method === "pane.send_input").map((c) => c.params.text ?? c.params.keys);
    expect(typed).toEqual([shotPath, `이거 요약해 줘\n${docPath}`, ["enter"]]);

    // Claude, 글 없이 문서만: 경로가 곧 지시다.
    calls.length = 0;
    expect((await send("claude", "", [doc.id!])).status).toBe(200);
    expect(calls.filter((c) => c.method === "pane.send_input").map((c) => c.params.text ?? c.params.keys)).toEqual([docPath, ["enter"]]);

    // 다른 하네스: 종류를 가리지 않고 경로를 글 끝에 싣는다.
    calls.length = 0;
    expect((await send("codex", "봐 줘", [shot.id!, doc.id!])).status).toBe(200);
    expect(calls.find((c) => c.method === "agent.prompt")?.params.text).toBe(`봐 줘\n${shotPath}\n${docPath}`);

    // 이 서버가 지은 이름이 아니면 보내지 않는다.
    calls.length = 0;
    expect((await send("codex", "봐 줘", ["../../etc/passwd"])).status).toBe(400);
    expect(calls.some((c) => c.method === "agent.prompt")).toBe(false);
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

describe("Twin 모드 (/twin 자동 접두사 및 토글)", () => {
  test("withTwinPrefix 는 일반 지시에만 /twin 을 붙이고 슬래시·셸 명령과 빈 글은 그대로 둔다", () => {
    expect(withTwinPrefix("안녕")).toBe("/twin 안녕");
    expect(withTwinPrefix("/twin 이미 있음")).toBe("/twin 이미 있음");
    expect(withTwinPrefix("  /compact")).toBe("  /compact");
    expect(withTwinPrefix("!git status")).toBe("!git status");
    expect(withTwinPrefix("   ")).toBe("   ");
  });

  test("/api/twin 은 agy 세션만 토글하고 다른 하네스는 400 으로 거절한다", async () => {
    await startMockHerdr(() => ({
      result: {
        snapshot: {
          workspaces: [],
          tabs: [],
          panes: [
            { pane_id: "p-agy", workspace_id: "w1", tab_id: "t1" },
            { pane_id: "p-claude", workspace_id: "w1", tab_id: "t1" },
          ],
          agents: [
            { pane_id: "p-agy", agent: "agy", agent_status: "idle" },
            { pane_id: "p-claude", agent: "claude", agent_status: "idle" },
          ],
        },
      },
    }));

    const twins = new Map<string, boolean>();
    const routes = makeRoutes({
      isTwin: (id) => twins.get(id) === true,
      setTwin: (id, on) => {
        if (on) twins.set(id, true);
        else twins.delete(id);
      },
    });

    const onRes = await routes["/api/twin"]!.POST!(new Request("http://localhost/api/twin", { method: "POST", body: JSON.stringify({ paneId: "p-agy", twin: true }) }));
    expect(onRes.status).toBe(200);
    expect(twins.get("p-agy")).toBe(true);

    const offRes = await routes["/api/twin"]!.POST!(new Request("http://localhost/api/twin", { method: "POST", body: JSON.stringify({ paneId: "p-agy", twin: false }) }));
    expect(offRes.status).toBe(200);
    expect(twins.has("p-agy")).toBe(false);

    const badRes = await routes["/api/twin"]!.POST!(new Request("http://localhost/api/twin", { method: "POST", body: JSON.stringify({ paneId: "p-claude", twin: true }) }));
    expect(badRes.status).toBe(400);
  });

  test("/api/prompt 는 Twin 이 켜진 agy 세션에 /twin 접두사를 자동으로 붙여 보낸다", async () => {
    const { calls } = await startMockHerdr((method) => {
      if (method === "pane.read") return { result: { read: { text: "" } } };
      if (method === "agent.prompt") return { result: { ok: true } };
      return {
        result: {
          snapshot: {
            workspaces: [],
            tabs: [],
            panes: [{ pane_id: "p-agy", workspace_id: "w1", tab_id: "t1" }],
            agents: [{ pane_id: "p-agy", agent: "agy", agent_status: "idle" }],
          },
        },
      };
    });

    const routes = makeRoutes({ isTwin: (id) => id === "p-agy" });
    const res1 = await routes["/api/prompt"]!.POST!(new Request("http://localhost/api/prompt", { method: "POST", body: JSON.stringify({ paneId: "p-agy", text: "리팩토링 해줘" }) }));
    expect(res1.status).toBe(200);
    const res2 = await routes["/api/prompt"]!.POST!(new Request("http://localhost/api/prompt", { method: "POST", body: JSON.stringify({ paneId: "p-agy", text: "/compact" }) }));
    expect(res2.status).toBe(200);

    const prompts = calls.filter((c) => c.method === "agent.prompt").map((c) => c.params.text);
    expect(prompts).toEqual(["/twin 리팩토링 해줘", "/compact"]);
  });
});

describe("대용량 텍스트 자동 파일 전환 및 롤백 안전장치", () => {
  test("/api/prompt 는 긴 멀티라인 한글 로그를 .txt 파일로 자동 저장해 경로만 전달한다", async () => {
    const cache = await mkdtemp(join(tmpdir(), "agent-world-large-prompt-"));
    cleanups.push(() => rm(cache, { recursive: true, force: true }));
    const prevCache = process.env.XDG_CACHE_HOME;
    process.env.XDG_CACHE_HOME = cache;
    try {
      let box = "";
      const { calls } = await startMockHerdr((method, params) => {
        if (method === "session.snapshot") {
          return {
            result: {
              snapshot: {
                workspaces: [],
                tabs: [],
                panes: [
                  { pane_id: "claude", workspace_id: "w", tab_id: "t" },
                  { pane_id: "codex", workspace_id: "w", tab_id: "t" },
                ],
                agents: [
                  { pane_id: "claude", workspace_id: "w", tab_id: "t", agent: "claude", agent_status: "idle" },
                  { pane_id: "codex", workspace_id: "w", tab_id: "t", agent: "codex", agent_status: "idle" },
                ],
              },
            },
          };
        }
        if (method === "pane.send_input") {
          const typed = typeof params.text === "string" ? params.text : "";
          box += typed;
          if (Array.isArray(params.keys) && params.keys.includes("enter")) box = "";
        }
        if (method === "pane.read") return { result: { read: { text: `${"─".repeat(40)}\n❯ ${box}\n${"─".repeat(40)}\n` } } };
        return { result: {} };
      });

      const routes = makeRoutes();
      const bigLog = Array.from({ length: 200 }, (_, i) => `06:38:${String(i % 60).padStart(2, "0")} ▶ Gemini: 다 말함 — 조각 ${i} → OK`).join("\n");

      // Claude: 원문이 아닌 저장된 파일 경로만 pane.send_input 으로 전달된다.
      const resClaude = await routes["/api/prompt"]!.POST!(
        new Request("http://localhost/api/prompt", { method: "POST", body: JSON.stringify({ paneId: "claude", text: bigLog }) }),
      );
      expect(resClaude.status).toBe(200);
      expect((await resClaude.json()) as { convertedFile?: boolean }).toMatchObject({ ok: true, convertedFile: true });
      const claudeSent = calls.filter((c) => c.method === "pane.send_input").map((c) => c.params.text ?? c.params.keys);
      expect(claudeSent.length).toBe(2);
      const savedPath = claudeSent[0] as string;
      expect(savedPath.startsWith(join(cache, "agent-world", "files"))).toBe(true);
      expect(savedPath.endsWith("-pasted-prompt.txt")).toBe(true);
      expect(await Bun.file(savedPath).text()).toBe(bigLog);
      expect(claudeSent[1]).toEqual(["enter"]);

      // Codex: agent.prompt 에도 원문이 아닌 저장된 파일 경로가 전달된다.
      calls.length = 0;
      const resCodex = await routes["/api/prompt"]!.POST!(
        new Request("http://localhost/api/prompt", { method: "POST", body: JSON.stringify({ paneId: "codex", text: bigLog }) }),
      );
      expect(resCodex.status).toBe(200);
      const codexSent = calls.find((c) => c.method === "agent.prompt")?.params.text as string;
      expect(codexSent.endsWith("-pasted-prompt.txt")).toBe(true);
      expect(await Bun.file(codexSent).text()).toBe(bigLog);

      // 슬래시 스킬로 시작하는 대용량 프롬프트는 `/스킬 <파일경로>` 로 보내 호출이 유지된다.
      calls.length = 0;
      const slashBig = `/kickoff 댓글 반영\n\n${bigLog}`;
      const resSlash = await routes["/api/prompt"]!.POST!(
        new Request("http://localhost/api/prompt", { method: "POST", body: JSON.stringify({ paneId: "codex", text: slashBig }) }),
      );
      expect(resSlash.status).toBe(200);
      expect((await resSlash.json()) as { convertedFile?: boolean }).toMatchObject({ ok: true, convertedFile: true });
      const slashSent = calls.find((c) => c.method === "agent.prompt")?.params.text as string;
      expect(slashSent.startsWith("/kickoff ")).toBe(true);
      const slashPath = slashSent.slice("/kickoff ".length);
      expect(slashPath.endsWith("-pasted-prompt.txt")).toBe(true);
      expect(await Bun.file(slashPath).text()).toBe(`댓글 반영\n\n${bigLog}`);
    } finally {
      if (prevCache === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = prevCache;
    }
  });

  test("/api/keys 는 에이전트 pane 의 대용량 비-raw 붙여넣기만 파일 경로로 전환한다", async () => {
    const cache = await mkdtemp(join(tmpdir(), "agent-world-large-keys-"));
    cleanups.push(() => rm(cache, { recursive: true, force: true }));
    const prevCache = process.env.XDG_CACHE_HOME;
    process.env.XDG_CACHE_HOME = cache;
    try {
      const { calls } = await startMockHerdr((method) => {
        if (method === "session.snapshot") {
          return {
            result: {
              snapshot: {
                workspaces: [],
                tabs: [],
                panes: [
                  { pane_id: "p-agent", workspace_id: "w", tab_id: "t" },
                  { pane_id: "p-shell", workspace_id: "w", tab_id: "t" },
                ],
                agents: [{ pane_id: "p-agent", workspace_id: "w", tab_id: "t", agent: "claude", agent_status: "idle" }],
              },
            },
          };
        }
        return { result: {} };
      });

      const routes = makeRoutes({ has: async (kind, id) => kind === "agent" && id === "p-agent" });
      const bigLog = "06:38:42 · Gemini: 다 말함\n".repeat(200);

      // 에이전트 pane + non-raw: 파일로 저장 후 경로 주입 + convertedFile 반환.
      const resAgent = await routes["/api/keys"]!.POST!(
        new Request("http://localhost/api/keys", { method: "POST", body: JSON.stringify({ paneId: "p-agent", text: bigLog }) }),
      );
      expect(resAgent.status).toBe(200);
      const bodyAgent = (await resAgent.json()) as { convertedFile?: { name: string; size: number } };
      expect(bodyAgent.convertedFile?.name).toBe("pasted-terminal.txt");
      expect(bodyAgent.convertedFile?.size).toBe(new TextEncoder().encode(bigLog).length);
      const sentAgent = calls.find((c) => c.method === "pane.send_input")?.params.text as string;
      expect(sentAgent.endsWith("-pasted-terminal.txt")).toBe(true);
      expect(await Bun.file(sentAgent).text()).toBe(bigLog);

      // 일반 셸 pane: 변환하지 않고 원문 전달.
      calls.length = 0;
      const resShell = await routes["/api/keys"]!.POST!(
        new Request("http://localhost/api/keys", { method: "POST", body: JSON.stringify({ paneId: "p-shell", text: bigLog }) }),
      );
      expect(resShell.status).toBe(200);
      expect((await resShell.json()) as { convertedFile?: unknown }).not.toHaveProperty("convertedFile");
      expect(calls.find((c) => c.method === "pane.send_input")?.params.text).toBe(bigLog);
    } finally {
      if (prevCache === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = prevCache;
    }
  });

  test("submitToClaude 의 composerDraft 롤백은 [Pasted text #N] 표시일 때 Backspace 를 1회만 보낸다", async () => {
    let sent = false;
    const { calls } = await startMockHerdr((method) => {
      if (method === "session.snapshot") {
        return {
          result: {
            snapshot: {
              workspaces: [],
              tabs: [],
              panes: [{ pane_id: "claude", workspace_id: "w", tab_id: "t" }],
              agents: [{ pane_id: "claude", workspace_id: "w", tab_id: "t", agent: "claude", agent_status: "idle" }],
            },
          },
        };
      }
      if (method === "pane.send_input") sent = true;
      if (method === "pane.read") {
        // 사전 점검 시점에는 입력창이 아직 그려지지 않았고, 붙여넣기 직후 기존 초안 뒤에 [Pasted text #1] 이 붙은 경합 상황.
        if (!sent) return { result: { read: { text: "" } } };
        return { result: { read: { text: `${"─".repeat(40)}\n❯ 기존초안 hello [Pasted text #1 +50 lines]\n${"─".repeat(40)}\n` } } };
      }
      return { result: {} };
    });

    const routes = makeRoutes();
    const res = await routes["/api/prompt"]!.POST!(
      new Request("http://localhost/api/prompt", { method: "POST", body: JSON.stringify({ paneId: "claude", text: "hello ".repeat(500) }) }),
    );
    expect(res.status).toBe(409);
    expect((await res.json()) as { code?: string }).toMatchObject({ code: "composer_draft" });
    const backspaces = calls.filter((c) => c.method === "pane.send_input" && Array.isArray(c.params.keys)).flatMap((c) => c.params.keys as string[]);
    expect(backspaces).toEqual(["backspace"]);
  });

  test("submitToClaude 는 여러 줄·긴 슬래시 스킬 프롬프트를 `/스킬 ` 과 본문으로 나눠 전송한다", async () => {
    let box = "";
    const { calls } = await startMockHerdr((method, params) => {
      if (method === "session.snapshot") {
        return {
          result: {
            snapshot: {
              workspaces: [],
              tabs: [],
              panes: [{ pane_id: "claude", workspace_id: "w", tab_id: "t" }],
              agents: [{ pane_id: "claude", workspace_id: "w", tab_id: "t", agent: "claude", agent_status: "idle" }],
            },
          },
        };
      }
      if (method === "pane.send_input") {
        const typed = typeof params.text === "string" ? params.text : "";
        // 여러 줄·긴 붙여넣기는 실제 Claude Code 처럼 [Pasted text #1] 로 접히는 동작을 흉내 낸다.
        if (typed) box += typed.includes("\n") || typed.length >= 200 ? "[Pasted text #1 +10 lines]" : typed;
        if (Array.isArray(params.keys) && params.keys.includes("enter")) box = "";
      }
      if (method === "pane.read") return { result: { read: { text: `${"─".repeat(40)}\n❯ ${box}\n${"─".repeat(40)}\n` } } };
      return { result: {} };
    });

    const routes = makeRoutes();
    const body = "Comments on lines of your last reply:\n\nL17\n```\n17 foo\n```\nok";
    const res = await routes["/api/prompt"]!.POST!(
      new Request("http://localhost/api/prompt", { method: "POST", body: JSON.stringify({ paneId: "claude", text: `/build ${body}` }) }),
    );
    expect(res.status).toBe(200);
    const sent = calls.filter((c) => c.method === "pane.send_input").map((c) => c.params.text ?? c.params.keys);
    expect(sent).toEqual(["/build ", body, ["enter"]]);

    // 줄바꿈 없는 긴 단일 줄 슬래시 프롬프트도 나눠 보낸다.
    calls.length = 0;
    const longBody = "긴 인자 내용 ".repeat(40).trim();
    const resLong = await routes["/api/prompt"]!.POST!(
      new Request("http://localhost/api/prompt", { method: "POST", body: JSON.stringify({ paneId: "claude", text: `/build ${longBody}` }) }),
    );
    expect(resLong.status).toBe(200);
    const sentLong = calls.filter((c) => c.method === "pane.send_input").map((c) => c.params.text ?? c.params.keys);
    expect(sentLong).toEqual(["/build ", longBody, ["enter"]]);

    // 짧은 한 줄 슬래시 명령은 기존처럼 한 번에 보낸다.
    calls.length = 0;
    const resShort = await routes["/api/prompt"]!.POST!(
      new Request("http://localhost/api/prompt", { method: "POST", body: JSON.stringify({ paneId: "claude", text: "/build ok" }) }),
    );
    expect(resShort.status).toBe(200);
    const sentShort = calls.filter((c) => c.method === "pane.send_input").map((c) => c.params.text ?? c.params.keys);
    expect(sentShort).toEqual(["/build ok", ["enter"]]);
  });

  test("submitToClaude 의 슬래시 분할 전송 중 기존 초안이 있으면 본문을 보내지 않고 `/스킬 ` 만 롤백한다", async () => {
    let sent = false;
    let box = "[Pasted text #1 +5 lines] ";
    const { calls } = await startMockHerdr((method, params) => {
      if (method === "session.snapshot") {
        return {
          result: {
            snapshot: {
              workspaces: [],
              tabs: [],
              panes: [{ pane_id: "claude", workspace_id: "w", tab_id: "t" }],
              agents: [{ pane_id: "claude", workspace_id: "w", tab_id: "t", agent: "claude", agent_status: "idle" }],
            },
          },
        };
      }
      if (method === "pane.send_input" && typeof params.text === "string") {
        sent = true;
        box += params.text;
      }
      if (method === "pane.read") {
        if (!sent) return { result: { read: { text: "" } } };
        return { result: { read: { text: `${"─".repeat(40)}\n❯ ${box}\n${"─".repeat(40)}\n` } } };
      }
      return { result: {} };
    });

    const routes = makeRoutes();
    const res = await routes["/api/prompt"]!.POST!(
      new Request("http://localhost/api/prompt", { method: "POST", body: JSON.stringify({ paneId: "claude", text: "/build\n1.ok\n2.ok" }) }),
    );
    expect(res.status).toBe(409);
    expect((await res.json()) as { code?: string }).toMatchObject({ code: "composer_draft" });
    const texts = calls.filter((c) => c.method === "pane.send_input" && typeof c.params.text === "string").map((c) => c.params.text);
    expect(texts).toEqual(["/build "]);
    const backspaces = calls.filter((c) => c.method === "pane.send_input" && Array.isArray(c.params.keys)).flatMap((c) => c.params.keys as string[]);
    expect(backspaces).toHaveLength("/build ".length);
  });

  test("/api/term/back 은 Claude·agy·Codex 모두 wheel 을 켜고, ctrlEnd 는 Claude 에만 켠다", async () => {
    let agyScrolled = true;
    const { calls } = await startMockHerdr((method, params) => {
      if (method === "session.snapshot") {
        return {
          result: {
            snapshot: {
              workspaces: [],
              tabs: [],
              panes: [
                { pane_id: "p-claude", workspace_id: "w", tab_id: "t" },
                { pane_id: "p-agy", workspace_id: "w", tab_id: "t" },
                { pane_id: "p-codex", workspace_id: "w", tab_id: "t" },
                { pane_id: "p-other", workspace_id: "w", tab_id: "t" },
              ],
              agents: [
                { pane_id: "p-claude", workspace_id: "w", tab_id: "t", agent: "claude", agent_status: "idle" },
                { pane_id: "p-agy", workspace_id: "w", tab_id: "t", agent: "agy", agent_status: "idle" },
                { pane_id: "p-codex", workspace_id: "w", tab_id: "t", agent: "codex", agent_status: "idle" },
                { pane_id: "p-other", workspace_id: "w", tab_id: "t", agent: "opencode", agent_status: "idle" },
              ],
            },
          },
        };
      }
      if (method === "pane.send_text" && params.pane_id === "p-agy" && typeof params.text === "string" && params.text.includes("\x1b[6~")) {
        agyScrolled = false;
      }
      if (method === "pane.read") {
        if (params.pane_id === "p-agy" && params.format === "text") {
          return {
            result: {
              read: {
                text: agyScrolled ? `line1\n↓ 42 lines · 2 turns\n${"─".repeat(40)}\n> \n` : `line1\n${"─".repeat(40)}\n> \n`,
              },
            },
          };
        }
        return { result: { read: { text: "a\nb\nc" } } };
      }
      return { result: {} };
    });

    const routes = makeRoutes();
    const ask = async (pane: string) =>
      (await (await routes["/api/term/back"]!.GET!(new Request(`http://localhost/api/term/back?pane=${pane}`))).json()) as {
        page: boolean;
        wheel: boolean;
        wheelLines: number;
        ctrlEnd: boolean;
        below: number;
      };

    expect(await ask("p-claude")).toMatchObject({ page: true, wheel: true, wheelLines: 1, ctrlEnd: true, below: 0 });
    expect(await ask("p-agy")).toMatchObject({ page: true, wheel: true, wheelLines: 3, ctrlEnd: false, below: 42 });
    expect(await ask("p-codex")).toMatchObject({ page: true, wheel: true, wheelLines: 1, ctrlEnd: false, below: 0 });
    expect(await ask("p-other")).toMatchObject({ page: true, wheel: false, wheelLines: 1, ctrlEnd: false, below: 0 });

    // /api/term/bottom: Claude(ctrlEnd)는 Ctrl+End, agy 는 wheel:true 구클라이언트 요청이어도 PageDown(agyToBottom) 을 보낸다.
    calls.length = 0;
    await routes["/api/term/bottom"]!.POST!(new Request("http://localhost/api/term/bottom", { method: "POST", body: JSON.stringify({ paneId: "p-claude", ctrlEnd: true }) }));
    expect(calls.find((c) => c.method === "pane.send_text")?.params.text).toBe("\x1b[1;5F");

    calls.length = 0;
    await routes["/api/term/bottom"]!.POST!(new Request("http://localhost/api/term/bottom", { method: "POST", body: JSON.stringify({ paneId: "p-agy", wheel: true }) }));
    const agySent = calls.filter((c) => c.method === "pane.send_text").map((c) => c.params.text as string);
    expect(agySent.length).toBeGreaterThan(0);
    expect(agySent.every((t) => t.includes("\x1b[6~") && !t.includes("\x1b[1;5F"))).toBe(true);
  });
});

describe("Sakana Code 셸 실행 폴백 및 자동 네이티브 전환", () => {
  test("shellQuote 는 안전한 단어는 그대로 두고 공백·메타문자는 POSIX 작은따옴표로 안전하게 인용한다", () => {
    expect(shellQuote("fugu-max")).toBe("fugu-max");
    expect(shellQuote("--model")).toBe("--model");
    expect(shellQuote("hello world")).toBe("'hello world'");
    expect(shellQuote("a'b;rm -rf /")).toBe("'a'\\''b;rm -rf /'");
    expect(shellQuote("")).toBe("''");
  });

  test("/api/kinds 는 herdr 매니페스트에 없어도 PATH 에 sakana 가 있으면 포함하고, 매니페스트에 있으면 중복하지 않는다", async () => {
    const binDir = await mkdtemp(join(tmpdir(), "agent-world-bin-"));
    const emptyBin = await mkdtemp(join(tmpdir(), "agent-world-empty-bin-"));
    const prevPath = process.env.PATH;
    cleanups.push(async () => {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      await rm(binDir, { recursive: true, force: true });
      await rm(emptyBin, { recursive: true, force: true });
    });
    const fakeSakana = join(binDir, "sakana");
    await writeFile(fakeSakana, "#!/bin/sh\nexit 0\n", "utf8");
    await chmod(fakeSakana, 0o755);

    let manifests: Array<{ agent: string }> = [{ agent: "claude" }];
    await startMockHerdr((method) => {
      if (method === "server.agent_manifests") return { result: { manifests } };
      return { result: {} };
    });
    const routes = makeRoutes();

    // 매니페스트에 없고 PATH 에 있을 때 → sakana 추가
    process.env.PATH = binDir;
    const res1 = (await (await routes["/api/kinds"]!.GET!(new Request("http://localhost/api/kinds"))).json()) as { kinds: Array<{ kind: string; installed: boolean }> };
    expect(res1.kinds.filter((k) => k.kind === "sakana")).toEqual([{ kind: "sakana", installed: true }]);

    // 매니페스트에 이미 있을 때 → 중복 없이 1건만
    manifests = [{ agent: "claude" }, { agent: "sakana" }];
    const res2 = (await (await routes["/api/kinds"]!.GET!(new Request("http://localhost/api/kinds"))).json()) as { kinds: Array<{ kind: string; installed: boolean }> };
    expect(res2.kinds.filter((k) => k.kind === "sakana")).toEqual([{ kind: "sakana", installed: true }]);

    // 매니페스트에 없고 PATH 에도 없을 때 → 미포함
    manifests = [{ agent: "claude" }];
    process.env.PATH = emptyBin;
    const res3 = (await (await routes["/api/kinds"]!.GET!(new Request("http://localhost/api/kinds"))).json()) as { kinds: Array<{ kind: string; installed: boolean }> };
    expect(res3.kinds.some((k) => k.kind === "sakana")).toBe(false);
  });

  test("/api/agent/start 는 herdr 매니페스트에 sakana 가 없으면 셸 실행 폴백을, 있으면 네이티브 agent.start 를 탄다", async () => {
    const sakanaHome = await mkdtemp(join(tmpdir(), "agent-world-sakana-models-"));
    const prevHome = process.env.SAKANA_HOME;
    process.env.SAKANA_HOME = sakanaHome;
    cleanups.push(async () => {
      if (prevHome === undefined) delete process.env.SAKANA_HOME;
      else process.env.SAKANA_HOME = prevHome;
      await rm(sakanaHome, { recursive: true, force: true });
    });
    await writeFile(
      join(sakanaHome, "models.json"),
      JSON.stringify({ providers: [{ models: [{ id: "fugu-max", display_name: "Fugu Max v2", is_preferred: true }] }] }),
      "utf8",
    );

    let manifests: Array<{ agent: string }> = [{ agent: "claude" }];
    const { calls } = await startMockHerdr((method) => {
      if (method === "server.agent_manifests") return { result: { manifests } };
      if (method === "pane.read") return { result: { read: { text: "sam@host ~/proj ❯ " } } };
      if (method === "session.snapshot") {
        return {
          result: {
            snapshot: {
              workspaces: [{ workspace_id: "w1", number: 1, label: "proj" }],
              tabs: [{ tab_id: "t1", workspace_id: "w1" }],
              panes: [{ pane_id: "p1", workspace_id: "w1", tab_id: "t1", cwd: "/tmp" }],
              agents: [],
            },
          },
        };
      }
      return { result: {} };
    });

    const shellMap = new Map<string, ShellAgentMark>();
    let stopped = false;
    const routes = makeRoutes({
      shellAgent: (id) => shellMap.get(id),
      shellAgentStarted: (id, mark) => shellMap.set(id, mark),
      shellAgentRemoved: (id) => shellMap.delete(id),
      renameShellAgent: (id, name) => {
        const cur = shellMap.get(id);
        if (cur) shellMap.set(id, { ...cur, name });
      },
      shellStatus: () => "working",
      shellStopped: () => {
        stopped = true;
      },
    });

    // 1) 매니페스트 없음 → 셸 실행 폴백
    const startRes = await routes["/api/agent/start"]!.POST!(
      new Request("http://localhost/api/agent/start", {
        method: "POST",
        body: JSON.stringify({ paneId: "p1", kind: "sakana", name: "sakana-1", model: "fugu-max", effort: "xhigh", args: ["--yolo", "my note"] }),
      }),
    );
    expect(startRes.status).toBe(200);
    expect(calls.some((c) => c.method === "agent.start")).toBe(false);
    const launchCall = calls.find((c) => c.method === "pane.send_input");
    expect(launchCall?.params).toEqual({
      pane_id: "p1",
      text: "sakana --model fugu-max --effort xhigh --yolo 'my note'",
      keys: ["enter"],
    });
    expect(shellMap.get("p1")).toMatchObject({ vendor: "sakana", name: "sakana-1" });

    // 2) 셸 폴백 에이전트에 /api/prompt, /api/stop, /api/rename 동작
    calls.length = 0;
    const promptRes = await routes["/api/prompt"]!.POST!(
      new Request("http://localhost/api/prompt", { method: "POST", body: JSON.stringify({ paneId: "p1", text: "안녕" }) }),
    );
    expect(promptRes.status).toBe(200);
    expect(calls.some((c) => c.method === "agent.prompt")).toBe(false);
    expect(calls.filter((c) => c.method === "pane.send_input").map((c) => c.params)).toEqual([
      { pane_id: "p1", text: "안녕" },
      { pane_id: "p1", keys: ["enter"] },
    ]);

    calls.length = 0;
    const stopRes = await routes["/api/stop"]!.POST!(
      new Request("http://localhost/api/stop", { method: "POST", body: JSON.stringify({ paneId: "p1" }) }),
    );
    expect(stopRes.status).toBe(200);
    expect(stopped).toBe(true);
    expect(calls.find((c) => c.method === "pane.send_input")?.params).toEqual({ pane_id: "p1", keys: ["esc"] });

    calls.length = 0;
    const renameRes = await routes["/api/rename"]!.POST!(
      new Request("http://localhost/api/rename", { method: "POST", body: JSON.stringify({ kind: "agent", id: "p1", label: "fish-bot" }) }),
    );
    expect(renameRes.status).toBe(200);
    expect(shellMap.get("p1")?.name).toBe("fish-bot");
    expect(calls.find((c) => c.method === "pane.rename")?.params).toEqual({ pane_id: "p1", label: "fish-bot" });

    // 3) 추후 herdr 매니페스트에 sakana 가 추가되면 자동으로 네이티브 agent.start 경로를 탄다
    shellMap.clear();
    manifests = [{ agent: "claude" }, { agent: "sakana" }];
    calls.length = 0;
    const nativeRes = await routes["/api/agent/start"]!.POST!(
      new Request("http://localhost/api/agent/start", {
        method: "POST",
        body: JSON.stringify({ paneId: "p1", kind: "sakana", name: "sakana-2", model: "fugu-max", effort: "high", args: [] }),
      }),
    );
    expect(nativeRes.status).toBe(200);
    expect(calls.find((c) => c.method === "agent.start")?.params).toEqual({
      pane_id: "p1",
      kind: "sakana",
      name: "sakana-2",
      args: ["--model", "fugu-max", "--effort", "high"],
    });
  });

  test("World 는 셸 폴백 sakana pane 을 세션 생성 시 준비 완료(idle)로 올리고, herdr 네이티브 인식 시 자동 전환한다", async () => {
    const home = await mkdtemp(join(tmpdir(), "agent-world-sakana-world-"));
    const state = await mkdtemp(join(tmpdir(), "agent-world-state-"));
    const project = await mkdtemp(join(tmpdir(), "agent-world-proj-"));
    const prevHome = process.env.SAKANA_HOME;
    const prevState = process.env.XDG_STATE_HOME;
    process.env.SAKANA_HOME = home;
    process.env.XDG_STATE_HOME = state;
    cleanups.push(async () => {
      if (prevHome === undefined) delete process.env.SAKANA_HOME;
      else process.env.SAKANA_HOME = prevHome;
      if (prevState === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = prevState;
      await rm(home, { recursive: true, force: true });
      await rm(state, { recursive: true, force: true });
      await rm(project, { recursive: true, force: true });
    });

    let nativeAgents: Array<Record<string, unknown>> = [];
    await startMockHerdr(() => ({
      result: {
        snapshot: {
          workspaces: [{ workspace_id: "w1", number: 1, label: "proj" }],
          tabs: [{ tab_id: "t1", workspace_id: "w1", label: "main", number: 1 }],
          panes: [{ pane_id: "p1", workspace_id: "w1", tab_id: "t1", cwd: project }],
          agents: nativeAgents,
        },
      },
    }));

    const world = new World(true);
    const startedAt = Date.now();
    world.shellAgentStarted("p1", { vendor: "sakana", name: "sakana-1", startedAt });

    // 세션 DB 생성 전: unknown(준비 대기)
    const s0 = await world.snapshot();
    expect(s0.agents).toHaveLength(1);
    expect(s0.agents[0]).toMatchObject({ id: "p1", vendor: "sakana", name: "sakana-1", status: "unknown", statusSource: "log" });
    expect(s0.panes[0]?.agentId).toBe("p1");

    // sakana 기동으로 sessions.db + 초기 JSONL 생성 → idle(준비 완료)
    const sessionId = `${startedAt + 10}-abcd1234`;
    const sessDir = join(project, ".sakana", "sessions");
    await mkdir(sessDir, { recursive: true });
    const logFile = join(sessDir, `${sessionId}.jsonl`);
    await writeFile(logFile, `${JSON.stringify({ type: "message", ts: startedAt + 10, role: "system", content: "You are SakanaCode." })}\n`, "utf8");
    const db = new Database(join(home, "sessions.db"));
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        project TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        name TEXT,
        model TEXT NOT NULL DEFAULT '',
        reasoning_effort TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL
      );
    `);
    db.query("INSERT INTO sessions (id, project, title, name, model, reasoning_effort, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      sessionId,
      project,
      "",
      null,
      "fugu-max",
      "high",
      startedAt + 10,
    );
    db.close();

    const s1 = await world.snapshot();
    expect(s1.agents[0]).toMatchObject({ id: "p1", vendor: "sakana", sessionId, model: "fugu-max", effort: "high", status: "idle", statusSource: "log" });

    // 사용자 지시 기록 → working, 응답 완료 기록 → done
    await writeFile(
      logFile,
      `${JSON.stringify({ type: "message", ts: startedAt + 10, role: "system", content: "You are SakanaCode." })}\n${JSON.stringify({ type: "message", ts: startedAt + 100, role: "user", content: "헬로" })}\n`,
      "utf8",
    );
    const s2 = await world.snapshot();
    expect(s2.agents[0]?.status).toBe("working");

    await writeFile(
      logFile,
      `${JSON.stringify({ type: "message", ts: startedAt + 10, role: "system", content: "You are SakanaCode." })}\n${JSON.stringify({ type: "message", ts: startedAt + 100, role: "user", content: "헬로" })}\n${JSON.stringify({ type: "message", ts: startedAt + 200, role: "assistant", content: "안녕하세요" })}\n`,
      "utf8",
    );
    const s3 = await world.snapshot();
    expect(s3.agents[0]?.status).toBe("done");
    expect(world.markSeen("p1", false)).toBe(true);
    const s4 = await world.snapshot();
    expect(s4.agents[0]).toMatchObject({ status: "idle", seen: true });

    // 추후 herdr 가 네이티브로 인식하면 셸 폴백 기록이 자동 정리되고 herdr 경로로 넘어간다.
    nativeAgents = [{ pane_id: "p1", workspace_id: "w1", tab_id: "t1", cwd: project, agent: "sakana", agent_status: "idle", name: "sakana-1" }];
    const s5 = await world.snapshot();
    expect(s5.agents[0]).toMatchObject({ id: "p1", vendor: "sakana", statusSource: "herdr" });
    expect(world.shellAgent("p1")).toBeUndefined();
  });

  test("sakanaTrustState 는 저장소 신뢰 프롬프트와 거절 종료를 정확히 구분한다", () => {
    const promptScreen = [
      "sam-p14s agent-world main > sakana",
      "Sakana Code may behave in ways you do not intend because of this directory's settings (such as AGENTS.md).",
      "Trust the contents of /home/sam/dev/git-repo/agent-world? [y/N]",
    ].join("\n");
    expect(sakanaTrustState(promptScreen)).toEqual({
      state: "prompt",
      detail: "Trust the contents of /home/sam/dev/git-repo/agent-world? [y/N]",
    });

    const rejectedScreen = [
      promptScreen,
      "hi",
      "Error: repository prompts in /home/sam/dev/git-repo/agent-world were not trusted",
      "sam-p14s agent-world main ×",
    ].join("\n");
    expect(sakanaTrustState(rejectedScreen)).toEqual({ state: "rejected" });

    expect(sakanaTrustState("sam-p14s agent-world main > sakana\n")).toBeUndefined();
  });

  test("sakana --yolo 옵션은 선택 시에만 전달되고, 중복/permission-mode 지정 시 덮어쓰지 않으며, blocked 중 /api/prompt 를 막는다", async () => {
    const binDir = await mkdtemp(join(tmpdir(), "agent-world-sakana-yolo-bin-"));
    const sakanaBin = join(binDir, "sakana");
    await writeFile(sakanaBin, "#!/bin/sh\nexit 0\n", "utf8");
    await chmod(sakanaBin, 0o755);
    const prevPath = process.env.PATH;
    process.env.PATH = `${binDir}:${prevPath ?? ""}`;
    cleanups.push(async () => {
      process.env.PATH = prevPath;
      await rm(binDir, { recursive: true, force: true });
    });

    const { calls } = await startMockHerdr((method) => {
      if (method === "agent.list_manifests") return { result: { manifests: [{ agent: "claude" }] } };
      if (method === "session.snapshot") {
        return {
          result: {
            snapshot: {
              workspaces: [{ workspace_id: "w1", number: 1, label: "proj" }],
              tabs: [{ tab_id: "t1", workspace_id: "w1", label: "main", number: 1 }],
              panes: [{ pane_id: "p1", workspace_id: "w1", tab_id: "t1", cwd: "/tmp/proj" }],
              agents: [],
            },
          },
        };
      }
      if (method === "pane.get_screen") return { result: { text: "sam > " } };
      return { result: {} };
    });

    const shellMap = new Map<string, ShellAgentMark>();
    let shellStatus: "unknown" | "blocked" | "idle" = "unknown";
    const worldStub = {
      isTwin: () => false,
      setTwin: () => {},
      agentStarted: () => {},
      markSeen: () => false,
      promptSent: () => {},
      shellAgent: (id: string) => shellMap.get(id),
      shellAgentStarted: (id: string, mark: ShellAgentMark) => shellMap.set(id, mark),
      shellAgentRemoved: (id: string) => shellMap.delete(id),
      shellStatus: () => shellStatus,
    } as unknown as World;

    const routes = makeRoutes(worldStub);

    // 1) yolo: true → --yolo 포함
    const r1 = await routes["/api/agent/start"]!.POST!(
      new Request("http://localhost/api/agent/start", {
        method: "POST",
        body: JSON.stringify({ paneId: "p1", kind: "sakana", name: "sakana-1", model: "fugu-max", effort: "high", args: [], yolo: true }),
      }),
    );
    expect(r1.status).toBe(200);
    expect(calls.find((c) => c.method === "pane.send_input" && typeof c.params.text === "string")?.params.text).toBe(
      "sakana --model fugu-max --effort high --yolo",
    );

    // 2) 셸 폴백 에이전트가 신뢰 프롬프트(blocked) 대기 중이면 /api/prompt 를 409 agent_blocked 로 거절
    shellStatus = "blocked";
    const blockedPrompt = await routes["/api/prompt"]!.POST!(
      new Request("http://localhost/api/prompt", { method: "POST", body: JSON.stringify({ paneId: "p1", text: "hi" }) }),
    );
    expect(blockedPrompt.status).toBe(409);
    expect((await blockedPrompt.json()) as { code?: string }).toMatchObject({ code: "agent_blocked" });

    // 3) 이미 --permission-mode=... 가 args 에 있으면 --yolo 를 중복 추가하지 않는다
    shellMap.clear();
    calls.length = 0;
    const r2 = await routes["/api/agent/start"]!.POST!(
      new Request("http://localhost/api/agent/start", {
        method: "POST",
        body: JSON.stringify({ paneId: "p1", kind: "sakana", name: "sakana-2", args: ["--permission-mode=accept-edits"], yolo: true }),
      }),
    );
    expect(r2.status).toBe(200);
    expect(calls.find((c) => c.method === "pane.send_input" && typeof c.params.text === "string")?.params.text).toBe(
      "sakana --permission-mode=accept-edits",
    );
  });

  test("World 는 Sakana 저장소 신뢰 프롬프트를 blocked 로 감지하고, 거절 종료 시 셸 폴백을 정리한다", async () => {
    const home = await mkdtemp(join(tmpdir(), "agent-world-sakana-trust-"));
    const state = await mkdtemp(join(tmpdir(), "agent-world-state-"));
    const project = await mkdtemp(join(tmpdir(), "agent-world-proj-"));
    const prevHome = process.env.SAKANA_HOME;
    const prevState = process.env.XDG_STATE_HOME;
    process.env.SAKANA_HOME = home;
    process.env.XDG_STATE_HOME = state;
    cleanups.push(async () => {
      if (prevHome === undefined) delete process.env.SAKANA_HOME;
      else process.env.SAKANA_HOME = prevHome;
      if (prevState === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = prevState;
      await rm(home, { recursive: true, force: true });
      await rm(state, { recursive: true, force: true });
      await rm(project, { recursive: true, force: true });
    });

    await startMockHerdr(() => ({
      result: {
        snapshot: {
          workspaces: [{ workspace_id: "w1", number: 1, label: "proj" }],
          tabs: [{ tab_id: "t1", workspace_id: "w1", label: "main", number: 1 }],
          panes: [{ pane_id: "p1", workspace_id: "w1", tab_id: "t1", cwd: project }],
          agents: [],
        },
      },
    }));

    let screen = [
      "Sakana Code may behave in ways you do not intend because of this directory's settings (such as AGENTS.md).",
      `Trust the contents of ${project}? [y/N]`,
    ].join("\n");
    const world = new World(true);
    world.setScreenReader((id) => (id === "p1" ? screen : undefined));
    world.shellAgentStarted("p1", { vendor: "sakana", name: "sakana-1", startedAt: Date.now() });

    const s1 = await world.snapshot();
    expect(s1.agents).toHaveLength(1);
    expect(s1.agents[0]).toMatchObject({
      id: "p1",
      vendor: "sakana",
      status: "blocked",
      statusSource: "dialog",
      pending: { tool: "Trust", detail: `Trust the contents of ${project}? [y/N]`, asksUser: true },
    });
    expect(world.shellStatus("p1")).toBe("blocked");

    // 사용자가 신뢰를 거절해 종료되면 셸 폴백 기록이 정리된다.
    screen += `\nhi\nError: repository prompts in ${project} were not trusted\n`;
    const s2 = await world.snapshot();
    expect(s2.agents).toHaveLength(0);
    expect(world.shellAgent("p1")).toBeUndefined();
  });

  test("World.snapshot() 은 에이전트가 꺼진 pane 에 남은 herdr 이름까지 reservedNames 로 내보낸다", async () => {
    const state = await mkdtemp(join(tmpdir(), "agent-world-reserved-state-"));
    const prevState = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = state;
    cleanups.push(async () => {
      if (prevState === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = prevState;
      await rm(state, { recursive: true, force: true });
    });

    await startMockHerdr(() => ({
      result: {
        snapshot: {
          workspaces: [{ workspace_id: "w1", number: 1, label: "proj" }],
          tabs: [{ tab_id: "t1", workspace_id: "w1", label: "main", number: 1 }],
          panes: [
            { pane_id: "p1", workspace_id: "w1", tab_id: "t1", cwd: "/tmp" },
            { pane_id: "p2", workspace_id: "w1", tab_id: "t1", cwd: "/tmp/deleted (deleted)" },
          ],
          agents: [
            { pane_id: "p1", workspace_id: "w1", tab_id: "t1", agent: "agy", name: "agy-1", agent_status: "idle" },
            // 에이전트 프로세스가 종료돼 agent 필드가 비었지만 herdr 가 이름을 여전히 점유 중인 pane
            { pane_id: "p2", workspace_id: "w1", tab_id: "t1", name: "agy-2", agent_status: "unknown" },
          ],
        },
      },
    }));

    const world = new World(true);
    const snap = await world.snapshot();
    expect(snap.agents.map((a) => a.name)).toEqual(["agy-1"]);
    expect(snap.reservedNames).toEqual(["agy-1", "agy-2"]);
  });

  test("/api/agent/start 는 autoName 충돌 시 스냅샷·RPC 거절을 피해 다음 빈 이름으로 시작하고, 수동 이름은 바꾸지 않는다", async () => {
    let agy3Taken = true;
    const { calls } = await startMockHerdr((method, params) => {
      if (method === "session.snapshot") {
        return {
          result: {
            snapshot: {
              workspaces: [{ workspace_id: "w1", number: 1, label: "proj" }],
              tabs: [{ tab_id: "t1", workspace_id: "w1", label: "main", number: 1 }],
              panes: [{ pane_id: "p-new", workspace_id: "w1", tab_id: "t1", cwd: "/tmp" }],
              agents: [
                { pane_id: "p1", workspace_id: "w1", tab_id: "t1", agent: "agy", name: "agy-1", agent_status: "idle" },
                { pane_id: "p2", workspace_id: "w1", tab_id: "t1", name: "agy-2", agent_status: "unknown" },
              ],
            },
          },
        };
      }
      if (method === "agent.start") {
        // agy-3 은 스냅샷 직후 경합으로 선점된 상황을 흉내 낸다.
        if (params.name === "agy-3" && agy3Taken) {
          return {
            error: {
              code: "invalid_request",
              message: "agent name agy-3 is already used; candidates: terminal_id=term_1 pane_id=wX:p1 status=Unknown",
            },
          };
        }
        if (params.name === "agy-2") {
          return {
            error: {
              code: "invalid_request",
              message: "agent name agy-2 is already used; candidates: terminal_id=term_2 pane_id=p2 status=Unknown",
            },
          };
        }
        return { result: {} };
      }
      return { result: {} };
    });

    const routes = makeRoutes();
    // 1) autoName: true — 스냅샷에 있는 agy-2 를 건너뛰어 agy-3 시도, RPC 거절 후 agy-4 로 성공
    const autoRes = await routes["/api/agent/start"]!.POST!(
      new Request("http://localhost/api/agent/start", {
        method: "POST",
        body: JSON.stringify({ paneId: "p-new", kind: "agy", name: "agy-2", autoName: true }),
      }),
    );
    expect(autoRes.status).toBe(200);
    expect(await autoRes.json()).toEqual({ ok: true, name: "agy-4" });
    expect(calls.filter((c) => c.method === "agent.start").map((c) => c.params.name)).toEqual(["agy-3", "agy-4"]);

    // 2) autoName: false — 사용자가 직접 지정한 agy-2 는 바꾸지 않고 그대로 에러를 돌려준다
    agy3Taken = false;
    const manualRes = await routes["/api/agent/start"]!.POST!(
      new Request("http://localhost/api/agent/start", {
        method: "POST",
        body: JSON.stringify({ paneId: "p-new", kind: "agy", name: "agy-2", autoName: false }),
      }),
    );
    expect(manualRes.status).toBe(502);
    const manualBody = (await manualRes.json()) as { error: string };
    expect(manualBody.error).toContain("agent name agy-2 is already used");
  });
});

describe("표(once)를 단 요청", () => {
  test("같은 표로 다시 오면 일은 한 번만 하고 같은 답을 준다. 온 것은 글 없이 결과만 적어 둔다", async () => {
    const state = await mkdtemp(join(tmpdir(), "agent-world-state-"));
    const prevState = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = state;
    cleanups.push(async () => {
      if (prevState === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = prevState;
      await rm(state, { recursive: true, force: true });
    });
    const { calls } = await startMockHerdr(() => ({ result: { snapshot: { workspaces: [], tabs: [], panes: [{ pane_id: "p1" }], agents: [] } } }));
    const keys = makeRoutes()["/api/keys"]!.POST!;
    const send = async (once?: string, paneId = "p1"): Promise<[number, unknown]> => {
      const res = await keys(new Request("http://localhost/api/keys", { method: "POST", body: JSON.stringify({ paneId, text: "y", ...(once ? { once } : {}) }) }));
      return [res.status, await res.json()];
    };
    const typed = (): number => calls.filter((c) => c.method === "pane.send_input").length;
    // 앞의 것이 끝나기 전에 다시 와도 하나다.
    expect(await Promise.all([send("a"), send("a")])).toEqual([[200, { ok: true }], [200, { ok: true }]]);
    expect(await send("a")).toEqual([200, { ok: true }]);
    expect(typed()).toBe(1);
    await send("b");
    await send();
    await send();
    expect(typed()).toBe(4);
    // 거절도 같은 답으로 돌려준다.
    const gone = await send("c", "none");
    expect(gone[0]).toBe(404);
    expect(await send("c", "none")).toEqual(gone);
    await appendRecord("notice-answer.jsonl", { end: true });
    const rows = (await readFile(join(state, "agent-world", "notice-answer.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(rows.map((r) => [r.path, r.status, r.again])).toEqual([
      ["/api/keys", 200, false],
      ["/api/keys", 200, true],
      ["/api/keys", 200, true],
      ["/api/keys", 200, false],
      ["/api/keys", 404, false],
      ["/api/keys", 404, true],
      [undefined, undefined, undefined],
    ]);
    expect(JSON.stringify(rows)).not.toContain('"y"');
  });
});

describe("완료 알림의 답장", () => {
  test("새 일을 하는 중인 것과 지난 알림에 답한 것을 갈라 거절하고, 얼마나 지난 알림이었는지 적어 둔다", async () => {
    const state = await mkdtemp(join(tmpdir(), "agent-world-state-"));
    const prevState = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = state;
    cleanups.push(async () => {
      if (prevState === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = prevState;
      await rm(state, { recursive: true, force: true });
    });
    const reply = async (status: AgentView["status"]): Promise<[number, unknown]> => {
      const routes = makeRoutes({}, { agents: [{ paneId: "p1", vendor: "claude", status }], stillDone: false });
      const body = { paneId: "p1", ticket: "run.1.mark", text: "네", once: `once-${status}`, sentAt: Date.now() - 120_000, lateMs: 90_000 };
      const res = await routes["/api/reply"]!.POST!(new Request("http://localhost/api/reply", { method: "POST", body: JSON.stringify(body) }));
      return [res.status, ((await res.json()) as { code?: string }).code];
    };
    expect(await reply("working")).toEqual([409, "busy"]);
    expect(await reply("blocked")).toEqual([409, "busy"]);
    expect(await reply("done")).toEqual([409, "stale"]);
    expect(await reply("idle")).toEqual([409, "stale"]);
    await appendRecord("notice-answer.jsonl", { end: true });
    const rows = (await readFile(join(state, "agent-world", "notice-answer.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(rows.slice(0, 4).map((r) => [r.code, r.lateMs])).toEqual([["busy", 90_000], ["busy", 90_000], ["stale", 90_000], ["stale", 90_000]]);
    expect(rows[0]!.ageMs).toBeGreaterThanOrEqual(120_000);
    expect(rows[0]!.ageMs).toBeLessThan(130_000);
  });

  test("TermPoller 는 poke 직후 0ms 배경 변화로 즉시 감속하지 않고 최소 유예(100ms) 이후 변화에서 감속한다", async () => {
    let screenText = "\x1b[48;5;0m▄▄   \x1b[0m\nline2\nline3";
    const { calls } = await startMockHerdr((method) => {
      if (method === "pane.read") return { result: { read: { text: screenText } } };
      if (method === "pane.send_input") return { result: {} };
      return {
        result: {
          snapshot: {
            workspaces: [],
            tabs: [],
            panes: [{ pane_id: "p1", workspace_id: "w1", tab_id: "t1" }],
            agents: [],
          },
        },
      };
    });

    const routes = makeRoutes();
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    // calm=1(250ms) 모드로 연결해, 0ms 배경 변화로 조기 감속 시 250ms 지연이 발생하는지 확실히 구분한다.
    const res1 = await routes["/api/term"]!.GET!(new Request("http://localhost/api/term?pane=p1&live=1&calm=1", { signal: ac1.signal }));
    const res2 = await routes["/api/term"]!.GET!(new Request("http://localhost/api/term?pane=p1&live=1&calm=1", { signal: ac2.signal }));
    const r1 = res1.body!.getReader();
    const r2 = res2.body!.getReader();

    const init1 = await readEvent(r1);
    const init2 = await readEvent(r2);
    // 건너뛴 칸 배경색 정리가 적용된 화면을 두 구독자가 동일하게 받는다.
    expect(init1).toEqual({ event: "screen", data: { text: "\x1b[48;5;0m▄▄\x1b[49m   \x1b[0m\nline2\nline3" } });
    expect(init2).toEqual(init1);

    // 1) 입력(/api/keys -> poke) 직후 0ms 첫 읽기에서 배경 변화가 잡혀도 최소 유예(100ms) 때문에 16ms 에코 모드를 유지한다.
    screenText = "\x1b[48;5;0m▄▄   \x1b[0m\nspinner-1\nline3";
    await routes["/api/keys"]!.POST!(new Request("http://localhost/api/keys", { method: "POST", body: JSON.stringify({ paneId: "p1", text: "a" }) }));
    const bg1 = await readEvent(r1);
    const bg2 = await readEvent(r2);
    expect(bg1).toEqual({ event: "lines", data: { set: [[1, "spinner-1"]] } });
    expect(bg2).toEqual(bg1);

    // 25ms 뒤 도착한 실제 키 에코는 calm(250ms) 이 아니라 16ms 폴링으로 즉시(< 100ms) 포착되어야 한다.
    await Bun.sleep(25);
    const echoT0 = performance.now();
    screenText = "\x1b[48;5;0m▄▄   \x1b[0m\nechoed\nline3";
    const ev1 = await readEvent(r1);
    const ev2 = await readEvent(r2);
    const echoLatency = performance.now() - echoT0;
    expect(ev1).toEqual({ event: "lines", data: { set: [[1, "echoed"]] } });
    expect(ev2).toEqual(ev1);
    expect(echoLatency).toBeLessThan(120);

    // 2) 최소 유예(100ms)가 지난 뒤 변화가 잡히면 pokedAt=0 으로 감속해 이후 240ms 동안 calm 주기(250ms, <= 3회)로만 폴링한다.
    await Bun.sleep(90);
    screenText = "\x1b[48;5;0m▄▄   \x1b[0m\nafter-min\nline3";
    expect(await readEvent(r1)).toEqual({ event: "lines", data: { set: [[1, "after-min"]] } });
    expect(await readEvent(r2)).toEqual({ event: "lines", data: { set: [[1, "after-min"]] } });

    const readsAfterDecel = calls.filter((c) => c.method === "pane.read").length;
    await Bun.sleep(240);
    const readsDuringCalm = calls.filter((c) => c.method === "pane.read").length - readsAfterDecel;
    expect(readsDuringCalm).toBeLessThanOrEqual(3);

    ac1.abort();
    ac2.abort();
    await r1.cancel();
    await r2.cancel();
  });
});

describe("diffScreen 증분 shift 및 needSnap 캐시", () => {
  const applyShift = (prev: readonly string[], diff: { drop: number; keep: number; tail: string[] }): string[] =>
    prev.slice(diff.drop, diff.drop + diff.keep).concat(diff.tail);

  test("diffScreen 은 동일·줄 변경·append·위로 스크롤·2000줄 롤링·전면 교체를 정확히 판별하고 shift 동치성 불변식을 항상 지킨다", () => {
    const base = Array.from({ length: 20 }, (_, i) => `line-${i}`);

    // 동일 화면
    expect(diffScreen(base, [...base])).toEqual({ kind: "same" });

    // 같은 길이 절반 이하 변경 -> lines
    const modified = [...base];
    modified[3] = "edited-3";
    modified[10] = "edited-10";
    expect(diffScreen(base, modified)).toEqual({ kind: "lines", set: [[3, "edited-3"], [10, "edited-10"]] });

    // Case A (drop = 0): 하단 append
    const appended = [...base, "new-20", "new-21"];
    const dAppend = diffScreen(base, appended);
    expect(dAppend).toEqual({ kind: "shift", drop: 0, keep: 20, tail: ["new-20", "new-21"] });
    if (dAppend.kind === "shift") expect(applyShift(base, dAppend)).toEqual(appended);

    // Case B (drop > 0): 위로 스크롤(고정 높이 20줄, 3줄 밀려 올라감 + 하단 3줄 새 내용)
    const scrolled = [...base.slice(3), "new-20", "new-21", "new-22"];
    const dScroll = diffScreen(base, scrolled);
    expect(dScroll).toEqual({ kind: "shift", drop: 3, keep: 17, tail: ["new-20", "new-21", "new-22"] });
    if (dScroll.kind === "shift") expect(applyShift(base, dScroll)).toEqual(scrolled);

    // 선행 빈 줄이 있어도 첫 비공백 앵커로 shift 를 찾되 불변식을 유지한다.
    const withBlankPrev = ["", "", ...base];
    const withBlankNext = ["", "", ...base.slice(0, 18), "tail-a", "tail-b"];
    const dBlank = diffScreen(withBlankPrev, withBlankNext);
    expect(dBlank.kind).toBe("lines");

    const blankScrollPrev = ["top-0", "top-1", "", "", "anchor-line", "a1", "a2", "a3", "a4", "a5"];
    const blankScrollNext = ["", "", "anchor-line", "a1", "a2", "a3", "a4", "a5", "new-1", "new-2"];
    const dBlankScroll = diffScreen(blankScrollPrev, blankScrollNext);
    expect(dBlankScroll).toEqual({ kind: "shift", drop: 2, keep: 8, tail: ["new-1", "new-2"] });
    if (dBlankScroll.kind === "shift") expect(applyShift(blankScrollPrev, dBlankScroll)).toEqual(blankScrollNext);

    // 2000줄 롤링 버퍼(5줄 롤링)
    const bigPrev = Array.from({ length: 2000 }, (_, i) => `log-${i}`);
    const bigNext = [...bigPrev.slice(5), "log-2000", "log-2001", "log-2002", "log-2003", "log-2004"];
    const dBig = diffScreen(bigPrev, bigNext);
    expect(dBig).toEqual({ kind: "shift", drop: 5, keep: 1995, tail: ["log-2000", "log-2001", "log-2002", "log-2003", "log-2004"] });
    if (dBig.kind === "shift") expect(applyShift(bigPrev, dBig)).toEqual(bigNext);

    // 전혀 다른 전면 교체 -> screen
    const totallyDifferent = Array.from({ length: 20 }, (_, i) => `other-${i}`);
    expect(diffScreen(base, totallyDifferent)).toEqual({ kind: "screen" });
  });

  test("/api/term SSE 스트림은 스크롤·스크롤백 append 시 screen 대신 shift 이벤트를 전송한다", async () => {
    let lines = Array.from({ length: 12 }, (_, i) => `row-${i}`);
    await startMockHerdr((method) => {
      if (method === "pane.read") return { result: { read: { text: lines.join("\n") } } };
      return { result: { snapshot: { workspaces: [], tabs: [], panes: [{ pane_id: "p1", workspace_id: "w1", tab_id: "t1" }], agents: [] } } };
    });

    const routes = makeRoutes();
    const ac = new AbortController();
    const res = await routes["/api/term"]!.GET!(new Request("http://localhost/api/term?pane=p1&live=1", { signal: ac.signal }));
    const reader = res.body!.getReader();

    expect(await readEvent(reader)).toEqual({ event: "screen", data: { text: lines.join("\n") } });

    // 위로 2줄 스크롤
    lines = [...lines.slice(2), "row-12", "row-13"];
    expect(await readEvent(reader)).toEqual({ event: "shift", data: { drop: 2, keep: 10, tail: ["row-12", "row-13"] } });

    // 하단 1줄 추가(back > 0 append 형태)
    lines = [...lines, "row-14"];
    expect(await readEvent(reader)).toEqual({ event: "shift", data: { drop: 0, keep: 12, tail: ["row-14"] } });

    ac.abort();
    await reader.cancel();
  });

  test("needSnap 캐시는 읽기·비구조 요청을 1.5초 TTL 및 동시 병합으로 재사용하고 상태 변경 직후에는 무효화한다", async () => {
    const { calls } = await startMockHerdr((method) => {
      if (method === "session.snapshot") {
        return {
          result: {
            snapshot: {
              workspaces: [{ workspace_id: "w1", number: 1, label: "main" }],
              tabs: [{ tab_id: "t1", workspace_id: "w1" }],
              panes: [{ pane_id: "p1", workspace_id: "w1", tab_id: "t1", cwd: "/tmp" }],
              agents: [{ pane_id: "p1", workspace_id: "w1", tab_id: "t1", agent: "codex", agent_status: "idle" }],
            },
          },
        };
      }
      return { result: {} };
    });

    const routes = makeRoutes();
    // 동시 다중 /api/seen 호출은 in-flight 병합 + 1.5초 TTL 로 session.snapshot 1회만 호출한다.
    const [r1, r2, r3] = await Promise.all([
      routes["/api/seen"]!.POST!(new Request("http://localhost/api/seen", { method: "POST", body: JSON.stringify({ paneId: "p1" }) })),
      routes["/api/seen"]!.POST!(new Request("http://localhost/api/seen", { method: "POST", body: JSON.stringify({ paneId: "p1" }) })),
      routes["/api/dirs"]!.GET!(new Request("http://localhost/api/dirs")),
    ]);
    expect([r1.status, r2.status, r3.status]).toEqual([200, 200, 200]);
    expect(calls.filter((c) => c.method === "session.snapshot").length).toBe(1);

    // 쓰기성 변경(/api/prompt) 완료 후에는 캐시가 무효화돼 다음 조회가 최신 스냅샷을 다시 읽는다.
    await routes["/api/prompt"]!.POST!(
      new Request("http://localhost/api/prompt", { method: "POST", body: JSON.stringify({ paneId: "p1", text: "go" }) }),
    );
    calls.length = 0;
    await routes["/api/seen"]!.POST!(new Request("http://localhost/api/seen", { method: "POST", body: JSON.stringify({ paneId: "p1" }) }));
    expect(calls.filter((c) => c.method === "session.snapshot").length).toBe(1);
  });

  test("안전 가드 경로(/api/prompt·/api/stop·/api/model·/api/agent/start)는 캐시를 우회해 최신 스냅샷으로 상태를 검증한다", async () => {
    let status = "idle";
    let paneOccupied = false;
    const { calls } = await startMockHerdr((method) => {
      if (method === "session.snapshot") {
        return {
          result: {
            snapshot: {
              workspaces: [{ workspace_id: "w1", number: 1, label: "main" }],
              tabs: [{ tab_id: "t1", workspace_id: "w1" }],
              panes: [
                { pane_id: "p1", workspace_id: "w1", tab_id: "t1", cwd: "/tmp" },
                { pane_id: "p2", workspace_id: "w1", tab_id: "t1", cwd: "/tmp" },
              ],
              agents: [
                { pane_id: "p1", workspace_id: "w1", tab_id: "t1", agent: "codex", agent_status: status },
                ...(paneOccupied ? [{ pane_id: "p2", workspace_id: "w1", tab_id: "t1", agent: "claude", agent_status: "idle" }] : []),
              ],
            },
          },
        };
      }
      if (method === "server.agent_manifests") return { result: { manifests: [{ agent: "claude" }] } };
      return { result: {} };
    });

    const routes = makeRoutes();
    // 먼저 /api/seen 으로 p1=idle, p2=비어있음 스냅샷을 캐시에 채운다.
    expect((await routes["/api/seen"]!.POST!(new Request("http://localhost/api/seen", { method: "POST", body: JSON.stringify({ paneId: "p1" }) }))).status).toBe(200);
    expect(calls.filter((c) => c.method === "session.snapshot").length).toBe(1);

    // 1) 직후 p1 이 blocked 로 바뀌었으면 /api/prompt·/api/stop·/api/model 모두 캐시를 타지 않고 즉시 409 agent_blocked 로 막아야 한다.
    status = "blocked";
    const promptRes = await routes["/api/prompt"]!.POST!(
      new Request("http://localhost/api/prompt", { method: "POST", body: JSON.stringify({ paneId: "p1", text: "x".repeat(10_500) }) }),
    );
    expect(promptRes.status).toBe(409);
    expect(((await promptRes.json()) as { code?: string }).code).toBe("agent_blocked");

    const stopRes = await routes["/api/stop"]!.POST!(
      new Request("http://localhost/api/stop", { method: "POST", body: JSON.stringify({ paneId: "p1" }) }),
    );
    expect(stopRes.status).toBe(409);
    expect(((await stopRes.json()) as { code?: string }).code).toBe("agent_blocked");

    const modelRes = await routes["/api/model"]!.POST!(
      new Request("http://localhost/api/model", { method: "POST", body: JSON.stringify({ paneId: "p1", model: "gpt-5.4" }) }),
    );
    expect(modelRes.status).toBe(409);
    expect(((await modelRes.json()) as { code?: string }).code).toBe("agent_blocked");

    // 2) p2 가 그사이 다른 에이전트로 점유됐으면 /api/agent/start(셸 폴백)도 캐시를 타지 않고 최신 점유 상태로 409 를 반환한다.
    paneOccupied = true;
    const startRes = await routes["/api/agent/start"]!.POST!(
      new Request("http://localhost/api/agent/start", {
        method: "POST",
        body: JSON.stringify({ paneId: "p2", kind: "sakana", name: "sakana-1" }),
      }),
    );
    expect(startRes.status).toBe(409);
    expect(((await startRes.json()) as { code?: string }).code).toBe("agent_pane_busy");
  });

  test("snapSeq 세대 가드: 무효화 전에 시작된 느린 snapInflight 가 무효화 뒤 끝나도 스테일 결과를 캐시에 되돌리지 않는다", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-world-herdr-race-"));
    const socketPath = join(dir, "herdr.sock");
    let snapCall = 0;
    let releaseFirst: (() => void) | undefined;
    let firstSnapStarted: (() => void) | undefined;
    const firstStartedPromise = new Promise<void>((r) => {
      firstSnapStarted = r;
    });
    const server: Server = createServer((socket) => {
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl < 0) return;
        const req = JSON.parse(buf.slice(0, nl)) as { id: string; method: string };
        if (req.method === "session.snapshot") {
          snapCall += 1;
          const myCall = snapCall;
          const reply = (hasP2: boolean) => {
            const panes = [
              { pane_id: "p1", workspace_id: "w1", tab_id: "t1", cwd: "/tmp" },
              ...(hasP2 ? [{ pane_id: "p2", workspace_id: "w1", tab_id: "t1", cwd: "/tmp" }] : []),
            ];
            socket.end(
              `${JSON.stringify({
                id: req.id,
                result: {
                  snapshot: {
                    workspaces: [{ workspace_id: "w1", number: 1, label: "main" }],
                    tabs: [{ tab_id: "t1", workspace_id: "w1" }],
                    panes,
                    agents: [{ pane_id: "p1", workspace_id: "w1", tab_id: "t1", agent: "codex", agent_status: "idle" }],
                  },
                },
              })}\n`,
            );
          };
          if (myCall === 1) {
            firstSnapStarted?.();
            releaseFirst = () => reply(false);
            return;
          }
          reply(true);
          return;
        }
        socket.end(`${JSON.stringify({ id: req.id, result: {} })}\n`);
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

    const routes = makeRoutes();
    // 1) 읽기성 요청(/api/seen)이 첫 session.snapshot(p2 없음)을 시작하고 대기 중.
    const slowRead = routes["/api/seen"]!.POST!(new Request("http://localhost/api/seen", { method: "POST", body: JSON.stringify({ paneId: "p1" }) }));
    await firstStartedPromise;

    // 2) 그사이에 상태 변경(/api/prompt)이 freshOnly 로 두 번째 스냅샷을 읽고 완료하며 invalidateSnapCache()(snapSeq++)를 호출.
    const mutateRes = await routes["/api/prompt"]!.POST!(
      new Request("http://localhost/api/prompt", { method: "POST", body: JSON.stringify({ paneId: "p1", text: "go" }) }),
    );
    expect(mutateRes.status).toBe(200);
    const callsAfterMutate = snapCall;

    // 3) 이제 무효화 전 시작됐던 느린 첫 번째 스냅샷이 뒤늦게 완료된다.
    releaseFirst?.();
    expect((await slowRead).status).toBe(200);

    // 4) 스테일 결과가 캐시에 기록되지 않았으므로 다음 /api/seen 은 새 스냅샷을 조회해야 한다.
    const nextRead = await routes["/api/seen"]!.POST!(new Request("http://localhost/api/seen", { method: "POST", body: JSON.stringify({ paneId: "p1" }) }));
    expect(nextRead.status).toBe(200);
    expect(snapCall).toBe(callsAfterMutate + 1);
  });
});

describe("갓 띄운 에이전트의 첫 지시", () => {
  const NOT_READY = { code: "agent_not_ready", message: "agent p1 is not an active named agent" };

  /** replies: agent.prompt 에 차례로 줄 거절(없으면 받음). after: 첫 거절 뒤 스냅샷의 에이전트. */
  async function boot(opts: { rejects: number; error?: { code: string; message: string }; after?: Record<string, unknown> | null; bootPromptMs?: number; asking?: () => boolean }) {
    let prompts = 0;
    const { calls } = await startMockHerdr((method) => {
      if (method === "agent.prompt") {
        prompts += 1;
        return prompts <= opts.rejects ? { error: opts.error ?? NOT_READY } : { result: {} };
      }
      const agent = prompts > 0 && opts.after !== undefined ? opts.after : { agent_status: "unknown", launch_pending: true };
      const pane = { pane_id: "p1", workspace_id: "w1", tab_id: "t1", agent: "codex" };
      return { result: { snapshot: { workspaces: [], tabs: [], panes: [pane], agents: agent ? [{ ...pane, ...agent }] : [] } } };
    });
    let bridge!: ControlBridge;
    const sent: unknown[] = [];
    makeRoutes(
      { waitingOnCard: async () => prompts > 0 && (opts.asking?.() ?? false), promptSent: (_id: string, text?: string) => void sent.push(text) } as unknown as Partial<World>,
      { registerBridge: (b) => (bridge = b), bootPromptMs: opts.bootPromptMs },
    );
    return { bridge, sent, tries: () => calls.filter((c) => c.method === "agent.prompt").length };
  }
  const codeOf = (p: Promise<void>) => p.then(() => "ok", (e: { code?: string; status?: number }) => e.code ?? e.status);

  test("기동 중이라는 거절이 두 번 나도 다시 보내 한 번만 받아들여진다", async () => {
    const { bridge, sent, tries } = await boot({ rejects: 2 });
    expect(await codeOf(bridge.sendPrompt("p1", "브리프", { booting: true }))).toBe("ok");
    expect(tries()).toBe(3);
    expect(sent).toEqual(["브리프"]);
  });

  test("상한을 넘기면 agent_not_ready 로 끝난다", async () => {
    const { bridge, sent, tries } = await boot({ rejects: Infinity, bootPromptMs: 300 });
    expect(await codeOf(bridge.sendPrompt("p1", "브리프", { booting: true }))).toBe("agent_not_ready");
    expect(tries()).toBe(2);
    expect(sent).toEqual([]);
  });

  test("기다리는 사이 막히거나, 질문을 띄우거나, pane 이 사라지면 더 보내지 않는다", async () => {
    const blocked = await boot({ rejects: Infinity, after: { agent_status: "blocked" } });
    expect(await codeOf(blocked.bridge.sendPrompt("p1", "브리프", { booting: true }))).toBe("agent_blocked");
    expect(blocked.tries()).toBe(1);
    const asking = await boot({ rejects: Infinity, asking: () => true });
    expect(await codeOf(asking.bridge.sendPrompt("p1", "브리프", { booting: true }))).toBe("agent_blocked");
    expect(asking.tries()).toBe(1);
    const gone = await boot({ rejects: Infinity, after: null });
    expect(await codeOf(gone.bridge.sendPrompt("p1", "브리프", { booting: true }))).toBe(404);
    expect(gone.tries()).toBe(1);
  });

  test("다른 오류와, 갓 띄운 것이 아닌 평소 지시는 다시 보내지 않는다", async () => {
    const other = await boot({ rejects: Infinity, error: { code: "internal", message: "boom" } });
    expect(await codeOf(other.bridge.sendPrompt("p1", "브리프", { booting: true }))).toBe("internal");
    expect(other.tries()).toBe(1);
    const plain = await boot({ rejects: Infinity });
    expect(await codeOf(plain.bridge.sendPrompt("p1", "지시"))).toBe("agent_not_ready");
    expect(plain.tries()).toBe(1);
  });
});

describe("닫은 pane 의 마을 정리", () => {
  const wt = (linked: boolean, key = "repo") => ({ repo_key: key, repo_root: "/tmp", is_linked_worktree: linked });
  const pane = (pane_id: string, workspace_id: string, tab_id: string) => ({ pane_id, workspace_id, tab_id });
  const snapshot = {
    workspaces: [
      { workspace_id: "ws-main", number: 1, label: "main", worktree: wt(false) },
      { workspace_id: "ws-link", number: 2, label: "link", worktree: wt(true) },
      { workspace_id: "ws-other", number: 3, label: "other", worktree: wt(true, "elsewhere") },
    ],
    tabs: [
      { tab_id: "t1", workspace_id: "ws-main" },
      { tab_id: "t2", workspace_id: "ws-main" },
      { tab_id: "t3", workspace_id: "ws-link" },
      { tab_id: "t4", workspace_id: "ws-other" },
    ],
    panes: [pane("p1", "ws-main", "t1"), pane("p2", "ws-main", "t1"), pane("p3", "ws-main", "t2"), pane("p4", "ws-link", "t3"), pane("p5", "ws-other", "t4")],
    agents: [],
  };

  async function close(body: Record<string, unknown>, opts: { refuse?: boolean; storeFails?: boolean } = {}) {
    const order: string[] = [];
    await startMockHerdr((method) => {
      if (method === "session.snapshot") return { result: { snapshot } };
      order.push(method);
      return opts.refuse ? { error: { code: "worktree_dirty", message: "dirty" } } : { result: {} };
    });
    const closed: string[][] = [];
    const routes = makeRoutes({}, {
      panesClosed: async (ids) => {
        order.push("panesClosed");
        closed.push(ids);
        if (opts.storeFails) throw new Error("disk full");
      },
    });
    const res = await routes["/api/close"]!.POST!(new Request("http://localhost/api/close", { method: "POST", body: JSON.stringify(body) }));
    return { status: res.status, closed, order };
  }

  test("pane·탭·스페이스·묶음 닫기마다 함께 사라지는 pane 만 알린다", async () => {
    expect(await close({ kind: "pane", id: "p1" })).toEqual({ status: 200, closed: [["p1"]], order: ["pane.close", "panesClosed"] });
    expect((await close({ kind: "tab", id: "t1" })).closed).toEqual([["p1", "p2"]]);
    expect((await close({ kind: "workspace", id: "ws-main" })).closed).toEqual([["p1", "p2", "p3"]]);
    expect((await close({ kind: "workspace", id: "ws-main", group: true })).closed).toEqual([["p1", "p2", "p3", "p4"]]);
    expect(await close({ kind: "workspace", id: "ws-link", removeWorktree: true })).toEqual({ status: 200, closed: [["p4"]], order: ["worktree.remove", "panesClosed"] });
  });

  test("herdr 가 닫기를 거절하면 명단을 건드리지 않고, 명단 정리가 실패해도 닫기는 성공으로 답한다", async () => {
    const refused = await close({ kind: "workspace", id: "ws-link", removeWorktree: true }, { refuse: true });
    expect([refused.status, refused.closed]).toEqual([502, []]);
    const quiet = console.error;
    console.error = () => {};
    try {
      expect((await close({ kind: "pane", id: "p1" }, { storeFails: true })).status).toBe(200);
    } finally {
      console.error = quiet;
    }
  });
});

describe("Claude 입력창 안전 전송(오버플로우·사전 점검·선두 ! 차단·셸 모드 원복)", () => {
  const CLAUDE_SNAP = {
    workspaces: [],
    tabs: [],
    panes: [
      { pane_id: "claude", workspace_id: "w", tab_id: "t" },
      { pane_id: "codex", workspace_id: "w", tab_id: "t" },
    ],
    agents: [
      { pane_id: "claude", workspace_id: "w", tab_id: "t", agent: "claude", agent_status: "idle" },
      { pane_id: "codex", workspace_id: "w", tab_id: "t", agent: "codex", agent_status: "idle" },
    ],
  };

  test("(1) '─── ↑ 41 more ───' 오버플로우 입력창을 tailMark 로 확인해 롤백 없이 정상 제출한다", async () => {
    let pastedLines: string[] = [];
    const { calls } = await startMockHerdr((method, params) => {
      if (method === "session.snapshot") return { result: { snapshot: CLAUDE_SNAP } };
      if (method === "pane.send_input") {
        if (typeof params.text === "string") pastedLines = params.text.split("\n");
        if (Array.isArray(params.keys) && params.keys.includes("enter")) pastedLines = [];
      }
      if (method === "pane.read") {
        if (pastedLines.length > 20) {
          const hidden = pastedLines.length - 12;
          return {
            result: {
              read: {
                text: `─── ↑ ${hidden} more ${"─".repeat(50)}\n${pastedLines.slice(-12).join("\n")}\n${"─".repeat(70)}\n`,
              },
            },
          };
        }
        return { result: { read: { text: `${"─".repeat(70)}\n❯\u00a0${pastedLines.join("\n")}\n${"─".repeat(70)}\n` } } };
      }
      return { result: {} };
    });

    const routes = makeRoutes();
    const longBrief = Array.from({ length: 53 }, (_, i) => `브리프 항목 ${i + 1}: 세부 지시 내용`).join("\n");
    const res = await routes["/api/prompt"]!.POST!(
      new Request("http://localhost/api/prompt", { method: "POST", body: JSON.stringify({ paneId: "claude", text: longBrief }) }),
    );
    expect(res.status).toBe(200);
    const inputs = calls.filter((c) => c.method === "pane.send_input").map((c) => c.params.text ?? c.params.keys);
    expect(inputs).toEqual([longBrief, ["enter"]]);
  });

  test("(2) 전송 전 입력창에 초안이나 셸 모드('!')가 있으면 herdrInput 호출 없이 즉시 409 composer_draft 로 거절한다", async () => {
    let screen = "";
    const { calls } = await startMockHerdr((method) => {
      if (method === "session.snapshot") return { result: { snapshot: CLAUDE_SNAP } };
      if (method === "pane.read") return { result: { read: { text: screen } } };
      return { result: {} };
    });

    const routes = makeRoutes();
    const send = () =>
      routes["/api/prompt"]!.POST!(
        new Request("http://localhost/api/prompt", { method: "POST", body: JSON.stringify({ paneId: "claude", text: "새 지시" }) }),
      );

    // 2a) 기존 텍스트 초안
    screen = `${"─".repeat(40)}\n❯\u00a0사람이 치던 초안\n${"─".repeat(40)}\n`;
    const rDraft = await send();
    expect(rDraft.status).toBe(409);
    expect(((await rDraft.json()) as { code?: string }).code).toBe("composer_draft");
    expect(calls.some((c) => c.method === "pane.send_input")).toBe(false);

    // 2b) 빈 셸 모드('!') + 내장 플레이스홀더
    calls.length = 0;
    screen = `${"─".repeat(40)}\n!\u00a0Try "fix typecheck errors"\n${"─".repeat(40)}\n  ! for shell mode\n`;
    const rEmptyShell = await send();
    expect(rEmptyShell.status).toBe(409);
    expect(((await rEmptyShell.json()) as { code?: string }).code).toBe("composer_draft");
    expect(calls.some((c) => c.method === "pane.send_input")).toBe(false);

    // 2c) 초안이 있는 셸 모드('! git status')
    calls.length = 0;
    screen = `${"─".repeat(40)}\n!\u00a0git status\n${"─".repeat(40)}\n  ! for shell mode\n`;
    const rDirtyShell = await send();
    expect(rDirtyShell.status).toBe(409);
    expect(((await rDirtyShell.json()) as { code?: string }).code).toBe("composer_draft");
    expect(calls.some((c) => c.method === "pane.send_input")).toBe(false);

    // 2d) 오버플로우된 기존 초안
    calls.length = 0;
    screen = `─── ↑ 12 more ${"─".repeat(30)}\n이전 긴 초안 마지막 줄\n${"─".repeat(40)}\n`;
    const rOverflow = await send();
    expect(rOverflow.status).toBe(409);
    expect(((await rOverflow.json()) as { code?: string }).code).toBe("composer_draft");
    expect(calls.some((c) => c.method === "pane.send_input")).toBe(false);
  });

  test("(2-1) 전송 전 입력창에 Claude 회색 제안 문구(38;2;120;120;120 / 95;95;95 / 90m)가 떠 있어도 빈 입력창으로 보고 정상 전송한다", async () => {
    for (const ghostLine of [
      "❯\u00a0\x1b[0m\x1b[38;2;120;120;120m파이프라인 48547 결과 확인해 주세요\x1b[0m",
      "❯\u00a0\x1b[38;2;95;95;95m이 이름표로 확정하고 1단계 시작해줘\x1b[39m",
      "❯\u00a0\x1b[90mCI 결과를 지금 확인해 드릴까요?\x1b[39m",
    ]) {
      let boxLine = ghostLine;
      const { calls } = await startMockHerdr((method, params) => {
        if (method === "session.snapshot") return { result: { snapshot: CLAUDE_SNAP } };
        if (method === "pane.send_input") {
          if (typeof params.text === "string") boxLine = `❯\u00a0${params.text}`;
          if (Array.isArray(params.keys) && params.keys.includes("enter")) boxLine = "❯\u00a0";
        }
        if (method === "pane.read") return { result: { read: { text: `${"─".repeat(40)}\n${boxLine}\n${"─".repeat(40)}\n` } } };
        return { result: {} };
      });
      const routes = makeRoutes();
      const res = await routes["/api/prompt"]!.POST!(
        new Request("http://localhost/api/prompt", { method: "POST", body: JSON.stringify({ paneId: "claude", text: "다른 지시 보내기" }) }),
      );
      expect(res.status).toBe(200);
      const inputs = calls.filter((c) => c.method === "pane.send_input").map((c) => c.params.text ?? c.params.keys);
      expect(inputs).toEqual(["다른 지시 보내기", ["enter"]]);
    }
  });

  test("(3) '!1398' 한 줄·여러 줄 지시는 Claude 대상 모든 경로에서 'MR !1398...' 으로 변환된다", async () => {
    expect(sanitizeClaudePrompt("!1398이 실패해요")).toBe("MR !1398이 실패해요");
    expect(sanitizeClaudePrompt("  !1400 머지해 주세요")).toBe("MR !1400 머지해 주세요");
    expect(sanitizeClaudePrompt("!1398\n리뷰 반영\n테스트 추가")).toBe("MR !1398\n리뷰 반영\n테스트 추가");
    expect(sanitizeClaudePrompt("!git pull", { allowShell: true })).toBe("!git pull");
    expect(sanitizeClaudePrompt("!git pull", { allowShell: false })).toBe("\\!git pull");

    let box = "";
    const { calls } = await startMockHerdr((method, params) => {
      if (method === "session.snapshot") return { result: { snapshot: CLAUDE_SNAP } };
      if (method === "pane.send_input") {
        if (typeof params.text === "string") box += params.text;
        if (Array.isArray(params.keys) && params.keys.includes("enter")) box = "";
      }
      if (method === "pane.read") return { result: { read: { text: `${"─".repeat(40)}\n❯\u00a0${box}\n${"─".repeat(40)}\n` } } };
      return { result: {} };
    });

    const routes = makeRoutes();
    // 한 줄 MR 지시
    const r1 = await routes["/api/prompt"]!.POST!(
      new Request("http://localhost/api/prompt", { method: "POST", body: JSON.stringify({ paneId: "claude", text: "!1398이 깨졌어요" }) }),
    );
    expect(r1.status).toBe(200);
    // 여러 줄 MR 지시(앞 공백 포함)
    const r2 = await routes["/api/prompt"]!.POST!(
      new Request("http://localhost/api/prompt", { method: "POST", body: JSON.stringify({ paneId: "claude", text: "  !1400 머지해 주세요\nCI 확인 후 진행" }) }),
    );
    expect(r2.status).toBe(200);
    // 비-Claude(Codex) 는 변환하지 않는다.
    const r3 = await routes["/api/prompt"]!.POST!(
      new Request("http://localhost/api/prompt", { method: "POST", body: JSON.stringify({ paneId: "codex", text: "!1398 확인" }) }),
    );
    expect(r3.status).toBe(200);

    const claudeTexts = calls
      .filter((c) => c.method === "pane.send_input" && typeof c.params.text === "string")
      .map((c) => c.params.text);
    expect(claudeTexts).toEqual(["MR !1398이 깨졌어요", "MR !1400 머지해 주세요\nCI 확인 후 진행"]);
    expect(calls.find((c) => c.method === "agent.prompt")?.params.text).toBe("!1398 확인");
  });

  test("(4) 코디네이터 경로의 일반 선두 '!' 는 안전화하고, 웹 UI 의 '!git pull' 셸 명령은 유지한다", async () => {
    // 실제 Claude Code 2.1.358 동작 모사: 빈 입력창에 '!' 로 시작하는 문자열이 들어가면 '!' 셸 모드로 전환된다.
    let shellMode = false;
    let body = "";
    const { calls } = await startMockHerdr((method, params) => {
      if (method === "session.snapshot") return { result: { snapshot: CLAUDE_SNAP } };
      if (method === "pane.send_input") {
        if (typeof params.text === "string") {
          if (!shellMode && body === "" && params.text.startsWith("!")) {
            shellMode = true;
            body = params.text.slice(1);
          } else {
            body += params.text;
          }
        }
        if (Array.isArray(params.keys) && params.keys.includes("enter")) {
          shellMode = false;
          body = "";
        }
      }
      if (method === "pane.read") {
        const promptGlyph = shellMode ? "!" : "❯";
        const footer = shellMode ? "  ! for shell mode\n" : "";
        return { result: { read: { text: `${"─".repeat(40)}\n${promptGlyph}\u00a0${body}\n${"─".repeat(40)}\n${footer}` } } };
      }
      return { result: {} };
    });

    let bridge!: ControlBridge;
    const routes = makeRoutes({}, { registerBridge: (b) => (bridge = b) });

    // 4a) 웹 UI `/api/prompt`: '!git pull' 은 그대로 전달돼 셸 모드로 정상 제출된다.
    const webRes = await routes["/api/prompt"]!.POST!(
      new Request("http://localhost/api/prompt", { method: "POST", body: JSON.stringify({ paneId: "claude", text: "!git pull" }) }),
    );
    expect(webRes.status).toBe(200);
    expect(calls.filter((c) => c.method === "pane.send_input").map((c) => c.params.text ?? c.params.keys)).toEqual([
      "!git pull",
      ["enter"],
    ]);

    // 4b) 코디네이터 `/api/projects/ctl/send` 경로: 일반 선두 '!' 와 '!숫자' 모두 셸 모드 진입을 차단한다.
    const tmp = await mkdtemp(join(tmpdir(), "aw-proj-safety-"));
    const repo = join(tmp, "repo");
    await mkdir(repo);
    cleanups.push(() => rm(tmp, { recursive: true, force: true }));

    const store = new ProjectStore({ dir: join(tmp, "state") });
    const proj = await store.create({ name: "안전 마을", repos: [repo] });
    await store.addMembers(proj.id, [{ paneId: "claude", role: "워커" }]);
    const pRoutes = projectRoutes({
      store,
      world: { has: async () => true, snapshot: async () => ({ agents: [] }) } as unknown as World,
      bridge,
      readonly: false,
      guarded: (h) => h,
      json: (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } }),
      refresh: () => {},
      fresh: async () => undefined,
    });

    calls.length = 0;
    const ctlShellRes = await pRoutes["/api/projects/ctl/send"]!.POST!(
      new Request("http://localhost/api/projects/ctl/send", {
        method: "POST",
        body: JSON.stringify({ project: proj.id, paneId: "claude", prompt: "!git pull" }),
      }),
    );
    expect(ctlShellRes.status).toBe(200);
    expect(calls.filter((c) => c.method === "pane.send_input").map((c) => c.params.text ?? c.params.keys)).toEqual([
      "\\!git pull",
      ["enter"],
    ]);

    calls.length = 0;
    const ctlMrRes = await pRoutes["/api/projects/ctl/send"]!.POST!(
      new Request("http://localhost/api/projects/ctl/send", {
        method: "POST",
        body: JSON.stringify({ project: proj.id, paneId: "claude", prompt: "!1398 확인해 주세요" }),
      }),
    );
    expect(ctlMrRes.status).toBe(200);
    expect(calls.filter((c) => c.method === "pane.send_input").map((c) => c.params.text ?? c.params.keys)).toEqual([
      "MR !1398 확인해 주세요",
      ["enter"],
    ]);
  });

  test("(5) 롤백 시 전송 전 셸 모드가 아니었다면 빈 '!' 셸 모드까지 해제하고, 원래 있던 사람 초안은 절대 지우지 않는다", async () => {
    // 5a) 전송 전에는 일반 빈 입력창('❯ ')이었는데 붙여넣기 후 뜻밖의 '!' 셸 모드 + [Pasted text #1] 이 된 경우:
    // Backspace 1회로 [Pasted text #1] 삭제 -> 빈 '! Try "..."' 남음 -> 추가 Backspace 1회로 '❯ ' 복구.
    let shellMode = false;
    let pasted = false;
    let body = "";
    const { calls } = await startMockHerdr((method, params) => {
      if (method === "session.snapshot") return { result: { snapshot: CLAUDE_SNAP } };
      if (method === "pane.send_input") {
        if (typeof params.text === "string") {
          shellMode = true;
          pasted = true;
        }
        if (Array.isArray(params.keys)) {
          for (const k of params.keys as string[]) {
            if (k !== "backspace") continue;
            if (pasted) {
              pasted = false;
            } else if (body.length > 0) {
              body = body.slice(0, -1);
            } else if (shellMode) {
              shellMode = false;
            }
          }
        }
      }
      if (method === "pane.read") {
        const glyph = shellMode ? "!" : "❯";
        const content = pasted ? "[Pasted text #1 +5 lines]" : body || 'Try "fix typecheck errors"';
        const footer = shellMode ? "  ! for shell mode\n" : "";
        return { result: { read: { text: `${"─".repeat(40)}\n${glyph}\u00a0${content}\n${"─".repeat(40)}\n${footer}` } } };
      }
      return { result: {} };
    });

    const routes = makeRoutes();
    const resReset = await routes["/api/prompt"]!.POST!(
      new Request("http://localhost/api/prompt", { method: "POST", body: JSON.stringify({ paneId: "claude", text: "일반 지시" }) }),
    );
    expect(resReset.status).toBe(409);
    expect(((await resReset.json()) as { code?: string }).code).toBe("composer_draft");
    expect(shellMode).toBe(false);
    expect(pasted).toBe(false);
    const resetBackspaces = calls
      .filter((c) => c.method === "pane.send_input" && Array.isArray(c.params.keys))
      .flatMap((c) => c.params.keys as string[]);
    expect(resetBackspaces).toEqual(["backspace", "backspace"]);

    // 5b) 사전 점검에서 입력창이 안 보인 경합 상황에서 사람이 셸 모드에 적어 둔 초안('! git status ')이 이미 있던 경우:
    // 방금 넣은 'hello'(5글자)만 지우고 사람 초안('git status ')과 셸 모드는 그대로 보존한다.
    let sent = false;
    let humanShell = true;
    let humanText = "git status ";
    await startMockHerdr((method, params) => {
      if (method === "session.snapshot") return { result: { snapshot: CLAUDE_SNAP } };
      if (method === "pane.send_input") {
        if (typeof params.text === "string") {
          sent = true;
          humanText += params.text;
        }
        if (Array.isArray(params.keys)) {
          for (const k of params.keys as string[]) {
            if (k !== "backspace") continue;
            if (humanText.length > 0) humanText = humanText.slice(0, -1);
            else if (humanShell) humanShell = false;
          }
        }
      }
      if (method === "pane.read") {
        if (!sent) return { result: { read: { text: "" } } };
        const glyph = humanShell ? "!" : "❯";
        return { result: { read: { text: `${"─".repeat(40)}\n${glyph}\u00a0${humanText}\n${"─".repeat(40)}\n` } } };
      }
      return { result: {} };
    });

    const routes2 = makeRoutes();
    const resKeep = await routes2["/api/prompt"]!.POST!(
      new Request("http://localhost/api/prompt", { method: "POST", body: JSON.stringify({ paneId: "claude", text: "hello" }) }),
    );
    expect(resKeep.status).toBe(409);
    expect(((await resKeep.json()) as { code?: string }).code).toBe("composer_draft");
    expect(humanShell).toBe(true);
    expect(humanText).toBe("git status ");
  });

  test("갓 기동한(booting) Claude 세션에서 초기 화면이 비어 있다가 긴 브리프가 오버플로우돼도 오탐 롤백 없이 제출한다", async () => {
    let phase: string = "booting";
    const { calls } = await startMockHerdr((method, params) => {
      if (method === "session.snapshot") return { result: { snapshot: CLAUDE_SNAP } };
      if (method === "pane.send_input") {
        if (typeof params.text === "string") phase = "overflow";
        if (Array.isArray(params.keys) && params.keys.includes("enter")) phase = "submitted";
      }
      if (method === "pane.read") {
        if (phase === "booting") return { result: { read: { text: "" } } };
        if (phase === "overflow") {
          return {
            result: {
              read: {
                text: `─── ↑ 41 more ${"─".repeat(40)}\n  마지막 작업 지시 끝줄입니다.\n${"─".repeat(54)}\n`,
              },
            },
          };
        }
        return { result: { read: { text: `${"─".repeat(54)}\n❯ \n${"─".repeat(54)}\n` } } };
      }
      return { result: {} };
    });

    let bridge!: ControlBridge;
    makeRoutes({}, { registerBridge: (b) => (bridge = b) });
    const longBrief = Array.from({ length: 45 }, (_, i) => (i === 44 ? "마지막 작업 지시 끝줄입니다." : `지시 라인 ${i + 1}`)).join("\n");
    await bridge.sendPrompt("claude", longBrief, { booting: true, naturalLanguage: true });
    expect(phase).toBe("submitted");
    expect(calls.some((c) => c.method === "pane.send_input" && Array.isArray(c.params.keys) && c.params.keys.includes("backspace"))).toBe(false);
    expect(calls.some((c) => c.method === "pane.send_input" && Array.isArray(c.params.keys) && c.params.keys.includes("enter"))).toBe(true);
  });
});

describe("ControlBridge.closePane 및 /api/projects/ctl/retire 닫기 통합", () => {
  test("단독 워크스페이스 닫기·다중 패인 중 해당 패인만 닫기·오프라인 처리를 워크트리 삭제 없이 수행한다", async () => {
    const wt = (linked: boolean) => ({ repo_key: "repo", repo_root: "/tmp/repo", is_linked_worktree: linked });
    const panes = [
      { pane_id: "p-solo", workspace_id: "ws-solo", tab_id: "t-solo" },
      { pane_id: "p-multi-1", workspace_id: "ws-multi", tab_id: "t-m1" },
      { pane_id: "p-multi-2", workspace_id: "ws-multi", tab_id: "t-m2" },
    ];
    const { calls } = await startMockHerdr((method) => {
      if (method === "session.snapshot") {
        return {
          result: {
            snapshot: {
              workspaces: [
                { workspace_id: "ws-solo", number: 1, label: "worker-wt", worktree: wt(true) },
                { workspace_id: "ws-multi", number: 2, label: "shared", worktree: wt(false) },
              ],
              tabs: [
                { tab_id: "t-solo", workspace_id: "ws-solo" },
                { tab_id: "t-m1", workspace_id: "ws-multi" },
                { tab_id: "t-m2", workspace_id: "ws-multi" },
              ],
              panes,
              agents: panes.map((p) => ({ ...p, agent: "claude", agent_status: "idle" })),
            },
          },
        };
      }
      return { result: {} };
    });

    const tmp = await mkdtemp(join(tmpdir(), "aw-retire-bridge-"));
    const repo = join(tmp, "repo");
    await mkdir(repo);
    cleanups.push(() => rm(tmp, { recursive: true, force: true }));
    const store = new ProjectStore({ dir: join(tmp, "state") });
    const proj = await store.create({ name: "퇴장 마을", repos: [repo] });
    await store.addMembers(proj.id, [
      { paneId: "p-solo", role: "단독별채" },
      { paneId: "p-multi-1", role: "공유패인1" },
      { paneId: "p-multi-2", role: "공유패인2" },
      { paneId: "p-offline", role: "오프라인" },
    ]);

    let bridge!: ControlBridge;
    const removedBatches: string[][] = [];
    makeRoutes({}, {
      registerBridge: (b) => (bridge = b),
      panesClosed: async (ids) => {
        removedBatches.push(ids);
        await store.removePanes(ids);
      },
    });

    // 1) 단독 워크스페이스 패인 -> workspace.close (워크트리 삭제/그룹 닫기 금지) + panesClosed 호출
    expect(await bridge.closePane!("p-solo")).toEqual({ closed: true, scope: "workspace" });
    expect(calls.find((c) => c.method === "workspace.close")?.params).toEqual({ workspace_id: "ws-solo" });
    expect(calls.some((c) => c.method === "worktree.remove")).toBe(false);
    expect(removedBatches).toEqual([["p-solo"]]);
    expect(store.get(proj.id)?.members.some((m) => m.paneId === "p-solo")).toBe(false);

    // 2) 다중 패인 워크스페이스 -> pane.close 로 해당 패인만 닫고 형제 패인은 유지
    calls.length = 0;
    expect(await bridge.closePane!("p-multi-1")).toEqual({ closed: true, scope: "pane" });
    expect(calls.find((c) => c.method === "pane.close")?.params).toEqual({ pane_id: "p-multi-1" });
    expect(calls.some((c) => c.method === "workspace.close" || c.method === "worktree.remove")).toBe(false);
    expect(removedBatches).toEqual([["p-solo"], ["p-multi-1"]]);
    expect(store.get(proj.id)?.members.some((m) => m.paneId === "p-multi-1")).toBe(false);
    expect(store.get(proj.id)?.members.some((m) => m.paneId === "p-multi-2")).toBe(true);

    // 3) 오프라인 패인 -> herdr 닫기 호출 없이 { closed: false } 반환
    calls.length = 0;
    expect(await bridge.closePane!("p-offline")).toEqual({ closed: false });
    expect(calls.some((c) => c.method === "pane.close" || c.method === "workspace.close" || c.method === "worktree.remove")).toBe(false);
  });
});

describe("ControlBridge.spawnAgent 사전 검증·삭제된 cwd 복구·신뢰 프롬프트 구분", () => {
  test("모델·effort·codeMode 충돌·잘못된 브랜치 검증 실패 시 worktree/workspace 생성을 호출하지 않는다", async () => {
    const { calls } = await startMockHerdr((method) => {
      if (method === "session.snapshot") return { result: { snapshot: { workspaces: [], tabs: [], panes: [], agents: [] } } };
      return { result: {} };
    });
    const repo = await mkdtemp(join(tmpdir(), "aw-spawn-precheck-"));
    cleanups.push(() => rm(repo, { recursive: true, force: true }));

    let bridge!: ControlBridge;
    makeRoutes({}, { registerBridge: (b) => (bridge = b) });

    // 1) 카탈로그에 없는 모델 ID → worktree.create 0회
    await expect(
      bridge.spawnAgent({ repoPath: repo, worktree: true, branch: "feat/x", kind: "claude", model: "claude-opus-5-6", effort: "high" }),
    ).rejects.toThrow(/allowed: opus, fable, sonnet, haiku/);
    expect(calls.some((c) => c.method === "worktree.create" || c.method === "workspace.create" || c.method === "tab.create")).toBe(false);

    // 2) 받지 않는 effort → workspace.create 0회
    await expect(
      bridge.spawnAgent({ repoPath: repo, worktree: false, kind: "claude", model: "opus", effort: "ultra" }),
    ).rejects.toThrow(/allowed: low, medium, high, xhigh, max/);
    expect(calls.some((c) => c.method === "worktree.create" || c.method === "workspace.create" || c.method === "tab.create")).toBe(false);

    // 3) Code Mode + --settings 충돌 → worktree.create 0회
    await expect(
      bridge.spawnAgent({ repoPath: repo, worktree: true, branch: "feat/y", kind: "claude", codeMode: true, args: ["--settings", "{}"] }),
    ).rejects.toThrow(/--settings/);
    expect(calls.some((c) => c.method === "worktree.create" || c.method === "workspace.create" || c.method === "tab.create")).toBe(false);

    // 4) - 로 시작하는 브랜치명 → worktree.create 0회
    await expect(
      bridge.spawnAgent({ repoPath: repo, worktree: true, branch: "-bad", kind: "claude" }),
    ).rejects.toThrow(/-/);
    expect(calls.some((c) => c.method === "worktree.create")).toBe(false);
  });

  test("worktree.create 가 삭제된 cwd 를 물고 있는 기존 빈 셸 pane 을 재반환하면 cd 로 복구한 뒤 agent.start 를 실행한다", async () => {
    const repo = await mkdtemp(join(tmpdir(), "aw-spawn-recover-"));
    const wtDir = join(repo, "wt-reborn");
    await mkdir(wtDir);
    cleanups.push(() => rm(repo, { recursive: true, force: true }));

    let cwdRecovered = false;
    const order: string[] = [];
    const { calls } = await startMockHerdr((method, params) => {
      if (method === "worktree.create") {
        order.push("worktree.create");
        return { result: { workspace: { workspace_id: "ws-wt" }, tab: { tab_id: "t-wt" }, root_pane: { pane_id: "p-wt" } } };
      }
      if (method === "pane.send_input") {
        order.push(`cd:${String(params?.text ?? "")}`);
        if (String(params?.text ?? "").includes(wtDir)) cwdRecovered = true;
        return { result: {} };
      }
      if (method === "agent.start") {
        order.push(`agent.start:${JSON.stringify(params?.args ?? [])}`);
        return { result: {} };
      }
      if (method === "session.snapshot") {
        const curCwd = cwdRecovered ? wtDir : `${wtDir} (deleted)`;
        return {
          result: {
            snapshot: {
              workspaces: [{ workspace_id: "ws-wt", number: 1, label: "wt" }],
              tabs: [{ tab_id: "t-wt", workspace_id: "ws-wt" }],
              panes: [{ pane_id: "p-wt", workspace_id: "ws-wt", tab_id: "t-wt", cwd: curCwd, foreground_cwd: curCwd }],
              agents: [],
            },
          },
        };
      }
      return { result: {} };
    });

    let bridge!: ControlBridge;
    makeRoutes({}, { registerBridge: (b) => (bridge = b) });

    const out = await bridge.spawnAgent({ repoPath: repo, worktree: true, branch: "feat/reborn", trust: true, kind: "claude", effort: "high" });
    expect(out).toMatchObject({ workspaceId: "ws-wt", paneId: "p-wt", name: "claude-1" });
    expect(calls.find((c) => c.method === "worktree.create")?.params).toMatchObject({ trust_repository: true });
    expect(order[0]).toBe("worktree.create");
    expect(order[1]).toBe(`cd:cd ${wtDir}`);
    expect(order[2]).toBe('agent.start:["--effort","high"]');
  });

  test("blocked 거절 시 신뢰 승인 프롬프트 화면이면 agent_blocked 코드를 유지하면서 신뢰 안내 문구를 돌려준다", async () => {
    const agyTrustScreen = [
      "Accessing workspace:",
      "/home/sam/.herdr/worktrees/clara-apm/feat-new",
      "Do you trust the contents of this project?",
      "Antigravity CLI requires permission to read, edit, and execute files here.",
      "> Yes, I trust this folder",
      "  No, exit",
      "  ↑/↓ Navigate · enter Confirm",
    ].join("\n");
    const questionScreen = "Question 1/1: 계속할까요?\n> 1. 예\n  ↑/↓ Navigate · enter Select · esc Skip";
    let screen = agyTrustScreen;

    await startMockHerdr((method) => {
      if (method === "pane.read") return { result: { read: { text: screen } } };
      if (method === "session.snapshot") {
        return {
          result: {
            snapshot: {
              workspaces: [],
              tabs: [],
              panes: [{ pane_id: "p-agy", workspace_id: "w1", tab_id: "t1" }],
              agents: [{ pane_id: "p-agy", workspace_id: "w1", tab_id: "t1", agent: "agy", agent_status: "blocked" }],
            },
          },
        };
      }
      return { result: {} };
    });

    let bridge!: ControlBridge;
    makeRoutes({}, { registerBridge: (b) => (bridge = b) });

    // 1) 신뢰 프롬프트 화면
    let trustErr: unknown;
    try {
      await bridge.sendPrompt("p-agy", "브리프", { booting: true });
    } catch (e) {
      trustErr = e;
    }
    expect(trustErr).toMatchObject({ code: "agent_blocked", status: 409 });
    expect((trustErr as Error).message).toContain("신뢰 승인을 기다리는 중");

    // 2) 일반 질문 화면은 기존 질문 안내 문구 유지
    screen = questionScreen;
    let askErr: unknown;
    try {
      await bridge.sendPrompt("p-agy", "브리프", { booting: true });
    } catch (e) {
      askErr = e;
    }
    expect(askErr).toMatchObject({ code: "agent_blocked", status: 409 });
    expect((askErr as Error).message).toContain("질문에 대한 답을 기다리는 중");
  });
});
