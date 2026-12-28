// 모델과 사고 수준(effort) 고르기: 하네스마다 고를 수 있는 목록, 띄울 때 넘길 실행 인자, 떠 있는 세션을 그 세션에만 바꾸기.
//
// 바꾼 값이 다음에 띄울 세션의 기본값까지 바꾸지 않게 한다. 월드는 에이전트 여럿을 함께 다루므로, 한 주민의 모델을 바꿨다고
// 다음에 들일 주민이 조용히 따라 바뀌면 안 된다. 하네스마다 그 길이 다르다(Claude 2.1.327, Codex 0.170, agy 1.6.1 에서 확인):
//   - Claude: `/model <별칭>`·`/effort <수준>` 은 settings.json 의 기본값까지 바꾼다. 인자 없는 `/model` 이 여는 선택 창에서
//     모델과 수준을 맞춘 뒤 `s` 를 누르면 그 세션에만 적용된다. 그래서 화면을 읽으며 그 창을 조작한다.
//   - Codex: `/model <slug> --reasoning=<수준>` 은 그 세션에만 적용된다(인자 없이 여는 선택 창은 config.toml 에 저장한다).
//   - agy: `/model`·`/effort`·선택 창 모두 settings.json 에 저장하고, 떠 있는 다른 세션은 그 파일을 다시 읽지
//     않는다. 그래서 `/model <slug>` 을 보낸 뒤 파일의 값을 되돌려 그 세션에만 남긴다(agymodel.ts).
// 띄울 때 넘기는 실행 인자(--model·--effort, -m·-c)는 셋 다 그 세션에만 적용된다.
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { LIVE_MODEL_KINDS, type ModelCatalog, type ModelChoice } from "../shared/types.ts";
import { type AgyPick, agyDefaultPair, applyAgyModel } from "./agymodel.ts";
import { claudeModelId } from "./adapters/claude.ts";
import { sakanaHome } from "./adapters/sakana.ts";
import { claudeComposer, squash } from "./composer.ts";
import { herdrInput, herdrRaw, herdrScreen, herdrTerm } from "./herdr.ts";
import { stateDir, writePrivate } from "./key.ts";
import { L, type Text } from "./text.ts";

export class ModelError extends Error {
  constructor(
    readonly text: Text,
    readonly status: number,
    readonly code?: string,
  ) {
    super(text.en);
  }
}

/** 수준을 낮은 것부터 늘어놓는 차례. 모르는 이름은 뒤로 간다. */
const ORDER = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
const rank = (effort: string): number => (ORDER.includes(effort) ? ORDER.indexOf(effort) : ORDER.length);
const byRank = (a: string, b: string): number => rank(a) - rank(b);

// ── 목록 ─────────────────────────────────────────────────────────────────────────────────────

/**
 * Claude Code 는 모델 목록을 밖으로 내놓지 않는다. 별칭은 그 계열의 최신 모델을 가리키므로(`--model` 도움말) 별칭으로 둔다.
 * 수준은 선택 창이 모든 모델에 같은 다섯 칸을 보인다.
 */
const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const CLAUDE: ModelChoice[] = [
  { id: "opus", label: "Opus", efforts: CLAUDE_EFFORTS },
  { id: "fable", label: "Fable", efforts: CLAUDE_EFFORTS },
  { id: "sonnet", label: "Sonnet", efforts: CLAUDE_EFFORTS },
  { id: "haiku", label: "Haiku", efforts: CLAUDE_EFFORTS },
];

/** Codex 가 서버에서 받아 둔 모델 목록. 선택 창에 보이는 것(visibility: list)만 쓴다. 파일 mtimeMs·size 로 캐싱한다. */
let codexModelsCache: { path: string; mtimeMs: number; size: number; models: ModelChoice[] } | undefined;
let codexModelsMiss: { path: string; at: number } | undefined;

async function codexModels(): Promise<ModelChoice[]> {
  const path = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "models_cache.json");
  const now = Date.now();
  const prevCache = codexModelsCache?.path === path ? codexModelsCache : undefined;
  if (codexModelsMiss && codexModelsMiss.path === path && now - codexModelsMiss.at < CONFIG_MISS_MS) {
    return prevCache ? prevCache.models : [];
  }
  let mtimeMs: number;
  let size: number;
  try {
    const st = await stat(path);
    if (!st.isFile()) {
      codexModelsMiss = { path, at: now };
      codexModelsCache = undefined;
      return [];
    }
    mtimeMs = st.mtimeMs;
    size = st.size;
  } catch {
    codexModelsMiss = { path, at: now };
    codexModelsCache = undefined;
    return [];
  }
  if (prevCache && prevCache.mtimeMs === mtimeMs && prevCache.size === size) {
    return prevCache.models;
  }
  let body: unknown;
  try {
    body = JSON.parse(await readFile(path, "utf8"));
  } catch {
    // 비원자적 쓰기 도중 일시 파싱 실패 시 기존 정상 캐시를 유지해 목록이 빈 배열로 깜빡이지 않게 한다.
    if (prevCache) return prevCache.models;
    codexModelsMiss = { path, at: now };
    return [];
  }
  const models = (body as { models?: unknown }).models;
  if (!Array.isArray(models)) {
    codexModelsCache = { path, mtimeMs, size, models: [] };
    codexModelsMiss = undefined;
    return [];
  }
  const out: ModelChoice[] = [];
  for (const m of models as Array<Record<string, unknown>>) {
    if (m.visibility !== "list" || typeof m.slug !== "string") continue;
    const levels = Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels : [];
    const efforts = levels.map((l: { effort?: unknown }) => l?.effort).filter((e): e is string => typeof e === "string");
    out.push({
      id: m.slug,
      label: typeof m.display_name === "string" ? m.display_name : m.slug,
      efforts: [...new Set(efforts)].sort(byRank),
      defaultEffort: typeof m.default_reasoning_level === "string" ? m.default_reasoning_level : undefined,
    });
  }
  codexModelsCache = { path, mtimeMs, size, models: out };
  codexModelsMiss = undefined;
  return out;
}

/**
 * `agy models` 를 묻는 데는 네트워크를 거쳐 2~3초가 걸린다. 한동안 기억해 두고, 묵은 뒤에도 가진 목록을 먼저 내준 다음 뒤에서
 * 다시 묻는다 — 창을 열 때마다 모델 칸이 그만큼 늦게 차지 않게. 서버를 다시 띄워도 기다리지 않도록 파일에도 적어 둔다.
 */
const AGY_TTL_MS = 10 * 60_000;
const AGY_RETRY_MS = 30_000;
const AGY_TIMEOUT_MS = 20_000;
let agyCache: { at: number; ttl: number; models: ModelChoice[] } | undefined;
let agyLoading: Promise<ModelChoice[]> | undefined;
let agyKeptRead: Promise<void> | undefined;
let agyAliasSource: ModelChoice[] | undefined;
let agyAliasMap = new Map<string, string>();

/** 시험끼리 모델 목록이 새지 않게 비운다. 묻는 중이면 그 답이 뒤늦게 들어오지 않도록 끝난 뒤에 비운다. */
export async function resetAgyModelsForTest(): Promise<void> {
  await agyLoading;
  agyCache = agyKeptRead = agyAliasSource = undefined;
  agyAliasMap.clear();
}

function agyKeptFile(): string {
  return join(stateDir(), "agy-models.json");
}

interface AgyOrchestratorPreset {
  id: string;
  label: string;
  baseModel: string;
  plannerModel: string;
  plannerEffort: string;
  plannerLabel: string;
  executorModel: string;
  executorEffort: string;
  executorLabel: string;
}

const AGY_ORCHESTRATOR_PRESETS: readonly AgyOrchestratorPreset[] = [
  {
    id: "gemini-pro-orchestrator-neon:neon-high+helium-high",
    label: "Orchestrator (Neon High → Helium High)",
    baseModel: "gemini-pro-orchestrator-neon",
    plannerModel: "gemini-4-neon",
    plannerEffort: "high",
    plannerLabel: "Gemini Neon (High)",
    executorModel: "gemini-helium",
    executorEffort: "high",
    executorLabel: "Gemini Helium (High)",
  },
  {
    id: "gemini-pro-orchestrator-neon:neon-high+helium-xhigh",
    label: "Orchestrator (Neon High → Helium XHigh)",
    baseModel: "gemini-pro-orchestrator-neon",
    plannerModel: "gemini-4-neon",
    plannerEffort: "high",
    plannerLabel: "Gemini Neon (High)",
    executorModel: "gemini-helium",
    executorEffort: "xhigh",
    executorLabel: "Gemini Helium (XHigh)",
  },
];

const agyPreset = (id: string): AgyOrchestratorPreset | undefined => AGY_ORCHESTRATOR_PRESETS.find((p) => p.id === id);

/** Orchestrator 프리셋 id 면 사람이 읽을 라벨을 돌려준다. */
export function agyPresetLabel(id: string): string | undefined {
  return agyPreset(id)?.label;
}

/**
 * `agy models` 목록에 Neon+Helium Orchestrator 프리셋을 보탠다.
 * 각 프리셋의 기반 모델과 플래너·실행기 모델/수준이 모두 목록에 있을 때만 `gemini-pro-orchestrator-neon` 뒤에 둔다.
 */
function withAgyOrchestratorPresets(models: ModelChoice[]): ModelChoice[] {
  const byId = new Map(models.map((m) => [m.id, m]));
  const ready = AGY_ORCHESTRATOR_PRESETS.filter(
    (p) =>
      !byId.has(p.id) &&
      byId.has(p.baseModel) &&
      byId.get(p.plannerModel)?.efforts.includes(p.plannerEffort) === true &&
      byId.get(p.executorModel)?.efforts.includes(p.executorEffort) === true,
  );
  if (ready.length === 0) return models;
  const out: ModelChoice[] = [];
  for (const m of models) {
    out.push(m);
    for (const p of ready) {
      if (p.baseModel === m.id) out.push({ id: p.id, label: p.label, efforts: [] });
    }
  }
  return out;
}

/** 파일에 적어 둔 목록. 모양이 다르면 없는 것으로 친다. */
export function parseKeptAgyModels(raw: string): ModelChoice[] {
  try {
    const body = JSON.parse(raw) as { models?: unknown };
    if (!Array.isArray(body.models)) return [];
    const models = body.models.filter(
      (m): m is ModelChoice =>
        !!m && typeof m.id === "string" && typeof m.label === "string" && Array.isArray(m.efforts) && m.efforts.every((e: unknown) => typeof e === "string"),
    );
    return withAgyOrchestratorPresets(models);
  } catch {
    return [];
  }
}

/**
 * agy 는 수준을 모델 id 에 붙여 둔다(`claude-opus-5-5-high` · "Claude Opus 5.5 (High)"). 수준을 뗀 것끼리 묶어 한 모델로 보인다.
 * 수준이 붙지 않은 모델("Orchestrator (Carbon)")은 그대로 둔다.
 */
export function groupAgyModels(output: string): ModelChoice[] {
  const families = new Map<string, ModelChoice>();
  for (const line of output.split("\n")) {
    const [id, label] = line.split("\t").map((s) => s.trim());
    if (!id || !label) continue;
    const idLevel = /^(.+)-(low|medium|high|xhigh|max)$/.exec(id);
    const labelLevel = / \((low|medium|high|xhigh|max)\)$/i.exec(label);
    if (idLevel && labelLevel && idLevel[2] === labelLevel[1]!.toLowerCase()) {
      const family = families.get(idLevel[1]!) ?? { id: idLevel[1]!, label: label.slice(0, labelLevel.index), efforts: [] };
      family.efforts.push(idLevel[2]!);
      families.set(family.id, family);
    } else if (!families.has(id)) families.set(id, { id, label, efforts: [] });
  }
  for (const f of families.values()) f.efforts.sort(byRank);
  return withAgyOrchestratorPresets([...families.values()]);
}

async function askAgyModels(): Promise<ModelChoice[]> {
  agyLoading ??= (async () => {
    let models: ModelChoice[] = [];
    try {
      // Bun.which 는 뜰 때의 PATH 를 기억한다. 지금의 PATH 로 찾는다.
      const bin = Bun.which("agy", { PATH: process.env.PATH ?? "" });
      if (bin) {
        const proc = Bun.spawn([bin, "models"], { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
        const timer = setTimeout(() => proc.kill(), AGY_TIMEOUT_MS);
        const text = await new Response(proc.stdout).text();
        clearTimeout(timer);
        if ((await proc.exited) === 0) models = groupAgyModels(text);
      }
    } catch {
      // 못 읽으면 빈 목록 — 화면은 모델 칸을 감추고 실행 인자 칸만 둔다.
    }
    if (models.length > 0) {
      agyCache = { at: Date.now(), ttl: AGY_TTL_MS, models };
      void writePrivate(agyKeptFile(), JSON.stringify({ models })).catch(() => {});
    } else {
      // 잠깐 못 물은 것으로 가진 목록을 버리지 않는다. 곧 다시 묻는다.
      agyCache = { at: Date.now(), ttl: AGY_RETRY_MS, models: agyCache?.models ?? [] };
    }
    return agyCache.models;
  })().finally(() => {
    agyLoading = undefined;
  });
  return agyLoading;
}

const SAKANA_EFFORTS = ["high", "xhigh"];
let sakanaModelsCache: { path: string; mtimeMs: number; size: number; models: ModelChoice[]; preferred?: string } | undefined;
let sakanaModelsMiss: { path: string; at: number } | undefined;

async function sakanaModelsRaw(): Promise<{ models: ModelChoice[]; preferred?: string }> {
  const path = join(sakanaHome(), "models.json");
  const now = Date.now();
  const prevCache = sakanaModelsCache?.path === path ? sakanaModelsCache : undefined;
  if (sakanaModelsMiss && sakanaModelsMiss.path === path && now - sakanaModelsMiss.at < CONFIG_MISS_MS) {
    return prevCache ? { models: prevCache.models, preferred: prevCache.preferred } : { models: [] };
  }
  let mtimeMs: number;
  let size: number;
  try {
    const st = await stat(path);
    if (!st.isFile()) {
      sakanaModelsMiss = { path, at: now };
      sakanaModelsCache = undefined;
      return { models: [] };
    }
    mtimeMs = st.mtimeMs;
    size = st.size;
  } catch {
    sakanaModelsMiss = { path, at: now };
    sakanaModelsCache = undefined;
    return { models: [] };
  }
  if (prevCache && prevCache.mtimeMs === mtimeMs && prevCache.size === size) {
    return { models: prevCache.models, preferred: prevCache.preferred };
  }
  let body: unknown;
  try {
    body = JSON.parse(await readFile(path, "utf8"));
  } catch {
    // 비원자적 쓰기 도중 일시 파싱 실패 시 기존 정상 캐시를 유지해 목록이 빈 배열로 깜빡이지 않게 한다.
    if (prevCache) return { models: prevCache.models, preferred: prevCache.preferred };
    sakanaModelsMiss = { path, at: now };
    return { models: [] };
  }
  const providers = (body as { providers?: unknown }).providers;
  if (!Array.isArray(providers)) {
    sakanaModelsCache = { path, mtimeMs, size, models: [] };
    sakanaModelsMiss = undefined;
    return { models: [] };
  }
  const out: ModelChoice[] = [];
  let preferred: string | undefined;
  const seen = new Set<string>();
  for (const prov of providers as Array<{ models?: unknown }>) {
    if (!Array.isArray(prov?.models)) continue;
    for (const m of prov.models as Array<Record<string, unknown>>) {
      if (m.disabled === true || typeof m.id !== "string" || !m.id || seen.has(m.id)) continue;
      seen.add(m.id);
      if (m.is_preferred === true && !preferred) preferred = m.id;
      out.push({
        id: m.id,
        label: typeof m.display_name === "string" && m.display_name ? m.display_name : m.id,
        efforts: SAKANA_EFFORTS,
        defaultEffort: "high",
      });
    }
  }
  sakanaModelsCache = { path, mtimeMs, size, models: out, preferred };
  sakanaModelsMiss = undefined;
  return { models: out, preferred };
}

async function sakanaModels(): Promise<ModelChoice[]> {
  return (await sakanaModelsRaw()).models;
}

async function agyModels(): Promise<ModelChoice[]> {
  if (!agyCache) {
    // 서버가 뜬 뒤 처음: 지난번에 적어 둔 목록을 묵은 것으로 들인다(바로 내주고, 아래에서 다시 묻는다).
    agyKeptRead ??= readFile(agyKeptFile(), "utf8")
      .then((raw) => {
        const models = parseKeptAgyModels(raw);
        if (!agyCache && models.length > 0) agyCache = { at: 0, ttl: AGY_TTL_MS, models };
      })
      .catch(() => {});
    await agyKeptRead;
  }
  if (agyCache && Date.now() - agyCache.at < agyCache.ttl) return agyCache.models;
  const asking = askAgyModels();
  return agyCache && agyCache.models.length > 0 ? agyCache.models : asking;
}

const AGY_LEVELS: Record<string, string> = { low: "Low", medium: "Medium", high: "High", xhigh: "XHigh", max: "Max" };

const agyNormKey = (model: string): string =>
  model
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-(low|medium|high|xhigh|max)$/, "");

/**
 * `agy models` 카탈로그에 담긴 `id` ↔ `label` 의 정규화 키 짝을 돌려준다(`gemini-4-neon` ↔ `gemini-neon`).
 * statusLine 은 표시명(`Gemini Neon (High)`), 로그는 내부 id(`gemini-4-neon-high`)를 적어 키가 다를 때 문맥 창 크기 매칭에 쓴다.
 */
export function agyModelAlias(key: string): string | undefined {
  const models = agyCache?.models;
  if (!models || models.length === 0) return undefined;
  if (models !== agyAliasSource) {
    agyAliasSource = models;
    const map = new Map<string, string>();
    for (const m of models) {
      if (m.id.includes(":")) continue;
      const idKey = agyNormKey(m.id);
      const labelKey = agyNormKey(m.label);
      if (idKey && labelKey && idKey !== labelKey) {
        if (!map.has(idKey)) map.set(idKey, labelKey);
        if (!map.has(labelKey)) map.set(labelKey, idKey);
      }
    }
    agyAliasMap = map;
  }
  return agyAliasMap.get(key);
}

/** 모델 이름(`gemini-4-neon-high`)을 agy 가 settings.json 과 화면에 적는 이름(`Gemini Neon (High)`)으로. 목록에 없거나 수준이 빠졌으면 undefined. */
export function agyLabel(slug: string): string | undefined {
  const { model, effort } = splitAgyModel(slug);
  const found = agyCache?.models.find((m) => m.id === model);
  if (!found) return undefined;
  if (effort) return `${found.label} (${AGY_LEVELS[effort]})`;
  return found.efforts.length === 0 ? found.label : undefined;
}

/** 목록을 아직 읽지 않았으면 읽고 나서 이름을 찾는다. */
export async function agyLabelOf(slug: string): Promise<string | undefined> {
  await agyModels();
  return agyLabel(slug);
}

/** 로그에서 본 것으로 그 세션이 쓰는 모델을 정한다. 무엇인지 가를 수 없으면 undefined. */
export async function agyPickFromLog(seen: { model?: string; orchestrator?: boolean; planner?: string; executor?: string }, before?: AgyPick): Promise<AgyPick | undefined> {
  if (!seen.orchestrator) return seen.model ? { model: seen.model } : undefined;
  await agyModels();
  // 로그에는 계획·실행 모델만 있다. 어느 Orchestrator 인지는 계획 모델의 이름에서 온다(`Orchestrator (Neon)`).
  const planner = seen.planner ? agyLabel(seen.planner) : undefined;
  const family = planner && / (\S+) \(/.exec(planner)?.[1];
  const base = family && agyCache?.models.find((m) => m.label === `Orchestrator (${family})`)?.id;
  if (!planner || !base) return undefined;
  // 아직 실행까지 가지 않은 턴이면 실행 모델을 모른다. 앞서 알던 짝, 없으면 기본값의 짝에서 가져온다.
  const executor = (seen.executor && agyLabel(seen.executor)) || (before?.pair?.planner === planner ? before.pair.executor : (await agyDefaultPair())?.executor);
  return executor ? { model: base, pair: { planner, executor } } : undefined;
}

let agySplitAskedAt = 0;

/**
 * agy 의 로그는 모델을 수준이 붙은 id 한 덩어리로만 적는다(`gemini-4-neon-high`). 띄울 때 고른 대로 모델과 수준으로 가른다.
 * 목록에 있는 모델·수준 조합일 때만 가른다 — 로그에는 맞춰 볼 이름("(High)")이 없어, 끝 글자만 보고 떼면 이름이 우연히 `-high` 로
 * 끝나는 모델을 잘못 가른다. 목록에 없으면 그대로 두고, 목록이 묵었으면 다시 묻는다(화면은 다음 박자에 따라온다).
 */
export function splitAgyModel(id: string): { model: string; effort?: string } {
  const level = /^(.+)-(low|medium|high|xhigh|max)$/.exec(id);
  if (!level) return { model: id };
  if (agyCache?.models.some((m) => m.id === level[1] && m.efforts.includes(level[2]!))) return { model: level[1]!, effort: level[2] };
  // 못 가른 id 가 화면에 있는 동안 박자마다 프로세스를 띄우지 않게, 여기서 묻는 것은 목록의 수명에 한 번이다.
  if (Date.now() - agySplitAskedAt > AGY_TTL_MS) {
    agySplitAskedAt = Date.now();
    void agyModels();
  }
  return { model: id };
}

// ── 하네스 기본 모델·수준 ────────────────────────────────────────────────────────────────────
//
// 대화를 시작하기 전(첫 응답 전, `/clear` 직후)에는 로그에 모델과 수준이 없다. 월드에서 '기본값'으로 들였거나
// 모델·수준 중 하나만 골라 들였을 때도 상세 창이 비지 않게 각 하네스의 설정 파일에서 기본값을 읽는다.
// 파일이 바뀔 때만 다시 읽고, 없는 파일은 잠시 기억해 스냅샷마다 stat 을 반복하지 않는다.

const CONFIG_MISS_MS = 10_000;
/** 존재하는 설정 파일도 매초 stat 을 반복하지 않도록 짧은 재확인 쿨다운을 둔다. */
const CONFIG_RECHECK_MS = 2_500;
const CONFIG_MAX_BYTES = 256 * 1024;
const CONFIG_CACHE_MAX = 200;

interface ConfigEntry {
  at: number;
  mtimeMs?: number;
  size?: number;
  text?: string;
  jsonParsed?: boolean;
  json?: unknown;
  codexTomlParsed?: boolean;
  codexToml?: { model?: string; effort?: string };
  sakanaTomlParsed?: boolean;
  sakanaToml?: { model?: string; effort?: string };
}
const configCache = new Map<string, ConfigEntry>();

/** 테스트에서 설정 파일 캐시 쿨다운만 만료시켜 즉시 재-stat 경로를 검증한다. */
export function expireConfigCacheForTest(): void {
  for (const entry of configCache.values()) entry.at = 0;
}

/** 테스트에서 설정·모델 캐시를 모두 비운다. */
export function resetConfigCacheForTest(): void {
  configCache.clear();
  codexModelsCache = undefined;
  codexModelsMiss = undefined;
  sakanaModelsCache = undefined;
  sakanaModelsMiss = undefined;
}

function putConfigCache(path: string, entry: ConfigEntry): void {
  if (configCache.has(path)) configCache.delete(path);
  else if (configCache.size >= CONFIG_CACHE_MAX) {
    const oldest = configCache.keys().next().value;
    if (oldest !== undefined) configCache.delete(oldest);
  }
  configCache.set(path, entry);
}

async function cachedConfigEntry(path: string): Promise<ConfigEntry | undefined> {
  const now = Date.now();
  const prev = configCache.get(path);
  if (prev) {
    if (prev.text === undefined) {
      if (now - prev.at < CONFIG_MISS_MS) return undefined;
    } else if (now - prev.at < CONFIG_RECHECK_MS) {
      return prev;
    }
  }
  try {
    const st = await stat(path);
    if (!st.isFile() || st.size > CONFIG_MAX_BYTES) {
      putConfigCache(path, { at: now });
      return undefined;
    }
    if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) {
      prev.at = now;
      return prev;
    }
    const text = await readFile(path, "utf8");
    const entry: ConfigEntry = { at: now, mtimeMs: st.mtimeMs, size: st.size, text };
    putConfigCache(path, entry);
    return entry;
  } catch {
    putConfigCache(path, { at: now });
    return undefined;
  }
}

/** 설정 파일의 JSON 파싱 결과를 원문과 함께 캐싱해 매 스냅샷 JSON.parse 반복을 막는다. */
async function cachedJsonConfig(path: string): Promise<unknown> {
  const entry = await cachedConfigEntry(path);
  if (!entry || entry.text === undefined) return undefined;
  if (!entry.jsonParsed) {
    entry.jsonParsed = true;
    try {
      entry.json = JSON.parse(entry.text);
    } catch {
      entry.json = undefined;
    }
  }
  return entry.json;
}

function projectClaudeSettings(cwd: string | undefined): string[] {
  if (!cwd) return [];
  const home = homedir();
  const dirs: string[] = [];
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (dir !== home) dirs.push(join(dir, ".claude"));
    if (dirname(dir) === dir) break;
  }
  return dirs.toReversed().flatMap((d) => [join(d, "settings.json"), join(d, "settings.local.json")]);
}

async function claudeDefault(cwd: string | undefined, chosenModel: string | undefined): Promise<{ model?: string; effort?: string } | undefined> {
  const root = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  const files = [join(root, "settings.json"), ...projectClaudeSettings(cwd)];
  let model: string | undefined;
  let effort: string | undefined;
  const perModel = new Map<string, string>();
  for (const file of files) {
    const body = await cachedJsonConfig(file);
    if (!body || typeof body !== "object") continue;
    const obj = body as Record<string, unknown>;
    if (typeof obj.model === "string" && obj.model.trim()) model = obj.model.trim();
    if (typeof obj.effortLevel === "string" && obj.effortLevel.trim()) effort = obj.effortLevel.trim().toLowerCase();
    if (obj.modelSettings && typeof obj.modelSettings === "object") {
      for (const [k, v] of Object.entries(obj.modelSettings as Record<string, unknown>)) {
        const lvl = v && typeof v === "object" ? (v as Record<string, unknown>).effortLevel : undefined;
        if (typeof lvl === "string" && lvl.trim()) perModel.set(k.toLowerCase(), lvl.trim().toLowerCase());
      }
    }
  }
  const active = (chosenModel || model)?.replace(/\[[^\]]*\]$/, "").toLowerCase();
  let resolvedEffort = effort;
  if (active) {
    const exact = perModel.get(active);
    if (exact) resolvedEffort = exact;
    else {
      const hits = [...perModel.entries()].filter(([k]) => k.includes(active));
      if (hits.length === 1) resolvedEffort = hits[0]![1];
    }
  }
  return model || resolvedEffort ? { model, effort: resolvedEffort } : undefined;
}

/** `Gemini 4 Neon (High)` 같은 AGY 설정의 모델 문자열을 모델 id 와 수준으로 가른다. */
export function parseAgyDefault(raw: string, chosenModel?: string): { model?: string; effort?: string } | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const labelLevel = /^(.+?)\s*\((low|medium|high|xhigh|max)\)$/i.exec(trimmed);
  if (labelLevel) {
    const base = labelLevel[1]!.trim();
    const effort = labelLevel[2]!.toLowerCase();
    const hit = agyCache?.models.find((m) => m.label.toLowerCase() === base.toLowerCase());
    if (!hit && Date.now() - agySplitAskedAt > AGY_TTL_MS) {
      agySplitAskedAt = Date.now();
      void agyModels();
    }
    const model =
      hit?.id ??
      base
        .toLowerCase()
        .replace(/[^a-z0-9.]+/g, "-")
        .replace(/^-+|-+$/g, "");
    return chosenModel && chosenModel !== model ? { model } : { model, effort };
  }
  const byLabel = agyCache?.models.find((m) => m.label.toLowerCase() === trimmed.toLowerCase() || m.id.toLowerCase() === trimmed.toLowerCase());
  if (byLabel) return { model: byLabel.id };
  const split = splitAgyModel(trimmed);
  return chosenModel && chosenModel !== split.model ? { model: split.model } : split;
}

async function agyDefault(chosenModel: string | undefined): Promise<{ model?: string; effort?: string } | undefined> {
  const root = process.env.AGY_HOME || join(homedir(), ".gemini", "antigravity-cli");
  const body = (await cachedJsonConfig(join(root, "settings.json"))) as { model?: unknown } | undefined;
  return typeof body?.model === "string" ? parseAgyDefault(body.model, chosenModel) : undefined;
}

async function codexDefault(chosenModel: string | undefined): Promise<{ model?: string; effort?: string } | undefined> {
  const root = process.env.CODEX_HOME || join(homedir(), ".codex");
  const entry = await cachedConfigEntry(join(root, "config.toml"));
  if (!entry?.text) return undefined;
  if (!entry.codexTomlParsed) {
    entry.codexTomlParsed = true;
    let model: string | undefined;
    let effort: string | undefined;
    for (const line of entry.text.split(/\r?\n/)) {
      if (/^\s*\[/.test(line)) break;
      const m = /^\s*model\s*=\s*"([^"]+)"/.exec(line);
      if (m) model = m[1]!.trim();
      const e = /^\s*model_reasoning_effort\s*=\s*"([^"]+)"/.exec(line);
      if (e) effort = e[1]!.trim().toLowerCase();
    }
    entry.codexToml = model || effort ? { model, effort } : undefined;
  }
  const model = entry.codexToml?.model;
  let effort = entry.codexToml?.effort;
  if (chosenModel && chosenModel !== model) {
    const choice = (await codexModels()).find((c) => c.id === chosenModel);
    if (choice) effort = effort && choice.efforts.includes(effort) ? effort : choice.defaultEffort;
  }
  return model || effort ? { model, effort } : undefined;
}

async function sakanaDefault(): Promise<{ model?: string; effort?: string } | undefined> {
  const entry = await cachedConfigEntry(join(sakanaHome(), "config.toml"));
  if (entry?.text && !entry.sakanaTomlParsed) {
    entry.sakanaTomlParsed = true;
    let model: string | undefined;
    let effort: string | undefined;
    for (const line of entry.text.split(/\r?\n/)) {
      const m = /^\s*model\s*=\s*"([^"]+)"/.exec(line);
      if (m && !model) model = m[1]!.trim();
      const e = /^\s*(?:reasoning_effort|effort)\s*=\s*"([^"]+)"/.exec(line);
      if (e && !effort) effort = e[1]!.trim().toLowerCase();
    }
    entry.sakanaToml = model || effort ? { model, effort } : undefined;
  }
  let model = entry?.sakanaToml?.model;
  let effort = entry?.sakanaToml?.effort;
  if (!model) {
    const listed = await sakanaModelsRaw();
    model = listed.preferred ?? listed.models[0]?.id;
  }
  effort ??= model ? "high" : undefined;
  return model || effort ? { model, effort } : undefined;
}

/** 하네스 설정 파일의 기본 모델·수준. chosenModel 은 이미 정해진 모델이 있을 때 그 모델의 기본 수준을 고르는 데 쓴다. */
export async function defaultModel(kind: string, cwd?: string, chosenModel?: string): Promise<{ model?: string; effort?: string } | undefined> {
  if (kind === "claude") return claudeDefault(cwd, chosenModel);
  if (kind === "agy") return agyDefault(chosenModel);
  if (kind === "codex") return codexDefault(chosenModel);
  if (kind === "sakana") return sakanaDefault();
  return undefined;
}

/** 그 하네스에서 고를 수 있는 모델들. 모델을 고를 줄 모르는 하네스면 null. */
export async function modelCatalog(kind: string): Promise<ModelCatalog | null> {
  const models =
    kind === "claude" ? CLAUDE : kind === "codex" ? await codexModels() : kind === "agy" ? await agyModels() : kind === "sakana" ? await sakanaModels() : null;
  return models ? { kind, models, efforts: anyEfforts(models), live: LIVE_MODEL_KINDS.includes(kind) } : null;
}

/** 모델을 고르지 않았을 때 고를 수 있는 수준 — 목록의 모델들이 받는 수준을 모두 모은다. */
function anyEfforts(models: ModelChoice[]): string[] {
  return [...new Set(models.flatMap((m) => m.efforts))].sort(byRank);
}

/** 고른 모델과 수준이 그 하네스의 목록에 있는지 본다. 고른 모델을 돌려준다. */
async function validate(kind: string, model: string, effort: string): Promise<{ catalog: ModelCatalog; choice?: ModelChoice }> {
  const catalog = await modelCatalog(kind);
  if (!catalog) throw new ModelError(L("이 하네스는 모델을 고를 수 없습니다.", "This harness has no model choice."), 400);
  const choice = model ? catalog.models.find((m) => m.id === model) : undefined;
  if (model && !choice) {
    const allowed = catalog.models.map((m) => m.id).join(", ");
    throw new ModelError(
      allowed
        ? L(`목록에 없는 모델입니다: ${model} (허용: ${allowed})`, `Not a listed model: ${model} (allowed: ${allowed})`)
        : L(`목록에 없는 모델입니다: ${model}`, `Not a listed model: ${model}`),
      400,
    );
  }
  const allowedEfforts = choice ? choice.efforts : catalog.efforts;
  if (effort && !allowedEfforts.includes(effort)) {
    const list = allowedEfforts.join(", ");
    throw new ModelError(
      list
        ? L(`이 모델이 받지 않는 수준입니다: ${effort} (허용: ${list})`, `This model does not take that effort: ${effort} (allowed: ${list})`)
        : L(`이 모델이 받지 않는 수준입니다: ${effort}`, `This model does not take that effort: ${effort}`),
      400,
    );
  }
  return { catalog, choice };
}

/** 띄울 때 넘길 실행 인자. 셋 다 그 세션에만 적용되고 설정 파일을 바꾸지 않는다. */
export async function startFlags(kind: string, model: string, effort: string, extraArgs: readonly string[] = []): Promise<string[]> {
  if (!model && !effort) return [];
  const { choice } = await validate(kind, model, effort);
  switch (kind) {
    case "claude":
      return [...(model ? ["--model", model] : []), ...(effort ? ["--effort", effort] : [])];
    case "codex":
      // -c 의 값은 TOML 로 읽힌다. 따옴표를 쳐 문자열로 넘긴다.
      return [...(model ? ["-m", model] : []), ...(effort ? ["-c", `model_reasoning_effort="${effort}"`] : [])];
    case "agy": {
      const preset = model ? agyPreset(model) : undefined;
      if (preset) {
        if (extraArgs.some((a) => a === "--settings" || a.startsWith("--settings="))) {
          throw new ModelError(
            L(
              "이 Orchestrator 프리셋은 --settings 로 조합을 넘기는데, 실행 인자에 이미 --settings 가 있습니다. 그 설정에 orchestrator 를 직접 넣거나 실행 인자에서 --settings 를 빼 주세요.",
              "This Orchestrator preset passes its pair through --settings, and the arguments already have one. Put orchestrator in that settings yourself, or drop --settings from the arguments.",
            ),
            400,
          );
        }
        return ["--model", preset.baseModel, "--settings", JSON.stringify({ orchestrator: { planner: preset.plannerLabel, executor: preset.executorLabel } })];
      }
      // 수준이 붙은 id 를 그대로 넘긴다 — 목록이 말하는 이름이라 agy 가 다르게 풀 일이 없다.
      if (choice && effort && choice.efforts.includes(effort)) return ["--model", `${choice.id}-${effort}`];
      return [...(model ? ["--model", model] : []), ...(effort ? ["--effort", effort] : [])];
    }
    case "sakana":
      return [...(model ? ["--model", model] : []), ...(effort ? ["--effort", effort] : [])];
    default:
      return [];
  }
}

const CODE_MODE_ENV = "CLAUDE_CODE_EXPERIMENTAL_CODE_MODE";

/**
 * Claude 를 Code Mode(실험 기능)로 띄우는 실행 인자. herdr 의 agent.start 는 환경 변수를 받지 않으므로 --settings 의 env 로
 * 싣는다 — 그 세션에만 적용되고 ~/.claude 의 설정은 그대로다. Claude 는 --settings 가 둘이면 뒤엣것만 읽으므로(합치지 않는다),
 * 실행 인자에 이미 --settings 가 있으면 어느 한쪽이 말없이 사라진다. 그때는 띄우지 않고 알린다.
 */
export function codeModeFlags(kind: string, args: string[]): string[] {
  if (kind !== "claude") throw new ModelError(L("Code Mode 는 Claude Code 만 켤 수 있습니다.", "Only Claude Code has Code Mode."), 400);
  if (args.some((a) => a === "--settings" || a.startsWith("--settings="))) {
    throw new ModelError(
      L(
        `Code Mode 는 --settings 로 켜는데, 실행 인자에 이미 --settings 가 있습니다. 그 설정의 env 에 ${CODE_MODE_ENV}=1 을 직접 넣거나 실행 인자에서 --settings 를 빼 주세요.`,
        `Code Mode is turned on through --settings, and the arguments already have one. Put ${CODE_MODE_ENV}=1 in that settings' env yourself, or drop --settings from the arguments.`,
      ),
      400,
    );
  }
  return ["--settings", JSON.stringify({ env: { [CODE_MODE_ENV]: "1" } })];
}

// ── 떠 있는 세션 바꾸기 ──────────────────────────────────────────────────────────────────────

const POLL_MS = 100;

export async function until<T>(read: () => Promise<T | undefined>, ms: number): Promise<T | undefined> {
  const end = Date.now() + ms;
  for (;;) {
    const got = await read();
    if (got !== undefined) return got;
    if (Date.now() > end) return undefined;
    await Bun.sleep(POLL_MS);
  }
}

/** 입력창에 넣은 글자를 그만큼 지운다 — 쓰던 글은 그대로 남는다. */
export async function erase(paneId: string, chars: number): Promise<void> {
  for (let left = chars; left > 0; left -= 64) await herdrInput(paneId, undefined, Array<string>(Math.min(64, left)).fill("backspace"));
}

export const DRAFT = L(
  "입력창에 쓰던 글이 있어 모델을 바꾸지 않았습니다. 그 글을 보내거나 지운 뒤 다시 해 주세요.",
  "There is unsent text in the agent's input, so the model was not changed. Send or clear it, then try again.",
);
export const NO_INPUT = L("에이전트의 입력창이 보이지 않습니다. 대화상자가 떠 있는지 터미널 화면을 확인해 주세요.", "The agent's input is not on screen. Check the terminal for an open dialog.");
export const unconfirmed = (what: Text): ModelError => new ModelError(what, 504, "model_unconfirmed");

export interface Switched {
  model?: string;
  effort?: string;
  /** agy: 되살아났을 때 다시 걸 모델. */
  pick?: AgyPick;
}

/** Claude 선택 창: `s to use this session only` 가 보이면 열려 있다. */
const PICKER = /s to use this session only/;
const PICKER_ROW = /^\s*(❯)?\s*\d+\.\s+(.+?)(\s+✔)?(?:\s{2,}|$)/;
/** "○ Low effort", "◐ Medium effort (default)", "◉ xHigh effort", "◈ Max effort". */
const PICKER_EFFORT = /^\s*\S\s+(Low|Medium|High|xHigh|Max) effort\b/;

interface Picker {
  rows: Array<{ name: string; cursor: boolean }>;
  effort?: string;
}

function readPicker(screen: string): Picker | undefined {
  if (!PICKER.test(screen)) return undefined;
  const lines = screen.split("\n");
  const head = lines.findLastIndex((l) => /^\s*Select model\s*$/.test(l));
  if (head < 0) return undefined;
  const picker: Picker = { rows: [] };
  for (const line of lines.slice(head + 1)) {
    const effort = PICKER_EFFORT.exec(line);
    if (effort) {
      picker.effort = effort[1]!.toLowerCase();
      break;
    }
    const row = PICKER_ROW.exec(line);
    if (row) picker.rows.push({ name: row[2]!, cursor: row[1] !== undefined });
  }
  return picker.rows.length > 0 ? picker : undefined;
}

/**
 * Claude: 인자 없는 `/model` 로 선택 창을 열고, 커서와 수준을 화면에서 읽어 가며 맞춘 뒤 `s`(이 세션에만)를 누른다.
 * 대화가 이어진 세션이면 "캐시를 다시 읽는다"는 확인창이 한 번 더 뜬다 — 바꾸기 전에 화면에서 알렸으므로 "예"를 고른다.
 * 중간에 어긋나면 Esc 로 창을 닫고 아무것도 바꾸지 않은 채 알린다.
 */
async function switchClaude(paneId: string, model: string, effort: string): Promise<Switched> {
  const screen = () => herdrScreen(paneId);
  const composer = async () => claudeComposer(await herdrTerm(paneId, "visible", 200));
  if ((await composer()) === undefined) throw new ModelError(NO_INPUT, 409, "no_input");
  await herdrInput(paneId, "/model", undefined);
  const box = await until(async () => {
    const c = await composer();
    return c !== undefined && squash(c).includes("/model") ? c : undefined;
  }, 3000);
  if (box === undefined) throw unconfirmed(L("입력창에 넣은 /model 이 보이지 않습니다. 터미널 화면을 확인해 주세요.", "The /model command did not show up in the input. Check the terminal."));
  if (squash(box) !== "❯/model") {
    await erase(paneId, "/model".length);
    throw new ModelError(DRAFT, 409, "draft");
  }
  await herdrInput(paneId, undefined, ["enter"]);
  let picker = await until(async () => readPicker(await screen()), 4000);
  if (!picker) {
    const left = await composer();
    if (left !== undefined && squash(left) === "❯/model") await erase(paneId, "/model".length);
    throw unconfirmed(L("모델 선택 창이 열리지 않았습니다. 터미널 화면을 확인해 주세요.", "The model picker did not open. Check the terminal."));
  }
  const cancel = async (text: Text, status = 409): Promise<never> => {
    await herdrInput(paneId, undefined, ["esc"]);
    throw new ModelError(text, status, "picker");
  };

  if (model) {
    const target = picker.rows.findIndex((r) => r.name.toLowerCase().startsWith(`${model} `) || r.name.toLowerCase() === model);
    if (target < 0) return cancel(L(`선택 창에 ${model} 이 없습니다. 이 계정에서 쓸 수 없는 모델일 수 있습니다.`, `${model} is not in the picker. This account may not have it.`));
    const at = picker.rows.findIndex((r) => r.cursor);
    if (at < 0) return cancel(L("선택 창의 커서를 찾지 못했습니다.", "Could not find the cursor in the picker."), 504);
    if (target !== at) await herdrInput(paneId, undefined, Array<string>(Math.abs(target - at)).fill(target > at ? "down" : "up"));
    picker =
      (await until(async () => {
        const p = readPicker(await screen());
        return p?.rows[target]?.cursor ? p : undefined;
      }, 2000)) ?? (await cancel(L("선택 창에서 모델을 고르지 못했습니다.", "Could not select the model in the picker."), 504));
  }
  if (effort) {
    const have = CLAUDE_EFFORTS.indexOf(picker.effort ?? "");
    const want = CLAUDE_EFFORTS.indexOf(effort);
    if (have < 0) return cancel(L("이 모델은 선택 창에서 수준을 고를 수 없습니다.", "The picker offers no effort for this model."));
    if (want !== have) await herdrInput(paneId, undefined, Array<string>(Math.abs(want - have)).fill(want > have ? "right" : "left"));
    picker =
      (await until(async () => {
        const p = readPicker(await screen());
        return p?.effort === effort ? p : undefined;
      }, 2000)) ?? (await cancel(L("선택 창에서 수준을 맞추지 못했습니다.", "Could not set the effort in the picker."), 504));
  }

  const chosen = picker.rows.find((r) => r.cursor)!.name;
  const effortSet = picker.effort;
  // 글자 키는 raw 로 — 붙여넣기로 감싸면 선택 창이 키로 받지 않는다.
  await herdrRaw(paneId, "s");
  let agreed = false;
  // 선택 창이 닫히고 결과 줄이 나오면 바뀐 것이다. 모델 이름은 결과 줄에서 읽는다 — 모델을 고르지 않았으면 커서가
  // "Default (recommended)" 처럼 모델 이름이 아닌 줄에 있을 수 있다. 모델을 골랐으면 그 이름인지 본다.
  const name = await until(async () => {
    const now = await screen();
    if (/Switch model\?/.test(now) && /Yes, switch/.test(now)) {
      if (!agreed) {
        agreed = true;
        await herdrInput(paneId, undefined, ["enter"]);
      }
      return undefined;
    }
    if (PICKER.test(now)) return undefined;
    const said = now.split("\n").findLast((l) => /Set model to .+ for this session only/.test(l));
    const named = said && /Set model to `?(.+?)`? for this session only/.exec(said)?.[1];
    return named && (!model || named === chosen) ? named : undefined;
  }, 6000);
  if (!name) throw unconfirmed(L("모델을 바꿨는지 화면에서 확인하지 못했습니다. 터미널 화면을 확인해 주세요.", "Could not confirm the switch on screen. Check the terminal."));
  return { model: claudeModelId(name), effort: effortSet };
}

/** Codex: 입력창에 `/model <slug> --reasoning=<수준>` 을 넣고, 쓰던 글이 없는지 본 뒤 제출한다. */
async function switchCodex(paneId: string, model: string, effort: string): Promise<Switched> {
  if (!model) throw new ModelError(L("Codex 는 모델을 함께 골라야 합니다.", "Codex needs a model to switch to."), 400);
  const command = `/model ${model}${effort ? ` --reasoning=${effort}` : ""}`;
  const screen = async () => (await herdrScreen(paneId)).split("\n");
  /** 모델을 바꿨다는 줄이나 오류 줄 가운데 맨 아래 것. */
  const lastSaid = (lines: string[]) => lines.findLast((l) => /Model changed to \S+/.test(l) || /^\s*■ /.test(l));
  const before = await screen();
  if (!before.some((l) => /^\s*› /.test(l))) throw new ModelError(NO_INPUT, 409, "no_input");
  const saidBefore = lastSaid(before);
  await herdrInput(paneId, command, undefined);
  const line = await until(async () => (await screen()).find((l) => l.trimEnd().endsWith(command)), 3000);
  if (line === undefined) throw unconfirmed(L("입력창에 넣은 명령이 보이지 않습니다. 터미널 화면을 확인해 주세요.", "The command did not show up in the input. Check the terminal."));
  if (line.trim() !== `› ${command}`) {
    await erase(paneId, command.length);
    throw new ModelError(DRAFT, 409, "draft");
  }
  await herdrInput(paneId, undefined, ["enter"]);
  // 앞서 남은 줄을 이번 결과로 읽지 않는다: 요청한 모델로 바꿨다는 줄이거나, 명령 전과 다른 새 오류 줄이어야 한다.
  const said = await until(async () => {
    const lines = await screen();
    if (lines.some((l) => l.trimEnd().endsWith(command))) return undefined;
    const last = lastSaid(lines);
    if (!last) return undefined;
    const changed = /Model changed to (\S+)(?: (\S+))? for this session only/.exec(last);
    if (changed) return changed[1] === model && (!effort || changed[2] === effort) ? last : undefined;
    return last !== saidBefore ? last : undefined;
  }, 5000);
  if (said === undefined) throw unconfirmed(L("모델을 바꿨는지 화면에서 확인하지 못했습니다. 터미널 화면을 확인해 주세요.", "Could not confirm the switch on screen. Check the terminal."));
  const changed = /Model changed to (\S+)(?: (\S+))? for this session only/.exec(said);
  if (!changed || changed[1] !== model) throw new ModelError(L(`Codex 가 거절했습니다: ${said.trim()}`, `Codex refused: ${said.trim()}`), 409, "refused");
  return { model, effort: changed[2] ?? effort };
}

/** agy: 고른 모델을 `/model` 에 넣을 이름으로 풀어 보낸다. 수준은 이름에 붙고, Orchestrator 프리셋은 짝이 따로 간다. */
async function switchAgy(paneId: string, model: string, effort: string): Promise<Switched> {
  if (!model) throw new ModelError(L("Antigravity 는 모델을 함께 골라야 합니다.", "Antigravity needs a model to switch to."), 400);
  const preset = agyPreset(model);
  const pick: AgyPick = preset ? { model: preset.baseModel, pair: { planner: preset.plannerLabel, executor: preset.executorLabel } } : { model: effort ? `${model}-${effort}` : model };
  const said = await applyAgyModel(paneId, pick, agyLabel(pick.model));
  // 수준을 비우면 agy 가 그 모델의 기본 수준을 고른다. 무엇이 됐는지는 결과 줄의 이름에 있다.
  const level = / \((low|medium|high|xhigh|max)\)$/i.exec(said)?.[1]?.toLowerCase();
  return preset ? { model: preset.label, pick } : { model, effort: level, pick: level && !effort ? { model: `${model}-${level}` } : pick };
}

/**
 * 떠 있는 세션의 모델·수준을 그 세션에만 바꾼다. 부르는 쪽이 그 pane 이 일하는 중이거나 질문에 막혀 있지 않은지 먼저 본다.
 * 비운 값은 그대로 둔다(Codex 는 모델을 늘 함께 보낸다).
 */
export async function switchModel(paneId: string, kind: string, model: string, effort: string): Promise<Switched> {
  if (!model && !effort) throw new ModelError(L("바꿀 모델이나 수준을 골라 주세요.", "Choose a model or an effort."), 400);
  const { catalog } = await validate(kind, model, effort);
  if (!catalog.live) {
    throw new ModelError(
      L("이 하네스는 바꾸면 다음 세션의 기본값까지 바뀌어, 월드에서는 띄울 때만 고릅니다.", "This harness saves a switch as the default for new sessions, so the world only picks it at start."),
      400,
      "not_live",
    );
  }
  if (kind === "agy") return switchAgy(paneId, model, effort);
  return kind === "claude" ? switchClaude(paneId, model, effort) : switchCodex(paneId, model, effort);
}
