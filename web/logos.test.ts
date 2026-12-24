import { afterEach, beforeEach, describe, expect, test } from "bun:test";

// Bun 테스트 환경에서 logos.ts 의 정지 SVG 생성 및 .logo-strip 전환 시 <svg> 분리를 검증하는 최소 DOM 목.
class MockNode {
  tagName: string;
  className = "";
  hidden = false;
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
  contains(node: MockNode | null): boolean {
    let p: MockNode | null = node;
    while (p) {
      if (p === this) return true;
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
  let elementsById: Record<string, MockNode>;

  beforeEach(() => {
    body = new MockNode("body");
    elementsById = {};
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
      getElementById: (id: string) => elementsById[id] ?? null,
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
      expect(svg!.innerHTML).not.toContain("logo-agy-halo");
      expect(svg!.innerHTML).not.toContain("logo-sakana-halo");
      expect(svg!.innerHTML).not.toContain("lg-clawd-halo");
    }
    const defsSvg = body.children.find((c) => c.tagName === "svg");
    expect(defsSvg).toBeDefined();
    expect(defsSvg!.innerHTML).not.toContain("feGaussianBlur");
    expect(defsSvg!.innerHTML).not.toContain("<filter");
    expect(defsSvg!.innerHTML).not.toContain("lg-clawd-halo");
    expect(defsSvg!.innerHTML).not.toContain("lg-sakana-halo");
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

  test("목록 서랍을 열면(setRosterVisible(true)) 활성 로고가 있을 때 solo 기상 콜백을 호출한다", async () => {
    const roster = new MockNode("aside");
    const detail = new MockNode("section");
    detail.hidden = false;
    body.append(roster, detail);
    elementsById = { roster, detail };

    const { logoTile, onDetailStrip, setRosterVisible, hasDetailStrip } = await import(`./logos.ts?wake=${Date.now()}`);
    let woke = 0;
    onDetailStrip(() => {
      woke += 1;
    });

    // 모바일에서 서랍을 닫아 둔 채 목록 안에만 활성 로고 띠가 있다.
    setRosterVisible(false);
    const tile = logoTile("claude", 26, true) as unknown as MockNode;
    roster.append(tile);
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    expect(hasDetailStrip()).toBe(false);
    expect(woke).toBe(0);

    // 서랍을 열면 hasDetailStrip() 이 true 가 되고 onDetailWake 가 즉시 호출된다.
    setRosterVisible(true);
    expect(hasDetailStrip()).toBe(true);
    expect(woke).toBe(1);
  });

  test("#detail 이 hidden 상태이면 그 안의 로고 띠는 hasDetailStrip 과 stepLogos 에서 건너뛴다", async () => {
    const roster = new MockNode("aside");
    const detail = new MockNode("section");
    detail.hidden = true;
    body.append(roster, detail);
    elementsById = { roster, detail };

    const { logoTile, hasDetailStrip, stepLogos } = await import(`./logos.ts?hiddenDetail=${Date.now()}`);
    const detailTile = logoTile("claude", 26, true) as unknown as MockNode;
    detail.append(detailTile);
    for (let i = 0; i < 10; i += 1) await Promise.resolve();

    const strip = detailTile.querySelector(".logo-strip")!;
    expect(strip).not.toBeNull();
    const before = strip.style.transform;

    // rosterVisible 은 기본 true 지만, 숨겨진 #detail 안의 띠만 있을 때는 false 를 돌려주고 transform 도 건드리지 않는다.
    expect(hasDetailStrip()).toBe(false);
    stepLogos();
    expect(strip.style.transform).toBe(before);

    // #detail 이 다시 보이면 정상적으로 감지되고 한 칸 넘어간다.
    detail.hidden = false;
    expect(hasDetailStrip()).toBe(true);
    stepLogos();
    expect(strip.style.transform).not.toBe(before);
  });
});
