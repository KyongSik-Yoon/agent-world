import { describe, expect, test } from "bun:test";
import {
  DEFAULT_KEEPALIVE_MS,
  MAX_KEEPALIVE_MS,
  MIN_KEEPALIVE_MS,
  parseKeepaliveMs,
  shouldSendKeepalive,
} from "./keepalive";

describe("SSE keepalive 간격 해석 및 전송 판정", () => {
  test("값이 없거나 잘못되면 fallbackMs(기본 15초)를 돌려준다", () => {
    expect(parseKeepaliveMs(null)).toBe(DEFAULT_KEEPALIVE_MS);
    expect(parseKeepaliveMs("")).toBe(DEFAULT_KEEPALIVE_MS);
    expect(parseKeepaliveMs("abc")).toBe(DEFAULT_KEEPALIVE_MS);
    expect(parseKeepaliveMs("0")).toBe(DEFAULT_KEEPALIVE_MS);
    expect(parseKeepaliveMs("-10")).toBe(DEFAULT_KEEPALIVE_MS);
    expect(parseKeepaliveMs(null, 12_000)).toBe(12_000);
    expect(parseKeepaliveMs("bad", 12_000)).toBe(12_000);
    expect(parseKeepaliveMs("45", 12_000)).toBe(45_000);
  });

  test("유효한 초 값은 밀리초로 바꾸고 허용 범위로 자른다", () => {
    expect(parseKeepaliveMs("45")).toBe(45_000);
    expect(parseKeepaliveMs("60")).toBe(60_000);
    expect(parseKeepaliveMs("2")).toBe(MIN_KEEPALIVE_MS);
    expect(parseKeepaliveMs("999")).toBe(MAX_KEEPALIVE_MS);
  });

  test("마지막 전송 뒤 keepaliveMs 이상 지났을 때만 핑을 보낸다", () => {
    expect(shouldSendKeepalive(10_000, 24_999, 15_000)).toBe(false);
    expect(shouldSendKeepalive(10_000, 25_000, 15_000)).toBe(true);
    expect(shouldSendKeepalive(10_000, 54_999, 45_000)).toBe(false);
    expect(shouldSendKeepalive(10_000, 55_000, 45_000)).toBe(true);
  });
});
