// 키 하나를 pane 에 보낼 입력으로 바꾸는 표와 규칙. 상태도 DOM 도 없다 — 조합·모아 보내기는 term-keys.ts 의 TermKeys 가 한다.

/** herdr 가 pane 의 모드에 맞춰 인코딩해 주는 논리 키. */
const LOGICAL: Record<string, string> = {
  Enter: "enter",
  Escape: "esc",
  Tab: "tab",
  Backspace: "backspace",
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
};

/** herdr 에 논리 키가 없어 바이트로 직접 넣는 키(수정자 있으면 CSI 파라미터로 인코딩). */
const RAW: Record<string, { plain: string; mod: (m: number) => string }> = {
  Home: { plain: "\x1b[H", mod: (m) => `\x1b[1;${m}H` },
  End: { plain: "\x1b[F", mod: (m) => `\x1b[1;${m}F` },
  PageUp: { plain: "\x1b[5~", mod: (m) => `\x1b[5;${m}~` },
  PageDown: { plain: "\x1b[6~", mod: (m) => `\x1b[6;${m}~` },
  Delete: { plain: "\x1b[3~", mod: (m) => `\x1b[3;${m}~` },
  Insert: { plain: "\x1b[2~", mod: (m) => `\x1b[2;${m}~` },
};

/**
 * 한글 IME 활성화 중 e.key 가 "Process" 로 올 때 물리 키 코드(KeyboardEvent.code)에서 영문·논리 키를 복원한다.
 * Ctrl/Alt 조합이나 ctrl+x 직후 연속 키(ctrl+x x, ctrl+x b 등)가 한글 조합에 삼켜지지 않게 하는 용도다.
 */
export function codeToKey(code: string, shift = false): string | null {
  if (/^Key([A-Z])$/.test(code)) {
    const ch = code.slice(3);
    return shift ? ch : ch.toLowerCase();
  }
  if (/^Digit([0-9])$/.test(code)) return code.slice(5);
  if (code === "Space") return " ";
  if (code === "Minus") return shift ? "_" : "-";
  if (code === "BracketLeft") return shift ? "{" : "[";
  if (code === "BracketRight") return shift ? "}" : "]";
  if (code === "Backslash") return shift ? "|" : "\\";
  if (code in LOGICAL || code in RAW || /^F([1-9]|1[0-2])$/.test(code)) return code;
  return null;
}

/**
 * 한글 자판으로 친 자모를 두벌식에서 같은 자리의 영문 글자로. Ctrl·Alt 조합은 PC 에서도 IME 를 거치지 않고 영문 자리로
 * 가므로, 한글 자판을 띄운 채 Alt 를 걸고 ㅡ 를 눌러도 Alt+M 이 되게 한다.
 */
export const DUBEOLSIK: Record<string, string> = Object.fromEntries(
  [..."ㅂㅈㄷㄱㅅㅛㅕㅑㅐㅔㅁㄴㅇㄹㅎㅗㅓㅏㅣㅋㅌㅊㅍㅠㅜㅡㅃㅉㄸㄲㅆㅒㅖ"].map((jamo, i) => [jamo, "qwertyuiopasdfghjklzxcvbnmQWERTOP"[i]!]),
);

/** Shift 를 누른 채 치는 기호(미국 자판)와 그 자리의 본래 글자. 조합 키 이름을 자리 기준으로 적는 데 쓴다. */
const UNSHIFTED: Record<string, string> = Object.fromEntries([...'!@#$%^&*()+{}|:"<>?~'].map((sym, i) => [sym, "1234567890=[]\\;',./`"[i]!]));

/** 조합 키. 실제 키보드에서 눌린 것이든, 화면 단추로 걸어 둔 것이든. */
export interface Mods {
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
}

export type Input = { text?: string; keys?: string[]; raw?: boolean };

export type CaretAction =
  | { kind: "left" }
  | { kind: "right" }
  | { kind: "home" }
  | { kind: "end" }
  | { kind: "killBefore" }
  | { kind: "killAfter" }
  | { kind: "killWord" }
  | { kind: "newline" }
  | { kind: "delete" }
  | { kind: "backspace" }
  | { kind: "space"; count: number }
  | { kind: "edit"; trail: number; newline?: boolean }
  | { kind: "vertical" }
  | { kind: "reset" }
  | { kind: "hide" };

/** pane 으로 보낸 입력이 입력창 커서 위치에 어떤 영향을 주는지 분류한다. 스크롤 등 무관한 입력은 null. */
export function classifyInput(input: Input): CaretAction | null {
  if (input.keys?.length) {
    const key = input.keys[input.keys.length - 1]!.toLowerCase();
    if (key === "left") return { kind: "left" };
    if (key === "right") return { kind: "right" };
    if (key === "up" || key === "down") return { kind: "vertical" };
    if (key === "backspace") return { kind: "backspace" };
    if (key === "ctrl+w") return { kind: "killWord" };
    if (key === "ctrl+a") return { kind: "home" };
    if (key === "ctrl+u") return { kind: "killBefore" };
    if (key === "ctrl+e") return { kind: "end" };
    if (key === "ctrl+k") return { kind: "killAfter" };
    if (key === "enter" || key === "esc" || key === "tab" || key === "ctrl+c" || key === "ctrl+d" || key === "ctrl+r") return { kind: "reset" };
    if (key === "shift+enter" || key === "alt+enter") return { kind: "newline" };
    if (key === "alt+b" || key === "alt+f" || key === "alt+shift+b" || key === "alt+shift+f") return { kind: "hide" };
    if (/(?:^|\+)(?:left|right|up|down)$/.test(key)) return { kind: "hide" };
    return null;
  }
  const text = input.text;
  if (!text) return null;
  if (text === "\x1b[H" || text === "\x1b[1~" || text === "\x01") return { kind: "home" };
  if (text === "\x15") return { kind: "killBefore" };
  if (text === "\x1b[F" || text === "\x1b[4~" || text === "\x05") return { kind: "end" };
  if (text === "\x0b") return { kind: "killAfter" };
  if (text === "\x1b[3~") return { kind: "delete" };
  if (text === "\x7f" || text === "\x08") return { kind: "backspace" };
  if (text === "\x17") return { kind: "killWord" };
  if (text === "\x03" || text === "\x04" || text === "\x12") return { kind: "reset" };
  if (text === "\x1bb" || text === "\x1bf" || text === "\x1bB" || text === "\x1bF") return { kind: "hide" };
  // 페이지 넘기기·휠 신호·마우스 클릭·알 수 없는 제어 시퀀스는 입력 커서를 건드리지 않는다.
  if (text.startsWith("\x1b") || (text.length === 1 && text.charCodeAt(0) < 0x20)) return null;
  if (/^ +$/.test(text)) return { kind: "space", count: text.length };
  const nl = Math.max(text.lastIndexOf("\n"), text.lastIndexOf("\r"));
  const lastLine = nl >= 0 ? text.slice(nl + 1) : text;
  const trail = lastLine.length - lastLine.replace(/ +$/, "").length;
  return nl >= 0 ? { kind: "edit", trail, newline: true } : { kind: "edit", trail };
}

/** 키 하나(KeyboardEvent.key 의 값)와 조합 키를 pane 으로 보낼 입력으로 바꾼다. 보낼 것이 없으면 null. */
export function chord(key: string, mods: Mods): Input | null {
  const logical = LOGICAL[key];
  if (logical) {
    return { keys: [`${mods.ctrl ? "ctrl+" : ""}${mods.alt ? "alt+" : ""}${mods.shift ? "shift+" : ""}${logical}`] };
  }
  const raw = RAW[key];
  if (raw) {
    const mod = 1 + (mods.shift ? 1 : 0) + (mods.alt ? 2 : 0) + (mods.ctrl ? 4 : 0);
    return { text: mod === 1 ? raw.plain : raw.mod(mod), raw: true };
  }
  if (/^F([1-9]|1[0-2])$/.test(key)) return { keys: [key.toLowerCase()] };
  if ([...key].length !== 1) return null;
  if (!mods.ctrl && !mods.alt) return { text: key };
  const ch = DUBEOLSIK[key] ?? key;
  // Ctrl·Alt 조합은 모두 herdr 논리 키로 보낸다 — herdr 가 pane 모드에 맞춰 인코딩한다(Kitty 키보드 프로토콜의 Claude Code 에는
  // CSI u, 일반 셸에는 제어 문자·ESC 접두). 바이트를 직접 만들던 판에는 Ctrl+숫자·기호가 버려졌고(ctrl+1, ctrl+/, ctrl+.),
  // Alt+Shift+P 의 `ESC P`·Alt+[ 의 `ESC [` 가 Kitty 모드의 앱에서 DCS·CSI 의 머리로 읽혔다.
  // 키 이름은 실제 자판처럼 shift 를 뗀 자리의 글자로 적는다(Ctrl+? → ctrl+shift+/): Kitty 모드의 앱은 그 자리로 단축키를 맞춘다.
  let base = ch;
  let shift = mods.shift;
  if (/^[a-zA-Z]$/.test(ch)) {
    // 화면 자판에서 조합 키를 걸고 친 대문자는 Shift 를 누른 것이다.
    if (!mods.ctrl && ch !== ch.toLowerCase()) shift = true;
    base = ch.toLowerCase();
  } else if (ch === " ") {
    base = "space";
  } else if (ch === "_" && mods.ctrl) {
    // Ctrl+_ 는 그대로 둔다 — 셸의 되돌리기(\x1f)이고 Claude Code 도 ctrl+_ 로 묶어 둔다.
    shift = false;
  } else if (ch in UNSHIFTED) {
    base = UNSHIFTED[ch]!;
    shift = true;
  }
  return { keys: [`${mods.ctrl ? "ctrl+" : ""}${mods.alt ? "alt+" : ""}${shift ? "shift+" : ""}${base}`] };
}

export function isCtrlX(input: Input): boolean {
  return (input.keys?.length === 1 && input.keys[0]?.toLowerCase() === "ctrl+x") || input.text === "\x18";
}

export function isModifierOnly(key: string): boolean {
  return key === "Control" || key === "Shift" || key === "Alt" || key === "Meta" || key === "AltGraph";
}

/** 키 입력 하나를 pane 으로 보낼 입력으로 바꾼다. 보낼 것이 없으면(조합 키만 눌림 등) null. */
export function keyToInput(e: KeyboardEvent, held: { ctrl: boolean; alt: boolean } = { ctrl: false, alt: false }): Input | null {
  if (e.metaKey) return null;
  const ctrl = e.ctrlKey || held.ctrl;
  const alt = e.altKey || held.alt;
  let key = e.key;
  // 한글 IME 가 Process 로 삼킨 Ctrl/Alt 조합은 물리 키 코드에서 영문 키를 복원한다.
  if ((ctrl || alt) && (key === "Process" || key === "Unidentified")) {
    const recovered = codeToKey(e.code, e.shiftKey);
    if (!recovered) return null;
    key = recovered;
  }
  return chord(key, { ctrl, alt, shift: e.shiftKey });
}
