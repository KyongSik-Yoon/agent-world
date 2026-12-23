import { describe, expect, test } from "bun:test";
import { createHighlightState, formatJson, langOfExt, langOfTag, parseDelimited, tokenizeLine } from "./highlight.ts";

describe("web/highlight", () => {
  test("확장자를 언어 그룹으로 매핑한다", () => {
    expect(langOfExt("ts")).toBe("js");
    expect(langOfExt("css")).toBe("css");
    expect(langOfExt("html")).toBe("html");
    expect(langOfExt("json")).toBe("json");
    expect(langOfExt("yml")).toBe("yaml");
    expect(langOfExt("sql")).toBe("sql");
    expect(langOfExt("diff")).toBe("diff");
    expect(langOfExt("unknown")).toBe("");
  });

  test("코드 상자의 언어 표시를 언어 그룹으로 매핑한다", () => {
    expect(["kotlin", "Python", "rust", "c++", "go"].map(langOfTag)).toEqual(["code", "code", "code", "code", "code"]);
    expect(["typescript", "tsx", "postgresql", "properties", "bash"].map(langOfTag)).toEqual(["js", "js", "sql", "yaml", "shell"]);
    expect(["text", "console", "output", ""].map(langOfTag)).toEqual(["", "", "", ""]);
  });

  test("코틀린의 키워드를 토큰화한다", () => {
    const words = tokenizeLine("override suspend fun run(a: Int) = when (a) {", "code", createHighlightState()).filter(([kind]) => kind === "kw");
    expect(words.map(([, text]) => text)).toEqual(["override", "suspend", "fun", "when"]);
  });

  test("TS/JS 키워드·문자열·숫자·여러 줄 주석을 토큰화한다", () => {
    const state = createHighlightState();
    const line1 = tokenizeLine('const count = 42; /* start', "js", state);
    expect(line1).toContainEqual(["kw", "const"]);
    expect(line1).toContainEqual(["num", "42"]);
    expect(line1).toContainEqual(["com", "/* start"]);
    expect(state.block).toBe("/*");

    const line2 = tokenizeLine('still comment */ return "ok";', "js", state);
    expect(line2[0]).toEqual(["com", "still comment */"]);
    expect(line2).toContainEqual(["kw", "return"]);
    expect(line2).toContainEqual(["str", '"ok"']);
    expect(state.block).toBe("");
  });

  test("JSON 키·문자열·숫자·불리언과 pretty 포매팅을 처리한다", () => {
    const state = createHighlightState();
    const tokens = tokenizeLine('  "port": 4780, "ok": true', "json", state);
    expect(tokens).toContainEqual(["attr", '"port"']);
    expect(tokens).toContainEqual(["num", "4780"]);
    expect(tokens).toContainEqual(["kw", "true"]);

    const pretty = formatJson('{"a":1,"b":[true,null]}');
    expect(pretty.changed).toBe(true);
    expect(pretty.formatted).toContain('\n  "a": 1,');
  });

  test("HTML 태그·속성, CSS 속성·단위, SQL 키워드를 토큰화한다", () => {
    const html = tokenizeLine('<div class="card">hi</div>', "html", createHighlightState());
    expect(html).toContainEqual(["tag", "<div"]);
    expect(html).toContainEqual(["attr", "class"]);
    expect(html).toContainEqual(["str", '"card"']);

    const css = tokenizeLine("  font-size: 12.5px;", "css", createHighlightState());
    expect(css).toContainEqual(["attr", "font-size"]);
    expect(css).toContainEqual(["num", "12.5px"]);

    const sql = tokenizeLine("SELECT id FROM users WHERE active = 1 -- filter", "sql", createHighlightState());
    expect(sql).toContainEqual(["kw", "SELECT"]);
    expect(sql).toContainEqual(["kw", "FROM"]);
    expect(sql).toContainEqual(["com", "-- filter"]);
  });

  test("CSV 따옴표 필드를 파싱한다", () => {
    const parsed = parseDelimited('name,note\n"Kim, S","hello ""world"""\nLee,ok\n', ",");
    expect(parsed?.rows).toEqual([
      ["name", "note"],
      ["Kim, S", 'hello "world"'],
      ["Lee", "ok"],
    ]);
  });

  test("JSON 음수·지수·키/값 구분·주석·경계값에서 원문과 토큰이 정확하다", () => {
    const check = (line: string, lang: Parameters<typeof tokenizeLine>[1], state = createHighlightState()) => {
      const toks = tokenizeLine(line, lang, state);
      expect(toks.map(([, s]) => s).join("")).toBe(line);
      for (let i = 1; i < toks.length; i += 1) expect(toks[i]![0]).not.toBe(toks[i - 1]![0]);
      return toks;
    };

    const j1 = check('  "neg": -3.14e+2, "s": "a\\"b", "n": null, "f": false // end', "json");
    expect(j1).toEqual([
      ["", "  "],
      ["attr", '"neg"'],
      ["", ": "],
      ["num", "-3.14e+2"],
      ["", ", "],
      ["attr", '"s"'],
      ["", ": "],
      ["str", '"a\\"b"'],
      ["", ", "],
      ["attr", '"n"'],
      ["", ": "],
      ["kw", "null"],
      ["", ", "],
      ["attr", '"f"'],
      ["", ": "],
      ["kw", "false"],
      ["", " "],
      ["com", "// end"],
    ]);

    // 단어 중간의 true/숫자는 리터럴/숫자로 오인하지 않는다.
    const j2 = check('xtrue x123 "k"  : [0, -1]', "json");
    expect(j2).toEqual([
      ["", "xtrue x123 "],
      ["attr", '"k"'],
      ["", "  : ["],
      ["num", "0"],
      ["", ", "],
      ["num", "-1"],
      ["", "]"],
    ]);
  });

  test("YAML 섹션·키/값·불리언·숫자·문자열·주석을 정확히 토큰화한다", () => {
    const check = (line: string) => {
      const toks = tokenizeLine(line, "yaml", createHighlightState());
      expect(toks.map(([, s]) => s).join("")).toBe(line);
      for (let i = 1; i < toks.length; i += 1) expect(toks[i]![0]).not.toBe(toks[i - 1]![0]);
      return toks;
    };

    expect(check("  # full comment")).toEqual([["com", "  # full comment"]]);
    expect(check("[server] # section")).toEqual([["tag", "[server] "], ["com", "# section"]]);
    expect(check('  - flag: [Yes, false, null, -42.5, "ok"] # note')).toEqual([
      ["", "  - "],
      ["attr", "flag"],
      ["", ": ["],
      ["kw", "Yes"],
      ["", ", "],
      ["kw", "false"],
      ["", ", "],
      ["kw", "null"],
      ["", ", "],
      ["num", "-42.5"],
      ["", ", "],
      ["str", '"ok"'],
      ["", "] "],
      ["com", "# note"],
    ]);
    // 단어 접두어(true_flag, a12)나 공백 없는 #은 오인하지 않는다.
    expect(check("key = true_flag foo#bar 10")).toEqual([
      ["attr", "key"],
      ["", " = true_flag foo#bar "],
      ["num", "10"],
    ]);
  });

  test("CSS atLineStart 속성·변수·함수·단위·색상·블록 주석 경계를 정확히 처리한다", () => {
    const check = (line: string, state = createHighlightState()) => {
      const toks = tokenizeLine(line, "css", state);
      expect(toks.map(([, s]) => s).join("")).toBe(line);
      for (let i = 1; i < toks.length; i += 1) expect(toks[i]![0]).not.toBe(toks[i - 1]![0]);
      return toks;
    };

    expect(check("  --gap: calc(100% - 1.5rem); /* c */")).toEqual([
      ["", "  "],
      ["attr", "--gap"],
      ["", ": "],
      ["fn", "calc"],
      ["", "("],
      ["num", "100%"],
      ["", " - "],
      ["num", "1.5rem"],
      ["", "); "],
      ["com", "/* c */"],
    ]);
    expect(check("@media (min-width: 720px) { .a:hover { color: #ff00aa; } }")).toEqual([
      ["kw", "@media"],
      ["", " (min-width: "],
      ["num", "720px"],
      ["", ") { .a:hover { color: "],
      ["num", "#ff00aa"],
      ["", "; } }"],
    ]);
    // 블록 주석으로 시작한 줄은 atLineStart 가 false 이므로 뒤따르는 a: 를 속성으로 보지 않는다.
    const st = createHighlightState();
    st.block = "/*";
    expect(check("end */ color: red;", st)).toEqual([
      ["com", "end */"],
      ["", " color: red;"],
    ]);
  });

  test("TS·Shell·HTML·Diff·Markdown 및 긴 줄 경계값을 정확히 처리한다", () => {
    const check = (line: string, lang: Parameters<typeof tokenizeLine>[1], state = createHighlightState()) => {
      const toks = tokenizeLine(line, lang, state);
      expect(toks.map(([, s]) => s).join("")).toBe(line);
      for (let i = 1; i < toks.length; i += 1) expect(toks[i]![0]).not.toBe(toks[i - 1]![0]);
      return toks;
    };

    expect(check('@sealed const n = 0xff_10 + fn(MyType, $Foo, "a\\nb") // c', "js")).toEqual([
      ["attr", "@sealed"],
      ["", " "],
      ["kw", "const"],
      ["", " n = "],
      ["num", "0xff_10"],
      ["", " + "],
      ["fn", "fn"],
      ["", "("],
      ["type", "MyType"],
      ["", ", $Foo, "],
      ["str", '"a\\nb"'],
      ["", ") "],
      ["com", "// c"],
    ]);
    expect(check('export PATH="${HOME}/bin:$1" # ok', "shell")).toEqual([
      ["kw", "export"],
      ["", " PATH="],
      ["str", '"${HOME}/bin:$1"'],
      ["", " "],
      ["com", "# ok"],
    ]);
    expect(check("echo ${USER} $HOME $?", "shell")).toEqual([
      ["", "echo "],
      ["attr", "${USER}"],
      ["", " "],
      ["attr", "$HOME"],
      ["", " "],
      ["attr", "$?"],
    ]);
    expect(check("<!-- c --> <a href='x' data-k=1>hi</a>", "html")).toEqual([
      ["com", "<!-- c -->"],
      ["", " "],
      ["tag", "<a"],
      ["", " "],
      ["attr", "href"],
      ["", "="],
      ["str", "'x'"],
      ["", " "],
      ["attr", "data-k"],
      ["", "="],
      ["str", "1"],
      ["tag", ">"],
      ["", "hi"],
      ["tag", "</a>"],
    ]);
    expect(check("see `code` and **bold** and [doc](a.md)", "md")).toEqual([
      ["", "see "],
      ["str", "`code`"],
      ["", " and "],
      ["kw", "**bold**"],
      ["", " and "],
      ["attr", "[doc](a.md)"],
    ]);
    const longLine = `const x = "${"a".repeat(2100)}";`;
    expect(tokenizeLine(longLine, "js", createHighlightState())).toEqual([["", longLine]]);
  });

  test("CSS !important 와 /*/ · <!--> · <!---> 주석 경계를 정확히 처리한다", () => {
    const css = tokenizeLine("  color: red !important; /* !importantx */", "css", createHighlightState());
    expect(css).toEqual([
      ["", "  "],
      ["attr", "color"],
      ["", ": red "],
      ["kw", "!important"],
      ["", "; "],
      ["com", "/* !importantx */"],
    ]);
    // 식별자 문자가 바로 이어지면 !important 키워드로 오탐하지 않는다.
    const notKw = tokenizeLine("  content: !important-note;", "css", createHighlightState());
    expect(notKw.some(([kind, text]) => kind === "kw" && text === "!important")).toBe(false);

    // /*/ 는 여는 기호와 닫는 기호가 겹치므로 주석이 닫히지 않고 다음 줄까지 이어진다.
    for (const lang of ["js", "css", "json"] as const) {
      const st = createHighlightState();
      expect(tokenizeLine("/*/ still open", lang, st)).toEqual([["com", "/*/ still open"]]);
      expect(st.block).toBe("/*");
      expect(tokenizeLine("closed */", lang, st)).toEqual([["com", "closed */"]]);
      expect(st.block).toBe("");
    }

    // <!--> 와 <!---> 는 닫힌 HTML 주석이 아니므로 블록 주석 상태를 유지하고, <!----> 만 닫힌다.
    for (const bad of ["<!-->", "<!--->", "<!--> <b>not tag</b>"]) {
      const st = createHighlightState();
      expect(tokenizeLine(bad, "html", st)).toEqual([["com", bad]]);
      expect(st.block).toBe("<!--");
      expect(tokenizeLine("done --> <i>ok</i>", "html", st)).toEqual([
        ["com", "done -->"],
        ["", " "],
        ["tag", "<i>"],
        ["", "ok"],
        ["tag", "</i>"],
      ]);
      expect(st.block).toBe("");
    }
    const okHtml = createHighlightState();
    expect(tokenizeLine("<!----><b>ok</b>", "html", okHtml)).toEqual([
      ["com", "<!---->"],
      ["tag", "<b>"],
      ["", "ok"],
      ["tag", "</b>"],
    ]);
    expect(okHtml.block).toBe("");
  });
});
