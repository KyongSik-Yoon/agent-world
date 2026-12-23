// 읽기 창(plan.ts)의 글 조립 — 화면(DOM)에 닿지 않는 부분만 둔다. 테스트가 이 파일만 읽는다.
import { codeSpot } from "../shared/code-box.ts";
import { composeWithLeadingSlash } from "../shared/slash.ts";

export type Range = { from: number; to: number };
type Note = Range & { body: string };

/** 줄 댓글과 덧붙인 말을 보낼 글로 합친다. 마지막 응답·활동 로그는 파일명 없이 줄 번호(`L12–14`)로 인용한다. */
export function composeNotes(kind: "plan" | "artifact" | "doc" | "reply" | "activity", name: string, text: string, notes: readonly Note[], extra: string): string {
  const wish = extra.trim();
  if (notes.length === 0) return wish;
  const src = lines(text);
  const noFile = kind === "reply" || kind === "activity";
  const blocks = notes.map((c) => noteBlock(noFile ? "" : name, c, src.slice(c.from - 1, c.to), codeSpot(text, c)));
  const header =
    kind === "reply"
      ? "Comments on lines of your last reply (each quoting the lines as they were):"
      : kind === "activity"
        ? "Comments on lines of the activity log entry (each quoting the lines as they were):"
        : `Comments on lines of ${kind === "plan" ? "the plan file" : name} (line numbers are the file's, each quoting the lines as they were):`;
  const body = [header, ...blocks].join("\n\n");
  if (!wish) return body;
  return composeWithLeadingSlash(wish, body, "Also:") ?? `${body}\n\nAlso:\n\n${wish}`;
}

/**
 * 아티팩트·문서·마지막 응답·활동 로그의 최종 지시 글을 조립한다.
 * 문서·아티팩트는 머리말(`head`)이 붙지만, 덧붙인 말이 `/스킬` 로 시작하면 머리말과 줄 댓글보다 맨 앞에 배치해 스킬 호출이 작동하게 한다.
 */
export function composeArtifactPrompt(
  kind: "plan" | "artifact" | "doc" | "reply" | "activity",
  name: string,
  text: string,
  notes: readonly Note[],
  extra: string,
  head?: string,
): string {
  if (!head || kind === "reply" || kind === "activity") return composeNotes(kind, name, text, notes, extra);
  const wish = extra.trim();
  const notesBody = composeNotes(kind, name, text, notes, "");
  const context = notesBody ? `${head}\n\n${notesBody}` : head;
  if (wish) {
    const promoted = composeWithLeadingSlash(wish, context, "Also:");
    if (promoted !== undefined) return promoted;
  }
  const body = composeNotes(kind, name, text, notes, extra);
  return body ? `${head}\n\n${body}` : head;
}

export function lines(text: string): string[] {
  return text.replace(/\r\n?/g, "\n").split("\n");
}

/** 줄 댓글 하나: 파일:줄(또는 L줄), 울타리 친 원문(줄 번호 붙임), 댓글. spot 은 옮겨 적은 코드의 줄이면 그 코드가 있는 자리다. */
export function noteBlock(name: string, c: Note, quote: string[], spot?: string): string {
  const width = String(c.to).length;
  const quoted = quote.map((line, i) => `${String(c.from + i).padStart(width)} ${line}`);
  // 원문에 ``` 가 있어도 닫히지 않게 그보다 긴 울타리를 쓴다.
  const longest = Math.max(0, ...quoted.flatMap((l) => (l.match(/`+/g) ?? []).map((r) => r.length)));
  const fence = "`".repeat(Math.max(3, longest + 1));
  const loc = `${name ? `${name}:${span(c)}` : `L${span(c)}`}${spot ? ` (${spot})` : ""}`;
  return `${loc}\n${fence}\n${quoted.join("\n")}\n${fence}\n${c.body}`;
}

/** 그 줄이 든 칸: 그 줄 이전에 시작한 마지막 칸(겹친 항목이면 가장 안쪽). 첫 칸보다 앞이면 0. */
export function unitAt(units: readonly Range[], line: number): number {
  let lo = 0;
  let hi = units.length - 1;
  let at = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (units[mid]!.from <= line) {
      at = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return at;
}

/** 긴 마지막 응답 원문 전체 대신 초안 판(Draft.rev)에 보관할 경량 지문(`길이:해시`). */
export function replyFingerprint(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x85ebca6b);
  }
  return `${text.length}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

/** 줄 범위를 글로: 12, 12–14. */
export function span(r: { from: number; to: number }): string {
  return r.from === r.to ? String(r.from) : `${r.from}–${r.to}`;
}
