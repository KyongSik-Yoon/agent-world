// 질문 카드(desk-look 의 AskUserQuestion)를 화면에서 골라 답하는 양식.
//
// 카드는 터미널 안의 그림이라 미리보기로 읽고 번호 키를 눌러 답해 왔다. 카드가 무엇을 묻는지 표식에 실어 주는 판(desk-look
// 0.83.1~)이면 그 질문을 여기서 다시 그려, 선택지를 누르고 직접 쓴 글을 적어 한 번에 보낸다. 답의 모양은 카드가 짓는 것과
// 같다(desk-look 의 answerOf): 하나 고르기는 쓴 글이 있으면 그 글, 여러 개 고르기는 선택지 차례로 이은 뒤 쓴 글.
//
// 고른 것과 쓴 글(초안)은 양식 밖에서 들고 있다 — 스냅샷이 다시 와도, 다른 주민을 보다 돌아와도 남는다.
import type { AskQuestion } from "../shared/types.ts";
import { growCompose, h } from "./dom.ts";
import { t } from "./i18n.ts";

export interface AskDraft {
  /** 질문마다 고른 선택지의 이름. */
  picks: string[][];
  /** 질문마다 직접 쓴 글. */
  text: string[];
  sending: boolean;
}

export function emptyDraft(questions: readonly AskQuestion[]): AskDraft {
  return { picks: questions.map(() => []), text: questions.map(() => ""), sending: false };
}

/** 질문 초안에 고른 선택지나 작성한 글이 하나라도 있는지 판별한다. */
export function hasAskDraftContent(draft: Pick<AskDraft, "picks" | "text">): boolean {
  return draft.picks.some((p) => p.length > 0) || draft.text.some((s) => s.trim().length > 0);
}

/**
 * 저장소에서 읽은 질문 초안을 현재 질문 목록과 대조·정규화해 안전하게 복원한다.
 * - 질문 수가 다르거나 자료형이 손상되었으면 null 을 돌려준다.
 * - 선택지 질문은 현재 선택지 목록에 존재하는 항목만 남기고, 단일 선택은 텍스트 우선·최대 1개로 맞춘다.
 * - sending 상태는 복원 시 항상 false 로 고정한다.
 */
export function restoreAskDraft(
  questions: readonly AskQuestion[],
  saved: { picks?: unknown; text?: unknown } | null | undefined,
): { draft: AskDraft; sanitized: boolean } | null {
  if (!saved || !Array.isArray(saved.picks) || !Array.isArray(saved.text)) return null;
  if (saved.picks.length !== questions.length || saved.text.length !== questions.length) return null;

  const picks: string[][] = [];
  const text: string[] = [];
  let sanitized = false;

  for (let i = 0; i < questions.length; i += 1) {
    const q = questions[i]!;
    const rawPicks = saved.picks[i];
    const rawText = saved.text[i];
    if (!Array.isArray(rawPicks) || !rawPicks.every((v): v is string => typeof v === "string")) return null;
    if (typeof rawText !== "string") return null;

    text.push(rawText);
    if (q.kind !== "choice") {
      if (rawPicks.length > 0) sanitized = true;
      picks.push([]);
      continue;
    }

    const valid = new Set(q.options.map((o) => o.label));
    const seen = new Set<string>();
    const kept: string[] = [];
    for (const label of rawPicks) {
      if (!valid.has(label) || seen.has(label)) {
        sanitized = true;
        continue;
      }
      seen.add(label);
      kept.push(label);
    }

    if (!q.multiSelect) {
      if (rawText.trim()) {
        if (kept.length > 0) sanitized = true;
        picks.push([]);
      } else {
        if (kept.length > 1) sanitized = true;
        picks.push(kept.slice(0, 1));
      }
    } else {
      picks.push(kept);
    }
  }

  const draft: AskDraft = { picks, text, sending: false };
  if (!hasAskDraftContent(draft)) return null;
  return { draft, sanitized };
}

/** 한 질문의 답. 아직 답하지 않았으면 빈 글. */
export function answerOf(q: AskQuestion, picks: readonly string[], text: string): string {
  const typed = text.trim();
  if (q.kind !== "choice") return typed;
  const ordered = q.options.map((o) => o.label).filter((label) => picks.includes(label));
  if (q.multiSelect) return [...ordered, ...(typed ? [typed] : [])].join(", ");
  return typed || ordered[0] || "";
}

/** 숫자 질문의 답이 받을 수 없는 값이면 그 까닭. */
export function numberProblem(q: AskQuestion, text: string): string | null {
  if (q.kind !== "number" || !text.trim()) return null;
  const value = Number(text.trim());
  if (!Number.isFinite(value)) return t("숫자로 답해 주세요.");
  if (q.min !== undefined && value < q.min) return t("{n} 이상이어야 합니다.", { n: q.min });
  if (q.max !== undefined && value > q.max) return t("{n} 이하여야 합니다.", { n: q.max });
  return null;
}

function ownHint(q: AskQuestion): string {
  if (q.kind === "text") return t("답을 적어 주세요");
  if (q.kind === "number") {
    const range = q.min !== undefined || q.max !== undefined ? ` ${q.min ?? ""}~${q.max ?? ""}` : "";
    return `${t("숫자")}${range}${q.unit ? ` (${q.unit})` : ""}`;
  }
  return q.multiSelect ? t("그 밖에 더할 것을 직접 적기") : t("직접 적어 답하기");
}

/**
 * 질문 양식을 짓는다. send 는 질문 글 → 답으로 묶은 것을 받아 보내고, 끝나면(성공이든 실패든) 돌아온다 — 그동안 양식은 잠긴다.
 * canAnswer 가 아니면(보기 전용) 질문과 선택지를 읽기만 한다.
 * onChange 가 주어지면 선택지 토글이나 텍스트 입력으로 초안이 바뀔 때마다 호출한다.
 */
export function askForm(
  questions: readonly AskQuestion[],
  draft: AskDraft,
  canAnswer: boolean,
  send: (answers: Record<string, string>) => Promise<void>,
  onChange?: () => void,
): HTMLElement {
  const form = h("div", { class: "aq-form" });
  const note = h("p", { class: "hint aq-note" });
  const sendBtn = h("button", { class: "btn primary", type: "button" }, h("span", {}, t("답 보내기")));
  const controls: Array<HTMLButtonElement | HTMLTextAreaElement> = [sendBtn];
  const repaint: Array<() => void> = [];

  const answers = (): string[] => questions.map((q, i) => answerOf(q, draft.picks[i]!, draft.text[i]!));
  const sync = (): void => {
    for (const paint of repaint) paint();
    const given = answers();
    const problem = questions.map((q, i) => numberProblem(q, draft.text[i]!)).find((p) => p !== null);
    const left = given.filter((a) => !a).length;
    sendBtn.disabled = draft.sending || left > 0 || problem !== undefined;
    for (const c of controls) if (c !== sendBtn) c.disabled = draft.sending;
    const label = sendBtn.lastElementChild!;
    const text = draft.sending ? t("보내는 중…") : t("답 보내기");
    if (label.textContent !== text) label.textContent = text;
    const say = problem ?? (questions.length > 1 && left > 0 ? t("답하지 않은 질문 {n}개", { n: left }) : "");
    if (note.textContent !== say) note.textContent = say;
    note.hidden = say === "";
  };
  const submit = (): void => {
    if (sendBtn.disabled) return;
    const given = answers();
    draft.sending = true;
    sync();
    void send(Object.fromEntries(questions.map((q, i) => [q.question, given[i]!]))).finally(() => {
      draft.sending = false;
      sync();
    });
  };
  sendBtn.addEventListener("click", submit);
  // 초점이 선택지나 보내기 단추에 있을 때의 Space·Enter 는 그 단추를 누르는 키다. 월드의 단축키(Space 는 장면 끌기라 단추 누름을
  // 막고, Enter 는 herdr 로 이동)로 넘어가지 않게 여기서 멈춘다.
  // Space 는 뗄 때 단추를 누르므로 keyup 도 멈춘다(월드는 keyup 의 기본 동작도 막는다).
  for (const type of ["keydown", "keyup"] as const) {
    form.addEventListener(type, (e) => {
      if ((e.key === "Enter" || e.key === " ") && e.target instanceof HTMLButtonElement) e.stopPropagation();
    });
  }

  questions.forEach((q, i) => {
    const title = h("p", { class: "aq-q", id: `aq-${i}` }, q.question);
    const box = h("div", { class: "aq", role: "group", "aria-labelledby": title.id });
    if (q.header || questions.length > 1) {
      box.append(h("div", { class: "aq-head" }, q.header ? h("span", { class: "aq-tag" }, q.header) : null, questions.length > 1 ? h("span", { class: "aq-step" }, `${i + 1}/${questions.length}`) : null));
    }
    box.append(title);
    if (q.description) box.append(h("p", { class: "aq-desc" }, q.description));

    if (q.kind === "choice") {
      const list = h("div", { class: "aq-opts", role: q.multiSelect ? "group" : "radiogroup", "aria-labelledby": title.id });
      q.options.forEach((o, n) => {
        const mark = h("span", { class: "aq-mark" }, String(n + 1));
        const words = h("span", { class: "aq-words" }, h("b", {}, o.label), o.description ? h("span", {}, o.description) : null);
        const opt = canAnswer ? h("button", { class: "aq-opt", type: "button", role: q.multiSelect ? "checkbox" : "radio", "data-keep-focus": "" }, mark, words) : h("div", { class: "aq-opt" }, mark, words);
        if (opt instanceof HTMLButtonElement) {
          controls.push(opt);
          // 선택지에 초점이 있을 때의 Enter 는 그 선택지를 다시 누르지(고른 것을 풀지) 않고 답을 보낸다 — 마우스로 고르고 Enter 로
          // 보내는 흐름. 아직 답하지 않은 질문이 있으면 아무 일도 없다. 키로 고르는 것은 Space 다.
          opt.addEventListener("keydown", (e) => {
            if (e.key !== "Enter" || e.isComposing) return;
            e.preventDefault();
            submit();
          });
          opt.addEventListener("click", () => {
            const picks = draft.picks[i]!;
            if (q.multiSelect) draft.picks[i] = picks.includes(o.label) ? picks.filter((p) => p !== o.label) : [...picks, o.label];
            else {
              draft.picks[i] = picks.includes(o.label) ? [] : [o.label];
              // 하나만 고르는 질문에서는 쓴 글이 고른 것을 이긴다. 둘 다 남겨 두면 무엇이 가는지 헷갈리므로 고르면 글을 비운다.
              if (draft.picks[i]!.length > 0 && own) {
                draft.text[i] = "";
                own.value = "";
                own.dispatchEvent(new Event("input"));
                return;
              }
            }
            onChange?.();
            sync();
          });
          repaint.push(() => {
            const on = draft.picks[i]!.includes(o.label);
            if (opt.getAttribute("aria-checked") !== String(on)) opt.setAttribute("aria-checked", String(on));
          });
        }
        list.append(opt);
      });
      box.append(list);
    }

    let own: HTMLTextAreaElement | undefined;
    if (canAnswer) {
      own = h("textarea", { rows: "1", placeholder: ownHint(q), "aria-label": `${q.question} — ${ownHint(q)}`, ...(q.kind === "number" ? { inputmode: "decimal" } : {}) });
      own.value = draft.text[i]!;
      const field = own;
      controls.push(field);
      field.addEventListener("input", () => {
        draft.text[i] = field.value;
        // 하나만 고르는 질문에 글을 쓰면 그 글이 답이다 — 고른 표시를 지운다.
        if (q.kind === "choice" && !q.multiSelect && field.value.trim()) draft.picks[i] = [];
        onChange?.();
        sync();
      });
      field.addEventListener("keydown", (e) => {
        // 한글을 조합하는 중의 Enter 는 글자를 확정하는 키다. 화면 자판에는 Shift+Enter 가 없어 터치 기기에서는 단추로 보낸다.
        if (e.key !== "Enter" || e.shiftKey || e.isComposing || matchMedia("(pointer: coarse)").matches) return;
        e.preventDefault();
        submit();
      });
      growCompose(field);
      // 글 칸과 보내기 단추는 한 상자의 바로 아래 자식으로 둔다(음성 받아쓰기 도구가 그래야 한 덩어리로 듣는다).
      box.append(h("div", { class: "compose aq-own" }, field, i === questions.length - 1 ? sendBtn : null));
    }
    form.append(box);
  });
  if (canAnswer) form.append(note);
  sync();
  return form;
}
