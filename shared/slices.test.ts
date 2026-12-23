import { describe, expect, test } from "bun:test";

import { slicesIn } from "./slices.ts";

describe("slicesIn", () => {
  test("번호와 줄 범위를 적은 표", () => {
    const said = [
      "MR !12 는 물 주는 때를 정하는 변경입니다.",
      "",
      "## 덩어리",
      "",
      "| # | 하는 일 | 줄 | 대표 파일 |",
      "|---|---|---|---|",
      "| 1 | 밭에 들어갈 때 `--water` 를 읽습니다 | 3 | `Farm.kt:152-154` |",
      "| 2 | 물을 줄지 정합니다 | 9 | `src/farm/Water.kt:27` |",
      "| 3 | 시험합니다 | 약 45 | [WaterTest.kt](src/farm/WaterTest.kt#L10-L55) |",
      "",
      "| 4 | 표 밖의 줄 | 1 | `Other.kt` |",
    ].join("\n");
    expect(slicesIn(said)).toEqual([
      { what: "밭에 들어갈 때 `--water` 를 읽습니다", refs: [{ path: "Farm.kt", from: 152, to: 154 }] },
      { what: "물을 줄지 정합니다", refs: [{ path: "src/farm/Water.kt", from: 27 }] },
      { what: "시험합니다", refs: [{ path: "src/farm/WaterTest.kt", from: 10, to: 55 }] },
    ]);
  });

  test("이름을 붙인 덩어리와, 파일 이름만 적거나 여럿을 적은 자리", () => {
    const said = ["| 덩어리 | 하는 일 | 추가 | 대표 파일 |", "|:--|---|--:|---|", "| **1. 울타리** | 닭이 나가지 않게 막아요 | 165 | `fence.rs`, `gate.rs` |", "| 2. `feed` 명령 | 모이를 줘요 | 7쯤 | `feed.rs` |", "| 3. 글 | `GUIDE.md` 와 시험입니다. | 40 | `feed_test.rs:12` |"].join("\n");
    expect(slicesIn(said)).toEqual([
      { name: "울타리", what: "닭이 나가지 않게 막아요", refs: [{ path: "fence.rs" }, { path: "gate.rs" }] },
      { name: "`feed` 명령", what: "모이를 줘요", refs: [{ path: "feed.rs" }] },
      { name: "글", what: "`GUIDE.md` 와 시험입니다.", refs: [{ path: "GUIDE.md" }, { path: "feed_test.rs", from: 12 }] },
    ]);
  });

  test("덩어리를 나눈 표가 아니면 읽지 않는다", () => {
    const table = (above: string, head: string, ...rows: string[]): string => [above, "", head, "|---|---|", ...rows].join("\n");
    const two = ["| 1 | 물 주기 `a.ts` |", "| 2 | 모이 주기 `b.ts` |"];
    expect(slicesIn(table("## 덩어리 2개", "| # | 하는 일 |", ...two))).toHaveLength(2);
    for (const said of [
      // 덩어리라는 말이 표와 이어져 있지 않다.
      table("덩어리로 나누기 전에 확인할 것입니다.\n\n## 남은 일", "| # | 할 일 |", ...two),
      // 번호가 1부터 이어지지 않는다.
      table("## 덩어리", "| 이름 | 값 |", "| 물 | `a.ts` |", "| 모이 | `b.ts` |"),
      table("## 덩어리", "| # | 하는 일 |", "| 3 | 물 주기 `a.ts` |", "| 4 | 모이 주기 `b.ts` |"),
      // 하나뿐이거나 코드의 자리가 하나도 없다.
      table("## 덩어리", "| # | 하는 일 |", two[0]!),
      table("## 덩어리", "| # | 하는 일 |", "| 1 | 물 주기 |", "| 2 | 모이 주기 |"),
      // 코드 상자 안의 표는 보기로 든 글이다.
      `\`\`\`\n${table("## 덩어리", "| # | 하는 일 |", ...two)}\n\`\`\``,
      "덩어리는 셋입니다.\n1. 물 주기 `a.ts`\n2. 모이 주기 `b.ts`",
    ])
      expect([said, slicesIn(said)]).toEqual([said, undefined]);
  });

  test("영어로 나눈 답도 읽고, 아주 긴 답에서 멈칫하지 않는다", () => {
    expect(slicesIn("## Slices\n\n| # | What | Where |\n|---|---|---|\n| 1 | Waters the field | `water.ts:1-9` |\n| 2 | Feeds the hens | `feed.ts` |")).toEqual([
      { what: "Waters the field", refs: [{ path: "water.ts", from: 1, to: 9 }] },
      { what: "Feeds the hens", refs: [{ path: "feed.ts" }] },
    ]);
    const since = performance.now();
    for (const line of ["| 덩어리 | `a.ts` ", "| 1 | 덩어리 |\n", "덩어리 | `", "|---|---|\n덩어리"]) slicesIn(line.repeat(20_000));
    expect(performance.now() - since).toBeLessThan(1000);
  });
});
