// 터미널의 테마와 글꼴: 사용자의 터미널 색을 받아 오고, 글자 크기마다 한 칸의 실제 폭을 재서 눈금에 맞춘다.
import { get } from "./api.ts";
import { setPalette } from "./term-ansi.ts";

interface TermTheme {
  background: string;
  foreground: string;
  palette: string[];
}

/** 사용자의 터미널 테마를 받아 온다. 화면의 색은 그 배경을 전제로 골라진 것이다. */
export async function loadTermTheme(): Promise<void> {
  try {
    // 밝은/어두운 테마를 나눠 적은 터미널 설정에서 어느 쪽을 쓸지는 이 기기의 모드로 고른다.
    const scheme = matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
    const theme = await get<TermTheme>(`/api/term/theme?scheme=${scheme}`);
    setPalette(theme.palette);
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
export interface CellFit {
  /** 글자 크기(px). snap 이면 칸이 기기 픽셀의 정수배가 되도록 고친 값. */
  size: number;
  /** 칸 폭(px). */
  cell: number;
  /** 글자 사이에 더할 간격(px). */
  spacing: number;
}

const cellFits = new Map<string, CellFit>();
/** 잰 값이 달라질 수 있는 일(글꼴이 늦게 옴, 화면 배율 바뀜)이 생기면 화면들이 다시 맞춘다. */
export const cellChanged = new EventTarget();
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
export function cellFit(sizePx: number, snap: boolean, minPx = 0): CellFit | undefined {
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
