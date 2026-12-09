// 읽기 창(plan.ts)의 글 조립 — 화면(DOM)에 닿지 않는 부분만 둔다. 테스트가 이 파일만 읽는다.

export type Range = { from: number; to: number };
type Note = Range & { body: string };

/** 줄 댓글과 덧붙인 말을 보낼 글로 합친다. 마지막 응답은 파일명 없이 줄 번호(`L12–14`)로 인용한다. */
export function composeNotes(kind: "plan" | "artifact" | "doc" | "reply", name: string, text: string, notes: readonly Note[], extra: string): string {
  const wish = extra.trim();
  if (notes.length === 0) return wish;
  const src = lines(text);
  const blocks = notes.map((c) => noteBlock(kind === "reply" ? "" : name, c, src.slice(c.from - 1, c.to)));
  const header =
    kind === "reply"
      ? "Comments on lines of your last reply (each quoting the lines as they were):"
      : `Comments on lines of ${kind === "plan" ? "the plan file" : name} (line numbers are the file's, each quoting the lines as they were):`;
  const body = [header, ...blocks].join("\n\n");
  return wish ? `${body}\n\nAlso:\n\n${wish}` : body;
}

export function lines(text: string): string[] {
  return text.replace(/\r\n?/g, "\n").split("\n");
}

/** 줄 댓글 하나: 파일:줄(또는 L줄), 울타리 친 원문(줄 번호 붙임), 댓글. */
export function noteBlock(name: string, c: Note, quote: string[]): string {
  const width = String(c.to).length;
  const quoted = quote.map((line, i) => `${String(c.from + i).padStart(width)} ${line}`);
  // 원문에 ``` 가 있어도 닫히지 않게 그보다 긴 울타리를 쓴다.
  const longest = Math.max(0, ...quoted.flatMap((l) => (l.match(/`+/g) ?? []).map((r) => r.length)));
  const fence = "`".repeat(Math.max(3, longest + 1));
  const loc = name ? `${name}:${span(c)}` : `L${span(c)}`;
  return `${loc}\n${fence}\n${quoted.join("\n")}\n${fence}\n${c.body}`;
}

/** 그 줄이 든 칸: 그 줄 이전에 시작한 마지막 칸(겹친 항목이면 가장 안쪽). 첫 칸보다 앞이면 0. */
export function unitAt(units: readonly Range[], line: number): number {
  let at = 0;
  for (let i = 0; i < units.length; i += 1) if (units[i]!.from <= line) at = i;
  return at;
}

/** 줄 범위를 글로: 12, 12–14. */
export function span(r: { from: number; to: number }): string {
  return r.from === r.to ? String(r.from) : `${r.from}–${r.to}`;
}
