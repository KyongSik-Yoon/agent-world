import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { agy } from "./adapters/agy.ts";
import { claude } from "./adapters/claude.ts";
import { codex } from "./adapters/codex.ts";
import { findMrMark } from "./mr-mark.ts";
import { findMrAndSlices, findSlices, settleSlices } from "./slices.ts";
import { TailedLog } from "./tail.ts";

const [T1, T2, T3, T4] = [1, 2, 3, 4].map((h) => `2026-12-20T0${h}:00:00.000Z`) as [string, string, string, string];
const table = (what: string): string => `## 덩어리\n\n| # | 하는 일 | 대표 파일 |\n|---|---|---|\n| 1 | ${what} | \`water.ts:3-9\` |\n| 2 | 모이를 줍니다 | \`feed.ts\` |`;
const items = (what: string): object[] => [
  { what, refs: [{ path: "water.ts", from: 3, to: 9 }] },
  { what: "모이를 줍니다", refs: [{ path: "feed.ts" }] },
];

describe("로그에서 덩어리를 나눈 답을 찾는다", () => {
  const dir = mkdtempSync(join(tmpdir(), "aw-slices-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const jsonl = (name: string, rows: unknown[]): string => {
    const path = join(dir, name);
    writeFileSync(path, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`);
    return path;
  };
  const line = (at: string, role: "user" | "assistant", part: object): object => ({ uuid: `${at}${role}`, type: role, timestamp: at, cwd: "/w/farm", message: { role, content: [part] } });
  const say = (at: string, text: string, role: "user" | "assistant" = "assistant"): object => line(at, role, { type: "text", text });
  const run = (at: string, command: string): object => line(at, "assistant", { type: "tool_use", id: at, name: "Bash", input: { command } });
  const read = async (path: string): Promise<TailedLog<ReturnType<typeof claude.reader.init>>> => {
    const log = new TailedLog(path, claude.reader);
    await log.refresh();
    return log;
  };

  test("마지막으로 나눈 답과 그때 읽던 MR 을 적고, 그 뒤의 이야기에 지워지지 않는다", async () => {
    const path = jsonl("said.jsonl", [run(T1, "glab mr diff 12"), say(T2, table("물을 줍니다")), say(T3, table("물을 다시 줍니다")), say(T4, "2번 덩어리는 모이통을 채웁니다."), say(T4, table("내가 붙인 표"), "user")]);
    const log = await read(path);
    expect(log.state.slices).toEqual({ at: T3, items: items("물을 다시 줍니다"), mr: 12 } as never);
    // 거슬러 찾아도 같다.
    expect(await findSlices(path, statSync(path).size, claude.reader)).toEqual({ at: T3, items: items("물을 다시 줍니다"), mr: 12 } as never);
  });

  test("다른 에이전트의 답에서도 읽는다", async () => {
    const codexLog = new TailedLog(jsonl("codex.jsonl", [{ timestamp: T1, type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: table("물을 줍니다") }] } }]), codex.reader);
    const agyLog = new TailedLog(jsonl("agy.jsonl", [{ step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", created_at: T1, content: table("물을 줍니다") }]), agy.reader);
    await Promise.all([codexLog.refresh(), agyLog.refresh()]);
    for (const log of [codexLog, agyLog]) expect(log.state.slices?.items).toEqual(items("물을 줍니다") as never);
  });

  test("어느 MR 을 나눴는지: 본 것뿐이면 그것, 없으면 폴더의 변경", async () => {
    const settled = async (name: string, rows: unknown[]): Promise<number | null | undefined> => {
      const path = jsonl(name, rows);
      const m = (await read(path)).state.slices!;
      await settleSlices(m, path, 0, claude.reader);
      // 거슬러 찾아도 같다.
      expect((await findSlices(path, statSync(path).size, claude.reader))?.mr).toBe(m.mr!);
      return m.mr;
    };
    expect(await settled("glance.jsonl", [run(T1, "glab mr view 12"), say(T2, table("물을 줍니다"))])).toBe(12);
    expect(await settled("own.jsonl", [run(T1, "git diff main"), say(T2, table("물을 줍니다"))])).toBeNull();
    // 나눈 뒤에 본 MR 은 그 덩어리의 것이 아니다.
    expect(await settled("later.jsonl", [say(T1, table("물을 줍니다")), run(T2, "glab mr diff 15")])).toBeNull();
  });

  test("나눈 답만 꼬리 창에 남았으면 읽던 MR 은 창 앞에서 찾는다", async () => {
    const path = jsonl("before.jsonl", [run(T1, "glab mr diff 12"), say(T2, table("물을 줍니다"))]);
    const m = { at: T2, items: [], seen: { id: 15, at: T2, dir: "/w/farm", glance: true } } as never as Parameters<typeof settleSlices>[0];
    await settleSlices(m, path, statSync(path).size, claude.reader);
    expect(m.mr).toBe(12);
  });

  test("지시나 명령에 적힌 표는 세지 않고, 긴 이야기 앞에 있어도 찾는다", async () => {
    const path = jsonl("back.jsonl", [run(T1, "glab mr diff 12"), say(T2, table("물을 줍니다")), ...Array.from({ length: 300 }, (_, i) => say(T3, `${i} 덩어리 ${"긴 이야기 ".repeat(200)}`)), say(T4, table("사람이 붙인 표"), "user"), run(T4, `cat > a.md <<'EOS'\n${table("파일에 적은 표")}\nEOS`)]);
    expect(await findSlices(path, statSync(path).size, claude.reader)).toEqual({ at: T2, items: items("물을 줍니다"), mr: 12 } as never);
  });

  test("findMrAndSlices 단일 패스 통합 결과가 개별 findMrMark·findSlices·settleSlices 호출 결과와 100% 일치한다", async () => {
    const slash = (at: string, name: string, args = ""): object => ({
      uuid: `${at}-${name}`,
      type: "user",
      timestamp: at,
      cwd: "/w/farm",
      message: { role: "user", content: `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>${args && `\n<command-args>${args}</command-args>`}` },
    });

    const scenarios: Array<{ name: string; rows: unknown[]; after?: Parameters<typeof findMrMark>[3]; settleSeen?: Parameters<typeof findMrMark>[3] }> = [
      {
        name: "MR 뒤 슬라이스",
        rows: [run(T1, "glab mr diff 12"), say(T2, table("물을 줍니다")), say(T3, "추가 질문")],
      },
      {
        name: "슬라이스 뒤에 새 MR 이 온 경우",
        rows: [run(T1, "glab mr diff 12"), say(T2, table("물을 줍니다")), run(T3, "glab mr diff 15")],
      },
      {
        name: "글랜스 MR 뒤 슬라이스와 꼬리 글랜스",
        rows: [run(T1, "glab mr view 11"), say(T2, table("물을 줍니다")), run(T3, "glab mr view 15")],
        after: { id: 19, at: T4, dir: "/w/farm", glance: true },
      },
      {
        name: "번호 없는 /mr-review 뒤 슬라이스 및 뒤의 글랜스",
        rows: [run(T1, "glab mr diff 10"), slash(T2, "mr-review"), say(T3, table("폴더 변경")), run(T4, "glab mr view 22")],
      },
      {
        name: "번호 없는 /mr-review 가 꼬리 창 안에 있는 미확정 슬라이스를 확정",
        rows: [run(T1, "glab mr diff 10"), slash(T2, "mr-review"), say(T3, "질문")],
        after: { id: 25, at: T4, dir: "/w/farm", glance: true },
        settleSeen: { id: 21, at: T4, dir: "/w/farm", glance: true },
      },
      {
        name: "MR·슬라이스 모두 없음",
        rows: [say(T1, "일반 대화"), say(T2, "계속 대화")],
      },
    ];

    for (const [i, sc] of scenarios.entries()) {
      const path = jsonl(`combined-${i}.jsonl`, sc.rows);
      const size = statSync(path).size;
      const [soloMr, soloSlices, soloSettled] = await Promise.all([
        findMrMark(path, size, claude.reader, sc.after),
        findSlices(path, size, claude.reader),
        sc.settleSeen ? findMrMark(path, size, claude.reader, sc.settleSeen) : Promise.resolve(undefined),
      ]);
      const combined = await findMrAndSlices(path, size, claude.reader, {
        wantMr: true,
        wantSlices: true,
        after: sc.after,
        wantSettle: Boolean(sc.settleSeen),
        settleAfter: sc.settleSeen,
      });
      expect([sc.name, combined.mark]).toEqual([sc.name, soloMr]);
      expect([sc.name, combined.slices]).toEqual([sc.name, soloSlices]);
      if (sc.settleSeen) expect([sc.name, combined.settledMr]).toEqual([sc.name, soloSettled]);
    }
  });
});
