import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { listReplyFiles, readReplyFile } from "./reply-files.ts";

// 최소 1x1 PNG 바이트
const TINY_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

let root = "";
let outside = "";

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "aw-reply-files-"));
  outside = await mkdtemp(join(tmpdir(), "aw-reply-outside-"));
  await mkdir(join(root, "design", "screens"), { recursive: true });
  await mkdir(join(root, ".git"), { recursive: true });
  await writeFile(join(root, "SECURITY.md"), "# Security\nLine 2\n");
  await writeFile(join(root, "design", "prototype.html"), "<html><body>hi</body></html>");
  await writeFile(join(root, "design", "screens", "claude.png"), TINY_PNG);
  await writeFile(join(root, ".env"), "SECRET=1234\n");
  await writeFile(join(root, ".env.example"), "SECRET=\n");
  await writeFile(join(root, ".git", "config"), "[core]\n");
  await writeFile(join(root, "unmentioned.txt"), "hidden\n");
  await writeFile(join(outside, "secret.txt"), "outside-secret\n");
  await symlink(join(outside, "secret.txt"), join(root, "escape.txt"));
});

afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true });
  if (outside) await rm(outside, { recursive: true, force: true });
});

describe("listReplyFiles & readReplyFile", () => {
  test("응답에 언급되고 허용된 실존 파일만 목록에 포함하고 읽는다", async () => {
    const absImg = join(root, "design", "screens", "claude.png");
    const lastReply = [
      `- \`${absImg}\``,
      "- `design/prototype.html#claude`",
      "- `SECURITY.md`",
      "- `missing.ts`",
      "- `.env`",
      "- `.env.example`",
      "- `.git/config`",
      "- `escape.txt`",
      "- `../outside/secret.txt`",
    ].join("\n");
    const ctx = { cwd: root, lastReply };

    const files = await listReplyFiles(ctx);
    expect(files.map((f) => f.name)).toEqual(["claude.png", "prototype.html", "SECURITY.md", ".env.example"]);

    const img = await readReplyFile(ctx, absImg);
    expect(img?.kind).toBe("image");
    if (img?.kind === "image") {
      expect(img.contentType).toBe("image/png");
      expect(img.bytes.length).toBe(TINY_PNG.length);
    }

    const md = await readReplyFile(ctx, "SECURITY.md");
    expect(md?.kind).toBe("json");
    if (md?.kind === "json") {
      expect(md.body.kind).toBe("markdown");
      expect(md.body.text).toContain("# Security");
    }

    const html = await readReplyFile(ctx, "design/prototype.html#claude");
    expect(html?.kind).toBe("json");
    if (html?.kind === "json") {
      expect(html.body.kind).toBe("text");
      expect(html.body.anchor).toBe("#claude");
    }
  });

  test("미언급 파일·심볼릭 링크 탈출·민감 파일은 모두 거절하고 작업 폴더 내 미존재 파일은 missing 으로 구분한다", async () => {
    const ctx = {
      cwd: root,
      lastReply: "`.env` `.git/config` `escape.txt` `../outside/secret.txt` `SECURITY.md` `web/highlight.ts` `../outside/missing.ts`",
    };

    expect(await readReplyFile(ctx, "unmentioned.txt")).toBeNull();
    expect(await readReplyFile(ctx, ".env")).toBeNull();
    expect(await readReplyFile(ctx, ".git/config")).toBeNull();
    expect(await readReplyFile(ctx, "escape.txt")).toBeNull();
    expect(await readReplyFile(ctx, "../outside/secret.txt")).toBeNull();
    // 루트 밖의 미존재 파일도 존재 여부를 드러내지 않고 null 로 거절한다.
    expect(await readReplyFile(ctx, "../outside/missing.ts")).toBeNull();
    // 허용된 작업 폴더 안의 미존재 파일만 missing 으로 구분한다.
    expect(await readReplyFile(ctx, "web/highlight.ts")).toEqual({ kind: "missing" });
  });
});
