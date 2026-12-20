import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { agy, agyReader, readConversationOrchestrator } from "./agy.ts";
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
});
