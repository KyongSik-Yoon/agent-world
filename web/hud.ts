// 장면 위에 얹는 화면: 상태 칩, 에이전트 목록, 고른 에이전트의 상태 창, 알림.
import type { AgentStatus, AgentView, UsageView, WorldSnapshot } from "../shared/types.ts";
import { brandFor, brandTile, tileLook } from "./brands.ts";
import { setLogoActive } from "./logos.ts";
import { type Action, DetailPanel, workspaceKey } from "./detail.ts";
import { STATUS_VAR, filterMark, h, icon, selectBox } from "./dom.ts";
import { STATUS_LABEL, STATUS_ORDER, bubbleText, needsAttention, statusAge } from "./format.ts";
import { lang, t } from "./i18n.ts";
import { bindSearchInput, bindSearchKeys } from "./search.ts";
import { UsageChip } from "./usage.ts";

/** 상태 그룹 안의 순서: 작업 중은 집 번호 순, 나머지는 상태가 바뀐 지 얼마 안 된 것부터. 같으면 id 순. */
function byRecency(a: AgentView, b: AgentView): number {
  return (a.status === "working" ? a.workspaceNumber - b.workspaceNumber : b.statusSince - a.statusSince) || a.id.localeCompare(b.id);
}

function matches(a: AgentView, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return true;
  const hay = [a.title, a.workspaceLabel, a.vendor, a.model, a.orchestrator ? "orchestrator" : "", a.cwd, a.branch, a.paneLabel, a.tabLabel, brandFor(a.vendor).name]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  for (let i = 0; i < tokens.length; i += 1) if (!hay.includes(tokens[i]!)) return false;
  return true;
}

function splitQuery(query: string): string[] {
  const trimmed = query.trim().toLowerCase();
  return trimmed ? trimmed.split(/\s+/) : [];
}

/**
 * 알림을 ms 뒤에 치우고, 그 전에도 옆으로 밀면 치운다. 누르고 있는 동안에는 시간을 세지 않는다 — 읽는 중에 사라지지 않게.
 * 옆으로 조금이라도 끌었으면 손을 뗄 때의 누르기(click)는 버린다. 위아래로 끄는 것은 화면 스크롤에 맡긴다(touch-action: pan-y).
 */
/** 알림이 떠 있는 동안 목록과 상태 창 사이가 이보다 좁으면 알림을 그 사이에 두지 않는다. */
const TOAST_ROOM_PX = 360;
/** 상태 창 머리 위 중앙 공간이 이보다 좁으면 좌우 단추를 가리지 않게 머리 바로 아래로 내린다. */
const TOAST_HEAD_MIN_PX = 140;
const EMPTY_USAGE: UsageView[] = [];

export interface ToastRect {
  left: number;
  right: number;
  top: number;
  bottom?: number;
  width: number;
  height: number;
}

export interface ToastPlacement {
  top: number;
  left: number;
  right: number;
  overHead: boolean;
}

/**
 * 상태 창 머리(.d-head) 위에 띄울 알림의 자리. 좌측 햄버거·뒤로 가기 단추와 우측 확대·닫기 단추를 피해서
 * 그 사이 중앙 공간에 얹는다. 중앙 공간이 너무 좁으면 단추를 가리지 않도록 머리 바로 아래로 내린다.
 */
export function detailHeaderToastBox(
  vw: number,
  detail: { left: number; right: number; width: number },
  head: { top: number; bottom: number },
  leftButtons: readonly ToastRect[],
  rightActions: ToastRect | null,
): ToastPlacement {
  let left = detail.left;
  let right = vw - detail.right;
  const visibleButtons: ToastRect[] = [];
  for (const btn of leftButtons) {
    if (btn.width > 0 && btn.height > 0) {
      left = Math.max(left, btn.right);
      visibleButtons.push(btn);
    }
  }
  if (rightActions && rightActions.width > 0 && rightActions.height > 0) {
    right = Math.max(right, vw - rightActions.left);
    visibleButtons.push(rightActions);
  }
  const room = vw - left - right;
  if (room < TOAST_HEAD_MIN_PX) {
    return {
      top: head.bottom + 6,
      left: detail.left,
      right: vw - detail.right,
      overHead: false,
    };
  }
  const top = visibleButtons.length > 0 ? Math.min(...visibleButtons.map((b) => b.top)) : head.top + 8;
  const overHead = detail.width >= vw - 1 || detail.width <= 540;
  return { top, left, right, overHead };
}

interface RowEntry {
  el: HTMLButtonElement;
  tile: Element;
  title: HTMLElement;
  age: HTMLElement;
  sub: HTMLElement;
  /** 마지막으로 행에 반영한 에이전트 참조 — 참조가 같으면 타일·말풍선 정규식 재계산을 건너뛴다. */
  agent?: AgentView;
}

interface ProjectSelect {
  sel: HTMLSelectElement;
  open: HTMLButtonElement;
}

/**
 * 부모의 자식 목록을 desired 순서에 맞춘다.
 * 구성과 순서가 같으면 DOM 을 건드리지 않고, 바뀐 자식만 제거·재배치한다.
 */
function syncChildren(parent: HTMLElement, desired: readonly Node[]): void {
  const cur = parent.childNodes;
  if (cur.length === desired.length) {
    let same = true;
    for (let i = 0; i < desired.length; i += 1) {
      if (cur[i] !== desired[i]) {
        same = false;
        break;
      }
    }
    if (same) return;
  }
  const keep = new Set<Node>(desired);
  for (let node = parent.firstChild; node; ) {
    const next = node.nextSibling;
    if (!keep.has(node)) node.remove();
    node = next;
  }
  let cursor: ChildNode | null = parent.firstChild;
  for (let i = 0; i < desired.length; i += 1) {
    const want = desired[i]!;
    if (cursor === want) {
      cursor = cursor.nextSibling;
      continue;
    }
    parent.insertBefore(want, cursor);
  }
}

/** ms 가 Infinity 면 저절로 사라지지 않는다 — 누르거나 밀어서 닫는다. */
function swipeAway(el: HTMLElement, ms: number): void {
  const stays = !Number.isFinite(ms);
  let deadline = performance.now() + ms;
  let timer = stays ? undefined : setTimeout(() => el.remove(), ms);
  // 손을 뗀 뒤 남은 시간만큼 더 둔다. 다 썼더라도 읽을 틈은 준다.
  const resume = (): void => {
    if (stays) return;
    deadline = Math.max(deadline, performance.now() + 2500);
    timer = setTimeout(() => el.remove(), deadline - performance.now());
  };
  let start: { id: number; x: number; y: number } | null = null;
  let dragging = false;
  let swiped = false;
  let samples: Array<{ x: number; t: number }> = [];

  const settle = (dx: number, fly: boolean): void => {
    el.style.transition = "translate 0.18s ease-out, opacity 0.18s ease-out";
    if (fly) {
      el.style.translate = `${Math.sign(dx) * (el.offsetWidth + 40)}px`;
      el.style.opacity = "0";
      el.addEventListener("transitionend", () => el.remove(), { once: true });
      setTimeout(() => el.remove(), 300); // 움직임 줄이기 설정 등으로 transitionend 가 오지 않을 때
      return;
    }
    el.style.translate = "";
    el.style.opacity = "";
    resume();
  };

  el.addEventListener("pointerdown", (e) => {
    if (start || e.button !== 0) return;
    clearTimeout(timer);
    start = { id: e.pointerId, x: e.clientX, y: e.clientY };
    dragging = false;
    swiped = false;
    samples = [{ x: e.clientX, t: e.timeStamp }];
  });
  el.addEventListener("pointermove", (e) => {
    if (!start || e.pointerId !== start.id) return;
    const dx = e.clientX - start.x;
    if (!dragging) {
      if (Math.abs(dx) < 8 || Math.abs(dx) < Math.abs(e.clientY - start.y)) return;
      // 끌기로 정해진 뒤에야 잡는다. 처음부터 잡으면 안의 단추(되돌리기)가 누르기를 받지 못한다.
      dragging = swiped = true;
      el.setPointerCapture(e.pointerId);
      el.style.transition = "none";
    }
    el.style.translate = `${dx}px`;
    el.style.opacity = String(Math.max(0.2, 1 - Math.abs(dx) / el.offsetWidth));
    samples.push({ x: e.clientX, t: e.timeStamp });
    while (samples.length > 2 && e.timeStamp - samples[0]!.t > 80) samples.shift();
  });
  const release = (e: PointerEvent): void => {
    if (!start || e.pointerId !== start.id) return;
    const dx = e.clientX - start.x;
    start = null;
    if (!dragging) {
      resume();
      return;
    }
    dragging = false;
    const first = samples[0]!;
    const speed = (e.clientX - first.x) / Math.max(1, e.timeStamp - first.t); // px/ms, 마지막 80ms 동안
    const flick = Math.abs(speed) > 0.5 && Math.sign(speed) === Math.sign(dx) && Math.abs(dx) > 24;
    settle(dx, e.type === "pointerup" && (flick || Math.abs(dx) > el.offsetWidth * 0.35));
  };
  el.addEventListener("pointerup", release);
  el.addEventListener("pointercancel", release);
  el.addEventListener(
    "click",
    (e) => {
      if (!swiped) return;
      swiped = false;
      e.stopImmediatePropagation();
      e.preventDefault();
    },
    { capture: true },
  );
}

export interface HudCallbacks {
  /** gone: 고른 것이 사라져 고르기가 풀렸다 — 사용자가 푼 것이 아니다. */
  onSelect(id: string | null, gone?: boolean): void;
  onHover(id: string | null): void;
  onFilter(pass: ((a: AgentView) => boolean) | null): void;
  onAction(action: Action): void;
  /** 빈 목록의 집 짓기 단추. */
  onBuild?(): void;
  onOpenProject?(projectId: string): void;
}

export class Hud {
  private snapshot: WorldSnapshot | undefined;
  private selectedId: string | null = null;
  private hoveredId: string | null = null;
  private statusFilter: AgentStatus | null = null;
  private projectFilter: string | null = null;
  private projectBarSig = "";
  private projectBarCache: { projects: WorldSnapshot["projects"]; filter: string | null; agentsKey: string } | undefined;
  private projectSelect: ProjectSelect | undefined;
  /** 고르기 칸의 항목. 열쇠는 마을 id, 전체는 "". */
  private readonly projectOptions = new Map<string, { el: HTMLOptionElement; label: string }>();
  private lastProjects: WorldSnapshot["projects"];
  private projectFilterIds: Set<string> | null = null;
  private coordinatorIds = new Set<string>();
  private query = "";
  private queryTokens: string[] = [];
  private rosterSig = "";
  private rosterShown = new Set<string>();
  private readonly matchCache = new WeakMap<AgentView, { query: string; hit: boolean }>();
  private readonly rows = new Map<string, RowEntry>();
  private readonly groupHeads = new Map<AgentStatus, { el: HTMLDivElement; label: Text }>();
  /** 목록 맨 위 반장 그룹의 머리글. 상태 그룹처럼 한 번 만들어 두고 수만 고친다. */
  private coordHead: { el: HTMLDivElement; label: Text } | undefined;
  private readonly chips = document.getElementById("chips")!;
  private readonly projectBar = document.getElementById("project-bar");
  private readonly filterBar = document.getElementById("filter-bar")!;
  private readonly filterCount = document.createTextNode("");
  private readonly list = document.getElementById("roster-list")!;
  private readonly detail = document.getElementById("detail")!;
  private readonly conn = document.getElementById("conn")!;
  /** 연결 표시를 화면 위의 띠로 띄우는 폭(style.css 의 휴대폰 폭). */
  private readonly phone = matchMedia("(max-width: 760px)");
  private readonly nextCount = document.getElementById("next-count")!;
  private readonly nextBtn = document.getElementById("btn-next")!;
  private readonly search = document.getElementById("search") as HTMLInputElement;
  private readonly searchClear = document.getElementById("search-clear") as HTMLButtonElement;
  private readonly toasts = document.getElementById("toasts")!;
  private readonly topbar = document.getElementById("topbar")!;
  private readonly roster = document.getElementById("roster")!;
  private readonly panel: DetailPanel;
  private readonly usage = new UsageChip();
  private readonly searchSync: { sync: (fromEvent?: boolean) => boolean };

  constructor(private readonly callbacks: HudCallbacks) {
    this.panel = new DetailPanel(this.detail, {
      act: (action) => this.callbacks.onAction(action),
      toast: (title, text, color, onClick) => this.toast(title, text, color, onClick),
    }, document.getElementById("stage") ?? undefined);
    this.searchSync = bindSearchInput(this.search, this.searchClear, (query, fromEvent) => {
      this.query = query;
      this.queryTokens = splitQuery(query);
      this.applyFilter();
      if (fromEvent && this.snapshot) {
        if (this.rosterVisible) this.renderRoster();
        else {
          this.rosterDirty = true;
          this.syncFilterAttrs();
        }
      }
    });
    bindSearchKeys(this.search, {
      first: () => this.pickRow(this.rosterAt(0)),
      step: (dir) => this.pickRow(this.rosterStep(dir)),
      clear: () => {
        this.search.value = "";
        this.searchSync.sync(true);
      },
    });
    this.filterBar.append(h("span", {}, this.filterCount), h("b", {}, t("모두 풀기")));
    this.filterBar.addEventListener("click", () => this.clearFilters());
    this.phone.addEventListener("change", () => this.syncConn());
    // 시간 문구("3분 전")는 스냅샷이 오지 않아도 흘러야 한다 — 화면이 보이고 덮이지 않은 동안에만 15초 타이머를 돌린다.
    this.syncAgeTimer();
    document.addEventListener("visibilitychange", () => {
      this.syncAgeTimer();
      if (!document.hidden) this.refreshAges();
    });
    // 알림이 떠 있는 동안 머리줄이나 옆 창의 자리가 바뀌면(창 폭, 상태 창 여닫기·폭 조절) 따라 옮긴다.
    const moved = new ResizeObserver(() => {
      if (this.toasts.childElementCount > 0) this.placeToasts();
    });
    for (const el of [this.topbar, this.roster, this.detail]) moved.observe(el);
  }

  get selected(): AgentView | undefined {
    return this.snapshot?.agents.find((a) => a.id === this.selectedId);
  }

  /** 확인할 에이전트들: 확인 필요가 먼저, 그다음 오래 기다린 완료 순. */
  attention(): AgentView[] {
    return (this.snapshot?.agents ?? [])
      .filter((a) => needsAttention(a.status))
      .sort((a, b) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) || a.statusSince - b.statusSince);
  }

  /** 고른 것이 pane 을 가졌으면 그 id(에이전트의 pane 이거나 셸 pane). */
  get selectedPaneId(): string | undefined {
    return this.selected?.paneId ?? this.snapshot?.panes.find((p) => p.id === this.selectedId)?.id;
  }

  get latest(): WorldSnapshot | undefined {
    return this.snapshot;
  }

  /** 가운데 아래에 무대(터미널 화면)를 놓을 자리가 있는지. */
  setStageRoom(room: boolean): void {
    this.panel.setStageRoom(room);
  }

  /** 터미널 전체 화면이 열려 상태 창이 덮였다. */
  setCovered(covered: boolean): void {
    this.panel.setCovered(covered);
    if (this.toasts.childElementCount > 0) this.placeToasts();
  }

  /** 휴대폰에서 큰 창이 목록과 상태 창을 다 덮었다. 덮인 동안 시간 문구 타이머를 멈추고, 걷히면 바로 맞춘다. */
  setVeiled(veiled: boolean): void {
    if (veiled === this.veiled) return;
    this.veiled = veiled;
    this.syncAgeTimer();
    if (!veiled) this.refreshAges();
  }
  private veiled = false;
  private ageTimer: ReturnType<typeof setInterval> | undefined;

  /** 화면이 가려지거나 큰 읽기 창에 덮이거나, 목록·상태 창이 모두 닫혀 갱신할 시간 문구가 없는 동안에는 15초 타이머를 멈춘다. */
  private syncAgeTimer(): void {
    const want = !document.hidden && !this.veiled && (this.rosterVisible || this.selectedId !== null);
    if (want && this.ageTimer === undefined) {
      this.ageTimer = setInterval(() => this.refreshAges(), 15_000);
    } else if (!want && this.ageTimer !== undefined) {
      clearInterval(this.ageTimer);
      this.ageTimer = undefined;
    }
  }
  /** 목록 서랍(#roster)이 화면에 보이는지. 모바일에서 접혀 있는 동안 숨겨진 목록 DOM 갱신을 보류한다. */
  private rosterVisible = true;
  /** 목록이 숨겨진 동안 스냅샷·필터·선택 변경으로 목록·프로젝트 바 재렌더가 밀려 있는지. */
  private rosterDirty = false;

  /** 목록 서랍이 열리거나 데스크톱 폭으로 바뀔 때 보류된 목록·프로젝트 바·경과 시간을 즉시 1회 동기화한다. */
  setRosterVisible(visible: boolean): void {
    if (visible === this.rosterVisible) return;
    this.rosterVisible = visible;
    this.syncAgeTimer();
    if (!visible || !this.snapshot) return;
    if (this.rosterDirty) {
      this.rosterDirty = false;
      this.renderProjectBar();
      this.renderRoster();
    }
    this.refreshRosterAges(this.snapshot);
  }

  /** 덮인 동안 온 스냅샷을 그리지 않고 들고만 있는다 — 열린 창이 묻는 최신 값(latest)과 보낸 지시의 수신 확인은 이어진다. */
  hold(snapshot: WorldSnapshot): void {
    this.snapshot = snapshot;
    this.panel.hold(snapshot);
  }

  focusComposer(): boolean {
    return this.panel.focusComposer();
  }

  setDraft(paneId: string, text: string): void {
    this.panel.setDraft(paneId, text);
  }

  trackSent(paneId: string, text: string, before?: AgentView): void {
    this.panel.trackSent(paneId, text, before);
  }

  get detailScrollTop(): number {
    return this.panel.scrollTop;
  }

  setDetailBack(label: string | null): void {
    this.panel.setBack(label);
  }

  update(snapshot: WorldSnapshot): void {
    this.snapshot = snapshot;
    this.usage.update(snapshot.usage ?? EMPTY_USAGE);
    if (snapshot.projects !== this.lastProjects) {
      this.lastProjects = snapshot.projects;
      const projects = snapshot.projects ?? [];
      if (this.projectFilter && !projects.some((p) => p.id === this.projectFilter)) {
        this.projectFilter = null;
        this.syncProjectFilterIds();
        this.applyFilter();
      } else {
        this.syncProjectFilterIds();
      }
      const nextCoords = new Set<string>();
      for (let i = 0; i < projects.length; i += 1) {
        const cid = projects[i]!.coordinatorPaneId;
        if (cid) nextCoords.add(cid);
      }
      this.coordinatorIds = nextCoords;
    }
    const id = this.selectedId;
    const alive = id === null || snapshot.agents.some((a) => a.id === id) || snapshot.panes.some((p) => p.id === id) || snapshot.workspaces.some((w) => workspaceKey(w.id) === id);
    // 고른 것이 사라졌으면 고르기를 푼다 — 장면과 메인도 함께 알도록 바깥을 거친다.
    if (!alive) this.callbacks.onSelect(null, true);
    else this.render();
  }

  setProjectFilter(projectId: string | null): void {
    if (this.projectFilter === projectId) return;
    this.projectFilter = projectId;
    this.syncProjectFilterIds();
    this.applyFilter();
    if (this.snapshot) this.render();
  }

  setConnection(state: "live" | "logs" | "down", text: string, why = ""): void {
    if (this.conn.dataset.state !== state) {
      this.conn.dataset.state = state;
      this.syncConn();
    }
    if (this.conn.textContent !== text) this.conn.textContent = text;
    if (this.conn.title !== why) this.conn.title = why;
  }

  /**
   * 끊긴 동안 연결 표시는 눌러서 바로 다시 붙는 단추다. 휴대폰에서는 화면 위의 띠로 뜬다 — 막대(#topbar)는 상태 창보다 아래 층이라
   * z-index 로는 그 위에 못 올라가므로 최상위 층(popover)에 올린다. 넓은 화면에서는 막대 안에 그대로 있다.
   */
  private syncConn(): void {
    const down = this.conn.dataset.state === "down";
    if (down) {
      this.conn.setAttribute("role", "button");
      this.conn.setAttribute("tabindex", "0");
    } else {
      this.conn.removeAttribute("role");
      this.conn.removeAttribute("tabindex");
    }
    const strip = down && this.phone.matches;
    if (strip === this.conn.hasAttribute("popover")) return;
    if (strip) {
      this.conn.setAttribute("popover", "manual");
      this.conn.showPopover();
    } else this.conn.removeAttribute("popover");
  }

  select(id: string | null, scrollTop?: number): void {
    this.selectedId = id;
    this.syncAgeTimer();
    this.panel.prepareScroll(scrollTop);
    // 눌러서 고른 줄에는 초점이 남는다. 키로(J/K·Alt+숫자·N) 다른 주민으로 옮기면 그 줄에 초점 테두리가 잔영처럼 남으므로 거둔다.
    const held = document.activeElement;
    if (held instanceof HTMLElement && held.classList.contains("row") && held !== (id === null ? undefined : this.rows.get(id)?.el)) held.blur();
    this.render();
  }

  setHover(id: string | null): void {
    this.hoveredId = id;
    for (const [rowId, entry] of this.rows) entry.el.classList.toggle("hovered", rowId === id);
  }

  focusSearch(): void {
    this.search.focus();
    this.search.select();
  }

  private pickRow(id: string | undefined): boolean {
    if (id === undefined) return false;
    this.callbacks.onSelect(id);
    this.revealRow(id);
    return true;
  }

  private matchesCached(a: AgentView): boolean {
    if (this.queryTokens.length === 0) return true;
    const hit = this.matchCache.get(a);
    if (hit && hit.query === this.query) return hit.hit;
    const ok = matches(a, this.queryTokens);
    this.matchCache.set(a, { query: this.query, hit: ok });
    return ok;
  }

  private syncProjectFilterIds(): void {
    if (!this.projectFilter) {
      this.projectFilterIds = null;
      return;
    }
    const project = this.snapshot?.projects?.find((p) => p.id === this.projectFilter);
    if (!project) {
      this.projectFilterIds = null;
      return;
    }
    const ids = new Set<string>();
    if (project.coordinatorPaneId) ids.add(project.coordinatorPaneId);
    for (let i = 0; i < project.members.length; i += 1) ids.add(project.members[i]!.paneId);
    this.projectFilterIds = ids;
  }

  private passProject(a: AgentView): boolean {
    if (!this.projectFilterIds) return true;
    return this.projectFilterIds.has(a.id);
  }

  private pass(a: AgentView): boolean {
    const bucket = a.status === "unknown" ? "idle" : a.status;
    return (!this.statusFilter || bucket === this.statusFilter) && this.passProject(a) && this.matchesCached(a);
  }

  private applyFilter(): void {
    this.callbacks.onFilter(this.filtering ? (a) => this.pass(a) : null);
  }

  private get filtering(): boolean {
    return this.statusFilter !== null || this.projectFilter !== null || this.query !== "";
  }

  /** 상태·마을·검색 거르기를 한 번에 푼다. */
  clearFilters(): void {
    this.statusFilter = null;
    this.projectFilter = null;
    this.syncProjectFilterIds();
    this.search.value = "";
    // 검색어가 있었으면 sync 가 장면까지 알린다.
    if (!this.searchSync.sync(false)) this.applyFilter();
    if (this.snapshot) this.render();
  }

  /** 거르기가 켜져 있음을 알리는 바깥 표시(목록을 여는 단추의 깔때기와 색·설명)를 맞춘다. */
  private syncFilterAttrs(): void {
    const on = this.filtering;
    if (document.body.hasAttribute("data-filtered") !== on) {
      document.body.toggleAttribute("data-filtered", on);
      if (on) this.chips.setAttribute("aria-description", t("필터가 켜져 있습니다"));
      else this.chips.removeAttribute("aria-description");
    }
  }

  /** 거르기가 켜져 있음을 알리는 표시들: 목록 위의 줄, 목록을 여는 단추의 깔때기와 색(style.css 의 data-filtered). */
  private renderFilterMark(shown: number, total: number): void {
    this.syncFilterAttrs();
    const on = this.filtering;
    if (this.filterBar.hidden === on) this.filterBar.hidden = !on;
    if (!on) return;
    const text = t("{n}/{total}명 보는 중", { n: shown, total });
    if (this.filterCount.data !== text) this.filterCount.data = text;
  }

  /** 목록 행의 경과 시간 문구만 제자리에서 갱신한다. */
  private refreshRosterAges(snap: WorldSnapshot): void {
    for (const a of snap.agents) {
      const entry = this.rows.get(a.id);
      if (!entry) continue;
      const ageText = statusAge(a);
      if (entry.age.textContent !== ageText) entry.age.textContent = ageText;
    }
  }

  /** 경과 시간 문구("3분 전")만 제자리에서 갱신한다 — 15초마다 DOM 전체를 다시 짓고 리플로우하지 않게. */
  private refreshAges(): void {
    if (document.hidden || this.veiled) return;
    const snap = this.snapshot;
    if (!snap) return;
    if (this.rosterVisible) this.refreshRosterAges(snap);
    this.panel.refreshAges();
  }

  private render(): void {
    if (!this.snapshot) return;
    this.searchSync.sync(false);
    const waiting = this.renderChips();
    if (this.rosterVisible) {
      this.rosterDirty = false;
      this.renderProjectBar();
      this.renderRoster();
    } else {
      this.rosterDirty = true;
      this.syncFilterAttrs();
    }
    this.panel.render(this.snapshot, this.selectedId);
    const waitingText = String(waiting);
    if (this.nextCount.textContent !== waitingText) this.nextCount.textContent = waitingText;
    const hot = String(waiting > 0);
    if (this.nextBtn.dataset.hot !== hot) this.nextBtn.dataset.hot = hot;
    const name = this.snapshot.session ? `Agent World — ${this.snapshot.session}` : "Agent World";
    const title = waiting > 0 ? `(${waiting}) ${name}` : name;
    if (document.title !== title) document.title = title;
  }

  /** 상태 칩. 한 번 만들어 두고 수와 눌림만 고친다 — 스냅샷마다 새로 만들면 누르는 도중의 단추가 발밑에서 바뀐다. */
  private readonly chipEls = new Map<AgentStatus, { chip: HTMLButtonElement; count: HTMLElement }>();

  /** 상태별 거르기를 푼다(휴대폰 배치에는 거는 단추도 푸는 단추도 없다). */
  clearStatusFilter(): void {
    if (this.statusFilter === null) return;
    this.statusFilter = null;
    this.applyFilter();
    if (this.snapshot) this.render();
  }

  private renderChips(): number {
    const agents = this.snapshot!.agents;
    const order: AgentStatus[] = ["blocked", "done", "working", "idle"];
    if (this.chipEls.size === 0) {
      this.chips.append(filterMark());
      for (const status of order) {
        const count = h("b");
        const chip = h("button", { class: "chip", type: "button", title: STATUS_LABEL[status] }, h("i"), h("span", { class: "chip-label" }, STATUS_LABEL[status]), count);
        chip.style.setProperty("--c", STATUS_VAR[status]);
        chip.addEventListener("click", () => {
          this.statusFilter = this.statusFilter === status ? null : status;
          this.applyFilter();
          this.render();
        });
        this.chipEls.set(status, { chip, count });
        this.chips.append(chip);
      }
    }
    let blocked = 0;
    let done = 0;
    let working = 0;
    let idle = 0;
    for (let i = 0; i < agents.length; i += 1) {
      const s = agents[i]!.status;
      if (s === "blocked") blocked += 1;
      else if (s === "done") done += 1;
      else if (s === "working") working += 1;
      else idle += 1;
    }
    const counts: Record<"blocked" | "done" | "working" | "idle", number> = { blocked, done, working, idle };
    for (const [status, { chip, count }] of this.chipEls) {
      const n = counts[status as keyof typeof counts];
      const nText = String(n);
      if (count.textContent !== nText) count.textContent = nText;
      const pressed = String(this.statusFilter === status);
      if (chip.getAttribute("aria-pressed") !== pressed) chip.setAttribute("aria-pressed", pressed);
      const zero = String(n === 0);
      if (chip.dataset.zero !== zero) chip.dataset.zero = zero;
    }
    return blocked + done;
  }

  /** 목록에 지금 보이는 줄의 순서(위에서 아래로). Alt+숫자가 이 순서로 고른다. */
  rosterOrder: string[] = [];

  /** 목록 서랍이 접혀 있어 보류된 변경이 있으면 먼저 반영해 최신 목록 순서를 맞춘다. */
  private ensureRosterFresh(): void {
    if (this.rosterDirty && this.snapshot) {
      this.rosterDirty = false;
      this.renderProjectBar();
      this.renderRoster();
    }
  }

  /** 목록에서 index(0부터) 번째 줄의 에이전트 id. 보류된 갱신이 있으면 먼저 동기화한다. */
  rosterAt(index: number): string | undefined {
    this.ensureRosterFresh();
    return this.rosterOrder[index];
  }

  /** 목록에서 지금 고른 줄의 아래(1)·위(-1) 줄. 고른 것이 목록에 없으면 맨 위(아래로)나 맨 아래(위로)에서 시작하고, 끝에서는 멈춘다. */
  rosterStep(dir: 1 | -1): string | undefined {
    this.ensureRosterFresh();
    const order = this.rosterOrder;
    const at = this.selectedId === null ? -1 : order.indexOf(this.selectedId);
    if (at < 0) return dir > 0 ? order[0] : order.at(-1);
    return order[Math.min(order.length - 1, Math.max(0, at + dir))];
  }

  /** 키로 고른 줄이 목록 밖에 있으면 보이는 데까지만 굴린다. */
  revealRow(id: string): void {
    this.rows.get(id)?.el.scrollIntoView({ block: "nearest" });
  }

  private renderProjectBar(): void {
    const bar = this.projectBar;
    if (!bar || !this.snapshot) return;
    const projects = this.snapshot.projects ?? [];
    if (projects.length === 0) {
      this.projectBarCache = undefined;
      if (!bar.hidden) {
        bar.hidden = true;
        bar.replaceChildren();
        this.projectSelect = undefined;
        this.projectOptions.clear();
        this.projectBarSig = "";
      }
      return;
    }
    bar.hidden = false;
    const agents = this.snapshot.agents;
    let agentsKey = "";
    for (let i = 0; i < agents.length; i += 1) agentsKey += `${agents[i]!.id}\0`;
    if (
      this.projectBarCache &&
      this.projectBarCache.projects === this.snapshot.projects &&
      this.projectBarCache.filter === this.projectFilter &&
      this.projectBarCache.agentsKey === agentsKey
    ) {
      return;
    }
    this.projectBarCache = { projects: this.snapshot.projects, filter: this.projectFilter, agentsKey };

    const byId = new Set<string>();
    for (let i = 0; i < agents.length; i += 1) byId.add(agents[i]!.id);
    let sig = `${this.projectFilter ?? ""}`;
    const counts = new Map<string, number>();
    for (let i = 0; i < projects.length; i += 1) {
      const p = projects[i]!;
      let n = 0;
      if (p.coordinatorPaneId && byId.has(p.coordinatorPaneId)) n += 1;
      for (let j = 0; j < p.members.length; j += 1) {
        const pid = p.members[j]!.paneId;
        if (pid !== p.coordinatorPaneId && byId.has(pid)) n += 1;
      }
      counts.set(p.id, n);
      sig += `\x01${p.id}:${p.name}:${n}`;
    }
    if (sig === this.projectBarSig) return;
    this.projectBarSig = sig;

    const { sel, open } = (this.projectSelect ??= this.buildProjectSelect(bar));
    const active = projects.find((p) => p.id === this.projectFilter);
    const value = active?.id ?? "";
    const entries: Array<readonly [value: string, label: string]> = [["", t("전체 마을 ({n})", { n: projects.length })]];
    for (const p of projects) {
      const n = counts.get(p.id) ?? 0;
      entries.push([p.id, n > 0 ? `${p.name} (${n})` : p.name]);
    }
    // 펼쳐 둔 목록이 스냅샷마다 닫히지 않게 항목은 같은 노드를 두고 글자만 고친다. selectBox 가 넣은 첫 단추도 그대로 둔다.
    const face = sel.firstElementChild?.tagName === "BUTTON" ? sel.firstElementChild : null;
    const desired: Node[] = face ? [face] : [];
    for (const [id, label] of entries) {
      let opt = this.projectOptions.get(id);
      if (!opt) {
        opt = { el: h("option", { value: id }, label), label };
        this.projectOptions.set(id, opt);
      } else if (opt.label !== label) {
        opt.el.textContent = label;
        opt.label = label;
      }
      desired.push(opt.el);
    }
    const alive = new Set(entries.map(([id]) => id));
    for (const id of this.projectOptions.keys()) if (!alive.has(id)) this.projectOptions.delete(id);
    syncChildren(sel, desired);
    if (sel.value !== value) sel.value = value;
    // 접힌 칸에 비치는 글은 고를 때 떠 둔 사본이라, 고른 항목의 글자가 바뀌면 따로 맞춘다.
    const shown = sel.querySelector("selectedcontent");
    const label = this.projectOptions.get(value)!.label;
    if (shown && shown.textContent !== label) shown.textContent = label;
    const on = active ? "true" : "";
    if (sel.dataset.active !== on) sel.dataset.active = on;
    const tip = active?.name ?? "";
    if (sel.title !== tip) sel.title = tip;
    if (open.hidden !== !active) open.hidden = !active;
    if (active) {
      const openLabel = t("{name} 마을 열기", { name: active.name });
      if (open.title !== openLabel) {
        open.title = openLabel;
        open.setAttribute("aria-label", openLabel);
      }
    }
  }

  /** 마을 고르기 칸과 고른 마을을 여는 단추. 한 번만 만든다. */
  private buildProjectSelect(bar: HTMLElement): ProjectSelect {
    const sel = selectBox({ class: "project-filter-sel", "aria-label": t("마을별 보기") });
    sel.addEventListener("change", () => this.setProjectFilter(sel.value || null));
    const open = h("button", { class: "project-open", type: "button" }, icon("open"));
    open.hidden = true;
    open.addEventListener("click", () => this.projectFilter && this.callbacks.onOpenProject?.(this.projectFilter));
    bar.replaceChildren(sel, open);
    return { sel, open };
  }

  private renderRoster(): void {
    const snap = this.snapshot!;
    const all = snap.agents;
    const hasQuery = this.queryTokens.length > 0;
    // 에이전트 상태·정렬 키·필터·검색어 시그니처가 직전과 같으면 전체 재필터·재정렬·DOM 비교를 건너뛰고 개별 행 내용만 갱신한다.
    let sig = `${this.statusFilter ?? ""}\0${this.projectFilter ?? ""}\0${this.query}\0${all.length === 0 ? `${snap.herdr ? 1 : 0}:${snap.control ? 1 : 0}:${snap.herdrError?.[lang] ?? ""}` : ""}`;
    for (let i = 0; i < all.length; i += 1) {
      const a = all[i]!;
      const sortKey = a.status === "working" ? a.workspaceNumber : a.statusSince;
      const projHit = this.projectFilter ? (this.passProject(a) ? ":p1" : ":p0") : "";
      const coordMark = this.coordinatorIds.has(a.id) ? ":c" : "";
      sig += `\x01${a.id}:${a.status}:${sortKey}${projHit}${coordMark}${hasQuery ? (this.matchesCached(a) ? ":1" : ":0") : ""}`;
    }
    if (sig === this.rosterSig) {
      for (let i = 0; i < all.length; i += 1) {
        const a = all[i]!;
        if (this.rosterShown.has(a.id)) this.row(a);
      }
      return;
    }
    this.rosterSig = sig;

    const agents = all.filter((a) => this.pass(a));
    const children: Node[] = [];
    const shown = new Set<string>();
    // 반장은 상태와 상관없이 맨 위에 모은다 — 마을마다 말을 걸 상대를 상태 그룹 사이에서 찾지 않게.
    const coords = agents
      .filter((a) => this.coordinatorIds.has(a.id))
      .sort((a, b) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) || byRecency(a, b));
    if (coords.length > 0) {
      if (!this.coordHead) {
        const label = document.createTextNode("");
        this.coordHead = { el: h("div", { class: "group-head coord-head" }, h("i"), label), label };
      }
      const heading = `${t("반장")} ${coords.length}`;
      if (this.coordHead.label.data !== heading) this.coordHead.label.data = heading;
      children.push(this.coordHead.el);
      for (const a of coords) {
        shown.add(a.id);
        children.push(this.row(a));
      }
    }
    for (const status of STATUS_ORDER) {
      const group = agents.filter((a) => a.status === status && !this.coordinatorIds.has(a.id)).sort(byRecency);
      if (group.length === 0) continue;
      let head = this.groupHeads.get(status);
      if (!head) {
        const label = document.createTextNode("");
        const el = h("div", { class: "group-head" }, h("i"), label);
        el.style.setProperty("--c", STATUS_VAR[status]);
        head = { el, label };
        this.groupHeads.set(status, head);
      }
      const heading = `${STATUS_LABEL[status]} ${group.length}`;
      if (head.label.data !== heading) head.label.data = heading;
      children.push(head.el);
      for (const a of group) {
        shown.add(a.id);
        children.push(this.row(a));
      }
    }
    this.rosterShown = shown;
    this.rosterOrder = [...shown];
    this.renderFilterMark(shown.size, all.length);
    // 스냅샷에서 실제로 사라진 에이전트만 폐기하고, 상태·검색 필터로 일시 숨겨진 행은 유지해 토글 시 타일 재생성을 막는다.
    const alive = new Set(all.map((a) => a.id));
    for (const [id, entry] of this.rows) {
      if (!alive.has(id)) {
        setLogoActive(entry.tile, false);
        this.rows.delete(id);
      } else if (!shown.has(id)) {
        // DOM 에서 빠진 동안 로고 띠가 activeStrips 에서 정리되므로 끄고, 필터 해제 시 다시 켜지도록 맞춘다.
        setLogoActive(entry.tile, false);
      }
    }
    if (children.length === 0) {
      // 처음 띄운 사람이 가장 먼저 보는 글이다 — 왜 비었고 무엇을 하면 되는지까지 적는다.
      const paragraphs =
        snap.agents.length > 0
          ? [t("조건에 맞는 에이전트가 없습니다.")]
          : !snap.herdr
            ? [t("herdr 에 붙지 못했습니다."), t("최근 30분 안에 움직인 에이전트 세션도 없습니다. herdr 를 띄우면 여기에 나타납니다."), ...(snap.herdrError ? [snap.herdrError[lang]] : [])]
            : snap.control
              ? [t("아직 에이전트가 없습니다."), t("집 짓기 (B) 로 폴더를 열고 에이전트를 들여 보세요."), t("herdr 에서 띄운 에이전트도 여기에 나타납니다.")]
              : [t("아직 에이전트가 없습니다."), t("herdr 에서 에이전트를 띄우면 여기에 나타납니다.")];
      const why = paragraphs.join("\n\n");
      let cta: HTMLButtonElement | null = null;
      if (all.length > 0) {
        cta = h("button", { class: "btn", type: "button" }, t("필터 모두 풀기"));
        cta.addEventListener("click", () => this.clearFilters());
      } else if (snap.herdr && snap.control) {
        cta = h("button", { class: "btn primary", type: "button" }, t("집 짓기"));
        cta.addEventListener("click", () => this.callbacks.onBuild?.());
      }
      children.push(h("div", { class: "empty" }, why, cta));
    }
    // 순서가 그대로면 DOM 을 건드리지 않는다 — 누르려던 행이 발밑에서 바뀌지 않게.
    const cur = this.list.childNodes;
    let same = cur.length === children.length;
    for (let i = 0; same && i < cur.length; i += 1) {
      const a = cur[i]!;
      const b = children[i]!;
      if (a !== b && !(a instanceof HTMLDivElement && a.isEqualNode(b))) same = false;
    }
    if (!same) this.list.replaceChildren(...children);
  }

  private row(a: AgentView): HTMLButtonElement {
    let entry = this.rows.get(a.id);
    if (!entry) {
      const el = h("button", { class: "row", type: "button" });
      el.dataset.look = tileLook(a);
      const tile = brandTile(a.vendor, 26, false, a);
      const title = h("span", { class: "title" });
      const age = h("span", { class: "age" });
      const sub = h("span", { class: "sub" });
      el.append(tile, title, age, sub);
      const id = a.id;
      el.addEventListener("click", () => this.callbacks.onSelect(id));
      // 손가락에는 올려놓기가 없다. 목록을 밀려고 댄 손가락이 그 주민의 이름표를 펴 하던 일이 월드에 비치지 않게 한다.
      el.addEventListener("pointerenter", (e) => e.pointerType !== "touch" && this.callbacks.onHover(id));
      el.addEventListener("pointerleave", (e) => e.pointerType !== "touch" && this.callbacks.onHover(null));
      entry = { el, tile, title, age, sub };
      this.rows.set(a.id, entry);
    }
    const row = entry.el;
    row.classList.toggle("selected", a.id === this.selectedId);
    row.classList.toggle("hovered", a.id === this.hoveredId);
    const isCoord = this.coordinatorIds.has(a.id);
    if (row.dataset.coord !== (isCoord ? "1" : "")) row.dataset.coord = isCoord ? "1" : "";
    if (entry.agent === a) {
      setLogoActive(entry.tile, a.status === "working");
      return row;
    }
    entry.agent = a;
    // 차림(Code Mode, 모델)은 첫 지시 뒤 로그에서 알게 되고 도중에 바뀌기도 한다 — 그때 타일을 바꿔 단다.
    const look = tileLook(a);
    if (row.dataset.look !== look) {
      row.dataset.look = look;
      const nextTile = brandTile(a.vendor, 26, false, a);
      entry.tile.replaceWith(nextTile);
      entry.tile = nextTile;
    }
    if (row.dataset.status !== a.status) row.dataset.status = a.status;
    setLogoActive(entry.tile, a.status === "working");
    if (entry.title.textContent !== a.title) entry.title.textContent = a.title;
    const ageText = statusAge(a);
    if (entry.age.textContent !== ageText) entry.age.textContent = ageText;
    const where = a.workspaceNumber ? `${a.workspaceNumber} · ${a.workspaceLabel}` : a.workspaceLabel;
    const doing = a.status === "working" || a.status === "blocked" ? bubbleText(a) : null;
    const subText = doing ? `${where} — ${doing}` : where;
    if (entry.sub.textContent !== subText) entry.sub.textContent = subText;
    const tip = `${a.title}\n${where}`;
    if (row.title !== tip) row.title = tip;
    return row;
  }

  /**
   * 알림은 지금 맨 위에 있는 화면의 머리줄 바로 아래에 뜬다(휴대폰의 상태 창에서는 그 머리 위에 겹친다). 아래쪽은 입력창(상태 창의 도크, 터미널의 입력 줄)과
   * 방금 온 글이 있는 자리라 덮지 않는다. 머리줄의 높이는 화면마다 달라(두 줄로 접히는 휴대폰 위 막대, 상태 창 머리,
   * 터미널 머리) 띄울 때 잰다. 데스크톱에서는 목록과 상태 창 사이, 월드 위에 둔다.
   */
  private placeToasts(): void {
    const vw = window.innerWidth;
    const shown = (el: Element | null): DOMRect | null => {
      const r = el?.getBoundingClientRect();
      return r && r.width > 0 && r.right > 0 && r.left < vw ? r : null;
    };
    // 휴대폰에서는 막대가 화면 아래에 있다 — 알림은 화면 맨 위에 띄운다.
    const bar = this.topbar.getBoundingClientRect();
    const barBelow = bar.top > window.innerHeight / 2;
    let top = (barBelow ? 0 : bar.bottom) + 8;
    let left = 0;
    let right = 0;
    let overHead = false;
    let atTop = barBelow;
    const term = shown(document.getElementById("term-overlay"));
    const detail = shown(this.detail);
    if (term) {
      top = document.querySelector("#term-overlay header")!.getBoundingClientRect().bottom + 8;
      left = term.left;
      right = vw - term.right;
      atTop = false;
    } else if (detail && detail.width >= vw - 1) {
      // 휴대폰: 상태 창이 화면 전체를 쓴다. 좌측 햄버거·뒤로 가기 단추와 우측 닫기 단추 사이 중앙에만 얹는다.
      const box = this.placeOnDetailHead(vw, detail);
      top = box.top;
      left = box.left;
      right = box.right;
      overHead = box.overHead;
      atTop = false;
    } else {
      const roster = shown(this.roster);
      const l = roster && roster.width < vw / 2 ? roster.right : 0;
      const r = detail ? vw - detail.left : 0;
      if (vw - l - r >= TOAST_ROOM_PX) {
        left = l;
        right = r;
      } else if (detail) {
        // 두 창 사이가 좁으면(좁은 데스크톱 창·가로로 끝까지 늘인 상태 창) 상태 창 머리의 좌우 단추 사이에 얹는다.
        const box = this.placeOnDetailHead(vw, detail);
        top = box.top;
        left = box.left;
        right = box.right;
        overHead = box.overHead;
        atTop = false;
      }
    }
    this.toasts.classList.toggle("over-head", overHead);
    this.toasts.classList.toggle("at-top", atTop);
    Object.assign(this.toasts.style, { top: `${Math.round(top)}px`, left: `${Math.round(left)}px`, right: `${Math.round(right)}px` });
  }

  private placeOnDetailHead(vw: number, detail: DOMRect): ToastPlacement {
    const headEl = this.detail.querySelector(".d-head")!;
    const head = headEl.getBoundingClientRect();
    const leftButtons = [...headEl.querySelectorAll<HTMLElement>(".btn.roster-open, .btn.detail-back")].map((el) => el.getBoundingClientRect());
    const rightEl = headEl.querySelector<HTMLElement>(".d-head-actions") ?? headEl.querySelector<HTMLElement>(".close");
    const rightActions = rightEl ? rightEl.getBoundingClientRect() : null;
    return detailHeaderToastBox(vw, detail, head, leftButtons, rightActions);
  }

  /** stay: 누르거나 밀어 닫을 때까지 둔다(그 알림에만 남은 것을 되찾는 길이 있을 때). */
  toast(title: string, text: string, color: string, onClick?: () => void, stay = false): void {
    const el = h("div", { class: "toast" }, h("b", {}, title), h("span", {}, text));
    el.style.setProperty("--c", color);
    el.addEventListener("click", () => {
      onClick?.();
      el.remove();
    });
    this.placeToasts();
    this.toasts.append(el);
    while (this.toasts.childElementCount > 4) this.toasts.firstElementChild?.remove();
    this.raiseToasts();
    swipeAway(el, stay ? Infinity : 7000);
  }

  /** 되돌릴 수 있는 일을 알린다 — 단추를 누르면 undo 를 부른다. */
  undoToast(title: string, text: string, undo: () => void): void {
    const btn = h("button", { type: "button" }, t("되돌리기"));
    const el = h("div", { class: "toast undo" }, h("b", {}, title), h("span", {}, text), btn);
    el.style.setProperty("--c", "var(--idle)");
    btn.addEventListener("click", () => {
      undo();
      el.remove();
    });
    this.placeToasts();
    this.toasts.append(el);
    while (this.toasts.childElementCount > 4) this.toasts.firstElementChild?.remove();
    this.raiseToasts();
    swipeAway(el, 6000);
  }

  /**
   * 알림 칸을 최상위 층(top layer)에 다시 올린다. 모달 창(플랜·리뷰 읽기)도 그 층에 뜨므로 z-index 로는 그 뒤에 깔린다 —
   * 그 층에서는 나중에 올린 것이 위라, 알림을 띄울 때마다 내렸다 올린다.
   */
  private raiseToasts(): void {
    if (this.toasts.matches(":popover-open")) this.toasts.hidePopover();
    this.toasts.showPopover();
  }
}

export { STATUS_VAR };
