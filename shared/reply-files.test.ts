import { describe, expect, test } from "bun:test";
import { extractReplyFiles, parseFileRef } from "./reply-files.ts";

describe("parseFileRef", () => {
  test("절대·상대·홈 경로와 프래그먼트·줄 번호를 파싱한다", () => {
    expect(parseFileRef("/home/sam/dev/git-repo/opensky/design/screens/claude.jpg")).toEqual({
      raw: "/home/sam/dev/git-repo/opensky/design/screens/claude.jpg",
      path: "/home/sam/dev/git-repo/opensky/design/screens/claude.jpg",
      name: "claude.jpg",
      ext: "jpg",
      kind: "image",
    });

    expect(parseFileRef("design/prototype.html#claude")).toEqual({
      raw: "design/prototype.html#claude",
      path: "design/prototype.html",
      name: "prototype.html",
      ext: "html",
      kind: "text",
      anchor: "#claude",
    });

    expect(parseFileRef("SECURITY.md")).toEqual({
      raw: "SECURITY.md",
      path: "SECURITY.md",
      name: "SECURITY.md",
      ext: "md",
      kind: "markdown",
    });

    expect(parseFileRef("server/index.ts:42:10")).toEqual({
      raw: "server/index.ts:42:10",
      path: "server/index.ts",
      name: "index.ts",
      ext: "ts",
      kind: "text",
      line: 42,
    });

    // 폴더 없이 이름과 줄만 적은 것. 앞머리가 주소처럼 생겼어도 파일이다.
    expect(parseFileRef("Foo.kt:42")).toMatchObject({ path: "Foo.kt", name: "Foo.kt", line: 42 });

    // 범위로 적으면 첫 줄을 가리킨다.
    for (const at of ["server/index.ts:42-58", "server/index.ts:42~58", "server/index.ts:42,58", "server/index.ts:L42"]) expect(parseFileRef(at)).toMatchObject({ path: "server/index.ts", line: 42 });

    expect(parseFileRef("~/dev/project/README.md#L15-L20")).toEqual({
      raw: "~/dev/project/README.md#L15-L20",
      path: "~/dev/project/README.md",
      name: "README.md",
      ext: "md",
      kind: "markdown",
      line: 15,
    });
  });

  test("슬래시 명령·해시·버전·스킴·일반 코드 조각은 걸러 낸다", () => {
    for (const nonFile of [
      "/login",
      "/compact",
      "09eb7d6",
      "claude",
      "2.1.351",
      "v2.1.351",
      "agent.cwd",
      "foo.bar",
      "mailto:test@local",
      "localhost:4780",
      "127.0.0.1:4780",
      "example.com:443",
      "file:///tmp/a.png",
      "npm run build",
      "bun test server/reply-files.test.ts shared/reply-files.test.ts web/highlight.test.ts",
      "sh scripts/bump-version.sh",
      "git add server/index.ts",
      "--yolo",
      "dir/",
      "a.ts && b.ts",
    ]) {
      expect(parseFileRef(nonFile)).toBeNull();
    }
  });
});

describe("extractReplyFiles", () => {
  test("응답 마크다운에서 인라인 코드와 로컬 링크를 중복 없이 추출하고 코드 블록은 건너뛴다", () => {
    const reply = [
      "커밋은 `09eb7d6` 이에요.",
      "- `/home/sam/dev/git-repo/opensky/design/screens/settings-switch.jpg`: 설정",
      "- `/home/sam/dev/git-repo/opensky/design/screens/claude.jpg`: 체크",
      "- 터미널에서 `claude` → `/login` 하세요.",
      "프로토타입은 `design/prototype.html#claude` 를 열면 돼요.",
      "자세한 내용은 [보안 문서](SECURITY.md) 와 `SECURITY.md` 참고.",
      "```ts",
      "// 코드 블록 안의 `fake/inside-fence.ts` 는 무시한다",
      "```",
    ].join("\n");

    const files = extractReplyFiles(reply);
    expect(files.map((f) => f.path)).toEqual([
      "/home/sam/dev/git-repo/opensky/design/screens/settings-switch.jpg",
      "/home/sam/dev/git-repo/opensky/design/screens/claude.jpg",
      "design/prototype.html",
      "SECURITY.md",
    ]);
    expect(files[0]!.kind).toBe("image");
    expect(files[2]!.anchor).toBe("#claude");
    expect(files[3]!.kind).toBe("markdown");
  });
});
