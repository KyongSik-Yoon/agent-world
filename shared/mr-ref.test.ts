import { describe, expect, test } from "bun:test";
import { type RepoRef, MR_ID, mrOfCode, mrOfUrl, mrUrl, repoOfRemote, splitMrs } from "./mr-ref.ts";

const lab: RepoRef = { forge: "gitlab", host: "gitlab.example.com", path: "farm/sub/barn" };
const hub: RepoRef = { forge: "github", host: "github.com", path: "farm/barn" };

describe("repoOfRemote", () => {
  test("ssh·https·scp 꼴을 같은 저장소로 읽고, 아이디·토큰·포트는 싣지 않는다", () => {
    for (const url of [
      "git@gitlab.example.com:Farm/Sub/Barn.git",
      "gitlab.example.com:farm/sub/barn",
      "ssh://git@gitlab.example.com:2222/farm/sub/barn.git",
      "https://oauth2:glpat-secret@GitLab.example.com:8443/farm/sub/barn.git/",
    ])
      expect(repoOfRemote(url)).toEqual(lab);
    for (const url of ["git@github.com:farm/barn.git", "https://github.com/Farm/Barn", "ssh://git@ssh.github.com:443/farm/barn.git"]) expect(repoOfRemote(url)).toEqual(hub);
  });

  test("이 PC 의 폴더나 알 수 없는 꼴이면 없다", () => {
    for (const url of ["/srv/git/barn.git", "../barn.git", "./a:b/c", "file:///srv/git/barn.git", "C:/git/barn", "ext::sh -c x", "https://github.com/", ""]) expect(repoOfRemote(url)).toBeUndefined();
  });
});

describe("mrOfUrl", () => {
  test("이 저장소의 MR·PR 주소만 받는다", () => {
    const at = "https://gitlab.example.com/farm/sub/barn";
    for (const tail of ["/-/merge_requests/1398", "/merge_requests/1398", "/-/merge_requests/1398/", "/-/merge_requests/1398/diffs", "/-/merge_requests/1398/commits"]) expect(mrOfUrl(at + tail, lab)).toBe(1398);
    expect(mrOfUrl("https://GitLab.example.com/Farm/Sub/Barn/-/merge_requests/7", lab)).toBe(7);
    for (const tail of ["", "/", "/files", "/commits"]) expect(mrOfUrl(`https://github.com/farm/barn/pull/42${tail}`, hub)).toBe(42);
  });

  test("댓글 자리·특정 판·이슈·다른 저장소는 바깥 링크로 둔다", () => {
    const at = "https://gitlab.example.com/farm/sub/barn/-";
    for (const url of [
      `${at}/merge_requests/1398#note_55`,
      `${at}/merge_requests/1398/diffs?commit_id=abc`,
      `${at}/merge_requests/1398/pipelines`,
      `${at}/merge_requests/0`,
      `${at}/merge_requests/012`,
      `${at}/merge_requests/1234567890`,
      `${at}/issues/1398`,
      "https://gitlab.example.com/farm/sub/barn2/-/merge_requests/1",
      "https://gitlab.example.com/farm/barn/-/merge_requests/1",
      "https://evil.example.com/farm/sub/barn/-/merge_requests/1",
      "https://gitlab.example.com.evil.com/farm/sub/barn/-/merge_requests/1",
      "javascript:alert(1)",
      "없는 주소",
    ])
      expect(mrOfUrl(url, lab)).toBeUndefined();
    for (const tail of ["pull/42#issuecomment-1", "pull/42#discussion_r2", "pull/42/files#r3", "issues/42", "pull/42/checks"]) expect(mrOfUrl(`https://github.com/farm/barn/${tail}`, hub)).toBeUndefined();
    expect(mrOfUrl("https://github.com/farm/barn/pull/42", lab)).toBeUndefined();
  });

  test("지어낸 주소를 되읽으면 같은 번호다", () => {
    expect(mrOfUrl(mrUrl(lab, 12), lab)).toBe(12);
    expect(mrOfUrl(mrUrl(hub, 12), hub)).toBe(12);
  });
});

test("인라인 코드로 부른 번호", () => {
  for (const [code, id] of [["!1392", 1392], ["MR !1392", 1392], ["MR!1392", 1392], ["!0", undefined], ["!012", undefined], ["!1234567890", undefined], ["!important", undefined], ["#42", undefined], ["PR #42", undefined], ["a !12", undefined]] as const) expect(mrOfCode(code, lab)).toBe(id);
  for (const [code, id] of [["PR #42", 42], ["PR#42", 42], ["#42", undefined], ["!42", undefined], ["MR !42", undefined]] as const) expect(mrOfCode(code, hub)).toBe(id);
});

test("보통 글에서는 MR·PR 이 붙은 번호만 가른다", () => {
  expect(splitMrs("먼저 MR !12를 보고 MR!7, !9 와 #3 은 둔다", lab)).toEqual(["먼저 ", { id: 12, text: "MR !12" }, "를 보고 ", { id: 7, text: "MR!7" }, ", !9 와 #3 은 둔다"]);
  expect(splitMrs("PR #42.", hub)).toEqual([{ id: 42, text: "PR #42" }, "."]);
  for (const text of ["XMR !12", "MR !012", "MR !12abc", "MR !1234567890", "PR #12", "MR 12", ""]) expect(splitMrs(text, lab)).toEqual(text ? [text] : []);
});

test("MR_ID 는 양의 정수 아홉 자리까지", () => {
  for (const ok of ["1", "999999999"]) expect(MR_ID.test(ok)).toBe(true);
  for (const no of ["0", "01", "-1", "1.5", "1e3", "1234567890", "1\n", " 1", "1;ls", "--upload-pack=x", ""]) expect(MR_ID.test(no)).toBe(false);
});
