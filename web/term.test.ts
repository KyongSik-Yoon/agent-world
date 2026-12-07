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
    hidden: false,
    documentElement: { lang: "ko" },
    head: { append: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
    createElement: () => {
      const listeners = new Map<string, Array<(e: unknown) => void>>();
      return {
        textContent: "",
        value: "",
        className: "",
        rows: 1,
        autocapitalize: "",
        spellcheck: false,
        setAttribute: () => {},
        addEventListener: (type: string, fn: (e: unknown) => void) => {
          const list = listeners.get(type) ?? [];
          list.push(fn);
          listeners.set(type, list);
        },
        dispatch: (type: string, event: Record<string, unknown>) => {
          for (const fn of listeners.get(type) ?? []) fn(event);
        },
      };
    },
  };
}
if (typeof globalThis.matchMedia !== "function") {
  (globalThis as unknown as Record<string, unknown>).matchMedia = () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  });
}

const { ClickGate, HoverSender, TermKeys, applySgr, blankColumns, classifyInput, codeToKey, dropColumns, keyToInput, liftSideBoxes, mapFlowCell, markInput, panelLinesMapped, plainText, stackPanes, undropCol } = await import("./term.ts");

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
