// 스냅샷에 실을 주민(AgentView)의 순수 판별: 로그 요약에서 값을 고르고, 앞 틱의 것과 같은지 견주고, 얼려 둔다. 파일도 herdr 도 읽지 않는다.
//
// 유휴 틱마다 pane 수만큼 도는 길이다 — 견주기는 할당 없이 한다(sameValue·canReusePaneView).
import type { Activity, AgentStatus, AgentView } from "../shared/types.ts";
import { type LogSummary, refOf } from "./summary.ts";
import type { TailedLog } from "./tail.ts";
import type { Tracked } from "./world-tracked.ts";

export const STATUSES = new Set<AgentStatus>(["working", "blocked", "done", "idle", "unknown"]);

/** 터미널 제목이 에이전트가 붙인 이름이 아니라 셸 프롬프트나 하네스 기본값인지. */
export function isGenericTitle(title: string): boolean {
  return title === "" || /^[\w.-]+@[\w.-]+:/.test(title) || /^(claude code|codex|agy|antigravity|opencode|sakana|sakana code|sakanacode)$/i.test(title);
}

/**
 * 지금 하고 있는 일 — 마지막 활동. 마지막이 사용자 지시면 이번 턴에는 아직 한 일이 없으므로 비워 둔다.
 * 로그가 턴이 끝났다고 하는데도 비워 둔다: herdr 는 지시를 받자마자 working 이 되지만 그 지시가 로그에
 * 적혀 읽히기까지는 틈이 있고, 그 사이 마지막 활동은 지난 턴의 응답이다. 지난 턴의 활동을 끌어오면
 * 새 지시를 받고도 지난 응답을 말풍선에 단 채 일하러 간다.
 */
export function currentActivity(s: LogSummary): Activity | undefined {
  const last = s.recent[s.recent.length - 1];
  return !s.turnOpen || last?.kind === "user" ? undefined : last;
}

/**
 * pane 화면의 칸·줄 수. layouts 의 rect 는 herdr 가 그리는 테두리(pane_borders 설정)까지 친 크기라, 화면 줄 수(viewport_rows)와의
 * 차이로 테두리 폭을 알아 칸 수에서도 뺀다 — 그대로 쓰면 전체 화면이 없는 두 칸·두 줄까지 넣으려고 글자를 맞춘다.
 */
export function innerSize(rect: { width: number; height: number } | undefined, viewportRows: number | undefined): { cols?: number; rows?: number } {
  if (!rect) return viewportRows ? { rows: viewportRows } : {};
  const frame = viewportRows !== undefined ? rect.height - viewportRows : 0;
  if (frame < 0 || frame > 2) return { cols: rect.width, rows: rect.height };
  return { cols: rect.width - frame, rows: rect.height - frame };
}

/**
 * 지금 완료 상태를 가리키는 로그 지문(세션 + 마지막 응답·활동).
 * PC 재시작·herdr 복원으로 state_change_seq 가 초기화·변경되더라도 같은 세션의 로그에 새 응답·활동이 없으면
 * 같은 지문이 나오므로, 이미 확인 처리한 완료가 미확인 배지로 다시 뜨지 않게 한다.
 */
export function doneStamp(sessionId: string | undefined, recent: readonly Activity[], logUpdatedAt: number | undefined): string | undefined {
  if (!sessionId) return undefined;
  // thinking·compact 를 제외한 마지막 의미 있는 활동(보통 text)으로 지문을 만든다.
  // - 복원 시 부기 행으로 파일 mtimeMs 만 바뀌어도 마지막 활동은 그대로여서 오탐하지 않는다.
  // - 새 지시(user)나 도구 실행(tool) 뒤 텍스트 없이 끝난 새 완료는 마지막 활동이 바뀌어 정상 감지한다.
  let last: Activity | undefined;
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const a = recent[i]!;
    if (a.kind !== "thinking" && a.kind !== "compact") {
      last = a;
      break;
    }
  }
  if (last) {
    const ref = refOf(last);
    if (last.at || ref) return `${sessionId}:${last.kind}:${last.at}:${ref ?? ""}`;
    return `${sessionId}:${last.kind}:${last.text}:${logUpdatedAt !== undefined ? Math.floor(logUpdatedAt) : ""}`;
  }
  if (logUpdatedAt !== undefined) return `${sessionId}:log:${Math.floor(logUpdatedAt)}`;
  return undefined;
}

/** 두 값이 JSON 직렬화 관점에서 같은지 무할당으로 비교한다(참조 동일이면 즉시 통과). */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b || (typeof a === "number" && typeof b === "number" && Number.isNaN(a) && Number.isNaN(b))) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!sameValue(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const ra = a as Record<string, unknown>;
  const rb = b as Record<string, unknown>;
  for (const k in ra) {
    if (!Object.hasOwn(ra, k)) continue;
    const vb = Object.hasOwn(rb, k) ? rb[k] : undefined;
    if (!sameValue(ra[k], vb)) return false;
  }
  for (const k in rb) {
    if (!Object.hasOwn(rb, k)) continue;
    if (!Object.hasOwn(ra, k) && rb[k] !== undefined) return false;
  }
  return true;
}

/**
 * 두 AgentView 가 `logUpdatedAt` 을 제외한 모든 필드에서 동일한지 무할당으로 판별한다.
 * `for...in` + `Object.hasOwn` 으로 전체 own 필드를 순회하므로 배열 할당 없이도 향후 AgentView 새 필드가 누락되지 않는다.
 */
export function sameAgentView(a: AgentView, b: AgentView): boolean {
  if (a === b) return true;
  const ra = a as unknown as Record<string, unknown>;
  const rb = b as unknown as Record<string, unknown>;
  for (const k in ra) {
    if (k === "logUpdatedAt" || !Object.hasOwn(ra, k)) continue;
    const va = ra[k];
    const vb = Object.hasOwn(rb, k) ? rb[k] : undefined;
    if (va !== vb && !sameValue(va, vb)) return false;
  }
  for (const k in rb) {
    if (k === "logUpdatedAt" || !Object.hasOwn(rb, k)) continue;
    if (!Object.hasOwn(ra, k) && rb[k] !== undefined) return false;
  }
  return true;
}

/** 유휴 틱에서 paneView() 가 재사용할 불변 AgentView 캐시 엔트리. */
export interface PaneViewCache {
  tail?: TailedLog<LogSummary>;
  logPath?: string;
  logMtime?: number;
  logSize?: number;
  logLoads?: number;
  logStart?: number;
  logVersion?: number;
  cleared: boolean;
  view: AgentView;
}

/** AgentView 내부의 가변 배열·객체를 TailedLog 상태와 완전히 분리해 복제·동결한다. */
export function freezeAgentView(view: AgentView): AgentView {
  view.recent = Object.freeze(view.recent.map((a) => Object.freeze({ ...a }))) as unknown as Activity[];
  if (view.activity) view.activity = Object.freeze({ ...view.activity });
  if (view.queued) view.queued = Object.freeze([...view.queued]) as unknown as string[];
  if (view.orchestratorCalls) view.orchestratorCalls = Object.freeze({ ...view.orchestratorCalls });
  if (view.repo) view.repo = Object.freeze({ ...view.repo });
  if (view.pending) {
    const p = view.pending;
    view.pending = Object.freeze({
      ...p,
      ...(p.questions
        ? {
            questions: Object.freeze(
              p.questions.map((q) =>
                Object.freeze({
                  ...q,
                  options: Object.freeze(q.options.map((o) => Object.freeze({ ...o }))),
                }),
              ),
            ),
          }
        : {}),
    }) as AgentView["pending"];
  }
  if (view.ask) {
    view.ask = Object.freeze({
      card: view.ask.card,
      questions: Object.freeze(
        view.ask.questions.map((q) =>
          Object.freeze({
            ...q,
            options: Object.freeze(q.options.map((o) => Object.freeze({ ...o }))),
          }),
        ),
      ),
    }) as AgentView["ask"];
  }
  return Object.freeze(view);
}

/**
 * 로그 상태 지문이 직전 틱과 완전히 같을 때, 로그 유래 무거운 필드(`recent`, `activity`, `lastReply` 등)를
 * 재순회하지 않고 외부·파생 필드만 비교해 캐시된 불변 `AgentView` 재사용 가능 여부를 판정한다.
 */
export function canReusePaneView(prev: PaneViewCache, next: AgentView, logEntry: Tracked | undefined, cleared: boolean): boolean {
  const tail = logEntry?.tail;
  if (
    prev.tail !== tail ||
    prev.logPath !== logEntry?.path ||
    prev.logMtime !== tail?.mtimeMs ||
    prev.logSize !== tail?.size ||
    prev.logLoads !== tail?.loads ||
    prev.logStart !== tail?.start ||
    prev.logVersion !== tail?.version ||
    prev.cleared !== cleared
  ) {
    return false;
  }
  const pv = prev.view;
  return (
    pv.vendor === next.vendor &&
    pv.workspaceId === next.workspaceId &&
    pv.workspaceLabel === next.workspaceLabel &&
    pv.workspaceNumber === next.workspaceNumber &&
    pv.tabId === next.tabId &&
    pv.tabLabel === next.tabLabel &&
    pv.paneLabel === next.paneLabel &&
    pv.name === next.name &&
    pv.title === next.title &&
    pv.status === next.status &&
    pv.statusSource === next.statusSource &&
    pv.seen === next.seen &&
    pv.compacted === next.compacted &&
    pv.compaction === next.compaction &&
    pv.summarized === next.summarized &&
    pv.plan === next.plan &&
    pv.artifact === next.artifact &&
    pv.artifactReport === next.artifactReport &&
    pv.artifactAnswered === next.artifactAnswered &&
    pv.review === next.review &&
    pv.reviewSent === next.reviewSent &&
    pv.doc === next.doc &&
    pv.docName === next.docName &&
    pv.focused === next.focused &&
    pv.cwd === next.cwd &&
    pv.sessionId === next.sessionId &&
    pv.readable === next.readable &&
    pv.hasLog === next.hasLog &&
    pv.model === next.model &&
    pv.effort === next.effort &&
    pv.permissionMode === next.permissionMode &&
    pv.codeMode === next.codeMode &&
    pv.twin === next.twin &&
    pv.orchestrator === next.orchestrator &&
    pv.harnessVersion === next.harnessVersion &&
    pv.branch === next.branch &&
    pv.contextTokens === next.contextTokens &&
    pv.contextWindow === next.contextWindow &&
    pv.lastCommand === next.lastCommand &&
    pv.lastCommandAt === next.lastCommandAt &&
    pv.lastCommandOutput === next.lastCommandOutput &&
    pv.statusSince === next.statusSince &&
    pv.subagents === next.subagents &&
    sameValue(pv.repo, next.repo) &&
    sameValue(pv.orchestratorCalls, next.orchestratorCalls) &&
    sameValue(pv.queued, next.queued) &&
    sameValue(pv.pending, next.pending) &&
    sameValue(pv.ask, next.ask)
  );
}
