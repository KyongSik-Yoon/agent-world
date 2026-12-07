import { describe, expect, test } from "bun:test";

import type { AllOp, WorldSnapshot } from "../shared/types.ts";
import { createRelay } from "./all.ts";

function makeSnapshot(overrides: Partial<WorldSnapshot> = {}): WorldSnapshot {
  return {
    at: Date.now(),
    herdr: true,
    control: true,
    workspaces: [
      { id: "ws-1", label: "main", number: 1, focused: true, managed: true },
    ],
    tabs: [],
    panes: [],
    agents: [
      {
        id: "ag-1",
        vendor: "claude",
        workspaceId: "ws-1",
        workspaceLabel: "main",
        workspaceNumber: 1,
        title: "작업 1",
        status: "working",
        statusSource: "herdr",
        focused: true,
        cwd: "/tmp",
        hasLog: true,
        recent: [],
        statusSince: 1000,
        subagents: 0,
      },
    ],
    usage: [],
    ...overrides,
  };
}

class EventQueue {
  private readonly items: AllOp[][] = [];
  private readonly waiters: Array<(op: AllOp[] | null) => void> = [];
  private done = false;

  constructor(private readonly reader: ReadableStreamDefaultReader<Uint8Array>) {
    void this.pump();
  }

  private async pump(): Promise<void> {
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await this.reader.read();
        if (done) break;
        if (!value) continue;
        const text = decoder.decode(value);
        for (const block of text.split("\n\n")) {
          const line = block.split("\n").find((l) => l.startsWith("data: "));
          if (!line) continue;
          const ops = JSON.parse(line.slice(6)) as AllOp[];
          const waiter = this.waiters.shift();
          if (waiter) waiter(ops);
          else this.items.push(ops);
        }
      }
    } finally {
      this.done = true;
      while (this.waiters.length) this.waiters.shift()!(null);
    }
  }

  next(timeoutMs = 400): Promise<AllOp[] | null> {
    if (this.items.length > 0) return Promise.resolve(this.items.shift()!);
    if (this.done) return Promise.resolve(null);
    return new Promise((resolve) => {
      let settled = false;
      const waiter = (ops: AllOp[] | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ops);
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const idx = this.waiters.indexOf(waiter);
        if (idx >= 0) this.waiters.splice(idx, 1);
        resolve(null);
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  async close(): Promise<void> {
    await this.reader.cancel();
  }
}

describe("createRelay (server/all.ts)", () => {
  test("뷰어가 없을 때 update 된 최신 스냅샷이 새 뷰어 연결 시 즉시 open 상태로 전달된다", async () => {
    const relay = createRelay("원격=https://remote.example:4780")!;
    expect(relay).toBeDefined();
    expect(relay.watching()).toBe(0);

    relay.update(makeSnapshot());

    const ac = new AbortController();
    const res = relay.stream({}, ac.signal);
    expect(relay.watching()).toBe(1);
    const q = new EventQueue(res.body!.getReader());
    const first = await q.next();
    expect(first).not.toBeNull();
    expect(first).toHaveLength(2);
    expect(first![0]).toMatchObject({ t: "world", w: { id: "local", state: "open" } });
    expect(first![1]).toMatchObject({ t: "world", w: { id: "https://remote.example:4780", state: "locked" } });

    ac.abort();
    await q.close();
    expect(relay.watching()).toBe(0);
  });

  test("WorldDigest 가 달라지지 않은 스냅샷 갱신(제목·활동 변경)은 뷰어로 이벤트를 보내지 않는다", async () => {
    const relay = createRelay("원격=https://remote.example:4780")!;
    relay.update(makeSnapshot());

    const ac = new AbortController();
    const res = relay.stream({}, ac.signal);
    const q = new EventQueue(res.body!.getReader());
    // 초기 프레임 소비
    expect(await q.next()).not.toBeNull();

    // 제목·활동만 바뀐 스냅샷: digest 내용이 동일하므로 뷰어가 깨어나지 않아야 한다.
    const sameDigest = makeSnapshot();
    sameDigest.agents[0]!.title = "바뀐 제목";
    sameDigest.agents[0]!.activity = { kind: "tool", name: "Read", text: "파일 읽기", at: "2026-12-07T00:00:00Z" };
    relay.update(sameDigest);
    expect(await q.next(300)).toBeNull();

    // 상태만 바뀌면 s op 만 전달된다.
    const statusChanged = makeSnapshot();
    statusChanged.agents[0]!.status = "done";
    relay.update(statusChanged);
    const statusOps = await q.next(400);
    expect(statusOps).toEqual([{ t: "s", w: "local", a: "ag-1", s: "done" }]);

    // 에이전트 추가 등 배치가 바뀌면 world op 가 전달된다.
    const added = makeSnapshot();
    added.agents[0]!.status = "done";
    added.agents.push({
      ...added.agents[0]!,
      id: "ag-2",
      vendor: "codex",
      status: "idle",
    });
    relay.update(added);
    const worldOps = await q.next(400);
    expect(worldOps).toHaveLength(1);
    expect(worldOps![0]?.t).toBe("world");
    if (worldOps![0]?.t === "world") {
      expect(worldOps![0].w.agents.map((a) => a.id)).toEqual(["ag-1", "ag-2"]);
    }

    ac.abort();
    await q.close();
  });

  test("여러 뷰어가 같은 로컬 소스의 직렬화된 digest 를 동일하게 공유해 수신한다", async () => {
    const relay = createRelay("원격=https://remote.example:4780")!;
    relay.update(makeSnapshot());

    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const q1 = new EventQueue(relay.stream({}, ac1.signal).body!.getReader());
    const q2 = new EventQueue(relay.stream({}, ac2.signal).body!.getReader());
    expect(relay.watching()).toBe(2);

    const [init1, init2] = await Promise.all([q1.next(), q2.next()]);
    expect(init1).toEqual(init2);

    const next = makeSnapshot({
      workspaces: [
        { id: "ws-1", label: "main", number: 1, focused: true, managed: true },
        { id: "ws-2", label: "feat", number: 2, focused: false, managed: true },
      ],
    });
    relay.update(next);

    const [ev1, ev2] = await Promise.all([q1.next(400), q2.next(400)]);
    expect(ev1).toEqual(ev2);
    expect(ev1?.[0]?.t).toBe("world");

    ac1.abort();
    ac2.abort();
    await Promise.all([q1.close(), q2.close()]);
    expect(relay.watching()).toBe(0);
  });
});
