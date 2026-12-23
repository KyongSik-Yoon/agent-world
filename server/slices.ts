// 세션이 MR 을 하는 일 단위로 나눈 답(shared/slices.ts)을 그 세션의 로그에서 알아본다.
//
// 나눈 답은 리뷰의 처음에 한 번 나오고, 그 뒤로 덩어리를 하나씩 묻고 답하는 이야기가 길게 이어진다. 그래서 마지막 응답이 아니라 마지막으로
// 나눈 답을 들고 있는다. 어느 MR 을 나눈 것인지도 함께 적어 둔다 — 다음 MR 로 넘어가면 앞의 덩어리는 맞지 않는다.
import { open } from "node:fs/promises";

import { type Slice, slicesIn } from "../shared/slices.ts";
import { type MrMark, findMrMark } from "./mr-mark.ts";
import type { LogSummary } from "./summary.ts";
import { type LogReader, markedLines } from "./tail.ts";

export interface SliceMark {
  /** 그 답이 로그에 적힌 시각(ISO 글). */
  at: string;
  items: Slice[];
  /** 그때 읽고 있던 MR. 없었으면(폴더의 변경을 나눴다) null, 아직 가리지 않았으면 undefined. */
  mr?: number | null;
  /** 그때까지 제목이나 상태만 본 MR — 읽고 있던 것이 꼬리 창 안에 없을 때 쓴다. */
  seen?: MrMark;
}

/** 응답 하나가 덩어리를 나눈 것이면 적어 둔다. */
export function noteSlices(s: LogSummary, text: string, at: string): void {
  const items = slicesIn(text);
  if (!items) return;
  // 번호 없이 리뷰를 부르고 MR 을 보지 않았으면 폴더의 변경을 나눈 것이다. 앞서 읽던 MR 의 것이 아니다.
  const mr = s.mrAsked ? null : s.mr?.id;
  s.slices = { at, items, ...(mr === undefined ? { seen: s.mrSeen } : { mr }) };
}

/** 꼬리 창(start 부터) 안의 답이 어느 MR 을 나눈 것인지 아직 모르면 창 앞에서 찾아 적는다. */
export async function settleSlices(m: SliceMark, path: string, start: number, reader: LogReader<LogSummary>): Promise<void> {
  if (m.mr !== undefined) return;
  const found = start > 0 ? await findMrMark(path, start, reader, m.seen) : undefined;
  m.mr = (found && !found.glance ? found : (m.seen ?? found))?.id ?? null;
}

/** 꼬리 창 앞을 거슬러 찾을 한도. 읽고 있는 MR 을 찾는 것(mr-mark.ts)과 같다. */
const MAX_BACK = 32 * 1024 * 1024;
const MARKS = ["덩어리", "slice", "Slice", "chunk", "Chunk"].map((x) => Buffer.from(x));
/** 번호를 단 표의 줄. 로그에는 줄바꿈이 `\n` 두 글자로 적힌다. */
const MAYBE = /\\n\|\s*\**1\**[\s.)|]/;

/** 꼬리 창(before 부터) 앞에서 마지막으로 덩어리를 나눈 답과, 그것이 어느 MR 의 것인지. */
export async function findSlices(path: string, before: number, reader: LogReader<LogSummary>): Promise<SliceMark | undefined> {
  const file = await open(path, "r");
  try {
    for await (const { pos, line } of markedLines(file, Math.max(0, before - MAX_BACK), before, MARKS, true)) {
      if (!MAYBE.test(line) || (reader.want && !reader.want(line))) continue;
      try {
        const s = reader.init();
        reader.feed(s, JSON.parse(line), pos);
        if (s.slices) return { ...s.slices, mr: (await findMrMark(path, pos, reader))?.id ?? null };
      } catch {
        // 쓰는 중이거나 잘린 줄.
      }
    }
    return undefined;
  } finally {
    await file.close();
  }
}
