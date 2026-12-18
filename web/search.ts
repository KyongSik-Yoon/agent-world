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
