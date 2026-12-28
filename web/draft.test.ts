import { describe, expect, test } from "bun:test";
import {
  ASK_DRAFTS_KEY,
  AskDraftStore,
  COMPOSE_DRAFTS_KEY,
  ComposeDraftStore,
  type DraftStorage,
  PLAN_DRAFTS_KEY,
  PROJECT_DRAFTS_KEY,
  PlanDraftStore,
  ProjectDraftStore,
  type StoredAskDraft,
  type StoredPlanDraft,
  type StoredProjectDraft,
  projectDraftKey,
  remainingAfterSubmit,
  splitProjectDraftKey,
} from "./draft.ts";

class MemoryStorage implements DraftStorage {
  readonly data = new Map<string, string>();
  failGet = false;
  failSet = false;
  maxBytes = Infinity;

  getItem(key: string): string | null {
    if (this.failGet) throw new Error("storage blocked");
    return this.data.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    if (this.failSet) throw new Error("storage blocked");
    if (value.length > this.maxBytes) throw new Error("QuotaExceededError");
    this.data.set(key, value);
  }

  removeItem(key: string): void {
    if (this.failSet) throw new Error("storage blocked");
    this.data.delete(key);
  }
}

describe("ComposeDraftStore", () => {
  test("세션(paneId)별로 초안을 저장·복원하고 새 인스턴스(새로고침)에서도 유지된다", () => {
    const storage = new MemoryStorage();
    let now = 1_000_000;
    const store1 = new ComposeDraftStore({ storage, now: () => now });

    store1.set("pane-a", "첫 번째 세션 초안");
    store1.set("pane-b", "두 번째 세션 초안\n둘째 줄");

    expect(store1.get("pane-a")).toBe("첫 번째 세션 초안");
    expect(store1.get("pane-b")).toBe("두 번째 세션 초안\n둘째 줄");
    expect(store1.get("pane-c")).toBeNull();

    // 새로고침을 흉내 내어 같은 storage 로 새 인스턴스를 만든다.
    const store2 = new ComposeDraftStore({ storage, now: () => now + 5_000 });
    expect(store2.get("pane-a")).toBe("첫 번째 세션 초안");
    expect(store2.get("pane-b")).toBe("두 번째 세션 초안\n둘째 줄");
  });

  test("빈 문자열·공백뿐인 입력이나 delete 호출 시 초안을 제거하고 저장소가 비면 키도 삭제한다", () => {
    const storage = new MemoryStorage();
    const store = new ComposeDraftStore({ storage, now: () => 1_000 });

    store.set("pane-a", "작성 중");
    expect(storage.data.has(COMPOSE_DRAFTS_KEY)).toBe(true);

    // 공백만 남기면 초안 삭제
    store.set("pane-a", "   \n\t  ");
    expect(store.get("pane-a")).toBeNull();
    expect(storage.data.has(COMPOSE_DRAFTS_KEY)).toBe(false);

    // 전송 후 남은 부분만 갱신했다가 완전히 비우기
    store.set("pane-b", "보낸 글 이어서 친 글");
    store.set("pane-b", " 이어서 친 글");
    expect(store.get("pane-b")).toBe(" 이어서 친 글");
    store.set("pane-b", "");
    expect(store.get("pane-b")).toBeNull();
    expect(storage.data.has(COMPOSE_DRAFTS_KEY)).toBe(false);
  });

  test("TTL 이 지난 항목은 읽기·쓰기 시 자동 정리된다", () => {
    const storage = new MemoryStorage();
    let now = 10_000;
    const ttlMs = 60_000;
    const store = new ComposeDraftStore({ storage, ttlMs, now: () => now });

    store.set("pane-old", "오래된 초안");
    now += 30_000;
    store.set("pane-new", "최근 초안");

    // pane-old 만 만료된 시점
    now += 30_000;
    expect(store.get("pane-old")).toBeNull();
    expect(store.get("pane-new")).toBe("최근 초안");

    const persisted = JSON.parse(storage.data.get(COMPOSE_DRAFTS_KEY) ?? "{}") as Record<string, unknown>;
    expect(Object.keys(persisted)).toEqual(["pane-new"]);

    // pane-new 도 만료되면 키 자체를 정리한다.
    now += 30_000;
    expect(store.get("pane-new")).toBeNull();
    expect(storage.data.has(COMPOSE_DRAFTS_KEY)).toBe(false);
  });

  test("최대 항목 수와 총 글자 수 상한을 넘으면 오래된 초안부터 정리한다", () => {
    const storage = new MemoryStorage();
    let now = 1_000;
    const store = new ComposeDraftStore({
      storage,
      maxEntries: 3,
      maxChars: 20,
      now: () => now,
    });

    store.set("p1", "123456");
    now += 10;
    store.set("p2", "abcdef");
    now += 10;
    store.set("p3", "ghijkl");
    now += 10;
    // 개수 상한(3) 초과 → 가장 오래된 p1 탈락
    store.set("p4", "mnopqr");
    expect(store.get("p1")).toBeNull();
    expect(store.get("p2")).toBe("abcdef");
    expect(store.get("p3")).toBe("ghijkl");
    expect(store.get("p4")).toBe("mnopqr");

    // 글자 수 상한(20) 초과 → p5(12자) + p4(6자) = 18자만 남고 p2·p3 탈락
    now += 10;
    store.set("p5", "012345678901");
    expect(store.get("p5")).toBe("012345678901");
    expect(store.get("p4")).toBe("mnopqr");
    expect(store.get("p3")).toBeNull();
    expect(store.get("p2")).toBeNull();
  });

  test("localStorage 에 접근할 수 없을 때 메모리 폴백으로 동작하고 TTL 도 적용된다", () => {
    const blocked = new MemoryStorage();
    blocked.failGet = true;
    blocked.failSet = true;
    let now = 5_000;
    const store = new ComposeDraftStore({ storage: blocked, ttlMs: 1_000, now: () => now });

    store.set("pane-x", "메모리 폴백 초안");
    expect(store.get("pane-x")).toBe("메모리 폴백 초안");

    now += 1_000;
    expect(store.get("pane-x")).toBeNull();
  });

  test("손상된 JSON 이 저장돼 있어도 예외 없이 복구하고 용량 초과 시 오래된 항목을 덜어 낸다", () => {
    const storage = new MemoryStorage();
    storage.data.set(COMPOSE_DRAFTS_KEY, "{broken json");
    let now = 1_000;
    const store = new ComposeDraftStore({ storage, now: () => now });

    expect(store.get("pane-a")).toBeNull();
    expect(storage.data.has(COMPOSE_DRAFTS_KEY)).toBe(false);

    // 용량 제한이 빡빡할 때 오래된 항목부터 덜어 내어 최신 초안을 유지한다.
    storage.maxBytes = 90;
    store.set("pane-1", "first draft text");
    now += 100;
    store.set("pane-2", "second draft text");
    expect(store.get("pane-2")).toBe("second draft text");
    expect(store.get("pane-1")).toBeNull();
  });

  test("전송 성공 시 보낸 글만 덜어 내고 남은 글이 없으면 삭제, 부분만 남으면 갱신한다", () => {
    const storage = new MemoryStorage();
    const store = new ComposeDraftStore({ storage, now: () => 1_000 });

    expect(remainingAfterSubmit("보낸 글", "보낸 글")).toBe("");
    expect(remainingAfterSubmit("보낸 글 이어서 친 글", "보낸 글")).toBe(" 이어서 친 글");
    expect(remainingAfterSubmit("완전히 다른 글", "보낸 글")).toBe("완전히 다른 글");

    // 전송 중 다른 세션으로 옮겼다가 전송이 성공한 경우: 보낸 글과 같으면 초안 제거
    store.set("pane-a", "보낸 글");
    store.consumeSent("pane-a", "보낸 글");
    expect(store.get("pane-a")).toBeNull();
    expect(storage.data.has(COMPOSE_DRAFTS_KEY)).toBe(false);

    // 전송 중 이어서 친 글이 남아 있던 경우: 남은 글만 초안으로 유지
    store.set("pane-b", "보낸 글\n다음 지시");
    store.consumeSent("pane-b", "보낸 글");
    expect(store.get("pane-b")).toBe("\n다음 지시");

    // 보낸 뒤 공백만 남은 경우: 초안 제거
    store.set("pane-c", "보낸 글   ");
    store.consumeSent("pane-c", "보낸 글");
    expect(store.get("pane-c")).toBeNull();
  });

  test("동일한 storage 문자열에서는 JSON.parse 를 재사용하고 외부 수정·삭제 시 즉시 무효화한다", () => {
    const storage = new MemoryStorage();
    let now = 10_000;
    const store = new ComposeDraftStore({ storage, now: () => now });
    store.set("pane-a", "초안 1");

    const origParse = JSON.parse;
    let parseCount = 0;
    JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
      parseCount += 1;
      return origParse(...args);
    }) as typeof JSON.parse;
    try {
      // 동일 raw 문자열 반복 조회 시 JSON.parse 를 호출하지 않는다.
      expect(store.get("pane-a")).toBe("초안 1");
      expect(store.get("pane-a")).toBe("초안 1");
      expect(parseCount).toBe(0);

      // 다른 탭이나 테스트가 storage 를 직접 수정하면 즉시 재파싱해 반영한다.
      storage.data.set(COMPOSE_DRAFTS_KEY, JSON.stringify({ "pane-a": { text: "외부 수정", at: now } }));
      expect(store.get("pane-a")).toBe("외부 수정");
      expect(parseCount).toBe(1);

      // 외부에서 키가 삭제되면 null 을 반환한다.
      storage.data.delete(COMPOSE_DRAFTS_KEY);
      expect(store.get("pane-a")).toBeNull();
    } finally {
      JSON.parse = origParse;
    }
  });
});

describe("AskDraftStore", () => {
  test("질문 카드 초안을 저장·복원하고 새 인스턴스(새로고침)에서도 유지하며 빈 항목은 제거한다", () => {
    const storage = new MemoryStorage();
    let now = 10_000;
    const store1 = new AskDraftStore({ storage, now: () => now });

    const map = new Map<string, StoredAskDraft>([
      ["p1:100", { picks: [["옵션 A"]], text: [""], at: now }],
      ["p2:200", { picks: [[]], text: ["직접 입력"], at: now + 100 }],
      ["p3:300", { picks: [[]], text: ["   "], at: now + 200 }],
    ]);
    store1.saveAll(map);

    const raw = JSON.parse(storage.data.get(ASK_DRAFTS_KEY)!) as Record<string, Record<string, unknown>>;
    expect(Object.keys(raw).sort()).toEqual(["p1:100", "p2:200"]);
    expect("sending" in raw["p1:100"]!).toBe(false);

    const store2 = new AskDraftStore({ storage, now: () => now + 1_000 });
    const loaded = store2.loadAll();
    expect(loaded.get("p1:100")).toEqual({ picks: [["옵션 A"]], text: [""], at: now });
    expect(loaded.get("p2:200")).toEqual({ picks: [[]], text: ["직접 입력"], at: now + 100 });
    expect(loaded.has("p3:300")).toBe(false);

    // 모두 비우면 키 자체를 제거한다.
    store2.saveAll(new Map());
    expect(storage.data.has(ASK_DRAFTS_KEY)).toBe(false);
  });

  test("TTL 만료, 최대 건수(20건), 손상 JSON, QuotaExceededError, 메모리 폴백을 안전하게 처리한다", () => {
    const storage = new MemoryStorage();
    let now = 1_000;
    const store = new AskDraftStore({ storage, ttlMs: 60_000, maxEntries: 3, now: () => now });

    // 손상 JSON 복구
    storage.data.set(ASK_DRAFTS_KEY, "{not-json");
    expect(store.loadAll().size).toBe(0);
    expect(storage.data.has(ASK_DRAFTS_KEY)).toBe(false);

    // 잘못된 항목과 유효 항목 혼합 시 잘못된 항목만 정리
    storage.data.set(
      ASK_DRAFTS_KEY,
      JSON.stringify({
        bad1: { picks: "oops", text: ["a"], at: now },
        bad2: { picks: [["A"]], text: ["a", "b"], at: now },
        expired: { picks: [["A"]], text: [""], at: now - 70_000 },
        ok: { picks: [["A"]], text: [""], at: now },
      }),
    );
    const cleaned = store.loadAll();
    expect([...cleaned.keys()]).toEqual(["ok"]);

    // 개수 상한(3) 초과 시 최신 3건만 유지
    const many = new Map<string, StoredAskDraft>();
    for (let i = 1; i <= 5; i += 1) {
      many.set(`p${i}:${i}`, { picks: [[`선${i}`]], text: [""], at: now + i * 10 });
    }
    store.saveAll(many);
    expect([...store.loadAll().keys()].sort()).toEqual(["p3:3", "p4:4", "p5:5"]);

    // QuotaExceededError 시 오래된 항목부터 덜어 내며 저장한다.
    storage.maxBytes = 110;
    store.saveAll(
      new Map<string, StoredAskDraft>([
        ["old:1", { picks: [["옛날"]], text: ["긴 문자열".repeat(5)], at: now }],
        ["new:2", { picks: [["최신"]], text: [""], at: now + 500 }],
      ]),
    );
    const afterQuota = store.loadAll();
    expect(afterQuota.has("new:2")).toBe(true);
    expect(afterQuota.has("old:1")).toBe(false);

    // localStorage 접근 불가 시 메모리 폴백 동작
    const blocked = new MemoryStorage();
    blocked.failGet = true;
    blocked.failSet = true;
    const fb = new AskDraftStore({ storage: blocked, ttlMs: 1_000, now: () => now });
    fb.saveAll(new Map([["p1:1", { picks: [["A"]], text: [""], at: now }]]));
    expect(fb.loadAll().get("p1:1")?.picks).toEqual([["A"]]);
    now += 1_000;
    expect(fb.loadAll().size).toBe(0);
  });
});

describe("PlanDraftStore", () => {
  test("플랜·문서·응답 초안과 줄 댓글을 허용 필드만 저장·복원하고 빈 항목은 삭제한다", () => {
    const storage = new MemoryStorage();
    const now = 50_000;
    const store1 = new PlanDraftStore({ storage, now: () => now });

    store1.saveAll(
      new Map<string, StoredPlanDraft>([
        [
          "a1:plan",
          {
            agentId: "a1",
            kind: "plan",
            stamp: 42,
            note: "수정 요청",
            notes: [{ from: 2, to: 4, body: "이 부분 보강" }],
            at: now,
          },
        ],
        [
          "a1:reply",
          {
            agentId: "a1",
            kind: "reply",
            stamp: "120:abc:def",
            note: "",
            notes: [{ from: 1, to: 1, body: "줄 댓글만 있음" }],
            at: now + 10,
          },
        ],
        [
          "a2:doc",
          {
            agentId: "a2",
            kind: "doc",
            stamp: 99,
            note: "   \n ",
            notes: [],
            at: now + 20,
          },
        ],
      ]),
    );

    const persisted = JSON.parse(storage.data.get(PLAN_DRAFTS_KEY)!) as Record<string, Record<string, unknown>>;
    expect(Object.keys(persisted).sort()).toEqual(["a1:plan", "a1:reply"]);
    expect(Object.keys(persisted["a1:plan"]!).sort()).toEqual(["agentId", "at", "kind", "note", "notes", "stamp"]);

    const store2 = new PlanDraftStore({ storage, now: () => now + 1_000 });
    const loaded = store2.loadAll();
    expect(loaded.get("a1:plan")).toEqual({
      agentId: "a1",
      kind: "plan",
      stamp: 42,
      note: "수정 요청",
      notes: [{ from: 2, to: 4, body: "이 부분 보강" }],
      at: now,
    });
    expect(loaded.get("a1:reply")?.notes).toEqual([{ from: 1, to: 1, body: "줄 댓글만 있음" }]);
    expect(loaded.has("a2:doc")).toBe(false);
  });

  test("TTL 만료, 최대 건수, 총 글자 수 상한, 손상 데이터, 메모리 폴백을 안전하게 처리한다", () => {
    const storage = new MemoryStorage();
    let now = 10_000;
    const store = new PlanDraftStore({
      storage,
      ttlMs: 60_000,
      maxEntries: 3,
      maxChars: 30,
      now: () => now,
    });

    // 손상된 데이터와 만료 항목 정리
    storage.data.set(
      PLAN_DRAFTS_KEY,
      JSON.stringify({
        badKind: { agentId: "a1", kind: "unknown", note: "x", notes: [], at: now },
        badLine: { agentId: "a1", kind: "plan", note: "", notes: [{ from: 5, to: 2, body: "역전" }], at: now },
        expired: { agentId: "a1", kind: "plan", note: "만료", notes: [], at: now - 70_000 },
        valid: { agentId: "a1", kind: "doc", stamp: 1, note: "유효", notes: [], at: now },
      }),
    );
    expect([...store.loadAll().keys()]).toEqual(["valid"]);

    // 글자 수 상한(30) 초과 시 오래된 초안부터 제거
    store.saveAll(
      new Map<string, StoredPlanDraft>([
        ["k1", { agentId: "a1", kind: "plan", note: "123456789012345", notes: [], at: now + 1 }],
        ["k2", { agentId: "a2", kind: "plan", note: "abcdefghij", notes: [{ from: 1, to: 1, body: "12345" }], at: now + 2 }],
        ["k3", { agentId: "a3", kind: "plan", note: "가나다라마바사아자차", notes: [{ from: 1, to: 1, body: "12345" }], at: now + 3 }],
      ]),
    );
    const trimmed = store.loadAll();
    expect(trimmed.has("k3")).toBe(true);
    expect(trimmed.has("k2")).toBe(true);
    expect(trimmed.has("k1")).toBe(false);

    // localStorage 접근 불가 시 메모리 폴백 동작
    const blocked = new MemoryStorage();
    blocked.failGet = true;
    blocked.failSet = true;
    const fb = new PlanDraftStore({ storage: blocked, ttlMs: 1_000, now: () => now });
    fb.saveAll(new Map([["a1:reply", { agentId: "a1", kind: "reply", note: "폴백", notes: [], at: now }]]));
    expect(fb.loadAll().get("a1:reply")?.note).toBe("폴백");
    now += 1_000;
    expect(fb.loadAll().size).toBe(0);
  });
});

describe("ProjectDraftStore", () => {
  const one = (key: string, draft: StoredProjectDraft | undefined) => new Map([[key, draft]]);

  test("바뀐 초안만 얹어 저장하고 다른 탭이 적은 초안을 지키며, 뜻이 없는 초안은 남기지 않는다", () => {
    const storage = new MemoryStorage();
    const now = 1_000;
    const a = new ProjectDraftStore({ storage, now: () => now });
    const b = new ProjectDraftStore({ storage, now: () => now });
    const compose = projectDraftKey("p-1", "compose");
    const memory = projectDraftKey("p-1", "memory");
    expect(splitProjectDraftKey(memory)).toEqual({ projectId: "p-1", kind: "memory" });
    expect(splitProjectDraftKey("p-1:other")).toBeNull();

    a.update(one(compose, { text: "지시", at: now }));
    b.update(one(memory, { text: "", base: "원래 글", at: now }));
    a.update(one(projectDraftKey("p-2", "instructions"), { text: "같음", base: "같음", at: now }));
    a.update(one(projectDraftKey("p-2", "compose"), { text: "  \n", at: now }));
    // 문서를 통째로 비운 초안은 남고, 기준 본문과 같은 문서와 빈 지시는 남지 않는다.
    expect(Object.fromEntries(new ProjectDraftStore({ storage, now: () => now }).loadAll())).toEqual({
      [compose]: { text: "지시", at: now },
      [memory]: { text: "", base: "원래 글", at: now },
    });

    b.update(new Map([[compose, undefined], [memory, undefined]]));
    expect(storage.data.has(PROJECT_DRAFTS_KEY)).toBe(false);
  });

  test("띄우기 폼은 첫 지시·브랜치·기준·역할 가운데 하나라도 적었을 때만 고른 것과 함께 남긴다", () => {
    const storage = new MemoryStorage();
    const now = 1_000;
    const store = new ProjectDraftStore({ storage, now: () => now });
    const coord = projectDraftKey("p-1", "spawn-coord");
    const worker = projectDraftKey("p-1", "spawn-worker");
    expect(splitProjectDraftKey(coord)).toEqual({ projectId: "p-1", kind: "spawn-coord" });
    expect(splitProjectDraftKey(worker)).toEqual({ projectId: "p-1", kind: "spawn-worker" });

    const picked = { repoPath: "/tmp/app", kind: "codex", model: "gpt-x", effort: "high" };
    const all = { ...picked, worktree: false, branch: "feat/x", base: "main", role: "API" };
    store.update(new Map([[coord, { text: "이끌어 줘", spawn: picked, at: now }], [worker, { text: "", spawn: all, at: now }]]));
    expect(Object.fromEntries(new ProjectDraftStore({ storage, now: () => now }).loadAll())).toEqual({
      [coord]: { text: "이끌어 줘", spawn: picked, at: now },
      [worker]: { text: "", spawn: all, at: now },
    });
    for (const field of ["branch", "base", "role"] as const) {
      store.update(one(worker, { text: "", spawn: { [field]: "값" }, at: now }));
      expect(store.loadAll().get(worker)?.spawn).toEqual({ [field]: "값" });
    }

    // 고르기만 했거나 빈칸뿐이면 지운다.
    store.update(new Map([[coord, { text: " \n", spawn: picked, at: now }], [worker, { text: "", spawn: { ...picked, worktree: true, role: "  " }, at: now }]]));
    expect(storage.data.has(PROJECT_DRAFTS_KEY)).toBe(false);
  });

  test("띄우기 초안이 생기기 전에 저장한 글은 그대로 읽고 다시 쓰지 않으며, 띄우기 칸의 모양이 틀린 값만 버린다", () => {
    const storage = new MemoryStorage();
    const now = 1_000;
    const old = JSON.stringify({ "p-1:compose": { text: "지시", at: 3 }, "p-1:instructions": { text: "새 글", base: "옛 글", at: 2 }, "p-1:memory": { text: "", base: "수첩", at: 1 } });
    storage.data.set(PROJECT_DRAFTS_KEY, old);
    const store = new ProjectDraftStore({ storage, now: () => now });
    expect(Object.fromEntries(store.loadAll())).toEqual(JSON.parse(old));
    expect(storage.data.get(PROJECT_DRAFTS_KEY)).toBe(old);

    storage.data.set(PROJECT_DRAFTS_KEY, JSON.stringify({ "p-1:spawn-worker": { text: "지시", spawn: { kind: 3, model: "m", worktree: "yes", role: null, extra: "x" }, at: 2 }, "p-2:spawn-coord": { text: "글만", at: 1 } }));
    expect(Object.fromEntries(store.loadAll())).toEqual({ "p-1:spawn-worker": { text: "지시", spawn: { model: "m" }, at: 2 }, "p-2:spawn-coord": { text: "글만", spawn: {}, at: 1 } });

    // 띄우기 칸에 적은 글자도 총량에 든다.
    const small = new ProjectDraftStore({ storage: new MemoryStorage(), maxChars: 10, now: () => now });
    small.update(one("p-1:compose", { text: "12345", at: 1 }));
    small.update(one("p-1:spawn-worker", { text: "123", spawn: { branch: "1234" }, at: 2 }));
    expect([...small.loadAll().keys()]).toEqual(["p-1:spawn-worker"]);
  });

  test("TTL·개수·글자 수 상한, 손상 데이터, QuotaExceededError, 메모리 폴백을 안전하게 처리한다", () => {
    const storage = new MemoryStorage();
    let now = 100_000;
    const store = new ProjectDraftStore({ storage, ttlMs: 60_000, maxEntries: 3, maxChars: 30, now: () => now });

    storage.data.set(PROJECT_DRAFTS_KEY, "{not-json");
    expect(store.loadAll().size).toBe(0);
    expect(storage.data.has(PROJECT_DRAFTS_KEY)).toBe(false);

    storage.data.set(
      PROJECT_DRAFTS_KEY,
      JSON.stringify({
        "a:compose": { text: "만료", at: now - 60_000 },
        "b:memory": { text: "기준 없음", at: now },
        "c:unknown": { text: "모르는 칸", at: now },
        "d:compose": { text: "유효", at: now },
      }),
    );
    expect([...store.loadAll().keys()]).toEqual(["d:compose"]);
    expect(Object.keys(JSON.parse(storage.data.get(PROJECT_DRAFTS_KEY)!))).toEqual(["d:compose"]);

    for (let i = 1; i <= 4; i += 1) store.update(one(`p${i}:compose`, { text: `글${i}`, at: now + i }));
    expect([...store.loadAll().keys()]).toEqual(["p4:compose", "p3:compose", "p2:compose"]);
    // 기준 본문도 글자 수에 든다(26 + 2 + 2 = 30 까지만 들어간다).
    store.update(one("p5:memory", { text: "x".repeat(12), base: "y".repeat(14), at: now + 5 }));
    expect([...store.loadAll().keys()]).toEqual(["p5:memory", "p4:compose", "p3:compose"]);

    storage.maxBytes = 90;
    store.update(one("p6:compose", { text: "최신", at: now + 6 }));
    expect([...store.loadAll().keys()]).toEqual(["p6:compose"]);

    const blocked = new MemoryStorage();
    blocked.failGet = true;
    blocked.failSet = true;
    const fb = new ProjectDraftStore({ storage: blocked, ttlMs: 1_000, now: () => now });
    fb.update(one("p1:compose", { text: "폴백", at: now }));
    expect(fb.loadAll().get("p1:compose")?.text).toBe("폴백");
    now += 1_000;
    expect(fb.loadAll().size).toBe(0);
  });
});
