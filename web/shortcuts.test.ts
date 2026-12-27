import { describe, expect, test } from "bun:test";
import { resolveGlobalShortcut } from "./shortcuts.ts";

describe("resolveGlobalShortcut", () => {
  test("한글 IME 상태(Process 및 두벌식 자모)에서도 물리 키 코드로 단축키를 해석한다", () => {
    expect(resolveGlobalShortcut({ code: "KeyC", key: "ㅊ", shiftKey: false })).toBe("compose");
    expect(resolveGlobalShortcut({ code: "KeyN", key: "ㅜ", shiftKey: false })).toBe("next");
    expect(resolveGlobalShortcut({ code: "KeyH", key: "ㅗ", shiftKey: false })).toBe("home");
    expect(resolveGlobalShortcut({ code: "KeyT", key: "ㅅ", shiftKey: false })).toBe("theme");
    expect(resolveGlobalShortcut({ code: "KeyB", key: "Process", shiftKey: false })).toBe("build");
    expect(resolveGlobalShortcut({ code: "KeyP", key: "ㅔ", shiftKey: false })).toBe("projects");
    expect(resolveGlobalShortcut({ code: "KeyD", key: "ㅇ", shiftKey: false })).toBe("seen");
    expect(resolveGlobalShortcut({ code: "KeyR", key: "ㄱ", shiftKey: false })).toBe("review");
    expect(resolveGlobalShortcut({ code: "KeyM", key: "ㅡ", shiftKey: false })).toBe("doc");
    expect(resolveGlobalShortcut({ code: "KeyG", key: "ㅎ", shiftKey: false })).toBe("diff");
    expect(resolveGlobalShortcut({ code: "KeyA", key: "ㅁ", shiftKey: false })).toBe("reply");
    expect(resolveGlobalShortcut({ code: "Backquote", key: "Process", shiftKey: false })).toBe("terminal");
    expect(resolveGlobalShortcut({ code: "Slash", key: "/", shiftKey: false })).toBe("search");
  });

  test("? (Shift+Slash 및 합성 이벤트)는 도움말 단축키로 해석하고 그 외 Shift 조합은 무시한다", () => {
    expect(resolveGlobalShortcut({ code: "Slash", key: "?", shiftKey: true })).toBe("help");
    expect(resolveGlobalShortcut({ code: "Slash", key: "Process", shiftKey: true })).toBe("help");
    expect(resolveGlobalShortcut({ code: "", key: "?", shiftKey: true })).toBe("help");
    expect(resolveGlobalShortcut({ code: "", key: "?", shiftKey: false })).toBe("help");
    expect(resolveGlobalShortcut({ code: "Backquote", key: "~", shiftKey: true })).toBeNull();
    expect(resolveGlobalShortcut({ code: "KeyC", key: "C", shiftKey: true })).toBeNull();
    expect(resolveGlobalShortcut({ code: "KeyX", key: "?", shiftKey: true })).toBeNull();
    expect(resolveGlobalShortcut({ code: "", key: "C", shiftKey: true })).toBeNull();
  });

  test("Enter / NumpadEnter 와 code 없는 합성 이벤트를 처리한다", () => {
    expect(resolveGlobalShortcut({ code: "Enter", key: "Enter", shiftKey: false })).toBe("enter");
    expect(resolveGlobalShortcut({ code: "NumpadEnter", key: "Enter", shiftKey: false })).toBe("enter");
    expect(resolveGlobalShortcut({ code: "", key: "c", shiftKey: false })).toBe("compose");
    expect(resolveGlobalShortcut({ code: "KeyX", key: "x", shiftKey: false })).toBeNull();
  });
});
