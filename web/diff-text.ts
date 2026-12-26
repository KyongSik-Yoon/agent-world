// 변경 읽기 창(diff.ts)의 계산 — 화면(DOM)에 닿지 않는 부분만 둔다. 테스트가 이 파일만 읽는다.
import type { Away, DiffFile, DiffHunk, Landed, Review } from "../shared/diff.ts";
import { extractReplyFiles, pathIn } from "../shared/reply-files.ts";
import { composeWithLeadingSlash } from "../shared/slash.ts";

export type RowKind = "ctx" | "add" | "del";

/** 화면의 한 줄. 옛 파일의 줄 번호(o)와 새 파일의 줄 번호(n) — 더한 줄에는 o 가, 뺀 줄에는 n 이 없다. */
export interface Row {
  k: RowKind;
  o?: number;
  n?: number;
  t: string;
  /** 너무 길어 뺀 뒷부분의 글자 수. t 는 앞부분이다. */
  more?: number;
  /** 짝이 되는 줄과 견주어 실제로 달라진 글자 범위([시작, 끝)). */
  marks?: Array<[number, number]>;
}

/** 줄에 단 말. 줄 번호만 믿지 않고 단 때의 줄들을 함께 든다 — 코드가 바뀐 뒤에도 그 줄을 다시 찾고, 못 찾아도 무엇에 단 말인지 남는다. */
export interface DiffNote {
  path: string;
  /** MR 설명에 단 말이면 그 MR(`MR !12`). path 는 비어 있고, rows 는 설명 원문의 줄이다. */
  mr?: string;
  rows: Row[];
  body: string;
}

/** 두 토막 사이에 접힌 줄들. 새 파일의 줄 범위(from–to, 끝 포함)이고, to 가 없으면 파일 끝까지다. */
export interface Gap {
  from: number;
  to?: number;
  /** 옛 줄 번호 = 새 줄 번호 + shift. */
  shift: number;
  /** 아래 토막의 둘레 이름(함수·클래스). */
  head: string;
}

export function hunkRows(h: DiffHunk, opts?: { mark?: boolean }): Row[] {
  let { o, n } = h;
  const rows: Row[] = [];
  const long = new Map(h.long);
  for (const [i, raw] of h.lines.entries()) {
    const more = long.get(i);
    const text = { t: raw.slice(1), ...(more ? { more } : {}) };
    if (raw[0] === "+") rows.push({ k: "add", n: n++, ...text });
    else if (raw[0] === "-") rows.push({ k: "del", o: o++, ...text });
    else if (raw[0] !== "\\") rows.push({ k: "ctx", o: o++, n: n++, ...text });
  }
  if (opts?.mark !== false) markChanges(rows);
  return rows;
}

/** 압축해 만든 파일(번들한 js·css)인지 — 줄이 몇 개 안 되는데 줄마다 아주 길다. 사람이 읽을 것이 아니라 접어 둔다. */
export function minified(f: DiffFile): boolean {
  let lines = 0;
  let chars = 0;
  for (const h of f.hunks) {
    lines += h.lines.length;
    for (const l of h.lines) chars += l.length;
    for (const [, more] of h.long ?? []) chars += more;
  }
  return lines > 0 && chars / lines > 500;
}

/** 토막마다 그 위에 접힌 줄과, 마지막 토막 아래에 접힌 줄. 없는 자리는 undefined. 통째로 더하거나 뺀 파일에는 접힌 줄이 없다. */
export function gapsOf(f: DiffFile): Array<Gap | undefined> {
  if (f.status === "added" || f.status === "deleted" || f.hunks.length === 0) return [];
  const out: Array<Gap | undefined> = [];
  let next = 1;
  let shift = 0;
  let tail = 0;
  for (const h of f.hunks) {
    out.push(h.n > next ? { from: next, to: h.n - 1, shift: h.o - h.n, head: h.head } : undefined);
    let adds = 0;
    let dels = 0;
    tail = 0;
    for (const l of h.lines) {
      if (l[0] === "\\") continue;
      if (l[0] === "+") adds += 1;
      else if (l[0] === "-") dels += 1;
      tail = l[0] === " " ? tail + 1 : 0;
    }
    const size = h.lines.filter((l) => l[0] === " ").length;
    next = h.n + size + adds;
    shift = h.o + size + dels - next;
  }
  // 뒤따르는 문맥이 세 줄이 안 되면 파일이 거기서 끝난 것이다. 앞부분만 받은 파일의 뒤는 접힌 문맥이 아니라 받지 못한 변경이다.
  out.push(tail >= 3 && !f.cut ? { from: next, shift, head: "" } : undefined);
  return out;
}

// ── 줄 안에서 달라진 글자 ──────────────────────────────────────────────

const WORD = /[\p{L}\p{N}_$]+|\s+|[^\p{L}\p{N}_$\s]/gu;
const HANGUL = /[가-힣]/;
const HANGUL_OR_SPACE = /[가-힣\s]/;
/** 이만큼은 닮아야 고친 줄로 보고 글자를 견준다. 아니면 지우고 새로 쓴 줄이라 군데군데 칠하면 더 어지럽다. */
const ALIKE = 0.5;

const wordsOf = (t: string): string[] => t.match(WORD) ?? [];

interface WordBag {
  freq: Map<string, number>;
  entries: Array<[string, number]>;
  chars: number;
  words: number;
}

/** 줄의 공백 제외 낱말 빈도·글자 수·개수를 한 번만 센다 — 이중 루프에서 매번 Map 을 만들지 않게. */
function bagOf(t: string): WordBag {
  const freq = new Map<string, number>();
  let chars = 0;
  let words = 0;
  for (const w of wordsOf(t)) {
    if (!w.trim()) continue;
    freq.set(w, (freq.get(w) ?? 0) + 1);
    chars += w.length;
    words += 1;
  }
  return { freq, entries: [...freq.entries()], chars, words };
}

/**
 * 두 줄이 닮은 정도(0–1): 함께 든 낱말의 글자 수와 개수를 반씩 본다. 글자만 세면 긴 이름 하나를 바꾼 짧은 줄이 남남이 되고, 개수만
 * 세면 괄호·쉼표만 같은 줄이 짝이 된다. 빈칸은 치지 않는다 — 들여쓰기만 바뀐 줄은 같은 줄이다.
 */
function alike(a: WordBag, b: WordBag): number {
  const total = a.chars + b.chars;
  if (total === 0) return 0;
  const [small, big] = a.entries.length <= b.entries.length ? [a.entries, b.freq] : [b.entries, a.freq];
  let common = 0;
  let count = 0;
  for (let i = 0; i < small.length; i += 1) {
    const [w, na] = small[i]!;
    const nb = big.get(w);
    if (nb !== undefined) {
      const k = na < nb ? na : nb;
      common += w.length * k;
      count += k;
    }
  }
  return common / total + count / (a.words + b.words);
}

/** 이어진 뺀 줄들과 더한 줄들 가운데 고친 짝을 차례를 지키며 고른다(닮은 정도의 합이 가장 큰 짝맞춤). */
function pairs<T extends { t: string }>(dels: readonly T[], adds: readonly T[]): Array<[T, T]> {
  const n = dels.length;
  const m = adds.length;
  // 큰 덩어리를 통째로 갈아 쓴 것은 짝을 찾지 않는다 — 줄 수의 곱만큼 견주게 된다.
  if (n * m > 2500) return [];
  const a = dels.map((r) => bagOf(r.t));
  const b = adds.map((r) => bagOf(r.t));
  const w = m + 1;
  const best = new Float64Array((n + 1) * w);
  const sim = new Float64Array(n * m);
  for (let i = n - 1; i >= 0; i -= 1) {
    const ai = a[i]!;
    for (let j = m - 1; j >= 0; j -= 1) {
      const s = alike(ai, b[j]!);
      sim[i * m + j] = s;
      const take = s >= ALIKE ? s + best[(i + 1) * w + j + 1]! : 0;
      best[i * w + j] = Math.max(take, best[(i + 1) * w + j]!, best[i * w + j + 1]!);
    }
  }
  const out: Array<[T, T]> = [];
  for (let i = 0, j = 0; i < n && j < m; ) {
    const s = sim[i * m + j]!;
    if (s >= ALIKE && best[i * w + j] === s + best[(i + 1) * w + j + 1]!) out.push([dels[i++]!, adds[j++]!]);
    else if (best[i * w + j] === best[(i + 1) * w + j]) i += 1;
    else j += 1;
  }
  return out;
}

/** 고친 두 줄에서 서로 다른 글자 범위. */
export function wordDiff(x: string, y: string): { x: Array<[number, number]>; y: Array<[number, number]> } {
  const a = wordsOf(x);
  const b = wordsOf(y);
  const out = { x: [] as Array<[number, number]>, y: [] as Array<[number, number]> };
  if (a.length * b.length > 90_000) return out;
  const w = b.length + 1;
  const lcs = new Uint16Array((a.length + 1) * w);
  for (let i = a.length - 1; i >= 0; i -= 1) for (let j = b.length - 1; j >= 0; j -= 1) lcs[i * w + j] = a[i] === b[j] ? lcs[(i + 1) * w + j + 1]! + 1 : Math.max(lcs[(i + 1) * w + j]!, lcs[i * w + j + 1]!);

  let i = 0;
  let j = 0;
  let xi = 0;
  let yj = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      xi += a[i++]!.length;
      yj += b[j++]!.length;
      continue;
    }
    const [x0, y0] = [xi, yj];
    while (i < a.length || j < b.length) {
      if (i < a.length && j < b.length && a[i] === b[j]) break;
      if (j >= b.length || (i < a.length && lcs[(i + 1) * w + j]! >= lcs[i * w + j + 1]!)) xi += a[i++]!.length;
      else yj += b[j++]!.length;
    }
    // 우리말은 낱말에 조사가 붙어 있다 — '스레드에서'와 '코루틴에서'는 앞쪽만 다르다. 앞뒤로 같은 한글은 칠하지 않는다.
    // 들여쓰기도 앞에서부터 같은 만큼은 뺀다 — 네 칸 더 들여 쓴 줄은 그 네 칸만 칠한다.
    let [s, xe, ye] = [0, xi, yj];
    while (x0 + s < xe && y0 + s < ye && x[x0 + s] === y[y0 + s] && HANGUL_OR_SPACE.test(x[x0 + s]!)) s += 1;
    while (xe > x0 + s && ye > y0 + s && x[xe - 1] === y[ye - 1] && HANGUL.test(x[xe - 1]!)) {
      xe -= 1;
      ye -= 1;
    }
    push(out.x, x, x0 + s, xe);
    push(out.y, y, y0 + s, ye);
  }
  return out;
}

/** 범위를 잇는다. 사이에 빈칸만 있으면 한 덩어리로 — 낱말마다 끊어 칠하면 얼룩덜룩하다. */
function push(to: Array<[number, number]>, text: string, from: number, end: number): void {
  // 끝에 묻어 온 빈칸은 뺀다. 빈칸만 달라졌으면(들여쓰기) 그대로 둔다.
  if (text.slice(from, end).trim()) {
    while (/\s/.test(text[from]!)) from += 1;
    while (/\s/.test(text[end - 1]!)) end -= 1;
  }
  if (end <= from) return;
  const last = to.at(-1);
  if (last && !text.slice(last[1], from).trim()) last[1] = end;
  else to.push([from, end]);
}

/** 이어진 뺀 줄·더한 줄 덩어리마다 고친 짝을 찾아 달라진 글자를 적는다. */
export function markChanges(rows: ReadonlyArray<{ k: string; t: string; marks?: Row["marks"] }>): void {
  for (let i = 0; i < rows.length; ) {
    if (rows[i]!.k !== "del") {
      i += 1;
      continue;
    }
    let j = i;
    while (j < rows.length && rows[j]!.k === "del") j += 1;
    let e = j;
    while (e < rows.length && rows[e]!.k === "add") e += 1;
    if (e > j) {
      for (const [d, a] of pairs(rows.slice(i, j), rows.slice(j, e))) {
        const m = wordDiff(d.t, a.t);
        if (m.x.length) d.marks = m.x;
        if (m.y.length) a.marks = m.y;
      }
    }
    i = e;
  }
}

/** 여러 줄 주석의 한가운데서 시작한 토막인지 — 여는 표시 없이 닫는 표시가 먼저 나오면 그렇다. */
export function opensInComment(rows: ReadonlyArray<{ t: string }>): boolean {
  for (const r of rows) {
    const close = r.t.indexOf("*/");
    const open = r.t.indexOf("/*");
    if (close >= 0 && (open < 0 || close < open)) return true;
    if (open >= 0) return false;
  }
  return false;
}

/** 줄 앞 빈칸의 폭(칸). 접힌 줄을 그만큼 들여 이어 적어야 어디까지가 한 줄인지 보인다. */
export function indentOf(text: string): number {
  let n = 0;
  for (const ch of text) {
    if (ch === "\t") n += 4;
    else if (ch === " ") n += 1;
    else break;
  }
  return Math.min(n, 24);
}

// ── 댓글 ─────────────────────────────────────────────────────────────

const same = (a: Row, b: Row): boolean => a.k === b.k && a.t === b.t;
const near = (a: Row, b: Row): number => (a.n !== undefined && b.n !== undefined ? Math.abs(a.n - b.n) : a.o !== undefined && b.o !== undefined ? Math.abs(a.o - b.o) : 1e9);

/** 댓글이 달린 줄들이 지금 어디 있는지([처음, 끝] 차례). 같은 글이 여럿이면 단 때의 줄 번호에서 가장 가까운 것. 없으면 undefined. */
export function locate(note: DiffNote, rows: readonly Row[]): [number, number] | undefined;
export function locate<T>(note: DiffNote, items: readonly T[], rowOf: (item: T) => Row): [number, number] | undefined;
export function locate<T>(note: DiffNote, items: readonly T[], rowOf?: (item: T) => Row): [number, number] | undefined {
  const want = note.rows;
  if (want.length === 0) return undefined;
  const first = want[0]!;
  let best: [number, number] | undefined;
  let gap = Infinity;
  for (let i = 0; i + want.length <= items.length; i += 1) {
    const head = rowOf ? rowOf(items[i]!) : (items[i] as unknown as Row);
    if (!same(head, first)) continue;
    let ok = true;
    for (let k = 1; k < want.length; k += 1) {
      const cur = rowOf ? rowOf(items[i + k]!) : (items[i + k] as unknown as Row);
      if (!same(cur, want[k]!)) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    const d = near(head, first);
    if (d < gap) {
      gap = d;
      best = [i, i + want.length - 1];
    }
  }
  return best;
}

/** 줄 범위를 글로. 새 파일의 줄 번호를 쓰고, 뺀 줄에만 단 것이면 옛 번호 앞에 − 를 붙인다. */
export function rowSpan(rows: readonly Row[]): string {
  const ns = rows.flatMap((r) => r.n ?? []);
  const nums = ns.length ? ns : rows.flatMap((r) => r.o ?? []);
  const [a, b] = [nums[0], nums.at(-1)];
  return `${ns.length ? "" : "−"}${a}${a === b ? "" : `–${b}`}`;
}

const SIGN: Record<RowKind, string> = { ctx: " ", add: "+", del: "-" };

/** 댓글 하나: 경로:줄, 울타리 친 줄들(번호·부호 붙임), 댓글. MR 설명의 줄에는 부호가 없다. */
function block(note: DiffNote): string {
  const width = Math.max(...note.rows.map((r) => String(r.n ?? r.o ?? "").length));
  const quoted: string[] = [];
  let prev: Row | undefined;
  for (const r of note.rows) {
    // 접힌 줄을 건너 고른 범위다.
    if (prev?.n !== undefined && r.n !== undefined && r.n > prev.n + 1) quoted.push(`${" ".repeat(width)}   ⋮`);
    quoted.push(`${String(r.n ?? r.o ?? "").padStart(width)} ${note.mr ? "" : `${SIGN[r.k]} `}${r.t}${r.more ? ` … (${r.more} more chars)` : ""}`.trimEnd());
    prev = r;
  }
  const longest = Math.max(0, ...quoted.flatMap((l) => (l.match(/`+/g) ?? []).map((x) => x.length)));
  const fence = "`".repeat(Math.max(3, longest + 1));
  const gone = note.rows.every((r) => r.k === "del");
  return `${note.mr ? `${note.mr} description` : note.path}:${rowSpan(note.rows).replace("−", "")}${gone ? " (deleted lines, old numbering)" : ""}\n${fence}\n${quoted.join("\n")}\n${fence}\n${note.body}`;
}

/** 줄 댓글과 덧붙인 말을 에이전트에게 보낼 지시로 엮는다. 덧붙인 말이 `/스킬` 로 시작하면 그것을 맨 앞에 둔다. */
export function composeDiffPrompt(head: string, about: { branch?: string; base: string; mr?: string; landed?: Landed; away?: Away; review?: Review }, notes: readonly DiffNote[], extra: string): string {
  const wish = extra.trim();
  const of = about.branch ? `branch ${about.branch}` : "HEAD";
  const mr = about.mr ? ` (${about.mr})` : "";
  const subject = about.landed ? `changes already ${about.landed.how === "merge" ? `merged from ${of} into` : "pushed to"} ${about.base}${mr}, git range ${about.landed.from}..${about.landed.to}` : `the diff of ${of} against ${about.base}${mr}`;
  const said = notes.filter((n) => n.mr);
  const code = notes.filter((n) => !n.mr);
  // 폴더에 꺼내 둔 코드와 다른 코드에 단 댓글이다. 어느 브랜치인지 못 박지 않으면 지금 브랜치에서 고친다.
  const { review: r } = about;
  const elsewhere = r && !r.at ? ` Its commits are not on this PC, and the folder is not on it${r.here ? ` (it is on branch ${r.here})` : ""}.` : r ? ` This is not what is checked out${r.here ? ` (the folder is on branch ${r.here})` : ""}: read these files from commit ${r.at}, for example with git show ${r.at}:<path>, and leave the folder's branch alone.` : about.away && !about.landed ? ` This is not what is checked out: the folder is ${about.away.here ? `on branch ${about.away.here}` : "on a detached HEAD"}, so read and edit ${code.length ? "these lines" : "the code"} on ${of}.` : "";
  const parts = [head];
  // MR 에 달린 댓글로 알고 거기에 답을 남기지 않게, 여기에만 있는 말이라고 못 박는다.
  if (said.length) parts.push(`Comments on the description of ${[...new Set(said.map((n) => n.mr))].join(", ")} (${of} into ${about.base}).${code.length ? "" : elsewhere} They exist only here, not on the ${said[0]!.mr!.split(" ")[0]}: answer here and post nothing there. Each quotes the Markdown source as I saw it: line number, text.`, ...said.map(block));
  if (code.length) parts.push(`Comments on ${subject}.${elsewhere} Each quotes the diff lines as I saw them: line number, + added / - deleted, text.`, ...code.map(block));
  const context = parts.join("\n\n");
  if (!wish) return context;
  return composeWithLeadingSlash(wish, context, "Also:") ?? `${context}\n\n${notes.length ? "Also:\n\n" : ""}${wish}`;
}

// ── MR 설명 속의 코드 링크 ─────────────────────────────────────────────

/** 설명의 링크가 이 변경의 어느 파일·줄을 가리키는지. 바깥 링크면 undefined. */
export function codeLink(href: string, files: readonly DiffFile[]): { file: number; o?: number; n?: number } | undefined {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return undefined;
  }
  const num = (s: string | undefined): number | undefined => (s ? Number(s) || undefined : undefined);
  const hash = decodeURIComponent(url.hash.slice(1));
  // GitLab 의 변경 탭: #<경로의 SHA-1>_<옛 줄>_<새 줄>. 앞에 diff-content- 가 붙기도 한다.
  const lab = /(?:^|-)([0-9a-f]{40})(?:_(\d+)_(\d+))?/.exec(hash);
  // GitHub 의 파일 탭: #diff-<경로의 SHA-256>R12 (L 은 옛 쪽).
  const hub = /^diff-([0-9a-f]{64})(?:([LR])(\d+))?/.exec(hash);
  if (hub) {
    const file = files.findIndex((f) => f.sha256 === hub[1]);
    return file < 0 ? undefined : { file, ...(hub[2] === "L" ? { o: num(hub[3]) } : { n: num(hub[3]) }) };
  }
  if (lab) {
    const file = files.findIndex((f) => f.sha1 === lab[1]);
    return file < 0 ? undefined : { file, o: num(lab[2]), n: num(lab[3]) };
  }
  // 파일 보기: …/blob/<가지>/<경로>#L12. 가지 이름에 / 가 들 수 있어 경로의 끝으로 맞춘다.
  const path = decodeURIComponent(url.pathname);
  if (!/\/blob\//.test(path)) return undefined;
  let file = -1;
  files.forEach((f, i) => {
    if (path.endsWith(`/${f.path}`) && (file < 0 || f.path.length > files[file]!.path.length)) file = i;
  });
  return file < 0 ? undefined : { file, n: num(/^L(\d+)/.exec(hash)?.[1]) };
}

/** 설명에 이름만 적은 파일(`Foo.kt:42`)이 이 변경의 어느 파일인지. 같은 이름이 여럿이면 알 수 없는 것이라 뺀다. */
export function filesIn(text: string, files: readonly DiffFile[]): Map<string, { diff: string; gone: true }> {
  const names = files.map((f) => f.path);
  const out = new Map<string, { diff: string; gone: true }>();
  for (const { path } of extractReplyFiles(text)) {
    const at = pathIn(path, names, []);
    // 여기서 여는 것은 옆 칸의 코드뿐이다(gone: 미리 볼 파일은 없다).
    if (at) out.set(path, { diff: at, gone: true });
  }
  return out;
}
