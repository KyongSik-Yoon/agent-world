import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { agyModelSaid, applyAgyModel, isAgyDefault, recoverAgySettings } from "./agymodel.ts";
import { agyComposer } from "./composer.ts";
import { resetAgyModelsForTest } from "./models.ts";
import { World } from "./world.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const SESSION = "5f0c9a1e-3b52-4f0e-9d51-0c2b7a6d1e44";
const RULE = "─".repeat(60);
const PAIR = { planner: "Gemini Neon (High)", executor: "Gemini Helium (High)" };
const ORIGINAL = `{\n    "model": "Orchestrator (Neon)",\n    "orchestrator": ${JSON.stringify(PAIR)},\n    "theme": "dark"\n}\n`;
const LABELS: Record<string, string> = { "gemini-4-neon-low": "Gemini Neon (Low)", "gemini-pro-orchestrator-neon": "Orchestrator (Neon)", "gemini-helium-low": "Gemini Helium (Low)" };

/** 실측한 agy 1.6.1 처럼 군다: `/model` 을 받으면 짝을 파일에서 읽고, 모델이 달라졌으면 파일에 적는다. */
async function fakeAgy(options: { draft?: string; argv?: string[]; writeDelayMs?: number } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "aw-agymodel-"));
  const settings = join(dir, "settings.json");
  await writeFile(settings, ORIGINAL);
  await chmod(settings, 0o640);
  // 월드가 모델 목록을 물을 때 이 PC 의 진짜 agy 를 띄우지 않게 한다.
  await mkdir(join(dir, "bin"));
  await writeFile(join(dir, "bin", "agy"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  await resetAgyModelsForTest();
  const env: Record<string, string> = { PATH: `${join(dir, "bin")}:${process.env.PATH}`, AGY_HOME: dir, XDG_STATE_HOME: join(dir, "state"), HERDR_SOCKET_PATH: join(dir, "herdr.sock") };
  const kept = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  const panes = new Map<string, { input: string; log: string[]; model: string; pair?: unknown }>();
  const pane = (id: string) => {
    let p = panes.get(id);
    if (!p) panes.set(id, (p = { input: options.draft ?? "", log: [], model: "Orchestrator (Neon)" }));
    return p;
  };
  const submit = async (id: string) => {
    const p = pane(id);
    const slug = p.input.replace("/model ", "");
    p.input = "";
    const label = LABELS[slug];
    const body = JSON.parse(await readFile(settings, "utf8"));
    if (!label) return void p.log.push("> /model", `  ⎿  Unknown model "${slug}"`);
    p.pair = label.startsWith("Orchestrator") ? body.orchestrator : undefined;
    p.log.push("> /model", `  ⎿  Model ${label === p.model ? "already " : ""}set to ${label}`);
    if (label === p.model) return;
    p.model = label;
    setTimeout(async () => writeFile(settings, JSON.stringify({ ...JSON.parse(await readFile(settings, "utf8")), model: label }, null, 2)), options.writeDelayMs ?? 0);
  };
  const server = createServer((socket) => {
    let buf = "";
    socket.on("data", async (chunk) => {
      buf += chunk.toString("utf8");
      if (!buf.includes("\n")) return;
      const { id, method, params } = JSON.parse(buf) as { id: string; method: string; params: { pane_id: string; text?: string; keys?: string[] } };
      const p = pane(params.pane_id);
      let result: unknown = {};
      if (method === "session.snapshot") {
        const at = { pane_id: "w1:p1", workspace_id: "w1", tab_id: "t1", cwd: dir, terminal_id: terminal.id };
        const agent = { ...at, agent: "agy", name: "agy-1", agent_status: terminal.status, state_change_seq: 1, agent_session: { kind: "id", value: SESSION } };
        result = { snapshot: { workspaces: [{ workspace_id: "w1", number: 1, label: "p" }], tabs: [{ tab_id: "t1", workspace_id: "w1", label: "m", number: 1 }], panes: [at], agents: [agent] } };
      } else if (method === "pane.read") result = { read: { text: [...p.log, RULE, `> ${p.input}`, RULE, "  neon │ ⏱ 3s"].join("\n") } };
      else if (method === "pane.process_info") result = { process_info: { foreground_processes: [{ name: "agy", argv: ["agy", ...(options.argv ?? [])] }] } };
      else if (method === "pane.send_input") {
        p.input += params.text ?? "";
        for (const key of params.keys ?? []) {
          if (key === "enter") await submit(params.pane_id);
          if (key === "backspace") p.input = p.input.slice(0, -1);
        }
      }
      socket.end(`${JSON.stringify({ id, result })}\n`);
    });
  });
  const terminal = { id: "term-1", status: "idle" };
  await new Promise<void>((resolve) => server.listen(env.HERDR_SOCKET_PATH, resolve));
  cleanups.push(async () => {
    await resetAgyModelsForTest();
    for (const [k, v] of Object.entries(kept)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, terminal, pane, settings, undo: join(dir, "state", "agent-world", "agy-settings-undo.json") };
}

test("입력창과 결과 줄을 읽는다 — 명령 후보·선택 창은 입력창이 아니다", () => {
  const screen = ["> /model", "  ⎿  Model set to Gemini Neon (Low)", " ┃ banner", RULE, "> /model gem", RULE, "> Orchestrator (Carbon)       gemini-pro-orchestrator", "  ↑/↓ Navigate"].join("\n");
  expect(agyComposer(screen)).toBe("> /model gem");
  expect(agyModelSaid(["> /model", "  ⎿  Model set to Gemini Neon (Low)", RULE, ">", RULE].join("\n"))).toBe("Model set to Gemini Neon (Low)");
  expect(agyComposer("Do you trust this folder?\n> Yes")).toBeUndefined();
});

test("그 세션만 바뀌고 settings.json 은 글자와 권한까지 그대로다 — 둘을 함께 바꿔도, agy 가 늦게 적어도", async () => {
  const agy = await fakeAgy({ writeDelayMs: 150 });
  const wanted = { planner: "Gemini Neon (High)", executor: "Gemini Helium (XHigh)" };
  await Promise.all([
    applyAgyModel("w1:p1", { model: "gemini-4-neon-low" }, "Gemini Neon (Low)"),
    applyAgyModel("w1:p2", { model: "gemini-pro-orchestrator-neon", pair: wanted }, "Orchestrator (Neon)"),
  ]);
  expect(agy.pane("w1:p1").model).toBe("Gemini Neon (Low)");
  expect(agy.pane("w1:p2").pair).toEqual(wanted);
  expect(await readFile(agy.settings, "utf8")).toBe(ORIGINAL);
  expect((await stat(agy.settings)).mode & 0o777).toBe(0o640);
  expect(await Bun.file(agy.undo).exists()).toBe(false);
});

test("쓰던 글이 있으면 그 글을 남기고 거절한다", async () => {
  const agy = await fakeAgy({ draft: "쓰던 글 " });
  await expect(applyAgyModel("w1:p1", { model: "gemini-4-neon-low" }, "Gemini Neon (Low)")).rejects.toMatchObject({ code: "draft" });
  expect(agy.pane("w1:p1").input).toBe("쓰던 글 ");
  expect(agy.pane("w1:p1").model).toBe("Orchestrator (Neon)");
});

test("agy 가 거절하거나 --settings 로 짝이 정해진 세션이면 알리고 기본값은 그대로다", async () => {
  const agy = await fakeAgy({ argv: ["--settings", JSON.stringify({ orchestrator: PAIR })] });
  await expect(applyAgyModel("w1:p1", { model: "nope" }, undefined)).rejects.toMatchObject({ code: "refused" });
  await expect(applyAgyModel("w1:p1", { model: "gemini-pro-orchestrator-neon", pair: { ...PAIR, executor: "Gemini Helium (XHigh)" } }, undefined)).rejects.toMatchObject({ code: "pinned_pair" });
  expect(await readFile(agy.settings, "utf8")).toBe(ORIGINAL);
});

test("되돌리기 전에 죽은 서버의 몫을 이어서 되돌리되, 그 뒤 사람이 고른 모델은 건드리지 않는다", async () => {
  const agy = await fakeAgy();
  const undo = JSON.stringify({ path: agy.settings, kept: { model: "Orchestrator (Neon)", orchestrator: PAIR }, wrote: { model: "Gemini Neon (Low)" } });
  const model = async () => JSON.parse(await readFile(agy.settings, "utf8")).model;
  await mkdir(join(agy.undo, ".."), { recursive: true });

  await writeFile(agy.settings, JSON.stringify({ model: "Gemini Neon (Low)", orchestrator: PAIR }));
  await writeFile(agy.undo, undo);
  await recoverAgySettings();
  expect(await model()).toBe("Orchestrator (Neon)");
  expect(await Bun.file(agy.undo).exists()).toBe(false);

  await writeFile(agy.settings, JSON.stringify({ model: "Gemini Helium (Low)", orchestrator: PAIR }));
  await writeFile(agy.undo, undo);
  await recoverAgySettings();
  expect(await model()).toBe("Gemini Helium (Low)");
});

test("기본값이 쓰던 모델과 같은지는 Orchestrator 의 짝까지 본다", async () => {
  await fakeAgy();
  expect(await isAgyDefault({ model: "gemini-pro-orchestrator-neon", pair: PAIR }, "Orchestrator (Neon)")).toBe(true);
  expect(await isAgyDefault({ model: "gemini-pro-orchestrator-neon", pair: { ...PAIR, executor: "Gemini Helium (XHigh)" } }, "Orchestrator (Neon)")).toBe(false);
  expect(await isAgyDefault({ model: "gemini-4-neon-low" }, "Gemini Neon (Low)")).toBe(false);
});

test("herdr 가 되살린 세션에 쓰던 모델을 다시 건다 — 일하는 동안은 기다리고, 사람이 --model 로 띄웠으면 따른다", async () => {
  const options: { argv: string[] } = { argv: ["--conversation", SESSION] };
  const agy = await fakeAgy(options);
  const log = join(agy.dir, "brain", SESSION, ".system_generated", "logs", "transcript_full.jsonl");
  await mkdir(join(log, ".."), { recursive: true });
  await writeFile(log, `${JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-22T01:00:00Z", model: "gemini-4-neon-low", content: "ok" })}\n`);
  await mkdir(join(agy.dir, "state", "agent-world"), { recursive: true });
  await writeFile(join(agy.dir, "state", "agent-world", "agy-models.json"), JSON.stringify({ models: [{ id: "gemini-4-neon", label: "Gemini Neon", efforts: ["low", "high"] }] }));
  const settled = async (world: World, want: string) => {
    for (let i = 0; i < 60 && agy.pane("w1:p1").model !== want; i += 1) {
      await world.snapshot();
      await Bun.sleep(50);
    }
    return agy.pane("w1:p1").model;
  };
  const before = new World(true);
  before.setScreenReader(() => "");
  await before.snapshot();
  await before.snapshot();
  expect(agy.pane("w1:p1").log).toEqual([]);

  // herdr 를 다시 켰다: 세션은 같고 터미널만 새것이며, 모델은 기본값(Orchestrator)이다.
  agy.terminal.id = "term-2";
  agy.terminal.status = "working";
  const after = new World(true);
  after.setScreenReader(() => "");
  for (let i = 0; i < 5; i += 1) await after.snapshot();
  await Bun.sleep(200);
  expect(agy.pane("w1:p1").log).toEqual([]);
  agy.terminal.status = "idle";
  expect(await settled(after, "Gemini Neon (Low)")).toBe("Gemini Neon (Low)");
  await Bun.sleep(600);
  expect(await readFile(agy.settings, "utf8")).toBe(ORIGINAL);

  // 보기 전용 서버와, 사람이 모델을 골라 띄운 세션에는 치지 않는다.
  const typed = agy.pane("w1:p1").log.length;
  agy.terminal.id = "term-3";
  const readonly = new World(false);
  readonly.setScreenReader(() => "");
  for (let i = 0; i < 3; i += 1) await readonly.snapshot();
  options.argv = ["--model", "gemini-helium-low"];
  for (let i = 0; i < 5; i += 1) await after.snapshot();
  await Bun.sleep(300);
  expect(agy.pane("w1:p1").log.length).toBe(typed);
});
