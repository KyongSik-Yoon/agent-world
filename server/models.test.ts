import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

// 가짜 agy: 부를 때마다 횟수를 적고 1초 뒤에 목록을 낸다.
const dir = mkdtempSync(join(tmpdir(), "aw-models-"));
const bin = join(dir, "bin");
const state = join(dir, "state");
const calls = join(dir, "calls");
await Bun.$`mkdir -p ${bin} ${state}/agent-world`.quiet();
writeFileSync(join(bin, "agy"), `#!/bin/sh\necho x >> ${calls}\nsleep 1\nprintf 'new-high\\tNew (High)\\nnew-low\\tNew (Low)\\n'\n`);
chmodSync(join(bin, "agy"), 0o755);
writeFileSync(join(state, "agent-world", "agy-models.json"), JSON.stringify({ models: [{ id: "old", label: "Old", efforts: ["high"] }] }));
const kept = { PATH: process.env.PATH, XDG_STATE_HOME: process.env.XDG_STATE_HOME };
process.env.PATH = `${bin}:${process.env.PATH}`;
process.env.XDG_STATE_HOME = state;

const { ModelError, agyModelAlias, agyPresetLabel, defaultModel, expireConfigCacheForTest, groupAgyModels, modelCatalog, parseKeptAgyModels, resetAgyModelsForTest, startFlags } = await import("./models.ts");
afterAll(() => {
  for (const [name, value] of Object.entries(kept)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

test("모양이 다른 파일은 없는 것으로 친다", () => {
  expect(parseKeptAgyModels("{")).toEqual([]);
  expect(parseKeptAgyModels('{"models":[{"id":1},{"id":"a","label":"A","efforts":["low"]}]}')).toEqual([{ id: "a", label: "A", efforts: ["low"] }]);
});

test("적어 둔 목록을 기다리지 않고 내주고, 뒤에서 다시 물어 바꾼다", async () => {
  await resetAgyModelsForTest();
  // 가짜 agy 는 1초가 걸린다. 그보다 먼저 답이 오면 기다리지 않은 것이다.
  const t0 = performance.now();
  const first = await modelCatalog("agy");
  expect(performance.now() - t0).toBeLessThan(700);
  expect(first?.models.map((m) => m.id)).toEqual(["old"]);

  let second = first;
  for (let i = 0; i < 100 && second?.models[0]?.id !== "new"; i += 1) {
    await Bun.sleep(100);
    second = await modelCatalog("agy");
  }
  expect(second?.models).toEqual([{ id: "new", label: "New", efforts: ["low", "high"] }]);
  expect((await Bun.file(calls).text()).trim().split("\n").length).toBe(1);
  for (let i = 0; i < 50; i += 1) {
    if (parseKeptAgyModels(await Bun.file(join(state, "agent-world", "agy-models.json")).text())[0]?.id === "new") break;
    await Bun.sleep(50);
  }
  expect(parseKeptAgyModels(await Bun.file(join(state, "agent-world", "agy-models.json")).text())).toEqual(second!.models);
});

describe("agy Orchestrator 프리셋", () => {
  const highPresetId = "gemini-pro-orchestrator-neon:neon-high+helium-high";
  const xhighPresetId = "gemini-pro-orchestrator-neon:neon-high+helium-xhigh";

  test("groupAgyModels 와 parseKeptAgyModels 는 조건 충족 시 두 프리셋을 gemini-pro-orchestrator-neon 뒤에 삽입한다", () => {
    const raw = [
      "gemini-4-neon-high\tGemini Neon (High)",
      "gemini-4-neon-medium\tGemini Neon (Medium)",
      "gemini-helium-high\tGemini Helium (High)",
      "gemini-helium-xhigh\tGemini Helium (XHigh)",
      "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
      "gemini-pro-orchestrator\tOrchestrator (Carbon)",
    ].join("\n");
    const grouped = groupAgyModels(raw);
    expect(grouped.map((m) => m.id)).toEqual([
      "gemini-4-neon",
      "gemini-helium",
      "gemini-pro-orchestrator-neon",
      highPresetId,
      xhighPresetId,
      "gemini-pro-orchestrator",
    ]);
    expect(agyPresetLabel(highPresetId)).toBe("Orchestrator (Neon High → Helium High)");
    expect(agyPresetLabel(xhighPresetId)).toBe("Orchestrator (Neon High → Helium XHigh)");
    expect(agyPresetLabel("gemini-4-neon")).toBeUndefined();

    const kept = parseKeptAgyModels(
      JSON.stringify({
        models: [
          { id: "gemini-4-neon", label: "Gemini Neon", efforts: ["high"] },
          { id: "gemini-helium", label: "Gemini Helium", efforts: ["high", "xhigh"] },
          { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)", efforts: [] },
        ],
      }),
    );
    expect(kept.map((m) => m.id)).toEqual(["gemini-4-neon", "gemini-helium", "gemini-pro-orchestrator-neon", highPresetId, xhighPresetId]);

    const onlyHigh = groupAgyModels(
      ["gemini-4-neon-high\tGemini Neon (High)", "gemini-helium-high\tGemini Helium (High)", "gemini-pro-orchestrator-neon\tOrchestrator (Neon)"].join("\n"),
    );
    expect(onlyHigh.map((m) => m.id)).toEqual(["gemini-4-neon", "gemini-helium", "gemini-pro-orchestrator-neon", highPresetId]);

    const missingBase = groupAgyModels(["gemini-4-neon-high\tGemini Neon (High)", "gemini-helium-xhigh\tGemini Helium (XHigh)"].join("\n"));
    expect(missingBase.map((m) => m.id)).toEqual(["gemini-4-neon", "gemini-helium"]);

    const missingNeon = groupAgyModels(["gemini-helium-high\tGemini Helium (High)", "gemini-pro-orchestrator-neon\tOrchestrator (Neon)"].join("\n"));
    expect(missingNeon.map((m) => m.id)).toEqual(["gemini-helium", "gemini-pro-orchestrator-neon"]);
  });

  test("startFlags 는 프리셋을 --model 과 --settings JSON 으로 풀고 기존 --settings 충돌을 거절한다", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "aw-agy-preset-"));
    const tmpBin = join(tmp, "bin");
    const tmpState = join(tmp, "state");
    await Bun.$`mkdir -p ${tmpBin} ${tmpState}/agent-world`.quiet();
    writeFileSync(
      join(tmpState, "agent-world", "agy-models.json"),
      JSON.stringify({
        models: [
          { id: "gemini-4-neon", label: "Gemini Neon", efforts: ["high"] },
          { id: "gemini-helium", label: "Gemini Helium", efforts: ["high", "xhigh"] },
          { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)", efforts: [] },
        ],
      }),
    );
    writeFileSync(join(tmpBin, "agy"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(tmpBin, "agy"), 0o755);
    try {
      const script = `
        import { ModelError, startFlags } from "./server/models.ts";
        const high = await startFlags("agy", ${JSON.stringify(highPresetId)}, "");
        const xhigh = await startFlags("agy", ${JSON.stringify(xhighPresetId)}, "");
        let clashStatus = 0;
        try {
          await startFlags("agy", ${JSON.stringify(highPresetId)}, "", ["--settings", "{}"]);
        } catch (e) {
          if (e instanceof ModelError) clashStatus = e.status;
        }
        let clashEqStatus = 0;
        try {
          await startFlags("agy", ${JSON.stringify(xhighPresetId)}, "", ["--settings={}"]);
        } catch (e) {
          if (e instanceof ModelError) clashEqStatus = e.status;
        }
        console.log(JSON.stringify({ high, xhigh, clashStatus, clashEqStatus }));
      `;
      const proc = Bun.spawnSync([process.execPath, "-e", script], {
        cwd: join(import.meta.dir, ".."),
        env: { ...process.env, PATH: `${tmpBin}:${process.env.PATH ?? ""}`, XDG_STATE_HOME: tmpState },
      });
      expect(proc.exitCode).toBe(0);
      const out = JSON.parse(proc.stdout.toString().trim()) as {
        high: string[];
        xhigh: string[];
        clashStatus: number;
        clashEqStatus: number;
      };
      expect(out.high).toEqual([
        "--model",
        "gemini-pro-orchestrator-neon",
        "--settings",
        JSON.stringify({ orchestrator: { planner: "Gemini Neon (High)", executor: "Gemini Helium (High)" } }),
      ]);
      expect(out.xhigh).toEqual([
        "--model",
        "gemini-pro-orchestrator-neon",
        "--settings",
        JSON.stringify({ orchestrator: { planner: "Gemini Neon (High)", executor: "Gemini Helium (XHigh)" } }),
      ]);
      expect(out.clashStatus).toBe(400);
      expect(out.clashEqStatus).toBe(400);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("sakana 모델", () => {
  test("models.json 에서 목록·기본 모델과 시작 인자를 만든다", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-world-sakana-models-"));
    const prev = process.env.SAKANA_HOME;
    process.env.SAKANA_HOME = dir;
    try {
      await writeFile(
        join(dir, "models.json"),
        JSON.stringify({
          providers: [
            {
              id: "sakana",
              models: [
                { id: "fugu-max", is_preferred: true, disabled: false },
                { id: "sakana-namazu", disabled: false },
                { id: "old-disabled", disabled: true },
              ],
            },
          ],
        }),
        "utf8",
      );
      const cat = await modelCatalog("sakana");
      expect(cat).not.toBeNull();
      expect(cat!.live).toBe(false);
      expect(cat!.models.map((m) => m.id)).toEqual(["fugu-max", "sakana-namazu"]);
      expect(await defaultModel("sakana")).toEqual({ model: "fugu-max", effort: "high" });
      expect(await startFlags("sakana", "fugu-max", "xhigh")).toEqual(["--model", "fugu-max", "--effort", "xhigh"]);
    } finally {
      if (prev === undefined) delete process.env.SAKANA_HOME;
      else process.env.SAKANA_HOME = prev;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("sakanaDefault 와 codexDefault 는 TOML 파싱 결과를 2.5초 쿨다운 캐시하고 만료 후 변경을 반영한다", async () => {
    const sakanaDir = await mkdtemp(join(tmpdir(), "agent-world-sakana-toml-"));
    const codexDir = await mkdtemp(join(tmpdir(), "agent-world-codex-toml-"));
    const prevSakana = process.env.SAKANA_HOME;
    const prevCodex = process.env.CODEX_HOME;
    process.env.SAKANA_HOME = sakanaDir;
    process.env.CODEX_HOME = codexDir;
    try {
      await writeFile(join(sakanaDir, "config.toml"), 'model = "sakana-namazu"\nreasoning_effort = "xhigh"\n', "utf8");
      expect(await defaultModel("sakana")).toEqual({ model: "sakana-namazu", effort: "xhigh" });
      expect(await defaultModel("sakana")).toEqual({ model: "sakana-namazu", effort: "xhigh" });
      await Bun.sleep(15);
      await writeFile(join(sakanaDir, "config.toml"), 'model = "fugu-max"\neffort = "high"\n', "utf8");
      // 쿨다운 내에는 stat 을 생략해 기존 캐시를 돌려주고, 쿨다운 만료 후 새 값을 읽는다.
      expect(await defaultModel("sakana")).toEqual({ model: "sakana-namazu", effort: "xhigh" });
      expireConfigCacheForTest();
      expect(await defaultModel("sakana")).toEqual({ model: "fugu-max", effort: "high" });

      await writeFile(join(codexDir, "config.toml"), 'model = "gpt-5.4"\nmodel_reasoning_effort = "high"\n[profiles.fast]\nmodel = "ignored"\n', "utf8");
      expect(await defaultModel("codex")).toEqual({ model: "gpt-5.4", effort: "high" });
      expect(await defaultModel("codex")).toEqual({ model: "gpt-5.4", effort: "high" });
      await Bun.sleep(15);
      await writeFile(join(codexDir, "config.toml"), 'model = "gpt-5.5"\nmodel_reasoning_effort = "medium"\n', "utf8");
      expect(await defaultModel("codex")).toEqual({ model: "gpt-5.4", effort: "high" });
      expireConfigCacheForTest();
      expect(await defaultModel("codex")).toEqual({ model: "gpt-5.5", effort: "medium" });
    } finally {
      if (prevSakana === undefined) delete process.env.SAKANA_HOME;
      else process.env.SAKANA_HOME = prevSakana;
      if (prevCodex === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodex;
      await rm(sakanaDir, { recursive: true, force: true });
      await rm(codexDir, { recursive: true, force: true });
    }
  });

  test("codexModels 와 sakanaModelsRaw 는 비원자적 쓰기 도중 일시 JSON 파싱 실패 시 기존 정상 캐시를 유지한다", async () => {
    const codexDir = await mkdtemp(join(tmpdir(), "agent-world-codex-corrupt-"));
    const sakanaDir = await mkdtemp(join(tmpdir(), "agent-world-sakana-corrupt-"));
    const prevCodex = process.env.CODEX_HOME;
    const prevSakana = process.env.SAKANA_HOME;
    process.env.CODEX_HOME = codexDir;
    process.env.SAKANA_HOME = sakanaDir;
    try {
      const codexPath = join(codexDir, "models_cache.json");
      await writeFile(
        codexPath,
        JSON.stringify({
          models: [{ slug: "gpt-5.4", display_name: "GPT 5.4", visibility: "list", supported_reasoning_levels: [{ effort: "high" }] }],
        }),
        "utf8",
      );
      expect((await modelCatalog("codex"))?.models.map((m) => m.id)).toEqual(["gpt-5.4"]);

      // 반쯤 쓰여 깨진 JSON -> 빈 배열로 가리지 않고 기존 캐시 유지.
      await Bun.sleep(15);
      await writeFile(codexPath, '{"models": [{"slug": "gpt-5.5"', "utf8");
      expect((await modelCatalog("codex"))?.models.map((m) => m.id)).toEqual(["gpt-5.4"]);

      // 쓰기 완료 -> 새 모델 목록 즉시 반영.
      await Bun.sleep(15);
      await writeFile(
        codexPath,
        JSON.stringify({
          models: [{ slug: "gpt-5.5", display_name: "GPT 5.5", visibility: "list", supported_reasoning_levels: [{ effort: "medium" }] }],
        }),
        "utf8",
      );
      expect((await modelCatalog("codex"))?.models.map((m) => m.id)).toEqual(["gpt-5.5"]);

      const sakanaPath = join(sakanaDir, "models.json");
      await writeFile(
        sakanaPath,
        JSON.stringify({ providers: [{ models: [{ id: "fugu-max", is_preferred: true }] }] }),
        "utf8",
      );
      expect((await modelCatalog("sakana"))?.models.map((m) => m.id)).toEqual(["fugu-max"]);

      await Bun.sleep(15);
      await writeFile(sakanaPath, '{"providers": [{"models": [', "utf8");
      expect((await modelCatalog("sakana"))?.models.map((m) => m.id)).toEqual(["fugu-max"]);
      expect(await defaultModel("sakana")).toEqual({ model: "fugu-max", effort: "high" });

      await Bun.sleep(15);
      await writeFile(
        sakanaPath,
        JSON.stringify({ providers: [{ models: [{ id: "sakana-namazu", is_preferred: true }] }] }),
        "utf8",
      );
      expect((await modelCatalog("sakana"))?.models.map((m) => m.id)).toEqual(["sakana-namazu"]);
    } finally {
      if (prevCodex === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodex;
      if (prevSakana === undefined) delete process.env.SAKANA_HOME;
      else process.env.SAKANA_HOME = prevSakana;
      await rm(codexDir, { recursive: true, force: true });
      await rm(sakanaDir, { recursive: true, force: true });
    }
  });
});

test("agyModelAlias 는 agy 카탈로그의 id·label 불일치 짝을 양방향 정규화 키로 돌려주고 프리셋은 제외한다", async () => {
  await resetAgyModelsForTest();
  const prevState = process.env.XDG_STATE_HOME;
  const tmpState = await mkdtemp(join(tmpdir(), "aw-agy-alias-"));
  process.env.XDG_STATE_HOME = tmpState;
  try {
    await Bun.$`mkdir -p ${join(tmpState, "agent-world")}`.quiet();
    await writeFile(
      join(tmpState, "agent-world", "agy-models.json"),
      JSON.stringify({
        models: [
          { id: "gemini-4-neon", label: "Gemini Neon", efforts: ["high"] },
          { id: "gemini-5-krypton", label: "Gemini Krypton", efforts: ["high"] },
          { id: "gemini-helium", label: "Gemini Helium", efforts: ["high"] },
          { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)", efforts: [] },
        ],
      }),
      "utf8",
    );
    await modelCatalog("agy");
    expect(agyModelAlias("gemini-4-neon")).toBe("gemini-neon");
    expect(agyModelAlias("gemini-neon")).toBe("gemini-4-neon");
    expect(agyModelAlias("gemini-5-krypton")).toBe("gemini-krypton");
    expect(agyModelAlias("gemini-krypton")).toBe("gemini-5-krypton");
    expect(agyModelAlias("gemini-helium")).toBeUndefined();
    expect(agyModelAlias("gemini-pro-orchestrator-neon")).toBe("orchestrator-neon");
    expect(agyModelAlias("orchestrator-neon")).toBe("gemini-pro-orchestrator-neon");
    expect(agyModelAlias("orchestrator-neon-high-helium-high")).toBeUndefined();
  } finally {
    await resetAgyModelsForTest();
    if (prevState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevState;
    await rm(tmpState, { recursive: true, force: true });
  }
});

test("목록에 없는 모델과 받지 않는 effort 오류 메시지에 해당 하네스의 허용 목록을 함께 안내한다", async () => {
  let badModel: unknown;
  try {
    await startFlags("claude", "claude-opus-5-6", "high");
  } catch (e) {
    badModel = e;
  }
  expect(badModel).toBeInstanceOf(ModelError);
  const modelErr = badModel as InstanceType<typeof ModelError>;
  expect(modelErr.status).toBe(400);
  expect(modelErr.text.ko).toContain("목록에 없는 모델입니다: claude-opus-5-6");
  expect(modelErr.text.ko).toContain("허용: opus, fable, sonnet, haiku");
  expect(modelErr.text.en).toContain("allowed: opus, fable, sonnet, haiku");

  let badEffort: unknown;
  try {
    await startFlags("claude", "opus", "ultra");
  } catch (e) {
    badEffort = e;
  }
  expect(badEffort).toBeInstanceOf(ModelError);
  const effortErr = badEffort as InstanceType<typeof ModelError>;
  expect(effortErr.status).toBe(400);
  expect(effortErr.text.ko).toContain("허용: low, medium, high, xhigh, max");
  expect(effortErr.text.en).toContain("allowed: low, medium, high, xhigh, max");
});
