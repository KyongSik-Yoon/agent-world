import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import type { AgentView, WorldSnapshot } from "../shared/types.ts";
import { Builder } from "./build.ts";

const snapshot = (agents: Array<Partial<AgentView>> = []): WorldSnapshot =>
  ({ at: 0, herdr: true, control: true, workspaces: [{ id: "w1", label: "app" }], tabs: [], panes: [], agents, usage: [] }) as unknown as WorldSnapshot;

type El = HTMLElement & { dispatch(type: string, e: Record<string, unknown>): void };
const all = (el: Element): El[] => [...el.children].flatMap((c) => [c as El, ...all(c)]);

describe("새 주민 창의 늦은 결과", () => {
  const g = globalThis as unknown as Record<string, unknown>;
  const doc = document as unknown as { body: unknown };
  let prev: Record<string, unknown>;
  let prevBody: unknown;
  let body: El;
  let calls: string[];
  let builder: Builder;

  beforeEach(() => {
    prev = { fetch: g.fetch, ResizeObserver: g.ResizeObserver };
    prevBody = doc.body;
    body = document.createElement("body") as unknown as El;
    doc.body = body;
    g.ResizeObserver = class {
      observe(): void {}
    };
    g.fetch = async (url: string) => {
      const reply = url === "/api/kinds" ? { kinds: [{ kind: "claude", installed: true }] } : url === "/api/tab" ? { paneId: "p9" } : url.startsWith("/api/models") ? { models: [], efforts: [] } : {};
      return { ok: true, status: 200, json: async () => reply };
    };
    jest.useFakeTimers();
    calls = [];
    builder = new Builder({
      snapshot: () => snapshot(),
      select: (id) => calls.push(`select ${id}`),
      toast: (title, text) => calls.push(`toast ${title}: ${text}`),
      draft: () => calls.push("draft"),
      openTerminal: (id) => calls.push(`terminal ${id}`),
    });
  });
  afterEach(() => {
    jest.useRealTimers();
    Object.assign(g, prev);
    doc.body = prevBody;
  });

  const settle = async (): Promise<void> => {
    for (let i = 0; i < 50; i += 1) await Promise.resolve();
  };
  /** 창을 열고 "들이기"를 눌러 에이전트가 준비되기를 기다리는 데까지 간다. */
  const submit = async (): Promise<HTMLDialogElement> => {
    builder.newAgent("w1");
    await settle();
    const dlg = body.children[0] as HTMLDialogElement;
    all(dlg).find((el) => el.tagName === "FORM")!.dispatch("submit", { preventDefault() {} });
    await settle();
    return dlg;
  };
  const opener = (dlg: Element): El | undefined => all(dlg).find((el) => el.tagName === "BUTTON" && el.textContent === "터미널 열기");

  test("준비가 늦으면 오류 옆의 단추로 그 터미널을 연다", async () => {
    const dlg = await submit();
    expect(opener(dlg)).toBeUndefined();
    jest.advanceTimersByTime(60_000);
    await settle();
    expect(calls).toEqual([]);
    opener(dlg)!.click();
    expect(dlg.open).toBe(false);
    expect(calls).toEqual(["terminal p9"]);
  });

  test("열어 둔 창에서 준비되면 그 주민을 고른다", async () => {
    const dlg = await submit();
    builder.observe(snapshot([{ id: "p9", status: "idle" }]));
    await settle();
    expect(dlg.open).toBe(false);
    expect(calls).toEqual(["select p9"]);
  });

  test("창을 닫은 뒤에 준비되면 보던 곳을 옮기지 않는다", async () => {
    const dlg = await submit();
    dlg.close();
    builder.observe(snapshot([{ id: "p9", status: "idle" }]));
    await settle();
    expect(calls).toEqual([]);
  });

  test("창을 닫은 뒤에 실패하면 알림으로만 알린다", async () => {
    const dlg = await submit();
    dlg.close();
    jest.advanceTimersByTime(60_000);
    await settle();
    expect(calls).toEqual(["toast 새 주민 — app: 에이전트가 제때 준비되지 않았습니다. 터미널 화면에서 무슨 일이 있는지 확인해 보세요."]);
  });

  test("새 주민 창은 본문(.dlg-body)과 하단 고정 영역(.dlg-foot)을 분리하고 첫 지시 상자(.compose.stack)의 직계 자식 계약을 유지한다", async () => {
    builder.newAgent("w1");
    await settle();
    const dlg = body.children[0] as HTMLDialogElement;
    const form = all(dlg).find((el) => el.tagName === "FORM")!;
    const formKids = [...form.children];
    expect(formKids.map((el) => el.tagName)).toEqual(["H2", "DIV", "DIV"]);
    expect(formKids[1]!.className).toBe("dlg-body");
    expect(formKids[2]!.className).toBe("dlg-foot");

    const compose = all(formKids[2]!).find((el) => el.className.includes("compose stack"));
    expect(compose).toBeDefined();
    expect([...compose!.children].map((el) => el.tagName)).toEqual(["TEXTAREA", "BUTTON", "BUTTON"]);
    expect([...compose!.children].slice(1).map((el) => el.textContent)).toEqual(["취소", "들이기"]);
    dlg.close();
  });

  test("이름 바꾸기 창은 일반 버튼(.dlg-actions)을 하단 고정 영역(.dlg-foot)에 두고 visualViewport 축소에 맞춰 maxHeight 를 조정한다", async () => {
    let resizeFn: (() => void) | undefined;
    let aborted = false;
    const prevVv = g.visualViewport;
    const prevInnerH = g.innerHeight;
    const proto = Object.getPrototypeOf(body) as Record<string, unknown>;
    const prevSelect = proto.select;
    const vv = {
      height: 800,
      scale: 1,
      addEventListener: (type: string, fn: () => void, opts?: { signal?: AbortSignal }) => {
        if (type === "resize") resizeFn = fn;
        opts?.signal?.addEventListener("abort", () => {
          aborted = true;
        });
      },
    };
    g.visualViewport = vv;
    g.innerHeight = 800;
    proto.select = () => {};
    try {
      builder.rename("pane", "p1", "old", "이름");
      await settle();
      const dlg = body.children[0] as HTMLDialogElement;
      const form = all(dlg).find((el) => el.tagName === "FORM")!;
      const formKids = [...form.children];
      expect(formKids[1]!.className).toBe("dlg-body");
      expect(formKids[2]!.className).toBe("dlg-foot");
      const actions = all(formKids[2]!).find((el) => el.className === "dlg-actions");
      expect(actions).toBeDefined();
      expect([...actions!.children].map((el) => el.textContent)).toEqual(["취소", "바꾸기"]);

      // 가상 키보드로 visualViewport 높이가 줄면 maxHeight 를 맞추고, 복원되면 비운다.
      vv.height = 420;
      resizeFn?.();
      expect(dlg.style.maxHeight).toBe("420px");
      vv.height = 800;
      resizeFn?.();
      expect(dlg.style.maxHeight).toBe("");

      dlg.close();
      expect(aborted).toBe(true);
    } finally {
      g.visualViewport = prevVv;
      g.innerHeight = prevInnerH;
      if (prevSelect === undefined) delete proto.select;
      else proto.select = prevSelect;
    }
  });
});
