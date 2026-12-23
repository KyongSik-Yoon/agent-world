// 응답에 옮겨 적은 코드에서 이 변경이 더한 줄을 찾는다 — 화면이 그 줄을 변경 읽기 창처럼 칠한다.
//
// 에이전트는 줄을 줄여 적고(`gate.call(... "open" ...)`) 끝에 말을 단다(`// ① 여기`). 번호도 틀릴 수 있고, 그 뒤로 파일이 고쳐졌을 수도
// 있다. 그래서 번호만 믿지 않고 그 번호의 글이 파일의 글과 맞는지 상자마다 본다. 틀린 줄을 칠하느니 칠하지 않는다.
import { type CodeRow, codeBoxes } from "../shared/code-box.ts";
import type { DiffFile } from "../shared/diff.ts";

/** 옮겨 적은 줄의 이만큼은 파일의 글과 맞아야 번호를 믿는다. */
const ALIKE = 0.6;

const flat = (t: string): string => t.replace(/\s+/g, " ").trim();
/** 줄이거나 말을 달기 전까지. */
const head = (t: string): string => t.split(/\s*(?:\.{3}|…)|\s(?:\/\/|\/\*|#|--|<!--)/, 1)[0]!.trim();

/** 옮겨 적은 줄이 파일의 그 줄인지. 들여쓰기는 보지 않고, 줄여 적었거나 끝에 말을 단 것은 그 앞까지만 견준다. */
export function quotes(said: string, real: string): boolean {
  const [a, b] = [flat(said), flat(real)];
  if (a === b) return true;
  const h = head(a);
  return h.length > 3 ? b.startsWith(h) : h !== "" && h === head(b);
}

/** 이 변경이 더한 줄을 옮겨 적은 줄들 — 응답 글의 줄 번호(1부터). */
export async function addedRows(reply: string, fileOf: (path: string) => DiffFile | undefined, textOf: (file: DiffFile) => Promise<string | undefined>): Promise<number[]> {
  const out: number[] = [];
  for (const { line, box } of codeBoxes(reply)) {
    // diff 를 옮겨 적은 것은 부호가 이미 말해 준다.
    if (box.patch || box.nums === 0 || box.rows.some((r) => r.k === "add" || r.k === "del")) continue;
    const parts: Array<{ path?: string; rows: CodeRow[] }> = [{ path: box.file?.path, rows: [] }];
    for (const row of box.rows) {
      if (row.k === "file") parts.push({ path: row.file?.path, rows: [] });
      else if (row.n !== undefined) parts.at(-1)!.rows.push(row);
    }
    for (const { path, rows } of parts) {
      const file = path === undefined ? undefined : fileOf(path);
      const added = file && addedIn(file);
      const hits = added ? rows.filter((r) => added.has(r.n!)) : [];
      if (!file || hits.length === 0) continue;
      const text = (await textOf(file))?.split("\n");
      const own = rows.filter((r) => r.t.trim());
      if (!text || own.filter((r) => quotes(r.t, text[r.n! - 1] ?? "")).length < own.length * ALIKE) continue;
      for (const r of hits) out.push(line + 1 + r.at);
    }
  }
  return out;
}

/** 이 변경이 더한 줄의 새 번호들. */
function addedIn(file: DiffFile): Set<number> {
  const out = new Set<number>();
  for (const h of file.hunks) {
    let n = h.n;
    for (const l of h.lines) {
      if (l[0] === "+") out.add(n);
      if (l[0] === "+" || l[0] === " ") n += 1;
    }
  }
  return out;
}
