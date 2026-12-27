// 터미널 글의 가장 밑바닥: SGR 색상 코드를 읽어 스타일로 바꾸고, 글자가 차지하는 칸을 센다. DOM 은 만지지 않는다.
//
// 칸 수를 재는 곳은 모두 여기의 displayCols·splitColumns 를 쓴다 — 문자열 길이로 자르면 한글·그림 글자 줄에서 어긋난다.
import { IMAGE_CELL } from "./termimages.ts";

/** 사용자 터미널 테마의 16색. 비어 있으면 글자색을 물려받는다. */
let palette: string[] = [];

/** 받아 온 테마의 색을 넣는다(term-font.ts 의 loadTermTheme). */
export function setPalette(colors: string[]): void {
  palette = colors;
}

const CUBE = [0, 95, 135, 175, 215, 255];

function color256(n: number): string {
  if (n < 16) return palette[n] ?? "inherit";
  if (n < 232) {
    const i = n - 16;
    return `rgb(${CUBE[Math.floor(i / 36)]},${CUBE[Math.floor(i / 6) % 6]},${CUBE[i % 6]})`;
  }
  const v = 8 + (n - 232) * 10;
  return `rgb(${v},${v},${v})`;
}

export interface Style {
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  inverse?: boolean;
  strike?: boolean;
}

export function applySgr(style: Style, params: number[]): Style {
  let s = style;
  let cloned = false;
  const mut = (): Style => {
    if (!cloned) {
      s = { ...s };
      cloned = true;
    }
    return s;
  };
  for (let i = 0; i < params.length; i += 1) {
    const p = params[i]!;
    if (p === 0) {
      s = {};
      cloned = true;
    } else if (p === 1) mut().bold = true;
    else if (p === 2) mut().dim = true;
    else if (p === 3) mut().italic = true;
    else if (p === 4) mut().underline = true;
    else if (p === 7) mut().inverse = true;
    else if (p === 9) mut().strike = true;
    else if (p === 22) {
      const m = mut();
      m.bold = false;
      m.dim = false;
    } else if (p === 23) mut().italic = false;
    else if (p === 24) mut().underline = false;
    else if (p === 27) mut().inverse = false;
    else if (p === 29) mut().strike = false;
    else if (p >= 30 && p <= 37) mut().fg = color256(p - 30);
    else if (p >= 90 && p <= 97) mut().fg = color256(p - 90 + 8);
    else if (p === 39) mut().fg = undefined;
    else if (p >= 40 && p <= 47) mut().bg = color256(p - 40);
    else if (p >= 100 && p <= 107) mut().bg = color256(p - 100 + 8);
    else if (p === 49) mut().bg = undefined;
    else if (p === 38 || p === 48) {
      const key = p === 38 ? "fg" : "bg";
      if (params[i + 1] === 5) {
        mut()[key] = color256(params[i + 2] ?? 0);
        i += 2;
      } else if (params[i + 1] === 2) {
        mut()[key] = `rgb(${params[i + 2] ?? 0},${params[i + 3] ?? 0},${params[i + 4] ?? 0})`;
        i += 4;
      }
    }
  }
  return s;
}

export function css(s: Style): string {
  const fg = s.inverse ? (s.bg ?? "var(--term-bg)") : s.fg;
  const bg = s.inverse ? (s.fg ?? "var(--term-fg)") : s.bg;
  let out = "";
  if (fg) out += `color:${fg};`;
  // 글자 배경은 칸(줄 높이)만큼만 칠한다. 그냥 칠하면 글꼴의 위아래 여백(content area)까지 덮어 줄 높이(1.22em)를 넘치고,
  // 다음 줄 배경이 윗줄 글자 위에 그려진다 — Claude Code 캐릭터의 눈(검은 배경)이 머리 위 띠와 눈 사이 선으로 번진다.
  // 위아래 여백(padding)으로 칠할 자리를 넓혀 두고(줄 배치는 그대로), 가운데에 줄 높이 + 1px 띠를 깐다(이웃 줄과 0.5px
  // 겹쳐 소수점 경계에 틈이 없다 — 블록 문자 칸과 같다). 이 띠는 글꼴 상자의 가운데에 놓여 줄과 조금 어긋나므로, 직접 그리는
  // 칸(.blk)은 제 칸에 배경을 따로 칠한다(--tbg, 사분면은 오리지 않게 --tclip — cells.ts).
  if (bg) out += `--tbg:${bg};--tclip:none;background:linear-gradient(${bg},${bg}) 0 50%/100% calc(var(--term-line, 1.22) * 1em + 1px) no-repeat;padding:0.2em 0;`;
  if (s.bold) out += "font-weight:var(--term-bold,700);";
  if (s.dim) out += "opacity:.62;";
  if (s.italic) out += "font-style:italic;";
  if (s.underline || s.strike) out += `text-decoration:${[s.underline ? "underline" : "", s.strike ? "line-through" : ""].join(" ").trim()};`;
  return out;
}

export const WIDE = /[\u1100-\u115F\u2E80-\u303E\u3041-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA000-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6\u{1F300}-\u{1F64F}\u{1F680}-\u{1F6FF}\u{1F900}-\u{1F9FF}\u{20000}-\u{3FFFD}\p{Emoji_Presentation}]/u;
/** 칸을 차지하지 않고 앞 글자에 얹히는 글자: 결합 문자, 이음 문자, 한글 자모의 가운뎃·끝소리. */
export const JOINS = /[\p{M}\u200D\u1160-\u11FF]/u;
/**
 * 그림 글자로 그리라는 표시(VS16). 한 칸 글자(⚠ ✔ ❤)에 붙으면 터미널은 그 글자를 두 칸에 그린다 — 결합 문자처럼 0칸으로
 * 세면 그 뒤의 칸이 하나씩 밀려, 표의 ⚠️ 줄에서 나뉜 화면의 구분선을 못 찾았다.
 */
export const VS16 = "\uFE0F";
/** 글자 하나의 칸 수. prev 는 바로 앞 글자의 칸 수 — VS16 은 앞 글자가 한 칸일 때만 모자란 한 칸이다. */
export function charCols(ch: string, prev: number): number {
  if (ch === VS16) return prev === 1 ? 1 : 0;
  return JOINS.test(ch) ? 0 : WIDE.test(ch) ? 2 : 1;
}
/** ANSI_TOKEN 의 글자 조각 하나의 칸 수. VS16 은 앞 글자와 한 조각으로 온다(가를 때 떨어지지 않게). */
export function tokenCols(t: string): number {
  return t.length > 1 && t.endsWith(VS16) ? 2 : JOINS.test(t) ? 0 : WIDE.test(t) ? 2 : 1;
}
/** 터미널 입력창의 커서 자리 표식(유니코드 비문자). cells() 가 폭 0 의 막대 요소(.caret)로 바꾼다. */
export const CARET_MARK = "\uFDD0";
/** kitty 이미지 자리표시 1칸(자리표시 + 뒤따르는 결합 문자들). plainText 가 renderLine 과 같은 공백 1칸으로 바꾼다. */
export const IMAGE_CELL_RE = /\u{10EEEE}[\p{M}\u200D\u1160-\u11FF]*/gu;

/** renderLine 이 만드는 textContent 와 동일한 평문(DOM 생성 없이 오프스크린 줄 판별용). */
export function plainText(raw: string): string {
  let text = raw.includes("\x1b") ? raw.replace(ESCAPE, "") : raw;
  if (text.includes(CARET_MARK)) text = text.replaceAll(CARET_MARK, "");
  if (text.includes(IMAGE_CELL)) text = text.replace(IMAGE_CELL_RE, " ");
  return text;
}

// eslint-disable-next-line no-control-regex
export const ESCAPE = /\x1b\[([0-9;:]*)([A-Za-z])|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

// eslint-disable-next-line no-control-regex
export const SGR_TAIL = /^\x1b\[[0-9;:]*m$/;

/**
 * 줄 끝의 공백·탭과 색상 코드를 뗀다. 정규식 /(…|[ \t])+$/ 로 하면 줄 가운데의 긴 공백마다 끝까지 다시 훑어,
 * 304칸 화면 한 번에 2ms 가 들었다 — 끝에서부터 거꾸로 본다.
 */
export function trimTrailing(line: string): string {
  let end = line.length;
  for (;;) {
    const c = line.charCodeAt(end - 1);
    if (c === 32 || c === 9) end -= 1;
    else if (c === 109) {
      const at = line.lastIndexOf("\x1b[", end - 1);
      if (at < 0 || !SGR_TAIL.test(line.slice(at, end))) break;
      end = at;
    } else break;
  }
  return end === line.length ? line : line.slice(0, end);
}

/** trimTrailing 이 뗀 꼬리(공백과 색상 코드)를 지난 뒤의 스타일. */
export function tailStyle(style: Style, tail: string): Style {
  let s = style;
  for (const m of tail.matchAll(ESCAPE)) if (m[2] === "m") s = applySgr(s, (m[1] || "0").split(/[;:]/).map((x) => Number(x) || 0));
  return s;
}

export function styleKey(s: Style): string {
  const flags = (s.bold ? 1 : 0) | (s.dim ? 2 : 0) | (s.italic ? 4 : 0) | (s.underline ? 8 : 0) | (s.inverse ? 16 : 0) | (s.strike ? 32 : 0);
  return `${s.fg ?? ""}|${s.bg ?? ""}|${flags}\n`;
}

export function displayCols(text: string, trimRightGap = false): number {
  const s = (trimRightGap ? text.replace(/ {20,}\S.*$/, "") : text).trimEnd();
  let cols = 0;
  let prev = 0;
  for (const ch of s) cols += prev = charCols(ch, prev);
  return cols;
}

/** 끝 공백을 유지한 채 표시 칸 수를 센다(클릭 칸 위치 역산용). 빈 줄 표식(\u200b)은 0칸. */
export function rawDisplayCols(text: string): number {
  let cols = 0;
  let prev = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0x20 && code < 0x7f) {
      cols += 1;
      prev = 1;
      continue;
    }
    if (code === 0x200b) continue;
    let ch: string;
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        ch = text.slice(i, i + 2);
        i += 1;
      } else {
        ch = text[i]!;
      }
    } else {
      ch = text[i]!;
    }
    cols += prev = charCols(ch, prev);
  }
  return cols;
}

export const ANSI_TOKEN = /\x1b\[[0-9;:?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|[^\p{M}‍]️|[\s\S]/gu;

export const plain = (line: string): string => line.replace(ESCAPE, "");
/** 줄을 앞 n 칸과 나머지로 가른다(무정규식 빠른 경로). 색상 코드는 칸을 따라간다. */
export function splitAtCol(line: string, n: number): [string, string] {
  let i = 0;
  let col = 0;
  let prev = 0;
  const len = line.length;
  while (i < len) {
    const c = line.charCodeAt(i);
    if (c === 0x1b) {
      if (col >= n) break;
      const next = line.charCodeAt(i + 1);
      if (next === 0x5b) {
        let j = i + 2;
        while (j < len) {
          const b = line.charCodeAt(j);
          j += 1;
          if (b >= 0x40 && b <= 0x7e) break;
        }
        i = j;
      } else if (next === 0x5d) {
        let j = i + 2;
        while (j < len) {
          const b = line.charCodeAt(j);
          if (b === 0x07) {
            j += 1;
            break;
          }
          if (b === 0x1b && line.charCodeAt(j + 1) === 0x5c) {
            j += 2;
            break;
          }
          j += 1;
        }
        i = j;
      } else {
        i = Math.min(len, i + 2);
      }
      continue;
    }
    if (c >= 0x20 && c < 0x7f) {
      if (col >= n) break;
      col += 1;
      prev = 1;
      i += 1;
      continue;
    }
    const cp = line.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    let w: number;
    if (cp >= 0xac00 && cp <= 0xd7a3) w = 2;
    else if (cp === 0xfe0f) w = prev === 1 ? 1 : 0;
    else {
      const ch = step === 2 ? line.slice(i, i + 2) : line[i]!;
      w = JOINS.test(ch) ? 0 : WIDE.test(ch) ? 2 : 1;
    }
    if (col >= n && w > 0 && cp !== 0xfe0f) break;
    col += w;
    if (cp !== 0xfe0f) prev = w;
    else if (w === 1) prev = 2;
    i += step;
  }
  return [line.slice(0, i), line.slice(i)];
}

/** 줄을 앞 n 칸과 나머지로 가른다. 색상 코드는 칸을 따라간다. */
export function splitColumns(line: string, n: number): [string, string] {
  let head = "";
  let tail = "";
  let col = 0;
  for (const [t] of line.matchAll(ANSI_TOKEN)) {
    if (col < n) head += t;
    else tail += t;
    if (!t.startsWith("\x1b")) col += tokenCols(t);
  }
  return [head, tail];
}
