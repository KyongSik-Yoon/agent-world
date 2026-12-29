// 전체 보기의 중계. 여러 PC 의 Agent World 를 읽어, 한 화면에 그릴 것만 추려 보낸다.
//
// AGENT_WORLD_WORLDS="노트북=https://lap.tailnet.ts.net:4780,빌드 서버=https://…" 를 주면 이 서버가 중계를 겸한다.
// 중계는 읽기만 한다 — 조작은 넘기지 않고, 화면은 섬을 누르면 그 월드의 주소로 넘어간다.
//
// 중계는 다른 월드의 열쇠를 갖지 않는다. 화면이 그 기기에 기억해 둔 열쇠를 보내면 그것으로 월드에 붙어 보고, 붙었을 때만
// 그 화면에 그 월드의 내용을 보낸다. 열쇠를 주지 않았거나 틀린 월드는 잠긴 것으로만 알린다(이름과 주소뿐). 받은 열쇠는
// 메모리에만 두고, 보는 화면이 없어지면 연결과 함께 버린다.
//
// 월드는 일하는 에이전트가 있으면 매초 패치를 보내지만(활동 글·제목), 전체 보기는 그것을 그리지 않는다. 여기서 걸러
// 화면은 배치나 상태가 바뀔 때만 깬다.
import { hostname } from "node:os";

import { groupLots } from "../shared/lots.ts";
import type { AllOp, DigestHouse, DigestStatus, WorldDigest, WorldSnapshot } from "../shared/types.ts";
import { DEFAULT_KEEPALIVE_MS, shouldSendKeepalive } from "./keepalive.ts";

/** 같은 박자에 온 변화는 한 번에 보낸다 — 여러 캐릭터가 같은 장을 나눠 쓰게. */
const BEAT_MS = 200;
/** 보는 화면이 없어진 뒤 월드와의 연결을 붙들어 두는 시간(새로 고침 사이에 끊었다 붙이지 않게). */
const LINGER_MS = 10_000;
const RETRY_MS = 3_000;
const HEARTBEAT_CHECK_MS = 5_000;

interface Target {
  id: string;
  name: string;
  url: string;
}

/** 설정에 적힌 다른 월드들. 주소가 아닌 것은 버린다. */
export function parseWorlds(spec: string | undefined): Target[] {
  const out: Target[] = [];
  for (const part of (spec ?? "").split(",")) {
    const text = part.trim();
    if (!text) continue;
    const eq = text.indexOf("=");
    try {
      const url = new URL(eq > 0 ? text.slice(eq + 1).trim() : text);
      if (url.protocol !== "http:" && url.protocol !== "https:") continue;
      if (out.some((t) => t.id === url.origin)) continue;
      out.push({ id: url.origin, name: eq > 0 ? text.slice(0, eq).trim() : url.hostname, url: `${url.origin}/` });
    } catch {
      // 주소 모양이 아니다.
    }
  }
  return out;
}

type Workspaces = WorldSnapshot["workspaces"];
type Agent = Pick<WorldSnapshot["agents"][number], "id" | "workspaceId" | "vendor" | "status">;

const statusOf = (s: string): DigestStatus => (s === "working" || s === "blocked" || s === "done" ? s : "idle");

const encoder = new TextEncoder();
const KEEPALIVE = encoder.encode(": keepalive\n\n");

interface DigestCache {
  version: number;
  digest: WorldDigest;
  serializedDigest: string;
  worldOpJson: string;
  shape: string;
}

function buildDigest(target: Target, state: WorldDigest["state"], workspaces: Workspaces, agents: Iterable<Agent>): WorldDigest {
  const base = { id: target.id, name: target.name, url: target.url, state };
  if (state !== "open") return { ...base, lots: [], agents: [] };
  const byId = new Map(workspaces.map((w) => [w.id, w]));
  const house = (id: string, main: boolean): DigestHouse => {
    const ws = byId.get(id);
    return { id, n: ws?.number ?? 0, label: ws?.label ?? "", main };
  };
  const lots = groupLots(workspaces).map((lot) => {
    // 본채를 가운데에 두고 별채를 오른쪽·왼쪽 번갈아 붙인다(web/world/layout.ts 와 같은 차례).
    const right = lot.annexes.filter((_, k) => k % 2 === 0);
    const left = lot.annexes.filter((_, k) => k % 2 === 1).reverse();
    const main: DigestHouse = lot.main ? house(lot.main, true) : { id: lot.key, n: 0, label: lot.name ?? "", main: true };
    return { key: lot.key, houses: [...left.map((id) => house(id, false)), main, ...right.map((id) => house(id, false))] };
  });
  const out: WorldDigest["agents"] = [];
  for (const a of agents) {
    if (byId.has(a.workspaceId)) out.push({ id: a.id, ws: a.workspaceId, v: a.vendor, s: statusOf(a.status) });
  }
  return { ...base, lots, agents: out };
}

function shapeOf(d: WorldDigest): string {
  return JSON.stringify([d.state, d.name, d.url, d.lots, d.agents.map((a) => [a.id, a.ws, a.v])]);
}

/** 월드 하나를 따라가는 것. 제 월드(Local)와 다른 PC 의 월드(Remote)가 같은 모양이다. */
abstract class Source {
  state: WorldDigest["state"] = "wait";
  readonly viewers = new Set<Viewer>();
  private version = 0;
  private cached: DigestCache | undefined;

  constructor(readonly target: Target) {}

  /** 현재 상태의 WorldDigest 를 계산한다. */
  protected abstract computeDigest(): WorldDigest;

  /** 캐시된 digest·직렬화 문자열을 반환한다. 같은 버전이면 여러 뷰어가 하나의 직렬화 결과를 나눠 쓴다. */
  snapshotDigest(): DigestCache {
    if (!this.cached) this.syncCache(this.computeDigest());
    return this.cached!;
  }

  /** 기존과 비교해 digest 내용이 실제로 달라졌을 때만 버전을 올리고 캐시를 갱신한다. */
  protected syncCache(digest: WorldDigest): boolean {
    const serializedDigest = JSON.stringify(digest);
    if (this.cached && this.cached.serializedDigest === serializedDigest) return false;
    this.version += 1;
    this.cached = {
      version: this.version,
      digest,
      serializedDigest,
      worldOpJson: `{"t":"world","w":${serializedDigest}}`,
      shape: shapeOf(digest),
    };
    return true;
  }

  /** 변경이 확인된 경우에만 연결된 뷰어를 깨운다. */
  protected commit(digest: WorldDigest): void {
    if (!this.syncCache(digest)) return;
    for (const viewer of this.viewers) viewer.touch(this);
  }

  attach(viewer: Viewer): void {
    this.viewers.add(viewer);
  }

  detach(viewer: Viewer): void {
    this.viewers.delete(viewer);
  }
}

class Local extends Source {
  private latestSnapshot: WorldSnapshot | undefined;
  private stale = false;

  constructor(name: string) {
    super({ id: "local", name, url: "/" });
  }

  protected override computeDigest(): WorldDigest {
    if (this.state !== "open" || !this.latestSnapshot) return buildDigest(this.target, this.state, [], []);
    return buildDigest(this.target, "open", this.latestSnapshot.workspaces, this.latestSnapshot.agents);
  }

  override snapshotDigest(): DigestCache {
    if (this.stale) {
      this.stale = false;
      this.syncCache(this.computeDigest());
    }
    return super.snapshotDigest();
  }

  update(snapshot: WorldSnapshot): void {
    this.state = "open";
    this.latestSnapshot = snapshot;
    // 보는 화면이 없으면 digest 계산과 직렬화를 미루고, 새 화면이 붙을 때 한 번만 만든다.
    if (this.viewers.size === 0) {
      this.stale = true;
      return;
    }
    this.stale = false;
    this.commit(buildDigest(this.target, "open", snapshot.workspaces, snapshot.agents));
  }
}

class Remote extends Source {
  private workspaces: Workspaces = [];
  private agents = new Map<string, Agent>();
  private order: string[] = [];
  private abort: AbortController | undefined;
  private linger: ReturnType<typeof setTimeout> | undefined;

  constructor(
    target: Target,
    private readonly key: string,
    private readonly gone: () => void,
  ) {
    super(target);
    void this.follow();
  }

  protected override computeDigest(): WorldDigest {
    const ordered: Agent[] = [];
    for (const id of this.order) {
      const a = this.agents.get(id);
      if (a) ordered.push(a);
    }
    return buildDigest(this.target, this.state, this.workspaces, ordered);
  }

  override attach(viewer: Viewer): void {
    clearTimeout(this.linger);
    this.linger = undefined;
    super.attach(viewer);
  }

  override detach(viewer: Viewer): void {
    super.detach(viewer);
    if (this.viewers.size > 0 || this.linger) return;
    this.linger = setTimeout(() => {
      if (this.viewers.size > 0) return;
      this.abort?.abort();
      this.abort = undefined;
      this.gone();
    }, LINGER_MS);
  }

  private set(state: WorldDigest["state"]): void {
    if (this.state === state) return;
    this.state = state;
    this.commit(this.computeDigest());
  }

  private async follow(): Promise<void> {
    const abort = (this.abort = new AbortController());
    while (!abort.signal.aborted) {
      try {
        const res = await fetch(`${this.target.id}/api/events`, { headers: { "x-agent-world-key": this.key, accept: "text/event-stream" }, signal: abort.signal });
        if (res.status === 401) {
          // 열쇠가 틀렸다. 같은 열쇠로 다시 두드리지 않는다 — 화면이 새 열쇠를 보내면 새로 따라간다.
          this.set("locked");
          return;
        }
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
        const decoder = new TextDecoder();
        let buffer = "";
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          buffer += decoder.decode(chunk, { stream: true });
          let end: number;
          while ((end = buffer.indexOf("\n\n")) >= 0) {
            const raw = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            let event = "message";
            let data = "";
            for (const line of raw.split("\n")) {
              if (line.startsWith("event:")) event = line.slice(6).trim();
              else if (line.startsWith("data:")) data += line.slice(5).trimStart();
            }
            if (data) this.frame(event, JSON.parse(data));
          }
        }
        throw new Error("closed");
      } catch {
        if (abort.signal.aborted) return;
        this.set("down");
        await Bun.sleep(RETRY_MS);
      }
    }
  }

  /** 월드가 보낸 것 하나: 전체 스냅샷이거나, 그 뒤의 패치(shared/types.ts 의 SnapshotPatch). */
  private frame(event: string, body: any): void {
    if (event === "patch") {
      for (const a of body.agents as Agent[]) this.agents.set(a.id, a);
      this.order = body.order as string[];
      const kept = new Set(this.order);
      for (const id of [...this.agents.keys()]) if (!kept.has(id)) this.agents.delete(id);
      if (body.workspaces) this.workspaces = body.workspaces as Workspaces;
    } else {
      const snapshot = body as WorldSnapshot;
      this.workspaces = snapshot.workspaces;
      this.agents = new Map(snapshot.agents.map((a) => [a.id, a]));
      this.order = snapshot.agents.map((a) => a.id);
    }
    this.state = "open";
    this.commit(this.computeDigest());
  }
}

/** 전체 보기 화면 하나(열려 있는 스트림 하나). */
class Viewer {
  private readonly sources = new Map<string, Source | Target>();
  private readonly sentVersion = new Map<string, number>();
  private readonly sentShape = new Map<string, string>();
  private readonly sentStatus = new Map<string, Map<string, DigestStatus>>();
  private readonly dirty = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  private lastSentAt = Date.now();

  constructor(
    private readonly controller: ReadableStreamDefaultController<Uint8Array>,
    sources: Array<Source | Target>,
    private readonly onClose: (viewer: Viewer) => void,
    private readonly keepaliveMs = DEFAULT_KEEPALIVE_MS,
  ) {
    for (const s of sources) {
      const id = s instanceof Source ? s.target.id : s.id;
      this.sources.set(id, s);
      this.dirty.add(id);
      if (s instanceof Source) s.attach(this);
    }
    this.flush();
  }

  touch(source: Source): void {
    this.dirty.add(source.target.id);
    this.timer ??= setTimeout(() => this.flush(), BEAT_MS);
  }

  private flush(): void {
    this.timer = undefined;
    if (this.closed) return;
    const opsJson: string[] = [];
    for (const id of this.dirty) {
      const s = this.sources.get(id)!;
      if (s instanceof Source) {
        const snap = s.snapshotDigest();
        if (this.sentVersion.get(id) === snap.version) continue;
        const d = snap.digest;
        const before = this.sentStatus.get(id);
        if (snap.shape !== this.sentShape.get(id)) {
          opsJson.push(snap.worldOpJson);
        } else {
          for (const a of d.agents) {
            if (before?.get(a.id) !== a.s) {
              const op: AllOp = { t: "s", w: id, a: a.id, s: a.s };
              opsJson.push(JSON.stringify(op));
            }
          }
        }
        this.sentVersion.set(id, snap.version);
        this.sentShape.set(id, snap.shape);
        this.sentStatus.set(id, new Map(d.agents.map((a) => [a.id, a.s])));
      } else {
        // 열쇠를 받지 못한 월드는 붙어 보지도 않는다 — 잠긴 것으로만 알린다.
        if (this.sentShape.has(id)) continue;
        const locked: WorldDigest = { ...s, state: "locked", lots: [], agents: [] };
        const op: AllOp = { t: "world", w: locked };
        opsJson.push(JSON.stringify(op));
        this.sentShape.set(id, "locked");
      }
    }
    this.dirty.clear();
    if (opsJson.length) this.sendBytes(encoder.encode(`data: [${opsJson.join(",")}]\n\n`));
  }

  sendBytes(bytes: Uint8Array, now = Date.now()): void {
    try {
      this.controller.enqueue(bytes);
      this.lastSentAt = now;
    } catch {
      this.close();
    }
  }

  maybeKeepalive(now: number): void {
    if (shouldSendKeepalive(this.lastSentAt, now, this.keepaliveMs)) this.sendBytes(KEEPALIVE, now);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    for (const s of this.sources.values()) if (s instanceof Source) s.detach(this);
    this.onClose(this);
  }
}

export interface Relay {
  /** 설정된 다른 월드들(이름과 주소). */
  targets: Target[];
  /** 제 월드의 새 스냅샷. */
  update(snapshot: WorldSnapshot): void;
  /** 지금 전체 보기를 열어 둔 화면 수 — 있으면 제 월드도 매초 따라간다. */
  watching(): number;
  /** 화면 하나의 스트림. keys 는 그 화면이 가진 월드별 열쇠(출처 → 열쇠). */
  stream(keys: Record<string, string>, signal: AbortSignal, keepaliveMs?: number): Response;
}

/** 중계를 겸하도록 설정돼 있으면 그 중계, 아니면 undefined. */
export function createRelay(spec: string | undefined = process.env.AGENT_WORLD_WORLDS): Relay | undefined {
  const targets = parseWorlds(spec);
  if (!targets.length) return undefined;
  const local = new Local(process.env.AGENT_WORLD_NAME?.trim() || hostname());
  const viewers = new Set<Viewer>();
  /** 다른 월드를 따라가는 것들. 같은 월드를 같은 열쇠로 보는 화면들은 하나를 나눠 쓴다. */
  const remotes = new Map<string, Remote>();
  setInterval(() => {
    if (viewers.size === 0) return;
    const now = Date.now();
    for (const viewer of viewers) viewer.maybeKeepalive(now);
  }, HEARTBEAT_CHECK_MS).unref();
  return {
    targets,
    update: (snapshot) => local.update(snapshot),
    watching: () => viewers.size,
    stream(keys, signal, keepaliveMs = DEFAULT_KEEPALIVE_MS) {
      let viewer: Viewer | undefined;
      const onAbort = () => {
        signal.removeEventListener("abort", onAbort);
        viewer?.close();
      };
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          if (signal.aborted) {
            try {
              controller.close();
            } catch {
              // 이미 닫힌 스트림.
            }
            return;
          }
          const sources: Array<Source | Target> = [local];
          for (const target of targets) {
            const key = keys[target.id];
            if (typeof key !== "string" || !/^[0-9a-f]{32,128}$/.test(key)) {
              sources.push(target);
              continue;
            }
            const id = `${target.id}\n${key}`;
            let remote = remotes.get(id);
            if (!remote) remotes.set(id, (remote = new Remote(target, key, () => remotes.delete(id))));
            sources.push(remote);
          }
          signal.addEventListener("abort", onAbort, { once: true });
          viewer = new Viewer(
            controller,
            sources,
            (v) => {
              viewers.delete(v);
              signal.removeEventListener("abort", onAbort);
            },
            keepaliveMs,
          );
          if (!viewer.isClosed) viewers.add(viewer);
        },
        cancel() {
          signal.removeEventListener("abort", onAbort);
          viewer?.close();
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" } });
    },
  };
}
