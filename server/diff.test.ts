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

  describe("이미 들어간 변경", () => {
    const at = (cwd: string, ...args: string[]): string => {
      const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, stderr: "pipe", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
      if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
      return r.stdout.toString().trim();
    };
    let mine = "";
    let other = "";
    const put = (cwd: string, name: string, text: string): void => {
      writeFileSync(join(cwd, name), text);
      at(cwd, "add", ".");
      at(cwd, "commit", "-qm", name);
    };
    const seen = async (): Promise<object> => {
      const v = (await readDiff(mine))!.view;
      return { base: v.base, landed: v.landed?.how, files: v.files.map((f) => f.path) };
    };
    beforeAll(() => {
      const hub = join(dir, "hub.git");
      mine = join(dir, "mine");
      other = join(dir, "other");
      at(dir, "init", "-q", "--bare", "-b", "main", hub);
      at(dir, "clone", "-q", hub, mine);
      put(mine, "base.ts", "0\n");
      at(mine, "push", "-q", "-u", "origin", "main");
      at(dir, "clone", "-q", hub, other);
      at(mine, "remote", "set-head", "origin", "main");
    });

    test("main 을 올린 뒤에는 마지막으로 올린 것을, 받아 온 남의 변경은 빼고 읽는다", async () => {
      put(mine, "pushed.ts", "하나\n둘\n");
      expect(await seen()).toEqual({ base: "origin/main", landed: undefined, files: ["pushed.ts"] });
      at(mine, "push", "-q");
      const got = await readDiff(mine);
      expect(got?.view.files.map((f) => f.path)).toEqual(["pushed.ts"]);
      expect(got?.view.landed).toMatchObject({ how: "push", to: at(mine, "rev-parse", "HEAD").slice(0, 9) });
      expect(Math.abs(Date.now() - got!.view.landed!.at)).toBeLessThan(60_000);

      // 남이 올린 것을 받아 왔다. 그 사이 같은 파일이 고쳐져도, 펼친 글은 올린 때의 것이다.
      at(other, "pull", "-q");
      put(other, "pushed.ts", "남이 고침\n");
      at(other, "push", "-q");
      at(mine, "pull", "-q");
      const later = await readDiff(mine);
      expect(later?.view.landed?.to).toBe(got!.view.landed!.to);
      expect(await readDiffFile(mine, "pushed.ts", later!.rev)).toBe("하나\n둘\n");
      expect(await readDiffFile(mine, "없는.ts", later!.rev)).toBeUndefined();
      expect(await readDiffFile(mine, ".env", later!.rev)).toBeUndefined();

      // 커밋 전의 고침이 생기면 다시 그것을 읽는다.
      writeFileSync(join(mine, "base.ts"), "1\n");
      expect(await seen()).toEqual({ base: "origin/main", landed: undefined, files: ["base.ts"] });
      at(mine, "checkout", "-q", "base.ts");
    });

    test("합친 브랜치에서는 그 브랜치의 변경만 읽고, 갓 딴 브랜치는 비워 둔다", async () => {
      at(mine, "checkout", "-qb", "fix/a");
      put(mine, "fix.ts", "고침\n");
      at(mine, "checkout", "-q", "main");
      put(mine, "aside.ts", "그 사이 main 에 들어간 것\n");
      at(mine, "merge", "-q", "--no-ff", "-m", "merge fix/a", "fix/a");
      put(mine, "after.ts", "그 뒤\n");
      at(mine, "push", "-q");
      at(mine, "checkout", "-q", "fix/a");
      const got = await readDiff(mine);
      expect(got?.view.landed?.how).toBe("merge");
      expect(got?.view.files.map((f) => f.path)).toEqual(["fix.ts"]);

      at(mine, "checkout", "-qb", "fresh", "main~1");
      expect(await seen()).toEqual({ base: "origin/main", landed: undefined, files: [] });
      at(mine, "checkout", "-qb", "fresh2", "main");
      expect(await seen()).toEqual({ base: "origin/main", landed: undefined, files: [] });
    });
  });

  describe("이 폴더에서 하던 다른 브랜치", () => {
    const at = (cwd: string, ...args: string[]): string => {
      const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, stderr: "pipe", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
      if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
      return r.stdout.toString().trim();
    };
    const put = (cwd: string, name: string, text: string): void => {
      writeFileSync(join(cwd, name), text);
      at(cwd, "add", ".");
      at(cwd, "commit", "-qm", name);
    };
    let work = "";
    const seen = async (cwd = work): Promise<object> => {
      const v = (await readDiff(cwd))!.view;
      return { branch: v.branch, here: v.away && (v.away.here ?? "(없음)"), landed: v.landed?.how, files: v.files.map((f) => f.path) };
    };
    beforeAll(() => {
      const hub = join(dir, "hub2.git");
      work = join(dir, "work");
      at(dir, "init", "-q", "--bare", "-b", "main", hub);
      at(dir, "clone", "-q", hub, work);
      put(work, "base.ts", "0\n");
      at(work, "push", "-q", "-u", "origin", "main");
      at(work, "remote", "set-head", "origin", "main");
      at(work, "checkout", "-qb", "task");
    });

    test("고치고 처음 브랜치로 돌아왔으면 고친 브랜치를 그 이름과 함께 읽는다", async () => {
      expect(await seen()).toEqual({ branch: "task", here: undefined, landed: undefined, files: [] });
      at(work, "checkout", "-qb", "fix/tmp");
      put(work, "fix.ts", "고침\n");
      expect(await seen()).toEqual({ branch: "fix/tmp", here: undefined, landed: undefined, files: ["fix.ts"] });
      // 이름을 바꿔도, 커밋 하나를 꺼내 봤다가 와도 되짚는다.
      at(work, "branch", "-m", "fix/b");
      at(work, "checkout", "-q", "--detach", "main");
      expect(await seen()).toEqual({ branch: "fix/b", here: "(없음)", landed: undefined, files: ["fix.ts"] });
      at(work, "checkout", "-q", "task");
      expect(await seen()).toEqual({ branch: "fix/b", here: "task", landed: undefined, files: ["fix.ts"] });
      const got = await readDiff(work);
      expect(Math.abs(Date.now() - got!.view.away!.at)).toBeLessThan(60_000);
      expect(await readDiffFile(work, "fix.ts", got!.rev)).toBe("고침\n");

      // 지금 브랜치에 고친 것이 생기면 그것을 읽는다.
      writeFileSync(join(work, "base.ts"), "1\n");
      expect(await seen()).toEqual({ branch: "task", here: undefined, landed: undefined, files: ["base.ts"] });
      at(work, "checkout", "-q", "base.ts");
    });

    test("새로 딴 워크트리에는 다른 폴더에서 하던 일을 보이지 않는다", async () => {
      const side = join(dir, "side");
      at(work, "worktree", "add", "-q", "-b", "side", side, "main");
      expect(await seen(side)).toEqual({ branch: "side", here: undefined, landed: undefined, files: [] });
    });

    test("그 브랜치가 합쳐진 뒤에는 합친 변경으로, 지운 뒤에는 비워 둔다", async () => {
      const other = join(dir, "other2");
      at(work, "push", "-q", "origin", "fix/b");
      at(dir, "clone", "-q", join(dir, "hub2.git"), other);
      put(other, "aside.ts", "그 사이\n");
      at(other, "merge", "-q", "--no-ff", "-m", "merge", "origin/fix/b");
      at(other, "push", "-q");
      at(work, "fetch", "-q");
      expect(await seen()).toEqual({ branch: "fix/b", here: "task", landed: "merge", files: ["fix.ts"] });
      at(work, "branch", "-qD", "fix/b");
      expect(await seen()).toEqual({ branch: "task", here: undefined, landed: undefined, files: [] });
    });

    test("합치는 커밋 없이 브랜치에서 바로 main 으로 올린 것도 읽는다", async () => {
      at(work, "checkout", "-qb", "quick", "origin/main");
      put(work, "quick.ts", "바로\n");
      at(work, "push", "-q", "origin", "HEAD:main");
      expect(await seen()).toEqual({ branch: "quick", here: undefined, landed: "push", files: ["quick.ts"] });
      const side = join(dir, "side2");
      at(work, "worktree", "add", "-q", "-b", "side2", side, "origin/main");
      expect(await seen(side)).toEqual({ branch: "side2", here: undefined, landed: undefined, files: [] });
    });
  });

  test("아주 긴 줄은 앞부분만 싣되, 뒤쪽만 고쳐도 지문이 바뀐다", async () => {
    const far = join(dir, "long");
    mkdirSync(far);
    Bun.spawnSync(["git", "init", "-q", "-b", "main"], { cwd: far });
    writeFileSync(join(far, "b.js"), `${"x".repeat(300_000)}a\n짧은 줄\n`);
    const one = (await readDiff(far))!.view.files[0]!;
    expect(one.hunks[0]!.lines.map((l) => l.length)).toEqual([1001, 5]);
    expect(one.hunks[0]!.long).toEqual([[0, 299_001]]);
    writeFileSync(join(far, "b.js"), `${"x".repeat(300_000)}b\n짧은 줄\n`);
    const two = (await readDiff(far))!.view.files[0]!;
    expect(two.hunks).toEqual(one.hunks);
    expect(two.hash).not.toBe(one.hash);
  });

  test("git 저장소가 아니면 없다", async () => {
    expect(await readDiff(dir)).toBeUndefined();
  });
});

test("mrFrom 은 glab·gh 의 답을 한 모양으로 읽는다", () => {
  expect(mrFrom("gitlab", [{ iid: 7, title: "T", web_url: "https://g/x/-/merge_requests/7", description: "D", target_branch: "main", draft: false }])).toEqual({ forge: "gitlab", id: 7, title: "T", url: "https://g/x/-/merge_requests/7", body: "D", target: "main", draft: false });
  expect(mrFrom("github", [{ number: 3, title: "T", url: "https://github.com/a/b/pull/3", body: null, baseRefName: "dev", isDraft: true }])).toMatchObject({ id: 3, body: "", target: "dev", draft: true });
  expect(mrFrom("gitlab", [{ iid: 7, web_url: "https://g/7", state: "merged" }])).toMatchObject({ merged: true });
  expect(mrFrom("github", [{ number: 3, url: "https://github.com/a/b/pull/3", state: "OPEN" }])?.merged).toBeUndefined();
  expect(mrFrom("gitlab", [])).toBeUndefined();
  expect(mrFrom("gitlab", [{ iid: 1, web_url: "javascript:1" }])).toBeUndefined();
});
