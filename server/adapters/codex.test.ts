import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { codex, codexReader, resetCodexDiscoverCacheForTest } from "./codex.ts";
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
});
