// AGY 가 사람에게 읽으라고 남긴 글(아티팩트)을 찾아 읽는다.
//
// AGY 는 구현 계획·제안서·보고서 같은 글을 대화 폴더(`brain/<id>/`)에 마크다운으로 쓰고, 곁에 `<이름>.md.metadata.json` 을 둔다.
// 그 안의 userFacing 이 참이면 사람에게 보이는 글이다 — 터미널에는 "1 artifact · /artifact to review" 한 줄만 보이고 글은
// 터미널 안의 검토 창에서만 읽힌다. requestFeedback 까지 참이면 승인을 바라는 글이고(구현 계획·제안서), 아니면 읽기만 하는
// 보고서다. 거짓인 값은 곁 파일에 아예 적히지 않는다. Claude 의 플랜 카드와 달리 아무것도 막고 있지 않고 턴은 끝나 있다.
//
// 어느 글인지는 로그가 아니라 곁 파일로 고른다. 로그(`write_file` 의 ArtifactMetadata)는 꼬리 창 밖으로 밀려나거나
// 줄인 사본(transcript.jsonl)에서는 인자가 잘리고, 같은 표시가 대화 폴더 밖의 파일에도 붙는다.
import { lstat, readFile, readdir, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

import { isRecord } from "./summary.ts";

/** 이보다 큰 글은 읽지 않는다 — 이 길은 휴대폰에서도 닿는다. */
const MAX_ARTIFACT_BYTES = 512 * 1024;
const META = ".md.metadata.json";
const ARTIFACT_CACHE_MAX = 128;
const ARTIFACT_MISS_MS = 2_000;

export interface ArtifactMark {
  /** 글 파일의 절대 경로(대화 폴더 바로 아래의 .md). */
  path: string;
  /** 글이 마지막으로 고쳐진 시각(ms). */
  at: number;
  /** 글을 내놓은 시각(ms, 곁 파일의 updatedAt). 이 뒤에 지시가 갔으면 답한(지나간) 것이다. */
  asked: number;
  /** 승인을 바란 글이다(requestFeedback). 아니면 읽기만 하는 보고서다. */
  ask: boolean;
}

export interface ArtifactMarks {
  /** 가장 최근에 내놓은 글. */
  latest?: ArtifactMark;
  /** 승인을 바란 글 가운데 가장 최근 것 — 그 뒤에 보고서가 쓰여도 답하기 전에는 이 글이 앞선다(world.ts). */
  ask?: ArtifactMark;
}

interface ArtifactPick {
  name: string;
  asked: number;
  ask: boolean;
}

interface CachedMeta {
  mtimeMs: number;
  size: number;
  pick?: ArtifactPick;
}

interface DirArtifactCache {
  dirMtimeMs?: number;
  missingAt?: number;
  metaNames: string[];
  metas: Map<string, CachedMeta>;
}

const dirCache = new Map<string, DirArtifactCache>();

function touchDirCache(dir: string, entry: DirArtifactCache): void {
  if (dirCache.has(dir)) dirCache.delete(dir);
  else if (dirCache.size >= ARTIFACT_CACHE_MAX) {
    const oldest = dirCache.keys().next().value;
    if (oldest !== undefined) dirCache.delete(oldest);
  }
  dirCache.set(dir, entry);
}

/** 테스트 전용: 아티팩트 디렉터리·메타 캐시를 비운다. */
export function resetArtifactCacheForTest(): void {
  dirCache.clear();
}

/** 글 파일이 마지막으로 고쳐진 시각. 파일이 아니거나(링크 포함) 너무 크면 undefined. */
async function mtimeOf(path: string): Promise<number | undefined> {
  try {
    const info = await lstat(path);
    return info.isFile() && info.size > 0 && info.size <= MAX_ARTIFACT_BYTES ? Math.round(info.mtimeMs) : undefined;
  } catch {
    return undefined;
  }
}

async function parseMetaFile(path: string, name: string): Promise<ArtifactPick | undefined> {
  let meta: unknown;
  try {
    meta = JSON.parse(await readFile(path, "utf8"));
  } catch {
    return undefined; // 쓰는 중이거나 모양이 다르다.
  }
  if (!isRecord(meta) || typeof meta.updatedAt !== "string") return undefined;
  const wantsAnswer = meta.requestFeedback === true;
  if (!wantsAnswer && meta.userFacing !== true) return undefined;
  const asked = Date.parse(meta.updatedAt);
  if (!Number.isFinite(asked)) return undefined;
  return { name: name.slice(0, -".metadata.json".length), asked, ask: wantsAnswer };
}

/** 대화 폴더에서 사람에게 내놓은 글 가운데 가장 최근 것과, 승인을 바란 글 가운데 가장 최근 것. */
export async function findArtifacts(dir: string): Promise<ArtifactMarks> {
  const now = Date.now();
  const cached = dirCache.get(dir);
  if (cached?.missingAt !== undefined && now - cached.missingAt < ARTIFACT_MISS_MS) return {};

  let dirMtimeMs: number;
  try {
    dirMtimeMs = (await stat(dir)).mtimeMs;
  } catch {
    touchDirCache(dir, { missingAt: now, metaNames: [], metas: new Map() });
    return {};
  }

  let entry: DirArtifactCache;
  if (cached && cached.dirMtimeMs === dirMtimeMs) {
    entry = cached;
    touchDirCache(dir, entry);
    if (entry.metaNames.length === 0) return {};
  } else {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      touchDirCache(dir, { missingAt: now, metaNames: [], metas: new Map() });
      return {};
    }
    const metaNames = names.filter((n) => n.endsWith(META));
    const metas = new Map<string, CachedMeta>();
    if (cached) {
      for (const name of metaNames) {
        const prev = cached.metas.get(name);
        if (prev) metas.set(name, prev);
      }
    }
    entry = { dirMtimeMs, metaNames, metas };
    touchDirCache(dir, entry);
    if (metaNames.length === 0) return {};
  }

  let latest: ArtifactPick | undefined;
  let ask: ArtifactPick | undefined;
  for (const name of entry.metaNames) {
    const full = join(dir, name);
    let st;
    try {
      st = await stat(full);
    } catch {
      entry.metas.delete(name);
      continue;
    }
    if (!st.isFile()) {
      entry.metas.delete(name);
      continue;
    }
    let metaEntry = entry.metas.get(name);
    if (!metaEntry || metaEntry.mtimeMs !== st.mtimeMs || metaEntry.size !== st.size) {
      metaEntry = { mtimeMs: st.mtimeMs, size: st.size, pick: await parseMetaFile(full, name) };
      entry.metas.set(name, metaEntry);
    }
    const pick = metaEntry.pick;
    if (!pick) continue;
    if (!latest || pick.asked > latest.asked) latest = pick;
    if (pick.ask && (!ask || pick.asked > ask.asked)) ask = pick;
  }

  const mark = async (pick: ArtifactPick | undefined): Promise<ArtifactMark | undefined> => {
    if (!pick) return undefined;
    const path = join(dir, pick.name);
    const at = await mtimeOf(path);
    return at === undefined ? undefined : { path, at, asked: pick.asked, ask: pick.ask };
  };
  const found: ArtifactMarks = { latest: await mark(latest) };
  found.ask = ask === latest ? found.latest : await mark(ask);
  return found;
}

export interface ArtifactText {
  /** 파일 이름. */
  name: string;
  text: string;
  /** 고쳐진 시각(ms). */
  at: number;
}

/** dir 바로 아래의 .md 만 읽는다. */
export async function readArtifact(dir: string, path: string): Promise<ArtifactText | undefined> {
  const full = resolve(path);
  if (dirname(full) !== resolve(dir) || !full.endsWith(".md") || basename(full).startsWith(".")) return undefined;
  const at = await mtimeOf(full);
  if (at === undefined) return undefined;
  try {
    return { name: basename(full), text: await readFile(full, "utf8"), at };
  } catch {
    return undefined;
  }
}
