// 월드가 따라 읽는 세션 로그 하나(Tracked)와, 그 로그가 가리키는 문서·카드의 표식.
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { agy } from "./adapters/agy.ts";
import { claude } from "./adapters/claude.ts";
import { codex } from "./adapters/codex.ts";
import { sakana } from "./adapters/sakana.ts";
import type { Harness } from "./adapters/types.ts";
import type { ArtifactMark, ArtifactMarks } from "./artifact.ts";
import type { CardKind } from "./seen.ts";
import type { LogSummary } from "./summary.ts";
import type { TailedLog } from "./tail.ts";

export const HARNESSES: Harness[] = [claude, agy, codex, sakana];

export function harnessFor(agent: string): Harness | undefined {
  const key = agent.toLowerCase().trim();
  return HARNESSES.find((h) => h.matches(key));
}

export interface Tracked {
  harness: Harness;
  path: string;
  tail: TailedLog<LogSummary>;
  /** 꼬리 창 앞의 리뷰 보고를 찾아본 로드(TailedLog.loads). 로그를 새로 읽을 때마다 한 번만 찾는다. */
  reviewScan?: number;
  /** 꼬리 창 앞의 문서(server/doc.ts)와 desk-look 을 알리는 행을 찾아본 로드. */
  docScan?: number;
  lookScan?: number;
  /** 꼬리 창 앞에서 이 세션이 받아 읽은 MR(server/mr-mark.ts)을 찾아본 로드. */
  mrScan?: number;
  /** 꼬리 창 앞의 AGY Orchestrator 호출 수를 찾아본 로드와 그 결과. */
  orchScan?: number;
  orchPrefix?: { planner: number; executor: number; phase: "planner" | "executor" };
  /** 문서 파일을 들여다본 때의 로그 시각과 그 경로, 고쳐진 시각. 로그가 움직일 때만 다시 본다. */
  doc?: { scan: number; path: string; at: number | undefined };
  /** 내놓은 글(server/artifact.ts)을 찾아본 때의 로그 시각과 찾은 것, 그 가운데 보여 주는 글. 로그가 움직일 때만 대화 폴더를 다시 본다. */
  artifact?: { scan: number; dir: string; found: ArtifactMarks; mark?: ArtifactMark };
}

export function sakanaProjectOf(logPath: string): string | undefined {
  const sessionsDir = dirname(logPath);
  const sakanaDir = dirname(sessionsDir);
  return basename(sessionsDir) === "sessions" && basename(sakanaDir) === ".sakana" ? dirname(sakanaDir) : undefined;
}

export function resolveDocPath(entry: Tracked, cwd?: string): string | undefined {
  const raw = entry.tail.state.doc?.path;
  if (!raw) return undefined;
  if (isAbsolute(raw)) return resolve(raw);
  const base = entry.tail.state.cwd || sakanaProjectOf(entry.path) || cwd;
  return base ? resolve(base, raw) : undefined;
}

/** 카드가 가리키는 보고·문서·아티팩트의 표식 — 다시 띄운 서버도 같은 값을 읽는다. */
export function cardStamp(entry: Tracked, kind: CardKind): string | undefined {
  const s = entry.tail.state;
  if (kind === "review") return s.review?.at;
  if (kind === "doc") {
    const path = resolveDocPath(entry);
    return s.doc && path ? `${path}@${s.doc.at}` : undefined;
  }
  const mark = entry.artifact?.mark;
  return mark ? `${mark.path}@${mark.at}:${mark.asked}` : undefined;
}
