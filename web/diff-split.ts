// 변경 읽기 창(diff.ts)의 크기와 두 칸의 비율 — 창을 크게 보기, 가운데 선을 끌어 나누기, 한쪽 접기.
//
// 상태 창의 손잡이(detail.ts)와 같은 손놀림이다: 끌면 폭이 바뀌고 두 번 누르면 처음 비율로 돌아간다. 끝까지 끌면 그쪽 칸이 접히고,
// 접힌 자리에 남는 띠를 누르면 도로 펴진다. 나눈 자리는 px 가 아니라 비율로 적어 둔다 — 창을 크게 하거나 다른 모니터로 옮겨도 그대로다.
// 덩어리·파일 목록과 설명은 알맞은 폭이 달라 따로 기억한다. 좁은 화면은 한 번에 한 칸만 보이므로 이 모두가 없다(style.css).
import { h, icon, store, stored } from "./dom.ts";
import { t } from "./i18n.ts";

export type Side = "slices" | "files" | "about";
const SIDES: readonly Side[] = ["slices", "files", "about"];
/** 접은 칸: 왼쪽(덩어리·파일·설명)이거나 오른쪽(코드). */
export type Fold = "side" | "code";

type Back = Record<Fold, () => void>;

interface Hooks {
  side: () => Side;
  /** 폭이 바뀌면 줄이 다시 접혀 글이 밀린다. 지금 읽던 자리를 적어 두고, 칸마다 그 자리로 되돌리는 함수를 준다. */
  hold: () => Back;
  /** 접고 펴거나 창 크기를 바꾼 뒤. */
  done: () => void;
}

const SPLIT_KEY = "agent-world.diff-split";
const BIG_KEY = "agent-world.diff-big";
/** 여기까지 좁히면 접는다. 펼친 칸의 가장 좁은 폭은 스타일이 정한다. */
const FOLD_SIDE_PX = 130;
const FOLD_CODE_PX = 190;
/** 이만큼 움직여야 끈 것이다 — 누르다 흔들린 것은 누른 것으로 친다. */
const SLOP_PX = 3;

export class DiffSplit {
  readonly grip = h("div", { class: "df-grip", role: "separator", "aria-orientation": "vertical" });
  /** 접힌 칸의 자리에 남는 띠. */
  private readonly rail = h("button", { class: "df-rail", type: "button" });
  readonly foldBtn = h("button", { class: "df-tuck", type: "button", title: t("왼쪽 칸을 접습니다 (B)"), "aria-label": t("왼쪽 칸 접기") }, icon("chevron"));
  readonly bigBtn = h("button", { class: "btn icon df-big", type: "button" });
  private ratio: Partial<Record<Side, number>> = {};
  private folded: Fold | undefined;
  private big = false;
  /** 마지막으로 그린 띠의 상태 키(`folded:side`) — 같으면 DOM 을 다시 만들지 않는다. */
  private railKey = "";
  /** 접은 칸을 접기 전의 자리로 되돌리는 함수. 숨은 칸은 자리를 잴 수 없어 펼 때까지 들고 있는다. */
  private tucked: (() => void) | undefined;

  constructor(
    private readonly dlg: HTMLElement,
    private readonly on: Hooks,
  ) {
    this.grip.append(this.rail);
    this.grip.title = t("끌어서 폭 조절 · 끝까지 끌면 접기 · 두 번 눌러 처음 비율로");
    this.foldBtn.addEventListener("click", () => this.fold("side"));
    this.bigBtn.addEventListener("click", () => this.toggleBig());
    this.bind();
    try {
      const saved = JSON.parse(stored(SPLIT_KEY) ?? "{}") as Record<string, unknown> | null;
      for (const key of SIDES) {
        const n = Number(saved?.[key]);
        if (n > 0 && n < 100) this.ratio[key] = n;
      }
      if (saved?.fold === "side") this.folded = "side";
    } catch {
      // 못 읽으면 처음 비율이다.
    }
    this.big = stored(BIG_KEY) === "1";
    this.paintBig();
  }

  /** 접은 칸. 다 펴져 있으면 없다. */
  get at(): Fold | undefined {
    return this.folded;
  }

  toggleBig(): void {
    const back = this.on.hold();
    this.big = !this.big;
    store(BIG_KEY, this.big ? "1" : null);
    this.paintBig();
    this.settle(back);
    this.on.done();
  }

  private settle(back: Back): void {
    back.side();
    back.code();
    if (this.folded) this.tucked ??= back[this.folded];
    else {
      this.tucked?.();
      this.tucked = undefined;
    }
  }

  private paintBig(): void {
    const label = this.big ? t("창을 처음 크기로 (F)") : t("창을 화면에 꽉 차게 (F)");
    this.dlg.classList.toggle("big", this.big);
    this.bigBtn.title = label;
    this.bigBtn.setAttribute("aria-label", label);
    this.bigBtn.replaceChildren(icon(this.big ? "shrink" : "expand"));
  }

  /** 한쪽을 접거나(fold) 둘 다 편다(undefined). */
  fold(to: Fold | undefined): void {
    if (this.folded === to) return;
    const back = this.on.hold();
    this.folded = to;
    this.paint();
    this.settle(back);
    this.save();
    this.on.done();
  }

  /** 왼쪽 칸이 바뀌면 띠의 이름도 바뀐다. */
  paint(): void {
    const { dlg, folded } = this;
    const grid = this.grip.parentElement;
    for (const key of SIDES) {
      const n = this.ratio[key];
      if (n === undefined) grid?.style.removeProperty(`--df-${key}`);
      else grid?.style.setProperty(`--df-${key}`, `${n}%`);
    }
    if (folded) dlg.dataset.fold = folded;
    else delete dlg.dataset.fold;
    this.rail.hidden = !folded;
    if (!folded) return;
    const side = this.on.side();
    const railKey = `${folded}:${side}`;
    if (this.railKey === railKey) return;
    this.railKey = railKey;
    const name = folded === "code" ? t("코드") : { slices: t("덩어리"), files: t("파일"), about: t("설명") }[side];
    this.rail.title = t("{name} 칸을 폅니다", { name });
    this.rail.replaceChildren(icon("chevron"), h("span", {}, name));
  }

  /** 코드를 접은 것은 적어 두지 않는다 — 다음에 열었을 때 바뀐 코드가 안 보이면 고장으로 읽힌다. */
  private save(): void {
    const kept = { ...this.ratio, ...(this.folded === "side" ? { fold: "side" } : {}) };
    store(SPLIT_KEY, Object.keys(kept).length ? JSON.stringify(kept) : null);
  }

  private bind(): void {
    const { grip } = this;
    let drag: { x: number; width: number; from: number; side: Side; ratio: number | undefined; fold: Fold | undefined; back: Back } | undefined;
    let moved = false;
    let x = 0;
    let frame = 0;
    const place = (): void => {
      frame = 0;
      if (!drag) return;
      const px = drag.from + x - drag.x;
      this.folded = px < FOLD_SIDE_PX ? "side" : drag.width - px < FOLD_CODE_PX ? "code" : undefined;
      // 접히는 동안에는 끌기 전의 비율을 들고 있는다 — 펴면 그 비율로 돌아온다.
      this.ratio[drag.side] = this.folded ? drag.ratio : Math.round((px / drag.width) * 1000) / 10;
      this.paint();
      this.settle(drag.back);
    };
    grip.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || !grip.parentElement) return;
      e.preventDefault();
      grip.setPointerCapture(e.pointerId);
      const box = grip.parentElement.getBoundingClientRect();
      const side = this.on.side();
      const from = this.folded === "side" ? 0 : this.folded === "code" ? box.width : grip.getBoundingClientRect().left - box.left;
      moved = false;
      x = e.clientX;
      drag = { x, width: box.width, from, side, ratio: this.ratio[side], fold: this.folded, back: this.on.hold() };
    });
    grip.addEventListener("pointermove", (e) => {
      if (!drag) return;
      x = e.clientX;
      if (!moved && Math.abs(x - drag.x) < SLOP_PX) return;
      moved = true;
      grip.classList.add("on");
      // perf-ok: 가운데 선을 끄는 동안만, 포인터 움직임을 한 장으로 모은다
      frame ||= requestAnimationFrame(place);
    });
    const end = (): void => {
      if (!drag) return;
      if (frame) {
        cancelAnimationFrame(frame);
        place();
      }
      const { fold, side, width } = drag;
      drag = undefined;
      grip.classList.remove("on");
      if (!moved) return;
      // 한계에 걸려 실제로 그려진 비율을 적어 둔다 — 끈 거리가 아니라.
      if (!this.folded) this.ratio[side] = Math.round(((grip.getBoundingClientRect().left - grip.parentElement!.getBoundingClientRect().left) / width) * 1000) / 10;
      this.save();
      if (this.folded !== fold) this.on.done();
    };
    grip.addEventListener("pointerup", end);
    grip.addEventListener("pointercancel", end);
    grip.addEventListener("lostpointercapture", end);
    // 띠는 눌러서도(글쇠로도) 편다. 끌고 놓은 뒤에 따라오는 click 은 누른 것이 아니다.
    grip.addEventListener("click", () => {
      if (!moved) this.fold(undefined);
      moved = false;
    });
    grip.addEventListener("dblclick", () => {
      if (this.folded) return;
      const back = this.on.hold();
      delete this.ratio[this.on.side()];
      this.paint();
      this.settle(back);
      this.save();
    });
  }
}
