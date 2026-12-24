import { afterEach, describe, expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { claudeCwdSlug } from "./adapters/claude.ts";
import { agySkills, claudeSkills, projectSlug, resetSkillsCacheForTest, sakanaSkills } from "./skills.ts";

async function writeSkill(root: string, dir: string, body: string): Promise<void> {
  const full = join(root, "skills", dir);
  await mkdir(full, { recursive: true });
  await writeFile(join(full, "SKILL.md"), body, "utf8");
}

describe("agySkills", () => {
  const prevHome = process.env.HOME;
  const prevAgyHome = process.env.AGY_HOME;
  const dirs: string[] = [];

  afterEach(async () => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevAgyHome === undefined) delete process.env.AGY_HOME;
    else process.env.AGY_HOME = prevAgyHome;
    while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
  });

  test("프로젝트·개인(~/.gemini/config)·전역 공용(~/.agents)·플러그인 우선순위로 스킬을 모은다", async () => {
    const home = await mkdtemp(join(tmpdir(), "agent-world-agy-skills-"));
    dirs.push(home);
    const project = join(home, "repo");
    const sub = join(project, "sub");
    await mkdir(sub, { recursive: true });

    // 프로젝트 스킬
    await writeSkill(join(project, ".agents"), "proj-only", "---\nname: proj-only\ndescription: 프로젝트 전용\n---\n");
    await writeSkill(join(project, ".agents"), "overlap", "---\nname: overlap\ndescription: 프로젝트 버전\n---\n");

    // 개인 설정(~/.gemini/config/skills)
    await writeSkill(join(home, ".gemini", "config"), "overlap", "---\nname: overlap\ndescription: 개인 설정 버전\n---\n");
    await writeSkill(join(home, ".gemini", "config"), "shared-dup", "---\nname: shared-dup\ndescription: 개인 설정 우선\n---\n");

    // 전역 공용(~/.agents/skills)
    await writeSkill(join(home, ".agents"), "shared-dup", "---\nname: shared-dup\ndescription: 전역 공용 버전\n---\n");
    await writeSkill(join(home, ".agents"), "global-shared", "---\nname: global-shared\ndescription: 전역 공용 스킬\n---\n");
    await writeSkill(join(home, ".agents"), "hidden", "---\nname: hidden\ndescription: 슬래시 제외\ndisable-slash-command: true\n---\n");
    await mkdir(join(home, ".agents", "skills", "synced"), { recursive: true });

    // 플러그인
    await writeSkill(join(home, ".gemini", "config", "plugins", "demo"), "check", "---\nname: check\ndescription: 플러그인 스킬\n---\n");

    process.env.HOME = home;
    delete process.env.AGY_HOME;

    const list = await agySkills(sub, "ko");
    const byName = new Map(list.map((s) => [s.name, s]));

    expect(byName.get("proj-only")?.description).toBe("프로젝트 전용");
    expect(byName.get("overlap")?.description).toBe("프로젝트 버전");
    expect(byName.get("shared-dup")?.description).toBe("개인 설정 우선");
    expect(byName.get("global-shared")?.description).toBe("전역 공용 스킬");
    expect(byName.get("demo:check")?.description).toBe("플러그인 스킬");
    expect(byName.has("hidden")).toBe(false);
    expect(byName.has("synced")).toBe(false);
  });

  test("AGY_HOME 을 임시 폴더로 돌리면 실제 홈의 ~/.agents/skills 를 섞지 않는다", async () => {
    const home = await mkdtemp(join(tmpdir(), "agent-world-agy-iso-"));
    const fake = await mkdtemp(join(tmpdir(), "agent-world-agy-fake-"));
    dirs.push(home, fake);

    await writeSkill(join(home, ".agents"), "global-shared", "---\nname: global-shared\ndescription: 실제 홈 스킬\n---\n");
    await writeSkill(join(fake, "config"), "fake-skill", "---\nname: fake-skill\ndescription: 격리 환경 스킬\n---\n");

    process.env.HOME = home;
    process.env.AGY_HOME = join(fake, "agy");

    const list = await agySkills(join(fake, "repo"), "ko");
    const names = new Set(list.map((s) => s.name));

    expect(names.has("fake-skill")).toBe(true);
    expect(names.has("global-shared")).toBe(false);
  });
});

describe("sakanaSkills", () => {
  const prevHome = process.env.HOME;
  const prevSakanaHome = process.env.SAKANA_HOME;
  const dirs: string[] = [];

  afterEach(async () => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevSakanaHome === undefined) delete process.env.SAKANA_HOME;
    else process.env.SAKANA_HOME = prevSakanaHome;
    while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
  });

  test("프로젝트(.sakana/.agents)·개인(~/.sakana)·전역 공용(~/.agents) 우선순위로 스킬과 내장 명령을 모은다", async () => {
    const home = await mkdtemp(join(tmpdir(), "agent-world-sakana-skills-"));
    dirs.push(home);
    const project = join(home, "repo");
    const sub = join(project, "sub");
    await mkdir(sub, { recursive: true });

    await writeSkill(join(project, ".sakana"), "overlap", "---\nname: overlap\ndescription: 프로젝트 sakana 버전\n---\n");
    await writeSkill(join(project, ".agents"), "overlap", "---\nname: overlap\ndescription: 프로젝트 agents 버전\n---\n");
    await writeSkill(join(home, ".sakana"), "personal", "---\nname: personal\ndescription: 개인 sakana 스킬\n---\n");
    await writeSkill(join(home, ".agents"), "global-shared", "---\nname: global-shared\ndescription: 전역 공용 스킬\n---\n");

    process.env.HOME = home;
    delete process.env.SAKANA_HOME;

    const list = await sakanaSkills(sub, "ko");
    const byName = new Map(list.map((s) => [s.name, s]));

    for (const cmd of ["help", "status", "usage", "model", "effort", "compact", "copy", "edit", "clear", "resume", "fork", "rename", "login", "logout", "exit"]) {
      expect(byName.has(cmd)).toBe(true);
    }
    expect(byName.get("overlap")?.description).toBe("프로젝트 sakana 버전");
    expect(byName.get("personal")?.description).toBe("개인 sakana 스킬");
    expect(byName.get("global-shared")?.description).toBe("전역 공용 스킬");
  });
});

describe("claudeSkills 바이트 스캔·증분·in-flight·머리말 캐시", () => {
  const prevClaudeDir = process.env.CLAUDE_CONFIG_DIR;
  const dirs: string[] = [];

  afterEach(async () => {
    resetSkillsCacheForTest();
    if (prevClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevClaudeDir;
    while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
  });

  const listingRow = (names: string[], lines: string[]): string =>
    JSON.stringify({
      type: "attachment",
      attachment: {
        type: "skill_listing",
        names,
        content: lines.join("\n"),
      },
    });

  test("바이트 스캔으로 skill_listing 만 디코딩하고 미완성 끝줄은 보류한 뒤 개행 후 이어 읽는다", async () => {
    const cfg = await mkdtemp(join(tmpdir(), "agent-world-claude-skills-"));
    const cwd = join(cfg, "repo");
    dirs.push(cfg);
    await mkdir(cwd, { recursive: true });
    process.env.CLAUDE_CONFIG_DIR = cfg;
    resetSkillsCacheForTest();

    const logPath = join(cfg, "session.jsonl");
    const pad = JSON.stringify({ type: "progress", data: "x".repeat(50_000) });
    const row1 = listingRow(["alpha", "beta"], ["- alpha: 첫 번째 설명", "- beta: 두 번째 설명"]);
    const row2 = listingRow(["gamma"], ["- gamma: 나중에 추가된 스킬"]);
    // 두 번째 skill_listing 줄은 개행 없이 절반만 먼저 기록해 미완성 끝줄 보류를 검증한다.
    await writeFile(logPath, `${pad}\n${row1}\n${pad}\n${row2.slice(0, 20)}`, "utf8");

    // 동시 호출 시 in-flight 병합으로 동일한 결과를 안전하게 반환한다.
    const [firstA, firstB] = await Promise.all([claudeSkills(logPath, cwd, "ko"), claudeSkills(logPath, cwd, "ko")]);
    expect(firstA).toEqual(firstB);
    expect(firstA.find((s) => s.name === "alpha")?.description).toBe("첫 번째 설명");
    expect(firstA.find((s) => s.name === "gamma")).toBeUndefined();

    // 나머지 바이트와 개행이 붙으면 증분 바이트 스캔으로 새 스킬만 이어 읽는다.
    await appendFile(logPath, `${row2.slice(20)}\n`, "utf8");
    const second = await claudeSkills(logPath, cwd, "ko");
    expect(second.find((s) => s.name === "gamma")?.description).toBe("나중에 추가된 스킬");
  });

  test("로그가 없을 때 같은 프로젝트 최근 로그 앞머리에서 바이트 스캔으로 스킬 목록을 빌려 온다", async () => {
    const cfg = await mkdtemp(join(tmpdir(), "agent-world-claude-borrow-"));
    const cwd = join(cfg, "my-repo");
    dirs.push(cfg);
    await mkdir(cwd, { recursive: true });
    process.env.CLAUDE_CONFIG_DIR = cfg;
    resetSkillsCacheForTest();

    const slug = cwd.replace(/[^A-Za-z0-9]/g, "-");
    const projDir = join(cfg, "projects", slug);
    await mkdir(projDir, { recursive: true });
    const oldLog = join(projDir, "old.jsonl");
    const row = listingRow(["borrowed-skill"], ["- borrowed-skill: 빌려 온 스킬"]);
    await writeFile(oldLog, `${JSON.stringify({ type: "progress", pad: "a".repeat(20_000) })}\n${row}\n`, "utf8");

    const list = await claudeSkills(undefined, cwd, "ko");
    expect(list.find((s) => s.name === "borrowed-skill")?.description).toBe("빌려 온 스킬");

    // 끝 슬래시가 붙은 cwd 도 claudeCwdSlug 와 동일하게 정규화돼 같은 프로젝트 로그를 빌려 온다.
    expect(projectSlug("/home/sam/repo/")).toBe(claudeCwdSlug("/home/sam/repo/"));
    expect(projectSlug("/home/sam/repo///")).toBe(claudeCwdSlug("/home/sam/repo///"));
    expect(projectSlug("/")).toBe(claudeCwdSlug("/"));
    resetSkillsCacheForTest();
    const listTrailing = await claudeSkills(undefined, `${cwd}/`, "ko");
    expect(listTrailing.find((s) => s.name === "borrowed-skill")?.description).toBe("빌려 온 스킬");
  });

  test("SKILL.md 는 긴 본문에서도 앞머리 머리말만 정확히 읽고 mtimeMs·size 변경 시 캐시를 갱신한다", async () => {
    const cfg = await mkdtemp(join(tmpdir(), "agent-world-claude-front-"));
    const cwd = join(cfg, "repo");
    dirs.push(cfg);
    await mkdir(cwd, { recursive: true });
    process.env.CLAUDE_CONFIG_DIR = cfg;
    resetSkillsCacheForTest();

    const skillPath = join(cfg, "skills", "big-doc", "SKILL.md");
    await mkdir(join(cfg, "skills", "big-doc"), { recursive: true });
    // 본문이 20KB(> 8KB 앞머리 읽기 창)인 SKILL.md
    await writeFile(skillPath, `---\nname: big-doc\ndescription: 첫 설명\nargument-hint: "[대상]"\n---\n${"본문 내용\n".repeat(3000)}`, "utf8");

    const first = await claudeSkills(undefined, cwd, "ko");
    expect(first.find((s) => s.name === "big-doc")).toEqual({ name: "big-doc", description: "첫 설명", hint: "[대상]" });

    // 파일 내용과 mtime 을 바꾸고 디스크 TTL 캐시를 비우면 frontCache 가 새 mtimeMs:size 를 감지해 갱신한다.
    await writeFile(skillPath, `---\nname: big-doc\ndescription: 바뀐 설명\n---\n${"짧은 본문\n".repeat(20)}`, "utf8");
    const future = new Date(Date.now() + 5_000);
    await utimes(skillPath, future, future);
    resetSkillsCacheForTest();

    const updated = await claudeSkills(undefined, cwd, "ko");
    expect(updated.find((s) => s.name === "big-doc")?.description).toBe("바뀐 설명");
  });
});
