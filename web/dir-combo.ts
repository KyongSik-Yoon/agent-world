// 로컬 폴더 경로 자동완성 콤보(/api/dirs).
// build.ts(집 짓기)와 projects.ts(프로젝트 저장소 연결)가 공유하며,
// 타이핑할 때만 서버에 묻고 대화상자가 닫히면 AbortController 로 리스너를 모두 정리한다.
import { get } from "./api.ts";
import { h } from "./dom.ts";
import { t } from "./i18n.ts";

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
  /** 권할 폴더가 없을 때 목록 자리에 띄우는 한 줄. */
  let note = "";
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
  // 가상 자판은 화면(visual viewport)만 줄이고 innerHeight 는 그대로 두므로, 실제로 보이는 범위 안에서 자리를 고른다.
  const place = () => {
    const r = input.getBoundingClientRect();
    const vv = visualViewport;
    const top = vv?.offsetTop ?? 0;
    const bottom = top + (vv?.height ?? innerHeight);
    const under = Math.max(r.bottom, top);
    const over = Math.min(r.top, bottom);
    const below = bottom - under - 12;
    const above = over - top - 12;
    const up = below < 140 && above > below;
    list.style.left = `${r.left}px`;
    list.style.width = `${r.width}px`;
    list.style.maxHeight = `${Math.max(0, Math.min(320, up ? above : below))}px`;
    // 위로 펼칠 때 bottom 으로 붙이면 브라우저마다 다른 '화면 높이'에 기대게 된다. 윗변을 잡고 제 키만큼 올린다.
    list.style.top = `${up ? over - 4 : under + 4}px`;
    list.style.translate = up ? "0 -100%" : "";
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
    if ((items.length === 0 && !note) || document.activeElement !== input) return close();
    place();
    if (!isOpen()) list.showPopover();
    input.setAttribute("aria-expanded", "true");
  };
  const render = () => {
    if (items.length === 0) {
      list.replaceChildren(...(note ? [h("div", { class: "combo-note", role: "option", "aria-disabled": "true" }, note)] : []));
      active = -1;
      mark();
      return;
    }
    list.replaceChildren(
      ...items.map((d, i) => {
        const el = h("div", { role: "option", id: `${listId}-opt-${i}`, title: d }, d);
        if (d === input.value) el.setAttribute("aria-selected", "true");
        el.addEventListener("pointermove", (e) => {
          // 손가락으로 목록을 미는 중에는 짚은 항목을 고르지 않는다(mark 의 스크롤이 손놀림과 다툰다).
          if (e.pointerType !== "touch" && active !== i) {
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
    const settle = (dirs: string[], empty: string) => {
      if (mine !== seq) return;
      items = dirs;
      note = dirs.length === 0 ? empty : "";
      active = -1;
      render();
      if (show) open();
      else if (isOpen() && items.length === 0) close();
    };
    void get<{ dirs: string[] }>(`/api/dirs?prefix=${encodeURIComponent(input.value)}`).then(
      ({ dirs }) => settle(dirs, t("맞는 폴더가 없습니다")),
      () => settle([], t("폴더 목록을 읽지 못했습니다")),
    );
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
  // 누를 때 입력 칸이 초점을 잃지 않게 한다. pointerdown 에서 막으면 휴대폰에서 목록을 밀 수 없다.
  list.addEventListener("mousedown", (e) => e.preventDefault());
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
    if (e.isComposing) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!isOpen()) return open();
      const step = e.key === "ArrowDown" ? 1 : -1;
      active = (active + step + items.length + 1) % (items.length + 1);
      if (active === items.length) active = -1;
      mark();
    } else if (e.key === "Enter") {
      if (isOpen() && active >= 0) {
        // 같은 칸에 달린 '추가' Enter 까지 이어지면 고르자마자 더해진다.
        e.preventDefault();
        e.stopImmediatePropagation();
        choose(items[active]!);
      } else {
        // 적은 경로를 그대로 쓰는 Enter. 늦게 온 답이 목록을 다시 열지 않게 한다.
        seq += 1;
        close();
      }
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
      const follow = (e?: Event) => {
        if (isOpen() && !(e && e.target === list)) place();
      };
      addEventListener("resize", follow, { signal: ctrl.signal });
      dlg.addEventListener("scroll", follow, { signal: ctrl.signal, capture: true });
      visualViewport?.addEventListener("resize", follow, { signal: ctrl.signal });
      visualViewport?.addEventListener("scroll", follow, { signal: ctrl.signal });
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
