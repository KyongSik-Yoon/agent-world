// 응답 글의 코드 상자(``` 울타리)를 읽는다 — 줄마다 붙여 적은 번호, 더함·뺌 부호, 어느 파일의 코드인지.
//
// 에이전트는 코드를 옮겨 적을 때 파일 이름을 첫 줄 주석으로, 줄 번호를 줄 앞에 글자로 적는다. 그대로 그리면 번호가 코드에 섞여 색을
// 칠할 수 없고 복사할 때 딸려 온다. 여기서 떼어 내 변경 읽기 창의 코드처럼 그린다(web/dom.ts). 숫자로 시작하는 자료를 줄 번호로 잘못
// 떼면 글이 사라진 것처럼 보이므로, 번호가 늘 커지고 나머지 줄도 번호 붙은 코드의 꼴일 때만 뗀다. 화면(DOM)에는 닿지 않는다.
import { type ReplyFileRef, parseFileRef } from "./file-ref.ts";

/** ctx 그대로인 줄, add 더한 줄, del 뺀 줄, gap 건너뛴 자리(`...`), hunk diff 의 `@@` 줄, file 여기부터 다른 파일. */
export type CodeKind = "ctx" | "add" | "del" | "gap" | "hunk" | "file";

export interface CodeFile extends ReplyFileRef {
  /** 파일 이름 뒤에 덧붙여 적은 말(`— 업그레이드 순서`). */
  rest?: string;
}

export interface CodeRow {
  k: CodeKind;
  /** 번호와 부호를 뗀 글. */
  t: string;
  /** 상자 안에서 몇째 줄이었는지(0부터). */
  at: number;
  /** 옛 파일과 새 파일의 줄 번호. */
  o?: number;
  n?: number;
  file?: CodeFile;
  /** 짝이 되는 줄과 달라진 글자 범위(그리는 쪽이 적는다). */
  marks?: Array<[number, number]>;
}

export interface CodeBox {
  /** 언어 표시. 없으면 빈 글. */
  tag: string;
  /** 머리에 적을 파일. at 은 그것이 적혀 있던 줄 — 언어 표시에 적혀 있었으면 없다. */
  file?: CodeFile & { at?: number };
  rows: CodeRow[];
  /** 줄 번호 칸의 수: 없음, 하나, 옛 번호와 새 번호. */
  nums: 0 | 1 | 2;
  /** diff 를 옮겨 적은 것인지. */
  patch: boolean;
}

/** from 째 줄부터 다음 파일이 시작하기 전까지 처음 나오는 새 번호 — 그 코드를 열 때 갈 줄이다. */
export function firstLine(rows: readonly CodeRow[], from = 0): number | undefined {
  for (let i = from; i < rows.length && rows[i]!.k !== "file"; i += 1) if (rows[i]!.n !== undefined) return rows[i]!.n;
  return undefined;
}

/** 복사 단추가 줄 글: 떼어 낸 번호와 파일 이름을 뺀 코드. 번호 없이 적은 diff 는 그대로 적용할 수 있게 적힌 대로 준다. */
export function codeToCopy(box: CodeBox, code: readonly string[]): string {
  if (box.patch && box.nums !== 1) return code.join("\n");
  const signed = box.rows.some((r) => r.k === "add" || r.k === "del");
  return box.rows.map((r) => (signed ? (r.k === "add" ? "+" : r.k === "del" ? "-" : " ") : "") + r.t).join("\n");
}

// ── 울타리 ───────────────────────────────────────────────────────────

/** 울타리를 여는 줄. [1] 은 들여 쓴 폭, [2] 는 울타리, 그 뒤는 언어 표시다. */
export const FENCE = /^(\s*)(`{3,}|~{3,})/;
/** 그 울타리를 닫는 줄. */
export const fenceEnd = (mark: string): RegExp => new RegExp(`^\\s*${mark[0]}{${mark.length},}\\s*$`);

/** i 줄에서 열린 코드 상자와 그다음 줄의 차례. 울타리가 아니면 undefined. 닫는 줄이 없으면(쓰는 중) 끝까지 보고 closed 가 거짓이다. */
export function takeCode(lines: readonly string[], i: number): { box: CodeBox; code: string[]; next: number; closed: boolean } | undefined {
  const open = FENCE.exec(lines[i]!);
  if (!open) return undefined;
  const end = fenceEnd(open[2]!);
  let to = i + 1;
  while (to < lines.length && !end.test(lines[to]!)) to += 1;
  // 목록 속에 들여 쓴 울타리면 속의 줄에서도 그만큼은 코드의 들여쓰기가 아니다.
  const pad = open[1] ? new RegExp(`^ {1,${open[1].length}}`) : undefined;
  const code = lines.slice(i + 1, to).map((l) => (pad ? l.replace(pad, "") : l));
  return { box: readCode(lines[i]!.slice(open[0].length), code), code, next: Math.min(to + 1, lines.length), closed: to < lines.length };
}

/** 글 속의 코드 상자들. line 은 울타리를 연 줄(1부터) — 화면이 그린 줄 번호(data-l)와 같은 셈이다. */
export function codeBoxes(text: string): Array<{ line: number; box: CodeBox }> {
  const out: Array<{ line: number; box: CodeBox }> = [];
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  for (let i = 0; i < lines.length; ) {
    const got = takeCode(lines, i);
    if (got) out.push({ line: i + 1, box: got.box });
    i = got?.next ?? i + 1;
  }
  return out;
}

/** 글의 줄 범위(1부터)가 어느 코드를 옮겨 적은 줄인지(`a/B.kt:655–658`). 파일이 적혀 있지 않으면 undefined. */
export function codeSpot(text: string, range: { from: number; to: number }): string | undefined {
  for (const { line, box } of codeBoxes(text)) {
    let file: CodeFile | undefined = box.file;
    const own: CodeRow[] = [];
    for (const row of box.rows) {
      const at = line + 1 + row.at;
      if (row.k !== "file") {
        if (at >= range.from && at <= range.to) own.push(row);
      } else if (own.length > 0) break;
      else file = row.file;
    }
    if (own.length === 0) continue;
    const news = own.flatMap((r) => r.n ?? []);
    const nums = news.length > 0 ? news : own.flatMap((r) => r.o ?? []);
    return file && `${file.path}${nums.length > 0 ? `:${nums[0]}${nums.length > 1 ? `–${nums.at(-1)}` : ""}` : ""}`;
  }
  return undefined;
}

/** 언어 표시: `kotlin`, `kotlin:a/B.kt`, `ts title="a.ts"`, `12:30:a/b.ts`, `a/b.ts`. */
function readInfo(info: string): { tag: string; file?: CodeFile } {
  const [first = "", ...more] = info.trim().split(/\s+/);
  const range = /^(\d+):\d+:(.+)$/.exec(first);
  const cited = range && parseFileRef(range[2]!);
  if (cited) return { tag: "", file: { ...cited, line: Number(range[1]) } };
  const colon = first.indexOf(":");
  const after = colon > 0 ? parseFileRef(first.slice(colon + 1)) : null;
  if (after) return { tag: first.slice(0, colon), file: after };
  const own = parseFileRef(first);
  if (own) return { tag: "", file: own };
  // `ts{1,2}`(강조할 줄), `rust,no_run` 의 뒤는 언어가 아니다.
  const tag = first.replace(/[{,].*$/, "").replace(/[^\w.+#:/-]/g, "").slice(0, 32);
  for (const word of more) {
    const file = parseFileRef(word.replace(/^(?:title|file|filename|path)=/i, "").replace(/^["'{]+|["'}]+$/g, ""));
    if (file) return { tag, file };
  }
  return { tag };
}

// ── 줄 하나 ──────────────────────────────────────────────────────────

const COMMENT = /^\s*(?:\/\/+|\/\*+|#+|--|<!--)\s*(.*?)\s*(?:\*+\/|-->)?\s*$/;
/** 파일 이름 뒤에 덧붙인 말의 첫머리. 글이 바로 이어지면(`a.json 을 읽는다`) 파일 이름이 아니라 문장이다. */
const ASIDE = /^(?:[([—–:·#-]|L?\d)/;

/** 어느 파일의 코드인지 적은 줄(`// a/B.kt`, `# values.yaml — 기본값`). bare 면 주석 표시 없이 이름만 적은 것도 받는다. */
function fileLine(line: string, bare = false): CodeFile | undefined {
  const said = COMMENT.exec(line)?.[1] ?? (bare ? line.trim() : "");
  const m = /^(?:(?:file|path|파일)\s*[:=]\s*)?[`"']?([^\s`"']+)[`"']?\s*(.*)$/i.exec(said);
  const file = m && parseFileRef(m[1]!.replace(/[:,]$/, ""));
  if (!file) return undefined;
  const rest = m[2]!;
  if (!rest) return file;
  if (!ASIDE.test(rest)) return undefined;
  const line1 = /^[([:#\s]*L?(\d+)/.exec(rest)?.[1];
  return { ...file, ...(file.line === undefined && line1 ? { line: Number(line1) } : {}), rest };
}

/** 옮겨 적다 건너뛴 자리: `...`, `// …`, `⋮`, `... (인자 생략)`. `...props` 는 코드다. */
export function skips(line: string): boolean {
  const said = (COMMENT.exec(line)?.[1] ?? line).trim();
  return said.length <= 40 && /^(?:\.{3,}(?=\s|$)|…|⋮|⋯|\(?(?:중략|생략)\)?$)/.test(said);
}

const lead = (t: string): number => t.length - t.trimStart().length;

// ── 줄 앞의 번호 ─────────────────────────────────────────────────────

/** 코드가 아닌 것도 담는 이름들. 숫자가 자료일 수 있어(`wc -l` 의 출력) 파일 이름이 함께 적혔을 때만 번호를 뗀다. */
const LOOSE = new Set(["", "text", "txt", "plain", "plaintext", "console", "shell-session", "shellsession", "terminal", "output", "log", "bash", "sh", "zsh", "fish", "shell", "powershell", "ps1", "bat", "cmd", "md", "markdown", "csv", "tsv", "ascii", "tree"]);

/** 앞 빈칸, (번호 앞에 적은) 부호, 번호, 그 뒤. */
const NUMBERED = /^(\s*(?:([+\-−])\s*)?)(\d{1,6})(?=$|[\s:|│┃→])(.*)$/;

interface Lifted {
  n?: number;
  sign?: "+" | "-";
  t: string;
}

/** 줄 앞의 번호를 뗀다. 번호 붙은 코드로 보이지 않으면 undefined. sure 는 어느 파일인지 함께 적혀 있는 것. */
function lift(src: readonly string[], sure: boolean): Lifted[] | undefined {
  const hits = src.map((l) => NUMBERED.exec(l));
  const some = hits.filter((m) => m !== null);
  if (some.length === 0) return undefined;

  // 번호는 늘 커진다. 뺀 줄은 옛 번호라 저희끼리만 견준다.
  let [last, gone, runs] = [0, 0, 0];
  for (const m of some) {
    const n = Number(m[3]);
    const old = m[2] === "-" || m[2] === "−";
    if (n <= (old ? gone : last)) return undefined;
    if (old) gone = n;
    else {
      if (n === last + 1) runs += 1;
      last = n;
    }
  }

  // 번호와 코드를 가르는 표시(`620: …`, `620 | …`). 모든 줄에 같은 것이 있을 때만이다.
  const symbol = (t: string): string | undefined => /^ *([:|│┃→\t])/.exec(t)?.[1];
  const full = some.filter((m) => m[4]!.trim());
  const mark = full[0] && symbol(full[0][4]!);
  const marked = mark !== undefined && full.every((m) => symbol(m[4]!) === mark);
  if (!sure) {
    // 한 줄뿐이면 번호 뒤를 넉넉히 띄웠을 때만. `200: "ok",` 처럼 열쇠가 숫자인 자료는 번호가 이어지지 않는다.
    if (some.length === 1 && !marked && !/^ {2,}\S/.test(some[0]![4]!)) return undefined;
    if (marked && mark === ":" && (runs === 0 || Number(some[0]![3]) < 10)) return undefined;
  }

  const past = (t: string): string => t.slice(t.indexOf(mark!) + 1);
  const spaced = marked && full.every((m) => /^(?: |$)/.test(past(m[4]!)));
  const strip = (t: string): string => (symbol(t) === mark ? past(t).slice(spaced ? 1 : 0) : t.trimStart());

  // 빈칸으로만 갈랐으면 코드가 시작하는 칸을 잰다. 자릿수가 달라도 칸을 맞춰 적었으면 그 칸에서 자르고, 번호 뒤를 같은 폭으로만
  // 띄웠으면(99 다음 100 에서 한 칸 밀린다) 그 폭만큼만 자른다.
  const end = (m: RegExpExecArray): number => m[1]!.length + m[3]!.length;
  const gaps = new Map<number, number>();
  for (const m of full) gaps.set(m[3]!.length, Math.min(gaps.get(m[3]!.length) ?? Infinity, lead(m[4]!)));
  const step = Math.min(...gaps.values());
  const col = Math.min(...full.map((m) => end(m) + (marked ? 0 : lead(m[4]!))));
  const even = new Set(gaps.values()).size <= 1 || some.some((m) => end(m) >= col);

  const out: Lifted[] = [];
  let plain = 0;
  for (const [i, line] of src.entries()) {
    const m = hits[i];
    if (m) {
      const sign = m[2] === "+" ? "+" : m[2] ? "-" : undefined;
      const text = m[4]!;
      out.push({ n: Number(m[3]), ...(sign ? { sign } : {}), t: !text.trim() ? "" : marked ? strip(text) : text.slice(even ? step : col - end(m)) });
    } else if (!line.trim()) out.push({ t: "" });
    else if (skips(line)) out.push({ t: line.trim() });
    else {
      // 번호 없는 줄은 앞줄에 딸린 것(이어진 줄, 끼워 넣은 설명)이어야 한다.
      const deep = lead(line) >= col;
      if (!deep && !COMMENT.test(line)) return undefined;
      plain += 1;
      out.push({ t: marked && symbol(line) === mark ? strip(line) : line.slice(Math.min(lead(line), col)) });
    }
  }
  return some.length >= plain ? out : undefined;
}

/** 번호 뒤에 적은 부호(`655 + check()`)를 뗀다. 모든 줄에 부호 칸이 있을 때만. */
function signs(rows: readonly Lifted[]): void {
  const own = rows.filter((r) => r.n !== undefined && r.t.trim());
  if (own.some((r) => r.sign) || !own.some((r) => /^[+\-−]/.test(r.t)) || !own.every((r) => /^[+\-− ]/.test(r.t))) return;
  const wide = own.every((r) => /^.(?: |$)/.test(r.t));
  for (const r of own) {
    const c = r.t[0]!;
    r.t = r.t.slice(wide ? 2 : 1);
    if (c !== " ") r.sign = c === "+" ? "+" : "-";
  }
}

// ── 상자 하나 ────────────────────────────────────────────────────────

/** 코드 상자 하나를 읽는다. info 는 울타리 뒤의 언어 표시, body 는 울타리 사이의 줄들. */
export function readCode(info: string, body: readonly string[]): CodeBox {
  const { tag, file } = readInfo(info);
  if (/^(?:diff|patch|udiff)$/i.test(tag)) return readPatch(tag, file, body);
  const loose = LOOSE.has(tag.toLowerCase());
  const prose = /^(?:md|markdown)$/i.test(tag);

  // 파일 이름을 적은 줄마다 토막을 가른다. 한 상자에 여러 파일을 이어 적으면 번호가 파일마다 새로 시작한다.
  const solid = (from: number): number => body.findIndex((l, i) => i >= from && l.trim() !== "");
  const parts: Array<{ file?: CodeFile; at: number; from: number; to: number }> = [{ file, at: -1, from: 0, to: body.length }];
  const first = solid(0);
  for (let i = first; i >= 0; i = solid(i + 1)) {
    const next = solid(i + 1);
    if (next < 0) break;
    const counted = NUMBERED.test(body[next]!);
    // 마크다운의 `# 제목` 은 주석이 아니다. 가운데 줄은 이름만 적었거나 바로 아래가 번호 붙은 줄일 때만 — 설명하는 주석일 수 있다.
    const found = prose && /^\s*#/.test(body[i]!) ? undefined : fileLine(body[i]!, i === first && counted);
    if (!found || (i !== first && !counted && (loose || found.rest))) continue;
    parts.at(-1)!.to = i;
    parts.push({ file: found, at: i, from: i + 1, to: body.length });
  }

  let nums: 0 | 1 = 0;
  const rows: CodeRow[] = [];
  for (const p of parts) {
    if (p.at >= 0) rows.push({ k: "file", t: body[p.at]!, at: p.at, file: p.file });
    const src = body.slice(p.from, p.to);
    const got = loose && !p.file ? undefined : lift(src, p.file !== undefined);
    if (got) {
      nums = 1;
      signs(got);
    }
    for (const [i, line] of src.entries()) {
      const l: Lifted = got?.[i] ?? { t: line };
      const k = l.sign === "+" ? "add" : l.sign ? "del" : skips(l.t) ? "gap" : "ctx";
      rows.push({ k, t: l.t, at: p.from + i, ...(l.n === undefined ? {} : k === "del" ? { o: l.n } : { n: l.n }) });
    }
  }

  // 맨 앞의 파일 이름은 머리로 올린다. 그 뒤의 빈 줄도 함께 뺀다.
  let head: CodeBox["file"] = file;
  const top = rows.findIndex((r) => r.t.trim());
  const own = rows[top]?.file;
  if (own && (!file || file.name === own.name)) {
    head = { ...own, at: rows[top]!.at };
    const from = rows.findIndex((r, i) => i > top && r.t.trim());
    rows.splice(0, from < 0 ? rows.length : from);
  }
  return { tag, ...(head ? { file: head } : {}), rows, nums, patch: false };
}

/** ```diff 상자. `@@ -a,b +c,d @@` 가 있으면 번호를 매기고, 줄만 옮겨 적은 것이면 부호와(적혀 있으면) 번호를 읽는다. */
function readPatch(tag: string, file: CodeFile | undefined, body: readonly string[]): CodeBox {
  const rows: CodeRow[] = [];
  let head: CodeBox["file"] = file;
  let now = file?.path;
  let nums: 0 | 1 | 2 = 0;
  let [o, n, olds, news] = [0, 0, 0, 0];
  const open = (f: CodeFile, at: number): void => {
    if (f.path === now) return;
    if (!head && rows.length === 0) head = { ...f, at };
    else rows.push({ k: "file", t: body[at]!, at, file: f });
    now = f.path;
  };

  for (let at = 0; at < body.length; at += 1) {
    const line = body[at]!;
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/.exec(line);
    if (hunk) {
      [o, n, olds, news] = [Number(hunk[1]), Number(hunk[3]), Number(hunk[2] ?? 1), Number(hunk[4] ?? 1)];
      nums = 2;
      rows.push({ k: "hunk", t: hunk[5]!, at });
      continue;
    }
    // 토막에 줄이 남아 있지 않으면 파일의 머리다. `-- ` 로 시작하는 줄을 빼면 `--- ` 로 보이므로 남은 줄 수로 가른다.
    const inside = olds > 0 || news > 0;
    if (!inside) {
      if (/^(?:diff --git |index [0-9a-f]+\.\.|(?:new|deleted) file mode |(?:old|new) mode |similarity index |rename (?:from|to) )/.test(line)) continue;
      const was = /^--- (?:a\/)?(\S+)/.exec(line);
      const is = was && /^\+\+\+ (?:b\/)?(\S+)/.exec(body[at + 1] ?? "");
      if (is) {
        const f = parseFileRef(is[1] === "/dev/null" ? was[1]! : is[1]!);
        at += 1;
        if (f) open(f, at);
        continue;
      }
      if (line.startsWith("@@")) {
        rows.push({ k: "hunk", t: line.replace(/^@@\s*|\s*@@\s*$/g, ""), at });
        continue;
      }
      const f = fileLine(line);
      if (f) {
        open(f, at);
        continue;
      }
    }
    if (line.startsWith("\\")) continue;
    const c = line[0];
    const k = c === "+" ? "add" : c === "-" || c === "−" ? "del" : skips(line) ? "gap" : "ctx";
    const row: CodeRow = { k, t: k === "add" || k === "del" || c === " " ? line.slice(1) : line, at };
    if (inside && k !== "gap") {
      if (k !== "add") {
        row.o = o++;
        olds -= 1;
      }
      if (k !== "del") {
        row.n = n++;
        news -= 1;
      }
    }
    rows.push(row);
  }

  if (nums === 0) {
    // 손으로 적은 diff 는 부호 뒤에 한 칸을 띄우는 일이 많다. 모든 줄이 그러면 그 칸은 코드의 것이 아니다.
    const own = rows.filter((r) => r.t.trim() && /^[+\-− ]/.test(body[r.at]!) && r.k !== "gap" && r.k !== "hunk" && r.k !== "file");
    if (own.length > 0 && own.every((r) => r.t.startsWith(" "))) for (const r of own) r.t = r.t.slice(1);
    const code = rows.filter((r) => r.k !== "hunk" && r.k !== "file");
    const got = lift(code.map((r) => `${r.k === "del" ? "-" : ""}${r.t}`), true);
    if (got) {
      nums = 1;
      for (const [i, r] of code.entries()) {
        r.t = got[i]!.t;
        if (got[i]!.n !== undefined) r[r.k === "del" ? "o" : "n"] = got[i]!.n;
      }
    }
  }
  return { tag, ...(head ? { file: head } : {}), rows, nums, patch: true };
}
