import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { codexReader } from "./codex.ts";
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
