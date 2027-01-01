// 글 속의 ```mermaid 상자를 그림으로 바꾼다. 상자의 뼈대는 dom.ts 의 codeBox 가 만들고, 그리는 코드(mermaid-draw.ts)는 본 묶음에 없다 —
// 상자가 처음 화면에 보일 때 서버(/diagram/)에서 받는다.
//
// 그린 SVG 는 문서에 넣지 않고 <img> 의 blob 으로만 보인다. 그림 속에서는 스크립트가 돌지 못하고, 다 그린 뒤에는 드는 것이 없다.
// 그리지 못하는 원문(덜 쓴 것, 문법이 틀린 것)은 코드 상자 그대로 둔다.
//
// 보이는지는 IntersectionObserver 로 한 번 보고 바로 끊는다. 켜 두면 장면이 도는 동안 장마다 교차를 다시 셈한다. 아직 안 보이는 상자가 남아
// 있는 동안에만 사람이 화면을 움직인 때(스크롤, 누르기, 키, 접는 글, 창 크기) 다시 본다. 상자가 없으면 듣는 것도 없다.
import type * as Drawer from "./mermaid-draw.ts";
import { t } from "./i18n.ts";

/** 붙들어 두는 그림의 수. 스트리밍 중에는 같은 글이 거듭 다시 그려진다. */
const KEEP = 24;
/** 이보다 긴 원문은 그리지 않는다(mermaid 가 받는 길이의 끝이기도 하다). */
const MAX_SRC = 50_000;
/** 화면이 움직이는 동안에는 이 간격으로만 다시 본다(ms). */
const LOOK_MS = 120;
/** 그리개를 받지 못했으면 이만큼 쉬었다가 다시 받는다(ms). */
const RETRY_MS = 30_000;

interface Picture {
  svg: string;
  width: number;
  height: number;
  /** 이 그림을 걸어 둔 <img> 의 수. 0 이 되면 주소를 거둔다. */
  live: number;
  url?: string;
}

interface Box {
  src: string;
  turn: HTMLButtonElement;
  pic: HTMLElement;
  img?: HTMLImageElement;
  /** img 가 걸어 둔 그림. 상자가 버려진 뒤에도 거둘 수 있게 따로 둔다. */
  held: { of?: Picture };
}

/** 테마와 원문 → 그림. null 은 그리지 못하는 원문이다. 오래 안 쓴 것부터 버린다. */
const pictures = new Map<string, Picture | null>();
const boxes = new WeakMap<Element, Box>();
/** 코드로 돌려 둔 원문. 글이 다시 그려져도 그대로 있게 한다. */
const asCode = new Set<string>();

const theme = (): Drawer.DiagramTheme => (document.body?.dataset.theme === "night" ? "night" : "day");
const keyOf = (src: string, of: Drawer.DiagramTheme): string => `${of}\n${src}`;

// ── 그림 붙들기 ──────────────────────────────────────────────────────

function drop(p: Picture): void {
  p.live -= 1;
  if (p.live > 0 || p.url === undefined) return;
  URL.revokeObjectURL(p.url);
  p.url = undefined;
}

let gone: FinalizationRegistry<Box["held"]> | undefined;

/** 그렸지만 <img> 가 읽지 못하는 그림이다. 코드로 되돌리고, 같은 원문을 다시 그리지 않는다. */
function spoil(el: HTMLElement, box: Box): void {
  for (const [key, p] of pictures) if (p && p === box.held.of) pictures.set(key, null);
  el.dataset.mmd = "plain";
  delete el.dataset.view;
  box.turn.hidden = true;
}

/** <img> 에 그림을 건다. 걸려 있던 그림은 놓는다. 상자가 문서에서 사라져 치워지면(GC) 그것도 놓는다. */
function hang(el: HTMLElement, box: Box, p: Picture): void {
  const { held } = box;
  if (held.of === p) return;
  const old = held.of;
  held.of = p;
  p.live += 1;
  p.url ??= URL.createObjectURL(new Blob([p.svg], { type: "image/svg+xml" }));
  if (!box.img) {
    box.img = document.createElement("img");
    box.img.setAttribute("alt", t("머메이드 그림"));
    // 같은 그림을 다시 걸 때 한 장도 비지 않게.
    box.img.setAttribute("decoding", "sync");
    box.img.setAttribute("draggable", "false");
    box.img.addEventListener("load", () => face(el, box));
    box.img.addEventListener("error", () => spoil(el, box));
    box.pic.append(box.img);
    gone ??= new FinalizationRegistry((h) => h.of && drop(h.of));
    gone.register(box.img, held);
  }
  box.img.setAttribute("width", String(p.width));
  box.img.setAttribute("height", String(p.height));
  box.img.style.setProperty("--w", `${p.width}px`);
  box.img.setAttribute("src", p.url);
  if (old) drop(old);
}

function remember(key: string, p: Picture | null): void {
  pictures.delete(key);
  pictures.set(key, p);
  // 버린 그림이 아직 걸려 있으면 그 상자가 사라질 때 거둔다.
  for (const old of pictures.keys()) {
    if (pictures.size <= KEEP) break;
    pictures.delete(old);
  }
}

// ── 상자 ─────────────────────────────────────────────────────────────

function face(el: HTMLElement, box: Box): void {
  const code = asCode.has(box.src);
  const label = code ? t("그림으로 보기") : t("코드로 보기");
  el.dataset.view = code ? "code" : "pic";
  box.turn.textContent = code ? t("그림") : t("코드");
  box.turn.setAttribute("title", label);
  box.turn.setAttribute("aria-label", label);
  box.turn.hidden = false;
}

function settle(el: HTMLElement, box: Box, p: Picture | null): void {
  el.dataset.mmd = p ? "drawn" : "plain";
  if (p) {
    hang(el, box, p);
    // 처음 거는 그림은 읽힌 뒤에 바꾼다 — 코드가 걷히고 그림이 나오기까지 빈 상자가 한 장 보이지 않게. 걸려 있던 그림은 바로 준비돼 있다.
    if (box.img!.complete) face(el, box);
  }
}

/** 코드 상자를 머메이드 상자로 만든다. 이미 그려 본 원문이면 바로 그림으로, 아니면 보일 때 그린다. */
export function diagramBox(el: HTMLElement, src: string, turn: HTMLButtonElement, pic: HTMLElement): void {
  if (!src.trim() || src.length > MAX_SRC) return;
  const box: Box = { src, turn, pic, held: {} };
  boxes.set(el, box);
  turn.addEventListener("click", () => {
    if (!asCode.delete(src)) asCode.add(src);
    while (asCode.size > KEEP) asCode.delete(asCode.values().next().value!);
    face(el, box);
  });
  const key = keyOf(src, theme());
  const known = pictures.get(key);
  if (known === undefined) {
    el.dataset.mmd = "wait";
    look(0);
    return;
  }
  remember(key, known);
  settle(el, box, known);
}

/** 테마가 바뀌었다 — 그려 둔 그림을 그 색으로 다시 그린다. 새 그림이 나올 때까지는 있던 것을 둔다. */
export function repaintDiagrams(): void {
  const drawn = document.querySelectorAll<HTMLElement>('[data-mmd="drawn"]');
  for (const el of drawn) el.dataset.mmd = "wait";
  if (drawn.length > 0) look(0);
}

// ── 보이는지 보기 ────────────────────────────────────────────────────

const WAITING = '[data-mmd="wait"]';
const waiting = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>(WAITING)];

let looking = false;
let again = false;
let listening = false;
const MOVES = ["scroll", "click", "keydown", "toggle", "resize"] as const;
/** 글 칸에 친 글자는 화면을 움직이지 않는다(터미널도 숨은 textarea 로 받는다). 글을 치던 중에도 듣는 Alt+숫자(주민 바꾸기)는 본다. */
const typed = (e: Event): boolean => e.type === "keydown" && !(e as KeyboardEvent).altKey && ((e.target as Partial<Element> | null)?.matches?.("input, textarea, select, [contenteditable]") ?? false);
/** 기다리는 상자를 품지 않은 것의 스크롤은 상자를 옮기지 않는다. 출력이 흐르는 터미널은 사람이 손대지 않아도 쉬지 않고 스크롤된다. */
const apart = (e: Event): boolean => e.type === "scroll" && (e.target as Partial<ParentNode> | null)?.querySelector?.(WAITING) === null;
const moved = (e: Event): void => {
  if (!typed(e) && !apart(e)) look(LOOK_MS);
};

function listen(on: boolean): void {
  if (listening === on) return;
  listening = on;
  // 스크롤과 접는 글의 toggle 은 위로 올라오지 않아 내려가는 길(capture)에서 듣는다.
  for (const type of MOVES) {
    if (on) window.addEventListener(type, moved, { capture: true, passive: true });
    else window.removeEventListener(type, moved, { capture: true });
  }
}

function look(after: number): void {
  if (looking) {
    again = true;
    return;
  }
  looking = true;
  // 상자는 문서에 붙기 전에 만들어진다. 붙은 뒤에 본다.
  setTimeout(() => {
    const all = waiting();
    listen(all.length > 0);
    if (all.length === 0) {
      looking = again = false;
      return;
    }
    again = false;
    const eye = new IntersectionObserver((seen) => {
      eye.disconnect();
      looking = false;
      for (const { isIntersecting, target } of seen) {
        const box = isIntersecting ? boxes.get(target) : undefined;
        if (box) queue.add(box.src);
      }
      void drain();
      if (again) look(LOOK_MS);
    });
    for (const el of all) eye.observe(el);
  }, after);
}

// ── 그리기 ───────────────────────────────────────────────────────────

const queue = new Set<string>();
let busy = false;
let restUntil = 0;
let drawer: Promise<typeof Drawer> | undefined;

/** 받지 못해 다시 받는 회차. */
let round = 0;
let load = (url: string): Promise<typeof Drawer> => import(url) as Promise<typeof Drawer>;

/**
 * 묶는 쪽이 따라 들어오지 않게 주소를 그때 만든다. 브라우저는 한 번 읽은 모듈을 주소로 기억해, 서버가 새 판으로 바뀐 뒤에도 같은 주소로는
 * 이제 없는 조각을 부르는 옛 첫 파일이 돌아온다. 그래서 다시 받을 때는 주소에 회차를 붙인다.
 */
function fetchDrawer(): Promise<typeof Drawer> {
  const url = new URL("/diagram/mermaid-draw.js", location.href);
  if (round > 0) url.searchParams.set("r", String(round));
  return load(url.href);
}

/** 원문이 틀린 것이 아니라 그리개의 조각을 못 받은 것(끊긴 인터넷, 새 판으로 바뀐 서버). mermaid 는 이것도 제 오류로 감싸 던져 속(cause)까지 본다. */
function unreached(e: unknown): boolean {
  for (let at = e; at instanceof Error; at = at.cause) if (at instanceof TypeError && /import|module|fetch|load failed/i.test(at.message)) return true;
  return false;
}

async function drain(): Promise<void> {
  if (busy || Date.now() < restUntil) return;
  busy = true;
  try {
    for (const src of queue) {
      queue.delete(src);
      await drawOne(src);
    }
  } catch {
    // 받지 못했다. 상자는 코드로 둔 채, 쉬었다가 화면이 움직일 때 다시 받는다.
    drawer = undefined;
    round += 1;
    queue.clear();
    restUntil = Date.now() + RETRY_MS;
  } finally {
    busy = false;
    if (waiting().length === 0) listen(false);
  }
}

async function drawOne(src: string): Promise<void> {
  const of = theme();
  const key = keyOf(src, of);
  let p = pictures.get(key);
  if (p === undefined) {
    const { draw } = await (drawer ??= fetchDrawer());
    try {
      p = { ...(await draw(src, of)), live: 0 };
    } catch (e) {
      if (unreached(e)) throw e;
      p = null;
    }
    remember(key, p);
  }
  // 그리는 사이에 테마가 바뀌었으면 그 색으로 한 번 더 그린다.
  if (theme() !== of) {
    queue.add(src);
    return;
  }
  for (const el of waiting()) {
    const box = boxes.get(el);
    if (box?.src === src) settle(el, box, p);
  }
}

/** 시험에서만 쓴다: 그리개를 바꿔 끼우고 처음 상태로 되돌린다. */
export function resetDiagrams(fake?: typeof load): void {
  pictures.clear();
  asCode.clear();
  queue.clear();
  restUntil = round = 0;
  listen(false);
  drawer = undefined;
  if (fake) load = fake;
}
