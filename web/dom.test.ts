import { describe, expect, test } from "bun:test";

// Bun 테스트 환경에서 최소 DOM 노드만 흉내 내어 prose() 의 코드 블록·언어 태그·닫힘 울타리를 검증한다.
class FakeEl {
  tagName: string;
  className = "";
  attrs: Record<string, string> = {};
  dataset: Record<string, string> = {};
  children: Array<FakeEl | string> = [];
  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }
  setAttribute(k: string, v: string): void {
    this.attrs[k] = v;
  }
  append(...nodes: Array<FakeEl | string>): void {
    for (const n of nodes) this.children.push(n);
  }
  appendChild<T extends FakeEl | string>(node: T): T {
    this.children.push(node);
    return node;
  }
  addEventListener(): void {}
  get textContent(): string {
    return this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("");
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
  test("언어 태그가 있으면 .code.has-lang 헤더를 만들고 닫힘 울타리를 정확히 판별한다", async () => {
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
      expect(box.className).toBe("code has-lang");
      const head = box.children[0] as FakeEl;
      expect(head.className).toBe("code-head");
      const lang = head.children[0] as FakeEl;
      expect(lang.className).toBe("code-lang");
      expect(lang.textContent).toBe("markdown");
      const pre = box.children[1] as FakeEl;
      expect(pre.textContent).toBe("```ts\nconst a = 1;\n```");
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
      expect(box2.className).toBe("code has-lang");
      expect(((box2.children[0] as FakeEl).children[0] as FakeEl).textContent).toBe("ts12");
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
});
