// 리뷰 보고를 읽고, 고칠 항목을 골라 보내는 창.
//
// desk-review 의 simplify-review 는 결과를 터미널 옆 패널에 그린다 — 휴대폰에서는 그 패널을 볼 수 없다. 보고는 로그에
// 도구 입력으로 남으므로(server/review.ts) 받아서 따로 그린다. 위에서부터 사람이 정할 것(남은 결함) → 이미 된 것 →
// 버린 것 순이다. 남은 결함과 넘긴 정리는 골라서 "고쳐 줘" 지시로 그 pane 에 보낸다.
import { composeWithLeadingSlash, parseLeadingSlash } from "../shared/slash.ts";
import type { AgentView, ReviewItem, ReviewReport } from "../shared/types.ts";
import { get } from "./api.ts";
import { fitCompose, growCompose, h, icon, prose, unobserveCompose } from "./dom.ts";
import { t } from "./i18n.ts";
import { SkillPicker, supportsSkills } from "./skills.ts";

/** 의견을 다는 자리: 보고 안의 항목 차례, 또는 글 묶음. */
type NoteKey = number | "unverified" | "next";

type Group = "found" | "review-fixed" | "skipped" | "simplify-fixed" | "dismissed";

const GROUPS: ReadonlyArray<{ key: Group; title: () => string; color: string; open: boolean; pick: boolean }> = [
  { key: "found", title: () => t("남은 결함"), color: "var(--blocked)", open: true, pick: true },
  { key: "review-fixed", title: () => t("리뷰에서 고친 것"), color: "var(--done)", open: true, pick: false },
  { key: "skipped", title: () => t("넘긴 정리"), color: "var(--working)", open: false, pick: true },
  { key: "simplify-fixed", title: () => t("정리한 것"), color: "var(--done)", open: false, pick: false },
  { key: "dismissed", title: () => t("버린 지적"), color: "var(--idle)", open: false, pick: false },
];

function groupOf(item: ReviewItem): Group {
  if (item.stage === "simplify") return item.status === "fixed" ? "simplify-fixed" : "skipped";
  return item.status === "fixed" ? "review-fixed" : item.status === "found" ? "found" : "dismissed";
}

/** 지시에 싣는 한 줄 — 에이전트가 보고의 어느 항목인지 알아볼 만큼만. */
function oneLine(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const chars = [...flat];
  return chars.length <= max ? flat : `${chars.slice(0, max - 1).join("")}…`;
}

export class ReviewReader {
  private dlg: HTMLDialogElement | undefined;
  private body: HTMLElement | undefined;
  private foot: HTMLElement | undefined;
  private agent: AgentView | undefined;
  /** 지금 보여 주는(또는 받아 오는 중인) 보고의 시각. */
  private at = 0;
  /** 체크한 항목(보고 안의 차례)과, 그 고름이 어느 보고의 것인지. */
  private readonly picked = new Set<number>();
  private pickedFor = 0;
  /** 항목·글 묶음마다 적은 의견(키: 항목 차례 또는 "unverified"·"next"). 지시에 그 항목 바로 아래로 붙는다. */
  private readonly notes = new Map<NoteKey, string>();
  private sending = false;
  private sendBtn: HTMLButtonElement | undefined;
  private note: HTMLTextAreaElement | undefined;
  private slashBadge: HTMLElement | undefined;
  private skills: SkillPicker | undefined;
  private report: ReviewReport | undefined;
  private error: HTMLElement | undefined;
  /** 닫힌 뒤에 부른다. */
  onClose: (() => void) | undefined;
  /** 이 월드가 pane 에 지시를 보낼 수 있는지(보기 전용이 아닌지). */
  canSend: () => boolean = () => false;
  /** 고를 항목을 담은 지시를 보낸다. 실패하면 던진다 — 창은 열어 둔다. */
  onSend: ((a: AgentView, text: string) => Promise<void>) | undefined;

  get isOpen(): boolean {
    return this.dlg !== undefined;
  }

  open(a: AgentView): void {
    if (!a.review) return;
    this.dlg?.close();
    this.agent = a;
    // 앞 창에서 적던 말·보내던 상태는 이 창의 것이 아니다 — 다른 에이전트에게 새어 가지 않게 비운다.
    this.pickedFor = 0;
    this.sending = false;
    this.note = this.sendBtn = this.error = this.report = this.slashBadge = this.skills = undefined;
    const close = h("button", { class: "btn icon", type: "button", title: t("닫기"), "aria-label": t("닫기") }, icon("close"));
    const body = h("div", { class: "plan-body rv-body", tabindex: "-1" }, h("p", { class: "plan-wait" }, t("리뷰 보고를 읽는 중…")));
    const foot = h("footer", { class: "plan-foot rv-foot" });
    const dlg = h("dialog", { class: "dlg plan-dlg rv-dlg" }, h("header", {}, icon("search"), h("div", { class: "names" }, h("b", {}, t("리뷰 — {title}", { title: a.title })), h("span", {}, "desk-review")), close), body, foot);
    this.dlg = dlg;
    this.body = body;
    this.foot = foot;
    close.addEventListener("click", () => dlg.close());
    dlg.addEventListener("click", (e) => {
      if (e.target !== dlg) return;
      const box = dlg.getBoundingClientRect();
      if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) dlg.close();
    });
    // 이 안에서 누른 키는 월드의 단축키도, 터미널로 가는 입력도 아니다. Ctrl/⌘+Enter 는 바로 보낸다.
    dlg.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if ((e.code === "Enter" || e.code === "NumpadEnter" || e.key === "Enter") && (e.ctrlKey || e.metaKey) && !e.isComposing) {
        this.skills?.close();
        e.preventDefault();
        void this.send();
      }
    });
    dlg.addEventListener("cancel", (e) => {
      if (!this.skills?.isOpen) return;
      e.preventDefault();
      this.skills.close();
    });
    dlg.addEventListener("close", () => {
      unobserveCompose(dlg);
      dlg.remove();
      if (this.dlg !== dlg) return;
      this.skills?.close();
      this.dlg = this.body = this.foot = this.agent = undefined;
      this.note = this.sendBtn = this.error = this.report = this.slashBadge = this.skills = undefined;
      this.onClose?.();
    });
    document.body.append(dlg);
    dlg.showModal();
    body.focus();
    this.load(a.review);
  }

  /** 새 스냅샷에 맞춘다: 보고가 없어졌으면(세션이 바뀌었다) 닫고, 새 보고면 다시 읽는다. */
  sync(agents: readonly AgentView[]): void {
    if (!this.dlg || !this.agent) return;
    const a = agents.find((x) => x.id === this.agent!.id);
    if (!a?.review) this.dlg.close();
    else {
      this.agent = a;
      if (a.review !== this.at) this.load(a.review);
    }
  }

  private load(at: number): void {
    const { dlg, body, agent } = this;
    if (!dlg || !body || !agent) return;
    this.at = at;
    void get<ReviewReport>(`/api/review?agent=${encodeURIComponent(agent.id)}`)
      .then((report) => {
        if (this.dlg !== dlg || this.at !== at) return;
        this.render(report);
      })
      .catch((e: Error) => {
        if (this.dlg !== dlg || this.at !== at) return;
        if (body.querySelector(".plan-wait")) body.replaceChildren(h("p", { class: "plan-wait" }, t("리뷰 보고를 읽지 못했습니다."), " ", e.message));
      });
  }

  private render(report: ReviewReport): void {
    const { body, foot } = this;
    if (!body || !foot) return;
    const canPick = this.canSend() && this.onSend !== undefined;
    const by = new Map<Group, number[]>();
    report.items.forEach((item, i) => {
      const g = groupOf(item);
      by.set(g, [...(by.get(g) ?? []), i]);
    });
    // 처음 열 때 남은 결함은 모두 골라 둔다 — 대개 그것을 고치라고 답한다. 넘긴 정리는 일부러 남긴 것이라 비워 둔다.
    if (this.pickedFor !== report.at) {
      this.pickedFor = report.at;
      this.picked.clear();
      this.notes.clear();
      for (const i of by.get("found") ?? []) this.picked.add(i);
    }

    const counts = h("div", { class: "rv-counts" });
    for (const g of GROUPS) {
      const n = by.get(g.key)?.length ?? 0;
      if (n === 0 && g.key !== "found") continue;
      const chip = h("span", { class: "rv-count" }, g.title(), h("b", {}, String(n)));
      chip.style.setProperty("--c", g.color);
      counts.append(chip);
    }
    const out: Node[] = [h("div", { class: "prose rv-summary" }, prose(report.summary)), counts];

    for (const g of GROUPS) {
      const idx = by.get(g.key) ?? [];
      // 남은 결함은 없어도 적는다 — 고칠 것이 없다는 것이 이 보고에서 가장 먼저 알고 싶은 것이다.
      if (idx.length === 0 && g.key !== "found") continue;
      const list = h("div", { class: "rv-list" });
      if (idx.length === 0) list.append(h("p", { class: "rv-none" }, t("없음")));
      for (const i of idx) list.append(this.item(report.items[i]!, i, g, canPick && g.pick, canPick));
      const sec = h("details", { class: "rv-group" }, h("summary", {}, h("span", {}, g.title()), h("b", {}, String(idx.length))), list);
      sec.style.setProperty("--c", g.color);
      sec.open = g.open;
      out.push(sec);
    }
    if (report.unverified) out.push(this.text("unverified", t("확인 못 한 것"), report.unverified, canPick));
    if (report.next) out.push(this.text("next", t("다음 할 일"), report.next, canPick));

    // 다시 받은 보고면 읽던 자리를 지킨다.
    const top = body.scrollTop;
    body.replaceChildren(...out);
    body.scrollTop = top;
    this.renderFoot(report, canPick);
  }

  /** 확인 못 한 것·다음 할 일 같은 글 묶음. 여기에도 의견을 달 수 있다. */
  private text(key: "unverified" | "next", title: string, body: string, canNote: boolean): HTMLElement {
    const head = h("div", { class: "rv-text-head" }, h("h4", {}, title));
    const sec = h("section", { class: "rv-text" }, head, h("div", { class: "prose" }, prose(body)));
    if (canNote) this.noteable(sec, head, key, title);
    return sec;
  }

  /** 의견 단추를 `at` 에 달고, 누르면 `box` 맨 아래에 그 항목의 의견 칸을 연다. 적은 말이 있으면 칸을 열어 둔 채 그린다. */
  private noteable(box: HTMLElement, at: HTMLElement, key: NoteKey, name: string): void {
    const label = t("이 항목에 의견 달기");
    const btn = h("button", { class: "btn icon rv-say", type: "button", title: label, "aria-label": `${label} — ${name}` }, icon("chat"));
    let area: HTMLTextAreaElement | undefined;
    const mark = (): void => btn.setAttribute("aria-pressed", String(area !== undefined));
    const openNote = (focus: boolean): void => {
      if (!area) {
        const input = h("textarea", { class: "rv-note rv-item-note", rows: "1", placeholder: t("이 항목에 대한 의견"), "aria-label": `${t("의견")} — ${name}` });
        input.value = this.notes.get(key) ?? "";
        input.addEventListener("input", () => {
          const v = input.value;
          if (v.trim()) this.notes.set(key, v);
          else this.notes.delete(key);
          this.updateSend();
        });
        // 비운 채 떠나면 칸을 접는다 — 적은 것이 있는 칸만 남아야 무엇에 의견을 달았는지 한눈에 보인다.
        input.addEventListener("blur", () => {
          if (input.value.trim() || area !== input) return;
          input.remove();
          area = undefined;
          mark();
        });
        area = input;
        box.append(input);
        mark();
      }
      if (focus) area.focus();
    };
    btn.addEventListener("click", (e) => {
      // 고를 수 있는 항목의 이름표 안에서 눌려도 체크가 바뀌지 않게 한다.
      e.preventDefault();
      openNote(true);
    });
    at.append(btn);
    mark();
    if (this.notes.has(key)) openNote(false);
  }

  private item(item: ReviewItem, i: number, g: (typeof GROUPS)[number], pick: boolean, canNote: boolean): HTMLElement {
    const slash = item.file.lastIndexOf("/");
    const where = h("div", { class: "rv-where", title: `${item.file}:${item.line}` }, slash >= 0 ? h("span", { class: "rv-dir" }, item.file.slice(0, slash + 1)) : null, h("b", {}, item.file.slice(slash + 1)), h("span", { class: "rv-line" }, `:${item.line}`));
    const text = h("div", { class: "rv-main" }, where, h("div", { class: "prose rv-reason" }, prose(item.reason)));
    if (item.resolution) text.append(h("div", { class: "rv-res" }, h("span", { class: "rv-label" }, item.status === "fixed" ? t("고친 방법") : t("남긴 까닭")), h("div", { class: "prose" }, prose(item.resolution))));
    const name = `${item.file}:${item.line}`;
    if (!pick) {
      const head = h("div", { class: "rv-head" }, text);
      const el = h("div", { class: "rv-item" }, head);
      el.style.setProperty("--c", g.color);
      if (canNote) this.noteable(el, head, i, name);
      return el;
    }
    const box = h("input", { type: "checkbox", "aria-label": `${item.file}:${item.line}` });
    box.checked = this.picked.has(i);
    box.addEventListener("change", () => {
      if (box.checked) this.picked.add(i);
      else this.picked.delete(i);
      this.updateSend();
    });
    // 이름표는 체크 상자와 글만 — 의견 칸을 누르는 것이 체크를 바꾸지 않게 이름표 밖에 둔다.
    const head = h("label", { class: "rv-head" }, box, text);
    const el = h("div", { class: "rv-item pick" }, head);
    el.style.setProperty("--c", g.color);
    if (canNote) this.noteable(el, el, i, name);
    return el;
  }

  private renderFoot(report: ReviewReport, canPick: boolean): void {
    const foot = this.foot;
    if (!foot) return;
    this.report = report;
    if (!canPick) {
      unobserveCompose(this.note);
      this.skills?.close();
      this.sendBtn = this.note = this.error = this.slashBadge = this.skills = undefined;
      foot.replaceChildren(h("span", { class: "plan-note" }, t("읽기만 하는 창입니다. 고치게 하려면 터미널에서 답하세요.")));
      return;
    }
    // 다시 그려도 적던 말은 지킨다.
    const draft = this.note?.value ?? "";
    unobserveCompose(this.note);
    const note = h("textarea", { rows: "1", placeholder: t("덧붙일 말 (선택)"), "aria-label": t("덧붙일 말 (선택)") });
    note.value = draft;
    const agent = this.agent;
    const skills =
      agent && supportsSkills(agent.vendor)
        ? new SkillPicker(note, {
            availableHeight: () => (this.body?.clientHeight ?? 280) - 16,
            onPick: (value) => {
              note.value = value;
              fitCompose(note);
              this.updateSlash();
            },
          })
        : undefined;
    if (agent) skills?.setAgent(agent.id);
    note.addEventListener("input", () => {
      this.skills?.update();
      this.updateSlash();
    });
    note.addEventListener("blur", () => this.skills?.close());
    note.addEventListener("keydown", (e) => {
      if (this.skills?.onKey(e)) return;
    });
    const send = h("button", { class: "btn primary", type: "button" }, icon("enter"), h("span", {}));
    send.addEventListener("click", () => void this.send());
    const slashBadge = h("span", { class: "plan-slash", hidden: "", title: t("스킬이 호출되도록 프롬프트 맨 앞에 실어 보냅니다") });
    this.note = note;
    this.sendBtn = send;
    this.slashBadge = slashBadge;
    this.skills = skills;
    this.error = h("p", { class: "rv-error", role: "alert", hidden: "" });
    growCompose(note);
    foot.replaceChildren(...(skills ? [skills.el] : []), this.error, slashBadge, h("div", { class: "compose" }, note, send));
    fitCompose(note);
    this.updateSend();
    this.updateSlash();
  }

  private updateSlash(): void {
    const badge = this.slashBadge;
    if (!badge) return;
    const slash = parseLeadingSlash(this.note?.value ?? "");
    badge.hidden = !slash;
    if (slash) badge.textContent = t("{cmd} 맨 앞 전송", { cmd: slash.command });
  }

  private updateSend(): void {
    const send = this.sendBtn;
    if (!send) return;
    const n = this.picked.size;
    // 고친 것·버린 것에 단 의견만 보낼 수도 있다 — 그때는 고치라는 지시가 아니라 의견이다.
    const notesOnly = n === 0 && this.notes.size > 0;
    send.disabled = this.sending || (n === 0 && !notesOnly);
    send.lastElementChild!.textContent = this.sending ? t("보내는 중…") : notesOnly ? t("의견 보내기") : n === 0 ? t("고칠 항목을 고르세요") : t("{n}건 고치게 하기", { n });
    send.title = `${notesOnly ? t("항목마다 단 의견을 이 에이전트에게 보냅니다") : t("고른 항목을 고치라는 지시를 이 에이전트에게 보냅니다")} (Ctrl+Enter)`;
  }

  /**
   * 고른 항목을 지시 글로 — 경로·줄과 이유 한 줄, 그 항목에 단 의견은 바로 아래에. 보고는 에이전트의 대화에 그대로 있으니
   * 알아볼 만큼만 싣는다. 고르지 않은 항목·글 묶음에 단 의견은 뒤에 따로 모은다(고치라는 뜻이 아니다).
   */
  private compose(report: ReviewReport): string {
    const head = (item: ReviewItem): string => `${item.stage === "simplify" ? t("[정리] ") : ""}${item.file}:${item.line} — ${oneLine(item.reason)}`;
    const say = (key: NoteKey): string[] => {
      const v = this.notes.get(key)?.trim();
      return v ? v.split("\n").map((l, k) => (k === 0 ? `   → ${l}` : `     ${l}`)) : [];
    };
    const picked = [...this.picked].sort((a, b) => a - b).filter((i) => report.items[i] !== undefined);
    const lines = picked.flatMap((i, n) => [`${n + 1}. ${head(report.items[i]!)}`, ...say(i)]);
    const others: string[] = [];
    report.items.forEach((item, i) => {
      if (!this.picked.has(i) && this.notes.has(i)) others.push(`- ${head(item)}`, ...say(i));
    });
    if (report.unverified && this.notes.has("unverified")) others.push(`- ${t("확인 못 한 것")} — ${oneLine(report.unverified, 80)}`, ...say("unverified"));
    if (report.next && this.notes.has("next")) others.push(`- ${t("다음 할 일")} — ${oneLine(report.next, 80)}`, ...say("next"));
    const note = this.note?.value.trim();
    const out = picked.length > 0 ? [t("방금 리뷰 보고에서 아래 {n}건을 고쳐 줘.", { n: picked.length }), ...lines] : [];
    if (others.length > 0) out.push(...(out.length > 0 ? ["", t("아래는 고치라는 게 아니라 항목에 단 의견이야.")] : [t("방금 리뷰 보고의 항목에 의견을 달았어.")]), ...others);
    const base = out.join("\n");
    if (!note) return base;
    return composeWithLeadingSlash(note, base) ?? (base ? `${base}\n\n${note}` : note);
  }

  private async send(): Promise<void> {
    const { agent, report, dlg } = this;
    if (!agent || !report || !dlg || !this.onSend || this.sending || (this.picked.size === 0 && this.notes.size === 0)) return;
    this.sending = true;
    if (this.error) this.error.hidden = true;
    this.updateSend();
    try {
      await this.onSend(agent, this.compose(report));
      // 할 일을 보냈으니 닫는다. 보고는 남아 상태 창에서 다시 열 수 있다.
      dlg.close();
    } catch (e) {
      // 알림(토스트)은 모달 창 뒤에 깔려 보이지 않는다 — 창 안에 적고, 창은 열어 두어 다시 보낼 수 있게 한다.
      if (this.error && this.dlg === dlg) {
        this.error.textContent = `${t("지시를 보내지 못했습니다")} — ${(e as Error).message}`;
        this.error.hidden = false;
      }
    } finally {
      // 보내는 사이에 창을 닫고 새로 열었으면 그 창의 상태는 건드리지 않는다.
      if (this.dlg === dlg) {
        this.sending = false;
        this.updateSend();
      }
    }
  }
}
