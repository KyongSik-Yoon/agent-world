import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { DiffFile } from "../shared/diff.ts";
import { parseDiff } from "./diff.ts";
import { listReplyFiles, readReplyFile, resetReplyFilesCacheForTest, type ReplyDiff } from "./reply-files.ts";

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

    const { files } = await listReplyFiles(ctx);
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
      const { files: fromMain } = await listReplyFiles({ cwd: mainRepo, lastReply: reply });
      expect(fromMain.map((f) => f.name)).toEqual(["README.md", "feature.ts", "sibling.ts"]);
      expect(await readReplyFile({ cwd: mainRepo, lastReply: reply }, wtAFile)).not.toBeNull();
      expect(await readReplyFile({ cwd: mainRepo, lastReply: reply }, otherFile)).toBeNull();

      // 워크트리 A cwd 에서 본체 및 형제 워크트리 B 파일 조회
      const { files: fromWtA } = await listReplyFiles({ cwd: wtA, lastReply: reply });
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
      const { files: filesWithHint } = await listReplyFiles({ cwd: mainRepo, lastReply: replyWithHint });
      expect(filesWithHint.map((f) => f.name)).toEqual(["shared.txt", "only-in-drag.txt"]);

      const sharedWithHint = await readReplyFile({ cwd: mainRepo, lastReply: replyWithHint }, "design/screens/shared.txt");
      expect(sharedWithHint?.kind).toBe("json");
      if (sharedWithHint?.kind === "json") expect(sharedWithHint.body.text).toBe("NEW_DRAG\n");

      const onlyWithHint = await readReplyFile({ cwd: mainRepo, lastReply: replyWithHint }, "design/screens/only-in-drag.txt");
      expect(onlyWithHint?.kind).toBe("json");
      if (onlyWithHint?.kind === "json") expect(onlyWithHint.body.text).toBe("ONLY_DRAG\n");

      // 2) 본문에 워크트리 경로 힌트가 없는 경우: cwd 우선, cwd 에 없으면 동일 저장소 워크트리 폴백
      const replyNoHint = "파일: `design/screens/shared.txt`, `design/screens/only-in-drag.txt`, `design/screens/nowhere.txt`";
      const { files: filesNoHint } = await listReplyFiles({ cwd: mainRepo, lastReply: replyNoHint });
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

describe("이 에이전트의 변경과 함께", () => {
  let repo = "";
  let side = "";
  let base = "";
  let head = "";
  const git = (...args: string[]): string => {
    const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repo, stderr: "pipe", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
    return r.stdout.toString().trim();
  };
  const put = async (files: Record<string, string>): Promise<void> => {
    for (const [path, text] of Object.entries(files)) {
      await mkdir(dirname(join(repo, path)), { recursive: true });
      await writeFile(join(repo, path), text);
    }
  };
  const between = (...revs: string[]): DiffFile[] => parseDiff(git("diff", "-M", ...revs)).map((f) => ({ ...f, hash: "", sha1: "", sha256: "" }));
  /** 응답에 적힌 이름마다: 찾은 파일, 변경에서의 경로, 변경에만 있는지. */
  const found = async (lastReply: string, diff?: ReplyDiff, cwd = repo): Promise<Record<string, [string, string?, boolean?]>> =>
    Object.fromEntries((await listReplyFiles({ cwd, lastReply, diff })).files.map((f) => [f.path, [f.rel, f.diff, f.gone]]));
  const text = async (lastReply: string, path: string, diff?: ReplyDiff): Promise<unknown> => {
    const got = await readReplyFile({ cwd: repo, lastReply, diff }, path);
    return got?.kind === "json" ? [got.body.text, got.body.of] : got;
  };

  // 폴더는 main 에 있고, feat/gate 가 Harvest 를 고치고 Old 를 지우고 New 를 더하고 Walk 를 Path 로 바꿨다.
  beforeAll(async () => {
    repo = await mkdtemp(join(tmpdir(), "aw-reply-diff-"));
    git("init", "-q", "-b", "main");
    const walk = Array.from({ length: 20 }, (_, i) => `걸음 ${i}`).join("\n");
    await put({ "src/main/farm/Harvest.kt": "one\ntwo\nthree\n", "src/main/farm/Gate.kt": "gate\n", "src/main/farm/Old.kt": "old\n", "src/main/farm/Walk.kt": walk, "web/index.ts": "web\n", "server/index.ts": "server\n", "docs/plan.md": "# 계획\n" });
    git("add", ".");
    git("commit", "-qm", "base");
    base = git("rev-parse", "HEAD");
    git("checkout", "-qb", "feat/gate");
    git("rm", "-q", "src/main/farm/Old.kt");
    git("mv", "src/main/farm/Walk.kt", "src/main/farm/Path.kt");
    await put({ "src/main/farm/Harvest.kt": "one\nTWO\nthree\nfour\n", "src/main/farm/New.kt": "new\n", "server/index.ts": "server 2\n", ".env": "SECRET=1\n" });
    git("add", "-f", ".");
    git("commit", "-qm", "gate");
    head = git("rev-parse", "HEAD");
    git("checkout", "-q", "main");
    side = join(tmpdir(), `${repo.split("/").at(-1)}-side`);
    git("worktree", "add", "-q", "--detach", side, "main");
  });
  afterAll(async () => {
    await rm(repo, { recursive: true, force: true });
    await rm(side, { recursive: true, force: true });
  });

  test("줄여 적은 이름은 저장소에서 그 이름으로 끝나는 하나를 찾고, 여럿이면 두고 간다", async () => {
    const diff: ReplyDiff = { root: repo, files: [] };
    expect(await found("`Harvest.kt:2` `farm/Gate.kt` `src/.../Old.kt` `index.ts:1` `web/index.ts` `Nowhere.kt`", diff)).toEqual({
      "Harvest.kt": ["src/main/farm/Harvest.kt", undefined, undefined],
      "farm/Gate.kt": ["src/main/farm/Gate.kt", undefined, undefined],
      "src/.../Old.kt": ["src/main/farm/Old.kt", undefined, undefined],
      "web/index.ts": ["web/index.ts", undefined, undefined],
    });
    expect(await text("`Harvest.kt:2`", "Harvest.kt", diff)).toEqual(["one\ntwo\nthree\n", undefined]);
  });

  test("폴더의 변경에 든 파일이면 어느 파일인지 함께 준다", async () => {
    await put({ "src/main/farm/Harvest.kt": "one\n2\nthree\n" });
    git("rm", "-q", "--cached", "src/main/farm/Old.kt");
    await rm(join(repo, "src/main/farm/Old.kt"));
    try {
      const diff: ReplyDiff = { root: repo, files: between("HEAD") };
      const reply = `\`Harvest.kt:2\` \`Old.kt\` \`docs/plan.md\` \`${join(repo, "src/main/farm/Harvest.kt")}\``;
      expect(await found(reply, diff)).toEqual({
        "Harvest.kt": ["src/main/farm/Harvest.kt", "src/main/farm/Harvest.kt", undefined],
        "Old.kt": ["src/main/farm/Old.kt", "src/main/farm/Old.kt", true],
        "docs/plan.md": ["docs/plan.md", undefined, undefined],
        [join(repo, "src/main/farm/Harvest.kt")]: ["src/main/farm/Harvest.kt", "src/main/farm/Harvest.kt", undefined],
      });
      // 지운 파일은 변경 읽기 창에만 있다.
      expect(await text(reply, "Old.kt", diff)).toEqual({ kind: "missing" });
      // 하위 폴더에서 일하는 에이전트가 거기를 기준으로 적었어도 같은 파일이다.
      expect(await found("`farm/Harvest.kt`", diff, join(repo, "src/main"))).toEqual({ "farm/Harvest.kt": ["farm/Harvest.kt", "src/main/farm/Harvest.kt", undefined] });
    } finally {
      git("reset", "-q", "--hard");
    }
  });

  test("리뷰 중인 MR 의 파일은 폴더가 아니라 올라온 커밋에서 찾고 읽는다", async () => {
    const diff: ReplyDiff = { root: repo, files: between(base, head), rev: head, review: { forge: "gitlab", id: 7 } };
    await put({ "notes.md": "따로 적은 글\n" });
    try {
      const reply = ["`Harvest.kt:2` `New.kt` `Old.kt` `Walk.kt` `Path.kt` `Gate.kt` `index.ts:1` `notes.md` `.env`", `\`${join(side, "src/main/farm/New.kt")}\``, "", "```kotlin", "// Harvest.kt", "1  one", "2  TWO", "3  three", "4  four", "```"].join("\n");
      expect(await found(reply, diff)).toEqual({
        "Harvest.kt": ["src/main/farm/Harvest.kt", "src/main/farm/Harvest.kt", undefined],
        "New.kt": ["src/main/farm/New.kt", "src/main/farm/New.kt", undefined],
        "Old.kt": ["src/main/farm/Old.kt", "src/main/farm/Old.kt", true],
        // 옛 이름으로 불러도 같은 변경이다. 올라온 커밋에 그 이름의 파일은 없다.
        "Walk.kt": ["src/main/farm/Path.kt", "src/main/farm/Path.kt", true],
        "Path.kt": ["src/main/farm/Path.kt", "src/main/farm/Path.kt", undefined],
        "Gate.kt": ["src/main/farm/Gate.kt", undefined, undefined],
        // 저장소에는 둘이지만 이 MR 이 고친 것은 하나다.
        "index.ts": ["server/index.ts", "server/index.ts", undefined],
        "notes.md": ["notes.md", undefined, undefined],
        [join(side, "src/main/farm/New.kt")]: ["src/main/farm/New.kt", "src/main/farm/New.kt", undefined],
      });
      const { added, mr } = await listReplyFiles({ cwd: repo, lastReply: reply, diff });
      expect([added, mr]).toEqual([[7, 9], 7]);
      expect(await text(reply, "Harvest.kt", diff)).toEqual(["one\nTWO\nthree\nfour\n", "MR !7"]);
      expect(await text(reply, "New.kt", { ...diff, review: { forge: "github", id: 7 } })).toEqual(["new\n", "PR #7"]);
      expect(await text(reply, "notes.md", diff)).toEqual(["따로 적은 글\n", undefined]);
      expect(await text(reply, ".env", diff)).toBeNull();
      expect(await text("`Harvest.kt`", "New.kt", diff)).toBeNull();
    } finally {
      await rm(join(repo, "notes.md"));
    }
  });

  test("이미 들어간 변경이면, 그 뒤로 글이 달라진 파일은 폴더의 것을 보게 둔다", async () => {
    git("merge", "-q", "--ff-only", "feat/gate");
    await put({ "src/main/farm/Harvest.kt": "zero\none\nTWO\nthree\nfour\n" });
    try {
      expect(await found("`Harvest.kt:2` `New.kt`", { root: repo, files: between(base, head), rev: head })).toEqual({
        "Harvest.kt": ["src/main/farm/Harvest.kt", undefined, undefined],
        "New.kt": ["src/main/farm/New.kt", "src/main/farm/New.kt", undefined],
      });
    } finally {
      git("reset", "-q", "--hard", base);
    }
  });

  test("동일 저장소(cwd·repoRoot) 허용 루트·repoFiles 3초 캐시가 연속 조회와 동시 조회에서 일관된 결과를 반환한다", async () => {
    resetReplyFilesCacheForTest();
    const diff: ReplyDiff = { root: repo, files: between(base, head), rev: head, review: { forge: "gitlab", id: 7 } };
    const reply = "`src/main/farm/Harvest.kt:2` `src/main/farm/Gate.kt` `New.kt`";
    const [a, b] = await Promise.all([
      listReplyFiles({ cwd: side, repoRoot: repo, lastReply: reply, diff }),
      listReplyFiles({ cwd: side, repoRoot: repo, lastReply: reply, diff }),
    ]);
    expect(a.files.map((f) => [f.path, f.rel])).toEqual([
      ["src/main/farm/Harvest.kt", "src/main/farm/Harvest.kt"],
      ["src/main/farm/Gate.kt", "src/main/farm/Gate.kt"],
      ["New.kt", "src/main/farm/New.kt"],
    ]);
    expect(b).toEqual(a);
    const read = await readReplyFile({ cwd: side, repoRoot: repo, lastReply: reply, diff }, "src/main/farm/Harvest.kt");
    expect(read?.kind).toBe("json");
    if (read?.kind === "json") expect(read.body.text).toBe("one\nTWO\nthree\nfour\n");
  });
});
