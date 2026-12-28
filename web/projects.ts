// 로컬 멀티저장소·멀티하네스 프로젝트 커맨드 센터 모달.
//
// 성능·배터리 원칙:
// - dialog.dlg.plan-dlg 클래스를 써서 휴대폰에서 열릴 때 뒤의 3D 장면·터미널 미리보기·로고 박자(setSolo)를 완전히 정지한다.
// - 닫혀 있는 동안 sync() 는 즉시 반환해 CPU 를 쓰지 않는다.
// - 열려 있는 동안에도 개요 시그니처가 직전과 같으면 DOM 을 건드리지 않으며, 지침·메모리·빠른 지시 입력란은 스냅샷에 쓸려 가지 않게 분리한다.
// - INSTRUCTIONS.md·MEMORY.md 본문은 창을 열거나 프로젝트를 바꿀 때만 /api/projects/detail 로 온디맨드 조회한다.
import type { AgentStatus, AgentView, ModelCatalog, ProjectRepo, ProjectSummary, WorldSnapshot } from "../shared/types.ts";
import { ApiError, get, post, uploadFile } from "./api.ts";
import { brandFor, brandTile, shortModelLabel, tileLook } from "./brands.ts";
import { type DirCombo, dirCombo } from "./dir-combo.ts";
import { type ProjectDraftKind, ProjectDraftStore, type ProjectSpawnKind, type SpawnDraftFields, type StoredProjectDraft, hasSpawnContent, projectDraftKey, remainingAfterSubmit, splitProjectDraftKey } from "./draft.ts";
import { STATUS_VAR, fitCompose, growCompose, h, icon, prose, selectBox, setSelectOptions, store, stored, unobserveCompose } from "./dom.ts";
import { STATUS_LABEL, bubbleText, fileSize, inRepo, shortPath, statusAge } from "./format.ts";
import { t } from "./i18n.ts";
import { footHint } from "./line-notes.ts";

export interface ProjectsCallbacks {
  snapshot(): WorldSnapshot | undefined;
  selectAgent(id: string): void;
  openTerminal(paneId: string): void;
  openDiff(agent: AgentView): void;
  openPlan?(agent: AgentView): void;
  openArtifact?(agent: AgentView): void;
  openReply?(agent: AgentView): void;
  toast(title: string, text: string, color: string): void;
  onActiveProjectChange?(projectId: string | null): void;
}

interface ProjectDetailPayload {
  project: ProjectSummary;
  instructions: string;
  memory: string;
  instructionsPath: string;
  memoryPath: string;
  instructionsUpdatedAt?: number;
  memoryUpdatedAt?: number;
  ctlPath: string;
  mcpPath?: string;
  bunPath?: string;
}

interface PendingAttachment {
  file: File;
  name: string;
  size: number;
  image: boolean;
  url?: string;
}

const MAX_ATTACH_FILES = 8;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const IMAGE_MIME = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

interface KindInfo {
  kind: string;
  installed: boolean;
}

type TabKey = "overview" | "instructions" | "memory" | "settings";
type WorkerSubMode = null | "attach" | "spawn-worker";
type SubMode = WorkerSubMode | "spawn-coord";

const LAST_PROJECT_KEY = "agent-world.project-last";
const INSTRUCTIONS_MAX = 16_000;
const MEMORY_MAX = 32_000;
/** 초안을 적다 멈춘 뒤 localStorage 에 쓰기까지의 시간. */
const DRAFT_DEBOUNCE_MS = 400;
const touchFirst = typeof matchMedia !== "undefined" ? matchMedia("(pointer: coarse)") : { matches: false };

const WORKER_STATUS_RANK: Record<AgentStatus | "offline", number> = {
  blocked: 0,
  done: 1,
  working: 2,
  idle: 3,
  unknown: 4,
  offline: 5,
};

function repoDisplay(repo: ProjectRepo): string {
  if (repo.label) return repo.label;
  const parts = repo.path.replace(/\/+$/, "").split("/");
  return parts.at(-1) || repo.path;
}

/** 열려 있는 폴더 칩에 표시할 짧은 이름. 같은 끝 이름이 여럿이면 부모 폴더를 함께 붙인다. */
function shortRepoChip(dir: string, allDirs: readonly string[]): string {
  const parts = dir.replace(/\/+$/, "").split("/").filter(Boolean);
  const base = parts.at(-1) || shortPath(dir);
  const dup = allDirs.some((other) => other !== dir && other.replace(/\/+$/, "").split("/").at(-1) === base);
  return dup && parts.length >= 2 ? `${parts.at(-2)}/${base}` : base;
}

/** 현재 스냅샷의 워크스페이스·pane 에서 추천할 로컬 저장소 폴더 목록을 뽑는다. */
function suggestedFolders(snap: WorldSnapshot | undefined): string[] {
  if (!snap) return [];
  const seen = new Set<string>();
  for (const ws of snap.workspaces) {
    const p = ws.worktree?.repoRoot ?? ws.worktree?.path;
    if (p && !p.includes("/.herdr/worktrees/")) seen.add(p);
  }
  for (const pane of snap.panes) {
    if (pane.cwd && !pane.cwd.includes("/.herdr/worktrees/")) seen.add(pane.cwd);
  }
  return [...seen].sort().slice(0, 16);
}

/** 긴 응답 전체를 정규식으로 복사하지 않고 공백 정규화된 앞 limit 글자만 추출한다(`text.replace(/\s+/g, " ").trim().slice(0, limit)`와 동치). */
export function compactExcerpt(text: string, limit: number): string {
  let out = "";
  let pendingSpace = false;
  for (let i = 0; i < text.length && out.length < limit; i += 1) {
    const code = text.charCodeAt(i);
    const ws = code <= 32 ? code === 32 || (code >= 9 && code <= 13) : /\s/.test(text[i]!);
    if (ws) {
      if (out.length > 0) pendingSpace = true;
    } else {
      if (pendingSpace) {
        out += " ";
        pendingSpace = false;
        if (out.length >= limit) break;
      }
      out += text[i]!;
    }
  }
  return out;
}

/** 프로젝트에 속한 에이전트 중 확인이 필요한(blocked·done) 수를 센다. */
export function projectAttentionCount(project: ProjectSummary, agents: readonly AgentView[]): number {
  const memberSet = new Set(project.members.map((m) => m.paneId));
  let count = 0;
  for (let i = 0; i < agents.length; i += 1) {
    const a = agents[i]!;
    if (a.id !== project.coordinatorPaneId && !memberSet.has(a.id)) continue;
    if (a.status === "blocked" || a.status === "done") count += 1;
  }
  return count;
}

export type ReportState = "off" | "no-lead" | "offline" | "blocked" | "on" | "quiet";

/**
 * 자동 보고가 지금 실제로 도는지. 조건은 서버의 ProjectReporter.flush(보고)와 suppressedWorkerDone(완료 알림 억제)에 맞춘다 —
 * 설정이 켜져 있어도 반장이 없거나, 꺼져 있거나, 답을 기다리면 보고도 억제도 멈춘다.
 */
export function reportState(project: ProjectSummary, coord: AgentView | undefined): ReportState {
  if (!project.autoReport) return "off";
  if (!project.coordinatorPaneId) return "no-lead";
  if (!coord?.paneId) return "offline";
  if (coord.status === "blocked") return "blocked";
  return project.quietWorkerPush !== false ? "quiet" : "on";
}

function reportLabel(state: ReportState): string {
  switch (state) {
    case "off":
      return t("자동 보고 꺼짐");
    case "no-lead":
      return t("자동 보고 대기 (반장 없음)");
    case "offline":
      return t("자동 보고 대기 (반장 오프라인)");
    case "blocked":
      return t("자동 보고 대기 (반장 확인 대기)");
    case "on":
      return t("자동 보고 활성");
    case "quiet":
      return t("자동 보고·알림 억제 활성");
  }
}

/** 자동 보고와 그에 딸린 알림 억제 체크. 자동 보고를 끄면 억제는 고른 값을 둔 채 잠근다. */
function reportChecks(auto: boolean, quiet: boolean, control: boolean): { autoCheck: HTMLInputElement; quietCheck: HTMLInputElement; rows: HTMLElement[] } {
  const autoCheck = h("input", { type: "checkbox" });
  autoCheck.checked = auto;
  autoCheck.disabled = !control;
  const quietCheck = h("input", { type: "checkbox" });
  quietCheck.checked = quiet;
  const sync = () => {
    quietCheck.disabled = !control || !autoCheck.checked;
  };
  autoCheck.addEventListener("change", sync);
  sync();
  return {
    autoCheck,
    quietCheck,
    rows: [
      h("label", { class: "check" }, autoCheck, h("span", {}, t("주민이 완료되거나 확인 필요로 바뀌면 반장에게 자동 보고"))),
      h(
        "label",
        { class: "check sub proj-quiet" },
        quietCheck,
        h(
          "span",
          {},
          t("반장이 온라인이면 마을 주민의 일반 완료 푸시 알림 억제 (폰·워치 배터리 절약)"),
          h("small", {}, t("자동 보고가 켜져 있어야 동작합니다.")),
        ),
      ),
    ],
  };
}

/**
 * 부모의 자식 목록을 desired 순서에 맞춘다.
 * 이미 들어 있는 노드는 제거·재삽입하지 않아 입력창 초점·커서·펼친 응답 스크롤 위치를 유지한다.
 */
function syncChildren(parent: HTMLElement, desired: readonly HTMLElement[]): void {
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

/**
 * 고르기 칸의 항목을 제자리에서 맞춘다. 글자만 바뀌면 그 글자만 고치고, 항목이 드나들 때도 고른 값을 지킨다 —
 * 스냅샷이 올 때마다 새로 채우면 펼쳐 둔 목록이 닫히고 고른 것이 처음으로 돌아간다.
 */
function liveOptions(sel: HTMLSelectElement): (items: ReadonlyArray<readonly [value: string, label: string]>) => void {
  let opts = new Map<string, { el: HTMLOptionElement; label: string }>();
  let order = "";
  return (items) => {
    const picked = sel.value;
    const next = new Map<string, { el: HTMLOptionElement; label: string }>();
    for (const [value, label] of items) {
      const cur = opts.get(value) ?? { el: h("option", { value }, label), label };
      if (cur.label !== label) {
        cur.el.textContent = label;
        cur.label = label;
        // 접힌 칸에 비치는 글은 고를 때 떠 둔 사본이라 따로 고친다.
        const shown = value === picked ? sel.querySelector("selectedcontent") : null;
        if (shown) shown.textContent = label;
      }
      next.set(value, cur);
    }
    opts = next;
    const nextOrder = [...next.keys()].join("\0");
    if (nextOrder === order) return;
    order = nextOrder;
    setSelectOptions(sel, ...[...next.values()].map((o) => o.el));
    if (picked && next.has(picked)) sel.value = picked;
  };
}

/** Enter 를 폼 제출 대신 '추가'로 쓴다. */
function enterAdds(input: HTMLInputElement, add: HTMLButtonElement): void {
  input.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.isComposing) return;
    e.preventDefault();
    add.click();
  });
}

/** 어느 마을의 문서가 언제 바뀌었는지. */
function docsSigOf(project: ProjectSummary): string {
  return `${project.id}\0${project.instructionsUpdatedAt ?? 0}\0${project.memoryUpdatedAt ?? 0}`;
}

/**
 * 주민을 닫으면서 함께 철거할 수 있는 별채. 워크트리 스페이스이고 다른 에이전트가 살지 않을 때만이다 —
 * 스페이스를 닫으면 그 안의 것이 모두 꺼진다. terminals 는 함께 닫히는 나머지 터미널의 수.
 */
export function removableAnnex(agent: AgentView, snap: WorldSnapshot): { workspaceId: string; terminals: number } | undefined {
  const ws = snap.workspaces.find((w) => w.id === agent.workspaceId);
  if (!agent.paneId || !ws?.managed || !ws.worktree?.linked) return undefined;
  if (snap.agents.some((a) => a.workspaceId === ws.id && a.id !== agent.id)) return undefined;
  return { workspaceId: ws.id, terminals: snap.panes.filter((p) => p.workspaceId === ws.id && p.id !== agent.paneId).length };
}

type DocKind = "instructions" | "memory";

/** 저장하지 않은 글과, 그 글을 쓰기 시작할 때 서버에 있던 본문. 본문이 그 뒤 달라졌으면 충돌이다. */
interface DocDraft {
  text: string;
  base: string;
}

/** 열어 둔 주민 관리 패널. 줄의 나머지가 바뀌어도 이 DOM 은 그대로 둔다. */
interface MemberEdit {
  paneId: string;
  el: HTMLElement;
  update(member: ProjectSummary["members"][number], agent: AgentView | undefined, others: readonly ProjectSummary[], snap: WorldSnapshot): void;
}

interface WorkerRow {
  sig: string;
  el: HTMLElement;
  head: HTMLElement;
  tile: Element;
  tileKey: string;
  titleEl: HTMLElement;
  roleEl: HTMLElement;
  statusEl: HTMLElement;
  statusColor: string;
  subEl: HTMLElement;
  doingEl: HTMLElement;
  btns: HTMLElement;
  btnSig: string;
  managing: boolean;
  editEl: HTMLElement | undefined;
}

interface CoordInfoSlots {
  coordId: string;
  head: HTMLElement;
  tile: Element;
  tileKey: string;
  nameEl: HTMLElement;
  statusEl: HTMLElement;
  statusColor: string;
  subEl: HTMLElement;
  previewEl: HTMLElement;
  replyBarEl: HTMLElement;
  toggleBtn: HTMLButtonElement;
  bigBtn: HTMLButtonElement | null;
}

export class ProjectsModal {
  private dlg: HTMLDialogElement | undefined;
  private selectedProjectId: string | null = stored(LAST_PROJECT_KEY);
  private tab: TabKey = "overview";
  private creating = false;
  /** 반장 칸의 띄우기 폼과 주민 칸의 폼은 따로 열리고 닫힌다 — 한쪽을 여닫아도 다른 쪽에 적던 것이 남는다. */
  private coordSpawnOpen = false;
  private workerSubMode: WorkerSubMode = null;
  private editingMemberPane: string | null = null;
  private memoryPreview = true;
  private detailCache = new Map<string, ProjectDetailPayload>();
  /** 생성 직후 SSE 패치가 도착하기 전에도 즉시 개요 탭을 그리기 위한 직전 응답 캐시. */
  private pendingProject: ProjectSummary | undefined;
  private readonly detailLoads = new Map<string, Promise<ProjectDetailPayload | undefined>>();
  /** 저장할 때마다 오른다. 저장 전에 떠난 조회의 답이 저장한 본문을 되돌리지 않게 한다. */
  private docsEpoch = 0;
  /** 문서 탭에서 마지막으로 본 문서 시각. 달라진 틱에만 본문을 다시 읽는다. */
  private docsSig = "";
  /** 상세 응답을 지금 탭에 제자리로 반영한다(폼·글 칸은 새로 만들지 않는다). */
  private detailRefresh: (() => void) | undefined;
  private busy = false;
  private kinds: KindInfo[] | undefined;
  private readonly catalogs = new Map<string, Promise<ModelCatalog | null>>();

  // DOM 앵커(열려 있는 동안만 유지)
  private headTitle: HTMLElement | undefined;
  private projectSelect: HTMLSelectElement | undefined;
  private newBtn: HTMLButtonElement | undefined;
  private tabBar: HTMLElement | undefined;
  private contentEl: HTMLElement | undefined;
  private overviewLiveEl: HTMLElement | undefined;
  private metaSlot: HTMLElement | undefined;
  private coordSlot: HTMLElement | undefined;
  private workersSlot: HTMLElement | undefined;
  private metaSig = "";
  private coordHeadSig = "";
  private coordHeadEl: HTMLElement | undefined;
  private coordInfoSig = "";
  private coordAlertSig = "";
  private coordAlertEl: HTMLElement | undefined;
  private coordInfoEl: HTMLElement | undefined;
  private coordSlots: CoordInfoSlots | undefined;
  private coordOfflineEl: HTMLElement | undefined;
  private coordPromoteEl: HTMLElement | undefined;
  private coordProseCache: { key: string; el: HTMLElement } | undefined;
  private readonly workerDoingCache = new WeakMap<AgentView, string>();
  private coordFilesSig = "";
  private coordFilesEl: HTMLElement | undefined;
  private composeKey = "";
  private coordComposeEl: HTMLElement | undefined;
  private coordSubFormSig = "";
  private coordSubFormEl: HTMLElement | undefined;
  private workerSubFormSig = "";
  private workerSubFormEl: HTMLElement | undefined;
  private attachUpdate: ((candidates: readonly AgentView[]) => void) | undefined;
  private promoteUpdate: ((candidates: readonly AgentView[]) => void) | undefined;
  private memberEdit: MemberEdit | undefined;
  private workersHeadSig = "";
  private workersHeadEl: HTMLElement | undefined;
  private workersListEl: HTMLElement | undefined;
  private workersEmptyEl: HTMLElement | undefined;
  private workerRows = new Map<string, WorkerRow>();
  private workerOrder: string[] = [];
  private composePaneId: string | undefined;
  private composeInput: HTMLTextAreaElement | undefined;
  private composeSendBtn: HTMLButtonElement | undefined;
  private composeSending = false;
  /** 반장이 답을 기다리는 동안 글 칸 위에 두는 안내. */
  private composeHoldEl: HTMLElement | undefined;
  private coordReplyExpanded = false;
  private pendingFiles: PendingAttachment[] = [];
  private activeCombos: DirCombo[] = [];
  private docsDraft = new Map<string, { instructions?: DocDraft; memory?: DocDraft }>();
  /** 마을마다 반장에게 적다 만 지시. */
  private readonly composeDrafts = new Map<string, string>();
  /** 띄우기 폼에 적다 만 것(projectDraftKey 로 찾는다). */
  private readonly spawnDrafts = new Map<string, { text: string; spawn: SpawnDraftFields }>();
  /** 띄우는 중인 폼(projectDraftKey). 두 폼은 서로를 막지 않는다. */
  private readonly spawning = new Set<string>();
  private readonly draftStore = new ProjectDraftStore();
  private draftsLoaded = false;
  /** 아직 localStorage 에 쓰지 않은 초안의 열쇠와 마지막으로 고친 시각. */
  private readonly dirtyDrafts = new Map<string, number>();
  private draftTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly onPageHide = () => this.flushDrafts();
  private readonly onVisChange = () => {
    if (document.visibilityState === "hidden") this.flushDrafts();
  };

  constructor(private readonly deps: ProjectsCallbacks) {}

  get isOpen(): boolean {
    return this.dlg !== undefined && this.dlg.open;
  }

  private clearCombos(): void {
    for (const c of this.activeCombos) c.detach();
    this.activeCombos = [];
  }

  private resetOverviewCaches(): void {
    this.overviewLiveEl = undefined;
    this.metaSlot = undefined;
    this.coordSlot = undefined;
    this.workersSlot = undefined;
    this.metaSig = "";
    this.coordHeadSig = "";
    this.coordHeadEl = undefined;
    this.coordInfoSig = "";
    this.coordAlertSig = "";
    this.coordAlertEl = undefined;
    this.coordInfoEl = undefined;
    this.coordSlots = undefined;
    this.coordOfflineEl = undefined;
    this.coordPromoteEl = undefined;
    this.coordProseCache = undefined;
    this.coordFilesSig = "";
    this.coordFilesEl = undefined;
    this.composeKey = "";
    this.coordComposeEl = undefined;
    this.coordSubFormSig = "";
    this.coordSubFormEl = undefined;
    this.workerSubFormSig = "";
    this.workerSubFormEl = undefined;
    this.attachUpdate = undefined;
    this.promoteUpdate = undefined;
    this.memberEdit = undefined;
    this.workersHeadSig = "";
    this.workersHeadEl = undefined;
    this.workersListEl = undefined;
    this.workersEmptyEl = undefined;
    this.workerRows.clear();
    this.workerOrder = [];
    unobserveCompose(this.composeInput);
    this.composeInput = undefined;
    this.composeSendBtn = undefined;
    this.composeHoldEl = undefined;
    this.composePaneId = undefined;
  }

  // ── 초안 보관 ─────────────────────────────────────────────────────────────────────────────────

  /** 지난번에 적다 만 것을 처음 열 때 한 번 되살린다. */
  private loadDraftsOnce(): void {
    if (this.draftsLoaded) return;
    this.draftsLoaded = true;
    for (const [key, saved] of this.draftStore.loadAll()) {
      const parts = splitProjectDraftKey(key);
      if (!parts) continue;
      const { projectId, kind } = parts;
      if (kind === "compose") this.composeDrafts.set(projectId, saved.text);
      else if (kind === "spawn-coord" || kind === "spawn-worker") this.spawnDrafts.set(key, { text: saved.text, spawn: saved.spawn ?? {} });
      else if (saved.base !== undefined) this.docsDraft.set(projectId, { ...this.docsDraft.get(projectId), [kind]: { text: saved.text, base: saved.base } });
    }
  }

  /** 초안 하나가 바뀌었다. 적는 중에는 멎은 뒤에 쓰고, 지운 것(now)은 되살아나지 않게 곧바로 쓴다. */
  private markDraft(projectId: string, kind: ProjectDraftKind, now: boolean): void {
    this.dirtyDrafts.set(projectDraftKey(projectId, kind), Date.now());
    if (now) {
      this.flushDrafts();
      return;
    }
    if (this.draftTimer === undefined) {
      // 쓸 것이 남아 있는 동안만 듣는다.
      window.addEventListener?.("pagehide", this.onPageHide);
      document.addEventListener?.("visibilitychange", this.onVisChange);
    }
    clearTimeout(this.draftTimer);
    this.draftTimer = setTimeout(() => this.flushDrafts(), DRAFT_DEBOUNCE_MS);
  }

  private flushDrafts(): void {
    if (this.draftTimer !== undefined) {
      clearTimeout(this.draftTimer);
      this.draftTimer = undefined;
      window.removeEventListener?.("pagehide", this.onPageHide);
      document.removeEventListener?.("visibilitychange", this.onVisChange);
    }
    if (this.dirtyDrafts.size === 0) return;
    const changes = new Map<string, StoredProjectDraft | undefined>();
    for (const [key, at] of this.dirtyDrafts) {
      const { projectId, kind } = splitProjectDraftKey(key)!;
      if (kind === "compose") {
        const text = this.composeDrafts.get(projectId);
        changes.set(key, text === undefined ? undefined : { text, at });
      } else if (kind === "spawn-coord" || kind === "spawn-worker") {
        const draft = this.spawnDrafts.get(key);
        changes.set(key, draft && { ...draft, at });
      } else {
        const draft = this.docsDraft.get(projectId)?.[kind];
        changes.set(key, draft && { ...draft, at });
      }
    }
    this.dirtyDrafts.clear();
    this.draftStore.update(changes);
  }

  private setComposeDraft(projectId: string, text: string): void {
    const had = this.composeDrafts.has(projectId);
    if (text.trim()) this.composeDrafts.set(projectId, text);
    else if (had) this.composeDrafts.delete(projectId);
    else return;
    this.markDraft(projectId, "compose", !text.trim());
  }

  /** 띄우기 폼의 초안. 손으로 적은 것이 하나도 없으면 지운다. */
  private setSpawnDraft(projectId: string, kind: ProjectSpawnKind, text: string, spawn: SpawnDraftFields): void {
    const key = projectDraftKey(projectId, kind);
    const keep = hasSpawnContent(text, spawn);
    if (keep) this.spawnDrafts.set(key, { text, spawn });
    else if (!this.spawnDrafts.delete(key)) return;
    this.markDraft(projectId, kind, !keep);
  }

  /** 없앤 마을의 초안을 모두 지운다. */
  private dropDrafts(projectId: string): void {
    this.setComposeDraft(projectId, "");
    this.setSpawnDraft(projectId, "spawn-coord", "", {});
    this.setSpawnDraft(projectId, "spawn-worker", "", {});
    this.setDraft(projectId, "instructions", undefined);
    this.setDraft(projectId, "memory", undefined);
  }

  /** 아래 폼들을 접는다. 띄우기 폼에 적던 것은 초안에 남아 다시 열면 나온다. */
  private closeSubForms(): void {
    this.coordSpawnOpen = false;
    this.workerSubMode = null;
  }

  /** 제출을 마친 폼만 접는다. 기다리는 사이 다른 마을로 옮겼거나 다른 폼을 열었으면 그것은 그대로 둔다. */
  private finishSubForm(projectId: string, mode: Exclude<SubMode, null>): void {
    if (this.currentProject()?.id === projectId) {
      if (mode === "spawn-coord") this.coordSpawnOpen = false;
      else if (this.workerSubMode === mode) this.workerSubMode = null;
    }
    this.refreshOverview();
  }

  private refreshOverview(): void {
    const snap = this.deps.snapshot();
    const project = this.currentProject(snap);
    if (snap && project && this.overviewLiveEl) this.renderOverviewLive(project, snap);
  }

  private clearPendingFiles(): void {
    for (const f of this.pendingFiles) if (f.url) URL.revokeObjectURL(f.url);
    this.pendingFiles = [];
  }

  private addPendingFiles(list: Iterable<File>): boolean {
    let added = false;
    for (const file of list) {
      if (this.pendingFiles.length >= MAX_ATTACH_FILES) {
        this.deps.toast(t("파일 첨부 한도"), t("한 번에 최대 {n}개까지 붙일 수 있습니다.", { n: MAX_ATTACH_FILES }), "var(--working)");
        break;
      }
      const image = IMAGE_MIME.has(file.type);
      const limit = image ? MAX_IMAGE_BYTES : MAX_FILE_BYTES;
      if (file.size === 0 || file.size > limit) {
        this.deps.toast(t("파일을 붙이지 못했습니다"), `${file.name} (${fileSize(file.size)})`, "var(--blocked)");
        continue;
      }
      this.pendingFiles.push({
        file,
        name: file.name || (image ? "image.png" : "file"),
        size: file.size,
        image,
        ...(image ? { url: URL.createObjectURL(file) } : {}),
      });
      added = true;
    }
    return added;
  }

  open(projectId?: string, opts?: { subMode?: SubMode }): void {
    this.loadDraftsOnce();
    const snap = this.deps.snapshot();
    const projects = snap?.projects ?? [];
    if (projectId && projects.some((p) => p.id === projectId)) {
      this.selectedProjectId = projectId;
      store(LAST_PROJECT_KEY, projectId);
    } else if (!this.selectedProjectId || !projects.some((p) => p.id === this.selectedProjectId)) {
      this.selectedProjectId = projects[0]?.id ?? null;
    }
    this.creating = projects.length === 0;
    this.tab = "overview";
    const subMode = opts?.subMode ?? null;
    this.coordSpawnOpen = subMode === "spawn-coord";
    this.workerSubMode = subMode === "spawn-coord" ? null : subMode;
    this.editingMemberPane = null;
    this.coordReplyExpanded = false;
    this.clearPendingFiles();

    if (this.dlg) {
      this.renderAll();
      if (!this.dlg.open) {
        this.dlg.showModal();
        this.dlg.focus({ preventScroll: true });
      }
      void this.ensureDetail(false);
      return;
    }

    const select = selectBox({ class: "proj-select", "aria-label": t("마을 선택") });
    select.addEventListener("change", () => {
      this.selectedProjectId = select.value || null;
      if (this.selectedProjectId) store(LAST_PROJECT_KEY, this.selectedProjectId);
      this.creating = false;
      this.closeSubForms();
      this.editingMemberPane = null;
      // 읽기를 먼저 떠나보내야 문서 탭이 '불러오는 중'으로 그려진다.
      void this.ensureDetail(false);
      this.renderAll();
    });

    const newBtn = h("button", { class: "btn proj-new-btn", type: "button", title: t("새 마을 만들기") }, icon("plus"), h("span", {}, t("새 마을")));
    newBtn.addEventListener("click", () => {
      this.creating = !this.creating || (this.deps.snapshot()?.projects?.length ?? 0) === 0;
      this.closeSubForms();
      this.editingMemberPane = null;
      this.renderAll();
    });

    const closeBtn = h("button", { class: "btn icon", type: "button", title: t("닫기"), "aria-label": t("닫기") }, icon("close"));
    closeBtn.addEventListener("click", () => this.close());

    const headTitle = h("b", {}, t("마을"));
    const head = h(
      "header",
      { class: "proj-head" },
      icon("compass"),
      h("div", { class: "proj-head-main" }, headTitle, select),
      newBtn,
      closeBtn,
    );

    const tabBar = h("nav", { class: "proj-tabs", role: "tablist", "aria-label": t("마을 화면") });
    const contentEl = h("div", { class: "proj-body" });

    // plan-dlg 클래스를 함께 달아 휴대폰에서 뒤의 3D 장면·로고 박자·터미널 미리보기를 멈춘다(dev/perf/lint.ts).
    const dlg = h("dialog", { class: "dlg plan-dlg proj-dlg", tabindex: "-1" }, head, tabBar, contentEl);
    dlg.addEventListener("click", (e) => {
      if (e.target === dlg) this.close();
    });
    dlg.addEventListener("close", () => {
      this.flushDrafts();
      this.clearCombos();
      this.resetOverviewCaches();
      this.detailRefresh = undefined;
      dlg.remove();
      this.clearPendingFiles();
      this.coordReplyExpanded = false;
      this.dlg = undefined;
      this.headTitle = undefined;
      this.projectSelect = undefined;
      this.newBtn = undefined;
      this.tabBar = undefined;
      this.contentEl = undefined;
    });

    this.dlg = dlg;
    this.headTitle = headTitle;
    this.projectSelect = select;
    this.newBtn = newBtn;
    this.tabBar = tabBar;
    this.contentEl = contentEl;
    document.body.append(dlg);
    this.renderAll();
    dlg.showModal();
    // 모달을 열 때 첫 번째 콤보박스(<select>)에 브라우저 기본 포커스 테두리가 자동으로 잡히지 않도록 대화상자에 포커스를 둔다.
    dlg.focus({ preventScroll: true });
    void this.ensureDetail(false);
  }

  close(): void {
    this.dlg?.close();
  }

  /** 스냅샷 갱신 시 호출된다. 닫혀 있으면 즉시 반환해 CPU 를 전혀 쓰지 않는다. */
  sync(snapshot: WorldSnapshot): void {
    if (!this.isOpen) return;
    const projects = snapshot.projects ?? [];
    if (this.pendingProject && projects.some((p) => p.id === this.pendingProject!.id)) {
      this.pendingProject = undefined;
    }
    if (!this.creating && this.selectedProjectId && !projects.some((p) => p.id === this.selectedProjectId) && this.pendingProject?.id !== this.selectedProjectId) {
      this.selectedProjectId = projects[0]?.id ?? null;
      this.creating = projects.length === 0;
      this.closeSubForms();
      this.editingMemberPane = null;
      this.renderAll();
      return;
    }
    this.syncSelect(projects);
    if (this.creating || this.tab === "settings") return;
    const project = this.currentProject(snapshot);
    if (!project) return;
    if (this.tab !== "overview") {
      const sig = docsSigOf(project);
      if (sig === this.docsSig) return;
      this.docsSig = sig;
      void this.ensureDetail(true);
      return;
    }
    if (!this.overviewLiveEl) {
      this.renderAll();
      return;
    }
    this.renderOverviewLive(project, snapshot);
  }

  private currentProject(snap = this.deps.snapshot()): ProjectSummary | undefined {
    const projects = snap?.projects ?? [];
    if (!this.selectedProjectId) return projects[0] ?? this.pendingProject;
    const found = projects.find((p) => p.id === this.selectedProjectId);
    if (found) return found;
    if (this.pendingProject?.id === this.selectedProjectId) return this.pendingProject;
    return projects[0];
  }

  private canControl(): boolean {
    const snap = this.deps.snapshot();
    return Boolean(snap?.control && snap.herdr);
  }

  private async ensureDetail(force: boolean): Promise<ProjectDetailPayload | undefined> {
    const project = this.currentProject();
    if (!project) return undefined;
    const cached = this.detailCache.get(project.id);
    if (
      !force &&
      cached &&
      cached.instructionsUpdatedAt === project.instructionsUpdatedAt &&
      cached.memoryUpdatedAt === project.memoryUpdatedAt
    ) {
      return cached;
    }
    const running = this.detailLoads.get(project.id);
    if (running) {
      if (!force) return running;
      // 떠나 있는 조회는 방금 바뀐 본문을 못 봤을 수 있다. 끝난 뒤 다시 읽는다.
      await running;
    }
    const load = this.loadDetail(project.id);
    this.detailLoads.set(project.id, load);
    try {
      return await load;
    } finally {
      if (this.detailLoads.get(project.id) === load) this.detailLoads.delete(project.id);
      this.refreshDetail(project.id);
    }
  }

  private async loadDetail(id: string): Promise<ProjectDetailPayload | undefined> {
    const epoch = this.docsEpoch;
    try {
      const detail = await get<ProjectDetailPayload>(`/api/projects/detail?id=${encodeURIComponent(id)}`);
      if (epoch === this.docsEpoch) this.detailCache.set(id, detail);
    } catch (e) {
      this.deps.toast(t("마을 문서를 읽지 못했습니다"), (e as Error).message, "var(--blocked)");
    }
    return this.detailCache.get(id);
  }

  private refreshDetail(id: string): void {
    if (this.isOpen && this.currentProject()?.id === id) this.detailRefresh?.();
  }

  private async loadKinds(): Promise<KindInfo[]> {
    this.kinds ??= (await get<{ kinds: KindInfo[] }>("/api/kinds").catch(() => ({ kinds: [] }))).kinds;
    return this.kinds;
  }

  private catalog(kind: string): Promise<ModelCatalog | null> {
    let got = this.catalogs.get(kind);
    if (!got) {
      got = get<ModelCatalog>(`/api/models?kind=${encodeURIComponent(kind)}`).catch(() => null);
      this.catalogs.set(kind, got);
      void got.then((c) => {
        if (!c || c.models.length === 0) this.catalogs.delete(kind);
      });
    }
    return got;
  }

  private syncSelect(projects: readonly ProjectSummary[]): void {
    const sel = this.projectSelect;
    // 마을이 2개 이상일 때만 전환용 콤보박스를 보인다. 1개뿐이면 헤더 제목으로 깔끔하게 표시한다.
    const showSelect = !this.creating && projects.length > 1;
    if (sel) {
      sel.hidden = !showSelect;
      const sig = projects.map((p) => `${p.id}:${p.name}`).join("\n");
      if (sel.dataset.sig !== sig) {
        sel.dataset.sig = sig;
        setSelectOptions(
          sel,
          ...projects.map((p) => h("option", { value: p.id }, p.name)),
        );
      }
      if (this.selectedProjectId && sel.value !== this.selectedProjectId) {
        sel.value = this.selectedProjectId;
      }
    }
    if (this.headTitle) {
      this.headTitle.hidden = showSelect;
      if (!showSelect) {
        const solo = !this.creating && projects.length === 1 ? projects[0]! : undefined;
        const label = solo ? solo.name : t("마을");
        if (this.headTitle.textContent !== label) this.headTitle.textContent = label;
      }
    }
    if (this.newBtn) this.newBtn.hidden = this.creating || !this.canControl();
  }

  private renderAll(): void {
    const snap = this.deps.snapshot();
    const projects = snap?.projects ?? [];
    this.syncSelect(projects);
    this.renderTabs();
    this.renderBody();
  }

  private renderTabs(): void {
    const bar = this.tabBar;
    if (!bar) return;
    if (this.creating || !this.currentProject()) {
      bar.hidden = true;
      return;
    }
    bar.hidden = false;
    const tabs: Array<{ key: TabKey; label: string }> = [
      { key: "overview", label: t("개요 · 반장") },
      { key: "instructions", label: t("규칙") },
      { key: "memory", label: t("수첩") },
      { key: "settings", label: t("설정") },
    ];
    bar.replaceChildren(
      ...tabs.map((item) => {
        const btn = h(
          "button",
          {
            class: "proj-tab",
            type: "button",
            role: "tab",
            "aria-selected": String(this.tab === item.key),
          },
          item.label,
        );
        btn.addEventListener("click", () => {
          if (this.tab === item.key) return;
          this.tab = item.key;
          this.closeSubForms();
          this.editingMemberPane = null;
          if (item.key !== "overview") void this.ensureDetail(false);
          this.renderTabs();
          this.renderBody();
        });
        return btn;
      }),
    );
  }

  private renderBody(): void {
    const body = this.contentEl;
    if (!body) return;
    this.clearCombos();
    this.resetOverviewCaches();
    this.detailRefresh = undefined;

    const snap = this.deps.snapshot();
    if (this.creating || !this.currentProject(snap)) {
      body.replaceChildren(this.buildCreateView(snap));
      return;
    }
    const project = this.currentProject(snap)!;
    this.docsSig = docsSigOf(project);
    switch (this.tab) {
      case "overview": {
        const metaSlot = h("div", { class: "proj-meta" });
        const coordSlot = h("section", { class: "proj-card proj-coord" });
        const workersSlot = h("section", { class: "proj-card proj-workers" });
        const live = h("div", { class: "proj-live" }, metaSlot, coordSlot, workersSlot);
        this.overviewLiveEl = live;
        this.metaSlot = metaSlot;
        this.coordSlot = coordSlot;
        this.workersSlot = workersSlot;
        body.replaceChildren(live);
        if (snap) this.renderOverviewLive(project, snap);
        break;
      }
      case "instructions":
        body.replaceChildren(this.buildDocEditor(project, "instructions"));
        break;
      case "memory":
        body.replaceChildren(this.buildDocEditor(project, "memory"));
        break;
      case "settings":
        body.replaceChildren(this.buildSettingsView(project, snap));
        break;
    }
  }

  // ── 새 프로젝트 만들기 ────────────────────────────────────────────────────────────────────────

  private buildCreateView(snap: WorldSnapshot | undefined): HTMLElement {
    const nameInput = h("input", { type: "text", required: "", maxlength: "80", placeholder: t("예: 결제 API + 어드민 개편") });
    const descInput = h("input", { type: "text", maxlength: "300", placeholder: t("마을 목표나 범위 한 줄 요약 (선택)") });
    const { autoCheck, quietCheck, rows: reportRows } = reportChecks(true, true, true);
    const insInput = h("textarea", {
      rows: "5",
      maxlength: String(INSTRUCTIONS_MAX),
      placeholder: t("반장과 모든 주민이 공통으로 지켜야 할 아키텍처·규칙·협업 원칙을 적어 두세요 (선택)"),
    });

    const repoRows: Array<{ path: string; label: string; defaultBase: string }> = [];
    const repoListEl = h("div", { class: "proj-repo-list" });
    const repoCombo = dirCombo({ required: false, placeholder: "~/dev/…" });
    if (this.dlg) {
      repoCombo.attach(this.dlg);
      this.activeCombos.push(repoCombo);
    }
    const repoPathInput = repoCombo.input;
    const repoLabelInput = h("input", { type: "text", class: "proj-alias-in", maxlength: "40", placeholder: t("별칭 (선택, 예: backend)") });
    const addRepoBtn = h("button", { class: "btn", type: "button" }, icon("plus"), h("span", {}, t("추가")));
    const chipBtns = new Map<string, HTMLButtonElement>();

    const syncChipStates = () => {
      for (const [dir, btn] of chipBtns) {
        btn.setAttribute("aria-pressed", String(repoRows.some((r) => r.path === dir)));
      }
    };

    const renderRepoRows = () => {
      syncChipStates();
      if (repoRows.length === 0) {
        repoListEl.replaceChildren(h("p", { class: "proj-hint" }, t("묶인 집이 아직 없습니다. 아래에서 폴더를 추가하거나 열려 있는 폴더 칩을 눌러 주세요.")));
        return;
      }
      repoListEl.replaceChildren(
        ...repoRows.map((r, idx) => {
          const del = h("button", { class: "btn icon sm", type: "button", title: t("제거"), "aria-label": t("제거") }, icon("close"));
          del.addEventListener("click", () => {
            repoRows.splice(idx, 1);
            renderRepoRows();
          });
          return h(
            "div",
            { class: "proj-repo-item" },
            h("b", {}, r.label || shortRepoChip(r.path, repoRows.map((x) => x.path))),
            h("span", { class: "mono" }, shortPath(r.path)),
            del,
          );
        }),
      );
    };

    const pushRepo = (rawPath: string, label = "") => {
      const clean = rawPath.trim();
      if (!clean) return;
      if (repoRows.some((r) => r.path === clean)) return;
      repoRows.push({ path: clean, label: label.trim(), defaultBase: "" });
      renderRepoRows();
    };

    const toggleRepo = (dir: string) => {
      const idx = repoRows.findIndex((r) => r.path === dir);
      if (idx >= 0) {
        repoRows.splice(idx, 1);
        renderRepoRows();
      } else {
        pushRepo(dir);
      }
    };

    addRepoBtn.addEventListener("click", () => {
      pushRepo(repoPathInput.value, repoLabelInput.value);
      repoPathInput.value = "";
      repoLabelInput.value = "";
      repoPathInput.focus();
    });
    enterAdds(repoPathInput, addRepoBtn);
    enterAdds(repoLabelInput, addRepoBtn);

    const suggestions = suggestedFolders(snap);
    const chipBox =
      suggestions.length > 0
        ? h(
            "div",
            { class: "proj-chips-wrap" },
            h("span", { class: "proj-chips-label" }, t("열려 있는 폴더:")),
            h(
              "div",
              { class: "proj-chips" },
              ...suggestions.map((dir) => {
                const btn = h("button", { class: "proj-chip", type: "button", title: dir, "aria-pressed": "false" }, shortRepoChip(dir, suggestions));
                btn.addEventListener("click", () => toggleRepo(dir));
                chipBtns.set(dir, btn);
                return btn;
              }),
            ),
          )
        : null;

    renderRepoRows();

    const errEl = h("p", { class: "dlg-error" });
    errEl.hidden = true;
    const submitBtn = h("button", { class: "btn primary", type: "submit" }, t("마을 만들기"));
    const cancelBtn =
      (snap?.projects?.length ?? 0) > 0
        ? h("button", { class: "btn", type: "button" }, t("취소"))
        : null;
    cancelBtn?.addEventListener("click", () => {
      this.creating = false;
      this.renderAll();
    });

    const form = h(
      "form",
      { class: "proj-form" },
      h("h3", {}, t("새 마을 만들기")),
      h("p", { class: "proj-lead" }, t("여러 집(폴더)을 한 마을로 묶어도 각 주민은 자기 저장소의 로컬 별채·설정·훅을 그대로 유지하며 Claude·Codex·AGY·Sakana 를 섞어 조율합니다.")),
      h("label", { class: "field" }, h("span", {}, t("마을 이름")), nameInput),
      h("label", { class: "field" }, h("span", {}, t("설명")), descInput),
      h(
        "div",
        { class: "field" },
        h("span", {}, t("묶인 집 (1~N개)")),
        repoListEl,
        h("div", { class: "proj-repo-add" }, repoCombo.box, addRepoBtn, repoLabelInput),
        repoCombo.list,
        chipBox,
      ),
      ...reportRows,
      h(
        "details",
        { class: "proj-more" },
        h("summary", {}, t("초기 마을 규칙 적기 (선택)")),
        insInput,
      ),
      errEl,
      h("div", { class: "dlg-actions" }, cancelBtn, submitBtn),
    );

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (this.busy) return;
      // 입력 칸에 경로를 적어 두고 '추가'를 안 눌렀어도 같이 반영한다.
      if (repoPathInput.value.trim()) {
        pushRepo(repoPathInput.value, repoLabelInput.value);
        repoPathInput.value = "";
        repoLabelInput.value = "";
      }
      this.busy = true;
      submitBtn.disabled = true;
      errEl.hidden = true;
      try {
        const res = await post<{ project: ProjectSummary }>("/api/projects", {
          name: nameInput.value.trim(),
          description: descInput.value.trim(),
          repos: repoRows,
          autoReport: autoCheck.checked,
          quietWorkerPush: quietCheck.checked,
          instructions: insInput.value,
        });
        this.pendingProject = res.project;
        this.selectedProjectId = res.project.id;
        store(LAST_PROJECT_KEY, res.project.id);
        this.creating = false;
        this.tab = "overview";
        this.deps.toast(t("마을을 만들었습니다"), res.project.name, "var(--accent)");
        this.renderAll();
        void this.ensureDetail(true);
      } catch (err) {
        errEl.textContent = (err as Error).message;
        errEl.hidden = false;
      } finally {
        this.busy = false;
        submitBtn.disabled = false;
      }
    });

    return form;
  }

  // ── 개요 & 코디네이터 탭 ───────────────────────────────────────────────────────────────────────

  private renderOverviewLive(project: ProjectSummary, snap: WorldSnapshot): void {
    if (!this.overviewLiveEl || !this.metaSlot || !this.coordSlot || !this.workersSlot) return;

    const byId = new Map<string, AgentView>();
    for (let i = 0; i < snap.agents.length; i += 1) byId.set(snap.agents[i]!.id, snap.agents[i]!);
    const control = this.canControl();
    const reposSig = project.repos.map((r) => `${r.path}\0${r.label ?? ""}`).join("\x01");
    const coord = project.coordinatorPaneId ? byId.get(project.coordinatorPaneId) : undefined;

    this.updateMetaSlot(project, coord, reposSig);
    this.updateCoordForm(project, coord, control, reposSig);
    this.updateWorkerForm(project, snap, control, reposSig);
    this.updateCoordSlot(project, coord, snap, control);
    this.updateWorkersSlot(project, byId, snap, control);
  }

  private updateMetaSlot(project: ProjectSummary, coord: AgentView | undefined, reposSig: string): void {
    const slot = this.metaSlot;
    if (!slot) return;
    const report = reportState(project, coord);
    const metaSig = `${project.id}\0${project.description ?? ""}\0${reposSig}\0${report}`;
    if (metaSig === this.metaSig) return;
    this.metaSig = metaSig;

    const repoChips = project.repos.map((r) => h("span", { class: "proj-repo-badge", title: r.path }, repoDisplay(r)));
    const autoBadge = h(
      "span",
      { class: `proj-flag ${report === "off" ? "" : report === "on" || report === "quiet" ? "on" : "wait"}` },
      reportLabel(report),
    );
    const children: HTMLElement[] = [];
    if (project.description) children.push(h("p", { class: "proj-desc" }, project.description));
    children.push(h("div", { class: "proj-meta-row" }, ...repoChips, autoBadge));
    slot.replaceChildren(...children);
  }

  /** 반장 칸의 띄우기 폼. 반장이 생기면 접는다. */
  private updateCoordForm(project: ProjectSummary, coord: AgentView | undefined, control: boolean, reposSig: string): void {
    if (coord) this.coordSpawnOpen = false;
    if (!this.coordSpawnOpen) {
      this.coordSubFormSig = "";
      this.coordSubFormEl = undefined;
      return;
    }
    // 조작이 잠깐 끊긴 동안에는 폼을 감추기만 한다. 다시 이어지면 적던 것이 그대로 나온다.
    if (!control) return;
    const nextSig = `${project.id}\0${reposSig}`;
    if (nextSig === this.coordSubFormSig && this.coordSubFormEl) return;
    this.coordSubFormSig = nextSig;
    this.coordSubFormEl = this.buildSpawnForm(project, true);
  }

  /** 주민 칸의 합류·새 주민 폼. 둘 가운데 하나만 열린다. */
  private updateWorkerForm(project: ProjectSummary, snap: WorldSnapshot, control: boolean, reposSig: string): void {
    if (!this.workerSubMode) {
      this.workerSubFormSig = "";
      this.workerSubFormEl = undefined;
      this.attachUpdate = undefined;
      return;
    }
    if (!control) return;
    if (this.workerSubMode === "attach") {
      const memberIds = new Set(project.members.map((m) => m.paneId));
      const candidates = snap.agents.filter((a) => Boolean(a.paneId) && a.id !== project.coordinatorPaneId && !memberIds.has(a.id));
      // 후보의 제목·브랜치는 폼을 둔 채 제자리에서 고친다. 새로 만드는 것은 후보가 아예 없다가 생기거나 그 반대일 때뿐이다.
      const nextSig = `attach\0${project.id}\0${candidates.length > 0 ? 1 : 0}`;
      if (nextSig !== this.workerSubFormSig || !this.workerSubFormEl) {
        this.workerSubFormSig = nextSig;
        this.workerSubFormEl = this.buildAttachForm(project, candidates);
      } else {
        this.attachUpdate?.(candidates);
      }
      return;
    }
    const nextSig = `spawn-worker\0${project.id}\0${reposSig}`;
    if (nextSig === this.workerSubFormSig && this.workerSubFormEl) return;
    this.workerSubFormSig = nextSig;
    this.workerSubFormEl = this.buildSpawnForm(project, false);
  }

  private updateCoordSlot(
    project: ProjectSummary,
    coord: AgentView | undefined,
    snap: WorldSnapshot,
    control: boolean,
  ): void {
    const slot = this.coordSlot;
    if (!slot) return;

    const headSig = `${project.id}\0${coord ? `${coord.id}\0${coord.paneId ?? ""}\0${coord.title}` : ""}\0${control ? 1 : 0}`;
    if (headSig !== this.coordHeadSig || !this.coordHeadEl) {
      this.coordHeadSig = headSig;
      const headActions = h("div", { class: "proj-actions" });
      if (control) {
        if (coord) {
          const coordId = coord.id;
          const coordPaneId = coord.paneId;
          const coordTitle = coord.title;
          const openBtn = h("button", { class: "btn sm", type: "button" }, t("열기"));
          openBtn.addEventListener("click", () => {
            this.close();
            this.deps.selectAgent(coordId);
          });
          const termBtn = coordPaneId ? h("button", { class: "btn sm", type: "button" }, t("터미널")) : null;
          termBtn?.addEventListener("click", () => {
            if (!coordPaneId) return;
            this.close();
            this.deps.openTerminal(coordPaneId);
          });
          const briefBtn = h("button", { class: "btn sm", type: "button", title: t("반장에게 마을 규칙·수첩·CLI 안내를 다시 보냅니다") }, t("안내"));
          briefBtn.addEventListener("click", () => void this.sendBrief(project.id, coordId, coordTitle));
          const clearBtn = h("button", { class: "btn sm ghost", type: "button" }, t("해제"));
          clearBtn.addEventListener("click", () => void this.assignCoordinator(project.id, null, false));
          headActions.append(openBtn, ...(termBtn ? [termBtn] : []), briefBtn, clearBtn);
        } else {
          const spawnBtn = h("button", { class: "btn sm primary", type: "button" }, icon("plus"), h("span", {}, t("새 반장")));
          spawnBtn.addEventListener("click", () => {
            this.coordSpawnOpen = !this.coordSpawnOpen;
            this.refreshOverview();
          });
          headActions.append(spawnBtn);
        }
      }
      this.coordHeadEl = h(
        "div",
        { class: "proj-sec-head" },
        h("h4", {}, icon("compass"), h("span", {}, t("반장"))),
        headActions,
      );
    }

    if (coord) {
      this.coordOfflineEl = undefined;
      this.coordPromoteEl = undefined;
      this.promoteUpdate = undefined;

      const hasFullReply = Boolean(coord.lastReply && coord.lastReply.trim().length > 0);
      const preview =
        coord.status === "working" || coord.status === "blocked"
          ? bubbleText(coord) ?? coord.lastReply?.slice(0, 260) ?? ""
          : coord.lastReply?.slice(0, 320) ?? "";
      const showAlert = coord.status === "blocked" || Boolean(coord.plan) || Boolean(coord.artifact && !coord.artifactAnswered);
      const alertMsg = showAlert
        ? coord.status === "blocked"
          ? bubbleText(coord) ?? t("반장이 확인을 기다리고 있습니다.")
          : coord.plan
            ? t("반장이 플랜 승인을 기다리고 있습니다.")
            : t("반장이 새 아티팩트를 남겼습니다.")
        : "";
      const age = statusAge(coord);
      const look = tileLook(coord);
      const replyKey = coord.lastReply ? `${coord.id}\0${coord.lastReply}` : "";
      if (this.coordProseCache && this.coordProseCache.key !== replyKey) {
        this.coordProseCache = undefined;
      }

      const infoSig = [
        "online",
        project.id,
        coord.id,
        coord.status,
        coord.title,
        coord.vendor,
        look,
        coord.workspaceLabel,
        coord.model ?? "",
        coord.branch ?? "",
        age,
        showAlert ? "1" : "0",
        alertMsg,
        coord.plan ? "1" : "0",
        coord.artifact && !coord.artifactAnswered ? "1" : "0",
        hasFullReply ? "1" : "0",
        this.coordReplyExpanded ? "1" : "0",
        this.coordReplyExpanded ? replyKey : preview,
      ].join("\0");

      if (infoSig !== this.coordInfoSig || !this.coordInfoEl) {
        this.coordInfoSig = infoSig;
        const coordId = coord.id;

        const alertSig = showAlert
          ? `${coordId}\0${alertMsg}\0${coord.plan ? 1 : 0}\0${coord.artifact && !coord.artifactAnswered ? 1 : 0}\0${coord.status === "blocked" ? 1 : 0}`
          : "";
        if (alertSig !== this.coordAlertSig) {
          this.coordAlertSig = alertSig;
          if (showAlert) {
            const alertActions = h("div", { class: "proj-actions" });
            if (coord.plan && this.deps.openPlan) {
              const btn = h("button", { class: "btn sm primary", type: "button" }, t("플랜 읽기"));
              btn.addEventListener("click", () => {
                const live = this.deps.snapshot()?.agents.find((a) => a.id === coordId) ?? coord;
                this.deps.openPlan?.(live);
              });
              alertActions.append(btn);
            } else if (coord.artifact && !coord.artifactAnswered && this.deps.openArtifact) {
              const btn = h("button", { class: "btn sm primary", type: "button" }, t("아티팩트 읽기"));
              btn.addEventListener("click", () => {
                const live = this.deps.snapshot()?.agents.find((a) => a.id === coordId) ?? coord;
                this.deps.openArtifact?.(live);
              });
              alertActions.append(btn);
            }
            if (coord.status === "blocked") {
              const ansBtn = h("button", { class: "btn sm primary", type: "button" }, t("질문·권한 답하기"));
              ansBtn.addEventListener("click", () => {
                this.close();
                this.deps.selectAgent(coordId);
              });
              alertActions.append(ansBtn);
            }
            this.coordAlertEl = h("div", { class: "proj-alert" }, icon("info"), h("span", {}, alertMsg), alertActions);
          } else {
            this.coordAlertEl = undefined;
          }
        }

        const tileKey = `${coord.vendor}\0${look}`;
        let slots = this.coordSlots;
        if (!slots) {
          const tile = brandTile(coord.vendor, 28, false, coord);
          const nameEl = h("b", { class: "proj-person-name" }, coord.title);
          const statusEl = h("span", { class: "proj-status" }, STATUS_LABEL[coord.status]);
          const statusColor = STATUS_VAR[coord.status];
          statusEl.style.setProperty("--c", statusColor);
          const head = h("div", { class: "proj-person-head" }, tile, nameEl, statusEl);
          const subEl = h("div", { class: "proj-sub" });
          const previewEl = h("p", { class: "proj-preview" });
          const toggleBtn = h("button", { class: "btn sm ghost", type: "button" });
          toggleBtn.addEventListener("click", () => {
            this.coordReplyExpanded = !this.coordReplyExpanded;
            this.refreshOverview();
          });
          const bigBtn = this.deps.openReply
            ? (() => {
                const btn = h("button", { class: "btn sm ghost", type: "button" }, t("큰 창에서 읽기"));
                btn.addEventListener("click", () => {
                  const id = this.coordSlots?.coordId ?? coordId;
                  const live = this.deps.snapshot()?.agents.find((a) => a.id === id) ?? coord;
                  this.deps.openReply?.(live);
                });
                return btn;
              })()
            : null;
          const replyBarEl = h("div", { class: "proj-reply-bar" }, toggleBtn, bigBtn);
          slots = { coordId, head, tile, tileKey, nameEl, statusEl, statusColor, subEl, previewEl, replyBarEl, toggleBtn, bigBtn };
          this.coordSlots = slots;
        } else {
          slots.coordId = coordId;
          if (slots.tileKey !== tileKey) {
            const nextTile = brandTile(coord.vendor, 28, false, coord);
            slots.head.insertBefore(nextTile, slots.tile);
            slots.tile.remove();
            slots.tile = nextTile;
            slots.tileKey = tileKey;
          }
          if (slots.nameEl.textContent !== coord.title) slots.nameEl.textContent = coord.title;
          const statusLabel = STATUS_LABEL[coord.status];
          if (slots.statusEl.textContent !== statusLabel) slots.statusEl.textContent = statusLabel;
          const statusColor = STATUS_VAR[coord.status];
          if (slots.statusColor !== statusColor) {
            slots.statusColor = statusColor;
            slots.statusEl.style.setProperty("--c", statusColor);
          }
        }

        const metaText = [
          coord.workspaceLabel,
          coord.model ? shortModelLabel(coord.vendor, coord.model) : brandFor(coord.vendor).name,
          coord.branch,
          age,
        ]
          .filter(Boolean)
          .join(" · ");
        if (slots.subEl.textContent !== metaText) slots.subEl.textContent = metaText;

        const infoChildren: HTMLElement[] = [slots.head, slots.subEl];
        if (!this.coordReplyExpanded && preview) {
          if (slots.previewEl.textContent !== preview) slots.previewEl.textContent = preview;
          infoChildren.push(slots.previewEl);
        }
        if (this.coordReplyExpanded && coord.lastReply) {
          let proseEl: HTMLElement;
          if (this.coordProseCache?.key === replyKey) {
            proseEl = this.coordProseCache.el;
          } else {
            proseEl = h("div", { class: "prose proj-reply-full" }, prose(coord.lastReply));
            this.coordProseCache = { key: replyKey, el: proseEl };
          }
          infoChildren.push(proseEl);
        }
        if (hasFullReply) {
          const toggleLabel = this.coordReplyExpanded ? t("응답 접기") : t("응답 전문 펼치기");
          if (slots.toggleBtn.textContent !== toggleLabel) slots.toggleBtn.textContent = toggleLabel;
          infoChildren.push(slots.replyBarEl);
        }
        this.coordInfoEl ??= h("div", { class: "proj-coord-info" });
        syncChildren(this.coordInfoEl, infoChildren);
      }

      if (control && coord.paneId) {
        const filesSig = this.pendingFiles.map((f) => `${f.name}\0${f.size}\0${f.url ?? ""}`).join("\x01");
        if (filesSig !== this.coordFilesSig) {
          this.coordFilesSig = filesSig;
          if (this.pendingFiles.length > 0) {
            this.coordFilesEl = h(
              "div",
              { class: "proj-files" },
              ...this.pendingFiles.map((item, idx) => {
                const del = h("button", { class: "btn icon sm", type: "button", title: t("제거"), "aria-label": t("제거") }, icon("close"));
                del.addEventListener("click", () => {
                  const removed = this.pendingFiles.splice(idx, 1)[0];
                  if (removed?.url) URL.revokeObjectURL(removed.url);
                  this.refreshOverview();
                });
                return h(
                  "span",
                  { class: "proj-file-chip" },
                  item.url ? h("img", { src: item.url, alt: item.name, class: "proj-file-thumb" }) : icon("file"),
                  h("span", {}, `${item.name} (${fileSize(item.size)})`),
                  del,
                );
              }),
            );
          } else {
            this.coordFilesEl = undefined;
          }
        }

        const nextComposeKey = `${project.id}\0${coord.paneId}\0${control ? 1 : 0}`;
        if (nextComposeKey !== this.composeKey || !this.coordComposeEl) {
          unobserveCompose(this.composeInput);
          this.composeKey = nextComposeKey;
          const fileInput = h("input", { type: "file", multiple: "", hidden: "" });
          const attachBtn = h("button", { class: "attach", type: "button", title: t("파일 붙이기 — 입력창에 붙여넣거나 끌어다 놓아도 됩니다"), "aria-label": t("파일 붙이기") }, icon("plus"));
          attachBtn.addEventListener("click", () => fileInput.click());
          fileInput.addEventListener("change", () => {
            if (fileInput.files && this.addPendingFiles(fileInput.files)) this.refreshOverview();
            fileInput.value = "";
          });

          const input = h("textarea", {
            class: "proj-compose-in",
            rows: "1",
            // 글 칸은 한 줄에서 시작하므로 휴대폰 폭에서는 한 줄에 드는 짧은 것을 쓴다. 읽어 주는 이름은 늘 온전한 문장이다.
            placeholder: footHint(
              touchFirst.matches
                ? t("반장에게 조언을 구하거나 목표를 지시하세요…")
                : t("반장에게 조언을 구하거나 목표를 지시하세요… (Enter 전송 · Shift+Enter 줄바꿈)"),
              t("반장에게 지시하기"),
            ),
            "aria-label": t("반장에게 조언을 구하거나 목표를 지시하세요…"),
          });
          const draftId = project.id;
          input.value = this.composeDrafts.get(draftId) ?? "";
          growCompose(input);
          input.addEventListener("input", () => this.setComposeDraft(draftId, input.value));
          const sendBtn = h("button", { class: "btn primary", type: "button" }, t("보내기"));
          const doSend = async () => {
            const sent = input.value;
            const text = sent.trim();
            const curProject = this.currentProject();
            const curSnap = this.deps.snapshot();
            const curCoord = curProject?.coordinatorPaneId
              ? curSnap?.agents.find((a) => a.id === curProject.coordinatorPaneId)
              : undefined;
            const targetPaneId = curCoord?.paneId ?? curProject?.coordinatorPaneId;
            if ((!text && this.pendingFiles.length === 0) || !targetPaneId || this.composeSending || curCoord?.status === "blocked") return;
            this.composeSending = true;
            sendBtn.disabled = true;
            try {
              const uploadedIds: string[] = [];
              for (const item of this.pendingFiles) {
                const savedId = await uploadFile(targetPaneId, item.file, item.name);
                uploadedIds.push(savedId);
              }
              await post("/api/prompt", { paneId: targetPaneId, text, ...(uploadedIds.length > 0 ? { files: uploadedIds } : {}) });
              // 보내는 사이 이어 쓴 글은 남긴다. 창을 닫았거나 탭을 옮겼다 왔으면 글 칸은 새것이거나 없다.
              const box = this.composeKey.startsWith(`${draftId}\0`) ? this.composeInput : undefined;
              const rest = remainingAfterSubmit(box?.value ?? this.composeDrafts.get(draftId) ?? "", sent);
              this.setComposeDraft(draftId, rest);
              if (box) {
                box.value = rest.trim() ? rest : "";
                fitCompose(box);
              }
              if (this.pendingFiles.length > 0) {
                this.clearPendingFiles();
                this.refreshOverview();
              }
              this.deps.toast(t("반장에게 보냈습니다"), curCoord?.title ?? targetPaneId, "var(--accent)");
            } catch (e) {
              this.deps.toast(t("지시를 보내지 못했습니다"), (e as Error).message, "var(--blocked)");
            } finally {
              this.composeSending = false;
              this.refreshOverview();
            }
          };
          sendBtn.addEventListener("click", () => void doSend());
          input.addEventListener("paste", (e) => {
            const files = [...(e.clipboardData?.files ?? [])];
            if (files.length === 0) return;
            e.preventDefault();
            if (this.addPendingFiles(files)) this.refreshOverview();
          });
          input.addEventListener("dragover", (e) => {
            if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
          });
          input.addEventListener("drop", (e) => {
            const files = [...(e.dataTransfer?.files ?? [])];
            if (files.length === 0) return;
            e.preventDefault();
            if (this.addPendingFiles(files)) this.refreshOverview();
          });
          input.addEventListener("keydown", (e) => {
            if (e.isComposing) return;
            if (e.key === "Enter" && !e.shiftKey && !touchFirst.matches) {
              e.preventDefault();
              void doSend();
            }
          });
          this.composePaneId = coord.id;
          this.composeInput = input;
          this.composeSendBtn = sendBtn;
          this.coordComposeEl = h("div", { class: "compose proj-compose" }, fileInput, attachBtn, input, sendBtn);
        }
        // 답을 기다리는 반장에게 보낸 지시는 서버가 거절한다. 적기는 두고 보내기만 미리 막는다.
        const held = coord.status === "blocked";
        if (this.composeSendBtn) this.composeSendBtn.disabled = held || this.composeSending;
        if (!held) this.composeHoldEl = undefined;
        else this.composeHoldEl ??= h("p", { class: "proj-hint", role: "status" }, t("반장이 답을 기다리는 동안에는 지시를 보낼 수 없습니다. 위의 '질문·권한 답하기'로 먼저 답해 주세요. 적던 글은 그대로 남습니다."));
      } else {
        this.coordFilesSig = "";
        this.coordFilesEl = undefined;
        this.composeKey = "";
        this.coordComposeEl = undefined;
        this.composePaneId = undefined;
        unobserveCompose(this.composeInput);
        this.composeInput = undefined;
        this.composeSendBtn = undefined;
        this.composeHoldEl = undefined;
      }

      const coordChildren: HTMLElement[] = [this.coordHeadEl];
      if (this.coordAlertEl) coordChildren.push(this.coordAlertEl);
      if (this.coordInfoEl) coordChildren.push(this.coordInfoEl);
      if (this.coordFilesEl) coordChildren.push(this.coordFilesEl);
      if (this.composeHoldEl) coordChildren.push(this.composeHoldEl);
      if (this.coordComposeEl) coordChildren.push(this.coordComposeEl);
      syncChildren(slot, coordChildren);
      return;
    }

    this.coordAlertSig = "";
    this.coordAlertEl = undefined;
    this.coordInfoEl = undefined;
    this.coordSlots = undefined;
    this.coordProseCache = undefined;
    this.coordFilesSig = "";
    this.coordFilesEl = undefined;
    this.composeKey = "";
    this.coordComposeEl = undefined;
    this.composePaneId = undefined;
    unobserveCompose(this.composeInput);
    this.composeInput = undefined;
    this.composeSendBtn = undefined;
    this.composeHoldEl = undefined;

    const candidates = control ? snap.agents.filter((a) => Boolean(a.paneId)) : [];
    const offlineSig = `offline\0${project.id}\0${project.coordinatorPaneId ?? ""}`;
    if (offlineSig !== this.coordInfoSig || !this.coordOfflineEl) {
      this.coordInfoSig = offlineSig;
      this.coordOfflineEl = project.coordinatorPaneId
        ? h("p", { class: "proj-hint" }, t("지정된 반장({pane})이 현재 실행 중이 아닙니다. 아래에서 다른 주민을 반장으로 세우거나 새 반장을 띄워 주세요.", { pane: project.coordinatorPaneId }))
        : h("p", { class: "proj-hint" }, t("아직 반장이 없습니다. 이미 있는 주민을 반장으로 세우거나 새 반장을 띄우면, 한 창에서 조언과 병렬 지시를 주고받을 수 있습니다."));
    }
    if (candidates.length > 0) {
      if (!this.coordPromoteEl) this.coordPromoteEl = this.buildPromoteRow(project.id);
      this.promoteUpdate?.(candidates);
    }

    const coordChildren: HTMLElement[] = [this.coordHeadEl, this.coordOfflineEl];
    if (this.coordPromoteEl && candidates.length > 0) coordChildren.push(this.coordPromoteEl);
    if (control && this.coordSubFormEl) coordChildren.push(this.coordSubFormEl);
    syncChildren(slot, coordChildren);
  }

  private buildPromoteRow(projectId: string): HTMLElement {
    const sel = selectBox({ class: "proj-inline-select" });
    const setOptions = liveOptions(sel);
    this.promoteUpdate = (candidates) =>
      setOptions(candidates.map((a) => [a.paneId!, `${a.title} (${a.workspaceLabel} · ${brandFor(a.vendor).name})`] as const));
    const briefCheck = h("input", { type: "checkbox" });
    briefCheck.checked = true;
    const promoteBtn = h("button", { class: "btn", type: "button" }, t("반장으로 세우기"));
    promoteBtn.addEventListener("click", () => {
      if (!sel.value) return;
      void this.assignCoordinator(projectId, sel.value, briefCheck.checked);
    });
    return h(
      "div",
      { class: "proj-promote-row" },
      sel,
      h("label", { class: "check inline" }, briefCheck, h("span", {}, t("안내 보내기"))),
      promoteBtn,
    );
  }

  private updateWorkersSlot(
    project: ProjectSummary,
    byId: ReadonlyMap<string, AgentView>,
    snap: WorldSnapshot,
    control: boolean,
  ): void {
    const slot = this.workersSlot;
    if (!slot) return;

    let offlineCount = 0;
    for (let i = 0; i < project.members.length; i += 1) {
      if (!byId.has(project.members[i]!.paneId)) offlineCount += 1;
    }

    const headSig = `${project.id}\0${project.members.length}\0${offlineCount}\0${control ? 1 : 0}`;
    if (headSig !== this.workersHeadSig || !this.workersHeadEl) {
      this.workersHeadSig = headSig;
      const actions = h("div", { class: "proj-actions" });
      if (control) {
        const attachBtn = h("button", { class: "btn sm", type: "button", title: t("기존 주민을 이 마을에 합류시킵니다") }, icon("plus"), h("span", {}, t("합류")));
        attachBtn.addEventListener("click", () => {
          this.workerSubMode = this.workerSubMode === "attach" ? null : "attach";
          this.refreshOverview();
        });
        const spawnBtn = h("button", { class: "btn sm primary", type: "button", title: t("이 마을에 새 주민을 띄웁니다") }, icon("plus"), h("span", {}, t("새 주민")));
        spawnBtn.addEventListener("click", () => {
          this.workerSubMode = this.workerSubMode === "spawn-worker" ? null : "spawn-worker";
          this.refreshOverview();
        });
        actions.append(attachBtn, spawnBtn);
        if (offlineCount > 0) {
          const pruneBtn = h("button", { class: "btn sm ghost", type: "button" }, t("종료된 주민 정리 ({n})", { n: offlineCount }));
          pruneBtn.addEventListener("click", () => void this.pruneOffline(project.id));
          actions.append(pruneBtn);
        }
      }
      this.workersHeadEl = h(
        "div",
        { class: "proj-sec-head" },
        h("h4", {}, icon("people"), h("span", {}, t("마을 주민 ({n})", { n: project.members.length }))),
        actions,
      );
    }

    const workerChildren: HTMLElement[] = [this.workersHeadEl];
    if (control && this.workerSubFormEl) workerChildren.push(this.workerSubFormEl);

    if (this.memberEdit && this.memberEdit.paneId !== this.editingMemberPane) this.memberEdit = undefined;
    if (project.members.length === 0) {
      this.memberEdit = undefined;
      this.workerRows.clear();
      this.workerOrder = [];
      this.workersListEl = undefined;
      this.workersEmptyEl ??= h("p", { class: "proj-hint" }, t("아직 합류한 주민이 없습니다. 이미 열려 있는 집의 주민을 합류시키거나 새 주민을 추가해 보세요."));
      workerChildren.push(this.workersEmptyEl);
      syncChildren(slot, workerChildren);
      return;
    }

    this.workersEmptyEl = undefined;
    this.workersListEl ??= h("div", { class: "proj-worker-list" });

    // 관리 패널을 연 동안에는 줄 순서를 붙든다. 줄이 자리를 옮기면 적던 칸이 초점(휴대폰에서는 자판)을 잃는다.
    const frozen = this.editingMemberPane !== null && this.workerRows.has(this.editingMemberPane) ? this.workerOrder : null;
    const sorted = [...project.members].sort((a, b) => {
      if (frozen) {
        const ia = frozen.indexOf(a.paneId);
        const ib = frozen.indexOf(b.paneId);
        return (ia < 0 ? frozen.length : ia) - (ib < 0 ? frozen.length : ib) || a.joinedAt - b.joinedAt;
      }
      const sa = byId.get(a.paneId)?.status ?? "offline";
      const sb = byId.get(b.paneId)?.status ?? "offline";
      return WORKER_STATUS_RANK[sa] - WORKER_STATUS_RANK[sb] || a.joinedAt - b.joinedAt;
    });

    const otherProjects = (snap.projects ?? []).filter((p) => p.id !== project.id);
    const aliveIds = new Set<string>();
    const desiredRows: HTMLElement[] = [];
    const nextOrder: string[] = [];
    let rowsMutated = false;

    for (const member of sorted) {
      aliveIds.add(member.paneId);
      nextOrder.push(member.paneId);
      const agent = byId.get(member.paneId);
      const status: AgentStatus | "offline" = agent?.status ?? "offline";
      const hasRepo = agent ? inRepo(agent, snap) : false;
      const managing = control && this.editingMemberPane === member.paneId;
      const doing = agent ? this.workerDoing(agent) : "";
      const age = agent ? statusAge(agent) : "";
      const look = agent ? tileLook(agent) : "";
      const rowSig = [
        project.id,
        member.paneId,
        member.role ?? "",
        status,
        agent?.title ?? "",
        agent?.vendor ?? "",
        look,
        agent?.workspaceLabel ?? "",
        agent?.branch ?? "",
        agent?.model ?? "",
        age,
        doing,
        hasRepo ? "1" : "0",
        control ? "1" : "0",
        managing ? "1" : "0",
        agent?.paneId ?? "",
      ].join("\0");

      if (managing) {
        this.memberEdit ??= this.buildMemberEdit(project.id, member);
        this.memberEdit.update(member, agent, otherProjects, snap);
      }
      const cached = this.workerRows.get(member.paneId);
      if (cached && cached.sig === rowSig) {
        desiredRows.push(cached.el);
      } else if (cached) {
        this.patchWorkerRow(cached, member, agent, hasRepo, doing, age, control, managing);
        cached.sig = rowSig;
        desiredRows.push(cached.el);
      } else {
        const row = this.buildWorkerRow(rowSig, member, agent, hasRepo, doing, age, control, managing);
        this.workerRows.set(member.paneId, row);
        desiredRows.push(row.el);
        rowsMutated = true;
      }
    }

    for (const id of this.workerRows.keys()) {
      if (!aliveIds.has(id)) {
        this.workerRows.delete(id);
        rowsMutated = true;
      }
    }

    const sameOrder =
      !rowsMutated &&
      nextOrder.length === this.workerOrder.length &&
      nextOrder.every((id, i) => id === this.workerOrder[i]);
    if (!sameOrder) {
      this.workerOrder = nextOrder;
      syncChildren(this.workersListEl, desiredRows);
    }

    workerChildren.push(this.workersListEl);
    syncChildren(slot, workerChildren);
  }

  /** 같은 AgentView 참조에 대해 한 줄 요약을 캐시해 매초 SSE 패치에서 8,000자 정규식 스캔을 반복하지 않는다. */
  private workerDoing(agent: AgentView): string {
    const cached = this.workerDoingCache.get(agent);
    if (cached !== undefined) return cached;
    const text =
      agent.status === "working" || agent.status === "blocked"
        ? bubbleText(agent) ?? ""
        : agent.lastReply
          ? compactExcerpt(agent.lastReply, 140)
          : "";
    this.workerDoingCache.set(agent, text);
    return text;
  }

  private buildWorkerRow(
    sig: string,
    member: ProjectSummary["members"][number],
    agent: AgentView | undefined,
    hasRepo: boolean,
    doing: string,
    age: string,
    control: boolean,
    managing: boolean,
  ): WorkerRow {
    const tileKey = agent ? `${agent.vendor}\0${tileLook(agent)}` : "offline";
    const tile = agent ? brandTile(agent.vendor, 20, false, agent) : h("span", { class: "proj-offline-dot" });
    const titleEl = h("b", {});
    const roleEl = h("span", { class: "proj-role" });
    const statusEl = h("span", { class: "proj-status" });
    const head = h("div", { class: "proj-person-head" }, tile, h("div", { class: "proj-worker-title" }, titleEl, roleEl), statusEl);
    const subEl = h("div", { class: "proj-sub" });
    const doingEl = h("div", { class: "proj-doing" });
    const info = h("div", { class: "proj-worker-info" }, head, subEl, doingEl);
    const btns = h("div", { class: "proj-worker-btns" });
    const el = h("div", {}, h("div", { class: "proj-worker-main" }, info, btns));
    const row: WorkerRow = {
      sig,
      el,
      head,
      tile,
      tileKey,
      titleEl,
      roleEl,
      statusEl,
      statusColor: "",
      subEl,
      doingEl,
      btns,
      btnSig: "",
      managing: false,
      editEl: undefined,
    };
    this.patchWorkerRow(row, member, agent, hasRepo, doing, age, control, managing);
    return row;
  }

  /** 줄의 상태·활동·단추를 제자리에서 고친다. SVG 타일은 차림(tileKey)이 바뀔 때만 교체하고 열린 관리 패널은 유지한다. */
  private patchWorkerRow(
    row: WorkerRow,
    member: ProjectSummary["members"][number],
    agent: AgentView | undefined,
    hasRepo: boolean,
    doing: string,
    age: string,
    control: boolean,
    managing: boolean,
  ): void {
    const status: AgentStatus | "offline" = agent?.status ?? "offline";
    const rowCls = `proj-worker ${status === "offline" ? "offline" : ""}`;
    if (row.el.className !== rowCls) row.el.className = rowCls;

    const tileKey = agent ? `${agent.vendor}\0${tileLook(agent)}` : "offline";
    if (row.tileKey !== tileKey) {
      const nextTile = agent ? brandTile(agent.vendor, 20, false, agent) : h("span", { class: "proj-offline-dot" });
      row.head.insertBefore(nextTile, row.tile);
      row.tile.remove();
      row.tile = nextTile;
      row.tileKey = tileKey;
    }

    const titleText = agent?.title ?? member.paneId;
    if (row.titleEl.textContent !== titleText) row.titleEl.textContent = titleText;

    const roleText = member.role ?? "";
    const hideRole = !roleText;
    if (row.roleEl.hidden !== hideRole) row.roleEl.hidden = hideRole;
    if (row.roleEl.textContent !== roleText) row.roleEl.textContent = roleText;

    const statusLabel = status === "offline" ? t("종료됨") : STATUS_LABEL[status];
    if (row.statusEl.textContent !== statusLabel) row.statusEl.textContent = statusLabel;
    const statusColor = status === "offline" ? "var(--idle)" : STATUS_VAR[status];
    if (row.statusColor !== statusColor) {
      row.statusColor = statusColor;
      row.statusEl.style.setProperty("--c", statusColor);
    }

    const subText = agent
      ? [
          agent.workspaceLabel,
          agent.branch,
          agent.model ? shortModelLabel(agent.vendor, agent.model) : brandFor(agent.vendor).name,
          age,
        ]
          .filter(Boolean)
          .join(" · ")
      : t("현재 실행 중이 아닌 주민");
    if (row.subEl.textContent !== subText) row.subEl.textContent = subText;

    const hideDoing = !doing;
    if (row.doingEl.hidden !== hideDoing) row.doingEl.hidden = hideDoing;
    if (row.doingEl.textContent !== doing) row.doingEl.textContent = doing;

    const wantEdit = managing ? this.memberEdit?.el : undefined;
    if (row.editEl !== wantEdit) {
      row.editEl?.remove();
      if (wantEdit) row.el.append(wantEdit);
      row.editEl = wantEdit;
    }
    row.managing = managing;

    const btnSig = `${agent?.id ?? ""}\0${hasRepo ? 1 : 0}\0${control ? 1 : 0}\0${managing ? 1 : 0}`;
    if (btnSig === row.btnSig) return;
    row.btnSig = btnSig;
    row.btns.replaceChildren(...this.buildWorkerButtons(member.paneId, agent, hasRepo, control, managing));
  }

  private buildWorkerButtons(paneId: string, agent: AgentView | undefined, hasRepo: boolean, control: boolean, managing: boolean): HTMLElement[] {
    const rowBtns: HTMLElement[] = [];
    if (agent) {
      const agentId = agent.id;
      const openBtn = h("button", { class: "btn sm", type: "button" }, t("열기"));
      openBtn.addEventListener("click", () => {
        this.close();
        this.deps.selectAgent(agentId);
      });
      rowBtns.push(openBtn);

      if (hasRepo) {
        const diffBtn = h("button", { class: "btn sm", type: "button", title: t("변경 읽기 (G)") }, t("변경"));
        diffBtn.addEventListener("click", () => {
          const live = this.deps.snapshot()?.agents.find((a) => a.id === agentId) ?? agent;
          this.close();
          this.deps.openDiff(live);
        });
        rowBtns.push(diffBtn);
      }
    }

    if (control) {
      const editBtn = h(
        "button",
        { class: "btn sm ghost", type: "button", "aria-expanded": String(managing) },
        managing ? t("닫기") : t("관리"),
      );
      editBtn.addEventListener("click", () => {
        this.editingMemberPane = managing ? null : paneId;
        this.refreshOverview();
      });
      rowBtns.push(editBtn);
    }
    return rowBtns;
  }

  /** 인라인 관리 패널(역할 변경 · 마을 이동 · 규칙/수첩 전달 · 반장 지정 · 마을에서 빼기 · 세션 닫기) */
  private buildMemberEdit(projectId: string, member: ProjectSummary["members"][number]): MemberEdit {
    const paneId = member.paneId;
    let role = member.role ?? "";
    let live: AgentView | undefined;
    const roleInput = h("input", { type: "text", maxlength: "80", placeholder: t("역할 (예: 백엔드 API, 리뷰어)") });
    roleInput.value = role;
    const moveSelect = selectBox({});
    const setMoves = liveOptions(moveSelect);
    const saveBtn = h("button", { class: "btn sm primary", type: "button" }, t("저장"));
    saveBtn.addEventListener("click", () => void this.updateMember(projectId, paneId, roleInput.value, moveSelect.value || undefined));
    const briefBtn = h("button", { class: "btn sm", type: "button", title: t("마을 규칙과 수첩 내용을 이 주민에게 1회 보냅니다") }, t("규칙·수첩 전달"));
    briefBtn.addEventListener("click", () => {
      if (live?.paneId) void this.sendBrief(projectId, live.paneId, live.title);
    });
    const promoteBtn = h("button", { class: "btn sm", type: "button" }, t("반장으로 세우기"));
    promoteBtn.addEventListener("click", () => void this.assignCoordinator(projectId, paneId, true));
    const removeBtn = h("button", { class: "btn sm ghost", type: "button", title: t("주민은 끄지 않고 마을 목록에서만 뺍니다") }, t("마을에서 빼기"));
    removeBtn.addEventListener("click", () => void this.removeMember(projectId, paneId));

    // 세션 닫기: 첫 누름은 무엇이 꺼지는지 보이고, 두 번째 누름이 닫는다.
    let armed = false;
    let closing = false;
    let busy = false;
    let annex: ReturnType<typeof removableAnnex>;
    const closeBtn = h("button", { class: "btn sm danger", type: "button", title: t("이 주민의 세션을 끄고 마을 목록에서도 뺍니다") });
    const annexCheck = h("input", { type: "checkbox" });
    // 이 패널의 입력 칸 모양(늘어나는 너비·32px 높이)을 체크 상자가 물려받지 않게 한다.
    annexCheck.style.flex = "none";
    annexCheck.style.minWidth = "0";
    annexCheck.style.height = "auto";
    const annexRow = h("label", { class: "check", title: t("워크트리 폴더도 지웁니다. 커밋하지 않은 변경이 있으면 닫지 않고 알립니다") }, annexCheck, h("span", {}, t("워크트리 함께 철거")));
    const closeNote = h("p", { class: "proj-hint", role: "status" });
    const syncClose = () => {
      const annexOn = annex !== undefined && annexCheck.checked;
      closeBtn.hidden = !live?.paneId;
      closeBtn.disabled = annexCheck.disabled = closing;
      const label = !armed ? t("세션 닫기") : annexOn ? t("정말 닫고 철거할까요?") : t("정말 닫을까요?");
      if (closeBtn.textContent !== label) closeBtn.textContent = label;
      annexRow.hidden = !armed || !annex;
      const notes: string[] = [];
      if (armed && busy) notes.push(t("진행 중인 작업이 중단됩니다."));
      if (armed && annexOn && annex!.terminals > 0) notes.push(t("같은 별채의 터미널 {n}개도 함께 닫힙니다.", { n: annex!.terminals }));
      const note = notes.join(" ");
      closeNote.hidden = !note;
      if (closeNote.textContent !== note) closeNote.textContent = note;
    };
    annexCheck.addEventListener("change", syncClose);
    closeBtn.addEventListener("click", async () => {
      if (closing || !live?.paneId) return;
      if (!armed) {
        armed = true;
        syncClose();
        return;
      }
      closing = true;
      syncClose();
      await this.closeSession(live.paneId, live.title, annexCheck.checked ? annex?.workspaceId : undefined);
      closing = armed = annexCheck.checked = false;
      syncClose();
    });

    const el = h(
      "div",
      { class: "proj-member-edit" },
      h("div", { class: "proj-member-fields" }, roleInput, moveSelect, saveBtn),
      h("div", { class: "proj-member-actions" }, briefBtn, promoteBtn, removeBtn, closeBtn),
      annexRow,
      closeNote,
    );
    return {
      paneId,
      el,
      update: (next, agent, others, snap) => {
        live = agent;
        annex = agent && removableAnnex(agent, snap);
        const nowBusy = agent !== undefined && (agent.status === "working" || agent.status === "blocked" || agent.ask !== undefined);
        // 쉬는 줄 알고 누른 첫 번째 확인으로 그사이 시작한 일을 끊지 않는다. 별채에 다른 주민이 들어와 철거가 막힌 때도 다시 묻는다.
        if (!closing && (!agent?.paneId || (nowBusy && !busy) || (annexCheck.checked && !annex))) armed = annexCheck.checked = false;
        busy = nowBusy;
        syncClose();
        briefBtn.hidden = promoteBtn.hidden = !agent?.paneId;
        moveSelect.hidden = others.length === 0;
        setMoves([["", t("현재 마을 유지")], ...others.map((p) => [p.id, t("{name}(으)로 이동", { name: p.name })] as const)]);
        // 역할이 다른 곳에서 바뀌면, 손대지 않은 칸만 따라간다.
        const nextRole = next.role ?? "";
        if (nextRole !== role) {
          if (roleInput.value === role) roleInput.value = nextRole;
          role = nextRole;
        }
      },
    };
  }

  // ── 기존 세션 일괄 편입 폼 ─────────────────────────────────────────────────────────────────────

  private buildAttachForm(project: ProjectSummary, candidates: readonly AgentView[]): HTMLElement {
    this.attachUpdate = undefined;
    if (candidates.length === 0) {
      return h("div", { class: "proj-subpanel" }, h("p", { class: "proj-hint" }, t("합류할 수 있는 다른 주민이 없습니다.")));
    }

    interface Pick {
      check: HTMLInputElement;
      roleInput: HTMLInputElement;
      name: HTMLElement;
      sub: HTMLElement;
      el: HTMLElement;
    }
    const picks = new Map<string, Pick>();
    const list = h("div", { class: "proj-pick-list" });
    const chips = h("div", { class: "proj-chips" });
    // 집(워크스페이스) 단위 원클릭 일괄 선택 칩
    const houseChips = h("div", { class: "proj-chips-wrap" }, h("span", { class: "proj-chips-label" }, t("집 단위로 고르기:")), chips);
    let houseSig = "";

    const addPick = (a: AgentView): Pick => {
      const check = h("input", { type: "checkbox" });
      const roleInput = h("input", { type: "text", class: "proj-role-in", maxlength: "80", placeholder: t("역할 (선택)") });
      roleInput.hidden = true;
      check.addEventListener("change", () => {
        roleInput.hidden = !check.checked;
      });
      const name = h("b", {});
      const sub = h("small", {});
      const label = h("label", { class: "proj-pick-row" }, check, brandTile(a.vendor, 20, false, a), h("span", { class: "proj-pick-name" }, name, sub));
      return { check, roleInput, name, sub, el: h("div", { class: "proj-pick-item" }, label, roleInput) };
    };

    const update = (next: readonly AgentView[]) => {
      const alive = new Set<string>();
      const byHouse = new Map<string, { label: string; panes: string[] }>();
      for (const a of next) {
        const id = a.paneId!;
        alive.add(id);
        let p = picks.get(id);
        if (!p) {
          p = addPick(a);
          picks.set(id, p);
          list.append(p.el);
        }
        const sub = `${a.workspaceLabel}${a.branch ? ` · ${a.branch}` : ""}`;
        if (p.name.textContent !== a.title) p.name.textContent = a.title;
        if (p.sub.textContent !== sub) p.sub.textContent = sub;
        const house = byHouse.get(a.workspaceId) ?? { label: a.workspaceLabel, panes: [] };
        house.panes.push(id);
        byHouse.set(a.workspaceId, house);
      }
      for (const [id, p] of picks) {
        if (alive.has(id)) continue;
        p.el.remove();
        picks.delete(id);
      }
      const sig = [...byHouse].map(([id, house]) => `${id}\0${house.label}\0${house.panes.join(",")}`).join("\x01");
      if (sig === houseSig) return;
      houseSig = sig;
      chips.replaceChildren(
        ...[...byHouse.values()].map((house) => {
          const allPicked = () => house.panes.every((id) => picks.get(id)?.check.checked);
          const btn = h("button", { class: "proj-chip", type: "button", "aria-pressed": String(allPicked()) }, t("{name} ({n}명)", { name: house.label, n: house.panes.length }));
          btn.addEventListener("click", () => {
            const on = !allPicked();
            for (const id of house.panes) {
              const p = picks.get(id);
              if (!p) continue;
              p.check.checked = on;
              p.roleInput.hidden = !on;
            }
            btn.setAttribute("aria-pressed", String(on));
          });
          return btn;
        }),
      );
    };
    update(candidates);
    this.attachUpdate = update;

    const briefCheck = h("input", { type: "checkbox" });
    briefCheck.checked = false;
    const submitBtn = h("button", { class: "btn sm primary", type: "button" }, t("선택한 주민 합류"));
    const cancelBtn = h("button", { class: "btn sm", type: "button" }, t("닫기"));
    cancelBtn.addEventListener("click", () => {
      this.workerSubMode = null;
      this.refreshOverview();
    });

    submitBtn.addEventListener("click", async () => {
      const members: Array<{ paneId: string; role?: string }> = [];
      for (const [paneId, info] of picks) {
        if (!info.check.checked) continue;
        const role = info.roleInput.value.trim();
        members.push({ paneId, ...(role ? { role } : {}) });
      }
      if (members.length === 0) {
        this.deps.toast(t("주민을 골라 주세요"), t("합류할 주민을 한 명 이상 체크해 주세요."), "var(--idle)");
        return;
      }
      submitBtn.disabled = true;
      try {
        await post("/api/projects/members/add", { id: project.id, members, sendBrief: briefCheck.checked });
        this.finishSubForm(project.id, "attach");
        this.deps.toast(t("마을에 합류했습니다"), t("주민 {n}명이 마을에 합류했습니다.", { n: members.length }), "var(--accent)");
      } catch (e) {
        this.deps.toast(t("합류시키지 못했습니다"), (e as Error).message, "var(--blocked)");
      } finally {
        submitBtn.disabled = false;
      }
    });

    return h(
      "div",
      { class: "proj-subpanel" },
      h("h5", {}, t("기존 주민 합류")),
      houseChips,
      list,
      h("label", { class: "check" }, briefCheck, h("span", {}, t("합류하면서 마을 규칙·수첩 안내를 바로 보내기"))),
      h("div", { class: "dlg-actions" }, cancelBtn, submitBtn),
    );
  }

  // ── 새 워커 / 새 코디네이터 띄우기 폼 ──────────────────────────────────────────────────────────

  private buildSpawnForm(project: ProjectSummary, asCoordinator: boolean): HTMLElement {
    const mode: ProjectSpawnKind = asCoordinator ? "spawn-coord" : "spawn-worker";
    const key = projectDraftKey(project.id, mode);
    const draft = this.spawnDrafts.get(key);
    const kept = draft?.spawn ?? {};
    const repoSelect = selectBox(
      {},
      ...project.repos.map((r) => h("option", { value: r.path }, `${repoDisplay(r)} (${shortPath(r.path)})`)),
    );
    if (kept.repoPath && project.repos.some((r) => r.path === kept.repoPath)) repoSelect.value = kept.repoPath;
    const worktreeCheck = h("input", { type: "checkbox" });
    worktreeCheck.checked = kept.worktree ?? !asCoordinator;
    const branchInput = h("input", { type: "text", maxlength: "120", placeholder: t("새 브랜치 이름 (비우면 자동)") });
    const baseInput = h("input", { type: "text", maxlength: "120", placeholder: t("기준 브랜치 (선택)") });
    const roleInput = h("input", { type: "text", maxlength: "80", placeholder: t("역할 (예: 백엔드 API, 프론트 UI)") });
    const kindSelect = selectBox({});
    const modelSelect = selectBox({});
    const effortSelect = selectBox({});
    const promptInput = h("textarea", {
      rows: "3",
      placeholder: asCoordinator
        ? t("반장에게 넘길 첫 목표나 논의 주제 (선택)")
        : t("이 주민이 수행할 첫 작업 지시 (마을 규칙·수첩이 자동으로 함께 실립니다)"),
    });
    branchInput.value = kept.branch ?? "";
    baseInput.value = kept.base ?? "";
    roleInput.value = kept.role ?? "";
    promptInput.value = draft?.text ?? "";
    const errEl = h("p", { class: "dlg-error" });
    errEl.hidden = true;

    const wtRow = h("div", { class: "field-pair" }, h("label", { class: "field" }, h("span", {}, t("브랜치")), branchInput), h("label", { class: "field" }, h("span", {}, t("기준 브랜치")), baseInput));
    wtRow.hidden = !worktreeCheck.checked;
    worktreeCheck.addEventListener("change", () => {
      wtRow.hidden = !worktreeCheck.checked;
    });

    // 고른 하네스·모델·Effort 는 칸이 아니라 여기에 적어 둔다 — 목록은 늦게 오고, 그 전에 글을 적으면 빈 칸이 초안을 덮는다.
    const want = { kind: kept.kind ?? "", model: kept.model ?? "", effort: kept.effort ?? "" };
    const save = () =>
      this.setSpawnDraft(project.id, mode, promptInput.value, {
        ...(repoSelect.value ? { repoPath: repoSelect.value } : {}),
        ...(asCoordinator ? {} : { worktree: worktreeCheck.checked }),
        ...(branchInput.value ? { branch: branchInput.value } : {}),
        ...(baseInput.value ? { base: baseInput.value } : {}),
        ...(roleInput.value ? { role: roleInput.value } : {}),
        ...(want.kind ? { kind: want.kind } : {}),
        ...(want.model ? { model: want.model } : {}),
        ...(want.effort ? { effort: want.effort } : {}),
      });
    for (const el of [promptInput, branchInput, baseInput, roleInput]) el.addEventListener("input", save);
    for (const el of [repoSelect, worktreeCheck]) el.addEventListener("change", save);

    let cat: ModelCatalog | null = null;
    /** 지금 하네스의 모델 목록이 와 있는지. 오기 전에 띄우면 칸의 값 대신 고른 것(want)을 보낸다. */
    let listed = false;
    /** 고른 모델·Effort 가 지금 하네스의 것인지. 초안의 하네스가 그사이 없어졌으면 아니다. */
    const own = () => !want.kind || !kindSelect.value || want.kind === kindSelect.value;
    /** 목록을 채우고, 초안에서 고른 것이 이 하네스의 것이고 목록에 있으면 되살린다. */
    const fill = (sel: HTMLSelectElement, blank: string, items: ReadonlyArray<readonly [value: string, label: string]>, picked: string) => {
      setSelectOptions(sel, h("option", { value: "" }, blank), ...items.map(([value, label]) => h("option", { value }, label)));
      sel.value = own() && items.some(([value]) => value === picked) ? picked : "";
    };
    const fillEfforts = () => {
      const chosen = cat?.models.find((m) => m.id === modelSelect.value);
      const levels = chosen ? chosen.efforts : (cat?.efforts ?? []);
      fill(effortSelect, t("기본 Effort"), levels.map((lv) => [lv, lv] as const), want.effort);
    };
    const loadModelsFor = async (kind: string) => {
      const got = await this.catalog(kind);
      // 기다리는 사이 하네스를 바꿨으면 그쪽 목록이 따로 온다.
      if (kindSelect.value !== kind) return;
      cat = got;
      listed = true;
      fill(modelSelect, t("기본 모델"), (cat?.models ?? []).map((m) => [m.id, m.label] as const), want.model);
      fillEfforts();
    };
    kindSelect.addEventListener("change", () => {
      Object.assign(want, { kind: kindSelect.value, model: "", effort: "" });
      listed = false;
      save();
      void loadModelsFor(kindSelect.value);
    });
    modelSelect.addEventListener("change", () => {
      Object.assign(want, { kind: kindSelect.value, model: modelSelect.value, effort: "" });
      fillEfforts();
      save();
    });
    effortSelect.addEventListener("change", () => {
      Object.assign(want, { kind: kindSelect.value, model: modelSelect.value, effort: effortSelect.value });
      save();
    });

    void this.loadKinds().then((kinds) => {
      const installed = kinds.filter((k) => k.installed);
      const list = installed.length > 0 ? installed : [{ kind: "claude", installed: true }];
      setSelectOptions(kindSelect, ...list.map((k) => h("option", { value: k.kind }, brandFor(k.kind).name)));
      if (list.some((k) => k.kind === want.kind)) kindSelect.value = want.kind;
      void loadModelsFor(kindSelect.value);
    });

    const submitBtn = h("button", { class: "btn sm primary", type: "submit" }, asCoordinator ? t("반장 띄우기") : t("주민 띄우기"));
    const cancelBtn = h("button", { class: "btn sm", type: "button" }, t("닫기"));
    cancelBtn.addEventListener("click", () => {
      if (asCoordinator) this.coordSpawnOpen = false;
      else this.workerSubMode = null;
      this.refreshOverview();
    });

    const form = h(
      "form",
      { class: "proj-subpanel" },
      h("h5", {}, asCoordinator ? t("새 반장 띄우기") : t("새 주민 추가")),
      project.repos.length === 0
        ? h("p", { class: "dlg-error" }, t("먼저 '설정' 탭에서 폴더를 1개 이상 묶어 주세요."))
        : h("label", { class: "field" }, h("span", {}, t("대상 집 (폴더)")), repoSelect),
      asCoordinator ? null : h("label", { class: "check" }, worktreeCheck, h("span", {}, t("새 워크트리 별채로 격리"))),
      asCoordinator ? null : wtRow,
      h(
        "div",
        { class: "field-triple" },
        h("label", { class: "field" }, h("span", {}, t("하네스")), kindSelect),
        h("label", { class: "field" }, h("span", {}, t("모델")), modelSelect),
        h("label", { class: "field" }, h("span", {}, t("Effort")), effortSelect),
      ),
      asCoordinator ? null : h("label", { class: "field" }, h("span", {}, t("역할")), roleInput),
      h("label", { class: "field" }, h("span", {}, asCoordinator ? t("첫 목표 (선택)") : t("첫 지시")), promptInput),
      errEl,
      h("div", { class: "dlg-actions" }, cancelBtn, submitBtn),
    );
    submitBtn.disabled = project.repos.length === 0;

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (this.spawning.has(key) || project.repos.length === 0) return;
      this.spawning.add(key);
      submitBtn.disabled = true;
      errEl.hidden = true;
      try {
        const res = await post<{ briefed?: boolean; briefError?: string; spawned?: { name: string } }>("/api/projects/spawn", {
          projectId: project.id,
          repoPath: repoSelect.value,
          asCoordinator,
          worktree: !asCoordinator && worktreeCheck.checked,
          branch: branchInput.value.trim(),
          base: baseInput.value.trim(),
          role: roleInput.value.trim(),
          kind: kindSelect.value || want.kind || "claude",
          model: listed ? modelSelect.value : own() ? want.model : "",
          effort: listed ? effortSelect.value : own() ? want.effort : "",
          prompt: promptInput.value.trim(),
          sendBrief: true,
        });
        this.setSpawnDraft(project.id, mode, "", {});
        this.finishSubForm(project.id, mode);
        const label = res.spawned?.name ?? (asCoordinator ? t("반장") : t("주민"));
        if (res.briefError) {
          this.deps.toast(t("{name} 을 띄웠습니다 (안내 미전송)", { name: label }), res.briefError, "var(--working)");
        } else {
          this.deps.toast(asCoordinator ? t("반장을 띄웠습니다") : t("새 주민을 추가했습니다"), label, "var(--accent)");
        }
      } catch (err) {
        errEl.textContent = (err as Error).message;
        errEl.hidden = false;
      } finally {
        this.spawning.delete(key);
        submitBtn.disabled = false;
      }
    });

    return form;
  }

  // ── 지침 / 메모리 편집기 ───────────────────────────────────────────────────────────────────────

  private setDraft(id: string, kind: DocKind, draft: DocDraft | undefined): void {
    const all = this.docsDraft.get(id) ?? {};
    if (!draft && !all[kind]) return;
    if (draft) all[kind] = draft;
    else delete all[kind];
    if (all.instructions || all.memory) this.docsDraft.set(id, all);
    else this.docsDraft.delete(id);
    this.markDraft(id, kind, !draft);
  }

  private buildDocEditor(project: ProjectSummary, kind: DocKind): HTMLElement {
    const id = project.id;
    const max = kind === "instructions" ? INSTRUCTIONS_MAX : MEMORY_MAX;
    const isMemory = kind === "memory";
    const fileName = isMemory ? "MEMORY.md" : "INSTRUCTIONS.md";
    const control = this.canControl();
    const draftOf = () => this.docsDraft.get(id)?.[kind];

    /** 화면의 글이 딛고 있는 서버 본문. 새 초안은 이것을 기준으로 삼는다. */
    let base = this.detailCache.get(id)?.[kind] ?? "";
    let shown: string | undefined;

    const counter = h("span", { class: "proj-counter" });
    const badge = h("span", { class: "proj-unsaved" }, t("미저장"));
    const pathEl = h("span", { class: "mono" });
    const viewActions = h("div", { class: "proj-actions" });
    const headRow = h("div", { class: "proj-doc-head" }, h("div", { class: "proj-doc-title" }, h("b", {}, fileName), pathEl), badge, counter, viewActions);

    const loadBtn = h("button", { class: "btn sm", type: "button" }, t("최신본 불러오기"));
    const overBtn = h("button", { class: "btn sm danger", type: "button" }, t("덮어쓰기"));
    const conflictText = t("작성하는 사이 문서가 바뀌었습니다. 최신본을 불러오면 지금 적은 글은 사라지고, 덮어쓰면 새로 기록된 내용이 사라집니다.");
    const conflict = h("div", { class: "proj-alert proj-conflict", role: "alert" }, icon("info"), h("span", {}, conflictText), h("div", { class: "proj-actions" }, loadBtn, ...(control ? [overBtn] : [])));

    const preview = isMemory && this.memoryPreview ? h("div", { class: "proj-mem-slot" }) : undefined;
    const area = preview
      ? undefined
      : h("textarea", {
          class: "proj-doc-area",
          maxlength: String(max),
          placeholder: isMemory
            ? t("여러 집 사이의 API 계약, 아키텍처 합의, 반복 실수 방지 메모 등을 적어 두세요.")
            : t("마을 목표, 코딩 기준, 협업 규칙, 검증 방법 등을 적어 두세요. 반장과 새 주민에게 자동 공유됩니다."),
        });

    const count = (n: number) => {
      counter.textContent = `${n.toLocaleString()} / ${max.toLocaleString()}`;
    };
    const show = (text: string) => {
      const loading = !this.detailCache.has(id) && this.detailLoads.has(id);
      // 빈 수첩의 안내는 '불러오는 중'과 갈리므로 글이 같아도 다시 그린다.
      if (text === shown && text.trim()) return;
      if (preview) {
        preview.replaceChildren(
          text.trim()
            ? h("div", { class: "prose proj-mem-view" }, prose(text))
            : h("p", { class: "proj-hint" }, loading ? t("불러오는 중…") : t("아직 수첩에 적힌 내용이 없습니다. 반장이 결정사항을 쌓거나 '편집'을 눌러 직접 적어 두세요.")),
        );
      } else if (area && text !== shown) {
        // 초점만 두고 아직 쓰지 않은 칸은 커서 자리를 지킨 채 글만 바꾼다.
        const caret = document.activeElement === area ? area.selectionStart : null;
        area.value = text;
        if (caret !== null) area.setSelectionRange(caret, caret);
      }
      shown = text;
      count(text.length);
    };

    const refresh = () => {
      const detail = this.detailCache.get(id);
      const latest = detail?.[kind];
      let draft = draftOf();
      if (draft && draft.text === latest) {
        this.setDraft(id, kind, undefined);
        draft = undefined;
      }
      if (!draft && latest !== undefined) base = latest;
      show(draft?.text ?? base);
      const path = detail?.[isMemory ? "memoryPath" : "instructionsPath"] ?? "";
      pathEl.textContent = path ? shortPath(path) : "";
      pathEl.title = path;
      badge.hidden = !draft;
      conflict.hidden = !(draft && latest !== undefined && latest !== draft.base);
    };

    const saveBtn = h("button", { class: "btn primary", type: "button" }, t("저장"));
    saveBtn.hidden = !control;
    const doSave = async () => {
      if (!control || saveBtn.disabled) return;
      const draft = draftOf();
      const text = draft?.text ?? base;
      const against = draft?.base ?? base;
      saveBtn.disabled = overBtn.disabled = loadBtn.disabled = true;
      try {
        // 화면이 아직 모르는 기록(반장의 memory-append)이 있을 수 있으니 쓰기 직전의 본문과 맞춰 본다.
        const latest = await get<ProjectDetailPayload>(`/api/projects/detail?id=${encodeURIComponent(id)}`);
        if (latest[kind] !== against && latest[kind] !== text) {
          this.docsEpoch += 1;
          this.detailCache.set(id, latest);
          this.deps.toast(t("저장하지 않았습니다"), conflictText, "var(--working)");
          return;
        }
        const res = await post<{ project?: ProjectSummary }>("/api/projects/docs", { id, kind, text });
        this.docsEpoch += 1;
        this.detailCache.set(id, { ...latest, [kind]: text, project: res.project ?? latest.project });
        // 저장하는 사이 더 적은 글은 방금 저장한 본문 위의 새 초안이다.
        const now = draftOf();
        if (now) this.setDraft(id, kind, now.text === text ? undefined : { text: now.text, base: text });
        this.deps.toast(t("저장했습니다"), fileName, "var(--accent)");
      } catch (e) {
        this.deps.toast(t("저장하지 못했습니다"), (e as Error).message, "var(--blocked)");
      } finally {
        saveBtn.disabled = overBtn.disabled = loadBtn.disabled = false;
        this.refreshDetail(id);
      }
    };
    saveBtn.addEventListener("click", () => void doSave());

    loadBtn.addEventListener("click", () => {
      this.setDraft(id, kind, undefined);
      refresh();
    });
    overBtn.addEventListener("click", () => {
      const draft = draftOf();
      const latest = this.detailCache.get(id)?.[kind];
      if (!draft || latest === undefined) return;
      // 지금 본 최신본까지만 덮는다. 그 사이 또 바뀌었으면 저장 직전 검사에서 다시 묻는다.
      this.setDraft(id, kind, { text: draft.text, base: latest });
      void doSave();
    });

    if (isMemory) {
      const toggleBtn = h("button", { class: "btn sm", type: "button" }, preview ? t("편집") : t("미리보기"));
      toggleBtn.addEventListener("click", () => {
        this.memoryPreview = !this.memoryPreview;
        this.renderBody();
      });
      const reloadBtn = h("button", { class: "btn sm", type: "button", title: t("반장이 적어 둔 최신 수첩을 다시 읽습니다") }, icon("refresh"));
      reloadBtn.addEventListener("click", () => {
        this.setDraft(id, kind, undefined);
        void this.ensureDetail(true);
      });
      viewActions.append(reloadBtn, toggleBtn);
    }

    if (area) {
      area.readOnly = !control;
      area.addEventListener("input", () => {
        shown = area.value;
        this.setDraft(id, kind, { text: area.value, base: draftOf()?.base ?? base });
        count(area.value.length);
        refresh();
      });
      area.addEventListener("keydown", (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
          e.preventDefault();
          void doSave();
        }
      });
    }

    refresh();
    this.detailRefresh = refresh;
    return h("div", { class: "proj-doc-wrap" }, headRow, conflict, preview ?? area!, ...(preview ? [] : [h("div", { class: "dlg-actions" }, saveBtn)]));
  }

  // ── 설정 & 저장소 탭 ───────────────────────────────────────────────────────────────────────────

  private buildSettingsView(project: ProjectSummary, snap: WorldSnapshot | undefined): HTMLElement {
    const control = this.canControl();
    const nameInput = h("input", { type: "text", maxlength: "80", required: "" });
    nameInput.value = project.name;
    nameInput.disabled = !control;
    const descInput = h("input", { type: "text", maxlength: "300" });
    descInput.value = project.description ?? "";
    descInput.disabled = !control;
    const { autoCheck, quietCheck, rows: reportRows } = reportChecks(project.autoReport, project.quietWorkerPush !== false, control);

    const repos: Array<{ path: string; label: string; defaultBase: string }> = project.repos.map((r) => ({
      path: r.path,
      label: r.label ?? "",
      defaultBase: r.defaultBase ?? "",
    }));
    const listEl = h("div", { class: "proj-repo-list" });
    const chipBtns = new Map<string, HTMLButtonElement>();
    const syncChips = () => {
      for (const [dir, btn] of chipBtns) btn.setAttribute("aria-pressed", String(repos.some((r) => r.path === dir)));
    };
    const renderRepos = () => {
      syncChips();
      if (repos.length === 0) {
        listEl.replaceChildren(h("p", { class: "proj-hint" }, t("묶인 집이 없습니다.")));
        return;
      }
      listEl.replaceChildren(
        ...repos.map((r, idx) => {
          const del = control ? h("button", { class: "btn icon sm", type: "button", title: t("제거"), "aria-label": t("제거") }, icon("close")) : null;
          del?.addEventListener("click", () => {
            repos.splice(idx, 1);
            renderRepos();
          });
          return h(
            "div",
            { class: "proj-repo-item" },
            h("b", {}, r.label || shortRepoChip(r.path, repos.map((x) => x.path))),
            h("span", { class: "mono" }, shortPath(r.path)),
            del,
          );
        }),
      );
    };
    renderRepos();

    const settingsCombo = dirCombo({ required: false, placeholder: "~/dev/…" });
    if (this.dlg && control) {
      settingsCombo.attach(this.dlg);
      this.activeCombos.push(settingsCombo);
    }
    const pathInput = settingsCombo.input;
    const labelInput = h("input", { type: "text", class: "proj-alias-in", maxlength: "40", placeholder: t("별칭 (선택)") });
    const addBtn = h("button", { class: "btn", type: "button" }, icon("plus"), h("span", {}, t("추가")));
    const pushRepo = (p: string, l = "") => {
      const clean = p.trim();
      if (!clean || repos.some((r) => r.path === clean)) return;
      repos.push({ path: clean, label: l.trim(), defaultBase: "" });
      renderRepos();
    };
    const toggleRepo = (dir: string) => {
      const idx = repos.findIndex((r) => r.path === dir);
      if (idx >= 0) {
        repos.splice(idx, 1);
        renderRepos();
      } else {
        pushRepo(dir);
      }
    };
    addBtn.addEventListener("click", () => {
      pushRepo(pathInput.value, labelInput.value);
      pathInput.value = "";
      labelInput.value = "";
      pathInput.focus();
    });
    enterAdds(pathInput, addBtn);
    enterAdds(labelInput, addBtn);

    // 상세 응답에 기대는 것은 이 안내뿐이다. 늦게 와도 폼은 그대로 두고 이 자리만 채운다.
    const mcpSlot = h("div", {});
    let mcpKey = "";
    const buildMcp = (detail: ProjectDetailPayload) => {
      const bunBin = detail.bunPath || "bun";
      const codexCmd = `codex mcp add agent-world-project --env AGENT_WORLD_PROJECT_ID=${project.id} -- ${bunBin} ${detail.mcpPath}`;
      const agyCmd = `agy mcp add agent-world-project --env AGENT_WORLD_PROJECT_ID=${project.id} -- ${bunBin} ${detail.mcpPath}`;
      const copyCmd = (label: string, cmd: string) => {
        const btn = h("button", { class: "btn sm", type: "button" }, icon("copy"), h("span", {}, label));
        btn.addEventListener("click", () => {
          void navigator.clipboard.writeText(cmd).then(
            () => this.deps.toast(t("복사했습니다"), label, "var(--accent)"),
            () => this.deps.toast(t("복사하지 못했습니다"), label, "var(--blocked)"),
          );
        });
        return btn;
      };
      return h(
        "details",
        { class: "proj-mcp-details" },
        h("summary", {}, t("반장 MCP 연결 안내 (선택)")),
        h("p", { class: "proj-hint" }, t("Claude Code 새 반장은 전역 설정을 건드리지 않고 세션 전용 --mcp-config 로 자동 연결됩니다. Codex·Antigravity 도 원하시면 아래 명령으로 MCP 를 등록하거나, 등록 없이 기본 CLI 를 그대로 쓰실 수 있습니다.")),
        h("div", { class: "proj-actions" }, copyCmd(t("Codex 등록 명령 복사"), codexCmd), copyCmd(t("AGY 등록 명령 복사"), agyCmd)),
      );
    };
    const refreshMcp = () => {
      const detail = this.detailCache.get(project.id);
      const nextKey = detail?.mcpPath ? `${detail.mcpPath}\0${detail.bunPath ?? ""}` : "";
      mcpSlot.hidden = !nextKey;
      if (!detail || !nextKey || nextKey === mcpKey) return;
      mcpKey = nextKey;
      mcpSlot.replaceChildren(buildMcp(detail));
    };
    refreshMcp();
    this.detailRefresh = refreshMcp;

    const suggestions = suggestedFolders(snap);
    const chips =
      control && suggestions.length > 0
        ? h(
            "div",
            { class: "proj-chips-wrap" },
            h("span", { class: "proj-chips-label" }, t("열려 있는 폴더:")),
            h(
              "div",
              { class: "proj-chips" },
              ...suggestions.map((dir) => {
                const active = repos.some((r) => r.path === dir);
                const btn = h("button", { class: "proj-chip", type: "button", title: dir, "aria-pressed": String(active) }, shortRepoChip(dir, suggestions));
                btn.addEventListener("click", () => toggleRepo(dir));
                chipBtns.set(dir, btn);
                return btn;
              }),
            ),
          )
        : null;

    const errEl = h("p", { class: "dlg-error" });
    errEl.hidden = true;
    const saveBtn = h("button", { class: "btn primary", type: "submit" }, t("설정 저장"));
    saveBtn.hidden = !control;

    let armedDelete = false;
    const deleteBtn = h("button", { class: "btn danger", type: "button" }, t("마을 없애기"));
    deleteBtn.hidden = !control;
    deleteBtn.addEventListener("click", async () => {
      if (!armedDelete) {
        armedDelete = true;
        deleteBtn.textContent = t("정말 없앨까요? (집·주민 유지)");
        return;
      }
      deleteBtn.disabled = true;
      try {
        await post("/api/projects/delete", { id: project.id });
        this.detailCache.delete(project.id);
        this.dropDrafts(project.id);
        this.selectedProjectId = null;
        store(LAST_PROJECT_KEY, null);
        this.deps.onActiveProjectChange?.(null);
        this.deps.toast(t("마을을 없앴습니다"), project.name, "var(--idle)");
        this.renderAll();
      } catch (e) {
        this.deps.toast(t("삭제하지 못했습니다"), (e as Error).message, "var(--blocked)");
        deleteBtn.disabled = false;
      }
    });

    const form = h(
      "form",
      { class: "proj-form" },
      h("label", { class: "field" }, h("span", {}, t("마을 이름")), nameInput),
      h("label", { class: "field" }, h("span", {}, t("설명")), descInput),
      ...reportRows,
      h(
        "div",
        { class: "field" },
        h("span", {}, t("묶인 집")),
        listEl,
        control ? h("div", { class: "proj-repo-add" }, settingsCombo.box, addBtn, labelInput) : null,
        control ? settingsCombo.list : null,
        chips,
      ),
      mcpSlot,
      errEl,
      h("div", { class: "dlg-actions proj-settings-foot" }, deleteBtn, saveBtn),
    );

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!control || saveBtn.disabled) return;
      if (pathInput.value.trim()) {
        pushRepo(pathInput.value, labelInput.value);
        pathInput.value = "";
        labelInput.value = "";
      }
      saveBtn.disabled = true;
      errEl.hidden = true;
      try {
        await post("/api/projects/update", {
          id: project.id,
          name: nameInput.value.trim(),
          description: descInput.value.trim(),
          repos,
          autoReport: autoCheck.checked,
          quietWorkerPush: quietCheck.checked,
        });
        this.deps.toast(t("마을 설정을 저장했습니다"), nameInput.value.trim(), "var(--accent)");
      } catch (err) {
        errEl.textContent = (err as Error).message;
        errEl.hidden = false;
      } finally {
        saveBtn.disabled = false;
      }
    });

    return form;
  }

  // ── 서버 액션 헬퍼 ─────────────────────────────────────────────────────────────────────────────

  private async assignCoordinator(projectId: string, paneId: string | null, sendBrief: boolean): Promise<void> {
    try {
      const res = await post<{ briefed?: boolean; briefError?: string }>("/api/projects/coordinator", { id: projectId, paneId, sendBrief });
      this.editingMemberPane = null;
      this.refreshOverview();
      if (paneId === null) {
        this.deps.toast(t("반장 지정을 해제했습니다"), "", "var(--idle)");
      } else if (res.briefError) {
        this.deps.toast(t("반장으로 세웠습니다 (안내 미전송)"), res.briefError, "var(--working)");
      } else {
        this.deps.toast(t("반장으로 세웠습니다"), sendBrief ? t("마을 안내를 보냈습니다.") : "", "var(--accent)");
      }
    } catch (e) {
      this.deps.toast(t("반장을 지정하지 못했습니다"), (e as Error).message, "var(--blocked)");
    }
  }

  private async updateMember(projectId: string, paneId: string, role: string, moveToProjectId?: string): Promise<void> {
    try {
      await post("/api/projects/members/update", { id: projectId, paneId, role, ...(moveToProjectId ? { moveToProjectId } : {}) });
      this.editingMemberPane = null;
      this.refreshOverview();
      this.deps.toast(t("주민 정보를 수정했습니다"), role || t("저장됨"), "var(--accent)");
    } catch (e) {
      this.deps.toast(t("주민 정보를 수정하지 못했습니다"), (e as Error).message, "var(--blocked)");
    }
  }

  private async removeMember(projectId: string, paneId: string): Promise<void> {
    try {
      await post("/api/projects/members/remove", { id: projectId, paneId });
      this.editingMemberPane = null;
      this.refreshOverview();
      this.deps.toast(t("마을에서 뺐습니다"), t("실제 주민은 그대로 유지됩니다."), "var(--idle)");
    } catch (e) {
      this.deps.toast(t("빼지 못했습니다"), (e as Error).message, "var(--blocked)");
    }
  }

  /** 주민의 세션을 끈다. annexId 를 주면 그 별채의 스페이스와 워크트리까지 닫는다. 마을 명단은 서버가 함께 고친다. */
  private async closeSession(paneId: string, title: string, annexId: string | undefined): Promise<void> {
    try {
      const res = await post<{ replaced?: boolean }>("/api/close", annexId ? { kind: "workspace", id: annexId, removeWorktree: true } : { kind: "pane", id: paneId });
      if (this.editingMemberPane === paneId) this.editingMemberPane = null;
      this.refreshOverview();
      this.deps.toast(
        annexId ? t("세션을 닫고 워크트리를 철거했습니다") : t("세션을 닫았습니다"),
        res.replaced ? t("{name} — 묶음의 본채라 그 자리에 빈 터미널을 남겼습니다.", { name: title }) : title,
        "var(--idle)",
      );
    } catch (e) {
      this.deps.toast(t("세션을 닫지 못했습니다"), (e as Error).message, "var(--blocked)");
    }
  }

  private async sendBrief(projectId: string, paneId: string, label: string): Promise<void> {
    try {
      await post("/api/projects/members/brief", { id: projectId, paneId });
      this.deps.toast(t("마을 규칙·수첩을 보냈습니다"), label, "var(--accent)");
    } catch (e) {
      const msg = e instanceof ApiError ? e.message : (e as Error).message;
      this.deps.toast(t("규칙·수첩을 보내지 못했습니다"), msg, "var(--blocked)");
    }
  }

  private async pruneOffline(projectId: string): Promise<void> {
    try {
      const res = await post<{ removed?: number }>("/api/projects/members/prune", { id: projectId });
      this.refreshOverview();
      this.deps.toast(t("종료된 주민을 정리했습니다"), t("{n}건 정리", { n: res.removed ?? 0 }), "var(--idle)");
    } catch (e) {
      this.deps.toast(t("정리하지 못했습니다"), (e as Error).message, "var(--blocked)");
    }
  }
}
