// 로컬 멀티저장소·멀티하네스 프로젝트 커맨드 센터 모달.
//
// 성능·배터리 원칙:
// - dialog.dlg.plan-dlg 클래스를 써서 휴대폰에서 열릴 때 뒤의 3D 장면·터미널 미리보기·로고 박자(setSolo)를 완전히 정지한다.
// - 닫혀 있는 동안 sync() 는 즉시 반환해 CPU 를 쓰지 않는다.
// - 열려 있는 동안에도 개요 시그니처가 직전과 같으면 DOM 을 건드리지 않으며, 지침·메모리·빠른 지시 입력란은 스냅샷에 쓸려 가지 않게 분리한다.
// - INSTRUCTIONS.md·MEMORY.md 본문은 창을 열거나 프로젝트를 바꿀 때만 /api/projects/detail 로 온디맨드 조회한다.
import type { AgentStatus, AgentView, ModelCatalog, ProjectRepo, ProjectSummary, WorldSnapshot } from "../shared/types.ts";
import { ApiError, get, post, uploadFile } from "./api.ts";
import { brandFor, brandTile, shortModelLabel } from "./brands.ts";
import { dirCombo } from "./dir-combo.ts";
import { STATUS_VAR, growCompose, h, icon, prose, store, stored } from "./dom.ts";
import { STATUS_LABEL, bubbleText, fileSize, inRepo, shortPath, statusAge } from "./format.ts";
import { t } from "./i18n.ts";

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
type SubMode = null | "attach" | "spawn-worker" | "spawn-coord";

const LAST_PROJECT_KEY = "agent-world.project-last";
const INSTRUCTIONS_MAX = 16_000;
const MEMORY_MAX = 32_000;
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

export class ProjectsModal {
  private dlg: HTMLDialogElement | undefined;
  private selectedProjectId: string | null = stored(LAST_PROJECT_KEY);
  private tab: TabKey = "overview";
  private creating = false;
  private subMode: SubMode = null;
  private editingMemberPane: string | null = null;
  private memoryPreview = true;
  private detailCache = new Map<string, ProjectDetailPayload>();
  /** 생성 직후 SSE 패치가 도착하기 전에도 즉시 개요 탭을 그리기 위한 직전 응답 캐시. */
  private pendingProject: ProjectSummary | undefined;
  private loadingDetail = false;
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
  private overviewSig = "";
  private composePaneId: string | undefined;
  private composeInput: HTMLTextAreaElement | undefined;
  private composeSendBtn: HTMLButtonElement | undefined;
  private coordReplyExpanded = false;
  private pendingFiles: PendingAttachment[] = [];
  private docsDraft = new Map<string, { instructions?: string; memory?: string }>();

  constructor(private readonly deps: ProjectsCallbacks) {}

  get isOpen(): boolean {
    return this.dlg !== undefined && this.dlg.open;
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
    this.subMode = opts?.subMode ?? null;
    this.editingMemberPane = null;
    this.coordReplyExpanded = false;
    this.clearPendingFiles();
    this.overviewSig = "";

    if (this.dlg) {
      this.renderAll();
      if (!this.dlg.open) this.dlg.showModal();
      void this.ensureDetail(false);
      return;
    }

    const select = h("select", { class: "proj-select", "aria-label": t("마을 선택") });
    select.addEventListener("change", () => {
      this.selectedProjectId = select.value || null;
      if (this.selectedProjectId) store(LAST_PROJECT_KEY, this.selectedProjectId);
      this.creating = false;
      this.subMode = null;
      this.editingMemberPane = null;
      this.overviewSig = "";
      this.renderAll();
      void this.ensureDetail(false);
    });

    const newBtn = h("button", { class: "btn proj-new-btn", type: "button", title: t("새 마을 만들기") }, icon("plus"), h("span", {}, t("새 마을")));
    newBtn.addEventListener("click", () => {
      this.creating = !this.creating || (this.deps.snapshot()?.projects?.length ?? 0) === 0;
      this.subMode = null;
      this.editingMemberPane = null;
      this.overviewSig = "";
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
    const dlg = h("dialog", { class: "dlg plan-dlg proj-dlg" }, head, tabBar, contentEl);
    dlg.addEventListener("click", (e) => {
      if (e.target === dlg) this.close();
    });
    dlg.addEventListener("close", () => {
      dlg.remove();
      this.clearPendingFiles();
      this.coordReplyExpanded = false;
      this.dlg = undefined;
      this.headTitle = undefined;
      this.projectSelect = undefined;
      this.newBtn = undefined;
      this.tabBar = undefined;
      this.contentEl = undefined;
      this.overviewLiveEl = undefined;
      this.composeInput = undefined;
      this.composeSendBtn = undefined;
      this.composePaneId = undefined;
      this.overviewSig = "";
    });

    this.dlg = dlg;
    this.headTitle = headTitle;
    this.projectSelect = select;
    this.newBtn = newBtn;
    this.tabBar = tabBar;
    this.contentEl = contentEl;
    document.body.append(dlg);
    dlg.showModal();
    this.renderAll();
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
      this.subMode = null;
      this.editingMemberPane = null;
      this.overviewSig = "";
      this.renderAll();
      return;
    }
    this.syncSelect(projects);
    if (this.creating || this.tab !== "overview") return;
    const project = this.currentProject(snapshot);
    if (!project) return;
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
    if (this.loadingDetail) return cached;
    this.loadingDetail = true;
    try {
      const detail = await get<ProjectDetailPayload>(`/api/projects/detail?id=${encodeURIComponent(project.id)}`);
      this.detailCache.set(project.id, detail);
      if (this.isOpen && !this.creating && (this.tab === "instructions" || this.tab === "memory" || this.tab === "settings")) {
        this.renderBody();
      }
      return detail;
    } catch (e) {
      this.deps.toast(t("마을 문서를 읽지 못했습니다"), (e as Error).message, "var(--blocked)");
      return cached;
    } finally {
      this.loadingDetail = false;
    }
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
    const hideSelect = projects.length === 0 || this.creating;
    if (sel) {
      sel.hidden = hideSelect;
      const sig = projects.map((p) => `${p.id}:${p.name}`).join("\n");
      if (sel.dataset.sig !== sig) {
        sel.dataset.sig = sig;
        sel.replaceChildren(...projects.map((p) => h("option", { value: p.id }, p.name)));
      }
      if (this.selectedProjectId && sel.value !== this.selectedProjectId) {
        sel.value = this.selectedProjectId;
      }
    }
    if (this.headTitle) this.headTitle.toggleAttribute("data-solo", hideSelect);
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
          this.subMode = null;
          this.editingMemberPane = null;
          this.overviewSig = "";
          this.renderTabs();
          this.renderBody();
          if (item.key === "instructions" || item.key === "memory" || item.key === "settings") void this.ensureDetail(false);
        });
        return btn;
      }),
    );
  }

  private renderBody(): void {
    const body = this.contentEl;
    if (!body) return;
    this.overviewLiveEl = undefined;
    this.composeInput = undefined;
    this.composeSendBtn = undefined;
    this.composePaneId = undefined;

    const snap = this.deps.snapshot();
    if (this.creating || !this.currentProject(snap)) {
      body.replaceChildren(this.buildCreateView(snap));
      return;
    }
    const project = this.currentProject(snap)!;
    switch (this.tab) {
      case "overview": {
        const live = h("div", { class: "proj-live" });
        this.overviewLiveEl = live;
        this.overviewSig = "";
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
    const autoCheck = h("input", { type: "checkbox" });
    autoCheck.checked = true;
    const quietCheck = h("input", { type: "checkbox" });
    quietCheck.checked = true;
    const insInput = h("textarea", {
      rows: "5",
      maxlength: String(INSTRUCTIONS_MAX),
      placeholder: t("반장과 모든 주민이 공통으로 지켜야 할 아키텍처·규칙·협업 원칙을 적어 두세요 (선택)"),
    });

    const repoRows: Array<{ path: string; label: string; defaultBase: string }> = [];
    const repoListEl = h("div", { class: "proj-repo-list" });
    const repoCombo = dirCombo({ required: false, placeholder: "~/dev/…" });
    if (this.dlg) repoCombo.attach(this.dlg);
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
    repoPathInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        addRepoBtn.click();
      }
    });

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
      h("label", { class: "check" }, autoCheck, h("span", {}, t("주민이 완료되거나 확인 필요로 바뀌면 반장에게 자동 보고"))),
      h("label", { class: "check" }, quietCheck, h("span", {}, t("반장이 온라인이면 마을 주민의 일반 완료 푸시 알림 억제 (폰·워치 배터리 절약)"))),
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

  private computeOverviewSig(project: ProjectSummary, snap: WorldSnapshot): string {
    const byId = new Map(snap.agents.map((a) => [a.id, a]));
    const agentPart = (id: string | undefined): string => {
      if (!id) return "-";
      const a = byId.get(id);
      if (!a) return `${id}:offline`;
      return `${a.id}:${a.status}:${a.title}:${a.model ?? ""}:${a.branch ?? ""}:${a.activity?.text ?? ""}:${(a.lastReply ?? "").length}:${(a.lastReply ?? "").slice(-40)}:${a.pending?.detail ?? ""}:${a.plan ?? 0}`;
    };
    const membersPart = project.members.map((m) => `${m.paneId}:${m.role ?? ""}:${m.briefedAt ?? 0}:${agentPart(m.paneId)}`).join("|");
    // 편입·승격 폼이 열려 있으면 후보 에이전트 목록 변화도 시그니처에 넣는다.
    const candidatesPart = this.subMode ? snap.agents.map((a) => `${a.id}:${a.title}:${a.workspaceLabel}`).join(",") : "";
    const filesPart = this.pendingFiles.map((f) => `${f.name}:${f.size}`).join(",");
    return `${project.id}\0${project.updatedAt}\0${project.autoReport ? 1 : 0}\0${project.quietWorkerPush !== false ? 1 : 0}\0${this.subMode ?? ""}\0${this.editingMemberPane ?? ""}\0${this.coordReplyExpanded ? 1 : 0}\0${filesPart}\0${snap.control ? 1 : 0}\0${agentPart(project.coordinatorPaneId)}\0${membersPart}\0${candidatesPart}`;
  }

  private renderOverviewLive(project: ProjectSummary, snap: WorldSnapshot): void {
    const root = this.overviewLiveEl;
    if (!root) return;
    const sig = this.computeOverviewSig(project, snap);
    if (sig === this.overviewSig) return;
    this.overviewSig = sig;

    // 코디네이터 빠른 지시 입력란에 치고 있던 글과 초점은 리렌더 사이에 보존한다.
    const savedDraft = this.composePaneId === project.coordinatorPaneId ? (this.composeInput?.value ?? "") : "";
    const hadFocus = this.composeInput !== undefined && document.activeElement === this.composeInput;

    const byId = new Map(snap.agents.map((a) => [a.id, a]));
    const control = this.canControl();
    const sections: HTMLElement[] = [];

    // 상단 메타 요약(연결 저장소 칩 + 자동 보고 상태)
    const repoChips = project.repos.map((r) => h("span", { class: "proj-repo-badge", title: r.path }, repoDisplay(r)));
    const autoBadge = h(
      "span",
      { class: `proj-flag ${project.autoReport ? "on" : ""}` },
      project.autoReport ? t("자동 보고 켜짐") : t("자동 보고 꺼짐"),
    );
    sections.push(
      h(
        "div",
        { class: "proj-meta" },
        project.description ? h("p", { class: "proj-desc" }, project.description) : null,
        h("div", { class: "proj-meta-row" }, ...repoChips, autoBadge),
      ),
    );

    // 1. 코디네이터 섹션
    sections.push(this.buildCoordinatorSection(project, byId, snap, control, savedDraft, hadFocus));

    // 2. 소속 워커 Overview 섹션
    sections.push(this.buildWorkersSection(project, byId, snap, control));

    root.replaceChildren(...sections);
    if (hadFocus && this.composeInput) {
      this.composeInput.focus();
      const end = this.composeInput.value.length;
      this.composeInput.setSelectionRange(end, end);
    }
  }

  private buildCoordinatorSection(
    project: ProjectSummary,
    byId: ReadonlyMap<string, AgentView>,
    snap: WorldSnapshot,
    control: boolean,
    savedDraft: string,
    _hadFocus: boolean,
  ): HTMLElement {
    const coord = project.coordinatorPaneId ? byId.get(project.coordinatorPaneId) : undefined;
    const section = h("section", { class: "proj-card proj-coord" });

    const headActions = h("div", { class: "proj-actions" });
    if (control) {
      if (coord) {
        const openBtn = h("button", { class: "btn sm", type: "button" }, t("열기"));
        openBtn.addEventListener("click", () => {
          this.close();
          this.deps.selectAgent(coord.id);
        });
        const termBtn = coord.paneId ? h("button", { class: "btn sm", type: "button" }, t("터미널")) : null;
        termBtn?.addEventListener("click", () => {
          if (!coord.paneId) return;
          this.close();
          this.deps.openTerminal(coord.paneId);
        });
        const briefBtn = h("button", { class: "btn sm", type: "button", title: t("반장에게 마을 규칙·수첩·CLI 안내를 다시 보냅니다") }, t("안내"));
        briefBtn.addEventListener("click", () => void this.sendBrief(project.id, coord.id, coord.title));
        const clearBtn = h("button", { class: "btn sm ghost", type: "button" }, t("해제"));
        clearBtn.addEventListener("click", () => void this.assignCoordinator(project.id, null, false));
        headActions.append(openBtn, ...(termBtn ? [termBtn] : []), briefBtn, clearBtn);
      } else {
        const spawnBtn = h("button", { class: "btn sm primary", type: "button" }, icon("plus"), h("span", {}, t("새 반장")));
        spawnBtn.addEventListener("click", () => {
          this.subMode = this.subMode === "spawn-coord" ? null : "spawn-coord";
          this.overviewSig = "";
          this.renderOverviewLive(project, snap);
        });
        headActions.append(spawnBtn);
      }
    }

    section.append(
      h(
        "div",
        { class: "proj-sec-head" },
        h("h4", {}, icon("compass"), h("span", {}, t("반장"))),
        headActions,
      ),
    );

    if (coord) {
      const tile = brandTile(coord.vendor, 28, false, coord);
      const statusBadge = h("span", { class: "proj-status" }, STATUS_LABEL[coord.status]);
      statusBadge.style.setProperty("--c", STATUS_VAR[coord.status]);
      const metaParts = [
        coord.workspaceLabel,
        coord.model ? shortModelLabel(coord.vendor, coord.model) : brandFor(coord.vendor).name,
        coord.branch,
        statusAge(coord),
      ].filter(Boolean);
      const hasFullReply = Boolean(coord.lastReply && coord.lastReply.trim().length > 0);
      const preview =
        coord.status === "working" || coord.status === "blocked"
          ? bubbleText(coord) ?? coord.lastReply?.slice(0, 260) ?? ""
          : coord.lastReply?.slice(0, 320) ?? "";

      // 코디네이터가 플랜·아티팩트·질문/권한 대기 중이면 모달 안에서 바로 처리할 수 있는 배너를 띄운다.
      if (coord.status === "blocked" || coord.plan || (coord.artifact && !coord.artifactAnswered)) {
        const alertActions = h("div", { class: "proj-actions" });
        if (coord.plan && this.deps.openPlan) {
          const btn = h("button", { class: "btn sm primary", type: "button" }, t("플랜 읽기"));
          btn.addEventListener("click", () => this.deps.openPlan?.(coord));
          alertActions.append(btn);
        } else if (coord.artifact && !coord.artifactAnswered && this.deps.openArtifact) {
          const btn = h("button", { class: "btn sm primary", type: "button" }, t("아티팩트 읽기"));
          btn.addEventListener("click", () => this.deps.openArtifact?.(coord));
          alertActions.append(btn);
        }
        if (coord.status === "blocked") {
          const ansBtn = h("button", { class: "btn sm primary", type: "button" }, t("질문·권한 답하기"));
          ansBtn.addEventListener("click", () => {
            this.close();
            this.deps.selectAgent(coord.id);
          });
          alertActions.append(ansBtn);
        }
        const alertMsg =
          coord.status === "blocked"
            ? bubbleText(coord) ?? t("반장이 확인을 기다리고 있습니다.")
            : coord.plan
              ? t("반장이 플랜 승인을 기다리고 있습니다.")
              : t("반장이 새 아티팩트를 남겼습니다.");
        section.append(h("div", { class: "proj-alert" }, icon("info"), h("span", {}, alertMsg), alertActions));
      }

      const replyControls = hasFullReply
        ? h(
            "div",
            { class: "proj-reply-bar" },
            (() => {
              const toggle = h("button", { class: "btn sm ghost", type: "button" }, this.coordReplyExpanded ? t("응답 접기") : t("응답 전문 펼치기"));
              toggle.addEventListener("click", () => {
                this.coordReplyExpanded = !this.coordReplyExpanded;
                this.overviewSig = "";
                this.renderOverviewLive(project, snap);
              });
              return toggle;
            })(),
            this.deps.openReply
              ? (() => {
                  const big = h("button", { class: "btn sm ghost", type: "button" }, t("큰 창에서 읽기"));
                  big.addEventListener("click", () => this.deps.openReply?.(coord));
                  return big;
                })()
              : null,
          )
        : null;

      section.append(
        h(
          "div",
          { class: "proj-coord-info" },
          h(
            "div",
            { class: "proj-person-head" },
            tile,
            h("b", { class: "proj-person-name" }, coord.title),
            statusBadge,
          ),
          h("div", { class: "proj-sub" }, metaParts.join(" · ")),
          !this.coordReplyExpanded && preview ? h("p", { class: "proj-preview" }, preview) : null,
          this.coordReplyExpanded && coord.lastReply ? h("div", { class: "prose proj-reply-full" }, prose(coord.lastReply)) : null,
          replyControls,
        ),
      );

      if (control && coord.paneId) {
        const fileInput = h("input", { type: "file", multiple: "", hidden: "" });
        const attachBtn = h("button", { class: "btn icon sm", type: "button", title: t("파일 붙이기 — 입력창에 붙여넣거나 끌어다 놓아도 됩니다"), "aria-label": t("파일 붙이기") }, icon("plus"));
        attachBtn.addEventListener("click", () => fileInput.click());
        fileInput.addEventListener("change", () => {
          if (fileInput.files && this.addPendingFiles(fileInput.files)) {
            this.overviewSig = "";
            this.renderOverviewLive(project, snap);
          }
          fileInput.value = "";
        });

        const input = h("textarea", {
          class: "proj-compose-in",
          rows: "2",
          placeholder: touchFirst.matches
            ? t("반장에게 조언을 구하거나 목표를 지시하세요…")
            : t("반장에게 조언을 구하거나 목표를 지시하세요… (Enter 전송 · Shift+Enter 줄바꿈)"),
        });
        input.value = savedDraft;
        const sendBtn = h("button", { class: "btn primary", type: "button" }, t("보내기"));
        const doSend = async () => {
          const text = input.value.trim();
          if ((!text && this.pendingFiles.length === 0) || !coord.paneId || sendBtn.disabled) return;
          sendBtn.disabled = true;
          try {
            const uploadedIds: string[] = [];
            for (const item of this.pendingFiles) {
              const savedId = await uploadFile(coord.paneId, item.file, item.name);
              uploadedIds.push(savedId);
            }
            await post("/api/prompt", { paneId: coord.paneId, text, ...(uploadedIds.length > 0 ? { files: uploadedIds } : {}) });
            input.value = "";
            growCompose(input);
            if (this.pendingFiles.length > 0) {
              this.clearPendingFiles();
              this.overviewSig = "";
              this.renderOverviewLive(project, snap);
            }
            this.deps.toast(t("반장에게 보냈습니다"), coord.title, "var(--accent)");
          } catch (e) {
            this.deps.toast(t("지시를 보내지 못했습니다"), (e as Error).message, "var(--blocked)");
          } finally {
            sendBtn.disabled = false;
          }
        };
        sendBtn.addEventListener("click", () => void doSend());
        input.addEventListener("input", () => growCompose(input));
        input.addEventListener("paste", (e) => {
          const files = [...(e.clipboardData?.files ?? [])];
          if (files.length === 0) return;
          e.preventDefault();
          if (this.addPendingFiles(files)) {
            this.overviewSig = "";
            this.renderOverviewLive(project, snap);
          }
        });
        input.addEventListener("dragover", (e) => {
          if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
        });
        input.addEventListener("drop", (e) => {
          const files = [...(e.dataTransfer?.files ?? [])];
          if (files.length === 0) return;
          e.preventDefault();
          if (this.addPendingFiles(files)) {
            this.overviewSig = "";
            this.renderOverviewLive(project, snap);
          }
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

        if (this.pendingFiles.length > 0) {
          const strip = h(
            "div",
            { class: "proj-files" },
            ...this.pendingFiles.map((item, idx) => {
              const del = h("button", { class: "btn icon sm", type: "button", title: t("제거"), "aria-label": t("제거") }, icon("close"));
              del.addEventListener("click", () => {
                const removed = this.pendingFiles.splice(idx, 1)[0];
                if (removed?.url) URL.revokeObjectURL(removed.url);
                this.overviewSig = "";
                this.renderOverviewLive(project, snap);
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
          section.append(strip);
        }
        section.append(h("div", { class: "proj-compose" }, fileInput, attachBtn, input, sendBtn));
      }
    } else {
      const offlineNote = project.coordinatorPaneId
        ? h("p", { class: "proj-hint" }, t("지정된 반장({pane})이 현재 실행 중이 아닙니다. 아래에서 다른 주민을 반장으로 세우거나 새 반장을 띄워 주세요.", { pane: project.coordinatorPaneId }))
        : h("p", { class: "proj-hint" }, t("아직 반장이 없습니다. 이미 있는 주민을 반장으로 세우거나 새 반장을 띄우면, 한 창에서 조언과 병렬 지시를 주고받을 수 있습니다."));
      section.append(offlineNote);

      if (control) {
        // 기존 세션 즉시 승격 폼
        const candidates = snap.agents.filter((a) => Boolean(a.paneId));
        if (candidates.length > 0) {
          const sel = h("select", { class: "proj-inline-select" });
          for (const a of candidates) {
            sel.append(h("option", { value: a.paneId! }, `${a.title} (${a.workspaceLabel} · ${brandFor(a.vendor).name})`));
          }
          const briefCheck = h("input", { type: "checkbox" });
          briefCheck.checked = true;
          const promoteBtn = h("button", { class: "btn", type: "button" }, t("반장으로 세우기"));
          promoteBtn.addEventListener("click", () => {
            if (!sel.value) return;
            void this.assignCoordinator(project.id, sel.value, briefCheck.checked);
          });
          section.append(
            h(
              "div",
              { class: "proj-promote-row" },
              sel,
              h("label", { class: "check inline" }, briefCheck, h("span", {}, t("안내 보내기"))),
              promoteBtn,
            ),
          );
        }
        if (this.subMode === "spawn-coord") {
          section.append(this.buildSpawnForm(project, true));
        }
      }
    }

    return section;
  }

  private buildWorkersSection(
    project: ProjectSummary,
    byId: ReadonlyMap<string, AgentView>,
    snap: WorldSnapshot,
    control: boolean,
  ): HTMLElement {
    const section = h("section", { class: "proj-card proj-workers" });
    const offlineCount = project.members.filter((m) => !byId.has(m.paneId)).length;

    const actions = h("div", { class: "proj-actions" });
    if (control) {
      const attachBtn = h("button", { class: "btn sm", type: "button", title: t("기존 주민을 이 마을에 합류시킵니다") }, icon("plus"), h("span", {}, t("합류")));
      attachBtn.addEventListener("click", () => {
        this.subMode = this.subMode === "attach" ? null : "attach";
        this.overviewSig = "";
        this.renderOverviewLive(project, snap);
      });
      const spawnBtn = h("button", { class: "btn sm primary", type: "button", title: t("이 마을에 새 주민을 띄웁니다") }, icon("plus"), h("span", {}, t("새 주민")));
      spawnBtn.addEventListener("click", () => {
        this.subMode = this.subMode === "spawn-worker" ? null : "spawn-worker";
        this.overviewSig = "";
        this.renderOverviewLive(project, snap);
      });
      actions.append(attachBtn, spawnBtn);
      if (offlineCount > 0) {
        const pruneBtn = h("button", { class: "btn sm ghost", type: "button" }, t("종료된 주민 정리 ({n})", { n: offlineCount }));
        pruneBtn.addEventListener("click", () => void this.pruneOffline(project.id));
        actions.append(pruneBtn);
      }
    }

    section.append(
      h(
        "div",
        { class: "proj-sec-head" },
        h("h4", {}, icon("people"), h("span", {}, t("마을 주민 ({n})", { n: project.members.length }))),
        actions,
      ),
    );

    if (control && this.subMode === "attach") {
      section.append(this.buildAttachForm(project, snap));
    } else if (control && this.subMode === "spawn-worker") {
      section.append(this.buildSpawnForm(project, false));
    }

    if (project.members.length === 0) {
      section.append(
        h("p", { class: "proj-hint" }, t("아직 합류한 주민이 없습니다. 이미 열려 있는 집의 주민을 합류시키거나 새 주민을 추가해 보세요.")),
      );
      return section;
    }

    const sorted = [...project.members].sort((a, b) => {
      const sa = byId.get(a.paneId)?.status ?? "offline";
      const sb = byId.get(b.paneId)?.status ?? "offline";
      return WORKER_STATUS_RANK[sa] - WORKER_STATUS_RANK[sb] || a.joinedAt - b.joinedAt;
    });

    const list = h("div", { class: "proj-worker-list" });
    const otherProjects = (snap.projects ?? []).filter((p) => p.id !== project.id);

    for (const member of sorted) {
      const agent = byId.get(member.paneId);
      const status: AgentStatus | "offline" = agent?.status ?? "offline";
      const row = h("div", { class: `proj-worker ${status === "offline" ? "offline" : ""}` });

      const statusBadge = h("span", { class: "proj-status" }, status === "offline" ? t("종료됨") : STATUS_LABEL[status]);
      statusBadge.style.setProperty("--c", status === "offline" ? "var(--idle)" : STATUS_VAR[status]);

      const tile = agent ? brandTile(agent.vendor, 20, false, agent) : h("span", { class: "proj-offline-dot" });
      const titleLine = h(
        "div",
        { class: "proj-person-head" },
        tile,
        h(
          "div",
          { class: "proj-worker-title" },
          h("b", {}, agent?.title ?? member.paneId),
          member.role ? h("span", { class: "proj-role" }, member.role) : null,
        ),
        statusBadge,
      );

      const metaParts = agent
        ? [
            agent.workspaceLabel,
            agent.branch,
            agent.model ? shortModelLabel(agent.vendor, agent.model) : brandFor(agent.vendor).name,
            statusAge(agent),
          ].filter(Boolean)
        : [t("현재 실행 중이 아닌 주민")];
      const doing =
        agent && (agent.status === "working" || agent.status === "blocked")
          ? bubbleText(agent)
          : agent?.lastReply?.replace(/\s+/g, " ").trim().slice(0, 140);

      const rowBtns = h("div", { class: "proj-worker-btns" });
      if (agent) {
        const openBtn = h("button", { class: "btn sm", type: "button" }, t("열기"));
        openBtn.addEventListener("click", () => {
          this.close();
          this.deps.selectAgent(agent.id);
        });
        rowBtns.append(openBtn);

        if (inRepo(agent, snap)) {
          const diffBtn = h("button", { class: "btn sm", type: "button", title: t("변경 읽기 (G)") }, t("변경"));
          diffBtn.addEventListener("click", () => {
            this.close();
            this.deps.openDiff(agent);
          });
          rowBtns.append(diffBtn);
        }
      }

      const managing = control && this.editingMemberPane === member.paneId;
      if (control) {
        const editBtn = h(
          "button",
          { class: "btn sm ghost", type: "button", "aria-expanded": String(managing) },
          managing ? t("닫기") : t("관리"),
        );
        editBtn.addEventListener("click", () => {
          this.editingMemberPane = managing ? null : member.paneId;
          this.overviewSig = "";
          this.renderOverviewLive(project, snap);
        });
        rowBtns.append(editBtn);
      }

      row.append(
        h(
          "div",
          { class: "proj-worker-main" },
          h("div", { class: "proj-worker-info" }, titleLine, h("div", { class: "proj-sub" }, metaParts.join(" · ")), doing ? h("div", { class: "proj-doing" }, doing) : null),
          rowBtns,
        ),
      );

      // 인라인 관리 패널(역할 변경 · 마을 이동 · 규칙/수첩 전달 · 반장 지정 · 마을에서 빼기)
      if (managing) {
        const roleInput = h("input", { type: "text", maxlength: "80", placeholder: t("역할 (예: 백엔드 API, 리뷰어)") });
        roleInput.value = member.role ?? "";
        const moveSelect = otherProjects.length > 0 ? h("select", {}) : null;
        if (moveSelect) {
          moveSelect.append(h("option", { value: "" }, t("현재 마을 유지")));
          for (const p of otherProjects) moveSelect.append(h("option", { value: p.id }, t("{name}(으)로 이동", { name: p.name })));
        }
        const saveBtn = h("button", { class: "btn sm primary", type: "button" }, t("저장"));
        saveBtn.addEventListener("click", () =>
          void this.updateMember(project.id, member.paneId, roleInput.value, moveSelect?.value || undefined),
        );
        const briefBtn = agent?.paneId
          ? h("button", { class: "btn sm", type: "button", title: t("마을 규칙과 수첩 내용을 이 주민에게 1회 보냅니다") }, t("규칙·수첩 전달"))
          : null;
        briefBtn?.addEventListener("click", () => {
          if (agent?.paneId) void this.sendBrief(project.id, agent.paneId, agent.title);
        });
        const promoteBtn = agent?.paneId ? h("button", { class: "btn sm", type: "button" }, t("반장으로 세우기")) : null;
        promoteBtn?.addEventListener("click", () => void this.assignCoordinator(project.id, member.paneId, true));
        const removeBtn = h("button", { class: "btn sm ghost", type: "button", title: t("주민은 끄지 않고 마을 목록에서만 뺍니다") }, t("마을에서 빼기"));
        removeBtn.addEventListener("click", () => void this.removeMember(project.id, member.paneId));
        row.append(
          h(
            "div",
            { class: "proj-member-edit" },
            h("div", { class: "proj-member-fields" }, roleInput, moveSelect, saveBtn),
            h("div", { class: "proj-member-actions" }, briefBtn, promoteBtn, removeBtn),
          ),
        );
      }

      list.append(row);
    }

    section.append(list);
    return section;
  }

  // ── 기존 세션 일괄 편입 폼 ─────────────────────────────────────────────────────────────────────

  private buildAttachForm(project: ProjectSummary, snap: WorldSnapshot): HTMLElement {
    const memberIds = new Set(project.members.map((m) => m.paneId));
    const candidates = snap.agents.filter((a) => Boolean(a.paneId) && a.id !== project.coordinatorPaneId && !memberIds.has(a.id));

    if (candidates.length === 0) {
      return h("div", { class: "proj-subpanel" }, h("p", { class: "proj-hint" }, t("합류할 수 있는 다른 주민이 없습니다.")));
    }

    const picks = new Map<string, { checked: boolean; check: HTMLInputElement; roleInput: HTMLInputElement; workspaceId: string }>();
    const byHouse = new Map<string, { label: string; panes: string[] }>();
    const list = h("div", { class: "proj-pick-list" });
    for (const a of candidates) {
      const check = h("input", { type: "checkbox" });
      const roleInput = h("input", { type: "text", class: "proj-role-in", maxlength: "80", placeholder: t("역할 (선택)") });
      roleInput.hidden = true;
      picks.set(a.paneId!, { checked: false, check, roleInput, workspaceId: a.workspaceId });
      const house = byHouse.get(a.workspaceId) ?? { label: a.workspaceLabel, panes: [] };
      house.panes.push(a.paneId!);
      byHouse.set(a.workspaceId, house);
      check.addEventListener("change", () => {
        const p = picks.get(a.paneId!);
        if (p) p.checked = check.checked;
        roleInput.hidden = !check.checked;
      });
      const label = h(
        "label",
        { class: "proj-pick-row" },
        check,
        brandTile(a.vendor, 20, false, a),
        h("span", { class: "proj-pick-name" }, h("b", {}, a.title), h("small", {}, `${a.workspaceLabel}${a.branch ? ` · ${a.branch}` : ""}`)),
      );
      list.append(h("div", { class: "proj-pick-item" }, label, roleInput));
    }

    // 집(워크스페이스) 단위 원클릭 일괄 선택 칩
    const houseChips =
      byHouse.size > 0
        ? h(
            "div",
            { class: "proj-chips-wrap" },
            h("span", { class: "proj-chips-label" }, t("집 단위로 고르기:")),
            h(
              "div",
              { class: "proj-chips" },
              ...[...byHouse.values()].map((house) => {
                const btn = h("button", { class: "proj-chip", type: "button", "aria-pressed": "false" }, t("{name} ({n}명)", { name: house.label, n: house.panes.length }));
                btn.addEventListener("click", () => {
                  const allSelected = house.panes.every((id) => picks.get(id)?.checked);
                  const next = !allSelected;
                  for (const id of house.panes) {
                    const p = picks.get(id);
                    if (!p) continue;
                    p.checked = next;
                    p.check.checked = next;
                    p.roleInput.hidden = !next;
                  }
                  btn.setAttribute("aria-pressed", String(next));
                });
                return btn;
              }),
            ),
          )
        : null;

    const briefCheck = h("input", { type: "checkbox" });
    briefCheck.checked = false;
    const submitBtn = h("button", { class: "btn sm primary", type: "button" }, t("선택한 주민 합류"));
    const cancelBtn = h("button", { class: "btn sm", type: "button" }, t("닫기"));
    cancelBtn.addEventListener("click", () => {
      this.subMode = null;
      this.overviewSig = "";
      this.renderOverviewLive(project, snap);
    });

    submitBtn.addEventListener("click", async () => {
      const members: Array<{ paneId: string; role?: string }> = [];
      for (const [paneId, info] of picks) {
        if (!info.checked) continue;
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
        this.subMode = null;
        this.overviewSig = "";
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
    const repoSelect = h("select", {});
    for (const r of project.repos) {
      repoSelect.append(h("option", { value: r.path }, `${repoDisplay(r)} (${shortPath(r.path)})`));
    }
    const worktreeCheck = h("input", { type: "checkbox" });
    worktreeCheck.checked = !asCoordinator;
    const branchInput = h("input", { type: "text", maxlength: "120", placeholder: t("새 브랜치 이름 (비우면 자동)") });
    const baseInput = h("input", { type: "text", maxlength: "120", placeholder: t("기준 브랜치 (선택)") });
    const roleInput = h("input", { type: "text", maxlength: "80", placeholder: t("역할 (예: 백엔드 API, 프론트 UI)") });
    const kindSelect = h("select", {});
    const modelSelect = h("select", {});
    const effortSelect = h("select", {});
    const promptInput = h("textarea", {
      rows: "3",
      placeholder: asCoordinator
        ? t("반장에게 넘길 첫 목표나 논의 주제 (선택)")
        : t("이 주민이 수행할 첫 작업 지시 (마을 규칙·수첩이 자동으로 함께 실립니다)"),
    });
    const errEl = h("p", { class: "dlg-error" });
    errEl.hidden = true;

    const wtRow = h("div", { class: "field-pair" }, h("label", { class: "field" }, h("span", {}, t("브랜치")), branchInput), h("label", { class: "field" }, h("span", {}, t("기준 브랜치")), baseInput));
    wtRow.hidden = !worktreeCheck.checked;
    worktreeCheck.addEventListener("change", () => {
      wtRow.hidden = !worktreeCheck.checked;
    });

    const loadModelsFor = async (kind: string) => {
      const cat = await this.catalog(kind);
      modelSelect.replaceChildren(h("option", { value: "" }, t("기본 모델")));
      for (const m of cat?.models ?? []) modelSelect.append(h("option", { value: m.id }, m.label));
      const fillEfforts = () => {
        const chosen = cat?.models.find((m) => m.id === modelSelect.value);
        const levels = chosen ? chosen.efforts : (cat?.efforts ?? []);
        effortSelect.replaceChildren(h("option", { value: "" }, t("기본 Effort")));
        for (const lv of levels) effortSelect.append(h("option", { value: lv }, lv));
      };
      modelSelect.onchange = fillEfforts;
      fillEfforts();
    };

    void this.loadKinds().then((kinds) => {
      const installed = kinds.filter((k) => k.installed);
      const list = installed.length > 0 ? installed : [{ kind: "claude", installed: true }];
      kindSelect.replaceChildren(...list.map((k) => h("option", { value: k.kind }, brandFor(k.kind).name)));
      kindSelect.onchange = () => void loadModelsFor(kindSelect.value);
      void loadModelsFor(kindSelect.value);
    });

    const submitBtn = h("button", { class: "btn sm primary", type: "submit" }, asCoordinator ? t("반장 띄우기") : t("주민 띄우기"));
    const cancelBtn = h("button", { class: "btn sm", type: "button" }, t("닫기"));
    cancelBtn.addEventListener("click", () => {
      this.subMode = null;
      this.overviewSig = "";
      const snap = this.deps.snapshot();
      if (snap) this.renderOverviewLive(project, snap);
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
      if (this.busy || project.repos.length === 0) return;
      this.busy = true;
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
          kind: kindSelect.value || "claude",
          model: modelSelect.value,
          effort: effortSelect.value,
          prompt: promptInput.value.trim(),
          sendBrief: true,
        });
        this.subMode = null;
        this.overviewSig = "";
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
        this.busy = false;
        submitBtn.disabled = false;
      }
    });

    return form;
  }

  // ── 지침 / 메모리 편집기 ───────────────────────────────────────────────────────────────────────

  private buildDocEditor(project: ProjectSummary, kind: "instructions" | "memory"): HTMLElement {
    const detail = this.detailCache.get(project.id);
    const max = kind === "instructions" ? INSTRUCTIONS_MAX : MEMORY_MAX;
    const isMemory = kind === "memory";
    const draft = this.docsDraft.get(project.id);
    const initial = draft?.[kind] ?? (detail ? (isMemory ? detail.memory : detail.instructions) : "");
    const filePath = detail ? (isMemory ? detail.memoryPath : detail.instructionsPath) : "";
    const control = this.canControl();

    const counter = h("span", { class: "proj-counter" }, `${initial.length.toLocaleString()} / ${max.toLocaleString()}`);
    const headRow = h("div", { class: "proj-doc-head" });
    headRow.append(
      h("div", { class: "proj-doc-title" }, h("b", {}, isMemory ? "MEMORY.md" : "INSTRUCTIONS.md"), filePath ? h("span", { class: "mono", title: filePath }, shortPath(filePath)) : null),
      counter,
    );

    const viewActions = h("div", { class: "proj-actions" });
    if (isMemory) {
      const toggleBtn = h("button", { class: "btn sm", type: "button" }, this.memoryPreview ? t("편집") : t("미리보기"));
      toggleBtn.addEventListener("click", () => {
        this.memoryPreview = !this.memoryPreview;
        this.renderBody();
      });
      const reloadBtn = h("button", { class: "btn sm", type: "button", title: t("반장이 적어 둔 최신 수첩을 다시 읽습니다") }, icon("refresh"));
      reloadBtn.addEventListener("click", async () => {
        this.docsDraft.get(project.id) && delete this.docsDraft.get(project.id)!.memory;
        await this.ensureDetail(true);
        this.renderBody();
      });
      viewActions.append(reloadBtn, toggleBtn);
    }
    headRow.append(viewActions);

    if (!detail && this.loadingDetail) {
      return h("div", { class: "proj-doc-wrap" }, headRow, h("p", { class: "proj-hint" }, t("불러오는 중…")));
    }

    if (isMemory && this.memoryPreview) {
      const box = initial.trim()
        ? h("div", { class: "prose proj-mem-view" }, prose(initial))
        : h("p", { class: "proj-hint" }, t("아직 수첩에 적힌 내용이 없습니다. 반장이 결정사항을 쌓거나 '편집'을 눌러 직접 적어 두세요."));
      return h("div", { class: "proj-doc-wrap" }, headRow, box);
    }

    const area = h("textarea", {
      class: "proj-doc-area",
      maxlength: String(max),
      placeholder: isMemory
        ? t("여러 집 사이의 API 계약, 아키텍처 합의, 반복 실수 방지 메모 등을 적어 두세요.")
        : t("마을 목표, 코딩 기준, 협업 규칙, 검증 방법 등을 적어 두세요. 반장과 새 주민에게 자동 공유됩니다."),
    });
    area.value = initial;
    area.readOnly = !control;
    area.addEventListener("input", () => {
      counter.textContent = `${area.value.length.toLocaleString()} / ${max.toLocaleString()}`;
      const d = this.docsDraft.get(project.id) ?? {};
      d[kind] = area.value;
      this.docsDraft.set(project.id, d);
    });

    const saveBtn = h("button", { class: "btn primary", type: "button" }, t("저장"));
    saveBtn.hidden = !control;
    const doSave = async () => {
      if (!control || saveBtn.disabled) return;
      saveBtn.disabled = true;
      try {
        await post("/api/projects/docs", { id: project.id, kind, text: area.value });
        const d = this.docsDraft.get(project.id);
        if (d) delete d[kind];
        await this.ensureDetail(true);
        this.deps.toast(t("저장했습니다"), isMemory ? "MEMORY.md" : "INSTRUCTIONS.md", "var(--accent)");
      } catch (e) {
        this.deps.toast(t("저장하지 못했습니다"), (e as Error).message, "var(--blocked)");
      } finally {
        saveBtn.disabled = false;
      }
    };
    saveBtn.addEventListener("click", () => void doSave());
    area.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault();
        void doSave();
      }
    });

    return h("div", { class: "proj-doc-wrap" }, headRow, area, h("div", { class: "dlg-actions" }, saveBtn));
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
    const autoCheck = h("input", { type: "checkbox" });
    autoCheck.checked = project.autoReport;
    autoCheck.disabled = !control;
    const quietCheck = h("input", { type: "checkbox" });
    quietCheck.checked = project.quietWorkerPush !== false;
    quietCheck.disabled = !control;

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
    if (this.dlg) settingsCombo.attach(this.dlg);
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
    });

    const detail = this.detailCache.get(project.id);
    const mcpBox = detail?.mcpPath
      ? (() => {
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
        })()
      : null;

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
      h("label", { class: "check" }, autoCheck, h("span", {}, t("주민이 완료되거나 확인 필요로 바뀌면 반장에게 자동 보고"))),
      h("label", { class: "check" }, quietCheck, h("span", {}, t("반장이 온라인이면 마을 주민의 일반 완료 푸시 알림 억제 (폰·워치 배터리 절약)"))),
      h(
        "div",
        { class: "field" },
        h("span", {}, t("묶인 집")),
        listEl,
        control ? h("div", { class: "proj-repo-add" }, settingsCombo.box, addBtn, labelInput) : null,
        control ? settingsCombo.list : null,
        chips,
      ),
      mcpBox,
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
      this.overviewSig = "";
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
      this.overviewSig = "";
      this.deps.toast(t("주민 정보를 수정했습니다"), role || t("저장됨"), "var(--accent)");
    } catch (e) {
      this.deps.toast(t("주민 정보를 수정하지 못했습니다"), (e as Error).message, "var(--blocked)");
    }
  }

  private async removeMember(projectId: string, paneId: string): Promise<void> {
    try {
      await post("/api/projects/members/remove", { id: projectId, paneId });
      this.editingMemberPane = null;
      this.overviewSig = "";
      this.deps.toast(t("마을에서 뺐습니다"), t("실제 주민은 그대로 유지됩니다."), "var(--idle)");
    } catch (e) {
      this.deps.toast(t("빼지 못했습니다"), (e as Error).message, "var(--blocked)");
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
      this.overviewSig = "";
      this.deps.toast(t("종료된 주민을 정리했습니다"), t("{n}건 정리", { n: res.removed ?? 0 }), "var(--idle)");
    } catch (e) {
      this.deps.toast(t("정리하지 못했습니다"), (e as Error).message, "var(--blocked)");
    }
  }
}
