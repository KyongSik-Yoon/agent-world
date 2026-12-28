// `bun test` 가 시험 파일보다 먼저 읽는 가짜 브라우저(bunfig.toml 의 [test] preload).
//
// web/ 의 모듈은 읽히는 순간 document·location·matchMedia 를 본다(i18n.ts·key.ts·term.ts). 시험은 한 프로세스에서 이어 돌고
// 읽다가 실패한 모듈은 실패한 채로 남으므로, 흉내를 빠뜨린 시험 파일 하나가 뒤따르는 파일까지 통째로 떨어뜨린다. 파일마다
// 따로 두면 먼저 돈 파일의 모자란 흉내가 남아 차례에 따라서도 깨진다. 그래서 흉내는 여기 한 벌만 두고, 모자라면 여기에 보탠다.
export {};

class FakeNode {
  nodeType: number;
  parentNode: FakeContainer | null = null;
  data = "";
  constructor(nodeType: number, data = "") {
    this.nodeType = nodeType;
    this.data = data;
  }
  get textContent(): string {
    return this.data;
  }
  set textContent(v: string) {
    this.data = v;
  }
  remove(): void {
    if (!this.parentNode) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
    this.parentNode = null;
  }
}
class FakeContainer extends FakeNode {
  childNodes: FakeNode[] = [];
  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  hasChildNodes(): boolean {
    return this.childNodes.length > 0;
  }
  override get textContent(): string {
    return this.childNodes.map((n) => n.textContent).join("");
  }
  override set textContent(v: string) {
    this.replaceChildren(...(v ? [new FakeNode(3, v)] : []));
  }
  append(...items: Array<FakeNode | string>): void {
    for (const item of items) {
      if (typeof item === "string") {
        const t = new FakeNode(3, item);
        t.parentNode = this;
        this.childNodes.push(t);
      } else if (item.nodeType === 11) {
        for (const child of [...(item as FakeContainer).childNodes]) this.append(child);
      } else {
        item.remove();
        item.parentNode = this;
        this.childNodes.push(item);
      }
    }
  }
  insertBefore(node: FakeNode, ref: FakeNode | null): FakeNode {
    if (node.nodeType === 11) {
      for (const child of [...(node as FakeContainer).childNodes]) this.insertBefore(child, ref);
      return node;
    }
    node.remove();
    const idx = ref ? this.childNodes.indexOf(ref) : -1;
    node.parentNode = this;
    if (idx >= 0) this.childNodes.splice(idx, 0, node);
    else this.childNodes.push(node);
    return node;
  }
  get children(): FakeNode[] {
    return this.childNodes.filter((n) => n.nodeType === 1);
  }
  get lastElementChild(): FakeNode | null {
    return this.children.at(-1) ?? null;
  }
  prepend(...items: Array<FakeNode | string>): void {
    const first = this.childNodes[0] ?? null;
    for (const item of items) {
      const node = typeof item === "string" ? new FakeNode(3, item) : item;
      this.insertBefore(node, first);
    }
  }
  replaceChildren(...items: Array<FakeNode | string>): void {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    this.append(...items);
  }
}
class FakeElement extends FakeContainer {
  tagName: string;
  value = "";
  rows = 1;
  autocapitalize = "";
  spellcheck = false;
  hidden = false;
  disabled = false;
  open = false;
  readonly dataset: Record<string, string> = {};
  style: Record<string, string> = { cssText: "" };
  private readonly classes = new Set<string>();
  private readonly listeners = new Map<string, Array<(e: unknown) => void>>();
  constructor(tag: string) {
    super(1);
    this.tagName = tag.toUpperCase();
  }
  get className(): string {
    return [...this.classes].join(" ");
  }
  set className(v: string) {
    this.classes.clear();
    for (const c of v.split(/\s+/)) if (c) this.classes.add(c);
  }
  classList = {
    add: (...names: string[]) => {
      for (const n of names) if (n) this.classes.add(n);
    },
    remove: (...names: string[]) => {
      for (const n of names) this.classes.delete(n);
    },
    contains: (name: string) => this.classes.has(name),
    toggle: (name: string, force?: boolean) => {
      const on = force ?? !this.classes.has(name);
      if (on) this.classes.add(name);
      else this.classes.delete(name);
      return on;
    },
  };
  setAttribute(): void {}
  getAttribute(): string | null {
    return null;
  }
  scrollIntoView(): void {}
  focus(): void {}
  showModal(): void {
    this.open = true;
  }
  close(): void {
    if (!this.open) return;
    this.open = false;
    this.dispatch("close", {});
  }
  click(): void {
    this.dispatch("click", {});
  }
  dispatchEvent(e: { type: string }): boolean {
    this.dispatch(e.type, e as unknown as Record<string, unknown>);
    return true;
  }
  addEventListener(type: string, fn: (e: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  dispatch(type: string, event: Record<string, unknown>): void {
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }
}

const g = globalThis as unknown as Record<string, unknown>;
g.devicePixelRatio = 1;
g.window = { addEventListener: () => {} };
g.location = { hash: "", pathname: "/", search: "" };
g.document = {
  hidden: false,
  documentElement: { lang: "ko" },
  head: { append: () => {} },
  addEventListener: () => {},
  removeEventListener: () => {},
  createElement: (tag: string) => new FakeElement(tag),
  createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
  createTextNode: (data: string) => new FakeNode(3, data),
  createDocumentFragment: () => new FakeContainer(11),
};
g.Node = { TEXT_NODE: 3 };
// 시험이 끝난 뒤에 도는 늦은 타이머(beat.ts 의 rideFrame)가 다음 시험 파일을 떨어뜨리지 않게, 바탕에도 둔다.
g.requestAnimationFrame = () => 0;
g.cancelAnimationFrame = () => {};
g.matchMedia = () => ({
  matches: false,
  addEventListener: () => {},
  removeEventListener: () => {},
});
