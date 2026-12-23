import { describe, expect, test } from "bun:test";
import type { DiffFile } from "../shared/diff.ts";
import { type DiffNote, type Row, codeLink, composeDiffPrompt, filesIn, gapsOf, hunkRows, indentOf, locate, markChanges, minified, opensInComment, rowSpan, wordDiff } from "./diff-text.ts";

const file = (over: Partial<DiffFile>): DiffFile => ({ path: "a.kt", status: "modified", add: 0, del: 0, hunks: [], hash: "", sha1: "a".repeat(40), sha256: "b".repeat(64), ...over });
const cut = (t: string, marks: Array<[number, number]> | undefined): string[] => (marks ?? []).map(([a, b]) => t.slice(a, b));

describe("아주 긴 줄", () => {
  test("뺀 글자 수를 줄에 붙이고, 보낼 때도 잘렸다고 적는다", () => {
    const rows = hunkRows({ o: 1, n: 1, head: "", lines: [" a", "+bbb"], long: [[1, 5000]] });
    expect(rows).toEqual([{ k: "ctx", o: 1, n: 1, t: "a" }, { k: "add", n: 2, t: "bbb", more: 5000 }]);
    expect(composeDiffPrompt("머리말", { base: "main" }, [{ path: "a.js", rows: [rows[1]!], body: "뭐야" }], "")).toContain("2 + bbb … (5000 more chars)");
  });

  test("줄마다 아주 긴 파일만 압축한 것으로 본다", () => {
    expect(minified(file({ hunks: [{ o: 1, n: 1, head: "", lines: ["+a", "+b"], long: [[1, 9000]] }] }))).toBe(true);
    expect(minified(file({ hunks: [{ o: 1, n: 1, head: "", lines: [...Array(60).fill("+짧은 줄"), `+${"글".repeat(1000)}`], long: [[60, 400]] }] }))).toBe(false);
    expect(minified(file({}))).toBe(false);
  });
});

describe("줄 안에서 달라진 글자", () => {
  test("고친 짝에서 다른 낱말만 적는다", () => {
    const rows = hunkRows({ o: 10, n: 20, head: "", lines: [" fun a() {", "-  val executor = x", "-  gone()", "+  val scope = x", "+  brandNew(1, 2)", " }"] });
    expect(rows.map((r) => [r.k, r.o, r.n])).toEqual([["ctx", 10, 20], ["del", 11, undefined], ["del", 12, undefined], ["add", undefined, 21], ["add", undefined, 22], ["ctx", 13, 23]]);
    expect(cut(rows[1]!.t, rows[1]!.marks)).toEqual(["executor"]);
    expect(cut(rows[3]!.t, rows[3]!.marks)).toEqual(["scope"]);
    // 닮지 않은 줄은 지우고 새로 쓴 것이라 칠하지 않는다.
    expect(rows[2]!.marks).toBeUndefined();
    expect(rows[4]!.marks).toBeUndefined();
  });

  test("줄 수가 달라도 닮은 줄끼리 짝짓는다", () => {
    const rows = hunkRows({ o: 1, n: 1, head: "", lines: ["-return foo(bar)", "+// 새로 넣은 설명", "+return foo(baz)"] });
    expect(rows[1]!.marks).toBeUndefined();
    expect(cut(rows[2]!.t, rows[2]!.marks)).toEqual(["baz"]);
  });

  test("조사가 같으면 앞의 낱말만, 이어진 낱말은 한 덩어리로", () => {
    const a = "백그라운드 스레드에서 갱신";
    const b = "백그라운드 코루틴에서 갱신";
    const m = wordDiff(a, b);
    expect(cut(a, m.x)).toEqual(["스레드"]);
    expect(cut(b, m.y)).toEqual(["코루틴"]);
    expect(wordDiff("    go()", "        go()")).toEqual({ x: [], y: [[4, 8]] });
    expect(cut("x new two y", wordDiff("x old y", "x new two y").y)).toEqual(["new two"]);
  });

  test("지연 markChanges 옵션은 marks 를 미루고, 뒤이어 실행하면 기본 결과와 동일하다", () => {
    const hunk = {
      o: 1,
      n: 1,
      head: "",
      lines: [
        " fun demo() {",
        "-  val a = foo(x, x, y)",
        "-  val b = bar(1, 2, 3)",
        "-  unrelatedOld()",
        "+  val a = foo(x, z, y)",
        "+  // 중간 주석",
        "+  val b = bar(1, 2, 4)",
        " }",
      ],
    };
    const eager = hunkRows(hunk);
    const lazy = hunkRows(hunk, { mark: false });
    expect(lazy.every((r) => r.marks === undefined)).toBe(true);
    markChanges(lazy);
    expect(lazy).toEqual(eager);
    expect(cut(lazy[1]!.t, lazy[1]!.marks)).toEqual(["x"]);
    expect(cut(lazy[4]!.t, lazy[4]!.marks)).toEqual(["z"]);
    expect(cut(lazy[2]!.t, lazy[2]!.marks)).toEqual(["3"]);
    expect(cut(lazy[6]!.t, lazy[6]!.marks)).toEqual(["4"]);
    expect(lazy[3]!.marks).toBeUndefined();
    expect(lazy[5]!.marks).toBeUndefined();
  });

  test("중복 토큰 빈도와 들여쓰기 차이·대규모 덩어리 경계에서도 짝맞춤이 정확하다", () => {
    const dup = hunkRows({
      o: 1,
      n: 1,
      head: "",
      lines: ["-foo foo bar baz", "-foo bar bar baz", "+  foo foo bar qux", "+  foo bar bar qux"],
    });
    expect(cut(dup[0]!.t, dup[0]!.marks)).toEqual(["baz"]);
    expect(cut(dup[1]!.t, dup[1]!.marks)).toEqual(["baz"]);
    expect(cut(dup[2]!.t, dup[2]!.marks)).toEqual(["  ", "qux"]);
    expect(cut(dup[3]!.t, dup[3]!.marks)).toEqual(["  ", "qux"]);

    // 51 x 51 = 2601 > 2500 경계에서는 짝을 찾지 않고 건너뛴다.
    const big = hunkRows({
      o: 1,
      n: 1,
      head: "",
      lines: [...Array.from({ length: 51 }, (_, i) => `-const v${i} = oldValue`), ...Array.from({ length: 51 }, (_, i) => `+const v${i} = newValue`)],
    });
    expect(big.every((r) => r.marks === undefined)).toBe(true);
  });
});

describe("접힌 줄", () => {
  test("토막 사이와 끝, 옛 번호와의 차이", () => {
    const f = file({ hunks: [
      { o: 5, n: 5, head: "class A", lines: [" a", "+b", "+c", " d", " e", " f"] },
      { o: 20, n: 22, head: "fun z", lines: [" p", "-q", " r"] },
    ] });
    expect(gapsOf(f)).toEqual([{ from: 1, to: 4, shift: 0, head: "class A" }, { from: 11, to: 21, shift: -2, head: "fun z" }, undefined]);
    expect(gapsOf(file({ hunks: [{ o: 1, n: 1, head: "", lines: ["-x", " a", " b", " c"] }] }))).toEqual([undefined, { from: 4, shift: 1, head: "" }]);
    expect(gapsOf(file({ status: "added", hunks: [{ o: 0, n: 1, head: "", lines: ["+x"] }] }))).toEqual([]);
  });
});

test("주석 한가운데서 시작한 토막을 알아본다", () => {
  const rows = (...t: string[]): Row[] => t.map((x) => ({ k: "ctx", t: x }));
  expect(opensInComment(rows(" * 설명", " */", "fun a()"))).toBe(true);
  expect(opensInComment(rows("/** 한 줄 */", "fun a()"))).toBe(false);
  expect(opensInComment(rows("fun a()"))).toBe(false);
});

test("들여쓰기 폭", () => {
  expect(indentOf("    x")).toBe(4);
  expect(indentOf("\t\tx")).toBe(8);
  expect(indentOf(" ".repeat(60))).toBe(24);
});

describe("댓글", () => {
  const rows = hunkRows({ o: 1, n: 1, head: "", lines: [" }", "-old", "+new", " }", " tail"] });
  const note = (from: number, to: number, body = "왜?"): DiffNote => ({ path: "src/a.kt", rows: rows.slice(from, to + 1), body });

  test("줄이 밀려도 다시 찾고, 같은 글이 여럿이면 가까운 것, 없으면 놓친다", () => {
    expect(locate(note(1, 2), rows)).toEqual([1, 2]);
    expect(locate(note(3, 3), rows)).toEqual([3, 3]);
    expect(locate(note(1, 2), [{ k: "add", n: 1, t: "위에 끼움" }, ...rows])).toEqual([2, 3]);
    expect(locate(note(2, 2), rows.filter((r) => r.t !== "new"))).toBeUndefined();
    // 래퍼 배열을 임시 변환 없이 직접 스캔해도 동일하다.
    const wrapped = rows.map((r, i) => ({ r, i }));
    expect(locate(note(1, 2), wrapped, (l) => l.r)).toEqual([1, 2]);
    expect(locate(note(3, 3), wrapped, (l) => l.r)).toEqual([3, 3]);
  });

  test("보낼 글: 경로와 줄, 부호 붙은 인용, 뺀 줄은 옛 번호라고 적는다", () => {
    expect(rowSpan(rows.slice(0, 4))).toBe("1–3");
    expect(rowSpan([rows[1]!])).toBe("−2");
    const text = composeDiffPrompt("머리말", { branch: "fix/x", base: "origin/main", mr: "!12" }, [note(1, 2), note(1, 1, "살려 줘")], "테스트도");
    expect(text).toBe(
      [
        "머리말",
        "Comments on the diff of branch fix/x against origin/main (!12). Each quotes the diff lines as I saw them: line number, + added / - deleted, text.",
        "src/a.kt:2\n```\n2 - old\n2 + new\n```\n왜?",
        "src/a.kt:2 (deleted lines, old numbering)\n```\n2 - old\n```\n살려 줘",
        "Also:\n\n테스트도",
      ].join("\n\n"),
    );
    const away = composeDiffPrompt("머리말", { branch: "fix/x", base: "origin/main", away: { here: "task", at: 0 } }, [note(2, 2)], "");
    expect(away).toContain("Comments on the diff of branch fix/x against origin/main. This is not what is checked out: the folder is on branch task, so read and edit these lines on branch fix/x. Each");
    // 리뷰 중인 MR 은 폴더에 꺼내 두지 않은 커밋이다. 어디서 읽을지 적고, 브랜치를 옮기지 말라고 한다.
    const review = { forge: "gitlab", id: 12, shown: true, at: "270a9a46c", here: "main" } as const;
    expect(composeDiffPrompt("머리말", { branch: "fix/x", base: "origin/main", mr: "MR !12", review }, [note(2, 2)], "")).toContain(
      "Comments on the diff of branch fix/x against origin/main (MR !12). This is not what is checked out (the folder is on branch main): read these files from commit 270a9a46c, for example with git show 270a9a46c:<path>, and leave the folder's branch alone. Each",
    );
    const landed = { at: 0, from: "aaaaaaaaa", to: "bbbbbbbbb" };
    expect(composeDiffPrompt("머리말", { branch: "main", base: "origin/main", landed: { how: "push", ...landed } }, [note(2, 2)], "")).toContain("Comments on changes already pushed to origin/main, git range aaaaaaaaa..bbbbbbbbb. Each");
    expect(composeDiffPrompt("머리말", { branch: "fix/x", base: "origin/main", mr: "MR !12", landed: { how: "merge", ...landed } }, [note(2, 2)], "")).toContain("already merged from branch fix/x into origin/main (MR !12), git range");
    // MR 설명에 단 것은 원문 줄을 부호 없이 인용하고, MR 에 답을 달지 말라고 적는다. 코드에 단 것과 섞이면 따로 묶는다.
    const said: DiffNote = { path: "", mr: "MR !12", rows: [{ k: "ctx", n: 5, t: "- 첫째" }, { k: "ctx", n: 6, t: "  이어서" }], body: "근거는?" };
    const mr = { branch: "fix/x", base: "origin/main", mr: "MR !12" };
    const only = composeDiffPrompt("머리말", mr, [said], "");
    expect(only).toBe(
      [
        "머리말",
        "Comments on the description of MR !12 (branch fix/x into origin/main). They exist only here, not on the MR: answer here and post nothing there. Each quotes the Markdown source as I saw it: line number, text.",
        "MR !12 description:5–6\n```\n5 - 첫째\n6   이어서\n```\n근거는?",
      ].join("\n\n"),
    );
    const both = composeDiffPrompt("머리말", mr, [said, note(2, 2)], "");
    expect(both.startsWith(only)).toBe(true);
    expect(both.slice(only.length)).toStartWith("\n\nComments on the diff of branch fix/x against origin/main (MR !12). Each quotes the diff lines");
    expect(composeDiffPrompt("머리말", { ...mr, away: { here: "task", at: 0 } }, [said], "")).toContain("the folder is on branch task, so read and edit the code on branch fix/x. They exist only here");
    expect(composeDiffPrompt("머리말", { base: "main" }, [], "설명해 줘")).toBe("머리말\n\n설명해 줘");
    expect(composeDiffPrompt("머리말", { base: "main" }, [note(2, 2)], "/simplify 해 줘").startsWith("/simplify")).toBe(true);
  });
});

describe("설명 속 코드 링크", () => {
  const files = [file({ path: "x/Pool.kt", sha1: "c7f28f2e33558b055329e162b7567dffc75dc21d" }), file({ path: "Pool.kt", sha1: "1".repeat(40) })];
  test("GitLab·GitHub·파일 보기 주소", () => {
    expect(codeLink("https://g.example:443/a/b/-/merge_requests/1/diffs#c7f28f2e33558b055329e162b7567dffc75dc21d_56_64", files)).toEqual({ file: 0, o: 56, n: 64 });
    expect(codeLink(`https://github.com/a/b/pull/1/files#diff-${"b".repeat(64)}R9`, files)).toEqual({ file: 0, n: 9 });
    expect(codeLink("https://g.example/a/b/-/blob/feat/y/x/Pool.kt#L12", files)).toEqual({ file: 0, n: 12 });
    expect(codeLink("https://g.example/a/b/-/issues/3", files)).toBeUndefined();
    expect(codeLink("그냥 글", files)).toBeUndefined();
  });

  test("이름만 적은 파일은 이 변경에 하나뿐일 때만 잇는다", () => {
    const changed = [file({ path: "src/farm/Harvest.kt" }), file({ path: "web/index.ts" }), file({ path: "server/index.ts" })];
    const text = "`Harvest.kt:12` 와 `farm/Harvest.kt`, `src/.../Harvest.kt` 를 고쳤다. `index.ts` 와 `Other.kt` 는 그대로다.\n\n```ts\n// web/index.ts\nrun()\n```";
    expect([...filesIn(text, changed)].map(([said, at]) => [said, at.diff])).toEqual([
      ["Harvest.kt", "src/farm/Harvest.kt"],
      ["farm/Harvest.kt", "src/farm/Harvest.kt"],
      ["src/.../Harvest.kt", "src/farm/Harvest.kt"],
      ["web/index.ts", "web/index.ts"],
    ]);
  });
});
