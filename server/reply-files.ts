// 마지막 응답에 언급된 로컬 파일을 안전하게 목록화하고 읽어 준다.
//
// 보안 원칙:
// 1. 화면이 임의의 경로를 조합해 읽지 못하도록, 해당 에이전트의 마지막 응답(lastReply)에 실제로 언급된 경로만 허용한다.
// 2. 심볼릭 링크를 realpath() 로 푼 뒤 에이전트의 작업 폴더(cwd) 또는 그 저장소 루트(repoRoot) 아래인지 확인한다.
// 3. 프로젝트 안이라도 비밀 파일(.env, 개인키, .git 내부 등)은 차단한다.
//
// 에이전트는 경로를 줄여 적는 일이 많다(`Foo.kt:42`, `app/.../Foo.kt`). 폴더에 그대로 없으면 저장소가 추적하는 파일 가운데 그 이름으로
// 끝나는 하나를 찾는다. 세션이 남의 MR 을 읽는 중이면 폴더에 꺼내 둔 파일이 아니라 그 MR 에 올라온 커밋에서 찾고 읽는다 — 에이전트가
// 말하는 줄 번호가 그 커밋의 것이다.
import { open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import type { DiffFile, MergeRequest } from "../shared/diff.ts";
import {
  extractReplyFiles,
  parseFileRef,
  pathIn,
  type ReplyFileEntry,
  type ReplyFileKind,
  type ReplyFileRef,
  type ReplyFiles,
  type ReplyFileTextResponse,
} from "../shared/reply-files.ts";
import { blobSizes, driftedFrom, readBlob, readDiffFile, repoFiles } from "./diff.ts";
import { addedRows } from "./reply-code.ts";
import { isSensitive } from "./sensitive.ts";

export const MAX_PREVIEW_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_PREVIEW_TEXT_BYTES = 512 * 1024;
const MAX_READABLE_TEXT_FILE_BYTES = 5 * 1024 * 1024;
const BINARY_SNIFF_BYTES = 8 * 1024;

export interface ReplyFileContext {
  cwd: string;
  repoRoot?: string;
  lastReply?: string;
  /** 변경 읽기 창이 이 에이전트에게 보일 변경. git 저장소가 아니면 없다. */
  diff?: ReplyDiff;
}

export interface ReplyDiff {
  root: string;
  files: readonly DiffFile[];
  /** 작업 폴더의 것이 아닌 변경이면 그 끝 커밋. */
  rev?: string;
  /** 세션이 읽고 있는 MR 의 변경이면 그 MR. */
  review?: { forge: MergeRequest["forge"]; id: number };
}

export type ReadReplyFileResult =
  | { kind: "image"; contentType: string; bytes: Uint8Array; name: string; size: number; mtime: number }
  | { kind: "json"; body: ReplyFileTextResponse }
  | { kind: "missing" };

function sniffImageMime(b: Uint8Array, ext: string): string | null {
  const at = (offset: number, ...bytes: number[]) => b.length >= offset + bytes.length && bytes.every((v, i) => b[offset + i] === v);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  if (ext === "svg") {
    const head = Buffer.from(b.subarray(0, 512)).toString("utf8").trimStart();
    if (head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"))) return "image/svg+xml";
  }
  return null;
}

function looksBinary(b: Uint8Array): boolean {
  const len = Math.min(b.length, BINARY_SNIFF_BYTES);
  for (let i = 0; i < len; i += 1) {
    if (b[i] === 0) return true;
  }
  return false;
}

function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return resolve(homedir(), p.slice(2));
  return p;
}

/** `.git` 메타데이터만 읽어(git 프로세스 미실행) 동일 Git 저장소의 본체 및 연결된 모든 워크트리 루트를 찾는다. */
async function findCommonGitDir(startDir: string): Promise<string | null> {
  for (let d = resolve(startDir); d; d = dirname(d)) {
    const dotGit = join(d, ".git");
    try {
      const info = await stat(dotGit);
      if (info.isDirectory()) return dotGit;
      if (info.isFile()) {
        const raw = await readFile(dotGit, "utf8");
        const m = /^gitdir:\s*(.+)$/m.exec(raw);
        if (!m) return null;
        const gitDir = resolve(d, m[1]!.trim());
        try {
          const common = (await readFile(join(gitDir, "commondir"), "utf8")).trim();
          return common ? resolve(gitDir, common) : gitDir;
        } catch {
          return gitDir;
        }
      }
    } catch {
      // 이 층에는 .git 이 없다 — 상위로 올라간다.
    }
    if (dirname(d) === d) break;
  }
  return null;
}

const ROOTS_TTL_MS = 3_000;
const REPO_FILES_TTL_MS = 3_000;
const ROOTS_CACHE_MAX = 128;
const REPO_FILES_CACHE_MAX = 64;

const worktreeRootsCache = new Map<string, { at: number; roots: string[] }>();
const allowedRootsCache = new Map<string, { at: number; roots: string[] }>();
const repoFilesCache = new Map<string, { at: number; files: string[]; set: Set<string> }>();
const repoFilesInflight = new Map<string, Promise<{ files: string[]; set: Set<string> }>>();

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

/** 테스트 전용: 허용 루트·저장소 파일 목록 캐시를 비운다. */
export function resetReplyFilesCacheForTest(): void {
  worktreeRootsCache.clear();
  allowedRootsCache.clear();
  repoFilesCache.clear();
  repoFilesInflight.clear();
}

async function cachedRepoFiles(root: string, rev?: string): Promise<{ files: string[]; set: Set<string> }> {
  const key = `${root}\0${rev ?? ""}`;
  const now = Date.now();
  const hit = repoFilesCache.get(key);
  if (hit && now - hit.at < REPO_FILES_TTL_MS) return hit;
  let pending = repoFilesInflight.get(key);
  if (!pending) {
    pending = repoFiles(root, rev)
      .then((files) => {
        const entry = { at: Date.now(), files, set: new Set(files) };
        setBounded(repoFilesCache, key, entry, REPO_FILES_CACHE_MAX);
        return entry;
      })
      .finally(() => {
        if (repoFilesInflight.get(key) === pending) repoFilesInflight.delete(key);
      });
    repoFilesInflight.set(key, pending);
  }
  return pending;
}

async function worktreeRootsForCommonGitDir(commonGitDir: string): Promise<string[]> {
  const now = Date.now();
  const hit = worktreeRootsCache.get(commonGitDir);
  if (hit && now - hit.at < ROOTS_TTL_MS) return hit.roots;
  const dirs = [dirname(commonGitDir)];
  const worktreesDir = join(commonGitDir, "worktrees");
  try {
    const names = await readdir(worktreesDir);
    const linked = await Promise.all(
      names.map(async (name) => {
        const metaDir = join(worktreesDir, name);
        try {
          const raw = (await readFile(join(metaDir, "gitdir"), "utf8")).trim();
          return raw ? dirname(resolve(metaDir, raw)) : null;
        } catch {
          return null;
        }
      }),
    );
    for (const dir of linked) {
      if (dir) dirs.push(dir);
    }
  } catch {
    // 연결된 워크트리가 없는 저장소다.
  }
  setBounded(worktreeRootsCache, commonGitDir, { at: Date.now(), roots: dirs }, ROOTS_CACHE_MAX);
  return dirs;
}

async function allowedRoots(ctx: ReplyFileContext): Promise<string[]> {
  const cacheKey = `${ctx.cwd}\0${ctx.repoRoot ?? ""}`;
  const now = Date.now();
  const cached = allowedRootsCache.get(cacheKey);
  if (cached && now - cached.at < ROOTS_TTL_MS) return cached.roots;

  const candidates = new Set<string>();
  if (ctx.cwd) candidates.add(ctx.cwd);
  if (ctx.repoRoot) candidates.add(ctx.repoRoot);

  // cwd 와 repoRoot 가 같은 저장소(동일 commonGitDir)를 가리키면 worktrees/ 를 한 번만 스캔한다.
  const gitDirs = new Set<string>();
  const lookDirs = ctx.repoRoot && ctx.repoRoot !== ctx.cwd ? [ctx.cwd, ctx.repoRoot] : [ctx.cwd];
  const foundCommon = await Promise.all(lookDirs.map((d) => (d ? findCommonGitDir(d) : Promise.resolve(null))));
  for (const common of foundCommon) {
    if (common) gitDirs.add(common);
  }
  if (gitDirs.size > 0) {
    const groups = await Promise.all([...gitDirs].map((g) => worktreeRootsForCommonGitDir(g)));
    for (const group of groups) {
      for (const dir of group) candidates.add(dir);
    }
  }

  const roots: string[] = [];
  for (const dir of candidates) {
    if (!dir) continue;
    try {
      const real = await realpath(expandHome(dir));
      if (!roots.includes(real)) roots.push(real);
    } catch {
      // 존재하지 않는 루트(삭제된 워크트리 등)는 건너뛴다.
    }
  }
  setBounded(allowedRootsCache, cacheKey, { at: Date.now(), roots }, ROOTS_CACHE_MAX);
  return roots;
}

function isWithin(realPath: string, root: string): boolean {
  return realPath === root || realPath.startsWith(root.endsWith(sep) ? root : root + sep);
}

/** 상대 경로 폴백 시 검사할 동일 저장소 워크트리 루트 최대 수(과도한 realpath I/O 방지). */
const MAX_RELATIVE_ROOTS = 8;

function mentionsRoot(text: string, root: string): boolean {
  const candidates = [root];
  const home = homedir();
  const homePrefix = home.endsWith(sep) ? home : home + sep;
  if (root.startsWith(homePrefix)) candidates.push(`~/${root.slice(homePrefix.length)}`);
  for (const needle of candidates) {
    let idx = text.indexOf(needle);
    while (idx !== -1) {
      const before = idx > 0 ? text[idx - 1]! : "";
      const after = idx + needle.length < text.length ? text[idx + needle.length]! : "";
      const beforeOk = !before || !/[A-Za-z0-9._/-]/.test(before);
      const afterOk = !after || !/[A-Za-z0-9._-]/.test(after);
      if (beforeOk && afterOk) return true;
      idx = text.indexOf(needle, idx + 1);
    }
  }
  return false;
}

/**
 * 상대 경로 해석에 사용할 허용 루트 순서를 결정한다.
 * 1) 응답 본문에 명시적으로 언급된 동일 저장소 워크트리 루트(더 구체적인 긴 경로 우선)
 * 2) 기본 작업 폴더(cwd = roots[0]) 및 나머지 동일 저장소 워크트리(최대 MAX_RELATIVE_ROOTS개)
 */
function orderedRelativeRoots(roots: string[], lastReply: string | undefined): string[] {
  if (roots.length <= 1) return roots;
  const mentioned: string[] = [];
  const rest: string[] = [];
  for (const root of roots) {
    if (lastReply && mentionsRoot(lastReply, root)) mentioned.push(root);
    else rest.push(root);
  }
  mentioned.sort((a, b) => b.length - a.length);
  return [...mentioned, ...rest].slice(0, MAX_RELATIVE_ROOTS);
}

interface ResolvedFile {
  ref: ReplyFileRef;
  rel: string;
  size: number;
  mtime: number;
  /** 앞에서부터 max 바이트까지 읽는다. */
  read: (max: number) => Promise<Uint8Array>;
  /** 작업 폴더의 파일이면 링크를 푼 실제 자리. */
  realPath?: string;
}

type ResolveOutcome =
  | { status: "ok"; file: ResolvedFile }
  | { status: "missing" }
  | { status: "denied" };

async function resolveCandidate(ref: ReplyFileRef, candidate: string, roots: string[], relBase: string): Promise<ResolveOutcome> {
  // 허가된 루트 밖이거나 민감 파일인 경로는 존재 여부조차 드러내지 않고 즉시 거절한다.
  const lexicallyAllowed = roots.some((r) => isWithin(candidate, r)) && !isSensitive(candidate);
  if (!lexicallyAllowed) return { status: "denied" };
  let realPath: string;
  try {
    realPath = await realpath(candidate);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { status: "missing" };
    return { status: "denied" };
  }
  if (!roots.some((r) => isWithin(realPath, r))) return { status: "denied" };
  if (isSensitive(realPath)) return { status: "denied" };
  try {
    const info = await stat(realPath);
    if (!info.isFile()) return { status: "denied" };
    const rel = relative(relBase, realPath);
    return {
      status: "ok",
      file: {
        ref,
        realPath,
        rel: rel && !rel.startsWith("..") ? rel : ref.path,
        size: info.size,
        mtime: Math.round(info.mtimeMs),
        read: (max) => readHead(realPath, max),
      },
    };
  } catch {
    return { status: "denied" };
  }
}

async function resolveAllowed(ref: ReplyFileRef, roots: string[], relRoots: string[]): Promise<ResolveOutcome> {
  if (roots.length === 0) return { status: "denied" };
  const expanded = expandHome(ref.path);
  if (isAbsolute(expanded)) {
    return resolveCandidate(ref, resolve(expanded), roots, roots[0]!);
  }
  let sawMissing = false;
  for (const base of relRoots) {
    const outcome = await resolveCandidate(ref, resolve(base, expanded), roots, base);
    if (outcome.status === "ok") return outcome;
    if (outcome.status === "missing") sawMissing = true;
  }
  return sawMissing ? { status: "missing" } : { status: "denied" };
}

async function readHead(path: string, maxBytes: number): Promise<Uint8Array> {
  const fh = await open(path, "r");
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
    return new Uint8Array(buf.buffer, buf.byteOffset, bytesRead);
  } finally {
    await fh.close();
  }
}

interface Place {
  file?: ResolvedFile;
  /** 이 변경에 든 파일이면 그것. */
  diff?: DiffFile;
  missing?: boolean;
}

/** 응답에 적힌 경로마다 읽을 파일과, 이 변경의 어느 파일인지를 찾는다. */
async function locate(refs: readonly ReplyFileRef[], ctx: ReplyFileContext): Promise<Place[]> {
  const roots = await allowedRoots(ctx);
  const relRoots = orderedRelativeRoots(roots, ctx.lastReply);
  const { diff } = ctx;
  if (!diff) return Promise.all(refs.map(async (ref) => placeOf(await resolveAllowed(ref, roots, relRoots))));
  const { root, rev, review } = diff;
  // 이름이 바뀐 파일은 옛 이름으로 불러도 같은 파일이다.
  const changed = new Map<string, DiffFile>();
  for (const f of diff.files) if (f.old) changed.set(f.old, f);
  for (const f of diff.files) changed.set(f.path, f);
  const names = [...changed.keys()];
  const at = review ? rev : undefined;
  let listed: Promise<{ files: string[]; set: Set<string> }> | undefined;
  const tracked = (): Promise<{ files: string[]; set: Set<string> }> => (listed ??= cachedRepoFiles(root, at));
  /** 저장소 기준 경로. 같은 저장소의 어느 워크트리로 적었든 같은 파일이다. */
  const within = (path: string): string | undefined => {
    const top = roots.filter((r) => isWithin(path, r) && path !== r).sort((x, y) => y.length - x.length)[0];
    return top && relative(top, path);
  };

  if (at === undefined) {
    const places = await Promise.all(
      refs.map(async (ref): Promise<Place> => {
        const got = await resolveAllowed(ref, roots, relRoots);
        if (got.status === "ok") return { file: got.file, diff: isWithin(got.file.realPath!, root) ? changed.get(relative(root, got.file.realPath!)) : undefined };
        if (got.status === "denied") return {};
        const said = expandHome(ref.path);
        const path = isAbsolute(said) ? within(resolve(said)) : pathIn(said, names, (await tracked()).files);
        const again = path && !isAbsolute(said) ? await resolveCandidate(ref, join(root, path), roots, relRoots[0] ?? root) : got;
        return { ...placeOf(again), diff: path ? changed.get(path) : undefined };
      }),
    );
    if (rev === undefined) return places;
    // 이미 올렸거나 다른 브랜치의 변경이면 폴더의 파일은 그 뒤로 달라졌을 수 있다. 글이 다르면 줄 번호가 어느 쪽 것인지 알 수 없어,
    // 폴더의 파일을 미리 보게 둔다.
    const moved = await driftedFrom(root, rev, places.flatMap((p) => (p.file && p.diff ? [p.diff.path] : [])));
    return places.map((p) => (p.file && p.diff && moved.has(p.diff.path) ? { file: p.file } : p));
  }

  const { files: all, set: allSet } = await tracked();
  const cwd = await realpath(expandHome(ctx.cwd)).catch(() => root);
  const paths = refs.map((ref) => {
    const said = expandHome(ref.path);
    if (isAbsolute(said)) return within(resolve(said));
    const here = isWithin(cwd, root) ? relative(root, resolve(cwd, said)) : said;
    return allSet.has(here) ? here : pathIn(said, names, all);
  });
  const sizes = await blobSizes(root, at, paths.filter((p) => p !== undefined));
  return Promise.all(
    refs.map(async (ref, i) => {
      const path = paths[i];
      const size = path === undefined ? undefined : sizes.get(path);
      const own = path === undefined ? undefined : changed.get(path);
      if (path !== undefined && size !== undefined && !isSensitive(join(root, path))) {
        return { file: { ref, rel: path, size, mtime: 0, read: async (max: number) => (await readBlob(root, at, path, max)) ?? new Uint8Array(0) }, diff: own };
      }
      // MR 에 없는 것은 폴더에서 찾는다 — 에이전트가 따로 적어 둔 문서일 수 있다. MR 이 지운 파일은 폴더에 남아 있어도 지운 것이다.
      return own ? { diff: own } : placeOf(await resolveAllowed(ref, roots, relRoots));
    }),
  );
}

function placeOf(got: ResolveOutcome): Place {
  return got.status === "ok" ? { file: got.file } : got.status === "missing" ? { missing: true } : {};
}

/** 마지막 응답에 언급된 파일 가운데 읽을 수 있거나 이 변경에 든 것과, 옮겨 적은 코드에서 이 변경이 더한 줄. */
export async function listReplyFiles(ctx: ReplyFileContext): Promise<ReplyFiles> {
  const reply = ctx.lastReply;
  const refs = reply ? extractReplyFiles(reply) : [];
  if (!reply || refs.length === 0) return { files: [] };
  const places = await locate(refs, ctx);
  const files: ReplyFileEntry[] = [];
  for (const [i, { file, diff }] of places.entries()) {
    const ref = refs[i]!;
    if (!file && !diff) continue;
    let kind: ReplyFileKind = ref.kind;
    if (file && kind === "image") {
      if (file.size === 0 || file.size > MAX_PREVIEW_IMAGE_BYTES) kind = "binary";
      else {
        try {
          if (!sniffImageMime(await file.read(Math.min(file.size, 512)), ref.ext)) kind = "binary";
        } catch {
          continue;
        }
      }
    }
    files.push({
      path: ref.path,
      name: ref.name,
      rel: file?.rel ?? diff!.path,
      ext: ref.ext,
      kind,
      size: file?.size ?? 0,
      mtime: file?.mtime ?? 0,
      ...(ref.line !== undefined ? { line: ref.line } : {}),
      ...(ref.anchor ? { anchor: ref.anchor } : {}),
      ...(diff ? { diff: diff.path } : {}),
      ...(file ? {} : { gone: true }),
    });
  }
  const { diff } = ctx;
  const inDiff = new Map(refs.flatMap((ref, i) => (places[i]!.diff ? [[ref.path, places[i]!.diff!] as const] : [])));
  const added = diff && inDiff.size > 0 ? await addedRows(reply, (path) => inDiff.get(path), (f) => readDiffFile(diff.root, f.path, diff.rev)) : [];
  return { files, ...(added.length > 0 ? { added } : {}), ...(diff?.review ? { mr: diff.review.id } : {}) };
}

/** 마지막 응답에 언급된 특정 파일 하나를 읽어 미리보기 응답으로 만든다. */
export async function readReplyFile(ctx: ReplyFileContext, requestedPath: string): Promise<ReadReplyFileResult | null> {
  if (!ctx.lastReply || !requestedPath) return null;
  const parsed = parseFileRef(requestedPath);
  if (!parsed) return null;

  // 마지막 응답에 실제로 언급된 경로인지 확인한다.
  const mentioned = extractReplyFiles(ctx.lastReply).find((f) => f.path === parsed.path);
  if (!mentioned) return null;

  const [place] = await locate([mentioned], ctx);
  const item = place?.file;
  if (!item) return place?.missing || place?.diff ? { kind: "missing" } : null;
  const review = item.realPath === undefined ? ctx.diff?.review : undefined;

  const baseMeta = {
    path: item.ref.path,
    name: item.ref.name,
    rel: item.rel,
    ext: item.ref.ext,
    size: item.size,
    mtime: item.mtime,
    ...(parsed.line !== undefined ? { line: parsed.line } : mentioned.line !== undefined ? { line: mentioned.line } : {}),
    ...(parsed.anchor ? { anchor: parsed.anchor } : mentioned.anchor ? { anchor: mentioned.anchor } : {}),
    ...(review ? { of: review.forge === "gitlab" ? `MR !${review.id}` : `PR #${review.id}` } : {}),
  };

  if (item.ref.kind === "image") {
    if (item.size === 0 || item.size > MAX_PREVIEW_IMAGE_BYTES) {
      return { kind: "json", body: { ...baseMeta, kind: "binary" } };
    }
    const bytes = await item.read(item.size);
    const contentType = sniffImageMime(bytes, item.ref.ext);
    if (!contentType) {
      return { kind: "json", body: { ...baseMeta, kind: "binary" } };
    }
    return { kind: "image", contentType, bytes, name: item.ref.name, size: item.size, mtime: item.mtime };
  }

  if (item.size > MAX_READABLE_TEXT_FILE_BYTES) {
    return { kind: "json", body: { ...baseMeta, kind: "binary" } };
  }

  const readLen = Math.min(item.size, MAX_PREVIEW_TEXT_BYTES);
  const bytes = readLen > 0 ? await item.read(readLen) : new Uint8Array(0);
  if (looksBinary(bytes)) {
    return { kind: "json", body: { ...baseMeta, kind: "binary" } };
  }

  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  return {
    kind: "json",
    body: {
      ...baseMeta,
      kind: item.ref.kind === "markdown" ? "markdown" : "text",
      text,
      truncated: item.size > MAX_PREVIEW_TEXT_BYTES,
    },
  };
}
