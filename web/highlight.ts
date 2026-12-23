// 의존성 없는 경량 신택스 하이라이터 및 확장자별 포매터.
//
// innerHTML 을 전혀 쓰지 않고 DOM 텍스트·<span> 노드만 만들며, 한 줄씩 선형 스캔(sticky regex)으로
// 처리해 큰 파일에서도 메인 스레드 부담을 최소화한다.

export type HighlightLang = "js" | "css" | "html" | "json" | "yaml" | "sql" | "shell" | "code" | "diff" | "md" | "";

export type TokenKind = "kw" | "str" | "num" | "com" | "tag" | "attr" | "type" | "fn" | "add" | "del" | "hunk" | "";

export type Token = readonly [TokenKind, string];

export interface HighlightState {
  // 여러 줄 주석(/* ... */ 또는 <!-- ... -->) 안인지.
  block: "" | "/*" | "<!--";
}

/** 한 줄이 이 길이를 넘으면(번들/미니파이 파일 등) 토큰화를 건너뛰고 평문으로 그린다. */
const MAX_HIGHLIGHT_LINE = 2_000;

const LANG_BY_EXT: Record<string, HighlightLang> = {
  ts: "js", tsx: "js", mts: "js", cts: "js", js: "js", jsx: "js", mjs: "js", cjs: "js",
  css: "css", scss: "css", sass: "css", less: "css",
  html: "html", htm: "html", xml: "html", svg: "html", vue: "html", svelte: "html", astro: "html",
  json: "json", jsonc: "json", jsonl: "json",
  yaml: "yaml", yml: "yaml", toml: "yaml", ini: "yaml", conf: "yaml", cfg: "yaml", env: "yaml",
  sql: "sql",
  sh: "shell", bash: "shell", zsh: "shell", fish: "shell",
  diff: "diff", patch: "diff",
  md: "md", markdown: "md", mdx: "md",
  py: "code", rb: "code", go: "code", rs: "code", java: "code", kt: "code", kts: "code",
  scala: "code", groovy: "code", gradle: "code", c: "code", h: "code", cc: "code", cpp: "code",
  cxx: "code", hpp: "code", cs: "code", swift: "code", m: "code", mm: "code", php: "code",
  lua: "code", zig: "code", nim: "code", ex: "code", exs: "code", erl: "code", hs: "code",
  ml: "code", clj: "code", dart: "code", elm: "code", r: "code", nix: "code", tf: "code",
  hcl: "code", proto: "code", prisma: "code", dockerfile: "code", makefile: "code", cmake: "code",
  graphql: "code", gql: "code",
};

/** 코드 상자의 언어 표시 가운데 확장자와 다른 이름들. */
const LANG_BY_TAG: Record<string, HighlightLang> = {
  typescript: "js", javascript: "js", node: "js", json5: "json",
  kotlin: "code", python: "code", python3: "code", ruby: "code", rust: "code", golang: "code",
  csharp: "code", "c#": "code", "c++": "code", objc: "code", "objective-c": "code",
  haskell: "code", elixir: "code", erlang: "code", clojure: "code", ocaml: "code", perl: "code",
  protobuf: "code", terraform: "code", docker: "code", make: "code", nginx: "code", pseudocode: "code",
  shell: "shell", powershell: "shell", ps1: "shell", bat: "shell", cmd: "shell",
  properties: "yaml", dotenv: "yaml",
  postgres: "sql", postgresql: "sql", mysql: "sql", sqlite: "sql",
};

export function langOfExt(ext: string): HighlightLang {
  return LANG_BY_EXT[ext.toLowerCase()] ?? "";
}

/** 코드 상자의 언어 표시(```kotlin)를 언어로. 출력이나 그림을 담는 이름(text, console)이면 빈 글. */
export function langOfTag(tag: string): HighlightLang {
  return LANG_BY_TAG[tag.toLowerCase()] ?? langOfExt(tag);
}

export function createHighlightState(): HighlightState {
  return { block: "" };
}

const JS_KW = new Set([
  "as", "async", "await", "break", "case", "catch", "class", "const", "continue", "debugger",
  "declare", "default", "delete", "do", "else", "enum", "export", "extends", "false", "finally",
  "for", "from", "function", "get", "if", "implements", "import", "in", "infer", "instanceof",
  "interface", "is", "keyof", "let", "namespace", "new", "null", "of", "override", "package",
  "private", "protected", "public", "readonly", "return", "satisfies", "set", "static", "super",
  "switch", "this", "throw", "true", "try", "type", "typeof", "undefined", "var", "void", "while", "yield",
]);

const CODE_KW = new Set([
  ...JS_KW,
  "abstract", "and", "auto", "bool", "chan", "char", "companion", "def", "defer", "elif", "end",
  "extern", "final", "fn", "fun", "func", "go", "goto", "impl", "inline", "int", "internal",
  "lambda", "lateinit", "local", "loop", "match", "mod", "mut", "nil", "none", "not", "object",
  "or", "pass", "pub", "raise", "ref", "sealed", "select", "self", "struct", "suspend", "then",
  "throws", "trait", "union", "unsafe", "use", "using", "val", "when", "where", "with",
]);

const SQL_KW = new Set([
  "add", "all", "alter", "and", "as", "asc", "between", "by", "case", "check", "column", "commit",
  "constraint", "create", "cross", "database", "default", "delete", "desc", "distinct", "drop",
  "else", "end", "exists", "explain", "false", "foreign", "from", "full", "group", "having", "if",
  "in", "index", "inner", "insert", "into", "is", "join", "key", "left", "like", "limit", "not",
  "null", "offset", "on", "or", "order", "outer", "primary", "references", "returning", "right",
  "rollback", "select", "set", "table", "then", "transaction", "true", "union", "unique", "update",
  "using", "values", "view", "when", "where", "with",
]);

const SHELL_KW = new Set([
  "case", "do", "done", "elif", "else", "esac", "export", "fi", "for", "function", "if", "in",
  "local", "readonly", "return", "select", "set", "shift", "then", "trap", "unset", "until", "while",
]);

type MutableToken = [TokenKind, string];

// 모듈 상단 사전 컴파일 sticky(/y) 정규식 — 매 문자마다 line.slice(i) 를 만들지 않는다.
const RE_SHELL_VAR = /\$(?:\{[^}\n]+\}|[A-Za-z_][A-Za-z0-9_]*|[0-9?*@#$-])/y;
const RE_DECORATOR = /@[A-Za-z_][A-Za-z0-9_]*/y;
const RE_CODE_NUM = /(?:0[xXbBoO][0-9a-fA-F_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)/y;
const RE_JSON_NUM = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const RE_JSON_LIT = /(?:true|false|null)\b/y;
const RE_CSS_AT = /@[a-zA-Z-]+/y;
const RE_CSS_HEX = /#[0-9a-fA-F]{3,8}\b/y;
const RE_CSS_PROP = /(--?[a-zA-Z0-9-]+|[a-zA-Z][a-zA-Z0-9-]*)(\s*:)/y;
const RE_CSS_NUM = /\d+(?:\.\d+)?(?:px|rem|em|vh|vw|vmin|vmax|ch|ex|%|s|ms|deg|fr)?\b%?/y;
const RE_HTML_TAG = /^(<\/?[a-zA-Z!][a-zA-Z0-9:._-]*)([\s\S]*?)(\/?>?)$/;
const RE_HTML_ATTR = /(\s*)([a-zA-Z:@._-][a-zA-Z0-9:@._-]*)(?:(\s*=\s*)("[^"]*"|'[^']*'|[^\s>]+))?/y;
const RE_YAML_SECTION = /^\[[^\]]+\]\s*(?:#.*)?$/;
const RE_YAML_KV = /^(\s*(?:-\s+)?)([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')(\s*[:=])(.*)$/;
const RE_YAML_LIT = /(?:true|false|null|yes|no)\b/iy;
const RE_YAML_NUM = /-?\d+(?:\.\d+)?\b/y;
const RE_MD_HEAD = /^\s*#{1,6}\s/;
const RE_MD_FENCE = /^\s*(`{3,}|~{3,})/;
const RE_MD_QUOTE = /^\s*>/;
const RE_MD_INLINE = /`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\([^)\n]+\)/g;

const isDigit = (c: number): boolean => c >= 48 && c <= 57;
const isUpper = (c: number): boolean => c >= 65 && c <= 90;
const isAlpha = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isIdentStart = (c: number): boolean => isAlpha(c) || c === 95 || c === 36; // A-Za-z_$
const isIdentPart = (c: number): boolean => isIdentStart(c) || isDigit(c); // A-Za-z0-9_$
const isWordChar = (c: number): boolean => isAlpha(c) || isDigit(c) || c === 95; // A-Za-z0-9_
const isCssIdentStart = (c: number): boolean => isAlpha(c) || c === 95 || c === 45; // a-zA-Z_-
const isCssIdentPart = (c: number): boolean => isCssIdentStart(c) || isDigit(c); // a-zA-Z0-9_-
const isAsciiSpace = (c: number): boolean => c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11;
const isSpaceAt = (s: string, idx: number): boolean => {
  const c = s.charCodeAt(idx);
  return c <= 127 ? isAsciiSpace(c) : /\s/.test(s[idx]!);
};
const isJsonNumPrev = (s: string, idx: number): boolean => {
  const c = s.charCodeAt(idx);
  return c === 44 || c === 58 || c === 91 || c === 123 || isSpaceAt(s, idx); // , : [ { \s
};
const isYamlPrev = (s: string, idx: number): boolean => {
  const c = s.charCodeAt(idx);
  return c === 44 || c === 91 || isSpaceAt(s, idx); // , [ \s
};

function pushToken(out: MutableToken[], kind: TokenKind, text: string): void {
  if (!text) return;
  const prev = out[out.length - 1];
  if (prev && prev[0] === kind) prev[1] += text;
  else out.push([kind, text]);
}

function flushPlain(out: MutableToken[], src: string, start: number, end: number): void {
  if (start >= 0 && end > start) pushToken(out, "", src.slice(start, end));
}

function scanCommentBlock(line: string, start: number, closeMark: string, state: HighlightState, out: MutableToken[], openLen = 0): number {
  const end = line.indexOf(closeMark, start + openLen);
  if (end < 0) {
    pushToken(out, "com", line.slice(start));
    return line.length;
  }
  pushToken(out, "com", line.slice(start, end + closeMark.length));
  state.block = "";
  return end + closeMark.length;
}

function tokenizeCode(line: string, lang: "js" | "code" | "sql" | "shell", state: HighlightState): Token[] {
  const out: MutableToken[] = [];
  const len = line.length;
  let i = 0;
  if (state.block === "/*") i = scanCommentBlock(line, 0, "*/", state, out);
  const kwSet = lang === "js" ? JS_KW : lang === "sql" ? SQL_KW : lang === "shell" ? SHELL_KW : CODE_KW;
  const hasHashComment = lang === "code" || lang === "shell";
  const hasDashComment = lang === "sql";
  let plainStart = -1;

  while (i < len) {
    const code = line.charCodeAt(i);
    const nextCode = i + 1 < len ? line.charCodeAt(i + 1) : -1;

    // 한 줄 주석 (//, #, --)
    if ((code === 47 && nextCode === 47 && lang !== "sql" && lang !== "shell") || (hasHashComment && code === 35) || (hasDashComment && code === 45 && nextCode === 45)) {
      flushPlain(out, line, plainStart, i);
      plainStart = -1;
      pushToken(out, "com", line.slice(i));
      break;
    }
    // 여러 줄 주석 시작 (/*)
    if (code === 47 && nextCode === 42 && lang !== "shell") {
      flushPlain(out, line, plainStart, i);
      plainStart = -1;
      state.block = "/*";
      i = scanCommentBlock(line, i, "*/", state, out, 2);
      continue;
    }
    // 문자열 리터럴 (", ', `)
    if (code === 34 || code === 39 || (code === 96 && (lang === "js" || lang === "shell"))) {
      flushPlain(out, line, plainStart, i);
      plainStart = -1;
      let j = i + 1;
      while (j < len) {
        const jc = line.charCodeAt(j);
        if (jc === 92) {
          j += 2;
          continue;
        }
        if (jc === code) {
          j += 1;
          break;
        }
        j += 1;
      }
      pushToken(out, "str", line.slice(i, j));
      i = j;
      continue;
    }
    // 셸 변수 ($VAR, ${VAR})
    if (lang === "shell" && code === 36) {
      RE_SHELL_VAR.lastIndex = i;
      const m = RE_SHELL_VAR.exec(line);
      if (m) {
        flushPlain(out, line, plainStart, i);
        plainStart = -1;
        pushToken(out, "attr", m[0]);
        i += m[0].length;
        continue;
      }
    }
    // 데코레이터 / 애노테이션 (@foo)
    if ((lang === "js" || lang === "code") && code === 64) {
      RE_DECORATOR.lastIndex = i;
      const m = RE_DECORATOR.exec(line);
      if (m) {
        flushPlain(out, line, plainStart, i);
        plainStart = -1;
        pushToken(out, "attr", m[0]);
        i += m[0].length;
        continue;
      }
    }
    // 숫자
    if (isDigit(code) && (i === 0 || !isIdentPart(line.charCodeAt(i - 1)))) {
      RE_CODE_NUM.lastIndex = i;
      const m = RE_CODE_NUM.exec(line);
      if (m) {
        flushPlain(out, line, plainStart, i);
        plainStart = -1;
        pushToken(out, "num", m[0]);
        i += m[0].length;
        continue;
      }
    }
    // 식별자 / 키워드 / 타입 / 함수
    if (isIdentStart(code)) {
      let j = i + 1;
      while (j < len && isIdentPart(line.charCodeAt(j))) j += 1;
      const word = line.slice(i, j);
      const lookup = lang === "sql" ? word.toLowerCase() : word;
      let kind: TokenKind = "";
      if (kwSet.has(lookup)) kind = "kw";
      else if ((lang === "js" || lang === "code") && isUpper(code) && !word.includes("$")) kind = "type";
      else if (j < len && line.charCodeAt(j) === 40) kind = "fn";
      if (kind) {
        flushPlain(out, line, plainStart, i);
        plainStart = -1;
        pushToken(out, kind, word);
      } else if (plainStart < 0) {
        plainStart = i;
      }
      i = j;
      continue;
    }
    if (plainStart < 0) plainStart = i;
    i += 1;
  }
  flushPlain(out, line, plainStart, len);
  return out;
}

function tokenizeJson(line: string, state: HighlightState): Token[] {
  const out: MutableToken[] = [];
  const len = line.length;
  let i = 0;
  if (state.block === "/*") i = scanCommentBlock(line, 0, "*/", state, out);
  let plainStart = -1;

  while (i < len) {
    const code = line.charCodeAt(i);
    if (code === 47 && i + 1 < len) {
      const nextCode = line.charCodeAt(i + 1);
      if (nextCode === 47) {
        flushPlain(out, line, plainStart, i);
        plainStart = -1;
        pushToken(out, "com", line.slice(i));
        break;
      }
      if (nextCode === 42) {
        flushPlain(out, line, plainStart, i);
        plainStart = -1;
        state.block = "/*";
        i = scanCommentBlock(line, i, "*/", state, out, 2);
        continue;
      }
    }
    if (code === 34) {
      flushPlain(out, line, plainStart, i);
      plainStart = -1;
      let j = i + 1;
      while (j < len) {
        const jc = line.charCodeAt(j);
        if (jc === 92) j += 2;
        else if (jc === 34) {
          j += 1;
          break;
        } else j += 1;
      }
      let k = j;
      while (k < len && isSpaceAt(line, k)) k += 1;
      pushToken(out, k < len && line.charCodeAt(k) === 58 ? "attr" : "str", line.slice(i, j));
      i = j;
      continue;
    }
    // 숫자 (- 또는 0-9 첫 글자 가드)
    if ((code === 45 || isDigit(code)) && (i === 0 || isJsonNumPrev(line, i - 1))) {
      RE_JSON_NUM.lastIndex = i;
      const num = RE_JSON_NUM.exec(line);
      if (num) {
        flushPlain(out, line, plainStart, i);
        plainStart = -1;
        pushToken(out, "num", num[0]);
        i += num[0].length;
        continue;
      }
    }
    // 불리언·null 리터럴 (t, f, n 첫 글자 가드)
    if ((code === 116 || code === 102 || code === 110) && (i === 0 || !isWordChar(line.charCodeAt(i - 1)))) {
      RE_JSON_LIT.lastIndex = i;
      const lit = RE_JSON_LIT.exec(line);
      if (lit) {
        flushPlain(out, line, plainStart, i);
        plainStart = -1;
        pushToken(out, "kw", lit[0]);
        i += lit[0].length;
        continue;
      }
    }
    if (plainStart < 0) plainStart = i;
    i += 1;
  }
  flushPlain(out, line, plainStart, len);
  return out;
}

function tokenizeCss(line: string, state: HighlightState): Token[] {
  const out: MutableToken[] = [];
  const len = line.length;
  let i = 0;
  let atLineStart = true;
  if (state.block === "/*") {
    i = scanCommentBlock(line, 0, "*/", state, out);
    if (i > 0) atLineStart = false;
  }
  let plainStart = -1;

  while (i < len) {
    const code = line.charCodeAt(i);
    if (code === 47 && i + 1 < len && line.charCodeAt(i + 1) === 42) {
      flushPlain(out, line, plainStart, i);
      plainStart = -1;
      atLineStart = false;
      state.block = "/*";
      i = scanCommentBlock(line, i, "*/", state, out, 2);
      continue;
    }
    if (code === 34 || code === 39) {
      flushPlain(out, line, plainStart, i);
      plainStart = -1;
      atLineStart = false;
      let j = i + 1;
      while (j < len) {
        const jc = line.charCodeAt(j);
        if (jc === 92) j += 2;
        else if (jc === code) {
          j += 1;
          break;
        } else j += 1;
      }
      pushToken(out, "str", line.slice(i, j));
      i = j;
      continue;
    }
    if (code === 64) {
      RE_CSS_AT.lastIndex = i;
      const m = RE_CSS_AT.exec(line);
      if (m) {
        flushPlain(out, line, plainStart, i);
        plainStart = -1;
        atLineStart = false;
        pushToken(out, "kw", m[0]);
        i += m[0].length;
        continue;
      }
    }
    if (code === 35) {
      RE_CSS_HEX.lastIndex = i;
      const hex = RE_CSS_HEX.exec(line);
      if (hex) {
        flushPlain(out, line, plainStart, i);
        plainStart = -1;
        atLineStart = false;
        pushToken(out, "num", hex[0]);
        i += hex[0].length;
        continue;
      }
    }
    // CSS 속성 이름 (`color:`, `--accent:`)
    if (atLineStart && (isAlpha(code) || code === 45)) {
      RE_CSS_PROP.lastIndex = i;
      const prop = RE_CSS_PROP.exec(line);
      if (prop) {
        flushPlain(out, line, plainStart, i);
        plainStart = -1;
        atLineStart = false;
        pushToken(out, "attr", prop[1]!);
        pushToken(out, "", prop[2]!);
        i += prop[0].length;
        continue;
      }
    }
    // 숫자 + 단위 (`12px`, `1.5rem`, `50%`)
    if (isDigit(code) && (i === 0 || !isCssIdentPart(line.charCodeAt(i - 1)))) {
      RE_CSS_NUM.lastIndex = i;
      const num = RE_CSS_NUM.exec(line);
      if (num) {
        flushPlain(out, line, plainStart, i);
        plainStart = -1;
        atLineStart = false;
        pushToken(out, "num", num[0]);
        i += num[0].length;
        continue;
      }
    }
    // !important 키워드
    if (code === 33 && line.startsWith("!important", i) && (i + 10 >= len || !isCssIdentPart(line.charCodeAt(i + 10)))) {
      flushPlain(out, line, plainStart, i);
      plainStart = -1;
      atLineStart = false;
      pushToken(out, "kw", "!important");
      i += 10;
      continue;
    }
    if (isCssIdentStart(code)) {
      atLineStart = false;
      let j = i + 1;
      while (j < len && isCssIdentPart(line.charCodeAt(j))) j += 1;
      const word = line.slice(i, j);
      if (j < len && line.charCodeAt(j) === 40) {
        flushPlain(out, line, plainStart, i);
        plainStart = -1;
        pushToken(out, "fn", word);
      } else if (plainStart < 0) {
        plainStart = i;
      }
      i = j;
      continue;
    }
    if (atLineStart && !isSpaceAt(line, i)) atLineStart = false;
    if (plainStart < 0) plainStart = i;
    i += 1;
  }
  flushPlain(out, line, plainStart, len);
  return out;
}

function tokenizeHtml(line: string, state: HighlightState): Token[] {
  const out: MutableToken[] = [];
  const len = line.length;
  let i = 0;
  if (state.block === "<!--") i = scanCommentBlock(line, 0, "-->", state, out);
  while (i < len) {
    if (line.startsWith("<!--", i)) {
      state.block = "<!--";
      i = scanCommentBlock(line, i, "-->", state, out, 4);
      continue;
    }
    if (line.charCodeAt(i) === 60) {
      const close = line.indexOf(">", i + 1);
      const tagEnd = close < 0 ? len : close + 1;
      const chunk = line.slice(i, tagEnd);
      const m = RE_HTML_TAG.exec(chunk);
      if (m) {
        pushToken(out, "tag", m[1]!);
        const attrs = m[2]!;
        const alen = attrs.length;
        let k = 0;
        let attrPlainStart = -1;
        while (k < alen) {
          RE_HTML_ATTR.lastIndex = k;
          const a = RE_HTML_ATTR.exec(attrs);
          if (a) {
            flushPlain(out, attrs, attrPlainStart, k);
            attrPlainStart = -1;
            if (a[1]) pushToken(out, "", a[1]);
            pushToken(out, "attr", a[2]!);
            if (a[3]) pushToken(out, "", a[3]);
            if (a[4]) pushToken(out, "str", a[4]);
            k += a[0].length;
          } else {
            if (attrPlainStart < 0) attrPlainStart = k;
            k += 1;
          }
        }
        flushPlain(out, attrs, attrPlainStart, alen);
        pushToken(out, "tag", m[3]!);
        i = tagEnd;
        continue;
      }
    }
    const nextLt = line.indexOf("<", i + 1);
    const end = nextLt < 0 ? len : nextLt;
    pushToken(out, "", line.slice(i, end));
    i = end;
  }
  return out;
}

function tokenizeYaml(line: string): Token[] {
  const out: MutableToken[] = [];
  const trimmed = line.trimStart();
  if (trimmed.startsWith("#")) return [["com", line]];
  if (RE_YAML_SECTION.test(trimmed)) {
    const hash = line.indexOf("#");
    if (hash >= 0) return [["tag", line.slice(0, hash)], ["com", line.slice(hash)]];
    return [["tag", line]];
  }
  // `key: value` 또는 `key = value`
  const kv = RE_YAML_KV.exec(line);
  if (!kv) return [["", line]];
  pushToken(out, "", kv[1]!);
  pushToken(out, "attr", kv[2]!);
  pushToken(out, "", kv[3]!);
  const rest = kv[4]!;
  const rlen = rest.length;
  // 값 안의 문자열·숫자·불리언·주석
  let i = 0;
  let plainStart = -1;
  while (i < rlen) {
    const code = rest.charCodeAt(i);
    if (code === 35 && (i === 0 || isSpaceAt(rest, i - 1))) {
      flushPlain(out, rest, plainStart, i);
      plainStart = -1;
      pushToken(out, "com", rest.slice(i));
      break;
    }
    if (code === 34 || code === 39) {
      flushPlain(out, rest, plainStart, i);
      plainStart = -1;
      let j = i + 1;
      while (j < rlen && rest.charCodeAt(j) !== code) j += rest.charCodeAt(j) === 92 ? 2 : 1;
      if (j < rlen) j += 1;
      pushToken(out, "str", rest.slice(i, j));
      i = j;
      continue;
    }
    // 불리언·null (t/f/n/y 대소문자 첫 글자 가드)
    const lower = code | 32;
    if ((lower === 116 || lower === 102 || lower === 110 || lower === 121) && (i === 0 || isYamlPrev(rest, i - 1))) {
      RE_YAML_LIT.lastIndex = i;
      const lit = RE_YAML_LIT.exec(rest);
      if (lit) {
        flushPlain(out, rest, plainStart, i);
        plainStart = -1;
        pushToken(out, "kw", lit[0]);
        i += lit[0].length;
        continue;
      }
    }
    // 숫자 (- 또는 0-9 첫 글자 가드)
    if ((code === 45 || isDigit(code)) && (i === 0 || isYamlPrev(rest, i - 1))) {
      RE_YAML_NUM.lastIndex = i;
      const num = RE_YAML_NUM.exec(rest);
      if (num) {
        flushPlain(out, rest, plainStart, i);
        plainStart = -1;
        pushToken(out, "num", num[0]);
        i += num[0].length;
        continue;
      }
    }
    if (plainStart < 0) plainStart = i;
    i += 1;
  }
  flushPlain(out, rest, plainStart, rlen);
  return out;
}

function tokenizeDiff(line: string): Token[] {
  if (line.startsWith("@@")) return [["hunk", line]];
  if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ") || line.startsWith("index ")) return [["kw", line]];
  if (line.startsWith("+")) return [["add", line]];
  if (line.startsWith("-")) return [["del", line]];
  return [["", line]];
}

function tokenizeMd(line: string): Token[] {
  if (RE_MD_HEAD.test(line)) return [["tag", line]];
  if (RE_MD_FENCE.test(line)) return [["kw", line]];
  if (RE_MD_QUOTE.test(line)) return [["com", line]];
  const out: MutableToken[] = [];
  let last = 0;
  for (const m of line.matchAll(RE_MD_INLINE)) {
    pushToken(out, "", line.slice(last, m.index));
    const tok = m[0];
    pushToken(out, tok.startsWith("`") ? "str" : tok.startsWith("**") ? "kw" : "attr", tok);
    last = m.index + tok.length;
  }
  pushToken(out, "", line.slice(last));
  return out;
}

/** 한 줄을 토큰 배열로 분해한다. state 는 여러 줄 주석을 이어 받는다. */
export function tokenizeLine(line: string, lang: HighlightLang, state: HighlightState): Token[] {
  if (!lang || !line || line.length > MAX_HIGHLIGHT_LINE) return [["", line]];
  switch (lang) {
    case "js":
    case "code":
    case "sql":
    case "shell":
      return tokenizeCode(line, lang, state);
    case "json":
      return tokenizeJson(line, state);
    case "css":
      return tokenizeCss(line, state);
    case "html":
      return tokenizeHtml(line, state);
    case "yaml":
      return tokenizeYaml(line);
    case "diff":
      return tokenizeDiff(line);
    case "md":
      return tokenizeMd(line);
  }
}

/** 토큰을 DOM 노드로 안전하게 채운다(innerHTML 미사용). */
export function fillHighlightedLine(target: HTMLElement, line: string, lang: HighlightLang, state: HighlightState): void {
  if (!line) {
    target.append(" ");
    return;
  }
  const tokens = tokenizeLine(line, lang, state);
  for (const [kind, text] of tokens) {
    if (!kind) {
      target.append(document.createTextNode(text));
    } else {
      const span = document.createElement("span");
      span.className = `hl-${kind}`;
      span.textContent = text;
      target.append(span);
    }
  }
}

/** JSON 파일이 한 줄로 압축돼 있거나 정렬되지 않았으면 2칸 들여쓰기로 예쁘게 만든다. */
export function formatJson(text: string): { formatted: string; changed: boolean } {
  if (text.length > 512 * 1024) return { formatted: text, changed: false };
  try {
    const parsed: unknown = JSON.parse(text);
    const formatted = JSON.stringify(parsed, null, 2);
    return { formatted, changed: formatted !== text.trim() };
  } catch {
    return { formatted: text, changed: false };
  }
}

/** 소규모 CSV/TSV 를 표 렌더링용 2차원 배열로 파싱한다(최대 maxRows 행). */
export function parseDelimited(text: string, sep: "," | "\t", maxRows = 300): { rows: string[][]; truncated: boolean } | null {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  const s = text.replace(/\r\n?/g, "\n");
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i]!;
    if (inQuotes) {
      if (ch === '"' && s[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field === "") {
      inQuotes = true;
    } else if (ch === sep) {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      field = "";
      if (row.some((c) => c !== "")) rows.push(row);
      row = [];
      if (rows.length >= maxRows) return { rows, truncated: i < s.length - 1 };
    } else {
      field += ch;
    }
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    if (row.some((c) => c !== "")) rows.push(row);
  }
  if (rows.length < 2 || (rows[0]?.length ?? 0) < 2) return null;
  return { rows, truncated: false };
}
