// herdr 의 pane 목록과 각 세션의 로그 요약을 합쳐 월드 스냅샷을 만든다.
//
// 누가 있고 어떤 상태인지는 herdr 가 정본이고, 무엇을 하고 있는지·모델·effort 는 로그에서 읽는다.
// herdr 에 없는 세션(다른 터미널, 데스크톱 앱)은 로그만으로 찾아 상태를 추정한다.
import { stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import type { ActivityFilter, ActivityPage } from "../shared/activity.ts";
import { codeBoxes } from "../shared/code-box.ts";
import type { DiffView, MrAnswer } from "../shared/diff.ts";
import { extractReplyFiles, type ReplyFiles } from "../shared/reply-files.ts";
import type { Activity, AgentStatus, AgentView, PaneView, ProjectSummary, ReviewReport, SkillView, TabView, WorkspaceView, WorldSnapshot } from "../shared/types.ts";
import { agy, scanOrchestratorPrefix } from "./adapters/agy.ts";
import { claude } from "./adapters/claude.ts";
import { codex } from "./adapters/codex.ts";
import { findSakanaSession, sakana } from "./adapters/sakana.ts";
import type { Harness, LogFile } from "./adapters/types.ts";
import { agyAnswerLandedStep, submitAgyAsk } from "./agyask.ts";
import type { AskedQuestion } from "./ask.ts";
import { AskingPanes, answerCard, type Card } from "./asking.ts";
import { checkedOutBranch } from "./branch.ts";
import { AgyDialogs } from "./dialog.ts";
import { herdrPaneArgs, herdrScreen, herdrSnapshot, type HerdrPane, type HerdrSnapshot, type Kind, herdrSessionName, HerdrError } from "./herdr.ts";
import { asText, L, say, type Lang, type Text } from "./text.ts";
import { planMtime, planPathIn, readPlan, reviseLanded, type PlanText } from "./plan.ts";
import { findArtifacts, readArtifact, type ArtifactMark, type ArtifactMarks, type ArtifactText } from "./artifact.ts";
import { type ReadDiff, type ReadDiffOptions, type Reading, readDiff, readDiffFile, readMr, readReviewMr, repoRefOf } from "./diff.ts";
import { deskLookIn, docMtime, findSakanaDoc, readDoc, type DocText } from "./doc.ts";
import { findMrAndSlices, settleSlices } from "./slices.ts";
import { listReplyFiles, readReplyFile, type ReadReplyFileResult, type ReplyDiff, type ReplyFileContext } from "./reply-files.ts";
import { findReviewAndDoc, readReview } from "./review.ts";
import { type AgyPick, applyAgyModel, isAgyDefault } from "./agymodel.ts";
import { AgyModelStore, ClosedStore, NameStore, SeenStore, ShellAgentStore, TwinStore, type CardKind, type SeenMark, type ShellAgentMark } from "./seen.ts";
import { agyLabelOf, agyPickFromLog, defaultModel, splitAgyModel } from "./models.ts";
import { agySkills, claudeSkills, sakanaSkills } from "./skills.ts";
import { activityText, currentPending, findActivityText, markCut, oneLine, readActivitiesBefore, readFullReply, refOf, refPos, type LogSummary } from "./summary.ts";
import { TailedLog } from "./tail.ts";
import { UsageWatch } from "./usage.ts";

const HARNESSES: Harness[] = [claude, agy, codex, sakana];

const RESOLVE_RETRY_MS = 5_000;
/** 첫 지시 직후(eager)에도 매초 전체 프로젝트 디렉터리를 다시 훑지 않도록 최소 쿨다운을 둔다. */
const EAGER_RESOLVE_RETRY_MS = 1_500;
/** 재시작 시 pane 로그 초기화가 한꺼번에 대형 버퍼를 할당하지 않도록 동시 처리 상한을 둔다. */
const PANE_CONCURRENCY = 6;
const DISCOVER_EVERY_MS = 10_000;

async function mapConcurrent<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  if (items.length === 0) return out;
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  });
  await Promise.all(workers);
  return out;
}
/** herdr 밖 세션은 로그가 이 시간 안에 움직였을 때만 월드에 둔다. */
const EXTERNAL_KEEP_MS = 30 * 60_000;
/** 턴이 열린 채 로그가 이만큼 조용하면 더는 일하는 중으로 보지 않는다(긴 도구 실행을 감안한 값). */
const EXTERNAL_WORKING_MS = 10 * 60_000;
/** 턴이 닫힌 뒤 이만큼은 "방금 끝남"으로 보여 준다. */
const EXTERNAL_DONE_MS = 10 * 60_000;

/** pane 이 스냅샷에 처음 잡히기 직전에 친 글(띄우자마자 보낸 첫 지시)도 그 pane 의 것으로 치는 여유. */
const PANE_SINCE_SLACK_MS = 5_000;
/**
 * 월드가 첫 지시를 보낸 Claude 가 첫 응답을 로그에 적을 때까지 쉬는 것으로 보지 않는 최대 시간(firstPrompt 참고).
 * 모든 코어를 바쁘게 한 시험에서 턴이 시작하기까지 23초 걸렸다.
 */
const FIRST_PROMPT_HOLD_MS = 45_000;
const SAME_COMMAND_JITTER_MS = 5_000;

function commandTimeMs(at: string | undefined): number {
  if (!at) return NaN;
  const n = Number(at);
  return Number.isFinite(n) ? n : Date.parse(at);
}

/**
 * 입력 기록(`history.jsonl`)의 명령이 세션 로그의 `lastCommand` 보다 새것인지 판별한다.
 * 같은 실행이 로그에도 결과(`lastCommandOutput`)와 함께 적힌 경우 입력 기록이 결과를 지우지 않게 지킨다.
 */
export function shouldUseTypedCommand(
  logCommand: string | undefined,
  logCommandAt: string | undefined,
  typed: { text: string; at: string },
): boolean {
  if (!logCommand) return true;
  const logMs = commandTimeMs(logCommandAt);
  const typedMs = commandTimeMs(typed.at);
  if (!Number.isFinite(logMs)) return true;
  if (!Number.isFinite(typedMs) || typedMs <= logMs) return false;
  const a = logCommand.replace(/\s+/g, " ").trim();
  const b = typed.text.replace(/\s+/g, " ").trim();
  const same = a === b || a.startsWith(b) || b.startsWith(a);
  return !(same && typedMs - logMs < SAME_COMMAND_JITTER_MS);
}

/**
 * 모델 응답 턴을 열지 않는 입력(셸 명령 `!…`, 대화 비우기·조회용 내장 명령).
 * 이런 입력에 firstPrompt 붙들기를 걸면 응답이 오지 않아 FIRST_PROMPT_HOLD_MS(45초) 동안 '일하는 중'으로 남는다.
 * 특히 `/clear` 는 기존 세션에서도 응답 없는 새 빈 세션을 열어 그 함정에 바로 걸린다.
 */
const LOCAL_COMMAND =
  /^(\s*!|\s*\/(clear|reset|new|context|cost|status|model|effort|help|memory|config|mcp|doctor|permissions|login|logout|rename|copy|export|exit|quit|theme|vim|ide|hooks|agents|skills|plugin|plugins|stats|usage|fast|plan|voice|rc|remote-control|resume|fork|edit|rewind|tasks|todos|add-dir|color|keybindings|statusline|output-style)(\s|$))/i;

/** 에이전트 시작 직후 herdr 감지 전환 중 스냅샷에서 잠깐 빠져도 고른 모델·수준을 지우지 않는 여유. */
const STARTED_GRACE_MS = 15_000;
/** 되살아난 agy 에 쓰던 모델을 다시 걸지 못했을 때(확인 창이 떠 있거나 쓰던 글이 있다) 다시 해 보는 간격과 횟수. */
const AGY_RESTORE_RETRY_MS = 20_000;
const AGY_RESTORE_TRIES = 3;
/** 셸 실행 폴백으로 띄운 에이전트가 세션 파일을 끝내 만들지 못했을 때 빈 셸로 되돌리는 상한. */
const SHELL_BOOT_TIMEOUT_MS = 65_000;
/** 셸 폴백 pane 의 신뢰 프롬프트 감지를 위한 화면 폴링 간격(screenReader 미연결 시). */
const SHELL_SCREEN_POLL_MS = 1_000;
const ANSI_CSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const SAKANA_TRUST_PROMPT = /Trust the contents of .+\?\s*\[y\/N\]/i;
const SAKANA_TRUST_REJECTED = /repository prompts in .+ were not trusted/i;

/**
 * Sakana Code 최초 실행 시 신뢰하지 않은 저장소에서 띄우는 `[y/N]` 프롬프트와 거절 종료를 터미널 화면에서 판별한다.
 */
export function sakanaTrustState(screen: string): { state: "prompt"; detail: string } | { state: "rejected" } | undefined {
  const lines = screen
    .replace(ANSI_CSI, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return undefined;
  const tail = lines.slice(-15);
  let idx = -1;
  for (let i = tail.length - 1; i >= 0; i--) {
    if (SAKANA_TRUST_PROMPT.test(tail[i]!)) {
      idx = i;
      break;
    }
  }
  if (idx < 0) return undefined;
  const after = tail.slice(idx + 1);
  if (after.some((line) => SAKANA_TRUST_REJECTED.test(line))) return { state: "rejected" };
  // 프롬프트 뒤에 다른 출력이 많이 쌓였다면 프롬프트는 이미 지나간 것이다.
  if (after.length > 2) return undefined;
  return { state: "prompt", detail: tail[idx]! };
}

/**
 * 월드에서 멈춘 pane 이 이 안에 완료로 내려오면 확인한 것으로 적는다(stopRequested 참고). Esc 뒤 완료는 1초 안에 오고,
 * 백그라운드 에이전트를 끄면 Claude 가 그 소식에 답하는 턴을 한 번 더 돈다 — 그것까지 덮는다.
 */
const STOP_SEEN_MS = 60_000;

/** pane 이 닫히면서 로그에 마지막 몇 줄이 더 적히는 것을 "다시 움직였다"로 보지 않기 위한 여유. */
const RETIRED_GRACE_MS = 15_000;

/**
 * herdr 가 알려 준 세션을 하네스가 아직 모를 때(서브에이전트인지 가릴 행이 아직 없을 때) pane 이 읽던 대화를 붙드는 최대 시간.
 * 이보다 오래 모르면 새 대화로 받아들인다.
 */
const UNKNOWN_SESSION_HOLD_MS = 10_000;

/** 스냅샷 사이가 이보다 벌어지면 "지켜보던 중"이 아니었다고 본다. */
const WATCH_GAP_MS = 5_000;
/** `world.has()` 가 최근 스냅샷의 존재 여부를 herdr 재조회 없이 신뢰하는 짧은 시간 창. */
const RECENT_SNAP_TTL_MS = 1_500;

/** 응답 본문의 비-diff 번호 코드 상자에서 추가 줄 판별이 필요한 파일명(basename) 집합을 뽑는다. */
function codeBoxFileNames(reply: string): Set<string> {
  const names = new Set<string>();
  for (const { box } of codeBoxes(reply)) {
    if (box.patch || box.nums === 0 || box.rows.some((r) => r.k === "add" || r.k === "del")) continue;
    if (box.file) names.add(box.file.name);
    for (const row of box.rows) if (row.k === "file" && row.file) names.add(row.file.name);
  }
  return names;
}

const STATUSES = new Set<AgentStatus>(["working", "blocked", "done", "idle", "unknown"]);

function harnessFor(agent: string): Harness | undefined {
  const key = agent.toLowerCase().trim();
  return HARNESSES.find((h) => h.matches(key));
}

/** 터미널 제목이 에이전트가 붙인 이름이 아니라 셸 프롬프트나 하네스 기본값인지. */
function isGenericTitle(title: string): boolean {
  return title === "" || /^[\w.-]+@[\w.-]+:/.test(title) || /^(claude code|codex|agy|antigravity|opencode|sakana|sakana code|sakanacode)$/i.test(title);
}

/**
 * 지금 하고 있는 일 — 마지막 활동. 마지막이 사용자 지시면 이번 턴에는 아직 한 일이 없으므로 비워 둔다.
 * 로그가 턴이 끝났다고 하는데도 비워 둔다: herdr 는 지시를 받자마자 working 이 되지만 그 지시가 로그에
 * 적혀 읽히기까지는 틈이 있고, 그 사이 마지막 활동은 지난 턴의 응답이다. 지난 턴의 활동을 끌어오면
 * 새 지시를 받고도 지난 응답을 말풍선에 단 채 일하러 간다.
 */
function currentActivity(s: LogSummary): Activity | undefined {
  const last = s.recent[s.recent.length - 1];
  return !s.turnOpen || last?.kind === "user" ? undefined : last;
}

interface Tracked {
  harness: Harness;
  path: string;
  tail: TailedLog<LogSummary>;
  /** 꼬리 창 앞의 리뷰 보고를 찾아본 로드(TailedLog.loads). 로그를 새로 읽을 때마다 한 번만 찾는다. */
  reviewScan?: number;
  /** 꼬리 창 앞의 문서(server/doc.ts)와 desk-look 을 알리는 행을 찾아본 로드. */
  docScan?: number;
  lookScan?: number;
  /** 꼬리 창 앞에서 이 세션이 받아 읽은 MR(server/mr-mark.ts)을 찾아본 로드. */
  mrScan?: number;
  /** 꼬리 창 앞의 AGY Orchestrator 호출 수를 찾아본 로드와 그 결과. */
  orchScan?: number;
  orchPrefix?: { planner: number; executor: number; phase: "planner" | "executor" };
  /** 문서 파일을 들여다본 때의 로그 시각과 그 경로, 고쳐진 시각. 로그가 움직일 때만 다시 본다. */
  doc?: { scan: number; path: string; at: number | undefined };
  /** 내놓은 글(server/artifact.ts)을 찾아본 때의 로그 시각과 찾은 것, 그 가운데 보여 주는 글. 로그가 움직일 때만 대화 폴더를 다시 본다. */
  artifact?: { scan: number; dir: string; found: ArtifactMarks; mark?: ArtifactMark };
}

/**
 * pane 화면의 칸·줄 수. layouts 의 rect 는 herdr 가 그리는 테두리(pane_borders 설정)까지 친 크기라, 화면 줄 수(viewport_rows)와의
 * 차이로 테두리 폭을 알아 칸 수에서도 뺀다 — 그대로 쓰면 전체 화면이 없는 두 칸·두 줄까지 넣으려고 글자를 맞춘다.
 */
function innerSize(rect: { width: number; height: number } | undefined, viewportRows: number | undefined): { cols?: number; rows?: number } {
  if (!rect) return viewportRows ? { rows: viewportRows } : {};
  const frame = viewportRows !== undefined ? rect.height - viewportRows : 0;
  if (frame < 0 || frame > 2) return { cols: rect.width, rows: rect.height };
  return { cols: rect.width - frame, rows: rect.height - frame };
}


function sakanaProjectOf(logPath: string): string | undefined {
  const sessionsDir = dirname(logPath);
  const sakanaDir = dirname(sessionsDir);
  return basename(sessionsDir) === "sessions" && basename(sakanaDir) === ".sakana" ? dirname(sakanaDir) : undefined;
}

function resolveDocPath(entry: Tracked, cwd?: string): string | undefined {
  const raw = entry.tail.state.doc?.path;
  if (!raw) return undefined;
  if (isAbsolute(raw)) return resolve(raw);
  const base = entry.tail.state.cwd || sakanaProjectOf(entry.path) || cwd;
  return base ? resolve(base, raw) : undefined;
}

/** 카드가 가리키는 보고·문서·아티팩트의 표식 — 다시 띄운 서버도 같은 값을 읽는다. */
function cardStamp(entry: Tracked, kind: CardKind): string | undefined {
  const s = entry.tail.state;
  if (kind === "review") return s.review?.at;
  if (kind === "doc") {
    const path = resolveDocPath(entry);
    return s.doc && path ? `${path}@${s.doc.at}` : undefined;
  }
  const mark = entry.artifact?.mark;
  return mark ? `${mark.path}@${mark.at}:${mark.asked}` : undefined;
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
interface PaneViewCache {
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
function freezeAgentView(view: AgentView): AgentView {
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
function canReusePaneView(prev: PaneViewCache, next: AgentView, logEntry: Tracked | undefined, cleared: boolean): boolean {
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

/** 읽어 준 변경에서 들고 있는 것. */
type KnownDiff = ReplyDiff & { branch?: string };
/** 에이전트 하나에 들고 있는 MR 의 수. */
const KNOWN_MRS = 4;

export class World {
  private readonly tracked = new Map<string, Tracked>();
  /** 에이전트 id → 그 에이전트의 로그(tracked 의 키). 활동의 원문을 찾을 때 쓴다. */
  private readonly logOf = new Map<string, string>();
  /** 에이전트 id → 마지막 응답 파일 미리보기용 작업 폴더·저장소 루트·마지막 응답 캐시. */
  private readonly replyFileContexts = new Map<string, ReplyFileContext>();
  private readonly unresolved = new Map<string, number>();
  private readonly since = new Map<string, { status: AgentStatus; at: number }>();
  private external: Array<LogFile & { harness: Harness }> = [];
  private discoveredAt = 0;
  private discovering = false;
  /** 직전 스냅샷을 다 만든 시각. */
  private builtAt = 0;
  /** 최근 herdr 스냅샷의 대상 id 집합(`has()` 에서 매 요청마다 herdr IPC 를 재호출하지 않기 위한 짧은 캐시). */
  private recentHerdr?: {
    at: number;
    workspaces: Set<string>;
    tabs: Set<string>;
    panes: Set<string>;
    agents: Set<string>;
  };
  /** 이번 스냅샷에서 읽은 로그들 — 끝나면 나머지는 놓아준다. */
  private used = new Set<string>();
  private readonly seen = new SeenStore();
  /** 상태 창에서 닫은 리뷰 보고·문서 카드. 닫은 그 보고·문서만 가린다. */
  private readonly closed = new ClosedStore();
  /** 월드에서 지어 준 pane 이름. label 이 그대로인 동안 주민의 제목이 된다. */
  private readonly names = new NameStore();
  /** Twin 모드(Antigravity 전용)를 켠 pane 들. 지시 앞에 `/twin ` 을 자동으로 붙인다. */
  private readonly twins = new TwinStore();
  /** agy pane 이 쓰던 모델. herdr 가 되살린 세션에 다시 건다. */
  private readonly agyModels = new AgyModelStore();
  /** 되살아난 agy 세션에 모델을 다시 거는 중이거나 실패해 쉬는 pane(pane → 해 본 횟수와 다음에 해 볼 시각). */
  private readonly agyRestoring = new Map<string, { terminal: string; tries: number; nextAt: number; running?: boolean }>();
  /** herdr 매니페스트가 없어 셸 폴백으로 띄운 에이전트 pane 들. */
  private readonly shellAgents = new ShellAgentStore();
  /** 셸 폴백 에이전트를 멈췄을 때의 마지막 로그 시각 — 그 뒤로 로그가 움직이지 않으면 turnOpen 을 무시한다. */
  private readonly shellStoppedAt = new Map<string, number>();
  /** 셸 폴백 에이전트의 직전 계산 상태(`/api/stop` 확인용). */
  private readonly shellStatuses = new Map<string, AgentStatus>();
  /** 셸 폴백 pane 의 최근 화면 캐시(세션 생성 전 신뢰 프롬프트 감지용). */
  private readonly shellScreenCache = new Map<string, { at: number; screen: string }>();
  /** herdr 는 working 이라 하지만 카드를 띄워 답을 기다리는 pane 들. */
  private readonly asking = new AskingPanes();
  /** herdr 는 쉰다고 하지만 화면에 확인 창을 띄워 답을 기다리는 agy pane 들. */
  private readonly dialogs = new AgyDialogs();
  /** 터미널 폴러가 최근 읽어 둔 ANSI 제거 화면을 조회하는 선택적 콜백(중복 herdrScreen IPC 생략용). */
  private screenReader?: (paneId: string) => string | undefined;
  /** 플랜 승인 카드가 떠 있는 pane 의 플랜 파일. 카드(세션·뜬 시각)마다 한 번 로그에서 찾고, 못 찾은 것도 적어 다시 찾지 않는다. */
  private readonly plans = new Map<string, { card: string; since: number | undefined; path: string | undefined }>();
  /** herdr pane 안에서 돌던 세션을 마지막으로 본 시각. pane 을 닫은 세션이 "herdr 밖 세션"으로 되살아나지 않게 한다. */
  private readonly lastInHerdr = new Map<string, number>();
  /** 완료 상태인 pane 과 그 상태 번호·응답 지문. 스냅샷을 만드는 도중에 확인 요청이 와도 답할 수 있게, 만들 때마다 비우지 않고 고쳐 쓴다. */
  private doneSeq = new Map<string, SeenMark>();
  /** 마지막으로 쉬고 있을 때 확인하지 않은 완료가 있었는지(pane → 여부). 일하는 동안에는 그대로 둔다. */
  private unread = new Map<string, boolean>();
  /** pane 이 월드에 처음 보인 시각. 세션을 아직 모르는 pane 의 입력 기록을 폴더로 찾을 때, 그 전에 친 남의 글을 거른다. */
  private readonly paneSince = new Map<string, number>();
  /** 월드가 첫 지시를 보낸 pane 과 보낸 시각. 첫 응답이 로그에 적히면 지운다. */
  private readonly firstPrompt = new Map<string, number>();
  /** 월드에서 멈춘 pane 과 그때의 herdr 상태 번호·시각. 그 뒤의 완료는 사람이 멈춘 것이라 알리지 않는다. */
  private readonly stopped = new Map<string, { seq: number; at: number }>();
  /**
   * 월드에서 그 세션에만 바꾼 모델·수준. 로그는 다음 응답이 와야 새 모델을 적으므로, 로그가 바꾸기 전의 값(base)을 말하는
   * 동안은 바꾼 값을 보인다. 로그가 무엇이든 다른 값을 말하기 시작하면 로그를 믿는다.
   */
  private readonly switched = new Map<string, { model?: string; effort?: string; base?: { model?: string; effort?: string; session?: string } }>();
  /**
   * 월드에서 들일 때 고른 모델·수준. 하네스는 첫 응답을 적기 전까지 로그에 모델을 남기지 않아, 그동안 상세가 비어 있으면
   * 고른 것이 들어갔는지 알 수 없다. 로그가 모델을 말하기 시작하면 지운다. seen 은 그 pane 이 에이전트로 보인 적이 있는지.
   * Code Mode 도 같다 — 로그의 repl-mode 행은 첫 턴에야 적혀, 그 전에는 캐릭터가 기본 차림으로 선다.
   */
  private readonly started = new Map<string, { model?: string; effort?: string; codeMode?: boolean; seen?: boolean; at: number }>();
  /** pane → 그 pane 에서 읽고 있는 맨 위 세션, 그리고 하네스가 모르는 세션을 받기 시작한 시각. */
  private readonly mainOf = new Map<string, { id: string; unknownSince?: number }>();
  /** 유휴 틱에서 모든 입력과 로그 상태가 동일한 pane 의 불변 AgentView 를 재사용한다(alive 기준으로 매 틱 정리). */
  private readonly paneViewCache = new Map<string, PaneViewCache>();
  private readonly usage = new UsageWatch();

  /** outside: herdr 에 붙어 있는 동안에도 herdr 밖 세션을 보여 준다. */
  constructor(
    private readonly control: boolean,
    private readonly outside = false,
  ) {}

  /** 터미널 폴러가 최근 읽은 화면을 AgyDialogs 가 재사용할 수 있도록 리더를 연결한다. */
  setScreenReader(reader: ((paneId: string) => string | undefined) | undefined): void {
    this.screenReader = reader;
  }

  /** eager: 못 찾은 로그를 기다리지 않고 지금 다시 찾는다 — 새 세션의 로그는 첫 지시가 적힐 때 생긴다. */
  private async track(harness: Harness, sessionId: string, knownPath?: string, eager = false, cwd?: string): Promise<Tracked | undefined> {
    const key = `${harness.vendor}:${sessionId}`;
    this.used.add(key);
    let entry = this.tracked.get(key);
    if (entry && knownPath && knownPath !== entry.path) entry = undefined;
    if (!entry) {
      const retryMs = eager ? EAGER_RESOLVE_RETRY_MS : RESOLVE_RETRY_MS;
      const missedAt = this.unresolved.get(key);
      if (!knownPath && missedAt !== undefined && Date.now() - missedAt < retryMs) return undefined;
      const path = knownPath ?? (await harness.resolve(sessionId, cwd));
      if (!path) {
        this.unresolved.set(key, Date.now());
        return undefined;
      }
      this.unresolved.delete(key);
      entry = { harness, path, tail: new TailedLog(path, harness.reader) };
      this.tracked.set(key, entry);
    }
    try {
      await entry.tail.refresh();
      // 읽던 로그가 그 자리에 없다. 세션이 워크트리로 들어가면(나오면) Claude Code 가 로그를 그 폴더 아래로 옮기므로, 옛 자리만
      // 보고 있으면 상태 창이 옮기기 전에서 멈춘다. 새 자리를 찾았을 때만 갈아 끼운다 — 못 찾으면 읽어 둔 것을 그대로 둔다.
      if (entry.tail.gone) {
        const missedAt = this.unresolved.get(key);
        if (missedAt === undefined || Date.now() - missedAt >= RESOLVE_RETRY_MS) {
          const path = await harness.resolve(sessionId, cwd);
          if (path && path !== entry.path) {
            this.unresolved.delete(key);
            entry = { harness, path, tail: new TailedLog(path, harness.reader) };
            this.tracked.set(key, entry);
            await entry.tail.refresh();
          } else this.unresolved.set(key, Date.now());
        }
      }
      // 다시 띄운 서버의 꼬리 창은 마지막 지시까지만 읽는다 — Claude 는 리뷰 보고와 문서를 단일 8MB 패스로 함께 찾는다.
      const tail = entry.tail;
      if (harness.vendor === "claude") {
        const needReview = entry.reviewScan !== tail.loads && !tail.state.review && tail.start > 0;
        const needDoc = entry.docScan !== tail.loads && !tail.state.doc && tail.start > 0;
        entry.reviewScan = tail.loads;
        entry.docScan = tail.loads;
        if (needReview || needDoc) {
          const found = await findReviewAndDoc(entry.path, tail.start, harness.reader, { review: needReview, doc: needDoc });
          // 찾는 사이에 꼬리 창에 새 보고·문서가 들어왔으면 그것이 더 새것이다.
          if (found.review && !tail.state.review) tail.state.review = found.review;
          if (found.doc && !tail.state.doc) tail.state.doc = found.doc;
        }
      } else if (harness.vendor === "sakana" && entry.docScan !== tail.loads) {
        entry.docScan = tail.loads;
        if (!tail.state.doc && tail.start > 0) {
          const found = await findSakanaDoc(entry.path, tail.start);
          if (found && !tail.state.doc) tail.state.doc = found;
        }
      }
      // 쓴 문서는 desk-look 이 있는 세션에서만 패널에 뜬다. 그것을 알리는 행은 로그 머리에 있어, 문서가 생긴 때 한 번 찾는다.
      const doc = tail.state.doc;
      if (doc && !doc.shown && !tail.state.deskLook && tail.start > 0 && entry.lookScan !== tail.loads) {
        entry.lookScan = tail.loads;
        if (await deskLookIn(entry.path, tail.start)) tail.state.deskLook = true;
      }
    } catch {
      // 열 수 없는 로그(권한이 다르거나, 확인한 사이에 지워졌다) 하나가 스냅샷 전체를 깨뜨리지 않게 한다.
      // 그 에이전트는 로그 없이 herdr 가 알려 주는 것만으로 선다.
      return undefined;
    }
    return entry;
  }

  /**
   * 지금 상태가 언제 시작됐는지.
   *
   * 지켜보던 중에 바뀌었으면 지금이다. 처음 보는 에이전트면 로그가 마지막으로 움직인 때를 쓴다.
   * 한동안 스냅샷을 만들지 않다가(아무도 화면을 보고 있지 않았다) 바뀐 것을 발견했을 때는 지금이
   * 아니다 — 마지막으로 본 때와 지금 사이의 어느 시점이므로, 그 사이에 로그가 움직였으면 그때를,
   * 아니면 마지막으로 본 때를 쓴다. 그러지 않으면 몇 시간 전에 끝난 일이 "방금 완료"로 보인다.
   */
  private statusSince(id: string, status: AgentStatus, logUpdatedAt: number | undefined): number {
    const now = Date.now();
    const prev = this.since.get(id);
    if (prev && prev.status === status) return prev.at;
    let at = now;
    if (!prev) at = Math.min(logUpdatedAt ?? now, now);
    else if (now - this.builtAt > WATCH_GAP_MS) at = Math.max(Math.min(logUpdatedAt ?? now, now), this.builtAt);
    this.since.set(id, { status, at });
    return at;
  }

  private async fromLog(
    view: AgentView,
    harness: Harness,
    sessionId: string,
    knownPath?: string,
    eager = false,
    followContinued = true,
    includePending = true,
  ): Promise<{ summary: LogSummary; entry: Tracked } | undefined> {
    let activeId = sessionId;
    let entry = await this.track(harness, activeId, knownPath, eager, view.cwd);
    if (!entry) return undefined;
    // 세션이 백그라운드 전환 등으로 새 세션 id 로 이어졌으면(Claude 의 continued-in) 체인을 끝까지 따라가 최신 로그를 읽는다.
    if (followContinued) {
      const visited = new Set([activeId]);
      while (entry.tail.state.continuedIn && visited.size < 16) {
        const nextId = entry.tail.state.continuedIn;
        if (visited.has(nextId)) break;
        visited.add(nextId);
        const next = await this.track(harness, nextId, undefined, true, view.cwd);
        if (!next) break;
        entry = next;
        activeId = nextId;
      }
    }
    if (view.sessionId !== undefined || activeId !== sessionId) view.sessionId = activeId;
    this.logOf.set(view.id, `${harness.vendor}:${activeId}`);
    const s = entry.tail.state;
    view.hasLog = true;
    view.model = s.model;
    view.effort = s.effort;
    if (harness.vendor === "agy" && s.model) ({ model: view.model, effort: view.effort } = splitAgyModel(s.model));
    if (harness.sessionOrchestrator && (await harness.sessionOrchestrator(activeId))) view.orchestrator = true;
    if (harness.vendor === "agy" && (view.orchestrator || view.model?.toLowerCase().includes("orchestrator"))) {
      if (entry.tail.start > 0) {
        if (entry.orchScan !== entry.tail.loads) {
          entry.orchScan = entry.tail.loads;
          entry.orchPrefix = await scanOrchestratorPrefix(entry.path, entry.tail.start);
        }
      } else {
        entry.orchPrefix = undefined;
      }
      const pre = entry.tail.start > 0 ? entry.orchPrefix : undefined;
      const prePhase = pre?.phase ?? "planner";
      const before = s.orchBeforeSwitch ?? 0;
      const planner = (pre?.planner ?? 0) + (prePhase === "planner" ? before : 0) + (s.orchPlannerCalls ?? 0);
      const executor = (pre?.executor ?? 0) + (prePhase === "executor" ? before : 0) + (s.orchExecutorCalls ?? 0);
      if (planner > 0 || executor > 0) view.orchestratorCalls = { planner, executor };
    }
    view.permissionMode = s.permissionMode;
    if (s.codeMode) view.codeMode = true;
    view.harnessVersion = s.harnessVersion;
    // 로그의 "HEAD" 는 브랜치 이름이 아니다 — 브랜치 없이 체크아웃한 것일 수도, 하네스가 묵은 값을 들고 있는 것일 수도 있어 폴더에서 다시 읽는다.
    view.branch = s.branch === "HEAD" && s.cwd ? ((await checkedOutBranch(s.cwd)) ?? s.branch) : s.branch;
    view.contextTokens = s.contextTokens;
    view.contextWindow = s.contextWindow ?? (s.contextTokens && harness.contextWindow ? await harness.contextWindow(activeId, s.model) : undefined);
    view.recent = s.recent;
    view.activity = currentActivity(s);
    view.lastPrompt = s.lastPrompt;
    view.lastCommand = s.lastCommand?.text;
    view.lastCommandAt = s.lastCommand?.at;
    view.lastCommandOutput = s.lastCommand?.output;
    // 줄에는 꼬리표 달린 알림(<task-notification> 등)도 선다 — 사람이 친 것만 싣는다.
    const queued = s.queued?.length ? s.queued.filter((q) => q.trim() && !q.trimStart().startsWith("<")) : undefined;
    view.queued = queued?.length ? queued : undefined;
    view.lastReply = s.lastReply;
    view.lastReplyTruncated = s.lastReplyTruncated;
    view.compaction = s.compaction;
    view.summarized = s.compacted || undefined;
    const reviewAt = s.review ? Date.parse(s.review.at) : NaN;
    const shut = (kind: CardKind): boolean => {
      const stamp = view.paneId ? cardStamp(entry, kind) : undefined;
      return stamp !== undefined && this.closed.has(view.paneId!, kind, stamp);
    };
    if (Number.isFinite(reviewAt) && !shut("review")) {
      view.review = reviewAt;
      if (s.review?.sent) view.reviewSent = true;
    }
    const docPath = s.doc && (s.doc.shown || s.deskLook) ? resolveDocPath(entry, view.cwd) : undefined;
    if (docPath && !shut("doc")) {
      if (entry.doc?.scan !== entry.tail.mtimeMs || entry.doc.path !== docPath) entry.doc = { scan: entry.tail.mtimeMs, path: docPath, at: await docMtime(docPath) };
      if (entry.doc.at !== undefined) {
        view.doc = entry.doc.at;
        view.docName = basename(docPath);
      }
    }
    const dir = harness.artifactDir?.(activeId);
    if (dir) {
      if (entry.artifact?.scan !== entry.tail.mtimeMs) entry.artifact = { scan: entry.tail.mtimeMs, dir, found: await findArtifacts(dir) };
      const { latest, ask } = entry.artifact.found;
      const prompted = s.lastPromptAt ? Date.parse(s.lastPromptAt) : NaN;
      // 승인을 바란 글에 아직 답하지 않았으면, 그 뒤에 보고서가 쓰였어도 그 글이 앞선다 — 답을 기다리는 것이 묻히면 안 된다.
      const mark = ask && !(prompted > ask.asked) ? ask : latest;
      entry.artifact.mark = mark;
      if (mark && !shut("artifact")) {
        view.artifact = mark.at;
        if (!mark.ask) view.artifactReport = true;
        if (prompted > mark.asked) view.artifactAnswered = true;
      }
    }
    if (includePending) view.pending = currentPending(s);
    view.logUpdatedAt = entry.tail.mtimeMs;
    return { summary: s, entry };
  }

  private async paneView(pane: HerdrPane, snap: HerdrSnapshot, asking: ReadonlyMap<string, Card>): Promise<AgentView> {
    const ws = snap.workspaces.find((w) => w.workspace_id === pane.workspace_id);
    const tab = snap.tabs.find((t) => t.tab_id === pane.tab_id);
    const vendor = (pane.agent ?? "unknown").toLowerCase();
    let status: AgentStatus = STATUSES.has(pane.agent_status as AgentStatus) ? (pane.agent_status as AgentStatus) : "unknown";
    const cwd = pane.foreground_cwd || pane.cwd || "";
    const view: AgentView = {
      id: pane.pane_id,
      vendor,
      paneId: pane.pane_id,
      workspaceId: pane.workspace_id,
      workspaceLabel: ws?.label ?? pane.workspace_id,
      workspaceNumber: ws?.number ?? 0,
      tabId: pane.tab_id,
      tabLabel: tab?.label,
      paneLabel: pane.label,
      name: pane.name,
      title: "",
      status,
      statusSource: "herdr",
      focused: pane.focused === true,
      cwd,
      hasLog: false,
      recent: [],
      statusSince: 0,
      subagents: 0,
    };
    const repo = cwd ? repoRefOf(cwd) : undefined;
    if (repo) view.repo = repo;

    const harness = harnessFor(vendor);
    view.readable = harness !== undefined;
    const session = pane.agent_session;
    let summary: LogSummary | undefined;
    let logEntry: Tracked | undefined;
    let harnessTitle: string | undefined;
    if (harness && session?.kind === "id" && session.value) {
      const sessionId = await this.mainSession(pane.pane_id, harness, session.value);
      view.sessionId = sessionId;
      const loaded = await this.fromLog(view, harness, sessionId, undefined, this.firstPrompt.has(pane.pane_id), true, false);
      summary = loaded?.summary;
      logEntry = loaded?.entry;
      harnessTitle = await harness.title?.(view.sessionId ?? sessionId);
    }
    // 로그에 남지 않는 명령과, 줄에 서서 아직 지시로 적히지 않은 글(AGY). 세션이 아직 없는 pane 도 폴더로 찾는다.
    let paneSince = this.paneSince.get(pane.pane_id);
    if (paneSince === undefined) this.paneSince.set(pane.pane_id, (paneSince = Date.now() - PANE_SINCE_SLACK_MS));
    const typed = await harness?.typed?.(view.sessionId, view.cwd, { prompt: summary?.lastPrompt, at: summary?.lastPromptAt }, paneSince);
    if (typed?.command && shouldUseTypedCommand(view.lastCommand, view.lastCommandAt, typed.command)) {
      view.lastCommand = typed.command.text;
      view.lastCommandAt = typed.command.at;
      view.lastCommandOutput = undefined;
    }
    // 대화를 비운 뒤로 로그가 움직이지 않았으면 그 로그는 지나간 대화다 — 새 지시가 가서 새 대화의 로그가 생길 때까지 빈 세션으로
    // 보인다. herdr 는 그동안 비우기 전의 세션을 그대로 알려 준다.
    const cleared = Boolean(typed?.clearedAt !== undefined && summary && typed.clearedAt > (view.logUpdatedAt ?? 0));
    if (cleared) {
      summary = undefined;
      harnessTitle = undefined;
      view.recent = [];
      view.activity = view.lastPrompt = view.lastReply = view.lastReplyTruncated = view.lastCommandOutput = view.pending = view.queued = undefined;
      view.contextTokens = view.review = view.reviewSent = view.doc = view.artifact = view.artifactReport = view.artifactAnswered = undefined;
      view.docName = view.summarized = undefined;
    }
    if (typed?.queued) view.queued = typed.queued;
    // 내놓은 글에 답한 지시는 AGY 가 턴을 시작해야 로그에 적힌다(일하는 중이면 그 턴이 끝난 뒤). 입력 기록에 줄 선 것이
    // 있으면 이미 답한 것이다 — 그 사이 카드가 여전히 답을 기다린다고 하면 같은 답을 또 보내게 된다.
    if (view.artifact !== undefined && typed?.queued?.length) view.artifactAnswered = true;

    const loggedModel = view.model;
    const started = this.started.get(pane.pane_id);
    if (started) {
      started.seen = true;
      if (loggedModel && (!started.codeMode || view.codeMode)) this.started.delete(pane.pane_id);
      else {
        if (!loggedModel) {
          view.model ??= started.model;
          view.effort ??= started.effort;
        }
        if (started.codeMode) view.codeMode = true;
      }
    }
    if (view.vendor === "agy" && this.twins.has(pane.pane_id)) view.twin = true;
    // 첫 응답 전(또는 `/clear` 직후)에는 로그에 모델·수준이 없다. 세션별 statusLine 기록과 하네스 기본 설정에서 채운다.
    if (!loggedModel && harness) {
      if (!view.model && view.sessionId && harness.sessionModel) view.model = await harness.sessionModel(view.sessionId);
      if (!view.effort && view.sessionId && harness.sessionEffort) view.effort = await harness.sessionEffort(view.sessionId);
      if (!view.model || !view.effort) {
        const def = await defaultModel(harness.vendor, view.cwd, view.model);
        if (def) {
          view.model ??= def.model;
          view.effort ??= def.effort;
        }
      }
    }

    // 아래에서 바꾼 모델을 덮어 보이기 전에 — 여기서는 로그가 말하는 그대로를 본다.
    if (view.vendor === "agy") await this.keepAgyModel(pane, view);

    const switched = this.switched.get(pane.pane_id);
    if (switched) {
      const now = { model: view.model, effort: view.effort, session: view.sessionId };
      switched.base ??= now;
      if (now.model !== switched.base.model || now.effort !== switched.base.effort || now.session !== switched.base.session) this.switched.delete(pane.pane_id);
      else {
        view.model = switched.model ?? view.model;
        view.effort = switched.effort ?? view.effort;
        // Orchestrator 인지는 대화 DB 에서 읽어, 다음 턴까지는 바꾸기 전의 것을 말한다.
        if (vendor === "agy" && switched.model) {
          view.orchestrator = switched.model.toLowerCase().includes("orchestrator") || undefined;
          if (view.orchestrator) view.effort = undefined;
          else view.orchestratorCalls = undefined;
        }
      }
    }
    if (!view.orchestrator && view.model?.toLowerCase().includes("orchestrator")) view.orchestrator = true;

    const terminalTitle = (pane.terminal_title_stripped ?? "").trim();
    view.title =
      this.names.check(pane.pane_id, pane.label) ||
      (isGenericTitle(terminalTitle) ? "" : terminalTitle) ||
      summary?.title ||
      harnessTitle ||
      pane.label ||
      (view.lastPrompt ? oneLine(view.lastPrompt, 60) : "") ||
      ws?.tokens?.topic ||
      view.workspaceLabel;
    // 제목이 아직 지어지지 않은 동안에는 지시의 앞머리가 표시 없이 잘린 채 제목 자리에 온다(알림에 "…클로드 캐"로 끊겨 보였다).
    view.title = markCut(view.title, view.lastPrompt);

    // 상태는 herdr 가 정본이다. 하나만 덧쓴다: desk-look·desk-plan 이 엔진 대화상자 대신 띄운 카드는 도구가 도는 중이라
    // herdr 가 working 으로 본다. 그 카드가 답을 기다리는 것을 desk-look 의 표식 파일로 확인했으면 확인 필요로 올린다(asking.ts).
    const card = asking.get(pane.pane_id);
    if (status === "working" && card) {
      status = "blocked";
      view.statusSource = "card";
    }
    if (card?.plan) view.plan = await this.planOf(pane.pane_id, card, view.sessionId);
    if (card?.questions && card.since !== undefined) view.ask = { card: card.since, questions: card.questions };
    // 하나 더: agy 의 질문·권한 창은 상태줄에 밀려 herdr 의 규칙에 걸리지 않고, `update_steps` 체크리스트가 길어지면
    // 작업 중 점자 스피너도 herdr 의 12줄 탐색 범위 밖으로 밀려 done/idle 로 떨어진다(dialog.ts).
    // 상태줄을 꺼 둔 agy 는 herdr 가 처음부터 blocked 로 올리므로, ask_question 대기 중이면 그때도 질문 창인지 본다.
    const checkAgyDialog = harness?.vendor === "agy" && (status === "done" || status === "idle" || (status === "blocked" && Boolean(summary?.agyAsk)));
    if (checkAgyDialog) {
      const cachedScreen = this.screenReader?.(pane.pane_id);
      const screenState = await this.dialogs.checkState(pane.pane_id, `${pane.state_change_seq ?? 0}:${view.logUpdatedAt ?? 0}`, cachedScreen);
      if (screenState.dialog !== "none" && (status === "done" || status === "idle")) {
        status = "blocked";
        view.statusSource = "dialog";
      } else if (screenState.working && (status === "done" || status === "idle")) {
        status = "working";
      }
      if (!view.ask && screenState.dialog === "question" && summary?.agyAsk) {
        view.ask = { card: summary.agyAsk.card, questions: summary.agyAsk.questions };
      }
    } else this.dialogs.forget(pane.pane_id);
    // 갓 띄운 Claude 의 첫 턴은 PC 가 바쁘면 Enter 뒤 몇 초에서 수십 초가 지나서야 시작한다(SessionStart 훅 등). 그동안
    // herdr 가 읽는 작업 표시(제목 스피너, esc to interrupt)가 빠지는 틈이 생겨 herdr 는 working → done(또는 idle) → working 으로
    // 오간다 — 새 주민이 "다 했어요" 하고 뛰쳐나갔다가 돌아온다. desk-look 이 스피너 줄을 바꿔 그리면 그 틈이 넓어진다.
    // 그래서 월드가 첫 지시를 보낸 Claude 는 첫 응답이 로그에 적힐 때까지 쉬는 것으로 보지 않는다. 지시가 훅에 막히는 등
    // 응답이 끝내 오지 않을 때를 위해 상한을 둔다. 로그가 이미 응답을 담고 있으면(이어 쓰는 세션) 처음부터 건드리지 않는다.
    const sentAt = this.firstPrompt.get(pane.pane_id);
    if (sentAt !== undefined) {
      const cmdAt = summary?.lastCommand?.at ? Date.parse(summary.lastCommand.at) : NaN;
      // 보낸 뒤 내장·셸 명령 행이 로그에 찍혔으면 모델 턴이 아니므로 곧바로 놓아준다.
      const ranLocal = Number.isFinite(cmdAt) && cmdAt >= sentAt - 2_000;
      if (vendor !== "claude" || summary?.sawAssistant || ranLocal || Date.now() - sentAt > FIRST_PROMPT_HOLD_MS) this.firstPrompt.delete(pane.pane_id);
      else if (status === "done" || status === "idle") {
        status = "working";
        view.statusSource = "prompt";
      }
    }
    // 로그의 대기 요청은 확인 필요 카드에 보탤 내용일 뿐, 상태를 바꾸지는 않는다.
    if (status === "blocked" && summary) view.pending = currentPending(summary);
    else view.pending = undefined;
    const seq = pane.state_change_seq ?? 0;
    const stamp = summary ? doneStamp(view.sessionId, view.recent, view.logUpdatedAt) : undefined;
    const mark: SeenMark = stamp !== undefined ? { seq, stamp } : { seq };
    // 월드에서 멈췄으면 그 뒤의 완료는 새 결과가 아니다 — 주민이 "다 했어요" 하고 뛰어가거나 알림이 가지 않게 확인한 것으로 적는다.
    const stop = this.stopped.get(pane.pane_id);
    if (stop && Date.now() - stop.at > STOP_SEEN_MS) this.stopped.delete(pane.pane_id);
    else if (stop && status === "done" && seq > stop.seq) this.seen.set(pane.pane_id, mark);
    let seen = this.seen.check(pane.pane_id, seq, stamp, status === "done");
    // 컴팩션(대화 요약)도 herdr 에게는 일하다 끝난 것이라 완료로 온다. 로그의 마지막 사건이 컴팩션이면 새 결과가
    // 아니므로 그 전의 모습으로 둔다: 이미 확인했거나 쉬고 있었으면 확인한 것으로, 확인 전의 완료였으면 완료로 두되 알리지 않는다.
    if (status === "done" && !seen && summary?.compacted) {
      if (this.unread.get(pane.pane_id) === false) {
        this.seen.set(pane.pane_id, mark);
        seen = true;
      } else view.compacted = true;
    }
    if (status === "done") this.unread.set(pane.pane_id, !seen);
    else if (status === "idle" || status === "unknown") this.unread.set(pane.pane_id, false);
    if (status !== "done") this.doneSeq.delete(pane.pane_id);
    else {
      this.doneSeq.set(pane.pane_id, mark);
      if (seen) {
        status = "idle";
        view.seen = true;
      }
    }
    view.status = status;
    view.statusSince = this.statusSince(view.id, status, view.logUpdatedAt);
    // 최종 status 가 확정된 뒤에 서브에이전트 수를 조회해 유휴 세션에서는 stat() 쿨다운을 적용한다.
    if (harness?.subagents && logEntry) {
      view.subagents = await harness.subagents(logEntry.path, undefined, { idle: status !== "working" });
    }

    const cached = this.paneViewCache.get(pane.pane_id);
    if (cached && canReusePaneView(cached, view, logEntry, cleared)) {
      return cached.view;
    }
    const frozen = freezeAgentView(view);
    this.paneViewCache.set(pane.pane_id, {
      tail: logEntry?.tail,
      logPath: logEntry?.path,
      logMtime: logEntry?.tail.mtimeMs,
      logSize: logEntry?.tail.size,
      logLoads: logEntry?.tail.loads,
      logStart: logEntry?.tail.start,
      logVersion: logEntry?.tail.version,
      cleared,
      view: frozen,
    });
    return frozen;
  }

  /**
   * pane 에서 읽을 세션. herdr 는 pane 안에서 마지막으로 훅을 부른 대화를 알려 주는데, AGY 의 서브에이전트도 같은 pane 에서
   * 훅을 불러 그 자리를 차지한다. 하네스가 맨 위 대화를 알면 그것을 읽고, 아직 모르면 잠시 읽던 대화를 붙든다.
   */
  private async mainSession(paneId: string, harness: Harness, reported: string): Promise<string> {
    if (!harness.mainSession) return reported;
    const main = await harness.mainSession(reported);
    const prev = this.mainOf.get(paneId);
    if (main) {
      this.mainOf.set(paneId, { id: main });
      return main;
    }
    if (prev && prev.id !== reported) {
      const since = prev.unknownSince ?? Date.now();
      if (Date.now() - since < UNKNOWN_SESSION_HOLD_MS) {
        this.mainOf.set(paneId, { id: prev.id, unknownSince: since });
        return prev.id;
      }
    }
    this.mainOf.set(paneId, { id: reported });
    return reported;
  }

  /**
   * herdr 매니페스트가 없어 셸 실행 폴백으로 띄운 pane(예: Sakana Code)의 AgentView 를 조립한다.
   * 상태와 대화 요약은 세션 로그에서 읽고, 추후 herdr 가 네이티브로 인식하면 build() 에서 자동 전환한다.
   */
  private async readShellScreen(paneId: string): Promise<string> {
    const cached = this.screenReader?.(paneId);
    if (cached !== undefined) return cached;
    const now = Date.now();
    const prev = this.shellScreenCache.get(paneId);
    if (prev && now - prev.at < SHELL_SCREEN_POLL_MS) return prev.screen;
    const screen = await herdrScreen(paneId).catch(() => "");
    this.shellScreenCache.set(paneId, { at: now, screen });
    return screen;
  }

  private async shellPaneView(
    pane: HerdrPane,
    mark: ShellAgentMark,
    snap: HerdrSnapshot,
    usedSessions: Set<string>,
  ): Promise<AgentView | undefined> {
    const ws = snap.workspaces.find((w) => w.workspace_id === pane.workspace_id);
    const tab = snap.tabs.find((t) => t.tab_id === pane.tab_id);
    const vendor = mark.vendor.toLowerCase();
    const harness = harnessFor(vendor);
    const cwd = pane.foreground_cwd || pane.cwd || "";
    const view: AgentView = {
      id: pane.pane_id,
      vendor,
      paneId: pane.pane_id,
      workspaceId: pane.workspace_id,
      workspaceLabel: ws?.label ?? pane.workspace_id,
      workspaceNumber: ws?.number ?? 0,
      tabId: pane.tab_id,
      tabLabel: tab?.label,
      paneLabel: pane.label,
      name: mark.name || pane.label,
      title: "",
      status: "unknown",
      statusSource: "log",
      focused: pane.focused === true,
      cwd,
      readable: harness !== undefined,
      hasLog: false,
      recent: [],
      statusSince: 0,
      subagents: 0,
    };

    let sessionId = mark.sessionId;
    if (!sessionId && vendor === "sakana" && cwd) {
      sessionId = await findSakanaSession(cwd, mark.startedAt - 2_000, usedSessions);
      if (sessionId) {
        this.shellAgents.bindSession(pane.pane_id, sessionId);
        usedSessions.add(sessionId);
      }
    }
    let trustPrompt: string | undefined;
    if (!sessionId && vendor === "sakana") {
      const trust = sakanaTrustState(await this.readShellScreen(pane.pane_id));
      if (trust?.state === "rejected") {
        this.shellAgents.set(pane.pane_id, null);
        this.shellStatuses.delete(pane.pane_id);
        this.shellScreenCache.delete(pane.pane_id);
        return undefined;
      }
      if (trust?.state === "prompt") trustPrompt = trust.detail;
    }

    let summary: LogSummary | undefined;
    let logEntry: Tracked | undefined;
    let harnessTitle: string | undefined;
    if (harness && sessionId) {
      view.sessionId = sessionId;
      const loaded = await this.fromLog(view, harness, sessionId, undefined, true);
      summary = loaded?.summary;
      logEntry = loaded?.entry;
      harnessTitle = await harness.title?.(view.sessionId ?? sessionId);
    }

    const loggedModel = view.model;
    const started = this.started.get(pane.pane_id);
    if (started) {
      started.seen = true;
      if (loggedModel) this.started.delete(pane.pane_id);
      else {
        view.model ??= started.model;
        view.effort ??= started.effort;
      }
    }
    if (!loggedModel && harness) {
      if (!view.model && view.sessionId && harness.sessionModel) view.model = await harness.sessionModel(view.sessionId);
      if (!view.effort && view.sessionId && harness.sessionEffort) view.effort = await harness.sessionEffort(view.sessionId);
      if (!view.model || !view.effort) {
        const def = await defaultModel(harness.vendor, view.cwd, view.model);
        if (def) {
          view.model ??= def.model;
          view.effort ??= def.effort;
        }
      }
    }
    if (!view.orchestrator && view.model?.toLowerCase().includes("orchestrator")) view.orchestrator = true;

    const terminalTitle = (pane.terminal_title_stripped ?? "").trim();
    view.title =
      this.names.check(pane.pane_id, pane.label) ||
      (isGenericTitle(terminalTitle) ? "" : terminalTitle) ||
      summary?.title ||
      harnessTitle ||
      (view.lastPrompt ? oneLine(view.lastPrompt, 60) : "") ||
      ws?.tokens?.topic ||
      view.workspaceLabel;
    view.title = markCut(view.title, view.lastPrompt);

    const now = Date.now();
    const sentAt = this.firstPrompt.get(pane.pane_id);
    if (sentAt !== undefined) {
      const promptAt = summary?.lastPromptAt ? Date.parse(summary.lastPromptAt) : NaN;
      const recorded = Number.isFinite(promptAt) && promptAt >= sentAt - 2_000;
      if (recorded || now - sentAt > FIRST_PROMPT_HOLD_MS) this.firstPrompt.delete(pane.pane_id);
    }
    const stoppedAt = this.shellStoppedAt.get(pane.pane_id);
    if (stoppedAt !== undefined && (view.logUpdatedAt ?? 0) > stoppedAt + 1_000) this.shellStoppedAt.delete(pane.pane_id);

    let status: AgentStatus = "unknown";
    if (sessionId) {
      const quiet = now - (view.logUpdatedAt ?? 0);
      if (this.firstPrompt.has(pane.pane_id)) {
        status = "working";
        view.statusSource = "prompt";
      } else if (summary?.turnOpen && !this.shellStoppedAt.has(pane.pane_id) && quiet < EXTERNAL_WORKING_MS) {
        status = "working";
      } else if (summary?.sawAssistant) {
        const seq = Math.floor(view.logUpdatedAt ?? 0);
        const stamp = summary ? doneStamp(view.sessionId, view.recent, view.logUpdatedAt) : undefined;
        const mark: SeenMark = stamp !== undefined ? { seq, stamp } : { seq };
        const stop = this.stopped.get(pane.pane_id);
        if (stop && now - stop.at > STOP_SEEN_MS) this.stopped.delete(pane.pane_id);
        else if (stop && seq > stop.seq) this.seen.set(pane.pane_id, mark);
        const seen = this.seen.check(pane.pane_id, seq, stamp, true);
        if (!seen && quiet < EXTERNAL_DONE_MS) {
          status = "done";
          this.doneSeq.set(pane.pane_id, mark);
        } else {
          status = "idle";
          if (seen) view.seen = true;
          this.doneSeq.delete(pane.pane_id);
        }
      } else {
        status = "idle";
        this.doneSeq.delete(pane.pane_id);
      }
    } else if (trustPrompt) {
      status = "blocked";
      view.statusSource = "dialog";
      view.pending = { tool: "Trust", detail: trustPrompt, asksUser: true, at: "" };
    }
    if (status !== "done") this.doneSeq.delete(pane.pane_id);
    view.status = status;
    view.statusSince = this.statusSince(view.id, status, view.logUpdatedAt);
    if (harness?.subagents && logEntry) {
      view.subagents = await harness.subagents(logEntry.path, undefined, { idle: status !== "working" });
    }
    const repo = cwd ? repoRefOf(cwd) : undefined;
    if (repo) view.repo = repo;
    this.shellStatuses.set(pane.pane_id, status);
    return view;
  }

  private async externalView(file: LogFile & { harness: Harness }): Promise<AgentView | undefined> {
    const view: AgentView = {
      id: `log:${file.harness.vendor}:${file.sessionId}`,
      vendor: file.harness.vendor,
      workspaceId: "",
      workspaceLabel: "",
      workspaceNumber: 0,
      title: "",
      status: "idle",
      statusSource: "log",
      focused: false,
      cwd: "",
      sessionId: file.sessionId,
      hasLog: false,
      recent: [],
      statusSince: 0,
      subagents: 0,
    };
    const loaded = await this.fromLog(view, file.harness, file.sessionId, file.path, false, false);
    const summary = loaded?.summary;
    const logEntry = loaded?.entry;
    if (!summary || !summary.sawAssistant) return undefined;
    // 이미 다른 새 세션으로 이어진(continued-in) 옛 로그는 새 로그가 따로 잡히므로 중복 표시하지 않는다.
    if (summary.continuedIn && this.external.some((e) => e.harness.vendor === file.harness.vendor && e.sessionId === summary.continuedIn)) return undefined;
    const quiet = Date.now() - (view.logUpdatedAt ?? 0);
    if (quiet > EXTERNAL_KEEP_MS) return undefined;
    if (summary.turnOpen && quiet < EXTERNAL_WORKING_MS) view.status = "working";
    else if (!summary.turnOpen && quiet < EXTERNAL_DONE_MS) view.status = "done";
    else view.status = "idle";

    view.cwd = summary.cwd ?? file.cwd ?? "";
    const repo = view.cwd ? repoRefOf(view.cwd) : undefined;
    if (repo) view.repo = repo;
    if (!view.model && file.harness.sessionModel) view.model = await file.harness.sessionModel(file.sessionId);
    if (!view.effort && file.harness.sessionEffort) view.effort = await file.harness.sessionEffort(file.sessionId);
    if (!view.orchestrator && view.model?.toLowerCase().includes("orchestrator")) view.orchestrator = true;
    const place = view.cwd ? basename(view.cwd) : file.harness.vendor;
    view.workspaceId = `ext:${view.cwd || file.harness.vendor}`;
    view.workspaceLabel = place;
    view.title = summary.title || (await file.harness.title?.(file.sessionId)) || (view.lastPrompt ? oneLine(view.lastPrompt, 60) : place);
    view.statusSince = this.statusSince(view.id, view.status, view.logUpdatedAt);
    if (file.harness.subagents && logEntry) {
      view.subagents = await file.harness.subagents(logEntry.path, undefined, { idle: view.status !== "working" });
    }
    return view;
  }

  private discover(): void {
    if (this.discovering || Date.now() - this.discoveredAt < DISCOVER_EVERY_MS) return;
    this.discovering = true;
    const sinceMs = Date.now() - EXTERNAL_KEEP_MS;
    void Promise.all(
      HARNESSES.map(async (harness) => ((await harness.discover?.(sinceMs)) ?? []).map((f) => ({ ...f, harness }))),
    )
      .then((lists) => {
        this.external = lists.flat();
      })
      .catch(() => {})
      .finally(() => {
        this.discoveredAt = Date.now();
        this.discovering = false;
      });
  }

  private running: Promise<WorldSnapshot> | undefined;

  /** 스냅샷을 만든다. 만드는 중에 또 부르면 같은 결과를 함께 기다린다. */
  snapshot(active = true): Promise<WorldSnapshot> {
    this.running ??= this.build(active).finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  /** 사용량 감시를 깨운다(클라이언트가 접속했을 때 등). */
  wakeUsage(): void {
    this.usage.wake();
  }

  /** 폴더 → git 저장소 안인지. 스냅샷마다 묻지 않게 1분 동안 기억한다(git init 을 하면 1분 안에 따라온다). */
  private readonly repoDirs = new Map<string, { inRepo: boolean; at: number }>();

  private async inRepo(dir: string): Promise<boolean> {
    const now = Date.now();
    const hit = this.repoDirs.get(dir);
    if (hit && now - hit.at < 60_000) return hit.inRepo;
    let inRepo = false;
    for (let d = dir; ; d = dirname(d)) {
      try {
        await stat(join(d, ".git"));
        inRepo = true;
        break;
      } catch {
        // 이 층에는 없다 — 한 층 위로.
      }
      if (dirname(d) === d) break;
    }
    if (this.repoDirs.size >= 500) {
      const oldest = this.repoDirs.keys().next().value;
      if (oldest !== undefined) this.repoDirs.delete(oldest);
    }
    this.repoDirs.set(dir, { inRepo, at: now });
    return inRepo;
  }

  private recordHerdr(snap: HerdrSnapshot): void {
    this.recentHerdr = {
      at: Date.now(),
      workspaces: new Set(snap.workspaces.map((w) => w.workspace_id)),
      tabs: new Set(snap.tabs.map((t) => t.tab_id)),
      panes: new Set(snap.panes.map((p) => p.pane_id)),
      agents: new Set(snap.agents.filter((p) => p.agent).map((p) => p.pane_id)),
    };
  }

  private async build(active: boolean): Promise<WorldSnapshot> {
    this.used = new Set();
    await Promise.all([this.seen.load(), this.names.load(), this.closed.load(), this.twins.load(), this.agyModels.load(), this.shellAgents.load()]);
    let snap: HerdrSnapshot | undefined;
    let herdrError: Text | undefined;
    try {
      snap = await herdrSnapshot();
      this.recordHerdr(snap);
    } catch (e) {
      this.recentHerdr = undefined;
      herdrError = e instanceof HerdrError ? e.text : asText((e as Error).message);
    }

    const agents: AgentView[] = [];
    const workspaces = new Map<string, WorkspaceView>();
    const inHerdr = new Set<string>();

    const tabs: TabView[] = [];
    const panes: PaneView[] = [];

    if (snap) {
      // 주민이 없는 집도 집이다 — herdr 의 스페이스는 전부 세운다.
      for (const ws of snap.workspaces) {
        workspaces.set(ws.workspace_id, {
          id: ws.workspace_id,
          label: ws.label,
          number: ws.number,
          topic: ws.tokens?.topic,
          repo: ws.worktree?.repo_name,
          focused: ws.focused === true,
          managed: true,
          worktree: ws.worktree
            ? { path: ws.worktree.checkout_path, linked: ws.worktree.is_linked_worktree === true, repoKey: ws.worktree.repo_key, repoRoot: ws.worktree.repo_root }
            : undefined,
        });
      }
      // herdr 가 저장소 정보를 안 붙인 스페이스는 첫 pane 의 시작 폴더가 git 저장소 안인지 직접 본다.
      await mapConcurrent(
        [...workspaces.values()].filter((ws) => !ws.worktree),
        8,
        async (ws) => {
          const cwd = snap.panes.find((p) => p.workspace_id === ws.id && p.cwd)?.cwd;
          if (cwd && (await this.inRepo(cwd))) ws.inRepo = true;
        },
      );
      for (const tab of snap.tabs) tabs.push({ id: tab.tab_id, workspaceId: tab.workspace_id, label: tab.label ?? "", number: tab.number ?? 0 });

      const asking = snap.agents.some((p) => p.agent_status === "working") ? await this.asking.check() : new Map<string, Card>();
      for (const paneId of this.plans.keys()) if (!asking.get(paneId)?.plan) this.plans.delete(paneId);
      const panesWithAgent = snap.agents.filter((p) => p.agent);
      const views = await mapConcurrent(panesWithAgent, PANE_CONCURRENCY, (p) => this.paneView(p, snap, asking));
      const nativeHosts = new Set<string>();
      const usedSakana = new Set<string>();
      for (let i = 0; i < views.length; i += 1) {
        const view = views[i]!;
        const pane = panesWithAgent[i]!;
        const vKey = harnessFor(view.vendor)?.vendor ?? view.vendor;
        nativeHosts.add(view.id);
        // 추후 herdr 가 정식 매니페스트로 인식하기 시작하면 셸 폴백 기록은 즉시 내려 네이티브 경로로 넘긴다.
        if (this.shellAgents.has(view.id)) this.shellAgents.set(view.id, null);
        agents.push(view);
        if (view.sessionId) {
          inHerdr.add(`${vKey}:${view.sessionId}`);
          if (vKey === "sakana") usedSakana.add(view.sessionId);
        }
        if (pane.agent_session?.kind === "id" && pane.agent_session.value) {
          inHerdr.add(`${vKey}:${pane.agent_session.value}`);
          if (vKey === "sakana") usedSakana.add(pane.agent_session.value);
        }
      }

      const shellTargets: Array<{ pane: HerdrPane; mark: ShellAgentMark }> = [];
      const shellNow = Date.now();
      for (const pane of snap.panes) {
        if (nativeHosts.has(pane.pane_id)) continue;
        const mark = this.shellAgents.get(pane.pane_id);
        if (!mark) continue;
        if (!mark.sessionId && this.shellStatuses.get(pane.pane_id) !== "blocked" && shellNow - mark.startedAt > SHELL_BOOT_TIMEOUT_MS) {
          this.shellAgents.set(pane.pane_id, null);
          continue;
        }
        if (mark.vendor === "sakana" && mark.sessionId) usedSakana.add(mark.sessionId);
        shellTargets.push({ pane, mark });
      }
      // 같은 프로젝트에 셸 폴백 pane 이 여럿일 때 세션이 중복 배정되지 않도록 순차로 매칭한다.
      const shellViews: AgentView[] = [];
      for (const { pane, mark } of shellTargets) {
        const view = await this.shellPaneView(pane, mark, snap, usedSakana);
        if (!view) continue;
        shellViews.push(view);
        agents.push(view);
        if (view.sessionId) {
          const vKey = harnessFor(view.vendor)?.vendor ?? view.vendor;
          inHerdr.add(`${vKey}:${view.sessionId}`);
        }
      }

      const sizes = new Map<string, { width: number; height: number }>();
      for (const layout of snap.layouts ?? []) for (const p of layout.panes) sizes.set(p.pane_id, p.rect);
      const hosts = new Set([...views.map((v) => v.id), ...shellViews.map((v) => v.id)]);
      for (const pane of snap.panes) {
        const size = sizes.get(pane.pane_id);
        panes.push({
          id: pane.pane_id,
          workspaceId: pane.workspace_id,
          tabId: pane.tab_id,
          label: pane.label,
          title: (pane.terminal_title_stripped ?? "").trim(),
          cwd: pane.foreground_cwd || pane.cwd || "",
          agentId: hosts.has(pane.pane_id) ? pane.pane_id : undefined,
          ...innerSize(size, pane.scroll?.viewport_rows),
        });
      }
      const alive = new Set(snap.panes.map((p) => p.pane_id));
      this.seen.prune(alive);
      this.names.prune(alive);
      this.closed.prune(alive);
      this.twins.prune(alive);
      this.agyModels.prune(alive);
      for (const id of this.agyRestoring.keys()) if (!alive.has(id)) this.agyRestoring.delete(id);
      this.shellAgents.prune(alive);
      this.dialogs.prune(alive);
      for (const id of this.shellStoppedAt.keys()) if (!alive.has(id) || !this.shellAgents.has(id)) this.shellStoppedAt.delete(id);
      for (const id of this.shellStatuses.keys()) if (!alive.has(id) || !this.shellAgents.has(id)) this.shellStatuses.delete(id);
      for (const id of this.shellScreenCache.keys()) if (!alive.has(id) || !this.shellAgents.has(id)) this.shellScreenCache.delete(id);
      for (const id of this.doneSeq.keys()) if (!alive.has(id)) this.doneSeq.delete(id);
      for (const id of this.unread.keys()) if (!alive.has(id)) this.unread.delete(id);
      for (const id of this.firstPrompt.keys()) if (!alive.has(id)) this.firstPrompt.delete(id);
      for (const id of this.paneSince.keys()) if (!alive.has(id)) this.paneSince.delete(id);
      // 에이전트가 나간 pane 에 남기지 않는다 — 그 셸에서 손으로 다시 띄운 세션에 앞 세션의 모델이 붙는다.
      const pruneNow = Date.now();
      for (const [id, st] of this.started) if (!alive.has(id) || (st.seen && !hosts.has(id) && pruneNow - st.at > STARTED_GRACE_MS)) this.started.delete(id);
      for (const id of this.stopped.keys()) if (!alive.has(id)) this.stopped.delete(id);
      for (const id of this.mainOf.keys()) if (!alive.has(id)) this.mainOf.delete(id);
      for (const id of this.paneViewCache.keys()) if (!nativeHosts.has(id)) this.paneViewCache.delete(id);
    } else {
      this.paneViewCache.clear();
    }

    // herdr 에 붙어 있으면 herdr 의 에이전트만 보여 준다 — 밖의 세션은 월드에서 말을 걸 수도, 확인 처리할 수도
    // 없어 자리와 알림만 차지한다. herdr 가 꺼져 있을 때는 로그로 찾은 세션이 전부이므로 그대로 보여 준다.
    if (!snap || this.outside) this.discover();
    else this.external = [];
    const now = Date.now();
    for (const key of inHerdr) this.lastInHerdr.set(key, now);
    for (const [key, at] of this.lastInHerdr) if (now - at > EXTERNAL_KEEP_MS) this.lastInHerdr.delete(key);
    const outside = this.external.filter((f) => {
      const key = `${f.harness.vendor}:${f.sessionId}`;
      if (inHerdr.has(key)) return false;
      // herdr 에서 pane 이 닫힌 뒤로 로그가 움직이지 않았으면 끝난 세션이다. 다른 곳에서 이어 받아
      // 로그가 다시 움직일 때만 herdr 밖 세션으로 보여 준다.
      const left = this.lastInHerdr.get(key);
      return left === undefined || f.mtimeMs > left + RETIRED_GRACE_MS;
    });
    const extViews = await mapConcurrent(outside, PANE_CONCURRENCY, (f) => this.externalView(f));
    for (const view of extViews) {
      if (!view) continue;
      agents.push(view);
      if (!workspaces.has(view.workspaceId)) {
        workspaces.set(view.workspaceId, { id: view.workspaceId, label: view.workspaceLabel, number: 0, focused: false, managed: false });
      }
    }

    // 사라진 에이전트의 상태 기록과, 더는 읽지 않는 로그·미해결 세션 캐시를 치운다.
    const alive = new Set(agents.map((a) => a.id));
    for (const id of this.since.keys()) if (!alive.has(id)) this.since.delete(id);
    for (const id of this.logOf.keys()) if (!alive.has(id)) this.logOf.delete(id);
    for (const id of this.switched.keys()) if (!alive.has(id)) this.switched.delete(id);
    for (const key of this.tracked.keys()) if (!this.used.has(key)) this.tracked.delete(key);
    for (const key of this.unresolved.keys()) if (!this.used.has(key)) this.unresolved.delete(key);

    const reserved = new Set<string>();
    if (snap) {
      for (const p of snap.agents) if (p.name) reserved.add(p.name);
    }
    for (const a of agents) if (a.name) reserved.add(a.name);

    for (const id of this.replyFileContexts.keys()) if (!alive.has(id)) this.replyFileContexts.delete(id);
    for (const id of this.diffs.keys()) if (!alive.has(id)) this.diffs.delete(id);
    for (const a of agents) {
      const ws = workspaces.get(a.workspaceId);
      const repoRoot = ws?.worktree?.repoRoot ?? ws?.worktree?.path;
      const prev = this.replyFileContexts.get(a.id);
      if (prev && prev.cwd === a.cwd && prev.repoRoot === repoRoot && prev.lastReply === a.lastReply) continue;
      this.replyFileContexts.set(a.id, { cwd: a.cwd, repoRoot, lastReply: a.lastReply });
    }

    this.builtAt = Date.now();
    const projects = this.projectsProvider?.();
    return {
      at: this.builtAt,
      herdr: snap !== undefined,
      herdrError,
      session: herdrSessionName() || undefined,
      control: this.control,
      workspaces: [...workspaces.values()].sort((a, b) => (a.number || 1e9) - (b.number || 1e9) || a.label.localeCompare(b.label)),
      tabs,
      panes,
      agents,
      reservedNames: [...reserved].sort(),
      usage: this.usage.current(() => [...this.tracked.values()].filter((t) => t.harness.vendor === "codex").map((t) => t.path), active),
      ...(projects && projects.length > 0 ? { projects } : {}),
    };
  }

  private projectsProvider?: () => ProjectSummary[];

  /** 스냅샷에 실을 경량 프로젝트 목록 공급자를 등록한다. */
  setProjectsProvider(provider: () => ProjectSummary[]): void {
    this.projectsProvider = provider;
  }

  /** 월드에서 pane 이름을 바꿨다고 적는다(비웠으면 지운다). */
  named(paneId: string, label: string): void {
    this.names.set(paneId, label || null);
  }

  /** 완료를 확인했다고 적는다(undo 면 지운다). 지금 완료 상태가 아닌 pane 이면 false. */
  markSeen(paneId: string, undo: boolean): boolean {
    if (undo) {
      this.seen.set(paneId, null);
      return true;
    }
    const seq = this.doneSeq.get(paneId);
    if (seq === undefined) return false;
    this.seen.set(paneId, seq);
    return true;
  }

  /**
   * 상태 창의 리뷰 보고·문서·아티팩트 카드를 닫는다(또는 되돌린다). 지금 떠 있는 그 글만 가리므로, 다음 글이 오면
   * 카드는 다시 뜬다. 닫을 것이 없으면 false.
   */
  closeCard(paneId: string, kind: CardKind, undo: boolean): boolean {
    if (undo) {
      this.closed.close(paneId, kind, null);
      return true;
    }
    const key = this.logOf.get(paneId);
    const entry = key ? this.tracked.get(key) : undefined;
    const stamp = entry ? cardStamp(entry, kind) : undefined;
    if (stamp === undefined) return false;
    this.closed.close(paneId, kind, stamp);
    return true;
  }

  /** 월드에서 고른 모델·수준(과 Code Mode)으로 들였다고 적는다. 고르지 않은 칸(하네스의 기본값)은 비워 둔다. */
  agentStarted(paneId: string, chosen: { model?: string; effort?: string; codeMode?: boolean }): void {
    if (chosen.model || chosen.effort || chosen.codeMode)
      this.started.set(paneId, { model: chosen.model || undefined, effort: chosen.effort || undefined, codeMode: chosen.codeMode || undefined, at: Date.now() });
    else this.started.delete(paneId);
  }

  /** 그 pane 이 셸 폴백 에이전트로 등록돼 있으면 기록을 돌려준다. */
  shellAgent(paneId: string): ShellAgentMark | undefined {
    return this.shellAgents.get(paneId);
  }

  /** 셸 폴백으로 에이전트를 띄웠다고 적는다. */
  shellAgentStarted(paneId: string, mark: ShellAgentMark): void {
    this.shellStoppedAt.delete(paneId);
    this.shellAgents.set(paneId, mark);
  }

  /** 셸 폴백 에이전트 기록을 지운다. */
  shellAgentRemoved(paneId: string): void {
    this.shellAgents.set(paneId, null);
    this.shellStoppedAt.delete(paneId);
    this.shellStatuses.delete(paneId);
  }

  /** 셸 폴백 에이전트의 주민 이름을 바꾼다. */
  renameShellAgent(paneId: string, name: string): void {
    this.shellAgents.rename(paneId, name);
  }

  /** 셸 폴백 에이전트의 최근 로그 기반 상태. */
  shellStatus(paneId: string): AgentStatus | undefined {
    return this.shellStatuses.get(paneId);
  }

  /** 셸 폴백 에이전트를 멈췄다고 적는다. 다음 로그 갱신 전까지 working 으로 되돌아가지 않게 한다. */
  shellStopped(paneId: string): void {
    const key = this.logOf.get(paneId);
    const updatedAt = key ? this.tracked.get(key)?.tail.mtimeMs : undefined;
    const at = updatedAt ?? Date.now();
    this.shellStoppedAt.set(paneId, at);
    this.stopped.set(paneId, { seq: Math.floor(at), at: Date.now() });
    this.firstPrompt.delete(paneId);
  }

  /** 그 pane 에 Twin 모드가 켜져 있는지. */
  isTwin(paneId: string): boolean {
    return this.twins.has(paneId);
  }

  /** 그 pane 의 Twin 모드를 켜거나 끈다. */
  setTwin(paneId: string, on: boolean): void {
    this.twins.set(paneId, on ? true : null);
  }

  /**
   * agy pane 이 쓰는 모델을 적어 두고, herdr 가 되살린 pane(터미널만 바뀐 같은 세션)이면 쓰던 모델을 다시 건다.
   * 다시 걸기 전에는 로그가 말하는 것을 적지 않는다 — 되살아난 뒤 기본값으로 돈 턴이 쓰던 모델을 덮는다.
   */
  private async keepAgyModel(pane: HerdrPane, view: AgentView): Promise<void> {
    const terminal = pane.terminal_id;
    const session = view.sessionId;
    const s = this.tracked.get(`agy:${session}`)?.tail.state;
    if (!terminal || !session || !s) return;
    const mark = this.agyModels.get(pane.pane_id);
    const seen = this.agySeen(s, view.orchestrator === true);
    if (mark && mark.session === session && mark.terminal !== terminal) {
      if (this.control && view.status !== "working" && view.status !== "blocked") this.restoreAgyModel(pane.pane_id, terminal, seen, mark.pick);
      return;
    }
    if (!s.model || (mark && mark.session === session && mark.seen === seen)) return;
    const pick = await agyPickFromLog(
      { model: s.model, orchestrator: view.orchestrator, planner: s.orchPlannerModel, executor: s.orchExecutorModel },
      mark?.session === session ? mark.pick : undefined,
    );
    if (pick) this.agyModels.set(pane.pane_id, { session, terminal, seen, pick });
  }

  private agySeen(s: { model?: string; orchPlannerModel?: string; orchExecutorModel?: string }, orchestrator: boolean): string {
    return orchestrator ? `${s.orchPlannerModel ?? ""}>${s.orchExecutorModel ?? ""}` : (s.model ?? "");
  }

  private restoreAgyModel(paneId: string, terminal: string, seen: string, pick: AgyPick): void {
    let job = this.agyRestoring.get(paneId);
    if (!job || job.terminal !== terminal) this.agyRestoring.set(paneId, (job = { terminal, tries: 0, nextAt: 0 }));
    if (job.running || Date.now() < job.nextAt) return;
    job.running = true;
    job.tries += 1;
    const done = () => {
      this.agyRestoring.delete(paneId);
      const mark = this.agyModels.get(paneId);
      if (mark) this.agyModels.set(paneId, { ...mark, terminal, seen });
    };
    void (async () => {
      try {
        // 사람이 모델을 골라 다시 띄운 세션이면 그것을 따르고, 기본값이 쓰던 모델과 같으면 칠 것이 없다.
        const args = await herdrPaneArgs(paneId, "agy");
        if (args === undefined) throw new Error("agy is not in the foreground");
        const label = await agyLabelOf(pick.model);
        const chosen = args.some((a) => /^--(model|settings)(=|$)/.test(a));
        if (!chosen && !(await isAgyDefault(pick, label))) await applyAgyModel(paneId, pick, label);
        done();
      } catch (e) {
        job.running = false;
        job.nextAt = Date.now() + AGY_RESTORE_RETRY_MS;
        if (job.tries < AGY_RESTORE_TRIES) return;
        console.error(say(L(`되살아난 agy(${paneId})에 쓰던 모델 ${pick.model} 을 다시 걸지 못했습니다:`, `Could not put the model ${pick.model} back on the restored agy (${paneId}):`)), (e as Error).message);
        done();
      }
    })();
  }

  /** 그 세션의 모델·수준을 바꿨다고 적는다. 다음 응답이 로그에 적힐 때까지 바꾼 값을 보인다. */
  modelSwitched(paneId: string, to: { model?: string; effort?: string; pick?: AgyPick }): void {
    const mark = this.agyModels.get(paneId);
    if (to.pick && mark) this.agyModels.set(paneId, { ...mark, pick: to.pick });
    this.switched.set(paneId, { model: to.model, effort: to.effort });
  }

  /** 지시를 보냈다고 적는다. 그 세션의 첫 지시였으면 첫 응답까지 쉬는 것으로 보지 않는다(paneView 참고). */
  promptSent(paneId: string, prompt?: string): void {
    this.stopped.delete(paneId);
    this.shellStoppedAt.delete(paneId);
    if (prompt && LOCAL_COMMAND.test(prompt)) {
      this.firstPrompt.delete(paneId);
      return;
    }
    if (this.shellAgents.has(paneId)) {
      this.firstPrompt.set(paneId, Date.now());
      return;
    }
    // 이미 응답을 담은 세션(이어 쓰는 세션)은 첫 지시 붙들기가 필요 없다 — 기존 세션에서 로컬 명령을 보내
    // 새 빈 세션으로 바뀐 경우까지 붙들지 않게 여기서 걸러 낸다.
    const key = this.logOf.get(paneId);
    if (key && this.tracked.get(key)?.tail.state.sawAssistant) {
      this.firstPrompt.delete(paneId);
      return;
    }
    this.firstPrompt.set(paneId, Date.now());
  }

  /** 첫 지시를 보낸 뒤 첫 응답을 기다리느라 일하는 것으로 붙들고 있는지 — herdr 는 쉰다고 해도 화면에는 작업 중이다. */
  holding(paneId: string): boolean {
    return this.firstPrompt.has(paneId);
  }

  /**
   * 월드에서 멈추게 했다고 적는다. seq 는 그때 herdr 가 알린 상태 번호다 — 그보다 뒤의 완료를 확인한 것으로 친다.
   * herdr 가 이미 쉰다고 알린 채 붙들고 있던 pane 이면(holding) 지금의 완료부터 친다. 붙들기도 여기서 끝낸다.
   */
  stopRequested(paneId: string, seq: number, working: boolean): void {
    this.stopped.set(paneId, { seq: working ? seq : seq - 1, at: Date.now() });
    this.firstPrompt.delete(paneId);
  }

  /** 멈추지 못했다 — 그 뒤의 완료는 진짜 결과일 수 있으니 알리게 둔다. */
  stopCancelled(paneId: string): void {
    this.stopped.delete(paneId);
  }

  /**
   * 지금 herdr 에 있는 대상인지 — 조작 요청은 실제로 있는 것에만 보낸다.
   * 최근 스냅샷(1.5초 이내)에 대상이 이미 존재하면 herdr 재조회 없이 즉시 true 를 돌려주고,
   * 없거나 오래됐으면 herdrSnapshot() 으로 재확인한다. herdr 에 묻지 못했으면 HerdrError 를 던진다.
   */
  async has(kind: Kind, id: string): Promise<boolean> {
    if (!id) return false;
    const recent = this.recentHerdr;
    if (recent && Date.now() - recent.at < RECENT_SNAP_TTL_MS) {
      if (kind === "workspace" && recent.workspaces.has(id)) return true;
      if (kind === "tab" && recent.tabs.has(id)) return true;
      if (kind === "agent" && (recent.agents.has(id) || (recent.panes.has(id) && this.shellAgents.has(id)))) return true;
      if (kind === "pane" && recent.panes.has(id)) return true;
    }
    const snap = await herdrSnapshot();
    this.recordHerdr(snap);
    if (kind === "workspace") return this.recentHerdr!.workspaces.has(id);
    if (kind === "tab") return this.recentHerdr!.tabs.has(id);
    if (kind === "agent") return this.recentHerdr!.agents.has(id) || (this.recentHerdr!.panes.has(id) && this.shellAgents.has(id));
    return this.recentHerdr!.panes.has(id);
  }

  /** 플랜 승인 카드가 뜬 pane 의 플랜 파일이 고쳐진 시각. 파일을 찾지 못했으면 undefined. */
  private async planOf(paneId: string, card: Card, sessionId: string | undefined): Promise<number | undefined> {
    const session = card.sessionId ?? sessionId;
    const key = `${session}|${card.since}`;
    let found = this.plans.get(paneId);
    if (found?.card !== key) {
      const log = session ? await claude.resolve(session, this.replyFileContexts.get(paneId)?.cwd) : null;
      found = { card: key, since: card.since, path: log ? await planPathIn(log) : undefined };
      this.plans.set(paneId, found);
    }
    return found.path ? planMtime(found.path) : undefined;
  }

  /** 승인을 기다리는 플랜의 글. 화면은 에이전트만 가리키고, 어느 파일인지는 서버가 정한다. 카드가 내려갔으면 undefined. */
  /** card: 그 글을 띄운 카드의 표식 시각 — 고칠 점을 보낼 때 같은 카드인지 맞춰 본다. */
  async planText(agentId: string): Promise<(PlanText & { card?: number }) | undefined> {
    const found = this.plans.get(agentId);
    const plan = found?.path ? await readPlan(found.path) : undefined;
    return plan && { ...plan, card: found?.since };
  }

  /**
   * 플랜 카드에 고칠 점을 답한다(카드의 글 칸에 적고 Enter 한 것과 같다). card 는 화면이 읽은 카드의 표식 시각 — 그 사이
   * 터미널에서 답해 카드가 내려갔거나 고친 플랜으로 새 카드가 떴으면 보내지 않는다. 옛 플랜에 단 말이 새 플랜의 답이 된다.
   * 보냈으면 닿았는지 확인할 세션 로그와 보내기 전 그 크기(로그를 못 찾았으면 log 없음), 그 카드가 없으면 false.
   */
  async revisePlan(paneId: string, card: number, text: string): Promise<{ log?: string; from: number } | false> {
    const now = (await this.asking.check()).get(paneId);
    if (!now?.plan || now.since !== card) return false;
    const log = now.sessionId ? ((await claude.resolve(now.sessionId, this.replyFileContexts.get(paneId)?.cwd)) ?? undefined) : undefined;
    const from = log ? await stat(log).then((s) => s.size, () => 0) : 0;
    await answerCard(now, { kind: "revise", text });
    return { log, from };
  }

  /**
   * 알림이 가리킨 그 플랜 카드를 승인한다. 키(1)와 달리 카드의 파이프에 쓰므로, 그 사이 카드가 내려가도 다른 곳에 입력되지 않는다.
   * 카드가 바뀌었거나 알림 뒤로 플랜 파일이 고쳐졌으면 보내지 않는다(false).
   */
  async approvePlan(paneId: string, card: number, mtime: number): Promise<boolean> {
    const now = (await this.asking.check()).get(paneId);
    if (!now?.plan || now.since !== card || (await this.planOf(paneId, now, undefined)) !== mtime) return false;
    await answerCard(now, { kind: "approve" });
    return true;
  }

  /** 알림과 화면에서 답할 수 있는 질문 카드(Claude desk-look 또는 AGY ask_question). */
  async askCard(paneId: string): Promise<{ card: number; questions: AskedQuestion[] } | undefined> {
    const now = (await this.asking.check()).get(paneId);
    if (now?.questions && now.since !== undefined) return { card: now.since, questions: now.questions };
    const key = this.logOf.get(paneId);
    const entry = key ? this.tracked.get(key) : undefined;
    if (!entry || entry.harness.vendor !== "agy") return undefined;
    await entry.tail.refresh().catch(() => false);
    const ask = entry.tail.state.agyAsk;
    if (!ask) return undefined;
    const kind = await this.dialogs.nowKind(paneId).catch(() => "none" as const);
    return kind === "question" ? { card: ask.card, questions: ask.questions } : undefined;
  }

  /** 질문 카드·질문 창에 답한다. 그 질문(card 식별자)이 떠 있지 않으면 보내지 않는다(false). */
  async answerAsk(paneId: string, card: number, answers: Record<string, string>): Promise<{ kind: "claude" | "agy"; log?: string; from: number } | false> {
    const now = (await this.asking.check()).get(paneId);
    if (now?.questions && now.since === card) {
      const log = now.sessionId ? ((await claude.resolve(now.sessionId, this.replyFileContexts.get(paneId)?.cwd)) ?? undefined) : undefined;
      const from = log ? await stat(log).then((s) => s.size, () => 0) : 0;
      await answerCard(now, { kind: "answer", answers });
      return { kind: "claude", log, from };
    }
    const key = this.logOf.get(paneId);
    const entry = key ? this.tracked.get(key) : undefined;
    if (!entry || entry.harness.vendor !== "agy") return false;
    await entry.tail.refresh().catch(() => false);
    const ask = entry.tail.state.agyAsk;
    if (!ask || ask.card !== card) return false;
    const from = await stat(entry.path).then((s) => s.size, () => 0);
    await submitAgyAsk(paneId, ask.questions, answers);
    this.dialogs.forget(paneId);
    return { kind: "agy", log: entry.path, from };
  }

  /** 보낸 고칠 점이 Claude 에 닿았는지(server/plan.ts reviseLanded). */
  reviseLanded(log: string, from: number, text: string): Promise<"yes" | "no" | undefined> {
    return reviseLanded(log, from, text);
  }

  /** 보낸 질문 답이 에이전트에 닿았는지(Claude 는 tool_result 의 첫 질문 글, AGY 는 GENERIC 의 A1 답). */
  async answerLanded(kind: "claude" | "agy", log: string, from: number, marker: string): Promise<{ status: "yes" | "no" | undefined; next: number }> {
    if (kind === "agy") return agyAnswerLandedStep(log, from, marker);
    return { status: await reviseLanded(log, from, marker), next: from };
  }

  /** 그 카드(표식 시각)가 아직 떠 있는지. */
  async planCardUp(paneId: string, card: number): Promise<boolean> {
    return (await this.asking.check()).get(paneId)?.since === card;
  }

  /** 이 세션에서 승인을 바란 가장 최근의 글(AGY 의 아티팩트). 로그를 놓았거나 그런 글이 없으면 undefined. */
  async artifactText(agentId: string): Promise<ArtifactText | undefined> {
    const key = this.logOf.get(agentId);
    const found = key ? this.tracked.get(key)?.artifact : undefined;
    return found?.mark ? readArtifact(found.dir, found.mark.path) : undefined;
  }

  /** desk-look 이 옆 패널에 띄운 마지막 문서. 스냅샷에 실린 것(view.doc)만 읽는다 — 경로는 화면에서 받지 않는다. */
  async docText(agentId: string): Promise<DocText | undefined> {
    const key = this.logOf.get(agentId);
    const entry = key ? this.tracked.get(key) : undefined;
    const s = entry?.tail.state;
    const docPath = entry && s?.doc && (s.doc.shown || s.deskLook) ? (entry.doc?.path ?? resolveDocPath(entry)) : undefined;
    return docPath ? readDoc(docPath) : undefined;
  }

  /** 마지막 턴의 리뷰 보고. 그 뒤로 새 지시가 갔거나 로그를 놓았으면 undefined. */
  async reviewText(agentId: string): Promise<ReviewReport | undefined> {
    const key = this.logOf.get(agentId);
    const entry = key ? this.tracked.get(key) : undefined;
    const mark = entry?.tail.state.review;
    return entry && mark ? readReview(entry.path, mark) : undefined;
  }

  /**
   * 에이전트마다 마지막으로 읽어 준 변경의 저장소와 파일들 — 파일 원문은 여기 든 것만 내준다. 폴더의 변경과 MR 의 변경(번호마다)을
   * 따로 둔다. 두 기기가 서로 다른 것을 보고 있을 수 있다.
   */
  private readonly diffs = new Map<string, { own?: KnownDiff; mrs: Map<number, KnownDiff> }>();

  /** 이 세션이 읽고 있는 MR 과 그것을 나눈 덩어리. 다시 띄운 서버의 꼬리 창에 없으면 로그를 단일 패스로 한 번 거슬러 찾는다 — 창을 열 때만 한다. */
  private async readingOf(agentId: string): Promise<Reading | undefined> {
    const key = this.logOf.get(agentId);
    const entry = key ? this.tracked.get(key) : undefined;
    if (!entry) return undefined;
    const { tail } = entry;
    const { state, start } = tail;
    if (start > 0 && entry.mrScan !== tail.loads) {
      entry.mrScan = tail.loads;
      const { reader } = entry.harness;
      const needMr = !state.mr;
      const needSlices = !state.slices;
      const needSettle = Boolean(state.slices && state.slices.mr === undefined);
      if (needMr || needSlices || needSettle) {
        const found = await findMrAndSlices(entry.path, start, reader, {
          wantMr: needMr,
          wantSlices: needSlices,
          after: state.mrSeen,
          wantSettle: needSettle,
          settleAfter: needSettle ? state.slices!.seen : undefined,
        }).catch(() => undefined);
        if (found) {
          if (found.mark) state[found.mark.glance ? "mrSeen" : "mr"] ??= found.mark;
          if (found.slices) state.slices ??= found.slices;
          if (needSettle && state.slices && state.slices.mr === undefined) {
            const mr = found.settledMr;
            state.slices.mr = (mr && !mr.glance ? mr : (state.slices.seen ?? mr))?.id ?? null;
          }
        }
      }
    }
    if (state.slices) await settleSlices(state.slices, entry.path, start, entry.harness.reader).catch(() => {});
    const { mr, mrSeen, editedAt, slices } = state;
    const mark = mr ?? mrSeen;
    if (!mark) return slices && { slices };
    // 덩어리로 나눴으면 제목만 본 것이 아니라 읽고 있는 것이다.
    const { glance, ...sure } = mark;
    return { mark: glance && slices?.mr !== mark.id ? mark : sure, editedAt, slices };
  }

  /** pick: 화면이 고른 변경(diff.ts readDiff). */
  private async diffOf(agentId: string, pick?: number, fresh = false, opts?: ReadDiffOptions): Promise<ReadDiff | undefined> {
    const cwd = this.replyFileContexts.get(agentId)?.cwd;
    const reading = cwd ? await this.readingOf(agentId) : undefined;
    const read = cwd ? await readDiff(cwd, reading, pick, fresh, opts) : undefined;
    if (!read) return undefined;
    const { root, rev, view } = read;
    const review = view.review?.shown ? view.review : undefined;
    // 줄까지 들고 있지는 않는다 — 어느 파일이 들었는지만 있으면 된다.
    // 경량 모드(`/api/reply-files`)는 해시·미언급 파일·원격 MR API 조회를 생략한 불완전 뷰일 수 있으므로
    // `/api/diff/file`·`/api/reply-file` 이 신뢰하는 `this.diffs` 슬롯에 저장하지 않는다.
    if (!opts?.light) {
      const kept: KnownDiff = { root, rev, branch: view.branch, files: view.files.map((f) => ({ ...f, hunks: [] })), ...(review ? { review } : {}) };
      const slot = this.diffs.get(agentId) ?? { mrs: new Map<number, KnownDiff>() };
      if (review) {
        slot.mrs.delete(review.id);
        slot.mrs.set(review.id, kept);
        if (slot.mrs.size > KNOWN_MRS) slot.mrs.delete(slot.mrs.keys().next().value!);
      } else slot.own = kept;
      this.diffs.set(agentId, slot);
    }
    return read;
  }

  /** 방금 읽어 준 변경. 서버를 다시 띄운 뒤라 없으면 다시 읽는다. */
  private async knownDiff(agentId: string, pick: number | undefined, explicit: boolean): Promise<KnownDiff | undefined> {
    const known = (): KnownDiff | undefined => {
      const slot = this.diffs.get(agentId);
      return pick !== undefined && pick > 0 ? slot?.mrs.get(pick) : slot?.own;
    };
    const had = known();
    if (had) return had;
    const read = await this.diffOf(agentId, pick ?? 0, false, explicit ? { explicit: { fetch: false } } : undefined);
    // 그 사이 세션이 다른 MR 로 넘어갔으면 앞 MR 의 것이 아니라 지금 것이 읽힌다. 고른 번호는 다른 것으로 바뀌지 않는다.
    const id = read?.view.review?.shown ? read.view.review.id : undefined;
    return known() ?? (explicit || id === undefined ? undefined : this.diffs.get(agentId)?.mrs.get(id));
  }

  /**
   * 에이전트가 일하는 폴더의 브랜치가 바꾼 것, 또는 그 세션이 읽고 있는 MR 의 변경. explicit 이면 사람이 고른 그 번호의 MR 이다.
   * git 저장소가 아니면 undefined.
   */
  async diffView(agentId: string, pick?: number, fresh = false, explicit?: ReadDiffOptions["explicit"]): Promise<DiffView | undefined> {
    return (await this.diffOf(agentId, pick, fresh, explicit && { explicit }))?.view;
  }

  /** 그 변경에 든 파일의 글. 경로는 화면이 보내므로 방금 읽어 준 변경에 있는 것만 받는다. */
  async diffFile(agentId: string, path: string, pick?: number, explicit = false): Promise<string | undefined> {
    const known = await this.knownDiff(agentId, pick, explicit);
    return known?.files.some((f) => f.path === path) ? readDiffFile(known.root, path, known.rev) : undefined;
  }

  /** 방금 읽어 준 변경의 MR·PR — 그 브랜치로 열린 것이거나, 세션이 읽고 있는 것 — 의 제목과 설명. */
  async diffMr(agentId: string, fresh: boolean, pick?: number, explicit = false): Promise<MrAnswer> {
    const cwd = this.replyFileContexts.get(agentId)?.cwd;
    if (!cwd) return { why: "none" };
    if (explicit && pick !== undefined) return readReviewMr(cwd, pick, fresh);
    if (fresh) await this.diffOf(agentId, pick ?? 0, true);
    const known = await this.knownDiff(agentId, pick, false);
    return known?.review ? readReviewMr(cwd, known.review.id, fresh) : readMr(cwd, fresh, known?.branch);
  }

  /** 마지막 응답 전문. 스냅샷 상한(8,000자)에서 잘렸을 때만 로그 행을 다시 읽어 복원한다. */
  async replyText(agentId: string): Promise<{ text: string; truncated: boolean } | undefined> {
    const key = this.logOf.get(agentId);
    const entry = key ? this.tracked.get(key) : undefined;
    const s = entry?.tail.state;
    if (!entry || !s?.lastReply) {
      const fallback = this.replyFileContexts.get(agentId)?.lastReply;
      return fallback ? { text: fallback, truncated: false } : undefined;
    }
    if (!s.lastReplyTruncated || !s.lastReplyPositions?.length) {
      return { text: s.lastReply, truncated: false };
    }
    const full = await readFullReply(entry.path, entry.harness.reader, s.lastReplyPositions);
    const prefix = s.lastReply.endsWith("…") ? s.lastReply.slice(0, -1) : s.lastReply;
    if (full && full.text.startsWith(prefix)) return full;
    return { text: s.lastReply, truncated: true };
  }

  private async replyFileContext(agentId: string): Promise<ReplyFileContext | undefined> {
    const cached = this.replyFileContexts.get(agentId);
    const key = this.logOf.get(agentId);
    const entry = key ? this.tracked.get(key) : undefined;
    const s = entry?.tail.state;
    const lastReply = s?.lastReplyTruncated ? (await this.replyText(agentId))?.text : (s?.lastReply ?? cached?.lastReply);
    const cwd = cached?.cwd ?? s?.cwd;
    if (!cwd || !lastReply) return undefined;
    return { cwd, repoRoot: cached?.repoRoot, lastReply };
  }

  /** 마지막 응답에 언급된 파일 가운데 읽을 수 있거나 이 에이전트의 변경에 든 것과, 옮겨 적은 코드에서 그 변경이 더한 줄. */
  async replyFiles(agentId: string): Promise<ReplyFiles> {
    const ctx = await this.replyFileContext(agentId);
    if (!ctx?.lastReply) return { files: [] };
    const refs = extractReplyFiles(ctx.lastReply);
    if (refs.length === 0) return { files: [] };
    const hunkNames = codeBoxFileNames(ctx.lastReply);
    const mentionedNames = new Set(refs.map((r) => r.name));
    // 변경을 읽지 못해도(깨진 저장소) 파일은 찾는다. 해시·미언급 untracked 본문·원격 MR API 를 생략하는 경량 경로를 쓴다.
    const read = await this.diffOf(agentId, undefined, false, {
      light: { needHunks: hunkNames.size > 0, untrackedNames: hunkNames, mentionedNames },
    }).catch(() => undefined);
    const review = read?.view.review?.shown ? read.view.review : undefined;
    return listReplyFiles({ ...ctx, ...(read ? { diff: { root: read.root, rev: read.rev, files: read.view.files, ...(review ? { review } : {}) } } : {}) });
  }

  /** 마지막 응답에 언급된 특정 파일 하나의 미리보기. pick 은 목록을 받을 때 견준 변경이다. */
  async replyFile(agentId: string, path: string, pick?: number): Promise<ReadReplyFileResult | null> {
    const ctx = await this.replyFileContext(agentId);
    if (!ctx) return null;
    const read = await this.diffOf(agentId, pick, false).catch(() => undefined);
    const review = read?.view.review?.shown ? read.view.review : undefined;
    const diff: ReplyDiff | undefined = read
      ? { root: read.root, rev: read.rev, files: read.view.files, ...(review ? { review } : {}) }
      : undefined;
    return readReplyFile({ ...ctx, diff }, path);
  }

  /**
   * 카드나 agy 의 확인 창을 띄워 답을 기다리는 중인지 — herdr 가 막아 주지 않으므로 지시를 보내기 전에 따로 묻는다.
   * agy 의 창은 herdr 가 쉬는 것으로 알아, 그대로 보내면 지시가 창에 들어가 질문에 답해 버린다.
   */
  async waitingOnCard(paneId: string): Promise<boolean> {
    return (await this.asking.check()).has(paneId) || (await this.dialogs.now(paneId));
  }

  /** 플랜 승인 카드(desk-plan)가 떠 있는지. 질문 카드는 아니다 — 같은 숫자 키가 다른 선택지를 고른다. */
  async waitingOnPlan(paneId: string): Promise<boolean> {
    return (await this.asking.check()).get(paneId)?.plan === true;
  }

  /**
   * 활동 로그 한 줄의 원문. 화면은 그 줄의 시각과 한 줄 요약으로 가리키고, 서버는 지금의 최근 활동에서 둘이 같은 것을
   * 찾아 그 자리를 다시 읽는다 — 화면이 로그의 아무 자리나 읽게 하지 않는다. 이미 밀려났거나 로그를 놓았으면 undefined.
   */
  /** n: 시각과 요약이 같은 활동 가운데 최신부터 몇 번째인지(화면의 logKey 와 같은 셈). ref 가 있으면 줄 경계와 시각을 검증해 과거 활동 원문도 읽는다. */
  async activityText(agentId: string, at: string, text: string, n = 0, ref?: string): Promise<string | undefined> {
    const key = this.logOf.get(agentId);
    const entry = key ? this.tracked.get(key) : undefined;
    if (!entry) return undefined;
    if (ref) return activityText(entry.path, entry.harness.reader, ref, at, true);
    const activity = entry.tail.state.recent.filter((a) => a.at === at && a.text === text).at(-1 - n);
    const foundRef = activity && refOf(activity);
    if (activity && foundRef) return activityText(entry.path, entry.harness.reader, foundRef, at);
    return findActivityText(entry.path, entry.harness.reader, at, text, n);
  }

  /** 과거 활동 로그를 before 바이트 오프셋 앞쪽에서 페이지 단위로 역방향 스캔한다. */
  async activities(agentId: string, opts: { before?: number; limit: number; filter?: ActivityFilter }): Promise<ActivityPage> {
    const key = this.logOf.get(agentId);
    const entry = key ? this.tracked.get(key) : undefined;
    if (!entry) return { items: [], nextBefore: null, hasMore: false };
    let before = opts.before;
    if (before === undefined) {
      let earliest: number | undefined;
      for (const a of entry.tail.state.recent) {
        const pos = refPos(refOf(a));
        if (pos !== undefined && (earliest === undefined || pos < earliest)) earliest = pos;
      }
      before = earliest ?? entry.tail.start;
    }
    return readActivitiesBefore(entry.path, entry.harness.reader, { before, limit: opts.limit, filter: opts.filter });
  }

  /** 입력창에서 고를 스킬과 내장 명령. 지금은 Claude Code 만 — 다른 하네스는 부르는 문법과 목록의 출처를 아직 확인하지 않았다. */
  async skills(agentId: string, lang?: Lang): Promise<SkillView[] | undefined> {
    const key = this.logOf.get(agentId);
    const entry = key ? this.tracked.get(key) : undefined;
    if (entry?.harness.vendor === "claude") return claudeSkills(entry.path, entry.tail.state.cwd || this.replyFileContexts.get(agentId)?.cwd || undefined, lang);
    if (entry?.harness.vendor === "agy") return agySkills(entry.tail.state.cwd || this.replyFileContexts.get(agentId)?.cwd || undefined, lang);
    if (entry?.harness.vendor === "sakana") return sakanaSkills(entry.tail.state.cwd || this.replyFileContexts.get(agentId)?.cwd || sakanaProjectOf(entry.path), lang);
    // 첫 지시 전에는 로그가 없다 — AGY 는 디스크에서, Claude 는 같은 폴더의 다른 로그나 디스크에서 목록을 얻으니 pane 의 폴더만 있으면 된다.
    const snap = await herdrSnapshot();
    const pane = snap.agents.find((p) => p.pane_id === agentId);
    const vendor = pane && harnessFor((pane.agent ?? "").toLowerCase())?.vendor;
    if (pane && vendor === "agy") return agySkills(pane.foreground_cwd || pane.cwd, lang);
    if (pane && vendor === "claude") return claudeSkills(undefined, pane.foreground_cwd || pane.cwd, lang);
    if (pane && vendor === "sakana") return sakanaSkills(pane.foreground_cwd || pane.cwd, lang);
    const shell = this.shellAgents.get(agentId);
    if (shell?.vendor === "sakana") {
      const bare = snap.panes.find((p) => p.pane_id === agentId);
      return sakanaSkills(bare?.foreground_cwd || bare?.cwd, lang);
    }
    return undefined;
  }

  /** Claude Code pane 의 현재 세션 로그 경로. 추적 중이 아니면 herdr 스냅샷에서 sessionId 를 해석한다. */
  async claudeLogPath(paneId: string): Promise<string | undefined> {
    const key = this.logOf.get(paneId);
    const entry = key ? this.tracked.get(key) : undefined;
    if (entry?.harness.vendor === "claude") return entry.path;
    const snap = await herdrSnapshot().catch(() => undefined);
    const pane = snap?.agents.find((p) => p.pane_id === paneId);
    const sessionId = pane?.agent_session?.agent === "claude" ? pane.agent_session.value : undefined;
    return sessionId ? ((await claude.resolve(sessionId, pane?.cwd)) ?? undefined) : undefined;
  }

  hasPane(paneId: string): Promise<boolean> {
    return this.has("pane", paneId);
  }
}
