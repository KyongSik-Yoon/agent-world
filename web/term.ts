// 터미널 미러: herdr 가 읽어 준 화면(SGR 색상 코드가 섞인 글)을 그리고, 키 입력을 pane 으로 보낸다.
//
// herdr 는 화면을 "지금 보이는 그대로"의 줄들로 준다 — 커서 이동이 없고 색·굵기 코드만 있다. 그래서
// 터미널 에뮬레이터 없이 줄마다 span 으로 그리면 된다. 표와 테두리가 어긋나지 않도록 한글 같은
// 전각 문자는 2칸, 글꼴에 없을 법한 기호는 1칸 너비의 상자에 넣는다.
import type { ConvertedFileInfo } from "./api.ts";
import { tapOnPress } from "./haptic.ts";
import { type IconName, icon } from "./dom.ts";
import { t } from "./i18n.ts";
import type { Input } from "./term-keymap.ts";
import { TermKeys } from "./term-keys.ts";
import { TermMouse } from "./term-mouse.ts";
import { FLOW_FONT_PX, LINE_EM, MIN_FONT_PX, TermScreen } from "./term-screen.ts";

export { applySgr, displayCols, plainText, rawDisplayCols, splitColumns } from "./term-ansi.ts";
export { InputCaret, markInput } from "./term-caret.ts";
export { loadTermTheme } from "./term-font.ts";
export { type CaretAction, classifyInput, codeToKey, keyToInput } from "./term-keymap.ts";
export { TermKeys } from "./term-keys.ts";
export { bannerRanges, blankColumns, boxForm, dropColumns, type FlowOrigin, type FlowSegment, footerStart, gridRanges, isTable, mapFlowCell, panelLines, panelLinesMapped, shotRanges, splitRightBorder, undropCol, unfoldLine } from "./term-layout.ts";
export { ClickGate, HoverSender, type PointerPress, TermMouse, type TermMouseHost } from "./term-mouse.ts";
export { matchRows, patchLine, renderLine, renderPanel } from "./term-rows.ts";
export { applyScreenShift, sameLineMetrics, type ScreenOptions, type ScreenShiftPayload, TermScreen } from "./term-screen.ts";
export { createStackPaneCaches, findSplitRegion, liftSideBoxes, type SplitRegion, type StackPaneCaches, stackPanes } from "./term-split.ts";

/** 전체 화면에서 글자가 커질 수 있는 한도(px). 80칸짜리 pane 을 넓은 창에 띄워도 구석에 작게 몰리지 않게 한다. */
const MAX_FONT_PX = 17;
/** 휴대폰 세로의 전체 화면은 칸에 맞추지 않고 줄을 접는다 — 304칸 pane 을 10px 로 두면 줄마다 옆으로 네다섯 화면을 밀어야 한다. */
const FLOW_MEDIA = "(max-width: 760px) and (orientation: portrait)";
/**
 * 전체 화면이 pane 의 줄을 창 높이에 맞추려고 줄 높이를 고칠 수 있는 범위. 칸의 가로세로 비율이 창과 어긋나는 만큼을 자간이
 * 아니라 줄 간격으로 받는다 — 폭에 맞춘 글자 크기를 그대로 두고도 줄이 다 들어간다. 302×85 pane 을 2536×1390 창에 8px 칸으로
 * 넣는 데 1.13 이 든다(1.15 로 두었더니 그 창에서 칸이 한 눈금 작아져 양옆이 150px 씩 비었다). 1.1 아래는 글자의 위아래가
 * 이웃 줄에 닿고, 1.3 을 넘기면 줄 사이가 성겨 보인다. 두 칸에 맞춰 키운 한글은 줄 높이를 넘지 않게 스타일시트가 누른다.
 */
const LINE_MIN = 1.1;
const LINE_MAX = 1.3;

const BACK_LINES = 1200;
/** 화면 자판에 없는 키들 — 전체 화면 위쪽에 단추로 둔다(터치 기기에서만 보인다). */
/** 글자 기호(← ⏎ ⌫ ⇧)는 기기의 글꼴마다 굵기와 높이가 달라 선 아이콘으로 그린다. label 은 읽어 주는 이름이 된다. */
/** latch 는 누를 때 보내지 않고 걸어 두었다가 다음 키 하나에 붙이는 조합 키다. */
const SOFT_KEYS: Array<{ label: string; icon?: IconName; caption?: string; keys?: string[]; text?: string; latch?: "ctrl" | "alt" }> = [
  { label: "Esc", keys: ["esc"] },
  { label: "Up", icon: "up", keys: ["up"] },
  { label: "Down", icon: "down", keys: ["down"] },
  { label: "Left", icon: "left", keys: ["left"] },
  { label: "Right", icon: "right", keys: ["right"] },
  { label: "Enter", icon: "enter", keys: ["enter"] },
  { label: "Ctrl", latch: "ctrl" },
  { label: "Alt", latch: "alt" },
  { label: "Tab", keys: ["tab"] },
  { label: "Shift+Tab", icon: "shift", caption: "Tab", keys: ["shift+tab"] },
  { label: "Backspace", icon: "backspace", keys: ["backspace"] },
  { label: "^C", text: "\x03" },
  { label: "^D", text: "\x04" },
  { label: "^R", text: "\x12" },
];

/**
 * 전체 화면 터미널. 화면 전체를 덮고, 열려 있는 동안 키 입력은 모두 pane 으로 간다.
 * 한글은 숨은 입력란으로 조합을 받아 완성된 글자만 보낸다. Shift+Esc 로 닫는다.
 */
export class TermOverlay {
  private readonly root = document.createElement("div");
  private readonly title = document.createElement("b");
  private readonly sub = document.createElement("span");
  private readonly backBtn = document.createElement("button");
  private readonly planBtn = document.createElement("button");
  private readonly screen = new TermScreen({ live: true });
  private readonly keys = new TermKeys(() => this.screen.pane);
  private readonly ime = this.keys.ime;
  private readonly body = document.createElement("div");
  private readonly flowMedia = matchMedia(FLOW_MEDIA);
  private cols = 120;
  /** pane 의 화면 줄 수. 모르면 0 — 그때는 폭에만 맞춘다. */
  private rows = 0;
  private readonly latchBtns: Partial<Record<"ctrl" | "alt", HTMLButtonElement>> = {};
  /** pane 으로 가는 마우스(클릭·올리기·휠)와 넘겨 둔 앱 화면. */
  private readonly mouse: TermMouse = new TermMouse(this.screen, this.keys, {
    size: () => ({ cols: this.cols, rows: this.rows }),
    active: () => !this.root.hidden,
    changed: () => this.syncBack(),
    error: (message) => this.onError?.(message),
  });
  onError: ((message: string) => void) | undefined;
  /** 터미널에 붙여넣은 긴 글이 서버에서 파일로 자동 첨부되었을 때 알린다. */
  onConvertedFile: ((info: ConvertedFileInfo) => void) | undefined;
  /** 보고 있던 pane 이 herdr 에서 사라져 창을 닫을 때 알린다. */
  onGone: ((title: string) => void) | undefined;
  /** 열리고 닫힐 때 알린다 — 열려 있는 동안에는 뒤의 월드가 가려진다. */
  onToggle: ((open: boolean) => void) | undefined;
  /** 머리줄의 플랜 읽기 단추를 눌렀다. */
  onPlan: ((paneId: string) => void) | undefined;

  constructor() {
    this.root.id = "term-overlay";
    this.root.hidden = true;
    const head = document.createElement("header");
    const hint = document.createElement("span");
    hint.className = "hint";
    hint.textContent = t("입력은 그대로 터미널로 갑니다 · Shift+Esc 닫기");
    this.backBtn.type = "button";
    this.backBtn.className = "btn";
    this.backBtn.addEventListener("click", () => this.toggleBack());
    this.planBtn.type = "button";
    this.planBtn.className = "btn plan";
    this.planBtn.hidden = true;
    this.planBtn.title = t("플랜 읽기");
    this.planBtn.setAttribute("aria-label", t("플랜 읽기"));
    this.planBtn.append(icon("file"), Object.assign(document.createElement("span"), { textContent: t("플랜 읽기") }));
    this.planBtn.addEventListener("click", () => this.onPlan?.(this.screen.pane));
    const close = document.createElement("button");
    close.type = "button";
    close.className = "btn icon";
    close.append(icon("close"));
    close.title = t("닫기 (Shift+Esc)");
    close.setAttribute("aria-label", t("닫기 (Shift+Esc)"));
    close.addEventListener("click", () => this.close());
    const names = document.createElement("div");
    names.className = "names";
    names.append(this.title, this.sub);
    head.append(names, hint, this.planBtn, this.backBtn, close);

    const soft = document.createElement("div");
    soft.className = "soft-keys";
    for (const key of SOFT_KEYS) {
      const btn = document.createElement("button");
      btn.type = "button";
      if (key.icon) {
        btn.setAttribute("aria-label", key.label);
        btn.title = key.label;
        btn.append(icon(key.icon));
        if (key.caption) btn.append(Object.assign(document.createElement("span"), { textContent: key.caption }));
      } else btn.textContent = key.label;
      // 단추를 눌러도 입력란의 초점(과 화면 자판)이 그대로 있도록 한다.
      btn.addEventListener("pointerdown", (e) => e.preventDefault());
      tapOnPress(btn);
      const latch = key.latch;
      if (latch) {
        btn.setAttribute("aria-pressed", "false");
        btn.title = t("다음 키에 {key} 붙이기", { key: key.label });
        this.latchBtns[latch] = btn;
        btn.addEventListener("click", () => {
          this.keys.commitComposition();
          this.keys.setHeld(latch, !this.keys.held[latch]);
        });
      } else {
        btn.addEventListener("click", () => {
          this.keys.commitComposition();
          this.keys.flush();
          this.keys.sendHeld(this.softInput(key));
        });
      }
      soft.append(btn);
    }
    const keyboard = document.createElement("button");
    keyboard.type = "button";
    keyboard.append(icon("keyboard"));
    keyboard.setAttribute("aria-label", t("자판 열기"));
    keyboard.title = t("자판 열기");
    keyboard.addEventListener("click", () => this.ime.focus());
    soft.append(keyboard);

    // 터치 기기에서는 이 입력란이 화면 아래에 보인다(조합 중인 글자를 볼 수 있게).
    this.ime.placeholder = t("여기에 치면 터미널로 들어갑니다");
    this.keys.onError = (message) => this.onError?.(message);
    this.keys.onConvertedFile = (info) => this.onConvertedFile?.(info);
    this.keys.onLeave = () => this.close();
    this.keys.onHeld = (which, on) => this.latchBtns[which]?.setAttribute("aria-pressed", String(on));
    this.keys.onCaret = (action) => this.screen.applyCaret(action);
    this.body.className = "body";
    this.body.append(this.screen.el, this.ime);
    this.root.append(head, soft, this.body);
    document.body.append(this.root);

    // 머리줄의 빈 공간을 눌러도 터미널 입력 초점을 잃지 않게 한다.
    head.addEventListener("pointerdown", (e) => {
      if (e.target instanceof Element && e.target.closest("button")) return;
      e.preventDefault();
      this.ime.focus();
    });
    this.body.addEventListener("mouseup", () => {
      // 모바일 탭으로 터미널 버튼을 눌렀으면 가상 자판을 강제로 띄우지 않는다.
      if (this.mouse.takeTouchClick()) return;
      // 글을 긁어 복사하는 중이면 초점을 빼앗지 않는다.
      if (!window.getSelection()?.toString()) this.ime.focus({ preventScroll: true });
    });
    // 전체 화면이 열린 동안 초점이 ime 밖(문서 본문·머리줄 등)으로 흘러도 키와 단축키가 증발하지 않게 되받아 준다.
    window.addEventListener("keydown", (e) => {
      if (this.root.hidden || document.querySelector("dialog[open]")) return;
      if (e.target === this.ime) return;
      if (e.target instanceof HTMLElement && e.target.matches("input, textarea, select, [contenteditable]")) return;
      if (e.key === "Escape" && e.shiftKey) {
        e.preventDefault();
        this.close();
        return;
      }
      if (e.target instanceof HTMLElement && e.target.closest("#term-overlay header button") && (e.key === "Enter" || e.key === " ")) return;
      this.ime.focus();
      this.keys.handleKey(e, true);
    });
    window.addEventListener("focus", () => {
      if (!this.root.hidden && !document.querySelector("dialog[open]")) this.ime.focus();
    });
    this.screen.onGone = () => {
      // 치고 있던 창이 말없이 사라지면 고장으로 보인다 — 왜 닫혔는지 알린다.
      this.onGone?.(this.title.textContent ?? "");
      this.close();
    };
    // 탭을 보고 있지 않은 동안에는 읽지 않는다 — 열어 둔 채 잊어도 herdr 를 계속 읽지 않게.
    document.addEventListener("visibilitychange", () => {
      if (this.root.hidden) return;
      if (document.visibilityState === "hidden") this.screen.stop();
      else this.screen.start(this.screen.pane, this.screen.scrollback);
    });
    new ResizeObserver(() => this.fit()).observe(this.body);
    this.flowMedia.addEventListener("change", () => this.fit());
  }

  get isOpen(): boolean {
    return !this.root.hidden;
  }

  /** 보고 있는 pane. */
  get pane(): string {
    return this.screen.pane;
  }

  /** 이 pane 이 플랜 승인을 기다리는지 — 그동안 머리줄에 플랜 읽기 단추를 둔다. */
  setPlan(on: boolean): void {
    this.planBtn.hidden = !on;
  }

  /** 입력을 다시 터미널로 돌린다(위에 떴던 창이 닫힌 뒤). */
  focus(): void {
    if (!this.root.hidden) this.ime.focus();
  }

  open(paneId: string, title: string, sub: string, cols: number | undefined, rows: number | undefined): void {
    // 연 채로 다른 pane 으로 옮기면 앞 pane 에서 넘겨 둔 화면을 먼저 돌린다 — 횟수를 지우면 아무도 돌리지 않는다.
    if (!this.root.hidden && this.screen.pane !== paneId) this.leave();
    this.cols = cols && cols > 20 ? cols : 120;
    this.rows = rows && rows > 2 ? rows : 0;
    this.title.textContent = title;
    this.sub.textContent = sub;
    this.root.hidden = false;
    this.screen.start(paneId, 0);
    this.mouse.attach(paneId);
    this.syncBack();
    this.fit();
    this.ime.focus();
    this.onToggle?.(true);
  }

  /** 보고 있는 pane 의 크기가 바뀌었다. */
  resize(cols: number | undefined, rows: number | undefined): void {
    const nextCols = cols && cols > 20 ? cols : this.cols;
    const nextRows = rows && rows > 2 ? rows : this.rows;
    if (nextCols === this.cols && nextRows === this.rows) return;
    this.cols = nextCols;
    this.rows = nextRows;
    this.fit();
  }

  close(): void {
    if (this.root.hidden) return;
    this.keys.release();
    this.leave();
    this.root.hidden = true;
    this.screen.clear();
    this.onToggle?.(false);
  }

  /** 이 화면이 넘겨 둔 앱 화면은 지금 화면으로 돌려 두고 떠난다 — PC 에서 보는 화면도 같은 pane 이다. */
  private leave(): void {
    this.mouse.leave();
  }

  /**
   * 페이지가 닫히거나 가려진다(새로고침, 탭 닫기, 휴대폰에서 앱을 내리거나 화면을 끔). 휴대폰은 앱을 내릴 때 창을 닫지 않으므로
   * 여기서 돌려 두지 않으면 넘긴 화면이 그대로 남는다 — agy 는 스스로 내려오지 않아 PC 의 pane 화면까지 그 장면에 멈춘다.
   * 곧 멈출 페이지라 줄 서서 기다리지 않고, 닫히는 중에도 가는 요청으로 바로 보낸다. 이 화면이 넘긴 것만 돌린다.
   */
  pageHide(): void {
    if (!this.root.hidden) this.mouse.pageHide();
  }

  private toggleBack(): void {
    if (this.mouse.away) this.mouse.unpage();
    else if (this.mouse.pages) {
      this.mouse.page(1);
      this.screen.toTop();
    } else this.screen.start(this.screen.pane, this.screen.scrollback > 0 ? 0 : BACK_LINES);
    this.syncBack();
    this.ime.focus();
  }

  private syncBack(): void {
    const on = this.screen.scrollback > 0 || this.mouse.away;
    this.backBtn.textContent = on ? t("지금 화면으로") : t("지난 출력 보기");
    this.screen.el.classList.toggle("back", on);
  }

  /** 화면의 칸 수가 창 너비에 들어가도록 글자 크기를 맞춘다. */
  private fit(): void {
    if (this.root.hidden) return;
    const flow = this.flowMedia.matches;
    // 접어 보일 때는 입력창 아래의 상태줄도 미리보기처럼 접지 않고 폭에 맞춘다.
    this.screen.fitFooter = flow;
    this.screen.flow = flow;
    const width = this.body.clientWidth - 28;
    // pane 화면 전체(칸과 줄 모두)가 창에 들어가게 맞춘다 — 폭에만 맞추면 줄이 많은 pane 은 창보다 길어, 열자마자 위아래로
    // 밀어야 첫 줄과 상태줄을 본다. 글자 크기는 폭에 맞추고, 줄은 줄 높이를 조금 고쳐(LINE_MIN–LINE_MAX) 높이에 맞춘다.
    // 가장 낮은 줄 높이로도 넘칠 때만 글자를 줄인다. 위아래 여백(12px × 2)은 스타일시트의 #term-overlay .term 과 같다.
    // 화면 요소의 높이를 쓴다 — 터치 기기에서는 그 밑에 입력란이 함께 선다.
    const height = this.screen.el.clientHeight - 24;
    const byRows = this.rows > 0 && height > 0 ? height / (this.rows * LINE_MIN) : Infinity;
    // 칸을 다 넣으려다 글자가 깨알이 되느니, 읽을 만한 크기로 두고 가로로 민다.
    // 칸 수가 적은 pane 은 글자를 조금 키우고(읽기 좋은 데까지만), 그래도 남는 폭은 양옆에 고르게 둔다(스타일시트).
    // 그렇게 고른 크기에서 칸이 기기 픽셀의 정수배가 되도록 조금 줄인다(setFont) — 세로선이 줄마다·칸마다 같은 자리에 그어진다.
    if (flow) this.screen.setFont(FLOW_FONT_PX, false);
    else this.screen.setFont(Math.max(MIN_FONT_PX, Math.min(MAX_FONT_PX, width / (this.cols * 0.6), byRows)), true, MIN_FONT_PX);
    const style = this.screen.el.style;
    style.setProperty("--cols", String(this.cols));
    // 줄 높이: 줄이 창 높이를 채우는 값. 기기 픽셀에 맞춰 내림하지 않는다 — 줄마다 한 눈금까지 버려 하한에 먼저 걸리고,
    // 블록 글자는 이웃 줄과 0.5px 겹쳐 그려 소수점 경계에도 틈이 없다. 범위 안에서 다 들어가지 않으면(하한 글자 크기에서도 넘치는 작은 창) 본래 줄 높이로 두고 밀어 본다.
    const size = parseFloat(style.fontSize);
    let line = LINE_EM;
    if (!flow && this.rows > 0 && size > 0 && height > 0) {
      const fill = height / this.rows / size;
      if (fill >= LINE_MIN - 0.002) line = Math.min(LINE_MAX, fill);
    }
    this.screen.setLine(line);
    if (line === LINE_EM) style.removeProperty("--term-line");
    else style.setProperty("--term-line", String(Math.floor(line * 1e4) / 1e4));
    // 그러고도 남는 높이는 위아래에 나눠, 남는 폭을 양옆에 두는 것처럼 화면을 가운데 둔다.
    const spare = !flow && this.rows > 0 && size > 0 ? height - this.rows * size * line : 0;
    if (spare > 1) style.setProperty("--pad-y", `${12 + Math.floor(spare / 2)}px`);
    else style.removeProperty("--pad-y");
    // 글자 크기가 바뀌면 화면 높이도 바뀐다 — 아래에 붙어 있었으면 다시 붙인다.
    this.screen.restoreScroll();
  }

  /** 키 줄 단추 하나를 보낼 입력으로. 걸어 둔 조합 키가 있으면 붙인다. */
  private softInput(key: (typeof SOFT_KEYS)[number]): Input | null {
    const { ctrl, alt } = this.keys.held;
    if (key.keys) return { keys: key.keys.map((k) => `${ctrl ? "ctrl+" : ""}${alt ? "alt+" : ""}${k}`) };
    // ^C 같은 제어 문자 단추는 이미 Ctrl 이 붙어 있다 — Alt 만 더한다.
    return { text: `${alt ? "\x1b" : ""}${key.text ?? ""}`, raw: true };
  }

}
