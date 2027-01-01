import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";

import { pack } from "./diagram-pack.ts";
import { diagramRoutes, TOOLS, type DiagramTools } from "./diagram.ts";

const ENTRY = "mermaid-draw.js";
const CHUNK = "flow-abc123.js";
const FILES: Record<string, string> = { [ENTRY]: 'import "./flow-abc123.js";', [CHUNK]: "export const flow = 1;" };

const base = mkdtempSync(join(tmpdir(), "aw-diagram-test-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

let n = 0;
let root = "";
/** 묶은 횟수. */
let bundled = 0;

const tools = (over: Partial<DiagramTools> = {}): DiagramTools => ({
  root: () => root,
  bundle: async (out) => {
    bundled += 1;
    for (const [name, text] of Object.entries(FILES)) writeFileSync(join(out, name), text);
    pack(out);
  },
  ...over,
});

/** 서버를 새로 띄운 것과 같다 — 메모리에 든 것이 없다. */
function start(over?: Partial<DiagramTools>) {
  const { GET } = diagramRoutes(tools(over))["/diagram/*"]!;
  return (name: string, encoding = "", headers: Record<string, string> = {}) => GET(new Request(`http://x/diagram/${name}`, { headers: { "accept-encoding": encoding, ...headers } }));
}

/** 압축을 푼 글. */
async function plain(r: Response): Promise<string> {
  const body = new Uint8Array(await r.arrayBuffer());
  const how = r.headers.get("content-encoding");
  return Buffer.from(how === "br" ? brotliDecompressSync(body) : how === "gzip" ? gunzipSync(body) : body).toString();
}

const editions = () => readdirSync(root).filter((f) => !f.startsWith(".tmp-"));
const only = () => join(root, editions()[0]!);

beforeEach(() => {
  root = join(base, String((n += 1)));
  bundled = 0;
});

describe("묶은 그리개를 다시 쓴다", () => {
  test("두 번째로 뜬 서버는 묶지 않고 같은 것을 내준다", async () => {
    const first = await start()(ENTRY);
    const again = await start()(ENTRY);
    expect(bundled).toBe(1);
    expect(await again.text()).toBe(FILES[ENTRY]!);
    expect(again.headers.get("etag")).toBe(first.headers.get("etag"));
    expect(readdirSync(root)).toEqual(editions());
  });

  test("폴더가 없어졌으면 떠 있는 서버도, 새로 뜬 서버도 다시 묶는다", async () => {
    const get = start();
    await get(ENTRY);
    rmSync(only(), { recursive: true });
    expect(await (await get(CHUNK)).text()).toBe(FILES[CHUNK]!);
    expect(bundled).toBe(2);
    rmSync(only(), { recursive: true });
    expect((await start()(ENTRY)).status).toBe(200);
    expect(bundled).toBe(3);
  });

  test.each([
    ["목록이 잘렸다", (dir: string) => writeFileSync(join(dir, "index.json"), '{"mermaid-dr')],
    ["목록이 비었다", (dir: string) => writeFileSync(join(dir, "index.json"), "{}")],
    ["목록이 폴더 밖을 가리킨다", (dir: string) => writeFileSync(join(dir, "index.json"), JSON.stringify({ [ENTRY]: { hash: "1", raw: 1, br: 1, gz: 1 }, "../../key": { hash: "1", raw: 1, br: 1, gz: 1 } }))],
    ["조각이 잘렸다", (dir: string) => writeFileSync(join(dir, CHUNK), "expo")],
    ["조각이 사라졌다", (dir: string) => rmSync(join(dir, CHUNK))],
    ["압축본이 잘렸다", (dir: string) => writeFileSync(join(dir, `${CHUNK}.br`), "")],
    ["압축본이 사라졌다", (dir: string) => rmSync(join(dir, `${CHUNK}.gz`))],
  ])("깨진 폴더는 다시 묶는다: %s", async (_, spoil) => {
    await start()(ENTRY);
    spoil(only());
    const get = start();
    // 함께 실패한 요청들도 한 번만 묶는다.
    const got = await Promise.all([get(CHUNK), get(CHUNK, "br"), get(CHUNK, "gzip")]);
    expect(await Promise.all(got.map(plain))).toEqual([FILES[CHUNK]!, FILES[CHUNK]!, FILES[CHUNK]!]);
    expect(bundled).toBe(2);
    expect((await start()(CHUNK)).status).toBe(200);
    expect(bundled).toBe(2);
  });

  test.each([
    ["값이 없다", null],
    ["값이 글자다", "1"],
    ["해시가 없다", { raw: 1, br: 1, gz: 1 }],
    ["크기가 글자다", { hash: "1", raw: "1", br: 1, gz: 1 }],
    ["압축본의 크기가 없다", { hash: "1", raw: 1, br: 1 }],
  ])("목록의 내용이 다른 꼴이면 무엇을 먼저 달라고 하든 다시 묶는다: %s", async (_, part) => {
    await start()(ENTRY);
    for (const [i, name] of [ENTRY, CHUNK].entries()) {
      writeFileSync(join(only(), "index.json"), JSON.stringify({ [ENTRY]: part, [CHUNK]: part }));
      const got = await start()(name);
      expect([got.status, await got.text()]).toEqual([200, FILES[name]!]);
      expect(bundled).toBe(2 + i);
    }
  });

  test("두 서버가 동시에 묶어도 둘 다 내주고 폴더는 하나만 남는다", async () => {
    const got = await Promise.all([start()(CHUNK), start()(CHUNK), start()(CHUNK)]);
    expect(got.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(readdirSync(root)).toEqual(editions());
    expect(editions()).toHaveLength(1);
  });

  test("옛 판과 묶다 만 폴더는 지우고, 지금 묶는 중일 수 있는 것은 둔다", async () => {
    for (const d of ["12.0.0-old", ".tmp-dead", ".tmp-live"]) mkdirSync(join(root, d), { recursive: true });
    utimesSync(join(root, ".tmp-dead"), 0, 0);
    await start()(ENTRY);
    expect(editions()).toHaveLength(1);
    expect(editions()[0]).toStartWith("13.");
    expect(readdirSync(root).filter((f) => f.startsWith(".tmp-"))).toEqual([".tmp-live"]);
  });

  test("묶지 못하면 503 이고, 다음 요청에 다시 묶는다", async () => {
    let fail = true;
    const get = start({
      bundle: async (out) => {
        if (fail) throw (bundled++, new Error("시험: 묶지 못함"));
        await tools().bundle(out);
      },
    });
    const { error } = console;
    console.error = () => {};
    expect((await get(ENTRY)).status).toBe(503);
    console.error = error;
    expect(bundled).toBe(1);
    expect(readdirSync(root)).toEqual([]);
    fail = false;
    expect((await get(ENTRY)).status).toBe(200);
  });
});

test.each([
  ["gzip, deflate, br, zstd", "br"],
  ["gzip", "gzip"],
  ["", null],
])("받는 쪽이 읽는 것으로 내준다: '%s'", async (accepts, sent) => {
  const r = await start()(CHUNK, accepts);
  expect(r.headers.get("content-encoding")).toBe(sent);
  expect([r.headers.get("content-type"), r.headers.get("cache-control"), r.headers.get("vary")]).toEqual(["text/javascript; charset=utf-8", "public, max-age=31536000, immutable", "accept-encoding"]);
  expect(await plain(r)).toBe(FILES[CHUNK]!);
});

test("가진 것과 같으면 304 로 답한다", async () => {
  const get = start();
  const etag = (await get(ENTRY)).headers.get("etag")!;
  const r = await get(ENTRY, "br", { "if-none-match": etag });
  expect([r.status, r.headers.get("cache-control"), await r.text()]).toEqual([304, "no-cache", ""]);
  // 파일은 들춰 보지 않는다.
  rmSync(only(), { recursive: true });
  expect((await get(ENTRY, "br", { "if-none-match": etag })).status).toBe(304);
  expect(bundled).toBe(1);
});

test("모르는 이름과 폴더 밖은 404 다", async () => {
  const get = start();
  await get(ENTRY);
  writeFileSync(join(root, "secret.js"), "비밀");
  for (const name of ["", "nope.js", "index.json", `${CHUNK}.br`, "../secret.js", "%2e%2e/secret.js", "..%2fsecret.js", "..%5csecret.js", "__proto__"]) expect([name, (await get(name)).status]).toEqual([name, 404]);
});

test("진짜로 묶은 것도 압축을 풀면 원본 그대로다", async () => {
  const get = start({ bundle: TOOLS.bundle });
  const [raw, br, gz] = await Promise.all([get(ENTRY), get(ENTRY, "br"), get(ENTRY, "gzip")]);
  const text = await plain(raw);
  expect(text.length).toBeGreaterThan(10_000);
  expect([(await plain(br)) === text, (await plain(gz)) === text]).toEqual([true, true]);
  expect(Object.keys(JSON.parse(readFileSync(join(only(), "index.json"), "utf8"))).length).toBeGreaterThan(100);
});
