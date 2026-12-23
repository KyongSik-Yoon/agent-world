// 마지막 응답 글에서 파일 경로·로컬 링크를 뽑고 정규화한다 — 서버와 웹이 같은 규칙을 쓴다.
import { takeCode } from "./code-box.ts";
import { type ReplyFileKind, type ReplyFileRef, parseFileRef } from "./file-ref.ts";

export { type ReplyFileKind, type ReplyFileRef, parseFileRef };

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
  /** 변경 읽기 창이 보일 변경에 든 파일이면 거기서의 경로(저장소 기준). 누르면 미리보기 대신 그 창의 그 줄로 간다. */
  diff?: string;
  /** 읽을 파일은 없고 변경에만 있다 — 지웠거나, 이 폴더에 꺼내 두지 않은 브랜치의 것. */
  gone?: boolean;
}

/** `/api/reply-files` 의 답. */
export interface ReplyFiles {
  files: ReplyFileEntry[];
  /** 응답의 코드 상자에서 이 변경이 더한 줄을 옮겨 적은 줄들(응답 글의 줄 번호, 1부터). */
  added?: number[];
  /** 파일을 견준 변경이 이 세션이 읽고 있는 MR 의 것이면 그 번호. */
  mr?: number;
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
  /** 폴더의 파일이 아니라 이 MR 에 올라온 파일이다(`MR !12`). */
  of?: string;
}

const MAX_FILES = 64;

const TOKEN = /`([^`\n]+)`|(?<![\w\]])\[[^\]\n]+\]\(([^)\s]+)\)/g;

/**
 * 마크다운 본문에서 파일 경로를 추출한다: 인라인 코드, 로컬 링크, 코드 상자가 어느 파일의 것인지 적은 이름(상자 속의 코드는 보지 않는다).
 * 같은 정규화 경로는 처음 등장한 순서대로 한 번만 남긴다.
 */
export function extractReplyFiles(text: string): ReplyFileRef[] {
  if (!text) return [];
  const out = new Map<string, ReplyFileRef>();
  const add = (ref: ReplyFileRef | null | undefined): void => {
    if (ref && !out.has(ref.path) && out.size < MAX_FILES) out.set(ref.path, ref);
  };
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  for (let i = 0; i < lines.length && out.size < MAX_FILES; ) {
    const code = takeCode(lines, i);
    if (code) {
      for (const file of [code.box.file, ...code.box.rows.map((r) => r.file)]) add(file);
      i = code.next;
      continue;
    }
    for (const m of lines[i]!.matchAll(TOKEN)) add(parseFileRef(m[1] ?? m[2]!));
    i += 1;
  }
  return [...out.values()];
}

const ELIDED = /^(?:\.{3,}|…)$/;

/**
 * 줄여 적은 경로(`Foo.kt`, `app/.../Foo.kt`)를 저장소의 파일 하나로 맞춘다: 그대로 있는 것, 이 변경에 든 것 가운데 그렇게 끝나는 하나,
 * 저장소를 통틀어 그렇게 끝나는 하나 순. 여럿이 걸리면 어느 것인지 모르는 것이다 — 틀린 파일을 여느니 열지 않는다.
 */
export function pathIn(said: string, changed: readonly string[], tracked: readonly string[]): string | undefined {
  const parts = said.replace(/^(?:\.\/)+/, "").split("/");
  if (parts.includes("..") || ELIDED.test(parts.at(-1)!)) return undefined;
  const whole = parts.join("/");
  if (tracked.includes(whole) || changed.includes(whole)) return whole;
  const tail = `/${parts.at(-1)}`;
  const re = parts.some((p) => ELIDED.test(p)) ? new RegExp(`(?:^|/)${parts.map((p) => (ELIDED.test(p) ? ".+" : p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("/")}$`) : undefined;
  const ends = (p: string): boolean => (re ? p.endsWith(tail) && re.test(p) : p.endsWith(`/${whole}`));
  const own = changed.filter(ends);
  if (own.length > 0) return own.length === 1 ? own[0] : undefined;
  const all = tracked.filter(ends);
  return all.length === 1 ? all[0] : undefined;
}
