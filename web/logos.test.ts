import { afterEach, beforeEach, describe, expect, test } from "bun:test";

// Bun 테스트 환경에서 logos.ts 의 정지 SVG 생성 및 .logo-strip 전환 시 <svg> 분리를 검증하는 최소 DOM 목.
class MockNode {
  tagName: string;
  className = "";
  attrs: Record<string, string> = {};
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  innerHTML = "";
  children: MockNode[] = [];
  parentNode: MockNode | null = null;
  classList = {
    contains: (c: string) => this.className.split(/\s+/).includes(c),
  };
  constructor(tag: string) {
    this.tagName = tag.toLowerCase();
  }
  get isConnected(): boolean {
    let p: MockNode | null = this;
    while (p) {
      if (p.tagName === "body") return true;
      p = p.parentNode;
    }
    return false;
  }
  setAttribute(k: string, v: string): void {
    this.attrs[k] = v;
  }
  hasAttribute(k: string): boolean {
    return k in this.attrs;
  }
  toggleAttribute(k: string, force?: boolean): boolean {
    const on = force ?? !(k in this.attrs);
    if (on) this.attrs[k] = "";
    else delete this.attrs[k];
    return on;
  }
  append(...nodes: MockNode[]): void {
    for (const n of nodes) {
      if (n.parentNode) n.remove();
      n.parentNode = this;
      this.children.push(n);
    }
  }
  remove(): void {
    if (!this.parentNode) return;
    const i = this.parentNode.children.indexOf(this);
    if (i >= 0) this.parentNode.children.splice(i, 1);
    this.parentNode = null;
  }
  cloneNode(_deep?: boolean): MockNode {
    const c = new MockNode(this.tagName);
    c.className = this.className;
    c.attrs = { ...this.attrs };
    c.dataset = { ...this.dataset };
    c.innerHTML = this.innerHTML;
    return c;
  }
  querySelector(sel: string): MockNode | null {
    for (const child of this.children) {
      if (sel === "svg" && child.tagName === "svg") return child;
      if (sel === ".logo-strip" && child.classList.contains("logo-strip")) return child;
      const found = child.querySelector(sel);
      if (found) return found;
    }
    return null;
  }
}

describe("web/logos 정지 SVG 경량화 및 활성 띠 분리", () => {
  const g = globalThis as Record<string, unknown>;
  const saved = {
    document: g.document,
    HTMLElement: g.HTMLElement,
    matchMedia: g.matchMedia,
    Image: g.Image,
    URL: g.URL,
  };
  let body: MockNode;

  beforeEach(() => {
    body = new MockNode("body");
    g.HTMLElement = MockNode;
    g.matchMedia = () => ({ matches: false });
    g.Image = class {
      src = "";
      async decode(): Promise<void> {}
    };
    g.URL = {
      createObjectURL: () => "blob:mock-strip",
      revokeObjectURL: () => {},
    };
    g.document = {
      body,
      getElementById: () => null,
      createElement: (tag: string) => {
        if (tag === "canvas") {
          return {
            width: 0,
            height: 0,
            getContext: () => ({ drawImage: () => {} }),
            toBlob: (cb: (b: Blob) => void) => cb(new Blob(["ok"])),
          };
        }
        return new MockNode(tag);
      },
      createElementNS: (_ns: string, tag: string) => new MockNode(tag),
    };
  });

  afterEach(() => {
    g.document = saved.document;
    g.HTMLElement = saved.HTMLElement;
    g.matchMedia = saved.matchMedia;
    g.Image = saved.Image;
    g.URL = saved.URL;
  });

  test("모든 정지 로고 SVG 와 공유 defs 에 feGaussianBlur 필터가 없다", async () => {
    const { logoTile } = await import(`./logos.ts?test=${Date.now()}`);
    const keys = [
      "claude",
      "claude-code+fable",
      "claude+haiku",
      "agy",
      "agy-orch+carbon",
      "agy-twin+neon",
      "sakana",
      "sakana+ultra",
      "sakana+namazu",
      "sakana+marlin",
    ];
    for (const key of keys) {
      const tile = logoTile(key, 26, false) as unknown as MockNode;
      const svg = tile.querySelector("svg");
      expect(svg).not.toBeNull();
      expect(svg!.innerHTML).not.toContain("feGaussianBlur");
      expect(svg!.innerHTML).not.toContain("filter=");
    }
    const defsSvg = body.children.find((c) => c.tagName === "svg");
    expect(defsSvg).toBeDefined();
    expect(defsSvg!.innerHTML).not.toContain("feGaussianBlur");
    expect(defsSvg!.innerHTML).not.toContain("<filter");
  });

  test("활성 .logo-strip 이 붙으면 정지 SVG 를 DOM 에서 분리하고 정지 시 복원한다", async () => {
    const { logoTile, setLogoActive } = await import(`./logos.ts?strip=${Date.now()}`);
    const tile = logoTile("claude", 26, true) as unknown as MockNode;
    body.append(tile);
    // bake 비동기 완료 대기
    for (let i = 0; i < 10; i += 1) await Promise.resolve();

    expect(tile.querySelector(".logo-strip")).not.toBeNull();
    expect(tile.querySelector("svg")).toBeNull();

    // 비활성화하면 띠가 제거되고 정지 SVG 가 복원된다.
    setLogoActive(tile as unknown as Element, false);
    expect(tile.querySelector(".logo-strip")).toBeNull();
    expect(tile.querySelector("svg")).not.toBeNull();

    // 이미 구워 둔 띠로 새 활성 타일을 만들면 정지 SVG 를 애초에 붙이지 않는다.
    const tile2 = logoTile("claude", 26, true) as unknown as MockNode;
    expect(tile2.querySelector(".logo-strip")).not.toBeNull();
    expect(tile2.querySelector("svg")).toBeNull();
  });
});
