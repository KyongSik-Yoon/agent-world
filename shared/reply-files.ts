// 마지막 응답 글에서 파일 경로·로컬 링크를 뽑고 정규화한다 — 서버와 웹이 같은 규칙을 쓴다.

export type ReplyFileKind = "image" | "markdown" | "text" | "binary";

export interface ReplyFileRef {
  /** 본문에 적힌 원문 토큰(프래그먼트·줄 번호 포함). */
  raw: string;
  /** 프래그먼트(`#...`)와 줄 번호(`:12:4`)를 뗀 정규화 경로. */
  path: string;
  /** 파일 이름(basename). */
  name: string;
  /** 소문자 확장자(점 제외). 확장자가 없으면 빈 문자열. */
  ext: string;
  /** 미리보기 분류 추정치(서버가 실제 바이트를 보고 확정한다). */
  kind: Exclude<ReplyFileKind, "binary">;
  /** `:12` 또는 `#L12` 로 지정된 줄 번호(1부터). */
  line?: number;
  /** `#claude` 같은 프래그먼트. */
  anchor?: string;
}

/** `/api/reply-files` 가 돌려주는 실존 파일 한 건. */
export interface ReplyFileEntry {
  path: string;
  name: string;
  /** 작업 폴더(cwd) 기준 상대 경로(표시용). */
  rel: string;
  ext: string;
  kind: ReplyFileKind;
  size: number;
  mtime: number;
  line?: number;
  anchor?: string;
}

/** `/api/reply-file` 이 텍스트·마크다운·바이너리 파일에 돌려주는 JSON 응답. */
export interface ReplyFileTextResponse {
  kind: "markdown" | "text" | "binary";
  path: string;
  name: string;
  rel: string;
  ext: string;
  size: number;
  mtime: number;
  text?: string;
  truncated?: boolean;
  line?: number;
  anchor?: string;
}

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "ico", "bmp", "avif"]);
const MARKDOWN_EXTS = new Set(["md", "markdown", "mdx"]);
const TEXT_EXTS = new Set([
  "txt", "log", "csv", "tsv", "json", "jsonc", "jsonl", "yaml", "yml", "toml", "xml", "ini", "conf", "cfg",
  "diff", "patch", "sql", "graphql", "gql",
  "html", "htm", "css", "scss", "sass", "less", "vue", "svelte", "astro",
  "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs",
  "py", "rb", "go", "rs", "java", "kt", "kts", "scala", "groovy", "gradle",
  "c", "h", "cc", "cpp", "cxx", "hpp", "cs", "swift", "m", "mm",
  "php", "lua", "zig", "nim", "ex", "exs", "erl", "hs", "ml", "clj", "dart", "elm", "r",
  "sh", "bash", "zsh", "fish", "ps1", "bat", "cmd",
  "nix", "tf", "hcl", "proto", "prisma", "dockerfile", "makefile", "cmake",
]);

const EXTENSIONLESS_NAMES = new Set([
  "Makefile", "Dockerfile", "LICENSE", "README", "CHANGELOG", "Jenkinsfile", "Procfile", "Justfile", "Gemfile", "Rakefile",
  ".env.example", ".env.sample", ".env.template", ".env.dist",
]);

const MAX_FILES = 64;
const MAX_TOKEN_LEN = 500;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const FORBIDDEN_CHARS = /[\0\r\n<>|*?`"'$;&=(){}\[\]]/;

function kindOfExt(ext: string): Exclude<ReplyFileKind, "binary"> | null {
  if (IMAGE_EXTS.has(ext)) return "image";
  if (MARKDOWN_EXTS.has(ext)) return "markdown";
  if (TEXT_EXTS.has(ext)) return "text";
  return null;
}

/**
 * 인라인 코드나 마크다운 로컬 링크의 대상 문자열이 파일 경로로 보이면 분해해 돌려준다.
 * `/login`, `09eb7d6`, `2.1.351`, `foo.bar` 같은 비파일 토큰은 걸러 낸다.
 */
export function parseFileRef(rawInput: string): ReplyFileRef | null {
  const raw = rawInput.trim();
  if (!raw || raw.length > MAX_TOKEN_LEN) return null;
  if (SCHEME.test(raw) || raw.startsWith("//") || raw.startsWith("-")) return null;
  if (FORBIDDEN_CHARS.test(raw)) return null;

  let rest = raw;
  let anchor: string | undefined;
  let line: number | undefined;

  // `#L12`, `#L12-L30`, `#claude` 프래그먼트 분리
  const hash = rest.indexOf("#");
  if (hash >= 0) {
    const frag = rest.slice(hash + 1);
    rest = rest.slice(0, hash);
    if (frag) {
      const lineFrag = /^L(\d+)(?:-L?\d+)?$/i.exec(frag);
      if (lineFrag) line = Number(lineFrag[1]);
      else anchor = `#${frag}`;
    }
  }

  // `:42` 또는 `:42:10` 줄/열 번호 분리
  const lineCol = /:(\d+)(?::\d+)?$/.exec(rest);
  if (lineCol) {
    if (line === undefined) line = Number(lineCol[1]);
    rest = rest.slice(0, lineCol.index);
  }

  if (!rest || rest.endsWith("/") || rest.includes(":")) return null;

  const hasSlash = rest.includes("/");
  // 공백이 있으면 슬래시가 포함된 경로이면서 확장자가 분명할 때만 허용한다(문장 조각 오탐 방지).
  if (/\s/.test(rest) && !hasSlash) return null;

  const name = rest.slice(rest.lastIndexOf("/") + 1);
  if (!name || name === "." || name === "..") return null;

  if (EXTENSIONLESS_NAMES.has(name)) {
    return {
      raw,
      path: rest,
      name,
      ext: "",
      kind: "text",
      ...(line !== undefined && Number.isFinite(line) && line > 0 ? { line } : {}),
      ...(anchor ? { anchor } : {}),
    };
  }

  const dot = name.lastIndexOf(".");
  if (dot > 0 && dot < name.length - 1) {
    const ext = name.slice(dot + 1).toLowerCase();
    const kind = kindOfExt(ext);
    if (!kind) return null;
    // 슬래시 없는 `a.ts` 꼴은 파일명 앞머리에 글자/숫자가 최소 1자 있어야 한다.
    const stem = name.slice(0, dot);
    if (!/[a-zA-Z0-9가-힣]/.test(stem)) return null;
    return {
      raw,
      path: rest,
      name,
      ext,
      kind,
      ...(line !== undefined && Number.isFinite(line) && line > 0 ? { line } : {}),
      ...(anchor ? { anchor } : {}),
    };
  }

  return null;
}

const FENCE = /^\s*(`{3,}|~{3,})/;
const TOKEN = /`([^`\n]+)`|(?<![\w\]])\[[^\]\n]+\]\(([^)\s]+)\)/g;

/**
 * 마크다운 본문에서 펜스 코드 블록을 건너뛰고 인라인 코드와 로컬 링크의 파일 경로를 추출한다.
 * 같은 정규화 경로는 처음 등장한 순서대로 한 번만 남긴다.
 */
export function extractReplyFiles(text: string): ReplyFileRef[] {
  if (!text) return [];
  const out: ReplyFileRef[] = [];
  const seen = new Set<string>();
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let fenceChar = "";
  let fenceLen = 0;

  for (const line of lines) {
    if (fenceChar) {
      const close = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
      if (close.test(line)) {
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }
    const open = FENCE.exec(line);
    if (open) {
      fenceChar = open[1]![0]!;
      fenceLen = open[1]!.length;
      continue;
    }

    for (const m of line.matchAll(TOKEN)) {
      const candidate = m[1] ?? m[2];
      if (!candidate) continue;
      const ref = parseFileRef(candidate);
      if (!ref || seen.has(ref.path)) continue;
      seen.add(ref.path);
      out.push(ref);
      if (out.length >= MAX_FILES) return out;
    }
  }
  return out;
}
