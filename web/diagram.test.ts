import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { diagramBox, repaintDiagrams, resetDiagrams } from "./diagram.ts";
import { drawDiagramsWith, prose } from "./dom.ts";

// 글(prose)이 만든 상자가 그림이 되기까지를 본다. 브라우저의 것(교차 보기, blob 주소, 문서에서 찾기)만 흉내 낸다.
const g = globalThis as unknown as Record<string, any>;
const saved: Record<string, unknown> = {};
const NAMES = ["document", "IntersectionObserver", "window", "location"] as const;

/** 화면에 붙어 있는 상자들과, 그 가운데 보이는 것. */
let page: any[] = [];
let visible: (el: any) => boolean = () => true;
/** 그림이 걸자마자 준비되는지. */
let complete = true;
let watching = 0;
let looked = 0;
let heard: string[] = [];
/** window 에 걸린 것을 부른다. */
let fire: (type: string, target?: object, more?: object) => void = () => {};
/** 그리개를 받은 주소. */
let loaded: string[] = [];
/** 앞 시험이 버린 상자는 뒤늦게 치워진다. 그 주소와 섞이지 않게 번호를 이어 매긴다. */
let serial = 0;
let madeUrls: string[] = [];
let revoked: string[] = [];
let calls: string[] = [];
let answer: (src: string, theme: string) => Promise<{ svg: string; width: number; height: number }>;
const realCreate = URL.createObjectURL;
const realRevoke = URL.revokeObjectURL;

function node(tag: string): any {
  const el: any = { tagName: tag.toUpperCase(), className: "", attrs: {} as Record<string, string>, dataset: {}, children: [], on: {} as Record<string, () => void>, vars: {} as Record<string, string>, hidden: false, complete };
  el.style = { setProperty: (k: string, v: string) => void (el.vars[k] = v) };
  el.setAttribute = (k: string, v: string) => {
    el.attrs[k] = v;
    if (k === "hidden") el.hidden = true;
  };
  el.append = (...c: any[]) => void el.children.push(...c);
  el.addEventListener = (type: string, fn: () => void) => void (el.on[type] = fn);
  Object.defineProperty(el, "textContent", { get: () => el.children.map((c: any) => (typeof c === "string" ? c : c.textContent)).join(""), set: (v: string) => void (el.children = [v]) });
  return el;
}

beforeEach(() => {
  for (const n of NAMES) saved[n] = g[n];
  page = [];
  visible = () => true;
  complete = true;
  watching = looked = 0;
  heard = [];
  loaded = [];
  madeUrls = [];
  revoked = [];
  calls = [];
  answer = async (src, theme) => ({ svg: `<svg>${theme}:${src}</svg>`, width: 100, height: 50 });
  g.document = {
    documentElement: { lang: "ko" },
    body: { dataset: { theme: "day" } },
    createElement: node,
    createElementNS: (_: string, tag: string) => node(tag),
    createDocumentFragment: () => node("#fragment"),
    createTextNode: (s: string) => s,
    querySelectorAll: (q: string) => page.filter((el) => el.dataset.mmd === /="(\w+)"/.exec(q)![1]),
  };
  const ears = new Map<string, (e: object) => void>();
  fire = (type, target = {}, more = {}) => heard.includes(type) && ears.get(type)!({ type, target, ...more });
  g.location = { href: "http://x/" };
  g.window = { addEventListener: (type: string, fn: (e: object) => void) => (ears.set(type, fn), void heard.push(type)), removeEventListener: (type: string) => void (heard = heard.filter((t) => t !== type)) };
  g.IntersectionObserver = class {
    seen: any[] = [];
    constructor(readonly tell: (seen: any[]) => void) {
      watching += 1;
      looked += 1;
      setTimeout(() => this.tell(this.seen.map((target) => ({ target, isIntersecting: visible(target) }))), 0);
    }
    observe(el: any): void {
      this.seen.push(el);
    }
    disconnect(): void {
      watching -= 1;
    }
  };
  URL.createObjectURL = () => {
    madeUrls.push(`blob:${(serial += 1)}`);
    return madeUrls.at(-1)!;
  };
  URL.revokeObjectURL = (u) => void revoked.push(u);
  resetDiagrams(async (url) => {
    loaded.push(url);
    return { draw: (src, theme) => (calls.push(`${theme}:${src}`), answer(src, theme)) };
  });
  drawDiagramsWith(diagramBox);
});

afterEach(async () => {
  // 남은 상자가 다음 시험의 눈에 띄지 않게 다 치우고 끝낸다.
  setSystemTime();
  page = [];
  await settle();
  drawDiagramsWith(undefined);
  resetDiagrams();
  URL.createObjectURL = realCreate;
  URL.revokeObjectURL = realRevoke;
  for (const n of NAMES) g[n] = saved[n];
});

const settle = (): Promise<void> => Bun.sleep(20);
const fence = (src: string): string => `\`\`\`mermaid\n${src}\n\`\`\``;
/** 글을 그려 화면에 붙인다. */
function put(md: string, options?: Parameters<typeof prose>[2]): any[] {
  const els = (prose(md, undefined, options) as any).children;
  page.push(...els);
  return els;
}
const find = (el: any, cls: string): any => el.children.find((c: any) => c?.className === cls) ?? el.children.map((c: any) => (c?.children ? find(c, cls) : undefined)).find(Boolean);
const imgOf = (el: any): any => find(el, "mmd-pic")?.children[0];

describe("머메이드 상자", () => {
  test("그리기 전에는 코드 상자 그대로이고, 보이면 그림과 전환 단추가 나온다", async () => {
    const [el] = put(fence("graph TD"));
    expect([el.className, el.dataset.mmd, el.dataset.view, find(el, "mmd-turn").hidden]).toEqual(["code has-head", "wait", undefined, true]);
    expect(el.textContent).toContain("graph TD");
    await settle();
    expect([el.dataset.mmd, el.dataset.view, find(el, "mmd-turn").hidden]).toEqual(["drawn", "pic", false]);
    expect([imgOf(el).attrs.src, imgOf(el).attrs.width, imgOf(el).vars["--w"]]).toEqual([madeUrls[0], "100", "100px"]);
    find(el, "mmd-turn").on.click();
    expect(el.dataset.view).toBe("code");
    // 글이 다시 그려져도 고른 보기가 남는다.
    expect(put(fence("graph TD"))[0].dataset.view).toBe("code");
    // 다 그린 뒤에는 보는 것도 듣는 것도 없다.
    page = [el];
    await settle();
    expect([watching, heard]).toEqual([0, []]);
  });

  test("그림이 읽히기 전까지는 코드를 걷지 않는다", async () => {
    complete = false;
    const [el] = put(fence("graph TD"));
    await settle();
    expect([el.dataset.mmd, el.dataset.view]).toEqual(["drawn", undefined]);
    imgOf(el).on.load();
    expect(el.dataset.view).toBe("pic");
  });

  test("안 보이는 상자는 그리지 않고, 옵저버는 한 번 보고 끊는다", async () => {
    visible = () => false;
    const [el] = put(fence("graph LR"));
    await settle();
    expect([calls, el.dataset.mmd, watching, looked]).toEqual([[], "wait", 0, 1]);
    expect(heard).toContain("scroll");
    await settle();
    expect(looked).toBe(1);
  });

  test("기다리는 상자가 있어도 글 칸과 터미널에 치는 글자로는 다시 보지 않는다", async () => {
    visible = () => false;
    put(fence("graph LR"));
    await settle();
    const field = { matches: (q: string) => q.split(", ").includes("textarea") };
    for (let i = 0; i < 5; i += 1) fire("keydown", field);
    await Bun.sleep(150);
    expect(looked).toBe(1);
  });

  test("상자를 품지 않은 것(출력이 흐르는 터미널)의 스크롤로는 다시 보지 않고, 품은 것의 스크롤로는 본다", async () => {
    visible = () => false;
    const [el] = put(fence("graph LR"));
    await settle();
    visible = () => true;
    for (let i = 0; i < 5; i += 1) fire("scroll", { querySelector: () => null });
    await Bun.sleep(150);
    expect([looked, el.dataset.mmd]).toEqual([1, "wait"]);
    fire("scroll", { querySelector: (q: string) => (q === '[data-mmd="wait"]' ? el : null) });
    await Bun.sleep(150);
    expect([looked, el.dataset.mmd]).toEqual([2, "drawn"]);
  });

  test.each([
    ["글 칸 밖의 단축키", { matches: () => false }, {}],
    ["문서에 바로 온 키", {}, {}],
    ["글을 치던 중의 Alt+숫자", { matches: () => true }, { altKey: true }],
  ])("누르기·스크롤 없이 키로만 펴져도 그린다: %s", async (_, target, more) => {
    visible = () => false;
    const [el] = put(fence("graph LR"));
    await settle();
    visible = () => true;
    fire("keydown", target, more);
    await Bun.sleep(150);
    expect([looked, el.dataset.mmd]).toEqual([2, "drawn"]);
  });

  test("덜 쓴 것(안 닫힌 울타리, 잘린 글의 끝)과 다른 언어는 머메이드 상자로 만들지 않는다", async () => {
    const [open] = put("```mermaid\ngraph TD");
    const [cut] = put(fence("graph TD"), { cut: true });
    const [ts] = put("```ts\nconst a = 1;\n```");
    await settle();
    for (const el of [open, cut, ts]) expect([el.dataset.mmd, find(el, "mmd-turn")]).toEqual([undefined, undefined]);
    expect(calls).toEqual([]);
  });

  test("문법이 틀리면 코드로 남고, 다시 그려도 또 해 보지 않는다", async () => {
    answer = async () => {
      throw new Error("SYNTAX");
    };
    const [el] = put(fence("graph ["));
    await settle();
    expect([el.dataset.mmd, el.dataset.view, find(el, "mmd-turn").hidden, imgOf(el)]).toEqual(["plain", undefined, true, undefined]);
    const [next] = put(fence("graph ["));
    await settle();
    expect([next.dataset.mmd, calls.length]).toEqual(["plain", 1]);
  });

  test.each([
    ["크롬", new TypeError("Failed to fetch dynamically imported module: /diagram/x.js")],
    ["사파리", new TypeError("Importing a module script failed.")],
    ["사파리 오프라인", new TypeError("Load failed")],
    ["파이어폭스", new TypeError("error loading dynamically imported module: /diagram/x.js")],
    ["mermaid 가 감싼 것", Object.assign(new Error("Failed to fetch dynamically imported module: /diagram/x.js", { cause: new TypeError("Failed to fetch dynamically imported module: /diagram/x.js") }), { name: "MermaidError" })],
  ])("그리개를 받지 못한 것은 틀린 원문으로 적지 않고, 쉬는 동안 다시 받지 않는다: %s", async (_, failure) => {
    answer = async () => {
      throw failure;
    };
    const [el] = put(fence("graph A"));
    await settle();
    expect(el.dataset.mmd).toBe("wait");
    put(fence("graph B"));
    await settle();
    expect(calls.length).toBe(1);
    // 쉬고 나면 다시 받는데, 브라우저가 기억하는 옛 첫 파일이 돌아오지 않게 주소가 다르다.
    answer = async () => ({ svg: "<svg/>", width: 1, height: 1 });
    setSystemTime(Date.now() + 31_000);
    fire("click");
    await Bun.sleep(150);
    expect(el.dataset.mmd).toBe("drawn");
    expect(loaded).toEqual(["http://x/diagram/mermaid-draw.js", "http://x/diagram/mermaid-draw.js?r=1"]);
  });

  test("같은 원문은 한 번만 그리고, 다시 그린 글에는 같은 주소를 바로 건다", async () => {
    const a = put(fence("graph TD"))[0];
    const b = put(fence("graph TD"))[0];
    await settle();
    const c = put(fence("graph TD"))[0];
    expect([a, b, c].map((el) => imgOf(el).attrs.src)).toEqual([madeUrls[0], madeUrls[0], madeUrls[0]]);
    expect(c.dataset.mmd).toBe("drawn");
    expect([calls.length, madeUrls.length]).toEqual([1, 1]);
  });

  test("테마가 바뀌면 그 색으로 다시 그리고, 아무도 안 쓰는 앞 그림의 주소를 거둔다", async () => {
    const [el] = put(fence("graph TD"));
    await settle();
    g.document.body.dataset.theme = "night";
    repaintDiagrams();
    // 새 그림이 나올 때까지 있던 그림을 둔다.
    const [before] = madeUrls;
    expect([el.dataset.view, imgOf(el).attrs.src, revoked.includes(before!)]).toEqual(["pic", before, false]);
    await settle();
    expect([calls, imgOf(el).attrs.src, revoked.includes(before!)]).toEqual([["day:graph TD", "night:graph TD"], madeUrls[1], true]);
  });

  test("상자가 버려져 치워지면 주소를 거둔다", async () => {
    await (async () => {
      put(fence("graph GC"));
      await settle();
      page = [];
    })();
    for (let i = 0; i < 40 && !revoked.includes(madeUrls[0]!); i += 1) {
      Bun.gc(true);
      await Bun.sleep(10);
    }
    expect(madeUrls.length).toBe(1);
    expect(revoked).toContain(madeUrls[0]!);
  });

  test("브라우저가 읽지 못하는 그림이면 코드로 되돌린다", async () => {
    const [el] = put(fence("graph TD"));
    await settle();
    imgOf(el).on.error();
    expect([el.dataset.mmd, el.dataset.view, find(el, "mmd-turn").hidden]).toEqual(["plain", undefined, true]);
    expect(put(fence("graph TD"))[0].dataset.mmd).toBe("plain");
  });

  test("붙들어 두는 그림에는 상한이 있다", async () => {
    for (let i = 0; i < 25; i += 1) put(fence(`graph ${i}`));
    await settle();
    expect(calls.length).toBe(25);
    put(fence("graph 24"));
    put(fence("graph 0"));
    await settle();
    expect(calls.length).toBe(26);
  });
});
