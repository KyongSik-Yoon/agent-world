import { describe, expect, test } from "bun:test";
import { COMPOSE_DRAFTS_KEY, ComposeDraftStore, type DraftStorage, remainingAfterSubmit } from "./draft.ts";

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
