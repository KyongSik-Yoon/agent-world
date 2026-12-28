// 승인을 기다리는 플랜을 읽고, 승인하거나 고칠 점을 보내는 창.
//
// 플랜 승인 카드가 뜨면 터미널에는 플랜이 옆 창에 잘려 보인다 — 그 창은 터미널 안의 그림이라 월드에서는 굴릴 수 없다.
// 플랜은 파일로 있으므로(server/plan.ts) 그 글을 받아 응답 글처럼 그려 보여 준다. 다 읽고 바로 승인하거나, 고칠 점을
// 적어 보낸다. 고칠 점은 desk-plan 카드의 글 칸과 같은 답으로 간다(서버가 카드의 답 파이프에 써 넣는다).
//
// 줄 댓글은 desk-look 의 미리보기 패널처럼 원문 줄 보기에서 단다: 줄 번호를 누르고(다른 번호를 누르면 범위) 적는다.
// 보낼 때 댓글마다 파일:줄과 그 줄 원문을 붙여 고칠 점 글 앞에 싣는다(desk-plan 의 reviseReason 과 같은 모양).
// 적던 것은 창을 닫아도 그 카드가 떠 있는 동안 남는다.
//
// 그린 글에서도 바로 단다: prose 가 블록(문단·항목·표 행·코드)마다 원문 줄 범위를 적어 두므로, 블록을 고르면 그 줄들에 댓글이
// 붙는다. 한 줄씩 고르려면 원문 줄 보기로 간다. 키로만 달 수 있다 — J/K 로 커서를 옮기고(Shift 로 범위), C 로 적고,
// L 로 줄 보기를 오가고, I 로 아래 글 칸에 간다. 커서는 원문 줄로 기억해 두 보기가 같은 자리를 가리킨다.
//
// AGY 가 남긴 글(아티팩트, server/artifact.ts), desk-look 문서(server/doc.ts), 에이전트의 마지막 응답도 이 창으로 읽는다.
// 승인을 바란 아티팩트는 아무것도 막고 있지 않고 턴이 끝나 있어 답은 평범한 지시다 — 같은 글 칸과 줄 댓글로 적되, 카드 대신
// 지시로 보낸다(/api/prompt, 받음 확인까지). 승인도 누를 키가 없어 승인한다는 지시를 보낸다. 적은 것이 있으면 그것을 반영해
// 진행하라고 함께 싣는다. 보고서·답한 아티팩트·desk-look 문서·마지막 응답은 승인 없이 줄 댓글과 코멘트만 지시로 보낸다.
import type { ActivityPageItem } from "../shared/activity.ts";
import { extractReplyFiles, type ReplyFiles } from "../shared/reply-files.ts";
import { parseLeadingSlash } from "../shared/slash.ts";
import type { AgentView } from "../shared/types.ts";
import { ApiError, get } from "./api.ts";
import { type IconName, type ProseBlock, findStableProseSplit, fitCompose, growCompose, h, icon, prose, scanProseBlocks, store, stored, unobserveCompose } from "./dom.ts";
import { PLAN_DRAFTS_KEY, PlanDraftStore, type StoredPlanDraft } from "./draft.ts";
import { awaitFullReply, awaitReplyFiles, cancelReplyAwait, getCachedFullReply, getCachedReplyFiles, replyLinks } from "./filepreview.ts";
import { clock } from "./format.ts";
import { t } from "./i18n.ts";
import { blockAt, escapeNote, firstShown, footHint, lineLabel, nextShown, noteEditor, notePlacer, noteRow, numberPick, rangeOf, tucked, typedNote, unfold } from "./line-notes.ts";
import { type Range, composeArtifactPrompt, composeNotes, lines, noteBlock, replyFingerprint, unitAt } from "./plan-text.ts";
import { SkillPicker, supportsSkills } from "./skills.ts";

interface Plan {
  name: string;
  text: string;
  at: number;
  /** 이 글을 띄운 카드 — 고칠 점은 그 카드에만 보낸다. */
  card?: number;
}

/** 원문 줄 범위(1부터, 끝 포함)에 단 말. */
interface LineNote {
  from: number;
  to: number;
  body: string;
  /** 보낸 때의 파일 이름과 그 줄 원문 — 닿지 않은 초안을 다음 카드로 옮길 때 줄이 그대로인지 맞춰 본다. */
  sent?: { name: string; lines: string[] };
}

/** 한 카드(또는 문서·응답)에 적던 것. */
interface Draft {
  agentId: string;
  kind: Kind;
  /** 이 초안이 속한 판 — 플랜은 카드 번호, 아티팩트·문서는 고쳐진 시각, 마지막 응답은 경량 지문(`길이:해시`). */
  rev: number | string | undefined;
  text: string;
  notes: LineNote[];
  /** 마지막으로 고친 시각(ms) — 저장소 TTL·LRU 정리에 쓴다. */
  at: number;
  /**
   * 보냈는데 카드만 내려가고 Claude 에 닿지 않았다(desk-plan 이 답을 알아보지 못했거나 확인하지 못했다). 카드가 없어도
   * 지우지 않고, 다음 카드에 줄 댓글까지 그대로 옮긴다 — 플랜이 그대로여서 같은 말을 다시 보내게 된다.
   */
  unsent?: boolean;
}

/** 활동 로그 한 줄을 크게 보기 창으로 열 때 넘기는 대상 정보. */
export interface ActivityOpen {
  item: ActivityPageItem;
  n: number;
  key: string;
  initialText?: string;
  onLoaded?: (text: string) => void;
}

/** 읽는 글: Claude 의 승인 카드에 걸린 플랜, AGY 가 남긴 아티팩트, desk-look 문서(server/doc.ts), 마지막 응답, 활동 로그 원문. */
export type PlanKind = "plan" | "artifact" | "doc" | "reply" | "activity";
type Kind = PlanKind;

/** 창의 조작 방식: Claude 플랜 카드, AGY 승인 요청, 줄 댓글·코멘트 전용(보고서·답한 아티팩트·문서·마지막 응답·활동 로그), 읽기 전용. */
type Mode = "plan" | "approve" | "comment" | "readonly";

/** 아티팩트·문서·마지막 응답·활동 로그에서 보내는 지시의 성격. */
export type PromptReply = "approve" | "revise" | "comment";

/** 그 글의 판 표식 — 없으면 읽을 것이 없다. */
function stampOf(a: AgentView, kind: Exclude<Kind, "activity">): number | string | undefined {
  return kind === "plan" ? a.plan : kind === "doc" ? a.doc : kind === "reply" ? a.lastReply || undefined : a.artifact;
}

/** 같은 응답이 이어진 글인지 — 앞 글로 시작하거나, 잘려 "…" 로 끝난 앞 글의 나머지까지 실렸다. */
function continues(prev: string, text: string): boolean {
  if (text.startsWith(prev)) return true;
  return prev.length > 1 && prev.endsWith("…") && text.startsWith(prev.slice(0, -1));
}

/** 서버가 받는 길이(control.ts MAX_REVISE). */
const MAX_REVISE = 16_000;
/** 열린 마지막 응답 창에 스트리밍으로 글이 이어 붙을 때 다시 그리기를 모으는 간격(ms). */
const REPLY_THROTTLE_MS = 350;
/** 플랜·문서 초안 localStorage 저장 디바운스 간격(ms). */
const PLAN_DRAFT_DEBOUNCE_MS = 400;
/** 큰 읽기 창(plan-dlg) 화면 꽉 채우기 상태 저장 키(diff-split.ts 의 agent-world.diff-big 과 같은 패턴). */
const PLAN_BIG_KEY = "agent-world.plan-big";

export { PLAN_DRAFTS_KEY };

export class PlanReader {
  private dlg: HTMLDialogElement | undefined;
  private body: HTMLElement | undefined;
  private file: HTMLElement | undefined;
  private agentId = "";
  private agentStatus: AgentView["status"] | undefined;
  /** 글 속의 MR·PR 이 이 에이전트의 저장소 것인지 견줄 저장소. */
  private repo: AgentView["repo"];
  private kind: Kind = "plan";
  private mode: Mode = "readonly";
  /** 활동 로그 원문을 열었을 때의 줄 열쇠·시각·고정폭 표시 여부. */
  private activityKey = "";
  private activityClock = "";
  private activityPlain = false;
  /** 지금 보여 주는(또는 받아 오는 중인) 글의 판 표식. */
  private at: number | string = 0;
  /** 받아 온 플랜. */
  private plan: Plan | undefined;
  /** 원문 복사 단추와 성공 표시 타이머. */
  private copyBtn: HTMLButtonElement | undefined;
  private copyTimer: ReturnType<typeof setTimeout> | undefined;
  /** 창을 화면에 꽉 차게 보는 토글 상태와 단추. */
  private big = false;
  private bigBtn: HTMLButtonElement | undefined;
  /** 원문 줄 보기인지. */
  private lines = false;
  /** 원문 줄 보기에서 댓글을 적으려고 고른 범위. */
  private pick: { from: number; to: number } | undefined;
  /** 지금 열려 있는 줄댓글 입력 줄(.plan-cmt.edit) — 가상 키보드로 본문이 줄어들 때 다시 보이게 굴린다. */
  private editRow: HTMLElement | undefined;
  /** 키로 옮기는 커서(원문 줄)와, Shift 로 넓힐 때의 반대쪽 끝. 커서는 그리지 않고 클래스만 옮긴다. */
  private cur: number | undefined;
  private anchor: number | undefined;
  /** 지금 그린 글에서 줄 범위를 가진 것들(그린 글의 블록, 줄 보기의 줄)과 그 줄 범위·강조·댓글 요소. */
  private unitEls: HTMLElement[] = [];
  private unitRanges: Range[] = [];
  private painted: HTMLElement[] = [];
  private onEls: HTMLElement[] = [];
  private cmtEls: HTMLElement[] = [];
  /** 다중 선택 범위 안을 더블클릭할 때 첫 클릭이 접은 직전 범위를 dblclick 에서 복원하기 위해 잠깐 기억한다. */
  private prevMulti: { anchor: number; cur: number; at: number } | undefined;
  /** 마지막 응답 스트리밍 병합 타이머와 대기 중인 최신 원문·마지막 렌더 시각. */
  private replyTimer: ReturnType<typeof setTimeout> | undefined;
  private pendingReply: string | undefined;
  private replyRenderedAt = 0;
  /** 직전 렌더(마지막 응답 그린 글)의 원문·검증 링크·최상위 블록 스냅샷 — 스트리밍 증분 갱신에 쓴다. */
  private renderedProse: { text: string; verified: ReplyFiles | undefined; repo: AgentView["repo"]; blocks: ProseBlock[] } | undefined;
  /** 읽는 도중 도착한 다른 응답(가장 새것 하나)과 그것을 알리는 줄. 읽던 글은 [새 응답 보기] 를 누를 때까지 바꾸지 않는다. */
  private held: { stamp: string; truncated: boolean } | undefined;
  private heldBar: HTMLElement | undefined;
  /** 직전에 잰 본문 높이. 0 이면 다음에 줄어드는 것은 가상 키보드 탓이 아니라고 보고 댓글 칸으로 굴리지 않는다. */
  private bodyH = 0;
  private sending = false;
  /**
   * 답을 적던 AGY 의 승인 요청 글이 열어 둔 사이 다른 곳에서(다른 기기, 터미널) 답해졌다 — 단추를 잠그고 읽던 글과 적던 것은
   * 그대로 둔다. 창을 닫으면 적던 것이 사라지고, 단추가 살아 있으면 같은 승인이 또 가거나 뒤에 쓰인 보고서에 승인이 간다.
   */
  private locked = false;
  /** 에이전트·글 종류마다 적던 것 — 창을 닫았다 열거나 새로고침해도 남는다. 다른 카드나 새 판이면 줄 댓글은 버린다(줄 번호가 옛 글의 것이다). */
  private readonly drafts = new Map<string, Draft>();
  private readonly draftStore = new PlanDraftStore();
  private draftsLoaded = false;
  private hasSyncedAgents = false;
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private draftsDirty = false;
  private flushBound = false;
  /** 잘린 마지막 응답의 전문을 불러오는 중인지 — 전문이 오기 전에 저장된 줄 댓글을 지문 불일치로 버리지 않게 한다. */
  private awaitingFullReply = false;
  private readonly onPageHide = (): void => this.flushDrafts();
  private readonly onVisChange = (): void => {
    if (document.hidden || document.visibilityState === "hidden") this.flushDrafts();
  };
  private skills: SkillPicker | undefined;
  private ui: { lineBtn: HTMLButtonElement; note: HTMLTextAreaElement; send: HTMLButtonElement; approve?: HTMLButtonElement; count: HTMLElement; slash: HTMLElement; error: HTMLElement } | undefined;
  /** 닫힌 뒤에 부른다 — 전체 화면이 열려 있으면 입력을 다시 그리로 돌린다. */
  onClose: (() => void) | undefined;
  /** 이 월드가 pane 을 조작할 수 있는지(보기 전용이 아닌지). */
  canApprove: () => boolean = () => false;
  /** 승인 단추를 눌렀다. 카드가 내려가면 다음 스냅샷(sync)에서 창이 닫힌다. */
  onApprove: ((a: AgentView) => void) | undefined;
  /** 고칠 점을 보낸다. 카드가 내려가는 것까지 확인되면 끝난다. 실패하면 던진다 — 적던 것은 그대로 둔다. */
  onRevise: ((a: AgentView, card: number, text: string) => Promise<void>) | undefined;
  /** 보낸 고칠 점이 카드와 함께 사라졌다(창은 카드를 따라 닫힌다). text 는 보낸 글. */
  onLost: ((a: AgentView, message: string, text: string) => void) | undefined;
  /** 아티팩트·문서에 대한 답(승인·고칠 점·코멘트)을 지시로 보낸다. 닿지 않으면 던진다 — 적던 것은 그대로 둔다. */
  onArtifactSend: ((a: AgentView, text: string, reply: PromptReply) => Promise<void>) | undefined;
  /** 응답을 읽다가 변경 읽기 창으로 간다. file 은 커서가 있는 코드의 이름 단추(dom.ts), line 은 커서가 있는 줄의 번호. */
  onDiff: ((a: AgentView, file?: HTMLElement, line?: number) => void) | undefined;
  /** 이 에이전트에게 읽을 변경이 있을 수 있는지(git 저장소에서 일한다). */
  canDiff: ((a: AgentView) => boolean) | undefined;

  get isOpen(): boolean {
    return this.dlg !== undefined;
  }

  close(): void {
    this.dlg?.close();
  }

  private draftKey(): string {
    return this.kind === "activity" ? `${this.agentId}:activity:${this.activityKey}` : `${this.agentId}:${this.kind}`;
  }

  /** kind 를 주지 않으면 승인 카드의 플랜이 있으면 그것을, 없으면 AGY 의 글을 연다. */
  open(a: AgentView, kind: Exclude<Kind, "activity"> = a.plan ? "plan" : "artifact"): void {
    const stamp = stampOf(a, kind);
    if (!stamp) return;
    this.keepEdit();
    this.flushDrafts();
    this.activityKey = "";
    this.activityClock = "";
    this.activityPlain = false;
    this.openDialog(a, kind, stamp);
  }

  /** 활동 로그 한 줄의 원문을 마지막 응답 크게 보기와 같은 창으로 연다. */
  openActivity(a: AgentView, target: ActivityOpen): void {
    this.keepEdit();
    this.flushDrafts();
    this.activityKey = target.key;
    this.activityClock = clock(target.item.at);
    this.activityPlain = target.item.kind === "tool";
    this.openDialog(a, "activity", target.key, target);
  }

  private openDialog(a: AgentView, kind: Kind, stamp: number | string, activity?: ActivityOpen): void {
    this.dlg?.close();
    cancelReplyAwait(this);
    this.agentId = a.id;
    this.agentStatus = a.status;
    this.repo = a.repo;
    this.kind = kind;
    this.plan = undefined;
    this.lines = false;
    this.pick = undefined;
    this.editRow = undefined;
    this.cur = this.anchor = undefined;
    this.prevMulti = undefined;
    this.unitEls = [];
    this.unitRanges = [];
    this.painted = [];
    this.onEls = [];
    this.cmtEls = [];
    this.clearReplyTimer();
    this.replyRenderedAt = 0;
    this.renderedProse = undefined;
    this.awaitingFullReply = false;
    this.dropHeld();
    this.bodyH = 0;
    this.sending = false;
    this.locked = false;
    const canSend = this.canApprove() && this.onArtifactSend !== undefined && a.paneId !== undefined;
    const mode: Mode =
      kind === "plan"
        ? this.canApprove() && this.onApprove !== undefined && this.onRevise !== undefined
          ? "plan"
          : "readonly"
        : kind === "doc" || kind === "reply" || kind === "activity"
          ? canSend
            ? "comment"
            : "readonly"
          : canSend
            ? a.artifactReport || a.artifactAnswered
              ? "comment"
              : "approve"
            : "readonly";
    this.mode = mode;
    const close = h("button", { class: "btn icon", type: "button", title: t("닫기"), "aria-label": t("닫기") }, icon("close"));
    const copyBtn = h("button", { class: "btn icon", type: "button", title: t("이 글을 클립보드에 복사합니다"), "aria-label": t("복사"), "aria-pressed": "false" }, icon("copy"));
    copyBtn.disabled = kind !== "reply" && activity?.initialText === undefined;
    copyBtn.addEventListener("click", () => this.copyText());
    const file = h("span", {});
    const body = h("div", { class: "prose plan-body", tabindex: "-1" }, h("p", { class: "plan-wait" }, kind === "plan" ? t("플랜을 읽는 중…") : t("글을 읽는 중…")));
    const name =
      kind === "plan"
        ? t("플랜 — {title}", { title: a.title })
        : kind === "doc"
          ? t("문서 — {title}", { title: a.title })
          : kind === "reply"
            ? t("마지막 응답 — {title}", { title: a.title })
            : kind === "activity"
              ? t("활동 로그 — {title}", { title: a.title })
              : t("아티팩트 — {title}", { title: a.title });
    const headIcon: IconName =
      kind === "reply"
        ? "chat"
        : kind === "activity"
          ? activity?.item.kind === "tool"
            ? "bolt"
            : activity?.item.kind === "user"
              ? "person"
              : activity?.item.kind === "compact"
                ? "fold"
                : "chat"
          : "file";
    // 키 안내는 이름 아래 줄에 둔다 — 바닥 줄에 두면 단추가 둘인 창에서 글 칸이 좁아진다.
    const keys = h(
      "span",
      { class: "plan-keys" },
      mode === "readonly"
        ? t("F 크게")
        : kind === "reply" && this.canDiff?.(a)
          ? t("더블클릭 댓글 · J K 이동 · C 댓글 · G 변경 읽기 · L 줄 보기 · F 크게 · I 글 칸")
          : t("더블클릭 댓글 · J K 이동 · C 댓글 · L 줄 보기 · F 크게 · I 글 칸"),
    );
    const head = h("header", {}, icon(headIcon), h("div", { class: "names" }, h("b", {}, name), h("div", { class: "sub" }, file, keys)));
    const dlg = h("dialog", { class: "dlg plan-dlg" }, head, body);
    const bigBtn = h("button", { class: "btn icon plan-big", type: "button" });
    bigBtn.addEventListener("click", () => this.toggleBig());
    if (mode !== "readonly") {
      body.classList.add("notes");
      const lineBtn = h("button", { class: "btn", type: "button", "aria-pressed": "false", title: t("원문 줄에 번호를 붙여 보고, 줄 번호를 눌러 댓글을 답니다 (L)") }, icon("chat"), h("span", {}, t("줄 댓글")));
      lineBtn.addEventListener("click", () => this.toggleLines());
      head.append(lineBtn);
      dlg.append(this.footer(a, lineBtn));
      // 그린 글에서 블록을 클릭하면 선택(.cur)한다. Shift+클릭은 범위를 넓힌다.
      body.addEventListener("click", (e) => {
        if (this.lines || this.locked) return;
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed) return;
        const over = e.target as Element;
        if (over.closest("a, button, input, textarea, select, .plan-cmt")) return;
        // 코드의 줄 번호는 줄 보기의 번호처럼 바로 댓글을 연다.
        const num = numberPick(over, this.pick);
        if (num) return this.setPick(num.pick);
        const el = blockAt(over);
        if (!el) {
          this.prevMulti = undefined;
          if (this.cur !== undefined) {
            this.cur = this.anchor = undefined;
            this.paintCursor();
          }
          return;
        }
        const line = rangeOf(el).from;
        if (e.shiftKey && this.cur !== undefined) {
          this.prevMulti = undefined;
          this.anchor ??= this.cur;
        } else {
          // 다중 선택 범위 안을 더블클릭할 때 첫 클릭이 범위를 접어도 dblclick 에서 복원할 수 있게 직전 범위를 기억한다.
          if (e.detail === 1 && this.painted.length > 1 && this.painted.includes(el) && this.anchor !== undefined && this.cur !== undefined) {
            this.prevMulti = { anchor: this.anchor, cur: this.cur, at: performance.now() };
          } else if (e.detail === 1) {
            this.prevMulti = undefined;
          }
          this.anchor = undefined;
        }
        this.cur = line;
        this.paintCursor();
        // 누른 제목이 초점을 쥐고 있으면 J/K 로 옮긴 뒤의 Enter 도 그 제목을 여닫는다.
        if (el.tagName === "SUMMARY") body.focus({ preventScroll: true });
      });
      // 블록을 더블클릭하면 선택된 단어 드래그를 비우고 곧바로 댓글 입력 칸을 연다. 다중 선택 범위 안이면 범위를 유지한다.
      body.addEventListener("dblclick", (e) => {
        if (this.lines || this.locked) return;
        const over = e.target as Element;
        if (over.closest("a, button, input, textarea, select, .plan-cmt, .code .ln[data-n]")) return;
        const el = blockAt(over);
        if (!el) return;
        window.getSelection()?.removeAllRanges();
        const prev = this.prevMulti;
        this.prevMulti = undefined;
        if (prev && performance.now() - prev.at < 600) {
          this.anchor = prev.anchor;
          this.cur = prev.cur;
          this.paintCursor();
        }
        if (!(this.painted.length > 1 && this.painted.includes(el))) {
          this.anchor = undefined;
          this.cur = rangeOf(el).from;
          this.paintCursor();
        }
        this.openAtCursor();
      });
    } else if (kind === "plan") {
      dlg.append(h("p", { class: "plan-note" }, t("읽기만 하는 창입니다. 승인하거나 고치려면 닫고 터미널에서 답하세요.")));
    } else {
      dlg.append(h("p", { class: "plan-note" }, t("읽기만 하는 창입니다.")));
    }
    head.append(bigBtn, copyBtn, close);
    this.dlg = dlg;
    this.body = body;
    this.file = file;
    this.copyBtn = copyBtn;
    this.bigBtn = bigBtn;
    this.big = stored(PLAN_BIG_KEY) === "1";
    this.paintBig();
    close.addEventListener("click", () => dlg.close());
    // 창 밖(뒤 배경)을 누르면 닫는다.
    dlg.addEventListener("click", (e) => {
      if (e.target !== dlg) return;
      const box = dlg.getBoundingClientRect();
      if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) dlg.close();
    });
    // 이 안에서 누른 키는 월드의 단축키도, 터미널로 가는 입력도 아니다.
    dlg.addEventListener("keydown", (e) => {
      e.stopPropagation();
      this.onKey(e, a);
    });
    // 스킬 목록이나 빈 댓글 칸에서 누른 Esc 는 그 칸만 접는다. 댓글을 적던 중이면 글은 두고 칸에서만 나온다.
    dlg.addEventListener("cancel", (e) => {
      if (this.skills?.isOpen) {
        e.preventDefault();
        this.skills.close();
        return;
      }
      if (this.pick) escapeNote(e, this.editRow, body, () => this.setPick(undefined));
    });
    // 모바일 가상 키보드가 올라오면 포커스 직후보다 늦게 본문(.plan-body) 높이가 줄어든다.
    // 본문이 줄어든 시점에 열려 있는 줄댓글 입력 칸을 다시 보이게 굴린다.
    const stop = new AbortController();
    const ro = new ResizeObserver((entries) => {
      const h = entries[0]?.contentRect.height ?? body.clientHeight;
      const shrank = this.bodyH > 0 && h < this.bodyH - 1;
      this.bodyH = h;
      if (shrank) this.revealEdit();
    });
    ro.observe(body);
    let lastVvH = visualViewport?.height ?? 0;
    const onViewport = (): void => {
      const vv = visualViewport;
      if (!vv) return;
      // iOS Safari 등 interactive-widget=resizes-content 를 지원하지 않는 환경에서는
      // visualViewport 만 줄고 94dvh 는 남으므로, 창 최대 높이를 보이는 높이에 맞춰 본문이 줄어들게 한다.
      dlg.style.maxHeight = Math.abs(vv.scale - 1) < 0.01 && vv.height < innerHeight - 1 ? `${Math.floor(vv.height)}px` : "";
      const shrank = lastVvH > 0 && vv.height < lastVvH - 1;
      lastVvH = vv.height;
      if (shrank) this.revealEdit();
    };
    visualViewport?.addEventListener("resize", onViewport, { signal: stop.signal });
    dlg.addEventListener("close", () => {
      stop.abort();
      ro.disconnect();
      unobserveCompose(dlg);
      dlg.remove();
      if (this.dlg !== dlg) return;
      cancelReplyAwait(this);
      this.keepEdit();
      const key = this.draftKey();
      const d = this.drafts.get(key);
      // 잠긴 창에 남겨 둔 것은 창과 함께 버린다 — 이미 답한 글의 것이다. 아무것도 적지 않은 빈 초안도 즉시 정리한다.
      if (this.locked || (d && !d.text.trim() && d.notes.length === 0 && !d.unsent)) {
        const had = this.drafts.delete(key);
        if (had && this.locked) this.draftsDirty = true;
      }
      this.flushDrafts();
      this.locked = false;
      this.awaitingFullReply = false;
      this.dropHeld();
      clearTimeout(this.copyTimer);
      this.copyTimer = undefined;
      this.clearReplyTimer();
      this.replyRenderedAt = 0;
      this.renderedProse = undefined;
      this.unitEls = [];
      this.unitRanges = [];
      this.painted = [];
      this.onEls = [];
      this.cmtEls = [];
      this.editRow = undefined;
      this.prevMulti = undefined;
      this.skills?.close();
      this.skills = undefined;
      this.agentStatus = undefined;
      this.dlg = this.body = this.file = this.ui = this.plan = this.copyBtn = this.bigBtn = undefined;
      this.onClose?.();
    });
    document.body.append(dlg);
    dlg.showModal();
    // 되살린 초안이 여러 줄이면 처음 보일 때부터 그 높이로 둔다.
    if (this.ui) fitCompose(this.ui.note);
    // 글에 초점을 둔다 — 화살표·PageDown·Space 로 바로 굴릴 수 있다.
    body.focus();
    if (kind === "reply" && typeof stamp === "string") {
      this.takeReply(stamp, a.lastReplyTruncated === true);
    } else if (kind === "activity" && activity) {
      if (activity.initialText !== undefined) this.applyActivity(activity.initialText);
      else this.loadActivity(a.id, activity);
    } else if (typeof stamp === "number") this.load(stamp);
  }

  private footer(a: AgentView, lineBtn: HTMLButtonElement): HTMLElement {
    const plan = this.mode === "plan";
    const comment = this.mode === "comment";
    const note = h("textarea", {
      rows: "1",
      maxlength: String(MAX_REVISE),
      placeholder: footHint(
        plan ? t("고칠 점 — 플랜 모드에 남아 고쳐 다시 묻습니다") : comment ? t("코멘트 — 줄 댓글과 함께 에이전트에게 보냅니다") : t("고칠 점 — 글을 고쳐 다시 묻습니다"),
        comment ? t("코멘트") : t("고칠 점"),
      ),
      "aria-label": comment ? t("코멘트") : t("고칠 점"),
    });
    note.value = this.draft().text;
    const skills =
      !plan && supportsSkills(a.vendor)
        ? new SkillPicker(note, {
            availableHeight: () => (this.body?.clientHeight ?? 280) - 16,
            onPick: (value) => {
              note.value = value;
              fitCompose(note);
              const d = this.draft();
              d.text = value;
              d.at = Date.now();
              this.saveSoon();
              this.updateFoot();
            },
          })
        : undefined;
    skills?.setAgent(a.id);
    this.skills = skills;
    note.addEventListener("input", () => {
      const d = this.draft();
      d.text = note.value;
      d.at = Date.now();
      this.saveSoon();
      this.skills?.update();
      this.updateFoot();
    });
    note.addEventListener("blur", () => this.skills?.close());
    // Ctrl/⌘+Enter 로 보낸다. 그냥 Enter 는 줄바꿈이다 — 여러 줄로 적는 일이 많다.
    note.addEventListener("keydown", (e) => {
      if (this.skills?.onKey(e)) return;
      if ((e.code === "Enter" || e.code === "NumpadEnter" || e.key === "Enter") && (e.ctrlKey || e.metaKey) && !e.isComposing) {
        this.skills?.close();
        e.preventDefault();
        void this.send(a);
      }
    });
    const send = h(
      "button",
      {
        class: comment ? "btn primary foot-send" : "btn foot-send",
        type: "button",
        // 휴대폰에서는 긴 문구 대신 이 짧은 글이 보인다(style.css). 읽어 주는 이름은 span 의 문구 그대로다.
        "data-short": t("보내기"),
        title: plan ? t("적은 것을 플랜 카드의 고칠 점으로 보냅니다 (Ctrl+Enter)") : comment ? t("적은 코멘트와 줄 댓글을 에이전트에게 보냅니다 (Ctrl+Enter)") : t("적은 것을 고쳐 달라는 지시로 보냅니다 (Ctrl+Enter)"),
      },
      icon("enter"),
      h("span", {}, comment ? t("코멘트 보내기") : t("고쳐 달라고 하기")),
    );
    send.addEventListener("click", () => void this.send(a));
    const approve = comment
      ? undefined
      : plan
        ? h("button", { class: "btn primary", type: "button", title: t("플랜 카드의 Approve and start 를 누릅니다 (1)") }, icon("check"), h("span", {}, t("승인하고 시작")))
        : h("button", { class: "btn primary", type: "button", title: t("승인한다는 지시를 보냅니다. 적은 것이 있으면 반영해 진행하라고 함께 보냅니다") }, icon("check"), h("span", {}, t("승인하고 진행")));
    approve?.addEventListener("click", () => (plan ? this.onApprove?.(a) : void this.send(a, true)));
    const count = h("span", { class: "plan-count", hidden: "" });
    const slash = h("span", { class: "plan-slash", hidden: "", title: t("스킬이 호출되도록 프롬프트 맨 앞에 실어 보냅니다") });
    const error = h("p", { class: "rv-error", role: "alert", hidden: "" });
    this.ui = { lineBtn, note, send, approve, count, slash, error };
    growCompose(note);
    this.updateFoot();
    // 글 칸과 그것을 보내는 단추는 변경 읽기 창·상태 창의 입력줄과 같은 한 상자다. 단추가 둘인 승인 창은 둘을 묶어 보내기 자리에 둔다.
    const box = h("div", { class: "compose" }, note, approve ? h("div", { class: "plan-acts" }, send, approve) : send);
    return h("footer", { class: "plan-foot rv-foot" }, skills?.el ?? null, error, count, slash, box);
  }

  /** 현재 글의 판 식별자. */
  private revOf(plan: Plan | undefined): number | string | undefined {
    if (!plan) return undefined;
    return this.kind === "plan"
      ? plan.card
      : this.kind === "reply"
        ? replyFingerprint(plan.text)
        : this.kind === "activity"
          ? this.activityKey
          : plan.at;
  }

  /** 저장소에서 만료되지 않은 초안을 최초 1회 복원한다. */
  private loadDraftsOnce(): void {
    if (this.draftsLoaded) return;
    this.draftsLoaded = true;
    const saved = this.draftStore.loadAll();
    for (const [key, item] of saved) {
      if (this.drafts.has(key)) continue;
      this.drafts.set(key, {
        agentId: item.agentId,
        kind: item.kind,
        rev: item.stamp,
        text: item.note,
        notes: item.notes.map((n) => ({ from: n.from, to: n.to, body: n.body })),
        at: item.at,
      });
    }
  }

  /** 보류 중인 저장 타이머가 있는 동안만 pagehide·visibilitychange 플러시 리스너를 단다. */
  private bindFlushListeners(): void {
    if (this.flushBound) return;
    this.flushBound = true;
    if (typeof window !== "undefined") window.addEventListener?.("pagehide", this.onPageHide);
    if (typeof document !== "undefined") document.addEventListener?.("visibilitychange", this.onVisChange);
  }

  private unbindFlushListeners(): void {
    if (!this.flushBound) return;
    this.flushBound = false;
    if (typeof window !== "undefined") window.removeEventListener?.("pagehide", this.onPageHide);
    if (typeof document !== "undefined") document.removeEventListener?.("visibilitychange", this.onVisChange);
  }

  /** 초안 변경을 400ms 디바운스해 localStorage 에 저장한다. */
  private saveSoon(): void {
    this.draftsDirty = true;
    this.bindFlushListeners();
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      this.flushDrafts();
    }, PLAN_DRAFT_DEBOUNCE_MS);
  }

  /** 보류 중인 저장 타이머를 취소하고 비어 있지 않은 초안만 즉시 localStorage 에 반영한다. */
  private flushDrafts(force = false): void {
    const pending = this.draftsDirty || this.saveTimer !== undefined;
    if (this.saveTimer !== undefined) {
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
    }
    this.draftsDirty = false;
    this.unbindFlushListeners();
    if (!this.draftsLoaded || (!pending && !force)) return;
    const out = new Map<string, StoredPlanDraft>();
    for (const [key, d] of this.drafts) {
      if (!d.text.trim() && d.notes.length === 0) continue;
      out.set(key, {
        agentId: d.agentId,
        kind: d.kind,
        ...(d.rev === undefined ? {} : { stamp: d.rev }),
        note: d.text,
        notes: d.notes.map((n) => ({ from: n.from, to: n.to, body: n.body })),
        at: d.at,
      });
    }
    this.draftStore.saveAll(out);
  }

  /** 이 에이전트·글 종류에 적던 것. 지금 카드(또는 글 판)와 다른 판에 적은 줄 댓글은 버린다. */
  private draft(): Draft {
    this.loadDraftsOnce();
    const rev = this.revOf(this.plan);
    const key = this.draftKey();
    let d = this.drafts.get(key);
    if (!d) this.drafts.set(key, (d = { agentId: this.agentId, kind: this.kind, rev, text: "", notes: [], at: Date.now() }));
    if (rev !== undefined && d.rev !== rev && !this.awaitingFullReply) {
      if (d.rev !== undefined && !d.unsent) {
        if (d.notes.length > 0) {
          d.notes = [];
          d.at = Date.now();
          this.saveSoon();
        }
      } else if (d.unsent && this.plan) {
        this.carry(d, this.plan);
      }
      d.rev = rev;
      d.unsent = false;
    }
    return d;
  }

  private updateFoot(): void {
    const ui = this.ui;
    if (!ui) return;
    const d = this.draft();
    const n = d.notes.length;
    const ready = this.mode === "plan" ? this.plan?.card !== undefined : this.plan !== undefined;
    ui.count.hidden = n === 0;
    ui.count.textContent = t("줄 댓글 {n}개", { n });
    ui.count.dataset.n = String(n);
    const slash = this.mode !== "plan" ? parseLeadingSlash(d.text) : undefined;
    const promoted = slash !== undefined && (n > 0 || this.kind === "doc" || this.kind === "artifact");
    ui.slash.hidden = !promoted;
    if (promoted) ui.slash.textContent = t("{cmd} 맨 앞 전송", { cmd: slash.command });
    ui.send.disabled = this.locked || this.sending || !ready || (!d.text.trim() && n === 0);
    ui.send.lastElementChild!.textContent = this.sending ? t("보내는 중…") : this.mode === "comment" ? t("코멘트 보내기") : t("고쳐 달라고 하기");
    // 승인 카드의 승인은 키 하나라 글을 기다리지 않는다. AGY 의 승인은 지시라 받은 글이 있어야 무엇을 승인하는지 안다.
    if (this.mode === "approve" && ui.approve) ui.approve.disabled = this.locked || this.sending || this.plan === undefined;
  }

  /** 원문 전체를 클립보드에 복사하고 모달 헤더 단추에 짧은 확인 표시를 띄운다(토스트는 모달 뒤에 깔려 보이지 않는다). */
  private copyText(): void {
    const text = this.pendingReply ?? this.plan?.text;
    const btn = this.copyBtn;
    if (!text || !btn) return;
    void navigator.clipboard.writeText(text).then(
      () => {
        if (this.copyBtn !== btn) return;
        btn.replaceChildren(icon("check"));
        btn.setAttribute("aria-pressed", "true");
        clearTimeout(this.copyTimer);
        this.copyTimer = setTimeout(() => {
          if (this.copyBtn !== btn) return;
          btn.replaceChildren(icon("copy"));
          btn.setAttribute("aria-pressed", "false");
        }, 1400);
      },
      () => this.showError(t("복사하지 못했습니다")),
    );
  }

  /** 보기를 바꿔도 읽던 자리를 지킨다 — 커서(없거나 화면 밖이면 맨 위에 보이는 것)의 원문 줄이 같은 높이에 오게 한다. */
  private toggleLines(): void {
    const body = this.body;
    const u = this.unitEls;
    const curIdx = this.cur !== undefined ? this.index(this.cur) : -1;
    const seen = curIdx >= 0 ? u[curIdx] : undefined;
    const atIdx = seen && this.visible(seen) ? curIdx : this.firstVisible();
    const at = u[atIdx];
    const line = at ? this.unitRanges[atIdx]?.from : undefined;
    const dy = at && body ? at.getBoundingClientRect().top - body.getBoundingClientRect().top : 0;
    if (this.pendingReply !== undefined) {
      const pending = this.pendingReply;
      const stamp = typeof this.at === "string" ? this.at : pending;
      this.clearReplyTimer();
      this.stageReply(pending, stamp);
      this.replyRenderedAt = performance.now();
    } else {
      this.clearReplyTimer();
    }
    this.lines = !this.lines;
    // 적던 댓글은 같은 줄에 옮겨 심는다(pickRow). 빈 칸은 접는다.
    if (!typedNote(this.editRow)) this.pick = undefined;
    this.ui?.lineBtn.setAttribute("aria-pressed", String(this.lines));
    this.render(false);
    const now = line !== undefined ? this.unitEls[this.index(line)] : undefined;
    if (now) unfold(now);
    if (body && now) body.scrollTop += now.getBoundingClientRect().top - body.getBoundingClientRect().top - dy;
    body?.focus({ preventScroll: true });
  }

  /** 창을 화면에 꽉 차게 키우거나 처음 크기로 되돌린다(F). 읽던 문단 자리를 지키고 선택을 기억한다. */
  private toggleBig(): void {
    const { dlg, body } = this;
    if (!dlg) return;
    const at = body && this.unitEls.length > 0 ? this.unitEls[this.firstVisible()] : undefined;
    const dy = at && body ? at.getBoundingClientRect().top - body.getBoundingClientRect().top : 0;
    // 창을 줄일 때 본문 높이 감소가 가상 키보드 열림으로 오인되지 않게 기준 높이를 비운다.
    this.bodyH = 0;
    this.big = !this.big;
    store(PLAN_BIG_KEY, this.big ? "1" : null);
    this.paintBig();
    if (body && at?.isConnected) body.scrollTop += at.getBoundingClientRect().top - body.getBoundingClientRect().top - dy;
  }

  private paintBig(): void {
    const { dlg, bigBtn } = this;
    if (!dlg || !bigBtn) return;
    const label = this.big ? t("창을 처음 크기로 (F)") : t("창을 화면에 꽉 차게 (F)");
    dlg.classList.toggle("big", this.big);
    bigBtn.title = label;
    bigBtn.setAttribute("aria-label", label);
    bigBtn.replaceChildren(icon(this.big ? "shrink" : "expand"));
  }

  /** 글 칸 밖에서 누른 키: 커서 옮기기, 댓글 열기, 보기 바꾸기, 크게 보기, 글 칸으로 가기, 보내기. */
  private onKey(e: KeyboardEvent, a: AgentView): void {
    const target = e.target as HTMLElement;
    if (e.isComposing || target.matches("textarea, input, select")) return;
    const mod = e.ctrlKey || e.metaKey;
    if (!mod && !e.altKey && e.code === "KeyF") {
      e.preventDefault();
      this.toggleBig();
      return;
    }
    if (this.mode === "readonly" || !this.plan || !this.ui) return;
    if (e.key === "Enter" && mod) {
      e.preventDefault();
      void this.send(a);
      return;
    }
    // Ctrl+C 같은 조합은 그대로 둔다. 글자는 자판 자리(code)로 받는다 — 한글 상태에서도 같은 키다.
    if (mod || e.altKey || this.locked) return;
    const button = target.matches("button, summary");
    switch (e.code) {
      case "KeyJ":
        this.move(1, e.shiftKey);
        break;
      case "KeyK":
        this.move(-1, e.shiftKey);
        break;
      // 줄 보기에서는 화살표도 커서다. 그린 글에서는 굴리는 키로 둔다.
      case "ArrowDown":
      case "ArrowUp":
        if (!this.lines) return;
        this.move(e.code === "ArrowDown" ? 1 : -1, e.shiftKey);
        break;
      case "Enter": {
        // 단추 위의 Enter 는 그 단추의 것이다. 커서가 보일 때만 연다. 접는 글의 제목이면 펴거나 접는다.
        const el = this.cur === undefined ? undefined : this.unitEls[this.index(this.cur)];
        if (button || !el || !this.visible(el)) return;
        if (el.tagName === "SUMMARY") el.click();
        else this.openAtCursor();
        break;
      }
      case "KeyC":
        this.openAtCursor();
        break;
      case "KeyL":
        this.toggleLines();
        break;
      case "KeyG":
        if (this.kind !== "reply" || !this.canDiff?.(a)) return;
        this.toDiff(a);
        break;
      case "KeyI":
      case "Slash":
        this.ui.note.focus();
        break;
      default:
        return;
    }
    e.preventDefault();
  }

  /** 커서가 있는 코드를 변경 읽기 창에서 본다. 커서가 코드나 파일 이름에 있지 않으면 어디로 갈지는 정하지 않는다. */
  private toDiff(a: AgentView): void {
    const at = this.cur === undefined ? undefined : this.unitEls[this.index(this.cur)];
    const el = this.visible(at) ? at! : undefined;
    const row = el?.classList.contains("df-row") ? el : undefined;
    const names = [...((row?.closest(".code") ?? el)?.querySelectorAll<HTMLElement>(".file-ref") ?? [])];
    // 코드의 줄이면 그 위에서 가장 가까운 이름이 그 줄의 파일이다.
    const file = row ? names.findLast((n) => n.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING) : names[0];
    this.onDiff?.(a, file, Number(row?.querySelector<HTMLElement>(".ln")?.dataset.n) || undefined);
  }

  private index(line: number): number {
    return unitAt(this.unitRanges, line);
  }

  private visible(el: HTMLElement | undefined): boolean {
    const body = this.body;
    if (!el || !body || tucked(el)) return false;
    const box = body.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    return r.bottom > box.top + 4 && r.top < box.bottom - 4;
  }

  private firstVisible(): number {
    return this.body ? firstShown(this.body, this.unitEls) : 0;
  }

  /** 커서를 한 칸 옮긴다. 커서가 없거나 굴려서 화면 밖에 두었으면 지금 보이는 첫 칸에 놓는다. */
  private move(dir: 1 | -1, extend: boolean): void {
    const u = this.unitEls;
    if (!u.length) return;
    const at = this.cur !== undefined ? this.index(this.cur) : -1;
    const fresh = at < 0 || !this.visible(u[at]);
    const i = fresh ? this.firstVisible() : nextShown(u, at, dir);
    if (!extend || fresh) this.anchor = undefined;
    else this.anchor ??= this.cur;
    this.cur = this.unitRanges[i]!.from;
    this.paintCursor();
    u[i]!.scrollIntoView({ block: "nearest" });
  }

  /** 커서(와 넓힌 범위)를 칠한다 — 다시 그리지 않고 클래스만 옮긴다. */
  private paintCursor(): void {
    for (const el of this.painted) el.classList.remove("cur");
    this.painted = [];
    if (this.cur === undefined || !this.unitEls.length) return;
    const b = this.index(this.cur);
    const a = this.anchor !== undefined ? this.index(this.anchor) : b;
    this.painted = this.unitEls.slice(Math.min(a, b), Math.max(a, b) + 1);
    for (const el of this.painted) el.classList.add("cur");
  }

  /** 커서 자리(넓혔으면 그 범위)에 댓글 칸을 연다. */
  private openAtCursor(): void {
    const u = this.unitEls;
    if (!u.length) return;
    if (this.cur === undefined || !this.visible(u[this.index(this.cur)])) {
      this.anchor = undefined;
      this.cur = this.unitRanges[this.firstVisible()]!.from;
    }
    this.paintCursor();
    const rs = this.painted.map(rangeOf);
    this.anchor = undefined;
    this.setPick({ from: Math.min(...rs.map((r) => r.from)), to: Math.max(...rs.map((r) => r.to)) });
  }

  /** 받은 플랜을 지금 보기로 그린다. keep: 다시 그린 것이면 읽던 자리를 지킨다. */
  private render(keep: boolean): void {
    const { body, plan } = this;
    if (!body || !plan) return;
    const top = body.scrollTop;
    const typing = this.typing();
    body.classList.toggle("plan-src", this.lines);
    if (this.lines) {
      this.renderedProse = undefined;
      body.replaceChildren(this.sourceView(plan.text));
    } else if (this.activityPlain) {
      this.renderedProse = undefined;
      const src = lines(plan.text);
      if (src.at(-1) === "") src.pop();
      const count = Math.max(1, src.length);
      body.replaceChildren(h("pre", { class: "plan-raw", "data-l": "1", "data-e": String(count) }, plan.text));
    } else {
      const { repo } = this;
      body.dataset.fileAgent = this.agentId;
      if (this.kind === "reply") {
        const found = getCachedReplyFiles(this.agentId, plan.text);
        // working 스트리밍 중 매 350ms 갱신마다 /api/reply-files 를 호출하지 않고, 처음 열었을 때(!keep) 또는 완료 시점에 1회 검증한다.
        if (found === undefined && (!keep || this.agentStatus !== "working")) {
          this.verifyReplyFiles(this.agentId, plan.text);
        }
        const opts = { ...replyLinks(found), repo };
        const prev = this.renderedProse;
        const canIncremental =
          keep &&
          this.agentStatus === "working" &&
          prev !== undefined &&
          prev.verified === found &&
          prev.repo === repo;
        if (canIncremental) {
          const split = findStableProseSplit(prev.text, plan.text, prev.blocks);
          if (split) {
            const hadDecorations = this.cmtEls.length > 0 || this.onEls.length > 0;
            const preservedEdit = hadDecorations ? this.clearDecorations() : undefined;
            if (body.children.length === prev.blocks.length) {
              const tailBase = split.tailStartLine - 1;
              const drop = [...body.children].slice(split.keepBlocks);
              for (const el of drop) el.remove();
              body.append(prose(split.tailText, tailBase, { ...opts, from: tailBase }));
              let keepUnits = this.unitEls.length;
              while (keepUnits > 0 && this.unitRanges[keepUnits - 1]!.from >= split.tailStartLine) keepUnits -= 1;
              this.unitEls.length = keepUnits;
              this.unitRanges.length = keepUnits;
              for (let i = split.keepBlocks; i < body.children.length; i += 1) {
                const child = body.children[i] as HTMLElement;
                if (child.dataset.l !== undefined) {
                  this.unitEls.push(child);
                  this.unitRanges.push(rangeOf(child));
                }
                for (const sub of child.querySelectorAll<HTMLElement>("[data-l]")) {
                  this.unitEls.push(sub);
                  this.unitRanges.push(rangeOf(sub));
                }
              }
              const tailBlocks = scanProseBlocks(split.tailText, tailBase);
              this.renderedProse = {
                text: plan.text,
                verified: found,
                repo,
                blocks: [...prev.blocks.slice(0, split.keepBlocks), ...tailBlocks],
              };
              const needDecorate = this.mode !== "readonly" && (Boolean(this.pick) || this.draft().notes.length > 0);
              if (needDecorate) this.decorate(typing, preservedEdit);
              this.paintCursor();
              body.scrollTop = top;
              return;
            }
            // DOM 자식 개수가 예상과 다르면 전체 렌더로 안전 폴백한다(떼어 둔 편집 줄은 아래에서 복원).
            if (preservedEdit) this.editRow = preservedEdit;
          }
        }
        body.replaceChildren(prose(plan.text, 0, opts));
        this.renderedProse = { text: plan.text, verified: found, repo, blocks: scanProseBlocks(plan.text) };
      } else {
        this.renderedProse = undefined;
        body.replaceChildren(prose(plan.text, 0, { repo }));
      }
    }
    this.unitEls = [...body.querySelectorAll<HTMLElement>("[data-l]")];
    this.unitRanges = this.unitEls.map(rangeOf);
    this.painted = [];
    this.onEls = [];
    this.cmtEls = [];
    if (this.mode !== "readonly" && (Boolean(this.pick) || this.draft().notes.length > 0)) {
      this.decorate(typing);
    } else {
      unobserveCompose(this.editRow);
      this.editRow = undefined;
    }
    this.paintCursor();
    body.scrollTop = keep ? top : 0;
  }

  /** 본문에 삽입된 줄 댓글(`.plan-cmt`)과 강조(`.on`)를 떼어 내고, 열려 있던 편집 칸 참조를 돌려준다. */
  private clearDecorations(): HTMLElement | undefined {
    const edit = this.pick ? this.editRow : undefined;
    if (!edit) unobserveCompose(this.editRow);
    for (const el of this.cmtEls) el.remove();
    this.cmtEls = [];
    this.editRow = undefined;
    for (const el of this.onEls) el.classList.remove("on");
    this.onEls = [];
    return edit;
  }

  /** 그린 글·줄 보기에 줄 댓글을 증분 반영한다: 기존 `.plan-cmt` 와 `.on` 만 갱신해 본문 DOM 전체 재구축을 피한다. */
  private decorate(typing = this.typing(), preservedEdit?: HTMLElement): void {
    const edit = preservedEdit ?? this.clearDecorations();
    if (this.mode === "readonly") return;
    const d = this.draft();
    const pick = this.pick;
    const u = this.unitEls;
    const rs = this.unitRanges;
    if (!u.length || (!pick && !d.notes.length)) return;
    const hit = (r: Range, c: Range): boolean => r.from <= c.to && r.to >= c.from;
    for (let i = 0; i < u.length; i += 1) {
      const r = rs[i]!;
      if ((pick && hit(r, pick)) || d.notes.some((c) => hit(r, c))) {
        const el = u[i]!;
        el.classList.add("on");
        this.onEls.push(el);
      }
    }
    const place = notePlacer(u, rs);
    const put = (line: number, row: HTMLElement): void => {
      place(line, row);
      this.cmtEls.push(row);
    };
    d.notes.forEach((c) => put(c.to, this.noteRow(c)));
    if (pick) put(pick.to, this.pickRow(pick, edit, typing));
  }

  /** 원문 줄 보기: 줄마다 번호 단추와 글. 단 댓글과 강조(.on)는 decorate() 가 증분 반영한다. */
  private sourceView(text: string): HTMLElement {
    const src = text.replace(/\r\n?/g, "\n").split("\n");
    if (src.at(-1) === "") src.pop();
    const box = h("div", { class: "plan-lines" });
    src.forEach((line, i) => {
      const n = i + 1;
      const no = h("button", { class: "ln", type: "button", "data-n": String(n), title: t("이 줄에 댓글") }, String(n));
      box.append(h("div", { class: "pl-row", "data-l": String(n), "data-e": String(n) }, no, h("span", { class: "tx" }, line || " ")));
    });
    box.addEventListener("click", (e) => {
      const n = Number((e.target as Element).closest<HTMLElement>(".ln")?.dataset.n);
      if (!n || this.locked) return;
      const pick = this.pick;
      // 고른 범위가 있으면 다른 줄을 눌러 넓힌다. 하나만 고른 줄을 다시 누르면 접는다.
      if (!pick) this.setPick({ from: n, to: n });
      else if (pick.from === n && pick.to === n) this.setPick(undefined);
      else this.setPick({ from: Math.min(pick.from, n), to: Math.max(pick.to, n) });
    });
    return box;
  }

  private noteRow(c: LineNote): HTMLElement {
    return noteRow(lineLabel(this.unitEls, this.unitRanges, c), c.body, () => {
      const d = this.draft();
      const idx = d.notes.indexOf(c);
      if (idx >= 0) {
        d.notes.splice(idx, 1);
        d.at = Date.now();
        this.saveSoon();
      }
      this.decorate();
      this.updateFoot();
    });
  }

  /** 줄 댓글을 적는 칸에 초점이 있는지. */
  private typing(): boolean {
    return this.editRow?.contains(document.activeElement) === true;
  }

  /**
   * 고른 줄의 댓글 칸. was 는 다시 그리기 전에 열려 있던 칸이다 — 같은 줄이면 그 칸을 그대로 옮겨 심는다. 응답의 뒷부분이나 파일
   * 목록은 적는 도중에도 도착하므로, 새로 만들면 적던 글이 사라지고 다른 데 있던 초점과 읽던 자리를 빼앗는다.
   */
  private pickRow(pick: { from: number; to: number }, was: HTMLElement | undefined, typing: boolean): HTMLElement {
    const at = `${pick.from}-${pick.to}`;
    if (was?.dataset.at === at) {
      this.editRow = was;
      if (typing) queueMicrotask(() => was.querySelector("textarea")!.focus({ preventScroll: true }));
      return was;
    }
    unobserveCompose(was);
    const row = noteEditor(lineLabel(this.unitEls, this.unitRanges, pick), {
      add: (body) => {
        this.addNote(pick, body);
        this.setPick(undefined);
        this.updateFoot();
      },
      cancel: () => this.setPick(undefined),
      reveal: () => this.revealEdit(),
    });
    row.dataset.at = at;
    // 범위를 넓히느라 새로 만든 칸이면 적던 글을 옮긴다.
    row.querySelector("textarea")!.value = was?.querySelector("textarea")!.value ?? "";
    this.editRow = row;
    return row;
  }

  private addNote(pick: { from: number; to: number }, body: string): void {
    const d = this.draft();
    d.notes.push({ ...pick, body });
    d.notes.sort((x, y) => x.to - y.to || x.from - y.from);
    d.at = Date.now();
    this.saveSoon();
  }

  /** 적던 댓글을 단 것으로 남긴다. 창이 닫히거나 잠기면 적던 칸이 사라진다. 초안의 열쇠(draftKey)가 바뀌기 전에 부른다. */
  private keepEdit(): void {
    const { pick } = this;
    if (!pick) return;
    const body = typedNote(this.editRow);
    if (body) this.addNote(pick, body);
    this.setPick(undefined);
    this.updateFoot();
  }

  /** 열려 있는 줄댓글 입력 칸이 본문 영역 안에 보이게 굴린다. */
  private revealEdit(): void {
    const row = this.editRow;
    if (row?.isConnected) row.scrollIntoView({ block: "nearest" });
  }

  private setPick(pick: { from: number; to: number } | undefined): void {
    this.pick = pick;
    this.decorate();
    if (!pick) this.body?.focus({ preventScroll: true });
  }

  /** 보낼 글: 줄 댓글(파일:줄, 그 줄 원문, 댓글)과 덧붙인 말. */
  private compose(): string {
    const plan = this.plan;
    const d = this.draft();
    if (!plan) return d.text.trim();
    return composeNotes(this.kind, plan.name, plan.text, d.notes, d.text);
  }

  /**
   * 닿지 않은 초안을 새 카드로 옮긴다. 그 사이 플랜이 바뀌었을 수 있다(확인만 못 했고 실은 닿아 고쳐졌거나, 엔진 창에서
   * 따로 답했다) — 줄 원문이 그대로인 댓글만 줄에 남기고, 달라진 것은 보낸 때의 인용째 글 칸으로 옮긴다. 줄 번호만 믿으면
   * 옛 댓글이 엉뚱한 줄을 인용해 간다.
   */
  private carry(d: Draft, plan: Plan): void {
    const src = lines(plan.text);
    const moved: string[] = [];
    d.notes = d.notes.filter((c) => {
      if (!c.sent) return true;
      const now = src.slice(c.from - 1, c.to);
      const same = now.length === c.sent.lines.length && now.every((l, i) => l === c.sent!.lines[i]);
      if (!same) moved.push(noteBlock(c.sent.name, c, c.sent.lines));
      return same;
    });
    if (!moved.length) return;
    d.text = [...moved, d.text.trim()].filter(Boolean).join("\n\n");
    d.at = Date.now();
    this.saveSoon();
    // 글 칸은 창을 열 때 초안을 읽었다 — 옮긴 것이 보이게 고쳐 둔다.
    if (!this.ui) return;
    this.ui.note.value = d.text;
    fitCompose(this.ui.note);
  }

  private async send(a: AgentView, approve = false): Promise<void> {
    if (this.mode !== "plan") return this.sendArtifact(a, approve);
    const ui = this.ui;
    const plan = this.plan;
    const card = plan?.card;
    if (!ui || !plan || !this.onRevise || this.sending || card === undefined || ui.send.disabled) return;
    const text = this.compose();
    if (text.length > MAX_REVISE) {
      this.showError(t("고칠 점이 너무 깁니다."));
      return;
    }
    const dlg = this.dlg;
    this.sending = true;
    this.showError("");
    this.updateFoot();
    // 답을 기다리는 사이 카드가 내려가 스냅샷(sync)이 먼저 올 수 있다 — 닿았다고 확인될 때까지는 지우지 않게 둔다.
    const draft = this.draft();
    draft.unsent = true;
    const src = lines(plan.text);
    for (const c of draft.notes) c.sent = { name: plan.name, lines: src.slice(c.from - 1, c.to) };
    try {
      await this.onRevise(a, card, text);
      // 닿았다 — 적던 것은 버린다. 창은 다음 스냅샷에서 닫힌다.
      this.drafts.delete(this.draftKey());
      this.flushDrafts(true);
    } catch (e) {
      // 카드는 내려갔는데 닿지 않았다 — 창은 카드를 따라 닫히므로 밖에서 알리고, 적던 것은 다음 카드까지 둔다.
      if (e instanceof ApiError && e.status === 502) this.onLost?.(a, e.message, text);
      else {
        draft.unsent = false;
        if (this.dlg === dlg) this.showError((e as Error).message);
      }
    } finally {
      this.sending = false;
      if (this.dlg === dlg) this.updateFoot();
    }
  }

  /**
   * 아티팩트·문서·마지막 응답에 대한 답(승인·고칠 점·코멘트)을 지시로 보낸다. 지시는 받음 확인까지 기다린다.
   * 닿으면 적던 것을 버리고 창을 닫는다.
   */
  private async sendArtifact(a: AgentView, approve: boolean): Promise<void> {
    const ui = this.ui;
    const plan = this.plan;
    const comment = this.mode === "comment";
    if (!ui || !plan || !this.onArtifactSend || this.sending || (approve ? ui.approve?.disabled !== false : ui.send.disabled)) return;
    const d = this.draft();
    const hasContent = d.notes.length > 0 || d.text.trim().length > 0;
    const head =
      this.kind === "reply" || this.kind === "activity"
        ? undefined
        : comment
          ? t("{name} 에 대한 코멘트입니다.", { name: plan.name })
          : approve
            ? hasContent
              ? t("{name} 확인했습니다. 승인합니다 — 아래를 반영해 진행해 주세요.", { name: plan.name })
              : t("{name} 확인했습니다. 승인합니다 — 이대로 진행해 주세요.", { name: plan.name })
            : t("{name} 에 고칠 점이 있습니다. 아래를 반영해 글을 고친 뒤 다시 승인을 청해 주세요.", { name: plan.name });
    const text = composeArtifactPrompt(this.kind, plan.name, plan.text, d.notes, d.text, head);
    if (!text) return;
    if (text.length > MAX_REVISE) {
      this.showError(t("고칠 점이 너무 깁니다."));
      return;
    }
    const dlg = this.dlg;
    this.sending = true;
    this.showError("");
    this.updateFoot();
    try {
      await this.onArtifactSend(a, text, comment ? "comment" : approve ? "approve" : "revise");
      this.drafts.delete(this.draftKey());
      this.flushDrafts(true);
      if (this.dlg === dlg) dlg?.close();
    } catch (e) {
      if (this.dlg === dlg) this.showError((e as Error).message);
    } finally {
      this.sending = false;
      if (this.dlg === dlg) this.updateFoot();
    }
  }

  private showError(message: string): void {
    const el = this.ui?.error;
    if (!el) return;
    el.textContent = message;
    el.hidden = !message;
  }

  /** 새 스냅샷에 맞춘다: 카드가 내려갔으면(승인·거절·닫힘·세션 종료) 닫고, 에이전트가 글을 고쳤으면 다시 읽는다. */
  sync(agents: readonly AgentView[]): void {
    // 첫 스냅샷(실제 에이전트 목록)이 오기 전에는 빈 스냅샷으로 영속 초안을 오삭제하지 않는다.
    if (agents.length > 0) {
      this.hasSyncedAgents = true;
      this.loadDraftsOnce();
    }
    if (this.hasSyncedAgents && this.drafts.size > 0) {
      // 열어 둔 창에 적던 것은 보내는 중이거나 잠긴 동안 둔다 — 보내는 중에는 닿기 전에 답한 것으로 보일 수 있고, 잠긴 창은
      // 적던 것을 보여 주고 있다.
      const held = this.dlg && (this.sending || this.locked) ? this.draftKey() : undefined;
      let pruned = false;
      for (const [key, d] of this.drafts) {
        if (d.unsent || key === held) continue;
        const dKind = d.kind;
        if (dKind === "activity") {
          if (!agents.some((a) => a.id === d.agentId)) {
            this.drafts.delete(key);
            pruned = true;
          }
          continue;
        }
        if (!agents.some((a) => a.id === d.agentId && stampOf(a, dKind) !== undefined)) {
          this.drafts.delete(key);
          pruned = true;
        }
      }
      if (pruned) this.flushDrafts(true);
    }
    if (!this.dlg) return;
    const agent = agents.find((a) => a.id === this.agentId);
    if (this.kind === "activity") {
      if (!agent) this.dlg.close();
      return;
    }
    const stamp = agent && stampOf(agent, this.kind);
    if (!stamp) {
      this.dlg.close();
      return;
    }
    const prevStatus = this.agentStatus;
    this.agentStatus = agent.status;
    if (this.mode === "approve") {
      // 보내는 중에는 건드리지 않는다 — 닿으면 창이 닫히고, 닿지 않으면 다음 스냅샷에서 잠근다.
      if (this.sending) return;
      if (this.ui && !this.locked && (agent.artifactReport || agent.artifactAnswered)) this.lock();
      // 잠긴 창은 읽던 글을 그대로 둔다 — 뒤에 쓰인 보고서로 바꾸면 적어 둔 줄 댓글이 엉뚱한 글에 붙는다.
      if (this.locked) return;
    }
    let back = false;
    if (this.kind === "reply" && typeof stamp === "string") {
      if (stamp !== this.at && this.plan && !continues(this.plan.text, stamp)) {
        this.holdReply(stamp, agent.lastReplyTruncated === true);
        return;
      }
      // 읽던 응답으로 되돌아왔거나 그 뒤가 이어졌다 — 미뤄 둔 것은 이제 최신이 아니다.
      back = this.held !== undefined;
      this.dropHeld();
      if (back && stamp === this.at && this.awaitingFullReply) this.loadFullReply(agent.id, stamp);
    }
    if (stamp !== this.at) {
      if (typeof stamp === "string") this.takeReply(stamp, agent.lastReplyTruncated === true);
      else this.load(stamp);
    } else if (this.kind === "reply" && (back || prevStatus === "working") && agent.status !== "working") {
      // 스트리밍 완료 전환 시점: 대기 중이던 마지막 청크가 있으면 즉시 반영하고, 이미 반영됐으면 파일 링크를 1회 검증한다.
      if (this.pendingReply !== undefined && typeof stamp === "string") {
        const next = this.pendingReply;
        this.clearReplyTimer();
        this.commitReply(next, stamp);
      } else if (this.plan && !this.lines) {
        this.verifyReplyFiles(this.agentId, this.plan.text);
      }
    }
  }

  /** 응답을 창에 싣는다. 잘린 것이면 받아 둔 전문을 쓰고, 없으면 잘린 글을 먼저 보이고 전문을 받아 온다. */
  private takeReply(stamp: string, truncated: boolean): void {
    const full = truncated ? getCachedFullReply(this.agentId, stamp) : undefined;
    this.awaitingFullReply = truncated && full === undefined;
    this.applyReply(full ?? stamp, stamp);
    if (this.awaitingFullReply) this.loadFullReply(this.agentId, stamp);
  }

  /** 읽는 도중 다른 응답이 왔다: 읽던 글은 그대로 두고 왔다는 것만 알린다. 또 오면 미뤄 둔 것만 새것으로 바꾼다. */
  private holdReply(stamp: string, truncated: boolean): void {
    this.held = { stamp, truncated };
    const { body } = this;
    if (this.heldBar || !body) return;
    const show = h("button", { class: "btn", type: "button" }, t("새 응답 보기"));
    show.addEventListener("click", () => this.showHeld());
    const bar = h("div", { class: "plan-fresh", role: "status" }, h("span", {}, t("새 응답이 도착했습니다")), show);
    const top = body.scrollTop;
    this.bodyH = 0;
    body.before(bar);
    this.heldBar = bar;
    // 줄이 들어선 만큼 본문이 내려간다 — 굴려 읽던 중이면 그만큼 더 굴려 읽던 줄을 제자리에 둔다.
    if (top > 0) body.scrollTop = top + bar.offsetHeight;
  }

  private dropHeld(): void {
    this.held = undefined;
    this.heldBar?.remove();
    this.heldBar = undefined;
  }

  /** 미뤄 둔 응답을 처음 연 것처럼 맨 위부터 보인다. 줄 댓글은 앞 응답의 줄 번호라 놓고, 코멘트는 남긴다. */
  private showHeld(): void {
    const { held } = this;
    if (!held) return;
    this.dropHeld();
    this.pick = undefined;
    this.cur = this.anchor = undefined;
    this.prevMulti = undefined;
    const d = this.draft();
    if (d.notes.length > 0) {
      d.notes = [];
      d.at = Date.now();
      this.saveSoon();
    }
    this.plan = undefined;
    // 전문을 기다리는 동안은 draft() 가 판을 맞추지 않는다 — 여기서 새 응답의 것으로 옮겨 둔다.
    d.rev = replyFingerprint(held.stamp);
    this.takeReply(held.stamp, held.truncated);
    this.body?.focus({ preventScroll: true });
  }

  /** 마지막 응답의 파일 링크를 1회 검증한다. 발견된 파일·추가 줄이 없으면 불필요한 재렌더를 건너뛴다. */
  private verifyReplyFiles(agentId: string, replyText: string): void {
    // 서버는 가장 새 응답의 파일만 안다 — 미뤄 둔 것이 있을 때 물으면 읽던 글에 남의 목록이 붙는다.
    if (this.held) return;
    if (getCachedReplyFiles(agentId, replyText) !== undefined) return;
    if (extractReplyFiles(replyText).length === 0) return;
    void awaitReplyFiles(
      this,
      agentId,
      replyText,
      () => this.dlg !== undefined && this.kind === "reply" && this.agentId === agentId && !this.held && this.plan?.text === replyText,
      () => {
        const resolved = getCachedReplyFiles(agentId, replyText);
        if (!resolved || (resolved.files.length === 0 && !resolved.added?.length)) return;
        this.render(true);
      },
    );
  }

  private clearReplyTimer(): void {
    clearTimeout(this.replyTimer);
    this.replyTimer = undefined;
    this.pendingReply = undefined;
  }

  /** 마지막 응답 원문과 초안 판 지문·줄 수 표시를 최신 텍스트로 맞춘다. */
  private stageReply(text: string, stamp: string = text): boolean {
    const prev = this.plan?.text;
    const again = prev !== undefined;
    const grew = prev !== undefined && continues(prev, text);
    if (grew) {
      const existing = this.drafts.get(this.draftKey());
      if (existing && existing.rev === replyFingerprint(prev)) {
        existing.rev = replyFingerprint(text);
        if (existing.text.trim() || existing.notes.length > 0) {
          existing.at = Date.now();
          this.saveSoon();
        }
      }
    } else if (again) {
      this.pick = undefined;
    }
    this.at = stamp;
    this.plan = { name: "", text, at: Date.now() };
    if (this.file) {
      const src = lines(text);
      if (src.at(-1) === "") src.pop();
      const n = src.length;
      this.file.textContent = n === 1 ? t("1줄") : t("{n}줄", { n });
    }
    if (this.copyBtn) this.copyBtn.disabled = false;
    return again;
  }

  /** 스냅샷에 실린 마지막 응답을 창에 반영한다. 스트리밍으로 뒤에 이어 붙는 중이면 앞줄에 단 댓글과 선택을 그대로 두고, 350ms 이내 갱신은 한 번으로 병합한다. */
  private applyReply(text: string, stamp: string = text): void {
    const { dlg, body, file } = this;
    if (!dlg || !body || !file) return;
    const base = this.pendingReply ?? this.plan?.text;
    const again = this.plan !== undefined;
    const grew = base !== undefined && text.startsWith(base);
    if (again && grew && this.agentStatus === "working") {
      const wait = REPLY_THROTTLE_MS - (performance.now() - this.replyRenderedAt);
      if (wait > 0) {
        this.at = stamp;
        this.pendingReply = text;
        if (this.replyTimer === undefined) {
          this.replyTimer = setTimeout(() => {
            const next = this.pendingReply;
            const nextStamp = typeof this.at === "string" ? this.at : next;
            this.clearReplyTimer();
            if (next !== undefined && nextStamp !== undefined && this.dlg === dlg) this.commitReply(next, nextStamp);
          }, wait);
        }
        return;
      }
    }
    this.clearReplyTimer();
    this.commitReply(text, stamp);
  }

  private commitReply(text: string, stamp: string = text): void {
    const again = this.stageReply(text, stamp);
    this.render(again);
    this.updateFoot();
    this.replyRenderedAt = performance.now();
  }

  private loadFullReply(agentId: string, stamp: string): void {
    // 닫았다 다시 연 창도 이 물음이 채운다(창마다 하나만 돈다) — 그래서 어느 dlg 였는지는 보지 않는다.
    // 다른 응답이 와서 미뤄 두었으면 서버가 이 응답의 전문을 더는 주지 않는다 — 이미 받은 것만 싣고 다시 묻지는 않는다.
    const still = (): boolean =>
      this.dlg !== undefined && this.kind === "reply" && this.agentId === agentId && this.at === stamp && (!this.held || getCachedFullReply(agentId, stamp) !== undefined);
    void awaitFullReply(this, agentId, stamp, still, (full) => {
      this.awaitingFullReply = false;
      if (full === this.plan?.text) return;
      this.clearReplyTimer();
      this.commitReply(full, stamp);
    });
  }

  /** 답을 적던 글이 다른 곳에서 답해졌다: 단추와 글 칸을 잠그고 그렇다고 적는다. 읽던 글과 적던 것은 남긴다. */
  private lock(): void {
    const ui = this.ui;
    if (!ui) return;
    this.locked = true;
    this.skills?.setAgent(null);
    ui.note.readOnly = true;
    ui.lineBtn.disabled = true;
    ui.note.closest("footer")?.before(h("p", { class: "plan-note", role: "status" }, t("다른 곳에서 이미 답한 글입니다. 적은 것은 복사해 두고, 닫은 뒤 입력줄로 보내세요.")));
    this.showError("");
    this.keepEdit();
    this.updateFoot();
  }

  private load(at: number): void {
    const { dlg, body, file } = this;
    if (!dlg || !body || !file) return;
    this.at = at;
    void get<Plan>(`/api/${this.kind}?agent=${encodeURIComponent(this.agentId)}`)
      .then((plan) => {
        if (this.dlg !== dlg || this.at !== at) return;
        // 아티팩트·문서에는 카드가 없다 — 고쳐진 시각을 카드 삼아, 글이 바뀌면 옛 줄 번호에 단 댓글을 놓는다.
        if (this.kind !== "plan") plan.card = plan.at;
        const again = this.plan !== undefined;
        // 다른 카드의 글이면 고르던 줄도 놓는다.
        if (this.plan?.card !== plan.card) this.pick = undefined;
        this.plan = plan;
        file.textContent = plan.name;
        if (this.copyBtn) this.copyBtn.disabled = false;
        this.render(again);
        this.updateFoot();
      })
      .catch((e: Error) => {
        if (this.dlg !== dlg || this.at !== at) return;
        // 이미 읽고 있던 글이 있으면 그대로 둔다 — 다음 스냅샷에서 카드가 내려갔으면 창이 닫힌다.
        if (body.querySelector(".plan-wait")) body.replaceChildren(h("p", { class: "plan-wait" }, this.kind === "plan" ? t("플랜을 읽지 못했습니다.") : t("글을 읽지 못했습니다."), " ", e.message));
      });
  }

  private applyActivity(raw: string): void {
    const text = raw;
    this.at = this.activityKey;
    this.plan = { name: "", text, at: Date.now() };
    if (this.file) {
      const src = lines(text);
      if (src.at(-1) === "") src.pop();
      const n = src.length;
      const lineLabel = n === 1 ? t("1줄") : t("{n}줄", { n });
      this.file.textContent = this.activityClock ? `${this.activityClock} · ${lineLabel}` : lineLabel;
    }
    if (this.copyBtn) this.copyBtn.disabled = false;
    this.render(false);
    this.updateFoot();
  }

  private loadActivity(agentId: string, target: ActivityOpen): void {
    const { dlg, body } = this;
    if (!dlg || !body) return;
    const key = target.key;
    this.at = key;
    const query = new URLSearchParams({ agent: agentId, at: target.item.at, text: target.item.text, n: String(target.n) });
    if (target.item.ref) query.set("ref", target.item.ref);
    void get<{ text?: string }>(`/api/activity?${query}`)
      .then((res) => {
        if (this.dlg !== dlg || this.at !== key) return;
        const raw = typeof res.text === "string" ? res.text : "";
        target.onLoaded?.(raw);
        this.applyActivity(raw || target.item.name || target.item.text);
      })
      .catch((e: Error) => {
        if (this.dlg !== dlg || this.at !== key) return;
        if (body.querySelector(".plan-wait")) body.replaceChildren(h("p", { class: "plan-wait" }, t("원문을 불러오지 못했습니다."), " ", e.message));
      });
  }
}
