import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { workerSource } from "./worker.ts";

const dir = join(import.meta.dir, "..", "web", "app");

test("내주는 서비스 워커에는 PC 에서 받아 와야 하는 그림이 없다", async () => {
  const source = await workerSource(dir);
  expect(source).not.toMatch(/\.png/);
  const pictures = [...source.matchAll(/"data:image\/png;base64,([^"]+)"/g)].map((m) => Buffer.from(m[1]!, "base64"));
  expect(pictures).toEqual([readFileSync(join(dir, "icon-192.png")), readFileSync(join(dir, "badge.png"))]);
  // 그림을 뺀 나머지는 그대로다.
  expect(source.replace(/data:image\/png;base64,[^"]+/, "/icon-192.png").replace(/data:image\/png;base64,[^"]+/, "/badge.png")).toBe(readFileSync(join(dir, "sw.js"), "utf8"));
});
