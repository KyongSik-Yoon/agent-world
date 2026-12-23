// 큰 MR 을 하는 일 단위로 나눠 읽는 답(`/mr-slice`, `/pr-slice`)에서 그 덩어리들을 읽는다.
//
// 그 답에는 덩어리마다 번호, 한 문장 설명, 코드의 자리를 적은 표가 있다. 표의 칸은 답마다 조금씩 다르다 — 번호만 적기도 하고
// (`| 2 | 거절할지 판단합니다 | 9 | `Guard.kt:27-35` |`), 이름을 붙이기도 하며(`| 2. 로그 모으기 | 로그를 zip 하나로 … |`), 자리는 줄
// 범위이거나 첫 줄이거나 파일 이름뿐이다. 그래서 칸의 차례가 아니라 "덩어리"라는 말, 1부터 이어지는 번호, 파일 이름으로 알아본다.
import { takeCode } from "./code-box.ts";
import { FILE_TOKEN, parseFileRef } from "./file-ref.ts";
import { TABLE_RULE, cells } from "./table.ts";

/** 덩어리의 코드가 있는 자리. from 이 없으면 파일을 통째로, to 가 없으면 첫 줄만 적은 것이다. */
export interface SliceRef {
  path: string;
  from?: number;
  to?: number;
}

export interface Slice {
  /** 번호 옆에 붙인 이름. */
  name?: string;
  /** 하는 일(마크다운 한 줄). */
  what: string;
  refs: SliceRef[];
}

/** 화면에 보낼 모양(DiffView.slices). */
export interface Slices {
  /** 그 답이 로그에 적힌 시각(ISO 글) — 새로 나눴는지는 이것으로 안다. */
  at: string;
  items: Slice[];
  /** 그 뒤로 코드가 바뀌어 적힌 줄이 어긋났을 수 있다. */
  moved?: boolean;
}

const WORD = /덩어리|\b(?:slices?|chunks?)\b/i;
const NUMBER = /^\**(\d{1,2})\**(?:[.)]\s*(.*))?$/;
/** 줄 수나 자리만 적은 칸. */
const BARE = /^(?:`[^`]*`|\[[^\]]*\]\([^)]*\)|[\s\d,.·+~–−-]|약|쯤|줄)*$/;
const RANGE = /(?::L?|#L)(\d+)(?:[~–,-]L?(\d+))?$/i;
/** 표에서 읽는 덩어리 수의 상한. */
const MAX_SLICES = 30;

/** 덩어리를 나눈 답일 수 있는지 — 모든 응답에 대고 부르므로 싸게 거른다. */
export const maySlice = (text: string): boolean => WORD.test(text) && text.includes("|");

function refsIn(row: string): SliceRef[] {
  const out: SliceRef[] = [];
  for (const m of row.matchAll(FILE_TOKEN)) {
    const said = m[1] ?? m[2]!;
    const file = parseFileRef(said);
    if (!file) continue;
    const [, a, b] = RANGE.exec(said.trim()) ?? [];
    const from = Number(a);
    const to = Number(b);
    out.push({ path: file.path, ...(from > 0 ? { from, ...(to >= from ? { to } : {}) } : {}) });
  }
  return out;
}

function rowOf(row: string[], n: number): Slice | undefined {
  const [, said, rest] = NUMBER.exec(row[0]!) ?? [];
  if (Number(said) !== n) return undefined;
  const name = rest?.replace(/\*\*/g, "").trim();
  const what = row.slice(1).find((c) => c && !BARE.test(c)) ?? "";
  if (!name && !what) return undefined;
  return { ...(name ? { name } : {}), what, refs: refsIn(row.join(" | ")) };
}

/** 답에 적힌 덩어리들. 덩어리를 나눈 표가 없으면 undefined. */
export function slicesIn(text: string): Slice[] | undefined {
  if (!maySlice(text)) return undefined;
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  /** 표 바로 위의 글 줄. */
  let above = "";
  for (let i = 0; i < lines.length; ) {
    const code = takeCode(lines, i);
    if (code) {
      i = code.next;
      above = "";
      continue;
    }
    const line = lines[i]!;
    if (!line.includes("|") || !TABLE_RULE.test(lines[i + 1] ?? "")) {
      if (line.trim()) above = line;
      i += 1;
      continue;
    }
    const named = WORD.test(cells(line)[0]!) || WORD.test(above);
    const items: Slice[] = [];
    for (i += 2; i < lines.length && lines[i]!.includes("|"); i += 1) {
      const item = named && items.length < MAX_SLICES ? rowOf(cells(lines[i]!), items.length + 1) : undefined;
      if (item) items.push(item);
    }
    if (items.length > 1 && items.some((s) => s.refs.length > 0)) return items;
    above = "";
  }
  return undefined;
}
