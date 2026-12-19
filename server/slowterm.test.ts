import { describe, expect, test } from "bun:test";

import { asSlowTermReport, slowTermRecord, termAsked } from "./slowterm.ts";

const body = { open: "abc123", waitedMs: 5000, headMs: 4800, screenMs: 4810, drawn: true, full: false, errors: 0, awakeMs: 300, net: "wifi" };

describe("터미널이 늦게 뜬 기록", () => {
  test("요청이 닿기까지와 서버가 답하기까지를 가른다", () => {
    const asked = termAsked("abc123", 10_000)!;
    asked.sentAt = 10_020;
    // 5초를 기다렸는데 서버는 요청을 1초 전에 받았다 — 4초는 오는 길에서 썼다.
    expect(slowTermRecord(asSlowTermReport(body)!, "Mozilla Android", "1.0.0", 11_000)).toMatchObject({ reachMs: 4000, replyMs: 20, waitedMs: 5000, device: "Android", net: "wifi" });
  });

  test("요청이 닿은 적이 없으면 null 이고, 표(open)는 기록에 남기지 않는다", () => {
    const record = slowTermRecord(asSlowTermReport({ ...body, open: "never" })!, "", "1.0.0", 11_000);
    expect(record).toMatchObject({ reachMs: null, replyMs: null });
    expect(record).not.toHaveProperty("open");
  });

  test("제 모양이 아닌 보고와 표는 받지 않는다", () => {
    expect(asSlowTermReport(null)).toBeNull();
    expect(asSlowTermReport({ ...body, open: "../x" })).toBeNull();
    expect(asSlowTermReport({ ...body, waitedMs: "5" })).toBeNull();
    expect(termAsked("a b")).toBeUndefined();
    expect(termAsked(null)).toBeUndefined();
  });

  test("오래된 요청부터 잊는다", () => {
    termAsked("old", 0);
    for (let i = 0; i < 64; i += 1) termAsked(`n${i}`, 0);
    expect(slowTermRecord(asSlowTermReport({ ...body, open: "old" })!, "", "1", 0).reachMs).toBeNull();
    expect(slowTermRecord(asSlowTermReport({ ...body, open: "n63" })!, "", "1", 0).reachMs).not.toBeNull();
  });
});
