// 머메이드 그리개(web/mermaid-draw.ts)를 본 화면과 따로 묶어 내준다.
//
// mermaid 는 조각 200여 개·2.6MB 라 본 묶음에 넣으면 그림을 안 보는 사람까지 모두 받는다. 여기서는 그림이 처음 필요한 화면이
// /diagram/mermaid-draw.js 를 달라고 할 때 한 번 묶고, 화면은 그 그림에 드는 조각만 받아 간다.
// 묶는 일은 딴 프로세스에 맡긴다 — 이 프로세스에서 묶으면 상주 메모리가 160MB 튀고 10MB 남짓은 돌아오지 않는다(맡기면 3MB).
//
// 묶은 것은 상태 폴더의 diagram/<판>/ 에 두고 서버를 다시 띄워도 그대로 쓴다. 메모리에는 이름·etag 와 내준 조각의 압축본만 남긴다.
// 압축본에 따로 상한은 없다 — 조각 수가 정해져 있어 모두 내줘도 br 1MB, gz 1MB 다.
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, gzip, constants as zlibConstants } from "node:zlib";
import { encodingOf, type Encoding } from "./fonts.ts";
import { stateDir } from "./key.ts";
import { L, say } from "./text.ts";

const ENTRY = "mermaid-draw.js";
const ROOT = join(import.meta.dir, "..");
const SOURCE = join(ROOT, "web", "mermaid-draw.ts");
const ARGS = ["--target", "browser", "--minify", "--splitting", "--entry-naming", "[name].[ext]", "--chunk-naming", "[name]-[hash].[ext]"];
/** 조각의 이름과 내용 해시. 다 묶은 뒤에 적으므로, 이것이 읽히면 끝까지 묶인 폴더다. */
const INDEX = "index.json";
const TEMP = ".tmp-";
/** 이보다 오래된 임시 폴더는 묶다 만 것이다. 그 전에는 다른 서버가 지금 묶는 중일 수 있다. */
const TEMP_LEFT_MS = 60 * 60 * 1000;

type Bytes = Uint8Array<ArrayBuffer>;

interface Part {
  hash: string;
  /** 내준 압축본. 같은 조각을 동시에 달라고 해도 한 번만 압축하게 약속을 담아 둔다. */
  packed: Partial<Record<Encoding, Promise<Bytes>>>;
}

interface Bundle {
  dir: string;
  parts: Map<string, Part>;
}

/** 시험에서 바꿔 끼우는 것들. */
export interface DiagramTools {
  /** 묶은 폴더들을 두는 곳. */
  root: () => string;
  bundle: (out: string) => Promise<void>;
  compress: Record<Encoding, (raw: Bytes) => Promise<Bytes>>;
}

const brotli = promisify(brotliCompress);
const gz = promisify<Bytes, { level: number }, Buffer>(gzip);

export const TOOLS: DiagramTools = {
  root: () => join(stateDir(), "diagram"),
  bundle: async (out) => {
    // 조각 이름의 해시에는 묶는 자리에서 본 경로도 섞인다. 서버를 어디서 띄웠든 같은 이름이 나오게 자리를 정해 둔다.
    const proc = Bun.spawn([process.execPath, "build", SOURCE, "--outdir", out, ...ARGS], { cwd: ROOT, stdout: "ignore", stderr: "pipe" });
    const [code, log] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    if (code !== 0) throw new Error(log.trim() || `bun build: ${code}`);
  },
  compress: {
    br: async (raw) => new Uint8Array(await brotli(raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 9 } })),
    gzip: async (raw) => new Uint8Array(await gz(raw, { level: 9 })),
  },
};

const hashOf = (raw: Bytes): string => Bun.hash(raw).toString(16);
const readPart = async (dir: string, name: string): Promise<Bytes> => new Uint8Array(await Bun.file(join(dir, name)).arrayBuffer());

/** 묶은 결과를 정하는 것(mermaid 판, 그리개 원문, bun 판, 묶는 방법)으로 지은 폴더 이름. */
async function editionOf(): Promise<string> {
  const [pkg, source] = await Promise.all([readFile(Bun.resolveSync("mermaid/package.json", import.meta.dir), "utf8"), readFile(SOURCE, "utf8")]);
  const version = (JSON.parse(pkg) as { version: string }).version;
  const hash = createHash("sha256").update(JSON.stringify([version, Bun.version, Bun.revision, ARGS, source])).digest("hex");
  return `${version}-${hash.slice(0, 16)}`;
}

/** 묶어 둔 폴더를 연다. 없거나 목록이 깨졌으면 던진다. 조각이 성한지는 읽을 때 해시로 본다. */
async function openBundle(dir: string): Promise<Bundle> {
  const list = JSON.parse(await readFile(join(dir, INDEX), "utf8")) as Record<string, unknown>;
  const parts = new Map<string, Part>();
  for (const [name, hash] of Object.entries(list)) {
    // 이름은 그대로 파일 경로가 된다. 이 폴더 안의 조각 이름이 아니면 목록을 믿지 않는다.
    if (!/^\w[\w.-]*\.js$/.test(name) || typeof hash !== "string") throw new Error(`bad index: ${name}`);
    parts.set(name, { hash, packed: {} });
  }
  if (!parts.has(ENTRY)) throw new Error("bad index: no entry");
  return { dir, parts };
}

/** 다 묶은 임시 폴더를 제 이름으로 옮긴다. 그사이 다른 서버가 먼저 넣었으면 그것을 쓰고, fresh 면 있던 것을 밀어낸다. */
async function settle(out: string, dir: string, fresh: boolean): Promise<Bundle> {
  for (let tries = 1; ; tries++) {
    try {
      await rename(out, dir);
      return await openBundle(dir);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if ((code !== "ENOTEMPTY" && code !== "EEXIST" && code !== "ENOTDIR") || tries === 3) throw e;
    }
    if (!fresh) {
      const theirs = await openBundle(dir).catch(() => undefined);
      if (theirs) return theirs;
    }
    // 읽던 쪽이 반쯤 지워진 폴더를 보지 않게, 지우기 전에 이름부터 바꾼다.
    const old = `${out}-old`;
    await rename(dir, old).catch(() => {});
    await rm(old, { recursive: true, force: true });
  }
}

/** 이름이 다른 옛 판과 묶다 만 임시 폴더를 지운다. */
async function sweep(root: string, keep: string): Promise<void> {
  for (const name of await readdir(root)) {
    if (name === keep) continue;
    const path = join(root, name);
    if (name.startsWith(TEMP) && Date.now() - (await stat(path)).mtimeMs < TEMP_LEFT_MS) continue;
    await rm(path, { recursive: true, force: true });
  }
}

async function build(tools: DiagramTools, edition: string, fresh: boolean): Promise<Bundle> {
  const root = tools.root();
  await mkdir(root, { recursive: true, mode: 0o700 });
  const out = await mkdtemp(join(root, TEMP));
  try {
    await tools.bundle(out);
    const list: Record<string, string> = {};
    for (const name of await readdir(out)) list[name] = hashOf(await readPart(out, name));
    await writeFile(join(out, INDEX), JSON.stringify(list));
    const made = await settle(out, join(root, edition), fresh);
    await sweep(root, edition).catch(() => {});
    return made;
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}

async function load(tools: DiagramTools, fresh: boolean): Promise<Bundle> {
  const edition = await editionOf();
  const kept = fresh ? undefined : await openBundle(join(tools.root(), edition)).catch(() => undefined);
  return kept ?? build(tools, edition, fresh);
}

async function rawOf(bundle: Bundle, name: string, part: Part): Promise<Bytes> {
  const raw = await readPart(bundle.dir, name);
  if (hashOf(raw) !== part.hash) throw new Error(`broken part: ${name}`);
  return raw;
}

function bodyOf(tools: DiagramTools, bundle: Bundle, name: string, part: Part, encoding: Encoding | undefined): Promise<Bytes> {
  if (!encoding) return rawOf(bundle, name, part);
  return (part.packed[encoding] ??= rawOf(bundle, name, part)
    .then(tools.compress[encoding])
    .catch((e) => {
      delete part.packed[encoding];
      throw e;
    }));
}

/** /diagram/* — 화면 코드와 마찬가지로 비밀이 아니라 열쇠를 요구하지 않는다(import 에는 열쇠를 실을 수 없다). */
export function diagramRoutes(tools: DiagramTools = TOOLS): Record<string, { GET: (req: Request) => Promise<Response> }> {
  let current: Promise<Bundle> | undefined;

  const answer = async (req: Request, bundle: Bundle): Promise<Response> => {
    const name = new URL(req.url).pathname.slice("/diagram/".length);
    const part = bundle.parts.get(name);
    if (!part) return new Response("no such file", { status: 404, headers: { "cache-control": "no-store" } });
    const headers: Record<string, string> = {
      "content-type": "text/javascript; charset=utf-8",
      "x-content-type-options": "nosniff",
      // 조각은 이름에 내용의 해시가 들어 있다. 첫 파일만 이름이 늘 같아 매번 확인하게 한다.
      "cache-control": name === ENTRY ? "no-cache" : "public, max-age=31536000, immutable",
      etag: `"${part.hash}"`,
      vary: "accept-encoding",
    };
    if (req.headers.get("if-none-match") === headers.etag) return new Response(null, { status: 304, headers });
    const encoding = encodingOf(req);
    const body = await bodyOf(tools, bundle, name, part, encoding);
    return new Response(body, { headers: encoding ? { ...headers, "content-encoding": encoding } : headers });
  };

  return {
    "/diagram/*": {
      GET: async (req) => {
        let using = (current ??= load(tools, false));
        try {
          const bundle = await using;
          try {
            return await answer(req, bundle);
          } catch {
            // 폴더가 그사이 지워졌거나 깨졌다. 한 번만 새로 묶어 본다. 함께 실패한 요청들은 그 하나를 같이 기다린다.
            if (current === using) current = undefined;
            using = current ??= load(tools, true);
            return await answer(req, await using);
          }
        } catch (e) {
          // 다음에 받으러 올 때 다시 묶어 본다.
          if (current === using) current = undefined;
          console.error(say(L("그림 그리개를 내주지 못했습니다:", "Could not serve the diagram renderer:")), (e as Error).message);
          return new Response("diagram renderer unavailable", { status: 503, headers: { "cache-control": "no-store" } });
        }
      },
    },
  };
}
