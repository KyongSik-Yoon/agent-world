import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { agy } from "./adapters/agy.ts";
import { claude } from "./adapters/claude.ts";
import { codex } from "./adapters/codex.ts";
import { sakana } from "./adapters/sakana.ts";
import { MAX_FULL_REPLY_CHARS, MAX_REPLY_CHARS, readFullReply } from "./summary.ts";
import { TailedLog } from "./tail.ts";

const dir = mkdtempSync(join(tmpdir(), "aw-full-reply-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function writeJsonl(name: string, rows: unknown[]): string {
  const path = join(dir, name);
  writeFileSync(path, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  return path;
}

describe("lastReply truncation and readFullReply", () => {
  test("short reply (<= MAX_REPLY_CHARS) is not marked truncated", async () => {
    const exact = "a".repeat(MAX_REPLY_CHARS);
    const path = writeJsonl("claude-short.jsonl", [
      {
        uuid: "a1",
        type: "assistant",
        timestamp: "2026-12-17T08:00:00Z",
        message: { role: "assistant", content: [{ type: "text", text: exact }], stop_reason: "end_turn" },
      },
    ]);
    const tail = new TailedLog(path, claude.reader);
    await tail.refresh();
    expect(tail.state.lastReply).toBe(exact);
    expect(tail.state.lastReplyTruncated).toBeUndefined();
    expect(tail.state.lastReplyPositions?.length).toBe(1);
  });

  test("long Claude reply (> 8,000 chars) is clipped in snapshot and restored in full via readFullReply", async () => {
    const head = "가".repeat(MAX_REPLY_CHARS + 500);
    const tailText = "\n\n마지막 참고 파일: `server/summary.ts`";
    const full = `${head}${tailText}`;
    const path = writeJsonl("claude-long.jsonl", [
      {
        uuid: "u1",
        type: "user",
        timestamp: "2026-12-17T08:00:00Z",
        message: { role: "user", content: "분석해 줘" },
      },
      {
        uuid: "a2",
        type: "assistant",
        timestamp: "2026-12-17T08:00:05Z",
        message: { role: "assistant", content: [{ type: "text", text: full }], stop_reason: "end_turn" },
      },
    ]);
    const tail = new TailedLog(path, claude.reader);
    await tail.refresh();
    expect(tail.state.lastReply?.length).toBe(MAX_REPLY_CHARS);
    expect(tail.state.lastReply?.endsWith("…")).toBe(true);
    expect(tail.state.lastReplyTruncated).toBe(true);
    expect(tail.state.lastReplyPositions?.length).toBe(1);

    const restored = await readFullReply(path, claude.reader, tail.state.lastReplyPositions!);
    expect(restored).toEqual({ text: full, truncated: false });
  });

  test("AGY multi-row bookkeeping reply restores combined full text across all rows", async () => {
    const part1 = "A".repeat(6000);
    const part2 = "B".repeat(4000) + "\n끝부분 `web/detail.ts`";
    const path = writeJsonl("agy-multi.jsonl", [
      {
        type: "USER_INPUT",
        created_at: "2026-12-17T08:00:00Z",
        content: "길게 답해 줘",
      },
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-17T08:00:02Z",
        content: part1,
        tool_calls: [{ name: "update_steps", args: "{}" }],
      },
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-17T08:00:04Z",
        content: part2,
        tool_calls: [],
      },
    ]);
    const tail = new TailedLog(path, agy.reader);
    await tail.refresh();
    expect(tail.state.lastReply?.length).toBe(MAX_REPLY_CHARS);
    expect(tail.state.lastReplyTruncated).toBe(true);
    expect(tail.state.lastReplyPositions?.length).toBe(2);

    const restored = await readFullReply(path, agy.reader, tail.state.lastReplyPositions!);
    expect(restored).toEqual({ text: `${part1}\n\n${part2}`, truncated: false });
  });

  test("Codex and Sakana long replies restore in full via readFullReply", async () => {
    const longCodex = "C".repeat(MAX_REPLY_CHARS + 1200);
    const codexPath = writeJsonl("codex-long.jsonl", [
      {
        type: "event_msg",
        timestamp: "2026-12-17T08:00:01Z",
        payload: { type: "agent_message", message: longCodex },
      },
    ]);
    const codexTail = new TailedLog(codexPath, codex.reader);
    await codexTail.refresh();
    expect(codexTail.state.lastReplyTruncated).toBe(true);
    expect(await readFullReply(codexPath, codex.reader, codexTail.state.lastReplyPositions!)).toEqual({
      text: longCodex,
      truncated: false,
    });

    const longSakana = "S".repeat(MAX_REPLY_CHARS + 1200);
    const sakanaPath = writeJsonl("sakana-long.jsonl", [
      {
        type: "message",
        timestamp: "2026-12-17T08:00:01Z",
        role: "assistant",
        content: longSakana,
      },
    ]);
    const sakanaTail = new TailedLog(sakanaPath, sakana.reader);
    await sakanaTail.refresh();
    expect(sakanaTail.state.lastReplyTruncated).toBe(true);
    expect(await readFullReply(sakanaPath, sakana.reader, sakanaTail.state.lastReplyPositions!)).toEqual({
      text: longSakana,
      truncated: false,
    });
  });

  test("ultra-long reply (> MAX_FULL_REPLY_CHARS) is capped at 128K and reports truncated=true", async () => {
    const huge = "X".repeat(MAX_FULL_REPLY_CHARS + 2000);
    const path = writeJsonl("claude-huge.jsonl", [
      {
        uuid: "a3",
        type: "assistant",
        timestamp: "2026-12-17T08:00:05Z",
        message: { role: "assistant", content: [{ type: "text", text: huge }], stop_reason: "end_turn" },
      },
    ]);
    const tail = new TailedLog(path, claude.reader);
    await tail.refresh();
    expect(tail.state.lastReplyTruncated).toBe(true);

    const restored = await readFullReply(path, claude.reader, tail.state.lastReplyPositions!);
    expect(restored?.truncated).toBe(true);
    expect(restored?.text.length).toBe(MAX_FULL_REPLY_CHARS);
    expect(restored?.text.endsWith("…")).toBe(true);
  });

  test("GET /api/reply-text does not collide with controlRoutes POST /api/reply", async () => {
    const indexSrc = await Bun.file(join(import.meta.dir, "index.ts")).text();
    const controlSrc = await Bun.file(join(import.meta.dir, "control.ts")).text();
    expect(indexSrc).toContain('"/api/reply-text":');
    expect(indexSrc).not.toContain('"/api/reply":');
    expect(controlSrc).toContain('"/api/reply":');
  });
});
