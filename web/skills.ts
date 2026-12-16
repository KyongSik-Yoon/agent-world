// 에이전트 입력창에서 `/` 로 시작하는 스킬 목록을 띄우고 고르는 공용 팝업 컨트롤러.
// 상태 창(detail.ts)·크게 보기 창(plan.ts)·리뷰 창(review.ts)이 같은 캐시를 나눠 쓴다.
import type { SkillView } from "../shared/types.ts";
import { get } from "./api.ts";
import { h } from "./dom.ts";
import { t } from "./i18n.ts";

/** 받아 둔 스킬 목록을 다시 쓰는 시간. 세션이 플러그인을 다시 읽으면 목록이 바뀐다. */
const SKILLS_TTL_MS = 30_000;

const skillCache = new Map<string, { at: number; skills: SkillView[] }>();
const skillLoading = new Set<string>();

/** 빗금(`/이름`) 스킬 자동완성을 지원하는 하네스인지. */
export function supportsSkills(vendor: string): boolean {
  return vendor === "claude" || vendor === "agy" || vendor === "sakana";
}

/** 사라진 에이전트의 스킬 캐시를 비운다. */
export function pruneSkillCache(liveIds: ReadonlySet<string>): void {
  if (skillCache.size === 0) return;
  for (const id of skillCache.keys()) {
    if (!liveIds.has(id)) skillCache.delete(id);
  }
}

export interface SkillPickerOptions {
  /** 팝업이 위로 펴질 수 있는 최대 여유 높이(px)를 돌려준다. */
  availableHeight: () => number;
  /** 스킬을 골랐을 때 입력창에 채워 넣는다. */
  onPick: (value: string) => void;
}

export class SkillPicker {
  readonly el = h("div", { class: "skill-pop", role: "listbox", "aria-label": t("스킬"), hidden: "" });
  private agent: string | null = null;
  private shown: SkillView[] = [];
  private active = -1;
  private query = "";

  constructor(
    private readonly input: HTMLTextAreaElement,
    private readonly opts: SkillPickerOptions,
  ) {
    // 목록을 누르는 동안 입력창이 초점을 잃어 목록이 먼저 닫히지 않게 한다.
    this.el.addEventListener("pointerdown", (e) => e.preventDefault());
  }

  get isOpen(): boolean {
    return !this.el.hidden;
  }

  setAgent(agent: string | null): void {
    if (this.agent === agent) return;
    this.agent = agent;
    if (agent === null) this.close();
  }

  /** 입력창이 `/글자` 뿐이면 그 글자로 거른 스킬 목록을 띄운다. 다른 글이 되면 닫는다. */
  update(): void {
    const typed = /^\/(\S*)$/.exec(this.input.value)?.[1];
    const agent = this.agent;
    if (!agent || typed === undefined) return this.close();
    const cached = skillCache.get(agent);
    if (!cached || Date.now() - cached.at > SKILLS_TTL_MS) this.load(agent);
    const query = typed.toLowerCase();
    const rank = (s: SkillView): number => {
      const name = s.name.toLowerCase();
      if (name === query) return 0;
      if (!query || name.startsWith(query)) return 1;
      if (name.slice(name.indexOf(":") + 1).startsWith(query)) return 2;
      if (name.includes(query)) return 3;
      return s.description.toLowerCase().includes(query) ? 4 : -1;
    };
    const ranked = (cached?.skills ?? [])
      .map((s, i) => ({ s, r: rank(s), i }))
      .filter((x) => x.r >= 0)
      .sort((a, b) => a.r - b.r || a.i - b.i);
    this.shown = ranked.map((x) => x.s);
    this.query = query;
    // 첫 줄은 친 글자로 시작하는 이름일 때만 잡아 둔다. 그 밖에는(`/model` 이 agy:models 에 걸리는 등) 잡지 않아, Enter 가
    // 친 그대로 넘어가게 한다 — 목록에 없는 내장 명령(`/model` 등)도 쳐서 보낼 수 있다.
    this.active = ranked.length > 0 && ranked[0]!.r <= 1 ? 0 : -1;
    const empty = !cached ? t("스킬 목록을 읽는 중…") : cached.skills.length === 0 ? t("이 세션에서 찾은 스킬이 없습니다.") : t("맞는 스킬이 없습니다.");
    this.render(this.shown.length > 0 ? null : empty);
  }

  close(): void {
    if (this.el.hidden) return;
    this.el.hidden = true;
    this.el.replaceChildren();
    this.input.setAttribute("aria-expanded", "false");
  }

  /**
   * 목록이 떠 있을 때의 키. 처리했으면 true. ↑↓ 로 옮기고 Tab 으로 채운다. Enter 는 잡힌 줄이 있으면 그것을 채우고, 없거나
   * 이름을 끝까지 다 쳤으면 목록을 닫고 입력창의 Enter 로 넘긴다.
   */
  onKey(e: KeyboardEvent): boolean {
    if (this.el.hidden || e.isComposing) return false;
    const n = this.shown.length;
    const active = this.shown[this.active];
    if ((e.key === "ArrowDown" || e.key === "ArrowUp") && n > 0) {
      const step = e.key === "ArrowDown" ? 1 : -1;
      this.active = this.active < 0 ? (step > 0 ? 0 : n - 1) : (this.active + step + n) % n;
      this.mark();
    } else if (e.key === "Tab" && !e.shiftKey && n > 0) {
      this.choose(active ?? this.shown[0]!);
    } else if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
      if (!active || active.name.toLowerCase() === this.query) {
        this.close();
        return false;
      }
      this.choose(active);
    } else if (e.key === "Escape") {
      // 목록만 닫는다 — 바깥 창(상태 창·모달)의 Esc 로 번지지 않게.
      e.stopPropagation();
      this.close();
    } else {
      return false;
    }
    e.preventDefault();
    return true;
  }

  private render(empty: string | null): void {
    const rows = this.shown.map((s, i) => {
      const row = h(
        "div",
        { class: i === this.active ? "skill on" : "skill", role: "option", "aria-selected": String(i === this.active) },
        h("div", { class: "skill-name" }, h("span", { class: "n" }, `/${s.name}`), s.hint ? h("span", { class: "hint" }, s.hint) : null),
        s.description ? h("div", { class: "skill-desc" }, s.description) : null,
      );
      row.title = s.description;
      row.addEventListener("click", () => this.choose(s));
      return row;
    });
    const opening = this.el.hidden;
    this.el.replaceChildren(...(empty ? [h("div", { class: "skill-empty" }, empty)] : rows));
    // 목록은 입력창 위로 편다. 처음 펼 때 한 번 높이를 맞춘다 — 글자마다 getBoundingClientRect 로 리플로우를 내지 않게.
    if (opening) {
      this.el.style.maxHeight = `${Math.max(120, Math.min(360, this.opts.availableHeight()))}px`;
      this.el.hidden = false;
      this.input.setAttribute("aria-expanded", "true");
    }
  }

  private mark(): void {
    this.el.querySelectorAll(".skill").forEach((row, i) => {
      row.classList.toggle("on", i === this.active);
      row.setAttribute("aria-selected", String(i === this.active));
      if (i === this.active) row.scrollIntoView({ block: "nearest" });
    });
  }

  private load(agent: string): void {
    if (skillLoading.has(agent)) return;
    skillLoading.add(agent);
    void get<{ skills: SkillView[] }>(`/api/skills?agent=${encodeURIComponent(agent)}`)
      .then(({ skills }) => skillCache.set(agent, { at: Date.now(), skills }))
      .catch(() => {})
      .finally(() => {
        skillLoading.delete(agent);
        if (!this.el.hidden && this.agent === agent) this.update();
      });
  }

  private choose(s: SkillView): void {
    this.close();
    this.opts.onPick(`/${s.name} `);
    this.input.focus();
    this.input.setSelectionRange(this.input.value.length, this.input.value.length);
  }
}
