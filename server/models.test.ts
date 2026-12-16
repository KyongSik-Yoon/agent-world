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

const { defaultModel, modelCatalog, parseKeptAgyModels, startFlags } = await import("./models.ts");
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
});
