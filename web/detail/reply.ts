// 마지막 응답·마지막 지시·명령 결과·줄 선 지시·요약 알림 섹션과 스트리밍 마크다운 클램프 헬퍼.
import { FENCE, fenceEnd } from "../../shared/code-box.ts";
import { extractReplyFiles, type ReplyFiles } from "../../shared/reply-files.ts";
import type { AgentView } from "../../shared/types.ts";
import { h, icon, prose } from "../dom.ts";
import { awaitFullReply, awaitReplyFiles, cancelReplyAwait, ensureFullReply, getCachedFullReply, getCachedReplyFiles, replyLinks, viewable } from "../filepreview.ts";
import { t } from "../i18n.ts";
import { promptProse } from "./prompt-prose.ts";
import { type Action, detailButton } from "./types.ts";

/** 응답 파일이 없는 경우 매 틱 새 배열을 만들지 않도록 공유하는 빈 목록. */
const NO_REPLY_FILES: ReplyFiles = { files: [] };

/** 접힌 스트리밍 응답(.prose.clamp) 렌더링 상한: 상단 32줄 또는 2,400자 중 먼저 도달하는 지점까지만 파싱한다. */
const STREAM_CLAMP_MAX_LINES = 32;
const STREAM_CLAMP_MAX_CHARS = 2_400;

/**
 * 접힌 스트리밍 응답(.prose.clamp)에 표시할 상단 마크다운 조각을 만든다.
 * 상단 32줄 또는 2,400자(둘 중 먼저 도달)에서 안전하게 자르고, 열린 코드 펜스(```` ``` ```` / `~~~`)가 있으면 닫아 깨짐을 막는다.
 */
export function clampStreamingMarkdown(text: string): string {
  const normalized = text.replace(/\r\n?/g, "\n");
  const limit = Math.min(normalized.length, STREAM_CLAMP_MAX_CHARS);
  let lineCount = 0;
  let cut = -1;
  for (let i = 0; i < limit; i += 1) {
    if (normalized.charCodeAt(i) === 10) {
      lineCount += 1;
      if (lineCount >= STREAM_CLAMP_MAX_LINES) {
        cut = i;
        break;
      }
    }
  }
  if (cut === -1) {
    if (normalized.length <= STREAM_CLAMP_MAX_CHARS) return text;
    cut = STREAM_CLAMP_MAX_CHARS;
    const code = normalized.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  }
  const slice = normalized.slice(0, cut);
  let openFence: { mark: string; end: RegExp } | undefined;
  const sliceLines = slice.split("\n");
  for (let i = 0; i < sliceLines.length; i += 1) {
    const line = sliceLines[i]!;
    if (openFence) {
      if (openFence.end.test(line)) openFence = undefined;
    } else {
      const mark = FENCE.exec(line)?.[2];
      if (mark) openFence = { mark, end: fenceEnd(mark) };
    }
  }
  return openFence ? `${slice}\n${openFence.mark}` : slice;
}

/** 줄바꿈(`\n`)이 `minNewlines` 개 이상 있는지 문자열 분할 없이 판별한다. */
function hasAtLeastNewlines(text: string, minNewlines: number): boolean {
  let count = 0;
  for (let pos = -1; (pos = text.indexOf("\n", pos + 1)) !== -1; ) {
    count += 1;
    if (count >= minNewlines) return true;
  }
  return false;
}

export interface TextSectionCache {
  agentId: string;
  title: string;
  open: boolean;
  /** 최신 전체 표시 텍스트 — 클램프 스트리밍 재사용 시에도 복사 버튼이 항상 최신 원문을 읽도록 갱신한다. */
  displayText: string;
  /** 실제 DOM(`prose()`)에 그린 텍스트 — 클램프 스트리밍 중에는 상단 절단본, 그 외에는 `displayText`. */
  renderText: string;
  rawText: string;
  truncated: boolean;
  fullLoaded: boolean;
  verified: ReplyFiles | undefined;
  verifiedSig: string;
  /** 글 속 MR·PR 을 견준 저장소(주소). */
  repo: string;
  noFiles: boolean;
  hasCandidates?: boolean;
  el: HTMLElement;
  mark: HTMLElement;
}

export interface ReplySectionsDeps {
  body: HTMLElement;
  open: { prompt: boolean; reply: boolean; screen: boolean };
  getSelectedId(): string | null;
  latestAgent(fallback: AgentView): AgentView;
  rerender(): void;
  copy(text: string, what: string): void;
  act(action: Action): void;
}

export class ReplySections {
  readonly sectionOf: { prompt?: TextSectionCache; reply?: TextSectionCache } = {};
  private commandCache?: { stamp: string; el: HTMLElement; mark: HTMLElement };
  private summarizedEl?: HTMLElement;
  private queuedCache?: { stamp: string; el: HTMLElement };
  /**
   * `.d-body` 가 실제로 스크롤 내려간 동안(`scrollTop > 0`)에만 `.sec-scrolled`(position: sticky)와 `.stuck` 을 켠다.
   * 맨 위에 멈춰 있을 때 상시 sticky 레이어·IntersectionObserver 가 30fps 3D 프레임마다 합성·교차 계산을 유발하는 것을 막는다.
   */
  private scrolled = false;

  constructor(private readonly deps: ReplySectionsDeps) {
    deps.body.addEventListener("scroll", () => this.syncSticky(), { passive: true });
  }

  private clearStuck(): void {
    this.sectionOf.prompt?.mark.nextElementSibling?.classList.remove("stuck");
    this.sectionOf.reply?.mark.nextElementSibling?.classList.remove("stuck");
    this.commandCache?.mark.nextElementSibling?.classList.remove("stuck");
  }

  private resetSticky(): void {
    if (this.scrolled) {
      this.scrolled = false;
      this.deps.body.classList.remove("sec-scrolled");
    }
    this.clearStuck();
  }

  /** 스크롤 위치에 맞춰 sticky 활성화(.sec-scrolled)와 각 섹션 머리줄의 .stuck 상태를 동기화한다. */
  syncSticky(): void {
    const body = this.deps.body;
    const top = body.scrollTop;
    if (!(top > 0)) {
      if (this.scrolled) this.resetSticky();
      return;
    }
    const marks: HTMLElement[] = [];
    const pushIfAttached = (entry: { el: HTMLElement; mark: HTMLElement } | undefined) => {
      if (entry && entry.el.parentNode === body) marks.push(entry.mark);
    };
    pushIfAttached(this.commandCache);
    pushIfAttached(this.sectionOf.prompt);
    pushIfAttached(this.sectionOf.reply);
    if (marks.length === 0) {
      if (this.scrolled) this.resetSticky();
      return;
    }
    // 모든 레이아웃 읽기를 먼저 마친 뒤 클래스 쓰기를 일괄 적용해 강제 동기 레이아웃(Layout Thrashing)을 막는다.
    const bodyTop = body.getBoundingClientRect().top;
    const stuckFlags: boolean[] = [];
    for (let i = 0; i < marks.length; i += 1) {
      stuckFlags.push(marks[i]!.getBoundingClientRect().top < bodyTop);
    }
    if (!this.scrolled) {
      this.scrolled = true;
      body.classList.add("sec-scrolled");
    }
    for (let i = 0; i < marks.length; i += 1) {
      marks[i]!.nextElementSibling?.classList.toggle("stuck", stuckFlags[i]!);
    }
  }

  resetTarget(): void {
    cancelReplyAwait(this);
    this.resetSticky();
    this.commandCache = undefined;
    this.queuedCache = undefined;
  }

  clearOnClose(): void {
    cancelReplyAwait(this);
    this.resetSticky();
    this.sectionOf.prompt = undefined;
    this.sectionOf.reply = undefined;
    this.commandCache = undefined;
  }

  syncTransient(a: AgentView): void {
    if (!a.lastCommand || !a.lastCommandOutput) {
      this.commandCache?.mark.nextElementSibling?.classList.remove("stuck");
      this.commandCache = undefined;
    }
    if (!a.queued?.length) this.queuedCache = undefined;
  }

  textSection(title: string, text: string, key: "prompt" | "reply", agent?: AgentView): HTMLElement {
    const isReply = key === "reply" && agent !== undefined;
    const agentId = agent?.id ?? "";
    const isOpen = this.deps.open[key];
    const made = this.sectionOf[key];
    const truncated = isReply && agent.lastReplyTruncated === true;
    const fullReply = truncated ? getCachedFullReply(agentId, text) : undefined;
    const still = (): boolean => agent !== undefined && this.deps.getSelectedId() === agentId && this.deps.latestAgent(agent).lastReply === text;
    if (truncated && fullReply === undefined && (isOpen || agent.status !== "working")) {
      void awaitFullReply(this, agentId, text, still, () => this.deps.rerender());
    }
    const displayText = fullReply ?? text;
    const long = displayText.length > 420 || hasAtLeastNewlines(displayText, 8);
    const clampStreaming = isReply && agent.status === "working" && long && !isOpen;
    const renderText = clampStreaming ? clampStreamingMarkdown(displayText) : displayText;
    const replyReady = !truncated || fullReply !== undefined;
    let verified: ReplyFiles | undefined = isReply ? getCachedReplyFiles(agentId, displayText) : undefined;
    let noFiles = false;
    let hasCandidates: boolean | undefined;
    if (isReply && verified === undefined && replyReady && !clampStreaming) {
      const sameReply = made !== undefined && made.agentId === agentId && made.displayText === displayText;
      if (sameReply && (made.noFiles || made.hasCandidates === false)) {
        verified = NO_REPLY_FILES;
        noFiles = true;
        hasCandidates = false;
      } else if (sameReply && made.hasCandidates === true) {
        hasCandidates = true;
        if (agent.status !== "working") {
          void awaitReplyFiles(this, agentId, displayText, still, () => this.deps.rerender());
        }
      } else {
        const candidates = extractReplyFiles(displayText);
        hasCandidates = candidates.length > 0;
        if (!hasCandidates) {
          verified = NO_REPLY_FILES;
          noFiles = true;
        } else if (agent.status !== "working") {
          void awaitReplyFiles(this, agentId, displayText, still, () => this.deps.rerender());
        }
      }
    }
    const repo = agent?.repo ? `${agent.repo.host}/${agent.repo.path}` : "";
    // 스냅샷이 올 때마다 다시 그리지만 글(또는 접힌 스트리밍 상단)은 거의 그대로다. 같은 내용이면 큰 문자열 결합·분할 없이
    // 섹션을 그대로 재사용하되, 복사 버튼이 최신 원문을 읽을 수 있게 displayText 등 메타데이터는 항상 최신으로 맞춘다.
    const sameBase =
      made !== undefined &&
      made.agentId === agentId &&
      made.title === title &&
      made.open === isOpen &&
      made.renderText === renderText &&
      made.repo === repo;
    if (sameBase && made.verified === verified) {
      made.displayText = displayText;
      made.rawText = text;
      made.truncated = truncated;
      made.fullLoaded = fullReply !== undefined;
      return made.el;
    }
    const verifiedSig = isReply ? (verified === undefined ? "pending" : JSON.stringify([verified.mr, verified.added, verified.files.map((f) => [f.path, f.diff, f.gone])])) : "";
    if (sameBase && made.verifiedSig === verifiedSig) {
      made.displayText = displayText;
      made.rawText = text;
      made.truncated = truncated;
      made.fullLoaded = fullReply !== undefined;
      made.verified = verified;
      made.noFiles = noFiles;
      if (hasCandidates !== undefined) made.hasCandidates = hasCandidates;
      return made.el;
    }
    made?.mark.nextElementSibling?.classList.remove("stuck");
    // 지시에는 파일 링크를 걸지 않는다 — 서버에 파일을 묻는 것은 마지막 응답뿐이다.
    const drawn = isReply ? prose(renderText, undefined, { ...replyLinks(verified), repo: agent.repo, cut: renderText !== displayText }) : promptProse(renderText, { repo: agent?.repo });
    const box = h("div", { class: long && !isOpen ? "prose clamp" : "prose" }, drawn);
    // 글 속의 파일·MR 을 누르면 이 표식으로 누구의 것인지 찾는다(main.ts).
    if (agent) box.dataset.fileAgent = agentId;
    const acts = h("span", { class: "sec-acts" });
    if (isReply) {
      const n = verified ? viewable(verified).length : 0;
      if (n > 0) {
        acts.append(
          detailButton(t("파일 {n}", { n }), () => this.deps.act({ type: "reply-files", agent: this.deps.latestAgent(agent) }), {
            cls: "",
            icon: "file",
            title: t("마지막 응답에 언급된 파일 목록을 보고 미리 봅니다"),
          }),
        );
      }
      acts.append(
        detailButton(t("크게 보기"), () => this.deps.act({ type: "reply", agent: this.deps.latestAgent(agent) }), {
          cls: "",
          icon: "expand",
          title: t("마지막 응답을 큰 창으로 읽고 코멘트를 보냅니다 (A)"),
        }),
      );
    }
    acts.append(
      detailButton(
        t("복사"),
        () => {
          const cur = this.sectionOf[key];
          const curRaw = cur?.rawText ?? text;
          const curDisplay = cur?.displayText ?? displayText;
          const curTruncated = cur?.truncated ?? truncated;
          const curFullLoaded = cur?.fullLoaded ?? fullReply !== undefined;
          if (curTruncated && !curFullLoaded) {
            void ensureFullReply(agentId, curRaw).then((loaded) => this.deps.copy(loaded ?? curRaw, title));
            return;
          }
          this.deps.copy(curDisplay, title);
        },
        { cls: "", icon: "copy", title: t("이 글을 클립보드에 복사합니다") },
      ),
    );
    if (long) {
      acts.append(
        detailButton(
          isOpen ? t("접기") : t("펼치기"),
          () => {
            this.deps.open[key] = !this.deps.open[key];
            this.deps.rerender();
          },
          { cls: "" },
        ),
      );
    }
    const mark = h("i", { class: "sec-top", "aria-hidden": "true" });
    const head = h("h3", { class: "sec-head" }, h("span", { class: "sec-title" }, title), acts);
    const el = h("section", {}, mark, head, box);
    this.sectionOf[key] = {
      agentId,
      title,
      open: isOpen,
      displayText,
      renderText,
      rawText: text,
      truncated,
      fullLoaded: fullReply !== undefined,
      verified,
      verifiedSig,
      repo,
      noFiles,
      hasCandidates,
      el,
      mark,
    };
    return el;
  }

  /**
   * 방금 친 명령과 그 결과(`/context`, `/kickoff status`). 모델의 응답이 아니라서 "마지막 응답"을 바꾸지 않고 그 위에 따로 둔다 —
   * 지시나 응답이 새로 오면 사라진다. 터미널에 찍힌 글이라 고정폭으로 보이고, 줄은 창 폭에서 접는다. 칸을 맞춘 결과(`/context` 의
   * 표 — 줄 안에 빈칸이 셋 넘게 이어지거나 깊이 들여 쓴 줄이 있다)만 접지 않고 옆으로 민다. 접으면 칸이 무너진다.
   */
  commandSection(command: string, output: string): HTMLElement {
    const stamp = `${command}\u0000${output}`;
    if (this.commandCache?.stamp === stamp) return this.commandCache.el;
    this.commandCache?.mark.nextElementSibling?.classList.remove("stuck");
    const acts = h(
      "span",
      { class: "sec-acts" },
      detailButton(t("복사"), () => this.deps.copy(output, t("명령 결과")), { cls: "", icon: "copy", title: t("이 글을 클립보드에 복사합니다") }),
    );
    const mark = h("i", { class: "sec-top", "aria-hidden": "true" });
    const head = h("h3", { class: "sec-head" }, h("span", { class: "sec-title" }, t("명령 결과")), h("span", { class: "hint", title: command }, command), acts);
    const el = h("section", { class: "command" }, mark, head, h("pre", { class: /\S {3,}\S|^ {4,}\S/m.test(output) ? "prose grid" : "prose" }, output));
    this.commandCache = { stamp, el, mark };
    return el;
  }

  /**
   * 대화를 요약(컴팩션)한 것이 로그의 가장 새 일일 때 세우는 한 줄. 요약 본문은 싣지 않는다 — 길고, 에이전트가 이어 일하려고 읽는
   * 글이라 사람에게는 쓸모가 적다(원문은 활동 로그의 같은 줄을 눌러 펼친다). "마지막 응답"은 요약 전의 응답 그대로 둔다.
   * 명령 결과처럼 지시나 응답이 새로 오면 사라진다.
   */
  summarizedNote(): HTMLElement {
    return (this.summarizedEl ??= h("section", { class: "summarized" }, h("div", { class: "prose" }, icon("short"), t("대화를 요약했습니다"))));
  }

  /** 일하는 중에 보내 아직 줄에 서 있는 지시. 에이전트가 읽기 전이라 "마지막 지시"는 그대로다 — 보낸 글이 어디 갔는지 여기서 보인다. */
  queuedSection(queued: string[]): HTMLElement {
    const stamp = queued.join("\u0000");
    if (this.queuedCache?.stamp === stamp) return this.queuedCache.el;
    const hint = t("하던 일이 끊기는 대로 읽습니다");
    const head = h("h3", {}, t("줄 선 지시"), h("span", { class: "hint", title: hint }, hint));
    const el = h("section", { class: "queued" }, head, ...queued.map((q) => h("div", { class: "prose" }, prose(q))));
    this.queuedCache = { stamp, el };
    return el;
  }
}
