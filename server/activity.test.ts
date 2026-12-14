import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { emptyActivityFilter, matchesActivityFilter, toolCategory } from "../shared/activity.ts";
import type { Activity } from "../shared/types.ts";
import { activityText, beginRow, emptySummary, pushActivity, readActivitiesBefore, type LogSummary } from "./summary.ts";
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
});
