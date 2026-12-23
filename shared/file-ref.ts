// 글에 적힌 파일 경로 하나를 알아본다 — 인라인 코드, 로컬 링크, 코드 상자의 머리가 같은 규칙을 쓴다.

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
  /** `:12`(범위면 첫 줄) 또는 `#L12` 로 지정된 줄 번호(1부터). */
  line?: number;
  /** `#claude` 같은 프래그먼트. */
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

/** 글에서 파일 이름이 들었을 수 있는 자리: 인라인 코드와 마크다운 링크의 대상. */
export const FILE_TOKEN = /`([^`\n]+)`|(?<![\w\]])\[[^\]\n]+\]\(([^)\s]+)\)/g;

const MAX_TOKEN_LEN = 500;
/** 주소의 앞머리(`mailto:`, `file:`). 뒤가 숫자면 줄 번호를 붙인 이름이다(`Foo.kt:42`). */
const SCHEME = /^[a-z][a-z0-9+.-]*:(?!L?\d)/i;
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

  // `:42`, `:42:10`(열), `:42-58`·`:42~58`·`:42,58`(범위) 줄 번호 분리
  const lineCol = /:L?(\d+)(?:[:,~–-]L?\d+)*$/i.exec(rest);
  if (lineCol) {
    if (line === undefined) line = Number(lineCol[1]);
    rest = rest.slice(0, lineCol.index);
  }

  if (!rest || rest.endsWith("/") || rest.includes(":")) return null;
  // 공백이 섞인 토큰(`bun test a.ts b.ts`, `sh scripts/bump.sh` 등 셸 명령)은 파일 경로로 보지 않는다.
  if (/\s/.test(rest)) return null;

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
