// 마지막 응답에 언급된 로컬 파일을 안전하게 목록화하고 읽어 준다.
//
// 보안 원칙:
// 1. 화면이 임의의 경로를 조합해 읽지 못하도록, 해당 에이전트의 마지막 응답(lastReply)에 실제로 언급된 경로만 허용한다.
// 2. 심볼릭 링크를 realpath() 로 푼 뒤 에이전트의 작업 폴더(cwd) 또는 그 저장소 루트(repoRoot) 아래인지 확인한다.
// 3. 프로젝트 안이라도 비밀 파일(.env, 개인키, .git 내부 등)은 차단한다.
import { open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import {
  extractReplyFiles,
  parseFileRef,
  type ReplyFileEntry,
  type ReplyFileKind,
  type ReplyFileRef,
  type ReplyFileTextResponse,
} from "../shared/reply-files.ts";

export const MAX_PREVIEW_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_PREVIEW_TEXT_BYTES = 512 * 1024;
const MAX_READABLE_TEXT_FILE_BYTES = 5 * 1024 * 1024;
const BINARY_SNIFF_BYTES = 8 * 1024;

export interface ReplyFileContext {
  cwd: string;
  repoRoot?: string;
  lastReply?: string;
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

const SAFE_ENV_NAMES = new Set([".env.example", ".env.sample", ".env.template", ".env.dist"]);

/** 프로젝트 안이라도 미리보기로 내주면 안 되는 민감 파일인가. */
export function isSensitive(realPath: string): boolean {
  const parts = realPath.split(sep);
  if (parts.includes(".git") || parts.includes(".ssh") || parts.includes(".gnupg")) return true;
  const name = basename(realPath).toLowerCase();
  if ((name === ".env" || name.startsWith(".env.")) && !SAFE_ENV_NAMES.has(name)) return true;
  if (name === ".npmrc" || name === ".netrc" || name === ".pypirc" || name === "credentials.json") return true;
  if (/^id_(rsa|dsa|ecdsa|ed25519)(\.|$)/.test(name)) return true;
  if (/\.(pem|key|p12|pfx|jks|keystore)$/.test(name)) return true;
  if (/^secrets?\.(json|ya?ml|toml|env)$/.test(name)) return true;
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

async function repoWorktreeRoots(startDir: string): Promise<string[]> {
  const commonGitDir = await findCommonGitDir(startDir);
  if (!commonGitDir) return [];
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
  return dirs;
}

async function allowedRoots(ctx: ReplyFileContext): Promise<string[]> {
  const candidates: string[] = [];
  if (ctx.cwd) candidates.push(ctx.cwd);
  if (ctx.repoRoot) candidates.push(ctx.repoRoot);
  if (ctx.cwd) candidates.push(...(await repoWorktreeRoots(ctx.cwd)));
  if (ctx.repoRoot && ctx.repoRoot !== ctx.cwd) candidates.push(...(await repoWorktreeRoots(ctx.repoRoot)));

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
  realPath: string;
  rel: string;
  size: number;
  mtime: number;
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

/** 마지막 응답에 언급된 파일 중 실제로 존재하고 접근이 허용된 파일 목록을 돌려준다. */
export async function listReplyFiles(ctx: ReplyFileContext): Promise<ReplyFileEntry[]> {
  if (!ctx.lastReply) return [];
  const refs = extractReplyFiles(ctx.lastReply);
  if (refs.length === 0) return [];
  const roots = await allowedRoots(ctx);
  if (roots.length === 0) return [];
  const relRoots = orderedRelativeRoots(roots, ctx.lastReply);

  const resolved = await Promise.all(refs.map((ref) => resolveAllowed(ref, roots, relRoots)));
  const out: ReplyFileEntry[] = [];
  for (const outcome of resolved) {
    if (outcome.status !== "ok") continue;
    const item = outcome.file;
    let kind: ReplyFileKind = item.ref.kind;
    if (kind === "image") {
      if (item.size === 0 || item.size > MAX_PREVIEW_IMAGE_BYTES) kind = "binary";
      else {
        try {
          const head = await readHead(item.realPath, Math.min(item.size, 512));
          if (!sniffImageMime(head, item.ref.ext)) kind = "binary";
        } catch {
          continue;
        }
      }
    }
    out.push({
      path: item.ref.path,
      name: item.ref.name,
      rel: item.rel,
      ext: item.ref.ext,
      kind,
      size: item.size,
      mtime: item.mtime,
      ...(item.ref.line !== undefined ? { line: item.ref.line } : {}),
      ...(item.ref.anchor ? { anchor: item.ref.anchor } : {}),
    });
  }
  return out;
}

/** 마지막 응답에 언급된 특정 파일 하나를 읽어 미리보기 응답으로 만든다. */
export async function readReplyFile(ctx: ReplyFileContext, requestedPath: string): Promise<ReadReplyFileResult | null> {
  if (!ctx.lastReply || !requestedPath) return null;
  const parsed = parseFileRef(requestedPath);
  if (!parsed) return null;

  // 마지막 응답에 실제로 언급된 경로인지 확인한다.
  const mentioned = extractReplyFiles(ctx.lastReply).find((f) => f.path === parsed.path);
  if (!mentioned) return null;

  const roots = await allowedRoots(ctx);
  const relRoots = orderedRelativeRoots(roots, ctx.lastReply);
  const outcome = await resolveAllowed(mentioned, roots, relRoots);
  if (outcome.status === "missing") return { kind: "missing" };
  if (outcome.status !== "ok") return null;
  const item = outcome.file;

  const baseMeta = {
    path: item.ref.path,
    name: item.ref.name,
    rel: item.rel,
    ext: item.ref.ext,
    size: item.size,
    mtime: item.mtime,
    ...(parsed.line !== undefined ? { line: parsed.line } : mentioned.line !== undefined ? { line: mentioned.line } : {}),
    ...(parsed.anchor ? { anchor: parsed.anchor } : mentioned.anchor ? { anchor: mentioned.anchor } : {}),
  };

  if (item.ref.kind === "image") {
    if (item.size === 0 || item.size > MAX_PREVIEW_IMAGE_BYTES) {
      return { kind: "json", body: { ...baseMeta, kind: "binary" } };
    }
    const bytes = await readHead(item.realPath, item.size);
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
  const bytes = readLen > 0 ? await readHead(item.realPath, readLen) : new Uint8Array(0);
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
