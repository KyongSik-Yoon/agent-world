import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { filePath, isImage, safeName, saveFile } from "./files.ts";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const text = (s: string): Uint8Array => new TextEncoder().encode(s);

let cache: string;
let prev: string | undefined;

beforeEach(async () => {
  prev = process.env.XDG_CACHE_HOME;
  cache = await mkdtemp(join(tmpdir(), "agent-world-files-"));
  process.env.XDG_CACHE_HOME = cache;
});

afterEach(async () => {
  if (prev === undefined) delete process.env.XDG_CACHE_HOME;
  else process.env.XDG_CACHE_HOME = prev;
  await rm(cache, { recursive: true, force: true });
});

describe("safeName", () => {
  test("폴더 부분을 버리고 빈칸·기호를 _ 로 바꾼다", () => {
    expect(safeName("report.pdf")).toBe("report.pdf");
    expect(safeName("../../etc/passwd")).toBe("passwd");
    expect(safeName("C:\\Users\\me\\메모 최종 (1).txt")).toBe("메모_최종_1_.txt");
    expect(safeName("a b;rm -rf $HOME`x`.sh")).toBe("a_b_rm_-rf_HOME_x_.sh");
    expect(safeName(".env")).toBe(".env");
  });

  test("글자가 남지 않으면 file", () => {
    expect(safeName("")).toBe("file");
    expect(safeName("..")).toBe("file");
    expect(safeName("///")).toBe("file");
    expect(safeName("??? !!!")).toBe("file");
  });

  test("긴 이름은 확장자를 남기고 100바이트 안으로 줄인다", () => {
    const long = safeName(`${"가".repeat(200)}.tar.gz`);
    expect(Buffer.byteLength(long)).toBeLessThanOrEqual(100);
    expect(long.endsWith(".gz")).toBe(true);
    expect(long.startsWith("가")).toBe(true);
  });
});

describe("saveFile / filePath", () => {
  test("이미지는 내용으로 알아보고 서버가 지은 이름으로 images 에 둔다", async () => {
    expect(isImage(PNG)).toBe(true);
    const saved = await saveFile(PNG, "아무 이름.txt");
    expect(saved.image).toBe(true);
    expect(saved.id).toMatch(/^[0-9a-z]+-[0-9a-f]{12}\.png$/);
    expect(await filePath(saved.id)).toEqual({ path: join(cache, "agent-world", "images", saved.id), image: true });
  });

  test("그 밖의 파일은 원래 이름을 달고 files 에 둔다 — 이름이 .png 여도 내용이 이미지가 아니면 파일이다", async () => {
    const saved = await saveFile(text("%PDF-1.7"), "분기 보고서.pdf");
    expect(saved.image).toBe(false);
    expect(saved.id).toMatch(/^[0-9a-z]+-[0-9a-f]{12}-분기_보고서\.pdf$/);
    expect(await filePath(saved.id)).toEqual({ path: join(cache, "agent-world", "files", saved.id), image: false });
    expect(await readdir(join(cache, "agent-world", "files"))).toEqual([saved.id]);

    const fake = await saveFile(text("not an image"), "shot.png");
    expect(fake.image).toBe(false);
    expect((await filePath(fake.id))?.path).toBe(join(cache, "agent-world", "files", fake.id));
  });

  test("서버가 지은 이름이 아니면 경로를 내주지 않는다", async () => {
    const saved = await saveFile(text("hello"), "a.txt");
    expect(await filePath(`../files/${saved.id}`)).toBeNull();
    expect(await filePath(`${saved.id}/../../../../etc/passwd`)).toBeNull();
    expect(await filePath("a.txt")).toBeNull();
    expect(await filePath(saved.id.replace(/a\.txt$/, "b.txt"))).toBeNull();
  });
});
