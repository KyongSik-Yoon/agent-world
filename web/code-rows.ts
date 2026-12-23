// 코드의 줄을 그린다 — 변경 읽기 창(diff.ts)과 응답 글의 코드 상자(dom.ts 의 prose)가 같은 줄을 쓴다.
//
// 줄 번호는 글로 넣지 않고 data-o·data-n 에만 적는다(CSS 가 그린다). 끌어서 복사할 때 코드만 딸려 오게.
import { type CodeBox, type CodeFile, type CodeRow, firstLine } from "../shared/code-box.ts";
import { type Row, indentOf, markChanges, opensInComment } from "./diff-text.ts";
import { type HighlightLang, type HighlightState, createHighlightState, langOfExt, langOfTag, tokenizeLine } from "./highlight.ts";

function span(cls: string): HTMLElement {
  const el = document.createElement("span");
  el.className = cls;
  return el;
}

/** 줄 끝 주석의 자리를 맞추려고 넣은 빈칸을 떼어 낸다(.hl-pad). 좁은 화면에서는 줄여야 주석이 다음 줄로 밀리지 않는다. */
function splitPads(tokens: ReadonlyArray<readonly [kind: string, text: string]>): ReadonlyArray<readonly [kind: string, text: string]> {
  const [kind, text] = tokens.at(-2) ?? [];
  if (tokens.at(-1)?.[0] !== "com" || kind !== "" || !text?.endsWith("   ")) return tokens;
  const code = text.trimEnd();
  return code ? [...tokens.slice(0, -2), ["", code], ["pad", text.slice(code.length)], tokens.at(-1)!] : tokens;
}

/** 한 줄의 글(.tx). 구문을 색칠하고 달라진 글자(marks)는 .wd 로 감싼다. 접힌 줄을 그 줄의 들여쓰기만큼 들이게 폭을 적어 둔다. */
export function codeText(r: Pick<Row, "t" | "marks">, lang: HighlightLang, state: HighlightState): HTMLElement {
  const tx = span("tx");
  if (!r.t) {
    // 빈칸을 넣으면 복사한 빈 줄에 빈칸이 남는다.
    tx.append(document.createElement("br"));
    return tx;
  }
  const deep = indentOf(r.t);
  if (deep) tx.style.setProperty("--in", String(deep));
  const marks = r.marks ?? [];
  let at = 0;
  let m = 0;
  let word: HTMLElement | undefined;
  const put = (text: string, kind: string, hit: boolean): void => {
    // 이어진 글자는 색이 갈려도 한 덩어리로 감싼다 — 낱말마다 모서리가 둥글면 얼룩진다.
    if (!hit) word = undefined;
    else if (!word) tx.append((word = span("wd")));
    const into = word ?? tx;
    if (!kind) {
      into.append(text);
      return;
    }
    const s = span(`hl-${kind}`);
    s.textContent = text;
    into.append(s);
  };
  for (const [kind, text] of splitPads(tokenizeLine(r.t, lang, state))) {
    let from = 0;
    while (from < text.length) {
      while (m < marks.length && marks[m]![1] <= at + from) m += 1;
      const mark = marks[m];
      const pos = at + from;
      const hit = mark !== undefined && pos >= mark[0];
      const stop = Math.min(text.length, (mark ? (hit ? mark[1] : mark[0]) : Infinity) - at);
      put(text.slice(from, stop), kind, hit);
      from = stop;
    }
    at += text.length;
  }
  return tx;
}

/** 여러 줄 주석이 있는 언어에서, 이 줄들이 주석 한가운데서 시작하면 그 상태로 연다. */
export function openState(state: HighlightState, lang: HighlightLang, rows: ReadonlyArray<Pick<Row, "t">>): void {
  state.block = (lang === "js" || lang === "code" || lang === "css") && opensInComment(rows) ? "/*" : "";
}

// ── 응답 글의 코드 상자 ──────────────────────────────────────────────────

/** 줄마다 나눠 그리지 않는 크기. 이만한 상자는 읽을 것이 아니라 덤프라, 글 한 덩이로 두는 편이 가볍다. */
const MAX_ROWS = 2000;
const MAX_LINE = 5000;

const langOfFile = (file: CodeFile | undefined): HighlightLang => (file ? langOfExt(file.ext || file.name) : "");

/** 코드로 그릴 상자면 그 언어. 출력·나무 그림처럼 코드가 아닌 글이면 undefined — 칸을 맞춰 적은 것이라 접으면 무너진다. */
export function codeLang(box: CodeBox): HighlightLang | undefined {
  const lang = langOfFile(box.file) || langOfTag(box.tag);
  if (!lang && !box.patch && !box.nums) return undefined;
  if (box.rows.length === 0 || box.rows.length > MAX_ROWS || box.rows.some((r) => r.t.length > MAX_LINE)) return undefined;
  return box.patch && lang === "diff" ? "" : lang;
}

const isCode = (r: CodeRow): boolean => r.k === "ctx" || r.k === "add" || r.k === "del";

/** 코드 상자의 줄들. 한 상자에 여러 파일을 이어 적었으면 갈리는 자리에 name 이 준 이름을 놓는다(line 은 그 아래 첫 줄의 번호). */
export function codeRows(box: CodeBox, start: HighlightLang, name: (file: CodeFile, line: number | undefined) => HTMLElement): Array<{ el: HTMLElement; row: CodeRow }> {
  const { rows } = box;
  markChanges(rows);
  const olds = createHighlightState();
  const news = createHighlightState();
  const out: Array<{ el: HTMLElement; row: CodeRow }> = [];
  let lang = start;
  let nextTextIdx = -1;
  for (const [i, row] of rows.entries()) {
    // 다음 파일의 이름 앞을 띄운 빈 줄은 코드가 아니다.
    if (row.k === "ctx" && !row.t) {
      if (nextTextIdx < i) {
        nextTextIdx = i + 1;
        while (nextTextIdx < rows.length && !rows[nextTextIdx]!.t) nextTextIdx += 1;
      }
      if (rows[nextTextIdx]?.k === "file") continue;
    }
    const el = span(`df-row ${row.k}`);
    const prev = rows[i - 1];
    if (row.k === "file") {
      lang = langOfFile(row.file) || start;
      el.append(name(row.file!, firstLine(rows, i + 1)));
    } else if (!isCode(row)) {
      // 토막의 첫머리. 어느 함수인지 적혀 있지 않으면 건너뛰었다는 표시만 하고, 맨 앞이면 그것도 두지 않는다.
      if (row.k === "hunk" && !row.t && !prev) continue;
      const tx = span("tx");
      tx.append(row.t || "⋯");
      if (box.nums) el.append(span("ln"));
      el.append(tx);
    } else {
      // 건너뛴 자리 뒤는 앞과 이어진 글이 아니다 — 앞에서 열린 주석의 색을 끌고 오지 않는다.
      const next = (row.n ?? row.o ?? 0) - (prev?.n ?? prev?.o ?? 0);
      if (!prev || !isCode(prev) || (box.nums === 1 && row.k === prev.k && next > 1)) {
        let to = i;
        while (rows[to + 1] && isCode(rows[to + 1]!)) to += 1;
        openState(news, lang, rows.slice(i, to + 1));
        olds.block = news.block;
      }
      if (box.nums) {
        // 번호는 한 칸에 적는다: 뺀 줄은 옛 번호, 나머지는 새 번호.
        const ln = span("ln");
        const n = row.n ?? row.o;
        if (n !== undefined) ln.dataset.n = String(n);
        el.append(ln);
      }
      el.append(codeText(row, lang, row.k === "del" ? olds : news));
      if (row.k === "ctx") olds.block = news.block;
    }
    out.push({ el, row });
  }
  return out;
}
