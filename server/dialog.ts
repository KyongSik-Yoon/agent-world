// herdr 가 "쉬는 중"으로 보지만 실제로는 화면에 확인 창을 띄웠거나 작업 중인 agy pane 을 찾는다.
//
// agy 의 질문·권한 창은 입력창 자리에 뜨고 맨 아래에 키 안내 줄을 둔다("↑/↓ Navigate · … · esc Skip"). herdr 의 agy 규칙
// (매니페스트 2026.10.05.1)은 그 줄을 화면의 맨 아래 두 줄에서만 찾는다. 상태줄을 켠 agy 는 안내 줄 밑에 상태줄을 그리므로
// 규칙이 하나도 맞지 않고, herdr 는 알려진 에이전트의 기본값인 idle 로 떨어뜨린다 — 묻고 있는데 "완료"로 보인다(0.9.5 실측).
// 또한 `update_steps` 체크리스트가 6줄 이상 펼쳐지면 작업 중 점자 스피너가 `bottom_non_empty_lines(12)` 밖으로 밀려나
// 일하는 중인데도 `done`/`idle` 로 떨어진다. 그래서 herdr 가 쉰다고 한 agy pane 의 화면을 직접 읽어 둘 다 보정한다.
import { herdrScreen } from "./herdr.ts";

/** 안내 줄을 찾을 범위 — 화면 아래쪽의 비지 않은 줄 수. 상태줄이 몇 줄이든 덮고, 대화 본문까지는 올라가지 않는다. */
const FOOTER_LINES = 12;
/** 작업 중 스피너를 찾을 때 역순으로 모을 비지 않은 줄 수. */
const WORKING_SCAN_LINES = 40;
/** 프롬프트 박스 위에서 스피너를 거슬러 올라갈 최대 줄 수(체크리스트·줄바꿈·팁 포함). */
const MAX_STEPS_LINES = 24;
/** 질문 창의 선택 화면("esc Skip"). */
const QUESTION_HINT = /^\s*↑\/↓ Navigate\b.*\besc Skip\b/i;
/** 질문 창의 직접 입력(Write-in) 화면("enter Submit · esc Back" 또는 "enter Submit All · esc Back"). */
const WRITEIN_HINT = /^\s*enter Submit(?:\s+All)?\s*·\s*esc Back\s*$/i;
const WRITEIN_PROMPT = /^\s*Your answer:\s*$/i;
/** 권한("tab Amend")·폴더 신뢰("enter Confirm") 창의 안내 줄. 빗금 명령 목록("tab Complete")은 아니다. */
const OTHER_HINT = /^\s*↑\/↓ Navigate\b.*\b(tab Amend|enter Confirm)\b/i;
/** AGY 프롬프트 박스 위·아래 구분선. */
const PROMPT_RULE = /^\s*─{10,}(?:\s+.*)?$/;
/** 프롬프트 박스 안의 입력 표시. */
const PROMPT_LINE = /^\s*[>❯](?:\s|$)/;
/** 하단 경계선에 함께 붙는 작업 취소 안내. */
const ESC_TO_CANCEL = /\besc to cancel\b/i;
/** AGY 작업 중 점자 스피너 줄. */
const SPINNER_LINE = /^\s{0,2}[\u2801-\u28FF]\s+\S/;
/** 체크리스트 트리(`⎿`) 또는 팁(`└`) 줄. */
const TREE_LINE = /^\s*[⎿└]\s+/;
/** 들여쓰기된 체크리스트 항목/줄바꿈 연속 줄. */
const INDENT_LINE = /^\s{2,}\S/;
/** 상태가 바뀐 뒤 이만큼은 매번 다시 읽는다 — herdr 가 상태를 넘긴 때와 창이 그려진 때가 조금 어긋날 수 있다. */
const SETTLE_MS = 5_000;
/** 이미 확인 창이 떠 있거나 작업 중 보정이 켜진 동안 다시 보는 간격 — 같은 상태에서 매초 herdrScreen IPC 를 두드리지 않는다. */
export const OPEN_RECHECK_MS = 2_500;

export type AgyDialogKind = "none" | "question" | "other";

export interface AgyScreenState {
  dialog: AgyDialogKind;
  working: boolean;
}

/** 문자열 끝에서 역순으로 비지 않은 마지막 `limit` 줄을 정순 배열로 반환한다. */
function lastNonEmptyLines(screen: string, limit: number): string[] {
  const tail: string[] = [];
  let end = screen.length;
  while (end > 0 && tail.length < limit) {
    const nl = screen.lastIndexOf("\n", end - 1);
    const start = nl + 1;
    const lineEnd = end > start && screen.charCodeAt(end - 1) === 13 ? end - 1 : end;
    if (lineEnd > start) {
      const line = screen.slice(start, lineEnd);
      if (line.trim()) tail.push(line);
    }
    end = nl < 0 ? 0 : nl;
  }
  tail.reverse();
  return tail;
}

/** 화면에 agy 의 어떤 확인 창이 떠 있는지. 문자열 끝에서 역순으로 비지 않은 마지막 FOOTER_LINES 줄만 뽑아 판별한다. */
export function agyDialogKind(screen: string): AgyDialogKind {
  const tail = lastNonEmptyLines(screen, FOOTER_LINES);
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

/**
 * 프롬프트 박스 바로 위(체크리스트·팁 줄 포함)에 AGY 작업 중 점자 스피너가 있는지 판별한다.
 * 모바일 상태줄의 점자 로고는 프롬프트 박스 아래에 있으므로 `promptTop` 위쪽만 본다.
 */
export function agyScreenWorking(screen: string): boolean {
  const tail = lastNonEmptyLines(screen, WORKING_SCAN_LINES);
  if (tail.length === 0) return false;

  const bottomStart = Math.max(0, tail.length - 16);
  let promptBottom = -1;
  for (let i = tail.length - 1; i >= bottomStart; i -= 1) {
    if (PROMPT_RULE.test(tail[i]!)) {
      promptBottom = i;
      break;
    }
  }
  if (promptBottom < 0) return false;
  if (ESC_TO_CANCEL.test(tail[promptBottom]!)) return true;

  const topStart = Math.max(0, promptBottom - 10);
  let promptTop = -1;
  for (let i = promptBottom - 1; i >= topStart; i -= 1) {
    if (PROMPT_RULE.test(tail[i]!)) {
      promptTop = i;
      break;
    }
  }
  if (promptTop < 0) return false;
  if (!tail.slice(promptTop + 1, promptBottom).some((l) => PROMPT_LINE.test(l))) return false;

  const scanStart = Math.max(0, promptTop - MAX_STEPS_LINES);
  for (let i = promptTop - 1; i >= scanStart; i -= 1) {
    const line = tail[i]!;
    if (SPINNER_LINE.test(line)) {
      const between = tail.slice(i + 1, promptTop);
      if (between.length === 0) return true;
      const first = between[0]!;
      const hasTree = between.some((l) => TREE_LINE.test(l));
      const allTreeOrIndent = between.every((l) => TREE_LINE.test(l) || INDENT_LINE.test(l));
      return allTreeOrIndent && (TREE_LINE.test(first) || (INDENT_LINE.test(first) && hasTree));
    }
    if (!TREE_LINE.test(line) && !INDENT_LINE.test(line)) return false;
  }
  return false;
}

function screenStateOf(screen: string): AgyScreenState {
  const dialog = agyDialogKind(screen);
  return { dialog, working: dialog === "none" && agyScreenWorking(screen) };
}

export class AgyDialogs {
  private readonly panes = new Map<string, { key: string; at: number; checkedAt: number; kind: AgyDialogKind; working: boolean }>();

  constructor(
    private readonly readScreen: (paneId: string) => Promise<string> = herdrScreen,
    private readonly clock: () => number = Date.now,
  ) {}

  /**
   * 이 pane 의 확인 창·작업 중 스피너 상태를 반환한다. `key` 는 화면이 달라졌을 만한 일(herdr 상태 번호, 로그가 고쳐진 시각)을 묶은 값이다.
   * 그것이 그대로이고 확인 창도 작업 중도 아니었으면 화면을 다시 읽지 않는다. 활성 상태인 동안은 OPEN_RECHECK_MS 간격으로 다시 확인하며,
   * 터미널 폴러가 방금 읽어 둔 화면(`screenOverride`)이 있으면 별도 IPC 없이 바로 판별한다.
   */
  async checkState(paneId: string, key: string, screenOverride?: string): Promise<AgyScreenState> {
    const now = this.clock();
    let known = this.panes.get(paneId);
    const changed = !known || known.key !== key;
    if (changed) this.panes.set(paneId, (known = { key, at: now, checkedAt: 0, kind: known?.kind ?? "none", working: known?.working ?? false }));
    if (screenOverride !== undefined) {
      const state = screenStateOf(screenOverride);
      known!.kind = state.dialog;
      known!.working = state.working;
      known!.checkedAt = now;
      return state;
    }
    const active = known!.kind !== "none" || known!.working;
    if (!changed) {
      if (!active && now - known!.at > SETTLE_MS) return { dialog: "none", working: false };
      if (active && now - known!.checkedAt < OPEN_RECHECK_MS) return { dialog: known!.kind, working: known!.working };
    }
    try {
      const state = screenStateOf(await this.readScreen(paneId));
      known!.kind = state.dialog;
      known!.working = state.working;
      known!.checkedAt = now;
    } catch {
      // 화면을 읽지 못했다 — 직전에 본 대로 둔다.
    }
    return { dialog: known!.kind, working: known!.working };
  }

  /** 확인 창 종류만 반환한다(checkState 래퍼). */
  async check(paneId: string, key: string, screenOverride?: string): Promise<AgyDialogKind> {
    return (await this.checkState(paneId, key, screenOverride)).dialog;
  }

  /** 마지막으로 확인한 대화상자 종류. */
  kind(paneId: string): AgyDialogKind {
    return this.panes.get(paneId)?.kind ?? "none";
  }

  /** 지금 이 순간 확인 창이 떠 있는지 — 지시를 넣기 직전에 묻는다. 쉬고 있는 agy pane 이 아니면 화면을 읽지 않는다. */
  async now(paneId: string): Promise<boolean> {
    const known = this.panes.get(paneId);
    if (!known) return false;
    const state = screenStateOf(await this.readScreen(paneId));
    known.kind = state.dialog;
    known.working = state.working;
    known.checkedAt = this.clock();
    return known.kind !== "none";
  }

  /** 지금 이 순간 화면에 떠 있는 대화상자 종류를 직접 읽는다(질문 답장 직전 검증용). */
  async nowKind(paneId: string): Promise<AgyDialogKind> {
    const state = screenStateOf(await this.readScreen(paneId));
    const known = this.panes.get(paneId);
    if (known) {
      known.kind = state.dialog;
      known.working = state.working;
      known.checkedAt = this.clock();
    }
    return state.dialog;
  }

  /** herdr 가 쉰다고 하지 않는 pane 은 잊는다. */
  forget(paneId: string): void {
    this.panes.delete(paneId);
  }

  prune(alive: ReadonlySet<string>): void {
    for (const id of this.panes.keys()) if (!alive.has(id)) this.panes.delete(id);
  }
}
