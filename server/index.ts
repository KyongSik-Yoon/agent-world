// Agent World 서버. 루프백에만 묶이고, 브라우저에는 스냅샷을 SSE 로 밀어 준다.
//
// 이 서버는 에이전트 로그의 요약과 터미널 화면을 내보내고, 에이전트에게 글자를 넣을 수도 있다.
// 그래서 127.0.0.1 밖으로는 열지 않고, Host 와 Origin 을 확인해 다른 사이트가 브라우저를 거쳐
// 읽어 가거나 조작하는 길을 막는다. 조작을 아예 끄려면 AGENT_WORLD_READONLY=1 로 띄운다.
import { unlinkSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { brotliCompressSync, constants as zlibConstants } from "node:zlib";

import index from "../web/index.html";
import allIndex from "../web/all.html";
import { FILTER_KINDS, TOOL_CATEGORIES, type ActivityFilter, type ToolCategory } from "../shared/activity.ts";
import type { ActivityKind, WorldSnapshot } from "../shared/types.ts";
import { recoverAgySettings } from "./agymodel.ts";
import { controlRoutes } from "./control.ts";
import { diagramRoutes } from "./diagram.ts";
import { fontRoutes } from "./fonts.ts";
import { termFontRoutes } from "./termfont.ts";
import { MAX_FILE_BYTES } from "./files.ts";
import { herdrAlive, herdrFocus, herdrScreen, herdrSessionName, herdrSessionTag, herdrSocketPath } from "./herdr.ts";
import { raiseHerdrWindow } from "./raise.ts";
import { addressFile, isOurs, type Address } from "./address.ts";
import { createRelay } from "./all.ts";
import { asAwayReport, recordAway } from "./away.ts";
import { asSlowTermReport, recordSlowTerm } from "./slowterm.ts";
import pkg from "../package.json";
import { MR_ID } from "../shared/mr-ref.ts";
import { accessKey, keyMatches, keyedUrl, proofOf, writePrivate } from "./key.ts";
import { ProjectReporter, ProjectStore, projectRoutes, type ControlBridge } from "./projects.ts";
import { Pusher, asTarget, pushPublicKey } from "./push.ts";
import { L, defaultLang, langOf, say } from "./text.ts";
import { parseKeepaliveMs, shouldSendKeepalive } from "./keepalive.ts";
import { FullStreamTracker, parseStreamMode, type StreamMode, WatchStreamTracker } from "./watch-stream.ts";
import { workerSource } from "./worker.ts";
import { World } from "./world.ts";

const NO_PANE = L("그 pane 은 지금 herdr 에 없습니다.", "That pane no longer exists in herdr.");
const NO_REVIEW = L("마지막 턴에 남은 리뷰 보고가 없습니다.", "There is no review report from the last turn.");
const NO_ARTIFACT = L("읽을 아티팩트가 없습니다.", "There is no artifact to read.");
const NO_DIFF = L("git 저장소가 아니라 읽을 변경이 없습니다.", "This folder is not a git repository, so there are no changes to read.");
/** 화면이 고른 변경: 0 은 폴더의 것, n 은 읽고 있는 MR n, -n 은 MR n 말고 폴더의 것(diff.ts readDiff). */
const pickOf = (params: URLSearchParams): number | undefined => (/^-?\d{1,9}$/.test(params.get("mr") ?? "") ? Number(params.get("mr")) : undefined);
/**
 * explicit=1 이면 mr 은 사람이 글에서 눌러 고른 번호다 — 세션이 읽는 MR 이 아니어도 읽는다. 원격과 git 에 넘길 값이라 번호가 아니면 받지 않는다.
 * 창이 스스로 다시 묻는 것(have)은 원격에서 받아 오지 않는다. explicit 이 아니면 undefined.
 */
const explicitOf = (params: URLSearchParams): { fetch: boolean } | "bad" | undefined =>
  params.get("explicit") !== "1" ? undefined : MR_ID.test(params.get("mr") ?? "") ? { fetch: !params.has("have") } : "bad";
const BAD_MR = L("MR 번호가 올바르지 않습니다.", "That is not a valid MR number.");
const NO_DIFF_FILE = L("이 파일의 나머지 줄은 읽을 수 없습니다.", "The rest of this file cannot be read.");
const NO_DOC = L("읽을 문서가 없습니다.", "There is no document to read.");
const NO_PLAN = L("승인을 기다리는 플랜이 없습니다.", "There is no plan waiting for approval.");
const NO_ACTIVITY = L("그 활동은 이제 로그에서 찾을 수 없습니다.", "That activity can no longer be found in the log.");

/** 포트를 직접 정해 줬는지. 정해 줬으면 그 포트만 쓰고, 아니면 이 herdr 세션의 자리부터 빈 포트를 찾는다. */
const PORT_GIVEN = Boolean(process.env.AGENT_WORLD_PORT);
const PORT = Number(process.env.AGENT_WORLD_PORT || sessionPort());
/** 제 포트가 차 있을 때 더 찾아보는 자리 수. */
const PORT_TRIES = 10;

/**
 * 이 herdr 세션의 포트. 기본 세션은 늘 4780 이고, 이름 붙은 세션은 소켓 경로에서 정해지는 4781~4879 의 한 자리다.
 * 띄운 순서로 정하면(먼저 뜬 쪽이 4780) 재부팅 뒤 순서가 바뀔 때 같은 주소가 다른 세션을 보여 준다 —
 * 북마크와 tailnet 주소가 가리키는 세션이 달라지지 않게, 세션이 같으면 포트도 같게 한다.
 */
function sessionPort(): number {
  const tag = herdrSessionTag();
  return tag ? 4781 + (Number.parseInt(tag.slice(0, 6), 16) % 99) : 4780;
}
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error(say(L(`AGENT_WORLD_PORT 가 포트 번호가 아닙니다: ${process.env.AGENT_WORLD_PORT}`, `AGENT_WORLD_PORT is not a port number: ${process.env.AGENT_WORLD_PORT}`)));
  process.exit(1);
}
const TICK_MS = 1000;
const HEARTBEAT_CHECK_MS = 5_000;
const IDLE_TICK_MS = 15_000;
/** 새로 붙은 브라우저에 바로 건네도 되는 스냅샷의 나이. 이보다 묵었으면 새로 만들어 보낸다. */
const FRESH_MS = 2_500;

const READONLY = process.env.AGENT_WORLD_READONLY === "1";
const DEV = process.env.AGENT_WORLD_DEV === "1";

// 앞 서버가 agy 의 기본 모델을 되돌리기 전에 죽었으면 이어서 되돌린다.
if (!READONLY) void recoverAgySettings();
const world = new World(!READONLY, process.env.AGENT_WORLD_OUTSIDE === "1");
const projectStore = new ProjectStore();
void projectStore.load();
world.setProjectsProvider(() => projectStore.list());
let controlBridge: ControlBridge | undefined;
const projectReporter = new ProjectReporter(projectStore, async (paneId, text) => {
  if (controlBridge) await controlBridge.sendPrompt(paneId, text);
});
/** 화면을 닫아 둔 브라우저에 보내는 알림. 구독이 없으면 아무 일도 하지 않는다. */
const pusher = new Pusher(READONLY, (id) => world.planText(id), (paneId) => world.askCard(paneId));
void pusher.load();
/** 다른 PC 의 월드까지 모아 보여 주는 전체 보기의 중계(AGENT_WORLD_WORLDS 를 줬을 때만). */
const relay = createRelay();
/** 이 월드의 화면에서 돌아갈 전체 보기의 주소(AGENT_WORLD_ALL). 화면이 이 주소로 열쇠를 실어 보내므로 설정으로만 받는다. */
const ALL_URL = (() => {
  const given = process.env.AGENT_WORLD_ALL?.trim();
  if (!given) return undefined;
  try {
    const url = new URL(given);
    if (url.protocol === "http:" || url.protocol === "https:") return url.href;
  } catch {
    // 아래에서 알린다.
  }
  console.error(say(L(`AGENT_WORLD_ALL 이 주소가 아닙니다: ${given}`, `AGENT_WORLD_ALL is not a URL: ${given}`)));
  return undefined;
})();
const encoder = new TextEncoder();
const KEEPALIVE = encoder.encode(": keepalive\n\n");
type Client = ReadableStreamDefaultController<Uint8Array>;
interface ClientState {
  /** 전체 스냅샷을 한 번 받았는지 — 받은 화면에는 바뀐 것만 보낸다. */
  primed: boolean;
  /** 클라이언트가 요청한 스트림 모드(`full`: 웹 UI·상세, `watch`: 자비스 보고 모드 경량 스트림). */
  mode: StreamMode;
  /** 클라이언트가 요청한 keepalive 간격(ms). 기본 15초, 모바일 절전 클라이언트는 45~90초 등. */
  keepaliveMs: number;
  /** 마지막으로 프레임 또는 keepalive 를 보낸 시각(ms). */
  lastSentAt: number;
  /** 스트림이 종료·제거될 때 abort 리스너 등 외부 핸들을 정리한다. */
  cleanup?: () => void;
}
/** 붙어 있는 화면들. */
const clients = new Map<Client, ClientState>();
let latest: WorldSnapshot | undefined;
let ticking = false;
/** `mode=full` SSE 구독자용 증분 상태 추적기. */
const fullTracker = new FullStreamTracker();
/** `mode=watch` 경량 스트림 구독자용 증분 상태 추적기. */
const watchTracker = new WatchStreamTracker();

function removeClient(client: Client): void {
  const state = clients.get(client);
  if (!state) return;
  clients.delete(client);
  state.cleanup?.();
  let hasFull = false;
  let hasWatch = false;
  for (const state of clients.values()) {
    if (state.mode === "watch") hasWatch = true;
    else hasFull = true;
  }
  if (!hasFull) fullTracker.clear();
  if (!hasWatch) watchTracker.clear();
}

function frame(snapshot: unknown): Uint8Array {
  return encoder.encode(`data: ${JSON.stringify(snapshot)}\n\n`);
}

function send(client: Client, bytes: Uint8Array, now = Date.now()): void {
  try {
    client.enqueue(bytes);
    const state = clients.get(client);
    if (state) state.lastSentAt = now;
  } catch {
    removeClient(client);
  }
}

function sendKeepalives(): void {
  if (clients.size === 0) return;
  const now = Date.now();
  for (const [client, state] of clients) {
    if (shouldSendKeepalive(state.lastSentAt, now, state.keepaliveMs)) {
      send(client, KEEPALIVE, now);
    }
  }
}

/**
 * 새 스냅샷을 내보낸다. 처음 붙은 화면에는 전체를, 이미 전체를 받은 화면에는 달라진 에이전트만 보낸다 —
 * 에이전트 하나가 일하는 동안 매초 스냅샷 전체(수십 KB)를 다시 보내지 않게.
 * `mode=watch` 클라이언트는 별도 경량 투영(`watchTracker`)으로 diff 해 작업 중 불필요한 패치를 보내지 않는다.
 */
function publish(snapshot: WorldSnapshot): boolean {
  if (clients.size === 0) return false;
  let hasFull = false;
  let hasPrimedFull = false;
  let hasWatch = false;
  let hasPrimedWatch = false;
  let hasUnprimedWatch = false;
  for (const state of clients.values()) {
    if (state.mode === "watch") {
      hasWatch = true;
      if (state.primed) hasPrimedWatch = true;
      else hasUnprimedWatch = true;
    } else {
      hasFull = true;
      if (state.primed) hasPrimedFull = true;
    }
  }

  let fullDirty = false;
  let fullBytes: Uint8Array | undefined;
  let fullPatchBytes: Uint8Array | undefined;
  if (hasFull) {
    const diff = fullTracker.diff(snapshot, hasPrimedFull);
    fullDirty = diff.dirty;
    for (const [client, state] of clients) {
      if (state.mode !== "full") continue;
      if (!state.primed) {
        send(client, (fullBytes ??= frame(snapshot)));
        if (clients.has(client)) state.primed = true;
      } else if (diff.dirty && diff.patch) {
        fullPatchBytes ??= encoder.encode(`event: patch\ndata: ${JSON.stringify(diff.patch)}\n\n`);
        send(client, fullPatchBytes);
      }
    }
  }

  let watchDirty = false;
  if (hasWatch) {
    const diff = watchTracker.diff(snapshot, hasPrimedWatch, hasUnprimedWatch);
    watchDirty = diff.dirty;
    let watchSnapshotBytes: Uint8Array | undefined;
    let watchPatchBytes: Uint8Array | undefined;
    for (const [client, state] of clients) {
      if (state.mode !== "watch") continue;
      if (!state.primed) {
        send(client, (watchSnapshotBytes ??= frame(diff.snapshot!)));
        if (clients.has(client)) state.primed = true;
      } else if (diff.dirty) {
        watchPatchBytes ??= encoder.encode(`event: patch\ndata: ${JSON.stringify(diff.patch)}\n\n`);
        send(client, watchPatchBytes);
      }
    }
  }

  return fullDirty || watchDirty;
}

let again = false;

/** 가장 최근에 만든 스냅샷을 만들기 시작한 때. */
let madeFrom = 0;

/** 부른 뒤에 읽은 스냅샷. 이미 만들던 것은 부르기 전의 상태일 수 있어 다음 것을 기다린다. 만들지 못했으면 undefined. */
async function freshSnapshot(): Promise<WorldSnapshot | undefined> {
  const from = performance.now();
  for (const until = from + 8000; performance.now() < until; await Bun.sleep(50)) {
    await tick(true);
    if (madeFrom >= from) return latest ?? undefined;
  }
  return undefined;
}

async function tick(force = false): Promise<void> {
  // 만드는 중에 조작이 끝났으면, 그 결과가 빠지지 않도록 끝난 뒤 한 번 더 만든다.
  if (ticking) {
    again ||= force;
    return;
  }
  const watching = clients.size > 0 || Boolean(relay?.watching());
  // 보는 사람이 없으면 드문드문만 만든다 — 상태가 바뀐 시각을 크게 놓치지 않을 만큼만.
  if (!force && !watching && Date.now() - (latest?.at ?? 0) < IDLE_TICK_MS) return;
  ticking = true;
  const from = performance.now();
  try {
    const active = watching || pusher.hasSubscribers();
    const snapshot = await world.snapshot(active);
    latest = snapshot;
    madeFrom = from;
    // 달라진 것이 없으면 아무것도 보내지 않는다 — 조용한 동안에는 브라우저가 아무 일도 하지 않는다.
    publish(snapshot);
    if (relay) relay.update(snapshot);
    pusher.observe(snapshot);
    if (!READONLY) projectReporter.observe(snapshot);
  } catch (e) {
    console.error(say(L("스냅샷 실패:", "Snapshot failed:")), e);
  } finally {
    ticking = false;
    if (again) {
      again = false;
      void tick(true);
    }
  }
}

setInterval(() => void tick(), TICK_MS);
setInterval(() => sendKeepalives(), HEARTBEAT_CHECK_MS);

/**
 * 화면 문서에 붙이는 지킴 머리말.
 *
 * 이 화면에서 스크립트가 돌면 곧 터미널에 글자를 넣을 수 있다. 화면 코드는 에이전트가 쓴 글을 노드로만 만들어 넣지만
 * (innerHTML 을 쓰지 않는다), 그 한 겹이 뚫려도 넣은 스크립트가 돌지 못하게 한 겹을 더 둔다: 제 출처의 스크립트만 돌리고,
 * 다른 곳으로는 아무것도 보내지 못하며, 다른 사이트가 이 화면을 틀 안에 넣어 클릭을 가로채지 못한다.
 * 개발 모드에서는 Bun 이 고친 코드를 밀어 넣는 길과 부딪혀 붙이지 않는다.
 */
const PAGE_GUARDS: Record<string, string> = {
  "content-security-policy": [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    "connect-src 'self'",
    "manifest-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; "),
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cross-origin-opener-policy": "same-origin",
};

/**
 * 화면을 한 번 묶어, 파일마다 압축본까지 만들어 둔다.
 *
 * 묶은 스크립트는 700KB 쯤인데 압축하면 그 1/4 이다. 이 PC 에서 열 때는 차이가 없지만, tailnet 너머의 휴대폰에서
 * 처음 열 때는 그만큼이 기다리는 시간이다(tailscale serve 는 압축해 주지 않는다).
 */
/** 지금 내주는 화면의 판. 문서에는 스크립트와 스타일의 해시 이름이 적혀 있어, 무엇이 바뀌든 이 값이 바뀐다. 개발 중에는 없다. */
let pageBuild: string | undefined;

async function bundledPage(): Promise<Record<string, { GET: (req: Request) => Response }>> {
  // 화면은 둘이다: 월드(index.html)와, 여러 PC 를 모아 보는 전체 보기(all.html → /all). 전체 보기는 three 를 끌어오지 않는다.
  const built = await Bun.build({ entrypoints: ["index.html", "all.html"].map((name) => join(import.meta.dir, "..", "web", name)), minify: true });
  if (!built.success) {
    console.error(say(L("화면을 묶지 못했습니다:", "Could not bundle the page:")), built.logs.join("\n"));
    process.exit(1);
  }
  const routes: Record<string, { GET: (req: Request) => Response }> = {};
  for (const out of built.outputs) {
    const isPage = out.path.endsWith(".html");
    // 문서에 서버의 기본 말을 적어 준다 — 화면은 따로 고른 말이 없을 때 이것을 따른다.
    const raw = isPage ? new TextEncoder().encode((await out.text()).replace(/<html lang="[^"]*"/, `<html lang="${defaultLang()}"`)) : new Uint8Array(await out.arrayBuffer());
    const br = new Uint8Array(brotliCompressSync(raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 9 } }));
    const gz = Bun.gzipSync(raw, { level: 9 });
    const base: Record<string, string> = {
      "content-type": out.type,
      "x-content-type-options": "nosniff",
      ...(isPage ? PAGE_GUARDS : {}),
      vary: "accept-encoding",
      // 스크립트와 스타일은 이름에 내용의 해시가 들어 있어 영영 묵혀도 된다. 문서는 매번 확인하게 한다.
      "cache-control": isPage ? "no-cache" : "public, max-age=31536000, immutable",
      etag: `"${Bun.hash(raw).toString(16)}"`,
    };
    const isAll = isPage && basename(out.path) === "all.html";
    if (isPage && !isAll) pageBuild = base.etag;
    routes[isAll ? "/all" : isPage ? "/" : `/${basename(out.path)}`] = {
      GET: (req) => {
        if (req.headers.get("if-none-match") === base.etag) return new Response(null, { status: 304, headers: base });
        const accepts = req.headers.get("accept-encoding") ?? "";
        if (/\bbr\b/.test(accepts)) return new Response(br, { headers: { ...base, "content-encoding": "br" } });
        if (/\bgzip\b/.test(accepts)) return new Response(gz, { headers: { ...base, "content-encoding": "gzip" } });
        return new Response(raw, { headers: base });
      },
    };
  }
  return routes;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });
}

/** 실제로 묶인 포트. 기본 포트가 차 있으면 PORT 와 다를 수 있다. */
let port = PORT;
const loopback = (host: string): boolean => host === `127.0.0.1:${port}` || host === `localhost:${port}` || host === `[::1]:${port}`;

// 다른 기기에서 쓰려고 `tailscale serve` 로 내보낼 때 그 주소를 적는다(예: `host.tailnet.ts.net:4780`).
// 이 이름으로 온 요청은 tailscale 이 붙여 주는 사용자 표시가 이 PC 의 주인과 같을 때만 받는다 —
// 같은 tailnet 의 다른 사람이나 태그 기기는 통과하지 못한다.
const TAILNET_HOSTS = new Set(
  (process.env.AGENT_WORLD_TRUST_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean),
);

let owner: Promise<string | null> | undefined;
let ownerAskedAt = 0;
/** 계정을 알아내지 못했을 때 다시 물어보기까지의 간격. */
const OWNER_RETRY_MS = 30_000;

/** 이 PC 를 tailnet 에 올린 계정. 알아내지 못하면 null — 그러면 tailnet 으로 온 요청은 모두 거절된다. */
function tailnetOwner(): Promise<string | null> {
  if (owner && Date.now() - ownerAskedAt < OWNER_RETRY_MS) return owner;
  const asked = (async () => {
    try {
      const proc = Bun.spawn(["tailscale", "status", "--json"], { stdout: "pipe", stderr: "ignore", timeout: 5000 });
      const status = (await new Response(proc.stdout).json()) as { Self?: { UserID?: number }; User?: Record<string, { LoginName?: string }> };
      return status.User?.[String(status.Self?.UserID)]?.LoginName ?? null;
    } catch (e) {
      console.error(
        say(L("tailscale 에서 이 PC 의 계정을 알아내지 못했습니다(tailnet 으로 온 요청은 거절됩니다):", "Could not find this machine's tailscale account (requests arriving over the tailnet are refused):")),
        (e as Error).message,
      );
      return null;
    }
  })();
  owner = asked;
  ownerAskedAt = Date.now();
  // 알아낸 답은 계속 쓴다. 못 알아낸 답만(서버를 띄울 때 tailscale 이 아직 안 떠 있었을 수 있다) 조금 뒤에 다시 묻는다.
  void asked.then((login) => {
    if (login !== null && owner === asked) ownerAskedAt = Number.POSITIVE_INFINITY;
  });
  return owner;
}

/**
 * 이 서버가 불리는 주소들. 전체 보기는 이 월드를 제 설정에 적힌 주소(보통 tailnet 주소)로 알고 있는데, 화면은 다른
 * 주소(localhost)로 열려 있을 수 있다. "전체 보기로" 단추가 열쇠와 함께 이 주소들을 다 실어 보내 어느 쪽으로 적혀 있든 맞게 한다.
 */
function ownOrigins(): string[] {
  return [...[...TAILNET_HOSTS].map((host) => `https://${host}`), `http://127.0.0.1:${port}`, `http://localhost:${port}`];
}

/** 믿을 수 있는 이름으로 들어온 요청인지, 그리고 다른 출처의 페이지가 보낸 것은 아닌지. */
async function trusted(req: Request): Promise<boolean> {
  const host = (req.headers.get("host") ?? "").toLowerCase();
  // tailscale serve 같은 앞단을 거친 요청은 모두 루프백으로 들어오고 Host 는 보낸 쪽이 적는다. 그래서 Host 가 루프백이라는
  // 것만으로는 "이 PC 의 브라우저"라고 할 수 없다 — 앞단이 붙이는 머리말이 있으면 tailnet 으로 온 요청으로 다룬다.
  if (TAILNET_HOSTS.has(host) || proxied(req)) {
    if (!TAILNET_HOSTS.has(host) || req.headers.has("tailscale-funnel-request")) return false;
    const login = req.headers.get("tailscale-user-login");
    if (!login || login !== (await tailnetOwner())) return false;
  } else if (!loopback(host)) return false;
  // 다른 사이트의 페이지가 <img> 나 no-cors fetch 로 보낸 GET 은 답을 읽지는 못해도 herdr 를 읽는 흐름을 열어 둘 수 있다.
  // 브라우저는 그런 요청에 출처 관계를 적어 보낸다 — 이 화면이 보낸 것(same-origin)과 주소창에서 연 것(none)만 받는다.
  const site = req.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin" && site !== "none") return false;
  const origin = req.headers.get("origin");
  if (origin === null) return req.method === "GET";
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

/** 앞단(되받아 넘기는 프록시)을 거쳐 온 요청인지. tailscale serve 는 X-Forwarded-* 를 늘 붙이고, 보낸 쪽이 뗄 수 없다. */
function proxied(req: Request): boolean {
  for (const name of req.headers.keys()) if (name.startsWith("x-forwarded-") || name === "forwarded" || name.startsWith("tailscale-")) return true;
  return false;
}

/** 이 요청이 열쇠를 가져왔는지. 머리말로 받고, 머리말을 달 수 없는 EventSource 는 주소의 k 로 받는다. */
function keyed(req: Request): boolean {
  return keyMatches(req.headers.get("x-agent-world-key") ?? new URL(req.url).searchParams.get("k"), KEY);
}

function guarded(handler: (req: Request) => Response | Promise<Response>) {
  return async (req: Request) => {
    if (!(await trusted(req))) return json({ error: "forbidden" }, 403);
    if (!keyed(req)) return json({ error: say(L("접속 열쇠가 없거나 맞지 않습니다.", "The access key is missing or wrong."), langOf(req)), code: "key" }, 401);
    return handler(req);
  };
}

/** 이 서버가 무엇에 붙어 있는지. 같은 포트를 두고 만난 다른 Agent World 가 서로를 알아보는 데 쓴다. */
interface Identity {
  app: "agent-world";
  socket: string;
  readonly: boolean;
}
const identity: Identity = { app: "agent-world", socket: resolve(herdrSocketPath()), readonly: READONLY };

/** 접속 열쇠. 모든 /api 요청이 이것을 가져와야 한다(server/key.ts). */
const KEY = await accessKey();

/**
 * 지금 어느 주소에 떠 있는지를 상태 폴더에 적어 둔다. 서버를 herdr 가 대신 띄우면(플러그인) 이 출력은 아무도 보지
 * 않으므로, 주소를 열어 주는 쪽(`bun run url`)이 읽을 곳이 있어야 한다. 끝날 때 지운다.
 */
async function announce(at: number): Promise<void> {
  const path = addressFile(READONLY);
  try {
    const address: Address = { url: `http://127.0.0.1:${at}`, port: at, pid: process.pid, socket: identity.socket, session: herdrSessionName() ?? null, readonly: READONLY };
    await writePrivate(path, `${JSON.stringify(address)}\n`);
  } catch (e) {
    console.error(say(L("주소를 적어 두지 못했습니다:", "Could not record the address:")), (e as Error).message);
    return;
  }
  const forget = (): void => {
    try {
      unlinkSync(path);
    } catch {
      // 이미 없으면 그만이다.
    }
  };
  process.on("exit", forget);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => process.exit(0));
}

/** herdr 세션이 사라진 것을 몇 번 거푸 본 뒤에 내려가는지와, 그 사이 간격. herdr 를 다시 띄우는 데 걸리는 몇 초는 넘긴다. */
const HERDR_GONE_CHECKS = 6;
const HERDR_CHECK_MS = 10_000;

/**
 * 플러그인으로 띄운 서버는 제 herdr 세션과 함께 끝난다. 떼어 띄운 서버라 herdr 가 내려가도 신호를 받지 못하고,
 * 그대로 두면 사라진 세션의 서버가 포트와 옛 플러그인 코드를 쥔 채 남는다. HERDR_SOCKET_PATH 를 주어 띄운 서버(시험용
 * aw-test 세션·가상 herdr 에 붙인 것)도 그렇다 — 시험 세션이 끄는 것을 잊으면 포트를 쥔 채 남아 고아가 쌓였다. 소켓을
 * 주지 않고 직접 띄운 서버(`bun start`)는 herdr 가 꺼져 있어도 로그로 찾은 세션을 보여 주는 쓸모가 있어 이 일을 하지 않는다. 사라진 것을 1분 동안 거푸 볼 때만 끝내므로,
 * 그 안에 herdr 가 다시 뜨면 서버는 남고 herdr 의 시작 명령은 이 서버를 그대로 쓴다.
 */
function followHerdr(): void {
  let gone = 0;
  setInterval(async () => {
    gone = (await herdrAlive()) ? 0 : gone + 1;
    if (gone < HERDR_GONE_CHECKS) return;
    console.log(say(L(`herdr 세션이 사라져 Agent World 를 끕니다(${identity.socket}).`, `The herdr session is gone; stopping Agent World (${identity.socket}).`)));
    process.exit(0);
  }, HERDR_CHECK_MS).unref();
}

/**
 * 그 포트에 떠 있는 것이 이 사용자의 Agent World 면 그 정체를, 아니면(다른 프로그램이거나, 다른 계정의 것이거나, 답이 없으면)
 * null 을 준다. 열쇠를 아는 서버만 만들 수 있는 증명으로 가린다.
 */
async function identify(at: number): Promise<Identity | null> {
  const ours = await isOurs(`http://127.0.0.1:${at}`, identity.socket, KEY);
  if (ours) return { ...identity, readonly: ours.readonly };
  // 같은 사용자의 것이지만 다른 herdr 세션에 붙은 서버 — 소켓이 달라 위의 증명은 맞지 않는다. 열쇠가 통하는지만 본다.
  try {
    const res = await fetch(`http://127.0.0.1:${at}/api/identity`, { headers: { "x-agent-world-key": KEY }, signal: AbortSignal.timeout(1000) });
    const body = (await res.json()) as Partial<Identity>;
    return res.ok && body.app === "agent-world" && typeof body.socket === "string" && body.socket !== identity.socket ? (body as Identity) : null;
  } catch {
    return null;
  }
}

/**
 * 포트를 잡는다. 차 있으면 누가 쓰는지 본다:
 *   - 같은 herdr 에 같은 모드로 붙은 Agent World 면 이미 떠 있는 것이다. 그 주소를 알리고 조용히 끝낸다
 *     (herdr 가 시작할 때마다 띄우는 플러그인에서 두 번째 실행이 오류가 되지 않게).
 *   - 다른 herdr 세션의 Agent World 나 다른 프로그램이면 다음 포트를 본다. 포트를 직접 정해 줬으면 옮기지 않고 알린다.
 */
async function start() {
  for (let at = PORT; ; at += 1) {
    port = at;
    try {
      return listen(at);
    } catch (e) {
      if ((e as { code?: string }).code !== "EADDRINUSE") {
        console.error(say(L(`서버를 띄우지 못했습니다: ${(e as Error).message}`, `Could not start the server: ${(e as Error).message}`)));
        process.exit(1);
      }
      const other = await identify(at);
      if (other?.socket === identity.socket && other.readonly === identity.readonly) {
        console.log(say(L(`Agent World 가 이미 떠 있습니다 → http://127.0.0.1:${at}`, `Agent World is already running → http://127.0.0.1:${at}`)));
        process.exit(0);
      }
      const held = other
        ? L(`${at}번 포트는 다른 herdr 세션(또는 다른 모드)의 Agent World 가 쓰고 있습니다.`, `Port ${at} is in use by an Agent World for another herdr session (or mode).`)
        : L(`${at}번 포트는 다른 프로그램이 쓰고 있습니다.`, `Port ${at} is in use by another program.`);
      if (PORT_GIVEN || at >= PORT + PORT_TRIES - 1 || at >= 65535) {
        console.error(
          say(
            PORT_GIVEN
              ? L(`${held.ko} AGENT_WORLD_PORT 로 다른 포트를 주세요.`, `${held.en} Set AGENT_WORLD_PORT to another port.`)
              : L(`${PORT}~${at}번 포트가 모두 차 있습니다. AGENT_WORLD_PORT 로 빈 포트를 주세요.`, `Ports ${PORT}–${at} are all in use. Set AGENT_WORLD_PORT to a free port.`),
          ),
        );
        process.exit(1);
      }
      console.log(say(L(`${held.ko} 다음 포트를 봅니다.`, `${held.en} Trying the next one.`)));
    }
  }
}

/**
 * 홈 화면에 앱으로 설치할 때 쓰는 아이콘. 매니페스트(web/app/manifest.webmanifest)는 문서와 함께 묶여 나가지만, 그 안에
 * 적힌 아이콘 주소는 묶는 쪽이 고쳐 주지 않으므로 적힌 이름 그대로 내준다. 비밀이 아니라 열쇠를 요구하지 않는다.
 * 알림을 받는 서비스 워커(sw.js)도 여기서 내준다 — 브라우저가 맨 위 주소에서 열쇠 없이 받아 가고, 고쳤는지 매번 확인한다.
 */
async function appFiles(): Promise<Record<string, { GET: (req: Request) => Response }>> {
  const dir = join(import.meta.dir, "..", "web", "app");
  const types: Record<string, string> = { "icon-192.png": "image/png", "icon-512.png": "image/png", "badge.png": "image/png", "sw.js": "text/javascript; charset=utf-8" };
  const routes: Record<string, { GET: (req: Request) => Response }> = {};
  for (const [name, type] of Object.entries(types)) {
    const body = name === "sw.js" ? new TextEncoder().encode(await workerSource(dir)) : new Uint8Array(await Bun.file(join(dir, name)).arrayBuffer());
    const headers = { "content-type": type, "x-content-type-options": "nosniff", "cache-control": name === "sw.js" ? "no-cache" : "public, max-age=3600", etag: `"${Bun.hash(body).toString(16)}"` };
    routes[`/${name}`] = { GET: (req) => (req.headers.get("if-none-match") === headers.etag ? new Response(null, { status: 304, headers }) : new Response(body, { headers })) };
  }
  // 밤 테마의 매니페스트: 낮 것에서 두 색만 바꾼다. 안드로이드에 설치한 앱은 페이지 밖의 자리(자판이 올라올 때 화면과
  // 자판 사이에 잠깐 비는 틈, 시작 화면)를 매니페스트의 색으로 칠하는데, 이 색은 페이지에서 바꿀 수 없다. 화면은 밤
  // 테마일 때 이 주소를 매니페스트로 가리키고(web/main.ts), 설치된 앱은 하루에 한 번 확인해 바뀐 색으로 갱신한다.
  // 색은 web/style.css 의 밤하늘에서 — theme_color 는 main.ts 가 상태 표시줄에 쓰는 색과 같다.
  {
    const night = { ...((await Bun.file(join(dir, "manifest.webmanifest")).json()) as Record<string, unknown>), background_color: "#141a36", theme_color: "#080c1f" };
    const body = new TextEncoder().encode(JSON.stringify(night));
    const headers = { "content-type": "application/manifest+json", "x-content-type-options": "nosniff", "cache-control": "no-cache", etag: `"${Bun.hash(body).toString(16)}"` };
    routes["/manifest-night.webmanifest"] = { GET: (req) => (req.headers.get("if-none-match") === headers.etag ? new Response(null, { status: 304, headers }) : new Response(body, { headers })) };
  }
  return routes;
}

/** 화면(HTML·JS·CSS). 개발 중에는 Bun 이 고칠 때마다 다시 묶어 주고, 평소에는 미리 묶어 압축해 둔 것을 내보낸다. */
const page = (DEV ? { "/": index, "/all": allIndex } : await bundledPage()) as Record<string, typeof index>;

const app = await appFiles();

const listen = (at: number) =>
  Bun.serve({
  hostname: "127.0.0.1",
  port: at,
  // 같은 포트를 여러 프로세스가 나눠 쓰지 않는다. 나눠 쓰면 요청이 서로 다른 herdr 에 붙은 서버들 사이를 오간다.
  reusePort: false,
  // 가장 큰 요청은 붙인 파일 하나(50MB)다. 그보다 훨씬 큰 본문은 읽기 전에 끊는다.
  maxRequestBodySize: MAX_FILE_BYTES + 1024 * 1024,
  idleTimeout: 0,
  // 평소에는 한 번 묶어 압축해 둔 번들을 내보낸다. 화면을 고치는 동안에는 AGENT_WORLD_DEV=1 로 띄운다.
  development: DEV,
  routes: {
    ...page,
    ...app,
    ...fontRoutes(),
    ...termFontRoutes(),
    ...diagramRoutes(),
    // 묻는 쪽이 준 값(n)에 열쇠로 답을 달아, 이 서버가 열쇠를 가진 진짜 Agent World 임을 보인다.
    "/api/identity": { GET: guarded((req) => json({ ...identity, build: pageBuild, all: ALL_URL ?? (relay ? "/all" : undefined), origins: ALL_URL ? ownOrigins() : undefined, proof: proofOf(KEY, new URL(req.url).searchParams.get("n") ?? "", identity.socket) })) },
    "/api/snapshot": {
      GET: guarded(async () => {
        world.wakeUsage();
        return json(await world.snapshot(true));
      }),
    },
    // 전체 보기의 스트림. 화면이 그 기기에 기억한 월드별 열쇠를 본문으로 보낸다(EventSource 는 본문을 못 실어 fetch 로 읽는다).
    "/api/all/events": {
      POST: guarded(async (req) => {
        if (!relay) return json({ error: "not found" }, 404);
        const keepaliveMs = parseKeepaliveMs(new URL(req.url).searchParams.get("keepalive"));
        const body = (await req.json().catch(() => null)) as { keys?: unknown } | null;
        const keys = body?.keys && typeof body.keys === "object" ? (body.keys as Record<string, string>) : {};
        const res = relay.stream(keys, req.signal, keepaliveMs);
        void tick(true);
        return res;
      }),
    },
    "/api/events": {
      GET: guarded((req) => {
        const params = new URL(req.url).searchParams;
        const keepaliveMs = parseKeepaliveMs(params.get("keepalive"));
        const mode = parseStreamMode(params.get("mode"));
        let self: ReadableStreamDefaultController<Uint8Array> | undefined;
        const onAbort = () => {
          req.signal.removeEventListener("abort", onAbort);
          if (self) removeClient(self);
        };
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            if (req.signal.aborted) {
              try {
                controller.close();
              } catch {
                // 이미 닫힌 스트림.
              }
              return;
            }
            self = controller;
            const wasEmpty = clients.size === 0;
            const now = Date.now();
            // 묵은 스냅샷을 먼저 보내면 화면이 옛 상태를 기준 삼아, 곧이어 오는 새 스냅샷의 차이를
            // 전부 "방금 바뀐 것"으로 알린다. 신선할 때만 건네고, 아니면 바로 새로 만들어 전체를 보낸다.
            const hasBaseline = mode === "watch" ? watchTracker.hasBaseline : fullTracker.hasBaseline;
            const fresh = latest !== undefined && now - latest.at < FRESH_MS && (mode === "watch" || hasBaseline);
            req.signal.addEventListener("abort", onAbort, { once: true });
            clients.set(controller, {
              primed: fresh,
              mode,
              keepaliveMs,
              lastSentAt: now,
              cleanup: () => req.signal.removeEventListener("abort", onAbort),
            });
            if (wasEmpty) world.wakeUsage();
            if (fresh) {
              const payload = mode === "watch" ? watchTracker.snapshot(latest!) : latest!;
              send(controller, frame(payload), now);
            }
            if (!fresh || wasEmpty) void tick(true);
          },
          cancel() {
            req.signal.removeEventListener("abort", onAbort);
            if (self) removeClient(self);
          },
        });
        return new Response(stream, {
          headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" },
        });
      }),
    },
    "/api/screen": {
      GET: guarded(async (req) => {
        const paneId = new URL(req.url).searchParams.get("pane") ?? "";
        try {
          if (!(await world.hasPane(paneId))) return json({ error: say(NO_PANE, langOf(req)) }, 404);
          return json({ text: await herdrScreen(paneId) });
        } catch (e) {
          return json({ error: (e as Error).message }, 502);
        }
      }),
    },
    // 활동 로그 한 줄의 원문 — 스냅샷에는 한 줄 요약만 싣고, 펼쳐 볼 때 그 줄만 로그에서 다시 읽는다.
    "/api/activity": {
      GET: guarded(async (req) => {
        const params = new URL(req.url).searchParams;
        try {
          const n = Number(params.get("n") ?? 0);
          const ref = params.get("ref") ?? undefined;
          const text = await world.activityText(params.get("agent") ?? "", params.get("at") ?? "", params.get("text") ?? "", Number.isInteger(n) && n >= 0 ? n : 0, ref);
          return text === undefined ? json({ error: say(NO_ACTIVITY, langOf(req)) }, 404) : json({ text });
        } catch (e) {
          return json({ error: (e as Error).message }, 500);
        }
      }),
    },
    // 과거 활동 로그 페이지네이션 — SSE 스냅샷은 최근 16개만 유지하고, 스크롤·필터 시 필요한 청크만 역방향으로 읽는다.
    "/api/activities": {
      GET: guarded(async (req) => {
        const params = new URL(req.url).searchParams;
        try {
          const agent = params.get("agent") ?? "";
          const beforeRaw = params.get("before");
          const beforeParsed = beforeRaw !== null && beforeRaw !== "" ? Number(beforeRaw) : undefined;
          const before = beforeParsed !== undefined && Number.isInteger(beforeParsed) && beforeParsed >= 0 ? beforeParsed : undefined;
          const limitRaw = Number(params.get("limit") ?? 40);
          const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(100, Math.floor(limitRaw))) : 40;
          const kinds = (params.get("kinds") ?? "")
            .split(",")
            .map((v) => v.trim())
            .filter((v): v is ActivityKind => (FILTER_KINDS as readonly string[]).includes(v));
          const tools = (params.get("tools") ?? "")
            .split(",")
            .map((v) => v.trim())
            .filter((v): v is ToolCategory => (TOOL_CATEGORIES as readonly string[]).includes(v));
          const errorOnly = params.get("error") === "1";
          const query = (params.get("q") ?? "").trim();
          const filter: ActivityFilter | undefined =
            kinds.length > 0 || tools.length > 0 || errorOnly || query
              ? { kinds, tools, errorOnly, ...(query ? { query } : {}) }
              : undefined;
          const page = await world.activities(agent, { before, limit, filter });
          return json(page);
        } catch (e) {
          return json({ error: (e as Error).message }, 500);
        }
      }),
    },
    // 입력창의 스킬 고르기. 스냅샷에 싣지 않고 고르는 창을 열 때 받는다 — 세션마다 수십 개에 설명까지 붙어 길다.
    "/api/skills": {
      GET: guarded(async (req) => {
        try {
          const skills = await world.skills(new URL(req.url).searchParams.get("agent") ?? "", langOf(req));
          return json({ skills: skills ?? [] });
        } catch (e) {
          return json({ error: (e as Error).message }, 500);
        }
      }),
    },
    // 승인을 기다리는 플랜 파일의 글 — 터미널의 옆 창에는 잘려 보이므로 화면이 따로 받아 그린다.
    "/api/plan": {
      GET: guarded(async (req) => {
        try {
          const plan = await world.planText(new URL(req.url).searchParams.get("agent") ?? "");
          return plan ? json(plan) : json({ error: say(NO_PLAN, langOf(req)) }, 404);
        } catch (e) {
          return json({ error: (e as Error).message }, 500);
        }
      }),
    },
    // 마지막 턴에 desk-review 가 남긴 리뷰 보고 — 스냅샷에는 시각만 싣고, 열 때 로그의 그 줄만 다시 읽는다.
    "/api/artifact": {
      GET: guarded(async (req) => {
        try {
          const artifact = await world.artifactText(new URL(req.url).searchParams.get("agent") ?? "");
          return artifact ? json(artifact) : json({ error: say(NO_ARTIFACT, langOf(req)) }, 404);
        } catch (e) {
          return json({ error: (e as Error).message }, 500);
        }
      }),
    },
    // desk-look 이 터미널 옆 패널에 띄운 마크다운 문서 — 그 패널은 터미널 안의 그림이라 화면이 파일을 따로 받아 그린다.
    "/api/doc": {
      GET: guarded(async (req) => {
        try {
          const doc = await world.docText(new URL(req.url).searchParams.get("agent") ?? "");
          return doc ? json(doc) : json({ error: say(NO_DOC, langOf(req)) }, 404);
        } catch (e) {
          return json({ error: (e as Error).message }, 500);
        }
      }),
    },
    // 마지막 응답 전문 — 스냅샷에는 8,000자까지만 싣고, 잘렸을 때만 로그에서 원문을 다시 읽는다.
    // (POST /api/reply 는 controlRoutes 의 알림 답장 엔드포인트라 경로를 분리한다.)
    "/api/reply-text": {
      GET: guarded(async (req) => {
        try {
          const reply = await world.replyText(new URL(req.url).searchParams.get("agent") ?? "");
          return reply ? json(reply) : json({ error: say(L("마지막 응답이 없습니다.", "No last reply found."), langOf(req)) }, 404);
        } catch (e) {
          return json({ error: (e as Error).message }, 500);
        }
      }),
    },
    // 마지막 응답에 언급된 로컬 파일 목록과 미리보기 — 스냅샷에 싣지 않고 클릭할 때만 검증해 읽는다.
    "/api/reply-files": {
      GET: guarded(async (req) => {
        try {
          return json(await world.replyFiles(new URL(req.url).searchParams.get("agent") ?? ""));
        } catch (e) {
          return json({ error: (e as Error).message }, 500);
        }
      }),
    },
    "/api/reply-file": {
      GET: guarded(async (req) => {
        const params = new URL(req.url).searchParams;
        try {
          const result = await world.replyFile(params.get("agent") ?? "", params.get("path") ?? "", pickOf(params));
          if (!result) return json({ error: say(L("미리 볼 수 있는 파일이 아니거나 찾을 수 없습니다.", "That file cannot be previewed or was not found."), langOf(req)) }, 404);
          if (result.kind === "missing") {
            return json(
              {
                error: say(
                  L(
                    "현재 작업 폴더에 이 파일이 없습니다 (다른 브랜치·워크트리 또는 삭제됨).",
                    "This file is not in the current working directory (it may be on another branch/worktree or deleted).",
                  ),
                  langOf(req),
                ),
                code: "missing",
              },
              404,
            );
          }
          if (result.kind === "image") {
            return new Response(new Uint8Array(result.bytes), {
              headers: {
                "content-type": result.contentType,
                "x-content-type-options": "nosniff",
                "content-security-policy": "default-src 'none'; sandbox",
                "cache-control": "no-store",
              },
            });
          }
          return json(result.body);
        } catch (e) {
          return json({ error: (e as Error).message }, 500);
        }
      }),
    },
    "/api/review": {
      GET: guarded(async (req) => {
        try {
          const review = await world.reviewText(new URL(req.url).searchParams.get("agent") ?? "");
          return review ? json(review) : json({ error: say(NO_REVIEW, langOf(req)) }, 404);
        } catch (e) {
          return json({ error: (e as Error).message }, 500);
        }
      }),
    },
    // 이 브랜치가 바꾼 것 — 스냅샷에는 싣지 않고 `변경 읽기` 창이 열려 있을 때만 git 을 돌린다. have 가 같으면 그대로라고만 답한다.
    "/api/diff": {
      GET: guarded(async (req) => {
        const params = new URL(req.url).searchParams;
        try {
          const explicit = explicitOf(params);
          if (explicit === "bad") return json({ error: say(BAD_MR, langOf(req)) }, 400);
          const view = await world.diffView(params.get("agent") ?? "", pickOf(params), params.get("fresh") === "1", explicit);
          if (!view) return json({ error: say(NO_DIFF, langOf(req)) }, 404);
          return json(params.get("have") === view.sig ? { same: true } : view);
        } catch (e) {
          return json({ error: (e as Error).message }, 500);
        }
      }),
    },
    "/api/diff/file": {
      GET: guarded(async (req) => {
        const params = new URL(req.url).searchParams;
        try {
          const explicit = explicitOf(params);
          if (explicit === "bad") return json({ error: say(BAD_MR, langOf(req)) }, 400);
          const text = await world.diffFile(params.get("agent") ?? "", params.get("path") ?? "", pickOf(params), explicit !== undefined);
          return text === undefined ? json({ error: say(NO_DIFF_FILE, langOf(req)) }, 404) : json({ text });
        } catch (e) {
          return json({ error: (e as Error).message }, 500);
        }
      }),
    },
    // MR·PR 의 제목과 설명은 glab·gh 가 바깥에 물어 온다. 느리거나 닿지 않아도 코드는 먼저 보이게 따로 받는다.
    "/api/diff/mr": {
      GET: guarded(async (req) => {
        const params = new URL(req.url).searchParams;
        try {
          const explicit = explicitOf(params);
          if (explicit === "bad") return json({ error: say(BAD_MR, langOf(req)) }, 400);
          return json(await world.diffMr(params.get("agent") ?? "", params.get("fresh") === "1", pickOf(params), explicit !== undefined));
        } catch (e) {
          return json({ error: (e as Error).message }, 500);
        }
      }),
    },
    "/api/focus": {
      POST: guarded(async (req) => {
        // herdr 의 화면을 옮기고(그 pane 의 완료 표시도 풀린다) 터미널 창을 앞으로 가져오므로, 보는 것이 아니라 바꾸는 요청이다.
        if (READONLY) return json({ error: say(L("보기 전용으로 띄운 서버입니다(AGENT_WORLD_READONLY=1).", "This server is read-only (AGENT_WORLD_READONLY=1)."), langOf(req)), code: "readonly" }, 403);
        let paneId = "";
        try {
          paneId = String(((await req.json()) as { paneId?: unknown }).paneId ?? "");
        } catch {
          return json({ error: say(L("요청 본문이 JSON 이 아닙니다.", "The request body is not JSON."), langOf(req)) }, 400);
        }
        // 화면을 옮기는 요청이므로, 지금 herdr 에 실제로 있는 pane 일 때만 보낸다.
        try {
          if (!(await world.hasPane(paneId))) return json({ error: say(NO_PANE, langOf(req)) }, 404);
          await herdrFocus(paneId);
        } catch (e) {
          return json({ error: (e as Error).message }, 502);
        }
        const raised = await raiseHerdrWindow().catch(() => false);
        return json({ ok: true, raised });
      }),
    },
    "/api/push/key": { GET: guarded(async () => json({ key: await pushPublicKey() })) },
    // 알림을 켠 브라우저의 구독을 적어 두고, 끄면 지운다. 보는 일이라 보기 전용 서버도 받는다.
    "/api/push": {
      POST: guarded(async (req) => {
        const body = (await req.json().catch(() => null)) as { subscription?: unknown; off?: unknown } | null;
        if (typeof body?.off === "string") {
          await pusher.remove(body.off);
          return json({ ok: true });
        }
        const target = asTarget(body?.subscription, langOf(req));
        if (!target) return json({ error: say(L("알림 구독이 제 모양이 아닙니다.", "The push subscription is malformed."), langOf(req)) }, 400);
        await pusher.add(target);
        return json({ ok: true });
      }),
    },
    // 알림을 켠 화면이 "이 기기 앞에 사람이 있다/없다"를 알린다. 있는 기기가 있으면 알림은 그 기기로만 간다.
    "/api/push/presence": {
      POST: guarded(async (req) => {
        const body = (await req.json().catch(() => null)) as { endpoint?: unknown; present?: unknown } | null;
        if (typeof body?.endpoint !== "string" || typeof body.present !== "boolean") return json({ error: say(L("요청 본문이 제 모양이 아닙니다.", "The request body is malformed."), langOf(req)) }, 400);
        return json({ ok: await pusher.setPresent(body.endpoint, body.present) });
      }),
    },
    // 휴대폰 화면이 "가려졌다 돌아왔다"를 알린다 — 그사이에 앱이 내려갔는지 세는 기록(away.ts).
    "/api/away": {
      POST: guarded(async (req) => {
        const report = asAwayReport(await req.json().catch(() => null));
        if (!report) return json({ error: say(L("요청 본문이 제 모양이 아닙니다.", "The request body is malformed."), langOf(req)) }, 400);
        void recordAway(report, req.headers.get("user-agent") ?? "", pkg.version);
        return json({ ok: true });
      }),
    },
    // 터미널 화면이 늦게 떴다고 화면이 알린다(web/slowterm.ts).
    "/api/term/slow": {
      POST: guarded(async (req) => {
        const report = asSlowTermReport(await req.json().catch(() => null));
        if (!report) return json({ error: say(L("요청 본문이 제 모양이 아닙니다.", "The request body is malformed."), langOf(req)) }, 400);
        void recordSlowTerm(report, req.headers.get("user-agent") ?? "", pkg.version);
        return json({ ok: true });
      }),
    },
    ...controlRoutes({
      world,
      readonly: READONLY,
      guarded,
      json,
      refresh: () => void tick(true),
      fresh: freshSnapshot,
      stillDone: (a, ticket) => pusher.stillDone(a, ticket),
      registerScreenReader: (reader) => world.setScreenReader(reader),
      registerBridge: (bridge) => {
        controlBridge = bridge;
      },
      panesClosed: (paneIds) => projectStore.removePanes(paneIds),
    }),
    ...projectRoutes({
      store: projectStore,
      world,
      bridge: {
        sendPrompt: (paneId, prompt, opts) => controlBridge!.sendPrompt(paneId, prompt, opts),
        stopAgent: (paneId) => controlBridge!.stopAgent(paneId),
        closePane: (paneId) => controlBridge!.closePane!(paneId),
        spawnAgent: (opts) => controlBridge!.spawnAgent(opts),
      },
      readonly: READONLY,
      guarded,
      json,
      refresh: () => void tick(true),
      fresh: freshSnapshot,
    }),
  },
  fetch: () => new Response("not found", { status: 404 }),
});

const server = await start();

const session = herdrSessionName();
// 열쇠가 붙은 주소를 찍는다. 브라우저마다 처음 한 번은 이 주소로 열어야 한다(그 뒤로는 브라우저가 기억한다).
console.log(
  `Agent World → ${keyedUrl(`http://127.0.0.1:${server.port}`, KEY)}${READONLY ? say(L(" (보기 전용)", " (read-only)")) : ""}${session ? say(L(` · herdr 세션 ${session}`, ` · herdr session ${session}`)) : ""}`,
);
void announce(server.port ?? port);
if (process.env.AGENT_WORLD_FOLLOW_HERDR === "1" || process.env.HERDR_SOCKET_PATH) followHerdr();
for (const host of TAILNET_HOSTS) {
  console.log(say(L(`  tailnet 에서도 받음(이 PC 의 계정만) → ${keyedUrl(`https://${host}`, KEY)}`, `  also served on the tailnet (this machine's account only) → ${keyedUrl(`https://${host}`, KEY)}`)));
}
