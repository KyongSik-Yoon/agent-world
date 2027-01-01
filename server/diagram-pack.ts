// 머메이드 그리개를 묶고 압축까지 끝내는 일. server/diagram.ts 가 아이 프로세스로 띄운다: bun diagram-pack.ts <넣을 폴더>
//
// 여기서 다 끝내 두면 서버는 파일을 그대로 내주기만 한다. 서버에서 묶거나 압축하면 그때 쓴 메모리가 돌아오지 않는다.
// 이 파일의 원문도 캐시 폴더의 이름에 들어간다 — 묶는 법을 고치면 저절로 다시 묶인다.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { brotliCompressSync, constants as zlibConstants } from "node:zlib";

/** 조각 하나의 내용 해시와 파일 크기(원본, .br, .gz). 크기는 내주기 전에 파일이 성한지 보는 데 쓴다. */
export interface PartInfo {
  hash: string;
  raw: number;
  br: number;
  gz: number;
}

/** 조각 이름 → 정보. 맨 끝에 적으므로, 이것이 읽히면 끝까지 만들어진 폴더다. */
export const INDEX = "index.json";

/**
 * 폴더에 든 조각마다 .br 과 .gz 를 곁에 두고 목록을 적는다. 하나씩 차례로 한다 — 이 프로세스는 이 일만 하니 멈춰도 되고,
 * 작은 조각 200여 개를 여러 스레드에 나누면 걸리는 시간은 비슷한데 CPU 를 두 배 넘게 쓴다.
 */
export function pack(out: string): void {
  const list: Record<string, PartInfo> = {};
  for (const name of readdirSync(out)) {
    const path = join(out, name);
    const raw = new Uint8Array(readFileSync(path));
    const br = brotliCompressSync(raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 9 } });
    const gz = Bun.gzipSync(raw, { level: 9 });
    writeFileSync(`${path}.br`, br);
    writeFileSync(`${path}.gz`, gz);
    list[name] = { hash: Bun.hash(raw).toString(16), raw: raw.length, br: br.length, gz: gz.length };
  }
  writeFileSync(join(out, INDEX), JSON.stringify(list));
}

if (import.meta.main) {
  const out = process.argv[2]!;
  await Bun.build({
    entrypoints: [join(import.meta.dir, "..", "web", "mermaid-draw.ts")],
    outdir: out,
    target: "browser",
    minify: true,
    splitting: true,
    naming: { entry: "[name].[ext]", chunk: "[name]-[hash].[ext]" },
  });
  pack(out);
}
