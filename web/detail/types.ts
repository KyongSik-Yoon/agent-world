// 상태 창(detail.ts) 하위 모듈들이 함께 쓰는 공개 타입과 작은 UI 도우미.
import type { AgentView, WorkspaceView } from "../../shared/types.ts";
import { type Child, type IconName, h, icon } from "../dom.ts";

export type TargetKind = "workspace" | "tab" | "pane" | "agent";

export type Action =
  | { type: "select"; id: string | null; push?: boolean }
  | { type: "back" }
  | { type: "open-herdr"; agent: AgentView }
  | { type: "terminal"; paneId: string }
  | { type: "plan"; agent: AgentView }
  | { type: "artifact"; agent: AgentView }
  | { type: "review"; agent: AgentView }
  | { type: "doc"; agent: AgentView }
  | { type: "diff"; agent: AgentView }
  | { type: "reply"; agent: AgentView }
  | { type: "reply-files"; agent: AgentView }
  | { type: "activity-view"; agent: AgentView; target: import("../plan.ts").ActivityOpen }
  | { type: "approve-plan"; agent: AgentView }
  | { type: "new-agent"; workspaceId: string; paneId?: string }
  | { type: "new-tab"; workspaceId: string }
  | { type: "new-worktree"; workspace: WorkspaceView }
  | { type: "split"; paneId: string; direction: "right" | "down" }
  | { type: "rename"; kind: TargetKind; id: string; current: string; what: string }
  | { type: "model"; agent: AgentView }
  | { type: "twin"; paneId: string; twin: boolean }
  | { type: "close"; kind: "workspace" | "tab" | "pane"; id: string }
  | { type: "seen"; paneId: string; undo: boolean }
  | { type: "close-card"; agent: AgentView; card: "review" | "doc" | "artifact" }
  | { type: "open-project"; projectId?: string; subMode?: "attach" }
  | { type: "attach-project"; projectId: string; paneIds: string[] }
  | { type: "roster" };

export interface DetailCallbacks {
  act(action: Action): void;
  toast(title: string, text: string, color: string, onClick?: () => void): void;
}

/** 주 포인터가 손가락인 기기(휴대폰·태블릿). 화면 자판으로 쓰므로 Shift+Enter 를 칠 수 없다. */
export const touchFirst = matchMedia("(pointer: coarse)");

export function workspaceKey(id: string): string {
  return `ws:${id}`;
}

export interface Fact {
  label: string;
  value: Child;
  mono?: boolean;
}

/** 이름–값 줄을 한 장의 카드에 모은다. 값은 줄여 자르지 않고 줄을 바꾼다 — 휴대폰에는 말풍선(title)이 없다. */
export function factCard(rows: Fact[], note?: string): HTMLElement | null {
  if (rows.length === 0 && !note) return null;
  const dl = h("dl", { class: "facts" });
  for (const row of rows) dl.append(h("div", { class: "fact" }, h("dt", {}, row.label), h("dd", row.mono ? { class: "mono" } : {}, row.value)));
  if (note) dl.append(h("div", { class: "fact-note" }, icon("info"), h("span", {}, note)));
  return dl;
}

export function detailButton(
  label: string,
  onClick: () => void,
  opts: { cls?: string; title?: string; disabled?: boolean; icon?: IconName } = {},
): HTMLButtonElement {
  const btn = h("button", { class: opts.cls ?? "btn", type: "button" }, opts.icon ? icon(opts.icon) : null, opts.icon ? h("span", {}, label) : label);
  if (opts.title) btn.title = opts.title;
  btn.disabled = opts.disabled === true;
  btn.addEventListener("click", onClick);
  return btn;
}

/** 글 없이 아이콘만 든 단추. 무엇을 하는지는 말풍선과 읽어 주는 이름으로 남긴다. */
export function detailTool(name: IconName, label: string, onClick: () => void, danger = false): HTMLButtonElement {
  const btn = h("button", { class: danger ? "btn icon danger" : "btn icon", type: "button", title: label, "aria-label": label }, icon(name));
  btn.addEventListener("click", onClick);
  return btn;
}
