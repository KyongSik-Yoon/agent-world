// herdr 가 "쉬는 중"으로 보지만 실제로는 화면에 확인 창을 띄워 답을 기다리는 agy pane 을 찾는다.
//
// agy 의 질문·권한 창은 입력창 자리에 뜨고 맨 아래에 키 안내 줄을 둔다("↑/↓ Navigate · … · esc Skip"). herdr 의 agy 규칙
// (매니페스트 2026.10.05.1)은 그 줄을 화면의 맨 아래 두 줄에서만 찾는다. 상태줄을 켠 agy 는 안내 줄 밑에 상태줄을 그리므로
// 규칙이 하나도 맞지 않고, herdr 는 알려진 에이전트의 기본값인 idle 로 떨어뜨린다 — 묻고 있는데 "완료"로 보인다(0.9.5 실측).
// 그래서 herdr 가 쉰다고 한 agy pane 의 화면을 직접 읽어 안내 줄을 찾는다.
import { herdrScreen } from "./herdr.ts";

/** 안내 줄을 찾을 범위 — 화면 아래쪽의 비지 않은 줄 수. 상태줄이 몇 줄이든 덮고, 대화 본문까지는 올라가지 않는다. */
const FOOTER_LINES = 12;
/** 질문 창의 선택 화면("esc Skip"). */
const QUESTION_HINT = /^\s*↑\/↓ Navigate\b.*\besc Skip\b/i;
/** 질문 창의 직접 입력(Write-in) 화면("enter Submit · esc Back" 또는 "enter Submit All · esc Back"). */
const WRITEIN_HINT = /^\s*enter Submit(?:\s+All)?\s*·\s*esc Back\s*$/i;
const WRITEIN_PROMPT = /^\s*Your answer:\s*$/i;
/** 권한("tab Amend")·폴더 신뢰("enter Confirm") 창의 안내 줄. 빗금 명령 목록("tab Complete")은 아니다. */
const OTHER_HINT = /^\s*↑\/↓ Navigate\b.*\b(tab Amend|enter Confirm)\b/i;
/** 상태가 바뀐 뒤 이만큼은 매번 다시 읽는다 — herdr 가 상태를 넘긴 때와 창이 그려진 때가 조금 어긋날 수 있다. */
const SETTLE_MS = 5_000;

export type AgyDialogKind = "none" | "question" | "other";

/** 화면에 agy 의 어떤 확인 창이 떠 있는지. */
export function agyDialogKind(screen: string): AgyDialogKind {
  const lines = screen.split(/\r?\n/).filter((l) => l.trim());
  const tail = lines.slice(-FOOTER_LINES);
  if (tail.some((l) => QUESTION_HINT.test(l))) return "question";
  const writeInAt = tail.findLastIndex((l) => WRITEIN_HINT.test(l));
  if (writeInAt >= 0 && tail.slice(0, writeInAt).some((l) => WRITEIN_PROMPT.test(l))) return "question";
  if (tail.some((l) => OTHER_HINT.test(l))) return "other";
  return "none";
}

/** 화면에 agy 의 확인 창이 떠 있는지. */
export function agyDialogOpen(screen: string): boolean {
  return agyDialogKind(screen) !== "none";
}

export class AgyDialogs {
  private readonly panes = new Map<string, { key: string; at: number; kind: AgyDialogKind }>();

  /**
   * 이 pane 이 확인 창을 띄워 놓았는지. `key` 는 화면이 달라졌을 만한 일(herdr 상태 번호, 로그가 고쳐진 시각)을 묶은 값이다.
   * 그것이 그대로이고 창도 없었으면 화면을 다시 읽지 않는다. 창이 떠 있는 동안은 닫혔는지 매번 본다 — 답하지 않고 닫으면
   * herdr 에게는 쉬다가 쉬는 것이라 아무것도 달라지지 않는다.
   */
  async check(paneId: string, key: string): Promise<AgyDialogKind> {
    const now = Date.now();
    let known = this.panes.get(paneId);
    if (!known || known.key !== key) this.panes.set(paneId, (known = { key, at: now, kind: known?.kind ?? "none" }));
    else if (known.kind === "none" && now - known.at > SETTLE_MS) return "none";
    try {
      known.kind = agyDialogKind(await herdrScreen(paneId));
    } catch {
      // 화면을 읽지 못했다 — 직전에 본 대로 둔다.
    }
    return known.kind;
  }

  /** 마지막으로 확인한 대화상자 종류. */
  kind(paneId: string): AgyDialogKind {
    return this.panes.get(paneId)?.kind ?? "none";
  }

  /** 지금 이 순간 확인 창이 떠 있는지 — 지시를 넣기 직전에 묻는다. 쉬고 있는 agy pane 이 아니면 화면을 읽지 않는다. */
  async now(paneId: string): Promise<boolean> {
    const known = this.panes.get(paneId);
    if (!known) return false;
    known.kind = agyDialogKind(await herdrScreen(paneId));
    return known.kind !== "none";
  }

  /** 지금 이 순간 화면에 떠 있는 대화상자 종류를 직접 읽는다(질문 답장 직전 검증용). */
  async nowKind(paneId: string): Promise<AgyDialogKind> {
    const kind = agyDialogKind(await herdrScreen(paneId));
    const known = this.panes.get(paneId);
    if (known) known.kind = kind;
    return kind;
  }

  /** herdr 가 쉰다고 하지 않는 pane 은 잊는다. */
  forget(paneId: string): void {
    this.panes.delete(paneId);
  }

  prune(alive: ReadonlySet<string>): void {
    for (const id of this.panes.keys()) if (!alive.has(id)) this.panes.delete(id);
  }
}
