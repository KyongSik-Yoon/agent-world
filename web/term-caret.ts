// 입력 자리 표시: 화면의 글에서 입력창을 찾아 폭 0 의 표식을 넣고, 웹에서 보낸 키를 따라 그 자리를 옮긴다.
//
// herdr 는 커서 자리를 주지 않는다. 왜 이렇게 따라가는지는 .claude/skills/term-view/SKILL.md 의 "자판 입력"에 있다.
import { applySgr, CARET_MARK, charCols, displayCols, ESCAPE, JOINS, plain, rawDisplayCols, type Style, VS16 } from "./term-ansi.ts";
import type { CaretAction } from "./term-keymap.ts";
import { FOOTER_REACH, INPUT_ROWS, isInputRule, PROMPT_LINE } from "./term-layout.ts";

/** Codex 의 입력줄. 가로줄 없이 `› ` 로 시작한다. 선택지(`› 1. …`)도 같은 기호라 번호로 시작하면 뺀다. */
const CODEX_PROMPT = /^\u203a (?!\d+\. )/;
/** 슬래시 명령의 인자 안내: `[model]`, `<path> [--flag]`. */
const ARG_HINT = /^[[<][^\]>]*[\]>](?: [[<][^\]>]*[\]>])*$/;
const isGap = (ch: string): boolean => ch === " " || ch === "\u00a0";

/** 입력창의 범위와 각 줄의 plain 텍스트(아래쪽 구간). */
export interface InputBox {
  /** 입력창이 시작하는 원문 줄 인덱스(윗 가로줄 포함, Codex 면 `› ` 줄). */
  start: number;
  head: number;
  last: number;
  cols: number;
  sig: string;
}

/** 확실히 알아본 입력창의 글 줄 범위 — Claude·agy 는 두 가로줄 사이, Codex 는 맨 아래의 `› ` 줄. */
export function inputBox(lines: readonly string[]): InputBox | null {
  const from = Math.max(0, lines.length - FOOTER_REACH);
  const text: string[] = [];
  for (let i = from; i < lines.length; i += 1) text[i] = plain(lines[i]!).trimEnd();
  const rules: number[] = [];
  for (let i = lines.length - 1; i >= from && rules.length < 4; i -= 1) if (isInputRule(text[i]!.trim())) rules.push(i);
  // 맨 아래 두 가로줄이 입력창이 아닐 수 있다 — agy 는 입력창 아래에 돌고 있는 명령 줄을 가로줄로 한 번 더 가른다. 아래에서부터 짝을 본다.
  for (let r = 0; r + 1 < rules.length; r += 1) {
    const bottom = rules[r]!;
    const top = rules[r + 1]!;
    if (bottom - top > INPUT_ROWS + 1) continue;
    let head = -1;
    let last = -1;
    for (let i = top + 1; i < bottom; i += 1) {
      if (text[i] === "") continue;
      if (head < 0) head = i;
      last = i;
    }
    if (head >= 0 && PROMPT_LINE.test(text[head]!)) {
      return { start: top, head, last, cols: displayCols(text[top]!), sig: text.slice(head, last + 1).join("\n") };
    }
  }
  if (rules.length) return null;
  for (let i = lines.length - 1; i >= from; i -= 1) {
    if (!CODEX_PROMPT.test(text[i]!) && text[i] !== "\u203a") continue;
    let last = i;
    while (last + 1 < lines.length && text[last + 1] !== "") last += 1;
    // 입력창 아래에는 빈 줄 하나와 상태줄 몇 줄뿐이다. 더 있으면 지난 지시(대화 속의 `› `)다.
    let below = 0;
    for (let j = last + 1; j < lines.length; j += 1) if (text[j] !== "") below += 1;
    return below <= 3 ? { start: i, head: i, last, cols: 0, sig: text.slice(i, last + 1).join("\n") } : null;
  }
  return null;
}

interface ScannedInputLine {
  gapEnd: number;
  lastEnd: number;
  hintAt: number;
  argHint: boolean;
  /** 첫 줄 프롬프트 기호와 뒤 공백이 차지하는 표시 칸 수(둘째 줄 이후 들여쓰기 건너뛰기에 쓴다). */
  promptCols: number;
  /** 이 줄의 친 글자(그래핌) 시작 위치들(원문 raw 인덱스). collectStops 일 때만 채운다. */
  stops: number[];
}

/** 입력창 한 줄을 훑어 프롬프트 끝·글 끝·흐린 안내 시작·그래핌 경계를 구한다. */
function scanInputLine(raw: string, isFirst: boolean, indentCols: number, collectStops: boolean): ScannedInputLine {
  let style: Style = {};
  /** 프롬프트 기호와 그 뒤 빈칸 하나(둘째 줄 이후는 들여쓰기 여백)가 끝나는 자리. */
  let gapEnd = isFirst ? -1 : 0;
  /** 0 기호 앞, 1 기호 바로 뒤(빈칸 하나를 기호에 붙인다), 2 그 뒤. */
  let phase = isFirst ? 0 : 2;
  let lastEnd = 0;
  /** 친 글 뒤에 오는 흐린 글이 시작하는 자리(그 앞의 색상 코드부터). 없으면 -1. */
  let hintAt = -1;
  /** 앞 글 조각이 끝난 자리 — 그 뒤의 색상 코드들이 여기서 시작한다. */
  let textEnd = 0;
  let last = 0;
  /** 친 글 뒤 두 칸 띄고 다른 색으로 붙는 인자 안내(`/model  [model]`)를 만났다. 흐리지 않고 테마의 옅은 색이라 모양으로 알아본다. */
  let argHint = false;
  let promptCols = 0;
  let skippedIndent = 0;
  let indentDone = isFirst || indentCols <= 0;
  const rawStops: Array<{ at: number; end: number }> = [];
  let prevWasZwj = false;

  const pushStop = (at: number, end: number, ch: string): void => {
    if (!collectStops || hintAt >= 0) return;
    if ((ch === VS16 || JOINS.test(ch) || prevWasZwj) && rawStops.length > 0) {
      rawStops[rawStops.length - 1]!.end = end;
      prevWasZwj = ch === "\u200D";
      return;
    }
    rawStops.push({ at, end });
    prevWasZwj = false;
  };

  const walk = (chunk: string, base: number): void => {
    if (!chunk || argHint) return;
    if (isFirst && phase === 2 && base > textEnd && lastEnd > gapEnd && ARG_HINT.test(chunk.trimEnd()) && isGap(raw[textEnd - 1] ?? "") && isGap(raw[textEnd - 2] ?? "")) {
      argHint = true;
      hintAt = textEnd - 1;
      return;
    }
    let at = base;
    for (const ch of chunk) {
      const end = at + ch.length;
      const gap = isGap(ch);
      if (phase === 0) {
        if (!gap) {
          phase = 1;
          gapEnd = end;
          lastEnd = end;
          promptCols += charCols(ch, 0);
        } else {
          promptCols += 1;
        }
      } else if (phase === 1 && gap) {
        phase = 2;
        gapEnd = end;
        promptCols += 1;
      } else {
        phase = 2;
        if (!indentDone) {
          if (gap && skippedIndent < indentCols) {
            skippedIndent += 1;
            gapEnd = end;
            lastEnd = end;
            at = end;
            continue;
          }
          indentDone = true;
        }
        if (!gap) {
          if (!style.dim) {
            lastEnd = end;
            hintAt = -1;
            pushStop(at, end, ch);
          } else if (hintAt < 0) {
            hintAt = at === base ? textEnd : at;
          }
        } else if (hintAt < 0) {
          pushStop(at, end, ch);
        }
      }
      at = end;
    }
    textEnd = at;
  };
  for (const m of raw.matchAll(ESCAPE)) {
    walk(raw.slice(last, m.index), last);
    last = m.index + m[0].length;
    if (m[2] === "m") style = applySgr(style, (m[1] || "0").split(/[;:]/).map((x) => Number(x) || 0));
  }
  walk(raw.slice(last), last);
  const stops = collectStops ? rawStops.filter((s) => s.end <= lastEnd).map((s) => s.at) : [];
  return { gapEnd, lastEnd, hintAt, argHint, promptCols, stops };
}

interface CaretResult {
  lines: readonly string[];
  found: boolean;
  hasText: boolean;
  maxBack: number;
  clampedBack: number;
  multiLine: boolean;
  sig: string;
}

/** 입력창의 실제 친 글(흐린 안내 글·인자 안내 제외)만으로 비교 키를 만든다. */
function inputTypedSig(lines: readonly string[], box: InputBox, firstScan: ScannedInputLine, lastScan: ScannedInputLine): string {
  if (box.head === box.last) {
    const end = Math.max(firstScan.lastEnd, firstScan.gapEnd);
    return plain(lines[box.head]!.slice(firstScan.gapEnd, end)).trimEnd();
  }
  const parts: string[] = [];
  for (let i = box.head; i < box.last; i += 1) parts.push(plain(lines[i]!).trimEnd());
  const lastEnd = Math.max(lastScan.lastEnd, lastScan.gapEnd);
  parts.push(plain(lines[box.last]!.slice(0, lastEnd)).trimEnd());
  return parts.join("\n");
}

interface PreScannedInput {
  firstScan: ScannedInputLine;
  lastScan: ScannedInputLine;
  sig: string;
  hasStops: boolean;
}

/**
 * 입력창의 글 끝(또는 끝에서 back 글자 왼쪽)에 폭 0 커서 표식(CARET_MARK)을 넣는다.
 * 에이전트(Claude·agy·Codex)는 터미널의 커서를 그대로 써서 화면 글에 커서가 없고 herdr 도 커서 자리를 주지 않으므로,
 * 기본은 글 끝에 세우고 웹에서 보낸 좌우 방향키·Home·End·스페이스 입력을 따라 위치를 옮긴다.
 */
function applyInputCaret(
  lines: readonly string[],
  back: number,
  hidden: boolean,
  prefound?: InputBox | null,
  trail = 0,
  prescanned?: PreScannedInput,
): CaretResult {
  const box = prefound === undefined ? inputBox(lines) : prefound;
  if (!box) return { lines, found: false, hasText: false, maxBack: 0, clampedBack: 0, multiLine: false, sig: "" };
  const multiLine = box.last > box.head;
  const needStops = back > 0 && !hidden;
  const canReuse = prescanned !== undefined && (!needStops || prescanned.hasStops);
  const firstScan = canReuse ? prescanned.firstScan : scanInputLine(lines[box.head]!, true, 0, needStops);
  if (firstScan.gapEnd < 0) return { lines, found: false, hasText: false, maxBack: 0, clampedBack: 0, multiLine: false, sig: "" };
  const indentCols = firstScan.promptCols;
  const lastScan = canReuse ? prescanned.lastScan : multiLine ? scanInputLine(lines[box.last]!, false, indentCols, needStops) : firstScan;
  const trailSpaces = Math.max(0, Math.floor(trail));
  const hasText = multiLine || lastScan.lastEnd > lastScan.gapEnd || trailSpaces > 0;
  const sig = prescanned ? prescanned.sig : inputTypedSig(lines, box, firstScan, lastScan);
  if (hidden) return { lines, found: true, hasText, maxBack: 0, clampedBack: back, multiLine, sig };

  let maxBack = 0;
  let clampedBack = 0;
  let leadSpaces = trailSpaces;

  // 끝에서 왼쪽으로 옮긴 상태면 입력창의 모든 줄에서 그래핌 자리를 모아 목표 줄·위치를 찾는다.
  if (back > 0 && hasText) {
    const positions: Array<{ line: number; at: number }> = [];
    for (let i = box.head; i <= box.last; i += 1) {
      const scan = i === box.head ? firstScan : i === box.last ? lastScan : scanInputLine(lines[i]!, false, indentCols, true);
      for (const at of scan.stops) positions.push({ line: i, at });
      if (i < box.last) {
        const lineCols = displayCols(plain(lines[i]!));
        // 개행으로 끊긴 윗줄(폭을 채우지 않은 줄이나 빈 줄)은 줄 끝도 커서가 머무는 자리 1칸이다.
        if (scan.stops.length === 0 || box.cols === 0 || lineCols < box.cols - 3) {
          positions.push({ line: i, at: Math.max(scan.lastEnd, scan.gapEnd) });
        }
      }
    }
    maxBack = positions.length + trailSpaces;
    clampedBack = Math.min(back, maxBack);
    if (clampedBack > trailSpaces) {
      const target = positions[maxBack - clampedBack]!;
      const raw = lines[target.line]!;
      const out = lines.slice();
      out[target.line] = raw.slice(0, target.at) + CARET_MARK + raw.slice(target.at);
      return { lines: out, found: true, hasText, maxBack, clampedBack, multiLine, sig };
    }
    leadSpaces = trailSpaces - clampedBack;
  }

  // 글 끝(또는 끝 공백 영역·빈 입력창의 안내 글 앞): 폭 0 막대라 칸 수를 늘리지 않는다.
  const raw = lines[box.last]!;
  const at = Math.max(lastScan.hintAt, lastScan.lastEnd, lastScan.gapEnd);
  // 기호 뒤에 빈칸이 없으면(agy 의 빈 입력창) 하나 둔다 — 커서는 기호에서 한 칸 떨어져 선다.
  const pad = !multiLine && at === lastScan.gapEnd && !isGap(raw[lastScan.gapEnd - 1] ?? "") ? " " : "";
  const atCols = rawDisplayCols(plain(raw.slice(0, at))) + pad.length;
  // 글이 입력창 폭을 다 채웠으면 끝 막대는 넣지 않는다(오른쪽 끝 밖으로 2px 넘침 방지).
  if (box.cols > 0 && (atCols >= box.cols || (leadSpaces === 0 && displayCols(plain(raw)) >= box.cols))) {
    return { lines, found: true, hasText, maxBack, clampedBack, multiLine, sig };
  }
  if (box.cols > 0 && atCols + leadSpaces >= box.cols) {
    leadSpaces = Math.max(0, box.cols - 1 - atCols);
  }
  // 글 끝에서는 뒤따르는 색상 코드(대개 초기화)를 지나서 서고(기호나 글의 색을 입지 않게) 표식을 넣는다.
  // 분할 화면 왼쪽 창처럼 이미 공백으로 채워진 줄은 기존 공백을 지나쳐 삽입해 총 칸 수를 유지한다.
  const codes = lastScan.hintAt >= 0 ? "" : /^(?:\x1b\[[0-9;:]*m)*/.exec(raw.slice(at))![0];
  const after = at + codes.length;
  let existing = 0;
  if (lastScan.hintAt < 0 && !pad) {
    while (existing < leadSpaces && isGap(raw[after + existing] ?? "")) existing += 1;
  }
  const extra = leadSpaces - existing;
  const out = lines.slice();
  out[box.last] =
    raw.slice(0, at) +
    codes +
    pad +
    raw.slice(after, after + existing) +
    (extra > 0 ? " ".repeat(extra) : "") +
    CARET_MARK +
    raw.slice(after + existing);
  return { lines: out, found: true, hasText, maxBack, clampedBack, multiLine, sig };
}

/**
 * 입력창의 글 끝(또는 끝에서 back 글자 왼쪽)에 커서 표식을 넣는다.
 */
export function markInput(lines: readonly string[], back = 0, trail = 0): readonly string[] {
  return applyInputCaret(lines, back, false, undefined, trail).lines;
}

/**
 * 웹 키 입력에 맞춰 입력창 커서의 좌우 오프셋(back)과 화면에 안 보이는 끝 공백(trail)을 추적한다.
 * herdr pane.read 는 줄 끝 공백을 제거해 돌려주므로, 웹에서 친 스페이스뿐 아니라 Backspace·Delete·Ctrl+W·Ctrl+K 로
 * 뒤 글자를 지워 드러난 앞쪽 공백도 함께 계산해 커서를 실제 위치에 맞춘다.
 */
function countGraphemes(text: string): number {
  let count = 0;
  let prevWasZwj = false;
  for (const ch of text) {
    if ((ch === VS16 || JOINS.test(ch) || prevWasZwj) && count > 0) {
      prevWasZwj = ch === "\u200D";
      continue;
    }
    count += 1;
    prevWasZwj = false;
  }
  return count;
}

export class InputCaret {
  private back = 0;
  private hidden = false;
  private trail = 0;
  /** 아직 화면(sig)에 반영되지 않은 비공백 입력 뒤에 붙은 끝 공백 수. null 이면 보류 없음. */
  private pendingTrail: number | null = null;
  /** 화면(sig) 끝에서 지우는 중이지만 아직 에코가 오지 않은 삭제(Backspace·Delete·Ctrl+K) 횟수. */
  private pendingEndDeletes = 0;
  /** 위 삭제 에코를 기다리는 동안 이어서 친 스페이스 칸 수. */
  private pendingSpaces = 0;
  /** 단어 삭제(Ctrl+W) 에코를 기다리는 중인지. */
  private pendingKillWord = false;
  private state = { found: false, hasText: false, maxBack: 0, multiLine: false, sig: "" };
  private localEditAt = 0;

  private clearPendingDeletes(): void {
    this.pendingEndDeletes = 0;
    this.pendingSpaces = 0;
    this.pendingKillWord = false;
  }

  reset(): void {
    this.back = 0;
    this.hidden = false;
    this.trail = 0;
    this.pendingTrail = null;
    this.clearPendingDeletes();
    this.localEditAt = 0;
    this.state = { found: false, hasText: false, maxBack: 0, multiLine: false, sig: "" };
  }

  /** 키 입력을 커서 상태에 반영하고, 즉시 다시 그려야 하면 true 를 돌려준다. */
  apply(action: CaretAction, now = performance.now()): boolean {
    if (!this.state.found) return false;
    const prevBack = this.back;
    const prevHidden = this.hidden;
    const prevTrail = this.trail;
    const recentLocal = now - this.localEditAt < LOCAL_EDIT_WINDOW_MS;
    const hasText = this.state.hasText || recentLocal;
    switch (action.kind) {
      case "left":
        if (this.hidden || !hasText) return false;
        this.clearPendingDeletes();
        this.back = this.state.maxBack > 0 ? Math.min(this.state.maxBack, this.back + 1) : this.back + 1;
        break;
      case "right":
        if (this.hidden) return false;
        this.clearPendingDeletes();
        this.back = Math.max(0, this.back - 1);
        break;
      case "home":
        this.clearPendingDeletes();
        this.hidden = false;
        this.back = hasText ? Infinity : 0;
        break;
      case "end":
        this.clearPendingDeletes();
        this.hidden = false;
        this.back = 0;
        break;
      case "killBefore":
        this.localEditAt = now;
        this.pendingTrail = null;
        this.clearPendingDeletes();
        this.trail = Math.min(this.trail, this.back);
        this.hidden = false;
        this.back = hasText ? Infinity : 0;
        break;
      case "killAfter":
        this.localEditAt = now;
        this.pendingTrail = null;
        this.pendingKillWord = false;
        this.pendingSpaces = 0;
        this.pendingEndDeletes = !this.hidden && this.back > this.trail && this.state.sig.length > 0 ? this.back - this.trail : 0;
        this.trail = Math.max(0, this.trail - this.back);
        this.hidden = false;
        this.back = 0;
        break;
      case "killWord":
        this.localEditAt = now;
        this.pendingTrail = null;
        this.pendingEndDeletes = 0;
        this.pendingSpaces = 0;
        if (!this.hidden && this.back <= this.trail && this.state.sig.length > 0) this.pendingKillWord = true;
        this.trail = Math.min(this.trail, this.back);
        break;
      case "newline":
        this.localEditAt = now;
        this.pendingTrail = null;
        this.clearPendingDeletes();
        this.trail = Math.min(this.trail, this.back);
        break;
      case "delete":
        this.localEditAt = now;
        if (!this.hidden && this.back > 0) {
          if (this.back <= this.trail) this.trail -= 1;
          else if (this.back === this.trail + 1 && this.state.sig.length > 0) this.pendingEndDeletes += 1;
          this.back -= 1;
        }
        break;
      case "backspace":
        this.localEditAt = now;
        if (this.hidden) break;
        if (this.pendingTrail !== null) {
          if (this.pendingTrail > 0) this.pendingTrail -= 1;
          else this.pendingTrail = null;
        } else if (this.pendingSpaces > 0) {
          this.pendingSpaces -= 1;
        } else if (this.back < this.trail) {
          this.trail -= 1;
        } else if (this.back === this.trail && this.state.sig.length > 0) {
          this.pendingEndDeletes += 1;
        }
        break;
      case "space":
        this.localEditAt = now;
        if (this.hidden) break;
        if (this.pendingTrail !== null) this.pendingTrail += action.count;
        else if (this.pendingEndDeletes > 0 || this.pendingKillWord) this.pendingSpaces += action.count;
        else if (this.back <= this.trail) this.trail += action.count;
        break;
      case "edit":
        this.localEditAt = now;
        this.clearPendingDeletes();
        if (this.hidden) break;
        if (action.newline) {
          this.pendingTrail = action.trail + Math.min(this.trail, this.back);
        } else if (this.back <= this.trail) {
          this.pendingTrail = this.back + action.trail;
        }
        break;
      case "vertical":
        this.localEditAt = now;
        this.pendingTrail = null;
        this.clearPendingDeletes();
        this.trail = 0;
        if (this.state.multiLine) this.hidden = true;
        else {
          this.hidden = false;
          this.back = 0;
        }
        break;
      case "reset":
        this.localEditAt = now;
        this.pendingTrail = null;
        this.clearPendingDeletes();
        this.trail = 0;
        this.hidden = false;
        this.back = 0;
        break;
      case "hide":
        this.pendingTrail = null;
        this.clearPendingDeletes();
        this.trail = 0;
        this.hidden = true;
        break;
    }
    return this.back !== prevBack || this.hidden !== prevHidden || this.trail !== prevTrail;
  }

  /** 입력창에 커서 표식을 넣고, 화면의 실제 친 글 변화에 맞춰 오프셋·끝 공백을 동기화한다. */
  decorate(lines: readonly string[], prefound?: InputBox | null, now = performance.now()): readonly string[] {
    const box = prefound === undefined ? inputBox(lines) : prefound;
    if (!box) {
      this.back = 0;
      this.hidden = false;
      this.trail = 0;
      this.pendingTrail = null;
      this.clearPendingDeletes();
      this.state = { found: false, hasText: false, maxBack: 0, multiLine: false, sig: "" };
      return lines;
    }
    const multiLine = box.last > box.head;
    const collectStops = this.back > 0 && !this.hidden;
    const firstScan = scanInputLine(lines[box.head]!, true, 0, collectStops);
    if (firstScan.gapEnd < 0) {
      this.back = 0;
      this.hidden = false;
      this.trail = 0;
      this.pendingTrail = null;
      this.clearPendingDeletes();
      this.state = { found: false, hasText: false, maxBack: 0, multiLine: false, sig: "" };
      return lines;
    }
    const lastScan = multiLine ? scanInputLine(lines[box.last]!, false, firstScan.promptCols, collectStops) : firstScan;
    const sig = inputTypedSig(lines, box, firstScan, lastScan);
    const expired = now - this.localEditAt > LOCAL_EDIT_WINDOW_MS;
    if (expired) {
      this.pendingTrail = null;
      this.clearPendingDeletes();
    }
    if (this.state.found && sig !== this.state.sig) {
      if (expired) {
        // 웹에서 편집 키를 보내지 않았는데 입력글이 바뀌었다(PC 터미널 편집·상태 전환) — 오프셋·끝 공백을 초기화한다.
        this.back = 0;
        this.hidden = false;
        this.trail = 0;
        this.pendingTrail = null;
        this.clearPendingDeletes();
      } else if (this.pendingTrail !== null) {
        this.trail = this.pendingTrail;
        this.pendingTrail = null;
        this.clearPendingDeletes();
      } else if (
        (this.pendingEndDeletes > 0 || this.pendingKillWord) &&
        this.state.sig.length > sig.length &&
        this.state.sig.startsWith(sig) &&
        !sig.endsWith("\n")
      ) {
        // 뒤 글자를 지운 뒤 herdr pane.read 가 잘라낸 앞쪽 공백을 복원해 커서가 실제 빈 칸 뒤에 서게 한다.
        const suffix = this.state.sig.slice(sig.length);
        if (suffix.includes("\n")) {
          this.clearPendingDeletes();
          this.trail = Math.min(this.trail, this.back);
        } else {
          let leadingSpaces = 0;
          while (leadingSpaces < suffix.length && isGap(suffix[leadingSpaces]!)) leadingSpaces += 1;
          const deletedVisible = countGraphemes(suffix.slice(leadingSpaces));
          const baseTrail = Math.min(this.trail, this.back);
          if (this.pendingKillWord) {
            this.pendingKillWord = false;
            const consumedSpaces = Math.min(leadingSpaces, this.pendingEndDeletes);
            this.pendingEndDeletes -= consumedSpaces;
            const exposed = leadingSpaces - consumedSpaces;
            if (this.pendingEndDeletes === 0) {
              this.trail = baseTrail + exposed + this.pendingSpaces;
              this.pendingSpaces = 0;
            } else {
              this.trail = baseTrail + exposed;
            }
          } else if (this.pendingEndDeletes >= deletedVisible) {
            let rem = this.pendingEndDeletes - deletedVisible;
            const consumedSpaces = Math.min(leadingSpaces, rem);
            rem -= consumedSpaces;
            const exposed = leadingSpaces - consumedSpaces;
            this.pendingEndDeletes = rem;
            if (rem === 0) {
              this.trail = baseTrail + exposed + this.pendingSpaces;
              this.pendingSpaces = 0;
            } else {
              this.trail = baseTrail + exposed;
            }
          } else {
            this.pendingEndDeletes = 0;
            this.trail = baseTrail + leadingSpaces + this.pendingSpaces;
            this.pendingSpaces = 0;
          }
        }
      } else {
        this.clearPendingDeletes();
        this.trail = Math.min(this.trail, this.back);
      }
    }
    const res = applyInputCaret(lines, this.back, this.hidden, box, this.trail, {
      firstScan,
      lastScan,
      sig,
      hasStops: collectStops,
    });
    if (!res.found || !res.hasText) {
      this.back = 0;
      this.hidden = false;
      this.trail = 0;
    } else if (!this.hidden) {
      this.back = res.clampedBack;
    }
    this.state = {
      found: res.found,
      hasText: res.hasText,
      maxBack: res.maxBack,
      multiLine: res.multiLine,
      sig: res.sig,
    };
    return res.lines;
  }
}

/** 웹에서 보낸 편집 키의 에코로 인정하는 시간 창(ms). 이보다 늦은 입력창 변화는 외부(PC 터미널) 편집으로 본다. */
const LOCAL_EDIT_WINDOW_MS = 2000;
