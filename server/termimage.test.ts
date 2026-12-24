import { afterEach, describe, expect, test } from "bun:test";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { clearTermImageCache, MAX_CARRY_BYTES, readTermImage } from "./termimage.ts";

const PNG_1X1 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
]);
const JPG_STUB = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

let dir = "";

afterEach(async () => {
  clearTermImageCache();
  if (dir) {
    await rm(dir, { recursive: true, force: true });
    dir = "";
  }
});

describe("readTermImage", () => {
  test("사용자 턴의 단일·복수 [Image #N] 이미지를 순서대로 추출한다", async () => {
    dir = await mkdtemp(join(tmpdir(), "aw-termimage-"));
    const log = join(dir, "session.jsonl");
    const rows = [
      JSON.stringify({ type: "user", message: { role: "user", content: "이미지 없는 일반 질문" } }),
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [
            { type: "text", text: "[Image #2] [Image #3] 두 장 확인해 줘" },
            { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_1X1.toString("base64") } },
            { type: "image", source: { type: "base64", media_type: "image/jpeg", data: JPG_STUB.toString("base64") } },
          ],
        },
      }),
      // api-request-blob 은 무시한다
      JSON.stringify({
        type: "api-request-blob",
        message: {
          role: "user",
          content: [
            { type: "text", text: "[Image #9]" },
            { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_1X1.toString("base64") } },
          ],
        },
      }),
    ];
    await writeFile(log, `${rows.join("\n")}\n`);

    const img2 = await readTermImage(log, 2);
    expect(img2?.mediaType).toBe("image/png");
    expect(Buffer.from(img2!.bytes)).toEqual(PNG_1X1);

    const img3 = await readTermImage(log, 3);
    expect(img3?.mediaType).toBe("image/jpeg");
    expect(Buffer.from(img3!.bytes)).toEqual(JPG_STUB);

    expect(await readTermImage(log, 9)).toBeNull();
    expect(await readTermImage(log, 99)).toBeNull();
  });

  test("세션 로그에 새 이미지가 덧붙으면 증분 스캔으로 찾아낸다(queued_command 포함)", async () => {
    dir = await mkdtemp(join(tmpdir(), "aw-termimage-"));
    const log = join(dir, "session.jsonl");
    await writeFile(log, `${JSON.stringify({ type: "user", message: { role: "user", content: "안녕" } })}\n`);

    expect(await readTermImage(log, 14)).toBeNull();

    await appendFile(
      log,
      `${JSON.stringify({
        type: "attachment",
        attachment: {
          type: "queued_command",
          prompt: [
            { type: "text", text: "[Image #14] 대기열 첨부" },
            { type: "image", source: { type: "base64", media_type: "image/jpeg", data: JPG_STUB.toString("base64") } },
          ],
        },
      })}\n`,
    );

    const img14 = await readTermImage(log, 14);
    expect(img14?.mediaType).toBe("image/jpeg");
    expect(Buffer.from(img14!.bytes)).toEqual(JPG_STUB);
  });

  test("1MB 청크 경계를 넘는 단일 대용량 줄과 동시 요청(in-flight 병합)에서도 모든 이미지를 정확히 추출한다", async () => {
    dir = await mkdtemp(join(tmpdir(), "aw-termimage-big-"));
    const log = join(dir, "big-session.jsonl");
    // 1.3MB 패딩이 섞인 단일 JSONL 행으로 CHUNK_BYTES(1MB) 경계를 넘긴다.
    const bigRow = JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "text", text: `${"p".repeat(1_300_000)} [Image #1] [Image #2]` },
          { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_1X1.toString("base64") } },
          { type: "image", source: { type: "base64", media_type: "image/jpeg", data: JPG_STUB.toString("base64") } },
        ],
      },
    });
    await writeFile(log, `${bigRow}\n`);

    const [img1, img2, missing] = await Promise.all([readTermImage(log, 1), readTermImage(log, 2), readTermImage(log, 3)]);
    expect(img1?.mediaType).toBe("image/png");
    expect(Buffer.from(img1!.bytes)).toEqual(PNG_1X1);
    expect(img2?.mediaType).toBe("image/jpeg");
    expect(Buffer.from(img2!.bytes)).toEqual(JPG_STUB);
    expect(missing).toBeNull();
  });

  test("32MB 상한을 초과하는 초대형 줄은 안전하게 폐기하고 앞뒤의 정상 이미지는 손실 없이 추출한다", async () => {
    dir = await mkdtemp(join(tmpdir(), "aw-termimage-cap-"));
    const log = join(dir, "huge-line.jsonl");
    const row1 = JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "text", text: "[Image #1] 앞 이미지" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_1X1.toString("base64") } },
        ],
      },
    });
    const row2 = JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "text", text: "[Image #2] 뒤 이미지" },
          { type: "image", source: { type: "base64", media_type: "image/jpeg", data: JPG_STUB.toString("base64") } },
        ],
      },
    });

    // 앞 정상 줄 + 33MB(> MAX_CARRY_BYTES) 개행 없는 초대형 줄 + 뒤 정상 줄
    const chunk1MB = Buffer.alloc(1024 * 1024, 0x78); // 'x'
    await writeFile(log, `${row1}\n`);
    for (let i = 0; i < MAX_CARRY_BYTES / (1024 * 1024) + 1; i += 1) {
      await appendFile(log, chunk1MB);
    }
    await appendFile(log, `\n${row2}\n`);

    const img1 = await readTermImage(log, 1);
    const img2 = await readTermImage(log, 2);
    expect(img1?.mediaType).toBe("image/png");
    expect(Buffer.from(img1!.bytes)).toEqual(PNG_1X1);
    expect(img2?.mediaType).toBe("image/jpeg");
    expect(Buffer.from(img2!.bytes)).toEqual(JPG_STUB);
  });
});
