// 질문 카드(desk-look 의 AskUserQuestion)에 알림에서 답하기.
//
// 무엇을 묻는지는 카드의 표식에 있다(desk-look 0.83.1~, 표식 v1 의 약속). 알림에는 글 칸 하나만 달 수 있으므로 선택지에
// 번호를 붙여 본문에 싣고, 번호나 직접 쓴 글을 받아 여기서 카드의 답으로 바꾼다. 질문이 여럿이면 한 알림에 하나씩 묻고,
// 마지막에 한꺼번에 카드로 보낸다(파이프는 한 번에 모든 답을 받는다). 그사이의 답은 알림이 들고 있다 — 서버는 기억하지 않는다.
import type { AskQuestion } from "../shared/types.ts";
import { isRecord } from "./summary.ts";
import { L, say, type Lang, type Text } from "./text.ts";

export type AskedQuestion = AskQuestion;

/** 표식의 questions 를 읽는다. 하나라도 알 수 없는 모양이면 undefined — 알림에서 답하지 않는다. */
export function askedQuestions(value: unknown): AskedQuestion[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const out: AskedQuestion[] = [];
  for (const q of value) {
    if (!isRecord(q) || typeof q.question !== "string" || !q.question || !Array.isArray(q.options)) return undefined;
    if (q.kind !== "choice" && q.kind !== "text" && q.kind !== "number") return undefined;
    const options: AskedQuestion["options"] = [];
    for (const o of q.options) {
      if (!isRecord(o) || typeof o.label !== "string") return undefined;
      options.push({ label: o.label, description: typeof o.description === "string" ? o.description : undefined });
    }
    const num = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);
    const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
    out.push({ question: q.question, header: str(q.header), description: str(q.description), kind: q.kind, options, multiSelect: q.multiSelect === true, min: num(q.min), max: num(q.max), unit: str(q.unit) });
  }
  // 답은 질문 글로 묶여 간다. 같은 글이 둘이면 가릴 수 없다.
  return new Set(out.map((q) => q.question)).size === out.length ? out : undefined;
}

/**
 * 화면에서 골라 보낸 답이 카드가 받는 모양인지: 질문마다 빈 글이 아닌 답 하나씩, 다른 열쇠는 없고, 숫자 질문은 범위 안의 숫자.
 * 카드(desk-look 의 parseAskReply)는 알아볼 수 없는 답에 엔진의 질문 창을 띄운다 — 그리로 빠지지 않게 보내기 전에 거른다.
 * 알림의 답(readAnswer)과 달리 글을 풀이하지 않는다. 화면은 무엇을 골랐는지 알고 보내므로 "2"는 2번이 아니라 쓴 글 그대로다.
 */
export function fitAnswers(questions: readonly AskedQuestion[], given: unknown): Record<string, string> | undefined {
  if (!isRecord(given) || Object.keys(given).length !== questions.length) return undefined;
  const out: Record<string, string> = {};
  for (const q of questions) {
    const answer = given[q.question];
    if (typeof answer !== "string" || !answer.trim()) return undefined;
    if (q.kind === "number") {
      const value = Number(answer.trim());
      if (!Number.isFinite(value) || (q.min !== undefined && value < q.min) || (q.max !== undefined && value > q.max)) return undefined;
    }
    out[q.question] = answer.trim();
  }
  return out;
}

const squash = (s: string): string => s.replace(/\s+/g, "").toLowerCase();

/**
 * 알림에 쓴 글을 그 질문의 답으로. "2"·"2번"·선택지 이름은 그 선택지, 그 밖의 글은 직접 쓴 답이다.
 * 알 수 없으면 다시 물을 까닭을 돌려준다.
 */
export function readAnswer(q: AskedQuestion, given: string): { answer: string } | { problem: Text } {
  const typed = given.trim();
  if (!typed) return { problem: L("글이 비어 있습니다.", "The reply was empty.") };
  if (q.kind === "number") {
    const found = /^(-?\d+(?:\.\d+)?)/.exec(typed.replace(/,(?=\d{3})/g, ""));
    const rest = found ? typed.replace(/,(?=\d{3})/g, "").slice(found[0].length).trim() : "";
    const value = found ? Number(found[1]) : NaN;
    if (!Number.isFinite(value) || (rest !== "" && squash(rest) !== squash(q.unit ?? ""))) return { problem: L("숫자로 답해 주세요.", "Answer with a number.") };
    if ((q.min !== undefined && value < q.min) || (q.max !== undefined && value > q.max)) {
      const range = `${q.min ?? ""}~${q.max ?? ""}`;
      return { problem: L(`범위(${range}) 안의 숫자로 답해 주세요.`, `Answer with a number within ${range}.`) };
    }
    return { answer: String(value) };
  }
  if (q.kind === "text") return { answer: typed };

  const byLabel = (word: string): number => q.options.findIndex((o) => squash(o.label) === squash(word));
  const pick = (word: string): number | Text | undefined => {
    const marked = /^(?:#(\d{1,3})|(\d{1,3})\s*번\.?)$/.exec(word);
    const bare = /^(\d{1,3})\.?$/.exec(word);
    const at = Number(marked?.[1] ?? marked?.[2] ?? bare?.[1] ?? 0) - 1;
    const label = byLabel(word);
    if (!marked && !bare) return label >= 0 ? label : undefined;
    if (bare && label >= 0 && label !== at) return L(`"${word}"이(가) 번호인지 선택지 이름인지 알 수 없습니다. 몇 번째인지 "2번"처럼 적어 주세요.`, `"${word}" could be a number or an option's name. Type its number like \"#2\".`);
    return q.options[at] ? at : L(`${word} 선택지가 없습니다.`, `There is no option ${word}.`);
  };
  // 이름에 쉼표나 빈칸이 있을 수 있으니 글 전체부터 본다.
  const whole = pick(typed);
  if (typeof whole === "number") return { answer: q.options[whole]!.label };
  if (q.multiSelect) {
    const words = typed.split(/[\s,/·]+/).filter(Boolean);
    const picked = words.map((w) => pick(w.replace(/번(?:이랑|하고|과|,)$/, "번")));
    if (words.length > 1 && picked.every((p) => p !== undefined)) {
      const bad = picked.find((p) => typeof p !== "number");
      if (bad !== undefined) return { problem: bad as Text };
      // 카드와 같게 선택지 순서로 잇는다.
      return { answer: q.options.filter((_, i) => picked.includes(i)).map((o) => o.label).join(", ") };
    }
  }
  // 하나만 고르는 질문에 번호만 여럿이면 글로 보내지 않고 다시 묻는다.
  if (!q.multiSelect && q.kind === "choice" && /^\d{1,3}번?(?:[\s,/·]+\d{1,3}번?)+$/.test(typed)) return { problem: L("하나만 골라 주세요.", "Choose only one.") };
  return whole === undefined ? { answer: typed } : { problem: whole };
}

const clip = (s: string, max: number): string => {
  const flat = s.replace(/\s+/g, " ").trim();
  const chars = [...flat];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : flat;
};
const bytes = (s: string): number => Buffer.byteLength(JSON.stringify(s));

/** 알림에서 읽을 질문 하나: 질문과 번호 붙은 선택지. 넘치면 설명부터 빼고, 그래도 넘치면 줄인다. */
export function askBody(questions: readonly AskedQuestion[], at: number, max: number): string {
  const q = questions[at]!;
  const step = questions.length > 1 ? `(${at + 1}/${questions.length}) ` : "";
  const unit = q.kind === "number" && (q.min !== undefined || q.max !== undefined) ? `\n${q.min ?? ""}~${q.max ?? ""}${q.unit ?? ""}` : "";
  const draw = (ask: number, label: number, about: number): string =>
    [`${step}${clip(q.question, ask)}${unit}`, ...q.options.map((o, i) => `${i + 1}. ${clip(o.label, label)}${about && o.description ? ` — ${clip(o.description, about)}` : ""}`)].join("\n");
  for (const text of [draw(1200, 200, 200), draw(600, 100, 80), draw(400, 100, 0), draw(200, 40, 0)]) if (bytes(text) <= max) return text;
  const chars = [...draw(120, 24, 0)];
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (bytes(`${chars.slice(0, mid).join("")}…`) <= max) lo = mid;
    else hi = mid - 1;
  }
  return `${chars.slice(0, lo).join("")}…`;
}

/** 글 칸 안의 안내. */
export function askHint(q: AskedQuestion, lang: Lang): string {
  if (q.kind === "number") return say(L("숫자", "A number"), lang);
  if (q.kind === "text") return say(L("답", "Your answer"), lang);
  return say(q.multiSelect ? L("번호들(1, 3) 또는 직접 쓴 답", "Numbers (1, 3) or your own answer") : L("번호 또는 직접 쓴 답", "A number or your own answer"), lang);
}
