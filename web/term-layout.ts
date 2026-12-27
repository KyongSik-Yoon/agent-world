// 줄 가르기: 화면의 줄이 상자·표·상태줄·배너·그림 가운데 무엇인지 가리고, 접거나 줄일 모양을 정한다. 글만 보고 정하며 DOM 은 만지지 않는다.
//
// 가르는 순서와 그 까닭은 .claude/skills/term-view/SKILL.md 의 "줄 접기에서 줄을 가르는 순서"에 있다.
import { ANSI_TOKEN, applySgr, charCols, displayCols, ESCAPE, plain, plainText, rawDisplayCols, splitColumns, type Style, tailStyle, tokenCols, VS16 } from "./term-ansi.ts";
import { IMAGE_CELL } from "./termimages.ts";

/** 상자 묶음에서 panelLines 가 다음 줄을 앞줄에 이어 붙인 위치. */
export interface PanelJoin {
  startCol: number;
  lineIdx: number;
  srcCol: number;
}

export interface PanelLinesResult {
  lines: Array<string | null>;
  joins: Map<number, PanelJoin[]>;
}

/** 줄 접기(flow) 화면의 한 줄이 원본 터미널의 어느 행·열에서 왔는지. */
export interface FlowSegment {
  /** 이 그려진 줄 안에서 조각이 시작하는 0-based 표시 칸. */
  startCol: number;
  /** 원본 터미널의 1-based 행 번호. 합성 줄이면 0. */
  row: number;
  /** 원본 터미널에서 이 줄의 0번 칸이 놓인 0-based 열 오프셋(분할 오른쪽 창·옆 상자). */
  col: number;
  /** 원본(또는 blankColumns 적용 후) 줄에서 이 조각이 시작하는 0-based 표시 칸. */
  srcCol: number;
  /** blankColumns 가 뗀 원본 열 표시. */
  drop?: readonly boolean[];
}

export interface FlowOrigin {
  row: number;
  col: number;
  drop?: readonly boolean[];
  segs?: readonly FlowSegment[];
  /** FRAME_TRAILED(`╭───╮ [-]`)에서 위로 올린 꼬리 텍스트의 shownLine 기준 0-based 시작 칸. */
  trailCol?: number;
}

/** 상자 묶음을 고쳐 쓴 결과. 묶음의 줄이 그대로면 다시 계산하지 않는다 — 화면은 대개 한두 줄만 바뀐다. */
export interface BoxForm {
  /** 빈 칸 구간을 뗀 줄들. 뗄 것이 없으면 null. */
  lines: string[] | null;
  /** blankColumns 가 뗀 원본 열 표시. */
  drop: boolean[] | null;
  cols: number;
  /** 빈 칸을 떼기 전 상자 본체의 원래 칸 수(FRAME_TRAILED 꼬리 제외). 넓은 화면에서 .tl.panel 폭 상한(--panel-cols)에 쓴다. */
  rawCols: number;
  table: boolean;
  /** 오른쪽 테두리까지 떼고 넘긴 줄을 이어 붙인 줄들과 이어 붙인 위치 맵(글 상자일 때). 앞줄에 붙은 줄은 null. 처음 쓸 때 만든다. */
  panel?: PanelLinesResult;
  /** 위쪽이 잘린 채 접을 때의 줄들과 그때 잘린 줄 수. 잘린 자리가 같은 동안 다시 쓴다. */
  cutPanel?: { cut: number; lines: Array<string | null>; joins: Map<number, PanelJoin[]> };
}

export function boxForm(group: ReadonlyArray<{ text: string; line: string }>): BoxForm {
  const texts = group.map((r) => r.text);
  // Kitty 이미지 자리표시자는 plainText 에서 공백으로 치환되므로, 이미지 상자에서 빈 칸 구간을 떼어 내지 않는다.
  const hasImage = group.some((r) => r.line.includes(IMAGE_CELL));
  const drop = hasImage ? null : blankColumns(texts);
  const shown = drop ? texts.map((t) => dropColumns(t, drop)) : texts;
  return {
    lines: drop ? group.map((r) => dropColumns(r.line, drop)) : null,
    drop,
    cols: Math.max(0, ...shown.map((t) => displayCols(t))),
    rawCols: Math.max(0, ...texts.map((t) => {
      const trimmed = t.trimEnd();
      return displayCols(FRAME_TRAILED.exec(trimmed)?.[1] ?? trimmed);
    })),
    table: isTable(shown),
  };
}

/**
 * 선 글자로만 된 가로 구분선 줄(세로선 1~2칸 단독 줄 `  ┃` 는 제외). 가운데 짧은 이름표 하나는 낄 수 있다 —
 * 지난 입력을 ↑ 로 불러오면 Claude Code 가 입력창 위 테두리에 `─── History 76/77 ───` 처럼 적는다.
 */
export const RULE_LINE = /^\s*[\u2500-\u257F]{3,}(?: [^\u2500-\u257F]{1,40} [\u2500-\u257F]{3,})?(?:\s+\S{1,8})?\s*$/;
/** 반블록(▀▄▔▁)으로 그은 가로 띠(OpenCode 입력창 하단 테두리 `  ╹▀▀▀▀▀…` 등). 로고로 오인되지 않고 한 줄로 잘린다. */
export const BLOCK_RULE = /^\s*[\u2500-\u257F]?[\u2580\u2584\u2594\u2581]{15,}\s*$/;
/** OpenCode 입력창의 아랫테두리(`  ╹▀▀▀▀▀…`)와 왼쪽 세로 막대(`  ┃`). */
const OPENCODE_INPUT_BOTTOM = /^\s*[\u2579\u257B\u2502\u2503\u2514\u2570]\u2580{20,}\s*$/;
export const ACCENT_HEAD = /^ {0,6}[\u2502\u2503\u2551]/;
/** 입력창 테두리로 볼 가로줄: ─ 가 스무 개 넘는 줄(이름표는 낄 수 있다). 표의 테두리(┼ ┬ 가 섞인 줄)는 아니다. */
const INPUT_RULE = /^\u2500+(?: [^\u2500-\u257F]{1,40} \u2500+)?$/;
export function isInputRule(line: string): boolean {
  if (!INPUT_RULE.test(line)) return false;
  let count = 0;
  for (let i = 0; i < line.length; i += 1) {
    if (line.charCodeAt(i) === 0x2500 && ++count > 20) return true;
  }
  return false;
}
/** 입력창과 그 아래 꾸밈(상태줄·안내줄)이 차지할 수 있는 줄 수. */
export const FOOTER_REACH = 24;
/** 입력창이 없는 대화상자 화면 맨 아래에 붙는 상태줄을 찾을 최대 줄 수. */
const STATUS_REACH = 6;
/** 입력창 안의 글이 차지할 수 있는 줄 수. 두 가로줄이 이보다 멀면 입력창이 아니라 대화를 가르는 줄이다. */
export const INPUT_ROWS = 12;
/** 입력창의 첫 줄은 프롬프트 기호로 시작한다. 두 가로줄 사이가 이렇게 시작하지 않으면 입력창으로 보지 않는다. */
export const PROMPT_LINE = /^\s{0,2}[\u276f>\u203a\u00bb]/;
const STATUS_STRONG = /^(?:\s*[\u23F5\u23F8]{1,2}\s|\s*[\u251C\u2514]\u2500\s.*?\b(?:5h|7d)\b)|[\u2580-\u259F\u{1FB00}-\u{1FBFF}\uE0B0-\uE0D7]{2,}\s+.*(?:\u2502|\u251C\u2500|\u2514\u2500|\b(?:5h|7d|context)\b)/u;
const STATUS_CONT = /^(?:\s*[\u2580-\u259F\u{1FB00}-\u{1FBFF}\uE0B0-\uE0D7\s]+$|\s*[\u2580-\u259F\u{1FB00}-\u{1FBFF}\uE0B0-\uE0D7]{2,}\s+\S)/u;
const LOGO_CHARS = /[\u2580-\u259F\u{1FB00}-\u{1FBFF}]/gu;
const LOGO_ONLY = /^[\s\u2580-\u259F\u{1FB00}-\u{1FBFF}]+$/u;

/**
 * 입력창이 없는 화면(신뢰 확인 등 대화상자) 맨 아래에 Collie 상태줄이 남아 있으면 그 시작 줄을 찾는다.
 */
function statusFooterStart(lines: readonly string[]): number {
  let end = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i]!.trim() !== "") {
      end = i;
      break;
    }
  }
  if (end < 0) return -1;
  let start = end + 1;
  let sawStrong = false;
  for (let i = end; i >= Math.max(0, end - STATUS_REACH + 1); i -= 1) {
    const line = lines[i]!;
    if (line.trim() === "") break;
    if (STATUS_STRONG.test(line)) {
      sawStrong = true;
      start = i;
    } else if (sawStrong && STATUS_CONT.test(line)) {
      start = i;
    } else {
      break;
    }
  }
  return sawStrong ? start : -1;
}

/**
 * 입력창 아래의 꾸밈(상태줄·안내줄)이 시작하는 줄. 입력창을 확실히 찾지 못하면 -1.
 *
 * 데스크톱 폭에 맞춰 그린 상태줄은 좁은 미리보기에서 줄이 접혀 그림이 깨진다. 이 줄들은 접지 않고 한 줄씩,
 * 폭에 맞춰 줄여 넣고 넘치면 가로로 민다. 입력창이 없는 대화상자 화면이라도 맨 아래에 상태줄이 붙어 있으면 함께 잡는다.
 */
/** OpenCode 입력창 아랫테두리(`  ╹▀▀▀▀…`) 아래의 상태줄 시작 줄. 아니면 -1. */
export function openCodeFooterStart(lines: readonly string[]): number {
  const from = Math.max(0, lines.length - FOOTER_REACH);
  for (let i = lines.length - 1; i > from; i -= 1) {
    if (OPENCODE_INPUT_BOTTOM.test(lines[i]!) && ACCENT_HEAD.test(lines[i - 1]!)) return i + 1;
  }
  return -1;
}

export function footerStart(lines: readonly string[]): number {
  const rules: number[] = [];
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - FOOTER_REACH) && rules.length < 2; i -= 1) {
    if (isInputRule(lines[i]!.trim())) rules.push(i);
  }
  const [bottom, top] = rules;
  if (bottom !== undefined && top !== undefined && bottom - top <= INPUT_ROWS + 1) {
    const first = lines.slice(top + 1, bottom).find((l) => l.trim() !== "");
    if (first !== undefined && PROMPT_LINE.test(first)) return bottom + 1;
  }
  const oc = openCodeFooterStart(lines);
  if (oc >= 0) return oc;
  return statusFooterStart(lines);
}

/** blankColumns 로 뗀 열(drop)을 되돌려, 표시 칸(shownCol)의 원본 0-based 열을 구한다. */
export function undropCol(shownCol: number, drop?: readonly boolean[]): number {
  if (!drop) return shownCol;
  let shown = 0;
  for (let c = 0; c < drop.length; c += 1) {
    if (drop[c]) continue;
    if (shown === shownCol) return c;
    shown += 1;
  }
  return drop.length + (shownCol - shown);
}

/** 줄 접기 화면의 표시 칸(shownCol)을 원본 터미널의 1-based 셀 좌표(col, row)로 역매핑한다. */
export function mapFlowCell(origin: FlowOrigin, shownCol: number, trailed = false): { col: number; row: number } | null {
  if (origin.row <= 0 || shownCol < 0) return null;
  if (trailed && origin.trailCol !== undefined) {
    return { col: origin.col + undropCol(origin.trailCol + shownCol, origin.drop) + 1, row: origin.row };
  }
  if (origin.segs && origin.segs.length > 0) {
    let seg = origin.segs[0]!;
    for (let i = 1; i < origin.segs.length; i += 1) {
      if (origin.segs[i]!.startCol <= shownCol) seg = origin.segs[i]!;
      else break;
    }
    if (seg.row <= 0) return null;
    const lineShownCol = seg.srcCol + (shownCol - seg.startCol);
    return { col: seg.col + undropCol(lineShownCol, seg.drop) + 1, row: seg.row };
  }
  return { col: origin.col + undropCol(shownCol, origin.drop) + 1, row: origin.row };
}

/** 상자 줄: 세로선·모서리로 시작하고 상자 글자로 끝나는 줄(Claude Code 가 그리는 표, 상자에 든 대화상자). */
/** 윗테두리 뒤에 짧은 표시가 붙은 줄(Claude Code 의 플랜 승인 상자: `╭───╮ [-]`)도 상자 줄이다 — 빼면 그 줄만 상자 밖에서 화면 끝까지 그어진다.
 *  창이 상자보다 넓으면 표시는 창의 오른쪽 끝에 놓여 모서리와 여러 칸 떨어진다. 표시는 낱말 둘일 수도 있다(desk-look 의 복사 상자: `╭───╮ ⧉ copy`). */
const BOX_ROW = /^\s*(?:[\u2502\u2503\u2551\u256D\u2570\u250C\u2514\u251C\u2554\u255A\u2560][\s\S]*[\u2500-\u257F]|[\u256D\u250C\u2554][\u2500\u2550]+[\u256E\u2510\u2557] +[^\u2500-\u257F\s][^\u2500-\u257F]{0,23})\s*$/;
/** 외곽 테두리 없는 표의 머리글 구분선(예: `───┼───┼───`, `---+---`, `---|---`). */
export const TABLE_SEP = /^\s*(?:[─━═]|:?-{2,})[ :─━═-]*[┼╋╪╬+|│┃║][ :─━═-]*(?:[─━═]|-{2,}:?)[ :─━═┼╋╪╬+|│┃║-]*\s*$/;
const TABLE_JOINT_CHAR = /[┼╋╪╬+|│┃║]/;
const TABLE_COL_CHAR = /[|│┃║]/;
/** 상자 글자와 공백 말고 다른 글자가 있는 줄 — 가로줄만 이어진 묶음은 표가 아니다. */
const HAS_TEXT = /[^\s\u2500-\u257F]/;

/** 구분선 줄에서 열 교차점(┼ + | │ 등)이 놓인 표시 칸 위치들. */
function sepJointCols(text: string): number[] {
  const cols: number[] = [];
  let col = 0;
  let prev = 0;
  for (const ch of text) {
    const w = (prev = charCols(ch, prev));
    if (!w || ch === VS16) {
      col += w;
      continue;
    }
    if (TABLE_JOINT_CHAR.test(ch)) cols.push(col);
    col += w;
  }
  return cols;
}

/** 외곽 테두리 없는 표의 줄인지: 구분선이거나, 구분선의 교차점 칸에 세로 구분자(| │ ┃ ║)가 하나 이상 맞는다. */
function isBorderlessTableRow(text: string, jointCols: readonly number[]): boolean {
  if (TABLE_SEP.test(text)) return true;
  if (!text.trim() || !TABLE_COL_CHAR.test(text)) return false;
  let col = 0;
  let prev = 0;
  let j = 0;
  for (const ch of text) {
    const w = (prev = charCols(ch, prev));
    if (!w || ch === VS16) {
      col += w;
      continue;
    }
    while (j < jointCols.length && jointCols[j]! < col) j += 1;
    if (j < jointCols.length && jointCols[j] === col && TABLE_COL_CHAR.test(ch)) return true;
    if (j >= jointCols.length) break;
    col += w;
  }
  return false;
}

/**
 * 표처럼 칸이 맞아야 읽히는 상자·표 구간들 `[start, end)`. 상자 줄(`BOX_ROW`)이나 외곽선 없는 표(`TABLE_SEP` + 인접 열 구분자 줄)가
 * 둘 넘게 이어지고 그중에 글이 든 줄이 있으면 하나로 본다.
 * 줄을 접어 보이는 화면에서 이런 줄을 접으면 세로선이 흩어져 표가 깨진다 — 묶음째 접지 않고 폭에 맞춰 줄인다.
 */
export function gridRanges(lines: readonly string[], limit: number): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  // 외곽선 없는 표(agy·Markdown 스타일: `시나리오 | 장면/s` + `───┼───`)를 먼저 찾는다. 칸이 넓어 글이 여러 줄로 넘어간 표는
  // 마지막 칸이 빈 줄이 세로선으로 시작해 세로선으로 끝나 상자 줄로도 읽힌다 — 상자를 먼저 떼면 표 하나가 여러 묶음으로 쪼개져
  // 묶음마다 다른 크기로 그려졌다.
  let floor = 0;
  for (let k = 0; k < limit; k += 1) {
    if (!TABLE_SEP.test(lines[k]!)) continue;
    const joints = sepJointCols(lines[k]!);
    if (joints.length === 0) continue;
    let start = k;
    while (start > floor && isBorderlessTableRow(lines[start - 1]!, joints)) start -= 1;
    let end = k + 1;
    while (end < limit && isBorderlessTableRow(lines[end]!, joints)) end += 1;
    let text = false;
    for (let r = start; r < end; r += 1) {
      if (!TABLE_SEP.test(lines[r]!) && HAS_TEXT.test(lines[r]!)) {
        text = true;
        break;
      }
    }
    if (text && end - start >= 2) {
      ranges.push([start, end]);
      floor = end;
      k = end - 1;
    }
  }
  // 표 밖에서 상자 줄이 둘 넘게 이어진 묶음.
  const tables = ranges.length;
  let t = 0;
  let i = 0;
  while (i < limit) {
    while (t < tables && ranges[t]![1] <= i) t += 1;
    if (t < tables && ranges[t]![0] <= i) {
      i = ranges[t]![1];
      continue;
    }
    if (!BOX_ROW.test(lines[i]!)) {
      i += 1;
      continue;
    }
    const stop = t < tables ? ranges[t]![0] : limit;
    const start = i;
    let text = false;
    while (i < stop && BOX_ROW.test(lines[i]!)) {
      if (HAS_TEXT.test(lines[i]!)) text = true;
      i += 1;
    }
    if (text && i - start >= 2) ranges.push([start, i]);
  }
  if (tables && ranges.length > tables) ranges.sort((a, b) => a[0] - b[0]);
  return ranges;
}

/** 그림 자리만 든 줄(plainText 는 그림 칸을 공백으로 바꾼다). 양옆에 상자의 세로선은 있을 수 있다. 글이 섞인 줄은 아니다. */
const SHOT_ROW = /^\s*[\u2502\u2503\u2551]?\s+[\u2502\u2503\u2551]?\s*$/;
const SHOT_TOP = /^\s*[\u256D\u250C\u2554][\u2500\u2501\u2550]+[\u256E\u2510\u2557]\s*$/;
const SHOT_BOTTOM = /^\s*[\u2570\u2514\u255A][\u2500\u2501\u2550]+[\u256F\u2518\u255D]\s*$/;

/**
 * 그림(kitty 자리표시)이 놓인 줄 묶음들 `[start, end)`. 상자에 든 그림이면 위아래 테두리 줄까지 넣는다.
 * 그림은 한 줄이라도 접히면 조각나므로, 줄을 접는 화면에서 묶음째 폭에 맞춰 줄인다(TermScreen.draw).
 * 상자 안이 공백뿐이라 gridRanges 는 이 묶음을 상자로 보지 않는다(글이 든 상자만 찾는다).
 */
export function shotRanges(lines: ReadonlyArray<{ text: string; line: string }>, limit: number): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const shot = (i: number) => lines[i]!.line.includes(IMAGE_CELL) && SHOT_ROW.test(lines[i]!.text);
  for (let i = 0; i < limit; i += 1) {
    if (!shot(i)) continue;
    const start = i > 0 && SHOT_TOP.test(lines[i - 1]!.text) ? i - 1 : i;
    let end = i + 1;
    while (end < limit && shot(end)) end += 1;
    if (end < limit && SHOT_BOTTOM.test(lines[end]!.text)) end += 1;
    ranges.push([start, end]);
    i = end - 1;
  }
  return ranges;
}

/** 오른쪽 정렬용으로 보고 줄일 공백의 길이. */
const RIGHT_GAP = 8;
/** 상태줄 로고를 그리는 글자: 블록 글자와 Powerline 삼각형(agy 로고 아랫줄의 양 끝 \uE0BA·\uE0B8). STATUS_STRONG 과 같은 범위. */
const STATUS_LOGO_CHAR = /[\u2580-\u259F\u{1FB00}-\u{1FBFF}\uE0B0-\uE0D7]/u;
const STATUS_LOGO_HEAD = /^[\s\u2580-\u259F\u{1FB00}-\u{1FBFF}\uE0B0-\uE0D7]*$/u;

/** 상태줄 머리의 로고가 차지하는 칸 수. 앞쪽 몇 칸이 공백과 로고 글자뿐이고 로고 글자가 둘 넘으면 로고로 본다. */
export function logoCols(text: string): number {
  const head = [...text].slice(0, 16);
  let last = -1;
  let count = 0;
  head.forEach((ch, i) => {
    if (STATUS_LOGO_CHAR.test(ch)) {
      last = i;
      count += 1;
    }
  });
  if (count < 2 || !STATUS_LOGO_HEAD.test(head.slice(0, last + 1).join(""))) return 0;
  return last + 1;
}

/**
 * 로고 줄에 붙은 줄에서 그림이 끝나는 칸. 움직이는 컷은 블록이 아닌 글자(팔로 그린 · ~)를 그림 양옆에 붙이므로 logoCols 가
 * 로고로 보지 않는다 — 블록 하나뿐인 줄(발끝)도 마찬가지다. 로고 줄 곁에서는 마지막 블록에 붙은 글자까지를 그림으로 친다.
 */
export function artCols(text: string): number {
  const head = [...text].slice(0, 16);
  let last = -1;
  let count = 0;
  head.forEach((ch, i) => {
    if (STATUS_LOGO_CHAR.test(ch)) {
      last = i;
      count += 1;
    }
  });
  if (count < 1) return 0;
  while (last + 1 < head.length && head[last + 1]!.trim() !== "") last += 1;
  return last + 1;
}

/**
 * 상태줄 한 줄을 접어 보일 수 있게 편다: 앞의 cut 칸(로고)을 떼고, 오른쪽 정렬을 위한 긴 공백을 세 칸으로 줄인다.
 * 색상 코드는 하나도 버리지 않는다 — 줄이 끝날 때의 스타일이 원래와 같아야 다음 줄이 제 색으로 이어진다.
 */
export function unfoldLine(line: string, cut: number): string {
  let out = "";
  let col = 0;
  let gap = "";
  let spaces = 0;
  for (const [t] of line.matchAll(ANSI_TOKEN)) {
    if (t.startsWith("\x1b")) {
      if (spaces) gap += t;
      else out += t;
      continue;
    }
    const w = tokenCols(t);
    if (col < cut) {
      col += w;
      continue;
    }
    col += w;
    if (t === " ") {
      spaces += 1;
      gap += t;
      continue;
    }
    if (spaces) out += spaces >= RIGHT_GAP ? `   ${gap.replace(/ /g, "")}` : gap;
    gap = "";
    spaces = 0;
    out += t;
  }
  return out + gap.replace(/ /g, "");
}

/** 가로줄 글자. 상자의 위·아래 테두리에서는 이것이 안쪽의 빈칸 자리다. */
const RULE_CHAR = /[─━┄┅┈┉╌╍═]/;

/**
 * 상자 묶음의 모든 줄에서 빈칸(테두리 줄은 가로줄)인 칸이 RIGHT_GAP 넘게 이어지면, 세 칸만 남기고 뗄 칸 표시. 뗄 칸이 없으면 null.
 * Claude 는 오른쪽 끝에 값을 둔 상자(고친 파일 목록 등)를 pane 폭 가득 그려, 넓은 pane 을 좁은 곳에서 보면 하한 크기로도
 * 들어가지 않는다. 칸째로 떼므로 세로선은 그대로 맞는다.
 */
export function blankColumns(texts: readonly string[]): boolean[] | null {
  const cells = texts.map((text) => {
    const out: boolean[] = [];
    let prev = 0;
    for (const ch of text) {
      const w = (prev = charCols(ch, prev));
      if (!w) continue;
      out.push(ch !== VS16 && (ch === " " || RULE_CHAR.test(ch)));
      if (w === 2) out.push(false);
    }
    return out;
  });
  const width = Math.max(0, ...cells.map((c) => c.length));
  const drop = new Array<boolean>(width).fill(false);
  let any = false;
  for (let col = 0; col < width; ) {
    let end = col;
    while (end < width && cells.every((c) => end >= c.length || c[end])) end += 1;
    if (end - col >= RIGHT_GAP) {
      for (let i = col + 3; i < end; i += 1) drop[i] = true;
      any = true;
    }
    col = Math.max(end, col + 1);
  }
  return any ? drop : null;
}

/**
 * 칸이 맞아야 읽히는 표인지: 안쪽에 글 없는 가로줄(머리글 밑줄)이 있거나, 글 사이에 세로선이 있으면 표로 본다.
 * 그 밖의 상자(선택지 대화상자, 고친 파일 목록)는 글을 담은 틀일 뿐이다.
 */
export function isTable(texts: readonly string[]): boolean {
  if (texts.some((t) => TABLE_SEP.test(t))) return true;
  for (let i = 1; i < texts.length - 1; i += 1) {
    const t = texts[i]!;
    if (!HAS_TEXT.test(t) && /[\u2500\u2501\u2550\u253C\u254B\u256A]/.test(t)) return true;
    if (/\S\s+[\u2502\u2503\u2551]\s+\S/.test(t.trim().slice(1, -1))) return true;
  }
  return false;
}

/**
 * 상자 줄을 글과 오른쪽 테두리로 가른다: 테두리 앞 공백은 걷고(색상 코드는 글 쪽에 남아 테두리 색을 정한다), 테두리 뒤의
 * 공백도 버린다. 테두리가 없으면 [줄, ""].
 */
export function splitRightBorder(line: string): [string, string] {
  const tokens = [...line.matchAll(ANSI_TOKEN)].map((m) => m[0]);
  let last = tokens.length - 1;
  while (last >= 0 && (tokens[last]!.startsWith("\x1b") || tokens[last] === " ")) last -= 1;
  if (last < 0 || !/[\u2502\u2503\u2551\u256E\u256F\u2510\u2518\u2557\u255D]/.test(tokens[last]!)) return [line, ""];
  let text = last - 1;
  while (text >= 0 && (tokens[text]!.startsWith("\x1b") || tokens[text] === " ")) text -= 1;
  const body = tokens.slice(0, text + 1).join("") + tokens.slice(text + 1, last).filter((t) => t !== " ").join("");
  return [body, tokens.slice(last).filter((t) => t !== " ").join("")];
}

/** 접는 글 상자 줄의 머리: 왼쪽 세로선과 그 뒤 공백. 접힌 줄은 이 칸 뒤에서 이어진다(모두 한 칸 글자라 길이가 칸 수다). */
export const PANEL_HEAD = /^ *[\u2502\u2503\u2551] */;
/** 목록 머리(1. • - 등). 접힌 줄은 머리 뒤 글자에 맞춰 들여 쓴다. */
export const LIST_MARK = /^(?:[-*\u2022\u25E6\u25AA\u2023]|\d{1,3}[.)]) +/;
/** 오른쪽 테두리 글자. */
export const RIGHT_BORDER = /[\u2502\u2503\u2551\u256E\u256F\u2510\u2518\u2557\u255D]$/;
/** 세로선 칸이 이보다 넓으면(깊이 들여 쓴 줄) 나누지 않는다 — 휴대폰 폭에서 글 칸이 한두 글자로 좁아진다. */
export const PANEL_HANG_MAX = 24;

/** 줄에서 from 칸 뒤 첫 글자와 마지막 글자의 색·흐림. 넘긴 줄이면 앞줄 끝과 다음 줄 첫 글자가 같은 글이라 같다. */
function edgeLooks(line: string, from: number): [string, string] {
  let style: Style = {};
  let col = 0;
  let first = "";
  let last = "";
  for (const [t] of line.matchAll(ANSI_TOKEN)) {
    if (t.startsWith("\x1b")) {
      const sgr = /^\x1b\[([0-9;:]*)m$/.exec(t);
      if (sgr) style = applySgr(style, (sgr[1] || "0").split(/[;:]/).map((x) => Number(x) || 0));
      continue;
    }
    if (t !== " " && !RIGHT_BORDER.test(t)) {
      const look = `${style.fg ?? ""}|${style.dim ? 1 : 0}`;
      if (col >= from && !first) first = look;
      last = look;
    }
    col += tokenCols(t);
  }
  return [first, last];
}

/**
 * 넘쳐서 접을 글 상자의 줄들: shownLines(빈 칸 구간을 뗀 줄)에서 오른쪽 테두리 앞 공백을 걷고, 상자 폭 때문에 다음 줄로 넘긴 글은
 * 앞줄의 테두리 앞에 다시 이어 붙인다(붙은 줄은 null). 테두리는 줄 끝에 붙여 두고, 그리는 쪽(renderPanel)이 화면 오른쪽 끝에 세운다.
 * 넘긴 줄인지는 줄바꿈 규칙대로 가린다 — 다음 줄의 첫 낱말이 앞줄 끝 한 칸 뒤에 들어갈 자리가 없었고, 같은 들여쓰기로
 * 이어지며(목록이면 머리 뒤 글자에 맞춰), 목록 머리로 시작하지 않을 때. 그대로 두면 좁은 화면에서 넓은 상자의 줄 끝마다
 * 한두 낱말짜리 줄이 생긴다. 넘겼는지는 빈 칸을 떼기 전의 줄(lines)에서 잰다 — 뗀 줄에서는 상자 폭이 가장 긴 줄에 맞춰
 * 줄어, 짧은 줄도 끝에 닿은 것처럼 보인다.
 */
export function panelLinesMapped(lines: readonly string[], shownLines: readonly string[] = lines): PanelLinesResult {
  const out: Array<string | null> = [];
  const borders: string[] = [];
  const joins = new Map<number, PanelJoin[]>();
  let open = -1;
  let indent = 0;
  let end = 0;
  let edge = 0;
  let tail = "";
  lines.forEach((line, i) => {
    const text = plain(line).trimEnd();
    const head = PANEL_HEAD.exec(text);
    if (!head || !RIGHT_BORDER.test(text)) {
      out.push(shownLines[i]!);
      borders.push("");
      open = -1;
      return;
    }
    const [shown, right] = splitRightBorder(shownLines[i]!);
    borders.push(right);
    // Kitty 인라인 이미지 줄은 공백 없는 같은 색 문자열이라 다음 줄과 한 문단으로 이어 붙으면
    // 이미지 8줄이 1줄로 뭉개져 오버레이가 1줄만 그려진다 — 이미지 줄은 절대 이어 붙이지 않는다.
    if (line.includes(IMAGE_CELL)) {
      out.push(shown);
      open = -1;
      return;
    }
    const hang = head[0].length;
    const body = text.slice(hang, -1).trimEnd();
    const mark = LIST_MARK.exec(body)?.[0].length ?? 0;
    const border = displayCols(text) - 1;
    const bodyEnd = hang + displayCols(body);
    const word = displayCols(body.split(" ")[0]!);
    // 색·흐림이 바뀌면 다른 글이다 — 미리보기를 끊은 자리의 "Show all · N more lines", 꽉 찬 제목 밑의 부제.
    const [first, last] = edgeLooks(line, hang);
    if (open >= 0 && body && !mark && hang === indent && end + 1 + word > edge && first === tail) {
      const srcCol = PANEL_HEAD.exec(plain(shown))?.[0].length ?? 0;
      const [lead, rest] = splitColumns(shown, srcCol);
      const startCol = rawDisplayCols(plain(out[open]!)) + 1;
      let list = joins.get(open);
      if (!list) joins.set(open, (list = []));
      list.push({ startCol, lineIdx: i, srcCol });
      out[open] += ` ${lead.match(/\x1b[^a-zA-Z]*[a-zA-Z]/g)?.join("") ?? ""}${rest}`;
      out.push(null);
    } else {
      out.push(shown);
      open = body ? out.length - 1 : -1;
      indent = hang + mark;
    }
    end = bodyEnd;
    // 상자 안쪽은 테두리 앞의 한 칸(여백) 전까지다.
    edge = border - 1;
    tail = last;
  });
  return { lines: out.map((line, i) => (line === null ? null : line + borders[i]!)), joins };
}

export function panelLines(lines: readonly string[], shownLines: readonly string[] = lines): Array<string | null> {
  return panelLinesMapped(lines, shownLines).lines;
}

/** 글 상자의 위·아래 테두리와 가름줄(╭───╮ ╰───╯ ├───┤): 양 끝 모서리 사이의 가로줄만 화면 폭에 맞춰 자른다. */
export const FRAME_ROW = /^ *[\u256D\u2570\u250C\u2514\u2554\u255A\u251C\u255F\u2560\u2523].*[\u256E\u256F\u2510\u2518\u2557\u255D\u2524\u2562\u2563\u252B]$/;
export const FRAME_HEAD = /^ *./u;
/**
 * 테두리 줄 뒤에 상자 밖의 글이 같은 줄에 이어진 것(╭───╮      [-]). 넓은 창에서 상자 오른쪽 빈 곳에 놓인 표시가 테두리 줄과
 * 한 줄을 쓴다. 그대로 두면 테두리 줄로 읽히지 않아 오른쪽 모서리가 화면 밖으로 잘린다.
 */
export const FRAME_TRAILED = /^( *[\u256D\u2570\u250C\u2514\u2554\u255A\u251C\u255F\u2560\u2523].*?[\u256E\u256F\u2510\u2518\u2557\u255D\u2524\u2562\u2563\u252B]) +[^\u2500-\u257F\s][^\u2500-\u257F]*$/;

/** 줄에서 drop 으로 표시한 칸의 글자를 뗀다. 색상 코드는 그대로 둔다. */
export function dropColumns(line: string, drop: readonly boolean[]): string {
  let out = "";
  let col = 0;
  let kept = true;
  for (const [t] of line.matchAll(ANSI_TOKEN)) {
    if (t.startsWith("\x1b")) {
      out += t;
      continue;
    }
    const w = tokenCols(t);
    if (w) {
      kept = !drop[col];
      col += w;
    }
    if (kept) out += t;
  }
  return out;
}

/**
 * 왼쪽 세로 막대(`  ┃`) 뒤에 배경색 공백이 RIGHT_GAP 이상 깔려 있던 카드·입력창 줄(OpenCode 등)에서,
 * trimTrailing 이 떼어 낸 꼬리의 채움 배경색을 돌려준다. 해당하지 않으면 undefined.
 */
export function trailingCardBg(trimmed: string, tail: string, start: Style): string | undefined {
  if (tail.length < RIGHT_GAP) return undefined;
  if (!trimmed.includes("\u2503") && !trimmed.includes("\u2502") && !trimmed.includes("\u2551")) return undefined;
  const plainTrimmed = plainText(trimmed);
  const head = ACCENT_HEAD.exec(plainTrimmed);
  if (!head) return undefined;
  // 오른쪽도 상자 테두리로 닫힌 표·대화상자 줄은 제외한다.
  const endTrimmed = plainTrimmed.trimEnd();
  if (endTrimmed.length > head[0].length && RIGHT_BORDER.test(endTrimmed)) return undefined;
  let style = trimmed.includes("\x1b") ? tailStyle(start, trimmed) : start;
  let run = 0;
  let bg: string | undefined;
  let last = 0;
  const step = (chunk: string): string | undefined => {
    if (!chunk) return undefined;
    if (style.bg && chunk.trim() === "") {
      if (style.bg === bg) run += chunk.length;
      else {
        bg = style.bg;
        run = chunk.length;
      }
      if (run >= RIGHT_GAP) return bg;
    } else {
      bg = undefined;
      run = 0;
    }
    return undefined;
  };
  for (const m of tail.matchAll(ESCAPE)) {
    const hit = step(tail.slice(last, m.index));
    if (hit) return hit;
    last = m.index + m[0].length;
    if (m[2] === "m") style = applySgr(style, (m[1] || "0").split(/[;:]/).map((x) => Number(x) || 0));
  }
  return step(tail.slice(last));
}

/** 왼쪽에 블록·배경 로고를 두고 오른쪽에 소개 글을 나란히 배치한 시작 배너 구간들 `[start, end)` 을 찾는다. */
export function bannerRanges(lines: ReadonlyArray<{ text: string; bgLogo?: boolean }>, limit: number): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const kind = (row: { text: string; bgLogo?: boolean }): "none" | "logo" | "banner" => {
    const t = row.text;
    if (BLOCK_RULE.test(t)) return "none";
    const head = t.slice(0, 30);
    const blockCount = head.match(LOGO_CHARS)?.length ?? 0;
    const hasLogo = blockCount >= 2 || row.bgLogo === true;
    if (!hasLogo) return "none";
    const onlyLogo = t.trim() === "" ? row.bgLogo === true : LOGO_ONLY.test(t);
    return onlyLogo ? "logo" : "banner";
  };

  let i = 0;
  while (i < limit) {
    const k = kind(lines[i]!);
    if (k === "none") {
      i += 1;
      continue;
    }
    const start = i;
    let hasBannerText = k === "banner";
    let count = 1;
    i += 1;
    while (i < limit) {
      const next = kind(lines[i]!);
      if (next !== "none") {
        if (next === "banner") hasBannerText = true;
        count += 1;
        i += 1;
        continue;
      }
      // 로고 위아래 조각 사이에 빈 줄 하나가 끼어도 같은 배너로 묶는다.
      if (lines[i]!.text.trim() === "" && i + 1 < limit && kind(lines[i + 1]!) !== "none") {
        count += 1;
        i += 1;
        continue;
      }
      break;
    }
    if (hasBannerText && count >= 2) ranges.push([start, i]);
  }
  return ranges;
}
