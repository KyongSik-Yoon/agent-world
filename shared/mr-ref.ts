// 글에 적힌 MR(GitLab)·PR(GitHub) 하나를 알아본다 — 이 저장소의 것만. 서버는 원격 주소에서 저장소를 읽고, 화면은 그것과 글을 견준다.

/** 에이전트가 앉은 저장소가 어느 호스트의 무엇인지. 원격 주소의 아이디·토큰·포트는 싣지 않는다. */
export interface RepoRef {
  forge: "gitlab" | "github";
  /** 소문자 호스트 이름(포트 없음 — ssh 의 포트는 웹의 포트와 다르다). */
  host: string;
  /** 소문자 저장소 경로(`group/sub/repo`, `.git` 없음). */
  path: string;
}

/** MR·PR 번호: 1~9자리, 앞에 0 이 없다. */
export const MR_ID = /^[1-9]\d{0,8}$/;

/** 443 포트로 여는 ssh 의 호스트는 이름이 따로다. */
const SSH_HOSTS: Record<string, string> = { "ssh.github.com": "github.com", "altssh.gitlab.com": "gitlab.com" };

/** git 원격 주소(`git@host:a/b.git`, `ssh://…`, `https://…`)의 저장소. 이 PC 의 폴더를 가리키는 원격이면 undefined. */
export function repoOfRemote(remote: string): RepoRef | undefined {
  const raw = remote.trim();
  let host: string;
  let path: string;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return undefined;
    }
    if (!/^(?:https?|ssh|git|git\+ssh):$/.test(url.protocol)) return undefined;
    host = url.hostname;
    path = url.pathname;
  } else {
    // scp 꼴. 콜론 앞에 `/` 가 있으면 폴더 이름이고, 한 글자면 드라이브다(C:/…).
    const m = /^(?:[^@/\s]+@)?([^:/\s]{2,}):(.+)$/.exec(raw);
    if (!m) return undefined;
    host = m[1]!;
    path = m[2]!;
  }
  host = host.toLowerCase();
  host = SSH_HOSTS[host] ?? host;
  path = decode(path).toLowerCase().replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
  if (!host || !path.includes("/")) return undefined;
  return { forge: host === "github.com" ? "github" : "gitlab", host, path };
}

function decode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

const URL_TAIL: Record<RepoRef["forge"], RegExp> = {
  gitlab: /^\/(?:-\/)?merge_requests\/([1-9]\d{0,8})(?:\/diffs|\/commits)?\/?$/,
  github: /^\/pull\/([1-9]\d{0,8})(?:\/files|\/commits)?\/?$/,
};

/** 이 저장소의 MR·PR 을 가리키는 주소면 그 번호. 댓글 하나(`#note_12`)나 특정 판(`?commit_id=`)을 가리키면 아니다 — 여기서는 그 자리를 보여 줄 수 없다. */
export function mrOfUrl(href: string, repo: RepoRef): number | undefined {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return undefined;
  }
  if (!/^https?:$/.test(url.protocol) || url.hash || url.search) return undefined;
  if (url.hostname.replace(/^www\./, "") !== repo.host) return undefined;
  const path = decode(url.pathname);
  if (!path.toLowerCase().startsWith(`/${repo.path}/`)) return undefined;
  const id = URL_TAIL[repo.forge].exec(path.slice(repo.path.length + 1))?.[1];
  return id ? Number(id) : undefined;
}

/** 인라인 코드 전체가 이 저장소의 MR·PR 을 부르는 말이면 그 번호. GitHub 의 `#42` 는 이슈일 수도 있어 `PR` 이 붙은 것만 받는다. */
export function mrOfCode(code: string, repo: RepoRef): number | undefined {
  const id = (repo.forge === "gitlab" ? /^(?:MR ?)?!([1-9]\d{0,8})$/ : /^PR ?#([1-9]\d{0,8})$/).exec(code.trim())?.[1];
  return id ? Number(id) : undefined;
}

// 뒤에는 조사가 바로 붙는다(`MR !12를`) — 영문자·숫자만 막는다.
const SAID: Record<RepoRef["forge"], RegExp> = {
  gitlab: /(?<![\w/])MR ?!([1-9]\d{0,8})(?!\w)/g,
  github: /(?<![\w/])PR ?#([1-9]\d{0,8})(?!\w)/g,
};

/** 보통 글을 MR·PR 을 부른 자리에서 가른다. 부른 자리는 { id, text }, 나머지는 글자 그대로. */
export function splitMrs(text: string, repo: RepoRef): Array<string | { id: number; text: string }> {
  const out: Array<string | { id: number; text: string }> = [];
  let last = 0;
  for (const m of text.matchAll(SAID[repo.forge])) {
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push({ id: Number(m[1]), text: m[0] });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** 그 MR·PR 의 웹 주소. glab·gh 가 답하지 못해도 바깥으로 나갈 길을 준다. */
export function mrUrl(repo: RepoRef, id: number): string {
  return `https://${repo.host}/${repo.path}/${repo.forge === "gitlab" ? "-/merge_requests" : "pull"}/${id}`;
}
