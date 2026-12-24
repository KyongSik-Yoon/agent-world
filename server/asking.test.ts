import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { agy } from "./adapters/agy.ts";
import { claude } from "./adapters/claude.ts";
import { AskingPanes } from "./asking.ts";
import { herdrSessionTag } from "./herdr.ts";
import { defaultModel, expireConfigCacheForTest, modelCatalog } from "./models.ts";
import { SeenStore } from "./seen.ts";

describe("AskingPanes 디렉터리·프로세스 캐시", () => {
  const dirs: string[] = [];
  const procs: Array<ReturnType<typeof Bun.spawn>> = [];
  /** 에이전트 노릇을 하는 sh 가 뒤에 띄운 cat. sh 만 죽이면 파이프를 여는 데서 멈춘 cat 이 고아로 남는다. */
  const readers: number[] = [];

  afterEach(async () => {
    while (readers.length > 0) {
      try {
        process.kill(readers.pop()!, "SIGKILL");
      } catch {
        // 이미 종료됨.
      }
    }
    while (procs.length > 0) {
      const p = procs.pop()!;
      try {
        p.kill("SIGKILL");
        await p.exited;
      } catch {
        // 이미 종료됨.
      }
    }
    while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
  });

  test("새 표식 파일 추가 시 지연 없이 즉시 감지하고 삭제 시 바로 제거한다", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-world-asking-"));
    dirs.push(dir);
    const waitingDir = join(dir, "waiting");
    await mkdir(waitingDir, { recursive: true });
    const fifo = join(dir, "answer");
    const mk = Bun.spawnSync(["mkfifo", fifo]);
    expect(mk.exitCode).toBe(0);

    // 실제 에이전트(HERDR_PANE_ID 보유) 아래에서 cat <fifo> 가 대기하는 구조를 재현한다.
    const socket = join(dir, "herdr.sock");
    const agent = Bun.spawn(["sh", "-c", 'cat "$1" >/dev/null & echo $!; wait', "_", fifo], {
      env: { ...process.env, HERDR_PANE_ID: "w1:p9" },
      stdout: "pipe",
      stderr: "ignore",
    });
    procs.push(agent);

    // sh 가 알려 주는 cat 의 pid 를 받는다 — 끝날 때 그것부터 끈다.
    const { value } = await agent.stdout.getReader().read();
    const reader = Number(new TextDecoder().decode(value).trim());
    expect(reader).toBeGreaterThan(0);
    readers.push(reader);
    // sh 가 cat 으로 바뀔(exec) 때까지 짧게 대기.
    await Bun.sleep(100);

    const asking = new AskingPanes(5_000, () => [waitingDir]);
    expect((await asking.check(socket)).size).toBe(0);

    // 새 표식 파일 작성 → 디렉터리 mtimeMs 변경으로 지연 없이 즉시 감지되어야 한다.
    const markerPath = join(waitingDir, "sess-1.json");
    await writeFile(
      markerPath,
      JSON.stringify({
        v: 1,
        kind: "plan",
        sessionId: "sess-1",
        since: Date.now(),
        pane: "w1:p9",
        socket,
        fifo,
        pid: agent.pid,
      }),
      "utf8",
    );

    const first = await asking.check(socket);
    expect(first.has("w1:p9")).toBe(true);
    expect(first.get("w1:p9")?.plan).toBe(true);

    // 변경 없는 연속 조회에서도 캐시로 동일 카드를 반환한다.
    const second = await asking.check(socket);
    expect(second.get("w1:p9")?.sessionId).toBe("sess-1");

    // 표식 파일 삭제 시 디렉터리 mtimeMs 가 바뀌어 즉시 제거된다.
    await rm(markerPath);
    const third = await asking.check(socket);
    expect(third.has("w1:p9")).toBe(false);
  });

  test("죽은 PID 나 다른 소켓의 무효 표식은 걸러낸다", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-world-asking-invalid-"));
    dirs.push(dir);
    const waitingDir = join(dir, "waiting");
    await mkdir(waitingDir, { recursive: true });
    const fifo = join(dir, "answer");
    Bun.spawnSync(["mkfifo", fifo]);
    const socket = join(dir, "herdr.sock");

    await writeFile(
      join(waitingDir, "dead.json"),
      JSON.stringify({
        v: 1,
        kind: "plan",
        sessionId: "dead-sess",
        since: Date.now(),
        pane: "w1:p1",
        socket,
        fifo,
        pid: 99999999,
      }),
      "utf8",
    );

    const asking = new AskingPanes(5_000, () => [waitingDir]);
    expect((await asking.check(socket)).size).toBe(0);
    // 무효 캐시 히트 경로 재호출도 안전하게 빈 결과를 돌려준다.
    expect((await asking.check(socket)).size).toBe(0);
  });

  test("일시 조건(FIFO 미생성·cat 미기동)은 5초 부정 캐시에 걸지 않아 조건이 복구되면 즉시 카드를 감지한다", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-world-asking-transient-"));
    dirs.push(dir);
    const waitingDir = join(dir, "waiting");
    await mkdir(waitingDir, { recursive: true });
    const fifo = join(dir, "answer");
    const socket = join(dir, "herdr.sock");

    // 1) 에이전트 프로세스는 살아 있지만 FIFO 도 없고 cat 도 아직 뜨지 않은 상태(유예 시간도 초과한 오래된 since).
    const triggerFile = join(dir, "start-cat");
    const agent = Bun.spawn(
      ["sh", "-c", 'while [ ! -f "$2" ]; do sleep 0.02; done; cat "$1" >/dev/null & echo $!; wait', "_", fifo, triggerFile],
      {
        env: { ...process.env, HERDR_PANE_ID: "w1:p5" },
        stdout: "pipe",
        stderr: "ignore",
      },
    );
    procs.push(agent);
    await Bun.sleep(60);

    await writeFile(
      join(waitingDir, "transient.json"),
      JSON.stringify({
        v: 1,
        kind: "plan",
        sessionId: "transient-sess",
        since: Date.now() - 20_000,
        pane: "w1:p5",
        socket,
        fifo,
        pid: agent.pid,
      }),
      "utf8",
    );

    const asking = new AskingPanes(5_000, () => [waitingDir]);
    // FIFO 미존재 시 빈 결과
    expect((await asking.check(socket)).size).toBe(0);

    // 2) FIFO 생성 직후(5초 이내) — 여전히 cat 은 없지만 isFifo=false 가 캐싱되지 않았으므로 readerAlive 검사까지 진행.
    expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
    expect((await asking.check(socket)).size).toBe(0);

    // 3) cat 기동 직후(5초 이내) — readerAlive=false 역시 5초 부정 캐시에 걸리지 않아 즉시 카드를 감지해야 한다.
    await writeFile(triggerFile, "go", "utf8");
    const { value } = await agent.stdout.getReader().read();
    const catPid = Number(new TextDecoder().decode(value).trim());
    expect(catPid).toBeGreaterThan(0);
    readers.push(catPid);
    await Bun.sleep(80);

    const recovered = await asking.check(socket);
    expect(recovered.has("w1:p5")).toBe(true);
    expect(recovered.get("w1:p5")?.sessionId).toBe("transient-sess");
  });
});

describe("Claude subagents 디렉터리·파일 캐시", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
  });

  test("활성·비활성 서브에이전트를 구분하고 새 파일 추가 시 지연 없이 즉시 감지한다", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-world-claude-sub-"));
    dirs.push(dir);
    const sessionLog = join(dir, "11111111-1111-1111-1111-111111111111.jsonl");
    const subDir = join(dir, "11111111-1111-1111-1111-111111111111", "subagents");
    await mkdir(subDir, { recursive: true });

    // 과거 완료된 비활성 파일(60초 전)
    const oldFile = join(subDir, "agent-old.jsonl");
    await writeFile(oldFile, "{}\n", "utf8");
    const oldDate = new Date(Date.now() - 60_000);
    await utimes(oldFile, oldDate, oldDate);

    expect(await claude.subagents!(sessionLog)).toBe(0);

    // 새 서브에이전트 파일 생성 → 디렉터리 mtimeMs 갱신으로 즉시 1 감지.
    await Bun.sleep(15);
    const liveFile = join(subDir, "agent-live.jsonl");
    await writeFile(liveFile, "{}\n", "utf8");
    expect(await claude.subagents!(sessionLog)).toBe(1);

    // 두 번째 새 파일 추가 → 즉시 2 감지.
    await Bun.sleep(15);
    const liveFile2 = join(subDir, "agent-live-2.jsonl");
    await writeFile(liveFile2, "{}\n", "utf8");
    expect(await claude.subagents!(sessionLog)).toBe(2);
  });
});

describe("AGY SQLite 핸들 재사용 및 typedFor 캐시", () => {
  const prevAgyHome = process.env.AGY_HOME;
  const dirs: string[] = [];

  afterEach(async () => {
    if (prevAgyHome === undefined) delete process.env.AGY_HOME;
    else process.env.AGY_HOME = prevAgyHome;
    while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
  });

  test("conversation_summaries.db 읽기 전용 핸들을 재사용하며 제목과 부모 대화를 정확히 읽는다", async () => {
    const agyHome = await mkdtemp(join(tmpdir(), "agent-world-agy-db-"));
    dirs.push(agyHome);
    process.env.AGY_HOME = agyHome;

    const dbPath = join(agyHome, "conversation_summaries.db");
    const parentId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const childId = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
    const db = new Database(dbPath);
    db.exec("create table conversation_summaries (conversation_id text primary key, title text, parent_conversation_id text)");
    db.query("insert into conversation_summaries values (?, ?, ?)").run(parentId, "부모 작업", null);
    db.query("insert into conversation_summaries values (?, ?, ?)").run(childId, "서브 작업", parentId);
    db.close();

    expect(await agy.title!(parentId)).toBe("부모 작업");
    expect(await agy.mainSession!(childId)).toBe(parentId);
    // 재조회 시 캐시 및 재사용 핸들 정상 동작 확인.
    expect(await agy.title!(childId)).toBe("서브 작업");
  });

  test("typedFor 가 history.jsonl 변경 없을 때 캐시를 쓰고 새 행이 추가되면 반영한다", async () => {
    const agyHome = await mkdtemp(join(tmpdir(), "agent-world-agy-typed-"));
    dirs.push(agyHome);
    process.env.AGY_HOME = agyHome;

    const sid = "cccccccc-cccc-cccc-cccc-cccccccccccc";
    const cwd = "/tmp/demo-repo";
    const historyPath = join(agyHome, "history.jsonl");
    const t1 = Date.now();
    await writeFile(
      historyPath,
      `${JSON.stringify({ display: "/compact", timestamp: t1, type: "slash_command", conversationId: sid, workspace: cwd })}\n`,
      "utf8",
    );

    const first = await agy.typed!(sid, cwd, {});
    expect(first?.command?.text).toBe("/compact");

    // 변경 없는 연속 조회에서도 동일 결과 반환.
    const second = await agy.typed!(sid, cwd, {});
    expect(second?.command?.text).toBe("/compact");

    // TYPED_RECHECK_MS(300ms) 이후 새 지시가 덧붙으면 즉시 반영된다.
    await Bun.sleep(320);
    const t2 = Date.now();
    await writeFile(
      historyPath,
      `${JSON.stringify({ display: "/compact", timestamp: t1, type: "slash_command", conversationId: sid, workspace: cwd })}\n` +
        `${JSON.stringify({ display: "다음 작업해 줘", timestamp: t2, conversationId: sid, workspace: cwd })}\n`,
      "utf8",
    );

    const third = await agy.typed!(sid, cwd, {});
    expect(third?.queued).toEqual(["다음 작업해 줘"]);
  });

  test("typedFor 가 같은 폴더의 다른 pane 이 대화 없이 친 첫 지시를 섞지 않는다", async () => {
    const agyHome = await mkdtemp(join(tmpdir(), "agent-world-agy-typed-"));
    dirs.push(agyHome);
    process.env.AGY_HOME = agyHome;

    const cwd = "/tmp/shared-repo";
    const a = "aaaaaaaa-0000-0000-0000-000000000000";
    const b = "bbbbbbbb-0000-0000-0000-000000000000";
    const now = Date.now();
    const tA = now - 12 * 60_000;
    const tB = now - 2 * 60_000;
    const tOld = now - 60_000;
    const iso = (t: number) => new Date(t).toISOString();
    const rows = [
      // 1.5.27+: 첫 지시가 id 없이 한 번, 새 대화의 id 로 한 번 더 적힌다.
      { display: "A 의 첫 지시", timestamp: tA, workspace: cwd },
      { display: "A 의 첫 지시", timestamp: tA, workspace: cwd, conversationId: a },
      { display: "B 의 첫 지시", timestamp: tB, workspace: cwd },
      { display: "B 의 첫 지시", timestamp: tB, workspace: cwd, conversationId: b },
      // 1.5.26 이하: 쌍둥이 없이 id 없는 행만 남는다.
      { display: "옛 판의 첫 지시", timestamp: tOld, workspace: cwd },
      { display: "/model", timestamp: tOld + 1, type: "slash_command", workspace: cwd },
    ];
    await writeFile(join(agyHome, "history.jsonl"), `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");

    // 방금 나타난 새 주민에게는 아무것도 붙지 않는다.
    expect(await agy.typed!(undefined, cwd, {}, now)).toBeUndefined();
    // 세션 없는 pane 이 그 전부터 있었으면 쌍둥이 없는 행만 그 pane 의 것이다.
    const early = await agy.typed!(undefined, cwd, {}, tOld - 1000);
    expect(early?.queued).toEqual(["옛 판의 첫 지시"]);
    expect(early?.command?.text).toBe("/model");
    // 세션이 있는 pane 은 자기 대화의 것만 본다 — 남의 첫 지시도, 자기 것 두 번도 없다.
    expect(await agy.typed!(a, cwd, { prompt: "A 의 첫 지시", at: iso(tA) }, 0)).toBeUndefined();
    expect((await agy.typed!(b, cwd, {}, 0))?.queued).toEqual(["B 의 첫 지시"]);
  });

  test("typedFor 는 /clear·/resume 이전의 줄 선 지시를 비우고 /clear 뒤 새 대화 지시만 남긴다", async () => {
    const agyHome = await mkdtemp(join(tmpdir(), "agent-world-agy-clear-"));
    dirs.push(agyHome);
    process.env.AGY_HOME = agyHome;

    const cwd = "/tmp/clear-repo";
    const s1 = "11111111-1111-1111-1111-111111111111";
    const s2 = "22222222-2222-2222-2222-222222222222";
    const now = Date.now();
    const t0 = now - 60_000;
    const historyPath = join(agyHome, "history.jsonl");
    const writeRows = (rows: unknown[]) => writeFile(historyPath, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");

    // 1) 직전 세션에 줄 선 지시가 있었더라도 /clear 를 실행하면 비워진다.
    await writeRows([
      { display: "이전 지시", timestamp: t0, workspace: cwd, conversationId: s1 },
      { display: "/clear", timestamp: t0 + 10_000, type: "slash_command", workspace: cwd, conversationId: s1 },
    ]);
    const cleared = await agy.typed!(s1, cwd, {}, 0);
    expect(cleared?.clearedAt).toBe(t0 + 10_000);
    expect(cleared?.queued).toBeUndefined();

    // 2) /clear 뒤 새 대화에서 이전 대화 마지막 지시와 같은 문구를 보내도 새 지시로 잡는다.
    await Bun.sleep(320);
    await writeRows([
      { display: "이전 지시", timestamp: t0, workspace: cwd, conversationId: s1 },
      { display: "/clear", timestamp: t0 + 10_000, type: "slash_command", workspace: cwd, conversationId: s1 },
      { display: "이전 지시", timestamp: t0 + 20_000, workspace: cwd, conversationId: s2 },
    ]);
    const afterNew = await agy.typed!(s1, cwd, { prompt: "이전 지시", at: new Date(t0).toISOString() }, 0);
    expect(afterNew?.queued).toEqual(["이전 지시"]);

    // 3) /resume 로 전환해도 전환 이전의 줄 선 지시는 비워진다.
    await Bun.sleep(320);
    await writeRows([
      { display: "남아 있던 지시", timestamp: t0, workspace: cwd, conversationId: s1 },
      { display: "/resume", timestamp: t0 + 10_000, type: "slash_command", workspace: cwd, conversationId: s1 },
    ]);
    const resumed = await agy.typed!(s1, cwd, {}, 0);
    expect(resumed?.queued).toBeUndefined();
  });
});

describe("models.ts JSON·Codex 모델 캐시 및 herdr·seen 최적화", () => {
  const prevCodex = process.env.CODEX_HOME;
  const prevClaude = process.env.CLAUDE_CONFIG_DIR;
  const prevHerdr = process.env.HERDR_SOCKET_PATH;
  const prevStateHome = process.env.XDG_STATE_HOME;
  const dirs: string[] = [];

  afterEach(async () => {
    if (prevCodex === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodex;
    if (prevClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevClaude;
    if (prevHerdr === undefined) delete process.env.HERDR_SOCKET_PATH;
    else process.env.HERDR_SOCKET_PATH = prevHerdr;
    if (prevStateHome === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevStateHome;
    while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
  });

  test("codexModels 가 models_cache.json 을 mtimeMs 로 캐싱하고 변경 시 갱신한다", async () => {
    const codexHome = await mkdtemp(join(tmpdir(), "agent-world-codex-models-"));
    dirs.push(codexHome);
    process.env.CODEX_HOME = codexHome;

    const cachePath = join(codexHome, "models_cache.json");
    await writeFile(
      cachePath,
      JSON.stringify({
        models: [
          {
            slug: "gpt-5.4",
            display_name: "GPT 5.4",
            visibility: "list",
            default_reasoning_level: "medium",
            supported_reasoning_levels: [{ effort: "high" }, { effort: "low" }],
          },
        ],
      }),
      "utf8",
    );

    const cat1 = await modelCatalog("codex");
    expect(cat1?.models.map((m) => m.id)).toEqual(["gpt-5.4"]);
    expect(cat1?.models[0]?.efforts).toEqual(["low", "high"]);

    // 같은 파일 재조회(캐시 히트)
    const cat2 = await modelCatalog("codex");
    expect(cat2?.models).toEqual(cat1?.models);

    // 파일 갱신 시 새 모델이 반영된다.
    await Bun.sleep(15);
    await writeFile(
      cachePath,
      JSON.stringify({
        models: [
          {
            slug: "gpt-5.5",
            display_name: "GPT 5.5",
            visibility: "list",
            supported_reasoning_levels: [{ effort: "medium" }],
          },
        ],
      }),
      "utf8",
    );
    const cat3 = await modelCatalog("codex");
    expect(cat3?.models.map((m) => m.id)).toEqual(["gpt-5.5"]);
  });

  test("claudeDefault 가 설정 파일 JSON 파싱 캐시를 활용하고 변경 시 다시 읽는다", async () => {
    const claudeDir = await mkdtemp(join(tmpdir(), "agent-world-claude-cfg-"));
    dirs.push(claudeDir);
    process.env.CLAUDE_CONFIG_DIR = claudeDir;

    const cfgPath = join(claudeDir, "settings.json");
    await writeFile(cfgPath, JSON.stringify({ model: "opus", effortLevel: "high" }), "utf8");

    expect(await defaultModel("claude")).toEqual({ model: "opus", effort: "high" });
    expect(await defaultModel("claude")).toEqual({ model: "opus", effort: "high" });

    await Bun.sleep(15);
    await writeFile(cfgPath, JSON.stringify({ model: "sonnet", effortLevel: "low" }), "utf8");
    // 2.5초 재확인 쿨다운 동안은 기존 캐시를 유지하고, 쿨다운 만료 시 새 설정을 즉시 읽는다.
    expect(await defaultModel("claude")).toEqual({ model: "opus", effort: "high" });
    expireConfigCacheForTest();
    expect(await defaultModel("claude")).toEqual({ model: "sonnet", effort: "low" });
  });

  test("herdrSessionTag 가 소켓별로 동일한 10자리 해시를 메모이제이션해 반환한다", () => {
    delete process.env.HERDR_SOCKET_PATH;
    expect(herdrSessionTag()).toBe("");

    process.env.HERDR_SOCKET_PATH = "/tmp/herdr-test/sessions/alpha/herdr.sock";
    const tagA1 = herdrSessionTag();
    const tagA2 = herdrSessionTag();
    expect(tagA1).toHaveLength(10);
    expect(tagA1).toBe(tagA2);

    process.env.HERDR_SOCKET_PATH = "/tmp/herdr-test/sessions/beta/herdr.sock";
    const tagB = herdrSessionTag();
    expect(tagB).toHaveLength(10);
    expect(tagB).not.toBe(tagA1);
  });

  test("SeenStore 는 저장 후 쿨다운 내 재호출과 check 동작을 일관되게 유지한다", async () => {
    const sockDir = await mkdtemp(join(tmpdir(), "agent-world-seen-"));
    dirs.push(sockDir);
    process.env.XDG_STATE_HOME = sockDir;
    process.env.HERDR_SOCKET_PATH = join(sockDir, "herdr.sock");

    const store = new SeenStore();
    await store.load();
    store.set("w1:p1", 42);
    expect(store.check("w1:p1", 42)).toBe(true);
    await store.load();
    expect(store.check("w1:p1", 42)).toBe(true);
    expect(store.check("w1:p1", 43)).toBe(false);
    // 비동기 저장이 임시 디렉터리 삭제 전에 마무리되도록 대기한다.
    await store.load();
  });
});
