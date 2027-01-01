// 화면 조각들이 함께 쓰는 작은 DOM 도구.
import { type CodeBox, type CodeFile, FENCE, codeToCopy, fenceEnd, firstLine, takeCode } from "../shared/code-box.ts";
import { type ReplyFileRef, parseFileRef } from "../shared/file-ref.ts";
import { type RepoRef, mrOfCode, mrOfUrl, splitMrs } from "../shared/mr-ref.ts";
import { TABLE_RULE, cells } from "../shared/table.ts";
import type { AgentStatus } from "../shared/types.ts";
import { codeLang, codeRows } from "./code-rows.ts";
import { t } from "./i18n.ts";

export type Child = Node | string | null | undefined | false;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") el.className = v;
    else el.setAttribute(k, v);
  }
  for (const c of children) if (c) el.append(c);
  return el;
}

/**
 * appearance: base-select 를 지원하는 브라우저에서는 <button><selectedcontent> 를 넣어 긴 항목이
 * ::picker-icon 을 밀어내지 않고 말줄임되게 한다.
 */
export function selectBox(attrs: Record<string, string> = {}, ...options: HTMLOptionElement[]): HTMLSelectElement {
  const sel = h("select", attrs);
  if (typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("appearance", "base-select")) {
    sel.append(h("button", { type: "button" }, document.createElement("selectedcontent")));
  }
  if (options.length > 0) sel.append(...options);
  return sel;
}

/** selectBox 의 <button><selectedcontent> 는 보존한 채 <option> 만 교체한다. */
export function setSelectOptions(sel: HTMLSelectElement, ...options: HTMLOptionElement[]): void {
  const first = sel.firstElementChild;
  if (first?.tagName === "BUTTON") sel.replaceChildren(first, ...options);
  else sel.replaceChildren(...options);
}

/** 선으로 그린 아이콘(24×24 판). 글자 기호(↵ ✓ ⤢ ✕ ＋)는 기기의 글꼴마다 굵기와 자리가 달라서 쓰지 않는다. */
const ICONS = {
  open: "M14 4h6v6M20 4l-8.5 8.5M18 14v5H5V6h5",
  check: "M5 12.5 9.5 17 19 7.5",
  copy: "M9 9h11v11H9zM15 9V4H4v11h5",
  pencil: "M4 20h4L19.5 8.5l-4-4L4 16zM13.5 6.5l4 4",
  house: "M4.5 11.5 12 5l7.5 6.5M6.5 10.2V19h11v-8.8M10 19v-5h4v5",
  close: "M6 6l12 12M18 6 6 18",
  expand: "M14 4h6v6M10 20H4v-6M20 4l-6.5 6.5M4 20l6.5-6.5",
  shrink: "M20 10h-6V4M4 14h6v6M14 10l6.5-6.5M10 14l-6.5 6.5",
  terminal: "M3.5 5h17v14h-17zM7 9.5l3 2.5-3 2.5M12.5 15h4.5",
  plus: "M12 5v14M5 12h14",
  enter: "M19 5v6a2 2 0 0 1-2 2H6M9.5 8.5 6 13l3.5 4.5",
  up: "M12 19V5.5M6.5 11 12 5.5l5.5 5.5",
  down: "M12 5v13.5M6.5 13l5.5 5.5 5.5-5.5",
  shift: "M12 4.5 4.5 12.5H9V19h6v-6.5h4.5z",
  left: "M19 12H5.5M11 6.5 5.5 12l5.5 5.5",
  right: "M5 12h13.5M13 6.5l5.5 5.5-5.5 5.5",
  backspace: "M8.5 6h10.5a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H8.5L3 12zM12.5 10l4 4M16.5 10l-4 4",
  keyboard: "M3.5 6.5h17v11h-17zM7 10h.01M10 10h.01M13 10h.01M16 10h.01M8 14h8",
  chevron: "M9 6l6 6-6 6",
  fold: "M6 9l6 6 6-6",
  tall: "M12 4v16M7 9l5-5 5 5M7 15l5 5 5-5",
  short: "M12 3v6M12 15v6M7 4l5 5 5-5M7 20l5-5 5 5",
  wide: "M4 12h16M9 7l-5 5 5 5M15 7l5 5-5 5",
  narrow: "M3 12h6M15 12h6M4 7l5 5-5 5M20 7l-5 5 5 5",
  info: "M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 1 0 0-17zM12 11v5.5M12 7.6v.1",
  play: "M8 5.5v13l10.5-6.5z",
  stop: "M7 7h10v10H7z",
  splitRight: "M3.5 5h17v14h-17zM12 5v14",
  splitDown: "M3.5 5h17v14h-17zM3.5 12h17",
  trash: "M4.5 7h15M9.5 7V4.5h5V7M6.5 7l1 12.5h9l1-12.5",
  // 활동 로그의 종류 표시.
  bolt: "M13 3.5 5.5 13.5H11L10 20.5l8.5-10.5H13z",
  dots: "M6 12h.01M12 12h.01M18 12h.01",
  chat: "M4.5 5h15v11h-8L7 19.5V16H4.5z",
  person: "M12 4.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 1 0 0-7zM5 19.5c.8-3.3 3.5-5 7-5s6.2 1.7 7 5",
  file: "M6.5 3.5h7l4 4v13h-11zM13.5 3.5v4h4M9.5 12.5h5M9.5 16h5",
  // 변경: 더한 것과 뺀 것.
  diff: "M12 4.5v8M8 8.5h8M8 18.5h8",
  branch: "M7 4v10M7 20a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM17 10a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM17 10c0 4.5-4 6-7.3 6.4",
  refresh: "M19 12a7 7 0 1 1-2.2-5.1M19 4.5v4.2h-4.2",
  search: "M10.5 4.5a6 6 0 1 0 0 12 6 6 0 1 0 0-12zM15 15l4.5 4.5",
  people: "M9.5 5a3 3 0 1 0 0 6 3 3 0 1 0 0-6zM3.5 19c.6-2.9 2.9-4.5 6-4.5s5.4 1.6 6 4.5M15.5 5.2a3 3 0 0 1 0 5.6M17.5 14.8c1.6.6 2.6 2 3 4.2",
  globe: "M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 1 0 0-17zM3.5 12h17M12 3.5c-4.5 5-4.5 12 0 17M12 3.5c4.5 5 4.5 12 0 17",
  // 목록 서랍 꺼내기(휴대폰 상태 창의 머리).
  menu: "M5 7h14M5 12h14M5 17h14",
  // 거르기가 켜짐(깔때기).
  filter: "M3.3 4.8h17.4L14.1 12.3v6.15l-4.2 1.8v-7.95z",
  list: "M9 6.5h10.5M9 12h10.5M9 17.5h10.5M4.5 6.5h.01M4.5 12h.01M4.5 17.5h.01",
  spark: "M12 4l2.2 5.3L19.5 12l-5.3 2.7L12 20l-2.2-5.3L4.5 12l5.3-2.7z",
  compass: "M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 1 0 0-17zM15.5 8.5l-2 5-5 2 2-5z",
  plug: "M9 3.5v5M15 3.5v5M6.5 8.5h11v3a5.5 5.5 0 0 1-11 0zM12 17v3.5",
  box: "M12 3.5l7.5 4v9l-7.5 4-7.5-4v-9zM4.5 7.5l7.5 4 7.5-4M12 11.5v9",
  // 말풍선: 일하는 중, 질문, 권한 요청.
  clock: "M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 1 0 0-17zM12 7.5V12l3 2",
  question: "M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 1 0 0-17zM9.6 9.6a2.5 2.5 0 1 1 3.4 2.3c-.6.3-1 .8-1 1.5v.6M12 16.9v.1",
  lock: "M6 11h12v9H6zM8.5 11V8a3.5 3.5 0 0 1 7 0v3",
  // 위쪽 막대와 집 패널.
  bell: "M5.5 17h13l-1.5-2.2V10.5a5 5 0 0 0-10 0v4.3zM10 20h4",
  moon: "M19.5 14.6A7.5 7.5 0 0 1 9.4 4.5a7.8 7.8 0 1 0 10.1 10.1z",
  // 테마를 기기에 맡김: 반은 밝고 반은 어두운 원.
  auto: "M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 1 0 0-17zM12 3.5v17M12 8h7.5M12 12h8.5M12 16h7.5",
  sun: "M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 1 0 0-7zM12 3v1.5M12 19.5V21M3 12h1.5M19.5 12H21M5.6 5.6l1.1 1.1M17.3 17.3l1.1 1.1M5.6 18.4l1.1-1.1M17.3 6.7l1.1-1.1",
} as const;

export type IconName = keyof typeof ICONS;

export function icon(name: IconName): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "ico");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", ICONS[name]);
  svg.append(path);
  return svg;
}

/** 거르기가 켜졌을 때만 보이는 깔때기. 보이고 숨는 것은 style.css 가 body[data-filtered] 로 정한다. */
export function filterMark(): SVGSVGElement {
  const svg = icon("filter");
  svg.setAttribute("class", "ico filter-mark");
  return svg;
}

export function stored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** 값이 null 이면 지운다. */
export function store(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // 저장소를 못 써도 화면은 그대로 돈다.
  }
}

export const STATUS_VAR: Record<AgentStatus, string> = {
  blocked: "var(--blocked)",
  done: "var(--done)",
  working: "var(--working)",
  idle: "var(--idle)",
  unknown: "var(--idle)",
};

// 링크는 주소의 모양을 가리지 않는다 — 문서의 링크는 대개 저장소 안의 상대 경로다(`[Writer.kt](backend/…/Writer.kt)`).
// 앞이 글자나 `]` 면 링크가 아니라 코드 조각이다(`handlers[i](event)`).
// 글에 섞어 쓴 HTML 은 꾸밈 몇 가지와 링크만 받는다(`<a href="…">글</a>`, `<b>`, `<br>`). 그 밖의 태그와 속성은 글자로 남는다.
const INLINE = /(`[^`\n]+`|\*\*[^\n]+?\*\*|~~[^~\n]+~~|(?<![\w*])\*(?![\s*])[^*\n]+?(?<![\s*])\*(?![\w*])|(?<![\w\]])\[[^\]\n]+\]\([^)\s]+\)|<a\s[^<>]*>[\s\S]*?<\/a>|<(?<tag>b|strong|i|em|code|kbd|s|del|sub|sup)>[\s\S]*?<\/\k<tag>>|<br\s*\/?>|https?:\/\/[^\s<>()\[\]`"']+)/g;
const HTML_TAG = { b: "b", strong: "b", i: "i", em: "i", s: "s", del: "s", sub: "sub", sup: "sup" } as const;

/** 링크 하나. 글이 주소 그대로면 다시 풀지 않는다 — 링크 안에 링크가 생긴다. */
function anchor(target: Node, href: string, label: string, repo: RepoRef | undefined): void {
  const id = repo && mrOfUrl(href, repo);
  // 이 저장소의 MR·PR 이면 그냥 누른 것은 변경 읽기로 연다(main.ts). 링크는 그대로라 새 탭으로 열기와 주소 복사가 산다.
  const open: Record<string, string> = id === undefined ? {} : { "data-mr-open": String(id), title: t("눌러서 변경 읽기로 열기 — Ctrl+클릭은 새 탭") };
  const a = target.appendChild(h("a", { href, target: "_blank", rel: "noreferrer", ...open }));
  if (/^https?:\/\/\S+$/.test(label)) a.append(label);
  else inline(a, label);
}

/** 글에 적힌 이름으로 열 수 있는 파일. */
export interface FileLink {
  /** 변경 읽기 창이 보일 변경에 든 파일이면 거기서의 경로. */
  diff?: string;
  /** 변경에만 있고 미리 볼 파일은 없다. */
  gone?: boolean;
  /** 그 변경이 세션이 읽고 있는 MR 의 것이면 그 번호. */
  mr?: number;
}

/** 글로 부른 이 저장소의 MR·PR(`MR !12`)을 변경 읽기로 여는 단추. */
function mrButton(id: number, inner: Child): HTMLElement {
  return h("button", { class: "mr-ref", type: "button", "data-mr-open": String(id), title: t("눌러서 변경 읽기로 열기") }, inner);
}

/** 꾸밈 없는 글. 이 저장소의 MR·PR 을 부른 자리는 단추로. */
function plainText(target: Node, text: string, repo: RepoRef | undefined): void {
  for (const part of repo && text ? splitMrs(text, repo) : [text]) target.appendChild(typeof part === "string" ? document.createTextNode(part) : mrButton(part.id, part.text));
}

export interface ProseOptions {
  /** 이 글을 쓴 에이전트의 저장소. 있으면 그 저장소의 MR·PR 링크와 언급을 변경 읽기로 연다. */
  repo?: RepoRef;
  /** 눌러서 열 수 있는 파일들(적힌 경로 → 그 파일). 없으면 이름은 글자로만 둔다. */
  files?: ReadonlyMap<string, FileLink>;
  /** 옮겨 적은 코드에서 변경이 더한 줄들(글의 줄 번호, 1부터) — 변경 읽기 창처럼 칠한다. */
  added?: ReadonlySet<number>;
  /** 이 글의 첫 줄이 통째로 본 글의 몇째 줄인지(0부터). 접는 글이나 인용의 안쪽을 그릴 때 쓴다. */
  from?: number;
  /** 이 글은 앞부분만 잘라 온 것이다 — 맨 끝에서 닫힌 코드 상자는 다 쓴 것이 아닐 수 있다. */
  cut?: boolean;
}

type Files = ProseOptions["files"];
/** 글에서 눌러 열 것들. */
type Links = Pick<ProseOptions, "files" | "repo">;

/**
 * 글에 적힌 파일을 여는 단추. 열 수 없는 파일이면 undefined. 바뀐 코드는 변경 읽기 창의 그 줄로, 그 밖의 것과 문서·그림은 미리보기로
 * 간다(main.ts). line 은 이름에 줄이 적혀 있지 않을 때 갈 줄이다.
 */
function fileButton(ref: ReplyFileRef, files: Files, cls: string, line: number | undefined, ...inner: Child[]): HTMLElement | undefined {
  const link = files?.get(ref.path);
  if (!link) return undefined;
  const at = ref.line ?? (ref.anchor ? undefined : line);
  const diff = ref.kind === "text" || at !== undefined || link.gone ? link.diff : undefined;
  return h(
    "button",
    {
      class: cls,
      type: "button",
      "data-file-path": at === undefined || ref.line !== undefined ? ref.raw : `${ref.path}:${at}`,
      title: diff ? t("눌러서 바뀐 코드 보기") : t("눌러서 파일 미리보기"),
      ...(diff ? { "data-diff": diff } : {}),
      ...(link.mr === undefined ? {} : { "data-mr": String(link.mr) }),
    },
    ...inner,
  );
}

/** 한 줄 안의 꾸밈: 코드, 굵게, 기울임, 취소선, 링크, 그리고 같은 일을 하는 HTML 태그. */
export function inline(target: Node, text: string, links: Links = {}): void {
  const { files, repo } = links;
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    let token = m[0];
    plainText(target, text.slice(last, m.index), repo);
    last = m.index + token.length;
    if (token.startsWith("`")) {
      const inner = token.slice(1, -1);
      const ref = files && parseFileRef(inner);
      const code = h("code", {}, inner);
      const mr = repo && mrOfCode(inner, repo);
      target.appendChild((mr !== undefined && mrButton(mr, code)) || (ref && fileButton(ref, files, "file-ref", undefined, code)) || code);
    } else if (token.startsWith("**")) inline(target.appendChild(h("b")), token.slice(2, -2), links);
    else if (token.startsWith("~~")) inline(target.appendChild(h("s")), token.slice(2, -2), links);
    else if (token.startsWith("*")) inline(target.appendChild(h("i")), token.slice(1, -1), links);
    else if (token.startsWith("[")) {
      const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token)!;
      // 로컬 파일 링크는 열 수 있는 파일만 단추로, 아니면 이름만 코드로 보여 준다.
      if (link[2]!.startsWith("http")) anchor(target, link[2]!, link[1]!, repo);
      else {
        const ref = files && parseFileRef(link[2]!);
        const code = h("code", {}, link[1]!);
        target.appendChild((ref && fileButton(ref, files, "file-ref", undefined, code)) || code);
      }
    } else if (token.startsWith("<")) {
      const tag = /^<([a-z]+)/.exec(token)![1]!;
      const open = token.indexOf(">");
      const body = token.slice(open + 1, token.lastIndexOf("</"));
      if (tag === "br") target.appendChild(h("br"));
      else if (tag === "code" || tag === "kbd") target.appendChild(h("code", {}, body));
      else if (tag === "a") {
        // 주소만 읽고 나머지 속성은 버린다. http(s) 가 아니면(javascript:, 상대 경로) 글만 남긴다.
        const href = /\shref\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(token.slice(0, open));
        const url = (href?.[1] ?? href?.[2] ?? "").trim();
        if (/^https?:\/\//.test(url)) anchor(target, url, body, repo);
        else inline(target, body, links);
      } else inline(target.appendChild(h(HTML_TAG[tag as keyof typeof HTML_TAG])), body, links);
    } else {
      // 맨 주소. 문장 끝의 구두점은 주소에 넣지 않는다.
      const tail = /[.,;:!?]+$/.exec(token)?.[0] ?? "";
      token = token.slice(0, token.length - tail.length);
      anchor(target, token, token, repo);
      last -= tail.length;
    }
  }
  plainText(target, text.slice(last), repo);
}

const LIST_ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const DETAILS = /^\s*<details(\s[^<>]*)?>/i;
const SUMMARY = /^\s*<summary(?:\s[^<>]*)?>([\s\S]*?)<\/summary>/i;

/** 코드 상자가 가리키는 파일의 이름. 열 수 있는 파일이면 누르는 단추다 — 이름에 줄이 없으면 옮겨 적은 첫 줄(line)로 간다. */
function fileName(file: CodeFile, files: Files, line: number | undefined): HTMLElement {
  const cut = file.path.lastIndexOf("/") + 1;
  const inner = [cut > 0 ? h("span", { class: "dir" }, h("bdi", {}, file.path.slice(0, cut))) : null, h("b", {}, file.name)];
  return fileButton(file, files, "code-file file-ref", line, ...inner) ?? h("span", { class: "code-file", title: file.path }, ...inner);
}

/** 상자마다 복사할 글. 화면에는 번호를 떼고 줄마다 나눠 그려 두어, 그린 것을 도로 긁어서는 줄바꿈이 살지 않는다. */
const copies = new WeakMap<Element, string>();
export function codeCopyOf(btn: Element): string | undefined {
  const box = btn.closest(".code");
  return box ? copies.get(box) : undefined;
}

/**
 * 머메이드 상자를 그림으로 바꾸는 쪽(diagram.ts 의 diagramBox). 여기서 바로 부르면 글을 그리지 않는 전체 보기(/all)의 묶음에도 딸려
 * 들어가므로 월드 화면(main.ts)이 꽂는다. 꽂지 않으면 코드 상자로만 그린다.
 */
let toDiagram: ((el: HTMLElement, src: string, turn: HTMLButtonElement, pic: HTMLElement) => void) | undefined;
export function drawDiagramsWith(fn: typeof toDiagram): void {
  toDiagram = fn;
}

/**
 * 코드 상자. 코드로 알아본 것은 변경 읽기 창의 코드처럼 줄마다 그린다(번호 칸, 구문 색, 더함·뺌). 출력이나 나무 그림은 칸을 맞춰
 * 적은 글이라 적힌 그대로 두고 옆으로 민다. 누르는 일(복사, 파일 열기)은 main.ts 가 한 곳에서 받는다. 다 쓴(whole) 머메이드 원문은
 * 화면에 보일 때 그림으로 바뀐다(diagram.ts).
 */
function codeBox(box: CodeBox, code: readonly string[], files: Files, whole: boolean): { el: HTMLElement; rows: Array<{ el: HTMLElement; at: number }> } {
  const copy = h("button", { class: "code-copy", type: "button", title: t("이 코드를 클립보드에 복사합니다"), "aria-label": t("코드 복사"), "aria-pressed": "false" }, icon("copy"));
  const { file } = box;
  const lang = codeLang(box);
  const drawn = lang === undefined ? [] : codeRows(box, lang, (f, line) => fileName(f, files, line));
  const plain = drawn.length === 0;
  // 파일 이름을 떼어 냈으면 머리에 적는다. 줄로 그리지 않는 상자의 글은 손대지 않는다 — 머리에 또 적지도 않는다.
  const named = file !== undefined && (file.at === undefined || !plain);
  const title = named ? [fileName(file, files, firstLine(box.rows)), file.rest ? h("span", { class: "code-say" }, file.rest) : null] : [h("span", { class: "code-lang" }, box.tag)];
  const drawable = toDiagram && whole && plain && box.tag.toLowerCase() === "mermaid";
  const turn = drawable ? h("button", { class: "mmd-turn", type: "button", hidden: "" }) : null;
  const pic = drawable ? h("div", { class: "mmd-pic" }) : null;
  const head = named || box.tag ? h("div", { class: "code-head" }, ...title, turn, copy) : null;
  const text = plain ? code.join("\n") : "";
  const pre = h("pre", {}, h("code", {}, ...(plain ? [text] : drawn.map((d) => d.el))));
  const signed = drawn.some(({ row }) => row.k === "add" || row.k === "del");
  const el = h("div", { class: ["code", head && "has-head", !plain && "rows", !plain && box.nums && "nums", signed && "signs"].filter(Boolean).join(" ") }, head, pic, pre, head ? null : copy);
  if (!plain && box.nums) el.style.setProperty("--digits", String(Math.max(...box.rows.map((r) => String(Math.max(r.o ?? 0, r.n ?? 0)).length))));
  if (turn && pic) toDiagram?.(el, text, turn, pic);
  copies.set(el, plain ? text : codeToCopy(box, code));
  return { el, rows: drawn.filter(({ row }) => row.k !== "hunk" && row.k !== "file").map(({ el: at, row }) => ({ el: at, at: row.at })) };
}

/** 처음과 다르게 펴거나 접어 둔 `<details>`(고정 길이 지문 → 폄). 글을 다시 그려도 읽던 것이 닫히지 않게 하되 메모리 상한을 둔다. */
const TURNED_MAX = 128;
const turned = new Map<string, boolean>();

/** 긴 `<details>` 원문을 통째로 키로 붙들지 않도록 짧은 글은 그대로, 긴 글은 고정 길이 지문(`길이:해시`)으로 바꾼다. */
export function turnedKey(src: string): string {
  if (src.length <= 128) return src;
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < src.length; i += 1) {
    const c = src.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x85ebca6b);
  }
  return `${src.length}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

function rememberTurned(key: string, open: boolean): void {
  turned.delete(key);
  turned.set(key, open);
  while (turned.size > TURNED_MAX) {
    const oldest = turned.keys().next().value;
    if (oldest === undefined) break;
    turned.delete(oldest);
  }
}

/** from 줄에서 열린 `<details>` 의 짝을 찾는다. 코드 속의 태그는 세지 않는다. */
function detailsEnd(lines: readonly string[], from: number): { line: number; at: number; end: number } | undefined {
  let depth = 0;
  let fence: RegExp | undefined;
  for (let n = from; n < lines.length; n += 1) {
    const line = lines[n]!;
    if (fence) {
      if (fence.test(line)) fence = undefined;
      continue;
    }
    const mark = FENCE.exec(line)?.[2];
    if (mark) {
      fence = fenceEnd(mark);
      continue;
    }
    for (const m of line.replace(/`[^`]*`/g, (code) => " ".repeat(code.length)).matchAll(/<(\/?)details(?:\s[^<>]*)?>/gi)) {
      depth += m[1] ? -1 : 1;
      if (depth === 0) return { line: n, at: m.index, end: m.index + m[0].length };
    }
  }
  return undefined;
}

/** 해당 줄이 최상위 마크다운 블록의 시작인지 판별한다(문단·목록 연속 중단 기준). */
function startsProseBlock(line: string, next: string | undefined): boolean {
  return (
    FENCE.test(line) ||
    DETAILS.test(line) ||
    /^#{1,6}\s/.test(line) ||
    LIST_ITEM.test(line) ||
    /^\s*>/.test(line) ||
    /^\s*([-*_])(\s*\1){2,}\s*$/.test(line) ||
    (line.includes("|") && next !== undefined && next.includes("-") && next.includes("|") && TABLE_RULE.test(next))
  );
}

export type ProseBlockKind = "code" | "details" | "heading" | "hr" | "table" | "list" | "quote" | "para";

export interface ProseBlock {
  kind: ProseBlockKind;
  /** 원문 시작 줄(1부터). */
  startLine: number;
  /** 원문 끝 줄(1부터, 포함). */
  endLine: number;
  /** 코드 펜스·`<details>` 등 짝이 필요한 블록이 닫혀 있는지. */
  closed: boolean;
  /** `<details>...</details> 뒤글`처럼 닫는 태그 같은 줄에 이어진 글이 있는지. */
  splitRest: boolean;
}

export interface StableProseSplit {
  /** DOM 에서 그대로 유지할 최상위 블록(자식 요소) 개수. */
  keepBlocks: number;
  /** 꼬리 재파싱을 시작할 원문 줄 번호(1부터). */
  tailStartLine: number;
  /** 꼬리 구간 원문(`prose(tailText, tailStartLine - 1, { ...opts, from: tailStartLine - 1 })` 입력). */
  tailText: string;
}

/**
 * `prose()` 와 동일한 규칙으로 최상위 마크다운 블록 목록과 줄 범위(1부터)를 스캔한다.
 * 반환 배열 길이는 `prose()` 가 생성하는 최상위 DOM 자식 요소 수와 정확히 일치한다.
 */
export function scanProseBlocks(text: string, base = 0): ProseBlock[] {
  const blocks: ProseBlock[] = [];
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i += 1;
      continue;
    }

    const fenceOpen = FENCE.exec(line);
    if (fenceOpen) {
      const start = i;
      const end = fenceEnd(fenceOpen[2]!);
      let to = i + 1;
      while (to < lines.length && !end.test(lines[to]!)) to += 1;
      const closed = to < lines.length;
      i = Math.min(to + 1, lines.length);
      blocks.push({ kind: "code", startLine: base + start + 1, endLine: base + i, closed, splitRest: false });
      continue;
    }

    const open = DETAILS.exec(line);
    if (open) {
      const start = i;
      const end = detailsEnd(lines, start);
      const part = lines.slice(start, end ? end.line + 1 : undefined);
      if (end) part.push(part.pop()!.slice(0, end.at));
      part[0] = part[0]!.slice(open[0].length);
      const src = part.join("\n");
      const sum = SUMMARY.exec(src);
      if (end || sum) {
        const rest = end ? lines[end.line]!.slice(end.end) : "";
        const hasRest = Boolean(rest.trim());
        blocks.push({
          kind: "details",
          startLine: base + start + 1,
          endLine: base + (end ? end.line : lines.length - 1) + 1,
          closed: end !== undefined,
          splitRest: hasRest,
        });
        i = end ? end.line : lines.length;
        if (hasRest) lines[i] = rest;
        else i += 1;
        continue;
      }
    }

    if (/^(#{1,6})\s+(.*?)\s*#*$/.test(line)) {
      blocks.push({ kind: "heading", startLine: base + i + 1, endLine: base + i + 1, closed: true, splitRest: false });
      i += 1;
      continue;
    }

    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      blocks.push({ kind: "hr", startLine: base + i + 1, endLine: base + i + 1, closed: true, splitRest: false });
      i += 1;
      continue;
    }

    const next = lines[i + 1];
    if (line.includes("|") && next !== undefined && next.includes("-") && next.includes("|") && TABLE_RULE.test(next)) {
      const start = i;
      i += 2;
      while (i < lines.length && lines[i]!.trim() && lines[i]!.includes("|")) i += 1;
      blocks.push({ kind: "table", startLine: base + start + 1, endLine: base + i, closed: true, splitRest: false });
      continue;
    }

    if (LIST_ITEM.test(line)) {
      const start = i;
      i += 1;
      while (i < lines.length) {
        const cur = lines[i]!;
        if (LIST_ITEM.test(cur)) {
          i += 1;
          continue;
        }
        if (!cur.trim() || !/^\s/.test(cur) || startsProseBlock(cur, lines[i + 1])) break;
        i += 1;
      }
      blocks.push({ kind: "list", startLine: base + start + 1, endLine: base + i, closed: true, splitRest: false });
      continue;
    }

    if (/^\s*>/.test(line)) {
      const start = i;
      while (i < lines.length && /^\s*>/.test(lines[i]!)) i += 1;
      blocks.push({ kind: "quote", startLine: base + start + 1, endLine: base + i, closed: true, splitRest: false });
      continue;
    }

    const start = i;
    i += 1;
    while (i < lines.length && lines[i]!.trim() && !startsProseBlock(lines[i]!, lines[i + 1])) i += 1;
    blocks.push({ kind: "para", startLine: base + start + 1, endLine: base + i, closed: true, splitRest: false });
  }

  return blocks;
}

/** 다음 줄이 리스트·표·인용·setext·들여쓰기 연속 등 경계 분할에 보수적으로 피해야 할 시작 줄인지 판별한다. */
function isUnsafeTailStart(line: string, nextLine: string | undefined): boolean {
  if (!line.trim()) return true;
  if (/^\s+\S/.test(line)) return true;
  if (/^\s*(=+|-+)\s*$/.test(line)) return true;
  if (LIST_ITEM.test(line)) return true;
  if (/^\s*>/.test(line)) return true;
  if (/^\s*\|/.test(line)) return true;
  if (line.includes("|") && nextLine !== undefined && nextLine.includes("-") && nextLine.includes("|") && TABLE_RULE.test(nextLine)) return true;
  return false;
}

/**
 * 스트리밍 응답 증분 갱신 시 앞선 최상위 블록 DOM 을 그대로 유지할 수 있는 안전한 분할 지점을 찾는다.
 * - 이전 렌더의 마지막 최상위 블록은 항상 재파싱 대상에 남기고, 꼬리 시작이 리스트·표·인용·setext·들여쓰기면 한 블록 더 보수적으로 물러난다.
 * - prefix 불일치이거나 빈 줄·코드펜스·`<details>` 닫힘 경계를 보장할 수 없으면 `undefined` 를 반환해 전체 렌더로 폴백한다.
 */
export function findStableProseSplit(
  prevText: string,
  nextText: string,
  prevBlocks: readonly ProseBlock[] = scanProseBlocks(prevText),
): StableProseSplit | undefined {
  if (!prevText || prevText.endsWith("\r") || prevBlocks.length < 2) return undefined;
  const prevNorm = prevText.replace(/\r\n?/g, "\n");
  const nextNorm = nextText.replace(/\r\n?/g, "\n");
  if (!nextNorm.startsWith(prevNorm) || nextNorm === prevNorm) return undefined;

  const prevLines = prevNorm.split("\n");
  const nextLines = nextNorm.split("\n");

  for (let keep = prevBlocks.length - 1; keep >= 1; keep -= 1) {
    const lastKept = prevBlocks[keep - 1]!;
    const tailBlock = prevBlocks[keep]!;
    if (!lastKept.closed || lastKept.splitRest) continue;
    const splitLine0 = tailBlock.startLine - 1;
    if (splitLine0 < 1 || splitLine0 >= prevLines.length) continue;
    const blankLine0 = splitLine0 - 1;
    // 경계 직전 빈 줄은 개행으로 확정된 줄이어야 하며, 유지할 마지막 블록은 그 이전에 끝나야 한다.
    if (blankLine0 >= prevLines.length - 1) continue;
    if (lastKept.endLine > blankLine0) continue;
    if (prevLines[blankLine0]!.trim() !== "") continue;
    if (nextLines[blankLine0] !== prevLines[blankLine0]) continue;
    const tailFirst = nextLines[splitLine0] ?? "";
    if (isUnsafeTailStart(tailFirst, nextLines[splitLine0 + 1])) continue;
    return {
      keepBlocks: keep,
      tailStartLine: splitLine0 + 1,
      tailText: nextLines.slice(splitLine0).join("\n"),
    };
  }
  return undefined;
}

/**
 * 응답 글(마크다운)을 그린다: 제목, 문단, 목록, 표, 코드 블록, 인용, 가로줄, 접는 글(`<details>`).
 * innerHTML 을 쓰지 않고 노드로만 만든다 — 에이전트가 쓴 글이 그대로 들어오기 때문이다.
 */
export function prose(text: string, base?: number, options?: ProseOptions): DocumentFragment {
  const { files, added, repo } = options ?? {};
  const links: Links = { files, repo };
  const from = options?.from ?? 0;
  // 접는 글과 인용의 안쪽은 같은 글의 n 째 줄부터다.
  const inside = (body: string, n: number): DocumentFragment => prose(body, base === undefined ? undefined : base + n, { ...options, from: from + n });
  const frag = document.createDocumentFragment();
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let i = 0;
  // base 를 주면 블록마다 원문 줄 범위(1부터, 끝 포함)를 data-l·data-e 로 적는다 — 읽기 창이 그린 글에서 바로 줄 댓글을 단다.
  const tag = <T extends HTMLElement>(el: T, first: number, to: number): T => {
    if (base !== undefined) {
      el.dataset.l = String(base + first + 1);
      el.dataset.e = String(base + Math.min(to, lines.length - 1) + 1);
    }
    return el;
  };
  const startsBlock = startsProseBlock;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i += 1;
      continue;
    }

    const code = takeCode(lines, i);
    if (code) {
      const start = i;
      i = code.next;
      const { el, rows } = codeBox(code.box, code.code, files, code.closed && !(options?.cut && i >= lines.length));
      // 줄마다 그린 상자는 줄 하나가 댓글의 단위다. 울타리 사이의 첫 줄(at 0)은 울타리 다음 줄이다.
      if (rows.length > 0) for (const { el: row, at } of rows) tag(row, start + 1 + at, start + 1 + at);
      else tag(el, start, i - 1);
      // 색과 부호만 입힌다. 옮겨 적은 글에는 부호가 없으므로 복사한 글에도 넣지 않는다.
      const now = added ? rows.filter(({ at }) => added.has(from + start + at + 2)) : [];
      for (const { el: row } of now) row.className = "df-row add";
      if (now.length > 0) el.className += " signs";
      frag.append(el);
      continue;
    }

    const open = DETAILS.exec(line);
    if (open) {
      const start = i;
      const end = detailsEnd(lines, start);
      const part = lines.slice(start, end ? end.line + 1 : undefined);
      if (end) part.push(part.pop()!.slice(0, end.at));
      part[0] = part[0]!.slice(open[0].length);
      const src = part.join("\n");
      const sum = SUMMARY.exec(src);
      // 닫는 태그도 제목도 없으면 접는 글이 아니라 태그를 말하는 문장이다 — 아래에서 문단으로 그린다.
      if (end || sum) {
        const lead = sum ? sum[0].slice(0, sum[0].search(/\S/)).split("\n").length - 1 : 0;
        const last = start + (sum ? sum[0].split("\n").length - 1 : 0);
        const name = h("span");
        inline(name, sum?.[1]!.replace(/<\/?h[1-6][^<>]*>/gi, "").trim() || t("자세히"), links);
        const first = /\sopen\b/i.test(open[1] ?? "");
        const key = turnedKey(src);
        const el = h("details", (turned.get(key) ?? first) ? { open: "" } : {});
        el.append(tag(h("summary", {}, icon("chevron"), name), start + lead, last), inside(src.slice(sum?.[0].length ?? 0), last));
        el.addEventListener("toggle", () => {
          if (el.open === first) turned.delete(key);
          else rememberTurned(key, el.open);
        });
        frag.append(el);
        // 닫는 태그 뒤에 이어 쓴 글은 다음 문단이다.
        const rest = end ? lines[end.line]!.slice(end.end) : "";
        i = end ? end.line : lines.length;
        if (rest.trim()) lines[i] = rest;
        else i += 1;
        continue;
      }
    }

    const heading = /^(#{1,6})\s+(.*?)\s*#*$/.exec(line);
    if (heading) {
      const el = h("div", { class: `h h${Math.min(heading[1]!.length, 3)}` });
      inline(el, heading[2]!, links);
      frag.append(tag(el, i, i));
      i += 1;
      continue;
    }

    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      frag.append(h("hr"));
      i += 1;
      continue;
    }

    const next = lines[i + 1];
    if (line.includes("|") && next !== undefined && next.includes("-") && next.includes("|") && TABLE_RULE.test(next)) {
      const aligns = cells(next).map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : ""));
      const row = (texts: string[], tag: "th" | "td"): HTMLElement => {
        const tr = h("tr");
        texts.forEach((t, col) => {
          const cell = h(tag, aligns[col] ? { style: `text-align:${aligns[col]}` } : {});
          inline(cell, t, links);
          tr.append(cell);
        });
        return tr;
      };
      const body = h("tbody");
      const table = h("table", {}, h("thead", {}, tag(row(cells(line), "th"), i, i)), body);
      i += 2;
      while (i < lines.length && lines[i]!.trim() && lines[i]!.includes("|")) {
        body.append(tag(row(cells(lines[i]!), "td"), i, i));
        i += 1;
      }
      frag.append(h("div", { class: "table" }, table));
      continue;
    }

    if (LIST_ITEM.test(line)) {
      // 들여쓰기 깊이로 목록을 겹친다. 번호 없는 이어지는 줄은 바로 앞 항목에 붙인다.
      const stack: Array<{ indent: number; list: HTMLElement; item?: HTMLElement }> = [];
      while (i < lines.length) {
        const cur = lines[i]!;
        const m = LIST_ITEM.exec(cur);
        if (!m) {
          const top = stack[stack.length - 1];
          if (!cur.trim() || !top?.item || !/^\s/.test(cur) || startsBlock(cur, lines[i + 1])) break;
          top.item.append("\n");
          inline(top.item, cur.trim(), links);
          tag(top.item, Number(top.item.dataset.l) - (base ?? 0) - 1, i);
          i += 1;
          continue;
        }
        const indent = m[1]!.replace(/\t/g, "    ").length;
        while (stack.length > 1 && indent < stack[stack.length - 1]!.indent) stack.pop();
        let top = stack[stack.length - 1];
        if (!top || indent > top.indent + 1) {
          const ordered = /\d/.test(m[2]!);
          const list = h(ordered ? "ol" : "ul", ordered && m[2]!.slice(0, -1) !== "1" ? { start: m[2]!.slice(0, -1) } : {});
          if (top?.item) top.item.append(list);
          else frag.append(list);
          stack.push((top = { indent, list }));
        }
        const task = /^\[([ xX])\]\s+(.*)$/.exec(m[3]!);
        top.item = tag(h("li", task ? { class: "task" } : {}), i, i);
        if (task) top.item.append(h("input", { type: "checkbox", tabindex: "-1", "aria-readonly": "true", ...(task[1] === " " ? {} : { checked: "" }) }));
        inline(top.item, task ? task[2]! : m[3]!, links);
        top.list.append(top.item);
        i += 1;
      }
      continue;
    }

    if (/^\s*>/.test(line)) {
      const body: string[] = [];
      const start = i;
      while (i < lines.length && /^\s*>/.test(lines[i]!)) body.push(lines[i++]!.replace(/^\s*>\s?/, ""));
      frag.append(h("blockquote", {}, inside(body.join("\n"), start)));
      continue;
    }

    const para: string[] = [line];
    const start = i;
    i += 1;
    while (i < lines.length && lines[i]!.trim() && !startsBlock(lines[i]!, lines[i + 1])) para.push(lines[i++]!);
    const p = h("p");
    inline(p, para.join("\n"), links);
    frag.append(tag(p, start, i - 1));
  }
  return frag;
}

const composeState = new WeakMap<HTMLTextAreaElement, { len: number; newlines: number; border: number; maxed: boolean; capPx: number; width: number }>();
/** `.compose textarea` 의 CSS `max-height` 상한과 맞춘 값(px). */
const COMPOSE_MAX_PX = 220;
/** 이 길이 이상이거나 줄바꿈이 COMPOSE_MAX_LINES 개 이상이면 max-height 를 명백히 넘겨 리플로우 측정 없이 고정한다. */
const COMPOSE_FAST_CHARS = 1_500;
const COMPOSE_MAX_LINES = 12;

function countNewlines(text: string, limit?: number): number {
  let count = 0;
  for (let pos = -1; (pos = text.indexOf("\n", pos + 1)) !== -1; ) {
    count += 1;
    if (limit !== undefined && count >= limit) return count;
  }
  return count;
}

/**
 * 입력줄(.compose)의 글 칸 높이를 글에 맞춘다. 한 줄 높이에서 시작해 글이 늘면 따라 커지고(최대 높이는 CSS 가 정한다),
 * 한 줄을 넘으면 상자에 .tall 을 달아 글이 상자 폭을 다 쓰고 단추가 아래 줄로 내려가게 한다.
 */
export function fitCompose(input: HTMLTextAreaElement, force = false): void {
  if (!input.isConnected) return;
  const box = input.parentElement;
  const val = input.value;
  if (val === "") {
    composeState.delete(input);
    box?.classList.remove("tall");
    if (input.style.height !== "") input.style.height = "";
    return;
  }
  const prev = composeState.get(input);
  const tall = box?.classList.contains("tall") === true;
  const capPx = parseFloat(input.style.maxHeight) || COMPOSE_MAX_PX;
  const width = prev?.width ?? 0;
  const newlines = val.length >= COMPOSE_FAST_CHARS ? COMPOSE_MAX_LINES : countNewlines(val, COMPOSE_MAX_LINES);
  // 긴 텍스트는 height: auto + scrollHeight 강제 리플로우 없이 바로 .tall + 상한 높이로 고정한다.
  if (val.length >= COMPOSE_FAST_CHARS || newlines >= COMPOSE_MAX_LINES) {
    box?.classList.add("tall");
    const cap = input.style.maxHeight || `${COMPOSE_MAX_PX}px`;
    if (input.style.height !== cap) input.style.height = cap;
    composeState.set(input, { len: val.length, newlines, border: prev?.border ?? 0, maxed: true, capPx, width });
    return;
  }
  // 한 줄 상태이고 줄바꿈이 없으며 아직 넘치지 않았으면 DOM 을 건드리지 않는다 — 매 키 입력마다 .tall 토글과
  // height: auto 로 강제 리플로우를 일으키지 않게.
  if (!tall && newlines === 0 && input.scrollHeight <= input.clientHeight + 2) {
    composeState.set(input, { len: val.length, newlines: 0, border: prev?.border ?? 0, maxed: false, capPx, width });
    return;
  }
  // 이미 여러 줄(.tall)이고 글·개행이 줄지 않았으며 상한(capPx)과 폭도 그대로면 .tall 을 떼었다 붙이지 않는다 —
  // 이미 최대 높이에 도달했으면 측정 자체를 생략하고, 아니면 넘칠 때만 높이를 키운다.
  if (tall && !force && prev && prev.capPx === capPx && val.length >= prev.len && newlines >= prev.newlines) {
    if (prev.maxed) {
      prev.len = val.length;
      prev.newlines = newlines;
      return;
    }
    const sh = input.scrollHeight;
    const ch = input.clientHeight;
    if (sh > ch + 2) {
      const hPx = sh + prev.border;
      const next = `${hPx}px`;
      if (input.style.height !== next) input.style.height = next;
      if (hPx >= capPx) prev.maxed = true;
    }
    prev.len = val.length;
    prev.newlines = newlines;
    return;
  }
  // 줄바꿈이 들어 있으면 1줄로 돌아갈 수 없으므로 .tall 을 유지한 채 높이만 다시 잰다.
  if (tall && newlines > 0) {
    input.style.height = "auto";
    const border = input.offsetHeight - input.clientHeight;
    const hPx = input.scrollHeight + border;
    const next = `${hPx}px`;
    if (input.style.height !== next) input.style.height = next;
    composeState.set(input, { len: val.length, newlines, border, maxed: hPx >= capPx, capPx, width });
    return;
  }
  // 한 줄 배치의 폭에서 재서 정한다 — 넓어진 폭에서 재면 줄 수가 줄어 두 배치 사이를 오간다.
  box?.classList.remove("tall");
  input.style.height = "auto";
  const style = getComputedStyle(input);
  const oneLine = parseFloat(style.lineHeight) + parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
  if (box && input.scrollHeight > oneLine + 2) {
    box.classList.add("tall");
    input.style.height = "auto";
  }
  const border = input.offsetHeight - input.clientHeight;
  const hPx = input.scrollHeight + border;
  const next = `${hPx}px`;
  if (input.style.height !== next) input.style.height = next;
  composeState.set(input, { len: val.length, newlines, border, maxed: hPx >= capPx, capPx, width });
}

/** growCompose 가 관찰하는 각 textarea 의 마지막 폭(px). 요소가 GC 되면 자동 정리된다. */
const composeSeenWidth = new WeakMap<HTMLTextAreaElement, number>();
/** 모듈 단일 공유 ResizeObserver 와 생성 당시 생성자 참조(테스트에서 목 클래스 교체 시 자동 재초기화). */
let composeObserver: ResizeObserver | undefined;
let composeObserverCtor: typeof ResizeObserver | undefined;
let composeObserved = new WeakSet<HTMLTextAreaElement>();
let composeObservedCount = 0;
/** entry.target 을 생략하는 구 목 테스트와의 호환용 단일 등록 약참조. */
let composeFallbackTarget: WeakRef<HTMLTextAreaElement> | undefined;

function getComposeObserver(): ResizeObserver {
  if (composeObserver && composeObserverCtor === ResizeObserver) return composeObserver;
  composeObserverCtor = ResizeObserver;
  composeObserved = new WeakSet();
  composeObservedCount = 0;
  composeFallbackTarget = undefined;
  composeObserver = new ResizeObserver((entries) => {
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (!entry) continue;
      const input = (entry.target as HTMLTextAreaElement | undefined) ?? (composeObservedCount === 1 ? composeFallbackTarget?.deref() : undefined);
      if (!input) continue;
      const width = entry.contentRect?.width ?? 0;
      const prevWidth = composeSeenWidth.get(input) ?? 0;
      if (width === prevWidth) continue;
      composeSeenWidth.set(input, width);
      const state = composeState.get(input);
      if (state) state.width = width;
      // 폭이 줄어들거나 같을 때만 maxed 스킵을 허용한다 — 폭이 넓어지면 줄바꿈이 줄어 상한 아래로 내려갈 수 있으므로
      // 명백히 상한 줄 수를 넘는 경우를 제외하면 다시 잰다.
      if (state?.maxed && (width <= prevWidth || countNewlines(input.value, COMPOSE_MAX_LINES) >= COMPOSE_MAX_LINES)) continue;
      // perf-ok: 글 칸 폭이 바뀐 때 한 번 — 도는 것이 아니다
      requestAnimationFrame(() => fitCompose(input, true));
    }
  });
  return composeObserver;
}

function unobserveComposeInput(input: HTMLTextAreaElement): void {
  if (!composeObserved.delete(input)) return;
  composeObserver?.unobserve?.(input);
  composeObservedCount = Math.max(0, composeObservedCount - 1);
  composeSeenWidth.delete(input);
  composeState.delete(input);
  if (composeFallbackTarget?.deref() === input) composeFallbackTarget = undefined;
}

/**
 * growCompose 로 등록한 textarea(또는 이를 품은 대화상자·편집 행)의 ResizeObserver 관찰을 해제한다.
 * 모달·줄 댓글·질문 카드가 닫히거나 교체될 때 WebKit 등의 detached textarea 참조 잔류를 막는다.
 */
export function unobserveCompose(target?: Element | null): void {
  if (!target) return;
  if (composeObserved.has(target as HTMLTextAreaElement)) {
    unobserveComposeInput(target as HTMLTextAreaElement);
    return;
  }
  if (typeof target.querySelectorAll !== "function") return;
  for (const el of target.querySelectorAll<HTMLTextAreaElement>("textarea")) {
    if (composeObserved.has(el)) unobserveComposeInput(el);
  }
}

/** 글 칸이 글을 칠 때와 폭이 바뀔 때 스스로 높이를 맞추게 한다. 반환한 함수로 관찰을 해제할 수 있다. */
export function growCompose(input: HTMLTextAreaElement): () => void {
  input.addEventListener("input", () => fitCompose(input));
  // 폭이 바뀌면 줄바꿈이 달라지므로 높이를 다시 맞춘다(높이 변화에는 반응하지 않는다). 화면에 처음 놓일 때도 여기로 온다.
  // 관찰 콜백 안에서 크기를 바꾸면 관찰 고리 오류가 나므로 다음 프레임에 맞춘다.
  const observer = getComposeObserver();
  if (!composeObserved.has(input)) {
    composeObserved.add(input);
    composeObservedCount += 1;
    composeFallbackTarget = composeObservedCount === 1 && typeof WeakRef === "function" ? new WeakRef(input) : undefined;
  }
  if (!composeSeenWidth.has(input)) composeSeenWidth.set(input, 0);
  observer.observe(input);
  return () => unobserveComposeInput(input);
}
