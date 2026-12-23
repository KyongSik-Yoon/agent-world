import { describe, expect, test } from "bun:test";

import type { Slice, SliceRef } from "../shared/slices.ts";
import { type CutFile, type Part, cutParts, isGap, isRest, placeSlices } from "./diff-slices.ts";
import { type Gap, type Row, hunkRows } from "./diff-text.ts";

const slice = (...refs: SliceRef[]): Slice => ({ what: refs.map((r) => r.path).join(), refs });
/** 새로 만든 파일: 1..n 줄이 모두 더한 줄이다. */
const fresh = (path: string, n: number): CutFile => ({ path, status: "added", rows: hunkRows({ o: 0, n: 1, head: "", lines: Array.from({ length: n }, (_, i) => `+${path} ${i + 1}`) }) });
const spans = (items: Slice[], files: CutFile[]): object[] => placeSlices(items, files).map((c) => [c.n, Object.fromEntries([...c.at].map(([f, s]) => [files[f]!.path, s])), c.add, c.del]);

describe("placeSlices", () => {
  test("줄 범위는 그 줄들로, 첫 줄만 적었으면 다음 덩어리 앞까지로, 남은 것은 나머지로", () => {
    const files = [fresh("src/water.ts", 50), fresh("src/feed.ts", 9)];
    expect(spans([slice({ path: "water.ts", from: 11, to: 20 }), slice({ path: "water.ts", from: 41 }), slice({ path: "src/water.ts", from: 25 })], files)).toEqual([
      [1, { "src/water.ts": [[10, 19]] }, 10, 0],
      [2, { "src/water.ts": [[40, 49]] }, 10, 0],
      [3, { "src/water.ts": [[24, 39]] }, 16, 0],
      [0, { "src/water.ts": [[0, 9], [20, 23]], "src/feed.ts": [[0, 8]] }, 23, 0],
    ]);
  });

  test("이름만 적었거나 적힌 줄에 바뀐 것이 없으면 파일을 통째로, 줄도 적었으면 그 줄만", () => {
    const files = [fresh("a.ts", 5), fresh("b.ts", 5), fresh("c.ts", 5)];
    expect(spans([slice({ path: "a.ts" }), slice({ path: "b.ts", from: 400, to: 410 }), slice({ path: "c.ts" }, { path: "c.ts", from: 2, to: 3 }, { path: "c.ts", from: 3, to: 5 }, { path: "c.ts", from: 1, to: 1 })], files)).toEqual([
      [1, { "a.ts": [[0, 4]] }, 5, 0],
      [2, { "b.ts": [[0, 4]] }, 5, 0],
      [3, { "c.ts": [[0, 4]] }, 5, 0],
    ]);
  });

  test("뺀 줄은 그 자리에 온 새 줄을 따르고, 지운 파일은 옛 번호로 센다", () => {
    const rows = hunkRows({ o: 10, n: 10, head: "", lines: [" 가", "-나", "+나나", " 다", "-라", "-마", " 바"] });
    const gone: CutFile = { path: "old.ts", status: "deleted", rows: hunkRows({ o: 1, n: 0, head: "", lines: ["-1", "-2", "-3"] }) };
    expect(spans([slice({ path: "a.ts", from: 11, to: 11 }), slice({ path: "a.ts", from: 13, to: 13 }), slice({ path: "old.ts", from: 2, to: 3 })], [{ path: "a.ts", status: "modified", rows }, gone])).toEqual([
      [1, { "a.ts": [[1, 2]] }, 1, 1],
      [2, { "a.ts": [[4, 6]] }, 0, 2],
      [3, { "old.ts": [[1, 2]] }, 0, 2],
      [0, { "old.ts": [[0, 0]] }, 0, 1],
    ]);
    // 파일 끝에서 뺀 줄에는 뒤따르는 새 줄이 없다.
    const tail = hunkRows({ o: 1, n: 1, head: "", lines: [" 가", "-나"] });
    expect(spans([slice({ path: "a.ts", from: 2 })], [{ path: "a.ts", status: "modified", rows: tail }])).toEqual([[1, { "a.ts": [[1, 1]] }, 0, 1]]);
  });

  test("자리를 모르는 덩어리도 번호를 지키고, 보일 줄이 없는 파일도 빠뜨리지 않는다", () => {
    const files: CutFile[] = [fresh("a.ts", 2), { path: "logo.png", status: "modified", rows: [] }, { path: "b.png", status: "renamed", rows: [] }];
    expect(spans([slice({ path: "없는.ts" }), slice({ path: "a.ts" }, { path: "logo.png" })], files)).toEqual([
      [1, {}, 0, 0],
      [2, { "a.ts": [[0, 1]], "logo.png": [] }, 2, 0],
      [0, { "b.png": [] }, 0, 0],
    ]);
    // 하나도 맞지 않으면 이 변경을 나눈 것이 아니다.
    expect(placeSlices([slice({ path: "없는.ts" }), slice()], files)).toEqual([]);
    // 같은 이름이 둘이면 어느 것인지 모른다.
    expect(placeSlices([slice({ path: "a.ts" })], [fresh("x/a.ts", 1), fresh("y/a.ts", 1)])).toEqual([]);
  });

  test("지문은 그 덩어리의 코드가 바뀔 때만 바뀐다", () => {
    const items = [slice({ path: "a.ts", from: 1, to: 2 }), slice({ path: "a.ts", from: 3, to: 4 })];
    const signs = (rows: Row[]): string[] => placeSlices(items, [{ path: "a.ts", status: "added", rows }]).map((c) => c.sign);
    const base = fresh("a.ts", 4).rows;
    const [one, two] = signs([...base]);
    expect(signs(base.map((r, i) => (i === 3 ? { ...r, t: "고침" } : r)))).toEqual([one!, expect.not.stringMatching(`^${two}$`)]);
  });
});

describe("cutParts", () => {
  interface L {
    r: Row;
  }
  const lines = (o: number, n: number, ...ls: string[]): L[] => hunkRows({ o, n, head: "", lines: ls }).map((r) => ({ r }));
  const show = (parts: Array<Part<L>>): unknown[] => parts.map((p) => (isRest(p) ? { n: p.n, rest: show(p.rest) } : isGap(p) ? `${p.from}…${p.to ?? ""}` : p.map((l) => `${l.r.k === "add" ? "+" : l.r.k === "del" ? "-" : " "}${l.r.t}`).join("")));
  const gap = (from: number, to?: number): Gap => ({ from, ...(to === undefined ? {} : { to }), shift: 0, head: "" });

  test("덩어리와 그 둘레 세 줄만 두고, 바뀐 줄이 든 나머지는 하나로 접는다", () => {
    const one = lines(5, 5, "+a", "+b", "+c", "+d", "+e", "+f", "+g", "+h", "+i");
    const two = lines(40, 49, " p", "+q", " r");
    const base = [gap(1, 4), one, gap(14, 48), two, gap(52)];
    const { parts, out } = cutParts(base, [[4, 4]]);
    expect(show(parts)).toEqual([{ n: 1, rest: ["1…4", "+a"] }, "+b+c+d+e+f+g+h", { n: 2, rest: ["+i", "14…48", " p+q r", "52…"] }]);
    expect([...out].map((l) => l.r.t).join("")).toBe("abcdfghiq");
    // 펴면 처음 것이 그대로 돌아온다(줄 개체까지).
    const back = parts.flatMap((p) => (isRest(p) ? p.rest : [p])).flatMap((p) => (isGap(p) ? [] : (p as L[])));
    expect(back.every((l, i) => l === [...one, ...two][i])).toBe(true);
  });

  test("바뀐 줄이 없는 둘레는 접지 않고, 다음 토막은 둘레로 치지 않는다", () => {
    const one = lines(1, 1, " a", " b", " c", " d", " e", "+f");
    const two = lines(20, 21, "+x", " y");
    const { parts, out } = cutParts([one, gap(7, 20), two], [[5, 5]]);
    expect(show(parts)).toEqual([" a b", " c d e+f", { n: 1, rest: ["7…20", "+x y"] }]);
    expect(out.size).toBe(1);
    // 파일을 통째로 고르면 처음 토막 그대로다.
    const all = cutParts([one, gap(7, 20), two], [[0, 7]]);
    expect(show(all.parts)).toEqual([" a b c d e+f", "7…20", "+x y"]);
    expect(all.out.size).toBe(0);
  });
});
