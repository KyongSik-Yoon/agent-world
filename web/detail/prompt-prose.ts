// 보낸 지시를 그린다 — 줄 댓글의 인용만 응답과 같은 글로 보이고, 나머지는 여느 글과 같다.
import { type ProseOptions, h, prose } from "../dom.ts";
import { splitQuotes } from "../plan-text.ts";

export function promptProse(text: string, options?: ProseOptions): DocumentFragment {
  const parts = splitQuotes(text);
  if (!parts) return prose(text, undefined, options);
  const frag = document.createDocumentFragment();
  for (const part of parts) {
    if ("text" in part) frag.append(prose(part.text, undefined, options));
    else frag.append(h("blockquote", { class: "cite" }, h("span", { class: "cite-at" }, part.at), h("div", { class: "cite-body" }, prose(part.quote, undefined, options))));
  }
  return frag;
}
