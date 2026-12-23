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
});
