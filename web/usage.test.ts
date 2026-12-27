import { describe, expect, jest, test } from "bun:test";
import type { UsageView, UsageWindow } from "../shared/types.ts";
import { pickTopUsageIndex, resetClockShort, resetText, usageLevel } from "./usage.ts";

const viewOf = (vendor: string, windows: UsageWindow[] = [], creditUsd?: number): UsageView => ({
  vendor,
  windows,
  ...(creditUsd !== undefined ? { creditUsd } : {}),
});

describe("usageLevel 과 pickTopUsageIndex (10-C)", () => {
  test("창 사용률과 종량제 크레딧이 모두 있으면 더 높은 심각도를 하네스 레벨로 택한다", () => {
    expect(usageLevel(viewOf("claude", [{ usedPct: 50 }]))).toBe("ok");
    expect(usageLevel(viewOf("claude", [{ usedPct: 70 }]))).toBe("warn");
    expect(usageLevel(viewOf("claude", [{ usedPct: 90 }]))).toBe("full");

    expect(usageLevel(viewOf("agy", [], 10))).toBe("ok");
    expect(usageLevel(viewOf("agy", [], 1.5))).toBe("warn");
    expect(usageLevel(viewOf("agy", [], 0))).toBe("full");

    // 창은 여유(30%)지만 크레딧이 고갈($0)이면 full 이 된다.
    expect(usageLevel(viewOf("agy", [{ usedPct: 30 }], 0))).toBe("full");
    // 창은 여유(40%)지만 크레딧이 부족($1.2)이면 warn 이 된다.
    expect(usageLevel(viewOf("agy", [{ usedPct: 40 }], 1.2))).toBe("warn");
    // 창이 95%(full)이고 크레딧이 넉넉($10)해도 full 이 된다.
    expect(usageLevel(viewOf("agy", [{ usedPct: 95 }], 10))).toBe("full");
    // 창도 크레딧도 없으면 ok.
    expect(usageLevel(viewOf("codex", []))).toBe("ok");
  });

  test("빈 목록이면 -1 을 돌려준다", () => {
    expect(pickTopUsageIndex([])).toBe(-1);
  });

  test("windows 가 비어 있고 크레딧이 고갈된 full 하네스가 ok/warn 사용률 하네스보다 최우선으로 선택된다", () => {
    const views = [
      viewOf("claude", [{ usedPct: 50 }]), // ok
      viewOf("codex", [{ usedPct: 82 }]), // warn
      viewOf("agy", [], 0), // full (크레딧 고갈)
    ];
    expect(pickTopUsageIndex(views)).toBe(2);
  });

  test("창은 낮아도 크레딧 고갈로 full 이 된 하네스가 warn 하네스를 앞선다", () => {
    const views = [
      viewOf("claude", [{ usedPct: 85 }]), // warn
      viewOf("agy", [{ usedPct: 20 }], 0), // full
    ];
    expect(pickTopUsageIndex(views)).toBe(1);
  });

  test("warn 크레딧 하네스($1.00)가 ok 사용률 하네스(65%)보다 우선한다", () => {
    const views = [
      viewOf("claude", [{ usedPct: 65 }]), // ok
      viewOf("agy", [], 1.0), // warn
    ];
    expect(pickTopUsageIndex(views)).toBe(1);
  });

  test("같은 심각도 안에서는 usedPct 가 높은 쪽을 고르고, 둘 다 usedPct 가 없으면 creditUsd 가 낮은 쪽을 고른다", () => {
    expect(
      pickTopUsageIndex([
        viewOf("claude", [{ usedPct: 72 }]),
        viewOf("codex", [{ usedPct: 86 }]),
        viewOf("agy", [{ usedPct: 78 }]),
      ]),
    ).toBe(1);

    expect(
      pickTopUsageIndex([
        viewOf("claude", [{ usedPct: 91 }]),
        viewOf("codex", [{ usedPct: 97 }]),
      ]),
    ).toBe(1);

    // 같은 ok 레벨에서 창 사용률이 있는 쪽이 종량제 단독보다 우선한다.
    expect(
      pickTopUsageIndex([
        viewOf("agy", [], 10),
        viewOf("claude", [{ usedPct: 50 }]),
      ]),
    ).toBe(1);

    // 둘 다 usedPct 가 없으면 잔액이 적은 쪽이 우선한다.
    expect(
      pickTopUsageIndex([
        viewOf("agy", [], 1.5),
        viewOf("sakana", [], 0.35),
      ]),
    ).toBe(1);

    expect(
      pickTopUsageIndex([
        viewOf("agy", [], 12),
        viewOf("sakana", [], 3.5),
      ]),
    ).toBe(1);
  });
});

describe("resetClockShort 과 resetText (10-C)", () => {
  test("같은 날이면 시:분(HH:MM)만, 다른 날이면 월/일 시:분(M/D HH:MM)으로 표시한다", () => {
    const base = new Date(2026, 11, 27, 15, 30, 0).getTime(); // 2026-12-27 15:30
    const sameDay = new Date(2026, 11, 27, 19, 0, 0).getTime(); // 2026-12-27 19:00
    const nextDay = new Date(2026, 11, 28, 9, 5, 0).getTime(); // 2026-12-28 09:05

    expect(resetClockShort(sameDay, base)).toBe("19:00");
    expect(resetClockShort(nextDay, base)).toBe("12/28 09:05");

    expect(resetText({ usedPct: 54, resetsAt: sameDay }, base)).toBe("3시간 30분 뒤 (19:00)");
    expect(resetText({ usedPct: 80, resetsAt: nextDay }, base)).toBe("17시간 35분 뒤 (12/28 09:05)");
  });

  test("이미 초기화된 창이나 시각이 없거나 지난 창을 처리한다", () => {
    const now = new Date(2026, 11, 27, 15, 30, 0).getTime();
    expect(resetText({ usedPct: 0, reset: true }, now)).toBe("초기화됨");
    expect(resetText({ usedPct: 20 }, now)).toBe("");
    expect(resetText({ usedPct: 20, resetsAt: now }, now)).toBe("");
    expect(resetText({ usedPct: 20, resetsAt: now - 1000 }, now)).toBe("");
  });
});

class UsageMiniNode {
  tagName: string;
  className = "";
  attrs: Record<string, string> = {};
  dataset: Record<string, string> = {};
  childNodes: Array<UsageMiniNode | string> = [];
  parentNode: UsageMiniNode | null = null;
  style: Record<string, string> & { setProperty: (k: string, v: string) => void } = Object.assign({} as Record<string, string>, {
    setProperty(k: string, v: string) {
      (this as unknown as Record<string, string>)[k] = v;
    },
  });
  hidden = false;
  innerHTML = "";
  title = "";
  open = false;
  listeners: Record<string, Array<(e?: unknown) => void>> = {};
  classList = {
    contains: (c: string) => this.className.split(" ").includes(c),
    add: (...cs: string[]) => {
      const set = new Set(this.className.split(" ").filter(Boolean));
      for (const c of cs) set.add(c);
      this.className = [...set].join(" ");
    },
    remove: (...cs: string[]) => {
      const set = new Set(this.className.split(" ").filter(Boolean));
      for (const c of cs) set.delete(c);
      this.className = [...set].join(" ");
    },
  };
  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }
  get children(): UsageMiniNode[] {
    return this.childNodes.filter((c): c is UsageMiniNode => c instanceof UsageMiniNode);
  }
  setAttribute(k: string, v: string): void {
    this.attrs[k] = v;
    if (k.startsWith("data-")) {
      const prop = k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
      this.dataset[prop] = v;
    }
  }
  hasAttribute(k: string): boolean {
    return k in this.attrs;
  }
  getAttribute(k: string): string | null {
    return k in this.attrs ? this.attrs[k]! : null;
  }
  removeAttribute(k: string): void {
    delete this.attrs[k];
  }
  toggleAttribute(k: string, force?: boolean): boolean {
    const on = force ?? !(k in this.attrs);
    if (on) this.attrs[k] = "";
    else delete this.attrs[k];
    return on;
  }
  append(...nodes: Array<UsageMiniNode | string>): void {
    for (const n of nodes) {
      if (n instanceof UsageMiniNode) {
        n.remove();
        n.parentNode = this;
      }
      this.childNodes.push(n);
    }
  }
  appendChild<T extends UsageMiniNode | string>(node: T): T {
    this.append(node);
    return node;
  }
  replaceChildren(...nodes: Array<UsageMiniNode | string>): void {
    for (const c of this.childNodes) if (c instanceof UsageMiniNode) c.parentNode = null;
    this.childNodes = [];
    this.append(...nodes);
  }
  remove(): void {
    if (!this.parentNode) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
    this.parentNode = null;
  }
  addEventListener(type: string, fn: (e?: unknown) => void): void {
    (this.listeners[type] ??= []).push(fn);
  }
  querySelector(): null {
    return null;
  }
  cloneNode(deep = false): UsageMiniNode {
    const copy = new UsageMiniNode(this.tagName);
    copy.className = this.className;
    copy.attrs = { ...this.attrs };
    copy.dataset = { ...this.dataset };
    copy.innerHTML = this.innerHTML;
    if (deep) {
      for (const c of this.childNodes) {
        copy.append(c instanceof UsageMiniNode ? c.cloneNode(true) : c);
      }
    }
    return copy;
  }
  getBoundingClientRect() {
    return { left: 100, right: 200, top: 10, bottom: 40, width: 100, height: 30 };
  }
  showModal(): void {
    this.open = true;
  }
  close(): void {
    this.open = false;
    for (const fn of this.listeners.close ?? []) fn();
  }
  focus(): void {}
  get textContent(): string {
    return this.childNodes.map((c) => (typeof c === "string" ? c : c.textContent)).join("");
  }
}

async function withUsageDom(
  body: (
    btn: UsageMiniNode,
    page: UsageMiniNode,
    docState: { hidden: boolean; emitVisibility(): void; visListenerCount(): number },
  ) => Promise<void>,
): Promise<void> {
  jest.useFakeTimers();
  const g = globalThis as Record<string, unknown>;
  const prev = { document: g.document, HTMLElement: g.HTMLElement };
  const btn = new UsageMiniNode("button");
  const page = new UsageMiniNode("body");
  const visListeners = new Set<() => void>();
  const docState = {
    hidden: false,
    emitVisibility() {
      for (const fn of [...visListeners]) fn();
    },
    visListenerCount() {
      return visListeners.size;
    },
  };
  g.HTMLElement = UsageMiniNode;
  g.document = {
    documentElement: { lang: "ko", clientWidth: 400 },
    body: page,
    get hidden() {
      return docState.hidden;
    },
    getElementById: (id: string) => (id === "btn-usage" ? btn : null),
    createElement: (tag: string) => new UsageMiniNode(tag),
    createElementNS: (_ns: string, tag: string) => new UsageMiniNode(tag),
    createTextNode: (text: string) => text,
    addEventListener: (type: string, fn: () => void) => {
      if (type === "visibilitychange") visListeners.add(fn);
    },
    removeEventListener: (type: string, fn: () => void) => {
      if (type === "visibilitychange") visListeners.delete(fn);
    },
  };
  try {
    await body(btn, page, docState);
  } finally {
    jest.useRealTimers();
    g.document = prev.document;
    g.HTMLElement = prev.HTMLElement;
  }
}

describe("UsageChip DOM 동작 및 30초 타이머 가드", () => {
  test("크레딧 고갈 하네스에 data-top 과 data-level=full 을 부여하고, 모달에 절대 시각을 직접 표시하며 닫힘·숨김 시 타이머를 완전히 정지한다", () =>
    withUsageDom(async (btn, page, docState) => {
      const realNow = Date.now;
      const now = new Date(2026, 11, 27, 15, 30, 0).getTime();
      const resetsAt = new Date(2026, 11, 27, 19, 0, 0).getTime();
      Date.now = () => now;
      try {
        const { UsageChip } = await import("./usage.ts");
        const chip = new UsageChip();
        const internal = chip as unknown as { fill: () => void; timer: unknown };
        // 생성 직후(모달 닫힘)에는 30초 타이머와 visibilitychange 리스너를 등록하지 않는다.
        expect(internal.timer).toBeUndefined();
        expect(docState.visListenerCount()).toBe(0);

        chip.update([
          viewOf("claude", [{ minutes: 300, usedPct: 50, resetsAt }]),
          viewOf("agy", [], 0),
          viewOf("codex", [{ minutes: 300, usedPct: 20 }], 0),
        ]);

        // 1) 세그먼트 레벨 및 data-top 확인: index 1(agy, 크레딧 고갈 full)은 full, index 2(codex, 창 20% + 크레딧 0)도 full 이고 usedPct=20 이 있어 top!
        const segs = btn.children;
        expect(segs.length).toBe(3);
        expect(segs[0]!.dataset.level).toBe("ok");
        expect(segs[1]!.dataset.level).toBe("full");
        expect(segs[2]!.dataset.level).toBe("full");
        expect(segs[2]!.dataset.top).toBe("");
        expect(segs[0]!.dataset.top).toBeUndefined();

        // 창 없는 크레딧 고갈(agy)과 ok(claude)만 있으면 agy 가 data-top 을 받는다.
        chip.update([
          viewOf("claude", [{ minutes: 300, usedPct: 50, resetsAt }]),
          viewOf("agy", [], 0),
        ]);
        expect(btn.children[0]!.dataset.top).toBeUndefined();
        expect(btn.children[1]!.dataset.top).toBe("");
        expect(btn.children[1]!.dataset.level).toBe("full");

        // 2) 모달을 열면 .usage-row .sub 에 상대 시간 + (19:00) 절대 시각이 직접 노출되고 row.title 툴팁도 유지된다.
        for (const fn of btn.listeners.click ?? []) fn();
        const dlg = page.children.find((c) => c.tagName === "DIALOG")!;
        expect(dlg).toBeDefined();
        const list = dlg.children[1]!;
        const claudeCard = list.children[0]!;
        const row = claudeCard.children[1]!;
        const sub = row.children[3]!;
        expect(sub.textContent).toBe("50% 남음 · 3시간 30분 뒤 (19:00)");
        expect(row.title).toContain("초기화");
        expect(internal.timer).toBeDefined();
        expect(docState.visListenerCount()).toBe(1);

        // 3) 모달이 열려 있고 visible 이면 30초마다 갱신되고, hidden 전환 시 타이머 자체를 멈추며 복귀 시 즉시 갱신·재개한다.
        let fillCalls = 0;
        const origFill = internal.fill.bind(chip);
        internal.fill = () => {
          fillCalls += 1;
          origFill();
        };

        jest.advanceTimersByTime(30_000);
        expect(fillCalls).toBe(1);

        docState.hidden = true;
        docState.emitVisibility();
        expect(internal.timer).toBeUndefined();
        jest.advanceTimersByTime(60_000);
        expect(fillCalls).toBe(1);

        docState.hidden = false;
        docState.emitVisibility();
        expect(fillCalls).toBe(2);
        expect(internal.timer).toBeDefined();

        dlg.close();
        expect(page.children.some((c) => c.tagName === "DIALOG")).toBe(false);
        expect(internal.timer).toBeUndefined();
        expect(docState.visListenerCount()).toBe(0);
        jest.advanceTimersByTime(60_000);
        expect(fillCalls).toBe(2);
      } finally {
        Date.now = realNow;
      }
    }));
});
