import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Reading, mrFrom, numberedFrom, parseDiff, readDiff, readDiffFile, readReviewMr, repoRefOf, resetDiffCacheForTest } from "./diff.ts";
import { listReplyFiles } from "./reply-files.ts";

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
  const sh = (...args: string[]): string => at(root, ...args);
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
    let mine = "";
    let other = "";
    const seen = async (): Promise<object> => {
      resetDiffCacheForTest();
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
      resetDiffCacheForTest();
      const got = await readDiff(mine);
      expect(got?.view.files.map((f) => f.path)).toEqual(["pushed.ts"]);
      expect(got?.view.landed).toMatchObject({ how: "push", to: at(mine, "rev-parse", "HEAD").slice(0, 9) });
      expect(Math.abs(Date.now() - got!.view.landed!.at)).toBeLessThan(60_000);

      // 남이 올린 것을 받아 왔다. 그 사이 같은 파일이 고쳐져도, 펼친 글은 올린 때의 것이다.
      at(other, "pull", "-q");
      put(other, "pushed.ts", "남이 고침\n");
      at(other, "push", "-q");
      at(mine, "pull", "-q");
      resetDiffCacheForTest();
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
      resetDiffCacheForTest();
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
    let work = "";
    const seen = async (cwd = work): Promise<object> => {
      resetDiffCacheForTest();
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

  describe("세션이 읽고 있는 MR", () => {
    // 폴더는 main 에 있고, MR 의 커밋은 받아만 두었다(브랜치도 없다). 번호로 묻는 glab 은 forge/<번호>.json 을 내준다.
    let farm = "";
    let head = "";
    let first = "";
    let since = 0;
    const NEWER = "f".repeat(40);
    const path = process.env.PATH;
    const forge = (name: string): string => join(dir, "forge", name);
    const answer = (id: number, over: object = {}, tip = head): void =>
      writeFileSync(forge(`${id}.json`), JSON.stringify({ iid: id, title: `제목 ${id}`, description: "설명", web_url: `https://gitlab.example.com/farm/farm/-/merge_requests/${id}`, state: "opened", source_branch: "feat/link", target_branch: "main", source_project_id: 1, target_project_id: 1, diff_refs: { base_sha: at(farm, "rev-parse", "main~1"), head_sha: tip }, ...over }));
    const fetched = (...rows: Array<[number, string]>): void => writeFileSync(join(farm, ".git", "FETCH_HEAD"), rows.map(([id, sha]) => `${sha}\tnot-for-merge\t'refs/merge-requests/${id}/head' of https://gitlab.example.com/farm/farm\n`).join(""));
    const reading = (id: number, over: object = {}, editedAt?: number): Reading => ({ mark: { id, at: new Date(since).toISOString(), dir: farm, ...over }, ...(editedAt ? { editedAt: new Date(editedAt).toISOString() } : {}) });
    const seen = async (r: Reading, pick?: number, fresh = false): Promise<object> => {
      resetDiffCacheForTest();
      const { view, rev } = (await readDiff(farm, r, pick, fresh))!;
      return { branch: view.branch, files: view.files.map((f) => f.path), rev, review: view.review };
    };
    const own = { branch: "main", files: [], rev: undefined };
    const review = (id: number, over: object = {}): object => ({ forge: "gitlab", id, shown: true, at: head.slice(0, 9), here: "main", ...over });

    beforeAll(() => {
      farm = join(dir, "farm");
      for (const d of ["farm", "forge", "bin"]) mkdirSync(join(dir, d));
      at(farm, "init", "-q", "-b", "main");
      put(farm, "a.ts", "one\ntwo\n");
      at(farm, "checkout", "-qb", "feat/link");
      put(farm, "link.ts", "첫 판\n");
      first = at(farm, "rev-parse", "HEAD");
      put(farm, "link.ts", "둘째 판\n");
      head = at(farm, "rev-parse", "HEAD");
      at(farm, "checkout", "-q", "main");
      put(farm, "moved.ts", "main 은 앞서갔다\n");
      at(farm, "branch", "-qD", "feat/link");
      at(farm, "remote", "add", "origin", "https://gitlab.example.com/farm/farm.git");
      at(farm, "update-ref", "refs/remotes/origin/main", "main");
      at(farm, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
      writeFileSync(join(dir, "bin", "glab"), `#!/bin/sh\necho "$*" >> '${forge("asked")}'\ncase "$*" in\n  "api projects/:id/merge_requests/"*) cat '${join(dir, "forge")}'"/\${2##*/}.json" ;;\n  *) echo '[]' ;;\nesac\n`);
      chmodSync(join(dir, "bin", "glab"), 0o755);
      process.env.PATH = `${join(dir, "bin")}:${path}`;
      since = Date.now();
      answer(7);
    });
    afterAll(() => void (process.env.PATH = path));

    test("폴더의 브랜치가 아니라 그 MR 이 바꾼 것만, 올라온 커밋에서 읽는다", async () => {
      expect(await seen(reading(7))).toEqual({ branch: "feat/link", files: ["link.ts"], rev: head, review: review(7) });
      expect((await readDiff(farm, reading(7)))!.view.base).toBe("origin/main");
      expect(await readDiffFile(farm, "link.ts", head)).toBe("둘째 판\n");
      expect(await readReviewMr(farm, 7)).toMatchObject({ mr: { forge: "gitlab", id: 7, title: "제목 7", target: "main" } });
      // 읽고 있는 MR 을 모르면 폴더의 것이다.
      const { view } = (await readDiff(farm))!;
      expect([view.branch, view.files.length, view.review]).toEqual(["main", 0, undefined]);
      // 한 번 물은 것은 다시 묻지 않는다.
      expect(readFileSync(forge("asked"), "utf8").split("\n").filter((l) => l.startsWith("api"))).toEqual(["api projects/:id/merge_requests/7"]);
    });

    test("화면에서 고른 것을 따르되, 다른 MR 에 대고 고른 것은 잊는다", async () => {
      const folder = { ...own, review: { forge: "gitlab", id: 7, shown: false } };
      expect(await seen(reading(7), 0)).toEqual(folder);
      expect(await seen(reading(7), -7)).toEqual(folder);
      for (const pick of [7, 6, -6]) expect(await seen(reading(7), pick)).toMatchObject({ rev: head, review: review(7) });
    });

    test("리뷰를 마치고 이 폴더에서 제 일을 시작했으면 그 일을 보인다", async () => {
      // 이 세션이 고친 것이 다른 곳의 파일이면 아직 리뷰 중이다.
      expect(await seen(reading(7, {}, since + 1000))).toMatchObject({ review: review(7) });
      writeFileSync(join(farm, "a.ts"), "one\nTWO\n");
      utimesSync(join(farm, "a.ts"), new Date(since + 2000), new Date(since + 2000));
      try {
        const mine = { branch: "main", files: ["a.ts"], rev: undefined, review: { forge: "gitlab", id: 7, shown: false } };
        expect(await seen(reading(7, {}, since + 1000))).toEqual(mine);
        expect(await seen(reading(7, {}, since + 1000), 7)).toMatchObject({ files: ["link.ts"], review: review(7) });
        // 이 세션이 고치지 않았으면(사람이나 다른 세션이 고쳤다) 리뷰 중이다.
        expect(await seen(reading(7))).toMatchObject({ files: ["link.ts"] });
        // 고친 뒤에 MR 을 다시 받았으면 다시 리뷰다.
        expect(await seen(reading(7, {}, since - 1000))).toMatchObject({ files: ["link.ts"] });
      } finally {
        at(farm, "checkout", "-q", "a.ts");
      }
    });

    test("폴더가 그 MR 의 브랜치에 있으면 폴더의 것을, MR 이 앞서 있으면 MR 의 것을 읽는다", async () => {
      at(farm, "checkout", "-qb", "feat/link", head);
      expect(await seen(reading(7))).toEqual({ branch: "feat/link", files: ["link.ts"], rev: undefined, review: undefined });
      at(farm, "reset", "-q", "--hard", first);
      expect(await seen(reading(7))).toEqual({ branch: "feat/link", files: ["link.ts"], rev: head, review: review(7, { here: "feat/link" }) });
      // 이 PC 에서 다른 이름으로 딴 브랜치.
      at(farm, "update-ref", "refs/remotes/origin/feat/link", head);
      at(farm, "checkout", "-q", "-b", "mine", "--track", "origin/feat/link");
      expect(await seen(reading(7))).toMatchObject({ branch: "mine", review: undefined });
      at(farm, "checkout", "-q", "main");
      at(farm, "branch", "-qD", "feat/link", "mine");
      at(farm, "update-ref", "-d", "refs/remotes/origin/feat/link");
    });

    test("새 커밋이 아직 없으면 받아 둔 데까지, 하나도 없으면 없다고 알린다", async () => {
      answer(8, {}, NEWER);
      fetched([5, head], [8, first]);
      expect(await seen(reading(8))).toEqual({ branch: "feat/link", files: ["link.ts"], rev: first, review: review(8, { at: first.slice(0, 9), behind: true }) });
      expect(await readDiffFile(farm, "link.ts", first)).toBe("첫 판\n");
      // 앞서 읽어 준 끝은 다른 것을 받아 FETCH_HEAD 가 바뀐 뒤에도 기억한다.
      fetched([5, head]);
      expect(await seen(reading(8), undefined, true)).toMatchObject({ rev: first });

      answer(9, {}, NEWER);
      expect(await seen(reading(9))).toEqual({ ...own, review: { forge: "gitlab", id: 9, shown: false, absent: true } });
    });

    test("glab 이 답하지 못해도 받아 둔 커밋으로 읽는다", async () => {
      fetched([10, head]);
      expect(await seen(reading(10))).toEqual({ branch: undefined, files: ["link.ts"], rev: head, review: review(10) });
      expect(await readReviewMr(farm, 10)).toEqual({ why: "failed" });
      // 물을 수도 없고 받은 것도 없으면 이 저장소의 MR 인지조차 모른다.
      expect(await seen(reading(11))).toEqual({ ...own, review: undefined });
    });

    test("제목이나 상태만 본 MR 은 폴더에 볼 것이 없을 때만 보이고, 화면에서 고르면 언제나 보인다", async () => {
      const glance = { glance: true };
      expect(await seen(reading(7, glance))).toEqual({ branch: "feat/link", files: ["link.ts"], rev: head, review: review(7) });
      expect(await seen(reading(7, glance), -7)).toEqual({ ...own, review: { forge: "gitlab", id: 7, shown: false } });
      writeFileSync(join(farm, "a.ts"), "one\nTWO\n");
      try {
        // 리뷰하고 있다고 볼 까닭이 없으니 그 MR 을 말하지도 않는다.
        expect(await seen(reading(7, glance))).toEqual({ branch: "main", files: ["a.ts"], rev: undefined, review: undefined });
        expect(await seen(reading(7, glance), 7)).toMatchObject({ files: ["link.ts"], review: review(7) });
      } finally {
        at(farm, "checkout", "-q", "--", "a.ts");
      }
      // 커밋이 없는 것도 알리지 않는다.
      answer(21, {}, NEWER);
      expect(await seen(reading(21, glance))).toEqual({ ...own, review: undefined });
    });

    test("다른 저장소에서 받은 번호를 이 저장소의 같은 번호로 여기지 않는다", async () => {
      const none = { ...own, review: undefined };
      expect(await seen(reading(7, { repo: "farm/barn" }))).toEqual(none);
      expect(await seen(reading(7, { repo: "farm/farm" }))).toMatchObject({ review: review(7) });
      expect(await seen(reading(7, { dir: root }))).toEqual(none);
      expect(await seen(reading(7, { dir: join(dir, "없는 폴더") }))).toEqual(none);
      // 옆 워크트리에서 받은 커밋은 저장소가 함께 쓴다.
      const side = join(dir, "farm-side");
      at(farm, "worktree", "add", "-q", "--detach", side, "main");
      expect(await seen(reading(7, { dir: side }))).toMatchObject({ review: review(7) });
    });

    test("하는 일 단위로 나눈 답은 그 변경에만 붙이고, 뒤에 코드가 바뀌었으면 알린다", async () => {
      const items = [{ what: "잇습니다", refs: [{ path: "link.ts", from: 1 }] }, { what: "시험합니다", refs: [] }];
      const cut = (mr: number | null, when: number): Reading["slices"] => ({ at: new Date(when).toISOString(), items, mr });
      const got = async (r: Reading, pick?: number): Promise<object | undefined> => {
        resetDiffCacheForTest();
        return (await readDiff(farm, r, pick))!.view.slices;
      };
      const later = since + 60_000;
      const at7 = { at: new Date(later).toISOString(), items };
      expect(await got({ ...reading(7), slices: cut(7, later) })).toEqual(at7);
      expect(await got({ ...reading(7), slices: cut(7, since - 86_400_000) })).toMatchObject({ items, moved: true });
      // 다른 MR 을 나눈 것이거나, 화면에서 폴더의 변경을 골랐으면 그 변경의 것이 아니다.
      expect(await got({ ...reading(7), slices: cut(6, later) })).toBeUndefined();
      expect(await got({ ...reading(7), slices: cut(null, later) })).toBeUndefined();
      expect(await got({ ...reading(7), slices: cut(7, later) }, -7)).toBeUndefined();
      // 지문에 들어 있어, 창을 연 채 나눠도 화면이 새로 받는다.
      expect((await readDiff(farm, { ...reading(7), slices: cut(7, later) }))!.view.sig).not.toBe((await readDiff(farm, reading(7)))!.view.sig);

      // MR 없이 폴더의 변경을 나눈 것.
      writeFileSync(join(farm, "a.ts"), "one\nTWO\n");
      try {
        utimesSync(join(farm, "a.ts"), new Date(since), new Date(since));
        expect(await got({ slices: cut(null, later) })).toEqual(at7);
        utimesSync(join(farm, "a.ts"), new Date(later + 5000), new Date(later + 5000));
        expect(await got({ slices: cut(null, later) })).toEqual({ ...at7, moved: true });
      } finally {
        at(farm, "checkout", "-q", "--", "a.ts");
      }
      // 폴더가 그 MR 의 브랜치에 있으면 폴더의 변경이 곧 그 MR 이다.
      at(farm, "checkout", "-qb", "feat/link", head);
      try {
        resetDiffCacheForTest();
        const { view } = (await readDiff(farm, { ...reading(7), slices: cut(7, later) }))!;
        expect([view.review, view.slices]).toEqual([undefined, at7]);
      } finally {
        at(farm, "checkout", "-q", "main");
        at(farm, "branch", "-qD", "feat/link");
      }
    });

    test("fork 에서 온 MR 은 브랜치 이름이 같아도 폴더의 것이 아니다", async () => {
      answer(12, { source_branch: "main", source_project_id: 2 });
      expect(await seen(reading(12))).toEqual({ branch: "main (fork)", files: ["link.ts"], rev: head, review: review(12) });
    });
  });

  describe("사람이 글에서 고른 MR", () => {
    // 남이 올린 MR 은 원격(hub)의 refs/merge-requests/<번호>/head 에만 있다. glab 은 forge/<번호>.json 을, git 은 부른 것을 적어 둔다.
    let hub = "";
    let mine = "";
    let theirs = "";
    let head = "";
    let fork = "";
    const path = process.env.PATH;
    const log = (): string[] => readFileSync(join(dir, "far-git.log"), "utf8").split("\n").filter((l) => / (?:fetch|ls-remote) /.test(l));
    const forget = (): void => writeFileSync(join(dir, "far-git.log"), "");
    const answer = (id: number, over: object = {}): void =>
      writeFileSync(join(dir, "far", `${id}.json`), JSON.stringify({ iid: id, title: `제목 ${id}`, description: "설명", web_url: `https://gitlab.example.com/farm/far/-/merge_requests/${id}`, state: "opened", source_branch: "feat/far", target_branch: "main", source_project_id: 1, target_project_id: 1, diff_refs: { base_sha: fork, head_sha: head }, ...over }));
    const pick = async (id: number, fetch = true, reading?: Reading): Promise<object> => {
      resetDiffCacheForTest();
      const { view, rev } = (await readDiff(mine, reading, id, false, { explicit: { fetch } }))!;
      return { branch: view.branch, base: view.base, files: view.files.map((f) => f.path), rev, review: view.review };
    };
    /** 받아 오기가 건드리면 안 되는 것 전부. */
    const state = (): object => ({
      refs: at(mine, "for-each-ref"),
      head: readFileSync(join(mine, ".git", "HEAD"), "utf8"),
      status: at(mine, "status", "--porcelain"),
      index: Bun.hash(readFileSync(join(mine, ".git", "index"))),
      fetchHead: existsSync(join(mine, ".git", "FETCH_HEAD")),
    });
    /** 원격에만 MR 을 하나 올린다. */
    const publish = (id: number, file: string): string => {
      at(theirs, "checkout", "-q", "--detach", "origin/main");
      put(theirs, file, `${file}\n`);
      at(theirs, "push", "-q", "origin", `HEAD:refs/merge-requests/${id}/head`);
      return at(theirs, "rev-parse", "HEAD");
    };

    beforeAll(() => {
      hub = join(dir, "far.git");
      mine = join(dir, "far-mine");
      theirs = join(dir, "far-theirs");
      for (const d of ["far", "far-bin"]) mkdirSync(join(dir, d));
      at(dir, "init", "-q", "--bare", "-b", "main", hub);
      at(hub, "config", "uploadpack.allowAnySHA1InWant", "true");
      at(dir, "clone", "-q", hub, theirs);
      put(theirs, "base.ts", "0\n");
      at(theirs, "push", "-q", "-u", "origin", "HEAD:main");
      at(dir, "clone", "-q", hub, mine);
      fork = at(theirs, "rev-parse", "HEAD");
      head = publish(31, "far.ts");
      const real = Bun.which("git")!;
      writeFileSync(join(dir, "far-bin", "git"), `#!/bin/sh\necho " $* " >> '${join(dir, "far-git.log")}'\nexec '${real}' "$@"\n`);
      writeFileSync(join(dir, "far-bin", "glab"), `#!/bin/sh\ncase "$*" in\n  "api projects/:id/merge_requests/"*) cat '${join(dir, "far")}'"/\${2##*/}.json" ;;\n  *) echo '[]' ;;\nesac\n`);
      for (const b of ["git", "glab"]) chmodSync(join(dir, "far-bin", b), 0o755);
      forget();
      process.env.PATH = `${join(dir, "far-bin")}:${path}`;
      resetDiffCacheForTest(true);
      answer(31);
    });
    afterAll(() => void (process.env.PATH = path));

    const shown = (id: number, over: object = {}): object => ({ forge: "gitlab", id, shown: true, picked: true, at: head.slice(0, 9), here: "main", ...over });

    test("커밋이 없으면 한 번만 받아 오고, 브랜치·색인·작업 폴더·FETCH_HEAD 는 그대로다", async () => {
      writeFileSync(join(mine, "base.ts"), "고치던 것\n");
      const before = state();
      // 창이 스스로 다시 묻는 것(fetch: false)은 받아 오지 않는다.
      expect(await pick(31, false)).toEqual({ branch: "feat/far", base: "origin/main", files: [], rev: undefined, review: { forge: "gitlab", id: 31, shown: true, picked: true, absent: true } });
      expect(log()).toEqual([]);

      resetDiffCacheForTest();
      const ask = { explicit: { fetch: true } };
      // fresh 는 캐시도 앞 요청도 기다리지 않는다 — 그래도 받는 것은 하나다.
      const [a, b] = await Promise.all([readDiff(mine, undefined, 31, true, ask), readDiff(mine, undefined, 31, true, ask)]);
      expect(a!.view.files.map((f) => f.path)).toEqual(["far.ts"]);
      expect(b!.view.sig).toBe(a!.view.sig);
      expect(log().length).toBe(1);
      expect(log()[0]).toContain("--no-write-fetch-head");
      expect(log()[0]).toContain("refs/merge-requests/31/head");
      expect(state()).toEqual(before);

      // 받아 둔 뒤로는 원격에 묻지 않는다.
      forget();
      expect(await pick(31)).toEqual({ branch: "feat/far", base: "origin/main", files: ["far.ts"], rev: head, review: shown(31) });
      expect(await readDiffFile(mine, "far.ts", head)).toBe("far.ts\n");
      expect(log()).toEqual([]);
      at(mine, "checkout", "-q", "base.ts");
    });

    test("견줄 커밋이 없으면 그것도 받되, 원격 브랜치 표시는 옮기지 않는다", async () => {
      at(theirs, "checkout", "-q", "--detach", "origin/main");
      put(theirs, "main2.ts", "main 이 앞서갔다\n");
      at(theirs, "push", "-q", "origin", "HEAD:main");
      const ahead = at(theirs, "rev-parse", "HEAD");
      const tip = publish(32, "after.ts");
      // GitHub 처럼 대상 브랜치의 끝을 준다: MR 의 조상이 아닌, 더 앞선 커밋.
      at(theirs, "checkout", "-q", "--detach", ahead);
      put(theirs, "main3.ts", "더 앞서갔다\n");
      at(theirs, "push", "-q", "origin", "HEAD:main");
      const top = at(theirs, "rev-parse", "HEAD");
      answer(32, { diff_refs: { base_sha: top, head_sha: tip } });
      const before = state();
      forget();
      expect(await pick(32)).toMatchObject({ base: "origin/main", files: ["after.ts"], rev: tip });
      expect(log().length).toBe(2);
      expect(state()).toEqual(before);
    });

    test("없는 번호는 오류 없이 absent 로 돌려주고, 거듭 눌러도 원격에 다시 묻지 않는다", async () => {
      forget();
      const none = { branch: undefined, base: "", files: [], rev: undefined, review: { forge: "gitlab", id: 99, shown: true, picked: true, absent: true } };
      expect(await pick(99)).toEqual(none);
      expect(log().length).toBe(1);
      for (let i = 0; i < 3; i += 1) expect(await pick(99)).toEqual(none);
      expect(log().length).toBe(1);

      // 번호는 있는데 원격이 커밋을 내주지 않는다(권한·지워진 fork): 설명은 읽힌다.
      answer(98, { diff_refs: { base_sha: fork, head_sha: "e".repeat(40) } });
      forget();
      expect(await pick(98)).toMatchObject({ branch: "feat/far", files: [], review: { id: 98, absent: true } });
      expect(await readReviewMr(mine, 98)).toMatchObject({ mr: { id: 98, title: "제목 98" } });
      const tried = log().length;
      expect(await pick(98)).toMatchObject({ review: { absent: true } });
      expect(log().length).toBe(tried);
    });

    test("glab 이 답하지 못해도 원격에 끝 커밋을 물어 받아 온다", async () => {
      const tip = publish(33, "quiet.ts");
      forget();
      expect(await pick(33)).toMatchObject({ branch: undefined, rev: tip, review: { id: 33, picked: true, at: tip.slice(0, 9) } });
      expect(log().map((l) => / (fetch|ls-remote) /.exec(l)![1])).toEqual(["ls-remote", "fetch"]);
      // 받아 온 끝을 기억해, 받아 오지 않는 요청에서도 보인다.
      expect(await pick(33, false)).toMatchObject({ rev: tip });
    });

    test("대상 브랜치 이름에 다른 뜻이 섞여 있으면 git 에 넘기지 않는다", async () => {
      const tip = publish(34, "odd.ts");
      answer(34, { target_branch: "main:refs/heads/hacked", diff_refs: { base_sha: "d".repeat(40), head_sha: tip } });
      forget();
      await pick(34);
      expect(log().join("\n")).not.toContain("hacked");
      expect(at(mine, "branch", "--list", "hacked")).toBe("");
    });

    test("세션이 읽던 MR 이 따로 있으면 돌아갈 번호를 주고, 고른 것이 바로 그것이면 고른 것으로 치지 않는다", async () => {
      const mark = (id: number, over: object = {}): Reading => ({ mark: { id, at: new Date().toISOString(), dir: mine, ...over } });
      expect(await pick(31, true, mark(32))).toMatchObject({ rev: head, review: shown(31, { session: 32 }) });
      expect(await pick(31, true, mark(32, { glance: true }))).toMatchObject({ review: shown(31) });
      const { picked: _, ...plain } = shown(31) as { picked: boolean };
      expect(((await pick(31, true, mark(31))) as { review: object }).review).toEqual(plain);
      // explicit 이 아니면 예전대로 세션의 것이다.
      resetDiffCacheForTest();
      expect((await readDiff(mine, mark(32), 31))!.view.review?.id).toBe(32);
    });

    test("폴더가 고른 MR 의 브랜치면 올리지 않은 고침까지 보이고, 볼 것이 없으면 MR 의 것을 보인다", async () => {
      at(mine, "checkout", "-qb", "feat/far", head);
      try {
        writeFileSync(join(mine, "base.ts"), "아직 안 올림\n");
        expect(await pick(31)).toMatchObject({ branch: "feat/far", files: ["base.ts", "far.ts"], rev: undefined, review: { id: 31, shown: false, own: true, picked: true } });
      } finally {
        at(mine, "checkout", "-q", "base.ts");
        at(mine, "checkout", "-q", "main");
        at(mine, "branch", "-qD", "feat/far");
      }
    });

    test("이미 합쳐졌고 갈라진 자리를 모르면 합친 커밋의 앞과 견준다", async () => {
      const tip = publish(35, "merged.ts");
      at(theirs, "checkout", "-q", "-B", "landing", "origin/main");
      at(theirs, "merge", "-q", "--no-ff", "-m", "merge 35", tip);
      at(theirs, "push", "-q", "origin", "landing:main");
      at(mine, "fetch", "-q", "origin");
      forget();
      expect(await pick(35)).toMatchObject({ files: ["merged.ts"], rev: tip });
      // 커밋이 이미 있으니 코드는 받지 않는다.
      expect(log().filter((l) => l.includes(" fetch "))).toEqual([]);
    });
  });

  test("repoRefOf 는 기다리지 않고 아는 것을 주며, 되풀이해 불러도 git 을 다시 띄우지 않는다", async () => {
    const r = join(dir, "ref-repo");
    mkdirSync(r);
    at(r, "init", "-q", "-b", "main");
    at(r, "remote", "add", "origin", "https://me:secret@gitlab.example.com/Farm/Ref.git");
    resetDiffCacheForTest();
    expect(repoRefOf(r)).toBeUndefined();
    for (let i = 0; i < 200 && !repoRefOf(r); i += 1) await Bun.sleep(10);
    expect(repoRefOf(r)).toEqual({ forge: "gitlab", host: "gitlab.example.com", path: "farm/ref" });
    const spawn = Bun.spawn;
    let spawned = 0;
    Bun.spawn = ((...args: Parameters<typeof spawn>) => {
      spawned += 1;
      return spawn(...args);
    }) as typeof spawn;
    try {
      for (let i = 0; i < 50; i += 1) repoRefOf(r);
      await Bun.sleep(5);
    } finally {
      Bun.spawn = spawn;
    }
    expect(spawned).toBe(0);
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
    resetDiffCacheForTest();
    const two = (await readDiff(far))!.view.files[0]!;
    expect(two.hunks).toEqual(one.hunks);
    expect(two.hash).not.toBe(one.hash);
  });

  test("readDiff 는 1.5초 캐시·in-flight 병합·fresh 우회와 추적 전 파일 병렬 읽기를 수행한다", async () => {
    const cdir = join(dir, "cache-repo");
    mkdirSync(cdir);
    at(cdir, "init", "-q", "-b", "main");
    put(cdir, "init.ts", "base\n");
    for (let i = 0; i < 20; i += 1) {
      writeFileSync(join(cdir, `u${String(i).padStart(2, "0")}.txt`), `line ${i}\n`);
    }

    resetDiffCacheForTest();
    // 동시 호출은 동일 in-flight Promise 결과를 공유한다.
    const [r1, r2] = await Promise.all([readDiff(cdir), readDiff(cdir)]);
    expect(r1).toBe(r2);
    expect(r1?.view.files.length).toBe(20);

    // 1.5초 TTL 안에는 fresh=false 로 호출 시 캐시된 결과를 반환한다.
    writeFileSync(join(cdir, "u99.txt"), "new\n");
    const cached = await readDiff(cdir);
    expect(cached).toBe(r1);
    expect(cached?.view.files.length).toBe(20);

    // fresh=true 는 캐시를 우회해 새 추적 전 파일을 즉시 반영한다.
    const freshRes = await readDiff(cdir, undefined, undefined, true);
    expect(freshRes).not.toBe(r1);
    expect(freshRes?.view.files.length).toBe(21);
  });

  test("세대 보호: fresh=true 가 먼저 완료된 뒤 느린 fresh=false 요청이 늦게 끝나도 캐시를 옛 결과로 덮어쓰지 않는다", async () => {
    const rdir = join(dir, "race-repo");
    const binDir = join(dir, "race-bin");
    const realGit = Bun.which("git")!;
    mkdirSync(rdir);
    mkdirSync(binDir);
    at(rdir, "init", "-q", "-b", "main");
    put(rdir, "a.ts", "v1\n");
    writeFileSync(join(rdir, "a.ts"), "v2\n");

    const marker = join(binDir, "slow-once");
    writeFileSync(marker, "1");
    // 첫 번째 `git diff` 만 잠시 지연시켜, fresh=false 가 뒤늦게 끝나고 fresh=true 가 먼저 끝나게 유도한다.
    const wrapper = join(binDir, "git");
    writeFileSync(
      wrapper,
      `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "diff" ] && [ -f '${marker}' ]; then
    rm -f '${marker}'
    sleep 0.25
    break
  fi
done
exec '${realGit}' "$@"
`,
    );
    chmodSync(wrapper, 0o755);

    const prevPath = process.env.PATH;
    process.env.PATH = `${binDir}:${prevPath}`;
    try {
      resetDiffCacheForTest();
      const slowOld = readDiff(rdir, undefined, undefined, false);
      // 첫 번째 요청이 지연 중인 동안 새 파일을 추가하고 fresh=true 로 즉시 조회한다.
      await Bun.sleep(40);
      writeFileSync(join(rdir, "fresh-only.ts"), "added\n");
      const fastFresh = await readDiff(rdir, undefined, undefined, true);
      expect(fastFresh?.view.files.map((f) => f.path)).toEqual(["a.ts", "fresh-only.ts"]);

      // 느린 첫 번째 요청이 끝난 뒤에도 캐시에는 최신 fresh=true 결과가 유지돼야 한다.
      await slowOld;
      const afterBoth = await readDiff(rdir, undefined, undefined, false);
      expect(afterBoth).toBe(fastFresh);
      expect(afterBoth?.view.files.map((f) => f.path)).toEqual(["a.ts", "fresh-only.ts"]);
    } finally {
      process.env.PATH = prevPath;
    }
  });

  test("repoAt 정적 캐시와 .git/HEAD 직접 읽기 및 readReviewMr 의 fresh 전달이 일관되게 동작한다", async () => {
    const sdir = join(dir, "static-repo");
    const binDir = join(dir, "static-bin");
    const logFile = join(dir, "static-git.log");
    const realGit = Bun.which("git")!;
    mkdirSync(sdir);
    mkdirSync(binDir);
    at(sdir, "init", "-q", "-b", "main");
    put(sdir, "base.ts", "0\n");
    at(sdir, "checkout", "-qb", "feat/one");
    put(sdir, "one.ts", "1\n");

    const wrapper = join(binDir, "git");
    writeFileSync(wrapper, `#!/bin/sh\necho "$*" >> '${logFile}'\nexec '${realGit}' "$@"\n`);
    chmodSync(wrapper, 0o755);

    const prevPath = process.env.PATH;
    process.env.PATH = `${binDir}:${prevPath}`;
    try {
      resetDiffCacheForTest(true);
      const first = await readDiff(sdir);
      expect(first?.view.branch).toBe("feat/one");

      // 브랜치를 전환한 뒤 다른 pick 으로 호출하면 repoStaticCache(45초)는 재사용하고 .git/HEAD 에서 새 브랜치를 즉시 읽는다.
      writeFileSync(logFile, "");
      at(sdir, "checkout", "-qb", "feat/two");
      const second = await readDiff(sdir, undefined, 0, false);
      expect(second?.view.branch).toBe("feat/two");
      const logged = readFileSync(logFile, "utf8");
      expect(logged).not.toContain("rev-parse --show-toplevel");
      expect(logged).not.toContain("symbolic-ref --short -q HEAD");
      // baseOf 는 존재하는 ref 만 추려 merge-base 를 1회만 호출한다.
      const mergeBases = logged.split("\n").filter((l) => l.includes("merge-base"));
      expect(mergeBases.length).toBe(1);

      // 원격이 나중에 추가돼도 readReviewMr(..., fresh=true) 는 repoAt(cwd, true) 를 호출해 새 원격을 반영한다.
      expect(await readReviewMr(sdir, 99, false)).toEqual({ why: "none" });
      at(sdir, "remote", "add", "origin", "https://gitlab.example.com/team/app.git");
      const refreshed = await readReviewMr(sdir, 99, true);
      // 원격이 감지되면 none 이 아니라 glab 조회 결과(failed 또는 tool)가 나온다.
      expect(refreshed.why).not.toBe("none");
    } finally {
      process.env.PATH = prevPath;
    }
  });

  test("readDiff 경량 경로(light)는 해시·미언급 untracked 본문을 생략하면서 listReplyFiles 결과를 전체 경로와 100% 일치시킨다", async () => {
    const ldir = join(dir, "light-repo");
    mkdirSync(ldir);
    at(ldir, "init", "-q", "-b", "main");
    put(ldir, "tracked.ts", "one\ntwo\nthree\n");
    writeFileSync(join(ldir, "tracked.ts"), "one\nTWO\nthree\nfour\n");
    writeFileSync(join(ldir, "mentioned-new.ts"), "alpha\nbeta\n");
    for (let i = 0; i < 30; i += 1) {
      writeFileSync(join(ldir, `unmentioned-${i}.txt`), `body-${i}\n`.repeat(50));
    }

    const replyWithCode = [
      "수정한 파일: `tracked.ts`, `mentioned-new.ts`",
      "",
      "```ts",
      "// tracked.ts",
      "1  one",
      "2  TWO",
      "3  three",
      "4  four",
      "```",
      "",
      "```ts",
      "// mentioned-new.ts",
      "1  alpha",
      "2  beta",
      "```",
    ].join("\n");

    const replyPlain = "확인할 파일: `tracked.ts`, `mentioned-new.ts`";

    resetDiffCacheForTest();
    const lightWithHunks = (await readDiff(ldir, undefined, undefined, true, {
      light: {
        needHunks: true,
        untrackedNames: new Set(["tracked.ts", "mentioned-new.ts"]),
        mentionedNames: new Set(["tracked.ts", "mentioned-new.ts"]),
      },
    }))!;
    const lightNoHunks = (await readDiff(ldir, undefined, undefined, true, {
      light: {
        needHunks: false,
        mentionedNames: new Set(["tracked.ts", "mentioned-new.ts"]),
      },
    }))!;
    const full = (await readDiff(ldir, undefined, undefined, true))!;

    // 경량 경로는 해시·sig 와 미언급 untracked 본문을 생략한다.
    expect(lightWithHunks.view.sig).toBe("");
    expect(lightWithHunks.view.files.every((f) => f.hash === "" && f.sha1 === "" && f.sha256 === "")).toBe(true);
    expect(lightWithHunks.view.files.find((f) => f.path === "unmentioned-0.txt")?.hunks).toEqual([]);
    expect(lightWithHunks.view.files.find((f) => f.path === "mentioned-new.ts")?.hunks.length).toBeGreaterThan(0);
    expect(lightNoHunks.view.files.every((f) => f.hunks.length === 0)).toBe(true);

    // listReplyFiles 결과는 코드 상자 추가 줄 표시까지 전체 경로와 100% 일치한다.
    const fullCodeList = await listReplyFiles({ cwd: ldir, lastReply: replyWithCode, diff: { root: full.root, rev: full.rev, files: full.view.files } });
    const lightCodeList = await listReplyFiles({ cwd: ldir, lastReply: replyWithCode, diff: { root: lightWithHunks.root, rev: lightWithHunks.rev, files: lightWithHunks.view.files } });
    expect(lightCodeList).toEqual(fullCodeList);
    expect(lightCodeList.added).toEqual([6, 8, 13, 14]);

    const fullPlainList = await listReplyFiles({ cwd: ldir, lastReply: replyPlain, diff: { root: full.root, rev: full.rev, files: full.view.files } });
    const lightPlainList = await listReplyFiles({ cwd: ldir, lastReply: replyPlain, diff: { root: lightNoHunks.root, rev: lightNoHunks.rev, files: lightNoHunks.view.files } });
    expect(lightPlainList).toEqual(fullPlainList);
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

test("numberedFrom 은 번호로 물은 답에서 브랜치와 커밋을 읽는다", () => {
  const [a, b] = ["a".repeat(40), "b".repeat(40)];
  const lab = { iid: 7, title: "T", web_url: "https://g/x/-/merge_requests/7", description: "D", target_branch: "main", source_branch: "feat/x", source_project_id: 1, target_project_id: 1, sha: b };
  expect(numberedFrom("gitlab", { ...lab, diff_refs: { base_sha: a, head_sha: b } })).toMatchObject({ mr: { id: 7 }, source: "feat/x", fork: false, head: b, base: a });
  // 막 연 MR 은 diff_refs 가 비어 있다.
  expect(numberedFrom("gitlab", { ...lab, diff_refs: null })).toMatchObject({ head: b });
  expect(numberedFrom("gitlab", { ...lab, sha: undefined })).toBeUndefined();
  expect(numberedFrom("github", { number: 3, title: "T", url: "https://github.com/a/b/pull/3", body: "", baseRefName: "main", baseRefOid: a, headRefName: "x", headRefOid: b, isCrossRepository: true })).toMatchObject({ mr: { id: 3 }, source: "x", fork: true, head: b, base: a });
  expect(numberedFrom("gitlab", { message: "404 Not found" })).toBeUndefined();
});
