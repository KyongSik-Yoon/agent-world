// 서버와 웹이 함께 쓰는 스냅샷 모델. 서버가 herdr 상태와 트랜스크립트 요약을 합쳐 이 모양으로 내보낸다.

import type { RepoRef } from "./mr-ref.ts";

export type AgentStatus = "working" | "blocked" | "done" | "idle" | "unknown";

/** compact: 대화를 요약했다(컴팩션) — 화면이 문장을 붙이고, text 에 요약 한 줄이 있으면 눌러 원문을 펼친다. */
export type ActivityKind = "tool" | "text" | "thinking" | "user" | "result" | "compact";

export interface Activity {
  kind: ActivityKind;
  /** 도구 이름(tool) 또는 빈 문자열. */
  name: string;
  /** 한 줄 요약 — 말풍선과 활동 로그에 그대로 쓴다. */
  text: string;
  /** ISO 시각. 로그 행에 시각이 없으면 빈 문자열. */
  at: string;
  /** 도구 결과가 에러였는지. */
  error?: boolean;
}

/** 에이전트가 사용자의 답을 기다리며 멈춰 있는 요청(로그에서 읽은 것). */
export interface PendingRequest {
  /** 도구 이름 — Bash, Edit, AskUserQuestion … */
  tool: string;
  /** 잘리지 않은 명령·파일 경로·설명. */
  detail: string;
  /** 사용자에게 직접 묻는 도구(AskUserQuestion, 플랜 승인)면 true — 답이 올 때까지 반드시 멈춰 있다. */
  asksUser: boolean;
  questions?: Array<{ question: string; options: Array<{ label: string; description?: string }> }>;
  at: string;
}

/** 질문 카드(desk-look) 또는 Antigravity `ask_question` 이 묻는 것 하나. */
export interface AskQuestion {
  question: string;
  /** 질문 위의 짧은 꼬리표. */
  header?: string;
  description?: string;
  kind: "choice" | "text" | "number";
  options: Array<{ label: string; description?: string }>;
  multiSelect: boolean;
  min?: number;
  max?: number;
  unit?: string;
}

/** 입력창에서 빗금(`/이름`)으로 부를 수 있는 스킬 하나(/api/skills). */
export interface SkillView {
  name: string;
  description: string;
  /** 이름 뒤에 쓰는 것(머리말의 argument-hint). */
  hint?: string;
}

export interface AgentView {
  /** 안정 키. herdr pane 이면 pane_id, 로그에서만 찾은 세션이면 `log:<vendor>:<session>`. */
  id: string;
  /** herdr 의 agent 문자열(claude, agy, codex …). */
  vendor: string;
  /** herdr pane 이 있으면 그 id. 없으면 herdr 로 이동할 수 없다. */
  paneId?: string;
  workspaceId: string;
  workspaceLabel: string;
  workspaceNumber: number;
  tabId?: string;
  tabLabel?: string;
  paneLabel?: string;
  /** herdr 에 등록된 에이전트 이름(agent.start 로 띄웠거나 이름을 붙인 경우). */
  name?: string;
  title: string;
  status: AgentStatus;
  /**
   * 상태를 어디서 읽었는지 — herdr 가 알려준 값인지, 로그 시각으로 추정한 값인지,
   * herdr 는 working 이라 했지만 답을 기다리는 질문 카드(desk-look·desk-plan)를 찾아 올린 값인지,
   * herdr 는 쉰다고 했지만 월드가 보낸 첫 지시에 아직 첫 응답이 없어 일하는 중으로 둔 값인지.
   */
  statusSource: "herdr" | "log" | "card" | "dialog" | "prompt";
  /** 완료를 월드에서 이미 확인했다 — status 는 idle 로 내려가 있다. */
  seen?: boolean;
  /** 이 완료는 새 결과가 아니다 — 컴팩션(대화 요약)이 끝나 다시 나온, 아직 확인하지 않은 예전 완료다. 알리지 않는다. */
  compacted?: boolean;
  /**
   * 사람이 친 `/compact` 가 마지막으로 끝난 자리(로그 행의 위치). 바뀌면 "대화를 요약했습니다"를 알린다 — 컴팩션의 끝은
   * 완료로 알리지 않으므로(compacted), 기다리던 사람이 끝난 것을 알 길이 이것뿐이다. 일하는 도중의 자동 컴팩션은 싣지 않는다.
   */
  compaction?: string;
  /**
   * 로그의 가장 새 일이 컴팩션이다 — 그 뒤로 지시도 응답도 없었다. 상태 창이 "대화를 요약했습니다" 한 줄을 세운다.
   * 요약 본문은 길고 에이전트가 읽으라고 쓴 글이라 마지막 응답에 싣지 않는다(lastReply 는 요약 전의 응답 그대로다).
   * 원문은 활동 줄에서 펼쳐 본다.
   */
  summarized?: boolean;
  /** 아직 결과가 오지 않은 마지막 도구 호출. */
  pending?: PendingRequest;
  /**
   * 답을 기다리는 질문(Claude desk-look 질문 카드 또는 Antigravity `ask_question`)이 묻는 것.
   * card 는 그 질문의 식별자(표식 시각 또는 로그 위치)로, 답을 보낼 때 같은 질문인지 가린다.
   * 있으면 화면에서 골라 `/api/ask/answer` 로 답할 수 있다.
   */
  ask?: { card: number; questions: AskQuestion[] };
  /** 승인을 기다리는 플랜 파일이 마지막으로 고쳐진 시각(ms). 있으면 `/api/plan` 으로 그 글을 읽을 수 있다. */
  plan?: number;
  /** AGY 가 사람에게 읽으라고 남긴 글(아티팩트)이 고쳐진 시각(ms). 있으면 `/api/artifact` 로 그 글을 읽을 수 있다. */
  artifact?: number;
  /** 그 글은 승인을 바라지 않는 보고서다 — 읽기만 한다. 없으면 승인을 바란 글(구현 계획·제안서)이다. */
  artifactReport?: boolean;
  /** 그 글을 남긴 뒤로 지시가 갔다 — 승인을 바란 글이면 이미 답했고, 보고서면 지나간 글이다. */
  artifactAnswered?: boolean;
  /** 이 세션에서 desk-review 가 마지막으로 남긴 리뷰 보고의 시각(ms). 있으면 `/api/review` 로 그 보고를 읽을 수 있다. */
  review?: number;
  /** 그 보고를 두고 월드의 '고치게 하기'로 지시를 보냈다. */
  reviewSent?: boolean;
  /**
   * desk-look 이 터미널 옆 미리보기 패널에 띄운 마지막 마크다운 문서가 고쳐진 시각(ms)과 그 파일 이름.
   * 있으면 `/api/doc` 으로 그 글을 읽을 수 있다.
   */
  doc?: number;
  docName?: string;
  focused: boolean;
  cwd: string;
  /** 그 폴더의 저장소가 어느 호스트의 무엇인지 — 글 속의 MR·PR 이 이 저장소의 것인지 가린다. 저장소나 원격이 없으면 없다. */
  repo?: RepoRef;
  sessionId?: string;
  /** 이 하네스의 로그를 읽는 어댑터가 있는지. 없으면 herdr 가 알려 주는 제목과 상태가 전부다. */
  readable?: boolean;
  /** 트랜스크립트를 찾아 읽었는지. false 면 아래 필드는 대부분 비어 있다. */
  hasLog: boolean;
  model?: string;
  effort?: string;
  permissionMode?: string;
  /** Code Mode(실험 기능)로 뜬 Claude Code 세션이다 — 로그에서 읽는다. 캐릭터가 다른 얼굴을 한다. */
  codeMode?: boolean;
  /** Twin 모드(Antigravity 전용) — 보내는 지시 앞에 자동으로 `/twin ` 을 붙인다. 아이콘과 캐릭터가 두 겹으로 보인다. */
  twin?: boolean;
  /** Antigravity Orchestrator(2모델 계획·실행) 모드 여부. 로그에는 실제 페이즈 모델만 남아 대화 DB 나 모델 이름으로 판별한다. */
  orchestrator?: boolean;
  /** Orchestrator 모드에서 Planner(계획)·Executor(실행) 모델이 각각 응답한 횟수. */
  orchestratorCalls?: { planner: number; executor: number };
  harnessVersion?: string;
  branch?: string;
  /** 마지막 요청의 컨텍스트 크기(입력+캐시 토큰). */
  contextTokens?: number;
  contextWindow?: number;
  /** 지금 하고 있는(또는 마지막으로 한) 일. */
  activity?: Activity;
  /** 최근 활동, 오래된 것부터. */
  recent: Activity[];
  lastPrompt?: string;
  /** 사람이 친 마지막 내장 명령(`/clear` 등)이나 셸 명령(`!git pull`, Claude Code)과 그 행의 시각. 지시가 아니어서 lastPrompt 로는 닿았는지 알 수 없다. */
  lastCommand?: string;
  lastCommandAt?: string;
  /** 그 명령이 터미널에 찍은 결과(Claude Code). 명령 뒤로 지시도 응답도 없을 때만 있다 — 모델에게 가지 않는 명령의 유일한 답이다. */
  lastCommandOutput?: string;
  /** 일하는 중에 보내 줄에 선 것들(Claude Code). 아직 들어가지 않아 마지막 지시가 아니지만, 보낸 지시가 닿았다는 표시다. */
  queued?: string[];
  lastReply?: string;
  /** 마지막 응답이 스냅샷 상한(8,000자)에서 잘렸는지. true 면 `/api/reply-text` 로 전문을 받아 온다. */
  lastReplyTruncated?: boolean;
  /** 로그 파일이 마지막으로 바뀐 시각(ms). */
  logUpdatedAt?: number;
  /** 지금 상태로 바뀐 것을 서버가 처음 본 시각(ms). */
  statusSince: number;
  /** 최근에 로그가 움직인 서브에이전트 수. */
  subagents: number;
}

/** 하네스에서 고를 수 있는 모델 하나와 그 모델이 받는 사고 수준(effort). */
/** desk-review 의 리뷰 보고 한 항목. 정리(simplify)는 fixed·skipped, 리뷰(code-review)는 fixed·found·dismissed. */
export interface ReviewItem {
  stage: "simplify" | "review";
  status: "fixed" | "skipped" | "found" | "dismissed";
  /** 작업 폴더 안이면 그 기준의 경로, 밖이면 받은 그대로. */
  file: string;
  line: number;
  reason: string;
  /** 리뷰에서 찾은 결함(fixed·found)만: 어떻게 고쳤는지, 왜 남겼는지. */
  resolution?: string;
}

/**
 * 월드의 리뷰 창이 보내는 '고치게 하기' 지시의 첫 줄(web/review.ts 의 t() 문장, 한국어·영어). 서버는 로그에서 이 줄로
 * 시작하는 지시를 보면 그 보고에 답한 것으로 친다. 문장을 바꾸면 여기도 함께 바꾼다.
 */
export const REVIEW_FIX_PROMPT = /^(?:방금 리뷰 보고에서 아래 \d+건을 고쳐 줘\.|Fix these \d+ items from the review report you just gave\.)/;
/** 같은 지시를 로그의 바이트에서 찾을 때 쓰는 조각(풀기 전에 걸러 낸다). */
export const REVIEW_FIX_MARKS = ["방금 리뷰 보고에서 아래 ", "items from the review report you just gave."];

/** `/api/review` 의 답 — desk-review 의 review_report 입력을 화면이 그릴 모양으로 다듬은 것. */
export interface ReviewReport {
  summary: string;
  items: ReviewItem[];
  unverified?: string;
  next?: string;
  /** 보고를 남긴 시각(ms). AgentView.review 와 같다. */
  at: number;
}

export interface ModelChoice {
  /** 하네스에 넘기는 이름(Claude 는 별칭, Codex 는 slug, agy 는 수준을 뗀 모델 id). */
  id: string;
  label: string;
  /** 낮은 것부터. 비어 있으면 수준을 고를 수 없는 모델이다. */
  efforts: string[];
  /** 하네스가 알려 준 이 모델의 기본 수준. */
  defaultEffort?: string;
}

/**
 * 떠 있는 세션의 모델을 그 세션에만 바꿀 수 있는 하네스(server/models.ts 머리말).
 */
export const LIVE_MODEL_KINDS: readonly string[] = ["claude", "codex", "agy"];

export interface ModelCatalog {
  kind: string;
  models: ModelChoice[];
  /** 모델을 고르지 않았을 때 고를 수 있는 수준 — 목록의 모델들이 받는 것을 모두 모아 낮은 것부터. */
  efforts: string[];
  /** 떠 있는 세션의 모델을 그 세션에만 바꿀 수 있는지. 아니면 띄울 때만 고른다(agy 는 바꾸면 기본값까지 바뀐다). */
  live: boolean;
}

export interface WorkspaceView {
  id: string;
  label: string;
  number: number;
  topic?: string;
  repo?: string;
  focused: boolean;
  /** herdr 에 실제로 있는 스페이스인지. false 면 로그만으로 묶은 자리라 조작할 수 없다. */
  managed: boolean;
  /**
   * git 저장소 안에 열린 스페이스면 그 체크아웃. herdr 가 본체(linked: false)에도 붙인다.
   * repoKey 가 같은 스페이스들은 한 저장소다 — 월드는 이것들을 한 집터의 본채와 별채로 묶는다.
   */
  worktree?: { path?: string; linked: boolean; repoKey?: string; repoRoot?: string };
  /**
   * herdr 가 저장소 정보를 붙이지 않았어도 그 스페이스의 폴더가 git 저장소 안인지. herdr 는 워크트리와 엮인 적 없는
   * 스페이스에는 worktree 를 싣지 않는다 — 그래도 거기서 워크트리를 열 수 있으므로 '워크트리 추가'를 보일지 이것으로 가른다.
   */
  inRepo?: boolean;
}

export interface TabView {
  id: string;
  workspaceId: string;
  label: string;
  number: number;
}

/** herdr 의 pane 하나. 에이전트가 들어 있으면 agentId 가 그 AgentView 의 id 다. */
export interface PaneView {
  id: string;
  workspaceId: string;
  tabId: string;
  label?: string;
  /** 터미널 제목(셸이면 보통 `user@host:cwd`). */
  title: string;
  cwd: string;
  agentId?: string;
  cols?: number;
  rows?: number;
}

/** 한도 창 하나(5시간, 7일 …)에서 쓴 만큼. */
export interface UsageWindow {
  /** 창의 길이(분). 하네스가 알려 주지 않으면 없다. */
  minutes?: number;
  /** 한 하네스 안에서 한도가 따로 도는 묶음(Antigravity 의 gemini·3p). */
  group?: string;
  /** 쓴 비율, 0–100 의 정수. */
  usedPct: number;
  /** 창이 초기화되는 시각(ms). 모르면 없다. */
  resetsAt?: number;
  /** 읽은 뒤에 초기화 시각이 지나 0 으로 돌아간 창. */
  reset?: boolean;
}

/** 하네스 하나의 요금제와 한도 사용량. 계정을 가리키는 것(메일·id)은 싣지 않는다. */
export interface UsageView {
  /** AgentView.vendor 와 같은 이름(claude, codex, agy, sakana). */
  vendor: string;
  /** 하네스가 부르는 요금제 이름 그대로. */
  plan?: string;
  windows: UsageWindow[];
  /** 종량제(PAYG) 남은 크레딧(USD). 정액 창 없이 종량제만 쓰는 하네스도 표시한다. */
  creditUsd?: number;
  /** 방금 읽은 값이 아니면 그 값이 적힌 시각(ms). */
  asOf?: number;
}

/** 프로젝트에 연결된 로컬 저장소(또는 작업 폴더) 하나. */
export interface ProjectRepo {
  /** 정규화된 절대 경로. */
  path: string;
  /** 표시용 별칭(예: backend, frontend). 비어 있으면 폴더 이름을 쓴다. */
  label?: string;
  /** 새 워크트리를 열 때 기본으로 쓸 기준 브랜치(선택). */
  defaultBase?: string;
}

/** 프로젝트에 편입·추가된 워커 세션 하나. */
export interface ProjectMember {
  /** 소속 에이전트의 paneId(또는 로그 전용 에이전트 id). */
  paneId: string;
  /** 역할 라벨(예: "백엔드 API", "프론트 UI", "리뷰어"). */
  role?: string;
  /** 프로젝트에 편입된 시각(ms). */
  joinedAt: number;
  /** 프로젝트 맥락(지침·메모리)을 마지막으로 주입한 시각(ms). */
  briefedAt?: number;
}

/**
 * 스냅샷에 싣는 프로젝트 경량 요약.
 * INSTRUCTIONS.md·MEMORY.md 본문은 스냅샷에 싣지 않고(/api/projects/detail 로 열 때만 읽는다)
 * 수정 시각만 실어 유휴 틱과 모바일 배터리에 부담을 주지 않는다.
 */
export interface ProjectSummary {
  id: string;
  name: string;
  description?: string;
  repos: ProjectRepo[];
  /** 이 프로젝트의 코디네이터로 지정된 paneId. */
  coordinatorPaneId?: string;
  /** 소속 워커 목록(편입·추가된 세션). */
  members: ProjectMember[];
  /** 워커가 done·blocked 로 바뀔 때 코디네이터에게 자동 보고할지. */
  autoReport: boolean;
  /**
   * autoReport 가 켜져 있고 코디네이터가 온라인·비차단 상태일 때 소속 워커의 일반 완료(done) Web Push 를 억제해
   * 모바일·워치 깨어남과 배터리 소모를 줄일지(기본 true). blocked(질문·승인)와 코디네이터 알림은 항상 전송된다.
   */
  quietWorkerPush?: boolean;
  /** INSTRUCTIONS.md 마지막 수정 시각(ms). */
  instructionsUpdatedAt?: number;
  /** MEMORY.md 마지막 수정 시각(ms). */
  memoryUpdatedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface WorldSnapshot {
  at: number;
  /** herdr 소켓에 닿았는지. false 면 로그만으로 만든 스냅샷이다. */
  herdr: boolean;
  /** 닿지 못한 까닭. 화면마다 고른 말이 다를 수 있어 두 말로 싣는다. */
  herdrError?: { ko: string; en: string };
  /** 이 서버가 붙은 herdr 세션의 이름. 기본 세션이면 비어 있다 — 세션을 여럿 쓸 때 어느 화면인지 가리는 데 쓴다. */
  session?: string;
  /** 조작(지시·키 입력·만들기·닫기)을 받는 서버인지. AGENT_WORLD_READONLY=1 이면 false. */
  control: boolean;
  workspaces: WorkspaceView[];
  tabs: TabView[];
  panes: PaneView[];
  agents: AgentView[];
  /** herdr 에 등록되어 점유 중인 에이전트 이름(에이전트가 꺼진 pane 에 남은 이름 포함). 새 주민 기본 이름을 고를 때 피한다. */
  reservedNames?: string[];
  /** 하네스별 사용량. 남긴 것이 없는 하네스는 빠진다. */
  usage: UsageView[];
  /** 로컬 멀티저장소·멀티하네스 프로젝트 목록. 프로젝트가 없으면 생략한다. */
  projects?: ProjectSummary[];
}

/**
 * 직전 스냅샷과 달라진 부분. 화면은 전체 스냅샷을 한 번 받은 뒤로는 이것만 받아 덧입힌다.
 * agents 는 바뀌었거나 새로 생긴 것만 담고, order 가 전체의 차례와 남아 있는 것을 정한다.
 * 그 밖의 항목(workspaces, tabs, panes …)은 달라졌을 때만 들어 있다.
 */
export interface SnapshotPatch extends Partial<Omit<WorldSnapshot, "agents" | "at">> {
  at: number;
  order: string[];
  agents: AgentView[];
}

// ── 전체 보기(여러 PC 의 월드를 한 화면에) ─────────────────────────────

/** 전체 보기가 그리는 상태. 모르는 상태(unknown)는 대기로 친다. */
export type DigestStatus = "working" | "blocked" | "done" | "idle";

export interface DigestHouse {
  /** 스페이스 id. 본채가 닫힌 저장소 집터의 빈 본채는 집터의 열쇠다. */
  id: string;
  /** 스페이스 번호. 빈 본채는 0. */
  n: number;
  label: string;
  /** 본채(또는 홀로 선 집)인지. 아니면 워크트리 별채다. */
  main: boolean;
}

/** 월드 하나에서 전체 보기가 그리는 것만 추린 것. 활동·제목·터미널은 싣지 않는다. */
export interface WorldDigest {
  /** 그 월드의 출처(`https://host:4780`). 중계 서버 자신의 월드는 "local". */
  id: string;
  name: string;
  /** 들어갈 주소. */
  url: string;
  /** open: 내용을 싣는다. locked: 이 화면이 맞는 열쇠를 주지 않았다 — 내용이 없다. down: 닿지 않는다. wait: 붙는 중. */
  state: "open" | "locked" | "down" | "wait";
  /** 집터들. 한 집터의 집은 왼쪽에서 오른쪽 차례다. */
  lots: Array<{ key: string; houses: DigestHouse[] }>;
  agents: Array<{ id: string; ws: string; v: string; s: DigestStatus }>;
}

/** 전체 보기로 가는 변화 하나. 배치나 주민이 바뀌면 월드를 통째로, 상태만 바뀌면 그것만. */
export type AllOp = { t: "world"; w: WorldDigest } | { t: "s"; w: string; a: string; s: DigestStatus };
