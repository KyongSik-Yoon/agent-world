// 프롬프트 맨 앞의 슬래시 커맨드/스킬 호출(`/이름`)을 판별하고,
// 줄 댓글·문서 머리말·대용량 파일 전환 뒤에도 스킬 호출이 맨 앞을 지키게 조합한다.

export interface LeadingSlash {
  /** 빗금을 포함한 명령 토큰(예: `/kickoff`, `/desk-review:simplify-review`). */
  command: string;
  /** 첫 줄에서 명령 토큰 뒤에 이어진 인자(없으면 빈 문자열). */
  inlineArgs: string;
  /** 첫 줄 아래에 이어진 나머지 줄(앞뒤 공백 제거, 없으면 빈 문자열). */
  tail: string;
}

/**
 * 슬래시 스킬/명령 첫 줄 형식.
 * `/home/sam/a.ts`·`/api/prompt` 처럼 토큰 안에 빗금이 한 번 더 들어가는 경로,
 * `// 주석`, `/ 공백` 등은 스킬이 아니므로 매치하지 않는다.
 */
const SLASH_LINE = /^(\/[A-Za-z0-9][A-Za-z0-9._:-]*)(?:[ \t]+([\s\S]*))?$/;

/** 글의 맨 앞이 슬래시 스킬/명령으로 시작하면 명령·인자·뒤따른 줄로 나눠 돌려준다. */
export function parseLeadingSlash(text: string): LeadingSlash | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return undefined;
  const nl = trimmed.indexOf("\n");
  const firstLine = (nl < 0 ? trimmed : trimmed.slice(0, nl)).replace(/\r$/, "");
  const m = SLASH_LINE.exec(firstLine);
  if (!m) return undefined;
  return {
    command: m[1]!,
    inlineArgs: (m[2] ?? "").trim(),
    tail: nl < 0 ? "" : trimmed.slice(nl + 1).trim(),
  };
}

/**
 * 덧붙인 글(`extra`)이 슬래시 스킬/명령으로 시작하면 본문(`body`)보다 맨 앞에 놓아 돌려준다.
 * 슬래시 명령이 아니면 `undefined` 를 돌려주어 호출자가 기존 순서로 합치게 한다.
 *
 * 첫 줄에 인자가 없는 단독 `/스킬` 이라면 본문과 공백 한 칸으로 이어(`/스킬 <본문>`),
 * 공백을 인자 구분자로 보는 CLI 파서나 터미널 자동완성에서도 스킬 호출이 깨지지 않게 한다.
 */
export function composeWithLeadingSlash(extra: string, body: string, afterBodyLabel?: string): string | undefined {
  const slash = parseLeadingSlash(extra);
  if (!slash) return undefined;
  const content = body.trim();
  if (!content) return extra.trim();
  if (slash.inlineArgs) {
    const head = slash.tail ? `${slash.command} ${slash.inlineArgs}\n${slash.tail}` : `${slash.command} ${slash.inlineArgs}`;
    return `${head}\n\n${content}`;
  }
  const base = `${slash.command} ${content}`;
  if (!slash.tail) return base;
  return afterBodyLabel ? `${base}\n\n${afterBodyLabel}\n\n${slash.tail}` : `${base}\n\n${slash.tail}`;
}

/**
 * 대용량 프롬프트를 `.txt` 파일로 전환할 때 맨 앞 슬래시 스킬 토큰만 파일 밖으로 남긴다.
 * 나머지 본문이 비어 있으면 분리하지 않는다(`undefined`).
 */
export function splitLargeSlashPrompt(prompt: string): { prefix: string; body: string } | undefined {
  const slash = parseLeadingSlash(prompt);
  if (!slash) return undefined;
  const body = prompt.trim().slice(slash.command.length).trim();
  if (!body) return undefined;
  return { prefix: slash.command, body };
}
