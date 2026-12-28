// 변경 읽기 창(diff.ts)의 설명 칸 — MR 설명을 그리고, 문단·항목·표 행에 댓글을 단다.
//
// 손놀림은 크게 보기 창(plan.ts)의 그린 글과 같다: 누르면 고르고 Shift 로 범위, 더블클릭이면 댓글, 키로는 J/K 와 C. 단 댓글은 코드에 단
// 것과 한 묶음으로 에이전트에게만 간다 — MR 에는 남지 않는다. 설명도 그 사이 고쳐질 수 있어, 줄 번호가 아니라 단 때의 글로 자리를 찾는다.
import { type DiffNote, type Row, locate } from "./diff-text.ts";
import { fitCompose, h, icon, unobserveCompose } from "./dom.ts";
import { t } from "./i18n.ts";
import { blockAt, escapeNote, firstShown, nextShown, noteEditor, notePlacer, noteRow, numberPick, rangeOf, tucked, typedNote, unfold } from "./line-notes.ts";
import { type Range, lines, unitAt } from "./plan-text.ts";

interface Hooks {
  /** 지금 적어 둔 댓글 전부(코드에 단 것도 섞여 있다). */
  notes: () => readonly DiffNote[];
  add: (note: DiffNote) => void;
  remove: (note: DiffNote) => void;
  /** 이 칸을 만졌다 — 이제부터 J/K·C 는 이 칸의 것이다. */
  touch: () => void;
}

/** 이 안에서 누른 것은 블록을 고르는 것이 아니다. */
const OWN = "a, button, input, textarea, select, .plan-cmt";
/** `.df-here` 단추는 손가락 기기(pointer: coarse)에서만 보인다 — 데스크톱에서는 숨은 요소의 좌표를 재지 않는다. */
const touchDevice = typeof matchMedia === "function" ? matchMedia("(pointer: coarse)") : undefined;

export class AboutNotes {
  /** 그린 설명의 원문 줄과 그 MR(`MR !12`). MR 이 없으면 비어 있다. */
  private src: Row[] = [];
  private mr = "";
  private units: HTMLElement[] = [];
  private ranges: Range[] = [];
  private cur: number | undefined;
  private anchor: number | undefined;
  private pick: Range | undefined;
  private painted: HTMLElement[] = [];
  private onEls: HTMLElement[] = [];
  private rows: HTMLElement[] = [];
  private edit: HTMLElement | undefined;
  private readonly rowOf = new WeakMap<DiffNote, HTMLElement>();
  /** 손가락으로는 더블클릭이 어렵다 — 고른 블록 끝에 뜨는 댓글 단추. */
  private readonly say = h("button", { class: "btn df-here", type: "button", hidden: "" }, icon("chat"), h("span", {}, t("댓글")));

  constructor(
    private readonly el: HTMLElement,
    private readonly on: Hooks,
    /** 댓글을 달 수 있는지. 읽기만 하는 창이면 고르지도 않는다. */
    private readonly can: boolean,
  ) {
    if (!can) return;
    el.classList.add("notes");
    this.bind();
  }

  get picking(): boolean {
    return this.pick !== undefined;
  }

  /** 화면에 보이고 고를 블록이 있는지 — 아니면 키는 코드의 것이다. */
  get ready(): boolean {
    return this.can && this.units.length > 0 && this.el.clientHeight > 0;
  }

  /** 위에 걸린 글의 자리를 적어 두고, 폭이 바뀐 뒤 그 글을 같은 높이로 되돌리는 함수를 준다. */
  mark(): () => void {
    const el = this.el.clientHeight > 0 ? this.units[firstShown(this.el, this.units)] : undefined;
    const y = el?.getBoundingClientRect().top;
    return () => {
      if (el?.isConnected && y !== undefined && this.el.clientHeight > 0) this.el.scrollTop += el.getBoundingClientRect().top - y;
    };
  }

  /** 설명을 새로 그린다. 적던 댓글은 같은 글을 찾아 옮기고, 그 글이 사라졌으면 단 댓글로 남긴다. */
  draw(nodes: Array<Node | string>, text = "", mr = ""): void {
    const typed = this.edit?.querySelector("textarea")?.value ?? "";
    const focused = document.activeElement;
    const away = this.edit?.contains(focused) === false;
    const writing = this.pick && this.noteOf(this.pick, typed);
    const top = this.el.scrollTop;
    unobserveCompose(this.edit);
    this.src = text ? lines(text).map((l, i) => ({ k: "ctx", n: i + 1, t: l })) : [];
    this.mr = mr;
    this.el.replaceChildren(...nodes);
    if (this.can) this.el.append(this.say);
    this.units = [...this.el.querySelectorAll<HTMLElement>("[data-l]")];
    this.ranges = this.units.map(rangeOf);
    this.cur = this.anchor = this.pick = this.edit = undefined;
    this.painted = [];
    this.onEls = [];
    this.rows = [];
    const at = writing && this.find(writing);
    if (at) this.pick = at;
    else if (writing && typed.trim()) this.on.add({ ...writing, body: typed.trim() });
    this.decorate();
    if (at && this.edit) {
      const input = (this.edit as HTMLElement).querySelector("textarea")!;
      input.value = typed;
      fitCompose(input);
    }
    // 새로 놓은 칸은 초점을 잡는다. 다른 칸에 적던 중이었으면 돌려준다.
    if (at && away && focused instanceof HTMLElement) queueMicrotask(() => focused.focus({ preventScroll: true }));
    else if (writing && !at && !away) this.el.focus({ preventScroll: true });
    this.paint();
    this.el.scrollTop = top;
  }

  private noteOf(r: Range, body: string): DiffNote {
    return { path: "", mr: this.mr, rows: this.src.slice(r.from - 1, r.to), body };
  }

  /** 댓글을 단 글이 지금 설명의 어디인지. 다른 MR 에 단 것이거나 그 글이 고쳐졌으면 없다. */
  private find(note: DiffNote): Range | undefined {
    const at = note.mr === this.mr && this.units.length ? locate(note, this.src) : undefined;
    return at && { from: at[0] + 1, to: at[1] + 1 };
  }

  // ── 고르기 ─────────────────────────────────────────────────────────

  private bind(): void {
    let kept: { anchor: number; cur: number; at: number } | undefined;
    this.el.addEventListener("click", (e) => {
      const over = e.target as Element;
      // 코드 링크는 옆 칸으로 데려간다.
      if (over.closest("a")) return;
      this.on.touch();
      const sel = window.getSelection();
      if ((sel && !sel.isCollapsed && !e.shiftKey) || over.closest(OWN)) return;
      const num = numberPick(over, this.pick);
      if (num) return this.setPick(num.pick);
      const block = blockAt(over);
      if (!block) {
        kept = undefined;
        this.cur = this.anchor = undefined;
        return this.paint();
      }
      if (e.shiftKey && this.cur !== undefined) {
        sel?.removeAllRanges();
        this.anchor ??= this.cur;
        kept = undefined;
      } else {
        // 넓힌 범위 안을 더블클릭하면 첫 클릭이 범위를 접는다 — 뒤따르는 dblclick 이 되살리게 잠깐 들고 있는다.
        if (e.detail === 1) kept = this.anchor !== undefined && this.cur !== undefined && this.painted.includes(block) ? { anchor: this.anchor, cur: this.cur, at: performance.now() } : undefined;
        this.anchor = undefined;
      }
      this.cur = rangeOf(block).from;
      this.paint();
      // 누른 제목이 초점을 쥐고 있으면 J/K 로 옮긴 뒤의 Enter 도 그 제목을 여닫는다.
      if (block.tagName === "SUMMARY") this.el.focus({ preventScroll: true });
    });
    this.el.addEventListener("dblclick", (e) => {
      const over = e.target as Element;
      const block = over.closest(OWN) || over.closest(".code .ln[data-n]") ? null : blockAt(over);
      if (!block) return;
      window.getSelection()?.removeAllRanges();
      if (kept && performance.now() - kept.at < 600) ({ anchor: this.anchor, cur: this.cur } = kept);
      else {
        this.cur = rangeOf(block).from;
        this.anchor = undefined;
      }
      kept = undefined;
      this.open();
    });
    this.say.addEventListener("click", () => this.open());
    // 접는 글을 펴고 접으면 그 아래가 밀린다. toggle 은 위로 올라오지 않아 내려갈 때 받는다.
    this.el.addEventListener("toggle", () => this.placeSay(), true);
  }

  private index(line: number): number {
    return unitAt(this.ranges, line);
  }

  private visible(el: HTMLElement | undefined): boolean {
    if (!el || tucked(el)) return false;
    const box = this.el.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    return r.bottom > box.top + 4 && r.top < box.bottom - 4;
  }

  /** 커서를 한 블록 옮긴다. 커서가 없거나 굴려서 화면 밖에 두었으면 지금 보이는 첫 블록에 놓는다. */
  move(dir: 1 | -1, extend: boolean): void {
    const u = this.units;
    if (!u.length) return;
    const at = this.cur === undefined ? -1 : this.index(this.cur);
    const fresh = at < 0 || !this.visible(u[at]);
    const i = fresh ? firstShown(this.el, u) : nextShown(u, at, dir);
    if (!extend || fresh) this.anchor = undefined;
    else this.anchor ??= this.cur;
    this.cur = this.ranges[i]!.from;
    this.paint();
    this.nearest(u[i]!);
  }

  /** 커서가 보이면 그 자리에 댓글 칸을 연다. 접는 글의 제목이면 펴거나 접는다. 한 일이 없으면 false. */
  enter(): boolean {
    const el = this.cur === undefined ? undefined : this.units[this.index(this.cur)];
    if (!el || !this.visible(el)) return false;
    if (el.tagName === "SUMMARY") el.click();
    else this.open();
    return true;
  }

  /** 커서 자리(넓혔으면 그 범위)에 댓글 칸을 연다. */
  open(): void {
    const u = this.units;
    if (!u.length) return;
    if (this.cur === undefined || !this.visible(u[this.index(this.cur)])) {
      this.anchor = undefined;
      this.cur = this.ranges[firstShown(this.el, u)]!.from;
    }
    this.paint();
    const rs = this.painted.map(rangeOf);
    this.anchor = undefined;
    this.setPick({ from: Math.min(...rs.map((r) => r.from)), to: Math.max(...rs.map((r) => r.to)) });
  }

  setPick(pick: Range | undefined): void {
    this.pick = pick;
    this.decorate();
    this.placeSay();
    if (!pick) this.el.focus({ preventScroll: true });
  }

  /** 커서(와 넓힌 범위)를 칠한다 — 다시 그리지 않고 클래스만 옮긴다. */
  private paint(): void {
    for (const el of this.painted) el.classList.remove("cur");
    this.painted = [];
    if (this.cur !== undefined && this.units.length) {
      const b = this.index(this.cur);
      const a = this.anchor === undefined ? b : this.index(this.anchor);
      this.painted = this.units.slice(Math.min(a, b), Math.max(a, b) + 1);
      for (const el of this.painted) el.classList.add("cur");
    }
    this.placeSay();
  }

  private placeSay(): void {
    if (!touchDevice?.matches) {
      this.say.hidden = true;
      return;
    }
    const end = this.painted.at(-1);
    this.say.hidden = !end || this.pick !== undefined || tucked(end);
    if (!end || this.say.hidden) return;
    // 항목 안에 든 댓글이나 딸린 목록은 그 항목의 글이 아니다 — 글이 끝나는 곳에 둔다.
    const inner = end.tagName === "LI" ? end.querySelector(":scope > .plan-cmt, :scope > ul, :scope > ol") : null;
    const y = inner ? inner.getBoundingClientRect().top : end.getBoundingClientRect().bottom;
    this.say.style.top = `${Math.round(y - this.el.getBoundingClientRect().top + this.el.scrollTop)}px`;
  }

  /** 보이는 데까지만 굴린다. scrollIntoView 는 바깥(창)까지 굴릴 수 있다. */
  private nearest(el: HTMLElement): void {
    const box = this.el.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    if (r.top < box.top + 8) this.el.scrollTop -= box.top + 8 - r.top;
    else if (r.bottom > box.bottom - 8) this.el.scrollTop += Math.min(r.bottom - box.bottom + 8, r.top - box.top - 8);
  }

  // ── 댓글 ───────────────────────────────────────────────────────────

  /** 단 댓글과 적는 칸을 제자리에 둔다. 설명은 다시 그리지 않는다. */
  decorate(): void {
    // 적던 칸을 떼었다 붙이면 글과 초점을 잃는다 — 같은 자리를 고른 것이면 그대로 둔다.
    const { pick } = this;
    const spot = pick && `${pick.from}-${pick.to}`;
    const keep = spot && this.edit?.isConnected && this.edit.dataset.at === spot ? this.edit : undefined;
    const typed = this.edit?.querySelector("textarea")?.value;
    if (!keep) unobserveCompose(this.edit);
    for (const el of this.rows) if (el !== keep) el.remove();
    this.rows = keep ? [keep] : [];
    this.edit = keep;
    for (const el of this.onEls) el.classList.remove("on");
    this.onEls = [];
    const place = notePlacer(this.units, this.ranges, keep);
    const light = (r: Range): void => {
      this.units.forEach((el, i) => {
        const u = this.ranges[i]!;
        if (u.from > r.to || u.to < r.from || el.classList.contains("on")) return;
        el.classList.add("on");
        this.onEls.push(el);
      });
    };
    const lost: HTMLElement[] = [];
    for (const note of this.on.notes()) {
      if (note.mr === undefined) continue;
      const row = noteRow(undefined, note.body, () => this.on.remove(note));
      this.rowOf.set(note, row);
      const at = this.find(note);
      if (at) {
        light(at);
        place(at.to, row);
        this.rows.push(row);
        continue;
      }
      // 설명이 고쳐져 그 글이 없다. 댓글은 살려 두고, 무엇에 단 말인지 그 글을 함께 보인다.
      row.classList.add("lost");
      row.title = t("지금 설명에 없는 글입니다. 단 때의 글을 그대로 인용해 보냅니다.");
      row.querySelector(".say")!.prepend(h("code", {}, note.rows.at(-1)?.t.trim() || " "));
      lost.push(row);
    }
    if (lost.length) {
      const box = h("div", { class: "df-lost" }, ...lost);
      this.el.prepend(box);
      this.rows.push(box);
    }
    if (!pick) return;
    light(pick);
    if (keep) return;
    this.edit = noteEditor(undefined, {
      add: (body) => {
        const note = this.noteOf(pick, body);
        this.pick = undefined;
        this.on.add(note);
        this.setPick(undefined);
      },
      cancel: () => this.setPick(undefined),
      reveal: () => this.reveal(),
    });
    this.edit.dataset.at = spot!;
    if (typed) this.edit.querySelector("textarea")!.value = typed;
    place(pick.to, this.edit);
    this.rows.push(this.edit);
  }

  /** 적던 댓글을 단 것으로 남긴다 — 창이 닫히면 적던 칸이 사라진다. */
  keepEdit(): void {
    const { pick } = this;
    if (!pick) return;
    const body = typedNote(this.edit);
    this.pick = undefined;
    if (body) this.on.add(this.noteOf(pick, body));
    this.setPick(undefined);
  }

  /** 댓글 칸이 열려 있을 때 누른 Esc. */
  escape(e: Event): void {
    escapeNote(e, this.edit, this.el, () => this.setPick(undefined));
  }

  /** 열린 댓글 칸이 가려지지 않게 굴린다. */
  reveal(): void {
    if (this.edit?.isConnected) this.nearest(this.edit);
  }

  /** 단 댓글이 보이게 굴린다. */
  show(note: DiffNote): void {
    const row = this.rowOf.get(note);
    if (!row?.isConnected) return;
    unfold(row);
    this.el.scrollTop += row.getBoundingClientRect().top - (this.el.getBoundingClientRect().top + this.el.clientHeight * 0.4);
  }
}
