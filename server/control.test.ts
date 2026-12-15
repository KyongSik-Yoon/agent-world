import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { controlRoutes, withTwinPrefix } from "./control.ts";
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
    isTwin: () => false,
    setTwin: () => {},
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
      if (method === "pane.read") {
        // 기존 초안 뒤에 [Pasted text #1] 이 붙고, 앞부분에도 mark 와 우연히 겹치는 글이 있는 최악의 상황.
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

