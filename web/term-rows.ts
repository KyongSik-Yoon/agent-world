// 줄 하나를 DOM 으로 그린다: 여느 줄, 글 상자, 카드, 상태줄 묶음. 그려 둔 줄(Row)을 다시 쓰고 바뀐 조각만 고치는 일도 여기서 한다.
//
// 새 변환을 넣으면 Row 의 key 에 그 입력이 다 들어가는지 본다 — 빠지면 옛 그림이 재사용된다.
import { drawnClass } from "./cells.ts";
import { applySgr, CARET_MARK, css, displayCols, ESCAPE, IMAGE_CELL_RE, JOINS, plain, plainText, splitColumns, type Style, styleKey, tailStyle, trimTrailing, VS16, WIDE } from "./term-ansi.ts";
import { ACCENT_HEAD, BLOCK_RULE, FRAME_HEAD, FRAME_ROW, FRAME_TRAILED, LIST_MARK, PANEL_HANG_MAX, PANEL_HEAD, RIGHT_BORDER, RULE_LINE } from "./term-layout.ts";
import { IMAGE_CELL, IMAGE_ORIGIN, kittyColorFromRule, kittyRowIndex } from "./termimages.ts";

/** 고정폭 글꼴이 제 너비로 그려 주는 글자들 — 나머지는 상자에 넣어 칸을 맞춘다. */
/** 두 칸 글자 가운데 그림 글자. 한글·한자와 달리 이미 두 칸쯤 넓어 키우지 않는다. */
const EMOJI = /[\u{1F300}-\u{1FAFF}\p{Emoji_Presentation}\uFE0F]/u;
const SAFE = /[ -\u024F\u2800-\u28FF]/;
/** cells() 가 특수 span 없이 텍스트 노드 하나로만 그리는 안전한 조각(ASCII·라틴·점자). */
const PLAIN_SAFE = /^[ -\u024F\u2800-\u28FF]+$/;
/** 한 덩어리로 긋는 가로줄·가로 반블록 글자. */
const RUNS = new Set(["\u2500", "\u2501", "\u2550", "\u2580", "\u2584", "\u2581", "\u2594"]);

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
export interface Row {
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

export function rowCols(row: Row, trimRightGap: boolean): number {
  return trimRightGap ? (row.gapCols ??= displayCols(row.text, true)) : (row.cols ??= displayCols(row.text));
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

export const CARD_KEY = "card\n";
export const MASCOT_KEY = "mascot\n";

/** 글 상자 줄로 그린 Row 의 key 머리 — 같은 줄을 보통 줄로 그린 것과 섞이지 않게. */
export const PANEL_KEY = "panel\n";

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

/** 왼쪽 세로 막대(`  ┃`) + 배경 채움 카드 줄을 `.tl.panel` 로 그려, 접혀도 세로 막대가 이어지고 배경이 화면 끝까지 채워지게 한다. */
export function renderCardLine(raw: string, start: Style, cardBg: string): Row {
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

/** 전체 화면에서 스크롤로 화면 밖으로 밀려난 Row 를 보관하는 LRU 상한. 긴 대화의 위아래 왕복 스크롤 시 SGR 파싱·DOM 재생성을 건너뛴다. */
const ROW_CACHE_MAX = 2000;

export class RowCache {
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

/** 상태줄 묶음의 요소와 그 안에 그려 둔 줄들(줄의 글 → 요소). */
export interface MascotBand {
  node: HTMLDivElement;
  art: HTMLElement;
  side: HTMLElement;
  arts: Map<string, HTMLElement[]>;
  texts: Map<string, HTMLElement[]>;
}

export function mascotBand(): MascotBand {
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


/** pool 에서 key 가 일치하고 아직 이번 프레임에 쓰이지 않은 Row 하나를 꺼내 used 에 기록한다. */
export function takeFromPool(pool: Map<string, Row[]>, key: string, used?: Set<Row>): Row | undefined {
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
