import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkedOutBranch } from "./branch.ts";

test("체크아웃된 브랜치를 .git/HEAD 에서 읽는다", async () => {
  const root = await mkdtemp(join(tmpdir(), "aw-branch-"));
  try {
    // 커밋이 없는 저장소도 HEAD 는 브랜치를 가리킨다.
    await mkdir(join(root, "repo/.git"), { recursive: true });
    await mkdir(join(root, "repo/src/deep"), { recursive: true });
    await writeFile(join(root, "repo/.git/HEAD"), "ref: refs/heads/main\n");
    expect(await checkedOutBranch(join(root, "repo"))).toBe("main");
    expect(await checkedOutBranch(join(root, "repo/src/deep"))).toBe("main");

    // 워크트리: .git 은 gitdir 을 적은 파일이다.
    await mkdir(join(root, "repo/.git/worktrees/wt"), { recursive: true });
    await writeFile(join(root, "repo/.git/worktrees/wt/HEAD"), "ref: refs/heads/feat/a-b\n");
    await mkdir(join(root, "wt"));
    await writeFile(join(root, "wt/.git"), `gitdir: ${join(root, "repo/.git/worktrees/wt")}\n`);
    expect(await checkedOutBranch(join(root, "wt"))).toBe("feat/a-b");

    // 커밋을 직접 체크아웃했으면 브랜치가 없다.
    await writeFile(join(root, "repo/.git/HEAD"), "11b1cc5e0f3a4d5b6c7d8e9f0a1b2c3d4e5f6a7b\n");
    expect(await checkedOutBranch(join(root, "repo"))).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
