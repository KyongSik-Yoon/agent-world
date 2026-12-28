// 확인 필요 질문 카드와 AskDraft 영속 저장소(400ms 디바운스·pagehide/visibilitychange 플러시·단절 가드).
import type { AgentView, PendingRequest, WorldSnapshot } from "../../shared/types.ts";
import { post } from "../api.ts";
import { type AskDraft, askForm, emptyDraft, hasAskDraftContent, restoreAskDraft } from "../askform.ts";
import { h, unobserveCompose } from "../dom.ts";
import { AskDraftStore, type StoredAskDraft } from "../draft.ts";
import { t } from "../i18n.ts";
import { type Action, detailButton } from "./types.ts";

/** 질문 카드 초안 localStorage 저장 디바운스 간격(ms). */
const ASK_DRAFT_DEBOUNCE_MS = 400;

export interface AskControllerDeps {
  getSnapshot(): WorldSnapshot | undefined;
  isStaged(): boolean;
  previewEl: HTMLElement;
  act(action: Action): void;
  toast(title: string, text: string, color: string): void;
}

export class AskController {
  /** 지어 둔 질문 카드와 그 내용(askCard). */
  private asked: { sig: string; pending: PendingRequest | undefined; el: HTMLElement } | undefined;
  /** 질문 양식에서 고른 것과 쓴 글 — 카드(pane 과 뜬 시각)마다. 스냅샷이 다시 오거나 다른 주민을 보다 돌아와도 남는다. */
  readonly drafts = new Map<string, AskDraft>();
  /** 질문 카드 초안 영속 저장소와 복원·디바운스 상태. */
  private readonly store = new AskDraftStore();
  private readonly meta = new Map<string, StoredAskDraft>();
  private loaded = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private dirty = false;
  /** 지어 둔 질문 양식. 카드의 다른 것이 바뀌어 카드를 다시 지어도 글 칸의 초점과 커서를 잃지 않게 그대로 옮겨 붙인다. */
  private formed: { key: string; el: HTMLElement } | undefined;

  constructor(private readonly deps: AskControllerDeps) {}

  resetView(): void {
    this.asked = undefined;
    unobserveCompose(this.formed?.el);
    this.formed = undefined;
  }

  syncBlocked(blocked: boolean, hasAsk: boolean): void {
    if (!blocked) this.asked = undefined;
    if (!blocked || !hasAsk) {
      unobserveCompose(this.formed?.el);
      this.formed = undefined;
    }
  }

  /** 저장소에 보관된 질문 카드 초안을 최초 1회 불러온다. */
  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    const saved = this.store.loadAll();
    for (const [k, v] of saved) this.meta.set(k, v);
  }

  /** 내려간 질문 카드의 메모리·저장소 초안을 정리한다(보내는 중인 항목과 herdr 일시 단절·빈 스냅샷 시 저장 초안은 보호한다). */
  prune(snapshot: WorldSnapshot): void {
    if (!snapshot.herdr && snapshot.agents.length === 0) return;
    this.ensureLoaded();
    if (this.drafts.size === 0 && this.meta.size === 0) return;
    const keys = new Set<string>([...this.drafts.keys(), ...this.meta.keys()]);
    let persistedChanged = false;
    for (const k of keys) {
      if (this.drafts.get(k)?.sending) continue;
      const at = k.lastIndexOf(":");
      const paneId = at >= 0 ? k.slice(0, at) : "";
      const card = at >= 0 ? k.slice(at + 1) : "";
      const live = Boolean(paneId && card) && snapshot.agents.some((x) => x.paneId === paneId && String(x.ask?.card) === card);
      if (!live) {
        this.drafts.delete(k);
        if (this.meta.delete(k)) persistedChanged = true;
      }
    }
    if (persistedChanged) this.flush(true);
  }

  /** 질문 카드 초안 변경을 메모리에 반영하고 400ms 디바운스 저장을 예약한다. */
  private scheduleSave(key: string): void {
    this.ensureLoaded();
    const d = this.drafts.get(key);
    if (d && hasAskDraftContent(d)) {
      this.meta.set(key, {
        picks: d.picks.map((p) => [...p]),
        text: [...d.text],
        at: Date.now(),
      });
    } else {
      this.meta.delete(key);
    }
    this.dirty = true;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, ASK_DRAFT_DEBOUNCE_MS);
  }

  /** 보류 중인 질문 카드 초안 저장 타이머를 취소하고 즉시 localStorage 에 반영한다. */
  flush(force = false): void {
    const pending = this.dirty || this.timer !== undefined;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.dirty = false;
    if (!pending && !force) return;
    this.store.saveAll(this.meta);
  }

  /** 확인 필요: 무엇을 묻는지 — 로그에 남은 요청과, 화면에 떠 있는 대화상자를 함께 보여 준다. */
  renderCard(a: AgentView): HTMLElement {
    // 스냅샷은 다른 주민의 일로도 초마다 온다. 그때마다 카드를 새로 지으면 품고 있던 미리보기가 떼였다 붙어 스크롤이 처음으로
    // 갔다 돌아오고, 요청 글(플랜) 칸은 굴려 둔 자리를 잃는다 — 휴대폰에서는 두 칸의 스크롤 막대가 그때마다 번쩍인다.
    // 내용이 같으면 지어 둔 카드를 그대로 둔다. 단추는 누르는 순간의 주민을 다시 찾아 쓴다.
    const snap = this.deps.getSnapshot();
    const staged = this.deps.isStaged();
    const pending = a.ask ? undefined : a.pending;
    const askKey = a.ask ? `${a.ask.card}:${a.ask.questions.length}` : "";
    const pendingKey = pending ? `${pending.at}|${pending.tool}|${pending.questions?.length ?? 0}|${pending.detail.length}` : "";
    const sig = `${a.id}|${a.paneId ?? ""}|${a.vendor}|${a.plan ?? ""}|${askKey}|${pendingKey}|${snap?.control ? 1 : 0}|${staged ? 1 : 0}`;
    const samePending =
      pending === this.asked?.pending ||
      (pending !== undefined && this.asked?.pending !== undefined && pending.detail === this.asked.pending.detail);
    if (this.asked?.sig === sig && samePending && (staged || a.ask !== undefined || this.asked.el.contains(this.deps.previewEl))) {
      return this.asked.el;
    }
    const now = (): AgentView => this.deps.getSnapshot()?.agents.find((x) => x.id === a.id) ?? a;
    const big = detailButton(t("전체 화면"), () => this.deps.act({ type: "terminal", paneId: a.paneId! }), { cls: "", icon: "expand" });
    // 플랜 승인 카드면 플랜 글을 따로 읽는 창을 연다 — 터미널에는 옆 창에 잘려 보인다.
    const plan = a.plan ? detailButton(t("플랜 읽기"), () => this.deps.act({ type: "plan", agent: now() }), { cls: "", icon: "file" }) : null;
    const card = h("section", { class: "ask" }, h("h3", {}, t("답을 기다리고 있어요"), plan, big));
    // 승인은 플랜 글 위에 둔다 — 글이 길어 그 아래에 두면 굴려 내려가야 보인다. 고칠 점과 줄 댓글은 플랜 읽기 창에서 적는다.
    if (a.plan && snap?.control) {
      const approve = detailButton(t("승인하고 시작"), () => this.deps.act({ type: "approve-plan", agent: now() }), {
        cls: "btn primary",
        icon: "check",
        title: t("플랜 카드의 Approve and start 를 누릅니다 (1)"),
      });
      card.append(h("div", { class: "plan-approve" }, approve, h("span", { class: "hint" }, t("고칠 점은 플랜 읽기에서 적습니다."))));
    }
    // 질문 카드가 무엇을 묻는지 알면 여기서 골라 답한다. 로그에서 읽은 요청(pending)은 같은 질문이라 겹쳐 그리지 않는다.
    if (a.ask) card.append(this.askFormFor(a, a.ask));
    else if (a.pending) card.append(this.pendingBlock(a.pending));
    const how = !snap?.control
      ? t("보기 전용이라 여기서는 답할 수 없습니다. herdr 에서 열어 답해 주세요.")
      : a.ask
        ? a.vendor === "agy"
          ? t("고른 답은 터미널의 질문 창에 그대로 전해집니다.")
          : t("고른 답은 터미널의 질문 카드에 그대로 전해집니다.")
        : staged
          ? t("대화상자에 적힌 번호·키를 아래 버튼으로 누르거나, 가운데 화면을 눌러 직접 입력하세요.")
          : t("대화상자에 적힌 번호·키를 아래 버튼으로 누르거나, 전체 화면에서 직접 입력하세요.");
    if (!staged && !a.ask) card.append(this.deps.previewEl);
    card.append(h("p", { class: "hint" }, how));
    this.asked = { sig, pending, el: card };
    return card;
  }

  /** 질문 카드의 양식. 같은 카드면 지어 둔 것을 그대로 쓴다. */
  private askFormFor(a: AgentView, ask: NonNullable<AgentView["ask"]>): HTMLElement {
    const paneId = a.paneId!;
    const key = `${paneId}:${ask.card}`;
    const can = Boolean(this.deps.getSnapshot()?.control);
    const formKey = `${key}:${can}`;
    if (this.formed?.key === formKey) return this.formed.el;
    this.ensureLoaded();
    let draft = this.drafts.get(key);
    if (!draft) {
      const saved = this.meta.get(key);
      if (saved) {
        const restored = restoreAskDraft(ask.questions, saved);
        if (restored) {
          draft = restored.draft;
          this.drafts.set(key, draft);
          if (restored.sanitized) {
            this.meta.set(key, {
              picks: draft.picks.map((p) => [...p]),
              text: [...draft.text],
              at: saved.at,
            });
            this.flush(true);
          }
        } else {
          // 질문 개수 불일치·손상·유효하지 않은 선택지만 남은 저장 항목은 무시하고 정리한다.
          this.meta.delete(key);
          this.flush(true);
        }
      }
      if (!draft) this.drafts.set(key, (draft = emptyDraft(ask.questions)));
    }
    const el = askForm(
      ask.questions,
      draft,
      can,
      async (answers) => {
        try {
          const { said } = await post<{ said?: string }>("/api/ask/answer", { paneId, card: ask.card, answers });
          this.drafts.delete(key);
          this.meta.delete(key);
          this.flush(true);
          this.deps.toast(t("답을 보냈습니다"), said ?? a.title, "var(--accent)");
        } catch (e) {
          // 초안은 지우지 않는다 — 카드가 아직 떠 있으면 고쳐 다시 보내고, 내려갔으면 스냅샷이 양식을 걷는다.
          this.deps.toast(t("답을 보내지 못했습니다"), (e as Error).message, "var(--blocked)");
        }
      },
      () => this.scheduleSave(key),
    );
    unobserveCompose(this.formed?.el);
    this.formed = { key: formKey, el };
    return el;
  }

  private pendingBlock(p: PendingRequest): HTMLElement {
    const box = h("div", { class: "pending" }, h("b", {}, p.tool));
    if (p.questions?.length) {
      for (const q of p.questions) {
        const list = h("ol", {});
        for (const o of q.options) list.append(h("li", {}, h("b", {}, o.label), o.description ? ` — ${o.description}` : ""));
        box.append(h("p", {}, q.question), list);
      }
    } else if (p.detail) box.append(h("pre", {}, p.detail));
    return box;
  }
}
