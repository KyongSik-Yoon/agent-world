import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { UsageWatch, agyStatusPayload, claudeWindows, resetUsageForTest, sakanaUsage, usageWindows } from "./usage.ts";

const SAVED_ENV_KEYS = [
  "AGENT_WORLD_AGY_PAYLOAD",
  "AGENT_WORLD_CLAUDE_LIMITS",
  "AGENT_WORLD_CLAUDE_USAGE",
  "AGENT_WORLD_CLAUDE_USAGE_API",
  "AGENT_WORLD_SAKANA_USAGE",
  "AGENT_WORLD_SAKANA_USAGE_API",
  "AGY_HOME",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "SAKANA_API_KEY",
  "SAKANA_BASE_URL",
  "SAKANA_HOME",
] as const;

let savedEnv: Record<string, string | undefined> = {};
let tempDir = "";

beforeEach(async () => {
  resetUsageForTest();
  savedEnv = {};
  for (const key of SAVED_ENV_KEYS) savedEnv[key] = process.env[key];
  tempDir = await mkdtemp(join(tmpdir(), "aw-usage-test-"));
  // 테스트 중 실제 PC 의 자격증명·API·로그를 건드리지 않도록 격리한다.
  process.env.AGENT_WORLD_CLAUDE_USAGE_API = "0";
  process.env.AGENT_WORLD_SAKANA_USAGE_API = "0";
  process.env.AGENT_WORLD_CLAUDE_LIMITS = join(tempDir, "no-claude-limits.json");
  process.env.CLAUDE_CONFIG_DIR = join(tempDir, "claude-config");
  process.env.CODEX_HOME = join(tempDir, "codex-home");
  process.env.SAKANA_HOME = join(tempDir, "sakana-home");
  delete process.env.AGENT_WORLD_CLAUDE_USAGE;
  delete process.env.AGENT_WORLD_SAKANA_USAGE;
  delete process.env.AGENT_WORLD_AGY_PAYLOAD;
  delete process.env.AGY_HOME;
  delete process.env.SAKANA_API_KEY;
  delete process.env.SAKANA_BASE_URL;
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

describe("claudeWindows", () => {
  const WEEK = 7 * 1440;
  const reset = Date.UTC(2026, 11, 12, 3, 0);
  const week = (usedPct: number, group?: string, resetsAt = reset) => ({ usedPct, resetsAt, minutes: WEEK, ...(group ? { group } : {}) });
  const shown = (got: { windows: { usedPct: number; group?: string }[] } | undefined) => got?.windows.map((w) => `${w.group ?? "7d"} ${w.usedPct}`);

  test("한도를 초기화한 뒤에는 같은 창이어도 새로 받은 API 값을 쓰고, 쉬는 세션이 적는 앞 값으로 돌아가지 않는다", () => {
    const held = new Map();
    // 초기화 전에 이 서버가 받은 값과, 초기화 뒤에 statusLine 스크립트가 받은 값. 초기화 시각은 그대로다.
    const api = { windows: [week(59), week(98, "Fable")], at: 1_000 };
    const cache = { windows: [week(2), week(2, "Fable")], at: 2_000 };
    for (const stale of [47, 1, 52, 1, 47]) {
      const got = claudeWindows(held, { tee: { windows: [week(stale)], at: 3_000 }, api, cache });
      expect(shown(got)).toEqual(["7d 2", "Fable 2"]);
      expect(got?.at).toBe(2_000);
    }
  });

  test("API 값 둘 가운데 나중에 받은 것을 쓴다", () => {
    const older = { windows: [week(2)], at: 1_000 };
    const newer = { windows: [week(5)], at: 2_000 };
    expect(shown(claudeWindows(new Map(), { api: newer, cache: older }))).toEqual(["7d 5"]);
    expect(shown(claudeWindows(new Map(), { api: older, cache: newer }))).toEqual(["7d 5"]);
  });

  test("API 값이 없으면 statusLine 기록에서 같은 창의 큰 값을, 초기화 시각이 늦은 새 창을 붙든다", () => {
    const held = new Map();
    const seen = [45, 65, 45].map((pct) => shown(claudeWindows(held, { tee: { windows: [week(pct)], at: 1_000 } })));
    expect(seen).toEqual([["7d 45"], ["7d 65"], ["7d 65"]]);
    const next = reset + WEEK * 60_000;
    expect(shown(claudeWindows(held, { tee: { windows: [week(3, undefined, next)], at: 2_000 } }))).toEqual(["7d 3"]);
    expect(shown(claudeWindows(held, { tee: { windows: [week(65)], at: 3_000 } }))).toEqual(["7d 3"]);
  });

  test("계정을 확인한 창과 초기화 시각이 다른 statusLine 스크립트 응답은 쓰지 않는다", () => {
    const other = { windows: [week(80, undefined, reset + 3_600_000), week(90, "Fable", reset + 3_600_000)], at: 9_000 };
    expect(shown(claudeWindows(new Map(), { tee: { windows: [week(10)], at: 1_000 }, cache: other }))).toEqual(["7d 10"]);
    expect(shown(claudeWindows(new Map(), { api: { windows: [week(12)], at: 1_000 }, cache: other }))).toEqual(["7d 12"]);
    // 같은 창이면 statusLine 기록만 있어도 이 계정 것으로 보고 모델별 한도까지 쓴다.
    const same = { windows: [week(11), week(20, "Fable")], at: 9_000 };
    expect(shown(claudeWindows(new Map(), { tee: { windows: [week(10)], at: 1_000 }, cache: same }))).toEqual(["7d 11", "Fable 20"]);
  });
});

describe("usageWindows", () => {
  const resets_at = "2026-12-12T03:00:00.489037+00:00";
  const scoped = { kind: "weekly_scoped", percent: 3, percent_precise: 2.6, resets_at, scope: { model: { display_name: "Fable" } } };

  test("5시간·7일은 소수 값이 있으면 그것을 반올림해 statusLine 과 같은 숫자를 낸다", () => {
    const got = usageWindows({ five_hour: null, seven_day: { utilization: 2.0, utilization_precise: 1.1, resets_at }, limits: [{ kind: "weekly_all", percent: 2, resets_at }, scoped] });
    expect(got.map((w) => `${w.group ?? "7d"} ${w.usedPct}`)).toEqual(["7d 1", "Fable 3"]);
    expect(got[0]?.resetsAt).toBe(Date.UTC(2026, 11, 12, 3, 0));
  });

  test("소수 값이 없는 응답은 정수 값을 그대로 쓴다", () => {
    const got = usageWindows({ five_hour: { utilization: 40, resets_at }, seven_day: { utilization: 59, resets_at } });
    expect(got.map((w) => `${w.minutes} ${w.usedPct}`)).toEqual(["300 40", "10080 59"]);
  });
});

describe("sakanaUsage", () => {
  const resetWindow = "2026-12-16T10:00:00Z";
  const resetWeekly = "2026-12-22T00:00:00Z";

  test("subscription 응답에서 단기(window_seconds)·주간 창과 요금제를 파싱한다", () => {
    const got = sakanaUsage(
      {
        billing_mode: "subscription",
        plan: "Pro",
        window_seconds: 18000,
        window_usage: { usage_percent: 24.6, reset_at: resetWindow },
        weekly_usage: { usage_percent: 61.2, reset_at: resetWeekly },
      },
      1_000,
    );
    expect(got).toEqual({
      plan: "Pro",
      windows: [
        { usedPct: 25, resetsAt: Date.UTC(2026, 11, 16, 10, 0), minutes: 300 },
        { usedPct: 61, resetsAt: Date.UTC(2026, 11, 22, 0, 0), minutes: 7 * 1440 },
      ],
      at: 1_000,
    });
  });

  test("subscription_then_payasyougo 응답은 창과 종량제 잔액을 함께 싣는다", () => {
    const got = sakanaUsage(
      {
        billing_mode: "subscription_then_payasyougo",
        window_usage: { usage_percent: 10, reset_at: resetWindow },
        pay_as_you_go: { available_amount_micro_usd: 12_500_000 },
      },
      2_000,
    );
    expect(got?.plan).toBe("Subscription + PAYG");
    expect(got?.windows).toHaveLength(1);
    expect(got?.creditUsd).toBe(12.5);
  });

  test("한도 창이 없는 payasyougo 응답도 잔액(creditUsd)으로 표시한다", () => {
    const got = sakanaUsage(
      {
        billing_mode: "payasyougo",
        plan: null,
        window_seconds: 18000,
        window_usage: null,
        weekly_usage: null,
        pay_as_you_go: { available_amount_micro_usd: 1_544_268 },
      },
      3_000,
    );
    expect(got).toEqual({
      plan: "PAYG",
      windows: [],
      creditUsd: 1.54,
      at: 3_000,
    });
  });

  test("창과 잔액이 모두 비어 있는 응답은 표시하지 않는다", () => {
    expect(sakanaUsage({ billing_mode: "postpaid_invoice" })).toBeUndefined();
  });

  test("AGENT_WORLD_SAKANA_USAGE 파일을 통해 UsageWatch 가 sakana 종량제 잔액을 노출한다", async () => {
    const usagePath = join(tempDir, "sakana-usage.json");
    await writeFile(
      usagePath,
      JSON.stringify({
        billing_mode: "payasyougo",
        plan: null,
        window_seconds: 18000,
        window_usage: null,
        weekly_usage: null,
        pay_as_you_go: { available_amount_micro_usd: 1_544_268 },
      }),
    );
    process.env.AGENT_WORLD_SAKANA_USAGE = usagePath;
    const watch = new UsageWatch();
    watch.wake();
    watch.current(() => [], true);
    for (let i = 0; i < 40 && watch.current(() => [], true).length === 0; i++) await Bun.sleep(10);
    const views = watch.current(() => [], true);
    const sakana = views.find((v) => v.vendor === "sakana");
    expect(sakana?.plan).toBe("PAYG");
    expect(sakana?.windows).toEqual([]);
    expect(sakana?.creditUsd).toBe(1.54);
  });
});
