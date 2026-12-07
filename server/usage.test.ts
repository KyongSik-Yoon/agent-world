import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { UsageWatch, agyStatusPayload } from "./usage.ts";

const SAVED_ENV_KEYS = [
  "AGENT_WORLD_AGY_PAYLOAD",
  "AGENT_WORLD_CLAUDE_LIMITS",
  "AGENT_WORLD_CLAUDE_USAGE",
  "AGENT_WORLD_CLAUDE_USAGE_API",
  "AGY_HOME",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
] as const;

let savedEnv: Record<string, string | undefined> = {};
let tempDir = "";

beforeEach(async () => {
  savedEnv = {};
  for (const key of SAVED_ENV_KEYS) savedEnv[key] = process.env[key];
  tempDir = await mkdtemp(join(tmpdir(), "aw-usage-test-"));
  // 테스트 중 실제 PC 의 자격증명·API·로그를 건드리지 않도록 격리한다.
  process.env.AGENT_WORLD_CLAUDE_USAGE_API = "0";
  process.env.AGENT_WORLD_CLAUDE_LIMITS = join(tempDir, "no-claude-limits.json");
  process.env.CLAUDE_CONFIG_DIR = join(tempDir, "claude-config");
  process.env.CODEX_HOME = join(tempDir, "codex-home");
  delete process.env.AGENT_WORLD_CLAUDE_USAGE;
  delete process.env.AGENT_WORLD_AGY_PAYLOAD;
  delete process.env.AGY_HOME;
});

afterEach(async () => {
  for (const key of SAVED_ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
});

describe("UsageWatch", () => {
  test("active=false 일 때는 백그라운드 갱신을 시작하지 않고 직전 값을 반환한다", () => {
    const watch = new UsageWatch();
    let codexCalls = 0;
    const views = watch.current(() => {
      codexCalls += 1;
      return [];
    }, false);
    expect(views).toEqual([]);
    expect(codexCalls).toBe(0);
  });

  test("wake() 뒤 active=true 로 조회하면 즉시 비동기 갱신이 실행되어 새 값을 반영한다", async () => {
    const payloadPath = join(tempDir, "agy-payload.json");
    await writeFile(
      payloadPath,
      JSON.stringify({
        plan_tier: "Pro",
        quota: {
          "gemini-5h": { remaining_fraction: 0.6, reset_time: new Date(Date.now() + 3_600_000).toISOString() },
        },
      }),
    );
    process.env.AGENT_WORLD_AGY_PAYLOAD = payloadPath;

    const watch = new UsageWatch();
    let codexCalls = 0;
    const codexLogs = () => {
      codexCalls += 1;
      return [];
    };

    // 첫 활성 조회에서 백그라운드 갱신 시작
    watch.current(codexLogs, true);
    expect(codexCalls).toBe(1);
    await Bun.sleep(50);
    const first = watch.current(codexLogs, false);
    expect(first).toHaveLength(1);
    expect(first[0]?.vendor).toBe("agy");
    expect(first[0]?.windows[0]?.usedPct).toBe(40);

    // CHECK_MS(30초) 안에서는 다시 active=true 로 불러도 갱신하지 않는다.
    watch.current(codexLogs, true);
    expect(codexCalls).toBe(1);

    // wake() 후 active=true 호출 시 즉시 1회 비동기 갱신이 돈다.
    watch.wake();
    watch.current(codexLogs, true);
    expect(codexCalls).toBe(2);
    await Bun.sleep(50);
  });

  test("Codex 세션 로그 꼬리 읽기(allocUnsafe + bytesRead)가 짧은 파일의 rate_limits 를 정확히 읽는다", async () => {
    const logDir = join(tempDir, "codex-home", "sessions", "2026", "12", "07");
    await mkdir(logDir, { recursive: true });
    const logPath = join(logDir, "rollout-short.jsonl");
    const row = {
      timestamp: new Date().toISOString(),
      payload: {
        rate_limits: {
          plan_type: "pro",
          primary: { used_percent: 25, window_minutes: 300, resets_at: Math.floor((Date.now() + 3_600_000) / 1000) },
        },
      },
    };
    await writeFile(logPath, `${JSON.stringify(row)}\n`);
    process.env.AGY_HOME = join(tempDir, "agy-isolated");

    const watch = new UsageWatch();
    watch.current(() => [logPath], true);
    await Bun.sleep(50);
    const views = watch.current(() => [logPath], false);
    const codex = views.find((v) => v.vendor === "codex");
    expect(codex).toBeDefined();
    expect(codex?.plan).toBe("pro");
    expect(codex?.windows[0]?.usedPct).toBe(25);
  });
});

describe("agyStatusPayload", () => {
  test("AGY_HOME 이 격리되어 있고 AGENT_WORLD_AGY_PAYLOAD 가 없으면 undefined 를 반환한다", async () => {
    process.env.AGY_HOME = join(tempDir, "isolated-agy");
    expect(await agyStatusPayload()).toBeUndefined();
  });

  test("짧은 TTL 내 중복 호출과 파일 미존재 결과를 캐시한다", async () => {
    const existing = join(tempDir, "cache-hit.json");
    await writeFile(existing, JSON.stringify({ plan_tier: "First", quota: {} }));
    process.env.AGENT_WORLD_AGY_PAYLOAD = existing;

    const [a, b] = await Promise.all([agyStatusPayload(), agyStatusPayload()]);
    expect(a?.body.plan_tier).toBe("First");
    expect(b).toBe(a);

    // TTL(1초) 안에 파일이 바뀌어도 직전 캐시를 재사용한다.
    await writeFile(existing, JSON.stringify({ plan_tier: "Second", quota: {} }));
    const cached = await agyStatusPayload();
    expect(cached?.body.plan_tier).toBe("First");

    // 없는 파일도 짧은 TTL 동안 undefined 로 캐시된다.
    const missing = join(tempDir, "missing.json");
    process.env.AGENT_WORLD_AGY_PAYLOAD = missing;
    expect(await agyStatusPayload()).toBeUndefined();
    await writeFile(missing, JSON.stringify({ plan_tier: "Created", quota: {} }));
    expect(await agyStatusPayload()).toBeUndefined();
  });

  test("빈 파일이나 깨진 JSON 같은 일시적 쓰기 경합은 부정 캐시하지 않고 복구 직후 즉시 읽는다", async () => {
    const racy = join(tempDir, "racy-payload.json");
    await writeFile(racy, "");
    process.env.AGENT_WORLD_AGY_PAYLOAD = racy;

    // 0바이트 쓰기 경합 실패는 1초 부정 캐시에 남지 않는다.
    expect(await agyStatusPayload()).toBeUndefined();

    // 직후 정상 JSON 으로 복구되면 TTL 을 기다리지 않고 바로 읽는다.
    await writeFile(racy, JSON.stringify({ plan_tier: "Ultra", quota: {} }));
    const recovered = await agyStatusPayload();
    expect(recovered?.body.plan_tier).toBe("Ultra");
  });

  test("Antigravity 페이로드가 일시적으로 비거나 quota 가 빠져도 직전 성공 사용량을 유지한다", async () => {
    const payloadPath = join(tempDir, "agy-fallback.json");
    const resets = new Date(Date.now() + 3_600_000).toISOString();
    await writeFile(
      payloadPath,
      JSON.stringify({
        plan_tier: "Ultra",
        quota: { "gemini-5h": { remaining_fraction: 0.7, reset_time: resets } },
      }),
    );
    process.env.AGENT_WORLD_AGY_PAYLOAD = payloadPath;

    const watch = new UsageWatch();
    const codexLogs = () => [];
    watch.current(codexLogs, true);
    await Bun.sleep(60);
    expect(watch.current(codexLogs, false).find((v) => v.vendor === "agy")?.windows[0]?.usedPct).toBe(30);

    // TTL(1초) 만료 후 0바이트 쓰기 경합이 발생해도 직전 값을 유지한다.
    await Bun.sleep(1050);
    await writeFile(payloadPath, "");
    watch.wake();
    watch.current(codexLogs, true);
    await Bun.sleep(60);
    expect(watch.current(codexLogs, false).find((v) => v.vendor === "agy")?.windows[0]?.usedPct).toBe(30);

    // quota 가 비어 있는 페이로드로 덮어써져도 직전 값을 유지한다.
    await writeFile(payloadPath, JSON.stringify({ plan_tier: "Ultra", quota: {} }));
    watch.wake();
    watch.current(codexLogs, true);
    await Bun.sleep(60);
    expect(watch.current(codexLogs, false).find((v) => v.vendor === "agy")?.windows[0]?.usedPct).toBe(30);

    // TTL 만료 후 정상 새 값이 들어오면 갱신한다.
    await Bun.sleep(1050);
    await writeFile(
      payloadPath,
      JSON.stringify({
        plan_tier: "Ultra",
        quota: { "gemini-5h": { remaining_fraction: 0.5, reset_time: resets } },
      }),
    );
    watch.wake();
    watch.current(codexLogs, true);
    await Bun.sleep(60);
    expect(watch.current(codexLogs, false).find((v) => v.vendor === "agy")?.windows[0]?.usedPct).toBe(50);
  });
});
