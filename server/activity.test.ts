import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { emptyActivityFilter, matchesActivityFilter, toolCategory } from "../shared/activity.ts";
import type { Activity } from "../shared/types.ts";
import { claudeReader } from "./adapters/claude.ts";
import { activityText, beginRow, emptySummary, findActivityText, oneLine, pushActivity, readActivitiesBefore, type LogSummary } from "./summary.ts";
import type { LogReader } from "./tail.ts";

interface FakeRow {
  kind: Activity["kind"];
  name?: string;
  text: string;
  at: string;
  error?: boolean;
}

const fakeReader: LogReader<LogSummary> = {
  init: emptySummary,
  feed(s, raw, pos) {
    const r = raw as FakeRow;
    beginRow(s, pos);
    const a = pushActivity(s, r.kind, r.name ?? "", r.text, r.at, r.kind === "tool" ? { command: r.text } : undefined);
    if (r.error) a.error = true;
  },
  ready: () => true,
};

describe("toolCategory & matchesActivityFilter", () => {
  test("classifies common tool names into expected categories", () => {
    expect(toolCategory("Bash")).toBe("shell");
    expect(toolCategory("run_command")).toBe("shell");
    expect(toolCategory("Read")).toBe("read");
    expect(toolCategory("view_file")).toBe("read");
    expect(toolCategory("Edit")).toBe("edit");
    expect(toolCategory("replace_file_content")).toBe("edit");
    expect(toolCategory("Grep")).toBe("search");
    expect(toolCategory("find_by_name")).toBe("search");
    expect(toolCategory("Agent")).toBe("agent");
    expect(toolCategory("WebSearch")).toBe("web");
    expect(toolCategory("TodoWrite")).toBe("plan");
    expect(toolCategory("mcp__obsidian__read_note")).toBe("mcp");
    expect(toolCategory("UnknownCustomTool")).toBe("other");
  });

  test("evaluates multi-select kinds, tool subcategories, and errorOnly", () => {
    const user: Activity = { kind: "user", name: "", text: "hello", at: "2026-01-01T00:00:01Z" };
    const text: Activity = { kind: "text", name: "", text: "hi", at: "2026-01-01T00:00:02Z" };
    const shellOk: Activity = { kind: "tool", name: "Bash", text: "ls", at: "2026-01-01T00:00:03Z" };
    const shellErr: Activity = { kind: "tool", name: "Bash", text: "bad", at: "2026-01-01T00:00:04Z", error: true };
    const readOk: Activity = { kind: "tool", name: "Read", text: "a.ts", at: "2026-01-01T00:00:05Z" };

    expect(matchesActivityFilter(user, emptyActivityFilter())).toBe(true);
    expect(matchesActivityFilter(shellOk, { kinds: ["user", "text"], tools: [], errorOnly: false })).toBe(false);
    expect(matchesActivityFilter(user, { kinds: ["user", "text"], tools: [], errorOnly: false })).toBe(true);

    // 2차 도구 필터: shell 만 선택
    expect(matchesActivityFilter(shellOk, { kinds: ["tool"], tools: ["shell"], errorOnly: false })).toBe(true);
    expect(matchesActivityFilter(readOk, { kinds: ["tool"], tools: ["shell"], errorOnly: false })).toBe(false);

    // errorOnly 단독
    expect(matchesActivityFilter(shellOk, { kinds: [], tools: [], errorOnly: true })).toBe(false);
    expect(matchesActivityFilter(shellErr, { kinds: [], tools: [], errorOnly: true })).toBe(true);

    // tool + errorOnly -> 실패한 도구만
    expect(matchesActivityFilter(shellOk, { kinds: ["tool"], tools: ["shell"], errorOnly: true })).toBe(false);
    expect(matchesActivityFilter(shellErr, { kinds: ["tool"], tools: ["shell"], errorOnly: true })).toBe(true);

    // user + errorOnly -> 사용자 지시 또는 실패 항목
    expect(matchesActivityFilter(user, { kinds: ["user"], tools: [], errorOnly: true })).toBe(true);
    expect(matchesActivityFilter(shellErr, { kinds: ["user"], tools: [], errorOnly: true })).toBe(true);
    expect(matchesActivityFilter(shellOk, { kinds: ["user"], tools: [], errorOnly: true })).toBe(false);

    // 키워드 검색(대소문자 무시, text 및 도구 name 대상, 기존 필터와 AND)
    expect(matchesActivityFilter(user, { kinds: [], tools: [], errorOnly: false, query: "ELLO" })).toBe(true);
    expect(matchesActivityFilter(text, { kinds: [], tools: [], errorOnly: false, query: "hello" })).toBe(false);
    expect(matchesActivityFilter(shellOk, { kinds: [], tools: [], errorOnly: false, query: "bash" })).toBe(true);
    expect(matchesActivityFilter(shellOk, { kinds: ["tool"], tools: ["shell"], errorOnly: false, query: "ls" })).toBe(true);
    expect(matchesActivityFilter(shellOk, { kinds: ["tool"], tools: ["read"], errorOnly: false, query: "ls" })).toBe(false);
    expect(matchesActivityFilter(shellErr, { kinds: [], tools: [], errorOnly: true, query: "BAD" })).toBe(true);
    expect(matchesActivityFilter(shellErr, { kinds: [], tools: [], errorOnly: true, query: "ls" })).toBe(false);
  });
});

describe("readActivitiesBefore & ref activityText", () => {
  test("paginates backward across multiple chunks without gaps or duplicates", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-world-act-"));
    try {
      const file = join(dir, "log.jsonl");
      const rows: FakeRow[] = [];
      for (let i = 0; i < 60; i += 1) {
        const kind: Activity["kind"] = i % 4 === 0 ? "user" : i % 4 === 1 ? "text" : "tool";
        rows.push({
          kind,
          name: kind === "tool" ? (i % 8 === 2 ? "Bash" : "Read") : "",
          text: `item-${String(i).padStart(3, "0")} ${"x".repeat(120)}`,
          at: `2026-01-01T00:00:${String(i).padStart(2, "0")}Z`,
          error: kind === "tool" && i % 12 === 2,
        });
      }
      const content = `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`;
      await writeFile(file, content, "utf8");

      const collected: string[] = [];
      let before: number | null = Buffer.byteLength(content, "utf8");
      while (before !== null) {
        const page = await readActivitiesBefore(file, fakeReader, { before, limit: 15, chunkBytes: 4096 });
        for (const item of page.items) collected.push(item.text.slice(0, 8));
        before = page.hasMore ? page.nextBefore : null;
      }

      expect(collected.length).toBe(60);
      expect(collected[0]).toBe("item-059");
      expect(collected[59]).toBe("item-000");
      expect(new Set(collected).size).toBe(60);

      // 필터링(user 만) + 원문 조회(ref + verifyBoundary)
      const filtered = await readActivitiesBefore(file, fakeReader, {
        before: Buffer.byteLength(content, "utf8"),
        limit: 5,
        filter: { kinds: ["user"], tools: [], errorOnly: false },
        chunkBytes: 4096,
      });
      expect(filtered.items.length).toBe(5);
      expect(filtered.items.every((i) => i.kind === "user")).toBe(true);
      const sample = filtered.items[0]!;
      expect(sample.ref).toBeDefined();
      const full = await activityText(file, fakeReader, sample.ref!, sample.at, true);
      expect(full).toBe(rows[56]!.text);

      // 줄 경계가 아닌 임의 오프셋은 거부되어야 한다
      const badRef = `${Number(sample.ref!.split(".")[0]) + 3}.0`;
      expect(await activityText(file, fakeReader, badRef, sample.at, true)).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("preserves tool error flag when tool_use and tool_result cross a chunk boundary", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-world-act-err-"));
    try {
      const file = join(dir, "claude.jsonl");
      const lines: string[] = [];
      // 앞쪽 패딩(실제 Claude 대화 행은 parentUuid 등 필드로 시작해 BOOKKEEPING 필터를 통과한다).
      for (let i = 0; i < 6; i += 1) {
        lines.push(
          JSON.stringify({
            parentUuid: null,
            type: "assistant",
            timestamp: `2026-01-01T00:00:${String(i).padStart(2, "0")}Z`,
            message: { content: [{ type: "text", text: `pad-before-${i} ${"a".repeat(260)}` }] },
          }),
        );
      }
      const toolUseLine = JSON.stringify({
        parentUuid: null,
        type: "assistant",
        timestamp: "2026-01-01T00:01:00Z",
        message: { content: [{ type: "tool_use", id: "toolu_cross", name: "Bash", input: { command: "false", note: "x".repeat(400) } }] },
      });
      const toolResultLine = JSON.stringify({
        parentUuid: null,
        type: "user",
        timestamp: "2026-01-01T00:01:01Z",
        message: { content: [{ type: "tool_result", tool_use_id: "toolu_cross", is_error: true, content: "exit 1" }] },
      });
      lines.push(toolUseLine, toolResultLine);
      // 뒤쪽 패딩을 정확히 ~3750B 로 맞춰 (size - 4096) 이 toolUseLine 한가운데를 자르게 한다.
      for (let i = 0; i < 10; i += 1) {
        lines.push(
          JSON.stringify({
            parentUuid: null,
            type: "assistant",
            timestamp: `2026-01-01T00:02:${String(i).padStart(2, "0")}Z`,
            message: { content: [{ type: "text", text: `pad-after-${i} ${"b".repeat(250)}` }] },
          }),
        );
      }
      const content = `${lines.join("\n")}\n`;
      await writeFile(file, content, "utf8");
      const size = Buffer.byteLength(content, "utf8");
      const toolUseStart = Buffer.byteLength(`${lines.slice(0, 6).join("\n")}\n`, "utf8");
      const toolResultStart = Buffer.byteLength(`${lines.slice(0, 7).join("\n")}\n`, "utf8");
      const boundary = size - 4096;
      // tool_use 와 tool_result 가 실제로 서로 다른 4096B 청크로 갈라지는지 경계 자체를 검증한다.
      expect(toolUseStart).toBeLessThan(boundary);
      expect(toolResultStart).toBeGreaterThan(boundary);

      const page = await readActivitiesBefore(file, claudeReader, {
        before: size,
        limit: 40,
        filter: { kinds: [], tools: [], errorOnly: true },
        chunkBytes: 4096,
      });
      expect(page.items.length).toBe(1);
      expect(page.items[0]!.kind).toBe("tool");
      expect(page.items[0]!.name).toBe("Bash");
      expect(page.items[0]!.error).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("findActivityText falls back to backward scan when activity is evicted from recent buffer", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-world-act-find-"));
    try {
      const file = join(dir, "log.jsonl");
      const rows: FakeRow[] = [];
      // 0..29 중 6번 항목(최근 16개 밖의 text)과 동일 시각·요약이 2건 겹치는 항목을 섞는다.
      for (let i = 0; i < 30; i += 1) {
        rows.push({
          kind: i % 3 === 0 ? "text" : "tool",
          name: i % 3 === 0 ? "" : "Bash",
          text: i === 6 ? "사진 3번이 틀렸어요.\n자세한 본문 내용입니다." : `row-${String(i).padStart(2, "0")} ${"y".repeat(180)}`,
          at: `2026-01-01T00:00:${String(i).padStart(2, "0")}Z`,
        });
      }
      rows.splice(8, 0, { kind: "text", text: "dup-line", at: "2026-01-01T00:00:08Z" });
      rows.splice(9, 0, { kind: "text", text: "dup-line", at: "2026-01-01T00:00:08Z" });
      const content = `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`;
      await writeFile(file, content, "utf8");

      const target = rows[6]!;
      const found = await findActivityText(file, fakeReader, target.at, oneLine(target.text), 0, { chunkBytes: 4096 });
      expect(found).toBe(target.text);

      // 동일 (at, text) 중 n=0, n=1 모두 찾고 n=2 는 undefined
      expect(await findActivityText(file, fakeReader, "2026-01-01T00:00:08Z", "dup-line", 0, { chunkBytes: 4096 })).toBe("dup-line");
      expect(await findActivityText(file, fakeReader, "2026-01-01T00:00:08Z", "dup-line", 1, { chunkBytes: 4096 })).toBe("dup-line");
      expect(await findActivityText(file, fakeReader, "2026-01-01T00:00:08Z", "dup-line", 2, { chunkBytes: 4096 })).toBeUndefined();
      expect(await findActivityText(file, fakeReader, "2026-01-01T00:00:99Z", "missing", 0, { chunkBytes: 4096 })).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
