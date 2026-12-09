import { describe, expect, test } from "bun:test";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { agyReader } from "./adapters/agy.ts";
import { type AgyAskIO, agyAnswerLanded, agyAnswerLandedStep, agyQuestions, decomposeAgyAnswer, parseAgyQuestion, submitAgyAsk } from "./agyask.ts";
import type { AskedQuestion } from "./ask.ts";
import { AnswerError } from "./asking.ts";
import { agyDialogKind, agyDialogOpen } from "./dialog.ts";

/** agy 1.5.27 실측 동작을 그대로 본뜬 가짜 TUI 질문 창 시뮬레이터. */
class FakeAgyTui {
  open = true;
  current = 0; // 0-based
  mode: "select" | "write-in" = "select";
  cursors: number[];
  checked: Set<number>[];
  selected: Array<number | undefined>;
  writeInDraft = "";
  finalAnswers: string[] = [];

  constructor(private readonly questions: readonly AskedQuestion[]) {
    this.cursors = questions.map(() => 1);
    this.checked = questions.map(() => new Set());
    this.selected = questions.map(() => undefined);
    this.finalAnswers = questions.map(() => "");
  }

  render(): string {
    if (!this.open) {
      return [
        "⡿  Working...",
        "────────────────────────────────────────────────────",
        "> Auto mode",
        "   🭇🭆🭑🬼   4-neon[1m] high │ agent-world │ context ······ 2% │ ⏱ 1m",
      ].join("\n");
    }
    const q = this.questions[this.current]!;
    const cur = this.cursors[this.current]!;
    const lines = ["Question", "────────────────────────────────────────────────────", "", `Question ${this.current + 1}/${this.questions.length}: ${q.question}`, ""];
    q.options.forEach((o, i) => {
      const n = i + 1;
      const mark = cur === n ? ">" : " ";
      if (q.multiSelect) {
        const box = this.checked[this.current]!.has(n) ? "[x]" : "[ ]";
        lines.push(`${mark} ${n}. ${box} ${o.label}`);
      } else {
        const check = this.selected[this.current] === n ? "✓ " : "";
        lines.push(`${mark} ${n}. ${check}${o.label}`);
      }
    });
    const wIdx = q.options.length + 1;
    lines.push(`${cur === wIdx ? ">" : " "} ${wIdx}. Write-in...`);
    lines.push("");
    const last = this.current === this.questions.length - 1;
    if (this.mode === "write-in") {
      lines.push("  Your answer:");
      lines.push(`  ${this.writeInDraft}`);
      lines.push("");
      lines.push(`  enter ${last ? "Submit All" : "Submit"} · esc Back`);
    } else {
      const parts = ["↑/↓ Navigate"];
      if (this.current > 0) parts.push("← Back");
      if (!last) parts.push("→ Next");
      if (q.multiSelect) parts.push("space Toggle");
      parts.push(cur === wIdx ? "enter Write-in" : q.multiSelect ? (last ? "enter Submit All" : "enter Submit") : last ? "enter Submit All" : "enter Select");
      parts.push("esc Skip");
      lines.push(`  ${parts.join(" · ")}`);
    }
    // 실제 상태줄이 아래에 붙어도 정확히 파싱돼야 한다.
    lines.push("   🭇🭆🭑🬼   4-neon[1m] high │ agent-world │ context ······ 2% │ ⏱ 37s");
    lines.push("   🭅🭜🭧🭐   ├─ gemini 5h ······   1% 4h54m · 7d ━━━···  48% 3d8h");
    return lines.join("\n");
  }

  private advance(): void {
    if (this.current + 1 < this.questions.length) {
      this.current += 1;
      this.mode = "select";
      this.writeInDraft = "";
    } else {
      this.open = false;
    }
  }

  feed(text: string | undefined, keys: string[] | undefined): void {
    if (!this.open) return;
    if (text) {
      if (this.mode === "write-in") this.writeInDraft += text;
      return;
    }
    for (const k of keys ?? []) {
      const q = this.questions[this.current]!;
      const maxIdx = q.options.length + 1;
      if (this.mode === "write-in") {
        if (k === "esc") {
          this.mode = "select";
          this.writeInDraft = "";
        } else if (k === "enter") {
          const typed = this.writeInDraft.trim();
          if (q.multiSelect) {
            const labels = q.options.filter((_, i) => this.checked[this.current]!.has(i + 1)).map((o) => o.label);
            this.finalAnswers[this.current] = [...labels, ...(typed ? [typed] : [])].join(", ");
          } else {
            this.finalAnswers[this.current] = typed;
          }
          this.advance();
        }
        continue;
      }
      if (k === "down") this.cursors[this.current] = Math.min(maxIdx, this.cursors[this.current]! + 1);
      else if (k === "up") this.cursors[this.current] = Math.max(1, this.cursors[this.current]! - 1);
      else if (k === "left" && this.current > 0) this.current -= 1;
      else if (k === "right" && this.current + 1 < this.questions.length) this.current += 1;
      else if (k === "esc") this.open = false;
      else if (k === "space" && q.multiSelect) {
        const c = this.cursors[this.current]!;
        if (c <= q.options.length) {
          const set = this.checked[this.current]!;
          if (set.has(c)) set.delete(c);
          else set.add(c);
        }
      } else if (k === "enter") {
        const c = this.cursors[this.current]!;
        if (c === maxIdx) {
          this.mode = "write-in";
          this.writeInDraft = "";
        } else if (q.multiSelect) {
          this.finalAnswers[this.current] = q.options
            .filter((_, i) => this.checked[this.current]!.has(i + 1))
            .map((o) => o.label)
            .join(", ");
          this.advance();
        } else {
          this.selected[this.current] = c;
          this.finalAnswers[this.current] = q.options[c - 1]!.label;
          this.advance();
        }
      }
    }
  }

  io(): AgyAskIO {
    return {
      screen: async () => this.render(),
      input: async (_paneId, text, keys) => this.feed(text, keys),
      sleep: async () => {},
    };
  }
}

describe("agyDialogKind", () => {
  test("질문 선택 화면과 Write-in 화면을 모두 question 으로 구분한다", () => {
    const selectScreen = [
      "Question 1/2: Q1?",
      "> 1. Alpha",
      "  2. Write-in...",
      "  ↑/↓ Navigate · → Next · enter Select · esc Skip",
      "  statusline",
    ].join("\n");
    const writeInScreen = [
      "Question 1/2: Q1?",
      "> 2. Write-in...",
      "  Your answer:",
      "  직접 입력",
      "  enter Submit All · esc Back",
      "  statusline",
    ].join("\n");
    const permScreen = ["  ↑/↓ Navigate · tab Amend · enter Confirm", "  statusline"].join("\n");
    const slashScreen = ["  ↑/↓ Navigate · tab Complete", "  statusline"].join("\n");

    expect(agyDialogKind(selectScreen)).toBe("question");
    expect(agyDialogKind(writeInScreen)).toBe("question");
    expect(agyDialogOpen(writeInScreen)).toBe(true);
    expect(agyDialogKind(permScreen)).toBe("other");
    expect(agyDialogKind(slashScreen)).toBe("none");
  });
});

describe("agyQuestions & agyReader", () => {
  test("ask_question 인자를 AskedQuestion 목록으로 바꾸고, GENERIC 응답이 오면 비운다", () => {
    const questions = agyQuestions({
      questions: [
        { question: "경로는?", options: ["상위 폴더", "하위 폴더"], is_multi_select: false },
        { question: "옵션은?", options: ["A", "B", "C"], is_multi_select: true },
      ],
    });
    expect(questions).toEqual([
      { question: "경로는?", kind: "choice", options: [{ label: "상위 폴더", description: undefined }, { label: "하위 폴더", description: undefined }], multiSelect: false },
      { question: "옵션은?", kind: "choice", options: [{ label: "A", description: undefined }, { label: "B", description: undefined }, { label: "C", description: undefined }], multiSelect: true },
    ]);
    // 같은 질문 글이 둘이면 거부한다.
    expect(
      agyQuestions({
        questions: [
          { question: "중복?", options: ["A"] },
          { question: "중복?", options: ["B"] },
        ],
      }),
    ).toBeUndefined();

    const s = agyReader.init();
    agyReader.feed(
      s,
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-10T06:00:00Z",
        tool_calls: [{ name: "ask_question", args: { questions: [{ question: "Q1?", options: ["A", "B"], is_multi_select: true }] } }],
      },
      1234,
    );
    expect(s.agyAsk?.card).toBe(1234);
    expect(s.agyAsk?.questions[0]?.multiSelect).toBe(true);

    agyReader.feed(s, { type: "GENERIC", created_at: "2026-12-10T06:00:10Z", content: "Created At: ...\nA1: A" }, 2000);
    expect(s.agyAsk).toBeUndefined();
  });
});

describe("parseAgyQuestion", () => {
  test("다중 선택 체크 상태·커서·Write-in 번호·입력 글을 정확히 읽는다", () => {
    const q: AskedQuestion[] = [
      { question: "Q1?", kind: "choice", options: [{ label: "A" }, { label: "B" }], multiSelect: false },
      { question: "Q2?", kind: "choice", options: [{ label: "One" }, { label: "Two" }, { label: "Three" }], multiSelect: true },
    ];
    const tui = new FakeAgyTui(q);
    tui.current = 1;
    tui.checked[1] = new Set([1, 3]);
    tui.cursors[1] = 4;
    const parsed = parseAgyQuestion(tui.render());
    expect(parsed).not.toBeNull();
    expect(parsed!.mode).toBe("select");
    expect(parsed!.current).toBe(2);
    expect(parsed!.total).toBe(2);
    expect(parsed!.cursor).toBe(4);
    expect([...parsed!.checked]).toEqual([1, 3]);
    expect(parsed!.writeInIndex).toBe(4);

    tui.feed(undefined, ["enter"]);
    tui.feed("추가 메모", undefined);
    const wi = parseAgyQuestion(tui.render());
    expect(wi?.mode).toBe("write-in");
    expect(wi?.typed).toBe("추가 메모");
  });
});

describe("decomposeAgyAnswer", () => {
  test("쉼표가 든 선택지와 직접 쓴 글이 섞인 다중 선택 답을 정확히 나눈다", () => {
    const multi: AskedQuestion = {
      question: "어느 것을 고를까요?",
      kind: "choice",
      options: [{ label: "A, B" }, { label: "C" }, { label: "D, E" }],
      multiSelect: true,
    };
    expect(decomposeAgyAnswer(multi, "A, B, D, E, 직접, 메모")).toEqual({ picks: [1, 3], writeIn: "직접, 메모" });
    expect(decomposeAgyAnswer(multi, "A, B, C")).toEqual({ picks: [1, 2], writeIn: "" });
    expect(decomposeAgyAnswer(multi, "첫째 줄\n둘째 줄")).toEqual({ picks: [], writeIn: "첫째 줄 둘째 줄" });

    const single: AskedQuestion = {
      question: "하나만",
      kind: "choice",
      options: [{ label: "Alpha" }, { label: "Beta" }],
      multiSelect: false,
    };
    expect(decomposeAgyAnswer(single, "Beta")).toEqual({ picks: [2], writeIn: "" });
    expect(decomposeAgyAnswer(single, "직접\n입력")).toEqual({ picks: [], writeIn: "직접 입력" });
  });
});

describe("submitAgyAsk", () => {
  const qs: AskedQuestion[] = [
    { question: "Q1 단일?", kind: "choice", options: [{ label: "Alpha" }, { label: "Beta" }, { label: "Gamma" }], multiSelect: false },
    { question: "Q2 다중?", kind: "choice", options: [{ label: "One" }, { label: "Two" }, { label: "Three" }], multiSelect: true },
  ];

  test("복수 질문에서 단일 직접 입력과 다중 선택+직접 입력을 한 번에 제출한다", async () => {
    const tui = new FakeAgyTui(qs);
    await submitAgyAsk("p1", qs, { "Q1 단일?": "직접 쓴 답", "Q2 다중?": "One, Three, 추가 메모" }, tui.io());
    expect(tui.open).toBe(false);
    expect(tui.finalAnswers).toEqual(["직접 쓴 답", "One, Three, 추가 메모"]);
  });

  test("터미널에서 이미 2번 질문의 Write-in 을 열고 체크를 건드려 둔 상태에서도 동기화해 제출한다", async () => {
    const tui = new FakeAgyTui(qs);
    tui.current = 1;
    tui.checked[1] = new Set([2]); // 미리 2번이 체크돼 있음
    tui.cursors[1] = 4;
    tui.mode = "write-in";
    tui.writeInDraft = "쓰다 만 글";
    await submitAgyAsk("p1", qs, { "Q1 단일?": "Beta", "Q2 다중?": "One, Three" }, tui.io());
    expect(tui.open).toBe(false);
    expect(tui.finalAnswers).toEqual(["Beta", "One, Three"]);
  });

  test("질문 창이 이미 닫혔으면 AnswerError('gone') 을 던지고 키를 보내지 않는다", async () => {
    const tui = new FakeAgyTui(qs);
    tui.open = false;
    let sent = 0;
    const io: AgyAskIO = {
      screen: async () => tui.render(),
      input: async () => {
        sent += 1;
      },
      sleep: async () => {},
    };
    await expect(submitAgyAsk("p1", qs, { "Q1 단일?": "Alpha", "Q2 다중?": "One" }, io)).rejects.toMatchObject({ reason: "gone" });
    expect(sent).toBe(0);
  });
});

describe("agyAnswerLanded", () => {
  test("GENERIC 행의 A1 답과 User Skipped 를 구분한다", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agyask-"));
    try {
      const log = join(dir, "transcript_full.jsonl");
      const head = `${JSON.stringify({ type: "PLANNER_RESPONSE", content: "" })}\n`;
      await writeFile(log, head);
      const from = Buffer.byteLength(head);
      expect(await agyAnswerLanded(log, from, "Alpha")).toBeUndefined();

      await writeFile(log, `${head}${JSON.stringify({ type: "GENERIC", content: "Created At: ...\nA1: Alpha\nA2: One, 메모" })}\n`);
      expect(await agyAnswerLanded(log, from, "Alpha")).toBe("yes");

      await writeFile(log, `${head}${JSON.stringify({ type: "GENERIC", content: "Created At: ...\nA1: User Skipped" })}\n`);
      expect(await agyAnswerLanded(log, from, "Alpha")).toBe("no");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("agyAnswerLandedStep 은 새 구간만 증분 스캔하고 마지막 개행 뒤까지 커서를 전진시킨다", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agyask-step-"));
    try {
      const log = join(dir, "transcript_full.jsonl");
      const head = `${JSON.stringify({ type: "PLANNER_RESPONSE", content: "" })}\n`;
      await writeFile(log, head);
      let cursor = Buffer.byteLength(head);

      // 크기 변화 없으면 커서 그대로 undefined.
      expect(await agyAnswerLandedStep(log, cursor, "한글 답")).toEqual({ status: undefined, next: cursor });

      // 관련 없는 완전한 줄 1개 + 개행 없는 미완성 GENERIC 줄 앞부분.
      const otherLine = `${JSON.stringify({ type: "OTHER", content: "진행 중" })}\n`;
      const partialHead = '{"type":"GENERIC","content":"Created At: ...\\nA1: 한글 ';
      await appendFile(log, otherLine + partialHead);

      const step1 = await agyAnswerLandedStep(log, cursor, "한글 답");
      expect(step1.status).toBeUndefined();
      // 완전한 otherLine 뒤까지만 전진하고 미완성 partialHead 는 다음 스텝에 남겨 둔다.
      expect(step1.next).toBe(cursor + Buffer.byteLength(otherLine));
      cursor = step1.next;

      // 같은 크기에서 다시 호출해도 커서 유지.
      expect(await agyAnswerLandedStep(log, cursor, "한글 답")).toEqual({ status: undefined, next: cursor });

      // 미완성 줄의 꼬리가 붙으면 커서 위치부터 이어 읽어 즉시 "yes" 를 찾는다.
      await appendFile(log, '답"}\n');
      const step2 = await agyAnswerLandedStep(log, cursor, "한글 답");
      expect(step2.status).toBe("yes");
      expect(step2.next).toBeGreaterThan(cursor);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
