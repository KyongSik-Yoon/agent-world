import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Activity } from "../shared/types.ts";
import { beginRow, emptySummary, findActivityText, oneLine, pushActivity, readActivitiesBefore, type LogSummary } from "./summary.ts";
import { isLineStart, type LogReader } from "./tail.ts";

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

  test("단일 대형 줄 중간에서 maxScanBytes 에 도달해도 직전 개행까지 마무리해 누락 없이 복원하고 nextBefore 를 실제 줄 경계에 맞춘다", async () => {
    const dir = await mkdtemp(join(tmpdir(), "aw-summary-midline-"));
    dirs.push(dir);
    const file = join(dir, "midline.jsonl");

    const beforeRows: TestRow[] = Array.from({ length: 12 }, (_, i) => ({
      kind: "user",
      text: `이전-${String(i).padStart(2, "0")}-${"a".repeat(500)}`,
      at: `2026-12-23T02:00:${String(i).padStart(2, "0")}Z`,
    }));
    // 128KB 를 초과하는 단일 대형 줄(약 190KB)
    const bigText = `초대형단일줄-${"한".repeat(64_000)}-끝`;
    const bigRow: TestRow = { kind: "text", text: bigText, at: "2026-12-23T02:01:00Z" };
    const afterRow: TestRow = { kind: "text", text: "마지막 줄", at: "2026-12-23T02:01:01Z" };

    const allRows = [...beforeRows, bigRow, afterRow];
    const content = `${allRows.map((r) => JSON.stringify(r)).join("\n")}\n`;
    await writeFile(file, content, "utf8");
    const size = Buffer.byteLength(content, "utf8");

    // chunkBytes = 128KB, maxScanBytes = 128KB:
    // 1페이지는 마지막 짧은 줄을 읽고 대형 줄 끝 경계에서 멈추며, 2페이지는 대형 줄(190KB) 중간에서
    // maxScanBytes 에 도달하더라도 직전 개행까지 마무리해 대형 줄을 복원하고 줄 경계로 전진해야 한다.
    const firstPage = await readActivitiesBefore(file, reader, {
      before: size,
      limit: 5,
      chunkBytes: 128 * 1024,
      maxScanBytes: 128 * 1024,
    });
    expect(firstPage.items.map((i) => i.at)).toEqual(["2026-12-23T02:01:01Z"]);
    expect(firstPage.nextBefore).not.toBeNull();
    expect(await isLineStart(file, firstPage.nextBefore!)).toBe(true);

    const secondPage = await readActivitiesBefore(file, reader, {
      before: firstPage.nextBefore!,
      limit: 5,
      chunkBytes: 128 * 1024,
      maxScanBytes: 128 * 1024,
    });
    expect(secondPage.items.some((i) => i.at === "2026-12-23T02:01:00Z")).toBe(true);
    expect(secondPage.nextBefore).not.toBeNull();
    expect(secondPage.nextBefore!).toBeLessThan(firstPage.nextBefore!);
    expect(await isLineStart(file, secondPage.nextBefore!)).toBe(true);

    // 작은 청크(4KB)·예산(8KB)에서는 1페이지 자체가 lastNl === -1 중간 청크에서 maxScanBytes 에 도달해도
    // 대형 줄을 끝까지 복원하고, 전체 페이지네이션이 중복·누락 없이 14건을 순서대로 반환한다.
    const smallBudgetFirst = await readActivitiesBefore(file, reader, {
      before: size,
      limit: 5,
      chunkBytes: 4096,
      maxScanBytes: 8192,
    });
    expect(smallBudgetFirst.items.some((i) => i.at === "2026-12-23T02:01:00Z")).toBe(true);
    expect(smallBudgetFirst.nextBefore).not.toBeNull();
    expect(await isLineStart(file, smallBudgetFirst.nextBefore!)).toBe(true);

    const collected: string[] = [];
    let before: number | null = size;
    while (before !== null) {
      const page = await readActivitiesBefore(file, reader, {
        before,
        limit: 4,
        chunkBytes: 4096,
        maxScanBytes: 8192,
      });
      if (page.nextBefore !== null) {
        expect(await isLineStart(file, page.nextBefore)).toBe(true);
      }
      for (const item of page.items) collected.push(item.at);
      before = page.hasMore ? page.nextBefore : null;
    }
    expect(collected).toEqual(allRows.map((r) => r.at).reverse());
  });

  test("16MB 초과 줄 중간에서 maxScanBytes 에 도달해도 carry 상한으로 안전 스킵한 뒤 nextBefore 를 줄 경계로 반환한다", async () => {
    const dir = await mkdtemp(join(tmpdir(), "aw-summary-huge-budget-"));
    dirs.push(dir);
    const file = join(dir, "huge-budget.jsonl");

    const headRows = Array.from({ length: 4 }, (_, i) =>
      JSON.stringify({ kind: "user", text: `앞-${i}-${"b".repeat(1200)}`, at: `2026-12-23T03:00:0${i}Z` }),
    );
    const huge = `{"kind":"text","at":"2026-12-23T03:01:00Z","text":"${"q".repeat(17 * 1024 * 1024)}"}`;
    const tail = JSON.stringify({ kind: "text", text: "뒤 활동", at: "2026-12-23T03:02:00Z" });
    const content = `${[...headRows, huge, tail].join("\n")}\n`;
    await writeFile(file, content, "utf8");

    // maxScanBytes(4MB) < 17MB 초대형 줄 크기: 줄 중간에서 중단되지 않고 직전 개행까지 스킵 후 줄 경계를 반환한다.
    const page1 = await readActivitiesBefore(file, reader, {
      before: Buffer.byteLength(content, "utf8"),
      limit: 10,
      chunkBytes: 2 * 1024 * 1024,
      maxScanBytes: 4 * 1024 * 1024,
    });
    expect(page1.items.map((i) => i.at)).toContain("2026-12-23T03:02:00Z");
    if (page1.nextBefore !== null) {
      expect(await isLineStart(file, page1.nextBefore)).toBe(true);
    }

    const collected = [...page1.items.map((i) => i.at)];
    let before = page1.hasMore ? page1.nextBefore : null;
    while (before !== null) {
      const p = await readActivitiesBefore(file, reader, {
        before,
        limit: 10,
        chunkBytes: 2 * 1024 * 1024,
        maxScanBytes: 4 * 1024 * 1024,
      });
      if (p.nextBefore !== null) expect(await isLineStart(file, p.nextBefore)).toBe(true);
      collected.push(...p.items.map((i) => i.at));
      before = p.hasMore ? p.nextBefore : null;
    }
    expect(collected).toEqual([
      "2026-12-23T03:02:00Z",
      "2026-12-23T03:00:03Z",
      "2026-12-23T03:00:02Z",
      "2026-12-23T03:00:01Z",
      "2026-12-23T03:00:00Z",
    ]);
  });

  test("일반 줄만 있는 파일에서는 maxScanBytes 상한을 지켜 한 번에 파일 전체를 과도 스캔하지 않는다", async () => {
    const dir = await mkdtemp(join(tmpdir(), "aw-summary-budget-"));
    dirs.push(dir);
    const file = join(dir, "budget.jsonl");

    // 약 40KB 분량의 tool 행만 채우고 user 필터로 검색하면 maxScanBytes(8KB) 까지만 스캔하고 멈춰야 한다.
    const rows = Array.from({ length: 120 }, (_, i) =>
      JSON.stringify({ kind: "tool", name: "Read", text: `file-${i}-${"x".repeat(250)}`, at: `2026-12-23T04:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z` }),
    );
    const content = `${rows.join("\n")}\n`;
    await writeFile(file, content, "utf8");
    const size = Buffer.byteLength(content, "utf8");

    const page = await readActivitiesBefore(file, reader, {
      before: size,
      limit: 10,
      filter: { kinds: ["user"], tools: [], errorOnly: false },
      chunkBytes: 4096,
      maxScanBytes: 8192,
    });
    expect(page.items).toEqual([]);
    expect(page.hasMore).toBe(true);
    expect(page.nextBefore).not.toBeNull();
    // 8KB 스캔 상한 근처에서 멈춰야 하며 파일 시작(0)까지 훑으면 안 된다.
    expect(size - page.nextBefore!).toBeLessThanOrEqual(8192);
    expect(await isLineStart(file, page.nextBefore!)).toBe(true);
  });
});
