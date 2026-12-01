// 하네스 화면에서 입력창을 읽는다. 월드가 입력창에 무엇을 넣기 전후로, 거기에 무엇이 들어 있는지 보는 데 쓴다.

/** Claude Code 입력창의 위아래 가로줄. */
const RULE = /^\s*─{20,}/;

export function squash(s: string): string {
  return s.replace(/\s+/g, "");
}

/** Claude Code 화면에서 입력창(맨 아래 가로줄 두 개 사이)의 글. 아직 그리지 않았으면 undefined. */
export function claudeComposer(screen: string): string | undefined {
  const lines = screen.split("\n");
  const rules = lines.flatMap((l, i) => (RULE.test(l) ? [i] : []));
  if (rules.length < 2) return undefined;
  return lines.slice(rules[rules.length - 2]! + 1, rules[rules.length - 1]).join("\n");
}

/**
 * 방금 넣은 글 앞에 쓰던 글이 있는지. box 는 글을 넣은 뒤의 입력창, mark 는 넣은 글 첫 줄의 앞머리(공백을 뺀 것)다.
 * 빈 입력창은 `❯` 뿐이고, 붙인 이미지는 `[Image #N]` 으로 글 앞에 선다. 긴 붙여넣기는 `[Pasted text #N …]` 로 접힌다.
 * 넣기 전에 비었는지를 보지 않는 까닭: 빈 입력창에 흐린 안내 글이 떠 있을 수 있어, 글자가 있다고 쓰던 글은 아니다.
 */
export function composerDraft(box: string, mark: string): boolean {
  const body = squash(box).replace(/^❯/, "").replace(/^(\[Image#\d+\])+/, "");
  if (mark !== "" && body.startsWith(mark)) return false;
  return !/^\[Pastedtext#\d+/.test(body);
}
