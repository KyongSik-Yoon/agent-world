// 하네스 화면에서 입력창을 읽는다. 월드가 입력창에 무엇을 넣기 전후로, 거기에 무엇이 들어 있는지 보는 데 쓴다.

/** Claude Code 입력창의 위아래 가로줄. */
const RULE = /^\s*─{20,}/;

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[([0-9;:]*)([A-Za-z])|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

function stripAnsi(s: string): string {
  return s.replace(ANSI, "");
}

/**
 * ANSI SGR dim(2) 속성이 켜진 동안의 글자(추천 답변·안내 문구 등 사용자가 입력하지 않은 고스트 텍스트)를
 * 빼고 나머지 글자만 남긴다. 평문이 들어와도 그대로 통과한다.
 */
export function stripDimAnsi(s: string): string {
  if (!s.includes("\x1b")) return s;
  let out = "";
  let last = 0;
  let dim = false;
  for (const m of s.matchAll(ANSI)) {
    if (!dim) out += s.slice(last, m.index);
    last = m.index + m[0].length;
    if (m[2] !== "m") continue;
    const params = (m[1] || "0").split(/[;:]/).map((x) => Number(x) || 0);
    for (let i = 0; i < params.length; i += 1) {
      const p = params[i]!;
      if (p === 0 || p === 22) dim = false;
      else if (p === 2) dim = true;
      // 38;2;r;g;b / 48;2;r;g;b 의 2 는 트루컬러 표식이지 dim 이 아니다.
      else if (p === 38 || p === 48) i += params[i + 1] === 2 ? 4 : params[i + 1] === 5 ? 2 : 0;
    }
  }
  if (!dim) out += s.slice(last);
  return out;
}

export function squash(s: string): string {
  return s.replace(/\s+/g, "");
}

/**
 * Claude Code 화면에서 입력창(맨 아래 가로줄 두 개 사이)의 글. 아직 그리지 않았으면 undefined.
 * ANSI 형식 화면(`herdrTerm`)을 받으면 추천 답변 같은 dim(2) 고스트 텍스트를 빼고 사용자가 입력한 글만 돌려준다.
 */
export function claudeComposer(screen: string): string | undefined {
  const lines = screen.split(/\r?\n/);
  const rules = lines.flatMap((l, i) => (RULE.test(stripAnsi(l)) ? [i] : []));
  if (rules.length < 2) return undefined;
  return stripDimAnsi(lines.slice(rules[rules.length - 2]! + 1, rules[rules.length - 1]).join("\n"));
}

/**
 * agy 화면에서 입력창(`>` 로 시작하는, 가로줄 두 개 사이)의 글. 명령 후보나 선택 창은 아래 가로줄 밑에 그려져 섞이지 않는다.
 * 입력창이 없으면(확인 창 등) undefined.
 */
export function agyComposer(screen: string): string | undefined {
  const lines = screen.split(/\r?\n/).map(stripAnsi);
  for (let end = lines.length - 1; end > 1; end -= 1) {
    if (!RULE.test(lines[end]!)) continue;
    const start = lines.slice(0, end).findLastIndex((l) => RULE.test(l));
    if (start >= 0 && /^>/.test(lines[start + 1] ?? "") && end > start + 1) return lines.slice(start + 1, end).join("\n");
  }
  return undefined;
}

/**
 * 방금 넣은 글 앞에 쓰던 글이 있는지. box 는 글을 넣은 뒤의 입력창, mark 는 넣은 글 첫 줄의 앞머리(공백을 뺀 것)다.
 * 빈 입력창은 `❯` 뿐이고, 붙인 이미지는 `[Image #N]` 으로 글 앞에 선다. 긴 붙여넣기는 `[Pasted text #N …]` 로 접힌다.
 */
export function composerDraft(box: string, mark: string): boolean {
  const body = squash(box).replace(/^❯/, "").replace(/^(\[Image#\d+\])+/, "");
  if (mark !== "" && body.startsWith(mark)) return false;
  return !/^\[Pastedtext#\d+/.test(body);
}
