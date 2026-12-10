import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { agyReader } from "./agy.ts";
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
});
