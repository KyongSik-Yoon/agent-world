// 로컬 멀티저장소·멀티하네스 프로젝트 관리, 공유 지침·메모리, 코디네이터 제어 API, 자동 보고.
//
// Claude Code Projects 의 "단일 코디네이터 + 병렬 스레드 + 공유 지침/MEMORY.md" 흐름을 로컬 herdr 위에 얹는다.
// 각 워커는 자기 저장소의 로컬 워크트리에서 그대로 실행되므로 저장소별 설정(.claude/settings.json, AGENTS.md,
// GEMINI.md, 훅, 로컬 DB/VPN)이 깨지지 않고, Claude·Codex·Antigravity·Sakana 를 한 프로젝트에서 섞어 조율한다.
//
// 성능·배터리 원칙:
// - ProjectStore.list() 는 변경 시에만 새 불변 배열 참조를 만든다 → 평소 틱의 디스크 I/O·직렬화·SSE 패치 0회.
// - INSTRUCTIONS.md·MEMORY.md 본문은 스냅샷에 싣지 않고 /api/projects/detail 로 열 때만 읽는다.
// - ProjectReporter 는 autoReport 가 켜진 프로젝트가 없으면 O(1) 즉시 반환하고, 완료·막힘을 3초 배치로 묶어 알린다.
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

import type { AgentStatus, AgentView, PaneView, ProjectMember, ProjectRepo, ProjectSummary, WorldSnapshot } from "../shared/types.ts";
import { herdrSessionTag } from "./herdr.ts";
import { stateDir, writePrivate } from "./key.ts";
import { L, asText, langOf, say, type Lang, type Text } from "./text.ts";
import type { World } from "./world.ts";
import { screenTail, trustPromptDetail } from "./world-terminal.ts";

export const PROJECT_INSTRUCTIONS_MAX = 16_000;
export const PROJECT_MEMORY_MAX = 32_000;
export const PROJECT_MAX_REPOS = 16;
export const PROJECT_MAX_COUNT = 64;
const PROJECT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
/** 브리프 본문에 직접 인라인하는 지침·메모리 최대 길이. 이보다 길면 파일 경로를 함께 안내해 컨텍스트를 아낀다. */
const BRIEF_INLINE_INSTRUCTIONS = 6_000;
const BRIEF_INLINE_MEMORY = 4_000;
/** 워커 완료·막힘 자동 보고 배치 간격(ms). 여러 워커가 연달아 끝나도 코디네이터를 한 번만 깨운다. */
const REPORT_BATCH_MS = 3_000;
/** 코디네이터 스폰 시 새 에이전트가 스냅샷에 올라오길 기다리는 시간(ms). */
const SPAWN_READY_MS = 25_000;
/** 코디네이터 스폰 시 경량 `world.has("agent", paneId)` 확인 간격(ms). */
const SPAWN_POLL_MS = 600;

export class ProjectError extends Error {
  readonly text: Text;

  constructor(
    message: Text | string,
    readonly status = 400,
    readonly code?: string,
  ) {
    super(say(message));
    this.text = asText(message);
  }
}

export interface ProjectDocs {
  instructions: string;
  memory: string;
  instructionsPath: string;
  memoryPath: string;
  instructionsUpdatedAt?: number;
  memoryUpdatedAt?: number;
}

export interface ControlBridge {
  /** 에이전트 pane 에 지시를 전달한다(긴 글 자동 .txt 변환, Claude 입력창 확인, blocked/asking 거부 포함).
   *  booting: 갓 띄운 에이전트라, 아직 기동 중이라는 거절이면 몇 초까지 다시 해 본다.
   *  naturalLanguage: 코디네이터·브리프 같은 자연어 전용 경로(기본 true) — Claude 선두 `!` 셸 모드 진입을 차단한다. */
  sendPrompt(paneId: string, prompt: string, opts?: { booting?: boolean; naturalLanguage?: boolean }): Promise<void>;
  /** 작업 중인 에이전트 pane 의 현재 턴을 멈춘다(blocked/asking 이면 거절). */
  stopAgent(paneId: string): Promise<void>;
  /** 완료·대기 상태의 워커 패인을 닫는다(단독 워크스페이스면 워크스페이스 닫기, 다중 패인이면 해당 패인만 닫기, 워크트리 미삭제). */
  closePane?(paneId: string): Promise<{ closed: boolean; scope?: "pane" | "workspace" }>;
  /** 단건 진단(스폰 실패·offline/blocked 상세 조회) 시 pane 의 현재 보이는 화면을 읽는다. */
  readScreen?(paneId: string): Promise<string | undefined>;
  /** 지정 폴더(또는 워크트리)에 새 에이전트를 띄운다. */
  spawnAgent(opts: {
    repoPath: string;
    label?: string;
    worktree?: boolean;
    branch?: string;
    base?: string;
    trust?: boolean;
    reuseWorkspace?: boolean;
    kind: string;
    name?: string;
    model?: string;
    effort?: string;
    codeMode?: boolean;
    twin?: boolean;
    yolo?: boolean;
    args?: string[];
  }): Promise<{ workspaceId: string; tabId?: string; paneId: string; name: string }>;
}

function expandHome(raw: string): string {
  if (raw === "~") return homedir();
  return raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw;
}

export async function resolveExistingDir(raw: string): Promise<string> {
  const trimmed = raw.trim();
  if (!trimmed) throw new ProjectError(L("저장소 폴더 경로를 입력해 주세요.", "Enter a repository folder path."), 400, "empty_path");
  const full = resolve(expandHome(trimmed));
  try {
    const info = await stat(full);
    if (!info.isDirectory()) throw new Error();
  } catch {
    throw new ProjectError(L(`폴더를 찾을 수 없습니다: ${full}`, `Folder not found: ${full}`), 400, "no_dir");
  }
  return full;
}

function makeProjectId(name: string, existing: ReadonlySet<string>): string {
  const ascii = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 28);
  const prefix = ascii || "proj";
  for (let i = 0; i < 10; i += 1) {
    const candidate = `${prefix}-${randomBytes(3).toString("hex")}`;
    if (!existing.has(candidate)) return candidate;
  }
  return `proj-${randomBytes(6).toString("hex")}`;
}

function cleanLabel(raw: unknown, max = 80): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, max);
}

function cleanBase(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("-")) throw new ProjectError(L(`기준 브랜치 이름은 - 로 시작할 수 없습니다: ${trimmed}`, `A base branch name cannot start with -: ${trimmed}`), 400);
  return trimmed.slice(0, 120);
}

function isValidSummary(v: unknown): v is ProjectSummary {
  if (typeof v !== "object" || v === null) return false;
  const p = v as Partial<ProjectSummary>;
  return (
    typeof p.id === "string" &&
    PROJECT_ID_RE.test(p.id) &&
    typeof p.name === "string" &&
    p.name.trim() !== "" &&
    Array.isArray(p.repos) &&
    Array.isArray(p.members) &&
    typeof p.autoReport === "boolean" &&
    typeof p.createdAt === "number" &&
    typeof p.updatedAt === "number"
  );
}

/**
 * 프로젝트 메타데이터와 지침·메모리 파일을 관리하는 저장소.
 * 메모리 캐시를 정본으로 유지하고, list() 는 변경이 있을 때만 새 불변 배열 참조를 만든다.
 */
export class ProjectStore {
  private readonly items = new Map<string, ProjectSummary>();
  private cachedList: ProjectSummary[] = [];
  private loaded = false;
  private writing: Promise<void> = Promise.resolve();
  private readonly rootDir: string | undefined;

  constructor(opts?: { dir?: string }) {
    this.rootDir = opts?.dir;
  }

  private baseDir(): string {
    return this.rootDir ?? stateDir();
  }

  private indexPath(): string {
    if (this.rootDir) return join(this.rootDir, "projects.json");
    const tag = herdrSessionTag();
    return join(this.baseDir(), `projects${tag ? `-${tag}` : ""}.json`);
  }

  docsDir(id: string): string {
    if (!PROJECT_ID_RE.test(id)) throw new ProjectError(L("마을 ID 가 올바르지 않습니다.", "Invalid village ID."), 400, "bad_id");
    return join(this.baseDir(), "projects", id);
  }

  instructionsPath(id: string): string {
    return join(this.docsDir(id), "INSTRUCTIONS.md");
  }

  memoryPath(id: string): string {
    return join(this.docsDir(id), "MEMORY.md");
  }

  /** 서버 시작 시 1회 호출한다. 이후에는 메모리 캐시를 정본으로 써 매 틱 디스크 stat 을 없앤다. */
  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = await readFile(this.indexPath(), "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return;
      this.items.clear();
      for (const entry of parsed) {
        if (!isValidSummary(entry)) continue;
        const repos: ProjectRepo[] = [];
        const seenPath = new Set<string>();
        for (const r of entry.repos) {
          if (typeof r?.path !== "string" || !r.path.trim()) continue;
          const p = resolve(r.path);
          if (seenPath.has(p)) continue;
          seenPath.add(p);
          repos.push({
            path: p,
            ...(cleanLabel(r.label) ? { label: cleanLabel(r.label) } : {}),
            ...(typeof r.defaultBase === "string" && r.defaultBase.trim() && !r.defaultBase.trim().startsWith("-") ? { defaultBase: r.defaultBase.trim() } : {}),
          });
        }
        const members: ProjectMember[] = [];
        const seenPane = new Set<string>();
        for (const m of entry.members) {
          if (typeof m?.paneId !== "string" || !m.paneId.trim()) continue;
          if (m.paneId === entry.coordinatorPaneId || seenPane.has(m.paneId)) continue;
          seenPane.add(m.paneId);
          members.push({
            paneId: m.paneId,
            ...(cleanLabel(m.role) ? { role: cleanLabel(m.role) } : {}),
            joinedAt: typeof m.joinedAt === "number" && Number.isFinite(m.joinedAt) ? m.joinedAt : entry.createdAt,
            ...(typeof m.briefedAt === "number" && Number.isFinite(m.briefedAt) ? { briefedAt: m.briefedAt } : {}),
          });
        }
        this.items.set(entry.id, {
          id: entry.id,
          name: entry.name.trim().slice(0, 80),
          ...(cleanLabel(entry.description, 300) ? { description: cleanLabel(entry.description, 300) } : {}),
          repos,
          ...(typeof entry.coordinatorPaneId === "string" && entry.coordinatorPaneId.trim() ? { coordinatorPaneId: entry.coordinatorPaneId.trim() } : {}),
          members,
          autoReport: entry.autoReport === true,
          quietWorkerPush: entry.quietWorkerPush !== false,
          ...(typeof entry.instructionsUpdatedAt === "number" ? { instructionsUpdatedAt: entry.instructionsUpdatedAt } : {}),
          ...(typeof entry.memoryUpdatedAt === "number" ? { memoryUpdatedAt: entry.memoryUpdatedAt } : {}),
          createdAt: entry.createdAt,
          updatedAt: entry.updatedAt,
        });
      }
      this.rebuildCache();
    } catch {
      // 아직 저장된 프로젝트가 없다.
    }
  }

  /** 스냅샷에 실을 불변 프로젝트 목록. 바뀐 것이 없으면 직전과 같은 배열 참조를 돌려준다. */
  list(): ProjectSummary[] {
    return this.cachedList;
  }

  get(id: string): ProjectSummary | undefined {
    return this.items.get(id);
  }

  need(id: string): ProjectSummary {
    const found = this.items.get(id);
    if (!found) throw new ProjectError(L("마을을 찾을 수 없습니다.", "Village not found."), 404, "no_project");
    return found;
  }

  private rebuildCache(): void {
    this.cachedList = [...this.items.values()].sort((a, b) => a.createdAt - b.createdAt);
  }

  private persist(): Promise<void> {
    this.rebuildCache();
    const body = `${JSON.stringify(this.cachedList, null, 2)}\n`;
    const next = this.writing.then(async () => {
      const path = this.indexPath();
      const tmp = `${path}.${process.pid}.tmp`;
      await writePrivate(tmp, body);
      await rename(tmp, path);
    });
    this.writing = next.catch((e) => console.error(say(L("프로젝트 저장 실패:", "Failed to save projects:")), e));
    return next;
  }

  private async normalizeRepos(raw: unknown): Promise<ProjectRepo[]> {
    if (!Array.isArray(raw)) throw new ProjectError(L("repos 는 배열이어야 합니다.", "repos must be an array."), 400);
    if (raw.length > PROJECT_MAX_REPOS) {
      throw new ProjectError(L(`집(폴더)은 마을당 최대 ${PROJECT_MAX_REPOS}개까지 묶을 수 있습니다.`, `A village can link at most ${PROJECT_MAX_REPOS} houses.`), 400);
    }
    const repos: ProjectRepo[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
      const pathRaw = typeof item === "string" ? item : typeof (item as { path?: unknown })?.path === "string" ? (item as { path: string }).path : "";
      const full = await resolveExistingDir(pathRaw);
      if (seen.has(full)) continue;
      seen.add(full);
      const label = typeof item === "object" && item !== null ? cleanLabel((item as { label?: unknown }).label) : undefined;
      const defaultBase = typeof item === "object" && item !== null ? cleanBase((item as { defaultBase?: unknown }).defaultBase) : undefined;
      repos.push({ path: full, ...(label ? { label } : {}), ...(defaultBase ? { defaultBase } : {}) });
    }
    return repos;
  }

  async create(input: {
    name: string;
    description?: string;
    repos: unknown;
    autoReport?: boolean;
    quietWorkerPush?: boolean;
    instructions?: string;
    memory?: string;
  }): Promise<ProjectSummary> {
    await this.load();
    if (this.items.size >= PROJECT_MAX_COUNT) {
      throw new ProjectError(L(`마을은 최대 ${PROJECT_MAX_COUNT}개까지 만들 수 있습니다.`, `You can create up to ${PROJECT_MAX_COUNT} villages.`), 400);
    }
    const name = input.name.trim().slice(0, 80);
    if (!name) throw new ProjectError(L("마을 이름을 입력해 주세요.", "Enter a village name."), 400, "empty_name");
    const repos = await this.normalizeRepos(input.repos);
    const now = Date.now();
    const id = makeProjectId(name, new Set(this.items.keys()));
    const instructions = typeof input.instructions === "string" ? input.instructions : "";
    const memory = typeof input.memory === "string" ? input.memory : "";
    if (instructions.length > PROJECT_INSTRUCTIONS_MAX) {
      throw new ProjectError(L(`마을 규칙은 ${PROJECT_INSTRUCTIONS_MAX.toLocaleString()}자까지 적을 수 있습니다.`, `Village rules can be at most ${PROJECT_INSTRUCTIONS_MAX.toLocaleString()} characters.`), 400, "too_long");
    }
    if (memory.length > PROJECT_MEMORY_MAX) {
      throw new ProjectError(L(`수첩은 ${PROJECT_MEMORY_MAX.toLocaleString()}자까지 적을 수 있습니다.`, `Notebook can be at most ${PROJECT_MEMORY_MAX.toLocaleString()} characters.`), 400, "too_long");
    }

    await mkdir(this.docsDir(id), { recursive: true, mode: 0o700 });
    let instructionsUpdatedAt: number | undefined;
    let memoryUpdatedAt: number | undefined;
    if (instructions.trim()) {
      await writePrivate(this.instructionsPath(id), instructions);
      instructionsUpdatedAt = now;
    }
    if (memory.trim()) {
      await writePrivate(this.memoryPath(id), memory);
      memoryUpdatedAt = now;
    }

    const description = cleanLabel(input.description, 300);
    const project: ProjectSummary = {
      id,
      name,
      ...(description ? { description } : {}),
      repos,
      members: [],
      autoReport: input.autoReport !== false,
      quietWorkerPush: input.quietWorkerPush !== false,
      ...(instructionsUpdatedAt ? { instructionsUpdatedAt } : {}),
      ...(memoryUpdatedAt ? { memoryUpdatedAt } : {}),
      createdAt: now,
      updatedAt: now,
    };
    this.items.set(id, project);
    await this.persist();
    return project;
  }

  async update(
    id: string,
    patch: { name?: string; description?: string; repos?: unknown; autoReport?: boolean; quietWorkerPush?: boolean },
  ): Promise<ProjectSummary> {
    await this.load();
    const cur = this.need(id);
    const name = patch.name !== undefined ? patch.name.trim().slice(0, 80) : cur.name;
    if (!name) throw new ProjectError(L("마을 이름을 입력해 주세요.", "Enter a village name."), 400, "empty_name");
    const description = patch.description !== undefined ? cleanLabel(patch.description, 300) : cur.description;
    const repos = patch.repos !== undefined ? await this.normalizeRepos(patch.repos) : cur.repos;
    const autoReport = patch.autoReport !== undefined ? patch.autoReport === true : cur.autoReport;
    const quietWorkerPush = patch.quietWorkerPush !== undefined ? patch.quietWorkerPush === true : cur.quietWorkerPush !== false;
    const next: ProjectSummary = {
      ...cur,
      name,
      repos,
      autoReport,
      quietWorkerPush,
      updatedAt: Date.now(),
    };
    if (description) next.description = description;
    else delete next.description;
    this.items.set(id, next);
    await this.persist();
    return next;
  }

  async delete(id: string): Promise<void> {
    await this.load();
    this.need(id);
    this.items.delete(id);
    await rm(this.docsDir(id), { recursive: true, force: true }).catch(() => {});
    await this.persist();
  }

  async readDocs(id: string): Promise<ProjectDocs> {
    await this.load();
    const project = this.need(id);
    const instructionsPath = this.instructionsPath(id);
    const memoryPath = this.memoryPath(id);
    const [insRes, memRes] = await Promise.all([
      readFile(instructionsPath, "utf8")
        .then(async (text) => ({ text, mtime: (await stat(instructionsPath)).mtimeMs }))
        .catch(() => ({ text: "", mtime: undefined })),
      readFile(memoryPath, "utf8")
        .then(async (text) => ({ text, mtime: (await stat(memoryPath)).mtimeMs }))
        .catch(() => ({ text: "", mtime: undefined })),
    ]);
    return {
      instructions: insRes.text,
      memory: memRes.text,
      instructionsPath,
      memoryPath,
      instructionsUpdatedAt: insRes.mtime ? Math.floor(insRes.mtime) : project.instructionsUpdatedAt,
      memoryUpdatedAt: memRes.mtime ? Math.floor(memRes.mtime) : project.memoryUpdatedAt,
    };
  }

  async writeInstructions(id: string, text: string): Promise<ProjectSummary> {
    await this.load();
    const cur = this.need(id);
    if (text.length > PROJECT_INSTRUCTIONS_MAX) {
      throw new ProjectError(L(`마을 규칙은 ${PROJECT_INSTRUCTIONS_MAX.toLocaleString()}자까지 적을 수 있습니다.`, `Village rules can be at most ${PROJECT_INSTRUCTIONS_MAX.toLocaleString()} characters.`), 400, "too_long");
    }
    await writePrivate(this.instructionsPath(id), text);
    const now = Date.now();
    const next: ProjectSummary = { ...cur, instructionsUpdatedAt: now, updatedAt: now };
    this.items.set(id, next);
    await this.persist();
    return next;
  }

  async writeMemory(id: string, text: string): Promise<ProjectSummary> {
    await this.load();
    const cur = this.need(id);
    if (text.length > PROJECT_MEMORY_MAX) {
      throw new ProjectError(L(`수첩은 ${PROJECT_MEMORY_MAX.toLocaleString()}자까지 적을 수 있습니다.`, `Notebook can be at most ${PROJECT_MEMORY_MAX.toLocaleString()} characters.`), 400, "too_long");
    }
    await writePrivate(this.memoryPath(id), text);
    const now = Date.now();
    const next: ProjectSummary = { ...cur, memoryUpdatedAt: now, updatedAt: now };
    this.items.set(id, next);
    await this.persist();
    return next;
  }

  async appendMemory(id: string, entry: string): Promise<ProjectSummary> {
    const trimmed = entry.trim();
    if (!trimmed) throw new ProjectError(L("추가할 수첩 내용이 비어 있습니다.", "Notebook entry is empty."), 400, "empty");
    const docs = await this.readDocs(id);
    const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
    const block = `\n\n## ${stamp}\n${trimmed}\n`;
    const nextText = (docs.memory.trimEnd() + block).trimStart();
    if (nextText.length > PROJECT_MEMORY_MAX) {
      throw new ProjectError(L(`수첩 상한(${PROJECT_MEMORY_MAX.toLocaleString()}자)을 넘었습니다. 오래된 내용을 정리한 뒤 다시 기록해 주세요.`, `Notebook limit (${PROJECT_MEMORY_MAX.toLocaleString()} chars) exceeded. Trim older notes before adding more.`), 400, "too_long");
    }
    return this.writeMemory(id, nextText);
  }

  /** 기존 세션을 이 프로젝트의 코디네이터로 승격·지정하거나(null 이면 해제) 교체한다. */
  async assignCoordinator(id: string, paneId: string | null): Promise<ProjectSummary> {
    await this.load();
    const cur = this.need(id);
    const now = Date.now();
    if (paneId === null) {
      const next: ProjectSummary = { ...cur, updatedAt: now };
      delete next.coordinatorPaneId;
      this.items.set(id, next);
      await this.persist();
      return next;
    }
    const cleanPane = paneId.trim();
    if (!cleanPane) throw new ProjectError(L("paneId 가 비어 있습니다.", "paneId is empty."), 400);
    // 다른 프로젝트의 코디네이터였다면 충돌을 막기 위해 그쪽 코디네이터 지정은 푼다.
    for (const [otherId, other] of this.items) {
      if (otherId !== id && other.coordinatorPaneId === cleanPane) {
        const updatedOther: ProjectSummary = { ...other, updatedAt: now };
        delete updatedOther.coordinatorPaneId;
        this.items.set(otherId, updatedOther);
      }
    }
    const next: ProjectSummary = {
      ...cur,
      coordinatorPaneId: cleanPane,
      // 워커 목록에 있던 세션을 코디네이터로 승격하면 워커 목록에서 중복 제거한다.
      members: cur.members.filter((m) => m.paneId !== cleanPane),
      updatedAt: now,
    };
    this.items.set(id, next);
    await this.persist();
    return next;
  }

  /** 기존 세션 1~N개를 프로젝트 워커로 편입한다. */
  async addMembers(id: string, entries: Array<{ paneId: string; role?: string }>): Promise<{ project: ProjectSummary; added: string[] }> {
    await this.load();
    const cur = this.need(id);
    const now = Date.now();
    const byPane = new Map(cur.members.map((m) => [m.paneId, m]));
    const added: string[] = [];
    for (const entry of entries) {
      const paneId = entry.paneId.trim();
      if (!paneId || paneId === cur.coordinatorPaneId) continue;
      const role = cleanLabel(entry.role);
      const prev = byPane.get(paneId);
      if (prev) {
        byPane.set(paneId, { ...prev, ...(role !== undefined ? { role } : {}) });
      } else {
        byPane.set(paneId, { paneId, ...(role ? { role } : {}), joinedAt: now });
        added.push(paneId);
      }
    }
    const next: ProjectSummary = {
      ...cur,
      members: [...byPane.values()],
      updatedAt: now,
    };
    this.items.set(id, next);
    await this.persist();
    return { project: next, added };
  }

  /** 소속 워커의 역할을 수정하거나 다른 프로젝트로 옮긴다. */
  async updateMember(id: string, paneId: string, patch: { role?: string; moveToProjectId?: string }): Promise<ProjectSummary> {
    await this.load();
    const cur = this.need(id);
    const existing = cur.members.find((m) => m.paneId === paneId);
    if (!existing) throw new ProjectError(L("마을에 속하지 않은 주민입니다.", "That resident is not a member of this village."), 404, "no_member");
    const now = Date.now();
    const role = patch.role !== undefined ? cleanLabel(patch.role) : existing.role;
    if (patch.moveToProjectId && patch.moveToProjectId !== id) {
      const target = this.need(patch.moveToProjectId);
      const moved: ProjectMember = { paneId, ...(role ? { role } : {}), joinedAt: now, ...(existing.briefedAt ? { briefedAt: existing.briefedAt } : {}) };
      const nextCur: ProjectSummary = {
        ...cur,
        members: cur.members.filter((m) => m.paneId !== paneId),
        updatedAt: now,
      };
      const nextTarget: ProjectSummary = {
        ...target,
        members: target.coordinatorPaneId === paneId ? target.members : [...target.members.filter((m) => m.paneId !== paneId), moved],
        updatedAt: now,
      };
      this.items.set(id, nextCur);
      this.items.set(target.id, nextTarget);
      await this.persist();
      return nextCur;
    }
    const next: ProjectSummary = {
      ...cur,
      members: cur.members.map((m) => {
        if (m.paneId !== paneId) return m;
        const updated: ProjectMember = { paneId: m.paneId, joinedAt: m.joinedAt, ...(m.briefedAt ? { briefedAt: m.briefedAt } : {}) };
        if (role) updated.role = role;
        return updated;
      }),
      updatedAt: now,
    };
    this.items.set(id, next);
    await this.persist();
    return next;
  }

  async removeMember(id: string, paneId: string): Promise<ProjectSummary> {
    await this.load();
    const cur = this.need(id);
    const nextMembers = cur.members.filter((m) => m.paneId !== paneId);
    if (nextMembers.length === cur.members.length) return cur;
    const next: ProjectSummary = { ...cur, members: nextMembers, updatedAt: Date.now() };
    this.items.set(id, next);
    await this.persist();
    return next;
  }

  /**
   * 닫힌 pane 들을 모든 마을의 주민·반장 자리에서 한 번에 뺀다. 바뀐 마을 수를 돌려준다.
   * 해당하는 마을이 없으면 디스크에 쓰지 않고 list() 의 참조도 그대로다.
   */
  async removePanes(paneIds: Iterable<string>): Promise<number> {
    const gone = new Set(paneIds);
    if (gone.size === 0) return 0;
    await this.load();
    const now = Date.now();
    let changed = 0;
    for (const [id, cur] of this.items) {
      const members = cur.members.filter((m) => !gone.has(m.paneId));
      const coordGone = cur.coordinatorPaneId !== undefined && gone.has(cur.coordinatorPaneId);
      if (!coordGone && members.length === cur.members.length) continue;
      const next: ProjectSummary = { ...cur, members, updatedAt: now };
      if (coordGone) delete next.coordinatorPaneId;
      this.items.set(id, next);
      changed += 1;
    }
    if (changed > 0) await this.persist();
    return changed;
  }

  async markBriefed(id: string, paneId: string): Promise<ProjectSummary> {
    await this.load();
    const cur = this.need(id);
    const now = Date.now();
    const next: ProjectSummary = {
      ...cur,
      members: cur.members.map((m) => (m.paneId === paneId ? { ...m, briefedAt: now } : m)),
      updatedAt: now,
    };
    this.items.set(id, next);
    await this.persist();
    return next;
  }

  async pruneOffline(id: string, aliveIds: ReadonlySet<string>): Promise<{ project: ProjectSummary; removed: number }> {
    await this.load();
    const cur = this.need(id);
    const kept = cur.members.filter((m) => aliveIds.has(m.paneId));
    let removed = cur.members.length - kept.length;
    const coordAlive = !cur.coordinatorPaneId || aliveIds.has(cur.coordinatorPaneId);
    if (!coordAlive) removed += 1;
    if (removed === 0) return { project: cur, removed: 0 };
    const next: ProjectSummary = { ...cur, members: kept, updatedAt: Date.now() };
    if (!coordAlive) delete next.coordinatorPaneId;
    this.items.set(id, next);
    await this.persist();
    return { project: next, removed };
  }
}

export function ctlScriptPath(): string {
  return resolve(import.meta.dir, "..", "scripts", "project-ctl.ts");
}

export function mcpScriptPath(): string {
  return resolve(import.meta.dir, "..", "scripts", "project-mcp.ts");
}

/** Claude Code 신규 코디네이터에만 세션 전용 `--mcp-config` 로 넘길 JSON 파일을 프로젝트 폴더에 생성한다(전역 설정 무침투). */
export async function writeClaudeMcpConfig(store: ProjectStore, projectId: string): Promise<string> {
  const path = join(store.docsDir(projectId), "mcp.json");
  const payload = {
    mcpServers: {
      "agent-world-project": {
        command: process.execPath,
        args: [mcpScriptPath()],
        env: { AGENT_WORLD_PROJECT_ID: projectId },
      },
    },
  };
  await writePrivate(path, `${JSON.stringify(payload, null, 2)}\n`);
  return path;
}

function repoLine(repo: ProjectRepo): string {
  const name = repo.label || basename(repo.path);
  return `- ${name}: \`${repo.path}\`${repo.defaultBase ? ` (base: ${repo.defaultBase})` : ""}`;
}

function excerpt(text: string, limit: number, path: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  if (trimmed.length <= limit) return trimmed;
  return `${trimmed.slice(0, limit)}\n\n…(전체 원문은 \`${path}\` 파일을 직접 읽어 주세요)`;
}

/** 코디네이터 세션에 보낼 프로젝트 브리프(새로 띄울 때 및 기존 세션 승격·재주입 공용). */
export function buildCoordinatorBrief(
  project: ProjectSummary,
  docs: ProjectDocs,
  opts?: { ctlPath?: string; initialGoal?: string; hasMcp?: boolean },
): string {
  const ctl = opts?.ctlPath ?? ctlScriptPath();
  const lines: string[] = [
    `[Agent World 프로젝트 코디네이터 브리프]`,
    `당신은 **${project.name}** 프로젝트(\`${project.id}\`)의 코디네이터입니다.`,
    `개발자와 설계·조언·우선순위·트레이드오프를 한 대화에서 논의하고, 실제 구현·조사·검증은 각 저장소의 워커 세션들에 병렬 위임하고 취합하세요.`,
  ];
  if (project.description) lines.push("", `설명: ${project.description}`);
  if (project.repos.length > 0) {
    lines.push("", "## 연결된 로컬 저장소", ...project.repos.map(repoLine));
    lines.push("각 워커는 자기 저장소의 로컬 워크트리에서 실행되므로, 저장소별 설정(.claude/settings.json, AGENTS.md, GEMINI.md, 훅, 로컬 도구)이 그대로 유지됩니다.");
  }
  if (opts?.hasMcp) {
    lines.push(
      "",
      "## 코디네이터 전용 MCP 도구 (세션 전용 자동 연결됨)",
      "- `project_overview` · `worker_read` · `worker_spawn` · `worker_send` · `worker_stop` · `worker_retire` · `memory_read` · `memory_append` 도구를 바로 호출할 수 있습니다.",
    );
  }
  lines.push(
    "",
    "## 코디네이터 제어 CLI (모든 하네스 공용)",
    `- 현황 요약: \`bun ${ctl} overview --project ${project.id}\``,
    `- 워커 상세·응답·diff 읽기: \`bun ${ctl} read --project ${project.id} --pane <paneId>\``,
    `- 새 워커 띄우기: \`bun ${ctl} spawn --project ${project.id} --repo <경로> --kind <claude|codex|agy|sakana> [--worktree --branch <이름>] [--role <역할>] --prompt "<지시>"\``,
    `- 기존 워커에 지시 보내기: \`bun ${ctl} send --project ${project.id} --pane <paneId> --prompt "<지시>"\``,
    `- 워커 현재 턴 멈추기: \`bun ${ctl} stop --project ${project.id} --pane <paneId>\``,
    `- 완료 주민 퇴장·닫기(개발자 승인 후, 워크트리 미삭제): \`bun ${ctl} retire --project ${project.id} --pane <paneId> [--close]\``,
    `- 프로젝트 메모리 읽기/추가: \`bun ${ctl} memory-read --project ${project.id}\` / \`bun ${ctl} memory-append --project ${project.id} --text "<결정사항>"\``,
    "",
    "## 운영 규칙",
    "- 권한 승인·플랜 승인·집/워크트리 삭제는 직접 시도하지 말고, 맥락과 추천안을 정리해 개발자에게 보고하세요.",
    "- 완료된 주민의 퇴장·닫기(`retire`)도 반드시 개발자 승인을 받은 뒤에만 실행하세요(워크트리는 삭제되지 않습니다).",
    "- 중요한 교차 저장소 결정·API 계약·주의사항은 `memory-append`로 프로젝트 메모리(`MEMORY.md`)에 남겨 새 워커가 이어받게 하세요.",
    `- 공유 파일 경로: 지침 \`${docs.instructionsPath}\` · 메모리 \`${docs.memoryPath}\``,
  );
  const ins = excerpt(docs.instructions, BRIEF_INLINE_INSTRUCTIONS, docs.instructionsPath);
  if (ins) lines.push("", "## 프로젝트 지침 (INSTRUCTIONS.md)", ins);
  const mem = excerpt(docs.memory, BRIEF_INLINE_MEMORY, docs.memoryPath);
  if (mem) lines.push("", "## 프로젝트 공유 메모리 (MEMORY.md)", mem);
  if (opts?.initialGoal?.trim()) lines.push("", "## 첫 요청", opts.initialGoal.trim());
  else lines.push("", "먼저 현재 프로젝트 현황(`overview`)을 확인하고, 개발자와 대화할 준비가 되었음을 짧게 알려 주세요.");
  return lines.join("\n");
}

/** 워커 세션에 주입할 프로젝트 공유 맥락 브리프(새 워커 첫 지시 및 기존 세션 맥락 주입 공용). */
export function buildWorkerBrief(
  project: ProjectSummary,
  docs: ProjectDocs,
  opts?: { role?: string; task?: string },
): string {
  const lines: string[] = [
    `[Agent World 프로젝트 공유 맥락 · ${project.name}]`,
    opts?.role ? `이 세션은 **${project.name}** 프로젝트의 **${opts.role}** 워커로 참여 중입니다.` : `이 세션은 **${project.name}** 프로젝트의 워커로 참여 중입니다.`,
    "현재 작업 폴더(저장소)의 로컬 규칙·훅·환경은 그대로 따르면서 아래 프로젝트 공통 지침과 공유 메모리를 함께 참고하세요.",
  ];
  if (project.repos.length > 1) {
    lines.push("", "## 함께 연동되는 프로젝트 저장소", ...project.repos.map(repoLine));
  }
  lines.push(`- 공유 문서 경로: 지침 \`${docs.instructionsPath}\` · 메모리 \`${docs.memoryPath}\``);
  const ins = excerpt(docs.instructions, BRIEF_INLINE_INSTRUCTIONS, docs.instructionsPath);
  if (ins) lines.push("", "## 프로젝트 지침 (INSTRUCTIONS.md)", ins);
  const mem = excerpt(docs.memory, BRIEF_INLINE_MEMORY, docs.memoryPath);
  if (mem) lines.push("", "## 프로젝트 공유 메모리 (MEMORY.md)", mem);
  if (opts?.task?.trim()) lines.push("", "## 이번 작업 지시", opts.task.trim());
  else lines.push("", "위 프로젝트 맥락을 참고용으로 숙지해 두고, 이어지는 지시를 기다려 주세요.");
  return lines.join("\n");
}

interface PendingReportItem {
  paneId: string;
  title: string;
  role?: string;
  status: "done" | "blocked";
  summary: string;
}

interface WatchedWorkerTarget {
  projectId: string;
  coordinatorPaneId: string;
  role?: string;
}

function findAgentById(agents: readonly AgentView[], id: string): AgentView | undefined {
  for (let i = 0; i < agents.length; i += 1) {
    if (agents[i]!.id === id) return agents[i];
  }
  return undefined;
}

/**
 * 프로젝트 소속 워커가 working → done / blocked 로 바뀔 때 코디네이터에게 3초 배치로 자동 보고한다.
 * autoReport 가 켜진 프로젝트가 없으면 O(1) 무할당으로 즉시 반환하고,
 * 켜져 있어도 `store.list()` 불변 참조가 바뀔 때만 감시 인덱스를 갱신해 매 틱 할당을 없앤다.
 */
export class ProjectReporter {
  private readonly prevStatus = new Map<string, AgentStatus>();
  private readonly queued = new Map<string, Map<string, PendingReportItem>>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly workerTargets = new Map<string, WatchedWorkerTarget[]>();
  private readonly seenWorkers = new Set<string>();
  private cachedProjectsRef: readonly ProjectSummary[] | undefined;
  private primed = false;
  private latestSnapshot: WorldSnapshot | undefined;
  private readonly batchMs: number;

  constructor(
    private readonly store: ProjectStore,
    private readonly deliver: (paneId: string, text: string) => Promise<void>,
    opts?: { batchMs?: number; ctlPath?: string },
  ) {
    this.batchMs = opts?.batchMs ?? REPORT_BATCH_MS;
    this.ctlPath = opts?.ctlPath ?? ctlScriptPath();
  }

  private readonly ctlPath: string;

  /** `ProjectStore.list()` 불변 참조가 바뀐 틱에만 autoReport 감시 대상 워커 인덱스를 재계산한다. */
  private syncWatchedIndex(projects: readonly ProjectSummary[]): void {
    if (this.cachedProjectsRef === projects) return;
    this.cachedProjectsRef = projects;
    this.workerTargets.clear();
    for (let i = 0; i < projects.length; i += 1) {
      const p = projects[i]!;
      if (!p.autoReport || !p.coordinatorPaneId || p.members.length === 0) continue;
      for (let j = 0; j < p.members.length; j += 1) {
        const m = p.members[j]!;
        let list = this.workerTargets.get(m.paneId);
        if (!list) {
          list = [];
          this.workerTargets.set(m.paneId, list);
        }
        list.push({ projectId: p.id, coordinatorPaneId: p.coordinatorPaneId, role: m.role });
      }
    }
  }

  observe(snapshot: WorldSnapshot): void {
    this.syncWatchedIndex(this.store.list());
    if (this.workerTargets.size === 0) {
      if (this.primed) {
        this.prevStatus.clear();
        this.seenWorkers.clear();
        this.primed = false;
      }
      this.latestSnapshot = undefined;
      return;
    }

    this.latestSnapshot = snapshot;
    this.seenWorkers.clear();
    const agents = snapshot.agents;

    for (let i = 0; i < agents.length; i += 1) {
      const agent = agents[i]!;
      const targets = this.workerTargets.get(agent.id);
      if (!targets) continue;
      this.seenWorkers.add(agent.id);
      const prev = this.prevStatus.get(agent.id);
      this.prevStatus.set(agent.id, agent.status);
      if (!this.primed || prev !== "working") continue;
      if (agent.status !== "done" && agent.status !== "blocked") continue;
      if (agent.status === "done" && agent.compacted) continue;

      const summary =
        agent.status === "blocked"
          ? agent.pending?.detail || agent.activity?.text || "확인 필요"
          : (agent.lastReply ?? agent.activity?.text ?? "작업 완료").replace(/\s+/g, " ").trim().slice(0, 180);
      for (let j = 0; j < targets.length; j += 1) {
        const target = targets[j]!;
        const coord = findAgentById(agents, target.coordinatorPaneId);
        if (!coord || !coord.paneId) continue;
        this.enqueue(target.projectId, {
          paneId: agent.id,
          title: agent.title,
          role: target.role,
          status: agent.status,
          summary,
        });
      }
    }

    for (const id of this.prevStatus.keys()) {
      if (!this.seenWorkers.has(id)) this.prevStatus.delete(id);
    }
    this.primed = true;
  }

  private enqueue(projectId: string, item: PendingReportItem): void {
    let bucket = this.queued.get(projectId);
    if (!bucket) {
      bucket = new Map();
      this.queued.set(projectId, bucket);
    }
    bucket.set(item.paneId, item);
    if (this.timers.has(projectId)) return;
    const timer = setTimeout(() => {
      this.timers.delete(projectId);
      void this.flush(projectId);
    }, this.batchMs);
    this.timers.set(projectId, timer);
  }

  private async flush(projectId: string): Promise<void> {
    const bucket = this.queued.get(projectId);
    this.queued.delete(projectId);
    if (!bucket || bucket.size === 0) return;
    const project = this.store.get(projectId);
    if (!project || !project.autoReport || !project.coordinatorPaneId) return;
    const coord = this.latestSnapshot?.agents.find((a) => a.id === project.coordinatorPaneId);
    // 코디네이터가 없거나 질문·권한 대기 중이면 방해하지 않는다.
    if (!coord || !coord.paneId || coord.status === "blocked") return;
    const lines = [`[프로젝트 자동 보고 · ${project.name}]`];
    for (const item of bucket.values()) {
      const tag = item.status === "blocked" ? "확인 필요(사람 결정 대기)" : "완료";
      const role = item.role ? ` (${item.role})` : "";
      lines.push(`- ${item.title}${role} [\`${item.paneId}\`] → ${tag}: ${item.summary}`);
    }
    lines.push(`상세 확인: \`bun ${this.ctlPath} read --project ${project.id} --pane <paneId>\``);
    try {
      await this.deliver(coord.paneId, lines.join("\n"));
    } catch {
      // 코디네이터가 일시적으로 바쁘거나 입력창에 초안이 있으면 무한 재시도 없이 조용히 넘긴다.
    }
  }

  dispose(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    this.queued.clear();
    this.prevStatus.clear();
    this.seenWorkers.clear();
    this.workerTargets.clear();
    this.cachedProjectsRef = undefined;
    this.primed = false;
    this.latestSnapshot = undefined;
  }
}

type Handler = (req: Request) => Response | Promise<Response>;
type Body = Record<string, unknown>;

export interface ProjectRouteDeps {
  store: ProjectStore;
  world: World;
  bridge: ControlBridge;
  readonly: boolean;
  guarded(handler: Handler): Handler;
  json(body: unknown, status?: number): Response;
  refresh(): void;
  fresh(): Promise<WorldSnapshot | undefined>;
  /** 스폰 준비 대기 상한·간격(ms). 시험에서만 짧게 줄인다. */
  spawnReadyMs?: number;
  spawnPollMs?: number;
}

const READONLY_TEXT = L("보기 전용으로 띄운 서버입니다(AGENT_WORLD_READONLY=1).", "This server is read-only (AGENT_WORLD_READONLY=1).");
const NOT_JSON = L("요청 본문이 JSON 이 아닙니다.", "The request body is not JSON.");

function str(body: Body, key: string, max = 400): string {
  const v = body[key];
  if (v === undefined || v === null) return "";
  if (typeof v !== "string") throw new ProjectError(L(`${key} 는 문자열이어야 합니다.`, `${key} must be a string.`), 400);
  if (v.length > max) throw new ProjectError(L(`${key} 가 너무 깁니다.`, `${key} is too long.`), 400);
  return v;
}

/** 프로젝트에 연결된 저장소 경로인지 확인한다(임의 폴더로의 무단 스폰 차단). */
function resolveProjectRepo(project: ProjectSummary, rawPath: string): ProjectRepo {
  const target = resolve(expandHome(rawPath.trim()));
  const matched = project.repos.find((r) => r.path === target);
  if (!matched) {
    throw new ProjectError(
      L(`이 마을에 묶인 집(폴더)이 아닙니다: ${target}`, `This folder is not linked to the village: ${target}`),
      403,
      "repo_not_linked",
    );
  }
  return matched;
}

/** 코디네이터가 프로젝트 소속 워커만 제어할 수 있도록 스코프를 강제한다. */
function assertProjectWorker(project: ProjectSummary, paneId: string): ProjectMember {
  const member = project.members.find((m) => m.paneId === paneId);
  if (!member) {
    throw new ProjectError(
      L("이 마을에 속한 주민이 아닙니다.", "That pane is not a resident in this village."),
      403,
      "not_project_worker",
    );
  }
  return member;
}

/** 프로젝트가 소속 에이전트(코디네이터 또는 워커)를 포함하는지 확인한다. */
function isProjectAgent(project: ProjectSummary, paneId: string): boolean {
  return project.coordinatorPaneId === paneId || project.members.some((m) => m.paneId === paneId);
}

/** 방금 띄운 에이전트가 herdr 에 나타나 지시를 받을 준비가 될 때까지 경량 has() 로 기다린 뒤 스냅샷을 1회 갱신한다. */
async function waitAgentReady(
  world: Pick<World, "has">,
  fresh: () => Promise<WorldSnapshot | undefined>,
  paneId: string,
  readyMs = SPAWN_READY_MS,
  pollMs = SPAWN_POLL_MS,
): Promise<boolean> {
  for (const until = Date.now() + readyMs; Date.now() < until; await Bun.sleep(pollMs)) {
    let ready = false;
    try {
      ready = await world.has("agent", paneId);
    } catch {
      // herdr 일시 오류는 조용히 재시도한다.
    }
    if (ready) {
      await fresh();
      return true;
    }
  }
  return false;
}

function summarizeWorker(agent: AgentView | undefined, member: ProjectMember, pane?: PaneView) {
  if (!agent) {
    if (pane) {
      return {
        paneId: member.paneId,
        role: member.role,
        joinedAt: member.joinedAt,
        briefedAt: member.briefedAt,
        online: false,
        paneAlive: true,
        status: "offline" as const,
        offlineReason: "no_agent" as const,
        workspaceId: pane.workspaceId,
        cwd: pane.cwd || undefined,
        title: pane.title || pane.label || undefined,
      };
    }
    return {
      paneId: member.paneId,
      role: member.role,
      joinedAt: member.joinedAt,
      briefedAt: member.briefedAt,
      online: false,
      paneAlive: false,
      status: "offline" as const,
      offlineReason: "pane_closed" as const,
    };
  }
  return {
    paneId: member.paneId,
    role: member.role,
    joinedAt: member.joinedAt,
    briefedAt: member.briefedAt,
    online: true,
    paneAlive: true,
    title: agent.title,
    vendor: agent.vendor,
    model: agent.model,
    effort: agent.effort,
    status: agent.status,
    workspaceId: agent.workspaceId,
    workspaceLabel: agent.workspaceLabel,
    cwd: agent.cwd,
    branch: agent.branch,
    activity: agent.activity?.text,
    lastReplyPreview: agent.lastReply?.slice(0, 600),
    pending: agent.pending ? { tool: agent.pending.tool, detail: agent.pending.detail, asksUser: agent.pending.asksUser } : undefined,
    hasAsk: Boolean(agent.ask),
    hasPlan: Boolean(agent.plan),
    hasReview: Boolean(agent.review),
    statusSince: agent.statusSince,
  };
}

export function projectRoutes(deps: ProjectRouteDeps): Record<string, { GET?: Handler; POST?: Handler }> {
  const { store, world, bridge, readonly, guarded, json, refresh, fresh, spawnReadyMs, spawnPollMs } = deps;

  const fail = (e: unknown, lang: Lang): Response => {
    if (e instanceof ProjectError) return json({ error: say(e.text, lang), code: e.code }, e.status);
    const err = e as { status?: number; code?: string; text?: Text; message?: string };
    const status = typeof err.status === "number" && err.status >= 400 && err.status < 600 ? err.status : 500;
    const msg = err.text ? say(err.text, lang) : (err.message ?? "error");
    return json({ error: msg, ...(err.code ? { code: err.code } : {}) }, status);
  };

  const mutate = (work: (body: Body, lang: Lang) => Promise<unknown>, shouldRefresh = true): { POST: Handler } => ({
    POST: guarded(async (req) => {
      const lang = langOf(req);
      if (readonly) return json({ error: say(READONLY_TEXT, lang), code: "readonly" }, 403);
      let body: Body;
      try {
        const parsed = await req.json();
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error();
        body = parsed as Body;
      } catch {
        return json({ error: say(NOT_JSON, lang) }, 400);
      }
      try {
        const out = await work(body, lang);
        if (shouldRefresh) refresh();
        return json({ ok: true, ...(typeof out === "object" && out !== null ? out : {}) });
      } catch (e) {
        return fail(e, lang);
      }
    }),
  });

  const handleSpawn = async (body: Body, opts: { asCoordinator: boolean; enforceLinkedRepo: boolean }) => {
    const projectId = str(body, "projectId", 80) || str(body, "project", 80);
    const project = store.need(projectId);
    const repoPathRaw = str(body, "repoPath", 4096) || str(body, "repo", 4096);
    const repo = opts.enforceLinkedRepo
      ? resolveProjectRepo(project, repoPathRaw)
      : repoPathRaw
        ? resolveProjectRepo(project, repoPathRaw)
        : project.repos[0];
    if (!repo) throw new ProjectError(L("마을에 묶인 집(폴더)이 없습니다. 먼저 폴더를 추가해 주세요.", "No house is linked to this village. Add a folder first."), 400, "no_repo");

    const kind = str(body, "kind", 40) || "claude";
    const role = cleanLabel(body.role);
    const task = str(body, "prompt", 120_000);
    const worktree = body.worktree === true;
    const reuseWorkspace = body.reuseWorkspace !== false && !worktree;
    const extraArgs = Array.isArray(body.args) ? (body.args.filter((x): x is string => typeof x === "string") as string[]) : [];
    // Claude Code 신규 코디네이터에만 전역 설정을 건드리지 않는 세션 전용 `--mcp-config` 를 자동 주입한다.
    let hasMcp = false;
    if (opts.asCoordinator && kind === "claude" && body.attachMcp !== false && !extraArgs.some((a) => a === "--mcp-config" || a.startsWith("--mcp-config="))) {
      const mcpConfigPath = await writeClaudeMcpConfig(store, project.id);
      extraArgs.push("--mcp-config", mcpConfigPath);
      hasMcp = true;
    }
    const spawned = await bridge.spawnAgent({
      repoPath: repo.path,
      label: str(body, "label", 80).trim() || undefined,
      worktree,
      branch: str(body, "branch", 120).trim() || undefined,
      base: str(body, "base", 120).trim() || repo.defaultBase,
      trust: body.trust === true,
      reuseWorkspace,
      kind,
      name: str(body, "name", 40).trim() || undefined,
      model: str(body, "model", 120).trim() || undefined,
      effort: str(body, "effort", 20).trim() || undefined,
      codeMode: body.codeMode === true,
      twin: body.twin === true,
      yolo: body.yolo === true,
      args: extraArgs.length > 0 ? extraArgs : undefined,
    });

    let updated: ProjectSummary;
    if (opts.asCoordinator) {
      updated = await store.assignCoordinator(project.id, spawned.paneId);
    } else {
      updated = (await store.addMembers(project.id, [{ paneId: spawned.paneId, role }])).project;
    }

    const docs = await store.readDocs(project.id);
    const brief = opts.asCoordinator
      ? buildCoordinatorBrief(updated, docs, { initialGoal: task, hasMcp })
      : buildWorkerBrief(updated, docs, { role, task });

    let briefed = false;
    let briefError: string | undefined;
    let briefCode: string | undefined;
    let blockedReason: "trust_prompt" | undefined;
    let tail: string | undefined;
    if (body.sendBrief !== false) {
      const ready = await waitAgentReady(world, fresh, spawned.paneId, spawnReadyMs, spawnPollMs);
      if (ready) {
        try {
          await bridge.sendPrompt(spawned.paneId, brief, { booting: true, naturalLanguage: true });
          briefed = true;
          if (!opts.asCoordinator) updated = await store.markBriefed(project.id, spawned.paneId);
        } catch (e) {
          const err = e as { message?: string; code?: string };
          briefError = err.message ?? "error";
          briefCode = err.code;
          if (err.code === "agent_blocked") {
            const raw = await bridge.readScreen?.(spawned.paneId).catch(() => undefined);
            if (raw) {
              if (trustPromptDetail(raw)) blockedReason = "trust_prompt";
              tail = screenTail(raw);
            }
          }
        }
      } else {
        const snap = await fresh().catch(() => undefined);
        const pane = snap?.panes?.find((p) => p.id === spawned.paneId);
        if (snap && !pane) {
          briefCode = "pane_closed";
          briefError = "새로 연 pane 이 준비 전에 닫혔습니다.";
        } else {
          const raw = await bridge.readScreen?.(spawned.paneId).catch(() => undefined);
          tail = raw ? screenTail(raw) : undefined;
          if (raw && trustPromptDetail(raw)) {
            briefCode = "agent_blocked";
            blockedReason = "trust_prompt";
            briefError = "새 폴더/저장소 신뢰 승인을 기다리는 중입니다. 터미널에서 신뢰를 승인한 뒤 다시 보내 주세요.";
          } else {
            briefCode = "agent_not_ready";
            briefError = "에이전트 준비 대기 시간을 넘겼습니다. 잠시 뒤 맥락 주입으로 보내세요.";
          }
        }
      }
    }

    return {
      project: updated,
      spawned,
      briefed,
      ...(briefError ? { briefError } : {}),
      ...(briefCode ? { briefCode } : {}),
      ...(blockedReason ? { blockedReason } : {}),
      ...(tail ? { screenTail: tail } : {}),
    };
  };

  return {
    "/api/projects": {
      GET: guarded(async () => {
        await store.load();
        return json({ projects: store.list() });
      }),
      ...mutate(async (body) => {
        const project = await store.create({
          name: str(body, "name", 80),
          description: str(body, "description", 300),
          repos: body.repos ?? [],
          autoReport: body.autoReport !== false,
          quietWorkerPush: body.quietWorkerPush !== false,
          instructions: str(body, "instructions", PROJECT_INSTRUCTIONS_MAX),
          memory: str(body, "memory", PROJECT_MEMORY_MAX),
        });
        return { project };
      }),
    },
    "/api/projects/detail": {
      GET: guarded(async (req) => {
        const lang = langOf(req);
        try {
          const id = new URL(req.url).searchParams.get("id") ?? "";
          await store.load();
          const project = store.need(id);
          const docs = await store.readDocs(id);
          return json({ project, ...docs, ctlPath: ctlScriptPath(), mcpPath: mcpScriptPath(), bunPath: process.execPath });
        } catch (e) {
          return fail(e, lang);
        }
      }),
    },
    "/api/projects/update": mutate(async (body) => {
      const id = str(body, "id", 80);
      const project = await store.update(id, {
        ...(body.name !== undefined ? { name: str(body, "name", 80) } : {}),
        ...(body.description !== undefined ? { description: str(body, "description", 300) } : {}),
        ...(body.repos !== undefined ? { repos: body.repos } : {}),
        ...(body.autoReport !== undefined ? { autoReport: body.autoReport === true } : {}),
        ...(body.quietWorkerPush !== undefined ? { quietWorkerPush: body.quietWorkerPush === true } : {}),
      });
      return { project };
    }),
    "/api/projects/delete": mutate(async (body) => {
      await store.delete(str(body, "id", 80));
      return {};
    }),
    "/api/projects/docs": mutate(async (body) => {
      const id = str(body, "id", 80);
      const kind = str(body, "kind", 32);
      if (kind === "instructions") {
        const project = await store.writeInstructions(id, str(body, "text", PROJECT_INSTRUCTIONS_MAX));
        return { project };
      }
      if (kind === "memory") {
        const project = await store.writeMemory(id, str(body, "text", PROJECT_MEMORY_MAX));
        return { project };
      }
      throw new ProjectError(L("kind 는 instructions 또는 memory 여야 합니다.", "kind must be instructions or memory."), 400);
    }),
    "/api/projects/coordinator": mutate(async (body) => {
      const id = str(body, "id", 80);
      const paneIdRaw = body.paneId;
      const paneId = paneIdRaw === null || paneIdRaw === "" ? null : str(body, "paneId", 120).trim();
      if (paneId && !(await world.has("agent", paneId))) {
        throw new ProjectError(L("지금 herdr 에 떠 있는 에이전트 세션이 아닙니다.", "That agent session is not currently running in herdr."), 404, "no_agent");
      }
      const project = await store.assignCoordinator(id, paneId);
      let briefed = false;
      let briefError: string | undefined;
      if (paneId && body.sendBrief === true) {
        const docs = await store.readDocs(id);
        const brief = buildCoordinatorBrief(project, docs, { initialGoal: str(body, "goal", 20_000) });
        try {
          await bridge.sendPrompt(paneId, brief, { naturalLanguage: true });
          briefed = true;
        } catch (e) {
          briefError = (e as Error).message;
        }
      }
      return { project, briefed, ...(briefError ? { briefError } : {}) };
    }),
    "/api/projects/members/add": mutate(async (body) => {
      const id = str(body, "id", 80);
      const raw = body.members;
      if (!Array.isArray(raw) || raw.length === 0 || raw.length > 32) {
        throw new ProjectError(L("합류할 주민을 1명 이상 골라 주세요.", "Select at least one resident to add."), 400);
      }
      const entries: Array<{ paneId: string; role?: string }> = [];
      for (const item of raw) {
        const paneId = typeof item === "string" ? item.trim() : typeof (item as { paneId?: unknown })?.paneId === "string" ? (item as { paneId: string }).paneId.trim() : "";
        if (!paneId) continue;
        if (!(await world.has("agent", paneId))) continue;
        const role = typeof item === "object" && item !== null ? cleanLabel((item as { role?: unknown }).role) : undefined;
        entries.push({ paneId, ...(role ? { role } : {}) });
      }
      if (entries.length === 0) {
        throw new ProjectError(L("편입할 수 있는 실행 중인 에이전트가 없습니다.", "No running agents were found to attach."), 404);
      }
      let { project, added } = await store.addMembers(id, entries);
      const briefed: string[] = [];
      if (body.sendBrief === true) {
        const docs = await store.readDocs(id);
        for (const entry of entries) {
          if (entry.paneId === project.coordinatorPaneId) continue;
          const brief = buildWorkerBrief(project, docs, { role: entry.role });
          try {
            await bridge.sendPrompt(entry.paneId, brief, { naturalLanguage: true });
            project = await store.markBriefed(id, entry.paneId);
            briefed.push(entry.paneId);
          } catch {
            // 일부 워커가 blocked/입력 초안 상태여도 편입 자체는 성공시킨다.
          }
        }
      }
      return { project, added, briefed };
    }),
    "/api/projects/members/update": mutate(async (body) => {
      const id = str(body, "id", 80);
      const paneId = str(body, "paneId", 120).trim();
      const project = await store.updateMember(id, paneId, {
        ...(body.role !== undefined ? { role: str(body, "role", 80) } : {}),
        ...(body.moveToProjectId !== undefined ? { moveToProjectId: str(body, "moveToProjectId", 80) } : {}),
      });
      return { project };
    }),
    "/api/projects/members/remove": mutate(async (body) => {
      const project = await store.removeMember(str(body, "id", 80), str(body, "paneId", 120).trim());
      return { project };
    }),
    "/api/projects/members/brief": mutate(async (body) => {
      const id = str(body, "id", 80);
      const paneId = str(body, "paneId", 120).trim();
      const project = store.need(id);
      if (!isProjectAgent(project, paneId)) {
        throw new ProjectError(L("이 마을에 속하지 않은 주민입니다.", "That resident does not belong to this village."), 403);
      }
      const docs = await store.readDocs(id);
      const isCoord = project.coordinatorPaneId === paneId;
      const member = project.members.find((m) => m.paneId === paneId);
      const prompt = isCoord
        ? buildCoordinatorBrief(project, docs, { initialGoal: str(body, "task", 20_000) })
        : buildWorkerBrief(project, docs, { role: member?.role, task: str(body, "task", 20_000) });
      await bridge.sendPrompt(paneId, prompt, { naturalLanguage: true });
      const updated = isCoord ? project : await store.markBriefed(id, paneId);
      return { project: updated };
    }),
    "/api/projects/members/prune": mutate(async (body) => {
      const id = str(body, "id", 80);
      const snap = await fresh();
      const alive = new Set((snap?.agents ?? []).map((a) => a.id));
      const { project, removed } = await store.pruneOffline(id, alive);
      return { project, removed };
    }),
    "/api/projects/spawn": mutate(async (body) => handleSpawn(body, { asCoordinator: body.asCoordinator === true, enforceLinkedRepo: false })),

    // ── 코디네이터 CLI 전용 스코프 제한 API ───────────────────────────────────────────────────────
    // 프로젝트 연결 저장소와 소속 워커 범위 안에서만 조회·스폰·지시·중단·메모리 기록을 허용한다.
    // 권한 승인·플랜 승인·집 철거 같은 위험 동작은 노출하지 않고 사람 UI 로만 남긴다.
    "/api/projects/ctl/overview": {
      GET: guarded(async (req) => {
        const lang = langOf(req);
        try {
          const projectId = new URL(req.url).searchParams.get("project") ?? "";
          await store.load();
          const project = store.need(projectId);
          const snap = (await fresh()) ?? (await world.snapshot(true));
          const byId = new Map(snap.agents.map((a) => [a.id, a]));
          const paneById = new Map((snap.panes ?? []).map((p) => [p.id, p]));
          const coord = project.coordinatorPaneId ? byId.get(project.coordinatorPaneId) : undefined;
          return json({
            project: {
              id: project.id,
              name: project.name,
              description: project.description,
              autoReport: project.autoReport,
              repos: project.repos,
              instructionsPath: store.instructionsPath(project.id),
              memoryPath: store.memoryPath(project.id),
            },
            coordinator: project.coordinatorPaneId
              ? {
                  paneId: project.coordinatorPaneId,
                  online: Boolean(coord),
                  title: coord?.title,
                  vendor: coord?.vendor,
                  model: coord?.model,
                  status: coord?.status ?? "offline",
                }
              : null,
            workers: project.members.map((m) => summarizeWorker(byId.get(m.paneId), m, paneById.get(m.paneId))),
          });
        } catch (e) {
          return fail(e, lang);
        }
      }),
    },
    "/api/projects/ctl/read": {
      GET: guarded(async (req) => {
        const lang = langOf(req);
        try {
          const params = new URL(req.url).searchParams;
          const projectId = params.get("project") ?? "";
          const paneId = params.get("pane") ?? "";
          await store.load();
          const project = store.need(projectId);
          const member = assertProjectWorker(project, paneId);
          const snap = (await fresh()) ?? (await world.snapshot(true));
          const agent = snap.agents.find((a) => a.id === paneId);
          const pane = (snap.panes ?? []).find((p) => p.id === paneId);
          if (!agent) {
            const raw = pane ? await bridge.readScreen?.(paneId).catch(() => undefined) : undefined;
            const tail = raw ? screenTail(raw) : undefined;
            const blockedReason = raw && trustPromptDetail(raw) ? ("trust_prompt" as const) : undefined;
            return json({
              worker: summarizeWorker(undefined, member, pane),
              reply: null,
              recent: [],
              diff: null,
              ...(blockedReason ? { blockedReason } : {}),
              ...(tail ? { screenTail: tail } : {}),
            });
          }
          const needsBlockedScreen = agent.status === "blocked" && !agent.pending && !agent.ask && !agent.plan;
          const [reply, diff, plan, rawScreen] = await Promise.all([
            world.replyText(agent.id).catch(() => undefined),
            world.diffView(agent.id, undefined, false).catch(() => undefined),
            agent.plan ? world.planText(agent.id).catch(() => undefined) : Promise.resolve(undefined),
            needsBlockedScreen ? bridge.readScreen?.(agent.id).catch(() => undefined) : Promise.resolve(undefined),
          ]);
          const tail = rawScreen ? screenTail(rawScreen) : undefined;
          const blockedReason = rawScreen && trustPromptDetail(rawScreen) ? ("trust_prompt" as const) : undefined;
          return json({
            worker: summarizeWorker(agent, member, pane),
            reply: reply?.text ?? agent.lastReply ?? null,
            replyTruncated: reply?.truncated ?? false,
            recent: agent.recent.slice(-12),
            pending: agent.pending ?? null,
            ask: agent.ask ?? null,
            plan: plan ? { name: plan.name, preview: plan.text.slice(0, 4000) } : null,
            ...(blockedReason ? { blockedReason } : {}),
            ...(tail ? { screenTail: tail } : {}),
            diff: diff
              ? {
                  branch: diff.branch,
                  base: diff.base,
                  files: diff.files.map((f) => ({ path: f.path, status: f.status, added: f.add, removed: f.del })),
                }
              : null,
          });
        } catch (e) {
          return fail(e, lang);
        }
      }),
    },
    "/api/projects/ctl/spawn": mutate(async (body) => handleSpawn(body, { asCoordinator: false, enforceLinkedRepo: true })),
    "/api/projects/ctl/send": mutate(async (body) => {
      const projectId = str(body, "project", 80) || str(body, "projectId", 80);
      const paneId = str(body, "paneId", 120).trim() || str(body, "pane", 120).trim();
      const prompt = str(body, "prompt", 120_000).trim();
      if (!prompt) throw new ProjectError(L("보낼 지시가 비어 있습니다.", "Prompt is empty."), 400);
      const project = store.need(projectId);
      assertProjectWorker(project, paneId);
      await bridge.sendPrompt(paneId, prompt, { naturalLanguage: true });
      return { paneId };
    }),
    "/api/projects/ctl/stop": mutate(async (body) => {
      const projectId = str(body, "project", 80) || str(body, "projectId", 80);
      const paneId = str(body, "paneId", 120).trim() || str(body, "pane", 120).trim();
      const project = store.need(projectId);
      assertProjectWorker(project, paneId);
      await bridge.stopAgent(paneId);
      return { paneId };
    }),
    "/api/projects/ctl/retire": mutate(async (body) => {
      const projectId = str(body, "project", 80) || str(body, "projectId", 80);
      const paneId = str(body, "paneId", 120).trim() || str(body, "pane", 120).trim();
      if (!paneId) throw new ProjectError(L("paneId 가 비어 있습니다.", "paneId is empty."), 400);
      const close = body.close === true;
      const project = store.need(projectId);
      // 코디네이터 본인과 타 프로젝트·미소속 패인은 거절한다.
      if (project.coordinatorPaneId === paneId) {
        throw new ProjectError(L("마을 반장(코디네이터) 본인은 퇴장시킬 수 없습니다.", "The village coordinator cannot be retired."), 403, "not_project_worker");
      }
      assertProjectWorker(project, paneId);
      const snap = (await fresh()) ?? (await world.snapshot(true));
      const agent = snap.agents.find((a) => a.id === paneId);
      if (agent && (agent.status === "working" || agent.status === "blocked")) {
        throw new ProjectError(
          agent.status === "working"
            ? L("일하는 중인 주민은 퇴장시킬 수 없습니다. 작업이 끝난 뒤 다시 시도해 주세요.", "Cannot retire a working resident. Try again once the task finishes.")
            : L("확인·승인을 기다리는 중인 주민은 퇴장시킬 수 없습니다.", "Cannot retire a resident waiting for confirmation or approval."),
          409,
          agent.status === "working" ? "worker_working" : "worker_blocked",
        );
      }
      if (!close) {
        const updated = await store.removeMember(project.id, paneId);
        return { project: updated, paneId, closed: false };
      }
      const online = Boolean(agent) || (snap.panes ?? []).some((p) => p.id === paneId);
      const closeResult = online && bridge.closePane ? await bridge.closePane(paneId) : { closed: false };
      // closePane 내부의 panesClosed 가 이미 명단에서 뺐더라도 removeMember 는 멱등하게 최신 상태를 돌려준다.
      const updated = await store.removeMember(project.id, paneId);
      return {
        project: updated,
        paneId,
        closed: closeResult.closed,
        ...(closeResult.scope ? { scope: closeResult.scope } : {}),
      };
    }),
    "/api/projects/ctl/memory": mutate(async (body) => {
      const projectId = str(body, "project", 80) || str(body, "projectId", 80);
      const mode = str(body, "mode", 20) || "append";
      const text = str(body, "text", PROJECT_MEMORY_MAX);
      const project = mode === "replace" ? await store.writeMemory(projectId, text) : await store.appendMemory(projectId, text);
      return { project };
    }),
  };
}
