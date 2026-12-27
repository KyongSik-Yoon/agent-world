// 마우스와 손가락(TermMouse): 클릭·올리기·휠을 pane 의 칸으로 바꿔 보내고, 앱 화면을 넘겼다 되돌린다. 전체 화면과 무대가 함께 쓴다.
import { ApiError, get, post, sendHover, sendInput, sendToBottom } from "./api.ts";
import type { TermKeys } from "./term-keys.ts";
import type { TermScreen } from "./term-screen.ts";

const PAGE_UP = "\x1b[5~";
const PAGE_DOWN = "\x1b[6~";
/** 끌거나 휠을 굴려 앱 화면을 넘길 때 한 번 넘긴 뒤 다음 넘김까지 기다리는 시간(ms) — 화면이 새로 올 틈. */
const PAGE_GAP_MS = 350;
/** 화면 끝에서 이만큼(px) 더 끌면 앱 화면을 한 쪽 넘긴다. */
const PAGE_PULL_PX = 48;
/** 맨 아래로(Ctrl+End) — 휠로 굴린 Claude Code 의 화면을 지금 화면으로 돌린다. */
const CTRL_END = "\x1b[1;5F";
/**
 * 한 번에 보내는 휠 칸 수의 상한. Claude Code 는 몰아서 온 칸을 가속해(실측: 5칸 6줄, 10칸 19줄, 20칸 67줄) 많이 묶을수록
 * 훌쩍 넘어간다(5칸까지는 거의 그대로다). 보내는 동안 쌓인 칸도 이 두 배까지만 들고 있는다 — 더 쌓아 두면 손을 뗀 뒤에도 한참 굴러간다.
 */
const ROLL_MAX = 8;
/** SGR 휠 1신호당 여러 줄을 넘기는 앱(agy: 3줄/신호)에서 마우스 노치를 60Hz 박자로 고르게 나눠 보내는 간격(ms). */
const ROLL_PACE_MS = 16;

/** 누름·뗌 하나. 글 선택 여부와 시각은 부르는 쪽이 DOM 에서 읽어 준다. */
export interface PointerPress {
  id: number;
  x: number;
  y: number;
  button: number;
  primary: boolean;
  touch: boolean;
  /** 지금 문서에 고른 글이 있는가. */
  selected: boolean;
}

/** 빠른 두 번째 누름으로 치는 간격(ms)과 거리(px). 실제 터미널에서도 엔진이 이것을 더블클릭(낱말 복사)으로 받는다. */
const DOUBLE_CLICK_MS = 350;
const DOUBLE_CLICK_PX = 5;

/**
 * 전체 화면에서 누른 것을 앱에 보낼 클릭으로 칠지 가른다. 보내지 않는 것: 끌기(글 긁어 복사), 끌어 고른 글을 푸는 첫 누름,
 * 빠른 두 번째 누름(앱의 더블클릭은 낱말을 PC 클립보드로 복사할 뿐이다).
 *
 * 더블·트리플 클릭으로 브라우저가 고른 낱말·줄은 다르게 다룬다: 그 다음 누름에서 지우고 그 누름은 보낸다. 끌어 고른 글처럼
 * 다루던 판에는 버튼을 빠르게 두 번 누르면 브라우저가 그 낱말을 골라 두어, 다음 클릭이 "선택 풀기"로 말없이 버려졌다.
 */
export class ClickGate {
  private down: { id: number; x: number; y: number; touch: boolean; hadSel: boolean } | null = null;
  private last: { x: number; y: number; at: number } | null = null;
  /** 지금 남은 선택이 여러 번 누르기(mousedown 의 detail ≥ 2)로 브라우저가 고른 것인가. */
  private multiSel = false;

  /** 누름(pointerdown). true 면 부르는 쪽이 남은 선택을 지운다 — 고른 낱말 위를 누르면 브라우저는 뗄 때까지 선택을 남긴다. */
  press(p: PointerPress): boolean {
    if (!p.primary || p.button !== 0) {
      // 오른쪽 누름(복사 메뉴)은 고른 낱말을 건드리지 않는다.
      this.down = null;
      return false;
    }
    const clear = p.selected && this.multiSel;
    this.down = { id: p.id, x: p.x, y: p.y, touch: p.touch, hadSel: p.selected && !this.multiSel };
    this.multiSel = false;
    return clear;
  }

  /** mousedown 의 detail(이어 누른 횟수). pointerdown 다음에 온다. 2 이상이면 브라우저가 낱말·줄을 고른다. */
  count(detail: number): void {
    if (detail >= 2) this.multiSel = true;
  }

  cancel(): void {
    this.down = null;
  }

  /** 뗌(pointerup). 앱에 클릭을 보내야 하면 true. */
  release(p: PointerPress, now: number): boolean {
    const down = this.down;
    this.down = null;
    if (!down || !p.primary || p.id !== down.id || p.button !== 0 || down.hadSel) return false;
    if (Math.hypot(p.x - down.x, p.y - down.y) >= (down.touch ? 10 : 5)) return false;
    if (p.selected) return false;
    if (!down.touch) {
      const last = this.last;
      this.last = { x: p.x, y: p.y, at: now };
      if (last && now - last.at < DOUBLE_CLICK_MS && Math.hypot(p.x - last.x, p.y - last.y) < DOUBLE_CLICK_PX) return false;
    }
    return true;
  }
}

/**
 * 마우스 올리기(SGR 움직임)를 보낸다. 칸이 바뀔 때만 보내고, 앞서 보낸 것의 답을 기다리는 동안 움직인 것은 마지막 칸 하나로
 * 모은다 — 포인터가 화면을 가로지르면 초당 수십 칸을 지나는데, 앱이 알아야 하는 것은 지금 있는 칸뿐이다.
 */
export class HoverSender {
  private sent = "";
  private want: { col: number; row: number } | null = null;
  private busy = false;

  constructor(private readonly send: (col: number, row: number) => Promise<unknown>) {}

  move(col: number, row: number): void {
    this.want = { col, row };
    this.pump();
  }

  /** 포인터가 화면을 떠났거나 다른 pane 으로 옮겼다 — 다시 들어오면 같은 칸이라도 보낸다. */
  reset(): void {
    this.sent = "";
    this.want = null;
  }

  private pump(): void {
    const want = this.want;
    if (this.busy || !want) return;
    const at = `${want.col};${want.row}`;
    if (at === this.sent) return;
    this.sent = at;
    this.busy = true;
    void this.send(want.col, want.row)
      .catch(() => {
        // 못 보낸 칸은 버리고 다음 움직임에 다시 보낸다 — 곧바로 다시 보내면 pane 이 사라졌을 때 끝없이 되풀이한다.
        // 알림은 띄우지 않는다 — 움직일 때마다 뜬다.
        if (this.sent === at) this.sent = "";
        if (this.want === want) this.want = null;
      })
      .finally(() => {
        this.busy = false;
        this.pump();
      });
  }
}

/** TermMouse 가 붙는 화면이 알려 주는 것. */
export interface TermMouseHost {
  /** pane 의 칸·줄 수. 줄 수를 모르면 0. */
  size(): { cols: number; rows: number };
  /** 이 화면이 지금 pane 을 보여 주고 있는가 — 아니면 모아 둔 휠을 보내지 않는다. */
  active(): boolean;
  /** 넘겨 둔 상태가 바뀌었다("지금 화면으로" 표시를 맞춘다). */
  changed(): void;
  error(message: string): void;
  /** 지금 마우스를 pane 으로 보내도 되는가. 없으면 늘 보낸다(전체 화면). 무대는 입력을 받는 동안에만 보낸다. */
  armed?(): boolean;
  /** 줄을 접은 화면에서도 올리기를 보낸다 — 움직임마다 칸을 거꾸로 셈하므로 HOVER_FLOW_GAP_MS 에 한 번만. */
  flowHover?: boolean;
}

/**
 * 줄 접기 화면에서 올리기의 칸을 다시 셈하는 가장 짧은 간격(ms). 한 번에 1ms 남짓 든다(가리킨 글자를 찾아 그 줄의 칸을 거꾸로 센다) —
 * 움직임마다(초당 60번) 하면 메인 스레드의 7% 를 쓴다. 미리보기는 서버가 60ms 보다 촘촘히 읽지도 않는다.
 */
const HOVER_FLOW_GAP_MS = 60;

/**
 * pane 으로 가는 마우스: 누름(SGR 클릭), 올리기(SGR 움직임), 휠·끌기로 지난 출력 넘기기와 되돌리기.
 * 전체 화면에서 떼어 냈다 — 가운데 무대도 같은 것을 쓴다.
 */
export class TermMouse {
  /**
   * 스크롤백이 없는 에이전트 pane(전체 화면으로 도는 Claude Code 등)이면 true — 지난 출력은 앱에 PageUp 을 보내 앱의
   * 화면을 넘겨 본다. 열 때 서버에 묻고, 답이 오기 전에는 undefined.
   */
  pages: boolean | undefined;
  /** 앱 화면을 위로 넘긴 횟수. 돌아갈 때(지금 화면으로, 창 닫기) 그만큼 PageDown 을 보낸다. */
  private paged = 0;
  private pagedAt = 0;
  /**
   * 열었을 때 이미 위로 넘겨져 있던 agy 화면 — agy 는 넘긴 자리에 머물러 pane 화면이 옛 장면에 멈춘다. "지금 화면으로"를 띄워
   * 돌릴 수 있게만 하고, 닫을 때 저절로 돌리지는 않는다(PC 앞의 사람이 일부러 올려 둔 것일 수 있다).
   */
  private stuck = false;
  /**
   * 휠 신호를 받는 pane(Claude Code·agy·Codex)인지 — 굴리거나 끈 만큼 SGR 마우스 휠 신호를 보내 앱이 줄 단위로 굴리게 한다.
   * 쪽 단위로 끊기는 PageUp 보다 손을 잘 따라온다.
   */
  private wheels = false;
  /** SGR 휠 신호 1개가 앱에서 넘기는 줄 수(agy=3, 그 외=1). */
  private wheelLines = 1;
  /** 맨 아래 복귀에 Ctrl+End(\x1b[1;5F) 를 쓸 수 있는지(Claude Code). false 면 /api/term/bottom(agyToBottom·PageDown) 을 쓴다. */
  private ctrlEnd = false;
  /** ctrlEnd 를 못 쓰는 휠 에이전트에서 위로 굴린 누적 칸 수(복귀 시 대략적인 PageDown 횟수 추정용). */
  private rolledUp = 0;
  /** 아직 보내지 않은 휠 칸 수(양수 위로), 마지막 휠 좌표(1-based "col;row"), 분할 화면의 어느 쪽인지, 나머지(px). */
  private rollPending = 0;
  private rollRest = 0;
  private rollAt = "";
  private rollSide: "l" | "r" | "" = "";
  private rolling = false;
  private rollSentAt = 0;
  private rollTimer: ReturnType<typeof setTimeout> | undefined;
  /** 마우스 올리기(SGR 움직임)를 보는 pane 으로. */
  private readonly hover = new HoverSender((col, row) =>
    sendHover(this.screen.pane, col, row).catch((e: unknown) => {
      // 읽기 전용 월드(403)는 다시 열어도 받지 않는다 — 칸을 옮길 때마다 거절당할 요청을 보내지 않는다.
      if (e instanceof ApiError && e.status === 403) this.hoverRefused = true;
      throw e;
    }),
  );
  private hoverRefused = false;
  private hoverAt = 0;
  private hoverTimer: ReturnType<typeof setTimeout> | undefined;
  private hoverPoint: { x: number; y: number; target?: EventTarget | null } | null = null;
  /** 줄 접기 화면에서 같은 요소 위 2px 이내 미세 이동은 hitCell 을 건너뛴다. */
  private hoverCache: { pane: string; target: EventTarget | null; x: number; y: number } | null = null;
  /** 줄 접기 화면에서 같은 자리의 연속 휠마다 hitFlowCell 을 반복하지 않기 위한 직전 셀 캐시. */
  private wheelCache: { x: number; y: number; at: string; side: "l" | "r"; time: number; pane: string } | null = null;
  /** 손가락 탭을 클릭으로 보냈다 — 뒤따르는 mouseup 에서 화면 자판을 띄우지 않게 한 번 알린다. */
  private touchClick = false;

  constructor(
    private readonly screen: TermScreen,
    private readonly keys: TermKeys,
    private readonly host: TermMouseHost,
  ) {
    // 스크롤백이 없는 앱은 화면 끝에서 더 끌거나 굴리면 앱 화면을 넘긴다 — 위 끝에서 더 내리면 지난 출력으로,
    // 넘겨 둔 동안 아래 끝에서 더 올리면 다시 아래로.
    const el = this.screen.el;
    const atTop = () => el.scrollTop < 2;
    const atBottom = () => el.scrollHeight - el.scrollTop - el.clientHeight < 2;
    const targetAt = (clientX: number, clientY: number, target?: EventTarget | null, reuse = false): { at: string; side: "l" | "r" } => {
      if (reuse) {
        const cached = this.wheelCache;
        const now = performance.now();
        if (
          cached &&
          cached.pane === this.screen.pane &&
          now - cached.time < HOVER_FLOW_GAP_MS &&
          Math.abs(cached.x - clientX) <= 4 &&
          Math.abs(cached.y - clientY) <= 4
        ) {
          return { at: cached.at, side: cached.side };
        }
        const pos = this.screen.cellAt(clientX, clientY, this.host.size().cols, this.host.size().rows, target);
        const split = this.screen.splitCol;
        const res = { at: `${pos.col};${pos.row}`, side: (split > 0 && pos.col > split ? "r" : "l") as "l" | "r" };
        this.wheelCache = { x: clientX, y: clientY, ...res, time: now, pane: this.screen.pane };
        return res;
      }
      const pos = this.screen.cellAt(clientX, clientY, this.host.size().cols, this.host.size().rows, target);
      const split = this.screen.splitCol;
      return { at: `${pos.col};${pos.row}`, side: split > 0 && pos.col > split ? "r" : "l" };
    };
    let pullY: number | undefined;
    el.addEventListener("touchstart", (e) => {
      pullY = e.touches.length === 1 ? e.touches[0]!.clientY : undefined;
    }, { passive: true });
    el.addEventListener("touchmove", (e) => {
      if (!this.pages || pullY === undefined || !this.armed) return;
      const touch = e.touches[0]!;
      const y = touch.clientY;
      // 끝에 닿기 전에 끈 거리는 세지 않는다 — 끝에 닿은 뒤로 더 끈 만큼만.
      if (!(atTop() && y > pullY) && !(atBottom() && y < pullY)) pullY = y;
      else if (this.wheels) {
        const step = this.screen.linePx * this.wheelLines;
        const n = Math.trunc((y - pullY) / step);
        pullY += n * step;
        const { at, side } = targetAt(touch.clientX, y);
        this.roll(n, at, side);
      } else if (y - pullY > PAGE_PULL_PX) {
        this.page(1);
        pullY = y;
      } else if (pullY - y > PAGE_PULL_PX) {
        this.page(-1);
        pullY = y;
      }
    }, { passive: true });
    el.addEventListener("wheel", (e) => {
      if (!this.pages || e.ctrlKey || !this.armed || !(e.deltaY < 0 ? atTop() : e.deltaY > 0 && atBottom())) return;
      if (!this.wheels) return this.page(e.deltaY < 0 ? 1 : -1);
      const { at, side } = targetAt(e.clientX, e.clientY, e.target, true);
      if (this.rollSide && this.rollSide !== side) {
        this.rollPending = 0;
        this.rollRest = 0;
      }
      // 굴린 거리를 앱의 SGR 휠 신호 수로 바꾼다(agy 는 1신호=3줄). 방향을 바꾸면 반대쪽으로 모아 둔 나머지는 버린다.
      const line = this.screen.linePx;
      const step = line * this.wheelLines;
      const px = e.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? e.deltaY : e.deltaY * line * (e.deltaMode === WheelEvent.DOM_DELTA_PAGE ? Math.max(1, this.host.size().rows - 2) : 1);
      if (px * this.rollRest < 0) this.rollRest = 0;
      this.rollRest += px;
      const n = Math.trunc(this.rollRest / step);
      this.rollRest -= n * step;
      this.roll(-n, at, side);
    }, { passive: true });
    // 전체 화면 Claude Code(desk-look 등)의 버튼·오른쪽 패널 포커스를 위해, 드래그·선택이 아닌 좌클릭·모바일 탭을 SGR 마우스 클릭으로 보낸다.
    // 무엇을 보낼지는 ClickGate 가 가른다.
    const clicks = new ClickGate();
    const selected = (): boolean => Boolean(window.getSelection()?.toString());
    const press = (e: PointerEvent): PointerPress => ({
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      button: e.button,
      primary: e.isPrimary,
      touch: e.pointerType === "touch",
      selected: selected(),
    });
    el.addEventListener("pointerdown", (e) => {
      if ((e.target as Element | null)?.closest?.(".term-shot-clip")) return;
      this.touchClick = false;
      if (clicks.press(press(e))) window.getSelection()?.removeAllRanges();
    });
    el.addEventListener("mousedown", (e) => {
      if (e.button === 0) clicks.count(e.detail);
    });
    el.addEventListener("pointercancel", () => clicks.cancel());
    el.addEventListener("pointerup", (e) => {
      if ((e.target as Element | null)?.closest?.(".term-shot-clip")) return;
      if (!clicks.release(press(e), performance.now())) return;
      if (!this.wheels || this.screen.scrollback > 0 || !this.armed) return;
      const pos = this.screen.hitCell(e.clientX, e.clientY, this.host.size().cols, this.host.size().rows, e.target);
      if (!pos) return;
      if (e.pointerType === "touch") this.touchClick = true;
      this.keys.flush();
      this.keys.send({ text: `\x1b[<0;${pos.col};${pos.row}M\x1b[<0;${pos.col};${pos.row}m`, raw: true }, this.screen.pane, false);
    });
    // 마우스 올리기: 실제 터미널처럼 포인터가 칸을 옮길 때마다 알린다(Claude Code 는 모든 움직임 추적 ?1003h 를 켠다) —
    // desk-look 질문 카드의 선택지 미리보기, 패널 줄 강조가 이것으로 뜬다. 단추를 누른 채 움직이는 것(끌기)은 브라우저의 글 긁기로
    // 두고 보내지 않는다. 손가락·펜은 올려 둘 수가 없다.
    // 고른 글이 있는 동안에도 보내지 않는다 — 올리기로 강조가 바뀐 줄은 새 요소로 다시 그려지고, 선택의 끝이 그 줄에 걸려 있으면
    // 복사하기 전에 선택이 사라진다. 다음 누름이 선택을 풀면 다시 보낸다.
    el.addEventListener("pointermove", (e) => {
      if (e.pointerType !== "mouse" || e.buttons !== 0 || !this.wheels || this.screen.scrollback > 0 || !this.armed) return;
      if (this.hoverRefused) return;
      if (window.getSelection()?.isCollapsed === false) return;
      // 줄 접기 화면은 칸을 거꾸로 셈해야 한다. 무대만 하고(휴대폰 세로의 전체 화면은 손가락이라 올릴 수가 없다), 간격을 두고 센다 —
      // 움직이는 동안은 pointermove 안에서 동기 실행해 e.target 을 재사용하고, 타이머는 멈춘 마지막 자리를 놓치지 않는 용도로만 둔다.
      if (this.screen.flow) {
        if (!this.host.flowHover) return;
        this.hoverPoint = { x: e.clientX, y: e.clientY, target: e.target };
        const wait = HOVER_FLOW_GAP_MS - (performance.now() - this.hoverAt);
        if (wait <= 0) this.hoverFlow(e.target);
        else this.hoverTimer ??= setTimeout(() => this.hoverFlow(), wait + 20);
        return;
      }
      const pos = this.screen.hitCell(e.clientX, e.clientY, this.host.size().cols, this.host.size().rows, e.target);
      if (pos) this.hover.move(pos.col, pos.row);
    });
    el.addEventListener("pointerleave", () => {
      this.clearHover();
      this.hover.reset();
    });
  }

  /** 예약된 올리기 타이머와 모아 둔 좌표·미세 이동 캐시를 비운다. */
  private clearHover(keepCache = false): void {
    clearTimeout(this.hoverTimer);
    this.hoverTimer = undefined;
    this.hoverPoint = null;
    if (!keepCache) this.hoverCache = null;
  }

  /** 줄 접기 화면에서 모아 둔 마지막 자리의 칸을 세어 올리기를 보낸다. */
  private hoverFlow(target?: EventTarget | null): void {
    const at = this.hoverPoint;
    this.clearHover(true);
    if (!at || !this.armed || !this.wheels || this.screen.scrollback > 0 || window.getSelection()?.isCollapsed === false) {
      this.hoverCache = null;
      return;
    }
    const rawTarget = target ?? at.target ?? null;
    const hitTarget = (rawTarget as { isConnected?: boolean } | null)?.isConnected === false ? null : rawTarget;
    const pane = this.screen.pane;
    const cached = this.hoverCache;
    if (hitTarget && cached && cached.pane === pane && cached.target === hitTarget && Math.abs(cached.x - at.x) <= 2 && Math.abs(cached.y - at.y) <= 2) {
      this.hoverAt = performance.now();
      return;
    }
    this.hoverAt = performance.now();
    const pos = this.screen.hitCell(at.x, at.y, this.host.size().cols, this.host.size().rows, hitTarget);
    this.hoverCache = hitTarget ? { pane, target: hitTarget, x: at.x, y: at.y } : null;
    if (pos) this.hover.move(pos.col, pos.row);
  }

  private get armed(): boolean {
    return this.host.armed?.() !== false;
  }

  /** 넘겨 둔 앱 화면이 있다(이 화면이 넘겼거나, 열 때 이미 넘겨져 있던 agy). */
  get away(): boolean {
    return this.paged > 0 || this.stuck;
  }

  /** 방금 손가락 탭을 클릭으로 보냈으면 true 를 한 번 돌려준다. */
  takeTouchClick(): boolean {
    const sent = this.touchClick;
    this.touchClick = false;
    return sent;
  }

  /** 이 pane 을 보기 시작한다 — 넘기는 법(쪽·휠)을 서버에 묻는다. */
  attach(paneId: string): void {
    this.pages = undefined;
    this.wheels = false;
    this.wheelLines = 1;
    this.ctrlEnd = false;
    this.rolledUp = 0;
    this.paged = 0;
    this.stuck = false;
    this.clearRoll();
    this.wheelCache = null;
    this.clearHover();
    this.hover.reset();
    void get<{ page: boolean; wheel?: boolean; wheelLines?: number; ctrlEnd?: boolean; below?: number }>(`/api/term/back?pane=${encodeURIComponent(paneId)}`)
      .then((r) => {
        if (this.screen.pane !== paneId) return;
        this.pages = r.page;
        this.wheels = r.page && r.wheel === true;
        this.wheelLines = r.wheelLines && r.wheelLines > 0 ? r.wheelLines : 1;
        this.ctrlEnd = this.wheels && (r.ctrlEnd ?? true);
        this.stuck = r.page && (r.below ?? 0) > 0;
        this.host.changed();
      })
      .catch(() => {});
  }

  private clearRoll(): void {
    clearTimeout(this.rollTimer);
    this.rollTimer = undefined;
    this.rollPending = 0;
    this.rollRest = 0;
    this.rollAt = "";
    this.rollSide = "";
    this.rolling = false;
  }

  /** 이 화면이 넘겨 둔 앱 화면은 지금 화면으로 돌려 두고 떠난다 — PC 에서 보는 화면도 같은 pane 이다. */
  leave(): void {
    this.stuck = false;
    this.wheelCache = null;
    this.clearHover();
    this.unpage();
  }

  /** 페이지가 닫히거나 가려진다 — 이 화면이 넘긴 것만, 닫히는 중에도 가는 요청으로 바로 돌린다. */
  pageHide(): void {
    this.wheelCache = null;
    this.clearHover();
    if (this.paged <= 0) return;
    void post("/api/term/bottom", this.ctrlEnd ? { paneId: this.screen.pane, ctrlEnd: true } : { paneId: this.screen.pane, pages: this.paged }, true).catch(() => {});
    this.paged = 0;
    this.rolledUp = 0;
    this.clearRoll();
    this.screen.toBottom();
    this.host.changed();
  }

  /** 앱 화면을 한 쪽 넘긴다(1 위로, -1 아래로). 손가락을 끌어 연달아 들어오는 것은 PAGE_GAP_MS 에 한 번만. */
  page(dir: 1 | -1): void {
    const now = performance.now();
    if (now - this.pagedAt < PAGE_GAP_MS || (dir < 0 && this.paged === 0)) return;
    this.pagedAt = now;
    this.paged += dir;
    this.keys.send({ text: dir > 0 ? PAGE_UP : PAGE_DOWN, raw: true });
    this.host.changed();
  }

  /**
   * 앱 화면을 n 줄 굴린다(양수 위로) — 포인터가 가리키는 셀 좌표(at)로 마우스 휠 신호(SGR)를 보낸다.
   * 앞서 보낸 것의 답을 기다리는 동안 들어온 것은 모았다가 한 번에 보낸다(type 과 같은 까닭). 방향이나 좌·우 패널이
   * 바뀌면 반대쪽으로 모아 둔 것은 버린다.
   */
  private roll(n: number, at: string, side: "l" | "r"): void {
    if (this.rollSide && this.rollSide !== side) {
      this.rollPending = 0;
      this.rollRest = 0;
    }
    this.rollSide = side;
    this.rollAt = at;
    if (n === 0) return;
    const reversed = n * this.rollPending < 0;
    if (reversed) this.rollPending = 0;
    const cap = this.wheelLines > 1 ? ROLL_MAX : 2 * ROLL_MAX;
    this.rollPending = Math.max(-cap, Math.min(cap, this.rollPending + n));
    // 방향이 바뀌었고 페이스 대기 중이면 기다리지 않고 즉시 반대 방향으로 보낸다.
    if (reversed && this.rollTimer !== undefined) {
      clearTimeout(this.rollTimer);
      this.rollTimer = undefined;
      this.rolling = false;
    }
    if (this.rolling) return;
    const pane = this.screen.pane;
    const next = (): void => {
      this.rollTimer = undefined;
      const abs = Math.abs(this.rollPending);
      if (abs === 0 || this.screen.pane !== pane || !this.host.active()) {
        this.rolling = false;
        return;
      }
      const up = this.rollPending > 0;
      // 1신호당 여러 줄을 넘기는 앱(agy)은 한꺼번에 뭉쳐 보내면 3줄→21줄 톱니 점프가 생기므로,
      // 평소에는 60Hz 박자로 1신호(3줄)씩 고르게 흘려보내고, 빠르게 밀릴 때만 최대 3프레임 안에 소진되게 비례 가속한다.
      const count = this.wheelLines > 1 ? Math.min(ROLL_MAX, Math.ceil(abs / 3)) : Math.min(abs, ROLL_MAX);
      this.rollPending -= up ? count : -count;
      // 오른쪽 분할 패널(desk-look 등)은 자체 스크롤이라 왼쪽 대화의 "지난 출력 보기" 복귀 상태를 건드리지 않는다.
      if (this.rollSide !== "r") {
        if (up) {
          const wasZero = this.paged === 0;
          if (this.ctrlEnd) {
            this.paged = 1;
          } else {
            this.rolledUp += count * this.wheelLines;
            const step = Math.max(1, Math.floor((this.host.size().rows || 24) / 2));
            this.paged = Math.max(1, Math.ceil(this.rolledUp / step));
          }
          if (wasZero) this.host.changed();
        } else if (!this.ctrlEnd) {
          this.rolledUp = Math.max(0, this.rolledUp - count * this.wheelLines);
        }
      }
      const pos = this.rollAt || `${Math.max(1, Math.floor(this.host.size().cols / 2))};${Math.max(1, Math.floor((this.host.size().rows || 10) / 2))}`;
      this.rollSentAt = performance.now();
      void sendInput(pane, { text: `\x1b[<${up ? 64 : 65};${pos}M`.repeat(count), raw: true })
        .catch((e: Error) => {
          this.rollPending = 0;
          this.host.error(e.message);
        })
        .finally(() => {
          if (this.rollPending === 0 || this.screen.pane !== pane || !this.host.active()) {
            this.rolling = false;
            return;
          }
          if (this.wheelLines > 1) {
            const wait = ROLL_PACE_MS - (performance.now() - this.rollSentAt);
            if (wait > 2) {
              this.rollTimer = setTimeout(next, wait);
              return;
            }
          }
          next();
        });
    };
    this.rolling = true;
    next();
  }

  /**
   * 넘겨 둔 앱 화면을 맨 아래로 돌린다. 앱이 그새 스스로 내려갔어도 남는 PageDown·Ctrl+End 는 해가 없다.
   * Ctrl+End 를 받는 앱(Claude)은 Ctrl+End 로 돌아온다. 그 밖은 서버가 맡는다 — agy 는 넘긴 동안 쌓인 출력만큼 더 내려가야 해서
   * 넘긴 횟수로는 못 돌아오고, 서버가 화면의 "↓ N lines" 표시가 사라질 때까지 내린다.
   */
  unpage(): void {
    this.clearRoll();
    this.rolledUp = 0;
    if (this.paged <= 0 && !this.stuck) return;
    if (this.ctrlEnd) this.keys.send({ text: CTRL_END, raw: true });
    else void sendToBottom(this.screen.pane, Math.max(0, this.paged)).catch((e: Error) => this.host.error(e.message));
    this.paged = 0;
    this.stuck = false;
    this.screen.toBottom();
    this.host.changed();
  }
}
