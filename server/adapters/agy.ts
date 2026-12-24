// Antigravity CLI: `~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript_full.jsonl`.
//
// 대화의 정본은 `conversations/<id>.db`(protobuf 스텝)지만, AGY 가 같은 내용을 평문 jsonl 로도
// 적어 둔다. 스텝 하나가 한 행이고 모델·토큰·도구 호출이 그대로 들어 있어 이쪽만 읽는다.
// 곁의 `transcript.jsonl` 은 같은 행들을 줄여 적은 사본이다(도구 호출 인자와 긴 글이 잘리고 `truncated_fields` 가 붙는다).
// 활동의 원문을 펼쳐 보려면 잘리지 않은 쪽을 읽어야 해서 `_full` 을 읽고, 없으면 줄인 쪽으로 물러난다.
// 꼬리만 읽고 이어서 읽으므로 파일이 두 배 커도 읽는 비용은 거의 같다(갱신 한 번 0.16ms 안팎으로 같았다).
// 제목과 서브에이전트의 부모 대화는 로그에 없어서 `conversation_summaries.db` 에서 읽는다.
import { Database } from "bun:sqlite";
import { open, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { agyQuestions } from "../agyask.ts";
import { stateDir, writePrivate } from "../key.ts";
import { agyModelAlias } from "../models.ts";
import { type LogReader, TailedLog } from "../tail.ts";
import { beginRow, clip, emptySummary, isRecord, markLastToolError, num, pendingRequest, pushActivity, setPrompt, setReply, str, summarizeToolInput, type LogSummary } from "../summary.ts";
import { agyStatusPayload } from "../usage.ts";
import type { Harness, LogFile, Typed } from "./types.ts";

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TITLE_TTL_MS = 30_000;
const ROWS_CACHE_MAX = 500;
const TYPED_CACHE_MAX = 200;
const DISCOVER_CONCURRENCY = 16;
/** 오래된 비활성 대화 전수 재스캔 주기. 새 대화는 brain/ mtime 변경으로 즉시 감지한다. */
const FULL_DISCOVER_MS = 5 * 60_000;
/** 침묵 후 재개된 대화나 뒤늦은 로그 생성을 저빈도로 재확인하는 주기와 후보 범위·상한. */
const DORMANT_RECHECK_MS = 25_000;
const DORMANT_WINDOW_MS = 30 * 24 * 60 * 60_000;
const DORMANT_MAX_IDS = 200;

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

function root(): string {
  return process.env.AGY_HOME || join(homedir(), ".gemini", "antigravity-cli");
}

const LOG_NAMES = ["transcript_full.jsonl", "transcript.jsonl"];

/** 이 대화의 로그와 그 상태. 잘리지 않은 쪽이 있으면 그것을 고른다. */
async function findLog(sessionId: string): Promise<{ path: string; mtimeMs: number } | null> {
  const dir = join(root(), "brain", sessionId, ".system_generated", "logs");
  for (const name of LOG_NAMES) {
    const path = join(dir, name);
    try {
      return { path, mtimeMs: (await stat(path)).mtimeMs };
    } catch {
      // 이 이름은 없다 — 다음 것.
    }
  }
  return null;
}

/** 도구 인자는 값마다 JSON 으로 한 번 더 싸여 있다(`"\"git status\""`). 풀 수 있으면 푼다. */
function decodeArgs(args: unknown): Record<string, unknown> {
  if (!isRecord(args)) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (typeof value !== "string") {
      out[key] = value;
      continue;
    }
    try {
      out[key] = JSON.parse(value);
    } catch {
      out[key] = value;
    }
  }
  return out;
}

/** 여는 꼬리표와 닫는 꼬리표 사이를 걷어낸다. 닫는 꼬리표가 없으면 그대로 둔다. */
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

// 로그의 글은 남이 쓴 것이고 길이도 제멋대로다. 꼬리표 사이를 정규식의 게으른 되짚기로 찾으면 닫는 꼬리표가 없는 긴 글에서
// 걸리는 시간이 길이의 세제곱으로 늘어 서버가 몇 초씩 멈춘다. 위치를 찾아 잘라 낸다.
function userRequest(content: string): string {
  const open = "<USER_REQUEST>";
  const a = content.indexOf(open);
  const b = a < 0 ? -1 : content.indexOf("</USER_REQUEST>", a + open.length);
  return (b >= 0 ? content.slice(a + open.length, b) : withoutBlocks(content, "<ADDITIONAL_METADATA>", "</ADDITIONAL_METADATA>")).trim();
}

const TWIN_VALUE_OPTION = /^(?:-t|--thinking|-m|--model|-c|--conv|-d|--device|--wait)(?:=\S+|\s+\S+)(?:\s+|$)/;
const TWIN_FLAG_OPTION = /^(?:--temp|--no-agent)(?:\s+|$)/;

/**
 * 플랜 모드(`/plan `)와 Twin 모드(`/twin `)의 AGY 는 지시마다 앞에 모드 접두사를 붙여 로그와 입력 기록에 남긴다.
 * 명령이 아니라 모드 표시라 떼고 읽는다 — 그대로 두면 보낸 글과 견줄 수 없어 받았는데도 "받은 흔적이 없다"가 뜨고,
 * 입력 기록에서는 슬래시 명령으로 잡혀 줄 선 지시(`queued`)로도 보이지 않는다. `/plan`·`/twin` 만 친 것이나
 * 옵션만 있고 본문이 없는 경우는 명령이라 둔다.
 */
function withoutModeMark(text: string): string {
  const plan = text.match(/^\/plan\s+(?=\S)/);
  if (plan) return text.slice(plan[0].length);
  const twin = text.match(/^\/twin\s+(?=\S)/i);
  if (!twin) return text;
  let rest = text.slice(twin[0].length).trimStart();
  while (rest) {
    const opt = rest.match(TWIN_VALUE_OPTION) ?? rest.match(TWIN_FLAG_OPTION);
    if (!opt) break;
    rest = rest.slice(opt[0].length).trimStart();
  }
  return rest ? rest : text;
}

// ── 문맥 창 크기 ─────────────────────────────────────────────────────────────────────────────
//
// 로그에는 쓴 토큰만 있고 창 크기는 없다. AGY 는 statusLine 스크립트에 `context_window.context_window_size` 를 넘겨 주는데,
// 사용량 칩이 읽는 그 스크립트의 마지막 입력(`/tmp/agy-statusline-<uid>/last-payload.json`)은 마지막으로 그린 대화 하나 것뿐이다.
// 창 크기는 대화가 아니라 모델에 딸려서, 읽을 때마다 모델별로 기억해 두고 로그의 모델이 같은 대화에 쓴다(1.5.14 에서
// Gemini 4 Neon 이 1048576). 대화가 시작되기 전의 입력은 크기가 0 이라 버린다.

/** 같은 모델을 로그는 `gemini-4-neon-high`, statusLine 은 `Gemini Neon (High)`(1.6+) 또는 `Gemini 4 Neon (High)`(1.5)로 적는다. 사고 수준은 창 크기와 상관없어 뗀다. */
const modelKey = (model: string): string =>
  model
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-(low|medium|high|xhigh|max)$/, "")
    .replace(/-tiered$/, "");

/** AGY 1.6+ 는 Gemini 원소 모델 표시명에서 세대 숫자(`4`)를 뺀다(`gemini-4-neon` ↔ `Gemini Neon`). 카탈로그 로드 전 첫 틱에서도 맞도록 보조 키를 둔다. */
const GEMINI_CODENAME = /^gemini-\d+-(hydrogen|helium|argon|neon|carbon)(?=-|$)/;

function altModelKey(key: string): string | undefined {
  const byCatalog = agyModelAlias(key);
  if (byCatalog && byCatalog !== key) return byCatalog;
  if (GEMINI_CODENAME.test(key)) return key.replace(GEMINI_CODENAME, "gemini-$1");
  return undefined;
}

interface SessionWindowEntry {
  modelKey: string | undefined;
  altKey: string | undefined;
  size: number;
}

const seenWindows = new Map<string, number>();
const seenSessionWindows = new Map<string, SessionWindowEntry>();
const WINDOW_PAYLOAD_REFRESH_MS = 15_000;
let windowPayloadCheckedAt = 0;
let windowsLoadedPath: string | undefined;
let windowsLoading: Promise<void> | undefined;

/** 테스트 환경(`AGY_HOME`·`AGENT_WORLD_AGY_PAYLOAD`)에서는 실제 사용자 상태 파일을 건드리지 않는다. */
function agyWindowsFile(): string | undefined {
  if (process.env.AGENT_WORLD_AGY_WINDOWS) return process.env.AGENT_WORLD_AGY_WINDOWS;
  if (process.env.AGENT_WORLD_AGY_PAYLOAD || process.env.AGY_HOME) return undefined;
  return join(stateDir(), "agy-windows.json");
}

async function ensureWindowsLoaded(path: string): Promise<void> {
  if (windowsLoadedPath === path) return;
  windowsLoading ??= readFile(path, "utf8")
    .then((raw) => {
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed)) return;
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === "number" && Number.isSafeInteger(v) && v > 0 && !seenWindows.has(k)) {
          setBounded(seenWindows, k, v, ROWS_CACHE_MAX);
        }
      }
    })
    .catch(() => {})
    .finally(() => {
      windowsLoadedPath = path;
      windowsLoading = undefined;
    });
  await windowsLoading;
}

function recordSeenWindow(key: string, size: number): boolean {
  const changed = seenWindows.get(key) !== size;
  setBounded(seenWindows, key, size, ROWS_CACHE_MAX);
  return changed;
}

function persistSeenWindows(): void {
  const path = agyWindowsFile();
  if (!path) return;
  const body: Record<string, number> = {};
  for (const [k, v] of seenWindows) body[k] = v;
  void writePrivate(path, `${JSON.stringify(body)}\n`).catch(() => {});
}

export function resetAgyWindowCacheForTest(): void {
  seenWindows.clear();
  seenSessionWindows.clear();
  windowPayloadCheckedAt = 0;
  windowsLoadedPath = undefined;
  windowsLoading = undefined;
}

function sameSessionModel(entry: SessionWindowEntry, reqKey: string, reqAlt: string | undefined): boolean {
  if (!entry.modelKey) return true;
  if (entry.modelKey === reqKey || (entry.altKey !== undefined && entry.altKey === reqKey)) return true;
  if (reqAlt !== undefined && (entry.modelKey === reqAlt || entry.altKey === reqAlt)) return true;
  return false;
}

function resolveCachedWindow(sessionId: string, reqKey: string | undefined, reqAlt: string | undefined): number | undefined {
  const sessionEntry = sessionId ? seenSessionWindows.get(sessionId) : undefined;
  // 1) 세션 캐시가 요청 모델(또는 카탈로그·코드네임 별칭)과 일치하면 우선 사용한다.
  if (sessionEntry && (!reqKey || sameSessionModel(sessionEntry, reqKey, reqAlt))) {
    return sessionEntry.size;
  }
  // 2) 모델이 전환돼 세션 캐시의 modelKey 가 다르면 모델별 창 크기 캐시로 폴백한다.
  if (reqKey) {
    const byModel = seenWindows.get(reqKey) ?? (reqAlt !== undefined ? seenWindows.get(reqAlt) : undefined);
    if (byModel !== undefined) return byModel;
  }
  // 3) Orchestrator 세션은 statusLine 모델명("Orchestrator (...)")과 로그의 페이즈 모델명이 구조적으로 다르므로 세션 캐시를 유지한다.
  if (sessionEntry?.modelKey?.includes("orchestrator") || sessionEntry?.altKey?.includes("orchestrator")) {
    return sessionEntry.size;
  }
  return undefined;
}

async function contextWindow(sessionId: string, model: string | undefined): Promise<number | undefined> {
  const wFile = agyWindowsFile();
  if (wFile && windowsLoadedPath !== wFile) await ensureWindowsLoaded(wFile);
  const reqKey = model ? modelKey(model) : undefined;
  const reqAlt = reqKey ? altModelKey(reqKey) : undefined;
  const known = resolveCachedWindow(sessionId, reqKey, reqAlt);
  const now = Date.now();
  // 이미 알고 있는 세션·모델의 창 크기는 매초 payload 파일을 다시 읽지 않고 15초 주기로만 갱신한다.
  if (known !== undefined && now - windowPayloadCheckedAt < WINDOW_PAYLOAD_REFRESH_MS) {
    return known;
  }
  windowPayloadCheckedAt = now;
  const got = await agyStatusPayload();
  if (got) {
    const m = got.body.model;
    const id = isRecord(m) ? (str(m.id) ?? str(m.display_name)) : str(m);
    const ctx = got.body.context_window;
    const size = isRecord(ctx) ? num(ctx.context_window_size) : undefined;
    if (size && Number.isSafeInteger(size) && size > 0) {
      const mKey = id ? modelKey(id) : undefined;
      const mAlt = mKey ? altModelKey(mKey) : undefined;
      let changed = false;
      if (mKey && recordSeenWindow(mKey, size)) changed = true;
      if (mAlt && recordSeenWindow(mAlt, size)) changed = true;
      if (changed) persistSeenWindows();
      const entry: SessionWindowEntry = { modelKey: mKey, altKey: mAlt, size };
      const sid = str(got.body.session_id);
      const cid = str(got.body.conversation_id);
      if (sid) setBounded(seenSessionWindows, sid, entry, ROWS_CACHE_MAX);
      if (cid) setBounded(seenSessionWindows, cid, entry, ROWS_CACHE_MAX);
    }
  }
  const resolved = resolveCachedWindow(sessionId, reqKey, reqAlt);
  if (resolved !== undefined) return resolved;
  if (SESSION_ID.test(sessionId) && (await readConversationOrchestrator(sessionId)) === true) {
    const sizes = new Set<number>();
    for (const [key, value] of seenWindows) {
      if (key.includes("orchestrator")) sizes.add(value);
    }
    if (sizes.size === 1) return sizes.values().next().value;
  }
  return undefined;
}

const PREFIX_CHUNK = 64 * 1024;
const PREFIX_LINE_KEEP = 4 * 1024;
const TYPE_USER_INPUT = Buffer.from('"type":"USER_INPUT"');
const TYPE_SYSTEM_MESSAGE = Buffer.from('"type":"SYSTEM_MESSAGE"');
const TYPE_PLANNER_RESPONSE = Buffer.from('"type":"PLANNER_RESPONSE"');
const MARK_PLAN_OFF = Buffer.from("Plan mode is off:");
const MARK_PLAN_REVIEW = Buffer.from("[plan review]");
const MARK_PLAN_ON = Buffer.from("Plan mode is on:");

/**
 * 긴 AGY 로그가 꼬리 창 중간에서 시작할 때, `0..end` 구간의 Planner/Executor 호출 수와 끝 시점의 페이즈를
 * `JSON.parse` 없이 스트리밍으로 센다. 수 MB 짜리 줄도 앞 4KB 만 들고 나머지는 건너뛰어 메모리를 고정한다.
 */
export async function scanOrchestratorPrefix(
  path: string,
  end: number,
): Promise<{ planner: number; executor: number; phase: "planner" | "executor" }> {
  if (end <= 0) return { planner: 0, executor: 0, phase: "planner" };
  let planner = 0;
  let executor = 0;
  let phase: "planner" | "executor" = "planner";
  const handle = await open(path, "r").catch(() => undefined);
  if (!handle) return { planner, executor, phase };
  try {
    const readBuf = Buffer.allocUnsafe(PREFIX_CHUNK);
    const lineBuf = Buffer.allocUnsafe(PREFIX_LINE_KEEP);
    let lineLen = 0;
    let pos = 0;
    const flushLine = (): void => {
      if (lineLen === 0) return;
      const head = lineBuf.subarray(0, lineLen);
      lineLen = 0;
      if (head.includes(TYPE_USER_INPUT)) {
        phase = "planner";
      } else if (head.includes(TYPE_SYSTEM_MESSAGE)) {
        if (head.includes(MARK_PLAN_OFF)) phase = "executor";
        else if (head.includes(MARK_PLAN_REVIEW) || head.includes(MARK_PLAN_ON)) phase = "planner";
      } else if (head.includes(TYPE_PLANNER_RESPONSE)) {
        if (phase === "executor") executor += 1;
        else planner += 1;
      }
    };
    while (pos < end) {
      const want = Math.min(PREFIX_CHUNK, end - pos);
      const { bytesRead } = await handle.read(readBuf, 0, want, pos);
      if (bytesRead === 0) break;
      let from = 0;
      while (from < bytesRead) {
        const nl = readBuf.subarray(0, bytesRead).indexOf(0x0a, from);
        const stop = nl === -1 ? bytesRead : nl;
        if (stop > from && lineLen < PREFIX_LINE_KEEP) {
          const take = Math.min(stop - from, PREFIX_LINE_KEEP - lineLen);
          readBuf.copy(lineBuf, lineLen, from, from + take);
          lineLen += take;
        }
        if (nl !== -1) {
          flushLine();
          from = nl + 1;
        } else {
          break;
        }
      }
      pos += bytesRead;
    }
    flushLine();
    return { planner, executor, phase };
  } catch {
    return { planner: 0, executor: 0, phase: "planner" };
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * CHECKPOINT 행의 content 에서 사람이 읽을 대화 요약 본문만 꺼낸다.
 * AGY 는 `# Resuming from a compaction ... <summary>...</summary> ... # Conversation Logs ...` 모양으로 적는다.
 * 닫는 꼬리표가 토큰 한도로 잘렸거나 `<summary>` 자체가 없는 경우에도 꼬리 안내만 걷어내고 본문을 남긴다.
 */
function checkpointSummary(content: string): string {
  const open = "<summary>";
  const a = content.indexOf(open);
  let body: string;
  if (a >= 0) {
    const start = a + open.length;
    const b = content.indexOf("</summary>", start);
    body = b >= 0 ? content.slice(start, b) : content.slice(start);
  } else {
    body = content;
  }
  const logs = body.lastIndexOf("\n# Conversation Logs\n");
  if (logs >= 0) body = body.slice(0, logs);
  return body.trim();
}

/** 대화를 요약하는 명령. AGY 는 이것을 지시처럼 USER_INPUT 으로 적는다. */
const COMPACT = /^\/compact(\s|$)/;

/** 일의 진척만 적는 도구. 이것만 부른 응답은 답을 쓰는 도중이다. */
const BOOKKEEPING = "update_steps";

export const agyReader: LogReader<LogSummary> = {
  init: emptySummary,
  feed(s, row, pos) {
    beginRow(s, pos);
    if (!isRecord(row)) return;
    const at = str(row.created_at) ?? "";
    const content = str(row.content) ?? "";
    switch (row.type) {
      case "USER_INPUT": {
        s.orchPhase = "planner";
        const text = withoutModeMark(userRequest(content));
        if (!text) break;
        s.compacted = false;
        // `/compact` 는 지시가 아니라 명령이다 — 마지막 지시를 덮지 않는다(Claude 의 내장 명령처럼). 친 것은 활동에 남긴다.
        // 이 행은 컴팩션을 시작할 때 적히고, 끝나면 요약 행(CHECKPOINT)이 적힌다.
        s.compactAsked = COMPACT.test(text);
        if (!s.compactAsked) {
          setPrompt(s, text);
          s.lastPromptAt = at;
        }
        pushActivity(s, "user", "", text, at);
        s.turnOpen = true;
        s.open.clear();
        s.agyAsk = undefined;
        s.replyHead = undefined;
        s.replyHeadPositions = undefined;
        break;
      }
      case "CHECKPOINT": {
        // 컴팩션이 끝나 요약이 적혔다. 일하는 도중의 자동 컴팩션도 같은 행이지만 뒤에 응답이 이어진다.
        // 사람이 친 `/compact` 의 끝이면 그 턴도 끝났다 — 그 자리를 남겨 화면이 알리게 한다.
        s.compacted = true;
        s.replyHead = undefined;
        s.replyHeadPositions = undefined;
        // 요약은 응답이 아니다 — 마지막 응답은 요약 전의 것으로 두고 활동 줄에만 원문을 단다.
        const summary = checkpointSummary(content);
        pushActivity(s, "compact", "", summary, at);
        if (s.compactAsked) {
          s.compactAsked = false;
          s.compaction = String(pos);
          s.turnOpen = false;
          s.open.clear();
          s.agyAsk = undefined;
        }
        break;
      }
      case "SYSTEM_MESSAGE": {
        if (content.includes("Plan mode is off:")) s.orchPhase = "executor";
        else if (content.includes("[plan review]") || content.includes("Plan mode is on:")) s.orchPhase = "planner";
        break;
      }
      case "PLANNER_RESPONSE": {
        s.sawAssistant = true;
        s.compacted = false;
        s.model = str(row.model) ?? s.model;
        if (s.orchPhase === "executor") {
          s.orchExecutorCalls = (s.orchExecutorCalls ?? 0) + 1;
          s.orchExecutorModel = s.model;
        } else if (s.orchPhase === "planner") {
          s.orchPlannerCalls = (s.orchPlannerCalls ?? 0) + 1;
          s.orchPlannerModel = s.model;
        } else s.orchBeforeSwitch = (s.orchBeforeSwitch ?? 0) + 1;
        const total = (num(row.input_tokens) ?? 0) + (num(row.cache_read_tokens) ?? 0);
        if (total > 0) s.contextTokens = total;
        if (str(row.thinking)) pushActivity(s, "thinking", "", "", at);
        const trimmed = content.trim();
        const reply = trimmed ? (s.replyHead ? `${s.replyHead}\n\n${trimmed}` : content) : s.replyHead;
        const positions = trimmed ? [...(s.replyHeadPositions ?? []), pos] : s.replyHeadPositions;
        if (trimmed) {
          setReply(s, reply!, positions);
          // 활동에는 이 행의 글만 적는다 — 원문은 행의 자리로 다시 읽는다.
          pushActivity(s, "text", "", content, at);
        }
        const calls = Array.isArray(row.tool_calls) ? row.tool_calls : [];
        // 답을 쓰면서 체크리스트만 고친 응답은 일을 한 것이 아니라, 답이 거기서 끝나지 않는다. AGY 는 흔히 본문을 그 호출과 함께
        // 쓰고 맺는 한 줄을 다음 응답으로 따로 적는다 — 화면에는 한 답으로 이어져 보이므로 마지막 응답도 이어 붙인다.
        const keepHead = calls.length > 0 && calls.every((call) => isRecord(call) && call.name === BOOKKEEPING);
        s.replyHead = keepHead ? reply : undefined;
        s.replyHeadPositions = keepHead ? positions : undefined;
        // 결과 행을 호출과 짝지을 id 가 없어서, 가장 최근 응답이 부른 도구들을 "지금 기다리는 것"으로 둔다.
        s.open.clear();
        s.agyAsk = undefined;
        calls.forEach((call, i) => {
          if (!isRecord(call)) return;
          const args = decodeArgs(call.args);
          const summary = str(args.toolSummary) ?? summarizeToolInput(args);
          const name = str(call.name) ?? "tool";
          pushActivity(s, "tool", name, summary, at, args);
          s.open.set(String(i), pendingRequest(name, args, at));
          if (name === "ask_question") {
            const questions = agyQuestions(args);
            if (questions) s.agyAsk = { card: pos, questions };
          }
        });
        s.turnOpen = calls.length > 0;
        for (const call of calls) {
          if (!isRecord(call)) continue;
          if (call.name === "exit_plan_mode") s.orchPhase = "executor";
          else if (call.name === "enter_plan_mode") s.orchPhase = "planner";
        }
        break;
      }
      case "GENERIC":
        if (/^A1:\s*/m.test(content)) s.agyAsk = undefined;
        // falls through
      case "ERROR_MESSAGE":
        if (row.status === "ERROR") markLastToolError(s);
        break;
    }
  },
  // 마지막 지시 행(USER_INPUT)까지 닿아야 마지막 지시와 그 시각(줄 선 지시 판별 기준)을 안다.
  // 로그가 길면 처음 한 번만 꼬리 창을 키워 읽고, 그 뒤로는 덧붙은 바이트만 읽는다.
  ready: (s) => s.sawAssistant && s.lastPrompt !== undefined,
};

// ── 입력 기록(history.jsonl) ─────────────────────────────────────────────────────────────────
//
// 대화 로그만 봐서는 보낸 것이 닿았는지 알 수 없는 입력이 둘 있다(1.5.13 에서 확인):
//   - 슬래시 명령(`/clear`, `/rename …`)과 셸 명령은 대화 로그에 행을 남기지 않는다.
//   - 일하는 중에 보낸 지시는 AGY 가 줄을 세웠다가 그 턴이 끝난 뒤에야 USER_INPUT 으로 적는다(몇 초에서 몇 분 뒤).
// AGY 는 입력창에서 Enter 를 받은 것을 모두 `history.jsonl` 에 곧바로(0.3초 안) 한 줄씩 적는다. 줄에는 글과 시각, 폴더가 있고
// 대화가 이미 있으면 그 id 가 붙는다. 슬래시 명령은 `type: "slash_command"`, 셸 명령은 `"shell"`(글에 느낌표가 없다)인데,
// `/compact` 처럼 프롬프트로 풀리는 명령은 type 없이 글만 `/` 로 시작한다.
//
// 대화가 아직 없을 때 친 것(새 대화의 첫 지시, 그 전의 명령)에는 id 가 없어 폴더밖에 단서가 없다. 폴더로만 맞추면 같은 폴더의
// 다른 pane 이 친 것이 섞이므로 주인을 둘로 가른다:
//   - 1.5.27 부터는 첫 지시를 id 없이 한 번, 새 대화의 id 를 붙여 한 번 더 적는다(같은 시각·같은 글, 바로 다음 줄). 그런
//     쌍둥이가 있으면 id 없는 쪽을 버려 그 대화의 것으로만 친다.
//   - 쌍둥이가 없는 것은 세션을 아직 모르는 pane 에만, 그 pane 이 나타난 뒤에 친 것만 붙인다. 세션이 있는 pane 이 친 것에는
//     늘 id 가 붙는다.

interface TypedRow {
  text: string;
  at: number;
  command: boolean;
  session?: string;
  cwd?: string;
}

/** 기억해 두는 입력 행 수. 닿았는지는 보낸 직후에만 묻는다 — 모든 pane 을 합쳐 최근 것만 있으면 된다. */
const MAX_TYPED = 300;
const MAX_TYPED_CHARS = 200;
/** 줄에 선 것으로 치는 동안. 그보다 오래된 글은 로그가 지시로 적었거나(꼬리 창 밖) 사람이 줄에서 뺀 것이다. */
const QUEUED_FOR_MS = 30 * 60_000;
/** 쌍둥이 행을 찾아 거슬러 보는 줄 수. */
const TWIN_LOOKBACK = 4;
/** 한 스냅샷 안에서 pane 마다 파일 상태를 다시 묻지 않게 한다. */
const TYPED_RECHECK_MS = 300;

const typedReader: LogReader<{ rows: TypedRow[] }> = {
  init: () => ({ rows: [] }),
  feed(s, row) {
    if (!isRecord(row)) return;
    const raw = str(row.display);
    const display = raw && withoutModeMark(raw);
    const at = num(row.timestamp);
    if (!display || at === undefined) return;
    const shell = row.type === "shell";
    const typed: TypedRow = {
      // 붙여 넣은 긴 글도 한 줄로 남는다. 닿았는지는 앞머리로만 견주므로 스냅샷에 통째로 싣지 않는다.
      text: clip(shell ? `!${display}` : display, MAX_TYPED_CHARS),
      at,
      command: shell || row.type === "slash_command" || display.startsWith("/"),
      session: str(row.conversationId),
      cwd: str(row.workspace),
    };
    // 쌍둥이(같은 시각·글·폴더, 한쪽만 id 가 있다)는 id 있는 쪽만 남긴다. 다른 pane 의 줄이 사이에 낄 수 있어 몇 줄 앞까지 본다.
    for (let i = s.rows.length - 1; i >= Math.max(0, s.rows.length - TWIN_LOOKBACK); i -= 1) {
      const prev = s.rows[i]!;
      if (prev.at !== typed.at || prev.text !== typed.text || prev.cwd !== typed.cwd || !prev.session === !typed.session) continue;
      if (typed.session) s.rows[i] = typed;
      return;
    }
    s.rows.push(typed);
    if (s.rows.length > MAX_TYPED) s.rows.splice(0, s.rows.length - MAX_TYPED);
  },
  ready: () => true,
};

let typedLog: { tail: TailedLog<{ rows: TypedRow[] }>; checkedAt: number } | undefined;

async function typedRows(): Promise<{ rows: TypedRow[]; stamp: string }> {
  const path = join(root(), "history.jsonl");
  if (typedLog?.tail.path !== path) typedLog = { tail: new TailedLog(path, typedReader), checkedAt: 0 };
  const now = Date.now();
  if (now - typedLog.checkedAt >= TYPED_RECHECK_MS) {
    typedLog.checkedAt = now;
    await typedLog.tail.refresh().catch(() => false);
  }
  const stamp = `${typedLog.tail.path}:${typedLog.tail.mtimeMs}:${typedLog.tail.size}`;
  return { rows: typedLog.tail.state.rows, stamp };
}

/** 대화를 비우는 명령(`/clear`, 다른 이름 `/new`). */
const CLEARS = /^\/(clear|new)\s*$/;

/** 지난 대화로 옮겨 가는 명령(`/resume`, 다른 이름 `/switch`). */
const SWITCHES = /^\/(resume|switch)(\s|$)/;

const head = (text: string): string => text.replace(/\s+/g, " ").trim().slice(0, 64);

/** history.jsonl 의 스탬프와 (세션, 폴더, 마지막 지시)별 계산 결과를 캐싱해 변경 없을 때 재스캔을 생략한다. */
const typedCache = new Map<string, { stamp: string; expiresAt: number; result: Typed | undefined }>();

/**
 * 이 대화의 마지막 명령과, 로그의 마지막 지시 뒤에 친 글들. 세션을 아직 모르는 pane 은 대화 없이 친 행을 폴더로 찾되,
 * 그 pane 이 나타난 뒤(paneSince)의 것만 본다.
 */
async function typedFor(
  sessionId: string | undefined,
  cwd: string,
  last: { prompt?: string; at?: string },
  paneSince = 0,
): Promise<Typed | undefined> {
  const { rows, stamp } = await typedRows();
  const logged = last.prompt ? head(last.prompt) : undefined;
  const cacheKey = `${sessionId ?? ""}\0${cwd}\0${last.at ?? ""}\0${logged ?? ""}\0${sessionId ? "" : paneSince}`;
  const now = Date.now();
  const cached = typedCache.get(cacheKey);
  if (cached && cached.stamp === stamp && now < cached.expiresAt) return cached.result;

  const loggedAt = last.at ? Date.parse(last.at) : NaN;
  const since = Math.max(Number.isFinite(loggedAt) ? loggedAt : 0, now - QUEUED_FOR_MS);
  let command: Typed["command"];
  let clearedAt: number | undefined;
  const queued: string[] = [];
  let oldestQueuedAt: number | undefined;
  // `/clear` 는 곧바로 새 대화를 만들어 그 뒤의 명령에는 새 id 가 붙는데, herdr 는 첫 지시가 갈 때까지 비우기 전의 id 를 알려 준다.
  // 그래서 이 대화를 비운 뒤 같은 폴더에서 처음 나타난 id 를 이 pane 의 것으로 잇는다.
  const mine = new Set(sessionId ? [sessionId] : []);
  const seen = new Set<string>();
  let cleared = false;
  for (const r of rows) {
    if (r.session) {
      if (cleared && !seen.has(r.session) && r.cwd === cwd) {
        mine.add(r.session);
        cleared = false;
      }
      seen.add(r.session);
      if (!mine.has(r.session)) continue;
    } else if (sessionId || r.cwd !== cwd || r.at < paneSince) continue;
    // 대화를 비웠다고 보는 것은 이 대화의 id 가 붙은 행뿐이다. id 없는 행은 폴더로만 맞춘 것이라, 그것으로 비우면 같은 폴더의
    // 다른 pane 이 친 `/clear` 가 이 pane 을 비운다.
    if (r.session && r.command && CLEARS.test(r.text)) {
      cleared = true;
      clearedAt = r.at;
      queued.length = 0;
      oldestQueuedAt = undefined;
    }
    // 비운 뒤에 그 대화를 다시 열었으면(`/resume`, `agy -c`) 화면에는 그 대화가 있다 — herdr 가 알려 주는 id 로 다시 친 것이 있거나
    // 옮겨 가는 명령을 쳤으면 비운 것을 잊고, 무엇이 열려 있는지는 herdr 의 세션을 믿는다.
    else if (clearedAt !== undefined && (r.session === sessionId || (r.command && SWITCHES.test(r.text)))) {
      cleared = false;
      clearedAt = undefined;
      if (r.command && SWITCHES.test(r.text)) {
        queued.length = 0;
        oldestQueuedAt = undefined;
      }
    } else if (r.command && SWITCHES.test(r.text)) {
      queued.length = 0;
      oldestQueuedAt = undefined;
    }
    if (r.command) command = { text: r.text, at: String(r.at) };
    // 로그의 시각은 초 단위라 같은 초에 보낸 지시가 "뒤"로 보인다 — 글이 같으면 이미 지시로 적힌 것이다.
    // `/clear` 뒤 새 대화에서 보낸 첫 지시는 비우기 전 대화의 마지막 지시와 우연히 같을 수 있어 그대로 싣는다.
    else if (r.at > since && (clearedAt !== undefined || head(r.text) !== logged)) {
      queued.push(r.text);
      if (oldestQueuedAt === undefined || r.at < oldestQueuedAt) oldestQueuedAt = r.at;
    }
  }
  const result = command || queued.length ? { command, clearedAt, queued: queued.length ? queued : undefined } : undefined;
  const expiresAt = oldestQueuedAt !== undefined ? oldestQueuedAt + QUEUED_FOR_MS : Infinity;
  setBounded(typedCache, cacheKey, { stamp, expiresAt, result }, TYPED_CACHE_MAX);
  return result;
}

// 요약 DB 의 한 행. 제목과, 서브에이전트면 그것을 부른 대화.
interface SummaryRow {
  title?: string;
  parent?: string;
}

/** id → 행. null 은 "DB 에 아직 행이 없다", undefined 는 "DB 를 읽지 못했다". */
const rows = new Map<string, { at: number; row: SummaryRow | null | undefined }>();
/** 행이 없던 id 는 금방 다시 본다 — 갓 만든 대화는 행이 조금 늦게 적힐 수 있다. */
const MISSING_TTL_MS = 2_000;

interface SummaryDbHandle {
  db: Database;
  stmt: ReturnType<Database["query"]>;
}
/** DB 경로별 읽기 전용 핸들과 prepared statement 재사용 캐시. */
const summaryDbs = new Map<string, SummaryDbHandle>();

function closeSummaryDb(dbPath: string): void {
  const handle = summaryDbs.get(dbPath);
  if (!handle) return;
  summaryDbs.delete(dbPath);
  try {
    handle.db.close();
  } catch {
    // 이미 닫힌 핸들은 무시한다.
  }
}

function openSummaryDb(dbPath: string): SummaryDbHandle {
  const existing = summaryDbs.get(dbPath);
  if (existing) return existing;
  if (summaryDbs.size >= 8) {
    const oldest = summaryDbs.keys().next().value;
    if (oldest !== undefined) closeSummaryDb(oldest);
  }
  const db = new Database(dbPath, { readonly: true });
  try {
    const stmt = db.query("select title, parent_conversation_id as parent from conversation_summaries where conversation_id = ?");
    const handle = { db, stmt };
    summaryDbs.set(dbPath, handle);
    return handle;
  } catch (err) {
    try {
      db.close();
    } catch {
      // 닫기 실패는 무시한다.
    }
    throw err;
  }
}

function readVarint(buf: Uint8Array, offset: number): { value: number; next: number } | null {
  let value = 0;
  let factor = 1;
  let i = offset;
  while (i < buf.length && i - offset < 10) {
    const byte = buf[i++]!;
    value += (byte & 0x7f) * factor;
    if ((byte & 0x80) === 0) return { value, next: i };
    factor *= 128;
  }
  return null;
}

/**
 * `conversations/<id>.db` 의 `parent_references.data` protobuf 에서 부모 `cascade_id`(field 6, string)를 꺼낸다.
 * `/btw` 처럼 `conversation_summaries.db` 에 행을 남기지 않는 일회성 자식 대화도 여기에는 부모 대화 id 가 바로 적힌다.
 */
function parseParentCascadeId(data: Uint8Array): string | undefined {
  let i = 0;
  while (i < data.length) {
    const tag = readVarint(data, i);
    if (!tag) return undefined;
    i = tag.next;
    const field = Math.floor(tag.value / 8);
    const wire = tag.value & 7;
    if (wire === 0) {
      const v = readVarint(data, i);
      if (!v) return undefined;
      i = v.next;
    } else if (wire === 1) {
      i += 8;
    } else if (wire === 2) {
      const len = readVarint(data, i);
      if (!len || i + len.value > data.length) return undefined;
      const start = len.next;
      const end = start + len.value;
      if (field === 6) {
        const id = new TextDecoder().decode(data.subarray(start, end)).trim();
        if (SESSION_ID.test(id)) return id;
      }
      i = end;
    } else if (wire === 5) {
      i += 4;
    } else {
      return undefined;
    }
  }
  return undefined;
}

const PARENT_MISS_TTL_MS = 5_000;
const parentRows = new Map<string, { at: number; stamp: string; parent: string | undefined }>();

export async function readConversationParent(
  sessionId: string,
  now = Date.now(),
  openDb: (path: string) => Database = (p) => new Database(p, { readonly: true }),
): Promise<string | undefined> {
  const dbPath = join(root(), "conversations", `${sessionId}.db`);
  const hit = parentRows.get(dbPath);
  if (hit && hit.stamp === "" && now - hit.at < PARENT_MISS_TTL_MS) return undefined;
  const [dbSt, walSt] = await Promise.all([stat(dbPath).catch(() => null), stat(`${dbPath}-wal`).catch(() => null)]);
  if (!dbSt) {
    setBounded(parentRows, dbPath, { at: now, stamp: "", parent: undefined }, ROWS_CACHE_MAX);
    return undefined;
  }
  const stamp = `${dbSt.mtimeMs}:${dbSt.size}|${walSt ? `${walSt.mtimeMs}:${walSt.size}` : "-"}`;
  if (hit && hit.stamp === stamp) {
    hit.at = now;
    return hit.parent;
  }
  let db: Database | undefined;
  let parent: string | undefined;
  try {
    db = openDb(dbPath);
    const refs = db.query("select data from parent_references order by idx asc limit 4").all() as { data?: Uint8Array }[];
    for (const ref of refs) {
      if (!(ref.data instanceof Uint8Array)) continue;
      const found = parseParentCascadeId(ref.data);
      if (found && found !== sessionId) {
        parent = found;
        break;
      }
    }
  } catch {
    // DB 파일이나 테이블이 없으면 무시한다.
  } finally {
    try {
      db?.close();
    } catch {
      // 이미 닫힌 핸들은 무시한다.
    }
  }
  setBounded(parentRows, dbPath, { at: now, stamp, parent }, ROWS_CACHE_MAX);
  return parent;
}

/** DB 경로 → Orchestrator 모드 여부와 파일 스탬프. TTL 이 지나도 db/-wal 의 mtime·size 가 같으면 SQLite 를 다시 열지 않는다. */
const ORCH_TTL_MS = 5_000;
/** `executor_metadata` 최신 행에서 읽을 앞부분 바이트 수(표식은 앞부분에 적힌다). */
const EXEC_META_PREFIX_BYTES = 128 * 1024;
/** 첫 턴 진행 중 `gen_metadata` 최신 행에서 읽을 앞부분 바이트 수(표식은 수 KB 안에 적힌다). */
const GEN_META_PREFIX_BYTES = 65_536;
const orchRows = new Map<string, { at: number; stamp: string; orchestrator: boolean | undefined }>();

/**
 * `conversations/<id>.db` 의 최신 `executor_metadata` 행에 `plan_execute_protocol` 표식이 있으면 Orchestrator 모드다.
 * 첫 턴이 끝나기 전에는 `executor_metadata` 가 비어 있으므로 `gen_metadata` 최신 행 앞 64KB 를 폴백으로 읽는다.
 * AGY 는 Orchestrator 세션에서도 로그(`PLANNER_RESPONSE.model`)에는 실제 페이즈 모델만 기록한다.
 */
export async function readConversationOrchestrator(
  sessionId: string,
  now = Date.now(),
  openDb: (path: string) => Database = (p) => new Database(p, { readonly: true }),
): Promise<boolean | undefined> {
  const dbPath = join(root(), "conversations", `${sessionId}.db`);
  const hit = orchRows.get(dbPath);
  if (hit && now - hit.at < (hit.orchestrator === undefined ? MISSING_TTL_MS : ORCH_TTL_MS)) return hit.orchestrator;
  const [dbSt, walSt] = await Promise.all([stat(dbPath).catch(() => null), stat(`${dbPath}-wal`).catch(() => null)]);
  if (!dbSt) {
    setBounded(orchRows, dbPath, { at: now, stamp: "", orchestrator: undefined }, ROWS_CACHE_MAX);
    return undefined;
  }
  const stamp = `${dbSt.mtimeMs}:${dbSt.size}|${walSt ? `${walSt.mtimeMs}:${walSt.size}` : "-"}`;
  if (hit && hit.stamp === stamp) {
    hit.at = now;
    return hit.orchestrator;
  }
  let db: Database | undefined;
  let orchestrator: boolean | undefined;
  try {
    db = openDb(dbPath);
    try {
      const row = db.query("select substr(data, 1, ?) as data from executor_metadata order by idx desc limit 1").get(EXEC_META_PREFIX_BYTES) as {
        data?: Uint8Array;
      } | null;
      if (row?.data instanceof Uint8Array) {
        orchestrator = Buffer.from(row.data.buffer, row.data.byteOffset, row.data.byteLength).includes("plan_execute_protocol");
      }
    } catch {
      // 테이블이 없거나 읽지 못하면 아래 gen_metadata 폴백으로 이어간다.
    }
    if (orchestrator === undefined) {
      try {
        const row = db.query("select substr(data, 1, ?) as data from gen_metadata order by idx desc limit 1").get(GEN_META_PREFIX_BYTES) as {
          data?: Uint8Array;
        } | null;
        if (row?.data instanceof Uint8Array) {
          orchestrator = Buffer.from(row.data.buffer, row.data.byteOffset, row.data.byteLength).includes("plan_execute_protocol");
        }
      } catch {
        // gen_metadata 테이블이 없거나 읽지 못하면 무시한다.
      }
    }
  } catch {
    // DB 파일을 열지 못하면 무시한다.
  } finally {
    try {
      db?.close();
    } catch {
      // 이미 닫힌 핸들은 무시한다.
    }
  }
  setBounded(orchRows, dbPath, { at: now, stamp, orchestrator }, ROWS_CACHE_MAX);
  return orchestrator;
}

async function readRow(sessionId: string, now = Date.now()): Promise<SummaryRow | null | undefined> {
  const hit = rows.get(sessionId);
  if (hit && now - hit.at < (hit.row == null ? MISSING_TTL_MS : TITLE_TTL_MS)) return hit.row;
  const dbPath = join(root(), "conversation_summaries.db");
  let row: SummaryRow | null | undefined;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const reused = summaryDbs.has(dbPath);
    try {
      const r = openSummaryDb(dbPath).stmt.get(sessionId) as { title?: string; parent?: string } | null;
      row = r ? { title: r.title?.trim() || undefined, parent: r.parent?.trim() || undefined } : null;
      break;
    } catch {
      closeSummaryDb(dbPath);
      // 재사용하던 핸들이 낡았을 때만 1회 닫고 다시 열어 본다. DB 자체가 없으면 바로 빠져나간다.
      if (!reused) break;
    }
  }
  // `/btw` 같은 일회성 분기 대화는 `conversation_summaries.db` 에 행이 생기지 않는다.
  // 요약 DB 에 행이 없을 때만 대화 DB 의 `parent_references` 를 폴백으로 읽어 부모 대화를 찾는다.
  if (row === null || row === undefined) {
    const parent = await readConversationParent(sessionId, now);
    if (parent) row = { parent };
  }
  setBounded(rows, sessionId, { at: now, row }, ROWS_CACHE_MAX);
  return row;
}

/** 테스트에서 요약 행 캐시를 검증·초기화한다. */
export const readSummaryRowForTest = readRow;
export function resetAgyRowCacheForTest(): void {
  rows.clear();
  for (const dbPath of [...summaryDbs.keys()]) closeSummaryDb(dbPath);
}

/** 서브에이전트가 몇 겹으로 부를 수 있는지의 상한. 행이 서로를 부모로 가리켜도 돌지 않게 한다. */
const MAX_NESTING = 8;

/**
 * 이 대화를 거슬러 올라간 맨 위 대화. 서브에이전트(invoke_subagent, 스웜)는 저마다 새 대화로 돌며 같은 pane 의 환경에서
 * herdr 훅을 불러, herdr 가 pane 의 세션을 그 대화로 바꿔 적는다. 그대로 읽으면 서브에이전트들이 돌아가며 카드를 덮어쓴다.
 * DB 에 행이 아직 없으면 null — 서브에이전트인지 아직 알 수 없다.
 */
async function mainOf(sessionId: string): Promise<string | null> {
  let id = sessionId;
  for (let depth = 0; depth < MAX_NESTING; depth += 1) {
    const row = await readRow(id);
    if (row === undefined) return id;
    if (row === null) return depth === 0 ? null : id;
    if (!row.parent) return id;
    id = row.parent;
  }
  return id;
}

interface AgyDiscoverCache {
  brainDir: string;
  lastSinceMs: number;
  fullScannedAt: number;
  dormantCheckedAt: number;
  brainMtimeMs: number;
  summaryStamp: string;
  knownIds: Set<string>;
  hotIds: Set<string>;
  dormantIds: Map<string, number>;
}

let agyDiscoverCache: AgyDiscoverCache | undefined;

/** 테스트에서 discover 캐시를 초기화한다. */
export function resetAgyDiscoverCacheForTest(): void {
  agyDiscoverCache = undefined;
}

async function summaryDbStamp(baseRoot: string): Promise<string> {
  const dbPath = join(baseRoot, "conversation_summaries.db");
  const [dbSt, walSt] = await Promise.all([stat(dbPath).catch(() => null), stat(`${dbPath}-wal`).catch(() => null)]);
  return `${dbSt ? `${dbSt.mtimeMs}:${dbSt.size}` : "-"}|${walSt ? `${walSt.mtimeMs}:${walSt.size}` : "-"}`;
}

function pruneAgyDormant(dormantIds: Map<string, number>, dormantSinceMs: number): void {
  const kept: Array<[string, number]> = [];
  for (const [id, mtimeMs] of dormantIds) {
    if (mtimeMs < dormantSinceMs) dormantIds.delete(id);
    else kept.push([id, mtimeMs]);
  }
  if (kept.length <= DORMANT_MAX_IDS) return;
  kept.sort((a, b) => b[1] - a[1]);
  for (let i = DORMANT_MAX_IDS; i < kept.length; i += 1) {
    dormantIds.delete(kept[i]![0]);
  }
}

export async function discoverAgy(sinceMs: number, now = Date.now()): Promise<LogFile[]> {
  const baseRoot = root();
  const brainDir = join(baseRoot, "brain");
  const dormantSinceMs = now - DORMANT_WINDOW_MS;
  let brainMtimeMs: number;
  try {
    brainMtimeMs = (await stat(brainDir)).mtimeMs;
  } catch {
    agyDiscoverCache = undefined;
    return [];
  }

  const needFull =
    !agyDiscoverCache ||
    agyDiscoverCache.brainDir !== brainDir ||
    sinceMs < agyDiscoverCache.lastSinceMs ||
    now - agyDiscoverCache.fullScannedAt >= FULL_DISCOVER_MS;

  const found: LogFile[] = [];
  if (needFull) {
    let ids: string[];
    try {
      ids = await readdir(brainDir);
    } catch {
      agyDiscoverCache = undefined;
      return [];
    }
    const summaryStamp = await summaryDbStamp(baseRoot);
    const validIds = ids.filter((id) => SESSION_ID.test(id));
    const knownIds = new Set(validIds);
    const hotIds = new Set<string>();
    const dormantIds = new Map<string, number>();
    await mapLimited(validIds, DISCOVER_CONCURRENCY, async (sessionId) => {
      // 로그가 아직 없는 대화는 null 이다.
      const log = await findLog(sessionId);
      if (log) {
        if (log.mtimeMs >= sinceMs) {
          hotIds.add(sessionId);
          // 서브에이전트는 부른 대화의 일부다 — 따로 주민으로 세우지 않는다.
          if (!(await readRow(sessionId, now))?.parent) found.push({ sessionId, ...log });
        } else if (log.mtimeMs >= dormantSinceMs) {
          dormantIds.set(sessionId, log.mtimeMs);
        }
      } else {
        const dirSt = await stat(join(brainDir, sessionId)).catch(() => null);
        if (dirSt) {
          if (dirSt.mtimeMs >= sinceMs) hotIds.add(sessionId);
          else if (dirSt.mtimeMs >= dormantSinceMs) dormantIds.set(sessionId, dirSt.mtimeMs);
        }
      }
    });
    pruneAgyDormant(dormantIds, dormantSinceMs);
    agyDiscoverCache = {
      brainDir,
      lastSinceMs: sinceMs,
      fullScannedAt: now,
      dormantCheckedAt: now,
      brainMtimeMs,
      summaryStamp,
      knownIds,
      hotIds,
      dormantIds,
    };
    return found;
  }

  const cache = agyDiscoverCache!;
  // brain/ 디렉터리 mtime 이 바뀌면 새로 생성된 세션 ID 만 즉시 hotIds 에 편입한다.
  if (cache.brainMtimeMs !== brainMtimeMs) {
    let ids: string[];
    try {
      ids = await readdir(brainDir);
    } catch {
      agyDiscoverCache = undefined;
      return [];
    }
    const validSet = new Set(ids.filter((id) => SESSION_ID.test(id)));
    for (const old of [...cache.knownIds]) {
      if (!validSet.has(old)) {
        cache.knownIds.delete(old);
        cache.hotIds.delete(old);
        cache.dormantIds.delete(old);
      }
    }
    for (const id of validSet) {
      if (!cache.knownIds.has(id)) {
        cache.knownIds.add(id);
        cache.hotIds.add(id);
        cache.dormantIds.delete(id);
      }
    }
    cache.brainMtimeMs = brainMtimeMs;
  }

  const checkedHot = new Set<string>();
  await mapLimited([...cache.hotIds], DISCOVER_CONCURRENCY, async (sessionId) => {
    checkedHot.add(sessionId);
    const log = await findLog(sessionId);
    if (log) {
      if (log.mtimeMs >= sinceMs) {
        if (!(await readRow(sessionId, now))?.parent) found.push({ sessionId, ...log });
      } else {
        cache.hotIds.delete(sessionId);
        if (log.mtimeMs >= dormantSinceMs) cache.dormantIds.set(sessionId, log.mtimeMs);
      }
      return;
    }
    const dirSt = await stat(join(brainDir, sessionId)).catch(() => null);
    if (!dirSt || dirSt.mtimeMs < sinceMs) {
      cache.hotIds.delete(sessionId);
      if (dirSt && dirSt.mtimeMs >= dormantSinceMs) cache.dormantIds.set(sessionId, dirSt.mtimeMs);
    }
  });

  // conversation_summaries.db(-wal) 가 변했거나 25초 주기가 도달하면 최근 휴면 대화와 기존 brain/<id> 의 뒤늦은 로그 생성을 재확인한다.
  const summaryStamp = await summaryDbStamp(baseRoot);
  const summaryChanged = summaryStamp !== cache.summaryStamp;
  if (summaryChanged || now - cache.dormantCheckedAt >= DORMANT_RECHECK_MS) {
    cache.summaryStamp = summaryStamp;
    cache.dormantCheckedAt = now;
    pruneAgyDormant(cache.dormantIds, dormantSinceMs);
    const candidates = [...cache.dormantIds.entries()]
      .filter(([id]) => !checkedHot.has(id))
      .sort((a, b) => b[1] - a[1])
      .slice(0, DORMANT_MAX_IDS)
      .map(([id]) => id);
    await mapLimited(candidates, DISCOVER_CONCURRENCY, async (sessionId) => {
      const log = await findLog(sessionId);
      if (log) {
        if (log.mtimeMs >= sinceMs) {
          cache.dormantIds.delete(sessionId);
          cache.hotIds.add(sessionId);
          if (!(await readRow(sessionId, now))?.parent) found.push({ sessionId, ...log });
        } else if (log.mtimeMs >= dormantSinceMs) {
          cache.dormantIds.set(sessionId, log.mtimeMs);
        } else {
          cache.dormantIds.delete(sessionId);
        }
        return;
      }
      const dirSt = await stat(join(brainDir, sessionId)).catch(() => null);
      if (!dirSt || dirSt.mtimeMs < dormantSinceMs) {
        cache.dormantIds.delete(sessionId);
      } else if (dirSt.mtimeMs >= sinceMs) {
        cache.dormantIds.delete(sessionId);
        cache.hotIds.add(sessionId);
      } else {
        cache.dormantIds.set(sessionId, dirSt.mtimeMs);
      }
    });
  }

  cache.lastSinceMs = sinceMs;
  return found;
}

export const agy: Harness = {
  vendor: "agy",
  matches: (agent) => agent === "agy" || /^agy[-.]/.test(agent) || agent.startsWith("antigravity"),
  reader: agyReader,
  async resolve(sessionId) {
    if (!SESSION_ID.test(sessionId)) return null;
    return (await findLog(sessionId))?.path ?? null;
  },
  contextWindow,
  async sessionOrchestrator(sessionId) {
    return SESSION_ID.test(sessionId) ? readConversationOrchestrator(sessionId) : undefined;
  },
  async title(sessionId) {
    return SESSION_ID.test(sessionId) ? ((await readRow(sessionId))?.title ?? undefined) : undefined;
  },
  async mainSession(sessionId) {
    return SESSION_ID.test(sessionId) ? mainOf(sessionId) : sessionId;
  },
  typed: typedFor,
  artifactDir: (sessionId) => (SESSION_ID.test(sessionId) ? join(root(), "brain", sessionId) : undefined),
  discover(sinceMs) {
    return discoverAgy(sinceMs);
  },
};
