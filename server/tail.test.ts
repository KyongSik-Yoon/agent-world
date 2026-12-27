import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, open, rm, utimes, writeFile, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { askBody, type AskedQuestion } from "./ask.ts";
import { claude } from "./adapters/claude.ts";
import { planBody, Pusher } from "./push.ts";
import { findReview, REVIEW_TOOL } from "./review.ts";
import { clip, oneLine } from "./summary.ts";
import { markedLines, TailedLog, type LogReader } from "./tail.ts";
import { termTheme } from "./termtheme.ts";
import { type WorldSnapshot } from "../shared/types.ts";

interface SimpleState {
  rows: Array<{ id: number; pos: number; marker?: boolean }>;
  found: boolean;
}

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

describe("TailedLog 꼬리 창 확장", () => {
  test("창이 여러 번 확장돼도 전체 파싱과 동일한 상태·위치·순서를 내고 뒤 구간을 중복 파싱하지 않는다", async () => {
    const dir = await makeTempDir("agent-world-tail-");
    const file = join(dir, "log.jsonl");

    // 앞쪽에 ready 조건 행을 두고, 뒤쪽에 FIRST_WINDOW(384KB) 를 훌쩍 넘는 행들을 쌓아 창 확장을 유도한다.
    const lines: string[] = [];
    lines.push(JSON.stringify({ id: 0, marker: true, pad: "m".repeat(500) }));
    const pad = "x".repeat(4000);
    for (let i = 1; i <= 220; i += 1) {
      lines.push(JSON.stringify({ id: i, pad }));
    }
    const content = `${lines.join("\n")}\n`;
    await writeFile(file, content, "utf8");

    // 파일 전체 기준 정답 계산.
    const expected: Array<{ id: number; pos: number; marker?: boolean }> = [];
    let cursor = 0;
    for (const line of lines) {
      const parsed = JSON.parse(line) as { id: number; marker?: boolean };
      expected.push({ id: parsed.id, pos: cursor, marker: parsed.marker });
      cursor += Buffer.byteLength(line, "utf8") + 1;
    }

    const wantHits = new Map<number, number>();
    const reader: LogReader<SimpleState> = {
      init: () => ({ rows: [], found: false }),
      want: (line) => {
        const m = /"id":(\d+)/.exec(line);
        if (m) {
          const id = Number(m[1]);
          wantHits.set(id, (wantHits.get(id) ?? 0) + 1);
        }
        return true;
      },
      feed: (state, row, pos) => {
        const r = row as { id: number; marker?: boolean };
        state.rows.push({ id: r.id, pos, marker: r.marker });
        if (r.marker) state.found = true;
      },
      ready: (state) => state.found,
    };

    const tail = new TailedLog(file, reader);
    expect(await tail.refresh()).toBe(true);
    expect(tail.loads).toBe(1);
    expect(tail.start).toBe(0);
    expect(tail.state.found).toBe(true);
    expect(tail.state.rows).toEqual(expected);

    // 창 확장 중에 어떤 행도 중복으로 want/JSON.parse 되지 않았는지 확인한다.
    for (const [id, hits] of wantHits) {
      expect({ id, hits }).toEqual({ id, hits: 1 });
    }
    expect(wantHits.size).toBe(lines.length);
  });

  test("FIRST_WINDOW 보다 긴 단일 줄이 경계를 덮고 끝에 미완성 줄이 있어도 정확히 복원하고 이어 읽는다", async () => {
    const dir = await makeTempDir("agent-world-tail-bigline-");
    const file = join(dir, "big.jsonl");

    const line0 = JSON.stringify({ id: 0, marker: true });
    // 500KB 단일 줄 — 첫 창(384KB)에 줄바꿈이 끝의 1개뿐이 되게 만든다.
    const line1 = JSON.stringify({ id: 1, big: "b".repeat(500 * 1024) });
    const line2 = JSON.stringify({ id: 2 });
    const incompleteHead = '{"id":3,"partial":';
    const completeTail = '"done"}\n';

    await writeFile(file, `${line0}\n${line1}\n${line2}\n${incompleteHead}`, "utf8");

    const reader: LogReader<SimpleState> = {
      init: () => ({ rows: [], found: false }),
      feed: (state, row, pos) => {
        const r = row as { id: number; marker?: boolean };
        state.rows.push({ id: r.id, pos, marker: r.marker });
        if (r.marker) state.found = true;
      },
      ready: (state) => state.found,
    };

    const tail = new TailedLog(file, reader);
    expect(await tail.refresh()).toBe(true);
    expect(tail.loads).toBe(1);
    expect(tail.start).toBe(0);

    const pos0 = 0;
    const pos1 = Buffer.byteLength(line0, "utf8") + 1;
    const pos2 = pos1 + Buffer.byteLength(line1, "utf8") + 1;
    const pos3 = pos2 + Buffer.byteLength(line2, "utf8") + 1;

    expect(tail.state.rows).toEqual([
      { id: 0, pos: pos0, marker: true },
      { id: 1, pos: pos1, marker: undefined },
      { id: 2, pos: pos2, marker: undefined },
    ]);

    // 미완성 줄의 나머지 부분이 뒤에 붙으면 이어 읽기에서 정확히 pos3 으로 파싱된다.
    await appendFile(file, completeTail, "utf8");
    expect(await tail.refresh()).toBe(true);
    expect(tail.loads).toBe(1);
    expect(tail.state.rows.at(-1)).toEqual({ id: 3, pos: pos3, marker: undefined });
  });

  test("중간에서 ready 가 충족되면 첫 불완전 줄을 버리고 start 를 다음 줄 시작으로 맞춘다", async () => {
    const dir = await makeTempDir("agent-world-tail-partial-");
    const file = join(dir, "partial.jsonl");

    const lines: string[] = [];
    // 앞쪽 500KB + 중간 marker + 뒤쪽 450KB → 1차 창(384KB) 실패 후 2차 창(1536KB)은 0부터, 더 큰 파일로 start > 0 을 만든다.
    const filler = "z".repeat(4096);
    for (let i = 0; i < 450; i += 1) lines.push(JSON.stringify({ id: i, filler }));
    const markerIndex = lines.length;
    lines.push(JSON.stringify({ id: markerIndex, marker: true, filler }));
    for (let i = markerIndex + 1; i < markerIndex + 130; i += 1) lines.push(JSON.stringify({ id: i, filler }));

    const text = `${lines.join("\n")}\n`;
    await writeFile(file, text, "utf8");

    const reader: LogReader<SimpleState> = {
      init: () => ({ rows: [], found: false }),
      feed: (state, row, pos) => {
        const r = row as { id: number; marker?: boolean };
        state.rows.push({ id: r.id, pos, marker: r.marker });
        if (r.marker) state.found = true;
      },
      ready: (state) => state.found,
    };

    const tail = new TailedLog(file, reader);
    expect(await tail.refresh()).toBe(true);
    expect(tail.start).toBeGreaterThan(0);
    expect(tail.state.found).toBe(true);

    // start 위치부터 끝까지 직접 읽은 결과와 정확히 일치해야 한다.
    const buf = Buffer.from(text, "utf8");
    expect(buf[tail.start - 1]).toBe(0x0a);
    const slicedLines = buf.subarray(tail.start).toString("utf8").trimEnd().split("\n");
    expect(tail.state.rows.length).toBe(slicedLines.length);
    expect(tail.state.rows[0]!.pos).toBe(tail.start);
    expect(tail.state.rows.at(-1)!.id).toBe(lines.length - 1);
  });

  test("FIRST_WINDOW 이하 소형 파일은 start===0 직접 스트리밍으로 segments·slim 적재를 건너뛰고 동일 상태·이어 읽기를 보장한다", async () => {
    const dir = await makeTempDir("agent-world-tail-small-");
    const file = join(dir, "small.jsonl");

    const l0 = JSON.stringify({ id: 0, marker: true, blob: "a".repeat(200) });
    const l1 = JSON.stringify({ id: 1, blob: "b".repeat(200) });
    const partial = '{"id":2,';
    await writeFile(file, `${l0}\n${l1}\n${partial}`, "utf8");

    let slimCalls = 0;
    const reader: LogReader<SimpleState> = {
      init: () => ({ rows: [], found: false }),
      slim: (row) => {
        slimCalls += 1;
        return row;
      },
      feed: (state, row, pos) => {
        const r = row as { id: number; marker?: boolean };
        state.rows.push({ id: r.id, pos, marker: r.marker });
        if (r.marker) state.found = true;
      },
      ready: (state) => state.found,
    };

    const tail = new TailedLog(file, reader);
    expect(await tail.refresh()).toBe(true);
    expect(slimCalls).toBe(0);
    expect(tail.loads).toBe(1);
    expect(tail.start).toBe(0);
    expect(tail.version).toBe(1);
    const pos1 = Buffer.byteLength(l0, "utf8") + 1;
    const pos2 = pos1 + Buffer.byteLength(l1, "utf8") + 1;
    expect(tail.state.rows).toEqual([
      { id: 0, pos: 0, marker: true },
      { id: 1, pos: pos1, marker: undefined },
    ]);

    // 파일 미변경 시 false 와 version 불변을 유지한다.
    expect(await tail.refresh()).toBe(false);
    expect(tail.version).toBe(1);

    // 미완성 줄 완성 후 이어 읽기 정상 동작
    await appendFile(file, '"marker":false}\n', "utf8");
    expect(await tail.refresh()).toBe(true);
    expect(tail.loads).toBe(1);
    expect(tail.version).toBe(2);
    expect(tail.state.rows.at(-1)).toEqual({ id: 2, pos: pos2, marker: false });
  });

  test("창 확장이 필요한 대형 파일은 parseBytes 에서 reader.slim() 을 거쳐 대용량 필드를 덜어내면서도 미적용 리더와 100% 동치 결과를 낸다", async () => {
    const dir = await makeTempDir("agent-world-tail-slim-");
    const file = join(dir, "big-slim.jsonl");

    const lines: string[] = [];
    const blob = "B".repeat(4096);
    // 앞쪽 450줄 + marker + 뒤쪽 130줄 (1차 창 384KB 초과, 2차 창 1536KB 에서 start > 0 으로 종료)
    for (let i = 0; i < 450; i += 1) lines.push(JSON.stringify({ id: i, drop: i % 3 === 0, blob }));
    const markerIdx = lines.length;
    lines.push(JSON.stringify({ id: markerIdx, marker: true, blob }));
    for (let i = markerIdx + 1; i < markerIdx + 130; i += 1) lines.push(JSON.stringify({ id: i, drop: i % 3 === 0, blob }));
    await writeFile(file, `${lines.join("\n")}\n`, "utf8");

    const baseReader: LogReader<SimpleState> = {
      init: () => ({ rows: [], found: false }),
      feed: (state, row, pos) => {
        const r = row as { id: number; marker?: boolean; drop?: boolean };
        if (r.drop) return;
        state.rows.push({ id: r.id, pos, marker: r.marker });
        if (r.marker) state.found = true;
      },
      ready: (state) => state.found,
    };

    let slimCalls = 0;
    let droppedCount = 0;
    const slimReader: LogReader<SimpleState> = {
      ...baseReader,
      slim: (row) => {
        slimCalls += 1;
        const r = row as { id: number; marker?: boolean; drop?: boolean; blob?: string };
        if (r.drop) {
          droppedCount += 1;
          return undefined;
        }
        // 대용량 blob 제거
        return { id: r.id, ...(r.marker !== undefined ? { marker: r.marker } : {}) };
      },
    };

    const fullTail = new TailedLog(file, baseReader);
    const slimTail = new TailedLog(file, slimReader);
    expect(await fullTail.refresh()).toBe(true);
    expect(await slimTail.refresh()).toBe(true);

    expect(slimCalls).toBeGreaterThan(0);
    expect(droppedCount).toBeGreaterThan(0);
    expect(slimTail.start).toBeGreaterThan(0);
    expect(slimTail.start).toBe(fullTail.start);
    expect(slimTail.loads).toBe(fullTail.loads);
    expect(slimTail.size).toBe(fullTail.size);
    expect(slimTail.state).toEqual(fullTail.state);
  });
});

describe("findReview 청크 스캔", () => {
  test("2MB 청크 경계를 넘는 결과 행과 고치게 하기 지시를 정확히 감지한다", async () => {
    const dir = await makeTempDir("agent-world-review-");
    const file = join(dir, "session.jsonl");

    const callId = "toolu_review_boundary_01";
    const callAt = "2026-12-07T01:00:00.000Z";
    const callLine = JSON.stringify({
      type: "assistant",
      timestamp: callAt,
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: callId,
            name: REVIEW_TOOL,
            input: { summary: "요약", items: [] },
          },
        ],
      },
    });

    // callLine 뒤에 ~2MB 가까운 더미를 넣어 tool_result 가 2MB 청크 경계 근처/너머에 걸리게 만든다.
    const chunks: string[] = [callLine];
    let afterBytes = 0;
    const targetGap = 2 * 1024 * 1024 - 40;
    while (afterBytes < targetGap) {
      const need = Math.min(8192, targetGap - afterBytes);
      const dummy = JSON.stringify({ type: "progress", pad: "p".repeat(Math.max(10, need - 30)) });
      chunks.push(dummy);
      afterBytes += Buffer.byteLength(dummy, "utf8") + 1;
    }

    // tool_result 행이 정확히 2MB 청크 경계에 걸쳐 있도록 배치한다.
    const resultLine = JSON.stringify({
      type: "user",
      timestamp: "2026-12-07T01:00:05.000Z",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: callId, content: "ok" }],
      },
    });
    chunks.push(resultLine);

    // 한 청크 더 뒤에 '고치게 하기' 지시를 넣는다.
    for (let i = 0; i < 300; i += 1) {
      chunks.push(JSON.stringify({ type: "progress", pad: "q".repeat(8000) }));
    }
    const fixLine = JSON.stringify({
      type: "user",
      timestamp: "2026-12-07T01:01:00.000Z",
      message: { role: "user", content: "방금 리뷰 보고에서 아래 2건을 고쳐 줘.\n1. foo.ts:10" },
    });
    chunks.push(fixLine);

    const before = Buffer.byteLength(callLine, "utf8") + 1 + 100;
    await writeFile(file, `${chunks.join("\n")}\n`, "utf8");

    const mark = await findReview(file, before, claude.reader);
    expect(mark).toBeDefined();
    expect(mark!.id).toBe(callId);
    expect(mark!.at).toBe(callAt);
    expect(mark!.pos).toBe(0);
    expect(mark!.sent).toBe(true);
  });

  test("markedLines 는 2MB 청크를 여러 번 넘는 단일 대형 줄을 정·역방향 모두 정확히 복원하고 16MB 초과 줄은 안전하게 건너뛴다", async () => {
    const dir = await makeTempDir("agent-world-marked-big-");
    const file = join(dir, "marked.jsonl");

    const lineA = `{"id":"A","mark":"HIT_A"}`;
    // 4.5MB 단일 줄: SCAN_CHUNK(2MB) 를 3번에 걸쳐 건너간다.
    const lineBig = `{"id":"BIG","pad":"${"x".repeat(4_500_000)}","mark":"HIT_BIG"}`;
    const lineB = `{"id":"B","mark":"HIT_B"}`;
    // 17MB 단일 줄: MAX_MARKED_CARRY(16MB) 상한을 넘어 안전하게 건너뛰고 뒤 줄을 정상 스캔한다.
    const lineHuge = `{"id":"HUGE","pad":"${"y".repeat(17 * 1024 * 1024)}","mark":"HIT_HUGE"}`;
    const lineC = `{"id":"C","mark":"HIT_C"}`;

    const content = `${lineA}\n${lineBig}\n${lineB}\n${lineHuge}\n${lineC}\n`;
    await writeFile(file, content, "utf8");
    const total = Buffer.byteLength(content, "utf8");
    const posA = 0;
    const posBig = Buffer.byteLength(lineA, "utf8") + 1;
    const posB = posBig + Buffer.byteLength(lineBig, "utf8") + 1;
    const posHuge = posB + Buffer.byteLength(lineB, "utf8") + 1;
    const posC = posHuge + Buffer.byteLength(lineHuge, "utf8") + 1;

    const marks = [Buffer.from("HIT_")];
    const fh = await open(file, "r");
    try {
      const fwd: Array<{ pos: number; id: string }> = [];
      for await (const item of markedLines(fh, 0, total, marks, false)) {
        fwd.push({ pos: item.pos, id: (JSON.parse(item.line) as { id: string }).id });
      }
      expect(fwd).toEqual([
        { pos: posA, id: "A" },
        { pos: posBig, id: "BIG" },
        { pos: posB, id: "B" },
        { pos: posC, id: "C" },
      ]);

      const bwd: Array<{ pos: number; id: string }> = [];
      for await (const item of markedLines(fh, 0, total, marks, true)) {
        bwd.push({ pos: item.pos, id: (JSON.parse(item.line) as { id: string }).id });
      }
      expect(bwd).toEqual([
        { pos: posC, id: "C" },
        { pos: posB, id: "B" },
        { pos: posBig, id: "BIG" },
        { pos: posA, id: "A" },
      ]);
    } finally {
      await fh.close();
    }
  });
});

describe("summary clip / oneLine 최적화", () => {
  test("clip 은 코드포인트·서러게이트 쌍을 깨뜨리지 않고 기존과 동일하게 자른다", () => {
    const oldClip = (text: string, max: number): string => {
      const chars = [...text];
      return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
    };
    const cases: Array<[string, number]> = [
      ["", 10],
      ["hello", 5],
      ["hello!", 5],
      ["😀😁😂", 3],
      ["😀😁😂😃", 3],
      ["한글😀테스트", 4],
      ["a".repeat(200_000), 220],
      ["😀".repeat(100_000), 50],
      ["ab", 1],
      ["😀", 1],
    ];
    for (const [input, max] of cases) {
      expect(clip(input, max)).toBe(oldClip(input, max));
    }
  });

  test("oneLine 은 긴 입력과 긴 연속 공백·청크 경계 서러게이트에서도 기존과 동일한 결과를 낸다", () => {
    const oldOneLine = (text: string, max: number): string => {
      const flat = text.replace(/\s+/g, " ").trim();
      const chars = [...flat];
      return chars.length <= max ? flat : `${chars.slice(0, max - 1).join("")}…`;
    };

    const max = 60;
    const cases = [
      "  hello\n\tworld  ",
      " ".repeat(10_000) + "앞공백\t\n뒤단어" + " ".repeat(10_000),
      "a".repeat(5_000),
      "😀".repeat(5_000),
      `${" ".repeat(255)}😀${"b".repeat(2_000)}`,
      `${"x".repeat(255)}😀${"y".repeat(2_000)}`,
      `${"a".repeat(60)}${" ".repeat(5_000)}`,
      `${"a".repeat(60)}${" ".repeat(5_000)}z`,
      Array.from({ length: 200 }, (_, i) => `word${i}`).join("   \n\t  "),
      "   \n\t  ".repeat(1_000),
    ];
    for (const input of cases) {
      expect(oneLine(input, max)).toBe(oldOneLine(input, max));
    }
  });
});

describe("push / ask 이진 탐색 및 Pusher 정리", () => {
  test("planBody 와 askBody 는 바이트 상한 내에서 기존 한 글자 축소와 동일하게 절단한다", () => {
    const bytesOf = (v: unknown) => Buffer.byteLength(JSON.stringify(v));
    const longKorean = Array.from({ length: 40 }, (_, i) => `- 항목 ${i}: 한글과 이모지 🚀 그리고 "따옴표"가 섞인 긴 설명 문장입니다.`).join("\n");
    for (const limit of [40, 120, 300, 900]) {
      const body = planBody(longKorean, limit);
      expect(body.endsWith("…")).toBe(true);
      expect(bytesOf(body)).toBeLessThanOrEqual(limit);
    }

    const q: AskedQuestion = {
      question: "어느 방향이 좋을까요? ".repeat(40),
      kind: "choice",
      multiSelect: false,
      options: Array.from({ length: 12 }, (_, i) => ({
        label: `선택지 ${i + 1} 한글이름`,
        description: "상세한 설명 텍스트 ".repeat(10),
      })),
    };
    for (const limit of [50, 120, 220]) {
      const body = askBody([q], 0, limit);
      expect(body.endsWith("…")).toBe(true);
      expect(bytesOf(body)).toBeLessThanOrEqual(limit);
    }
  });

  test("Pusher.hasSubscribers 와 observe 의 죽은 에이전트 turns 정리가 동작한다", async () => {
    const pusher = new Pusher(false);
    expect(pusher.hasSubscribers()).toBe(false);

    // 내부 target 을 직접 추가하지 않고 observe 경로를 확인하기 위해 유효한 구독 1건 등록(저장은 임시 XDG_STATE_HOME 으로 격리).
    const dir = await makeTempDir("agent-world-push-");
    const prevState = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = dir;
    try {
      const point = Buffer.alloc(65);
      point[0] = 4;
      const auth = Buffer.alloc(16, 1);
      await pusher.add({
        endpoint: "https://push.example.test/sub/1",
        p256dh: point.toString("base64url"),
        auth: auth.toString("base64url"),
        lang: "ko",
      });
      expect(pusher.hasSubscribers()).toBe(true);

      const mkSnap = (ids: Array<[string, "working" | "done" | "idle"]>): WorldSnapshot => ({
        at: Date.now(),
        herdr: true,
        control: true,
        workspaces: [],
        tabs: [],
        panes: [],
        usage: [],
        agents: ids.map(([id, status]) => ({
          id,
          vendor: "claude",
          paneId: id,
          workspaceId: "ws1",
          workspaceLabel: "ws",
          workspaceNumber: 1,
          title: id,
          status,
          statusSource: "herdr",
          focused: false,
          cwd: "/tmp",
          hasLog: false,
          recent: [],
          statusSince: 0,
          subagents: 0,
        })),
      });

      pusher.observe(mkSnap([["p1", "working"], ["p2", "working"]]));
      const turns = (pusher as unknown as { turns: Map<string, number> }).turns;
      expect(turns.has("p1")).toBe(true);
      expect(turns.has("p2")).toBe(true);

      // p2 가 스냅샷에서 사라지면 turns 에서도 제거된다.
      pusher.observe(mkSnap([["p1", "idle"]]));
      expect(turns.has("p1")).toBe(true);
      expect(turns.has("p2")).toBe(false);

      await pusher.remove("https://push.example.test/sub/1");
      expect(pusher.hasSubscribers()).toBe(false);
      await (pusher as unknown as { writing: Promise<void> }).writing;
    } finally {
      if (prevState === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = prevState;
    }
  });
});

describe("termTheme 캐시", () => {
  test("설정 파일이 바뀌지 않으면 캐시를 재사용하고 mtime 이 바뀌면 다시 읽는다", async () => {
    const dir = await makeTempDir("agent-world-theme-");
    const ghosttyDir = join(dir, "ghostty");
    await mkdir(ghosttyDir, { recursive: true });
    const configPath = join(ghosttyDir, "config");
    await writeFile(configPath, "background = #112233\nforeground = #ddeeff\n", "utf8");

    const prevXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = dir;
    try {
      const t1 = await termTheme("dark");
      expect(t1.background).toBe("#112233");
      expect(t1.foreground).toBe("#ddeeff");

      // TTL 내에는 동일 캐시 객체를 반환한다.
      const t2 = await termTheme("dark");
      expect(t2).toBe(t1);

      // 설정 파일을 수정하고 mtime 을 갱신한 뒤 새 scheme 으로 읽으면 새 값을 반영한다.
      await writeFile(configPath, "background = #445566\nforeground = #ffffff\n", "utf8");
      const future = new Date(Date.now() + 10_000);
      await utimes(configPath, future, future);
      const tLight = await termTheme("light");
      expect(tLight.background).toBe("#445566");
    } finally {
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevXdg;
    }
  });
});
