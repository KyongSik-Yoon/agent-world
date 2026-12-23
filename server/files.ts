// 입력창에 붙인 파일을 맡아 두는 곳.
//
// 브라우저(휴대폰일 수도 있다)의 파일을 에이전트가 읽으려면 이 PC 의 파일이어야 한다. 받은 바이트를 캐시 폴더에 적고,
// 지시를 보낼 때 그 경로를 pane 에 넣는다. 이미지인지는 첫 바이트로 확인한다 — 요청이 준 형식은 믿지 않는다.
// 이미지는 이름을 서버가 짓는다. 그 밖의 파일은 에이전트가 무엇인지 알아보게, 원래 이름을 다듬어 서버가 지은 이름 뒤에 붙인다.
import { mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
/** 이미지가 아닌 파일 하나의 최대 크기. */
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_FILES = 8;
/** 이보다 오래된 파일은 다음 업로드 때 지운다. */
const KEEP_MS = 7 * 24 * 3600_000;
/** 업로드마다 캐시 폴더 전체를 매번 훑지 않도록 정리 최소 간격을 둔다. */
const PRUNE_COOLDOWN_MS = 60 * 60_000;
let lastPruneAt = 0;
let lastPruneRoot = "";
let pruning: Promise<void> | undefined;

/** 테스트에서 캐시 정리 쿨다운을 초기화한다. */
export function resetPruneCooldownForTest(): void {
  lastPruneAt = 0;
  lastPruneRoot = "";
}
const STAMP = "[0-9a-z]{6,12}-[0-9a-f]{12}";
const IMAGE_NAME = new RegExp(`^${STAMP}\\.(png|jpg|gif|webp)$`);
/** 다듬은 이름에 남기는 글자 — 글자·숫자와 `.` `_` `-` 뿐이라 경로를 벗어나지 못하고, 글에 실어도 빈칸·따옴표로 끊기지 않는다. */
const KEPT = "\\p{L}\\p{M}\\p{N}._-";
const FILE_NAME = new RegExp(`^${STAMP}-[${KEPT}]{1,100}$`, "u");
/** 다듬은 이름의 최대 길이(UTF-8 바이트). 서버가 붙이는 앞머리와 합쳐도 파일 이름 한도(255) 안이다. */
const NAME_BYTES = 100;

type Kind = "images" | "files";

function dir(kind: Kind): string {
  return join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "agent-world", kind);
}

function sniff(b: Uint8Array): "png" | "jpg" | "gif" | "webp" | null {
  const at = (offset: number, ...bytes: number[]) => bytes.every((v, i) => b[offset + i] === v);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "png";
  if (at(0, 0xff, 0xd8, 0xff)) return "jpg";
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return "gif";
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "webp";
  return null;
}

/** 내용이 PNG·JPEG·GIF·WebP 인가 — Claude Code 가 입력창에 이미지로 달아 주는 형식이다. */
export function isImage(bytes: Uint8Array): boolean {
  return sniff(bytes) !== null;
}

/**
 * 요청이 준 파일 이름을 경로에 써도 되게 다듬는다. 폴더 부분은 버리고, 남기는 글자(KEPT) 밖의 것은 `_` 로 바꾸고,
 * 길면 확장자를 남기고 앞을 자른다. 남는 것이 없으면 `file`.
 */
export function safeName(raw: string): string {
  const base = raw.slice(0, 1024).normalize("NFC").split(/[/\\]/).pop() ?? "";
  const name = base.replace(new RegExp(`[^${KEPT}]+`, "gu"), "_").replace(/^_+|_+$/g, "");
  if (!/[\p{L}\p{N}]/u.test(name)) return "file";
  const size = (s: string): number => Buffer.byteLength(s);
  if (size(name) <= NAME_BYTES) return name;
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 && size(name.slice(dot)) <= 20 ? name.slice(dot) : "";
  const stem = [...name.slice(0, name.length - ext.length)];
  while (stem.length > 1 && size(stem.join("")) + size(ext) > NAME_BYTES) stem.pop();
  return stem.join("") + ext;
}

async function prune(): Promise<void> {
  const cacheRoot = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
  const now = Date.now();
  if (pruning) return;
  if (lastPruneRoot === cacheRoot && now - lastPruneAt < PRUNE_COOLDOWN_MS) return;
  lastPruneRoot = cacheRoot;
  lastPruneAt = now;
  pruning = (async () => {
    const cutoff = Date.now() - KEEP_MS;
    for (const [kind, mine] of [["images", IMAGE_NAME], ["files", FILE_NAME]] as const) {
      for (const name of await readdir(dir(kind)).catch(() => [] as string[])) {
        if (!mine.test(name)) continue;
        const path = join(dir(kind), name);
        try {
          if ((await stat(path)).mtimeMs < cutoff) await unlink(path);
        } catch {
          // 그새 사라졌으면 그만이다.
        }
      }
    }
  })().finally(() => {
    pruning = undefined;
  });
  await pruning;
}

/** 파일을 적어 두고 그 이름(id)과 이미지인지를 돌려준다. name 은 요청이 준 원래 이름 — 이미지에는 쓰지 않는다. */
export async function saveFile(bytes: Uint8Array, name: string): Promise<{ id: string; image: boolean }> {
  const ext = sniff(bytes);
  const kind: Kind = ext ? "images" : "files";
  await mkdir(dir(kind), { recursive: true, mode: 0o700 });
  void prune();
  const random = [...crypto.getRandomValues(new Uint8Array(6))].map((v) => v.toString(16).padStart(2, "0")).join("");
  const stamp = `${Date.now().toString(36)}-${random}`;
  const id = ext ? `${stamp}.${ext}` : `${stamp}-${safeName(name)}`;
  await writeFile(join(dir(kind), id), bytes, { mode: 0o600 });
  return { id, image: ext !== null };
}

/** 맡아 둔 파일의 경로와 이미지인지. 이 서버가 지은 이름이 아니거나 파일이 없으면 null. */
export async function filePath(id: string): Promise<{ path: string; image: boolean } | null> {
  const image = IMAGE_NAME.test(id);
  if (!image && !FILE_NAME.test(id)) return null;
  const path = join(dir(image ? "images" : "files"), id);
  try {
    return (await stat(path)).isFile() ? { path, image } : null;
  } catch {
    return null;
  }
}
