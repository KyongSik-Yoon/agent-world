import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { agySkills, sakanaSkills } from "./skills.ts";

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
