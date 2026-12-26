// 변경 읽기(server/diff.ts → web/diff.ts)가 주고받는 모양.
import type { Slices } from "./slices.ts";

/** diff 한 토막. lines 는 git 이 준 그대로 첫 글자가 종류다(' ' 그대로, '+' 더함, '-' 뺌, '\' 파일 끝 줄바꿈 없음). */
export interface DiffHunk {
  /** 첫 줄의 번호 — 옛 파일과 새 파일. */
  o: number;
  n: number;
  /** git 이 찾은 둘레의 이름(함수·클래스 줄). */
  head: string;
  lines: string[];
  /** 너무 길어 앞부분만 실은 줄: [lines 의 자리, 뺀 글자 수]. */
  long?: Array<[number, number]>;
}

/** 한 줄에서 보이는 글자 수. 압축한 js·css 는 한 줄이 수십만 자라, 그대로 접어 그리면 휴대폰이 몇 초씩 멈춘다. */
const LINE_CHARS = 1000;

/** 너무 긴 줄의 앞부분과 뺀 글자 수. */
export function capLine(text: string): [text: string, more: number] {
  if (text.length <= LINE_CHARS) return [text, 0];
  // 두 칸짜리 글자(이모지)의 가운데를 자르지 않는다.
  const end = /[\uD800-\uDBFF]/.test(text[LINE_CHARS - 1]!) ? LINE_CHARS - 1 : LINE_CHARS;
  return [text.slice(0, end), text.length - end];
}

export interface DiffFile {
  path: string;
  /** 이름이 바뀌었으면 앞의 이름. */
  old?: string;
  status: "added" | "deleted" | "modified" | "renamed";
  add: number;
  del: number;
  hunks: DiffHunk[];
  binary?: boolean;
  /** 아직 커밋하지 않은 고침이 들어 있다(MR 에는 아직 없다). */
  dirty?: boolean;
  /** 줄이 너무 많아 앞부분만 실었다. */
  cut?: boolean;
  /** 비밀이 든 파일로 보여 내용을 싣지 않았다. */
  secret?: boolean;
  /** 이 파일의 변경을 가리는 지문 — '봤음' 표시가 고쳐진 뒤에는 풀리게 한다. */
  hash: string;
  /** 경로의 해시 — MR 설명의 코드 링크가 파일을 이것으로 가리킨다(GitLab 은 SHA-1, GitHub 은 SHA-256). */
  sha1: string;
  sha256: string;
}

export interface DiffView {
  /** 이 변경 전체의 지문. 화면이 들고 있는 것과 같으면 다시 보내지 않는다. */
  sig: string;
  /** 이 변경의 브랜치. 보통 체크아웃한 브랜치이고, 브랜치 없이 커밋을 직접 꺼냈으면 없다. */
  branch?: string;
  /** 체크아웃한 브랜치에는 볼 것이 없어, 이 폴더에서 마지막으로 커밋한 다른 브랜치(branch)를 대신 실었다. */
  away?: Away;
  /** 견준 곳의 이름(origin/main 등). */
  base: string;
  files: DiffFile[];
  /** 견줄 것이 남지 않아(이미 올렸거나 합쳤다) 그때 들어간 변경을 대신 실었다. */
  landed?: Landed;
  /** 이 세션이 코드를 받아 읽고 있는 MR·PR. 폴더의 브랜치가 곧 그 MR 이면 없다. */
  review?: Review;
  /** 파일이 너무 많거나 커서 뒤를 싣지 못했다. */
  cut?: boolean;
  /** 이 세션이 이 변경을 하는 일 단위로 나눈 덩어리들. */
  slices?: Slices;
}

/**
 * 세션이 코드를 받아 읽고 있는 MR(GitLab)·PR(GitHub). 리뷰하는 에이전트는 브랜치를 바꾸지 않고 커밋만 받아 읽는 일이 많아, 폴더의
 * 브랜치만 보면 읽고 있는 변경이 보이지 않는다.
 */
export interface Review {
  forge: MergeRequest["forge"];
  id: number;
  /** 지금 실은 것이 이 MR 의 변경인지. 아니면 폴더의 변경을 실었고, 화면에서 이리로 바꿀 수 있다. */
  shown: boolean;
  /** 읽은 커밋(짧은 해시). */
  at?: string;
  /** 폴더가 지금 있는 브랜치. */
  here?: string;
  /** 그 뒤로 MR 에 올라온 커밋이 이 PC 에는 아직 없다. */
  behind?: boolean;
  /** MR 의 커밋이 이 PC 에 하나도 없어 보일 수 없다. picked 와 함께면 받아 오지도 못했다 — 파일 없이 이 MR 자리만 보인다(shown). */
  absent?: boolean;
  /** 세션이 읽던 것이 아니라 사람이 글에서 눌러 고른 MR 이다. */
  picked?: boolean;
  /** 고른 MR 이 폴더의 지금 브랜치다 — 올리기 전의 고침까지 든 폴더의 변경을 실었다(shown 은 아니다). */
  own?: boolean;
  /** 이 세션이 따로 읽고 있는 MR 의 번호. 고른 MR 에서 그리로 돌아갈 때 쓴다. */
  session?: number;
}

export interface Away {
  /** 폴더가 지금 있는 브랜치. 브랜치 없이 커밋을 직접 꺼냈으면 없다. */
  here?: string;
  /** 그 다른 브랜치에 마지막으로 커밋한 때(ms). */
  at: number;
}

/** 이미 base 에 들어간 변경. push: 이 PC 에서 base 로 올린 것, merge: 이 브랜치를 base 에 합친 것. */
export interface Landed {
  how: "push" | "merge";
  /** 들어간 때(ms). */
  at: number;
  /** 변경의 앞뒤 커밋(짧은 해시). */
  from: string;
  to: string;
}

/** 이 브랜치로 열린 MR(GitLab) 또는 PR(GitHub). 열린 것이 없으면 지금 커밋 그대로 합쳐진 것. */
export interface MergeRequest {
  forge: "gitlab" | "github";
  id: number;
  title: string;
  url: string;
  body: string;
  target: string;
  draft: boolean;
  merged?: boolean;
}

/** `/api/diff/mr` 의 답. why: 열린 것이 없음, 물어볼 도구(glab·gh)가 없음, 도구가 실패함(로그인·네트워크). */
export interface MrAnswer {
  mr?: MergeRequest;
  why?: "none" | "tool" | "failed";
}
