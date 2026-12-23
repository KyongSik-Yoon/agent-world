// 마지막 응답 글에서 파일 경로·로컬 링크를 뽑고 정규화한다 — 서버와 웹이 같은 규칙을 쓴다.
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

const MAX_FILES = 64;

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
