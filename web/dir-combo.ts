// 로컬 폴더 경로 자동완성 콤보(/api/dirs).
// build.ts(집 짓기)와 projects.ts(프로젝트 저장소 연결)가 공유하며,
// 타이핑할 때만 서버에 묻고 대화상자가 닫히면 AbortController 로 리스너를 모두 정리한다.
import { get } from "./api.ts";
import { h } from "./dom.ts";

export interface DirCombo {
  input: HTMLInputElement;
  box: HTMLElement;
  list: HTMLElement;
  attach(dlg: HTMLDialogElement): void;
  detach(): void;
}

let comboSeq = 0;

export function dirCombo(opts?: { required?: boolean; placeholder?: string; onChoose?: (dir: string) => void }): DirCombo {
  const listId = `dlg-dirs-${++comboSeq}`;
  const attrs: Record<string, string> = {
    type: "text",
    class: "combo-input",
    role: "combobox",
    "aria-autocomplete": "list",
    "aria-expanded": "false",
    "aria-controls": listId,
    autocomplete: "off",
    spellcheck: "false",
    placeholder: opts?.placeholder ?? "~/dev/…",
  };
  if (opts?.required !== false) attrs.required = "";
  const input = h("input", attrs);
  const chevron = h("span", { class: "combo-chevron", "aria-hidden": "true" });
  const box = h("div", { class: "combo" }, input, chevron);
  const list = h("div", { class: "combo-list", id: listId, role: "listbox", popover: "manual" });
  let items: string[] = [];
  let active = -1;
  let seq = 0;
  let fetchedOnce = false;
  let stop: AbortController | undefined;

  const isOpen = () => list.matches(":popover-open");
  const mark = () => {
    list.querySelectorAll<HTMLElement>("[role=option]").forEach((el, i) => el.classList.toggle("active", i === active));
    const el = list.children[active] as HTMLElement | undefined;
    el?.scrollIntoView({ block: "nearest" });
    if (el) input.setAttribute("aria-activedescendant", el.id);
    else input.removeAttribute("aria-activedescendant");
  };
  const place = () => {
    const r = input.getBoundingClientRect();
    const below = innerHeight - r.bottom - 12;
    const above = r.top - 12;
    const up = below < 140 && above > below;
    list.style.left = `${r.left}px`;
    list.style.width = `${r.width}px`;
    list.style.maxHeight = `${Math.min(320, up ? above : below)}px`;
    list.style.top = up ? "" : `${r.bottom + 4}px`;
    list.style.bottom = up ? `${innerHeight - r.top + 4}px` : "";
  };
  const close = () => {
    if (isOpen()) list.hidePopover();
    input.setAttribute("aria-expanded", "false");
    active = -1;
    mark();
  };
  const open = () => {
    if (!fetchedOnce) {
      suggest(true);
      return;
    }
    if (items.length === 0 || document.activeElement !== input) return close();
    place();
    if (!isOpen()) list.showPopover();
    input.setAttribute("aria-expanded", "true");
  };
  const render = () => {
    list.replaceChildren(
      ...items.map((d, i) => {
        const el = h("div", { role: "option", id: `${listId}-opt-${i}`, title: d }, d);
        if (d === input.value) el.setAttribute("aria-selected", "true");
        el.addEventListener("pointermove", () => {
          if (active !== i) {
            active = i;
            mark();
          }
        });
        el.addEventListener("click", () => choose(d));
        return el;
      }),
    );
    active = Math.min(active, items.length - 1);
    mark();
  };
  const suggest = (show: boolean) => {
    fetchedOnce = true;
    const mine = (seq += 1);
    void get<{ dirs: string[] }>(`/api/dirs?prefix=${encodeURIComponent(input.value)}`)
      .then(({ dirs }) => {
        if (mine !== seq) return;
        items = dirs;
        active = -1;
        render();
        if (show) open();
        else if (isOpen() && items.length === 0) close();
      })
      .catch(() => {});
  };
  const choose = (d: string) => {
    input.value = d;
    close();
    opts?.onChoose?.(d);
    suggest(false);
  };

  input.addEventListener("input", () => suggest(true));
  input.addEventListener("click", open);
  input.addEventListener("blur", close);
  list.addEventListener("pointerdown", (e) => e.preventDefault());
  chevron.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    if (isOpen()) close();
    else {
      input.focus();
      open();
    }
  });
  chevron.addEventListener("click", (e) => e.preventDefault());
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!isOpen()) return open();
      const step = e.key === "ArrowDown" ? 1 : -1;
      active = (active + step + items.length + 1) % (items.length + 1);
      if (active === items.length) active = -1;
      mark();
    } else if (e.key === "Enter" && isOpen() && active >= 0) {
      e.preventDefault();
      choose(items[active]!);
    } else if (e.key === "Escape" && isOpen()) {
      e.preventDefault();
      close();
    }
  });

  const detach = () => {
    close();
    stop?.abort();
    stop = undefined;
  };

  return {
    input,
    box,
    list,
    attach(dlg) {
      if (stop) detach();
      const ctrl = new AbortController();
      stop = ctrl;
      const follow = () => {
        if (isOpen()) place();
      };
      addEventListener("resize", follow, { signal: ctrl.signal });
      dlg.addEventListener("scroll", follow, { signal: ctrl.signal, capture: true });
      visualViewport?.addEventListener("resize", follow, { signal: ctrl.signal });
      dlg.addEventListener(
        "close",
        () => {
          if (stop === ctrl) detach();
        },
        { once: true, signal: ctrl.signal },
      );
    },
    detach,
  };
}
