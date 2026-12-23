import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkedOutBranch, resetBranchCacheForTest } from "./branch.ts";

afterEach(() => {
  resetBranchCacheForTest();
});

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
    resetBranchCacheForTest();
    expect(await checkedOutBranch(join(root, "repo"))).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("checkedOutBranch 는 5초 TTL 캐시와 128건 상한 퇴출을 준수한다", async () => {
  const root = await mkdtemp(join(tmpdir(), "aw-branch-cache-"));
  try {
    const repo = join(root, "repo");
    await mkdir(join(repo, ".git"), { recursive: true });
    await writeFile(join(repo, ".git/HEAD"), "ref: refs/heads/main\n");

    const t0 = 1_000_000;
    expect(await checkedOutBranch(repo, t0)).toBe("main");

    // TTL(5초) 안에는 디스크를 다시 읽지 않고 캐시된 브랜치를 돌려준다.
    await writeFile(join(repo, ".git/HEAD"), "ref: refs/heads/feat/next\n");
    expect(await checkedOutBranch(repo, t0 + 4_999)).toBe("main");

    // TTL 만료 후에는 다시 읽어 변경된 브랜치를 반영한다.
    expect(await checkedOutBranch(repo, t0 + 5_000)).toBe("feat/next");

    // 128건 초과 조회 시 가장 오래된 항목(repo)이 퇴출되어 TTL 안에서도 다시 읽힌다.
    await writeFile(join(repo, ".git/HEAD"), "ref: refs/heads/feat/evicted\n");
    for (let i = 0; i < 130; i += 1) {
      await checkedOutBranch(join(root, `other-${i}`), t0 + 5_001);
    }
    expect(await checkedOutBranch(repo, t0 + 5_002)).toBe("feat/evicted");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
