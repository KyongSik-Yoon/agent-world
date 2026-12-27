// 로그 밖에서 읽은 것의 판별: 입력창에 친 명령과 터미널 화면의 글. 읽는 일은 하지 않고 뜻만 가린다.

const SAME_COMMAND_JITTER_MS = 5_000;

function commandTimeMs(at: string | undefined): number {
  if (!at) return NaN;
  const n = Number(at);
  return Number.isFinite(n) ? n : Date.parse(at);
}

/**
 * 입력 기록(`history.jsonl`)의 명령이 세션 로그의 `lastCommand` 보다 새것인지 판별한다.
 * 같은 실행이 로그에도 결과(`lastCommandOutput`)와 함께 적힌 경우 입력 기록이 결과를 지우지 않게 지킨다.
 */
export function shouldUseTypedCommand(
  logCommand: string | undefined,
  logCommandAt: string | undefined,
  typed: { text: string; at: string },
): boolean {
  if (!logCommand) return true;
  const logMs = commandTimeMs(logCommandAt);
  const typedMs = commandTimeMs(typed.at);
  if (!Number.isFinite(logMs)) return true;
  if (!Number.isFinite(typedMs) || typedMs <= logMs) return false;
  const a = logCommand.replace(/\s+/g, " ").trim();
  const b = typed.text.replace(/\s+/g, " ").trim();
  const same = a === b || a.startsWith(b) || b.startsWith(a);
  return !(same && typedMs - logMs < SAME_COMMAND_JITTER_MS);
}

/**
 * 모델 응답 턴을 열지 않는 입력(셸 명령 `!…`, 대화 비우기·조회용 내장 명령).
 * 이런 입력에 firstPrompt 붙들기를 걸면 응답이 오지 않아 FIRST_PROMPT_HOLD_MS(45초) 동안 '일하는 중'으로 남는다.
 * 특히 `/clear` 는 기존 세션에서도 응답 없는 새 빈 세션을 열어 그 함정에 바로 걸린다.
 */
export const LOCAL_COMMAND =
  /^(\s*!|\s*\/(clear|reset|new|context|cost|status|model|effort|help|memory|config|mcp|doctor|permissions|login|logout|rename|copy|export|exit|quit|theme|vim|ide|hooks|agents|skills|plugin|plugins|stats|usage|fast|plan|voice|rc|remote-control|resume|fork|edit|rewind|tasks|todos|add-dir|color|keybindings|statusline|output-style)(\s|$))/i;

const ANSI_CSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const SAKANA_TRUST_PROMPT = /Trust the contents of .+\?\s*\[y\/N\]/i;
const SAKANA_TRUST_REJECTED = /repository prompts in .+ were not trusted/i;

/**
 * Sakana Code 최초 실행 시 신뢰하지 않은 저장소에서 띄우는 `[y/N]` 프롬프트와 거절 종료를 터미널 화면에서 판별한다.
 */
export function sakanaTrustState(screen: string): { state: "prompt"; detail: string } | { state: "rejected" } | undefined {
  const lines = screen
    .replace(ANSI_CSI, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return undefined;
  const tail = lines.slice(-15);
  let idx = -1;
  for (let i = tail.length - 1; i >= 0; i--) {
    if (SAKANA_TRUST_PROMPT.test(tail[i]!)) {
      idx = i;
      break;
    }
  }
  if (idx < 0) return undefined;
  const after = tail.slice(idx + 1);
  if (after.some((line) => SAKANA_TRUST_REJECTED.test(line))) return { state: "rejected" };
  // 프롬프트 뒤에 다른 출력이 많이 쌓였다면 프롬프트는 이미 지나간 것이다.
  if (after.length > 2) return undefined;
  return { state: "prompt", detail: tail[idx]! };
}
