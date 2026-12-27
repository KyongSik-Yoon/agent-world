// 세션(paneId)별 대화창(.compose textarea) 작성 초안을 localStorage 에 TTL 과 용량 상한을 두고 보관한다.
// localStorage 에 접근할 수 없는 환경(사설 모드·보안 정책·용량 초과)에서는 메모리 맵으로 자연스럽게 폴백한다.

export interface DraftStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface ComposeDraftEntry {
  text: string;
  at: number;
}

export interface ComposeDraftOptions {
  storageKey?: string;
  ttlMs?: number;
  maxEntries?: number;
  maxChars?: number;
  storage?: DraftStorage | null;
  now?: () => number;
}

/** 세션별 대화창 초안을 저장하는 localStorage 키. */
export const COMPOSE_DRAFTS_KEY = "agent-world.compose-drafts";
/** 초안 보관 유효 시간(24시간). */
export const COMPOSE_DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
/** 함께 보관하는 최대 세션 초안 개수. */
export const COMPOSE_DRAFT_MAX_ENTRIES = 50;
/** 함께 보관하는 초안 총 글자 수 상한(localStorage 비대화 방지). */
export const COMPOSE_DRAFT_MAX_CHARS = 200_000;

/** 전송에 성공한 앞부분(sent)을 현재 입력에서 덜어 낸다. 보내는 사이에 이어서 친 글만 남는다. */
export function remainingAfterSubmit(current: string, sent: string): string {
  return current.startsWith(sent) ? current.slice(sent.length) : current;
}

function defaultStorage(): DraftStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export class ComposeDraftStore {
  private readonly storageKey: string;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly maxChars: number;
  private readonly customStorage: DraftStorage | null | undefined;
  private readonly now: () => number;
  /** localStorage 를 못 쓸 때 쓰는 메모리 폴백. */
  private readonly fallback = new Map<string, ComposeDraftEntry>();
  /** 마지막으로 storage 에서 읽거나 쓴 직렬화 원문과 파싱 결과 캐시 — 외부(다른 탭·테스트)에서 값이 바뀌면 즉시 무효화된다. */
  private lastRaw: string | null | undefined = undefined;
  private cachedEntries: Map<string, ComposeDraftEntry> | null = null;
  private nextExpireAt = Infinity;

  constructor(opts: ComposeDraftOptions = {}) {
    this.storageKey = opts.storageKey ?? COMPOSE_DRAFTS_KEY;
    this.ttlMs = opts.ttlMs ?? COMPOSE_DRAFT_TTL_MS;
    this.maxEntries = opts.maxEntries ?? COMPOSE_DRAFT_MAX_ENTRIES;
    this.maxChars = opts.maxChars ?? COMPOSE_DRAFT_MAX_CHARS;
    this.customStorage = opts.storage;
    this.now = opts.now ?? Date.now;
  }

  /** 세션의 초안을 읽는다. 없거나 만료됐으면 null 을 돌려주고 만료 항목을 정리한다. */
  get(key: string): string | null {
    if (!key) return null;
    const now = this.now();
    const { entries, storage } = this.load(now);
    const entry = entries.get(key);
    if (!entry) return null;
    // storage 가 있는 경우 load() 에서 이미 만료 정리가 끝났지만, 안전하게 한 번 더 확인한다.
    if (now - entry.at >= this.ttlMs) {
      entries.delete(key);
      this.syncFallback(entries);
      if (storage) this.persist(storage, entries);
      return null;
    }
    return entry.text;
  }

  /** 세션의 초안을 저장한다. 비었거나 공백뿐이면 해당 초안을 지운다. */
  set(key: string, text: string): void {
    if (!key) return;
    if (!text.trim()) {
      this.delete(key);
      return;
    }
    const now = this.now();
    const { entries, storage } = this.load(now);
    entries.set(key, { text, at: now });
    this.pruneAndTrim(entries, now);
    this.syncFallback(entries);
    if (storage) this.persist(storage, entries);
  }

  /** 전송 성공 뒤 보낸 글(sent)을 저장된 초안에서 덜어 낸다. 남은 글이 비거나 공백뿐이면 삭제한다. */
  consumeSent(key: string, sent: string): void {
    const saved = this.get(key);
    if (saved === null) return;
    this.set(key, remainingAfterSubmit(saved, sent));
  }

  /** 세션의 초안을 지우고 만료 항목도 함께 정리한다. */
  delete(key: string): void {
    if (!key) return;
    const now = this.now();
    const { entries, storage, dirty } = this.load(now);
    const removed = entries.delete(key);
    if (!removed && !dirty) return;
    this.syncFallback(entries);
    if (storage) this.persist(storage, entries);
  }

  private resolveStorage(): DraftStorage | null {
    return this.customStorage !== undefined ? this.customStorage : defaultStorage();
  }

  private invalidateCache(): void {
    this.lastRaw = undefined;
    this.cachedEntries = null;
    this.nextExpireAt = Infinity;
  }

  private load(now: number): { entries: Map<string, ComposeDraftEntry>; storage: DraftStorage | null; dirty: boolean } {
    const storage = this.resolveStorage();
    if (!storage) {
      this.invalidateCache();
      const entries = new Map(this.fallback);
      const dirty = this.pruneAndTrim(entries, now);
      if (dirty) this.syncFallback(entries);
      return { entries, storage: null, dirty };
    }
    let raw: string | null;
    try {
      raw = storage.getItem(this.storageKey);
    } catch {
      this.invalidateCache();
      const entries = new Map(this.fallback);
      const dirty = this.pruneAndTrim(entries, now);
      if (dirty) this.syncFallback(entries);
      return { entries, storage: null, dirty };
    }

    const entries = new Map<string, ComposeDraftEntry>();
    let dirty = false;
    if (raw === this.lastRaw && this.cachedEntries !== null) {
      if (now < this.nextExpireAt) {
        return { entries: this.cachedEntries, storage, dirty: false };
      }
      for (const [k, v] of this.cachedEntries) entries.set(k, v);
    } else if (raw) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
            if (!k || !v || typeof v !== "object") {
              dirty = true;
              continue;
            }
            const { text, at } = v as { text?: unknown; at?: unknown };
            if (typeof text !== "string" || !text.trim() || typeof at !== "number" || !Number.isFinite(at)) {
              dirty = true;
              continue;
            }
            entries.set(k, { text, at });
          }
        } else {
          dirty = true;
        }
      } catch {
        dirty = true;
      }
    }

    if (this.pruneAndTrim(entries, now)) dirty = true;
    this.syncFallback(entries);
    if (dirty) {
      this.persist(storage, entries);
    } else {
      this.rememberCache(raw, entries);
    }
    return { entries, storage, dirty };
  }

  private rememberCache(raw: string | null, entries: Map<string, ComposeDraftEntry>): void {
    this.lastRaw = raw;
    this.cachedEntries = entries;
    let next = Infinity;
    for (const v of entries.values()) {
      const exp = v.at + this.ttlMs;
      if (exp < next) next = exp;
    }
    this.nextExpireAt = next;
  }

  private pruneAndTrim(entries: Map<string, ComposeDraftEntry>, now: number): boolean {
    let changed = false;
    for (const [k, v] of entries) {
      if (!v.text.trim() || now - v.at >= this.ttlMs) {
        entries.delete(k);
        changed = true;
      }
    }
    if (entries.size === 0) return changed;

    // 최신 순으로 정렬해 개수·총 글자 수 상한을 넘는 오래된 항목부터 덜어 낸다.
    const ordered = [...entries.entries()].sort((a, b) => b[1].at - a[1].at);
    const kept: Array<[string, ComposeDraftEntry]> = [];
    let chars = 0;
    for (const item of ordered) {
      const len = item[1].text.length;
      if (kept.length >= this.maxEntries || chars + len > this.maxChars) {
        changed = true;
        continue;
      }
      kept.push(item);
      chars += len;
    }

    if (changed) {
      entries.clear();
      for (const [k, v] of kept) entries.set(k, v);
    }
    return changed;
  }

  private syncFallback(entries: Map<string, ComposeDraftEntry>): void {
    this.fallback.clear();
    for (const [k, v] of entries) this.fallback.set(k, v);
  }

  private persist(storage: DraftStorage, entries: Map<string, ComposeDraftEntry>): void {
    try {
      if (entries.size === 0) {
        storage.removeItem(this.storageKey);
        this.rememberCache(null, new Map());
        return;
      }
      const list = [...entries.entries()].sort((a, b) => b[1].at - a[1].at);
      while (list.length > 0) {
        try {
          const json = JSON.stringify(Object.fromEntries(list));
          storage.setItem(this.storageKey, json);
          const kept = new Map(list);
          this.syncFallback(kept);
          this.rememberCache(json, kept);
          return;
        } catch {
          // 저장소 용량 부족이면 가장 오래된 항목부터 덜어 내어 다시 쓴다.
          list.pop();
        }
      }
      storage.removeItem(this.storageKey);
      this.syncFallback(new Map());
      this.rememberCache(null, new Map());
    } catch {
      // 저장소를 쓸 수 없는 환경에서는 메모리 폴백만 유지한다.
      this.invalidateCache();
    }
  }
}

// ── 질문 카드(AskDraft) 초안 저장소 ────────────────────────────────────────────────────────

/** 질문 카드 초안을 저장하는 localStorage 키. */
export const ASK_DRAFTS_KEY = "agent-world.ask-drafts";
/** 질문 카드 초안 보관 유효 시간(24시간). */
export const ASK_DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
/** 함께 보관하는 최대 질문 카드 초안 개수. */
export const ASK_DRAFT_MAX_ENTRIES = 20;

export interface StoredAskDraft {
  picks: string[][];
  text: string[];
  at: number;
}

export interface AskDraftStoreOptions {
  storageKey?: string;
  ttlMs?: number;
  maxEntries?: number;
  storage?: DraftStorage | null;
  now?: () => number;
}

function hasStoredAskContent(entry: Pick<StoredAskDraft, "picks" | "text">): boolean {
  return entry.picks.some((p) => p.length > 0) || entry.text.some((s) => s.trim().length > 0);
}

function parseStoredAskDraft(raw: unknown): StoredAskDraft | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { picks, text, at } = raw as { picks?: unknown; text?: unknown; at?: unknown };
  if (!Array.isArray(picks) || !Array.isArray(text) || picks.length !== text.length || picks.length === 0) return null;
  if (typeof at !== "number" || !Number.isFinite(at)) return null;
  const cleanPicks: string[][] = [];
  const cleanText: string[] = [];
  for (let i = 0; i < picks.length; i += 1) {
    const p = picks[i];
    const s = text[i];
    if (!Array.isArray(p) || !p.every((x): x is string => typeof x === "string")) return null;
    if (typeof s !== "string") return null;
    cleanPicks.push([...p]);
    cleanText.push(s);
  }
  const entry: StoredAskDraft = { picks: cleanPicks, text: cleanText, at };
  return hasStoredAskContent(entry) ? entry : null;
}

export class AskDraftStore {
  private readonly storageKey: string;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly customStorage: DraftStorage | null | undefined;
  private readonly now: () => number;
  /** localStorage 를 못 쓸 때 쓰는 메모리 폴백. */
  private readonly fallback = new Map<string, StoredAskDraft>();

  constructor(opts: AskDraftStoreOptions = {}) {
    this.storageKey = opts.storageKey ?? ASK_DRAFTS_KEY;
    this.ttlMs = opts.ttlMs ?? ASK_DRAFT_TTL_MS;
    this.maxEntries = opts.maxEntries ?? ASK_DRAFT_MAX_ENTRIES;
    this.customStorage = opts.storage;
    this.now = opts.now ?? Date.now;
  }

  /** 저장소에서 만료되지 않은 유효한 질문 초안 전체를 읽는다. 손상·만료 항목은 정리한다. */
  loadAll(): Map<string, StoredAskDraft> {
    const now = this.now();
    const storage = this.resolveStorage();
    if (!storage) {
      const entries = new Map(this.fallback);
      if (this.pruneAndTrim(entries, now)) this.syncFallback(entries);
      return entries;
    }
    let raw: string | null;
    try {
      raw = storage.getItem(this.storageKey);
    } catch {
      const entries = new Map(this.fallback);
      if (this.pruneAndTrim(entries, now)) this.syncFallback(entries);
      return entries;
    }

    const entries = new Map<string, StoredAskDraft>();
    let dirty = false;
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
            if (!k) {
              dirty = true;
              continue;
            }
            const clean = parseStoredAskDraft(v);
            if (!clean) {
              dirty = true;
              continue;
            }
            entries.set(k, clean);
          }
        } else {
          dirty = true;
        }
      } catch {
        dirty = true;
      }
    }

    if (this.pruneAndTrim(entries, now)) dirty = true;
    this.syncFallback(entries);
    if (dirty) this.persist(storage, entries);
    return entries;
  }

  /** 질문 초안 맵 전체를 TTL·개수 상한을 적용해 저장한다. 비어 있으면 키를 지운다. */
  saveAll(input: ReadonlyMap<string, StoredAskDraft>): void {
    const now = this.now();
    const entries = new Map<string, StoredAskDraft>();
    for (const [k, v] of input) {
      if (!k) continue;
      const clean = parseStoredAskDraft(v);
      if (clean) entries.set(k, clean);
    }
    this.pruneAndTrim(entries, now);
    this.syncFallback(entries);
    const storage = this.resolveStorage();
    if (storage) this.persist(storage, entries);
  }

  private resolveStorage(): DraftStorage | null {
    return this.customStorage !== undefined ? this.customStorage : defaultStorage();
  }

  private pruneAndTrim(entries: Map<string, StoredAskDraft>, now: number): boolean {
    let changed = false;
    for (const [k, v] of entries) {
      if (!hasStoredAskContent(v) || now - v.at >= this.ttlMs) {
        entries.delete(k);
        changed = true;
      }
    }
    if (entries.size <= this.maxEntries) return changed;
    const kept = [...entries.entries()].sort((a, b) => b[1].at - a[1].at).slice(0, this.maxEntries);
    entries.clear();
    for (const [k, v] of kept) entries.set(k, v);
    return true;
  }

  private syncFallback(entries: Map<string, StoredAskDraft>): void {
    this.fallback.clear();
    for (const [k, v] of entries) this.fallback.set(k, v);
  }

  private persist(storage: DraftStorage, entries: Map<string, StoredAskDraft>): void {
    try {
      if (entries.size === 0) {
        storage.removeItem(this.storageKey);
        return;
      }
      const list = [...entries.entries()].sort((a, b) => b[1].at - a[1].at);
      while (list.length > 0) {
        try {
          storage.setItem(this.storageKey, JSON.stringify(Object.fromEntries(list)));
          this.syncFallback(new Map(list));
          return;
        } catch {
          // 저장소 용량 부족이면 가장 오래된 항목부터 덜어 내어 다시 쓴다.
          list.pop();
        }
      }
      storage.removeItem(this.storageKey);
      this.syncFallback(new Map());
    } catch {
      // 저장소를 쓸 수 없는 환경에서는 메모리 폴백만 유지한다.
    }
  }
}

// ── 플랜·아티팩트·문서·응답(PlanReader) 초안 저장소 ────────────────────────────────────────

/** 플랜·아티팩트·문서·응답 초안을 저장하는 localStorage 키. */
export const PLAN_DRAFTS_KEY = "agent-world.plan-drafts";
/** 플랜·문서 초안 보관 유효 시간(24시간). */
export const PLAN_DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
/** 함께 보관하는 최대 플랜·문서 초안 개수. */
export const PLAN_DRAFT_MAX_ENTRIES = 24;
/** 함께 보관하는 플랜·문서 초안 총 글자 수 상한. */
export const PLAN_DRAFT_MAX_CHARS = 200_000;

export type StoredPlanKind = "plan" | "artifact" | "doc" | "reply" | "activity";

const VALID_PLAN_KINDS = new Set<string>(["plan", "artifact", "doc", "reply", "activity"]);

export interface StoredPlanLineNote {
  from: number;
  to: number;
  body: string;
}

export interface StoredPlanDraft {
  agentId: string;
  kind: StoredPlanKind;
  stamp?: number | string;
  note: string;
  notes: StoredPlanLineNote[];
  at: number;
}

export interface PlanDraftStoreOptions {
  storageKey?: string;
  ttlMs?: number;
  maxEntries?: number;
  maxChars?: number;
  storage?: DraftStorage | null;
  now?: () => number;
}

function hasStoredPlanContent(entry: Pick<StoredPlanDraft, "note" | "notes">): boolean {
  return entry.note.trim().length > 0 || entry.notes.length > 0;
}

function planDraftChars(entry: Pick<StoredPlanDraft, "note" | "notes">): number {
  let chars = entry.note.length;
  for (const n of entry.notes) chars += n.body.length;
  return chars;
}

function parseStoredPlanDraft(raw: unknown): StoredPlanDraft | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { agentId, kind, stamp, note, notes, at } = raw as {
    agentId?: unknown;
    kind?: unknown;
    stamp?: unknown;
    note?: unknown;
    notes?: unknown;
    at?: unknown;
  };
  if (typeof agentId !== "string" || !agentId) return null;
  if (typeof kind !== "string" || !VALID_PLAN_KINDS.has(kind)) return null;
  if (stamp !== undefined && typeof stamp !== "string" && (typeof stamp !== "number" || !Number.isFinite(stamp))) return null;
  if (typeof note !== "string") return null;
  if (!Array.isArray(notes)) return null;
  if (typeof at !== "number" || !Number.isFinite(at)) return null;

  const cleanNotes: StoredPlanLineNote[] = [];
  for (const item of notes) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const { from, to, body } = item as { from?: unknown; to?: unknown; body?: unknown };
    if (
      typeof from !== "number" ||
      typeof to !== "number" ||
      !Number.isInteger(from) ||
      !Number.isInteger(to) ||
      from < 1 ||
      to < from ||
      typeof body !== "string" ||
      !body.trim()
    ) {
      return null;
    }
    cleanNotes.push({ from, to, body });
  }

  const entry: StoredPlanDraft = {
    agentId,
    kind: kind as StoredPlanKind,
    ...(stamp === undefined ? {} : { stamp }),
    note,
    notes: cleanNotes,
    at,
  };
  return hasStoredPlanContent(entry) ? entry : null;
}

export class PlanDraftStore {
  private readonly storageKey: string;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly maxChars: number;
  private readonly customStorage: DraftStorage | null | undefined;
  private readonly now: () => number;
  /** localStorage 를 못 쓸 때 쓰는 메모리 폴백. */
  private readonly fallback = new Map<string, StoredPlanDraft>();

  constructor(opts: PlanDraftStoreOptions = {}) {
    this.storageKey = opts.storageKey ?? PLAN_DRAFTS_KEY;
    this.ttlMs = opts.ttlMs ?? PLAN_DRAFT_TTL_MS;
    this.maxEntries = opts.maxEntries ?? PLAN_DRAFT_MAX_ENTRIES;
    this.maxChars = opts.maxChars ?? PLAN_DRAFT_MAX_CHARS;
    this.customStorage = opts.storage;
    this.now = opts.now ?? Date.now;
  }

  /** 저장소에서 만료되지 않은 유효한 플랜·문서 초안 전체를 읽는다. 손상·만료 항목은 정리한다. */
  loadAll(): Map<string, StoredPlanDraft> {
    const now = this.now();
    const storage = this.resolveStorage();
    if (!storage) {
      const entries = new Map(this.fallback);
      if (this.pruneAndTrim(entries, now)) this.syncFallback(entries);
      return entries;
    }
    let raw: string | null;
    try {
      raw = storage.getItem(this.storageKey);
    } catch {
      const entries = new Map(this.fallback);
      if (this.pruneAndTrim(entries, now)) this.syncFallback(entries);
      return entries;
    }

    const entries = new Map<string, StoredPlanDraft>();
    let dirty = false;
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
            if (!k) {
              dirty = true;
              continue;
            }
            const clean = parseStoredPlanDraft(v);
            if (!clean) {
              dirty = true;
              continue;
            }
            entries.set(k, clean);
          }
        } else {
          dirty = true;
        }
      } catch {
        dirty = true;
      }
    }

    if (this.pruneAndTrim(entries, now)) dirty = true;
    this.syncFallback(entries);
    if (dirty) this.persist(storage, entries);
    return entries;
  }

  /** 플랜·문서 초안 맵 전체를 TTL·개수·총 글자 수 상한을 적용해 저장한다. 비어 있으면 키를 지운다. */
  saveAll(input: ReadonlyMap<string, StoredPlanDraft>): void {
    const now = this.now();
    const entries = new Map<string, StoredPlanDraft>();
    for (const [k, v] of input) {
      if (!k) continue;
      const clean = parseStoredPlanDraft(v);
      if (clean) entries.set(k, clean);
    }
    this.pruneAndTrim(entries, now);
    this.syncFallback(entries);
    const storage = this.resolveStorage();
    if (storage) this.persist(storage, entries);
  }

  private resolveStorage(): DraftStorage | null {
    return this.customStorage !== undefined ? this.customStorage : defaultStorage();
  }

  private pruneAndTrim(entries: Map<string, StoredPlanDraft>, now: number): boolean {
    let changed = false;
    for (const [k, v] of entries) {
      if (!hasStoredPlanContent(v) || now - v.at >= this.ttlMs) {
        entries.delete(k);
        changed = true;
      }
    }
    if (entries.size === 0) return changed;

    const ordered = [...entries.entries()].sort((a, b) => b[1].at - a[1].at);
    const kept: Array<[string, StoredPlanDraft]> = [];
    let chars = 0;
    for (const item of ordered) {
      const len = planDraftChars(item[1]);
      if (kept.length >= this.maxEntries || chars + len > this.maxChars) {
        changed = true;
        continue;
      }
      kept.push(item);
      chars += len;
    }
    if (changed) {
      entries.clear();
      for (const [k, v] of kept) entries.set(k, v);
    }
    return changed;
  }

  private syncFallback(entries: Map<string, StoredPlanDraft>): void {
    this.fallback.clear();
    for (const [k, v] of entries) this.fallback.set(k, v);
  }

  private persist(storage: DraftStorage, entries: Map<string, StoredPlanDraft>): void {
    try {
      if (entries.size === 0) {
        storage.removeItem(this.storageKey);
        return;
      }
      const list = [...entries.entries()].sort((a, b) => b[1].at - a[1].at);
      while (list.length > 0) {
        try {
          storage.setItem(this.storageKey, JSON.stringify(Object.fromEntries(list)));
          this.syncFallback(new Map(list));
          return;
        } catch {
          // 저장소 용량 부족이면 가장 오래된 항목부터 덜어 내어 다시 쓴다.
          list.pop();
        }
      }
      storage.removeItem(this.storageKey);
      this.syncFallback(new Map());
    } catch {
      // 저장소를 쓸 수 없는 환경에서는 메모리 폴백만 유지한다.
    }
  }
}

// ── 마을 창(반장 빠른 지시·규칙·수첩) 초안 저장소 ──────────────────────────────────────────

/** 마을 창 초안을 저장하는 localStorage 키. */
export const PROJECT_DRAFTS_KEY = "agent-world.project-drafts";
/** 마을 창 초안 보관 유효 시간(24시간). */
export const PROJECT_DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
/** 함께 보관하는 최대 마을 창 초안 개수. */
export const PROJECT_DRAFT_MAX_ENTRIES = 24;
/** 함께 보관하는 마을 창 초안 총 글자 수 상한. 수첩 하나가 글과 기준 본문으로 64,000자까지 든다. */
export const PROJECT_DRAFT_MAX_CHARS = 300_000;

export type ProjectDraftKind = "compose" | "instructions" | "memory";

export interface StoredProjectDraft {
  text: string;
  /** 규칙·수첩만: 이 글을 쓰기 시작할 때의 서버 본문. 다시 열었을 때 그사이 바뀌었는지 이것으로 가린다. */
  base?: string;
  at: number;
}

export interface ProjectDraftStoreOptions {
  storageKey?: string;
  ttlMs?: number;
  maxEntries?: number;
  maxChars?: number;
  storage?: DraftStorage | null;
  now?: () => number;
}

const PROJECT_DRAFT_KEY_RE = /^(.+):(compose|instructions|memory)$/;

export function projectDraftKey(projectId: string, kind: ProjectDraftKind): string {
  return `${projectId}:${kind}`;
}

export function splitProjectDraftKey(key: string): { projectId: string; kind: ProjectDraftKind } | null {
  const m = PROJECT_DRAFT_KEY_RE.exec(key);
  return m ? { projectId: m[1]!, kind: m[2] as ProjectDraftKind } : null;
}

/** 문서를 통째로 비운 것도 초안이다 — 문서는 기준 본문과 다른지로, 지시는 글이 있는지로 가린다. */
function cleanProjectDraft(key: string, raw: unknown): StoredProjectDraft | null {
  const parts = splitProjectDraftKey(key);
  if (!parts || !raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { text, base, at } = raw as { text?: unknown; base?: unknown; at?: unknown };
  if (typeof text !== "string" || typeof at !== "number" || !Number.isFinite(at)) return null;
  if (parts.kind === "compose") return text.trim() ? { text, at } : null;
  return typeof base === "string" && text !== base ? { text, base, at } : null;
}

export class ProjectDraftStore {
  private readonly storageKey: string;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly maxChars: number;
  private readonly customStorage: DraftStorage | null | undefined;
  private readonly now: () => number;
  /** localStorage 를 못 쓸 때 쓰는 메모리 폴백. */
  private fallback = new Map<string, StoredProjectDraft>();

  constructor(opts: ProjectDraftStoreOptions = {}) {
    this.storageKey = opts.storageKey ?? PROJECT_DRAFTS_KEY;
    this.ttlMs = opts.ttlMs ?? PROJECT_DRAFT_TTL_MS;
    this.maxEntries = opts.maxEntries ?? PROJECT_DRAFT_MAX_ENTRIES;
    this.maxChars = opts.maxChars ?? PROJECT_DRAFT_MAX_CHARS;
    this.customStorage = opts.storage;
    this.now = opts.now ?? Date.now;
  }

  /** 만료되지 않은 초안 전체를 읽는다. 손상·만료 항목은 정리한다. */
  loadAll(): Map<string, StoredProjectDraft> {
    const { entries, storage, dirty } = this.read();
    if (dirty) this.write(storage, entries);
    return new Map(entries);
  }

  /**
   * 바뀐 초안만 반영한다(undefined 는 삭제). 저장된 것을 다시 읽어 그 위에 얹으므로,
   * 같은 브라우저의 다른 탭이 그사이 적어 둔 다른 초안을 덮어쓰지 않는다.
   */
  update(changes: ReadonlyMap<string, StoredProjectDraft | undefined>): void {
    if (changes.size === 0) return;
    const { entries, storage } = this.read();
    for (const [key, draft] of changes) {
      const clean = draft ? cleanProjectDraft(key, draft) : null;
      if (clean) entries.set(key, clean);
      else entries.delete(key);
    }
    this.write(storage, this.trim(entries));
  }

  private read(): { entries: Map<string, StoredProjectDraft>; storage: DraftStorage | null; dirty: boolean } {
    let storage = this.customStorage !== undefined ? this.customStorage : defaultStorage();
    let raw: string | null = null;
    try {
      raw = storage?.getItem(this.storageKey) ?? null;
    } catch {
      storage = null;
    }
    const entries = new Map<string, StoredProjectDraft>();
    let found = 0;
    if (!storage) {
      for (const [k, v] of this.fallback) entries.set(k, v);
      found = entries.size;
    } else if (raw) {
      // 읽을 수 없는 글이면 found 가 남아 아래에서 키를 지운다.
      found = 1;
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const items = Object.entries(parsed as Record<string, unknown>);
          found = items.length;
          for (const [k, v] of items) {
            const clean = cleanProjectDraft(k, v);
            if (clean) entries.set(k, clean);
          }
        }
      } catch {
        // 손상된 글은 버린다.
      }
    }
    const kept = this.trim(entries);
    return { entries: kept, storage, dirty: kept.size !== found };
  }

  /** 만료된 것을 빼고, 최신 순으로 개수·총 글자 수 상한까지만 남긴다. */
  private trim(entries: ReadonlyMap<string, StoredProjectDraft>): Map<string, StoredProjectDraft> {
    const now = this.now();
    const kept = new Map<string, StoredProjectDraft>();
    let chars = 0;
    for (const [k, v] of [...entries].sort((a, b) => b[1].at - a[1].at)) {
      const len = v.text.length + (v.base?.length ?? 0);
      if (now - v.at >= this.ttlMs || kept.size >= this.maxEntries || chars + len > this.maxChars) continue;
      kept.set(k, v);
      chars += len;
    }
    return kept;
  }

  /** entries 는 최신 순이다. 저장소가 꽉 찼으면 오래된 것부터 덜어 내며 다시 쓴다. */
  private write(storage: DraftStorage | null, entries: Map<string, StoredProjectDraft>): void {
    this.fallback = entries;
    if (!storage) return;
    const list = [...entries];
    for (; list.length > 0; list.pop()) {
      try {
        storage.setItem(this.storageKey, JSON.stringify(Object.fromEntries(list)));
        return;
      } catch {
        // 하나 덜어 내고 다시 쓴다.
      }
    }
    try {
      storage.removeItem(this.storageKey);
    } catch {
      // 저장소를 쓸 수 없으면 메모리 폴백만 남는다.
    }
  }
}
