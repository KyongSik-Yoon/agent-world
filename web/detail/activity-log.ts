// 활동 로그 섹션: 필터·키워드 검색·과거 페이지네이션·부분 렌더링·원문 펼침/로드·스크롤 고정 이진 탐색.
import {
  FILTER_KINDS,
  TOOL_CATEGORIES,
  emptyActivityFilter,
  isFilterActive,
  matchesActivityFilter,
  type ActivityFilter,
  type ActivityPage,
  type ActivityPageItem,
  type ToolCategory,
} from "../../shared/activity.ts";
import type { Activity, ActivityKind, AgentView, WorldSnapshot } from "../../shared/types.ts";
import { headers } from "../api.ts";
import { type IconName, h, icon, prose, store, stored } from "../dom.ts";
import { activityParts, clock } from "../format.ts";
import { t } from "../i18n.ts";
import { promptProse } from "./prompt-prose.ts";
import { type Action, detailButton } from "./types.ts";

/** Codex 가 긴 지시를 기록할 때 가운데를 비우고 남기는 표식. */
const OMITTED = /<truncated omitted_approx_tokens="(\d+)"\s*\/>/g;
/** 펼쳐 둔 활동 로그 원문 캐시 상한 — 오래 열어 둔 세션에서 DOM·문자열이 끝없이 쌓이지 않게. */
const MAX_LOG_TEXT = 30;
/** 활동 로그 필터 선택 상태를 저장하는 키. */
const LOG_FILTER_KEY = "agent-world.log-filter";
/** 클라이언트 메모리에 보관하는 활동 로그 최대 건수(슬라이딩 상한). */
const MAX_LOG_ITEMS = 500;
/** 과거 활동 페이지 요청당 건수. */
const LOG_PAGE_SIZE = 40;
/** 필터 적용 시 표시 건수가 이보다 적으면 과거 로그를 자동으로 불러온다(최대 2회). */
const LOG_MIN_FILL = 16;
const LOG_MAX_AUTO_FILLS = 2;
/** 부분 렌더링(가상화)이 켜지는 최소 건수와 기본 행 높이·오버스캔·재갱신 여유(히스테리시스).
 *  MAX_LOG_ITEMS(500건) 이하에서는 스크롤 중 JS DOM 교체(Layout·Paint·거대 타일 재래스터)를 일으키지 않고
 *  브라우저 컴포지터 스크롤(Layout 0·Paint 0)을 그대로 타도록 상한과 맞춘다. */
const LOG_VIRTUAL_MIN = MAX_LOG_ITEMS;
const LOG_ROW_HEIGHT = 28;
const LOG_OVERSCAN = 24;
const LOG_REWINDOW_MARGIN = 10;
/** 위아래 스크롤 왕복·필터 전환 시 DOM·SVG 재생성을 피하기 위한 행 노드 풀 상한. */
const LOG_ROW_POOL_MAX = MAX_LOG_ITEMS + 40;
/** 키워드 검색 입력 디바운스 간격(ms) — 타이핑마다 DOM·서버 스캔을 반복하지 않는다. */
const LOG_SEARCH_DEBOUNCE_MS = 200;

/** 원문을 펼쳐 볼 수 있는 활동 — 생각과 본문 없는 컴팩션은 원문이 없다. */
function expandable(a: Activity): boolean {
  return a.kind === "text" || a.kind === "user" || a.kind === "tool" || (a.kind === "compact" && Boolean(a.text));
}

/**
 * 활동 로그의 한 줄을 가리키는 열쇠. 서버도 같은 셋으로 그 줄을 찾는다 — 시각, 한 줄 요약, 그리고 둘이 같은 줄 가운데
 * 최신부터 몇 번째인지(n). agy 는 한 단계의 도구 호출이 같은 시각을 달아, 같은 파일을 범위만 바꿔 읽으면 앞의 둘이 겹친다.
 * 최신부터 세므로 오래된 줄이 목록에서 빠져도 번호가 밀리지 않는다.
 */
function logKey(a: Activity, n: number): string {
  return `${a.at}\n${a.text}\n${n}`;
}

function loadLogFilter(): ActivityFilter {
  const raw = stored(LOG_FILTER_KEY);
  if (!raw) return emptyActivityFilter();
  try {
    const parsed = JSON.parse(raw) as { kinds?: unknown; tools?: unknown; errorOnly?: unknown };
    const kinds = Array.isArray(parsed.kinds)
      ? parsed.kinds.filter((v): v is ActivityKind => typeof v === "string" && (FILTER_KINDS as readonly string[]).includes(v))
      : [];
    const tools = Array.isArray(parsed.tools)
      ? parsed.tools.filter((v): v is ToolCategory => typeof v === "string" && (TOOL_CATEGORIES as readonly string[]).includes(v))
      : [];
    return { kinds, tools, errorOnly: parsed.errorOnly === true };
  } catch {
    return emptyActivityFilter();
  }
}

function saveLogFilter(f: ActivityFilter): void {
  const persistent: ActivityFilter = { kinds: f.kinds, tools: f.tools, errorOnly: f.errorOnly };
  store(LOG_FILTER_KEY, isFilterActive(persistent) ? JSON.stringify(persistent) : null);
}

function filterSig(f: ActivityFilter): string {
  return `${f.kinds.join(",")}|${f.tools.join(",")}|${f.errorOnly ? 1 : 0}|${f.query ?? ""}`;
}

function activitySig(a: Activity): string {
  return `${a.at}\0${a.kind}\0${a.name}\0${a.text}`;
}

/**
 * 세로로 단조 증가하는 활동 로그 `<li>` 목록에서 `data-k` 가 있고 `top >= viewTop` 인 첫 행을 이진 탐색(O(log N))으로 찾는다.
 * - `top < viewBottom` 이면 `{ key, top }` 반환.
 * - 첫 후보가 `viewBottom` 아래에 있으면 `null`(pin 없음, 호출자 즉시 종료) 반환.
 * - 목록 끝까지 `viewTop` 이상인 `data-k` 행이 없으면 `undefined`(다음 섹션 계속 탐색) 반환.
 */
export function findPinnedLogRow(
  children: ArrayLike<Element>,
  viewTop: number,
  viewBottom: number,
): { key: string; top: number } | null | undefined {
  const n = children.length;
  if (n === 0) return undefined;
  let lo = 0;
  let hi = n;
  let hiTop = Number.NaN;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const top = children[mid]!.getBoundingClientRect().top;
    if (top < viewTop) lo = mid + 1;
    else {
      hi = mid;
      hiTop = top;
    }
  }
  // topSpacer · li.log-detail · botSpacer 처럼 data-k 가 없는 보조 항목은 건너뛴다.
  for (let i = lo; i < n; i += 1) {
    const el = children[i]!;
    const k = (el as HTMLElement).dataset?.k;
    if (!k) continue;
    const top = i === lo && !Number.isNaN(hiTop) ? hiTop : el.getBoundingClientRect().top;
    return top < viewBottom ? { key: k, top } : null;
  }
  return undefined;
}

interface LogCache {
  sig: string;
  filterSig: string;
  el: HTMLElement;
  list: HTMLOListElement;
  topSpacer: HTMLLIElement;
  botSpacer: HTMLLIElement;
  filterBar: HTMLElement;
  subBar: HTMLElement;
  searchToggle: HTMLButtonElement;
  searchBox: HTMLLabelElement;
  searchInput: HTMLInputElement;
  searchClear: HTMLButtonElement;
  resetBtn: HTMLButtonElement;
  empty: HTMLElement;
  foot: HTMLElement;
  sentinel: HTMLElement;
  agentId: string;
  entries: Array<{ item: ActivityPageItem; n: number; key: string }>;
  entryByKey: Map<string, { item: ActivityPageItem; n: number; key: string }>;
  rows: Map<string, { sig: string; el: HTMLLIElement }>;
  /** 스크롤 중 getBoundingClientRect() 호출을 피하기 위한 캐시(-1 이면 다음 측정 시 갱신). */
  listTop: number;
  clientH: number;
}

export interface ActivityLogDeps {
  body: HTMLElement;
  getSnapshot(): WorldSnapshot | undefined;
  getSelectedId(): string | null;
  ensurePinned(): void;
  rerender(): void;
  softRender(): void;
  copy(text: string, what: string): void;
  act(action: Action): void;
}

export class ActivityLogController {
  private logCache: LogCache | undefined;
  /** 활동 로그 필터(칩 선택은 로컬 저장소에 기억, 검색어는 세션 내 임시 상태). */
  private logFilter: ActivityFilter = loadLogFilter();
  /** 활동 로그 검색창을 사용자가 펼쳐 두었는지. 평소엔 닫아 대화창 외 입력란 노출을 피한다. */
  private logSearchOpen = false;
  private logSearchTimer: ReturnType<typeof setTimeout> | undefined;
  /** 현재 선택된 에이전트의 실시간 누적 활동(최신순, SSE 16개 창 밖으로 밀려도 유지). */
  private logLive: ActivityPageItem[] = [];
  private logLiveRev = 0;
  private logLastRecent: Activity[] | null = null;
  /** `/api/activities` 로 추가로 받아 둔 과거 활동(최신순, 현재 필터 기준). */
  private logOlder: ActivityPageItem[] = [];
  /** 과거 활동 필터 결과 캐시 — logLive 추가 시 logOlder 전체를 매초 재필터링하지 않는다. */
  private logOlderFiltered: { ref: ActivityPageItem[]; len: number; fSig: string; items: Array<{ item: ActivityPageItem; sig: string }> } | undefined;
  private logCursor: number | null = null;
  private logHasMore = true;
  private logLoading = false;
  private logLoadError: string | null = null;
  private logEpoch = 0;
  private logAutoFills = 0;
  private logAutoPaused = false;
  private logRowHeight = LOG_ROW_HEIGHT;
  private logRowHeightMeasured = false;
  private logDetailHeight = 0;
  private logWindow: { start: number; end: number } | null = null;
  /** 활동 로그에서 펼친 줄(logKey). 원문은 펼칠 때 서버에서 받아 둔다 — 스냅샷에는 한 줄 요약만 온다. */
  private logOpen: string | null = null;
  /** logKey → 받아 온 원문(받는 중이면 빈 객체). 그려 둔 상자와 상단 표식(stuckWatch 관찰 대상)도 함께 둔다. */
  private readonly logText = new Map<string, { text?: string; error?: string; el?: HTMLElement; mark?: HTMLElement }>();
  /** 접은 뒤 보이는 자리로 데려올 줄(다시 그린 다음에 쓴다). */
  private logReveal: HTMLElement | null = null;
  private logRevealKey: string | null = null;
  /** 펼치거나 접으려고 누른 줄과 그 줄이 있던 높이 — 다음 다시 그리기는 이 줄을 붙든다(pinPoint 대신). */
  private logPin: { key: string; top: number } | null = null;
  /** 활동 로그 하단 센티넬이 보이면 과거 페이지를 자동 로드한다. */
  private readonly logMoreWatch: IntersectionObserver;
  /**
   * 펼친 원문의 단추 줄이 위에 붙었는지 본다 — 원문 맨 위의 표식이 창 위 끝을 넘어가면 붙은 것이다. 붙은 동안만
   * 바탕을 깔아, 평소에는 창의 유리와 같은 색으로 보인다(CSS 의 scroll-state 는 Bun 의 CSS 묶기가 읽지 못한다).
   */
  private readonly stuckWatch: IntersectionObserver;

  constructor(private readonly deps: ActivityLogDeps) {
    this.logMoreWatch = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        const selectedId = this.deps.getSelectedId();
        if (selectedId && this.logCache?.agentId === selectedId) void this.loadMoreLogs(selectedId);
      },
      { root: deps.body, rootMargin: "240px 0px" },
    );
    this.stuckWatch = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const stuck = !e.isIntersecting && e.rootBounds !== null && e.boundingClientRect.top < e.rootBounds.top;
          e.target.nextElementSibling?.classList.toggle("stuck", stuck);
        }
      },
      { root: deps.body },
    );
  }

  /** 대상 전환 시 로그 버퍼·필터 검색어·캐시·옵저버를 초기화한다. */
  reset(): void {
    this.logOpen = null;
    this.logPin = null;
    this.logText.clear();
    this.stuckWatch.disconnect();
    this.logMoreWatch.disconnect();
    clearTimeout(this.logSearchTimer);
    this.logSearchTimer = undefined;
    this.logFilter.query = "";
    this.logSearchOpen = false;
    this.logLive = [];
    this.logLiveRev += 1;
    this.logLastRecent = null;
    this.logOlder = [];
    this.logOlderFiltered = undefined;
    this.logCursor = null;
    this.logHasMore = true;
    this.logLoading = false;
    this.logLoadError = null;
    this.logEpoch += 1;
    this.logAutoFills = 0;
    this.logAutoPaused = false;
    this.logDetailHeight = 0;
    this.logWindow = null;
    this.logCache = undefined;
  }

  /** 본문 크기·스크롤 변경 시 캐시된 listTop 을 무효화한다. */
  invalidateLayout(): void {
    if (this.logCache) this.logCache.listTop = -1;
  }

  /** 펼치기/접기 시 기록한 기준 줄 좌표를 꺼내고 비운다. */
  takePin(): { key: string; top: number } | null {
    const pin = this.logPin;
    this.logPin = null;
    return pin;
  }

  /** 접기 뒤 보이는 자리로 데려올 줄이 있으면 스크롤하고 상태를 비운다. */
  flushRevealAndPin(): void {
    if (this.logReveal?.isConnected) this.logReveal.scrollIntoView({ block: "nearest" });
    this.logReveal = null;
    this.logPin = null;
    this.invalidateLayout();
  }

  /** 화면 안에 들어와 있는 펼친 원문 상자. */
  visibleDetail(): HTMLElement | undefined {
    const el = this.logOpen ? this.logText.get(this.logOpen)?.el : undefined;
    if (!el?.isConnected) return undefined;
    const box = el.getBoundingClientRect();
    const view = this.deps.body.getBoundingClientRect();
    return box.bottom > view.top && box.top < view.bottom ? el : undefined;
  }

  /** 활동 로그 리스트 안에서 뷰포트 상단 이후 첫 data-k 행을 O(log N)으로 찾는다. */
  findPinnedInView(viewTop: number, viewBottom: number): { key: string; top: number } | null | undefined {
    if (!this.logCache?.list.isConnected) return undefined;
    return findPinnedLogRow(this.logCache.list.children, viewTop, viewBottom);
  }

  /** `log:...` 키에 해당하는 행 요소를 캐시 또는 직계 자식에서 찾는다. */
  findRowEl(key: string): HTMLElement | undefined {
    const cached = this.logCache?.rows.get(key.slice(4))?.el;
    if (cached?.isConnected) return cached;
    const list = this.logCache?.list;
    if (list?.isConnected) {
      for (const child of list.children) {
        if (child instanceof HTMLElement && child.dataset.k === key) return child;
      }
    }
    return undefined;
  }

  /** SSE `a.recent` 를 누적 라이브 목록(`this.logLive`, 최신순)에 병합한다. */
  private mergeLogLive(recent: Activity[]): void {
    if (this.logLastRecent === recent) return;
    this.logLastRecent = recent;
    const rev = [...recent].reverse();
    if (rev.length === 0) {
      if (this.logLive.length > 0) this.logLiveRev += 1;
      this.logLive = [];
      this.logOlder = [];
      this.logCursor = null;
      this.logHasMore = false;
      this.logLoadError = null;
      this.logEpoch += 1;
      this.logAutoFills = 0;
      this.logAutoPaused = false;
      return;
    }
    if (this.logLive.length === 0) {
      this.logLive = rev;
      this.logLiveRev += 1;
      return;
    }
    // 일시적인 thinking 이 직전 맨 위에 있었다가 다음 활동으로 교체된 경우 앞머리를 떼고 겹침을 찾는다.
    let base = this.logLive;
    if (base[0]?.kind === "thinking" && rev[0]?.kind !== "thinking") base = base.slice(1);
    const baseSigs = base.slice(0, rev.length).map(activitySig);
    let overlap = -1;
    for (let k = 0; k < rev.length; k += 1) {
      const len = Math.min(rev.length - k, baseSigs.length);
      let ok = len > 0;
      for (let i = 0; ok && i < len; i += 1) {
        if (activitySig(rev[k + i]!) !== baseSigs[i]) ok = false;
      }
      if (ok) {
        overlap = k;
        break;
      }
    }
    if (overlap >= 0) {
      const len = Math.min(rev.length - overlap, base.length);
      let changed = overlap > 0 || base !== this.logLive;
      for (let i = 0; !changed && i < len; i += 1) {
        if (Boolean(rev[overlap + i]!.error) !== Boolean(base[i]!.error)) changed = true;
      }
      if (changed) {
        this.logLive = [...rev.slice(0, overlap + len), ...base.slice(len)];
        if (this.logLive.length > MAX_LOG_ITEMS) this.logLive.length = MAX_LOG_ITEMS;
        this.logLiveRev += 1;
      }
    } else {
      // 세션 리셋(/clear)이나 한 틱에 16건 이상 진행 — 과거 버퍼를 비워 정합성을 지킨다.
      this.logLive = rev;
      this.logLiveRev += 1;
      this.logOlder = [];
      this.logCursor = null;
      this.logHasMore = true;
      this.logLoadError = null;
      this.logEpoch += 1;
      this.logAutoFills = 0;
      this.logAutoPaused = false;
    }
  }

  private onLogFilterChange(persist = true): void {
    if (persist) saveLogFilter(this.logFilter);
    this.logOlder = [];
    this.logCursor = null;
    this.logHasMore = true;
    this.logLoading = false;
    this.logLoadError = null;
    this.logEpoch += 1;
    this.logAutoFills = 0;
    this.logAutoPaused = false;
    this.logWindow = null;
    if (this.logCache?.el.isConnected) this.refreshLogSection();
    else this.deps.rerender();
  }

  /** 상태 창 전체를 다시 그리지 않고 활동 로그 섹션만 제자리에서 갱신한다(페이징·필터 시 pinPoint/전체 레이아웃 회피). */
  private refreshLogSection(): void {
    const selectedId = this.deps.getSelectedId();
    const agent = this.deps.getSnapshot()?.agents.find((x) => x.id === selectedId);
    if (!agent || !this.logCache?.el.isConnected) {
      this.deps.softRender();
      return;
    }
    this.renderSection(agent);
  }

  private applyLogQuery(raw: string): void {
    clearTimeout(this.logSearchTimer);
    this.logSearchTimer = undefined;
    const next = raw.trim();
    if ((this.logFilter.query ?? "") === next) return;
    this.logFilter.query = next;
    this.onLogFilterChange(false);
  }

  private scheduleLogQuery(raw: string): void {
    clearTimeout(this.logSearchTimer);
    this.logSearchTimer = setTimeout(() => this.applyLogQuery(raw), LOG_SEARCH_DEBOUNCE_MS);
  }

  private toggleLogKind(kind: ActivityKind): void {
    const idx = this.logFilter.kinds.indexOf(kind);
    if (idx >= 0) {
      this.logFilter.kinds.splice(idx, 1);
      if (kind === "tool") this.logFilter.tools = [];
    } else {
      this.logFilter.kinds.push(kind);
    }
    this.onLogFilterChange();
  }

  private toggleLogTool(cat: ToolCategory): void {
    const idx = this.logFilter.tools.indexOf(cat);
    if (idx >= 0) {
      this.logFilter.tools.splice(idx, 1);
    } else {
      if (!this.logFilter.kinds.includes("tool")) this.logFilter.kinds.push("tool");
      this.logFilter.tools.push(cat);
    }
    this.onLogFilterChange();
  }

  private toggleLogError(): void {
    this.logFilter.errorOnly = !this.logFilter.errorOnly;
    this.onLogFilterChange();
  }

  private resetLogFilter(): void {
    clearTimeout(this.logSearchTimer);
    this.logSearchTimer = undefined;
    this.logFilter = emptyActivityFilter();
    this.logSearchOpen = false;
    if (this.logCache) {
      this.logCache.searchInput.value = "";
      this.logCache.searchClear.hidden = true;
      this.syncLogSearchOpen(this.logCache);
    }
    this.onLogFilterChange();
  }

  private syncLogSearchOpen(cache: LogCache): void {
    const open = this.logSearchOpen || Boolean(this.logFilter.query) || Boolean(cache.searchInput.value);
    cache.searchBox.hidden = !open;
    cache.searchToggle.hidden = open;
    cache.searchToggle.setAttribute("aria-expanded", String(open));
  }

  private buildLogFilters(cache: LogCache, fSig: string): void {
    if (cache.filterSig === fSig) return;
    cache.filterSig = fSig;
    const f = this.logFilter;
    const primary: Array<{ kind: ActivityKind; icon: IconName; label: string }> = [
      { kind: "user", icon: "person", label: t("지시") },
      { kind: "text", icon: "chat", label: t("응답") },
      { kind: "tool", icon: "bolt", label: t("도구") },
      { kind: "compact", icon: "fold", label: t("요약") },
    ];
    const pNodes: HTMLElement[] = primary.map((item) => {
      const on = f.kinds.includes(item.kind);
      const btn = h(
        "button",
        { class: on ? "log-chip on" : "log-chip", type: "button", title: item.label, "aria-label": item.label, "aria-pressed": String(on) },
        icon(item.icon),
        h("span", {}, item.label),
      );
      btn.addEventListener("click", () => this.toggleLogKind(item.kind));
      return btn;
    });
    const errLabel = t("실패");
    const errBtn = h(
      "button",
      { class: f.errorOnly ? "log-chip err on" : "log-chip err", type: "button", title: errLabel, "aria-label": errLabel, "aria-pressed": String(f.errorOnly) },
      icon("info"),
      h("span", {}, errLabel),
    );
    errBtn.addEventListener("click", () => this.toggleLogError());
    pNodes.push(errBtn);
    cache.filterBar.replaceChildren(...pNodes);

    const showTools = f.kinds.includes("tool") || f.tools.length > 0;
    cache.subBar.hidden = !showTools;
    if (showTools) {
      const sub: Array<{ cat: ToolCategory; icon: IconName; label: string }> = [
        { cat: "shell", icon: "bolt", label: t("실행") },
        { cat: "read", icon: "file", label: t("읽기") },
        { cat: "edit", icon: "pencil", label: t("수정") },
        { cat: "search", icon: "search", label: t("검색") },
        { cat: "agent", icon: "people", label: t("위임") },
        { cat: "web", icon: "globe", label: t("웹") },
        { cat: "plan", icon: "list", label: t("계획") },
        { cat: "mcp", icon: "plug", label: "MCP" },
        { cat: "other", icon: "box", label: t("기타") },
      ];
      cache.subBar.replaceChildren(
        ...sub.map((item) => {
          const on = f.tools.includes(item.cat);
          const btn = h(
            "button",
            { class: on ? "log-chip on" : "log-chip", type: "button", "aria-pressed": String(on) },
            icon(item.icon),
            h("span", {}, item.label),
          );
          btn.addEventListener("click", () => this.toggleLogTool(item.cat));
          return btn;
        }),
      );
    } else {
      cache.subBar.replaceChildren();
    }
    cache.resetBtn.hidden = !isFilterActive(f);
  }

  private async loadMoreLogs(agentId: string, manual = false): Promise<void> {
    if (this.logLoading || !this.logHasMore || this.deps.getSelectedId() !== agentId) return;
    if (this.logLive.length + this.logOlder.length >= MAX_LOG_ITEMS) {
      this.logHasMore = false;
      this.refreshLogSection();
      return;
    }
    if (manual) this.logAutoPaused = false;
    const epoch = this.logEpoch;
    this.logLoading = true;
    this.logLoadError = null;
    this.refreshLogSection();

    try {
      const query = new URLSearchParams({ agent: agentId, limit: String(LOG_PAGE_SIZE) });
      if (this.logCursor !== null) query.set("before", String(this.logCursor));
      if (this.logFilter.kinds.length > 0) query.set("kinds", this.logFilter.kinds.join(","));
      if (this.logFilter.tools.length > 0) query.set("tools", this.logFilter.tools.join(","));
      if (this.logFilter.errorOnly) query.set("error", "1");
      if (this.logFilter.query) query.set("q", this.logFilter.query);
      const res = await fetch(`/api/activities?${query}`, { headers: headers() });
      if (!res.ok) throw new Error(t("이전 로그를 불러오지 못했습니다."));
      const page = (await res.json()) as ActivityPage;
      if (epoch !== this.logEpoch || this.deps.getSelectedId() !== agentId) return;

      const liveBySig = new Map<string, ActivityPageItem[]>();
      for (const a of this.logLive) {
        const sig = activitySig(a);
        const bucket = liveBySig.get(sig);
        if (bucket) bucket.push(a);
        else liveBySig.set(sig, [a]);
      }
      const existing = new Set<string>(liveBySig.keys());
      for (const a of this.logOlder) existing.add(a.ref ?? activitySig(a));
      let added = 0;
      for (const item of page.items) {
        const sig = activitySig(item);
        const liveBucket = liveBySig.get(sig);
        if (liveBucket) {
          // logLive 에 ref 없는 사본이 있으면 받아 온 ref 를 채워 이후 원문 조회가 바로 ref 경로를 타게 한다.
          if (item.ref) {
            const target = liveBucket.find((a) => !a.ref);
            if (target) target.ref = item.ref;
          }
          continue;
        }
        const key = item.ref ?? sig;
        if (existing.has(key) || existing.has(sig)) continue;
        existing.add(key);
        this.logOlder.push(item);
        added += 1;
        if (this.logLive.length + this.logOlder.length >= MAX_LOG_ITEMS) break;
      }
      this.logCursor = page.nextBefore;
      this.logHasMore = page.hasMore && this.logLive.length + this.logOlder.length < MAX_LOG_ITEMS;
      // 빈 8MB 청크가 돌아왔을 때 센티넬이 화면 안에 남아 연쇄 요청하는 것을 막는다(버튼 클릭으로 추가 스캔 가능).
      if (added > 0) this.logAutoPaused = false;
      else if (page.hasMore) this.logAutoPaused = true;
    } catch {
      if (epoch !== this.logEpoch || this.deps.getSelectedId() !== agentId) return;
      this.logLoadError = t("이전 로그를 불러오지 못했습니다.");
    } finally {
      if (epoch === this.logEpoch && this.deps.getSelectedId() === agentId) {
        this.logLoading = false;
        this.refreshLogSection();
      }
    }
  }

  /** 펼친 원문 상자의 실제 점유 높이(상하 마진 포함)를 잰다. */
  private measureDetailHeight(el: HTMLElement): number {
    const cs = getComputedStyle(el);
    return Math.round(el.getBoundingClientRect().height + (parseFloat(cs.marginTop) || 0) + (parseFloat(cs.marginBottom) || 0));
  }

  /** 캐시된 리스트 시작 위치로 현재 뷰포트에 보이는 행 구간만 빠르게 계산한다(평소 스크롤 중 레이아웃 읽기 0회). */
  private visibleLogRange(cache: LogCache): { visStart: number; visEnd: number } {
    if (cache.listTop < 0) {
      const bodyRect = this.deps.body.getBoundingClientRect();
      const listRect = cache.list.getBoundingClientRect();
      cache.listTop = listRect.top - bodyRect.top + this.deps.body.scrollTop;
      cache.clientH = this.deps.body.clientHeight;
    }
    const openIdx = this.logOpen ? cache.entries.findIndex((e) => e.key === this.logOpen) : -1;
    const extra = openIdx >= 0 ? this.logDetailHeight : 0;
    const viewTop = this.deps.body.scrollTop - cache.listTop;
    const viewBottom = viewTop + cache.clientH;
    const rowH = this.logRowHeight;
    const indexAt = (y: number): number => {
      if (extra <= 0) return Math.floor(y / rowH);
      const detailTop = (openIdx + 1) * rowH;
      if (y <= detailTop) return Math.floor(y / rowH);
      if (y < detailTop + extra) return openIdx;
      return Math.floor((y - extra) / rowH);
    };
    const total = cache.entries.length;
    const visStart = Math.max(0, Math.min(total, indexAt(viewTop)));
    const visEnd = Math.max(visStart, Math.min(total, indexAt(viewBottom) + 1));
    return { visStart, visEnd };
  }

  /** 현재 뷰포트에 보이는 활동 로그 구간 + 여유 오버스캔을 계산한다(80건 초과 시 슬라이딩 윈도우). */
  private computeLogWindow(cache: LogCache): { start: number; end: number } {
    const total = cache.entries.length;
    if (total <= LOG_VIRTUAL_MIN) return { start: 0, end: total };
    if (!cache.list.isConnected) return { start: 0, end: Math.min(total, LOG_VIRTUAL_MIN) };
    const openIdx = this.logOpen ? cache.entries.findIndex((e) => e.key === this.logOpen) : -1;
    if (openIdx >= 0) {
      const openEl = cache.list.querySelector<HTMLElement>("li.log-detail");
      if (openEl?.isConnected) {
        const hPx = this.measureDetailHeight(openEl);
        if (hPx > 0) this.logDetailHeight = hPx;
      }
    }
    const { visStart, visEnd } = this.visibleLogRange(cache);
    let start = Math.max(0, visStart - LOG_OVERSCAN);
    let end = Math.min(total, visEnd + LOG_OVERSCAN);
    if (end <= start) {
      start = 0;
      end = Math.min(total, LOG_OVERSCAN * 2 + 10);
    }
    return { start, end };
  }

  private renderLogRows(cache: LogCache, win: { start: number; end: number }): void {
    const total = cache.entries.length;
    const nodes: HTMLElement[] = [];
    const pool = cache.rows;
    let openedInList = false;
    const openIdx = this.logOpen ? cache.entries.findIndex((e) => e.key === this.logOpen) : -1;
    const extra = openIdx >= 0 ? this.logDetailHeight : 0;

    if (total > LOG_VIRTUAL_MIN && win.start > 0) {
      const topPx = `${win.start * this.logRowHeight + (openIdx >= 0 && openIdx < win.start ? extra : 0)}px`;
      if (cache.topSpacer.style.height !== topPx) cache.topSpacer.style.height = topPx;
      nodes.push(cache.topSpacer);
    }

    for (let i = win.start; i < win.end; i += 1) {
      const { item, n, key } = cache.entries[i]!;
      const ref = expandable(item) ? key : undefined;
      const open = ref !== undefined && ref === this.logOpen;
      const prevOpen = openIdx > 0 && i === openIdx - 1;
      const cls = [item.error ? "err" : "", i === 0 ? "latest" : "", ref ? "more" : "", open ? "open" : "", prevOpen ? "prev-open" : ""].filter(Boolean).join(" ");
      const rowSig = `${item.kind}|${cls}`;
      const prev = pool.get(key);
      let row: HTMLLIElement;
      if (prev && prev.sig === rowSig) {
        row = prev.el;
        // LRU 갱신(최근에 쓰인 노드를 뒤로 이동).
        pool.delete(key);
        pool.set(key, prev);
      } else {
        const { icon: kind, text: line } = activityParts(item);
        const text = h("span", {}, item.error ? t("{line} — 실패", { line }) : line);
        text.title = line;
        row = h("li", cls ? { class: cls } : {}, h("time", {}, clock(item.at)), kind ? icon(kind) : h("i", {}), text);
        row.dataset.k = `log:${key}`;
        if (ref) {
          row.tabIndex = 0;
          row.setAttribute("role", "button");
          row.setAttribute("aria-expanded", String(open));
        }
        pool.delete(key);
        pool.set(key, { sig: rowSig, el: row });
      }
      if (ref && ref === this.logRevealKey) {
        this.logReveal = row;
        this.logRevealKey = null;
      }
      nodes.push(row);
      if (open) {
        openedInList = true;
        nodes.push(this.logDetail(cache.agentId, item, n));
      }
    }

    if (total > LOG_VIRTUAL_MIN && win.end < total) {
      const botPx = `${(total - win.end) * this.logRowHeight + (openIdx >= win.end ? extra : 0)}px`;
      if (cache.botSpacer.style.height !== botPx) cache.botSpacer.style.height = botPx;
      nodes.push(cache.botSpacer);
    }

    // 풀 크기 상한 유지(오래 안 쓰인 행만 제거).
    while (pool.size > LOG_ROW_POOL_MAX) {
      const oldest = pool.keys().next().value;
      if (oldest === undefined) break;
      pool.delete(oldest);
    }

    if (this.logOpen && !openedInList) this.unwatchLog(this.logOpen);
    this.logWindow = win;

    const list = cache.list;
    const cur = list.childNodes;
    let sameList = cur.length === nodes.length;
    for (let i = 0; sameList && i < cur.length; i += 1) if (cur[i] !== nodes[i]) sameList = false;
    if (!sameList) {
      if (cache.el.isConnected) this.deps.ensurePinned();
      const keep = new Set<Node>(nodes);
      for (const old of [...list.childNodes]) if (!keep.has(old)) old.remove();
      let at = list.firstChild;
      for (const node of nodes) {
        if (node === at) at = at.nextSibling;
        else list.insertBefore(node, at);
      }
      // 행 높이는 최초 1회만 측정해 매 리윈도우마다 강제 동기 리플로우를 유발하지 않는다.
      if (!this.logRowHeightMeasured) {
        const sample = list.querySelector<HTMLLIElement>("li:not(.log-spacer):not(.log-detail):not(.open)");
        if (sample) {
          const hPx = sample.getBoundingClientRect().height;
          if (hPx >= 18 && hPx <= 60) {
            this.logRowHeight = Math.round(hPx);
            this.logRowHeightMeasured = true;
          }
        }
      }
      // 펼친 원문 높이를 기억해 오버스캔 밖으로 벗어날 때 topSpacer 로 정확히 보정한다.
      if (openedInList) {
        const openEl = list.querySelector<HTMLElement>("li.log-detail");
        if (openEl) {
          const hPx = this.measureDetailHeight(openEl);
          if (hPx > 0) this.logDetailHeight = hPx;
        }
      }
    }
  }

  syncWindow(): void {
    const cache = this.logCache;
    if (!cache || !cache.el.isConnected || cache.entries.length <= LOG_VIRTUAL_MIN) return;
    const total = cache.entries.length;
    const { visStart, visEnd } = this.visibleLogRange(cache);
    const cur = this.logWindow;
    if (cur) {
      const topOk = cur.start === 0 || visStart >= cur.start + LOG_REWINDOW_MARGIN;
      const botOk = cur.end >= total || visEnd <= cur.end - LOG_REWINDOW_MARGIN;
      if (topOk && botOk) return;
    }
    cache.listTop = -1;
    const win = this.computeLogWindow(cache);
    if (cur && cur.start === win.start && cur.end === win.end) return;
    this.renderLogRows(cache, win);
  }

  renderSection(a: AgentView): HTMLElement {
    this.mergeLogLive(a.recent);
    const openGot = this.logOpen ? this.logText.get(this.logOpen) : undefined;
    const openState = this.logOpen ? `${this.logOpen}:${openGot?.text !== undefined ? "ok" : openGot?.error ? `err:${openGot.error}` : "wait"}` : "";
    const fSig = filterSig(this.logFilter);
    const olderSig = `${this.logOlder.length}:${this.logCursor ?? ""}:${this.logHasMore ? 1 : 0}:${this.logLoading ? 1 : 0}:${this.logLoadError ?? ""}:${this.logAutoPaused ? 1 : 0}`;
    const sig = `${a.id}|${fSig}|${openState}|${this.logRevealKey ?? ""}|${olderSig}|${this.logLiveRev}|${this.logSearchOpen ? 1 : 0}`;
    if (this.logCache?.sig === sig) return this.logCache.el;

    let cache = this.logCache;
    if (!cache) {
      const resetBtn = h("button", { class: "log-reset", type: "button", hidden: "" }, t("초기화"));
      resetBtn.addEventListener("click", () => this.resetLogFilter());
      const head = h("div", { class: "log-head" }, h("h3", {}, t("활동 로그")), resetBtn);
      const searchToggle = h(
        "button",
        {
          class: "log-search-toggle",
          type: "button",
          title: t("활동 로그 검색"),
          "aria-label": t("활동 로그 검색"),
          "aria-expanded": "false",
        },
        icon("search"),
      );
      const searchInput = h("input", {
        class: "log-search-input",
        type: "search",
        placeholder: t("키워드 검색…"),
        "aria-label": t("활동 로그 검색"),
        spellcheck: "false",
        autocomplete: "off",
      });
      const searchClear = h(
        "button",
        { class: "log-search-clear", type: "button", hidden: "", title: t("검색어 지우기"), "aria-label": t("검색어 지우기") },
        icon("close"),
      );
      const searchBox = h("label", { class: "log-search", hidden: "" }, icon("search"), searchInput, searchClear);
      const filterBar = h("div", { class: "log-filters", role: "group", "aria-label": t("활동 필터") });
      const toolbar = h("div", { class: "log-toolbar" }, searchToggle, searchBox, filterBar);
      const subBar = h("div", { class: "log-subfilters", role: "group", "aria-label": t("도구 필터"), hidden: "" });
      const list = h("ol", { class: "log" });
      const topSpacer = h("li", { class: "log-spacer", "aria-hidden": "true" });
      const botSpacer = h("li", { class: "log-spacer", "aria-hidden": "true" });
      const empty = h("div", { class: "log-empty", hidden: "" }, t("조건에 맞는 활동이 없습니다."));
      const foot = h("div", { class: "log-foot" });
      const sentinel = h("div", { class: "log-sentinel", "aria-hidden": "true" });
      const el = h("section", {}, head, toolbar, subBar, list, empty, foot, sentinel);
      cache = {
        sig: "",
        filterSig: "",
        el,
        list,
        topSpacer,
        botSpacer,
        filterBar,
        subBar,
        searchToggle,
        searchBox,
        searchInput,
        searchClear,
        resetBtn,
        empty,
        foot,
        sentinel,
        agentId: a.id,
        entries: [],
        entryByKey: new Map(),
        rows: new Map(),
        listTop: -1,
        clientH: 0,
      };
      searchToggle.addEventListener("click", () => {
        this.logSearchOpen = true;
        this.syncLogSearchOpen(cache!);
        searchInput.focus();
      });
      searchInput.addEventListener("input", () => {
        searchClear.hidden = !searchInput.value;
        this.scheduleLogQuery(searchInput.value);
      });
      searchInput.addEventListener("compositionend", () => {
        searchClear.hidden = !searchInput.value;
        this.scheduleLogQuery(searchInput.value);
      });
      searchInput.addEventListener("blur", () => {
        if (!searchInput.value && !this.logFilter.query) {
          this.logSearchOpen = false;
          this.syncLogSearchOpen(cache!);
        }
      });
      searchInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.isComposing) {
          e.preventDefault();
          this.applyLogQuery(searchInput.value);
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          if (searchInput.value) {
            searchInput.value = "";
            searchClear.hidden = true;
            this.applyLogQuery("");
          } else {
            this.logSearchOpen = false;
            this.syncLogSearchOpen(cache!);
            searchToggle.focus();
          }
        }
      });
      searchClear.addEventListener("pointerdown", (e) => e.preventDefault());
      searchClear.addEventListener("click", () => {
        searchInput.value = "";
        searchClear.hidden = true;
        this.applyLogQuery("");
        searchInput.focus();
      });
      // 행별 리스너 대신 목록에 한 번만 위임해 스크롤·가상화 시 클로저 할당을 없앤다.
      list.addEventListener("click", (e) => {
        const target = e.target as Element;
        if (target.closest(".log-detail")) return;
        if (!window.getSelection()?.isCollapsed) return;
        const row = target.closest<HTMLLIElement>("li.more[data-k]");
        const found = row?.dataset.k ? cache!.entryByKey.get(row.dataset.k) : undefined;
        if (found) this.toggleLog(cache!.agentId, found.item, found.n);
      });
      list.addEventListener("keydown", (e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        const target = e.target as HTMLElement;
        if (!target.matches("li.more[data-k]")) return;
        e.preventDefault();
        const found = target.dataset.k ? cache!.entryByKey.get(target.dataset.k) : undefined;
        if (found) this.toggleLog(cache!.agentId, found.item, found.n);
      });
      this.logCache = cache;
    }
    cache.agentId = a.id;
    cache.listTop = -1;
    if (document.activeElement !== cache.searchInput && cache.searchInput.value !== (this.logFilter.query ?? "")) {
      cache.searchInput.value = this.logFilter.query ?? "";
      cache.searchClear.hidden = !cache.searchInput.value;
    }
    this.syncLogSearchOpen(cache);
    this.buildLogFilters(cache, fSig);

    const filtered: ActivityPageItem[] = [];
    const seenSig = new Set<string>();
    for (const item of this.logLive) {
      if (!matchesActivityFilter(item, this.logFilter)) continue;
      filtered.push(item);
      seenSig.add(activitySig(item));
    }
    // 과거 활동(logOlder)은 배열 참조·길이·필터 시그니처가 같으면 필터링과 서명 계산을 캐시해 매초 재순회를 피한다.
    let olderCache = this.logOlderFiltered;
    if (!olderCache || olderCache.ref !== this.logOlder || olderCache.len !== this.logOlder.length || olderCache.fSig !== fSig) {
      const items: Array<{ item: ActivityPageItem; sig: string }> = [];
      for (const item of this.logOlder) {
        if (!matchesActivityFilter(item, this.logFilter)) continue;
        items.push({ item, sig: activitySig(item) });
      }
      olderCache = { ref: this.logOlder, len: this.logOlder.length, fSig, items };
      this.logOlderFiltered = olderCache;
    }
    for (const { item, sig: itemSig } of olderCache.items) {
      if (seenSig.has(itemSig)) continue;
      filtered.push(item);
      if (filtered.length >= MAX_LOG_ITEMS) break;
    }

    const seen = new Map<string, number>();
    const entryByKey = new Map<string, { item: ActivityPageItem; n: number; key: string }>();
    cache.entries = filtered.map((item) => {
      const same = `${item.at}\n${item.text}`;
      const n = seen.get(same) ?? 0;
      seen.set(same, n + 1);
      const entry = { item, n, key: logKey(item, n) };
      entryByKey.set(`log:${entry.key}`, entry);
      return entry;
    });
    cache.entryByKey = entryByKey;

    cache.empty.hidden = cache.entries.length > 0 || this.logLoading;
    const win = this.computeLogWindow(cache);
    this.renderLogRows(cache, win);

    // 하단 상태 표시 및 센티넬 감시
    this.logMoreWatch.unobserve(cache.sentinel);
    cache.foot.className = "log-foot";
    if (this.logLoading) {
      cache.foot.replaceChildren(t("이전 로그를 불러오는 중…"));
    } else if (this.logLoadError) {
      cache.foot.className = "log-foot err";
      const retry = h("button", { type: "button" }, t("이전 로그 더 보기"));
      retry.addEventListener("click", () => void this.loadMoreLogs(a.id, true));
      cache.foot.replaceChildren(h("span", {}, `${this.logLoadError} `), retry);
    } else if (this.logHasMore && a.hasLog) {
      const more = h("button", { type: "button" }, t("이전 로그 더 보기"));
      more.addEventListener("click", () => void this.loadMoreLogs(a.id, true));
      cache.foot.replaceChildren(more);
      if (!this.logAutoPaused && cache.entries.length >= LOG_MIN_FILL) this.logMoreWatch.observe(cache.sentinel);
    } else if (this.logLive.length + this.logOlder.length >= MAX_LOG_ITEMS) {
      cache.foot.replaceChildren(t("최근 {n}건까지 표시", { n: MAX_LOG_ITEMS }));
    } else if (this.logOlder.length > 0) {
      cache.foot.replaceChildren(t("로그의 처음입니다"));
    } else {
      cache.foot.replaceChildren();
    }

    // 필터가 켜져 있는데 표시 건수가 적으면 자동으로 과거 청크를 최대 2회까지만 불러 채운다.
    if (
      a.hasLog &&
      isFilterActive(this.logFilter) &&
      cache.entries.length < LOG_MIN_FILL &&
      this.logAutoFills < LOG_MAX_AUTO_FILLS &&
      this.logHasMore &&
      !this.logLoading &&
      !this.logLoadError
    ) {
      this.logAutoFills += 1;
      queueMicrotask(() => void this.loadMoreLogs(a.id));
    }

    cache.sig = sig;
    return cache.el;
  }

  private unwatchLog(ref: string): void {
    const entry = this.logText.get(ref);
    if (!entry?.mark) return;
    this.stuckWatch.unobserve(entry.mark);
    entry.mark.nextElementSibling?.classList.remove("stuck");
  }

  private pruneLogText(): void {
    if (this.logText.size <= MAX_LOG_TEXT) return;
    for (const [k, v] of this.logText) {
      if (this.logText.size <= MAX_LOG_TEXT) break;
      if (k === this.logOpen) continue;
      if (v.mark) this.stuckWatch.unobserve(v.mark);
      this.logText.delete(k);
    }
  }

  private toggleLog(agentId: string, item: ActivityPageItem, n: number): void {
    const ref = logKey(item, n);
    const key = `log:${ref}`;
    const row = this.findRowEl(key);
    if (row) this.logPin = { key, top: row.getBoundingClientRect().top };
    const prevOpen = this.logOpen;
    if (prevOpen === ref) this.logRevealKey = ref;
    this.logOpen = prevOpen === ref ? null : ref;
    this.logDetailHeight = 0;
    if (prevOpen && prevOpen !== this.logOpen) this.unwatchLog(prevOpen);
    const got = this.logText.get(ref);
    if (this.logOpen && (!got || got.error)) void this.loadLog(agentId, item, n);
    this.deps.rerender();
  }

  private openActivityModal(agentId: string, item: ActivityPageItem, n: number, key: string): void {
    const agent = this.deps.getSnapshot()?.agents.find((x) => x.id === agentId);
    if (!agent) return;
    const cached = this.logText.get(key)?.text;
    this.deps.act({
      type: "activity-view",
      agent,
      target: {
        item,
        n,
        key,
        initialText: cached,
        onLoaded: (text) => {
          if (this.deps.getSelectedId() !== agentId) return;
          const prev = this.logText.get(key);
          if (prev?.text === text) return;
          if (prev?.mark) this.stuckWatch.unobserve(prev.mark);
          this.logText.delete(key);
          this.logText.set(key, { text });
          this.pruneLogText();
        },
      },
    });
  }

  private async loadLog(agentId: string, item: ActivityPageItem, n: number): Promise<void> {
    const ref = logKey(item, n);
    const prev = this.logText.get(ref);
    if (prev?.mark) this.stuckWatch.unobserve(prev.mark);
    this.logText.delete(ref);
    this.logText.set(ref, {});
    this.pruneLogText();
    let got: { text?: string; error?: string };
    try {
      const query = new URLSearchParams({ agent: agentId, at: item.at, text: item.text, n: String(n) });
      if (item.ref) query.set("ref", item.ref);
      const res = await fetch(`/api/activity?${query}`, { headers: headers() });
      const body = (await res.json()) as { text?: string; error?: string };
      got = res.ok && typeof body.text === "string" ? { text: body.text } : { error: body.error ?? t("원문을 불러오지 못했습니다.") };
    } catch {
      got = { error: t("서버에 닿지 못해 원문을 불러오지 못했습니다.") };
    }
    // 받는 사이에 다른 주민으로 옮겼으면 버린다(옮길 때 받아 둔 것을 비웠다).
    if (this.deps.getSelectedId() !== agentId || !this.logText.has(ref)) return;
    this.logText.delete(ref);
    this.logText.set(ref, got);
    this.pruneLogText();
    this.deps.softRender();
  }

  /** 펼친 줄 아래의 원문. 응답·지시는 글로, 도구 호출은 입력 그대로 고정폭으로. */
  private logDetail(agentId: string, item: ActivityPageItem, n: number): HTMLElement {
    const ref = logKey(item, n);
    const got = this.logText.get(ref);
    if (!got || (got.text === undefined && !got.error)) return h("li", { class: "log-detail wait" }, t("원문을 불러오는 중…"));
    if (got.text === undefined) return h("li", { class: "log-detail err" }, got.error ?? "");
    if (got.el) {
      if (got.mark) this.stuckWatch.observe(got.mark);
      return got.el;
    }
    const raw = got.text;
    const text = raw.replace(OMITTED, (_, count: string) => t("…(약 {n}토큰 생략)…", { n: count }));
    let body: HTMLElement;
    if (item.kind === "tool") body = h("pre", {}, text || item.name);
    else {
      const repo = this.deps.getSnapshot()?.agents.find((x) => x.id === agentId)?.repo;
      body = h("div", { class: "prose" }, item.kind === "user" ? promptProse(text, { repo }) : prose(text, undefined, { repo }));
      body.dataset.fileAgent = agentId;
    }
    const what = t("활동 원문");
    // 단추 줄은 긴 원문을 읽는 내내 위에 붙어 있어, 어디까지 내려가 있든 바로 접을 수 있다.
    const bar = h(
      "div",
      { class: "log-bar" },
      detailButton(t("크게 보기"), () => this.openActivityModal(agentId, item, n, ref), { cls: "", icon: "expand", title: t("활동 원문을 큰 창으로 읽고 코멘트를 보냅니다") }),
      detailButton(t("복사"), () => this.deps.copy(raw, what), { cls: "", icon: "copy", title: t("이 원문을 클립보드에 복사합니다") }),
      detailButton(t("접기"), () => this.toggleLog(agentId, item, n), { cls: "" }),
    );
    const mark = h("i", { class: "log-top" });
    this.stuckWatch.observe(mark);
    got.mark = mark;
    got.el = h("li", { class: "log-detail" }, mark, bar, body);
    return got.el;
  }
}
