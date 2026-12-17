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

  test("동일 Git 저장소의 연결된 워크트리·형제 워크트리 절대 경로는 허용하고 다른 저장소는 차단한다", async () => {
    const mainRepo = await mkdtemp(join(tmpdir(), "aw-wt-main-"));
    const wtA = await mkdtemp(join(tmpdir(), "aw-wt-a-"));
    const wtB = await mkdtemp(join(tmpdir(), "aw-wt-b-"));
    const otherRepo = await mkdtemp(join(tmpdir(), "aw-wt-other-"));
    try {
      // 본체 .git 및 워크트리 메타데이터 구성 (git worktree add 구조와 동일)
      await mkdir(join(mainRepo, ".git", "worktrees", "wt-a"), { recursive: true });
      await mkdir(join(mainRepo, ".git", "worktrees", "wt-b"), { recursive: true });
      await writeFile(join(mainRepo, ".git", "worktrees", "wt-a", "gitdir"), `${join(wtA, ".git")}\n`);
      await writeFile(join(mainRepo, ".git", "worktrees", "wt-a", "commondir"), "../..\n");
      await writeFile(join(mainRepo, ".git", "worktrees", "wt-b", "gitdir"), `${join(wtB, ".git")}\n`);
      await writeFile(join(mainRepo, ".git", "worktrees", "wt-b", "commondir"), "../..\n");
      await writeFile(join(wtA, ".git"), `gitdir: ${join(mainRepo, ".git", "worktrees", "wt-a")}\n`);
      await writeFile(join(wtB, ".git"), `gitdir: ${join(mainRepo, ".git", "worktrees", "wt-b")}\n`);

      const mainFile = join(mainRepo, "README.md");
      const wtAFile = join(wtA, "feature.ts");
      const wtBFile = join(wtB, "sibling.ts");
      const otherFile = join(otherRepo, "other.ts");
      await writeFile(mainFile, "# Main\n");
      await writeFile(wtAFile, "export const a = 1;\n");
      await writeFile(wtBFile, "export const b = 2;\n");
      await writeFile(otherFile, "export const x = 0;\n");

      const reply = `\`${mainFile}\` \`${wtAFile}\` \`${wtBFile}\` \`${otherFile}\``;

      // 본체 cwd 에서 연결된 워크트리 파일 조회
      const fromMain = await listReplyFiles({ cwd: mainRepo, lastReply: reply });
      expect(fromMain.map((f) => f.name)).toEqual(["README.md", "feature.ts", "sibling.ts"]);
      expect(await readReplyFile({ cwd: mainRepo, lastReply: reply }, wtAFile)).not.toBeNull();
      expect(await readReplyFile({ cwd: mainRepo, lastReply: reply }, otherFile)).toBeNull();

      // 워크트리 A cwd 에서 본체 및 형제 워크트리 B 파일 조회
      const fromWtA = await listReplyFiles({ cwd: wtA, lastReply: reply });
      expect(fromWtA.map((f) => f.name)).toEqual(["README.md", "feature.ts", "sibling.ts"]);
      const siblingRead = await readReplyFile({ cwd: wtA, lastReply: reply }, wtBFile);
      expect(siblingRead?.kind).toBe("json");
      expect(await readReplyFile({ cwd: wtA, lastReply: reply }, otherFile)).toBeNull();
    } finally {
      await rm(mainRepo, { recursive: true, force: true });
      await rm(wtA, { recursive: true, force: true });
      await rm(wtB, { recursive: true, force: true });
      await rm(otherRepo, { recursive: true, force: true });
    }
  });

  test("상대 경로는 본문에 언급된 워크트리 루트를 우선하고, 없으면 동일 저장소 워크트리로 폴백한다", async () => {
    const base = await mkdtemp(join(tmpdir(), "aw-wt-rel-"));
    const mainRepo = join(base, "opensky");
    const wtDrag = join(base, "opensky-drag");
    try {
      await mkdir(join(mainRepo, ".git", "worktrees", "drag"), { recursive: true });
      await mkdir(join(mainRepo, "design", "screens"), { recursive: true });
      await mkdir(join(wtDrag, "design", "screens"), { recursive: true });
      await writeFile(join(mainRepo, ".git", "worktrees", "drag", "gitdir"), `${join(wtDrag, ".git")}\n`);
      await writeFile(join(mainRepo, ".git", "worktrees", "drag", "commondir"), "../..\n");
      await writeFile(join(wtDrag, ".git"), `gitdir: ${join(mainRepo, ".git", "worktrees", "drag")}\n`);

      // 본체와 워크트리 양쪽에 같은 상대 경로 파일이 있고 내용이 다름 + 워크트리에만 존재하는 파일 1개
      await writeFile(join(mainRepo, "design", "screens", "shared.txt"), "OLD_MAIN\n");
      await writeFile(join(wtDrag, "design", "screens", "shared.txt"), "NEW_DRAG\n");
      await writeFile(join(wtDrag, "design", "screens", "only-in-drag.txt"), "ONLY_DRAG\n");

      // 1) 본문에 opensky-drag 경로가 명시된 경우: opensky 접두사 오탐 없이 opensky-drag 를 우선 해석
      const replyWithHint = `폴더 \`${wtDrag}\`, 파일: \`design/screens/shared.txt\`, \`design/screens/only-in-drag.txt\``;
      const filesWithHint = await listReplyFiles({ cwd: mainRepo, lastReply: replyWithHint });
      expect(filesWithHint.map((f) => f.name)).toEqual(["shared.txt", "only-in-drag.txt"]);

      const sharedWithHint = await readReplyFile({ cwd: mainRepo, lastReply: replyWithHint }, "design/screens/shared.txt");
      expect(sharedWithHint?.kind).toBe("json");
      if (sharedWithHint?.kind === "json") expect(sharedWithHint.body.text).toBe("NEW_DRAG\n");

      const onlyWithHint = await readReplyFile({ cwd: mainRepo, lastReply: replyWithHint }, "design/screens/only-in-drag.txt");
      expect(onlyWithHint?.kind).toBe("json");
      if (onlyWithHint?.kind === "json") expect(onlyWithHint.body.text).toBe("ONLY_DRAG\n");

      // 2) 본문에 워크트리 경로 힌트가 없는 경우: cwd 우선, cwd 에 없으면 동일 저장소 워크트리 폴백
      const replyNoHint = "파일: `design/screens/shared.txt`, `design/screens/only-in-drag.txt`, `design/screens/nowhere.txt`";
      const filesNoHint = await listReplyFiles({ cwd: mainRepo, lastReply: replyNoHint });
      expect(filesNoHint.map((f) => f.name)).toEqual(["shared.txt", "only-in-drag.txt"]);

      const sharedNoHint = await readReplyFile({ cwd: mainRepo, lastReply: replyNoHint }, "design/screens/shared.txt");
      expect(sharedNoHint?.kind).toBe("json");
      if (sharedNoHint?.kind === "json") expect(sharedNoHint.body.text).toBe("OLD_MAIN\n");

      const onlyNoHint = await readReplyFile({ cwd: mainRepo, lastReply: replyNoHint }, "design/screens/only-in-drag.txt");
      expect(onlyNoHint?.kind).toBe("json");
      if (onlyNoHint?.kind === "json") expect(onlyNoHint.body.text).toBe("ONLY_DRAG\n");

      expect(await readReplyFile({ cwd: mainRepo, lastReply: replyNoHint }, "design/screens/nowhere.txt")).toEqual({ kind: "missing" });
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});
