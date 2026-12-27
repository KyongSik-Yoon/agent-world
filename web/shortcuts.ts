// 전역 키보드 단축키 해석. 한글 IME 상태에서도 물리 키 자리(e.code)로 일관되게 동작한다.

export type GlobalShortcut =
  | "compose"
  | "terminal"
  | "build"
  | "projects"
  | "seen"
  | "review"
  | "doc"
  | "diff"
  | "reply"
  | "next"
  | "home"
  | "theme"
  | "search"
  | "help"
  | "enter";

export interface ShortcutEventLike {
  code: string;
  key: string;
  shiftKey: boolean;
}

const CODE_MAP: Record<string, GlobalShortcut> = {
  KeyC: "compose",
  Backquote: "terminal",
  KeyB: "build",
  KeyP: "projects",
  KeyD: "seen",
  KeyR: "review",
  KeyM: "doc",
  KeyG: "diff",
  KeyA: "reply",
  KeyN: "next",
  KeyH: "home",
  KeyT: "theme",
  Slash: "search",
};

const KEY_FALLBACK: Record<string, GlobalShortcut> = {
  c: "compose",
  "`": "terminal",
  b: "build",
  p: "projects",
  d: "seen",
  r: "review",
  m: "doc",
  g: "diff",
  a: "reply",
  n: "next",
  h: "home",
  t: "theme",
  "/": "search",
  enter: "enter",
};

/**
 * 단일 키 전역 단축키를 판별한다.
 * - 물리 키 코드(`e.code`)를 우선해 한글 IME 상태(`Process`·두벌식 자모)에서도 동일하게 동작한다.
 * - `?`(`Shift+Slash` 또는 `code` 없는 합성 이벤트 `"?"`)는 단축키 안내(`"help"`)로 해석한다.
 * - 그 밖의 `Shift` 조합(`~`, 대문자 등)은 의도치 않은 단축키 발동을 막기 위해 무시한다.
 * - `code` 가 비어 있는 합성 이벤트에 한해 `e.key` 로 폴백한다.
 */
export function resolveGlobalShortcut(e: ShortcutEventLike): GlobalShortcut | null {
  if ((e.shiftKey && e.code === "Slash") || (!e.code && e.key === "?")) return "help";
  if (e.shiftKey) return null;
  if (e.code === "Enter" || e.code === "NumpadEnter") return "enter";
  if (e.code) return CODE_MAP[e.code] ?? null;
  return KEY_FALLBACK[e.key.toLowerCase()] ?? null;
}
