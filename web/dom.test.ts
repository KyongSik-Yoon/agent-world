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
