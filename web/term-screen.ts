// pane 하나의 화면(TermScreen): 서버의 흐름을 받아, 줄을 가르고(term-layout·term-split) 그려(term-rows) 붙인다. 미리보기·무대·전체 화면이 함께 쓴다.
import { headers } from "./api.ts";
import { rideFrame } from "./beat.ts";
import { t } from "./i18n.ts";
import { withKey } from "./key.ts";
import { SlowOpen } from "./slowterm.ts";
import { applySgr, charCols, displayCols, ESCAPE, plain, plainText, rawDisplayCols, splitColumns, type Style, styleKey, tailStyle, trimTrailing } from "./term-ansi.ts";
import { inputBox, type InputBox, InputCaret } from "./term-caret.ts";
import { colBeforeNode, holdSelection, resolveTextHit, syncChildren } from "./term-dom.ts";
import { cellChanged, cellFit, type CellFit } from "./term-font.ts";
import { type CaretAction, classifyInput, type Input } from "./term-keymap.ts";
import { artCols, bannerRanges, boxForm, type BoxForm, type FlowOrigin, type FlowSegment, footerStart, FRAME_ROW, FRAME_TRAILED, gridRanges, logoCols, mapFlowCell, openCodeFooterStart, type PanelJoin, panelLinesMapped, type PanelLinesResult, PROMPT_LINE, shotRanges, TABLE_SEP, trailingCardBg, unfoldLine } from "./term-layout.ts";
import { CARD_KEY, MASCOT_KEY, mascotBand, type MascotBand, matchRows, PANEL_KEY, patchLine, renderCardLine, renderLine, renderPanel, type Row, RowCache, rowCols, takeFromPool } from "./term-rows.ts";
import { createStackPaneCaches, findSplitRegion, hasTrailingBg, liftSideBoxes, type StackPaneCaches, stackPanes, startsWithReset } from "./term-split.ts";
import { IMAGE_CELL, openTermShotModal, TermInlineImages } from "./termimages.ts";

export interface ScreenOptions {
  /** 아래에서부터 비지 않은 줄 몇 개만 보여 준다(미리보기). 없으면 화면 전체. */
  tail?: number;
  /** 흐르는 출력을 촘촘히 따라간다(전체 화면). 없으면 조용할 때의 간격으로 읽고, 입력 직후에만 서두른다. */
  live?: boolean;
  /** 장면이 그리는 프레임에 얹어 그린다(beat.ts 의 rideFrame) — 장면 곁에 늘 떠 있는 미리보기가 화면 출력을 따로 늘리지 않게. */
  ride?: boolean;
}

/** 상태줄을 폭에 맞춰 줄일 때의 하한(px). 스타일시트의 .tl.fit 과 같은 값이다. */
const FIT_MIN_PX = 8;
/** 표 묶음의 글자 크기를 정할 때 창 폭에서 뺄 여백(px): 화면 상자의 좌우 여백과 스타일시트의 .tl.fit 이 남기는 24px. */
const GRID_PAD = 48;
/** 손가락·휠로 굴린 뒤 이만큼(ms)은 스크롤을 사용자가 한 것으로 본다(관성으로 구르는 동안). */
const USER_SCROLL_MS = 1000;
/** tail 오프스크린 상단 줄(0..offset-1) 파싱 캐시 항목. */
interface OffscreenRow {
  raw: string;
  reflow: boolean;
  startKey: string;
  key: string;
  line: string;
  text: string;
  end: Style;
}

/** 패치된 한 줄이 줄바꿈·높이 변화를 일으킬 수 없는지 보수적으로 판정한다. */
export function sameLineMetrics(
  prevText: string,
  nextText: string,
  prevCls: string,
  nextCls: string,
  prevCols: number,
  nextCols: number,
  maxLineCols: number,
): boolean {
  if (prevCls !== nextCls) return false;
  if (prevText === nextText) return true;
  if (prevCols !== nextCols) return false;
  if (/\b(?:rule|bar)\b/.test(nextCls)) return true;
  if (maxLineCols > 0 && nextCols <= maxLineCols) return true;
  if (prevText.length !== nextText.length) return false;
  for (let i = 0; i < prevText.length; i += 1) {
    const a = prevText.charCodeAt(i);
    const b = nextText.charCodeAt(i);
    if (a === b) continue;
    if ((a >= 0xd800 && a <= 0xdfff) || (b >= 0xd800 && b <= 0xdfff)) return false;
    const aSpace = a === 32 || a === 9 || a === 0xa0;
    const bSpace = b === 32 || b === 9 || b === 0xa0;
    if (aSpace !== bSpace) return false;
    if (charCols(prevText[i]!, 0) !== charCols(nextText[i]!, 0)) return false;
  }
  return true;
}

/** 한 번 그리는 데 이 시간(ms) 이하로 들었으면 강제 휴식 없이 다음 rAF 에 곧바로 그린다(60Hz 스크롤 끊김 방지). */
const DRAW_BUDGET_MS = 14;
/** 예산을 넘긴 무거운 그리기 뒤에는 초과 시간의 이만큼을 쉰다. 쉬지 않고 흐르는 큰 화면이 메인 스레드를 독점하지 않게 한다. */
const DRAW_REST = 4;
/** 아무리 무거워도 이보다 오래 쉬지는 않는다 — 초당 네 번은 그린다. */
const DRAW_REST_MAX_MS = 250;
/**
 * 전체 화면에서 글자가 작아질 수 있는 한도(px). 칸을 다 넣으려고 이보다 줄이면 배율 1 화면에서 읽을 수 없다(304칸 pane 을
 * 1440 폭에 넣으면 7.5px). 그보다 넓은 화면은 이 크기로 두고 가로로 민다. 창 폭이나 기기와 상관없이 같다.
 */
export const MIN_FONT_PX = 10;
/**
 * 줄을 접을 때의 글자 크기(px). 작게 보기와 같은 하한으로 둔다 — 12px 은 360px 폭에서 한 줄이 46칸이고 한글을 두 칸에
 * 맞춰 키우면 더 커 보여, 사용자가 크다며 10px 을 골랐다.
 */
export const FLOW_FONT_PX = MIN_FONT_PX;
/** 줄 높이(글자 크기의 배수). 스타일시트의 .term 의 --term-line 과 같다. */
export const LINE_EM = 1.22;
/** SSE `"shift"` 증분 이벤트의 페이로드. */
export interface ScreenShiftPayload {
  drop: number;
  keep: number;
  tail: readonly string[];
}

/**
 * SSE `"shift"` 증분 패치를 기존 화면 줄 배열과 줄별 표시 칸 캐시에 적용한다.
 * 범위가 어긋나면 null 을 돌려 호출자가 안전하게 무시할 수 있게 한다.
 */
export function applyScreenShift(
  raw: readonly string[],
  rawLineCols: readonly number[],
  payload: ScreenShiftPayload,
): { raw: string[]; rawLineCols: number[] } | null {
  const { drop, keep, tail } = payload;
  if (
    !Number.isInteger(drop) ||
    !Number.isInteger(keep) ||
    !Array.isArray(tail) ||
    drop < 0 ||
    keep < 0 ||
    drop + keep > raw.length
  ) {
    return null;
  }
  const next = raw.slice(drop, drop + keep);
  const nextCols = new Array<number>(keep + tail.length);
  for (let i = 0; i < keep; i += 1) nextCols[i] = rawLineCols[drop + i] ?? -1;
  for (let i = 0; i < tail.length; i += 1) {
    next.push(tail[i]!);
    nextCols[keep + i] = -1;
  }
  return { raw: next, rawLineCols: nextCols };
}

/**
 * flow/tail dirtyLines 빠른 경로에서 구조(표·상자·배너·규칙선·사이드바·입력창·상태줄·이미지·커서)를
 * 새로 만들거나 깰 수 있는 기호가 하나라도 포함됐는지 판정한다(보수적 — 의심스러우면 전체 경로로 폴백).
 */
const FAST_STRUCT_CHAR = /[\u2500-\u259F\u{1FB00}-\u{1FBFF}\uE0B0-\uE0D7\u23F5\u23F8\u{10EEEE}\uFDD0|]/u;

/** 한 줄의 끝 SGR 스타일과 줄 도중 배경색(bg) 사용 여부를 한 번에 계산한다. */
function fastLineEndAndBg(start: Style, full: string): { end: Style; hasBg: boolean } {
  let s = start;
  let hasBg = s.bg !== undefined;
  if (full.includes("\x1b")) {
    for (const m of full.matchAll(ESCAPE)) {
      if (m[2] !== "m") continue;
      s = applySgr(s, (m[1] || "0").split(/[;:]/).map((x) => Number(x) || 0));
      if (s.bg !== undefined) hasBg = true;
    }
  }
  return { end: s, hasBg };
}

/**
 * flow/tail 경로에서 직전 전체 렌더의 구조 스냅샷.
 * 분할·상자·표·배너·그림이 없는 단순 본문 구조일 때만 유지하며,
 * `"lines"` 증분에서 일반 본문 줄만 바뀐 경우 전체 구조 스캔·syncChildren 을 생략한다.
 */
interface FlowFastState {
  paneId: string;
  reflow: boolean;
  fitFooter: boolean;
  mapTail: boolean;
  tail: number | undefined;
  rawLen: number;
  offset: number;
  end: number;
  bodyLimit: number;
  /** 상태줄 펼침 전의 보이는 줄 배열(원문 offset..end-1 과 1:1 대응). */
  baseRows: Row[];
  /** 실제 this.el 에 붙어 있는 자식 노드 수. */
  renderedCount: number;
}

/** 흐름이 끊긴 채 이만큼 지나도 새 화면이 없으면 끊겼다고 알린다. 잠깐 끊겼다 붙는 것까지 알리면 화면이 깜빡인다. */
const LOST_NOTICE_MS = 1000;

/** pane 하나의 화면을 받아 그리는 요소. start 하면 서버의 흐름에 붙고, stop 하면 끊는다. */
export class TermScreen {
  readonly el = document.createElement("div");
  private source: EventSource | undefined;
  private paneId = "";
  private back = 0;
  /** 화면을 보고 있어야 하는 상태인지 — 끊겼을 때 다시 붙을지 정한다. */
  private wanted = false;
  onGone: (() => void) | undefined;
  /** 미리보기에서 입력창 아래의 상태줄·안내줄을 접지 않고 한 줄씩 보여 준다. */
  fitFooter = false;
  /** 칸에 맞춰 그리지 않고 창 폭에서 줄을 접는다. 미리보기는 늘, 전체 화면은 휴대폰 세로에서. */
  private flowing = false;
  /** 받아 둔 화면의 줄들(SGR 포함). 서버는 처음에 통째로, 그 뒤로는 달라진 줄만 보낸다. */
  private raw: string[] | undefined;
  private rows: Row[] = [];
  /** reline·mascot 이 만든 파생 줄(표·상자·펼친 상태줄). 본문 prevRows 와 섞어 patchLine 대상이 되지 않게 따로 둔다. */
  private extraRows: Row[] = [];
  /** 전체 화면에서 스크롤로 화면 밖으로 밀려난 Row 를 보관하는 LRU 캐시(왕복 스크롤 시 DOM 재생성 방지). */
  private readonly rowCache = new RowCache();
  private frame = 0;
  /** 장면의 프레임에 얹어 둔 그리기를 무르는 함수. */
  private unride: (() => void) | undefined;
  /** 이 시각까지는 다시 그리지 않는다. */
  private restUntil = 0;
  private restTimer: ReturnType<typeof setTimeout> | undefined;
  /** 끊긴 흐름을 알리려고 기다리는 중. */
  private lostTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * 미리보기가 맨 아래에 붙어 있는지와, 떨어져 있다면 어디까지 올려 두었는지. 사용자가 위로 올려 읽는 동안에는 새 화면이
   * 와도 끌어내리지 않는다. 요소가 문서에서 빠졌다 다시 붙으면(상세창이 본문을 새로 지을 때) 브라우저가 스크롤을 0 으로
   * 되돌리므로, 붙어 있는 동안의 값을 따로 들고 있다가 restoreScroll 로 되살린다.
   */
  private pinned = true;
  private savedTop = 0;
  /** 세로 스크롤 여유가 있는지(ResizeObserver·줄 수 변경 시 갱신해 매 프레임 scrollHeight 강제 리플로우를 피한다). */
  private overflowY = false;
  /** 이 pane 을 이 폭에서 그리는 동안 본 가장 넓은 상태줄의 칸 수(unfoldFooter). */
  private footerSeen = { pane: "", width: 0, cols: 0, cut: 0 };
  /** 상태줄 묶음(mascot). 처음 묶을 때 만든다. */
  private band: MascotBand | undefined;
  /** 지난 그리기의 상자 묶음 결과(묶음 줄들의 key → 결과). 이번에 쓴 것만 남긴다. */
  private boxForms = new Map<string, BoxForm>();
  /** stackPanes / stackBgSidebar 의 인스턴스별 줄 분석 캐시. */
  private readonly stackCaches: StackPaneCaches = createStackPaneCaches();
  /** tail 오프스크린 상단 줄(0..offset-1) 파싱 캐시. */
  private offscreenRows: OffscreenRow[] = [];
  /** 전체 화면이 정해 준 글자 크기(px)와 칸을 기기 픽셀에 맞출지. 없으면 스타일시트의 크기를 쓴다. */
  private font: { px: number; snap: boolean; min: number } | undefined;
  /** cellFit 이 맞춘 1칸 폭(px)과 현재 줄 높이 배수 — 휠 좌표·줄 수 계산에서 getComputedStyle 호출을 피한다. */
  private cellPx = 0;
  private fontPx = 0;
  private lineEm = LINE_EM;
  /** ResizeObserver 가 기록한 최신 폭(px) — draw 도중 clientWidth 로 강제 리플로우를 유발하지 않게. */
  private lastWidth = 0;
  /** 여백을 뺀 안쪽 폭(px). 여백은 자리마다 다르다(미리보기 12px, 휴대폰 전체 화면 14px). */
  private innerWidth = 0;
  /** 지금 그림에 표 묶음(.grid)이 있다 — 폭이 바뀌면 그 글자 크기와 칸 눈금을 다시 맞춘다. */
  private gridded = false;
  /** 최근 그린 원문 줄 수·최대 칸 수 — cols/rows 메타데이터가 비어 있거나 지연돼도 클릭 좌표 경계를 놓치지 않게 한다. */
  private rawRows = 0;
  private rawCols = 0;
  /** 원문 줄별 표시 칸 수와 그 최댓값 캐시 — hitFlowCell 이 호출될 때마다 전체 원문의 ANSI 를 벗기고 다시 세지 않는다. */
  private rawLineCols: number[] = [];
  private rawMaxCols = -1;
  /** 직전 그리기 이후 `"lines"` 이벤트로 바뀐 원문 줄 인덱스 집합. undefined 면 전체 재판정. */
  private dirtyLines: Set<number> | undefined = undefined;
  /** 마지막으로 this.el 에 syncChildren 한 자식 노드 목록 — 다음 그리기에서 순서·참조가 같으면 syncChildren 을 건너뛴다. */
  private domNodes: Node[] = [];
  /** 단순 구조 flow/tail 화면의 직전 스냅샷(dirtyLines 제자리 패치 빠른 경로용). */
  private flowFast: FlowFastState | undefined;
  /** 전체 화면 줄 접기(flow) 화면에서 각 자식 .tl 의 원본 터미널 행·열 역매핑(미리보기에서는 비워 둔다). */
  private flowOrigins: FlowOrigin[] | undefined;
  /** 아랫줄만 남긴 미리보기에서도 원본 칸 역매핑을 만든다(cellMap). */
  private mapTail = false;
  /** ResizeObserver 가 기록한 안쪽 높이(px)와 마지막으로 그린 tail 줄 수 — 무대를 높게 늘렸을 때 위쪽이 비지 않게. */
  private lastHeight = 0;
  private lastTail: number | undefined;
  /** 칸 지킴 모드에서 감지된 좌우 분할 상태(desk-look·플랜 옆 창). 좌·우 DOM 풀을 따로 두어 한쪽 스크롤 시 반대쪽을 건드리지 않는다. */
  private splitHint = 0;
  private splitView:
    | {
        node: HTMLDivElement;
        left: HTMLDivElement;
        right: HTMLDivElement;
        leftRows: Row[];
        rightRows: Row[];
        col: number;
      }
    | undefined;
  /** 칸 눈금을 아직 맞추지 않았다 — 문서에 붙은 뒤 첫 그리기에서 맞춘다. */
  private untuned = true;
  /** 첫 화면을 기다리는 중 — 그려지거나 그만두면 비운다. */
  private opening: SlowOpen | undefined;
  /** 입력창 커서 위치(좌우 오프셋·화면에 안 보이는 끝 공백) 추적기. */
  private readonly caret = new InputCaret();
  /** 터미널 인라인 이미지(Kitty 자리표시자 → 세션 로그 원본 이미지 오버레이) 관리자. */
  private readonly images = new TermInlineImages();

  constructor(private readonly options: ScreenOptions = {}) {
    this.el.className = "term";
    this.el.addEventListener("click", (e) => {
      const clip = (e.target as Element | null)?.closest?.(".term-shot-clip") as HTMLElement | null;
      if (!clip) return;
      if (window.getSelection()?.toString()) return;
      e.stopPropagation();
      const url = clip.dataset.shotUrl;
      const num = Number(clip.dataset.shotNum);
      if (url) openTermShotModal(url, Number.isFinite(num) && num > 0 ? num : undefined);
    });
    this.lastTail = options.tail;
    this.flow = options.tail !== undefined;
    // 폭이 바뀌면 상태줄을 줄여 넣을지 펴서 접을지 다시 정한다(상세창 폭을 끌어 바꿀 때).
    // 높이가 크게 늘어나면(무대 높이 조절) 아랫줄 수(tailLimit)도 계단식으로 넓혀 위쪽이 비지 않게 한다.
    new ResizeObserver((entries) => {
      const h = entries[0]?.contentRect.height ?? 0;
      if (h > 0) this.lastHeight = h;
      this.overflowY = this.el.scrollHeight > this.el.clientHeight + 1;
      // 높이만 바뀌어도(화면 자판·무대 높이 조절) 붙어 있던 화면은 다시 맨 아래로.
      if (this.pinned && this.el.isConnected && this.overflowY) this.el.scrollTop = this.el.scrollHeight;
      const w = this.el.clientWidth;
      const widthChanged = w !== this.lastWidth;
      if (widthChanged) this.lastWidth = w;
      this.innerWidth = entries[0]?.contentRect.width ?? 0;
      const tailChanged = this.options.tail !== undefined && this.tailLimit() !== this.lastTail;
      if ((widthChanged && this.flowing && (this.fitFooter || this.gridded)) || (tailChanged && this.raw !== undefined)) {
        this.dirtyLines = undefined;
        this.redraw();
      }
    }).observe(this.el);
    this.el.textContent = t("화면을 읽는 중…");
    cellChanged.addEventListener("change", () => {
      this.tune();
      // 표 줄은 제 눈금을 따로 걸고 있다 — 다시 그려 새 눈금으로 바꾼다(남은 줄과 새 줄의 눈금이 섞이지 않게).
      if (this.gridded && this.raw !== undefined) {
        this.dirtyLines = undefined;
        this.redraw();
      }
    });
    // 아래에 붙이기를 멈추는 것은 사용자가 직접 올렸을 때뿐이다. 브라우저도 스스로 스크롤 이벤트를 낸다(화면 자판이
    // 열리고 닫힐 때, 위쪽 줄 높이가 바뀌어 보던 자리를 지킬 때) — 그것까지 "올려 읽는 중"으로 알면 휴대폰에서 상태줄이
    // 입력칸 밑에 숨은 채 남았다.
    let touching = false;
    let touchedAt = -Infinity;
    const touched = () => {
      touchedAt = performance.now();
    };
    const opts = { passive: true };
    for (const type of ["wheel", "pointerdown", "touchmove"] as const) this.el.addEventListener(type, touched, opts);
    this.el.addEventListener("touchstart", () => {
      touching = true;
      touched();
    }, opts);
    for (const type of ["touchend", "touchcancel"] as const) this.el.addEventListener(type, () => {
      touching = false;
      touched();
    }, opts);
    this.el.addEventListener(
      "scroll",
      () => {
        if (!this.el.isConnected) return;
        this.overflowY = this.el.scrollHeight > this.el.clientHeight + 1;
        this.savedTop = this.el.scrollTop;
        if (this.el.scrollHeight - this.el.scrollTop - this.el.clientHeight < 40) this.pinned = true;
        // 손을 뗀 뒤에도 관성으로 한동안 구른다.
        else if (touching || performance.now() - touchedAt < USER_SCROLL_MS) this.pinned = false;
        else if (this.pinned) this.el.scrollTop = this.el.scrollHeight;
      },
      opts,
    );
  }

  get flow(): boolean {
    return this.flowing;
  }

  /** 접기를 켜고 끈다. 접을 때만 붙는 표시(가로줄 자르기)가 있어, 그려 둔 줄을 다시 쓰지 않고 새로 그린다. */
  set flow(on: boolean) {
    if (on === this.flowing) return;
    this.flowing = on;
    this.el.classList.toggle("flow", on);
    if (!on) {
      this.gridded = false;
      this.el.classList.remove("has-grid");
    }
    this.rows = [];
    this.extraRows = [];
    this.rowCache.clear();
    this.domNodes = [];
    this.flowFast = undefined;
    this.dirtyLines = undefined;
    this.flowOrigins = undefined;
    this.splitView = undefined;
    this.splitHint = 0;
    this.redraw();
  }

  /** 글자 크기를 정한다(전체 화면). snap 이면 칸이 기기 픽셀의 정수배가 되게 조금 고친다 — min 아래로는 내리지 않는다. */
  setFont(px: number, snap: boolean, min = 0): void {
    this.font = { px, snap, min };
    this.tune();
  }

  /** 전체 화면이 정한 줄 높이 배수(--term-line)를 기록한다. */
  setLine(em: number): void {
    this.lineEm = em > 0 ? em : LINE_EM;
  }

  /** 지금 글자 크기의 칸 눈금을 맞춘다(cellFit). 문서에 붙어 있어야 잴 수 있다. */
  private tune(): void {
    if (!this.el.isConnected) {
      this.untuned = true;
      return;
    }
    this.untuned = false;
    const style = this.el.style;
    const px = this.font?.px ?? (style.removeProperty("font-size"), parseFloat(getComputedStyle(this.el).fontSize));
    const fit = px > 0 ? cellFit(px, this.font?.snap ?? false, this.font?.min) : undefined;
    if (!fit) {
      this.fontPx = this.font?.px ?? (px > 0 ? px : MIN_FONT_PX);
      this.cellPx = 0;
      if (this.font) style.fontSize = `${this.font.px.toFixed(2)}px`;
      style.removeProperty("--cell");
      style.removeProperty("letter-spacing");
      return;
    }
    this.fontPx = fit.size;
    this.cellPx = fit.cell;
    if (this.font) style.fontSize = `${fit.size}px`;
    style.setProperty("--cell", `${fit.cell}px`);
    style.letterSpacing = `${fit.spacing}px`;
  }

  /** 다른 자리로 옮겨 붙어 글자 크기가 달라졌다 — 칸 눈금을 다시 맞추고 아래에 붙인다. */
  refit(): void {
    this.tune();
    this.dirtyLines = undefined;
    this.redraw();
    this.restoreScroll();
  }

  /** 맨 위로 올리고 아래에 붙이기를 푼다 — 앱 화면을 넘겨 새로 드러난 지난 출력부터 보이게. */
  toTop(): void {
    this.pinned = false;
    this.el.scrollTop = 0;
  }

  /** 맨 아래로 내리고 다시 붙인다. */
  toBottom(): void {
    this.pinned = true;
    this.el.scrollTop = this.el.scrollHeight;
  }

  /** 다시 붙은 미리보기의 스크롤을 떼기 전 자리로 돌린다 — 맨 아래에 있었으면 맨 아래로. */
  restoreScroll(): void {
    this.overflowY = this.el.scrollHeight > this.el.clientHeight + 1;
    if (this.overflowY) this.el.scrollTop = this.pinned ? this.el.scrollHeight : this.savedTop;
  }

  get pane(): string {
    return this.paneId;
  }

  /** 지금 글자 크기·줄 간격에서 한 줄의 높이(px). */
  get linePx(): number {
    const px = this.fontPx || parseFloat(getComputedStyle(this.el).fontSize) || MIN_FONT_PX;
    return px * this.lineEm;
  }

  /** 현재 좌우 분할 화면의 구분선 열(0-based, 즉 왼쪽은 1..splitCol, 오른쪽은 splitCol+1..cols). 분할이 아니면 0. */
  get splitCol(): number {
    return this.splitView?.col ?? 0;
  }

  /**
   * 미리보기(아랫줄만 남긴 줄 접기 화면)에서도 누른 자리의 원본 칸을 알 수 있게 한다 — 가운데 무대가 입력을 받는 동안에만 켠다.
   * 늘 켜 두면 종일 떠 있는 미리보기가 갱신마다 쓰지 않을 역매핑을 만든다.
   */
  set cellMap(on: boolean) {
    if (on === this.mapTail) return;
    this.mapTail = on;
    this.flowFast = undefined;
    this.dirtyLines = undefined;
    if (on) this.redraw();
    else if (this.options.tail !== undefined) this.flowOrigins = undefined;
  }

  /** 화면 좌표(clientX, clientY)를 SGR 마우스 1-based 셀 좌표(col, row)로 바꾼다(휠용 — 여백은 끝 셀로 붙임). */
  cellAt(clientX: number, clientY: number, cols: number, rows: number, target?: EventTarget | null): { col: number; row: number } {
    const maxCols = Math.max(1, cols);
    const maxRows = Math.max(1, rows || 10);
    const fallback = { col: Math.max(1, Math.floor(maxCols / 2)), row: Math.max(1, Math.floor(maxRows / 2)) };
    // 줄을 접은 미리보기(무대)는 쌓아 올린 옆 창을 굴릴 수 있게 가리킨 글자의 원본 칸을 쓴다. 글이 없는 자리면 가운데로.
    if (this.mapTail && this.flowing) return this.hitFlowCell(clientX, clientY, cols, rows, target) ?? fallback;
    const hit = this.rawCellAt(clientX, clientY, maxCols);
    if (!hit) return fallback;
    return {
      col: Math.max(1, Math.min(maxCols, hit.col)),
      row: Math.max(1, Math.min(maxRows, hit.row)),
    };
  }

  /** 화면 좌표(clientX, clientY)가 실제 터미널 칸 안쪽일 때만 1-based 셀 좌표를 돌려준다(클릭용 — 바깥 여백은 null). */
  hitCell(clientX: number, clientY: number, cols: number, rows: number, target?: EventTarget | null): { col: number; row: number } | null {
    if (this.flowing) return this.hitFlowCell(clientX, clientY, cols, rows, target);
    const maxCols = Math.max(1, cols, this.rawCols);
    const maxRows = Math.max(1, rows || this.rawRows || 10);
    const hit = this.rawCellAt(clientX, clientY, maxCols);
    if (!hit || hit.col < 1 || hit.col > maxCols || hit.row < 1 || hit.row > maxRows) return null;
    return hit;
  }

  /** 원문 줄들의 최대 표시 칸 수(줄별 캐시, 바뀐 줄만 다시 계산). */
  private maxRawCols(): number {
    if (this.rawMaxCols >= 0) return Math.max(this.rawCols, this.rawMaxCols);
    const raw = this.raw;
    if (!raw) return this.rawCols;
    let max = 0;
    const cols = this.rawLineCols;
    if (cols.length !== raw.length) cols.length = raw.length;
    for (let i = 0; i < raw.length; i += 1) {
      let w = cols[i];
      if (w === undefined || w < 0) cols[i] = w = displayCols(plain(raw[i]!));
      if (w > max) max = w;
    }
    this.rawMaxCols = max;
    return Math.max(this.rawCols, max);
  }

  /** 줄 접기(flow) 화면(휴대폰 세로 전체 화면·가운데 무대)에서 가리킨 글자의 원본 터미널 1-based 셀 좌표를 구한다. */
  private hitFlowCell(clientX: number, clientY: number, cols: number, rows: number, target?: EventTarget | null): { col: number; row: number } | null {
    const origins = this.flowOrigins;
    if (!origins || origins.length === 0) return null;
    // 동기 입력 이벤트가 넘겨준 target 이 안쪽 요소면 그대로 써 문서 전체 elementFromPoint 히트테스트를 건너뛴다.
    const hitEl =
      target instanceof Element && target !== this.el && target.isConnected && this.el.contains(target)
        ? target
        : document.elementFromPoint(clientX, clientY);
    if (!hitEl || !this.el.contains(hitEl) || hitEl.closest(".edge") || hitEl.closest(".mascot")) return null;
    let rowEl: Element | null = hitEl;
    while (rowEl && rowEl.parentElement !== this.el) rowEl = rowEl.parentElement;
    if (!rowEl) return null;
    const rowIdx = Array.prototype.indexOf.call(this.el.children, rowEl);
    const origin = origins[rowIdx];
    if (!origin || origin.row <= 0) return null;

    let scopeEl = rowEl as HTMLElement;
    let trailed = false;
    if (rowEl.classList.contains("trailed")) {
      if (rowEl.firstElementChild?.contains(hitEl)) {
        scopeEl = rowEl.firstElementChild as HTMLElement;
        trailed = true;
      } else if (rowEl.lastElementChild?.contains(hitEl)) {
        scopeEl = rowEl.lastElementChild as HTMLElement;
      } else {
        return null;
      }
    }

    const hit = resolveTextHit(scopeEl, hitEl, clientX, clientY, this.cellPx || (this.fontPx || FLOW_FONT_PX) * 0.6);
    if (!hit) return null;
    if (trailed && hit.extraCols > 0) return null;
    const baseCol = colBeforeNode(scopeEl, hit.node, hit.offset);
    if (baseCol < 0) return null;
    const mapped = mapFlowCell(origin, baseCol + hit.extraCols, trailed);
    if (!mapped) return null;
    const maxCols = Math.max(1, cols, this.maxRawCols());
    const maxRows = Math.max(1, rows || this.rawRows || 10);
    if (mapped.col < 1 || mapped.col > maxCols || mapped.row < 1 || mapped.row > maxRows) return null;
    return mapped;
  }

  private rawCellAt(clientX: number, clientY: number, maxCols: number): { col: number; row: number } | null {
    if (this.flowing) return null;
    const first = this.el.firstElementChild;
    if (!first) return null;
    const rect = first.getBoundingClientRect();
    const cell = this.cellPx > 0 ? this.cellPx : rect.width / maxCols;
    const line = this.linePx;
    if (!(cell > 0 && line > 0)) return null;
    return {
      col: Math.floor((clientX - rect.left) / cell) + 1,
      row: Math.floor((clientY - rect.top) / line) + 1,
    };
  }

  get scrollback(): number {
    return this.back;
  }

  /** back 이 0 이면 지금 보이는 화면, 크면 그만큼의 스크롤백까지 읽는다. */
  start(paneId: string, back = 0): void {
    const same = paneId === this.paneId && back === this.back;
    if (this.source && same) return;
    // 끊겨서 같은 화면에 다시 붙는 것이면 처음 기다리기 시작한 때부터 이어 잰다.
    const opening = same ? this.opening : undefined;
    if (opening) this.opening = undefined;
    // 다시 붙는 동안에는 끊김 알림을 그대로 둔다 — 시도할 때마다 걷었다 띄우면 깜빡인다.
    if (same) this.halt();
    else this.stop();
    this.paneId = paneId;
    this.back = back;
    if (!same) this.resetCaret();
    // 같은 화면에 다시 붙는 것이면, 새 화면이 올 때까지 보던 것을 그대로 둔다.
    if (!same || !this.raw) {
      this.raw = undefined;
      this.rawLineCols = [];
      this.rawMaxCols = -1;
      this.resetMessage(t("화면을 읽는 중…"));
      this.opening = opening ?? new SlowOpen(this.options.live === true);
    }
    // 손가락으로 쓰는 기기(휴대폰·태블릿)는 흐르는 화면을 초당 4번까지만 받고(TERM_CALM_LIVE_MS),
    // 조용한 터미널의 keepalive 간격도 45초로 늘려 무선 라디오 깨어남을 줄인다.
    const coarse = matchMedia("(pointer: coarse)").matches;
    const calm = this.options.live && coarse ? "&calm=1" : "";
    const keepalive = coarse ? "&keepalive=45" : "";
    const source = new EventSource(withKey(`/api/term?pane=${encodeURIComponent(paneId)}&back=${back}${this.options.live ? "&live=1" : ""}${calm}${keepalive}${this.opening ? `&open=${this.opening.id}` : ""}`));
    this.source = source;
    source.addEventListener("open", () => this.opening?.head());
    source.addEventListener("screen", (e) => {
      this.opening?.screen();
      this.fresh();
      this.raw = (JSON.parse((e as MessageEvent<string>).data) as { text: string }).text.split(/\r?\n/);
      this.rawLineCols = [];
      this.rawMaxCols = -1;
      this.dirtyLines = undefined;
      this.redraw();
    });
    source.addEventListener("shift", (e) => {
      this.fresh();
      if (!this.raw) return;
      const shifted = applyScreenShift(
        this.raw,
        this.rawLineCols,
        JSON.parse((e as MessageEvent<string>).data) as ScreenShiftPayload,
      );
      if (!shifted) return;
      this.raw = shifted.raw;
      this.rawLineCols = shifted.rawLineCols;
      this.rawMaxCols = -1;
      this.dirtyLines = undefined;
      this.redraw();
    });
    source.addEventListener("lines", (e) => {
      this.fresh();
      if (!this.raw) return;
      for (const [i, line] of (JSON.parse((e as MessageEvent<string>).data) as { set: Array<[number, string]> }).set) {
        if (i < 0 || i >= this.raw.length) this.dirtyLines = undefined;
        else this.dirtyLines?.add(i);
        this.raw[i] = line;
        this.rawLineCols[i] = -1;
      }
      this.rawMaxCols = -1;
      this.redraw();
    });
    // herdr 가 읽기에 답하지 않으면 서버가 알려 준다. 멈춘 화면을 살아 있는 것처럼 두지 않는다.
    source.addEventListener("stalled", () => {
      this.fresh();
      this.stall(t("herdr 가 답하지 않습니다 — 다시 읽는 중…"));
    });
    source.addEventListener("resumed", () => this.fresh());
    const gone = () => {
      this.stop();
      this.raw = undefined;
      this.resetMessage(t("이 pane 은 닫혔습니다."));
      this.onGone?.();
    };
    source.addEventListener("gone", gone);
    source.onerror = () => {
      this.opening?.error();
      if (this.source === source) this.lostTimer ??= setTimeout(() => this.stall(t("연결이 끊겼습니다 — 다시 잇는 중…")), LOST_NOTICE_MS);
      // 오류 응답을 받은 EventSource 는 다시 붙지 않는다. pane 이 사라진 것인지(404) 서버가 잠깐 꺼진 것인지
      // 가려서, 꺼진 것이면 조금 뒤에 새로 연다.
      if (source.readyState !== EventSource.CLOSED || this.source !== source) return;
      this.source = undefined;
      void fetch(`/api/screen?pane=${encodeURIComponent(paneId)}`, { headers: headers() })
        .then((res) => res.status)
        .catch(() => 0)
        .then((status) => {
          if (this.source !== undefined || this.paneId !== paneId || this.back !== back) return;
          if (status === 404) gone();
          else setTimeout(() => this.source === undefined && this.paneId === paneId && this.back === back && this.wanted && this.start(paneId, back), 2000);
        });
    };
    this.wanted = true;
  }

  /** 멈춘 화면임을 알린다. 안내 글은 CSS 가 data-stalled 에서 읽는다(글을 스타일시트에 두지 않으려고). */
  private stall(text: string): void {
    this.el.dataset.stalled = text;
    this.el.classList.add("stalled");
  }

  /** 서버의 소식이 왔거나 그만 본다 — 멈춤 알림과 그것을 띄우려던 기다림을 걷는다. */
  private fresh(): void {
    clearTimeout(this.lostTimer);
    this.lostTimer = undefined;
    this.el.classList.remove("stalled");
  }

  stop(): void {
    this.fresh();
    this.halt();
  }

  /** 흐름과 그리기를 멈춘다. 멈춤 알림은 건드리지 않는다. */
  private halt(): void {
    this.wanted = false;
    this.opened(false);
    // 다음에 열 때는 최신 줄부터 보여 준다.
    this.pinned = true;
    this.source?.close();
    this.source = undefined;
    if (this.unride) this.unride();
    else cancelAnimationFrame(this.frame);
    this.unride = undefined;
    this.frame = 0;
    clearTimeout(this.restTimer);
    this.restTimer = undefined;
    this.resetCaret();
  }

  /** 첫 화면 기다리기가 끝났다. 오래 걸렸으면 알린다. */
  private opened(drawn: boolean): void {
    this.opening?.end(drawn);
    this.opening = undefined;
  }

  private resetCaret(): void {
    this.caret.reset();
  }

  /** 웹에서 보낸 키 입력에 맞춰 입력창 커서 오프셋·끝 공백을 옮기고, 바뀐 경우에만 다시 그린다. */
  applyCaret(action: CaretAction): void {
    if (this.back > 0) return;
    if (this.caret.apply(action)) {
      this.dirtyLines = undefined;
      this.redraw();
    }
  }

  /** pane 으로 보낸 원시 입력을 해석해 커서 추적에 반영한다. */
  applyInput(input: Input): void {
    const action = classifyInput(input);
    if (action) this.applyCaret(action);
  }

  /** 입력창에 커서 표식을 넣고, 외부(PC 터미널) 변경이 감지되면 오프셋을 끝으로 되돌린다. */
  private decorateInput(lines: readonly string[], prefound?: InputBox | null): readonly string[] {
    return this.caret.decorate(lines, prefound);
  }

  get running(): boolean {
    return this.source !== undefined;
  }

  /** 스트림을 멈추고 그려 둔 터미널 DOM 과 내부 버퍼를 즉시 해제한다(창 닫기·미리보기 숨김용). */
  clear(): void {
    this.stop();
    this.paneId = "";
    this.back = 0;
    this.raw = undefined;
    this.rawLineCols = [];
    this.rawMaxCols = -1;
    this.dirtyLines = undefined;
    this.domNodes = [];
    this.flowFast = undefined;
    this.rows = [];
    this.extraRows = [];
    this.rowCache.clear();
    this.rawRows = 0;
    this.rawCols = 0;
    this.flowOrigins = undefined;
    this.splitView = undefined;
    this.splitHint = 0;
    this.boxForms.clear();
    this.stackCaches.paneLines.clear();
    this.stackCaches.bgPaneLines.clear();
    this.stackCaches.splitMemo = undefined;
    this.offscreenRows = [];
    this.band = undefined;
    this.gridded = false;
    this.el.classList.remove("has-grid");
    this.footerSeen = { pane: "", width: 0, cols: 0, cut: 0 };
    this.savedTop = 0;
    this.images.clearOverlays();
    this.el.replaceChildren();
  }

  private resetMessage(message: string): void {
    this.images.clearOverlays();
    this.rows = [];
    this.extraRows = [];
    this.rowCache.clear();
    this.domNodes = [];
    this.flowFast = undefined;
    this.dirtyLines = undefined;
    this.rawRows = 0;
    this.rawCols = 0;
    this.rawLineCols = [];
    this.rawMaxCols = -1;
    this.flowOrigins = undefined;
    this.splitView = undefined;
    this.splitHint = 0;
    this.boxForms.clear();
    this.stackCaches.paneLines.clear();
    this.stackCaches.bgPaneLines.clear();
    this.stackCaches.splitMemo = undefined;
    this.offscreenRows = [];
    this.band = undefined;
    this.gridded = false;
    this.el.classList.remove("has-grid");
    this.el.textContent = message;
  }

  /**
   * 받아 둔 화면을 다음 프레임에 그린다. 한 프레임 사이에 여러 번 바뀌어도 마지막 것만 그린다.
   *
   * 큰 화면이 통째로 바뀌면 한 번 그리는 데 수십 ms 가 든다(느린 기기나 저전력 상태에서는 더). 그런 화면이 쉬지 않고
   * 흐르면 그리기가 메인 스레드를 다 쓰므로, 프레임 예산(DRAW_BUDGET_MS)을 넘긴 초과분에 대해서만 몇 배만큼 쉬었다가 그린다.
   * 예산 안의 빠른 그리기(글자 입력·스크롤)는 쉬지 않고 60Hz 박자에 맞춰 곧바로 따라온다.
   */
  redraw(): void {
    if (this.frame || this.restTimer !== undefined) return;
    const rest = this.restUntil - performance.now();
    if (rest > 4) {
      this.restTimer = setTimeout(() => {
        this.restTimer = undefined;
        this.redraw();
      }, rest);
      return;
    }
    const draw = (): void => {
      this.frame = 0;
      this.unride = undefined;
      if (!this.raw) return;
      const began = performance.now();
      this.draw(this.raw);
      if (this.opening) this.opened(true);
      // rAF 안에서 offsetHeight 로 강제 동기 리플로우를 일으키면 60Hz 스크롤 프레임이 33ms 로 밀린다.
      // JS 그리기 시간이 예산을 넘길 때만 백프레셔를 걸고, 배치·칠하기는 브라우저의 정상 프레임 파이프라인에 맡긴다.
      const now = performance.now();
      const excess = now - began - DRAW_BUDGET_MS;
      this.restUntil = excess > 0 ? now + Math.min(DRAW_REST_MAX_MS, excess * DRAW_REST) : 0;
    };
    if (this.options.ride) {
      this.frame = 1;
      this.unride = rideFrame(draw);
    // perf-ok: 전체 화면은 장면이 덮여 멈춘 동안이라 얹을 장면 프레임이 없다
    } else this.frame = requestAnimationFrame(draw);
  }

  /**
   * 상태줄 묶음이 폭에 맞춰 하한(8px)까지 줄여도 넘치면, 펴서 본문 크기로 접어 보일 줄들을 돌려준다. 넘치지 않으면 null.
   * 줄여 한 줄에 넣으면 컨텍스트 비율처럼 뒤쪽 값이 잘린다. 줄마다 접으면 여러 줄짜리 로고가 흩어지므로, 로고가 걸친 줄들은
   * 한 덩이로 묶어 로고 칸을 왼쪽에 그대로 세우고 글만 그 오른쪽에서 접는다.
   */
  private unfoldFooter(footer: Row[], pool: Map<string, Row[]>, used: Set<Row>, forceUnfold = false): Row[] | null {
    const width = (this.lastWidth || this.el.clientWidth) - 24;
    // 넘치는지는 이 pane·이 폭에서 본 가장 넓은 상태줄로 가린다. 그때그때의 폭으로 가리면 경계에 걸린 상태줄이 숫자 한 자리
    // (컨텍스트 3% ↔ 13%)에 한 줄로 줄였다 펴서 접었다를 오가며 높이가 바뀐다.
    if (this.footerSeen.pane !== this.paneId || this.footerSeen.width !== width) this.footerSeen = { pane: this.paneId, width, cols: 0, cut: 0 };
    const cols = (this.footerSeen.cols = Math.max(this.footerSeen.cols, ...footer.map((r) => rowCols(r, !forceUnfold))));
    if (!forceUnfold && (width <= 0 || cols * FIT_MIN_PX * 0.62 <= width)) return null;
    const logos = footer.map((r) => (r.logo ??= logoCols(r.text)));
    let from = logos.findIndex((n) => n > 0);
    // 그림이 화면 밖으로 나간 컷(로고 칸이 통째로 빈다)에서도 같은 자리에 묶어, 글이 한 컷 동안 넓어졌다 돌아오지 않게 한다.
    const seen = this.footerSeen.cut;
    if (from < 0 && seen > 0) from = footer.findIndex((r) => r.text.trim() !== "" && splitColumns(r.text, seen)[0].trim() === "");
    if (from < 0) return footer.map((row) => this.unfolded(row, 0, pool, used)).filter((r) => r.text.trim() !== "");
    let to = from + 1;
    let cut = Math.max(...logos) || seen;
    // 로고가 걸친 줄들: 로고 줄에 붙어 있고, 로고 칸이 비었거나(글만 있는 줄) 그림이 든 줄(팔을 붙인 컷).
    const joins = (row: Row): boolean => {
      if (row.text.trim() === "") return false;
      const art = artCols(row.text);
      if (art > 0) cut = Math.max(cut, art);
      return art > 0 || splitColumns(row.text, cut)[0].trim() === "";
    };
    for (let i = from; i < footer.length; i += 1) {
      if (logos[i]! > 0 || joins(footer[i]!)) to = i + 1;
      else break;
    }
    while (from > 0 && joins(footer[from - 1]!)) from -= 1;
    // 로고 칸의 폭은 그림이 아니라 글이 시작하는 칸으로 정한다 — 그림은 컷마다 폭이 달라도 글은 늘 같은 칸에서 시작하므로,
    // 그림에 맞추면 글이 컷마다 좌우로 흔들린다.
    let start = Infinity;
    for (const row of footer.slice(from, to)) {
      const art = Math.max(row.logo!, artCols(row.text));
      const at = art + (/\S/.exec(splitColumns(row.text, art)[1])?.index ?? Infinity);
      start = Math.min(start, at);
    }
    if (start !== Infinity) cut = Math.max(cut, start);
    this.footerSeen.cut = cut;
    const out: Row[] = [];
    for (let i = 0; i < from; i += 1) out.push(this.unfolded(footer[i]!, 0, pool, used));
    out.push(this.mascot(footer.slice(from, to), cut, pool, used));
    for (let i = to; i < footer.length; i += 1) out.push(this.unfolded(footer[i]!, 0, pool, used));
    return out.filter((r) => r.text.trim() !== "");
  }

  private unfolded(row: Row, cut: number, pool: Map<string, Row[]>, used: Set<Row>): Row {
    if (row.unfold?.cut !== cut) row.unfold = { cut, line: unfoldLine(row.line, cut) };
    return this.reline(row, row.unfold.line, pool, used);
  }

  /**
   * 로고가 걸친 상태줄들을 한 줄로 묶는다: 왼쪽은 줄마다의 로고 칸(접지 않음), 오른쪽은 줄마다의 글(접음).
   *
   * 묶음의 요소는 하나를 계속 쓰고, 그 안에서 바뀐 줄만 간다. 로고는 초에도 몇 번씩 동작 컷이 바뀌는데, 그때마다 묶음을 통째로
   * 새로 만들면 그대로인 글 줄까지 다시 칠해져 휴대폰의 전체 화면에서 화면 아래가 깜빡였다.
   */
  private mascot(band: Row[], cut: number, pool: Map<string, Row[]>, used: Set<Row>): Row {
    const key = `${MASCOT_KEY}${cut}\n${band.map((r) => r.key).join("\n")}`;
    const last = band[band.length - 1]!;
    let row = takeFromPool(pool, key, used);
    if (!row) {
      const held = (this.band ??= mascotBand());
      const arts = new Map<string, HTMLElement[]>();
      const texts = new Map<string, HTMLElement[]>();
      /** 지난 묶음에 같은 줄이 있으면 그 요소를 쓴다. */
      const take = (from: Map<string, HTMLElement[]>, to: Map<string, HTMLElement[]>, id: string, make: () => HTMLElement): HTMLElement => {
        const node = from.get(id)?.pop() ?? make();
        const same = to.get(id);
        if (same) same.push(node);
        else to.set(id, [node]);
        return node;
      };
      const artNodes: HTMLElement[] = [];
      const textNodes: HTMLElement[] = [];
      for (const r of band) {
        const style = styleKey(r.start);
        const art = splitColumns(r.line, cut)[0];
        artNodes.push(take(held.arts, arts, style + art, () => renderLine(art, r.start, false, false).node));
        // 글 앞에는 로고 칸의 색상 코드가 딸려 온다(로고 뒤 공백의 색). 글이 초기화 코드로 시작하면 그 앞의 코드는 아무것도
        // 칠하지 않으므로 뗀다 — 두면 로고의 컷마다 코드가 달라 같은 글 줄을 다른 줄로 알고 새로 만든다.
        const text = unfoldLine(r.line, cut).replace(/^((?:\x1b\[[0-9;:]*m)*) +/, "$1").replace(/^(?:\x1b\[[0-9;:]*m)*(?=\x1b\[0m)/, "");
        const fresh = text.startsWith("\x1b[0m");
        if (plain(text).trim() !== "") textNodes.push(take(held.texts, texts, (fresh ? "" : style) + text, () => renderLine(text, fresh ? {} : r.start, true, false).node));
      }
      held.arts = arts;
      held.texts = texts;
      syncChildren(held.art, artNodes);
      syncChildren(held.side, textNodes);
      row = { key, node: held.node, text: band.map((r) => r.text).join("\n"), bgLogo: false, end: last.end, line: last.line, start: band[0]!.start };
      used.add(row);
    }
    this.extraRows.push(row);
    return row;
  }

  /** 고쳐 쓴 줄을 그린다. 그려 둔 같은 줄이 있으면 그 요소를 쓰고, 새로 그린 줄은 다음 그리기에서 쓰도록 extraRows 에 넣는다. */
  private reline(row: Row, line: string, pool: Map<string, Row[]>, used: Set<Row>, panel = false): Row {
    const key = (panel ? PANEL_KEY : "") + styleKey(row.start) + line;
    const next = key === row.key ? row : (takeFromPool(pool, key, used) ?? (panel ? renderPanel(line, row.start) : renderLine(line, row.start, true, this.back === 0)));
    if (next !== row) {
      used.add(next);
      this.extraRows.push(next);
    }
    return next;
  }

  /** 미리보기 상자 높이에 맞춘 아랫줄 수. 기본 높이(≤400px)에서는 options.tail 그대로, 크게 키울 때만 16줄 단위로 늘린다. */
  private tailLimit(): number | undefined {
    const base = this.options.tail;
    if (!base) return undefined;
    if (!(this.lastHeight > 0)) return base;
    const line = Math.max(10, (this.fontPx || 12) * this.lineEm * 0.85);
    const want = Math.ceil(this.lastHeight / line) + 2;
    return want <= base ? base : base + Math.ceil((want - base) / 16) * 16;
  }

  private draw(screen: readonly string[]): boolean {
    const keep = holdSelection(this.el);
    const changed = this.drawRows(screen);
    keep?.();
    return changed;
  }

  /**
   * flow/tail 경로에서 단순 본문 줄만 `"lines"` 로 바뀌었을 때 전체 구조 스캔·rows.forEach·syncChildren 을
   * 생략하고 바뀐 줄만 제자리 patchLine 으로 갱신한다. 조금이라도 구조 변동 가능성이 있으면 null 을 돌려
   * 일반 전체 경로로 폴백한다(거짓 음성 금지).
   */
  private tryFastFlowPatch(raw: readonly string[], dirty: ReadonlySet<number> | undefined, tail: number | undefined): { changed: boolean } | null {
    if (!dirty || dirty.size === 0) return null;
    const layout = this.flowFast;
    if (!layout) return null;
    if (
      this.back !== 0 ||
      !this.flowing ||
      this.flowing !== layout.reflow ||
      this.untuned ||
      this.fitFooter !== layout.fitFooter ||
      this.mapTail !== layout.mapTail ||
      this.paneId !== layout.paneId ||
      this.splitView !== undefined ||
      raw.length !== layout.rawLen ||
      tail !== layout.tail ||
      this.domNodes.length !== layout.renderedCount ||
      this.el.childNodes.length !== layout.renderedCount
    ) {
      return null;
    }

    const patches: Array<{ row: Row; line: string }> = [];
    for (const i of dirty) {
      if (i < layout.offset || i >= layout.bodyLimit) return null;
      const k = i - layout.offset;
      const row = layout.baseRows[k];
      if (!row || row.runs === undefined || row.node.parentNode !== this.el || row.node.className !== "tl" || row.bgLogo) {
        return null;
      }
      const full = raw[i]!;
      if (FAST_STRUCT_CHAR.test(full) || hasTrailingBg(full)) return null;
      const line = trimTrailing(full);
      const text = plainText(line);
      if (PROMPT_LINE.test(text) || TABLE_SEP.test(text)) return null;
      // 빈 줄 ↔ 비어 있지 않은 줄 전환은 끝 빈 줄 절단·Codex 입력창·배너 간격 판정에 영향을 줄 수 있으므로 폴백.
      if ((row.text.trim() === "") !== (text.trim() === "")) return null;
      if (i === layout.end - 1 && text.trim() === "") return null;

      const { end: nextFullEnd, hasBg } = fastLineEndAndBg(row.start, full);
      if (hasBg) return null;
      if (k + 1 < layout.baseRows.length && styleKey(nextFullEnd) !== styleKey(layout.baseRows[k + 1]!.start)) {
        return null;
      }
      if (styleKey(row.start) + line !== row.key) patches.push({ row, line });
    }

    if (patches.length === 0) return { changed: false };

    let patchHeightChanged = false;
    const maxLineCols = this.innerWidth > 0 && this.cellPx > 0 ? Math.floor((this.innerWidth - 4) / this.cellPx) - 1 : 0;
    for (const { row, line } of patches) {
      const prevText = row.text;
      const prevCls = row.node.className;
      const prevCols = row.cols ?? displayCols(prevText);
      patchLine(row, line, row.start, layout.reflow);
      const nextCols = (row.cols = displayCols(row.text));
      if (!patchHeightChanged && !sameLineMetrics(prevText, row.text, prevCls, row.node.className, prevCols, nextCols, maxLineCols)) {
        patchHeightChanged = true;
      }
    }
    if (patchHeightChanged && this.pinned) {
      if (this.el.scrollHeight - this.el.clientHeight - this.el.scrollTop > 1) this.el.scrollTop = this.el.scrollHeight;
    }
    return { changed: true };
  }

  private drawRows(screen: readonly string[]): boolean {
    let raw = screen;
    const dirty = this.dirtyLines;
    this.dirtyLines = new Set();
    const tail = this.tailLimit();
    const fast = this.tryFastFlowPatch(raw, dirty, tail);
    if (fast) return fast.changed;

    const rowsChanged = raw.length !== this.rawRows;
    this.rawRows = raw.length;
    this.lastTail = tail;
    const reflow = this.flowing;
    if (this.untuned) this.tune();
    // 앞서 그린 줄 가운데 글과 스타일이 같은 것은 요소를 그대로 쓴다. 글자를 치면 그 한 줄만 다시 만든다(큰 화면에서
    // 0.3ms — 전부 새로 만들면 20ms 안팎). 데스크톱 기본 경로(!reflow && !tail && live)는 matchRows 가 자체 매칭하므로
    // pool 을 실제로 쓰는 분기에서만 만든다.
    const buildPool = (): Map<string, Row[]> => {
      const p = new Map<string, Row[]>();
      const add = (list: readonly Row[]) => {
        for (let i = list.length - 1; i >= 0; i -= 1) {
          const row = list[i]!;
          const same = p.get(row.key);
          if (same) same.push(row);
          else p.set(row.key, [row]);
        }
      };
      add(this.extraRows);
      add(this.rows);
      return p;
    };

    // 칸 지킴 화면에서 세로로 나뉜 구간(desk-look·플랜 옆 창)은 좌·우를 독립 풀·컨테이너로 그린다.
    // 합쳐진 1줄을 통째로 키로 삼으면 한쪽만 굴려도 모든 줄의 키가 달라져 85줄(2,400+ span)을 매 프레임 갈아엎는다.
    // 입력 자리 표시는 지금 화면에만 넣는다. 분할 화면은 나눈 뒤 왼쪽 창에만, 접는 화면은 나뉜 창을 쌓은 뒤에 넣는다.
    const live = this.back === 0;
    const split = !reflow && !tail && live ? findSplitRegion(raw, this.splitHint, this.stackCaches) : null;
    if (split) {
      this.flowFast = undefined;
      this.domNodes = [];
      if (this.gridded) {
        this.gridded = false;
        this.el.classList.remove("has-grid");
      }
      const pool = buildPool();
      this.flowOrigins = undefined;
      this.splitHint = split.col;
      const prev = this.splitView;
      const take = (p: Map<string, Row[]>, line: string, start: Style): Row => p.get(styleKey(start) + line)?.pop() ?? renderLine(line, start, false);
      let style: Style = {};
      const topRows: Row[] = [];
      for (let i = 0; i < split.start; i += 1) {
        const row = take(pool, raw[i]!, style);
        style = row.end;
        topRows.push(row);
      }
      const pairCount = split.pairs.length;
      let leftLines: readonly string[] = new Array<string>(pairCount);
      const rightLines: string[] = new Array(pairCount);
      let allIsolated = true;
      for (let i = 0; i < pairCount; i += 1) {
        const [l, r] = split.pairs[i]!;
        (leftLines as string[])[i] = l;
        rightLines[i] = r;
        if (allIsolated && (!startsWithReset(r) || !(r.endsWith("\x1b[0m") || r.endsWith("\x1b[m")))) allIsolated = false;
      }
      let bottomLines: readonly string[] = raw.slice(split.end);
      // Claude Code 의 desk-look 분할 화면은 입력창(❯)이 분할 구간 아래(bottomLines)에 있고,
      // Codex 분할 화면은 왼쪽 창(leftLines) 안에 있다. 있는 쪽만 decorateInput 을 불러 caretBack 이 지워지지 않게 한다.
      const bottomBox = bottomLines.length > 0 ? inputBox(bottomLines) : null;
      if (bottomBox) {
        bottomLines = this.decorateInput(bottomLines, bottomBox);
        this.rawCols = Math.max(this.rawCols, bottomBox.cols);
      } else {
        leftLines = this.decorateInput(leftLines);
        this.rawCols = Math.max(this.rawCols, split.col + 1);
      }
      let leftRows: Row[];
      let rightRows: Row[];
      let leftSame = false;
      let rightSame = false;
      if (allIsolated) {
        // 오른쪽 모든 줄이 SGR 초기화로 시작하고 끝나므로(desk-look·플랜 창) 좌·우를 완전히 독립 매칭한다.
        const lm = matchRows(prev?.leftRows ?? [], leftLines, style, false, true, this.rowCache);
        const rm = matchRows(prev?.rightRows ?? [], rightLines, {}, false, true, this.rowCache);
        leftRows = lm.rows;
        rightRows = rm.rows;
        leftSame = lm.same;
        rightSame = rm.same;
        style = {};
      } else {
        const leftPool = new Map<string, Row[]>();
        const rightPool = new Map<string, Row[]>();
        if (prev) {
          for (let i = prev.leftRows.length - 1; i >= 0; i -= 1) {
            const row = prev.leftRows[i]!;
            const same = leftPool.get(row.key);
            if (same) same.push(row);
            else leftPool.set(row.key, [row]);
          }
          for (let i = prev.rightRows.length - 1; i >= 0; i -= 1) {
            const row = prev.rightRows[i]!;
            const same = rightPool.get(row.key);
            if (same) same.push(row);
            else rightPool.set(row.key, [row]);
          }
        }
        leftRows = [];
        rightRows = [];
        for (let i = 0; i < pairCount; i += 1) {
          const leftRow = take(leftPool, leftLines[i]!, style);
          const rightStart = startsWithReset(rightLines[i]!) ? {} : leftRow.end;
          const rightRow = take(rightPool, rightLines[i]!, rightStart);
          style = rightRow.end;
          leftRows.push(leftRow);
          rightRows.push(rightRow);
        }
      }
      const bottomRows: Row[] = [];
      for (let i = 0; i < bottomLines.length; i += 1) {
        const row = take(pool, bottomLines[i]!, style);
        style = row.end;
        bottomRows.push(row);
      }
      let view = prev;
      if (!view) {
        const node = document.createElement("div");
        node.className = "term-split";
        const left = document.createElement("div");
        left.className = "term-pane left";
        const right = document.createElement("div");
        right.className = "term-pane right";
        node.append(left, right);
        view = { node, left, right, leftRows: [], rightRows: [], col: -1 };
        this.splitView = view;
      }
      if (view.col !== split.col) {
        view.col = split.col;
        view.node.style.setProperty("--split-cols", String(split.col));
      }
      view.leftRows = leftRows;
      view.rightRows = rightRows;
      this.rows = [...topRows, ...bottomRows];
      this.extraRows = [];
      const leftChanged = !leftSame && syncChildren(view.left, leftRows.map((r) => r.node));
      const rightChanged = !rightSame && syncChildren(view.right, rightRows.map((r) => r.node));
      const nodes: Node[] = [];
      for (const r of topRows) nodes.push(r.node);
      nodes.push(view.node);
      for (const r of bottomRows) nodes.push(r.node);
      const changed = syncChildren(this.el, nodes);
      const dirty = changed || leftChanged || rightChanged;
      this.images.sync(this.paneId, raw, [...topRows, ...view.leftRows, ...view.rightRows, ...bottomRows], () => {
        this.dirtyLines = undefined;
        this.redraw();
      });
      if (rowsChanged) this.overflowY = this.el.scrollHeight > this.el.clientHeight + 1;
      if (this.pinned && dirty && this.overflowY) this.el.scrollTop = this.el.scrollHeight;
      return dirty;
    }
    const wasSplit = this.splitView !== undefined;
    if (this.splitView) {
      this.splitView = undefined;
      this.splitHint = 0;
    }
    if (!reflow && !tail && live) {
      this.flowOrigins = undefined;
      this.flowFast = undefined;
      this.domNodes = [];
      if (this.gridded) {
        this.gridded = false;
        this.el.classList.remove("has-grid");
      }
      raw = this.decorateInput(raw);
      const m = matchRows(this.rows, raw, {}, false, false, this.rowCache);
      this.rows = m.rows;
      this.extraRows = [];
      const changed = (!m.same || wasSplit) && syncChildren(this.el, m.rows.map((r) => r.node));
      this.images.sync(this.paneId, raw, m.rows, () => {
        this.dirtyLines = undefined;
        this.redraw();
      });
      if (rowsChanged) this.overflowY = this.el.scrollHeight > this.el.clientHeight + 1;
      if (this.pinned && changed && this.overflowY) this.el.scrollTop = this.el.scrollHeight;
      return changed || m.patched;
    }
    this.flowFast = undefined;
    const prevRows = this.rows;
    const pool = buildPool();
    this.extraRows = [];
    const used = new Set<Row>();
    let patched = false;
    let patchHeightChanged = false;
    const maxLineCols = this.innerWidth > 0 && this.cellPx > 0 ? Math.floor((this.innerWidth - 4) / this.cellPx) - 1 : 0;
    let style: Style = {};
    const trackFlow = reflow && live && (!tail || this.mapTail);
    let origins: FlowOrigin[] | undefined;
    let flowed: readonly string[];
    let stackedNull = true;
    if (reflow) {
      const stackedOrig: FlowOrigin[] | undefined = trackFlow ? [] : undefined;
      const stacked = stackPanes(raw, stackedOrig, this.stackCaches);
      stackedNull = stacked === null;
      if (trackFlow) origins = stacked ? stackedOrig! : raw.map((_, i) => ({ row: i + 1, col: 0 }));
      flowed = liftSideBoxes(stacked ?? raw, origins);
    } else {
      flowed = raw;
    }
    const inBox = live ? inputBox(flowed) : null;
    const decorated = live ? this.decorateInput(flowed, inBox) : flowed;
    let rows: Row[];
    let whole: Array<{ key: string; text: string; line: string }>;
    let wholeTexts: string[];
    let offset = 0;
    const pending: Array<{ k: number; wholeIdx: number; line: string; start: Style; cardBg: string | undefined }> = [];
    if (tail) {
      // 미리보기(tail)에서는 오프스크린 상단 줄의 DOM 을 만들지 않고, 표·박스·상태줄 판별과 SGR 전파에 필요한 최소 평문만 계산한다.
      let end = decorated.length;
      while (end > 1 && plainText(decorated[end - 1]!).trim() === "") end -= 1;
      offset = Math.max(0, end - tail);
      // 역매핑도 남긴 줄에 맞춘다 — 아래의 묶음 처리는 남긴 줄의 번호(at = 줄 번호 - offset)로 읽는다.
      if (origins) origins = origins.slice(offset, end);
      whole = new Array<{ key: string; text: string; line: string }>(end);
      wholeTexts = new Array<string>(end);
      const prevOff = this.offscreenRows;
      const nextOff = new Array<OffscreenRow>(offset);
      for (let i = 0; i < offset; i += 1) {
        const full = decorated[i]!;
        const sKey = styleKey(style);
        const cand = prevOff[i];
        const nextCand = prevOff[i + 1];
        const hit =
          cand && cand.raw === full && cand.reflow === reflow && cand.startKey === sKey
            ? cand
            : nextCand && nextCand.raw === full && nextCand.reflow === reflow && nextCand.startKey === sKey
              ? nextCand
              : undefined;
        if (hit) {
          nextOff[i] = hit;
          whole[i] = hit;
          wholeTexts[i] = hit.text;
          style = hit.end;
        } else {
          const line = reflow ? trimTrailing(full) : full;
          const text = plainText(line);
          const endStyle = full.includes("\x1b") ? tailStyle(style, full) : style;
          const entry: OffscreenRow = { raw: full, reflow, startKey: sKey, key: sKey + line, line, text, end: endStyle };
          nextOff[i] = entry;
          whole[i] = entry;
          wholeTexts[i] = text;
          style = endStyle;
        }
      }
      this.offscreenRows = nextOff;
      rows = new Array<Row>(end - offset);
      for (let i = offset; i < end; i += 1) {
        const full = decorated[i]!;
        const line = reflow ? trimTrailing(full) : full;
        const cardBg = reflow && line.length < full.length ? trailingCardBg(line, full.slice(line.length), style) : undefined;
        const key = (cardBg ? `${CARD_KEY}${cardBg}\n` : "") + styleKey(style) + line;
        const row = takeFromPool(pool, key, used);
        if (row) {
          style = line === full ? row.end : tailStyle(row.end, full.slice(line.length));
          rows[i - offset] = row;
          whole[i] = row;
          wholeTexts[i] = row.text;
        } else {
          pending.push({ k: i - offset, wholeIdx: i, line, start: style, cardBg });
          style = full.includes("\x1b") ? tailStyle(style, full) : style;
        }
      }
      for (const p of pending) {
        const prev = prevRows[p.k];
        let row: Row;
        if (!p.cardBg && prev && prev.runs !== undefined && prev.node.parentNode === this.el && !used.has(prev)) {
          used.add(prev);
          const prevText = prev.text;
          const prevCls = prev.node.className;
          const prevCols = prev.cols ?? displayCols(prevText);
          row = patchLine(prev, p.line, p.start, reflow);
          const nextCols = (row.cols = displayCols(row.text));
          if (!patchHeightChanged && !sameLineMetrics(prevText, row.text, prevCls, row.node.className, prevCols, nextCols, maxLineCols)) {
            patchHeightChanged = true;
          }
          patched = true;
        } else {
          row = p.cardBg ? renderCardLine(p.line, p.start, p.cardBg) : renderLine(p.line, p.start, reflow, live);
        }
        rows[p.k] = row;
        whole[p.wholeIdx] = row;
        wholeTexts[p.wholeIdx] = row.text;
      }
      this.rows = rows.slice();
    } else {
      if (this.offscreenRows.length > 0) this.offscreenRows = [];
      rows = new Array<Row>(decorated.length);
      for (let i = 0; i < decorated.length; i += 1) {
        const full = decorated[i]!;
        const line = reflow ? trimTrailing(full) : full;
        const cardBg = reflow && line.length < full.length ? trailingCardBg(line, full.slice(line.length), style) : undefined;
        const key = (cardBg ? `${CARD_KEY}${cardBg}\n` : "") + styleKey(style) + line;
        const row = takeFromPool(pool, key, used);
        if (row) {
          style = line === full ? row.end : tailStyle(row.end, full.slice(line.length));
          rows[i] = row;
        } else {
          pending.push({ k: i, wholeIdx: i, line, start: style, cardBg });
          style = full.includes("\x1b") ? tailStyle(style, full) : style;
        }
      }
      for (const p of pending) {
        const prev = prevRows[p.k];
        let row: Row;
        if (live && !p.cardBg && prev && prev.runs !== undefined && prev.node.parentNode === this.el && !used.has(prev)) {
          used.add(prev);
          const prevText = prev.text;
          const prevCls = prev.node.className;
          const prevCols = prev.cols ?? displayCols(prevText);
          row = patchLine(prev, p.line, p.start, reflow);
          const nextCols = (row.cols = displayCols(row.text));
          if (!patchHeightChanged && !sameLineMetrics(prevText, row.text, prevCls, row.node.className, prevCols, nextCols, maxLineCols)) {
            patchHeightChanged = true;
          }
          patched = true;
        } else {
          row = p.cardBg ? renderCardLine(p.line, p.start, p.cardBg) : renderLine(p.line, p.start, reflow, live);
        }
        rows[p.k] = row;
      }
      this.rows = rows;
      if (reflow || this.back > 0) {
        let end = rows.length;
        while (end > 1 && rows[end - 1]!.text.trim() === "") end -= 1;
        if (end < rows.length) {
          rows = rows.slice(0, end);
          if (origins) origins = origins.slice(0, end);
        }
      }
      whole = rows;
      wholeTexts = rows.map((r) => r.text);
    }
    let footerAt = reflow && this.fitFooter ? footerStart(wholeTexts) : -1;
    const footerAtRaw = footerAt;
    const forceUnfoldFooter = footerAt >= 0 && footerAt === openCodeFooterStart(wholeTexts);
    // 상자·표 묶음은 아랫줄만 남기기 전의 화면에서 찾는다. 긴 표는 머리글 구분선이 잘린 위쪽에 있어, 남은 줄만 보면 표인 줄 모르고
    // 줄마다 따로 접었다(잘린 묶음은 표 판정도 달라진다).
    const bodyEnd = footerAt >= 0 ? footerAt : whole.length;
    const shots = reflow ? shotRanges(whole, bodyEnd) : [];
    // 그림 묶음은 따로 맞추므로, 바로 붙은 글 상자에 딸려 들어가지 않게 빈 줄로 보여 준다.
    const gridTexts = shots.length > 0 ? wholeTexts.slice() : wholeTexts;
    for (const [from, to] of shots) gridTexts.fill("", from, to);
    const grids = reflow ? gridRanges(gridTexts, bodyEnd) : [];
    const baseRows = rows;
    if (tail && footerAt >= 0) footerAt = Math.max(0, footerAt - offset);
    // 상태줄이 하한 크기에서도 넘쳐 끝이 잘리면(넓은 pane 을 좁은 곳에서 볼 때) 줄이지 않고 펴서 접는다.
    let unfolded = false;
    /** 앞줄에 이어 붙여 그리지 않을 줄. */
    let gone: Set<number> | undefined;
    if (reflow && footerAt >= 0 && footerAt < rows.length) {
      const open = this.unfoldFooter(rows.slice(footerAt), pool, used, forceUnfoldFooter);
      if (open) {
        rows = [...rows.slice(0, footerAt), ...open];
        if (origins) origins = [...origins.slice(0, footerAt), ...open.map(() => ({ row: 0, col: 0 }))];
        unfolded = true;
      }
    }
    let hasBanners = false;
    if (reflow) {
      const banners = this.fitFooter ? bannerRanges(rows, footerAt >= 0 ? footerAt : rows.length) : [];
      hasBanners = banners.length > 0;

      const fitCols = new Array<number>(rows.length).fill(0);
      // 상태줄·배너는 넘치는 끝을 잘라도 되지만(fit), 표는 잘리면 값을 잃으므로 넘치면 가로로 민다(grid).
      const grid = new Array<boolean>(rows.length).fill(false);
      const applyGroup = (from: number, to: number, trimGap: boolean, isGrid = false) => {
        let max = 0;
        for (let i = from; i < to; i += 1) max = Math.max(max, rowCols(rows[i]!, trimGap));
        if (max > 0) for (let i = from; i < to; i += 1) {
          fitCols[i] = max;
          grid[i] = isGrid;
        }
      };
      // 표의 모든 줄에서 비어 있는 긴 칸 구간은 떼어 낸다. 배너 상자는 로고 자리가 흐트러지지 않게 두고 따로 맞춘다.
      // 표가 아닌 글 상자(플랜 승인·선택지 대화상자 등)는 넓은 창(#detail.wide)에서도 .tl.panel 로 그려,
      // 굵은 글씨·한글·글꼴 힌팅 폭 차이로 오른쪽 세로선(│)이 모서리(╮·╯)와 어긋나는 현상을 막는다.
      const kept: Array<[number, number]> = [];
      const panelCols = new Array<number>(rows.length).fill(0);
      const forms = new Map<string, BoxForm>();
      for (const [top, bottom] of grids) {
        // 묶음의 모양(뗄 칸, 표인지)은 잘린 위쪽까지 넣어 정하고, 그리는 것은 남은 줄만.
        const to = bottom - offset;
        if (to <= 0) continue;
        const from = Math.max(0, top - offset);
        if (banners.some(([b, e]) => from < e && b < to)) {
          kept.push([from, to]);
          continue;
        }
        const group = whole.slice(top, bottom);
        const key = group.map((r) => r.key).join("\n");
        const form = this.boxForms.get(key) ?? boxForm(group);
        forms.set(key, form);
        const fits = form.table;
        if (fits) kept.push([from, to]);
        // 접는 글 상자는 남은 줄만으로 잇는다 — 잘린 윗줄에 이어 붙으면 그 글이 사라진다.
        const cut = Math.max(0, offset - top);
        let panelData: PanelLinesResult | undefined;
        if (!fits) {
          if (cut) {
            if (form.cutPanel?.cut !== cut) {
              const res = panelLinesMapped(group.slice(cut).map((r) => r.line), form.lines?.slice(cut));
              const shifted = new Map<number, PanelJoin[]>();
              for (const [k, list] of res.joins) shifted.set(k + cut, list.map((j) => ({ ...j, lineIdx: j.lineIdx + cut })));
              form.cutPanel = { cut, lines: [...new Array<null>(cut).fill(null), ...res.lines], joins: shifted };
            }
            panelData = form.cutPanel;
          } else {
            panelData = form.panel ??= panelLinesMapped(group.map((r) => r.line), form.lines ?? undefined);
          }
        }
        const lines = fits ? form.lines : panelData!.lines;
        if (!lines) continue;
        if (rows === this.rows) rows = rows.slice();
        const dropCols = form.drop ?? undefined;
        group.forEach((_, i) => {
          const at = top + i - offset;
          if (at < 0) return;
          const row = rows[at]!;
          const line = lines[i];
          if (line === null) {
            (gone ??= new Set()).add(at);
          } else {
            rows[at] = this.reline(row, line!, pool, used, !fits);
            if (!fits && form.rawCols > 0) panelCols[at] = form.rawCols;
            if (origins) {
              const base = origins[at]!;
              let segs: FlowSegment[] | undefined;
              const joined = panelData?.joins.get(i);
              if (joined && joined.length > 0) {
                segs = [{ startCol: 0, row: base.row, col: base.col, srcCol: 0, drop: dropCols }];
                for (const j of joined) {
                  const jBase = origins[top + j.lineIdx - offset];
                  if (jBase) segs.push({ startCol: j.startCol, row: jBase.row, col: jBase.col, srcCol: j.srcCol, drop: dropCols });
                }
              }
              let trailCol: number | undefined;
              if (!fits) {
                const tPlain = plain(line!).trimEnd();
                if (!FRAME_ROW.test(tPlain)) {
                  const tr = FRAME_TRAILED.exec(tPlain);
                  if (tr) {
                    const boxCols = displayCols(tr[1]!);
                    const restPlain = tPlain.slice(tr[1]!.length);
                    trailCol = boxCols + (restPlain.length - restPlain.trimStart().length);
                  }
                }
              }
              origins[at] = { row: base.row, col: base.col, drop: dropCols, segs, trailCol };
            }
          }
        });
      }
      this.boxForms = forms;
      for (const [from, to] of kept) applyGroup(from, to, false, true);
      if (!unfolded && footerAt >= 0 && footerAt < rows.length) applyGroup(footerAt, rows.length, true);
      for (const [from, to] of banners) applyGroup(from, to, false);

      // 표 묶음의 글자 크기는 여기서 정해 그 크기의 칸 눈금(cellFit)까지 건다. 크기를 CSS 에 맡기면 눈금을 잴 수 없어 글꼴의 폭으로
      // 흘렀고, 조각마다 쌓인 오차로 세로선이 줄마다 다른 픽셀에 그어졌다(넓은 표일수록 오른쪽 칸에서 자글거린다).
      const tuned = new Map<number, CellFit | undefined>();
      const gridFit = (cols: number): CellFit | undefined => {
        if (tuned.has(cols)) return tuned.get(cols);
        const base = this.fontPx || parseFloat(getComputedStyle(this.el).fontSize);
        const room = (this.lastWidth || this.el.clientWidth) - GRID_PAD;
        // 크기는 1/4px 계단으로 — 폭을 끌어 바꾸는 동안 크기마다 눈금을 새로 재지 않게.
        const size = Math.min(base, Math.max(FIT_MIN_PX, Math.floor((room / (cols * 0.62)) * 4) / 4));
        const fit = size > 0 ? cellFit(size, false) : undefined;
        tuned.set(cols, fit);
        return fit;
      };
      // 그림 묶음은 하한 없이 폭에 들어갈 때까지 줄인다 — 읽을 글이 없고, 묶음의 칸과 줄이 같은 비율로 줄어 그림이 통째로 남는다.
      // 눈금은 재지 않고 비율로 정한다(그림 칸과 테두리는 --cell 로만 폭을 잡는다).
      const shotFit = new Map<number, CellFit>();
      for (const [top, bottom] of shots) {
        let cols = 0;
        for (let i = top; i < bottom; i += 1) cols = Math.max(cols, rawDisplayCols(whole[i]!.text));
        const size = this.fontPx || parseFloat(getComputedStyle(this.el).fontSize);
        const cell = this.cellPx || size * 0.62;
        // 1px 은 반올림으로 넘쳐 화면이 옆으로 밀리지 않게 남긴다. 안쪽 폭을 아직 못 쟀으면 재는 대로 다시 그린다(gridded).
        const k = Math.min(1, ((this.innerWidth || this.el.clientWidth - GRID_PAD) - 1) / (cols * cell));
        if (!(k > 0)) continue;
        // 소수 셋째 자리까지만 — 브라우저가 되돌려 주는 글자 크기와 같은 글이라야 아래에서 바뀐 줄로 알고 다시 적지 않는다.
        const px = Math.floor(size * k * 1000) / 1000;
        const fit: CellFit = { size: px, cell: (cell / size) * px, spacing: 0 };
        for (let i = Math.max(top, offset); i < bottom; i += 1) shotFit.set(i - offset, fit);
      }
      let gridded = false;
      rows.forEach((row, i) => {
        const cols = fitCols[i]!;
        const fit = cols > 0;
        const shot = shotFit.get(i);
        const wantFit = fit && !grid[i];
        const wantGrid = fit && grid[i]!;
        const wantPic = shot !== undefined;
        const cl = row.node.classList;
        if (cl.contains("fit") !== wantFit) {
          cl.toggle("fit", wantFit);
          patchHeightChanged = true;
        }
        if (cl.contains("grid") !== wantGrid) {
          cl.toggle("grid", wantGrid);
          patchHeightChanged = true;
        }
        if (cl.contains("pic") !== wantPic) {
          cl.toggle("pic", wantPic);
          patchHeightChanged = true;
        }
        const cell = shot ?? (fit && grid[i] ? gridFit(cols) : undefined);
        const style = row.node.style;
        if (wantGrid) gridded = true;
        if (cell) {
          gridded = true;
          const size = `${cell.size}px`;
          const width = `${cell.cell}px`;
          // 같은 크기라도 눈금은 달라진다(글꼴이 늦게 옴, 배율이 다른 모니터로 옮김) — 칸 폭까지 견준다.
          if (style.fontSize !== size || style.getPropertyValue("--cell") !== width) {
            style.fontSize = size;
            style.setProperty("--cell", width);
            style.letterSpacing = `${cell.spacing}px`;
            patchHeightChanged = true;
          }
        } else if (style.fontSize) {
          style.removeProperty("font-size");
          style.removeProperty("--cell");
          style.removeProperty("letter-spacing");
          patchHeightChanged = true;
        }
        if (fit) {
          const next = String(cols);
          if (style.getPropertyValue("--fit-cols") !== next) {
            style.setProperty("--fit-cols", next);
            patchHeightChanged = true;
          }
        } else if (style.getPropertyValue("--fit-cols")) {
          style.removeProperty("--fit-cols");
          patchHeightChanged = true;
        }
        const pCols = panelCols[i]!;
        if (pCols > 0) {
          const next = String(pCols);
          if (style.getPropertyValue("--panel-cols") !== next) {
            style.setProperty("--panel-cols", next);
            patchHeightChanged = true;
          }
        } else if (style.getPropertyValue("--panel-cols")) {
          style.removeProperty("--panel-cols");
          patchHeightChanged = true;
        }
      });
      this.gridded = gridded;
      this.el.classList.toggle("has-grid", gridded);
    } else if (this.gridded) {
      this.gridded = false;
      this.el.classList.remove("has-grid");
    }
    const drop = gone;
    if (drop) {
      rows = rows.filter((_, i) => !drop.has(i));
      if (origins) origins = origins.filter((_, i) => !drop.has(i));
    }
    this.flowOrigins = origins;
    const stick = tail || this.back === 0 || this.el.scrollHeight - this.el.scrollTop - this.el.clientHeight < 40;
    // 직전 DOM 자식 시퀀스와 길이·참조가 완전히 같으면 배열 생성과 syncChildren 을 건너뛴다.
    let sameDom = this.domNodes.length === rows.length && this.el.childNodes.length === rows.length;
    if (sameDom) {
      for (let i = 0; i < rows.length; i += 1) {
        if (this.domNodes[i] !== rows[i]!.node) {
          sameDom = false;
          break;
        }
      }
    }
    let changed = false;
    if (!sameDom) {
      const nodes = rows.map((r) => r.node);
      changed = syncChildren(this.el, nodes);
      this.domNodes = nodes;
    }
    const wholeLines = whole.map((w) => w.line);
    const hasImageCell = wholeLines.some((l) => l.includes(IMAGE_CELL));
    this.images.sync(this.paneId, wholeLines, rows, () => {
      this.dirtyLines = undefined;
      this.redraw();
    });
    // 단순 본문 구조(분할·옆 상자·표·상자·배너·그림·이미지 없음)면 다음 `"lines"` 증분의 빠른 경로 스냅샷을 저장한다.
    if (
      live &&
      reflow &&
      stackedNull &&
      flowed === raw &&
      shots.length === 0 &&
      grids.length === 0 &&
      !hasBanners &&
      !this.gridded &&
      !drop &&
      !hasImageCell
    ) {
      let bodyLimit = whole.length;
      if (inBox) bodyLimit = Math.min(bodyLimit, inBox.start);
      if (footerAtRaw >= 0) bodyLimit = Math.min(bodyLimit, forceUnfoldFooter ? Math.max(0, footerAtRaw - 2) : footerAtRaw);
      if (bodyLimit > offset) {
        this.flowFast = {
          paneId: this.paneId,
          reflow,
          fitFooter: this.fitFooter,
          mapTail: this.mapTail,
          tail,
          rawLen: raw.length,
          offset,
          end: whole.length,
          bodyLimit,
          baseRows,
          renderedCount: rows.length,
        };
      }
    }
    // 지금 화면(전체 화면)도 창보다 길면 입력줄이 있는 아래에 붙인다 — DOM 변화가 없거나 줄 높이가 바뀔 리 없는
    // 제자리 패치(같은 칸 수 스피너 문자 치환 등)면 동기 scrollHeight 강제 리플로우를 생략한다.
    if ((changed || (patched && patchHeightChanged)) && (tail || this.back === 0 ? this.pinned : stick)) {
      if (this.el.scrollHeight - this.el.clientHeight - this.el.scrollTop > 1) this.el.scrollTop = this.el.scrollHeight;
    }
    return changed || patched;
  }
}
