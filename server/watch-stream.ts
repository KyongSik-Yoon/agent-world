import type { Activity, AgentStatus, AgentView, ProjectSummary, SnapshotPatch, WorldSnapshot } from "../shared/types.ts";
import { sameAgentView, sameValue } from "./world.ts";

export type StreamMode = "full" | "watch";
export type SnapshotRest = Omit<WorldSnapshot, "agents" | "at">;

function cloneValue<T>(v: T): T {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(cloneValue) as unknown as T;
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = cloneValue(val);
  return out as T;
}

/**
 * TailedLog 가 `recent` 배열과 활동 `error` 필드를 제자리에서 갱신하므로 가변 객체는 캐시 보관 시 얕게 복제해 분리한다.
 * World.paneView() 가 이미 복제·동결(freeze)해 둔 불변 AgentView 는 복제 없이 참조를 그대로 보관해
 * 다음 유휴 틱의 `sameAgentView(prev, agent)` 가 `a === b` O(1) 즉시 통과하도록 한다.
 */
function storeAgentForCache(agent: AgentView): AgentView {
  if (Object.isFrozen(agent)) return agent;
  return {
    ...agent,
    recent: agent.recent.map((a) => ({ ...a })),
    activity: agent.activity ? { ...agent.activity } : undefined,
    queued: agent.queued ? [...agent.queued] : undefined,
  };
}

/** 변경 시에만 새 불변 참조를 발급하는 최상위 스냅샷 필드(캐시 보관 시 깊은 복제 생략 → 유휴 틱 O(1) 참조 비교). */
const IMMUTABLE_REST_KEYS = new Set(["projects"]);

function storeRestValue(key: string, val: unknown): unknown {
  return IMMUTABLE_REST_KEYS.has(key) ? val : cloneValue(val);
}

/**
 * 직전 `rest`(agents·at 제외 최상위 필드)와 새 `rest`를 최상위 필드별로 비교해 달라진 필드만 패치에 담는다.
 * 이전에 값이 있던 선택 필드(`herdrError`, `session` 등)가 `undefined` 로 사라지면 `null` 로 내려
 * 클라이언트의 `{ ...current, ...rest }` 병합에서 옛 값이 지워지도록 보장한다.
 */
export function diffSnapshotRest(
  prev: SnapshotRest | undefined,
  next: SnapshotRest,
): { changed: boolean; patch: Partial<SnapshotRest>; stored: SnapshotRest } {
  const prevRec = prev as unknown as Record<string, unknown> | undefined;
  const nextRec = next as unknown as Record<string, unknown>;
  if (!prevRec) {
    const stored: Record<string, unknown> = {};
    for (const key in nextRec) {
      if (!Object.hasOwn(nextRec, key)) continue;
      const val = nextRec[key];
      if (val !== undefined) stored[key] = storeRestValue(key, val);
    }
    return { changed: true, patch: next, stored: stored as unknown as SnapshotRest };
  }
  const stored: Record<string, unknown> = {};
  const patch: Record<string, unknown> = {};
  let changed = false;

  for (const key in nextRec) {
    if (!Object.hasOwn(nextRec, key)) continue;
    const prevVal = Object.hasOwn(prevRec, key) ? prevRec[key] : undefined;
    const nextVal = nextRec[key];
    if (sameValue(prevVal, nextVal)) {
      if (prevVal !== undefined) stored[key] = IMMUTABLE_REST_KEYS.has(key) ? nextVal : prevVal;
    } else {
      changed = true;
      if (nextVal === undefined) {
        patch[key] = null;
      } else {
        stored[key] = storeRestValue(key, nextVal);
        patch[key] = nextVal;
      }
    }
  }
  for (const key in prevRec) {
    if (!Object.hasOwn(prevRec, key) || Object.hasOwn(nextRec, key)) continue;
    if (prevRec[key] !== undefined) {
      changed = true;
      patch[key] = null;
    }
  }

  return { changed, patch: patch as Partial<SnapshotRest>, stored: stored as unknown as SnapshotRest };
}

/**
 * `mode=full` SSE 구독자 전체가 공유하는 증분 상태 추적기.
 * `sameAgentView` 와 최상위 필드별 `sameValue` 비교로 유휴 틱에서 `JSON.stringify` 를 0회로 줄인다.
 */
export class FullStreamTracker {
  private sentAgents = new Map<string, AgentView>();
  private sentOrder = "";
  private sentRest: SnapshotRest | undefined;

  get hasBaseline(): boolean {
    return this.sentRest !== undefined || this.sentOrder !== "" || this.sentAgents.size > 0;
  }

  clear(): void {
    this.sentAgents.clear();
    this.sentOrder = "";
    this.sentRest = undefined;
  }

  diff(
    snapshot: WorldSnapshot,
    hasPrimed: boolean,
  ): {
    dirty: boolean;
    patch?: SnapshotPatch;
  } {
    const { agents, at, ...rest } = snapshot;
    const now = new Map<string, AgentView>();
    const changed: AgentView[] = [];
    const orderList = new Array<string>(agents.length);
    for (let i = 0; i < agents.length; i += 1) {
      const agent = agents[i]!;
      orderList[i] = agent.id;
      const prev = this.sentAgents.get(agent.id);
      if (prev && sameAgentView(prev, agent)) {
        now.set(agent.id, Object.isFrozen(agent) ? agent : prev);
        continue;
      }
      now.set(agent.id, storeAgentForCache(agent));
      if (hasPrimed) changed.push(agent);
    }
    const order = orderList.join("\n");
    const orderChanged = order !== this.sentOrder;
    const restDiff = diffSnapshotRest(this.sentRest, rest);
    const restChanged = hasPrimed ? restDiff.changed : true;
    const dirty = !hasPrimed || changed.length > 0 || orderChanged || restChanged;

    this.sentAgents = now;
    this.sentOrder = order;
    this.sentRest = restDiff.stored;

    if (!hasPrimed || !dirty) return { dirty };
    const patch: SnapshotPatch = {
      at,
      order: orderList,
      agents: changed,
      ...(restDiff.changed ? restDiff.patch : {}),
    };
    return { dirty: true, patch };
  }
}

/** 자비스 보고 모드(`mode=watch`)에 내려보내는 프로젝트 소속 역할(단독 세션은 생략). */
export type WatchProjectRole = "leader" | "worker";

/**
 * 자비스 보고 모드(`mode=watch`) 클라이언트에 내려보내는 경량 에이전트 뷰.
 * 알림 판정(`Announcer`)과 HUD 세션 목록(`HudSessionStore`)이 실제로 사용하는 최소 필드만 유지해
 * `working` 중 도구 호출·토큰·활동(`recent`)·웹 UI 메타 변경으로 발생하는 불필요한 SSE 패치를 차단한다.
 */
export interface WatchAgentView {
  id: string;
  name?: string;
  workspaceLabel: string;
  title: string;
  status: AgentStatus;
  /** 프로젝트 반장(`leader`) 또는 소속 워커(`worker`). 프로젝트에 속하지 않은 단독 세션은 생략한다. */
  projectRole?: WatchProjectRole;
  compacted?: boolean;
  summarized?: boolean;
  lastReply?: string;
  /** `recent` 배열 전체 대신 마지막 `text` 활동의 시각만 전달해 묵은 응답 재낭독 판정에 쓴다. */
  lastTextAt?: string;
  /** `recent` 마지막 항목이 `compact` 인지 여부(컴팩션 직후 재낭독 방지). */
  lastCompact?: boolean;
  pending?: AgentView["pending"];
  ask?: AgentView["ask"];
  logUpdatedAt?: number;
}

export interface WatchSnapshotPayload {
  at: number;
  order: string[];
  agents: WatchAgentView[];
}

export interface WatchPatchPayload {
  at: number;
  order: string[];
  agents: WatchAgentView[];
}

/** `/api/events?mode=watch` 쿼리를 해석한다. 알 수 없거나 비어 있으면 기본 `"full"` 로 하위 호환한다. */
export function parseStreamMode(raw: string | null | undefined): StreamMode {
  return raw?.trim().toLowerCase() === "watch" ? "watch" : "full";
}

function lastTextActivityAt(recent: readonly Activity[]): string | undefined {
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const item = recent[i];
    if (item?.kind === "text" && item.at) return item.at;
  }
  return undefined;
}

function isLastActivityCompact(recent: readonly Activity[]): boolean {
  return recent.length > 0 && recent[recent.length - 1]?.kind === "compact";
}

function clonePending(pending: AgentView["pending"]): AgentView["pending"] {
  if (!pending) return undefined;
  return {
    ...pending,
    questions: pending.questions?.map((q) => ({
      ...q,
      options: q.options?.map((o) => ({ ...o })),
    })),
  };
}

function cloneAsk(ask: AgentView["ask"]): AgentView["ask"] {
  if (!ask) return undefined;
  return {
    ...ask,
    questions: ask.questions.map((q) => ({
      ...q,
      options: q.options?.map((o) => ({ ...o })),
    })),
  };
}

/**
 * 스냅샷의 `projects` 목록에서 에이전트별 프로젝트 역할(`leader`·`worker`) 맵을 만든다.
 * 프로젝트가 없으면 `null` 을 돌려줘 평소 틱에 추가 할당을 만들지 않으며,
 * 같은 paneId 가 코디네이터와 멤버에 중복돼 있더라도 `leader` 를 우선한다.
 */
export function buildProjectRoleMap(projects?: readonly ProjectSummary[]): Map<string, WatchProjectRole> | null {
  if (!projects || projects.length === 0) return null;
  let roles: Map<string, WatchProjectRole> | null = null;
  for (let i = 0; i < projects.length; i += 1) {
    const p = projects[i]!;
    const coord = p.coordinatorPaneId;
    if (coord) {
      roles ??= new Map<string, WatchProjectRole>();
      roles.set(coord, "leader");
    }
    for (let j = 0; j < p.members.length; j += 1) {
      const memberId = p.members[j]!.paneId;
      if (!memberId) continue;
      roles ??= new Map<string, WatchProjectRole>();
      if (roles.get(memberId) !== "leader") roles.set(memberId, "worker");
    }
  }
  return roles;
}

/**
 * 전체 `AgentView` 를 보고 모드 전용 경량 뷰로 투영한다.
 * - `working`·`blocked` 상태에서는 직전 확정 응답(`prev`)을 유지해 중간 텍스트나 로그 mtime 갱신으로 패치가 쏟아지지 않게 한다.
 * - `done`·`idle`·`unknown` 상태에서는 최신 확정 응답(`lastReply`, `lastTextAt`, `lastCompact`, `compacted`, `summarized`)을 반영한다.
 */
export function projectWatchAgent(
  agent: AgentView,
  prev?: WatchAgentView,
  projectRole?: WatchProjectRole,
): WatchAgentView {
  const out: WatchAgentView = {
    id: agent.id,
    workspaceLabel: agent.workspaceLabel,
    title: agent.title,
    status: agent.status,
  };
  if (agent.name) out.name = agent.name;
  if (projectRole) out.projectRole = projectRole;

  if (agent.status === "working") {
    const reply = prev !== undefined ? prev.lastReply : agent.lastReply;
    const textAt = prev !== undefined ? prev.lastTextAt : lastTextActivityAt(agent.recent);
    const updatedAt = prev !== undefined ? prev.logUpdatedAt : agent.logUpdatedAt;
    if (reply) out.lastReply = reply;
    if (textAt) out.lastTextAt = textAt;
    if (updatedAt !== undefined) out.logUpdatedAt = updatedAt;
    return out;
  }

  if (agent.status === "blocked") {
    const reply = prev !== undefined ? prev.lastReply : agent.lastReply;
    const textAt = prev !== undefined ? prev.lastTextAt : lastTextActivityAt(agent.recent);
    if (reply) out.lastReply = reply;
    if (textAt) out.lastTextAt = textAt;
    if (agent.pending) out.pending = clonePending(agent.pending);
    if (agent.ask) out.ask = cloneAsk(agent.ask);
    if (agent.logUpdatedAt !== undefined) out.logUpdatedAt = agent.logUpdatedAt;
    return out;
  }

  if (agent.compacted) out.compacted = true;
  if (agent.summarized) out.summarized = true;
  if (agent.lastReply) out.lastReply = agent.lastReply;
  const textAt = lastTextActivityAt(agent.recent);
  if (textAt) out.lastTextAt = textAt;
  if (isLastActivityCompact(agent.recent)) out.lastCompact = true;
  if (agent.logUpdatedAt !== undefined) out.logUpdatedAt = agent.logUpdatedAt;
  return out;
}

/** 두 WatchAgentView 가 `logUpdatedAt` 을 제외한 모든 보고·HUD 의미 필드에서 동일한지 구조 비교한다. */
export function sameWatchAgent(a: WatchAgentView, b: WatchAgentView): boolean {
  if (a === b) return true;
  if (
    a.id !== b.id ||
    a.name !== b.name ||
    a.workspaceLabel !== b.workspaceLabel ||
    a.title !== b.title ||
    a.status !== b.status ||
    a.projectRole !== b.projectRole ||
    a.compacted !== b.compacted ||
    a.summarized !== b.summarized ||
    a.lastReply !== b.lastReply ||
    a.lastTextAt !== b.lastTextAt ||
    a.lastCompact !== b.lastCompact
  ) {
    return false;
  }
  return sameValue(a.pending, b.pending) && sameValue(a.ask, b.ask);
}

/**
 * `mode=watch` SSE 구독자 전체가 공유하는 증분 상태 추적기.
 * 직전 투영 결과와 구조 비교해 실제 보고·HUD 의미 변화가 생긴 에이전트만 패치로 반환한다(유휴 시 JSON.stringify 0회).
 */
export class WatchStreamTracker {
  private sent = new Map<string, WatchAgentView>();
  private sentOrder = "";
  private lastProjectsRef: readonly ProjectSummary[] | undefined;
  private cachedRoles: Map<string, WatchProjectRole> | null = null;

  get hasBaseline(): boolean {
    return this.sentOrder !== "" || this.sent.size > 0;
  }

  clear(): void {
    this.sent.clear();
    this.sentOrder = "";
    this.lastProjectsRef = undefined;
    this.cachedRoles = null;
  }

  /** 불변 `projects` 참조가 바뀌었을 때만 역할 맵을 갱신해 유휴 틱에서 추가 할당을 만들지 않는다. */
  private rolesFor(projects: readonly ProjectSummary[] | undefined): Map<string, WatchProjectRole> | null {
    if (projects === this.lastProjectsRef) return this.cachedRoles;
    this.lastProjectsRef = projects;
    this.cachedRoles = buildProjectRoleMap(projects);
    return this.cachedRoles;
  }

  /** 신규 `mode=watch` 클라이언트에 즉시 내려줄 경량 전체 스냅샷을 만들고 기준 캐시가 비어 있으면 초기화한다. */
  snapshot(full: WorldSnapshot): WatchSnapshotPayload {
    const order = new Array<string>(full.agents.length);
    const agents = new Array<WatchAgentView>(full.agents.length);
    const next = new Map<string, WatchAgentView>();
    const roles = this.rolesFor(full.projects);
    for (let i = 0; i < full.agents.length; i += 1) {
      const agent = full.agents[i]!;
      const prev = this.sent.get(agent.id);
      const projected = projectWatchAgent(agent, prev, roles?.get(agent.id));
      order[i] = agent.id;
      agents[i] = projected;
      next.set(agent.id, projected);
    }
    if (!this.hasBaseline) {
      this.sent = next;
      this.sentOrder = order.join("\n");
    }
    return { at: full.at, order, agents };
  }

  /**
   * 새 전체 스냅샷과 직전 경량 기준을 비교한다.
   * `hasPrimed` 가 참일 때만 `patch` 변경 목록을 계산하며, 의미 있는 변화가 없으면 `dirty=false` 를 돌려준다.
   * `needSnapshot` 이 거짓이고 `hasPrimed` 가 참이면 불필요한 `projectedAll` 배열 할당을 생략한다.
   */
  diff(
    full: WorldSnapshot,
    hasPrimed: false,
  ): { dirty: boolean; snapshot: WatchSnapshotPayload; patch: WatchPatchPayload };
  diff(
    full: WorldSnapshot,
    hasPrimed: boolean,
    needSnapshot: true,
  ): { dirty: boolean; snapshot: WatchSnapshotPayload; patch: WatchPatchPayload };
  diff(
    full: WorldSnapshot,
    hasPrimed: boolean,
    needSnapshot?: boolean,
  ): { dirty: boolean; snapshot?: WatchSnapshotPayload; patch: WatchPatchPayload };
  diff(
    full: WorldSnapshot,
    hasPrimed: boolean,
    needSnapshot = !hasPrimed,
  ): {
    dirty: boolean;
    snapshot?: WatchSnapshotPayload;
    patch: WatchPatchPayload;
  } {
    const buildSnapshot = !hasPrimed || needSnapshot;
    const order = new Array<string>(full.agents.length);
    const projectedAll = buildSnapshot ? new Array<WatchAgentView>(full.agents.length) : undefined;
    const changed: WatchAgentView[] = [];
    const next = new Map<string, WatchAgentView>();
    const roles = this.rolesFor(full.projects);

    for (let i = 0; i < full.agents.length; i += 1) {
      const agent = full.agents[i]!;
      const prev = this.sent.get(agent.id);
      const projected = projectWatchAgent(agent, prev, roles?.get(agent.id));
      order[i] = agent.id;
      if (projectedAll) projectedAll[i] = projected;
      next.set(agent.id, projected);
      if (hasPrimed && (!prev || !sameWatchAgent(prev, projected))) {
        changed.push(projected);
      }
    }

    const orderKey = order.join("\n");
    const orderChanged = orderKey !== this.sentOrder;
    const dirty = !hasPrimed || changed.length > 0 || orderChanged;
    this.sent = next;
    this.sentOrder = orderKey;

    return {
      dirty,
      ...(projectedAll ? { snapshot: { at: full.at, order, agents: projectedAll } } : {}),
      patch: { at: full.at, order, agents: changed },
    };
  }
}
