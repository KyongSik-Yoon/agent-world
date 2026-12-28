import { describe, expect, test } from "bun:test";

// Bun 테스트 환경에서 최소 DOM 노드만 흉내 내어 prose() 의 코드 블록·언어 태그·닫힘 울타리를 검증한다.
class FakeEl {
  tagName: string;
  className = "";
  attrs: Record<string, string> = {};
  dataset: Record<string, string> = {};
  children: Array<FakeEl | string> = [];
  vars: Record<string, string> = {};
  style = { setProperty: (k: string, v: string): void => void (this.vars[k] = v) };
  open = false;
  listeners: Record<string, Array<() => void>> = {};
  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }
  setAttribute(k: string, v: string): void {
    this.attrs[k] = v;
    if (k === "open") this.open = true;
  }
  append(...nodes: Array<FakeEl | string>): void {
    for (const n of nodes) this.children.push(n);
  }
  appendChild<T extends FakeEl | string>(node: T): T {
    this.children.push(node);
    return node;
  }
  addEventListener(type: string, fn: () => void): void {
    (this.listeners[type] ??= []).push(fn);
  }
  toggle(open: boolean): void {
    this.open = open;
    for (const fn of this.listeners.toggle ?? []) fn();
  }
  get textContent(): string {
    return this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("");
  }
  set textContent(text: string) {
    this.children = [text];
  }
  /** 이 이름의 클래스가 붙은 것을 모두 찾는다. */
  all(cls: string): FakeEl[] {
    const subs = this.children.filter((c) => typeof c !== "string");
    return [...(this.className.split(" ").includes(cls) ? [this as FakeEl] : []), ...subs.flatMap((c) => c.all(cls))];
  }
}

function installFakeDom(): () => void {
  const prevDoc = (globalThis as Record<string, unknown>).document;
  (globalThis as Record<string, unknown>).document = {
    documentElement: { lang: "ko" },
    createElement: (tag: string) => new FakeEl(tag),
    createElementNS: (_ns: string, tag: string) => new FakeEl(tag),
    createDocumentFragment: () => new FakeEl("#fragment"),
    createTextNode: (text: string) => text,
  };
  return () => {
    (globalThis as Record<string, unknown>).document = prevDoc;
  };
}

describe("prose 코드 블록 렌더링", () => {
  test("언어 태그가 있으면 머리를 만들고 닫힘 울타리를 정확히 판별한다", async () => {
    const restore = installFakeDom();
    try {
      const { prose } = await import("./dom.ts");
      const md = [
        "````markdown",
        "```ts",
        "const a = 1;",
        "```",
        "````",
      ].join("\n");
      const frag = prose(md) as unknown as FakeEl;
      expect(frag.children.length).toBe(1);
      const box = frag.children[0] as FakeEl;
      expect(box.className).toBe("code has-head rows");
      const head = box.children[0] as FakeEl;
      expect(head.className).toBe("code-head");
      const lang = head.children[0] as FakeEl;
      expect(lang.className).toBe("code-lang");
      expect(lang.textContent).toBe("markdown");
      expect(box.all("tx").map((el) => el.textContent)).toEqual(["```ts", "const a = 1;", "```"]);
    } finally {
      restore();
    }
  });

  test("언어 태그가 없는 블록은 기존 컴팩트 .code 구조를 유지하고 특수문자 태그는 정제한다", async () => {
    const restore = installFakeDom();
    try {
      const { prose } = await import("./dom.ts");
      const frag1 = prose("```\nhello\n```") as unknown as FakeEl;
      const box1 = frag1.children[0] as FakeEl;
      expect(box1.className).toBe("code");
      expect((box1.children[0] as FakeEl).textContent).toBe("hello");

      const frag2 = prose("```ts{1,2}\nconst x = 2;\n```") as unknown as FakeEl;
      const box2 = frag2.children[0] as FakeEl;
      expect(box2.className).toBe("code has-head rows");
      expect(((box2.children[0] as FakeEl).children[0] as FakeEl).textContent).toBe("ts");
    } finally {
      restore();
    }
  });

  test("옮겨 적은 코드는 변경 읽기 창처럼 줄마다 그리고, 줄마다 댓글을 달 자리를 준다", async () => {
    const restore = installFakeDom();
    try {
      const { prose } = await import("./dom.ts");
      const md = ["앞", "", "```kotlin", "// src/A.kt — 부르는 쪽", "98  fun a() {", "99      b() // 부른다", "    ...", "120 }", "```"].join("\n");
      const box = (prose(md, 0, { files: new Map([["src/A.kt", {}]]) }) as unknown as FakeEl).children[1] as FakeEl;
      expect(box.className).toBe("code has-head rows nums");
      expect(box.dataset.l).toBeUndefined();
      const [name] = box.all("code-file");
      expect([name!.tagName, name!.textContent, name!.attrs["data-file-path"]]).toEqual(["BUTTON", "src/A.kt", "src/A.kt:98"]);
      expect(box.all("code-say")[0]!.textContent).toBe("— 부르는 쪽");
      expect(box.all("df-row").map((r) => [r.className, r.dataset.l, r.all("ln")[0]!.dataset.n, r.all("tx")[0]!.textContent])).toEqual([
        ["df-row ctx", "5", "98", "fun a() {"],
        ["df-row ctx", "6", "99", "    b() // 부른다"],
        ["df-row gap", "7", undefined, "..."],
        ["df-row ctx", "8", "120", "}"],
      ]);
      expect(box.vars["--digits"]).toBe("3");
      expect(box.all("hl-kw").map((el) => el.textContent)).toEqual(["fun"]);
      expect(box.all("hl-com").map((el) => el.textContent)).toEqual(["// 부른다"]);
    } finally {
      restore();
    }
  });

  test("바뀐 코드의 이름은 변경 읽기 창의 그 줄로, 문서와 그림은 미리보기로 간다", async () => {
    const restore = installFakeDom();
    try {
      const { prose } = await import("./dom.ts");
      const files = new Map([
        ["Harvest.kt", { diff: "src/Harvest.kt", mr: 7 }],
        ["docs/a.md", { diff: "docs/a.md", mr: 7 }],
        ["old.md", { diff: "docs/old.md", gone: true }],
        ["Gate.kt", {}],
      ]);
      const md = "`Harvest.kt:12` [수확](Harvest.kt) `docs/a.md` `docs/a.md:7` `old.md` `Gate.kt` `Other.kt`\n\n```kotlin\n// Harvest.kt:3 — 앞\nfun a() {}\n```\n\n```kotlin\n// Gate.kt\n5  b()\n\n// Harvest.kt\n8  c()\n```";
      const root = prose(md, 0, { files }) as unknown as FakeEl;
      expect(root.all("file-ref").map((b) => [b.textContent, b.attrs["data-file-path"], b.attrs["data-diff"], b.attrs["data-mr"]])).toEqual([
        ["Harvest.kt:12", "Harvest.kt:12", "src/Harvest.kt", "7"],
        ["수확", "Harvest.kt", "src/Harvest.kt", "7"],
        ["docs/a.md", "docs/a.md", undefined, "7"],
        ["docs/a.md:7", "docs/a.md:7", "docs/a.md", "7"],
        ["old.md", "old.md", "docs/old.md", undefined],
        ["Gate.kt", "Gate.kt", undefined, undefined],
        // 상자의 머리는 옮겨 적은 첫 줄로 간다. 이름에 줄이 적혀 있으면 그 줄이다.
        ["Harvest.kt", "Harvest.kt:3", "src/Harvest.kt", "7"],
        ["Gate.kt", "Gate.kt:5", undefined, undefined],
        ["Harvest.kt", "Harvest.kt:8", "src/Harvest.kt", "7"],
      ]);
    } finally {
      restore();
    }
  });

  test("변경이 더한 줄을 옮겨 적었으면 색과 부호를 입히되, 복사할 글은 그대로 둔다", async () => {
    const restore = installFakeDom();
    try {
      const { codeCopyOf, prose } = await import("./dom.ts");
      const md = ["앞", "```kotlin", "// A.kt", "1  a()", "2  b()", "```", "<details><summary>더</summary>", "", "> ```kotlin", "> // A.kt", "> 2  b()", "> 3  c()", "> ```", "</details>"].join("\n");
      const root = prose(md, 0, { added: new Set([5, 12]) }) as unknown as FakeEl;
      const rows = root.all("df-row");
      expect(rows.map((r) => [r.className, r.dataset.l, r.all("tx")[0]!.textContent])).toEqual([
        ["df-row ctx", "4", "a()"],
        ["df-row add", "5", "b()"],
        ["df-row ctx", "11", "b()"],
        ["df-row add", "12", "c()"],
      ]);
      expect(root.all("signs").length).toBe(2);
      expect(codeCopyOf({ closest: () => root.all("code")[0] } as unknown as Element)).toBe("a()\nb()");
      expect((prose(md, 0) as unknown as FakeEl).all("signs").length).toBe(0);
    } finally {
      restore();
    }
  });

  test("diff 는 더한 줄과 뺀 줄을 가르고 달라진 글자를 짚는다. 나무 그림과 출력은 적힌 그대로 둔다", async () => {
    const restore = installFakeDom();
    try {
      const { prose } = await import("./dom.ts");
      const draw = (...md: string[]): FakeEl => (prose(md.join("\n"), 0) as unknown as FakeEl).children[0] as FakeEl;
      const diff = draw("```diff", "--- a/v.yaml", "+++ b/v.yaml", "@@ -1,2 +1,2 @@", " gate:", "-  wait: 5s", "+  wait: 30s", "```");
      expect(diff.className).toBe("code has-head rows nums signs");
      expect(diff.all("code-file")[0]!.tagName).toBe("SPAN");
      expect(diff.all("df-row").map((r) => [r.className, r.dataset.l, r.all("ln")[0]!.dataset.n])).toEqual([["df-row ctx", "5", "1"], ["df-row del", "6", "2"], ["df-row add", "7", "2"]]);
      expect(diff.all("wd").map((el) => el.textContent)).toEqual(["5s", "30s"]);

      const tree = draw("```", "src", "  └── a.ts", "```");
      expect([tree.className, tree.dataset.l, tree.dataset.e]).toEqual(["code", "1", "4"]);
      expect((tree.children[0] as FakeEl).textContent).toBe("src\n  └── a.ts");
      const out = draw("```text", "  12 src/a.ts", "```");
      expect([out.className, out.all("df-row").length]).toEqual(["code has-head", 0]);
    } finally {
      restore();
    }
  });
});

describe("prose 접는 글(<details>)", () => {
  /** 태그와 원문 줄 범위만 남긴 모양. */
  type Shape = Array<string | Shape>;
  const shape = (el: FakeEl): Shape =>
    el.children.flatMap((c): Shape => {
      if (typeof c === "string") return [];
      if (c.tagName === "#FRAGMENT") return shape(c);
      const at = c.dataset.l ? `:${c.dataset.l}-${c.dataset.e}` : "";
      return ["DETAILS", "UL"].includes(c.tagName) ? [[`${c.tagName}${"open" in c.attrs ? " open" : ""}`, ...shape(c)]] : [`${c.tagName}${at} ${c.textContent}`];
    });
  const draw = async (...md: string[]): Promise<Shape> => {
    const restore = installFakeDom();
    try {
      const { prose } = await import("./dom.ts");
      return shape(prose(md.join("\n"), 0) as unknown as FakeEl);
    } finally {
      restore();
    }
  };

  test("제목과 속의 블록을 그리고 원문 줄 번호를 지킨다", async () => {
    expect(await draw("앞", "", "<details><summary>재현 <b>조건</b></summary>", "", "- 하나", "- 둘", "", "</details>", "", "## 뒤")).toEqual([
      "P:1-1 앞",
      ["DETAILS", "SUMMARY:3-3 재현 조건", ["UL", "LI:5-5 하나", "LI:6-6 둘"]],
      "DIV:10-10 뒤",
    ]);
  });

  test("제목이 다음 줄에 있거나, 한 줄에 다 적었거나, 겹쳐 있어도 읽는다", async () => {
    expect(await draw("<details open>", "<summary>", "여러 줄", "</summary>", "속", "</details>")).toEqual([["DETAILS open", "SUMMARY:2-4 여러 줄", "P:5-5 속"]]);
    expect(await draw("<details><summary>가</summary>나</details> 다", "라")).toEqual([["DETAILS", "SUMMARY:1-1 가", "P:1-1 나"], "P:1-2  다\n라"]);
    expect(await draw("<details><summary>밖</summary>", "<details><summary>안</summary>", "속", "</details>", "</details>", "뒤")).toEqual([
      ["DETAILS", "SUMMARY:1-1 밖", ["DETAILS", "SUMMARY:2-2 안", "P:3-3 속"]],
      "P:6-6 뒤",
    ]);
  });

  test("코드 속의 태그는 짝으로 세지 않고, 태그를 말하는 문장은 글로 둔다", async () => {
    expect(await draw("<details><summary>가</summary>", "```", "</details>", "```", "`</details>` 로 닫는다", "</details>")).toEqual([["DETAILS", "SUMMARY:1-1 가", "DIV:2-4 </details>", "P:5-5 </details> 로 닫는다"]]);
    expect(await draw("<details> 태그를 그린다", "- 항목")).toEqual(["P:1-1 <details> 태그를 그린다", ["UL", "LI:2-2 항목"]]);
    // 끝이 잘린 글은 끝까지를 속으로 본다.
    expect(await draw("- 앞", "  <details><summary>가</summary>", "  속")).toEqual([["UL", "LI:1-1 앞"], ["DETAILS", "SUMMARY:2-2 가", "P:3-3   속"]]);
  });

  test("turnedKey 는 긴 본문을 고정 길이 지문으로 압축하고, <details> 토글 기록은 128건 FIFO 상한을 지킨다", async () => {
    const restore = installFakeDom();
    try {
      const { prose, turnedKey } = await import("./dom.ts");
      expect(turnedKey("짧은 글")).toBe("짧은 글");
      const longA = "가나다라마바사아자차카타파하".repeat(40);
      const longB = `${longA.slice(0, -1)}X`;
      const keyA = turnedKey(longA);
      expect(keyA.length).toBeLessThan(40);
      expect(keyA).toBe(turnedKey(longA));
      expect(turnedKey(longB)).not.toBe(keyA);

      // 132개의 서로 다른 <details> 를 모두 열면 처음 4개는 FIFO 로 밀려나고 마지막 128개만 열린 상태를 유지한다.
      const mdOf = (i: number): string => `<details><summary>항목 ${i}</summary>\n\n본문 ${"내용".repeat(80)} #${i}\n</details>`;
      for (let i = 0; i < 132; i += 1) {
        const frag = prose(mdOf(i)) as unknown as FakeEl;
        const det = frag.children[0] as FakeEl;
        det.toggle(true);
      }
      const evicted = (prose(mdOf(0)) as unknown as FakeEl).children[0] as FakeEl;
      const keptFirst = (prose(mdOf(4)) as unknown as FakeEl).children[0] as FakeEl;
      const keptLast = (prose(mdOf(131)) as unknown as FakeEl).children[0] as FakeEl;
      expect("open" in evicted.attrs).toBe(false);
      expect("open" in keptFirst.attrs).toBe(true);
      expect("open" in keptLast.attrs).toBe(true);
    } finally {
      restore();
    }
  });
});

describe("fitCompose · growCompose maxed 캐시 무효화", () => {
  function makeComposeFixture() {
    const classes = new Set<string>();
    const parent = {
      classList: {
        contains: (c: string) => classes.has(c),
        add: (c: string) => { classes.add(c); },
        remove: (c: string) => { classes.delete(c); },
      },
    };
    const listeners: Record<string, Array<() => void>> = {};
    let scrollHeight = 40;
    let clientHeight = 40;
    let offsetHeight = 42;
    let scrollReads = 0;
    const style = { height: "", maxHeight: "" };
    const input = {
      isConnected: true,
      parentElement: parent,
      value: "",
      style,
      get scrollHeight() {
        scrollReads += 1;
        return scrollHeight;
      },
      get clientHeight() {
        return clientHeight;
      },
      get offsetHeight() {
        return offsetHeight;
      },
      addEventListener: (type: string, fn: () => void) => {
        (listeners[type] ??= []).push(fn);
      },
    };
    return {
      input: input as unknown as HTMLTextAreaElement,
      classes,
      style,
      setHeights(sh: number, ch = sh, oh = ch + 2) {
        scrollHeight = sh;
        clientHeight = ch;
        offsetHeight = oh;
      },
      resetReads() {
        scrollReads = 0;
      },
      get scrollReads() {
        return scrollReads;
      },
    };
  }

  test("maxHeight(capPx)가 바뀌면 maxed 캐시를 무효화하고 높이를 다시 잰다", async () => {
    const prevGcs = (globalThis as Record<string, unknown>).getComputedStyle;
    (globalThis as Record<string, unknown>).getComputedStyle = () => ({ lineHeight: "20px", paddingTop: "10px", paddingBottom: "10px" });
    try {
      const { fitCompose } = await import("./dom.ts");
      const fx = makeComposeFixture();
      fx.input.value = "첫 줄\n둘째 줄\n셋째 줄";
      fx.style.maxHeight = "120px";
      fx.setHeights(130, 120, 122);
      fitCompose(fx.input);
      expect(fx.classes.has("tall")).toBe(true);
      expect(fx.style.height).toBe("132px");

      // 같은 capPx 에서 글이 늘면 maxed 스킵으로 scrollHeight 측정을 생략한다.
      fx.resetReads();
      fx.input.value += " 추가";
      fitCompose(fx.input);
      expect(fx.scrollReads).toBe(0);

      // maxHeight 가 220px 로 늘어나면 maxed 캐시가 무효화되어 다시 측정한다.
      fx.style.maxHeight = "220px";
      fx.setHeights(160, 130, 132);
      fx.resetReads();
      fx.input.value += " 더";
      fitCompose(fx.input);
      expect(fx.scrollReads).toBeGreaterThan(0);
      expect(fx.style.height).toBe("162px");
    } finally {
      (globalThis as Record<string, unknown>).getComputedStyle = prevGcs;
    }
  });

  test("글 길이가 늘거나 같더라도 개행 수가 줄어들면 .tall 빠른 경로를 건너뛰고 높이를 재측정한다", async () => {
    const prevGcs = (globalThis as Record<string, unknown>).getComputedStyle;
    (globalThis as Record<string, unknown>).getComputedStyle = () => ({ lineHeight: "20px", paddingTop: "10px", paddingBottom: "10px" });
    try {
      const { fitCompose } = await import("./dom.ts");
      const fx = makeComposeFixture();
      // 3줄(\n 2개)로 .tall 상태 + 높이 102px 고정
      fx.input.value = "a\nb\nc";
      fx.setHeights(100, 100, 102);
      fitCompose(fx.input);
      expect(fx.classes.has("tall")).toBe(true);
      expect(fx.style.height).toBe("102px");

      // 개행을 공백 여러 칸으로 바꿔 전체 길이는 늘었지만(5 -> 11) 개행 수가 2 -> 1로 줄어든 경우 재측정한다.
      fx.input.value = "a     b\nc";
      fx.setHeights(60, 60, 62);
      fx.resetReads();
      fitCompose(fx.input);
      expect(fx.scrollReads).toBeGreaterThan(0);
      expect(fx.style.height).toBe("62px");

      // 마지막 개행마저 공백으로 치환해 길이는 더 길지만 개행 수가 1 -> 0으로 줄어들면 1줄 배치로 복귀한다.
      fx.input.value = "a     b     c";
      fx.setHeights(40, 40, 42);
      fx.resetReads();
      fitCompose(fx.input);
      expect(fx.scrollReads).toBeGreaterThan(0);
      expect(fx.classes.has("tall")).toBe(false);
      expect(fx.style.height).toBe("42px");
    } finally {
      (globalThis as Record<string, unknown>).getComputedStyle = prevGcs;
    }
  });

  test("growCompose 는 폭이 넓어지면 maxed 글을 재측정하고, 좁아지거나 상한 줄 수를 넘기면 스킵한다", async () => {
    const g = globalThis as Record<string, unknown>;
    const prevRO = g.ResizeObserver;
    const prevRaf = g.requestAnimationFrame;
    const prevGcs = g.getComputedStyle;
    let onResize: ((entries: Array<{ target?: unknown; contentRect: { width: number } }>) => void) | undefined;
    let rafCount = 0;
    g.ResizeObserver = class {
      constructor(cb: (entries: Array<{ target?: unknown; contentRect: { width: number } }>) => void) {
        onResize = cb;
      }
      observe() {}
    };
    g.requestAnimationFrame = (cb: () => void) => {
      rafCount += 1;
      cb();
      return rafCount;
    };
    g.getComputedStyle = () => ({ lineHeight: "20px", paddingTop: "10px", paddingBottom: "10px" });
    try {
      const { fitCompose, growCompose } = await import("./dom.ts");
      const fx = makeComposeFixture();
      growCompose(fx.input);
      // 초기 폭 300px 기록(target 명시 및 생략 호환 모두 검증)
      onResize!([{ target: fx.input, contentRect: { width: 300 } }]);

      // 줄바꿈은 적지만 좁은 폭에서 상한 높이(220px)에 도달한 상태
      fx.input.value = "가".repeat(200);
      fx.setHeights(240, 220, 222);
      fitCompose(fx.input);
      expect(fx.style.height).toBe("242px");

      // 폭이 300 -> 240 으로 줄어들면 maxed 스킵(rAF 예약 없음)
      rafCount = 0;
      onResize!([{ target: fx.input, contentRect: { width: 240 } }]);
      expect(rafCount).toBe(0);

      // 폭이 240 -> 500 으로 넓어지면 줄바꿈이 줄어들 수 있으므로 재측정한다.
      fx.setHeights(100, 100, 102);
      onResize!([{ target: fx.input, contentRect: { width: 500 } }]);
      expect(rafCount).toBe(1);
      expect(fx.style.height).toBe("102px");

      // 줄바꿈이 COMPOSE_MAX_LINES(12)개 이상이면 폭이 더 넓어져도 스킵한다.
      fx.input.value = Array.from({ length: 14 }, (_, i) => `줄 ${i}`).join("\n");
      fitCompose(fx.input);
      rafCount = 0;
      onResize!([{ target: fx.input, contentRect: { width: 700 } }]);
      expect(rafCount).toBe(0);
    } finally {
      g.ResizeObserver = prevRO;
      g.requestAnimationFrame = prevRaf;
      g.getComputedStyle = prevGcs;
    }
  });

  test("growCompose 는 여러 textarea 에 대해 단일 공유 ResizeObserver 만 생성하고 각각 독립 동작하며, 목 교체 시 재초기화한다", async () => {
    const g = globalThis as Record<string, unknown>;
    const prevRO = g.ResizeObserver;
    const prevRaf = g.requestAnimationFrame;
    const prevGcs = g.getComputedStyle;
    let ctorCalls = 0;
    const observed: unknown[] = [];
    let onResize: ((entries: Array<{ target?: unknown; contentRect: { width: number } }>) => void) | undefined;
    let rafCount = 0;

    g.ResizeObserver = class {
      constructor(cb: (entries: Array<{ target?: unknown; contentRect: { width: number } }>) => void) {
        ctorCalls += 1;
        onResize = cb;
      }
      observe(target: unknown) {
        observed.push(target);
      }
    };
    g.requestAnimationFrame = (cb: () => void) => {
      rafCount += 1;
      cb();
      return rafCount;
    };
    g.getComputedStyle = () => ({ lineHeight: "20px", paddingTop: "10px", paddingBottom: "10px" });

    try {
      const { growCompose } = await import("./dom.ts");
      const fxA = makeComposeFixture();
      const fxB = makeComposeFixture();
      fxA.input.value = "첫 줄\n둘째 줄";
      fxB.input.value = "다른 글\n둘째 줄";
      fxA.setHeights(80, 80, 82);
      fxB.setHeights(60, 60, 62);

      growCompose(fxA.input);
      growCompose(fxB.input);
      // 여러 textarea 여도 ResizeObserver 는 1번만 생성된다.
      expect(ctorCalls).toBe(1);
      expect(observed).toEqual([fxA.input, fxB.input]);

      // fxA 만 폭이 바뀌면 fxA 만 갱신되고 fxB 는 건드리지 않는다.
      rafCount = 0;
      onResize!([{ target: fxA.input, contentRect: { width: 320 } }]);
      expect(rafCount).toBe(1);
      expect(fxA.style.height).toBe("82px");
      expect(fxB.style.height).toBe("");

      // 같은 폭이 다시 오면 스킵하고, 한 콜백에 여러 entry 가 와도 각 textarea 를 독립 처리한다.
      rafCount = 0;
      fxA.setHeights(100, 100, 102);
      onResize!([
        { target: fxA.input, contentRect: { width: 320 } },
        { target: fxB.input, contentRect: { width: 400 } },
      ]);
      expect(rafCount).toBe(1);
      expect(fxA.style.height).toBe("82px");
      expect(fxB.style.height).toBe("62px");

      // globalThis.ResizeObserver 를 새 목 클래스로 교체하면 새 공유 옵저버를 생성해 테스트 격리를 보장한다.
      let ctorCalls2 = 0;
      let onResize2: ((entries: Array<{ target?: unknown; contentRect: { width: number } }>) => void) | undefined;
      g.ResizeObserver = class {
        constructor(cb: (entries: Array<{ target?: unknown; contentRect: { width: number } }>) => void) {
          ctorCalls2 += 1;
          onResize2 = cb;
        }
        observe() {}
      };
      const fxC = makeComposeFixture();
      fxC.input.value = "단일 폴백\n둘째 줄";
      fxC.setHeights(70, 70, 72);
      growCompose(fxC.input);
      expect(ctorCalls2).toBe(1);
      // 단일 등록 시 target 이 없는 구 목 엔트리도 호환된다.
      rafCount = 0;
      onResize2!([{ contentRect: { width: 280 } }]);
      expect(rafCount).toBe(1);
      expect(fxC.style.height).toBe("72px");
    } finally {
      g.ResizeObserver = prevRO;
      g.requestAnimationFrame = prevRaf;
      g.getComputedStyle = prevGcs;
    }
  });

  test("unobserveCompose 와 growCompose 반환 함수는 textarea 직접 해제와 컨테이너 일괄 해제를 모두 처리한다", async () => {
    const g = globalThis as Record<string, unknown>;
    const prevRO = g.ResizeObserver;
    const prevRaf = g.requestAnimationFrame;
    const prevGcs = g.getComputedStyle;
    const observed = new Set<unknown>();
    const unobserved: unknown[] = [];

    g.ResizeObserver = class {
      observe(target: unknown) {
        observed.add(target);
      }
      unobserve(target: unknown) {
        observed.delete(target);
        unobserved.push(target);
      }
    };
    g.requestAnimationFrame = (cb: () => void) => {
      cb();
      return 1;
    };
    g.getComputedStyle = () => ({ lineHeight: "20px", paddingTop: "10px", paddingBottom: "10px" });

    try {
      const { growCompose, unobserveCompose } = await import("./dom.ts");
      const fxA = makeComposeFixture();
      const fxB = makeComposeFixture();
      const fxC = makeComposeFixture();
      const disposeA = growCompose(fxA.input);
      growCompose(fxB.input);
      growCompose(fxC.input);
      expect(observed.size).toBe(3);

      // 반환 함수 호출로 단일 textarea 관찰 해제(중복 호출은 무해).
      disposeA();
      disposeA();
      expect(observed.has(fxA.input)).toBe(false);
      expect(unobserved).toEqual([fxA.input]);

      // 컨테이너 요소(querySelectorAll) 전달 시 내부 관찰 대상 textarea 만 일괄 해제한다.
      const fakeDialog = {
        querySelectorAll: (sel: string) => (sel === "textarea" ? [fxA.input, fxB.input, fxC.input] : []),
      } as unknown as Element;
      unobserveCompose(fakeDialog);
      expect(observed.size).toBe(0);
      expect(unobserved).toEqual([fxA.input, fxB.input, fxC.input]);

      // 해제한 뒤 재등록하면 다시 정상 관찰된다.
      growCompose(fxB.input);
      expect(observed.has(fxB.input)).toBe(true);
      unobserveCompose(fxB.input);
      expect(observed.size).toBe(0);
    } finally {
      g.ResizeObserver = prevRO;
      g.requestAnimationFrame = prevRaf;
      g.getComputedStyle = prevGcs;
    }
  });
});

describe("prose 최상위 블록 스캔 및 증분 분할 동치성", () => {
  const serialize = (el: FakeEl): string => {
    const attrs = [el.className && `c=${el.className}`, el.dataset.l && `l=${el.dataset.l}`, el.dataset.e && `e=${el.dataset.e}`].filter(Boolean).join(",");
    const inner = el.children.map((c) => (typeof c === "string" ? c : serialize(c))).join("");
    return `<${el.tagName}${attrs ? `[${attrs}]` : ""}>${inner}</${el.tagName}>`;
  };

  test("scanProseBlocks 는 복합 마크다운에서 prose 최상위 자식 개수와 정확히 일치한다", async () => {
    const restore = installFakeDom();
    try {
      const { prose, scanProseBlocks } = await import("./dom.ts");
      const md = [
        "# 제목",
        "",
        "첫 번째 문단",
        "이어진 줄",
        "",
        "---",
        "",
        "- 항목 1",
        "  연속 줄",
        "  - 하위 항목",
        "- [x] 완료 항목",
        "",
        "| 이름 | 값 |",
        "| --- | ---: |",
        "| a | 1 |",
        "",
        "> 인용 첫 줄",
        "> 인용 둘째 줄",
        "",
        "```ts",
        "// src/a.ts",
        "10 const x = 1;",
        "```",
        "",
        "<details><summary>접힘</summary>",
        "",
        "속 문단",
        "</details> 같은 줄 뒤글",
        "",
        "마지막 문단",
      ].join("\n");
      const frag = prose(md, 0) as unknown as FakeEl;
      const blocks = scanProseBlocks(md);
      expect(blocks.length).toBe(frag.children.length);
      expect(blocks.map((b) => b.kind)).toEqual(["heading", "para", "hr", "list", "table", "quote", "code", "details", "para", "para"]);
    } finally {
      restore();
    }
  });

  test("findStableProseSplit 은 안전한 빈 줄 경계에서만 분할하고, 분할+꼬리 prose 결과가 전체 prose 와 100% 동치다", async () => {
    const restore = installFakeDom();
    try {
      const { findStableProseSplit, prose } = await import("./dom.ts");

      // 미확정 개행("A\n" -> "A\nB"), 열린 코드펜스, 열린 details, prefix 불일치에서는 분할하지 않는다.
      expect(findStableProseSplit("A\n", "A\nB")).toBeUndefined();
      expect(findStableProseSplit("앞\n\n```ts\nconst x = 1;", "앞\n\n```ts\nconst x = 1;\nconst y = 2;")).not.toBeUndefined();
      expect(findStableProseSplit("```ts\nconst x = 1;", "```ts\nconst x = 1;\nconst y = 2;")).toBeUndefined();
      expect(findStableProseSplit("<details><summary>가</summary>\n속", "<details><summary>가</summary>\n속\n더")).toBeUndefined();
      expect(findStableProseSplit("A\n\nB", "X\n\nB 추가")).toBeUndefined();

      // 꼬리가 리스트/표/인용/setext/들여쓰기로 시작하면 그 앞의 안전한 경계로 물러난다.
      const prevWithList = ["첫 문단", "", "둘째 문단", "", "- 항목 1"].join("\n");
      const nextWithList = `${prevWithList}\n- 항목 2`;
      const splitList = findStableProseSplit(prevWithList, nextWithList)!;
      expect(splitList.keepBlocks).toBe(1);
      expect(splitList.tailStartLine).toBe(3);

      // 복합 문서 스트리밍 증분 결과와 전체 prose(full, 0) 결과를 비교한다.
      const steps = [
        "# 요약\n\n첫 문단",
        "# 요약\n\n첫 문단\n\n```ts\nconst a = 1;\n```\n\n중간 문단",
        "# 요약\n\n첫 문단\n\n```ts\nconst a = 1;\n```\n\n중간 문단\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n꼬리 문단 시작",
        "# 요약\n\n첫 문단\n\n```ts\nconst a = 1;\n```\n\n중간 문단\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n꼬리 문단 시작\n이어진 줄",
      ];
      let nodes = ((prose(steps[0]!, 0) as unknown as FakeEl).children as FakeEl[]).slice();
      for (let s = 1; s < steps.length; s += 1) {
        const prev = steps[s - 1]!;
        const next = steps[s]!;
        const split = findStableProseSplit(prev, next);
        if (split) {
          const tailBase = split.tailStartLine - 1;
          const tailNodes = (prose(split.tailText, tailBase, { from: tailBase }) as unknown as FakeEl).children as FakeEl[];
          nodes = [...nodes.slice(0, split.keepBlocks), ...tailNodes];
        } else {
          nodes = (prose(next, 0) as unknown as FakeEl).children as FakeEl[];
        }
        const fullNodes = (prose(next, 0) as unknown as FakeEl).children as FakeEl[];
        expect(nodes.map(serialize)).toEqual(fullNodes.map(serialize));
      }
    } finally {
      restore();
    }
  });
});

describe("글 속의 MR·PR", () => {
  const lab = { forge: "gitlab", host: "gitlab.example.com", path: "farm/barn" } as const;
  const hub = { forge: "github", host: "github.com", path: "farm/barn" } as const;
  /** data-mr-open 이 달린 것들: [태그, 번호, 글]. */
  const opens = (el: FakeEl): Array<[string, string, string]> => [
    ...(el.attrs["data-mr-open"] ? [[el.tagName, el.attrs["data-mr-open"], el.textContent] as [string, string, string]] : []),
    ...el.children.flatMap((c) => (typeof c === "string" ? [] : opens(c))),
  ];
  const draw = async (md: string, repo?: typeof lab | typeof hub): Promise<FakeEl> => {
    const { prose } = await import("./dom.ts");
    return prose(md, undefined, { repo }) as unknown as FakeEl;
  };

  test("이 저장소의 주소는 링크를 그대로 두고 표식만 단다", async () => {
    const restore = installFakeDom();
    try {
      const url = "https://gitlab.example.com/farm/barn/-/merge_requests/1398";
      const frag = await draw(`[!1398](${url}) 와 <a href="${url}/diffs">여기</a>, ${url}.`, lab);
      expect(opens(frag)).toEqual([["A", "1398", "!1398"], ["A", "1398", "여기"], ["A", "1398", url]]);
      const a = (frag.children[0] as FakeEl).children.find((c): c is FakeEl => typeof c !== "string")!;
      expect(a.attrs).toMatchObject({ href: url, target: "_blank", rel: "noreferrer" });
      expect(a.attrs.title).toBeTruthy();
      expect(opens(await draw(`${url}#note_1 [x](https://gitlab.example.com/farm/barn/-/issues/3) https://gitlab.example.com/other/barn/-/merge_requests/3`, lab))).toEqual([]);
    } finally {
      restore();
    }
  });

  test("백틱과 본문의 언급은 단추로 — 제목·목록·표·굵은 글에서도", async () => {
    const restore = installFakeDom();
    try {
      const md = ["## MR !1", "- `!2` 와 **MR !3**", "", "| 번호 |", "|---|", "| `MR !4` |", "", "> MR!5 를 봅니다"].join("\n");
      expect(opens(await draw(md, lab))).toEqual([["BUTTON", "1", "MR !1"], ["BUTTON", "2", "!2"], ["BUTTON", "3", "MR !3"], ["BUTTON", "4", "MR !4"], ["BUTTON", "5", "MR!5"]]);
      expect(opens(await draw("`PR #42` 와 PR#7, #9 와 `#9` 는 이슈일 수 있다", hub))).toEqual([["BUTTON", "42", "PR #42"], ["BUTTON", "7", "PR#7"]]);
    } finally {
      restore();
    }
  });

  test("코드 블록·링크의 이름·저장소를 모르는 글에서는 만들지 않는다", async () => {
    const restore = installFakeDom();
    try {
      expect(opens(await draw("```\nMR !12 `!12`\n```\n\n```ts\n// MR !12\nconst a = 1;\n```\n\n~~~~\nMR !12\n~~~~", lab))).toEqual([]);
      expect(opens(await draw("[MR !12](https://example.com/x) `echo MR !12`", lab))).toEqual([]);
      const plain = await draw("MR !12 와 `!12`");
      expect(opens(plain)).toEqual([]);
      expect(plain.textContent).toBe("MR !12 와 !12");
    } finally {
      restore();
    }
  });
});
