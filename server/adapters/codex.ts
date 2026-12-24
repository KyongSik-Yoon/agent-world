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
/** 침묵 후 재개된 기존 rollout 파일(디렉터리 mtime 불변)을 저빈도로 재확인하는 주기와 후보 범위·상한. */
const DORMANT_RECHECK_MS = 25_000;
const DORMANT_WINDOW_MS = 30 * 24 * 60 * 60_000;
const DORMANT_MAX_FILES = 200;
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

interface CodexDormantEntry {
  sessionId: string;
  mtimeMs: number;
  dir: string;
}

/** 폴더 안의 rollout 파일을 활성(>= sinceMs)과 최근 휴면(>= dormantSinceMs)으로 나눠 읽는다. */
async function scanDir(
  dir: string,
  sinceMs: number,
  dormantSinceMs: number,
): Promise<{ active: LogFile[]; dormant: Array<{ path: string; entry: CodexDormantEntry }> }> {
  const active: LogFile[] = [];
  const dormant: Array<{ path: string; entry: CodexDormantEntry }> = [];
  const names = await list(dir);
  const candidates: Array<{ path: string; sessionId: string }> = [];
  for (const name of names) {
    const m = ROLLOUT.exec(name);
    if (m) candidates.push({ path: join(dir, name), sessionId: m[1]! });
  }
  await mapLimited(candidates, DISCOVER_CONCURRENCY, async ({ path, sessionId }) => {
    try {
      const info = await stat(path);
      if (info.mtimeMs >= sinceMs) active.push({ sessionId, path, mtimeMs: info.mtimeMs });
      else if (info.mtimeMs >= dormantSinceMs) dormant.push({ path, entry: { sessionId, mtimeMs: info.mtimeMs, dir } });
    } catch {
      // 사이에 지워진 파일.
    }
  });
  return { active, dormant };
}

interface CodexDirState {
  dirMtimeMs: number;
  activeFiles: Map<string, string>;
}

interface CodexDiscoverCache {
  base: string;
  lastSinceMs: number;
  fullScannedAt: number;
  dormantCheckedAt: number;
  recentDirs: Map<string, CodexDirState>;
  oldActive: Map<string, string>;
  dormantFiles: Map<string, CodexDormantEntry>;
}

let codexDiscoverCache: CodexDiscoverCache | undefined;

/** 테스트에서 discover 캐시를 초기화한다. */
export function resetCodexDiscoverCacheForTest(): void {
  codexDiscoverCache = undefined;
}

function pruneCodexDormant(dormantFiles: Map<string, CodexDormantEntry>, dormantSinceMs: number): void {
  const kept: Array<[string, number]> = [];
  for (const [path, info] of dormantFiles) {
    if (info.mtimeMs < dormantSinceMs) dormantFiles.delete(path);
    else kept.push([path, info.mtimeMs]);
  }
  if (kept.length <= DORMANT_MAX_FILES) return;
  kept.sort((a, b) => b[1] - a[1]);
  for (let i = DORMANT_MAX_FILES; i < kept.length; i += 1) {
    dormantFiles.delete(kept[i]![0]);
  }
}

/**
 * 최근에 움직인 로그를 찾는다.
 *
 * 파일의 수정 시각을 보려면 하나하나 stat 해야 하는데, 여러 달 쓴 사람은 로그가 수천 개다. 10초마다 전부 보면
 * 그것만으로 스냅샷이 늦어진다. 최근 날짜 폴더는 디렉터리 mtime 변경 시 새 파일을 즉시 감지하고 평소엔 활성 파일만
 * 다시 확인하며, 침묵 후 재개된 기존 파일은 25초 주기로 최근 휴면 후보(최대 200개)만 재-stat 해 감지한다.
 */
export async function discoverCodex(sinceMs: number, now = Date.now()): Promise<LogFile[]> {
  const base = root();
  const dormantSinceMs = now - DORMANT_WINDOW_MS;
  const days = await dayDirs(base);
  const recentList = days.slice(0, RECENT_DAYS);
  const oldList = days.slice(RECENT_DAYS);
  const needFull =
    !codexDiscoverCache ||
    codexDiscoverCache.base !== base ||
    sinceMs < codexDiscoverCache.lastSinceMs ||
    now - codexDiscoverCache.fullScannedAt >= FULL_DISCOVER_MS;

  const cache: CodexDiscoverCache = needFull
    ? { base, lastSinceMs: sinceMs, fullScannedAt: now, dormantCheckedAt: now, recentDirs: new Map(), oldActive: new Map(), dormantFiles: new Map() }
    : codexDiscoverCache!;

  const found: LogFile[] = [];
  const recentSet = new Set(recentList);
  for (const [key, state] of [...cache.recentDirs.entries()]) {
    if (!recentSet.has(key)) {
      // 자정 경과 등으로 최근 날짜 목록에서 밀려난 폴더의 활성 세션은 oldActive 로 이관해 유실을 막는다.
      for (const [path, sessionId] of state.activeFiles) {
        cache.oldActive.set(path, sessionId);
      }
      cache.recentDirs.delete(key);
    }
  }

  const rescannedDirs = new Set<string>();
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
      const scanned = await scanDir(dir, sinceMs, dormantSinceMs);
      const activeFiles = new Map<string, string>();
      for (const f of scanned.active) {
        activeFiles.set(f.path, f.sessionId);
        cache.dormantFiles.delete(f.path);
        found.push(f);
      }
      for (const [path, entry] of [...cache.dormantFiles.entries()]) {
        if (entry.dir === dir) cache.dormantFiles.delete(path);
      }
      for (const { path, entry } of scanned.dormant) {
        cache.dormantFiles.set(path, entry);
      }
      cache.recentDirs.set(dir, { dirMtimeMs, activeFiles });
      rescannedDirs.add(dir);
      return;
    }
    await mapLimited([...prev.activeFiles.entries()], DISCOVER_CONCURRENCY, async ([path, sessionId]) => {
      try {
        const info = await stat(path);
        if (info.mtimeMs >= sinceMs) found.push({ sessionId, path, mtimeMs: info.mtimeMs });
        else {
          prev.activeFiles.delete(path);
          if (info.mtimeMs >= dormantSinceMs) cache.dormantFiles.set(path, { sessionId, mtimeMs: info.mtimeMs, dir });
        }
      } catch {
        prev.activeFiles.delete(path);
      }
    });
  });

  if (needFull) {
    const next = new Map<string, string>();
    await mapLimited(oldList, DISCOVER_CONCURRENCY, async (dir) => {
      const scanned = await scanDir(dir, sinceMs, dormantSinceMs);
      for (const file of scanned.active) {
        next.set(file.path, file.sessionId);
        cache.dormantFiles.delete(file.path);
        found.push(file);
      }
      for (const { path, entry } of scanned.dormant) {
        cache.dormantFiles.set(path, entry);
      }
    });
    cache.oldActive = next;
    cache.fullScannedAt = now;
    cache.dormantCheckedAt = now;
    pruneCodexDormant(cache.dormantFiles, dormantSinceMs);
  } else {
    await mapLimited([...cache.oldActive.entries()], DISCOVER_CONCURRENCY, async ([path, sessionId]) => {
      try {
        const info = await stat(path);
        if (info.mtimeMs >= sinceMs) found.push({ sessionId, path, mtimeMs: info.mtimeMs });
        else {
          cache.oldActive.delete(path);
          if (info.mtimeMs >= dormantSinceMs) {
            const dir = path.slice(0, path.lastIndexOf("/"));
            cache.dormantFiles.set(path, { sessionId, mtimeMs: info.mtimeMs, dir });
          }
        }
      } catch {
        cache.oldActive.delete(path);
      }
    });

    if (now - cache.dormantCheckedAt >= DORMANT_RECHECK_MS) {
      cache.dormantCheckedAt = now;
      pruneCodexDormant(cache.dormantFiles, dormantSinceMs);
      const candidates = [...cache.dormantFiles.entries()]
        .filter(([, entry]) => !rescannedDirs.has(entry.dir))
        .sort((a, b) => b[1].mtimeMs - a[1].mtimeMs)
        .slice(0, DORMANT_MAX_FILES);
      await mapLimited(candidates, DISCOVER_CONCURRENCY, async ([path, entry]) => {
        try {
          const info = await stat(path);
          if (info.mtimeMs >= sinceMs) {
            cache.dormantFiles.delete(path);
            const recent = cache.recentDirs.get(entry.dir);
            if (recent) recent.activeFiles.set(path, entry.sessionId);
            else cache.oldActive.set(path, entry.sessionId);
            found.push({ sessionId: entry.sessionId, path, mtimeMs: info.mtimeMs });
          } else if (info.mtimeMs >= dormantSinceMs) {
            entry.mtimeMs = info.mtimeMs;
          } else {
            cache.dormantFiles.delete(path);
          }
        } catch {
          cache.dormantFiles.delete(path);
        }
      });
    } else if (rescannedDirs.size > 0) {
      pruneCodexDormant(cache.dormantFiles, dormantSinceMs);
    }
  }

  cache.lastSinceMs = sinceMs;
  codexDiscoverCache = cache;
  return found;
}

function discover(sinceMs: number): Promise<LogFile[]> {
  return discoverCodex(sinceMs);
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
