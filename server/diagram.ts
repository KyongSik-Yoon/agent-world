// 머메이드 그리개(web/mermaid-draw.ts)를 본 화면과 따로 묶어 내준다.
//
// mermaid 는 조각 200여 개·2.6MB 라 본 묶음에 넣으면 그림을 안 보는 사람까지 모두 받는다. 여기서는 그림이 처음 필요한 화면이
// /diagram/mermaid-draw.js 를 달라고 할 때 한 번 묶고, 화면은 그 그림에 드는 조각만 받아 간다.
// 묶는 일은 딴 프로세스에 맡긴다 — 이 프로세스에서 묶으면 상주 메모리가 160MB 튀고 10MB 남짓은 돌아오지 않는다(맡기면 3MB).
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, constants as zlibConstants } from "node:zlib";
import { packed } from "./fonts.ts";
import { L, say } from "./text.ts";

const ENTRY = "mermaid-draw.js";

interface Part {
  raw: Uint8Array<ArrayBuffer>;
  headers: Record<string, string>;
  /** 처음 받으러 올 때 압축해 둔다. 거의 모든 조각은 아무도 찾지 않는다. */
  br?: Uint8Array<ArrayBuffer>;
  gz?: Uint8Array<ArrayBuffer>;
}

let parts: Promise<Map<string, Part>> | undefined;

async function build(): Promise<Map<string, Part>> {
  const out = await mkdtemp(join(tmpdir(), "agent-world-diagram-"));
  try {
    const entry = join(import.meta.dir, "..", "web", "mermaid-draw.ts");
    const args = ["--outdir", out, "--target", "browser", "--minify", "--splitting", "--entry-naming", "[name].[ext]", "--chunk-naming", "[name]-[hash].[ext]"];
    const proc = Bun.spawn([process.execPath, "build", entry, ...args], { stdout: "ignore", stderr: "pipe" });
    const [code, log] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    if (code !== 0) throw new Error(log.trim() || `bun build: ${code}`);
    const made = new Map<string, Part>();
    for (const name of await readdir(out)) {
      const raw = new Uint8Array(await Bun.file(join(out, name)).arrayBuffer());
      made.set(name, {
        raw,
        headers: {
          "content-type": "text/javascript; charset=utf-8",
          "x-content-type-options": "nosniff",
          // 조각은 이름에 내용의 해시가 들어 있다. 첫 파일만 이름이 늘 같아 매번 확인하게 한다.
          "cache-control": name === ENTRY ? "no-cache" : "public, max-age=31536000, immutable",
          etag: `"${Bun.hash(raw).toString(16)}"`,
          vary: "accept-encoding",
        },
      });
    }
    return made;
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}

/** /diagram/* — 화면 코드와 마찬가지로 비밀이 아니라 열쇠를 요구하지 않는다(import 에는 열쇠를 실을 수 없다). */
export function diagramRoutes(): Record<string, { GET: (req: Request) => Promise<Response> }> {
  return {
    "/diagram/*": {
      GET: async (req) => {
        let all: Map<string, Part>;
        try {
          all = await (parts ??= build());
        } catch (e) {
          // 다음에 받으러 올 때 다시 묶어 본다.
          parts = undefined;
          console.error(say(L("그림 그리개를 묶지 못했습니다:", "Could not bundle the diagram renderer:")), (e as Error).message);
          return new Response("diagram renderer unavailable", { status: 503, headers: { "cache-control": "no-store" } });
        }
        const part = all.get(new URL(req.url).pathname.slice("/diagram/".length));
        if (!part) return new Response("no such file", { status: 404, headers: { "cache-control": "no-store" } });
        part.br ??= new Uint8Array(brotliCompressSync(part.raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 9 } }));
        part.gz ??= Bun.gzipSync(part.raw, { level: 9 });
        return packed(req, { br: part.br, gz: part.gz, headers: part.headers }, () => part.raw);
      },
    },
  };
}
