import { describe, expect, test } from "bun:test";

import { IMAGE_CELL, TermInlineImages, bindKittyImageLabels, kittyColorFromRule, kittyRowIndex, parseKittyLine, shotRowsKey } from "./termimages.ts";

describe("termimages", () => {
  test("Kitty 행 결합 문자를 0-based 행 번호로 복원한다", () => {
    expect(kittyRowIndex("\u0305\u0305")).toBe(0);
    expect(kittyRowIndex("\u030D\u0305")).toBe(1);
    expect(kittyRowIndex("\u033F\u0305")).toBe(7);
    expect(kittyRowIndex("\u034C\u0305")).toBe(11);
    expect(kittyRowIndex("")).toBe(-1);
  });

  test("CSS rule 에서 전경색을 추출한다", () => {
    expect(kittyColorFromRule("color:rgb(21,254,179);")).toBe("rgb(21,254,179)");
    expect(kittyColorFromRule("background:#000;color:rgb(1,2,3);font-weight:700;")).toBe("rgb(1,2,3)");
    expect(kittyColorFromRule("background:#000;")).toBe("");
  });

  test("ANSI 줄에서 Kitty 이미지 ID 와 행 번호를 읽는다", () => {
    const line = `  \x1b[0m\x1b[38;2;120;120;120m│\x1b[0m\x1b[38;2;21;254;179m${IMAGE_CELL}\u033F\u0305${IMAGE_CELL}\u033F\u030D\x1b[0m\x1b[38;2;120;120;120m│\x1b[0m`;
    expect(parseKittyLine(line)).toEqual({ id: "rgb(21,254,179)", row: 7, cols: 2 });
  });

  test("⎿ [Image #14] 라벨과 아래 박스 안의 Kitty 이미지 ID·총 줄 수를 짝짓고 스크롤 뒤에도 기억한다", () => {
    const ids = new Map<string, number>();
    const totals = new Map<string, number>();
    const lines = [
      "\x1b[0m\x1b[38;2;50;100;235m▌\x1b[0m 했어. 흠 보니까",
      "\x1b[0m\x1b[38;2;120;120;120m  ⎿ \xa0\x1b[0m[Image #14]",
      "  \x1b[0m\x1b[38;2;120;120;120m╭─────────────────────────╮\x1b[0m",
      `  │\x1b[38;2;21;254;179m${IMAGE_CELL}\u0305\u0305${IMAGE_CELL}\u0305\u030D\x1b[0m│`,
      `  │\x1b[38;2;21;254;179m${IMAGE_CELL}\u030D\u0305${IMAGE_CELL}\u030D\u030D\x1b[0m│`,
      `  │\x1b[38;2;21;254;179m${IMAGE_CELL}\u033F\u0305${IMAGE_CELL}\u033F\u030D\x1b[0m│`,
      "  \x1b[0m\x1b[38;2;120;120;120m╰─────────────────────────╯\x1b[0m",
    ];
    bindKittyImageLabels("wFB:p1", lines, ids, totals);
    expect(ids.get("wFB:p1\0rgb(21,254,179)")).toBe(14);
    expect(totals.get(shotRowsKey("wFB:p1", "rgb(21,254,179)", 2))).toBe(8);

    // 라벨 줄이 스크롤 밖으로 밀려나도 기존 매핑과 총 줄 수가 유지된다.
    bindKittyImageLabels("wFB:p1", lines.slice(4), ids, totals);
    expect(ids.get("wFB:p1\0rgb(21,254,179)")).toBe(14);
    expect(totals.get(shotRowsKey("wFB:p1", "rgb(21,254,179)", 2))).toBe(8);
  });

  test("라벨이 없는 Kitty 이미지 블록은 엉뚱한 번호에 묶이지 않는다", () => {
    const ids = new Map<string, number>();
    const totals = new Map<string, number>();
    const lines = [
      `\x1b[38;2;21;254;180m${IMAGE_CELL}\u0305\u0305\x1b[0m`,
      `\x1b[38;2;21;254;180m${IMAGE_CELL}\u030D\u0305\x1b[0m`,
    ];
    bindKittyImageLabels("wFB:p1", lines, ids, totals);
    expect(ids.size).toBe(0);
    expect(totals.get(shotRowsKey("wFB:p1", "rgb(21,254,180)", 1))).toBe(2);
  });

  test("사용자 프롬프트 바로 위에 출력된 테두리 없는 Kitty 이미지와 아래 ⎿ [Image #15] 상자 이미지 모두 같은 번호에 묶인다", () => {
    const ids = new Map<string, number>();
    const totals = new Map<string, number>();
    const lines = [
      "✻ Churned for 4m 27s · done 3:35 PM",
      "  8 commands",
      "",
      `\x1b[0m\x1b[38;2;21;254;184m${IMAGE_CELL}\u0305\u0305${IMAGE_CELL}\u0305\u030D`,
      `\x1b[0m\x1b[38;2;21;254;184m${IMAGE_CELL}\u034B\u0305${IMAGE_CELL}\u034B\u030D`,
      "",
      "\x1b[0m\x1b[38;2;50;100;235m▌\x1b[0m 이번엔 되더라 근데 터미널의 응답을 오면 알려준다더니",
      "\x1b[0m\x1b[38;2;120;120;120m  ⎿ \xa0\x1b[0m[Image #15]",
      "  \x1b[0m\x1b[38;2;120;120;120m╭───────────────────────────╮\x1b[0m",
      `  │\x1b[38;2;21;254;183m${IMAGE_CELL}\u0305\u0305${IMAGE_CELL}\u0305\u030D\x1b[0m│`,
      `  │\x1b[38;2;21;254;183m${IMAGE_CELL}\u033F\u0305${IMAGE_CELL}\u033F\u030D\x1b[0m│`,
      "  \x1b[0m\x1b[38;2;120;120;120m╰───────────────────────────╯\x1b[0m",
    ];
    bindKittyImageLabels("wFB:p1", lines, ids, totals);
    expect(ids.get("wFB:p1\0rgb(21,254,184)")).toBe(15);
    expect(totals.get(shotRowsKey("wFB:p1", "rgb(21,254,184)", 2))).toBe(11);
    expect(ids.get("wFB:p1\0rgb(21,254,183)")).toBe(15);
    expect(totals.get(shotRowsKey("wFB:p1", "rgb(21,254,183)", 2))).toBe(8);
  });

  test("턴 경계(✻ ...) 너머의 이전 미매칭 Kitty 이미지는 다음 턴의 [Image #15] 에 잘못 묶이지 않는다", () => {
    const ids = new Map<string, number>();
    const totals = new Map<string, number>();
    const lines = [
      `\x1b[0m\x1b[38;2;21;254;180m${IMAGE_CELL}\u0305\u0305`,
      "✻ Churned for 1m · done 3:35 PM",
      "▌ 다음 질문",
      "  ⎿ [Image #15]",
      `  │\x1b[38;2;21;254;183m${IMAGE_CELL}\u0305\u0305\x1b[0m│`,
    ];
    bindKittyImageLabels("wFB:p1", lines, ids, totals);
    expect(ids.has("wFB:p1\0rgb(21,254,180)")).toBe(false);
    expect(ids.get("wFB:p1\0rgb(21,254,183)")).toBe(15);
  });

  test("같은 그림을 크게 그렸다 작게 그려도 줄 수를 섞지 않고, 아랫테두리를 본 크기만 확정한다", () => {
    const rows = ["\u0305", "\u030D", "\u030E", "\u0310"];
    const box = (cols: number, n: number, closed: boolean) => [
      "  ⎿ [Image #3]",
      `  ╭${"─".repeat(cols)}╮`,
      ...rows.slice(0, n).map((r) => `  │\x1b[38;2;1;2;3m${`${IMAGE_CELL}${r}\u0305`.repeat(cols)}\x1b[0m│`),
      ...(closed ? [`  \x1b[38;2;9;9;9m╰${"─".repeat(cols)}╯\x1b[0m`] : [""]),
    ];
    const ids = new Map<string, number>();
    const totals = new Map<string, number>();
    const whole = new Set<string>();
    const big = shotRowsKey("p", "rgb(1,2,3)", 12);
    const small = shotRowsKey("p", "rgb(1,2,3)", 4);
    bindKittyImageLabels("p", box(12, 4, false), ids, totals, whole);
    expect(totals.get(big)).toBe(4);
    expect(whole.has(big)).toBe(false);
    bindKittyImageLabels("p", box(4, 2, true), ids, totals, whole);
    expect(totals.get(small)).toBe(2);
    expect(whole.has(small)).toBe(true);
    expect(totals.get(big)).toBe(4);
    bindKittyImageLabels("p", box(12, 4, true), ids, totals, whole);
    expect(whole.has(big)).toBe(true);
    // 나뉜 화면: 아랫테두리 줄에 옆 창의 글이 이어진다. 옆 창의 다른 상자를 제 테두리로 알지 않는다.
    const split = new Set<string>();
    bindKittyImageLabels("p", [...box(4, 2, true).slice(0, -1), `  ╰${"─".repeat(4)}╯      │ ╰──╯ diff`], ids, totals, split);
    expect(split.has(small)).toBe(true);
    split.clear();
    bindKittyImageLabels("p", [...box(4, 2, true).slice(0, -1), "             │ ╰──╯ diff"], ids, totals, split);
    expect(split.size).toBe(0);
  });

  test("TermInlineImages.sync 는 이미지 로드 완료 후 동일 시그니처·행 노드에서 조기 종료하고 변경·초기화 시 재동기화한다", async () => {
    const origFetch = globalThis.fetch;
    const origImage = globalThis.Image;
    const origCreateUrl = URL.createObjectURL;
    const origRevokeUrl = URL.revokeObjectURL;
    const origCreateElement = document.createElement;
    try {
      let urlSeq = 0;
      globalThis.fetch = (async () => new Response(new Blob([new Uint8Array([137, 80, 78, 71])]), { status: 200 })) as unknown as typeof fetch;
      URL.createObjectURL = () => `blob:test-shot-${++urlSeq}`;
      URL.revokeObjectURL = () => {};
      const enhance = (el: HTMLElement): HTMLElement => {
        const rec = el as unknown as {
          dataset?: Record<string, string>;
          style: Record<string, unknown>;
          querySelector?: (sel: string) => HTMLElement | null;
          childNodes: HTMLElement[];
        };
        if (!rec.dataset) rec.dataset = {};
        if (typeof rec.style.setProperty !== "function") {
          rec.style.setProperty = (k: string, v: string) => {
            rec.style[k] = v;
          };
        }
        if (typeof rec.querySelector !== "function") {
          rec.querySelector = (sel: string): HTMLElement | null => {
            const dot = sel.indexOf(".");
            const tag = dot > 0 ? sel.slice(0, dot).toUpperCase() : "";
            const cls = dot >= 0 ? sel.slice(dot + 1) : "";
            const visit = (node: HTMLElement): HTMLElement | null => {
              const children = (node as unknown as { childNodes?: HTMLElement[] }).childNodes ?? [];
              for (const child of children) {
                if (child.nodeType !== 1) continue;
                const tagOk = !tag || child.tagName === tag;
                const clsOk = !cls || child.classList.contains(cls);
                if (tagOk && clsOk) return child;
                const deep = visit(child);
                if (deep) return deep;
              }
              return null;
            };
            return visit(el);
          };
        }
        return el;
      };
      document.createElement = ((tag: string) => enhance(origCreateElement.call(document, tag))) as typeof document.createElement;
      class FakeImage {
        naturalWidth = 320;
        naturalHeight = 180;
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        set src(_v: string) {
          queueMicrotask(() => this.onload?.());
        }
      }
      globalThis.Image = FakeImage as unknown as typeof Image;

      const makeRow = (line: string, imgId?: string, imgRow?: number, imgCols?: number, key = line) => {
        const node = document.createElement("div");
        node.className = "tl";
        if (imgId) {
          const span = document.createElement("span");
          span.className = "img";
          span.dataset.imgId = imgId;
          span.dataset.imgRow = String(imgRow ?? 0);
          span.dataset.imgCols = String(imgCols ?? 2);
          node.append(span);
        }
        return { key, line, node };
      };

      const imgLine0 = `  │\x1b[38;2;31;41;59m${IMAGE_CELL}\u0305\u0305${IMAGE_CELL}\u0305\u030D\x1b[0m│`;
      const imgLine1 = `  │\x1b[38;2;31;41;59m${IMAGE_CELL}\u030D\u0305${IMAGE_CELL}\u030D\u030D\x1b[0m│`;
      const rLabel = makeRow("  ⎿ [Image #7]");
      const rTop = makeRow("  ╭──╮");
      const rImg0 = makeRow(imgLine0, "rgb(31,41,59)", 0, 2);
      const rImg1 = makeRow(imgLine1, "rgb(31,41,59)", 1, 2);
      const rBot = makeRow("  ╰──╯");
      const rSpin = makeRow("⠋ 1s");

      let qsCount = 0;
      const origQs = rImg0.node.querySelector.bind(rImg0.node);
      rImg0.node.querySelector = ((sel: string) => {
        qsCount += 1;
        return origQs(sel);
      }) as typeof rImg0.node.querySelector;

      const rows = [rLabel, rTop, rImg0, rImg1, rBot, rSpin];
      const scanLines = rows.map((r) => r.line);
      const mgr = new TermInlineImages();

      let readyResolve!: () => void;
      const readyPromise = new Promise<void>((resolve) => {
        readyResolve = resolve;
      });
      let readyCount = 0;
      const onReady = () => {
        readyCount += 1;
        readyResolve();
      };

      // 1회차: 이미지 비동기 로드 시작 → 아직 미해결이므로 캐시하지 않는다.
      mgr.sync("pane-early-exit", scanLines, rows, onReady);
      expect(qsCount).toBe(1);
      await readyPromise;
      expect(readyCount).toBe(1);

      // 2회차: 로드 완료 후 실제 오버레이(.term-shot-clip)를 DOM 에 장착하고 시그니처를 캐시한다.
      mgr.sync("pane-early-exit", scanLines, rows, onReady);
      expect(qsCount).toBe(2);
      expect(rImg0.node.querySelector(".term-shot-clip")).not.toBeNull();
      qsCount = 2; // 위 검증 호출분 제외

      // 3회차: 아래 스피너 줄만 바뀐 틱 → 이미지·라벨 시그니처와 행 노드가 동일하므로 즉시 조기 종료(querySelector 0회).
      const tickLines = [...scanLines.slice(0, -1), "⠙ 2s"];
      const tickRows = [...rows.slice(0, -1), makeRow("⠙ 2s")];
      mgr.sync("pane-early-exit", tickLines, tickRows, onReady);
      expect(qsCount).toBe(2);

      // 4회차: clearOverlays() 뒤 다시 sync 하면 캐시가 무효화되어 오버레이를 다시 붙인다.
      mgr.clearOverlays();
      expect(rImg0.node.classList.contains("shot-row")).toBe(false);
      mgr.sync("pane-early-exit", tickLines, tickRows, onReady);
      expect(qsCount).toBe(3);
      expect(rImg0.node.classList.contains("shot-row")).toBe(true);

      // 5회차: 이미지 줄이 한 칸 스크롤되면 시그니처가 달라져 다시 동기화한다.
      const scrolledLines = ["", ...tickLines];
      const scrolledRows = [makeRow(""), ...tickRows];
      mgr.sync("pane-early-exit", scrolledLines, scrolledRows, onReady);
      expect(qsCount).toBe(4);

      // 6회차(#A7): 같은 row.node·row.line 이지만 앞줄 SGR 전파로 row.key 가 바뀌면 캐시 미스로 재동기화한다.
      const sgrRows = scrolledRows.map((r, idx) => (idx === 3 ? { ...r, key: `rgb(1,2,3)||0\n${r.line}` } : r));
      mgr.sync("pane-early-exit", scrolledLines, sgrRows, onReady);
      expect(qsCount).toBe(5);
      expect(rImg0.node.querySelector(".term-shot-clip")).not.toBeNull();
      qsCount = 5;

      // 7회차(#A7): patchLine 으로 row.node 내부의 .img 요소가 새 span 으로 교체되면(row.node·row.line·row.key 동일)
      // 기존 활성 .img 가 분리됐음을 감지해 캐시 미스로 오버레이를 새 .img 위에 복원한다.
      const replacedSpan = document.createElement("span");
      replacedSpan.className = "img";
      replacedSpan.dataset.imgId = "rgb(31,41,59)";
      replacedSpan.dataset.imgRow = "0";
      replacedSpan.dataset.imgCols = "2";
      rImg0.node.replaceChildren(replacedSpan);
      expect(rImg0.node.querySelector(".term-shot-clip")).toBeNull();
      qsCount = 5;
      mgr.sync("pane-early-exit", scrolledLines, sgrRows, onReady);
      expect(qsCount).toBe(6);
      expect(replacedSpan.classList.contains("has-shot")).toBe(true);
      expect(replacedSpan.querySelector(".term-shot-clip")).not.toBeNull();
    } finally {
      document.createElement = origCreateElement;
      globalThis.fetch = origFetch;
      globalThis.Image = origImage;
      URL.createObjectURL = origCreateUrl;
      URL.revokeObjectURL = origRevokeUrl;
    }
  });
});
