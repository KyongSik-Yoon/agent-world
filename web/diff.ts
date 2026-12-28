// 이 에이전트의 브랜치가 바꾼 것을 읽고, 줄에 댓글을 달아 그 에이전트에게 묻거나 고치게 하는 창.
//
// 코드 리뷰를 GitLab 창과 월드를 오가며 하던 것을 한 창으로 모은다. 왼쪽 칸에 파일 목록이나 MR 설명, 오른쪽에 바뀐 코드가 있고,
// 설명 속의 코드 링크는 오른쪽에서 그 줄로 간다. 댓글은 코드에도 설명에도 달고, GitLab 에는 남기지 않는다 — 모아서 지시 하나로
// 에이전트에게 보낸다.
//
// 손놀림은 크게 보기 창(plan.ts)의 줄 보기와 같게 둔다: J/K·화살표로 커서, Shift 로 범위, C·Enter·더블클릭·줄 번호로 댓글, I 로 글 칸,
// Ctrl+Enter 로 보내기, L 로 보기 바꾸기(여기서는 바뀐 곳만 ↔ 파일 전체). 여기에 변경을 훑는 키만 보탠다: N/P 다음·이전 변경,
// ←/→ 파일(파일 미리보기와 같다), V 봤음(다음 파일로), S 왼쪽 칸 바꾸기. J/K·C 는 마지막에 만진 칸의 것이다 — 설명을 누르거나 S 로
// 열면 설명의 문단을, 코드를 누르거나 변경·파일을 건너는 키를 쓰면 코드의 줄을 고른다. 넓은 화면에서는 F 로 창을 꽉 차게, B 로 왼쪽
// 칸을 접고, 가운데 선을 끌어 나눈다(diff-split.ts).
//
// 에이전트가 남의 MR 을 받아 읽는 중이면(리뷰) 폴더의 변경 대신 그 MR 을 보인다. 어느 쪽을 보일지는 서버가 정하고(server/diff.ts),
// 코드 위의 띠에 어느 코드인지 적고 단추로 오간다. 응답 글의 파일 이름을 누르면(open·goTo 의 spot) 이 창의 그 줄로 온다.
// 글에 적힌 이 저장소의 MR 을 누르면(open 의 mr) 세션이 읽던 것이 아니어도 그 MR 을 읽는다. 커밋이 이 PC 에 없으면 서버가 받아 온다.
//
// 그 에이전트가 변경을 하는 일 단위로 나눠 답했으면(`/mr-slice`) 왼쪽 칸에 그 덩어리들이 먼저 뜨고, 고른 덩어리의 코드만 보인다
// (diff-slices.ts). 파일들은 하나뿐이고 덩어리는 그 토막들을 좁혀 보는 것이라, 댓글과 커서는 덩어리와 변경 전체를 오가도 그 줄에 남는다.
//
// 보내도 창은 닫지 않는다. 읽던 자리에서 답을 기다리다가, 답이 오면 그 자리에서 열어 보고(A) 이어서 읽는다. 읽는 동안 코드가
// 바뀌어도 저절로 바꿔 그리지 않는다 — 읽던 줄이 눈앞에서 움직인다. 바뀌었다고만 알리고, 누르면(R) 새로 그린다.
import { type DiffFile, type DiffView, type MergeRequest, type MrAnswer, capLine } from "../shared/diff.ts";
import { parseFileRef } from "../shared/file-ref.ts";
import { mrUrl } from "../shared/mr-ref.ts";
import { parseLeadingSlash } from "../shared/slash.ts";
import type { AgentView } from "../shared/types.ts";
import { get } from "./api.ts";
import { codeText, openState } from "./code-rows.ts";
import { AboutNotes } from "./diff-about.ts";
import { SliceNav, counts } from "./diff-slice-nav.ts";
import { type Cut, type Part, type Rest, cutParts, inSpans, isGap, isRest, placeSlices } from "./diff-slices.ts";
import { DiffSplit, type Side } from "./diff-split.ts";
import { type DiffNote, type Gap, type Row, codeLink, composeDiffPrompt, filesIn, gapsOf, hunkRows, locate, markChanges, minified, rowSpan } from "./diff-text.ts";
import { fitCompose, growCompose, h, icon, prose, store, stored, unobserveCompose } from "./dom.ts";
import { type HighlightLang, createHighlightState, langOfExt } from "./highlight.ts";
import { t } from "./i18n.ts";
import { escapeNote, footHint, noteEditor, noteRow, typedNote } from "./line-notes.ts";
import { moment } from "./format.ts";
import { SkillPicker, supportsSkills } from "./skills.ts";

/** 화면에 그린 줄 하나. 접힌 줄을 펼쳐 다시 그려도 이 개체는 그대로라, 커서와 고른 범위가 자리를 잃지 않는다. */
interface Line {
  r: Row;
  u: FileUi;
  i: number;
  el: HTMLElement;
}

interface FileUi {
  f: DiffFile;
  i: number;
  lang: HighlightLang;
  el: HTMLElement;
  /** 자리를 잃은 댓글과 코드가 드는 곳. */
  lost: HTMLElement;
  code: HTMLElement;
  fold: HTMLButtonElement;
  whole: HTMLButtonElement | undefined;
  viewed: HTMLInputElement;
  item: HTMLButtonElement;
  badge: HTMLElement;
  /** 처음 토막들. parts 를 펴거나 좁혀도 그대로고, 줄 개체는 같은 것을 쓴다. */
  base: Array<Line[] | Gap>;
  /** base 의 줄을 모두 이은 것. */
  rows: Row[];
  /** 위에서부터 차례로: 그린 줄들, 또는 접힌 자리. */
  parts: Array<Part<Line>>;
  /** 보고 있는 덩어리 밖의 바뀐 줄들. */
  out: Set<Line> | undefined;
  /** 덩어리로 좁히기 전의 모습 — 변경 전체로 나오면 되살린다. */
  kept: Pick<FileUi, "parts" | "folded" | "full"> | undefined;
  lines: Line[];
  marked: boolean;
  drawn: boolean;
  folded: boolean;
  /** L 로 파일 전체를 편 상태. */
  full: boolean;
}

/** 한 브랜치를 읽으며 적던 것. 새로고침해도 남게 이 기기에 적어 둔다 — 큰 변경은 한자리에서 다 읽지 못한다. */
interface Draft {
  at: number;
  text: string;
  notes: DiffNote[];
  /** 봤다고 표시한 파일(경로)·덩어리(cutKey)와 그때의 지문. 그 뒤로 고쳐지면 지문이 달라 저절로 풀린다. */
  seen: Record<string, string>;
}

/** 창을 열거나 옮기며 갈 자리. */
export interface DiffSpot {
  path: string;
  line?: number;
  /** 그 파일을 찾은 변경이 세션이 읽고 있는 MR 의 것이면 그 번호. 없으면 폴더의 변경이다. */
  mr?: number;
  /** 그 사이 그 변경에서 빠진 파일이다. */
  miss: () => void;
}

/** 글에서 눌러 고른 MR. */
export interface DiffPick {
  mr: number;
  path?: undefined;
}

const DRAFTS_KEY = "agent-world.diff-drafts";
const SIDE_KEY = "agent-world.diff-side";
const MAX_DRAFTS = 20;
/** 이보다 긴 파일과, 앞에서부터 세어 이만큼을 넘긴 뒤의 파일은 접어 둔다. */
const FOLD_ROWS = 1200;
const FOLD_TOTAL = 12_000;
/** 한 번에 그리는 줄 수. 나머지는 이어서 나눠 그린다. */
const DRAW_ROWS = 600;
/** 화면 밖 파일의 높이를 어림하는 한 줄의 높이. */
const LINE_PX = 21;
/** 접힌 줄이 이만큼까지면 한 번에, 넘으면 STEP 줄씩 편다. */
const GAP_ALL = 60;
const GAP_STEP = 30;
const GAP_MAX = 6000;
/** 창이 열린 동안 코드가 바뀌었는지 다시 묻는 가장 짧은 간격. */
const CHECK_MS = 3000;
/** 휴대폰·태블릿은 셀룰러 모뎀과 배터리를 아끼려고 자동 재확인 간격을 넉넉히 둔다(새로고침 단추는 즉시). */
const CHECK_TOUCH_MS = 10_000;
const touchDevice = typeof matchMedia === "function" ? matchMedia("(pointer: coarse)") : undefined;
/** 사람이 읽으라고 쓴 것이 아닌 파일. */
const GENERATED = /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|go\.sum|poetry\.lock|uv\.lock|gradle\.lockfile|[^/]+\.min\.(?:js|css)|[^/]+\.map)$/;

/** 덩어리의 봤음을 적어 두는 이름. 파일의 경로와 섞이지 않게 줄바꿈으로 시작한다. */
const cutKey = (c: Cut): string => `\n${c.n}`;
/** 처음부터 접어 둘 파일. */
const heavy = (f: DiffFile, rows: number): boolean => rows > FOLD_ROWS || GENERATED.test(f.path) || minified(f);
const rowOfLine = (l: Line): Row => l.r;

export class DiffReader {
  private dlg: HTMLDialogElement | undefined;
  private main!: HTMLElement;
  private list!: HTMLElement;
  private about!: HTMLElement;
  private desc!: AboutNotes;
  private split!: DiffSplit;
  /** 마지막에 만진 칸 — J/K·C 는 그 칸의 것이다. */
  private held: "about" | "code" = "code";
  /** 그려 둔 설명의 글 — 같은 글이면 다시 그리지 않는다. */
  private aboutOf = "";
  private sub!: HTMLElement;
  private bar!: HTMLElement;
  private target!: HTMLElement;
  private mrLink!: HTMLAnchorElement;
  private tabs!: Record<Side | "code", HTMLButtonElement>;
  private nav!: SliceNav;
  private ui: { note: HTMLTextAreaElement; send: HTMLButtonElement; count: HTMLButtonElement; slash: HTMLElement; error: HTMLElement } | undefined;
  private skills: SkillPicker | undefined;

  private agent: AgentView | undefined;
  private canComment = false;
  private view: DiffView | undefined;
  /** 볼 변경을 사람이 골랐으면 그것(서버의 pick 과 같은 셈): n 은 MR n, -n 은 MR n 말고 폴더의 것, 0 은 폴더의 것. */
  private want: number | undefined;
  /** want 가 글에서 눌러 고른 MR 이다 — 세션이 읽는 것이 아니어도 그 번호를 읽는다. */
  private explicit = false;
  /** 이 창에서 글을 눌러 마지막으로 고른 MR. 폴더의 변경에 다녀와도 돌아갈 단추를 둔다. */
  private picked: number | undefined;
  /** 단추로 고른 것은 창을 닫았다 열어도 남는다. 글에서 눌러 고른 MR 은 그때뿐이다. */
  private readonly wants = new Map<string, number>();
  private spot: DiffSpot | undefined;
  /** 읽는 사이 바뀐 새 판 — 누를 때까지 들고만 있는다. */
  private next: DiffView | undefined;
  private mr: MrAnswer | undefined;
  private files: FileUi[] = [];
  /** 코드 칸에 놓인 파일들: 변경 전체, 또는 고른 덩어리의 것. */
  private page: FileUi[] = [];
  private cuts: Cut[] = [];
  /** 보고 있는 덩어리(차례). 변경 전체를 보면 없다. */
  private cut: number | undefined;
  /** 다른 칸에 다녀와도 돌아올 덩어리. */
  private lastCut: number | undefined;
  private current: FileUi | undefined;
  /** 키나 목록으로 고른 파일과 그때의 스크롤 자리. 짧은 파일은 끝까지 굴려도 맨 위에 오지 않아, 굴린 자리만으로는 고른 파일을 알 수 없다. */
  private aim: { u: FileUi; top: number } | undefined;
  private awake: FileUi[] = [];
  private drawTimer: ReturnType<typeof setTimeout> | undefined;
  private followFrame = 0;
  private barSig = "|";
  private nextSame: { view: DiffView; next: DiffView; same: boolean } | undefined;

  private cur: Line | undefined;
  private anchor: Line | undefined;
  private painted: HTMLElement[] = [];
  private pick: { a: Line; b: Line } | undefined;
  private onEls: HTMLElement[] = [];
  private cmtEls: HTMLElement[] = [];
  private lostTop: HTMLElement | undefined;
  private editRow: HTMLElement | undefined;
  private lastNote = -1;

  private drafts: Record<string, Draft> | undefined;
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private sending = false;
  /** 보낸 뒤의 답을 기다린다: 그때의 마지막 응답. */
  private asked: { reply: string | undefined; started: boolean } | undefined;
  private checkedAt = 0;
  private checkedLog: number | undefined;
  private checkTimer: ReturnType<typeof setTimeout> | undefined;

  onClose: (() => void) | undefined;
  canSend: () => boolean = () => false;
  /** 지시를 보낸다. 닿지 않으면 던진다 — 적던 것은 그대로 둔다. */
  onSend: ((a: AgentView, text: string) => Promise<void>) | undefined;
  /** 에이전트의 질문에 답하러 간다. 이 창은 닫힌 뒤다. */
  onAnswer: ((a: AgentView) => void) | undefined;
  /** 마지막 응답을 이 창 위에 연다. */
  onReply: ((a: AgentView) => void) | undefined;

  get isOpen(): boolean {
    return this.dlg !== undefined;
  }

  open(a: AgentView, to?: DiffSpot | DiffPick): void {
    const pick = to && to.path === undefined ? to.mr : undefined;
    const spot = to && to.path !== undefined ? to : undefined;
    // 이미 이 에이전트의 변경을 읽고 있으면 창은 두고 그 MR 로 바꾼다.
    if (pick !== undefined && this.dlg && this.agent?.id === a.id) {
      this.agent = a;
      return this.pickMr(pick);
    }
    // close 이벤트는 뒤늦게 온다 — 그때는 이미 새 창의 것이라, 적던 댓글은 여기서 남긴다.
    this.keepEdits();
    this.dlg?.close();
    this.agent = a;
    this.spot = spot;
    this.want = pick ?? (spot ? (spot.mr ?? 0) : this.wants.get(a.id));
    this.explicit = pick !== undefined;
    this.picked = pick;
    this.view = this.next = this.mr = this.mrOf = this.asked = this.current = this.aim = this.cut = this.lastCut = this.nextSame = undefined;
    this.barSig = "|";
    this.files = this.page = [];
    this.cuts = [];
    this.sending = false;
    this.lastNote = -1;
    this.checkedAt = Date.now();
    this.checkedLog = a.logUpdatedAt;
    this.resetMarks();
    this.canComment = this.canSend() && this.onSend !== undefined && a.paneId !== undefined;

    const close = h("button", { class: "btn icon", type: "button", title: t("닫기"), "aria-label": t("닫기") }, icon("close"));
    const reload = h("button", { class: "btn icon", type: "button", title: t("변경을 다시 읽습니다 (R)"), "aria-label": t("다시 읽기") }, icon("refresh"));
    this.mrLink = h("a", { class: "btn df-mr", target: "_blank", rel: "noreferrer", hidden: "" });
    this.sub = h("span", {}, t("변경을 읽는 중…"));
    const keys = h("span", { class: "plan-keys" }, this.canComment ? t("더블클릭 댓글 · J K 이동 · C 댓글 · N P 변경 · ← → 파일 · L 파일 전체 · V 봤음 · S 왼쪽 칸 · B 접기 · F 크게 · I 글 칸") : t("J K 이동 · N P 변경 · ← → 파일 · L 파일 전체 · V 봤음 · S 왼쪽 칸 · B 접기 · F 크게"));
    const head = h("header", {}, icon("diff"), h("div", { class: "names" }, h("b", {}, t("변경 — {title}", { title: a.title })), h("div", { class: "sub" }, this.sub, keys)), this.mrLink, reload, close);

    const tab = (key: Side | "code", label: string): HTMLButtonElement => {
      const b = h("button", { type: "button", role: "tab", class: `df-tab ${key}` }, label);
      b.addEventListener("click", () => this.choose(key));
      return b;
    };
    this.tabs = { slices: tab("slices", t("덩어리")), files: tab("files", t("파일")), about: tab("about", t("설명")), code: tab("code", t("코드")) };
    const dlg = h("dialog", { class: "dlg plan-dlg df-dlg", "aria-label": t("변경 읽기") });
    this.split = new DiffSplit(dlg, { side: () => this.side, hold: () => this.markSpot(), done: () => this.afterFold() });
    reload.before(this.split.bigBtn);
    const tabs = h("div", { class: "df-tabs", role: "tablist" }, this.tabs.slices, this.tabs.files, this.tabs.about, this.tabs.code, this.split.foldBtn);
    this.tabs.slices.hidden = true;
    this.nav = new SliceNav({
      pick: (i) => {
        // 좁은 화면에서는 코드 칸이 숨어 있다.
        this.show("code");
        this.cutTo(i);
        this.main.focus({ preventScroll: true });
      },
      step: (dir) => {
        this.stepCut(dir);
        this.main.focus({ preventScroll: true });
      },
      whole: () => {
        this.whole();
        this.main.focus({ preventScroll: true });
      },
    });
    this.list = h("nav", { class: "df-list", "aria-label": t("바뀐 파일") });
    this.about = h("div", { class: "prose df-about" }, h("p", { class: "plan-wait" }, t("MR 설명을 읽는 중…")));
    this.about.tabIndex = -1;
    // 설명 속의 다른 MR 을 누르면 main.ts 가 이 에이전트의 것으로 연다.
    this.about.dataset.fileAgent = a.id;
    this.aboutOf = "";
    this.desc = new AboutNotes(
      this.about,
      {
        notes: () => this.draft()?.notes ?? [],
        add: (note) => {
          const d = this.draft();
          if (!d) return;
          d.notes.push(note);
          this.sortNotes(d);
          this.saveSoon();
          this.updateFoot();
        },
        remove: (note) => {
          this.dropNote(note);
          this.desc.decorate();
        },
        touch: () => this.hold("about"),
      },
      this.canComment,
    );
    this.main = h("div", { class: "df-main", tabindex: "-1" }, this.waiting());
    this.target = h("div", { class: "df-target", hidden: "" });
    this.bar = h("div", { class: "df-bar", role: "status", hidden: "" });
    dlg.append(head, h("div", { class: "df-grid" }, tabs, this.nav.list, this.list, this.about, this.split.grip, h("div", { class: "df-right" }, this.nav.band, this.main)), this.bar);
    dlg.append(this.canComment ? this.footer(a) : h("p", { class: "plan-note" }, t("읽기만 하는 창입니다.")));
    this.dlg = dlg;
    const tucked = this.split.at;
    this.show(stored(SIDE_KEY) === "about" ? "about" : "files");
    this.show("code");
    this.split.fold(tucked);

    close.addEventListener("click", () => dlg.close());
    reload.addEventListener("click", () => this.reload());
    // 창 밖(뒤 배경)을 누르면 닫는다.
    dlg.addEventListener("click", (e) => {
      if (e.target !== dlg) return;
      const box = dlg.getBoundingClientRect();
      if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) dlg.close();
    });
    // 이 안에서 누른 키는 월드의 단축키도, 터미널로 가는 입력도 아니다.
    dlg.addEventListener("keydown", (e) => {
      e.stopPropagation();
      this.onKey(e);
    });
    // 스킬 목록이나 빈 댓글 칸에서 누른 Esc 는 그 칸만 접는다. 댓글을 적던 중이면 글은 두고 칸에서만 나온다.
    dlg.addEventListener("cancel", (e) => {
      if (this.skills?.isOpen) {
        e.preventDefault();
        this.skills.close();
      } else if (this.desc.picking && this.about.clientHeight > 0 && !(this.pick && this.main.contains(document.activeElement))) {
        this.desc.escape(e);
      } else if (this.pick) escapeNote(e, this.editRow, this.main, () => this.setPick(undefined));
    });
    this.bindMain(this.main);
    this.about.addEventListener("click", (e) => this.onAboutClick(e));
    this.main.addEventListener(
      "scroll",
      () => {
        if (this.followFrame) return;
        // perf-ok: 스크롤 이벤트 프레임 병합 — 유휴 시 돌지 않는다
        this.followFrame = requestAnimationFrame(() => {
          this.followFrame = 0;
          if (this.dlg) this.follow();
        });
      },
      { passive: true },
    );

    // 휴대폰 자판이 올라오면 코드 칸이 줄어든다 — 적던 댓글 칸이 가려지지 않게 다시 굴린다(plan.ts 와 같다).
    const stop = new AbortController();
    let lastH = 0;
    const ro = new ResizeObserver(([entry]) => {
      const now = entry?.contentRect.height ?? 0;
      if (lastH > 0 && now < lastH - 1) {
        this.revealEdit();
        this.desc.reveal();
      }
      lastH = now;
    });
    ro.observe(this.main);
    visualViewport?.addEventListener(
      "resize",
      () => {
        const vv = visualViewport!;
        dlg.style.maxHeight = Math.abs(vv.scale - 1) < 0.01 && vv.height < innerHeight - 1 ? `${Math.floor(vv.height)}px` : "";
      },
      { signal: stop.signal },
    );
    dlg.addEventListener("close", () => {
      stop.abort();
      ro.disconnect();
      unobserveCompose(dlg);
      dlg.remove();
      if (this.dlg !== dlg) return;
      this.keepEdits();
      clearTimeout(this.drawTimer);
      clearTimeout(this.checkTimer);
      this.checkTimer = undefined;
      if (this.followFrame) {
        cancelAnimationFrame(this.followFrame);
        this.followFrame = 0;
      }
      this.texts.clear();
      this.nextSame = undefined;
      this.barSig = "|";
      this.save();
      this.skills?.close();
      this.skills = this.ui = this.dlg = this.agent = this.view = this.next = this.current = this.cut = undefined;
      this.files = this.page = [];
      this.cuts = [];
      this.resetMarks();
      this.onClose?.();
    });
    document.body.append(dlg);
    dlg.showModal();
    this.main.focus();
    this.load();
  }

  /** 이 에이전트의 변경을 읽고 있으면 그 자리로 간다. 답이 말하는 줄은 그 답 때의 코드라, 새로 읽고 간다. */
  goTo(a: AgentView, spot: DiffSpot): boolean {
    if (!this.dlg || this.agent?.id !== a.id) return false;
    this.spot = spot;
    this.want = spot.mr ?? 0;
    this.explicit = false;
    this.keepEdits();
    this.load();
    return true;
  }

  /** 읽던 창에서 글의 MR 을 눌렀다. 받아 오느라 몇 초 걸릴 수 있어, 앞의 코드를 걷고 무엇을 불러오는지 적는다. */
  private pickMr(id: number): void {
    const r = this.view?.review;
    if (this.view ? r?.id === id && (r.shown || r.own === true) && !r.absent : this.want === id) return;
    this.spot = undefined;
    this.picked = id;
    this.explicit = true;
    this.want = id;
    this.clear();
    this.load();
  }

  /** 다른 변경으로 넘어간다: 적던 댓글을 앞 변경의 것으로 남기고 창을 비운다. */
  private clear(): void {
    this.keepEdits();
    this.save();
    clearTimeout(this.drawTimer);
    this.resetMarks();
    this.view = this.next = this.mr = this.mrOf = this.current = this.aim = this.cut = this.lastCut = this.nextSame = undefined;
    this.files = this.page = [];
    this.awake = [];
    this.lastNote = -1;
    this.texts.clear();
    this.setCuts([], false);
    this.list.replaceChildren();
    this.aboutOf = "";
    this.desc.draw([h("p", { class: "plan-wait" }, t("MR 설명을 읽는 중…"))]);
    this.mrLink.hidden = true;
    this.target.hidden = true;
    this.sub.replaceChildren();
    this.tabs.files.replaceChildren(t("파일"));
    this.main.replaceChildren(this.waiting());
    if (this.side === "slices") this.show("files");
    this.show("code");
    if (this.ui) {
      this.ui.note.value = "";
      this.ui.note.dispatchEvent(new Event("input"));
    }
    this.showError("");
    this.updateBar();
    this.updateFoot();
    this.main.focus({ preventScroll: true });
  }

  /** 코드가 오기 전에 코드 칸에 적는 말. */
  private waiting(): HTMLElement {
    const mr = this.want !== undefined && this.want > 0 ? this.nameOf(this.want) : undefined;
    return h("p", { class: "plan-wait", role: "status" }, mr ? t("{mr} 변경을 불러오는 중…", { mr }) : t("변경을 읽는 중…"));
  }

  private nameOf(id: number): string {
    return mrName({ forge: this.view?.review?.forge ?? this.agent?.repo?.forge ?? "gitlab", id });
  }

  /** 새 스냅샷에 맞춘다: 에이전트가 사라졌으면 닫고, 로그가 움직였으면 코드도 바뀌었는지 묻고, 기다리던 답이 왔는지 본다. */
  sync(agents: readonly AgentView[]): void {
    if (!this.dlg || !this.agent) return;
    const a = agents.find((x) => x.id === this.agent!.id);
    if (!a) return this.dlg.close();
    this.agent = a;
    if (this.asked && !this.asked.started && (a.status === "working" || a.lastReply !== this.asked.reply)) this.asked.started = true;
    this.updateBar();
    if (a.logUpdatedAt === this.checkedLog || !this.view || this.checkTimer !== undefined) return;
    const checkMs = touchDevice?.matches ? CHECK_TOUCH_MS : CHECK_MS;
    this.checkTimer = setTimeout(
      () => {
        this.checkTimer = undefined;
        this.check();
      },
      Math.max(0, this.checkedAt + checkMs - Date.now()),
    );
  }

  // ── 받아 오기 ──────────────────────────────────────────────────────

  /** 고르지 않았으면 mr 을 싣지 않는다 — 어느 변경을 보일지는 서버가 정한다. */
  private query(mr: number | undefined, explicit: boolean, extra: Record<string, string> = {}): string {
    return new URLSearchParams({ agent: this.agent?.id ?? "", ...(mr === undefined ? {} : { mr: String(mr) }), ...(explicit ? { explicit: "1" } : {}), ...extra }).toString();
  }

  /** 지금 그려 둔 변경: MR 이면 그 번호, 폴더의 것이면 0. */
  private get shown(): number {
    const r = this.view?.review;
    return r?.shown ? r.id : 0;
  }

  /** 제목과 설명을 물을 MR. 폴더가 고른 MR 의 브랜치면 코드는 폴더의 것이지만 설명은 그 MR 의 것이다. */
  private get told(): number {
    if (!this.view) return this.explicit ? (this.want ?? 0) : 0;
    return this.view?.review?.own ? this.view.review.id : this.shown;
  }

  /** 지금 그려 둔 변경이 사람이 고른 MR 인지. */
  private get chosen(): boolean {
    const r = this.view?.review;
    if (!this.view) return this.explicit;
    return r?.picked === true || r?.own === true || (this.explicit && r?.shown === true && r.id === this.want);
  }

  private load(fresh = false): void {
    const dlg = this.dlg;
    const { want } = this;
    void get<DiffView>(`/api/diff?${this.query(want, this.explicit, fresh ? { fresh: "1" } : {})}`)
      .then((view) => {
        // 그 사이 다른 변경을 골랐으면 그 답을 기다린다.
        if (this.dlg !== dlg || this.want !== want) return;
        const first = !this.view;
        this.apply(view);
        this.askMr();
        // 견줄 곳은 MR 의 대상 브랜치가 정한다. 설명이 먼저 왔으면 이 판은 이미 그것과 견준 것일 수도, 아닐 수도 있다.
        this.matchTarget();
        this.toSpot(first);
        // 코드가 없으면 읽을 것은 설명뿐이다.
        if (first && view.review?.shown && view.review.absent) this.show("about");
      })
      .catch((e: Error) => {
        if (this.dlg !== dlg) return;
        if (this.view) return this.showError(e.message);
        this.loadMr(false);
        this.sub.textContent = "";
        this.main.replaceChildren(h("p", { class: "plan-wait" }, t("변경을 읽지 못했습니다."), " ", e.message));
      });
  }

  /** 눌러서 온 자리로 간다. 이 변경에 없는 파일이면 되돌린다 — 그것만 보러 연 창(first)이면 닫는다. */
  private toSpot(first: boolean): void {
    const { spot } = this;
    this.spot = undefined;
    if (!spot || !this.view) return;
    const file = this.view.files.findIndex((f) => f.path === spot.path);
    if (file >= 0) return void this.jump({ file, n: spot.line });
    if (first) this.dlg?.close();
    spot.miss();
  }

  /** 폴더의 변경과 읽고 있는 MR 을 오간다. 세션이 읽는 MR 이 없으면 폴더의 것(0)이 본디 보일 것이라 적어 두지 않는다. */
  private turn(want: number): void {
    if (!this.agent) return;
    if (want === 0) this.wants.delete(this.agent.id);
    else this.wants.set(this.agent.id, want);
    this.want = want;
    this.explicit = false;
    this.clear();
    this.load();
  }

  /** 보이는 변경의 브랜치가 정해지거나 바뀌면 그 브랜치의 MR 을 묻는다 — 어느 브랜치를 보일지는 서버가 코드를 읽고 정한다. */
  private mrOf: string | undefined;
  private askMr(): void {
    const of = this.told ? `#${this.told}` : (this.view?.branch ?? "");
    if (this.mrOf === of) return;
    this.mrOf = of;
    this.loadMr(false);
  }

  private loadMr(fresh: boolean): void {
    const dlg = this.dlg;
    const of = this.mrOf;
    void get<MrAnswer>(`/api/diff/mr?${this.query(this.told, this.chosen, fresh ? { fresh: "1" } : {})}`)
      .catch((): MrAnswer => ({ why: "failed" }))
      .then((mr) => {
        // 그 사이 다른 브랜치로 바뀌었으면 앞 브랜치의 답이다.
        if (this.dlg !== dlg || this.mrOf !== of) return;
        this.mr = mr;
        this.renderAbout();
        this.matchTarget();
      });
  }

  /** 처음 판은 MR 을 모른 채 기본 브랜치와 견준 것이다 — MR 의 대상이 다른 브랜치면(쌓아 올린 MR) 다시 읽는다. */
  private matched = "";
  private matchTarget(): void {
    const { view, mr } = this;
    const target = mr?.mr?.target;
    if (!view || !target || this.shown || view.base === target || view.base.endsWith(`/${target}`)) return;
    const key = `${view.sig}:${target}`;
    // 그 브랜치를 받아 둔 적이 없으면 다시 읽어도 같다. 되풀이하지 않는다.
    if (this.matched === key) return;
    this.matched = key;
    this.load();
  }

  private check(): void {
    const dlg = this.dlg;
    const have = (this.next ?? this.view)?.sig;
    const { want } = this;
    if (!dlg || !have || document.hidden) return;
    this.checkedAt = Date.now();
    this.checkedLog = this.agent?.logUpdatedAt;
    void get<DiffView | { same: true }>(`/api/diff?${this.query(want, this.explicit, { have })}`)
      .then((got) => {
        if (this.dlg !== dlg || this.want !== want || "same" in got) return;
        // 읽던 것을 그대로 올렸거나 합쳤으면 코드는 같다 — 머리의 말만 바꾼다. 고쳤다가 되돌렸으면 새로 볼 것이 없다.
        // 덩어리를 보는 사이 다시 나눴으면 보던 덩어리가 눈앞에서 바뀐다 — 그것도 누를 때까지 들고 있는다.
        const was = this.view?.slices;
        const recut = this.cut !== undefined && was?.at !== got.slices?.at;
        if (this.view && sameFiles(this.view, got) && !this.view.review?.shown === !got.review?.shown && !recut) {
          this.view = got;
          this.next = undefined;
          this.renderSub(got);
          this.askMr();
          if (was?.at !== got.slices?.at || was?.moved !== got.slices?.moved) {
            this.placeCuts(got, was?.at, false);
            this.decorate();
          }
        } else this.next = got.sig === this.view?.sig ? undefined : got;
        this.updateBar();
      })
      .catch(() => {});
  }

  private reload(): void {
    // 가져오지 못한 MR 을 다시 받아 본다. 몇 초 걸릴 수 있어 불러오는 중이라고 적는다.
    if (!this.next && this.view?.review?.shown && this.view.review.absent) {
      this.clear();
      return this.load(true);
    }
    if (this.next) {
      this.apply(this.next);
      this.askMr();
    } else this.load(true);
    this.loadMr(true);
  }

  // ── 그리기 ─────────────────────────────────────────────────────────

  private resetMarks(): void {
    this.cur = this.anchor = this.pick = this.editRow = this.lostTop = undefined;
    this.painted = [];
    this.onEls = [];
    this.cmtEls = [];
  }

  /**
   * 어느 브랜치의 변경인지. 머리에는 이름만 늘 적고, 폴더의 지금 코드가 아닌 것(읽고 있는 MR, 다른 브랜치, 이미 들어간 것)이면 그 까닭을
   * 코드 바로 위에 이름과 함께 크게 적는다 — 지금 브랜치의 고침으로 잘못 읽지 않게. 머리에 딱지를 달아 같은 말을 되풀이하지 않는다.
   */
  private renderSub(view: DiffView): void {
    const adds = view.files.reduce((s, f) => s + f.add, 0);
    const dels = view.files.reduce((s, f) => s + f.del, 0);
    const { landed: l, away, review: r } = view;
    const way = (): HTMLElement => h("span", { class: "df-way" }, h("b", {}, view.branch ?? (r?.shown ? mrName(r) : "HEAD")), " ", view.base ? h("span", {}, `→ ${view.base}`) : null);
    this.sub.replaceChildren(way(), h("span", { class: "df-sum" }, ...counts(adds, dels)));
    const picked = this.picked !== undefined && this.picked !== r?.id && this.picked !== r?.session ? this.picked : undefined;
    this.target.hidden = !l && !away && !r && picked === undefined;
    if (this.target.hidden) return;
    const said: HTMLElement[] = [];
    const say = (strong: string | undefined, text: string): void => void said.push(h("p", {}, strong ? h("b", {}, strong) : null, strong && text ? " " : "", text));
    const swap = (label: string, run: () => void): HTMLElement => {
      const b = h("button", { class: "btn", type: "button" }, label);
      b.addEventListener("click", run);
      return b;
    };
    if (r?.shown && r.absent) {
      say(t("선택한 {mr} 의 코드를 가져오지 못했습니다.", { mr: mrName(r) }), t("없는 번호이거나, 이 PC 에서 원격 저장소에 닿지 못했습니다. 잠시 뒤 다시 읽거나(R) 위의 단추로 브라우저에서 열어 주세요."));
    } else if (r?.shown && r.picked) {
      const mr = mrName(r);
      say(t("선택한 {mr} 의 변경입니다.", { mr }), r.here ? t("폴더의 지금 브랜치({here})가 아니라 올라온 커밋({at})의 코드입니다.", { here: r.here, at: r.at ?? "" }) : t("폴더의 지금 코드가 아니라 올라온 커밋({at})의 코드입니다.", { at: r.at ?? "" }));
      if (r.behind) say(undefined, t("그 뒤로 새 커밋이 올라왔습니다. 다시 읽으면(R) 받아 옵니다."));
    } else if (r?.shown) {
      const mr = mrName(r);
      say(t("이 세션이 읽고 있는 {mr} 의 변경입니다.", { mr }), r.here ? t("폴더의 지금 브랜치({here})가 아니라 올라온 커밋({at})의 코드입니다.", { here: r.here, at: r.at ?? "" }) : t("폴더의 지금 코드가 아니라 올라온 커밋({at})의 코드입니다.", { at: r.at ?? "" }));
      if (r.behind) say(undefined, t("그 뒤로 새 커밋이 올라왔습니다. 에이전트가 받으면 여기에도 보입니다."));
    } else if (l || away) {
      const what = l && (l.how === "merge" ? t("이미 합친 변경입니다 — {when}.", { when: moment(l.at) }) : t("이미 올린 변경입니다 — {when}.", { when: moment(l.at) }));
      const why = away
        ? away.here
          ? t("지금 브랜치({here})에는 바뀐 것이 없어, 마지막으로 커밋한 브랜치를 보여 줍니다({when}).", { here: away.here, when: moment(away.at) })
          : t("지금은 브랜치 없이 커밋 하나를 꺼내 두었고 바뀐 것이 없어, 마지막으로 커밋한 브랜치를 보여 줍니다({when}).", { when: moment(away.at) })
        : l?.how === "merge"
          ? t("새로 바뀐 것이 없어 이 브랜치가 합쳐질 때의 것을 보여 줍니다.")
          : t("새로 바뀐 것이 없어 이 PC 에서 마지막에 올린 것을 보여 줍니다.");
      say(what, why);
    }
    if (r?.own) say(undefined, t("선택한 {mr} 은 이 폴더의 지금 브랜치입니다. 아직 올리지 않은 고침까지 보여 줍니다.", { mr: mrName(r) }));
    else if (r && !r.shown) {
      const mr = mrName(r);
      say(undefined, r.absent ? t("이 세션이 읽고 있는 {mr} 의 커밋이 이 PC 에 없어 여기서는 보여 줄 수 없습니다. 에이전트가 받으면(git fetch) 보입니다.", { mr }) : t("폴더의 변경입니다. 이 세션이 읽고 있는 {mr} 도 볼 수 있습니다.", { mr }));
    }
    if (said.length === 0) say(undefined, t("폴더의 변경입니다."));
    // 갈 수 있는 다른 변경들: 폴더의 것, 세션이 읽고 있는 MR, 글에서 골랐던 MR.
    const turns: HTMLElement[] = [];
    if (r?.shown) turns.push(swap(t("폴더의 변경 보기"), () => this.turn(r.picked ? (r.session ? -r.session : 0) : -r.id)));
    const session = r?.session ?? (r && !r.shown && !r.own && !r.absent ? r.id : undefined);
    if (session !== undefined) turns.push(swap(t("{mr} 보기", { mr: this.nameOf(session) }), () => this.turn(session)));
    if (picked !== undefined) turns.push(swap(t("{mr} 보기", { mr: this.nameOf(picked) }), () => this.pickMr(picked)));
    this.target.className = `df-target ${r?.shown ? "review" : away ? "away" : l ? "" : "quiet"}`;
    this.target.replaceChildren(icon(away || r ? "branch" : "check"), h("div", {}, l || away || (r?.shown && !r.absent) ? way() : null, ...said), ...(turns.length ? [h("div", { class: "df-turns" }, ...turns)] : []));
  }

  /** 새 판을 그린다. 다시 그리는 것이면 읽던 줄이 같은 높이에 오게 한다. */
  private apply(view: DiffView): void {
    if (this.view?.sig === view.sig && this.view.base === view.base) {
      this.next = undefined;
      return this.updateBar();
    }
    const again = this.view !== undefined;
    const top = this.pick?.b ?? (this.cur && this.visible(this.cur) ? this.cur : this.firstVisible());
    const mark = again && top ? { path: top.u.f.path, row: top.r, dy: top.el.getBoundingClientRect().top } : undefined;
    // 적던 댓글과 커서는 새 판의 같은 줄로 옮긴다.
    const editing = this.pick && { path: this.pick.a.u.f.path, rows: this.pick.a.u.lines.slice(this.pick.a.i, this.pick.b.i + 1).map((l) => quote(l.r)), body: this.editRow?.querySelector("textarea")?.value ?? "" };
    const cursor = this.cur && { path: this.cur.u.f.path, rows: [this.cur.r], body: "" };
    const folds = new Map(this.files.map((u) => [u.f.path, { folded: (u.kept ?? u).folded, hash: u.f.hash }]));
    const wasCut = this.view?.slices?.at;
    if (this.view?.sig !== view.sig) this.texts.clear();
    clearTimeout(this.drawTimer);
    this.resetMarks();
    this.view = view;
    this.next = this.nextSame = undefined;
    this.current = this.aim = undefined;

    this.renderSub(view);
    this.tabs.files.replaceChildren(t("파일"), h("b", {}, String(view.files.length)));

    const seen = this.draft()?.seen ?? {};
    let total = 0;
    this.files = view.files.map((f, i) => {
      const u = this.fileUi(f, i);
      const size = f.hunks.reduce((s, x) => s + x.lines.length, 0);
      total += size;
      const was = folds.get(f.path);
      u.viewed.checked = seen[f.path] === f.hash;
      u.folded = was && was.hash === f.hash ? was.folded : u.viewed.checked || total > FOLD_TOTAL || heavy(f, size);
      return u;
    });
    this.list.replaceChildren(...this.files.map((u) => u.item));
    this.awake = [];
    const enter = !again && !this.spot;
    this.placeCuts(view, wasCut, enter);
    for (const u of this.files) this.syncFile(u);
    this.arrange();
    if (this.ui) {
      const d = this.draft();
      if (d && this.ui.note.value !== d.text) {
        this.ui.note.value = d.text;
        fitCompose(this.ui.note);
      }
    }

    const at = mark ? this.page.find((u) => u.f.path === mark.path) : undefined;
    if (at) this.wake(at, false);
    this.drawSome(at);
    this.renderAbout();
    this.cur = cursor && this.linesOf(cursor)?.[0];
    this.paintCursor();
    const spot = editing && this.linesOf(editing);
    if (spot) this.pick = { a: spot[0]!, b: spot.at(-1)! };
    // 그 줄이 사라졌으면 적던 글을 댓글로 남긴다 — 단 때의 줄과 함께 파일 머리 밑에 보인다.
    else if (editing?.body.trim()) this.draft()?.notes.push({ ...editing, body: editing.body.trim() });
    this.decorate();
    if (spot && this.editRow) {
      const input = this.editRow.querySelector("textarea")!;
      input.value = editing!.body;
      fitCompose(input);
    }
    // 댓글까지 놓은 뒤에 굴린다 — 그 전에는 아래가 모자라 끝까지 못 굴릴 수 있다.
    if (at && mark) {
      const line = this.linesOf({ path: mark.path, rows: [mark.row], body: "" })?.[0];
      this.main.scrollTop += (line?.el ?? at.el).getBoundingClientRect().top - (line ? mark.dy : this.main.getBoundingClientRect().top);
    } else this.main.scrollTop = 0;
    this.follow();
    this.updateBar();
    this.updateFoot();
    // 접어 둔 왼쪽 칸은 접은 채 둔다 — 코드 위의 띠로도 넘긴다.
    const tucked = this.split.at;
    if (enter && this.cut !== undefined) this.show("slices");
    else if (this.cut === undefined && this.side === "slices") this.show("files");
    if (tucked === "side") this.split.fold(tucked);
  }

  // ── 덩어리 ─────────────────────────────────────────────────────────

  /** 이 판의 줄에 맞춘 덩어리들을 목록에 놓고, 볼 것을 정한다: 보던 덩어리, 창을 여는 것이면(enter) 아직 안 본 첫 덩어리. */
  private placeCuts(view: DiffView, was: string | undefined, enter: boolean): void {
    const cuts = view.slices ? placeSlices(view.slices.items, this.files.map((u) => ({ path: u.f.path, status: u.f.status, rows: u.rows }))) : [];
    const same = was === view.slices?.at;
    if (!same) this.lastCut = undefined;
    this.cuts = cuts;
    if (this.cut !== undefined || enter) this.cut = same && this.cut !== undefined && this.cuts[this.cut]?.at.size ? this.cut : this.resume();
    this.setCuts(cuts, view.slices?.moved === true);
  }

  private setCuts(cuts: Cut[], moved: boolean): void {
    this.cuts = cuts;
    this.tabs.slices.hidden = this.cuts.length === 0;
    this.tabs.slices.replaceChildren(t("덩어리"), h("b", {}, String(this.cuts.filter((c) => c.n > 0).length)));
    this.nav.draw(this.cuts, moved);
    this.nav.mark((i) => this.passed(i));
    this.paintCut();
  }

  private paintCut(): void {
    if (this.dlg) this.dlg.toggleAttribute("data-cut", this.cut !== undefined);
    this.nav.at(this.cut, this.cut !== undefined && this.cutBeside(this.cut, -1) !== undefined);
  }

  /** 이어 읽을 덩어리: 아직 안 본 첫 덩어리, 다 봤으면 처음 것. */
  private resume(): number | undefined {
    const able = [...this.cuts.keys()].filter((i) => this.cuts[i]!.at.size > 0);
    return able.find((i) => !this.passed(i)) ?? able[0];
  }

  /** 코드의 자리를 모르는 덩어리는 건너뛴다. */
  private cutBeside(k: number, dir: 1 | -1): number | undefined {
    for (let i = k + dir; i >= 0 && i < this.cuts.length; i += dir) if (this.cuts[i]!.at.size > 0) return i;
    return undefined;
  }

  /** 다시 나눴거나 그 덩어리의 코드가 바뀌었으면 안 본 것이다. */
  private seal(k: number): string {
    return `${this.view?.slices?.at} ${this.cuts[k]!.sign}`;
  }

  private passed(k: number): boolean {
    return this.draft()?.seen[cutKey(this.cuts[k]!)] === this.seal(k);
  }

  private pass(k: number, on: boolean): void {
    const d = this.draft();
    if (!d || this.passed(k) === on) return;
    if (on) d.seen[cutKey(this.cuts[k]!)] = this.seal(k);
    else delete d.seen[cutKey(this.cuts[k]!)];
    this.saveSoon();
    this.nav.mark((i) => this.passed(i));
  }

  /** 이전·다음 덩어리로. 앞으로 가면 보던 것은 본 것이다. 마지막까지 봤으면 목록을 보인다. */
  private stepCut(dir: 1 | -1): void {
    const { cut } = this;
    if (cut === undefined) return;
    if (dir > 0) this.pass(cut, true);
    const to = this.cutBeside(cut, dir);
    if (to !== undefined) this.cutTo(to);
    else if (dir > 0) this.show("slices");
  }

  /** 코드 칸을 덩어리 하나로 좁히거나 변경 전체로(undefined) 넓힌다. 넓힐 때는 읽던 줄이 같은 높이에 남는다. */
  private cutTo(k: number | undefined): void {
    if (this.cut === k) return;
    this.keepEdit();
    this.lastCut = k ?? this.cut;
    const { cur } = this;
    const hold = k === undefined ? (cur && this.visible(cur) ? cur : this.firstVisible()) : undefined;
    const y = hold?.el.getBoundingClientRect().top;
    this.cut = k;
    this.cur = this.anchor = undefined;
    this.paintCursor();
    this.arrange();
    this.paintCut();
    if (hold?.u.folded) {
      hold.u.folded = false;
      this.syncFile(hold.u);
    }
    if (hold) this.wake(hold.u, false);
    this.drawSome(hold?.u);
    this.decorate();
    if (hold?.u.lines.includes(hold) && y !== undefined) {
      if (hold === cur) this.cur = cur;
      this.paintCursor();
      this.main.scrollTop += hold.el.getBoundingClientRect().top - y;
      this.follow();
    } else if (hold) this.toFile(hold.u);
    else {
      this.main.scrollTop = 0;
      this.follow();
    }
  }

  /** 덩어리에서 나와 변경 전체를 코드 칸에 둔다. */
  private whole(): void {
    if (this.cut === undefined) return;
    const tucked = this.split.at;
    if (this.side === "slices") this.show("files");
    else this.cutTo(undefined);
    this.show("code");
    if (tucked === "side") this.split.fold(tucked);
  }

  /** 파일의 토막들을 처음대로, 덩어리를 보는 중이면 그 덩어리의 것만 남긴다. */
  private trim(u: FileUi): void {
    const spans = this.cut === undefined ? undefined : this.cuts[this.cut]!.at.get(u.i);
    const cut = spans && cutParts(u.base, spans);
    u.parts = cut ? cut.parts : [...u.base];
    u.out = cut?.out;
    u.full = false;
  }

  /** 코드 칸에 놓을 파일들을 고르고, 덩어리의 파일은 그 줄만 남긴다. 그리는 것은 drawSome 이 한다. */
  private arrange(): void {
    clearTimeout(this.drawTimer);
    for (const el of [this.current?.item, this.current?.el]) el?.classList.remove("cur");
    this.current = this.aim = undefined;
    for (const u of this.awake) u.code.style.contentVisibility = "";
    this.awake = [];
    const cut = this.cut === undefined ? undefined : this.cuts[this.cut]!;
    for (const u of this.files) {
      const spans = cut?.at.get(u.i);
      if (!spans && !u.kept) continue;
      if (spans) {
        u.kept ??= { parts: u.parts, folded: u.folded, full: u.full };
        this.trim(u);
        u.folded = heavy(u.f, spans.reduce((s, [a, b]) => s + b - a + 1, 0));
      } else {
        Object.assign(u, u.kept);
        u.kept = u.out = undefined;
      }
      u.lines = [];
      u.drawn = false;
      this.syncFile(u);
    }
    this.page = cut ? this.files.filter((u) => cut.at.has(u.i)) : this.files;
    if (cut) return this.main.replaceChildren(...this.page.map((u) => u.el));
    const { view } = this;
    if (view?.review?.shown && view.review.absent) this.main.replaceChildren(this.target);
    else if (this.files.length === 0) this.main.replaceChildren(this.target, h("p", { class: "plan-wait" }, t("{branch} 브랜치에는 {base} 에서 바뀐 것이 없습니다.", { branch: view?.branch ?? "HEAD", base: view?.base ?? "" })));
    else this.main.replaceChildren(this.target, ...this.files.map((u) => u.el));
    if (view?.cut) this.main.append(h("p", { class: "plan-wait" }, t("변경이 너무 커서 뒤쪽 파일은 싣지 못했습니다.")));
  }

  // ── 줄과 파일 ──────────────────────────────────────────────────────

  /** 댓글이 가리키는 줄들을 지금 판에서 찾는다. 접힌 파일이면 찾지 않는다. */
  private linesOf(note: DiffNote): Line[] | undefined {
    const u = this.page.find((x) => x.f.path === note.path);
    if (!u || u.folded) return undefined;
    if (!u.drawn) this.draw(u);
    const at = locate(note, u.lines, rowOfLine);
    return at && u.lines.slice(at[0], at[1] + 1);
  }

  /** 접지 않은 파일을 앞에서부터 그린다. 큰 변경이 창을 멈추지 않게 나눠 그리되, 찾기(Ctrl+F)가 닿도록 끝까지 다 그린다. */
  private drawSome(first?: FileUi, afterChunk = false): void {
    const drawn: FileUi[] = [];
    if (first && !first.folded && !first.drawn) {
      this.draw(first);
      drawn.push(first);
    }
    let rows = 0;
    let more = false;
    for (const u of this.page) {
      if (u.drawn || u.folded) continue;
      if (rows > DRAW_ROWS) {
        more = true;
        break;
      }
      // 읽던 자리 위에 그려 넣어 높이가 늘면 그만큼 굴려 자리를 지킨다(브라우저의 스크롤 고정이 해 준다).
      this.draw(u);
      drawn.push(u);
      rows += u.lines.length;
    }
    if (afterChunk && drawn.length > 0) {
      const notes = this.draft()?.notes;
      if (notes && notes.length > 0) {
        const paths = new Set(drawn.map((u) => u.f.path));
        if (notes.some((n) => n.mr === undefined && paths.has(n.path))) this.decorate();
      }
    }
    if (more) {
      this.drawTimer = setTimeout(() => this.drawSome(undefined, true), 0);
    }
  }

  private fileUi(f: DiffFile, i: number): FileUi {
    const cut = f.path.lastIndexOf("/") + 1;
    const name = f.path.slice(cut);
    const badge = h("span", { class: "df-notes", hidden: "" });
    const state = f.status === "added" ? t("새 파일") : f.status === "deleted" ? t("지움") : f.status === "renamed" ? t("이름 바뀜") : "";
    const item = h("button", { class: `df-item ${f.status}`, type: "button", title: f.path }, h("span", { class: "nm" }, name), badge, h("span", { class: "ct" }, ...counts(f.add, f.del)), h("span", { class: "dir" }, h("bdi", {}, f.path.slice(0, Math.max(0, cut - 1)))));
    const fold = h("button", { class: "btn icon df-fold", type: "button" }, icon("chevron"));
    const viewed = h("input", { type: "checkbox" });
    const canWhole = gapsOf(f).some((g) => g !== undefined);
    const whole = canWhole ? h("button", { class: "btn df-whole", type: "button", "aria-pressed": "false", title: t("바뀐 곳만 보기와 파일 전체 보기를 오갑니다 (L)") }, icon("tall"), h("span", {}, t("파일 전체"))) : undefined;
    const head = h(
      "header",
      { class: "df-head" },
      fold,
      h("div", { class: "df-path", title: f.old ? `${f.old} → ${f.path}` : f.path }, h("span", { class: "dir" }, h("bdi", {}, f.path.slice(0, cut))), h("b", {}, name), f.old ? h("span", { class: "was" }, t("전: {name}", { name: f.old })) : null),
      state ? h("span", { class: `df-chip ${f.status}` }, state) : null,
      f.dirty ? h("span", { class: "df-chip", title: t("아직 커밋하지 않은 고침이 들어 있습니다 — MR 에는 아직 없습니다") }, t("커밋 전")) : null,
      h("span", { class: "ct" }, ...counts(f.add, f.del)),
      whole,
      h("label", { class: "df-seen", title: t("봤다고 표시하고 접습니다. 뒤에 고쳐지면 표시가 풀립니다 (V)") }, viewed, h("span", {}, t("봤음"))),
    );
    const lost = h("div", { class: "df-lost" });
    const code = h("div", { class: "df-code" });
    const el = h("section", { class: "df-file", "data-f": String(i), "aria-label": f.path }, head, lost, code);
    const u: FileUi = { f, i, lang: langOfExt(/\.([^./]+)$/.exec(name)?.[1] ?? name), el, lost, code, fold, whole, viewed, item, badge, base: [], rows: [], parts: [], out: undefined, kept: undefined, lines: [], marked: false, drawn: false, folded: false, full: false };
    const gaps = gapsOf(f);
    f.hunks.forEach((hunk, k) => {
      if (gaps[k]) u.base.push(gaps[k]!);
      const rows = hunkRows(hunk, { mark: false });
      u.base.push(rows.map((r) => ({ r, u, i: 0, el: code })));
      u.rows.push(...rows);
    });
    const tail = gaps[f.hunks.length];
    if (tail) u.base.push(tail);
    u.parts = [...u.base];

    fold.addEventListener("click", () => this.setFolded(u, !u.folded));
    // 머리의 빈 곳을 눌러도 접고 편다.
    head.addEventListener("click", (e) => {
      if (e.target instanceof Element && !e.target.closest("button, label, input") && !window.getSelection()?.toString()) this.setFolded(u, !u.folded);
    });
    whole?.addEventListener("click", () => void this.toggleWhole(u));
    viewed.addEventListener("change", () => this.setViewed(u, viewed.checked));
    item.addEventListener("click", () => {
      // 좁은 화면에서는 코드 칸이 숨어 있다. 숨은 칸은 굴려지지 않으니 먼저 보인다.
      this.show("code");
      this.toFile(u);
    });
    return u;
  }

  /** 파일 머리와 목록 줄의 상태(접힘·봤음)를 맞춘다. */
  private syncFile(u: FileUi): void {
    u.el.classList.toggle("folded", u.folded);
    u.fold.setAttribute("aria-expanded", String(!u.folded));
    u.fold.title = u.folded ? t("펴기") : t("접기");
    u.fold.setAttribute("aria-label", u.fold.title);
    u.item.classList.toggle("seen", u.viewed.checked);
    u.whole?.setAttribute("aria-pressed", String(u.full));
  }

  private draw(u: FileUi): void {
    u.drawn = true;
    const { f } = u;
    const note = (text: string): HTMLElement => h("p", { class: "df-none" }, text);
    if (f.secret) return u.code.replaceChildren(note(t("비밀이 든 파일로 보여 내용을 싣지 않았습니다.")));
    if (f.binary) return u.code.replaceChildren(note(t("글이 아닌 파일이라 내용을 보여 줄 수 없습니다.")));
    if (u.parts.length === 0) return u.code.replaceChildren(note(f.cut ? t("파일이 너무 커서 싣지 않았습니다.") : f.status === "renamed" ? t("이름만 바뀌었습니다.") : f.status === "modified" ? t("권한만 바뀌었습니다.") : t("빈 파일입니다.")));
    // 접힌 파일의 wordDiff LCS 는 처음 실제로 그릴 때 한 번만 계산한다.
    if (!u.marked) {
      u.marked = true;
      for (const part of u.base) {
        if (Array.isArray(part)) markChanges(part.map(rowOfLine));
      }
    }
    const out = document.createDocumentFragment();
    u.lines = [];
    // 옛 줄과 새 줄은 주석이 따로 열리고 닫힌다 — 색칠 상태도 따로 이어 간다.
    const olds = createHighlightState();
    const news = createHighlightState();
    let joined = false;
    for (const part of u.parts) {
      if (isGap(part)) {
        out.append(this.gapRow(u, part));
        joined = false;
        continue;
      }
      if (isRest(part)) {
        out.append(this.restRow(u, part));
        joined = false;
        continue;
      }
      if (!joined) {
        openState(news, u.lang, part.map((l) => l.r));
        olds.block = news.block;
      }
      joined = true;
      for (const l of part) {
        const { r } = l;
        l.i = u.lines.length;
        u.lines.push(l);
        const tx = codeText(r, u.lang, r.k === "del" ? olds : news);
        if (r.more) tx.append(h("span", { class: "df-more" }, t("… {n}자 더", { n: r.more.toLocaleString() })));
        if (r.k === "ctx") olds.block = news.block;
        const ln = document.createElement("button");
        ln.type = "button";
        ln.className = "ln";
        // 줄마다 단추라 Tab 이 수천 번 걸린다 — 키로는 J/K 와 C 로 단다.
        ln.tabIndex = -1;
        if (r.o !== undefined) ln.dataset.o = String(r.o);
        if (r.n !== undefined) ln.dataset.n = String(r.n);
        ln.setAttribute("aria-label", t("이 줄에 댓글"));
        const row = document.createElement("div");
        row.className = `df-row ${r.k}${u.out?.has(l) ? " out" : ""}`;
        row.dataset.i = String(l.i);
        row.append(ln, tx);
        l.el = row;
        out.append(row);
      }
    }
    if (f.cut) out.append(note(t("줄이 너무 많아 앞부분만 보여 줍니다.")));
    // 화면 밖의 파일은 브라우저가 그리지 않는다(content-visibility). 스크롤 막대가 튀지 않게 어림한 높이를 준다 — 한 번 그린 뒤로는 잰 높이를 쓴다.
    u.code.style.containIntrinsicHeight = `auto ${Math.round(u.lines.length * LINE_PX)}px`;
    u.code.replaceChildren(out);
  }

  /** 접힌 줄 자리. 누르면 아래 토막에 붙은 쪽부터(파일 끝이면 위에서부터) 편다. */
  private gapRow(u: FileUi, gap: Gap): HTMLElement {
    const size = gap.to === undefined ? undefined : gap.to - gap.from + 1;
    const btn = h("button", { class: "df-gap", type: "button", title: t("접힌 줄을 폅니다") }, icon("tall"), h("span", {}, size === undefined ? t("아래 줄 더 보기") : t("{n}줄 접힘", { n: size })), gap.head ? h("code", {}, gap.head) : null);
    btn.addEventListener("click", () => void this.expand(u, [gap], false));
    return btn;
  }

  /** 보고 있는 덩어리 밖의 변경을 접은 자리. 누르면 그 자리에서 편다. */
  private restRow(u: FileUi, rest: Rest<Line>): HTMLElement {
    const btn = h("button", { class: "df-gap", type: "button", title: t("접힌 줄을 폅니다") }, icon("tall"), h("span", {}, t("이 덩어리 밖의 변경 {n}줄", { n: rest.n })));
    btn.addEventListener("click", () => {
      const at = u.parts.indexOf(rest);
      if (at < 0) return;
      u.parts.splice(at, 1, ...rest.rest);
      this.redraw(u);
    });
    return btn;
  }

  private readonly texts = new Map<string, Promise<string[]>>();
  /** 그 파일의 지금 글(줄 배열). 같은 판을 읽는 동안은 한 번만 받는다. */
  private textOf(u: FileUi): Promise<string[]> {
    const key = `${this.view?.sig}\0${u.f.path}`;
    let p = this.texts.get(key);
    if (!p) {
      p = get<{ text: string }>(`/api/diff/file?${this.query(this.shown, this.shown > 0 && this.chosen, { path: u.f.path })}`).then(({ text }) => {
        const src = text.split("\n");
        if (src.at(-1) === "") src.pop();
        return src;
      });
      p.catch(() => this.texts.delete(key));
      if (this.texts.size > 30) this.texts.clear();
      this.texts.set(key, p);
    }
    return p;
  }

  /** 접힌 줄을 편다. all 이면 통째로, 줄 번호면 그 둘레만, 아니면 길 때는 조금씩. 보던 줄은 제자리에 둔다. */
  private async expand(u: FileUi, gaps: readonly Gap[], all: boolean | number): Promise<void> {
    const view = this.view;
    let src: string[];
    try {
      src = await this.textOf(u);
    } catch (e) {
      return this.showError((e as Error).message);
    }
    if (this.view !== view || !this.files.includes(u)) return;
    // 읽어 온 뒤로 파일이 바뀌었으면 줄이 어긋난다. 보이는 줄로 맞춰 보고, 다르면 새 판을 읽게 한다.
    if (u.parts.some((p) => Array.isArray(p) && p.some((l) => l.r.n !== undefined && capLine(src[l.r.n - 1]?.replace(/\r$/, "") ?? "\0")[0] !== l.r.t))) {
      this.texts.clear();
      this.check();
      return this.showError(t("이 파일이 그새 바뀌었습니다. 새로 보기를 눌러 주세요."));
    }
    for (const gap of gaps) {
      const at = u.parts.indexOf(gap);
      if (at < 0) continue;
      const end = Math.min(gap.to ?? src.length, src.length);
      const size = end - gap.from + 1;
      const step = all === true ? GAP_MAX : size <= GAP_ALL ? size : GAP_STEP;
      const down = gap.to === undefined;
      let from = down ? gap.from : Math.max(gap.from, end - step + 1);
      let to = down ? Math.min(end, gap.from + step - 1) : end;
      if (typeof all === "number") {
        // 몇 줄만 남는 쪽은 마저 편다.
        const near = Math.min(all, end);
        from = near - gap.from > GAP_STEP * 1.5 ? near - GAP_STEP : gap.from;
        to = end - near > GAP_STEP * 1.5 ? near + GAP_STEP : end;
      }
      const lines: Line[] = [];
      for (let n = from; n <= to; n += 1) {
        const [t, more] = capLine((src[n - 1] ?? "").replace(/\r$/, ""));
        lines.push({ r: { k: "ctx", o: n + gap.shift, n, t, ...(more ? { more } : {}) }, u, i: 0, el: u.code });
      }
      const above: Gap[] = from > gap.from ? [{ ...gap, to: from - 1, ...(to < end ? { head: "" } : {}) }] : [];
      const below: Gap[] = to < end ? [{ ...gap, from: to + 1 }] : [];
      u.parts.splice(at, 1, ...above, ...(lines.length ? [lines] : []), ...below);
    }
    this.redraw(u);
  }

  /** 파일 하나를 다시 그리되, 보던 줄(커서가 보이면 커서)을 같은 높이에 둔다. */
  private redraw(u: FileUi): void {
    const hold = this.cur && this.visible(this.cur) ? this.cur : this.firstVisible();
    const y = hold?.el.getBoundingClientRect().top;
    this.draw(u);
    this.decorate();
    this.paintCursor();
    if (hold && y !== undefined && hold.el.isConnected) this.main.scrollTop += hold.el.getBoundingClientRect().top - y;
    this.syncFile(u);
  }

  /** 바뀐 곳만 ↔ 파일 전체. */
  private async toggleWhole(u: FileUi): Promise<void> {
    if (!u.whole) return;
    if (!u.full) {
      this.setFolded(u, false);
      u.full = true;
      const { cut } = this;
      u.parts = u.parts.flatMap((p) => (isRest(p) ? p.rest : [p]));
      await this.expand(u, u.parts.filter(isGap), true);
      // 그 사이 다른 덩어리로 갔으면 토막들은 새로 놓인 것이다.
      if (this.cut !== cut) return;
      u.full = !u.parts.some((p) => isGap(p));
      return this.syncFile(u);
    }
    // 처음 토막으로 되돌린다. 줄 개체는 그대로라 커서가 남은 줄에 있으면 그대로다.
    const hold = this.firstVisible();
    this.trim(u);
    const lines = new Set(u.parts.flatMap((p) => (Array.isArray(p) ? p : [])));
    const drop = (l: Line | undefined): boolean => l !== undefined && l.u === u && !lines.has(l);
    if (drop(this.cur)) this.cur = this.anchor = undefined;
    if (drop(this.anchor)) this.anchor = undefined;
    if (this.pick && (drop(this.pick.a) || drop(this.pick.b))) this.pick = undefined;
    this.redraw(u);
    // 보던 줄이 접혀 사라졌으면 그 아래 첫 변경으로 간다.
    if (hold?.u === u && !lines.has(hold)) {
      const n = hold.r.n ?? 0;
      const to = u.lines.find((l) => (l.r.n ?? 0) >= n) ?? u.lines.at(-1);
      if (to) this.reveal(to);
    }
  }

  private setFolded(u: FileUi, folded: boolean): void {
    if (u.folded === folded) return;
    // 길게 읽던 파일을 접으면 머리가 화면 위로 사라진 채 아래 파일이 올라온다 — 접은 파일의 머리를 보이는 자리에 둔다.
    const above = u.el.getBoundingClientRect().top < this.main.getBoundingClientRect().top;
    u.folded = folded;
    if (!folded && !u.drawn) this.draw(u);
    if (folded && this.cur?.u === u) this.cur = this.anchor = undefined;
    if (folded && this.pick?.a.u === u) this.pick = undefined;
    this.syncFile(u);
    this.decorate();
    this.paintCursor();
    if (folded && above) u.el.scrollIntoView({ block: "start" });
    this.follow();
  }

  private setViewed(u: FileUi, on: boolean): void {
    u.viewed.checked = on;
    const d = this.draft();
    if (d) {
      if (on) d.seen[u.f.path] = u.f.hash;
      else delete d.seen[u.f.path];
      this.saveSoon();
    }
    this.setFolded(u, on);
    this.syncFile(u);
  }

  private renderAbout(): void {
    const { mr } = this;
    if (!mr) return;
    const m = mr.mr;
    const { told } = this;
    const repo = this.agent?.repo;
    this.mrLink.hidden = !m;
    this.tabs.about.classList.toggle("none", !m);
    // 설명을 못 읽어도 고른 MR 은 브라우저에서 열 수 있다.
    if (!m && told && repo) this.linkMr({ forge: repo.forge, id: told, url: mrUrl(repo, told), title: this.nameOf(told) });
    if (!m) {
      const why = mr.why === "tool" ? t("MR 설명을 읽으려면 이 PC 에 glab(GitLab)이나 gh(GitHub)가 있어야 합니다.") : mr.why === "failed" ? t("MR 을 묻지 못했습니다. 이 PC 의 glab·gh 로그인과 네트워크를 확인해 주세요.") : t("{branch} 브랜치로 열린 MR 이 없습니다.", { branch: this.view?.branch ?? "HEAD" });
      this.aboutOf = "";
      this.desc.draw([h("p", { class: "plan-wait" }, why)]);
      this.hold(this.held);
      return;
    }
    this.linkMr(m);
    // 숨은 말(<!-- -->)은 빼되 줄 수는 지킨다 — 댓글이 인용하는 줄 번호가 MR 의 원문과 같게.
    const body = m.body.replace(/<!--[\s\S]*?-->/g, (x) => x.replace(/[^\n]+/g, ""));
    const files = this.view?.files ?? [];
    const absent = this.view?.review?.shown === true && this.view.review.absent === true;
    const of = JSON.stringify([this.view?.branch, absent, m, files.map((f) => f.path)]);
    // 같은 글이면 다시 그리지 않는다 — 적던 댓글과 고른 자리가 그대로 남는다.
    if (this.aboutOf !== of) {
      this.aboutOf = of;
      const title = h("div", { class: "df-title" }, m.merged ? h("span", { class: "df-chip landed" }, t("이미 합침")) : m.draft ? h("span", { class: "df-chip" }, "Draft") : null, m.title);
      // 좁은 화면에서는 코드 칸의 띠가 숨어 있다 — 왜 설명만 나오는지 여기에도 적는다.
      if (absent && this.main.clientHeight === 0) title.append(h("p", { class: "plan-wait" }, t("선택한 {mr} 의 코드를 가져오지 못했습니다.", { mr: mrName(m) })));
      if (body.trim()) this.desc.draw([title, prose(body, 0, { files: filesIn(body, files), repo })], body, mrName(m));
      else this.desc.draw([title, h("p", { class: "plan-wait" }, t("설명이 비어 있습니다."))]);
      this.hold(this.held);
    } else this.desc.decorate();
    for (const link of this.about.querySelectorAll("a")) {
      const here = codeLink(link.href, files) !== undefined;
      link.classList.toggle("df-jump", here);
      if (link.dataset.mrOpen === undefined) link.title = here ? t("옆의 코드에서 이 줄로 갑니다") : "";
    }
  }

  /** 머리의 바깥(GitLab·GitHub) 링크. */
  private linkMr(m: Pick<MergeRequest, "forge" | "id" | "url" | "title">): void {
    this.mrLink.hidden = false;
    this.mrLink.href = m.url;
    this.mrLink.title = m.title;
    this.mrLink.replaceChildren(icon("open"), h("span", {}, m.forge === "gitlab" ? `!${m.id}` : `#${m.id}`));
  }

  /** 왼쪽 칸에 놓인 것. */
  private get side(): Side {
    const side = this.dlg?.dataset.side;
    return side === "about" || side === "slices" ? side : "files";
  }

  /** 사람이 고른 칸은 적어 두었다가 다음에도 그것을 연다. 덩어리는 적지 않는다 — 있으면 어차피 먼저 뜬다. */
  private choose(key: Side | "code"): void {
    if (key === "files" || key === "about") store(SIDE_KEY, key);
    this.show(key);
  }

  /** 왼쪽 칸(넓은 화면)·지금 보이는 칸(좁은 화면)을 바꾼다. 코드 칸은 덩어리 목록 곁에서는 덩어리를, 파일 목록 곁에서는 변경 전체를 보인다. */
  private show(key: Side | "code"): void {
    const dlg = this.dlg;
    if (!dlg) return;
    dlg.dataset.view = key;
    if (key !== "code") dlg.dataset.side = key;
    for (const k of ["slices", "files", "about"] as const) this.tabs[k].setAttribute("aria-selected", String(k === this.side));
    this.tabs.code.setAttribute("aria-selected", String(key === "code"));
    // 보려는 칸이 접혀 있으면 편다.
    if (this.split.at === (key === "code" ? "code" : "side")) this.split.fold(undefined);
    this.split.paint();
    this.hold(key === "about" ? "about" : "code");
    if (key === "slices") this.cutTo(this.cut ?? this.lastCut ?? this.resume());
    else if (key === "files") this.cutTo(undefined);
  }

  /** J/K·C 가 움직이는 칸을 정한다. 다른 칸의 커서는 자리를 지킨 채 흐려진다. */
  private hold(at: "about" | "code"): void {
    this.held = at;
    if (this.dlg) this.dlg.dataset.at = this.reading ? "about" : "code";
  }

  /** 칸의 폭이 바뀌어도 읽던 줄과 문단이 같은 높이에 있게, 되돌리는 함수를 준다. */
  private markSpot(): { side: () => void; code: () => void } {
    const side = this.desc.mark();
    const shown = this.main.clientHeight > 0;
    const line = shown ? (this.cur && this.visible(this.cur) ? this.cur : this.firstVisible()) : undefined;
    const y = line?.el.getBoundingClientRect().top;
    const { aim } = this;
    const code = (): void => {
      if (!line?.el.isConnected || y === undefined || this.main.clientHeight === 0) return;
      this.main.scrollTop += line.el.getBoundingClientRect().top - y;
      // 굴린 것이 아니라 자리를 지킨 것이다 — 고른 파일은 그대로 고른 파일이다.
      if (aim && this.aim) this.aim = { u: aim.u, top: this.main.scrollTop };
    };
    return { side, code };
  }

  /** 키와 초점을 보이는 칸으로 옮긴다 — 접힌 칸이나 누른 단추에 남으면 그 뒤의 키가 엉뚱한 데로 간다. 적던 글 칸은 그대로 둔다. */
  private afterFold(): void {
    if (this.split.at === "side") this.hold("code");
    else if (this.split.at === "code" && this.dlg?.dataset.side === "about") this.hold("about");
    else this.hold(this.held);
    const at = document.activeElement;
    if (!at?.matches("textarea") || at.getClientRects().length === 0) (this.reading ? this.about : this.main).focus({ preventScroll: true });
  }

  /** 지금 키를 받는 설명 칸. 설명이 안 보이거나 고를 글이 없으면 키는 코드의 것이다. */
  private get reading(): AboutNotes | undefined {
    return this.held === "about" && this.desc.ready ? this.desc : undefined;
  }

  // ── 자리 ───────────────────────────────────────────────────────────

  /** 붙어 있는 파일 머리에 가리지 않는 코드 칸의 위아래. */
  private frame(): { top: number; bottom: number } {
    const box = this.main.getBoundingClientRect();
    return { top: box.top + (this.current?.el.firstElementChild?.clientHeight ?? 40), bottom: box.bottom };
  }

  private visible(l: Line): boolean {
    if (l.u.folded || !l.el.isConnected) return false;
    const { top, bottom } = this.frame();
    const r = l.el.getBoundingClientRect();
    return r.bottom > top + 4 && r.top < bottom - 4;
  }

  private firstVisible(): Line | undefined {
    const { top } = this.frame();
    for (const u of this.page) {
      if (u.folded || !u.lines.length || u.el.getBoundingClientRect().bottom <= top) continue;
      let lo = 0;
      let hi = u.lines.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (u.lines[mid]!.el.getBoundingClientRect().bottom > top + 4) hi = mid;
        else lo = mid + 1;
      }
      if (u.lines[lo]) return u.lines[lo];
    }
    return undefined;
  }

  /** 지금 읽는 파일을 밝힌다: 방금 고른 파일이 있으면 그것, 그 뒤로 굴렸으면 맨 위에 걸린 파일. */
  private follow(aim?: FileUi): void {
    if (aim) this.aim = { u: aim, top: this.main.scrollTop };
    else if (this.aim && Math.abs(this.aim.top - this.main.scrollTop) > 2) this.aim = undefined;
    let now = this.aim?.u;
    if (!now && this.page.length > 0) {
      const top = this.main.getBoundingClientRect().top + 8;
      // this.page 는 문서 순서대로 세로 배치된 파일들이라 rect.top 이 단조 비감소한다 — 이진 탐색으로 O(log N)에 찾는다.
      let lo = 0;
      let hi = this.page.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >>> 1;
        if (this.page[mid]!.el.getBoundingClientRect().top <= top) lo = mid;
        else hi = mid - 1;
      }
      now = this.page[lo];
    }
    if (now === this.current) return;
    // .cur 클래스 쓰기 전에 목록 geometry 를 먼저 읽어 강제 리플로우를 피한다.
    let scrollDelta = 0;
    if (now && this.list.clientHeight > 0) {
      const box = this.list.getBoundingClientRect();
      const r = now.item.getBoundingClientRect();
      if (r.top < box.top) scrollDelta = r.top - box.top;
      else if (r.bottom > box.bottom) scrollDelta = r.bottom - box.bottom;
    }
    for (const el of [this.current?.item, this.current?.el]) el?.classList.remove("cur");
    this.current = now;
    for (const el of [now?.item, now?.el]) el?.classList.add("cur");
    // 목록이 숨어 있으면 굴리지 않는다. scrollIntoView 는 바깥(창)까지 굴릴 수 있어 목록만 움직인다.
    if (scrollDelta !== 0) this.list.scrollTop += scrollDelta;
  }

  /**
   * 갈 파일은 화면 밖이라도 진짜 높이로 펴 둔다. 어림한 높이로 자리를 재면, 접힌 긴 줄이 많은 파일의 끝 쪽 줄은 아래에 잘려 닿지 못한다.
   * 바로 위의 파일들도 함께 편다 — 브라우저는 화면 가까이 온 것을 뒤늦게 그리는데, 그때 어림보다 커지거나 작아지면 도착한 자리가 밀린다.
   * 멀어진 것은 다시 놓아준다. 한 번 그린 파일은 잰 높이가 남아 있다.
   */
  private wake(u: FileUi, decorate = true): void {
    if (this.awake[0] === u) return;
    const near: FileUi[] = [];
    const drawn: FileUi[] = [];
    const room = this.main.clientHeight * 2;
    for (let i = this.page.indexOf(u), above = 0; i >= 0 && (near.length === 0 || above < room); i -= 1) {
      const f = this.page[i]!;
      near.push(f);
      if (!f.folded && !f.drawn) {
        this.draw(f);
        drawn.push(f);
      }
      f.code.style.contentVisibility = "visible";
      // 루프 안 offsetHeight 읽기로 인한 강제 리플로우 스래싱을 피하려고 줄 수 기반 높이 추정치를 쓴다.
      if (f !== u) above += f.folded ? 42 : f.lines.length * LINE_PX + 42;
    }
    for (const f of this.awake) if (!near.includes(f)) f.code.style.contentVisibility = "";
    this.awake = near;
    if (decorate && drawn.length > 0) {
      const notes = this.draft()?.notes;
      if (notes && notes.length > 0) {
        const paths = new Set(drawn.map((f) => f.f.path));
        if (notes.some((n) => n.mr === undefined && paths.has(n.path))) this.decorate();
      }
    }
  }

  private toFile(u: FileUi): void {
    this.wake(u);
    this.main.scrollTop += u.el.getBoundingClientRect().top - this.main.getBoundingClientRect().top;
    this.cur = this.anchor = undefined;
    this.paintCursor();
    this.follow(u);
    this.main.focus({ preventScroll: true });
  }

  /** 커서가 없을 때 키가 시작하는 줄: 고른 파일의 보이는 첫 줄, 없으면 화면의 첫 줄. */
  private entry(): Line | undefined {
    const u = this.aim?.u;
    return (u && !u.folded ? u.lines.find((l) => this.visible(l)) : undefined) ?? this.firstVisible();
  }

  /** 줄을 화면 위쪽 4분의 1쯤에 둔다 — 이어질 내용이 아래로 넉넉히 보이게. 이미 그 언저리에 보이면 굴리지 않는다. */
  private reveal(l: Line): void {
    this.wake(l.u);
    const { top, bottom } = this.frame();
    const r = l.el.getBoundingClientRect();
    if (r.top < top + 8 || r.bottom > top + (bottom - top) * 0.6) this.main.scrollTop += r.top - (top + (bottom - top) * 0.22);
  }

  /** 열린 파일의 줄을 가로질러 옆 줄. 파일 끝에서는 다음(이전) 파일로 넘어간다. */
  private beside(l: Line, dir: 1 | -1): Line | undefined {
    const near = l.u.lines[l.i + dir];
    if (near) return near;
    for (let i = this.page.indexOf(l.u) + dir; i >= 0 && i < this.page.length; i += dir) {
      const u = this.page[i]!;
      if (u.folded) continue;
      if (!u.drawn) this.draw(u);
      const next = dir > 0 ? u.lines[0] : u.lines.at(-1);
      if (next) return next;
    }
    return undefined;
  }

  /** 커서를 한 줄 옮긴다. 커서가 없거나 굴려서 화면 밖에 두었으면 지금 보이는 첫 줄에 놓는다. */
  private move(dir: 1 | -1, extend: boolean): void {
    const at = this.cur;
    const fresh = !at || !this.visible(at);
    // 범위는 한 파일 안에서만 넓힌다.
    const to = fresh ? this.entry() : extend ? at.u.lines[at.i + dir] : this.beside(at, dir);
    if (!to) return;
    if (!extend || fresh) this.anchor = undefined;
    else this.anchor ??= at;
    this.cur = to;
    this.wake(to.u);
    this.paintCursor();
    this.nearest(to.el);
    this.follow(to.u);
  }

  /** 붙은 머리를 셈에 넣어, 보이는 데까지만 굴린다. */
  private nearest(el: HTMLElement): void {
    const { top, bottom } = this.frame();
    const r = el.getBoundingClientRect();
    if (r.top < top) this.main.scrollTop -= top - r.top;
    else if (r.bottom > bottom) this.main.scrollTop += Math.min(r.bottom - bottom, r.top - top);
  }

  /** 다음·이전 변경 덩어리의 첫 줄로. */
  private hop(dir: 1 | -1): void {
    let at = this.cur && this.visible(this.cur) ? this.cur : undefined;
    // 둘레로 함께 보이는 다른 덩어리의 줄은 세지 않는다.
    const on = (l: Line | undefined): boolean => l !== undefined && l.r.k !== "ctx" && !l.u.out?.has(l);
    const starts = (l: Line): boolean => on(l) && !on(l.u.lines[l.i - 1]);
    if (!at) {
      at = this.entry();
      if (at && dir > 0 && starts(at)) return this.land(at);
    }
    while (at) {
      at = this.beside(at, dir);
      if (at && starts(at)) return this.land(at);
    }
  }

  private land(l: Line): void {
    this.cur = l;
    this.anchor = undefined;
    this.paintCursor();
    this.reveal(l);
    this.follow(l.u);
  }

  private step(dir: 1 | -1): void {
    if (this.cut !== undefined) {
      if (dir > 0 || this.main.scrollTop < 40) return this.stepCut(dir);
      this.cur = this.anchor = undefined;
      this.paintCursor();
      this.main.scrollTop = 0;
      return this.follow();
    }
    const at = this.current;
    if (!at) return;
    // 파일 중간을 읽다가 ← 를 누르면 먼저 이 파일의 머리로 간다.
    const inside = at.el.getBoundingClientRect().top < this.main.getBoundingClientRect().top - 40;
    const to = dir < 0 && inside ? at : this.files[at.i + dir];
    if (to) this.toFile(to);
  }

  /** 커서(와 넓힌 범위)를 칠한다 — 다시 그리지 않고 클래스만 옮긴다. */
  private paintCursor(): void {
    for (const el of this.painted) el.classList.remove("cur");
    this.painted = this.range().map((l) => l.el);
    for (const el of this.painted) el.classList.add("cur");
  }

  private range(): Line[] {
    const { cur } = this;
    if (!cur) return [];
    const from = this.anchor?.u === cur.u ? this.anchor : cur;
    return cur.u.lines.slice(Math.min(from.i, cur.i), Math.max(from.i, cur.i) + 1);
  }

  // ── 누르기와 키 ────────────────────────────────────────────────────

  private lineAt(target: EventTarget | null): Line | undefined {
    const row = target instanceof Element ? target.closest<HTMLElement>(".df-row") : null;
    const u = row ? this.files[Number(row.closest<HTMLElement>(".df-file")?.dataset.f)] : undefined;
    return row ? u?.lines[Number(row.dataset.i)] : undefined;
  }

  /** 줄 번호를 누르면 댓글, 줄을 누르면 커서, Shift 로 범위, 더블클릭이면 댓글 — 크게 보기 창과 같다. */
  private bindMain(main: HTMLElement): void {
    let kept: { anchor: Line; cur: Line; at: number } | undefined;
    main.addEventListener("click", (e) => {
      this.hold("code");
      const line = this.lineAt(e.target);
      if (!line) return;
      if (e.target instanceof Element && e.target.closest(".ln")) {
        if (!this.canComment) return;
        const p = this.pick;
        // 고른 범위가 있으면 같은 파일의 다른 줄을 눌러 넓힌다. 하나만 고른 줄을 다시 누르면 접는다.
        if (!p || p.a.u !== line.u) this.setPick({ a: line, b: line });
        else if (p.a === line && p.b === line) this.setPick(undefined);
        else this.setPick({ a: line.i < p.a.i ? line : p.a, b: line.i > p.b.i ? line : p.b });
        return;
      }
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && !e.shiftKey) return;
      if (e.shiftKey && this.cur?.u === line.u) {
        sel?.removeAllRanges();
        this.anchor ??= this.cur;
        kept = undefined;
      } else {
        // 넓힌 범위 안을 더블클릭하면 첫 클릭이 범위를 접는다 — 뒤따르는 dblclick 이 되살리게 잠깐 들고 있는다.
        if (e.detail === 1) kept = this.anchor && this.cur && this.range().includes(line) ? { anchor: this.anchor, cur: this.cur, at: performance.now() } : undefined;
        this.anchor = undefined;
      }
      this.cur = line;
      this.paintCursor();
      this.follow(line.u);
    });
    main.addEventListener("dblclick", (e) => {
      const line = this.lineAt(e.target);
      if (!line || !this.canComment || (e.target instanceof Element && e.target.closest(".ln"))) return;
      window.getSelection()?.removeAllRanges();
      if (kept && performance.now() - kept.at < 600) ({ anchor: this.anchor, cur: this.cur } = kept);
      else {
        this.cur = line;
        this.anchor = undefined;
      }
      kept = undefined;
      this.openAtCursor();
    });
  }

  private onAboutClick(e: MouseEvent): void {
    const name = e.target instanceof Element ? e.target.closest<HTMLElement>(".file-ref") : null;
    if (name) {
      e.stopPropagation();
      const file = this.view?.files.findIndex((f) => f.path === name.dataset.diff) ?? -1;
      if (file >= 0) void this.jump({ file, n: parseFileRef(name.dataset.filePath ?? "")?.line });
      return;
    }
    const link = e.target instanceof Element ? e.target.closest("a") : null;
    // Ctrl·가운데 단추로 누르면 평소처럼 새 탭에 연다.
    if (!link || e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
    const to = codeLink(link.href, this.view?.files ?? []);
    if (!to) return;
    e.preventDefault();
    void this.jump(to);
  }

  /** 설명의 링크가 가리키는 줄로. 접혀 있으면 펴고, 그 줄이 접힌 문맥 안이면 그 자리도 편다. */
  private async jump(to: { file: number; o?: number; n?: number }): Promise<void> {
    const u = this.files[to.file];
    if (!u) return;
    this.show("code");
    const find = (): Line | undefined => (to.n !== undefined ? u.lines.find((l) => l.r.n === to.n) : undefined) ?? (to.o !== undefined && to.n === undefined ? u.lines.find((l) => l.r.o === to.o) : undefined);
    const open = (): void => {
      if (!u.drawn && u.folded) this.draw(u);
      this.setFolded(u, false);
      if (!u.drawn) this.draw(u);
    };
    // 보고 있는 덩어리에 없는 줄이면 변경 전체로 나와서 찾는다.
    if (this.page.includes(u)) open();
    if (this.cut !== undefined && !(this.page.includes(u) && (find() || (to.n ?? to.o) === undefined))) {
      this.whole();
      open();
    }
    let line = find();
    if (!line && to.n !== undefined) {
      const n = to.n;
      const gap = u.parts.find((p): p is Gap => isGap(p) && n >= p.from && n <= (p.to ?? Infinity));
      if (gap) {
        await this.expand(u, [gap], n);
        line = find();
      }
    }
    if (!line) return this.toFile(u);
    // 그 파일의 머리를 붙은 자리로 셈하고 굴린다.
    this.follow(u);
    this.land(line);
    this.main.focus({ preventScroll: true });
  }

  private onKey(e: KeyboardEvent): void {
    const target = e.target as HTMLElement;
    if (e.isComposing || target.matches("textarea, input:not([type=checkbox]), select")) return;
    const mod = e.ctrlKey || e.metaKey;
    if (e.key === "Enter" && mod) {
      e.preventDefault();
      void this.send();
      return;
    }
    // Ctrl+C·Ctrl+F 같은 조합은 그대로 둔다. 글자는 자판 자리(code)로 받는다 — 한글 상태에서도 같은 키다.
    if (mod || e.altKey) return;
    // 변경·파일을 건너는 키는 코드의 것이다 — 누르면 그 뒤의 J/K 도 코드에서 이어진다.
    if (["KeyN", "KeyP", "ArrowRight", "ArrowLeft", "KeyL", "KeyV"].includes(e.code)) {
      this.hold("code");
      if (this.about.contains(document.activeElement)) this.main.focus({ preventScroll: true });
    }
    const reading = this.reading;
    // 코드를 접어 둔 채 코드의 키를 누르면 코드를 편다.
    if (this.split.at === "code" && !reading && ["KeyJ", "KeyK", "ArrowDown", "ArrowUp", "KeyN", "KeyP", "ArrowRight", "ArrowLeft", "KeyL", "KeyV", "KeyC"].includes(e.code)) this.split.fold(undefined);
    switch (e.code) {
      case "KeyJ":
      case "ArrowDown":
        if (reading) reading.move(1, e.shiftKey);
        else this.move(1, e.shiftKey);
        break;
      case "KeyK":
      case "ArrowUp":
        if (reading) reading.move(-1, e.shiftKey);
        else this.move(-1, e.shiftKey);
        break;
      case "KeyN":
        this.hop(e.shiftKey ? -1 : 1);
        break;
      case "KeyP":
        this.hop(-1);
        break;
      case "ArrowRight":
        this.step(1);
        break;
      case "ArrowLeft":
        this.step(-1);
        break;
      case "Enter":
        // 단추 위의 Enter 는 그 단추의 것이다. 커서가 보일 때만 연다.
        if (target.matches("button, a, summary") || !this.canComment) return;
        if (reading) {
          if (!reading.enter()) return;
          break;
        }
        if (!this.cur || !this.visible(this.cur)) return;
        this.openAtCursor();
        break;
      case "KeyC":
        if (!this.canComment) return;
        if (reading) reading.open();
        else this.openAtCursor();
        break;
      case "KeyL": {
        const u = this.cur && this.visible(this.cur) ? this.cur.u : this.current;
        if (u) void this.toggleWhole(u);
        break;
      }
      case "KeyV": {
        if (this.cut !== undefined) {
          if (this.passed(this.cut)) this.pass(this.cut, false);
          else this.stepCut(1);
          break;
        }
        const u = this.cur && this.visible(this.cur) ? this.cur.u : this.current;
        if (!u) break;
        const seen = !u.viewed.checked;
        this.setViewed(u, seen);
        // 다 봤으면 다음 파일로 — V 만 눌러 차례로 훑는다.
        if (seen) this.toFile(this.files[u.i + 1] ?? u);
        break;
      }
      case "KeyS": {
        const sides: Side[] = this.cuts.length ? ["slices", "files", "about"] : ["files", "about"];
        // 접어 두었으면 보던 것을 편다.
        this.choose(this.split.at === "side" ? this.side : sides[(sides.indexOf(this.side) + 1) % sides.length]!);
        (this.reading ? this.about : this.main).focus({ preventScroll: true });
        break;
      }
      case "KeyB":
        this.split.fold(this.split.at ? undefined : "side");
        break;
      case "KeyF":
        this.split.toggleBig();
        break;
      case "KeyR":
        this.reload();
        break;
      case "KeyA":
        if (this.agent?.lastReply) this.onReply?.(this.agent);
        break;
      case "KeyI":
      case "Slash":
        if (!this.ui) return;
        this.ui.note.focus();
        break;
      default:
        return;
    }
    e.preventDefault();
  }

  // ── 댓글 ───────────────────────────────────────────────────────────

  private openAtCursor(): void {
    if (!this.cur || !this.visible(this.cur)) {
      this.anchor = undefined;
      this.cur = this.entry();
    }
    this.paintCursor();
    const rows = this.range();
    if (!rows.length) return;
    this.anchor = undefined;
    this.setPick({ a: rows[0]!, b: rows.at(-1)! });
  }

  private setPick(pick: { a: Line; b: Line } | undefined): void {
    this.pick = pick;
    this.decorate();
    if (!pick) this.main.focus({ preventScroll: true });
  }

  /** 코드에 적던 댓글을 단 것으로 남긴다. 다른 변경으로 옮겨 그리면 적던 자리가 사라진다. */
  private keepEdit(): void {
    const { pick } = this;
    const body = typedNote(this.editRow);
    if (!pick) return;
    const d = this.draft();
    if (body && d) {
      d.notes.push({ path: pick.a.u.f.path, rows: pick.a.u.lines.slice(pick.a.i, pick.b.i + 1).map((l) => quote(l.r)), body });
      this.sortNotes(d);
      this.saveSoon();
    }
    this.setPick(undefined);
    this.updateFoot();
  }

  /** 창이 닫힌다 — 코드와 설명에 적던 댓글을 모두 단 것으로 남긴다. */
  private keepEdits(): void {
    this.keepEdit();
    this.desc?.keepEdit();
  }

  private revealEdit(): void {
    if (this.editRow?.isConnected) this.nearest(this.editRow);
  }

  /** 단 댓글과 적는 칸을 제자리에 둔다. 코드는 다시 그리지 않는다. */
  private decorate(): void {
    // 적던 칸은 떼었다 붙이면 글과 초점을 잃는다 — 같은 자리를 고른 것이면 그대로 둔다.
    const pick = this.pick;
    const keepEdit = pick && this.editRow?.isConnected && this.editRow.dataset.at === `${pick.a.u.i}:${pick.a.i}-${pick.b.i}` ? this.editRow : undefined;
    const typed = !keepEdit && pick ? this.editRow?.querySelector("textarea")?.value : undefined;
    if (!keepEdit) unobserveCompose(this.editRow);
    for (const el of this.cmtEls) if (el !== keepEdit) el.remove();
    this.cmtEls = keepEdit ? [keepEdit] : [];
    for (const el of this.onEls) el.classList.remove("on");
    this.onEls = [];
    this.lostTop?.remove();
    this.lostTop = undefined;
    const light = (ls: readonly Line[]): void => {
      for (const l of ls) {
        l.el.classList.add("on");
        this.onEls.push(l.el);
      }
    };
    const put = (after: Element, row: HTMLElement): void => {
      // 같은 줄에 단 것은 단 차례로 잇는다.
      while (after.nextElementSibling?.classList.contains("plan-cmt") && after.nextElementSibling !== keepEdit) after = after.nextElementSibling;
      after.after(row);
      this.cmtEls.push(row);
    };
    const notes = this.draft()?.notes ?? [];
    const lostFiles: HTMLElement[] = [];
    const tally = new Map<FileUi, number>();
    const inCut = this.cuts.map(() => 0);
    for (const note of notes) {
      // 설명에 단 것은 그 칸이 놓는다(diff-about.ts).
      if (note.mr !== undefined) continue;
      const u = this.files.find((x) => x.f.path === note.path);
      if (u) tally.set(u, (tally.get(u) ?? 0) + 1);
      const last = u && this.cuts.length ? locate(note, u.rows)?.[1] : undefined;
      if (u && last !== undefined) for (const [i, c] of this.cuts.entries()) if (inSpans(c.at.get(u.i) ?? [], last)) inCut[i]! += 1;
      // 덩어리를 보는 중이면 거기 보이는 줄의 것만 놓는다. 나머지는 자리를 잃은 것이 아니다.
      const at = u && this.page.includes(u) && u.drawn ? locate(note, u.lines, rowOfLine) : undefined;
      if (this.cut !== undefined && !at) continue;
      const row = noteRow(rowSpan(note.rows), note.body, () => {
        this.dropNote(note);
        this.decorate();
      });
      this.rowOf.set(note, row);
      if (u && !u.drawn) continue;
      if (u && at) {
        light(u.lines.slice(at[0], at[1] + 1));
        put(u.lines[at[1]]!.el, row);
        continue;
      }
      // 그 줄이 지금 변경에 없다(고쳐졌거나 접힌 문맥이다). 댓글은 살려 두고, 무엇에 단 말인지 그 줄을 함께 보인다.
      row.classList.add("lost");
      row.querySelector(".say")!.prepend(h("code", {}, note.rows.at(-1)!.t.trim() || " "));
      row.querySelector<HTMLElement>(".where")!.title = t("지금 보이는 변경에 없는 줄입니다. 단 때의 줄을 그대로 인용해 보냅니다.");
      if (u) {
        u.lost.append(row);
        this.cmtEls.push(row);
      } else {
        row.querySelector(".where")!.textContent = `${note.path.slice(note.path.lastIndexOf("/") + 1)}:${rowSpan(note.rows)}`;
        lostFiles.push(row);
      }
    }
    if (lostFiles.length) {
      this.lostTop = h("div", { class: "df-lost" }, ...lostFiles);
      this.main.prepend(this.lostTop);
    }
    for (const u of this.files) {
      const n = tally.get(u) ?? 0;
      u.badge.hidden = n === 0;
      u.badge.textContent = n ? String(n) : "";
    }
    this.nav.notes(inCut);
    if (!pick) {
      this.editRow = undefined;
      return;
    }
    const rows = pick.a.u.lines.slice(pick.a.i, pick.b.i + 1);
    light(rows);
    if (keepEdit) return;
    const edit = noteEditor(rowSpan(rows.map((l) => l.r)), {
      add: (body) => {
        const d = this.draft();
        if (!d) return;
        d.notes.push({ path: pick.a.u.f.path, rows: rows.map((l) => quote(l.r)), body });
        this.sortNotes(d);
        this.saveSoon();
        this.setPick(undefined);
        this.updateFoot();
      },
      cancel: () => this.setPick(undefined),
      reveal: () => this.revealEdit(),
    });
    edit.dataset.at = `${pick.a.u.i}:${pick.a.i}-${pick.b.i}`;
    // 범위를 넓히느라 새로 만든 칸이면 적던 글을 옮긴다.
    if (typed) edit.querySelector("textarea")!.value = typed;
    this.editRow = edit;
    put(pick.b.el, edit);
  }

  private readonly rowOf = new WeakMap<DiffNote, HTMLElement>();

  private dropNote(note: DiffNote): void {
    const notes = this.draft()?.notes ?? [];
    const i = notes.indexOf(note);
    if (i >= 0) notes.splice(i, 1);
    this.saveSoon();
    this.updateFoot();
    // 누른 단추가 댓글과 함께 사라진다 — 초점을 옮겨 두지 않으면 그 뒤의 키가 이 창에 닿지 않는다.
    (note.mr === undefined ? this.main : this.about).focus({ preventScroll: true });
  }

  /** 댓글을 설명, 파일과 줄 차례로 둔다 — 보내는 글이 읽은 차례와 같게. */
  private sortNotes(d: Draft): void {
    const order = new Map(this.files.map((u) => [u.f.path, u.i]));
    const at = (n: DiffNote): number => n.rows.findLast((r) => r.n !== undefined)?.n ?? n.rows.at(-1)?.o ?? 0;
    const nth = (n: DiffNote): number => (n.mr === undefined ? (order.get(n.path) ?? 1e9) : -1);
    d.notes.sort((x, y) => nth(x) - nth(y) || at(x) - at(y));
  }

  /** 아래의 "줄 댓글 n개"를 누를 때마다 다음 댓글로 간다 — 보내기 전에 훑어보게. */
  private nextNote(): void {
    const notes = this.draft()?.notes ?? [];
    if (!notes.length) return;
    this.lastNote = (this.lastNote + 1) % notes.length;
    const note = notes[this.lastNote]!;
    if (note.mr !== undefined) {
      this.show("about");
      return this.desc.show(note);
    }
    this.show("code");
    if (!this.rowOf.get(note)?.isConnected) this.whole();
    const u = this.files.find((x) => x.f.path === note.path);
    if (u?.folded) this.setFolded(u, false);
    if (u) this.wake(u);
    if (!this.rowOf.get(note)?.isConnected) this.decorate();
    const el = this.rowOf.get(note);
    if (el?.isConnected) this.main.scrollTop += el.getBoundingClientRect().top - (this.main.getBoundingClientRect().top + this.main.clientHeight * 0.4);
  }

  // ── 적던 것 ────────────────────────────────────────────────────────

  /** 이 폴더의 이 브랜치(또는 읽고 있는 MR)에 적던 것. 변경을 받기 전에는 어느 브랜치인지 몰라 없다. */
  private draft(): Draft | undefined {
    const { agent, view } = this;
    if (!agent || !view) return undefined;
    if (!this.drafts) {
      try {
        const saved: unknown = JSON.parse(stored(DRAFTS_KEY) ?? "{}");
        this.drafts = saved && typeof saved === "object" ? (saved as Record<string, Draft>) : {};
      } catch {
        this.drafts = {};
      }
    }
    const key = `${agent.cwd}\n${view.review?.shown ? mrName(view.review) : (view.branch ?? "")}`;
    const d = this.drafts[key];
    if (d && Array.isArray(d.notes) && d.seen) return d;
    return (this.drafts[key] = { at: Date.now(), text: "", notes: [], seen: {} });
  }

  private saveSoon(): void {
    const d = this.draft();
    if (d) d.at = Date.now();
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.save(), 400);
  }

  private save(): void {
    clearTimeout(this.saveTimer);
    if (!this.drafts) return;
    const kept = Object.entries(this.drafts)
      .filter(([, d]) => d.text.trim() || d.notes.length || Object.keys(d.seen).length)
      .sort(([, a], [, b]) => b.at - a.at)
      .slice(0, MAX_DRAFTS);
    store(DRAFTS_KEY, kept.length ? JSON.stringify(Object.fromEntries(kept)) : null);
  }

  // ── 보내기 ─────────────────────────────────────────────────────────

  private footer(a: AgentView): HTMLElement {
    const note = h("textarea", { rows: "1", placeholder: footHint(t("코멘트 — 줄 댓글과 함께 에이전트에게 보냅니다"), t("코멘트")), "aria-label": t("코멘트") });
    const send = h("button", { class: "btn primary foot-send", type: "button", "data-short": t("보내기"), title: t("적은 코멘트와 줄 댓글을 에이전트에게 보냅니다 (Ctrl+Enter)") }, icon("enter"), h("span", {}, t("코멘트 보내기")));
    const count = h("button", { class: "plan-count df-count", type: "button", hidden: "", title: t("누를 때마다 다음 댓글로 갑니다") });
    const slash = h("span", { class: "plan-slash", hidden: "", title: t("스킬이 호출되도록 프롬프트 맨 앞에 실어 보냅니다") });
    const error = h("p", { class: "rv-error", role: "alert", hidden: "" });
    const skills = supportsSkills(a.vendor)
      ? new SkillPicker(note, {
          availableHeight: () => this.main.clientHeight - 16,
          onPick: (value) => {
            note.value = value;
            note.dispatchEvent(new Event("input"));
          },
        })
      : undefined;
    skills?.setAgent(a.id);
    this.skills = skills;
    this.ui = { note, send, count, slash, error };
    note.addEventListener("input", () => {
      const d = this.draft();
      if (d) {
        d.text = note.value;
        this.saveSoon();
      }
      skills?.update();
      this.updateFoot();
    });
    note.addEventListener("blur", () => skills?.close());
    // Ctrl/⌘+Enter 로 보낸다. 그냥 Enter 는 줄바꿈이다 — 여러 줄로 적는 일이 많다.
    note.addEventListener("keydown", (e) => {
      if (skills?.onKey(e)) return;
      if ((e.code === "Enter" || e.code === "NumpadEnter" || e.key === "Enter") && (e.ctrlKey || e.metaKey) && !e.isComposing) {
        skills?.close();
        e.preventDefault();
        void this.send();
      }
    });
    send.addEventListener("click", () => void this.send());
    count.addEventListener("click", () => this.nextNote());
    growCompose(note);
    this.updateFoot();
    // 글 칸과 그것을 보내는 단추는 한 상자에 바로 담는다(받아쓰기·단추 누르기 도구가 그래야 듣는다).
    return h("footer", { class: "plan-foot df-foot" }, ...(skills ? [skills.el] : []), error, count, slash, h("div", { class: "compose" }, note, send));
  }

  private updateFoot(): void {
    const ui = this.ui;
    if (!ui) return;
    const d = this.draft();
    const n = d?.notes.length ?? 0;
    const said = d?.notes.filter((x) => x.mr !== undefined).length ?? 0;
    this.tabs.about.replaceChildren(t("설명"), ...(said ? [h("span", { class: "df-notes" }, String(said))] : []));
    ui.count.hidden = n === 0;
    ui.count.textContent = t("줄 댓글 {n}개", { n });
    ui.count.dataset.n = String(n);
    const slash = parseLeadingSlash(d?.text ?? "");
    ui.slash.hidden = !slash;
    if (slash) ui.slash.textContent = t("{cmd} 맨 앞 전송", { cmd: slash.command });
    ui.send.disabled = this.sending || !d || (!d.text.trim() && n === 0);
    ui.send.lastElementChild!.textContent = this.sending ? t("보내는 중…") : t("코멘트 보내기");
    ui.note.readOnly = !d;
  }

  private showError(message: string): void {
    const el = this.ui?.error;
    if (!el) return;
    el.textContent = message;
    el.hidden = !message;
  }

  private async send(): Promise<void> {
    const { agent, view, ui, dlg } = this;
    const d = this.draft();
    if (!agent || !view || !ui || !d || !this.onSend || ui.send.disabled) return;
    const m = this.mr?.mr;
    const sent = [...d.notes];
    const said = d.text;
    const r = view.review?.shown ? view.review : undefined;
    const ask = r?.picked
      ? t("{mr} 에 단 코멘트입니다. 묻는 것에는 답만 하고, 고치거나 {mr} 에 글을 남기는 일은 그러라고 한 것만 해 주세요.", { mr: mrName(r) })
      : r
      ? t("지금 리뷰하는 {mr} 에 단 코멘트입니다. 묻는 것에는 답만 하고, 고치거나 {mr} 에 글을 남기는 일은 그러라고 한 것만 해 주세요.", { mr: mrName(r) })
      : view.away && !view.landed
      ? t("{branch} 브랜치의 변경에 단 코멘트입니다(폴더의 지금 브랜치가 아닙니다). 묻는 것에는 답만 하고, 고쳐 달라는 것만 그 브랜치에서 고쳐 주세요.", { branch: view.branch ?? "HEAD" })
      : view.landed
        ? t("이미 들어간 변경에 단 코멘트입니다. 묻는 것에는 답만 하고, 고쳐 달라는 것만 고쳐 주세요.")
        : sent.length && sent.every((n) => n.mr !== undefined)
          ? t("이 브랜치의 MR 설명에 단 코멘트입니다. 묻는 것에는 답만 하고, 고쳐 달라는 것만 고쳐 주세요.")
          : t("이 브랜치의 변경에 단 코멘트입니다. 묻는 것에는 답만 하고, 고쳐 달라는 것만 고쳐 주세요.");
    const text = composeDiffPrompt(ask, { branch: view.branch, base: view.base, landed: view.landed, away: view.away, review: r, ...(r || m ? { mr: mrName(r ?? m!) } : {}) }, sent, said);
    this.sending = true;
    this.showError("");
    this.updateFoot();
    try {
      await this.onSend(agent, text);
      // 보내는 사이에 더 적은 것은 남긴다.
      d.notes = d.notes.filter((n) => !sent.includes(n));
      if (d.text === said) d.text = "";
      this.save();
      if (this.dlg !== dlg) return;
      this.asked = { reply: agent.lastReply, started: false };
      ui.note.value = d.text;
      ui.note.dispatchEvent(new Event("input"));
      this.lastNote = -1;
      this.decorate();
      this.desc.decorate();
      (this.reading ? this.about : this.main).focus({ preventScroll: true });
    } catch (e) {
      if (this.dlg === dlg) this.showError((e as Error).message);
    } finally {
      if (this.dlg === dlg) {
        this.sending = false;
        this.updateFoot();
        this.updateBar();
      }
    }
  }

  private isNextSame(): boolean {
    const { view, next } = this;
    if (!view || !next) return false;
    if (this.nextSame?.view === view && this.nextSame.next === next) return this.nextSame.same;
    const same = sameFiles(view, next);
    this.nextSame = { view, next, same };
    return same;
  }

  /** 글 칸 위의 알림 줄: 보낸 것을 읽는 중인지, 답이 왔는지, 코드가 바뀌었는지. */
  private updateBar(): void {
    const { agent: a, asked, next } = this;
    let askState = "";
    if (a && asked) {
      if (a.status === "blocked") askState = "blocked";
      else if (a.status === "working" || !asked.started) askState = "working";
      else if (a.lastReply && a.lastReply !== asked.reply) askState = "done";
    }
    let nextState = "";
    if (next) {
      const r = next.review;
      const other = (r?.shown ? r.id : 0) !== this.shown;
      nextState = other ? "other" : this.isNextSame() ? "slices" : "changed";
    }
    const sig = `${askState}|${nextState}`;
    if (this.barSig === sig) return;
    this.barSig = sig;
    const out: HTMLElement[] = [];
    const link = (cls: string, label: string, button: string, run: () => void): HTMLElement => {
      const b = h("button", { class: "btn", type: "button" }, button);
      b.addEventListener("click", run);
      return h("div", { class: `df-say ${cls}` }, h("span", {}, label), b);
    };
    if (askState === "blocked")
      out.push(
        link("ask", t("에이전트가 확인을 기다립니다. 이 창을 닫고 답해 주세요."), t("답하러 가기"), () => {
          const to = this.agent;
          this.dlg?.close();
          if (to) this.onAnswer?.(to);
        }),
      );
    else if (askState === "working") out.push(h("div", { class: "df-say" }, h("span", {}, t("보냈습니다. 에이전트가 읽고 있어요…"))));
    else if (askState === "done")
      out.push(
        link("done", t("답이 왔어요."), t("답 읽기 (A)"), () => {
          if (this.agent) this.onReply?.(this.agent);
        }),
      );
    if (nextState) {
      out.push(link("new", nextState === "other" ? t("에이전트가 다른 변경을 읽기 시작했어요.") : nextState === "slices" ? t("에이전트가 덩어리를 다시 나눴어요.") : t("읽는 사이 코드가 바뀌었어요."), t("새로 보기 (R)"), () => this.reload()));
    }
    this.bar.hidden = out.length === 0;
    this.bar.replaceChildren(...out);
  }
}

/** 사람과 에이전트가 부르는 이름: `MR !12`, `PR #3`. */
function mrName(m: Pick<MergeRequest, "forge" | "id">): string {
  return m.forge === "gitlab" ? `MR !${m.id}` : `PR #${m.id}`;
}

/** 댓글에 적어 둘 줄. 칠할 자리(marks)는 빼고 담는다. */
function quote(r: Row): Row {
  return { k: r.k, ...(r.o === undefined ? {} : { o: r.o }), ...(r.n === undefined ? {} : { n: r.n }), t: r.t, ...(r.more ? { more: r.more } : {}) };
}

/** 두 판의 코드가 줄까지 같은지. 커밋 전 표시도 같아야 한다 — 파일 머리에 그려져 있다. */
function sameFiles(a: DiffView, b: DiffView): boolean {
  return a.files.length === b.files.length && a.files.every((f, i) => f.path === b.files[i]!.path && f.hash === b.files[i]!.hash && f.dirty === b.files[i]!.dirty);
}
