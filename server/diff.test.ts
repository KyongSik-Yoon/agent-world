import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mrFrom, parseDiff, readDiff, readDiffFile } from "./diff.ts";

describe("parseDiff", () => {
  test("토막의 줄 수로 끝을 세어, 본문에 적힌 diff 머리에 속지 않는다", () => {
    const [a, b, ...rest] = parseDiff(
      ["diff --git a/x.md b/x.md", "index 1..2 100644", "--- a/x.md", "+++ b/x.md", "@@ -1,2 +1,3 @@ 제목", " 하나", "+diff --git a/가짜 b/가짜", "--- 둘", "+++ 둘", "diff --git a/y b/y", "new file mode 100644", "--- /dev/null", "+++ b/y", "@@ -0,0 +1 @@", "+끝", "\\ No newline at end of file", ""].join("\n"),
    );
    expect(rest).toEqual([]);
    expect(a).toMatchObject({ path: "x.md", status: "modified", add: 2, del: 1 });
    expect(a!.hunks).toEqual([{ o: 1, n: 1, head: "제목", lines: [" 하나", "+diff --git a/가짜 b/가짜", "--- 둘", "+++ 둘"] }]);
    expect(b).toMatchObject({ path: "y", status: "added", add: 1, del: 0 });
    expect(b!.hunks[0]!.lines).toEqual(["+끝", "\\ No newline at end of file"]);
  });

  test("이름 바뀜·바이너리·권한만 바뀜·따옴표 경로", () => {
    const got = parseDiff(
      ["diff --git a/old name b/new name", "similarity index 100%", "rename from old name", "rename to new name", "diff --git a/p.png b/p.png", "index 1..2 100644", "Binary files a/p.png and b/p.png differ", "diff --git a/run.sh b/run.sh", "old mode 100644", "new mode 100755", 'diff --git "a/\\353\\260\\224\\tz" "b/\\353\\260\\224\\tz"', "deleted file mode 100644", '--- "a/\\353\\260\\224\\tz"', "+++ /dev/null", "@@ -1 +0,0 @@", "-x\r"].join("\n"),
    );
    expect(got.map((f) => [f.path, f.status, f.old, f.binary])).toEqual([
      ["new name", "renamed", "old name", undefined],
      ["p.png", "modified", undefined, true],
      ["run.sh", "modified", undefined, undefined],
      ["바\tz", "deleted", undefined, undefined],
    ]);
    expect(got[3]!.hunks[0]!.lines).toEqual(["-x"]);
  });
});

describe("readDiff", () => {
  let dir = "";
  let root = "";
  const sh = (...args: string[]): void => {
    const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: root, stderr: "pipe", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  };
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "aw-diff-"));
    root = join(dir, "repo");
    mkdirSync(root);
    sh("init", "-q", "-b", "main");
    writeFileSync(join(root, "a.ts"), "one\ntwo\nthree\n");
    writeFileSync(join(root, "keep.ts"), "same\n");
    sh("add", ".");
    sh("commit", "-qm", "base");
    sh("checkout", "-qb", "feat/x");
    writeFileSync(join(root, "a.ts"), "one\nTWO\nthree\n");
    sh("commit", "-qam", "change");
    // main 은 그 뒤로 앞서갔다 — 갈라진 자리와 견주므로 이 변경은 보이지 않아야 한다.
    sh("checkout", "-q", "main");
    writeFileSync(join(root, "keep.ts"), "moved on\n");
    sh("commit", "-qam", "main moved");
    sh("checkout", "-q", "feat/x");
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("갈라진 뒤 이 브랜치가 바꾼 것만, 커밋 전의 것과 추적 전 파일까지 읽는다", async () => {
    const before = await readDiff(root);
    expect(before?.view).toMatchObject({ branch: "feat/x", base: "main" });
    expect(before?.view.files.map((f) => [f.path, f.add, f.del, f.dirty])).toEqual([["a.ts", 1, 1, undefined]]);
    expect((await readDiff(root))?.view.sig).toBe(before!.view.sig);

    mkdirSync(join(root, "sub"));
    writeFileSync(join(root, "sub", "새.ts"), "n1\nn2\n");
    writeFileSync(join(root, ".env"), "SECRET=1\n");
    writeFileSync(join(root, "a.ts"), "one\nTWO\nthree\nfour\n");
    // 하위 폴더에서 물어도 저장소 전체를 본다.
    const after = await readDiff(join(root, "sub"));
    expect(after!.view.sig).not.toBe(before!.view.sig);
    expect(after!.view.files.map((f) => [f.path, f.status, f.add, f.dirty, f.secret])).toEqual([
      [".env", "added", 0, true, true],
      ["a.ts", "modified", 2, true, undefined],
      ["sub/새.ts", "added", 2, true, undefined],
    ]);
    expect(JSON.stringify(after)).not.toContain("SECRET");
  });

  test("원문은 저장소 안의 보통 파일만 내준다", async () => {
    writeFileSync(join(dir, "outside.txt"), "밖");
    symlinkSync(join(dir, "outside.txt"), join(root, "link.txt"));
    expect(await readDiffFile(root, "keep.ts")).toBe("same\n");
    expect(await readDiffFile(root, "link.txt")).toBeUndefined();
    expect(await readDiffFile(root, "../outside.txt")).toBeUndefined();
    expect(await readDiffFile(root, ".env")).toBeUndefined();
  });

  test("git 저장소가 아니면 없다", async () => {
    expect(await readDiff(dir)).toBeUndefined();
  });
});

test("mrFrom 은 glab·gh 의 답을 한 모양으로 읽는다", () => {
  expect(mrFrom("gitlab", [{ iid: 7, title: "T", web_url: "https://g/x/-/merge_requests/7", description: "D", target_branch: "main", draft: false }])).toEqual({ forge: "gitlab", id: 7, title: "T", url: "https://g/x/-/merge_requests/7", body: "D", target: "main", draft: false });
  expect(mrFrom("github", [{ number: 3, title: "T", url: "https://github.com/a/b/pull/3", body: null, baseRefName: "dev", isDraft: true }])).toMatchObject({ id: 3, body: "", target: "dev", draft: true });
  expect(mrFrom("gitlab", [])).toBeUndefined();
  expect(mrFrom("gitlab", [{ iid: 1, web_url: "javascript:1" }])).toBeUndefined();
});
