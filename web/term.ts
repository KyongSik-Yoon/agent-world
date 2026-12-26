// 터미널 미러: herdr 가 읽어 준 화면(SGR 색상 코드가 섞인 글)을 그리고, 키 입력을 pane 으로 보낸다.
//
// herdr 는 화면을 "지금 보이는 그대로"의 줄들로 준다 — 커서 이동이 없고 색·굵기 코드만 있다. 그래서
// 터미널 에뮬레이터 없이 줄마다 span 으로 그리면 된다. 표와 테두리가 어긋나지 않도록 한글 같은
// 전각 문자는 2칸, 글꼴에 없을 법한 기호는 1칸 너비의 상자에 넣는다.
import { isLargeText } from "../shared/paste.ts";
import { rideFrame } from "./beat.ts";
import { ApiError, type ConvertedFileInfo, get, post, sendHover, sendInput, sendToBottom, headers } from "./api.ts";
import { withKey } from "./key.ts";
import { tapOnPress } from "./haptic.ts";
import { drawnClass } from "./cells.ts";
import { type IconName, icon } from "./dom.ts";
import { t } from "./i18n.ts";
import { SlowOpen } from "./slowterm.ts";
import { IMAGE_CELL, IMAGE_ORIGIN, TermInlineImages, kittyColorFromRule, kittyRowIndex, openTermShotModal } from "./termimages.ts";

interface TermTheme {
  background: string;
  foreground: string;
  palette: string[];
}

let palette: string[] = [];

/** 사용자의 터미널 테마를 받아 온다. 화면의 색은 그 배경을 전제로 골라진 것이다. */
export async function loadTermTheme(): Promise<void> {
  try {
    // 밝은/어두운 테마를 나눠 적은 터미널 설정에서 어느 쪽을 쓸지는 이 기기의 모드로 고른다.
    const scheme = matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
    const theme = await get<TermTheme>(`/api/term/theme?scheme=${scheme}`);
    palette = theme.palette;
    document.documentElement.style.setProperty("--term-bg", theme.background);
    document.documentElement.style.setProperty("--term-fg", theme.foreground);
  } catch {
    // 못 받아 오면 스타일시트의 기본색을 쓴다.
  }
}

/**
 * 한글·한자가 두 칸을 채우도록 키울 배율을 이 기기의 글꼴로 재서 --wide-scale 에 둔다. 데스크톱 터미널은 한글을 두 칸에
 * 맞춘 글꼴을 쓰지만, 휴대폰의 한글은 대개 두 칸보다 좁아 그대로 두면 글자 사이가 벌어진다. 글꼴이 늦게 오면 다시 잰다.
 */
function fitWide(): void {
  const probe = document.createElement("div");
  probe.className = "term";
  probe.style.cssText = "position:absolute;left:-9999px;top:0;visibility:hidden;padding:0;overflow:visible";
  const latin = probe.appendChild(document.createElement("span"));
  latin.textContent = "0".repeat(20);
  probe.append(document.createElement("br"));
  const wide = probe.appendChild(document.createElement("span"));
  wide.textContent = "한".repeat(10);
  document.body.append(probe);
  const cell = latin.getBoundingClientRect().width / 20;
  const glyph = wide.getBoundingClientRect().width / 10;
  probe.remove();
  if (!(cell > 0 && glyph > 0)) return;
  // 두 칸보다 넓은 글꼴은 줄이지 않는다(칸 밖으로 넘치는 것은 줄여도 보기 나쁘다). 크게 어긋난 값은 믿지 않는다.
  // 세로는 1.15배까지만 — 더 키우면 줄 높이(1.22em)를 넘어 윗줄·아랫줄 글자에 닿는다. 그 이상은 가로로만 채운다.
  const x = Math.min(1.4, Math.max(1, (2 * cell) / glyph));
  const doc = document.documentElement;
  doc.classList.toggle("wide-scale", x > 1.005);
  doc.style.setProperty("--wide-x", x.toFixed(3));
  doc.style.setProperty("--wide-y", Math.min(x, 1.15).toFixed(3));
}

/** 터미널 기호 글꼴(서버가 이 PC 의 것을 내준다)을 아이콘·기술 기호 범위에만 건다. 범위 밖의 글자에는 쓰이지 않는다. */
function installGlyphFonts(): void {
  const style = document.createElement("style");
  style.textContent = [
    // Nerd Font 아이콘: 사설 영역(Powerline·Font Awesome·Octicons 등)과 Material Design 아이콘(보조 사설 영역).
    `@font-face{font-family:"AW Nerd";src:url("font/nerd");font-display:block;unicode-range:U+E000-F8FF,U+F0000-FFFFD}`,
    // 기술 기호(⏵ ⏸ ⎿ ⌘ …): Claude Code 의 auto mode 표시 등.
    `@font-face{font-family:"AW Symbols";src:url("font/symbols");font-display:block;unicode-range:U+2300-23FF}`,
    // 상자 그리기·화살표·도형·딩뱃·점자(TUI 의 틀과 스피너): 웹판 JetBrains Mono 에 빠진 범위를 이 PC 의 JetBrains Mono 로.
    `@font-face{font-family:"AW Mono";src:url("font/mono");font-display:block;unicode-range:U+2190-21FF,U+2500-25FF,U+2700-27BF,U+2800-28FF}`,
  ].join("\n");
  document.head.append(style);
  // 사용자의 터미널(ghostty) 글꼴: 서버가 설정을 읽어 그 글꼴들과 --term-mono·--term-bold 를 적은 CSS 를 내준다(server/termfont.ts).
  // 설정이 없으면 빈 파일이고, 화면은 위의 기본 글꼴을 쓴다.
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = "font/term.css";
  document.head.append(link);
}

/**
 * 칸 눈금. 줄은 글 조각·상자(한글, 기호)·직접 그리는 칸이 섞여 흐르는데, 브라우저는 조각마다 폭을 1/64 기기 픽셀 눈금에
 * 맞춘다 — 글 조각은 올리고 상자는 버린다. 글꼴의 글자 폭이 그 눈금에 딱 떨어지지 않으면(대개 그렇다) 조각 수만큼 오차가
 * 쌓여, 같은 칸의 세로선이 줄마다 다른 픽셀에 그어진다(304칸 화면에서 기기 픽셀 0.4–2.2 — 선이 자글자글해 보인다).
 *
 * 그래서 이 글자 크기에서 글자 하나가 실제로 차지하는 폭을 재고, 가장 가까운 눈금을 칸 폭(--cell)으로 삼아 상자는 그 폭으로,
 * 글은 자간(letter-spacing)으로 그 폭에 맞춘다. 그러면 어느 칸의 자리도 "칸 번호 × 칸 폭"으로만 정해진다.
 * 자간은 눈금에서 살짝(2e-5px) 모자라게 둔다 — 올림이 정확히 눈금으로 돌아오고, 300칸을 이어도 한 눈금에 못 미친다.
 */
interface CellFit {
  /** 글자 크기(px). snap 이면 칸이 기기 픽셀의 정수배가 되도록 고친 값. */
  size: number;
  /** 칸 폭(px). */
  cell: number;
  /** 글자 사이에 더할 간격(px). */
  spacing: number;
}

const cellFits = new Map<string, CellFit>();
/** 잰 값이 달라질 수 있는 일(글꼴이 늦게 옴, 화면 배율 바뀜)이 생기면 화면들이 다시 맞춘다. */
const cellChanged = new EventTarget();
const PROBE_CHARS = 4000;

/** 이 글자 크기에서 글자 하나의 폭(px). 긴 글 한 줄의 끝자리를 재서 나눈다 — 글자 하나를 재면 눈금 오차가 그대로 실린다. */
function advanceAt(sizePx: number): number {
  const probe = document.createElement("div");
  probe.className = "term";
  probe.style.cssText = `position:absolute;left:-99999px;top:0;visibility:hidden;padding:0;overflow:visible;letter-spacing:0;font-size:${sizePx}px`;
  probe.append("0".repeat(PROBE_CHARS));
  const end = probe.appendChild(document.createElement("span"));
  end.style.cssText = "display:inline-block;width:0";
  document.body.append(probe);
  const width = end.getBoundingClientRect().left - probe.getBoundingClientRect().left;
  probe.remove();
  return width / PROBE_CHARS;
}

/**
 * 이 글자 크기의 칸 눈금. snap 이면 글자 크기를 조금 줄여(하한 아래로는 키워) 칸을 기기 픽셀의 정수배로 만든다 — 세로선이
 * 칸마다 같은 굵기로 그어진다. 글자 크기를 우리가 정하는 전체 화면에서 쓴다.
 */
function cellFit(sizePx: number, snap: boolean, minPx = 0): CellFit | undefined {
  const dpr = devicePixelRatio || 1;
  const key = `${sizePx.toFixed(3)}|${snap ? minPx : "-"}|${dpr}`;
  let fit = cellFits.get(key);
  if (fit) return fit;
  let size = sizePx;
  let advance = advanceAt(size) * dpr;
  if (!(advance > 0)) return undefined;
  let cell = Math.round(advance * 64) / 64;
  if (snap) {
    let whole = Math.max(1, Math.floor(advance + 0.001));
    if ((size * whole) / advance < minPx - 0.01) whole += 1;
    size = (size * whole) / advance;
    advance = advanceAt(size) * dpr;
    // 고친 크기에서 다시 잰 폭이 정수 칸에서 멀면(글꼴이 크기에 비례하지 않는다) 그 크기의 눈금을 그대로 쓴다.
    cell = Math.abs(advance - whole) < 0.05 ? whole : Math.round(advance * 64) / 64;
  }
  // 칸 폭은 눈금보다 아주 조금 크게 적는다 — px 로 적은 값이 기기 픽셀로 바뀌며 눈금 바로 아래로 떨어지면 한 눈금이 버려진다.
  fit = { size, cell: (cell + 1e-5) / dpr, spacing: (cell - advance) / dpr - 2e-5 };
  // 창 폭을 끌어 바꾸는 동안에는 크기마다 하나씩 쌓인다.
  if (cellFits.size > 200) cellFits.clear();
  cellFits.set(key, fit);
  return fit;
}

if (typeof document !== "undefined") {
  installGlyphFonts();
  if (document.body) fitWide();
  else addEventListener("DOMContentLoaded", fitWide, { once: true });
  document.fonts?.addEventListener("loadingdone", () => {
    fitWide();
    cellFits.clear();
    cellChanged.dispatchEvent(new Event("change"));
  });
  let dpr = devicePixelRatio;
  addEventListener("resize", () => {
    if (devicePixelRatio === dpr) return;
    dpr = devicePixelRatio;
    cellChanged.dispatchEvent(new Event("change"));
  });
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

interface Style {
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

function css(s: Style): string {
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

const WIDE = /[\u1100-\u115F\u2E80-\u303E\u3041-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA000-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6\u{1F300}-\u{1F64F}\u{1F680}-\u{1F6FF}\u{1F900}-\u{1F9FF}\u{20000}-\u{3FFFD}\p{Emoji_Presentation}]/u;
/** 고정폭 글꼴이 제 너비로 그려 주는 글자들 — 나머지는 상자에 넣어 칸을 맞춘다. */
/** 두 칸 글자 가운데 그림 글자. 한글·한자와 달리 이미 두 칸쯤 넓어 키우지 않는다. */
const EMOJI = /[\u{1F300}-\u{1FAFF}\p{Emoji_Presentation}\uFE0F]/u;
const SAFE = /[ -\u024F\u2800-\u28FF]/;
/** cells() 가 특수 span 없이 텍스트 노드 하나로만 그리는 안전한 조각(ASCII·라틴·점자). */
const PLAIN_SAFE = /^[ -\u024F\u2800-\u28FF]+$/;
/** 한 덩어리로 긋는 가로줄·가로 반블록 글자. */
const RUNS = new Set(["\u2500", "\u2501", "\u2550", "\u2580", "\u2584", "\u2581", "\u2594"]);


/** 칸을 차지하지 않고 앞 글자에 얹히는 글자: 결합 문자, 이음 문자, 한글 자모의 가운뎃·끝소리. */
const JOINS = /[\p{M}\u200D\u1160-\u11FF]/u;
/**
 * 그림 글자로 그리라는 표시(VS16). 한 칸 글자(⚠ ✔ ❤)에 붙으면 터미널은 그 글자를 두 칸에 그린다 — 결합 문자처럼 0칸으로
 * 세면 그 뒤의 칸이 하나씩 밀려, 표의 ⚠️ 줄에서 나뉜 화면의 구분선을 못 찾았다.
 */
const VS16 = "\uFE0F";
/** 글자 하나의 칸 수. prev 는 바로 앞 글자의 칸 수 — VS16 은 앞 글자가 한 칸일 때만 모자란 한 칸이다. */
function charCols(ch: string, prev: number): number {
  if (ch === VS16) return prev === 1 ? 1 : 0;
  return JOINS.test(ch) ? 0 : WIDE.test(ch) ? 2 : 1;
}
/** ANSI_TOKEN 의 글자 조각 하나의 칸 수. VS16 은 앞 글자와 한 조각으로 온다(가를 때 떨어지지 않게). */
function tokenCols(t: string): number {
  return t.length > 1 && t.endsWith(VS16) ? 2 : JOINS.test(t) ? 0 : WIDE.test(t) ? 2 : 1;
}
/** 터미널 입력창의 커서 자리 표식(유니코드 비문자). cells() 가 폭 0 의 막대 요소(.caret)로 바꾼다. */
const CARET_MARK = "\uFDD0";
/** kitty 이미지 자리표시 1칸(자리표시 + 뒤따르는 결합 문자들). plainText 가 renderLine 과 같은 공백 1칸으로 바꾼다. */
const IMAGE_CELL_RE = /\u{10EEEE}[\p{M}\u200D\u1160-\u11FF]*/gu;

/** renderLine 이 만드는 textContent 와 동일한 평문(DOM 생성 없이 오프스크린 줄 판별용). */
export function plainText(raw: string): string {
  let text = raw.includes("\x1b") ? raw.replace(ESCAPE, "") : raw;
  if (text.includes(CARET_MARK)) text = text.replaceAll(CARET_MARK, "");
  if (text.includes(IMAGE_CELL)) text = text.replace(IMAGE_CELL_RE, " ");
  return text;
}

/** 한 줄 안의 글을 칸에 맞춰 노드로 만든다. */
function cells(text: string, into: HTMLElement | DocumentFragment, rule = ""): void {
  let plain = "";
  const flush = () => {
    if (plain) into.append(plain);
    plain = "";
  };
  const chars = [...text];
  for (let i = 0; i < chars.length; ) {
    let cell = chars[i]!;
    if (cell === CARET_MARK) {
      flush();
      const caret = document.createElement("span");
      caret.className = "caret";
      caret.setAttribute("aria-hidden", "true");
      into.append(caret);
      i += 1;
      continue;
    }
    let joined = "";
    for (i += 1; i < chars.length && JOINS.test(chars[i]!); i += 1) joined += chars[i];
    if (cell === IMAGE_CELL) {
      flush();
      const origin = joined === IMAGE_ORIGIN;
      const rowIdx = kittyRowIndex(joined);
      let width = 1;
      // 같은 줄에 이어지는 자리표시는 한 덩어리로 묶는다.
      while (chars[i] === IMAGE_CELL) {
        width += 1;
        for (i += 1; i < chars.length && JOINS.test(chars[i]!); i += 1);
      }
      const image = document.createElement("span");
      image.className = origin ? "img first" : "img";
      const imgId = kittyColorFromRule(rule);
      if (imgId) image.setAttribute("data-img-id", imgId);
      if (rowIdx >= 0) image.setAttribute("data-img-row", String(rowIdx));
      image.setAttribute("data-img-cols", String(width));
      image.style.width = `calc(${width} * var(--cell, 1ch))`;
      image.textContent = " ".repeat(width);
      into.append(image);
      continue;
    }
    cell += joined;
    const drawn = drawnClass(cell);
    if (drawn) {
      flush();
      const block = document.createElement("span");
      block.className = drawn;
      // 이어지는 가로줄(─ ━ ═)은 한 덩어리로 긋는다 — 칸마다 그으면 칸 경계의 겹친 자리마다 점이 찍히고 요소도 많아진다.
      let run = 1;
      if (RUNS.has(cell)) {
        while (chars[i] === cell && !JOINS.test(chars[i + 1] ?? "")) {
          run += 1;
          i += 1;
        }
        if (run > 1) block.style.width = `calc(${run} * var(--cell, 1ch) + 1px)`;
      }
      // 글자는 남겨 둔다 — 골라 복사하면 원래 글자가 나온다. 보이지만 않는다(CSS).
      block.textContent = cell.repeat(run);
      into.append(block);
      continue;
    }
    if (SAFE.test(cell[0]!)) {
      plain += cell;
      continue;
    }
    flush();
    const box = document.createElement("span");
    box.className = WIDE.test(cell) || cell.endsWith(VS16) ? (EMOJI.test(cell) ? "w2" : "w2 cjk") : "w1";
    box.textContent = cell;
    into.append(box);
  }
  flush();
}

// eslint-disable-next-line no-control-regex
const ESCAPE = /\x1b\[([0-9;:]*)([A-Za-z])|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

// eslint-disable-next-line no-control-regex
const SGR_TAIL = /^\x1b\[[0-9;:]*m$/;

/**
 * 줄 끝의 공백·탭과 색상 코드를 뗀다. 정규식 /(…|[ \t])+$/ 로 하면 줄 가운데의 긴 공백마다 끝까지 다시 훑어,
 * 304칸 화면 한 번에 2ms 가 들었다 — 끝에서부터 거꾸로 본다.
 */
function trimTrailing(line: string): string {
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
function tailStyle(style: Style, tail: string): Style {
  let s = style;
  for (const m of tail.matchAll(ESCAPE)) if (m[2] === "m") s = applySgr(s, (m[1] || "0").split(/[;:]/).map((x) => Number(x) || 0));
  return s;
}

/** SGR 조각 하나의 스타일·원문 사양. */
interface RunSpec {
  chunk: string;
  rule: string;
  ownBg: boolean;
}

/** SGR 조각 하나와 그것이 .tl 요소에 붙인 직속 자식 노드들. */
interface RenderedRun extends RunSpec {
  nodes: ChildNode[];
}

/** 그려 둔 줄 하나. 같은 글이 같은 스타일로 다시 오면 요소를 그대로 다시 쓴다. */
interface Row {
  /** 줄이 시작할 때의 스타일 + 줄의 글. 이것이 같으면 그림도 같다. */
  key: string;
  node: HTMLDivElement;
  /** 색상 코드를 뺀 글. */
  text: string;
  /** 줄 앞쪽에 배경색 공백 조각이 여럿 있는지(픽셀 로고 판별용). */
  bgLogo: boolean;
  /** 줄이 끝났을 때의 스타일 — 다음 줄이 이어받는다. */
  end: Style;
  /** 그린 줄의 원문(SGR 포함)과 시작 스타일 — 상태줄을 펼쳐 다시 그릴 때 쓴다. */
  line: string;
  start: Style;
  /** 일반 renderLine 줄의 SGR 조각들 — 같은 자리의 줄이 일부만 바뀔 때 제자리 갱신(patchLine)에 쓴다. */
  runs?: RenderedRun[];
  /** 다음 값들은 처음 쓸 때 재 두고 다시 쓴다 — 같은 줄은 그리기마다 같은 Row 로 돌아온다. */
  cols?: number;
  gapCols?: number;
  logo?: number;
  unfold?: { cut: number; line: string };
}

function rowCols(row: Row, trimRightGap: boolean): number {
  return trimRightGap ? (row.gapCols ??= displayCols(row.text, true)) : (row.cols ??= displayCols(row.text));
}

/** 상자 묶음에서 panelLines 가 다음 줄을 앞줄에 이어 붙인 위치. */
interface PanelJoin {
  startCol: number;
  lineIdx: number;
  srcCol: number;
}

interface PanelLinesResult {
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
interface BoxForm {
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

function styleKey(s: Style): string {
  const flags = (s.bold ? 1 : 0) | (s.dim ? 2 : 0) | (s.italic ? 4 : 0) | (s.underline ? 8 : 0) | (s.inverse ? 16 : 0) | (s.strike ? 32 : 0);
  return `${s.fg ?? ""}|${s.bg ?? ""}|${flags}\n`;
}

/** 제 칸에 배경까지 직접 칠하는 글자(블록 문자, cells.ts 의 BLOCKS)로만 된 조각. */
const OWN_BG = /^[\u2580-\u259F]+$/;

function parseLineRuns(raw: string, start: Style): { runs: RunSpec[]; end: Style; bgLogo: boolean; text: string } {
  let style = start;
  const runs: RunSpec[] = [];
  let text = "";
  let last = 0;
  let col = 0;
  let bgRuns = 0;
  let prevBg: string | undefined;
  const emit = (chunk: string) => {
    if (!chunk) return;
    // 같은 배경색이 글자·공백에 이어지는 카드/입력창 줄을 픽셀 로고로 오인하지 않도록 배경이 새로 켜지거나 바뀐 공백 덩어리만 센다.
    if (style.bg && col < 30 && chunk.trim() === "" && style.bg !== prevBg) bgRuns += 1;
    prevBg = style.bg;
    col += chunk.length;
    const rule = css(style);
    // 블록 문자뿐인 조각은 칸마다 제 배경을 칠하므로(--tbg) 띠를 깔지 않는다 — 어긋난 띠가 칸 위로 비어져 나와 캐릭터 머리 위에
    // 눈 색의 실금이 섰다(배율 1.5).
    const ownBg = rule !== "" && OWN_BG.test(chunk) && rule.includes("--tbg");
    runs.push({ chunk, rule, ownBg });
    text += chunk;
  };
  if (raw.includes("\x1b")) {
    for (const m of raw.matchAll(ESCAPE)) {
      emit(raw.slice(last, m.index));
      last = m.index + m[0].length;
      if (m[2] === "m") style = applySgr(style, (m[1] || "0").split(/[;:]/).map((x) => Number(x) || 0));
    }
    emit(raw.slice(last));
  } else {
    emit(raw);
  }
  if (text.includes(CARET_MARK)) text = text.replaceAll(CARET_MARK, "");
  if (text.includes(IMAGE_CELL)) text = text.replace(IMAGE_CELL_RE, " ");
  return { runs, end: style, bgLogo: bgRuns >= 2, text };
}

function buildRunNodes(spec: RunSpec): ChildNode[] {
  if (spec.rule) {
    const span = document.createElement("span");
    span.style.cssText = spec.rule;
    if (spec.ownBg) span.style.background = "none";
    if (PLAIN_SAFE.test(spec.chunk)) span.textContent = spec.chunk;
    else cells(spec.chunk, span, spec.rule);
    return [span];
  }
  if (PLAIN_SAFE.test(spec.chunk)) return [document.createTextNode(spec.chunk)];
  const frag = document.createDocumentFragment();
  cells(spec.chunk, frag);
  return [...frag.childNodes];
}

function sameRunSpec(a: RunSpec, b: RunSpec): boolean {
  return a.chunk === b.chunk && a.rule === b.rule && a.ownBg === b.ownBg;
}

/**
 * SGR 이 섞인 줄 하나를 요소로 바꾼다. style 은 앞줄에서 이어받은 스타일이다.
 * reflow 면 좁은 곳에서 읽기 좋게 줄 끝 공백을 걷어 낸 줄이 온다(줄은 CSS 가 접는다).
 */
export function renderLine(raw: string, start: Style, reflow: boolean, keepRuns = true): Row {
  const { runs: specs, end, bgLogo, text } = parseLineRuns(raw, start);
  const line = document.createElement("div");
  line.className = "tl";
  const runs: RenderedRun[] | undefined = keepRuns ? new Array(specs.length) : undefined;
  for (let i = 0; i < specs.length; i += 1) {
    const spec = specs[i]!;
    const nodes = buildRunNodes(spec);
    for (const n of nodes) line.append(n);
    if (runs) runs[i] = { ...spec, nodes };
  }
  if (!line.hasChildNodes()) line.append("\u200b");
  // 가로줄뿐인 줄(이름표가 낀 것도)은 접히면 여러 줄을 차지하므로 한 줄로 잘라 보여 준다.
  else if (reflow && RULE_LINE.test(text)) line.classList.add("rule");
  else if (reflow && BLOCK_RULE.test(text)) line.classList.add("bar");
  return { key: styleKey(start) + raw, node: line, text, bgLogo, end, line: raw, start, runs };
}

/**
 * 같은 자리의 기존 줄 요소(.tl)를 지우지 않고 바뀐 SGR 조각·텍스트 노드만 제자리에서 고친다.
 * 1초마다 경과 시간만 바뀌는 진행 띠·스피너 줄에서 앞쪽 한글(.w2.cjk)과 줄 컨테이너 전체를 삭제·재생성하면
 * 모바일 브라우저에서 글자가 번쩍이고 레이아웃·합성 비용이 커진다.
 */
export function patchLine(row: Row, raw: string, start: Style, reflow: boolean): Row {
  const prev = row.runs;
  if (!prev) return renderLine(raw, start, reflow);
  const { runs: specs, end, bgLogo, text } = parseLineRuns(raw, start);
  const line = row.node;
  let nextRuns: RenderedRun[];
  if (specs.length === 0) {
    if (prev.length > 0 || line.textContent !== "\u200b") line.replaceChildren("\u200b");
    nextRuns = [];
  } else if (prev.length === 0) {
    line.replaceChildren();
    nextRuns = new Array(specs.length);
    for (let i = 0; i < specs.length; i += 1) {
      const spec = specs[i]!;
      const nodes = buildRunNodes(spec);
      for (const n of nodes) line.append(n);
      nextRuns[i] = { ...spec, nodes };
    }
  } else {
    let head = 0;
    const minLen = Math.min(prev.length, specs.length);
    while (head < minLen && sameRunSpec(prev[head]!, specs[head]!)) head += 1;
    let tail = 0;
    while (head + tail < minLen && sameRunSpec(prev[prev.length - 1 - tail]!, specs[specs.length - 1 - tail]!)) tail += 1;

    nextRuns = new Array(specs.length);
    for (let i = 0; i < head; i += 1) nextRuns[i] = prev[i]!;
    for (let i = 0; i < tail; i += 1) nextRuns[specs.length - 1 - i] = prev[prev.length - 1 - i]!;

    const prevMidLen = prev.length - head - tail;
    const nextMidLen = specs.length - head - tail;
    const common = Math.min(prevMidLen, nextMidLen);
    for (let k = 0; k < common; k += 1) {
      const p = prev[head + k]!;
      const s = specs[head + k]!;
      if (p.rule !== "" && s.rule !== "" && p.nodes.length === 1) {
        const span = p.nodes[0] as HTMLSpanElement;
        if (p.rule !== s.rule || p.ownBg !== s.ownBg) {
          span.style.cssText = s.rule;
          if (s.ownBg) span.style.background = "none";
        }
        if (p.chunk !== s.chunk || (p.rule !== s.rule && s.chunk.includes(IMAGE_CELL))) {
          if (span.childNodes.length === 1 && span.firstChild!.nodeType === 3 && PLAIN_SAFE.test(s.chunk)) {
            (span.firstChild as Text).data = s.chunk;
          } else {
            span.replaceChildren();
            cells(s.chunk, span, s.rule);
          }
        }
        nextRuns[head + k] = { ...s, nodes: p.nodes };
      } else if (p.rule === "" && s.rule === "" && p.nodes.length === 1 && p.nodes[0]!.nodeType === 3 && PLAIN_SAFE.test(s.chunk)) {
        (p.nodes[0] as Text).data = s.chunk;
        nextRuns[head + k] = { ...s, nodes: p.nodes };
      } else {
        const anchor = p.nodes[0] ?? null;
        const nodes = buildRunNodes(s);
        for (const n of nodes) line.insertBefore(n, anchor);
        for (const n of p.nodes) n.remove();
        nextRuns[head + k] = { ...s, nodes };
      }
    }
    if (prevMidLen > common) {
      for (let k = common; k < prevMidLen; k += 1) {
        for (const n of prev[head + k]!.nodes) n.remove();
      }
    } else if (nextMidLen > common) {
      const anchor = tail > 0 ? (prev[prev.length - tail]!.nodes[0] ?? null) : null;
      for (let k = common; k < nextMidLen; k += 1) {
        const s = specs[head + k]!;
        const nodes = buildRunNodes(s);
        for (const n of nodes) line.insertBefore(n, anchor);
        nextRuns[head + k] = { ...s, nodes };
      }
    }
  }
  const isRule = reflow && specs.length > 0 && RULE_LINE.test(text);
  const isBar = reflow && specs.length > 0 && !isRule && BLOCK_RULE.test(text);
  line.classList.toggle("rule", isRule);
  line.classList.toggle("bar", isBar);
  row.key = styleKey(start) + raw;
  row.text = text;
  row.bgLogo = bgLogo;
  row.end = end;
  row.line = raw;
  row.start = start;
  row.runs = nextRuns;
  row.cols = undefined;
  row.gapCols = undefined;
  row.logo = undefined;
  row.unfold = undefined;
  return row;
}

export interface ScreenOptions {
  /** 아래에서부터 비지 않은 줄 몇 개만 보여 준다(미리보기). 없으면 화면 전체. */
  tail?: number;
  /** 흐르는 출력을 촘촘히 따라간다(전체 화면). 없으면 조용할 때의 간격으로 읽고, 입력 직후에만 서두른다. */
  live?: boolean;
  /** 장면이 그리는 프레임에 얹어 그린다(beat.ts 의 rideFrame) — 장면 곁에 늘 떠 있는 미리보기가 화면 출력을 따로 늘리지 않게. */
  ride?: boolean;
}

/**
 * 선 글자로만 된 가로 구분선 줄(세로선 1~2칸 단독 줄 `  ┃` 는 제외). 가운데 짧은 이름표 하나는 낄 수 있다 —
 * 지난 입력을 ↑ 로 불러오면 Claude Code 가 입력창 위 테두리에 `─── History 76/77 ───` 처럼 적는다.
 */
const RULE_LINE = /^\s*[\u2500-\u257F]{3,}(?: [^\u2500-\u257F]{1,40} [\u2500-\u257F]{3,})?(?:\s+\S{1,8})?\s*$/;
/** 반블록(▀▄▔▁)으로 그은 가로 띠(OpenCode 입력창 하단 테두리 `  ╹▀▀▀▀▀…` 등). 로고로 오인되지 않고 한 줄로 잘린다. */
const BLOCK_RULE = /^\s*[\u2500-\u257F]?[\u2580\u2584\u2594\u2581]{15,}\s*$/;
/** OpenCode 입력창의 아랫테두리(`  ╹▀▀▀▀▀…`)와 왼쪽 세로 막대(`  ┃`). */
const OPENCODE_INPUT_BOTTOM = /^\s*[\u2579\u257B\u2502\u2503\u2514\u2570]\u2580{20,}\s*$/;
const ACCENT_HEAD = /^ {0,6}[\u2502\u2503\u2551]/;
const CARD_KEY = "card\n";
/** 입력창 테두리로 볼 가로줄: ─ 가 스무 개 넘는 줄(이름표는 낄 수 있다). 표의 테두리(┼ ┬ 가 섞인 줄)는 아니다. */
const INPUT_RULE = /^\u2500+(?: [^\u2500-\u257F]{1,40} \u2500+)?$/;
function isInputRule(line: string): boolean {
  if (!INPUT_RULE.test(line)) return false;
  let count = 0;
  for (let i = 0; i < line.length; i += 1) {
    if (line.charCodeAt(i) === 0x2500 && ++count > 20) return true;
  }
  return false;
}
/** 입력창과 그 아래 꾸밈(상태줄·안내줄)이 차지할 수 있는 줄 수. */
const FOOTER_REACH = 24;
/** 입력창이 없는 대화상자 화면 맨 아래에 붙는 상태줄을 찾을 최대 줄 수. */
const STATUS_REACH = 6;
/** 입력창 안의 글이 차지할 수 있는 줄 수. 두 가로줄이 이보다 멀면 입력창이 아니라 대화를 가르는 줄이다. */
const INPUT_ROWS = 12;
/** 입력창의 첫 줄은 프롬프트 기호로 시작한다. 두 가로줄 사이가 이렇게 시작하지 않으면 입력창으로 보지 않는다. */
const PROMPT_LINE = /^\s{0,2}[\u276f>\u203a\u00bb]/;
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
function openCodeFooterStart(lines: readonly string[]): number {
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

/** Codex 의 입력줄. 가로줄 없이 `› ` 로 시작한다. 선택지(`› 1. …`)도 같은 기호라 번호로 시작하면 뺀다. */
const CODEX_PROMPT = /^\u203a (?!\d+\. )/;
/** 슬래시 명령의 인자 안내: `[model]`, `<path> [--flag]`. */
const ARG_HINT = /^[[<][^\]>]*[\]>](?: [[<][^\]>]*[\]>])*$/;
const isGap = (ch: string): boolean => ch === " " || ch === "\u00a0";

/** 입력창의 범위와 각 줄의 plain 텍스트(아래쪽 구간). */
interface InputBox {
  /** 입력창이 시작하는 원문 줄 인덱스(윗 가로줄 포함, Codex 면 `› ` 줄). */
  start: number;
  head: number;
  last: number;
  cols: number;
  sig: string;
}

/** 확실히 알아본 입력창의 글 줄 범위 — Claude·agy 는 두 가로줄 사이, Codex 는 맨 아래의 `› ` 줄. */
function inputBox(lines: readonly string[]): InputBox | null {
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
const TABLE_SEP = /^\s*(?:[─━═]|:?-{2,})[ :─━═-]*[┼╋╪╬+|│┃║][ :─━═-]*(?:[─━═]|-{2,}:?)[ :─━═┼╋╪╬+|│┃║-]*\s*$/;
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

/** 상태줄을 폭에 맞춰 줄일 때의 하한(px). 스타일시트의 .tl.fit 과 같은 값이다. */
const FIT_MIN_PX = 8;
/** 표 묶음의 글자 크기를 정할 때 창 폭에서 뺄 여백(px): 화면 상자의 좌우 여백과 스타일시트의 .tl.fit 이 남기는 24px. */
const GRID_PAD = 48;
/** 손가락·휠로 굴린 뒤 이만큼(ms)은 스크롤을 사용자가 한 것으로 본다(관성으로 구르는 동안). */
const USER_SCROLL_MS = 1000;
/** 오른쪽 정렬용으로 보고 줄일 공백의 길이. */
const RIGHT_GAP = 8;
const ANSI_TOKEN = /\x1b\[[0-9;:?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|[^\p{M}‍]️|[\s\S]/gu;

/** 상태줄 로고를 그리는 글자: 블록 글자와 Powerline 삼각형(agy 로고 아랫줄의 양 끝 \uE0BA·\uE0B8). STATUS_STRONG 과 같은 범위. */
const STATUS_LOGO_CHAR = /[\u2580-\u259F\u{1FB00}-\u{1FBFF}\uE0B0-\uE0D7]/u;
const STATUS_LOGO_HEAD = /^[\s\u2580-\u259F\u{1FB00}-\u{1FBFF}\uE0B0-\uE0D7]*$/u;

/** 상태줄 머리의 로고가 차지하는 칸 수. 앞쪽 몇 칸이 공백과 로고 글자뿐이고 로고 글자가 둘 넘으면 로고로 본다. */
function logoCols(text: string): number {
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
function artCols(text: string): number {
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

const MASCOT_KEY = "mascot\n";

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
const PANEL_HEAD = /^ *[\u2502\u2503\u2551] */;
/** 목록 머리(1. • - 등). 접힌 줄은 머리 뒤 글자에 맞춰 들여 쓴다. */
const LIST_MARK = /^(?:[-*\u2022\u25E6\u25AA\u2023]|\d{1,3}[.)]) +/;
/** 오른쪽 테두리 글자. */
const RIGHT_BORDER = /[\u2502\u2503\u2551\u256E\u256F\u2510\u2518\u2557\u255D]$/;
/** 글 상자 줄로 그린 Row 의 key 머리 — 같은 줄을 보통 줄로 그린 것과 섞이지 않게. */
const PANEL_KEY = "panel\n";

const plain = (line: string): string => line.replace(ESCAPE, "");
/** 세로선 칸이 이보다 넓으면(깊이 들여 쓴 줄) 나누지 않는다 — 휴대폰 폭에서 글 칸이 한두 글자로 좁아진다. */
const PANEL_HANG_MAX = 24;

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

/** 줄을 앞 n 칸과 나머지로 가른다(무정규식 빠른 경로). 색상 코드는 칸을 따라간다. */
function splitAtCol(line: string, n: number): [string, string] {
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
function startsWithReset(s: string): boolean {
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
function hasTrailingBg(line: string): boolean {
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

/** 글 상자의 위·아래 테두리와 가름줄(╭───╮ ╰───╯ ├───┤): 양 끝 모서리 사이의 가로줄만 화면 폭에 맞춰 자른다. */
const FRAME_ROW = /^ *[\u256D\u2570\u250C\u2514\u2554\u255A\u251C\u255F\u2560\u2523].*[\u256E\u256F\u2510\u2518\u2557\u255D\u2524\u2562\u2563\u252B]$/;
const FRAME_HEAD = /^ *./u;
/**
 * 테두리 줄 뒤에 상자 밖의 글이 같은 줄에 이어진 것(╭───╮      [-]). 넓은 창에서 상자 오른쪽 빈 곳에 놓인 표시가 테두리 줄과
 * 한 줄을 쓴다. 그대로 두면 테두리 줄로 읽히지 않아 오른쪽 모서리가 화면 밖으로 잘린다.
 */
const FRAME_TRAILED = /^( *[\u256D\u2570\u250C\u2514\u2554\u255A\u251C\u255F\u2560\u2523].*?[\u256E\u256F\u2510\u2518\u2557\u255D\u2524\u2562\u2563\u252B]) +[^\u2500-\u257F\s][^\u2500-\u257F]*$/;

/** 그린 줄의 자식들을 flex 칸 하나에 옮긴다. 글 조각은 span 으로 감싸 세로선(.blk)과 나란히 선다. */
function column(cls: string, from: HTMLElement): HTMLElement {
  const col = document.createElement("span");
  col.className = cls;
  for (const child of [...from.childNodes]) {
    if (child.nodeType === Node.TEXT_NODE) {
      const wrap = document.createElement("span");
      wrap.append(child);
      col.append(wrap);
    } else col.append(child);
  }
  return col;
}

/**
 * 글 상자의 한 줄을 왼쪽 세로선 칸, 글 칸, 오른쪽 테두리 칸으로 나눠 그린다. 접힌 줄이 세로선 밖(맨 왼쪽)으로 나가지 않고 글 칸
 * 안에서 이어지며, 양쪽 세로선은 접힌 줄 높이만큼 내려온다. 오른쪽 테두리는 화면 오른쪽 끝에 붙고, 위·아래 테두리 줄은
 * 모서리를 양 끝에 둔 채 가운데 가로줄만 잘린다 — 상자가 화면 폭에 맞춰 닫힌다(스타일시트의 .tl.panel).
 */
export function renderPanel(raw: string, start: Style): Row {
  const text = plain(raw).trimEnd();
  const frame = FRAME_ROW.test(text);
  const trailed = frame ? null : FRAME_TRAILED.exec(text);
  if (trailed) {
    // 상자 밖의 글은 제 줄로 올려 오른쪽에 붙이고(넓은 창에서 있던 자리), 테두리 줄은 다른 테두리 줄처럼 화면 폭에 맞춰 닫는다.
    const [box, rest] = splitColumns(raw, displayCols(trailed[1]!));
    const main = renderPanel(box, start);
    const extra = renderLine(rest.replace(/^((?:\x1b\[[0-9;:]*m)*) +/, "$1"), main.end, true, false);
    const node = document.createElement("div");
    node.className = "tl trailed";
    node.append(extra.node, main.node);
    return { key: PANEL_KEY + styleKey(start) + raw, node, text: `${extra.text}\n${main.text}`, bgLogo: false, end: extra.end, line: raw, start };
  }
  const head = (frame ? FRAME_HEAD : PANEL_HEAD).exec(text);
  const hangCols = head && head[0].length <= PANEL_HANG_MAX ? head[0].length : 0;
  const cols = displayCols(text);
  const edged = frame || (RIGHT_BORDER.test(text) && cols > hangCols);
  if (!hangCols && !edged) {
    const row = renderLine(raw, start, true);
    return { ...row, key: PANEL_KEY + row.key };
  }
  const [lead, rest] = splitColumns(raw, hangCols);
  const [mid, side] = edged ? splitColumns(rest, cols - hangCols - 1) : [rest, ""];
  const left = renderLine(lead, start, true, false);
  const right = renderLine(mid, left.end, true, false);
  const node = document.createElement("div");
  node.className = "tl panel";
  if (hangCols) node.append(column("hang", left.node));
  const body = column(frame ? "run" : "flowed", right.node);
  const mark = frame ? 0 : (LIST_MARK.exec(right.text)?.[0].length ?? 0);
  if (mark) body.style.setProperty("--mark", String(mark));
  node.append(body);
  let tail = right;
  if (edged) {
    tail = renderLine(side.replace(/ /g, ""), right.end, true, false);
    const edge = column("edge", tail.node);
    // 글 줄은 테두리 앞에 한 칸을 띄운다 — 접힌 글이 세로선에 붙지 않게. 이미지 줄은 테두리에 딱 붙인다.
    if (!frame && !raw.includes(IMAGE_CELL)) {
      const gap = document.createElement("span");
      gap.textContent = " ";
      edge.prepend(gap);
    }
    node.append(edge);
  }
  return { key: PANEL_KEY + styleKey(start) + raw, node, text: left.text + right.text + (edged ? tail.text : ""), bgLogo: false, end: tail.end, line: raw, start };
}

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
function trailingCardBg(trimmed: string, tail: string, start: Style): string | undefined {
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

/** 왼쪽 세로 막대(`  ┃`) + 배경 채움 카드 줄을 `.tl.panel` 로 그려, 접혀도 세로 막대가 이어지고 배경이 화면 끝까지 채워지게 한다. */
function renderCardLine(raw: string, start: Style, cardBg: string): Row {
  const head = ACCENT_HEAD.exec(plainText(raw));
  const hangCols = head ? head[0].length : 0;
  if (!hangCols) return renderLine(raw, start, true);
  const [lead, rest] = splitColumns(raw, hangCols);
  const left = renderLine(lead, start, false, false);
  const right = renderLine(rest, left.end, true, false);
  const node = document.createElement("div");
  node.className = "tl panel card";
  node.append(column("hang", left.node));
  const body = column("flowed", right.node);
  body.style.background = cardBg;
  node.append(body);
  return { key: `${CARD_KEY}${cardBg}\n${styleKey(start)}${raw}`, node, text: left.text + right.text, bgLogo: false, end: right.end, line: raw, start };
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

/** 한 번 그리는 데 이 시간(ms) 이하로 들었으면 강제 휴식 없이 다음 rAF 에 곧바로 그린다(60Hz 스크롤 끊김 방지). */
const DRAW_BUDGET_MS = 14;
/** 예산을 넘긴 무거운 그리기 뒤에는 초과 시간의 이만큼을 쉰다. 쉬지 않고 흐르는 큰 화면이 메인 스레드를 독점하지 않게 한다. */
const DRAW_REST = 4;
/** 아무리 무거워도 이보다 오래 쉬지는 않는다 — 초당 네 번은 그린다. */
const DRAW_REST_MAX_MS = 250;
/** 전체 화면에서 스크롤로 화면 밖으로 밀려난 Row 를 보관하는 LRU 상한. 긴 대화의 위아래 왕복 스크롤 시 SGR 파싱·DOM 재생성을 건너뛴다. */
const ROW_CACHE_MAX = 2000;

class RowCache {
  private readonly buckets = new Map<string, Row[]>();
  private count = 0;

  take(key: string): Row | undefined {
    const list = this.buckets.get(key);
    if (!list || list.length === 0) return undefined;
    const row = list.pop()!;
    this.count -= 1;
    if (list.length === 0) this.buckets.delete(key);
    return row;
  }

  put(row: Row): void {
    const list = this.buckets.get(row.key);
    if (list) {
      this.buckets.delete(row.key);
      list.push(row);
      this.buckets.set(row.key, list);
    } else {
      this.buckets.set(row.key, [row]);
    }
    this.count += 1;
    while (this.count > ROW_CACHE_MAX) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.buckets.get(oldestKey)!;
      oldest.shift();
      this.count -= 1;
      if (oldest.length === 0) this.buckets.delete(oldestKey);
    }
  }

  clear(): void {
    this.buckets.clear();
    this.count = 0;
  }
}

/** 전체 화면에서 글자가 커질 수 있는 한도(px). 80칸짜리 pane 을 넓은 창에 띄워도 구석에 작게 몰리지 않게 한다. */
const MAX_FONT_PX = 17;
/**
 * 전체 화면에서 글자가 작아질 수 있는 한도(px). 칸을 다 넣으려고 이보다 줄이면 배율 1 화면에서 읽을 수 없다(304칸 pane 을
 * 1440 폭에 넣으면 7.5px). 그보다 넓은 화면은 이 크기로 두고 가로로 민다. 창 폭이나 기기와 상관없이 같다.
 */
const MIN_FONT_PX = 10;
/** 휴대폰 세로의 전체 화면은 칸에 맞추지 않고 줄을 접는다 — 304칸 pane 을 10px 로 두면 줄마다 옆으로 네다섯 화면을 밀어야 한다. */
const FLOW_MEDIA = "(max-width: 760px) and (orientation: portrait)";
/**
 * 줄을 접을 때의 글자 크기(px). 작게 보기와 같은 하한으로 둔다 — 12px 은 360px 폭에서 한 줄이 46칸이고 한글을 두 칸에
 * 맞춰 키우면 더 커 보여, 사용자가 크다며 10px 을 골랐다.
 */
const FLOW_FONT_PX = MIN_FONT_PX;
/** 줄 높이(글자 크기의 배수). 스타일시트의 .term 의 --term-line 과 같다. */
const LINE_EM = 1.22;
/**
 * 전체 화면이 pane 의 줄을 창 높이에 맞추려고 줄 높이를 고칠 수 있는 범위. 칸의 가로세로 비율이 창과 어긋나는 만큼을 자간이
 * 아니라 줄 간격으로 받는다 — 폭에 맞춘 글자 크기를 그대로 두고도 줄이 다 들어간다. 302×85 pane 을 2536×1390 창에 8px 칸으로
 * 넣는 데 1.13 이 든다(1.15 로 두었더니 그 창에서 칸이 한 눈금 작아져 양옆이 150px 씩 비었다). 1.1 아래는 글자의 위아래가
 * 이웃 줄에 닿고, 1.3 을 넘기면 줄 사이가 성겨 보인다. 두 칸에 맞춰 키운 한글은 줄 높이를 넘지 않게 스타일시트가 누른다.
 */
const LINE_MIN = 1.1;
const LINE_MAX = 1.3;

/** 상태줄 묶음의 요소와 그 안에 그려 둔 줄들(줄의 글 → 요소). */
interface MascotBand {
  node: HTMLDivElement;
  art: HTMLElement;
  side: HTMLElement;
  arts: Map<string, HTMLElement[]>;
  texts: Map<string, HTMLElement[]>;
}

function mascotBand(): MascotBand {
  const node = document.createElement("div");
  node.className = "tl mascot";
  const art = document.createElement("span");
  art.className = "mascot-art";
  const side = document.createElement("span");
  side.className = "mascot-text";
  node.append(art, side);
  return { node, art, side, arts: new Map(), texts: new Map() };
}

/**
 * 직전 줄 목록(prev)에서 이번 줄 목록(lines)의 Row 를 최대한 같은 상대 순서로 재사용한다.
 * 스크롤 시 빈 줄처럼 같은 키의 줄이 여럿 있어도 감지한 시프트에 맞춰 기존 노드를 먼저 찜해 두므로,
 * syncChildren 에서 멀쩡한 줄이 insertBefore 로 대량 재배치되지 않는다.
 *
 * 반환값 same 이 true 면 prev 와 노드 순서가 완전히 같아 syncChildren 을 건너뛸 수 있다.
 */
export function matchRows(
  prev: readonly Row[],
  lines: readonly string[],
  startStyle: Style,
  reflow: boolean,
  resetEach = false,
  cache?: RowCache,
): { rows: Row[]; end: Style; same: boolean; patched: boolean } {
  const n = lines.length;
  const pn = prev.length;
  // 1. 고유한 줄로 스크롤 시프트(i - prevIdx) 추정
  let shift = 0;
  if (pn > 0 && n > 0) {
    const unique = new Map<string, number>();
    for (let j = 0; j < pn; j += 1) {
      const k = prev[j]!.line;
      if (k.trim() === "") continue;
      unique.set(k, unique.has(k) ? -1 : j);
    }
    const votes = new Map<number, number>();
    let bestCount = 0;
    for (let i = 0; i < n; i += 1) {
      const j = unique.get(lines[i]!);
      if (j === undefined || j < 0) continue;
      const d = i - j;
      const c = (votes.get(d) ?? 0) + 1;
      votes.set(d, c);
      if (c > bestCount) {
        bestCount = c;
        shift = d;
      }
    }
  }
  // 2. 시프트 위치에서 줄 원문이 일치하는 기존 노드를 먼저 찜한다(빈 줄 포함 상대 순서 보존).
  const reserved = new Uint8Array(pn);
  for (let i = 0; i < n; i += 1) {
    const j = i - shift;
    if (j >= 0 && j < pn && prev[j]!.line === lines[i]!) reserved[j] = 1;
  }
  // 3. 찜되지 않은 기존 노드만 보조 풀에 둔다.
  const pool = new Map<string, Row[]>();
  for (let j = pn - 1; j >= 0; j -= 1) {
    if (reserved[j]) continue;
    const row = prev[j]!;
    const bucket = pool.get(row.key);
    if (bucket) bucket.push(row);
    else pool.set(row.key, [row]);
  }
  // 4. Pass 1: 키가 완전히 일치하는 줄을 먼저 짝지어, 다른 줄이 재사용할 기존 노드를 확정한다.
  // 직전 화면에 없으면 분리 Row LRU 캐시에서 꺼내 위아래 왕복 스크롤 시 DOM 재생성을 피한다.
  const used = new Set<Row>();
  const pending: Array<{ i: number; line: string; start: Style }> = [];
  let style = startStyle;
  let same = n === pn;
  const rows: Row[] = new Array(n);
  for (let i = 0; i < n; i += 1) {
    const full = lines[i]!;
    const line = reflow ? trimTrailing(full) : full;
    const s = resetEach ? (i === 0 ? startStyle : {}) : style;
    const key = styleKey(s) + line;
    const j = i - shift;
    let row: Row | undefined;
    if (j >= 0 && j < pn && reserved[j] === 1 && prev[j]!.key === key) {
      reserved[j] = 2;
      row = prev[j]!;
    } else {
      row = pool.get(key)?.pop() ?? cache?.take(key);
    }
    if (row) {
      used.add(row);
      if (same && row !== prev[i]) same = false;
      rows[i] = row;
      style = line === full ? row.end : tailStyle(row.end, full.slice(line.length));
    } else {
      pending.push({ i, line, start: s });
      style = full.includes("\x1b") ? tailStyle(s, full) : s;
    }
  }
  // 5. Pass 2: 제자리 갱신(shift === 0)은 같은 자리의 미사용 기존 노드를 patchLine 으로 고쳐 깜빡임을 막는다.
  // 스크롤(shift !== 0)에서는 밀려난 기존 노드를 덮어쓰지 않고 cache 에 온전히 보존해 왕복 스크롤 히트율을 높인다.
  let patched = false;
  for (const p of pending) {
    const j = p.i - shift;
    const reuse = shift === 0 && j >= 0 && j < pn ? prev[j] : undefined;
    let row: Row;
    if (reuse && reuse.runs !== undefined && !used.has(reuse)) {
      used.add(reuse);
      row = patchLine(reuse, p.line, p.start, reflow);
      patched = true;
    } else {
      row = renderLine(p.line, p.start, reflow);
    }
    if (same && row !== prev[p.i]) same = false;
    rows[p.i] = row;
  }
  if (cache) {
    for (let j = 0; j < pn; j += 1) {
      const row = prev[j]!;
      if (!used.has(row)) cache.put(row);
    }
  }
  return { rows, end: style, same, patched };
}


/** 고른 글의 한쪽 끝이 놓인 줄: 줄들이 담긴 요소, 그 안의 몇 번째 줄인지, 줄 글에서 몇 글자째인지, 그때의 줄 글. */
interface HeldEnd {
  box: Element;
  index: number;
  offset: number;
  text: string;
  node: Node;
}

function heldEnd(root: HTMLElement, node: Node | null, offset: number): HeldEnd | null {
  if (!node || !root.contains(node)) return null;
  let line: Node = node;
  while (line.parentElement && line.parentElement !== root && !line.parentElement.classList.contains("term-pane")) line = line.parentElement;
  const box = line.parentElement;
  if (!box || !(line instanceof Element)) return null;
  const range = document.createRange();
  range.selectNodeContents(line);
  range.setEnd(node, offset);
  return { box, index: Array.prototype.indexOf.call(box.children, line), offset: range.toString().length, text: line.textContent ?? "", node };
}

function placeEnd(end: HeldEnd): { node: Node; offset: number } | null {
  if (end.node.isConnected) return null;
  const line = end.box.isConnected ? end.box.children[end.index] : undefined;
  if (!line || line.textContent !== end.text) return null;
  const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
  let left = end.offset;
  let last: Text | null = null;
  for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
    if (left <= n.data.length) return { node: n, offset: left };
    left -= n.data.length;
    last = n;
  }
  return last ? { node: last, offset: last.data.length } : { node: line, offset: 0 };
}

/**
 * 화면을 다시 그리기 전에 부른다. 돌려준 함수를 그린 뒤에 부르면, 고른 글의 끝이 놓였던 줄이 **글은 그대로인 채** 새 요소로
 * 갈렸을 때(색·강조만 바뀜 — 마우스를 올린 줄의 강조가 그렇다) 선택을 같은 자리에 되살린다. 글이 바뀐 줄은 건드리지 않는다.
 * 고른 글이 없으면 아무 일도 하지 않는다.
 */
function holdSelection(root: HTMLElement): (() => void) | null {
  const sel = typeof window.getSelection === "function" ? window.getSelection() : null;
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const from = heldEnd(root, sel.anchorNode, sel.anchorOffset);
  const to = heldEnd(root, sel.focusNode, sel.focusOffset);
  if (!from || !to) return null;
  return () => {
    if (from.node.isConnected && to.node.isConnected) return;
    const a = placeEnd(from) ?? (from.node.isConnected ? { node: sel.anchorNode ?? from.node, offset: sel.anchorOffset } : null);
    const b = placeEnd(to) ?? (to.node.isConnected ? { node: sel.focusNode ?? to.node, offset: sel.focusOffset } : null);
    if (a && b) sel.setBaseAndExtent(a.node, a.offset, b.node, b.offset);
  };
}

/**
 * parent 의 자식을 nodes 로 맞춘다.
 * 기존 자식 중 상대 순서가 유지되는 가장 긴 부분 수열(LIS)은 그대로 두고,
 * 빠진 것만 떼고 새 노드와 순서가 어긋난 최소한의 노드만 insertBefore 로 끼운다.
 */
function syncChildren(parent: HTMLElement, nodes: readonly Node[]): boolean {
  const target = new Map<Node, number>();
  for (let i = 0; i < nodes.length; i += 1) target.set(nodes[i]!, i);
  const kept: number[] = [];
  let changed = false;
  for (let c = parent.firstChild; c; ) {
    const next = c.nextSibling;
    const idx = target.get(c);
    if (idx === undefined) {
      c.remove();
      changed = true;
    } else kept.push(idx);
    c = next;
  }
  // 남은 기존 자식들이 이미 목표 순서 그대로고 개수도 같으면 DOM 을 건드리지 않는다.
  const k = kept.length;
  let sorted = true;
  for (let i = 1; i < k; i += 1) {
    if (kept[i]! <= kept[i - 1]!) {
      sorted = false;
      break;
    }
  }
  if (sorted && k === nodes.length) return changed;
  // 기존 자식 중 움직이지 않아도 되는 최장 증가 부분 수열(LIS)을 구한다.
  const stay = new Uint8Array(nodes.length);
  if (sorted) {
    for (let i = 0; i < k; i += 1) stay[kept[i]!] = 1;
  } else if (k > 0) {
    const tails: number[] = [];
    const tailPos: number[] = [];
    const prevPos = new Int32Array(k).fill(-1);
    for (let i = 0; i < k; i += 1) {
      const v = kept[i]!;
      let lo = 0;
      let hi = tails.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (tails[mid]! < v) lo = mid + 1;
        else hi = mid;
      }
      tails[lo] = v;
      tailPos[lo] = i;
      if (lo > 0) prevPos[i] = tailPos[lo - 1]!;
    }
    for (let p = tailPos[tails.length - 1]!; p >= 0; p = prevPos[p]!) stay[kept[p]!] = 1;
  }
  // 뒤에서 앞으로 훑으며 LIS 에 없는 노드(새 노드·순서가 엇갈린 노드)만 바로 뒤 노드 앞에 끼운다.
  let after: Node | null = null;
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const node = nodes[i]!;
    if (!stay[i]) {
      parent.insertBefore(node, after);
      changed = true;
    }
    after = node;
  }
  return changed;
}

function firstTextNode(root: Node): Text | null {
  if (root.nodeType === Node.TEXT_NODE) return root as Text;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  return walker.nextNode() as Text | null;
}

function lastTextNode(root: Node): Text | null {
  if (root.nodeType === Node.TEXT_NODE) return root as Text;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let last: Text | null = null;
  let n: Node | null;
  while ((n = walker.nextNode())) last = n as Text;
  return last;
}

let measureRange: Range | undefined;

function charRect(node: Text, idx: number): { rect: DOMRect; len: number } | null {
  const data = node.data;
  if (idx < 0 || idx >= data.length) return null;
  const code = data.charCodeAt(idx);
  const len = code >= 0xd800 && code <= 0xdbff && idx + 1 < data.length ? 2 : 1;
  const range = (measureRange ??= document.createRange());
  range.setStart(node, idx);
  range.setEnd(node, idx + len);
  const rect = range.getBoundingClientRect();
  // 떼어진 텍스트 노드를 모듈 Range 가 붙들지 않도록 기준 노드를 놓는다.
  if (typeof Node !== "undefined" && document.documentElement instanceof Node) {
    range.setStart(document.documentElement, 0);
    range.collapse(true);
  }
  return rect.width > 0 || rect.height > 0 ? { rect, len } : null;
}

function prevCharIndex(data: string, offset: number): number {
  if (offset <= 0) return -1;
  let i = offset - 1;
  const code = data.charCodeAt(i);
  if (i > 0 && code >= 0xdc00 && code <= 0xdfff) i -= 1;
  return i;
}

/** 줄 접기 화면에서 (clientX, clientY)에 놓인 텍스트 노드와 글자 위치를 구한다. */
function resolveTextHit(
  scopeEl: HTMLElement,
  hitEl: Element,
  clientX: number,
  clientY: number,
  approxCell: number,
): { node: Text; offset: number; extraCols: number } | null {
  const doc = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  let node: Node | null = null;
  let offset = 0;
  if (typeof doc.caretPositionFromPoint === "function") {
    const pos = doc.caretPositionFromPoint(clientX, clientY);
    if (pos) {
      node = pos.offsetNode;
      offset = pos.offset;
    }
  } else if (typeof doc.caretRangeFromPoint === "function") {
    const range = doc.caretRangeFromPoint(clientX, clientY);
    if (range) {
      node = range.startContainer;
      offset = range.startOffset;
    }
  }
  if (node && node.nodeType === Node.ELEMENT_NODE && scopeEl.contains(node)) {
    const child = node.childNodes[offset] ?? node.childNodes[offset - 1];
    if (child) {
      const fromEnd = offset >= node.childNodes.length;
      const tn = fromEnd ? lastTextNode(child) : firstTextNode(child);
      if (tn) {
        node = tn;
        offset = fromEnd ? tn.data.length : 0;
      }
    }
  }
  if (!node || !scopeEl.contains(node) || node.nodeType !== Node.TEXT_NODE) {
    const fallback = firstTextNode(hitEl);
    if (!fallback || !scopeEl.contains(fallback)) return null;
    node = fallback;
    offset = 0;
  }
  const text = node as Text;
  if (!text.data || text.data === "\u200b") return null;

  // caretPositionFromPoint 는 경계(글자 왼쪽·오른쪽)를 돌려주므로 offset 과 offset-1 의 실제 사각형을 비교해 눌린 글자를 고른다.
  const candIndices: number[] = [];
  if (offset < text.data.length) candIndices.push(offset);
  const prevIdx = prevCharIndex(text.data, offset);
  if (prevIdx >= 0) candIndices.push(prevIdx);

  let best: { idx: number; rect: DOMRect; len: number } | null = null;
  let bestDist = Infinity;
  for (const idx of candIndices) {
    const info = charRect(text, idx);
    if (!info) continue;
    const { rect, len } = info;
    const dx = clientX < rect.left ? rect.left - clientX : clientX > rect.right ? clientX - rect.right : 0;
    const dy = clientY < rect.top ? rect.top - clientY : clientY > rect.bottom ? clientY - rect.bottom : 0;
    const dist = dy * 10 + dx;
    if (dist < bestDist) {
      bestDist = dist;
      best = { idx, rect, len };
    }
  }
  if (!best) return null;
  const cell = Math.max(4, approxCell);
  if (clientY < best.rect.top - 6 || clientY > best.rect.bottom + 6) return null;
  if (clientX < best.rect.left - cell) return null;
  if (clientX > best.rect.right + cell) {
    const extraCols = Math.max(1, Math.floor((clientX - best.rect.right) / cell));
    return { node: text, offset: best.idx + best.len, extraCols };
  }
  return { node: text, offset: best.idx, extraCols: 0 };
}

/** scopeEl 안에서 targetText 의 charOffset 앞까지 차지하는 0-based 표시 칸 수(.edge 테두리 장식 제외). */
function colBeforeNode(scopeEl: HTMLElement, targetText: Text, charOffset: number): number {
  const walker = document.createTreeWalker(scopeEl, NodeFilter.SHOW_TEXT);
  let cols = 0;
  let n: Node | null;
  while ((n = walker.nextNode())) {
    if (n.parentElement?.closest(".edge")) continue;
    if (n === targetText) {
      cols += rawDisplayCols((n as Text).data.slice(0, charOffset));
      return cols;
    }
    cols += rawDisplayCols((n as Text).data);
  }
  return -1;
}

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

/** pool 에서 key 가 일치하고 아직 이번 프레임에 쓰이지 않은 Row 하나를 꺼내 used 에 기록한다. */
function takeFromPool(pool: Map<string, Row[]>, key: string, used?: Set<Row>): Row | undefined {
  const bucket = pool.get(key);
  if (!bucket) return undefined;
  while (bucket.length > 0) {
    const cand = bucket.pop()!;
    if (cand.key !== key || used?.has(cand)) continue;
    used?.add(cand);
    return cand;
  }
  return undefined;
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
    // 손가락으로 쓰는 기기(휴대폰·태블릿)는 흐르는 화면을 초당 4번까지만 받는다 — 배터리와 발열 때문이다(서버의 TERM_CALM_LIVE_MS).
    const calm = this.options.live && matchMedia("(pointer: coarse)").matches ? "&calm=1" : "";
    const source = new EventSource(withKey(`/api/term?pane=${encodeURIComponent(paneId)}&back=${back}${this.options.live ? "&live=1" : ""}${calm}${this.opening ? `&open=${this.opening.id}` : ""}`));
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

// ── 키 입력 ────────────────────────────────────────────────────────────────────────────────────

/** herdr 가 pane 의 모드에 맞춰 인코딩해 주는 논리 키. */
const LOGICAL: Record<string, string> = {
  Enter: "enter",
  Escape: "esc",
  Tab: "tab",
  Backspace: "backspace",
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
};

/** herdr 에 논리 키가 없어 바이트로 직접 넣는 키(수정자 있으면 CSI 파라미터로 인코딩). */
const RAW: Record<string, { plain: string; mod: (m: number) => string }> = {
  Home: { plain: "\x1b[H", mod: (m) => `\x1b[1;${m}H` },
  End: { plain: "\x1b[F", mod: (m) => `\x1b[1;${m}F` },
  PageUp: { plain: "\x1b[5~", mod: (m) => `\x1b[5;${m}~` },
  PageDown: { plain: "\x1b[6~", mod: (m) => `\x1b[6;${m}~` },
  Delete: { plain: "\x1b[3~", mod: (m) => `\x1b[3;${m}~` },
  Insert: { plain: "\x1b[2~", mod: (m) => `\x1b[2;${m}~` },
};

/**
 * 한글 IME 활성화 중 e.key 가 "Process" 로 올 때 물리 키 코드(KeyboardEvent.code)에서 영문·논리 키를 복원한다.
 * Ctrl/Alt 조합이나 ctrl+x 직후 연속 키(ctrl+x x, ctrl+x b 등)가 한글 조합에 삼켜지지 않게 하는 용도다.
 */
export function codeToKey(code: string, shift = false): string | null {
  if (/^Key([A-Z])$/.test(code)) {
    const ch = code.slice(3);
    return shift ? ch : ch.toLowerCase();
  }
  if (/^Digit([0-9])$/.test(code)) return code.slice(5);
  if (code === "Space") return " ";
  if (code === "Minus") return shift ? "_" : "-";
  if (code === "BracketLeft") return shift ? "{" : "[";
  if (code === "BracketRight") return shift ? "}" : "]";
  if (code === "Backslash") return shift ? "|" : "\\";
  if (code in LOGICAL || code in RAW || /^F([1-9]|1[0-2])$/.test(code)) return code;
  return null;
}

/**
 * 한글 자판으로 친 자모를 두벌식에서 같은 자리의 영문 글자로. Ctrl·Alt 조합은 PC 에서도 IME 를 거치지 않고 영문 자리로
 * 가므로, 한글 자판을 띄운 채 Alt 를 걸고 ㅡ 를 눌러도 Alt+M 이 되게 한다.
 */
const DUBEOLSIK: Record<string, string> = Object.fromEntries(
  [..."ㅂㅈㄷㄱㅅㅛㅕㅑㅐㅔㅁㄴㅇㄹㅎㅗㅓㅏㅣㅋㅌㅊㅍㅠㅜㅡㅃㅉㄸㄲㅆㅒㅖ"].map((jamo, i) => [jamo, "qwertyuiopasdfghjklzxcvbnmQWERTOP"[i]!]),
);

/** Shift 를 누른 채 치는 기호(미국 자판)와 그 자리의 본래 글자. 조합 키 이름을 자리 기준으로 적는 데 쓴다. */
const UNSHIFTED: Record<string, string> = Object.fromEntries([...'!@#$%^&*()+{}|:"<>?~'].map((sym, i) => [sym, "1234567890=[]\\;',./`"[i]!]));

/** 조합 키. 실제 키보드에서 눌린 것이든, 화면 단추로 걸어 둔 것이든. */
interface Mods {
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
}

type Input = { text?: string; keys?: string[]; raw?: boolean };

/** Ctrl+X 프리픽스 뒤 후속 키(ctrl+x x, ctrl+x tab 등)를 연속 코드로 인정하는 시간 창(ms). */
const CHORD_WINDOW_MS = 1500;
/** 한글 IME 환경에서 코드 후속 키를 keydown 에서 가로챈 직후 IME 가 뒤늦게 흘릴 수 있는 단일 자모를 버리는 창(ms). */
const CHORD_ECHO_DROP_MS = 150;

/** 웹에서 보낸 편집 키의 에코로 인정하는 시간 창(ms). 이보다 늦은 입력창 변화는 외부(PC 터미널) 편집으로 본다. */
const LOCAL_EDIT_WINDOW_MS = 2000;

export type CaretAction =
  | { kind: "left" }
  | { kind: "right" }
  | { kind: "home" }
  | { kind: "end" }
  | { kind: "killBefore" }
  | { kind: "killAfter" }
  | { kind: "killWord" }
  | { kind: "newline" }
  | { kind: "delete" }
  | { kind: "backspace" }
  | { kind: "space"; count: number }
  | { kind: "edit"; trail: number; newline?: boolean }
  | { kind: "vertical" }
  | { kind: "reset" }
  | { kind: "hide" };

/** pane 으로 보낸 입력이 입력창 커서 위치에 어떤 영향을 주는지 분류한다. 스크롤 등 무관한 입력은 null. */
export function classifyInput(input: Input): CaretAction | null {
  if (input.keys?.length) {
    const key = input.keys[input.keys.length - 1]!.toLowerCase();
    if (key === "left") return { kind: "left" };
    if (key === "right") return { kind: "right" };
    if (key === "up" || key === "down") return { kind: "vertical" };
    if (key === "backspace") return { kind: "backspace" };
    if (key === "ctrl+w") return { kind: "killWord" };
    if (key === "ctrl+a") return { kind: "home" };
    if (key === "ctrl+u") return { kind: "killBefore" };
    if (key === "ctrl+e") return { kind: "end" };
    if (key === "ctrl+k") return { kind: "killAfter" };
    if (key === "enter" || key === "esc" || key === "tab" || key === "ctrl+c" || key === "ctrl+d" || key === "ctrl+r") return { kind: "reset" };
    if (key === "shift+enter" || key === "alt+enter") return { kind: "newline" };
    if (key === "alt+b" || key === "alt+f" || key === "alt+shift+b" || key === "alt+shift+f") return { kind: "hide" };
    if (/(?:^|\+)(?:left|right|up|down)$/.test(key)) return { kind: "hide" };
    return null;
  }
  const text = input.text;
  if (!text) return null;
  if (text === "\x1b[H" || text === "\x1b[1~" || text === "\x01") return { kind: "home" };
  if (text === "\x15") return { kind: "killBefore" };
  if (text === "\x1b[F" || text === "\x1b[4~" || text === "\x05") return { kind: "end" };
  if (text === "\x0b") return { kind: "killAfter" };
  if (text === "\x1b[3~") return { kind: "delete" };
  if (text === "\x7f" || text === "\x08") return { kind: "backspace" };
  if (text === "\x17") return { kind: "killWord" };
  if (text === "\x03" || text === "\x04" || text === "\x12") return { kind: "reset" };
  if (text === "\x1bb" || text === "\x1bf" || text === "\x1bB" || text === "\x1bF") return { kind: "hide" };
  // 페이지 넘기기·휠 신호·마우스 클릭·알 수 없는 제어 시퀀스는 입력 커서를 건드리지 않는다.
  if (text.startsWith("\x1b") || (text.length === 1 && text.charCodeAt(0) < 0x20)) return null;
  if (/^ +$/.test(text)) return { kind: "space", count: text.length };
  const nl = Math.max(text.lastIndexOf("\n"), text.lastIndexOf("\r"));
  const lastLine = nl >= 0 ? text.slice(nl + 1) : text;
  const trail = lastLine.length - lastLine.replace(/ +$/, "").length;
  return nl >= 0 ? { kind: "edit", trail, newline: true } : { kind: "edit", trail };
}

/** 키 하나(KeyboardEvent.key 의 값)와 조합 키를 pane 으로 보낼 입력으로 바꾼다. 보낼 것이 없으면 null. */
function chord(key: string, mods: Mods): Input | null {
  const logical = LOGICAL[key];
  if (logical) {
    return { keys: [`${mods.ctrl ? "ctrl+" : ""}${mods.alt ? "alt+" : ""}${mods.shift ? "shift+" : ""}${logical}`] };
  }
  const raw = RAW[key];
  if (raw) {
    const mod = 1 + (mods.shift ? 1 : 0) + (mods.alt ? 2 : 0) + (mods.ctrl ? 4 : 0);
    return { text: mod === 1 ? raw.plain : raw.mod(mod), raw: true };
  }
  if (/^F([1-9]|1[0-2])$/.test(key)) return { keys: [key.toLowerCase()] };
  if ([...key].length !== 1) return null;
  if (!mods.ctrl && !mods.alt) return { text: key };
  const ch = DUBEOLSIK[key] ?? key;
  // Ctrl·Alt 조합은 모두 herdr 논리 키로 보낸다 — herdr 가 pane 모드에 맞춰 인코딩한다(Kitty 키보드 프로토콜의 Claude Code 에는
  // CSI u, 일반 셸에는 제어 문자·ESC 접두). 바이트를 직접 만들던 판에는 Ctrl+숫자·기호가 버려졌고(ctrl+1, ctrl+/, ctrl+.),
  // Alt+Shift+P 의 `ESC P`·Alt+[ 의 `ESC [` 가 Kitty 모드의 앱에서 DCS·CSI 의 머리로 읽혔다.
  // 키 이름은 실제 자판처럼 shift 를 뗀 자리의 글자로 적는다(Ctrl+? → ctrl+shift+/): Kitty 모드의 앱은 그 자리로 단축키를 맞춘다.
  let base = ch;
  let shift = mods.shift;
  if (/^[a-zA-Z]$/.test(ch)) {
    // 화면 자판에서 조합 키를 걸고 친 대문자는 Shift 를 누른 것이다.
    if (!mods.ctrl && ch !== ch.toLowerCase()) shift = true;
    base = ch.toLowerCase();
  } else if (ch === " ") {
    base = "space";
  } else if (ch === "_" && mods.ctrl) {
    // Ctrl+_ 는 그대로 둔다 — 셸의 되돌리기(\x1f)이고 Claude Code 도 ctrl+_ 로 묶어 둔다.
    shift = false;
  } else if (ch in UNSHIFTED) {
    base = UNSHIFTED[ch]!;
    shift = true;
  }
  return { keys: [`${mods.ctrl ? "ctrl+" : ""}${mods.alt ? "alt+" : ""}${shift ? "shift+" : ""}${base}`] };
}

function isCtrlX(input: Input): boolean {
  return (input.keys?.length === 1 && input.keys[0]?.toLowerCase() === "ctrl+x") || input.text === "\x18";
}

function isModifierOnly(key: string): boolean {
  return key === "Control" || key === "Shift" || key === "Alt" || key === "Meta" || key === "AltGraph";
}

/** 키 입력 하나를 pane 으로 보낼 입력으로 바꾼다. 보낼 것이 없으면(조합 키만 눌림 등) null. */
export function keyToInput(e: KeyboardEvent, held: { ctrl: boolean; alt: boolean } = { ctrl: false, alt: false }): Input | null {
  if (e.metaKey) return null;
  const ctrl = e.ctrlKey || held.ctrl;
  const alt = e.altKey || held.alt;
  let key = e.key;
  // 한글 IME 가 Process 로 삼킨 Ctrl/Alt 조합은 물리 키 코드에서 영문 키를 복원한다.
  if ((ctrl || alt) && (key === "Process" || key === "Unidentified")) {
    const recovered = codeToKey(e.code, e.shiftKey);
    if (!recovered) return null;
    key = recovered;
  }
  return chord(key, { ctrl, alt, shift: e.shiftKey });
}

const BACK_LINES = 1200;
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
 * pane 으로 가는 자판 입력. 숨은 입력란 하나로 키와 한글 조합을 받아 완성된 글자만 보낸다 — 전체 화면과, 넓은 화면
 * 가운데의 무대(detail.ts)가 함께 쓴다. 화면을 어떻게 그리는지와는 상관없다: 키는 바이트 그대로 pane 으로 가고,
 * 커서는 pane 의 앱이 제 화면에 그린 것이다.
 */
export class TermKeys {
  readonly ime = document.createElement("textarea");
  /** 화면 단추로 걸어 둔 조합 키. 다음 키 하나에 붙고 풀린다. */
  readonly held = { ctrl: false, alt: false };
  private pending = "";
  /** 모아 둔 글자가 갈 pane — 친 때의 pane 이다. 보내기 전에 보는 pane 이 바뀌어도 엉뚱한 곳으로 가지 않는다. */
  private pendingPane = "";
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  /** 보내기 순서를 지키는 직렬 FIFO 큐 — ctrl+x 뒤 x·tab·화살표가 HTTP 경쟁으로 뒤바뀌지 않게 한다. */
  private readonly queue: Array<{ pane: string; input: Input }> = [];
  private inFlight = false;
  /** ctrl+x 프리픽스 직후 후속 키(ctrl+x x, ctrl+x tab 등)를 기다리는 마감 시각. */
  private chordUntil = 0;
  /** 한글 IME 중 코드 후속 키를 keydown 에서 가로챈 뒤 뒤따라 올 수 있는 자모 에코를 버리는 마감 시각. */
  private dropEchoUntil = 0;
  /** 화면 자판이 조합 중인지(한글, 또는 단어 추천을 켠 영문). */
  private composing = false;
  /** 조합이 끝나기 전에 이미 보낸 앞부분. 뒤늦게 오는 compositionend 에서 떼어 낸다. */
  private sentEarly = "";
  onError: ((message: string) => void) | undefined;
  /** 터미널에 붙여넣은 긴 글이 서버에서 파일로 자동 첨부되었을 때 알린다. */
  onConvertedFile: ((info: ConvertedFileInfo) => void) | undefined;
  /** Shift+Esc — 터미널에서 나간다. */
  onLeave: (() => void) | undefined;
  /** 걸어 둔 조합 키가 바뀌었다. */
  onHeld: ((which: "ctrl" | "alt", on: boolean) => void) | undefined;
  /** 입력창 커서 위치에 영향을 주는 키를 보냈다. */
  onCaret: ((action: CaretAction) => void) | undefined;

  constructor(private readonly paneOf: () => string) {
    this.ime.className = "ime";
    this.ime.setAttribute("aria-label", t("터미널 입력"));
    this.ime.rows = 1;
    this.ime.autocapitalize = "off";
    this.ime.spellcheck = false;
    this.ime.addEventListener("keydown", (e) => this.handleKey(e));
    this.ime.addEventListener("compositionstart", () => {
      // 새 조합이다 — 앞서 끊은 조합의 확정이 뒤늦게 올 일은 없다.
      this.composing = true;
      this.sentEarly = "";
    });
    this.ime.addEventListener("input", (e) => {
      const ie = e as InputEvent;
      if (this.dropEchoUntil > 0) {
        const dropping = performance.now() <= this.dropEchoUntil;
        this.dropEchoUntil = 0;
        if (dropping) {
          // 조합 중 입력란을 비우면 직후(또는 다음 키를 누를 때) compositionend 로 같은 자모가 뒤늦게 돌아온다.
          // sentEarly 에 기록해 두어 takeEarly 가 뒤따르는 에코까지 마저 떼어 내게 한다.
          this.sentEarly = ie.isComposing ? (ie.data || this.ime.value) : "";
          this.ime.value = "";
          this.composing = false;
          return;
        }
      }
      const data = ie.data;
      if (ie.isComposing) {
        this.composing = true;
        // 조합 키를 걸어 두었으면 조합이 끝나기를 기다리지 않는다 — 한글 자판은 ㅡ 하나를 다음 글자가 올 때까지 쥐고 있다.
        // 첫 글자에 조합 키를 붙여 보내고, 입력란을 비워 조합을 끊는다.
        if (this.isHeld() && data) {
          this.sentEarly = data;
          this.ime.value = "";
          this.composing = false;
          this.typeHeld([...data].at(-1)!);
        }
        return;
      }
      const typed = this.takeEarly(this.ime.value);
      this.ime.value = "";
      // 모바일 클립보드 칩 등으로 긴 글이 input 으로 들어온 경우 raw(줄바꿈=Enter) 대신 붙여넣기 경로로 보낸다.
      if (isLargeText(typed)) {
        this.flush();
        this.send({ text: typed });
        return;
      }
      if (this.isHeld()) this.typeHeld(typed);
      else this.type(typed);
    });
    // 화면 자판은 지우기·줄바꿈·클립보드 붙여넣기를 keydown/paste 가 아니라 이 이벤트로만 알려 주는 경우가 많다.
    this.ime.addEventListener("beforeinput", (e) => {
      if (e.isComposing) return;
      if (e.inputType === "deleteContentBackward" && this.ime.value === "") {
        e.preventDefault();
        this.flush();
        this.sendHeld(chord("Backspace", this.mods()));
      } else if (e.inputType === "insertLineBreak" || e.inputType === "insertParagraph") {
        e.preventDefault();
        this.flush();
        this.sendHeld(chord("Enter", this.mods()));
      } else if (e.inputType === "insertFromPaste" || e.inputType === "insertText" || e.inputType === "insertFromDrop") {
        const data = e.data ?? e.dataTransfer?.getData("text/plain") ?? "";
        if (isLargeText(data)) {
          e.preventDefault();
          this.flush();
          this.send({ text: data });
        }
      }
    });
    this.ime.addEventListener("compositionend", (e) => {
      this.composing = false;
      const rest = this.takeEarly(e.data ?? "");
      if (!rest) {
        this.ime.value = "";
        return;
      }
      if (this.dropEchoUntil > 0) {
        const dropping = performance.now() <= this.dropEchoUntil;
        this.dropEchoUntil = 0;
        if (dropping) {
          this.ime.value = "";
          return;
        }
      }
      this.type(rest);
      this.ime.value = "";
    });
    this.ime.addEventListener("paste", (e) => {
      e.preventDefault();
      // 붙여넣기는 herdr 가 pane 의 붙여넣기 모드에 맞춰 감싸 넣도록 text 로 보낸다.
      const text = e.clipboardData?.getData("text/plain") ?? "";
      this.flush();
      if (text) this.send({ text });
    });
  }

  /** 입력에서 손을 뗀다 — 조합 중이던 글자와 모아 둔 글자를 보내고, 걸어 둔 조합 키와 코드 대기를 푼다. */
  release(): void {
    this.chordUntil = 0;
    this.dropEchoUntil = 0;
    this.commitComposition();
    this.flush();
    this.setHeld("ctrl", false);
    this.setHeld("alt", false);
  }

  private isHeld(): boolean {
    return this.held.ctrl || this.held.alt;
  }

  private mods(): Mods {
    return { ctrl: this.held.ctrl, alt: this.held.alt, shift: false };
  }

  setHeld(which: "ctrl" | "alt", on: boolean): void {
    this.held[which] = on;
    this.onHeld?.(which, on);
  }

  /** 조합 키를 붙인 입력을 보내고 걸어 둔 조합 키를 푼다. */
  sendHeld(input: Input | null, caret = true): void {
    if (!input) return;
    this.chordUntil = isCtrlX(input) ? performance.now() + CHORD_WINDOW_MS : 0;
    this.send(input, this.paneOf(), caret);
    this.setHeld("ctrl", false);
    this.setHeld("alt", false);
  }

  /** 조합 키를 걸어 둔 채 들어온 글자. 첫 글자에만 붙이고 나머지는 그대로 친다. */
  private typeHeld(text: string): void {
    const [first, ...rest] = [...text];
    if (!first) return;
    this.flush();
    const input = chord(first, this.mods());
    // 조합 키를 붙일 수 없는 글자(Ctrl+완성된 한글 등)는 그냥 치고, 걸어 둔 것은 다음 키를 위해 남긴다.
    if (input) this.sendHeld(input);
    else this.type(first);
    this.type(rest.join(""));
  }

  /** 조합 중인 글자를 확정해 먼저 보낸다 — 키 줄 단추가 그보다 앞질러 가지 않게. */
  commitComposition(): void {
    if (!this.composing || !this.ime.value) return;
    const text = this.ime.value;
    this.sentEarly = text;
    this.ime.value = "";
    this.composing = false;
    this.type(text);
    this.flush();
  }

  /**
   * 조합을 끊고 먼저 보낸 글자가 뒤늦게 다시 들어오면 떼어 낸다. 입력란을 비우면 브라우저는 조합을 접지만 화면 자판은
   * 저마다 달라서, 쥐고 있던 글자를 compositionend 로도, 그냥 글자 넣기로도 다시 보낼 수 있다.
   */
  private takeEarly(text: string): string {
    const early = this.sentEarly;
    this.sentEarly = "";
    return early && text.startsWith(early) ? text.slice(early.length) : text;
  }

  send(input: { text?: string; keys?: string[]; raw?: boolean }, pane = this.paneOf(), caret = true): void {
    if (!pane) return;
    if (caret && pane === this.paneOf()) {
      const action = classifyInput(input);
      if (action) this.onCaret?.(action);
    }
    this.queue.push({ pane, input });
    this.pump();
  }

  private pump(): void {
    if (this.inFlight) return;
    if (this.queue.length === 0) {
      if (this.pending) this.flush();
      return;
    }
    const next = this.queue.shift()!;
    this.inFlight = true;
    void sendInput(next.pane, next.input)
      .then(
        (res) => {
          if (res?.convertedFile) this.onConvertedFile?.(res.convertedFile);
        },
        (e: Error) => this.onError?.(e.message),
      )
      .finally(() => {
        this.inFlight = false;
        this.pump();
      });
  }

  /**
   * 친 글자는 키보드가 보내는 바이트 그대로(raw) 넣는다 — text 로 보내면 붙여넣기로 취급돼, 키 입력을
   * 기다리는 대화상자가 받지 않는다.
   *
   * 앞서 보낸 입력의 답을 기다리는 동안 친 글자는 모아 두었다가 한 번에 보낸다. 글자마다 요청을 줄 세우면
   * herdr 가 느리게 답할 때(한 번에 0.1초까지) 빨리 칠수록 뒤로 밀린다.
   */
  private type(text: string): void {
    if (!text) return;
    const pane = this.paneOf();
    if (this.pending && pane !== this.pendingPane) this.flush();
    this.pendingPane = pane;
    this.pending += text;
    if (this.inFlight || this.queue.length > 0) return;
    // 조합이 끝나며 한꺼번에 들어오는 글자들을 한 번에 싣도록 이번 차례가 끝난 뒤에 보낸다.
    clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => this.flush(), 0);
  }

  flush(): void {
    clearTimeout(this.flushTimer);
    if (!this.pending) return;
    const text = this.pending;
    this.pending = "";
    this.send({ text, raw: true }, this.pendingPane);
  }

  /**
   * 키 이벤트 하나를 처리한다. `direct` 가 true 면(전체 화면에서 초점이 ime 밖에 있을 때 복구 전달)
   * 일반 1글자도 input 이벤트를 기다리지 않고 여기서 바로 보낸다.
   */
  handleKey(e: KeyboardEvent, direct = false): void {
    // 이 안에서 누른 키는 월드의 단축키가 아니다.
    e.stopPropagation();
    if (e.key === "Escape" && e.shiftKey) {
      e.preventDefault();
      this.onLeave?.();
      return;
    }
    if (isModifierOnly(e.key)) return;
    // 복사·붙여넣기 같은 브라우저 조합은 한글 IME 상태에서도 그대로 둔다.
    if (e.ctrlKey && e.shiftKey && (/^[cv]$/i.test(e.key) || e.code === "KeyC" || e.code === "KeyV")) return;
    if (e.ctrlKey && !e.shiftKey && (e.key.toLowerCase() === "v" || e.code === "KeyV")) return;

    const hasMod = e.ctrlKey || e.altKey || this.held.ctrl || this.held.alt;
    const inChord = this.chordUntil > 0 && performance.now() <= this.chordUntil;

    // 한글 조합 중 일반 글자는 IME 에 맡긴다. 단 Ctrl/Alt 조합이나 ctrl+x 직후 코드 후속 키는 가로챈다.
    if (!hasMod && !inChord && (e.isComposing || e.key === "Process")) return;

    // ctrl+x 직후 1키(ctrl+x x, ctrl+x b 등): 한글 IME 가 켜져 있어도 물리 키에서 ASCII 문자를 뽑아 바로 보낸다.
    if (inChord && !hasMod) {
      this.chordUntil = 0;
      const key =
        e.key === "Process" || e.key === "Unidentified" || e.key in DUBEOLSIK
          ? (codeToKey(e.code, e.shiftKey) ?? DUBEOLSIK[e.key] ?? e.key)
          : e.key;
      const input = chord(key, { ctrl: false, alt: false, shift: e.shiftKey });
      if (!input) return;
      e.preventDefault();
      if (e.isComposing || e.key === "Process" || e.key in DUBEOLSIK) {
        this.ime.value = "";
        this.composing = false;
        this.dropEchoUntil = performance.now() + CHORD_ECHO_DROP_MS;
      }
      this.flush();
      this.sendHeld(input.text !== undefined && !input.raw ? { text: input.text, raw: true } : input, false);
      return;
    }

    if (hasMod && this.composing && this.ime.value) this.commitComposition();
    const input = keyToInput(e, this.held);
    if (!input) return;
    // 그냥 글자는 평소엔 input 이벤트로 받는다(한글 조합과 같은 길). 초점 복구 직후(direct)에만 바로 보낸다.
    if (input.text !== undefined && !input.raw) {
      if (!direct) return;
      e.preventDefault();
      this.flush();
      this.send({ text: input.text, raw: true });
      return;
    }
    e.preventDefault();
    this.flush();
    this.sendHeld(input, !inChord);
  }
}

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
