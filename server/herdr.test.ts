import { describe, expect, test } from "bun:test";

import { HerdrError, herdrFastCallForTest } from "./herdr.ts";

interface SocketHandlers {
  data?: (s: unknown, c: Buffer) => void;
  end?: (s: unknown) => void;
  close?: (s: unknown) => void;
  error?: (s: unknown, e: Error) => void;
}

describe("herdr fastOpen fd 소유권 및 이중 닫기 방지", () => {
  test("Bun.connect resolve 전에 data 로 조기 완료돼도 closeFd 이중 닫기 없이 terminate 를 1회만 호출한다", async () => {
    const closedFds: number[] = [];
    let terminateCalls = 0;
    const fakeSocket = {
      terminate() {
        terminateCalls += 1;
      },
    };
    let resolveConnect!: (s: { terminate(): void }) => void;
    let handlers!: SocketHandlers;

    const promise = herdrFastCallForTest<{ ok: boolean }>(
      "session.snapshot",
      {},
      1000,
      () => 42,
      {
        closeFd: (fd) => closedFds.push(fd),
        connect: (opts) => {
          handlers = (opts as { socket: SocketHandlers }).socket;
          return new Promise((resolve) => {
            resolveConnect = resolve;
          });
        },
      },
    );

    // Bun.connect Promise 가 resolve 되기 전에 data 콜백으로 응답이 먼저 도착한다.
    handlers.data!(fakeSocket, Buffer.from(`${JSON.stringify({ id: "t", result: { ok: true } })}\n`));
    const res = await promise;
    expect(res).toEqual({ ok: true });
    expect(closedFds).toEqual([]);
    expect(terminateCalls).toBe(1);

    // 뒤이어 close 콜백과 Bun.connect resolve 가 도착해도 closeFd 나 중복 terminate 가 불리지 않는다.
    handlers.close!(fakeSocket);
    resolveConnect(fakeSocket);
    await Promise.resolve();
    await Promise.resolve();
    expect(closedFds).toEqual([]);
    expect(terminateCalls).toBe(1);
  });

  test("Bun.connect resolve 전에 타임아웃되면 closeFd 를 호출하지 않고 resolve 시점에 terminate 를 1회 호출한다", async () => {
    const closedFds: number[] = [];
    let terminateCalls = 0;
    const fakeSocket = {
      terminate() {
        terminateCalls += 1;
      },
    };
    let resolveConnect!: (s: { terminate(): void }) => void;

    const promise = herdrFastCallForTest(
      "session.snapshot",
      {},
      20,
      () => 77,
      {
        closeFd: (fd) => closedFds.push(fd),
        connect: () =>
          new Promise((resolve) => {
            resolveConnect = resolve;
          }),
      },
    );

    await expect(promise).rejects.toBeInstanceOf(HerdrError);
    // Bun.connect 호출 이후이므로 hangUp 에서 closeFd 를 직접 부르지 않는다.
    expect(closedFds).toEqual([]);
    expect(terminateCalls).toBe(0);

    // 뒤늦게 Bun.connect 가 resolve 되면 이미 settled 상태이므로 즉시 terminate 를 1회 호출한다.
    resolveConnect(fakeSocket);
    await Promise.resolve();
    await Promise.resolve();
    expect(closedFds).toEqual([]);
    expect(terminateCalls).toBe(1);
  });

  test("Bun.connect 가 reject 되거나 동기 예외를 던진 경우에만 closeFd 를 정확히 1회 호출한다", async () => {
    const rejectedClosed: number[] = [];
    await expect(
      herdrFastCallForTest(
        "session.snapshot",
        {},
        1000,
        () => 91,
        {
          closeFd: (fd) => rejectedClosed.push(fd),
          connect: () => Promise.reject(new Error("adopt failed")),
        },
      ),
    ).rejects.toBeInstanceOf(HerdrError);
    expect(rejectedClosed).toEqual([91]);

    const thrownClosed: number[] = [];
    await expect(
      herdrFastCallForTest(
        "session.snapshot",
        {},
        1000,
        () => 92,
        {
          closeFd: (fd) => thrownClosed.push(fd),
          connect: () => {
            throw new Error("sync adopt failed");
          },
        },
      ),
    ).rejects.toBeInstanceOf(HerdrError);
    expect(thrownClosed).toEqual([92]);
  });
});
