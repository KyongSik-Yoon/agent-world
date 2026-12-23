// desk-review 가 남긴 리뷰 보고를 읽는다.
//
// desk-review 의 simplify-review 는 마지막 보고를 `mcp__desk-review__review_report` 도구 호출로 넘긴다. 그 입력(한 줄 결론,
// 항목마다 단계·상태·파일·줄·이유·처리)이 세션 로그에 그대로 남으므로, 터미널 옆 패널을 열지 않고도 화면이 그 보고를
// 따로 그릴 수 있다. 서버는 보고를 들고 있지 않는다 — 로그를 읽을 때 그 호출이 놓인 줄의 위치만 기억하고(summary 의
// review), 화면이 열 때 그 한 줄만 다시 읽어 다듬는다.
import { open } from "node:fs/promises";
import { isAbsolute, relative } from "node:path";

import { REVIEW_FIX_MARKS, type ReviewItem, type ReviewReport } from "../shared/types.ts";
import { DOC_CALL_MARKS, type DocMark, matchDocInLine } from "./doc.ts";
import { clip, isRecord, str, type LogSummary } from "./summary.ts";
import { type FileHandle, type LogReader, markedLines, readLineAt } from "./tail.ts";

export const REVIEW_TOOL = "mcp__desk-review__review_report";

/** 이 길은 휴대폰에서도 닿는다 — 보고가 아무리 커도 화면에 보내는 양을 묶어 둔다. */
const MAX_ITEMS = 300;
const MAX_TEXT = 4000;

const STATUSES: Record<ReviewItem["stage"], readonly ReviewItem["status"][]> = {
  simplify: ["fixed", "skipped"],
  review: ["fixed", "found", "dismissed"],
};

/** 로그에서 리뷰 보고가 놓인 자리. 그 줄의 바이트 위치와 도구 호출 id 로 다시 찾는다. */
export interface ReviewMark {
  pos: number;
  id: string;
  /** 그 행의 시각(로그에 적힌 ISO 글). */
  at: string;
  /** 그 뒤에 월드의 '고치게 하기' 지시가 갔다. */
  sent?: boolean;
}

function item(raw: unknown, cwd: string | undefined): ReviewItem | undefined {
  if (!isRecord(raw)) return undefined;
  const stage = raw.stage === "simplify" || raw.stage === "review" ? raw.stage : undefined;
  const status = stage && (STATUSES[stage] as readonly unknown[]).includes(raw.status) ? (raw.status as ReviewItem["status"]) : undefined;
  const file = str(raw.file);
  const line = typeof raw.line === "number" && Number.isInteger(raw.line) && raw.line > 0 ? raw.line : undefined;
  if (!stage || !status || !file || !line) return undefined;
  // 작업 폴더 안의 절대 경로는 그 기준으로 줄인다 — 좁은 화면에서 경로 앞머리가 이름을 밀어낸다.
  const rel = cwd && isAbsolute(file) ? relative(cwd, file) : "";
  const out: ReviewItem = { stage, status, file: rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : file, line, reason: clip(str(raw.reason) ?? "", MAX_TEXT) };
  const resolution = str(raw.resolution);
  if (resolution && stage === "review" && status !== "dismissed") out.resolution = clip(resolution, MAX_TEXT);
  return out;
}

/** 로그의 한 행에서 그 id 의 review_report 호출을 찾아 다듬는다. 행이 바뀌었거나(파일이 다시 쓰였다) 모양이 틀리면 undefined. */
export function reviewFromRow(row: unknown, mark: ReviewMark): ReviewReport | undefined {
  if (!isRecord(row) || row.timestamp !== mark.at || !isRecord(row.message) || !Array.isArray(row.message.content)) return undefined;
  const call = row.message.content.find((p) => isRecord(p) && p.type === "tool_use" && p.id === mark.id && p.name === REVIEW_TOOL);
  const input = isRecord(call) && isRecord(call.input) ? call.input : undefined;
  const summary = input && str(input.summary);
  if (!input || !summary || !Array.isArray(input.items)) return undefined;
  const cwd = str(row.cwd);
  const items = input.items
    .slice(0, MAX_ITEMS)
    .map((raw) => item(raw, cwd))
    .filter((x) => x !== undefined);
  const unverified = str(input.unverified)?.trim();
  const next = str(input.next)?.trim();
  return {
    summary: clip(summary.trim(), MAX_TEXT),
    items,
    ...(unverified ? { unverified: clip(unverified, MAX_TEXT) } : {}),
    ...(next ? { next: clip(next, MAX_TEXT) } : {}),
    at: Date.parse(mark.at),
  };
}

export async function readReview(path: string, mark: ReviewMark): Promise<ReviewReport | undefined> {
  const line = await readLineAt(path, mark.pos).catch(() => undefined);
  if (line === undefined) return undefined;
  try {
    return reviewFromRow(JSON.parse(line), mark);
  } catch {
    return undefined;
  }
}

/**
 * 꼬리 창 앞을 거슬러 찾을 한도. 그보다 오래된 보고는 다시 띄운 서버에서는 놓는다. 비용은 읽는 바이트에 비례한다(페이지
 * 캐시에서 32MB 를 읽는 데 70~80ms, 글자 찾기는 1ms 안). 실제 로그에서 보고는 꼬리 창 앞 5.6MB 안에 있었다.
 */
const MAX_SCAN = 8 * 1024 * 1024;
/** 보고 뒤로 결과 행과 '고치게 하기' 지시를 찾는 한도. 꼬리 창(최대 수 MB)과 위 한도를 함께 덮는다. */
const MAX_AFTER = 24 * 1024 * 1024;
const CALL_MARK = Buffer.from(`"${REVIEW_TOOL}"`);

function isReviewCallRow(row: unknown): boolean {
  return (
    isRecord(row) &&
    row.type === "assistant" &&
    row.isSidechain !== true &&
    isRecord(row.message) &&
    Array.isArray(row.message.content) &&
    row.message.content.some((p) => isRecord(p) && p.type === "tool_use" && p.name === REVIEW_TOOL)
  );
}

async function resolveReviewCall(
  file: FileHandle,
  size: number,
  call: { pos: number; line: string; row: unknown },
  reader: LogReader<LogSummary>,
): Promise<ReviewMark | undefined> {
  const s = reader.init();
  reader.feed(s, call.row, call.pos);
  const id = s.reviewCall?.id;
  if (!id) return undefined;
  // 보고 뒤로는 그 호출의 결과 행과 '고치게 하기' 지시만 markedLines 로 차례대로 다시 읽는다.
  const after = call.pos + Buffer.byteLength(call.line) + 1;
  const limit = Math.min(after + MAX_AFTER, size);
  const marks = [`"${id}"`, ...REVIEW_FIX_MARKS].map((m) => Buffer.from(m));
  for await (const { pos, line } of markedLines(file, after, limit, marks, false)) {
    try {
      reader.feed(s, JSON.parse(line), pos);
    } catch {
      // 쓰는 중인 줄.
    }
  }
  return s.review;
}

export interface ReviewAndDocResult {
  review?: ReviewMark;
  doc?: DocMark;
}

/**
 * 단일 fd·단일 8MB 역방향 패스로 꼬리 창 앞의 리뷰 보고와 desk-look 문서를 함께 찾는다.
 * 기존 findReview·findDoc 을 각각 두 번 열던 중복 I/O 를 1회로 합치고, markedLines 를 써 O(N²) Buffer.concat 을 제거한다.
 */
export async function findReviewAndDoc(
  path: string,
  before: number,
  reader: LogReader<LogSummary>,
  opts: { review?: boolean; doc?: boolean } = {},
): Promise<ReviewAndDocResult> {
  const wantReview = opts.review ?? true;
  const wantDoc = opts.doc ?? true;
  if ((!wantReview && !wantDoc) || before <= 0) return {};

  const file = await open(path, "r");
  try {
    const size = (await file.stat()).size;
    const floor = Math.max(0, before - MAX_SCAN);
    const marks: Buffer[] = [];
    if (wantReview) marks.push(CALL_MARK);
    if (wantDoc) marks.push(...DOC_CALL_MARKS);

    let reviewCall: { pos: number; line: string; row: unknown } | undefined;
    let docFound: DocMark | undefined;

    for await (const { pos, line } of markedLines(file, floor, before, marks, true)) {
      let parsed: unknown;
      let hasParsed = false;
      const parseOnce = (): unknown => {
        if (!hasParsed) {
          hasParsed = true;
          try {
            parsed = JSON.parse(line);
          } catch {
            parsed = undefined; // 잘린 줄.
          }
        }
        return parsed;
      };

      if (wantReview && !reviewCall && line.includes(`"${REVIEW_TOOL}"`)) {
        const row = parseOnce();
        // 대화에 인용된 같은 글자열이 아니라 맨 위 세션의 도구 호출 행인지 본다.
        if (isReviewCallRow(row)) reviewCall = { pos, line, row };
      }

      if (wantDoc && !docFound) {
        const row = hasParsed && isRecord(parsed) ? parsed : undefined;
        docFound = await matchDocInLine(file, size, pos, line, row);
      }

      if ((!wantReview || reviewCall) && (!wantDoc || docFound)) break;
    }

    const review = reviewCall ? await resolveReviewCall(file, size, reviewCall, reader) : undefined;
    return {
      ...(review ? { review } : {}),
      ...(docFound ? { doc: docFound } : {}),
    };
  } finally {
    await file.close();
  }
}

/**
 * 꼬리 창(before 부터) 앞에 놓인 마지막 리뷰 보고. 서버를 다시 띄우면 꼬리 창은 마지막 지시까지만 읽으므로, 그 앞의 보고는
 * 이것으로 찾는다. 로그를 JSON 으로 풀면 몇 MB 에 수백 ms 가 들어, 바이트에서 글자로 찾고 걸린 줄만 푼다.
 * 찾은 보고 뒤의 줄 가운데 그 호출의 결과(거절됐는지)와 월드의 '고치게 하기' 지시만 같은 리더로 다시 읽어 상태를 맞춘다.
 */
export async function findReview(path: string, before: number, reader: LogReader<LogSummary>): Promise<ReviewMark | undefined> {
  return (await findReviewAndDoc(path, before, reader, { review: true, doc: false })).review;
}
