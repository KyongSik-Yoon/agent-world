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
