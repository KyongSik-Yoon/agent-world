// 좌우로 나뉜 화면: 구분선·배경색으로 나뉜 두 창과 글 옆에 선 상자를 찾아, 따로 그리거나 위아래로 쌓을 수 있게 가른다.
//
// 줄마다 재는 값은 부르는 쪽이 든 StackPaneCaches 에 기억한다 — 한 줄만 바뀐 화면에서 나머지 줄을 다시 재지 않는다.
import { applySgr, charCols, displayCols, ESCAPE, plain, SGR_TAIL, splitAtCol, splitColumns, type Style, VS16 } from "./term-ansi.ts";
import type { FlowOrigin } from "./term-layout.ts";

/** 선행 ANSI 코드를 건너뛴 첫 가시 글자가 세로 구분선(│┃║)인지. */
function startsWithDivider(s: string): boolean {
  let i = 0;
  const len = s.length;
  while (i < len && s.charCodeAt(i) === 0x1b) {
    const next = s.charCodeAt(i + 1);
    if (next === 0x5b) {
      let j = i + 2;
      while (j < len) {
        const b = s.charCodeAt(j);
        j += 1;
        if (b >= 0x40 && b <= 0x7e) break;
      }
      i = j;
    } else if (next === 0x5d) {
      let j = i + 2;
      while (j < len) {
        const b = s.charCodeAt(j);
        if (b === 0x07) {
          j += 1;
          break;
        }
        if (b === 0x1b && s.charCodeAt(j + 1) === 0x5c) {
          j += 2;
          break;
        }
        j += 1;
      }
      i = j;
    } else {
      i = Math.min(len, i + 2);
    }
  }
  if (i >= len) return false;
  const c = s.charCodeAt(i);
  return c === 0x2502 || c === 0x2503 || c === 0x2551;
}

/** 첫 가시 글자 전에 SGR 초기화(\x1b[0m 또는 \x1b[m)가 나오는지 — 앞 조각의 끝 스타일을 이어받지 않아도 된다. */
export function startsWithReset(s: string): boolean {
  let i = 0;
  const len = s.length;
  while (i < len && s.charCodeAt(i) === 0x1b) {
    const next = s.charCodeAt(i + 1);
    if (next === 0x5b) {
      let j = i + 2;
      while (j < len) {
        const b = s.charCodeAt(j);
        j += 1;
        if (b >= 0x40 && b <= 0x7e) {
          if (b === 0x6d) {
            const p = s.slice(i + 2, j - 1);
            if (p === "" || p === "0") return true;
          }
          break;
        }
      }
      i = j;
    } else if (next === 0x5d) {
      let j = i + 2;
      while (j < len) {
        const b = s.charCodeAt(j);
        if (b === 0x07) {
          j += 1;
          break;
        }
        if (b === 0x1b && s.charCodeAt(j + 1) === 0x5c) {
          j += 2;
          break;
        }
        j += 1;
      }
      i = j;
    } else {
      i = Math.min(len, i + 2);
    }
  }
  return false;
}

export interface SplitRegion {
  col: number;
  start: number;
  end: number;
  pairs: Array<[string, string]>;
}

function hasDividerChar(line: string): boolean {
  return line.includes("│") || line.includes("┃") || line.includes("║");
}

/**
 * 칸 지킴 화면에서 세로로 나뉜 구간(desk-look·플랜 옆 창)을 찾는다.
 * 직전 프레임의 분할 칸(hintCol)이 유지되면 전체 구분선 탐색을 건너뛰고 한 번의 스캔으로 가른다.
 * `caches` 가 주어지면 `paneLines` 행 캐시를 공유하고, 변경된 줄에 구분선·이음매 변화가 없을 때 직전 판정(`null` 포함)을 재사용한다.
 */
export function findSplitRegion(lines: readonly string[], hintCol: number, caches?: StackPaneCaches): SplitRegion | null {
  const minRows = Math.max(SPLIT_MIN_ROWS, Math.ceil(lines.length * SPLIT_SHARE));
  const memo = caches?.splitMemo;
  if (memo && memo.hintCol === hintCol && memo.lines.length === lines.length) {
    let reusable = true;
    const prevRes = memo.result;
    for (let i = 0; i < lines.length; i += 1) {
      const cur = lines[i]!;
      const prev = memo.lines[i]!;
      if (cur === prev) continue;
      if (prevRes) {
        // 분할 구간 안의 줄이 바뀌면 pairs 를 갱신해야 한다.
        if (i >= prevRes.start && i < prevRes.end) {
          reusable = false;
          break;
        }
        if (memo.hasDiv[i] || hasDividerChar(cur)) {
          reusable = false;
          break;
        }
        if ((i === prevRes.start - 1 || i === prevRes.end) && TABLE_JOINT.test(charAt(plain(cur), prevRes.col))) {
          reusable = false;
          break;
        }
      } else {
        if (memo.hasDiv[i] || hasDividerChar(cur) || memo.hasJoint[i]) {
          reusable = false;
          break;
        }
        if (memo.withBar >= minRows && cur.length * 2 > memo.maxCols && displayCols(plain(cur)) > memo.maxCols) {
          reusable = false;
          break;
        }
      }
    }
    if (reusable) {
      memo.lines = lines.slice();
      return prevRes;
    }
  }

  let withBar = 0;
  const hasDiv = caches ? new Uint8Array(lines.length) : undefined;
  const hasJoint = caches ? new Uint8Array(lines.length) : undefined;
  for (let i = 0; i < lines.length; i += 1) {
    const l = lines[i]!;
    if (hasDividerChar(l)) {
      withBar += 1;
      if (hasDiv) hasDiv[i] = 1;
    }
    if (hasJoint && TABLE_JOINT.test(l)) hasJoint[i] = 1;
  }
  const saveMemo = (result: SplitRegion | null, maxCols: number): SplitRegion | null => {
    if (caches && hasDiv && hasJoint) {
      caches.splitMemo = { hintCol, lines: lines.slice(), hasDiv, hasJoint, withBar, maxCols, result };
    }
    return result;
  };
  if (withBar < minRows) return saveMemo(null, 0);

  const isJoint = (idx: number, col: number, plainTextLine?: string): boolean => {
    const line = lines[idx];
    if (!line) return false;
    return TABLE_JOINT.test(charAt(plainTextLine ?? plain(line), col));
  };

  if (hintCol >= SPLIT_MIN_SIDE) {
    let runStart = -1;
    let bestStart = 0;
    let bestEnd = 0;
    const all: Array<[string, string] | undefined> = new Array(lines.length);
    for (let i = 0; i < lines.length; i += 1) {
      const l = lines[i]!;
      const has = hasDiv ? hasDiv[i] === 1 : hasDividerChar(l);
      if (has) {
        const pair = splitAtCol(l, hintCol);
        if (startsWithDivider(pair[1])) {
          all[i] = pair;
          if (runStart < 0) runStart = i;
          if (i + 1 - runStart > bestEnd - bestStart) {
            bestStart = runStart;
            bestEnd = i + 1;
          }
          continue;
        }
      }
      runStart = -1;
    }
    if (bestEnd - bestStart >= minRows && !isJoint(bestStart - 1, hintCol) && !isJoint(bestEnd, hintCol)) {
      const pairs: Array<[string, string]> = [];
      for (let i = bestStart; i < bestEnd; i += 1) pairs.push(all[i]!);
      return saveMemo({ col: hintCol, start: bestStart, end: bestEnd, pairs }, 0);
    }
  }

  const prevPaneLines = caches?.paneLines;
  const seen = caches ? new Map<string, PaneLine>() : undefined;
  const infos = new Array<PaneLine>(lines.length);
  let width = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    let info = seen?.get(line) ?? prevPaneLines?.get(line);
    if (!info) {
      const text = plain(line);
      const [at, cols] = dividerCols(text);
      info = { text, at, cols };
    }
    seen?.set(line, info);
    infos[i] = info;
    if (info.cols > width) width = info.cols;
  }
  if (caches && seen) caches.paneLines = seen;

  const runs = new Map<number, number>();
  let best = { col: -1, start: 0, end: 0 };
  for (let i = 0; i < infos.length; i += 1) {
    const at = infos[i]!.at;
    const here = new Set<number>();
    for (const c of at) if (c >= SPLIT_MIN_SIDE && c < width - SPLIT_MIN_SIDE) here.add(c);
    for (const c of [...runs.keys()]) if (!here.has(c)) runs.delete(c);
    for (const c of here) {
      const start = runs.get(c) ?? i;
      runs.set(c, start);
      if (i + 1 - start > best.end - best.start) best = { col: c, start, end: i + 1 };
    }
  }
  const { col, start, end } = best;
  if (col < 0 || end - start < minRows) return saveMemo(null, width);
  if (isJoint(start - 1, col, infos[start - 1]?.text) || isJoint(end, col, infos[end]?.text)) return saveMemo(null, width);
  const pairs: Array<[string, string]> = [];
  let boxed = 0;
  for (let i = start; i < end; i += 1) {
    const pair = splitAtCol(lines[i]!, col);
    pairs.push(pair);
    if (BOXED_OPEN.test(plain(pair[0]))) boxed += 1;
  }
  if (boxed * 2 > end - start) return saveMemo(null, width);
  return saveMemo({ col, start, end, pairs }, width);
}

/** 세로로 나뉜 창의 구분선 글자. */
const DIVIDER = /[\u2502\u2503\u2551]/;
/** 오른쪽 창 끝의 스크롤 막대 글자. 줄을 접으면 엉뚱한 자리에 흩어지므로 뗀다. */
const SCROLL_TRACK = /[\u2502\u2503\u2588\u2590\u258C\u2595\u258F]/;
/** 구분선으로 볼 최소 높이: 화면 줄의 이만큼 넘게 같은 칸에 이어져야 한다(표의 세로선은 가로줄에서 끊기고 짧다). */
const SPLIT_SHARE = 0.4;
const SPLIT_MIN_ROWS = 8;
/** 양쪽 창이 이보다 좁으면 나뉜 창으로 보지 않는다. */
const SPLIT_MIN_SIDE = 20;
const SGR_ONLY = /\x1b\[[0-9;:]*m/g;
/** 바탕색만 거는 색상 코드. */
const BG_CODE = /\x1b\[48;(?:2;\d+;\d+;\d+|5;\d+)m/g;

/** 줄에서 구분선 글자가 있는 칸들과 줄의 칸 수. */
function dividerCols(text: string): [number[], number] {
  const at: number[] = [];
  let col = 0;
  let prev = 0;
  for (const ch of text) {
    const w = (prev = charCols(ch, prev));
    if (w && DIVIDER.test(ch)) at.push(col);
    col += w;
  }
  return [at, col];
}

/** 상자 글자와, 그 가운데 곧은 가로줄·세로줄. 곧은 줄이 아닌 상자 글자가 모서리·이음매다. */
const TABLE_JOINT = /[\u2500-\u257F]/;
const STRAIGHT = /[\u2500-\u250B\u254C-\u2551\u2574-\u257F]/;

/** 그 칸에 놓인 글자(없으면 ""). 곧은 줄은 ""로 돌려, 남는 상자 글자가 모서리·이음매뿐이게 한다. */
function charAt(text: string, col: number): string {
  let at = 0;
  let prev = 0;
  for (const ch of text) {
    const w = (prev = charCols(ch, prev));
    if (!w || ch === VS16) {
      at += w;
      continue;
    }
    if (at === col) return STRAIGHT.test(ch) ? "" : ch;
    if (at > col) return "";
    at += w;
  }
  return "";
}

/** 구분선 왼쪽이 상자 테두리로 시작해 닫히지 않은 채 구분선에 닿는 줄 — 그 세로선은 상자에 든 표의 안쪽 선이다. */
const BOXED_OPEN = /^\s*[\u2502\u2503\u2551\u251C\u2560\u256D\u2570\u250C\u2514](?![\s\S]*[\u2502\u2503\u2551\u2524\u2563\u256E\u256F\u2510\u2518]\s*$)/;
/** 나뉜 화면에서 줄 하나를 구분선 칸에서 가른 것. */
interface PaneCut {
  col: number;
  /** 화면의 칸 수 — 오른쪽 끝의 스크롤 막대를 뗄지가 여기에 달렸다. */
  width: number;
  left: string;
  right: string;
  /** 왼쪽 창이 상자 테두리로 시작하는가(상자에 든 표의 안쪽 세로선을 가릴 때). */
  boxed: boolean;
  /** 오른쪽 창에 깔린 바탕색 코드들. */
  bgs: string[];
  blank: boolean;
  /** 가장 많이 쓰인 바탕을 걷어 낸 오른쪽 창의 줄과, 그때 걷은 바탕. */
  bare?: { surface: string | undefined; line: string };
}

/** 줄 하나에서 재 둔 것. 같은 줄은 그리기마다 같은 글로 돌아오므로 다시 재지 않는다. */
interface PaneLine {
  text: string;
  /** 구분선 글자가 있는 칸들과 줄의 칸 수. */
  at: number[];
  cols: number;
  cut?: PaneCut;
}

interface SplitMemo {
  hintCol: number;
  lines: readonly string[];
  hasDiv: Uint8Array;
  hasJoint: Uint8Array;
  withBar: number;
  maxCols: number;
  result: SplitRegion | null;
}

/** stackPanes / stackBgSidebar / findSplitRegion 이 TermScreen 인스턴스별로 유지하는 줄 분석 캐시. */
export interface StackPaneCaches {
  paneLines: Map<string, PaneLine>;
  bgPaneLines: Map<string, BgPaneLine>;
  splitMemo?: SplitMemo;
}

export function createStackPaneCaches(): StackPaneCaches {
  return { paneLines: new Map(), bgPaneLines: new Map() };
}

function cutPane(line: string, info: PaneLine, col: number, width: number): PaneCut {
  const [head, rest] = splitColumns(line, col);
  const [bar, tail] = splitColumns(rest, 1);
  // 오른쪽 창의 글은 줄 앞에서 이어지던 스타일로 시작해야 한다 — 앞쪽의 색상 코드를 차례로 다시 건다.
  let right = `\x1b[0m${(head + bar).match(SGR_ONLY)?.join("") ?? ""}${tail}`;
  const shown = plain(tail).trimEnd();
  const last = shown.at(-1) ?? "";
  if (SCROLL_TRACK.test(last) && col + 1 + displayCols(shown) === info.cols && info.cols === width) {
    right = splitColumns(right, displayCols(shown) - 1)[0];
  }
  return {
    col,
    width,
    left: head,
    right,
    // 테두리는 구분선 왼쪽에서 찾는다: 왼쪽 창이 빈 줄(오른쪽 창만 찬 줄)은 공백 뒤 첫 글자가 바로 그 세로선이라,
    // 줄 전체에서 찾으면 나뉜 화면을 표로 잘못 읽는다.
    // 구분선에 닿기 전에 닫힌 상자(왼쪽 창 안의 대화상자·인용 상자)는 세지 않는다 — 왼쪽 창에 긴 상자가 뜨면 나뉜 화면을
    // 표로 읽어, 두 창의 글이 다시 한 줄씩 섞였다.
    boxed: BOXED_OPEN.test(splitColumns(info.text, col)[0]),
    bgs: right.match(BG_CODE) ?? [],
    blank: plain(right).trim() === "",
  };
}

/**
 * 세로로 나뉜 화면(Claude Code 가 오른쪽에 플랜 보기 창을 띄운 것 등)을 줄 접는 화면에서 볼 수 있게 위아래로 쌓는다.
 * 그대로 접으면 왼쪽 창 줄 뒤에 오른쪽 창 줄이 이어 붙어 접혀, 두 창의 글이 한 줄씩 엇갈려 섞인다. 같은 칸의 세로선이
 * 화면의 SPLIT_SHARE 넘게 이어지는 구간을 찾아, 오른쪽 창을 위에, 왼쪽 창을 아래에 둔다 — 아래에 붙여 보는 미리보기와
 * 전체 화면의 끝이 왼쪽 창(대화)의 끝과 그 밑의 입력창으로 이어진다. 나뉜 화면이 아니면 null.
 *
 * 그리기마다 불린다. 줄마다 재는 것(색상 코드를 뺀 글, 구분선 칸, 가른 양쪽)은 줄에 적어 두고 다시 쓴다 — 스피너 한 줄만
 * 바뀐 화면에서 모든 줄을 다시 재면 넓은 pane(302칸 × 85줄)에 6ms 가 들었다.
 */
/** 배경색으로 구분된 오른쪽 사이드바(OpenCode 등)에서 한 줄의 오른쪽 끝 배경 정보. */
interface BgPaneLine {
  cols: number;
  endBg?: string;
  bgStart: number;
  cut?: { col: number; left: string; right: string; bgs: string[]; blank: boolean; bare?: { surface: string | undefined; line: string } };
}

/**
 * 줄 끝(꼬리 SGR 코드 제외)에 24비트/256색 배경(`\x1b[48;`)이 남아 있고,
 * 그 앞쪽에도 최소 왼쪽 창 분량의 표시 글자가 있는지 빠르게 가른다.
 * diff·코드블록·인라인 강조처럼 `\x1b[48;` 가 많아도 오른쪽 끝 사이드바가 아닌 화면에서
 * 매 프레임 전체 줄에 `scanBgEdge()` 를 돌리지 않게 한다.
 */
export function hasTrailingBg(line: string): boolean {
  let end = line.length;
  while (end > 0 && line.charCodeAt(end - 1) === 109) {
    const at = line.lastIndexOf("\x1b[", end - 1);
    if (at < 0 || !SGR_TAIL.test(line.slice(at, end))) break;
    end = at;
  }
  if (end === 0) return false;
  const bgIdx = line.lastIndexOf("\x1b[48;", end - 1);
  if (bgIdx < SPLIT_MIN_SIDE / 2) return false;
  const bgEnd = line.indexOf("m", bgIdx + 5);
  if (bgEnd < 0 || bgEnd + 1 >= end) return false;
  for (let p = line.indexOf("\x1b[", bgEnd + 1); p >= 0 && p < end; p = line.indexOf("\x1b[", p + 2)) {
    const c2 = line.charCodeAt(p + 2);
    if (c2 === 109) return false; // \x1b[m
    if (c2 === 48) {
      const c3 = line.charCodeAt(p + 3);
      if (c3 === 109) return false; // \x1b[0m
      if (c3 === 59) {
        const m = line.indexOf("m", p + 4);
        if (m > 0 && m < end && !line.slice(p + 3, m).includes(";48;")) return false;
      }
    } else if (c2 === 52 && line.charCodeAt(p + 3) === 57 && line.charCodeAt(p + 4) === 109) {
      return false; // \x1b[49m
    }
  }
  let visible = 0;
  for (let i = 0; i < bgIdx; i += 1) {
    if (line.charCodeAt(i) === 27) {
      const next = line.charCodeAt(i + 1);
      if (next === 91) {
        i += 2;
        while (i < bgIdx) {
          const c = line.charCodeAt(i);
          if (c >= 0x40 && c <= 0x7e) break;
          i += 1;
        }
      } else if (next === 93) {
        i += 2;
        while (i < bgIdx) {
          const c = line.charCodeAt(i);
          if (c === 7) break;
          if (c === 27 && line.charCodeAt(i + 1) === 92) {
            i += 1;
            break;
          }
          i += 1;
        }
      } else {
        i += 1;
      }
      continue;
    }
    if (++visible >= SPLIT_MIN_SIDE / 2) return true;
  }
  return false;
}

function scanBgEdge(line: string): BgPaneLine {
  let style: Style = {};
  let col = 0;
  let lastBg: string | undefined;
  let bgStart = -1;
  let last = 0;
  const walk = (chunk: string) => {
    if (!chunk) return;
    let prev = 0;
    let w = 0;
    for (const ch of chunk) {
      const cw = (prev = charCols(ch, prev));
      w += cw;
    }
    if (!w) return;
    if (style.bg !== lastBg) {
      bgStart = style.bg ? col : -1;
      lastBg = style.bg;
    }
    col += w;
  };
  for (const m of line.matchAll(ESCAPE)) {
    walk(line.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[2] === "m") style = applySgr(style, (m[1] || "0").split(/[;:]/).map((x) => Number(x) || 0));
  }
  walk(line.slice(last));
  return { cols: col, endBg: lastBg, bgStart };
}

/**
 * 세로 구분선 문자 없이 배경색만으로 오른쪽 사이드바를 구분하는 화면(OpenCode 등)을 위아래로 쌓는다.
 * 모든 줄의 같은 열(SPLIT_MIN_SIDE 이상)부터 오른쪽 끝까지 동일한 배경색이 화면 높이의 SPLIT_SHARE 넘게 이어지면 사이드바로 본다.
 */
function stackBgSidebar(lines: readonly string[], outOrigins?: FlowOrigin[], caches?: StackPaneCaches): string[] | null {
  const minRows = Math.max(SPLIT_MIN_ROWS, Math.ceil(lines.length * SPLIT_SHARE));
  let withBg = 0;
  for (let i = 0; i < lines.length; i += 1) if (hasTrailingBg(lines[i]!)) withBg += 1;
  if (withBg < minRows) {
    caches?.bgPaneLines.clear();
    return null;
  }
  const prevBgLines = caches?.bgPaneLines;
  const seen = new Map<string, BgPaneLine>();
  const infos = lines.map((line) => {
    let info = seen.get(line) ?? prevBgLines?.get(line);
    if (!info) info = scanBgEdge(line);
    seen.set(line, info);
    return info;
  });
  if (caches) caches.bgPaneLines = seen;
  let width = 0;
  for (const info of infos) if (info.cols > width) width = info.cols;
  if (width < SPLIT_MIN_SIDE * 2) return null;

  const counts = new Map<string, number>();
  let bestCol = -1;
  let bestBg = "";
  let bestCount = 0;
  for (const info of infos) {
    if (info.cols !== width || !info.endBg || info.bgStart < SPLIT_MIN_SIDE || width - info.bgStart < SPLIT_MIN_SIDE) continue;
    const key = `${info.bgStart}|${info.endBg}`;
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    if (n > bestCount) {
      bestCount = n;
      bestCol = info.bgStart;
      bestBg = info.endBg;
    }
  }
  if (bestCol < 0 || bestCount < minRows) return null;

  // 후보 열(bestCol)에서 오른쪽 창이 연속되는 가장 긴 구간을 찾는다.
  let runStart = -1;
  let start = 0;
  let end = 0;
  for (let i = 0; i < infos.length; i += 1) {
    const info = infos[i]!;
    const ok = info.cols === width && info.endBg === bestBg && info.bgStart >= bestCol;
    if (ok) {
      if (runStart < 0) runStart = i;
      if (i + 1 - runStart > end - start) {
        start = runStart;
        end = i + 1;
      }
    } else {
      runStart = -1;
    }
  }
  if (end - start < minRows) return null;

  const cuts: NonNullable<BgPaneLine["cut"]>[] = [];
  for (let i = start; i < end; i += 1) {
    const info = infos[i]!;
    if (info.cut?.col !== bestCol) {
      const [head, tail] = splitColumns(lines[i]!, bestCol);
      const right = startsWithReset(tail) ? tail : `\x1b[0m${head.match(SGR_ONLY)?.join("") ?? ""}${tail}`;
      info.cut = { col: bestCol, left: head, right, bgs: right.match(BG_CODE) ?? [], blank: plain(right).trim() === "" };
    }
    cuts.push(info.cut);
  }
  const bgs = new Map<string, number>();
  for (const cut of cuts) for (const code of cut.bgs) bgs.set(code, (bgs.get(code) ?? 0) + 1);
  const surface = [...bgs].sort((a, b) => b[1] - a[1])[0]?.[0];
  let from = 0;
  let to = cuts.length;
  while (to > from && cuts[to - 1]!.blank) to -= 1;
  while (from < to && cuts[from]!.blank) from += 1;
  const right = cuts.slice(from, to).map((cut) => {
    if (cut.bare?.surface !== surface || !cut.bare) cut.bare = { surface, line: surface ? cut.right.split(surface).join("\x1b[49m") : cut.right };
    return cut.bare.line;
  });
  if (outOrigins) {
    for (let i = 0; i < start; i += 1) outOrigins.push({ row: i + 1, col: 0 });
    for (let k = from; k < to; k += 1) outOrigins.push({ row: start + k + 1, col: bestCol });
    if (right.length) outOrigins.push({ row: 0, col: 0 });
    for (let k = 0; k < cuts.length; k += 1) outOrigins.push({ row: start + k + 1, col: 0 });
    for (let i = end; i < lines.length; i += 1) outOrigins.push({ row: i + 1, col: 0 });
  }
  const sep = right.length ? [`\x1b[0m\x1b[2m${"─".repeat(24)}\x1b[0m`] : [];
  return [...lines.slice(0, start), ...right, ...sep, ...cuts.map((cut) => cut.left), ...lines.slice(end)];
}

export function stackPanes(lines: readonly string[], outOrigins?: FlowOrigin[], caches?: StackPaneCaches): string[] | null {
  if (lines.filter((l) => l.includes("│") || l.includes("┃") || l.includes("║")).length < SPLIT_MIN_ROWS) {
    caches?.paneLines.clear();
    return stackBgSidebar(lines, outOrigins, caches);
  }
  const prevPaneLines = caches?.paneLines;
  const seen = new Map<string, PaneLine>();
  const infos = lines.map((line) => {
    let info = seen.get(line) ?? prevPaneLines?.get(line);
    if (!info) {
      const text = plain(line);
      const [at, cols] = dividerCols(text);
      info = { text, at, cols };
    }
    seen.set(line, info);
    return info;
  });
  if (caches) caches.paneLines = seen;
  const width = Math.max(0, ...infos.map((info) => info.cols));
  // 칸마다 지금 이어지는 줄 수를 세며 가장 긴 구간을 찾는다.
  const runs = new Map<number, number>();
  let best = { col: -1, start: 0, end: 0 };
  infos.forEach(({ at }, i) => {
    const here = new Set(at.filter((c) => c >= SPLIT_MIN_SIDE && c < width - SPLIT_MIN_SIDE));
    for (const c of [...runs.keys()]) if (!here.has(c)) runs.delete(c);
    for (const c of here) {
      const start = runs.get(c) ?? i;
      runs.set(c, start);
      if (i + 1 - start > best.end - best.start) best = { col: c, start, end: i + 1 };
    }
  });
  const { col, start, end } = best;
  if (col < 0 || end - start < Math.max(SPLIT_MIN_ROWS, lines.length * SPLIT_SHARE)) {
    return stackBgSidebar(lines, outOrigins, caches);
  }
  // 세로선의 위나 아래가 상자의 모서리·이음매(┬ ┼ ┴ ╮ ╯)면 표나 상자의 선이다. 창을 가르는 선은 화면 끝이나 가로줄에서 끝난다.
  if ([start - 1, end].some((i) => TABLE_JOINT.test(charAt(infos[i]?.text ?? "", col)))) {
    return stackBgSidebar(lines, outOrigins, caches);
  }
  const cuts: PaneCut[] = [];
  for (let i = start; i < end; i += 1) {
    const info = infos[i]!;
    if (info.cut?.col !== col || info.cut.width !== width) info.cut = cutPane(lines[i]!, info, col, width);
    cuts.push(info.cut);
  }
  // 상자에 든 큰 표의 안쪽 세로선이다 — 줄마다 테두리로 시작한다.
  if (cuts.filter((c) => c.boxed).length * 2 > end - start) {
    return stackBgSidebar(lines, outOrigins, caches);
  }
  // 오른쪽 창의 바탕색(가장 많이 쓰인 바탕)은 걷어 낸다. 줄마다 바탕이 깔리면 배너로 잘못 읽혀 끝이 잘리고, 접힌 줄은
  // 줄무늬가 된다. 인라인 코드처럼 그 위에 다른 바탕을 깐 글은 남는다.
  const bgs = new Map<string, number>();
  for (const cut of cuts) for (const code of cut.bgs) bgs.set(code, (bgs.get(code) ?? 0) + 1);
  const surface = [...bgs].sort((a, b) => b[1] - a[1])[0]?.[0];
  let from = 0;
  let to = cuts.length;
  while (to > from && cuts[to - 1]!.blank) to -= 1;
  while (from < to && cuts[from]!.blank) from += 1;
  const right = cuts.slice(from, to).map((cut) => {
    if (cut.bare?.surface !== surface || !cut.bare) cut.bare = { surface, line: surface ? cut.right.split(surface).join("\x1b[49m") : cut.right };
    return cut.bare.line;
  });
  if (outOrigins) {
    for (let i = 0; i < start; i += 1) outOrigins.push({ row: i + 1, col: 0 });
    for (let k = from; k < to; k += 1) outOrigins.push({ row: start + k + 1, col: col + 1 });
    outOrigins.push({ row: 0, col: 0 });
    for (let k = 0; k < cuts.length; k += 1) outOrigins.push({ row: start + k + 1, col: 0 });
    for (let i = end; i < lines.length; i += 1) outOrigins.push({ row: i + 1, col: 0 });
  }
  return [...lines.slice(0, start), ...right, `\x1b[0m\x1b[2m${"─".repeat(24)}\x1b[0m`, ...cuts.map((cut) => cut.left), ...lines.slice(end)];
}

/** 글 옆에 선 상자의 윗줄: 줄 중간에서 시작해 줄 끝에서 닫히는 테두리. */
const SIDE_TOP = /[\u256D\u250C]\u2500{8,}[\u256E\u2510]$/;
const SIDE_BODY = /^[\u2502\u2503].*[\u2502\u2503]$/;
const SIDE_BOTTOM = /^[\u2570\u2514]\u2500+[\u256F\u2518]$/;
const BOX_LEAD = /^\s*[\u2500-\u257F]/;

/**
 * 글 오른쪽에 나란히 선 상자(Claude Code 의 지난 지시 검색: 왼쪽에 목록, 오른쪽에 고른 지시의 미리보기 상자)를 줄 접는
 * 화면에서 볼 수 있게 떼어, 상자를 위에 세우고 왼쪽 글을 그 아래에 둔다. 그대로 접으면 목록 줄 뒤에 상자의 줄이 이어 붙어
 * 접히고, 줄 끝의 오른쪽 테두리가 다음 줄 맨 앞으로 넘어가 목록 사이사이에 세로선만 남는다. stackPanes 는 이것을 맡지 않는다 —
 * 줄 수가 적고, 세로선의 위아래가 모서리라 표로 본다. 떼어 낸 상자는 줄 맨 앞에서 시작하므로 여느 글 상자처럼 접힌다.
 * 그런 상자가 없으면 받은 줄들을 그대로 돌려준다(상자 윗모서리가 든 줄만 잰다).
 */
export function liftSideBoxes(lines: readonly string[], origins?: FlowOrigin[]): readonly string[] {
  let out: string[] | undefined;
  let outOrig: FlowOrigin[] | undefined;
  let done = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!line.includes("\u256D") && !line.includes("\u250C")) continue;
    const text = plain(line).trimEnd();
    const top = SIDE_TOP.exec(text);
    if (!top) continue;
    // displayCols 는 끝의 공백을 세지 않는다 — 모서리까지 넣어 세고 그 한 칸을 뺀다.
    const col = displayCols(text.slice(0, top.index + 1)) - 1;
    if (col < SPLIT_MIN_SIDE) continue;
    const end = displayCols(text);
    const box: string[] = [];
    const boxOrig: FlowOrigin[] = [];
    const left: string[] = [];
    const leftOrig: FlowOrigin[] = [];
    let j = i;
    let closed = false;
    for (; j < lines.length && !closed; j += 1) {
      const row = lines[j]!;
      const [head, rest] = splitColumns(row, col);
      const side = plain(rest).trimEnd();
      // 상자의 줄은 모두 같은 칸에서 시작해 같은 칸에서 끝난다. 왼쪽이 상자 글자로 시작하면 나란히 선 상자들이나 표다.
      if (displayCols(plain(row).trimEnd()) !== end || BOX_LEAD.test(plain(head))) break;
      if (j > i && SIDE_BOTTOM.test(side)) closed = true;
      else if (j > i && !SIDE_BODY.test(side)) break;
      // 상자의 글은 줄 앞에서 이어지던 스타일로 시작해야 한다(stackPanes 의 cutPane 과 같다).
      box.push(`\x1b[0m${head.match(SGR_ONLY)?.join("") ?? ""}${rest}`);
      const base = origins?.[j];
      if (base) boxOrig.push({ row: base.row, col: base.col + col });
      if (plain(head).trim() !== "") {
        left.push(head);
        if (base) leftOrig.push(base);
      }
    }
    if (!closed || box.length < 3 || left.length === 0) continue;
    out ??= [];
    out.push(...lines.slice(done, i), ...box, ...left);
    if (origins) {
      outOrig ??= [];
      outOrig.push(...origins.slice(done, i), ...boxOrig, ...leftOrig);
    }
    done = j;
    i = j - 1;
  }
  if (!out) return lines;
  if (origins && outOrig) {
    outOrig.push(...origins.slice(done));
    origins.splice(0, origins.length, ...outOrig);
  }
  return [...out, ...lines.slice(done)];
}
