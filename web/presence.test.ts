import { afterEach, beforeEach, describe, expect, test } from "bun:test";

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("web/presence IdleDetector 경합 및 취소 방어", () => {
  const g = globalThis as Record<string, unknown>;
  const saved = {
    window: g.window,
    document: g.document,
    navigator: g.navigator,
    matchMedia: g.matchMedia,
    fetch: g.fetch,
    location: g.location,
  };

  let createdDetectors: Array<{ started: number; aborted: boolean }>;
  let permissionCalls: Array<Deferred<{ state: PermissionState }>>;

  beforeEach(() => {
    createdDetectors = [];
    permissionCalls = [];

    class FakeIdleDetector extends EventTarget {
      userState: "active" | "idle" | null = "active";
      private readonly rec: { started: number; aborted: boolean };
      constructor() {
        super();
        this.rec = { started: 0, aborted: false };
        createdDetectors.push(this.rec);
      }
      async start(opts: { threshold: number; signal?: AbortSignal }): Promise<void> {
        this.rec.started += 1;
        opts.signal?.addEventListener("abort", () => {
          this.rec.aborted = true;
        });
      }
      static async requestPermission(): Promise<PermissionState> {
        return "granted";
      }
    }

    g.location = { href: "http://127.0.0.1:4780/", hash: "", search: "", pathname: "/" };
    g.window = {
      IdleDetector: FakeIdleDetector,
      addEventListener: () => {},
    };
    g.document = {
      documentElement: { lang: "ko" },
      visibilityState: "visible",
      hasFocus: () => false,
      addEventListener: () => {},
    };
    g.matchMedia = () => ({ matches: true });
    g.navigator = {
      permissions: {
        query: () => {
          const d = deferred<{ state: PermissionState }>();
          permissionCalls.push(d);
          return d.promise;
        },
      },
    };
    g.fetch = async () => new Response("{}", { status: 200 });
  });

  afterEach(() => {
    g.window = saved.window;
    g.document = saved.document;
    g.navigator = saved.navigator;
    g.matchMedia = saved.matchMedia;
    g.fetch = saved.fetch;
    g.location = saved.location;
  });

  test("permissions.query 대기 중 reportPresence(null) 로 취소하면 IdleDetector 를 기동하지 않고 이후 재개할 수 있다", async () => {
    const mod = await import(`./presence.ts?cancel=${Date.now()}`);

    mod.reportPresence("https://push.example/1");
    expect(permissionCalls.length).toBe(1);

    // permissions.query 가 끝나기 전에 구독을 해제한다.
    mod.reportPresence(null);
    permissionCalls[0]!.resolve({ state: "granted" });
    for (let i = 0; i < 6; i += 1) await Promise.resolve();

    expect(createdDetectors.length).toBe(0);

    // 취소 후 detecting 이 깨끗이 정리되어 새 구독에서 정상 기동된다.
    mod.reportPresence("https://push.example/2");
    expect(permissionCalls.length).toBe(2);
    permissionCalls[1]!.resolve({ state: "granted" });
    for (let i = 0; i < 6; i += 1) await Promise.resolve();

    expect(createdDetectors.length).toBe(1);
    expect(createdDetectors[0]!.started).toBe(1);

    mod.reportPresence(null);
    expect(createdDetectors[0]!.aborted).toBe(true);
  });

  test("permissions.query 대기 중 동시에 askForInput 이 불려도 IdleDetector 는 한 번만 기동된다", async () => {
    const mod = await import(`./presence.ts?race=${Date.now()}`);

    mod.reportPresence("https://push.example/1");
    const askPromise = mod.askForInput();
    // reportPresence -> detect() 에서 1회, askForInput() 에서 권한 확인 1회
    expect(permissionCalls.length).toBe(2);

    permissionCalls[1]!.resolve({ state: "granted" });
    await askPromise;
    permissionCalls[0]!.resolve({ state: "granted" });
    for (let i = 0; i < 6; i += 1) await Promise.resolve();

    expect(createdDetectors.length).toBe(1);
    expect(createdDetectors[0]!.started).toBe(1);
    mod.reportPresence(null);
  });
});
