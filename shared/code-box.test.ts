import { describe, expect, test } from "bun:test";
import { type CodeBox, type CodeRow, codeBoxes, codeSpot, codeToCopy, readCode } from "./code-box.ts";

/** 상자 하나를 읽어 줄마다 `부호번호|글` 로 적는다. */
const mark = { ctx: "", add: "+", del: "-", gap: "~", hunk: "@", file: "#" };
const line = (r: CodeRow): string => `${mark[r.k]}${r.n ?? r.o ?? ""}|${r.t}`;
const read = (info: string, ...body: string[]): CodeBox => readCode(info, body);
const rows = (info: string, ...body: string[]): string[] => read(info, ...body).rows.map(line);

describe("코드 상자의 줄 번호", () => {
  test("파일 이름은 머리로 올리고, 줄 앞의 번호를 떼고, 건너뛴 자리를 알아본다", () => {
    const box = read(
      "kotlin",
      "// HarvestCommand.kt",
      "620  if (crew.water && dry) {",
      '622      gate.call(... "close" ...)          // ① 잠그기',
      "     ...",
      "634  barn.sweep()",
      "655      check.links(field)",
      "     // …",
      '669  problem?.let { throw Broken("...") }',
    );
    expect(box.file).toMatchObject({ path: "HarvestCommand.kt", at: 0 });
    expect(box.nums).toBe(1);
    expect(box.rows.map(line)).toEqual([
      "620|if (crew.water && dry) {",
      '622|    gate.call(... "close" ...)          // ① 잠그기',
      "~|...",
      "634|barn.sweep()",
      "655|    check.links(field)",
      "~|// …",
      '669|problem?.let { throw Broken("...") }',
    ]);
    // 번호를 떼도 원문의 몇째 줄이었는지는 남는다 — 댓글이 그 줄을 찾는다.
    expect(box.rows.map((r) => r.at)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  test("자릿수가 바뀌어도 들여쓰기를 지킨다", () => {
    const want = ["99|a", "100|  b", "101|c"];
    expect(rows("ts", " 99  a", "100    b", "101  c")).toEqual(want);
    expect(rows("ts", "99   a", "100    b", "101  c")).toEqual(want);
    expect(rows("ts", "99  a", "100    b", "101  c")).toEqual(want);
    expect(rows("ts", "99 a", "100   b", "101 c")).toEqual(want);
  });

  test("번호와 코드를 기호로 갈라 적은 것도 읽는다", () => {
    expect(rows("java", "620: class A {", "621:   int x;", "622: }")).toEqual(["620|class A {", "621|  int x;", "622|}"]);
    expect(rows("java", "620 | class A {", "621 |   int x;", "622 |", "623 | }")).toEqual(["620|class A {", "621|  int x;", "622|", "623|}"]);
    expect(rows("java", "   620→class A {", "   621→  int x;")).toEqual(["620|class A {", "621|  int x;"]);
  });

  test("번호 앞이나 뒤에 적은 부호로 더한 줄과 뺀 줄을 가른다", () => {
    expect(rows("kotlin", "654   try {", "655 +     check()", "656   }")).toEqual(["654|try {", "+655|    check()", "656|}"]);
    expect(rows("kotlin", "  654  try {", "- 640      check()", "+ 655      check(field)", "  656  }")).toEqual(["654|try {", "-640|    check()", "+655|    check(field)", "656|}"]);
  });

  test("숫자로 시작하는 자료는 줄 번호로 보지 않는다", () => {
    const same = (info: string, ...body: string[]): void => {
      const box = read(info, ...body);
      expect(box.nums).toBe(0);
      expect(box.rows.map((r) => r.t)).toEqual(body);
    };
    same("js", '200: "ok",', '404: "no",');
    same("js", "const c = {", '  200: "ok",', '  404: "no",', "};");
    same("sql", "SELECT", "  1 AS a,", "  2 AS b");
    same("bash", "  71 web/a.ts", "  96 web/b.ts");
    same("", "1  설치", "2  실행");
    same("kotlin", "1 + 2");
    same("ts", "3  a", "2  b", "1  c");
  });

  test("펼침 연산자는 건너뛴 자리가 아니다", () => {
    expect(rows("js", "const a = {", "  ...props,", "  ...", "};")).toEqual(["|const a = {", "|  ...props,", "~|  ...", "|};"]);
  });
});

describe("코드 상자의 파일 이름", () => {
  test("언어 표시에 적은 것과 첫 줄 주석에 적은 것을 읽는다", () => {
    const file = (info: string, ...body: string[]): unknown => {
      const { tag, file: f } = read(info, ...body);
      return [tag, f?.path, f?.line];
    };
    expect(file("kotlin:a/A.kt", "x")).toEqual(["kotlin", "a/A.kt", undefined]);
    expect(file('ts title="a.ts"', "x")).toEqual(["ts", "a.ts", undefined]);
    expect(file("12:14:src/a.ts", "x")).toEqual(["", "src/a.ts", 12]);
    expect(file("src/a.ts", "x")).toEqual(["", "src/a.ts", undefined]);
    expect(file("ts{1,2}", "x")).toEqual(["ts", undefined, undefined]);
    expect(file("yaml", "# deploy/values.yaml — 기본값", "a: 1")).toEqual(["yaml", "deploy/values.yaml", undefined]);
    expect(file("ts", "// src/a.ts:42-58", "x")).toEqual(["ts", "src/a.ts", 42]);
  });

  test("파일 이름이 든 설명이나 마크다운 제목은 파일 이름이 아니다", () => {
    expect(read("yaml", "# config.json 을 읽는다", "a: 1").file).toBeUndefined();
    expect(read("markdown", "# README.md", "글").file).toBeUndefined();
    expect(read("", "src", " -- a.ts", " -- b.ts").rows.length).toBe(3);
  });

  test("한 상자에 이어 적은 두 파일은 저마다 번호를 매긴다", () => {
    const box = read("kotlin", "// a/A.kt — 부르는 쪽", "620  x()", "", "// B.kt", "284  fun x() {", "285  }");
    expect(box.file).toMatchObject({ path: "a/A.kt", rest: "— 부르는 쪽" });
    expect(box.rows.map(line)).toEqual(["620|x()", "|", "#|// B.kt", "284|fun x() {", "285|}"]);
  });
});

describe("diff 상자", () => {
  test("@@ 의 번호를 매기고, 빼면 `--- ` 로 보이는 줄을 머리로 잘못 읽지 않는다", () => {
    const box = read("diff", "diff --git a/x/A.kt b/x/A.kt", "index 123..456 100644", "--- a/x/A.kt", "+++ b/x/A.kt", "@@ -10,3 +10,4 @@ fun z() {", " a", "--- b", "+c", "+d", " e", "\\ No newline at end of file");
    expect(box.file).toMatchObject({ path: "x/A.kt" });
    expect([box.nums, box.patch]).toEqual([2, true]);
    expect(box.rows.map(line)).toEqual(["@|fun z() {", "10|a", "-11|-- b", "+11|c", "+12|d", "13|e"]);
  });

  test("손으로 적은 diff 는 부호 뒤의 한 칸을 코드로 보지 않는다", () => {
    expect(rows("diff", "- const a = 1;", "+ const a = 2;", "  foo();")).toEqual(["-|const a = 1;", "+|const a = 2;", "|foo();"]);
    expect(rows("diff", "fun a() {", "-  old", "+  new", "}")).toEqual(["|fun a() {", "-| old", "+| new", "|}"]);
    expect(rows("diff", "// A.kt", "  654  try {", "- 640  check()", "+ 655      check()")).toEqual(["654|try {", "-640|check()", "+655|    check()"]);
  });
});

describe("글 속의 코드 상자", () => {
  const text = ["앞 글", "", "```kotlin", "// a/A.kt", "620  x()", "", "// B.kt", "284  fun x() {", "285  }", "```", "", "1. 항목", "   ```ts", "   const a = 1;", "     b();", "   ```", "2. 다음", "```", "닫지 않은 상자"].join("\n");

  test("울타리의 줄을 세고, 목록 속 상자의 들여쓰기를 걷고, 닫히지 않은 것도 읽는다", () => {
    expect(codeBoxes(text).map(({ line: at, box }) => [at, box.rows.length])).toEqual([[3, 5], [13, 2], [18, 1]]);
    expect(codeBoxes(text)[1]!.box.rows.map((r) => r.t)).toEqual(["const a = 1;", "  b();"]);
  });

  test("글의 줄이 어느 파일의 몇째 줄을 옮긴 것인지 찾는다", () => {
    expect(codeSpot(text, { from: 5, to: 5 })).toBe("a/A.kt:620");
    expect(codeSpot(text, { from: 8, to: 9 })).toBe("B.kt:284–285");
    expect(codeSpot(text, { from: 1, to: 1 })).toBeUndefined();
    expect(codeSpot(text, { from: 14, to: 14 })).toBeUndefined();
    const diff = "```diff\n--- a/v.yaml\n+++ b/v.yaml\n@@ -1,3 +1,3 @@\n a\n-b\n-c\n+B\n+C\n```";
    expect(codeSpot(diff, { from: 6, to: 7 })).toBe("v.yaml:2–3");
    expect(codeSpot(diff, { from: 6, to: 9 })).toBe("v.yaml:2–3");
  });
});

describe("복사할 글", () => {
  const copy = (info: string, ...body: string[]): string => codeToCopy(read(info, ...body), body);

  test("번호와 파일 이름은 빼고, 부호가 있으면 남긴다", () => {
    expect(copy("kotlin", "// A.kt", "620  x {", "621    y", "622  }")).toBe("x {\n  y\n}");
    expect(copy("kotlin", "654   try {", "655 +     check()", "656   }")).toBe(" try {\n+    check()\n }");
    expect(copy("ts", "// src/a.ts", "const a = 1;")).toBe("const a = 1;");
  });

  test("번호 없이 적은 diff 는 적힌 대로 준다", () => {
    const body = ["--- a/v.yaml", "+++ b/v.yaml", "@@ -1 +1 @@", "-a", "+b"];
    expect(copy("diff", ...body)).toBe(body.join("\n"));
  });
});
