// 키 입력(TermKeys): 숨은 입력란으로 키와 한글 조합을 받아 pane 으로 보낸다. 전체 화면과 무대가 함께 쓴다.
//
// 조합·조합 키 걸기·모아 보내기는 여기서만 고친다.
import { isLargeText } from "../shared/paste.ts";
import { type ConvertedFileInfo, sendInput } from "./api.ts";
import { t } from "./i18n.ts";
import { type CaretAction, chord, classifyInput, codeToKey, DUBEOLSIK, type Input, isCtrlX, isModifierOnly, keyToInput, type Mods } from "./term-keymap.ts";

/** Ctrl+X 프리픽스 뒤 후속 키(ctrl+x x, ctrl+x tab 등)를 연속 코드로 인정하는 시간 창(ms). */
const CHORD_WINDOW_MS = 1500;
/** 한글 IME 환경에서 코드 후속 키를 keydown 에서 가로챈 직후 IME 가 뒤늦게 흘릴 수 있는 단일 자모를 버리는 창(ms). */
const CHORD_ECHO_DROP_MS = 150;

/**
 * pane 으로 가는 자판 입력. 숨은 입력란 하나로 키와 한글 조합을 받아 완성된 글자만 보낸다 — 전체 화면과, 넓은 화면
 * 가운데의 무대(detail.ts)가 함께 쓴다. 화면을 어떻게 그리는지와는 상관없다: 키는 바이트 그대로 pane 으로 가고,
 * 커서는 pane 의 앱이 제 화면에 그린 것이다.
 */
export class TermKeys {
  readonly ime = document.createElement("textarea");
  /** 화면 단추로 걸어 둔 조합 키. 다음 키 하나에 붙고 풀린다. */
  readonly held = { ctrl: false, alt: false };
  private pending = "";
  /** 모아 둔 글자가 갈 pane — 친 때의 pane 이다. 보내기 전에 보는 pane 이 바뀌어도 엉뚱한 곳으로 가지 않는다. */
  private pendingPane = "";
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  /** 보내기 순서를 지키는 직렬 FIFO 큐 — ctrl+x 뒤 x·tab·화살표가 HTTP 경쟁으로 뒤바뀌지 않게 한다. */
  private readonly queue: Array<{ pane: string; input: Input }> = [];
  private inFlight = false;
  /** ctrl+x 프리픽스 직후 후속 키(ctrl+x x, ctrl+x tab 등)를 기다리는 마감 시각. */
  private chordUntil = 0;
  /** 한글 IME 중 코드 후속 키를 keydown 에서 가로챈 뒤 뒤따라 올 수 있는 자모 에코를 버리는 마감 시각. */
  private dropEchoUntil = 0;
  /** 화면 자판이 조합 중인지(한글, 또는 단어 추천을 켠 영문). */
  private composing = false;
  /** 조합이 끝나기 전에 이미 보낸 앞부분. 뒤늦게 오는 compositionend 에서 떼어 낸다. */
  private sentEarly = "";
  onError: ((message: string) => void) | undefined;
  /** 터미널에 붙여넣은 긴 글이 서버에서 파일로 자동 첨부되었을 때 알린다. */
  onConvertedFile: ((info: ConvertedFileInfo) => void) | undefined;
  /** Shift+Esc — 터미널에서 나간다. */
  onLeave: (() => void) | undefined;
  /** 걸어 둔 조합 키가 바뀌었다. */
  onHeld: ((which: "ctrl" | "alt", on: boolean) => void) | undefined;
  /** 입력창 커서 위치에 영향을 주는 키를 보냈다. */
  onCaret: ((action: CaretAction) => void) | undefined;

  constructor(private readonly paneOf: () => string) {
    this.ime.className = "ime";
    this.ime.setAttribute("aria-label", t("터미널 입력"));
    this.ime.rows = 1;
    this.ime.autocapitalize = "off";
    this.ime.spellcheck = false;
    this.ime.addEventListener("keydown", (e) => this.handleKey(e));
    this.ime.addEventListener("compositionstart", () => {
      // 새 조합이다 — 앞서 끊은 조합의 확정이 뒤늦게 올 일은 없다.
      this.composing = true;
      this.sentEarly = "";
    });
    this.ime.addEventListener("input", (e) => {
      const ie = e as InputEvent;
      if (this.dropEchoUntil > 0) {
        const dropping = performance.now() <= this.dropEchoUntil;
        this.dropEchoUntil = 0;
        if (dropping) {
          // 조합 중 입력란을 비우면 직후(또는 다음 키를 누를 때) compositionend 로 같은 자모가 뒤늦게 돌아온다.
          // sentEarly 에 기록해 두어 takeEarly 가 뒤따르는 에코까지 마저 떼어 내게 한다.
          this.sentEarly = ie.isComposing ? (ie.data || this.ime.value) : "";
          this.ime.value = "";
          this.composing = false;
          return;
        }
      }
      const data = ie.data;
      if (ie.isComposing) {
        this.composing = true;
        // 조합 키를 걸어 두었으면 조합이 끝나기를 기다리지 않는다 — 한글 자판은 ㅡ 하나를 다음 글자가 올 때까지 쥐고 있다.
        // 첫 글자에 조합 키를 붙여 보내고, 입력란을 비워 조합을 끊는다.
        if (this.isHeld() && data) {
          this.sentEarly = data;
          this.ime.value = "";
          this.composing = false;
          this.typeHeld([...data].at(-1)!);
        }
        return;
      }
      const typed = this.takeEarly(this.ime.value);
      this.ime.value = "";
      // 모바일 클립보드 칩 등으로 긴 글이 input 으로 들어온 경우 raw(줄바꿈=Enter) 대신 붙여넣기 경로로 보낸다.
      if (isLargeText(typed)) {
        this.flush();
        this.send({ text: typed });
        return;
      }
      if (this.isHeld()) this.typeHeld(typed);
      else this.type(typed);
    });
    // 화면 자판은 지우기·줄바꿈·클립보드 붙여넣기를 keydown/paste 가 아니라 이 이벤트로만 알려 주는 경우가 많다.
    this.ime.addEventListener("beforeinput", (e) => {
      if (e.isComposing) return;
      if (e.inputType === "deleteContentBackward" && this.ime.value === "") {
        e.preventDefault();
        this.flush();
        this.sendHeld(chord("Backspace", this.mods()));
      } else if (e.inputType === "insertLineBreak" || e.inputType === "insertParagraph") {
        e.preventDefault();
        this.flush();
        this.sendHeld(chord("Enter", this.mods()));
      } else if (e.inputType === "insertFromPaste" || e.inputType === "insertText" || e.inputType === "insertFromDrop") {
        const data = e.data ?? e.dataTransfer?.getData("text/plain") ?? "";
        if (isLargeText(data)) {
          e.preventDefault();
          this.flush();
          this.send({ text: data });
        }
      }
    });
    this.ime.addEventListener("compositionend", (e) => {
      this.composing = false;
      const rest = this.takeEarly(e.data ?? "");
      if (!rest) {
        this.ime.value = "";
        return;
      }
      if (this.dropEchoUntil > 0) {
        const dropping = performance.now() <= this.dropEchoUntil;
        this.dropEchoUntil = 0;
        if (dropping) {
          this.ime.value = "";
          return;
        }
      }
      this.type(rest);
      this.ime.value = "";
    });
    this.ime.addEventListener("paste", (e) => {
      e.preventDefault();
      // 붙여넣기는 herdr 가 pane 의 붙여넣기 모드에 맞춰 감싸 넣도록 text 로 보낸다.
      const text = e.clipboardData?.getData("text/plain") ?? "";
      this.flush();
      if (text) this.send({ text });
    });
  }

  /** 입력에서 손을 뗀다 — 조합 중이던 글자와 모아 둔 글자를 보내고, 걸어 둔 조합 키와 코드 대기를 푼다. */
  release(): void {
    this.chordUntil = 0;
    this.dropEchoUntil = 0;
    this.commitComposition();
    this.flush();
    this.setHeld("ctrl", false);
    this.setHeld("alt", false);
  }

  private isHeld(): boolean {
    return this.held.ctrl || this.held.alt;
  }

  private mods(): Mods {
    return { ctrl: this.held.ctrl, alt: this.held.alt, shift: false };
  }

  setHeld(which: "ctrl" | "alt", on: boolean): void {
    this.held[which] = on;
    this.onHeld?.(which, on);
  }

  /** 조합 키를 붙인 입력을 보내고 걸어 둔 조합 키를 푼다. */
  sendHeld(input: Input | null, caret = true): void {
    if (!input) return;
    this.chordUntil = isCtrlX(input) ? performance.now() + CHORD_WINDOW_MS : 0;
    this.send(input, this.paneOf(), caret);
    this.setHeld("ctrl", false);
    this.setHeld("alt", false);
  }

  /** 조합 키를 걸어 둔 채 들어온 글자. 첫 글자에만 붙이고 나머지는 그대로 친다. */
  private typeHeld(text: string): void {
    const [first, ...rest] = [...text];
    if (!first) return;
    this.flush();
    const input = chord(first, this.mods());
    // 조합 키를 붙일 수 없는 글자(Ctrl+완성된 한글 등)는 그냥 치고, 걸어 둔 것은 다음 키를 위해 남긴다.
    if (input) this.sendHeld(input);
    else this.type(first);
    this.type(rest.join(""));
  }

  /** 조합 중인 글자를 확정해 먼저 보낸다 — 키 줄 단추가 그보다 앞질러 가지 않게. */
  commitComposition(): void {
    if (!this.composing || !this.ime.value) return;
    const text = this.ime.value;
    this.sentEarly = text;
    this.ime.value = "";
    this.composing = false;
    this.type(text);
    this.flush();
  }

  /**
   * 조합을 끊고 먼저 보낸 글자가 뒤늦게 다시 들어오면 떼어 낸다. 입력란을 비우면 브라우저는 조합을 접지만 화면 자판은
   * 저마다 달라서, 쥐고 있던 글자를 compositionend 로도, 그냥 글자 넣기로도 다시 보낼 수 있다.
   */
  private takeEarly(text: string): string {
    const early = this.sentEarly;
    this.sentEarly = "";
    return early && text.startsWith(early) ? text.slice(early.length) : text;
  }

  send(input: { text?: string; keys?: string[]; raw?: boolean }, pane = this.paneOf(), caret = true): void {
    if (!pane) return;
    if (caret && pane === this.paneOf()) {
      const action = classifyInput(input);
      if (action) this.onCaret?.(action);
    }
    this.queue.push({ pane, input });
    this.pump();
  }

  private pump(): void {
    if (this.inFlight) return;
    if (this.queue.length === 0) {
      if (this.pending) this.flush();
      return;
    }
    const next = this.queue.shift()!;
    this.inFlight = true;
    void sendInput(next.pane, next.input)
      .then(
        (res) => {
          if (res?.convertedFile) this.onConvertedFile?.(res.convertedFile);
        },
        (e: Error) => this.onError?.(e.message),
      )
      .finally(() => {
        this.inFlight = false;
        this.pump();
      });
  }

  /**
   * 친 글자는 키보드가 보내는 바이트 그대로(raw) 넣는다 — text 로 보내면 붙여넣기로 취급돼, 키 입력을
   * 기다리는 대화상자가 받지 않는다.
   *
   * 앞서 보낸 입력의 답을 기다리는 동안 친 글자는 모아 두었다가 한 번에 보낸다. 글자마다 요청을 줄 세우면
   * herdr 가 느리게 답할 때(한 번에 0.1초까지) 빨리 칠수록 뒤로 밀린다.
   */
  private type(text: string): void {
    if (!text) return;
    const pane = this.paneOf();
    if (this.pending && pane !== this.pendingPane) this.flush();
    this.pendingPane = pane;
    this.pending += text;
    if (this.inFlight || this.queue.length > 0) return;
    // 조합이 끝나며 한꺼번에 들어오는 글자들을 한 번에 싣도록 이번 차례가 끝난 뒤에 보낸다.
    clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => this.flush(), 0);
  }

  flush(): void {
    clearTimeout(this.flushTimer);
    if (!this.pending) return;
    const text = this.pending;
    this.pending = "";
    this.send({ text, raw: true }, this.pendingPane);
  }

  /**
   * 키 이벤트 하나를 처리한다. `direct` 가 true 면(전체 화면에서 초점이 ime 밖에 있을 때 복구 전달)
   * 일반 1글자도 input 이벤트를 기다리지 않고 여기서 바로 보낸다.
   */
  handleKey(e: KeyboardEvent, direct = false): void {
    // 이 안에서 누른 키는 월드의 단축키가 아니다.
    e.stopPropagation();
    if (e.key === "Escape" && e.shiftKey) {
      e.preventDefault();
      this.onLeave?.();
      return;
    }
    if (isModifierOnly(e.key)) return;
    // 복사·붙여넣기 같은 브라우저 조합은 한글 IME 상태에서도 그대로 둔다.
    if (e.ctrlKey && e.shiftKey && (/^[cv]$/i.test(e.key) || e.code === "KeyC" || e.code === "KeyV")) return;
    if (e.ctrlKey && !e.shiftKey && (e.key.toLowerCase() === "v" || e.code === "KeyV")) return;

    const hasMod = e.ctrlKey || e.altKey || this.held.ctrl || this.held.alt;
    const inChord = this.chordUntil > 0 && performance.now() <= this.chordUntil;

    // 한글 조합 중 일반 글자는 IME 에 맡긴다. 단 Ctrl/Alt 조합이나 ctrl+x 직후 코드 후속 키는 가로챈다.
    if (!hasMod && !inChord && (e.isComposing || e.key === "Process")) return;

    // ctrl+x 직후 1키(ctrl+x x, ctrl+x b 등): 한글 IME 가 켜져 있어도 물리 키에서 ASCII 문자를 뽑아 바로 보낸다.
    if (inChord && !hasMod) {
      this.chordUntil = 0;
      const key =
        e.key === "Process" || e.key === "Unidentified" || e.key in DUBEOLSIK
          ? (codeToKey(e.code, e.shiftKey) ?? DUBEOLSIK[e.key] ?? e.key)
          : e.key;
      const input = chord(key, { ctrl: false, alt: false, shift: e.shiftKey });
      if (!input) return;
      e.preventDefault();
      if (e.isComposing || e.key === "Process" || e.key in DUBEOLSIK) {
        this.ime.value = "";
        this.composing = false;
        this.dropEchoUntil = performance.now() + CHORD_ECHO_DROP_MS;
      }
      this.flush();
      this.sendHeld(input.text !== undefined && !input.raw ? { text: input.text, raw: true } : input, false);
      return;
    }

    if (hasMod && this.composing && this.ime.value) this.commitComposition();
    const input = keyToInput(e, this.held);
    if (!input) return;
    // 그냥 글자는 평소엔 input 이벤트로 받는다(한글 조합과 같은 길). 초점 복구 직후(direct)에만 바로 보낸다.
    if (input.text !== undefined && !input.raw) {
      if (!direct) return;
      e.preventDefault();
      this.flush();
      this.send({ text: input.text, raw: true });
      return;
    }
    e.preventDefault();
    this.flush();
    this.sendHeld(input, !inChord);
  }
}
