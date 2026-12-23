import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// 서비스 워커(web/app/sw.js)의 알림 답장: 길이 막혔을 때 같은 표로 다시 보내는지를 본다.
type Note = { title: string; body: string; timestamp?: number; actions?: Array<{ action: string; title: string }>; data: Record<string, unknown> };
type Sent = { path: string; body: Record<string, unknown> };

const REPLY = { ticket: "t1", lang: "ko", sending: "보내는 중", sent: "보냈습니다", failed: "못 보냈습니다", unsure: "확인하지 못했습니다", unreachable: "답이 없습니다.", again: "다시 보내기", open: "열어 주세요." };

/** 서비스 워커를 흉내 낸 환경에서 띄운다. answers 는 요청마다 줄 답 — Error 면 닿지 못한 것이고, 다 쓰면 마지막 것을 되풀이한다. */
function boot(answers: Array<Error | Response>) {
  const listeners: Record<string, (e: unknown) => void> = {};
  const shown: Note[] = [];
  const sent: Sent[] = [];
  const waits: number[] = [];
  const self = {
    addEventListener: (type: string, fn: (e: unknown) => void) => void (listeners[type] = fn),
    navigator: { userAgent: "Mozilla/5.0 (Linux; Android 16) Chrome/149.0 Mobile" },
    registration: {
      showNotification: async (title: string, o: Omit<Note, "title">) => void shown.push({ title, ...o }),
      pushManager: { getSubscription: async () => null },
    },
  };
  const fetch = async (path: string, o: { body: string }): Promise<Response> => {
    sent.push({ path, body: JSON.parse(o.body) });
    const a = answers[Math.min(sent.length, answers.length) - 1]!;
    if (a instanceof Error) throw a;
    return a.clone();
  };
  const setTimeout = (fn: () => void, ms: number): void => {
    waits.push(ms / 1000);
    queueMicrotask(fn);
  };
  const indexedDB = {
    open: () => {
      const got = { result: "key", onsuccess: () => {} };
      const db = { transaction: () => ({ objectStore: () => ({ get: () => (queueMicrotask(() => got.onsuccess()), got) }) }), close: () => {} };
      const open = { result: db, onsuccess: () => {} };
      queueMicrotask(() => open.onsuccess());
      return open;
    },
  };
  new Function("self", "fetch", "setTimeout", "indexedDB", readFileSync(new URL("./app/sw.js", import.meta.url), "utf8"))(self, fetch, setTimeout, indexedDB);
  const click = async (action: string, data: unknown, reply?: string): Promise<void> => {
    let done: Promise<unknown> | undefined;
    listeners.notificationclick!({ action, reply, notification: { data, title: "주민", body: "", close: () => {} }, waitUntil: (p: Promise<unknown>) => void (done = p) });
    await done;
  };
  const push = async (payload: unknown): Promise<void> => {
    let done: Promise<unknown> | undefined;
    listeners.push!({ data: { json: () => payload }, waitUntil: (p: Promise<unknown>) => void (done = p) });
    await done;
  };
  return { shown, sent, waits, click, push };
}

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status });
const down = new TypeError("Failed to fetch");

describe("늦게 닿은 푸시", () => {
  test("알림에는 보낸 때를 적고, 답할 때 언제 보낸 알림이고 얼마나 늦었는지를 함께 보낸다", async () => {
    const sw = boot([json({ ok: true })]);
    const at = Date.now() - 300_000;
    await sw.push({ id: "p1", title: "완료 · 주민", body: "다 했습니다", reply: REPLY, at });
    const note = sw.shown[0]!;
    expect([note.title, note.timestamp, note.actions?.map((a) => a.action)]).toEqual(["완료 · 주민", at, ["reply"]]);
    await sw.click("reply", structuredClone(note.data), "응");
    const { sentAt, lateMs } = sw.sent[0]!.body;
    expect(sentAt).toBe(at);
    expect(lateMs).toBeGreaterThanOrEqual(300_000);
    expect(lateMs).toBeLessThan(310_000);
  });
});

describe("알림의 답장을 다시 보내기", () => {
  test("닿지 못하면 같은 표로 다시 보내고, 닿으면 멈춘다", async () => {
    const sw = boot([down, new Response("bad gateway", { status: 502 }), json({ ok: true })]);
    await sw.click("reply", { id: "p1", reply: REPLY }, "응");
    expect(sw.sent.map((s) => [s.path, s.body.text, s.body.ticket, s.body.tries])).toEqual([1, 2, 3].map((n) => ["/api/reply", "응", "t1", n]));
    expect(new Set(sw.sent.map((s) => s.body.once)).size).toBe(1);
    expect(sw.waits).toEqual([3, 7]);
    expect(sw.shown.map((n) => n.title)).toEqual(["보내는 중", "보내는 중", "보냈습니다"]);
    expect(sw.shown.at(-1)!.actions).toBeUndefined();
  });

  test("끝내 못 닿으면 단추를 달고, 그 단추도 같은 표로 보낸다", async () => {
    const sw = boot([down, down, down, down, down, json({ ok: true })]);
    await sw.click("reply", { id: "p1", reply: REPLY }, "응");
    const last = sw.shown.at(-1)!;
    expect([last.title, last.body, last.actions]).toEqual(["확인하지 못했습니다", "답이 없습니다.\n응", [{ action: "again", title: "다시 보내기" }]]);
    expect(sw.sent.length).toBe(5);
    // 알림의 data 는 브라우저가 복사해 보관한다.
    await sw.click("again", structuredClone(last.data));
    expect(sw.sent.length).toBe(6);
    expect(sw.sent[5]!.body.once).toBe(sw.sent[0]!.body.once);
    expect(sw.shown.at(-1)!.title).toBe("보냈습니다");
  });

  test("서버가 거절한 것은 다시 보내지 않는다", async () => {
    const sw = boot([json({ error: "그사이 새 일을 시작했습니다." }, 409)]);
    await sw.click("reply", { id: "p1", reply: REPLY }, "응");
    expect(sw.sent.length).toBe(1);
    expect(sw.shown.at(-1)).toMatchObject({ title: "못 보냈습니다", body: "그사이 새 일을 시작했습니다.\n응" });
  });
});
