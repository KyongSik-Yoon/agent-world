import { afterEach, describe, expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { claude, claudeCwdSlug, claudeReader, countSubagents, discoverClaude, resetClaudeDiscoverCacheForTest, resolveContextWindow } from "./claude.ts";
import { PREVIEW_TOOL } from "../doc.ts";
import { REVIEW_TOOL } from "../review.ts";
import { shouldUseTypedCommand } from "../world.ts";
import { activityText, refOf } from "../summary.ts";
import { TailedLog } from "../tail.ts";

describe("claudeReader continued-in", () => {
  test("continued-in 부기 행을 걸러내지 않고 새 세션 id 를 기록하며 즉시 ready 로 본다", () => {
    const nextId = "547e48ad-f3ba-4576-8956-f47585a204e8";
    const line = JSON.stringify({
      type: "continued-in",
      timestamp: "2026-12-04T07:11:27.119Z",
      sessionId: "c24a7798-93e8-4666-8e2d-6270202970be",
      continuedInSessionId: nextId,
    });
    expect(claudeReader.want?.(line)).toBe(true);
    const state = claudeReader.init();
    claudeReader.feed(state, JSON.parse(line), 0);
    expect(state.continuedIn).toBe(nextId);
    expect(claudeReader.ready(state)).toBe(true);
  });

  test("UUID 형식이 아닌 continuedInSessionId 는 무시한다", () => {
    const line = JSON.stringify({
      type: "continued-in",
      continuedInSessionId: "not-a-uuid",
    });
    const state = claudeReader.init();
    claudeReader.feed(state, JSON.parse(line), 0);
    expect(state.continuedIn).toBeUndefined();
    expect(claudeReader.ready(state)).toBe(false);
  });
});

describe("claudeReader 명령 결과", () => {
  // 실제 로그에서 뽑은 행(쓰지 않는 칸만 뺐다). want 를 거쳐 넣는다 — 부기 행으로 걸러지면 feed 까지 오지 않는다.
  const KICKOFF = `{"parentUuid": null, "isSidechain": false, "type": "system", "subtype": "local_command", "content": "<command-name>/kickoff</command-name>\\n            <command-message>kickoff</command-message>\\n            <command-args>status</command-args>", "level": "info", "timestamp": "2026-12-09T13:25:48.581Z", "isMeta": false}`;
  const KICKOFF_OUT = `{"parentUuid": "a51b47d8-f121-4c3e-9dd3-ee8db68d383f", "isSidechain": false, "type": "system", "subtype": "local_command", "content": "<local-command-stdout>skill-knobs: /kickoff: model fable (SKILL.md 기본) · effort high (SKILL.md 기본)</local-command-stdout>", "level": "info", "timestamp": "2026-12-09T13:25:48.581Z", "isMeta": false}`;
  const MODEL = `{"parentUuid": "078e3573-ddef-4706-b508-80f8ce011b84", "isSidechain": false, "type": "user", "message": {"role": "user", "content": "<command-name>/model</command-name>\\n            <command-message>model</command-message>\\n            <command-args></command-args>"}, "timestamp": "2026-12-05T05:56:51.575Z"}`;
  const MODEL_OUT = `{"parentUuid": "8d84fdd9-ea91-4a2f-8900-def4df60b786", "isSidechain": false, "type": "user", "message": {"role": "user", "content": "<local-command-stdout>Set model to \`Fable 5.2\` for this session only with \`medium\` effort</local-command-stdout>"}, "timestamp": "2026-12-05T05:56:51.575Z"}`;
  const row = (v: unknown) => JSON.stringify(v);
  const prompt = (text: string) => row({ parentUuid: null, type: "user", message: { role: "user", content: text }, timestamp: "2026-12-09T13:20:00.000Z" });
  const reply = (text: string) =>
    row({ parentUuid: "p", type: "assistant", message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text }], stop_reason: "end_turn" }, timestamp: "2026-12-09T13:21:00.000Z" });
  const system = (content: string) => row({ parentUuid: "p", isSidechain: false, type: "system", subtype: "local_command", content, timestamp: "2026-12-09T13:26:00.000Z" });

  function read(...lines: string[]) {
    const state = claudeReader.init();
    lines.forEach((line, i) => {
      expect(claudeReader.want?.(line)).toBe(true);
      claudeReader.feed(state, JSON.parse(line), i);
    });
    return state;
  }

  test("모델에게 가지 않는 명령(system 행)의 결과를 그 명령에 단다 — 지시·응답·일하는 중 표시는 그대로다", () => {
    const s = read(prompt("고쳐 줘"), reply("고쳤습니다"), KICKOFF, KICKOFF_OUT);
    expect(s.lastCommand).toEqual({ text: "/kickoff status", at: "2026-12-09T13:25:48.581Z", output: "skill-knobs: /kickoff: model fable (SKILL.md 기본) · effort high (SKILL.md 기본)" });
    expect(s.lastPrompt).toBe("고쳐 줘");
    expect(s.lastReply).toBe("고쳤습니다");
    expect(s.turnOpen).toBe(false);
  });

  test("내장 명령(사용자 행)의 결과도 명령에 달고, 모델·effort 는 전처럼 읽으며 마지막 응답은 건드리지 않는다", () => {
    const s = read(prompt("고쳐 줘"), reply("고쳤습니다"), MODEL, MODEL_OUT);
    expect(s.lastCommand?.text).toBe("/model");
    expect(s.lastCommand?.output).toBe("Set model to `Fable 5.2` for this session only with `medium` effort");
    expect(s.model).toBe("claude-fable-5-2");
    expect(s.effort).toBe("medium");
    expect(s.lastReply).toBe("고쳤습니다");
    expect(s.turnOpen).toBe(false);
  });

  test("명령 뒤에 지시나 응답이 오면 결과를 지운다 — 명령은 받음 확인에 쓰이므로 남긴다", () => {
    const afterPrompt = read(KICKOFF, KICKOFF_OUT, prompt("다음 일"));
    expect(afterPrompt.lastCommand).toEqual({ text: "/kickoff status", at: "2026-12-09T13:25:48.581Z" });
    const afterReply = read(prompt("일"), KICKOFF, KICKOFF_OUT, reply("끝"));
    expect(afterReply.lastCommand?.output).toBeUndefined();
  });

  test("색 표시를 걷어내고 칸을 맞춘 줄은 그대로 둔다. 빈 결과는 달지 않는다", () => {
    const context = system("<local-command-stdout> \u001b[1mContext usage\u001b[22m\n\u001b[38;2;50;100;235m⛁ \u001b[38;2;120;120;120m⛶ \u001b[39m  Haiku 5.5\n</local-command-stdout>");
    expect(read(system("<command-name>/context</command-name>\n<command-message>context</command-message>\n<command-args></command-args>"), context).lastCommand?.output).toBe(
      " Context usage\n⛁ ⛶   Haiku 5.5",
    );
    for (const empty of ["<local-command-stdout></local-command-stdout>", "<local-command-stdout>(no content)</local-command-stdout>"]) {
      expect(read(KICKOFF, system(empty)).lastCommand?.output).toBeUndefined();
    }
  });

  test("느낌표 셸 명령은 stdout 과 stderr 를 함께 단다. 실패한 빗금 명령은 stderr 를 단다", () => {
    const bash = read(prompt("<bash-input>git pull</bash-input>"), prompt("<bash-stdout>Already up to date.</bash-stdout><bash-stderr>warning: x</bash-stderr>"));
    expect(bash.lastCommand?.text).toBe("!git pull");
    expect(bash.lastCommand?.output).toBe("Already up to date.\nwarning: x");
    expect(read(KICKOFF, system("<local-command-stderr>Unknown skill</local-command-stderr>")).lastCommand?.output).toBe("Unknown skill");
  });

  test("명령 없이 온 결과 행과, 지시 안에 인용된 결과 꼬리표는 아무것도 달지 않는다", () => {
    expect(read(KICKOFF_OUT).lastCommand).toBeUndefined();
    const quoted = read(KICKOFF, prompt("이 출력 봐: <local-command-stdout>x</local-command-stdout>"));
    expect(quoted.lastCommand?.output).toBeUndefined();
    expect(quoted.lastPrompt).toContain("이 출력 봐");
  });
});

describe("claudeReader 컴팩션 요약 및 다중 텍스트", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
  });

  test("수동 /compact 요약 본문은 활동 원문에만 싣고 마지막 응답은 요약 전의 것으로 두며 Compacted 명령 결과는 억제한다", async () => {
    const summaryBody = "1. **Primary Request and Intent:**\n   - 버그 수정 및 테스트 보강\n\n2. **Next Steps:**\n   - 배포";
    const fullSummary = [
      "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.",
      "",
      "<system-reminder>",
      "<tools-used-before-summary>Bash, Edit, Read</tools-used-before-summary>",
      "</system-reminder>",
      "Summary:",
      summaryBody,
      "",
      "If you need specific details from before compaction, read the full transcript at: /tmp/x.jsonl",
      "Continue the conversation from where it left off without asking the user any further questions.",
    ].join("\n");

    const rows = [
      { parentUuid: null, type: "user", message: { role: "user", content: "고쳐 줘" }, timestamp: "2026-12-09T13:20:00.000Z" },
      {
        parentUuid: "u1",
        type: "assistant",
        message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "고쳤습니다." }], stop_reason: "end_turn" },
        timestamp: "2026-12-09T13:21:00.000Z",
      },
      {
        parentUuid: null,
        isSidechain: false,
        type: "system",
        subtype: "compact_boundary",
        content: "Conversation compacted",
        compactMetadata: { trigger: "manual", preTokens: 200000, postTokens: 25000 },
        timestamp: "2026-12-09T13:30:00.100Z",
      },
      {
        parentUuid: "b1",
        isSidechain: false,
        type: "user",
        isCompactSummary: true,
        message: { role: "user", content: fullSummary },
        timestamp: "2026-12-09T13:30:00.200Z",
      },
      {
        parentUuid: "s1",
        isSidechain: false,
        type: "user",
        message: { role: "user", content: "<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>" },
        timestamp: "2026-12-09T13:30:00.300Z",
      },
      {
        parentUuid: "c1",
        isSidechain: false,
        type: "user",
        message: { role: "user", content: "<local-command-stdout>\u001b[2mCompacted (ctrl+o to see full summary)\u001b[22m</local-command-stdout>" },
        timestamp: "2026-12-09T13:30:00.400Z",
      },
    ];

    const dir = await mkdtemp(join(tmpdir(), "agent-world-claude-"));
    dirs.push(dir);
    const path = join(dir, "session.jsonl");
    await writeFile(path, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");

    const tail = new TailedLog(path, claudeReader);
    await tail.refresh();
    const s = tail.state;

    expect(s.lastPrompt).toBe("고쳐 줘");
    expect(s.lastReply).toBe("고쳤습니다.");
    expect(s.compacted).toBe(true);
    expect(s.compaction).toBeDefined();
    expect(s.contextTokens).toBe(25000);
    expect(s.lastCommand).toEqual({ text: "/compact", at: "2026-12-09T13:30:00.300Z" });

    // compact 활동 줄이 중복되지 않고 원문을 펼쳐 볼 수 있어야 한다.
    const compactActs = s.recent.filter((a) => a.kind === "compact");
    expect(compactActs).toHaveLength(1);
    const ref = refOf(compactActs[0]!);
    expect(ref).toBeDefined();
    expect(await activityText(path, claudeReader, ref!, compactActs[0]!.at)).toBe(summaryBody);
  });

  test("실패한 /compact 는 마지막 응답을 유지하고 실패 메시지를 명령 결과로 보여 준다", () => {
    const s = claudeReader.init();
    const rows = [
      { type: "user", message: { role: "user", content: "안녕" }, timestamp: "2026-12-09T13:20:00.000Z" },
      {
        type: "assistant",
        message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "안녕하세요" }], stop_reason: "end_turn" },
        timestamp: "2026-12-09T13:21:00.000Z",
      },
      {
        type: "user",
        message: { role: "user", content: "<command-name>/compact</command-name>\n<command-args></command-args>" },
        timestamp: "2026-12-09T13:22:00.000Z",
      },
      {
        type: "user",
        message: { role: "user", content: "<local-command-stderr>Not enough messages to compact</local-command-stderr>" },
        timestamp: "2026-12-09T13:22:01.000Z",
      },
    ];
    rows.forEach((r, i) => claudeReader.feed(s, r, i));
    expect(s.lastReply).toBe("안녕하세요");
    expect(s.lastCommand?.output).toBe("Not enough messages to compact");
  });

  test("한 assistant 행에 텍스트 블록이 여러 개면 모두 이어 붙여 마지막 응답으로 삼는다", () => {
    const s = claudeReader.init();
    claudeReader.feed(
      s,
      {
        type: "assistant",
        message: {
          role: "assistant",
          model: "claude-opus-5-5",
          content: [
            { type: "text", text: "첫 문단" },
            { type: "text", text: "둘째 문단" },
          ],
          stop_reason: "end_turn",
        },
        timestamp: "2026-12-09T13:25:00.000Z",
      },
      0,
    );
    expect(s.lastReply).toBe("첫 문단\n\n둘째 문단");
  });
});

describe("resolveContextWindow", () => {
  const dirs: string[] = [];
  const prefix = "9f99b81506ec67cd";
  const s1 = "12938b25-9edf-4ea0-9fc3-6e9fd5d6004e";
  const s2 = "0a8031ae-42d3-4a90-bc12-7de6a59a02c6";
  const s3 = "2d0c7a43-2952-425a-b7be-cb3021b07a8e";

  afterEach(async () => {
    while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
  });

  async function makeDir(files: Record<string, { model: string; window: number }>): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "agent-world-ctx-"));
    dirs.push(dir);
    for (const [id, data] of Object.entries(files)) {
      await writeFile(join(dir, `${prefix}-${id}.json`), JSON.stringify({ session_id: id, ...data }), "utf8");
    }
    return dir;
  }

  test("세션 파일 모델과 로그 모델이 같거나 [1m] 접미사만 다르면 세션 파일 창 크기를 쓴다", async () => {
    const dir = await makeDir({
      [s1]: { model: "claude-opus-5-5", window: 1_000_000 },
      [s2]: { model: "claude-sonnet-4-6[1m]", window: 1_000_000 },
    });
    expect(await resolveContextWindow(s1, "claude-opus-5-5", { dir, prefix })).toBe(1_000_000);
    expect(await resolveContextWindow(s2, "claude-sonnet-4-6", { dir, prefix })).toBe(1_000_000);
  });

  test("턴 단위 모델 덮어쓰기로 세션 모델과 로그 모델이 다르면 프로필 내 해당 모델 창 크기를 우선 사용한다", async () => {
    const dir = await makeDir({
      [s1]: { model: "claude-opus-5-5", window: 1_000_000 },
      [s2]: { model: "claude-haiku-4-5", window: 200_000 },
      [s3]: { model: "claude-fable-5-2", window: 1_000_000 },
    });
    expect(await resolveContextWindow(s1, "claude-haiku-4-5", { dir, prefix })).toBe(200_000);
    expect(await resolveContextWindow(s1, "claude-fable-5-2", { dir, prefix })).toBe(1_000_000);
  });

  test("프로필에 아직 기록되지 않은 모델로 턴이 덮어쓰여도 이 세션의 statusLine 창 크기를 따른다", async () => {
    const dir = await makeDir({
      [s1]: { model: "claude-opus-5-5", window: 1_000_000 },
    });
    expect(await resolveContextWindow(s1, "claude-fable-5-2", { dir, prefix })).toBe(1_000_000);
  });

  test("세션 파일이 없으면 프로필의 정확히 일치하는 모델 창 크기만 쓰며 [1m]·충돌 값은 섞지 않는다", async () => {
    const dir = await makeDir({
      [s1]: { model: "claude-fable-5-2", window: 1_000_000 },
      [s2]: { model: "claude-sonnet-4-6[1m]", window: 1_000_000 },
    });
    expect(await resolveContextWindow(s3, "claude-fable-5-2", { dir, prefix })).toBe(1_000_000);
    expect(await resolveContextWindow(s3, "claude-sonnet-4-6", { dir, prefix })).toBeUndefined();

    const conflictDir = await makeDir({
      [s1]: { model: "claude-sonnet-4-6", window: 200_000 },
      [s2]: { model: "claude-sonnet-4-6", window: 1_000_000 },
    });
    expect(await resolveContextWindow(s3, "claude-sonnet-4-6", { dir: conflictDir, prefix })).toBeUndefined();
  });

  test("statusline 파일이 전혀 없으면 undefined 를 돌려준다", async () => {
    const dir = await makeDir({});
    expect(await resolveContextWindow(s1, "claude-fable-5-2", { dir, prefix })).toBeUndefined();
  });
});

describe("claude.typed (history.jsonl)", () => {
  const origDir = process.env.CLAUDE_CONFIG_DIR;
  const dirs: string[] = [];
  afterEach(async () => {
    if (origDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = origDir;
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });

  async function writeHistory(rows: unknown[]): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), "aw-claude-hist-"));
    dirs.push(dir);
    process.env.CLAUDE_CONFIG_DIR = dir;
    await writeFile(join(dir, "history.jsonl"), `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
  }

  test("/goal 같이 세션 로그에 남지 않는 슬래시 명령과 붙여넣기·셸 명령을 세션별로 읽는다", async () => {
    const s1 = "e75aca2c-974c-4822-8095-8092ed763ae2";
    const s2 = "38f553d5-ef85-4dfc-9e99-0ff0623f533f";
    await writeHistory([
      { display: "그냥 일반 지시", timestamp: 1000, project: "/repo", sessionId: s1 },
      { display: "/goal 짝 20개 채울때까지 진행해.", timestamp: 2000, project: "/repo", sessionId: s1 },
      { display: "/model", timestamp: 2500, project: "/repo", sessionId: s2 },
      { display: "! pwd", timestamp: 3000, project: "/repo", sessionId: s2 },
    ]);
    expect(await claude.typed!(s1, "/repo", {})).toEqual({
      command: { text: "/goal 짝 20개 채울때까지 진행해.", at: "2000" },
    });
    expect(await claude.typed!(s2, "/repo", {})).toEqual({
      command: { text: "!pwd", at: "3000" },
    });
  });

  test("pastedContents 로 접힌 슬래시 명령의 본문을 펼치고, 세션 ID 가 아직 없을 때는 cwd·paneSince 로 찾는다", async () => {
    await writeHistory([
      { display: "/goal 옛 명령", timestamp: 1000, project: "/repo", sessionId: "old-session" },
      {
        display: "/goal [Pasted text #1 +2 lines]",
        pastedContents: { "1": { id: 1, type: "text", content: "첫 줄\n둘째 줄" } },
        timestamp: 5000,
        project: "/repo",
        sessionId: "new-session",
      },
    ]);
    expect(await claude.typed!(undefined, "/repo", {}, 4000)).toEqual({
      command: { text: "/goal 첫 줄\n둘째 줄", at: "5000" },
    });
    expect(await claude.typed!(undefined, "/repo", {}, 6000)).toBeUndefined();
  });
});

describe("shouldUseTypedCommand", () => {
  test("세션 로그의 기존 명령보다 새 입력 기록 명령만 덮어쓰고 같은 실행의 출력은 유지한다", () => {
    const logAt = new Date(10_000).toISOString();
    expect(shouldUseTypedCommand(undefined, undefined, { text: "/goal 작업", at: "10000" })).toBe(true);
    expect(shouldUseTypedCommand("/context", logAt, { text: "/context", at: "9950" })).toBe(false);
    expect(shouldUseTypedCommand("/context", logAt, { text: "/context", at: "10500" })).toBe(false);
    expect(shouldUseTypedCommand("/context", logAt, { text: "/goal 끝까지 진행", at: "11000" })).toBe(true);
    expect(shouldUseTypedCommand("/context", logAt, { text: "/context", at: "16000" })).toBe(true);
  });
});

describe("Claude subagents 재활성화 및 resolve·discover 캐시", () => {
  const origDir = process.env.CLAUDE_CONFIG_DIR;
  const dirs: string[] = [];

  afterEach(async () => {
    resetClaudeDiscoverCacheForTest();
    if (origDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = origDir;
    while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
  });

  test("20초 이상 침묵해 비활성화된 기존 서브에이전트 파일에 append 되면 디렉터리 mtime 불변 상태에서도 5초 주기로 재감지한다", async () => {
    const dir = await mkdtemp(join(tmpdir(), "aw-claude-sub-resume-"));
    dirs.push(dir);
    const sessionLog = join(dir, "11111111-1111-1111-1111-111111111111.jsonl");
    const subDir = join(dir, "11111111-1111-1111-1111-111111111111", "subagents");
    await mkdir(subDir, { recursive: true });

    const recentDead = join(subDir, "agent-recent.jsonl");
    const ancientDead = join(subDir, "agent-ancient.jsonl");
    await writeFile(recentDead, "{}\n", "utf8");
    await writeFile(ancientDead, "{}\n", "utf8");

    const t0 = Date.now();
    // recentDead 는 30초 전(20초 초과·30분 이내), ancientDead 는 40분 전(30분 초과).
    const recentDate = new Date(t0 - 30_000);
    const ancientDate = new Date(t0 - 40 * 60_000);
    await utimes(recentDead, recentDate, recentDate);
    await utimes(ancientDead, ancientDate, ancientDate);

    const dirMtimeBefore = (await stat(subDir)).mtimeMs;
    expect(await countSubagents(sessionLog, t0)).toBe(0);

    // 기존 파일에 append — 디렉터리 mtimeMs 는 그대로지만 파일 mtimeMs 만 갱신된다.
    await appendFile(recentDead, '{"type":"assistant"}\n', "utf8");
    const resumedDate = new Date(t0 + 4_000);
    await utimes(recentDead, resumedDate, resumedDate);
    await appendFile(ancientDead, '{"type":"assistant"}\n', "utf8");
    await utimes(ancientDead, resumedDate, resumedDate);
    expect((await stat(subDir)).mtimeMs).toBe(dirMtimeBefore);

    // 5초 재확인 주기 전에는 재-stat 하지 않는다.
    expect(await countSubagents(sessionLog, t0 + 1_000)).toBe(0);
    // 5초 주기 도달 시 최근 30분 내 수정 이력이 있던 recentDead 만 재활성으로 감지하고, 30분 넘게 정지했던 ancientDead 는 건너뛴다.
    expect(await countSubagents(sessionLog, t0 + 5_000)).toBe(1);
  });

  test("claude.resolve 는 cwd slug 폴더를 최우선으로 찾고, 워크트리 등으로 어긋나면 전체 스캔으로 폴백한다", async () => {
    const cfg = await mkdtemp(join(tmpdir(), "aw-claude-resolve-"));
    dirs.push(cfg);
    process.env.CLAUDE_CONFIG_DIR = cfg;

    const cwd = "/home/sam/dev/my_repo.v1";
    const s1 = "aaaaaaaa-1111-2222-3333-444444444444";
    const s2 = "bbbbbbbb-1111-2222-3333-444444444444";
    const slugDir = join(cfg, "projects", claudeCwdSlug(cwd));
    const otherDir = join(cfg, "projects", "-home-sam-dev-other-worktree");
    await mkdir(slugDir, { recursive: true });
    await mkdir(otherDir, { recursive: true });
    const f1 = join(slugDir, `${s1}.jsonl`);
    const f2 = join(otherDir, `${s2}.jsonl`);
    await writeFile(f1, "{}\n", "utf8");
    await writeFile(f2, "{}\n", "utf8");

    expect(await claude.resolve(s1, cwd)).toBe(f1);
    expect(await claude.resolve(s2, cwd)).toBe(f2);
    expect(await claude.resolve(s1)).toBe(f1);
  });

  test("claude.discover 는 비활성 파일 전수 스캔을 생략하면서도 새 프로젝트·새 세션 파일은 즉시 감지한다", async () => {
    const cfg = await mkdtemp(join(tmpdir(), "aw-claude-discover-"));
    dirs.push(cfg);
    process.env.CLAUDE_CONFIG_DIR = cfg;

    const projA = join(cfg, "projects", "-tmp-proj-a");
    await mkdir(projA, { recursive: true });
    const oldId = "11111111-aaaa-bbbb-cccc-000000000001";
    const activeId = "22222222-aaaa-bbbb-cccc-000000000002";
    const newId = "33333333-aaaa-bbbb-cccc-000000000003";
    const oldFile = join(projA, `${oldId}.jsonl`);
    const activeFile = join(projA, `${activeId}.jsonl`);
    await writeFile(oldFile, "{}\n", "utf8");
    await writeFile(activeFile, "{}\n", "utf8");
    const past = new Date(Date.now() - 120_000);
    await utimes(oldFile, past, past);

    const since = Date.now() - 60_000;
    const first = await claude.discover!(since);
    expect(first.map((f) => f.sessionId)).toEqual([activeId]);

    // 같은 프로젝트 폴더에 새 세션 파일 추가 → 폴더 mtime 변경으로 0지연 감지.
    await Bun.sleep(15);
    await writeFile(join(projA, `${newId}.jsonl`), "{}\n", "utf8");
    const second = await claude.discover!(since);
    expect(second.map((f) => f.sessionId).sort()).toEqual([activeId, newId]);
  });

  test("claude.discover 는 30분 이상 침묵한 휴면 세션이 append 로 재개돼도 부모 디렉터리 mtime 불변 상태에서 25초 주기로 재감지한다", async () => {
    const cfg = await mkdtemp(join(tmpdir(), "aw-claude-dormant-"));
    dirs.push(cfg);
    process.env.CLAUDE_CONFIG_DIR = cfg;

    const projA = join(cfg, "projects", "-tmp-proj-dormant");
    await mkdir(projA, { recursive: true });
    const dormantId = "44444444-aaaa-bbbb-cccc-000000000004";
    const dormantFile = join(projA, `${dormantId}.jsonl`);
    await writeFile(dormantFile, "{}\n", "utf8");

    const t0 = Date.now();
    // 2시간 전 수정(30분 활성 창 밖, 30일 휴면 후보 안)
    const oldTime = new Date(t0 - 2 * 60 * 60_000);
    await utimes(dormantFile, oldTime, oldTime);

    const since = t0 - 30 * 60_000;
    const dirMtimeBefore = (await stat(projA)).mtimeMs;
    expect(await discoverClaude(since, t0)).toEqual([]);

    // 기존 파일에 append(부모 디렉터리 mtimeMs 불변)
    await appendFile(dormantFile, '{"type":"assistant"}\n', "utf8");
    const resumedTime = new Date(t0 + 5_000);
    await utimes(dormantFile, resumedTime, resumedTime);
    expect((await stat(projA)).mtimeMs).toBe(dirMtimeBefore);

    // 25초 주기 전에는 재-stat 하지 않고, 25초 주기 도달 시 즉시 재감지한다.
    expect(await discoverClaude(since, t0 + 10_000)).toEqual([]);
    const resumed = await discoverClaude(since, t0 + 25_000);
    expect(resumed.map((f) => f.sessionId)).toEqual([dormantId]);
  });

  test("유휴(idle:true) 세션에서 직전 활성 서브에이전트가 0이면 5초 동안 stat 을 생략하고, 작업 중이거나 활성 수가 1 이상이면 즉시 감지한다", async () => {
    const dir = await mkdtemp(join(tmpdir(), "aw-claude-sub-idle-"));
    dirs.push(dir);
    const idleSession = join(dir, "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.jsonl");
    const idleSubDir = join(dir, "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", "subagents");
    await mkdir(idleSubDir, { recursive: true });

    const t0 = Date.now();
    // 1) 유휴 세션에서 초기 조회(활성 0)
    expect(await countSubagents(idleSession, t0, { idle: true })).toBe(0);

    // 새 활성 서브에이전트 파일 추가
    await Bun.sleep(15);
    const liveFile = join(idleSubDir, "agent-live-1.jsonl");
    await writeFile(liveFile, "{}\n", "utf8");
    const liveDate = new Date(t0 + 1_000);
    await utimes(liveFile, liveDate, liveDate);

    // 2) 유휴 쿨다운(5초) 이내 재호출은 stat(dir) 을 생략해 0을 반환한다.
    expect(await countSubagents(idleSession, t0 + 1_000, { idle: true })).toBe(0);
    expect(await countSubagents(idleSession, t0 + 4_999, { idle: true })).toBe(0);

    // 3) 5초 경과 시에는 stat(dir) 을 다시 수행해 1을 정상 감지한다.
    expect(await countSubagents(idleSession, t0 + 5_000, { idle: true })).toBe(1);

    // 4) 활성 수(lastCount)가 1 이상일 때는 유휴 플래그여도 5초 대기 없이 즉시 두 번째 파일을 감지한다.
    await Bun.sleep(15);
    const liveFile2 = join(idleSubDir, "agent-live-2.jsonl");
    await writeFile(liveFile2, "{}\n", "utf8");
    const liveDate2 = new Date(t0 + 5_500);
    await utimes(liveFile2, liveDate2, liveDate2);
    expect(await countSubagents(idleSession, t0 + 5_500, { idle: true })).toBe(2);

    // 5) 작업 중(idle:false) 또는 opts 생략 시에는 직전 활성 수가 0이어도 5초 대기 없이 즉시 감지한다.
    const workSession = join(dir, "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.jsonl");
    const workSubDir = join(dir, "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", "subagents");
    await mkdir(workSubDir, { recursive: true });
    expect(await countSubagents(workSession, t0, { idle: true })).toBe(0);

    await Bun.sleep(15);
    const wFile1 = join(workSubDir, "agent-work-1.jsonl");
    await writeFile(wFile1, "{}\n", "utf8");
    await utimes(wFile1, liveDate, liveDate);
    expect(await countSubagents(workSession, t0 + 1_000, { idle: false })).toBe(1);

    const compatSession = join(dir, "cccccccc-cccc-cccc-cccc-cccccccccccc.jsonl");
    const compatSubDir = join(dir, "cccccccc-cccc-cccc-cccc-cccccccccccc", "subagents");
    await mkdir(compatSubDir, { recursive: true });
    expect(await countSubagents(compatSession, t0, { idle: true })).toBe(0);

    await Bun.sleep(15);
    const cFile1 = join(compatSubDir, "agent-compat-1.jsonl");
    await writeFile(cFile1, "{}\n", "utf8");
    await utimes(cFile1, liveDate, liveDate);
    // 기존 2인자 호출(opts 생략) 및 claude.subagents 1인자 호출 하위 호환 확인
    expect(await countSubagents(compatSession, t0 + 1_000)).toBe(1);
    expect(await claude.subagents!(compatSession)).toBeGreaterThanOrEqual(0);
  });
});

describe("claudeReader.slim 경량화 동치성 및 페이로드 제거", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
  });

  test("대용량 tool_result·toolUseResult·base64 이미지·thinking.signature·Write/Edit 본문을 제거하면서도 feed 결과는 100% 동치다", async () => {
    const hugeOutput = "OUT_".repeat(60_000);
    const hugeBase64 = "iVBORw0KGgo".repeat(20_000);
    const hugeSig = "SIG_".repeat(10_000);
    const hugeCode = "export const x = 1;\n".repeat(10_000);

    const rows: unknown[] = [
      {
        parentUuid: null,
        type: "attachment",
        isSidechain: false,
        timestamp: "2026-12-27T01:00:00.000Z",
        attachment: { type: "mcp_instructions_delta", addedNames: ["desk-look"], hugeExtra: hugeOutput },
      },
      {
        parentUuid: "0",
        type: "attachment",
        isSidechain: false,
        timestamp: "2026-12-27T01:00:01.000Z",
        attachment: { type: "hook_additional_context", content: hugeOutput },
      },
      {
        parentUuid: "1",
        type: "user",
        isSidechain: false,
        cwd: "/proj",
        timestamp: "2026-12-27T01:00:02.000Z",
        message: {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/png", data: hugeBase64 } },
            { type: "text", text: "디자인 문서 작성하고 MR !12 리뷰해 줘" },
          ],
        },
        toolUseResult: { raw: hugeOutput },
      },
      {
        parentUuid: "2",
        type: "assistant",
        isSidechain: false,
        cwd: "/proj",
        gitBranch: "feat/slim",
        effort: "high",
        version: "2.1.330",
        timestamp: "2026-12-27T01:00:05.000Z",
        message: {
          role: "assistant",
          model: "claude-opus-5-5",
          usage: { input_tokens: 1000, cache_read_input_tokens: 5000, cache_creation_input_tokens: 200, extra: hugeOutput },
          content: [
            { type: "thinking", thinking: "아주 긴 생각 ".repeat(2000), signature: hugeSig },
            { type: "tool_use", id: "t_write", name: "Write", input: { file_path: "/proj/docs/plan.md", content: hugeCode } },
            { type: "tool_use", id: "t_edit", name: "Edit", input: { file_path: "/proj/src/a.ts", old_string: hugeCode, new_string: hugeCode } },
            { type: "tool_use", id: "t_bash", name: "Bash", input: { command: "git fetch origin refs/merge-requests/12/head", description: "MR 받기", extra: hugeOutput } },
          ],
          stop_reason: "tool_use",
        },
      },
      {
        parentUuid: "3",
        type: "user",
        isSidechain: false,
        cwd: "/proj",
        timestamp: "2026-12-27T01:00:08.000Z",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "t_write", content: hugeOutput },
            { type: "tool_result", tool_use_id: "t_edit", is_error: true, content: hugeOutput },
            { type: "tool_result", tool_use_id: "t_bash", content: hugeOutput },
          ],
        },
        toolUseResult: { stdout: hugeOutput, stderr: hugeOutput },
      },
      {
        parentUuid: "4",
        type: "assistant",
        isSidechain: false,
        cwd: "/proj",
        timestamp: "2026-12-27T01:00:10.000Z",
        message: {
          role: "assistant",
          model: "claude-opus-5-5",
          content: [
            { type: "tool_use", id: "t_prev", name: PREVIEW_TOOL, input: { path: "docs/plan.md" } },
            { type: "tool_use", id: "t_rev", name: REVIEW_TOOL, input: { summary: "리뷰 결론", items: [{ stage: "review", status: "found", file: "a.ts", line: 1, reason: "이유" }] } },
          ],
          stop_reason: "tool_use",
        },
      },
      {
        parentUuid: "5",
        type: "user",
        isSidechain: false,
        cwd: "/proj",
        timestamp: "2026-12-27T01:00:11.000Z",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "t_prev", content: hugeOutput },
            { type: "tool_result", tool_use_id: "t_rev", content: hugeOutput },
          ],
        },
        toolUseResult: hugeOutput,
      },
      {
        parentUuid: "6",
        type: "progress",
        data: { huge: hugeOutput },
        timestamp: "2026-12-27T01:00:12.000Z",
      },
      {
        parentUuid: "7",
        type: "user",
        isSidechain: true,
        timestamp: "2026-12-27T01:00:13.000Z",
        message: { role: "user", content: "사이드체인 무시" },
      },
      {
        parentUuid: "8",
        type: "user",
        isMeta: true,
        timestamp: "2026-12-27T01:00:14.000Z",
        message: { role: "user", content: "메타 무시" },
      },
      {
        parentUuid: "9",
        type: "assistant",
        isSidechain: false,
        cwd: "/proj",
        timestamp: "2026-12-27T01:00:15.000Z",
        message: {
          role: "assistant",
          model: "claude-opus-5-5",
          content: [{ type: "text", text: "완료했습니다." }],
          stop_reason: "end_turn",
        },
      },
      {
        parentUuid: "10",
        type: "system",
        subtype: "compact_boundary",
        isSidechain: false,
        compactMetadata: { trigger: "manual", preTokens: 150000, postTokens: 18000 },
        timestamp: "2026-12-27T01:01:00.000Z",
      },
      {
        parentUuid: "11",
        type: "user",
        isSidechain: false,
        isCompactSummary: true,
        timestamp: "2026-12-27T01:01:01.000Z",
        message: { role: "user", content: "Summary:\n핵심 요약 내용" },
        toolUseResult: hugeOutput,
      },
      {
        parentUuid: "12",
        type: "attachment",
        isSidechain: false,
        timestamp: "2026-12-27T01:02:00.000Z",
        attachment: {
          type: "queued_command",
          origin: { kind: "human" },
          prompt: [
            { type: "image", source: { type: "base64", data: hugeBase64 } },
            { type: "text", text: "방금 리뷰 보고에서 아래 1건을 고쳐 줘." },
          ],
        },
      },
      { type: "ai-title", aiTitle: "경량화 테스트" },
      { type: "permission-mode", permissionMode: "plan" },
      { type: "repl-mode", replMode: true },
      { type: "queue-operation", operation: "enqueue", content: "줄 선 지시" },
    ];

    // 1) 개별 행에서 대용량 미사용 필드가 실제로 제거됐는지 확인
    const slimmed = rows.map((r) => claudeReader.slim!(r));
    const serialized = JSON.stringify(slimmed);
    expect(serialized).not.toContain("OUT_OUT_OUT_");
    expect(serialized).not.toContain("iVBORw0KGgo");
    expect(serialized).not.toContain("SIG_SIG_");
    expect(serialized).not.toContain("export const x = 1;");
    expect(serialized).not.toContain("toolUseResult");
    // 무관한 progress / sidechain / isMeta / hook_additional_context 행은 undefined 로 제외
    expect(slimmed[1]).toBeUndefined();
    expect(slimmed[7]).toBeUndefined();
    expect(slimmed[8]).toBeUndefined();
    expect(slimmed[9]).toBeUndefined();

    // 2) 행 단위 직접 feed 동치성(활동 ref 포함)
    const rawState = claudeReader.init();
    const slimState = claudeReader.init();
    rows.forEach((r, i) => {
      const pos = i * 100;
      claudeReader.feed(rawState, r, pos);
      const sr = slimmed[i];
      if (sr !== undefined) claudeReader.feed(slimState, sr, pos);
    });
    // beginRow 의 마지막 row.pos 는 무관한 끝 행이 없으므로 같거나 무시 — 주요 결과 전체를 비교한다.
    expect(slimState).toEqual(rawState);
    expect(slimState.recent.map((a) => refOf(a))).toEqual(rawState.recent.map((a) => refOf(a)));
    expect(slimState.review?.sent).toBe(true);
    expect(slimState.doc?.path).toBe("/proj/docs/plan.md");
    expect(slimState.mr?.id).toBe(12);
    expect(slimState.compaction).toBeDefined();

    // 3) FIRST_WINDOW(384KB) 를 넘는 실제 JSONL 파일로 TailedLog 창 확장 경로에서도 100% 동치 검증
    const dir = await mkdtemp(join(tmpdir(), "aw-claude-slim-tail-"));
    dirs.push(dir);
    const logPath = join(dir, "session.jsonl");
    const filler = Array.from({ length: 120 }, (_, i) =>
      JSON.stringify({
        parentUuid: `f${i}`,
        type: "progress",
        data: { pad: "P".repeat(4096) },
        timestamp: "2026-12-27T01:02:30.000Z",
      }),
    );
    const allLines = [...rows.map((r) => JSON.stringify(r)), ...filler];
    await writeFile(logPath, `${allLines.join("\n")}\n`, "utf8");

    const rawReader = { init: claudeReader.init, want: claudeReader.want, feed: claudeReader.feed, ready: claudeReader.ready };
    const tailRaw = new TailedLog(logPath, rawReader);
    const tailSlim = new TailedLog(logPath, claudeReader);
    expect(await tailRaw.refresh()).toBe(true);
    expect(await tailSlim.refresh()).toBe(true);
    expect(tailSlim.start).toBe(tailRaw.start);
    expect(tailSlim.loads).toBe(tailRaw.loads);
    // 마지막 progress 행들이 slim 에서 제외되면 row.pos 만 다를 수 있어 row 제외 비교 + 핵심 필드 동치 확인
    const { row: _r1, ...rawRest } = tailRaw.state;
    const { row: _r2, ...slimRest } = tailSlim.state;
    expect(slimRest).toEqual(rawRest);
    expect(tailSlim.state.recent.map((a) => refOf(a))).toEqual(tailRaw.state.recent.map((a) => refOf(a)));
  });
});
