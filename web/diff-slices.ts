// 에이전트가 나눈 덩어리(shared/slices.ts)를 이 변경의 줄에 맞춘다 — 화면(diff.ts)이 덩어리 하나만 보일 때 쓴다.
//
// 답에 적힌 자리는 거칠다. 줄 범위까지 적은 것도, 첫 줄이나 파일 이름만 적은 것도 있다. 그래서 첫 줄만 적었으면 그 파일의 다음 덩어리
// 앞까지로 보고, 이름만 적었거나 적힌 줄에 바뀐 것이 없으면 파일을 통째로 보인다. 어느 덩어리에도 들지 않은 변경은 "나머지"로 모은다 —
// 덩어리만 따라 읽다가 빠뜨린 코드가 있으면 안 된다.
import type { DiffFile } from "../shared/diff.ts";
import { pathIn } from "../shared/reply-files.ts";
import type { Slice } from "../shared/slices.ts";
import type { Gap, Row } from "./diff-text.ts";

/** [처음, 끝]. 파일의 토막을 모두 이어 센 줄의 차례(0부터, 끝 포함). */
export type Span = [number, number];

export interface Cut {
  /** 덩어리의 번호. 나머지는 0. */
  n: number;
  name?: string;
  what: string;
  /** 파일(차례)마다 이 덩어리에 드는 줄들. 비어 있으면 코드의 자리를 알 수 없는 덩어리다. */
  at: Map<number, Span[]>;
  add: number;
  del: number;
  /** 이 덩어리의 코드가 그대로인지 아는 지문. */
  sign: string;
}

export interface CutFile {
  path: string;
  status: DiffFile["status"];
  rows: readonly Row[];
}

/** 줄마다의 새 파일 번호. 뺀 줄은 그 자리에 온 새 줄의 번호로 친다. 지운 파일은 옛 번호뿐이다. */
function numbers({ rows, status }: CutFile): number[] {
  if (status === "deleted") return rows.map((r) => r.o ?? 0);
  const out = new Array<number>(rows.length);
  let next = (rows.findLast((r) => r.n !== undefined)?.n ?? 0) + 1;
  for (let i = rows.length - 1; i >= 0; i -= 1) out[i] = next = rows[i]!.n ?? next;
  return out;
}

const changed = (r: Row): boolean => r.k !== "ctx";

/** 겹치거나 맞닿은 것을 하나로 잇는다. */
function merged(spans: Span[]): Span[] {
  const out: Span[] = [];
  for (const [a, b] of spans.sort((x, y) => x[0] - y[0])) {
    const last = out.at(-1);
    if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

export const inSpans = (spans: readonly Span[], i: number): boolean => spans.some(([a, b]) => i >= a && i <= b);

function cutOf(head: Pick<Cut, "n" | "name" | "what">, at: Map<number, Span[]>, files: readonly CutFile[]): Cut {
  let add = 0;
  let del = 0;
  let sum = 0;
  for (const [f, spans] of at) {
    const { path, rows } = files[f]!;
    let text = path;
    for (const [a, b] of spans)
      for (const r of rows.slice(a, b + 1)) {
        if (r.k === "add") add += 1;
        else if (r.k === "del") del += 1;
        if (changed(r)) text += `\n${r.k}${r.t}`;
      }
    for (let i = 0; i < text.length; i += 1) sum = (Math.imul(sum, 31) + text.charCodeAt(i)) | 0;
  }
  return { ...head, at, add, del, sign: (sum >>> 0).toString(36) };
}

/**
 * 덩어리들을 이 변경의 줄에 맞춘다. 덩어리에 들지 않은 변경이 있으면 마지막에 나머지(n: 0)를 붙인다. 하나도 못 맞추면 빈 배열이다 —
 * 이 변경을 나눈 것이 아니다.
 */
export function placeSlices(items: readonly Slice[], files: readonly CutFile[]): Cut[] {
  const paths = files.map((f) => f.path);
  const lines = files.map(numbers);
  const refs = items.map((s) => s.refs.flatMap(({ path, from, to }) => {
    const said = pathIn(path, paths, []);
    return said === undefined ? [] : [{ f: paths.indexOf(said), from, to }];
  }));
  const starts = new Map<number, number[]>();
  for (const { f, from } of refs.flat()) if (from !== undefined) starts.set(f, [...(starts.get(f) ?? []), from]);

  const cuts = items.map((s, i) => {
    const at = new Map<number, Span[]>();
    for (const f of new Set(refs[i]!.map((r) => r.f))) {
      const { rows } = files[f]!;
      const nums = lines[f]!;
      const spans: Span[] = [];
      for (const { from, to } of refs[i]!.filter((r) => r.f === f)) {
        if (from === undefined) continue;
        const end = to ?? Math.min(...starts.get(f)!.filter((n) => n > from)) - 1;
        const a = nums.findIndex((n) => n >= from);
        const b = nums.findLastIndex((n) => n <= end);
        if (a >= 0 && b >= a && rows.slice(a, b + 1).some(changed)) spans.push([a, b]);
      }
      at.set(f, spans.length > 0 ? merged(spans) : rows.length > 0 ? [[0, rows.length - 1]] : []);
    }
    return cutOf({ n: i + 1, ...(s.name ? { name: s.name } : {}), what: s.what }, at, files);
  });
  if (cuts.every((c) => c.at.size === 0)) return [];

  const left = new Map<number, Span[]>();
  for (const [f, { rows }] of files.entries()) {
    const taken = cuts.flatMap((c) => c.at.get(f) ?? []);
    if (rows.length === 0) {
      if (!cuts.some((c) => c.at.has(f))) left.set(f, []);
      continue;
    }
    const spans: Span[] = [];
    let open: Span | undefined;
    for (const [i, r] of rows.entries()) {
      if (inSpans(taken, i)) open = undefined;
      else if (!changed(r)) continue;
      else if (open) open[1] = i;
      else spans.push((open = [i, i]));
    }
    if (spans.length > 0) left.set(f, spans);
  }
  return left.size > 0 ? [...cuts, cutOf({ n: 0, what: "" }, left, files)] : cuts;
}

/** 덩어리 밖의 변경이라 접어 둔 자리. 접힌 문맥(Gap)과 달리 바뀐 줄이 들어 있어, 펴면 든 것을 그대로 되돌려 놓는다. */
export interface Rest<L> {
  rest: Array<L[] | Gap>;
  /** 든 것 가운데 바뀐 줄 수. */
  n: number;
}

export type Part<L> = L[] | Gap | Rest<L>;

export const isGap = <L>(p: Part<L>): p is Gap => "head" in p;
export const isRest = <L>(p: Part<L>): p is Rest<L> => "rest" in p;

/** 덩어리의 위아래로 함께 보이는 줄 수. */
const NEAR = 3;

/** 파일의 토막들에서 덩어리에 드는 줄과 그 둘레만 남긴다. out 은 덩어리 밖의 바뀐 줄들 — 둘레로 보일 때 흐리게 그린다. */
export function cutParts<L extends { r: Row }>(base: ReadonlyArray<L[] | Gap>, spans: readonly Span[]): { parts: Array<Part<L>>; out: Set<L> } {
  const parts: Array<Part<L>> = [];
  const out = new Set<L>();
  /** 아직 보일지 접을지 모르는, 덩어리 둘레 밖의 것들. */
  let far: Array<L[] | Gap> = [];
  const flush = (): void => {
    const n = far.reduce((s, p) => s + (isGap(p) ? 0 : p.filter((l) => changed(l.r)).length), 0);
    // 바뀐 줄이 없으면 접어도 줄어드는 것이 없다.
    if (n > 0) parts.push({ rest: far, n });
    else parts.push(...far);
    far = [];
  };
  let i = 0;
  for (const part of base) {
    if (isGap(part)) {
      far.push(part);
      continue;
    }
    // 둘레는 같은 토막 안에서만 센다 — 이어 센 차례로는 옆이라도 다음 토막은 떨어진 코드다.
    const here = spans.filter(([a, b]) => a < i + part.length && b >= i);
    const near = part.map((_, k) => here.some(([a, b]) => i + k >= a - NEAR && i + k <= b + NEAR));
    for (let k = 0; k < part.length; ) {
      let e = k;
      while (e < part.length && near[e] === near[k]) e += 1;
      const run = part.slice(k, e);
      if (near[k]) {
        flush();
        parts.push(run);
      } else far.push(run);
      for (let j = k; j < e; j += 1) if (changed(part[j]!.r) && !inSpans(spans, i + j)) out.add(part[j]!);
      k = e;
    }
    i += part.length;
  }
  flush();
  return { parts, out };
}
