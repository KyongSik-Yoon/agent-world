import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

/**
 * 폴더에 지금 체크아웃된 브랜치 이름. `.git/HEAD` 만 읽는다(git 을 띄우지 않는다). 저장소 밖이거나 브랜치 없이 커밋을 직접
 * 체크아웃했으면(detached) undefined.
 *
 * 하네스 로그의 브랜치가 믿을 수 없을 때 쓴다 — Claude 는 커밋이 하나도 없는 저장소에서 뜬 세션에 브랜치를 "HEAD" 로 적고,
 * 첫 커밋 뒤에도 그 세션이 끝날 때까지 고치지 않는다.
 */
export async function checkedOutBranch(dir: string): Promise<string | undefined> {
  for (let d = dir; d; d = dirname(d)) {
    const head = await headOf(join(d, ".git"));
    if (head !== undefined) return /^ref: refs\/heads\/(.+)$/m.exec(head)?.[1]?.trim();
    if (dirname(d) === d) break;
  }
  return undefined;
}

/** `.git` 이 폴더면 그 안의 HEAD, 파일이면(워크트리·서브모듈) 거기 적힌 gitdir 의 HEAD. 이 층에 `.git` 이 없으면 undefined. */
async function headOf(dotGit: string): Promise<string | undefined> {
  try {
    return await readFile(join(dotGit, "HEAD"), "utf8");
  } catch {
    // 폴더가 아니다 — 파일인지 본다.
  }
  try {
    const gitdir = /^gitdir: (.+)$/m.exec(await readFile(dotGit, "utf8"))?.[1]?.trim();
    return gitdir ? await readFile(join(resolve(dirname(dotGit), gitdir), "HEAD"), "utf8") : "";
  } catch {
    return undefined;
  }
}
