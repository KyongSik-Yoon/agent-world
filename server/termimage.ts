// Claude Code 세션 로그(JSONL)에서 터미널 인라인 이미지(`[Image #N]`) 바이트를 찾아 돌려준다.
//
// 전체 이미지를 메모리에 쌓지 않고 파일별 `이미지 번호 → (줄 바이트 오프셋, 길이, 블록 순번)` 인덱스만 유지한다.
// 파일이 커지면 마지막 스캔 위치 이후의 추가 바이트만 증분 스캔하고, 요청 시 해당 1줄만 읽어 base64 를 디코딩한다.
import { open, stat } from "node:fs/promises";

export interface TermImageResult {
  bytes: Uint8Array<ArrayBuffer>;
  mediaType: string;
}

interface ImageEntry {
  offset: number;
  length: number;
  imgIndex: number;
}

interface SessionIndex {
  ino: number;
  scannedBytes: number;
  entries: Map<number, ImageEntry>;
  /** 동일 로그 파일에 대한 동시 증분 스캔을 하나로 병합하는 in-flight Promise. */
  scanning?: Promise<void>;
}

const MAX_SESSIONS = 64;
const CHUNK_BYTES = 1024 * 1024;
/** 개행 없는 비정상 초대형 JSONL 줄이 메모리를 무한 점유하지 않도록 하는 누적 버퍼 상한(32MB). */
export const MAX_CARRY_BYTES = 32 * 1024 * 1024;
const IMAGE_TAG_NEEDLE = Buffer.from("[Image #");
const IMAGE_TYPE_NEEDLE = Buffer.from('"image"');
const IMAGE_NUM_RE = /\[Image #(\d+)\]/g;
const ALLOWED_MIME = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

const sessionCache = new Map<string, SessionIndex>();

function touchSession(path: string, entry: SessionIndex): void {
  sessionCache.delete(path);
  sessionCache.set(path, entry);
  if (sessionCache.size > MAX_SESSIONS) {
    const oldest = sessionCache.keys().next().value;
    if (oldest !== undefined) sessionCache.delete(oldest);
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

/** 한 JSONL 행에서 `[Image #N]` 번호들과 base64 이미지 블록 목록을 추출한다. */
function extractRowImages(parsed: unknown): { nums: number[]; images: Array<{ mediaType: string; data: string }> } | null {
  if (!isRecord(parsed)) return null;
  if (parsed.isSidechain === true) return null;
  const type = parsed.type;
  let blocks: unknown[] | null = null;
  if (type === "user" && isRecord(parsed.message) && Array.isArray(parsed.message.content)) {
    blocks = parsed.message.content;
  } else if (type === "attachment" && isRecord(parsed.attachment) && parsed.attachment.type === "queued_command" && Array.isArray(parsed.attachment.prompt)) {
    blocks = parsed.attachment.prompt;
  }
  if (!blocks) return null;

  const nums: number[] = [];
  const images: Array<{ mediaType: string; data: string }> = [];
  for (const b of blocks) {
    if (!isRecord(b)) continue;
    if (b.type === "text" && typeof b.text === "string" && b.text.includes("[Image #")) {
      IMAGE_NUM_RE.lastIndex = 0;
      for (const m of b.text.matchAll(IMAGE_NUM_RE)) {
        const n = Number(m[1]);
        if (Number.isInteger(n) && n > 0) nums.push(n);
      }
    } else if (b.type === "image" && isRecord(b.source) && b.source.type === "base64") {
      const mediaType = typeof b.source.media_type === "string" ? b.source.media_type : "";
      const data = typeof b.source.data === "string" ? b.source.data : "";
      if (ALLOWED_MIME.has(mediaType) && data.length > 0) images.push({ mediaType, data });
    }
  }
  if (nums.length === 0 || images.length === 0) return null;
  return { nums, images };
}

/** `from` 이후에 추가된 JSONL 줄들을 증분 스캔해 `entries`에 `[Image #N]` 오프셋을 채운다. */
async function scanAppended(
  path: string,
  from: number,
  size: number,
  entries: Map<number, ImageEntry>,
  maxCarryBytes = MAX_CARRY_BYTES,
): Promise<number> {
  if (size <= from) return from;
  const fh = await open(path, "r");
  try {
    let pos = from;
    const carryParts: Buffer[] = [];
    let carryLen = 0;
    let discardLine = false;
    let lineStart = from;
    const buf = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, Math.max(4096, size - from)));

    const indexLine = (lineBuf: Buffer, offset: number) => {
      // 대다수 줄은 이미지가 없으므로 UTF-8 디코딩·JSON 파싱 전에 바이트 검색으로 즉시 건너뛴다.
      if (lineBuf.indexOf(IMAGE_TAG_NEEDLE) < 0 || lineBuf.indexOf(IMAGE_TYPE_NEEDLE) < 0) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(lineBuf.toString("utf8"));
      } catch {
        return;
      }
      const found = extractRowImages(parsed);
      if (!found) return;
      const count = Math.min(found.nums.length, found.images.length);
      for (let i = 0; i < count; i += 1) {
        entries.set(found.nums[i]!, { offset, length: lineBuf.length, imgIndex: i });
      }
    };

    while (pos < size) {
      const toRead = Math.min(buf.length, size - pos);
      const { bytesRead } = await fh.read(buf, 0, toRead, pos);
      if (bytesRead <= 0) break;
      const chunk = buf.subarray(0, bytesRead);
      let cursor = 0;
      while (cursor < bytesRead) {
        const nl = chunk.indexOf(0x0a, cursor);
        if (nl < 0) {
          if (!discardLine) {
            const tail = chunk.subarray(cursor);
            if (tail.length > 0) {
              if (carryLen + tail.length > maxCarryBytes) {
                carryParts.length = 0;
                carryLen = 0;
                discardLine = true;
              } else {
                // buf 는 다음 read 에서 재사용되므로 복사해 보관하되, O(N²) concat 없이 배열에 누적한다.
                carryParts.push(Buffer.from(tail));
                carryLen += tail.length;
              }
            }
          }
          break;
        }
        if (discardLine) {
          discardLine = false;
          carryParts.length = 0;
          carryLen = 0;
          lineStart = pos + nl + 1;
          cursor = nl + 1;
          continue;
        }
        const piece = chunk.subarray(cursor, nl);
        if (carryLen + piece.length > maxCarryBytes) {
          carryParts.length = 0;
          carryLen = 0;
          lineStart = pos + nl + 1;
          cursor = nl + 1;
          continue;
        }
        let lineBuf: Buffer;
        if (carryLen > 0) {
          if (piece.length > 0) carryParts.push(piece);
          lineBuf = carryParts.length === 1 ? carryParts[0]! : Buffer.concat(carryParts, carryLen + piece.length);
          carryParts.length = 0;
          carryLen = 0;
        } else {
          lineBuf = piece;
        }
        if (lineBuf.length > 0) indexLine(lineBuf, lineStart);
        lineStart = pos + nl + 1;
        cursor = nl + 1;
      }
      pos += bytesRead;
    }

    if (discardLine) return pos;
    // 마지막 줄에 개행이 없는 채로 끝난 경우 — 불완전한 쓰기일 수 있으므로 다음 스캔은 lineStart 부터 다시 본다.
    if (carryLen > 0) {
      const tailBuf = carryParts.length === 1 ? carryParts[0]! : Buffer.concat(carryParts, carryLen);
      indexLine(tailBuf, lineStart);
      return lineStart;
    }
    return pos;
  } finally {
    await fh.close();
  }
}

/** 세션 JSONL 에서 `[Image #n]` 의 원본 이미지 바이트와 MIME 타입을 읽는다. 없으면 null. */
export async function readTermImage(logPath: string, n: number): Promise<TermImageResult | null> {
  if (!Number.isInteger(n) || n < 1) return null;
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(logPath);
  } catch {
    return null;
  }
  if (!info.isFile()) return null;

  let cached = sessionCache.get(logPath);
  if (!cached || cached.ino !== info.ino || info.size < cached.scannedBytes) {
    cached = { ino: info.ino, scannedBytes: 0, entries: new Map() };
  }
  touchSession(logPath, cached);

  if (!cached.entries.has(n) && info.size > cached.scannedBytes) {
    const runScan = async (targetSize: number): Promise<void> => {
      if (!cached!.scanning) {
        const target = cached!;
        const p = (async () => {
          const latest = await stat(logPath).catch(() => undefined);
          const scanEnd = latest && latest.isFile() && latest.ino === target.ino ? Math.max(targetSize, latest.size) : targetSize;
          if (scanEnd > target.scannedBytes) {
            target.scannedBytes = await scanAppended(logPath, target.scannedBytes, scanEnd, target.entries);
          }
        })().finally(() => {
          if (target.scanning === p) target.scanning = undefined;
        });
        target.scanning = p;
      }
      await cached!.scanning;
    };

    await runScan(info.size);
    // 병합 대기 중 로그에 새 행이 덧붙었는데 찾는 번호가 아직 없다면 새 끝까지 1회 추가 증분 스캔한다.
    if (!cached.entries.has(n)) {
      const after = await stat(logPath).catch(() => undefined);
      if (after && after.isFile() && after.ino === cached.ino && after.size > cached.scannedBytes) {
        await runScan(after.size);
      }
    }
  }
  const hit = cached.entries.get(n);
  if (!hit) return null;

  const fh = await open(logPath, "r");
  try {
    const lineBuf = Buffer.allocUnsafe(hit.length);
    const { bytesRead } = await fh.read(lineBuf, 0, hit.length, hit.offset);
    if (bytesRead < hit.length) return null;
    const parsed = JSON.parse(lineBuf.toString("utf8"));
    const found = extractRowImages(parsed);
    const img = found?.images[hit.imgIndex];
    if (!img) return null;
    const decoded = Buffer.from(img.data, "base64");
    if (decoded.byteLength === 0) return null;
    const bytes = new Uint8Array(decoded.byteLength);
    bytes.set(decoded);
    return { bytes, mediaType: img.mediaType };
  } catch {
    return null;
  } finally {
    await fh.close();
  }
}

/** 테스트 전용: 인덱스 캐시를 비운다. */
export function clearTermImageCache(): void {
  sessionCache.clear();
}
