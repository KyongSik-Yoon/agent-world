// Claude Code: `~/.claude/projects/<slug>/<session>.jsonl`.
//
// slug 는 세션을 시작한 cwd 로 만들어지는데 herdr 가 알려주는 cwd 와 어긋날 수 있다(워크트리로
// 들어간 세션 등). 그래서 slug 를 계산하지 않고 세션 id 로 파일을 찾는다.
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { TailedLog, type LogReader } from "../tail.ts";
import {
  beginRow,
  clip,
  dropCommandOutput,
  emptySummary,
  isRecord,
  markLastToolError,
  num,
  pendingRequest,
  pushActivity,
  setCommandOutput,
  setPrompt,
  setReply,
  str,
  summarizeToolInput,
  type LogSummary,
} from "../summary.ts";
import { REVIEW_FIX_PROMPT } from "../../shared/types.ts";
import { announcesDeskLook, docOfCall } from "../doc.ts";
import { REVIEW_TOOL } from "../review.ts";
import type { Harness, LogFile, Typed } from "./types.ts";

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUBAGENT_LIVE_MS = 20_000;
const SUBAGENT_MISS_MS = 5_000;
/** 비활성으로 전환된 서브에이전트도 이 시간 이내 수정됐던 파일은 저빈도로 재확인한다. */
const SUBAGENT_RECHECK_WINDOW_MS = 30 * 60_000;
const SUBAGENT_DEAD_RECHECK_MS = 5_000;
const SUBAGENT_CACHE_MAX = 300;
const PATH_CACHE_MAX = 500;
const WINDOW_CACHE_MAX = 500;
const WINDOW_MISS_MS = 5_000;
const WINDOW_RECHECK_MS = 30_000;
const TYPED_RECHECK_MS = 400;
const MAX_TYPED = 200;
const MAX_TYPED_CHARS = 120;
const TYPED_CACHE_MAX = 64;
const DISCOVER_CONCURRENCY = 16;
/** 오래된 비활성 프로젝트 파일 전수 재스캔 주기. 새 파일은 디렉터리 mtime 변경으로 즉시 감지한다. */
const FULL_DISCOVER_MS = 5 * 60_000;
/** 침묵 후 재개된 기존 세션 파일(디렉터리 mtime 불변)을 저빈도로 재확인하는 주기와 후보 범위·상한. */
const DORMANT_RECHECK_MS = 25_000;
const DORMANT_WINDOW_MS = 30 * 24 * 60 * 60_000;
const DORMANT_MAX_FILES = 200;

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

async function mapLimited<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  if (items.length === 0) return;
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i]!);
    }
  });
  await Promise.all(workers);
}

function configDir(): string {
  return process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
}

function root(): string {
  return join(configDir(), "projects");
}

// `{"type":"…"` 로 시작하는 행은 대화가 아니라 부기 행이다. 그중 쓸 것만 파싱한다 —
// api-request-blob 같은 행은 수십~수백 KB 라서 JSON 으로 푸는 것 자체가 낭비다.
const BOOKKEEPING = '{"type":"';
const WANTED_BOOKKEEPING = ['{"type":"ai-title"', '{"type":"last-prompt"', '{"type":"permission-mode"', '{"type":"repl-mode"', '{"type":"queue-operation"', '{"type":"continued-in"'];

/** 사용자 행의 텍스트에서 하네스가 끼워 넣은 꼬리표를 걷어낸다. 사람이 친 말이 아니면 빈 문자열. */
function userText(raw: string): string {
  const command = skillCommand(raw);
  if (command) return command;
  if (/^<(local-command-|command-name|command-message|task-notification|bash-input|bash-stdout)/.test(raw.trimStart())) return "";
  // Esc 로 턴을 끊으면 Claude 가 사용자 행으로 남기는 표시. 사람이 친 지시가 아니다.
  if (/^\[Request interrupted by user[^\]]*\]$/.test(raw.trim())) return "";
  return withoutBlocks(raw, "<system-reminder>", "</system-reminder>")
    .replace(/<\/?pasted_content[^>]*>/g, "")
    .trim();
}

/**
 * 빗금으로 부른 스킬(`/herdr 할 일`)은 사용자 행에 친 글 대신 꼬리표로 남는다 — 이름표가 앞이다:
 *   <command-message>herdr</command-message>\n<command-name>/herdr</command-name>\n<command-args>할 일</command-args>
 * 친 그대로(`/herdr 할 일`) 되살린다. `/model`·`/compact` 같은 내장 명령은 `<command-name>` 이 앞에 오고, 월드가 모델을
 * 바꿀 때도 보내므로 지시로 치지 않는다.
 */
function skillCommand(raw: string): string | undefined {
  const text = raw.trimStart();
  if (!text.startsWith("<command-message>")) return undefined;
  const name = /<command-name>(\/[^<\s]+)<\/command-name>/.exec(text)?.[1];
  if (!name) return undefined;
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim();
  return args ? `${name} ${args}` : name;
}

/** 내장 명령(`/clear`, `/model sonnet`)의 사용자 행 — `<command-name>` 이 앞이다. 친 그대로 되살린다. 스킬 꼬리표는 skillCommand. */
function builtinCommand(raw: string): string | undefined {
  const text = raw.trimStart();
  if (!text.startsWith("<command-name>")) return undefined;
  const name = /^<command-name>(\/[^<\s]+)<\/command-name>/.exec(text)?.[1];
  if (!name) return undefined;
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim();
  return args ? `${name} ${args}` : name;
}

/**
 * 느낌표로 돌린 셸 명령(`!git pull`)의 사용자 행 — 친 글 대신 `<bash-input>git pull</bash-input>` 로 남는다. 친 그대로 되살린다.
 * 지시가 아니어서 내장 명령처럼 다룬다. 결과 행(`<bash-stdout>`)은 따로 오고 여기서 걸리지 않는다.
 */
function bashCommand(raw: string): string | undefined {
  const inner = /^<bash-input>([\s\S]*?)<\/bash-input>/.exec(raw.trimStart())?.[1]?.trim();
  return inner ? `!${inner}` : undefined;
}

/**
 * 명령의 결과 행에서 터미널에 찍힌 글을 꺼낸다. 결과 행이 아니면 undefined.
 *   <local-command-stdout>…</local-command-stdout>            빗금 명령(실패하면 stderr)
 *   <bash-stdout>…</bash-stdout><bash-stderr>…</bash-stderr>  느낌표 셸 명령
 * 내장 명령(`/model`)의 결과는 사용자 행으로, 모델에게 가지 않는 명령(`/context`, 플러그인 명령)의 결과는 system 행으로 남는다.
 */
function commandResult(raw: string): string | undefined {
  const text = raw.trim();
  const local = /^<local-command-(stdout|stderr)>([\s\S]*?)<\/local-command-\1>/.exec(text)?.[2];
  if (local !== undefined) return local;
  const bash = /^<bash-stdout>([\s\S]*)<\/bash-stdout>\s*<bash-stderr>([\s\S]*)<\/bash-stderr>$/.exec(text);
  return bash ? [bash[1]!, bash[2]!].filter((v) => v.trim()).join("\n") : undefined;
}

/**
 * 여는 꼬리표와 닫는 꼬리표 사이를 걷어낸다. 닫는 꼬리표가 없으면 그대로 둔다.
 * 정규식의 게으른 되짚기로 하면 닫히지 않은 꼬리표가 많은 긴 글에서 걸리는 시간이 길이의 제곱으로 는다.
 */
function withoutBlocks(text: string, open: string, close: string): string {
  let out = "";
  let from = 0;
  for (;;) {
    const a = text.indexOf(open, from);
    const b = a < 0 ? -1 : text.indexOf(close, a + open.length);
    if (b < 0) return out + text.slice(from);
    out += text.slice(from, a);
    from = b + close.length;
  }
}

/**
 * 컴팩션 요약 행(`isCompactSummary: true`)의 content 에서 앞뒤 재개 안내와 `<system-reminder>` 를 걷어내고 요약 본문만 꺼낸다.
 */
function compactSummary(raw: string): string {
  let body = withoutBlocks(withoutBlocks(raw, "<system-reminder>", "</system-reminder>"), "<analysis>", "</analysis>");
  const marker = "\nSummary:\n";
  const a = body.indexOf(marker);
  if (a >= 0) body = body.slice(a + marker.length);
  else if (body.startsWith("Summary:\n")) body = body.slice("Summary:\n".length);
  const tails = [
    "\nIf you need specific details from before compaction",
    "\nContinue the conversation from where it left off",
    "\nThe messages after this summary are the most recent messages",
  ];
  let cut = -1;
  for (const tail of tails) {
    const idx = body.indexOf(tail);
    if (idx >= 0 && (cut < 0 || idx < cut)) cut = idx;
  }
  if (cut >= 0) body = body.slice(0, cut);
  return body.trim();
}

/** 선택 창의 모델 이름("Sonnet 5.5")을 로그가 쓰는 모델 id("claude-sonnet-5-5")로. 모양이 다르면 이름 그대로 둔다. */
export function claudeModelId(name: string): string {
  return /^[A-Za-z]+ \d+(\.\d+)*$/.test(name) ? `claude-${name.toLowerCase().replace(/[ .]/g, "-")}` : name;
}

/**
 * `/model`·`/effort` 가 남긴 결과 줄. 응답 행은 다음 응답이 와야 새 모델을 적으므로, 바꾼 순간을 여기서 읽는다 —
 * 월드에서 바꿨든 터미널에서 직접 바꿨든.
 *   Set model to `Sonnet 5.5` for this session only with `low` effort
 *   Set model to `Opus 5.5` and saved as your default for new sessions
 *   Set effort level to low (saved as your default for new sessions): …
 *
 * 결과는 방금 친 명령(lastCommand)에도 단다 — `/context` 나 플러그인 명령(`/kickoff status`)처럼 모델에게 가지 않는 명령은
 * 응답 행이 없어, 이것이 화면에 보일 유일한 답이다.
 */
function feedCommandOutput(s: LogSummary, raw: string): void {
  const result = commandResult(raw);
  if (result !== undefined) {
    const clean = result.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").trim();
    // 컴팩션은 화면이 "대화를 요약했습니다" 한 줄로 알린다(AgentView.summarized) — 터미널 단축키 안내("Compacted (ctrl+o …)")를 명령 결과로 또 띄우지 않는다.
    const redundantCompact = s.compacted === true && s.lastCommand?.text.startsWith("/compact") && /^Compacted\b/.test(clean);
    if (!redundantCompact) setCommandOutput(s, result);
  }
  // 결과 행은 이 꼬리표로 시작한다. 지시나 응답 안에 인용된 같은 글이 모델을 바꾸지 않게 맨 앞만 본다.
  const out = /^\s*<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/.exec(raw)?.[1];
  if (!out) return;
  const model = /^Set model to `?([^`\n]+?)`?(?= for | and |$)(?:[^\n]*? with `?(\w+)`? effort)?/m.exec(out);
  if (model) {
    s.model = claudeModelId(model[1]!.trim());
    if (model[2]) s.effort = model[2].toLowerCase();
  }
  const effort = /^Set effort level to `?(\w+)`?/m.exec(out);
  if (effort) s.effort = effort[1]!.toLowerCase();
}

function feedAssistant(s: LogSummary, row: Record<string, unknown>, at: string): void {
  const message = row.message;
  if (!isRecord(message)) return;
  s.sawAssistant = true;
  s.compacted = false;
  const model = str(message.model);
  if (model && model !== "<synthetic>") s.model = model;
  s.effort = str(row.effort) ?? s.effort;
  s.branch = str(row.gitBranch) ?? s.branch;
  s.cwd = str(row.cwd) ?? s.cwd;
  s.harnessVersion = str(row.version) ?? s.harnessVersion;

  const usage = message.usage;
  if (isRecord(usage)) {
    const total = (num(usage.input_tokens) ?? 0) + (num(usage.cache_read_input_tokens) ?? 0) + (num(usage.cache_creation_input_tokens) ?? 0);
    if (total > 0) s.contextTokens = total;
  }

  const content = Array.isArray(message.content) ? message.content : [];
  let calledTool = false;
  const texts: string[] = [];
  for (const part of content) {
    if (!isRecord(part)) continue;
    if (part.type === "text") {
      const text = str(part.text);
      if (text?.trim()) {
        texts.push(text.trim());
        dropCommandOutput(s);
        pushActivity(s, "text", "", text, at);
      }
    } else if (part.type === "thinking") {
      pushActivity(s, "thinking", "", "", at);
    } else if (part.type === "tool_use") {
      calledTool = true;
      const name = str(part.name) ?? "tool";
      pushActivity(s, "tool", name, summarizeToolInput(part.input), at, part.input);
      const id = str(part.id);
      if (id) s.open.set(id, pendingRequest(name, part.input, at));
      if (id && name === REVIEW_TOOL && s.row) s.reviewCall = { pos: s.row.pos, id, at };
      const doc = id ? docOfCall(name, part.input, str(row.cwd), at) : undefined;
      if (id && doc) (s.docCalls ??= new Map()).set(id, doc);
    }
  }
  if (texts.length > 0) setReply(s, texts.join("\n\n"));
  const stop = str(message.stop_reason);
  if (calledTool || stop === "tool_use") s.turnOpen = true;
  else if (stop === "end_turn" || stop === "stop_sequence" || stop === "refusal") {
    s.turnOpen = false;
    s.open.clear();
  }
}

/** 사람이 보낸 지시가 월드 리뷰 창의 '고치게 하기'면 그 보고에 답한 것으로 적는다. 보고 자체는 남긴다. */
function noteReviewReply(s: LogSummary, text: string): void {
  s.reviewCall = undefined;
  // 새 지시가 왔다 — 결과 없이 끊긴 호출은 더 기다리지 않는다.
  s.docCalls = undefined;
  if (s.review && REVIEW_FIX_PROMPT.test(text)) s.review = { ...s.review, sent: true };
}

function feedUser(s: LogSummary, row: Record<string, unknown>, at: string): void {
  if (row.isMeta === true) return;
  // 컴팩션이 남긴 요약문은 사용자 행 모양이지만 사람이 보낸 지시가 아니다. 응답도 아니다 — 마지막 응답은 요약 전의 것으로 두고
  // (길고, 에이전트가 읽으라고 쓴 글이다) 활동 줄에만 원문을 단다.
  if (row.isCompactSummary === true) {
    s.compacted = true;
    const message = row.message;
    const content = isRecord(message) ? message.content : undefined;
    const raw =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content
              .filter((p): p is Record<string, unknown> => isRecord(p) && p.type === "text")
              .map((p) => str(p.text) ?? "")
              .join("\n\n")
          : "";
    const summary = raw ? compactSummary(raw) : "";
    if (summary) {
      dropCommandOutput(s);
      // 바로 앞의 compact_boundary 가 세운 빈 활동 줄을 요약 원문이 달린 이 행의 활동으로 갈아 끼운다.
      for (let i = s.recent.length - 1; i >= 0; i -= 1) {
        const a = s.recent[i]!;
        if (a.kind === "compact" && a.text === "") {
          s.recent.splice(i, 1);
          break;
        }
      }
      pushActivity(s, "compact", "", summary, at);
    }
    return;
  }
  const message = row.message;
  if (!isRecord(message)) return;
  s.cwd = str(row.cwd) ?? s.cwd;
  // 백그라운드 일의 알림처럼 Claude 가 넣은 사용자 행에는 출처가 붙는다(origin.kind: task-notification·plugin·auto-continuation).
  // 지시로 치는 것은 사람(human)과 다른 세션이 보낸 것(peer)뿐이다.
  const kind = isRecord(row.origin) ? row.origin.kind : undefined;
  const human = kind === undefined || kind === "human" || kind === "peer";
  const content = message.content;
  if (typeof content === "string") {
    feedCommandOutput(s, content);
    if (!human) return;
    const command = builtinCommand(content) ?? bashCommand(content);
    if (command) {
      s.lastCommand = { text: command, at };
      return;
    }
    const text = userText(content);
    if (text) {
      setPrompt(s, text);
      dropCommandOutput(s);
      s.promptQueued = false;
      noteReviewReply(s, text);
      s.sawPromptRow = true;
      pushActivity(s, "user", "", text, at);
      s.compacted = false;
      s.turnOpen = true;
      s.open.clear();
    }
    return;
  }
  if (!Array.isArray(content)) return;
  const texts: string[] = [];
  for (const part of content) {
    if (!isRecord(part)) continue;
    if (part.type === "text") {
      const text = userText(str(part.text) ?? "");
      if (text) texts.push(text);
    } else if (part.type === "tool_result") {
      const id = str(part.tool_use_id);
      if (id) s.open.delete(id);
      if (id && id === s.reviewCall?.id) {
        if (part.is_error !== true) s.review = s.reviewCall;
        s.reviewCall = undefined;
      }
      const doc = id ? s.docCalls?.get(id) : undefined;
      if (id && doc) {
        s.docCalls?.delete(id);
        if (part.is_error !== true) s.doc = doc;
      }
      if (part.is_error !== true) continue;
      // 방금 부른 도구가 실패했다 — 가장 최근 도구 활동에 표시한다.
      markLastToolError(s);
    }
  }
  if (texts.length > 0 && human) {
    const text = texts.join("\n\n");
    setPrompt(s, text);
    dropCommandOutput(s);
    s.promptQueued = false;
    noteReviewReply(s, text);
    s.sawPromptRow = true;
    pushActivity(s, "user", "", text, at);
    s.compacted = false;
    s.turnOpen = true;
    s.open.clear();
  }
}

/**
 * `claudeReader.feed()` 가 실제로 읽는 도구 입력 키 모음.
 * `FILE_KEYS` 또는 `command`/`cmd`/`CommandLine` 이 비어 있지 않으면 `summarizeToolInput`·`describeToolInput` 모두
 * 폴백 순회(`Object.values`/`Object.entries`)를 타지 않으므로, 이 집합 밖의 대용량 필드(`content`, `old_string`, `new_string` 등)를
 * 안전하게 덜어낼 수 있다.
 */
const SLIM_TOOL_INPUT_KEYS = new Set([
  "description",
  "command",
  "cmd",
  "pattern",
  "query",
  "url",
  "prompt",
  "skill",
  "subject",
  "CommandLine",
  "Query",
  "Url",
  "file_path",
  "path",
  "notebook_path",
  "AbsolutePath",
  "TargetFile",
  "DirectoryPath",
  "SearchPath",
  "args",
  "code",
  "workdir",
  "Cwd",
  "cwd",
  "plan",
  "questions",
]);
const SLIM_FILE_KEYS = ["file_path", "path", "notebook_path", "AbsolutePath", "TargetFile", "DirectoryPath", "SearchPath"] as const;
const SLIM_CMD_KEYS = ["command", "cmd", "CommandLine"] as const;

function hasDirectToolSummaryKey(input: Record<string, unknown>): boolean {
  for (const k of SLIM_FILE_KEYS) {
    if (str(input[k])) return true;
  }
  for (const k of SLIM_CMD_KEYS) {
    const v = input[k];
    if (typeof v === "string" && v.trim()) return true;
    if (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string") && v.join(" ").trim()) return true;
  }
  return false;
}

function slimToolInput(input: unknown): unknown {
  if (!isRecord(input) || !hasDirectToolSummaryKey(input)) return input;
  let dropped = false;
  for (const k in input) {
    if (Object.hasOwn(input, k) && !SLIM_TOOL_INPUT_KEYS.has(k)) {
      dropped = true;
      break;
    }
  }
  if (!dropped) return input;
  const out: Record<string, unknown> = {};
  for (const k in input) {
    if (Object.hasOwn(input, k) && SLIM_TOOL_INPUT_KEYS.has(k)) out[k] = input[k];
  }
  return out;
}

function slimTextParts(content: readonly unknown[]): Array<{ type: "text"; text: unknown }> {
  const out: Array<{ type: "text"; text: unknown }> = [];
  for (const part of content) {
    if (isRecord(part) && part.type === "text") out.push({ type: "text", text: part.text });
  }
  return out;
}

/**
 * 창 확장 버퍼에 적재하기 전 `claudeReader.feed()` 가 전혀 읽지 않는 대용량 필드
 * (`toolUseResult`, `tool_result.content`, base64 `image`, `thinking.signature`/`thinking`,
 * `Write`/`Edit` 본문, 미사용 `progress`/`attachment` 행 등)를 제거한 경량 사본을 만든다.
 */
function slimClaudeRow(row: unknown): unknown {
  if (!isRecord(row)) return undefined;
  switch (row.type) {
    case "assistant": {
      if (row.isSidechain === true || !isRecord(row.message)) return undefined;
      const message = row.message;
      const rawContent = Array.isArray(message.content) ? message.content : undefined;
      let content: unknown[] | undefined;
      if (rawContent) {
        content = [];
        for (const part of rawContent) {
          if (!isRecord(part)) continue;
          if (part.type === "text") {
            content.push({ type: "text", text: part.text });
          } else if (part.type === "thinking") {
            content.push({ type: "thinking" });
          } else if (part.type === "tool_use") {
            content.push({
              type: "tool_use",
              ...(part.id !== undefined ? { id: part.id } : {}),
              ...(part.name !== undefined ? { name: part.name } : {}),
              ...(part.input !== undefined ? { input: slimToolInput(part.input) } : {}),
            });
          }
        }
      }
      const rawUsage = isRecord(message.usage) ? message.usage : undefined;
      const usage = rawUsage
        ? {
            ...(rawUsage.input_tokens !== undefined ? { input_tokens: rawUsage.input_tokens } : {}),
            ...(rawUsage.cache_read_input_tokens !== undefined ? { cache_read_input_tokens: rawUsage.cache_read_input_tokens } : {}),
            ...(rawUsage.cache_creation_input_tokens !== undefined ? { cache_creation_input_tokens: rawUsage.cache_creation_input_tokens } : {}),
          }
        : undefined;
      return {
        type: "assistant",
        ...(row.timestamp !== undefined ? { timestamp: row.timestamp } : {}),
        ...(row.effort !== undefined ? { effort: row.effort } : {}),
        ...(row.gitBranch !== undefined ? { gitBranch: row.gitBranch } : {}),
        ...(row.cwd !== undefined ? { cwd: row.cwd } : {}),
        ...(row.version !== undefined ? { version: row.version } : {}),
        message: {
          ...(message.model !== undefined ? { model: message.model } : {}),
          ...(message.stop_reason !== undefined ? { stop_reason: message.stop_reason } : {}),
          ...(usage ? { usage } : {}),
          ...(content ? { content } : {}),
        },
      };
    }
    case "user": {
      if (row.isSidechain === true || row.isMeta === true) return undefined;
      const message = row.message;
      if (row.isCompactSummary === true) {
        let compactMsg: Record<string, unknown> | undefined;
        if (isRecord(message)) {
          const content = typeof message.content === "string" ? message.content : Array.isArray(message.content) ? slimTextParts(message.content) : undefined;
          compactMsg = content !== undefined ? { content } : {};
        }
        return {
          type: "user",
          ...(row.timestamp !== undefined ? { timestamp: row.timestamp } : {}),
          isCompactSummary: true,
          ...(compactMsg ? { message: compactMsg } : {}),
        };
      }
      if (!isRecord(message)) return undefined;
      const rawContent = message.content;
      let content: unknown;
      if (typeof rawContent === "string") {
        content = rawContent;
      } else if (Array.isArray(rawContent)) {
        const parts: unknown[] = [];
        for (const part of rawContent) {
          if (!isRecord(part)) continue;
          if (part.type === "text") {
            parts.push({ type: "text", text: part.text });
          } else if (part.type === "tool_result") {
            parts.push({
              type: "tool_result",
              ...(part.tool_use_id !== undefined ? { tool_use_id: part.tool_use_id } : {}),
              ...(part.is_error !== undefined ? { is_error: part.is_error } : {}),
            });
          }
        }
        content = parts;
      }
      const origin = isRecord(row.origin) && row.origin.kind !== undefined ? { kind: row.origin.kind } : undefined;
      return {
        type: "user",
        ...(row.timestamp !== undefined ? { timestamp: row.timestamp } : {}),
        ...(row.cwd !== undefined ? { cwd: row.cwd } : {}),
        ...(origin ? { origin } : {}),
        message: content !== undefined ? { content } : {},
      };
    }
    case "system": {
      if (row.isSidechain === true) return undefined;
      if (row.subtype === "compact_boundary") {
        const meta = isRecord(row.compactMetadata)
          ? {
              ...(row.compactMetadata.postTokens !== undefined ? { postTokens: row.compactMetadata.postTokens } : {}),
              ...(row.compactMetadata.trigger !== undefined ? { trigger: row.compactMetadata.trigger } : {}),
            }
          : undefined;
        return {
          type: "system",
          ...(row.timestamp !== undefined ? { timestamp: row.timestamp } : {}),
          subtype: "compact_boundary",
          ...(meta ? { compactMetadata: meta } : {}),
        };
      }
      if (row.subtype === "local_command") {
        return {
          type: "system",
          ...(row.timestamp !== undefined ? { timestamp: row.timestamp } : {}),
          subtype: "local_command",
          ...(row.content !== undefined ? { content: row.content } : {}),
        };
      }
      return undefined;
    }
    case "ai-title":
      return { type: "ai-title", ...(row.aiTitle !== undefined ? { aiTitle: row.aiTitle } : {}) };
    case "permission-mode":
      return { type: "permission-mode", ...(row.permissionMode !== undefined ? { permissionMode: row.permissionMode } : {}) };
    case "repl-mode":
      return { type: "repl-mode", ...(row.replMode !== undefined ? { replMode: row.replMode } : {}) };
    case "queue-operation":
      return {
        type: "queue-operation",
        ...(row.operation !== undefined ? { operation: row.operation } : {}),
        ...(row.content !== undefined ? { content: row.content } : {}),
      };
    case "attachment": {
      if (row.isSidechain === true || !isRecord(row.attachment)) return undefined;
      const a = row.attachment;
      if (announcesDeskLook(a)) {
        return {
          type: "attachment",
          ...(row.timestamp !== undefined ? { timestamp: row.timestamp } : {}),
          attachment: { type: a.type, addedNames: a.addedNames },
        };
      }
      if (a.type === "queued_command" && isRecord(a.origin) && a.origin.kind === "human") {
        const prompt = Array.isArray(a.prompt) ? slimTextParts(a.prompt) : a.prompt;
        return {
          type: "attachment",
          ...(row.timestamp !== undefined ? { timestamp: row.timestamp } : {}),
          attachment: { type: "queued_command", origin: { kind: "human" }, prompt },
        };
      }
      return undefined;
    }
    case "continued-in":
      return { type: "continued-in", ...(row.continuedInSessionId !== undefined ? { continuedInSessionId: row.continuedInSessionId } : {}) };
    case "last-prompt":
      return { type: "last-prompt", ...(row.lastPrompt !== undefined ? { lastPrompt: row.lastPrompt } : {}) };
    default:
      return undefined;
  }
}

export const claudeReader: LogReader<LogSummary> = {
  init: emptySummary,
  want(line) {
    if (!line.startsWith(BOOKKEEPING)) return true;
    return WANTED_BOOKKEEPING.some((p) => line.startsWith(p));
  },
  slim: slimClaudeRow,
  feed(s, row, pos) {
    beginRow(s, pos);
    if (!isRecord(row)) return;
    const at = str(row.timestamp) ?? "";
    switch (row.type) {
      case "assistant":
        if (row.isSidechain !== true) feedAssistant(s, row, at);
        break;
      case "user":
        if (row.isSidechain !== true) feedUser(s, row, at);
        break;
      case "system": {
        // 컴팩션의 경계. 요약 행(isCompactSummary)보다 먼저, 끝났을 때 적힌다. 사람이 친 `/compact` 면 trigger 가 manual 이고
        // 그 자리를 남겨 화면이 "대화를 요약했습니다"를 알리게 한다(자동 컴팩션은 일하는 도중이라 알리지 않는다).
        // 요약 뒤의 크기(postTokens)도 여기 있다 — 다음 응답까지 컨텍스트 막대가 요약 전 크기로 남지 않게 한다.
        if (row.subtype === "compact_boundary" && row.isSidechain !== true) {
          const meta = isRecord(row.compactMetadata) ? row.compactMetadata : {};
          pushActivity(s, "compact", "", "", at);
          s.contextTokens = num(meta.postTokens) ?? s.contextTokens;
          if (meta.trigger === "manual") s.compaction = String(pos);
          break;
        }
        // `/context` 처럼 모델에게 가지 않는 내장 명령은 사용자 행이 아니라 이 행으로 남는다. 받은 것을 확인하는 데 쓴다.
        const content = row.subtype === "local_command" && row.isSidechain !== true ? str(row.content) : undefined;
        const command = content && builtinCommand(content);
        if (command) s.lastCommand = { text: command, at };
        else if (content) feedCommandOutput(s, content);
        break;
      }
      case "ai-title":
        s.title = str(row.aiTitle) ?? s.title;
        break;
      case "permission-mode":
        s.permissionMode = str(row.permissionMode) ?? s.permissionMode;
        break;
      case "repl-mode":
        // Code Mode(실험 기능)로 뜬 세션만 이 행을 남긴다 — 평범한 세션의 로그에는 없다. 턴마다 다시 적히므로 마지막 것을 따른다.
        s.codeMode = row.replMode === true;
        break;
      case "queue-operation": {
        // 일하는 중에 보낸 지시는 줄에 선다. 받은 그 순간 남는 것은 이 행뿐이다 — 턴 사이에 끼워 넣어지면(absorbed_mid_turn)
        // 사용자 행 없이 첨부(queued_command)로만, 턴이 끝나거나 끊긴 뒤에 나가면(dequeue) 그때 사용자 행으로 남는다.
        // 줄 행에는 보낸 이가 없어(백그라운드 일의 알림도 같은 줄에 선다) 마지막 지시로 삼지 않고 줄로만 들고 있는다.
        const q = (s.queued ??= []);
        const content = str(row.content) ?? "";
        if (row.operation === "enqueue") q.push(content);
        else if (row.operation === "dequeue") q.shift();
        else if (row.operation === "popAll") q.length = 0;
        else if (row.operation === "remove") {
          const i = q.indexOf(content);
          if (i >= 0) q.splice(i, 1);
        }
        // 줄이 끝없이 늘지 않게 — 실제로는 몇 개를 넘지 않는다.
        if (q.length > 20) q.splice(0, q.length - 20);
        break;
      }
      case "attachment": {
        const a = row.attachment;
        if (row.isSidechain !== true && announcesDeskLook(a)) s.deskLook = true;
        if (row.isSidechain === true || !isRecord(a) || a.type !== "queued_command" || !isRecord(a.origin) || a.origin.kind !== "human") break;
        // 이미지를 붙인 지시는 글 하나가 아니라 사용자 행처럼 조각 배열([{type:"text"}, {type:"image"}])로 남는다.
        const parts = Array.isArray(a.prompt) ? a.prompt.filter((p) => isRecord(p) && p.type === "text").map((p) => str(p.text) ?? "") : [str(a.prompt) ?? ""];
        const text = parts
          .map(userText)
          .filter(Boolean)
          .join("\n\n");
        if (!text) break;
        setPrompt(s, text);
        s.promptQueued = true;
        noteReviewReply(s, text);
        pushActivity(s, "user", "", text, at);
        break;
      }
      case "continued-in": {
        // 세션이 백그라운드로 옮겨지며 새 세션 id 로 이어졌다 — 이후 진행은 그 로그에 적힌다.
        const next = str(row.continuedInSessionId);
        if (next && SESSION_ID.test(next)) s.continuedIn = next;
        break;
      }
      case "last-prompt": {
        // Claude Code 가 직접 적어 두는 마지막 프롬프트(줄바꿈을 지운 한 줄로 잘린 형태). 사용자 행에서 읽은 원문이
        // 같은 프롬프트면 원문을 두고, 다르면(꼬리 창 밖이었다면) 이 값을 쓴다. 공백은 아예 빼고 견준다 — 한 줄로 접을 때
        // 줄바꿈이 사라지기도 해서("[Image #4]\n\n글" → "[Image #4]글") 한 칸으로 접어 견주면 원문이 잘린 한 줄에 덮인다.
        const text = str(row.lastPrompt);
        // 줄 선 지시는 이 행에 적히지 않는다 — 그 앞의 지시가 다시 적혀 방금 받은 지시를 덮는다.
        if (!text || s.promptQueued) break;
        const bare = (v: string) => v.replace(/\s+/g, "");
        const head = bare(text.replace(/…$/, "")).slice(0, 40);
        if (!s.lastPrompt || !bare(s.lastPrompt).startsWith(head)) setPrompt(s, text);
        break;
      }
    }
  },
  // last-prompt 는 줄바꿈을 지우고 잘라 둔 한 줄이라, 지시 원문이 담긴 사용자 행까지 닿아야 준비된 것으로 본다. 로그가
  // 길면 몇 MB 를 더 읽지만 세션마다 처음 한 번뿐이다(그 뒤로는 덧붙은 바이트만 읽는다).
  // 이미 다른 세션으로 이어진(continued-in) 옛 로그는 꼬리 창을 더 키우지 않고 곧장 새 로그로 넘어간다.
  ready: (s) => (s.sawAssistant && s.sawPromptRow === true) || s.continuedIn !== undefined,
};

const pathCache = new Map<string, string>();

/** Claude Code 의 프로젝트 slug 규칙: 영숫자 외 문자를 `-` 로 치환한다. */
export function claudeCwdSlug(cwd: string): string {
  const trimmed = cwd.length > 1 ? cwd.replace(/\/+$/, "") : cwd;
  return trimmed.replace(/[^a-zA-Z0-9]/g, "-");
}

async function findSessionFile(sessionId: string, cwd?: string): Promise<string | null> {
  const base = root();
  const cacheKey = `${base}\0${sessionId}`;
  // 워크트리로 들어가거나 나오면 Claude Code 가 로그를 그 폴더의 slug 아래로 옮긴다 — 기억해 둔 자리에 아직 있는지 보고 쓴다.
  const cached = pathCache.get(cacheKey);
  if (cached) {
    try {
      await stat(cached);
      return cached;
    } catch {
      pathCache.delete(cacheKey);
    }
  }
  // cwd 가 주어지면 해당 slug 폴더를 먼저 1회 stat 해 전체 프로젝트 스캔을 피한다.
  if (cwd) {
    const direct = join(base, claudeCwdSlug(cwd), `${sessionId}.jsonl`);
    try {
      await stat(direct);
      setBounded(pathCache, cacheKey, direct, PATH_CACHE_MAX);
      return direct;
    } catch {
      // 워크트리 등으로 slug 가 어긋난 경우 아래 전체 스캔으로 폴백한다.
    }
  }
  let dirs: string[];
  try {
    dirs = await readdir(base);
  } catch {
    return null;
  }
  let found: string | null = null;
  await mapLimited(dirs, DISCOVER_CONCURRENCY, async (dir) => {
    if (found) return;
    const path = join(base, dir, `${sessionId}.jsonl`);
    try {
      await stat(path);
      found ??= path;
    } catch {
      // 이 프로젝트 폴더에는 없다.
    }
  });
  if (found) setBounded(pathCache, cacheKey, found, PATH_CACHE_MAX);
  return found;
}

/**
 * 문맥 창 크기. 로그에는 쓴 토큰만 있고 창 크기(20만·100만)는 없다. herdr 웹 UI 의 statusLine tee 를 깔아 두었으면,
 * Claude Code 가 statusLine 을 그릴 때마다 세션 파일 `~/.herdr/statusline-context/<프로필>-<세션>.json` 에
 * 모델과 창 크기를 갱신한다(프로필은 Claude 설정 폴더 실경로의 sha256 앞 16자리).
 *
 * 다만 스킬 frontmatter 나 `skill-knobs` 같은 턴 단위 모델 덮어쓰기가 걸리면, 로그의 응답 모델은 덮어쓴 모델이지만
 * statusLine 은 세션 기본 모델을 그대로 보고한다. 모델이 어긋날 때는:
 *   1) `/model` 전환 직후일 수 있으므로 세션 파일 재확인 간격을 5초로 줄이고,
 *   2) 같은 프로필의 다른 statusline 파일에서 그 모델의 창 크기가 한 값으로 확인되면 그 값을 쓰고,
 *   3) 아직 단독 세션으로 본 적 없는 모델이면 이 세션의 live statusLine 창 크기를 그대로 따른다(터미널 상태줄과 같다).
 */
const WINDOW_FILE_MAX = 4096;
const WINDOW_SCAN_MAX = 128;
interface WindowCacheEntry {
  checkedAt: number;
  mtimeMs?: number;
  value: { model: string; window: number } | null;
}
const windows = new Map<string, WindowCacheEntry>();
interface ProfileWindowScan {
  checkedAt: number;
  models: Map<string, number | null>;
}
const profileWindowScans = new Map<string, ProfileWindowScan>();
let profile: string | null | undefined;

function statuslineDir(): string {
  return join(homedir(), ".herdr", "statusline-context");
}

function claudeProfile(): string | null {
  if (profile !== undefined) return profile;
  try {
    const dir = realpathSync(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"));
    profile = createHash("sha256").update(dir).digest("hex").slice(0, 16);
  } catch {
    profile = null;
  }
  return profile;
}

/** `claude-opus-5-5[1m]` 와 `claude-opus-5-5` 를 같은 모델로 본다. */
const baseModel = (model: string): string => model.replace(/\[[^\]]*\]$/, "");

async function parseStatuslineFile(path: string): Promise<{ model: string; window: number } | null> {
  try {
    const body: unknown = JSON.parse(await readFile(path, "utf8"));
    const w = isRecord(body) ? num(body.window) : undefined;
    const m = isRecord(body) ? str(body.model) : undefined;
    if (w && Number.isSafeInteger(w) && w > 0 && m) return { model: m, window: w };
  } catch {
    // 쓰는 중이거나 깨진 파일이면 모르는 것으로 둔다.
  }
  return null;
}

async function readStatusline(
  sessionId: string,
  opts?: { dir?: string; prefix?: string; expectedModel?: string },
): Promise<{ model: string; window: number } | undefined> {
  const prefix = opts?.prefix ?? (SESSION_ID.test(sessionId) ? claudeProfile() : null);
  if (!prefix) return undefined;
  const path = join(opts?.dir ?? statuslineDir(), `${prefix}-${sessionId}.json`);
  const now = Date.now();
  const cached = windows.get(path);
  if (cached) {
    if (cached.value === null) {
      if (now - cached.checkedAt < WINDOW_MISS_MS) return undefined;
    } else {
      const mismatch = Boolean(opts?.expectedModel && baseModel(opts.expectedModel) !== baseModel(cached.value.model));
      if (now - cached.checkedAt < (mismatch ? WINDOW_MISS_MS : WINDOW_RECHECK_MS)) return cached.value;
    }
  }
  let mtimeMs: number;
  try {
    const st = await stat(path);
    if (!st.isFile() || st.size > WINDOW_FILE_MAX) {
      setBounded(windows, path, { checkedAt: now, value: null }, WINDOW_CACHE_MAX);
      return undefined;
    }
    mtimeMs = st.mtimeMs;
  } catch {
    setBounded(windows, path, { checkedAt: now, value: null }, WINDOW_CACHE_MAX);
    return undefined;
  }
  if (cached?.value && cached.mtimeMs === mtimeMs) {
    cached.checkedAt = now;
    return cached.value;
  }
  const value = await parseStatuslineFile(path);
  setBounded(windows, path, { checkedAt: now, mtimeMs, value }, WINDOW_CACHE_MAX);
  return value ?? undefined;
}

async function profileModelWindow(dir: string, prefix: string, model: string): Promise<number | undefined> {
  const key = `${dir}\0${prefix}`;
  const now = Date.now();
  let scan = profileWindowScans.get(key);
  if (!scan || now - scan.checkedAt >= WINDOW_RECHECK_MS) {
    const models = new Map<string, number | null>();
    try {
      const names = (await readdir(dir))
        .filter((n) => n.startsWith(`${prefix}-`) && n.endsWith(".json"))
        .slice(0, WINDOW_SCAN_MAX);
      await mapLimited(names, DISCOVER_CONCURRENCY, async (name) => {
        const path = join(dir, name);
        try {
          const st = await stat(path);
          if (!st.isFile() || st.size > WINDOW_FILE_MAX) return;
        } catch {
          return;
        }
        const entry = await parseStatuslineFile(path);
        if (!entry) return;
        // 정확한 모델 id 로만 묶는다 — `[1m]` 세션이 일반 모델의 기본 창 크기를 덮어쓰지 않게.
        const prev = models.get(entry.model);
        if (prev === undefined) models.set(entry.model, entry.window);
        else if (prev !== entry.window) models.set(entry.model, null);
      });
    } catch {
      // 디렉터리가 없거나 읽지 못하면 빈 캐시로 둔다.
    }
    scan = { checkedAt: now, models };
    setBounded(profileWindowScans, key, scan, 16);
  }
  const known = scan.models.get(model);
  return typeof known === "number" ? known : undefined;
}

interface SubagentFileState {
  mtimeMs: number;
  dead: boolean;
  checkedAt: number;
}

interface SubagentDirCache {
  missingAt?: number;
  dirMtimeMs?: number;
  checkedAt: number;
  lastCount: number;
  files: Map<string, SubagentFileState>;
}
const subagentCache = new Map<string, SubagentDirCache>();

interface ClaudeDiscoverDirState {
  dirMtimeMs: number;
  activeFiles: Map<string, string>;
  dormantFiles: Map<string, { sessionId: string; mtimeMs: number }>;
}

interface ClaudeDiscoverCache {
  base: string;
  lastSinceMs: number;
  fullScannedAt: number;
  dormantCheckedAt: number;
  rootMtimeMs: number;
  dirs: Map<string, ClaudeDiscoverDirState>;
}

let claudeDiscoverCache: ClaudeDiscoverCache | undefined;

/** 테스트에서 discover 캐시를 초기화한다. */
export function resetClaudeDiscoverCacheForTest(): void {
  claudeDiscoverCache = undefined;
}

/**
 * `<session>/subagents/agent-<id>.jsonl` 중 최근 활성 서브에이전트 수를 센다.
 * 20초 이상 침묵해 `dead` 가 된 파일도 최근 30분 이내 수정 이력이 있으면 5초 주기로 재-stat 해 재개 시 다시 감지한다.
 * 유휴(`opts.idle === true`) 세션에서 직전 활성 수가 0이었으면 `SUBAGENT_MISS_MS`(5초) 동안 `stat(dir)` 을 생략한다.
 */
export async function countSubagents(path: string, now = Date.now(), opts?: { idle?: boolean }): Promise<number> {
  const dir = join(path.replace(/\.jsonl$/, ""), "subagents");
  const cached = subagentCache.get(dir);
  if (cached?.missingAt !== undefined && now - cached.missingAt < SUBAGENT_MISS_MS) return 0;
  if (
    opts?.idle === true &&
    cached &&
    cached.missingAt === undefined &&
    cached.lastCount === 0 &&
    now - cached.checkedAt < SUBAGENT_MISS_MS
  ) {
    return 0;
  }

  let dirMtimeMs: number;
  try {
    dirMtimeMs = (await stat(dir)).mtimeMs;
  } catch {
    setBounded(subagentCache, dir, { missingAt: now, checkedAt: now, lastCount: 0, files: new Map() }, SUBAGENT_CACHE_MAX);
    return 0;
  }

  let entry: SubagentDirCache;
  if (!cached || cached.dirMtimeMs !== dirMtimeMs) {
    let names: string[];
    try {
      names = (await readdir(dir)).filter((n) => n.endsWith(".jsonl"));
    } catch {
      setBounded(subagentCache, dir, { missingAt: now, checkedAt: now, lastCount: 0, files: new Map() }, SUBAGENT_CACHE_MAX);
      return 0;
    }
    const files = new Map<string, SubagentFileState>();
    await mapLimited(names, DISCOVER_CONCURRENCY, async (n) => {
      try {
        const mtimeMs = (await stat(join(dir, n))).mtimeMs;
        files.set(n, { mtimeMs, dead: now - mtimeMs >= SUBAGENT_LIVE_MS, checkedAt: now });
      } catch {
        // 사이에 지워진 파일.
      }
    });
    entry = { dirMtimeMs, checkedAt: now, lastCount: 0, files };
    setBounded(subagentCache, dir, entry, SUBAGENT_CACHE_MAX);
  } else {
    entry = cached;
    // 디렉터리가 바뀌지 않았으면 활성 파일과 최근 30분 내 수정됐던 비활성 파일(5초 주기)만 다시 stat 한다.
    const toCheck: string[] = [];
    for (const [name, info] of entry.files) {
      if (!info.dead) {
        toCheck.push(name);
      } else if (now - info.mtimeMs < SUBAGENT_RECHECK_WINDOW_MS && now - info.checkedAt >= SUBAGENT_DEAD_RECHECK_MS) {
        toCheck.push(name);
      }
    }
    await mapLimited(toCheck, DISCOVER_CONCURRENCY, async (n) => {
      try {
        const mtimeMs = (await stat(join(dir, n))).mtimeMs;
        entry.files.set(n, { mtimeMs, dead: now - mtimeMs >= SUBAGENT_LIVE_MS, checkedAt: now });
      } catch {
        entry.files.delete(n);
      }
    });
  }

  let count = 0;
  for (const info of entry.files.values()) {
    if (!info.dead && now - info.mtimeMs < SUBAGENT_LIVE_MS) count += 1;
  }
  entry.checkedAt = now;
  entry.lastCount = count;
  return count;
}

export async function resolveContextWindow(
  sessionId: string,
  model: string | undefined,
  opts?: { dir?: string; prefix?: string },
): Promise<number | undefined> {
  const prefix = opts?.prefix ?? (SESSION_ID.test(sessionId) ? claudeProfile() : null);
  if (!prefix) return undefined;
  const dir = opts?.dir ?? statuslineDir();
  const got = await readStatusline(sessionId, { dir, prefix, expectedModel: model });
  if (got && (!model || baseModel(model) === baseModel(got.model))) return got.window;
  if (model) {
    const known = await profileModelWindow(dir, prefix, model);
    if (known !== undefined) return known;
  }
  return got?.window;
}

async function contextWindow(sessionId: string, model: string | undefined): Promise<number | undefined> {
  return resolveContextWindow(sessionId, model);
}

async function sessionModel(sessionId: string): Promise<string | undefined> {
  return (await readStatusline(sessionId))?.model;
}

// Claude Code 입력 기록(`~/.claude/history.jsonl`). `/goal` 처럼 TUI 안에서만 처리돼 세션 로그에 남지 않는
// 슬래시·셸 명령도 여기에 기록된다. 수신 확인(`lastCommand`)에 쓴다.
interface TypedRow {
  text: string;
  at: number;
  session?: string;
  cwd?: string;
}

function expandPasted(display: string, pasted: unknown): string {
  if (!isRecord(pasted)) return display;
  return display.replace(/\[Pasted text #(\d+)[^\]]*\]/g, (full, id: string) => {
    const entry = pasted[id];
    return isRecord(entry) && typeof entry.content === "string" ? entry.content : full;
  });
}

const typedReader: LogReader<{ rows: TypedRow[] }> = {
  init: () => ({ rows: [] }),
  feed(s, row) {
    if (!isRecord(row)) return;
    const raw = str(row.display);
    const at = num(row.timestamp);
    if (!raw || at === undefined) return;
    const expanded = expandPasted(raw, row.pastedContents).trimStart();
    if (!/^[/!]/.test(expanded)) return;
    const normalized = expanded.replace(/^!\s+/, "!");
    s.rows.push({
      text: clip(normalized, MAX_TYPED_CHARS),
      at,
      session: str(row.sessionId),
      cwd: str(row.project),
    });
    if (s.rows.length > MAX_TYPED) s.rows.splice(0, s.rows.length - MAX_TYPED);
  },
  ready: () => true,
};

let typedLog: { tail: TailedLog<{ rows: TypedRow[] }>; checkedAt: number } | undefined;

async function typedRows(): Promise<{ rows: TypedRow[]; stamp: string }> {
  const path = join(configDir(), "history.jsonl");
  if (typedLog?.tail.path !== path) typedLog = { tail: new TailedLog(path, typedReader), checkedAt: 0 };
  const now = Date.now();
  if (now - typedLog.checkedAt >= TYPED_RECHECK_MS) {
    typedLog.checkedAt = now;
    await typedLog.tail.refresh().catch(() => false);
  }
  const stamp = `${typedLog.tail.path}:${typedLog.tail.mtimeMs}:${typedLog.tail.size}`;
  return { rows: typedLog.tail.state.rows, stamp };
}

const typedCache = new Map<string, { stamp: string; result: Typed | undefined }>();

async function typedFor(
  sessionId: string | undefined,
  cwd: string,
  _last: { prompt?: string; at?: string },
  paneSince = 0,
): Promise<Typed | undefined> {
  const { rows, stamp } = await typedRows();
  const cacheKey = `${sessionId ?? ""}\0${cwd}\0${sessionId ? "" : paneSince}`;
  const cached = typedCache.get(cacheKey);
  if (cached && cached.stamp === stamp) return cached.result;

  let command: Typed["command"];
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const r = rows[i]!;
    if (sessionId) {
      if (r.session !== sessionId) continue;
    } else if (r.cwd !== cwd || r.at < paneSince) {
      continue;
    }
    command = { text: r.text, at: String(r.at) };
    break;
  }
  const result = command ? { command } : undefined;
  setBounded(typedCache, cacheKey, { stamp, result }, TYPED_CACHE_MAX);
  return result;
}

async function scanProjectDir(
  dirPath: string,
  sinceMs: number,
  dormantSinceMs: number,
): Promise<{ activeFiles: Map<string, string>; dormantFiles: Map<string, { sessionId: string; mtimeMs: number }>; found: LogFile[] }> {
  const activeFiles = new Map<string, string>();
  const dormantFiles = new Map<string, { sessionId: string; mtimeMs: number }>();
  const found: LogFile[] = [];
  let names: string[];
  try {
    names = await readdir(dirPath);
  } catch {
    return { activeFiles, dormantFiles, found };
  }
  const candidates = names.filter((name) => name.endsWith(".jsonl") && SESSION_ID.test(name.slice(0, -6)));
  await mapLimited(candidates, DISCOVER_CONCURRENCY, async (name) => {
    const sessionId = name.slice(0, -6);
    const path = join(dirPath, name);
    try {
      const info = await stat(path);
      if (info.mtimeMs >= sinceMs) {
        activeFiles.set(path, sessionId);
        found.push({ sessionId, path, mtimeMs: info.mtimeMs });
      } else if (info.mtimeMs >= dormantSinceMs) {
        dormantFiles.set(path, { sessionId, mtimeMs: info.mtimeMs });
      }
    } catch {
      // 사이에 지워진 파일.
    }
  });
  return { activeFiles, dormantFiles, found };
}

function pruneClaudeDormant(dirs: Map<string, ClaudeDiscoverDirState>, dormantSinceMs: number): void {
  const all: Array<{ dirName: string; path: string; mtimeMs: number }> = [];
  for (const [dirName, state] of dirs) {
    for (const [path, info] of state.dormantFiles) {
      if (info.mtimeMs < dormantSinceMs) state.dormantFiles.delete(path);
      else all.push({ dirName, path, mtimeMs: info.mtimeMs });
    }
  }
  if (all.length <= DORMANT_MAX_FILES) return;
  all.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (let i = DORMANT_MAX_FILES; i < all.length; i += 1) {
    const drop = all[i]!;
    dirs.get(drop.dirName)?.dormantFiles.delete(drop.path);
  }
}

export async function discoverClaude(sinceMs: number, now = Date.now()): Promise<LogFile[]> {
  const base = root();
  const dormantSinceMs = now - DORMANT_WINDOW_MS;
  let rootMtimeMs: number;
  try {
    rootMtimeMs = (await stat(base)).mtimeMs;
  } catch {
    claudeDiscoverCache = undefined;
    return [];
  }

  const needFull =
    !claudeDiscoverCache ||
    claudeDiscoverCache.base !== base ||
    sinceMs < claudeDiscoverCache.lastSinceMs ||
    now - claudeDiscoverCache.fullScannedAt >= FULL_DISCOVER_MS;

  const found: LogFile[] = [];
  if (needFull) {
    let dirNames: string[];
    try {
      dirNames = await readdir(base);
    } catch {
      claudeDiscoverCache = undefined;
      return [];
    }
    const dirs = new Map<string, ClaudeDiscoverDirState>();
    await mapLimited(dirNames, DISCOVER_CONCURRENCY, async (dirName) => {
      const dirPath = join(base, dirName);
      let dirMtimeMs: number;
      try {
        const st = await stat(dirPath);
        if (!st.isDirectory()) return;
        dirMtimeMs = st.mtimeMs;
      } catch {
        return;
      }
      const scanned = await scanProjectDir(dirPath, sinceMs, dormantSinceMs);
      dirs.set(dirName, { dirMtimeMs, activeFiles: scanned.activeFiles, dormantFiles: scanned.dormantFiles });
      found.push(...scanned.found);
    });
    pruneClaudeDormant(dirs, dormantSinceMs);
    claudeDiscoverCache = { base, lastSinceMs: sinceMs, fullScannedAt: now, dormantCheckedAt: now, rootMtimeMs, dirs };
    return found;
  }

  const cache = claudeDiscoverCache!;
  if (cache.rootMtimeMs !== rootMtimeMs) {
    let dirNames: string[];
    try {
      dirNames = await readdir(base);
    } catch {
      claudeDiscoverCache = undefined;
      return [];
    }
    const present = new Set(dirNames);
    for (const existing of [...cache.dirs.keys()]) {
      if (!present.has(existing)) cache.dirs.delete(existing);
    }
    for (const dirName of dirNames) {
      if (!cache.dirs.has(dirName)) cache.dirs.set(dirName, { dirMtimeMs: -1, activeFiles: new Map(), dormantFiles: new Map() });
    }
    cache.rootMtimeMs = rootMtimeMs;
  }

  const rescannedDirs = new Set<string>();
  await mapLimited([...cache.dirs.entries()], DISCOVER_CONCURRENCY, async ([dirName, state]) => {
    const dirPath = join(base, dirName);
    let dirMtimeMs: number;
    try {
      const st = await stat(dirPath);
      if (!st.isDirectory()) {
        cache.dirs.delete(dirName);
        return;
      }
      dirMtimeMs = st.mtimeMs;
    } catch {
      cache.dirs.delete(dirName);
      return;
    }
    // 폴더 mtime 이 바뀌었으면 새 세션 파일이 생겼을 수 있으므로 해당 프로젝트 폴더만 즉시 다시 훑는다.
    if (dirMtimeMs !== state.dirMtimeMs) {
      const scanned = await scanProjectDir(dirPath, sinceMs, dormantSinceMs);
      state.dirMtimeMs = dirMtimeMs;
      state.activeFiles = scanned.activeFiles;
      state.dormantFiles = scanned.dormantFiles;
      rescannedDirs.add(dirName);
      found.push(...scanned.found);
      return;
    }
    if (state.activeFiles.size === 0) return;
    await mapLimited([...state.activeFiles.entries()], DISCOVER_CONCURRENCY, async ([path, sessionId]) => {
      try {
        const info = await stat(path);
        if (info.mtimeMs >= sinceMs) found.push({ sessionId, path, mtimeMs: info.mtimeMs });
        else {
          state.activeFiles.delete(path);
          if (info.mtimeMs >= dormantSinceMs) state.dormantFiles.set(path, { sessionId, mtimeMs: info.mtimeMs });
        }
      } catch {
        state.activeFiles.delete(path);
      }
    });
  });

  // 기존 휴면 세션이 append 로 재개되면 부모 디렉터리 mtime 이 바뀌지 않으므로 25초 주기로 최근 휴면 후보를 재-stat 한다.
  if (now - cache.dormantCheckedAt >= DORMANT_RECHECK_MS) {
    cache.dormantCheckedAt = now;
    const candidates: Array<{ dirName: string; path: string; sessionId: string; mtimeMs: number }> = [];
    for (const [dirName, state] of cache.dirs) {
      if (rescannedDirs.has(dirName)) continue;
      for (const [path, info] of state.dormantFiles) {
        if (state.activeFiles.has(path)) {
          state.dormantFiles.delete(path);
          continue;
        }
        if (info.mtimeMs < dormantSinceMs) {
          state.dormantFiles.delete(path);
          continue;
        }
        candidates.push({ dirName, path, sessionId: info.sessionId, mtimeMs: info.mtimeMs });
      }
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const toCheck = candidates.slice(0, DORMANT_MAX_FILES);
    for (let i = DORMANT_MAX_FILES; i < candidates.length; i += 1) {
      const drop = candidates[i]!;
      cache.dirs.get(drop.dirName)?.dormantFiles.delete(drop.path);
    }
    await mapLimited(toCheck, DISCOVER_CONCURRENCY, async ({ dirName, path, sessionId }) => {
      const state = cache.dirs.get(dirName);
      if (!state) return;
      try {
        const info = await stat(path);
        if (info.mtimeMs >= sinceMs) {
          state.dormantFiles.delete(path);
          state.activeFiles.set(path, sessionId);
          found.push({ sessionId, path, mtimeMs: info.mtimeMs });
        } else if (info.mtimeMs >= dormantSinceMs) {
          state.dormantFiles.set(path, { sessionId, mtimeMs: info.mtimeMs });
        } else {
          state.dormantFiles.delete(path);
        }
      } catch {
        state.dormantFiles.delete(path);
      }
    });
  } else if (rescannedDirs.size > 0) {
    pruneClaudeDormant(cache.dirs, dormantSinceMs);
  }

  cache.lastSinceMs = sinceMs;
  return found;
}

export const claude: Omit<Harness, "resolve"> & { resolve(sessionId: string, cwd?: string): Promise<string | null> } = {
  vendor: "claude",
  matches: (agent) => agent === "claude" || /^claude[-._]/.test(agent),
  reader: claudeReader,
  async resolve(sessionId: string, cwd?: string) {
    if (!SESSION_ID.test(sessionId)) return null;
    return findSessionFile(sessionId, cwd);
  },
  contextWindow,
  sessionModel,
  typed: typedFor,
  async subagents(path, now, opts) {
    return countSubagents(path, now, opts);
  },
  discover(sinceMs) {
    return discoverClaude(sinceMs);
  },
};
