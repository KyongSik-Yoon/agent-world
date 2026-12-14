// 활동 로그 필터 분류와 페이지네이션 공용 모델(서버·웹 공용).
import type { Activity, ActivityKind } from "./types.ts";

export type ToolCategory = "shell" | "read" | "edit" | "search" | "agent" | "web" | "plan" | "mcp" | "other";

export const FILTER_KINDS: readonly ActivityKind[] = ["user", "text", "tool", "compact"];
export const TOOL_CATEGORIES: readonly ToolCategory[] = ["shell", "read", "edit", "search", "agent", "web", "plan", "mcp", "other"];

const TOOL_PATTERNS: ReadonlyArray<readonly [RegExp, ToolCategory]> = [
  [/^(bash|shell|exec|run_command|local_shell|command_status|send_command_input)/i, "shell"],
  [/^(read|view_file|view_|list_dir|ls$|notebookread)/i, "read"],
  [/^(edit|write|multiedit|notebookedit|apply_patch|write_to_file|replace_file_content|multi_replace)/i, "edit"],
  [/^(grep|glob|grep_search|find|codebase_search|toolsearch)/i, "search"],
  [/^(agent|task$|taskcreate|browser_subagent|workflow)/i, "agent"],
  [/^(webfetch|websearch|search_web|read_url)/i, "web"],
  [/^(todowrite|update_plan|task)/i, "plan"],
];

/** 도구 이름에서 2차 필터 분류를 구한다. */
export function toolCategory(name: string): ToolCategory {
  if (name.startsWith("mcp__")) return "mcp";
  for (const [re, cat] of TOOL_PATTERNS) {
    if (re.test(name)) return cat;
  }
  return "other";
}

export interface ActivityFilter {
  kinds: ActivityKind[];
  tools: ToolCategory[];
  errorOnly: boolean;
  query?: string;
}

export function emptyActivityFilter(): ActivityFilter {
  return { kinds: [], tools: [], errorOnly: false, query: "" };
}

export function isFilterActive(f: ActivityFilter): boolean {
  return f.kinds.length > 0 || f.tools.length > 0 || f.errorOnly || Boolean(f.query?.trim());
}

/**
 * 활동 하나가 현재 필터에 맞는지 판정한다.
 * - 아무것도 고르지 않으면 전체 통과.
 * - 대분류(kinds)는 복수 OR. `tool`이 켜져 있고 2차 도구 필터(tools)가 있으면 그 도구 분류만 통과.
 * - `tools`만 단독으로 켜져 있어도 `tool` 필터가 켜진 것처럼 동작.
 * - `errorOnly`:
 *   - 대분류가 비어 있으면 실패한 활동만 통과.
 *   - `tool`이 포함되어 있으면 도구 항목에는 실패 조건을 AND로 적용(다른 대분류는 OR로 유지).
 *   - `tool` 없이 다른 대분류만 켜져 있으면 해당 대분류 또는 실패 항목 통과.
 * - `query`가 있으면 요약(`text`) 또는 도구 이름(`name`)에 대소문자 구분 없이 포함되어야 통과(필터와 AND).
 */
export function matchesActivityFilter(a: Activity, f: ActivityFilter): boolean {
  const hasTools = f.tools.length > 0;
  const hasKinds = f.kinds.length > 0 || hasTools;
  let kindOk: boolean;
  if (!hasKinds && !f.errorOnly) {
    kindOk = true;
  } else if (!hasKinds) {
    kindOk = Boolean(a.error);
  } else {
    const toolSelected = f.kinds.includes("tool") || hasTools;
    if (a.kind === "tool") {
      if (!toolSelected) kindOk = f.errorOnly && Boolean(a.error);
      else if (hasTools && !f.tools.includes(toolCategory(a.name))) kindOk = false;
      else kindOk = f.errorOnly ? Boolean(a.error) : true;
    } else {
      kindOk = f.kinds.includes(a.kind) || (f.errorOnly && Boolean(a.error));
    }
  }
  if (!kindOk) return false;
  const q = f.query?.trim().toLowerCase();
  if (!q) return true;
  return a.text.toLowerCase().includes(q) || a.name.toLowerCase().includes(q);
}

/** `/api/activities` 한 항목 — 과거 로그는 원문 조회용 바이트 위치 ref(`pos.nth`)를 함께 싣는다. */
export interface ActivityPageItem extends Activity {
  ref?: string;
}

export interface ActivityPage {
  /** 최신 것부터 오래된 순. */
  items: ActivityPageItem[];
  /** 다음 페이지 요청 시 넘길 before 바이트 위치. 파일 끝에 닿았으면 null. */
  nextBefore: number | null;
  hasMore: boolean;
}
