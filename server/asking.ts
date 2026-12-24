// herdr 가 "일하는 중"으로 보지만 실제로는 사용자의 답을 기다리는 pane 을 찾는다.
//
// desk-look(AskUserQuestion)·desk-plan(ExitPlanMode) 은 엔진의 대화상자 대신 입력창 위에 카드를 띄우고, 도구 호출
// 안에서 답을 기다린다. 엔진에게는 도구가 도는 중이라 터미널 제목의 스피너가 멈추지 않고, herdr 는 그 제목 규칙
// (우선순위 1100)으로 working 이라 판정한다. `pane.report_agent` 로 blocked 를 보고해도 herdr 는 Claude pane 에서
// 그것을 쓰지 않는다(0.9.5 실측). 로그의 도구 호출만으로는 카드인지 엔진의 대화상자인지, 아직 떠 있는지 모른다.
//
// 그래서 desk-look(0.81.5~)이 카드가 떠 있는 동안 두는 표식 파일을 읽는다: `<런타임 폴더>/desk-look/waiting/<세션 id>.json`
// 에 pane·소켓·fifo·pid 를 적고, 답·닫기·중단 때 지운다. 창을 닫거나 강제로 죽은 세션, 또는 카드가 뜬 채 턴이 중간에
// 끊겨 정리가 누락된 세션(예: Code Mode 에서 선택지 대신 새 지시를 입력해 REPL 이 중단된 경우)은 표식과 fifo 가 그대로
// 남는다. 그래서 에이전트가 살아 있고 fifo 가 남아 있을 뿐 아니라, Linux(/proc)에서는 그 에이전트 아래에 실제로 fifo 를
// 읽으며 기다리는 `cat` 프로세스가 살아 있을 때만 믿는다(9분마다 다시 여는 틈과 카드가 막 뜬 직후는 짧게 유예한다).
//
// 카드에는 답도 그 파이프로 보낸다(answerCard). 카드의 글 칸은 터미널 안의 그림이라 키를 흉내 내 채우면 붙여넣기
// 타이밍에 글을 잃는다 — 카드 단추가 하는 것처럼 답(JSON 한 덩어리)을 파이프에 써 넣는다.
import { constants, existsSync } from "node:fs";
import { lstat, open, readFile, readdir, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";

import { askedQuestions, type AskedQuestion } from "./ask.ts";
import { herdrSocketPath } from "./herdr.ts";

const HAS_PROC = existsSync("/proc/self/environ");
/** 읽는 쪽(cat)은 9분마다 시간이 다 돼 끊기고 곧바로 다시 뜬다. 그 틈과 표식 직후 cat 이 뜨기 전을 메우는 유예. */
const READER_GRACE_MS = 5_000;
/** 에이전트 아래에서 cat 을 찾는 최대 깊이·프로세스 수. desk-look·desk-plan 은 에이전트의 직접 자식(깊이 1)으로 띄운다. */
const READER_MAX_DEPTH = 2;
const READER_MAX_PROCS = 64;
/** fifoReaderAlive 결과 캐시 유지 시간(매초 /proc 순회 완화). */
const READER_CACHE_TTL_MS = 2_500;
/** 죽은 PID·없는 FIFO 등 무효 확정 표식을 다시 검사하지 않는 시간. */
const INVALID_MARKER_TTL_MS = 5_000;
const ASKING_CACHE_MAX = 200;

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

interface Marker {
  v?: unknown;
  kind?: unknown;
  sessionId?: unknown;
  since?: unknown;
  pane?: unknown;
  socket?: unknown;
  fifo?: unknown;
  pid?: unknown;
  questions?: unknown;
}

async function isFifo(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isFIFO();
  } catch {
    return false;
  }
}

/** 표식을 적는 쪽은 $XDG_RUNTIME_DIR, 없으면 $TMPDIR 를 쓴다. 이 서버와 에이전트의 환경이 어긋날 수 있어 둘 다 본다. */
function markerDirs(): string[] {
  const dirs = [process.env.XDG_RUNTIME_DIR, process.env.TMPDIR].filter((d): d is string => !!d).map((d) => resolve(d, "desk-look/waiting"));
  return [...new Set(dirs)];
}

/**
 * 표식을 적은 에이전트가 아직 그 pane 에서 살아 있는지. 남은 표식의 pid 가 다른 프로세스에 다시 쓰일 수 있어서,
 * /proc 이 있으면 그 프로세스의 HERDR_PANE_ID 까지 맞춰 본다. 없으면(macOS) 살아 있는지만 본다.
 */
async function holdsPane(pid: number, pane: string): Promise<boolean> {
  try {
    return (await readFile(`/proc/${pid}/environ`, "utf8")).split("\0").includes(`HERDR_PANE_ID=${pane}`);
  } catch {
    if (HAS_PROC) return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** pid 의 직접 자식 pid 목록. 커널이 `/proc/<pid>/task/<tid>/children` 을 제공하지 않으면 null. */
async function childrenOf(pid: number): Promise<number[] | null> {
  let tids: string[];
  try {
    tids = await readdir(`/proc/${pid}/task`);
  } catch {
    return [];
  }
  const out = new Set<number>();
  let readable = false;
  await Promise.all(
    tids.map(async (tid) => {
      try {
        const raw = await readFile(`/proc/${pid}/task/${tid}/children`, "utf8");
        readable = true;
        for (const tok of raw.trim().split(/\s+/)) {
          const n = Number(tok);
          if (n > 0) out.add(n);
        }
      } catch {
        // 그 사이에 끝난 스레드이거나 커널이 children 을 제공하지 않는다.
      }
    }),
  );
  return readable ? [...out] : null;
}

/** pid 가 그 fifo 를 읽고 있는 `cat <fifo>` 프로세스인지. 답을 써 넣는 `tee <fifo>` 는 제외한다. */
async function isCatOf(pid: number, targetFifo: string): Promise<boolean> {
  try {
    const argv = (await readFile(`/proc/${pid}/cmdline`, "utf8")).split("\0").filter(Boolean);
    return argv.length === 2 && basename(argv[0]!) === "cat" && resolve(argv[1]!) === targetFifo;
  } catch {
    return false;
  }
}

/**
 * 에이전트(rootPid) 아래에 fifo 를 읽으며 기다리는 cat 프로세스가 살아 있는지.
 * open(O_RDONLY) 에서 블록된 cat 은 /proc/<pid>/fd 에 fifo 가 나타나지 않으므로 cmdline 으로 본다.
 * /proc 이나 children 을 읽을 수 없는 환경에서는 판별 불가(null)를 돌려준다.
 */
export async function fifoReaderAlive(rootPid: number, fifo: string): Promise<boolean | null> {
  if (!HAS_PROC) return null;
  const target = resolve(fifo);
  const seen = new Set<number>([rootPid]);
  let frontier = [rootPid];
  for (let depth = 0; depth < READER_MAX_DEPTH && frontier.length > 0; depth++) {
    const lists = await Promise.all(frontier.map(childrenOf));
    if (depth === 0 && lists[0] === null) return null;
    const next: number[] = [];
    for (const list of lists) {
      if (!list) continue;
      for (const cpid of list) {
        if (seen.has(cpid) || seen.size >= READER_MAX_PROCS) continue;
        seen.add(cpid);
        next.push(cpid);
      }
    }
    if (next.length === 0) break;
    if ((await Promise.all(next.map((p) => isCatOf(p, target)))).some(Boolean)) return true;
    frontier = next;
  }
  return false;
}

/** 떠 있는 카드 하나. */
export interface Card {
  /** 플랜 승인 카드인지(desk-plan) — 아니면 질문 카드다. */
  plan: boolean;
  /** 카드를 띄운 세션. */
  sessionId?: string;
  /** 카드가 뜬 시각(ms) — 같은 pane 에 뜬 카드들을 가린다. */
  since?: number;
  /** 답을 써 넣는 파이프. 서버 안에서만 쓴다 — 스냅샷에 싣지 않는다. */
  fifo: string;
  /** 표식 형식 판. 답의 모양이 이 판에 매여 있다. */
  v?: number;
  /** 질문 카드가 묻는 것(desk-look 0.83.1~). 이것이 있으면 다른 도구가 파이프로 답해도 된다는 약속이다. */
  questions?: AskedQuestion[];
}

interface ParsedMarker {
  mtimeMs: number;
  size: number;
  marker: Marker | null;
}

interface DirCache {
  mtimeMs: number;
  names: string[];
  files: Map<string, ParsedMarker>;
}

interface ScanCaches {
  dirs: Map<string, DirCache>;
  readerAlive: Map<string, { at: number; alive: boolean | null }>;
  holdsPane: Map<string, { at: number; ok: boolean }>;
  isFifo: Map<string, { at: number; ok: boolean }>;
  invalidMarkers: Map<string, number>;
}

/** 지금 카드를 띄워 답을 기다리는 pane 들. 이 서버가 붙은 herdr 세션의 pane 만 — pane id 는 세션마다 따로 매긴다. */
async function scan(socket: string, readers: Map<string, number>, caches: ScanCaches, graceMs = READER_GRACE_MS, dirs = markerDirs()): Promise<Map<string, Card>> {
  const found = new Map<string, Card>();
  const now = Date.now();
  const checkTtl = graceMs >= READER_GRACE_MS ? READER_CACHE_TTL_MS : 0;
  const invalidTtl = Math.min(INVALID_MARKER_TTL_MS, graceMs);

  const checkHoldsPane = async (pid: number, pane: string): Promise<boolean> => {
    if (checkTtl <= 0) return holdsPane(pid, pane);
    const key = `${pid}\0${pane}`;
    const hit = caches.holdsPane.get(key);
    if (hit && now - hit.at < checkTtl) return hit.ok;
    const ok = await holdsPane(pid, pane);
    setBounded(caches.holdsPane, key, { at: now, ok }, ASKING_CACHE_MAX);
    return ok;
  };

  const checkIsFifo = async (fifo: string): Promise<boolean> => {
    if (checkTtl <= 0) return isFifo(fifo);
    const hit = caches.isFifo.get(fifo);
    if (hit && hit.ok && now - hit.at < checkTtl) return true;
    const ok = await isFifo(fifo);
    // 일시 틈새로 FIFO 가 아직 생성 전일 수 있으므로 성공 결과만 캐싱한다.
    if (ok) setBounded(caches.isFifo, fifo, { at: now, ok }, ASKING_CACHE_MAX);
    else caches.isFifo.delete(fifo);
    return ok;
  };

  const checkReaderAlive = async (pid: number, fifo: string): Promise<boolean | null> => {
    if (checkTtl <= 0) return fifoReaderAlive(pid, fifo);
    const key = `${pid}\0${fifo}`;
    const hit = caches.readerAlive.get(key);
    if (hit && hit.alive !== false && now - hit.at < checkTtl) return hit.alive;
    const alive = await fifoReaderAlive(pid, fifo);
    // cat 재시작 등 일시 부재(false)는 캐싱하지 않아 복구 시 즉시 감지한다.
    if (alive !== false) setBounded(caches.readerAlive, key, { at: now, alive }, ASKING_CACHE_MAX);
    else caches.readerAlive.delete(key);
    return alive;
  };

  await Promise.all(
    dirs.map(async (dir) => {
      const dirStat = await stat(dir).catch(() => undefined);
      if (!dirStat) {
        caches.dirs.delete(dir);
        return;
      }
      let dirEntry = caches.dirs.get(dir);
      if (!dirEntry || dirEntry.mtimeMs !== dirStat.mtimeMs) {
        let names: string[];
        try {
          names = (await readdir(dir)).filter((n) => n.endsWith(".json"));
        } catch {
          caches.dirs.delete(dir);
          return;
        }
        const prevFiles = dirEntry?.files;
        const files = new Map<string, ParsedMarker>();
        if (prevFiles) {
          for (const n of names) {
            const kept = prevFiles.get(n);
            if (kept) files.set(n, kept);
          }
        }
        dirEntry = { mtimeMs: dirStat.mtimeMs, names, files };
        setBounded(caches.dirs, dir, dirEntry, ASKING_CACHE_MAX);
      }

      await Promise.all(
        dirEntry.names.map(async (name) => {
          const filePath = join(dir, name);
          try {
            const st = await stat(filePath);
            const invalidKey = `${socket}\0${filePath}\0${st.mtimeMs}:${st.size}`;
            const invalidAt = caches.invalidMarkers.get(invalidKey);
            if (invalidAt !== undefined && now - invalidAt < invalidTtl) return;

            let parsed = dirEntry.files.get(name);
            if (!parsed || parsed.mtimeMs !== st.mtimeMs || parsed.size !== st.size) {
              let marker: Marker | null = null;
              try {
                marker = JSON.parse(await readFile(filePath, "utf8")) as Marker;
              } catch {
                // 쓰는 중이거나 깨진 파일.
              }
              parsed = { mtimeMs: st.mtimeMs, size: st.size, marker };
              dirEntry.files.set(name, parsed);
            }
            const m = parsed.marker;
            if (!m || typeof m.pane !== "string" || typeof m.socket !== "string" || typeof m.fifo !== "string" || typeof m.pid !== "number") return;
            const fifo = resolve(m.fifo);
            // 소켓 불일치·프로세스 미보유는 영구 무효 조건이므로 5초 부정 캐시를 적용한다.
            if (resolve(m.socket) !== socket || !(await checkHoldsPane(m.pid, m.pane))) {
              if (invalidTtl > 0) setBounded(caches.invalidMarkers, invalidKey, now, ASKING_CACHE_MAX);
              return;
            }
            // FIFO 생성 직전·cat 재시작 틈새 등 일시적 조건은 5초 부정 캐시에 넣지 않는다.
            if (!(await checkIsFifo(fifo))) return;
            const since = typeof m.since === "number" ? m.since : undefined;
            const live = await checkReaderAlive(m.pid, fifo);
            if (live === true) readers.set(fifo, now);
            else if (live === false) {
              const ref = readers.get(fifo) ?? since;
              if (ref === undefined || now - ref >= graceMs) return;
            }
            const prev = found.get(m.pane);
            if (!prev || (since ?? 0) >= (prev.since ?? 0)) {
              found.set(m.pane, {
                plan: m.kind === "plan",
                sessionId: typeof m.sessionId === "string" ? m.sessionId : undefined,
                since,
                fifo,
                v: typeof m.v === "number" ? m.v : undefined,
                questions: m.kind === "ask" && m.v === 1 ? askedQuestions(m.questions) : undefined,
              });
            }
          } catch {
            // 쓰는 중이거나 그 사이에 지워졌다.
            dirEntry.files.delete(name);
          }
        }),
      );
    }),
  );
  for (const [fifo, at] of readers) {
    if (now - at >= graceMs) readers.delete(fifo);
  }
  return found;
}

export class AskingPanes {
  private running: Promise<ReadonlyMap<string, Card>> | undefined;
  /** 마지막으로 읽는 프로세스(cat)를 본 시각(fifo → ms). 9분마다 다시 여는 틈을 메운다. */
  private readonly readers = new Map<string, number>();
  private readonly caches: ScanCaches = {
    dirs: new Map(),
    readerAlive: new Map(),
    holdsPane: new Map(),
    isFifo: new Map(),
    invalidMarkers: new Map(),
  };

  constructor(
    private readonly graceMs = READER_GRACE_MS,
    private readonly dirs?: () => string[],
  ) {}

  /** 카드를 띄워 놓고 답을 기다리는 pane 들. 동시에 부르면 한 번만 읽는다. */
  check(socket = resolve(herdrSocketPath())): Promise<ReadonlyMap<string, Card>> {
    this.running ??= scan(socket, this.readers, this.caches, this.graceMs, this.dirs ? this.dirs() : markerDirs()).finally(() => {
      this.running = undefined;
    });
    return this.running;
  }
}

/** 플랜 카드의 답(desk-plan 의 PlanReply)과 질문 카드의 답(desk-look 의 AskReply) 가운데 여기서 보내는 것. */
export type CardAnswer = { kind: "answer"; answers: Record<string, string> } | { kind: "approve" } | { kind: "revise"; text: string };

/** 파이프 한 번에 다 들어가는 크기(리눅스 기본 64KB)보다 넉넉히 작게 — 나눠 쓰면 읽는 쪽이 앞 조각만 받고 끝날 수 있다. */
export const MAX_ANSWER_BYTES = 48 * 1024;
/** 읽는 쪽(cat)은 9분마다 다시 연다. 그 틈에 걸리면 잠깐 다시 해 본다. */
const OPEN_RETRY_MS = 1500;

export class AnswerError extends Error {
  constructor(readonly reason: "gone" | "too_long" | "short") {
    super(reason);
  }
}

/**
 * 카드의 파이프에 답을 써 넣는다. 카드를 띄운 훅이 파이프를 cat 으로 읽으며 기다리고, 받은 JSON 으로 도구 호출에 답한다.
 * 읽는 쪽이 없는 파이프(강제로 죽은 세션이 남긴 것)를 그냥 열면 영영 멈추므로 기다리지 않고 열고, 못 열면 카드가 없는 것으로 본다.
 */
export async function answerCard(card: Card, answer: CardAnswer): Promise<void> {
  // 표식 1판의 답 모양만 안다. 파이프는 카드를 띄운 쪽이 mktemp 폴더에 만드는 answer 하나뿐이고, 이 사용자의 것이어야 한다.
  const fits = answer.kind === "answer" ? !card.plan && card.questions !== undefined : card.plan;
  if (!fits || card.v !== 1 || basename(card.fifo) !== "answer") throw new AnswerError("gone");
  const info = await lstat(card.fifo).catch(() => undefined);
  if (!info?.isFIFO() || info.uid !== process.getuid?.()) throw new AnswerError("gone");
  const bytes = Buffer.from(JSON.stringify(answer));
  if (bytes.length > MAX_ANSWER_BYTES) throw new AnswerError("too_long");
  let file;
  for (const until = Date.now() + OPEN_RETRY_MS; !file; await Bun.sleep(100)) {
    try {
      file = await open(card.fifo, constants.O_WRONLY | constants.O_NONBLOCK);
    } catch (e) {
      // ENXIO: 지금 읽는 쪽이 없다. ENOENT: 그 사이 답을 받고 폴더를 지웠다.
      if ((e as NodeJS.ErrnoException).code !== "ENXIO" || Date.now() > until) throw new AnswerError("gone");
    }
  }
  try {
    const { bytesWritten } = await file.write(bytes);
    if (bytesWritten !== bytes.length) throw new AnswerError("short");
  } finally {
    await file.close();
  }
}
