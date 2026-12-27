// 보낸 지시의 로그 기반 수신 확인 추적 — paneId 별 맵으로 격리해 주민 전환 시 타 주민 입력칸을 오염시키지 않는다.
import type { AgentView, WorldSnapshot } from "../../shared/types.ts";
import { buzzConfirm } from "../haptic.ts";
import { t } from "../i18n.ts";

/** 보낸 지시 하나와, 받았는지 견줄 보내기 전의 모습. */
export interface Sent {
  text: string;
  at: number;
  before?: string;
  beforeCommand?: string;
  beforeStatus?: string;
  /** 받은 흔적이 없다고 이미 알렸다 — 다른 주민을 보는 동안의 알림은 한 번만 띄운다. */
  warned?: boolean;
}

/** 보고 있지 않은 주민에게 보낸 지시를 이만큼까지만 살핀다. */
const SENT_KEEP_MS = 10 * 60_000;

function norm(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export interface DeliveryTrackerDeps {
  getDockedPaneId(): string | undefined;
  setNote(text: string, tone: "" | "err" | "wait"): void;
  toast(title: string, text: string, color: string, onClick?: () => void): void;
  selectAgent(id: string): void;
}

export class DeliveryTracker {
  /** 보냈지만 아직 받은 흔적을 못 본 지시(paneId 별). 다른 주민을 보는 동안에도 이어서 살피고, 받았으면 지운다. */
  readonly sent = new Map<string, Sent>();

  constructor(private readonly deps: DeliveryTrackerDeps) {}

  /** 새로 보낸 지시를 등록한다. */
  record(paneId: string, entry: Sent): void {
    this.sent.set(paneId, entry);
  }

  /** 외부 창(줄댓글·아티팩트·리뷰 보고)에서 `/api/prompt` 로 보낸 지시도 같은 로그 기반 수신 확인을 탄다. */
  track(paneId: string, text: string, before: AgentView | undefined, snapshot: WorldSnapshot | undefined): void {
    this.sent.set(paneId, { text, at: Date.now(), before: before?.lastPrompt, beforeCommand: before?.lastCommandAt, beforeStatus: before?.status });
    if (this.deps.getDockedPaneId() === paneId) this.deps.setNote("", "");
    const cur = snapshot?.agents.find((a) => a.paneId === paneId);
    if (cur) this.confirmOne(cur);
  }

  /** 받은 흔적을 기다리는 지시를 모두 살핀다. 기다리는 것이 없으면 하는 일이 없다. */
  confirmAll(snapshot: WorldSnapshot): void {
    if (this.sent.size === 0) return;
    const dockedPaneId = this.deps.getDockedPaneId();
    for (const [paneId, sent] of this.sent) {
      const a = snapshot.agents.find((x) => x.paneId === paneId);
      if (!a || (dockedPaneId !== paneId && Date.now() - sent.at > SENT_KEEP_MS)) this.sent.delete(paneId);
      else this.confirmOne(a);
    }
  }

  /** 보낸 말이 실제로 들어갔는지는 herdr 의 응답이 아니라 로그에 찍힌 사용자 턴으로 확인한다. */
  private confirmOne(a: AgentView): void {
    const paneId = a.paneId;
    const sent = paneId === undefined ? undefined : this.sent.get(paneId);
    if (!paneId || !sent) return;
    // 입력창 아래의 말은 지금 보는 주민의 것이다.
    const here = this.deps.getDockedPaneId() === paneId;
    // 이미지를 붙여 보내면 로그의 사용자 턴 앞에 [Image #N] 표시가 붙고, 그 밖의 파일은 경로가 글 뒤에 실린다. 글 없이 파일만
    // 보냈으면 턴이 바뀐 것으로 안다.
    const bare = (v: string): string => norm(v.replace(/^(\[Image #\d+\]\s*)+/, ""));
    const stripAgyPrefix = (v: string): string => v.replace(/^\s*\/(?:plan|twin)\s+(?=\S)/, "");
    const logged = a.lastPrompt ? bare(a.vendor === "agy" ? stripAgyPrefix(a.lastPrompt) : a.lastPrompt) : undefined;
    // AGY 는 플랜 모드(`/plan `)나 Twin 모드(`/twin `) 접두사를 떼고 견준다 — 서버가 `/twin ` 을 붙여 보냈어도 원문과 맞는다.
    const said = a.vendor === "agy" ? stripAgyPrefix(sent.text) : sent.text;
    const want = norm(said).slice(0, 32);
    // 일하는 중에 보낸 지시는 줄에 섰다가 나중에 들어간다 — 줄에 선 것도 받은 것이다. 줄의 글에도 [Image #N] 이 붙는다.
    const queued = want !== "" && a.queued?.some((q) => bare(q).startsWith(want)) === true;
    // `/clear` 같은 내장 명령과 `!git pull` 같은 셸 명령은 지시로 남지 않는다 — 명령 행이 새로 찍혔는지로 본다. 같은 명령을
    // 거푸 보내도 시각이 다르다. 셸 명령은 느낌표 뒤의 빈칸이 로그에서 빠진다.
    const typed = want.replace(/^!\s*/, "!");
    const command = /^[/!]/.test(typed) && a.lastCommandAt !== sent.beforeCommand && a.lastCommand !== undefined && norm(a.lastCommand).startsWith(typed);
    // `/compact` 는 압축이 끝난 뒤에야 명령 행이 찍힌다(수십 초~몇 분). 그동안의 흔적은 쉬던 에이전트가 일하기 시작한 것뿐이다 —
    // 글이 입력창을 떠난 것은 서버가 이미 보고 답했다. 일하던 중에 보낸 명령은 줄에 선 것(queued)으로 안다.
    const started = /^[/!]/.test(typed) && a.status === "working" && sent.beforeStatus !== undefined && sent.beforeStatus !== "working";
    if (queued || command || started || (logged !== undefined && (want ? logged.startsWith(want) : a.lastPrompt !== sent.before))) {
      this.sent.delete(paneId);
      if (here) this.deps.setNote("", "");
      this.deps.toast(t("에이전트가 받았습니다"), a.title, "var(--done)");
      buzzConfirm();
    } else if (!a.hasLog && a.status === "working") {
      this.sent.delete(paneId);
      if (here) this.deps.setNote("", "");
      this.deps.toast(t("에이전트가 일하기 시작했습니다"), a.title, "var(--done)");
      buzzConfirm();
    } else if (Date.now() - sent.at > 12_000) {
      const message = t("아직 받은 흔적이 없습니다. 터미널 화면에서 입력창에 그대로 남아 있는지 확인해 보세요.");
      if (here) this.deps.setNote(message, "err");
      else if (!sent.warned) this.deps.toast(a.title, message, "var(--blocked)", () => this.deps.selectAgent(a.id));
      sent.warned = true;
    }
  }
}
