// 터미널 인라인 이미지(Kitty 유니코드 자리표시자) 매칭·캐시·오버레이·확대 모달.
//
// herdr pane.read 는 Kitty 그래픽 비트맵을 주지 않고 자리표시자(\u{10EEEE} + 행/열 결합 문자, 전경 RGB = 이미지 ID)만
// 내려준다. Claude Code 는 직전 줄에 `⎿ [Image #N]` 을 찍고 세션 JSONL 에 같은 순서로 원본 이미지를 저장하므로,
// 화면의 `[Image #N]` 과 Kitty 이미지 ID 를 짝지어 `/api/term/image` 로 받아와 자리표시자 영역 위에 얹는다.
import { headers } from "./api.ts";
import { h, icon } from "./dom.ts";
import { t } from "./i18n.ts";

/** Kitty 그래픽 프로토콜 유니코드 자리표시자. */
export const IMAGE_CELL = "\u{10EEEE}";
/** 그림의 맨 윗줄 첫 칸 결합 문자(행 0 · 열 0). */
export const IMAGE_ORIGIN = "\u0305\u0305";

/**
 * Kitty 유니코드 자리표시자 행·열 번호 결합 문자표(앞 64개 — 64줄 높이까지).
 * 첫째 결합 문자가 0-based 행 번호, 둘째가 열 번호다.
 */
const KITTY_DIACRITICS = [
  "\u0305", "\u030D", "\u030E", "\u0310", "\u0312", "\u033D", "\u033E", "\u033F",
  "\u0346", "\u034A", "\u034B", "\u034C", "\u0350", "\u0351", "\u0352", "\u0357",
  "\u035B", "\u0363", "\u0364", "\u0365", "\u0366", "\u0367", "\u0368", "\u0369",
  "\u036A", "\u036B", "\u036C", "\u036D", "\u036E", "\u036F", "\u0483", "\u0484",
  "\u0485", "\u0486", "\u0487", "\u0592", "\u0593", "\u0594", "\u0595", "\u0597",
  "\u0598", "\u0599", "\u059C", "\u059D", "\u059E", "\u059F", "\u05A0", "\u05A1",
  "\u05A8", "\u05A9", "\u05AB", "\u05AC", "\u05AF", "\u05C4", "\u0610", "\u0611",
  "\u0612", "\u0613", "\u0614", "\u0615", "\u0616", "\u0617", "\u0657", "\u0658",
];

const KITTY_ROW_MAP = new Map<string, number>(KITTY_DIACRITICS.map((ch, i) => [ch, i]));

/** 결합 문자 문자열에서 Kitty 0-based 행 번호를 꺼낸다. 알 수 없으면 -1. */
export function kittyRowIndex(joined: string): number {
  if (!joined) return -1;
  return KITTY_ROW_MAP.get(joined[0]!) ?? -1;
}

/** CSS rule 문자열(`color:rgb(...);...`)에서 Kitty 이미지 ID 로 쓰이는 전경색을 꺼낸다. */
export function kittyColorFromRule(rule: string): string {
  if (!rule) return "";
  const m = /(?:^|;)color:([^;]+)/.exec(rule);
  return m ? m[1]!.trim() : "";
}

// eslint-disable-next-line no-control-regex
const ANSI_COLOR_BEFORE_IMG = /\x1b\[38;(?:2;(\d+);(\d+);(\d+)|5;(\d+))m/g;
// eslint-disable-next-line no-control-regex
const STRIP_ANSI = /\x1b\[[0-9;:]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
const IMAGE_LABEL_RE = /\[Image #(\d+)\]/g;
const ATTACH_LINE_RE = /^\s*(?:⎿|└|\[Image #\d+\])/;

/** 줄 수를 기억하는 열쇠. 같은 그림도 크게 볼 때와 작게 볼 때의 줄 수가 달라, 칸 수까지 넣어 가른다. */
export const shotRowsKey = (paneId: string, id: string, cols: number): string => `${paneId}\0${id}\0${cols}`;

/** ANSI 줄에서 첫 번째 `\u{10EEEE}` 의 Kitty 이미지 ID(전경색 문자열)와 0-based 행 번호를 읽는다. */
export function parseKittyLine(raw: string): { id: string; row: number; cols: number } | null {
  const at = raw.indexOf(IMAGE_CELL);
  if (at < 0) return null;
  let id = "";
  ANSI_COLOR_BEFORE_IMG.lastIndex = 0;
  for (const m of raw.matchAll(ANSI_COLOR_BEFORE_IMG)) {
    if (m.index > at) break;
    if (m[1] !== undefined) id = `rgb(${m[1]},${m[2]},${m[3]})`;
    else if (m[4] !== undefined) id = `idx:${m[4]}`;
  }
  const after = raw.slice(at + IMAGE_CELL.length, at + IMAGE_CELL.length + 4);
  const row = kittyRowIndex(after);
  let cols = 0;
  for (let i = at; i >= 0; i = raw.indexOf(IMAGE_CELL, i + IMAGE_CELL.length)) cols += 1;
  return { id, row, cols };
}

const TURN_BOUNDARY_RE = /^\s*(?:✻|⏺|[*•] (?:Churned|Sautéed|Brewed|Cooked|Baked|Worked|Thought))/;
const MAX_PRE_PROMPT_GAP = 8;

/**
 * 화면 줄들에서 `[Image #N]` 라벨과 바로 아래(또는 사용자 프롬프트 직전) Kitty 자리표시자 블록을 짝지어
 * `id → N` 및 `id·칸 수 → 총 줄 수` 맵을 갱신한다. 라벨이 화면 위로 스크롤되어 사라져도 앞서 기억한 매핑을 유지한다.
 * 바로 아래에 같은 폭의 아랫테두리(`╰───╯`)가 보이면 끝줄까지 본 것이라 `whole` 에 적는다 — 나뉜 화면에서는 그 줄에 옆 창의 글도 있다.
 */
export function bindKittyImageLabels(
  paneId: string,
  scanLines: readonly string[],
  imageIds: Map<string, number>,
  imageTotalRows: Map<string, number>,
  whole?: Set<string>,
): void {
  let pendingNums: number[] = [];
  let pendingGap = 99;
  let fallbackNums: number[] = [];
  let fallbackGap = 99;
  let activeId = "";
  let activeRows = "";
  let activeCols = 0;
  const seenInScan = new Set<string>();
  const unboundAbove: { key: string; endLine: number }[] = [];

  for (let i = 0; i < scanLines.length; i += 1) {
    const raw = scanLines[i]!;
    if (raw.includes(IMAGE_CELL)) {
      const parsed = parseKittyLine(raw);
      if (!parsed || !parsed.id) continue;
      const key = `${paneId}\0${parsed.id}`;
      activeRows = shotRowsKey(paneId, parsed.id, parsed.cols);
      activeCols = parsed.cols;
      if (parsed.row >= 0) {
        const prev = imageTotalRows.get(activeRows) ?? 0;
        if (parsed.row + 1 > prev) imageTotalRows.set(activeRows, parsed.row + 1);
      }
      if (parsed.id !== activeId) {
        activeId = parsed.id;
        if (!seenInScan.has(key)) {
          seenInScan.add(key);
          if (pendingNums.length > 0 && pendingGap <= 3) {
            imageIds.set(key, pendingNums.shift()!);
          } else if (fallbackNums.length > 0 && fallbackGap <= 4 && !imageIds.has(key)) {
            imageIds.set(key, fallbackNums.shift()!);
          } else if (!imageIds.has(key)) {
            unboundAbove.push({ key, endLine: i });
          }
        }
      } else if (unboundAbove.length > 0 && unboundAbove[unboundAbove.length - 1]!.key === key) {
        unboundAbove[unboundAbove.length - 1]!.endLine = i;
      }
      pendingGap = 0;
      fallbackGap = 0;
      continue;
    }

    activeId = "";
    const plain = raw.includes("\x1b") ? raw.replace(STRIP_ANSI, "") : raw;
    if (activeRows) {
      if (whole && plain.includes(`╰${"─".repeat(activeCols)}╯`)) whole.add(activeRows);
      activeRows = "";
    }
    if (unboundAbove.length > 0) {
      if (TURN_BOUNDARY_RE.test(plain)) {
        unboundAbove.length = 0;
      } else {
        while (unboundAbove.length > 0 && i - unboundAbove[0]!.endLine > MAX_PRE_PROMPT_GAP) {
          unboundAbove.shift();
        }
      }
    }
    if (raw.includes("[Image #")) {
      const nums: number[] = [];
      IMAGE_LABEL_RE.lastIndex = 0;
      for (const m of plain.matchAll(IMAGE_LABEL_RE)) {
        const n = Number(m[1]);
        if (Number.isInteger(n) && n > 0) nums.push(n);
      }
      if (nums.length > 0) {
        if (ATTACH_LINE_RE.test(plain)) {
          // Claude Code 가 사용자 프롬프트(`▌ ...`) 바로 위에 테두리 없는 Kitty 미리보기(다른 ID)를
          // 먼저 출력하고 아래에 `⎿ [Image #N]` + 상자 썸네일을 출력하는 경우, 앞선 미매칭 블록도 같은 번호에 묶는다.
          for (let k = 0; k < nums.length && unboundAbove.length > 0; k += 1) {
            const prev = unboundAbove.shift()!;
            if (!imageIds.has(prev.key)) imageIds.set(prev.key, nums[k]!);
          }
          pendingNums = nums;
          pendingGap = 0;
        } else {
          fallbackNums = nums;
          fallbackGap = 0;
        }
        continue;
      }
    }
    pendingGap += 1;
    fallbackGap += 1;
  }
}

// ── Blob URL LRU 캐시 (전체 페이지 공유 — 미리보기·무대·전체 화면이 중복 요청하지 않는다) ────────

interface Shot {
  url: string;
  /** 그림의 높이 ÷ 폭. */
  aspect: number;
}

interface CacheEntry {
  shot?: Shot;
  missingUntil?: number;
  inflight?: Promise<void>;
  listeners?: Set<() => void>;
}

const MAX_BLOB_CACHE = 32;
const MISS_RETRY_MS = 10_000;

/** 그림의 본래 크기. 머리말만 읽으면 나온다(onload — 펼치기(decode)는 그릴 때 브라우저가 한다). 못 읽는 그림이면 null. */
function naturalSize(url: string): Promise<{ w: number; h: number } | null> {
  return new Promise((resolve) => {
    const probe = new Image();
    probe.onload = () => resolve(probe.naturalWidth > 0 && probe.naturalHeight > 0 ? { w: probe.naturalWidth, h: probe.naturalHeight } : null);
    probe.onerror = () => resolve(null);
    probe.src = url;
  });
}

class TermImageCache {
  private readonly map = new Map<string, CacheEntry>();

  get(paneId: string, num: number, onReady: () => void): Shot | undefined {
    const key = `${paneId}\0${num}`;
    let entry = this.map.get(key);
    if (entry) {
      // LRU 갱신
      this.map.delete(key);
      this.map.set(key, entry);
      if (entry.shot) return entry.shot;
      if (entry.inflight) {
        entry.listeners?.add(onReady);
        return undefined;
      }
      if (entry.missingUntil !== undefined && Date.now() < entry.missingUntil) return undefined;
    }
    entry = { listeners: new Set([onReady]) };
    this.map.set(key, entry);
    this.evict();

    const url = `/api/term/image?pane=${encodeURIComponent(paneId)}&n=${num}`;
    entry.inflight = fetch(url, { headers: headers() })
      .then(async (res) => {
        if (!res.ok) {
          entry!.missingUntil = Date.now() + MISS_RETRY_MS;
          return;
        }
        const made = URL.createObjectURL(await res.blob());
        const size = await naturalSize(made);
        if (!size || this.map.get(key) !== entry) {
          URL.revokeObjectURL(made);
          if (!size) entry!.missingUntil = Date.now() + MISS_RETRY_MS;
          return;
        }
        entry!.shot = { url: made, aspect: size.h / size.w };
      })
      .catch(() => {
        if (this.map.get(key) === entry) entry!.missingUntil = Date.now() + MISS_RETRY_MS;
      })
      .finally(() => {
        const listeners = entry!.listeners;
        entry!.inflight = undefined;
        entry!.listeners = undefined;
        if (entry!.shot && listeners) {
          for (const fn of listeners) fn();
        }
      });
    return undefined;
  }

  private evict(): void {
    while (this.map.size > MAX_BLOB_CACHE) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.map.get(oldestKey);
      this.map.delete(oldestKey);
      if (oldest?.shot) URL.revokeObjectURL(oldest.shot.url);
    }
  }
}

const termImageCache = new TermImageCache();

// ── 확대 모달 (detail.ts 의 .dlg.shot-dlg 스타일을 그대로 재사용) ─────────────────────────────────

let openModal: HTMLDialogElement | undefined;

export function openTermShotModal(url: string, num?: number): void {
  openModal?.close();
  const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const title = num ? `${t("붙인 이미지")} #${num}` : t("붙인 이미지");
  const close = h("button", { class: "btn icon", type: "button", title: t("닫기"), "aria-label": t("닫기") }, icon("close"));
  const dlg = h(
    "dialog",
    { class: "dlg shot-dlg", "aria-label": t("붙인 이미지 크게 보기") },
    h("header", {}, h("b", {}, title), close),
    h("div", { class: "shot-stage" }, h("img", { src: url, alt: title })),
  );
  close.addEventListener("click", () => dlg.close());
  dlg.addEventListener("click", (e) => {
    if (e.target !== dlg) return;
    const box = dlg.getBoundingClientRect();
    if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) dlg.close();
  });
  dlg.addEventListener("keydown", (e) => e.stopPropagation());
  dlg.addEventListener("close", () => {
    if (openModal === dlg) openModal = undefined;
    dlg.remove();
    if (prevFocus?.isConnected) prevFocus.focus({ preventScroll: true });
  });
  document.body.append(dlg);
  openModal = dlg;
  dlg.showModal();
}

// ── TermScreen 별 인라인 이미지 오버레이 관리자 ──────────────────────────────────────────────────

interface RenderRowLike {
  readonly key: string;
  readonly line: string;
  readonly node: HTMLElement;
}

const MAX_ID_MAP = 128;
/** 터미널 칸의 폭 ÷ 높이. 아래가 잘려 줄 수를 모르는 그림의 크기를 어림할 때만 쓴다(Claude Code 2.1 의 상자에서 잰 값: 95칸 26줄). */
const CELL_ASPECT = 0.47;

export class TermInlineImages {
  private readonly imageIds = new Map<string, number>();
  private readonly imageTotalRows = new Map<string, number>();
  /** 아랫테두리까지 보아 줄 수가 확실한 그림(imageTotalRows 의 열쇠). */
  private readonly wholeShots = new Set<string>();
  private activeEls = new Set<HTMLElement>();
  /** 그림을 얹은 첫 줄들. 그림은 아랫줄들 위로 흘러넘치므로 이 줄을 앞에 세운다(.shot-row). */
  private activeRows = new Set<HTMLElement>();
  /** 직전 sync 가 모두 해결되어 DOM 에 반영된 상태 시그니처(스피너 틱마다 전체 줄 ANSI 스트립·querySelector 반복 방지). */
  private lastSync:
    | {
        paneId: string;
        scanSig: string;
        rowIndices: number[];
        rowNodes: HTMLElement[];
        rowLines: string[];
        rowKeys: string[];
      }
    | undefined;

  /** 화면 갱신 뒤 Kitty 자리표시자 블록에 실제 이미지를 합성한다. 이미지가 없으면 즉시 반환한다. */
  sync(paneId: string, scanLines: readonly string[], renderedRows: readonly RenderRowLike[], onReady: () => void): void {
    if (!paneId) {
      this.lastSync = undefined;
      if (this.activeEls.size > 0) this.clearOverlays();
      return;
    }
    let hasImage = false;
    let prevWasImage = false;
    let scanSig = `${paneId}\0${scanLines.length}`;
    for (let i = 0; i < scanLines.length; i += 1) {
      const raw = scanLines[i]!;
      const isImg = raw.includes(IMAGE_CELL);
      if (isImg) {
        hasImage = true;
        scanSig += `\nI:${i}:${raw}`;
      } else if (prevWasImage || raw.includes("[Image #")) {
        scanSig += `\nL:${i}:${raw}`;
      }
      prevWasImage = isImg;
    }
    if (!hasImage) {
      this.lastSync = undefined;
      if (this.activeEls.size > 0) this.clearOverlays();
      return;
    }

    const rowIndices: number[] = [];
    const rowNodes: HTMLElement[] = [];
    const rowLines: string[] = [];
    const rowKeys: string[] = [];
    for (let i = 0; i < renderedRows.length; i += 1) {
      const row = renderedRows[i]!;
      if (!row.line.includes(IMAGE_CELL)) continue;
      rowIndices.push(i);
      rowNodes.push(row.node);
      rowLines.push(row.line);
      rowKeys.push(row.key);
    }

    const prevSync = this.lastSync;
    if (
      prevSync &&
      prevSync.paneId === paneId &&
      prevSync.scanSig === scanSig &&
      prevSync.rowNodes.length === rowNodes.length
    ) {
      let sameRows = true;
      for (let i = 0; i < rowNodes.length; i += 1) {
        if (
          prevSync.rowIndices[i] !== rowIndices[i] ||
          prevSync.rowNodes[i] !== rowNodes[i] ||
          prevSync.rowLines[i] !== rowLines[i] ||
          prevSync.rowKeys[i] !== rowKeys[i]
        ) {
          sameRows = false;
          break;
        }
      }
      if (sameRows && this.allActiveAttached(rowNodes)) return;
    }

    bindKittyImageLabels(paneId, scanLines, this.imageIds, this.imageTotalRows, this.wholeShots);
    this.pruneMaps();

    // 연속된 같은 Kitty 이미지 ID 의 .img 스팬들을 블록으로 묶는다.
    interface Block {
      imgId: string;
      cols: number;
      row: RenderRowLike;
      els: HTMLElement[];
      firstRow: number;
      lastRow: number;
    }
    const blocks: Block[] = [];
    let current: Block | null = null;
    let prevRowIdx = -2;

    for (let k = 0; k < rowIndices.length; k += 1) {
      const i = rowIndices[k]!;
      const row = renderedRows[i]!;
      if (i !== prevRowIdx + 1) current = null;
      prevRowIdx = i;
      const span = row.node.querySelector<HTMLElement>(".img");
      const imgId = span?.dataset.imgId ?? "";
      const cols = Number(span?.dataset.imgCols);
      if (!span || !imgId) {
        current = null;
        continue;
      }
      const parsedRow = span.dataset.imgRow !== undefined ? Number(span.dataset.imgRow) : -1;
      const rowIdx = Number.isInteger(parsedRow) && parsedRow >= 0 ? parsedRow : -1;
      if (
        current &&
        current.imgId === imgId &&
        current.cols === cols &&
        (rowIdx < 0 || current.lastRow < 0 || rowIdx === current.lastRow + 1)
      ) {
        current.els.push(span);
        current.lastRow = rowIdx >= 0 ? rowIdx : current.lastRow + 1;
      } else {
        current = { imgId, cols, row, els: [span], firstRow: rowIdx >= 0 ? rowIdx : 0, lastRow: rowIdx >= 0 ? rowIdx : 0 };
        blocks.push(current);
      }
    }

    const nextEls = new Set<HTMLElement>();
    const nextRows = new Set<HTMLElement>();
    let allResolved = true;
    const ready = (): void => {
      this.lastSync = undefined;
      onReady();
    };
    for (const block of blocks) {
      const key = `${paneId}\0${block.imgId}`;
      const num = this.imageIds.get(key);
      if (num === undefined) {
        allResolved = false;
        continue;
      }
      const shot = termImageCache.get(paneId, num, ready);
      if (!shot) {
        allResolved = false;
        continue;
      }
      const { url } = shot;

      const visRows = block.els.length;
      const rowsKey = shotRowsKey(paneId, block.imgId, block.cols);
      let totalRows = Math.max(this.imageTotalRows.get(rowsKey) ?? 0, block.firstRow + visRows);
      // 상자의 아랫테두리를 아직 못 본 그림은 아래가 화면에 잘린 것이다. 보이는 줄에 맞추면 그림이 쪼그라들었다가 넘길 때마다
      // 커지므로, 그림 비율로 본래 줄 수를 어림한다.
      if (!this.wholeShots.has(rowsKey) && /[\u2502\u2503\u2551]/.test(block.row.line)) {
        totalRows = Math.max(totalRows, Math.round(block.cols * shot.aspect * CELL_ASPECT));
      }
      const anchor = block.els[0]!;
      nextRows.add(block.row.node);
      block.row.node.classList.add("shot-row");
      const shotKey = `${url}|${block.firstRow}|${visRows}|${totalRows}|${num}`;

      for (let k = 0; k < block.els.length; k += 1) {
        const el = block.els[k]!;
        nextEls.add(el);
        if (!el.classList.contains("shot-covered")) el.classList.add("shot-covered");
        if (k > 0 && el.classList.contains("has-shot")) {
          el.classList.remove("has-shot");
          el.querySelector(".term-shot-clip")?.remove();
          delete el.dataset.shotKey;
        }
      }

      if (!anchor.classList.contains("has-shot")) anchor.classList.add("has-shot");
      if (anchor.dataset.shotKey === shotKey) continue;

      anchor.dataset.shotKey = shotKey;
      let clip = anchor.querySelector<HTMLElement>(".term-shot-clip");
      let img = clip?.querySelector<HTMLImageElement>("img.term-shot");
      if (!clip || !img) {
        clip?.remove();
        clip = document.createElement("span");
        clip.className = "term-shot-clip";
        clip.setAttribute("role", "button");
        clip.setAttribute("aria-label", t("붙인 이미지 크게 보기"));
        clip.title = t("눌러서 크게 보기");
        img = document.createElement("img");
        img.className = "term-shot";
        img.draggable = false;
        img.alt = "";
        clip.append(img);
        anchor.append(clip);
      }
      clip.dataset.shotUrl = url;
      clip.dataset.shotNum = String(num);
      clip.style.setProperty("--shot-vis-rows", String(visRows));
      img.style.setProperty("--shot-total-rows", String(totalRows));
      img.style.setProperty("--shot-row-offset", String(block.firstRow));
      if (img.src !== url) img.src = url;
    }

    for (const prev of this.activeEls) {
      if (nextEls.has(prev)) continue;
      this.stripOverlay(prev);
    }
    this.activeEls = nextEls;
    for (const prev of this.activeRows) if (!nextRows.has(prev)) prev.classList.remove("shot-row");
    this.activeRows = nextRows;
    this.lastSync = allResolved ? { paneId, scanSig, rowIndices, rowNodes, rowLines, rowKeys } : undefined;
  }

  /** 활성 .img 요소들이 patchLine 등으로 교체·분리되지 않고 여전히 해당 행 요소 아래 붙어 있는지 확인한다. */
  private allActiveAttached(rowNodes: readonly HTMLElement[]): boolean {
    if (this.activeEls.size === 0) return true;
    const rowSet = new Set<Node>(rowNodes);
    for (const el of this.activeEls) {
      let cur: Node | null = el.parentNode;
      let attached = false;
      while (cur) {
        if (rowSet.has(cur)) {
          attached = true;
          break;
        }
        cur = cur.parentNode;
      }
      if (!attached) return false;
    }
    return true;
  }

  /** 활성 오버레이 DOM 만 걷어 낸다(pane 전환·초기화 시). */
  clearOverlays(): void {
    this.lastSync = undefined;
    for (const el of this.activeEls) this.stripOverlay(el);
    this.activeEls.clear();
    for (const row of this.activeRows) row.classList.remove("shot-row");
    this.activeRows.clear();
  }

  private stripOverlay(el: HTMLElement): void {
    el.classList.remove("has-shot", "shot-covered");
    delete el.dataset.shotKey;
    el.querySelector(".term-shot-clip")?.remove();
  }

  private pruneMaps(): void {
    if (this.imageIds.size > MAX_ID_MAP) {
      const oldest = this.imageIds.keys().next().value;
      if (oldest !== undefined) this.imageIds.delete(oldest);
    }
    if (this.imageTotalRows.size > MAX_ID_MAP) {
      const oldest = this.imageTotalRows.keys().next().value;
      if (oldest !== undefined) {
        this.imageTotalRows.delete(oldest);
        this.wholeShots.delete(oldest);
      }
    }
  }
}
