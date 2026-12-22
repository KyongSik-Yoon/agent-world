// 줄에 단 댓글과 댓글을 적는 칸 — 크게 보기 창(plan.ts)과 변경 읽기 창(diff.ts)이 같은 것을 쓴다. 다는 손놀림이 창마다 달라지지
// 않게 한 벌만 둔다(Enter 로 달기, Shift+Enter 줄바꿈, 취소·Esc 로 접기).
import { h, icon } from "./dom.ts";
import { t } from "./i18n.ts";

/** 단 댓글 하나. where 는 줄 범위. */
export function noteRow(where: string, body: string, onDelete: () => void): HTMLElement {
  const del = h("button", { class: "btn icon", type: "button", title: t("댓글 지우기"), "aria-label": t("댓글 지우기") }, icon("trash"));
  del.addEventListener("click", onDelete);
  return h("div", { class: "plan-cmt" }, h("span", { class: "where" }, where), h("span", { class: "say" }, body), del);
}

/** 댓글을 적는 칸. 화면에 놓인 뒤 초점을 잡고, 놓이거나 글이 늘어 높이가 바뀔 때마다 onReveal 을 부른다. */
export function noteEditor(where: string, on: { add: (body: string) => void; cancel: () => void; reveal: () => void }): HTMLElement {
  const input = h("textarea", { class: "rv-note", rows: "1", placeholder: t("{lines} 줄에 댓글 — Enter 로 달기", { lines: where }), "aria-label": t("줄 댓글") });
  const add = (): void => {
    const body = input.value.trim();
    if (body) on.add(body);
  };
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
  queueMicrotask(() => {
    input.focus({ preventScroll: true });
    on.reveal();
  });
  return h("div", { class: "plan-cmt edit" }, input, ok, cancel);
}
