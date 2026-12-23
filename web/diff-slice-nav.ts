// 변경 읽기 창(diff.ts)의 덩어리 목록(왼쪽 칸)과, 지금 어느 덩어리를 보는지 적는 코드 위의 띠.
//
// 번호와 말은 에이전트의 답에 적힌 그대로다 — 답에서 "2번"이라고 부른 것을 여기서도 2번으로 찾는다.
import type { Cut } from "./diff-slices.ts";
import { h, icon, inline } from "./dom.ts";
import { t } from "./i18n.ts";

interface Hooks {
  pick: (i: number) => void;
  /** 이전(-1)·다음(1) 덩어리로. */
  step: (dir: 1 | -1) => void;
  /** 덩어리에서 나와 변경 전체로. */
  whole: () => void;
}

/** 누르는 줄 안이라 링크는 글로만 둔다. */
const plain = (text: string): string => text.replace(/\[([^\]]+)\]\([^)\s]+\)/g, "$1");

function say(cls: string, text: string): HTMLElement {
  const el = h("span", { class: cls });
  inline(el, plain(text));
  return el;
}

export function counts(add: number, del: number): HTMLElement[] {
  return [...(add ? [h("span", { class: "add" }, `+${add}`)] : []), ...(del ? [h("span", { class: "del" }, `−${del}`)] : [])];
}

export class SliceNav {
  readonly list = h("nav", { class: "df-slices", "aria-label": t("덩어리") });
  readonly band = h("div", { class: "df-band", hidden: "" });
  private items: Array<{ el: HTMLElement; badge: HTMLElement }> = [];
  private cuts: readonly Cut[] = [];

  constructor(private readonly on: Hooks) {}

  /** moved: 나눈 뒤에 코드가 바뀌어 적힌 줄이 어긋났을 수 있다. */
  draw(cuts: readonly Cut[], moved: boolean): void {
    this.cuts = cuts;
    this.items = cuts.map((c, i) => {
      const badge = h("span", { class: "df-notes", hidden: "" });
      const title = c.n === 0 ? t("나머지") : (c.name ?? c.what);
      const more = c.n === 0 ? t("어느 덩어리에도 들지 않은 변경입니다.") : c.name ? c.what : "";
      const body = [h("span", { class: "no" }, c.n === 0 ? "+" : String(c.n)), say("nm", title), badge, h("span", { class: "ct" }, ...counts(c.add, c.del)), more ? say("more", more) : null];
      if (c.at.size === 0) return { el: h("div", { class: "df-slice none" }, ...body, h("span", { class: "more" }, t("답에 코드의 자리가 없거나 이 변경에 없는 파일입니다."))), badge };
      const el = h("button", { class: "df-slice", type: "button" }, ...body);
      el.addEventListener("click", () => this.on.pick(i));
      return { el, badge };
    });
    this.list.replaceChildren(...(moved ? [h("p", { class: "df-moved" }, t("나눈 뒤에 코드가 바뀌어, 덩어리의 줄이 조금 어긋날 수 있습니다."))] : []), ...this.items.map((x) => x.el));
  }

  /** 지금 보는 덩어리. 변경 전체를 보는 중이면 띠를 걷는다. */
  at(k: number | undefined, prev: boolean): void {
    for (const [i, { el }] of this.items.entries()) {
      el.classList.toggle("cur", i === k);
      if (i === k) el.setAttribute("aria-current", "true");
      else el.removeAttribute("aria-current");
    }
    const c = k === undefined ? undefined : this.cuts[k];
    this.band.hidden = !c;
    if (!c) return;
    const button = (cls: string, title: string, run: () => void, ...inner: Node[]): HTMLButtonElement => {
      const b = h("button", { class: `btn ${cls}`, type: "button", title, "aria-label": title }, ...inner);
      b.addEventListener("click", run);
      return b;
    };
    const back = button("icon", t("이전 덩어리 (←)"), () => this.on.step(-1), icon("left"));
    back.disabled = !prev;
    const what = h("div", { class: "what" }, h("b", {}, c.n === 0 ? t("나머지") : `${c.n}/${this.cuts.filter((x) => x.n > 0).length}`), " ", say("", c.n === 0 ? t("어느 덩어리에도 들지 않은 변경입니다.") : c.name ? `${c.name} — ${c.what}` : c.what));
    this.band.replaceChildren(
      back,
      what,
      h("span", { class: "ct" }, ...counts(c.add, c.del)),
      button("whole", t("변경 전체를 봅니다"), () => this.on.whole(), icon("diff"), h("span", {}, t("변경 전체"))),
      button("primary", t("봤다고 표시하고 다음 덩어리로 갑니다 (→)"), () => this.on.step(1), h("span", {}, t("다음")), icon("right")),
    );
    const el = this.items[k!]!.el;
    // 목록이 숨어 있으면 굴리지 않는다. scrollIntoView 는 바깥(창)까지 굴릴 수 있어 목록만 움직인다.
    if (this.list.clientHeight === 0) return;
    const box = this.list.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    if (r.top < box.top) this.list.scrollTop += r.top - box.top;
    else if (r.bottom > box.bottom) this.list.scrollTop += r.bottom - box.bottom;
  }

  mark(seen: (i: number) => boolean): void {
    for (const [i, { el }] of this.items.entries()) el.classList.toggle("seen", seen(i));
  }

  notes(n: readonly number[]): void {
    for (const [i, { badge }] of this.items.entries()) {
      badge.hidden = !n[i];
      badge.textContent = n[i] ? String(n[i]) : "";
    }
  }
}
