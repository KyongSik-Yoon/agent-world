// 줄 단위 JSON 로그를 꼬리부터 읽고, 그 뒤로는 덧붙은 바이트만 읽는다.
//
// 처음 읽을 때 고정 크기 꼬리만 보면 안 된다: 하네스 로그에는 수백 KB 짜리 행(시스템 프롬프트
// 스냅샷, 요청 블롭)이 끼어 있어서 꼬리 창 안에 쓸 만한 행이 하나도 없을 수 있다. 그래서 요약이
// "준비됨"이 될 때까지 창을 키워가며 다시 읽는다.
import { open, stat } from "node:fs/promises";

const FIRST_WINDOW = 384 * 1024;
const MAX_WINDOW = 48 * 1024 * 1024;
const NEWLINE = 0x0a;

export interface LogReader<S> {
  /** 빈 요약. */
  init(): S;
  /** 이 줄을 JSON 으로 풀 가치가 있는지 — 큰 행을 파싱 전에 걸러낸다. */
  want?(line: string): boolean;
  /** 한 행을 요약에 반영한다. pos 는 그 행이 파일에서 시작하는 바이트 위치다(원문을 다시 읽을 때 쓴다). */
  feed(state: S, row: unknown, pos: number): void;
  /** 처음 읽을 때, 이 요약이면 꼬리 창을 더 키우지 않아도 되는지. */
  ready(state: S): boolean;
}

export type FileHandle = Awaited<ReturnType<typeof open>>;

export async function readRangeFrom(handle: FileHandle, start: number, end: number): Promise<Buffer> {
  const length = Math.max(0, end - start);
  const buf = Buffer.allocUnsafe(length);
  if (length === 0) return buf;
  let got = 0;
  while (got < length) {
    const { bytesRead } = await handle.read(buf, got, length - got, start + got);
    if (bytesRead === 0) break;
    got += bytesRead;
  }
  return got === length ? buf : buf.subarray(0, got);
}

/** pos 가 파일의 유효한 줄 시작(0 이거나 직전 바이트가 개행)인지 확인한다. */
export async function isLineStart(path: string, pos: number): Promise<boolean> {
  if (!Number.isInteger(pos) || pos < 0) return false;
  if (pos === 0) return true;
  const handle = await open(path, "r");
  try {
    const buf = Buffer.allocUnsafe(1);
    const { bytesRead } = await handle.read(buf, 0, 1, pos - 1);
    return bytesRead === 1 && buf[0] === NEWLINE;
  } finally {
    await handle.close();
  }
}

async function readRange(path: string, start: number, end: number): Promise<Buffer> {
  if (end <= start) return Buffer.allocUnsafe(0);
  const handle = await open(path, "r");
  try {
    return await readRangeFrom(handle, start, end);
  } finally {
    await handle.close();
  }
}

const LINE_CHUNK = 64 * 1024;
/** 원문을 다시 읽을 때 한 줄의 상한. 이보다 긴 줄은 읽지 않는다(활동 하나를 보려고 서버가 큰 덩어리를 들지 않게). */
const MAX_LINE = 8 * 1024 * 1024;

/** pos 에서 시작하는 한 줄(줄바꿈 앞까지). 줄이 끝나지 않았거나 너무 길면 undefined. */
export async function readLineAt(path: string, pos: number): Promise<string | undefined> {
  const handle = await open(path, "r");
  try {
    const parts: Buffer[] = [];
    let got = 0;
    while (got < MAX_LINE) {
      const buf = Buffer.allocUnsafe(LINE_CHUNK);
      const { bytesRead } = await handle.read(buf, 0, LINE_CHUNK, pos + got);
      if (bytesRead === 0) return undefined;
      const nl = buf.subarray(0, bytesRead).indexOf(NEWLINE);
      if (nl !== -1) {
        parts.push(buf.subarray(0, nl));
        return Buffer.concat(parts).toString("utf8");
      }
      parts.push(buf.subarray(0, bytesRead));
      got += bytesRead;
    }
    return undefined;
  } finally {
    await handle.close();
  }
}

const SCAN_CHUNK = 2 * 1024 * 1024;

/**
 * [from, to) 에서 marks 가운데 하나를 품은 줄을 차례로 내준다(back 이면 뒤에서부터). pos 는 그 줄이 파일에서 시작하는 자리.
 * 로그를 JSON 으로 풀면 몇 MB 에 수백 ms 가 들어, 바이트에서 글자로 찾고 걸린 줄만 내준다. 범위 끝에 걸쳐 잘린 줄은
 * 내주지 않는다(to 가 줄 끝이면 잘리지 않는다).
 */
export async function* markedLines(file: FileHandle, from: number, to: number, marks: readonly Buffer[], back: boolean): AsyncGenerator<{ pos: number; line: string }> {
  /** 덩어리 끝에서 줄이 잘려 다음 덩어리로 넘긴 조각과, 그 조각이 파일에서 시작하는 자리. */
  let carry: Buffer = Buffer.alloc(0);
  let edge = back ? to : from;
  while (back ? edge > from : edge < to) {
    const start = back ? Math.max(from, edge - SCAN_CHUNK) : edge;
    const end = back ? edge : Math.min(to, edge + SCAN_CHUNK);
    const chunk = await readRangeFrom(file, start, end);
    if (chunk.length < end - start && !back) to = start + chunk.length; // 파일이 그보다 짧다.
    const buf = back ? (carry.length ? Buffer.concat([chunk, carry]) : chunk) : carry.length ? Buffer.concat([carry, chunk]) : chunk;
    const base = back ? start : start - carry.length;
    // 온전한 줄들의 범위: 거슬러 읽을 때는 첫 줄의 머리가, 앞으로 읽을 때는 끝 줄의 꼬리가 다음 덩어리에 있을 수 있다.
    const last = back ? start === from : end >= to;
    const lo = back && !last ? buf.indexOf(NEWLINE) + 1 : 0;
    const hi = !back && !last ? buf.lastIndexOf(NEWLINE) + 1 : buf.length;
    if ((back && !last && lo === 0) || (!back && !last && hi === 0)) {
      // 줄바꿈이 하나도 없다 — 줄 하나가 덩어리보다 길다. 통째로 넘겨 이어 붙인다.
      carry = buf;
      edge = back ? start : end;
      continue;
    }
    const starts = new Set<number>();
    for (const mark of marks) {
      for (let at = buf.indexOf(mark, lo); at >= 0 && at < hi; ) {
        const head = buf.lastIndexOf(NEWLINE, at) + 1;
        const tail = buf.indexOf(NEWLINE, at);
        if (head >= lo) starts.add(head);
        // 같은 줄의 다음 표시는 건너뛴다.
        at = tail < 0 ? -1 : buf.indexOf(mark, tail + 1);
      }
    }
    for (const head of [...starts].sort((a, b) => (back ? b - a : a - b))) {
      const tail = buf.indexOf(NEWLINE, head);
      yield { pos: base + head, line: buf.toString("utf8", head, tail < 0 || tail > hi ? hi : tail) };
    }
    carry = back ? buf.subarray(0, lo) : buf.subarray(hi);
    edge = back ? start : end;
  }
}

export class TailedLog<S> {
  state: S;
  size = 0;
  mtimeMs = 0;
  /** 마지막으로 다 읽은 줄의 끝(바이트). */
  private offset = 0;
  /** 처음부터 새로 읽은 횟수와, 그때 꼬리 창이 시작한 자리. 창 앞에 있던 것을 따로 찾아 보탤 때 쓴다. */
  loads = 0;
  start = 0;
  private loaded = false;
  /** 마지막으로 볼 때 파일이 그 자리에 없었다 — 지워졌거나 다른 폴더로 옮겨졌다. */
  gone = false;

  constructor(
    readonly path: string,
    private readonly reader: LogReader<S>,
  ) {
    this.state = reader.init();
  }

  /** base: bytes 의 첫 바이트가 파일에서 놓인 위치. 유효한 JSON 행을 위치와 함께 모아 돌려준다. */
  private parseBytes(bytes: Buffer, base: number): Array<{ row: unknown; pos: number }> {
    const rows: Array<{ row: unknown; pos: number }> = [];
    let from = 0;
    while (from < bytes.length) {
      let nl = bytes.indexOf(NEWLINE, from);
      if (nl === -1) nl = bytes.length;
      if (nl > from) {
        const line = bytes.toString("utf8", from, nl);
        if (!this.reader.want || this.reader.want(line)) {
          try {
            rows.push({ row: JSON.parse(line), pos: base + from });
          } catch {
            // 쓰는 중이라 잘린 행이거나 JSON 이 아닌 줄 — 건너뛴다.
          }
        }
      }
      from = nl + 1;
    }
    return rows;
  }

  /** base: bytes 의 첫 바이트가 파일에서 놓인 위치. */
  private feedBytes(state: S, bytes: Buffer, base: number): void {
    let from = 0;
    while (from < bytes.length) {
      let nl = bytes.indexOf(NEWLINE, from);
      if (nl === -1) nl = bytes.length;
      if (nl > from) {
        const line = bytes.toString("utf8", from, nl);
        if (!this.reader.want || this.reader.want(line)) {
          try {
            this.reader.feed(state, JSON.parse(line), base + from);
          } catch {
            // 쓰는 중이라 잘린 행이거나 JSON 이 아닌 줄 — 건너뛴다.
          }
        }
      }
      from = nl + 1;
    }
  }

  /** 파일이 바뀌었으면 읽어서 요약을 갱신한다. 바뀐 것이 있으면 true. */
  async refresh(): Promise<boolean> {
    let info;
    try {
      info = await stat(this.path);
    } catch {
      this.gone = true;
      return false;
    }
    this.gone = false;
    if (this.loaded && info.size === this.size && info.mtimeMs === this.mtimeMs) return false;

    if (!this.loaded || info.size < this.offset) {
      // 처음이거나 파일이 줄었다(다시 쓰였다) — 꼬리부터 창을 키우되, 이미 읽고 파싱한 뒤 구간은 재사용한다.
      const handle = await open(this.path, "r");
      try {
        let window = FIRST_WINDOW;
        let prevStart = info.size;
        /** 직전 창 맨 앞에 잘려 남아 있던 줄 꼬리([prevStart, prevBase), 마지막 바이트는 NEWLINE). */
        let carry: Buffer = Buffer.alloc(0);
        /** 파일 끝쪽에서 발견한 마지막 줄바꿈 바로 다음 바이트 위치(-1 이면 아직 줄바꿈을 못 봄). */
        let eofEnd = -1;
        /** 창 확장마다 새로 파싱된 앞 구간들(뒤에서 앞 순서 — 시간순 재생은 역순으로 순회). */
        const segments: Array<Array<{ row: unknown; pos: number }>> = [];

        for (;;) {
          const start = Math.max(0, info.size - window);
          const chunk = await readRangeFrom(handle, start, prevStart);
          let base: number;
          let offset: number;
          let newComplete: Buffer = Buffer.alloc(0);

          if (eofEnd === -1) {
            const lastNl = chunk.lastIndexOf(NEWLINE);
            if (lastNl === -1) {
              // 아직 줄바꿈이 하나도 없다 — 이 구간 전체가 파일 끝의 미완성 줄이다.
              base = start === 0 ? 0 : info.size;
              offset = base;
            } else {
              eofEnd = start + lastNl + 1;
              const valid = chunk.subarray(0, lastNl + 1);
              if (start === 0) {
                base = 0;
                carry = Buffer.alloc(0);
                newComplete = valid;
              } else {
                const firstNl = valid.indexOf(NEWLINE);
                base = start + firstNl + 1;
                carry = Buffer.from(valid.subarray(0, firstNl + 1));
                newComplete = valid.subarray(firstNl + 1);
              }
              offset = eofEnd;
            }
          } else {
            const buf = carry.length > 0 ? Buffer.concat([chunk, carry]) : chunk;
            if (start === 0) {
              base = 0;
              carry = Buffer.alloc(0);
              newComplete = buf;
            } else {
              const firstNl = buf.indexOf(NEWLINE);
              base = start + firstNl + 1;
              carry = Buffer.from(buf.subarray(0, firstNl + 1));
              newComplete = buf.subarray(firstNl + 1);
            }
            offset = eofEnd;
          }

          if (newComplete.length > 0) segments.push(this.parseBytes(newComplete, base));
          prevStart = start;

          const state = this.reader.init();
          for (let i = segments.length - 1; i >= 0; i -= 1) {
            for (const item of segments[i]!) this.reader.feed(state, item.row, item.pos);
          }

          if (this.reader.ready(state) || start === 0 || window >= MAX_WINDOW) {
            this.state = state;
            this.start = base;
            this.loads += 1;
            this.offset = offset;
            break;
          }
          window *= 4;
        }
      } finally {
        await handle.close();
      }
      this.loaded = true;
    } else if (info.size > this.offset) {
      const bytes = await readRange(this.path, this.offset, info.size);
      const lastNl = bytes.lastIndexOf(NEWLINE);
      if (lastNl !== -1) {
        this.feedBytes(this.state, bytes.subarray(0, lastNl + 1), this.offset);
        this.offset += lastNl + 1;
      }
    }
    this.size = info.size;
    this.mtimeMs = info.mtimeMs;
    return true;
  }
}
