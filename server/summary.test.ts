import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Activity } from "../shared/types.ts";
import { beginRow, emptySummary, findActivityText, oneLine, pushActivity, readActivitiesBefore, type LogSummary } from "./summary.ts";
import type { LogReader } from "./tail.ts";

interface TestRow {
  kind: Activity["kind"];
  name?: string;
  text: string;
  at: string;
}

const reader: LogReader<LogSummary> = {
  init: emptySummary,
  feed(s, raw, pos) {
    const r = raw as TestRow;
    beginRow(s, pos);
    pushActivity(s, r.kind, r.name ?? "", r.text, r.at);
  },
  ready: () => true,
};

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

describe("summary 역방향 청크 스캔(Buffer[] 누적·상한 가드)", () => {
  test("readActivitiesBefore 와 findActivityText 는 여러 청크를 넘는 단일 대형 줄을 정확히 복원한다", async () => {
    const dir = await mkdtemp(join(tmpdir(), "aw-summary-big-"));
    dirs.push(dir);
    const file = join(dir, "log.jsonl");

    const bigText = `대형행-${"가".repeat(12_000)}-끝`;
    const rows: TestRow[] = [
      { kind: "user", text: "첫 질문", at: "2026-12-23T00:00:01Z" },
      { kind: "text", text: bigText, at: "2026-12-23T00:00:02Z" },
      { kind: "tool", name: "Bash", text: "echo ok", at: "2026-12-23T00:00:03Z" },
      { kind: "text", text: "마지막 응답", at: "2026-12-23T00:00:04Z" },
    ];
    const content = `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`;
    await writeFile(file, content, "utf8");

    // 4KB 청크로 36KB+ 단일 줄을 9번에 걸쳐 역방향 스캔한다.
    const collected: string[] = [];
    let before: number | null = Buffer.byteLength(content, "utf8");
    while (before !== null) {
      const page = await readActivitiesBefore(file, reader, { before, limit: 2, chunkBytes: 4096, maxScanBytes: 256 * 1024 });
      for (const item of page.items) collected.push(item.at);
      before = page.hasMore ? page.nextBefore : null;
    }

    expect(collected).toEqual([
      "2026-12-23T00:00:04Z",
      "2026-12-23T00:00:03Z",
      "2026-12-23T00:00:02Z",
      "2026-12-23T00:00:01Z",
    ]);

    const foundBig = await findActivityText(file, reader, "2026-12-23T00:00:02Z", oneLine(bigText), 0, {
      chunkBytes: 4096,
      maxScanBytes: 256 * 1024,
    });
    expect(foundBig).toBe(bigText);

    const foundFirst = await findActivityText(file, reader, "2026-12-23T00:00:01Z", "첫 질문", 0, {
      chunkBytes: 4096,
      maxScanBytes: 256 * 1024,
    });
    expect(foundFirst).toBe("첫 질문");
  });

  test("16MB 초과 초대형 단일 줄은 carry 상한 가드로 안전하게 건너뛰고 앞뒤 활동을 정상 읽는다", async () => {
    const dir = await mkdtemp(join(tmpdir(), "aw-summary-huge-"));
    dirs.push(dir);
    const file = join(dir, "huge.jsonl");

    const head = JSON.stringify({ kind: "user", text: "앞 활동", at: "2026-12-23T01:00:01Z" });
    const huge = `{"kind":"text","at":"2026-12-23T01:00:02Z","text":"${"z".repeat(17 * 1024 * 1024)}"}`;
    const tail = JSON.stringify({ kind: "text", text: "뒤 활동", at: "2026-12-23T01:00:03Z" });
    const content = `${head}\n${huge}\n${tail}\n`;
    await writeFile(file, content, "utf8");

    const page = await readActivitiesBefore(file, reader, {
      before: Buffer.byteLength(content, "utf8"),
      limit: 10,
      chunkBytes: 2 * 1024 * 1024,
      maxScanBytes: 24 * 1024 * 1024,
    });
    expect(page.items.map((i) => i.text)).toEqual(["뒤 활동", "앞 활동"]);
  });
});
