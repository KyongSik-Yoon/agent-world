import { describe, expect, jest, test } from "bun:test";
import { ClickGate, HoverSender, InputCaret, TermKeys, TermScreen, applyScreenShift, applySgr, bannerRanges, blankColumns, boxForm, classifyInput, codeToKey, createStackPaneCaches, dropColumns, findSplitRegion, footerStart, keyToInput, liftSideBoxes, mapFlowCell, markInput, matchRows, panelLinesMapped, patchLine, plainText, rawDisplayCols, renderLine, renderPanel, sameLineMetrics, shotRanges, stackPanes, undropCol } from "./term.ts";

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

  test("Ctrl+숫자·기호는 버리지 않고 herdr 논리 키로 보낸다", () => {
    expect(keyToInput(fakeKey({ key: "1", code: "Digit1", ctrlKey: true }))).toEqual({ keys: ["ctrl+1"] });
    expect(keyToInput(fakeKey({ key: "/", code: "Slash", ctrlKey: true }))).toEqual({ keys: ["ctrl+/"] });
    expect(keyToInput(fakeKey({ key: ".", code: "Period", ctrlKey: true }))).toEqual({ keys: ["ctrl+."] });
    expect(keyToInput(fakeKey({ key: "\\", code: "Backslash", ctrlKey: true }))).toEqual({ keys: ["ctrl+\\"] });
    expect(keyToInput(fakeKey({ key: " ", code: "Space", ctrlKey: true }))).toEqual({ keys: ["ctrl+space"] });
  });

  test("Shift 로 친 기호는 그 자리의 글자와 shift 로 적는다(Ctrl+_ 만 그대로)", () => {
    expect(keyToInput(fakeKey({ key: "?", code: "Slash", ctrlKey: true, shiftKey: true }))).toEqual({ keys: ["ctrl+shift+/"] });
    expect(keyToInput(fakeKey({ key: "@", code: "Digit2", ctrlKey: true, shiftKey: true }))).toEqual({ keys: ["ctrl+shift+2"] });
    expect(keyToInput(fakeKey({ key: "{", code: "BracketLeft", altKey: true, shiftKey: true }))).toEqual({ keys: ["alt+shift+["] });
    expect(keyToInput(fakeKey({ key: "_", code: "Minus", ctrlKey: true, shiftKey: true }))).toEqual({ keys: ["ctrl+_"] });
    expect(keyToInput(fakeKey({ key: "-", code: "Minus", ctrlKey: true }))).toEqual({ keys: ["ctrl+-"] });
  });

  test("Alt 조합도 논리 키로 보낸다 — ESC 를 붙인 바이트는 Kitty 모드에서 DCS·CSI 의 머리가 된다", () => {
    expect(keyToInput(fakeKey({ key: "p", code: "KeyP", altKey: true }))).toEqual({ keys: ["alt+p"] });
    expect(keyToInput(fakeKey({ key: "P", code: "KeyP", altKey: true, shiftKey: true }))).toEqual({ keys: ["alt+shift+p"] });
    expect(keyToInput(fakeKey({ key: "[", code: "BracketLeft", altKey: true }))).toEqual({ keys: ["alt+["] });
    expect(keyToInput(fakeKey({ key: "x", code: "KeyX", ctrlKey: true, altKey: true }))).toEqual({ keys: ["ctrl+alt+x"] });
    // 화면 자판에서 Alt 를 걸고 친 대문자·한글 자모.
    expect(keyToInput(fakeKey({ key: "P", code: "" }), { ctrl: false, alt: true })).toEqual({ keys: ["alt+shift+p"] });
    expect(keyToInput(fakeKey({ key: "ㅡ", code: "" }), { ctrl: false, alt: true })).toEqual({ keys: ["alt+m"] });
  });

  test("한글 IME 의 Process 나 두벌식 자모 상태에서도 Ctrl/Alt 조합을 복원한다", () => {
    expect(keyToInput(fakeKey({ key: "Process", code: "KeyX", ctrlKey: true }))).toEqual({ keys: ["ctrl+x"] });
    expect(keyToInput(fakeKey({ key: "ㅌ", code: "KeyX", ctrlKey: true }))).toEqual({ keys: ["ctrl+x"] });
    expect(keyToInput(fakeKey({ key: "Process", code: "KeyB", ctrlKey: true, shiftKey: true }))).toEqual({ keys: ["ctrl+shift+b"] });
    expect(keyToInput(fakeKey({ key: "Process", code: "KeyP", altKey: true }))).toEqual({ keys: ["alt+p"] });
    expect(keyToInput(fakeKey({ key: "ㅡ", code: "KeyM", altKey: true }))).toEqual({ keys: ["alt+m"] });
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
    expect(classifyInput({ keys: ["ctrl+u"] })).toEqual({ kind: "killBefore" });
    expect(classifyInput({ keys: ["ctrl+e"] })).toEqual({ kind: "end" });
    expect(classifyInput({ keys: ["ctrl+k"] })).toEqual({ kind: "killAfter" });
    expect(classifyInput({ keys: ["ctrl+w"] })).toEqual({ kind: "killWord" });
    expect(classifyInput({ keys: ["backspace"] })).toEqual({ kind: "backspace" });
    expect(classifyInput({ keys: ["ctrl+c"] })).toEqual({ kind: "reset" });
    expect(classifyInput({ keys: ["ctrl+r"] })).toEqual({ kind: "reset" });
    expect(classifyInput({ keys: ["alt+b"] })).toEqual({ kind: "hide" });
  });

  test("스페이스와 끝 공백이 붙은 문자열을 구분해 분류한다", () => {
    expect(classifyInput({ text: " ", raw: true })).toEqual({ kind: "space", count: 1 });
    expect(classifyInput({ text: "   ", raw: true })).toEqual({ kind: "space", count: 3 });
    expect(classifyInput({ text: "hello", raw: true })).toEqual({ kind: "edit", trail: 0 });
    expect(classifyInput({ text: "안녕  ", raw: true })).toEqual({ kind: "edit", trail: 2 });
    expect(classifyInput({ text: "a\nb ", raw: false })).toEqual({ kind: "edit", trail: 1, newline: true });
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

  test("끝 공백(trail)만큼 커서를 오른쪽으로 밀고, 이미 공백으로 채워진 줄은 기존 공백을 지나쳐 총 칸 수를 유지한다", () => {
    const rule = "─".repeat(40);
    const lines = [rule, "❯\u00a0kjkld df\x1b[0m", rule];
    expect(markInput(lines, 0, 1)[1]).toBe("❯\u00a0kjkld df\x1b[0m \uFDD0");
    expect(markInput(lines, 0, 3)[1]).toBe("❯\u00a0kjkld df\x1b[0m   \uFDD0");
    // 끝 공백 3칸 중 1칸 왼쪽 → 공백 2칸 뒤에 커서.
    expect(markInput(lines, 1, 3)[1]).toBe("❯\u00a0kjkld df\x1b[0m  \uFDD0");
    // 끝 공백 3칸을 넘어 본문 글자 안쪽(4칸 왼쪽) → 'f' 앞.
    expect(markInput(lines, 4, 3)[1]).toBe("❯\u00a0kjkld d\uFDD0f\x1b[0m");

    // 좌우 분할 왼쪽 창처럼 공백으로 채워진 줄은 기존 공백을 활용해 칸 수가 늘어나지 않는다.
    const padded = [rule, `❯ hello${" ".repeat(33)}`, rule];
    const marked = markInput(padded, 0, 2)[1]!;
    expect(marked).toBe(`❯ hello  \uFDD0${" ".repeat(31)}`);
    expect(plainText(marked).length).toBe(40);
  });
});

describe("InputCaret 끝 공백 추적", () => {
  const rule = "─".repeat(60);
  const frame = (line: string) => [rule, line, rule];

  test("스페이스 입력 시 즉시 커서가 오른쪽으로 이동하고, Backspace·좌우 이동·후속 글자 입력에 맞춰 동기화된다", () => {
    const caret = new InputCaret();
    let now = 1000;
    const draw = (line: string) => caret.decorate(frame(line), undefined, now)[1]!;
    const send = (input: { text?: string; keys?: string[]; raw?: boolean }) => {
      const action = classifyInput(input);
      return action ? caret.apply(action, now) : false;
    };

    expect(draw("❯\u00a0kjkld df\x1b[0m")).toBe("❯\u00a0kjkld df\x1b[0m\uFDD0");

    // 스페이스 2번 → 화면 텍스트가 그대로여도 커서가 2칸 이동한다.
    expect(send({ text: " ", raw: true })).toBe(true);
    expect(draw("❯\u00a0kjkld df\x1b[0m")).toBe("❯\u00a0kjkld df\x1b[0m \uFDD0");
    expect(send({ text: " ", raw: true })).toBe(true);
    expect(draw("❯\u00a0kjkld df\x1b[0m")).toBe("❯\u00a0kjkld df\x1b[0m  \uFDD0");

    // Backspace 1번 → 끝 공백 1칸만 줄어든다.
    expect(send({ keys: ["backspace"] })).toBe(true);
    expect(draw("❯\u00a0kjkld df\x1b[0m")).toBe("❯\u00a0kjkld df\x1b[0m \uFDD0");

    // 스페이스 1번 더 쳐서 2칸 상태에서 ← 2번 이동 후 → 2번 복귀.
    expect(send({ text: " ", raw: true })).toBe(true);
    expect(draw("❯\u00a0kjkld df\x1b[0m")).toBe("❯\u00a0kjkld df\x1b[0m  \uFDD0");
    expect(send({ keys: ["left"] })).toBe(true);
    expect(draw("❯\u00a0kjkld df\x1b[0m")).toBe("❯\u00a0kjkld df\x1b[0m \uFDD0");
    expect(send({ keys: ["left"] })).toBe(true);
    expect(draw("❯\u00a0kjkld df\x1b[0m")).toBe("❯\u00a0kjkld df\x1b[0m\uFDD0");
    expect(send({ keys: ["right"] })).toBe(true);
    expect(send({ keys: ["right"] })).toBe(true);
    expect(draw("❯\u00a0kjkld df\x1b[0m")).toBe("❯\u00a0kjkld df\x1b[0m  \uFDD0");

    // 비공백 글자 입력: 에코 도착 전에는 뒤로 튀지 않고, 에코가 오면 새 글자 끝으로 흡수된다.
    expect(send({ text: "a", raw: true })).toBe(false);
    expect(draw("❯\u00a0kjkld df\x1b[0m")).toBe("❯\u00a0kjkld df\x1b[0m  \uFDD0");
    now += 30;
    expect(draw("❯\u00a0kjkld df  a\x1b[0m")).toBe("❯\u00a0kjkld df  a\x1b[0m\uFDD0");
  });

  test("빈 입력창에서 스페이스를 치면 흐린 안내 글이 사라진 뒤에도 커서 이동이 유지된다", () => {
    const caret = new InputCaret();
    let now = 1000;
    const draw = (line: string) => caret.decorate(frame(line), undefined, now)[1]!;
    const send = (input: { text?: string; keys?: string[]; raw?: boolean }) => caret.apply(classifyInput(input)!, now);

    const placeholder = '❯\u00a0\x1b[0m\x1b[2mTry "hello"\x1b[0m';
    expect(draw(placeholder)).toBe('❯\u00a0\uFDD0\x1b[0m\x1b[2mTry "hello"\x1b[0m');

    expect(send({ text: " ", raw: true })).toBe(true);
    expect(draw(placeholder)).toBe('❯\u00a0 \uFDD0\x1b[0m\x1b[2mTry "hello"\x1b[0m');

    // 25ms 뒤 Claude Code 가 안내 글을 지워도 실제 친 글 변화는 없으므로 끝 공백 1칸이 유지된다.
    now += 25;
    expect(draw("❯\u00a0\x1b[0m")).toBe("❯\u00a0\x1b[0m \uFDD0");

    // Backspace 로 지우면 제자리로 돌아온다.
    expect(send({ keys: ["backspace"] })).toBe(true);
    expect(draw("❯\u00a0\x1b[0m")).toBe("❯\u00a0\x1b[0m\uFDD0");
  });

  test("한글 조합 확정 뒤 공백이 한 덩어리로 들어와도 에코 도착 후 끝 공백 1칸이 반영된다", () => {
    const caret = new InputCaret();
    let now = 1000;
    const draw = (line: string) => caret.decorate(frame(line), undefined, now)[1]!;

    expect(draw("❯\u00a0")).toBe("❯\u00a0\uFDD0");
    caret.apply(classifyInput({ text: "안녕 ", raw: true })!, now);
    now += 30;
    expect(draw("❯\u00a0안녕\x1b[0m")).toBe("❯\u00a0안녕\x1b[0m \uFDD0");
  });

  test("글 가운데에서 스페이스를 치면 끝 공백을 늘리지 않고, 끝 공백 안에서 Delete·Ctrl+K·외부 변경이 정확히 동작한다", () => {
    const caret = new InputCaret();
    let now = 1000;
    const draw = (line: string) => caret.decorate(frame(line), undefined, now)[1]!;
    const send = (input: { text?: string; keys?: string[]; raw?: boolean }) => caret.apply(classifyInput(input)!, now);

    expect(draw("❯ df")).toBe("❯ df\uFDD0");
    // d|f 자리로 이동해 스페이스 입력 → 끝 공백이 늘어나지 않는다.
    send({ keys: ["left"] });
    expect(draw("❯ df")).toBe("❯ d\uFDD0f");
    expect(send({ text: " ", raw: true })).toBe(false);
    now += 25;
    expect(draw("❯ d f")).toBe("❯ d \uFDD0f");

    // 끝으로 가서 스페이스 2칸 → ← 1칸 → Delete(뒤 공백 1칸 삭제) → 공백 1칸 끝.
    send({ text: "\x1b[F", raw: true });
    expect(draw("❯ d f")).toBe("❯ d f\uFDD0");
    send({ text: "  ", raw: true });
    expect(draw("❯ d f")).toBe("❯ d f  \uFDD0");
    send({ keys: ["left"] });
    expect(draw("❯ d f")).toBe("❯ d f \uFDD0");
    expect(send({ text: "\x1b[3~", raw: true })).toBe(true);
    expect(draw("❯ d f")).toBe("❯ d f \uFDD0");

    // 끝 공백 2칸 중 ← 1칸에서 Ctrl+K → 뒤 공백만 삭제돼 공백 1칸 끝으로 이동.
    send({ text: " ", raw: true });
    expect(draw("❯ d f")).toBe("❯ d f  \uFDD0");
    send({ keys: ["left"] });
    expect(draw("❯ d f")).toBe("❯ d f \uFDD0");
    send({ keys: ["ctrl+k"] });
    expect(draw("❯ d f")).toBe("❯ d f \uFDD0");

    // 외부(PC 터미널) 편집이 2초 넘게 지난 뒤 오면 끝 공백도 초기화된다.
    now += 3000;
    expect(draw("❯ d fx")).toBe("❯ d fx\uFDD0");
  });

  test("Backspace 로 뒤 단어를 지워 앞쪽 공백이 드러나면 herdr 가 공백을 잘라도 커서가 공백 칸 수를 유지한다", () => {
    const caret = new InputCaret();
    let now = 1000;
    const draw = (line: string) => caret.decorate(frame(line), undefined, now)[1]!;
    const send = (input: { text?: string; keys?: string[]; raw?: boolean }) => caret.apply(classifyInput(input)!, now);

    // 1) 한 글자씩 지워 앞쪽 공백 1칸이 드러나는 경우: "1322 foo" → "1322 "
    expect(draw("❯\u00a01322 foo\x1b[0m")).toBe("❯\u00a01322 foo\x1b[0m\uFDD0");
    send({ keys: ["backspace"] });
    now += 25;
    expect(draw("❯\u00a01322 fo\x1b[0m")).toBe("❯\u00a01322 fo\x1b[0m\uFDD0");
    send({ keys: ["backspace"] });
    now += 25;
    expect(draw("❯\u00a01322 f\x1b[0m")).toBe("❯\u00a01322 f\x1b[0m\uFDD0");
    send({ keys: ["backspace"] });
    now += 25;
    // herdr pane.read 는 줄 끝 공백을 잘라 "1322" 만 주지만, 실제 터미널에는 공백 1칸이 남아 있다.
    expect(draw("❯\u00a01322\x1b[0m")).toBe("❯\u00a01322\x1b[0m \uFDD0");

    // Backspace 를 1번 더 누르면 남은 공백 1칸이 지워져 커서가 "1322" 바로 뒤에 선다.
    expect(send({ keys: ["backspace"] })).toBe(true);
    expect(draw("❯\u00a01322\x1b[0m")).toBe("❯\u00a01322\x1b[0m\uFDD0");
  });

  test("연속 Backspace·에코 전 Space·다중 공백·Ctrl+W·Delete·Ctrl+K 뒤에도 남은 끝 공백이 정확히 복원된다", () => {
    const caret = new InputCaret();
    let now = 1000;
    const draw = (line: string) => caret.decorate(frame(line), undefined, now)[1]!;
    const send = (input: { text?: string; keys?: string[]; raw?: boolean }) => caret.apply(classifyInput(input)!, now);

    // 1) "1322   mr" 에서 Backspace 2회(mr 삭제) → 앞쪽 공백 3칸이 그대로 드러난다.
    expect(draw("❯ 1322   mr")).toBe("❯ 1322   mr\uFDD0");
    send({ keys: ["backspace"] });
    send({ keys: ["backspace"] });
    now += 25;
    expect(draw("❯ 1322")).toBe("❯ 1322   \uFDD0");
    // 2회 더 지워 공백 1칸으로 정리.
    send({ keys: ["backspace"] });
    send({ keys: ["backspace"] });
    expect(draw("❯ 1322")).toBe("❯ 1322 \uFDD0");

    // 2) "1322 abc" 에서 Backspace 3회 + Space 1회(에코 전) → 중간 에코("1322 ab")를 거쳐 최종 2칸 공백이 된다.
    now += 3000;
    expect(draw("❯ 1322 abc")).toBe("❯ 1322 abc\uFDD0");
    send({ keys: ["backspace"] });
    send({ keys: ["backspace"] });
    send({ keys: ["backspace"] });
    send({ text: " ", raw: true });
    now += 25;
    expect(draw("❯ 1322 ab")).toBe("❯ 1322 ab\uFDD0");
    now += 25;
    expect(draw("❯ 1322")).toBe("❯ 1322  \uFDD0");

    // 3) "1322 한글" 에서 Backspace 3회(한글 2그래핌 + 앞 공백 1칸) → 공백 0칸.
    now += 3000;
    expect(draw("❯ 1322 한글")).toBe("❯ 1322 한글\uFDD0");
    send({ keys: ["backspace"] });
    send({ keys: ["backspace"] });
    send({ keys: ["backspace"] });
    now += 25;
    expect(draw("❯ 1322")).toBe("❯ 1322\uFDD0");

    // 4) Ctrl+W 로 단어 삭제 시 앞 공백이 보존된다.
    now += 3000;
    expect(draw("❯ 1322 foo")).toBe("❯ 1322 foo\uFDD0");
    send({ keys: ["ctrl+w"] });
    now += 25;
    expect(draw("❯ 1322")).toBe("❯ 1322 \uFDD0");

    // 5) "1322 |f" 에서 Delete 1회 → 앞 공백 1칸이 보존된다.
    now += 3000;
    expect(draw("❯ 1322 f")).toBe("❯ 1322 f\uFDD0");
    send({ keys: ["left"] });
    expect(draw("❯ 1322 f")).toBe("❯ 1322 \uFDD0f");
    send({ text: "\x1b[3~", raw: true });
    now += 25;
    expect(draw("❯ 1322")).toBe("❯ 1322 \uFDD0");

    // 6) "1322 |foo" 에서 Ctrl+K → "foo" 만 지워져 공백 1칸이 남고, "1322| foo" 에서 Ctrl+K → 공백 0칸.
    now += 3000;
    expect(draw("❯ 1322 foo")).toBe("❯ 1322 foo\uFDD0");
    send({ keys: ["left"] });
    send({ keys: ["left"] });
    send({ keys: ["left"] });
    send({ keys: ["ctrl+k"] });
    now += 25;
    expect(draw("❯ 1322")).toBe("❯ 1322 \uFDD0");

    now += 3000;
    expect(draw("❯ 1322 foo")).toBe("❯ 1322 foo\uFDD0");
    send({ keys: ["left"] });
    send({ keys: ["left"] });
    send({ keys: ["left"] });
    send({ keys: ["left"] });
    send({ keys: ["ctrl+k"] });
    now += 25;
    expect(draw("❯ 1322")).toBe("❯ 1322\uFDD0");
  });
});

describe("flow 클릭 좌표 역매핑", () => {
  test("blankColumns 로 생략한 빈 열을 undropCol 이 원본 열로 되돌린다", () => {
    const box = [
      `╭${"─".repeat(60)}╮ [-]`,
      `│ [ Submit ]  Clear  9: Default dialog  Close${" ".repeat(16)}│`,
      `╰${"─".repeat(60)}╯`,
    ];
    const drop = blankColumns(box)!;
    expect(drop).not.toBeNull();
    // 앞쪽 "[ Submit ]" 구간(col 2..11)은 그대로 유지된다.
    expect(undropCol(4, drop)).toBe(4);
    // 오른쪽 꼬리 "[-]" 는 drop 으로 생략된 구간을 건너뛰어 원본 열(63)로 복원된다.
    const shownTop = dropColumns(box[0]!, drop);
    const trailStart = shownTop.indexOf("[-]");
    expect(undropCol(trailStart, drop)).toBe(box[0]!.indexOf("[-]"));
    expect(mapFlowCell({ row: 5, col: 0, drop, trailCol: trailStart }, 1, true)).toEqual({
      col: box[0]!.indexOf("[-]") + 2,
      row: 5,
    });
  });

  test("panelLinesMapped 가 이어 붙인 다음 줄의 좌표도 각 원본 행·열로 역매핑한다", () => {
    const box = [
      `╭${"─".repeat(22)}╮`,
      "│ alpha beta gamma del │",
      "│ epsilon zeta         │",
      `╰${"─".repeat(22)}╯`,
    ];
    const res = panelLinesMapped(box);
    expect(res.lines[2]).toBeNull();
    const joined = res.joins.get(1);
    expect(joined).toBeDefined();
    expect(joined!.length).toBe(1);
    const j = joined![0]!;
    const segs = [
      { startCol: 0, row: 10, col: 0, srcCol: 0 },
      { startCol: j.startCol, row: 11, col: 0, srcCol: j.srcCol },
    ];
    // 첫 줄의 'a' (col 2 -> 1-based 3)
    expect(mapFlowCell({ row: 10, col: 0, segs }, 2)).toEqual({ col: 3, row: 10 });
    // 이어 붙인 둘째 줄의 'e' (원본 row 11, col 2 -> 1-based 3)
    expect(mapFlowCell({ row: 10, col: 0, segs }, j.startCol)).toEqual({ col: 3, row: 11 });
    // 이어 붙인 둘째 줄의 'z' (원본 row 11, col 10 -> 1-based 11)
    expect(mapFlowCell({ row: 10, col: 0, segs }, j.startCol + 8)).toEqual({ col: 11, row: 11 });
  });

  test("stackPanes 와 liftSideBoxes 가 재정렬한 오른쪽 창의 열 오프셋과 행 번호를 보존한다", () => {
    const screen = Array.from({ length: 12 }, (_, i) => `${`left ${i}`.padEnd(25)}│${` right ${i}`.padEnd(25)}`);
    const origins: Array<{ row: number; col: number }> = [];
    const stacked = stackPanes(screen, origins);
    expect(stacked).not.toBeNull();
    // 오른쪽 창 첫 줄(원본 row 1, 구분선 col 25 다음인 col 26 시작)이 맨 위에 놓인다.
    expect(origins[0]).toEqual({ row: 1, col: 26 });
    expect(mapFlowCell(origins[0]!, 1)).toEqual({ col: 28, row: 1 });
    // 합성 구분선은 row 0 이므로 클릭 불가(null)
    expect(origins[12]).toEqual({ row: 0, col: 0 });
    expect(mapFlowCell(origins[12]!, 0)).toBeNull();
    // 왼쪽 창 첫 줄(원본 row 1, col 0)
    expect(origins[13]).toEqual({ row: 1, col: 0 });

    const sideScreen = [
      `${"item 1".padEnd(25)}╭──────────╮`,
      `${"item 2".padEnd(25)}│ preview  │`,
      `${"item 3".padEnd(25)}╰──────────╯`,
    ];
    const sideOrigins = sideScreen.map((_, i) => ({ row: i + 1, col: 0 }));
    liftSideBoxes(sideScreen, sideOrigins);
    expect(sideOrigins[1]).toEqual({ row: 2, col: 25 });
    expect(mapFlowCell(sideOrigins[1]!, 2)).toEqual({ col: 28, row: 2 });
    expect(sideOrigins[3]).toEqual({ row: 1, col: 0 });
  });
});

describe("applySgr 와 plainText", () => {
  test("applySgr 은 입력 스타일을 변형하지 않고 복합 SGR 파라미터를 정확히 적용한다", () => {
    const base = { fg: "rgb(10,20,30)", dim: true };
    const next = applySgr(base, [1, 38, 2, 255, 128, 64, 48, 5, 235, 4]);
    expect(base).toEqual({ fg: "rgb(10,20,30)", dim: true });
    expect(next).toEqual({
      fg: "rgb(255,128,64)",
      bg: "rgb(38,38,38)",
      bold: true,
      dim: true,
      underline: true,
    });
    const reset = applySgr(next, [0, 3, 22]);
    expect(reset).toEqual({ italic: true, bold: false, dim: false });
    // 변경이 없는 파라미터는 입력 객체를 복사하지 않고 그대로 돌려준다.
    expect(applySgr(base, [999])).toBe(base);
  });

  test("plainText 는 ANSI 코드·커서 표식·kitty 이미지 자리표시를 평문화한다", () => {
    expect(plainText("\x1b[1;38;2;255;0;0mhello\x1b[0m\uFDD0")).toBe("hello");
    expect(plainText("\u{10EEEE}\u0305\u0305\u{10EEEE}\u0305abc")).toBe("  abc");
    expect(plainText("plain text")).toBe("plain text");
  });
});

describe("TermKeys 한글 IME 연속 코드 에코 차단", () => {
  type FakeIme = {
    value: string;
    dispatch: (type: string, event: Record<string, unknown>) => void;
  };

  function makeHarness() {
    const sent: Array<{ paneId: string; text?: string; keys?: string[]; raw?: boolean }> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const keys = new TermKeys(() => "w1:p1");
    const ime = keys.ime as unknown as FakeIme;
    const keydown = (init: Partial<KeyboardEvent>) => {
      ime.dispatch("keydown", {
        key: "",
        code: "",
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        metaKey: false,
        isComposing: false,
        preventDefault: () => {},
        stopPropagation: () => {},
        ...init,
      });
    };
    const restore = () => {
      globalThis.fetch = origFetch;
    };
    return { keys, ime, sent, keydown, restore };
  }

  test("한글 IME 중 ctrl+x x 뒤 input·compositionend 자모(ㅌ)가 누수되지 않고 2회 연속 닫기가 유지된다", async () => {
    const { ime, sent, keydown, restore } = makeHarness();
    try {
      // 1회차 ctrl+x, x (한글 IME Process 상태)
      keydown({ key: "Process", code: "KeyX", ctrlKey: true });
      keydown({ key: "Process", code: "KeyX" });
      ime.dispatch("compositionstart", {});
      ime.value = "ㅌ";
      ime.dispatch("input", { isComposing: true, data: "ㅌ" });
      // input 에서 입력란을 비운 뒤 compositionend 가 뒤따라 와도 ㅌ 를 보내지 않는다.
      ime.dispatch("compositionend", { data: "ㅌ" });

      // 2회차 ctrl+x, x (1회차 자모가 뒤늦게 다음 키에 겹쳐도 차단)
      keydown({ key: "Process", code: "KeyX", ctrlKey: true });
      keydown({ key: "Process", code: "KeyX" });
      ime.dispatch("compositionstart", {});
      ime.value = "ㅌ";
      ime.dispatch("input", { isComposing: true, data: "ㅌ" });
      // 2회차 직전 compositionend 가 지연돼 다음 ctrl+x, x 사이에 도착하는 경우도 재현한다.
      keydown({ key: "Process", code: "KeyX", ctrlKey: true });
      keydown({ key: "Process", code: "KeyX" });
      ime.dispatch("compositionend", { data: "ㅌ" });
      ime.dispatch("compositionstart", {});
      ime.value = "ㅌ";
      ime.dispatch("input", { isComposing: true, data: "ㅌ" });
      ime.dispatch("compositionend", { data: "ㅌ" });

      // 이후 일반 한글 입력은 정상 전송된다.
      ime.dispatch("compositionstart", {});
      ime.value = "가";
      ime.dispatch("input", { isComposing: true, data: "가" });
      ime.dispatch("compositionend", { data: "가" });

      await new Promise((r) => setTimeout(r, 20));
      expect(sent).toEqual([
        { paneId: "w1:p1", keys: ["ctrl+x"] },
        { paneId: "w1:p1", text: "x", raw: true },
        { paneId: "w1:p1", keys: ["ctrl+x"] },
        { paneId: "w1:p1", text: "x", raw: true },
        { paneId: "w1:p1", keys: ["ctrl+x"] },
        { paneId: "w1:p1", text: "x", raw: true },
        { paneId: "w1:p1", text: "가", raw: true },
      ]);
    } finally {
      restore();
    }
  });

  test("두벌식 자모(ㅌ)가 keydown 으로 직접 들어오는 환경에서도 후속 에코를 버린다", async () => {
    const { ime, sent, keydown, restore } = makeHarness();
    try {
      keydown({ key: "ㅌ", code: "KeyX", ctrlKey: true });
      keydown({ key: "ㅌ", code: "KeyX" });
      ime.value = "ㅌ";
      ime.dispatch("input", { isComposing: false, data: "ㅌ" });

      await new Promise((r) => setTimeout(r, 20));
      expect(sent).toEqual([
        { paneId: "w1:p1", keys: ["ctrl+x"] },
        { paneId: "w1:p1", text: "x", raw: true },
      ]);
    } finally {
      restore();
    }
  });

  test("모바일 클립보드 칩 등 beforeinput·input 으로 긴 글이 들어와도 raw 대신 붙여넣기 경로로 보내고 파일 전환 알림을 전파한다", async () => {
    const origFetch = globalThis.fetch;
    const sent: Array<Record<string, unknown>> = [];
    const converted: Array<{ name: string; size: number }> = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response(JSON.stringify({ ok: true, convertedFile: { name: "pasted-terminal.txt", size: 24000 } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const keys = new TermKeys(() => "w1:p1");
    keys.onConvertedFile = (info) => converted.push(info);
    const ime = keys.ime as unknown as FakeIme;
    const bigLog = "06:38:42 · Gemini: 다 말함\n".repeat(200);
    try {
      let prevented = false;
      ime.dispatch("beforeinput", {
        isComposing: false,
        inputType: "insertFromPaste",
        data: bigLog,
        preventDefault: () => {
          prevented = true;
        },
      });
      expect(prevented).toBe(true);

      // beforeinput 에서 data 가 비어 통과한 경우 input 폴백에서도 raw:true 가 아닌 text 로 보낸다.
      ime.value = bigLog;
      ime.dispatch("input", { isComposing: false, data: null });

      await new Promise((r) => setTimeout(r, 20));
      expect(sent).toEqual([
        { paneId: "w1:p1", text: bigLog },
        { paneId: "w1:p1", text: bigLog },
      ]);
      expect(converted).toEqual([
        { name: "pasted-terminal.txt", size: 24000 },
        { name: "pasted-terminal.txt", size: 24000 },
      ]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("ClickGate", () => {
  const at = (x: number, y: number, o: Partial<{ id: number; button: number; primary: boolean; touch: boolean; selected: boolean }> = {}) => ({
    id: 1,
    x,
    y,
    button: 0,
    primary: true,
    touch: false,
    selected: false,
    ...o,
  });
  /** 누르고 떼기 한 번. mousedown 의 detail 도 준다. */
  const click = (g: InstanceType<typeof ClickGate>, x: number, y: number, now: number, detail = 1, sel: { down?: boolean; up?: boolean } = {}) => {
    const clear = g.press(at(x, y, { selected: sel.down ?? false }));
    g.count(detail);
    return { clear, sent: g.release(at(x, y, { selected: sel.up ?? false }), now) };
  };

  test("한 번 누르면 보낸다, 끌면 보내지 않는다", () => {
    const g = new ClickGate();
    expect(click(g, 100, 100, 0).sent).toBe(true);
    g.press(at(100, 100));
    expect(g.release(at(120, 100), 1000)).toBe(false);
  });

  test("빠른 두 번째 누름은 버린다(앱의 더블클릭은 낱말 복사일 뿐)", () => {
    const g = new ClickGate();
    expect(click(g, 100, 100, 0).sent).toBe(true);
    // 두 번째 누름: 브라우저가 낱말을 골라 둔다(detail 2, 뗄 때 선택이 있다).
    expect(click(g, 100, 100, 120, 2, { up: true }).sent).toBe(false);
  });

  test("더블클릭이 고른 낱말은 다음 누름에서 지우고 그 누름은 보낸다", () => {
    const g = new ClickGate();
    click(g, 100, 100, 0);
    click(g, 100, 100, 120, 2, { up: true });
    // 다른 단추를 누른다 — 낱말이 아직 골라져 있다.
    const next = click(g, 300, 100, 900, 1, { down: true });
    expect(next.clear).toBe(true);
    expect(next.sent).toBe(true);
  });

  test("끌어 고른 글을 푸는 첫 누름은 여전히 버린다", () => {
    const g = new ClickGate();
    // 끌어서 고른다(detail 1, 움직임).
    g.press(at(100, 100));
    g.count(1);
    expect(g.release(at(200, 100, { selected: true }), 0)).toBe(false);
    const next = click(g, 300, 100, 900, 1, { down: true });
    expect(next.clear).toBe(false);
    expect(next.sent).toBe(false);
    // 그다음은 보낸다.
    expect(click(g, 300, 100, 2000).sent).toBe(true);
  });

  test("오른쪽 누름(복사 메뉴)은 더블클릭이 고른 낱말을 남긴다", () => {
    const g = new ClickGate();
    click(g, 100, 100, 0);
    click(g, 100, 100, 120, 2, { up: true });
    expect(g.press(at(100, 100, { button: 2, selected: true }))).toBe(false);
    g.release(at(100, 100, { button: 2, selected: true }), 500);
    // 복사한 뒤의 왼쪽 누름은 여전히 낱말을 지우고 보낸다.
    const next = click(g, 300, 100, 900, 1, { down: true });
    expect(next).toEqual({ clear: true, sent: true });
  });

  test("손가락 두 번 두드리기는 둘 다 보낸다", () => {
    const g = new ClickGate();
    const tap = (now: number) => {
      g.press(at(100, 100, { touch: true }));
      return g.release(at(102, 101, { touch: true }), now);
    };
    expect(tap(0)).toBe(true);
    expect(tap(150)).toBe(true);
  });
});

describe("HoverSender", () => {
  test("칸이 바뀔 때만 보내고, 보내는 동안 움직인 것은 마지막 칸 하나로 모은다", async () => {
    const sent: string[] = [];
    let finish: (() => void) | undefined;
    const h = new HoverSender((col, row) => {
      sent.push(`${col};${row}`);
      return new Promise<void>((r) => (finish = r));
    });
    h.move(10, 5);
    h.move(10, 5);
    h.move(11, 5);
    h.move(12, 5);
    h.move(13, 6);
    expect(sent).toEqual(["10;5"]);
    finish!();
    await Promise.resolve();
    await Promise.resolve();
    expect(sent).toEqual(["10;5", "13;6"]);
    finish!();
    await Promise.resolve();
    await Promise.resolve();
    h.move(13, 6);
    expect(sent).toEqual(["10;5", "13;6"]);
  });

  test("화면을 떠났다 들어오면 같은 칸도 다시 보내고, 못 보낸 칸은 다음 움직임에 다시 보낸다", async () => {
    const sent: string[] = [];
    let fail = false;
    const h = new HoverSender((col, row) => {
      sent.push(`${col};${row}`);
      return fail ? Promise.reject(new Error("x")) : Promise.resolve();
    });
    h.move(1, 1);
    await new Promise((r) => setTimeout(r, 0));
    h.reset();
    h.move(1, 1);
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toEqual(["1;1", "1;1"]);
    fail = true;
    h.move(2, 2);
    await new Promise((r) => setTimeout(r, 0));
    fail = false;
    h.move(2, 2);
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toEqual(["1;1", "1;1", "2;2", "2;2"]);
  });
});

describe("OpenCode 화면 분류", () => {
  test("배경색으로만 구분된 오른쪽 사이드바를 stackPanes 가 위아래로 쌓고 배경을 걷는다", () => {
    const padLeft = (text: string) => text + " ".repeat(Math.max(0, 40 - text.length));
    const padRight = (text: string) => `\x1b[0m\x1b[48;2;238;238;238m${text}${" ".repeat(Math.max(0, 24 - text.length))}\x1b[0m`;
    const lines: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      const left = i === 1 ? "  ┃  hi" : i === 10 ? "  ~/repo   ctrl+p commands" : "";
      const right = i === 1 ? "  Greeting" : i === 2 ? "  Context" : i === 10 ? "  ~/repo" : "";
      lines.push(`\x1b[0m${padLeft(left)}${padRight(right)}`);
    }
    const origins: Array<{ row: number; col: number }> = [];
    const stacked = stackPanes(lines, origins);
    expect(stacked).not.toBeNull();
    const texts = stacked!.map((l) => plainText(l).trim());
    // 오른쪽 사이드바 내용이 위에 오고, 구분선 아래에 왼쪽 메인 창이 이어진다.
    const sepIdx = texts.findIndex((t) => t.startsWith("───"));
    expect(sepIdx).toBeGreaterThan(0);
    expect(texts.slice(0, sepIdx).join("\n")).toContain("Greeting");
    expect(texts.slice(0, sepIdx).join("\n")).toContain("Context");
    // 오른쪽 사이드바의 배경색이 걷혔는지 확인한다.
    expect(stacked![0]).not.toContain("\x1b[48;2;238;238;238m");
    // 왼쪽 하단 상태줄에 오른쪽 사이드바 경로가 섞이지 않는다.
    const bottomLeft = texts[texts.length - 2]!;
    expect(bottomLeft).toBe("~/repo   ctrl+p commands");
    // 오른쪽 사이드바 첫 줄의 원본 열 오프셋이 40 으로 보존된다.
    expect(origins[0]).toEqual({ row: 2, col: 40 });
  });

  test("OpenCode 입력창의 반블록 바닥(╹▀▀▀…)은 배너로 오인되지 않고 하단 상태줄 시작을 잡는다", () => {
    const input = [
      "  ┃",
      "  ┃  이거 입력창은 왜 이러냐..",
      "  ┃",
      "  ┃  Build auto · Muse Ember 1.1 (free) OpenRouter · max",
      `  ╹${"▀".repeat(60)}`,
      "  ~/dev/git-repo/aladin-ebook            15.8K (2%) · $0.00  ctrl+p commands",
    ];
    expect(bannerRanges(input.map((text) => ({ text, bgLogo: false })), input.length)).toEqual([]);
    expect(footerStart(input)).toBe(5);
  });
});

describe("제자리 줄 갱신(patchLine·matchRows)", () => {
  test("진행 띠 경과 시간만 1초 바뀔 때 줄 요소와 앞쪽 한글 조각은 건드리지 않고 끝 텍스트 노드만 갱신한다", () => {
    const line1 = " \x1b[0m\x1b[38;2;50;100;235m▶ \x1b[0m\x1b[38;2;33;33;33m스킬 문서 보강, 커밋 갱신, 프레임 검사 비교\x1b[0m\x1b[38;2;120;120;120m · 1m 7s\x1b[0m";
    const line2 = " \x1b[0m\x1b[38;2;50;100;235m▶ \x1b[0m\x1b[38;2;33;33;33m스킬 문서 보강, 커밋 갱신, 프레임 검사 비교\x1b[0m\x1b[38;2;120;120;120m · 1m 8s\x1b[0m";
    const row = renderLine(line1, {}, true);
    const divBefore = row.node;
    const spaceNode = divBefore.childNodes[0];
    const arrowSpan = divBefore.childNodes[1];
    const koreanSpan = divBefore.childNodes[2];
    const koreanFirstGlyph = koreanSpan?.firstChild;
    const timerSpan = divBefore.childNodes[3];
    const timerTextNode = timerSpan?.firstChild;

    const patched = patchLine(row, line2, {}, true);
    expect(patched).toBe(row);
    expect(patched.node).toBe(divBefore);
    expect(patched.node.childNodes[0]).toBe(spaceNode);
    expect(patched.node.childNodes[1]).toBe(arrowSpan);
    expect(patched.node.childNodes[2]).toBe(koreanSpan);
    expect(patched.node.childNodes[2]?.firstChild).toBe(koreanFirstGlyph);
    expect(patched.node.childNodes[3]).toBe(timerSpan);
    expect(patched.node.childNodes[3]?.firstChild).toBe(timerTextNode);
    expect(patched.text).toBe(" ▶ 스킬 문서 보강, 커밋 갱신, 프레임 검사 비교 · 1m 8s");
    expect(patched.node.textContent).toBe(" ▶ 스킬 문서 보강, 커밋 갱신, 프레임 검사 비교 · 1m 8s");
  });

  test("스피너 줄의 점과 시간이 함께 바뀌어도 중간 조각은 유지되고, 뒤에 조각이 붙었다 떨어져도 앞 조각이 보존된다", () => {
    const s1 = "\x1b[0m\x1b[38;2;50;100;235m●··\x1b[0m\x1b[38;2;33;33;33m Running…\x1b[0m\x1b[38;2;120;120;120m  39m 41s · low\x1b[0m";
    const s2 = "\x1b[0m\x1b[38;2;50;100;235m·●·\x1b[0m\x1b[38;2;33;33;33m Running…\x1b[0m\x1b[38;2;120;120;120m  39m 42s · low\x1b[0m";
    const s3 = `${s2}\x1b[38;2;120;120;120m · bun 14%\x1b[0m`;
    const row = renderLine(s1, {}, true);
    const dotsSpan = row.node.childNodes[0];
    const runningSpan = row.node.childNodes[1];
    const timeSpan = row.node.childNodes[2];
    const timeText = timeSpan?.firstChild;

    patchLine(row, s2, {}, true);
    expect(row.node.childNodes[0]).toBe(dotsSpan);
    expect(row.node.childNodes[1]).toBe(runningSpan);
    expect(row.node.childNodes[2]).toBe(timeSpan);
    expect(row.node.childNodes[2]?.firstChild).toBe(timeText);
    expect(row.node.textContent).toBe("·●· Running…  39m 42s · low");

    patchLine(row, s3, {}, true);
    expect(row.node.childNodes[0]).toBe(dotsSpan);
    expect(row.node.childNodes[1]).toBe(runningSpan);
    expect(row.node.childNodes[2]).toBe(timeSpan);
    expect(row.node.childNodes.length).toBe(4);
    expect(row.node.textContent).toBe("·●· Running…  39m 42s · low · bun 14%");

    patchLine(row, s2, {}, true);
    expect(row.node.childNodes[0]).toBe(dotsSpan);
    expect(row.node.childNodes[1]).toBe(runningSpan);
    expect(row.node.childNodes.length).toBe(3);
    expect(row.node.textContent).toBe("·●· Running…  39m 42s · low");
  });

  test("빈 줄·가로선(.rule) 전환과 matchRows 의 같은 자리 패치·스크롤 시프트 보호가 정확히 동작한다", () => {
    const empty = renderLine("", {}, true);
    expect(empty.node.textContent).toBe("\u200b");
    expect(empty.text).toBe("");

    patchLine(empty, "──────────", {}, true);
    expect(empty.node.classList.contains("rule")).toBe(true);
    expect(empty.text).toBe("──────────");

    patchLine(empty, "", {}, true);
    expect(empty.node.classList.contains("rule")).toBe(false);
    expect(empty.node.textContent).toBe("\u200b");
    expect(empty.text).toBe("");

    const initial = [
      "\x1b[38;2;33;33;33m고정 줄 A\x1b[0m",
      "\x1b[38;2;33;33;33m진행 줄\x1b[0m\x1b[38;2;120;120;120m · 1m 7s\x1b[0m",
      "\x1b[38;2;33;33;33m고정 줄 B\x1b[0m",
    ];
    const first = matchRows([], initial, {}, false);
    const fixedA = first.rows[0]!.node;
    const progressDiv = first.rows[1]!.node;
    const progressLabel = progressDiv.childNodes[0];
    const fixedB = first.rows[2]!.node;

    const tick = [
      initial[0]!,
      "\x1b[38;2;33;33;33m진행 줄\x1b[0m\x1b[38;2;120;120;120m · 1m 8s\x1b[0m",
      initial[2]!,
    ];
    const second = matchRows(first.rows, tick, {}, false);
    expect(second.same).toBe(true);
    expect(second.patched).toBe(true);
    expect(second.rows[0]!.node).toBe(fixedA);
    expect(second.rows[1]!.node).toBe(progressDiv);
    expect(second.rows[1]!.node.childNodes[0]).toBe(progressLabel);
    expect(second.rows[2]!.node).toBe(fixedB);
    expect(second.rows[1]!.node.textContent).toBe("진행 줄 · 1m 8s");
  });

  test("patchLine 에서 Kitty 이미지 자리표시자의 chunk 가 같고 색(이미지 ID)만 바뀌어도 data-img-id 를 갱신한다", () => {
    const origCreate = document.createElement;
    document.createElement = ((tag: string) => {
      const el = origCreate.call(document, tag) as HTMLElement & { _attrs?: Record<string, string> };
      const attrs: Record<string, string> = {};
      el.setAttribute = (k: string, v: string) => {
        attrs[k] = v;
      };
      el.getAttribute = (k: string) => attrs[k] ?? null;
      return el;
    }) as typeof document.createElement;
    try {
      const cell = "\u{10EEEE}\u0305\u0305\u{10EEEE}\u0305";
      const line1 = `\x1b[38;2;1;2;3m${cell}\x1b[0m`;
      const line2 = `\x1b[38;2;4;5;6m${cell}\x1b[0m`;
      const row = renderLine(line1, {}, false);
      const spanBefore = row.node.childNodes[0] as HTMLElement;
      const imgBefore = spanBefore.firstChild as HTMLElement;
      expect(imgBefore.getAttribute("data-img-id")).toBe("rgb(1,2,3)");

      const patched = patchLine(row, line2, {}, false);
      expect(patched).toBe(row);
      const imgAfter = (patched.node.childNodes[0] as HTMLElement).firstChild as HTMLElement;
      expect(imgAfter.getAttribute("data-img-id")).toBe("rgb(4,5,6)");
    } finally {
      document.createElement = origCreate;
    }
  });
});

describe("클라이언트 성능 최적화 회귀 검증(term.ts)", () => {
  test("stackBgSidebar 사전 필터는 diff·코드블록·인라인 강조 화면에서 scanBgEdge 없이 조기 탈출한다", () => {
    const caches = createStackPaneCaches();
    // 1) 줄 맨 앞부터 배경색이 깔린 diff 줄 12줄
    const fullDiff = Array.from({ length: 12 }, (_, i) => `\x1b[0m\x1b[38;2;150;255;150m\x1b[48;2;20;60;20m+ const value${i} = ${i};            \x1b[0m`);
    expect(stackPanes(fullDiff, undefined, caches)).toBeNull();
    expect(caches.bgPaneLines.size).toBe(0);

    // 2) 줄 중간에 배경 강조 후 \x1b[0m·\x1b[49m 으로 닫히고 뒤에 글자·공백이 이어지는 줄 12줄
    const inlineBg = Array.from(
      { length: 12 },
      (_, i) => `${`  const item${i} = `.padEnd(28)}\x1b[48;2;80;40;40mchanged\x1b[${i % 2 === 0 ? "0" : "49"}m  trailing ${i}`,
    );
    expect(stackPanes(inlineBg, undefined, caches)).toBeNull();
    expect(caches.bgPaneLines.size).toBe(0);

    // 3) 실제 OpenCode 배경 사이드바(내부 전경색 변경 및 꼬리 SGR 없음 혼재)는 정상 분리하고 캐시에 기록한다
    const padLeft = (text: string) => text + " ".repeat(Math.max(0, 40 - text.length));
    const sidebar = Array.from({ length: 12 }, (_, i) => {
      const left = i === 1 ? "  ┃  hello" : "";
      const label = `  Side ${i}`;
      const pad = " ".repeat(Math.max(0, 24 - label.length));
      const right = i % 2 === 0
        ? `\x1b[48;2;238;238;238m\x1b[38;2;60;60;60m${label}\x1b[39m${pad}\x1b[0m`
        : `\x1b[48;2;238;238;238m${label}${pad}`;
      return `\x1b[0m${padLeft(left)}${right}`;
    });
    const otherCaches = createStackPaneCaches();
    const stacked = stackPanes(sidebar, undefined, caches);
    expect(stacked).not.toBeNull();
    expect(caches.bgPaneLines.size).toBeGreaterThan(0);
    // 인스턴스별 캐시는 서로 격리된다.
    expect(otherCaches.bgPaneLines.size).toBe(0);
  });

  test("renderLine·patchLine 평문 누적이 plainText 와 일치하고 keepRuns=false 면 runs 를 보관하지 않는다", () => {
    const cases = [
      "plain ascii line 12345",
      "\x1b[1;38;2;255;0;0mhello\x1b[0m\uFDD0 world",
      "\x1b[38;2;10;20;30m\u{10EEEE}\u0305\u0305\u{10EEEE}\u0305이미지 뒤 글\x1b[0m",
      "",
    ];
    for (const raw of cases) {
      const kept = renderLine(raw, {}, false);
      expect(kept.text).toBe(plainText(raw));
      expect(kept.runs).toBeDefined();

      const lean = renderLine(raw, {}, false, false);
      expect(lean.text).toBe(plainText(raw));
      expect(lean.runs).toBeUndefined();

      const patched = patchLine(kept, `${raw}!`, {}, false);
      expect(patched.text).toBe(plainText(`${raw}!`));
    }
  });

  test("rawDisplayCols ASCII 빠른 경로가 한글·이모지·VS16·결합문자·ZWSP 를 정확히 센다", () => {
    expect(rawDisplayCols("hello world   ")).toBe(14);
    expect(rawDisplayCols("a\u200bb")).toBe(2);
    expect(rawDisplayCols("한글ab")).toBe(6);
    expect(rawDisplayCols("⚠️ ok ✅")).toBe(8);
    expect(rawDisplayCols("e\u0301x")).toBe(2);
    expect(rawDisplayCols("🚀1")).toBe(3);
  });

  test("플랜 승인 대화상자(비표 글 상자)는 boxForm 에서 table=false 이고 FRAME_TRAILED 꼬리를 뺀 원래 상자 폭(rawCols)을 보존한다", () => {
    const inner = 99;
    const bar = "─".repeat(inner);
    const padRow = (content: string) => {
      const cols = rawDisplayCols(plainText(content));
      return ` \x1b[34m│\x1b[0m ${content}${" ".repeat(Math.max(0, inner - 1 - cols))}\x1b[34m│\x1b[0m`;
    };
    const raw = [
      ` \x1b[34m╭${bar}╮\x1b[0m [-]`,
      padRow("\x1b[1m1.4.0 릴리즈 + 운영 서버 반영\x1b[0m"),
      padRow("The plan is ready. Proceed with it?"),
      padRow(""),
      padRow("\x1b[1m[ 1: Approve and start ]\x1b[0m  2 : ⊞ View plan"),
      ` \x1b[34m╰${bar}╯\x1b[0m`,
    ];
    const group = raw.map((line) => ({ line, text: plainText(line) }));
    const form = boxForm(group);
    expect(form.table).toBe(false);
    // blankColumns 가 긴 공백을 줄여 cols 는 작아지지만, rawCols 는 [-] 를 뺀 원래 상자 폭(102)을 유지한다.
    expect(form.cols).toBeLessThan(60);
    expect(form.rawCols).toBe(102);

    const mapped = panelLinesMapped(raw, form.lines ?? undefined);
    expect(mapped.lines).toHaveLength(6);
    // 윗줄 ╭───╮ [-] 는 .tl.trailed 로 분리되고, 본문과 아래 테두리는 .tl.panel(.hang/.flowed|.run/.edge)로 그려진다.
    const top = renderPanel(mapped.lines[0]!, {});
    expect(top.node.className).toBe("tl trailed");
    const boldRow = renderPanel(mapped.lines[4]!, {});
    expect(boldRow.node.className).toBe("tl panel");
    expect([...boldRow.node.children].map((c) => c.className)).toEqual(["hang", "flowed", "edge"]);
    const bottom = renderPanel(mapped.lines[5]!, {});
    expect(bottom.node.className).toBe("tl panel");
    expect([...bottom.node.children].map((c) => c.className)).toEqual(["hang", "run", "edge"]);
  });

  test("상자 테두리 안의 Kitty 인라인 이미지 줄들은 panelLinesMapped 에서 한 줄로 병합되지 않고 행마다 보존된다", () => {
    const IMAGE_CELL = "\u{10EEEE}";
    const rowChars = ["\u0305", "\u030D", "\u030E", "\u0310", "\u0312", "\u033D", "\u033E", "\u033F"];
    const raw = [
      "  \x1b[0m\x1b[38;2;120;120;120m╭─────────────────────────╮\x1b[0m",
      ...rowChars.map((r) => `  \x1b[0m\x1b[38;2;120;120;120m│\x1b[0m\x1b[38;2;21;254;179m${`${IMAGE_CELL}${r}\u0305`.repeat(25)}\x1b[0m\x1b[38;2;120;120;120m│\x1b[0m`),
      "  \x1b[0m\x1b[38;2;120;120;120m╰─────────────────────────╯\x1b[0m",
    ];
    const group = raw.map((line) => ({ line, text: plainText(line) }));
    const form = boxForm(group);
    expect(form.table).toBe(false);
    expect(form.drop).toBeNull();

    const mapped = panelLinesMapped(raw, form.lines ?? undefined);
    expect(mapped.lines).toHaveLength(10);
    expect(mapped.lines.every((l) => l !== null)).toBe(true);
    expect(mapped.joins.size).toBe(0);

    const imgRow = renderPanel(mapped.lines[1]!, {});
    expect(imgRow.node.className).toBe("tl panel");
    expect([...imgRow.node.children].map((c) => c.className)).toEqual(["hang", "flowed", "edge"]);
  });

  test("InputCaret.decorate 사전 스캔 재사용이 한 줄·여러 줄·좌우 이동·끝 공백·숨김에서 markInput 과 동치다", () => {
    const rule = "─".repeat(60);
    const caret = new InputCaret();
    let now = 2000;
    const single = [rule, "❯\u00a0hello world", rule];
    expect(caret.decorate(single, undefined, now)).toEqual(markInput(single, 0, 0));

    // ← 3번 이동: stops 수집이 필요한 경로에서도 사전 스캔을 재사용하며 markInput(single, 3) 과 일치한다.
    caret.apply({ kind: "left" }, now);
    caret.apply({ kind: "left" }, now);
    caret.apply({ kind: "left" }, now);
    expect(caret.decorate(single, undefined, now)).toEqual(markInput(single, 3, 0));

    // 끝으로 이동 후 스페이스 2칸 + ← 1칸.
    caret.apply({ kind: "end" }, now);
    caret.apply({ kind: "space", count: 2 }, now);
    caret.apply({ kind: "left" }, now);
    expect(caret.decorate(single, undefined, now)).toEqual(markInput(single, 1, 2));

    // 여러 줄 입력에서 ← 이동과 vertical(숨김) 전환.
    const multi = [rule, "❯\u00a0first line", "  second", rule];
    now += 2000; // 외부 변경 취급으로 오프셋 초기화
    expect(caret.decorate(multi, undefined, now)).toEqual(markInput(multi, 0, 0));
    for (let i = 0; i < 8; i += 1) caret.apply({ kind: "left" }, now);
    expect(caret.decorate(multi, undefined, now)).toEqual(markInput(multi, 8, 0));
    caret.apply({ kind: "vertical" }, now);
    expect(caret.decorate(multi, undefined, now)).toEqual(multi);
  });

  test("findSplitRegion 캐시(paneLines 공유·splitMemo)는 비캐시 판정과 동치이며 무관한 줄 변경 시 결과를 재사용한다", () => {
    const caches = createStackPaneCaches();

    // 1) 분할이 아닌 표(세로선 │ 가 minRows 이상이지만 ┬ 이음매로 분할 제외).
    const tableBase = [
      `╭${"─".repeat(25)}┬${"─".repeat(25)}╮`,
      ...Array.from({ length: 10 }, (_, i) => `│ ${`colA-${i}`.padEnd(23)} │ ${`colB-${i}`.padEnd(23)} │`),
      `╰${"─".repeat(25)}┴${"─".repeat(25)}╯`,
      "⠋ 작업 중 (11s)",
    ];
    expect(findSplitRegion(tableBase, 0, caches)).toBeNull();
    expect(findSplitRegion(tableBase, 0)).toBeNull();
    const paneLinesRef = caches.paneLines;
    expect(paneLinesRef.size).toBeGreaterThan(0);

    // 무관한 스피너 줄만 바뀐 다음 틱: 캐시된 null 판정을 그대로 재사용해 paneLines 를 다시 만들지 않는다.
    const tableTick = [...tableBase.slice(0, -1), "⠙ 작업 중 (12s)"];
    expect(findSplitRegion(tableTick, 0, caches)).toBeNull();
    expect(caches.paneLines).toBe(paneLinesRef);

    // 2) 실제 세로 분할 화면(좌·우 28칸, 10줄 + 아래 입력창).
    const makeSplit = (right0: string, prompt: string, top = "header") => [
      top,
      ...Array.from({ length: 10 }, (_, i) => `${`left line ${i}`.padEnd(28)}│${i === 0 ? right0.padEnd(28) : `right line ${i}`.padEnd(28)}`),
      "─".repeat(57),
      prompt,
    ];
    const s1 = makeSplit("right line 0", "❯ hi");
    const r1 = findSplitRegion(s1, 0, caches);
    const r1Plain = findSplitRegion(s1, 0);
    expect(r1).toEqual(r1Plain);
    expect(r1).not.toBeNull();

    // 분할 구간 바깥(입력창)만 바뀌면 직전 SplitRegion 참조를 그대로 재사용한다.
    const s2 = makeSplit("right line 0", "❯ hi!");
    const r2 = findSplitRegion(s2, r1!.col, caches);
    expect(r2).toEqual(findSplitRegion(s2, r1!.col));
    const r2Again = findSplitRegion(makeSplit("right line 0", "❯ hi!!"), r1!.col, caches);
    expect(r2Again).toBe(r2);

    // 분할 구간 안의 줄이 바뀌면 pairs 를 새로 계산해 비캐시 결과와 일치시킨다.
    const s3 = makeSplit("right CHANGED", "❯ hi!!");
    const r3 = findSplitRegion(s3, r1!.col, caches);
    expect(r3).toEqual(findSplitRegion(s3, r1!.col));
    expect(r3).not.toBe(r2);
    expect(r3!.pairs[0]![1]).toContain("right CHANGED");

    // 분할 구간 바로 위(start - 1)에 표 이음매 ┬ 가 생기면 즉시 무효화되어 null 을 돌려준다.
    const s4 = makeSplit("right CHANGED", "❯ hi!!", `${"─".repeat(28)}┬${"─".repeat(28)}`);
    expect(findSplitRegion(s4, r1!.col, caches)).toBeNull();
    expect(findSplitRegion(s4, r1!.col)).toBeNull();
  });

  test("sameLineMetrics 는 동일 칸 수 스피너 치환만 불변으로 판정하고 길이·공백·클래스 변동은 보수적으로 감지한다", () => {
    // 같은 길이·칸 수 스피너/초 변경 → 불변
    expect(sameLineMetrics("⠋ 작업 중 (12s)", "⠙ 작업 중 (13s)", "tl", "tl", 15, 15, 0)).toBe(true);
    // 평문 동일(SGR 색만 바뀐 경우) → 불변
    expect(sameLineMetrics("hello", "hello", "tl", "tl", 5, 5, 0)).toBe(true);
    // 자릿수 증가(칸 수 변경) → 높이 변동 가능
    expect(sameLineMetrics("⠋ 작업 중 (9s)", "⠙ 작업 중 (10s)", "tl", "tl", 14, 15, 0)).toBe(false);
    // 클래스 전환(.rule) → 높이 변동 가능
    expect(sameLineMetrics("──────────", "──────────", "tl", "tl rule", 10, 10, 0)).toBe(false);
    // 접힌 줄(maxLineCols 초과)에서 공백 경계 변경 → 줄바꿈 변동 가능
    expect(sameLineMetrics("aaaa bbbb", "aaa bbbbb", "tl", "tl", 9, 9, 6)).toBe(false);
    // 한 줄 폭 안에 들어가는 동일 칸 수 줄 → 불변
    expect(sameLineMetrics("aaaa bbbb", "aaa bbbbb", "tl", "tl", 9, 9, 20)).toBe(true);
    // 접힌 줄에서 한글(2칸)↔ASCII(1칸) 치환 → 보수적으로 변동 가능
    expect(sameLineMetrics("한a", "a한", "tl", "tl", 3, 3, 2)).toBe(false);
  });
});

describe("shotRanges", () => {
  const CELL = "\u{10EEEE}\u0305\u0305";
  const rows = (lines: string[]) => lines.map((line) => ({ line, text: plainText(line) }));

  test("상자에 든 그림은 위아래 테두리까지, 테두리 없는 그림은 그림 줄만 묶는다", () => {
    const lines = rows([
      CELL.repeat(6),
      CELL.repeat(6),
      "",
      "▌ 이미지 봐 줘",
      "  ⎿ [Image #1]",
      "  ╭────╮",
      `  \x1b[38;2;120;120;120m│\x1b[38;2;1;2;3m${CELL.repeat(4)}\x1b[38;2;120;120;120m│\x1b[0m`,
      `  \x1b[38;2;120;120;120m│\x1b[38;2;1;2;3m${CELL.repeat(4)}\x1b[38;2;120;120;120m│\x1b[0m`,
      "  ╰────╯",
      "  ⎿ [Image #2]",
      "  ╭────╮",
      `  │${CELL.repeat(4)}│`,
    ]);
    expect(shotRanges(lines, lines.length)).toEqual([[0, 2], [5, 9], [10, 12]]);
    expect(shotRanges(lines, 7)).toEqual([[0, 2], [5, 7]]);
  });

  test("글이 섞인 줄과 글 상자는 그림 묶음이 아니다", () => {
    const lines = rows(["╭──────────╮", `│ 제목 ${CELL.repeat(3)} │`, "│ 글       │", "╰──────────╯"]);
    expect(shotRanges(lines, lines.length)).toEqual([]);
  });
});

describe("applyScreenShift (#C1)", () => {
  test("정상적인 drop·keep·tail 시프트를 원문과 표시 칸 캐시에 정확히 반영한다", () => {
    const raw = ["L0", "L1", "L2", "L3", "L4"];
    const cols = [10, 20, 30, 40, 50];
    const shifted = applyScreenShift(raw, cols, { drop: 2, keep: 2, tail: ["L5", "L6"] });
    expect(shifted).toEqual({
      raw: ["L2", "L3", "L5", "L6"],
      rawLineCols: [30, 40, -1, -1],
    });
  });

  test("rawLineCols 가 비어 있거나 짧아도 keep·tail 길이에 맞춰 인덱스를 정렬한다", () => {
    const raw = ["A", "B", "C", "D"];
    const shifted = applyScreenShift(raw, [5], { drop: 1, keep: 2, tail: ["E"] });
    expect(shifted).toEqual({
      raw: ["B", "C", "E"],
      rawLineCols: [-1, -1, -1],
    });

    const emptyTail = applyScreenShift(raw, [1, 2, 3, 4], { drop: 0, keep: 0, tail: [] });
    expect(emptyTail).toEqual({ raw: [], rawLineCols: [] });
  });

  test("범위를 벗어나거나 음수·비정수 파라미터는 null 을 돌려 안전하게 무시한다", () => {
    const raw = ["A", "B", "C"];
    expect(applyScreenShift(raw, [], { drop: -1, keep: 2, tail: [] })).toBeNull();
    expect(applyScreenShift(raw, [], { drop: 0, keep: -1, tail: [] })).toBeNull();
    expect(applyScreenShift(raw, [], { drop: 2, keep: 2, tail: [] })).toBeNull();
    expect(applyScreenShift(raw, [], { drop: 1.5, keep: 1, tail: [] })).toBeNull();
  });
});

describe("buildRunNodes 스타일 PLAIN_SAFE 빠른 경로 (#B2)", () => {
  test("스타일이 있는 ASCII·점자 조각은 단일 텍스트 노드로, 한글·상자·커서·이미지는 특수 span 으로 만든다", () => {
    const styledAscii = renderLine("\x1b[38;2;215;119;87m⠋ Running 42s\x1b[0m", {}, true);
    expect(styledAscii.node.childNodes).toHaveLength(1);
    const span = styledAscii.node.childNodes[0] as HTMLElement;
    expect(span.tagName).toBe("SPAN");
    expect(span.childNodes).toHaveLength(1);
    expect(span.firstChild?.nodeType).toBe(3);
    expect(span.textContent).toBe("⠋ Running 42s");

    // 한글·상자선·커서·이미지 자리표시자가 섞인 스타일 조각은 반드시 cells() 를 거친다.
    const styledComplex = renderLine("\x1b[38;2;10;20;30m한글─\uFDD0\u{10EEEE}\u0305\u0305\x1b[0m", {}, true);
    const cSpan = styledComplex.node.childNodes[0] as HTMLElement;
    const classes = [...cSpan.children].map((c) => c.className);
    expect(classes).toContain("w2 cjk");
    expect(classes.some((c) => c.startsWith("blk "))).toBe(true);
    expect(classes).toContain("caret");
    expect(classes).toContain("img first");
  });
});

describe("TermScreen SSE shift · dirtyLines 빠른 경로 · has-grid 토글 (#C1, #B2)", () => {
  test("SSE shift 수신, 본문 lines 제자리 패치, 구조 변화 폴백, 표 유무에 따른 has-grid 토글이 정확히 동작한다", () => {
    const g = globalThis as unknown as Record<string, unknown>;
    const origResizeObserver = g.ResizeObserver;
    const origEventSource = g.EventSource;
    const origRaf = g.requestAnimationFrame;
    const origCancelRaf = g.cancelAnimationFrame;
    const origGetComputedStyle = g.getComputedStyle;
    const origGetSelection = (g.window as Record<string, unknown>).getSelection;
    const origCreateElement = document.createElement;
    const docRec = document as unknown as { body?: { append: (...args: unknown[]) => void } };
    const origBody = docRec.body;

    class FakeEventSource {
      static CLOSED = 2;
      static latest: FakeEventSource | undefined;
      readyState = 1;
      private readonly map = new Map<string, Array<(e: { data: string }) => void>>();
      constructor(readonly url: string) {
        FakeEventSource.latest = this;
      }
      addEventListener(type: string, fn: (e: { data: string }) => void): void {
        const list = this.map.get(type) ?? [];
        list.push(fn);
        this.map.set(type, list);
      }
      emit(type: string, payload: unknown): void {
        const data = JSON.stringify(payload);
        for (const fn of this.map.get(type) ?? []) fn({ data });
      }
      close(): void {
        this.readyState = 2;
      }
    }

    const rafQueue: Array<() => void> = [];
    const flushRaf = () => {
      while (rafQueue.length > 0) rafQueue.shift()!();
    };

    const enhanceEl = (el: HTMLElement): HTMLElement => {
      const style = el.style as unknown as Record<string, unknown>;
      if (typeof style.getPropertyValue !== "function") {
        style.getPropertyValue = (k: string) => (typeof style[k] === "string" ? (style[k] as string) : "");
        style.setProperty = (k: string, v: string) => {
          style[k] = v;
        };
        style.removeProperty = (k: string) => {
          delete style[k];
        };
      }
      const rec = el as unknown as {
        appendChild?: (child: Node) => Node;
        getBoundingClientRect?: () => { left: number; width: number; top: number; bottom: number; right: number; height: number };
      };
      if (typeof rec.appendChild !== "function") {
        rec.appendChild = (child: Node) => {
          el.append(child);
          return child;
        };
      }
      if (typeof rec.getBoundingClientRect !== "function") {
        rec.getBoundingClientRect = () => ({ left: el.tagName === "SPAN" ? 28000 : 0, width: 100, top: 0, bottom: 16, right: 100, height: 16 });
      }
      if (!Object.getOwnPropertyDescriptor(el, "nextSibling")) {
        Object.defineProperty(el, "nextSibling", {
          configurable: true,
          get() {
            const p = (this as { parentNode: { childNodes: Node[] } | null }).parentNode;
            if (!p) return null;
            const idx = p.childNodes.indexOf(this as unknown as Node);
            return idx >= 0 ? (p.childNodes[idx + 1] ?? null) : null;
          },
        });
      }
      return el;
    };

    try {
      g.ResizeObserver = class {
        observe(): void {}
        disconnect(): void {}
      };
      g.EventSource = FakeEventSource;
      g.requestAnimationFrame = (fn: () => void) => {
        rafQueue.push(fn);
        return rafQueue.length;
      };
      g.cancelAnimationFrame = () => {};
      g.getComputedStyle = () => ({ fontSize: "12px" });
      (g.window as Record<string, unknown>).getSelection = () => null;
      docRec.body = { append: () => {} };
      document.createElement = ((tag: string) => enhanceEl(origCreateElement.call(document, tag))) as typeof document.createElement;

      const screen = new TermScreen({ tail: 40 });
      screen.fitFooter = true;
      // 테스트 DOM 에서도 tune() 이 완료되고 syncChildren 이 동작하도록 최소 속성 보강.
      const elRec = screen.el as unknown as {
        isConnected: boolean;
        clientWidth: number;
        clientHeight: number;
        scrollHeight: number;
        scrollTop: number;
        style: Record<string, unknown>;
      };
      elRec.isConnected = false; // tune() 의 DOM probe 를 피하고 아래에서 untuned 만 해제
      elRec.clientWidth = 480;
      elRec.clientHeight = 300;
      elRec.scrollHeight = 300;
      elRec.scrollTop = 0;
      (screen as unknown as { untuned: boolean }).untuned = false;

      // 1) 초기 screen 수신: 표 없는 일반 본문 + 입력창 → has-grid 는 꺼져 있다.
      screen.start("pane-1", 0);
      const es = FakeEventSource.latest!;
      const rule = "─".repeat(40);
      es.emit("screen", {
        text: [
          "hello world",
          "plain follower",
          "\x1b[38;2;215;119;87m⠋ Working 11s\x1b[0m",
          "",
          rule,
          "❯ prompt",
          rule,
        ].join("\n"),
      });
      flushRaf();

      expect(screen.el.classList.contains("flow")).toBe(true);
      expect(screen.el.classList.contains("has-grid")).toBe(false);
      expect(screen.el.children).toHaveLength(7);
      const spinnerEl = screen.el.children[2]!;
      const spinnerSpan = spinnerEl.childNodes[0] as HTMLElement;
      const spinnerTextNode = spinnerSpan.firstChild;

      // 2) 본문 스피너 줄만 `"lines"` 로 변경 → dirtyLines 빠른 경로로 제자리 갱신(자식 삽입/제거 0회).
      let insertCalls = 0;
      const origInsertBefore = screen.el.insertBefore.bind(screen.el);
      screen.el.insertBefore = ((node: Node, ref: Node | null) => {
        insertCalls += 1;
        return origInsertBefore(node, ref);
      }) as typeof screen.el.insertBefore;

      es.emit("lines", { set: [[2, "\x1b[38;2;215;119;87m⠙ Working 12s\x1b[0m"]] });
      flushRaf();

      expect(insertCalls).toBe(0);
      expect(screen.el.children[2]).toBe(spinnerEl);
      expect(spinnerEl.childNodes[0]).toBe(spinnerSpan);
      expect(spinnerSpan.firstChild).toBe(spinnerTextNode);
      expect(spinnerEl.textContent).toBe("⠙ Working 12s");

      // 3) 본문 줄의 SGR 끝 스타일이 다음 줄로 번지면 빠른 경로가 폴백해 다음 줄 시작 스타일까지 정확히 반영한다.
      es.emit("lines", { set: [[0, "\x1b[38;2;255;0;0mred open"]] });
      flushRaf();
      expect(screen.el.children[0]!.textContent).toBe("red open");
      expect(screen.el.children[1]!.textContent).toBe("plain follower");
      expect((screen.el.children[1]!.childNodes[0] as HTMLElement).style.cssText).toContain("color:rgb(255,0,0);");

      // 4) SSE `"shift"` 수신: 위 2줄 버리고 아래에 새 줄 추가 → 정상 반영.
      es.emit("shift", {
        drop: 2,
        keep: 5,
        tail: ["status tail"],
      });
      flushRaf();
      expect(screen.el.children).toHaveLength(6);
      expect(screen.el.children[0]!.textContent).toBe("⠙ Working 12s");
      expect(screen.el.children[5]!.textContent).toBe("status tail");

      // 5) 표(grid)가 나타나면 has-grid 클래스가 켜지고, 표가 사라지거나 clear() 하면 꺼진다.
      const tableLines = [
        "╭──────┬──────╮",
        "│ colA │ colB │",
        "├──────┼──────┤",
        "│ val1 │ val2 │",
        "╰──────┴──────╯",
      ];
      es.emit("screen", { text: tableLines.join("\n") });
      flushRaf();
      expect(screen.el.classList.contains("has-grid")).toBe(true);

      // 표가 없는 일반 화면으로 바뀌면 has-grid 가 즉시 꺼진다.
      es.emit("screen", { text: ["plain line 1", "plain line 2"].join("\n") });
      flushRaf();
      expect(screen.el.classList.contains("has-grid")).toBe(false);

      // clear() 에서도 has-grid 가 제거된다.
      es.emit("screen", { text: tableLines.join("\n") });
      flushRaf();
      expect(screen.el.classList.contains("has-grid")).toBe(true);
      screen.clear();
      expect(screen.el.classList.contains("has-grid")).toBe(false);

      // 6) 칸 지킴 모드 좌우 분할(splitView) 해제 시 matchRows 가 same=true 여도 splitView.node 가 DOM 에 잔류하지 않는다.
      const full = new TermScreen({ live: true });
      const fullEl = full.el as unknown as {
        isConnected: boolean;
        clientWidth: number;
        clientHeight: number;
        scrollHeight: number;
        scrollTop: number;
      };
      fullEl.isConnected = false;
      fullEl.clientWidth = 1200;
      fullEl.clientHeight = 600;
      fullEl.scrollHeight = 600;
      fullEl.scrollTop = 0;
      (full as unknown as { untuned: boolean }).untuned = false;
      full.start("pane-split", 0);
      const esFull = FakeEventSource.latest!;

      const splitLines: string[] = ["top line 0"];
      for (let i = 0; i < 12; i += 1) {
        splitLines.push(`${`left text ${i}`.padEnd(28)}│\x1b[0m${` right panel ${i}`.padEnd(28)}\x1b[0m`);
      }
      splitLines.push("bottom line 0");
      esFull.emit("screen", { text: splitLines.join("\n") });
      flushRaf();
      expect(Array.from(full.el.children).some((c) => c.classList.contains("term-split"))).toBe(true);

      // 분할이 해제되고 top/bottom 과 동일한 줄(matchRows same === true)로 돌아오면 .term-split 이 즉시 제거되어야 한다.
      esFull.emit("screen", { text: ["top line 0", "bottom line 0"].join("\n") });
      flushRaf();
      expect(Array.from(full.el.children).some((c) => c.classList.contains("term-split"))).toBe(false);
      expect(Array.from(full.el.children).map((c) => c.textContent)).toEqual(["top line 0", "bottom line 0"]);
      full.clear();

      // 7) blankColumns 가 적용된 표를 그린 뒤 tailLimit 이 늘어나도(예: #detail.wide·무대 높이 확장)
      //    reline 파생 줄이 prevRows 의 patchLine 대상이 되거나 pool 에서 변조·중복 재사용되지 않아야 한다.
      const stage = new TermScreen({ tail: 16 });
      stage.fitFooter = true;
      const stageEl = stage.el as unknown as {
        isConnected: boolean;
        clientWidth: number;
        clientHeight: number;
        scrollHeight: number;
        scrollTop: number;
      };
      stageEl.isConnected = false;
      stageEl.clientWidth = 1000;
      stageEl.clientHeight = 200;
      stageEl.scrollHeight = 200;
      stageEl.scrollTop = 0;
      (stage as unknown as { untuned: boolean }).untuned = false;
      (stage as unknown as { lastWidth: number }).lastWidth = 1000;
      (stage as unknown as { innerWidth: number }).innerWidth = 976;
      (stage as unknown as { lastHeight: number }).lastHeight = 200; // tailLimit = 16

      stage.start("pane-table-grow", 0);
      const esTable = FakeEventSource.latest!;
      const wideTable = [
        "앞선 문장 1",
        "╭" + "─".repeat(50) + "╮",
        "│ 이전 표 첫 줄" + " ".repeat(36) + "│",
        "│" + "─".repeat(50) + "│",
        "│ 이전 표 값" + " ".repeat(39) + "│",
        "╰" + "─".repeat(50) + "╯",
        "",
        "안내 문장",
        "",
        "╭" + "─".repeat(50) + "╮",
        "│ 실패한 스크립트" + " ".repeat(18) + "이유" + " ".repeat(11) + "│",
        "│" + "─".repeat(50) + "│",
        "│  22-profile.sh" + " ".repeat(19) + "결함입니다." + " ".repeat(4) + "│",
        "│" + "┈".repeat(50) + "│",
        "│  115-backup.sh" + " ".repeat(19) + "단일 전용" + " ".repeat(6) + "│",
        "│" + " ".repeat(35) + "실패합니다." + " ".repeat(4) + "│",
        "╰" + "─".repeat(50) + "╯",
        "",
        "후속 문장 1",
        "후속 문장 2",
        "─".repeat(40),
        "❯ 입력",
        "─".repeat(40),
      ];
      esTable.emit("screen", { text: wideTable.join("\n") });
      flushRaf();

      // 높이가 커져 tailLimit 이 16 -> 32 로 확장되면, 직전 프레임의 reline 파생 줄들이 새 본문 줄과 겹치더라도
      // 표의 모든 행이 누락·치환·중복 없이 정확히 그려져야 한다.
      (stage as unknown as { lastHeight: number }).lastHeight = 420;
      (stage as unknown as { draw: (s: readonly string[]) => boolean }).draw(wideTable);

      const rendered = Array.from(stage.el.children).map((c) => c.textContent ?? "");
      expect(rendered.length).toBe(wideTable.length);
      expect(new Set(Array.from(stage.el.children)).size).toBe(wideTable.length);
      const secondTop = rendered.indexOf(rendered.find((t, i) => i > 6 && t.startsWith("╭")) ?? "");
      expect(secondTop).toBe(9);
      expect(rendered[10]).toContain("실패한 스크립트");
      expect(rendered[11]).toMatch(/^│─+│$/);
      expect(rendered[12]).toContain("22-profile.sh");
      expect(rendered[14]).toContain("115-backup.sh");
      expect(rendered[15]).toContain("실패합니다.");
      expect(rendered[16]).toMatch(/^╰─+╯$/);
      stage.clear();
    } finally {
      docRec.body = origBody;
      document.createElement = origCreateElement;
      g.ResizeObserver = origResizeObserver;
      g.EventSource = origEventSource;
      g.requestAnimationFrame = origRaf;
      g.cancelAnimationFrame = origCancelRaf;
      g.getComputedStyle = origGetComputedStyle;
      (g.window as Record<string, unknown>).getSelection = origGetSelection;
    }
  });
});

describe("TermScreen 끊김 알림", () => {
  /** 열린 흐름들을 모아 두는 가짜 EventSource 를 물리고 돌린다. */
  function withStream(run: (sources: FakeSource[], screen: TermScreen) => void | Promise<void>): Promise<void> {
    const g = globalThis as unknown as Record<string, unknown>;
    const prev = { EventSource: g.EventSource, ResizeObserver: g.ResizeObserver, requestAnimationFrame: g.requestAnimationFrame, cancelAnimationFrame: g.cancelAnimationFrame, fetch: g.fetch };
    const sources: FakeSource[] = [];
    g.EventSource = class extends FakeSource {
      constructor() {
        super();
        sources.push(this);
      }
    };
    g.ResizeObserver = class {
      observe(): void {}
    };
    g.requestAnimationFrame = () => 1;
    g.cancelAnimationFrame = () => {};
    g.fetch = async () => ({ status: 502 });
    jest.useFakeTimers();
    const screen = new TermScreen();
    return Promise.resolve(run(sources, screen)).finally(() => {
      screen.stop();
      jest.useRealTimers();
      Object.assign(g, prev);
    });
  }

  class FakeSource {
    static CLOSED = 2;
    readyState = 1;
    onerror: (() => void) | undefined;
    private readonly map = new Map<string, (e: { data: string }) => void>();
    addEventListener(type: string, fn: (e: { data: string }) => void): void {
      this.map.set(type, fn);
    }
    emit(type: string, payload: unknown = {}): void {
      this.map.get(type)?.({ data: JSON.stringify(payload) });
    }
    drop(readyState: number): void {
      this.readyState = readyState;
      this.onerror?.();
    }
    close(): void {
      this.readyState = 2;
    }
  }
  const shown = (screen: TermScreen): string | null => (screen.el.classList.contains("stalled") ? (screen.el.dataset.stalled ?? "") : null);
  const LOST = "연결이 끊겼습니다 — 다시 잇는 중…";

  test("1초 안에 새 화면이 오면 띄우지 않고, 넘으면 띄웠다가 새 화면이 오는 즉시 걷는다", () =>
    withStream((sources, screen) => {
      screen.start("p1");
      const es = sources[0]!;
      es.emit("screen", { text: "a" });
      es.drop(0);
      jest.advanceTimersByTime(900);
      es.emit("screen", { text: "a" });
      jest.advanceTimersByTime(5000);
      expect(shown(screen)).toBeNull();

      es.drop(0);
      jest.advanceTimersByTime(700);
      // 다시 붙기에 거듭 실패해도 처음 끊긴 때부터 잰다.
      es.drop(0);
      jest.advanceTimersByTime(300);
      expect(shown(screen)).toBe(LOST);
      es.emit("lines", { set: [[0, "b"]] });
      expect(shown(screen)).toBeNull();
    }));

  test("흐름을 새로 열어 다시 붙는 동안에도 알림을 유지한다", () =>
    withStream(async (sources, screen) => {
      screen.start("p1");
      sources[0]!.emit("screen", { text: "a" });
      sources[0]!.drop(2);
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      jest.advanceTimersByTime(2000);
      expect(sources.length).toBe(2);
      expect(shown(screen)).toBe(LOST);
      sources[1]!.emit("screen", { text: "a" });
      expect(shown(screen)).toBeNull();
    }));

  test("그만 보거나 다른 pane 으로 옮기면 기다리던 알림을 버린다", () =>
    withStream((sources, screen) => {
      screen.start("p1");
      sources[0]!.drop(0);
      screen.stop();
      jest.advanceTimersByTime(5000);
      expect(shown(screen)).toBeNull();
      screen.start("p1");
      sources[1]!.drop(0);
      screen.start("p2");
      jest.advanceTimersByTime(5000);
      expect(shown(screen)).toBeNull();
    }));

  test("herdr 가 답하지 않는 알림은 그대로 뜨고 풀린다", () =>
    withStream((sources, screen) => {
      screen.start("p1");
      sources[0]!.emit("stalled");
      expect(shown(screen)).toBe("herdr 가 답하지 않습니다 — 다시 읽는 중…");
      sources[0]!.emit("resumed");
      expect(shown(screen)).toBeNull();
    }));
});
