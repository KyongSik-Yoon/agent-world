import { afterEach, describe, expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { codex, codexReader, discoverCodex, resetCodexDiscoverCacheForTest } from "./codex.ts";
import { activityText, refOf } from "../summary.ts";
import { TailedLog } from "../tail.ts";

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

describe("codexReader 컴팩션", () => {
  test("compacted 행의 요약 message 는 활동 원문에만 싣고 마지막 응답은 요약 전의 것으로 둔다", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-world-codex-"));
    dirs.push(dir);
    const path = join(dir, "rollout.jsonl");
    const summary = "요약 내용\n- 완료 항목";
    const rows = [
      { timestamp: "2026-12-10T01:00:00Z", type: "turn_context", payload: { model: "gpt-5.6" } },
      {
        timestamp: "2026-12-10T01:00:05Z",
        type: "response_item",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "이전 응답" }] },
      },
      { timestamp: "2026-12-10T01:01:00Z", type: "compacted", payload: { message: summary } },
    ];
    await writeFile(path, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");

    const tail = new TailedLog(path, codexReader);
    await tail.refresh();
    const s = tail.state;

    expect(s.compacted).toBe(true);
    expect(s.lastReply).toBe("이전 응답");
    const act = s.recent.at(-1)!;
    expect(act.kind).toBe("compact");
    const ref = refOf(act);
    expect(ref).toBeDefined();
    expect(await activityText(path, codexReader, ref!, act.at)).toBe(summary);
  });

  test("compacted 행의 message 가 비어 있으면 이전 응답을 유지하고 활동 줄만 세운 뒤 새 응답에서 compacted 를 푼다", () => {
    const s = codexReader.init();
    codexReader.feed(
      s,
      {
        timestamp: "2026-12-10T01:00:05Z",
        type: "response_item",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "이전 응답" }] },
      },
      0,
    );
    codexReader.feed(s, { timestamp: "2026-12-10T01:01:00Z", type: "compacted", payload: { message: "" } }, 1);
    expect(s.compacted).toBe(true);
    expect(s.lastReply).toBe("이전 응답");
    expect(s.recent.at(-1)).toMatchObject({ kind: "compact", text: "" });

    codexReader.feed(s, { timestamp: "2026-12-10T01:02:00Z", type: "event_msg", payload: { type: "task_started" } }, 2);
    expect(s.compacted).toBe(false);
  });
});

describe("codex.discover 캐시 및 홈 경로 격리", () => {
  const prevHome = process.env.CODEX_HOME;

  afterEach(() => {
    resetCodexDiscoverCacheForTest();
    if (prevHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevHome;
  });

  test("최근 날짜 폴더의 새 rollout 파일을 디렉터리 mtime 변경으로 즉시 감지하고 CODEX_HOME 전환 시 캐시를 분리한다", async () => {
    const homeA = await mkdtemp(join(tmpdir(), "agent-world-codex-a-"));
    const homeB = await mkdtemp(join(tmpdir(), "agent-world-codex-b-"));
    dirs.push(homeA, homeB);

    const dayA = join(homeA, "sessions", "2026", "12", "23");
    const dayB = join(homeB, "sessions", "2026", "12", "23");
    await mkdir(dayA, { recursive: true });
    await mkdir(dayB, { recursive: true });

    const sOld = "11111111-1111-1111-1111-111111111111";
    const sLive = "22222222-2222-2222-2222-222222222222";
    const sNew = "33333333-3333-3333-3333-333333333333";
    const sOtherHome = "44444444-4444-4444-4444-444444444444";

    const oldFile = join(dayA, `rollout-2026-12-23T00-00-00-${sOld}.jsonl`);
    await writeFile(oldFile, "{}\n", "utf8");
    const past = new Date(Date.now() - 120_000);
    await utimes(oldFile, past, past);
    await writeFile(join(dayA, `rollout-2026-12-23T01-00-00-${sLive}.jsonl`), "{}\n", "utf8");
    await writeFile(join(dayB, `rollout-2026-12-23T01-00-00-${sOtherHome}.jsonl`), "{}\n", "utf8");

    const since = Date.now() - 60_000;
    process.env.CODEX_HOME = homeA;
    expect((await codex.discover!(since)).map((f) => f.sessionId)).toEqual([sLive]);

    await Bun.sleep(15);
    await writeFile(join(dayA, `rollout-2026-12-23T02-00-00-${sNew}.jsonl`), "{}\n", "utf8");
    expect((await codex.discover!(since)).map((f) => f.sessionId).sort()).toEqual([sLive, sNew]);

    // CODEX_HOME 이 바뀌면 캐시가 오염되지 않고 새 홈의 세션만 반환한다.
    process.env.CODEX_HOME = homeB;
    expect((await codex.discover!(since)).map((f) => f.sessionId)).toEqual([sOtherHome]);
  });

  test("30분 이상 침묵한 최근·과거 날짜 폴더의 rollout 파일이 append 로 재개돼도 25초 주기로 재감지한다", async () => {
    const home = await mkdtemp(join(tmpdir(), "agent-world-codex-dormant-"));
    dirs.push(home);
    process.env.CODEX_HOME = home;

    const dRecent1 = join(home, "sessions", "2026", "12", "23");
    const dRecent2 = join(home, "sessions", "2026", "12", "22");
    const dOld = join(home, "sessions", "2026", "12", "18");
    await mkdir(dRecent1, { recursive: true });
    await mkdir(dRecent2, { recursive: true });
    await mkdir(dOld, { recursive: true });

    const sRecentDormant = "55555555-5555-5555-5555-555555555555";
    const sOldDormant = "66666666-6666-6666-6666-666666666666";
    const fRecent = join(dRecent1, `rollout-2026-12-23T00-00-00-${sRecentDormant}.jsonl`);
    const fOld = join(dOld, `rollout-2026-12-18T00-00-00-${sOldDormant}.jsonl`);
    await writeFile(fRecent, "{}\n", "utf8");
    await writeFile(fOld, "{}\n", "utf8");

    const t0 = Date.now();
    const past = new Date(t0 - 2 * 60 * 60_000);
    await utimes(fRecent, past, past);
    await utimes(fOld, past, past);

    const since = t0 - 30 * 60_000;
    const mRecentBefore = (await stat(dRecent1)).mtimeMs;
    const mOldBefore = (await stat(dOld)).mtimeMs;
    expect(await discoverCodex(since, t0)).toEqual([]);

    // 두 휴면 파일 모두 append(부모 디렉터리 mtime 불변)
    await appendFile(fRecent, '{"type":"event_msg"}\n', "utf8");
    await appendFile(fOld, '{"type":"event_msg"}\n', "utf8");
    const resumedTime = new Date(t0 + 5_000);
    await utimes(fRecent, resumedTime, resumedTime);
    await utimes(fOld, resumedTime, resumedTime);
    expect((await stat(dRecent1)).mtimeMs).toBe(mRecentBefore);
    expect((await stat(dOld)).mtimeMs).toBe(mOldBefore);

    // 25초 주기 전에는 미감지, 25초 도달 시 최근/과거 날짜 폴더 모두 재감지한다.
    expect(await discoverCodex(since, t0 + 10_000)).toEqual([]);
    expect((await discoverCodex(since, t0 + 25_000)).map((f) => f.sessionId).sort()).toEqual([sRecentDormant, sOldDormant]);
  });

  test("자정 경과로 recentDirs 에서 밀려난 날짜 폴더의 활성 세션이 oldActive 로 이관돼 유실되지 않는다", async () => {
    const home = await mkdtemp(join(tmpdir(), "agent-world-codex-midnight-"));
    dirs.push(home);
    process.env.CODEX_HOME = home;

    const day22 = join(home, "sessions", "2026", "12", "22");
    const day23 = join(home, "sessions", "2026", "12", "23");
    await mkdir(day22, { recursive: true });
    await mkdir(day23, { recursive: true });

    const sDay22 = "77777777-7777-7777-7777-777777777777";
    const sDay23 = "88888888-8888-8888-8888-888888888888";
    const sDay24 = "99999999-9999-9999-9999-999999999999";

    const f22 = join(day22, `rollout-2026-12-22T23-50-00-${sDay22}.jsonl`);
    const f23 = join(day23, `rollout-2026-12-23T23-55-00-${sDay23}.jsonl`);
    await writeFile(f22, "{}\n", "utf8");
    await writeFile(f23, "{}\n", "utf8");

    const t0 = Date.now();
    const since = t0 - 30 * 60_000;
    expect((await discoverCodex(since, t0)).map((f) => f.sessionId).sort()).toEqual([sDay22, sDay23]);

    // 자정이 지나 새 날짜 폴더(2026/12/24)가 생기면 day22 는 RECENT_DAYS(2) 밖으로 밀려난다.
    // 전체 재스캔(5분) 전이라도 day22 의 진행 중 활성 세션이 oldActive 로 이관돼 계속 감지되어야 한다.
    const day24 = join(home, "sessions", "2026", "12", "24");
    await mkdir(day24, { recursive: true });
    const f24 = join(day24, `rollout-2026-12-24T00-00-05-${sDay24}.jsonl`);
    await writeFile(f24, "{}\n", "utf8");

    const afterMidnight = await discoverCodex(since, t0 + 10_000);
    expect(afterMidnight.map((f) => f.sessionId).sort()).toEqual([sDay22, sDay23, sDay24]);
  });
});
