// 가운데 터미널 무대(Stage)와 상태 창·무대 리사이즈 손잡이.
import type { WorldSnapshot } from "../../shared/types.ts";
import { h, icon, store, stored } from "../dom.ts";
import { fileSize } from "../format.ts";
import { t } from "../i18n.ts";
import { TermKeys, TermMouse, type TermScreen } from "../term.ts";
import { type Action, detailButton } from "./types.ts";

const STAGE_OFF_KEY = "agent-world.stage-off";
/** 끌어서 맞춘 무대 높이를 적어 두는 자리. */
const STAGE_HEIGHT_KEY = "agent-world.stage-height";
/** 무대를 세로로 끝까지 늘여 두었는지. 손으로 맞춘 높이(STAGE_HEIGHT_KEY)는 그대로 두어, 풀면 그 높이로 돌아온다. */
const STAGE_TALL_KEY = "agent-world.stage-tall";
/** 끌어서 맞춘 상태 창의 폭을 적어 두는 자리. */
const WIDTH_KEY = "agent-world.detail-width";

export interface StageControllerDeps {
  stage: HTMLElement | undefined;
  preview: TermScreen;
  getSnapshot(): WorldSnapshot | undefined;
  onFold(): void;
  rerender(): void;
  noteTyping(): void;
  endTyping(): void;
  act(action: Action): void;
  toast(title: string, text: string, color: string): void;
}

/**
 * 가운데 아래의 무대. 넓은 화면에서는 고른 주민의 터미널 화면을 상태 창 안의 접힌 구획 대신 여기에 띄운다 —
 * 좌우 창 사이의 빈 자리에 "지금 무엇을 하고 있는지"가 흐른다. 화면을 읽는 것은 미리보기 하나뿐이라(같은 TermScreen 을
 * 옮겨 붙인다) 상태 창에서 펼쳐 볼 때와 드는 값이 같다.
 */
export class StageController {
  private readonly stageTitle = h("b", {});
  private readonly stageSub = h("span", {});
  private readonly stageBody = h("div", { class: "body" });
  /** 무대의 화면을 누르면 자판이 그 pane 으로 간다 — 전체 화면과 같은 입력 길(TermKeys). */
  private readonly stageKeys: TermKeys;
  /** 무대에서 pane 으로 가는 마우스(클릭·올리기·휠) — 전체 화면과 같은 것. 무대가 입력을 받는 동안에만 보낸다. */
  private stageMouse: TermMouse | undefined;
  /** 입력을 받는 무대의 화면 안을 누르고 있다 — 이때 입력란이 초점을 잃는 것은 놓기가 아니다. */
  private stagePress = false;
  /** 입력을 받는 중인데 초점이 입력란 밖에 있다(화면의 글을 긁어 골랐다). 다음 키에 되받는다. */
  private stageDrift = false;
  /** 무대의 입력을 놓는다(초점이 입력란 밖에 있어도). */
  release: () => void = () => {};
  /** 무대를 놓을 자리가 화면에 있다(main 이 창 크기를 보고 알려 준다). */
  private stageRoom = false;
  /** 무대의 세로 최대를 켜고 끈다(무대가 있을 때만 채워진다). keep 이 false 면 저장하지 않는다. */
  private setStageTall: (on: boolean, keep?: boolean) => void = () => {};
  /** 사용자가 무대를 접어 두었다 — 이 브라우저에 기억한다. */
  private stageOff = stored(STAGE_OFF_KEY) === "1";
  private onStage = false;

  constructor(private readonly deps: StageControllerDeps) {
    this.stageKeys = new TermKeys(() => deps.preview.pane);
    this.stageKeys.onConvertedFile = (info) => deps.toast(t("긴 글을 파일로 붙였습니다"), `${info.name} (${fileSize(info.size)})`, "var(--accent)");
    const stage = deps.stage;
    if (!stage) return;

    const fold = h("button", { class: "btn icon", type: "button", title: t("가운데 화면 접기"), "aria-label": t("가운데 화면 접기") }, icon("fold"));
    // 접으면 상태 창의 터미널 화면 칸을 펼쳐 둔다 — 화면이 사라진 게 아니라 옮겨 간 것이 보이고, 다시 띄우는 단추도 거기 있다.
    fold.addEventListener("click", () => {
      deps.onFold();
      this.setStageOff(true);
    });
    const big = detailButton(t("전체 화면"), () => deps.preview.pane && deps.act({ type: "terminal", paneId: deps.preview.pane }), { cls: "btn", icon: "expand" });
    const hint = h("span", { class: "hint" }, t("입력은 그대로 터미널로 갑니다 · Shift+Esc 놓기"));
    // 세로로 끝까지 늘이기 — 위 막대 아래까지 채운다. 다시 누르면 손으로 맞춰 둔 높이(없으면 처음 높이)로 돌아온다.
    const tall = h("button", { class: "btn icon", type: "button" });
    this.setStageTall = (on, keep = true) => {
      stage.classList.toggle("tall", on);
      const label = on ? t("원래 높이로") : t("세로로 끝까지 늘이기");
      tall.title = label;
      tall.setAttribute("aria-label", label);
      tall.setAttribute("aria-pressed", String(on));
      tall.replaceChildren(icon(on ? "short" : "tall"));
      if (keep) store(STAGE_TALL_KEY, on ? "1" : null);
    };
    this.setStageTall(stored(STAGE_TALL_KEY) === "1", false);
    tall.addEventListener("click", () => this.setStageTall(!stage.classList.contains("tall")));
    const ime = this.stageKeys.ime;
    const typing = (): boolean => stage.classList.contains("typing");
    // 휠로 앱 화면을 위로 넘겨 둔 동안에만 보인다 — 전체 화면의 같은 단추.
    const live = detailButton(t("지금 화면으로"), () => {
      mouse.unpage();
      ime.focus({ preventScroll: true });
    });
    live.hidden = true;
    const mouse = new TermMouse(deps.preview, this.stageKeys, {
      size: () => {
        const pane = deps.getSnapshot()?.panes.find((p) => p.id === deps.preview.pane);
        return { cols: pane?.cols && pane.cols > 20 ? pane.cols : 120, rows: pane?.rows && pane.rows > 2 ? pane.rows : 0 };
      },
      active: () => this.onStage,
      changed: () => {
        live.hidden = !(typing() && mouse.away);
      },
      error: (message) => deps.toast(t("입력을 보내지 못했습니다"), message, "var(--blocked)"),
      // 화면을 눌러 입력을 받는 동안에만 pane 으로 보낸다 — 종일 떠 있는 화면이라 지나가는 포인터가 앱을 건드리면 안 된다.
      // 초점을 주는 첫 누름은 뗄 때 아직 입력 중이 아니라 가지 않는다.
      armed: () => this.onStage && typing() && Boolean(deps.getSnapshot()?.control),
      flowHover: true,
    });
    this.stageMouse = mouse;
    stage.replaceChildren(
      h("header", {}, icon("terminal"), h("div", { class: "names" }, this.stageTitle, this.stageSub), hint, live, tall, big, fold),
      this.stageBody,
      createStageGrip(stage, (on) => this.setStageTall(on)),
    );
    // 입력란은 무대에 붙박아 둔다 — 미리보기는 상태 창과 무대를 오가며 옮겨 붙는다.
    this.stageBody.append(ime);
    this.stageKeys.onError = (message) => deps.toast(t("입력을 보내지 못했습니다"), message, "var(--blocked)");
    const release = (): void => {
      this.stagePress = false;
      this.stageDrift = false;
      if (!typing()) return;
      deps.endTyping();
      // 이 화면이 넘겨 둔 앱 화면은 돌려 두고 놓는다 — PC 에서 보는 화면도 같은 pane 이다.
      mouse.leave();
      stage.classList.remove("typing");
      live.hidden = true;
      this.stageKeys.release();
      deps.preview.cellMap = false;
    };
    this.release = () => {
      release();
      ime.blur();
    };
    this.stageKeys.onLeave = this.release;
    this.stageKeys.onCaret = (action) => deps.preview.applyCaret(action);
    ime.addEventListener("input", () => deps.noteTyping());
    ime.addEventListener("compositionstart", () => deps.noteTyping());
    ime.addEventListener("compositionupdate", () => deps.noteTyping());
    ime.addEventListener("focus", () => {
      this.stageDrift = false;
      // 화면 안을 누르거나 다른 창에 다녀와 초점이 돌아온 것이면 이어서 받는다.
      if (typing()) return;
      stage.classList.add("typing");
      deps.preview.cellMap = true;
      mouse.attach(deps.preview.pane);
    });
    ime.addEventListener("blur", () => {
      // 화면 안을 누르면(클릭·글 긁기) 입력란이 초점을 잃는다 — 놓은 것이 아니다. 떼면 되받고, 글을 골라 두었으면 다음 키에 되받는다.
      // 다른 창으로 갔다 오는 것도 놓기가 아니다(돌아오면 브라우저가 초점을 입력란에 돌려준다).
      if (typing() && (this.stagePress || !document.hasFocus())) this.stageDrift = true;
      else release();
    });
    this.stageBody.addEventListener("pointerdown", () => {
      if (typing()) this.stagePress = true;
    }, true);
    const lifted = (): void => {
      if (!this.stagePress) return;
      this.stagePress = false;
      if (this.stageDrift && typing() && !window.getSelection()?.toString()) ime.focus({ preventScroll: true });
    };
    window.addEventListener("pointerup", lifted);
    window.addEventListener("pointercancel", lifted);
    // 초점이 입력란 밖에 있는 동안: 무대 밖을 누르거나 다른 곳에 초점이 가면 놓고, 키를 누르면 입력란으로 되받아 그 키부터 보낸다
    // (전체 화면과 같다). 고른 글의 복사(Ctrl+C·Ctrl+Shift+C)는 브라우저에 둔다.
    document.addEventListener("pointerdown", (e) => {
      if (e.target instanceof Node && this.stageBody.contains(e.target)) return;
      // 무대 밖을 눌렀다 — 뗌을 놓쳐 남은 누름 표시가 있으면 걷는다(남으면 이 누름의 blur 가 놓기로 읽히지 않는다).
      this.stagePress = false;
      if (this.stageDrift) release();
    }, true);
    // 오른쪽 누름의 메뉴는 뗌(pointerup)을 먹는다 — 누름 표시를 여기서 내린다. 놓지는 않는다(복사하려다 화면이 맨 아래로 튄다).
    this.stageBody.addEventListener("contextmenu", () => {
      this.stagePress = false;
    });
    document.addEventListener("focusin", (e) => {
      if (this.stageDrift && e.target !== ime) release();
    });
    window.addEventListener("keydown", (e) => {
      if (!this.stageDrift || !typing()) return;
      if (document.querySelector("dialog[open]") || ["Control", "Shift", "Alt", "Meta"].includes(e.key)) return;
      if (e.ctrlKey && e.code === "KeyC" && window.getSelection()?.toString()) return;
      ime.focus({ preventScroll: true });
      this.stageKeys.handleKey(e, true);
    }, true);
    // 새로고침·탭 닫기·탭 가리기에서도 넘겨 둔 앱 화면은 돌려 둔다(전체 화면과 같다).
    addEventListener("pagehide", () => mouse.pageHide());
  }

  /** 무대를 놓을 자리가 생겼거나 없어졌다. */
  setRoom(room: boolean): void {
    if (room === this.stageRoom) return;
    this.stageRoom = room;
    this.deps.rerender();
  }

  setStageOff(off: boolean): void {
    this.stageOff = off;
    store(STAGE_OFF_KEY, off ? "1" : null);
    this.deps.rerender();
  }

  /** 터미널 화면을 무대에 띄우는 중인가. */
  isStaged(detailWide: boolean): boolean {
    return this.deps.stage !== undefined && this.stageRoom && !this.stageOff && !detailWide;
  }

  /** 접어 둔 무대를 다시 열 수 있는 상태인지. */
  canReopen(): boolean {
    return Boolean(this.deps.stage && this.stageRoom && this.stageOff);
  }

  /** 접어 둔 무대를 다시 여는 단추. 무대를 놓을 자리가 없는 화면에서는 없다. */
  reopenButton(): HTMLElement | null {
    if (!this.canReopen()) return null;
    return detailButton(t("가운데에 띄우기"), () => this.setStageOff(false), { cls: "" });
  }

  setTitles(title: string, sub: string): void {
    if (this.stageTitle.textContent !== title) this.stageTitle.textContent = title;
    if (this.stageSub.textContent !== sub) this.stageSub.textContent = sub;
  }

  /** 미리보기를 무대에 올리거나 내린다. 글자 크기가 자리마다 달라 칸 눈금을 다시 맞춘다. */
  sync(on: boolean, attention = false): void {
    const stage = this.deps.stage;
    if (!stage) return;
    const preview = this.deps.preview;
    const was = preview.el.parentElement === this.stageBody;
    if (on && !was) this.stageBody.append(preview.el);
    else if (!on && was) preview.el.remove();
    if (stage.hidden === on) stage.hidden = !on;
    const control = Boolean(this.deps.getSnapshot()?.control);
    // 보기 전용이면 무대에서도 눌러서 전체 화면이다 — 커서 모양도 그대로 둔다.
    stage.classList.toggle("typable", control);
    stage.classList.toggle("blocked", on && attention);
    if (on !== this.onStage) {
      this.onStage = on;
      preview.el.title = on && control ? t("눌러서 입력") : t("눌러서 전체 화면");
      if (!on) this.release();
      preview.refit();
    }
  }

  /** 미리보기 클릭 시 무대 입력 포커스로 전환할 수 있으면 포커스하고 true 를 반환한다. */
  handlePreviewClick(): boolean {
    if (this.onStage && this.deps.getSnapshot()?.control) {
      this.stageKeys.ime.focus();
      return true;
    }
    return false;
  }

  pageHide(): void {
    this.stageMouse?.pageHide();
  }
}

/**
 * 왼쪽 가장자리의 손잡이 — 끌어서 창의 폭을 바꾸고, 두 번 누르면 처음 폭으로 돌린다.
 * 폭은 CSS 변수로만 건네고 위아래 한계는 스타일이 정한다(좁은 화면의 규칙이 그대로 이기도록).
 */
export function createDetailGrip(root: HTMLElement, setDetailWide: (on: boolean) => void): HTMLElement {
  const grip = h("div", { class: "d-grip", title: t("끌어서 폭 조절 · 두 번 눌러 처음 폭으로") });
  const saved = Number(stored(WIDTH_KEY));
  if (saved > 0) root.style.setProperty("--detail-w", `${saved}px`);
  let drag: { x: number; width: number; moved: boolean } | null = null;
  let next = 0;
  let frame = 0;
  grip.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    drag = { x: e.clientX, width: root.getBoundingClientRect().width, moved: false };
    root.classList.add("resizing");
  });
  grip.addEventListener("pointermove", (e) => {
    if (!drag) return;
    // 끝까지 늘여 둔 채로 끌면 그 폭에서 이어 끈다 — 늘이기는 풀리고 끈 폭이 새 폭이 된다.
    if (!drag.moved && root.classList.contains("wide")) {
      root.style.setProperty("--detail-w", `${Math.round(drag.width)}px`);
      setDetailWide(false);
    }
    drag.moved = true;
    // 창은 오른쪽에 붙어 있으니 왼쪽으로 끈 만큼 넓어진다.
    next = Math.round(drag.width + drag.x - e.clientX);
    // perf-ok: 상태 창 폭을 끄는 동안만, 포인터 움직임을 한 장으로 모은다
    frame ||= requestAnimationFrame(() => {
      frame = 0;
      root.style.setProperty("--detail-w", `${next}px`);
    });
  });
  const end = (): void => {
    if (!drag) return;
    const moved = drag.moved;
    drag = null;
    if (frame) {
      cancelAnimationFrame(frame);
      frame = 0;
      root.style.setProperty("--detail-w", `${next}px`);
    }
    root.classList.remove("resizing");
    // 누르기만 한 것은 폭을 정한 것이 아니다(두 번 누르기의 되돌림을 덮어쓰지 않게).
    if (!moved) return;
    // 한계에 걸려 실제로 그려진 폭을 적어 둔다 — 끈 거리가 아니라.
    // perf-ok: 끌기를 놓은 뒤 한 번 잰다
    requestAnimationFrame(() => {
      const width = Math.round(root.getBoundingClientRect().width);
      root.style.setProperty("--detail-w", `${width}px`);
      store(WIDTH_KEY, String(width));
    });
  };
  grip.addEventListener("pointerup", end);
  grip.addEventListener("pointercancel", end);
  grip.addEventListener("lostpointercapture", end);
  grip.addEventListener("dblclick", () => {
    root.style.removeProperty("--detail-w");
    store(WIDTH_KEY, null);
    setDetailWide(false);
  });
  return grip;
}

/**
 * 무대 위쪽 가장자리의 손잡이 — 끌어서 높이를 바꾸고, 두 번 누르면 처음 높이로 돌린다.
 * 높이는 CSS 변수로만 건네고 위아래 한계는 스타일이 정한다(창이 낮아져도 위 막대를 덮지 않게).
 */
function createStageGrip(stage: HTMLElement, setStageTall: (on: boolean) => void): HTMLElement {
  const grip = h("div", { class: "s-grip", title: t("끌어서 높이 조절 · 두 번 눌러 처음 높이로") });
  const saved = Number(stored(STAGE_HEIGHT_KEY));
  if (saved > 0) stage.style.setProperty("--stage-h", `${saved}px`);
  let drag: { y: number; height: number; moved: boolean } | null = null;
  let next = 0;
  let frame = 0;
  grip.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    drag = { y: e.clientY, height: stage.getBoundingClientRect().height, moved: false };
    stage.classList.add("resizing");
  });
  grip.addEventListener("pointermove", (e) => {
    if (!drag) return;
    // 끝까지 늘여 둔 채로 끌면 그 높이에서 이어 끈다 — 늘이기는 풀리고 끈 높이가 새 높이가 된다.
    if (!drag.moved && stage.classList.contains("tall")) {
      stage.style.setProperty("--stage-h", `${Math.round(drag.height)}px`);
      setStageTall(false);
    }
    drag.moved = true;
    // 무대는 아래에 붙어 있으니 위로 끈 만큼 높아진다.
    next = Math.round(drag.height + drag.y - e.clientY);
    // perf-ok: 무대 높이를 끄는 동안만, 포인터 움직임을 한 장으로 모은다
    frame ||= requestAnimationFrame(() => {
      frame = 0;
      stage.style.setProperty("--stage-h", `${next}px`);
    });
  });
  const end = (): void => {
    if (!drag) return;
    const moved = drag.moved;
    drag = null;
    if (frame) {
      cancelAnimationFrame(frame);
      frame = 0;
      stage.style.setProperty("--stage-h", `${next}px`);
    }
    stage.classList.remove("resizing");
    if (!moved) return;
    // 한계에 걸려 실제로 그려진 높이를 적어 둔다 — 끈 거리가 아니라.
    // perf-ok: 끌기를 놓은 뒤 한 번 잰다
    requestAnimationFrame(() => {
      const height = Math.round(stage.getBoundingClientRect().height);
      stage.style.setProperty("--stage-h", `${height}px`);
      store(STAGE_HEIGHT_KEY, String(height));
    });
  };
  grip.addEventListener("pointerup", end);
  grip.addEventListener("pointercancel", end);
  grip.addEventListener("lostpointercapture", end);
  grip.addEventListener("dblclick", () => {
    stage.style.removeProperty("--stage-h");
    store(STAGE_HEIGHT_KEY, null);
    setStageTall(false);
  });
  return grip;
}
