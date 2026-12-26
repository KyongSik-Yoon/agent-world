/**
 * 검색 입력란과 지우기 단추의 값을 내부 쿼리와 동기화한다.
 * 한글 IME 조합을 Backspace·Esc 등으로 지워 빈 칸이 될 때 Linux Chromium 이 input 이벤트를
 * 생략하는 경우가 있어 compositionend·search·change·keyup·blur 에서도 같은 동기화를 탄다.
 */
export function bindSearchInput(
  input: Pick<HTMLInputElement, "value" | "addEventListener" | "focus">,
  clearBtn: Pick<HTMLButtonElement, "hidden" | "addEventListener">,
  onQuery: (query: string, fromEvent: boolean) => void,
): { sync: (fromEvent?: boolean) => boolean } {
  let query = "";
  const sync = (fromEvent = false): boolean => {
    const raw = input.value;
    const next = raw.trim();
    const clearHidden = raw.length === 0;
    const changed = next !== query;
    if (clearBtn.hidden !== clearHidden) clearBtn.hidden = clearHidden;
    if (!changed) return false;
    query = next;
    onQuery(query, fromEvent);
    return true;
  };
  for (const ev of ["input", "search", "change", "keyup", "blur"] as const) {
    input.addEventListener(ev, () => sync(true));
  }
  input.addEventListener("compositionend", () => {
    sync(true);
    // 일부 IME 는 compositionend 직후 microtask 에서 입력값을 비우므로 한 번 더 맞춘다.
    queueMicrotask(() => sync(true));
  });
  clearBtn.addEventListener("click", () => {
    input.value = "";
    sync(true);
    input.focus();
  });
  sync(false);
  return { sync };
}

/**
 * 검색 입력란의 키. Enter 는 첫 결과를 고르고, ↑·↓ 는 결과를 옮겨 가며, Esc 는 검색어를 먼저 지우고 비어 있으면 입력란에서 나간다.
 * 한글을 조합하는 중의 키는 입력기의 것이다(Safari 는 조합을 끝낸 Enter 를 isComposing 없이 keyCode 229 로 보낸다).
 */
export function bindSearchKeys(
  input: Pick<HTMLInputElement, "value" | "addEventListener" | "blur">,
  on: {
    /** 첫 결과를 고른다. 결과가 없으면 false. */
    first: () => boolean;
    /** 아래(1)·위(-1) 결과로 옮긴다. 옮길 곳이 없으면 false. */
    step: (dir: 1 | -1) => boolean;
    clear: () => void;
  },
): void {
  // ↑·↓ 로 이미 결과를 골랐으면 Enter 는 그것을 확정한다 — 첫 결과로 되돌아가지 않는다.
  let moved = false;
  input.addEventListener("input", () => (moved = false));
  input.addEventListener("blur", () => (moved = false));
  input.addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229 || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.key === "Enter") {
      if (!moved && (input.value.trim() === "" || !on.first())) return;
      input.blur();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (!on.step(e.key === "ArrowDown" ? 1 : -1)) return;
      moved = true;
    } else if (e.key === "Escape") {
      if (input.value === "") input.blur();
      else {
        moved = false;
        on.clear();
      }
    } else return;
    // 월드의 단축키(main.ts)와 브라우저의 기본 동작(type=search 의 Esc 등)이 같은 키를 한 번 더 받지 않게 한다.
    e.preventDefault();
    e.stopPropagation();
  });
}
