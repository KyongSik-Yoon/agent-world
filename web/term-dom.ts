// 그려진 화면의 DOM 을 다루는 도구: 자식 노드를 적게 옮겨 맞추기, 고른 글 붙들기, 누른 자리의 글자와 칸 찾기.
import { rawDisplayCols } from "./term-ansi.ts";

/** 고른 글의 한쪽 끝이 놓인 줄: 줄들이 담긴 요소, 그 안의 몇 번째 줄인지, 줄 글에서 몇 글자째인지, 그때의 줄 글. */
interface HeldEnd {
  box: Element;
  index: number;
  offset: number;
  text: string;
  node: Node;
}

function heldEnd(root: HTMLElement, node: Node | null, offset: number): HeldEnd | null {
  if (!node || !root.contains(node)) return null;
  let line: Node = node;
  while (line.parentElement && line.parentElement !== root && !line.parentElement.classList.contains("term-pane")) line = line.parentElement;
  const box = line.parentElement;
  if (!box || !(line instanceof Element)) return null;
  const range = document.createRange();
  range.selectNodeContents(line);
  range.setEnd(node, offset);
  return { box, index: Array.prototype.indexOf.call(box.children, line), offset: range.toString().length, text: line.textContent ?? "", node };
}

function placeEnd(end: HeldEnd): { node: Node; offset: number } | null {
  if (end.node.isConnected) return null;
  const line = end.box.isConnected ? end.box.children[end.index] : undefined;
  if (!line || line.textContent !== end.text) return null;
  const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
  let left = end.offset;
  let last: Text | null = null;
  for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
    if (left <= n.data.length) return { node: n, offset: left };
    left -= n.data.length;
    last = n;
  }
  return last ? { node: last, offset: last.data.length } : { node: line, offset: 0 };
}

/**
 * 화면을 다시 그리기 전에 부른다. 돌려준 함수를 그린 뒤에 부르면, 고른 글의 끝이 놓였던 줄이 **글은 그대로인 채** 새 요소로
 * 갈렸을 때(색·강조만 바뀜 — 마우스를 올린 줄의 강조가 그렇다) 선택을 같은 자리에 되살린다. 글이 바뀐 줄은 건드리지 않는다.
 * 고른 글이 없으면 아무 일도 하지 않는다.
 */
export function holdSelection(root: HTMLElement): (() => void) | null {
  const sel = typeof window.getSelection === "function" ? window.getSelection() : null;
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const from = heldEnd(root, sel.anchorNode, sel.anchorOffset);
  const to = heldEnd(root, sel.focusNode, sel.focusOffset);
  if (!from || !to) return null;
  return () => {
    if (from.node.isConnected && to.node.isConnected) return;
    const a = placeEnd(from) ?? (from.node.isConnected ? { node: sel.anchorNode ?? from.node, offset: sel.anchorOffset } : null);
    const b = placeEnd(to) ?? (to.node.isConnected ? { node: sel.focusNode ?? to.node, offset: sel.focusOffset } : null);
    if (a && b) sel.setBaseAndExtent(a.node, a.offset, b.node, b.offset);
  };
}

/**
 * parent 의 자식을 nodes 로 맞춘다.
 * 기존 자식 중 상대 순서가 유지되는 가장 긴 부분 수열(LIS)은 그대로 두고,
 * 빠진 것만 떼고 새 노드와 순서가 어긋난 최소한의 노드만 insertBefore 로 끼운다.
 */
export function syncChildren(parent: HTMLElement, nodes: readonly Node[]): boolean {
  const target = new Map<Node, number>();
  for (let i = 0; i < nodes.length; i += 1) target.set(nodes[i]!, i);
  const kept: number[] = [];
  let changed = false;
  for (let c = parent.firstChild; c; ) {
    const next = c.nextSibling;
    const idx = target.get(c);
    if (idx === undefined) {
      c.remove();
      changed = true;
    } else kept.push(idx);
    c = next;
  }
  // 남은 기존 자식들이 이미 목표 순서 그대로고 개수도 같으면 DOM 을 건드리지 않는다.
  const k = kept.length;
  let sorted = true;
  for (let i = 1; i < k; i += 1) {
    if (kept[i]! <= kept[i - 1]!) {
      sorted = false;
      break;
    }
  }
  if (sorted && k === nodes.length) return changed;
  // 기존 자식 중 움직이지 않아도 되는 최장 증가 부분 수열(LIS)을 구한다.
  const stay = new Uint8Array(nodes.length);
  if (sorted) {
    for (let i = 0; i < k; i += 1) stay[kept[i]!] = 1;
  } else if (k > 0) {
    const tails: number[] = [];
    const tailPos: number[] = [];
    const prevPos = new Int32Array(k).fill(-1);
    for (let i = 0; i < k; i += 1) {
      const v = kept[i]!;
      let lo = 0;
      let hi = tails.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (tails[mid]! < v) lo = mid + 1;
        else hi = mid;
      }
      tails[lo] = v;
      tailPos[lo] = i;
      if (lo > 0) prevPos[i] = tailPos[lo - 1]!;
    }
    for (let p = tailPos[tails.length - 1]!; p >= 0; p = prevPos[p]!) stay[kept[p]!] = 1;
  }
  // 뒤에서 앞으로 훑으며 LIS 에 없는 노드(새 노드·순서가 엇갈린 노드)만 바로 뒤 노드 앞에 끼운다.
  let after: Node | null = null;
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const node = nodes[i]!;
    if (!stay[i]) {
      parent.insertBefore(node, after);
      changed = true;
    }
    after = node;
  }
  return changed;
}

function firstTextNode(root: Node): Text | null {
  if (root.nodeType === Node.TEXT_NODE) return root as Text;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  return walker.nextNode() as Text | null;
}

function lastTextNode(root: Node): Text | null {
  if (root.nodeType === Node.TEXT_NODE) return root as Text;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let last: Text | null = null;
  let n: Node | null;
  while ((n = walker.nextNode())) last = n as Text;
  return last;
}

let measureRange: Range | undefined;

function charRect(node: Text, idx: number): { rect: DOMRect; len: number } | null {
  const data = node.data;
  if (idx < 0 || idx >= data.length) return null;
  const code = data.charCodeAt(idx);
  const len = code >= 0xd800 && code <= 0xdbff && idx + 1 < data.length ? 2 : 1;
  const range = (measureRange ??= document.createRange());
  range.setStart(node, idx);
  range.setEnd(node, idx + len);
  const rect = range.getBoundingClientRect();
  // 떼어진 텍스트 노드를 모듈 Range 가 붙들지 않도록 기준 노드를 놓는다.
  if (typeof Node !== "undefined" && document.documentElement instanceof Node) {
    range.setStart(document.documentElement, 0);
    range.collapse(true);
  }
  return rect.width > 0 || rect.height > 0 ? { rect, len } : null;
}

function prevCharIndex(data: string, offset: number): number {
  if (offset <= 0) return -1;
  let i = offset - 1;
  const code = data.charCodeAt(i);
  if (i > 0 && code >= 0xdc00 && code <= 0xdfff) i -= 1;
  return i;
}

/** 줄 접기 화면에서 (clientX, clientY)에 놓인 텍스트 노드와 글자 위치를 구한다. */
export function resolveTextHit(
  scopeEl: HTMLElement,
  hitEl: Element,
  clientX: number,
  clientY: number,
  approxCell: number,
): { node: Text; offset: number; extraCols: number } | null {
  const doc = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  let node: Node | null = null;
  let offset = 0;
  if (typeof doc.caretPositionFromPoint === "function") {
    const pos = doc.caretPositionFromPoint(clientX, clientY);
    if (pos) {
      node = pos.offsetNode;
      offset = pos.offset;
    }
  } else if (typeof doc.caretRangeFromPoint === "function") {
    const range = doc.caretRangeFromPoint(clientX, clientY);
    if (range) {
      node = range.startContainer;
      offset = range.startOffset;
    }
  }
  if (node && node.nodeType === Node.ELEMENT_NODE && scopeEl.contains(node)) {
    const child = node.childNodes[offset] ?? node.childNodes[offset - 1];
    if (child) {
      const fromEnd = offset >= node.childNodes.length;
      const tn = fromEnd ? lastTextNode(child) : firstTextNode(child);
      if (tn) {
        node = tn;
        offset = fromEnd ? tn.data.length : 0;
      }
    }
  }
  if (!node || !scopeEl.contains(node) || node.nodeType !== Node.TEXT_NODE) {
    const fallback = firstTextNode(hitEl);
    if (!fallback || !scopeEl.contains(fallback)) return null;
    node = fallback;
    offset = 0;
  }
  const text = node as Text;
  if (!text.data || text.data === "\u200b") return null;

  // caretPositionFromPoint 는 경계(글자 왼쪽·오른쪽)를 돌려주므로 offset 과 offset-1 의 실제 사각형을 비교해 눌린 글자를 고른다.
  const candIndices: number[] = [];
  if (offset < text.data.length) candIndices.push(offset);
  const prevIdx = prevCharIndex(text.data, offset);
  if (prevIdx >= 0) candIndices.push(prevIdx);

  let best: { idx: number; rect: DOMRect; len: number } | null = null;
  let bestDist = Infinity;
  for (const idx of candIndices) {
    const info = charRect(text, idx);
    if (!info) continue;
    const { rect, len } = info;
    const dx = clientX < rect.left ? rect.left - clientX : clientX > rect.right ? clientX - rect.right : 0;
    const dy = clientY < rect.top ? rect.top - clientY : clientY > rect.bottom ? clientY - rect.bottom : 0;
    const dist = dy * 10 + dx;
    if (dist < bestDist) {
      bestDist = dist;
      best = { idx, rect, len };
    }
  }
  if (!best) return null;
  const cell = Math.max(4, approxCell);
  if (clientY < best.rect.top - 6 || clientY > best.rect.bottom + 6) return null;
  if (clientX < best.rect.left - cell) return null;
  if (clientX > best.rect.right + cell) {
    const extraCols = Math.max(1, Math.floor((clientX - best.rect.right) / cell));
    return { node: text, offset: best.idx + best.len, extraCols };
  }
  return { node: text, offset: best.idx, extraCols: 0 };
}

/** scopeEl 안에서 targetText 의 charOffset 앞까지 차지하는 0-based 표시 칸 수(.edge 테두리 장식 제외). */
export function colBeforeNode(scopeEl: HTMLElement, targetText: Text, charOffset: number): number {
  const walker = document.createTreeWalker(scopeEl, NodeFilter.SHOW_TEXT);
  let cols = 0;
  let n: Node | null;
  while ((n = walker.nextNode())) {
    if (n.parentElement?.closest(".edge")) continue;
    if (n === targetText) {
      cols += rawDisplayCols((n as Text).data.slice(0, charOffset));
      return cols;
    }
    cols += rawDisplayCols((n as Text).data);
  }
  return -1;
}
