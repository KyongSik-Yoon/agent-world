// Antigravity CLI(`agy`)의 내장 `ask_question` 질문 창에 화면 양식·알림에서 답하기.
//
// agy 는 `ask_question` 을 부른 즉시 `transcript_full.jsonl` 의 PLANNER_RESPONSE 에 질문·선택지·다중선택 여부를 기록하고
// 터미널 입력창 자리에 `Question 1/N: …` 대화상자를 띄운다(1.5.27 실측). 외부에서 답을 꽂아 넣는 공식 API 나 파이프 계약이
// 없으므로, 화면 텍스트를 읽어 현재 질문 번호·커서·체크 상태를 동기화하면서 `pane.send_input` 키 시퀀스로 안전하게 제출하고,
// 이어서 로그의 GENERIC 결과 행(`A1: …`)으로 도착까지 확인한다.
import { open } from "node:fs/promises";

import type { AskedQuestion } from "./ask.ts";
import { AnswerError } from "./asking.ts";
import { agyDialogKind } from "./dialog.ts";
import { herdrInput, herdrScreen } from "./herdr.ts";
import { isRecord, str } from "./summary.ts";

/** agy `ask_question` 호출 인자(`args`)에서 질문 양식용 목록을 꺼낸다. */
export function agyQuestions(args: unknown): AskedQuestion[] | undefined {
  if (!isRecord(args) || !Array.isArray(args.questions) || args.questions.length === 0) return undefined;
  const out: AskedQuestion[] = [];
  for (const raw of args.questions) {
    if (!isRecord(raw)) return undefined;
    const question = str(raw.question)?.trim();
    if (!question || !Array.isArray(raw.options) || raw.options.length === 0) return undefined;
    const options: AskedQuestion["options"] = [];
    for (const o of raw.options) {
      const label = typeof o === "string" ? o.trim() : isRecord(o) ? str(o.label)?.trim() : undefined;
      if (!label) return undefined;
      options.push({ label, description: isRecord(o) ? str(o.description) : undefined });
    }
    out.push({
      question,
      kind: "choice",
      options,
      multiSelect: raw.is_multi_select === true,
    });
  }
  return new Set(out.map((q) => q.question)).size === out.length ? out : undefined;
}

export interface AgyQuestionScreen {
  mode: "select" | "write-in";
  /** 1-based 현재 질문 번호. */
  current: number;
  /** 전체 질문 수. */
  total: number;
  /** 1-based 현재 커서(`>`) 항목 번호. */
  cursor: number;
  /** 1-based 현재 체크된(`[x]`) 항목 번호들(다중 선택). */
  checked: Set<number>;
  /** 화면에 보인 `Write-in...` 항목 번호(스크롤로 안 보이면 undefined). */
  writeInIndex?: number;
  /** `Write-in` 입력창(`Your answer:` 아래)에 현재 찍힌 글. */
  typed?: string;
}

const HEADER_RE = /^\s*Question\s+(\d+)\/(\d+):/;
const OPTION_RE = /^\s*(>)?\s*(\d+)\.\s*(.*)$/;
const SELECT_HINT_RE = /^\s*↑\/↓ Navigate\b.*\besc Skip\b/i;
const WRITEIN_HINT_RE = /^\s*enter Submit(?:\s+All)?\s*·\s*esc Back\s*$/i;
const WRITEIN_PROMPT_RE = /^\s*Your answer:\s*$/i;
const WRITEIN_LABEL_RE = /^Write-in\.\.\.$/i;

/** 터미널 화면 텍스트에서 현재 떠 있는 agy 질문 창의 상태를 읽는다. 질문 창이 아니면 null. */
export function parseAgyQuestion(screen: string): AgyQuestionScreen | null {
  if (agyDialogKind(screen) !== "question") return null;
  const lines = screen.split(/\r?\n/);

  // 가장 아래쪽의 안내 줄을 찾는다(그 밑은 상태줄).
  let hintAt = -1;
  let mode: "select" | "write-in" = "select";
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    if (SELECT_HINT_RE.test(line)) {
      hintAt = i;
      mode = "select";
      break;
    }
    if (WRITEIN_HINT_RE.test(line)) {
      hintAt = i;
      mode = "write-in";
      break;
    }
  }
  if (hintAt < 0) return null;

  // 안내 줄 위에서 가장 가까운 `Question cur/total:` 머리줄을 찾는다.
  let headAt = -1;
  let current = 0;
  let total = 0;
  for (let i = hintAt - 1; i >= 0; i -= 1) {
    const m = HEADER_RE.exec(lines[i]!);
    if (m) {
      headAt = i;
      current = Number(m[1]);
      total = Number(m[2]);
      break;
    }
  }
  if (headAt < 0 || current < 1 || total < 1 || current > total) return null;

  let bodyEnd = hintAt;
  let typed: string | undefined;
  if (mode === "write-in") {
    let promptAt = -1;
    for (let i = hintAt - 1; i > headAt; i -= 1) {
      if (WRITEIN_PROMPT_RE.test(lines[i]!)) {
        promptAt = i;
        break;
      }
    }
    if (promptAt < 0) return null;
    bodyEnd = promptAt;
    typed = lines
      .slice(promptAt + 1, hintAt)
      .map((l) => l.trim())
      .filter(Boolean)
      .join(" ");
  }

  let cursor = 0;
  const checked = new Set<number>();
  let writeInIndex: number | undefined;
  for (let i = headAt + 1; i < bodyEnd; i += 1) {
    const m = OPTION_RE.exec(lines[i]!);
    if (!m) continue;
    const num = Number(m[2]);
    if (!Number.isInteger(num) || num < 1) continue;
    if (m[1] === ">") cursor = num;
    const rest = m[3]!.trim();
    if (/^\[x\]\s/i.test(rest)) checked.add(num);
    if (WRITEIN_LABEL_RE.test(rest)) writeInIndex = num;
  }
  if (cursor < 1) return null;

  return { mode, current, total, cursor, checked, writeInIndex, typed };
}

/** Write-in 입력창은 한 줄 입력이라 줄바꿈을 공백으로 접는다 — 개행이 들어가면 중간에 Enter 로 조기 제출된다. */
export function flattenWriteIn(text: string): string {
  return text.replace(/[\r\n]+/g, " ").trim();
}

export interface DecomposedAnswer {
  /** 1-based 선택지 번호들(오름차순). */
  picks: number[];
  /** Write-in 에 직접 넣을 글(없으면 빈 문자열). */
  writeIn: string;
}

/**
 * 양식·알림에서 합쳐져 온 답 문자열을 agy 선택지 번호들과 Write-in 글로 되돌린다.
 * 선택지 이름 자체에 `, ` 가 들어 있을 수 있으므로 단순 split 대신 옵션 순서대로 접두 일치를 탐색한다.
 */
export function decomposeAgyAnswer(q: AskedQuestion, answer: string): DecomposedAnswer {
  const trimmed = answer.trim();
  if (!q.multiSelect) {
    const idx = q.options.findIndex((o) => o.label === trimmed);
    return idx >= 0 ? { picks: [idx + 1], writeIn: "" } : { picks: [], writeIn: flattenWriteIn(trimmed) };
  }

  const labels = q.options.map((o) => o.label);
  let bestExact: number[] | undefined;
  let bestPartial: { picks: number[]; writeIn: string } | undefined;
  let visited = 0;
  const MAX_VISITS = 1024;

  const walk = (from: number, rest: string, picks: number[]): void => {
    if (bestExact || visited >= MAX_VISITS) return;
    visited += 1;
    if (rest === "") {
      bestExact = [...picks];
      return;
    }
    for (let i = from; i < labels.length; i += 1) {
      const label = labels[i]!;
      if (rest === label) {
        picks.push(i + 1);
        walk(i + 1, "", picks);
        picks.pop();
        if (bestExact) return;
      } else if (rest.startsWith(`${label}, `)) {
        picks.push(i + 1);
        walk(i + 1, rest.slice(label.length + 2), picks);
        picks.pop();
        if (bestExact) return;
      }
    }
    const writeIn = flattenWriteIn(rest);
    if (writeIn && (!bestPartial || picks.length > bestPartial.picks.length)) {
      bestPartial = { picks: [...picks], writeIn };
    }
  };

  walk(0, trimmed, []);
  if (bestExact) return { picks: bestExact, writeIn: "" };
  if (bestPartial) return bestPartial;
  return { picks: [], writeIn: flattenWriteIn(trimmed) };
}

export interface AgyAskIO {
  screen: (paneId: string) => Promise<string>;
  input: (paneId: string, text: string | undefined, keys: string[] | undefined) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
}

const DEFAULT_IO: AgyAskIO = {
  screen: herdrScreen,
  input: herdrInput,
  sleep: (ms) => Bun.sleep(ms),
};

const POLL_MS = 60;
const STEP_WAIT_MS = 2_000;
const CLOSE_WAIT_MS = 4_000;
const MAX_WRITEIN_CHARS = 8_000;

const compact = (s: string): string => s.replace(/\s+/g, "");

/**
 * agy 내장 질문 창에 모든 질문의 답을 차례로 입력하고 제출한다.
 * 사용자가 터미널에서 이미 커서를 옮겼거나 다른 질문으로 넘어가 있었더라도 화면을 읽어 상태를 맞춘 뒤 제출한다.
 * 중간에 질문 창이 닫히면 즉시 중단해 일반 입력창에 엉뚱한 키가 들어가지 않게 한다.
 */
export async function submitAgyAsk(
  paneId: string,
  questions: readonly AskedQuestion[],
  answers: Record<string, string>,
  io: AgyAskIO = DEFAULT_IO,
): Promise<void> {
  const plan = questions.map((q) => {
    const raw = answers[q.question] ?? "";
    const dec = decomposeAgyAnswer(q, raw);
    if (dec.writeIn.length > MAX_WRITEIN_CHARS) throw new AnswerError("too_long");
    return dec;
  });

  const read = async (): Promise<AgyQuestionScreen | null> => parseAgyQuestion(await io.screen(paneId));
  const waitFor = async <T>(timeoutMs: number, check: (s: AgyQuestionScreen | null) => T | false): Promise<T | undefined> => {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const got = check(await read());
      if (got !== false) return got;
      if (Date.now() >= until) return undefined;
      await io.sleep(POLL_MS);
    }
  };

  const initial = await read();
  if (!initial || initial.total !== questions.length) throw new AnswerError("gone");
  let state: AgyQuestionScreen = initial;

  // 터미널에서 Write-in 칸을 열어 둔 상태였다면 Esc 로 빠져나와 깨끗한 선택 상태로 맞춘다(Esc 는 Write-in 만 취소하고 질문은 닫지 않는다).
  if (state.mode === "write-in") {
    await io.input(paneId, undefined, ["esc"]);
    const next = await waitFor(STEP_WAIT_MS, (s) => (s && s.mode === "select" ? s : false));
    if (!next) throw new AnswerError("gone");
    state = next;
  }

  // 이미 뒤 질문에 가 있었다면 1번 질문까지 되돌린다.
  while (state.current > 1) {
    const target = state.current - 1;
    await io.input(paneId, undefined, ["left"]);
    const next = await waitFor(STEP_WAIT_MS, (s) => (s && s.mode === "select" && s.current === target ? s : false));
    if (!next) throw new AnswerError("short");
    state = next;
  }

  const moveCursor = async (qi: number, target: number): Promise<AgyQuestionScreen> => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (state!.cursor === target) return state!;
      const delta = target - state!.cursor;
      const key = delta > 0 ? "down" : "up";
      await io.input(paneId, undefined, Array<string>(Math.abs(delta)).fill(key));
      const next = await waitFor(STEP_WAIT_MS, (s) => {
        if (!s || s.current !== qi + 1 || s.mode !== "select") return false;
        return s.cursor === target ? s : false;
      });
      if (next) return (state = next);
      const cur = await read();
      if (!cur || cur.current !== qi + 1 || cur.mode !== "select") throw new AnswerError("gone");
      state = cur;
    }
    throw new AnswerError("short");
  };

  const enterWriteIn = async (qi: number, writeInIdx: number, text: string): Promise<void> => {
    state = await moveCursor(qi, writeInIdx);
    await io.input(paneId, undefined, ["enter"]);
    const opened = await waitFor(STEP_WAIT_MS, (s) => (s && s.current === qi + 1 && s.mode === "write-in" ? s : false));
    if (!opened) throw new AnswerError("short");
    state = opened;

    await io.input(paneId, text, undefined);
    // 긴 글은 한 줄에서 잘리거나 줄바꿈될 수 있으므로 공백을 접은 앞·뒷조각 중 하나가 보이면 입력이 닿은 것으로 본다.
    const probe = compact(text).slice(-16);
    if (probe) {
      const echoed = await waitFor(STEP_WAIT_MS, (s) => {
        if (!s || s.current !== qi + 1 || s.mode !== "write-in") return false;
        return compact(s.typed ?? "").includes(probe) ? s : false;
      });
      if (!echoed) throw new AnswerError("short");
      state = echoed;
    }
    await io.input(paneId, undefined, ["enter"]);
  };

  for (let qi = 0; qi < questions.length; qi += 1) {
    const q = questions[qi]!;
    const { picks, writeIn } = plan[qi]!;
    if (!state || state.current !== qi + 1 || state.mode !== "select") throw new AnswerError("gone");
    const writeInIdx = state.writeInIndex ?? q.options.length + 1;

    if (!q.multiSelect) {
      if (picks.length === 1) {
        state = await moveCursor(qi, picks[0]!);
        await io.input(paneId, undefined, ["enter"]);
      } else {
        await enterWriteIn(qi, writeInIdx, writeIn);
      }
    } else {
      const want = new Set(picks);
      for (let idx = 1; idx <= q.options.length; idx += 1) {
        if (state.checked.has(idx) === want.has(idx)) continue;
        state = await moveCursor(qi, idx);
        await io.input(paneId, undefined, ["space"]);
        const toggled = await waitFor(STEP_WAIT_MS, (s) => {
          if (!s || s.current !== qi + 1 || s.mode !== "select") return false;
          return s.checked.has(idx) === want.has(idx) ? s : false;
        });
        if (!toggled) throw new AnswerError("short");
        state = toggled;
      }
      if (writeIn) {
        await enterWriteIn(qi, writeInIdx, writeIn);
      } else {
        // 다중 선택에서 Write-in 줄에 커서가 있으면 Enter 가 제출 대신 Write-in 창을 연다 — 일반 항목으로 옮긴 뒤 제출한다.
        if (state.cursor === writeInIdx) state = await moveCursor(qi, 1);
        await io.input(paneId, undefined, ["enter"]);
      }
    }

    if (qi + 1 < questions.length) {
      const next = await waitFor(STEP_WAIT_MS, (s) => (s && s.mode === "select" && s.current === qi + 2 ? s : false));
      if (!next) throw new AnswerError("short");
      state = next;
    } else {
      const closed = await waitFor(CLOSE_WAIT_MS, (s) => (s === null ? true : false));
      if (!closed) throw new AnswerError("short");
    }
  }
}

const MAX_LANDED_SCAN = 4 * 1024 * 1024;
const NEWLINE = 0x0a;

/**
 * agy 질문 창에 보낸 답이 실제로 `transcript_full.jsonl` 에 기록됐는지 from 바이트 이후 늘어난 구간만 읽어 확인한다.
 * 답이 아직 안 나왔으면 마지막 개행(`\n`) 뒤 바이트 위치까지 `next` 를 전진시켜 다음 폴링에서 이미 읽은 줄을 중복 파싱하지 않는다.
 * agy 는 답을 받으면 `type: "GENERIC"` 행의 content 에 `A1: <답>\nA2: <답>` 을 적고, 취소(Esc)하면 `A1: User Skipped` 를 적는다.
 */
export async function agyAnswerLandedStep(
  logPath: string,
  from: number,
  firstAnswer: string,
): Promise<{ status: "yes" | "no" | undefined; next: number }> {
  let file;
  try {
    file = await open(logPath, "r");
  } catch {
    return { status: undefined, next: from };
  }
  try {
    const size = (await file.stat()).size;
    if (size <= from || size - from > MAX_LANDED_SCAN) return { status: undefined, next: from };
    const length = size - from;
    const buf = Buffer.allocUnsafe(length);
    let got = 0;
    while (got < length) {
      const { bytesRead } = await file.read(buf, got, length - got, from + got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    const slice = got === length ? buf : buf.subarray(0, got);
    const lastNl = slice.lastIndexOf(NEWLINE);
    const next = lastNl >= 0 ? from + lastNl + 1 : from;
    const expected = flattenWriteIn(firstAnswer);
    const probe = expected.slice(0, 64);
    for (const line of slice.toString("utf8").split("\n")) {
      if (!line.includes('"GENERIC"')) continue;
      let row: unknown;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isRecord(row) || row.type !== "GENERIC" || typeof row.content !== "string") continue;
      const m = /^A1:\s*(.+)$/m.exec(row.content);
      if (!m) continue;
      const answer = m[1]!.trim();
      if (answer === "User Skipped") return { status: "no", next: from + slice.length };
      if (!probe || answer.includes(probe)) return { status: "yes", next: from + slice.length };
      return { status: "no", next: from + slice.length };
    }
    return { status: undefined, next };
  } catch {
    return { status: undefined, next: from };
  } finally {
    await file.close();
  }
}

/**
 * agy 질문 창에 보낸 답이 실제로 `transcript_full.jsonl` 에 기록됐는지 from 바이트 이후 행으로 확인한다.
 * agy 는 답을 받으면 `type: "GENERIC"` 행의 content 에 `A1: <답>\nA2: <답>` 을 적고, 취소(Esc)하면 `A1: User Skipped` 를 적는다.
 */
export async function agyAnswerLanded(logPath: string, from: number, firstAnswer: string): Promise<"yes" | "no" | undefined> {
  return (await agyAnswerLandedStep(logPath, from, firstAnswer)).status;
}
