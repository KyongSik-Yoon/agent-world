import { describe, expect, test } from "bun:test";
import type { DiffFile } from "../shared/diff.ts";
import { addedRows, quotes } from "./reply-code.ts";

const TEXT = ["class Harvest {", "    fun run(day: Day) {", "        gate.call(field.path, \"open\", 3)", "        if (day.rain) {", "            return", "        }", "    }", "}"];
// 3–4째 줄을 더한 변경.
const file: DiffFile = { path: "src/Harvest.kt", status: "modified", add: 2, del: 0, hash: "", sha1: "", sha256: "", hunks: [{ o: 1, n: 1, head: "", lines: [" class Harvest {", "     fun run(day: Day) {", "+        gate.call(field.path, \"open\", 3)", "+        if (day.rain) {", "             return", "         }"] }] };
const added = (...reply: string[]): Promise<number[]> => addedRows(reply.join("\n"), (p) => (p === "Harvest.kt" || p === "src/Harvest.kt" ? file : undefined), async () => TEXT.join("\n"));

test("줄여 적거나 끝에 말을 단 줄도 같은 줄로 본다", () => {
  expect(quotes("fun run(day: Day) {", "    fun run(day: Day) {")).toBe(true);
  expect(quotes("gate.call(... \"open\" ...) // ① 물길", "        gate.call(field.path, \"open\", 3)")).toBe(true);
  expect(quotes("wait: 30s   # 늘렸다", "  wait: 30s")).toBe(true);
  expect(quotes("} // 끝", "        }")).toBe(true);
  expect(quotes("barn.sweep()", "        gate.call(field.path, \"open\", 3)")).toBe(false);
  expect(quotes("}", "        if (day.rain) {")).toBe(false);
});

describe("addedRows", () => {
  test("이 변경이 더한 줄을 옮겨 적은 자리를 응답의 줄 번호로 준다", async () => {
    expect(await added("이렇게 됩니다.", "", "```kotlin", "// Harvest.kt", "2  fun run(day: Day) {", "3      gate.call(... \"open\" ...)  // ① 물길을 연다", "4      if (day.rain) {", "   ...", "7  }", "```")).toEqual([6, 7]);
  });

  test("한 상자에 두 파일을 적었으면 제 파일의 줄만 본다", async () => {
    expect(await added("```kotlin", "// Other.kt", "3  other()", "4  more()", "", "// src/Harvest.kt", "3  gate.call(field.path, \"open\", 3)", "```")).toEqual([7]);
  });

  test("번호의 글이 파일과 다르면(번호가 틀렸거나 그 뒤로 고쳐졌다) 칠하지 않는다", async () => {
    expect(await added("```kotlin", "// Harvest.kt", "3  barn.sweep()", "4  barn.stack(rows)", "```")).toEqual([]);
    // 몇 줄을 줄여 쓴 것은 괜찮다.
    expect(await added("```kotlin", "// Harvest.kt", "2  fun run(day: Day) {", "3  gate.call(field.path, \"open\", 3)", "4  if (비가 오면) {", "```")).toEqual([4, 5]);
  });

  test("부호가 이미 있는 것과 어느 파일인지 모르는 것은 두고 간다", async () => {
    expect(await added("```diff", "--- a/src/Harvest.kt", "+++ b/src/Harvest.kt", "@@ -1,2 +1,3 @@", " class Harvest {", "     fun run(day: Day) {", "+        gate.call(field.path, \"open\", 3)", "```")).toEqual([]);
    expect(await added("```kotlin", "3  gate.call(field.path, \"open\", 3)", "4  if (day.rain) {", "```")).toEqual([]);
  });
});
