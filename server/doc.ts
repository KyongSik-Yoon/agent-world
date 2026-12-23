// desk-look 이 터미널 옆 미리보기 패널에 띄운 마크다운 문서를 찾아 읽는다.
//
// desk-look 은 Claude 가 한 턴에 새로 쓴 .md 를 턴이 끝날 때 옆 패널에 펼치고(Write, 맨 위 대화, `.claude/` 밖),
// Claude 가 `preview` 도구를 부르면 그 문서를 연다. 그 패널은 터미널 안의 그림이라 월드에서는 굴릴 수도 읽을 수도 없다.
// 어느 문서인지는 세션 로그의 그 도구 호출에 남으므로, 로그를 읽을 때 경로만 기억하고(summary 의 doc) 화면이 열 때
// 파일을 읽어 준다. 다음 문서가 올 때까지 남긴다 — 문서를 받고 한두 번 되물은 뒤에 읽는 일이 흔하다.
//
// desk-look 이 없는 세션의 Write 는 문서로 치지 않는다(패널이 뜨지 않았다). 있는지는 그 세션 로그의 MCP 안내 행
// (attachment.type "mcp_instructions_delta" 의 addedNames)으로 안다 — 설정 파일은 세션마다 다른 것을 말해 주지 않는다.
import { open, readFile, realpath, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";

import { isRecord, str } from "./summary.ts";
import { type FileHandle, markedLines } from "./tail.ts";

export const PREVIEW_TOOL = "mcp__desk-look__preview";
const DESK_LOOK = "desk-look";

/** 이보다 큰 문서는 읽지 않는다 — 이 길은 휴대폰에서도 닿는다. */
const MAX_DOC_BYTES = 512 * 1024;
const MARKDOWN = /\.(md|markdown|mdx)$/i;
/** Claude 가 스스로 쓰는 파일(메모리·설정·스킬·플랜)은 desk-look 도 저절로 열지 않는다. */
const PRIVATE = /(^|\/)\.claude\//;
/** Sakana 내부 설정·세션·스킬·의존성 폴더의 마크다운은 문서 카드로 띄우지 않는다. */
const SAKANA_PRIVATE = /(^|\/)(?:\.(?:sakana|claude|agents|git)|node_modules)\//;
const PATCH_TARGET = /^\*\*\* (?:Add File|Update File|Move to):[ \t]+(.+)$/gm;

/** 패널에 뜬 문서. */
export interface DocMark {
  /** 절대 경로. */
  path: string;
  /** 그 호출이 로그에 적힌 시각(ISO 글). */
  at: string;
  /** preview 도구로 열었다 — 그 호출이 곧 이 세션에 desk-look 이 있다는 증거다. */
  shown?: boolean;
}

/** 도구 호출이 문서를 패널에 띄우는 것이면 그 문서. 결과 행이 성공으로 와야 띄운 것이다. */
export function docOfCall(name: string, input: unknown, cwd: string | undefined, at: string): DocMark | undefined {
  if (!isRecord(input)) return undefined;
  if (name === PREVIEW_TOOL) {
    const path = str(input.path);
    // 상대 경로는 작업 폴더 기준이다(도구 설명). 어디 기준인지 모르면 받지 않는다.
    if (!path || !MARKDOWN.test(path) || (!path.startsWith("/") && !cwd)) return undefined;
    return { path: resolve(cwd ?? "/", path), at, shown: true };
  }
  if (name !== "Write") return undefined;
  const path = str(input.file_path);
  return path && path.startsWith("/") && MARKDOWN.test(path) && !PRIVATE.test(path) ? { path: resolve(path), at } : undefined;
}

/**
 * Sakana Code 도구 호출이 마크다운 문서를 새로 쓰거나 고치는 것이면 그 문서를 반환한다.
 * `apply_patch` 의 상대 경로는 로그 행에 cwd 가 없어 그대로 남기고, world.ts 에서 프로젝트 폴더 기준으로 풀어 쓴다.
 */
export function sakanaDocOfCall(name: string, input: unknown, at: string): DocMark | undefined {
  if (name === PREVIEW_TOOL && isRecord(input)) {
    const path = str(input.path)?.trim();
    return path && MARKDOWN.test(path) ? { path, at, shown: true } : undefined;
  }
  if (name === "apply_patch") {
    const patch = typeof input === "string" ? input : isRecord(input) ? (str(input.input) ?? str(input.patch)) : undefined;
    if (!patch) return undefined;
    let picked: string | undefined;
    PATCH_TARGET.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = PATCH_TARGET.exec(patch)) !== null) {
      const path = m[1]!.trim();
      if (path && MARKDOWN.test(path) && !SAKANA_PRIVATE.test(path)) picked = path;
    }
    return picked ? { path: picked, at, shown: true } : undefined;
  }
  if (name === "write_file" || name === "edit_file" || name === "create_file") {
    if (!isRecord(input)) return undefined;
    const path = (str(input.path) ?? str(input.file_path))?.trim();
    return path && MARKDOWN.test(path) && !SAKANA_PRIVATE.test(path) ? { path, at, shown: true } : undefined;
  }
  return undefined;
}

/** 첨부 행이 이 세션에 desk-look 이 붙었다고 알리는가. */
export function announcesDeskLook(attachment: unknown): boolean {
  if (!isRecord(attachment) || !Array.isArray(attachment.addedNames)) return false;
  if (attachment.type === "mcp_instructions_delta") return attachment.addedNames.includes(DESK_LOOK);
  return attachment.type === "deferred_tools_delta" && attachment.addedNames.includes(PREVIEW_TOOL);
}

/** 링크를 따라간 실제 파일과 고쳐진 시각. 마크다운 파일이 아니거나 없거나 너무 크면 undefined. */
async function fileOf(path: string): Promise<{ real: string; at: number } | undefined> {
  try {
    const real = await realpath(path);
    // 링크가 가리키는 곳도 마크다운이어야 한다 — `x.md` 라는 이름의 링크로 다른 파일을 읽히지 않는다.
    if (!MARKDOWN.test(real)) return undefined;
    const info = await stat(real);
    return info.isFile() && info.size <= MAX_DOC_BYTES ? { real, at: Math.round(info.mtimeMs) } : undefined;
  } catch {
    return undefined;
  }
}

/** 문서가 마지막으로 고쳐진 시각(ms). 지워졌거나 읽을 수 없는 것이면 undefined. */
export async function docMtime(path: string): Promise<number | undefined> {
  return (await fileOf(path))?.at;
}

export interface DocText {
  /** 파일 이름. */
  name: string;
  text: string;
  /** 고쳐진 시각(ms). */
  at: number;
}

/** path 는 로그의 도구 호출에서 뽑은 것(docOfCall)이어야 한다 — 화면이 보낸 경로를 읽지 않는다. */
export async function readDoc(path: string): Promise<DocText | undefined> {
  const file = await fileOf(path);
  if (!file) return undefined;
  try {
    return { name: basename(path), text: await readFile(file.real, "utf8"), at: file.at };
  } catch {
    return undefined;
  }
}

/** 꼬리 창 앞을 거슬러 찾을 한도(리뷰 보고와 같다 — server/review.ts). 그보다 오래된 문서는 다시 띄운 서버에서는 놓는다. */
const MAX_BACK = 8 * 1024 * 1024;
/** 호출 뒤로 그 결과 행을 찾는 한도. 결과는 대개 바로 다음 줄이다. */
const MAX_RESULT = 2 * 1024 * 1024;
/** desk-look 을 알리는 행을 로그 머리에서 찾는 한도. 실제 로그에서는 2.1MB 안에 있었다(이어 받은 세션이 가장 깊다). */
const MAX_HEAD = 16 * 1024 * 1024;

function parse(line: string): Record<string, unknown> | undefined {
  try {
    const row: unknown = JSON.parse(line);
    return isRecord(row) ? row : undefined;
  } catch {
    return undefined; // 쓰는 중이거나 잘린 줄.
  }
}

/** 대화 행이 아닌 부기 행(`{"type":"api-request-blob"` 따위)은 수백 KB 라 풀지 않는다 — 대화가 통째로 인용돼 표시가 걸린다. */
const BOOKKEEPING = '{"type":"';
export const DOC_CALL_MARKS: readonly Buffer[] = [Buffer.from('"name":"Write"'), Buffer.from(`"name":"${PREVIEW_TOOL}"`)];

/** 그 호출의 결과 행이 성공으로 왔는가. 아직 오지 않았거나 한도 밖이면 아니다. */
async function succeeded(file: FileHandle, after: number, size: number, id: string): Promise<boolean> {
  for await (const { line } of markedLines(file, after, Math.min(size, after + MAX_RESULT), [Buffer.from(`"${id}"`)], false)) {
    if (line.startsWith(BOOKKEEPING)) continue;
    const row = parse(line);
    const content = row && row.type === "user" && row.isSidechain !== true && isRecord(row.message) && Array.isArray(row.message.content) ? row.message.content : [];
    const result = content.find((p) => isRecord(p) && p.type === "tool_result" && p.tool_use_id === id);
    if (isRecord(result)) return result.is_error !== true;
  }
  return false;
}

/** 단일 줄에서 성공한 문서 호출(Write·preview)을 찾는다(findReviewAndDoc 단일 패스 통합과 공유한다). */
export async function matchDocInLine(
  file: FileHandle,
  size: number,
  pos: number,
  line: string,
  parsed?: Record<string, unknown>,
): Promise<DocMark | undefined> {
  if (line.startsWith(BOOKKEEPING)) return undefined;
  if (!line.includes('"name":"Write"') && !line.includes(`"name":"${PREVIEW_TOOL}"`)) return undefined;
  const row = parsed ?? parse(line);
  // 대화에 인용된 같은 글자열이 아니라 맨 위 세션의 도구 호출 행인지 본다.
  if (!row || row.type !== "assistant" || row.isSidechain === true || !isRecord(row.message) || !Array.isArray(row.message.content)) return undefined;
  const at = str(row.timestamp) ?? "";
  const cwd = str(row.cwd);
  const after = pos + Buffer.byteLength(line) + 1;
  // 한 행에 호출이 여럿이면 뒤엣것이 나중에 뜬 문서다.
  for (const part of [...row.message.content].reverse()) {
    const id = isRecord(part) && part.type === "tool_use" ? str(part.id) : undefined;
    const mark = id && isRecord(part) ? docOfCall(str(part.name) ?? "", part.input, cwd, at) : undefined;
    if (id && mark && (await succeeded(file, after, size, id))) return mark;
  }
  return undefined;
}

/**
 * 꼬리 창(before 부터) 앞에 놓인 마지막 문서. 서버를 다시 띄우면 꼬리 창은 마지막 지시까지만 읽으므로, 그 앞 턴에 뜬
 * 문서는 이것으로 찾는다. 실패한 호출(읽지 않고 쓴 Write, 거절된 preview)은 건너 더 앞을 본다.
 */
export async function findDoc(path: string, before: number): Promise<DocMark | undefined> {
  const file = await open(path, "r");
  try {
    const size = (await file.stat()).size;
    for await (const { pos, line } of markedLines(file, Math.max(0, before - MAX_BACK), before, DOC_CALL_MARKS, true)) {
      const mark = await matchDocInLine(file, size, pos, line);
      if (mark) return mark;
    }
    return undefined;
  } finally {
    await file.close();
  }
}

const LOOK_MARKS = [Buffer.from('"mcp_instructions_delta"'), Buffer.from('"deferred_tools_delta"')];

/** 꼬리 창(before 부터) 앞에서 이 세션에 desk-look 이 붙었다고 알린 행이 있는가. 그 행은 세션을 시작할 때 로그 머리에 적힌다. */
export async function deskLookIn(path: string, before: number): Promise<boolean> {
  const file = await open(path, "r");
  try {
    for await (const { line } of markedLines(file, 0, Math.min(before, MAX_HEAD), LOOK_MARKS, false)) {
      if (line.startsWith(BOOKKEEPING)) continue;
      const row = parse(line);
      if (row && row.isSidechain !== true && announcesDeskLook(row.attachment)) return true;
    }
    return false;
  } finally {
    await file.close();
  }
}

const SAKANA_CALL_MARKS = [
  Buffer.from('"apply_patch"'),
  Buffer.from('"write_file"'),
  Buffer.from('"edit_file"'),
  Buffer.from('"create_file"'),
  Buffer.from(`"${PREVIEW_TOOL}"`),
];

function sakanaArgs(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function sakanaIso(ts: unknown): string {
  if (typeof ts === "number" && Number.isFinite(ts) && ts > 0) return new Date(ts).toISOString();
  return str(ts) ?? "";
}

function isSakanaBeforeCall(line: string): boolean {
  return line.length >= 4096 && line.slice(0, 160).includes('"point":"model.before_call"');
}

async function sakanaSucceeded(file: FileHandle, after: number, size: number, id: string): Promise<boolean> {
  for await (const { line } of markedLines(file, after, Math.min(size, after + MAX_RESULT), [Buffer.from(`"${id}"`)], false)) {
    if (isSakanaBeforeCall(line)) continue;
    const row = parse(line);
    if (row && row.type === "message" && row.role === "tool" && row.tool_call_id === id) {
      return !((typeof row.exit_code === "number" && row.exit_code !== 0) || row.is_error === true);
    }
  }
  return false;
}

/** 꼬리 창(before 부터) 앞에 놓인 Sakana 세션의 마지막 마크다운 문서. */
export async function findSakanaDoc(path: string, before: number): Promise<DocMark | undefined> {
  const file = await open(path, "r");
  try {
    const size = (await file.stat()).size;
    for await (const { pos, line } of markedLines(file, Math.max(0, before - MAX_BACK), before, SAKANA_CALL_MARKS, true)) {
      if (isSakanaBeforeCall(line)) continue;
      const row = parse(line);
      if (!row || row.type !== "message" || row.role !== "assistant" || !Array.isArray(row.tool_calls)) continue;
      const at = sakanaIso(row.ts);
      const after = pos + Buffer.byteLength(line) + 1;
      for (const tc of [...row.tool_calls].reverse()) {
        if (!isRecord(tc)) continue;
        const id = str(tc.id);
        if (!id) continue;
        const fn = isRecord(tc.function) ? tc.function : undefined;
        const name = str(fn?.name) ?? str(tc.name) ?? "";
        const input = sakanaArgs(fn?.arguments ?? tc.arguments ?? tc.input);
        const mark = sakanaDocOfCall(name, input, at);
        if (mark && (await sakanaSucceeded(file, after, size, id))) return mark;
      }
    }
    return undefined;
  } finally {
    await file.close();
  }
}
