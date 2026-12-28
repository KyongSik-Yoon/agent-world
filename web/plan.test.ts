import { describe, expect, jest, test } from "bun:test";
import { composeArtifactPrompt, composeNotes, noteBlock, replyFingerprint, splitQuotes, unitAt } from "./plan-text.ts";

describe("마지막 응답 줄 댓글 조합", () => {
  const reply = [
    "4줄 브리프",
    "- 목표: 대형 장비 지원",
    "- ClickHouse 메모리: 50%",
    "- NATS 한도: 기본값 유지",
  ].join("\n");

  test("줄 댓글 없이 코멘트만 적으면 원문 그대로 돌려준다", () => {
    expect(composeNotes("reply", "", reply, [], "  A단계 착수해 줘  ")).toBe("A단계 착수해 줘");
  });

  test("줄 댓글을 달면 파일명 없이 L줄 형식으로 원문을 인용한다", () => {
    const out = composeNotes("reply", "", reply, [{ from: 3, to: 3, body: "40%로 낮춰 줘" }], "나머지는 그대로 진행");
    expect(out).toContain("Comments on lines of your last reply (each quoting the lines as they were):");
    expect(out).toContain("L3\n```\n3 - ClickHouse 메모리: 50%\n```\n40%로 낮춰 줘");
    expect(out).toEndWith("Also:\n\n나머지는 그대로 진행");
  });

  test("옮겨 적은 코드의 줄이면 그 코드가 어느 파일의 몇째 줄인지 덧붙인다", () => {
    const text = ["따라가면:", "```kotlin", "// src/A.kt", "655  check.links(field)", "656  report()", "```"].join("\n");
    const out = composeNotes("reply", "", text, [{ from: 4, to: 5, body: "왜 여기서?" }, { from: 1, to: 1, body: "좋다" }], "");
    expect(out).toContain("L4–5 (src/A.kt:655–656)\n```\n4 655  check.links(field)\n5 656  report()\n```\n왜 여기서?");
    expect(out).toContain("L1\n```\n1 따라가면:");
  });

  test("문서·플랜은 기존처럼 파일명:줄 형식을 유지한다", () => {
    expect(noteBlock("CURRENT.md", { from: 2, to: 4, body: "확인" }, ["a", "b", "c"])).toStartWith("CURRENT.md:2–4\n```");
    const out = composeNotes("plan", "plan.md", reply, [{ from: 1, to: 2, body: "수정" }], "");
    expect(out).toContain("Comments on lines of the plan file (line numbers are the file's, each quoting the lines as they were):");
    expect(out).toContain("plan.md:1–2\n```");
  });

  test("활동 로그 원문도 파일명 없이 L줄 형식으로 인용한다", () => {
    const out = composeNotes("activity", "", reply, [{ from: 2, to: 3, body: "이 부분 확인" }], "");
    expect(out).toContain("Comments on lines of the activity log entry (each quoting the lines as they were):");
    expect(out).toContain("L2–3\n```");
  });

  test("원문에 코드 울타리가 들어 있으면 더 긴 백틱으로 감싼다", () => {
    const out = noteBlock("", { from: 1, to: 2, body: "코드 확인" }, ["```ts", "const x = 1;"]);
    expect(out).toStartWith("L1–2\n````\n");
    expect(out).toContain("\n````\n코드 확인");
  });

  test("추가 의견이 슬래시 스킬로 시작하면 줄 댓글보다 맨 앞에 배치한다", () => {
    const note = [{ from: 3, to: 3, body: "40%로 낮춰 줘" }];
    const solo = composeNotes("reply", "", reply, note, "/kickoff");
    expect(solo).toStartWith("/kickoff Comments on lines of your last reply (each quoting the lines as they were):\n\nL3\n");
    expect(solo).not.toContain("Also:");

    const withArgs = composeNotes("reply", "", reply, note, "/kickoff 댓글 반영해서 브리프 잡아 줘");
    expect(withArgs).toStartWith("/kickoff 댓글 반영해서 브리프 잡아 줘\n\nComments on lines of your last reply");

    const multi = composeNotes("reply", "", reply, note, "/kickoff\n- NATS 는 그대로");
    expect(multi).toStartWith("/kickoff Comments on lines of your last reply");
    expect(multi).toEndWith("Also:\n\n- NATS 는 그대로");

    // 파일 경로는 스킬로 오인하지 않고 기존처럼 Also: 뒤에 둔다.
    const pathComment = composeNotes("reply", "", reply, note, "/etc/hosts 도 확인해 줘");
    expect(pathComment).toStartWith("Comments on lines of your last reply");
    expect(pathComment).toEndWith("Also:\n\n/etc/hosts 도 확인해 줘");
  });

  test("문서·아티팩트 코멘트에 슬래시 스킬을 쓰면 문서 머리말보다도 맨 앞에 배치한다", () => {
    const head = "plan.md 에 대한 코멘트입니다.";
    const solo = composeArtifactPrompt("doc", "plan.md", reply, [], "/sam-deslop", head);
    expect(solo).toBe("/sam-deslop plan.md 에 대한 코멘트입니다.");

    const withNotes = composeArtifactPrompt("doc", "plan.md", reply, [{ from: 2, to: 2, body: "명확히" }], "/sam-deslop 톤 부드럽게", head);
    expect(withNotes).toStartWith("/sam-deslop 톤 부드럽게\n\nplan.md 에 대한 코멘트입니다.\n\nComments on lines of plan.md");

    const normal = composeArtifactPrompt("doc", "plan.md", reply, [{ from: 2, to: 2, body: "명확히" }], "나머지 확인", head);
    expect(normal).toStartWith("plan.md 에 대한 코멘트입니다.\n\nComments on lines of plan.md");
    expect(normal).toEndWith("Also:\n\n나머지 확인");
  });
});

describe("보낸 줄 댓글을 화면에 그릴 조각으로 가르기", () => {
  const src = ["머리", "**굵게** `코드`", "", "- *기울임*", ...Array.from({ length: 8 }, (_, i) => `줄 ${i + 5}`)].join("\n");
  const quotes = (text: string) => splitQuotes(text)?.flatMap((p) => ("at" in p ? [[p.at, p.quote]] : []));
  const texts = (text: string) => splitQuotes(text)?.flatMap((p) => ("text" in p ? [p.text.trim()] : []));

  test("줄 번호와 울타리만 떼고, 번호 폭이 달라도 빈 줄이 있어도 인용한 글을 그대로 되돌린다", () => {
    for (const kind of ["reply", "activity"] as const) {
      const sent = composeNotes(kind, "", src, [{ from: 2, to: 4, body: "왜?\n\n둘째 문단" }, { from: 9, to: 10, body: "좋다" }], "");
      expect(quotes(sent)).toEqual([["L2–4", "**굵게** `코드`\n\n- *기울임*"], ["L9–10", "줄 9\n줄 10"]]);
      expect(texts(sent)).toEqual([sent.split("\n")[0]!, "왜?\n\n둘째 문단", "좋다"]);
      expect(quotes(sent.replace(/\n/g, "\r\n"))).toEqual(quotes(sent));
    }
  });

  test("/스킬 이 앞에 오거나 덧붙인 말이 있어도 알아본다", () => {
    const note = [{ from: 1, to: 1, body: "댓글" }];
    for (const [extra, first, last] of [
      ["나머지는 그대로", "Comments on lines", "댓글\n\nAlso:\n\n나머지는 그대로"],
      ["/kickoff", "/kickoff Comments on lines", "댓글"],
      ["/kickoff\n- 덧붙임", "/kickoff Comments on lines", "댓글\n\nAlso:\n\n- 덧붙임"],
      ["/kickoff 브리프 잡아 줘\n둘째 줄", "/kickoff 브리프 잡아 줘\n둘째 줄\n\nComments on lines", "댓글"],
    ] as const) {
      const sent = composeNotes("reply", "", src, note, extra);
      expect(quotes(sent)).toEqual([["L1", "머리"]]);
      expect(texts(sent)![0]).toStartWith(first);
      expect(texts(sent)!.at(-1)).toBe(last);
    }
    // 붙여넣기 꼬리표를 뗀 자리에는 줄바꿈이 남는다.
    expect(quotes(composeNotes("reply", "", src, note, "/kickoff").replace("/kickoff ", "/kickoff \n"))).toEqual([["L1", "머리"]]);
  });

  test("코드의 자리가 붙은 인용, 울타리가 든 인용, 파일의 줄 댓글은 떼지 않는다", () => {
    const code = ["글", "```ts", "// src/a.ts", "10   const x = 1;", "```"].join("\n");
    const mixed = composeNotes("reply", "", code, [{ from: 1, to: 1, body: "가" }, { from: 4, to: 4, body: "나" }, { from: 2, to: 5, body: "다" }], "");
    expect(quotes(mixed)).toEqual([["L1", "글"]]);
    expect(texts(mixed)!.at(-1)).toContain("L4 (src/a.ts:10)\n```\n4 10   const x = 1;\n```\n나");
    expect(texts(mixed)!.at(-1)).toContain("\n````\n2 ```ts\n");
    expect(splitQuotes(composeNotes("reply", "", "~~~\nx\n~~~", [{ from: 1, to: 2, body: "가" }], ""))).toBeUndefined();
    for (const kind of ["plan", "doc", "artifact"] as const) expect(splitQuotes(composeNotes(kind, "plan.md", src, [{ from: 1, to: 1, body: "가" }], ""))).toBeUndefined();
  });

  test("머리말이 없거나 글 가운데 옮겨 적은 것, 번호가 맞지 않는 상자는 건드리지 않는다", () => {
    const sent = composeNotes("reply", "", src, [{ from: 1, to: 2, body: "가" }], "");
    expect(splitQuotes("L1\n```\n1 가\n```\n나")).toBeUndefined();
    expect(splitQuotes(`이 지시가 이상해요:\n\n${sent}`)).toBeUndefined();
    expect(splitQuotes(sent.replace("\n2 ", "\n7 "))).toBeUndefined();
    expect(splitQuotes(sent.replace("L1–2", "L1–3"))).toBeUndefined();
  });

  test("서버가 인용 도중에 자른 긴 지시는 남은 데까지 뗀다", () => {
    const sent = composeNotes("reply", "", src, [{ from: 1, to: 12, body: "가" }], "");
    expect(quotes(`${sent.slice(0, sent.indexOf("줄 6") + 2)}…`)).toEqual([["L1–12", `${src.slice(0, src.indexOf("줄 6") + 2)}…`]]);
  });

  test("CRLF 가 섞인 일반 지시는 빠르게 탈출하고, CRLF 줄 댓글 인용은 동일하게 뗀다", () => {
    expect(splitQuotes("일반 브리프 첫 줄\r\n둘째 줄\r\n셋째 줄")).toBeUndefined();
    const sentCrlf = composeNotes("reply", "", src, [{ from: 1, to: 2, body: "고쳐 주세요" }], "").replace(/\n/g, "\r\n");
    expect(quotes(sentCrlf)).toEqual([["L1–2", "머리\n**굵게** `코드`"]]);
    expect(texts(sentCrlf)).toEqual(["Comments on lines of your last reply (each quoting the lines as they were):", "고쳐 주세요"]);
  });
});

describe("줄이 든 칸 찾기", () => {
  const units = [
    { from: 1, to: 1 },
    { from: 3, to: 5 },
    { from: 4, to: 4 },
    { from: 8, to: 9 },
  ];
  test("그 줄 이전에 시작한 마지막 칸을 고른다(겹치면 안쪽)", () => {
    expect(unitAt(units, 1)).toBe(0);
    expect(unitAt(units, 3)).toBe(1);
    expect(unitAt(units, 4)).toBe(2);
    expect(unitAt(units, 9)).toBe(3);
  });
  test("칸 사이 빈 줄은 앞 칸, 범위 밖은 양 끝 칸", () => {
    expect(unitAt(units, 2)).toBe(0);
    expect(unitAt(units, 0)).toBe(0);
    expect(unitAt(units, 99)).toBe(3);
  });
  test("이진 탐색이 빈 배열·중복 시작 줄·대용량 목록에서 선형 탐색과 동일하다", () => {
    expect(unitAt([], 5)).toBe(0);
    const dup = [
      { from: 2, to: 10 },
      { from: 2, to: 4 },
      { from: 2, to: 2 },
      { from: 5, to: 8 },
      { from: 5, to: 6 },
    ];
    expect(unitAt(dup, 1)).toBe(0);
    expect(unitAt(dup, 2)).toBe(2);
    expect(unitAt(dup, 4)).toBe(2);
    expect(unitAt(dup, 5)).toBe(4);
    expect(unitAt(dup, 9)).toBe(4);

    const large = Array.from({ length: 500 }, (_, i) => ({ from: i * 2 + 1, to: i * 2 + 2 }));
    const linear = (line: number) => {
      let at = 0;
      for (let i = 0; i < large.length; i += 1) if (large[i]!.from <= line) at = i;
      return at;
    };
    for (let line = 0; line <= 1005; line += 1) {
      expect(unitAt(large, line)).toBe(linear(line));
    }
  });
});

describe("마지막 응답 경량 지문", () => {
  test("긴 응답 원문을 짧은 길이:해시 문자열로 요약하고 내용 변화를 구분한다", () => {
    const base = "응답 본문 줄입니다.\n".repeat(400);
    const fp1 = replyFingerprint(base);
    const fp2 = replyFingerprint(base);
    const edited = `${base.slice(0, -2)}!\n`;
    const grown = `${base}추가 줄`;
    expect(fp1).toBe(fp2);
    expect(fp1.startsWith(`${base.length}:`)).toBe(true);
    expect(fp1.length).toBeLessThan(32);
    expect(replyFingerprint(edited)).not.toBe(fp1);
    expect(replyFingerprint(grown)).not.toBe(fp1);
  });
});

describe("PlanReader 스트리밍 응답 /api/reply-files 및 중복 재렌더 절감", () => {
  class MiniEl {
    tagName: string;
    className = "";
    attrs: Record<string, string> = {};
    dataset: Record<string, string> = {};
    children: Array<MiniEl | string> = [];
    style: { maxHeight?: string; setProperty: (k: string, v: string) => void } = {
      setProperty() {},
    };
    scrollTop = 0;
    clientHeight = 400;
    disabled = false;
    hidden = false;
    value = "";
    isConnected = true;
    replaceCount = 0;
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
      toggle: (c: string, force?: boolean) => {
        const set = new Set(this.className.split(" ").filter(Boolean));
        const has = set.has(c);
        const on = force ?? !has;
        if (on) set.add(c);
        else set.delete(c);
        this.className = [...set].join(" ");
        return on;
      },
      contains: (c: string) => this.className.split(" ").includes(c),
    };
    constructor(tag: string) {
      this.tagName = tag.toUpperCase();
    }
    setAttribute(k: string, v: string): void {
      this.attrs[k] = v;
      if (k === "hidden") this.hidden = true;
    }
    append(...nodes: Array<MiniEl | string>): void {
      for (const n of nodes) this.children.push(n);
    }
    appendChild<T extends MiniEl | string>(node: T): T {
      this.children.push(node);
      return node;
    }
    replaceChildren(...nodes: Array<MiniEl | string>): void {
      this.replaceCount += 1;
      this.children = [...nodes];
    }
    addEventListener(type: string, fn: (e?: unknown) => void): void {
      (this.listeners[type] ??= []).push(fn);
    }
    remove(): void {
      this.isConnected = false;
    }
    get lastElementChild(): MiniEl | undefined {
      return this.children.findLast((c): c is MiniEl => c instanceof MiniEl);
    }
    getBoundingClientRect(): { top: number; bottom: number } {
      return { top: 0, bottom: 20 };
    }
    focus(): void {}
    showModal(): void {}
    close(): void {
      for (const fn of this.listeners.close ?? []) fn();
    }
    contains(): boolean {
      return false;
    }
    querySelectorAll(): MiniEl[] {
      return [];
    }
    querySelector(): MiniEl | null {
      return null;
    }
    get textContent(): string {
      return this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("");
    }
    set textContent(text: string) {
      this.children = [text];
    }
  }

  function installEnv(fetchMock: (url: string) => Promise<Response>): () => void {
    const g = globalThis as Record<string, unknown>;
    const prev = {
      document: g.document,
      fetch: g.fetch,
      ResizeObserver: g.ResizeObserver,
      window: g.window,
      location: g.location,
      visualViewport: g.visualViewport,
      hasVv: "visualViewport" in g,
    };
    const body = new MiniEl("body");
    g.document = {
      documentElement: { lang: "ko" },
      visibilityState: "visible",
      activeElement: null,
      body,
      createElement: (tag: string) => new MiniEl(tag),
      createElementNS: (_ns: string, tag: string) => new MiniEl(tag),
      createDocumentFragment: () => new MiniEl("#fragment"),
      createTextNode: (text: string) => text,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    g.window = { getSelection: () => null, addEventListener: () => {} };
    g.location = { hash: "", pathname: "/", search: "", reload: () => {} };
    g.visualViewport = undefined;
    g.ResizeObserver = class {
      observe(): void {}
      disconnect(): void {}
    };
    g.fetch = (input: unknown) => fetchMock(String(input));
    return () => {
      g.document = prev.document;
      g.fetch = prev.fetch;
      g.ResizeObserver = prev.ResizeObserver;
      g.window = prev.window;
      g.location = prev.location;
      if (prev.hasVv) g.visualViewport = prev.visualViewport;
      else delete g.visualViewport;
    };
  }

  const makeAgent = (over: Record<string, unknown>) =>
    ({
      id: "agent-1",
      title: "테스트",
      vendor: "claude",
      status: "working",
      cwd: "/tmp",
      lastReply: "",
      ...over,
    }) as unknown as import("../shared/types.ts").AgentView;

  test("working 스트리밍 중에는 /api/reply-files 를 반복 호출하지 않고 완료 전환 시 1회 검증하며, 빈 결과는 재렌더를 생략한다", async () => {
    const calls: string[] = [];
    let filesPayload: { files: Array<{ path: string; name: string; rel: string; ext: string; kind: "text"; size: number; mtime: number }> } = { files: [] };
    const restore = installEnv(async (url) => {
      calls.push(url);
      return new Response(JSON.stringify(filesPayload), { status: 200, headers: { "content-type": "application/json" } });
    });
    try {
      const { clearReplyCachesForTest } = await import("./filepreview.ts");
      const { PlanReader } = await import("./plan.ts");
      clearReplyCachesForTest();

      const reader = new PlanReader();
      // 1) 처음 열었을 때(파일 참조 없음) → /api/reply-files 미호출
      reader.open(makeAgent({ status: "working", lastReply: "분석 시작" }), "reply");
      await Promise.resolve();
      expect(calls.length).toBe(0);

      const dlg = ((globalThis.document as unknown as { body: MiniEl }).body.children[0]) as MiniEl;
      const bodyEl = dlg.children[1] as MiniEl;
      const beforeReplace = bodyEl.replaceCount;

      // 2) working 스트리밍 중 파일 참조가 추가돼도 즉시/스로틀 갱신에서 /api/reply-files 를 호출하지 않는다.
      //    replyRenderedAt 을 -1000 으로 돌려 스로틀 없이 즉시 commitReply 경로를 탄다.
      (reader as unknown as { replyRenderedAt: number }).replyRenderedAt = -1000;
      reader.sync([makeAgent({ status: "working", lastReply: "분석 시작\n`src/missing.ts` 확인 중" })]);
      await Promise.resolve();
      expect(calls.length).toBe(0);
      expect(bodyEl.replaceCount).toBe(beforeReplace + 1);

      // 3) 완료(status: "done")로 전환되면 /api/reply-files 를 1회 검증한다.
      //    응답이 빈 files: [] 이면 불필요한 render(true) 를 생략한다.
      const countBeforeDone = bodyEl.replaceCount;
      reader.sync([makeAgent({ status: "done", lastReply: "분석 시작\n`src/missing.ts` 확인 중" })]);
      await new Promise((r) => setTimeout(r, 10));
      expect(calls.length).toBe(1);
      expect(calls[0]).toContain("/api/reply-files?agent=agent-1");
      expect(bodyEl.replaceCount).toBe(countBeforeDone);

      // 4) 실제 파일이 발견된 응답에서는 1회 재렌더해 링크를 반영한다.
      filesPayload = { files: [{ path: "src/app.ts", name: "app.ts", rel: "src/app.ts", ext: "ts", kind: "text", size: 10, mtime: 1 }] };
      const countBeforeFound = bodyEl.replaceCount;
      reader.sync([makeAgent({ status: "done", lastReply: "분석 시작\n`src/missing.ts` 확인 중\n완료: `src/app.ts` 수정" })]);
      await new Promise((r) => setTimeout(r, 10));
      expect(calls.length).toBe(2);
      // 이어진 응답 렌더(1) + 파일 검증 완료 후 링크 반영 재렌더(1) = +2
      expect(bodyEl.replaceCount).toBe(countBeforeFound + 2);

      reader.close();
    } finally {
      restore();
    }
  });

  test("PlanReader 창을 닫거나 새 대화상자를 열면 대기 중인 응답 재시도 타이머와 visibilitychange 리스너가 즉시 정리된다", async () => {
    const watchers = new Set<() => void>();
    const restore = installEnv(async () => {
      throw new TypeError("offline");
    });
    const doc = globalThis.document as unknown as {
      addEventListener: (t: string, fn: () => void) => void;
      removeEventListener: (t: string, fn: () => void) => void;
    };
    doc.addEventListener = (_t, fn) => watchers.add(fn);
    doc.removeEventListener = (_t, fn) => watchers.delete(fn);
    try {
      const { clearReplyCachesForTest } = await import("./filepreview.ts");
      const { PlanReader } = await import("./plan.ts");
      clearReplyCachesForTest();

      const reader = new PlanReader();
      reader.open(makeAgent({ status: "done", lastReply: "확인: `web/a.ts`…", lastReplyTruncated: true }), "reply");
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      expect(watchers.size).toBeGreaterThan(0);

      // 창을 닫으면 cancelReplyAwait(this) 가 호출되어 모든 리스너가 즉시 정리된다.
      reader.close();
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      expect(watchers.size).toBe(0);

      // 다시 연 뒤 곧바로 파일 참조 없는 새 대화상자를 열어도 이전 대기 리스너가 남지 않는다.
      reader.open(makeAgent({ status: "done", lastReply: "확인: `web/b.ts`…", lastReplyTruncated: true }), "reply");
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      expect(watchers.size).toBeGreaterThan(0);

      reader.open(makeAgent({ status: "done", lastReply: "단순 응답", lastReplyTruncated: false }), "reply");
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      expect(watchers.size).toBe(0);

      reader.close();
    } finally {
      restore();
    }
  });

  interface Inside {
    dlg?: MiniEl;
    body: MiniEl;
    pick: { from: number; to: number } | undefined;
    editRow: unknown;
    ui: { count: MiniEl };
    draft: () => { notes: Array<{ from: number; to: number; body: string }> };
    toggleLines: () => void;
  }
  /** 둘째 줄에 댓글을 적던 상태로 둔다. 이 DOM 은 줄을 찾지 못해 적는 칸을 직접 놓는다. */
  function write(inside: Inside, value: string, focused: boolean): void {
    inside.pick = { from: 2, to: 2 };
    inside.editRow = { querySelector: () => ({ value }), contains: () => focused, isConnected: false, dataset: {} };
  }
  /** Esc 를 누른다. 창이 막지 않으면 브라우저처럼 닫는다. */
  function esc(inside: Inside): boolean {
    let stopped = false;
    const dlg = inside.dlg!;
    for (const fn of dlg.listeners.cancel ?? []) fn({ preventDefault: () => (stopped = true) });
    if (!stopped) dlg.close();
    return stopped;
  }
  async function withReader(run: (reader: import("./plan.ts").PlanReader, inside: Inside, open: () => void) => void): Promise<void> {
    const restore = installEnv(async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
    try {
      const { PlanReader } = await import("./plan.ts");
      const reader = new PlanReader();
      reader.canApprove = () => true;
      reader.onArtifactSend = async () => {};
      const open = (): void => reader.open(makeAgent({ status: "done", paneId: "p1", lastReply: "첫 줄\n둘째 줄" }), "reply");
      open();
      run(reader, reader as unknown as Inside, open);
      reader.close();
    } finally {
      restore();
    }
  }

  test("보내는 단추는 휴대폰에 보일 짧은 글(data-short)을 달고, 읽어 주는 문구와 그림은 그대로 둔다", async () => {
    await withReader((reader) => {
      reader.onApprove = () => {};
      reader.onRevise = async () => {};
      const ui = () => (reader as unknown as { ui: { send: MiniEl; approve?: MiniEl } }).ui;
      const at = 1_700_000_000_000;
      const cases = [
        ["reply", "코멘트 보내기", undefined],
        ["plan", "고쳐 달라고 하기", "승인하고 시작"],
        ["artifact", "고쳐 달라고 하기", "승인하고 진행"],
      ] as const;
      for (const [kind, label, approve] of cases) {
        reader.close();
        reader.open(makeAgent({ status: "done", paneId: "p1", lastReply: "첫 줄", plan: at, artifact: at }), kind);
        const { send, approve: ok } = ui();
        expect(send.classList.contains("foot-send")).toBe(true);
        expect(send.attrs["data-short"]).toBe("보내기");
        expect(send.children.length).toBe(2); // 그림 + 문구
        expect(send.textContent).toBe(label);
        expect(ok?.textContent).toBe(approve as string);
        expect(ok?.attrs["data-short"]).toBeUndefined();
      }
    });
  });

  test("창을 닫거나 다른 글을 열어도 적던 줄 댓글이 남아 다시 열면 보인다", async () => {
    await withReader((reader, inside, open) => {
      write(inside, " 적던 말 ", true);
      reader.close();
      open();
      expect(inside.draft().notes).toEqual([{ from: 2, to: 2, body: "적던 말" }]);
      expect(inside.ui.count.textContent).toBe("줄 댓글 1개");

      write(inside, "로그를 열기 전", true);
      const item = { at: "2026-01-01T00:00:00Z", kind: "text", text: "로그" } as unknown as import("../shared/activity.ts").ActivityPageItem;
      reader.openActivity(makeAgent({ status: "done", paneId: "p1" }), { item, n: 0, key: "k", initialText: "로그 원문" });
      expect(inside.draft().notes).toEqual([]);
      open();
      expect(inside.draft().notes.map((n) => n.body)).toEqual(["적던 말", "로그를 열기 전"]);
    });
  });

  test("글이 있으면 첫 Esc 는 칸에서만 나오고, 다음 Esc 는 글을 남기고 닫는다. 빈 칸의 Esc 는 칸을 접는다", async () => {
    await withReader((reader, inside, open) => {
      write(inside, "", true);
      expect(esc(inside)).toBe(true);
      expect(inside.pick).toBeUndefined();
      expect(reader.isOpen).toBe(true);

      write(inside, "적던 말", true);
      let focused = 0;
      inside.body.focus = () => (focused += 1);
      expect(esc(inside)).toBe(true);
      expect(focused).toBe(1);
      expect(inside.pick).toEqual({ from: 2, to: 2 });
      expect(reader.isOpen).toBe(true);

      write(inside, "적던 말", false);
      expect(esc(inside)).toBe(false);
      expect(reader.isOpen).toBe(false);
      open();
      expect(inside.draft().notes.map((n) => n.body)).toEqual(["적던 말"]);
    });
  });

  test("줄 보기로 바꿔도 적던 줄 댓글의 자리를 놓지 않는다", async () => {
    await withReader((_reader, inside) => {
      write(inside, "적던 말", false);
      inside.toggleLines();
      expect(inside.pick).toEqual({ from: 2, to: 2 });
      write(inside, "", false);
      inside.toggleLines();
      expect(inside.pick).toBeUndefined();
    });
  });
});

describe("PlanReader 스트리밍 응답 증분 갱신 동치성 및 폴백", () => {
  class RichEl {
    tagName: string;
    className = "";
    attrs: Record<string, string> = {};
    dataset: Record<string, string> = {};
    childNodes: Array<RichEl | string> = [];
    parentNode: RichEl | null = null;
    style: { maxHeight?: string; setProperty: (k: string, v: string) => void } = { setProperty() {} };
    scrollTop = 0;
    clientHeight = 400;
    offsetHeight = 36;
    scrollHeight = 36;
    disabled = false;
    hidden = false;
    value = "";
    open = false;
    replaceCount = 0;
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
      toggle: (c: string, force?: boolean) => {
        const set = new Set(this.className.split(" ").filter(Boolean));
        const on = force ?? !set.has(c);
        if (on) set.add(c);
        else set.delete(c);
        this.className = [...set].join(" ");
        return on;
      },
      contains: (c: string) => this.className.split(" ").includes(c),
    };
    constructor(tag: string) {
      this.tagName = tag.toUpperCase();
    }
    get parentElement(): RichEl | null {
      return this.parentNode;
    }
    get children(): RichEl[] {
      return this.childNodes.filter((c): c is RichEl => c instanceof RichEl);
    }
    get lastElementChild(): RichEl | undefined {
      return this.children.at(-1);
    }
    get isConnected(): boolean {
      let cur: RichEl | null = this;
      while (cur) {
        if (cur.tagName === "BODY") return true;
        cur = cur.parentNode;
      }
      return false;
    }
    setAttribute(k: string, v: string): void {
      this.attrs[k] = v;
      if (k === "hidden") this.hidden = true;
      if (k === "open") this.open = true;
      if (k.startsWith("data-")) {
        const prop = k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
        this.dataset[prop] = v;
      }
    }
    append(...nodes: Array<RichEl | string>): void {
      for (const n of nodes) {
        if (n instanceof RichEl) {
          if (n.tagName === "#FRAGMENT") {
            for (const sub of [...n.childNodes]) this.append(sub);
            n.childNodes = [];
          } else {
            n.remove();
            n.parentNode = this;
            this.childNodes.push(n);
          }
        } else {
          this.childNodes.push(n);
        }
      }
    }
    appendChild<T extends RichEl | string>(node: T): T {
      this.append(node);
      return node;
    }
    replaceChildren(...nodes: Array<RichEl | string>): void {
      this.replaceCount += 1;
      for (const c of this.childNodes) if (c instanceof RichEl) c.parentNode = null;
      this.childNodes = [];
      this.append(...nodes);
    }
    after(...nodes: Array<RichEl | string>): void {
      const parent = this.parentNode;
      if (!parent) return;
      let idx = parent.childNodes.indexOf(this) + 1;
      for (const n of nodes) {
        if (n instanceof RichEl) {
          n.remove();
          n.parentNode = parent;
        }
        parent.childNodes.splice(idx++, 0, n);
      }
    }
    before(...nodes: Array<RichEl | string>): void {
      const parent = this.parentNode;
      if (!parent) return;
      let idx = parent.childNodes.indexOf(this);
      for (const n of nodes) {
        if (n instanceof RichEl) {
          n.remove();
          n.parentNode = parent;
        }
        parent.childNodes.splice(idx++, 0, n);
      }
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
    getBoundingClientRect(): { top: number; bottom: number } {
      return { top: 0, bottom: 20 };
    }
    focus(): void {}
    scrollIntoView(): void {}
    showModal(): void {}
    close(): void {
      for (const fn of this.listeners.close ?? []) fn();
    }
    contains(node: unknown): boolean {
      if (node === this) return true;
      return this.childNodes.some((c) => c instanceof RichEl && c.contains(node));
    }
    closest(sel: string): RichEl | null {
      const cls = sel.startsWith(".") ? sel.slice(1) : "";
      const tag = cls ? "" : sel.toUpperCase();
      let cur: RichEl | null = this;
      while (cur) {
        if (cls ? cur.classList.contains(cls) : cur.tagName === tag) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelectorAll(sel: string): RichEl[] {
      const out: RichEl[] = [];
      const walk = (node: RichEl): void => {
        for (const c of node.children) {
          if (sel === "[data-l]" && c.dataset.l !== undefined) out.push(c);
          else if (sel === ":scope > ul, :scope > ol" && node === this && (c.tagName === "UL" || c.tagName === "OL")) out.push(c);
          else if (sel.startsWith(".") && c.classList.contains(sel.slice(1))) out.push(c);
          else if (c.tagName === sel.toUpperCase()) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel: string): RichEl | null {
      if (sel === ":scope > .ln") return this.children.find((c) => c.classList.contains("ln")) ?? null;
      return this.querySelectorAll(sel)[0] ?? null;
    }
    get textContent(): string {
      return this.childNodes.map((c) => (typeof c === "string" ? c : c.textContent)).join("");
    }
    set textContent(text: string) {
      this.childNodes = [text];
    }
  }

  const shapeOf = (el: RichEl): string => {
    const cls = el.className.split(" ").filter((c) => c && c !== "cur" && c !== "on").join(" ");
    const meta = [cls && `c=${cls}`, el.dataset.l && `l=${el.dataset.l}`, el.dataset.e && `e=${el.dataset.e}`].filter(Boolean).join(",");
    const inner = el.childNodes.map((c) => (typeof c === "string" ? c : shapeOf(c))).join("");
    return `<${el.tagName}${meta ? `[${meta}]` : ""}>${inner}</${el.tagName}>`;
  };

  function setupRichEnv(fetchMock: (url: string) => Promise<Response>) {
    const g = globalThis as Record<string, unknown>;
    const prev = {
      document: g.document,
      fetch: g.fetch,
      ResizeObserver: g.ResizeObserver,
      window: g.window,
      location: g.location,
      getComputedStyle: g.getComputedStyle,
      visualViewport: g.visualViewport,
      hasVv: "visualViewport" in g,
    };
    const body = new RichEl("body");
    g.document = {
      documentElement: { lang: "ko" },
      visibilityState: "visible",
      activeElement: null,
      body,
      createElement: (tag: string) => new RichEl(tag),
      createElementNS: (_ns: string, tag: string) => new RichEl(tag),
      createDocumentFragment: () => new RichEl("#fragment"),
      createTextNode: (text: string) => text,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    g.window = { getSelection: () => null, addEventListener: () => {} };
    g.location = { hash: "", pathname: "/", search: "", reload: () => {} };
    g.visualViewport = undefined;
    g.ResizeObserver = class {
      observe(): void {}
      disconnect(): void {}
    };
    g.getComputedStyle = () => ({ lineHeight: "20px", paddingTop: "0px", paddingBottom: "0px" });
    g.fetch = (input: unknown) => fetchMock(String(input));
    return {
      body,
      restore() {
        g.document = prev.document;
        g.fetch = prev.fetch;
        g.ResizeObserver = prev.ResizeObserver;
        g.window = prev.window;
        g.location = prev.location;
        g.getComputedStyle = prev.getComputedStyle;
        if (prev.hasVv) g.visualViewport = prev.visualViewport;
        else delete g.visualViewport;
      },
    };
  }

  const makeAgent = (over: Record<string, unknown>) =>
    ({
      id: "agent-inc",
      paneId: "p-inc",
      title: "스트리밍",
      vendor: "claude",
      status: "working",
      cwd: "/tmp",
      lastReply: "",
      ...over,
    }) as unknown as import("../shared/types.ts").AgentView;

  test("working 스트리밍 증분 갱신 시 앞선 최상위 DOM 노드를 유지하고, unitEls·줄 범위·댓글·커서·스크롤이 전체 렌더와 100% 동치다", async () => {
    const env = setupRichEnv(async () => new Response(JSON.stringify({ files: [] }), { status: 200, headers: { "content-type": "application/json" } }));
    try {
      const { clearReplyCachesForTest } = await import("./filepreview.ts");
      const { prose } = await import("./dom.ts");
      const { PlanReader } = await import("./plan.ts");
      clearReplyCachesForTest();

      const reader = new PlanReader();
      reader.canApprove = () => true;
      reader.onArtifactSend = async () => {};

      const step1 = ["# 제목", "", "완료된 첫 문단", "", "```ts", "const a = 1;", "```", "", "작성 중인 꼬리"].join("\n");
      const step2 = `${step1} 계속 입력`;
      const step3 = `${step2}\n\n새 마지막 문단`;

      reader.open(makeAgent({ status: "working", lastReply: step1 }), "reply");
      const internal = reader as unknown as {
        body: RichEl;
        unitEls: RichEl[];
        unitRanges: Array<{ from: number; to: number }>;
        cur: number | undefined;
        replyRenderedAt: number;
        draft: () => { notes: Array<{ from: number; to: number; body: string }> };
        decorate: (typing?: boolean, preservedEdit?: HTMLElement) => void;
        paintCursor: () => void;
      };
      const bodyEl = internal.body;
      const keptHeading = bodyEl.children[0]!;
      const keptPara = bodyEl.children[1]!;
      const keptCode = bodyEl.children[2]!;
      const replaceBefore = bodyEl.replaceCount;
      bodyEl.scrollTop = 123;
      internal.cur = 3;
      internal.paintCursor();

      // 댓글이 없는 상태에서는 decorate() 를 호출하지 않고 앞선 3개 노드를 그대로 유지한다.
      let decorateCalls = 0;
      const origDecorate = internal.decorate.bind(reader);
      internal.decorate = ((...args: [boolean?, HTMLElement?]) => {
        decorateCalls += 1;
        return origDecorate(...args);
      }) as typeof internal.decorate;

      internal.replyRenderedAt = -1000;
      reader.sync([makeAgent({ status: "working", lastReply: step2 })]);
      expect(bodyEl.replaceCount).toBe(replaceBefore);
      expect(decorateCalls).toBe(0);
      expect(bodyEl.children[0]).toBe(keptHeading);
      expect(bodyEl.children[1]).toBe(keptPara);
      expect(bodyEl.children[2]).toBe(keptCode);
      expect(bodyEl.scrollTop).toBe(123);
      expect(keptPara.classList.contains("cur")).toBe(true);

      // 줄 댓글을 3번 줄에 추가한 뒤 다음 청크가 와도 앞선 노드 유지 + 댓글·강조가 보존된다.
      internal.draft().notes.push({ from: 3, to: 3, body: "좋은 설명" });
      origDecorate(false);
      decorateCalls = 0;

      internal.replyRenderedAt = -1000;
      reader.sync([makeAgent({ status: "working", lastReply: step3 })]);
      expect(bodyEl.replaceCount).toBe(replaceBefore);
      expect(decorateCalls).toBe(1);
      expect(bodyEl.children[0]).toBe(keptHeading);
      expect(bodyEl.children[1]).toBe(keptPara);
      expect(keptPara.classList.contains("on")).toBe(true);
      expect(bodyEl.children[2]!.classList.contains("plan-cmt")).toBe(true);
      expect(bodyEl.children[2]!.textContent).toContain("좋은 설명");
      expect(bodyEl.scrollTop).toBe(123);

      // unitEls·unitRanges·블록 구조가 전체 prose(step3, 0) 와 100% 동치인지 확인한다.
      const fullBox = new RichEl("div");
      fullBox.replaceChildren(prose(step3, 0) as unknown as RichEl);
      const fullUnits = fullBox.querySelectorAll("[data-l]");
      expect(internal.unitRanges).toEqual(fullUnits.map((el) => ({ from: Number(el.dataset.l), to: Number(el.dataset.e) })));
      expect(internal.unitEls.map((el) => [el.tagName, el.dataset.l, el.dataset.e, el.textContent])).toEqual(
        fullUnits.map((el) => [el.tagName, el.dataset.l, el.dataset.e, el.textContent]),
      );

      // 다른 응답은 [새 응답 보기] 를 눌러야 전체 렌더로 바뀐다.
      const replaceBeforeFallback = bodyEl.replaceCount;
      internal.replyRenderedAt = -1000;
      const altText = "# 완전히 다른 응답\n\n새 본문 `src/main.ts`";
      reader.sync([makeAgent({ status: "working", lastReply: altText })]);
      expect(bodyEl.replaceCount).toBe(replaceBeforeFallback);
      env.body.querySelector(".plan-fresh")!.querySelector("button")!.listeners.click![0]!();
      expect(bodyEl.replaceCount).toBe(replaceBeforeFallback + 1);
      expect(bodyEl.children[0]).not.toBe(keptHeading);
      const fullAfter = new RichEl("div");
      fullAfter.replaceChildren(prose(altText, 0) as unknown as RichEl);
      expect(bodyEl.children.filter((c) => !c.classList.contains("plan-cmt")).map(shapeOf)).toEqual(fullAfter.children.map(shapeOf));

      // working 종료 시에도 파일 링크가 검증되면 전체 렌더 경로로 폴백해 링크를 반영한다.
      const envFetch = globalThis.fetch;
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({ files: [{ path: "src/main.ts", name: "main.ts", rel: "src/main.ts", ext: "ts", kind: "text", size: 10, mtime: 1 }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        )) as unknown as typeof fetch;
      try {
        const replaceBeforeDone = bodyEl.replaceCount;
        reader.sync([makeAgent({ status: "done", lastReply: `${altText}\n\n끝` })]);
        await new Promise((r) => setTimeout(r, 10));
        // 이어진 응답 렌더(1) + 파일 검증 뒤 링크 반영(1)
        expect(bodyEl.replaceCount).toBe(replaceBeforeDone + 2);
        expect(bodyEl.querySelector(".file-ref")?.textContent).toBe("src/main.ts");
      } finally {
        globalThis.fetch = envFetch;
      }

      reader.close();
    } finally {
      env.restore();
    }
  });

  describe("읽는 도중 도착한 다른 응답", () => {
    interface Inner {
      body: RichEl;
      plan: { text: string } | undefined;
      cur: number | undefined;
      pick: { from: number; to: number } | undefined;
      editRow: RichEl | undefined;
      held: { stamp: string; truncated: boolean } | undefined;
      replyRenderedAt: number;
      ui: { note: RichEl };
      draft: () => { text: string; notes: Array<{ from: number; to: number; body: string }> };
      setPick: (pick: { from: number; to: number } | undefined) => void;
      paintCursor: () => void;
    }
    const json = (value: unknown): Response => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
    const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 10));

    async function withReader(
      reply: Record<string, unknown>,
      run: (ctx: { inner: Inner; calls: string[]; sync: (over: Record<string, unknown>) => void; bar: () => RichEl | null; show: () => void; reader: import("./plan.ts").PlanReader }) => Promise<void>,
      answer: (url: string) => unknown = () => ({ files: [] }),
    ): Promise<void> {
      const calls: string[] = [];
      const env = setupRichEnv(async (url) => {
        calls.push(url);
        return json(answer(url));
      });
      const { clearReplyCachesForTest } = await import("./filepreview.ts");
      const { PlanReader } = await import("./plan.ts");
      clearReplyCachesForTest();
      const reader = new PlanReader();
      try {
        reader.canApprove = () => true;
        reader.onArtifactSend = async () => {};
        reader.open(makeAgent(reply), "reply");
        const bar = (): RichEl | null => env.body.querySelector(".plan-fresh");
        await run({
          inner: reader as unknown as Inner,
          calls,
          sync: (over) => reader.sync([makeAgent(over)]),
          bar,
          show: () => bar()!.querySelector("button")!.listeners.click![0]!(),
          reader,
        });
      } finally {
        reader.close();
        env.restore();
      }
    }

    const first = "# 첫 응답\n\n읽던 문단\n\n둘째 문단";

    test("이어 붙는 응답은 알림 줄 없이 바로 바뀐다", async () => {
      await withReader({ lastReply: first }, async ({ inner, sync, bar }) => {
        inner.replyRenderedAt = -1000;
        sync({ lastReply: `${first} 이어짐` });
        expect(inner.plan!.text).toBe(`${first} 이어짐`);
        // 스로틀로 아직 안 그린 것이 있어도 이어진 응답으로 본다.
        sync({ lastReply: `${first} 이어짐 더` });
        sync({ lastReply: `${first} 이어짐 더 더` });
        expect(bar()).toBeNull();
        sync({ status: "done", lastReply: `${first} 이어짐 더 더` });
        expect(inner.plan!.text).toBe(`${first} 이어짐 더 더`);
        expect(bar()).toBeNull();
      });
    });

    test("다른 응답이 오면 본문·커서·스크롤·적던 댓글·코멘트를 그대로 두고 본문 위에 알린다", async () => {
      await withReader({ status: "done", lastReply: first }, async ({ inner, calls, sync, bar }) => {
        const nodes = [...inner.body.children];
        const drawn = inner.body.replaceCount;
        inner.draft().text = "남길 코멘트";
        inner.draft().notes.push({ from: 1, to: 1, body: "단 댓글" });
        inner.cur = 3;
        inner.paintCursor();
        inner.setPick({ from: 3, to: 3 });
        const edit = inner.editRow!;
        edit.querySelector("textarea")!.value = "적던 댓글";
        inner.body.scrollTop = 120;

        sync({ status: "working", lastReply: "전혀 다른 `src/a.ts` 응답" });
        sync({ status: "done", lastReply: "전혀 다른 `src/a.ts` 응답" });
        await settle();

        const dlg = inner.body.parentElement!;
        expect(dlg.children.indexOf(bar()!)).toBe(dlg.children.indexOf(inner.body) - 1);
        expect(bar()!.textContent).toBe("새 응답이 도착했습니다새 응답 보기");
        expect(inner.plan!.text).toBe(first);
        expect(inner.body.replaceCount).toBe(drawn);
        for (const el of nodes) expect(inner.body.children).toContain(el);
        expect(inner.cur).toBe(3);
        // 알림 줄(36px)이 들어선 만큼만 더 굴려 읽던 줄이 화면의 같은 자리에 있다.
        expect(inner.body.scrollTop).toBe(156);
        expect(inner.editRow).toBe(edit);
        expect(edit.isConnected).toBe(true);
        expect(edit.querySelector("textarea")!.value).toBe("적던 댓글");
        expect(inner.draft()).toMatchObject({ text: "남길 코멘트", notes: [{ from: 1, to: 1, body: "단 댓글" }] });
        // 서버는 새 응답의 파일만 안다 — 읽던 글의 것으로 묻지 않는다.
        expect(calls).toEqual([]);
      });
    });

    test("연속으로 와도 가장 새것만 미뤄 두고 화면은 다시 건드리지 않으며, 읽던 응답으로 돌아오면 알림을 내린다", async () => {
      await withReader({ lastReply: first }, async ({ inner, sync, bar }) => {
        sync({ lastReply: "둘째 응답" });
        const shown = bar()!;
        const dlg = inner.body.parentElement!;
        const kids = [...dlg.children];
        const drawn = inner.body.replaceCount;
        const bodyKids = [...inner.body.children];
        sync({ lastReply: "둘째 응답" });
        sync({ lastReply: "둘째 응답이 길어짐" });
        sync({ lastReply: "셋째…", lastReplyTruncated: true });
        expect(inner.held).toEqual({ stamp: "셋째…", truncated: true });
        expect(bar()).toBe(shown);
        expect(dlg.children).toEqual(kids);
        expect(inner.body.children).toEqual(bodyKids);
        expect(inner.body.replaceCount).toBe(drawn);

        sync({ lastReply: first });
        expect(bar()).toBeNull();
        expect(inner.held).toBeUndefined();
        expect(inner.body.replaceCount).toBe(drawn);
      });
    });

    test("[새 응답 보기] 를 누르면 최신 응답을 맨 위부터 보이고 잘린 것은 전문을 받는다. 코멘트는 남고 앞 응답의 줄 댓글은 놓는다", async () => {
      const full = "# 새 응답\n\n앞부분 그리고 나머지 전부";
      const clipped = "# 새 응답\n\n앞부분…";
      await withReader(
        { status: "done", lastReply: first },
        async ({ inner, calls, sync, bar, show }) => {
          inner.draft().text = "남길 코멘트";
          inner.draft().notes.push({ from: 3, to: 3, body: "앞 응답의 댓글" });
          inner.setPick({ from: 3, to: 3 });
          inner.cur = 3;
          inner.body.scrollTop = 200;
          sync({ status: "done", lastReply: "지나간 응답" });
          sync({ status: "done", lastReply: clipped, lastReplyTruncated: true });
          expect(calls).toEqual([]);

          show();
          expect(bar()).toBeNull();
          expect(inner.held).toBeUndefined();
          expect(inner.plan!.text).toBe(clipped);
          expect(inner.body.scrollTop).toBe(0);
          expect(inner.pick).toBeUndefined();
          expect(inner.editRow).toBeUndefined();
          expect(inner.cur).toBeUndefined();
          expect(inner.draft()).toMatchObject({ text: "남길 코멘트", notes: [] });
          // 전문을 기다리는 사이 새 글에 단 댓글은 전문이 와도 남는다.
          inner.draft().notes.push({ from: 1, to: 1, body: "새 댓글" });

          await settle();
          expect(calls.filter((u) => u.includes("/api/reply-text"))).toHaveLength(1);
          expect(inner.plan!.text).toBe(full);
          expect(inner.draft().notes).toEqual([{ from: 1, to: 1, body: "새 댓글" }]);
          sync({ status: "done", lastReply: clipped, lastReplyTruncated: true });
          expect(bar()).toBeNull();
          expect(inner.plan!.text).toBe(full);
        },
        (url) => (url.includes("/api/reply-text") ? { text: full, truncated: false } : { files: [] }),
      );
    });

    test("읽던 응답의 전문이 늦게 와도 싣고, 새 응답 탓에 못 받게 되면 되묻지 않는다", async () => {
      const full = `${first} 나머지`;
      const open = { status: "done", lastReply: `${first}…`, lastReplyTruncated: true };
      await withReader(
        open,
        async ({ inner, sync, bar }) => {
          sync({ status: "done", lastReply: "다른 응답" });
          await settle();
          expect(inner.plan!.text).toBe(full);
          expect(bar()).not.toBeNull();
        },
        () => ({ text: full }),
      );
      await withReader(
        open,
        async ({ inner, calls, sync }) => {
          sync({ status: "done", lastReply: "다른 응답" });
          await settle();
          const { retryReplies } = await import("./filepreview.ts");
          retryReplies();
          await settle();
          expect(calls).toHaveLength(1);
          expect(inner.plan!.text).toBe(`${first}…`);
        },
        () => ({ text: "다른 응답" }),
      );
    });

    test("창을 닫거나 다시 열면 미뤄 둔 것과 알림이 남지 않는다", async () => {
      await withReader({ lastReply: first }, async ({ inner, sync, bar, reader }) => {
        sync({ lastReply: "다른 응답" });
        expect(bar()).not.toBeNull();
        reader.open(makeAgent({ lastReply: "다른 응답" }), "reply");
        expect(bar()).toBeNull();
        expect(inner.held).toBeUndefined();
        expect(inner.plan!.text).toBe("다른 응답");
        sync({ lastReply: "또 다른 응답" });
        reader.close();
        expect(bar()).toBeNull();
        expect(inner.held).toBeUndefined();
      });
    });
  });
});

describe("PlanReader 초안·줄 댓글 localStorage 영속화", () => {
  class StorageEl {
    tagName: string;
    className = "";
    attrs: Record<string, string> = {};
    dataset: Record<string, string> = {};
    childNodes: Array<StorageEl | string> = [];
    parentNode: StorageEl | null = null;
    style: { maxHeight?: string; setProperty: (k: string, v: string) => void } = { setProperty() {} };
    scrollTop = 0;
    clientHeight = 40;
    offsetHeight = 42;
    /** 글 줄 수를 따라 늘어나는 높이(한 줄 20px + 여백 20px). */
    get scrollHeight(): number {
      return 20 + 20 * this.value.split("\n").length;
    }
    disabled = false;
    readOnly = false;
    hidden = false;
    value = "";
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
      toggle: (c: string, force?: boolean) => {
        const set = new Set(this.className.split(" ").filter(Boolean));
        const on = force ?? !set.has(c);
        if (on) set.add(c);
        else set.delete(c);
        this.className = [...set].join(" ");
        return on;
      },
      contains: (c: string) => this.className.split(" ").includes(c),
    };
    constructor(tag: string) {
      this.tagName = tag.toUpperCase();
    }
    get parentElement(): StorageEl | null {
      return this.parentNode;
    }
    get children(): StorageEl[] {
      return this.childNodes.filter((c): c is StorageEl => c instanceof StorageEl);
    }
    get lastElementChild(): StorageEl | undefined {
      return this.children.at(-1);
    }
    get isConnected(): boolean {
      return true;
    }
    setAttribute(k: string, v: string): void {
      this.attrs[k] = v;
      if (k === "hidden") this.hidden = true;
      if (k.startsWith("data-")) {
        const prop = k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
        this.dataset[prop] = v;
      }
    }
    append(...nodes: Array<StorageEl | string>): void {
      for (const n of nodes) {
        if (n instanceof StorageEl) {
          if (n.tagName === "#FRAGMENT") {
            for (const sub of [...n.childNodes]) this.append(sub);
            n.childNodes = [];
          } else {
            n.parentNode = this;
            this.childNodes.push(n);
          }
        } else {
          this.childNodes.push(n);
        }
      }
    }
    appendChild<T extends StorageEl | string>(node: T): T {
      this.append(node);
      return node;
    }
    replaceChildren(...nodes: Array<StorageEl | string>): void {
      this.childNodes = [];
      this.append(...nodes);
    }
    after(...nodes: Array<StorageEl | string>): void {
      const parent = this.parentNode;
      if (!parent) return;
      let idx = parent.childNodes.indexOf(this) + 1;
      for (const n of nodes) {
        if (n instanceof StorageEl) n.parentNode = parent;
        parent.childNodes.splice(idx++, 0, n);
      }
    }
    before(...nodes: Array<StorageEl | string>): void {
      const parent = this.parentNode;
      if (!parent) return;
      let idx = parent.childNodes.indexOf(this);
      for (const n of nodes) {
        if (n instanceof StorageEl) n.parentNode = parent;
        parent.childNodes.splice(idx++, 0, n);
      }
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
    dispatch(type: string, event: unknown = {}): void {
      for (const fn of this.listeners[type] ?? []) fn(event);
    }
    getBoundingClientRect(): { top: number; bottom: number } {
      return { top: 0, bottom: 20 };
    }
    focus(): void {}
    showModal(): void {}
    close(): void {
      this.dispatch("close");
    }
    contains(): boolean {
      return false;
    }
    closest(): StorageEl | null {
      return null;
    }
    querySelectorAll(): StorageEl[] {
      return [];
    }
    querySelector(): StorageEl | null {
      return null;
    }
    get textContent(): string {
      return this.childNodes.map((c) => (typeof c === "string" ? c : c.textContent)).join("");
    }
    set textContent(text: string) {
      this.childNodes = [text];
    }
  }

  function setupPersistEnv() {
    const g = globalThis as Record<string, unknown>;
    const prev = {
      document: g.document,
      window: g.window,
      localStorage: g.localStorage,
      fetch: g.fetch,
      ResizeObserver: g.ResizeObserver,
      getComputedStyle: g.getComputedStyle,
      location: g.location,
      visualViewport: g.visualViewport,
      hasVv: "visualViewport" in g,
    };
    const store = new Map<string, string>();
    let setItemCalls = 0;
    const docListeners = new Map<string, Set<() => void>>();
    const winListeners = new Map<string, Set<() => void>>();
    const docObj = {
      documentElement: { lang: "ko" },
      hidden: false,
      visibilityState: "visible",
      activeElement: null,
      body: new StorageEl("body"),
      createElement: (tag: string) => new StorageEl(tag),
      createElementNS: (_ns: string, tag: string) => new StorageEl(tag),
      createDocumentFragment: () => new StorageEl("#fragment"),
      createTextNode: (text: string) => text,
      addEventListener: (t: string, fn: () => void) => {
        const set = docListeners.get(t) ?? new Set<() => void>();
        set.add(fn);
        docListeners.set(t, set);
      },
      removeEventListener: (t: string, fn: () => void) => {
        docListeners.get(t)?.delete(fn);
      },
    };
    g.document = docObj;
    g.window = {
      getSelection: () => null,
      addEventListener: (t: string, fn: () => void) => {
        const set = winListeners.get(t) ?? new Set<() => void>();
        set.add(fn);
        winListeners.set(t, set);
      },
      removeEventListener: (t: string, fn: () => void) => {
        winListeners.get(t)?.delete(fn);
      },
    };
    g.localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        setItemCalls += 1;
        store.set(k, v);
      },
      removeItem: (k: string) => store.delete(k),
    };
    g.location = { hash: "", pathname: "/", search: "", reload: () => {} };
    g.visualViewport = undefined;
    g.ResizeObserver = class {
      observe(): void {}
      disconnect(): void {}
    };
    g.getComputedStyle = () => ({ lineHeight: "20px", paddingTop: "10px", paddingBottom: "10px" });
    g.fetch = (async () => new Response(JSON.stringify({ files: [], skills: [] }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;

    return {
      store,
      get setItemCalls() {
        return setItemCalls;
      },
      resetSetCalls() {
        setItemCalls = 0;
      },
      visListenerCount() {
        return docListeners.get("visibilitychange")?.size ?? 0;
      },
      pageHideListenerCount() {
        return winListeners.get("pagehide")?.size ?? 0;
      },
      emitPageHide() {
        for (const fn of [...(winListeners.get("pagehide") ?? [])]) fn();
      },
      emitVisibility(hidden: boolean) {
        docObj.hidden = hidden;
        docObj.visibilityState = hidden ? "hidden" : "visible";
        for (const fn of [...(docListeners.get("visibilitychange") ?? [])]) fn();
      },
      restore() {
        g.document = prev.document;
        g.window = prev.window;
        g.localStorage = prev.localStorage;
        g.fetch = prev.fetch;
        g.ResizeObserver = prev.ResizeObserver;
        g.getComputedStyle = prev.getComputedStyle;
        g.location = prev.location;
        if (prev.hasVv) g.visualViewport = prev.visualViewport;
        else delete g.visualViewport;
      },
    };
  }

  const makeAgent = (id: string, over: Record<string, unknown> = {}) =>
    ({
      id,
      paneId: `pane-${id}`,
      title: `에이전트 ${id}`,
      vendor: "claude",
      status: "done",
      cwd: "/tmp",
      lastReply: "첫 줄\n둘째 줄\n셋째 줄",
      ...over,
    }) as unknown as import("../shared/types.ts").AgentView;

  test("코멘트·줄 댓글은 400ms 디바운스 영속화되고 close·pagehide·visibilitychange·전송 성공 시 즉시 플러시·정리되며 새로고침 후 복원된다", async () => {
    jest.useFakeTimers();
    const env = setupPersistEnv();
    try {
      const { PLAN_DRAFTS_KEY, PlanReader } = await import("./plan.ts");

      const reader1 = new PlanReader();
      reader1.canApprove = () => true;
      reader1.onArtifactSend = async () => {};

      const agent1 = makeAgent("a1");
      reader1.open(agent1, "reply");
      const in1 = reader1 as unknown as {
        ui: { note: StorageEl; send: StorageEl };
        pick: { from: number; to: number } | undefined;
        editRow: unknown;
        addNote: (pick: { from: number; to: number }, body: string) => void;
      };

      // 1) 연속 입력은 즉시 쓰지 않고 400ms 뒤 1회만 저장한다.
      in1.ui.note.value = "초안 1";
      in1.ui.note.dispatch("input");
      in1.ui.note.value = "초안 1 수정";
      in1.ui.note.dispatch("input");
      expect(env.setItemCalls).toBe(0);
      expect(env.visListenerCount()).toBe(1);
      expect(env.pageHideListenerCount()).toBe(1);

      jest.advanceTimersByTime(400);
      expect(env.setItemCalls).toBe(1);
      expect(env.visListenerCount()).toBe(0);
      expect(env.pageHideListenerCount()).toBe(0);
      const saved = JSON.parse(env.store.get(PLAN_DRAFTS_KEY)!) as Record<string, Record<string, unknown>>;
      expect(saved["a1:reply"]).toMatchObject({
        agentId: "a1",
        kind: "reply",
        stamp: replyFingerprint(agent1.lastReply!),
        note: "초안 1 수정",
        notes: [],
      });
      expect(Object.keys(saved["a1:reply"]!).sort()).toEqual(["agentId", "at", "kind", "note", "notes", "stamp"]);

      // 2) pagehide 시 보류 타이머 취소 후 즉시 플러시
      env.resetSetCalls();
      in1.ui.note.value = "종료 전 수정";
      in1.ui.note.dispatch("input");
      expect(env.setItemCalls).toBe(0);
      env.emitPageHide();
      expect(env.setItemCalls).toBe(1);
      expect(env.pageHideListenerCount()).toBe(0);
      jest.advanceTimersByTime(400);
      expect(env.setItemCalls).toBe(1);

      // 3) visibilitychange(hidden) 시 즉시 플러시
      env.resetSetCalls();
      in1.addNote({ from: 2, to: 2 }, "둘째 줄 확인");
      expect(env.setItemCalls).toBe(0);
      env.emitVisibility(true);
      expect(env.setItemCalls).toBe(1);
      expect(env.visListenerCount()).toBe(0);

      // 4) 모달 close 시 작성 중이던 줄 댓글(keepEdit)까지 반영한 뒤 즉시 플러시
      env.resetSetCalls();
      in1.pick = { from: 3, to: 3 };
      in1.editRow = { querySelector: () => ({ value: "닫기 직전 줄 댓글" }), contains: () => false, isConnected: false, dataset: {} };
      reader1.close();
      expect(env.setItemCalls).toBe(1);
      const savedOnClose = JSON.parse(env.store.get(PLAN_DRAFTS_KEY)!) as Record<string, { note: string; notes: Array<{ from: number; to: number; body: string }> }>;
      expect(savedOnClose["a1:reply"]!.notes).toEqual([
        { from: 2, to: 2, body: "둘째 줄 확인" },
        { from: 3, to: 3, body: "닫기 직전 줄 댓글" },
      ]);

      // 5) 새 인스턴스(새로고침)에서 같은 응답을 열면 코멘트와 줄 댓글이 모두 복원된다.
      const reader2 = new PlanReader();
      reader2.canApprove = () => true;
      reader2.onArtifactSend = async () => {};
      reader2.open(agent1, "reply");
      const in2 = reader2 as unknown as {
        ui: { note: StorageEl; send: StorageEl };
        draft: () => { text: string; notes: Array<{ from: number; to: number; body: string }> };
      };
      expect(in2.ui.note.value).toBe("종료 전 수정");
      expect(in2.draft().notes).toEqual([
        { from: 2, to: 2, body: "둘째 줄 확인" },
        { from: 3, to: 3, body: "닫기 직전 줄 댓글" },
      ]);

      // 6) 전송 성공 시 저장소에서도 즉시 삭제된다.
      in2.ui.send.dispatch("click");
      await Promise.resolve();
      await Promise.resolve();
      expect(env.store.has(PLAN_DRAFTS_KEY)).toBe(false);
    } finally {
      jest.useRealTimers();
      env.restore();
    }
  });

  test("스냅샷 도착 전 빈 sync([]) 는 영속 초안을 오삭제하지 않고, 첫 실제 스냅샷에서 없는 항목만 정리하며 unsent 와 잠긴·전송 중인 창을 보호한다", async () => {
    const env = setupPersistEnv();
    try {
      const { PLAN_DRAFTS_KEY, PlanReader } = await import("./plan.ts");
      const agent1 = makeAgent("a1", { lastReply: "살아 있는 응답" });
      const now = Date.now();
      env.store.set(
        PLAN_DRAFTS_KEY,
        JSON.stringify({
          "a1:reply": { agentId: "a1", kind: "reply", stamp: replyFingerprint("살아 있는 응답"), note: "a1 메모", notes: [{ from: 1, to: 1, body: "1줄" }], at: now },
          "dead:reply": { agentId: "dead", kind: "reply", stamp: "10:a:b", note: "사라진 에이전트", notes: [], at: now },
        }),
      );

      const reader = new PlanReader();
      reader.canApprove = () => true;
      reader.onArtifactSend = async () => {};

      // 1) 스냅샷 도착 전 빈 배열 sync([]) 는 저장소 초안을 지우지 않는다.
      reader.sync([]);
      const stillBoth = JSON.parse(env.store.get(PLAN_DRAFTS_KEY)!) as Record<string, unknown>;
      expect(Object.keys(stillBoth).sort()).toEqual(["a1:reply", "dead:reply"]);

      // 2) 첫 실제 스냅샷에 a1 만 있으면 dead:reply 만 정리되고 a1:reply 는 유지된다.
      reader.sync([agent1]);
      const afterFirstSync = JSON.parse(env.store.get(PLAN_DRAFTS_KEY)!) as Record<string, unknown>;
      expect(Object.keys(afterFirstSync)).toEqual(["a1:reply"]);

      // 3) a1 을 열면 복원된다.
      reader.open(agent1, "reply");
      const inside = reader as unknown as {
        drafts: Map<string, { text: string; notes: Array<{ from: number; to: number; body: string }>; unsent?: boolean }>;
        ui: { note: StorageEl };
      };
      expect(inside.ui.note.value).toBe("a1 메모");
      expect(inside.drafts.get("a1:reply")?.notes).toEqual([{ from: 1, to: 1, body: "1줄" }]);

      // 4) unsent 표시가 붙은 초안은 에이전트/카드가 없는 스냅샷이 와도 보존된다.
      inside.drafts.get("a1:reply")!.unsent = true;
      reader.sync([makeAgent("other")]);
      expect(inside.drafts.has("a1:reply")).toBe(true);
      expect(reader.isOpen).toBe(false);
    } finally {
      env.restore();
    }
  });

  test("플랜·문서의 판(stamp)이 바뀌면 줄 댓글은 비우고 코멘트만 유지하며, 빈 초안으로 지우면 저장소에서도 삭제한다", async () => {
    jest.useFakeTimers();
    const env = setupPersistEnv();
    try {
      const { PLAN_DRAFTS_KEY, PlanReader } = await import("./plan.ts");
      const now = Date.now();
      env.store.set(
        PLAN_DRAFTS_KEY,
        JSON.stringify({
          "a1:reply": {
            agentId: "a1",
            kind: "reply",
            stamp: replyFingerprint("이전 응답"),
            note: "공통 코멘트",
            notes: [{ from: 1, to: 1, body: "옛 응답 줄 댓글" }],
            at: now,
          },
        }),
      );

      const reader = new PlanReader();
      reader.canApprove = () => true;
      reader.onArtifactSend = async () => {};
      reader.open(makeAgent("a1", { lastReply: "완전히 바뀐 새 응답" }), "reply");

      const inside = reader as unknown as {
        ui: { note: StorageEl };
        draft: () => { text: string; notes: Array<{ from: number; to: number; body: string }> };
      };
      // 새 응답에서는 옛 줄 댓글만 비워지고 코멘트는 유지된다.
      expect(inside.ui.note.value).toBe("공통 코멘트");
      expect(inside.draft().notes).toEqual([]);

      // 코멘트까지 모두 비우고 창을 닫으면 저장소에서도 키가 삭제된다.
      inside.ui.note.value = "   ";
      inside.ui.note.dispatch("input");
      reader.close();
      expect(env.store.has(PLAN_DRAFTS_KEY)).toBe(false);
    } finally {
      jest.useRealTimers();
      env.restore();
    }
  });

  type FootInside = {
    ui: { note: StorageEl; send: StorageEl; approve?: StorageEl; count: StorageEl; slash: StorageEl; error: StorageEl };
    skills?: { opts: { onPick: (value: string) => void } };
    carry: (d: object, plan: object) => void;
    draft: () => object;
  };
  async function openFoot(kind: "reply" | "plan" | "artifact", over: Record<string, unknown> = {}) {
    const { PlanReader } = await import("./plan.ts");
    const reader = new PlanReader();
    reader.canApprove = () => true;
    reader.onApprove = () => {};
    reader.onRevise = async () => {};
    reader.onArtifactSend = async () => {};
    reader.open(makeAgent("a1", { plan: 1_700_000_000_000, artifact: 1_700_000_000_000, ...over }), kind);
    return { reader, inside: reader as unknown as FootInside };
  }

  test("푸터는 글 칸과 단추를 한 상자(.compose)에 담고, 승인 창의 두 단추는 묶어 두며, 댓글 수·스킬 표시는 상자 밖에 둔다", async () => {
    const env = setupPersistEnv();
    try {
      for (const kind of ["reply", "plan", "artifact"] as const) {
        const { reader, inside } = await openFoot(kind);
        const { note, send, approve, count, slash, error } = inside.ui;
        const box = note.parentElement!;
        expect(box.className).toBe("compose");
        expect(box.children[0]).toBe(note);
        expect(box.children.length).toBe(2);
        if (kind === "reply") {
          expect(box.children[1]).toBe(send);
          expect(approve).toBeUndefined();
        } else {
          expect(box.children[1]!.className).toBe("plan-acts");
          expect(box.children[1]!.children).toEqual([send, approve!]);
        }
        const foot = box.parentElement!;
        expect(foot.classList.contains("plan-foot")).toBe(true);
        for (const el of [error, count, slash]) expect(el.parentElement).toBe(foot);
        reader.close();
      }
    } finally {
      env.restore();
    }
  });

  test("글이 여러 줄이 되면 상자가 .tall 로 바뀌고, 지우면 한 줄로 돌아온다", async () => {
    const env = setupPersistEnv();
    try {
      const { reader, inside } = await openFoot("artifact");
      const { note } = inside.ui;
      const box = note.parentElement!;
      const type = (value: string): void => {
        note.value = value;
        note.dispatch("input");
      };
      type("한 줄");
      expect(box.classList.contains("tall")).toBe(false);
      type("첫 줄\n둘째 줄");
      expect(box.classList.contains("tall")).toBe(true);
      expect((note.style as { height?: string }).height).toBe("62px");
      type("");
      expect(box.classList.contains("tall")).toBe(false);
      expect((note.style as { height?: string }).height).toBe("");
      reader.close();
    } finally {
      env.restore();
    }
  });

  test("입력 이벤트 없이 글을 바꾸는 길(되살린 초안·스킬 고르기·옮겨 온 댓글)도 높이를 바로 맞춘다", async () => {
    const env = setupPersistEnv();
    try {
      const { PLAN_DRAFTS_KEY } = await import("./plan.ts");
      const stamp = replyFingerprint("첫 줄\n둘째 줄\n셋째 줄");
      env.store.set(PLAN_DRAFTS_KEY, JSON.stringify({ "a1:reply": { agentId: "a1", kind: "reply", stamp, note: "되살린\n초안", notes: [], at: Date.now() } }));
      const tall = (inside: FootInside): boolean => inside.ui.note.parentElement!.classList.contains("tall");

      const restored = await openFoot("reply");
      expect(restored.inside.ui.note.value).toBe("되살린\n초안");
      expect(tall(restored.inside)).toBe(true);
      restored.inside.skills!.opts.onPick("/kickoff ");
      expect(tall(restored.inside)).toBe(false);
      restored.reader.close();

      const carried = await openFoot("plan");
      expect(tall(carried.inside)).toBe(false);
      const d = Object.assign(carried.inside.draft(), { notes: [{ from: 1, to: 1, body: "왜?", sent: { name: "plan.md", lines: ["옛 줄"] } }] });
      carried.inside.carry(d, { name: "plan.md", text: "새 줄", at: 1 });
      expect(carried.inside.ui.note.value).toContain("왜?");
      expect(tall(carried.inside)).toBe(true);
      carried.reader.close();
    } finally {
      env.restore();
    }
  });

  test("큰 읽기 창은 크게 보기 단추와 F 단축키로 .big 을 토글하고, 선택한 크기를 localStorage 에 기억한다", async () => {
    const env = setupPersistEnv();
    try {
      const { PlanReader } = await import("./plan.ts");
      const reader = new PlanReader();
      reader.canApprove = () => true;
      reader.onArtifactSend = async () => {};
      reader.open(makeAgent("a1", { lastReply: "긴 응답 첫 줄\n둘째 줄" }), "reply");

      const inside = reader as unknown as { dlg: StorageEl; bigBtn: StorageEl; bodyH: number };
      expect(inside.dlg.classList.contains("big")).toBe(false);
      expect(inside.bigBtn.attrs["aria-label"]).toBe("창을 화면에 꽉 차게 (F)");

      // 단추 클릭으로 크게 보기 켜기 + bodyH 리셋 + localStorage 저장.
      inside.bodyH = 500;
      inside.bigBtn.dispatch("click");
      expect(inside.dlg.classList.contains("big")).toBe(true);
      expect(inside.bodyH).toBe(0);
      expect(inside.bigBtn.attrs["aria-label"]).toBe("창을 처음 크기로 (F)");
      expect(env.store.get("agent-world.plan-big")).toBe("1");
      reader.close();

      // 다시 열면(읽기 전용 모드 포함) 저장해 둔 .big 상태가 유지되고, F 키로 되돌릴 수 있다.
      const reader2 = new PlanReader();
      reader2.open(makeAgent("a1", { lastReply: "긴 응답 첫 줄\n둘째 줄" }), "reply");
      const inside2 = reader2 as unknown as { dlg: StorageEl; bigBtn: StorageEl };
      expect(inside2.dlg.classList.contains("big")).toBe(true);

      let prevented = false;
      inside2.dlg.dispatch("keydown", {
        code: "KeyF",
        key: "f",
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        isComposing: false,
        target: { matches: () => false },
        stopPropagation() {},
        preventDefault() {
          prevented = true;
        },
      });
      expect(prevented).toBe(true);
      expect(inside2.dlg.classList.contains("big")).toBe(false);
      expect(env.store.has("agent-world.plan-big")).toBe(false);
      reader2.close();
    } finally {
      env.restore();
    }
  });
});
