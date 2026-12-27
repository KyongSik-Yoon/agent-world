import { describe, expect, test } from "bun:test";
import type { AskQuestion } from "../shared/types.ts";
import { askForm, emptyDraft, hasAskDraftContent, restoreAskDraft } from "./askform.ts";

class FormNode {
  tagName: string;
  className = "";
  attrs: Record<string, string> = {};
  childNodes: Array<FormNode | string> = [];
  parentNode: FormNode | null = null;
  style: Record<string, string> = {};
  hidden = false;
  disabled = false;
  value = "";
  scrollHeight = 20;
  clientHeight = 20;
  offsetHeight = 20;
  listeners: Record<string, Array<(e?: unknown) => void>> = {};
  classList = {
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
    contains: (c: string) => this.className.split(" ").includes(c),
  };

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }

  get parentElement(): FormNode | null {
    return this.parentNode;
  }

  get children(): FormNode[] {
    return this.childNodes.filter((c): c is FormNode => c instanceof FormNode);
  }

  get lastElementChild(): FormNode | undefined {
    return this.children.at(-1);
  }

  get isConnected(): boolean {
    return true;
  }

  getAttribute(k: string): string | null {
    return this.attrs[k] ?? null;
  }

  setAttribute(k: string, v: string): void {
    this.attrs[k] = v;
    if (k === "hidden") this.hidden = true;
  }

  append(...nodes: Array<FormNode | string>): void {
    for (const n of nodes) {
      if (n instanceof FormNode) {
        n.parentNode = this;
        this.childNodes.push(n);
      } else {
        this.childNodes.push(n);
      }
    }
  }

  addEventListener(type: string, fn: (e?: unknown) => void): void {
    (this.listeners[type] ??= []).push(fn);
  }

  dispatchEvent(ev: { type: string }): boolean {
    for (const fn of this.listeners[ev.type] ?? []) fn(ev);
    return true;
  }

  querySelectorAll(sel: string): FormNode[] {
    const out: FormNode[] = [];
    const cls = sel.startsWith(".") ? sel.slice(1) : "";
    const walk = (node: FormNode): void => {
      for (const c of node.children) {
        if ((cls && c.classList.contains(cls)) || (!cls && c.tagName === sel.toUpperCase())) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }

  get textContent(): string {
    return this.childNodes.map((c) => (typeof c === "string" ? c : c.textContent)).join("");
  }

  set textContent(text: string) {
    this.childNodes = [text];
  }
}

function setupAskDom() {
  const g = globalThis as Record<string, unknown>;
  const prev = {
    document: g.document,
    HTMLButtonElement: g.HTMLButtonElement,
    ResizeObserver: g.ResizeObserver,
    matchMedia: g.matchMedia,
  };
  g.HTMLButtonElement = FormNode;
  g.document = {
    documentElement: { lang: "ko" },
    createElement: (tag: string) => new FormNode(tag),
  };
  g.ResizeObserver = class {
    observe(): void {}
    disconnect(): void {}
  };
  g.matchMedia = () => ({ matches: false });
  return () => {
    g.document = prev.document;
    g.HTMLButtonElement = prev.HTMLButtonElement;
    g.ResizeObserver = prev.ResizeObserver;
    g.matchMedia = prev.matchMedia;
  };
}

describe("askForm onChange 콜백 및 하위 호환성", () => {
  const questions: AskQuestion[] = [
    {
      question: "배포 방식을 고르세요",
      kind: "choice",
      multiSelect: false,
      options: [{ label: "카나리" }, { label: "블루그린" }],
    },
    {
      question: "적용할 옵션을 모두 고르세요",
      kind: "choice",
      multiSelect: true,
      options: [{ label: "캐시" }, { label: "압축" }],
    },
    {
      question: "비고",
      kind: "text",
      multiSelect: false,
      options: [],
    },
  ];

  test("선택지 토글 및 텍스트 입력 시 onChange 가 호출되고, 단일 선택이 텍스트를 비울 때도 1회만 호출된다", () => {
    const restore = setupAskDom();
    try {
      const draft = emptyDraft(questions);
      let changes = 0;
      const form = askForm(questions, draft, true, async () => {}, () => {
        changes += 1;
      }) as unknown as FormNode;

      const opts = form.querySelectorAll(".aq-opt");
      const inputs = form.querySelectorAll("textarea");
      expect(opts.length).toBe(4);
      expect(inputs.length).toBe(3);

      // 1) 단일 선택 클릭 -> 텍스트가 비어 있어도 own.dispatchEvent('input') 경유로 정확히 1회 호출
      opts[0]!.dispatchEvent({ type: "click" });
      expect(draft.picks[0]).toEqual(["카나리"]);
      expect(changes).toBe(1);

      // 2) 단일 선택 질문에 직접 입력 -> 선택 해제 + onChange 호출
      inputs[0]!.value = "롤링 배포";
      inputs[0]!.dispatchEvent({ type: "input" });
      expect(draft.picks[0]).toEqual([]);
      expect(draft.text[0]).toBe("롤링 배포");
      expect(changes).toBe(2);

      // 3) 다시 선택지 클릭 -> 직접 입력을 지우고 선택 반영, onChange 는 1회만 증가
      opts[1]!.dispatchEvent({ type: "click" });
      expect(draft.picks[0]).toEqual(["블루그린"]);
      expect(draft.text[0]).toBe("");
      expect(changes).toBe(3);

      // 4) 다중 선택 토글 -> onChange 호출
      opts[2]!.dispatchEvent({ type: "click" });
      opts[3]!.dispatchEvent({ type: "click" });
      expect(draft.picks[1]).toEqual(["캐시", "압축"]);
      expect(changes).toBe(5);

      // 5) 텍스트 질문 입력 -> onChange 호출
      inputs[2]!.value = "메모";
      inputs[2]!.dispatchEvent({ type: "input" });
      expect(draft.text[2]).toBe("메모");
      expect(changes).toBe(6);
    } finally {
      restore();
    }
  });

  test("onChange 를 생략한 기존 4인자 호출도 하위 호환으로 정상 동작한다", () => {
    const restore = setupAskDom();
    try {
      const draft = emptyDraft([questions[0]!]);
      const form = askForm([questions[0]!], draft, true, async () => {}) as unknown as FormNode;
      const opts = form.querySelectorAll(".aq-opt");
      opts[0]!.dispatchEvent({ type: "click" });
      expect(draft.picks[0]).toEqual(["카나리"]);
    } finally {
      restore();
    }
  });
});

describe("restoreAskDraft 유효성 검증 및 정규화", () => {
  const qs: AskQuestion[] = [
    {
      question: "하나 고르기",
      kind: "choice",
      multiSelect: false,
      options: [{ label: "A" }, { label: "B" }],
    },
    {
      question: "여럿 고르기",
      kind: "choice",
      multiSelect: true,
      options: [{ label: "X" }, { label: "Y" }],
    },
    {
      question: "자유 입력",
      kind: "text",
      multiSelect: false,
      options: [],
    },
  ];

  test("정상 저장 데이터는 그대로 복원하고 sending 은 항상 false 로 고정한다", () => {
    const res = restoreAskDraft(qs, { picks: [["A"], ["X", "Y"], []], text: ["", "추가", "답"] });
    expect(res).toEqual({
      draft: { picks: [["A"], ["X", "Y"], []], text: ["", "추가", "답"], sending: false },
      sanitized: false,
    });
    expect(hasAskDraftContent(res!.draft)).toBe(true);
  });

  test("질문 개수 불일치·손상 자료형·유효하지 않은 선택지만 남은 경우 null 을 반환한다", () => {
    expect(restoreAskDraft(qs, { picks: [["A"]], text: [""] })).toBeNull();
    expect(restoreAskDraft(qs, { picks: [[123], [], []], text: ["", "", ""] })).toBeNull();
    expect(restoreAskDraft(qs, { picks: [["A"], [], []], text: [null, "", ""] })).toBeNull();
    expect(restoreAskDraft(qs, { picks: [["없는옵션"], ["무효"], []], text: ["", "", ""] })).toBeNull();
  });

  test("존재하지 않는 선택지·중복 선택·단일 선택 텍스트 충돌을 안전하게 정규화한다", () => {
    const res = restoreAskDraft(qs, {
      picks: [["A", "B"], ["X", "없는것", "X"], ["찌꺼기"]],
      text: ["직접 답", "", ""],
    });
    expect(res).toEqual({
      draft: { picks: [[], ["X"], []], text: ["직접 답", "", ""], sending: false },
      sanitized: true,
    });
  });
});
