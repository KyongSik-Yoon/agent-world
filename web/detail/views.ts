// 상태 창의 에이전트 카드·스펙·액션 구획과 셸 pane·집(스페이스) 뷰 및 섹션별 DOM 캐시.
import { type AgentView, LIVE_MODEL_KINDS, type PaneView, type WorkspaceView, type WorldSnapshot } from "../../shared/types.ts";
import { post } from "../api.ts";
import { brandFor, brandTile, shortModelLabel, tileLook } from "../brands.ts";
import { type Child, STATUS_VAR, h, icon, selectBox } from "../dom.ts";
import { STATUS_LABEL, ago, bubbleParts, effortLevel, inRepo, shortPath, statusAge, tokens } from "../format.ts";
import { t } from "../i18n.ts";
import { type Action, type Fact, detailButton, detailTool, factCard, touchFirst, workspaceKey } from "./types.ts";

export interface DetailViewsDeps {
  getSnapshot(): WorldSnapshot | undefined;
  latestAgent(fallback: AgentView): AgentView;
  isStaged(): boolean;
  canReopenStage(): boolean;
  stageButton(): HTMLElement | null;
  previewEl: HTMLElement;
  setHead(key: string, makeTile: () => Element, title: string, sub: string): Element;
  setStageTitles(title: string, sub: string): void;
  setBody(...children: Child[]): void;
  rerender(): void;
  copy(text: string, what: string): void;
  act(action: Action): void;
  toast(title: string, text: string, color: string): void;
}

export class DetailViews {
  /** 지어 둔 프로젝트 소속/편입 줄(projectBarEl). 프로젝트가 없거나 변화 없으면 DOM 을 건드리지 않는다. */
  projectCache: { sig: string; el: HTMLElement | null } | undefined;
  /** 바뀌지 않은 에이전트 구획을 스냅샷마다 새로 짓지 않기 위한 캐시. */
  private statusCache: { sig: string; el: HTMLElement; age: HTMLElement } | undefined;
  private nowCache: { sig: string; el: HTMLElement } | undefined;
  private factsCache: { sig: string; el: HTMLElement | null } | undefined;
  private actionsCache: { sig: string; el: HTMLElement } | undefined;
  private reviewCache: { sig: string; el: HTMLElement; sub: HTMLElement; note: string } | undefined;
  private artifactCache: { sig: string; el: HTMLElement; sub: HTMLElement; note: string } | undefined;
  private docCache: { sig: string; el: HTMLElement; sub: HTMLElement; note: string } | undefined;
  private shellCache: { sig: string; parts: Child[] } | undefined;
  private houseCache: { sig: string; parts: Child[]; ages: Array<{ el: HTMLElement; agentId: string }> } | undefined;
  /** 집 보기에서 15초마다 경과 시간 문구만 제자리 갱신할 목록. */
  houseAges: Array<{ el: HTMLElement; agentId: string }> = [];
  /** 멈추기를 보내고 답을 기다리는 pane — 두 번 누른 것은 한 번만 보내고, 그동안 단추를 잠가 둔다. */
  private readonly stopping = new Set<string>();

  constructor(private readonly deps: DetailViewsDeps) {}

  isStopping(paneId: string | undefined): boolean {
    return Boolean(paneId && this.stopping.has(paneId));
  }

  resetCaches(): void {
    this.projectCache =
      this.statusCache =
      this.nowCache =
      this.factsCache =
      this.actionsCache =
      this.reviewCache =
      this.artifactCache =
      this.docCache =
      this.shellCache =
      this.houseCache =
        undefined;
  }

  clearProjectCache(): void {
    this.projectCache = undefined;
  }

  /** 15초마다 경과 시간 문구("3분 전")만 제자리에서 갱신한다 — 본문 전체를 다시 짓고 리플로우하지 않게. */
  refreshAges(snapshot: WorldSnapshot, selectedId: string): void {
    const agent = snapshot.agents.find((a) => a.id === selectedId);
    if (agent) {
      if (this.statusCache) {
        const next = statusAge(agent);
        if (this.statusCache.age.textContent !== next) this.statusCache.age.textContent = next;
      }
      if (this.reviewCache && agent.review) {
        const next = this.aged(agent.review, this.reviewCache.note);
        if (this.reviewCache.sub.textContent !== next) this.reviewCache.sub.textContent = next;
      }
      if (this.artifactCache && agent.artifact) {
        const next = this.aged(agent.artifact, this.artifactCache.note);
        if (this.artifactCache.sub.textContent !== next) this.artifactCache.sub.textContent = next;
      }
      if (this.docCache && agent.doc) {
        const next = this.aged(agent.doc, this.docCache.note);
        if (this.docCache.sub.textContent !== next) this.docCache.sub.textContent = next;
      }
      return;
    }
    if (this.houseAges.length > 0) {
      const byId = new Map(snapshot.agents.map((a) => [a.id, a]));
      for (const item of this.houseAges) {
        const a = byId.get(item.agentId);
        if (!a) continue;
        const next = `${a.seen ? t("확인함") : STATUS_LABEL[a.status]} · ${statusAge(a)}`;
        if (item.el.textContent !== next) item.el.textContent = next;
      }
    }
  }

  statusLineEl(a: AgentView): HTMLElement {
    const snap = this.deps.getSnapshot();
    const stopping = Boolean(a.paneId && this.stopping.has(a.paneId));
    const sig = `${a.id}|${a.status}|${a.seen ? 1 : 0}|${a.statusSource}|${a.paneId ?? ""}|${snap?.control ? 1 : 0}|${stopping ? 1 : 0}`;
    const ageText = statusAge(a);
    if (this.statusCache?.sig === sig) {
      if (this.statusCache.age.textContent !== ageText) this.statusCache.age.textContent = ageText;
      return this.statusCache.el;
    }
    const source =
      a.statusSource === "herdr"
        ? t("herdr 가 알려준 상태")
        : a.statusSource === "card"
          ? t("질문 카드가 답을 기다리는 중")
          : a.statusSource === "dialog"
            ? t("터미널의 확인 창이 답을 기다리는 중")
            : a.statusSource === "prompt"
              ? t("보낸 첫 지시를 시작하는 중")
              : t("로그 시각으로 추정한 상태");
    const badge = h("span", { class: "badge", title: source }, a.seen ? t("확인함") : STATUS_LABEL[a.status]);
    badge.style.setProperty("--c", STATUS_VAR[a.status]);
    const age = h("span", { class: "age" }, ageText);
    // 상태의 출처는 herdr 가 알려 준 평소의 경우에는 적지 않는다 — 다른 데서 짐작한 때에만 눈여겨볼 값이다.
    const statusLine = h("div", { class: "status-line" }, badge, age, a.statusSource === "herdr" ? null : h("span", { class: "src" }, source));
    if (a.seen && a.paneId) {
      const paneId = a.paneId;
      const undo = detailButton(t("되돌리기"), () => this.deps.act({ type: "seen", paneId, undo: true }), { cls: "link" });
      statusLine.append(undo);
    }
    if (a.status === "working" && a.paneId && snap?.control) statusLine.append(this.stopButton(a, a.paneId));
    this.statusCache = { sig, el: statusLine, age };
    return statusLine;
  }

  projectBarEl(a: AgentView): HTMLElement | null {
    const snap = this.deps.getSnapshot();
    const projects = snap?.projects;
    if (!projects || projects.length === 0) {
      this.projectCache = undefined;
      return null;
    }
    const control = Boolean(snap?.control && snap?.herdr && a.paneId);
    const belongs: Array<{ id: string; name: string; coord: boolean; role?: string }> = [];
    const avail: Array<{ id: string; name: string }> = [];
    for (let i = 0; i < projects.length; i += 1) {
      const p = projects[i]!;
      if (p.coordinatorPaneId === a.id) {
        belongs.push({ id: p.id, name: p.name, coord: true });
      } else {
        const m = p.members.find((x) => x.paneId === a.id);
        if (m) belongs.push({ id: p.id, name: p.name, coord: false, role: m.role });
        else avail.push({ id: p.id, name: p.name });
      }
    }
    if (belongs.length === 0 && !control) {
      this.projectCache = undefined;
      return null;
    }
    const sig = `${a.id}|${control ? 1 : 0}|${belongs.map((b) => `${b.id}:${b.name}:${b.coord ? 1 : 0}:${b.role ?? ""}`).join(",")}|${avail.map((p) => `${p.id}:${p.name}`).join(",")}`;
    if (this.projectCache?.sig === sig) return this.projectCache.el;

    const wrap = h("div", { class: "d-proj" });
    for (const b of belongs) {
      const tag = b.coord ? t("반장") : b.role || t("주민");
      const btn = h(
        "button",
        { class: `d-proj-chip ${b.coord ? "coord" : ""}`, type: "button", title: t("{name} 마을 열기", { name: b.name }) },
        icon("compass"),
        h("b", {}, b.name),
        h("span", {}, tag),
      );
      btn.addEventListener("click", () => this.deps.act({ type: "open-project", projectId: b.id }));
      wrap.append(btn);
    }
    if (control && avail.length > 0 && a.paneId) {
      const paneId = a.paneId;
      if (avail.length === 1) {
        const target = avail[0]!;
        const addBtn = h("button", { class: "d-proj-add", type: "button" }, icon("plus"), h("span", {}, t("{name} 마을에 합류", { name: target.name })));
        addBtn.addEventListener("click", () => {
          addBtn.disabled = true;
          setTimeout(() => {
            addBtn.disabled = false;
          }, 1500);
          this.deps.act({ type: "attach-project", projectId: target.id, paneIds: [paneId] });
        });
        wrap.append(addBtn);
      } else {
        const sel = selectBox(
          { class: "d-proj-sel", "aria-label": t("마을에 합류") },
          h("option", { value: "" }, t("마을에 합류…")),
          ...avail.map((p) => h("option", { value: p.id }, p.name)),
        );
        sel.addEventListener("change", () => {
          const pid = sel.value;
          sel.value = "";
          if (pid) this.deps.act({ type: "attach-project", projectId: pid, paneIds: [paneId] });
        });
        wrap.append(sel);
      }
    }
    this.projectCache = { sig, el: wrap };
    return wrap;
  }

  nowEl(a: AgentView): HTMLElement | null {
    const now = a.status === "working" ? bubbleParts(a) : null;
    if (!now) {
      this.nowCache = undefined;
      return null;
    }
    const sig = `${now.icon ?? ""}\n${now.text}`;
    if (this.nowCache?.sig === sig) return this.nowCache.el;
    // 지금 하는 일은 한 줄로 자른다 — 글 길이를 따라 높이가 바뀌면 갱신마다 그 아래가 위아래로 들썩인다. 다 보려면
    // 활동 로그의 맨 윗줄을 눌러 펼친다.
    const el = h("div", { class: "now line", title: now.text }, ...(now.icon ? [icon(now.icon)] : []), now.text);
    this.nowCache = { sig, el };
    return el;
  }

  /**
   * 이 세션의 마지막 리뷰 보고 — 터미널 옆 패널 대신 따로 띄워 읽고, 고칠 항목을 골라 보낸다. 되묻기("한글로 요약")를 해도
   * 남는다. 월드에서 고칠 항목을 보냈으면 답한 것이라 눈에 덜 띄게 접고, 다시 열어 볼 수만 있게 둔다.
   */
  reviewCard(a: AgentView): HTMLElement {
    const snap = this.deps.getSnapshot();
    const sent = a.reviewSent === true;
    const note = sent ? t("고칠 항목을 보냈어요. 다음 리뷰가 오면 바뀝니다.") : snap?.control ? t("남은 결함을 읽고 고칠 것을 골라 보냅니다.") : t("남은 결함과 고친 것을 읽습니다.");
    const sig = `${a.id}|${sent ? 1 : 0}|${a.paneId ?? ""}|${snap?.control ? 1 : 0}`;
    const subText = this.aged(a.review, note);
    if (this.reviewCache?.sig === sig) {
      if (this.reviewCache.sub.textContent !== subText) this.reviewCache.sub.textContent = subText;
      this.reviewCache.note = note;
      return this.reviewCache.el;
    }
    const read = detailButton(sent ? t("리뷰 다시 보기") : t("리뷰 읽기"), () => this.deps.act({ type: "review", agent: this.deps.latestAgent(a) }), {
      cls: "btn",
      icon: "search",
      title: t("리뷰 보고를 열어 고칠 항목을 고릅니다 (R)"),
    });
    const sub = h("span", {}, subText);
    const el = h("section", { class: sent ? "review-card sent" : "review-card" }, h("div", { class: "rv-card-text" }, h("b", {}, sent ? t("리뷰 보고") : t("리뷰 보고가 있어요")), sub), this.cardButtons(read, a, "review"));
    this.reviewCache = { sig, el, sub, note };
    return el;
  }

  /**
   * AGY 가 남긴 글. 터미널에는 "/artifact to review" 한 줄뿐이라 따로 띄워 읽는다. 승인을 바란 글(구현 계획·제안서)이면 그
   * 창에서 승인하거나 고칠 점을 지시로 보내고, 보고서면 읽기만 한다. 답한 뒤(보고서는 다음 지시가 간 뒤)에도 다음 글이 올
   * 때까지 다시 읽을 수 있게 두고, 눈에 덜 띄게 접는다.
   */
  artifactCard(a: AgentView): HTMLElement {
    const snap = this.deps.getSnapshot();
    const done = a.artifactAnswered === true;
    const report = a.artifactReport === true;
    const note = done
      ? report
        ? t("다음 글이 오면 바뀝니다.")
        : t("답을 보냈어요. 다음 글이 오면 바뀝니다.")
      : !report && snap?.control && a.paneId
        ? t("읽고 승인하거나 고칠 점을 보냅니다.")
        : t("에이전트가 남긴 글을 읽습니다.");
    const sig = `${a.id}|${done ? 1 : 0}|${report ? 1 : 0}|${a.paneId ?? ""}|${snap?.control ? 1 : 0}`;
    const subText = this.aged(a.artifact, note);
    if (this.artifactCache?.sig === sig) {
      if (this.artifactCache.sub.textContent !== subText) this.artifactCache.sub.textContent = subText;
      this.artifactCache.note = note;
      return this.artifactCache.el;
    }
    const read = detailButton(done ? t("다시 읽기") : t("읽기"), () => this.deps.act({ type: "artifact", agent: this.deps.latestAgent(a) }), { cls: "btn", icon: "file" });
    const title = done ? t("아티팩트") : report ? t("읽을 아티팩트가 있어요") : t("승인을 기다리는 아티팩트가 있어요");
    const sub = h("span", {}, subText);
    const el = h("section", { class: done ? "review-card sent" : "review-card" }, h("div", { class: "rv-card-text" }, h("b", {}, title), sub), this.cardButtons(read, a, "artifact"));
    this.artifactCache = { sig, el, sub, note };
    return el;
  }

  /**
   * desk-look 이 터미널 옆 패널에 띄운 문서. 그 패널은 터미널 안의 그림이라 따로 띄워 읽는다. 답을 바라는 글이 아니고 다음
   * 문서가 올 때까지 남으므로 눈에 덜 띄게 둔다.
   */
  docCard(a: AgentView): HTMLElement {
    const snap = this.deps.getSnapshot();
    const note = a.vendor === "claude" ? t("desk-look 미리보기에 뜬 문서") : t("세션에서 작성한 문서");
    const sig = `${a.id}|${a.vendor}|${a.docName ?? ""}|${a.paneId ?? ""}|${snap?.control ? 1 : 0}`;
    const subText = this.aged(a.doc, note);
    if (this.docCache?.sig === sig) {
      if (this.docCache.sub.textContent !== subText) this.docCache.sub.textContent = subText;
      this.docCache.note = note;
      return this.docCache.el;
    }
    const read = detailButton(t("읽기"), () => this.deps.act({ type: "doc", agent: this.deps.latestAgent(a) }), { cls: "btn", icon: "file", title: t("에이전트가 쓴 문서를 읽습니다 (M)") });
    const sub = h("span", {}, subText);
    const el = h("section", { class: "review-card sent" }, h("div", { class: "rv-card-text" }, h("b", { class: "rv-file", title: a.docName ?? "" }, a.docName ?? t("문서")), sub), this.cardButtons(read, a, "doc"));
    this.docCache = { sig, el, sub, note };
    return el;
  }

  /** 카드의 안내 글 앞에 그 보고·문서가 언제 것인지 붙인다 — 다음 것이 올 때까지 남는 카드라, 지난 일의 것인지 알아보게. */
  private aged(at: number | undefined, note: string): string {
    return at ? `${ago(at)} · ${note}` : note;
  }

  /**
   * 카드를 닫는 단추. 카드는 다음 보고·문서가 올 때까지 남는데, 한 세션을 여러 일에 이어 쓰면 지난 일의 카드가 계속 떠 있다.
   * 닫은 것은 월드 서버가 기억해 다른 기기에서도 사라지고, 새 보고·문서가 오면 다시 뜬다. 보기 전용이면 두지 않는다.
   */
  private cardButtons(read: HTMLElement, a: AgentView, card: "review" | "doc" | "artifact"): HTMLElement {
    // 한 묶음으로 둔다 — 좁은 화면에서 줄이 넘어갈 때 닫기 단추만 혼자 아랫줄로 떨어지지 않게.
    const row = h("div", { class: "rv-card-btns" }, read);
    if (!a.paneId || !this.deps.getSnapshot()?.control) return row;
    const label = card === "review" ? t("리뷰 보고 카드 닫기") : card === "doc" ? t("문서 카드 닫기") : t("아티팩트 카드 닫기");
    const btn = h("button", { class: "btn icon rv-close", type: "button", title: label, "aria-label": label }, icon("close"));
    btn.addEventListener("click", () => this.deps.act({ type: "close-card", agent: this.deps.latestAgent(a), card }));
    row.append(btn);
    return row;
  }

  /** 이 에이전트에 대해 아는 것을 세 덩어리로 모은다: 모델과 effort, 컨텍스트 게이지, 그 밖의 작은 꼬리표들.
   *  이름–값 표로 한 줄씩 세우면 휴대폰에서 창 높이의 절반을 먹어 마지막 지시·응답이 화면 밖으로 밀려난다.
   *  모르는 값은 자리를 만들지 않고, 로그가 없어 비는 까닭은 같은 카드 끝에 적는다. */
  facts(a: AgentView): HTMLElement | null {
    const snap = this.deps.getSnapshot();
    const busy = a.status === "working" || a.status === "blocked";
    const sig = `${a.id}\0${a.vendor}\0${a.model ?? ""}\0${a.effort ?? ""}\0${a.twin ? 1 : 0}\0${a.orchestrator ? 1 : 0}\0${a.orchestratorCalls?.planner ?? ""}\0${a.orchestratorCalls?.executor ?? ""}\0${a.paneId ?? ""}\0${snap?.control ? 1 : 0}\0${busy ? 1 : 0}\0${a.contextTokens ?? ""}\0${a.contextWindow ?? ""}\0${a.permissionMode ?? ""}\0${a.subagents}\0${a.branch ?? ""}\0${a.cwd}\0${a.harnessVersion ?? ""}\0${a.title}\0${a.tabLabel ?? ""}\0${a.paneLabel ?? ""}\0${a.hasLog ? 1 : 0}\0${a.sessionId ?? ""}\0${a.readable ? 1 : 0}`;
    if (this.factsCache?.sig === sig) return this.factsCache.el;
    const card = h("div", { class: "spec" });
    const top: Child[] = [];
    if (a.model) {
      const label = shortModelLabel(a.vendor, a.model);
      top.push(h("b", label !== a.model ? { class: "model", title: a.model } : { class: "model" }, label));
    }
    if (a.orchestrator && !(a.model ?? "").toLowerCase().includes("orchestrator")) {
      top.push(h("span", { class: "orch-badge", title: t("Orchestrator 모드") }, "Orchestrator"));
    }
    if (a.effort) {
      const level = effortLevel(a.effort);
      const pips = h("span", { class: "pips" });
      for (let i = 1; i <= 5; i += 1) pips.append(h("i", i <= level ? { class: "on" } : {}));
      top.push(h("span", { class: "effort", title: t("Effort") }, level > 0 ? pips : null, a.effort));
    }
    // 모델은 턴 사이에만 바꾼다. 그 세션에만 바꾸는 길이 없는 하네스는 띄울 때만 고른다.
    let change: HTMLButtonElement | null = null;
    if (a.paneId && snap?.control && LIVE_MODEL_KINDS.includes(a.vendor)) {
      change = detailButton(t("바꾸기…"), () => this.deps.act({ type: "model", agent: this.deps.latestAgent(a) }), {
        cls: "link",
        disabled: busy,
        title: busy ? t("일하는 중이거나 답을 기다리는 동안에는 모델을 바꾸지 않습니다") : t("이 세션의 모델과 사고 수준을 바꿉니다 — 이 세션에만 적용됩니다"),
      });
      if (!a.model) top.unshift(h("span", { class: "k" }, t("모델")));
    }
    // Twin 모드(Antigravity 전용) — 상세 패널에서 바로 켜고 끌 수 있다.
    let twinBtn: HTMLButtonElement | null = null;
    if (a.vendor === "agy" && a.paneId && snap?.control) {
      const paneId = a.paneId;
      const on = a.twin === true;
      twinBtn = detailButton(on ? t("Twin 켜짐") : t("Twin"), () => this.deps.act({ type: "twin", paneId, twin: !on }), {
        cls: on ? "twin-toggle on" : "twin-toggle",
        title: on ? t("끄면 /twin 자동 접두사를 해제합니다") : t("켜면 보내는 지시 앞에 자동으로 /twin 을 붙입니다"),
      });
      twinBtn.setAttribute("aria-pressed", String(on));
    }
    if (top.length > 0 || change || twinBtn) card.append(h("div", { class: "spec-top" }, ...top, change || twinBtn ? h("span", { class: "spec-acts" }, twinBtn, change) : null));
    if (a.contextTokens) {
      const used = a.contextWindow ? Math.round((a.contextTokens / a.contextWindow) * 100) : 0;
      const text = a.contextWindow ? `${tokens(a.contextTokens)} / ${tokens(a.contextWindow)} · ${used}%` : t("{n} 토큰", { n: tokens(a.contextTokens) });
      let meter: HTMLElement | null = null;
      if (a.contextWindow) {
        const bar = h("i");
        bar.style.width = `${Math.min(100, (a.contextTokens / a.contextWindow) * 100).toFixed(1)}%`;
        meter = h("span", { class: "meter" }, bar);
      }
      card.append(h("div", { class: "spec-ctx" }, h("span", { class: "k" }, t("컨텍스트")), meter, h("span", { class: "v" }, text)));
    }

    const tags: Array<{ k: string; v: string; mono?: boolean }> = [];
    if (a.permissionMode) tags.push({ k: t("권한"), v: a.permissionMode });
    if (a.orchestratorCalls) {
      tags.push({
        k: t("호출"),
        v: `Planner ${a.orchestratorCalls.planner} · Executor ${a.orchestratorCalls.executor}`,
      });
    }
    if (a.subagents > 0) tags.push({ k: t("서브에이전트"), v: t("{n}개 실행 중", { n: a.subagents }) });
    if (a.branch) tags.push({ k: t("브랜치"), v: a.branch, mono: true });
    if (a.cwd) tags.push({ k: t("폴더"), v: shortPath(a.cwd), mono: true });
    if (a.harnessVersion) tags.push({ k: brandFor(a.vendor).name, v: a.harnessVersion, mono: true });
    if (a.paneId) {
      // 탭·pane 이름이 머리의 제목과 같으면(auto-title 이 셋을 같이 짓는다) 다시 적지 않는다.
      const same = (label?: string): boolean => !label || label === a.title || label.endsWith(` · ${a.title}`);
      const tab = same(a.tabLabel) ? undefined : a.tabLabel;
      const pane = same(a.paneLabel) || a.tabLabel?.endsWith(a.paneLabel!) ? undefined : a.paneLabel;
      tags.push({ k: t("Pane"), v: [a.paneId, tab, pane].filter(Boolean).join(" · "), mono: true });
    }
    if (tags.length > 0) {
      const list = h("div", { class: "spec-tags" });
      for (const tag of tags) list.append(h("span", { class: "spec-tag" }, h("span", { class: "k" }, tag.k), h("span", tag.mono ? { class: "v mono" } : { class: "v" }, tag.v)));
      card.append(list);
    }

    if (!a.hasLog) {
      const note = a.sessionId
        ? a.model
          ? t("이 세션의 로그 파일을 아직 찾지 못했습니다. 활동은 로그가 생기면 채워집니다.")
          : t("이 세션의 로그 파일을 아직 찾지 못했습니다. 모델과 활동은 로그가 생기면 채워집니다.")
        : a.readable
          ? a.model
            ? t("herdr 가 아직 이 에이전트의 세션 id 를 알려 주지 않았습니다. 알려 주면 활동이 채워집니다.")
            : t("herdr 가 아직 이 에이전트의 세션 id 를 알려 주지 않았습니다. 알려 주면 모델과 활동이 채워집니다.")
          : t("이 하네스의 로그는 아직 읽지 못합니다. herdr 가 알려 준 제목과 상태만 보여 줍니다.");
      card.append(h("div", { class: "fact-note" }, icon("info"), h("span", {}, note)));
    }
    const el = card.childElementCount > 0 ? card : null;
    this.factsCache = { sig, el };
    return el;
  }

  /** 할 일은 한 줄에: 앞의 큰 단추 하나와 뒤의 아이콘 단추들. 완료면 큰 단추는 "확인 완료"이고 herdr 로 옮겨 가기는
   *  아이콘으로 물러난다 — 큰 단추가 둘이면 휴대폰 폭에서 아이콘 묶음이 다음 줄로 밀려 줄이 하나 더 생긴다. "변경 읽기"도
   *  그래서 아이콘 묶음에 두고, 창이 넓을 때만 글을 붙인다. */
  actions(a: AgentView): HTMLElement {
    const snap = this.deps.getSnapshot();
    const control = snap?.control === true;
    const repo = snap !== undefined && inRepo(a, snap);
    const sig = `${a.id}|${a.status}|${a.paneId ?? ""}|${a.sessionId ?? ""}|${a.workspaceId}|${control ? 1 : 0}|${touchFirst.matches ? 1 : 0}|${repo ? 1 : 0}`;
    if (this.actionsCache?.sig === sig) return this.actionsCache.el;
    const row = h("div", { class: "actions" });
    const tools = h("div", { class: "tools" });
    const openTitle = !a.paneId ? t("herdr 밖에서 도는 세션이라 옮겨 갈 pane 이 없습니다.") : control ? t("herdr 화면을 이 pane 으로 옮깁니다 (Enter)") : t("보기 전용으로 띄운 서버라 herdr 화면을 옮기지 않습니다.");
    const openHerdr = (): void => this.deps.act({ type: "open-herdr", agent: this.deps.latestAgent(a) });
    const done = a.status === "done" && a.paneId && control;
    if (done) {
      const paneId = a.paneId!;
      row.append(detailButton(t("확인 완료"), () => this.deps.act({ type: "seen", paneId, undo: false }), { cls: "btn primary", icon: "check", title: t("읽었다고 표시하고 집으로 돌려보냅니다 (D)") }));
    }
    // 손가락 기기에서는 큰 단추로 두지 않는다. 그 기기는 대개 PC 앞이 아니어서 PC 의 herdr 화면을 옮길 일이 드문데, 누르면 PC 의
    // 터미널 창이 앞으로 튀어나오고 완료 표시가 풀린다 — 머리 바로 밑의 넓은 단추라 스크롤하다·알림을 닫다 잘못 눌리기 쉽다.
    if (done || touchFirst.matches) {
      const open = detailTool("open", t("herdr 에서 열기"), openHerdr);
      open.title = `${t("herdr 에서 열기")} — ${openTitle}`;
      open.disabled = !a.paneId || !control;
      tools.append(open);
    } else {
      row.append(detailButton(t("herdr 에서 열기"), openHerdr, { cls: "btn primary", icon: "open", disabled: !a.paneId || !control, title: openTitle }));
    }
    if (repo) {
      const diff = detailTool("diff", t("변경 읽기"), () => this.deps.act({ type: "diff", agent: this.deps.latestAgent(a) }));
      diff.title = `${t("변경 읽기")} — ${t("이 브랜치가 바꾼 코드와 MR 설명을 읽고, 줄에 댓글을 달아 묻습니다 (G)")}`;
      // 글은 창이 넓을 때만 보인다(style.css 의 .named).
      diff.classList.add("named");
      diff.append(h("span", {}, t("변경 읽기")));
      tools.prepend(diff);
    }
    if (a.sessionId) {
      const id = a.sessionId;
      tools.append(detailTool("copy", t("세션 ID 복사"), () => this.deps.copy(id, id)));
    }
    if (a.paneId && control) {
      const paneId = a.paneId;
      tools.append(
        detailTool("pencil", t("이 pane 의 이름을 바꿉니다"), () => this.deps.act({ type: "rename", kind: "pane", id: paneId, current: this.deps.latestAgent(a).paneLabel ?? "", what: t("pane 이름") })),
        detailTool("house", t("집 보기"), () => this.deps.act({ type: "select", id: workspaceKey(a.workspaceId), push: true })),
        detailTool("trash", t("이 pane 을 닫습니다 — 에이전트도 함께 꺼집니다"), () => this.deps.act({ type: "close", kind: "pane", id: paneId }), true),
      );
    }
    if (tools.childElementCount > 0) row.append(tools);
    const el = h("div", { class: "action-group" }, row);
    this.actionsCache = { sig, el };
    return el;
  }

  /**
   * 하던 일 멈추기. 키 단추의 Esc 와 같은 일이지만 일하는 중일 때만 보이고, 서버가 지금도 일하는지 보고 보낸다 — 질문이 떠 있을
   * 때의 Esc 는 그 질문을 거절한다. 멈춘 뒤의 완료는 서버가 확인한 것으로 적어, 주민이 "다 했어요" 하고 뛰어가지 않는다.
   */
  private stopButton(a: AgentView, paneId: string): HTMLButtonElement {
    const pending = this.stopping.has(paneId);
    return detailButton(
      pending ? t("멈추는 중…") : t("멈추기"),
      () => {
        if (this.stopping.has(paneId)) return;
        this.stopping.add(paneId);
        this.deps.rerender();
        void post("/api/stop", { paneId })
          .then(() => this.deps.toast(t("멈췄습니다"), a.title, "var(--accent)"))
          .catch((e: Error) => this.deps.toast(t("멈추지 못했습니다"), e.message, "var(--blocked)"))
          .finally(() => {
            this.stopping.delete(paneId);
            this.deps.rerender();
          });
      },
      { cls: "stop", icon: "stop", disabled: pending, title: t("하던 일을 멈춥니다 — 터미널에서 Esc 를 누른 것과 같습니다. Claude 는 백그라운드 에이전트도 멈춥니다.") },
    );
  }

  // ── 셸 pane ────────────────────────────────────────────────────────────────────────────────

  renderShell(p: PaneView): string {
    const snap = this.deps.getSnapshot()!;
    const ws = snap.workspaces.find((w) => w.id === p.workspaceId);
    const tab = snap.tabs.find((tb) => tb.id === p.tabId);
    const title = p.label || p.title || t("터미널");
    const where = ws ? ws.label : p.workspaceId;
    this.deps.setHead(`pane:${p.id}`, () => h("span", { class: "shell-tile big" }, ">_"), title, t("셸 · {where}", { where }));
    this.deps.setStageTitles(title, where);

    const staged = this.deps.isStaged();
    const sig = `${p.id}\0${p.workspaceId}\0${p.label ?? ""}\0${p.title ?? ""}\0${p.cols ?? 0}\0${p.rows ?? 0}\0${p.cwd ?? ""}\0${tab?.label ?? ""}\0${snap.control ? 1 : 0}\0${staged ? 1 : 0}\0${this.deps.canReopenStage() ? 1 : 0}`;
    if (this.shellCache?.sig === sig && (staged || this.shellCache.parts.some((n) => n instanceof Node && n.contains(this.deps.previewEl)))) {
      this.deps.setBody(...this.shellCache.parts);
      return p.id;
    }

    const rows: Fact[] = [
      { label: t("Pane"), value: tab?.label ? `${p.id} · ${tab.label}` : p.id, mono: true },
      { label: t("크기"), value: p.cols && p.rows ? `${p.cols} × ${p.rows}` : "—", mono: true },
    ];
    if (p.cwd) rows.push({ label: t("작업 폴더"), value: shortPath(p.cwd), mono: true });
    const dl = factCard(rows);
    const parts: Child[] = [dl];
    if (snap.control) {
      parts.push(
        h(
          "div",
          { class: "action-group" },
          h(
            "div",
            { class: "actions" },
            detailButton(t("여기서 에이전트 시작"), () => this.deps.act({ type: "new-agent", workspaceId: p.workspaceId, paneId: p.id }), { cls: "btn primary", icon: "play" }),
            detailButton(t("터미널 전체 화면"), () => this.deps.act({ type: "terminal", paneId: p.id }), { icon: "expand" }),
          ),
          h(
            "div",
            { class: "actions minor" },
            detailButton(t("이름"), () => this.deps.act({ type: "rename", kind: "pane", id: p.id, current: p.label ?? "", what: t("pane 이름") }), { icon: "pencil" }),
            detailButton(t("옆으로 나누기"), () => this.deps.act({ type: "split", paneId: p.id, direction: "right" }), { icon: "splitRight" }),
            detailButton(t("아래로 나누기"), () => this.deps.act({ type: "split", paneId: p.id, direction: "down" }), { icon: "splitDown" }),
            detailButton(t("닫기"), () => this.deps.act({ type: "close", kind: "pane", id: p.id }), { cls: "btn danger", icon: "close" }),
          ),
        ),
      );
    }
    if (!staged) parts.push(h("section", {}, h("h3", {}, t("터미널 화면"), this.deps.stageButton()), this.deps.previewEl));
    this.shellCache = { sig, parts };
    this.deps.setBody(...parts);
    return p.id;
  }

  // ── 집(스페이스) ───────────────────────────────────────────────────────────────────────────

  renderHouse(ws: WorkspaceView): void {
    const snap = this.deps.getSnapshot()!;
    const agents = snap.agents.filter((a) => a.workspaceId === ws.id);
    const panes = snap.panes.filter((p) => p.workspaceId === ws.id);
    const sub = ws.managed ? `${t("스페이스 {n}", { n: ws.number })}${ws.repo ? ` · ${ws.repo}` : ""}${ws.worktree?.linked ? ` · ${t("워크트리")}` : ""}` : t("herdr 밖의 세션들");
    this.deps.setHead(`house:${ws.id}`, () => h("span", { class: "house-tile" }, icon("house")), ws.label, sub);

    // 같은 저장소의 본채·별채 — 섬에서 한 집터에 모여 있는 집들.
    const repoKey = ws.worktree?.repoKey;
    const kin = repoKey ? snap.workspaces.filter((w) => w.id !== ws.id && w.worktree?.repoKey === repoKey) : [];
    const wsTabs = ws.managed ? snap.tabs.filter((tb) => tb.workspaceId === ws.id) : [];
    const agentById = new Map(agents.map((a) => [a.id, a]));
    const agentSig = (a: AgentView): string => `${a.id}\x02${tileLook(a)}\x02${a.status}\x02${a.seen ? 1 : 0}\x02${a.title}`;
    const sigParts: string[] = [
      ws.id,
      ws.label,
      ws.managed ? "1" : "0",
      String(ws.number),
      ws.repo ?? "",
      ws.topic ?? "",
      ws.inRepo ? "1" : "0",
      ws.worktree?.linked ? "1" : "0",
      ws.worktree?.path ?? "",
      repoKey ?? "",
      snap.control ? "1" : "0",
      ...(snap.projects?.map((p) => `pr:${p.id}\x02${p.name}\x02${p.coordinatorPaneId ?? ""}\x02${p.members.map((m) => m.paneId).join(",")}`) ?? []),
    ];
    for (const w of kin) {
      sigParts.push(`k:${w.id}\x02${w.number}\x02${w.label}\x02${w.worktree?.linked ? 1 : 0}\x02${w.worktree?.path ?? ""}`);
    }
    if (ws.managed) {
      for (const tb of wsTabs) {
        sigParts.push(`t:${tb.id}\x02${tb.label}`);
        for (const p of panes) {
          if (p.tabId !== tb.id) continue;
          const a = p.agentId ? agentById.get(p.agentId) : undefined;
          sigParts.push(a ? `a:${agentSig(a)}` : `p:${p.id}\x02${p.label ?? ""}\x02${p.title ?? ""}\x02${p.cwd ?? ""}`);
        }
      }
    } else {
      for (const a of agents) sigParts.push(`a:${agentSig(a)}`);
    }
    const sig = sigParts.join("\0");
    if (this.houseCache?.sig === sig) {
      this.houseAges = this.houseCache.ages;
      for (const item of this.houseAges) {
        const a = agentById.get(item.agentId);
        if (!a) continue;
        const next = `${ws.managed && a.seen ? t("확인함") : STATUS_LABEL[a.status]} · ${statusAge(a)}`;
        if (item.el.textContent !== next) item.el.textContent = next;
      }
      this.deps.setBody(...this.houseCache.parts);
      return;
    }

    const parts: Child[] = [];
    if (ws.topic) parts.push(h("div", { class: "now" }, ws.topic));
    if (ws.worktree?.path) {
      parts.push(factCard([{ label: t("체크아웃"), value: shortPath(ws.worktree.path), mono: true }]));
    }
    if (ws.managed && snap.control) {
      const housePaneIds = agents.map((a) => a.paneId).filter((id): id is string => Boolean(id));
      const projectList = snap.projects ?? [];
      const houseProjEl =
        projectList.length > 0 && housePaneIds.length > 0
          ? (() => {
              if (projectList.length === 1) {
                const p = projectList[0]!;
                const unattached = housePaneIds.filter((id) => id !== p.coordinatorPaneId && !p.members.some((m) => m.paneId === id));
                if (unattached.length === 0) return null;
                return detailButton(
                  t("{name}에 한꺼번에 합류 ({n})", { name: p.name, n: unattached.length }),
                  () => this.deps.act({ type: "attach-project", projectId: p.id, paneIds: unattached }),
                  { icon: "compass", title: t("이 집의 실행 중인 주민들을 마을에 한꺼번에 합류시킵니다") },
                );
              }
              const sel = selectBox(
                { class: "d-proj-sel", "aria-label": t("이 집 주민 마을에 합류") },
                h("option", { value: "" }, t("마을에 한꺼번에 합류…")),
              );
              let anyOption = false;
              for (const p of projectList) {
                const unattached = housePaneIds.filter((id) => id !== p.coordinatorPaneId && !p.members.some((m) => m.paneId === id));
                if (unattached.length === 0) continue;
                anyOption = true;
                sel.append(h("option", { value: p.id }, t("{name} ({n}명)", { name: p.name, n: unattached.length })));
              }
              if (!anyOption) return null;
              sel.addEventListener("change", () => {
                const pid = sel.value;
                sel.value = "";
                if (!pid) return;
                const p = this.deps.getSnapshot()?.projects?.find((x) => x.id === pid);
                if (!p) return;
                const targets = housePaneIds.filter((id) => id !== p.coordinatorPaneId && !p.members.some((m) => m.paneId === id));
                if (targets.length > 0) this.deps.act({ type: "attach-project", projectId: pid, paneIds: targets });
              });
              return sel;
            })()
          : null;
      parts.push(
        h(
          "div",
          { class: "action-group" },
          h(
            "div",
            { class: "actions" },
            detailButton(t("새 주민"), () => this.deps.act({ type: "new-agent", workspaceId: ws.id }), { cls: "btn primary", icon: "plus", title: t("이 집에 에이전트를 하나 더 들입니다") }),
            detailButton(t("새 탭"), () => this.deps.act({ type: "new-tab", workspaceId: ws.id }), { icon: "plus", title: t("셸만 있는 새 탭을 엽니다") }),
            ...(ws.worktree?.repoKey || ws.inRepo
              ? [
                  detailButton(
                    t("워크트리 추가"),
                    () => this.deps.act({ type: "new-worktree", workspace: this.deps.getSnapshot()?.workspaces.find((w) => w.id === ws.id) ?? ws }),
                    { icon: "plus", title: t("이 저장소에 새 브랜치를 따로 체크아웃해 별채로 짓습니다") },
                  ),
                ]
              : []),
            houseProjEl,
          ),
          h(
            "div",
            { class: "actions minor" },
            detailButton(t("이름"), () => this.deps.act({ type: "rename", kind: "workspace", id: ws.id, current: ws.label, what: t("집 이름") }), { icon: "pencil" }),
            detailButton(t("철거"), () => this.deps.act({ type: "close", kind: "workspace", id: ws.id }), { cls: "btn danger", icon: "trash", title: t("이 스페이스를 닫습니다") }),
          ),
        ),
      );
    }

    const ages: Array<{ el: HTMLElement; agentId: string }> = [];
    const row = (tile: Node, title: string, sub2: string, id: string, status?: AgentView["status"], trackAgeId?: string): HTMLElement => {
      const subEl = h("span", { class: "sub" }, sub2);
      if (trackAgeId) ages.push({ el: subEl, agentId: trackAgeId });
      const el = h("button", { class: "prow", type: "button" }, tile, h("span", { class: "title" }, title), subEl);
      if (status) el.dataset.status = status;
      el.addEventListener("click", () => this.deps.act({ type: "select", id, push: true }));
      return el;
    };
    if (kin.length > 0) {
      const section = h("section", {}, h("h3", {}, t("같은 저장소")));
      for (const w of kin) {
        const sub2 = w.worktree?.linked ? `${t("워크트리")}${w.worktree.path ? ` · ${shortPath(w.worktree.path)}` : ""}` : t("본체");
        section.append(row(h("span", { class: "house-tile" }, icon("house")), `${w.number} · ${w.label}`, sub2, workspaceKey(w.id)));
      }
      parts.push(section);
    }
    if (ws.managed) {
      for (const [i, tab] of wsTabs.entries()) {
        // herdr 의 tab.number 는 만든 순번이라 닫힌 탭만큼 건너뛴다(두 번째 탭이 3). herdr 화면의 번호는 목록 순서이고,
        // 이름을 짓지 않은 탭의 label 은 herdr 가 "<순서> · <제목>" 으로 채운다. 그 앞머리를 떼어 번호가 두 번 찍히지 않게 한다.
        const n = i + 1;
        const prefix = `${n} · `;
        const label = tab.label.startsWith(prefix) ? tab.label.slice(prefix.length) : tab.label;
        const text = `${t("탭 {n}", { n })}${label ? ` · ${label}` : ""}`;
        const head = h("h3", {}, h("span", { class: "label", title: text }, text));
        if (snap.control) {
          head.append(
            detailButton(t("이름"), () => this.deps.act({ type: "rename", kind: "tab", id: tab.id, current: label, what: t("탭 이름") }), { cls: "" }),
            detailButton(t("닫기"), () => this.deps.act({ type: "close", kind: "tab", id: tab.id }), { cls: "" }),
          );
        }
        const section = h("section", { class: "tab" }, head);
        for (const p of panes.filter((x) => x.tabId === tab.id)) {
          const a = p.agentId ? agentById.get(p.agentId) : undefined;
          if (a) section.append(row(brandTile(a.vendor, 26, a.status === "working", a), a.title, `${a.seen ? t("확인함") : STATUS_LABEL[a.status]} · ${statusAge(a)}`, a.id, a.status, a.id));
          else section.append(row(h("span", { class: "shell-tile" }, ">_"), p.label || p.title || t("터미널"), t("셸 · {where}", { where: shortPath(p.cwd) }), p.id));
        }
        parts.push(section);
      }
    } else {
      const section = h("section", {}, h("h3", {}, t("세션")));
      for (const a of agents) section.append(row(brandTile(a.vendor, 26, a.status === "working", a), a.title, `${STATUS_LABEL[a.status]} · ${statusAge(a)}`, a.id, a.status, a.id));
      parts.push(section);
    }
    this.houseAges = ages;
    this.houseCache = { sig, parts, ages };
    this.deps.setBody(...parts);
  }
}
