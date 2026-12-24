import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { findSakanaSession, sakana, sakanaReader, stripSakanaPragmas } from "./sakana.ts";
import { findSakanaDoc, sakanaDocOfCall } from "../doc.ts";
import { activityText, refOf } from "../summary.ts";
import { TailedLog } from "../tail.ts";

const dirs: string[] = [];
const prevHome = process.env.SAKANA_HOME;

afterEach(async () => {
  if (prevHome === undefined) delete process.env.SAKANA_HOME;
  else process.env.SAKANA_HOME = prevHome;
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

describe("sakanaReader", () => {
  test("사용자·도구 호출·에러·최종 응답·토큰·세션 제목을 요약한다", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-world-sakana-"));
    dirs.push(dir);
    const path = join(dir, "session.jsonl");
    const bigSystemPrompt = "x".repeat(5000);
    const rows = [
      { type: "message", ts: 1797394813231, role: "system", content: "You are SakanaCode." },
      { type: "message", ts: 1797394827999, role: "user", content: "테스트를 돌려 줘" },
      {
        type: "middleware",
        ts: 1797394828044,
        point: "model.before_call",
        applied: [{ module_id: "@std/base-system-prompt", action: "model.system.replace", after: bigSystemPrompt }],
      },
      {
        type: "message",
        ts: 1797394833176,
        role: "assistant",
        tool_calls: [{ id: "call-1", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: "bun test" }) } }],
      },
      { type: "message", ts: 1797394833289, role: "tool", tool_call_id: "call-1", exit_code: 1, content: "exit code 1\nfailed" },
      { type: "message", ts: 1797394856989, role: "assistant", content: "테스트 1건이 실패했습니다." },
      {
        type: "middleware",
        ts: 1797394856993,
        point: "turn.end",
        applied: [{ module_id: "@std/session-title", action: "session.title.set", after: "테스트 실패 원인 확인" }],
      },
      { type: "token_usage", ts: 1797394856994, context_tokens: 27649, context_window: 1000000 },
    ];
    await writeFile(path, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");

    expect(sakanaReader.want!(JSON.stringify(rows[2]))).toBe(false);
    expect(sakanaReader.want!(JSON.stringify(rows[6]))).toBe(true);

    const tail = new TailedLog(path, sakanaReader);
    await tail.refresh();
    const s = tail.state;

    expect(s.sawAssistant).toBe(true);
    expect(s.turnOpen).toBe(false);
    expect(s.open.size).toBe(0);
    expect(s.lastPrompt).toBe("테스트를 돌려 줘");
    expect(s.lastReply).toBe("테스트 1건이 실패했습니다.");
    expect(s.title).toBe("테스트 실패 원인 확인");
    expect(s.contextTokens).toBe(27649);
    expect(s.contextWindow).toBe(1000000);

    const toolAct = s.recent.find((a) => a.kind === "tool");
    expect(toolAct).toMatchObject({ kind: "tool", name: "bash", error: true });
    const ref = refOf(toolAct!);
    expect(ref).toBeDefined();
    expect(await activityText(path, sakanaReader, ref!, toolAct!.at)).toContain("bun test");
  });

  test("sessions.db 로 resolve·discover·제목·모델·수준을 읽는다", async () => {
    const home = await mkdtemp(join(tmpdir(), "agent-world-sakana-home-"));
    const project = await mkdtemp(join(tmpdir(), "agent-world-sakana-proj-"));
    dirs.push(home, project);
    process.env.SAKANA_HOME = home;

    const sessionId = "1797394813221-1db43bff";
    const sessionsDir = join(project, ".sakana", "sessions");
    await mkdir(sessionsDir, { recursive: true });
    const logFile = join(sessionsDir, `${sessionId}.jsonl`);
    await writeFile(logFile, `${JSON.stringify({ type: "message", ts: Date.now(), role: "assistant", content: "완료" })}\n`, "utf8");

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
    const now = Date.now();
    db.query("INSERT INTO sessions (id, project, title, name, model, reasoning_effort, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      sessionId,
      project,
      "첫 질문",
      "Sakana 지원 작업",
      "fugu-max",
      "xhigh",
      now,
    );
    db.close();

    expect(sakana.matches("sakana")).toBe(true);
    expect(sakana.matches("sakanacode")).toBe(true);
    expect(sakana.matches("codex")).toBe(false);
    expect(await sakana.resolve(sessionId)).toBe(logFile);
    expect(await sakana.title!(sessionId)).toBe("Sakana 지원 작업");
    expect(await sakana.sessionModel!(sessionId)).toBe("fugu-max");
    expect(await sakana.sessionEffort!(sessionId)).toBe("xhigh");

    const found = await sakana.discover!(now - 60_000);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ sessionId, path: logFile, cwd: project });

    // findSakanaSession: 프로젝트·시각 필터와 exclude 중복 배정 방지를 확인한다.
    expect(await findSakanaSession(project, now - 5_000)).toBe(sessionId);
    expect(await findSakanaSession(project, now + 5_000)).toBeUndefined();
    expect(await findSakanaSession(project, now - 5_000, new Set([sessionId]))).toBeUndefined();
  });

  test("응답에 포함된 Sakana 숨김 pragma 주석(<!--pragma[...]-->)을 걷어낸다", () => {
    const raw = [
      "안녕하세요! 작업 공간에서 대기 중입니다.",
      "",
      '<!--pragma[@std/session-title] {"title":"새 세션 시작"}-->',
    ].join("\n");
    expect(stripSakanaPragmas(raw)).toBe("안녕하세요! 작업 공간에서 대기 중입니다.");

    const s = sakanaReader.init();
    sakanaReader.feed(s, { type: "message", ts: 1700000000000, role: "assistant", content: raw }, 0);
    expect(s.lastReply).toBe("안녕하세요! 작업 공간에서 대기 중입니다.");
    expect(s.recent.at(-1)?.text).toBe("안녕하세요! 작업 공간에서 대기 중입니다.");
  });

  test("apply_patch·write_file 로 작성·수정한 마크다운 문서를 s.doc 에 기록하고 실패 호출과 내부 경로는 무시한다", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-world-sakana-doc-"));
    dirs.push(dir);
    const path = join(dir, "session.jsonl");
    const rows = [
      {
        type: "message",
        ts: 1797481490864,
        role: "assistant",
        tool_calls: [
          {
            id: "call-add",
            type: "function",
            function: {
              name: "apply_patch",
              arguments: JSON.stringify({
                input: "*** Begin Patch\n*** Add File: /tmp/proj/docs/plans/2026-12-17-plan.md\n+# 계획\n*** End Patch",
              }),
            },
          },
        ],
      },
      { type: "message", ts: 1797481490883, role: "tool", tool_call_id: "call-add", exit_code: 0, content: "Success." },
      {
        type: "message",
        ts: 1797481500000,
        role: "assistant",
        tool_calls: [
          {
            id: "call-fail",
            type: "function",
            function: {
              name: "apply_patch",
              arguments: JSON.stringify({
                input: "*** Begin Patch\n*** Update File: docs/plans/failed.md\n@@\n+x\n*** End Patch",
              }),
            },
          },
        ],
      },
      { type: "message", ts: 1797481500020, role: "tool", tool_call_id: "call-fail", exit_code: 1, content: "patch failed" },
      {
        type: "message",
        ts: 1797481510000,
        role: "assistant",
        tool_calls: [
          {
            id: "call-priv",
            type: "function",
            function: {
              name: "write_file",
              arguments: JSON.stringify({ path: ".sakana/skills/foo/SKILL.md", content: "# skill" }),
            },
          },
        ],
      },
      { type: "message", ts: 1797481510010, role: "tool", tool_call_id: "call-priv", exit_code: 0, content: "ok" },
    ];
    await writeFile(path, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");

    const tail = new TailedLog(path, sakanaReader);
    await tail.refresh();
    expect(tail.state.doc).toEqual({
      path: "/tmp/proj/docs/plans/2026-12-17-plan.md",
      at: new Date(1797481490864).toISOString(),
      shown: true,
    });

    const size = Buffer.byteLength(`${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
    expect(await findSakanaDoc(path, size)).toEqual({
      path: "/tmp/proj/docs/plans/2026-12-17-plan.md",
      at: new Date(1797481490864).toISOString(),
      shown: true,
    });

    expect(
      sakanaDocOfCall("apply_patch", { input: "*** Begin Patch\n*** Update File: docs/plans/a.md\n*** Move to: docs/plans/b.md\n*** Delete File: docs/plans/c.md\n*** End Patch" }, "2026-12-17T00:00:00.000Z"),
    ).toEqual({ path: "docs/plans/b.md", at: "2026-12-17T00:00:00.000Z", shown: true });
  });

  test("sessions.db 일시 오류(undefined)는 30초가 아닌 2초(MISSING_TTL_MS)만 캐시하고 복구 후 즉시 읽는다", async () => {
    const home = await mkdtemp(join(tmpdir(), "agent-world-sakana-errttl-"));
    const project = await mkdtemp(join(tmpdir(), "agent-world-sakana-errproj-"));
    dirs.push(home, project);
    process.env.SAKANA_HOME = home;

    const sessionId = "1797394999999-deadbeef";
    const sessionsDir = join(project, ".sakana", "sessions");
    await mkdir(sessionsDir, { recursive: true });
    const logFile = join(sessionsDir, `${sessionId}.jsonl`);
    await writeFile(logFile, `${JSON.stringify({ type: "message", ts: Date.now(), role: "assistant", content: "ok" })}\n`, "utf8");

    const origNow = Date.now;
    let fakeNow = 1_800_000_000_000;
    Date.now = () => fakeNow;
    try {
      // 1) sessions.db 가 아직 없어 DB 열기 오류(row === undefined)가 발생한다.
      expect(await sakana.resolve(sessionId)).toBeNull();
      expect(await sakana.title!(sessionId)).toBeUndefined();

      // 2) 직후 sessions.db 가 정상 생성된다.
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
        "복구된 세션",
        "복구 이름",
        "fugu-max",
        "high",
        fakeNow,
      );
      db.close();

      // 3) 1초 경과(< MISSING_TTL_MS 2초)에서는 짧은 캐시가 유지되지만,
      fakeNow += 1_000;
      expect(await sakana.title!(sessionId)).toBeUndefined();

      // 4) 2.5초 경과(>= 2초, << 30초 ROW_TTL_MS)에서는 캐시가 만료돼 DB 를 다시 읽고 즉시 복구된다.
      fakeNow += 1_500;
      expect(await sakana.resolve(sessionId)).toBe(logFile);
      expect(await sakana.title!(sessionId)).toBe("복구 이름");
      expect(await sakana.sessionModel!(sessionId)).toBe("fugu-max");

      // 5) 정상 행이 캐시된 뒤에는 5초 경과(< 30초 ROW_TTL_MS) 동안 캐시를 유지한다.
      const db2 = new Database(join(home, "sessions.db"));
      db2.query("UPDATE sessions SET name = ? WHERE id = ?").run("변경된 이름", sessionId);
      db2.close();
      fakeNow += 5_000;
      expect(await sakana.title!(sessionId)).toBe("복구 이름");
    } finally {
      Date.now = origNow;
    }
  });

  test("빈 sessions.db 로 db.query 예외가 반복되어도 파일 디스크립터가 누수되지 않는다", async () => {
    const home = await mkdtemp(join(tmpdir(), "agent-world-sakana-fd-"));
    dirs.push(home);
    process.env.SAKANA_HOME = home;
    await writeFile(join(home, "sessions.db"), "");

    const origNow = Date.now;
    let fakeNow = 1_850_000_000_000;
    Date.now = () => fakeNow;
    try {
      const before = process.platform === "linux" ? (await readdir("/proc/self/fd")).length : 0;
      for (let i = 0; i < 20; i += 1) {
        fakeNow += 3_000;
        expect(await sakana.title!(`missing-${i}`)).toBeUndefined();
      }
      if (process.platform === "linux") {
        const after = (await readdir("/proc/self/fd")).length;
        expect(after - before).toBeLessThan(4);
      }
    } finally {
      Date.now = origNow;
    }
  });
});
