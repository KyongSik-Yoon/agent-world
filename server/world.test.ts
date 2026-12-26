import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:net";
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { claude } from "./adapters/claude.ts";
import { resetDiffCacheForTest } from "./diff.ts";
import { findDoc, PREVIEW_TOOL } from "./doc.ts";
import { planPathIn } from "./plan.ts";
import { findReview, findReviewAndDoc, REVIEW_TOOL } from "./review.ts";
import { resetSkillsCacheForTest } from "./skills.ts";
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

describe("World 경량 replyFiles MR 슬롯 비오염 및 AGY skills 빠른 경로", () => {
  test("경량 replyFiles 가 known 미스(skipForgeApi) 상태에서 계산한 불완전 MR diff 를 diffs.mr 슬롯에 오염시키지 않는다", async () => {
    const dir = await makeTempDir("aw-world-light-mr-");
    const repo = join(dir, "farm");
    const binDir = join(dir, "bin");
    const forgeDir = join(dir, "forge");
    const claudeDir = join(dir, "claude");
    const stateDir = join(dir, "state");
    const socketPath = join(dir, "herdr.sock");
    await mkdir(repo, { recursive: true });
    await mkdir(binDir, { recursive: true });
    await mkdir(forgeDir, { recursive: true });

    const gitAt = (...args: string[]): string => {
      const r = Bun.spawnSync(
        ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
        { cwd: repo, stderr: "pipe", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } },
      );
      if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
      return r.stdout.toString().trim();
    };
    const commitFile = async (name: string, body: string) => {
      await writeFile(join(repo, name), body, "utf8");
      gitAt("add", ".");
      gitAt("commit", "-qm", name);
    };

    // main 과 release/1.0 이 갈라진 저장소: MR #7 은 release/1.0 기준 feature 브랜치로 only-in-mr.ts + main-diff.ts 중
    // base_sha(release/1.0) 기준으로는 mr-real.ts 만 바꾼 상태. main 기준이면 release-only.ts 도 섞여 불완전하다.
    gitAt("init", "-q", "-b", "main");
    await commitFile("base.ts", "base\n");
    gitAt("checkout", "-qb", "release/1.0");
    await commitFile("release-only.ts", "from release\n");
    const releaseSha = gitAt("rev-parse", "HEAD");
    gitAt("checkout", "-qb", "feat/mr7");
    await commitFile("mr-real.ts", "real change\n");
    const mrHead = gitAt("rev-parse", "HEAD");
    gitAt("checkout", "-q", "main");
    await commitFile("main-moved.ts", "main ahead\n");
    gitAt("branch", "-qD", "feat/mr7");
    gitAt("remote", "add", "origin", "https://gitlab.example.com/farm/farm.git");
    gitAt("update-ref", "refs/remotes/origin/main", "main");
    gitAt("update-ref", "refs/remotes/origin/release/1.0", releaseSha);
    gitAt("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    await writeFile(
      join(repo, ".git", "FETCH_HEAD"),
      `${mrHead}\tnot-for-merge\t'refs/merge-requests/7/head' of https://gitlab.example.com/farm/farm\n`,
      "utf8",
    );

    await writeFile(
      join(forgeDir, "7.json"),
      JSON.stringify({
        iid: 7,
        title: "릴리즈 브랜치 MR",
        description: "설명",
        web_url: "https://gitlab.example.com/farm/farm/-/merge_requests/7",
        state: "opened",
        source_branch: "feat/mr7",
        target_branch: "release/1.0",
        source_project_id: 1,
        target_project_id: 1,
        diff_refs: { base_sha: releaseSha, head_sha: mrHead },
      }),
      "utf8",
    );
    const glabBin = join(binDir, "glab");
    await writeFile(
      glabBin,
      `#!/bin/sh\ncase "$*" in\n  "api projects/:id/merge_requests/"*) cat '${forgeDir}'"/\${2##*/}.json" ;;\n  *) echo '[]' ;;\nesac\n`,
      "utf8",
    );
    await chmod(glabBin, 0o755);

    const sid = "11111111-2222-3333-4444-555555555555";
    const projSlug = repo.replace(/[^a-zA-Z0-9]/g, "-");
    const logDir = join(claudeDir, "projects", projSlug);
    await mkdir(logDir, { recursive: true });
    const nowIso = new Date().toISOString();
    await writeFile(
      join(logDir, `${sid}.jsonl`),
      [
        JSON.stringify({ parentUuid: null, type: "user", cwd: repo, timestamp: nowIso, message: { role: "user", content: "MR !7 봐 줘" } }),
        JSON.stringify({
          parentUuid: "u1",
          type: "assistant",
          cwd: repo,
          timestamp: nowIso,
          message: {
            role: "assistant",
            model: "claude-opus-5-5",
            content: [
              { type: "tool_use", id: "t1", name: "Bash", input: { command: "git fetch origin refs/merge-requests/7/head" } },
            ],
            stop_reason: "tool_use",
          },
        }),
        JSON.stringify({
          parentUuid: "a1",
          type: "user",
          cwd: repo,
          timestamp: nowIso,
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
        }),
        JSON.stringify({
          parentUuid: "u2",
          type: "assistant",
          cwd: repo,
          timestamp: nowIso,
          message: {
            role: "assistant",
            model: "claude-opus-5-5",
            content: [{ type: "text", text: "확인했습니다: `mr-real.ts` 와 `release-only.ts`" }],
            stop_reason: "end_turn",
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const server: Server = createServer((socket) => {
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl < 0) return;
        const req = JSON.parse(buf.slice(0, nl)) as { id: string; method: string };
        if (req.method === "session.snapshot") {
          const pane = {
            pane_id: "p1",
            workspace_id: "w1",
            tab_id: "t1",
            label: "farm",
            cwd: repo,
            agent: "claude",
            agent_status: "idle",
            agent_session: { kind: "id", value: sid, agent: "claude" },
          };
          socket.end(
            `${JSON.stringify({
              id: req.id,
              result: {
                snapshot: {
                  workspaces: [{ workspace_id: "w1", label: "farm", number: 1, focused: true }],
                  tabs: [{ tab_id: "t1", workspace_id: "w1", label: "main", number: 1 }],
                  panes: [pane],
                  agents: [pane],
                },
              },
            })}\n`,
          );
          return;
        }
        socket.end(`${JSON.stringify({ id: req.id, result: {} })}\n`);
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));

    const prevPath = process.env.PATH;
    const prevSocket = process.env.HERDR_SOCKET_PATH;
    const prevClaude = process.env.CLAUDE_CONFIG_DIR;
    const prevState = process.env.XDG_STATE_HOME;
    process.env.PATH = `${binDir}:${prevPath ?? ""}`;
    process.env.HERDR_SOCKET_PATH = socketPath;
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    process.env.XDG_STATE_HOME = stateDir;
    resetDiffCacheForTest(true);
    cleanups.push(async () => {
      resetDiffCacheForTest(true);
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      if (prevSocket === undefined) delete process.env.HERDR_SOCKET_PATH;
      else process.env.HERDR_SOCKET_PATH = prevSocket;
      if (prevClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevClaude;
      if (prevState === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = prevState;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const world = new World(true);
    await world.snapshot();

    // 1) known 캐시 미스 상태에서 경량 replyFiles 먼저 호출 — 불완전 MR diff(release-only.ts 포함)가 diffs.mr 에 저장되면 안 된다.
    await world.replyFiles("p1");

    // 2) 뒤이어 /api/diff/file 경로(world.diffFile) 호출 시 full MR diff(release/1.0 기준)를 새로 계산하므로
    //    진짜 MR 변경 파일(mr-real.ts)은 읽히고, 불완전 main 기준에만 섞였던 release-only.ts 는 거부되어야 한다.
    expect(await world.diffFile("p1", "mr-real.ts", 7)).toBe("real change\n");
    expect(await world.diffFile("p1", "release-only.ts", 7)).toBeUndefined();

    // 3) 사람이 고른 다른 번호(8)도 그 변경에 든 파일만 내준다: 저장소의 다른 파일, 비밀, 밖의 경로는 안 된다. 세션의 MR(7)과 섞이지 않는다.
    const git = (...args: string[]): string => {
      const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repo });
      return r.stdout.toString().trim();
    };
    const was = git("rev-parse", "--abbrev-ref", "HEAD");
    git("checkout", "-qb", "feat/mr8", mrHead);
    await writeFile(join(repo, "picked.ts"), "picked\n");
    await writeFile(join(repo, ".env"), "SECRET=1\n");
    git("add", "-f", "picked.ts", ".env");
    git("commit", "-qm", "mr8");
    const head8 = git("rev-parse", "HEAD");
    git("checkout", "-q", was);
    git("branch", "-qD", "feat/mr8");
    await writeFile(
      join(forgeDir, "8.json"),
      JSON.stringify({ iid: 8, title: "고른 MR", description: "", web_url: "https://gitlab.example.com/farm/farm/-/merge_requests/8", state: "opened", source_branch: "feat/mr8", target_branch: "main", source_project_id: 1, target_project_id: 1, diff_refs: { base_sha: mrHead, head_sha: head8 } }),
      "utf8",
    );
    const view = await world.diffView("p1", 8, false, { fetch: false });
    expect(view?.review).toMatchObject({ id: 8, shown: true, picked: true, session: 7 });
    expect(view?.files.map((f) => [f.path, f.secret])).toEqual([[".env", true], ["picked.ts", undefined]]);
    expect(JSON.stringify(view)).not.toContain("SECRET");
    expect(await world.diffFile("p1", "picked.ts", 8, true)).toBe("picked\n");
    for (const path of [".env", "mr-real.ts", "../outside", "/etc/passwd", ".git/config"]) expect(await world.diffFile("p1", path, 8, true)).toBeUndefined();
    expect(await world.diffFile("p1", "picked.ts", 7)).toBeUndefined();
    expect(await world.diffFile("p1", "mr-real.ts", 7)).toBe("real change\n");
    expect(await world.diffMr("p1", false, 8, true)).toMatchObject({ mr: { id: 8, title: "고른 MR" } });
  });

  test("World.skills 는 추적 중인 agy 세션에서 herdrSnapshot IPC 없이 프로젝트 스킬을 즉시 반환한다", async () => {
    const dir = await makeTempDir("aw-world-agy-skills-");
    const agyHome = join(dir, "agy");
    const proj = join(dir, "repo");
    const stateDir = join(dir, "state");
    const socketPath = join(dir, "herdr.sock");
    const sid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

    const logDir = join(agyHome, "brain", sid, ".system_generated", "logs");
    await mkdir(logDir, { recursive: true });
    await writeFile(
      join(logDir, "transcript_full.jsonl"),
      [
        JSON.stringify({ type: "USER_INPUT", created_at: "2026-12-20T01:00:00Z", content: "<USER_REQUEST>\n안녕\n</USER_REQUEST>" }),
        JSON.stringify({ type: "PLANNER_RESPONSE", created_at: "2026-12-20T01:00:01Z", model: "gemini-4-neon-high", content: "반갑습니다" }),
      ].join("\n") + "\n",
      "utf8",
    );

    const projSkillDir = join(proj, ".agents", "skills", "fast-agy-skill");
    await mkdir(projSkillDir, { recursive: true });
    await writeFile(join(projSkillDir, "SKILL.md"), "---\nname: fast-agy-skill\ndescription: 빠른 경로 확인\n---\n", "utf8");

    let snapCalls = 0;
    const server: Server = createServer((socket) => {
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl < 0) return;
        const req = JSON.parse(buf.slice(0, nl)) as { id: string; method: string };
        if (req.method === "session.snapshot") {
          snapCalls += 1;
          const pane = {
            pane_id: "p-agy",
            workspace_id: "w1",
            tab_id: "t1",
            label: "agy",
            cwd: proj,
            agent: "agy",
            agent_status: "idle",
            agent_session: { kind: "id", value: sid, agent: "agy" },
          };
          socket.end(
            `${JSON.stringify({
              id: req.id,
              result: {
                snapshot: {
                  workspaces: [{ workspace_id: "w1", label: "repo", number: 1, focused: true }],
                  tabs: [{ tab_id: "t1", workspace_id: "w1", label: "main", number: 1 }],
                  panes: [pane],
                  agents: [pane],
                },
              },
            })}\n`,
          );
          return;
        }
        socket.end(`${JSON.stringify({ id: req.id, result: {} })}\n`);
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));

    const prevSocket = process.env.HERDR_SOCKET_PATH;
    const prevAgy = process.env.AGY_HOME;
    const prevState = process.env.XDG_STATE_HOME;
    process.env.HERDR_SOCKET_PATH = socketPath;
    process.env.AGY_HOME = agyHome;
    process.env.XDG_STATE_HOME = stateDir;
    resetSkillsCacheForTest();
    cleanups.push(async () => {
      resetSkillsCacheForTest();
      if (prevSocket === undefined) delete process.env.HERDR_SOCKET_PATH;
      else process.env.HERDR_SOCKET_PATH = prevSocket;
      if (prevAgy === undefined) delete process.env.AGY_HOME;
      else process.env.AGY_HOME = prevAgy;
      if (prevState === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = prevState;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const world = new World(true);
    await world.snapshot();
    const callsBefore = snapCalls;

    const skills = await world.skills("p-agy", "ko");
    expect(snapCalls).toBe(callsBefore);
    expect(skills?.find((s) => s.name === "fast-agy-skill")?.description).toBe("빠른 경로 확인");
  });

  test("World.skills 는 추적 중인 sakana·claude 세션의 로그에 cwd 가 없어도 프로젝트 스킬을 누락 없이 반환한다", async () => {
    const dir = await makeTempDir("aw-world-sakana-claude-skills-");
    const sakanaHome = join(dir, "sakana-home");
    const claudeDir = join(dir, "claude");
    const stateDir = join(dir, "state");
    const sakanaProj = join(dir, "sakana-proj");
    const claudeProj = join(dir, "claude-proj");
    const socketPath = join(dir, "herdr.sock");
    await mkdir(sakanaHome, { recursive: true });
    await mkdir(sakanaProj, { recursive: true });
    await mkdir(claudeProj, { recursive: true });

    // Sakana 세션(JSONL 에 cwd 없음) + 프로젝트 스킬(.sakana/skills)
    const sakanaSid = "1797399000001-aabbccdd";
    const sakanaSessionsDir = join(sakanaProj, ".sakana", "sessions");
    await mkdir(sakanaSessionsDir, { recursive: true });
    await writeFile(
      join(sakanaSessionsDir, `${sakanaSid}.jsonl`),
      `${JSON.stringify({ type: "message", ts: Date.now(), role: "assistant", content: "안녕" })}\n`,
      "utf8",
    );
    const sdb = new Database(join(sakanaHome, "sessions.db"));
    sdb.exec(`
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
    sdb
      .query("INSERT INTO sessions (id, project, title, name, model, reasoning_effort, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(sakanaSid, sakanaProj, "제목", "sakana", "fugu-max", "high", Date.now());
    sdb.close();

    const sakanaSkillDir = join(sakanaProj, ".sakana", "skills", "proj-sakana-skill");
    await mkdir(sakanaSkillDir, { recursive: true });
    await writeFile(join(sakanaSkillDir, "SKILL.md"), "---\nname: proj-sakana-skill\ndescription: 사카나 프로젝트 스킬\n---\n", "utf8");

    // Claude 세션(로그에 cwd 없음) + disable-model-invocation 프로젝트 스킬(.claude/skills)
    const claudeSid = "22222222-3333-4444-5555-666666666666";
    const claudeLogDir = join(claudeDir, "projects", claudeProj.replace(/[^a-zA-Z0-9]/g, "-"));
    await mkdir(claudeLogDir, { recursive: true });
    await writeFile(
      join(claudeLogDir, `${claudeSid}.jsonl`),
      `${JSON.stringify({
        parentUuid: null,
        type: "assistant",
        timestamp: new Date().toISOString(),
        message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "준비됨" }], stop_reason: "end_turn" },
      })}\n`,
      "utf8",
    );
    const claudeSkillDir = join(claudeProj, ".claude", "skills", "proj-claude-skill");
    await mkdir(claudeSkillDir, { recursive: true });
    await writeFile(
      join(claudeSkillDir, "SKILL.md"),
      "---\nname: proj-claude-skill\ndescription: 클로드 프로젝트 스킬\ndisable-model-invocation: true\n---\n",
      "utf8",
    );

    let snapCalls = 0;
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
            {
              pane_id: "p-sakana",
              workspace_id: "w1",
              tab_id: "t1",
              label: "sakana",
              cwd: sakanaProj,
              agent: "sakana",
              agent_status: "idle",
              agent_session: { kind: "id", value: sakanaSid, agent: "sakana" },
            },
            {
              pane_id: "p-claude",
              workspace_id: "w1",
              tab_id: "t1",
              label: "claude",
              cwd: claudeProj,
              agent: "claude",
              agent_status: "idle",
              agent_session: { kind: "id", value: claudeSid, agent: "claude" },
            },
          ];
          socket.end(
            `${JSON.stringify({
              id: req.id,
              result: {
                snapshot: {
                  workspaces: [{ workspace_id: "w1", label: "ws", number: 1, focused: true }],
                  tabs: [{ tab_id: "t1", workspace_id: "w1", label: "main", number: 1 }],
                  panes,
                  agents: panes,
                },
              },
            })}\n`,
          );
          return;
        }
        socket.end(`${JSON.stringify({ id: req.id, result: {} })}\n`);
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));

    const prevSocket = process.env.HERDR_SOCKET_PATH;
    const prevSakana = process.env.SAKANA_HOME;
    const prevClaude = process.env.CLAUDE_CONFIG_DIR;
    const prevState = process.env.XDG_STATE_HOME;
    process.env.HERDR_SOCKET_PATH = socketPath;
    process.env.SAKANA_HOME = sakanaHome;
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    process.env.XDG_STATE_HOME = stateDir;
    resetSkillsCacheForTest();
    cleanups.push(async () => {
      resetSkillsCacheForTest();
      if (prevSocket === undefined) delete process.env.HERDR_SOCKET_PATH;
      else process.env.HERDR_SOCKET_PATH = prevSocket;
      if (prevSakana === undefined) delete process.env.SAKANA_HOME;
      else process.env.SAKANA_HOME = prevSakana;
      if (prevClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevClaude;
      if (prevState === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = prevState;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const world = new World(true);
    await world.snapshot();
    const callsBefore = snapCalls;

    const sakanaList = await world.skills("p-sakana", "ko");
    const claudeList = await world.skills("p-claude", "ko");
    expect(snapCalls).toBe(callsBefore);
    expect(sakanaList?.find((s) => s.name === "proj-sakana-skill")?.description).toBe("사카나 프로젝트 스킬");
    expect(claudeList?.find((s) => s.name === "proj-claude-skill")?.description).toBe("클로드 프로젝트 스킬");
  });

  test("World.diffMr(fresh=true) 와 World.replyFile 은 영구 diffs 슬롯에 고착되지 않고 최신 브랜치·커밋 변경을 반영한다", async () => {
    const dir = await makeTempDir("aw-world-diff-stale-");
    const repo = join(dir, "repo");
    const binDir = join(dir, "bin");
    const forgeDir = join(dir, "forge");
    const claudeDir = join(dir, "claude");
    const stateDir = join(dir, "state");
    const socketPath = join(dir, "herdr.sock");
    await mkdir(repo, { recursive: true });
    await mkdir(binDir, { recursive: true });
    await mkdir(forgeDir, { recursive: true });

    const gitAt = (...args: string[]): string => {
      const r = Bun.spawnSync(
        ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
        { cwd: repo, stderr: "pipe", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } },
      );
      if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
      return r.stdout.toString().trim();
    };
    const commitFile = async (name: string, body: string) => {
      await writeFile(join(repo, name), body, "utf8");
      gitAt("add", ".");
      gitAt("commit", "-qm", name);
    };

    gitAt("init", "-q", "-b", "main");
    await commitFile("base.ts", "base\n");
    const mainSha = gitAt("rev-parse", "HEAD");
    gitAt("checkout", "-qb", "feat/a");
    await commitFile("a.ts", "branch a\n");
    gitAt("checkout", "-q", "main");
    gitAt("checkout", "-qb", "feat/b");
    await commitFile("b.ts", "branch b\n");
    gitAt("checkout", "-q", "feat/a");
    gitAt("remote", "add", "origin", "https://gitlab.example.com/team/repo.git");
    gitAt("update-ref", "refs/remotes/origin/main", mainSha);
    gitAt("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

    // MR #10 용 커밋 v1 / v2 준비
    gitAt("checkout", "-qb", "mr10-tmp", mainSha);
    await commitFile("note.ts", "version 1\n");
    const mrHead1 = gitAt("rev-parse", "HEAD");
    await commitFile("note.ts", "version 2\n");
    const mrHead2 = gitAt("rev-parse", "HEAD");
    gitAt("checkout", "-q", "feat/a");
    gitAt("branch", "-qD", "mr10-tmp");

    await writeFile(
      join(forgeDir, "mr-feat-a.json"),
      JSON.stringify([{ iid: 1, title: "MR A", description: "desc A", web_url: "https://gitlab.example.com/team/repo/-/merge_requests/1", state: "opened", target_branch: "main", draft: false }]),
      "utf8",
    );
    await writeFile(
      join(forgeDir, "mr-feat-b.json"),
      JSON.stringify([{ iid: 2, title: "MR B", description: "desc B", web_url: "https://gitlab.example.com/team/repo/-/merge_requests/2", state: "opened", target_branch: "main", draft: false }]),
      "utf8",
    );
    const writeMr10 = async (headSha: string) => {
      await writeFile(
        join(forgeDir, "10.json"),
        JSON.stringify({
          iid: 10,
          title: "리뷰 MR 10",
          description: "설명",
          web_url: "https://gitlab.example.com/team/repo/-/merge_requests/10",
          state: "opened",
          source_branch: "other/mr10",
          target_branch: "main",
          source_project_id: 1,
          target_project_id: 1,
          diff_refs: { base_sha: mainSha, head_sha: headSha },
        }),
        "utf8",
      );
    };
    await writeMr10(mrHead1);

    const glabBin = join(binDir, "glab");
    await writeFile(
      glabBin,
      [
        "#!/bin/sh",
        'case "$*" in',
        `  *"--source-branch feat/a"*) cat '${forgeDir}/mr-feat-a.json' ;;`,
        `  *"--source-branch feat/b"*) cat '${forgeDir}/mr-feat-b.json' ;;`,
        `  "api projects/:id/merge_requests/"*) cat '${forgeDir}'"/\${2##*/}.json" ;;`,
        "  *) echo '[]' ;;",
        "esac",
      ].join("\n") + "\n",
      "utf8",
    );
    await chmod(glabBin, 0o755);

    const sid = "33333333-4444-5555-6666-777777777777";
    const logDir = join(claudeDir, "projects", repo.replace(/[^a-zA-Z0-9]/g, "-"));
    await mkdir(logDir, { recursive: true });
    const nowIso = new Date().toISOString();
    await writeFile(
      join(logDir, `${sid}.jsonl`),
      [
        JSON.stringify({ parentUuid: null, type: "user", cwd: repo, timestamp: nowIso, message: { role: "user", content: "MR !10 봐 줘" } }),
        JSON.stringify({
          parentUuid: "u1",
          type: "assistant",
          cwd: repo,
          timestamp: nowIso,
          message: {
            role: "assistant",
            model: "claude-opus-5-5",
            content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "git fetch origin refs/merge-requests/10/head" } }],
            stop_reason: "tool_use",
          },
        }),
        JSON.stringify({
          parentUuid: "a1",
          type: "user",
          cwd: repo,
          timestamp: nowIso,
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
        }),
        JSON.stringify({
          parentUuid: "u2",
          type: "assistant",
          cwd: repo,
          timestamp: nowIso,
          message: {
            role: "assistant",
            model: "claude-opus-5-5",
            content: [{ type: "text", text: "파일 확인: `note.ts`" }],
            stop_reason: "end_turn",
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const server: Server = createServer((socket) => {
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl < 0) return;
        const req = JSON.parse(buf.slice(0, nl)) as { id: string; method: string };
        if (req.method === "session.snapshot") {
          const pane = {
            pane_id: "p1",
            workspace_id: "w1",
            tab_id: "t1",
            label: "repo",
            cwd: repo,
            agent: "claude",
            agent_status: "idle",
            agent_session: { kind: "id", value: sid, agent: "claude" },
          };
          socket.end(
            `${JSON.stringify({
              id: req.id,
              result: {
                snapshot: {
                  workspaces: [{ workspace_id: "w1", label: "repo", number: 1, focused: true }],
                  tabs: [{ tab_id: "t1", workspace_id: "w1", label: "main", number: 1 }],
                  panes: [pane],
                  agents: [pane],
                },
              },
            })}\n`,
          );
          return;
        }
        socket.end(`${JSON.stringify({ id: req.id, result: {} })}\n`);
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));

    const prevPath = process.env.PATH;
    const prevSocket = process.env.HERDR_SOCKET_PATH;
    const prevClaude = process.env.CLAUDE_CONFIG_DIR;
    const prevState = process.env.XDG_STATE_HOME;
    process.env.PATH = `${binDir}:${prevPath ?? ""}`;
    process.env.HERDR_SOCKET_PATH = socketPath;
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    process.env.XDG_STATE_HOME = stateDir;
    resetDiffCacheForTest(true);
    cleanups.push(async () => {
      resetDiffCacheForTest(true);
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      if (prevSocket === undefined) delete process.env.HERDR_SOCKET_PATH;
      else process.env.HERDR_SOCKET_PATH = prevSocket;
      if (prevClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevClaude;
      if (prevState === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = prevState;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const world = new World(true);
    await world.snapshot();

    // 1) feat/a 에서 diffMr 조회 -> diffs.own 에 feat/a 가 저장된다.
    const mrA = await world.diffMr("p1", false, 0);
    expect(mrA.mr?.id).toBe(1);

    // 2) 작업 폴더 브랜치를 feat/b 로 바꾼 뒤 diffMr(fresh=true) 를 부르면 diffs.own 슬롯을 갱신해 MR B(#2) 를 돌려준다.
    gitAt("checkout", "-q", "feat/b");
    const mrB = await world.diffMr("p1", true, 0);
    expect(mrB.mr?.id).toBe(2);

    // 3) MR #10 을 v1 커밋으로 먼저 replyFile 조회한다.
    const f1 = await world.replyFile("p1", "note.ts", 10);
    expect(f1?.kind).toBe("json");
    if (f1?.kind === "json" && f1.body.kind === "text") expect(f1.body.text).toBe("version 1\n");

    // 4) MR #10 이 v2 커밋으로 갱신되고 TTL(diffCache) 이 만료되면,
    //    replyFile 은 영구 diffs 슬롯의 v1 에 고착되지 않고 v2 내용을 읽는다.
    await writeMr10(mrHead2);
    resetDiffCacheForTest(true);
    const f2 = await world.replyFile("p1", "note.ts", 10);
    expect(f2?.kind).toBe("json");
    if (f2?.kind === "json" && f2.body.kind === "text") expect(f2.body.text).toBe("version 2\n");
  });
});
