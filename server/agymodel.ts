// 떠 있는 agy 세션의 모델을 그 세션에만 바꾸고, herdr 가 되살린 세션을 쓰던 모델로 돌려놓는다.
//
// agy 의 `/model <slug>` 은 그 세션을 바꾸면서 settings.json 의 기본값까지 함께 바꾼다. 떠 있는 세션은 그 파일을 다시 읽지
// 않지만(1.6.1 실측), herdr 가 `agy --conversation <id>` 로 되살린 세션은 대화가 쓰던 모델이 아니라 그 기본값으로 뜬다.
// 그래서 한 세션에서 바꾼 모델이 herdr 를 다시 켠 뒤 모든 agy 에 번진다. 월드는
//   - `/model` 을 보낸 뒤 settings.json 의 값을 곧바로 되돌려, 바꾼 것이 그 세션에만 남게 하고
//   - 세션마다 쓰던 모델을 적어 두었다가, 되살아난 세션에 다시 건다.
// Orchestrator 의 계획·실행 모델 짝은 이름에 없고 settings.json 의 `orchestrator` 에 있다. agy 는 `/model` 을 받을 때 그 짝을 읽고
// 뒤로는 다시 읽지 않으므로, 보내기 직전에 원하는 짝을 넣어 두었다가 같이 되돌린다. 띄울 때 `--settings` 로 짝을 준 세션은
// 파일보다 그것이 앞서서 짝을 바꿀 수 없다.
import { chmod, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { agyToBottom } from "./agyscroll.ts";
import { agyComposer, squash } from "./composer.ts";
import { herdrInput, herdrPaneArgs, herdrScreen } from "./herdr.ts";
import { stateDir, writePrivate } from "./key.ts";
import { DRAFT, ModelError, NO_INPUT, erase, unconfirmed, until } from "./models.ts";
import { L, say } from "./text.ts";

/** Orchestrator 의 계획·실행 모델. settings.json 에 적는 이름 그대로(`Gemini Neon (High)`). */
export interface AgyPair {
  planner: string;
  executor: string;
}

/** `/model` 에 넣을 이름과, Orchestrator 면 그 짝. */
export interface AgyPick {
  model: string;
  pair?: AgyPair;
}

const samePair = (a: AgyPair | undefined, b: AgyPair | undefined): boolean => a?.planner === b?.planner && a?.executor === b?.executor;

// ── settings.json ────────────────────────────────────────────────────────────────────────────

type Settings = Record<string, unknown>;
/** 바꿔 넣은 칸의 원래 값. undefined 는 그 칸이 없었다는 뜻이다. */
type Kept = { model: unknown; orchestrator: unknown };

function settingsPath(): string {
  return join(process.env.AGY_HOME || join(homedir(), ".gemini", "antigravity-cli"), "settings.json");
}

/** 되돌리기 전에 서버가 죽었을 때 다음 서버가 이어서 되돌릴 기록. */
const undoPath = (): string => join(stateDir(), "agy-settings-undo.json");

async function readSettings(): Promise<{ raw: string; body: Settings }> {
  let raw: string;
  try {
    raw = await readFile(settingsPath(), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { raw: "", body: {} };
    throw e;
  }
  const body: unknown = JSON.parse(raw);
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new Error("settings.json is not an object");
  return { raw, body: body as Settings };
}

/** 심볼릭 링크면 가리키는 파일을, 권한은 그대로 둔 채 한 번에 갈아 끼운다. */
async function writeSettings(text: string): Promise<void> {
  const path = await realpath(settingsPath()).catch(() => settingsPath());
  const mode = await stat(path).then((s) => s.mode & 0o777, () => 0o600);
  const tmp = `${path}.agent-world.${process.pid}.tmp`;
  await writeFile(tmp, text, { mode });
  await chmod(tmp, mode);
  await rename(tmp, path);
}

function withKept(body: Settings, kept: Kept): Settings {
  const next = { ...body };
  for (const key of ["model", "orchestrator"] as const) {
    if (kept[key] === undefined) delete next[key];
    else next[key] = kept[key];
  }
  return next;
}

/** 두 칸만 원래 값으로 돌려놓는다. 그 사이 다른 칸이 바뀌었으면 그것은 그대로 둔다. */
async function putBack(kept: Kept, originalRaw?: string): Promise<void> {
  const now = await readSettings();
  const next = withKept(now.body, kept);
  if (Bun.deepEquals(next, now.body)) return;
  // 다른 칸이 그대로면 처음 읽은 글자 그대로 쓴다 — 들여쓰기와 칸 순서까지 남는다.
  const same = originalRaw ? Bun.deepEquals(JSON.parse(originalRaw), next) : false;
  await writeSettings(same ? originalRaw! : `${JSON.stringify(next, null, 2)}\n`);
}

/**
 * 앞 서버가 되돌리지 못하고 죽었으면 이어서 되돌린다. 그 뒤로 사람이 다른 모델을 골랐을 수 있으므로, 바꿔 넣은 값이 아직 그대로인
 * 때만 손댄다.
 */
export async function recoverAgySettings(): Promise<void> {
  let undo: { path?: unknown; kept?: Partial<Kept>; wrote?: Partial<Kept> };
  try {
    undo = JSON.parse(await readFile(undoPath(), "utf8")) as typeof undo;
  } catch {
    return;
  }
  try {
    if (undo.path === settingsPath() && undo.kept && undo.wrote) {
      const { body } = await readSettings();
      const kept: Kept = { model: body.model, orchestrator: body.orchestrator };
      if (undo.wrote.model !== undefined && body.model === undo.wrote.model) kept.model = undo.kept.model;
      if (undo.wrote.orchestrator !== undefined && Bun.deepEquals(body.orchestrator, undo.wrote.orchestrator)) kept.orchestrator = undo.kept.orchestrator;
      await putBack(kept);
    }
    await rm(undoPath(), { force: true });
  } catch (e) {
    console.error(say(L("agy 설정을 되돌리지 못했습니다:", "Could not put the agy settings back:")), e);
  }
}

// ── 바꾸기 ───────────────────────────────────────────────────────────────────────────────────

/** 설정 파일이 하나라 한 번에 하나씩만 바꾼다. */
let turn: Promise<unknown> = Promise.resolve();
const switching = new Map<string, Promise<unknown>>();

/** 그 pane 에서 모델을 바꾸는 중이면 끝날 때까지 기다린다 — 그 사이에 보낸 지시가 입력창의 `/model` 에 섞이지 않게. */
export async function agySwitchDone(paneId: string): Promise<void> {
  await switching.get(paneId)?.catch(() => {});
}

/** 마지막 `> /model` 아래에 agy 가 적은 결과 줄. 아직 없으면 undefined. */
export function agyModelSaid(screen: string): string | undefined {
  const lines = screen.split(/\r?\n/);
  const at = lines.findLastIndex((l) => /^\s*> \/model\b/.test(l));
  if (at < 0) return undefined;
  const said = /^\s*⎿\s+(.+?)\s*$/.exec(lines[at + 1] ?? "");
  return said?.[1];
}

/** 입력창 위에 쌓인 대화. 상태줄의 시계처럼 저절로 바뀌는 아래쪽은 뺀다. */
function aboveComposer(screen: string): string {
  const box = agyComposer(screen);
  return box === undefined ? screen : screen.slice(0, screen.lastIndexOf(box.split("\n")[0]!));
}

/** `--settings` 로 준 짝. 글이 아니라 파일 경로로 줬으면 그 파일을 읽는다. */
async function pinnedPair(args: readonly string[]): Promise<AgyPair | undefined> {
  const at = args.findIndex((a) => a === "--settings" || a.startsWith("--settings="));
  if (at < 0) return undefined;
  const value = args[at] === "--settings" ? args[at + 1] : args[at]!.slice("--settings=".length);
  if (!value) return undefined;
  try {
    const body = JSON.parse(value.trimStart().startsWith("{") ? value : await readFile(value, "utf8")) as { orchestrator?: AgyPair };
    return body.orchestrator;
  } catch {
    return undefined;
  }
}

async function run(paneId: string, pick: AgyPick, expected: string | undefined): Promise<string> {
  await agyToBottom(paneId);
  const before = await herdrScreen(paneId);
  if (agyComposer(before) === undefined) throw new ModelError(NO_INPUT, 409, "no_input");
  if (pick.pair) {
    const pinned = await pinnedPair((await herdrPaneArgs(paneId, "agy").catch(() => undefined)) ?? []);
    if (pinned && !samePair(pinned, pick.pair)) {
      throw new ModelError(
        L(
          "이 세션은 Orchestrator 짝을 --settings 로 정해 띄워서, 떠 있는 동안에는 짝을 바꿀 수 없습니다.",
          "This session was started with its Orchestrator pair in --settings, so the pair cannot be changed while it runs.",
        ),
        409,
        "pinned_pair",
      );
    }
  }

  await recoverAgySettings();
  let original: { raw: string; body: Settings };
  try {
    original = await readSettings();
  } catch {
    throw new ModelError(
      L("agy 의 settings.json 을 읽지 못해 모델을 바꾸지 않았습니다. 바꾸면 기본값을 되돌릴 수 없습니다.", "Could not read agy's settings.json, so the model was not changed: the default could not be put back."),
      500,
      "agy_settings",
    );
  }
  const kept: Kept = { model: original.body.model, orchestrator: original.body.orchestrator };

  const command = `/model ${pick.model}`;
  await herdrInput(paneId, command, undefined);
  const box = await until(async () => {
    const c = agyComposer(await herdrScreen(paneId));
    return c !== undefined && squash(c).includes(squash(command)) ? c : undefined;
  }, 3000);
  if (box === undefined) throw unconfirmed(L("입력창에 넣은 /model 이 보이지 않습니다. 터미널 화면을 확인해 주세요.", "The /model command did not show up in the input. Check the terminal."));
  if (squash(box) !== `>${squash(command)}`) {
    await erase(paneId, command.length);
    throw new ModelError(DRAFT, 409, "draft");
  }

  // 여기부터 기본값이 잠깐 바뀐다. 어떻게 끝나든 되돌린다.
  const swap = pick.pair !== undefined && !Bun.deepEquals(kept.orchestrator, pick.pair);
  await writePrivate(undoPath(), JSON.stringify({ path: settingsPath(), kept, wrote: { model: expected, orchestrator: swap ? pick.pair : undefined } }));
  let label: string | undefined;
  try {
    if (swap) await writeSettings(`${JSON.stringify({ ...original.body, orchestrator: pick.pair }, null, 2)}\n`);
    await herdrInput(paneId, undefined, ["enter"]);
    const saidBefore = agyModelSaid(before);
    const above = aboveComposer(before);
    const said = await until(async () => {
      const now = await herdrScreen(paneId);
      const c = agyComposer(now);
      if (c === undefined || squash(c).includes("/model")) return undefined;
      const line = agyModelSaid(now);
      // 앞서 남은 결과 줄을 이번 것으로 읽지 않는다: 입력창 위가 그대로면 아직 안 그린 것이다.
      return line !== undefined && (line !== saidBefore || aboveComposer(now) !== above) ? line : undefined;
    }, 8000);
    if (said === undefined) throw unconfirmed(L("모델을 바꿨는지 화면에서 확인하지 못했습니다. 터미널 화면을 확인해 주세요.", "Could not confirm the switch on screen. Check the terminal."));
    const set = /^Model (already )?set to (.+)$/.exec(said);
    if (!set || (expected !== undefined && set[2] !== expected)) throw new ModelError(L(`Antigravity 가 거절했습니다: ${said}`, `Antigravity refused: ${said}`), 409, "refused");
    label = set[2]!;
    // agy 가 파일에 적은 뒤에 되돌려야 한다. "already" 면 적지 않는다.
    if (!set[1]) await until(async () => ((await readSettings().catch(() => undefined))?.body.model === label ? true : undefined), 2000);
    return label;
  } finally {
    try {
      await putBack(kept, original.raw);
      // 늦게 적는 때가 있으면 한 번 더 되돌린다.
      await Bun.sleep(label === undefined ? 1500 : 400);
      await putBack(kept, original.raw);
      await rm(undoPath(), { force: true });
    } catch (e) {
      // 기록(undo)이 남아 있어 다음 바꾸기나 다음 서버가 다시 되돌린다.
      console.error(say(L("agy 설정을 되돌리지 못했습니다:", "Could not put the agy settings back:")), e);
    }
  }
}

/** agy 세션의 모델을 그 세션에만 바꾼다. expected 는 agy 가 결과 줄에 적을 이름(모르면 비운다). 바꾼 뒤의 이름을 돌려준다. */
export async function applyAgyModel(paneId: string, pick: AgyPick, expected: string | undefined): Promise<string> {
  const mine = turn.catch(() => {}).then(() => run(paneId, pick, expected));
  turn = mine;
  switching.set(paneId, mine);
  try {
    return await mine;
  } finally {
    if (switching.get(paneId) === mine) switching.delete(paneId);
  }
}

/** 지금 새로 뜨는 agy 가 받을 기본값이 이 모델인지 — 되살아난 세션에 아무것도 칠 필요가 없는지 본다. */
export async function isAgyDefault(pick: AgyPick, label: string | undefined): Promise<boolean> {
  const body = (await readSettings().catch(() => undefined))?.body;
  if (!body || label === undefined || body.model !== label) return false;
  return !pick.pair || samePair(body.orchestrator as AgyPair | undefined, pick.pair);
}

export async function agyDefaultPair(): Promise<AgyPair | undefined> {
  const pair = (await readSettings().catch(() => undefined))?.body.orchestrator as Partial<AgyPair> | undefined;
  return typeof pair?.planner === "string" && typeof pair.executor === "string" ? { planner: pair.planner, executor: pair.executor } : undefined;
}
