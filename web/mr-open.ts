// 글 속의 MR·PR(dom.ts 가 data-mr-open 을 단 링크와 단추)을 누른 것을 읽는다. 여는 일은 main.ts 가 한다.

/** 누른 것이 변경 읽기로 열 MR 이면 그 번호와 그 글의 에이전트. 링크를 새 탭으로 여는 손짓(Ctrl·⌘·Shift·Alt, 가운데 단추)이면 브라우저에 맡긴다. */
export function mrClickOf(e: MouseEvent): { agentId: string; id: number } | undefined {
  const el = e.target instanceof Element ? e.target.closest<HTMLElement>("[data-mr-open]") : null;
  if (!el || e.defaultPrevented) return undefined;
  if (el.tagName === "A" && (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey)) return undefined;
  const agentId = el.closest<HTMLElement>("[data-file-agent]")?.dataset.fileAgent;
  const id = Number(el.dataset.mrOpen);
  return agentId && id > 0 ? { agentId, id } : undefined;
}
