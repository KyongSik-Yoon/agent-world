// 세션이 MR 을 하는 일 단위로 나눈 답(shared/slices.ts)을 그 세션의 로그에서 알아본다.
//
// 나눈 답은 리뷰의 처음에 한 번 나오고, 그 뒤로 덩어리를 하나씩 묻고 답하는 이야기가 길게 이어진다. 그래서 마지막 응답이 아니라 마지막으로
// 나눈 답을 들고 있는다. 어느 MR 을 나눈 것인지도 함께 적어 둔다 — 다음 MR 로 넘어가면 앞의 덩어리는 맞지 않는다.
import { open } from "node:fs/promises";

import { type Slice, slicesIn } from "../shared/slices.ts";
import { type MrMark, MR_MARKS, MR_MAX_BACK, createMrScanner, findMrMark, maybeMrLine } from "./mr-mark.ts";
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
const MAX_BACK = MR_MAX_BACK;
const SLICE_MARKS = ["덩어리", "slice", "Slice", "chunk", "Chunk"].map((x) => Buffer.from(x));
const COMBINED_MARKS: readonly Buffer[] = [...MR_MARKS, ...SLICE_MARKS];
/** 번호를 단 표의 줄. 로그에는 줄바꿈이 `\n` 두 글자로 적힌다. */
const MAYBE = /\\n\|\s*\**1\**[\s.)|]/;

export interface FindMrAndSlicesOptions {
  /** 꼬리 창 앞의 MR 마크를 찾을지(기본 true). */
  wantMr?: boolean;
  /** 꼬리 창 앞의 슬라이스 답을 찾을지(기본 true). */
  wantSlices?: boolean;
  /** 꼬리 창 안에서 제목이나 상태만 본 MR(findMrMark 의 after 와 같다). */
  after?: MrMark;
  /** 꼬리 창 안의 미확정 슬라이스를 확정할 MR 을 같은 패스에서 함께 찾을지. */
  wantSettle?: boolean;
  /** 미확정 슬라이스의 seen MR(settleSlices 의 m.seen 과 같다). */
  settleAfter?: MrMark;
}

export interface MrAndSlicesResult {
  mark?: MrMark;
  slices?: SliceMark;
  settledMr?: MrMark;
}

/**
 * 단일 fd·단일 역방향 패스로 꼬리 창 앞 32MB 구간을 한 번만 읽어 MR 마크와 슬라이스(및 슬라이스 시점 이전의 MR)를 함께 추출한다.
 * 슬라이스 위치 이전에 이어지는 역방향 스캔에서 MR 마크를 그대로 추적하므로 3회째 재스캔을 없앤다.
 */
export async function findMrAndSlices(
  path: string,
  before: number,
  reader: LogReader<LogSummary>,
  opts: FindMrAndSlicesOptions = {},
): Promise<MrAndSlicesResult> {
  const wantMr = opts.wantMr ?? true;
  const wantSlices = opts.wantSlices ?? true;
  const wantSettle = opts.wantSettle ?? false;
  if ((!wantMr && !wantSlices && !wantSettle) || before <= 0) return {};

  const mrScanner = wantMr ? createMrScanner(opts.after) : undefined;
  const settleScanner = wantSettle ? createMrScanner(opts.settleAfter) : undefined;
  const sliceMrScanner = wantSlices ? createMrScanner(undefined) : undefined;
  let foundSlice: { pos: number; slice: SliceMark } | undefined;

  const floor = Math.max(0, before - MAX_BACK);
  const marks = wantSlices ? COMBINED_MARKS : MR_MARKS;
  const file = await open(path, "r");
  try {
    for await (const { pos, line } of markedLines(file, floor, before, marks, true)) {
      const needMrNow =
        (mrScanner !== undefined && !mrScanner.done) ||
        (settleScanner !== undefined && !settleScanner.done) ||
        (foundSlice !== undefined && sliceMrScanner !== undefined && !sliceMrScanner.done);
      const checkMr = needMrNow && maybeMrLine(line);
      const checkSlice = wantSlices && !foundSlice && MAYBE.test(line);
      if ((!checkMr && !checkSlice) || (reader.want && !reader.want(line))) continue;
      let s: LogSummary;
      try {
        s = reader.init();
        reader.feed(s, JSON.parse(line), pos);
      } catch {
        continue; // 쓰는 중이거나 잘린 줄.
      }
      if (checkMr) {
        if (mrScanner && !mrScanner.done) mrScanner.feed(s);
        if (settleScanner && !settleScanner.done) settleScanner.feed(s);
        // 슬라이스가 적힌 줄 자체보다 엄격히 앞선 줄만 해당 슬라이스의 MR 스캐너에 반영한다.
        if (foundSlice && pos < foundSlice.pos && sliceMrScanner && !sliceMrScanner.done) {
          sliceMrScanner.feed(s);
        }
      }
      if (checkSlice && s.slices) {
        foundSlice = { pos, slice: s.slices };
      }
      const mrReady = !mrScanner || mrScanner.done;
      const settleReady = !settleScanner || settleScanner.done;
      const sliceReady = !wantSlices || (foundSlice !== undefined && sliceMrScanner!.done);
      if (mrReady && settleReady && sliceReady) break;
    }

    // 슬라이스가 floor 근처에 있어 MR 이 floor 보다 더 앞([pos - 32MB, floor))에 놓인 경우만 같은 fd 로 이어서 찾는다.
    if (foundSlice && sliceMrScanner && !sliceMrScanner.done && floor > 0) {
      const sliceFloor = Math.max(0, foundSlice.pos - MAX_BACK);
      if (sliceFloor < floor) {
        for await (const { pos, line } of markedLines(file, sliceFloor, floor, MR_MARKS, true)) {
          if (!maybeMrLine(line) || (reader.want && !reader.want(line))) continue;
          try {
            const s = reader.init();
            reader.feed(s, JSON.parse(line), pos);
            sliceMrScanner.feed(s);
            if (sliceMrScanner.done) break;
          } catch {
            // 쓰는 중이거나 잘린 줄.
          }
        }
      }
    }
  } finally {
    await file.close();
  }

  const mark = mrScanner?.result();
  const settledMr = settleScanner?.result();
  const slices = foundSlice ? { ...foundSlice.slice, mr: sliceMrScanner!.result()?.id ?? null } : undefined;
  return {
    ...(mark ? { mark } : {}),
    ...(slices ? { slices } : {}),
    ...(settledMr ? { settledMr } : {}),
  };
}

/** 꼬리 창(before 부터) 앞에서 마지막으로 덩어리를 나눈 답과, 그것이 어느 MR 의 것인지. */
export async function findSlices(path: string, before: number, reader: LogReader<LogSummary>): Promise<SliceMark | undefined> {
  return (await findMrAndSlices(path, before, reader, { wantMr: false, wantSlices: true })).slices;
}
