// 조작 엔드포인트: 지시·키 입력, 터미널 미러, 스페이스·탭·pane·에이전트 만들기와 닫기.
//
// 여기서부터 이 서버는 "보는 창"이 아니라 터미널에 글자를 넣을 수 있는 통로다. 그래서
//   - 바꾸는 요청은 전부 POST 이고 Origin 이 같은 호스트일 때만 받는다(index.ts 의 guarded),
//   - 대상 id 는 지금 herdr 에 실제로 있는 것만 통과시키고,
//   - 만들 때는 초점을 옮기지 않으며, 묶음 닫기·강제 삭제·저장소 신뢰는 요청이 명시했을 때만 싣는다.
// AGENT_WORLD_READONLY=1 이면 바꾸는 요청을 모두 거절한다.
import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import {
  HerdrError,
  herdrAgentKinds,
  herdrClose,
  herdrCreateTab,
  herdrCreateWorkspace,
  herdrCreateWorktree,
  herdrInput,
  herdrPrompt,
  herdrRaw,
  herdrRename,
  herdrScreen,
  herdrSnapshot,
  herdrSplit,
  herdrStartAgent,
  herdrTerm,
  herdrTermRaw,
  type HerdrPane,
  type HerdrSnapshot,
  type Kind,
} from "./herdr.ts";
import { isLargeText } from "../shared/paste.ts";
import { parseLeadingSlash, splitLargeSlashPrompt } from "../shared/slash.ts";
import type { AgentView, WorldSnapshot } from "../shared/types.ts";
import { agy } from "./adapters/agy.ts";
import { codex } from "./adapters/codex.ts";
import { agyLinesBelow, agyToBottom } from "./agyscroll.ts";
import { fitAnswers, readAnswer } from "./ask.ts";
import { AnswerError } from "./asking.ts";
import { claudeComposerState, composerDraft, squash, type ClaudeComposerState } from "./composer.ts";
import { MAX_FILE_BYTES, MAX_FILES, MAX_IMAGE_BYTES, filePath, isImage, saveFile } from "./files.ts";
import { agySwitchDone } from "./agymodel.ts";
import { ModelError, agyPresetLabel, codeModeFlags, modelCatalog, startFlags, switchModel } from "./models.ts";
import { clearSkippedCells } from "./termgap.ts";
import { readTermImage } from "./termimage.ts";
import { termTheme } from "./termtheme.ts";
import { parseKeepaliveMs, shouldSendKeepalive } from "./keepalive.ts";
import { askNotice } from "./push.ts";
import type { ControlBridge } from "./projects.ts";
import { L, asText, langOf, say, type Text } from "./text.ts";
import type { World } from "./world.ts";
import { trustPromptDetail } from "./world-terminal.ts";
import { appendRecord, deviceOf } from "./record.ts";
import { termAsked } from "./slowterm.ts";

// herdr 는 화면을 밀어 주지 않아(읽기 요청에만 답한다) 주기적으로 읽어야 한다. 늘 빠르게 읽으면 herdr 에 짐이 되고
// 늘 느리게 읽으면 친 글자가 한참 뒤에 보이므로, 화면이 움직이는 동안과 입력 직후에만 촘촘히 읽는다.
/** 조용한 화면을 읽는 간격. */
const TERM_POLL_MS = 400;
/** 전체 화면이 바뀌고 있는 동안의 간격과, 마지막으로 바뀐 뒤 그 간격을 지키는 시간. 미리보기는 해당 없다. */
const TERM_LIVE_MS = 60;
const TERM_LIVE_FOR_MS = 2000;
/** 휴대폰에서 전체 화면이 바뀌고 있는 동안의 간격. 쉬지 않고 도는 표시(agy 의 진행 표시는 초당 10번 바뀐다)를 60ms 로 따라가면
    화면을 여는 내내 초당 10번 넘게 받고 그리느라 무선과 GPU 가 쉬지 못한다. 친 글자는 TERM_ECHO_MS 가 따로 챙긴다. */
const TERM_CALM_LIVE_MS = 250;
/** 입력·휠 직후의 간격과 그 시간 — 60Hz(16ms)로 첫 화면 변화를 포착하고 최소 유예 뒤 변화가 잡히면 TERM_LIVE_MS 로 감속한다. */
const TERM_ECHO_MS = 16;
const TERM_ECHO_MIN_MS = 100;
const TERM_ECHO_FOR_MS = 600;
/** control API 의 herdrSnapshot() 짧은 캐시 유지 시간. */
const SNAP_CACHE_TTL_MS = 1_500;
const TERM_BACK_POLL_MS = 1500;
const TERM_BACK_ECHO_MS = 150;
/** 이만큼 보낸 것이 없으면 연결이 살아 있다는 표시를 보낸다. */
const TERM_KEEPALIVE_MS = 12_000;
const ENCODER = new TextEncoder();
const KEEPALIVE = ENCODER.encode(": keepalive\n\n");
function sseFrame(event: string, data: unknown): Uint8Array {
  return ENCODER.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}
const RESUMED_FRAME = sseFrame("resumed", {});
/** 완료 알림 답장 기록의 상한 — 오래된 pane 기록이 끝없이 쌓이지 않게. */
const MAX_REPLIED = 500;
/** 답을 기억해 두는 요청의 수. 다시 오는 것은 몇 분 안이다. */
const MAX_ONCE = 100;
/** 화면을 읽고 있는 pane 은 이 시간 안에 herdr 가 "있다"고 답한 것이다 — 키 입력마다 다시 묻지 않는다. */
const WATCH_FRESH_MS = 1500;
/** 키 입력이 이어지는 동안에는 월드 스냅샷을 다시 만들지 않고, 멎은 뒤에 한 번 만든다. */
const KEYS_REFRESH_MS = 300;
const MAX_BACK_LINES = 2000;
/** 마우스 좌표(1-based 칸)의 상한 — SGR 마우스는 더 큰 값도 받지만 이보다 큰 터미널은 없다. */
const MAX_CELL = 9999;
const MAX_TEXT = 200_000;
/** 완료 알림에 쓴 답장의 길이. */
const MAX_REPLY = 4000;
const AGENT_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
const KINDS = new Set<Kind>(["workspace", "tab", "pane", "agent"]);
/** 붙여넣은 경로를 하네스가 이미지로 바꿔 달 때까지 기다려 주는 시간. */
const IMAGE_ATTACH_MS = 6000;
const IMAGE_MARK = /\[Image #\d+\]/g;
/** 지시가 입력창에 나타나고 제출되기까지 기다리는 시간. 막 뜬 Claude 는 시작 10초 안팎에야 입력창을 채우기도 한다. */
const SUBMIT_CHECK_MS = 20_000;
const SUBMIT_POLL_MS = 100;
/**
 * 갓 띄운 에이전트에 첫 지시를 넣을 때, herdr 가 기동 중(launch_pending)이라 거절하는 동안 다시 해 보는 상한과 간격.
 * MCP 서버 여럿이 동시에 뜨는 agy 도 충분히 준비될 수 있도록 20초까지 기다린다.
 */
const BOOT_PROMPT_MS = 20_000;
const BOOT_RETRY_MS = 250;
const BOOT_RETRY_MAX_MS = 1_000;
/** 삭제된 디렉터리 inode 를 물고 있는 기존 워크트리 pane 의 cwd 를 새 경로로 복구할 때 기다리는 상한(ms). */
const CWD_RECOVER_MS = 2_000;
/** 플랜 승인 키를 보낸 뒤 카드가 내려가기를(desk-plan 이 표식 파일을 지우기를) 기다리는 시간. */
const PLAN_APPROVE_MS = 3_000;

/**
 * Twin 모드(Antigravity 전용)의 지시 앞에 `/twin ` 을 붙인다.
 * 이미 슬래시 커맨드(`/twin`, `/compact`, `/plan` …)나 셸 명령(`!…`)으로 시작하거나 빈 문자열이면 건드리지 않는다.
 */
export function withTwinPrefix(prompt: string): string {
  if (!prompt.trim() || /^\s*[/!]/.test(prompt)) return prompt;
  return `/twin ${prompt}`;
}

/**
 * Claude Code 입력창은 맨 앞 `!` 를 셸 명령 실행 모드로 해석한다.
 * - 모든 경로에서 선두(앞 공백 제외)의 GitLab MR 번호(`!1398` 등)는 `MR !1398` 로 바꿔 오실행을 막는다.
 * - 코디네이터·프로젝트 같은 자연어 전용 경로(`allowShell: false`)에서는 그 밖의 선두 `!` 도 `\!` 로 안전화한다.
 * - 웹 UI 등 사람이 직접 셸 명령을 치는 경로(`allowShell: true`)에서는 `!git pull` 같은 일반 셸 명령을 유지한다.
 */
export function sanitizeClaudePrompt(prompt: string, opts?: { allowShell?: boolean }): string {
  if (/^\s*!\d+/.test(prompt)) return prompt.replace(/^\s*(!\d+)/, "MR $1");
  if (opts?.allowShell === false && /^\s*!/.test(prompt)) return prompt.replace(/^\s*!/, "\\!");
  return prompt;
}

/** 전송 전 Claude 입력창에 초안이나 셸 모드가 남아 있어 붙여넣기를 막아야 하는지 판별한다. */
function composerHasDraftBeforeSend(state: ClaudeComposerState, allowLeadingImages: boolean): boolean {
  if (state.shellMode || state.overflow) return true;
  if (state.empty) return false;
  if (!allowLeadingImages) return state.hasDraft;
  const body = squash(state.text).replace(/^❯/, "").replace(/^(\[Image#\d+\])+/, "");
  return body !== "";
}

/** POSIX 셸 한 단어 인용. 안전한 문자만 있으면 그대로 두고, 나머지는 작은따옴표로 감싼다. */
export function shellQuote(arg: string): string {
  if (arg.length > 0 && /^[a-zA-Z0-9_./:=,@+-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

/** 사용 중인 이름 집합을 피해 에이전트 이름을 고른다. preferred 가 겹치지 않으면 그대로 쓴다. */
export function pickFreeAgentName(kind: string, used: ReadonlySet<string>, preferred?: string): string {
  if (preferred && !used.has(preferred)) return preferred;
  const base = (kind.replace(/[^a-z0-9_-]/g, "") || "agent").slice(0, 24);
  for (let i = 1; ; i += 1) {
    const candidate = `${base}-${i}`;
    if (!used.has(candidate)) return candidate;
  }
}

/** 아직 기동 중이라 받지 않은 것인지. herdr 가 글을 넣기 전에 거절한 것이라 다시 보내도 두 번 들어가지 않는다. */
function isBootingError(e: unknown): boolean {
  return e instanceof HerdrError && (e.code === "agent_not_ready" || /not an active named agent/i.test(e.message));
}

function isAgentNameUsedError(e: unknown): boolean {
  if (!(e instanceof HerdrError)) return false;
  return e.code === "agent_name_in_use" || e.code === "agent_name_already_used" || /agent name .+ is already used/i.test(e.message);
}

/** herdr 매니페스트에 아직 없어도 로컬 바이너리가 있으면 셸 폴백으로 띄울 수 있는 하네스. */
const SHELL_FALLBACK_KINDS = new Set(["sakana"]);
/** 방금 연 셸 pane 의 프롬프트가 화면에 나타나길 기다리는 상한. */
const SHELL_BOOT_MS = 2_000;
/** 셸 폴백 에이전트에 지시를 넣은 뒤 Enter 를 누르기 전 짧은 여유(bracketed paste 끝 처리). */
const SHELL_SUBMIT_DELAY_MS = 80;
/** 플랜 카드가 내려간 뒤 고칠 점이 세션 로그에 실리기를 기다리는 시간. */
const REVISE_LANDED_MS = 3_000;
/** 플랜 카드의 고칠 점 — 줄 댓글을 원문과 함께 싣는다. 파이프 한 번에 들어가야 한다(asking.ts MAX_ANSWER_BYTES). */
const MAX_REVISE = 16_000;
/** 멈춤 키(Esc)를 보낸 뒤 herdr 가 일하는 중을 벗어나기를 기다리는 시간. 세 하네스 모두 1초 안에 완료로 내려왔다. */
const STOP_SETTLE_MS = 1_500;
/** Claude 의 백그라운드 에이전트를 끄고 기다리는 시간. 끈 소식에 답하는 짧은 턴이 이어질 수 있어 조금 넉넉히 둔다. */
const STOP_AGENTS_MS = 5_000;
/**
 * Claude 의 "백그라운드 에이전트 모두 멈추기"(chat:killAgents). 한 번 누르면 "한 번 더 누르면 멈춘다"는 안내만 뜨고 두 번째에
 * 멈춘다. 돌던 에이전트가 없으면 "No background agents running" 안내만 뜨고 입력창의 글은 그대로다(2.1.328 실측).
 */
const KILL_AGENTS = ["ctrl+x", "ctrl+k", "ctrl+x", "ctrl+k"];
/** Enter 를 누른 뒤 보낸 글이 이만큼 입력창에 남아 있으면 그 Enter 는 버려진 것이다. */
const SUBMIT_STUCK_MS = 1000;
const SUBMIT_PRESSES = 3;
/** 입력창에서 보낸 글을 알아볼 때 견주는 첫 줄의 길이(공백을 뺀 글자 수). */
const SUBMIT_MARK_CHARS = 12;
const PAGE_DOWN = "\x1b[6~";
const CTRL_END = "\x1b[1;5F";
/** 화면이 넘겼다고 알려 오는 쪽 수의 상한. */
const MAX_PAGES = 200;
/** Claude Code 는 긴 붙여넣기를 입력창에 이 표시로 접어 둔다. */
const PASTED_MARK = /\[Pasted text #\d+/;
/**
 * Claude Code 는 여러 줄이거나 긴(약 800자 이상) 단일 붙여넣기를 `[Pasted text #N]`(`<pasted_content>`) 으로
 * 접어 버리며, 접힌 블록 맨 앞의 `/스킬` 은 사용자 슬래시 명령으로 해석하지 않는다(2.1.348 실측).
 * 이 길이 이상이거나 줄바꿈이 있는 슬래시 프롬프트는 `/스킬 ` 토큰과 나머지 인자를 두 번에 나눠 넣는다.
 */
const CLAUDE_SLASH_SPLIT_CHARS = 200;

type Handler = (req: Request) => Response | Promise<Response>;
type Body = Record<string, unknown>;

export interface ControlDeps {
  world: World;
  readonly: boolean;
  guarded(handler: Handler): Handler;
  json(body: unknown, status?: number): Response;
  /** 바꾼 결과가 곧바로 화면에 보이도록 스냅샷을 새로 만들어 내보낸다. */
  refresh(): void;
  /** 지금 다시 읽은 스냅샷. 읽지 못했으면 undefined. */
  fresh(): Promise<WorldSnapshot | undefined>;
  /** 완료 알림의 표(push.ts)를 받은 뒤로 그 에이전트가 쉬고 있었는지. */
  stillDone(agent: AgentView, ticket: string): boolean;
  /** 터미널 폴러가 최근 읽어 둔 ANSI 제거 화면을 외부(World)에서 조회할 수 있도록 리더를 등록한다. */
  registerScreenReader?(reader: (paneId: string) => string | undefined): void;
  /** 프로젝트 코디네이터·자동 보고가 같은 지시·중단·스폰 안전 경로를 재사용하도록 브리지를 등록한다. */
  registerBridge?(bridge: ControlBridge): void;
  /** herdr 가 닫기를 받아들인 뒤, 그 닫기로 사라진 pane 들을 알린다(마을 명단 정리). */
  panesClosed?(paneIds: string[]): Promise<unknown>;
  /** 갓 띄운 에이전트의 첫 지시를 다시 해 보는 상한(ms). 시험에서만 줄인다. */
  bootPromptMs?: number;
}

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

function stripAnsi(s: string): string {
  return s.includes("\x1b") ? s.replace(ANSI_RE, "") : s;
}

class Reject extends Error {
  readonly text: Text;

  constructor(
    message: Text | string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(say(message));
    this.text = asText(message);
  }
}

function reject(message: Text, status: number): never {
  throw new Reject(message, status);
}

const READONLY_TEXT = L("보기 전용으로 띄운 서버입니다(AGENT_WORLD_READONLY=1).", "This server is read-only (AGENT_WORLD_READONLY=1).");
const NOT_JSON = L("요청 본문이 JSON 이 아닙니다.", "The request body is not JSON.");
const NO_PANE = L("그 pane 은 지금 herdr 에 없습니다.", "That pane no longer exists in herdr.");

function text(body: Body, key: string, max = 400): string {
  const v = body[key];
  if (v === undefined || v === null) return "";
  if (typeof v !== "string") throw new Reject(L(`${key} 는 문자열이어야 합니다.`, `${key} must be a string.`), 400);
  if (v.length > max) throw new Reject(L(`${key} 가 너무 깁니다.`, `${key} is too long.`), 400);
  return v;
}

function expandHome(path: string): string {
  if (path === "~") return homedir();
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

async function directory(path: string): Promise<string> {
  const full = resolve(expandHome(path.trim()));
  if (!path.trim()) throw new Reject(L("폴더를 정해 주세요.", "Choose a folder."), 400);
  try {
    if (!(await stat(full)).isDirectory()) throw new Error();
  } catch {
    throw new Reject(L(`폴더가 없습니다: ${full}`, `No such folder: ${full}`), 400);
  }
  return full;
}

/** 브랜치나 기준 커밋의 이름. `-` 로 시작하면 git 이 선택지로 읽을 수 있어 받지 않는다. */
function gitName(raw: string): string | undefined {
  const name = raw.trim();
  if (name.startsWith("-")) throw new Reject(L(`브랜치 이름은 - 로 시작할 수 없습니다: ${name}`, `A branch name cannot start with -: ${name}`), 400);
  return name || undefined;
}

async function isDir(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** 터미널 화면 직전 스냅샷과 현재 스냅샷의 최소 전송 차이. */
export type ScreenDiff =
  | { kind: "same" }
  | { kind: "lines"; set: Array<[number, string]> }
  | { kind: "shift"; drop: number; keep: number; tail: string[] }
  | { kind: "screen" };

/**
 * 직전 화면 줄 배열(`prev`)과 새 화면 줄 배열(`screen`)의 차이를 계산한다.
 * - 줄 수가 같고 변경이 절반 이하이면 줄 단위(`lines`), 0건이면 `same` 을 돌려준다.
 * - 줄이 늘거나 위로 스크롤·롤링된 경우 공통 구간을 재사용하는 `shift` 를 찾는다.
 * - 불변식: `shift` 반환 시 `prev.slice(drop, drop + keep).concat(tail)` 은 항상 `screen` 과 100% 같다.
 */
export function diffScreen(prev: readonly string[], screen: readonly string[]): ScreenDiff {
  if (prev.length === screen.length) {
    const set: Array<[number, string]> = [];
    for (let i = 0; i < screen.length; i += 1) {
      if (screen[i] !== prev[i]) set.push([i, screen[i]!]);
    }
    if (set.length === 0) return { kind: "same" };
    if (set.length <= screen.length / 2) return { kind: "lines", set };
  }
  if (prev.length === 0 || screen.length === 0) return { kind: "screen" };

  // Case A (drop = 0): 앞부분 공통 접두 길이를 계산한다(스크롤백 append·하단 변경).
  const minLen = Math.min(prev.length, screen.length);
  let bestDrop = 0;
  let bestKeep = 0;
  while (bestKeep < minLen && prev[bestKeep] === screen[bestKeep]) bestKeep += 1;

  // Case B (drop > 0): 위로 스크롤·2000줄 롤링 감지를 위해 첫 비공백 앵커로 최대 20개 후보만 검사한다(최악 O(N)).
  const anchorLimit = Math.min(8, screen.length - 1);
  let anchor = -1;
  for (let i = 0; i <= anchorLimit; i += 1) {
    if (screen[i]!.trim().length > 0) {
      anchor = i;
      break;
    }
  }
  if (anchor >= 0) {
    const anchorLine = screen[anchor]!;
    const maxJ = Math.min(prev.length - 1, anchor + 200);
    let checked = 0;
    for (let j = anchor + 1; j <= maxJ; j += 1) {
      if (prev[j] !== anchorLine) continue;
      checked += 1;
      const drop = j - anchor;
      const maxK = Math.min(prev.length - drop, screen.length);
      let k = 0;
      while (k < maxK && prev[drop + k] === screen[k]) k += 1;
      if (k > bestKeep) {
        bestDrop = drop;
        bestKeep = k;
      }
      if (checked >= 20) break;
    }
  }

  const minKeep = Math.max(4, Math.floor(screen.length * 0.4));
  if (bestKeep >= minKeep && screen.length - bestKeep <= screen.length * 0.5) {
    return { kind: "shift", drop: bestDrop, keep: bestKeep, tail: screen.slice(bestKeep) };
  }
  return { kind: "screen" };
}

/** pane 의 화면을 읽고 있는 흐름 하나. */
interface Watcher {
  /** 방금 입력이 들어갔다 — 기다리지 말고 지금 다시 읽는다. */
  poke(): void;
  /** 화면이 곧 바뀔 것이다 — 바뀌는 동안의 간격으로 당긴다(친 글자만큼 서두르지는 않는다). */
  wake(): void;
  /** 마지막으로 읽기에 성공한 시각. */
  okAt: number;
}

/** `/api/term` SSE 구독 연결 하나. */
interface TermClient {
  live: boolean;
  liveMs: number;
  keepaliveMs: number;
  last: string[] | undefined;
  sentAt: number;
  stalled: boolean;
  closed: boolean;
  send(event: string, data: unknown): boolean;
  sendRaw(bytes: Uint8Array, now?: number): boolean;
  keepalive(now: number): boolean;
  gone(error: string, bytes?: Uint8Array): void;
}

/**
 * 동일 `(paneId, back)` 구독자들이 공유하는 터미널 폴러(fan-out).
 * 여러 탭·창이 같은 pane 화면을 보더라도 herdr IPC 는 한 번만 수행하고,
 * 구독자 중 가장 빠른 폴링 요구(pokedAt·live·liveMs)에 맞춰 결과를 전파한다.
 */
class TermPoller implements Watcher {
  readonly clients = new Set<TermClient>();
  okAt = 0;
  private lastUncleanedRaw: string | undefined;
  lastRaw: string | undefined;
  lastScreen: string[] | undefined;
  private lastPlain: string | undefined;
  stalledError: string | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private nextAt = 0;
  private lastStartAt = 0;
  private lastDoneAt = 0;
  private reading = false;
  /** 읽는 도중에 입력이 들어갔다 — 그 읽기는 입력 전의 화면일 수 있으니 끝나자마자 다시 읽는다. */
  private stale = false;
  private changedAt = 0;
  private pokedAt = 0;

  constructor(
    readonly key: string,
    readonly paneId: string,
    readonly back: number,
    private readonly onDispose: (poller: TermPoller) => void,
  ) {}

  add(client: TermClient): void {
    const first = this.clients.size === 0;
    this.clients.add(client);
    if (first) {
      void this.loop();
      return;
    }
    // 이미 받아 둔 최신 화면이 있으면 새 구독자에게 즉시 보내 체감 지연을 없앤다.
    if (this.lastRaw !== undefined && this.lastScreen !== undefined) {
      if (!client.send("screen", { text: this.lastRaw })) return;
      client.last = this.lastScreen;
    }
    if (this.stalledError !== undefined) {
      client.stalled = true;
      if (!client.send("stalled", { error: this.stalledError })) return;
    }
    if (!client.closed) this.reschedule();
  }

  remove(client: TermClient): void {
    this.clients.delete(client);
    if (this.clients.size === 0) this.dispose();
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.onDispose(this);
  }

  /** 마지막으로 읽은 화면에서 ANSI 제어 코드를 걷어 낸 평문(lazy 캐시). */
  plainScreen(): string | undefined {
    if (this.lastRaw === undefined) return undefined;
    return (this.lastPlain ??= stripAnsi(this.lastRaw));
  }

  poke(): void {
    this.pokedAt = Date.now();
    if (this.reading) this.stale = true;
    else void this.loop();
  }

  /**
   * 화면이 곧 바뀔 것이다(마우스 올리기) — 바뀌는 동안의 간격(TERM_LIVE_MS)으로 당긴다. poke 의 16ms 는 친 글자를 곧바로
   * 보이게 하려는 것이라, 포인터가 움직이는 내내 그 간격으로 읽으면 herdr 를 쉬지 않고 두드린다.
   */
  wake(): void {
    this.changedAt = Date.now();
    this.reschedule();
  }

  private wait(now = Date.now()): number {
    if (this.back > 0) return now - this.pokedAt < TERM_ECHO_FOR_MS ? TERM_BACK_ECHO_MS : TERM_BACK_POLL_MS;
    if (now - this.pokedAt < TERM_ECHO_FOR_MS) return TERM_ECHO_MS;
    if (now - this.changedAt < TERM_LIVE_FOR_MS) {
      let min = TERM_POLL_MS;
      for (const c of this.clients) if (c.live && c.liveMs < min) min = c.liveMs;
      return min;
    }
    return TERM_POLL_MS;
  }

  private schedule(): void {
    if (this.clients.size === 0) return;
    const now = Date.now();
    const delay = this.wait(now);
    // fixed-rate: herdrTerm 소요 시간만큼 다음 주기가 뒤로 밀려 60Hz 박자와 어긋나지 않게 시작 시각 기준으로 맞춘다.
    const elapsed = this.lastStartAt > 0 ? Math.max(0, now - this.lastStartAt) : 0;
    const wait = Math.max(1, delay - elapsed);
    this.nextAt = now + wait;
    this.timer = setTimeout(() => void this.loop(), wait);
  }

  private reschedule(): void {
    if (this.reading || this.timer === undefined || this.clients.size === 0) return;
    const now = Date.now();
    const desiredAt = this.lastDoneAt + this.wait(now);
    if (desiredAt < this.nextAt) {
      clearTimeout(this.timer);
      this.nextAt = desiredAt;
      this.timer = setTimeout(() => void this.loop(), Math.max(0, desiredAt - now));
    }
  }

  private deliverCustom(client: TermClient, screenBytes: () => Uint8Array, screen: string[], now: number): void {
    const prev = client.last;
    if (!prev) {
      if (client.sendRaw(screenBytes(), now)) client.last = screen;
      return;
    }
    const diff = diffScreen(prev, screen);
    if (diff.kind === "screen") {
      if (!client.sendRaw(screenBytes(), now)) return;
    } else if (diff.kind === "lines") {
      if (!client.sendRaw(sseFrame("lines", { set: diff.set }), now)) return;
    } else if (diff.kind === "shift") {
      if (!client.sendRaw(sseFrame("shift", { drop: diff.drop, keep: diff.keep, tail: diff.tail }), now)) return;
    } else if (shouldSendKeepalive(client.sentAt, now, client.keepaliveMs)) {
      if (!client.keepalive(now)) return;
    }
    client.last = screen;
  }

  private deliverUnchanged(rawText: string, screen: string[], now: number): void {
    let encodedScreen: Uint8Array | undefined;
    const getScreenBytes = (): Uint8Array => (encodedScreen ??= sseFrame("screen", { text: rawText }));
    for (const client of [...this.clients]) {
      if (client.closed) continue;
      if (client.stalled) {
        client.stalled = false;
        if (!client.sendRaw(RESUMED_FRAME, now)) continue;
      }
      if (client.last === screen) {
        if (shouldSendKeepalive(client.sentAt, now, client.keepaliveMs)) client.keepalive(now);
      } else {
        this.deliverCustom(client, getScreenBytes, screen, now);
      }
    }
  }

  private async loop(): Promise<void> {
    if (this.clients.size === 0 || this.reading) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.reading = true;
    this.lastStartAt = Date.now();
    try {
      const uncleaned = this.back > 0 ? await herdrTermRaw(this.paneId, "recent", this.back) : await herdrTermRaw(this.paneId, "visible");
      if (this.clients.size === 0) return;
      const now = Date.now();
      this.okAt = now;
      this.stalledError = undefined;

      // 가공 전 herdr 원문이 직전과 같으면 clearSkippedCells·split·diff 를 통째로 생략한다.
      if (this.lastUncleanedRaw !== undefined && uncleaned === this.lastUncleanedRaw && this.lastRaw !== undefined && this.lastScreen !== undefined) {
        this.deliverUnchanged(this.lastRaw, this.lastScreen, now);
      } else {
        const rawText = clearSkippedCells(uncleaned);
        this.lastUncleanedRaw = uncleaned;
        if (this.lastRaw !== undefined && rawText === this.lastRaw && this.lastScreen !== undefined) {
          this.deliverUnchanged(rawText, this.lastScreen, now);
        } else {
          const screen = rawText.split(/\r?\n/);
          const prev = this.lastScreen;
          // 달라진 줄·스크롤 이동(shift)만 보낸다. 재사용 구간이 작으면 원문 통째로 보내는 편이 싸다.
          const sharedDiff = prev ? diffScreen(prev, screen) : ({ kind: "screen" } as const);
          const changed = !prev || sharedDiff.kind !== "same";
          if (changed) {
            this.changedAt = now;
            // 입력(poke) 직후 0ms 배경 변화로 즉시 꺼지지 않도록 최소 유예(TERM_ECHO_MIN_MS) 이후 변화가 포착될 때만 감속한다.
            if (prev && this.pokedAt > 0 && this.pokedAt <= this.lastStartAt && now - this.pokedAt >= TERM_ECHO_MIN_MS) {
              this.pokedAt = 0;
            }
          }

          let encodedScreen: Uint8Array | undefined;
          let encodedDelta: Uint8Array | undefined;
          const getScreenBytes = (): Uint8Array => (encodedScreen ??= sseFrame("screen", { text: rawText }));
          const getDeltaBytes = (): Uint8Array => {
            if (encodedDelta) return encodedDelta;
            if (sharedDiff.kind === "lines") {
              encodedDelta = sseFrame("lines", { set: sharedDiff.set });
            } else if (sharedDiff.kind === "shift") {
              encodedDelta = sseFrame("shift", { drop: sharedDiff.drop, keep: sharedDiff.keep, tail: sharedDiff.tail });
            } else {
              encodedDelta = getScreenBytes();
            }
            return encodedDelta;
          };

          for (const client of [...this.clients]) {
            if (client.closed) continue;
            if (client.stalled) {
              client.stalled = false;
              if (!client.sendRaw(RESUMED_FRAME, now)) continue;
            }
            if (client.last === undefined) {
              if (!client.sendRaw(getScreenBytes(), now)) continue;
              client.last = screen;
            } else if (client.last === prev) {
              if (sharedDiff.kind !== "same") {
                if (!client.sendRaw(getDeltaBytes(), now)) continue;
              } else if (shouldSendKeepalive(client.sentAt, now, client.keepaliveMs)) {
                if (!client.keepalive(now)) continue;
              }
              client.last = screen;
            } else {
              this.deliverCustom(client, getScreenBytes, screen, now);
            }
          }
          this.lastRaw = rawText;
          this.lastScreen = screen;
          this.lastPlain = undefined;
        }
      }
    } catch (e) {
      if (this.clients.size === 0) return;
      // pane 이 닫혔으면 모든 구독을 끝내고 폴러를 정리한다. 그 밖의 실패는 잠깐 쉬었다 다시 읽는다.
      if (e instanceof HerdrError && e.code === "pane_not_found") {
        const goneBytes = sseFrame("gone", { error: e.message });
        for (const client of [...this.clients]) client.gone(e.message, goneBytes);
        this.dispose();
        return;
      }
      // 멈춘 화면을 살아 있는 것으로 보이게 두지 않는다. 연결이 살아 있다는 표시도 여기서 이어 간다.
      const errMsg = (e as Error).message;
      this.stalledError = errMsg;
      const now = Date.now();
      let stalledBytes: Uint8Array | undefined;
      for (const client of [...this.clients]) {
        if (client.closed) continue;
        if (!client.stalled) {
          client.stalled = true;
          stalledBytes ??= sseFrame("stalled", { error: errMsg });
          client.sendRaw(stalledBytes, now);
        } else if (shouldSendKeepalive(client.sentAt, now, client.keepaliveMs)) {
          client.keepalive(now);
        }
      }
    } finally {
      this.reading = false;
      this.lastDoneAt = Date.now();
    }
    if (this.clients.size === 0) return;
    if (this.stale) {
      this.stale = false;
      return this.loop();
    }
    this.schedule();
  }
}

const ASK_GONE = L("그 질문은 이미 답했거나 닫혔습니다. Agent World 에서 확인해 주세요.", "That question was already answered or closed. Check it in Agent World.");

/** 이 대상을 닫으면 함께 사라지는 pane 들. group 은 저장소 본채에 묶인 워크트리 스페이스까지 닫는다. */
function closingPanes(snap: HerdrSnapshot, kind: Kind, id: string, group: boolean): string[] {
  if (kind === "pane") return [id];
  if (kind === "tab") return snap.panes.filter((p) => p.tab_id === id).map((p) => p.pane_id);
  const spaces = new Set([id]);
  const home = snap.workspaces.find((w) => w.workspace_id === id)?.worktree;
  if (group && home?.repo_key && !home.is_linked_worktree) {
    for (const w of snap.workspaces) if (w.worktree?.is_linked_worktree && w.worktree.repo_key === home.repo_key) spaces.add(w.workspace_id);
  }
  return snap.panes.filter((p) => spaces.has(p.workspace_id)).map((p) => p.pane_id);
}

export function controlRoutes({ world, readonly, guarded, json, refresh, fresh, stillDone, registerScreenReader, registerBridge, panesClosed, bootPromptMs = BOOT_PROMPT_MS }: ControlDeps): Record<string, Record<string, Handler>> {
  const watchers = new Map<string, Set<Watcher>>();
  const pollers = new Map<string, TermPoller>();
  registerScreenReader?.((paneId) => {
    const poller = pollers.get(`${paneId}:0`);
    if (!poller || poller.lastRaw === undefined || Date.now() - poller.okAt > WATCH_FRESH_MS) return undefined;
    return poller.plainScreen();
  });
  const poke = (paneId: string): void => watchers.get(paneId)?.forEach((w) => w.poke());
  const wake = (paneId: string): void => watchers.get(paneId)?.forEach((w) => w.wake());
  const watched = (paneId: string): boolean => {
    const set = watchers.get(paneId);
    if (!set) return false;
    const now = Date.now();
    for (const w of set) if (now - w.okAt < WATCH_FRESH_MS) return true;
    return false;
  };
  /** pane 마다 마지막으로 답장에 쓴 알림의 표 — 같은 알림의 답이 두 번 들어가지 않게. */
  const replied = new Map<string, string>();
  /** 표(once)를 달고 온 요청의 답. 알림의 답장은 답을 못 받으면 같은 표로 다시 온다 — 일은 한 번만 하고 같은 답을 준다. */
  const onces = new Map<string, Promise<{ body: unknown; status: number }>>();
  /** 지금 질문 답을 보내고 있는 pane 들 — 같은 pane 에 키 시퀀스나 파이프 쓰기가 겹치지 않게. */
  const answering = new Set<string>();
  let keysRefresh: ReturnType<typeof setTimeout> | undefined;

  /** 짧은 TTL + 동시 요청 병합(in-flight) herdr 스냅샷 캐시. 상태 변경 직후 세대를 올려 무효화한다. */
  let snapSeq = 0;
  let snapReqSeq = 0;
  let snapCache: { at: number; req: number; snap: HerdrSnapshot } | undefined;
  let snapInflight: Promise<HerdrSnapshot> | undefined;
  const invalidateSnapCache = (): void => {
    snapSeq += 1;
    snapCache = undefined;
    snapInflight = undefined;
  };
  const readSnap = async (freshOnly = false): Promise<{ snap: HerdrSnapshot; fromCache: boolean }> => {
    const now = Date.now();
    if (!freshOnly && snapCache && now - snapCache.at < SNAP_CACHE_TTL_MS) {
      return { snap: snapCache.snap, fromCache: true };
    }
    if (!freshOnly && snapInflight) {
      return { snap: await snapInflight, fromCache: false };
    }
    const seq = snapSeq;
    const req = ++snapReqSeq;
    const p = herdrSnapshot()
      .then((snap) => {
        if (seq === snapSeq && (!snapCache || snapCache.req < req)) {
          snapCache = { at: Date.now(), req, snap };
        }
        return snap;
      })
      .finally(() => {
        if (snapInflight === p) snapInflight = undefined;
      });
    snapInflight = p;
    return { snap: await p, fromCache: false };
  };

  const hasTarget = (snap: HerdrSnapshot, kind: Kind, id: string): boolean =>
    kind === "workspace"
      ? snap.workspaces.some((w) => w.workspace_id === id)
      : kind === "tab"
        ? snap.tabs.some((t) => t.tab_id === id)
        : kind === "agent"
          ? snap.agents.some((p) => p.pane_id === id && p.agent) || (snap.panes.some((p) => p.pane_id === id) && Boolean(world.shellAgent?.(id)))
          : snap.panes.some((p) => p.pane_id === id);

  const needSnap = async (kind: Kind, id: string, freshOnly = false): Promise<HerdrSnapshot> => {
    if (!id) throw new Reject(L("지금 herdr 에 없는 대상입니다: (비어 있음)", "No longer in herdr: (empty)"), 404);
    const { snap, fromCache } = await readSnap(freshOnly);
    if (hasTarget(snap, kind, id)) return snap;
    if (fromCache) {
      const freshSnap = (await readSnap(true)).snap;
      if (hasTarget(freshSnap, kind, id)) return freshSnap;
    }
    throw new Reject(L(`지금 herdr 에 없는 대상입니다: ${id}`, `No longer in herdr: ${id}`), 404);
  };

  const need = async (kind: Kind, id: string): Promise<string> => {
    await needSnap(kind, id);
    return id;
  };

  /** 바꾸는 요청 하나. 본문을 읽고, 실패를 구분할 수 있는 모양으로 돌려준다. */
  const mutate = (run: (body: Body) => Promise<unknown>, after: () => void = refresh, keepSnap = false): Record<string, Handler> => ({
    POST: guarded(async (req) => {
      const lang = langOf(req);
      if (readonly) return json({ error: say(READONLY_TEXT, lang), code: "readonly" }, 403);
      let body: Body;
      try {
        body = (await req.json()) as Body;
        if (typeof body !== "object" || body === null) throw new Error();
      } catch {
        return json({ error: say(NOT_JSON, lang) }, 400);
      }
      const work = async (): Promise<{ body: unknown; status: number }> => {
        try {
          const result = await run(body);
          if (!keepSnap) invalidateSnapCache();
          after();
          return { body: { ok: true, ...(typeof result === "object" && result !== null ? result : {}) }, status: 200 };
        } catch (e) {
          if (e instanceof Reject || e instanceof ModelError) return { body: { error: say(e.text, lang), code: e.code }, status: e.status };
          if (e instanceof HerdrError) return { body: { error: say(e.text, lang), code: e.code }, status: 502 };
          // 예상하지 못한 실패도 화면이 읽을 수 있는 모양으로 돌려준다.
          console.error(say(L("조작 요청 실패:", "Control request failed:")), e);
          return { body: { error: say(L(`서버 안에서 실패했습니다: ${(e as Error).message}`, `The server failed: ${(e as Error).message}`), lang) }, status: 500 };
        }
      };
      const once = typeof body.once === "string" ? body.once.slice(0, 64) : "";
      const done = (once && onces.get(once)) || work();
      const came = new Date().toISOString();
      const again = onces.has(once);
      if (once) {
        onces.set(once, done);
        while (onces.size > MAX_ONCE) onces.delete(onces.keys().next().value!);
      }
      const { body: answer, status } = await done;
      // 알림에서 한 답은 결과가 알림에만 남는다. 못 갔다는 말을 들었을 때 닿기는 했는지, 몇 번 만이었는지, 왜 거절했는지를 여기서 본다.
      // ageMs 는 답한 알림을 보낸 지 얼마나 됐는지, lateMs 는 그 알림이 기기에 닿기까지 걸린 시간이다.
      if (once) {
        void appendRecord("notice-answer.jsonl", {
          at: came,
          path: new URL(req.url).pathname,
          tries: Number(body.tries) || 1,
          waitedMs: Number(body.waitedMs) || 0,
          again,
          tookMs: Date.now() - Date.parse(came),
          status,
          code: (answer as { code?: string }).code,
          ageMs: typeof body.sentAt === "number" ? Date.parse(came) - body.sentAt : undefined,
          lateMs: typeof body.lateMs === "number" ? body.lateMs : undefined,
          device: deviceOf(req.headers.get("user-agent") ?? ""),
        });
      }
      return json(answer, status);
    }),
  });

  /**
   * 질문 카드(Claude desk-look)나 질문 창(Antigravity ask_question)에 답을 한꺼번에 보내고, 에이전트가 그 답을 받는 것까지 본다.
   * 알림의 답장과 화면의 양식이 함께 쓴다. first 는 첫 질문 글.
   */
  const sendAnswers = async (paneId: string, card: number, answers: Record<string, string>, first: string): Promise<{ said: string }> => {
    if (answering.has(paneId)) throw new Reject(L("이미 답을 보내고 있습니다.", "Already sending an answer."), 409, "ask_busy");
    answering.add(paneId);
    try {
      let sent: { kind: "claude" | "agy"; log?: string; from: number } | false;
      try {
        sent = await world.answerAsk(paneId, card, answers);
      } catch (e) {
        if (!(e instanceof AnswerError)) throw e;
        if (e.reason === "too_long") throw new Reject(L("답이 너무 깁니다.", "That is too long."), 400, "too_long");
        if (e.reason === "short") throw new Reject(L("답을 다 보내지 못했습니다. 터미널 화면을 확인해 주세요.", "Could not send all of it. Check the terminal."), 504, "ask_unconfirmed");
        throw new Reject(ASK_GONE, 409, "no_ask");
      }
      if (!sent) throw new Reject(ASK_GONE, 409, "no_ask");
      poke(paneId);
      if (sent.kind === "claude") {
        for (const until = Date.now() + PLAN_APPROVE_MS; await world.planCardUp(paneId, card); await Bun.sleep(SUBMIT_POLL_MS)) {
          if (Date.now() > until) throw new Reject(L("답을 보냈지만 카드가 그대로입니다. 터미널 화면을 확인해 주세요.", "The answer was sent but the card is still up. Check the terminal."), 504, "ask_unconfirmed");
        }
      }
      const who = sent.kind === "agy" ? "Antigravity" : "Claude";
      const unknown = L(`창은 내려갔지만 ${who} 가 답을 받았는지 확인하지 못했습니다. 터미널 화면을 확인해 주세요.`, `The prompt closed, but it could not be confirmed that ${who} got the answer. Check the terminal.`);
      if (!sent.log) throw new Reject(unknown, 504, "ask_unconfirmed");
      const marker = sent.kind === "agy" ? (answers[first] ?? "") : first;
      let cursor = sent.from;
      for (const until = Date.now() + REVISE_LANDED_MS; ; await Bun.sleep(SUBMIT_POLL_MS)) {
        const { status: landed, next } = await world.answerLanded(sent.kind, sent.log, cursor, marker);
        cursor = next;
        if (landed === "yes") return { said: Object.values(answers).join(" · ") };
        if (landed === "no") throw new Reject(L(`창은 내려갔지만 답이 ${who} 에 전해지지 않았습니다.`, `The prompt closed, but ${who} did not get the answer.`), 502, "ask_lost");
        if (Date.now() > until) throw new Reject(unknown, 504, "ask_unconfirmed");
      }
    } finally {
      answering.delete(paneId);
    }
  };

  const BLOCKED_ERROR = L("에이전트가 질문에 대한 답을 기다리는 중입니다.", "The agent is waiting for an answer to its question.");
  const TRUST_BLOCKED_ERROR = L(
    "새 폴더/저장소 신뢰 승인을 기다리는 중입니다. 터미널에서 신뢰를 승인한 뒤 다시 보내 주세요.",
    "Waiting for folder/repository trust confirmation. Approve trust in the terminal, then try again.",
  );

  /** blocked 거절 시 화면을 1회 확인해 신뢰 승인창 대기인지 일반 질문 대기인지 구분된 안내를 돌려준다(코드는 agent_blocked 유지). */
  const rejectBlocked = async (paneId: string): Promise<never> => {
    const screen = await herdrScreen(paneId).catch(() => "");
    throw new Reject(trustPromptDetail(screen) ? TRUST_BLOCKED_ERROR : BLOCKED_ERROR, 409, "agent_blocked");
  };

  /**
   * 질문 카드(desk-look·desk-plan)가 답을 기다리면 지시를 막는다. herdr 는 그 pane 을 working 으로 알아 `agent_blocked` 로
   * 거절해 주지 않는다. 그대로 넣으면 글이 입력창에 차서, 입력창이 비어 있을 때만 받는 카드의 숫자 키가 먹지 않는다.
   * 상태줄을 켠 agy 의 질문·권한 창도 herdr 가 쉬는 것으로 알아 거절하지 않는다 — 지시가 창에 들어가 질문에 답해 버린다.
   */
  const refuseIfAsking = async (paneId: string): Promise<void> => {
    await agySwitchDone(paneId);
    if (await world.waitingOnCard(paneId)) await rejectBlocked(paneId);
  };

  /**
   * 갓 띄운 에이전트에 agent.prompt 를 넣는다. 기동 중이라는 거절에만 간격을 늘려 가며 다시 하고, 그 사이 pane 이
   * 사라지거나 질문·신뢰 창이 뜨면 바로 그만둔다. 시간 초과는 이미 들어갔을 수 있어 다시 하지 않는다.
   */
  const promptBooting = async (paneId: string, prompt: string): Promise<void> => {
    const until = Date.now() + bootPromptMs;
    for (let wait = BOOT_RETRY_MS; ; wait = Math.min(wait * 2, BOOT_RETRY_MAX_MS)) {
      try {
        await herdrPrompt(paneId, prompt);
        return;
      } catch (e) {
        if (!isBootingError(e)) throw e;
      }
      if (Date.now() + wait > until) {
        throw new Reject(
          L("에이전트가 아직 켜지는 중이라 지시를 보내지 못했습니다. 잠시 뒤 다시 보내 주세요.", "The agent is still starting, so the prompt was not sent. Try again in a moment."),
          504,
          "agent_not_ready",
        );
      }
      await Bun.sleep(wait);
      const pane = (await herdrSnapshot()).agents.find((p) => p.pane_id === paneId);
      if (!pane) throw new Reject(NO_PANE, 404);
      if (pane.agent_status === "blocked") await rejectBlocked(paneId);
      await refuseIfAsking(paneId);
    }
  };

  interface DeliverOpts {
    booting?: boolean;
    allowShell?: boolean;
    allowLeadingImages?: boolean;
  }

  /**
   * 지시를 보낸다. herdr 가 제때 답하지 않은 것은 "못 보냈다"가 아니다 — 늦게라도 들어갔을 수 있어서,
   * 실패로만 알리면 다시 보내 같은 지시가 두 번 들어간다.
   */
  const deliver = async (paneId: string, prompt: string, knownPane?: HerdrPane, opts: DeliverOpts = {}): Promise<string> => {
    await refuseIfAsking(paneId);
    try {
      const pane = knownPane ?? (await herdrSnapshot()).agents.find((p) => p.pane_id === paneId);
      if (pane?.agent === "claude") {
        const safePrompt = sanitizeClaudePrompt(prompt, { allowShell: opts.allowShell ?? true });
        await submitToClaude(paneId, safePrompt, pane.agent_status, {
          booting: opts.booting === true,
          allowLeadingImages: opts.allowLeadingImages === true,
        });
        return safePrompt;
      }
      if (!pane && world.shellAgent?.(paneId)) {
        // herdr 가 에이전트로 모르는 셸 폴백 pane 은 agent.prompt 대신 일반 입력으로 넣고 제출한다.
        await herdrInput(paneId, prompt, undefined);
        await Bun.sleep(SHELL_SUBMIT_DELAY_MS);
        await herdrInput(paneId, undefined, ["enter"]);
        return prompt;
      }
      // 위로 넘겨 둔 agy 는 지시를 받아도 그 자리에 머물러, 보낸 지시와 그 답이 pane 화면에도 미리보기에도 안 보인다.
      if (agy.matches(pane?.agent ?? "")) await agyToBottom(paneId).catch(() => {});
      if (opts.booting) await promptBooting(paneId, prompt);
      else await herdrPrompt(paneId, prompt);
      return prompt;
    } catch (e) {
      if (e instanceof HerdrError && e.code === "timeout") {
        throw new Reject(
          L(
            "herdr 가 제때 답하지 않았습니다. 지시가 들어갔을 수도 있으니, 다시 보내기 전에 터미널 화면을 확인해 주세요.",
            "herdr did not answer in time. The prompt may still have gone through — check the terminal before sending it again.",
          ),
          504,
          "prompt_unconfirmed",
        );
      }
      throw e;
    }
  };

  const DRAFT_ERROR = L(
    "에이전트의 입력창에 쓰던 글이 남아 있어 보내지 않았습니다. 터미널 화면에서 그 글을 보내거나 지운 뒤 다시 보내 주세요.",
    "There is unsent text in the agent's input, so this was not sent. Send or clear it in the terminal, then try again.",
  );

  /**
   * Claude Code 에는 herdr 의 agent.prompt 를 쓰지 않는다. 그것은 글을 넣고 잠깐 뒤 Enter 를 누를 뿐이라, 막 뜬 Claude 가
   * 아직 받을 준비가 안 됐으면(herdr 가 idle·interactive_ready 를 알린 뒤에도 몇 초) 글은 나중에 입력창에 채워지고 Enter 는
   * 버려진다 — "ok" 를 받았는데 지시가 입력창에 멈춰 있다(2.1.327, 시작 4초 뒤에 보내면 다섯 번에 한두 번).
   * 그래서 글을 넣고, 입력창에 그 글이 보인 뒤에 Enter 를 누르고, 글이 입력창을 떠났는지 본다. 입력창에 그 글이 보일 때만
   * 누른다 — 다른 것이 떠 있을 때 누르면 그것을 고른다.
   */
  const submitToClaude = async (paneId: string, prompt: string, status: string | undefined, opts: { booting?: boolean; allowLeadingImages?: boolean } = {}): Promise<void> => {
    // agent.prompt 가 해 주던 거절. 질문·신뢰 창이 떠 있으면 글이 대화상자로 들어간다.
    if (status === "blocked") await rejectBlocked(paneId);
    // ANSI 로 읽어 추천 답변 같은 흐린(SGR dim) 고스트 텍스트를 빼고 사용자가 친 글만 본다.
    const composer = async (): Promise<ClaudeComposerState | undefined> => claudeComposerState(await herdrTerm(paneId, "visible", 200));
    // 전송 전 사전 점검: 입력창이 이미 보이는데 초안이 있거나 `!` 셸 모드라면 붙여넣지 않고 즉시 거절한다.
    const before = await composer();
    if (before !== undefined && composerHasDraftBeforeSend(before, opts.allowLeadingImages === true)) {
      throw new Reject(DRAFT_ERROR, 409, "composer_draft");
    }
    const wasEmptyBefore = before !== undefined;
    const startedInShellMode = before?.shellMode === true;

    const until = Date.now() + SUBMIT_CHECK_MS;
    const waitComposer = async (ready: (state: ClaudeComposerState | undefined) => boolean): Promise<ClaudeComposerState | undefined> => {
      let state: ClaudeComposerState | undefined;
      while (!ready((state = await composer()))) {
        if (Date.now() > until) {
          throw new Reject(
            L("지시가 에이전트의 입력창에 나타나지 않았습니다. 다시 보내기 전에 터미널 화면을 확인해 주세요.", "The prompt did not show up in the agent's input. Check the terminal before sending it again."),
            504,
            "prompt_unconfirmed",
          );
        }
        await Bun.sleep(SUBMIT_POLL_MS);
      }
      return state;
    };
    const rejectDraft = async (chars: number): Promise<never> => {
      for (let left = chars; left > 0; left -= 64) await herdrInput(paneId, undefined, Array<string>(Math.min(64, left)).fill("backspace"));
      // 전송 전에는 셸 모드가 아니었는데 지운 뒤 빈 `!` 셸 모드만 남았다면 Backspace 1회로 `❯` 까지 복구한다(Claude 2.1.358 실측).
      // 원래 있던 사람 초안이 남아 있으면(`!left.empty`) 절대 건드리지 않는다.
      if (!startedInShellMode) {
        const left = await composer();
        if (left?.shellMode && left.empty) {
          await herdrInput(paneId, undefined, ["backspace"]);
        }
      }
      throw new Reject(DRAFT_ERROR, 409, "composer_draft");
    };

    const slashSplit = /[\r\n]/.test(prompt) || prompt.length >= CLAUDE_SLASH_SPLIT_CHARS ? splitLargeSlashPrompt(prompt) : undefined;
    let holds: (state: ClaudeComposerState | undefined) => boolean;
    if (slashSplit) {
      // 여러 줄·긴 슬래시 프롬프트를 한 번에 붙여넣으면 Claude Code 가 전체를 [Pasted text #N](<pasted_content>) 으로
      // 접어 `/스킬` 호출이 무시된다. `/스킬 ` 을 먼저 넣어 입력창 맨 앞에 평문으로 자리 잡게 한 뒤 인자 본문을 붙인다.
      const head = `${slashSplit.prefix} `;
      const fullHead = squash(slashSplit.prefix);
      const bodyLines = slashSplit.body
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const bodyMark = squash(bodyLines[0] ?? "").slice(0, SUBMIT_MARK_CHARS);
      const bodyTailMark = squash(bodyLines[bodyLines.length - 1] ?? "").slice(-SUBMIT_MARK_CHARS);
      const holdsHead = (state: ClaudeComposerState | undefined): boolean => state !== undefined && !state.empty && squash(state.text).includes(fullHead);
      const holdsBody = (state: ClaudeComposerState | undefined): boolean => {
        if (state === undefined || state.empty) return false;
        if (PASTED_MARK.test(state.text)) return true;
        const flat = squash(state.text);
        if (state.overflow) return (bodyTailMark !== "" && flat.includes(bodyTailMark)) || (bodyMark !== "" && flat.includes(bodyMark));
        const idx = flat.indexOf(fullHead);
        if (idx < 0) return false;
        const rest = flat.slice(idx + fullHead.length);
        return (bodyMark !== "" && rest.includes(bodyMark)) || (bodyTailMark !== "" && rest.includes(bodyTailMark));
      };
      await herdrInput(paneId, head, undefined);
      const headState = await waitComposer(holdsHead);
      // 짧은 `/스킬 ` 자체는 [Pasted text #N] 으로 접히지 않으므로, 이 시점에 PASTED_MARK 나 셸 모드가 보이면 기존 초안이 있던 것이다.
      if (headState !== undefined && (headState.shellMode || composerDraft(headState.text, fullHead) || PASTED_MARK.test(headState.text))) {
        await rejectDraft(Math.min(256, [...new Intl.Segmenter().segment(head)].length));
      }
      await herdrInput(paneId, slashSplit.body, undefined);
      await waitComposer(holdsBody);
      holds = (state) => holdsHead(state) || holdsBody(state);
    } else {
      const nonEmptyLines = prompt
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const mark = squash(nonEmptyLines[0] ?? "").slice(0, SUBMIT_MARK_CHARS);
      const tailMark = squash(nonEmptyLines[nonEmptyLines.length - 1] ?? "").slice(-SUBMIT_MARK_CHARS);
      const allowsLeadingShell = /^\s*!/.test(prompt);
      holds = (state: ClaudeComposerState | undefined): boolean => {
        if (state === undefined || state.empty) return false;
        if (PASTED_MARK.test(state.text)) return true;
        const flat = squash(state.text);
        return (mark !== "" && flat.includes(mark)) || (tailMark !== "" && flat.includes(tailMark));
      };
      await herdrInput(paneId, prompt, undefined);
      const state = await waitComposer(holds);
      // 입력창에 쓰던 글이 있었으면 넣은 글이 그 뒤에 붙는다. 그대로 Enter 를 누르면 둘이 한 지시로 들어가고, 화면은 보낸 글로
      // 시작하는 지시를 기다리다 "받은 흔적이 없다"고 한다(응답 전에 끊은 지시를 Claude Code 가 입력창에 되돌려 놓았을 때 그랬다).
      // 넣은 글만 지우고 알린다 — 쓰던 글은 사람이 터미널에서 치던 것일 수 있어 건드리지 않는다.
      // 단, 사전 점검에서 비어 있었거나 갓 기동한 세션(booting)에서 오버플로우로 첫 줄이 잘렸을 때는 composerDraft 오탐 롤백을 막는다.
      const unexpectedShell = state !== undefined && state.shellMode && !allowsLeadingShell;
      const draftDetected = state !== undefined && !(state.overflow && (wasEmptyBefore || opts.booting === true)) && composerDraft(state.text, mark);
      if (state !== undefined && (unexpectedShell || draftDetected)) {
        // 긴 붙여넣기가 [Pasted text #N] 으로 접혔으면 Backspace 한 번으로 통째로 지워진다.
        // 평문이어도 수백 회 연속 RPC 를 막기 위해 롤백 Backspace 횟수에 상한을 둔다.
        const pasted = PASTED_MARK.test(state.text);
        const flat = squash(state.text);
        const typed = !pasted && ((mark !== "" && flat.includes(mark)) || (tailMark !== "" && flat.includes(tailMark)));
        const chars = typed ? Math.min(256, [...new Intl.Segmenter().segment(prompt.trimEnd())].length) : 1;
        await rejectDraft(chars);
      }
    }
    for (let press = 1; ; press++) {
      await herdrInput(paneId, undefined, ["enter"]);
      // 입력창을 떠났거나 입력창 자리를 다른 것(명령이 연 선택 목록 등)이 차지했으면 제출된 것이다.
      for (const wait = Date.now() + SUBMIT_STUCK_MS; Date.now() < wait; await Bun.sleep(SUBMIT_POLL_MS)) if (!holds(await composer())) return;
      if (press >= SUBMIT_PRESSES || Date.now() > until) {
        throw new Reject(
          L("지시가 입력창에 들어갔지만 제출되지 않았습니다. 터미널 화면에서 확인해 주세요.", "The prompt is in the agent's input but was not submitted. Check the terminal."),
          504,
          "prompt_unconfirmed",
        );
      }
    }
  };

  const herdrDown = (e: unknown, req: Request): Response =>
    json({ error: e instanceof HerdrError ? say(e.text, langOf(req)) : (e as Error).message, code: (e as HerdrError).code }, 502);

  /** 에이전트 pane 에 평문 지시를 보낸다(긴 글 .txt 변환, Twin 접두사, blocked/asking 거부 포함). */
  const sendPlainPrompt = async (paneId: string, rawPrompt: string, opts: { booting?: boolean; allowShell?: boolean } = {}): Promise<void> => {
    const snap = await needSnap("agent", paneId, true);
    const pane = snap.agents.find((p) => p.pane_id === paneId);
    let prompt = rawPrompt;
    if (!prompt.trim()) throw new Reject(L("보낼 말이 비어 있습니다.", "There is nothing to send."), 400);
    if (!pane && world.shellStatus?.(paneId) === "blocked") {
      await rejectBlocked(paneId);
    }
    if (pane?.agent_status === "blocked") {
      await rejectBlocked(paneId);
    }
    const isTwin = pane?.agent === "agy" && world.isTwin(paneId);
    if (isLargeText(prompt)) {
      await refuseIfAsking(paneId);
      const split = splitLargeSlashPrompt(prompt);
      const saved = await saveFile(ENCODER.encode(split ? split.body : prompt), "pasted-prompt.txt");
      const resolved = await filePath(saved.id);
      if (resolved) {
        const textWithPath = split ? `${split.prefix} ${resolved.path}` : resolved.path;
        await deliver(paneId, isTwin ? withTwinPrefix(textWithPath) : textWithPath, pane, { booting: opts.booting, allowShell: opts.allowShell });
        world.markSeen(paneId, false);
        world.promptSent(paneId, undefined);
        poke(paneId);
        return;
      }
    }
    const sentText = await deliver(paneId, isTwin ? withTwinPrefix(prompt) : prompt, pane, { booting: opts.booting, allowShell: opts.allowShell });
    world.markSeen(paneId, false);
    world.promptSent(paneId, sentText);
    poke(paneId);
  };

  /** 일하는 중인 에이전트의 현재 턴만 깔끔하게 멈춘다(질문·권한 대기 중이면 거절). */
  const stopAgentPane = async (paneId: string): Promise<void> => {
    const snap = await needSnap("agent", paneId, true);
    await refuseIfAsking(paneId);
    const agent = async () => (await herdrSnapshot()).agents.find((p) => p.pane_id === paneId);
    const now = snap.agents.find((p) => p.pane_id === paneId);
    if (!now && world.shellAgent?.(paneId)) {
      const working = world.shellStatus?.(paneId) === "working";
      if (!working && !world.holding(paneId)) throw new Reject(L("지금 하는 일이 없습니다. 이미 끝났을 수 있습니다.", "It is not working on anything. It may already have finished."), 409, "not_working");
      await herdrInput(paneId, undefined, ["esc"]);
      world.shellStopped?.(paneId);
      poke(paneId);
      return;
    }
    if (now?.agent_status === "blocked") throw new Reject(L("에이전트가 질문에 대한 답을 기다리는 중입니다.", "The agent is waiting for an answer to its question."), 409, "agent_blocked");
    const working = now?.agent_status === "working";
    if (!working && !world.holding(paneId)) throw new Reject(L("지금 하는 일이 없습니다. 이미 끝났을 수 있습니다.", "It is not working on anything. It may already have finished."), 409, "not_working");
    world.stopRequested(paneId, now?.state_change_seq ?? 0, working);
    const settled = async (ms: number): Promise<boolean> => {
      for (const until = Date.now() + ms; ; await Bun.sleep(SUBMIT_POLL_MS)) {
        if ((await agent())?.agent_status !== "working") return true;
        if (Date.now() > until) return false;
      }
    };
    const steps: string[][] = [["esc"], ["esc"], ...(now?.agent === "claude" ? [KILL_AGENTS] : [])];
    for (const keys of steps) {
      await herdrInput(paneId, undefined, keys);
      poke(paneId);
      if (await settled(keys === KILL_AGENTS ? STOP_AGENTS_MS : STOP_SETTLE_MS)) return;
    }
    world.stopCancelled(paneId);
    throw new Reject(L("멈춤 키를 보냈지만 아직 일하는 중으로 보입니다. 터미널 화면을 확인해 주세요.", "The stop key was sent but it still looks busy. Check the terminal."), 504, "stop_unconfirmed");
  };

  interface PreparedAgentStart {
    kind: string;
    requestedName: string;
    model: string;
    effort: string;
    codeMode: boolean;
    twin: boolean;
    fullArgs: string[];
  }

  /**
   * 에이전트 기동 인자(kind·name·args·model·effort·codeMode·yolo)를 워크트리/워크스페이스 생성 전에 먼저 검증·조립한다.
   * 카탈로그에 없는 모델이나 잘못된 인자로 실패할 때 빈 워크트리·브랜치가 고아로 남는 것을 막는다.
   */
  const prepareAgentStart = async (opts: {
    kind: string;
    name?: string;
    autoName?: boolean;
    model?: string;
    effort?: string;
    codeMode?: boolean;
    twin?: boolean;
    yolo?: boolean;
    args?: string[];
  }): Promise<PreparedAgentStart> => {
    const kind = opts.kind;
    if (!/^[a-z][a-z0-9_-]*$/.test(kind)) throw new Reject(L("에이전트 종류가 올바르지 않습니다.", "That agent kind is not valid."), 400);
    const requestedName = opts.name?.trim() ?? "";
    if (requestedName && !AGENT_NAME.test(requestedName)) {
      throw new Reject(L("이름은 영문 소문자로 시작하고 소문자·숫자·-·_ 만 32자까지 쓸 수 있습니다.", "A name starts with a lowercase letter and may use lowercase letters, digits, - and _ (32 characters at most)."), 400);
    }
    if (!requestedName && opts.autoName !== true) {
      throw new Reject(L("이름은 영문 소문자로 시작하고 소문자·숫자·-·_ 만 32자까지 쓸 수 있습니다.", "A name starts with a lowercase letter and may use lowercase letters, digits, - and _ (32 characters at most)."), 400);
    }
    const args = opts.args ?? [];
    if (args.length > 32 || args.some((a) => typeof a !== "string" || a.length > 2000)) throw new Reject(L("args 가 올바르지 않습니다.", "args is not valid."), 400);
    const model = opts.model ?? "";
    const effort = opts.effort ?? "";
    const flags = await startFlags(kind, model, effort, args);
    const codeMode = opts.codeMode === true;
    if (codeMode) flags.push(...codeModeFlags(kind, args));
    const twin = kind === "agy" && opts.twin === true;
    const yolo = kind === "sakana" && opts.yolo === true;
    if (yolo && !args.some((a) => a === "--yolo" || a === "--permission-mode" || a.startsWith("--permission-mode="))) {
      flags.push("--yolo");
    }
    return { kind, requestedName, model, effort, codeMode, twin, fullArgs: [...flags, ...args] };
  };

  /**
   * 외부에서 `git worktree remove` 후 같은 경로로 재스폰해 `herdr` 가 삭제된 디렉터리(`... (deleted)`)를 cwd 로 물고 있는
   * 기존 빈 셸 pane 을 돌려줬을 때, 실제 경로가 다시 만들어져 있으면 `cd` 로 셸의 작업 폴더를 새 inode 로 맞춘다.
   */
  const recoverDeletedPaneCwd = async (paneId: string): Promise<void> => {
    const snap = await herdrSnapshot().catch(() => undefined);
    const pane = snap?.panes.find((p) => p.pane_id === paneId);
    if (!pane || snap?.agents.some((a) => a.pane_id === paneId && a.agent)) return;
    const rawCwd = pane.foreground_cwd || pane.cwd || "";
    const suffix = " (deleted)";
    if (!rawCwd.endsWith(suffix)) return;
    const target = rawCwd.slice(0, -suffix.length);
    if (!target || !(await isDir(target))) return;
    await herdrInput(paneId, `cd ${shellQuote(target)}`, ["enter"]).catch(() => {});
    for (const until = Date.now() + CWD_RECOVER_MS; Date.now() < until; await Bun.sleep(100)) {
      const latest = (await herdrSnapshot().catch(() => undefined))?.panes.find((p) => p.pane_id === paneId);
      const cur = latest?.foreground_cwd || latest?.cwd || "";
      if (cur && !cur.endsWith(suffix)) return;
    }
  };

  /** 지정 pane 에 에이전트를 띄운다(기존 /api/agent/start 와 프로젝트 스폰 공용). */
  const startAgentInPane = async (opts: {
    paneId: string;
    kind: string;
    name?: string;
    autoName?: boolean;
    model?: string;
    effort?: string;
    codeMode?: boolean;
    twin?: boolean;
    yolo?: boolean;
    args?: string[];
    prepared?: PreparedAgentStart;
  }): Promise<{ name: string }> => {
    const paneId = opts.paneId;
    const snap = await needSnap("pane", paneId, true);
    const prepared = opts.prepared ?? (await prepareAgentStart(opts));
    const { kind, model, effort, codeMode, twin, fullArgs } = prepared;
    const collectUsedNames = (s: HerdrSnapshot): Set<string> => {
      const used = new Set<string>();
      for (const a of s.agents) if (a.name) used.add(a.name);
      for (const p of s.panes) {
        const shell = world.shellAgent?.(p.pane_id);
        if (shell?.name) used.add(shell.name);
      }
      return used;
    };
    const autoName = opts.autoName === true;
    const usedNames = autoName ? collectUsedNames(snap) : undefined;
    let name = prepared.requestedName;
    if (!name && usedNames) name = pickFreeAgentName(kind, usedNames);
    if (!AGENT_NAME.test(name)) throw new Reject(L("이름은 영문 소문자로 시작하고 소문자·숫자·-·_ 만 32자까지 쓸 수 있습니다.", "A name starts with a lowercase letter and may use lowercase letters, digits, - and _ (32 characters at most)."), 400);
    if (usedNames) name = pickFreeAgentName(kind, usedNames, name);
    const useShellFallback = SHELL_FALLBACK_KINDS.has(kind) && !(await herdrAgentKinds().catch((): string[] => [])).includes(kind);
    if (useShellFallback && (snap.agents.some((p) => p.pane_id === paneId && p.agent) || world.shellAgent?.(paneId))) {
      throw new Reject(L("이 pane 에는 이미 에이전트가 떠 있습니다.", "An agent is already running in this pane."), 409, "agent_pane_busy");
    }
    world.setTwin(paneId, twin);
    world.agentStarted(paneId, { model: kind === "agy" ? (agyPresetLabel(model) ?? model) : model, effort, codeMode });
    try {
      if (useShellFallback) {
        for (const until = Date.now() + SHELL_BOOT_MS; Date.now() < until; await Bun.sleep(100)) {
          const screen = await herdrScreen(paneId).catch(() => "");
          if (screen.trim().length > 0) break;
        }
        const cmd = [kind, ...fullArgs].map(shellQuote).join(" ");
        const startedAt = Date.now();
        await herdrInput(paneId, cmd, ["enter"]);
        world.shellAgentStarted?.(paneId, { vendor: kind, name, startedAt });
        poke(paneId);
      } else {
        const MAX_NAME_RETRIES = 5;
        for (let attempt = 0; ; attempt += 1) {
          try {
            await herdrStartAgent(paneId, kind, name, fullArgs);
            break;
          } catch (e) {
            if (!autoName || !isAgentNameUsedError(e) || attempt >= MAX_NAME_RETRIES) throw e;
            usedNames!.add(name);
            const latest = await herdrSnapshot().catch(() => undefined);
            if (latest) for (const n of collectUsedNames(latest)) usedNames!.add(n);
            name = pickFreeAgentName(kind, usedNames!);
          }
        }
      }
    } catch (e) {
      world.agentStarted(paneId, {});
      world.setTwin(paneId, false);
      if (useShellFallback) world.shellAgentRemoved?.(paneId);
      throw e;
    }
    return { name };
  };

  /** 기존 닫기 경로 공용: herdr 닫기 후 함께 사라진 pane 들을 마을 명단에서 정리한다. */
  const closeAndNotify = async (
    snap: HerdrSnapshot,
    kind: "pane" | "tab" | "workspace",
    id: string,
    opts: { group?: boolean; removeWorktree?: boolean; force?: boolean } = {},
  ): Promise<{ replaced?: boolean }> => {
    const group = opts.group === true;
    const removeWorktree = opts.removeWorktree === true;
    const doomed = closingPanes(snap, kind, id, group && !removeWorktree);
    const result = await herdrClose(kind, id, { group, removeWorktree, force: opts.force === true });
    try {
      await panesClosed?.(doomed);
    } catch (e) {
      // 이미 닫혔다. 명단을 못 고쳤다고 닫기가 실패한 것으로 알리지 않는다.
      console.error(say(L("닫은 주민을 마을에서 빼지 못했습니다:", "Could not remove closed residents from their villages:")), e);
    }
    return result;
  };

  registerBridge?.({
    sendPrompt: async (paneId, prompt, opts) => {
      await sendPlainPrompt(paneId, prompt, {
        booting: opts?.booting === true,
        // 브리지 경로(코디네이터·브리프·자동 보고)는 자연어 전용이므로 Claude 선두 `!` 셸 모드 진입을 차단한다.
        allowShell: opts?.naturalLanguage === false,
      });
      refresh();
    },
    stopAgent: async (paneId) => {
      await stopAgentPane(paneId);
      refresh();
    },
    closePane: async (paneId) => {
      const { snap } = await readSnap(true);
      const pane = snap.panes.find((p) => p.pane_id === paneId);
      if (!pane) return { closed: false };
      const wsPanes = pane.workspace_id ? snap.panes.filter((p) => p.workspace_id === pane.workspace_id) : [];
      const scope: "pane" | "workspace" = pane.workspace_id && wsPanes.length === 1 ? "workspace" : "pane";
      const targetId = scope === "workspace" ? pane.workspace_id : paneId;
      // 워크트리 디렉터리 삭제(removeWorktree)와 묶음 닫기(group)는 절대 실행하지 않는다.
      await closeAndNotify(snap, scope, targetId, { group: false, removeWorktree: false, force: false });
      invalidateSnapCache();
      refresh();
      return { closed: true, scope };
    },
    readScreen: async (paneId) => herdrScreen(paneId).catch(() => undefined),
    spawnAgent: async (opts) => {
      // 워크트리·워크스페이스를 만들기 전에 폴더·브랜치·모델·effort·args 를 먼저 검증해 고아 워크트리 생성을 막는다.
      const dir = await directory(opts.repoPath);
      const branch = opts.worktree ? gitName(opts.branch ?? "") : undefined;
      const base = opts.worktree ? gitName(opts.base ?? "") : undefined;
      const prepared = await prepareAgentStart({
        kind: opts.kind,
        name: opts.name,
        autoName: true,
        model: opts.model,
        effort: opts.effort,
        codeMode: opts.codeMode,
        twin: opts.twin,
        yolo: opts.yolo,
        args: opts.args,
      });
      let workspaceId = "";
      let tabId: string | undefined;
      let paneId = "";
      if (opts.worktree) {
        const { snap } = await readSnap(true);
        const mainWs = snap.workspaces.find((w) => !w.worktree?.is_linked_worktree && (w.worktree?.repo_root === dir || w.worktree?.checkout_path === dir));
        const created = await herdrCreateWorktree({
          workspaceId: mainWs?.workspace_id,
          cwd: mainWs ? undefined : dir,
          branch,
          base,
          label: opts.label?.trim() || undefined,
          trust: opts.trust === true,
        });
        workspaceId = created.workspaceId ?? mainWs?.workspace_id ?? "";
        tabId = created.tabId;
        paneId = created.paneId ?? "";
      } else {
        let reusedWs: string | undefined;
        if (opts.reuseWorkspace) {
          const { snap } = await readSnap(true);
          const hit = snap.workspaces.find((w) => {
            if (w.worktree?.is_linked_worktree) return false;
            if (w.worktree?.checkout_path === dir || w.worktree?.repo_root === dir) return true;
            return snap.panes.some((p) => p.workspace_id === w.workspace_id && typeof p.cwd === "string" && p.cwd !== "" && resolve(p.cwd) === dir);
          });
          reusedWs = hit?.workspace_id;
        }
        if (reusedWs) {
          const created = await herdrCreateTab(reusedWs, opts.label?.trim() || undefined);
          workspaceId = reusedWs;
          tabId = created.tabId;
          paneId = created.paneId ?? "";
        } else {
          const created = await herdrCreateWorkspace(dir, opts.label?.trim() || undefined);
          workspaceId = created.workspaceId ?? "";
          tabId = created.tabId;
          paneId = created.paneId ?? "";
        }
      }
      if (!paneId) throw new Reject(L("새 pane 을 만들지 못했습니다.", "Could not create a new pane."), 502);
      if (opts.worktree) await recoverDeletedPaneCwd(paneId);
      invalidateSnapCache();
      const started = await startAgentInPane({
        paneId,
        kind: opts.kind,
        name: opts.name,
        autoName: true,
        model: opts.model,
        effort: opts.effort,
        codeMode: opts.codeMode,
        twin: opts.twin,
        yolo: opts.yolo,
        args: opts.args,
        prepared,
      });
      invalidateSnapCache();
      refresh();
      return { workspaceId, tabId, paneId, name: started.name };
    },
  });

  return {
    // ── 터미널 미러 ──────────────────────────────────────────────────────────────────────────────
    "/api/term": {
      GET: guarded(async (req) => {
        const url = new URL(req.url);
        const paneId = url.searchParams.get("pane") ?? "";
        const asked = termAsked(url.searchParams.get("open"));
        const back = Math.min(MAX_BACK_LINES, Math.max(0, Number(url.searchParams.get("back")) || 0));
        // 전체 화면만 흐르는 출력을 촘촘히 따라간다. 종일 열려 있는 미리보기까지 그러면 herdr 를 쉬지 않고 읽게 된다.
        const live = url.searchParams.get("live") === "1";
        const liveMs = url.searchParams.get("calm") === "1" ? TERM_CALM_LIVE_MS : TERM_LIVE_MS;
        const keepaliveMs = parseKeepaliveMs(url.searchParams.get("keepalive"), TERM_KEEPALIVE_MS);
        try {
          if (!(await world.hasPane(paneId))) return json({ error: say(NO_PANE, langOf(req)) }, 404);
        } catch (e) {
          return herdrDown(e, req);
        }
        const pollerKey = `${paneId}:${back}`;
        let poller: TermPoller | undefined;
        let client: TermClient | undefined;
        const stop = () => {
          if (client?.closed) return;
          if (client) client.closed = true;
          req.signal.removeEventListener("abort", stop);
          if (poller && client) poller.remove(client);
        };
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            if (req.signal.aborted) {
              try {
                controller.close();
              } catch {
                // 이미 닫힌 스트림.
              }
              return;
            }
            const enqueue = (chunk: Uint8Array): boolean => {
              if (client!.closed) return false;
              try {
                controller.enqueue(chunk);
                return true;
              } catch {
                stop();
                return false;
              }
            };
            client = {
              live,
              liveMs,
              keepaliveMs,
              last: undefined,
              sentAt: Date.now(),
              stalled: false,
              closed: false,
              send(event: string, data: unknown): boolean {
                return this.sendRaw(sseFrame(event, data));
              },
              sendRaw(bytes: Uint8Array, now = Date.now()): boolean {
                this.sentAt = now;
                if (asked) asked.sentAt ??= this.sentAt;
                return enqueue(bytes);
              },
              keepalive(now: number): boolean {
                this.sentAt = now;
                return enqueue(KEEPALIVE);
              },
              gone(error: string, bytes?: Uint8Array): void {
                this.sendRaw(bytes ?? sseFrame("gone", { error }));
                stop();
                try {
                  controller.close();
                } catch {
                  // 이미 닫혔거나 취소된 스트림.
                }
              },
            };
            poller = pollers.get(pollerKey);
            if (!poller) {
              poller = new TermPoller(pollerKey, paneId, back, (p) => {
                if (pollers.get(p.key) === p) pollers.delete(p.key);
                const set = watchers.get(p.paneId);
                set?.delete(p);
                if (set?.size === 0) watchers.delete(p.paneId);
              });
              pollers.set(pollerKey, poller);
              const set = watchers.get(paneId) ?? new Set<Watcher>();
              watchers.set(paneId, set.add(poller));
            }
            poller.add(client);
          },
          cancel: stop,
        });
        req.signal.addEventListener("abort", stop, { once: true });
        return new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" } });
      }),
    },

    // 지난 출력이 herdr 에 남는 pane 인지. 전체 화면으로 도는 앱(Claude Code 의 fullscreen 등)은 대체 화면에 그려
    // 스크롤백이 없다 — 그런 pane 은 앱에 PageUp/PageDown 을 보내 앱의 화면을 넘긴다.
    "/api/term/back": {
      GET: guarded(async (req) => {
        const paneId = new URL(req.url).searchParams.get("pane") ?? "";
        try {
          if (!paneId) return json({ error: say(NO_PANE, langOf(req)) }, 404);
          let { snap, fromCache } = await readSnap();
          if (!snap.panes.some((p) => p.pane_id === paneId)) {
            if (!fromCache) return json({ error: say(NO_PANE, langOf(req)) }, 404);
            snap = (await readSnap(true)).snap;
            if (!snap.panes.some((p) => p.pane_id === paneId)) return json({ error: say(NO_PANE, langOf(req)) }, 404);
          }
          const visible = (await herdrTerm(paneId, "visible")).split(/\r?\n/).length;
          const recent = (await herdrTerm(paneId, "recent", visible + 1)).split(/\r?\n/).length;
          // 셸처럼 화면이 덜 찬 pane 도 스크롤백이 없을 수 있다 — 넘김 키는 에이전트에게만 보낸다.
          const agent = recent <= visible && !readonly ? snap.agents.find((p) => p.pane_id === paneId)?.agent : undefined;
          // 이미 위로 넘겨져 있는 agy 면 아래에 남은 줄 수 — 화면이 "지금 화면으로"를 띄운다.
          const below = agent && agy.matches(agent) ? agyLinesBelow(await herdrScreen(paneId)) : 0;
          // 휠 신호(SGR 마우스)는 마우스를 받지 않는 앱의 입력창에 글자로 찍힐 수 있다. herdr 는 pane 이 마우스를 켰는지
          // 알려 주지 않아, SGR 마우스(?1006h) 활성화를 실측한 에이전트(Claude Code·agy·Codex)에만 보낸다.
          // 단, 맨 아래로 복귀하는 Ctrl+End(\x1b[1;5F)는 Claude Code 만 받아 ctrlEnd 로 분리한다(agy 는 PageDown 루프 사용).
          const isClaude = /claude/i.test(agent ?? "");
          const isAgy = Boolean(agent && agy.matches(agent));
          const wheel = Boolean(agent && (isClaude || isAgy || codex.matches(agent)));
          // agy 는 SGR 휠 1신호당 정확히 3줄을 넘긴다(실측). 1줄=1신호로 환산하면 1노치에 24줄씩 점프하므로 에이전트별 배율을 알린다.
          const wheelLines = isAgy ? 3 : 1;
          return json({ scrollback: recent > visible, page: Boolean(agent), wheel, wheelLines, ctrlEnd: isClaude, below });
        } catch (e) {
          return herdrDown(e, req);
        }
      }),
    },
    "/api/term/theme": { GET: guarded(async (req) => json(await termTheme(new URL(req.url).searchParams.get("scheme") === "light" ? "light" : "dark"))) },
    "/api/term/image": {
      GET: guarded(async (req) => {
        const url = new URL(req.url);
        const paneId = url.searchParams.get("pane") ?? "";
        const n = Number(url.searchParams.get("n"));
        if (!paneId || !Number.isInteger(n) || n < 1 || n > 10_000) return json({ error: say(NO_PANE, langOf(req)) }, 400);
        const logPath = await world.claudeLogPath(paneId);
        if (!logPath) return new Response(null, { status: 404 });
        const img = await readTermImage(logPath, n);
        if (!img) return new Response(null, { status: 404 });
        return new Response(img.bytes, {
          headers: {
            "content-type": img.mediaType,
            "cache-control": "private, max-age=3600",
            "x-content-type-options": "nosniff",
          },
        });
      }),
    },

    // ── 말 걸기와 키 입력 ────────────────────────────────────────────────────────────────────────
    "/api/file": {
      POST: guarded(async (req) => {
        if (readonly) return json({ error: say(READONLY_TEXT, langOf(req)), code: "readonly" }, 403);
        const url = new URL(req.url);
        try {
          if (!(await world.has("agent", url.searchParams.get("pane") ?? ""))) return json({ error: say(L("지금 herdr 에 없는 에이전트입니다.", "That agent no longer exists in herdr."), langOf(req)) }, 404);
        } catch (e) {
          return herdrDown(e, req);
        }
        const tooBig = (image: boolean) => {
          const mb = (image ? MAX_IMAGE_BYTES : MAX_FILE_BYTES) / 1024 / 1024;
          const text = image ? L(`이미지가 너무 큽니다(최대 ${mb}MB).`, `The image is too large (max ${mb}MB).`) : L(`파일이 너무 큽니다(최대 ${mb}MB).`, `The file is too large (max ${mb}MB).`);
          return json({ error: say(text, langOf(req)), code: "too_large" }, 413);
        };
        if (Number(req.headers.get("content-length") ?? 0) > MAX_FILE_BYTES) return tooBig(false);
        const bytes = new Uint8Array(await req.arrayBuffer());
        if (bytes.length === 0) return json({ error: say(L("빈 파일은 붙일 수 없습니다.", "Empty files cannot be attached."), langOf(req)), code: "empty" }, 400);
        const image = isImage(bytes);
        if (bytes.length > (image ? MAX_IMAGE_BYTES : MAX_FILE_BYTES)) return tooBig(image);
        try {
          return json({ ok: true, ...(await saveFile(bytes, url.searchParams.get("name") ?? "")) });
        } catch (e) {
          return json({ error: say(L(`파일을 저장하지 못했습니다: ${(e as Error).message}`, `Could not save the file: ${(e as Error).message}`), langOf(req)) }, 500);
        }
      }),
    },
    "/api/prompt": mutate(async (body) => {
      const paneId = text(body, "paneId");
      const snap = await needSnap("agent", paneId, true);
      const pane = snap.agents.find((p) => p.pane_id === paneId);
      let prompt = text(body, "text", MAX_TEXT);
      const isTwin = pane?.agent === "agy" && world.isTwin(paneId);
      // 새로 고쳐지기 전의 옛 화면은 붙인 것을 images 로 보낸다.
      const ids = Array.isArray(body.files) ? body.files : Array.isArray(body.images) ? body.images : [];
      if (ids.length > MAX_FILES) throw new Reject(L(`파일은 한 번에 ${MAX_FILES}개까지 보낼 수 있습니다.`, `You can send up to ${MAX_FILES} files at once.`), 400);
      const files: Array<{ path: string; image: boolean }> = [];
      for (const id of ids) files.push((typeof id === "string" && (await filePath(id))) || reject(L("붙인 파일을 찾지 못했습니다. 다시 붙여 주세요.", "The attached file is gone. Attach it again."), 400));
      if (!prompt.trim() && files.length === 0) throw new Reject(L("보낼 말이 비어 있습니다.", "There is nothing to send."), 400);
      if (!pane && world.shellStatus?.(paneId) === "blocked") {
        throw new Reject(L("에이전트가 질문에 대한 답을 기다리는 중입니다.", "The agent is waiting for an answer to its question."), 409, "agent_blocked");
      }
      let convertedFile = false;
      // 모바일 키보드·모달·구버전 탭 등 어떤 경로로든 긴 평문이 들어오면 서버가 직접 .txt 파일로 저장해 PTY 병목을 막는다.
      // 맨 앞이 슬래시 스킬 호출이면 스킬 토큰은 파일 밖으로 남겨 호출이 깨지지 않게 한다.
      if (isLargeText(prompt)) {
        if (pane?.agent_status === "blocked") throw new Reject(L("에이전트가 질문에 대한 답을 기다리는 중입니다.", "The agent is waiting for an answer to its question."), 409, "agent_blocked");
        await refuseIfAsking(paneId);
        const split = splitLargeSlashPrompt(prompt);
        const saved = await saveFile(ENCODER.encode(split ? split.body : prompt), "pasted-prompt.txt");
        const resolved = await filePath(saved.id);
        if (resolved) {
          files.push(resolved);
          prompt = split ? split.prefix : "";
          convertedFile = true;
        }
      }
      let sentText = prompt;
      if (files.length === 0) {
        sentText = await deliver(paneId, isTwin ? withTwinPrefix(prompt) : prompt, pane, { allowShell: true });
      } else {
        // 질문에 막혀 있으면 붙여넣은 경로가 대화상자로 들어간다. agent.prompt 가 거절하는 것과 같은 이유로 먼저 막는다.
        if (pane?.agent_status === "blocked") throw new Reject(L("에이전트가 질문에 대한 답을 기다리는 중입니다.", "The agent is waiting for an answer to its question."), 409, "agent_blocked");
        await refuseIfAsking(paneId);
        // 경로를 글 끝에 실으면 에이전트가 제 도구로 그 파일을 연다.
        // 단독 `/스킬` 뒤에는 공백 한 칸으로 첫 경로를 이어 슬래시 인자 파싱이 깨지지 않게 한다.
        const withPaths = (paths: string[]): string => {
          if (paths.length === 0) return prompt;
          const head = prompt.trim();
          if (!head) return paths.join("\n");
          const slash = parseLeadingSlash(head);
          if (slash && !slash.inlineArgs && !slash.tail) {
            const [first, ...rest] = paths;
            return rest.length > 0 ? `${head} ${first}\n${rest.join("\n")}` : `${head} ${first}`;
          }
          return [head, ...paths].join("\n");
        };
        if (pane?.agent === "claude") {
          // Claude Code 는 이미지 경로만 붙여넣으면 그 파일을 읽어 [Image #N] 으로 단다. 새 번호가 장수만큼 보인 뒤에만 보낸다 —
          // 붙지 않았다면 입력창이 아닌 무언가(herdr 가 못 알아본 대화상자 등)가 떠 있는 것이라, Enter 가 엉뚱한 것을 누른다.
          const images = files.filter((f) => f.image).map((f) => f.path);
          if (images.length > 0) {
            const beforeImages = claudeComposerState(await herdrTerm(paneId, "visible", 200));
            if (beforeImages !== undefined && composerHasDraftBeforeSend(beforeImages, false)) {
              throw new Reject(DRAFT_ERROR, 409, "composer_draft");
            }
            const marks = async () => new Set((await herdrScreen(paneId)).match(IMAGE_MARK) ?? []);
            const before = await marks();
            for (const path of images) await herdrInput(paneId, path, undefined);
            let attached = false;
            for (const until = Date.now() + IMAGE_ATTACH_MS; !attached && Date.now() < until; ) {
              await Bun.sleep(120);
              attached = [...(await marks())].filter((m) => !before.has(m)).length >= images.length;
            }
            if (!attached) throw new Reject(L("이미지가 에이전트 입력창에 붙지 않았습니다. 터미널 화면을 확인해 주세요.", "The image did not attach to the agent's input. Check the terminal."), 409, "image_not_attached");
          }
          // 이미지가 아닌 파일은 붙임으로 바뀌지 않는다 — 다른 하네스처럼 경로를 글에 싣는다.
          const said = withPaths(files.filter((f) => !f.image).map((f) => f.path));
          if (said.trim()) await deliver(paneId, said, pane, { allowShell: true, allowLeadingImages: images.length > 0 });
          else await herdrInput(paneId, undefined, ["enter"]);
        } else {
          const combined = withPaths(files.map((f) => f.path));
          await deliver(paneId, isTwin ? withTwinPrefix(combined) : combined, pane, { allowShell: true });
        }
      }
      // 지시를 보냈으면 그 전의 완료는 읽은 것이다.
      world.markSeen(paneId, false);
      world.promptSent(paneId, files.length > 0 ? undefined : sentText);
      poke(paneId);
      return convertedFile ? { convertedFile: true } : undefined;
    }),
    // 완료 알림에 쓴 답장. 알림은 한참 뒤에 답할 수 있으므로, 그 완료 뒤로 새 일을 시작했거나 질문에 막혔으면 보내지 않는다.
    "/api/reply": mutate(async (body) => {
      const paneId = text(body, "paneId");
      const ticket = text(body, "ticket");
      const prompt = text(body, "text", MAX_REPLY).trim();
      if (!prompt) throw new Reject(L("보낼 말이 비어 있습니다.", "There is nothing to send."), 400, "empty");
      const snapshot = await fresh();
      if (!snapshot) throw new Reject(L("에이전트의 상태를 읽지 못해 보내지 않았습니다.", "Could not read the agent's status, so this was not sent."), 502);
      const agent = snapshot.agents.find((a) => a.paneId === paneId);
      if (!agent) throw new Reject(NO_PANE, 404);
      if (agent.status !== "done" && agent.status !== "idle")
        throw new Reject(L("그사이 새 일을 시작했거나 확인을 기다리고 있어 보내지 않았습니다.", "It has started something new or is waiting for you, so this was not sent."), 409, "busy");
      // 푸시는 몇 분씩 늦기도 해서, 기기에 남아 있던 지난 알림에 답하기 쉽다. 쉬고 있는데 거절당한 까닭을 알 수 있게 따로 말한다.
      if (!ticket || replied.get(paneId) === ticket || !stillDone(agent, ticket))
        throw new Reject(L("이 알림 뒤에 다른 지시가 있어서 보내지 않았습니다. 가장 새 알림이나 Agent World 에서 답해 주세요.", "Something else was asked after this notification, so this was not sent. Reply from the latest notification or in Agent World."), 409, "stale");
      replied.delete(paneId);
      replied.set(paneId, ticket);
      while (replied.size > MAX_REPLIED) replied.delete(replied.keys().next().value!);
      let sentText = agent.vendor === "agy" && world.isTwin(paneId) ? withTwinPrefix(prompt) : prompt;
      try {
        sentText = await deliver(paneId, sentText, undefined, { allowShell: true });
      } catch (e) {
        // 들어가지 않은 것이 분명할 때만 같은 알림에서 다시 보낼 수 있게 둔다.
        if (e instanceof Reject && e.status !== 504) replied.delete(paneId);
        throw e;
      }
      world.markSeen(paneId, false);
      world.promptSent(paneId, sentText);
      poke(paneId);
    }),
    "/api/keys": mutate(
      async (body) => {
        const paneId = text(body, "paneId");
        // 화면을 읽고 있는 pane 이면 herdr 에 있는지 다시 묻지 않는다 — 글자마다 묻는 만큼 입력이 늦어진다.
        // 그 사이에 닫혔다면 herdr 가 pane_not_found 로 거절한다.
        if (!watched(paneId)) await need("pane", paneId);
        const input = text(body, "text", MAX_TEXT);
        const keys = Array.isArray(body.keys) ? body.keys : [];
        if (keys.length > 64 || keys.some((k) => typeof k !== "string" || k.length === 0 || k.length > 32)) throw new Reject(L("keys 가 올바르지 않습니다.", "keys is not valid."), 400);
        if (!input && keys.length === 0) throw new Reject(L("보낼 입력이 없습니다.", "There is no input to send."), 400);
        // raw 는 제어 문자·이스케이프 시퀀스를 그대로 넣을 때 쓴다(herdr 에 논리 키가 없는 Home, PageUp 등).
        if (body.raw === true) {
          await herdrRaw(paneId, input);
          poke(paneId);
          return;
        }
        // 터미널에 직접 긴 글을 붙여넣은 경우, 대상이 에이전트 pane 이면 파일로 저장해 경로만 주입한다.
        if (input && isLargeText(input) && (await world.has("agent", paneId))) {
          const bytes = ENCODER.encode(input);
          const name = "pasted-terminal.txt";
          const saved = await saveFile(bytes, name);
          const resolved = await filePath(saved.id);
          if (resolved) {
            await herdrInput(paneId, resolved.path, keys as string[]);
            poke(paneId);
            return { convertedFile: { name, size: bytes.length } };
          }
        }
        await herdrInput(paneId, input || undefined, keys as string[]);
        poke(paneId);
      },
      () => {
        clearTimeout(keysRefresh);
        keysRefresh = setTimeout(refresh, KEYS_REFRESH_MS);
      },
      true,
    ),
    // 마우스 올리기 — 전체 화면에서 포인터가 칸을 옮길 때마다 SGR 움직임(버튼 없음, 35)을 보낸다. 실제 터미널(herdr 클라이언트)도
    // 마우스 추적을 켠 앱(Claude Code: ?1003h)에는 움직일 때마다 이것을 넘긴다 — desk-look 질문 카드의 선택지 미리보기와 줄 강조가
    // 이것으로 뜬다. 바이트는 여기서 만든다(좌표만 받는다). 월드 스냅샷은 다시 만들지 않는다 — 에이전트 상태와 상관없다.
    "/api/term/hover": mutate(
      async (body) => {
        const paneId = text(body, "paneId");
        if (!watched(paneId)) await need("pane", paneId);
        const col = Number(body.col);
        const row = Number(body.row);
        if (!Number.isInteger(col) || !Number.isInteger(row) || col < 1 || row < 1 || col > MAX_CELL || row > MAX_CELL) {
          throw new Reject(L("칸 좌표가 올바르지 않습니다.", "The cell position is not valid."), 400);
        }
        await herdrRaw(paneId, `\x1b[<35;${col};${row}M`);
        wake(paneId);
      },
      () => {},
      true,
    ),
    // 위로 넘겨 둔 앱 화면(스크롤백 없는 에이전트)을 맨 아래로. Claude Code(ctrlEnd)는 Ctrl+End 를 보내고,
    // agy 는 화면의 "↓ N lines" 가 사라질 때까지 내린다(agyscroll.ts). 그 밖은 넘긴 쪽 수(pages)보다 조금 더 PageDown 을 보낸다.
    "/api/term/bottom": mutate(
      async (body) => {
        const paneId = text(body, "paneId");
        const snap = watched(paneId) ? undefined : await needSnap("pane", paneId);
        if (body.ctrlEnd === true) await herdrRaw(paneId, CTRL_END);
        else {
          const agent = (snap ?? (await readSnap()).snap).agents.find((p) => p.pane_id === paneId)?.agent ?? "";
          const pages = Math.min(MAX_PAGES, Math.max(0, Math.floor(Number(body.pages) || 0)));
          if (agy.matches(agent)) await agyToBottom(paneId);
          else if (body.wheel === true) await herdrRaw(paneId, CTRL_END);
          else if (pages > 0) await herdrRaw(paneId, PAGE_DOWN.repeat(pages + 2));
        }
        poke(paneId);
      },
      refresh,
      true,
    ),
    // 하던 일 멈추기. 키 단추의 Esc 와 달리 지금 일하는 중일 때만 보낸다 — 질문이 떠 있으면 Esc 는 그 질문을 거절한다.
    // Esc 는 세 하네스(Claude·Codex·agy) 모두 지금 턴을 끊는다. 그래도 일하는 중으로 남는 경우가 둘 있다(Claude 2.1.328 실측):
    //   - 일하는 중에 보내 줄 선 지시가 있으면, 끊는 즉시 그 지시로 새 턴을 시작한다 → Esc 를 한 번 더 눌러 그것도 끊는다.
    //     일하는 중의 Esc 라 두 번 눌러도 되감기 창이 뜨지 않는다(쉬고 있을 때의 Esc 두 번이 되감기다).
    //   - 백그라운드 에이전트가 돌면 턴이 끝나도 제목 스피너가 남는다 → 그 에이전트들을 끈다.
    // 사람이 멈춘 것이라 그 뒤의 완료는 알리지 않는다(stopRequested). 멈추지 못했으면 그 표시를 거둔다.
    "/api/stop": mutate(async (body) => {
      await stopAgentPane(text(body, "paneId"));
    }),
    // 플랜 승인 카드의 "Approve and start"(desk-plan 의 1 키). 키 단추로 1 을 보내는 것과 달리, 카드가 아직 떠 있을 때만
    // 보낸다 — 터미널에서 먼저 답해 카드가 내려간 뒤라면 1 이 입력창에 그대로 찍힌다. 보낸 뒤 카드가 내려가는 것까지 본다.
    "/api/plan/approve": mutate(async (body) => {
      const paneId = await need("pane", text(body, "paneId"));
      // 알림의 승인은 한참 뒤에 올 수 있다 — 알림이 가리킨 카드와 그때의 플랜에만 보낸다.
      if (body.card !== undefined) {
        const card = body.card;
        const mtime = body.mtime;
        if (typeof card !== "number" || typeof mtime !== "number") throw new Reject(L("card 와 mtime 은 숫자여야 합니다.", "card and mtime must be numbers."), 400);
        const gone = L("그 플랜 카드는 이미 내려갔거나 플랜이 바뀌었습니다. Agent World 에서 확인해 주세요.", "That plan card is gone or the plan has changed. Check it in Agent World.");
        try {
          if (!(await world.approvePlan(paneId, card, mtime))) throw new Reject(gone, 409, "no_plan");
        } catch (e) {
          if (!(e instanceof AnswerError)) throw e;
          throw new Reject(gone, 409, "no_plan");
        }
        poke(paneId);
        for (const until = Date.now() + PLAN_APPROVE_MS; await world.planCardUp(paneId, card); await Bun.sleep(SUBMIT_POLL_MS)) {
          if (Date.now() > until) throw new Reject(L("승인을 보냈지만 카드가 그대로입니다. 터미널 화면을 확인해 주세요.", "The approval was sent but the card is still up. Check the terminal."), 504, "plan_unconfirmed");
        }
        return;
      }
      if (!(await world.waitingOnPlan(paneId))) throw new Reject(L("승인을 기다리는 플랜이 없습니다. 이미 답했을 수 있습니다.", "No plan is waiting for approval. It may already have been answered."), 409, "no_plan");
      await herdrRaw(paneId, "1");
      poke(paneId);
      for (const until = Date.now() + PLAN_APPROVE_MS; await world.waitingOnPlan(paneId); await Bun.sleep(SUBMIT_POLL_MS)) {
        if (Date.now() > until) throw new Reject(L("승인 키를 보냈지만 카드가 그대로입니다. 터미널 화면을 확인해 주세요.", "The approve key was sent but the card is still up. Check the terminal."), 504, "plan_unconfirmed");
      }
    }),
    // 플랜 카드에 고칠 점을 답한다 — 카드의 글 칸에 적고 Enter 한 것과 같다. 키를 흉내 내지 않고 카드가 답을 기다리는
    // 파이프에 써 넣는다(asking.ts answerPlan). 화면이 읽은 그 카드에만 보내고, 카드가 내려가는(또는 고친 플랜으로 새
    // 카드가 뜨는) 것까지 본다.
    "/api/plan/revise": mutate(async (body) => {
      const paneId = await need("pane", text(body, "paneId"));
      const card = body.card;
      const wish = text(body, "text", MAX_REVISE).trim();
      if (typeof card !== "number") throw new Reject(L("card 는 숫자여야 합니다.", "card must be a number."), 400);
      if (!wish) throw new Reject(L("고칠 점을 적어 주세요.", "Write what to change."), 400, "empty");
      const gone = L("그 플랜 카드는 이미 내려갔습니다. 터미널에서 먼저 답했거나 플랜이 바뀌었을 수 있습니다.", "That plan card is gone. It may have been answered in the terminal or the plan changed.");
      let sent: { log?: string; from: number } | false;
      try {
        sent = await world.revisePlan(paneId, card, wish);
      } catch (e) {
        if (!(e instanceof AnswerError)) throw e;
        if (e.reason === "too_long") throw new Reject(L("고칠 점이 너무 깁니다.", "That is too long."), 400, "too_long");
        throw new Reject(e.reason === "gone" ? gone : L("고칠 점을 다 보내지 못했습니다. 터미널 화면을 확인해 주세요.", "Could not send all of it. Check the terminal."), 409, "no_plan");
      }
      if (!sent) throw new Reject(gone, 409, "no_plan");
      poke(paneId);
      for (const until = Date.now() + PLAN_APPROVE_MS; await world.planCardUp(paneId, card); await Bun.sleep(SUBMIT_POLL_MS)) {
        if (Date.now() > until) throw new Reject(L("고칠 점을 보냈지만 카드가 그대로입니다. 터미널 화면을 확인해 주세요.", "The changes were sent but the card is still up. Check the terminal."), 504, "plan_unconfirmed");
      }
      // 카드가 내려간 것만으로는 닿았는지 모른다 — desk-plan 이 답을 알아보지 못하면 취소로 거절해도 카드는 내려간다.
      const unknown = L("카드는 내려갔지만 Claude 가 고칠 점을 받았는지 확인하지 못했습니다. 터미널 화면을 확인해 주세요.", "The card closed, but it could not be confirmed that Claude got the changes. Check the terminal.");
      if (!sent.log) throw new Reject(unknown, 502, "plan_unconfirmed");
      for (const until = Date.now() + REVISE_LANDED_MS; ; await Bun.sleep(SUBMIT_POLL_MS)) {
        const landed = await world.reviseLanded(sent.log, sent.from, wish);
        if (landed === "yes") return;
        if (landed === "no") throw new Reject(L("카드는 내려갔지만 고칠 점이 Claude 에 전해지지 않았습니다. desk-plan 이 답을 알아보지 못했을 수 있습니다.", "The card closed, but Claude did not get the changes. desk-plan may not have understood the answer."), 502, "plan_lost");
        if (Date.now() > until) throw new Reject(unknown, 502, "plan_unconfirmed");
      }
    }),
    // 알림에서 질문 카드에 답한다. replies 는 앞 질문부터 차례로 쓴 글 — 아직 남은 질문이 있거나 알 수 없는 답이면 다음에 물을 것을
    // 돌려주고(카드에는 아무것도 보내지 않는다), 모두 찼으면 카드의 파이프에 한꺼번에 답한다.
    "/api/ask": mutate(async (body) => {
      const paneId = await need("pane", text(body, "paneId"));
      const card = body.card;
      const replies = body.replies;
      const lang = body.lang === "en" ? "en" : "ko";
      const where = text(body, "where", 200);
      if (typeof card !== "number") throw new Reject(L("card 는 숫자여야 합니다.", "card must be a number."), 400);
      if (!Array.isArray(replies) || replies.length === 0 || !replies.every((r): r is string => typeof r === "string" && r.length <= MAX_REPLY)) throw new Reject(L("답이 없거나 너무 깁니다.", "The answer is missing or too long."), 400);
      const asked = await world.askCard(paneId);
      if (!asked || asked.card !== card || replies.length > asked.questions.length) throw new Reject(ASK_GONE, 409, "no_ask");
      const answers: Record<string, string> = {};
      for (const [i, reply] of replies.entries()) {
        const q = asked.questions[i]!;
        const read = readAnswer(q, reply);
        if ("problem" in read) return { next: askNotice(asked, replies.slice(0, i), lang, where, say(read.problem, lang)) };
        answers[q.question] = read.answer;
      }
      if (replies.length < asked.questions.length) return { next: askNotice(asked, replies, lang, where) };
      return sendAnswers(paneId, card, answers, asked.questions[0]!.question);
    }),
    // 화면의 질문 양식에서 답한다. 화면은 무엇을 골랐는지 알고 보내므로 글을 풀이하지 않고, 카드가 받는 모양인지만 본다.
    "/api/ask/answer": mutate(async (body) => {
      const paneId = await need("pane", text(body, "paneId"));
      const card = body.card;
      if (typeof card !== "number") throw new Reject(L("card 는 숫자여야 합니다.", "card must be a number."), 400);
      const asked = await world.askCard(paneId);
      if (!asked || asked.card !== card) throw new Reject(ASK_GONE, 409, "no_ask");
      const answers = fitAnswers(asked.questions, body.answers);
      if (!answers) throw new Reject(L("답하지 않은 질문이 있거나 답의 모양이 맞지 않습니다.", "A question is unanswered or an answer has the wrong shape."), 400, "bad_answer");
      return sendAnswers(paneId, card, answers, asked.questions[0]!.question);
    }),
    "/api/seen": mutate(
      async (body) => {
        const paneId = await need("pane", text(body, "paneId"));
        return { seen: world.markSeen(paneId, body.undo === true) };
      },
      refresh,
      true,
    ),
    "/api/card/close": mutate(
      async (body) => {
        const paneId = await need("pane", text(body, "paneId"));
        const card = text(body, "card");
        if (card !== "review" && card !== "doc" && card !== "artifact") throw new Reject(L("닫을 수 없는 카드입니다.", "That card cannot be closed."), 400);
        return { closed: world.closeCard(paneId, card, body.undo === true) };
      },
      refresh,
      true,
    ),

    // ── 만들기 ───────────────────────────────────────────────────────────────────────────────────
    "/api/workspace": mutate(async (body) => herdrCreateWorkspace(await directory(text(body, "cwd", 4096)), text(body, "label").trim() || undefined)),
    "/api/worktree": mutate(async (body) => {
      let workspaceId = text(body, "workspaceId");
      let cwd = text(body, "cwd", 4096);
      if (workspaceId) {
        const snap = await needSnap("workspace", workspaceId);
        // herdr 는 워크트리를 저장소의 본체 스페이스에서만 새로 연다(별채에서 시작하면 linked_worktree_source).
        // 별채에서 '워크트리 추가'를 누르면 같은 저장소의 본체 스페이스로, 본체가 닫혀 있으면 저장소 경로로 바꿔 보낸다.
        const spaces = snap.workspaces;
        const from = spaces.find((w) => w.workspace_id === workspaceId)?.worktree;
        if (from?.is_linked_worktree && from.repo_key) {
          const main = spaces.find((w) => w.worktree?.repo_key === from.repo_key && w.worktree?.is_linked_worktree === false);
          if (main) workspaceId = main.workspace_id;
          else if (from.repo_root) {
            workspaceId = "";
            cwd = from.repo_root;
          }
        }
      }
      return herdrCreateWorktree({
        workspaceId: workspaceId || undefined,
        cwd: workspaceId ? undefined : await directory(cwd),
        branch: gitName(text(body, "branch")),
        base: gitName(text(body, "base")),
        label: text(body, "label").trim() || undefined,
        trust: body.trust === true,
      });
    }),
    "/api/tab": mutate(async (body) => herdrCreateTab(await need("workspace", text(body, "workspaceId")), text(body, "label").trim() || undefined)),
    "/api/pane/split": mutate(async (body) => {
      const direction = body.direction === "down" ? "down" : "right";
      return herdrSplit(await need("pane", text(body, "paneId")), direction);
    }),
    "/api/agent/start": mutate(async (body) =>
      startAgentInPane({
        paneId: text(body, "paneId"),
        kind: text(body, "kind", 40),
        name: text(body, "name", 40),
        autoName: body.autoName === true,
        model: text(body, "model", 120),
        effort: text(body, "effort", 20),
        codeMode: body.codeMode === true,
        twin: body.twin === true,
        yolo: body.yolo === true,
        args: Array.isArray(body.args) ? (body.args as string[]) : [],
      }),
    ),
    "/api/twin": mutate(async (body) => {
      const paneId = text(body, "paneId");
      const snap = await needSnap("agent", paneId);
      const pane = snap.agents.find((p) => p.pane_id === paneId);
      if (pane?.agent !== "agy") throw new Reject(L("Twin 모드는 Antigravity 세션에서만 쓸 수 있습니다.", "Twin mode is only available for Antigravity sessions."), 400);
      const twin = body.twin === true;
      world.setTwin(paneId, twin);
      poke(paneId);
      return { twin };
    }),
    "/api/model": mutate(async (body) => {
      const paneId = text(body, "paneId");
      const snap = await needSnap("agent", paneId, true);
      const pane = snap.agents.find((p) => p.pane_id === paneId);
      // 일하는 중에 바꾸는 것은 하네스마다 어떻게 되는지 확인하지 않았다. 턴 사이에만 바꾼다.
      if (pane?.agent_status === "working") throw new Reject(L("일하는 중에는 모델을 바꾸지 않습니다. 이번 일이 끝난 뒤에 바꿔 주세요.", "The model is not switched mid-task. Switch it once this task is done."), 409, "agent_busy");
      if (pane?.agent_status === "blocked") throw new Reject(L("에이전트가 질문에 대한 답을 기다리는 중입니다.", "The agent is waiting for an answer to its question."), 409, "agent_blocked");
      await refuseIfAsking(paneId);
      const switched = await switchModel(paneId, (pane?.agent ?? "").toLowerCase(), text(body, "model", 120), text(body, "effort", 20));
      world.modelSwitched(paneId, switched);
      poke(paneId);
      return { switched: { model: switched.model, effort: switched.effort } };
    }),

    // ── 관리 ─────────────────────────────────────────────────────────────────────────────────────
    "/api/rename": mutate(async (body) => {
      const kind = text(body, "kind") as Kind;
      if (!KINDS.has(kind)) throw new Reject(L("kind 가 올바르지 않습니다.", "kind is not valid."), 400);
      const label = text(body, "label", 120).trim();
      if (kind === "agent" && label && !AGENT_NAME.test(label)) throw new Reject(L("에이전트 이름은 영문 소문자로 시작하고 소문자·숫자·-·_ 만 쓸 수 있습니다.", "An agent name starts with a lowercase letter and may use lowercase letters, digits, - and _."), 400);
      if ((kind === "workspace" || kind === "tab") && !label) throw new Reject(L("이름이 비어 있습니다.", "The name is empty."), 400);
      const id = text(body, "id");
      const snap = await needSnap(kind, id, kind === "agent");
      if (kind === "agent" && !snap.agents.some((p) => p.pane_id === id && p.agent) && world.shellAgent?.(id)) {
        world.renameShellAgent?.(id, label);
        await herdrRename("pane", id, label);
        return;
      }
      await herdrRename(kind, id, label);
      if (kind === "pane") world.named(id, label);
    }),
    "/api/close": mutate(async (body) => {
      const kind = text(body, "kind") as Kind;
      if (!KINDS.has(kind) || kind === "agent") throw new Reject(L("kind 가 올바르지 않습니다.", "kind is not valid."), 400);
      const id = text(body, "id");
      const group = body.group === true;
      const removeWorktree = body.removeWorktree === true;
      // 닫고 나면 무엇이 들어 있었는지 알 수 없다. 방금 열린 pane 도 빠지지 않게 캐시를 거치지 않고 읽는다.
      const snap = await needSnap(kind, id, true);
      return closeAndNotify(snap, kind, id, { group, removeWorktree, force: body.force === true });
    }),

    // ── 폼에 쓰는 읽기 전용 목록 ─────────────────────────────────────────────────────────────────
    "/api/kinds": {
      GET: guarded(async () => {
        try {
          const pathEnv = { PATH: process.env.PATH ?? "" };
          const native = await herdrAgentKinds();
          const seen = new Set(native);
          const kinds = native.map((kind) => ({ kind, installed: Bun.which(kind, pathEnv) !== null }));
          for (const kind of SHELL_FALLBACK_KINDS) {
            if (!seen.has(kind) && Bun.which(kind, pathEnv) !== null) kinds.push({ kind, installed: true });
          }
          return json({ kinds: kinds.sort((a, b) => Number(b.installed) - Number(a.installed)) });
        } catch (e) {
          return json({ error: (e as Error).message }, 502);
        }
      }),
    },
    "/api/models": {
      GET: guarded(async (req) => {
        const kind = new URL(req.url).searchParams.get("kind") ?? "";
        return json((await modelCatalog(kind)) ?? { kind, models: [], efforts: [], live: false });
      }),
    },
    "/api/dirs": {
      GET: guarded(async (req) => {
        const prefix = new URL(req.url).searchParams.get("prefix") ?? "";
        const home = homedir();
        const short = (p: string) => (p === home ? "~" : p.startsWith(`${home}/`) ? `~/${p.slice(home.length + 1)}` : p);
        if (!prefix.trim()) {
          // 아직 아무것도 치지 않았으면 지금 쓰고 있는 폴더들을 권한다.
          const seen = new Set<string>();
          try {
            const { snap } = await readSnap();
            for (const ws of snap.workspaces) if (ws.worktree) seen.add(ws.worktree.repo_root ?? "");
            for (const pane of snap.panes) if (pane.cwd) seen.add(pane.cwd);
          } catch {
            // herdr 가 없으면 권할 것이 없다.
          }
          seen.delete("");
          return json({ dirs: [...seen].filter((p) => !p.includes("/.herdr/worktrees/")).sort().slice(0, 30).map(short) });
        }
        // 경로로 읽을 수 있는 것만 받는다(`~/…`, `/…`). 그 밖의 글자는 서버가 떠 있는 폴더 기준으로 풀려 엉뚱한 곳을 보여 준다.
        if (!/^(~($|\/)|\/)/.test(prefix.trim())) return json({ dirs: [] });
        const full = resolve(expandHome(prefix.trim()));
        // 홈 밖은 훑지 않는다 — 폴더 이름을 알려 주는 창구이므로 범위를 좁게 둔다.
        if (full !== home && !full.startsWith(`${home}/`)) return json({ dirs: [] });
        // 홈 자체(`~`)를 쳤을 때는 홈 안을 보여 준다 — 홈의 부모를 훑으면 다른 계정의 폴더 이름이 나온다.
        const [dir, head] = prefix.endsWith("/") || full === home ? [full, ""] : [dirname(full), basename(full)];
        // 글자로는 홈 안이어도 중간에 낀 심볼릭 링크가 밖을 가리킬 수 있다. 실제 자리로 다시 본다.
        const real = await realpath(dir).catch(() => "");
        const realHome = await realpath(home).catch(() => home);
        if (real !== realHome && !real.startsWith(`${realHome}/`)) return json({ dirs: [] });
        let names: string[];
        try {
          names = await readdir(dir);
        } catch {
          return json({ dirs: [] });
        }
        const hits = names.filter((n) => n.toLowerCase().startsWith(head.toLowerCase()) && (head.startsWith(".") || !n.startsWith("."))).sort();
        const dirs: string[] = [];
        for (const name of hits) {
          if (dirs.length >= 30) break;
          if (await isDir(join(dir, name))) dirs.push(short(join(dir, name)));
        }
        return json({ dirs });
      }),
    },
  };
}
