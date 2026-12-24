import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  agy,
  agyReader,
  discoverAgy,
  readConversationOrchestrator,
  readConversationParent,
  readSummaryRowForTest,
  resetAgyDiscoverCacheForTest,
  resetAgyRowCacheForTest,
  resetAgyWindowCacheForTest,
  scanOrchestratorPrefix,
} from "./agy.ts";
import { findArtifacts, resetArtifactCacheForTest } from "../artifact.ts";
import { activityText, refOf } from "../summary.ts";
import { TailedLog } from "../tail.ts";

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function writeLog(rows: unknown[]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "agent-world-agy-"));
  dirs.push(dir);
  const path = join(dir, "transcript_full.jsonl");
  await writeFile(path, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
  return path;
}

const userRow = (text: string, at: string) => ({
  type: "USER_INPUT",
  created_at: at,
  content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
});

const plannerRow = (content: string, at: string, toolCalls?: unknown[]) => ({
  type: "PLANNER_RESPONSE",
  created_at: at,
  model: "gemini-4-neon-high",
  content,
  ...(toolCalls ? { tool_calls: toolCalls } : {}),
});

const checkpointRow = (content: string, at: string) => ({
  type: "CHECKPOINT",
  created_at: at,
  content,
});

describe("agyReader 컴팩션 요약", () => {
  test("수동 /compact 뒤 CHECKPOINT 의 <summary> 본문은 활동 원문에만 싣고 마지막 응답은 요약 전의 것으로 둔다", async () => {
    const summaryBody = "## 1. 작업 개요\n- Pages 반영 완료\n\n## 2. 다음 할 일\n- 없음";
    const checkpointContent = [
      "# Resuming from a compaction",
      "",
      "You are continuing work on the task described above.",
      "",
      "<summary>",
      summaryBody,
      "</summary>",
      "",
      "# Conversation Logs",
      "Start with the compact transcript.",
    ].join("\n");

    const path = await writeLog([
      userRow("응 덮어써줘", "2026-12-10T04:25:27Z"),
      plannerRow("교정본을 사내 Pages에 덮어쓰기 반영했습니다.", "2026-12-10T04:25:42Z"),
      userRow("/compact", "2026-12-10T06:20:16Z"),
      checkpointRow(checkpointContent, "2026-12-10T06:20:16Z"),
    ]);

    const tail = new TailedLog(path, agyReader);
    await tail.refresh();
    const s = tail.state;

    expect(s.lastPrompt).toBe("응 덮어써줘");
    expect(s.lastReply).toBe("교정본을 사내 Pages에 덮어쓰기 반영했습니다.");
    expect(s.compacted).toBe(true);
    expect(s.compaction).toBeDefined();
    expect(s.turnOpen).toBe(false);

    const compactAct = s.recent.at(-1)!;
    expect(compactAct.kind).toBe("compact");
    expect(compactAct.text).toContain("작업 개요");
    const ref = refOf(compactAct);
    expect(ref).toBeDefined();
    expect(await activityText(path, agyReader, ref!, compactAct.at)).toBe(summaryBody);
  });

  test("닫는 </summary> 가 없거나 태그 자체가 없는 CHECKPOINT 도 꼬리 안내를 빼고 본문을 남긴다", () => {
    const unclosed = agyReader.init();
    agyReader.feed(
      unclosed,
      checkpointRow("# Resuming\n\n<summary>\n## 1. 요약\n중간에 잘림\n\n# Conversation Logs\nRead transcript.jsonl", "2026-12-10T06:20:16Z"),
      0,
    );
    expect(unclosed.recent.at(-1)!.text).toBe("## 1. 요약 중간에 잘림");
    expect(unclosed.lastReply).toBeUndefined();

    const noTag = agyReader.init();
    agyReader.feed(
      noTag,
      checkpointRow("# User Requests\n1. 작업 진행\n\n# Conversation Logs\nRead transcript.jsonl", "2026-12-10T06:20:16Z"),
      0,
    );
    expect(noTag.recent.at(-1)!.text).toBe("# User Requests 1. 작업 진행");
  });

  test("자동 컴팩션 CHECKPOINT 는 마지막 응답을 그대로 두고 replyHead 를 비우며, 이어지는 응답이 오면 마지막 응답과 compacted 를 갱신한다", () => {
    const s = agyReader.init();
    agyReader.feed(s, userRow("수정해 줘", "2026-12-10T04:00:00Z"), 0);
    agyReader.feed(s, plannerRow("앞부분 안내", "2026-12-10T04:00:05Z", [{ name: "update_steps", args: {} }]), 1);
    agyReader.feed(s, checkpointRow("<summary>\n## 요약\n중간 정리\n</summary>", "2026-12-10T04:01:00Z"), 2);
    expect(s.lastReply).toBe("앞부분 안내");
    expect(s.replyHead).toBeUndefined();
    expect(s.compacted).toBe(true);
    expect(s.compaction).toBeUndefined();

    agyReader.feed(s, plannerRow("수정을 마쳤습니다.", "2026-12-10T04:01:10Z"), 3);
    expect(s.lastReply).toBe("수정을 마쳤습니다.");
    expect(s.compacted).toBe(false);
  });

  test("마지막 USER_INPUT 뒤 로그가 기본 꼬리 창(384KB)을 넘어도 창을 키워 마지막 지시와 시각을 읽는다", async () => {
    const padding = "x".repeat(450 * 1024);
    const path = await writeLog([
      userRow("완성도를 높여 줘", "2026-12-10T06:31:37Z"),
      plannerRow("중간 결과", "2026-12-10T06:35:00Z", [{ name: "run_command", args: { output: JSON.stringify(padding) } }]),
      plannerRow("감사를 마쳤습니다.", "2026-12-10T06:38:23Z"),
    ]);

    const tail = new TailedLog(path, agyReader);
    await tail.refresh();
    expect(tail.state.lastPrompt).toBe("완성도를 높여 줘");
    expect(tail.state.lastPromptAt).toBe("2026-12-10T06:31:37Z");
    expect(tail.state.lastReply).toBe("감사를 마쳤습니다.");
  });

  test("USER_INPUT 과 history.jsonl 에서 /twin · /plan 접두사와 /twin 인라인 옵션을 떼고 일반 지시(queued)로 분류한다", async () => {
    const s = agyReader.init();
    agyReader.feed(s, userRow("/twin 상태 확인해 줘", "2026-12-11T23:50:00Z"), 0);
    expect(s.lastPrompt).toBe("상태 확인해 줘");
    agyReader.feed(s, userRow("/twin -t low 세션 요약해 줘", "2026-12-11T23:50:10Z"), 1);
    expect(s.lastPrompt).toBe("세션 요약해 줘");
    agyReader.feed(
      s,
      userRow("/twin --thinking=high -m gemini-2.5-pro -c c1 -d mac --wait 30 --temp --no-agent 배포 상태 확인", "2026-12-11T23:50:20Z"),
      2,
    );
    expect(s.lastPrompt).toBe("배포 상태 확인");
    agyReader.feed(s, userRow("/plan 계획 세워 줘", "2026-12-11T23:51:00Z"), 3);
    expect(s.lastPrompt).toBe("계획 세워 줘");
    agyReader.feed(s, userRow("/twin", "2026-12-11T23:52:00Z"), 4);
    expect(s.lastPrompt).toBe("/twin");
    agyReader.feed(s, userRow("/twin -t low", "2026-12-11T23:52:10Z"), 5);
    expect(s.lastPrompt).toBe("/twin -t low");

    const dir = await mkdtemp(join(tmpdir(), "agent-world-agy-home-"));
    dirs.push(dir);
    const now = Date.now();
    const sid = "c88e7c39-955d-4191-9a92-32396deba4e2";
    const rows = [
      { display: "/twin", timestamp: now - 5_000, workspace: "/repo", conversationId: sid },
      { display: "/twin -t low 대기 순서가 꼬인 듯", timestamp: now - 2_000, workspace: "/repo", conversationId: sid },
      { display: "/plan 다음 단계 정리", timestamp: now - 1_000, workspace: "/repo", conversationId: sid },
    ];
    await writeFile(join(dir, "history.jsonl"), `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");

    const prevHome = process.env.AGY_HOME;
    process.env.AGY_HOME = dir;
    try {
      const typed = await agy.typed!(sid, "/repo", { prompt: "이전 지시", at: new Date(now - 10_000).toISOString() });
      expect(typed?.command?.text).toBe("/twin");
      expect(typed?.queued).toEqual(["대기 순서가 꼬인 듯", "다음 단계 정리"]);
    } finally {
      if (prevHome === undefined) delete process.env.AGY_HOME;
      else process.env.AGY_HOME = prevHome;
    }
  });

  test("/btw 처럼 conversation_summaries.db 에 없는 자식 대화도 conversations DB 의 parent_references 로 부모 세션을 찾고 discover 에서 제외한다", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-world-agy-btw-"));
    dirs.push(dir);
    const parentId = "539cc42a-755b-43c6-bff3-039043d9afde";
    const btwId = "31a5341e-c9d1-45f8-a8fb-2b8dde183d2c";
    const parentTrajId = "923d5a3d-cac5-43fa-8105-ebe76db80d86";

    const summaryDb = new Database(join(dir, "conversation_summaries.db"));
    summaryDb.exec("create table conversation_summaries (conversation_id text primary key, title text, parent_conversation_id text)");
    summaryDb.query("insert into conversation_summaries values (?, ?, ?)").run(parentId, "원본 작업", "");
    summaryDb.close();

    const convDir = join(dir, "conversations");
    await mkdir(convDir, { recursive: true });
    const enc = new TextEncoder();
    const trajBytes = enc.encode(parentTrajId);
    const parentBytes = enc.encode(parentId);
    // field 1 (traj_id), field 2 (step=238), field 3 (type=4), field 6 (cascade_id=parentId)
    const payload = new Uint8Array([
      0x0a, trajBytes.length, ...trajBytes,
      0x10, 0xee, 0x01,
      0x18, 0x04,
      0x32, parentBytes.length, ...parentBytes,
    ]);
    const btwDb = new Database(join(convDir, `${btwId}.db`));
    btwDb.exec("create table parent_references (idx integer primary key, data blob)");
    btwDb.query("insert into parent_references values (?, ?)").run(0, payload);
    btwDb.close();

    for (const sid of [parentId, btwId]) {
      const logDir = join(dir, "brain", sid, ".system_generated", "logs");
      await mkdir(logDir, { recursive: true });
      await writeFile(join(logDir, "transcript_full.jsonl"), `${JSON.stringify(userRow("test", "2026-12-16T08:25:41Z"))}\n`, "utf8");
    }

    const prevHome = process.env.AGY_HOME;
    process.env.AGY_HOME = dir;
    try {
      expect(await agy.mainSession!(btwId)).toBe(parentId);
      const discovered = await agy.discover!(0);
      expect(discovered.map((f) => f.sessionId)).toEqual([parentId]);
    } finally {
      if (prevHome === undefined) delete process.env.AGY_HOME;
      else process.env.AGY_HOME = prevHome;
    }
  });

  test("conversations DB 의 최신 executor_metadata 행에서 Orchestrator 모드 여부를 판별한다", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-world-agy-orch-"));
    dirs.push(dir);
    const convDir = join(dir, "conversations");
    await mkdir(convDir, { recursive: true });

    const orchId = "11111111-2222-3333-4444-555555555555";
    const plainId = "66666666-7777-8888-9999-aaaaaaaaaaaa";
    const missingId = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff";
    const enc = new TextEncoder();

    const orchDb = new Database(join(convDir, `${orchId}.db`));
    orchDb.exec("create table executor_metadata (idx integer primary key, data blob)");
    orchDb.query("insert into executor_metadata values (?, ?)").run(0, enc.encode("header"));
    orchDb.query("insert into executor_metadata values (?, ?)").run(1, enc.encode("...plan_execute_protocol..."));
    orchDb.close();

    const plainDb = new Database(join(convDir, `${plainId}.db`));
    plainDb.exec("create table executor_metadata (idx integer primary key, data blob)");
    plainDb.query("insert into executor_metadata values (?, ?)").run(0, enc.encode("standard_mode_only"));
    plainDb.close();

    const prevHome = process.env.AGY_HOME;
    process.env.AGY_HOME = dir;
    try {
      expect(await agy.sessionOrchestrator!(orchId)).toBe(true);
      expect(await agy.sessionOrchestrator!(plainId)).toBe(false);
      expect(await agy.sessionOrchestrator!(missingId)).toBeUndefined();
    } finally {
      if (prevHome === undefined) delete process.env.AGY_HOME;
      else process.env.AGY_HOME = prevHome;
    }
  });

  test("conversations DB 와 WAL 이 바뀌지 않았으면 TTL 경과 후에도 SQLite 를 다시 열지 않고 변경 시에만 재조회한다", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-world-agy-orch-cache-"));
    dirs.push(dir);
    const convDir = join(dir, "conversations");
    await mkdir(convDir, { recursive: true });

    const sid = "22222222-3333-4444-5555-666666666666";
    const dbPath = join(convDir, `${sid}.db`);
    const enc = new TextEncoder();

    const setupDb = new Database(dbPath);
    setupDb.exec("create table executor_metadata (idx integer primary key, data blob)");
    setupDb.query("insert into executor_metadata values (?, ?)").run(0, enc.encode("standard_mode_only"));
    setupDb.close();

    let openCount = 0;
    const countingOpen = (path: string) => {
      openCount += 1;
      return new Database(path, { readonly: true });
    };

    const prevHome = process.env.AGY_HOME;
    process.env.AGY_HOME = dir;
    try {
      const t0 = 1_000_000;
      expect(await readConversationOrchestrator(sid, t0, countingOpen)).toBe(false);
      expect(openCount).toBe(1);

      expect(await readConversationOrchestrator(sid, t0 + 10_000, countingOpen)).toBe(false);
      expect(openCount).toBe(1);

      const updateDb = new Database(dbPath);
      updateDb.query("insert into executor_metadata values (?, ?)").run(1, enc.encode("...plan_execute_protocol..."));
      updateDb.close();

      expect(await readConversationOrchestrator(sid, t0 + 20_000, countingOpen)).toBe(true);
      expect(openCount).toBe(2);
    } finally {
      if (prevHome === undefined) delete process.env.AGY_HOME;
      else process.env.AGY_HOME = prevHome;
    }
  });

  test("executor_metadata 가 비어 있으면 gen_metadata 최신 행 앞 64KB 로 Orchestrator 여부를 판정하고, 기록 후에는 executor_metadata 를 우선한다", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-world-agy-orch-gen-"));
    dirs.push(dir);
    const convDir = join(dir, "conversations");
    await mkdir(convDir, { recursive: true });
    const enc = new TextEncoder();

    const firstTurnId = "10000000-2222-3333-4444-555555555555";
    const oldOnlyId = "20000000-2222-3333-4444-555555555555";
    const bigBlobId = "30000000-2222-3333-4444-555555555555";
    const overrideId = "40000000-2222-3333-4444-555555555555";
    const emptyId = "50000000-2222-3333-4444-555555555555";

    const createTables = (db: Database) => {
      db.exec("create table executor_metadata (idx integer primary key, data blob)");
      db.exec("create table gen_metadata (idx integer primary key, data blob)");
    };

    const firstTurnDb = new Database(join(convDir, `${firstTurnId}.db`));
    createTables(firstTurnDb);
    firstTurnDb.query("insert into gen_metadata values (?, ?)").run(0, enc.encode("header"));
    firstTurnDb.query("insert into gen_metadata values (?, ?)").run(1, enc.encode("...plan_execute_protocol..."));
    firstTurnDb.close();

    const oldOnlyDb = new Database(join(convDir, `${oldOnlyId}.db`));
    createTables(oldOnlyDb);
    oldOnlyDb.query("insert into gen_metadata values (?, ?)").run(0, enc.encode("...plan_execute_protocol..."));
    oldOnlyDb.query("insert into gen_metadata values (?, ?)").run(1, enc.encode("standard_mode_only"));
    oldOnlyDb.close();

    const bigBlobDb = new Database(join(convDir, `${bigBlobId}.db`));
    createTables(bigBlobDb);
    const bigPayload = `${"a".repeat(6_000)}plan_execute_protocol${"b".repeat(80_000)}`;
    bigBlobDb.query("insert into gen_metadata values (?, ?)").run(0, enc.encode(bigPayload));
    bigBlobDb.close();

    const overrideDb = new Database(join(convDir, `${overrideId}.db`));
    createTables(overrideDb);
    overrideDb.query("insert into executor_metadata values (?, ?)").run(0, enc.encode("standard_mode_only"));
    overrideDb.query("insert into gen_metadata values (?, ?)").run(0, enc.encode("...plan_execute_protocol..."));
    overrideDb.close();

    const emptyDb = new Database(join(convDir, `${emptyId}.db`));
    createTables(emptyDb);
    emptyDb.close();

    const prevHome = process.env.AGY_HOME;
    process.env.AGY_HOME = dir;
    try {
      expect(await readConversationOrchestrator(firstTurnId)).toBe(true);
      expect(await readConversationOrchestrator(oldOnlyId)).toBe(false);
      expect(await readConversationOrchestrator(bigBlobId)).toBe(true);
      expect(await readConversationOrchestrator(overrideId)).toBe(false);
      expect(await readConversationOrchestrator(emptyId)).toBeUndefined();
    } finally {
      if (prevHome === undefined) delete process.env.AGY_HOME;
      else process.env.AGY_HOME = prevHome;
    }
  });
});

describe("agy contextWindow (Orchestrator)", () => {
  const writePayload = async (body: unknown): Promise<string> => {
    const dir = await mkdtemp(join(tmpdir(), "agent-world-agy-payload-"));
    dirs.push(dir);
    const path = join(dir, "last-payload.json");
    await writeFile(path, JSON.stringify(body), "utf8");
    return path;
  };

  const makeConvDb = async (home: string, sessionId: string, marker: string) => {
    const convDir = join(home, "conversations");
    await mkdir(convDir, { recursive: true });
    const db = new Database(join(convDir, `${sessionId}.db`));
    db.exec("create table executor_metadata (idx integer primary key, data blob)");
    db.query("insert into executor_metadata values (?, ?)").run(0, new TextEncoder().encode(marker));
    db.close();
  };

  test("Orchestrator 세션은 statusLine 모델 이름이 달라도 session_id·conversation_id 로 창 크기를 돌려준다", async () => {
    resetAgyWindowCacheForTest();
    const prevPayload = process.env.AGENT_WORLD_AGY_PAYLOAD;
    const prevHome = process.env.AGY_HOME;
    const home = await mkdtemp(join(tmpdir(), "agent-world-agy-home-"));
    dirs.push(home);
    process.env.AGY_HOME = home;
    try {
      const sid = "33333333-4444-5555-6666-777777777777";
      process.env.AGENT_WORLD_AGY_PAYLOAD = await writePayload({
        session_id: sid,
        conversation_id: sid,
        model: { id: "Orchestrator (Neon)", display_name: "Orchestrator (Neon)" },
        context_window: { context_window_size: 1_048_576 },
      });

      expect(await agy.contextWindow!(sid, "gemini-helium-high")).toBe(1_048_576);
      expect(await agy.contextWindow!(sid, "gemini-4-neon-high")).toBe(1_048_576);
    } finally {
      resetAgyWindowCacheForTest();
      if (prevPayload === undefined) delete process.env.AGENT_WORLD_AGY_PAYLOAD;
      else process.env.AGENT_WORLD_AGY_PAYLOAD = prevPayload;
      if (prevHome === undefined) delete process.env.AGY_HOME;
      else process.env.AGY_HOME = prevHome;
    }
  });

  test("다른 Orchestrator 세션은 단일 오케스트레이터 창 크기로 폴백하고, 상이한 크기가 여럿이면 undefined 를 돌려준다", async () => {
    resetAgyWindowCacheForTest();
    const prevPayload = process.env.AGENT_WORLD_AGY_PAYLOAD;
    const prevHome = process.env.AGY_HOME;
    const home = await mkdtemp(join(tmpdir(), "agent-world-agy-home-"));
    dirs.push(home);
    process.env.AGY_HOME = home;
    try {
      const seenA = "44444444-4444-5555-6666-777777777777";
      const otherOrch = "55555555-4444-5555-6666-777777777777";
      const plain = "66666666-4444-5555-6666-777777777777";
      await makeConvDb(home, otherOrch, "...plan_execute_protocol...");
      await makeConvDb(home, plain, "standard_mode_only");

      process.env.AGENT_WORLD_AGY_PAYLOAD = await writePayload({
        session_id: seenA,
        model: { id: "Orchestrator (Neon)" },
        context_window: { context_window_size: 1_048_576 },
      });
      await agy.contextWindow!(seenA, "gemini-4-neon-high");

      // 오케스트레이터 DB 를 가진 다른 세션은 단일 창 크기로 폴백한다.
      expect(await agy.contextWindow!(otherOrch, "gemini-helium-high")).toBe(1_048_576);
      // 일반 세션은 오케스트레이터 창 크기로 추측하지 않는다.
      expect(await agy.contextWindow!(plain, "gemini-helium-high")).toBeUndefined();

      // 서로 다른 창 크기를 가진 오케스트레이터 모델이 관측되면 undefined.
      const seenB = "77777777-4444-5555-6666-777777777777";
      process.env.AGENT_WORLD_AGY_PAYLOAD = await writePayload({
        session_id: seenB,
        model: { id: "Orchestrator (Carbon)" },
        context_window: { context_window_size: 2_000_000 },
      });
      await agy.contextWindow!(seenB, "gemini-4-carbon-high");
      expect(await agy.contextWindow!(otherOrch, "gemini-helium-high")).toBeUndefined();
    } finally {
      resetAgyWindowCacheForTest();
      if (prevPayload === undefined) delete process.env.AGENT_WORLD_AGY_PAYLOAD;
      else process.env.AGENT_WORLD_AGY_PAYLOAD = prevPayload;
      if (prevHome === undefined) delete process.env.AGY_HOME;
      else process.env.AGY_HOME = prevHome;
    }
  });

  test("같은 세션에서 모델이 바뀌면 이전 모델의 세션 창 크기 캐시를 무시하고 새 모델 창 크기로 폴백한다", async () => {
    resetAgyWindowCacheForTest();
    const prevPayload = process.env.AGENT_WORLD_AGY_PAYLOAD;
    const prevHome = process.env.AGY_HOME;
    const home = await mkdtemp(join(tmpdir(), "agent-world-agy-switch-"));
    dirs.push(home);
    process.env.AGY_HOME = home;
    try {
      const sidA = "aaaaaaaa-1111-2222-3333-444444444444";
      const sidB = "bbbbbbbb-1111-2222-3333-444444444444";

      // 먼저 다른 세션에서 gemini-4-neon (1M) 관측 → seenWindows 등록.
      process.env.AGENT_WORLD_AGY_PAYLOAD = await writePayload({
        session_id: sidB,
        model: { id: "Gemini 4 Neon (High)" },
        context_window: { context_window_size: 1_048_576 },
      });
      expect(await agy.contextWindow!(sidB, "gemini-4-neon-high")).toBe(1_048_576);

      // sidA 는 claude-opus-5-5 (200k) 로 시작 → seenSessionWindows[sidA] = { modelKey: "claude-opus-5-5", size: 200_000 }.
      process.env.AGENT_WORLD_AGY_PAYLOAD = await writePayload({
        session_id: sidA,
        model: { id: "Claude Opus 5.5 (High)" },
        context_window: { context_window_size: 200_000 },
      });
      expect(await agy.contextWindow!(sidA, "claude-opus-5-5-high")).toBe(200_000);

      // sidA 가 /model 로 gemini-4-neon 으로 전환하면 기존 claude-opus-5-5 세션 캐시(200k)를 무시하고 seenWindows(1M)를 쓴다.
      expect(await agy.contextWindow!(sidA, "gemini-4-neon-high")).toBe(1_048_576);

      // 아직 seenWindows 에 없는 새 모델(gemini-5-pro)로 바뀌면 15초 쿨다운을 우회해 새 payload 를 즉시 읽는다.
      process.env.AGENT_WORLD_AGY_PAYLOAD = await writePayload({
        session_id: sidA,
        model: { id: "Gemini 5 Pro (High)" },
        context_window: { context_window_size: 2_000_000 },
      });
      expect(await agy.contextWindow!(sidA, "gemini-5-pro-high")).toBe(2_000_000);
    } finally {
      resetAgyWindowCacheForTest();
      if (prevPayload === undefined) delete process.env.AGENT_WORLD_AGY_PAYLOAD;
      else process.env.AGENT_WORLD_AGY_PAYLOAD = prevPayload;
      if (prevHome === undefined) delete process.env.AGY_HOME;
      else process.env.AGY_HOME = prevHome;
    }
  });

  test("AGY 1.6+ statusLine 표시명(Gemini Neon/Carbon/Hydrogen)과 로그 모델명(gemini-4-*)이 달라도 본인·다른 세션 모두 창 크기를 매칭한다", async () => {
    resetAgyWindowCacheForTest();
    const prevPayload = process.env.AGENT_WORLD_AGY_PAYLOAD;
    const prevHome = process.env.AGY_HOME;
    const home = await mkdtemp(join(tmpdir(), "agent-world-agy-16-"));
    dirs.push(home);
    process.env.AGY_HOME = home;
    try {
      const sidA = "11111111-aaaa-bbbb-cccc-000000000001";
      const sidB = "11111111-aaaa-bbbb-cccc-000000000002";

      process.env.AGENT_WORLD_AGY_PAYLOAD = await writePayload({
        session_id: sidA,
        conversation_id: sidA,
        model: { id: "Gemini Neon (XHigh)", display_name: "Gemini Neon (XHigh)" },
        context_window: { context_window_size: 1_048_576 },
      });
      // 본인 세션과 다른 세션 모두 gemini-4-neon-* 으로 창 크기를 얻는다.
      expect(await agy.contextWindow!(sidA, "gemini-4-neon-xhigh")).toBe(1_048_576);
      expect(await agy.contextWindow!(sidB, "gemini-4-neon-high")).toBe(1_048_576);

      // Carbon · Hydrogen 역시 세대 숫자(4)가 빠진 표시명과 매칭된다.
      process.env.AGENT_WORLD_AGY_PAYLOAD = await writePayload({
        session_id: sidB,
        model: { id: "Gemini Carbon (High)" },
        context_window: { context_window_size: 1_048_576 },
      });
      expect(await agy.contextWindow!(sidB, "gemini-4-carbon-high")).toBe(1_048_576);
      expect(await agy.contextWindow!(sidA, "gemini-4-carbon-medium")).toBe(1_048_576);

      process.env.AGENT_WORLD_AGY_PAYLOAD = await writePayload({
        session_id: sidB,
        model: { id: "Gemini Hydrogen (High)" },
        context_window: { context_window_size: 1_048_576 },
      });
      expect(await agy.contextWindow!(sidB, "gemini-4-hydrogen-high")).toBe(1_048_576);
      expect(await agy.contextWindow!(sidA, "gemini-4-hydrogen-tiered-high")).toBe(1_048_576);

      // Claude 200k 에서 gemini-4-neon 으로 전환해도 이전 세션 캐시를 덮어쓰지 않고 1M 을 돌려준다.
      process.env.AGENT_WORLD_AGY_PAYLOAD = await writePayload({
        session_id: sidA,
        model: { id: "Claude Opus 5.5 (High)" },
        context_window: { context_window_size: 200_000 },
      });
      expect(await agy.contextWindow!(sidA, "claude-opus-5-5-high")).toBe(200_000);
      expect(await agy.contextWindow!(sidA, "gemini-4-neon-high")).toBe(1_048_576);
    } finally {
      resetAgyWindowCacheForTest();
      if (prevPayload === undefined) delete process.env.AGENT_WORLD_AGY_PAYLOAD;
      else process.env.AGENT_WORLD_AGY_PAYLOAD = prevPayload;
      if (prevHome === undefined) delete process.env.AGY_HOME;
      else process.env.AGY_HOME = prevHome;
    }
  });

  test("관측된 모델별 창 크기는 상태 파일에 남아 재시작 후에도 다른 모델 페이로드에 가려지지 않고 복원된다", async () => {
    resetAgyWindowCacheForTest();
    const prevPayload = process.env.AGENT_WORLD_AGY_PAYLOAD;
    const prevHome = process.env.AGY_HOME;
    const prevWin = process.env.AGENT_WORLD_AGY_WINDOWS;
    const home = await mkdtemp(join(tmpdir(), "agent-world-agy-winpersist-"));
    dirs.push(home);
    process.env.AGY_HOME = home;
    const winFile = join(home, "agy-windows.json");
    process.env.AGENT_WORLD_AGY_WINDOWS = winFile;
    try {
      const sidA = "22222222-aaaa-bbbb-cccc-000000000001";
      const sidB = "22222222-aaaa-bbbb-cccc-000000000002";

      // 첫 실행: Gemini Neon (1M) 관측 후 디스크 저장 완료 대기.
      process.env.AGENT_WORLD_AGY_PAYLOAD = await writePayload({
        session_id: sidA,
        model: { id: "Gemini Neon (High)" },
        context_window: { context_window_size: 1_048_576 },
      });
      expect(await agy.contextWindow!(sidA, "gemini-4-neon-high")).toBe(1_048_576);
      for (let i = 0; i < 40; i += 1) {
        if (await Bun.file(winFile).exists()) break;
        await Bun.sleep(25);
      }

      // 서버 재시작 시뮬레이션: 인메모리 캐시를 비우고 last-payload.json 이 다른 모델(Claude 200k)로 덮여도 Neon 1M 을 복원한다.
      resetAgyWindowCacheForTest();
      process.env.AGENT_WORLD_AGY_PAYLOAD = await writePayload({
        session_id: sidB,
        model: { id: "Claude Opus 5.5 (High)" },
        context_window: { context_window_size: 200_000 },
      });
      expect(await agy.contextWindow!(sidA, "gemini-4-neon-high")).toBe(1_048_576);
      expect(await agy.contextWindow!(sidB, "claude-opus-5-5-high")).toBe(200_000);
    } finally {
      resetAgyWindowCacheForTest();
      if (prevPayload === undefined) delete process.env.AGENT_WORLD_AGY_PAYLOAD;
      else process.env.AGENT_WORLD_AGY_PAYLOAD = prevPayload;
      if (prevHome === undefined) delete process.env.AGY_HOME;
      else process.env.AGY_HOME = prevHome;
      if (prevWin === undefined) delete process.env.AGENT_WORLD_AGY_WINDOWS;
      else process.env.AGENT_WORLD_AGY_WINDOWS = prevWin;
    }
  });
});

describe("agy.discover 증분 캐시", () => {
  test("새 brain 디렉터리와 뒤늦게 생성된 transcript 를 0지연으로 감지하고 비활성 대화는 건너뛴다", async () => {
    resetAgyDiscoverCacheForTest();
    const prevHome = process.env.AGY_HOME;
    const home = await mkdtemp(join(tmpdir(), "agent-world-agy-disc-"));
    dirs.push(home);
    process.env.AGY_HOME = home;
    try {
      const oldId = "10000000-0000-0000-0000-000000000001";
      const activeId = "20000000-0000-0000-0000-000000000002";
      const newId = "30000000-0000-0000-0000-000000000003";

      const oldLogDir = join(home, "brain", oldId, ".system_generated", "logs");
      const activeLogDir = join(home, "brain", activeId, ".system_generated", "logs");
      await mkdir(oldLogDir, { recursive: true });
      await mkdir(activeLogDir, { recursive: true });
      const oldLog = join(oldLogDir, "transcript_full.jsonl");
      await writeFile(oldLog, `${JSON.stringify(userRow("old", "2026-12-10T01:00:00Z"))}\n`, "utf8");
      const past = new Date(Date.now() - 120_000);
      await utimes(oldLog, past, past);
      await writeFile(join(activeLogDir, "transcript_full.jsonl"), `${JSON.stringify(userRow("active", "2026-12-10T01:00:00Z"))}\n`, "utf8");

      const since = Date.now() - 60_000;
      expect((await agy.discover!(since)).map((f) => f.sessionId)).toEqual([activeId]);

      // 새 대화 디렉터리만 먼저 생기고 로그가 조금 뒤 기록돼도 즉시 감지한다.
      await Bun.sleep(15);
      const newLogDir = join(home, "brain", newId, ".system_generated", "logs");
      await mkdir(newLogDir, { recursive: true });
      expect((await agy.discover!(since)).map((f) => f.sessionId)).toEqual([activeId]);

      await writeFile(join(newLogDir, "transcript_full.jsonl"), `${JSON.stringify(userRow("new", "2026-12-10T01:00:00Z"))}\n`, "utf8");
      expect((await agy.discover!(since)).map((f) => f.sessionId).sort()).toEqual([activeId, newId]);
    } finally {
      resetAgyDiscoverCacheForTest();
      if (prevHome === undefined) delete process.env.AGY_HOME;
      else process.env.AGY_HOME = prevHome;
    }
  });

  test("휴면 대화 append 재개·기존 brain/<id> 내 뒤늦은 로그 생성·conversation_summaries.db(-wal) 변화를 25초 이내에 감지한다", async () => {
    resetAgyDiscoverCacheForTest();
    resetAgyRowCacheForTest();
    const prevHome = process.env.AGY_HOME;
    const home = await mkdtemp(join(tmpdir(), "agent-world-agy-dormant-"));
    dirs.push(home);
    process.env.AGY_HOME = home;
    try {
      const dormantId = "40000000-0000-0000-0000-000000000004";
      const lateLogId = "50000000-0000-0000-0000-000000000005";
      const dbTriggerId = "60000000-0000-0000-0000-000000000006";

      const brainDir = join(home, "brain");
      const dormantLogDir = join(brainDir, dormantId, ".system_generated", "logs");
      const lateBrainDir = join(brainDir, lateLogId);
      const dbTriggerLogDir = join(brainDir, dbTriggerId, ".system_generated", "logs");
      await mkdir(dormantLogDir, { recursive: true });
      await mkdir(lateBrainDir, { recursive: true });
      await mkdir(dbTriggerLogDir, { recursive: true });

      const t0 = Date.now();
      const twoHoursAgo = new Date(t0 - 2 * 60 * 60_000);
      const dormantLog = join(dormantLogDir, "transcript_full.jsonl");
      const dbTriggerLog = join(dbTriggerLogDir, "transcript_full.jsonl");
      await writeFile(dormantLog, `${JSON.stringify(userRow("old", "2026-12-10T01:00:00Z"))}\n`, "utf8");
      await writeFile(dbTriggerLog, `${JSON.stringify(userRow("old2", "2026-12-10T01:00:00Z"))}\n`, "utf8");
      await utimes(dormantLog, twoHoursAgo, twoHoursAgo);
      await utimes(dbTriggerLog, twoHoursAgo, twoHoursAgo);
      await utimes(lateBrainDir, twoHoursAgo, twoHoursAgo);

      const since = t0 - 30 * 60_000;
      const brainMtimeBefore = (await stat(brainDir)).mtimeMs;
      expect(await discoverAgy(since, t0)).toEqual([]);

      // 1) brain/ mtime 불변 상태에서 dormantLog 에 append + 기존 lateBrainDir 안에 로그 파일 뒤늦게 생성.
      await appendFile(dormantLog, `${JSON.stringify(userRow("resumed", "2026-12-10T03:00:00Z"))}\n`, "utf8");
      const lateLogDir = join(lateBrainDir, ".system_generated", "logs");
      await mkdir(lateLogDir, { recursive: true });
      const lateLog = join(lateLogDir, "transcript_full.jsonl");
      await writeFile(lateLog, `${JSON.stringify(userRow("late", "2026-12-10T03:00:00Z"))}\n`, "utf8");
      expect((await stat(brainDir)).mtimeMs).toBe(brainMtimeBefore);

      // 25초 주기 전에는 미감지, 25초 도달 시 둘 다 즉시 감지한다.
      expect(await discoverAgy(since, t0 + 10_000)).toEqual([]);
      expect((await discoverAgy(since, t0 + 25_000)).map((f) => f.sessionId).sort()).toEqual([dormantId, lateLogId]);

      // 2) conversation_summaries.db-wal mtime 변화 시 25초 주기를 기다리지 않고 즉시 휴면 대화 재개를 감지한다.
      await appendFile(dbTriggerLog, `${JSON.stringify(userRow("resumed-db", "2026-12-10T03:05:00Z"))}\n`, "utf8");
      await writeFile(join(home, "conversation_summaries.db-wal"), "wal-change", "utf8");
      expect((await discoverAgy(since, t0 + 26_000)).map((f) => f.sessionId).sort()).toEqual([dormantId, lateLogId, dbTriggerId]);
    } finally {
      resetAgyDiscoverCacheForTest();
      resetAgyRowCacheForTest();
      if (prevHome === undefined) delete process.env.AGY_HOME;
      else process.env.AGY_HOME = prevHome;
    }
  });
});

describe("agy orchestrator call counts", () => {
  test("USER_INPUT · exit_plan_mode · Plan mode is off · [plan review] 전환마다 Planner/Executor 호출을 센다", async () => {
    const path = await writeLog([
      userRow("작업 계획해줘", "2026-12-20T01:00:00Z"),
      { type: "PLANNER_RESPONSE", created_at: "2026-12-20T01:00:01Z", model: "gemini-4-neon-high", content: "분석 중" },
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-20T01:00:02Z",
        model: "gemini-4-neon-high",
        tool_calls: [{ name: "exit_plan_mode", args: { plan: '"1. 실행"' } }],
      },
      { type: "SYSTEM_MESSAGE", created_at: "2026-12-20T01:00:03Z", content: "Plan mode is off: this turn runs on the execution model." },
      { type: "PLANNER_RESPONSE", created_at: "2026-12-20T01:00:04Z", model: "gemini-helium-high", content: "1단계 실행" },
      { type: "PLANNER_RESPONSE", created_at: "2026-12-20T01:00:05Z", model: "gemini-helium-high", content: "2단계 실행" },
      { type: "SYSTEM_MESSAGE", created_at: "2026-12-20T01:00:06Z", content: "[plan review] Plan mode is on: this turn runs on the planning model." },
      { type: "PLANNER_RESPONSE", created_at: "2026-12-20T01:00:07Z", model: "gemini-4-neon-high", content: "검토 완료" },
    ]);
    const tail = new TailedLog(path, agyReader);
    await tail.refresh();
    expect(tail.state.orchPlannerCalls).toBe(3);
    expect(tail.state.orchExecutorCalls).toBe(2);
    expect(tail.state.orchBeforeSwitch).toBeUndefined();
  });

  test("긴 로그에서 꼬리 창이 Executor 중간에 시작해도 앞부분 스캔과 합치면 전체 호출 수와 같다", async () => {
    const bigGeneric = "x".repeat(420 * 1024);
    const path = await writeLog([
      userRow("시작", "2026-12-20T01:00:00Z"),
      { type: "PLANNER_RESPONSE", created_at: "2026-12-20T01:00:01Z", model: "gemini-4-neon-high", content: "계획1" },
      { type: "PLANNER_RESPONSE", created_at: "2026-12-20T01:00:02Z", model: "gemini-4-neon-high", tool_calls: [{ name: "exit_plan_mode", args: {} }] },
      { type: "SYSTEM_MESSAGE", created_at: "2026-12-20T01:00:03Z", content: "Plan mode is off: run." },
      { type: "PLANNER_RESPONSE", created_at: "2026-12-20T01:00:04Z", model: "gemini-helium-high", content: "실행1" },
      { type: "GENERIC", created_at: "2026-12-20T01:00:05Z", content: bigGeneric },
      // 꼬리 창(384KB)이 이 줄부터 시작해 첫 전환(USER_INPUT) 전의 Executor 응답이 orchBeforeSwitch 로 잡힌다.
      { type: "PLANNER_RESPONSE", created_at: "2026-12-20T01:00:06Z", model: "gemini-helium-high", content: "실행2" },
      userRow("후속 질문", "2026-12-20T01:00:07Z"),
      { type: "PLANNER_RESPONSE", created_at: "2026-12-20T01:00:08Z", model: "gemini-4-neon-high", content: "검토1" },
    ]);
    const tail = new TailedLog(path, agyReader);
    await tail.refresh();
    // 앞부분이 대용량 GENERIC 줄로 밀려 tail.start > 0 이 되고, 꼬리 창 첫 응답이 orchBeforeSwitch 로 잡힌다.
    expect(tail.start).toBeGreaterThan(0);
    expect(tail.state.orchBeforeSwitch).toBe(1);

    const pre = await scanOrchestratorPrefix(path, tail.start);
    expect(pre.phase).toBe("executor");
    const before = tail.state.orchBeforeSwitch ?? 0;
    const planner = pre.planner + (pre.phase === "planner" ? before : 0) + (tail.state.orchPlannerCalls ?? 0);
    const executor = pre.executor + (pre.phase === "executor" ? before : 0) + (tail.state.orchExecutorCalls ?? 0);
    expect(planner).toBe(3);
    expect(executor).toBe(2);
  });
});

describe("AGY 부모 DB 캐시 · 아티팩트 메타 캐시 · contextWindow 재조회 완화", () => {
  test("readConversationParent 는 DB 미존재 부정 캐시와 mtime:size 스탬프 캐시로 불필요한 SQLite 오픈을 막는다", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-world-agy-parent-cache-"));
    dirs.push(dir);
    const convDir = join(dir, "conversations");
    await mkdir(convDir, { recursive: true });
    const prevHome = process.env.AGY_HOME;
    process.env.AGY_HOME = dir;
    try {
      const missingId = "99999999-1111-2222-3333-444444444444";
      const sid = "88888888-1111-2222-3333-444444444444";
      const parentId = "77777777-1111-2222-3333-444444444444";

      let openCount = 0;
      const countingOpen = (p: string) => {
        openCount += 1;
        return new Database(p, { readonly: true });
      };

      const t0 = 2_000_000;
      expect(await readConversationParent(missingId, t0, countingOpen)).toBeUndefined();
      expect(await readConversationParent(missingId, t0 + 1_000, countingOpen)).toBeUndefined();
      expect(openCount).toBe(0);

      const enc = new TextEncoder();
      const parentBytes = enc.encode(parentId);
      const payload = new Uint8Array([0x32, parentBytes.length, ...parentBytes]);
      const dbPath = join(convDir, `${sid}.db`);
      const db = new Database(dbPath);
      db.exec("create table parent_references (idx integer primary key, data blob)");
      db.query("insert into parent_references values (?, ?)").run(0, payload);
      db.close();

      expect(await readConversationParent(sid, t0, countingOpen)).toBe(parentId);
      expect(openCount).toBe(1);
      // 파일이 바뀌지 않았으면 재조회해도 SQLite 를 다시 열지 않는다.
      expect(await readConversationParent(sid, t0 + 10_000, countingOpen)).toBe(parentId);
      expect(openCount).toBe(1);
    } finally {
      if (prevHome === undefined) delete process.env.AGY_HOME;
      else process.env.AGY_HOME = prevHome;
    }
  });

  test("readRow 는 일시 DB 오류(undefined)를 30초가 아닌 2초(MISSING_TTL_MS)만 캐싱한다", async () => {
    resetAgyRowCacheForTest();
    const dir = await mkdtemp(join(tmpdir(), "agent-world-agy-row-ttl-"));
    dirs.push(dir);
    const prevHome = process.env.AGY_HOME;
    process.env.AGY_HOME = dir;
    try {
      const sid = "12121212-3434-5656-7878-909090909090";
      const t0 = 5_000_000;
      // DB 파일이 없어 일시 실패(undefined) 반환
      expect(await readSummaryRowForTest(sid, t0)).toBeUndefined();

      // 정상 DB 생성
      const db = new Database(join(dir, "conversation_summaries.db"));
      db.exec("create table conversation_summaries (conversation_id text primary key, title text, parent_conversation_id text)");
      db.query("insert into conversation_summaries values (?, ?, ?)").run(sid, "복구된 제목", null);
      db.close();

      // 2초 미만(1초)에는 캐시 유지, 2초 경과 시 30초를 기다리지 않고 즉시 DB 에서 다시 읽는다.
      expect(await readSummaryRowForTest(sid, t0 + 1_000)).toBeUndefined();
      expect(await readSummaryRowForTest(sid, t0 + 2_500)).toEqual({ title: "복구된 제목", parent: undefined });
    } finally {
      resetAgyRowCacheForTest();
      if (prevHome === undefined) delete process.env.AGY_HOME;
      else process.env.AGY_HOME = prevHome;
    }
  });

  test("빈 conversation_summaries.db 로 db.query 예외가 반복되어도 파일 디스크립터가 누수되지 않는다", async () => {
    resetAgyRowCacheForTest();
    const dir = await mkdtemp(join(tmpdir(), "agent-world-agy-fd-"));
    dirs.push(dir);
    await writeFile(join(dir, "conversation_summaries.db"), "");
    const prevHome = process.env.AGY_HOME;
    process.env.AGY_HOME = dir;
    try {
      const t0 = 1_860_000_000_000;
      const before = process.platform === "linux" ? (await readdir("/proc/self/fd")).length : 0;
      for (let i = 0; i < 20; i += 1) {
        expect(await readSummaryRowForTest(`missing-${i}`, t0 + i * 3_000)).toBeUndefined();
      }
      if (process.platform === "linux") {
        const after = (await readdir("/proc/self/fd")).length;
        expect(after - before).toBeLessThan(4);
      }
    } finally {
      resetAgyRowCacheForTest();
      if (prevHome === undefined) delete process.env.AGY_HOME;
      else process.env.AGY_HOME = prevHome;
    }
  });

  test("findArtifacts 는 디렉터리·메타 파일이 바뀌지 않으면 캐시된 결과를 반환하고 메타 수정·추가 시 즉시 반영한다", async () => {
    resetArtifactCacheForTest();
    const dir = await mkdtemp(join(tmpdir(), "agent-world-artifact-cache-"));
    dirs.push(dir);

    expect(await findArtifacts(dir)).toEqual({});
    expect(await findArtifacts(dir)).toEqual({});

    await writeFile(join(dir, "plan.md"), "# Plan v1\n", "utf8");
    await writeFile(
      join(dir, "plan.md.metadata.json"),
      JSON.stringify({ userFacing: true, requestFeedback: true, updatedAt: "2026-12-20T01:00:00Z" }),
      "utf8",
    );
    const first = await findArtifacts(dir);
    expect(first.latest?.path).toBe(join(dir, "plan.md"));
    expect(first.ask?.ask).toBe(true);

    // 변경 없는 반복 호출에서도 동일 결과 반환
    const second = await findArtifacts(dir);
    expect(second).toEqual(first);

    // 메타 파일 갱신(보고서 추가) 시 즉시 반영
    await Bun.sleep(15);
    await writeFile(join(dir, "report.md"), "# Report\n", "utf8");
    await writeFile(
      join(dir, "report.md.metadata.json"),
      JSON.stringify({ userFacing: true, requestFeedback: false, updatedAt: "2026-12-20T02:00:00Z" }),
      "utf8",
    );
    const third = await findArtifacts(dir);
    expect(third.latest?.path).toBe(join(dir, "report.md"));
    expect(third.ask?.path).toBe(join(dir, "plan.md"));
  });
});
