// Codex: `~/.codex/sessions/YYYY/MM/DD/rollout-<시각>-<session>.jsonl`.
//
// 행은 `{timestamp, type, payload}` 이고 모델·effort 는 `turn_context` 행에, 턴의 시작과 끝은
// `event_msg` 의 task_started / task_complete 에 있다.
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type { LogReader } from "../tail.ts";
import { beginRow, emptySummary, isRecord, num, pendingRequest, pushActivity, setPrompt, setReply, str, summarizeToolInput, type LogSummary } from "../summary.ts";
import type { Harness, LogFile } from "./types.ts";

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function root(): string {
  return join(process.env.CODEX_HOME || join(homedir(), ".codex"), "sessions");
}

function partsText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((p) => (isRecord(p) ? (str(p.text) ?? "") : ""))
    .filter(Boolean)
    .join("\n");
}

function toolInput(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function feedEvent(s: LogSummary, p: Record<string, unknown>, at: string): void {
  switch (p.type) {
    case "task_started":
      s.compacted = false;
      s.turnOpen = true;
      s.open.clear();
      s.contextWindow = num(p.model_context_window) ?? s.contextWindow;
      break;
    case "task_complete": {
      s.turnOpen = false;
      const text = str(p.last_agent_message);
      if (text) setReply(s, text);
      break;
    }
    case "turn_aborted":
      s.turnOpen = false;
      break;
    case "thread_settings_applied": {
      const settings = p.thread_settings;
      if (isRecord(settings)) s.model = str(settings.model) ?? s.model;
      break;
    }
    case "token_count": {
      const info = p.info;
      if (!isRecord(info)) break;
      s.contextWindow = num(info.model_context_window) ?? s.contextWindow;
      const last = info.last_token_usage;
      if (isRecord(last)) s.contextTokens = num(last.input_tokens) ?? s.contextTokens;
      break;
    }
    case "item_completed": {
      const item = p.item;
      if (!isRecord(item) || item.type !== "UserMessage") break;
      const text = partsText(item.content).trim();
      if (text) {
        s.compacted = false;
        setPrompt(s, text);
        pushActivity(s, "user", "", text, at);
      }
      break;
    }
    case "agent_message": {
      const text = str(p.message);
      if (text) {
        s.sawAssistant = true;
        s.compacted = false;
        setReply(s, text);
        pushActivity(s, "text", "", text, at);
      }
      break;
    }
  }
}

function feedItem(s: LogSummary, p: Record<string, unknown>, at: string): void {
  switch (p.type) {
    case "message": {
      if (p.role !== "assistant") break;
      const text = partsText(p.content).trim();
      if (text) {
        s.sawAssistant = true;
        s.compacted = false;
        setReply(s, text);
        pushActivity(s, "text", "", text, at);
      }
      break;
    }
    case "reasoning":
      s.sawAssistant = true;
      pushActivity(s, "thinking", "", "", at);
      break;
    case "function_call":
    case "custom_tool_call":
    case "local_shell_call": {
      s.sawAssistant = true;
      const input = toolInput(p.arguments ?? p.input ?? p.action);
      const name = str(p.name) ?? "shell";
      pushActivity(s, "tool", name, summarizeToolInput(input), at, input);
      const id = str(p.call_id);
      if (id) s.open.set(id, pendingRequest(name, input, at));
      break;
    }
    case "function_call_output":
    case "custom_tool_call_output":
    case "local_shell_call_output": {
      const id = str(p.call_id);
      if (id) s.open.delete(id);
      break;
    }
  }
}

export const codexReader: LogReader<LogSummary> = {
  init: emptySummary,
  // world_state 와 developer 메시지는 지침 전문을 통째로 싣고 다녀서 크다 — 파싱하지 않는다.
  want: (line) => line.length < 4096 || !line.slice(0, 160).includes('"type":"world_state"'),
  feed(s, row, pos) {
    beginRow(s, pos);
    if (!isRecord(row) || !isRecord(row.payload)) return;
    const at = str(row.timestamp) ?? "";
    const p = row.payload;
    switch (row.type) {
      case "session_meta": {
        s.cwd = str(p.cwd) ?? s.cwd;
        s.harnessVersion = str(p.cli_version) ?? s.harnessVersion;
        const git = p.git;
        if (isRecord(git)) s.branch = str(git.branch) ?? s.branch;
        break;
      }
      case "turn_context":
        s.model = str(p.model) ?? s.model;
        s.effort = str(p.effort) ?? s.effort;
        s.cwd = str(p.cwd) ?? s.cwd;
        if (typeof p.approval_policy === "string") s.permissionMode = p.approval_policy;
        break;
      case "event_msg":
        feedEvent(s, p, at);
        break;
      case "response_item":
        feedItem(s, p, at);
        break;
      case "compacted": {
        s.compacted = true;
        // 요약은 응답이 아니다 — 마지막 응답은 요약 전의 것으로 두고 활동 줄에만 원문을 단다.
        const text = str(p.message)?.trim() ?? "";
        pushActivity(s, "compact", "", text, at);
        break;
      }
    }
  },
  ready: (s) => s.sawAssistant && s.model !== undefined,
};

const ROLLOUT = /^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
/** 매번 빠짐없이 살펴보는 날짜 폴더의 수(최근 것부터). 새 세션의 로그는 여기에 생긴다. */
const RECENT_DAYS = 2;
/** 오래된 날짜 폴더 및 비활성 파일을 전부 다시 살펴보는 간격. 그 사이에는 움직이던 로그와 mtime 이 바뀐 폴더만 본다. */
const FULL_DISCOVER_MS = 5 * 60_000;
const DISCOVER_CONCURRENCY = 16;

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

async function list(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

/** 날짜 폴더들(`YYYY/MM/DD`)을 최근 것부터. 오래 쓴 사람은 수백 개가 된다. */
async function dayDirs(base: string): Promise<string[]> {
  const newestFirst = (names: string[]) => names.filter((n) => /^\d+$/.test(n)).sort((x, y) => Number(y) - Number(x));
  const out: string[] = [];
  for (const year of newestFirst(await list(base))) {
    for (const month of newestFirst(await list(join(base, year)))) {
      for (const day of newestFirst(await list(join(base, year, month)))) out.push(join(base, year, month, day));
    }
  }
  return out;
}

/** 그 로그가 sinceMs 뒤에 움직였으면 돌려준다. */
async function active(path: string, sessionId: string, sinceMs: number): Promise<LogFile | undefined> {
  try {
    const info = await stat(path);
    return info.mtimeMs >= sinceMs ? { sessionId, path, mtimeMs: info.mtimeMs } : undefined;
  } catch {
    // 사이에 지워진 파일.
    return undefined;
  }
}

async function activeIn(dir: string, sinceMs: number): Promise<LogFile[]> {
  const found: LogFile[] = [];
  const names = await list(dir);
  const candidates: Array<{ path: string; sessionId: string }> = [];
  for (const name of names) {
    const m = ROLLOUT.exec(name);
    if (m) candidates.push({ path: join(dir, name), sessionId: m[1]! });
  }
  await mapLimited(candidates, DISCOVER_CONCURRENCY, async ({ path, sessionId }) => {
    const hit = await active(path, sessionId, sinceMs);
    if (hit) found.push(hit);
  });
  return found;
}

interface CodexDirState {
  dirMtimeMs: number;
  activeFiles: Map<string, string>;
}

interface CodexDiscoverCache {
  base: string;
  lastSinceMs: number;
  fullScannedAt: number;
  recentDirs: Map<string, CodexDirState>;
  oldActive: Map<string, string>;
}

let codexDiscoverCache: CodexDiscoverCache | undefined;

/** 테스트에서 discover 캐시를 초기화한다. */
export function resetCodexDiscoverCacheForTest(): void {
  codexDiscoverCache = undefined;
}

/**
 * 최근에 움직인 로그를 찾는다.
 *
 * 파일의 수정 시각을 보려면 하나하나 stat 해야 하는데, 여러 달 쓴 사람은 로그가 수천 개다. 10초마다 전부 보면
 * 그것만으로 스냅샷이 늦어진다. 최근 날짜 폴더는 디렉터리 mtime 변경 시 새 파일을 즉시 감지하고 평소엔 활성 파일만
 * 다시 확인하며, 오래된 폴더와 비활성 파일 전수 스캔은 5분 주기로 제한한다.
 */
async function discover(sinceMs: number): Promise<LogFile[]> {
  const base = root();
  const now = Date.now();
  const days = await dayDirs(base);
  const recentList = days.slice(0, RECENT_DAYS);
  const oldList = days.slice(RECENT_DAYS);
  const needFull =
    !codexDiscoverCache ||
    codexDiscoverCache.base !== base ||
    sinceMs < codexDiscoverCache.lastSinceMs ||
    now - codexDiscoverCache.fullScannedAt >= FULL_DISCOVER_MS;

  const cache: CodexDiscoverCache = needFull
    ? { base, lastSinceMs: sinceMs, fullScannedAt: now, recentDirs: new Map(), oldActive: new Map() }
    : codexDiscoverCache!;

  const found: LogFile[] = [];
  const recentSet = new Set(recentList);
  for (const key of [...cache.recentDirs.keys()]) {
    if (!recentSet.has(key)) cache.recentDirs.delete(key);
  }

  await mapLimited(recentList, DISCOVER_CONCURRENCY, async (dir) => {
    let dirMtimeMs: number;
    try {
      dirMtimeMs = (await stat(dir)).mtimeMs;
    } catch {
      cache.recentDirs.delete(dir);
      return;
    }
    const prev = cache.recentDirs.get(dir);
    if (needFull || !prev || prev.dirMtimeMs !== dirMtimeMs) {
      const files = await activeIn(dir, sinceMs);
      const activeFiles = new Map<string, string>();
      for (const f of files) {
        activeFiles.set(f.path, f.sessionId);
        found.push(f);
      }
      cache.recentDirs.set(dir, { dirMtimeMs, activeFiles });
      return;
    }
    await mapLimited([...prev.activeFiles.entries()], DISCOVER_CONCURRENCY, async ([path, sessionId]) => {
      const hit = await active(path, sessionId, sinceMs);
      if (hit) found.push(hit);
      else prev.activeFiles.delete(path);
    });
  });

  if (needFull) {
    const next = new Map<string, string>();
    await mapLimited(oldList, DISCOVER_CONCURRENCY, async (dir) => {
      for (const file of await activeIn(dir, sinceMs)) {
        next.set(file.path, file.sessionId);
        found.push(file);
      }
    });
    cache.oldActive = next;
    cache.fullScannedAt = now;
  } else {
    await mapLimited([...cache.oldActive.entries()], DISCOVER_CONCURRENCY, async ([path, sessionId]) => {
      const hit = await active(path, sessionId, sinceMs);
      if (hit) found.push(hit);
      else cache.oldActive.delete(path);
    });
  }

  cache.lastSinceMs = sinceMs;
  codexDiscoverCache = cache;
  return found;
}

const CACHE_MAX = 500;
const pathCache = new Map<string, string>();
/** 날짜 폴더를 전부 뒤졌는데 로그가 없던 세션. 아직 첫 줄을 쓰지 않은 것이라, 그 뒤로는 최근 폴더만 본다. */
const missed = new Set<string>();

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function addBounded<V>(set: Set<V>, value: V, max: number): void {
  if (set.has(value)) set.delete(value);
  else if (set.size >= max) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(value);
}

export const codex: Harness = {
  vendor: "codex",
  matches: (agent) => agent === "codex" || /^codex[-._]/.test(agent),
  reader: codexReader,
  async resolve(sessionId) {
    if (!SESSION_ID.test(sessionId)) return null;
    const base = root();
    const cacheKey = `${base}\0${sessionId}`;
    const cached = pathCache.get(cacheKey);
    if (cached) return cached;
    // 이름에 세션 id 가 들어 있어 stat 없이 찾는다. 대개 최근 세션이라 최근 폴더부터 보고, 찾으면 멈춘다.
    const days = await dayDirs(base);
    for (const dir of missed.has(cacheKey) ? days.slice(0, RECENT_DAYS) : days) {
      const name = (await list(dir)).find((n) => ROLLOUT.exec(n)?.[1] === sessionId);
      if (!name) continue;
      const path = join(dir, name);
      setBounded(pathCache, cacheKey, path, CACHE_MAX);
      missed.delete(cacheKey);
      return path;
    }
    addBounded(missed, cacheKey, CACHE_MAX);
    return null;
  },
  discover,
};
