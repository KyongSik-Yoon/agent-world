// 에이전트가 일하는 폴더의 브랜치가 갈라져 나온 뒤로 바뀐 것 — 상태 창의 `변경 읽기`.
//
// 코드는 GitLab·GitHub 에 묻지 않고 이 PC 의 git 에서 읽는다. 빠르고(수십 ms), 아직 올리지 않은 고침까지 보이며, MR 을 열기 전에도
// 읽을 수 있다. 견주는 곳은 MR 의 대상 브랜치(모르면 원격의 기본 브랜치)와 갈라진 자리라 MR 의 Changes 와 같다. MR 의 제목과 설명만
// glab·gh 로 묻고, 그 답은 느리거나 없을 수 있어 따로 보낸다.
//
// 에이전트가 남의 MR 을 리뷰하는 중이면(브랜치를 바꾸지 않고 커밋만 받아 읽는다 — mr-mark.ts) 폴더의 변경이 아니라 그 MR 의 변경을 읽는다.
// 이때는 갈라진 자리와 끝 커밋을 glab·gh 에 번호로 물어야 하고, 코드는 받아 둔 커밋에서 읽는다. 커밋을 직접 받아 오지는 않는다.
//
// 사람이 글에 적힌 MR 을 눌러 골랐을 때만(explicit) 이 저장소의 아무 번호나 읽는다. 그 커밋이 이 PC 에 없으면 한 번 받아 오되, 객체만
// 더하고 브랜치·색인·작업 폴더·FETCH_HEAD·원격 브랜치 표시는 건드리지 않는다(fetchMr).
//
// 화면은 폴더도 경로도 정하지 못한다. 폴더는 에이전트의 것이고, 파일 원문은 그 변경에 든 파일만 읽는다(world.ts).
import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { type Away, type DiffFile, type DiffHunk, type DiffView, type Landed, type MergeRequest, type MrAnswer, type Review, capLine } from "../shared/diff.ts";
import { type RepoRef, repoOfRemote } from "../shared/mr-ref.ts";
import type { Slices } from "../shared/slices.ts";
import type { MrMark } from "./mr-mark.ts";
import type { SliceMark } from "./slices.ts";
import { isSensitive } from "./sensitive.ts";

/** git 출력 상한. 넘으면 뒤의 파일은 싣지 않는다. */
const MAX_DIFF_BYTES = 6 * 1024 * 1024;
/** 파일 하나에서 싣는 줄 수. */
const MAX_FILE_LINES = 4000;
const MAX_FILES = 400;
/** 추적 전 파일과 원문을 읽는 상한. */
const MAX_TEXT_BYTES = 1024 * 1024;
const GIT_TIMEOUT_MS = 10_000;
const FORGE_TIMEOUT_MS = 8_000;
const FETCH_TIMEOUT_MS = 15_000;
/** 받아 오지 못한 MR 을 다시 받아 보기까지. 없는 번호를 거듭 눌러도 원격에 묻지 않는다. */
const FETCH_COOLDOWN_MS = 30_000;
const MR_TTL_MS = 60_000;
const DIFF_CACHE_TTL_MS = 1_500;
const REPO_AT_TTL_MS = 1_500;
/** 저장소 루트·원격·기본 브랜치 등 거의 바뀌지 않는 정적 메타의 캐시 TTL. */
const REPO_STATIC_TTL_MS = 45_000;
/** 스냅샷에 싣는 저장소 이름은 더 묵혀도 된다 — 에이전트마다 45초에 한 번씩 git 을 띄우지 않는다. */
const REPO_REF_TTL_MS = 10 * 60_000;
const REPO_REF_MISS_TTL_MS = 60_000;
const DIFF_CACHE_MAX = 64;
const REPO_AT_CACHE_MAX = 128;
const FORGE_CACHE_MAX = 200;
const UNTRACKED_CONCURRENCY = 16;

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function getLRU<K, V>(map: Map<K, V>, key: K): V | undefined {
  const hit = map.get(key);
  if (hit !== undefined) {
    map.delete(key);
    map.set(key, hit);
  }
  return hit;
}

async function mapConcurrent<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  if (items.length === 0) return out;
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  });
  await Promise.all(workers);
  return out;
}

interface Ran {
  ok: boolean;
  out: string;
  cut: boolean;
}

async function run(cmd: string[], cwd: string, timeout: number, max = MAX_DIFF_BYTES, env: Record<string, string> = {}): Promise<Ran> {
  const { ok, bytes, cut } = await runBytes(cmd, cwd, timeout, max, env);
  return { ok, out: bytes.toString("utf8"), cut };
}

async function runBytes(cmd: string[], cwd: string, timeout: number, max: number, env: Record<string, string>): Promise<{ ok: boolean; bytes: Buffer; cut: boolean }> {
  let proc: Bun.Subprocess<"ignore", "pipe", "ignore">;
  try {
    proc = Bun.spawn(cmd, { cwd, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout, env: { ...process.env, ...env } });
  } catch {
    return { ok: false, bytes: Buffer.alloc(0), cut: false };
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  let cut = false;
  for await (const chunk of proc.stdout) {
    chunks.push(chunk);
    size += chunk.byteLength;
    if (size > max) {
      cut = true;
      proc.kill();
      break;
    }
  }
  const code = await proc.exited;
  return { ok: cut || code === 0, bytes: Buffer.concat(chunks), cut };
}

const QUIET = { GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" };

/**
 * 읽기만 하는 git. 색인을 고쳐 쓰지 않고(에이전트의 git 과 잠금을 다투지 않게), 저장소 설정에 적힌 바깥 프로그램
 * (fsmonitor, 외부 diff, textconv)을 띄우지 않는다.
 */
function git(cwd: string, args: string[]): Promise<Ran> {
  return run(["git", "-c", "core.fsmonitor=false", "-c", "core.quotepath=false", ...args], cwd, GIT_TIMEOUT_MS, MAX_DIFF_BYTES, QUIET);
}

async function line(cwd: string, args: string[]): Promise<string | undefined> {
  const r = await git(cwd, args);
  return r.ok ? r.out.trim() || undefined : undefined;
}

const isAncestor = async (root: string, a: string, b: string): Promise<boolean> => (await git(root, ["merge-base", "--is-ancestor", a, b])).ok;

const names = (out: string): string[] => out.split("\0").filter(Boolean);
const digest = (algo: "sha1" | "sha256", text: string): string => createHash(algo).update(text).digest("hex");

/** 따옴표로 감싼 git 의 경로(`"a\tb"`, `"\353\260\224"`)를 푼다. */
function unquote(path: string): string {
  if (!path.startsWith('"')) return path.replace(/\t$/, "");
  const bytes: number[] = [];
  const body = path.slice(1, path.lastIndexOf('"'));
  const ESC: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };
  for (let i = 0; i < body.length; i += 1) {
    if (body[i] !== "\\") {
      const cp = body.codePointAt(i)!;
      const ch = String.fromCodePoint(cp);
      bytes.push(...Buffer.from(ch));
      i += ch.length - 1;
      continue;
    }
    const oct = /^[0-7]{3}/.exec(body.slice(i + 1));
    if (oct) {
      bytes.push(parseInt(oct[0], 8));
      i += 3;
    } else {
      const c = body[i + 1] ?? "";
      bytes.push(ESC[c] ?? c.charCodeAt(0));
      i += 1;
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

/** `a/…`·`b/…` 의 앞머리를 뗀다. /dev/null 이면 undefined. */
function side(raw: string): string | undefined {
  const p = unquote(raw);
  return p === "/dev/null" ? undefined : p.slice(2);
}

type Parsed = Omit<DiffFile, "hash" | "sha1" | "sha256">;

/** `git diff` 의 글을 파일과 토막으로 나눈다. 토막의 끝은 머리의 줄 수로 센다 — 본문에 `diff --git` 이 적혀 있어도 속지 않는다. */
export function parseDiff(text: string): Parsed[] {
  const out: Parsed[] = [];
  const src = text.split("\n");
  let f: Parsed | undefined;
  let kept = 0;
  for (let i = 0; i < src.length; i += 1) {
    const l = src[i]!;
    if (l.startsWith("diff --git ")) {
      // 이름은 아래의 ---/+++·rename 줄이 정한다. 그 줄이 없는 것(바이너리, 권한만 바뀜, 빈 파일)은 앞뒤 이름이 같으므로 반으로 가른다.
      const rest = l.slice(11);
      const half = rest.slice(0, (rest.length - 1) / 2);
      f = { path: side(half) ?? "", status: "modified", add: 0, del: 0, hunks: [] };
      kept = 0;
      out.push(f);
      continue;
    }
    if (!f) continue;
    if (l.startsWith("new file mode")) f.status = "added";
    else if (l.startsWith("deleted file mode")) f.status = "deleted";
    else if (l.startsWith("rename from ")) {
      f.status = "renamed";
      f.old = unquote(l.slice(12));
    } else if (l.startsWith("rename to ")) f.path = unquote(l.slice(10));
    else if (l.startsWith("Binary files ")) f.binary = true;
    else if (l.startsWith("--- ")) f.path = side(l.slice(4)) ?? f.path;
    else if (l.startsWith("+++ ")) f.path = side(l.slice(4)) ?? f.path;
    else if (l.startsWith("@@ ")) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/.exec(l);
      if (!m) continue;
      let olds = m[2] === undefined ? 1 : Number(m[2]);
      let news = m[4] === undefined ? 1 : Number(m[4]);
      const hunk: DiffHunk = { o: Number(m[1]), n: Number(m[3]), head: m[5]!.trim(), lines: [] };
      while (i + 1 < src.length && (olds > 0 || news > 0 || src[i + 1]!.startsWith("\\"))) {
        i += 1;
        // 앞뒤 빈칸을 지우는 도구를 거친 빈 줄은 ' ' 이 빠져 있다.
        const row = src[i]! || " ";
        const k = row[0];
        if (k === "+") {
          news -= 1;
          f.add += 1;
        } else if (k === "-") {
          olds -= 1;
          f.del += 1;
        } else if (k !== "\\") {
          olds -= 1;
          news -= 1;
        }
        if (kept < MAX_FILE_LINES) hunk.lines.push(row.endsWith("\r") ? row.slice(0, -1) : row);
        else f.cut = true;
        kept += 1;
      }
      if (hunk.lines.length > 0) f.hunks.push(hunk);
    }
  }
  return out;
}

interface RepoStatic {
  root: string;
  remote?: string;
  main?: string;
  /** 원격이 가리키는 저장소. */
  ref?: RepoRef;
}

interface Repo extends RepoStatic {
  branch?: string;
  /** 읽을 커밋. HEAD 이거나, 다른 브랜치를 대신 보여 줄 때는 그 브랜치의 끝. */
  tip: string;
}

let repoStaticSeq = 0;
const repoStaticCache = new Map<string, { at: number; seq: number; value: RepoStatic | undefined }>();
const repoStaticInflight = new Map<string, Promise<RepoStatic | undefined>>();

/** `.git/HEAD` 를 직접 읽어(git 프로세스 미실행) 체크아웃된 브랜치를 얻는다. */
async function readBranchDirect(root: string): Promise<{ ok: boolean; branch?: string }> {
  const dotGit = join(root, ".git");
  let head: string | undefined;
  try {
    head = await readFile(join(dotGit, "HEAD"), "utf8");
  } catch {
    try {
      const raw = await readFile(dotGit, "utf8");
      const gitdir = /^gitdir:\s*(.+)$/m.exec(raw)?.[1]?.trim();
      if (gitdir) head = await readFile(join(resolve(root, gitdir), "HEAD"), "utf8");
    } catch {
      return { ok: false };
    }
  }
  if (head === undefined) return { ok: false };
  const m = /^ref:\s*refs\/heads\/(.+)$/m.exec(head);
  return { ok: true, branch: m ? m[1]!.trim() : undefined };
}

async function loadRepoStatic(cwd: string): Promise<RepoStatic | undefined> {
  const root = await line(cwd, ["rev-parse", "--show-toplevel"]);
  if (!root) return undefined;
  const remotes = await line(root, ["remote"]);
  const list = remotes?.split("\n") ?? [];
  const remote = list.includes("origin") ? "origin" : list[0];
  if (!remote) return { root };
  const [head, url] = await Promise.all([line(root, ["symbolic-ref", "--short", "-q", `refs/remotes/${remote}/HEAD`]), line(root, ["remote", "get-url", remote])]);
  return { root, remote, main: head?.slice(remote.length + 1), ref: url ? repoOfRemote(url) : undefined };
}

/**
 * 그 폴더의 저장소가 어느 호스트의 무엇인지. 스냅샷마다 부르므로 기다리지 않는다 — 아는 것을 바로 주고, 모르거나 묵었으면 뒤에서 읽어
 * 다음 스냅샷에 싣는다.
 */
export function repoRefOf(cwd: string): RepoRef | undefined {
  const hit = getLRU(repoStaticCache, cwd);
  if (!hit || Date.now() - hit.at > (hit.value ? REPO_REF_TTL_MS : REPO_REF_MISS_TTL_MS)) void repoStaticAt(cwd).catch(() => {});
  return hit?.value?.ref;
}

async function repoStaticAt(cwd: string, fresh = false): Promise<RepoStatic | undefined> {
  const now = Date.now();
  if (!fresh) {
    const hit = getLRU(repoStaticCache, cwd);
    if (hit) {
      const ttl = hit.value ? REPO_STATIC_TTL_MS : REPO_AT_TTL_MS;
      if (now - hit.at < ttl) return hit.value;
    }
    const inflight = repoStaticInflight.get(cwd);
    if (inflight) return inflight;
  }
  const seq = ++repoStaticSeq;
  const promise = loadRepoStatic(cwd).then((value) => {
    const prev = repoStaticCache.get(cwd);
    if (!prev || prev.seq < seq) {
      setBounded(repoStaticCache, cwd, { at: Date.now(), seq, value }, REPO_AT_CACHE_MAX);
    }
    return value;
  });
  if (!fresh) {
    const tracked = promise.finally(() => {
      if (repoStaticInflight.get(cwd) === tracked) repoStaticInflight.delete(cwd);
    });
    repoStaticInflight.set(cwd, tracked);
    return tracked;
  }
  return promise;
}

async function repoAt(cwd: string, fresh = false): Promise<Repo | undefined> {
  let st = await repoStaticAt(cwd, fresh);
  if (!st) return undefined;
  let direct = await readBranchDirect(st.root);
  // 워크트리 삭제·이동 등으로 캐시된 root 의 .git/HEAD 를 못 읽으면 정적 메타를 한 번 갱신한다.
  if (!direct.ok && !fresh) {
    st = await repoStaticAt(cwd, true);
    if (!st) return undefined;
    direct = await readBranchDirect(st.root);
  }
  const branch = direct.ok ? direct.branch : await line(st.root, ["symbolic-ref", "--short", "-q", "HEAD"]);
  return { root: st.root, branch, tip: "HEAD", remote: st.remote, main: st.main };
}

/** 견줄 자리: MR 의 대상(알면), 원격의 기본 브랜치, 흔한 이름 순으로 처음 있는 것과 갈라진 커밋. */
async function baseOf(repo: Repo, target: string | undefined): Promise<{ name: string; sha: string }> {
  const { root, remote, tip } = repo;
  const candidates: Array<{ name: string; ref: string }> = [];
  const seenNames = new Set<string>();
  for (const b of [target, repo.main, "main", "master"]) {
    if (!b) continue;
    const namesFor = remote ? [`${remote}/${b}`, b] : [b];
    for (const name of namesFor) {
      if (seenNames.has(name)) continue;
      seenNames.add(name);
      candidates.push({ name, ref: remote !== undefined && name.startsWith(`${remote}/`) ? `refs/remotes/${name}` : `refs/heads/${name}` });
    }
  }
  // 존재하는 ref 를 git for-each-ref 1회로 일괄 확인해 불필요한 직렬 merge-base spawn 을 없앤다.
  const [head, existingOut] = await Promise.all([
    line(root, ["rev-parse", "--verify", "-q", `${tip}^{commit}`]),
    candidates.length > 0 ? git(root, ["for-each-ref", "--format=%(refname)", ...candidates.map((c) => c.ref)]) : Promise.resolve({ ok: true, out: "", cut: false }),
  ]);
  // 커밋이 하나도 없는 저장소 — 빈 나무와 견준다.
  if (!head) return { name: "∅", sha: (await line(root, ["hash-object", "-t", "tree", "/dev/null"])) ?? "4b825dc642cb6eb9a060e54bf8d69288fbee4904" };
  const existing = existingOut.ok ? new Set(existingOut.out.split("\n").filter(Boolean)) : undefined;
  const list = existing ? candidates.filter((c) => existing.has(c.ref)) : candidates;
  for (const { name, ref } of list) {
    const sha = await line(root, ["merge-base", tip, ref]);
    if (sha) return { name, sha };
  }
  return { name: "HEAD", sha: head };
}

/** 추적 전 파일 하나를 통째로 더한 변경으로 읽는다. 링크·장치·너무 큰 것은 건너뛴다. */
async function untracked(root: string, path: string): Promise<Parsed | undefined> {
  const full = join(root, path);
  const info = await lstat(full).catch(() => undefined);
  if (!info?.isFile()) return undefined;
  const f: Parsed = { path, status: "added", add: 0, del: 0, hunks: [], dirty: true };
  if (isSensitive(full)) return { ...f, secret: true };
  if (info.size > MAX_TEXT_BYTES) return { ...f, cut: true };
  const bytes = await readFile(full).catch(() => undefined);
  if (!bytes) return undefined;
  if (bytes.subarray(0, 8000).includes(0)) return { ...f, binary: true };
  const lines = bytes.toString("utf8").replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  f.add = lines.length;
  if (lines.length > MAX_FILE_LINES) f.cut = true;
  if (lines.length > 0) f.hunks.push({ o: 0, n: 1, head: "", lines: lines.slice(0, MAX_FILE_LINES).map((l) => `+${l}`) });
  return f;
}

export interface ReadDiff {
  root: string;
  view: DiffView;
  /** 작업 폴더의 것이 아닌 변경(이미 들어갔거나 다른 브랜치)이면 그 끝 커밋. 파일 원문을 작업 폴더가 아니라 여기서 읽어야 줄이 맞는다. */
  rev?: string;
}

interface Range {
  from: string;
  to: string;
  landed?: Pick<Landed, "how" | "at">;
}

/** 움직인 기록(reflog)을 새것부터. sha 는 움직인 뒤의 커밋이다. */
async function movesOf(root: string, ref: string, max: number): Promise<Array<{ sha: string; at: number; what: string }>> {
  const r = await git(root, ["reflog", "show", "-n", String(max), "--date=unix", "--format=%H%x09%gd%x09%gs", ref]);
  return r.out
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [sha = "", when = "", ...what] = l.split("\t");
      return { sha, at: Number(/@\{(\d+)\}/.exec(when)?.[1] ?? 0) * 1000, what: what.join("\t") };
    });
}

interface Work {
  branch?: string;
  sha: string;
  at: number;
}

/**
 * 이 폴더에서 마지막으로 커밋한 것과 그때의 브랜치. HEAD 의 기록은 워크트리마다 따로라 다른 폴더의 일이 섞이지 않는다. 지금 브랜치에서
 * 거꾸로 되짚으며 브랜치를 옮긴 줄마다 그 앞의 브랜치로 갈아탄다.
 */
async function lastWork(repo: Repo): Promise<Work | undefined> {
  let on = repo.branch;
  const renamed = new Map<string, string>();
  const today = (name: string): string => renamed.get(name) ?? name;
  for (const { sha, at, what } of await movesOf(repo.root, "HEAD", 300)) {
    if (/^(?:commit|cherry-pick|revert|am|rebase(?: -i)? \(finish\))[ :]/.test(what)) return { branch: on, sha, at };
    const from = /^checkout: moving from (\S+) to /.exec(what)?.[1];
    if (from) on = today(from);
    const name = /^Branch: renamed refs\/heads\/(\S+) to refs\/heads\/(\S+)$/.exec(what);
    if (name) renamed.set(name[1]!, today(name[2]!));
  }
  return undefined;
}

/**
 * 지금 브랜치에 볼 것이 없을 때 대신 보여 줄, 이 폴더에서 마지막으로 커밋한 다른 브랜치. 에이전트는 MR 을 올리고 나서 처음 브랜치로
 * 돌아가 앉는 일이 많다. 기본 브랜치에 한 커밋이거나 그 브랜치를 지웠으면 없다.
 */
async function otherOf(here: Repo, work: Work): Promise<{ repo: Repo; base: string; range: Range } | undefined> {
  const { branch } = work;
  if (!branch || branch === here.branch) return undefined;
  const tip = await line(here.root, ["rev-parse", "--verify", "-q", `refs/heads/${branch}^{commit}`]);
  if (!tip) return undefined;
  const repo: Repo = { ...here, branch, tip };
  const base = await baseOf(repo, mrs.get(mrKey(here.root, branch))?.answer.mr?.target);
  if (base.name === branch || base.name === `${here.remote}/${branch}`) return undefined;
  const range = base.sha === tip ? await landedOf(repo, base.name, work) : { from: base.sha, to: tip };
  return range && { repo, base: base.name, range };
}

/**
 * 견줄 것이 하나도 없을 때 대신 보여 줄, 이미 base 에 들어간 변경. 올리고 나서 "무엇을 바꿨지" 하고 여는 일이 많다.
 *
 * - base 와 같은 이름의 브랜치(main)에 앉아 있으면: 이 PC 에서 마지막으로 올린 것. git 이 원격 브랜치의 움직임을 적어 둔 기록
 *   (reflog)에서 읽는다. 받아 온 것(fetch·pull)은 남의 변경이라 세지 않는다.
 * - 그 밖의 브랜치면: 이 브랜치를 합친 커밋을 찾아, 합치기 직전과 견준다. 합친 커밋의 본줄기에 이미 이 자리가 있으면 갓 따서 아직
 *   커밋이 없는 브랜치다 — 남의 변경을 제 것처럼 보이지 않게 비워 둔다. 다만 그 자리가 이 폴더에서 이 브랜치에 한 커밋이고 그대로
 *   base 에 올린 기록이 있으면(합치는 커밋 없이 올렸다) 그때 올린 것을 보인다.
 */
async function landedOf(repo: Repo, base: string, work: Work | undefined): Promise<Range | undefined> {
  const { root, branch, remote, tip } = repo;
  if (!branch || base === "∅" || base === "HEAD") return undefined;
  const remoteBase = remote !== undefined && base.startsWith(`${remote}/`);
  const ref = remoteBase ? `refs/remotes/${base}` : `refs/heads/${base}`;
  /** 이 PC 에서 base 로 올린 것 가운데 가장 새것. sha 를 주면 그 커밋으로 끝난 것. */
  const pushed = async (sha?: string): Promise<Range | undefined> => {
    if (!remoteBase) return undefined;
    const log = await movesOf(root, ref, 100);
    const i = log.findIndex((l) => l.what.includes("by push") && (!sha || l.sha === sha));
    const to = log[i];
    const old = log[i + 1];
    if (!to || !old || !(await isAncestor(root, to.sha, tip))) return undefined;
    // 덮어써 올렸으면(force) 앞의 커밋이 줄기에 없다 — 갈라진 자리부터 본다.
    const from = await line(root, ["merge-base", old.sha, to.sha]);
    return from && from !== to.sha ? { from, to: to.sha, landed: { how: "push", at: to.at } } : undefined;
  };
  if (base === (remoteBase ? `${remote}/${branch}` : branch)) return pushed();
  const to = await line(root, ["rev-parse", tip]);
  if (!to) return undefined;
  const merge = (await git(root, ["rev-list", "--merges", "--ancestry-path", "--topo-order", "--reverse", `${to}..${ref}`])).out.split("\n", 1)[0];
  if (!merge || (await isAncestor(root, to, `${merge}^1`))) return work?.branch === branch && work.sha === to ? pushed(to) : undefined;
  const [from, at] = await Promise.all([line(root, ["merge-base", `${merge}^1`, to]), line(root, ["show", "-s", "--format=%ct", merge])]);
  return from && from !== to ? { from, to, landed: { how: "merge", at: Number(at) * 1000 } } : undefined;
}

// 접두어·문맥 줄 수·이름 바뀜 찾기는 사람마다 설정이 달라 여기서 못 박는다. histogram 은 옮긴 괄호 줄에 덜 휘둘려 읽기 좋다.
const DIFF = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/", "-M", "-U3", "--inter-hunk-context=4", "--diff-algorithm=histogram", "--submodule=short", "--ignore-submodules=dirty"];
const DIFF_NAME_STATUS = ["diff", "--name-status", "-z", "--no-ext-diff", "--no-textconv", "-M", "--submodule=short", "--ignore-submodules=dirty"];

/** `/api/reply-files` 전용 경량 조회 옵션. */
export interface LightDiffOptions {
  /** 응답 코드 상자에서 추가 줄 판별을 위해 hunk 가 필요한지. false 면 `--name-status` 만 읽어 전체 패치 본문을 생략한다. */
  needHunks: boolean;
  /** untracked 파일 중 추가 줄 판별(hunks)이 필요한 파일명(basename) 집합. */
  untrackedNames?: ReadonlySet<string>;
  /** 응답에 언급된 전체 파일명(basename) 집합(심볼릭 링크 등 비일반 파일 필터링용). */
  mentionedNames?: ReadonlySet<string>;
}

export interface ReadDiffOptions {
  light?: LightDiffOptions;
  /** pick 은 사람이 글에서 눌러 고른 MR 이다 — 세션이 읽는 것이 아니어도 그 번호를 읽는다. fetch 면 없는 커밋을 받아 온다. */
  explicit?: { fetch: boolean };
}

/** 너무 긴 줄을 앞부분만 남긴다. 지문(hash)은 줄이기 전의 것으로 낸 뒤에 부른다 — 뒤쪽만 고쳐도 '봤음'이 풀려야 한다. */
function shorten(h: DiffHunk): DiffHunk {
  const long: Array<[number, number]> = [];
  const lines = h.lines.map((l, i) => {
    const [text, more] = capLine(l.slice(1));
    if (!more) return l;
    long.push([i, more]);
    return l[0] + text;
  });
  return long.length > 0 ? { ...h, lines, long } : h;
}

/** 견준 결과를 파일로. 비밀이 든 파일은 내용을 뺀다. */
async function filesOf(root: string, revs: string[]): Promise<{ files: Parsed[]; cut: boolean }> {
  const diff = await git(root, [...DIFF, ...revs, "--"]);
  if (!diff.ok) throw new Error("git diff failed");
  const files = parseDiff(diff.out);
  // 잘린 출력의 마지막 파일은 토막이 덜 온 것이라 믿을 수 없다.
  if (diff.cut) files.pop();
  for (const f of files) {
    if (!isSensitive(join(root, f.path))) continue;
    f.secret = true;
    f.hunks = [];
  }
  return { files, cut: diff.cut };
}

/** `git diff --name-status -z` 출력을 파일 메타 목록으로 파싱한다(경량 경로용). */
function parseNameStatus(out: string): Parsed[] {
  const parts = out.split("\0");
  const files: Parsed[] = [];
  for (let i = 0; i < parts.length; ) {
    const code = parts[i++];
    if (!code) break;
    const ch = code[0];
    if (ch === "R" || ch === "C") {
      const old = parts[i++];
      const path = parts[i++];
      if (!path) break;
      files.push({ path, ...(ch === "R" && old ? { old } : {}), status: ch === "R" ? "renamed" : "added", add: 0, del: 0, hunks: [] });
    } else {
      const path = parts[i++];
      if (!path) break;
      const status: Parsed["status"] = ch === "A" ? "added" : ch === "D" ? "deleted" : "modified";
      files.push({ path, status, add: 0, del: 0, hunks: [] });
    }
  }
  return files;
}

async function filesOfNameStatus(root: string, revs: string[]): Promise<{ files: Parsed[]; cut: boolean }> {
  const diff = await git(root, [...DIFF_NAME_STATUS, ...revs, "--"]);
  if (!diff.ok) throw new Error("git diff failed");
  const files = parseNameStatus(diff.out);
  if (diff.cut) files.pop();
  for (const f of files) {
    if (isSensitive(join(root, f.path))) f.secret = true;
  }
  return { files, cut: diff.cut };
}

function baseNameOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash >= 0 ? path.slice(slash + 1) : path;
}

/** 읽은 변경. 화면에 보낼 모양(pack)이 되기 전의 것이다. */
interface Found {
  files: Parsed[];
  about: Omit<DiffView, "sig" | "files" | "review" | "slices">;
  rev?: string;
}

/** 읽은 파일들을 화면에 보낼 모양으로: 차례를 맞추고, 지문을 내고, 긴 줄을 줄인다. */
function pack(root: string, { files: parsed, about, rev }: Found, review?: Review, slices?: Slices): ReadDiff {
  const files: DiffFile[] = parsed
    .slice(0, MAX_FILES)
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((f) => ({ ...f, hunks: f.hunks.map(shorten), hash: digest("sha1", JSON.stringify([f.status, f.old, f.hunks, f.add, f.del])).slice(0, 16), sha1: digest("sha1", f.path), sha256: digest("sha256", f.path) }));
  const { branch, base, landed, away } = about;
  const sig = digest("sha1", JSON.stringify([branch, base, landed, away, review, slices, files.map((f) => [f.path, f.hash, f.dirty])])).slice(0, 20);
  const cut = about.cut || parsed.length >= MAX_FILES;
  return { root, view: { sig, branch, base, files, ...(away ? { away } : {}), ...(landed ? { landed } : {}), ...(review ? { review } : {}), ...(slices ? { slices } : {}), ...(cut ? { cut } : {}) }, ...(rev ? { rev } : {}) };
}

/** 경량 모드(`/api/reply-files`)용 pack: 파일별 SHA1/SHA256·sig 해시 계산과 긴 줄 자르기를 생략한다. */
function packLight(root: string, { files: parsed, about, rev }: Found, review?: Review): ReadDiff {
  const files: DiffFile[] = parsed
    .slice(0, MAX_FILES)
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((f) => ({ ...f, hash: "", sha1: "", sha256: "" }));
  const { branch, base, landed, away } = about;
  const cut = about.cut || parsed.length >= MAX_FILES;
  return { root, view: { sig: "", branch, base, files, ...(away ? { away } : {}), ...(landed ? { landed } : {}), ...(review ? { review } : {}), ...(cut ? { cut } : {}) }, ...(rev ? { rev } : {}) };
}

async function untrackedMeta(root: string, path: string): Promise<Parsed | undefined> {
  const full = join(root, path);
  const info = await lstat(full).catch(() => undefined);
  if (!info?.isFile()) return undefined;
  return { path, status: "added", add: 0, del: 0, hunks: [], dirty: true, ...(isSensitive(full) ? { secret: true } : {}) };
}

/** 폴더의 브랜치가 바꾼 것(커밋한 것, 커밋 전의 고침, 추적 전 파일). */
async function ownDiff(repo: Repo, light?: LightDiffOptions, target?: string): Promise<Found> {
  const { root } = repo;
  let { branch } = repo;
  const base = await baseOf(repo, target ?? (branch ? mrs.get(mrKey(root, branch))?.answer.mr?.target : undefined));
  const fetchFiles = (revs: string[]) => (light && !light.needHunks ? filesOfNameStatus(root, revs) : filesOf(root, revs));
  const [diff, dirtyOut, newOut] = await Promise.all([
    fetchFiles([base.sha]),
    light ? Promise.resolve({ ok: true, out: "", cut: false }) : git(root, ["diff", "--name-only", "-z", "--no-ext-diff", "--ignore-submodules=dirty", "HEAD", "--"]),
    git(root, ["ls-files", "-z", "--others", "--exclude-standard"]),
  ]);
  let { files: parsed, cut } = diff;
  if (!light) {
    const dirty = new Set(names(dirtyOut.out));
    for (const f of parsed) if (dirty.has(f.path)) f.dirty = true;
  }
  const extra = names(newOut.out);
  if (!light) {
    for (let i = 0; i < extra.length && parsed.length < MAX_FILES; ) {
      const take = Math.min(extra.length - i, Math.max(UNTRACKED_CONCURRENCY, MAX_FILES - parsed.length));
      const batch = await mapConcurrent(extra.slice(i, i + take), UNTRACKED_CONCURRENCY, (path) => untracked(root, path));
      i += take;
      for (const f of batch) {
        if (f && parsed.length < MAX_FILES) parsed.push(f);
      }
    }
  } else {
    // 경량 모드: 응답 코드 상자에 언급된 파일만 untracked 본문(hunks)을 읽고, 미언급 파일은 경로 메타만 유지한다.
    const wantHunks = light.needHunks ? light.untrackedNames : undefined;
    const wantMeta = light.mentionedNames;
    const needFull: string[] = [];
    const needStat: string[] = [];
    const fastMeta: string[] = [];
    for (const path of extra) {
      const name = baseNameOf(path);
      if (wantHunks?.has(name)) needFull.push(path);
      else if (!wantMeta || wantMeta.has(name)) needStat.push(path);
      else fastMeta.push(path);
    }
    for (let i = 0; i < needFull.length && parsed.length < MAX_FILES; ) {
      const take = Math.min(needFull.length - i, Math.max(UNTRACKED_CONCURRENCY, MAX_FILES - parsed.length));
      const batch = await mapConcurrent(needFull.slice(i, i + take), UNTRACKED_CONCURRENCY, (path) => untracked(root, path));
      i += take;
      for (const f of batch) if (f && parsed.length < MAX_FILES) parsed.push(f);
    }
    for (let i = 0; i < needStat.length && parsed.length < MAX_FILES; ) {
      const take = Math.min(needStat.length - i, Math.max(UNTRACKED_CONCURRENCY, MAX_FILES - parsed.length));
      const batch = await mapConcurrent(needStat.slice(i, i + take), UNTRACKED_CONCURRENCY, (path) => untrackedMeta(root, path));
      i += take;
      for (const f of batch) if (f && parsed.length < MAX_FILES) parsed.push(f);
    }
    for (let i = 0; i < fastMeta.length && parsed.length < MAX_FILES; i += 1) {
      const path = fastMeta[i]!;
      // 추적 변경·언급 파일이 전혀 없을 때만 첫 일반 파일 여부를 확인해 깨진 심볼릭 링크로 landed 폴백이 막히지 않게 한다.
      if (parsed.length === 0) {
        const meta = await untrackedMeta(root, path);
        if (meta) parsed.push(meta);
      } else {
        parsed.push({ path, status: "added", add: 0, del: 0, hunks: [], dirty: true });
      }
    }
  }
  let landed: Landed | undefined;
  let away: Away | undefined;
  let rev: string | undefined;
  if (parsed.length === 0 && !cut) {
    const work = await lastWork(repo);
    const own = await landedOf(repo, base.name, work);
    // 지금 브랜치에서 들어간 것과 다른 브랜치에서 하던 것이 다 있으면 나중 일을 보인다.
    const other = work && work.at > (own?.landed?.at ?? 0) ? await otherOf(repo, work) : undefined;
    for (const it of [other, own && { repo, base: base.name, range: own }]) {
      if (!it) continue;
      const { from, to, landed: how } = it.range;
      const got = await fetchFiles([from, to]);
      // 들어갔지만 결국 달라진 것이 없으면 보여 줄 것도 없다.
      if (got.files.length === 0) continue;
      ({ files: parsed, cut } = got);
      rev = to;
      if (how) landed = { ...how, from: from.slice(0, 9), to: to.slice(0, 9) };
      if (it === other) {
        away = { here: branch, at: work!.at };
        branch = other.repo.branch;
        base.name = other.base;
      }
      break;
    }
  }
  return { files: parsed, about: { branch, base: base.name, landed, away, cut }, rev };
}

/** 세션의 로그에서 읽은 것: 읽고 있는 MR, 그 세션이 마지막으로 파일을 고친 시각, 변경을 하는 일 단위로 나눈 답. */
export interface Reading {
  mark?: MrMark;
  editedAt?: string;
  slices?: SliceMark;
}

/** 나눈 답이 그 MR(없으면 폴더의 변경)의 것이면 화면에 보낼 모양으로. moved 는 그 시각 뒤로 코드가 바뀌었는지 본다. */
async function slicesFor(id: number | undefined, slices: SliceMark | undefined, moved: (since: number) => Promise<boolean>): Promise<Slices | undefined> {
  if (!slices || (slices.mr ?? undefined) !== id) return undefined;
  return { at: slices.at, items: slices.items, ...((await moved(Date.parse(slices.at) || 0)) ? { moved: true } : {}) };
}

let diffSeq = 0;
const diffCache = new Map<string, { at: number; seq: number; value: ReadDiff | undefined }>();
const diffInflight = new Map<string, Promise<ReadDiff | undefined>>();
const lightDiffCache = new Map<string, { at: number; seq: number; value: ReadDiff | undefined }>();
const lightDiffInflight = new Map<string, Promise<ReadDiff | undefined>>();

/** 테스트 전용: readDiff / repoAt 의 짧은 TTL 캐시를 비운다. */
export function resetDiffCacheForTest(includeForge = false): void {
  diffCache.clear();
  diffInflight.clear();
  lightDiffCache.clear();
  lightDiffInflight.clear();
  repoStaticCache.clear();
  repoStaticInflight.clear();
  if (includeForge) {
    mrs.clear();
    known.clear();
    fetchFailed.clear();
  }
}

async function computeDiff(cwd: string, reading: Reading | undefined, pick: number | undefined, fresh: boolean, { light, explicit }: ReadDiffOptions = {}): Promise<ReadDiff | undefined> {
  const repo = await repoAt(cwd, fresh);
  if (!repo) return undefined;
  if (explicit && pick !== undefined && pick > 0 && !light) return pickedDiff(repo, cwd, reading, pick, fresh, explicit.fetch);
  const { root, remote } = repo;
  const { mark, editedAt, slices } = reading ?? {};
  const glance = mark?.glance === true && Math.abs(pick ?? 0) !== mark.id;
  const own = glance ? await ownDiff(repo, light) : undefined;
  if (light) {
    if (own && own.files.length > 0) return packLight(root, own);
    const seen = mark && (await reviewOf(repo, cwd, mark, editedAt, pick, fresh, true));
    if (!seen?.tip) return packLight(root, own ?? (await ownDiff(repo, light)), glance ? undefined : seen?.review);
    const { asked, tip } = seen;
    const branch = asked && `${asked.source}${asked.fork ? " (fork)" : ""}`;
    const target = asked?.mr.target;
    const sha = asked?.base && (await line(root, ["merge-base", asked.base, tip]));
    const base = sha ? { name: `${remote}/${target}`, sha } : await baseOf({ ...repo, branch, tip }, target);
    const { files, cut } = light.needHunks ? await filesOf(root, [base.sha, tip]) : await filesOfNameStatus(root, [base.sha, tip]);
    return packLight(root, { files, about: { branch, base: base.name, cut }, rev: tip }, seen.review);
  }
  const ownSlices = (id?: number): Promise<Slices | undefined> => slicesFor(id, slices, (since) => workedSince(repo, since));
  if (own && own.files.length > 0) return pack(root, own, undefined, await ownSlices());
  const seen = mark && (await reviewOf(repo, cwd, mark, editedAt, pick, fresh, false));
  if (!seen?.tip) return pack(root, own ?? (await ownDiff(repo)), glance ? undefined : seen?.review, (await ownSlices(seen?.here ? mark?.id : undefined)) ?? (await ownSlices()));
  return tipDiff(repo, seen.asked, seen.tip, seen.review!, slices);
}

/** MR 의 끝 커밋까지 바뀐 것. */
async function tipDiff(repo: Repo, asked: Numbered | undefined, tip: string, review: Review, slices: SliceMark | undefined): Promise<ReadDiff> {
  const { root, remote } = repo;
  const branch = asked && `${asked.source}${asked.fork ? " (fork)" : ""}`;
  const target = asked?.mr.target;
  const sha = asked?.base && (await line(root, ["merge-base", asked.base, tip]));
  const base = sha ? { name: `${remote}/${target}`, sha } : await baseOf({ ...repo, branch, tip }, target);
  let from = base.sha;
  if (from === tip) {
    // 이미 합쳐졌고 갈라진 자리를 물어 알지 못했다 — 합친 커밋을 찾아 그 앞과 견준다.
    const range = await landedOf({ ...repo, branch: branch ?? `#${review.id}`, tip }, base.name, undefined);
    if (range) from = range.from;
  }
  const { files, cut } = await filesOf(root, [from, tip]);
  const sliced = await slicesFor(review.id, slices, async (since) => Number(await line(root, ["show", "-s", "--format=%ct", tip])) * 1000 > since);
  return pack(root, { files, about: { branch, base: base.name, cut }, rev: tip }, review, sliced);
}

/**
 * 사람이 글에서 눌러 고른 MR. 세션이 읽는 MR 이 아니어도 그 번호를 읽는다. 폴더가 그 MR 의 브랜치에 있으면 올리기 전의 고침까지 든 폴더의
 * 변경을, 커밋을 끝내 얻지 못하면 파일 없이 그 MR 의 자리만(absent) 돌려준다.
 */
async function pickedDiff(repo: Repo, cwd: string, reading: Reading | undefined, id: number, fresh: boolean, fetch: boolean): Promise<ReadDiff> {
  const { root, branch, remote } = repo;
  const url = remote && (await line(root, ["remote", "get-url", remote]));
  if (!url) return pack(root, await ownDiff(repo));
  const mark = reading?.mark && (await sameRepo(repo, cwd, reading.mark, url)) ? reading.mark : undefined;
  const mine = mark?.id === id;
  const info = await numberOf(root, url, id, mine ? Date.parse(mark.at) || 0 : 0, fresh);
  const asked = info.got;
  let tip = await tipHere(root, id, info);
  if (fetch && (!tip || (asked && tip !== asked.head) || (asked?.base && !(await hasCommit(root, asked.base))))) tip = (await fetchMr(root, remote, forgeOf(url), id, asked)) ?? tip;
  const review: Review = { forge: forgeOf(url), id, shown: true, ...(mine ? {} : { picked: true }), ...(mark && !mine && !mark.glance ? { session: mark.id } : {}) };
  if (await onBranchOf(repo, asked, tip)) {
    const own = await ownDiff(repo, undefined, asked?.mr.target);
    // 다 합쳐져 폴더에 볼 것이 없으면 다른 브랜치의 것이 실릴 수 있다 — 고른 MR 이 아니다.
    if (own.files.length > 0 && !own.about.away) {
      const slices = await slicesFor(id, reading?.slices, (since) => workedSince(repo, since));
      return pack(root, own, { ...review, shown: false, own: true }, slices ?? (await slicesFor(undefined, reading?.slices, (since) => workedSince(repo, since))));
    }
  }
  if (!tip) return pack(root, { files: [], about: { branch: asked?.source, base: asked ? `${remote}/${asked.mr.target}` : "" } }, { ...review, absent: true });
  info.tip = tip;
  return tipDiff(repo, asked, tip, { ...review, at: tip.slice(0, 9), ...(branch ? { here: branch } : {}), ...(asked && asked.head !== tip ? { behind: true } : {}) }, reading?.slices);
}

function lightKeyOf(light: LightDiffOptions): string {
  const u = light.untrackedNames && light.untrackedNames.size > 0 ? [...light.untrackedNames].sort().join(",") : "";
  const m = light.mentionedNames && light.mentionedNames.size > 0 ? [...light.mentionedNames].sort().join(",") : "";
  return `${light.needHunks ? 1 : 0}\0${u}\0${m}`;
}

/**
 * 에이전트의 폴더에서 읽을 변경. git 저장소가 아니면 undefined.
 *
 * 세션이 남의 MR 을 읽는 중이면 그 MR 의 것을, 아니면 폴더의 브랜치가 바꾼 것을 읽는다. 제목이나 상태만 본 MR(glance)은 폴더에 볼 것이
 * 하나도 없을 때만 보인다. pick 은 화면이 고른 것이다: 0 은 폴더의 것, n 은 MR n, -n 은 MR n 말고 폴더의 것. 그 사이 세션이 다른 MR 로
 * 넘어갔으면 고른 것은 잊는다. opts.explicit 이면 pick 은 세션과 상관없이 사람이 고른 번호다.
 */
export async function readDiff(cwd: string, reading?: Reading, pick?: number, fresh = false, opts?: ReadDiffOptions): Promise<ReadDiff | undefined> {
  const light = opts?.light;
  const explicit = light ? undefined : opts?.explicit;
  const fullKey = `${cwd}\0${pick ?? ""}${explicit ? (explicit.fetch ? "!f" : "!") : ""}\0${reading ? JSON.stringify(reading) : ""}`;
  if (light) {
    if (!fresh) {
      // 직전에 계산된 전체 diff 캐시가 살아 있으면 경량 경로에서도 그대로 재사용한다.
      const fullHit = getLRU(diffCache, fullKey);
      if (fullHit && Date.now() - fullHit.at < DIFF_CACHE_TTL_MS) return fullHit.value;
    }
    const key = `${fullKey}\0L\0${lightKeyOf(light)}`;
    if (!fresh) {
      const hit = getLRU(lightDiffCache, key);
      if (hit && Date.now() - hit.at < DIFF_CACHE_TTL_MS) return hit.value;
      const inflight = lightDiffInflight.get(key);
      if (inflight) return inflight;
    }
    const seq = ++diffSeq;
    const promise = computeDiff(cwd, reading, pick, fresh, { light }).then((value) => {
      const prev = lightDiffCache.get(key);
      if (!prev || prev.seq < seq) {
        setBounded(lightDiffCache, key, { at: Date.now(), seq, value }, DIFF_CACHE_MAX);
      }
      return value;
    });
    if (!fresh) {
      const tracked = promise.finally(() => {
        if (lightDiffInflight.get(key) === tracked) lightDiffInflight.delete(key);
      });
      lightDiffInflight.set(key, tracked);
      return tracked;
    }
    return promise;
  }

  if (!fresh) {
    const hit = getLRU(diffCache, fullKey);
    if (hit && Date.now() - hit.at < DIFF_CACHE_TTL_MS) return hit.value;
    const inflight = diffInflight.get(fullKey);
    if (inflight) return inflight;
  }
  const seq = ++diffSeq;
  const promise = computeDiff(cwd, reading, pick, fresh, { explicit }).then((value) => {
    // 요청 세대(seq)를 비교해 fresh=true 결과가 먼저 저장된 뒤 느린 fresh=false 요청이 옛 결과로 덮어쓰지 못하게 막는다.
    const prev = diffCache.get(fullKey);
    if (!prev || prev.seq < seq) {
      setBounded(diffCache, fullKey, { at: Date.now(), seq, value }, DIFF_CACHE_MAX);
    }
    return value;
  });
  if (!fresh) {
    const tracked = promise.finally(() => {
      if (diffInflight.get(fullKey) === tracked) diffInflight.delete(fullKey);
    });
    diffInflight.set(fullKey, tracked);
    return tracked;
  }
  return promise;
}

/**
 * 변경에 든 파일의 글 — 접어 둔 사이 줄을 펼칠 때 쓴다. rev 를 주면 그 커밋의 것, 없으면 지금 작업 폴더의 것. 저장소 밖을 가리키는
 * 링크와 큰 파일, 비밀은 읽지 않는다.
 */
export async function readDiffFile(root: string, path: string, rev?: string): Promise<string | undefined> {
  if (rev !== undefined) {
    if (isSensitive(join(root, path))) return undefined;
    // git show 는 저장소에 적힌 textconv 를 띄운다 — cat-file 은 담긴 글 그대로 준다.
    const r = await run(["git", "cat-file", "blob", `${rev}:${path}`], root, GIT_TIMEOUT_MS, MAX_TEXT_BYTES, QUIET);
    return r.ok && !r.cut ? r.out.replace(/\r\n/g, "\n") : undefined;
  }
  try {
    const [top, full] = await Promise.all([realpath(root), realpath(join(root, path))]);
    if (!full.startsWith(top + sep) || isSensitive(full)) return undefined;
    const info = await lstat(full);
    if (!info.isFile() || info.size > MAX_TEXT_BYTES) return undefined;
    return (await readFile(full, "utf8")).replace(/\r\n/g, "\n");
  } catch {
    return undefined;
  }
}

/** 저장소가 추적하는 파일들의 경로. rev 를 주면 그 커밋의 것. */
export async function repoFiles(root: string, rev?: string): Promise<string[]> {
  return names((await git(root, rev ? ["ls-tree", "-r", "-z", "--name-only", rev] : ["ls-files", "-z"])).out);
}

/** 폴더의 지금 글이 그 커밋의 것과 다른 파일들. */
export async function driftedFrom(root: string, rev: string, paths: readonly string[]): Promise<Set<string>> {
  if (paths.length === 0) return new Set();
  return new Set(names((await git(root, ["--literal-pathspecs", "diff", "--name-only", "-z", "--no-ext-diff", rev, "--", ...new Set(paths)])).out));
}

/** 그 커밋에 있는 파일들의 크기. 없는 경로는 빠진다. */
export async function blobSizes(root: string, rev: string, paths: readonly string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (paths.length === 0) return out;
  // 경로의 * 와 [ 를 무늬로 읽지 않는다.
  const r = await git(root, ["--literal-pathspecs", "ls-tree", "-r", "-l", "-z", rev, "--", ...new Set(paths)]);
  for (const row of names(r.out)) {
    const m = /^\d+ blob \S+\s+(\d+)\t([\s\S]+)$/.exec(row);
    if (m) out.set(m[2]!, Number(m[1]));
  }
  return out;
}

/** 그 커밋의 파일을 앞에서부터 max 바이트까지. 비밀이 든 파일은 읽지 않는다. */
export async function readBlob(root: string, rev: string, path: string, max: number): Promise<Uint8Array | undefined> {
  if (isSensitive(join(root, path))) return undefined;
  const r = await runBytes(["git", "cat-file", "blob", `${rev}:${path}`], root, GIT_TIMEOUT_MS, max, QUIET);
  return r.ok ? new Uint8Array(r.bytes.subarray(0, max)) : undefined;
}

// ── MR·PR ────────────────────────────────────────────────────────────

const mrs = new Map<string, { at: number; answer: MrAnswer }>();
const asking = new Map<string, Promise<MrAnswer>>();
const mrKey = (root: string, branch: string): string => `${root}\0${branch}`;

/** glab·gh 의 JSON 한 건을 우리 모양으로. 모르는 모양이면 undefined. */
export function mrFrom(forge: MergeRequest["forge"], raw: unknown): MergeRequest | undefined {
  const m = (Array.isArray(raw) ? raw[0] : raw) as Record<string, unknown> | undefined;
  if (!m || typeof m !== "object") return undefined;
  const s = (k: string): string => (typeof m[k] === "string" ? (m[k] as string) : "");
  const lab = forge === "gitlab";
  const id = Number(m[lab ? "iid" : "number"]);
  const url = s(lab ? "web_url" : "url");
  if (!Number.isInteger(id) || !/^https?:\/\//.test(url)) return undefined;
  const merged = s("state").toLowerCase() === "merged";
  return { forge, id, title: s("title"), url, body: s(lab ? "description" : "body"), target: s(lab ? "target_branch" : "baseRefName"), draft: m[lab ? "draft" : "isDraft"] === true, ...(merged ? { merged } : {}) };
}

const forgeOf = (url: string): MergeRequest["forge"] => (/(?:^|[/@.])github\.com[:/]/.test(url) ? "github" : "gitlab");
/** 그 호스트에 묻는 명령. 깔려 있지 않으면 없다. */
const toolOf = (forge: MergeRequest["forge"]): string | null => Bun.which(forge === "github" ? "gh" : "glab", { PATH: process.env.PATH });

/** glab·gh 로 묻는다. 묻는 창이나 새 판 안내가 답에 섞이지 않게 한다. */
function askTool(cmd: string[], root: string): Promise<Ran> {
  return run(cmd, root, FORGE_TIMEOUT_MS, MAX_TEXT_BYTES, { NO_PROMPT: "1", GH_PROMPT_DISABLED: "1", GLAB_CHECK_UPDATE: "false", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" });
}

async function askForge(repo: Repo): Promise<MrAnswer> {
  const { root, branch, remote } = repo;
  if (!branch || !remote) return { why: "none" };
  const [url, up] = await Promise.all([line(root, ["remote", "get-url", remote]), line(root, ["rev-parse", "--abbrev-ref", `${branch}@{upstream}`])]);
  // 올린 이름이 이 PC 의 이름과 다를 수 있다. 다만 기본 브랜치를 따라가게 해 둔 브랜치는 제 이름으로 올린 것이다.
  const pushed = up?.startsWith(`${remote}/`) ? up.slice(remote.length + 1) : undefined;
  const heads = [...new Set([pushed !== repo.main ? pushed : undefined, branch])].filter((b): b is string => b !== undefined && b !== repo.main);
  if (!url || heads.length === 0) return { why: "none" };
  const forge = forgeOf(url);
  const bin = toolOf(forge);
  if (!bin) return { why: "tool" };
  const sha = await line(root, ["rev-parse", `refs/heads/${branch}`]);
  // 열린 것이 없으면 합쳐진 것을 찾는다 — 합친 뒤에도 무엇을 왜 바꿨는지 읽는다.
  for (const merged of [false, true]) {
    for (const head of heads) {
      const cmd =
        forge === "github"
          ? [bin, "pr", "list", "--head", head, "--state", merged ? "merged" : "open", "--limit", "1", "--json", "number,title,url,body,baseRefName,isDraft,state,headRefOid"]
          : [bin, "mr", "list", "--source-branch", head, ...(merged ? ["--merged"] : []), "-P", "1", "-F", "json"];
      const r = await askTool(cmd, root);
      if (!r.ok) return { why: "failed" };
      try {
        const raw = JSON.parse(r.out || "[]") as Array<Record<string, unknown>>;
        const mr = mrFrom(forge, raw);
        // 같은 이름을 다시 쓴 브랜치에 예전 MR 의 설명을 붙이지 않는다 — 합쳐진 커밋이 지금 자리와 같을 때만.
        if (mr && (!merged || raw[0]?.[forge === "github" ? "headRefOid" : "sha"] === sha)) return { mr };
      } catch {
        return { why: "failed" };
      }
    }
  }
  return { why: "none" };
}

/** 그 브랜치(안 주면 폴더의 지금 브랜치)로 열린(없으면 그 커밋 그대로 합쳐진) MR·PR. 1분 동안 기억하고, fresh 면 다시 묻는다. */
export async function readMr(cwd: string, fresh = false, branch?: string): Promise<MrAnswer> {
  const repo = await repoAt(cwd, fresh);
  if (repo && branch) repo.branch = branch;
  if (!repo?.branch) return { why: "none" };
  const key = mrKey(repo.root, repo.branch);
  const hit = getLRU(mrs, key);
  if (hit && !fresh && Date.now() - hit.at < MR_TTL_MS) return hit.answer;
  let p = asking.get(key);
  if (!p) {
    p = askForge(repo).finally(() => asking.delete(key));
    asking.set(key, p);
  }
  const answer = await p;
  // 잠깐 닿지 못한 것이면 알던 MR 을 버리지 않는다 — 견주는 자리가 바뀌어 변경이 통째로 달라 보인다.
  if (answer.why === "failed" && hit?.answer.mr) return hit.answer;
  setBounded(mrs, key, { at: Date.now(), answer }, FORGE_CACHE_MAX);
  return answer;
}

// ── 세션이 읽고 있는 MR ──────────────────────────────────────────────────

/** 번호로 물은 MR: 화면에 보일 것과, 커밋이 어디서 갈라져 어디까지인지. */
export interface Numbered {
  mr: MergeRequest;
  /** 이 변경의 브랜치. */
  source: string;
  /** 다른 저장소(fork)에서 온 것 — 브랜치 이름이 같아도 이 폴더의 브랜치가 아니다. */
  fork: boolean;
  head: string;
  /** 견줄 쪽의 커밋. GitLab 은 갈라진 자리, GitHub 은 대상 브랜치의 끝이다. */
  base?: string;
}

/** glab api·gh pr view 의 답을 우리 모양으로. */
export function numberedFrom(forge: MergeRequest["forge"], raw: unknown): Numbered | undefined {
  const mr = mrFrom(forge, raw);
  const m = raw as Record<string, unknown>;
  if (!mr) return undefined;
  const refs = (forge === "gitlab" ? m.diff_refs : undefined) as Record<string, unknown> | null | undefined;
  const sha = (v: unknown): string | undefined => (typeof v === "string" && /^[0-9a-f]{40,64}$/.test(v) ? v : undefined);
  const head = forge === "gitlab" ? (sha(refs?.head_sha) ?? sha(m.sha)) : sha(m.headRefOid);
  const source = m[forge === "gitlab" ? "source_branch" : "headRefName"];
  if (!head || typeof source !== "string") return undefined;
  const base = sha(forge === "gitlab" ? refs?.base_sha : m.baseRefOid);
  const fork = forge === "gitlab" ? m.source_project_id !== m.target_project_id : m.isCrossRepository === true;
  return { mr, source, fork, head, ...(base ? { base } : {}) };
}

interface Known {
  at: number;
  got?: Numbered;
  /** 마지막으로 읽어 준 끝 커밋 — 그 뒤로 MR 에 새 커밋이 올라와도 받아 둔 데까지는 보인다. */
  tip?: string;
}

const known = new Map<string, Known>();
const askingId = new Map<string, Promise<Known>>();
const idKey = (root: string, id: number): string => `${root}\0#${id}`;

function askNumber(root: string, url: string, id: number): Promise<Known> {
  const key = idKey(root, id);
  let p = askingId.get(key);
  if (!p) {
    p = (async () => {
      const forge = forgeOf(url);
      const bin = toolOf(forge);
      const cmd = forge === "github" ? ["pr", "view", String(id), "--json", "number,title,url,body,baseRefName,baseRefOid,headRefName,headRefOid,isDraft,state,isCrossRepository"] : ["api", `projects/:id/merge_requests/${id}`];
      const r = bin ? await askTool([bin, ...cmd], root) : undefined;
      let got: Numbered | undefined;
      try {
        got = r?.ok ? numberedFrom(forge, JSON.parse(r.out)) : undefined;
      } catch {
        // 모르는 모양의 답.
      }
      const had = known.get(key);
      // 잠깐 닿지 못한 것이면 알던 것을 버리지 않는다.
      const now: Known = { at: Date.now(), got: got ?? had?.got, tip: had?.tip };
      setBounded(known, key, now, FORGE_CACHE_MAX);
      return now;
    })().finally(() => askingId.delete(key));
    askingId.set(key, p);
  }
  return p;
}

/** 그 번호의 MR. 아는 것이 있으면 바로 주고, 묵었으면 뒤에서 다시 묻는다. since 뒤로 물은 적이 없으면(에이전트가 새로 받았다) 기다린다. */
async function numberOf(root: string, url: string, id: number, since: number, fresh: boolean): Promise<Known> {
  const had = getLRU(known, idKey(root, id));
  if (!had || fresh || had.at < since) return askNumber(root, url, id);
  if (Date.now() - had.at > MR_TTL_MS) void askNumber(root, url, id);
  return had;
}

const hasCommit = async (root: string, sha: string): Promise<boolean> => (await git(root, ["cat-file", "-e", `${sha}^{commit}`])).ok;

/** 그 MR 의 끝 커밋 가운데 이 PC 에 있는 것: 지금의 끝, 앞서 읽어 준 것, 마지막으로 받은 것(FETCH_HEAD) 순. */
async function tipHere(root: string, id: number, info: Known): Promise<string | undefined> {
  const here = async (sha: string | undefined): Promise<boolean> => sha !== undefined && (await hasCommit(root, sha));
  if (await here(info.got?.head)) return info.got!.head;
  if (await here(info.tip)) return info.tip;
  const file = await line(root, ["rev-parse", "--git-path", "FETCH_HEAD"]);
  const text = file ? await readFile(resolve(root, file), "utf8").catch(() => "") : "";
  const sha = new RegExp(`^([0-9a-f]{40,64})\\t.*'refs/(?:merge-requests|pull)/${id}/head'`, "m").exec(text)?.[1];
  return (await here(sha)) ? sha : undefined;
}

// 묻는 창을 띄우지 않는다: 아이디·암호·호스트 확인을 물어야 하면 그대로 실패한다. 자격 증명 도우미와 ssh-agent 는 그대로 쓴다.
const NO_ASK = { ...QUIET, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "false", SSH_ASKPASS: "false", SSH_ASKPASS_REQUIRE: "force" };
// 객체만 받는다. --refmap= 이 없으면 git 이 받는 김에 refs/remotes/… 를 옮기고, 자동 정리도 띄운다.
const FETCH = ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--refmap=", "--no-recurse-submodules", "--no-auto-maintenance"];

const fetchFailed = new Map<string, number>();
const fetching = new Map<string, Promise<string | undefined>>();

/**
 * 고른 MR 의 끝 커밋과 갈라진 자리를 받아 온다. 끝 커밋을 얻었으면 그 sha. 같은 MR 을 동시에 받지 않고, 하나라도 못 받았으면 얼마 동안 다시
 * 받아 보지 않는다.
 */
function fetchMr(root: string, remote: string, forge: MergeRequest["forge"], id: number, asked: Numbered | undefined): Promise<string | undefined> {
  const key = idKey(root, id);
  const going = fetching.get(key);
  if (going) return going;
  if (Date.now() - (fetchFailed.get(key) ?? -Infinity) < FETCH_COOLDOWN_MS) return Promise.resolve(undefined);
  const far = (args: string[]): Promise<Ran> => run(["git", "-c", "core.fsmonitor=false", "-c", "core.quotepath=false", ...args], root, FETCH_TIMEOUT_MS, MAX_TEXT_BYTES, NO_ASK);
  const take = async (what: string, sha: string): Promise<boolean> => (await far([...FETCH, "--", remote, what])).ok && (await hasCommit(root, sha));
  const p = (async () => {
    const ref = `refs/${forge === "github" ? "pull" : "merge-requests"}/${id}/head`;
    // glab·gh 가 답하지 못했으면 끝 커밋이 무엇인지부터 원격에 묻는다 — FETCH_HEAD 를 쓰지 않아 받은 뒤에는 알 길이 없다.
    const head = asked?.head ?? /^([0-9a-f]{40,64})\t/.exec((await far(["ls-remote", "--", remote, ref])).out)?.[1];
    const got = head !== undefined && ((await hasCommit(root, head)) || (await take(ref, head)) || (await take(head, head)));
    let whole = got;
    if (got && asked?.base && !(await hasCommit(root, asked.base))) {
      const { target } = asked.mr;
      // 이름에 `:` 가 들면 받는 것이 아니라 이 PC 의 브랜치를 옮기는 말이 된다.
      whole = (await take(asked.base, asked.base)) || (/^[^\s:~^?*[\\]+$/.test(target) && (await take(`refs/heads/${target}`, asked.base)));
    }
    if (whole) fetchFailed.delete(key);
    else setBounded(fetchFailed, key, Date.now(), FORGE_CACHE_MAX);
    return got ? head : undefined;
  })().finally(() => fetching.delete(key));
  fetching.set(key, p);
  return p;
}

/** 그 뒤로 이 폴더에서 커밋했거나, 추적하는 파일을 고쳐 두었는지. */
async function workedSince(repo: Repo, since: number): Promise<boolean> {
  if (((await lastWork(repo))?.at ?? 0) > since) return true;
  const dirty = names((await git(repo.root, ["diff", "--name-only", "-z", "--no-ext-diff", "--ignore-submodules=dirty", "HEAD", "--"])).out);
  const times = await Promise.all(dirty.slice(0, MAX_FILES).map((p) => lstat(join(repo.root, p)).then((i) => i.mtimeMs, () => 0)));
  return times.some((at) => at > since);
}

/** 로그에서 읽은 번호가 이 저장소의 MR 인지. */
async function sameRepo({ root }: Repo, cwd: string, mark: MrMark, url: string): Promise<boolean> {
  if (mark.repo && !new RegExp(`[:/]${mark.repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\.git)?/?$`, "i").test(url)) return false;
  if (!mark.dir || mark.dir === root || mark.dir === cwd) return true;
  // 워크트리에서 받아도 커밋은 저장소가 함께 쓴다. 다른 저장소에서 받은 번호면 이 저장소의 같은 번호와는 남이다.
  const [ours, theirs] = await Promise.all([root, mark.dir].map((dir) => line(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"])));
  return ours !== undefined && ours === theirs;
}

/** 폴더가 그 MR 의 브랜치에 있는지 — 올리기 전의 고침까지 보이는 폴더의 변경이 맞다. 다만 MR 이 앞서 있으면 읽을 것은 그 앞선 코드다. */
async function onBranchOf({ root, branch, remote }: Repo, asked: Numbered | undefined, tip: string | undefined): Promise<boolean> {
  if (!asked || !branch || asked.fork) return false;
  if (branch !== asked.source && (await line(root, ["rev-parse", "--abbrev-ref", `${branch}@{upstream}`])) !== `${remote}/${asked.source}`) return false;
  const head = await line(root, ["rev-parse", "HEAD"]);
  return !tip || !head || head === tip || !(await isAncestor(root, head, tip));
}

/** 세션이 읽고 있는 MR. tip 이 있으면 그 변경을 보일 차례다. 폴더의 브랜치가 곧 그 MR 이면 here, 이 저장소의 MR 이 아니면 undefined. */
async function reviewOf(
  repo: Repo,
  cwd: string,
  mark: MrMark,
  editedAt: string | undefined,
  pick: number | undefined,
  fresh: boolean,
  skipForgeApi = false,
): Promise<{ review?: Review; asked?: Numbered; tip?: string; here?: true } | undefined> {
  const { root, branch, remote } = repo;
  const url = remote && (await line(root, ["remote", "get-url", remote]));
  if (!url) return undefined;
  if (!(await sameRepo(repo, cwd, mark, url))) return undefined;
  const since = Date.parse(mark.at) || 0;
  // 경량 모드(`/api/reply-files`)에서는 원격 glab·gh API 를 막지 않고 캐시·FETCH_HEAD 만으로 로컬 조회한다.
  const info = skipForgeApi ? (getLRU(known, idKey(root, mark.id)) ?? { at: 0 }) : await numberOf(root, url, mark.id, since, fresh);
  const asked = info.got;
  const tip = await tipHere(root, mark.id, info);
  if (await onBranchOf(repo, asked, tip)) return { here: true };
  const review: Review = { forge: forgeOf(url), id: mark.id, shown: false };
  if (!tip) return asked && { review: { ...review, absent: true }, asked };
  // 리뷰를 마치고 제 일을 시작했으면 그 일을 보인다. 파일을 고친 것이 이 폴더의 것인지는 git 에서 확인한다 — 옆 폴더나 임시 파일일 수 있다.
  const own = pick === 0 || pick === -mark.id || (pick !== mark.id && editedAt !== undefined && Date.parse(editedAt) > since && (await workedSince(repo, since)));
  if (own) return { review, asked };
  info.tip = tip;
  return { review: { ...review, shown: true, at: tip.slice(0, 9), ...(branch ? { here: branch } : {}), ...(asked && asked.head !== tip ? { behind: true } : {}) }, asked, tip };
}

/** 세션이 읽고 있는 MR 의 제목과 설명. 변경을 읽을 때 이미 물어 두었다. */
export async function readReviewMr(cwd: string, id: number, fresh = false): Promise<MrAnswer> {
  const repo = await repoAt(cwd, fresh);
  const url = repo?.remote && (await line(repo.root, ["remote", "get-url", repo.remote]));
  if (!url) return { why: "none" };
  const { got } = await numberOf(repo.root, url, id, 0, fresh);
  return got ? { mr: got.mr } : { why: toolOf(forgeOf(url)) ? "failed" : "tool" };
}
