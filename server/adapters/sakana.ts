// Sakana Code: `~/.sakana/sessions.db` + `<project>/.sakana/sessions/<session>.jsonl`.
//
// 세션 목록·프로젝트 경로·제목·모델·사고 수준은 `$SAKANA_HOME/sessions.db`(SQLite)에 있고,
// 대화와 도구 호출·토큰 사용량은 프로젝트 안의 `.sakana/sessions/<id>.jsonl` 에 행 단위로 적힌다.
import { Database } from "bun:sqlite";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { sakanaDocOfCall } from "../doc.ts";
import type { LogReader } from "../tail.ts";
import { beginRow, emptySummary, isRecord, markLastToolError, num, pendingRequest, pushActivity, setPrompt, setReply, str, summarizeToolInput, type LogSummary } from "../summary.ts";
import type { Harness, LogFile } from "./types.ts";

const SESSION_ID = /^[a-z0-9][a-z0-9_-]{3,127}$/i;
const ROW_TTL_MS = 30_000;
const MISSING_TTL_MS = 2_000;
const ROWS_CACHE_MAX = 500;
const DISCOVER_LIMIT = 100;

export function sakanaHome(): string {
  return process.env.SAKANA_HOME || join(homedir(), ".sakana");
}

function isoAt(ts: unknown): string {
  if (typeof ts === "number" && Number.isFinite(ts) && ts > 0) return new Date(ts).toISOString();
  return str(ts) ?? "";
}

const SAKANA_PRAGMA = /[ \t]*<!--\s*pragma\[[^\]]+\][\s\S]*?-->[ \t]*\n?/g;

/**
 * Sakana Code 미들웨어가 모델 응답에 심는 숨김 지시 주석(`<!--pragma[@std/session-title] {...}-->` 등)을 걷어낸다.
 */
export function stripSakanaPragmas(text: string): string {
  if (!text.includes("pragma[")) return text;
  return text.replace(SAKANA_PRAGMA, "").replace(/\n{3,}/g, "\n\n").trim();
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((p) => (isRecord(p) ? (str(p.text) ?? "") : ""))
    .filter(Boolean)
    .join("\n");
}

function parseArgs(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function hasReasoning(items: unknown): boolean {
  if (!Array.isArray(items)) return false;
  return items.some((it) => isRecord(it) && (it.type === "reasoning" || Array.isArray(it.summary)));
}

export const sakanaReader: LogReader<LogSummary> = {
  init: emptySummary,
  // `model.before_call` 미들웨어 행은 시스템 프롬프트 전문을 통째로 싣고 다녀 크다 — 파싱하지 않는다.
  want: (line) => line.length < 4096 || !line.slice(0, 160).includes('"point":"model.before_call"'),
  feed(s, row, pos) {
    beginRow(s, pos);
    if (!isRecord(row)) return;
    const at = isoAt(row.ts);
    switch (row.type) {
      case "message": {
        const role = str(row.role);
        if (role === "user") {
          const text = messageText(row.content).trim();
          if (!text) break;
          s.compacted = false;
          s.turnOpen = true;
          s.open.clear();
          s.docCalls = undefined;
          s.sawPromptRow = true;
          setPrompt(s, text);
          s.lastPromptAt = at;
          pushActivity(s, "user", "", text, at);
        } else if (role === "assistant") {
          s.sawAssistant = true;
          s.compacted = false;
          const calls = Array.isArray(row.tool_calls) ? row.tool_calls : [];
          const text = stripSakanaPragmas(messageText(row.content)).trim();
          if (calls.length === 0 && !text && hasReasoning(row.response_items)) {
            pushActivity(s, "thinking", "", "", at);
            break;
          }
          for (const tc of calls) {
            if (!isRecord(tc)) continue;
            const fn = isRecord(tc.function) ? tc.function : undefined;
            const name = str(fn?.name) ?? str(tc.name) ?? "tool";
            const input = parseArgs(fn?.arguments ?? tc.arguments ?? tc.input);
            pushActivity(s, "tool", name, summarizeToolInput(input), at, input);
            const id = str(tc.id);
            if (id) s.open.set(id, pendingRequest(name, input, at));
            const doc = id ? sakanaDocOfCall(name, input, at) : undefined;
            if (id && doc) (s.docCalls ??= new Map()).set(id, doc);
          }
          if (calls.length > 0) s.turnOpen = true;
          if (text) {
            setReply(s, text);
            pushActivity(s, "text", "", text, at);
            if (calls.length === 0) s.turnOpen = false;
          }
        } else if (role === "tool") {
          const id = str(row.tool_call_id);
          if (id) s.open.delete(id);
          const failed = (typeof row.exit_code === "number" && row.exit_code !== 0) || row.is_error === true;
          const doc = id ? s.docCalls?.get(id) : undefined;
          if (id && doc) {
            s.docCalls?.delete(id);
            if (!failed) s.doc = doc;
          }
          if (failed) markLastToolError(s);
        }
        break;
      }
      case "token_usage": {
        s.contextTokens = num(row.context_tokens) ?? s.contextTokens;
        s.contextWindow = num(row.context_window) ?? s.contextWindow;
        break;
      }
      case "middleware": {
        const applied = Array.isArray(row.applied) ? row.applied : [];
        for (const item of applied) {
          if (!isRecord(item)) continue;
          const action = str(item.action);
          if (action === "session.title.set") {
            const title = str(item.after)?.trim();
            if (title) s.title = title;
          } else if (action && action.includes("compact")) {
            s.compacted = true;
            const summary = str(item.after)?.trim() ?? "";
            pushActivity(s, "compact", "", summary, at);
          }
        }
        break;
      }
    }
  },
  // 모델 이름은 sessions.db 에 따로 있어 JSONL 에 없다 — 응답 행을 하나라도 봤으면 꼬리 창을 더 키우지 않는다.
  ready: (s) => s.sawAssistant,
};

interface SessionRow {
  project: string;
  title?: string;
  model?: string;
  effort?: string;
}

const rowsCache = new Map<string, { at: number; row: SessionRow | null | undefined }>();

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

interface DbHandle {
  db: Database;
  byId: ReturnType<Database["query"]>;
  recent: ReturnType<Database["query"]>;
  byProject: ReturnType<Database["query"]>;
}

const dbs = new Map<string, DbHandle>();

function closeDb(dbPath: string): void {
  const handle = dbs.get(dbPath);
  if (!handle) return;
  dbs.delete(dbPath);
  try {
    handle.db.close();
  } catch {
    // 이미 닫힌 핸들은 무시한다.
  }
}

function openDb(dbPath: string): DbHandle {
  const existing = dbs.get(dbPath);
  if (existing) return existing;
  if (dbs.size >= 8) {
    const oldest = dbs.keys().next().value;
    if (oldest !== undefined) closeDb(oldest);
  }
  const db = new Database(dbPath, { readonly: true });
  try {
    const byId = db.query("select project, name, title, model, reasoning_effort from sessions where id = ?");
    const recent = db.query("select id, project, updated_at from sessions where updated_at >= ? order by updated_at desc limit ?");
    const byProject = db.query("select id from sessions where project = ? and updated_at >= ? order by updated_at asc limit 16");
    const handle = { db, byId, recent, byProject };
    dbs.set(dbPath, handle);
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

function dbPath(): string {
  return join(sakanaHome(), "sessions.db");
}

function readSession(sessionId: string): SessionRow | null | undefined {
  const path = dbPath();
  const key = `${path}\0${sessionId}`;
  const hit = rowsCache.get(key);
  if (hit && Date.now() - hit.at < (hit.row == null ? MISSING_TTL_MS : ROW_TTL_MS)) return hit.row;
  let row: SessionRow | null | undefined;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const reused = dbs.has(path);
    try {
      const r = openDb(path).byId.get(sessionId) as { project?: string; name?: string | null; title?: string; model?: string; reasoning_effort?: string } | null;
      if (!r || typeof r.project !== "string" || !r.project) {
        row = null;
      } else {
        row = {
          project: r.project,
          title: r.name?.trim() || r.title?.trim() || undefined,
          model: r.model?.trim() || undefined,
          effort: r.reasoning_effort?.trim().toLowerCase() || undefined,
        };
      }
      break;
    } catch {
      closeDb(path);
      if (!reused) break;
    }
  }
  setBounded(rowsCache, key, { at: Date.now(), row }, ROWS_CACHE_MAX);
  return row;
}

function logPath(project: string, sessionId: string): string {
  return join(project, ".sakana", "sessions", `${sessionId}.jsonl`);
}

function trimSlash(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

/**
 * 셸 실행 폴백으로 띄운 pane 의 Sakana 세션을 `$SAKANA_HOME/sessions.db` 에서 찾는다.
 * `sakana` 는 시작 직후 `sessions.db` 와 빈 `.jsonl` 을 곧바로 생성하므로, 프로젝트 경로와 시작 시각으로
 * 다른 pane 에 아직 배정되지 않은 새 세션을 특정할 수 있다.
 */
export async function findSakanaSession(project: string, sinceMs: number, exclude?: ReadonlySet<string>): Promise<string | undefined> {
  if (!project) return undefined;
  const norm = trimSlash(project);
  const real = await realpath(norm).then(trimSlash, () => norm);
  const candidates = real !== norm ? [norm, real] : [norm];
  const path = dbPath();
  for (const dir of candidates) {
    let rows: Array<{ id?: string }> = [];
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const reused = dbs.has(path);
      try {
        rows = openDb(path).byProject.all(dir, sinceMs) as Array<{ id?: string }>;
        break;
      } catch {
        closeDb(path);
        if (!reused) return undefined;
      }
    }
    for (const r of rows) {
      if (typeof r.id !== "string" || !SESSION_ID.test(r.id) || exclude?.has(r.id)) continue;
      try {
        await stat(logPath(dir, r.id));
        return r.id;
      } catch {
        // 아직 JSONL 파일이 없으면 다음 후보를 본다.
      }
    }
  }
  return undefined;
}

async function discover(sinceMs: number): Promise<LogFile[]> {
  const path = dbPath();
  let rows: Array<{ id?: string; project?: string }> = [];
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const reused = dbs.has(path);
    try {
      rows = openDb(path).recent.all(sinceMs, DISCOVER_LIMIT) as Array<{ id?: string; project?: string }>;
      break;
    } catch {
      closeDb(path);
      if (!reused) return [];
    }
  }
  const found: LogFile[] = [];
  await Promise.all(
    rows.map(async (r) => {
      if (typeof r.id !== "string" || !SESSION_ID.test(r.id) || typeof r.project !== "string" || !r.project) return;
      const file = logPath(r.project, r.id);
      try {
        const info = await stat(file);
        if (info.mtimeMs >= sinceMs) found.push({ sessionId: r.id, path: file, mtimeMs: info.mtimeMs, cwd: r.project });
      } catch {
        // 삭제됐거나 아직 기록되지 않은 세션 파일은 건너뛴다.
      }
    }),
  );
  return found;
}

export const sakana: Harness = {
  vendor: "sakana",
  matches: (agent) => agent === "sakana" || /^sakana[-._]/.test(agent) || agent.startsWith("sakanacode"),
  reader: sakanaReader,
  async resolve(sessionId) {
    if (!SESSION_ID.test(sessionId)) return null;
    const row = readSession(sessionId);
    if (!row) return null;
    const file = logPath(row.project, sessionId);
    try {
      await stat(file);
      return file;
    } catch {
      return null;
    }
  },
  async title(sessionId) {
    return SESSION_ID.test(sessionId) ? readSession(sessionId)?.title : undefined;
  },
  async sessionModel(sessionId) {
    return SESSION_ID.test(sessionId) ? readSession(sessionId)?.model : undefined;
  },
  async sessionEffort(sessionId) {
    return SESSION_ID.test(sessionId) ? readSession(sessionId)?.effort : undefined;
  },
  discover,
};
