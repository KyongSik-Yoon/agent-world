import { describe, expect, test } from "bun:test";

// web/term.ts 가 브라우저 전역(matchMedia 등)을 모듈 로드 시 읽으므로 테스트에서 최소 스텁만 둔다.
if (typeof globalThis.devicePixelRatio === "undefined") {
  (globalThis as unknown as Record<string, unknown>).devicePixelRatio = 1;
}
if (typeof globalThis.window === "undefined") {
  (globalThis as unknown as Record<string, unknown>).window = { addEventListener: () => {} };
}
if (typeof globalThis.location === "undefined") {
  (globalThis as unknown as Record<string, unknown>).location = { hash: "", pathname: "/", search: "" };
}
if (typeof globalThis.document === "undefined") {
  (globalThis as unknown as Record<string, unknown>).document = {
    documentElement: { lang: "ko" },
    head: { append: () => {} },
    createElement: () => ({ textContent: "" }),
  };
}
if (typeof globalThis.matchMedia !== "function") {
  (globalThis as unknown as Record<string, unknown>).matchMedia = () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  });
}

const { classifyInput, codeToKey, keyToInput, markInput } = await import("./term.ts");

function fakeKey(init: Partial<KeyboardEvent>): KeyboardEvent {
  return {
    key: "",
    code: "",
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    metaKey: false,
    ...init,
  } as KeyboardEvent;
}

describe("keyToInput", () => {
  test("Ctrl+영문자는 herdr 논리 키로 인코딩한다(ctrl+x, ctrl+shift+b 등)", () => {
    expect(keyToInput(fakeKey({ key: "x", code: "KeyX", ctrlKey: true }))).toEqual({ keys: ["ctrl+x"] });
    expect(keyToInput(fakeKey({ key: "B", code: "KeyB", ctrlKey: true, shiftKey: true }))).toEqual({ keys: ["ctrl+shift+b"] });
    expect(keyToInput(fakeKey({ key: "a", code: "KeyA", ctrlKey: true }))).toEqual({ keys: ["ctrl+a"] });
    expect(keyToInput(fakeKey({ key: "]", code: "BracketRight", ctrlKey: true }))).toEqual({ keys: ["ctrl+]"] });
    expect(keyToInput(fakeKey({ key: " ", code: "Space", ctrlKey: true }))).toEqual({ keys: ["ctrl+space"] });
  });

  test("한글 IME 의 Process 나 두벌식 자모 상태에서도 Ctrl/Alt 조합을 복원한다", () => {
    expect(keyToInput(fakeKey({ key: "Process", code: "KeyX", ctrlKey: true }))).toEqual({ keys: ["ctrl+x"] });
    expect(keyToInput(fakeKey({ key: "ㅌ", code: "KeyX", ctrlKey: true }))).toEqual({ keys: ["ctrl+x"] });
    expect(keyToInput(fakeKey({ key: "Process", code: "KeyB", ctrlKey: true, shiftKey: true }))).toEqual({ keys: ["ctrl+shift+b"] });
    expect(keyToInput(fakeKey({ key: "Process", code: "KeyP", altKey: true }))).toEqual({ text: "\x1bp", raw: true });
    expect(keyToInput(fakeKey({ key: "ㅡ", code: "KeyM", altKey: true }))).toEqual({ text: "\x1bm", raw: true });
  });

  test("Home·End·PageUp·PageDown 등에 수정자(Ctrl·Shift)가 붙으면 CSI 파라미터로 인코딩한다", () => {
    expect(keyToInput(fakeKey({ key: "Home" }))).toEqual({ text: "\x1b[H", raw: true });
    expect(keyToInput(fakeKey({ key: "End", ctrlKey: true }))).toEqual({ text: "\x1b[1;5F", raw: true });
    expect(keyToInput(fakeKey({ key: "Home", ctrlKey: true }))).toEqual({ text: "\x1b[1;5H", raw: true });
    expect(keyToInput(fakeKey({ key: "End", shiftKey: true }))).toEqual({ text: "\x1b[1;2F", raw: true });
    expect(keyToInput(fakeKey({ key: "PageUp", shiftKey: true }))).toEqual({ text: "\x1b[5;2~", raw: true });
  });

  test("Meta 키 조합은 브라우저에 남긴다", () => {
    expect(keyToInput(fakeKey({ key: "c", code: "KeyC", metaKey: true }))).toBeNull();
  });
});

describe("codeToKey", () => {
  test("물리 키 코드를 영문·숫자·논리 키로 바꾼다", () => {
    expect(codeToKey("KeyX")).toBe("x");
    expect(codeToKey("KeyX", true)).toBe("X");
    expect(codeToKey("Digit1")).toBe("1");
    expect(codeToKey("Tab")).toBe("Tab");
    expect(codeToKey("ArrowLeft")).toBe("ArrowLeft");
    expect(codeToKey("BracketRight")).toBe("]");
  });
});

describe("classifyInput", () => {
  test("논리 키로 보낸 줄 편집 단축키도 기존처럼 커서 동작으로 분류한다", () => {
    expect(classifyInput({ keys: ["ctrl+a"] })).toEqual({ kind: "home" });
    expect(classifyInput({ keys: ["ctrl+u"] })).toEqual({ kind: "home" });
    expect(classifyInput({ keys: ["ctrl+e"] })).toEqual({ kind: "end" });
    expect(classifyInput({ keys: ["ctrl+k"] })).toEqual({ kind: "end" });
    expect(classifyInput({ keys: ["ctrl+w"] })).toEqual({ kind: "edit" });
    expect(classifyInput({ keys: ["ctrl+c"] })).toEqual({ kind: "reset" });
    expect(classifyInput({ keys: ["ctrl+r"] })).toEqual({ kind: "reset" });
    expect(classifyInput({ keys: ["alt+b"] })).toEqual({ kind: "hide" });
  });

  test("ctrl+x 프리픽스와 SGR 마우스 클릭은 입력창 커서를 건드리지 않는다", () => {
    expect(classifyInput({ keys: ["ctrl+x"] })).toBeNull();
    expect(classifyInput({ text: "\x1b[<0;80;10M\x1b[<0;80;10m", raw: true })).toBeNull();
  });
});

describe("markInput", () => {
  test("분할 화면 아래(bottomLines)의 입력창에도 커서 표식을 넣고 좌우 이동 오프셋을 반영한다", () => {
    const rule = "─".repeat(80);
    const bottomLines = [rule, "❯ hello", rule, "   opus-5-5 high"];
    const atEnd = markInput(bottomLines, 0);
    expect(atEnd[1]).toBe("❯ hello\uFDD0");
    const moved = markInput(bottomLines, 2);
    expect(moved[1]).toBe("❯ hel\uFDD0lo");
  });
});
