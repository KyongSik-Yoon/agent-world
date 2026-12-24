// 마지막 응답에 언급된 파일들을 목록으로 넘겨 보거나 본문 링크 클릭으로 바로 미리 보는 창.
//
// 이미지(png·jpg·gif·webp·svg)는 인증 헤더를 실은 fetch → blob URL 로 그려 키가 주소에 남지 않게 하고,
// 마크다운·CSV/TSV·JSON 은 읽기 좋은 보기와 원문 보기를 오갈 수 있게 하며, 코드 파일은 확장자에 맞춘
// 경량 신택스 하이라이팅과 스크롤 기반 점진 렌더링으로 큰 파일에서도 부하를 줄인다.
import { parseFileRef, type ReplyFileEntry, type ReplyFiles, type ReplyFileTextResponse } from "../shared/reply-files.ts";
import type { AgentView } from "../shared/types.ts";
import { ApiError, get, headers, parseErrorBody } from "./api.ts";
import { h, icon, prose, type ProseOptions } from "./dom.ts";
import { fileSize } from "./format.ts";
import { createHighlightState, fillHighlightedLine, formatJson, langOfExt, parseDelimited, type HighlightLang, type HighlightState } from "./highlight.ts";
import { t } from "./i18n.ts";

/** 큰 텍스트·코드 파일을 한 번에 DOM 으로 다 그리지 않고 스크롤에 맞춰 이어 붙이는 단위. */
const CHUNK_LINES = 300;
/** 파일 전환 시 로컬 응답이 빠르게 오면 "읽는 중…" 깜빡임을 보이지 않도록 기다리는 시간(ms). */
const LOADING_DELAY_MS = 120;
/** 에이전트·응답별 검증 완료 파일 목록 캐시 상한. */
const REPLY_FILES_CACHE_MAX = 32;
/** 에이전트·잘린 응답별 전문 캐시 항목 수 상한. */
const FULL_REPLY_CACHE_MAX = 16;
/** 에이전트·잘린 응답별 전문 캐시 총 문자 수 상한(2M자 ≈ 4MB UTF-16). */
const FULL_REPLY_CACHE_CHARS = 2 * 1024 * 1024;
/** 못 받았으면 다시 묻기까지 쉬는 시간(ms). 잇달아 실패하면 늘어나고 끝 값에 머문다. */
const RETRY_REST_MS = [3_000, 10_000, 30_000, 60_000];

const replyFilesCache = new Map<string, ReplyFiles>();
const replyFilesInFlight = new Map<string, Promise<ReplyFiles | undefined>>();
const fullReplyCache = new Map<string, string>();
let fullReplyCacheChars = 0;
const fullReplyInFlight = new Map<string, Promise<string | undefined>>();
/** 창마다 지금 기다리는 응답. 큰 창은 파일 목록과 전문을 함께 기다리므로 물음마다 따로 둔다. */
type Waiting = WeakMap<object, { key: string; cancel: () => void }>;
const replyFilesWaiting: Waiting = new WeakMap();
const fullReplyWaiting: Waiting = new WeakMap();
/** 못 받고 쉬는 물음을 깨우는 함수들. */
const resting = new Set<() => void>();

/** 긴 응답 전체를 Map 키로 복사하지 않도록 고정 길이 지문 키를 만든다(O(1)). */
export function replyCacheKey(agentId: string, reply: string): string {
  const len = reply.length;
  if (len <= 256) return `${agentId}\u0000${len}\u0000${reply}`;
  const q1 = len >> 2;
  const mid = len >> 1;
  const q3 = (len * 3) >> 2;
  return `${agentId}\u0000${len}\u0000${reply.slice(0, 64)}\u0000${reply.slice(q1, q1 + 32)}\u0000${reply.slice(mid, mid + 32)}\u0000${reply.slice(q3, q3 + 32)}\u0000${reply.slice(-64)}`;
}

export function rememberFullReply(agentId: string, clippedReply: string, fullText: string): void {
  const key = replyCacheKey(agentId, clippedReply);
  const prev = fullReplyCache.get(key);
  if (prev !== undefined) {
    fullReplyCacheChars -= prev.length;
    fullReplyCache.delete(key);
  }
  fullReplyCache.set(key, fullText);
  fullReplyCacheChars += fullText.length;
  while (fullReplyCache.size > FULL_REPLY_CACHE_MAX || (fullReplyCache.size > 1 && fullReplyCacheChars > FULL_REPLY_CACHE_CHARS)) {
    const oldest = fullReplyCache.entries().next().value;
    if (!oldest) break;
    fullReplyCache.delete(oldest[0]);
    fullReplyCacheChars -= oldest[1].length;
  }
}

/** 테스트용 캐시 초기화. */
export function clearReplyCachesForTest(): void {
  replyFilesCache.clear();
  replyFilesInFlight.clear();
  fullReplyCache.clear();
  fullReplyCacheChars = 0;
  fullReplyInFlight.clear();
  resting.clear();
}

/** 이미 서버에서 받아 온 마지막 응답 전문 캐시 조회(없으면 undefined). */
export function getCachedFullReply(agentId: string, clippedReply: string): string | undefined {
  if (!agentId || !clippedReply) return undefined;
  return fullReplyCache.get(replyCacheKey(agentId, clippedReply));
}

/**
 * 잘린 마지막 응답의 전문을 `/api/reply-text`에서 1회만 조회해 캐시한다(동시 요청 중복 제거). 못 받았으면 undefined —
 * 잘린 글을 전문으로 기억해 두면 서버가 돌아와도 다시 묻지 않아, 앱을 새로 열 때까지 뒤가 잘려 있다.
 */
export function ensureFullReply(agentId: string, clippedReply: string): Promise<string | undefined> {
  if (!agentId || !clippedReply) return Promise.resolve(undefined);
  const key = replyCacheKey(agentId, clippedReply);
  const cached = fullReplyCache.get(key);
  if (cached !== undefined) return Promise.resolve(cached);
  const pending = fullReplyInFlight.get(key);
  if (pending) return pending;
  const req = get<{ text?: string; truncated?: boolean }>(`/api/reply-text?agent=${encodeURIComponent(agentId)}`)
    .then((res) => {
      const text = typeof res.text === "string" && res.text.length > 0 ? res.text : clippedReply;
      // 끊겼다 돌아온 화면은 옛 응답을 들고 있을 수 있다 — 그때 오는 것은 새 응답의 글이다. 곧 올 새 상태에 맡긴다.
      if (!text.startsWith(clippedReply.replace(/…$/, ""))) return undefined;
      rememberFullReply(agentId, clippedReply, text);
      return text;
    })
    .catch(() => undefined)
    .finally(() => {
      fullReplyInFlight.delete(key);
    });
  fullReplyInFlight.set(key, req);
  return req;
}

function rememberReplyFiles(agentId: string, reply: string, found: ReplyFiles): void {
  const key = replyCacheKey(agentId, reply);
  replyFilesCache.delete(key);
  replyFilesCache.set(key, found);
  if (replyFilesCache.size > REPLY_FILES_CACHE_MAX) {
    const oldest = replyFilesCache.keys().next().value;
    if (oldest !== undefined) replyFilesCache.delete(oldest);
  }
}

/** 이미 서버 검증을 마친 마지막 응답 파일 목록 캐시 조회(없으면 undefined). */
export function getCachedReplyFiles(agentId: string, reply: string): ReplyFiles | undefined {
  if (!agentId || !reply) return undefined;
  return replyFilesCache.get(replyCacheKey(agentId, reply));
}

/** 마지막 응답의 실존·허용 파일 목록을 1회만 조회해 캐시한다(동시 요청 중복 제거). 못 물었으면 undefined. */
function ensureReplyFiles(agentId: string, reply: string): Promise<ReplyFiles | undefined> {
  const key = replyCacheKey(agentId, reply);
  const cached = replyFilesCache.get(key);
  if (cached !== undefined) return Promise.resolve(cached);
  const pending = replyFilesInFlight.get(key);
  if (pending) return pending;
  const req = get<ReplyFiles>(`/api/reply-files?agent=${encodeURIComponent(agentId)}`)
    .then((found) => {
      rememberReplyFiles(agentId, reply, found);
      return found;
    })
    .catch(() => undefined)
    .finally(() => {
      replyFilesInFlight.delete(key);
    });
  replyFilesInFlight.set(key, req);
  return req;
}

/** 쉰다. 화면으로 돌아오거나 서버와 다시 이어지면 바로 깨고, 가려져 있는 동안에는 시간이 다 돼도 깨지 않는다. 취소(signal)되면 즉시 정리한다. */
function rest(ms: number, signal?: AbortSignal, still?: () => boolean): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const cleanup = (): void => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", wake);
      signal?.removeEventListener("abort", abort);
      resting.delete(wake);
    };
    const wake = (): void => {
      if (document.visibilityState === "hidden" && (!still || still())) return;
      cleanup();
      resolve();
    };
    const abort = (): void => {
      cleanup();
      resolve();
    };
    const timer = setTimeout(wake, ms);
    document.addEventListener("visibilitychange", wake);
    signal?.addEventListener("abort", abort, { once: true });
    resting.add(wake);
  });
}

/** 서버와 다시 이어졌다 — 쉬던 물음을 바로 다시 묻는다. */
export function retryReplies(): void {
  for (const wake of [...resting]) wake();
}

/** 해당 창(who)이 쉬며 기다리던 응답 파일·전문 재시도를 즉시 취소하고 리스너·타이머를 정리한다. */
export function cancelReplyAwait(who: object): void {
  for (const waiting of [replyFilesWaiting, fullReplyWaiting]) {
    const cur = waiting.get(who);
    if (!cur) continue;
    waiting.delete(who);
    cur.cancel();
  }
}

/**
 * 응답에 딸린 것을 묻고(ask), 받으면 done 을 부른다. 못 받으면 쉬었다 다시 묻고, 그 응답을 더 보지 않으면(still) 그만둔다.
 *
 * 그릴 때마다 불러도 창(who)마다 하나만 돈다. 실패를 곧바로 다시 그리기로 풀면 안 된다 — 그리기가 다시 묻고 그 물음이 또 실패해,
 * 인터넷이 끊긴 동안 CPU 하나를 다 쓰며 1초에 천 번씩 물었다(화면이 가려져도 멈추지 않았다).
 */
async function keepAsking<T>(waiting: Waiting, ask: (agentId: string, reply: string) => Promise<T | undefined>, who: object, agentId: string, reply: string, still: () => boolean, done: (got: T) => void): Promise<void> {
  if (!agentId || !reply) return;
  const key = replyCacheKey(agentId, reply);
  const prev = waiting.get(who);
  if (prev?.key === key) {
    if (!still()) {
      waiting.delete(who);
      prev.cancel();
    }
    return;
  }
  // 이전 요청이 쉬고 있었다면 타이머와 visibilitychange 리스너를 즉시 정리한다.
  prev?.cancel();
  const ac = new AbortController();
  const mine = { key, cancel: () => ac.abort() };
  waiting.set(who, mine);
  const wanted = (): boolean => !ac.signal.aborted && waiting.get(who) === mine && still();
  let got = await ask(agentId, reply);
  for (let i = 0; got === undefined && wanted(); i += 1) {
    await rest(RETRY_REST_MS[Math.min(i, RETRY_REST_MS.length - 1)]!, ac.signal, wanted);
    if (wanted()) got = await ask(agentId, reply);
  }
  const draw = wanted();
  if (waiting.get(who) === mine) waiting.delete(who);
  if (draw && got !== undefined) done(got);
}

/** 응답의 파일 목록을 받을 때까지 묻는다. */
export function awaitReplyFiles(who: object, agentId: string, reply: string, still: () => boolean, done: () => void): Promise<void> {
  return keepAsking(replyFilesWaiting, ensureReplyFiles, who, agentId, reply, still, done);
}

/** 잘린 마지막 응답의 전문을 받을 때까지 묻는다. */
export function awaitFullReply(who: object, agentId: string, clippedReply: string, still: () => boolean, done: (full: string) => void): Promise<void> {
  return keepAsking(fullReplyWaiting, ensureFullReply, who, agentId, clippedReply, still, done);
}

/** 미리 볼 수 있는 파일들. 변경에만 있는 것(지운 파일)은 뺀다. */
export const viewable = (found: ReplyFiles): ReplyFileEntry[] => found.files.filter((f) => !f.gone);

/** 응답 글을 그릴 때 넘길 것: 눌러서 열 파일과 이 변경이 더한 줄. */
export function replyLinks(found: ReplyFiles | undefined): ProseOptions | undefined {
  if (!found || found.files.length === 0) return undefined;
  return { files: new Map(found.files.map((f) => [f.path, { diff: f.diff, gone: f.gone, mr: found.mr }])), ...(found.added ? { added: new Set(found.added) } : {}) };
}

interface CodeStream {
  lines: string[];
  lang: HighlightLang;
  state: HighlightState;
  rendered: number;
  pre: HTMLPreElement;
  moreEl?: HTMLElement;
}

export class FilePreviewModal {
  private dlg: HTMLDialogElement | undefined;
  private strip: HTMLElement | undefined;
  private stage: HTMLElement | undefined;
  private titleEl: HTMLElement | undefined;
  private subEl: HTMLElement | undefined;
  private navEl: HTMLElement | undefined;
  private prevBtn: HTMLButtonElement | undefined;
  private nextBtn: HTMLButtonElement | undefined;
  private rawBtn: HTMLButtonElement | undefined;
  private copyBtn: HTMLButtonElement | undefined;

  private agentId = "";
  private agentTitle = "";
  private files: ReplyFileEntry[] = [];
  /** 파일들이 세션이 읽고 있는 MR 의 것이면 그 번호. */
  private mr: number | undefined;
  private activePath = "";
  private activeText: string | undefined;
  private activeFormatted: string | undefined;
  private activeKind: "image" | "markdown" | "text" | "binary" | undefined;
  private activeLine: number | undefined;
  private activeExt = "";
  private activeTruncated = false;
  private showRaw = false;
  private canToggleRaw = false;
  private codeStream: CodeStream | undefined;
  private objectUrl: string | undefined;
  private loadSeq = 0;
  private loadAbort: AbortController | undefined;
  private listAbort: AbortController | undefined;
  private waitTimer: ReturnType<typeof setTimeout> | undefined;
  private copyTimer: ReturnType<typeof setTimeout> | undefined;

  onClose: (() => void) | undefined;

  get isOpen(): boolean {
    return this.dlg !== undefined;
  }

  /** 헤더의 `파일 N` 단추: 캐시된 실존 파일 목록이 있으면 즉시 쓰고, 없으면 받아 첫 번째 파일을 연다. */
  openList(agent: AgentView): void {
    this.openShell(agent, "");
    const cached = agent.lastReply ? getCachedReplyFiles(agent.id, agent.lastReply) : undefined;
    if (cached !== undefined) {
      this.take(cached);
      if (this.files.length === 0) this.renderMessage(t("미리 볼 수 있는 파일이 없습니다."));
      else void this.loadFile(agent.id, this.files[0]!.path);
      return;
    }
    void this.fetchList(agent.id, true, agent.lastReply);
  }

  /** 본문의 파일 경로 클릭: 해당 파일을 즉시 열고, 캐시된 목록이 있으면 바로 탭을 붙인다. mr 은 그 파일을 찾은 MR 이다. */
  openFile(agent: AgentView, rawPath: string, mr?: number): void {
    this.openShell(agent, rawPath);
    this.mr = mr;
    const cached = agent.lastReply ? getCachedReplyFiles(agent.id, agent.lastReply) : undefined;
    if (cached !== undefined) {
      this.take(cached);
      void this.loadFile(agent.id, rawPath);
      return;
    }
    void this.loadFile(agent.id, rawPath);
    void this.fetchList(agent.id, false, agent.lastReply);
  }

  close(): void {
    this.abortList();
    this.dlg?.close();
  }

  private take(found: ReplyFiles): void {
    this.files = viewable(found);
    this.mr = found.mr;
    this.renderStrip();
  }

  private openShell(agent: AgentView, initialPath: string): void {
    const prevDlg = this.dlg;
    this.dlg = undefined;
    prevDlg?.close();
    this.abortLoad();
    this.abortList();
    this.revokeObjectUrl();
    clearTimeout(this.waitTimer);
    clearTimeout(this.copyTimer);
    this.codeStream = undefined;
    this.agentId = agent.id;
    this.agentTitle = agent.title;
    this.files = [];
    this.mr = undefined;
    this.activePath = initialPath;
    this.activeText = undefined;
    this.activeFormatted = undefined;
    this.activeKind = undefined;
    this.activeLine = undefined;
    this.activeExt = "";
    this.activeTruncated = false;
    this.showRaw = false;
    this.canToggleRaw = false;
    this.loadSeq += 1;

    const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const closeBtn = h("button", { class: "btn icon", type: "button", title: t("닫기"), "aria-label": t("닫기") }, icon("close"));
    const prevBtn = h("button", { class: "btn icon", type: "button", title: t("이전 파일 (←)"), "aria-label": t("이전 파일") }, icon("left"));
    const nextBtn = h("button", { class: "btn icon", type: "button", title: t("다음 파일 (→)"), "aria-label": t("다음 파일") }, icon("right"));
    const rawBtn = h("button", { class: "btn", type: "button", "aria-pressed": "false" }, t("원문"));
    const copyBtn = h("button", { class: "btn icon", type: "button", title: t("이 파일 내용을 클립보드에 복사합니다"), "aria-label": t("복사"), "aria-pressed": "false" }, icon("copy"));
    rawBtn.hidden = true;
    copyBtn.hidden = true;

    const navEl = h("div", { class: "fp-nav" }, prevBtn, nextBtn);
    navEl.hidden = true;

    const titleEl = h("b", {}, initialPath ? initialPath.slice(initialPath.lastIndexOf("/") + 1) : t("응답 파일"));
    const subEl = h("span", {}, agent.title);
    const head = h("header", {}, icon("file"), h("div", { class: "names" }, titleEl, subEl), navEl, rawBtn, copyBtn, closeBtn);
    const strip = h("div", { class: "fp-strip" });
    strip.hidden = true;
    const stage = h("div", { class: "fp-stage", tabindex: "-1" }, h("p", { class: "plan-wait" }, t("파일을 읽는 중…")));
    const dlg = h("dialog", { class: "dlg plan-dlg file-dlg", "aria-label": t("응답 파일 미리보기") }, head, strip, stage);

    closeBtn.addEventListener("click", () => dlg.close());
    prevBtn.addEventListener("click", () => this.step(-1));
    nextBtn.addEventListener("click", () => this.step(1));
    rawBtn.addEventListener("click", () => {
      if (!this.canToggleRaw || this.activeText === undefined || (this.activeKind !== "markdown" && this.activeKind !== "text")) return;
      this.showRaw = !this.showRaw;
      rawBtn.setAttribute("aria-pressed", String(this.showRaw));
      this.renderTextBody(this.activeText, this.activeKind, this.activeTruncated);
    });
    copyBtn.addEventListener("click", () => this.copyActive());
    stage.addEventListener("scroll", () => this.maybeAppendChunk(), { passive: true });

    dlg.addEventListener("click", (e) => {
      if (e.target !== dlg) return;
      const box = dlg.getBoundingClientRect();
      if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) dlg.close();
    });
    dlg.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "ArrowLeft" && this.files.length > 1) {
        e.preventDefault();
        this.step(-1);
      } else if (e.key === "ArrowRight" && this.files.length > 1) {
        e.preventDefault();
        this.step(1);
      }
    });
    dlg.addEventListener("close", () => {
      dlg.remove();
      if (this.dlg !== dlg) return;
      this.abortLoad();
      this.abortList();
      this.revokeObjectUrl();
      clearTimeout(this.waitTimer);
      clearTimeout(this.copyTimer);
      this.codeStream = undefined;
      this.dlg = this.strip = this.stage = this.titleEl = this.subEl = this.navEl = this.prevBtn = this.nextBtn = this.rawBtn = this.copyBtn = undefined;
      if (prevFocus?.isConnected) prevFocus.focus({ preventScroll: true });
      this.onClose?.();
    });

    this.dlg = dlg;
    this.strip = strip;
    this.stage = stage;
    this.titleEl = titleEl;
    this.subEl = subEl;
    this.navEl = navEl;
    this.prevBtn = prevBtn;
    this.nextBtn = nextBtn;
    this.rawBtn = rawBtn;
    this.copyBtn = copyBtn;

    document.body.append(dlg);
    dlg.showModal();
    closeBtn.focus();
  }

  private abortLoad(): void {
    if (!this.loadAbort) return;
    this.loadAbort.abort();
    this.loadAbort = undefined;
  }

  private abortList(): void {
    if (!this.listAbort) return;
    this.listAbort.abort();
    this.listAbort = undefined;
  }

  private revokeObjectUrl(): void {
    if (!this.objectUrl) return;
    URL.revokeObjectURL(this.objectUrl);
    this.objectUrl = undefined;
  }

  private async fetchList(agentId: string, openFirst: boolean, reply?: string): Promise<void> {
    this.abortList();
    const dlg = this.dlg;
    if (!dlg) return;
    const controller = new AbortController();
    this.listAbort = controller;
    try {
      let res: Response;
      try {
        res = await fetch(`/api/reply-files?agent=${encodeURIComponent(agentId)}`, {
          headers: headers(),
          signal: controller.signal,
        });
      } catch {
        throw new ApiError(t("서버에 닿지 못했습니다."));
      }
      if (this.dlg !== dlg || controller.signal.aborted) return;
      if (!res.ok) {
        const err = await parseErrorBody(res);
        throw new ApiError(err.message, err.code, res.status);
      }
      const found = (await res.json().catch(() => ({}))) as ReplyFiles;
      if (this.dlg !== dlg || controller.signal.aborted) return;
      if (this.listAbort === controller) this.listAbort = undefined;
      if (reply) rememberReplyFiles(agentId, reply, found);
      this.take(found);
      if (openFirst) {
        if (this.files.length === 0) {
          this.renderMessage(t("미리 볼 수 있는 파일이 없습니다."));
        } else {
          void this.loadFile(agentId, this.files[0]!.path);
        }
      }
    } catch (e) {
      if (this.listAbort === controller) this.listAbort = undefined;
      if (this.dlg !== dlg || controller.signal.aborted) return;
      if (openFirst) this.renderMessage(e instanceof ApiError ? e.message : t("파일 목록을 읽지 못했습니다."));
    }
  }

  private renderStrip(): void {
    if (!this.strip || !this.navEl) return;
    if (this.files.length <= 1) {
      this.strip.hidden = true;
      this.navEl.hidden = true;
      return;
    }
    this.strip.hidden = false;
    this.navEl.hidden = false;
    const buttons = this.files.map((f) => {
      const active = f.path === this.activePath;
      const btn = h(
        "button",
        {
          class: active ? "fp-tab on" : "fp-tab",
          type: "button",
          title: `${f.rel} (${fileSize(f.size)})`,
          "aria-pressed": String(active),
        },
        h("span", { class: "fp-tab-name" }, f.name),
        h("span", { class: "fp-tab-size" }, fileSize(f.size)),
      );
      btn.addEventListener("click", () => {
        if (f.path !== this.activePath) void this.loadFile(this.agentId, f.path);
      });
      return btn;
    });
    this.strip.replaceChildren(...buttons);
    this.syncNavState();
  }

  private syncNavState(): void {
    if (!this.prevBtn || !this.nextBtn || this.files.length <= 1) return;
    const idx = this.files.findIndex((f) => f.path === this.activePath);
    this.prevBtn.disabled = idx <= 0;
    this.nextBtn.disabled = idx < 0 || idx >= this.files.length - 1;
    if (this.strip) {
      this.strip.querySelectorAll<HTMLButtonElement>(".fp-tab").forEach((el, i) => {
        const on = this.files[i]?.path === this.activePath;
        el.classList.toggle("on", on);
        el.setAttribute("aria-pressed", String(on));
        if (on) el.scrollIntoView({ block: "nearest", inline: "nearest" });
      });
    }
  }

  private step(delta: -1 | 1): void {
    const idx = this.files.findIndex((f) => f.path === this.activePath);
    const next = this.files[idx + delta];
    if (next) void this.loadFile(this.agentId, next.path);
  }

  private syncActionButtons(showCopy: boolean, showRawToggle: boolean, loading = false): void {
    if (this.copyBtn) {
      this.copyBtn.hidden = !showCopy;
      this.copyBtn.disabled = loading || !showCopy;
    }
    if (this.rawBtn) {
      this.rawBtn.hidden = !showRawToggle;
      this.rawBtn.disabled = loading || !showRawToggle;
      this.rawBtn.setAttribute("aria-pressed", String(this.showRaw));
    }
  }

  private async loadFile(agentId: string, rawPath: string): Promise<void> {
    this.abortLoad();
    const seq = ++this.loadSeq;
    const controller = new AbortController();
    this.loadAbort = controller;
    const cleanPath = rawPath.split("#")[0]!.replace(/:\d+(?::\d+)?$/, "");
    const known = this.files.find((f) => f.path === cleanPath);
    const guessedKind = known?.kind ?? parseFileRef(rawPath)?.kind;
    const guessedExt = (known?.ext ?? parseFileRef(rawPath)?.ext ?? "").toLowerCase();

    this.activePath = cleanPath;
    this.activeText = undefined;
    this.activeFormatted = undefined;
    this.activeLine = undefined;
    this.activeExt = guessedExt;
    this.activeTruncated = false;
    this.showRaw = false;
    this.codeStream = undefined;

    // 전환 중 헤더 버튼이 사라졌다 다시 나타나며 좌우로 흔들리지 않게, 다음 파일의 예상 종류에 맞춰
    // 표시 상태를 유지한 채 disabled 만 걸어 둔다.
    const expectsCopy = guessedKind === "text" || guessedKind === "markdown";
    const expectsRaw = guessedKind === "markdown" || guessedExt === "csv" || guessedExt === "tsv" || (guessedExt === "json" && this.canToggleRaw);
    this.syncActionButtons(expectsCopy, expectsRaw, true);

    if (this.titleEl) this.titleEl.textContent = cleanPath.slice(cleanPath.lastIndexOf("/") + 1) || cleanPath;
    if (this.subEl) this.subEl.textContent = known ? `${known.rel} · ${fileSize(known.size)}` : this.agentTitle;
    this.syncNavState();

    // 로컬 파일은 수 ms 안에 오므로 로딩 문구를 즉시 덮어쓰지 않고 지연 표시해 깜빡임을 막는다.
    clearTimeout(this.waitTimer);
    this.waitTimer = setTimeout(() => {
      if (seq === this.loadSeq && this.dlg) {
        this.stage?.replaceChildren(h("p", { class: "plan-wait" }, t("파일을 읽는 중…")));
      }
    }, LOADING_DELAY_MS);

    let res: Response;
    try {
      res = await fetch(`/api/reply-file?agent=${encodeURIComponent(agentId)}&path=${encodeURIComponent(rawPath)}&mr=${this.mr ?? 0}`, {
        headers: headers(),
        signal: controller.signal,
      });
    } catch {
      clearTimeout(this.waitTimer);
      if (controller.signal.aborted || seq !== this.loadSeq || !this.dlg) return;
      if (this.loadAbort === controller) this.loadAbort = undefined;
      this.syncActionButtons(false, false);
      this.renderMessage(t("서버에 닿지 못했습니다."));
      return;
    }
    clearTimeout(this.waitTimer);
    if (controller.signal.aborted || seq !== this.loadSeq || !this.dlg) return;

    if (!res.ok) {
      if (this.loadAbort === controller) this.loadAbort = undefined;
      const err = await parseErrorBody(res);
      if (controller.signal.aborted || seq !== this.loadSeq || !this.dlg) return;
      this.syncActionButtons(false, false);
      this.renderMessage(err.message);
      return;
    }

    const ct = res.headers.get("content-type") ?? "";
    if (ct.startsWith("image/")) {
      let blob: Blob;
      try {
        blob = await res.blob();
      } catch {
        if (controller.signal.aborted || seq !== this.loadSeq || !this.dlg) return;
        if (this.loadAbort === controller) this.loadAbort = undefined;
        this.syncActionButtons(false, false);
        this.renderMessage(t("서버에 닿지 못했습니다."));
        return;
      }
      if (this.loadAbort === controller) this.loadAbort = undefined;
      if (controller.signal.aborted || seq !== this.loadSeq || !this.dlg) return;
      this.revokeObjectUrl();
      const url = URL.createObjectURL(blob);
      this.objectUrl = url;
      this.activeKind = "image";
      this.canToggleRaw = false;
      this.syncActionButtons(false, false);
      const entry = this.files.find((f) => f.path === cleanPath);
      if (this.subEl) this.subEl.textContent = `${entry?.rel ?? cleanPath} · ${fileSize(blob.size)}`;
      this.stage?.replaceChildren(h("div", { class: "fp-img-wrap" }, h("img", { class: "fp-img", src: url, alt: this.titleEl?.textContent ?? "" })));
      if (this.stage) this.stage.scrollTop = 0;
      return;
    }

    let data: ReplyFileTextResponse;
    try {
      data = (await res.json()) as ReplyFileTextResponse;
    } catch {
      if (controller.signal.aborted || seq !== this.loadSeq || !this.dlg) return;
      if (this.loadAbort === controller) this.loadAbort = undefined;
      this.syncActionButtons(false, false);
      this.renderMessage(t("서버에 닿지 못했습니다."));
      return;
    }
    if (this.loadAbort === controller) this.loadAbort = undefined;
    if (controller.signal.aborted || seq !== this.loadSeq || !this.dlg) return;
    this.revokeObjectUrl();
    this.activePath = data.path;
    this.activeKind = data.kind;
    this.activeLine = data.line;
    this.activeExt = data.ext.toLowerCase();
    this.activeTruncated = Boolean(data.truncated);
    if (this.titleEl) this.titleEl.textContent = data.name;
    if (this.subEl) {
      const loc = data.line ? `${data.rel}:${data.line}` : data.anchor ? `${data.rel}${data.anchor}` : data.rel;
      this.subEl.textContent = [loc, data.of, fileSize(data.size)].filter(Boolean).join(" · ");
    }
    this.syncNavState();

    if (data.kind === "binary") {
      this.canToggleRaw = false;
      this.syncActionButtons(false, false);
      this.renderMessage(t("바이너리 파일은 미리 볼 수 없습니다({size}).", { size: fileSize(data.size) }));
      return;
    }

    const rawText = data.text ?? "";
    this.activeText = rawText;

    // JSON 은 압축/비정렬 상태이면 예쁘게 정렬해 보여 주고, 원문 토글로 원본도 볼 수 있게 한다.
    let canToggle = data.kind === "markdown";
    if (this.activeExt === "json") {
      const { formatted, changed } = formatJson(rawText);
      if (changed) {
        this.activeFormatted = formatted;
        canToggle = true;
      }
    } else if (this.activeExt === "csv" || this.activeExt === "tsv") {
      const table = parseDelimited(rawText, this.activeExt === "tsv" ? "\t" : ",");
      if (table) canToggle = true;
    }

    this.canToggleRaw = canToggle;
    this.syncActionButtons(true, canToggle, false);
    this.renderTextBody(rawText, data.kind, this.activeTruncated);
  }

  private renderTextBody(text: string, kind: "markdown" | "text", truncated: boolean): void {
    if (!this.stage) return;
    this.codeStream = undefined;
    const notes: HTMLElement[] = [];
    if (this.activeExt === "html" || this.activeExt === "htm") {
      notes.push(h("p", { class: "fp-note" }, t("보안을 위해 HTML 파일은 소스 코드로 표시합니다.")));
    }
    if (truncated) {
      notes.push(h("p", { class: "fp-note" }, t("파일이 커서 앞부분(512KB)만 표시합니다.")));
    }

    if (kind === "markdown" && !this.showRaw) {
      this.stage.replaceChildren(...notes, h("div", { class: "prose fp-md" }, prose(text)));
      this.stage.scrollTop = 0;
      return;
    }

    if ((this.activeExt === "csv" || this.activeExt === "tsv") && !this.showRaw) {
      const parsed = parseDelimited(text, this.activeExt === "tsv" ? "\t" : ",");
      if (parsed) {
        const [headRow, ...bodyRows] = parsed.rows;
        const thead = h("thead", {}, h("tr", {}, ...(headRow ?? []).map((c) => h("th", {}, c))));
        const tbody = h("tbody", {}, ...bodyRows.map((r) => h("tr", {}, ...r.map((c) => h("td", {}, c)))));
        if (parsed.truncated) notes.push(h("p", { class: "fp-note" }, t("행이 많아 앞 300행만 표로 표시합니다. 원문 보기에서 전체를 확인할 수 있습니다.")));
        this.stage.replaceChildren(...notes, h("div", { class: "table fp-table" }, h("table", {}, thead, tbody)));
        this.stage.scrollTop = 0;
        return;
      }
    }

    const display = this.activeExt === "json" && this.activeFormatted && !this.showRaw ? this.activeFormatted : text;
    const lines = display.replace(/\r\n?/g, "\n").split("\n");
    const lang = langOfExt(this.activeExt);
    const pre = h("pre", { class: "fp-code" });
    const stream: CodeStream = {
      lines,
      lang,
      state: createHighlightState(),
      rendered: 0,
      pre,
    };
    this.codeStream = stream;

    const initialTarget = this.activeLine ? Math.min(lines.length, Math.max(CHUNK_LINES, this.activeLine + 150)) : Math.min(lines.length, CHUNK_LINES);
    const targetRow = this.appendCodeLines(stream, initialTarget);
    const children: HTMLElement[] = [...notes, pre];
    if (stream.rendered < lines.length) {
      const more = this.buildMoreBar(stream);
      stream.moreEl = more;
      children.push(more);
    }
    this.stage.replaceChildren(...children);
    if (targetRow) targetRow.scrollIntoView({ block: "center" });
    else this.stage.scrollTop = 0;
  }

  private appendCodeLines(stream: CodeStream, until: number): HTMLElement | undefined {
    const end = Math.min(stream.lines.length, until);
    if (end <= stream.rendered) return undefined;
    const frag = document.createDocumentFragment();
    let targetRow: HTMLElement | undefined;
    for (let i = stream.rendered; i < end; i += 1) {
      const n = i + 1;
      const hi = this.activeLine === n;
      const codeEl = h("code");
      fillHighlightedLine(codeEl, stream.lines[i]!, stream.lang, stream.state);
      const row = h("div", { class: hi ? "fp-line hi" : "fp-line" }, h("span", { class: "fp-ln" }, String(n)), codeEl);
      if (hi) targetRow = row;
      frag.append(row);
    }
    stream.pre.append(frag);
    stream.rendered = end;
    if (stream.moreEl) {
      if (stream.rendered >= stream.lines.length) {
        stream.moreEl.remove();
        stream.moreEl = undefined;
      } else {
        this.updateMoreBar(stream);
      }
    }
    return targetRow;
  }

  private buildMoreBar(stream: CodeStream): HTMLElement {
    const info = h("span", { class: "fp-more-info" });
    const nextBtn = h("button", { class: "btn", type: "button" }, t("더 보기"));
    const allBtn = h("button", { class: "btn", type: "button" }, t("모두 보기"));
    nextBtn.addEventListener("click", () => this.appendCodeLines(stream, stream.rendered + CHUNK_LINES));
    allBtn.addEventListener("click", () => this.appendCodeLines(stream, stream.lines.length));
    const bar = h("div", { class: "fp-more" }, info, nextBtn, allBtn);
    stream.moreEl = bar;
    this.updateMoreBar(stream);
    return bar;
  }

  private updateMoreBar(stream: CodeStream): void {
    const info = stream.moreEl?.querySelector(".fp-more-info");
    if (info) {
      info.textContent = t("{shown} / {total}줄 표시 중", { shown: stream.rendered, total: stream.lines.length });
    }
  }

  private maybeAppendChunk(): void {
    const stream = this.codeStream;
    const stage = this.stage;
    if (!stream || !stage || stream.rendered >= stream.lines.length) return;
    if (stage.scrollHeight - stage.scrollTop - stage.clientHeight < 600) {
      this.appendCodeLines(stream, stream.rendered + CHUNK_LINES);
    }
  }

  private renderMessage(msg: string): void {
    this.codeStream = undefined;
    this.stage?.replaceChildren(h("p", { class: "plan-wait" }, msg));
  }

  private copyActive(): void {
    const text = this.activeExt === "json" && this.activeFormatted && !this.showRaw ? this.activeFormatted : this.activeText;
    if (text === undefined || !this.copyBtn) return;
    const btn = this.copyBtn;
    navigator.clipboard.writeText(text).then(
      () => {
        btn.replaceChildren(icon("check"));
        btn.setAttribute("aria-pressed", "true");
        clearTimeout(this.copyTimer);
        this.copyTimer = setTimeout(() => {
          btn.replaceChildren(icon("copy"));
          btn.setAttribute("aria-pressed", "false");
        }, 1400);
      },
      () => {},
    );
  }
}
