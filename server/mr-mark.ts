// 세션이 읽고 있는 MR·PR 이 무엇인지 그 세션의 로그에서 알아본다.
//
// MR 을 리뷰하는 에이전트는 폴더의 브랜치를 바꾸지 않고 커밋만 읽는 일이 많다. 폴더의 브랜치만 보면 변경 읽기 창이 읽고 있는 MR 과
// 다른 것을 보이므로, 로그에서 번호를 읽어 둔다. 셋을 본다.
// - 번호를 주고 부른 리뷰 스킬(`/mr-review 12`). 커밋이 이미 PC 에 있으면 에이전트가 다시 받지 않아 이것이 유일한 표시일 때가 있다.
// - 에이전트가 코드를 받거나 견준 명령(`git fetch origin refs/merge-requests/12/head`, `glab mr diff 12`).
// - 제목이나 상태만 본 명령(`glab mr view 12`). 제 일을 하다 참고한 것일 수 있어 약한 표시(glance)로 따로 둔다. 번호 없이 MR 리뷰
//   스킬을 부른 뒤 처음 본 것은 그 리뷰의 대상이다.
// 번호만 여기서 얻고, 그 MR 이 이 저장소의 것인지와 커밋이 있는지는 읽을 때 확인한다(server/diff.ts).
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";

import type { ActivityKind } from "../shared/types.ts";
import type { LogSummary } from "./summary.ts";
import { type LogReader, markedLines } from "./tail.ts";

export interface MrMark {
  id: number;
  /** 그 명령이나 지시가 로그에 적힌 시각(ISO 글). */
  at: string;
  /** 명령을 돌린 폴더. 모르면 없다. */
  dir?: string;
  /** 명령에 적힌 저장소(`group/app`). 적지 않았으면 그 폴더의 것이다. */
  repo?: string;
  /** 제목이나 상태만 보았다. */
  glance?: true;
}

/** 코드를 받거나 견주는 명령. 한 명령 안에서만 찾는다(`;`, `&&`, `|`, 줄바꿈을 넘지 않는다). */
const PULLS = [
  // git fetch origin refs/merge-requests/12/head · git fetch -q origin main pull/12/head:pr-12. 한 명령에 여럿을 적을 수 있어 앞을 되짚어 본다.
  /(?<=\bfetch\b[^\n;|&]*)\b(?:merge-requests|pull)\/(\d+)\/(?:head|merge)\b/g,
  // glab mr diff 12 --raw · gh pr diff '#12' · gh pr diff https://github.com/a/b/pull/12
  /\b(?:glab\s+mr|gh\s+pr)\s+diff\b[^\n;|&]*?(?:[\s'"][#!]?|\/(?:pull|merge_requests)\/)(\d+)(?=[\s'";|&)]|$)/g,
  // glab api projects/:id/merge_requests/12/changes · gh api repos/a/b/pulls/12/files
  /(?<=\bapi\b[^\n;|&]*)\b(?:merge_requests|pulls)\/(\d+)\/(?:changes|diffs|raw_diffs|files)\b/g,
];
/** 제목이나 상태를 묻는 명령. */
const LOOKS = [
  // glab mr view 12 --comments · gh pr view https://github.com/a/b/pull/12
  /\b(?:glab\s+mr|gh\s+pr)\s+view\b[^\n;|&]*?(?:[\s'"][#!]?|\/(?:pull|merge_requests)\/)(\d+)(?=[\s'";|&)]|$)/g,
  // glab api projects/:id/merge_requests/12 · gh api repos/a/b/pulls/12/comments
  /(?<=\bapi\b[^\n;|&]*)\b(?:merge_requests|pulls)\/(\d+)(?=[/?\s'";|&)]|$)/g,
];
/** 위의 명령이 들었을 수 있는 글. JSON 으로 적힌 줄에서도 듣게 느슨하게 본다. */
const MAYBE_PULL = /\b(?:merge-requests|pull)\/\d+\/(?:head|merge)|\b(?:mr|pr)\s+diff\b|\b(?:merge_requests|pulls)\/\d+\/(?:changes|diffs|raw_diffs|files)/;
const MAYBE_LOOK = /\b(?:mr|pr)\s+view\b|\b(?:merge_requests|pulls)\/\d/;

/** 스킬을 부른 말의 이름과 나머지: `/mr-review 12`, `/code-review ultra 12`, `$pr-review 12`(codex). */
const CALL = /^\s*[/$]([\w:-]+)(?=\s|$)[ \t]*([^\n]{0,300})/;
const REVIEWS = /(?:^|[-_:])(?:mr|pr|(?:ultra)?review)(?:$|[-_:])/i;
/** 이름부터 MR·PR 을 다루는 스킬. `/code-review` 를 번호 없이 부르면 제 변경을 보는 것이다. */
const REVIEWS_MR = /(?:^|[-_:])(?:mr|pr)(?:$|[-_:])/i;
const MAYBE_CALL = /(?:[/$]|"skill":")[\w:-]{0,60}?(?:mr|pr|review)[\w-]{0,40}(?:<\/command-name>|["\\ \t])/i;

/** 이보다 긴 명령은 글을 적어 넣는 것이다. 아래의 무늬들은 길이의 제곱까지 걸릴 수 있어 읽지 않는다. */
const MAX_COMMAND = 10_000;

const HEREDOC = /<<-?\s*(["']?)(\w+)\1[^\n]*\n[\s\S]*?\n[ \t]*\2(?=\s|$)/g;
/** 폴더를 옮기는 말(`cd x`, `git -C x`). */
const MOVE = /(?:^|[\s;&|(])(?:cd|git\s+-C)\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|)]+))/g;
/** 저장소를 이름으로 적은 말: `-R a/b`, MR 의 주소, `repos/a/b/pulls`, `projects/a%2Fb/merge_requests`, 원격 대신 적은 주소. */
const REPO =
  /\s(?:-R|--repo)[\s=]+["']?(?:https?:\/\/[^/\s]+\/)?([^\s"']+)|https?:\/\/[^/\s]+\/([^\s"']+?)\/(?:-\/)?(?:merge_requests|pull)\/\d|\brepos\/([^/\s]+\/[^/\s]+)\/pulls\/|\bprojects\/([^/\s:]+)\/merge_requests\/|\bfetch\b.*?https?:\/\/[^/\s]+\/([^\s"']+)/;

/** 그 자리를 품은 명령 하나. */
function commandAt(text: string, at: number): string {
  const from = Math.max(...["\n", ";", "|", "&"].map((c) => text.lastIndexOf(c, at))) + 1;
  return text.slice(from).split(/[\n;|&]/, 1)[0]!;
}

function commandOf(input: unknown): { text: string; dir?: string } | undefined {
  if (typeof input === "string") return { text: input };
  if (typeof input !== "object" || input === null) return undefined;
  const o = input as Record<string, unknown>;
  const raw = o.command ?? o.cmd ?? o.CommandLine ?? o.code;
  const text = typeof raw === "string" ? raw : Array.isArray(raw) ? raw.filter((x) => typeof x === "string").join(" ") : "";
  const dir = o.workdir ?? o.Cwd ?? o.cwd;
  return text ? { text, ...(typeof dir === "string" && dir ? { dir } : {}) } : undefined;
}

/** 도구 호출이 MR 의 코드를 받거나 견주는 것이면 그 MR. 여럿을 한꺼번에 받은 것은 훑어보는 일이라 세지 않는다. cwd 는 세션의 작업 폴더. */
export function mrOfCall(input: unknown, cwd: string | undefined): Omit<MrMark, "at"> | undefined {
  const cmd = commandOf(input);
  // 거의 모든 명령이 여기서 끝난다.
  if (!cmd || cmd.text.length > MAX_COMMAND || !(MAYBE_PULL.test(cmd.text) || MAYBE_LOOK.test(cmd.text))) return undefined;
  // 문서나 스크립트로 적어 넣는 글 속의 명령은 돌린 것이 아니다.
  const text = cmd.text.replace(HEREDOC, " ");
  const find = (list: readonly RegExp[]): RegExpExecArray[] => list.flatMap((re) => [...text.matchAll(re)]);
  let hits = find(PULLS);
  const glance = hits.length === 0;
  if (glance) hits = find(LOOKS);
  if (hits.length === 0 || new Set(hits.map((m) => m[1])).size > 1) return undefined;
  const id = Number(hits[0]![1]);
  if (!Number.isSafeInteger(id) || id <= 0) return undefined;

  let dir = cmd.dir ?? cwd;
  const until = Math.max(...hits.map((m) => m.index + m[0].length));
  for (const m of text.slice(0, until).matchAll(MOVE)) {
    const to = (m[1] ?? m[2] ?? m[3])!;
    // 어디로 옮겼는지 모르면 어느 저장소의 번호인지도 모른다.
    if (/[$`]/.test(to)) return undefined;
    dir = resolve(dir ?? "/", to.replace(/^~(?=\/|$)/, homedir()));
  }
  const said = REPO.exec(commandAt(text, hits[0]!.index));
  const repo = (said?.[1] ?? said?.[2] ?? said?.[3] ?? said?.[4]?.replace(/%2f/gi, "/") ?? said?.[5])?.replace(/(?:\.git)?\/?$/, "");
  // 번호로만 적은 프로젝트(projects/123)나 변수는 어느 저장소인지 맞춰 볼 수 없다.
  if (repo && /^\d+$|[$`]/.test(repo)) return undefined;
  return { id, ...(dir ? { dir } : {}), ...(repo ? { repo } : {}), ...(glance ? { glance } : {}) };
}

/** 리뷰 스킬을 부른 말이면 그 대상. 번호나 주소를 주지 않았으면 빈 것이다. */
export function reviewCall(said: string): { id?: number; repo?: string } | undefined {
  const [, name = "", rest = ""] = CALL.exec(said) ?? [];
  if (!REVIEWS.test(name)) return undefined;
  const words = rest.split(/\s+/);
  for (const [i, w] of words.entries()) {
    // `--max-findings 5` 의 5 는 그 설정의 값이다.
    if (words[i - 1]?.startsWith("--max")) continue;
    const url = /^https?:\/\/[^/]+\/(.+?)\/(?:-\/)?(?:merge_requests|pull)\/(\d{1,9})(?:$|[/?#])/.exec(w);
    const id = Number(url?.[2] ?? /^[!#]?(\d{1,9})$/.exec(w)?.[1]);
    if (id > 0) return { id, ...(url ? { repo: url[1] } : {}) };
  }
  return REVIEWS_MR.test(name) ? {} : undefined;
}

/** 에이전트가 스스로 부른 스킬(Claude 의 Skill 도구)을 사람이 친 모양으로. */
function skillCall(input: unknown): string {
  const { skill, args } = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
  return typeof skill === "string" ? `/${skill} ${typeof args === "string" ? args : ""}` : "";
}

/** 활동 하나를 읽고 있는 MR 에 반영한다. */
export function noteMr(s: LogSummary, kind: ActivityKind, text: string, input: unknown, at: string): void {
  if (kind !== "user" && kind !== "tool") return;
  const call = reviewCall(kind === "user" ? text : skillCall(input));
  if (call) {
    const { id, repo } = call;
    if (id) s.mr = { id, at, ...(s.cwd ? { dir: s.cwd } : {}), ...(repo ? { repo } : {}) };
    s.mrAsked = !id;
    return;
  }
  const mr = kind === "tool" ? mrOfCall(input, s.cwd) : undefined;
  if (!mr) return;
  if (mr.glance && !s.mrAsked) {
    s.mrSeen = { ...mr, at };
    return;
  }
  s.mr = sure({ ...mr, at });
  s.mrAsked = false;
}

/** 본 것만으로도 읽고 있는 MR 임을 알 때, 약한 표시를 뗀다. */
function sure({ glance, ...mark }: MrMark): MrMark {
  return mark;
}

/** 꼬리 창 앞을 거슬러 찾을 한도. 창을 열 때 한 번만 찾으므로 리뷰 보고(8MB)보다 멀리 본다 — 32MB 에 100ms 안쪽이다. */
export const MR_MAX_BACK = 32 * 1024 * 1024;
export const MR_MARKS: readonly Buffer[] = [
  ...["merge-requests/", "/merge_requests/", "pull/", "/pulls/", " mr diff", " pr diff", " mr view", " pr view"],
  ...["<command-name>/", '"name":"Skill"', "/mr-", "$mr-", "/pr-", "$pr-", "/review ", "-review "],
].map((x) => Buffer.from(x));

/** 줄에 MR 관련 명령·호출이 들어 있을 가능성이 있는지 빠르게 거른다. */
export function maybeMrLine(line: string): boolean {
  return MAYBE_PULL.test(line) || MAYBE_LOOK.test(line) || MAYBE_CALL.test(line);
}

/** 역방향 스캔에서 MR 마크를 추적하는 상태 기계(단일 패스 통합 스캔과 공유한다). */
export interface MrScanner {
  readonly done: boolean;
  feed(s: LogSummary): void;
  result(): MrMark | undefined;
}

export function createMrScanner(after?: MrMark): MrScanner {
  let done = false;
  let found: MrMark | undefined;
  let glance: MrMark | undefined;
  /** 지금 읽는 줄의 바로 뒤에서 본 것. */
  let next = after;
  return {
    get done() {
      return done;
    },
    feed(s: LogSummary) {
      if (done) return;
      if (s.mr) {
        found = s.mr;
        done = true;
        return;
      }
      // 번호 없이 부른 리뷰가 그 뒤에 본 MR 이다. 이보다 앞의 것은 지난 리뷰다.
      if (s.mrAsked) {
        found = next && sure(next);
        done = true;
        return;
      }
      glance ??= s.mrSeen;
      next = s.mrSeen ?? next;
    },
    result() {
      return done ? found : glance;
    },
  };
}

/**
 * 꼬리 창(before 부터) 앞에서 마지막으로 읽은 MR. 없으면 마지막으로 제목이나 상태를 본 MR. 리뷰는 처음에 한 번 부르고 길게 이야기하므로,
 * 다시 띄운 서버의 꼬리 창에는 그 명령이 없는 일이 많다. 걸린 줄만 같은 리더로 풀어, 대화에 인용된 명령이 아니라 돌린 명령인지 가린다.
 * after 는 꼬리 창 안에서 제목이나 상태를 본 MR 이다.
 */
export async function findMrMark(path: string, before: number, reader: LogReader<LogSummary>, after?: MrMark): Promise<MrMark | undefined> {
  const scanner = createMrScanner(after);
  const file = await open(path, "r");
  try {
    for await (const { pos, line } of markedLines(file, Math.max(0, before - MR_MAX_BACK), before, MR_MARKS, true)) {
      if (!maybeMrLine(line) || (reader.want && !reader.want(line))) continue;
      try {
        const s = reader.init();
        reader.feed(s, JSON.parse(line), pos);
        scanner.feed(s);
        if (scanner.done) return scanner.result();
      } catch {
        // 쓰는 중이거나 잘린 줄.
      }
    }
    return scanner.result();
  } finally {
    await file.close();
  }
}
