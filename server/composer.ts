// 하네스 화면에서 입력창을 읽는다. 월드가 입력창에 무엇을 넣기 전후로, 거기에 무엇이 들어 있는지 보는 데 쓴다.

/** Claude Code 입력창의 위아래 가로줄. */
const RULE = /^\s*─{20,}/;
/** Claude Code 입력창이 터미널 높이를 넘겨 위·아래로 잘렸을 때 표시되는 오버플로우 구분선(`─── ↑ 41 more ───…`). */
const OVERFLOW_TOP_RULE = /^\s*─{2,}\s*↑\s*\d+\s+more(?:\s+lines?)?\s*─+/i;
const OVERFLOW_BOTTOM_RULE = /^\s*─{2,}\s*↓\s*\d+\s+more(?:\s+lines?)?\s*─+/i;
/** Claude Code 가 빈 입력창에 회색(비-dim)으로 띄우는 내장 안내 문구(2.1.358 실측: 38;2;120;120;120). */
const EMPTY_PLACEHOLDER = /^(?:Try\s+"[^"\n]+"|Press up to edit queued messages)$/;

function isClaudeRule(plainLine: string): boolean {
  return RULE.test(plainLine) || OVERFLOW_TOP_RULE.test(plainLine) || OVERFLOW_BOTTOM_RULE.test(plainLine);
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[([0-9;:]*)([A-Za-z])|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

function stripAnsi(s: string): string {
  return s.replace(ANSI, "");
}

/**
 * 트루컬러 RGB 가 Claude Code 라이트/자동 테마의 제안 답변·안내 문구(고스트 텍스트) 회색인지 판별한다.
 * - `light`/`light-daltonized` 실측 `95,95,95`, 라이트 자동 테마 실세션 `120,120,120` 등 무채색 중간 회색(`80..185`).
 * - 실제 본문 검정(`33,33,33` 등 `<= 79`), 밝은 흰색(`>= 186`), 유채색 강조(`/model` 파랑 등)는 배제한다.
 */
function isMutedGrayRgb(r: number, g: number, b: number): boolean {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  return max - min <= 16 && min >= 80 && max <= 185;
}

/** 256색 팔레트에서 bright black(`8`) 또는 xterm 중간 회색(`240..250`: rgb `88..188`)인지 판별한다. */
function isMutedGray256(c: number): boolean {
  return c === 8 || (c >= 240 && c <= 250);
}

/**
 * ANSI SGR dim(2) 또는 라이트·ANSI 테마의 흐린 회색 전경색(`90m`, `38;5;8`/`240..250`, 무채색 `38;2;80..185`)으로
 * 그려진 고스트 텍스트(추천 답변·자동완성 꼬리·안내 문구)를 빼고 사용자가 입력한 글만 남긴다.
 * 평문이 들어와도 그대로 통과한다.
 */
export function stripDimAnsi(s: string, opts?: { keepLeadingPrompt?: boolean }): string {
  if (!s.includes("\x1b")) return s;
  let out = "";
  let last = 0;
  let dim = false;
  let mutedGray = false;
  let needLeadingPrompt = opts?.keepLeadingPrompt === true;

  const emit = (chunk: string): void => {
    if (!chunk) return;
    if (needLeadingPrompt) {
      // 비-오버플로우 첫 줄에서 `working` 중 회색으로 그려진 선두 프롬프트 기호(`❯` / `!`)는 보존하되,
      // 같은 회색 span 안에 이어지는 제안 문구는 그대로 제거한다.
      const m = /^(\s*)([❯!])(\s?)/.exec(chunk);
      if (m) {
        needLeadingPrompt = false;
        const headLen = m[0].length;
        out += m[0];
        if (!dim && !mutedGray) out += chunk.slice(headLen);
        return;
      }
      if (/\S/.test(chunk)) needLeadingPrompt = false;
    }
    if (!dim && !mutedGray) out += chunk;
  };

  for (const m of s.matchAll(ANSI)) {
    emit(s.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[2] !== "m") continue;
    const rawParts = (m[1] || "0").split(";");
    for (let i = 0; i < rawParts.length; i += 1) {
      const part = rawParts[i]!;
      if (part.includes(":")) {
        const sub = part.split(":").map((x) => (x === "" ? -1 : Number(x)));
        const code = sub[0] ?? 0;
        if (code === 38) {
          if (sub[1] === 5 && sub.length >= 3) {
            mutedGray = isMutedGray256(sub[2]!);
          } else if (sub[1] === 2 && sub.length >= 5) {
            const offset = sub.length >= 6 ? 3 : 2;
            mutedGray = isMutedGrayRgb(sub[offset] ?? 0, sub[offset + 1] ?? 0, sub[offset + 2] ?? 0);
          } else {
            mutedGray = false;
          }
        }
        // 48:... 배경색 등 기타 콜론 서브파라미터는 전경색 상태를 건드리지 않는다.
        continue;
      }
      const p = Number(part) || 0;
      if (p === 0) {
        dim = false;
        mutedGray = false;
      } else if (p === 22) {
        dim = false;
      } else if (p === 2) {
        dim = true;
      } else if (p === 39 || (p >= 30 && p <= 37) || (p >= 91 && p <= 97)) {
        mutedGray = false;
      } else if (p === 90) {
        mutedGray = true;
      } else if (p === 38) {
        const mode = Number(rawParts[i + 1]) || 0;
        if (mode === 2 && i + 4 < rawParts.length) {
          mutedGray = isMutedGrayRgb(Number(rawParts[i + 2]) || 0, Number(rawParts[i + 3]) || 0, Number(rawParts[i + 4]) || 0);
          i += 4;
        } else if (mode === 5 && i + 2 < rawParts.length) {
          mutedGray = isMutedGray256(Number(rawParts[i + 2]) || 0);
          i += 2;
        } else {
          mutedGray = false;
        }
      } else if (p === 48) {
        // 48;2;r;g;b / 48;5;c 배경색의 2 는 트루컬러 표식이지 dim 이 아니다.
        const mode = Number(rawParts[i + 1]) || 0;
        i += mode === 2 ? 4 : mode === 5 ? 2 : 0;
      }
    }
  }
  emit(s.slice(last));
  return out;
}

export function squash(s: string): string {
  return s.replace(/\s+/g, "");
}

export interface ClaudeComposerState {
  /** 위아래 가로줄 사이 입력창 글(SGR dim 고스트 텍스트 제거됨). */
  text: string;
  /** 상단·하단 가로줄이 `─── ↑ N more ───` 등 오버플로우 표시로 바뀌었는지. */
  overflow: boolean;
  /** 입력창이 `!` 셸 모드 프롬프트인지. */
  shellMode: boolean;
  /** 프롬프트 기호(`❯` / `!`)와 내장 안내 문구 외에 사용자가 입력한 내용이 비어 있는지. */
  empty: boolean;
  /** 입력창에 사용자가 입력해 둔 초안(또는 오버플로우된 본문)이 있는지. */
  hasDraft: boolean;
}

/**
 * Claude Code 화면에서 입력창(맨 아래 가로줄 두 개 사이)의 상태를 읽는다. 아직 그리지 않았으면 undefined.
 * 상단 가로줄이 `─── ↑ 41 more ───…` 로 바뀐 오버플로우 입력창과 `!` 셸 모드 프롬프트도 함께 판별한다.
 */
export function claudeComposerState(screen: string): ClaudeComposerState | undefined {
  const lines = screen.split(/\r?\n/);
  // 입력창은 항상 화면 맨 아래쪽에 있으므로 뒤에서 앞으로 스캔해 가로줄 2개를 찾자마자 멈춘다.
  // 위쪽 대화 본문 전체에 stripAnsi 정규식을 돌리지 않아 폴링당 CPU·임시 문자열 할당을 줄인다.
  let topIdx = -1;
  let bottomIdx = -1;
  let topRule = "";
  let bottomRule = "";
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const raw = lines[i]!;
    if (!raw.includes("─")) continue;
    const plain = stripAnsi(raw);
    if (!isClaudeRule(plain)) continue;
    if (bottomIdx < 0) {
      bottomIdx = i;
      bottomRule = plain;
    } else {
      topIdx = i;
      topRule = plain;
      break;
    }
  }
  if (topIdx < 0) return undefined;
  const overflow = OVERFLOW_TOP_RULE.test(topRule) || OVERFLOW_BOTTOM_RULE.test(bottomRule);
  const text = stripDimAnsi(lines.slice(topIdx + 1, bottomIdx).join("\n"), { keepLeadingPrompt: !overflow });
  const firstLine = text.split("\n")[0] ?? "";
  // 오버플로우 시 첫 줄이 화면 위로 넘어가므로 본문 중간의 `!` 를 오인하지 않도록 하단 힌트(`! for shell mode`)로만 판별한다.
  let shellMode = false;
  if (overflow) {
    for (let i = bottomIdx + 1; i < lines.length; i += 1) {
      const raw = lines[i]!;
      if (raw.includes("!") && /^\s*!\s+for\s+shell\s+mode\b/i.test(stripAnsi(raw))) {
        shellMode = true;
        break;
      }
    }
  } else {
    shellMode = /^\s*!/.test(firstLine);
  }
  const body = overflow ? text.trim() : text.replace(/^\s*[❯!]\s?/, "").trim();
  const empty = !overflow && (body === "" || EMPTY_PLACEHOLDER.test(body));
  return {
    text,
    overflow,
    shellMode,
    empty,
    hasDraft: overflow || !empty,
  };
}

/**
 * Claude Code 화면에서 입력창(맨 아래 가로줄 두 개 사이)의 글. 아직 그리지 않았으면 undefined.
 * ANSI 형식 화면(`herdrTerm`)을 받으면 추천 답변 같은 dim(2) 고스트 텍스트를 빼고 사용자가 입력한 글만 돌려준다.
 */
export function claudeComposer(screen: string): string | undefined {
  return claudeComposerState(screen)?.text;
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
 * 빈 입력창은 `❯` 뿐이고, 셸 모드는 `!` 로 시작한다. 붙인 이미지는 `[Image #N]` 으로 글 앞에 선다. 긴 붙여넣기는 `[Pasted text #N …]` 로 접힌다.
 */
export function composerDraft(box: string, mark: string): boolean {
  const flat = squash(box);
  if (flat.startsWith("!")) {
    // 셸 모드(`!`)는 보낸 글 자체가 `!` 셸 명령일 때만 허용한다. 일반 지시인데 `!` 모드면 기존 셸 모드·초안 충돌이다.
    if (!mark.startsWith("!")) return true;
    const body = flat.slice(1).replace(/^(\[Image#\d+\])+/, "");
    const expected = mark.slice(1);
    if (expected !== "" && body.startsWith(expected)) return false;
    if (expected === "" && body === "") return false;
    return !/^\[Pastedtext#\d+/.test(body);
  }
  const body = flat.replace(/^❯/, "").replace(/^(\[Image#\d+\])+/, "");
  if (mark !== "" && body.startsWith(mark)) return false;
  return !/^\[Pastedtext#\d+/.test(body);
}
