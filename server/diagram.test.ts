import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";

import { diagramRoutes, TOOLS, type DiagramTools } from "./diagram.ts";

const ENTRY = "mermaid-draw.js";
const CHUNK = "flow-abc123.js";
const FILES: Record<string, string> = { [ENTRY]: 'import "./flow-abc123.js";', [CHUNK]: "export const flow = 1;" };

const base = mkdtempSync(join(tmpdir(), "aw-diagram-test-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

let n = 0;
let root = "";
/** 묶은 횟수와, 압축을 부른 차례. */
let bundled = 0;
let squeezed: string[] = [];

const tools = (over: Partial<DiagramTools> = {}): DiagramTools => ({
  root: () => root,
  bundle: async (out) => {
    bundled += 1;
    for (const [name, text] of Object.entries(FILES)) writeFileSync(join(out, name), text);
  },
  compress: {
    br: async (raw) => (squeezed.push("br"), await Bun.sleep(5), raw),
    gzip: async (raw) => (squeezed.push("gzip"), await Bun.sleep(5), raw),
  },
  ...over,
});

/** 서버를 새로 띄운 것과 같다 — 메모리에 든 것이 없다. */
function start(over?: Partial<DiagramTools>) {
  const { GET } = diagramRoutes(tools(over))["/diagram/*"]!;
  return (name: string, encoding = "", headers: Record<string, string> = {}) => GET(new Request(`http://x/diagram/${name}`, { headers: { "accept-encoding": encoding, ...headers } }));
}

const editions = () => readdirSync(root).filter((f) => !f.startsWith(".tmp-"));
const only = () => join(root, editions()[0]!);

beforeEach(() => {
  root = join(base, String((n += 1)));
  bundled = 0;
  squeezed = [];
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
    ["목록이 폴더 밖을 가리킨다", (dir: string) => writeFileSync(join(dir, "index.json"), JSON.stringify({ [ENTRY]: "1", "../../key": "1" }))],
    ["조각이 잘렸다", (dir: string) => writeFileSync(join(dir, CHUNK), "expo")],
    ["조각이 사라졌다", (dir: string) => rmSync(join(dir, CHUNK))],
  ])("깨진 폴더는 다시 묶는다: %s", async (_, spoil) => {
    await start()(ENTRY);
    spoil(only());
    const get = start();
    // 함께 실패한 요청들도 한 번만 묶는다.
    const got = await Promise.all([get(CHUNK), get(CHUNK, "br"), get(CHUNK, "gzip")]);
    expect(await Promise.all(got.map((r) => r.text()))).toEqual([FILES[CHUNK]!, FILES[CHUNK]!, FILES[CHUNK]!]);
    expect(bundled).toBe(2);
    expect((await start()(CHUNK)).status).toBe(200);
    expect(bundled).toBe(2);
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

describe("달라는 압축만 한 번 만든다", () => {
  test("br 을 받는 쪽에는 gz 를 만들지 않는다", async () => {
    const get = start();
    expect((await get(CHUNK, "gzip, deflate, br")).headers.get("content-encoding")).toBe("br");
    expect(squeezed).toEqual(["br"]);
    expect((await get(CHUNK, "gzip")).headers.get("content-encoding")).toBe("gzip");
    expect((await get(CHUNK)).headers.get("content-encoding")).toBeNull();
    expect(squeezed).toEqual(["br", "gzip"]);
  });

  test("같은 조각을 동시에 달라고 해도, 나중에 또 달라고 해도 한 번만 압축한다", async () => {
    const get = start();
    await Promise.all(Array.from({ length: 8 }, () => get(CHUNK, "br")));
    await get(CHUNK, "br");
    expect(squeezed).toEqual(["br"]);
  });

  test("가진 것과 같으면 압축하지 않고 304 로 답한다", async () => {
    const get = start();
    const etag = (await get(ENTRY)).headers.get("etag")!;
    const r = await get(ENTRY, "br", { "if-none-match": etag });
    expect([r.status, r.headers.get("cache-control")]).toEqual([304, "no-cache"]);
    expect(squeezed).toEqual([]);
  });
});

test("모르는 이름과 폴더 밖은 404 다", async () => {
  const get = start();
  await get(ENTRY);
  writeFileSync(join(root, "secret.js"), "비밀");
  for (const name of ["", "nope.js", "index.json", "../secret.js", "%2e%2e/secret.js", "..%2fsecret.js", "..%5csecret.js", "__proto__"]) expect([name, (await get(name)).status]).toEqual([name, 404]);
});

test("진짜로 묶고 압축한 것도 풀면 묶은 그대로다", async () => {
  const get = start({ bundle: TOOLS.bundle, compress: TOOLS.compress });
  const [br, gz] = await Promise.all([get(ENTRY, "br"), get(ENTRY, "gzip")]);
  const raw = readFileSync(join(only(), ENTRY));
  expect(Buffer.compare(brotliDecompressSync(await br.arrayBuffer()), raw)).toBe(0);
  expect(Buffer.compare(gunzipSync(await gz.arrayBuffer()), raw)).toBe(0);
  expect(Object.keys(JSON.parse(readFileSync(join(only(), "index.json"), "utf8"))).length).toBeGreaterThan(100);
});
