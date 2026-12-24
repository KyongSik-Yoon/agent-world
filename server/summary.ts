// 어댑터들이 공통으로 채우는 로그 요약과, 그 요약을 다루는 작은 도구들.
import { open } from "node:fs/promises";
import { basename } from "node:path";

import { matchesActivityFilter, toolCategory, type ActivityFilter, type ActivityPage, type ActivityPageItem } from "../shared/activity.ts";
import type { Activity, ActivityKind, AskQuestion, PendingRequest } from "../shared/types.ts";
import type { DocMark } from "./doc.ts";
import { type MrMark, noteMr } from "./mr-mark.ts";
import { type SliceMark, noteSlices } from "./slices.ts";
import type { ReviewMark } from "./review.ts";
import { isLineStart, type LogReader, readLineAt, readRangeFrom } from "./tail.ts";

export const MAX_RECENT = 16;
const MAX_ACTIVITY_CHARS = 220;
const MAX_PROMPT_CHARS = 4000;
export const MAX_REPLY_CHARS = 8000;
/** 마지막 응답 전문(`/api/reply-text`)을 보여 줄 때의 상한. */
export const MAX_FULL_REPLY_CHARS = 128 * 1024;
const MAX_COMMAND_OUTPUT_CHARS = 4000;
/** 활동 하나의 원문을 보여 줄 때의 상한. */
const MAX_DETAIL_CHARS = 64 * 1024;

export interface LogSummary {
  title?: string;
  model?: string;
  effort?: string;
  permissionMode?: string;
  /** Code Mode(실험 기능)로 뜬 세션인가(Claude Code). */
  codeMode?: boolean;
  harnessVersion?: string;
  branch?: string;
  cwd?: string;
  contextTokens?: number;
  contextWindow?: number;
  /** Orchestrator(AGY) 페이즈별 모델 호출 집계. 꼬리 창이 중간에서 시작하면 첫 전환 전 응답을 따로 모아 앞부분 스캔 결과와 합친다. */
  orchPhase?: "planner" | "executor";
  orchBeforeSwitch?: number;
  orchPlannerCalls?: number;
  orchExecutorCalls?: number;
  /** 페이즈마다 마지막으로 응답한 모델 — 되살린 세션에 같은 짝을 다시 거는 데 쓴다. */
  orchPlannerModel?: string;
  orchExecutorModel?: string;
  recent: Activity[];
  lastPrompt?: string;
  /** 그 지시가 로그에 적힌 시각. 로그 밖의 입력 기록과 앞뒤를 견줄 때 쓴다(AGY). */
  lastPromptAt?: string;
  /**
   * 사람이 친 마지막 내장 명령(`/clear`, `/model sonnet`)이나 셸 명령(`!git pull`)과 그 행의 시각. 이런 명령은 지시가 아니라 lastPrompt 를 바꾸지 않으므로,
   * 월드에서 보낸 명령이 닿았는지는 이것으로 확인한다. `/clear` 는 새 로그의 첫 행으로 남는다.
   * output 은 그 명령이 터미널에 찍은 결과다 — 모델의 응답이 아니라서 lastReply 에 넣지 않고(알림·제목·읽기 창이 그것을 쓴다)
   * 명령에 달아 둔다. 그 뒤에 지시나 응답이 오면 지운다. 그래서 output 이 있으면 이 명령이 로그의 가장 새 일이다.
   */
  lastCommand?: { text: string; at: string; output?: string };
  lastReply?: string;
  /** 마지막 응답이 MAX_REPLY_CHARS 에서 잘렸는지. */
  lastReplyTruncated?: boolean;
  /** 마지막 응답을 이루는 로그 행의 바이트 위치들(보통 1개, AGY bookkeeping 이어붙이기는 여러 개). */
  lastReplyPositions?: number[];
  /** 아직 끝나지 않은 응답의 앞부분(AGY). 다음 응답 글이 여기에 이어 붙는다. */
  replyHead?: string;
  /** replyHead 를 이루는 로그 행의 바이트 위치들(AGY). */
  replyHeadPositions?: number[];
  /** 모델이 아직 일하는 중으로 보이는지(사용자 입력 직후이거나 도구 호출이 열려 있음). */
  turnOpen: boolean;
  /** 모델 응답 행을 하나라도 봤는지 — 꼬리 창을 더 키울지 판단한다. */
  sawAssistant: boolean;
  /** 사용자 행에서 지시 원문을 읽었는지. 하네스가 따로 적어 두는 한 줄 요약(Claude 의 last-prompt)만 봤으면 꼬리 창을 키운다. */
  sawPromptRow?: boolean;
  /** 마지막 지시가 일하는 중에 끼워 넣어진 지시(Claude 의 queued_command 첨부)에서 왔다. Claude 가 적는 last-prompt 행은 이것을 모른다. */
  promptQueued?: boolean;
  /**
   * 일하는 중에 보내 줄에 선 것들(Claude 의 queue-operation, 들어온 차례대로). 사람이 보낸 지시 말고도 백그라운드 일의 알림
   * 같은 것이 섞이고, 줄 행에는 누가 보냈는지가 없다 — 그래서 마지막 지시로 삼지 않고, 보낸 지시가 닿았는지 확인하는 데만 쓴다.
   */
  queued?: string[];
  /** 결과를 기다리는 도구 호출들(호출 id → 요청). 결과 행이 오면 지운다. */
  open: Map<string, PendingRequest>;
  /** AGY 가 `ask_question` 으로 띄운 질문 목록과 로그 행 위치(card 식별자). 다음 응답·결과가 오면 비운다. */
  agyAsk?: { card: number; questions: AskQuestion[] };
  /**
   * 이 세션에서 desk-review 가 마지막으로 남긴 리뷰 보고의 자리. 새 보고가 오면 바뀌고, 그 사이의 지시로는 지우지 않는다 —
   * 보고 뒤에 "한글로 요약" 같은 되묻기를 하고 나서 무엇을 고칠지 정하는 일이 흔하다.
   */
  review?: ReviewMark;
  /** 리뷰 보고 호출을 봤지만 아직 결과 행이 오지 않았다. 훅이 거절한(is_error) 호출은 보고가 아니다. */
  reviewCall?: ReviewMark;
  /**
   * desk-look 이 옆 패널에 띄운 마지막 문서(server/doc.ts). 리뷰 보고처럼 다음 문서가 올 때까지 남긴다.
   * docCalls 는 아직 결과 행이 오지 않은 호출들 — 실패한 Write 나 거절된 preview 는 문서가 아니다.
   */
  doc?: DocMark;
  docCalls?: Map<string, DocMark>;
  /**
   * 이 세션이 읽은 마지막 MR·PR, 제목이나 상태만 본 마지막 것, 번호 없이 MR 리뷰를 불러 아직 어느 것인지 모르는지(server/mr-mark.ts),
   * 이 세션이 마지막으로 파일을 고친 시각.
   */
  mr?: MrMark;
  mrSeen?: MrMark;
  mrAsked?: boolean;
  editedAt?: string;
  /** 이 세션이 MR 을 하는 일 단위로 나눈 마지막 답(server/slices.ts). */
  slices?: SliceMark;
  /** 이 세션에 desk-look 이 붙었다고 알리는 행을 봤다. */
  deskLook?: boolean;
  /** 로그의 마지막 사건이 컴팩션(대화 요약)이다 — 그 뒤로 지시도 응답도 없었다. */
  compacted?: boolean;
  /** 사람이 친 `/compact` 를 받았고 그 요약이 아직 적히지 않았다(agy). */
  compactAsked?: boolean;
  /** 사람이 친 `/compact` 가 마지막으로 끝난 로그 행의 자리(agy 의 CHECKPOINT, Claude 의 manual compact_boundary). AgentView.compaction 으로 간다. */
  compaction?: string;
  /** 세션이 백그라운드 전환 등으로 새 세션 id 로 이어졌다(Claude Code 의 continued-in 행). */
  continuedIn?: string;
  /** 지금 읽고 있는 행의 자리와, 그 행에서 지금까지 나온 활동 수. 활동의 ref 를 짓는다. */
  row?: { pos: number; nth: number };
  /** 원문을 다시 읽을 때만: 이 행의 nth 번째 활동의 원문을 여기에 받는다. */
  capture?: { nth: number; text?: string; at?: string };
  /** 마지막 응답 전문을 다시 읽을 때만 true — setReply 가 MAX_FULL_REPLY_CHARS 상한을 쓴다. */
  captureReply?: boolean;
  /** recent 보관 상한 재정의(과거 청크 페이지네이션 시 제한을 풀기 위해 사용). */
  maxRecent?: number;
  /** 현재 청크 앞머리에서 아직 도구 행을 만나지 못한 채 도구 실패 결과만 나온 경우(역방향 청크 경계 전파용). */
  leadingToolError?: boolean;
}

export function emptySummary(): LogSummary {
  return { recent: [], turnOpen: false, sawAssistant: false, open: new Map() };
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

export function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 0) return "…";
  let count = 0;
  let cutAt = 0;
  let i = 0;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    const step = code >= 0xd800 && code <= 0xdbff && i + 1 < text.length && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff ? 2 : 1;
    count += 1;
    if (count === max - 1) cutAt = i + step;
    if (count > max) return `${text.slice(0, cutAt)}…`;
    i += step;
  }
  return text;
}

/**
 * 제목이 지시의 앞머리를 그대로 자른 것이면 말줄임표를 붙인다. Claude Code 는 제목을 짓기 전까지 터미널 제목에 지시의 앞
 * 50칸을 표시 없이 잘라 넣는다 — 그대로 보이면 알림과 목록에서 말이 중간에 끊긴 것처럼 읽힌다. 공백은 빼고 견준다
 * (한 줄로 접을 때 줄바꿈이 사라지기도 한다).
 */
export function markCut(title: string, prompt: string | undefined): string {
  if (!prompt || title.endsWith("…")) return title;
  const bare = (v: string) => v.replace(/\s+/g, "");
  const head = bare(title);
  const whole = bare(prompt);
  return head.length >= 8 && whole.length > head.length && whole.startsWith(head) ? `${title}…` : title;
}

/** 여러 줄 텍스트를 말풍선용 한 줄로 줄인다. */
export function oneLine(text: string, max = MAX_ACTIVITY_CHARS): string {
  if (text.length <= max * 8) return clip(text.replace(/\s+/g, " ").trim(), max);
  // 매우 긴 입력은 전체 정규식 치환을 피하고 앞쪽부터 청크 단위로 공백을 접어 max + 1 글자가 모이면 멈춘다.
  const step = Math.max(256, max * 4);
  let out = "";
  let count = 0;
  let pendingSpace = false;
  for (let pos = 0; pos < text.length; pos += step) {
    const chunk = text.slice(pos, pos + step);
    if (out.length > 0 && /^\s/.test(chunk)) pendingSpace = true;
    const re = /\S+/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(chunk)) !== null) {
      if (out.length > 0 && (pendingSpace || m.index > 0)) {
        out += " ";
        count += 1;
        pendingSpace = false;
        if (count > max) return clip(out, max);
      }
      let word = m[0];
      // 청크 경계에 서러게이트 쌍이 걸렸으면 뒤 반쪽을 함께 당긴다.
      if (m.index + word.length === chunk.length && pos + step < text.length) {
        const lastCode = word.charCodeAt(word.length - 1);
        if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
          const nextCode = text.charCodeAt(pos + step);
          if (nextCode >= 0xdc00 && nextCode <= 0xdfff) {
            word += text[pos + step];
            pos += 1;
          }
        }
      }
      let i = 0;
      while (i < word.length && count <= max) {
        const code = word.charCodeAt(i);
        i += code >= 0xd800 && code <= 0xdbff && i + 1 < word.length && word.charCodeAt(i + 1) >= 0xdc00 && word.charCodeAt(i + 1) <= 0xdfff ? 2 : 1;
        count += 1;
      }
      out += i === word.length ? word : word.slice(0, i);
      if (count > max) return clip(out, max);
    }
    if (out.length > 0 && /\s$/.test(chunk)) pendingSpace = true;
  }
  return clip(out, max);
}

/**
 * 활동이 로그에 적힌 자리("줄의 바이트 위치.그 줄의 몇 번째 활동"). 원문은 이 자리로 다시 읽는다.
 * 활동 객체에 필드로 달지 않는다 — 스냅샷에 실려 매초 휴대폰으로 가는 patch 가 행마다 커진다(주민 하나에 약 290바이트).
 */
const refs = new WeakMap<Activity, string>();

export function refOf(activity: Activity): string | undefined {
  return refs.get(activity);
}

/** ref("pos.nth") 에서 줄 시작 바이트 위치를 꺼낸다. */
export function refPos(ref: string | undefined): number | undefined {
  if (!ref) return undefined;
  const dot = ref.indexOf(".");
  if (dot <= 0) return undefined;
  const pos = Number(ref.slice(0, dot));
  return Number.isInteger(pos) && pos >= 0 ? pos : undefined;
}

/** 리더가 행을 하나 읽기 시작할 때 부른다 — 그 행에서 나오는 활동들이 이 자리를 ref 로 단다. */
export function beginRow(s: LogSummary, pos: number): void {
  s.row = { pos, nth: 0 };
}

/** input: 도구 호출의 입력 그대로. 평소에는 쓰지 않고, 원문을 다시 읽을 때만 풀어 쓴다. */
export function pushActivity(s: LogSummary, kind: ActivityKind, name: string, text: string, at: string, input?: unknown): Activity {
  const row = s.row;
  const nth = row ? row.nth++ : 0;
  if (s.capture?.nth === nth) {
    s.capture.text = kind === "tool" ? fullToolInput(input ?? text) : clip(text, MAX_DETAIL_CHARS);
    s.capture.at = at;
  }
  if (kind === "tool" && toolCategory(name) === "edit") s.editedAt = at;
  noteMr(s, kind, text, input, at);
  if (kind === "text") noteSlices(s, text, at);
  // 생각은 내용이 로그에 남지 않아 "지금 생각 중"이라는 현재 상태(말풍선)로만 쓸모가 있다. 다음 활동이 오면
  // 자리를 넘겨, 활동 로그의 칸을 내용 없는 "생각 중…"이 차지하지 않게 한다.
  if (s.recent[s.recent.length - 1]?.kind === "thinking") s.recent.pop();
  const activity: Activity = { kind, name, text: oneLine(text), at };
  // 생각은 원문이 로그에 남지 않으니 펼칠 것이 없다.
  if (row && kind !== "thinking") refs.set(activity, `${row.pos}.${nth}`);
  s.recent.push(activity);
  const cap = s.maxRecent ?? MAX_RECENT;
  if (s.recent.length > cap) s.recent.splice(0, s.recent.length - cap);
  return activity;
}

/** 가장 최근 도구 활동에 실패 표시를 단다. 청크 맨 앞처럼 아직 도구 행을 만나지 못했으면 미매칭 실패로 남긴다. */
export function markLastToolError(s: LogSummary): void {
  for (let i = s.recent.length - 1; i >= 0; i -= 1) {
    const a = s.recent[i]!;
    if (a.kind === "tool") {
      a.error = true;
      return;
    }
  }
  s.leadingToolError = true;
}

export function setPrompt(s: LogSummary, text: string): void {
  s.lastPrompt = clip(text.trim(), MAX_PROMPT_CHARS);
}

export function setReply(s: LogSummary, text: string, positions?: number[]): void {
  const trimmed = text.trim();
  const limit = s.captureReply ? MAX_FULL_REPLY_CHARS : MAX_REPLY_CHARS;
  const clipped = clip(trimmed, limit);
  s.lastReply = clipped;
  s.lastReplyTruncated = clipped !== trimmed || undefined;
  if (positions && positions.length > 0) s.lastReplyPositions = positions;
  else if (s.row) s.lastReplyPositions = [s.row.pos];
  else s.lastReplyPositions = undefined;
}

// 터미널의 색·굵기 표시(`/context` 의 결과에 섞여 온다).
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

/** 방금 친 명령이 찍은 결과를 그 명령에 단다. 색 표시는 걷어내고, 빈 결과는 달지 않는다. */
export function setCommandOutput(s: LogSummary, raw: string): void {
  if (!s.lastCommand) return;
  const text = raw.replace(ANSI, "").replace(/[ \t]+$/gm, "").replace(/^\n+|\s+$/g, "");
  if (text && text !== "(no content)") s.lastCommand.output = clip(text, MAX_COMMAND_OUTPUT_CHARS);
}

/** 명령 뒤에 지시나 응답이 왔다 — 그 명령의 결과는 더는 가장 새 일이 아니다. */
export function dropCommandOutput(s: LogSummary): void {
  if (s.lastCommand?.output !== undefined) s.lastCommand = { text: s.lastCommand.text, at: s.lastCommand.at };
}

const FILE_KEYS = ["file_path", "path", "notebook_path", "AbsolutePath", "TargetFile", "DirectoryPath", "SearchPath"];
const TEXT_KEYS = ["description", "command", "cmd", "pattern", "query", "url", "prompt", "skill", "subject", "CommandLine", "Query", "Url"];

/** 도구 입력에서 사람이 읽을 한 줄을 고른다 — 파일이면 이름만, 명령이면 설명이나 명령 자체. */
export function summarizeToolInput(input: unknown): string {
  if (typeof input === "string") return oneLine(input);
  if (!isRecord(input)) return "";
  for (const key of TEXT_KEYS) {
    const v = input[key];
    if (typeof v === "string" && v.trim()) return oneLine(v);
    if (Array.isArray(v) && v.every((x) => typeof x === "string")) return oneLine(v.join(" "));
  }
  for (const key of FILE_KEYS) {
    const v = str(input[key]);
    if (v) return basename(v);
  }
  for (const v of Object.values(input)) {
    if (typeof v === "string" && v.trim()) return oneLine(v);
  }
  return "";
}

const DETAIL_ORDER = ["description", "command", "cmd", "CommandLine", ...FILE_KEYS];

/** 도구 입력 전부를 읽을 글로 — 설명을 앞에 두고, 값마다 "키: 값"(여러 줄이면 다음 줄부터). */
export function fullToolInput(input: unknown): string {
  if (typeof input === "string") return clip(input, MAX_DETAIL_CHARS);
  if (!isRecord(input)) return input === undefined || input === null ? "" : clip(JSON.stringify(input, null, 2), MAX_DETAIL_CHARS);
  const entries = Object.entries(input).filter(([, v]) => v !== undefined && v !== null && v !== "");
  // 무엇을 하려는지(설명) → 무엇을 돌리는지(명령) → 어디에(파일) → 나머지 순.
  const rank = (key: string) => {
    const at = DETAIL_ORDER.indexOf(key);
    return at === -1 ? DETAIL_ORDER.length : at;
  };
  entries.sort(([a], [b]) => rank(a) - rank(b));
  const blocks = entries.map(([key, v]) => {
    const value = typeof v === "string" ? v : JSON.stringify(v, null, 2);
    return value.includes("\n") ? `${key}:\n${value}` : `${key}: ${value}`;
  });
  return clip(blocks.join("\n\n"), MAX_DETAIL_CHARS);
}

/**
 * ref 자리에 적힌 활동의 원문. 그 한 줄만 다시 읽어, 같은 리더로 풀어서 그 활동을 찾는다 — 서버는 원문을 들고 있지 않는다.
 * 그 자리의 행이 이제 다른 것이면(파일이 다시 쓰였다) 시각이 어긋나므로 undefined.
 */
export async function activityText(path: string, reader: LogReader<LogSummary>, ref: string, at: string, verifyBoundary = false): Promise<string | undefined> {
  const m = /^(\d+)\.(\d+)$/.exec(ref);
  if (!m) return undefined;
  const pos = Number(m[1]);
  if (verifyBoundary && !(await isLineStart(path, pos))) return undefined;
  const line = await readLineAt(path, pos);
  if (line === undefined) return undefined;
  let row: unknown;
  try {
    row = JSON.parse(line);
  } catch {
    return undefined;
  }
  const s = reader.init();
  s.capture = { nth: Number(m[2]) };
  reader.feed(s, row, pos);
  return s.capture.text !== undefined && s.capture.at === at ? s.capture.text : undefined;
}

/**
 * 마지막 응답을 이루는 로그 행(들)을 다시 읽어 MAX_FULL_REPLY_CHARS 상한으로 전문을 복원한다.
 * 서버 메모리에 긴 응답 전문을 상주시키지 않고 요청 시에만 읽는다.
 */
export async function readFullReply(
  path: string,
  reader: LogReader<LogSummary>,
  positions: readonly number[],
): Promise<{ text: string; truncated: boolean } | undefined> {
  if (positions.length === 0) return undefined;
  const s = reader.init();
  s.captureReply = true;
  for (const pos of positions) {
    const line = await readLineAt(path, pos);
    if (line === undefined) return undefined;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      return undefined;
    }
    reader.feed(s, row, pos);
  }
  if (s.lastReply === undefined) return undefined;
  return { text: s.lastReply, truncated: s.lastReplyTruncated === true };
}

const PAGE_CHUNK_BYTES = 128 * 1024;
const PAGE_MAX_SCAN_BYTES = 8 * 1024 * 1024;
/** 역방향 청크 스캔에서 청크 경계를 넘는 단일 줄을 이어 붙일 때의 메모리 상한. 넘으면 그 줄은 건너뛴다. */
const PAGE_MAX_CARRY_BYTES = 16 * 1024 * 1024;
const PAGE_NEWLINE = 0x0a;

function feedBufferLines(s: LogSummary, reader: LogReader<LogSummary>, buf: Buffer, base: number): void {
  let from = 0;
  while (from < buf.length) {
    let nl = buf.indexOf(PAGE_NEWLINE, from);
    if (nl === -1) nl = buf.length;
    if (nl > from) {
      const line = buf.toString("utf8", from, nl);
      if (!reader.want || reader.want(line)) {
        try {
          reader.feed(s, JSON.parse(line), base + from);
        } catch {
          // 잘린 줄이나 JSON 이 아닌 줄은 건너뛴다.
        }
      }
    }
    from = nl + 1;
  }
}

function feedSingleLine(s: LogSummary, reader: LogReader<LogSummary>, buf: Buffer, pos: number): void {
  if (buf.length === 0) return;
  const line = buf.toString("utf8");
  if (reader.want && !reader.want(line)) return;
  try {
    reader.feed(s, JSON.parse(line), pos);
  } catch {
    // 잘린 줄이나 JSON 이 아닌 줄은 건너뛴다.
  }
}

interface ReverseChunkSlice {
  /** 이 청크에서 처리한 가장 이른 줄 시작 바이트(다음 페이지네이션 경계). */
  base: number;
  /** 청크 내부의 완전한 줄들(Buffer.concat 없이 바로 슬라이스). */
  complete: Buffer;
  /** 청크 끝과 직전 carry 가 합쳐진 경계 단일 줄(있을 때만). */
  boundary?: { pos: number; buf: Buffer };
}

/**
 * `startCursor` 앞쪽을 고정 크기 청크로 역방향 스캔하며 완전한 줄 구간을 내준다.
 * 청크 경계를 여러 번 넘는 초대형 줄은 Buffer[] 에 누적해 O(N²) Buffer.concat 을 방지하고,
 * PAGE_MAX_CARRY_BYTES 를 초과하면 즉시 버려 메모리를 보호한다.
 */
async function* reverseCompleteChunks(
  handle: Awaited<ReturnType<typeof open>>,
  startCursor: number,
  chunkBytes: number,
  maxScanBytes: number,
): AsyncGenerator<ReverseChunkSlice> {
  let cursor = startCursor;
  let scanned = 0;
  /** 역순으로 쌓인 carry 조각들(최신 조각이 앞쪽, 경계 완성 시 한 번만 reverse+concat). */
  let carryParts: Buffer[] = [];
  let carryBytes = 0;
  let carryOverflow = false;

  const pushCarry = (part: Buffer): void => {
    if (carryOverflow || part.length === 0) return;
    if (carryBytes + part.length > PAGE_MAX_CARRY_BYTES) {
      carryOverflow = true;
      carryParts = [];
      carryBytes = 0;
      return;
    }
    carryParts.push(part);
    carryBytes += part.length;
  };

  while (cursor > 0 && (scanned < maxScanBytes || carryBytes > 0 || carryOverflow)) {
    const start = Math.max(0, cursor - chunkBytes);
    const chunk = await readRangeFrom(handle, start, cursor);
    scanned += cursor - start;
    const lastNl = chunk.lastIndexOf(PAGE_NEWLINE);

    if (start > 0 && lastNl === -1) {
      // 청크 전체에 줄바꿈이 없다 — 단일 줄이 여러 청크에 걸쳐 있으므로 배열에만 누적한다.
      // 줄 경계에 닿기 전에는 yield 하지 않아 nextBefore 가 항상 실제 줄 경계에 놓이게 한다.
      pushCarry(chunk);
      cursor = start;
      continue;
    }

    const tailStart = lastNl === -1 ? 0 : lastNl + 1;
    let boundary: { pos: number; buf: Buffer } | undefined;
    if (!carryOverflow) {
      const tailPiece = chunk.subarray(tailStart);
      const total = tailPiece.length + carryBytes;
      if (total > 0 && total <= PAGE_MAX_CARRY_BYTES) {
        carryParts.reverse();
        const parts = tailPiece.length > 0 ? [tailPiece, ...carryParts] : carryParts;
        const buf = parts.length === 1 ? parts[0]! : Buffer.concat(parts, total);
        boundary = { pos: start + tailStart, buf };
      }
    }
    carryParts = [];
    carryBytes = 0;
    carryOverflow = false;

    let base: number;
    let complete: Buffer;
    if (start === 0) {
      base = 0;
      complete = lastNl === -1 ? Buffer.alloc(0) : chunk.subarray(0, lastNl + 1);
    } else {
      const firstNl = chunk.indexOf(PAGE_NEWLINE);
      base = start + firstNl + 1;
      complete = lastNl > firstNl ? chunk.subarray(firstNl + 1, lastNl + 1) : Buffer.alloc(0);
      if (scanned < maxScanBytes || (base === startCursor && firstNl > 0)) {
        if (firstNl > PAGE_MAX_CARRY_BYTES) {
          carryOverflow = true;
        } else if (firstNl > 0) {
          const head = chunk.subarray(0, firstNl);
          carryParts = [firstNl < chunk.length / 2 ? Buffer.from(head) : head];
          carryBytes = firstNl;
        }
      }
    }

    cursor = start;
    if (base === startCursor && complete.length === 0 && !boundary && cursor > 0) continue;
    yield { base, complete, boundary };
  }
}

export interface ReadActivitiesOptions {
  /** 이 바이트 위치보다 앞의 완전한 줄들만 읽는다. */
  before: number;
  limit: number;
  filter?: ActivityFilter;
  chunkBytes?: number;
  maxScanBytes?: number;
}

/**
 * 로그 파일에서 `before` 바이트 앞쪽을 고정 크기 청크로 역방향 스캔해 활동 목록을 한 페이지 돌려준다.
 * 서버 메모리에 과거 로그를 상주시키지 않으며, 요청당 스캔 상한(`maxScanBytes`)을 두어 이벤트 루프를 보호한다.
 * 반환 항목은 최신 것부터 오래된 순이며, `nextBefore` 는 줄 경계에 맞춰 중복·누락 없이 이어진다.
 */
export async function readActivitiesBefore(path: string, reader: LogReader<LogSummary>, opts: ReadActivitiesOptions): Promise<ActivityPage> {
  const limit = Math.max(1, Math.min(100, Math.floor(opts.limit)));
  const chunkBytes = Math.max(4096, opts.chunkBytes ?? PAGE_CHUNK_BYTES);
  const maxScanBytes = Math.max(chunkBytes, opts.maxScanBytes ?? PAGE_MAX_SCAN_BYTES);
  if (!Number.isFinite(opts.before) || opts.before <= 0) {
    return { items: [], nextBefore: null, hasMore: false };
  }

  const handle = await open(path, "r");
  try {
    const info = await handle.stat();
    const startCursor = Math.min(Math.floor(opts.before), info.size);
    if (startCursor <= 0) return { items: [], nextBefore: null, hasMore: false };

    const items: ActivityPageItem[] = [];
    let nextBefore: number | null = startCursor;
    // 역방향 스캔 중 다음(더 최신) 청크 앞머리에서 미매칭된 도구 실패가 있으면 직전(더 과거) 청크의 마지막 도구에 이어 붙인다.
    let carryToolError = false;

    for await (const { base, complete, boundary } of reverseCompleteChunks(handle, startCursor, chunkBytes, maxScanBytes)) {
      if (complete.length > 0 || boundary) {
        const s = reader.init();
        s.maxRecent = Number.POSITIVE_INFINITY;
        if (complete.length > 0) feedBufferLines(s, reader, complete, base);
        if (boundary) feedSingleLine(s, reader, boundary.buf, boundary.pos);

        let appliedCarry = false;
        if (carryToolError) {
          for (let i = s.recent.length - 1; i >= 0; i -= 1) {
            const a = s.recent[i]!;
            if (a.kind === "tool") {
              a.error = true;
              appliedCarry = true;
              break;
            }
          }
        }
        carryToolError = Boolean(s.leadingToolError) || (carryToolError && !appliedCarry);

        const byLine: Array<{ pos: number; list: ActivityPageItem[] }> = [];
        for (const a of s.recent) {
          if (a.kind === "thinking") continue;
          if (opts.filter && !matchesActivityFilter(a, opts.filter)) continue;
          const ref = refOf(a);
          const pos = refPos(ref) ?? base;
          const item: ActivityPageItem = ref ? { ...a, ref } : { ...a };
          const last = byLine[byLine.length - 1];
          if (last && last.pos === pos) last.list.push(item);
          else byLine.push({ pos, list: [item] });
        }

        let stoppedAtLine = false;
        for (let i = byLine.length - 1; i >= 0; i -= 1) {
          const group = byLine[i]!;
          for (let j = group.list.length - 1; j >= 0; j -= 1) {
            items.push(group.list[j]!);
          }
          if (items.length >= limit) {
            nextBefore = group.pos;
            stoppedAtLine = true;
            break;
          }
        }
        if (stoppedAtLine) {
          return { items, nextBefore: nextBefore > 0 ? nextBefore : null, hasMore: nextBefore > 0 };
        }
      }

      nextBefore = base;
    }

    const hasMore = nextBefore !== null && nextBefore > 0;
    return { items, nextBefore: hasMore ? nextBefore : null, hasMore };
  } finally {
    await handle.close();
  }
}

/**
 * 최근 16개 버퍼(entry.tail.state.recent) 밖으로 밀려났지만 클라이언트의 누적 라이브 목록에는 남아 있어 ref 없이
 * 요청된 활동을 파일 끝에서 역방향 청크 스캔으로 찾아 원문을 돌려준다.
 */
export async function findActivityText(
  path: string,
  reader: LogReader<LogSummary>,
  at: string,
  text: string,
  n = 0,
  opts?: { chunkBytes?: number; maxScanBytes?: number },
): Promise<string | undefined> {
  if ((!at && !text) || !Number.isInteger(n) || n < 0) return undefined;
  const chunkBytes = Math.max(4096, opts?.chunkBytes ?? PAGE_CHUNK_BYTES);
  const maxScanBytes = Math.max(chunkBytes, opts?.maxScanBytes ?? PAGE_MAX_SCAN_BYTES);

  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(path, "r");
  } catch {
    return undefined;
  }
  let foundRef: string | undefined;
  try {
    const info = await handle.stat();
    if (info.size <= 0) return undefined;
    let matched = 0;

    for await (const { base, complete, boundary } of reverseCompleteChunks(handle, info.size, chunkBytes, maxScanBytes)) {
      if (complete.length === 0 && !boundary) continue;
      const s = reader.init();
      s.maxRecent = Number.POSITIVE_INFINITY;
      if (complete.length > 0) feedBufferLines(s, reader, complete, base);
      if (boundary) feedSingleLine(s, reader, boundary.buf, boundary.pos);

      for (let i = s.recent.length - 1; i >= 0; i -= 1) {
        const a = s.recent[i]!;
        if (a.kind === "thinking") continue;
        if (a.at !== at || a.text !== text) continue;
        if (matched === n) {
          foundRef = refOf(a);
          break;
        }
        matched += 1;
      }
      if (foundRef) break;
    }
  } finally {
    await handle.close();
  }
  return foundRef ? activityText(path, reader, foundRef, at) : undefined;
}

const MAX_PENDING_CHARS = 2000;
/** 사용자에게 직접 묻는 도구 — 답이 올 때까지 에이전트는 반드시 멈춰 있다. */
const ASKS_USER = /^(AskUserQuestion|ExitPlanMode|ask_user|ask_question|request_user_input)$/;

/** 도구 입력을 줄이지 않고 보여 줄 글로 만든다(승인 전에 무엇을 하려는지 읽을 수 있게). */
function describeToolInput(input: unknown): string {
  if (typeof input === "string") return clip(input, MAX_PENDING_CHARS);
  if (!isRecord(input)) return "";
  const lines: string[] = [];
  const command = input.command ?? input.cmd ?? input.CommandLine;
  if (typeof command === "string") lines.push(command);
  else if (Array.isArray(command)) lines.push(command.join(" "));
  for (const key of FILE_KEYS) {
    const v = str(input[key]);
    if (v) lines.push(v);
  }
  if (typeof input.plan === "string") lines.push(input.plan);
  if (lines.length === 0) {
    for (const [key, v] of Object.entries(input)) if (typeof v === "string" && v.trim()) lines.push(`${key}: ${v}`);
  } else if (typeof input.description === "string") lines.unshift(`# ${input.description}`);
  return clip(lines.join("\n"), MAX_PENDING_CHARS);
}

export function pendingRequest(tool: string, input: unknown, at: string): PendingRequest {
  const request: PendingRequest = { tool, detail: describeToolInput(input), asksUser: ASKS_USER.test(tool), at };
  if (isRecord(input) && Array.isArray(input.questions)) {
    request.questions = input.questions.filter(isRecord).map((q) => ({
      question: str(q.question) ?? "",
      options: (Array.isArray(q.options) ? q.options : [])
        // 선택지는 하네스마다 모양이 다르다 — Claude 는 { label, description }, agy 의 ask_question 은 글 한 줄이다.
        .map((o) => (typeof o === "string" ? { label: o } : isRecord(o) ? { label: str(o.label) ?? "", description: str(o.description) } : undefined))
        .filter((o) => o !== undefined),
    }));
    request.detail = request.questions.map((q) => q.question).join("\n");
  }
  return request;
}

/** 지금 답을 기다리는 요청 — 사용자에게 묻는 것이 있으면 그것, 아니면 가장 최근에 연 도구 호출. */
export function currentPending(s: LogSummary): PendingRequest | undefined {
  if (!s.turnOpen || s.open.size === 0) return undefined;
  const all = [...s.open.values()];
  return all.findLast((r) => r.asksUser) ?? all[all.length - 1];
}
