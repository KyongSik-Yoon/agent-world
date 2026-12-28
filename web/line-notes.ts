// 줄에 단 댓글과 댓글을 적는 칸, 그린 글(prose)에서 댓글을 달 블록 찾기 — 크게 보기 창(plan.ts)과 변경 읽기 창(diff.ts·diff-about.ts)이
// 같은 것을 쓴다. 다는 손놀림이 창마다 달라지지 않게 한 벌만 둔다(Enter 로 달기, Shift+Enter 줄바꿈, 취소·Esc 로 접기).
import { fitCompose, growCompose, h, icon } from "./dom.ts";
import { t } from "./i18n.ts";
import { type Range, span, unitAt } from "./plan-text.ts";

const narrow = typeof matchMedia === "function" ? matchMedia("(max-width: 760px)") : undefined;
const narrowOrTouch = typeof matchMedia === "function" ? matchMedia("(max-width: 760px), (pointer: coarse)") : undefined;

/** 아래 글 칸의 안내 문구. 휴대폰 폭에서는 한 줄에 들어가는 짧은 것을 쓴다 — 빈 칸의 높이는 안내 문구의 줄 수를 따라간다. */
export function footHint(full: string, short: string): string {
  return narrow?.matches ? short : full;
}

/** 댓글 칸의 안내 문구. 휴대폰·손가락 기기에는 짧은 것을 쓴다. */
function noteHint(where: string | undefined): string {
  if (narrowOrTouch?.matches) return where ? t("{lines}줄 댓글", { lines: where }) : t("댓글 적기");
  return where ? t("{lines} 줄에 댓글 — Enter 로 달기", { lines: where }) : t("이 글에 댓글 — Enter 로 달기");
}

/** 단 댓글 하나. where 는 줄 범위 — 줄 번호를 볼 수 없는 자리면 비운다. */
export function noteRow(where: string | undefined, body: string, onDelete: () => void): HTMLElement {
  const del = h("button", { class: "btn icon", type: "button", title: t("댓글 지우기"), "aria-label": t("댓글 지우기") }, icon("trash"));
  del.addEventListener("click", onDelete);
  return h("div", { class: "plan-cmt" }, where ? h("span", { class: "where" }, where) : null, h("span", { class: "say" }, body), del);
}

/** 댓글 칸에 적던 글. 빈칸뿐이면 비어 있다. */
export function typedNote(edit: HTMLElement | undefined): string {
  return edit?.querySelector("textarea")?.value.trim() ?? "";
}

/**
 * 댓글 칸이 열린 창에서 누른 Esc(dialog 의 cancel). 빈 칸이면 접는다(fold). 적던 글이 있으면 글은 두고 초점만 본문(home)으로
 * 옮긴다. 초점이 이미 밖이면 창이 닫히게 둔다 — 적던 글은 창이 닫힐 때 댓글로 남긴다.
 */
export function escapeNote(e: Event, edit: HTMLElement | undefined, home: HTMLElement, fold: () => void): void {
  const typed = typedNote(edit) !== "";
  if (typed && !edit!.contains(document.activeElement)) return;
  e.preventDefault();
  if (typed) home.focus({ preventScroll: true });
  else fold();
}

/** 댓글을 적는 칸. 화면에 놓인 뒤 초점을 잡고, 놓이거나 글이 늘어 높이가 바뀔 때마다 onReveal 을 부른다. */
export function noteEditor(where: string | undefined, on: { add: (body: string) => void; cancel: () => void; reveal: () => void }): HTMLElement {
  const input = h("textarea", { rows: "1", placeholder: noteHint(where), "aria-label": t("줄 댓글") });
  const add = (): void => {
    const body = input.value.trim();
    if (body) on.add(body);
  };
  // 높이를 먼저 맞춘 뒤 굴린다 — 거꾸로면 늘어난 만큼 칸이 가린다.
  growCompose(input);
  input.addEventListener("input", on.reveal);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      add();
    }
  });
  const ok = h("button", { class: "btn primary", type: "button" }, t("달기"));
  ok.addEventListener("click", add);
  const cancel = h("button", { class: "btn", type: "button" }, t("취소"));
  cancel.addEventListener("click", on.cancel);
  // 키로 열면 커서가 화면 끝에 있을 수 있다 — 칸이 잘리지 않게 보이는 데까지만 굴린다.
  // 부른 쪽이 옮겨 적은 글(범위를 넓히거나 다시 그린 칸)도 이때는 들어와 있어 높이를 함께 맞춘다.
  queueMicrotask(() => {
    fitCompose(input);
    input.focus({ preventScroll: true });
    on.reveal();
  });
  return h("div", { class: "plan-cmt edit" }, h("div", { class: "compose" }, input, h("div", { class: "compose-acts" }, ok, cancel)));
}

// ── 그린 글의 블록 ─────────────────────────────────────────────────────
// prose 에 base 를 주면 문단·항목·표 행·코드마다 원문 줄 범위(data-l·data-e)가 붙는다. 그 블록이 댓글을 다는 단위다.

/** 블록의 원문 줄 범위. */
export function rangeOf(el: HTMLElement): Range {
  return { from: Number(el.dataset.l), to: Number(el.dataset.e) };
}

/** 누른 자리의 블록. 항목 사이의 빈 곳은 어느 항목도 아니다. */
export function blockAt(over: Element): HTMLElement | null {
  return over.matches("ul, ol") ? null : over.closest<HTMLElement>("[data-l]");
}

/**
 * 코드 상자의 줄 번호를 눌렀으면 이제 고를 범위. 그 상자에서 고르던 것이 있으면 거기까지 넓히고, 하나만 고른 줄을 다시 누르면 놓는다
 * (pick 이 비어 온다). 줄 번호를 누른 것이 아니면 undefined.
 */
export function numberPick(over: Element, pick: Range | undefined): { pick?: Range } | undefined {
  const row = over.closest(".code .ln[data-n]")?.parentElement;
  if (!row?.dataset.l) return undefined;
  const at = rangeOf(row);
  if (pick?.from === at.from && pick.to === at.to) return {};
  const rows = row.closest(".code")!.querySelectorAll<HTMLElement>(".df-row[data-l]");
  const same = pick && pick.from >= rangeOf(rows[0]!).from && pick.to <= rangeOf(rows[rows.length - 1]!).to;
  return { pick: same ? { from: Math.min(pick.from, at.from), to: Math.max(pick.to, at.to) } : at };
}

/** 고른 줄을 부르는 번호: 줄 곁에 번호가 보이면 그 번호(코드 상자에서는 그 파일의 줄 번호), 아니면 글의 줄 번호. */
export function lineLabel(units: readonly HTMLElement[], ranges: readonly Range[], r: Range): string {
  const own = units.filter((_, i) => ranges[i]!.from <= r.to && ranges[i]!.to >= r.from);
  const seen = own.flatMap((el) => el.querySelector<HTMLElement>(":scope > .ln")?.dataset.n ?? []);
  if (seen.length === 0 || own.some((el) => el.parentElement !== own[0]!.parentElement)) return span(r);
  return seen[0] === seen.at(-1) ? seen[0]! : `${seen[0]}–${seen.at(-1)}`;
}

/** 접힌 `<details>` 속의 블록인지. 그런 블록은 자리를 재면 엉뚱한 값이 나온다. 제목 줄은 접혀 있어도 보인다. */
export function tucked(el: HTMLElement): boolean {
  const from = el.tagName === "SUMMARY" ? el.parentElement?.parentElement : el;
  return !!from?.closest("details:not([open])");
}

/** el 이 든 `<details>` 를 모두 편다. */
export function unfold(el: HTMLElement): void {
  for (let up = el.closest("details"); up; up = up.parentElement?.closest("details") ?? null) up.open = true;
}

/** at 에서 dir 쪽으로 보이는 다음 블록의 차례. 접힌 속은 건너뛰고, 더 없으면 제자리다. */
export function nextShown(units: readonly HTMLElement[], at: number, dir: 1 | -1): number {
  for (let i = at + dir; units[i]; i += dir) if (!tucked(units[i]!)) return i;
  return at;
}

/** 칸 안에서 위에 걸린 첫 블록의 차례. 보이는 것이 없으면 0. */
export function firstShown(pane: HTMLElement, all: readonly HTMLElement[]): number {
  const units = all.filter((el) => !tucked(el));
  const box = pane.getBoundingClientRect();
  const top = box.top + 4;
  const bottom = box.bottom - 4;
  let lo = 0;
  let hi = units.length;
  let hitTop = Infinity;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const r = units[mid]!.getBoundingClientRect();
    if (r.bottom > top) {
      hi = mid;
      hitTop = r.top;
    } else {
      lo = mid + 1;
    }
  }
  return lo < units.length && hitTop < bottom ? all.indexOf(units[lo]!) : 0;
}

/**
 * 댓글을 그 줄이 든 블록 밑에 놓는 함수를 만든다. 표의 행 사이에는 끼울 수 없어 표 아래에, 항목은 그 안(딸린 목록 앞)에 둔다.
 * 접힌 글 속이면 그 글을 편다 — 단 댓글이 안 보이면 사라진 줄 안다. 같은 자리의 것은 놓은 차례대로 잇는다. keep 은 떼지 않고 둔 적는 칸 — 같은 항목의 댓글은 그 위에 온다.
 */
export function notePlacer(units: readonly HTMLElement[], ranges: readonly Range[], keep?: HTMLElement): (line: number, row: HTMLElement) => void {
  const tail = new Map<Element, ChildNode>();
  return (line, row) => {
    const el = units[unitAt(ranges, line)]!;
    const host = el.tagName === "TR" ? (el.closest(".table") ?? el) : el;
    const prev = tail.get(host);
    const sub = el.tagName === "LI" ? el.querySelector(":scope > ul, :scope > ol") : null;
    if (prev) prev.after(row);
    else if (keep && keep.parentElement === el) keep.before(row);
    else if (sub) sub.before(row);
    else if (el.tagName === "LI") el.append(row);
    else host.after(row);
    tail.set(host, row);
    unfold(row);
  };
}
