import { describe, expect, test } from "bun:test";
import { bindSearchInput, bindSearchKeys } from "./search.ts";

class FakeEventTarget {
  private listeners = new Map<string, Array<() => void>>();
  addEventListener(type: string, fn: () => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  dispatch(type: string): void {
    for (const fn of this.listeners.get(type) ?? []) fn();
  }
}

class FakeInput extends FakeEventTarget {
  value = "";
  focused = 0;
  focus(): void {
    this.focused += 1;
  }
}

class FakeButton extends FakeEventTarget {
  hidden = true;
}

describe("bindSearchInput", () => {
  test("한글 IME 조합 취소로 input 없이 compositionend 만 와도 쿼리와 지우기 단추가 비워진다", () => {
    const input = new FakeInput();
    const clearBtn = new FakeButton();
    const queries: Array<{ query: string; fromEvent: boolean }> = [];

    bindSearchInput(
      input as unknown as HTMLInputElement,
      clearBtn as unknown as HTMLButtonElement,
      (query, fromEvent) => queries.push({ query, fromEvent }),
    );

    expect(clearBtn.hidden).toBe(true);

    // 조합 중 입력이 들어와 필터가 걸린 상태
    input.value = "보";
    input.dispatch("input");
    expect(clearBtn.hidden).toBe(false);
    expect(queries).toEqual([{ query: "보", fromEvent: true }]);

    // Backspace 로 조합 글자를 지워 value 가 빈 문자열이 됐지만 input 이벤트가 누락되고 compositionend 만 온 경우
    input.value = "";
    input.dispatch("compositionend");
    expect(clearBtn.hidden).toBe(true);
    expect(queries).toEqual([
      { query: "보", fromEvent: true },
      { query: "", fromEvent: true },
    ]);
  });

  test("compositionend 직후 microtask 에서 입력값이 비워지는 IME 도 동기화된다", async () => {
    const input = new FakeInput();
    const clearBtn = new FakeButton();
    const queries: string[] = [];

    bindSearchInput(
      input as unknown as HTMLInputElement,
      clearBtn as unknown as HTMLButtonElement,
      (query) => queries.push(query),
    );

    input.value = "가";
    input.dispatch("input");
    expect(clearBtn.hidden).toBe(false);

    // compositionend 시점에는 아직 값이 남아 있고 직후 비워지는 경우
    input.dispatch("compositionend");
    input.value = "";
    await Promise.resolve();

    expect(clearBtn.hidden).toBe(true);
    expect(queries).toEqual(["가", ""]);
  });

  test("search·keyup 이벤트나 render 중 수동 sync 로도 빈 입력란 어긋남이 복구된다", () => {
    const input = new FakeInput();
    const clearBtn = new FakeButton();
    const queries: Array<{ query: string; fromEvent: boolean }> = [];

    const { sync } = bindSearchInput(
      input as unknown as HTMLInputElement,
      clearBtn as unknown as HTMLButtonElement,
      (query, fromEvent) => queries.push({ query, fromEvent }),
    );

    input.value = "codex";
    input.dispatch("input");
    expect(clearBtn.hidden).toBe(false);

    // <input type="search"> 의 search 이벤트로 비워진 경우
    input.value = "";
    input.dispatch("search");
    expect(clearBtn.hidden).toBe(true);
    expect(queries.at(-1)).toEqual({ query: "", fromEvent: true });

    // 이벤트 없이 값이 비워졌더라도 다음 render 전 sync(false) 로 복구된다
    input.value = "claude";
    input.dispatch("input");
    input.value = "";
    expect(sync(false)).toBe(true);
    expect(clearBtn.hidden).toBe(true);
    expect(queries.at(-1)).toEqual({ query: "", fromEvent: false });
  });

  test("지우기 단추를 누르면 값과 쿼리를 비우고 입력란에 초점을 돌려준다", () => {
    const input = new FakeInput();
    const clearBtn = new FakeButton();
    const queries: string[] = [];

    bindSearchInput(
      input as unknown as HTMLInputElement,
      clearBtn as unknown as HTMLButtonElement,
      (query) => queries.push(query),
    );

    input.value = "gemini";
    input.dispatch("input");
    clearBtn.dispatch("click");

    expect(input.value).toBe("");
    expect(clearBtn.hidden).toBe(true);
    expect(input.focused).toBe(1);
    expect(queries).toEqual(["gemini", ""]);
  });
});

describe("bindSearchKeys", () => {
  const setup = (results: string[]) => {
    const handlers = new Map<string, (e?: unknown) => void>();
    const log: string[] = [];
    const input = {
      value: "",
      addEventListener: (type: string, fn: (e?: unknown) => void) => void handlers.set(type, fn),
      blur: () => log.push("blur"),
    };
    bindSearchKeys(input as unknown as HTMLInputElement, {
      first: () => results.length > 0 && log.push(`first:${results[0]}`) > 0,
      step: (dir) => results.length > 0 && log.push(`step:${dir}`) > 0,
      clear: () => {
        input.value = "";
        log.push("clear");
      },
    });
    /** 누른 키를 입력란이 가져갔는지 돌려준다. */
    const press = (key: string, over: Record<string, unknown> = {}): boolean => {
      let prevented = false;
      let stopped = false;
      handlers.get("keydown")!({ key, preventDefault: () => (prevented = true), stopPropagation: () => (stopped = true), ...over });
      expect(stopped).toBe(prevented);
      return prevented;
    };
    const type = (text: string): void => {
      input.value = text;
      handlers.get("input")!();
    };
    return { log, press, type };
  };

  test("한글을 조합하는 중의 키는 건드리지 않는다", () => {
    const { log, press, type } = setup(["a"]);
    type("보");
    for (const key of ["Enter", "ArrowDown", "ArrowUp", "Escape"]) {
      expect(press(key, { isComposing: true })).toBe(false);
      expect(press(key, { keyCode: 229 })).toBe(false);
    }
    expect(log).toEqual([]);
  });

  test("Enter 는 첫 결과를 고르고 입력란에서 나간다. 결과나 검색어가 없으면 그대로 둔다", () => {
    const found = setup(["a", "b"]);
    expect(found.press("Enter")).toBe(false);
    found.type("x");
    expect(found.press("Enter")).toBe(true);
    expect(found.log).toEqual(["first:a", "blur"]);

    const none = setup([]);
    none.type("x");
    expect(none.press("Enter")).toBe(false);
    expect(none.press("ArrowDown")).toBe(false);
    expect(none.log).toEqual([]);
  });

  test("↑·↓ 로 옮긴 뒤의 Enter 는 고른 것을 지키고, 검색어를 고치면 다시 첫 결과다", () => {
    const { log, press, type } = setup(["a", "b"]);
    type("x");
    press("ArrowDown");
    press("ArrowUp");
    press("Enter");
    expect(log).toEqual(["step:1", "step:-1", "blur"]);
    press("ArrowDown");
    type("xy");
    press("Enter");
    expect(log.slice(3)).toEqual(["step:1", "first:a", "blur"]);
  });

  test("Esc 는 검색어를 먼저 지우고, 비어 있으면 입력란에서 나간다", () => {
    const { log, press, type } = setup(["a"]);
    type("x");
    expect(press("Escape")).toBe(true);
    expect(log).toEqual(["clear"]);
    expect(press("Escape")).toBe(true);
    expect(log).toEqual(["clear", "blur"]);
  });
});
