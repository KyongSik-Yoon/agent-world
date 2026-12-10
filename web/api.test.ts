import { afterEach, describe, expect, test } from "bun:test";
import { ApiError, get, parseErrorBody } from "./api.ts";

const origFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = origFetch;
});

describe("parseErrorBody", () => {
  test("JSON 오류 응답에서 error 와 code 를 추출한다", async () => {
    const res = new Response(JSON.stringify({ error: "권한이 없습니다.", code: "forbidden" }), {
      status: 403,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
    expect(await parseErrorBody(res)).toEqual({ message: "권한이 없습니다.", code: "forbidden" });
  });

  test("비-JSON 평문 오류 응답의 본문을 보존한다", async () => {
    const res = new Response("upstream timeout\nplease retry", {
      status: 504,
      headers: { "content-type": "text/plain" },
    });
    expect(await parseErrorBody(res)).toEqual({ message: "upstream timeout please retry" });
  });

  test("HTML 프록시 오류 페이지는 태그를 노출하지 않고 HTTP 상태로 폴백한다", async () => {
    const res = new Response("<!doctype html><html><body>502 Bad Gateway</body></html>", {
      status: 502,
      headers: { "content-type": "text/html" },
    });
    expect(await parseErrorBody(res)).toEqual({ message: "HTTP 502" });
  });
});

describe("get", () => {
  test("네트워크 단절 시 raw TypeError 대신 ApiError 를 던진다", async () => {
    globalThis.fetch = (async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;
    await expect(get("/api/test")).rejects.toBeInstanceOf(ApiError);
  });
});
