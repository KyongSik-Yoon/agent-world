import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:net";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { claude } from "./adapters/claude.ts";
import { findDoc, PREVIEW_TOOL } from "./doc.ts";
import { planPathIn } from "./plan.ts";
import { findReview, findReviewAndDoc, REVIEW_TOOL } from "./review.ts";
import { World } from "./world.ts";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe("findReviewAndDoc 단일 패스 통합", () => {
  test("리뷰 보고와 desk-look 문서를 단일 8MB 패스로 함께 찾고 개별 findReview·findDoc 결과와 100% 일치한다", async () => {
    const dir = await makeTempDir("aw-review-doc-");
    const file = join(dir, "session.jsonl");

    const T1 = "2026-12-23T01:00:00.000Z";
    const T2 = "2026-12-23T02:00:00.000Z";
    const T3 = "2026-12-23T03:00:00.000Z";
    const T4 = "2026-12-23T04:00:00.000Z";

    // 앞쪽: 성공한 Write 문서 호출 + 결과
    const okWriteCall = JSON.stringify({
      parentUuid: null,
      type: "assistant",
      timestamp: T1,
      cwd: "/w/proj",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "doc_ok", name: "Write", input: { file_path: "/w/proj/docs/design.md" } }],
      },
    });
    const okWriteRes = JSON.stringify({
      parentUuid: "1",
      type: "user",
      timestamp: T1,
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "doc_ok", content: "ok" }],
      },
    });

    // 중간: 리뷰 보고 호출 + 성공 결과
    const reviewCall = JSON.stringify({
      parentUuid: "2",
      type: "assistant",
      timestamp: T2,
      cwd: "/w/proj",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "rev_01", name: REVIEW_TOOL, input: { summary: "요약", items: [] } }],
      },
    });
    const reviewRes = JSON.stringify({
      parentUuid: "3",
      type: "user",
      timestamp: T2,
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "rev_01", content: "ok" }],
      },
    });

    // 뒤쪽: 실패한 preview 호출(건너뛰고 앞의 okWriteCall 을 선택해야 함) + 고치게 하기 지시
    const failedPreviewCall = JSON.stringify({
      parentUuid: "4",
      type: "assistant",
      timestamp: T3,
      cwd: "/w/proj",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "doc_fail", name: PREVIEW_TOOL, input: { path: "docs/bad.md" } }],
      },
    });
    const failedPreviewRes = JSON.stringify({
      parentUuid: "5",
      type: "user",
      timestamp: T3,
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "doc_fail", is_error: true, content: "denied" }],
      },
    });
    const fixLine = JSON.stringify({
      parentUuid: "6",
      type: "user",
      timestamp: T4,
      message: { role: "user", content: "방금 리뷰 보고에서 아래 1건을 고쳐 줘." },
    });

    // 청크 경계를 넘도록 중간에 패딩 삽입
    const padding = Array.from({ length: 260 }, (_, i) => JSON.stringify({ parentUuid: `p${i}`, type: "progress", pad: "a".repeat(8192) }));
    const beforeLines = [okWriteCall, okWriteRes, ...padding, reviewCall, reviewRes, failedPreviewCall, failedPreviewRes];
    const beforeBytes = Buffer.byteLength(`${beforeLines.join("\n")}\n`, "utf8");
    await writeFile(file, `${[...beforeLines, fixLine].join("\n")}\n`, "utf8");

    const [soloReview, soloDoc, combined] = await Promise.all([
      findReview(file, beforeBytes, claude.reader),
      findDoc(file, beforeBytes),
      findReviewAndDoc(file, beforeBytes, claude.reader),
    ]);

    expect(combined.review).toEqual(soloReview);
    expect(combined.doc).toEqual(soloDoc);
    expect(combined.review).toMatchObject({ id: "rev_01", at: T2, sent: true });
    expect(combined.doc).toEqual({ path: "/w/proj/docs/design.md", at: T1 });

    // review 만 요청하거나 doc 만 요청한 경우도 각각 정확히 동작한다.
    expect((await findReviewAndDoc(file, beforeBytes, claude.reader, { review: true, doc: false })).doc).toBeUndefined();
    expect((await findReviewAndDoc(file, beforeBytes, claude.reader, { review: false, doc: true })).review).toBeUndefined();
  });
});

describe("planPathIn 대용량 줄 스캔 안전성", () => {
  test("2MB 청크를 넘는 단일 대형 줄과 16MB 초과 줄 사이에서도 최신 플랜 경로를 정확히 찾는다", async () => {
    const dir = await makeTempDir("aw-plan-big-");
    const project = join(dir, "proj");
    const file = join(dir, "session.jsonl");
    const planFile = join(project, ".claude", "plans", "my-plan.md");

    const oldPlan = JSON.stringify({
      type: "attachment",
      cwd: project,
      attachment: { type: "plan_mode", planFilePath: join(project, ".claude", "plans", "old.md") },
    });
    const latestPlan = JSON.stringify({
      type: "attachment",
      cwd: project,
      attachment: { type: "plan_mode", planFilePath: planFile },
    });
    const bigLine = `{"type":"progress","pad":"${"x".repeat(4_500_000)}"}`;
    const hugeLine = `{"type":"progress","pad":"${"y".repeat(17 * 1024 * 1024)}"}`;

    await writeFile(file, `${oldPlan}\n${latestPlan}\n${bigLine}\n${hugeLine}\n`, "utf8");
    const info = await stat(file);
    expect(info.size).toBeGreaterThan(20 * 1024 * 1024);

    expect(await planPathIn(file)).toBe(planFile);
  });
});

describe("World.has() 최근 스냅샷 우선 확인", () => {
  test("최근 1.5초 이내 스냅샷에 존재하는 대상은 herdrSnapshot 재호출 없이 즉시 true 를 반환하고 미스 시에만 폴백한다", async () => {
    const dir = await makeTempDir("aw-world-has-");
    const stateDir = join(dir, "state");
    const socketPath = join(dir, "herdr.sock");

    let snapCalls = 0;
    let extraPane = false;

    const server: Server = createServer((socket) => {
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl < 0) return;
        const req = JSON.parse(buf.slice(0, nl)) as { id: string; method: string };
        if (req.method === "session.snapshot") {
          snapCalls += 1;
          const panes = [
            { pane_id: "p1", workspace_id: "w1", tab_id: "t1", label: "pane-1", cwd: dir, agent: "claude", agent_status: "idle" },
            { pane_id: "p2", workspace_id: "w1", tab_id: "t1", label: "shell-2", cwd: dir },
            ...(extraPane ? [{ pane_id: "p3", workspace_id: "w1", tab_id: "t1", label: "pane-3", cwd: dir, agent: "codex", agent_status: "idle" }] : []),
          ];
          const snapshot = {
            workspaces: [{ workspace_id: "w1", label: "ws-1", number: 1, focused: true }],
            tabs: [{ tab_id: "t1", workspace_id: "w1", label: "tab-1", number: 1 }],
            panes,
            agents: panes.filter((p) => "agent" in p),
          };
          socket.end(`${JSON.stringify({ id: req.id, result: { snapshot } })}\n`);
          return;
        }
        socket.end(`${JSON.stringify({ id: req.id, result: {} })}\n`);
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));

    const prevSocket = process.env.HERDR_SOCKET_PATH;
    const prevState = process.env.XDG_STATE_HOME;
    process.env.HERDR_SOCKET_PATH = socketPath;
    process.env.XDG_STATE_HOME = stateDir;
    cleanups.push(async () => {
      if (prevSocket === undefined) delete process.env.HERDR_SOCKET_PATH;
      else process.env.HERDR_SOCKET_PATH = prevSocket;
      if (prevState === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = prevState;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const world = new World(true);
    await world.snapshot();
    // 최초 프로세스 기동 시 herdr.ts 의 fastOpen 프로브가 1회 더 실행될 수 있으므로 스냅샷 직후 기준점을 잡는다.
    const afterSnapshot = snapCalls;
    expect(afterSnapshot).toBeGreaterThanOrEqual(1);

    // 최근 스냅샷에 존재하는 workspace/tab/pane/agent 는 추가 herdrSnapshot 호출 없이 true 를 반환한다.
    expect(await world.has("workspace", "w1")).toBe(true);
    expect(await world.has("tab", "t1")).toBe(true);
    expect(await world.has("pane", "p1")).toBe(true);
    expect(await world.has("agent", "p1")).toBe(true);
    expect(await world.hasPane("p2")).toBe(true);
    expect(snapCalls).toBe(afterSnapshot);

    // 셸 폴백 에이전트 등록은 최근 스냅샷 캐시 내에서도 즉시 has("agent", ...) 에 반영된다.
    world.shellAgentStarted("p2", { vendor: "sakana", name: "sakana-1", startedAt: Date.now() });
    expect(await world.has("agent", "p2")).toBe(true);
    expect(snapCalls).toBe(afterSnapshot);

    // 스냅샷에 없던 새 pane 은 미스 폴백으로 herdrSnapshot 을 1회 호출해 감지하고 캐시를 갱신한다.
    extraPane = true;
    expect(await world.has("pane", "p3")).toBe(true);
    expect(snapCalls).toBe(afterSnapshot + 1);
    // 방금 갱신된 캐시로 p3 에이전트 조회는 추가 호출 없이 통과한다.
    expect(await world.has("agent", "p3")).toBe(true);
    expect(snapCalls).toBe(afterSnapshot + 1);

    // 정말 없는 id 는 폴백 후 false 를 반환한다.
    expect(await world.has("pane", "missing-pane")).toBe(false);
    expect(snapCalls).toBe(afterSnapshot + 2);
  });
});
