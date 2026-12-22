// 월드가 pane 마다 적어 두는 기록들.
//
// - 확인 기록(SeenStore): herdr 는 화면을 그 pane 으로 옮겼을 때만 "봤다"고 친다. 월드에서 응답을 다 읽어도 완료로
//   남으므로, 월드가 따로 적어 둔다: pane 과 그때의 herdr 상태 변경 번호, 그리고 로그 응답 지문(stamp).
//   에이전트가 다시 일해 새 응답·활동이 생기면 기록이 무효가 되며, PC 재시작·세션 복원으로 번호만 바뀌어도
//   같은 응답이면 확인 상태를 유지한다. herdr 의 초점은 건드리지 않는다.
// - 이름 기록(NameStore): 월드에서 지어 준 pane 이름. herdr 의 pane label 은 이름을 짓지 않아도 다른 플러그인
//   (auto-title 등)이 터미널 제목이나 폴더 이름으로 채우므로, label 만 보고는 사람이 지은 이름인지 알 수 없다.
//   월드에서 지은 것은 월드가 알므로 적어 두고, label 이 그 이름 그대로인 동안만 주민의 제목으로 쓴다.
// - 닫은 카드(ClosedStore): 상태 창의 리뷰 보고·문서 카드는 다음 것이 올 때까지 남는다. 한 세션을 컴팩션해 가며 여러 일에
//   이어 쓰면 지난 일의 카드가 계속 떠 있으므로, 닫은 카드가 어느 보고·문서였는지 적어 두고 그것만 가린다. 새 보고·문서는
//   표식이 달라 다시 뜬다.
import { readFile, rename, stat } from "node:fs/promises";
import { join } from "node:path";

import type { AgyPick } from "./agymodel.ts";
import { herdrSessionTag } from "./herdr.ts";
import { stateDir, writePrivate } from "./key.ts";
import { L, say, type Text } from "./text.ts";

/**
 * pane id → 값 하나씩의 기록 파일. herdr 세션마다 따로 둔다. pane id 는 세션 안에서만 고유해서(w1:p1 …), 한 파일을
 * 같이 쓰면 다른 세션에 붙은 월드가 서로의 기록을 "사라진 pane"으로 보고 지운다. 기본 소켓은 이름에 꼬리를 달지 않는다.
 */
/** 외부 프로세스가 파일을 바꿨는지 다시 stat 하는 최소 간격. */
const LOAD_COOLDOWN_MS = 2_000;

abstract class PaneStore<T> {
  protected marks = new Map<string, T>();
  private writing: Promise<void> = Promise.resolve();
  /** 마지막으로 읽었거나 내가 쓴 파일의 모습(수정 시각과 크기). 달라졌으면 다른 서버가 쓴 것이다. */
  private stamp = "";
  /** 마지막으로 파일 상태를 확인한 시각과 대상 경로. */
  private checkedAt = 0;
  private lastPath = "";
  /** 고친 횟수 — 파일을 읽는 사이에 고쳤는지 알아보는 데 쓴다. */
  private edits = 0;

  constructor(
    private readonly name: string,
    private readonly valid: (v: unknown) => v is T,
    private readonly failText: Text,
  ) {}

  private path(): string {
    const tag = herdrSessionTag();
    return join(stateDir(), `${this.name}${tag ? `-${tag}` : ""}.json`);
  }

  /**
   * 파일이 바뀌었으면 다시 읽는다. 같은 herdr 에 서버가 둘 붙을 수 있어서(조작용과 보기 전용) 처음 한 번만 읽으면
   * 한쪽이 묵은 내용으로 다른 쪽의 기록을 덮어쓴다. 짧은 쿨다운(2초) 동안은 중복 stat 을 생략한다.
   */
  async load(): Promise<void> {
    await this.writing;
    const path = this.path();
    const now = Date.now();
    if (path === this.lastPath && this.checkedAt > 0 && now - this.checkedAt < LOAD_COOLDOWN_MS) return;
    this.lastPath = path;
    this.checkedAt = now;
    const edits = this.edits;
    let stamp: string;
    let body: string;
    try {
      const info = await stat(path);
      stamp = `${info.mtimeMs}:${info.size}`;
      if (stamp === this.stamp) return;
      body = await readFile(path, "utf8");
    } catch {
      // 아직 기록이 없다.
      return;
    }
    // 읽는 사이에 내가 고쳤으면 내 것이 더 새롭다 — 곧 파일에 적히고, 다음에 다시 맞춘다.
    if (edits !== this.edits) return;
    try {
      const data = JSON.parse(body) as Record<string, unknown>;
      this.marks = new Map(Object.entries(data).filter((e): e is [string, T] => this.valid(e[1])));
      this.stamp = stamp;
    } catch {
      // 쓰다 만 파일이면 지금 가진 것을 그대로 쓴다.
    }
  }

  set(paneId: string, value: T | null): void {
    if (value === null) {
      if (!this.marks.delete(paneId)) return;
    } else if (this.marks.get(paneId) === value) return;
    else this.marks.set(paneId, value);
    this.save();
  }

  /** 사라진 pane 의 기록을 치운다. */
  prune(alive: ReadonlySet<string>): void {
    let changed = false;
    for (const id of this.marks.keys()) {
      if (!alive.has(id)) {
        this.marks.delete(id);
        changed = true;
      }
    }
    if (changed) this.save();
  }

  protected save(): void {
    this.edits += 1;
    const body = JSON.stringify(Object.fromEntries(this.marks));
    this.writing = this.writing
      .then(async () => {
        const path = this.path();
        // 임시 파일은 프로세스마다 따로 — 둘이 같은 이름에 쓰다 섞이지 않게. 이 사용자만 읽게 적는다.
        const tmp = `${path}.${process.pid}.tmp`;
        await writePrivate(tmp, body);
        await rename(tmp, path);
        const info = await stat(path);
        this.stamp = `${info.mtimeMs}:${info.size}`;
        this.lastPath = path;
        this.checkedAt = Date.now();
      })
      .catch((e) => console.error(say(this.failText), e));
  }
}

export interface SeenMark {
  seq: number;
  /** 확인 시점의 세션·마지막 활동 지문. 재시작·복원으로 seq 만 바뀌어도 같은 응답이면 확인 상태를 유지한다. */
  stamp?: string;
}

export type SeenEntry = number | SeenMark;

const isSeenEntry = (v: unknown): v is SeenEntry => {
  if (typeof v === "number") return Number.isFinite(v);
  if (typeof v !== "object" || v === null) return false;
  const m = v as Record<string, unknown>;
  return typeof m.seq === "number" && Number.isFinite(m.seq) && (m.stamp === undefined || (typeof m.stamp === "string" && m.stamp !== ""));
};

function toSeenMark(v: SeenEntry): SeenMark {
  if (typeof v === "number") return { seq: v };
  return v.stamp ? { seq: v.seq, stamp: v.stamp } : { seq: v.seq };
}

function toSeenEntry(mark: SeenMark): SeenEntry {
  return mark.stamp ? { seq: mark.seq, stamp: mark.stamp } : mark.seq;
}

export class SeenStore extends PaneStore<SeenEntry> {
  constructor() {
    super("seen", isSeenEntry, L("확인 기록 저장 실패:", "Could not save the seen marks:"));
  }

  override set(paneId: string, value: SeenEntry | null): void {
    if (value === null) {
      super.set(paneId, null);
      return;
    }
    const next = toSeenMark(value);
    const cur = this.marks.get(paneId);
    if (cur !== undefined) {
      const prev = toSeenMark(cur);
      if (prev.seq === next.seq && prev.stamp === next.stamp) return;
    }
    this.marks.set(paneId, toSeenEntry(next));
    this.save();
  }

  /**
   * 그 pane 의 지금 상태가 확인해 둔 것과 같은지 판별한다.
   * - 상태 번호(seq)가 같으면 확인된 것으로 본다(단, 양쪽 모두 지문이 있고 서로 다르면 새 응답이므로 무효화).
   * - 상태 번호가 달라졌더라도 같은 세션의 같은 응답 지문(stamp)이면 PC 재시작·herdr 복원 등에 의한 번호 변경으로
   *   보고 확인 상태를 유지한다(syncSeq 가 참이면 새 번호로 동기화 저장).
   * - 지문이 달라졌거나 지문 없이 번호가 달라졌으면(새 작업) 기록을 그 자리에서 지워 다음 완료를 가리지 않게 한다.
   */
  check(paneId: string, seq: number, stamp?: string, syncSeq = true): boolean {
    const raw = this.marks.get(paneId);
    if (raw === undefined) return false;
    const mark = toSeenMark(raw);
    if (mark.seq === seq) {
      if (mark.stamp && stamp && mark.stamp !== stamp) {
        this.marks.delete(paneId);
        this.save();
        return false;
      }
      // 구버전 숫자 기록에 지문이 생기면 자동으로 보강해 다음 재시작에도 보호한다.
      if (!mark.stamp && stamp) {
        this.marks.set(paneId, { seq, stamp });
        this.save();
      }
      return true;
    }
    if (mark.stamp) {
      if (stamp === mark.stamp) {
        if (syncSeq) {
          this.marks.set(paneId, { seq, stamp });
          this.save();
        }
        return true;
      }
      // 복원 직후 아직 세션·로그가 붙지 않아 지문이 비어 있는 동안에는 기록을 성급히 지우지 않는다.
      if (!stamp) return false;
    }
    this.marks.delete(paneId);
    this.save();
    return false;
  }
}

export type CardKind = "review" | "doc" | "artifact";

type Closed = Partial<Record<CardKind, string>>;

const isClosed = (v: unknown): v is Closed =>
  typeof v === "object" && v !== null && Object.entries(v).every(([k, s]) => (k === "review" || k === "doc" || k === "artifact") && typeof s === "string");

export class ClosedStore extends PaneStore<Closed> {
  constructor() {
    super("closed", isClosed, L("닫은 카드 기록 저장 실패:", "Could not save the closed cards:"));
  }

  /** 그 pane 에서 닫아 둔 카드가 바로 이 보고·문서인지. */
  has(paneId: string, kind: CardKind, stamp: string): boolean {
    return this.marks.get(paneId)?.[kind] === stamp;
  }

  /** 카드를 닫았다고 적는다. stamp 가 null 이면 되돌린다. */
  close(paneId: string, kind: CardKind, stamp: string | null): void {
    const next: Closed = { ...this.marks.get(paneId) };
    if (stamp === null) delete next[kind];
    else next[kind] = stamp;
    this.set(paneId, Object.keys(next).length ? next : null);
  }
}

export class NameStore extends PaneStore<string> {
  constructor() {
    super("names", (v): v is string => typeof v === "string" && v !== "", L("이름 기록 저장 실패:", "Could not save the pane names:"));
  }

  /**
   * 월드에서 지어 준 이름이 아직 그 pane 의 label 이면 그 이름. herdr 에서 다른 이름으로 바꿨거나 지웠으면 기록을
   * 그 자리에서 지운다 — 그 뒤의 label 은 누가 지었는지 모르므로 제목으로 올리지 않는다.
   */
  check(paneId: string, label: string | undefined): string | undefined {
    const name = this.marks.get(paneId);
    if (name === undefined) return undefined;
    if (name === label) return name;
    this.marks.delete(paneId);
    this.save();
    return undefined;
  }
}

export class TwinStore extends PaneStore<true> {
  constructor() {
    super("twins", (v): v is true => v === true, L("Twin 모드 기록 저장 실패:", "Could not save the Twin mode marks:"));
  }

  /** 그 pane 에 Twin 모드(`/twin ` 자동 접두사)가 켜져 있는지. */
  has(paneId: string): boolean {
    return this.marks.get(paneId) === true;
  }
}

/** agy 세션 하나가 쓰던 모델. */
export interface AgyModelMark {
  session: string;
  /** 이 모델로 돌고 있는 터미널. herdr 가 되살리면 pane id 는 같고 이것만 바뀐다. */
  terminal: string;
  /** 모델을 정할 때 로그가 말하던 것. 로그가 다른 것을 말하기 시작하면 그것이 새 모델이다. */
  seen: string;
  pick: AgyPick;
}

const isAgyModelMark = (v: unknown): v is AgyModelMark => {
  if (typeof v !== "object" || v === null) return false;
  const m = v as Partial<AgyModelMark>;
  const pair = m.pick?.pair;
  return (
    typeof m.session === "string" &&
    typeof m.terminal === "string" &&
    typeof m.seen === "string" &&
    typeof m.pick?.model === "string" &&
    m.pick.model !== "" &&
    (pair === undefined || (typeof pair?.planner === "string" && typeof pair.executor === "string"))
  );
};

/** agy pane 이 쓰던 모델. herdr 가 되살린 세션은 기본값으로 뜨므로, 이것을 보고 다시 건다(agymodel.ts). */
export class AgyModelStore extends PaneStore<AgyModelMark> {
  constructor() {
    super("agy-session-models", isAgyModelMark, L("agy 모델 기록 저장 실패:", "Could not save the agy model marks:"));
  }

  get(paneId: string): AgyModelMark | undefined {
    return this.marks.get(paneId);
  }

  override set(paneId: string, value: AgyModelMark | null): void {
    if (value && Bun.deepEquals(this.marks.get(paneId), value)) return;
    super.set(paneId, value);
  }
}

export interface ShellAgentMark {
  vendor: string;
  name: string;
  startedAt: number;
  sessionId?: string;
}

const isShellAgentMark = (v: unknown): v is ShellAgentMark => {
  if (typeof v !== "object" || v === null) return false;
  const m = v as Record<string, unknown>;
  return (
    typeof m.vendor === "string" &&
    m.vendor !== "" &&
    typeof m.name === "string" &&
    typeof m.startedAt === "number" &&
    Number.isFinite(m.startedAt) &&
    (m.sessionId === undefined || typeof m.sessionId === "string")
  );
};

/**
 * herdr 매니페스트에 아직 없는 하네스를 셸 폴백으로 띄운 pane 기록.
 * 서버를 다시 띄워도 살아 있는 pane 은 그대로 주민으로 이어 붙이고, herdr 가 네이티브로 인식하거나 pane 이 닫히면 지운다.
 */
export class ShellAgentStore extends PaneStore<ShellAgentMark> {
  constructor() {
    super("shell-agents", isShellAgentMark, L("셸 에이전트 기록 저장 실패:", "Could not save the shell agent marks:"));
  }

  get(paneId: string): ShellAgentMark | undefined {
    return this.marks.get(paneId);
  }

  has(paneId: string): boolean {
    return this.marks.has(paneId);
  }

  entries(): IterableIterator<[string, ShellAgentMark]> {
    return this.marks.entries();
  }

  bindSession(paneId: string, sessionId: string): void {
    const cur = this.marks.get(paneId);
    if (!cur || cur.sessionId === sessionId) return;
    this.marks.set(paneId, { ...cur, sessionId });
    this.save();
  }

  rename(paneId: string, name: string): void {
    const cur = this.marks.get(paneId);
    if (!cur || cur.name === name) return;
    this.marks.set(paneId, { ...cur, name });
    this.save();
  }
}
