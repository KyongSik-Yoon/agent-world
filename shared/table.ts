// 마크다운 표의 줄을 읽는다 — 글을 그리는 쪽(web/dom.ts)과 표에서 덩어리를 읽는 쪽(slices.ts)이 같은 규칙을 쓴다.

/** 표의 한 줄을 칸으로 나눈다. 코드 안의 `|` 와 `\|` 는 칸을 가르지 않는다. */
export function cells(line: string): string[] {
  const out: string[] = [];
  let cell = "";
  let code = false;
  const body = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (ch === "\\" && body[i + 1] === "|") {
      cell += "|";
      i += 1;
    } else if (ch === "|" && !code) {
      out.push(cell.trim());
      cell = "";
    } else {
      if (ch === "`") code = !code;
      cell += ch;
    }
  }
  out.push(cell.trim());
  return out;
}

/** 머리 줄과 몸을 가르는 줄(`|---|:--:|`). */
export const TABLE_RULE = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/;
