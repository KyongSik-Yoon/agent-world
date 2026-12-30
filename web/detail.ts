// 오른쪽 상태 창. 고른 것이 에이전트면 상태·응답·터미널과 대화 입력을, 셸 pane 이면 터미널과 명령 입력을,
// 집(스페이스)이면 그 안의 탭과 pane 목록을 보여 준다.
//
// 스냅샷이 올 때마다 위쪽(머리·본문)은 다시 그리지만, 아래쪽 도크(빠른 키·입력창)는 고른 대상이 바뀔 때만
// 새로 만든다 — 치고 있던 글과 초점이 스냅샷에 쓸려 가지 않게.
import { isLargeText } from "../shared/paste.ts";
import type { AgentView, PaneView, WorkspaceView, WorldSnapshot } from "../shared/types.ts";
import { ApiError, post, sendInput } from "./api.ts";
import { brandFor, brandTile, tileLook } from "./brands.ts";
import { ComposeDraftStore, remainingAfterSubmit } from "./draft.ts";
import { setLogoActive } from "./logos.ts";
import { tapOnPress } from "./haptic.ts";
import { type Child, type IconName, filterMark, fitCompose, growCompose, h, icon, store, stored } from "./dom.ts";
import { inRepo } from "./format.ts";
import { t } from "./i18n.ts";
import { SkillPicker, pruneSkillCache, supportsSkills } from "./skills.ts";
import { TermScreen } from "./term.ts";
import { ActivityLogController } from "./detail/activity-log.ts";
import { AskController } from "./detail/ask.ts";
import { DeliveryTracker, type Sent } from "./detail/delivery.ts";
import { ReplySections, type TextSectionCache } from "./detail/reply.ts";
import { type Shot, ShotManager, extractCarriedFiles } from "./detail/shots.ts";
import { StageController, createDetailGrip } from "./detail/stage.ts";
import { type DetailCallbacks, detailButton, touchFirst, workspaceKey } from "./detail/types.ts";
import { DetailViews } from "./detail/views.ts";

export { type Action, type DetailCallbacks, type TargetKind, workspaceKey } from "./detail/types.ts";
export { clampStreamingMarkdown } from "./detail/reply.ts";
export { findPinnedLogRow } from "./detail/activity-log.ts";

// 글자 키는 raw(키보드로 친 바이트 그대로)로 보낸다. 그냥 text 로 보내면 herdr 가 붙여넣기로 감싸서,
// 키 입력을 기다리는 대화상자(권한 확인 등)가 무시한다.
/** icon 이 있으면 글자 기호 대신 선 아이콘을 그리고 title 을 읽어 주는 이름으로 쓴다. caption 은 아이콘 옆에 붙는 글. */
// 차례가 곧 자리다. 손가락 화면은 여섯 칸씩 두 줄로 세우므로, 앞의 여섯은 답을 고르는 키(번호·화살표·Y),
// 뒤의 다섯은 멈추기·모드·확정 키이고 마지막 칸은 터미널 단추다.
/** touch 는 손가락 화면에만 내놓는 키다 — 자판이 있는 좁은 한 줄에는 자리가 없고 그냥 치면 된다. */
const QUICK_KEYS: Array<{ label: string; title: string; icon?: IconName; caption?: string; keys?: string[]; text?: string; raw?: boolean; touch?: boolean }> = [
  { label: "1", title: t("{key} 누르기", { key: "1" }), text: "1", raw: true },
  { label: "2", title: t("{key} 누르기", { key: "2" }), text: "2", raw: true },
  { label: "3", title: t("{key} 누르기", { key: "3" }), text: "3", raw: true },
  { label: "Up", title: t("위"), icon: "up", keys: ["up"] },
  { label: "Down", title: t("아래"), icon: "down", keys: ["down"] },
  { label: "Y", title: t("{key} 누르기", { key: "y" }), text: "y", raw: true, touch: true },
  { label: "Esc", title: t("하던 일 멈추기 / 대화상자 닫기"), keys: ["esc"] },
  { label: "^C", title: "Ctrl+C", text: "\x03", raw: true },
  { label: "Tab", title: "Tab", keys: ["tab"] },
  { label: "Shift+Tab", title: t("Shift+Tab (권한 모드 바꾸기)"), icon: "shift", caption: "Tab", keys: ["shift+tab"] },
  { label: "Enter", title: "Enter", icon: "enter", keys: ["enter"] },
];

/**
 * 미리보기에 그리는 화면의 아랫줄 수. 상자(스타일시트의 .term.preview, 높이 상한 320px — 글이 놓이는 안쪽은 298px)를 늘
 * 넘치게 채우는 수다: 모든 줄이 8px 로 줄어든 표·상태줄이어도(줄 높이 9.76px) 32줄이면 312px 이다. 모자라게 그리면(18줄이던
 * 때) 상자 높이가 줄이 접힌 수를 따라가, 스피너 옆 글이나 상태줄의 숫자가 바뀔 때마다 상자 아래 끝과 그 밑의 것이 위아래로
 * 흔들린다(휴대폰 폭에서 0.4초마다 302↔320px). 넘치면 상자는 상한에 머물고 아래에 붙은 채 위쪽만 밀린다.
 */
const PREVIEW_LINES = 32;
/** 미리보기가 이만큼(px) 넘게 보이면 다시 그릴 때 그것을 제자리에 붙든다(pinPoint). 상자 높이의 절반쯤이다. */
const PIN_SCREEN_PX = 160;
/** 대화창 초안 localStorage 저장 디바운스 간격(ms). */
const COMPOSE_DRAFT_DEBOUNCE_MS = 300;
/** 글 칸이 자라는 끝(style.css 의 .compose textarea max-height 와 같다). */
const MAX_INPUT_PX = 220;
/** 창이 아주 낮아도 글 칸은 두 줄쯤은 남긴다. */
const MIN_INPUT_PX = 48;
/** 상태 창을 가로로 끝까지(목록 바로 옆까지) 늘여 두었는지. 손으로 맞춘 폭(WIDTH_KEY)은 그대로 두어, 풀면 그 폭으로 돌아온다. */
const DETAIL_WIDE_KEY = "agent-world.detail-wide";

export class DetailPanel {
  private readonly head = h("div", { class: "d-head" });
  private readonly body = h("div", { class: "d-body" });
  private readonly dock = h("div", { class: "d-dock" });
  private readonly quick = h("div", { class: "quick" });
  private readonly input = h("textarea", { rows: "1", spellcheck: "false" });
  private readonly sendBtn = h("button", { class: "btn primary", type: "button" }, t("보내기"));
  private readonly attachBtn = h("button", { class: "attach", type: "button", title: t("파일 붙이기 — 입력창에 붙여넣거나 끌어다 놓아도 됩니다"), "aria-label": t("파일 붙이기") }, icon("plus"));
  private readonly skills: SkillPicker;
  private headKey = "";
  private headTile: Element | undefined;
  /** 상태 창 안에서 이동한 직전 화면으로 돌아가는 단추 — 머리를 다시 지어도 표시 상태가 이어지게 보관한다. */
  private readonly backBtn = h("button", { class: "btn icon detail-back", type: "button", hidden: "" }, icon("left"));
  /** 상태 창을 왼쪽 목록 옆까지 가로로 끝까지 늘이는 단추 — 머리를 다시 지어도 눌림 상태가 이어지게 보관한다. */
  private readonly wideBtn = h("button", { class: "btn icon detail-wide", type: "button" });
  /** 상태 창을 가로로 끝까지 늘여 두었는지. */
  private detailWide = false;
  /** 이전 화면으로 돌아갈 때 복원할 본문 스크롤 위치. */
  private restoreScrollTop: number | null = null;
  private headTitle: HTMLElement | undefined;
  private headSub: HTMLElement | undefined;
  /** 쓰던 글이 있을 때 단추로 연 목록 — 거르지 않고 다 보이며, 고른 스킬을 그 글 앞에 붙인다. */
  private readonly note = h("div", { class: "dock-note" });
  private readonly preview = new TermScreen({ tail: PREVIEW_LINES, ride: true });
  /** 세션(paneId)별 대화창 작성 초안 — 다른 세션을 다녀오거나 새로고침해도 복원된다. */
  private readonly composeDrafts = new ComposeDraftStore();
  /** 대화창 초안 저장 디바운스 타이머와 미저장 변경 여부. */
  private draftTimer: ReturnType<typeof setTimeout> | undefined;
  private draftDirty = false;
  /** 지어 둔 터미널 화면 칸(screenSection). */
  private screened: { sig: string; el: HTMLElement } | undefined;
  /** 접혀 있을 때의 터미널 화면 단추 섹션(매초 DOM·SVG 재생성 방지). */
  private screenCollapsed: HTMLElement | undefined;
  /** 터미널 전체 화면에 덮여 있다 — 같은 화면을 두 번 읽지 않도록 미리보기를 쉰다. */
  private covered = false;
  private snapshot: WorldSnapshot | undefined;
  private selectedId: string | null = null;
  /** 도크가 지금 붙어 있는 pane 과 방식. */
  private docked: { paneId: string; agent: boolean } | null = null;
  /** 마지막 응답은 읽으려고 여는 것이라 펼쳐 두고, 필요할 때 접는다. 지시와 터미널 미리보기는 접어 둔다. */
  private readonly open = { prompt: false, reply: true, screen: false };
  /** 직전 render 가 그린 대상 — 다른 에이전트만 바뀐 patch 에서는 상태 창을 건드리지 않는다. */
  private lastRender: {
    id: string;
    agent?: AgentView;
    pane?: PaneView;
    ws?: WorkspaceView;
    tab?: unknown;
    houseRefs?: readonly unknown[];
    inRepo: boolean;
    projects: WorldSnapshot["projects"];
    control: boolean;
    staged: boolean;
    covered: boolean;
    asleep: boolean;
    stopping: boolean;
  } | null = null;
  /** 직전 스냅샷의 에이전트 ID 목록 — 에이전트가 사라진 때만 Set 을 만들어 스킬 캐시를 정리한다. */
  private lastSkillAgentIds: string[] = [];
  /** 본문 DOM 이 실제로 바뀌기 직전에만 한 번 캡처하는 스크롤 고정 정보. */
  private pendingScroll: { same: boolean; captured?: { top: number; pin: { node?: Element; key?: string; top: number } | undefined } } | null = null;
  /** 지시를 보내는 중인 pane 들 — 다른 주민에게는 그동안에도 보낼 수 있다. */
  private readonly sending = new Set<string>();
  /** 탭이 가려져 있다 — 보이지 않는 화면을 읽지 않는다. */
  private asleep = document.hidden;
  /** 선택 없음(selectedId === null) 닫힘 정리가 이미 끝났는지 — 매초 스냅샷에서 반복 정리를 건너뛴다. */
  private closedClean = false;

  /** 분리된 하위 모듈 인스턴스들. */
  private readonly shotsMgr: ShotManager;
  private readonly shotsEl: HTMLElement;
  private readonly delivery: DeliveryTracker;
  private readonly ask: AskController;
  private readonly replySections: ReplySections;
  private readonly activityLog: ActivityLogController;
  private readonly stageCtrl: StageController;
  private readonly views: DetailViews;

  constructor(
    private readonly root: HTMLElement,
    private readonly callbacks: DetailCallbacks,
    stage?: HTMLElement,
  ) {
    this.shotsMgr = new ShotManager({
      getDocked: () => this.docked,
      focusInput: () => this.input.focus(),
      setNote: (text, tone) => this.setNote(text, tone),
      getNote: () => ({ text: this.note.textContent ?? "", tone: this.note.dataset.tone ?? "" }),
      syncSendBtn: () => this.syncSendBtn(),
      toast: (title, text, color) => this.callbacks.toast(title, text, color),
    });
    this.shotsEl = this.shotsMgr.el;

    this.delivery = new DeliveryTracker({
      getDockedPaneId: () => this.docked?.paneId,
      setNote: (text, tone) => this.setNote(text, tone),
      toast: (title, text, color, onClick) => this.callbacks.toast(title, text, color, onClick),
      selectAgent: (id) => this.callbacks.act({ type: "select", id }),
    });

    this.ask = new AskController({
      getSnapshot: () => this.snapshot,
      isStaged: () => this.staged,
      previewEl: this.preview.el,
      act: (action) => this.callbacks.act(action),
      toast: (title, text, color) => this.callbacks.toast(title, text, color),
    });

    this.replySections = new ReplySections({
      body: this.body,
      open: this.open,
      getSelectedId: () => this.selectedId,
      latestAgent: (fallback) => this.latestAgent(fallback),
      rerender: () => this.rerender(),
      copy: (text, what) => this.copy(text, what),
      act: (action) => this.callbacks.act(action),
    });

    this.activityLog = new ActivityLogController({
      body: this.body,
      getSnapshot: () => this.snapshot,
      getSelectedId: () => this.selectedId,
      ensurePinned: () => this.ensurePinned(),
      rerender: () => this.rerender(),
      softRender: () => {
        this.lastRender = null;
        if (this.snapshot) this.render(this.snapshot, this.selectedId);
      },
      copy: (text, what) => this.copy(text, what),
      act: (action) => this.callbacks.act(action),
    });

    this.stageCtrl = new StageController({
      stage,
      preview: this.preview,
      getSnapshot: () => this.snapshot,
      onFold: () => {
        this.open.screen = true;
      },
      rerender: () => this.rerender(),
      noteTyping: () => this.noteTyping(),
      endTyping: () => this.endTyping(),
      act: (action) => this.callbacks.act(action),
      toast: (title, text, color) => this.callbacks.toast(title, text, color),
    });

    this.views = new DetailViews({
      getSnapshot: () => this.snapshot,
      latestAgent: (fallback) => this.latestAgent(fallback),
      isStaged: () => this.staged,
      canReopenStage: () => this.stageCtrl.canReopen(),
      stageButton: () => this.stageCtrl.reopenButton(),
      previewEl: this.preview.el,
      setHead: (key, makeTile, title, sub) => this.setHead(key, makeTile, title, sub),
      setStageTitles: (title, sub) => this.stageCtrl.setTitles(title, sub),
      setBody: (...children) => this.setBody(...children),
      rerender: () => this.rerender(),
      copy: (text, what) => this.copy(text, what),
      act: (action) => this.callbacks.act(action),
      toast: (title, text, color) => this.callbacks.toast(title, text, color),
    });

    document.addEventListener("visibilitychange", () => {
      this.asleep = document.hidden;
      if (this.asleep) {
        this.flushComposeDraft();
        this.ask.flush();
        this.stageCtrl.pageHide();
        this.preview.stop();
      } else {
        this.rerender();
      }
    });
    addEventListener("pagehide", () => {
      this.flushComposeDraft();
      this.ask.flush();
    });

    // 키 단추는 한 묶음으로 남는 폭을 나눠 쓰고, 터미널 단추는 그 옆에 제 폭으로 선다.
    const keys = h("div", { class: "keys" });
    for (const key of QUICK_KEYS) {
      const btn = key.icon
        ? h("button", { type: "button", title: key.title, "aria-label": key.title }, icon(key.icon), key.caption ? h("span", { "aria-hidden": "true" }, key.caption) : null)
        : h("button", { type: "button", title: key.title }, key.label);
      if (key.touch) btn.classList.add("touch");
      tapOnPress(btn);
      btn.addEventListener("click", () => {
        if (!this.docked) return;
        const input = { text: key.text, keys: key.keys, raw: key.raw };
        if (this.preview.pane === this.docked.paneId) this.preview.applyInput(input);
        void sendInput(this.docked.paneId, input).catch((e: Error) => this.setNote(e.message, "err"));
      });
      keys.append(btn);
    }
    const term = h("button", { type: "button", class: "wide", title: t("터미널 전체 화면 (`)"), "aria-label": t("터미널 전체 화면") }, icon("expand"), h("span", {}, t("터미널")));
    term.addEventListener("click", () => this.docked && this.callbacks.act({ type: "terminal", paneId: this.docked.paneId }));
    this.quick.append(keys, term);

    // 높이를 먼저 맞추고 스킬 목록을 놓는다 — 목록은 입력줄 위의 빈자리를 재서 편다.
    growCompose(this.input);
    // 창 높이(자판이 오르내릴 때), 머리, 입력 묶음(빠른 키·붙인 그림·알림 줄)이 바뀔 때만 다시 잰다.
    let capping = false;
    const watch = new ResizeObserver(() => {
      if (capping) return;
      capping = true;
      // perf-ok: 크기가 바뀐 때 한 번 — 도는 것이 아니다
      requestAnimationFrame(() => {
        capping = false;
        this.capInput();
        this.activityLog.invalidateLayout();
      });
    });
    for (const el of [this.root, this.head, this.dock]) watch.observe(el);

    // 모바일 가상 키보드 클립보드 칩 등 paste 이벤트를 거치지 않는 긴 붙여넣기를 DOM 삽입 전에 가로챈다.
    this.input.addEventListener("beforeinput", (e) => {
      if (!this.docked?.agent) return;
      const data = e.data ?? e.dataTransfer?.getData("text/plain") ?? "";
      if (!isLargeText(data)) return;
      e.preventDefault();
      this.shotsMgr.attachLargeText(data);
    });
    this.skills = new SkillPicker(this.input, {
      availableHeight: () => (this.input.parentElement?.getBoundingClientRect().top ?? 0) - this.root.getBoundingClientRect().top - 16,
      onPick: (value) => this.setInput(value),
    });
    this.input.addEventListener("input", () => {
      // beforeinput 에서 data 가 비어 통과했거나 분할 붙여넣기로 누적 길이가 임계값을 넘긴 경우의 최종 폴백.
      if (this.docked?.agent && isLargeText(this.input.value)) {
        if (this.shotsMgr.attachLargeText(this.input.value)) {
          this.setInput("");
          this.skills.close();
          return;
        }
      }
      this.scheduleComposeDraft();
      this.noteTyping();
      this.skills.update();
    });
    this.input.addEventListener("compositionstart", () => this.noteTyping());
    this.input.addEventListener("compositionupdate", () => this.noteTyping());
    this.input.addEventListener("blur", () => {
      this.flushComposeDraft();
      this.endTyping();
      this.skills.close();
    });
    this.input.addEventListener("keydown", (e) => {
      if (this.skills.onKey(e)) return;
      // 한글을 조합하는 중의 Enter 는 글자를 확정하는 키다.
      if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
      // 화면 자판에는 Shift+Enter 가 없어, 터치 기기에서 지시를 쓸 때는 Enter 가 줄을 바꾸고 보내기는 단추로 한다.
      if (this.docked?.agent && touchFirst.matches) return;
      e.preventDefault();
      void this.submit();
    });
    this.sendBtn.addEventListener("click", () => void this.submit());

    // 파일은 붙여넣거나, 끌어다 놓거나, ＋ 단추로 고른다. 글 붙여넣기는 건드리지 않는다.
    const take = (got: { files: File[]; folder: boolean }): void => {
      this.shotsMgr.attach(got.files);
      if (got.folder) this.setNote(t("폴더는 붙일 수 없습니다. 파일을 골라 주세요."), "err");
    };
    this.input.addEventListener("paste", (e) => {
      if (!this.docked?.agent) return;
      const got = extractCarriedFiles(e.clipboardData);
      if (got.files.length > 0 || got.folder) {
        e.preventDefault();
        take(got);
        return;
      }
      const text = e.clipboardData?.getData("text/plain") ?? "";
      if (!isLargeText(text)) return;
      e.preventDefault();
      this.shotsMgr.attachLargeText(text);
    });
    // 에이전트를 골라 둔 상태에서는 입력창에 초점이 없어도 Ctrl+V 로 클립보드의 파일을 바로 붙인다.
    window.addEventListener("paste", (e) => {
      if (!this.docked?.agent || this.dock.hidden || this.covered || document.querySelector("dialog[open]")) return;
      if (e.target === this.input) return;
      if (e.target instanceof HTMLElement && e.target.closest("input, textarea, select, [contenteditable]")) return;
      const got = extractCarriedFiles(e.clipboardData);
      if (got.files.length === 0 && !got.folder) return;
      e.preventDefault();
      take(got);
    });
    let dragDepth = 0;
    const clearDrag = (): void => {
      dragDepth = 0;
      this.dock.classList.remove("dragging");
    };
    this.dock.addEventListener("dragenter", (e) => {
      if (!this.docked?.agent || !e.dataTransfer?.types.includes("Files")) return;
      dragDepth += 1;
      this.dock.classList.add("dragging");
    });
    this.dock.addEventListener("dragover", (e) => {
      if (this.docked?.agent && e.dataTransfer?.types.includes("Files")) e.preventDefault();
    });
    this.dock.addEventListener("dragleave", () => {
      if (dragDepth > 0 && (dragDepth -= 1) === 0) this.dock.classList.remove("dragging");
    });
    this.dock.addEventListener("drop", (e) => {
      clearDrag();
      if (!this.docked?.agent) return;
      const got = extractCarriedFiles(e.dataTransfer);
      if (got.files.length === 0 && !got.folder) return;
      e.preventDefault();
      take(got);
    });
    const picker = h("input", { type: "file", multiple: "", hidden: "" });
    picker.addEventListener("change", () => {
      this.shotsMgr.attach([...(picker.files ?? [])]);
      picker.value = "";
    });
    this.attachBtn.addEventListener("click", () => picker.click());
    this.dock.append(this.quick, this.shotsEl, h("div", { class: "compose" }, this.attachBtn, this.input, this.sendBtn, this.skills.el), picker, this.note);
    this.backBtn.addEventListener("click", () => this.callbacks.act({ type: "back" }));
    this.setDetailWide(stored(DETAIL_WIDE_KEY) === "1", false);
    this.wideBtn.addEventListener("click", () => this.setDetailWide(!this.detailWide));
    this.root.replaceChildren(this.head, this.body, this.dock, createDetailGrip(this.root, (on) => this.setDetailWide(on)));
    this.preview.el.classList.add("preview");
    this.preview.el.title = t("눌러서 전체 화면");
    this.preview.el.addEventListener("click", () => {
      if (!this.preview.pane || window.getSelection()?.toString()) return;
      // 무대에서는 눌러서 바로 친다(전체 화면은 머리줄 단추). 상태 창 안에서는 전체 화면을 연다.
      if (!this.stageCtrl.handlePreviewClick()) this.callbacks.act({ type: "terminal", paneId: this.preview.pane });
    });

    // 창 안에서 누르고 있거나 글을 골라 둔 동안에는 다시 그리지 않는다(render 가 미뤄 둔다). 손을 떼거나 고르기를
    // 풀면 그때 최신 상태로 그린다.
    for (const part of [this.head, this.body]) {
      part.addEventListener("pointerdown", () => {
        this.pressing = true;
        this.endScrolling();
      });
    }
    const released = (): void => {
      if (!this.pressing) return;
      this.pressing = false;
      // 뗀 자리의 click 이 먼저 처리된 뒤에 그린다.
      setTimeout(() => this.flushHeld(), 0);
    };
    window.addEventListener("pointerup", released);
    window.addEventListener("pointercancel", released);
    document.addEventListener("selectionchange", () => this.flushHeld());
    this.body.addEventListener(
      "scroll",
      () => {
        this.noteScrolling();
        this.activityLog.syncWindow();
      },
      { passive: true },
    );
    this.body.addEventListener("pointermove", () => this.endScrolling(), { passive: true });
  }

  // ── 테스트·내부 하위 모듈 호환 위임 접근자 ─────────────────────────────────────────────────

  private get shots(): Shot[] {
    return this.shotsMgr.shots;
  }

  private get shotsByPane(): Map<string, Shot[]> {
    return this.shotsMgr.shotsByPane;
  }

  private get shotDlg(): { dlg: HTMLDialogElement; url: string } | null {
    return this.shotsMgr.shotDlg;
  }

  private attach(files: File[]): boolean {
    return this.shotsMgr.attach(files);
  }

  private openShotPreview(url: string): void {
    this.shotsMgr.openPreview(url);
  }

  private get sent(): Map<string, Sent> {
    return this.delivery.sent;
  }

  private get askDrafts() {
    return this.ask.drafts;
  }

  private get sectionOf(): { prompt?: TextSectionCache; reply?: TextSectionCache } {
    return this.replySections.sectionOf;
  }

  private get projectCache() {
    return this.views.projectCache;
  }

  // ── 스크롤·타이핑 인터랙션 억제 ────────────────────────────────────────────────────────────

  /** 휠 스크롤 중 28px 마다 바뀌는 :hover 전체 리페인트를 막기 위해 잠시 scrolling 클래스를 단다. */
  private readonly hoverCapable = typeof matchMedia === "function" ? matchMedia("(hover: hover)") : undefined;
  private scrolling = false;
  private scrollTimer: ReturnType<typeof setTimeout> | undefined;

  private noteScrolling(): void {
    // 터치 기기(hover: none)에는 :hover 규칙이 적용되지 않으므로 스크롤마다 클래스 토글·타이머를 돌리지 않는다.
    if (this.hoverCapable && !this.hoverCapable.matches) return;
    if (!this.scrolling) {
      this.scrolling = true;
      this.body.classList.add("scrolling");
    }
    clearTimeout(this.scrollTimer);
    this.scrollTimer = setTimeout(() => this.endScrolling(), 140);
  }

  private endScrolling(): void {
    if (!this.scrolling) return;
    clearTimeout(this.scrollTimer);
    this.scrollTimer = undefined;
    this.scrolling = false;
    this.body.classList.remove("scrolling");
  }

  /** 타이핑 직후 스냅샷 다시 그리기를 잠시 미뤄 두는 상태. */
  private typing = false;
  private typingTimer: ReturnType<typeof setTimeout> | undefined;

  private noteTyping(): void {
    this.typing = true;
    clearTimeout(this.typingTimer);
    this.typingTimer = setTimeout(() => this.endTyping(), 450);
  }

  private endTyping(): void {
    if (!this.typing) return;
    this.typing = false;
    clearTimeout(this.typingTimer);
    this.typingTimer = undefined;
    this.flushHeld();
  }

  /** 지금 다시 그리면 사용자가 하던 일이 끊기는지 — 누르는 중이거나, 글을 골라 두었거나, 입력창에 치는 중이다. */
  private interacting(): boolean {
    if (this.pressing || this.typing) return true;
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || !selection.anchorNode) return false;
    return this.head.contains(selection.anchorNode) || this.body.contains(selection.anchorNode);
  }

  private flushHeld(): void {
    if (!this.held || !this.snapshot || this.interacting()) return;
    this.render(this.snapshot, this.selectedId);
  }

  // ── 입력 초안·크기 ─────────────────────────────────────────────────────────────────────────

  /** 그 pane 의 입력 초안을 적어 두고, 지금 열려 있으면 입력창에도 반영한다. */
  setDraft(paneId: string, text: string): void {
    if (this.docked?.paneId === paneId) this.cancelComposeDraft();
    this.composeDrafts.set(paneId, text);
    if (this.docked?.paneId === paneId) this.setInput(text, false);
  }

  /** 현재 도크의 입력창 초안 저장을 300ms 디바운스한다. */
  private scheduleComposeDraft(): void {
    if (!this.docked) return;
    this.draftDirty = true;
    clearTimeout(this.draftTimer);
    this.draftTimer = setTimeout(() => {
      this.draftTimer = undefined;
      this.flushComposeDraft();
    }, COMPOSE_DRAFT_DEBOUNCE_MS);
  }

  /** 대기 중인 초안 저장 타이머를 취소한다. */
  private cancelComposeDraft(): void {
    if (this.draftTimer !== undefined) {
      clearTimeout(this.draftTimer);
      this.draftTimer = undefined;
    }
    this.draftDirty = false;
  }

  /** 대기 중인 초안 저장 타이머를 취소하고 즉시 동기 저장한다. */
  private flushComposeDraft(force = false): void {
    const pending = this.draftDirty || this.draftTimer !== undefined;
    this.cancelComposeDraft();
    if (!this.docked || (!pending && !force)) return;
    this.composeDrafts.set(this.docked.paneId, this.input.value);
  }

  /** 입력창 글을 바꾸고 높이를 글에 맞춘다. persist 가 true 면 현재 도크의 초안도 즉시 갱신한다. */
  private setInput(text: string, persist = true): void {
    this.input.value = text;
    fitCompose(this.input, true);
    this.capInput();
    if (persist) this.flushComposeDraft(true);
    else this.cancelComposeDraft();
  }

  /**
   * 글 칸이 자랄 수 있는 높이를 창에 남은 자리로 묶는다. 휴대폰에서 자판이 올라오면 창이 낮아지는데, 빠른 키·붙인 그림·긴 글을
   * 합친 입력 묶음이 그보다 커지면 창 밖으로 넘친 보내기 줄이 잘려 보이지도, 음성 도구로 누를 수도 없었다. 넘치는 글은 칸 안에서
   * 스크롤된다. 본문은 그동안 접혀도 된다.
   */
  private capInput(): void {
    if (this.dock.hidden || !this.input.isConnected) return;
    const rest = this.dock.offsetHeight - this.input.offsetHeight;
    // 본문은 다 접혀도 위아래 여백만큼은 남는다.
    const body = getComputedStyle(this.body);
    const folded = parseFloat(body.paddingTop) + parseFloat(body.paddingBottom);
    const room = this.root.clientHeight - this.head.offsetHeight - folded - rest;
    const cap = `${Math.max(MIN_INPUT_PX, Math.min(MAX_INPUT_PX, room))}px`;
    if (this.input.style.maxHeight !== cap) {
      this.input.style.maxHeight = cap;
      fitCompose(this.input, true);
    }
  }

  /** 무대를 놓을 자리가 생겼거나 없어졌다. */
  setStageRoom(room: boolean): void {
    this.stageCtrl.setRoom(room);
  }

  /** 상태 창의 가로 끝까지 늘이기를 켜고 끈다. keep 이 false 면 저장하지 않는다. */
  private setDetailWide(on: boolean, keep = true): void {
    this.detailWide = on;
    this.root.classList.toggle("wide", on);
    const label = on ? t("원래 폭으로") : t("가로로 끝까지 늘이기");
    this.wideBtn.title = label;
    this.wideBtn.setAttribute("aria-label", label);
    this.wideBtn.setAttribute("aria-pressed", String(on));
    this.wideBtn.replaceChildren(icon(on ? "narrow" : "wide"));
    if (keep) store(DETAIL_WIDE_KEY, on ? "1" : null);
    if (this.snapshot) this.rerender();
    this.preview.refit();
  }

  /** 터미널 화면을 무대에 띄우는 중인가. */
  private get staged(): boolean {
    return this.stageCtrl.isStaged(this.detailWide);
  }

  setCovered(covered: boolean): void {
    if (covered === this.covered) return;
    this.covered = covered;
    if (covered) this.preview.stop();
    else if (this.snapshot) this.render(this.snapshot, this.selectedId, true);
  }

  /** 머리나 본문의 무언가를 누르고 있는 중인지(pointerdown 과 pointerup 사이). */
  private pressing = false;
  /** 사용자가 하던 일을 끊지 않으려고 다시 그리기를 미뤄 두었다. */
  private held = false;

  /** 지금 상태 창 본문의 세로 스크롤 위치(px). 이전 가기 이력에 함께 적어 둔다. */
  get scrollTop(): number {
    return this.body.scrollTop;
  }

  /** 다음 대상 전환 때 복원할 본문 스크롤 위치를 미리 넘겨 둔다. */
  prepareScroll(top: number | undefined): void {
    this.restoreScrollTop = top ?? null;
  }

  /** 돌아갈 이전 화면 이름을 받아 뒤로 가기 단추를 보이거나 숨긴다. null 이면 숨긴다. */
  setBack(label: string | null): void {
    this.backBtn.hidden = label === null;
    if (label !== null) {
      const text = t("이전 — {name}", { name: label });
      if (this.backBtn.title !== text) {
        this.backBtn.title = text;
        this.backBtn.setAttribute("aria-label", text);
      }
    }
  }

  focusComposer(): boolean {
    if (!this.docked) return false;
    this.input.focus();
    return true;
  }

  /** 15초마다 경과 시간 문구("3분 전")만 제자리에서 갱신한다 — 본문 전체를 다시 짓고 리플로우하지 않게. */
  refreshAges(): void {
    if (this.root.hidden || !this.selectedId || !this.snapshot) return;
    this.views.refreshAges(this.snapshot, this.selectedId);
  }

  /** 본문 DOM 을 실제로 고치기 직전에만 스크롤 위치와 기준 요소(pinPoint)를 한 번 잰다. */
  private ensurePinned(): void {
    const ctx = this.pendingScroll;
    if (!ctx || !ctx.same || ctx.captured) return;
    const top = this.body.scrollTop;
    const pin = this.activityLog.takePin() ?? this.pinPoint();
    ctx.captured = { top, pin };
  }

  /** 창이 덮인 동안 온 스냅샷: 그리지 않고 들고만 있되, 보낸 지시가 닿았는지는 이어서 살핀다. */
  hold(snapshot: WorldSnapshot): void {
    this.snapshot = snapshot;
    this.delivery.confirmAll(snapshot);
  }

  /** force: 사용자가 창 안에서 한 일(펼치기, 보내기)에 따른 다시 그리기 — 미루지 않는다. */
  render(snapshot: WorldSnapshot, selectedId: string | null, force = false): void {
    // 창은 스냅샷마다 머리와 본문을 새로 짓는다. 사용자가 그 안의 글을 골라 두었거나 단추를 누르는 중이면, 다시 지으면
    // 고른 것이 풀리고 누르던 단추가 발밑에서 바뀌어 클릭이 사라진다. 같은 대상을 보고 있는 동안에는 미뤄 둔다.
    if (!force && selectedId === this.selectedId && !this.root.hidden && this.interacting()) {
      this.snapshot = snapshot;
      this.held = true;
      return;
    }
    this.held = false;

    // 스냅샷에서 에이전트가 실제로 사라졌을 때만 Set 을 만들어 스킬 캐시를 정리한다.
    const prevSkillIds = this.lastSkillAgentIds;
    let agentsChanged = prevSkillIds.length !== snapshot.agents.length;
    if (!agentsChanged) {
      for (let i = 0; i < prevSkillIds.length; i += 1) {
        if (prevSkillIds[i] !== snapshot.agents[i]!.id) {
          agentsChanged = true;
          break;
        }
      }
    }
    if (agentsChanged) {
      const liveIds = new Set<string>();
      const nextIds: string[] = [];
      for (let i = 0; i < snapshot.agents.length; i += 1) {
        const id = snapshot.agents[i]!.id;
        liveIds.add(id);
        nextIds.push(id);
      }
      if (prevSkillIds.some((id) => !liveIds.has(id))) pruneSkillCache(liveIds);
      this.lastSkillAgentIds = nextIds;
    }
    // 내려간 질문 카드의 초안과 사라진 주민의 보관 첨부를 정리한다.
    this.ask.prune(snapshot);
    this.shotsMgr.prune(snapshot);

    // 이미 닫혀 있고 선택 없음이 이어지면 DOM·미리보기 정리와 배열 재할당을 건너뛴다.
    if (!force && selectedId === null && this.selectedId === null && this.root.hidden && this.closedClean) {
      this.snapshot = snapshot;
      this.delivery.confirmAll(snapshot);
      return;
    }

    const agent = selectedId ? snapshot.agents.find((a) => a.id === selectedId) : undefined;
    const agentRepo = agent ? inRepo(agent, snapshot) : false;
    const pane = !agent && selectedId ? snapshot.panes.find((p) => p.id === selectedId) : undefined;
    const ws = selectedId?.startsWith("ws:") ? snapshot.workspaces.find((w) => workspaceKey(w.id) === selectedId) : undefined;
    const paneWs = pane ? snapshot.workspaces.find((w) => w.id === pane.workspaceId) : undefined;
    const paneTab = pane ? snapshot.tabs.find((tb) => tb.id === pane.tabId) : undefined;
    const houseRefs = ws
      ? [
          ws,
          ...snapshot.agents.filter((a) => a.workspaceId === ws.id),
          ...snapshot.panes.filter((p) => p.workspaceId === ws.id),
          ...snapshot.tabs.filter((tb) => tb.workspaceId === ws.id),
          ...(ws.worktree?.repoKey ? snapshot.workspaces.filter((w) => w.id !== ws.id && w.worktree?.repoKey === ws.worktree?.repoKey) : []),
        ]
      : undefined;
    const stopping = this.views.isStopping(agent?.paneId);

    // 다른 에이전트만 바뀌어 온 스냅샷 패치에서는 고른 대상의 참조가 그대로다 — DOM 읽기와 재구축을 통째로 건너뛴다.
    const prev = this.lastRender;
    if (
      !force &&
      selectedId !== null &&
      selectedId === this.selectedId &&
      !this.root.hidden &&
      prev &&
      prev.id === selectedId &&
      prev.control === snapshot.control &&
      prev.staged === this.staged &&
      prev.covered === this.covered &&
      prev.asleep === this.asleep &&
      prev.stopping === stopping &&
      prev.projects === snapshot.projects &&
      ((agent !== undefined && prev.agent === agent && prev.inRepo === agentRepo) ||
        (pane !== undefined && prev.pane === pane && prev.ws === paneWs && prev.tab === paneTab) ||
        (ws !== undefined && prev.ws === ws && prev.houseRefs !== undefined && houseRefs !== undefined && prev.houseRefs.length === houseRefs.length && prev.houseRefs.every((r, i) => r === houseRefs[i])))
    ) {
      this.snapshot = snapshot;
      this.delivery.confirmAll(snapshot);
      return;
    }

    const sameTarget = selectedId === this.selectedId;
    this.pendingScroll = { same: sameTarget };
    if (!sameTarget) {
      this.replySections.resetTarget();
      this.open.prompt = this.open.screen = false;
      this.open.reply = true;
      this.activityLog.reset();
      this.views.resetCaches();
      this.ask.resetView();
      this.screened = undefined;
    }
    this.views.houseAges = [];
    this.snapshot = snapshot;
    this.selectedId = selectedId;

    const prevPreviewParent = this.preview.el.parentElement;
    const prevPreviewPane = this.preview.pane;

    let wantPreview: string | null = null;
    if (agent) wantPreview = this.renderAgent(agent);
    else if (pane) wantPreview = this.views.renderShell(pane);
    else if (ws) this.views.renderHouse(ws);
    else {
      this.root.hidden = true;
      this.lastRender = null;
      this.pendingScroll = null;
      this.views.clearProjectCache();
      this.replySections.clearOnClose();
      if (this.headTile) setLogoActive(this.headTile, false);
      this.headKey = "";
      this.headTile = undefined;
      this.headTitle = undefined;
      this.headSub = undefined;
      if (this.head.hasChildNodes()) this.head.replaceChildren();
      if (this.body.hasChildNodes()) this.body.replaceChildren();
      this.setDock(null);
      this.skills.setAgent(null);
      this.preview.clear();
      this.stageCtrl.sync(false);
      this.closedClean = true;
      this.delivery.confirmAll(snapshot);
      return;
    }
    this.closedClean = false;
    this.lastRender = {
      id: selectedId!,
      agent,
      pane,
      ws: pane ? paneWs : ws,
      tab: paneTab,
      houseRefs,
      inRepo: agentRepo,
      projects: snapshot.projects,
      control: snapshot.control,
      staged: this.staged,
      covered: this.covered,
      asleep: this.asleep,
      stopping,
    };

    // 확인 필요일 때 무대가 없으면 질문 카드가 미리보기를 제 안에 품는다 — 답하는 단추 곁에 있어야 한다. 무대가 있으면
    // 화면은 무대에 남는다: 거기서 바로 답을 칠 수 있고, 치던 중에 질문이 떠도 화면과 초점이 옮겨 가지 않는다.
    const stageAttention = Boolean(
      agent && (agent.status === "blocked" || agent.plan !== undefined || (agent.artifact !== undefined && !agent.artifactReport && !agent.artifactAnswered)),
    );
    this.stageCtrl.sync(this.staged && wantPreview !== null && !this.body.contains(this.preview.el), stageAttention);
    if (this.root.hidden) this.root.hidden = false;

    const scroll = this.pendingScroll;
    this.pendingScroll = null;
    if (!sameTarget) {
      this.body.scrollTop = this.restoreScrollTop ?? 0;
      this.restoreScrollTop = null;
    } else if (scroll?.captured) {
      this.body.scrollTop = scroll.captured.top;
      const pin = scroll.captured.pin;
      if (pin) {
        const el = pin.node?.isConnected ? pin.node : this.findPinnedEl(pin.key);
        if (el) this.body.scrollTop += el.getBoundingClientRect().top - pin.top;
      }
    }
    // 접기를 눌렀으면 접힌 그 줄이 보이는 자리로 돌아간다 — 긴 원문의 끝에서 접어도 길을 잃지 않게.
    this.activityLog.flushRevealAndPin();
    // 스크롤 복원·핀 보정이 모두 끝난 뒤 최종 scrollTop 기준으로 섹션 머리줄 고정 상태를 1회 맞춘다.
    if (agent) this.replySections.syncSticky();

    // 에이전트의 미리보기는 상태줄을 접지 않고 보여 준다. 확인 필요일 때도 같다 — 질문 카드는 입력창 위에 떠 상태줄이
    // 그대로 남고, 입력창을 대신해 뜨는 대화상자는 footerStart 가 입력창 모양이 아니라고 보고 평소대로 접는다.
    const fitFooter = agent !== undefined;
    if (fitFooter !== this.preview.fitFooter) {
      this.preview.fitFooter = fitFooter;
      this.preview.redraw();
    }
    // 보는 pane 이 바뀌면 치던 것을 놓는다 — 다음 키가 방금 고른 다른 주민에게 가지 않게.
    if (wantPreview !== this.preview.pane) this.stageCtrl.release();
    if (wantPreview && !this.covered && !this.asleep) this.preview.start(wantPreview);
    else if (!wantPreview) this.preview.clear();
    else this.preview.stop();
    // 미리보기 노드가 다른 자리로 옮겨 붙었거나 pane 이 바뀐 때만 스크롤을 되살린다 — 안 그러면 매초 강제 리플로우가 난다.
    if (this.preview.el.parentElement !== prevPreviewParent || wantPreview !== prevPreviewPane) this.preview.restoreScroll();

    const control = snapshot.control;
    if (agent?.paneId && control) this.setDock({ paneId: agent.paneId, agent: true });
    else if (pane && control) this.setDock({ paneId: pane.id, agent: false });
    else this.setDock(null);
    this.skills.setAgent(agent?.paneId && control && supportsSkills(agent.vendor) ? agent.id : null);
    this.delivery.confirmAll(snapshot);
  }

  // ── 도크 ───────────────────────────────────────────────────────────────────────────────────

  private setDock(target: { paneId: string; agent: boolean } | null): void {
    const prev = this.docked;
    const same = target?.paneId === prev?.paneId && target?.agent === prev?.agent;
    if (!same) {
      if (prev) this.flushComposeDraft(true);
      else this.cancelComposeDraft();
    }
    this.docked = target;
    this.dock.hidden = target === null;
    this.attachBtn.hidden = !target?.agent;
    if (same) return;
    this.skills.close();
    this.shotsMgr.switchDock(prev, target);
    this.setNote("", "");
    if (!target) {
      this.setInput("", false);
      return;
    }
    const touch = target.agent && touchFirst.matches;
    this.input.placeholder = !target.agent ? t("Enter 실행") : touch ? t("Enter 줄바꿈 · 보내기 단추로 전송") : t("Enter 전송 · Shift+Enter 줄바꿈");
    this.input.enterKeyHint = touch ? "enter" : target.agent ? "send" : "go";
    this.syncSendBtn();
    this.setInput(this.composeDrafts.get(target.paneId) ?? "", false);
  }

  /** 보내는 단추는 지금 보는 주민의 것이다 — 보내는 중이거나 실패한 첨부가 남아 있으면 잠근다. */
  private syncSendBtn(): void {
    const target = this.docked;
    if (!target) return;
    const sending = this.sending.has(target.paneId);
    const hasFailed = target.agent && this.shotsMgr.hasFailed();
    this.sendBtn.disabled = sending || hasFailed;
    this.sendBtn.title = hasFailed ? t("올리지 못한 파일이 있습니다. 다시 시도하거나 뺀 뒤 보내 주세요.") : "";
    this.sendBtn.textContent = sending ? t("보내는 중…") : target.agent ? t("보내기") : t("실행");
  }

  /** 입력창 아래에 남겨 둘 말(고쳐야 할 것). 잘 됐다는 확인은 여기 두지 않고 알림으로 띄운다 — 자리를 계속 차지하지 않게. */
  private setNote(text: string, tone: "" | "err" | "wait"): void {
    // 받은 흔적이 없다는 경고는 스냅샷마다 다시 온다 — 같은 말이면 DOM 을 건드리지 않는다.
    if (this.note.textContent === text && this.note.dataset.tone === tone && this.note.hidden === (text === "")) return;
    this.note.textContent = text;
    this.note.dataset.tone = tone;
    this.note.hidden = text === "";
  }

  private async submit(): Promise<void> {
    const target = this.docked;
    const text = this.input.value;
    const shots = target?.agent ? [...this.shotsMgr.shots] : [];
    if (!target || (!text.trim() && shots.length === 0) || this.sending.has(target.paneId)) return;
    if (shots.some((s) => Boolean(s.error))) {
      this.setNote(t("올리지 못한 파일이 있습니다. 다시 시도하거나 뺀 뒤 보내 주세요."), "err");
      return;
    }
    if (shots.some((s) => !s.id)) {
      this.setNote(t("파일을 올리는 중입니다. 잠시 뒤에 다시 보내 주세요."), "wait");
      return;
    }
    this.flushComposeDraft();
    this.sending.add(target.paneId);
    this.syncSendBtn();
    // 보내는 동안 새 스냅샷이 오면 화면을 다시 그리면서 docked 가 새 객체로 바뀐다. 같은 대상인지는 값으로 견준다 —
    // 객체로 견주면 그때마다 "다른 대상"이 되어, 보낸 글이 입력창에 남는다.
    const still = (): boolean => this.docked?.paneId === target.paneId && this.docked.agent === target.agent;
    const was = this.snapshot?.agents.find((a) => a.paneId === target.paneId);
    const pane = this.snapshot?.panes.find((p) => p.id === target.paneId);
    try {
      if (target.agent) {
        // 보내기 전의 모습(was)을 먼저 잡아 둔다. 서버는 글이 입력창을 떠난 것까지 보고 답하므로, 그 사이에 온 스냅샷에 이미 새 행이
        // 실려 있으면 "앞의 것"이 방금 보낸 것이 되어 끝내 받은 줄 모른다.
        const res = await post<{ convertedFile?: boolean }>("/api/prompt", { paneId: target.paneId, text, ...(shots.length ? { files: shots.map((s) => s.id) } : {}) });
        this.delivery.record(target.paneId, { text: res.convertedFile ? "" : text, at: Date.now(), before: was?.lastPrompt, beforeCommand: was?.lastCommandAt, beforeStatus: was?.status });
        // 전송 중 다른 주민으로 옮겨 갔더라도 보낸 첨부는 원래 주민 목록에서 정리하고 Object URL 을 해제한다.
        if (shots.length > 0) this.shotsMgr.clearFor(target.paneId, shots);
        if (still()) this.setNote("", "");
      } else {
        await sendInput(target.paneId, { text, keys: ["enter"] });
        if (still()) {
          this.setNote("", "");
          this.open.screen = true;
        }
      }
      // 보내는 사이에 이어서 친 글이 있으면 그것은 남긴다. 전송 중 다른 세션으로 옮겼더라도 보낸 몫은 초안에서 덜어 낸다.
      if (still()) this.setInput(remainingAfterSubmit(this.input.value, text));
      else this.composeDrafts.consumeSent(target.paneId, text);
    } catch (e) {
      const blocked = e instanceof ApiError && e.code === "agent_blocked";
      const message = blocked ? t("에이전트가 질문에 대한 답을 기다리는 중입니다. 화면의 선택지를 위 키로 먼저 눌러 주세요.") : (e as Error).message;
      if (!still()) {
        // 그새 다른 주민으로 옮겼다. 지금 보는 칸은 건드리지 않고 알림으로 알린다 — 적은 글은 그 주민의 초안에 남아 있다.
        const id = was?.id ?? target.paneId;
        const name = was?.title ?? pane?.label ?? pane?.title ?? target.paneId;
        this.callbacks.toast(t("{name}에게 보내지 못했습니다", { name }), message, "var(--blocked)", () => this.callbacks.act({ type: "select", id }));
      } else {
        this.setNote(message, "err");
        if (blocked) this.open.screen = true;
        else if (e instanceof ApiError && (e.code === "image_not_attached" || e.code === "prompt_unconfirmed" || e.code === "composer_draft")) this.open.screen = true;
      }
    } finally {
      this.sending.delete(target.paneId);
      this.syncSendBtn();
      if (this.snapshot) this.render(this.snapshot, this.selectedId, true);
    }
  }

  /** 외부 창(줄댓글·아티팩트·리뷰 보고)에서 `/api/prompt` 로 보낸 지시도 같은 로그 기반 수신 확인을 탄다. */
  trackSent(paneId: string, text: string, before?: AgentView): void {
    this.delivery.track(paneId, text, before, this.snapshot);
  }

  // ── 머리·본문·에이전트 조립 ────────────────────────────────────────────────────────────────

  /**
   * 머리를 그린다. 같은 대상(key)이면 타일과 단추를 그대로 두고 글만 고친다 — 활동 로그 한 줄을 펴는 것처럼 창을 다시
   * 그릴 때마다 타일을 새로 만들면, 일하는 중인 캐릭터의 움직임이 처음부터 다시 돌아 한 번씩 깜빡인다.
   */
  private setHead(key: string, makeTile: () => Element, title: string, sub: string): Element {
    if (this.headKey === key && this.headTile && this.headTitle && this.headSub) {
      if (this.headTitle.textContent !== title) this.headTitle.textContent = this.headTitle.title = title;
      if (this.headSub.textContent !== sub) this.headSub.textContent = this.headSub.title = sub;
      return this.headTile;
    }
    if (this.headTile) setLogoActive(this.headTile, false);
    const tile = makeTile();
    const close = h("button", { class: "btn icon close", type: "button", title: t("닫기 (Esc)"), "aria-label": t("닫기 (Esc)") }, icon("close"));
    close.addEventListener("click", () => this.callbacks.act({ type: "select", id: null }));
    // 휴대폰에서는 상태 창이 화면을 다 덮어 목록이 가려진다. 창을 닫지 않고 목록을 꺼내 다른 에이전트로 옮겨 가게 한다.
    // 가장자리·아래쪽에서 끌어내는 몸짓은 휴대폰의 뒤로 가기·홈 몸짓과 겹쳐 단추로 둔다. 넓은 화면에서는 숨는다.
    const roster = h("button", { class: "btn icon roster-open", type: "button", title: t("에이전트 목록"), "aria-label": t("에이전트 목록") }, icon("menu"), filterMark());
    roster.addEventListener("click", () => this.callbacks.act({ type: "roster" }));
    // 제목은 두 줄까지, 버금줄은 한 줄. 넘치는 글은 말풍선으로 다 보인다.
    this.headTitle = h("h2", { title }, title);
    this.headSub = h("p", { title: sub }, sub);
    this.head.replaceChildren(roster, this.backBtn, tile, h("div", { class: "d-title" }, this.headTitle, this.headSub), h("div", { class: "d-head-actions" }, this.wideBtn, close));
    this.headKey = key;
    this.headTile = tile;
    return tile;
  }

  /** 다시 쓰는 노드는 제자리에 두고 그 앞뒤만 바꾼다. replaceChildren 은 모두 떼었다 붙여, 붙어 있던 노드 안의
   *  가로 스크롤(표·코드 블록)이 처음으로 돌아가고 밀던 터치가 끊긴다. 구성이 그대로면 DOM 과 레이아웃을 건드리지 않는다. */
  private setBody(...children: Child[]): void {
    const next = children.filter((c): c is Node | string => Boolean(c)).map((c) => (typeof c === "string" ? document.createTextNode(c) : c));
    const cur = this.body.childNodes;
    if (cur.length === next.length) {
      let same = true;
      for (let i = 0; i < cur.length; i += 1) {
        if (cur[i] !== next[i]) {
          same = false;
          break;
        }
      }
      if (same) return;
    }
    this.ensurePinned();
    const keep = new Set(next);
    for (const old of [...this.body.childNodes]) if (!keep.has(old)) old.remove();
    let at = this.body.firstChild;
    for (const node of next) {
      if (node === at) at = at.nextSibling;
      else this.body.insertBefore(node, at);
    }
  }

  /** 상태 창을 그리고, 실시간 미리보기를 붙일 pane id 를 돌려준다(없으면 null). */
  private renderAgent(a: AgentView): string | null {
    // 버금줄은 어느 집의 누구인지만: 하네스 이름은 옆 로고(말풍선)와 아는 것 카드의 버전 꼬리표에 이미 있고,
    // 스페이스 번호는 무슨 숫자인지 읽히지 않아 뺀다(목록과 마을의 문패에는 그대로 있다).
    const where = a.workspaceNumber ? a.workspaceLabel : t("{name} (herdr 밖)", { name: a.workspaceLabel });
    const working = a.status === "working";
    const tile = this.setHead(
      `agent:${a.id}:${tileLook(a)}`,
      () => {
        const made = brandTile(a.vendor, 36, working, a);
        const harness = brandFor(a.vendor).name;
        made.setAttribute("role", "img");
        made.setAttribute("aria-label", harness);
        if (made instanceof HTMLElement) made.title = harness;
        else made.appendChild(document.createElementNS("http://www.w3.org/2000/svg", "title")).textContent = harness;
        return made;
      },
      a.title,
      a.name ? `${where} · ${a.name}` : where,
    );
    setLogoActive(tile, working);
    this.stageCtrl.setTitles(a.title, where);

    const statusLine = this.views.statusLineEl(a);
    const blocked = a.status === "blocked" && a.paneId !== undefined;
    this.ask.syncBlocked(blocked, Boolean(a.ask));
    this.replySections.syncTransient(a);
    const nowEl = this.views.nowEl(a);
    // 열쇠(data-k)는 다시 지은 본문에서 보던 덩어리를 다시 찾는 데 쓴다(pinPoint).
    const keyed: Array<[string, HTMLElement | null]> = [
      ["status", statusLine],
      ["project", this.views.projectBarEl(a)],
      ["ask", blocked ? this.ask.renderCard(a) : null],
      ["review", a.review && !blocked ? this.views.reviewCard(a) : null],
      ["artifact", a.artifact && !blocked ? this.views.artifactCard(a) : null],
      ["doc", a.doc && !blocked ? this.views.docCard(a) : null],
      ["now", nowEl],
      ["facts", this.views.facts(a)],
      ["actions", this.views.actions(a)],
      ["command", a.lastCommand && a.lastCommandOutput ? this.replySections.commandSection(a.lastCommand, a.lastCommandOutput) : null],
      ["summarized", a.summarized ? this.replySections.summarizedNote() : null],
      ["prompt", a.lastPrompt ? this.replySections.textSection(t("마지막 지시"), a.lastPrompt, "prompt", a) : null],
      ["queued", a.queued?.length ? this.replySections.queuedSection(a.queued) : null],
      ["reply", a.lastReply ? this.replySections.textSection(t("마지막 응답"), a.lastReply, "reply", a) : null],
      // 질문을 양식으로 그렸으면 카드에 미리보기를 품지 않는다 — 터미널 화면은 평소처럼 접어 둔 줄로 둔다.
      ["screen", a.paneId && (!blocked || a.ask) && !this.staged ? this.screenSection(a.paneId) : null],
      ["log", a.recent.length > 0 ? this.activityLog.renderSection(a) : null],
    ];
    for (const [k, el] of keyed) if (el && el.dataset.k !== k) el.dataset.k = k;
    this.setBody(...keyed.map(([, el]) => el));
    return a.paneId && ((blocked && !a.ask) || this.open.screen || this.staged) ? a.paneId : null;
  }

  private latestAgent(fallback: AgentView): AgentView {
    return this.snapshot?.agents.find((x) => x.id === fallback.id) ?? fallback;
  }

  /** what: 토스트에 띄울 말 — 짧은 값은 그대로, 긴 글은 섹션 이름. */
  private copy(text: string, what: string): void {
    navigator.clipboard.writeText(text).then(
      () => this.callbacks.toast(t("복사했습니다"), what, "var(--accent)"),
      () => this.callbacks.toast(t("복사하지 못했습니다"), what, "var(--blocked)"),
    );
  }

  /**
   * 다시 지은 뒤에도 화면의 같은 높이에 있어야 할 것 — 펼쳐 읽던 원문이 보이면 그 상자(다시 지어도 같은 노드다),
   * 아니면 화면 위 끝 아래에서 처음 시작하는 덩어리. 걸친 덩어리는 고르지 않는다: 그 안의 글이 바뀌면 높이가 바뀌어도
   * 머리는 그대로라 그 아래가 밀린다. 덩어리는 다시 지으면 새 노드가 되므로 data-k 열쇠로 다시 찾는다. 활동 로그
   * 머리가 보이면 로그가 붙들려 새 줄이 맨 위에 보이며 붙고, 로그 안으로 내려가 있으면 읽던 줄이 붙들린다.
   */
  private pinPoint(): { node?: Element; key?: string; top: number } | undefined {
    const detail = this.activityLog.visibleDetail();
    if (detail) return { node: detail, top: detail.getBoundingClientRect().top };
    const view = this.body.getBoundingClientRect();
    // 터미널 미리보기를 보고 있으면 그것을 붙든다(다시 지어도 같은 노드다). 그 위의 마지막 응답은 에이전트가 말을 이을
    // 때마다 줄 수가 바뀌는데(agy 는 도구를 부를 때마다 한두 문장을 적는다), 위쪽 덩어리를 붙들면 그때마다 흐르는 화면이
    // 통째로 오르내린다. 화면에 조금 걸친 정도면 평소대로 위쪽을 붙든다.
    const screen = this.preview.el.isConnected ? this.preview.el.getBoundingClientRect() : undefined;
    if (screen && Math.min(screen.bottom, view.bottom) - Math.max(screen.top, view.top) >= PIN_SCREEN_PX) return { node: this.preview.el, top: screen.top };
    // 먼저 직계 섹션([data-k])만 검사하고, 뷰포트 상단이 활동 로그 섹션 안에 걸린 경우에만 <ol> 안의 <li> 를 훑는다.
    for (const child of this.body.children) {
      if (!(child instanceof HTMLElement)) continue;
      const k = child.dataset.k;
      if (!k) continue;
      const rect = child.getBoundingClientRect();
      if (rect.top >= view.top) return rect.top < view.bottom ? { key: k, top: rect.top } : undefined;
      if (k === "log" && rect.bottom > view.top) {
        const hit = this.activityLog.findPinnedInView(view.top, view.bottom);
        if (hit !== undefined) return hit ?? undefined;
      }
    }
    return undefined;
  }

  /** data-k 열쇠로 기준 요소를 O(1) 또는 섹션 직계 자식 범위에서 찾는다(전체 querySelectorAll 회피). */
  private findPinnedEl(key: string | undefined): HTMLElement | undefined {
    if (!key) return undefined;
    if (key.startsWith("log:")) return this.activityLog.findRowEl(key);
    for (const child of this.body.children) {
      if (child instanceof HTMLElement && child.dataset.k === key) return child;
    }
    return undefined;
  }

  private screenSection(paneId: string): HTMLElement {
    // 접혀 있을 때는 줄 하나가 통째로 펼치는 단추다 — 머리글 끝의 작은 글자를 노리지 않아도 된다.
    if (!this.open.screen) {
      if (!this.screenCollapsed) {
        const row = h("button", { class: "disclose", type: "button" }, icon("terminal"), h("span", { class: "label" }, t("터미널 화면")), h("span", { class: "more" }, t("보기")), icon("chevron"));
        row.addEventListener("click", () => {
          this.open.screen = true;
          this.rerender();
        });
        this.screenCollapsed = h("section", {}, row);
      }
      return this.screenCollapsed;
    }
    // 스냅샷마다 새로 지으면 미리보기가 떼였다 붙는다(askCard 와 같은 까닭) — 같은 pane 을 같은 모양으로 보이는 동안에는 그대로 둔다.
    const sig = `${paneId}\n${this.stageCtrl.canReopen()}`;
    if (this.screened?.sig === sig && this.screened.el.contains(this.preview.el)) return this.screened.el;
    const head = h(
      "h3",
      {},
      t("터미널 화면"),
      this.stageCtrl.reopenButton(),
      detailButton(
        t("숨기기"),
        () => {
          this.open.screen = false;
          this.rerender();
        },
        { cls: "" },
      ),
      detailButton(t("전체 화면"), () => this.callbacks.act({ type: "terminal", paneId }), { cls: "", icon: "expand" }),
    );
    const el = h("section", {}, head, this.preview.el);
    this.screened = { sig, el };
    return el;
  }

  private rerender(): void {
    if (this.snapshot) this.render(this.snapshot, this.selectedId, true);
  }
}
