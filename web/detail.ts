// 오른쪽 상태 창. 고른 것이 에이전트면 상태·응답·터미널과 대화 입력을, 셸 pane 이면 터미널과 명령 입력을,
// 집(스페이스)이면 그 안의 탭과 pane 목록을 보여 준다.
//
// 스냅샷이 올 때마다 위쪽(머리·본문)은 다시 그리지만, 아래쪽 도크(빠른 키·입력창)는 고른 대상이 바뀔 때만
// 새로 만든다 — 치고 있던 글과 초점이 스냅샷에 쓸려 가지 않게.
import {
  FILTER_KINDS,
  TOOL_CATEGORIES,
  emptyActivityFilter,
  isFilterActive,
  matchesActivityFilter,
  type ActivityFilter,
  type ActivityPage,
  type ActivityPageItem,
  type ToolCategory,
} from "../shared/activity.ts";
import { FENCE, fenceEnd } from "../shared/code-box.ts";
import { isLargeText } from "../shared/paste.ts";
import { extractReplyFiles, type ReplyFiles } from "../shared/reply-files.ts";
import { type Activity, type ActivityKind, type AgentView, LIVE_MODEL_KINDS, type PaneView, type PendingRequest, type WorkspaceView, type WorldSnapshot } from "../shared/types.ts";
import { ApiError, get, headers, post, sendInput, uploadFile } from "./api.ts";
import { brandFor, brandTile, shortModelLabel, tileLook } from "./brands.ts";
import { type AskDraft, askForm, emptyDraft, hasAskDraftContent, restoreAskDraft } from "./askform.ts";
import { AskDraftStore, ComposeDraftStore, type StoredAskDraft, remainingAfterSubmit } from "./draft.ts";
import { setLogoActive } from "./logos.ts";
import { buzzConfirm, tapOnPress } from "./haptic.ts";
import { type Child, type IconName, STATUS_VAR, filterMark, fitCompose, growCompose, h, icon, prose, selectBox, store, stored } from "./dom.ts";
import { STATUS_LABEL, activityParts, ago, bubbleParts, clock, effortLevel, fileSize, inRepo, shortPath, statusAge, tokens } from "./format.ts";
import { t } from "./i18n.ts";
import { awaitFullReply, awaitReplyFiles, cancelReplyAwait, ensureFullReply, getCachedFullReply, getCachedReplyFiles, replyLinks, viewable } from "./filepreview.ts";
import type { ActivityOpen } from "./plan.ts";
import { SkillPicker, pruneSkillCache, supportsSkills } from "./skills.ts";
import { TermKeys, TermMouse, TermScreen } from "./term.ts";

export type TargetKind = "workspace" | "tab" | "pane" | "agent";

export type Action =
  | { type: "select"; id: string | null; push?: boolean }
  | { type: "back" }
  | { type: "open-herdr"; agent: AgentView }
  | { type: "terminal"; paneId: string }
  | { type: "plan"; agent: AgentView }
  | { type: "artifact"; agent: AgentView }
  | { type: "review"; agent: AgentView }
  | { type: "doc"; agent: AgentView }
  | { type: "diff"; agent: AgentView }
  | { type: "reply"; agent: AgentView }
  | { type: "reply-files"; agent: AgentView }
  | { type: "activity-view"; agent: AgentView; target: ActivityOpen }
  | { type: "approve-plan"; agent: AgentView }
  | { type: "new-agent"; workspaceId: string; paneId?: string }
  | { type: "new-tab"; workspaceId: string }
  | { type: "new-worktree"; workspace: WorkspaceView }
  | { type: "split"; paneId: string; direction: "right" | "down" }
  | { type: "rename"; kind: TargetKind; id: string; current: string; what: string }
  | { type: "model"; agent: AgentView }
  | { type: "twin"; paneId: string; twin: boolean }
  | { type: "close"; kind: "workspace" | "tab" | "pane"; id: string }
  | { type: "seen"; paneId: string; undo: boolean }
  | { type: "close-card"; agent: AgentView; card: "review" | "doc" | "artifact" }
  | { type: "open-project"; projectId?: string; subMode?: "attach" }
  | { type: "attach-project"; projectId: string; paneIds: string[] }
  | { type: "roster" };

export interface DetailCallbacks {
  act(action: Action): void;
  toast(title: string, text: string, color: string, onClick?: () => void): void;
}

// 글자 키는 raw(키보드로 친 바이트 그대로)로 보낸다. 그냥 text 로 보내면 herdr 가 붙여넣기로 감싸서,
// 키 입력을 기다리는 대화상자(권한 확인 등)가 무시한다.
/** icon 이 있으면 글자 기호 대신 선 아이콘을 그리고 title 을 읽어 주는 이름으로 쓴다. caption 은 아이콘 옆에 붙는 글. */
// 차례가 곧 자리다. 손가락 화면은 여섯 칸씩 두 줄로 세우므로, 앞의 여섯은 답을 고르는 키(번호·화살표·Y),
// 뒤의 다섯은 멈추기·모드·확정 키이고 마지막 칸은 터미널 단추다.
/** touch 는 손가락 화면에만 내놓는 키다 — 자판이 있는 좁은 한 줄에는 자리가 없고 그냥 치면 된다. */
const QUICK_KEYS: Array<{ label: string; title: string; icon?: IconName; caption?: string; keys?: string[]; text?: string; raw?: boolean; touch?: boolean }> = [
  { label: "1", title: t("{key} 누르기", { key: "1" }), text: "1", raw: true },
  { label: "2", title: t("{key} 누르기", { key: "2" }), text: "2", raw: true },
  { label: "3", title: t("{key} 누르기", { key: "3" }), text: "3", raw: true },
  { label: "Up", title: t("위"), icon: "up", keys: ["up"] },
  { label: "Down", title: t("아래"), icon: "down", keys: ["down"] },
  { label: "Y", title: t("{key} 누르기", { key: "y" }), text: "y", raw: true, touch: true },
  { label: "Esc", title: t("하던 일 멈추기 / 대화상자 닫기"), keys: ["esc"] },
  { label: "^C", title: "Ctrl+C", text: "\x03", raw: true },
  { label: "Tab", title: "Tab", keys: ["tab"] },
  { label: "Shift+Tab", title: t("Shift+Tab (권한 모드 바꾸기)"), icon: "shift", caption: "Tab", keys: ["shift+tab"] },
  { label: "Enter", title: "Enter", icon: "enter", keys: ["enter"] },
];

/**
 * 미리보기에 그리는 화면의 아랫줄 수. 상자(스타일시트의 .term.preview, 높이 상한 320px — 글이 놓이는 안쪽은 298px)를 늘
 * 넘치게 채우는 수다: 모든 줄이 8px 로 줄어든 표·상태줄이어도(줄 높이 9.76px) 32줄이면 312px 이다. 모자라게 그리면(18줄이던
 * 때) 상자 높이가 줄이 접힌 수를 따라가, 스피너 옆 글이나 상태줄의 숫자가 바뀔 때마다 상자 아래 끝과 그 밑의 것이 위아래로
 * 흔들린다(휴대폰 폭에서 0.4초마다 302↔320px). 넘치면 상자는 상한에 머물고 아래에 붙은 채 위쪽만 밀린다.
 */
/** 주 포인터가 손가락인 기기(휴대폰·태블릿). 화면 자판으로 쓰므로 Shift+Enter 를 칠 수 없다. */
const touchFirst = matchMedia("(pointer: coarse)");
const PREVIEW_LINES = 32;
const STAGE_OFF_KEY = "agent-world.stage-off";
/** 끌어서 맞춘 무대 높이를 적어 두는 자리. */
const STAGE_HEIGHT_KEY = "agent-world.stage-height";
/** 무대를 세로로 끝까지 늘여 두었는지. 손으로 맞춘 높이(STAGE_HEIGHT_KEY)는 그대로 두어, 풀면 그 높이로 돌아온다. */
const STAGE_TALL_KEY = "agent-world.stage-tall";
/** 미리보기가 이만큼(px) 넘게 보이면 다시 그릴 때 그것을 제자리에 붙든다(pinPoint). 상자 높이의 절반쯤이다. */
const PIN_SCREEN_PX = 160;
/** 원문을 펼쳐 볼 수 있는 활동 — 생각과 본문 없는 컴팩션은 원문이 없다. */
function expandable(a: Activity): boolean {
  return a.kind === "text" || a.kind === "user" || a.kind === "tool" || (a.kind === "compact" && Boolean(a.text));
}

/**
 * 활동 로그의 한 줄을 가리키는 열쇠. 서버도 같은 셋으로 그 줄을 찾는다 — 시각, 한 줄 요약, 그리고 둘이 같은 줄 가운데
 * 최신부터 몇 번째인지(n). agy 는 한 단계의 도구 호출이 같은 시각을 달아, 같은 파일을 범위만 바꿔 읽으면 앞의 둘이 겹친다.
 * 최신부터 세므로 오래된 줄이 목록에서 빠져도 번호가 밀리지 않는다.
 */
function logKey(a: Activity, n: number): string {
  return `${a.at}\n${a.text}\n${n}`;
}

/** Codex 가 긴 지시를 기록할 때 가운데를 비우고 남기는 표식. */
const OMITTED = /<truncated omitted_approx_tokens="(\d+)"\s*\/>/g;
/** 보낸 지시 하나와, 받았는지 견줄 보내기 전의 모습. */
interface Sent {
  text: string;
  at: number;
  before?: string;
  beforeCommand?: string;
  beforeStatus?: string;
  /** 받은 흔적이 없다고 이미 알렸다 — 다른 주민을 보는 동안의 알림은 한 번만 띄운다. */
  warned?: boolean;
}
/** 보고 있지 않은 주민에게 보낸 지시를 이만큼까지만 살핀다. */
const SENT_KEEP_MS = 10 * 60_000;
/** 한 번에 붙일 수 있는 파일 수(서버의 MAX_FILES 와 같다). */
const MAX_SHOTS = 8;
/** 주민 전환 시 첨부를 보관하는 최대 주민(pane) 수 — 메모리·Object URL 점유를 제한한다. */
const MAX_SHOT_PANES = 3;
/** 서버가 받는 최대 이미지 크기(server/files.ts MAX_IMAGE_BYTES 와 같다). */
const MAX_SHOT_BYTES = 10 * 1024 * 1024;
/** 이미지가 아닌 파일의 최대 크기(server/files.ts MAX_FILE_BYTES 와 같다). */
const MAX_FILE_BYTES = 50 * 1024 * 1024;
/** 서버가 이미지로 치는 형식(server/files.ts sniff 와 같다) — 작은 그림으로 보인다. 그 밖의 파일은 이름과 크기로 보인다. */
const SHOT_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
/** 펼쳐 둔 활동 로그 원문 캐시 상한 — 오래 열어 둔 세션에서 DOM·문자열이 끝없이 쌓이지 않게. */
const MAX_LOG_TEXT = 30;
/** 활동 로그 필터 선택 상태를 저장하는 키. */
const LOG_FILTER_KEY = "agent-world.log-filter";
/** 클라이언트 메모리에 보관하는 활동 로그 최대 건수(슬라이딩 상한). */
const MAX_LOG_ITEMS = 500;
/** 과거 활동 페이지 요청당 건수. */
const LOG_PAGE_SIZE = 40;
/** 필터 적용 시 표시 건수가 이보다 적으면 과거 로그를 자동으로 불러온다(최대 2회). */
const LOG_MIN_FILL = 16;
const LOG_MAX_AUTO_FILLS = 2;
/** 부분 렌더링(가상화)이 켜지는 최소 건수와 기본 행 높이·오버스캔·재갱신 여유(히스테리시스).
 *  MAX_LOG_ITEMS(500건) 이하에서는 스크롤 중 JS DOM 교체(Layout·Paint·거대 타일 재래스터)를 일으키지 않고
 *  브라우저 컴포지터 스크롤(Layout 0·Paint 0)을 그대로 타도록 상한과 맞춘다. */
const LOG_VIRTUAL_MIN = MAX_LOG_ITEMS;
const LOG_ROW_HEIGHT = 28;
const LOG_OVERSCAN = 24;
const LOG_REWINDOW_MARGIN = 10;
/** 위아래 스크롤 왕복·필터 전환 시 DOM·SVG 재생성을 피하기 위한 행 노드 풀 상한. */
const LOG_ROW_POOL_MAX = MAX_LOG_ITEMS + 40;

function loadLogFilter(): ActivityFilter {
  const raw = stored(LOG_FILTER_KEY);
  if (!raw) return emptyActivityFilter();
  try {
    const parsed = JSON.parse(raw) as { kinds?: unknown; tools?: unknown; errorOnly?: unknown };
    const kinds = Array.isArray(parsed.kinds)
      ? parsed.kinds.filter((v): v is ActivityKind => typeof v === "string" && (FILTER_KINDS as readonly string[]).includes(v))
      : [];
    const tools = Array.isArray(parsed.tools)
      ? parsed.tools.filter((v): v is ToolCategory => typeof v === "string" && (TOOL_CATEGORIES as readonly string[]).includes(v))
      : [];
    return { kinds, tools, errorOnly: parsed.errorOnly === true };
  } catch {
    return emptyActivityFilter();
  }
}

function saveLogFilter(f: ActivityFilter): void {
  const persistent: ActivityFilter = { kinds: f.kinds, tools: f.tools, errorOnly: f.errorOnly };
  store(LOG_FILTER_KEY, isFilterActive(persistent) ? JSON.stringify(persistent) : null);
}

function filterSig(f: ActivityFilter): string {
  return `${f.kinds.join(",")}|${f.tools.join(",")}|${f.errorOnly ? 1 : 0}|${f.query ?? ""}`;
}

function activitySig(a: Activity): string {
  return `${a.at}\0${a.kind}\0${a.name}\0${a.text}`;
}

/** 키워드 검색 입력 디바운스 간격(ms) — 타이핑마다 DOM·서버 스캔을 반복하지 않는다. */
const LOG_SEARCH_DEBOUNCE_MS = 200;
/** 대화창 초안 localStorage 저장 디바운스 간격(ms). */
const COMPOSE_DRAFT_DEBOUNCE_MS = 300;
/** 질문 카드 초안 localStorage 저장 디바운스 간격(ms). */
const ASK_DRAFT_DEBOUNCE_MS = 400;

/** 보낼 말에 붙인 파일 하나. id 는 서버가 맡아 준 뒤에 생기고, 실패하면 file 과 error 를 남겨 재시도한다. */
interface Shot {
  id?: string;
  url?: string;
  /** 재시도용 원본 파일 참조 — 업로드 성공·삭제·퇴출 시 비워 메모리 점유를 막는다. */
  file?: File;
  name: string;
  error?: string;
  uploading: boolean;
  /** 제거·퇴출된 칩인지 — 지연 도착한 업로드 응답이 이미 버린 칩을 건드리지 않게 한다. */
  dropped?: boolean;
  el: HTMLElement;
  retryBtn: HTMLButtonElement;
}

interface LogCache {
  sig: string;
  filterSig: string;
  el: HTMLElement;
  list: HTMLOListElement;
  topSpacer: HTMLLIElement;
  botSpacer: HTMLLIElement;
  filterBar: HTMLElement;
  subBar: HTMLElement;
  searchToggle: HTMLButtonElement;
  searchBox: HTMLLabelElement;
  searchInput: HTMLInputElement;
  searchClear: HTMLButtonElement;
  resetBtn: HTMLButtonElement;
  empty: HTMLElement;
  foot: HTMLElement;
  sentinel: HTMLElement;
  agentId: string;
  entries: Array<{ item: ActivityPageItem; n: number; key: string }>;
  entryByKey: Map<string, { item: ActivityPageItem; n: number; key: string }>;
  rows: Map<string, { sig: string; el: HTMLLIElement }>;
  /** 스크롤 중 getBoundingClientRect() 호출을 피하기 위한 캐시(-1 이면 다음 측정 시 갱신). */
  listTop: number;
  clientH: number;
}
/** 응답 파일이 없는 경우 매 틱 새 배열을 만들지 않도록 공유하는 빈 목록. */
const NO_REPLY_FILES: ReplyFiles = { files: [] };

/** 접힌 스트리밍 응답(.prose.clamp) 렌더링 상한: 상단 32줄 또는 2,400자 중 먼저 도달하는 지점까지만 파싱한다. */
const STREAM_CLAMP_MAX_LINES = 32;
const STREAM_CLAMP_MAX_CHARS = 2_400;

/**
 * 접힌 스트리밍 응답(.prose.clamp)에 표시할 상단 마크다운 조각을 만든다.
 * 상단 32줄 또는 2,400자(둘 중 먼저 도달)에서 안전하게 자르고, 열린 코드 펜스(```` ``` ```` / `~~~`)가 있으면 닫아 깨짐을 막는다.
 */
export function clampStreamingMarkdown(text: string): string {
  const normalized = text.replace(/\r\n?/g, "\n");
  const limit = Math.min(normalized.length, STREAM_CLAMP_MAX_CHARS);
  let lineCount = 0;
  let cut = -1;
  for (let i = 0; i < limit; i += 1) {
    if (normalized.charCodeAt(i) === 10) {
      lineCount += 1;
      if (lineCount >= STREAM_CLAMP_MAX_LINES) {
        cut = i;
        break;
      }
    }
  }
  if (cut === -1) {
    if (normalized.length <= STREAM_CLAMP_MAX_CHARS) return text;
    cut = STREAM_CLAMP_MAX_CHARS;
    const code = normalized.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  }
  const slice = normalized.slice(0, cut);
  let openFence: { mark: string; end: RegExp } | undefined;
  const sliceLines = slice.split("\n");
  for (let i = 0; i < sliceLines.length; i += 1) {
    const line = sliceLines[i]!;
    if (openFence) {
      if (openFence.end.test(line)) openFence = undefined;
    } else {
      const mark = FENCE.exec(line)?.[2];
      if (mark) openFence = { mark, end: fenceEnd(mark) };
    }
  }
  return openFence ? `${slice}\n${openFence.mark}` : slice;
}

/** 줄바꿈(`\n`)이 `minNewlines` 개 이상 있는지 문자열 분할 없이 판별한다. */
function hasAtLeastNewlines(text: string, minNewlines: number): boolean {
  let count = 0;
  for (let pos = -1; (pos = text.indexOf("\n", pos + 1)) !== -1; ) {
    count += 1;
    if (count >= minNewlines) return true;
  }
  return false;
}

interface TextSectionCache {
  agentId: string;
  title: string;
  open: boolean;
  /** 최신 전체 표시 텍스트 — 클램프 스트리밍 재사용 시에도 복사 버튼이 항상 최신 원문을 읽도록 갱신한다. */
  displayText: string;
  /** 실제 DOM(`prose()`)에 그린 텍스트 — 클램프 스트리밍 중에는 상단 절단본, 그 외에는 `displayText`. */
  renderText: string;
  rawText: string;
  truncated: boolean;
  fullLoaded: boolean;
  verified: ReplyFiles | undefined;
  verifiedSig: string;
  /** 글 속 MR·PR 을 견준 저장소(주소). */
  repo: string;
  noFiles: boolean;
  hasCandidates?: boolean;
  el: HTMLElement;
}
/** 글 칸이 자라는 끝(style.css 의 .compose textarea max-height 와 같다). */
const MAX_INPUT_PX = 220;
/** 창이 아주 낮아도 글 칸은 두 줄쯤은 남긴다. */
const MIN_INPUT_PX = 48;
/** 끌어서 맞춘 상태 창의 폭을 적어 두는 자리. */
const WIDTH_KEY = "agent-world.detail-width";
/** 상태 창을 가로로 끝까지(목록 바로 옆까지) 늘여 두었는지. 손으로 맞춘 폭(WIDTH_KEY)은 그대로 두어, 풀면 그 폭으로 돌아온다. */
const DETAIL_WIDE_KEY = "agent-world.detail-wide";

function norm(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

interface Fact {
  label: string;
  value: Child;
  mono?: boolean;
}

/** 이름–값 줄을 한 장의 카드에 모은다. 값은 줄여 자르지 않고 줄을 바꾼다 — 휴대폰에는 말풍선(title)이 없다. */
function factCard(rows: Fact[], note?: string): HTMLElement | null {
  if (rows.length === 0 && !note) return null;
  const dl = h("dl", { class: "facts" });
  for (const row of rows) dl.append(h("div", { class: "fact" }, h("dt", {}, row.label), h("dd", row.mono ? { class: "mono" } : {}, row.value)));
  if (note) dl.append(h("div", { class: "fact-note" }, icon("info"), h("span", {}, note)));
  return dl;
}

export function workspaceKey(id: string): string {
  return `ws:${id}`;
}

/**
 * 세로로 단조 증가하는 활동 로그 `<li>` 목록에서 `data-k` 가 있고 `top >= viewTop` 인 첫 행을 이진 탐색(O(log N))으로 찾는다.
 * - `top < viewBottom` 이면 `{ key, top }` 반환.
 * - 첫 후보가 `viewBottom` 아래에 있으면 `null`(pin 없음, 호출자 즉시 종료) 반환.
 * - 목록 끝까지 `viewTop` 이상인 `data-k` 행이 없으면 `undefined`(다음 섹션 계속 탐색) 반환.
 */
export function findPinnedLogRow(
  children: ArrayLike<Element>,
  viewTop: number,
  viewBottom: number,
): { key: string; top: number } | null | undefined {
  const n = children.length;
  if (n === 0) return undefined;
  let lo = 0;
  let hi = n;
  let hiTop = Number.NaN;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const top = children[mid]!.getBoundingClientRect().top;
    if (top < viewTop) lo = mid + 1;
    else {
      hi = mid;
      hiTop = top;
    }
  }
  // topSpacer · li.log-detail · botSpacer 처럼 data-k 가 없는 보조 항목은 건너뛴다.
  for (let i = lo; i < n; i += 1) {
    const el = children[i]!;
    const k = (el as HTMLElement).dataset?.k;
    if (!k) continue;
    const top = i === lo && !Number.isNaN(hiTop) ? hiTop : el.getBoundingClientRect().top;
    return top < viewBottom ? { key: k, top } : null;
  }
  return undefined;
}

export class DetailPanel {
  private readonly head = h("div", { class: "d-head" });
  private readonly body = h("div", { class: "d-body" });
  private readonly dock = h("div", { class: "d-dock" });
  private readonly quick = h("div", { class: "quick" });
  private readonly input = h("textarea", { rows: "1", spellcheck: "false" });
  private readonly sendBtn = h("button", { class: "btn primary", type: "button" }, t("보내기"));
  private readonly attachBtn = h("button", { class: "attach", type: "button", title: t("파일 붙이기 — 입력창에 붙여넣거나 끌어다 놓아도 됩니다"), "aria-label": t("파일 붙이기") }, icon("plus"));
  private readonly skills: SkillPicker;
  private headKey = "";
  private headTile: Element | undefined;
  /** 상태 창 안에서 이동한 직전 화면으로 돌아가는 단추 — 머리를 다시 지어도 표시 상태가 이어지게 보관한다. */
  private readonly backBtn = h("button", { class: "btn icon detail-back", type: "button", hidden: "" }, icon("left"));
  /** 상태 창을 왼쪽 목록 옆까지 가로로 끝까지 늘이는 단추 — 머리를 다시 지어도 눌림 상태가 이어지게 보관한다. */
  private readonly wideBtn = h("button", { class: "btn icon detail-wide", type: "button" });
  /** 상태 창을 가로로 끝까지 늘여 두었는지. */
  private detailWide = false;
  /** 이전 화면으로 돌아갈 때 복원할 본문 스크롤 위치. */
  private restoreScrollTop: number | null = null;
  private headTitle: HTMLElement | undefined;
  private headSub: HTMLElement | undefined;
  /** 쓰던 글이 있을 때 단추로 연 목록 — 거르지 않고 다 보이며, 고른 스킬을 그 글 앞에 붙인다. */
  private readonly note = h("div", { class: "dock-note" });
  /** 보낼 말에 붙인 파일들. id 는 서버가 맡아 준 뒤에 생긴다. url 은 작게 그려 보이는 이미지에만 있다. */
  private readonly shotsEl = h("div", { class: "shots", hidden: "" });
  private shots: Shot[] = [];
  /** 주민(paneId)별 첨부 목록(LRU, 상한 MAX_SHOT_PANES) — 다른 주민을 다녀와도 유지된다. */
  private readonly shotsByPane = new Map<string, Shot[]>();
  /** 한 지시 안에서 긴 글 붙여넣기로 만든 파일 번호. 첨부가 모두 비면 초기화한다. */
  private pasteSeq = 0;
  /** 열려 있는 첨부 이미지 확대 모달 — 원본 URL 이 해제되거나 다른 주민으로 옮길 때 함께 닫는다. */
  private shotDlg: { dlg: HTMLDialogElement; url: string } | null = null;
  private readonly preview = new TermScreen({ tail: PREVIEW_LINES, ride: true });
  /** 지어 둔 질문 카드와 그 내용(askCard). */
  private asked: { sig: string; pending: PendingRequest | undefined; el: HTMLElement } | undefined;
  /** 질문 양식에서 고른 것과 쓴 글 — 카드(pane 과 뜬 시각)마다. 스냅샷이 다시 오거나 다른 주민을 보다 돌아와도 남는다. */
  private readonly askDrafts = new Map<string, AskDraft>();
  /** 질문 카드 초안 영속 저장소와 복원·디바운스 상태. */
  private readonly askDraftStore = new AskDraftStore();
  private readonly askDraftMeta = new Map<string, StoredAskDraft>();
  private askDraftsLoaded = false;
  private askDraftTimer: ReturnType<typeof setTimeout> | undefined;
  private askDraftDirty = false;
  /** 세션(paneId)별 대화창 작성 초안 — 다른 세션을 다녀오거나 새로고침해도 복원된다. */
  private readonly composeDrafts = new ComposeDraftStore();
  /** 대화창 초안 저장 디바운스 타이머와 미저장 변경 여부. */
  private draftTimer: ReturnType<typeof setTimeout> | undefined;
  private draftDirty = false;
  /** 지어 둔 질문 양식. 카드의 다른 것이 바뀌어 카드를 다시 지어도 글 칸의 초점과 커서를 잃지 않게 그대로 옮겨 붙인다. */
  private askFormed: { key: string; el: HTMLElement } | undefined;
  /** 지어 둔 터미널 화면 칸(screenSection). */
  private screened: { sig: string; el: HTMLElement } | undefined;
  /** 접혀 있을 때의 터미널 화면 단추 섹션(매초 DOM·SVG 재생성 방지). */
  private screenCollapsed: HTMLElement | undefined;
  /** 터미널 전체 화면에 덮여 있다 — 같은 화면을 두 번 읽지 않도록 미리보기를 쉰다. */
  private covered = false;
  private snapshot: WorldSnapshot | undefined;
  private selectedId: string | null = null;
  /** 도크가 지금 붙어 있는 pane 과 방식. */
  private docked: { paneId: string; agent: boolean } | null = null;
  /** 보냈지만 아직 받은 흔적을 못 본 지시(paneId 별). 다른 주민을 보는 동안에도 이어서 살피고, 받았으면 지운다. */
  private readonly sent = new Map<string, Sent>();
  /** 마지막 응답은 읽으려고 여는 것이라 펼쳐 두고, 필요할 때 접는다. 지시와 터미널 미리보기는 접어 둔다. */
  private readonly open = { prompt: false, reply: true, screen: false };
  private readonly sectionOf: { prompt?: TextSectionCache; reply?: TextSectionCache } = {};
  /** 지어 둔 프로젝트 소속/편입 줄(projectBarEl). 프로젝트가 없거나 변화 없으면 DOM 을 건드리지 않는다. */
  private projectCache: { sig: string; el: HTMLElement | null } | undefined;
  /** 바뀌지 않은 에이전트 구획을 스냅샷마다 새로 짓지 않기 위한 캐시. */
  private statusCache: { sig: string; el: HTMLElement; age: HTMLElement } | undefined;
  private nowCache: { sig: string; el: HTMLElement } | undefined;
  private factsCache: { sig: string; el: HTMLElement | null } | undefined;
  private actionsCache: { sig: string; el: HTMLElement } | undefined;
  private reviewCache: { sig: string; el: HTMLElement; sub: HTMLElement; note: string } | undefined;
  private artifactCache: { sig: string; el: HTMLElement; sub: HTMLElement; note: string } | undefined;
  private docCache: { sig: string; el: HTMLElement; sub: HTMLElement; note: string } | undefined;
  private logCache: LogCache | undefined;
  private shellCache: { sig: string; parts: Child[] } | undefined;
  private houseCache: { sig: string; parts: Child[]; ages: Array<{ el: HTMLElement; agentId: string }> } | undefined;
  /** 집 보기에서 15초마다 경과 시간 문구만 제자리 갱신할 목록. */
  private houseAges: Array<{ el: HTMLElement; agentId: string }> = [];
  /** 직전 render 가 그린 대상 — 다른 에이전트만 바뀐 patch 에서는 상태 창을 건드리지 않는다. */
  private lastRender: {
    id: string;
    agent?: AgentView;
    pane?: PaneView;
    ws?: WorkspaceView;
    tab?: unknown;
    houseRefs?: readonly unknown[];
    inRepo: boolean;
    projects: WorldSnapshot["projects"];
    control: boolean;
    staged: boolean;
    covered: boolean;
    asleep: boolean;
    stopping: boolean;
  } | null = null;
  /** 직전 스냅샷의 에이전트 ID 목록 — 에이전트가 사라진 때만 Set 을 만들어 스킬 캐시를 정리한다. */
  private lastSkillAgentIds: string[] = [];
  /** 본문 DOM 이 실제로 바뀌기 직전에만 한 번 캡처하는 스크롤 고정 정보. */
  private pendingScroll: { same: boolean; captured?: { top: number; pin: { node?: Element; key?: string; top: number } | undefined } } | null = null;
  /** 활동 로그 필터(칩 선택은 로컬 저장소에 기억, 검색어는 세션 내 임시 상태). */
  private logFilter: ActivityFilter = loadLogFilter();
  /** 활동 로그 검색창을 사용자가 펼쳐 두었는지. 평소엔 닫아 대화창 외 입력란 노출을 피한다. */
  private logSearchOpen = false;
  private logSearchTimer: ReturnType<typeof setTimeout> | undefined;
  /** 현재 선택된 에이전트의 실시간 누적 활동(최신순, SSE 16개 창 밖으로 밀려도 유지). */
  private logLive: ActivityPageItem[] = [];
  private logLiveRev = 0;
  private logLastRecent: Activity[] | null = null;
  /** `/api/activities` 로 추가로 받아 둔 과거 활동(최신순, 현재 필터 기준). */
  private logOlder: ActivityPageItem[] = [];
  /** 과거 활동 필터 결과 캐시 — logLive 추가 시 logOlder 전체를 매초 재필터링하지 않는다. */
  private logOlderFiltered: { ref: ActivityPageItem[]; len: number; fSig: string; items: Array<{ item: ActivityPageItem; sig: string }> } | undefined;
  private logCursor: number | null = null;
  private logHasMore = true;
  private logLoading = false;
  private logLoadError: string | null = null;
  private logEpoch = 0;
  private logAutoFills = 0;
  private logAutoPaused = false;
  private logRowHeight = LOG_ROW_HEIGHT;
  private logRowHeightMeasured = false;
  private logDetailHeight = 0;
  private logWindow: { start: number; end: number } | null = null;
  /** 활동 로그 하단 센티넬이 보이면 과거 페이지를 자동 로드한다. */
  private readonly logMoreWatch = new IntersectionObserver(
    (entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      if (this.selectedId && this.logCache?.agentId === this.selectedId) void this.loadMoreLogs(this.selectedId);
    },
    { root: this.body, rootMargin: "240px 0px" },
  );
  /** 활동 로그에서 펼친 줄(logKey). 원문은 펼칠 때 서버에서 받아 둔다 — 스냅샷에는 한 줄 요약만 온다. */
  private logOpen: string | null = null;
  /** logKey → 받아 온 원문(받는 중이면 빈 객체). 그려 둔 상자와 상단 표식(stuckWatch 관찰 대상)도 함께 둔다. */
  private readonly logText = new Map<string, { text?: string; error?: string; el?: HTMLElement; mark?: HTMLElement }>();
  /** 접은 뒤 보이는 자리로 데려올 줄(다시 그린 다음에 쓴다). */
  private logReveal: HTMLElement | null = null;
  private logRevealKey: string | null = null;
  /** 펼치거나 접으려고 누른 줄과 그 줄이 있던 높이 — 다음 다시 그리기는 이 줄을 붙든다(pinPoint 대신). */
  private logPin: { key: string; top: number } | null = null;
  /**
   * 펼친 원문의 단추 줄이 위에 붙었는지 본다 — 원문 맨 위의 표식이 창 위 끝을 넘어가면 붙은 것이다. 붙은 동안만
   * 바탕을 깔아, 평소에는 창의 유리와 같은 색으로 보인다(CSS 의 scroll-state 는 Bun 의 CSS 묶기가 읽지 못한다).
   */
  private readonly stuckWatch = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        const stuck = !e.isIntersecting && e.rootBounds !== null && e.boundingClientRect.top < e.rootBounds.top;
        e.target.nextElementSibling?.classList.toggle("stuck", stuck);
      }
    },
    { root: this.body },
  );
  /** 지시를 보내는 중인 pane 들 — 다른 주민에게는 그동안에도 보낼 수 있다. */
  private readonly sending = new Set<string>();
  /** 멈추기를 보내고 답을 기다리는 pane — 두 번 누른 것은 한 번만 보내고, 그동안 단추를 잠가 둔다. */
  private readonly stopping = new Set<string>();

  /**
   * 가운데 아래의 무대. 넓은 화면에서는 고른 주민의 터미널 화면을 상태 창 안의 접힌 구획 대신 여기에 띄운다 —
   * 좌우 창 사이의 빈 자리에 "지금 무엇을 하고 있는지"가 흐른다. 화면을 읽는 것은 미리보기 하나뿐이라(같은 TermScreen 을
   * 옮겨 붙인다) 상태 창에서 펼쳐 볼 때와 드는 값이 같다.
   */
  private readonly stageTitle = h("b", {});
  private readonly stageSub = h("span", {});
  private readonly stageBody = h("div", { class: "body" });
  /** 무대의 화면을 누르면 자판이 그 pane 으로 간다 — 전체 화면과 같은 입력 길(TermKeys). */
  private readonly stageKeys = new TermKeys(() => this.preview.pane);
  /** 무대에서 pane 으로 가는 마우스(클릭·올리기·휠) — 전체 화면과 같은 것. 무대가 입력을 받는 동안에만 보낸다. */
  private stageMouse: TermMouse | undefined;
  /** 입력을 받는 무대의 화면 안을 누르고 있다 — 이때 입력란이 초점을 잃는 것은 놓기가 아니다. */
  private stagePress = false;
  /** 입력을 받는 중인데 초점이 입력란 밖에 있다(화면의 글을 긁어 골랐다). 다음 키에 되받는다. */
  private stageDrift = false;
  /** 무대의 입력을 놓는다(초점이 입력란 밖에 있어도). */
  private releaseStage: () => void = () => {};
  /** 무대를 놓을 자리가 화면에 있다(main 이 창 크기를 보고 알려 준다). */
  private stageRoom = false;
  /** 무대의 세로 최대를 켜고 끈다(무대가 있을 때만 채워진다). keep 이 false 면 저장하지 않는다. */
  private setStageTall: (on: boolean, keep?: boolean) => void = () => {};
  /** 사용자가 무대를 접어 두었다 — 이 브라우저에 기억한다. */
  private stageOff = stored(STAGE_OFF_KEY) === "1";
  /** 탭이 가려져 있다 — 보이지 않는 화면을 읽지 않는다. */
  private asleep = document.hidden;

  constructor(
    private readonly root: HTMLElement,
    private readonly callbacks: DetailCallbacks,
    private readonly stage?: HTMLElement,
  ) {
    if (stage) {
      const fold = h("button", { class: "btn icon", type: "button", title: t("가운데 화면 접기"), "aria-label": t("가운데 화면 접기") }, icon("fold"));
      // 접으면 상태 창의 터미널 화면 칸을 펼쳐 둔다 — 화면이 사라진 게 아니라 옮겨 간 것이 보이고, 다시 띄우는 단추도 거기 있다.
      fold.addEventListener("click", () => {
        this.open.screen = true;
        this.setStageOff(true);
      });
      const big = this.button(t("전체 화면"), () => this.preview.pane && this.callbacks.act({ type: "terminal", paneId: this.preview.pane }), { cls: "btn", icon: "expand" });
      const hint = h("span", { class: "hint" }, t("입력은 그대로 터미널로 갑니다 · Shift+Esc 놓기"));
      // 세로로 끝까지 늘이기 — 위 막대 아래까지 채운다. 다시 누르면 손으로 맞춰 둔 높이(없으면 처음 높이)로 돌아온다.
      const tall = h("button", { class: "btn icon", type: "button" });
      this.setStageTall = (on, keep = true) => {
        stage.classList.toggle("tall", on);
        const label = on ? t("원래 높이로") : t("세로로 끝까지 늘이기");
        tall.title = label;
        tall.setAttribute("aria-label", label);
        tall.setAttribute("aria-pressed", String(on));
        tall.replaceChildren(icon(on ? "short" : "tall"));
        if (keep) store(STAGE_TALL_KEY, on ? "1" : null);
      };
      this.setStageTall(stored(STAGE_TALL_KEY) === "1", false);
      tall.addEventListener("click", () => this.setStageTall(!stage.classList.contains("tall")));
      const ime = this.stageKeys.ime;
      const typing = (): boolean => stage.classList.contains("typing");
      // 휠로 앱 화면을 위로 넘겨 둔 동안에만 보인다 — 전체 화면의 같은 단추.
      const live = this.button(t("지금 화면으로"), () => {
        mouse.unpage();
        ime.focus({ preventScroll: true });
      });
      live.hidden = true;
      const mouse = new TermMouse(this.preview, this.stageKeys, {
        size: () => {
          const pane = this.snapshot?.panes.find((p) => p.id === this.preview.pane);
          return { cols: pane?.cols && pane.cols > 20 ? pane.cols : 120, rows: pane?.rows && pane.rows > 2 ? pane.rows : 0 };
        },
        active: () => this.onStage,
        changed: () => {
          live.hidden = !(typing() && mouse.away);
        },
        error: (message) => this.callbacks.toast(t("입력을 보내지 못했습니다"), message, "var(--blocked)"),
        // 화면을 눌러 입력을 받는 동안에만 pane 으로 보낸다 — 종일 떠 있는 화면이라 지나가는 포인터가 앱을 건드리면 안 된다.
        // 초점을 주는 첫 누름은 뗄 때 아직 입력 중이 아니라 가지 않는다.
        armed: () => this.onStage && typing() && Boolean(this.snapshot?.control),
        flowHover: true,
      });
      this.stageMouse = mouse;
      stage.replaceChildren(h("header", {}, icon("terminal"), h("div", { class: "names" }, this.stageTitle, this.stageSub), hint, live, tall, big, fold), this.stageBody, this.stageGrip(stage));
      // 입력란은 무대에 붙박아 둔다 — 미리보기는 상태 창과 무대를 오가며 옮겨 붙는다.
      this.stageBody.append(ime);
      this.stageKeys.onError = (message) => this.callbacks.toast(t("입력을 보내지 못했습니다"), message, "var(--blocked)");
      const release = (): void => {
        this.stagePress = false;
        this.stageDrift = false;
        if (!typing()) return;
        this.endTyping();
        // 이 화면이 넘겨 둔 앱 화면은 돌려 두고 놓는다 — PC 에서 보는 화면도 같은 pane 이다.
        mouse.leave();
        stage.classList.remove("typing");
        live.hidden = true;
        this.stageKeys.release();
        this.preview.cellMap = false;
      };
      this.releaseStage = () => {
        release();
        ime.blur();
      };
      this.stageKeys.onLeave = this.releaseStage;
      this.stageKeys.onCaret = (action) => this.preview.applyCaret(action);
      ime.addEventListener("input", () => this.noteTyping());
      ime.addEventListener("compositionstart", () => this.noteTyping());
      ime.addEventListener("compositionupdate", () => this.noteTyping());
      ime.addEventListener("focus", () => {
        this.stageDrift = false;
        // 화면 안을 누르거나 다른 창에 다녀와 초점이 돌아온 것이면 이어서 받는다.
        if (typing()) return;
        stage.classList.add("typing");
        this.preview.cellMap = true;
        mouse.attach(this.preview.pane);
      });
      ime.addEventListener("blur", () => {
        // 화면 안을 누르면(클릭·글 긁기) 입력란이 초점을 잃는다 — 놓은 것이 아니다. 떼면 되받고, 글을 골라 두었으면 다음 키에 되받는다.
        // 다른 창으로 갔다 오는 것도 놓기가 아니다(돌아오면 브라우저가 초점을 입력란에 돌려준다).
        if (typing() && (this.stagePress || !document.hasFocus())) this.stageDrift = true;
        else release();
      });
      this.stageBody.addEventListener("pointerdown", () => {
        if (typing()) this.stagePress = true;
      }, true);
      const lifted = (): void => {
        if (!this.stagePress) return;
        this.stagePress = false;
        if (this.stageDrift && typing() && !window.getSelection()?.toString()) ime.focus({ preventScroll: true });
      };
      window.addEventListener("pointerup", lifted);
      window.addEventListener("pointercancel", lifted);
      // 초점이 입력란 밖에 있는 동안: 무대 밖을 누르거나 다른 곳에 초점이 가면 놓고, 키를 누르면 입력란으로 되받아 그 키부터 보낸다
      // (전체 화면과 같다). 고른 글의 복사(Ctrl+C·Ctrl+Shift+C)는 브라우저에 둔다.
      document.addEventListener("pointerdown", (e) => {
        if (e.target instanceof Node && this.stageBody.contains(e.target)) return;
        // 무대 밖을 눌렀다 — 뗌을 놓쳐 남은 누름 표시가 있으면 걷는다(남으면 이 누름의 blur 가 놓기로 읽히지 않는다).
        this.stagePress = false;
        if (this.stageDrift) release();
      }, true);
      // 오른쪽 누름의 메뉴는 뗌(pointerup)을 먹는다 — 누름 표시를 여기서 내린다. 놓지는 않는다(복사하려다 화면이 맨 아래로 튄다).
      this.stageBody.addEventListener("contextmenu", () => {
        this.stagePress = false;
      });
      document.addEventListener("focusin", (e) => {
        if (this.stageDrift && e.target !== ime) release();
      });
      window.addEventListener("keydown", (e) => {
        if (!this.stageDrift || !typing()) return;
        if (document.querySelector("dialog[open]") || ["Control", "Shift", "Alt", "Meta"].includes(e.key)) return;
        if (e.ctrlKey && e.code === "KeyC" && window.getSelection()?.toString()) return;
        ime.focus({ preventScroll: true });
        this.stageKeys.handleKey(e, true);
      }, true);
      // 새로고침·탭 닫기·탭 가리기에서도 넘겨 둔 앱 화면은 돌려 둔다(전체 화면과 같다).
      addEventListener("pagehide", () => mouse.pageHide());
    }
    document.addEventListener("visibilitychange", () => {
      this.asleep = document.hidden;
      if (this.asleep) {
        this.flushComposeDraft();
        this.flushAskDrafts();
        this.stageMouse?.pageHide();
        this.preview.stop();
      } else {
        this.rerender();
      }
    });
    addEventListener("pagehide", () => {
      this.flushComposeDraft();
      this.flushAskDrafts();
    });
    // 키 단추는 한 묶음으로 남는 폭을 나눠 쓰고, 터미널 단추는 그 옆에 제 폭으로 선다.
    const keys = h("div", { class: "keys" });
    for (const key of QUICK_KEYS) {
      const btn = key.icon
        ? h("button", { type: "button", title: key.title, "aria-label": key.title }, icon(key.icon), key.caption ? h("span", { "aria-hidden": "true" }, key.caption) : null)
        : h("button", { type: "button", title: key.title }, key.label);
      if (key.touch) btn.classList.add("touch");
      tapOnPress(btn);
      btn.addEventListener("click", () => {
        if (!this.docked) return;
        const input = { text: key.text, keys: key.keys, raw: key.raw };
        if (this.preview.pane === this.docked.paneId) this.preview.applyInput(input);
        void sendInput(this.docked.paneId, input).catch((e: Error) => this.setNote(e.message, "err"));
      });
      keys.append(btn);
    }
    const term = h("button", { type: "button", class: "wide", title: t("터미널 전체 화면 (`)"), "aria-label": t("터미널 전체 화면") }, icon("expand"), h("span", {}, t("터미널")));
    term.addEventListener("click", () => this.docked && this.callbacks.act({ type: "terminal", paneId: this.docked.paneId }));
    this.quick.append(keys, term);

    // 높이를 먼저 맞추고 스킬 목록을 놓는다 — 목록은 입력줄 위의 빈자리를 재서 편다.
    growCompose(this.input);
    // 창 높이(자판이 오르내릴 때), 머리, 입력 묶음(빠른 키·붙인 그림·알림 줄)이 바뀔 때만 다시 잰다.
    let capping = false;
    const watch = new ResizeObserver(() => {
      if (capping) return;
      capping = true;
      // perf-ok: 크기가 바뀐 때 한 번 — 도는 것이 아니다
      requestAnimationFrame(() => {
        capping = false;
        this.capInput();
        if (this.logCache) this.logCache.listTop = -1;
      });
    });
    for (const el of [this.root, this.head, this.dock]) watch.observe(el);
    this.stageKeys.onConvertedFile = (info) => this.callbacks.toast(t("긴 글을 파일로 붙였습니다"), `${info.name} (${fileSize(info.size)})`, "var(--accent)");
    // 모바일 가상 키보드 클립보드 칩 등 paste 이벤트를 거치지 않는 긴 붙여넣기를 DOM 삽입 전에 가로챈다.
    this.input.addEventListener("beforeinput", (e) => {
      if (!this.docked?.agent) return;
      const data = e.data ?? e.dataTransfer?.getData("text/plain") ?? "";
      if (!isLargeText(data)) return;
      e.preventDefault();
      this.attachLargeText(data);
    });
    this.skills = new SkillPicker(this.input, {
      availableHeight: () => (this.input.parentElement?.getBoundingClientRect().top ?? 0) - this.root.getBoundingClientRect().top - 16,
      onPick: (value) => this.setInput(value),
    });
    this.input.addEventListener("input", () => {
      // beforeinput 에서 data 가 비어 통과했거나 분할 붙여넣기로 누적 길이가 임계값을 넘긴 경우의 최종 폴백.
      if (this.docked?.agent && isLargeText(this.input.value)) {
        if (this.attachLargeText(this.input.value)) {
          this.setInput("");
          this.skills.close();
          return;
        }
      }
      this.scheduleComposeDraft();
      this.noteTyping();
      this.skills.update();
    });
    this.input.addEventListener("compositionstart", () => this.noteTyping());
    this.input.addEventListener("compositionupdate", () => this.noteTyping());
    this.input.addEventListener("blur", () => {
      this.flushComposeDraft();
      this.endTyping();
      this.skills.close();
    });
    this.input.addEventListener("keydown", (e) => {
      if (this.skills.onKey(e)) return;
      // 한글을 조합하는 중의 Enter 는 글자를 확정하는 키다.
      if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
      // 화면 자판에는 Shift+Enter 가 없어, 터치 기기에서 지시를 쓸 때는 Enter 가 줄을 바꾸고 보내기는 단추로 한다.
      if (this.docked?.agent && touchFirst.matches) return;
      e.preventDefault();
      void this.submit();
    });
    this.sendBtn.addEventListener("click", () => void this.submit());
    // 파일은 붙여넣거나, 끌어다 놓거나, ＋ 단추로 고른다. 글 붙여넣기는 건드리지 않는다.
    /** 붙여넣거나 끌어다 놓은 것에서 파일만 고른다. 폴더는 읽을 수 없어 빼고, 있었다는 것만 알린다. */
    const carried = (data: DataTransfer | null | undefined): { files: File[]; folder: boolean } => {
      const files: File[] = [];
      let folder = false;
      for (const item of data?.items ?? []) {
        if (item.kind !== "file") continue;
        if (item.webkitGetAsEntry?.()?.isDirectory) folder = true;
        else {
          const file = item.getAsFile();
          if (file) files.push(file);
        }
      }
      return { files, folder };
    };
    const take = (got: { files: File[]; folder: boolean }): void => {
      this.attach(got.files);
      if (got.folder) this.setNote(t("폴더는 붙일 수 없습니다. 파일을 골라 주세요."), "err");
    };
    this.input.addEventListener("paste", (e) => {
      if (!this.docked?.agent) return;
      const got = carried(e.clipboardData);
      if (got.files.length > 0 || got.folder) {
        e.preventDefault();
        take(got);
        return;
      }
      const text = e.clipboardData?.getData("text/plain") ?? "";
      if (!isLargeText(text)) return;
      e.preventDefault();
      this.attachLargeText(text);
    });
    // 에이전트를 골라 둔 상태에서는 입력창에 초점이 없어도 Ctrl+V 로 클립보드의 파일을 바로 붙인다.
    window.addEventListener("paste", (e) => {
      if (!this.docked?.agent || this.dock.hidden || this.covered || document.querySelector("dialog[open]")) return;
      if (e.target === this.input) return;
      if (e.target instanceof HTMLElement && e.target.closest("input, textarea, select, [contenteditable]")) return;
      const got = carried(e.clipboardData);
      if (got.files.length === 0 && !got.folder) return;
      e.preventDefault();
      take(got);
    });
    let dragDepth = 0;
    const clearDrag = (): void => {
      dragDepth = 0;
      this.dock.classList.remove("dragging");
    };
    this.dock.addEventListener("dragenter", (e) => {
      if (!this.docked?.agent || !e.dataTransfer?.types.includes("Files")) return;
      dragDepth += 1;
      this.dock.classList.add("dragging");
    });
    this.dock.addEventListener("dragover", (e) => {
      if (this.docked?.agent && e.dataTransfer?.types.includes("Files")) e.preventDefault();
    });
    this.dock.addEventListener("dragleave", () => {
      if (dragDepth > 0 && (dragDepth -= 1) === 0) this.dock.classList.remove("dragging");
    });
    this.dock.addEventListener("drop", (e) => {
      clearDrag();
      if (!this.docked?.agent) return;
      const got = carried(e.dataTransfer);
      if (got.files.length === 0 && !got.folder) return;
      e.preventDefault();
      take(got);
    });
    const picker = h("input", { type: "file", multiple: "", hidden: "" });
    picker.addEventListener("change", () => {
      this.attach([...(picker.files ?? [])]);
      picker.value = "";
    });
    this.attachBtn.addEventListener("click", () => picker.click());
    this.dock.append(this.quick, this.shotsEl, h("div", { class: "compose" }, this.attachBtn, this.input, this.sendBtn, this.skills.el), picker, this.note);
    this.backBtn.addEventListener("click", () => this.callbacks.act({ type: "back" }));
    this.setDetailWide(stored(DETAIL_WIDE_KEY) === "1", false);
    this.wideBtn.addEventListener("click", () => this.setDetailWide(!this.detailWide));
    this.root.replaceChildren(this.head, this.body, this.dock, this.grip());
    this.preview.el.classList.add("preview");
    this.preview.el.title = t("눌러서 전체 화면");
    this.preview.el.addEventListener("click", () => {
      if (!this.preview.pane || window.getSelection()?.toString()) return;
      // 무대에서는 눌러서 바로 친다(전체 화면은 머리줄 단추). 상태 창 안에서는 전체 화면을 연다.
      if (this.onStage && this.snapshot?.control) this.stageKeys.ime.focus();
      else this.callbacks.act({ type: "terminal", paneId: this.preview.pane });
    });

    // 창 안에서 누르고 있거나 글을 골라 둔 동안에는 다시 그리지 않는다(render 가 미뤄 둔다). 손을 떼거나 고르기를
    // 풀면 그때 최신 상태로 그린다.
    for (const part of [this.head, this.body]) {
      part.addEventListener("pointerdown", () => {
        this.pressing = true;
        this.endScrolling();
      });
    }
    const released = (): void => {
      if (!this.pressing) return;
      this.pressing = false;
      // 뗀 자리의 click 이 먼저 처리된 뒤에 그린다.
      setTimeout(() => this.flushHeld(), 0);
    };
    window.addEventListener("pointerup", released);
    window.addEventListener("pointercancel", released);
    document.addEventListener("selectionchange", () => this.flushHeld());
    this.body.addEventListener("scroll", () => {
      this.noteScrolling();
      this.syncLogWindow();
    }, { passive: true });
    this.body.addEventListener("pointermove", () => this.endScrolling(), { passive: true });
  }

  /** 휠 스크롤 중 28px 마다 바뀌는 :hover 전체 리페인트를 막기 위해 잠시 scrolling 클래스를 단다. */
  private scrolling = false;
  private scrollTimer: ReturnType<typeof setTimeout> | undefined;

  private noteScrolling(): void {
    if (!this.scrolling) {
      this.scrolling = true;
      this.body.classList.add("scrolling");
    }
    clearTimeout(this.scrollTimer);
    this.scrollTimer = setTimeout(() => this.endScrolling(), 140);
  }

  private endScrolling(): void {
    clearTimeout(this.scrollTimer);
    this.scrollTimer = undefined;
    if (!this.scrolling) return;
    this.scrolling = false;
    this.body.classList.remove("scrolling");
  }

  /** 타이핑 직후 스냅샷 다시 그리기를 잠시 미뤄 두는 상태. */
  private typing = false;
  private typingTimer: ReturnType<typeof setTimeout> | undefined;

  private noteTyping(): void {
    this.typing = true;
    clearTimeout(this.typingTimer);
    this.typingTimer = setTimeout(() => this.endTyping(), 450);
  }

  private endTyping(): void {
    if (!this.typing) return;
    this.typing = false;
    clearTimeout(this.typingTimer);
    this.typingTimer = undefined;
    this.flushHeld();
  }

  /** 지금 다시 그리면 사용자가 하던 일이 끊기는지 — 누르는 중이거나, 글을 골라 두었거나, 입력창에 치는 중이다. */
  private interacting(): boolean {
    if (this.pressing || this.typing) return true;
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || !selection.anchorNode) return false;
    return this.head.contains(selection.anchorNode) || this.body.contains(selection.anchorNode);
  }

  private flushHeld(): void {
    if (!this.held || !this.snapshot || this.interacting()) return;
    this.render(this.snapshot, this.selectedId);
  }

  /**
   * 왼쪽 가장자리의 손잡이 — 끌어서 창의 폭을 바꾸고, 두 번 누르면 처음 폭으로 돌린다.
   * 폭은 CSS 변수로만 건네고 위아래 한계는 스타일이 정한다(좁은 화면의 규칙이 그대로 이기도록).
   */
  private grip(): HTMLElement {
    const grip = h("div", { class: "d-grip", title: t("끌어서 폭 조절 · 두 번 눌러 처음 폭으로") });
    const saved = Number(stored(WIDTH_KEY));
    if (saved > 0) this.root.style.setProperty("--detail-w", `${saved}px`);
    let drag: { x: number; width: number; moved: boolean } | null = null;
    let next = 0;
    let frame = 0;
    grip.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      grip.setPointerCapture(e.pointerId);
      drag = { x: e.clientX, width: this.root.getBoundingClientRect().width, moved: false };
      this.root.classList.add("resizing");
    });
    grip.addEventListener("pointermove", (e) => {
      if (!drag) return;
      // 끝까지 늘여 둔 채로 끌면 그 폭에서 이어 끈다 — 늘이기는 풀리고 끈 폭이 새 폭이 된다.
      if (!drag.moved && this.root.classList.contains("wide")) {
        this.root.style.setProperty("--detail-w", `${Math.round(drag.width)}px`);
        this.setDetailWide(false);
      }
      drag.moved = true;
      // 창은 오른쪽에 붙어 있으니 왼쪽으로 끈 만큼 넓어진다.
      next = Math.round(drag.width + drag.x - e.clientX);
      // perf-ok: 상태 창 폭을 끄는 동안만, 포인터 움직임을 한 장으로 모은다
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        this.root.style.setProperty("--detail-w", `${next}px`);
      });
    });
    const end = (): void => {
      if (!drag) return;
      const moved = drag.moved;
      drag = null;
      if (frame) {
        cancelAnimationFrame(frame);
        frame = 0;
        this.root.style.setProperty("--detail-w", `${next}px`);
      }
      this.root.classList.remove("resizing");
      // 누르기만 한 것은 폭을 정한 것이 아니다(두 번 누르기의 되돌림을 덮어쓰지 않게).
      if (!moved) return;
      // 한계에 걸려 실제로 그려진 폭을 적어 둔다 — 끈 거리가 아니라.
      // perf-ok: 끌기를 놓은 뒤 한 번 잰다
      requestAnimationFrame(() => {
        const width = Math.round(this.root.getBoundingClientRect().width);
        this.root.style.setProperty("--detail-w", `${width}px`);
        store(WIDTH_KEY, String(width));
      });
    };
    grip.addEventListener("pointerup", end);
    grip.addEventListener("pointercancel", end);
    grip.addEventListener("lostpointercapture", end);
    grip.addEventListener("dblclick", () => {
      this.root.style.removeProperty("--detail-w");
      store(WIDTH_KEY, null);
      this.setDetailWide(false);
    });
    return grip;
  }

  /**
   * 무대 위쪽 가장자리의 손잡이 — 끌어서 높이를 바꾸고, 두 번 누르면 처음 높이로 돌린다.
   * 높이는 CSS 변수로만 건네고 위아래 한계는 스타일이 정한다(창이 낮아져도 위 막대를 덮지 않게).
   */
  private stageGrip(stage: HTMLElement): HTMLElement {
    const grip = h("div", { class: "s-grip", title: t("끌어서 높이 조절 · 두 번 눌러 처음 높이로") });
    const saved = Number(stored(STAGE_HEIGHT_KEY));
    if (saved > 0) stage.style.setProperty("--stage-h", `${saved}px`);
    let drag: { y: number; height: number; moved: boolean } | null = null;
    let next = 0;
    let frame = 0;
    grip.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      grip.setPointerCapture(e.pointerId);
      drag = { y: e.clientY, height: stage.getBoundingClientRect().height, moved: false };
      stage.classList.add("resizing");
    });
    grip.addEventListener("pointermove", (e) => {
      if (!drag) return;
      // 끝까지 늘여 둔 채로 끌면 그 높이에서 이어 끈다 — 늘이기는 풀리고 끈 높이가 새 높이가 된다.
      if (!drag.moved && stage.classList.contains("tall")) {
        stage.style.setProperty("--stage-h", `${Math.round(drag.height)}px`);
        this.setStageTall(false);
      }
      drag.moved = true;
      // 무대는 아래에 붙어 있으니 위로 끈 만큼 높아진다.
      next = Math.round(drag.height + drag.y - e.clientY);
      // perf-ok: 무대 높이를 끄는 동안만, 포인터 움직임을 한 장으로 모은다
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        stage.style.setProperty("--stage-h", `${next}px`);
      });
    });
    const end = (): void => {
      if (!drag) return;
      const moved = drag.moved;
      drag = null;
      if (frame) {
        cancelAnimationFrame(frame);
        frame = 0;
        stage.style.setProperty("--stage-h", `${next}px`);
      }
      stage.classList.remove("resizing");
      if (!moved) return;
      // 한계에 걸려 실제로 그려진 높이를 적어 둔다 — 끈 거리가 아니라.
      // perf-ok: 끌기를 놓은 뒤 한 번 잰다
      requestAnimationFrame(() => {
        const height = Math.round(stage.getBoundingClientRect().height);
        stage.style.setProperty("--stage-h", `${height}px`);
        store(STAGE_HEIGHT_KEY, String(height));
      });
    };
    grip.addEventListener("pointerup", end);
    grip.addEventListener("pointercancel", end);
    grip.addEventListener("lostpointercapture", end);
    grip.addEventListener("dblclick", () => {
      stage.style.removeProperty("--stage-h");
      store(STAGE_HEIGHT_KEY, null);
      this.setStageTall(false);
    });
    return grip;
  }

  /** 그 pane 의 입력 초안을 적어 두고, 지금 열려 있으면 입력창에도 반영한다. */
  setDraft(paneId: string, text: string): void {
    if (this.docked?.paneId === paneId) this.cancelComposeDraft();
    this.composeDrafts.set(paneId, text);
    if (this.docked?.paneId === paneId) this.setInput(text, false);
  }

  /** 현재 도크의 입력창 초안 저장을 300ms 디바운스한다. */
  private scheduleComposeDraft(): void {
    if (!this.docked) return;
    this.draftDirty = true;
    clearTimeout(this.draftTimer);
    this.draftTimer = setTimeout(() => {
      this.draftTimer = undefined;
      this.flushComposeDraft();
    }, COMPOSE_DRAFT_DEBOUNCE_MS);
  }

  /** 대기 중인 초안 저장 타이머를 취소한다. */
  private cancelComposeDraft(): void {
    if (this.draftTimer !== undefined) {
      clearTimeout(this.draftTimer);
      this.draftTimer = undefined;
    }
    this.draftDirty = false;
  }

  /** 대기 중인 초안 저장 타이머를 취소하고 즉시 동기 저장한다. */
  private flushComposeDraft(force = false): void {
    const pending = this.draftDirty || this.draftTimer !== undefined;
    this.cancelComposeDraft();
    if (!this.docked || (!pending && !force)) return;
    this.composeDrafts.set(this.docked.paneId, this.input.value);
  }

  /** 입력창 글을 바꾸고 높이를 글에 맞춘다. persist 가 true 면 현재 도크의 초안도 즉시 갱신한다. */
  private setInput(text: string, persist = true): void {
    this.input.value = text;
    fitCompose(this.input, true);
    this.capInput();
    if (persist) this.flushComposeDraft(true);
    else this.cancelComposeDraft();
  }

  /**
   * 글 칸이 자랄 수 있는 높이를 창에 남은 자리로 묶는다. 휴대폰에서 자판이 올라오면 창이 낮아지는데, 빠른 키·붙인 그림·긴 글을
   * 합친 입력 묶음이 그보다 커지면 창 밖으로 넘친 보내기 줄이 잘려 보이지도, 음성 도구로 누를 수도 없었다. 넘치는 글은 칸 안에서
   * 스크롤된다. 본문은 그동안 접혀도 된다.
   */
  private capInput(): void {
    if (this.dock.hidden || !this.input.isConnected) return;
    const rest = this.dock.offsetHeight - this.input.offsetHeight;
    // 본문은 다 접혀도 위아래 여백만큼은 남는다.
    const body = getComputedStyle(this.body);
    const folded = parseFloat(body.paddingTop) + parseFloat(body.paddingBottom);
    const room = this.root.clientHeight - this.head.offsetHeight - folded - rest;
    const cap = `${Math.max(MIN_INPUT_PX, Math.min(MAX_INPUT_PX, room))}px`;
    if (this.input.style.maxHeight !== cap) {
      this.input.style.maxHeight = cap;
      fitCompose(this.input, true);
    }
  }

  /** 무대를 놓을 자리가 생겼거나 없어졌다. */
  setStageRoom(room: boolean): void {
    if (room === this.stageRoom) return;
    this.stageRoom = room;
    this.rerender();
  }

  private setStageOff(off: boolean): void {
    this.stageOff = off;
    store(STAGE_OFF_KEY, off ? "1" : null);
    this.rerender();
  }

  /** 상태 창의 가로 끝까지 늘이기를 켜고 끈다. keep 이 false 면 저장하지 않는다. */
  private setDetailWide(on: boolean, keep = true): void {
    this.detailWide = on;
    this.root.classList.toggle("wide", on);
    const label = on ? t("원래 폭으로") : t("가로로 끝까지 늘이기");
    this.wideBtn.title = label;
    this.wideBtn.setAttribute("aria-label", label);
    this.wideBtn.setAttribute("aria-pressed", String(on));
    this.wideBtn.replaceChildren(icon(on ? "narrow" : "wide"));
    if (keep) store(DETAIL_WIDE_KEY, on ? "1" : null);
    if (this.snapshot) this.rerender();
    this.preview.refit();
  }

  /** 터미널 화면을 무대에 띄우는 중인가. */
  private get staged(): boolean {
    return this.stage !== undefined && this.stageRoom && !this.stageOff && !this.detailWide;
  }

  /** 미리보기를 무대에 올리거나 내린다. 글자 크기가 자리마다 달라 칸 눈금을 다시 맞춘다. */
  private syncStage(on: boolean, attention = false): void {
    if (!this.stage) return;
    const was = this.preview.el.parentElement === this.stageBody;
    if (on && !was) this.stageBody.append(this.preview.el);
    else if (!on && was) this.preview.el.remove();
    if (this.stage.hidden === on) this.stage.hidden = !on;
    // 보기 전용이면 무대에서도 눌러서 전체 화면이다 — 커서 모양도 그대로 둔다.
    this.stage.classList.toggle("typable", Boolean(this.snapshot?.control));
    this.stage.classList.toggle("blocked", on && attention);
    if (on !== this.onStage) {
      this.onStage = on;
      this.preview.el.title = on && this.snapshot?.control ? t("눌러서 입력") : t("눌러서 전체 화면");
      if (!on) this.releaseStage();
      this.preview.refit();
    }
  }

  private onStage = false;

  setCovered(covered: boolean): void {
    if (covered === this.covered) return;
    this.covered = covered;
    if (covered) this.preview.stop();
    else if (this.snapshot) this.render(this.snapshot, this.selectedId, true);
  }

  /** 머리나 본문의 무언가를 누르고 있는 중인지(pointerdown 과 pointerup 사이). */
  private pressing = false;
  /** 사용자가 하던 일을 끊지 않으려고 다시 그리기를 미뤄 두었다. */
  private held = false;

  /** 지금 상태 창 본문의 세로 스크롤 위치(px). 이전 가기 이력에 함께 적어 둔다. */
  get scrollTop(): number {
    return this.body.scrollTop;
  }

  /** 다음 대상 전환 때 복원할 본문 스크롤 위치를 미리 넘겨 둔다. */
  prepareScroll(top: number | undefined): void {
    this.restoreScrollTop = top ?? null;
  }

  /** 돌아갈 이전 화면 이름을 받아 뒤로 가기 단추를 보이거나 숨긴다. null 이면 숨긴다. */
  setBack(label: string | null): void {
    this.backBtn.hidden = label === null;
    if (label !== null) {
      const text = t("이전 — {name}", { name: label });
      if (this.backBtn.title !== text) {
        this.backBtn.title = text;
        this.backBtn.setAttribute("aria-label", text);
      }
    }
  }

  focusComposer(): boolean {
    if (!this.docked) return false;
    this.input.focus();
    return true;
  }

  /** 15초마다 경과 시간 문구("3분 전")만 제자리에서 갱신한다 — 본문 전체를 다시 짓고 리플로우하지 않게. */
  refreshAges(): void {
    if (this.root.hidden || !this.selectedId || !this.snapshot) return;
    const agent = this.snapshot.agents.find((a) => a.id === this.selectedId);
    if (agent) {
      if (this.statusCache) {
        const next = statusAge(agent);
        if (this.statusCache.age.textContent !== next) this.statusCache.age.textContent = next;
      }
      if (this.reviewCache && agent.review) {
        const next = this.aged(agent.review, this.reviewCache.note);
        if (this.reviewCache.sub.textContent !== next) this.reviewCache.sub.textContent = next;
      }
      if (this.artifactCache && agent.artifact) {
        const next = this.aged(agent.artifact, this.artifactCache.note);
        if (this.artifactCache.sub.textContent !== next) this.artifactCache.sub.textContent = next;
      }
      if (this.docCache && agent.doc) {
        const next = this.aged(agent.doc, this.docCache.note);
        if (this.docCache.sub.textContent !== next) this.docCache.sub.textContent = next;
      }
      return;
    }
    if (this.houseAges.length > 0) {
      const byId = new Map(this.snapshot.agents.map((a) => [a.id, a]));
      for (const item of this.houseAges) {
        const a = byId.get(item.agentId);
        if (!a) continue;
        const next = `${a.seen ? t("확인함") : STATUS_LABEL[a.status]} · ${statusAge(a)}`;
        if (item.el.textContent !== next) item.el.textContent = next;
      }
    }
  }

  /** 본문 DOM 을 실제로 고치기 직전에만 스크롤 위치와 기준 요소(pinPoint)를 한 번 잰다. */
  private ensurePinned(): void {
    const ctx = this.pendingScroll;
    if (!ctx || !ctx.same || ctx.captured) return;
    const top = this.body.scrollTop;
    const pin = this.logPin ?? this.pinPoint();
    this.logPin = null;
    ctx.captured = { top, pin };
  }

  /** 창이 덮인 동안 온 스냅샷: 그리지 않고 들고만 있되, 보낸 지시가 닿았는지는 이어서 살핀다. */
  hold(snapshot: WorldSnapshot): void {
    this.snapshot = snapshot;
    this.confirmDeliveries(snapshot);
  }

  /** force: 사용자가 창 안에서 한 일(펼치기, 보내기)에 따른 다시 그리기 — 미루지 않는다. */
  render(snapshot: WorldSnapshot, selectedId: string | null, force = false): void {
    // 창은 스냅샷마다 머리와 본문을 새로 짓는다. 사용자가 그 안의 글을 골라 두었거나 단추를 누르는 중이면, 다시 지으면
    // 고른 것이 풀리고 누르던 단추가 발밑에서 바뀌어 클릭이 사라진다. 같은 대상을 보고 있는 동안에는 미뤄 둔다.
    if (!force && selectedId === this.selectedId && !this.root.hidden && this.interacting()) {
      this.snapshot = snapshot;
      this.held = true;
      return;
    }
    this.held = false;

    // 스냅샷에서 에이전트가 실제로 사라졌을 때만 Set 을 만들어 스킬 캐시를 정리한다.
    const prevSkillIds = this.lastSkillAgentIds;
    let agentsChanged = prevSkillIds.length !== snapshot.agents.length;
    if (!agentsChanged) {
      for (let i = 0; i < prevSkillIds.length; i += 1) {
        if (prevSkillIds[i] !== snapshot.agents[i]!.id) {
          agentsChanged = true;
          break;
        }
      }
    }
    if (agentsChanged) {
      const liveIds = new Set<string>();
      const nextIds: string[] = [];
      for (let i = 0; i < snapshot.agents.length; i += 1) {
        const id = snapshot.agents[i]!.id;
        liveIds.add(id);
        nextIds.push(id);
      }
      if (prevSkillIds.some((id) => !liveIds.has(id))) pruneSkillCache(liveIds);
      this.lastSkillAgentIds = nextIds;
    }
    // 내려간 질문 카드의 초안과 사라진 주민의 보관 첨부를 정리한다.
    this.pruneAskDrafts(snapshot);
    this.pruneShots(snapshot);

    const agent = selectedId ? snapshot.agents.find((a) => a.id === selectedId) : undefined;
    const agentRepo = agent ? inRepo(agent, snapshot) : false;
    const pane = !agent && selectedId ? snapshot.panes.find((p) => p.id === selectedId) : undefined;
    const ws = selectedId?.startsWith("ws:") ? snapshot.workspaces.find((w) => workspaceKey(w.id) === selectedId) : undefined;
    const paneWs = pane ? snapshot.workspaces.find((w) => w.id === pane.workspaceId) : undefined;
    const paneTab = pane ? snapshot.tabs.find((tb) => tb.id === pane.tabId) : undefined;
    const houseRefs = ws
      ? [
          ws,
          ...snapshot.agents.filter((a) => a.workspaceId === ws.id),
          ...snapshot.panes.filter((p) => p.workspaceId === ws.id),
          ...snapshot.tabs.filter((tb) => tb.workspaceId === ws.id),
          ...(ws.worktree?.repoKey ? snapshot.workspaces.filter((w) => w.id !== ws.id && w.worktree?.repoKey === ws.worktree?.repoKey) : []),
        ]
      : undefined;
    const stopping = Boolean(agent?.paneId && this.stopping.has(agent.paneId));

    // 다른 에이전트만 바뀌어 온 스냅샷 패치에서는 고른 대상의 참조가 그대로다 — DOM 읽기와 재구축을 통째로 건너뛴다.
    const prev = this.lastRender;
    if (
      !force &&
      selectedId !== null &&
      selectedId === this.selectedId &&
      !this.root.hidden &&
      prev &&
      prev.id === selectedId &&
      prev.control === snapshot.control &&
      prev.staged === this.staged &&
      prev.covered === this.covered &&
      prev.asleep === this.asleep &&
      prev.stopping === stopping &&
      prev.projects === snapshot.projects &&
      ((agent !== undefined && prev.agent === agent && prev.inRepo === agentRepo) ||
        (pane !== undefined && prev.pane === pane && prev.ws === paneWs && prev.tab === paneTab) ||
        (ws !== undefined && prev.ws === ws && prev.houseRefs !== undefined && houseRefs !== undefined && prev.houseRefs.length === houseRefs.length && prev.houseRefs.every((r, i) => r === houseRefs[i])))
    ) {
      this.snapshot = snapshot;
      this.confirmDeliveries(snapshot);
      return;
    }

    const sameTarget = selectedId === this.selectedId;
    this.pendingScroll = { same: sameTarget };
    if (!sameTarget) {
      cancelReplyAwait(this);
      this.open.prompt = this.open.screen = false;
      this.open.reply = true;
      this.logOpen = null;
      this.logPin = null;
      this.logText.clear();
      this.stuckWatch.disconnect();
      this.logMoreWatch.disconnect();
      clearTimeout(this.logSearchTimer);
      this.logSearchTimer = undefined;
      this.logFilter.query = "";
      this.logSearchOpen = false;
      this.logLive = [];
      this.logLiveRev += 1;
      this.logLastRecent = null;
      this.logOlder = [];
      this.logOlderFiltered = undefined;
      this.logCursor = null;
      this.logHasMore = true;
      this.logLoading = false;
      this.logLoadError = null;
      this.logEpoch += 1;
      this.logAutoFills = 0;
      this.logAutoPaused = false;
      this.logDetailHeight = 0;
      this.logWindow = null;
      this.projectCache =
        this.statusCache =
        this.nowCache =
        this.factsCache =
        this.actionsCache =
        this.reviewCache =
        this.artifactCache =
        this.docCache =
        this.logCache =
        this.asked =
        this.askFormed =
        this.commandCache =
        this.queuedCache =
        this.screened =
        this.shellCache =
        this.houseCache =
          undefined;
    }
    this.houseAges = [];
    this.snapshot = snapshot;
    this.selectedId = selectedId;

    const prevPreviewParent = this.preview.el.parentElement;
    const prevPreviewPane = this.preview.pane;

    let wantPreview: string | null = null;
    if (agent) wantPreview = this.renderAgent(agent);
    else if (pane) wantPreview = this.renderShell(pane);
    else if (ws) this.renderHouse(ws);
    else {
      this.root.hidden = true;
      this.lastRender = null;
      this.pendingScroll = null;
      this.projectCache = undefined;
      cancelReplyAwait(this);
      if (this.headTile) setLogoActive(this.headTile, false);
      this.headKey = "";
      this.headTile = undefined;
      this.headTitle = undefined;
      this.headSub = undefined;
      if (this.head.hasChildNodes()) this.head.replaceChildren();
      if (this.body.hasChildNodes()) this.body.replaceChildren();
      this.sectionOf.prompt = this.sectionOf.reply = undefined;
      this.setDock(null);
      this.skills.setAgent(null);
      this.preview.clear();
      this.syncStage(false);
      this.confirmDeliveries(snapshot);
      return;
    }
    this.lastRender = {
      id: selectedId!,
      agent,
      pane,
      ws: pane ? paneWs : ws,
      tab: paneTab,
      houseRefs,
      inRepo: agentRepo,
      projects: snapshot.projects,
      control: snapshot.control,
      staged: this.staged,
      covered: this.covered,
      asleep: this.asleep,
      stopping,
    };

    // 확인 필요일 때 무대가 없으면 질문 카드가 미리보기를 제 안에 품는다 — 답하는 단추 곁에 있어야 한다. 무대가 있으면
    // 화면은 무대에 남는다: 거기서 바로 답을 칠 수 있고, 치던 중에 질문이 떠도 화면과 초점이 옮겨 가지 않는다.
    const stageAttention = Boolean(
      agent && (agent.status === "blocked" || agent.plan !== undefined || (agent.artifact !== undefined && !agent.artifactReport && !agent.artifactAnswered)),
    );
    this.syncStage(this.staged && wantPreview !== null && !this.body.contains(this.preview.el), stageAttention);
    if (this.root.hidden) this.root.hidden = false;

    const scroll = this.pendingScroll;
    this.pendingScroll = null;
    if (!sameTarget) {
      this.body.scrollTop = this.restoreScrollTop ?? 0;
      this.restoreScrollTop = null;
    } else if (scroll?.captured) {
      this.body.scrollTop = scroll.captured.top;
      const pin = scroll.captured.pin;
      if (pin) {
        const el = pin.node?.isConnected ? pin.node : this.findPinnedEl(pin.key);
        if (el) this.body.scrollTop += el.getBoundingClientRect().top - pin.top;
      }
    }
    // 접기를 눌렀으면 접힌 그 줄이 보이는 자리로 돌아간다 — 긴 원문의 끝에서 접어도 길을 잃지 않게.
    if (this.logReveal?.isConnected) this.logReveal.scrollIntoView({ block: "nearest" });
    this.logReveal = null;
    this.logPin = null;

    if (this.logCache) this.logCache.listTop = -1;

    // 에이전트의 미리보기는 상태줄을 접지 않고 보여 준다. 확인 필요일 때도 같다 — 질문 카드는 입력창 위에 떠 상태줄이
    // 그대로 남고, 입력창을 대신해 뜨는 대화상자는 footerStart 가 입력창 모양이 아니라고 보고 평소대로 접는다.
    const fitFooter = agent !== undefined;
    if (fitFooter !== this.preview.fitFooter) {
      this.preview.fitFooter = fitFooter;
      this.preview.redraw();
    }
    // 보는 pane 이 바뀌면 치던 것을 놓는다 — 다음 키가 방금 고른 다른 주민에게 가지 않게.
    if (wantPreview !== this.preview.pane) this.releaseStage();
    if (wantPreview && !this.covered && !this.asleep) this.preview.start(wantPreview);
    else if (!wantPreview) this.preview.clear();
    else this.preview.stop();
    // 미리보기 노드가 다른 자리로 옮겨 붙었거나 pane 이 바뀐 때만 스크롤을 되살린다 — 안 그러면 매초 강제 리플로우가 난다.
    if (this.preview.el.parentElement !== prevPreviewParent || wantPreview !== prevPreviewPane) this.preview.restoreScroll();

    const control = snapshot.control;
    if (agent?.paneId && control) this.setDock({ paneId: agent.paneId, agent: true });
    else if (pane && control) this.setDock({ paneId: pane.id, agent: false });
    else this.setDock(null);
    this.skills.setAgent(agent?.paneId && control && supportsSkills(agent.vendor) ? agent.id : null);
    this.confirmDeliveries(snapshot);
  }

  // ── 도크 ───────────────────────────────────────────────────────────────────────────────────

  private setDock(target: { paneId: string; agent: boolean } | null): void {
    const prev = this.docked;
    const same = target?.paneId === prev?.paneId && target?.agent === prev?.agent;
    if (!same) {
      if (prev) this.flushComposeDraft(true);
      else this.cancelComposeDraft();
    }
    this.docked = target;
    this.dock.hidden = target === null;
    this.attachBtn.hidden = !target?.agent;
    if (same) return;
    this.skills.close();
    this.shotDlg?.dlg.close();
    if (prev?.agent) this.touchShotPane(prev.paneId, this.shots);
    if (target?.agent) {
      const saved = this.shotsByPane.get(target.paneId);
      if (saved && saved.length > 0) {
        this.touchShotPane(target.paneId, saved);
        this.shots = saved;
      } else {
        this.shots = [];
      }
    } else {
      this.shots = [];
    }
    this.renderShots();
    this.setNote("", "");
    if (!target) {
      this.setInput("", false);
      return;
    }
    const touch = target.agent && touchFirst.matches;
    this.input.placeholder = !target.agent ? t("Enter 실행") : touch ? t("Enter 줄바꿈 · 보내기 단추로 전송") : t("Enter 전송 · Shift+Enter 줄바꿈");
    this.input.enterKeyHint = touch ? "enter" : target.agent ? "send" : "go";
    this.syncSendBtn();
    this.setInput(this.composeDrafts.get(target.paneId) ?? "", false);
  }

  /** 보내는 단추는 지금 보는 주민의 것이다 — 보내는 중이거나 실패한 첨부가 남아 있으면 잠근다. */
  private syncSendBtn(): void {
    const target = this.docked;
    if (!target) return;
    const sending = this.sending.has(target.paneId);
    const hasFailed = target.agent && this.shots.some((s) => Boolean(s.error));
    this.sendBtn.disabled = sending || hasFailed;
    this.sendBtn.title = hasFailed ? t("올리지 못한 파일이 있습니다. 다시 시도하거나 뺀 뒤 보내 주세요.") : "";
    this.sendBtn.textContent = sending ? t("보내는 중…") : target.agent ? t("보내기") : t("실행");
  }

  /** 입력창 아래에 남겨 둘 말(고쳐야 할 것). 잘 됐다는 확인은 여기 두지 않고 알림으로 띄운다 — 자리를 계속 차지하지 않게. */
  private setNote(text: string, tone: "" | "err" | "wait"): void {
    // 받은 흔적이 없다는 경고는 스냅샷마다 다시 온다 — 같은 말이면 DOM 을 건드리지 않는다.
    if (this.note.textContent === text && this.note.dataset.tone === tone && this.note.hidden === (text === "")) return;
    this.note.textContent = text;
    this.note.dataset.tone = tone;
    this.note.hidden = text === "";
  }

  /** 첨부 칩의 Object URL·File 참조와 열려 있는 확대 모달을 안전하게 해제한다. */
  private disposeShots(list: readonly Shot[]): void {
    for (const shot of list) {
      shot.dropped = true;
      shot.file = undefined;
      if (shot.url) {
        if (this.shotDlg?.url === shot.url) this.shotDlg.dlg.close();
        URL.revokeObjectURL(shot.url);
        shot.url = undefined;
      }
    }
  }

  /** paneId 의 첨부 목록을 최근 사용 순(LRU)으로 갱신하고, 상한(3주민)을 넘으면 가장 오래된 주민을 퇴출한다. */
  private touchShotPane(paneId: string, list: Shot[]): void {
    this.shotsByPane.delete(paneId);
    if (list.length === 0) return;
    this.shotsByPane.set(paneId, list);
    while (this.shotsByPane.size > MAX_SHOT_PANES) {
      const oldest = this.shotsByPane.keys().next().value;
      if (oldest === undefined || oldest === paneId) break;
      const evicted = this.shotsByPane.get(oldest);
      this.shotsByPane.delete(oldest);
      if (evicted) this.disposeShots(evicted);
    }
  }

  /** 스냅샷에서 사라진 paneId 의 보관 첨부를 정리하고 Object URL 을 해제한다. */
  private pruneShots(snapshot: WorldSnapshot): void {
    if (this.shotsByPane.size === 0) return;
    for (const [paneId, list] of [...this.shotsByPane.entries()]) {
      const live = snapshot.agents.some((a) => a.paneId === paneId);
      if (live) continue;
      this.shotsByPane.delete(paneId);
      this.disposeShots(list);
      if (this.docked?.paneId === paneId && this.docked.agent) {
        this.shots = [];
        this.renderShots();
        this.syncSendBtn();
      }
    }
    if (this.shotsByPane.size === 0) this.pasteSeq = 0;
  }

  /** 첨부 칩 하나의 상태 클래스·오류 말풍선·다시 시도 단추를 최신 상태로 맞춘다. */
  private syncShotEl(shot: Shot): void {
    shot.el.classList.toggle("busy", shot.uploading);
    shot.el.classList.toggle("failed", Boolean(shot.error));
    shot.el.title = shot.error ?? "";
    shot.retryBtn.hidden = !shot.error;
    shot.retryBtn.disabled = shot.uploading || !shot.file;
    shot.retryBtn.title = shot.error ? t("다시 시도 — {reason}", { reason: shot.error }) : t("다시 시도");
  }

  /** 현재 보고 있는 주민의 첨부 목록(this.shots)을 DOM 에 반영한다. */
  private renderShots(): void {
    for (const shot of this.shots) this.syncShotEl(shot);
    this.shotsEl.replaceChildren(...this.shots.map((s) => s.el));
    this.shotsEl.hidden = this.shots.length === 0;
  }

  /** 긴 글을 `.txt` 파일로 만들어 자동 첨부하고 토스트로 알린다. */
  private attachLargeText(text: string): boolean {
    if (!this.docked?.agent || !isLargeText(text)) return false;
    const file = new File([text], `pasted-${++this.pasteSeq}.txt`, { type: "text/plain" });
    if (!this.attach([file])) return false;
    this.callbacks.toast(t("긴 글을 파일로 붙였습니다"), `${file.name} (${fileSize(file.size)})`, "var(--accent)");
    return true;
  }

  /** 파일을 서버에 맡기고 입력창 위에 작게 보여 준다 — 이미지는 그림으로, 그 밖의 파일은 이름과 크기로. 올라가는 동안에도 글은 계속 칠 수 있다. */
  private attach(files: File[]): boolean {
    const target = this.docked;
    if (!target?.agent) return false;
    const paneId = target.paneId;
    let attached = false;
    for (const file of files) {
      const image = SHOT_TYPES.has(file.type);
      if (file.size === 0) {
        this.setNote(t("빈 파일은 붙일 수 없습니다."), "err");
        continue;
      }
      if (file.size > (image ? MAX_SHOT_BYTES : MAX_FILE_BYTES)) {
        this.setNote(image ? t("이미지가 너무 큽니다(최대 {n}MB).", { n: MAX_SHOT_BYTES / 1024 / 1024 }) : t("파일이 너무 큽니다(최대 {n}MB).", { n: MAX_FILE_BYTES / 1024 / 1024 }), "err");
        continue;
      }
      if (this.shots.length >= MAX_SHOTS) {
        this.setNote(t("파일은 한 번에 {n}개까지 붙일 수 있습니다.", { n: MAX_SHOTS }), "err");
        break;
      }
      attached = true;
      const url = image ? URL.createObjectURL(file) : undefined;
      const remove = h("button", { class: "shot-del", type: "button", title: image ? t("이미지 빼기") : t("파일 빼기"), "aria-label": image ? t("이미지 빼기") : t("파일 빼기") }, icon("close"));
      const retryBtn = h(
        "button",
        { class: "shot-retry", type: "button", hidden: "", title: t("다시 시도"), "aria-label": t("다시 시도") },
        icon("refresh"),
        h("span", {}, t("다시 시도")),
      );
      let face: HTMLElement;
      if (url) {
        face = h("button", { class: "shot-open", type: "button", title: t("눌러서 크게 보기"), "aria-label": t("붙인 이미지 크게 보기") }, h("img", { src: url, alt: t("붙인 이미지") }));
        face.addEventListener("click", () => {
          if (shot.url) this.openShotPreview(shot.url);
        });
      } else {
        // 긴 이름은 앞을 줄이고 확장자를 남긴다 — 무슨 파일인지는 끝에서 갈린다.
        const dot = file.name.lastIndexOf(".");
        const ext = dot > 0 && file.name.length - dot <= 9 ? file.name.slice(dot) : "";
        face = h(
          "div",
          { class: "shot-file", title: file.name },
          icon("file"),
          h("span", { class: "shot-name" }, h("span", { class: "shot-stem" }, file.name.slice(0, file.name.length - ext.length)), ext && h("span", { class: "shot-ext" }, ext)),
          h("span", { class: "shot-size" }, fileSize(file.size)),
        );
      }
      const shot: Shot = {
        url,
        file,
        name: file.name,
        uploading: true,
        el: h("div", { class: url ? "shot busy" : "shot file busy" }, face, retryBtn, remove),
        retryBtn,
      };
      remove.addEventListener("click", () => this.dropShot(paneId, shot));
      retryBtn.addEventListener("click", () => this.retryShot(paneId, shot));
      this.shots.push(shot);
      this.touchShotPane(paneId, this.shots);
      this.renderShots();
      // 두 줄을 넘겨 굴러가는 칸이면 방금 붙인 것이 보이게 한다.
      this.shotsEl.scrollTop = this.shotsEl.scrollHeight;
      this.uploadShot(paneId, shot);
    }
    if (attached) this.input.focus();
    return attached;
  }

  /** 지정 paneId 의 첨부 파일 업로드를 실행하고, 다른 주민으로 옮겨 갔어도 원래 주민의 Shot 만 갱신한다. */
  private uploadShot(paneId: string, shot: Shot): void {
    const file = shot.file;
    if (!file || shot.dropped) return;
    shot.uploading = true;
    shot.error = undefined;
    this.syncShotEl(shot);
    if (this.docked?.paneId === paneId && this.docked.agent) this.syncSendBtn();
    uploadFile(paneId, file, shot.name).then(
      (id) => {
        if (shot.dropped) return;
        shot.id = id;
        shot.uploading = false;
        shot.error = undefined;
        shot.file = undefined;
        this.syncShotEl(shot);
        if (this.docked?.paneId === paneId && this.docked.agent) {
          this.renderShots();
          this.syncSendBtn();
          if (this.note.dataset.tone === "wait" && !this.shots.some((s) => !s.id)) this.setNote("", "");
        }
      },
      (e: Error) => {
        if (shot.dropped) return;
        const message = e.message || t("파일을 올리지 못했습니다.");
        shot.id = undefined;
        shot.uploading = false;
        shot.error = message;
        this.syncShotEl(shot);
        if (this.docked?.paneId === paneId && this.docked.agent) {
          this.renderShots();
          this.syncSendBtn();
          this.setNote(message, "err");
        }
      },
    );
  }

  /** 실패한 첨부 칩을 보관된 File 로 다시 올린다. */
  private retryShot(paneId: string, shot: Shot): void {
    if (shot.dropped || shot.uploading || !shot.file) return;
    if (this.docked?.paneId === paneId && this.docked.agent && this.note.dataset.tone === "err") this.setNote("", "");
    this.uploadShot(paneId, shot);
  }

  /** 첨부 칩 하나를 빼고 Object URL·File 참조를 해제한다. */
  private dropShot(paneId: string, shot: Shot): void {
    this.disposeShots([shot]);
    const list = this.shotsByPane.get(paneId);
    if (list) {
      const next = list.filter((s) => s !== shot);
      if (next.length === 0) this.shotsByPane.delete(paneId);
      else this.shotsByPane.set(paneId, next);
      if (this.docked?.paneId === paneId && this.docked.agent) this.shots = next;
    } else if (this.docked?.paneId === paneId && this.docked.agent) {
      this.shots = this.shots.filter((s) => s !== shot);
    }
    if (this.shotsByPane.size === 0) this.pasteSeq = 0;
    if (this.docked?.paneId === paneId && this.docked.agent) {
      this.renderShots();
      this.syncSendBtn();
      if (!this.shots.some((s) => Boolean(s.error)) && this.note.textContent === t("올리지 못한 파일이 있습니다. 다시 시도하거나 뺀 뒤 보내 주세요.")) {
        this.setNote("", "");
      }
    }
  }

  /** 붙인 이미지 썸네일을 눌러 원본 비율로 크게 본다. */
  private openShotPreview(url: string): void {
    this.shotDlg?.dlg.close();
    const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const close = h("button", { class: "btn icon", type: "button", title: t("닫기"), "aria-label": t("닫기") }, icon("close"));
    const dlg = h(
      "dialog",
      { class: "dlg shot-dlg", "aria-label": t("붙인 이미지 크게 보기") },
      h("header", {}, h("b", {}, t("붙인 이미지")), close),
      h("div", { class: "shot-stage" }, h("img", { src: url, alt: t("붙인 이미지") })),
    );
    close.addEventListener("click", () => dlg.close());
    dlg.addEventListener("click", (e) => {
      if (e.target !== dlg) return;
      const box = dlg.getBoundingClientRect();
      if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) dlg.close();
    });
    dlg.addEventListener("keydown", (e) => e.stopPropagation());
    dlg.addEventListener("close", () => {
      if (this.shotDlg?.dlg === dlg) this.shotDlg = null;
      dlg.remove();
      if (prevFocus?.isConnected) prevFocus.focus({ preventScroll: true });
    });
    this.shotDlg = { dlg, url };
    document.body.append(dlg);
    dlg.showModal();
    close.focus();
  }

  private clearShots(): void {
    const paneId = this.docked?.agent ? this.docked.paneId : undefined;
    if (paneId) {
      this.clearShotsFor(paneId);
      return;
    }
    this.shotDlg?.dlg.close();
    this.disposeShots(this.shots);
    this.shots = [];
    if (this.shotsByPane.size === 0) this.pasteSeq = 0;
    this.renderShots();
  }

  /** 지정 paneId 의 첨부(또는 보낸 몫 only)를 정리하고 Object URL 을 해제한다. */
  private clearShotsFor(paneId: string, only?: readonly Shot[]): void {
    const list = this.shotsByPane.get(paneId);
    if (!list || list.length === 0) {
      if (this.docked?.paneId === paneId && this.docked.agent) {
        this.shots = [];
        this.renderShots();
        this.syncSendBtn();
      }
      return;
    }
    if (only) {
      const dropSet = new Set(only);
      const toDrop = list.filter((s) => dropSet.has(s));
      const keep = list.filter((s) => !dropSet.has(s));
      this.disposeShots(toDrop);
      if (keep.length === 0) this.shotsByPane.delete(paneId);
      else this.shotsByPane.set(paneId, keep);
      if (this.docked?.paneId === paneId && this.docked.agent) {
        this.shots = keep;
        this.renderShots();
        this.syncSendBtn();
      }
    } else {
      this.disposeShots(list);
      this.shotsByPane.delete(paneId);
      if (this.docked?.paneId === paneId && this.docked.agent) {
        this.shots = [];
        this.renderShots();
        this.syncSendBtn();
      }
    }
    if (this.shotsByPane.size === 0) this.pasteSeq = 0;
  }

  private async submit(): Promise<void> {
    const target = this.docked;
    const text = this.input.value;
    const shots = target?.agent ? [...this.shots] : [];
    if (!target || (!text.trim() && shots.length === 0) || this.sending.has(target.paneId)) return;
    if (shots.some((s) => Boolean(s.error))) {
      this.setNote(t("올리지 못한 파일이 있습니다. 다시 시도하거나 뺀 뒤 보내 주세요."), "err");
      return;
    }
    if (shots.some((s) => !s.id)) {
      this.setNote(t("파일을 올리는 중입니다. 잠시 뒤에 다시 보내 주세요."), "wait");
      return;
    }
    this.flushComposeDraft();
    this.sending.add(target.paneId);
    this.syncSendBtn();
    // 보내는 동안 새 스냅샷이 오면 화면을 다시 그리면서 docked 가 새 객체로 바뀐다. 같은 대상인지는 값으로 견준다 —
    // 객체로 견주면 그때마다 "다른 대상"이 되어, 보낸 글이 입력창에 남는다.
    const still = (): boolean => this.docked?.paneId === target.paneId && this.docked.agent === target.agent;
    const was = this.snapshot?.agents.find((a) => a.paneId === target.paneId);
    const pane = this.snapshot?.panes.find((p) => p.id === target.paneId);
    try {
      if (target.agent) {
        // 보내기 전의 모습(was)을 먼저 잡아 둔다. 서버는 글이 입력창을 떠난 것까지 보고 답하므로, 그 사이에 온 스냅샷에 이미 새 행이
        // 실려 있으면 "앞의 것"이 방금 보낸 것이 되어 끝내 받은 줄 모른다.
        const res = await post<{ convertedFile?: boolean }>("/api/prompt", { paneId: target.paneId, text, ...(shots.length ? { files: shots.map((s) => s.id) } : {}) });
        this.sent.set(target.paneId, { text: res.convertedFile ? "" : text, at: Date.now(), before: was?.lastPrompt, beforeCommand: was?.lastCommandAt, beforeStatus: was?.status });
        // 전송 중 다른 주민으로 옮겨 갔더라도 보낸 첨부는 원래 주민 목록에서 정리하고 Object URL 을 해제한다.
        if (shots.length > 0) this.clearShotsFor(target.paneId, shots);
        if (still()) this.setNote("", "");
      } else {
        await sendInput(target.paneId, { text, keys: ["enter"] });
        if (still()) {
          this.setNote("", "");
          this.open.screen = true;
        }
      }
      // 보내는 사이에 이어서 친 글이 있으면 그것은 남긴다. 전송 중 다른 세션으로 옮겼더라도 보낸 몫은 초안에서 덜어 낸다.
      if (still()) this.setInput(remainingAfterSubmit(this.input.value, text));
      else this.composeDrafts.consumeSent(target.paneId, text);
    } catch (e) {
      const blocked = e instanceof ApiError && e.code === "agent_blocked";
      const message = blocked ? t("에이전트가 질문에 대한 답을 기다리는 중입니다. 화면의 선택지를 위 키로 먼저 눌러 주세요.") : (e as Error).message;
      if (!still()) {
        // 그새 다른 주민으로 옮겼다. 지금 보는 칸은 건드리지 않고 알림으로 알린다 — 적은 글은 그 주민의 초안에 남아 있다.
        const id = was?.id ?? target.paneId;
        const name = was?.title ?? pane?.label ?? pane?.title ?? target.paneId;
        this.callbacks.toast(t("{name}에게 보내지 못했습니다", { name }), message, "var(--blocked)", () => this.callbacks.act({ type: "select", id }));
      } else {
        this.setNote(message, "err");
        if (blocked) this.open.screen = true;
        else if (e instanceof ApiError && (e.code === "image_not_attached" || e.code === "prompt_unconfirmed" || e.code === "composer_draft")) this.open.screen = true;
      }
    } finally {
      this.sending.delete(target.paneId);
      this.syncSendBtn();
      if (this.snapshot) this.render(this.snapshot, this.selectedId, true);
    }
  }

  /** 외부 창(줄댓글·아티팩트·리뷰 보고)에서 `/api/prompt` 로 보낸 지시도 같은 로그 기반 수신 확인을 탄다. */
  trackSent(paneId: string, text: string, before?: AgentView): void {
    this.sent.set(paneId, { text, at: Date.now(), before: before?.lastPrompt, beforeCommand: before?.lastCommandAt, beforeStatus: before?.status });
    if (this.docked?.paneId === paneId) this.setNote("", "");
    const cur = this.snapshot?.agents.find((a) => a.paneId === paneId);
    if (cur) this.confirmDelivery(cur);
  }

  /** 받은 흔적을 기다리는 지시를 모두 살핀다. 기다리는 것이 없으면 하는 일이 없다. */
  private confirmDeliveries(snapshot: WorldSnapshot): void {
    if (this.sent.size === 0) return;
    for (const [paneId, sent] of this.sent) {
      const a = snapshot.agents.find((x) => x.paneId === paneId);
      if (!a || (this.docked?.paneId !== paneId && Date.now() - sent.at > SENT_KEEP_MS)) this.sent.delete(paneId);
      else this.confirmDelivery(a);
    }
  }

  /** 보낸 말이 실제로 들어갔는지는 herdr 의 응답이 아니라 로그에 찍힌 사용자 턴으로 확인한다. */
  private confirmDelivery(a: AgentView): void {
    const paneId = a.paneId;
    const sent = paneId === undefined ? undefined : this.sent.get(paneId);
    if (!paneId || !sent) return;
    // 입력창 아래의 말은 지금 보는 주민의 것이다.
    const here = this.docked?.paneId === paneId;
    // 이미지를 붙여 보내면 로그의 사용자 턴 앞에 [Image #N] 표시가 붙고, 그 밖의 파일은 경로가 글 뒤에 실린다. 글 없이 파일만
    // 보냈으면 턴이 바뀐 것으로 안다.
    const bare = (v: string): string => norm(v.replace(/^(\[Image #\d+\]\s*)+/, ""));
    const stripAgyPrefix = (v: string): string => v.replace(/^\s*\/(?:plan|twin)\s+(?=\S)/, "");
    const logged = a.lastPrompt ? bare(a.vendor === "agy" ? stripAgyPrefix(a.lastPrompt) : a.lastPrompt) : undefined;
    // AGY 는 플랜 모드(`/plan `)나 Twin 모드(`/twin `) 접두사를 떼고 견준다 — 서버가 `/twin ` 을 붙여 보냈어도 원문과 맞는다.
    const said = a.vendor === "agy" ? stripAgyPrefix(sent.text) : sent.text;
    const want = norm(said).slice(0, 32);
    // 일하는 중에 보낸 지시는 줄에 섰다가 나중에 들어간다 — 줄에 선 것도 받은 것이다. 줄의 글에도 [Image #N] 이 붙는다.
    const queued = want !== "" && a.queued?.some((q) => bare(q).startsWith(want)) === true;
    // `/clear` 같은 내장 명령과 `!git pull` 같은 셸 명령은 지시로 남지 않는다 — 명령 행이 새로 찍혔는지로 본다. 같은 명령을
    // 거푸 보내도 시각이 다르다. 셸 명령은 느낌표 뒤의 빈칸이 로그에서 빠진다.
    const typed = want.replace(/^!\s*/, "!");
    const command = /^[/!]/.test(typed) && a.lastCommandAt !== sent.beforeCommand && a.lastCommand !== undefined && norm(a.lastCommand).startsWith(typed);
    // `/compact` 는 압축이 끝난 뒤에야 명령 행이 찍힌다(수십 초~몇 분). 그동안의 흔적은 쉬던 에이전트가 일하기 시작한 것뿐이다 —
    // 글이 입력창을 떠난 것은 서버가 이미 보고 답했다. 일하던 중에 보낸 명령은 줄에 선 것(queued)으로 안다.
    const started = /^[/!]/.test(typed) && a.status === "working" && sent.beforeStatus !== undefined && sent.beforeStatus !== "working";
    if (queued || command || started || (logged !== undefined && (want ? logged.startsWith(want) : a.lastPrompt !== sent.before))) {
      this.sent.delete(paneId);
      if (here) this.setNote("", "");
      this.callbacks.toast(t("에이전트가 받았습니다"), a.title, "var(--done)");
      buzzConfirm();
    } else if (!a.hasLog && a.status === "working") {
      this.sent.delete(paneId);
      if (here) this.setNote("", "");
      this.callbacks.toast(t("에이전트가 일하기 시작했습니다"), a.title, "var(--done)");
      buzzConfirm();
    } else if (Date.now() - sent.at > 12_000) {
      const message = t("아직 받은 흔적이 없습니다. 터미널 화면에서 입력창에 그대로 남아 있는지 확인해 보세요.");
      if (here) this.setNote(message, "err");
      else if (!sent.warned) this.callbacks.toast(a.title, message, "var(--blocked)", () => this.callbacks.act({ type: "select", id: a.id }));
      sent.warned = true;
    }
  }

  // ── 에이전트 ───────────────────────────────────────────────────────────────────────────────

  /**
   * 머리를 그린다. 같은 대상(key)이면 타일과 단추를 그대로 두고 글만 고친다 — 활동 로그 한 줄을 펴는 것처럼 창을 다시
   * 그릴 때마다 타일을 새로 만들면, 일하는 중인 캐릭터의 움직임이 처음부터 다시 돌아 한 번씩 깜빡인다.
   */
  private setHead(key: string, makeTile: () => Element, title: string, sub: string): Element {
    if (this.headKey === key && this.headTile && this.headTitle && this.headSub) {
      if (this.headTitle.textContent !== title) this.headTitle.textContent = this.headTitle.title = title;
      if (this.headSub.textContent !== sub) this.headSub.textContent = this.headSub.title = sub;
      return this.headTile;
    }
    if (this.headTile) setLogoActive(this.headTile, false);
    const tile = makeTile();
    const close = h("button", { class: "btn icon close", type: "button", title: t("닫기 (Esc)"), "aria-label": t("닫기 (Esc)") }, icon("close"));
    close.addEventListener("click", () => this.callbacks.act({ type: "select", id: null }));
    // 휴대폰에서는 상태 창이 화면을 다 덮어 목록이 가려진다. 창을 닫지 않고 목록을 꺼내 다른 에이전트로 옮겨 가게 한다.
    // 가장자리·아래쪽에서 끌어내는 몸짓은 휴대폰의 뒤로 가기·홈 몸짓과 겹쳐 단추로 둔다. 넓은 화면에서는 숨는다.
    const roster = h("button", { class: "btn icon roster-open", type: "button", title: t("에이전트 목록"), "aria-label": t("에이전트 목록") }, icon("menu"), filterMark());
    roster.addEventListener("click", () => this.callbacks.act({ type: "roster" }));
    // 제목은 두 줄까지, 버금줄은 한 줄. 넘치는 글은 말풍선으로 다 보인다.
    this.headTitle = h("h2", { title }, title);
    this.headSub = h("p", { title: sub }, sub);
    this.head.replaceChildren(roster, this.backBtn, tile, h("div", { class: "d-title" }, this.headTitle, this.headSub), h("div", { class: "d-head-actions" }, this.wideBtn, close));
    this.headKey = key;
    this.headTile = tile;
    return tile;
  }

  /** 다시 쓰는 노드는 제자리에 두고 그 앞뒤만 바꾼다. replaceChildren 은 모두 떼었다 붙여, 붙어 있던 노드 안의
   *  가로 스크롤(표·코드 블록)이 처음으로 돌아가고 밀던 터치가 끊긴다. 구성이 그대로면 DOM 과 레이아웃을 건드리지 않는다. */
  private setBody(...children: Child[]): void {
    const next = children.filter((c): c is Node | string => Boolean(c)).map((c) => (typeof c === "string" ? document.createTextNode(c) : c));
    const cur = this.body.childNodes;
    if (cur.length === next.length) {
      let same = true;
      for (let i = 0; i < cur.length; i += 1) {
        if (cur[i] !== next[i]) {
          same = false;
          break;
        }
      }
      if (same) return;
    }
    this.ensurePinned();
    const keep = new Set(next);
    for (const old of [...this.body.childNodes]) if (!keep.has(old)) old.remove();
    let at = this.body.firstChild;
    for (const node of next) {
      if (node === at) at = at.nextSibling;
      else this.body.insertBefore(node, at);
    }
  }

  private button(label: string, onClick: () => void, opts: { cls?: string; title?: string; disabled?: boolean; icon?: IconName } = {}): HTMLButtonElement {
    const btn = h("button", { class: opts.cls ?? "btn", type: "button" }, opts.icon ? icon(opts.icon) : null, opts.icon ? h("span", {}, label) : label);
    if (opts.title) btn.title = opts.title;
    btn.disabled = opts.disabled === true;
    btn.addEventListener("click", onClick);
    return btn;
  }

  /** 상태 창을 그리고, 실시간 미리보기를 붙일 pane id 를 돌려준다(없으면 null). */
  private renderAgent(a: AgentView): string | null {
    // 버금줄은 어느 집의 누구인지만: 하네스 이름은 옆 로고(말풍선)와 아는 것 카드의 버전 꼬리표에 이미 있고,
    // 스페이스 번호는 무슨 숫자인지 읽히지 않아 뺀다(목록과 마을의 문패에는 그대로 있다).
    const where = a.workspaceNumber ? a.workspaceLabel : t("{name} (herdr 밖)", { name: a.workspaceLabel });
    const working = a.status === "working";
    const tile = this.setHead(
      `agent:${a.id}:${tileLook(a)}`,
      () => {
        const made = brandTile(a.vendor, 36, working, a);
        const harness = brandFor(a.vendor).name;
        made.setAttribute("role", "img");
        made.setAttribute("aria-label", harness);
        if (made instanceof HTMLElement) made.title = harness;
        else made.appendChild(document.createElementNS("http://www.w3.org/2000/svg", "title")).textContent = harness;
        return made;
      },
      a.title,
      a.name ? `${where} · ${a.name}` : where,
    );
    setLogoActive(tile, working);
    if (this.stageTitle.textContent !== a.title) this.stageTitle.textContent = a.title;
    if (this.stageSub.textContent !== where) this.stageSub.textContent = where;

    const statusLine = this.statusLineEl(a);
    const blocked = a.status === "blocked" && a.paneId !== undefined;
    if (!blocked) this.asked = undefined;
    if (!blocked || !a.ask) this.askFormed = undefined;
    if (!a.lastCommand || !a.lastCommandOutput) this.commandCache = undefined;
    if (!a.queued?.length) this.queuedCache = undefined;
    const nowEl = this.nowEl(a);
    // 열쇠(data-k)는 다시 지은 본문에서 보던 덩어리를 다시 찾는 데 쓴다(pinPoint).
    const keyed: Array<[string, HTMLElement | null]> = [
      ["status", statusLine],
      ["project", this.projectBarEl(a)],
      ["ask", blocked ? this.askCard(a) : null],
      ["review", a.review && !blocked ? this.reviewCard(a) : null],
      ["artifact", a.artifact && !blocked ? this.artifactCard(a) : null],
      ["doc", a.doc && !blocked ? this.docCard(a) : null],
      ["now", nowEl],
      ["facts", this.facts(a)],
      ["actions", this.actions(a)],
      ["command", a.lastCommand && a.lastCommandOutput ? this.commandSection(a.lastCommand, a.lastCommandOutput) : null],
      ["summarized", a.summarized ? this.summarizedNote() : null],
      ["prompt", a.lastPrompt ? this.textSection(t("마지막 지시"), a.lastPrompt, "prompt") : null],
      ["queued", a.queued?.length ? this.queuedSection(a.queued) : null],
      ["reply", a.lastReply ? this.textSection(t("마지막 응답"), a.lastReply, "reply", a) : null],
      // 질문을 양식으로 그렸으면 카드에 미리보기를 품지 않는다 — 터미널 화면은 평소처럼 접어 둔 줄로 둔다.
      ["screen", a.paneId && (!blocked || a.ask) && !this.staged ? this.screenSection(a.paneId) : null],
      ["log", a.recent.length > 0 ? this.logSection(a) : null],
    ];
    for (const [k, el] of keyed) if (el && el.dataset.k !== k) el.dataset.k = k;
    this.setBody(...keyed.map(([, el]) => el));
    return a.paneId && ((blocked && !a.ask) || this.open.screen || this.staged) ? a.paneId : null;
  }

  private latestAgent(fallback: AgentView): AgentView {
    return this.snapshot?.agents.find((x) => x.id === fallback.id) ?? fallback;
  }

  private statusLineEl(a: AgentView): HTMLElement {
    const stopping = Boolean(a.paneId && this.stopping.has(a.paneId));
    const sig = `${a.id}|${a.status}|${a.seen ? 1 : 0}|${a.statusSource}|${a.paneId ?? ""}|${this.snapshot?.control ? 1 : 0}|${stopping ? 1 : 0}`;
    const ageText = statusAge(a);
    if (this.statusCache?.sig === sig) {
      if (this.statusCache.age.textContent !== ageText) this.statusCache.age.textContent = ageText;
      return this.statusCache.el;
    }
    const source = a.statusSource === "herdr" ? t("herdr 가 알려준 상태") : a.statusSource === "card" ? t("질문 카드가 답을 기다리는 중") : a.statusSource === "dialog" ? t("터미널의 확인 창이 답을 기다리는 중") : a.statusSource === "prompt" ? t("보낸 첫 지시를 시작하는 중") : t("로그 시각으로 추정한 상태");
    const badge = h("span", { class: "badge", title: source }, a.seen ? t("확인함") : STATUS_LABEL[a.status]);
    badge.style.setProperty("--c", STATUS_VAR[a.status]);
    const age = h("span", { class: "age" }, ageText);
    // 상태의 출처는 herdr 가 알려 준 평소의 경우에는 적지 않는다 — 다른 데서 짐작한 때에만 눈여겨볼 값이다.
    const statusLine = h("div", { class: "status-line" }, badge, age, a.statusSource === "herdr" ? null : h("span", { class: "src" }, source));
    if (a.seen && a.paneId) {
      const paneId = a.paneId;
      const undo = this.button(t("되돌리기"), () => this.callbacks.act({ type: "seen", paneId, undo: true }), { cls: "link" });
      statusLine.append(undo);
    }
    if (a.status === "working" && a.paneId && this.snapshot?.control) statusLine.append(this.stopButton(a, a.paneId));
    this.statusCache = { sig, el: statusLine, age };
    return statusLine;
  }

  private projectBarEl(a: AgentView): HTMLElement | null {
    const projects = this.snapshot?.projects;
    if (!projects || projects.length === 0) {
      this.projectCache = undefined;
      return null;
    }
    const control = Boolean(this.snapshot?.control && this.snapshot?.herdr && a.paneId);
    const belongs: Array<{ id: string; name: string; coord: boolean; role?: string }> = [];
    const avail: Array<{ id: string; name: string }> = [];
    for (let i = 0; i < projects.length; i += 1) {
      const p = projects[i]!;
      if (p.coordinatorPaneId === a.id) {
        belongs.push({ id: p.id, name: p.name, coord: true });
      } else {
        const m = p.members.find((x) => x.paneId === a.id);
        if (m) belongs.push({ id: p.id, name: p.name, coord: false, role: m.role });
        else avail.push({ id: p.id, name: p.name });
      }
    }
    if (belongs.length === 0 && !control) {
      this.projectCache = undefined;
      return null;
    }
    const sig = `${a.id}|${control ? 1 : 0}|${belongs.map((b) => `${b.id}:${b.name}:${b.coord ? 1 : 0}:${b.role ?? ""}`).join(",")}|${avail.map((p) => `${p.id}:${p.name}`).join(",")}`;
    if (this.projectCache?.sig === sig) return this.projectCache.el;

    const wrap = h("div", { class: "d-proj" });
    for (const b of belongs) {
      const tag = b.coord ? t("반장") : b.role || t("주민");
      const btn = h(
        "button",
        { class: `d-proj-chip ${b.coord ? "coord" : ""}`, type: "button", title: t("{name} 마을 열기", { name: b.name }) },
        icon("compass"),
        h("b", {}, b.name),
        h("span", {}, tag),
      );
      btn.addEventListener("click", () => this.callbacks.act({ type: "open-project", projectId: b.id }));
      wrap.append(btn);
    }
    if (control && avail.length > 0 && a.paneId) {
      const paneId = a.paneId;
      if (avail.length === 1) {
        const target = avail[0]!;
        const addBtn = h("button", { class: "d-proj-add", type: "button" }, icon("plus"), h("span", {}, t("{name} 마을에 합류", { name: target.name })));
        addBtn.addEventListener("click", () => {
          addBtn.disabled = true;
          setTimeout(() => {
            addBtn.disabled = false;
          }, 1500);
          this.callbacks.act({ type: "attach-project", projectId: target.id, paneIds: [paneId] });
        });
        wrap.append(addBtn);
      } else {
        const sel = selectBox(
          { class: "d-proj-sel", "aria-label": t("마을에 합류") },
          h("option", { value: "" }, t("마을에 합류…")),
          ...avail.map((p) => h("option", { value: p.id }, p.name)),
        );
        sel.addEventListener("change", () => {
          const pid = sel.value;
          sel.value = "";
          if (pid) this.callbacks.act({ type: "attach-project", projectId: pid, paneIds: [paneId] });
        });
        wrap.append(sel);
      }
    }
    this.projectCache = { sig, el: wrap };
    return wrap;
  }

  private nowEl(a: AgentView): HTMLElement | null {
    const now = a.status === "working" ? bubbleParts(a) : null;
    if (!now) {
      this.nowCache = undefined;
      return null;
    }
    const sig = `${now.icon ?? ""}\n${now.text}`;
    if (this.nowCache?.sig === sig) return this.nowCache.el;
    // 지금 하는 일은 한 줄로 자른다 — 글 길이를 따라 높이가 바뀌면 갱신마다 그 아래가 위아래로 들썩인다. 다 보려면
    // 활동 로그의 맨 윗줄을 눌러 펼친다.
    const el = h("div", { class: "now line", title: now.text }, ...(now.icon ? [icon(now.icon)] : []), now.text);
    this.nowCache = { sig, el };
    return el;
  }

  /**
   * 이 세션의 마지막 리뷰 보고 — 터미널 옆 패널 대신 따로 띄워 읽고, 고칠 항목을 골라 보낸다. 되묻기("한글로 요약")를 해도
   * 남는다. 월드에서 고칠 항목을 보냈으면 답한 것이라 눈에 덜 띄게 접고, 다시 열어 볼 수만 있게 둔다.
   */
  private reviewCard(a: AgentView): HTMLElement {
    const sent = a.reviewSent === true;
    const note = sent ? t("고칠 항목을 보냈어요. 다음 리뷰가 오면 바뀝니다.") : this.snapshot?.control ? t("남은 결함을 읽고 고칠 것을 골라 보냅니다.") : t("남은 결함과 고친 것을 읽습니다.");
    const sig = `${a.id}|${sent ? 1 : 0}|${a.paneId ?? ""}|${this.snapshot?.control ? 1 : 0}`;
    const subText = this.aged(a.review, note);
    if (this.reviewCache?.sig === sig) {
      if (this.reviewCache.sub.textContent !== subText) this.reviewCache.sub.textContent = subText;
      this.reviewCache.note = note;
      return this.reviewCache.el;
    }
    const read = this.button(sent ? t("리뷰 다시 보기") : t("리뷰 읽기"), () => this.callbacks.act({ type: "review", agent: this.latestAgent(a) }), { cls: "btn", icon: "search", title: t("리뷰 보고를 열어 고칠 항목을 고릅니다 (R)") });
    const sub = h("span", {}, subText);
    const el = h("section", { class: sent ? "review-card sent" : "review-card" }, h("div", { class: "rv-card-text" }, h("b", {}, sent ? t("리뷰 보고") : t("리뷰 보고가 있어요")), sub), this.cardButtons(read, a, "review"));
    this.reviewCache = { sig, el, sub, note };
    return el;
  }

  /**
   * AGY 가 남긴 글. 터미널에는 "/artifact to review" 한 줄뿐이라 따로 띄워 읽는다. 승인을 바란 글(구현 계획·제안서)이면 그
   * 창에서 승인하거나 고칠 점을 지시로 보내고, 보고서면 읽기만 한다. 답한 뒤(보고서는 다음 지시가 간 뒤)에도 다음 글이 올
   * 때까지 다시 읽을 수 있게 두고, 눈에 덜 띄게 접는다.
   */
  private artifactCard(a: AgentView): HTMLElement {
    const done = a.artifactAnswered === true;
    const report = a.artifactReport === true;
    const note = done
      ? report
        ? t("다음 글이 오면 바뀝니다.")
        : t("답을 보냈어요. 다음 글이 오면 바뀝니다.")
      : !report && this.snapshot?.control && a.paneId
        ? t("읽고 승인하거나 고칠 점을 보냅니다.")
        : t("에이전트가 남긴 글을 읽습니다.");
    const sig = `${a.id}|${done ? 1 : 0}|${report ? 1 : 0}|${a.paneId ?? ""}|${this.snapshot?.control ? 1 : 0}`;
    const subText = this.aged(a.artifact, note);
    if (this.artifactCache?.sig === sig) {
      if (this.artifactCache.sub.textContent !== subText) this.artifactCache.sub.textContent = subText;
      this.artifactCache.note = note;
      return this.artifactCache.el;
    }
    const read = this.button(done ? t("다시 읽기") : t("읽기"), () => this.callbacks.act({ type: "artifact", agent: this.latestAgent(a) }), { cls: "btn", icon: "file" });
    const title = done ? t("아티팩트") : report ? t("읽을 아티팩트가 있어요") : t("승인을 기다리는 아티팩트가 있어요");
    const sub = h("span", {}, subText);
    const el = h("section", { class: done ? "review-card sent" : "review-card" }, h("div", { class: "rv-card-text" }, h("b", {}, title), sub), this.cardButtons(read, a, "artifact"));
    this.artifactCache = { sig, el, sub, note };
    return el;
  }

  /**
   * desk-look 이 터미널 옆 패널에 띄운 문서. 그 패널은 터미널 안의 그림이라 따로 띄워 읽는다. 답을 바라는 글이 아니고 다음
   * 문서가 올 때까지 남으므로 눈에 덜 띄게 둔다.
   */
  private docCard(a: AgentView): HTMLElement {
    const note = a.vendor === "claude" ? t("desk-look 미리보기에 뜬 문서") : t("세션에서 작성한 문서");
    const sig = `${a.id}|${a.vendor}|${a.docName ?? ""}|${a.paneId ?? ""}|${this.snapshot?.control ? 1 : 0}`;
    const subText = this.aged(a.doc, note);
    if (this.docCache?.sig === sig) {
      if (this.docCache.sub.textContent !== subText) this.docCache.sub.textContent = subText;
      this.docCache.note = note;
      return this.docCache.el;
    }
    const read = this.button(t("읽기"), () => this.callbacks.act({ type: "doc", agent: this.latestAgent(a) }), { cls: "btn", icon: "file", title: t("에이전트가 쓴 문서를 읽습니다 (M)") });
    const sub = h("span", {}, subText);
    const el = h("section", { class: "review-card sent" }, h("div", { class: "rv-card-text" }, h("b", { class: "rv-file", title: a.docName ?? "" }, a.docName ?? t("문서")), sub), this.cardButtons(read, a, "doc"));
    this.docCache = { sig, el, sub, note };
    return el;
  }

  /** 카드의 안내 글 앞에 그 보고·문서가 언제 것인지 붙인다 — 다음 것이 올 때까지 남는 카드라, 지난 일의 것인지 알아보게. */
  private aged(at: number | undefined, note: string): string {
    return at ? `${ago(at)} · ${note}` : note;
  }

  /**
   * 카드를 닫는 단추. 카드는 다음 보고·문서가 올 때까지 남는데, 한 세션을 여러 일에 이어 쓰면 지난 일의 카드가 계속 떠 있다.
   * 닫은 것은 월드 서버가 기억해 다른 기기에서도 사라지고, 새 보고·문서가 오면 다시 뜬다. 보기 전용이면 두지 않는다.
   */
  private cardButtons(read: HTMLElement, a: AgentView, card: "review" | "doc" | "artifact"): HTMLElement {
    // 한 묶음으로 둔다 — 좁은 화면에서 줄이 넘어갈 때 닫기 단추만 혼자 아랫줄로 떨어지지 않게.
    const row = h("div", { class: "rv-card-btns" }, read);
    if (!a.paneId || !this.snapshot?.control) return row;
    const label = card === "review" ? t("리뷰 보고 카드 닫기") : card === "doc" ? t("문서 카드 닫기") : t("아티팩트 카드 닫기");
    const btn = h("button", { class: "btn icon rv-close", type: "button", title: label, "aria-label": label }, icon("close"));
    btn.addEventListener("click", () => this.callbacks.act({ type: "close-card", agent: this.latestAgent(a), card }));
    row.append(btn);
    return row;
  }

  /** 확인 필요: 무엇을 묻는지 — 로그에 남은 요청과, 화면에 떠 있는 대화상자를 함께 보여 준다. */
  private askCard(a: AgentView): HTMLElement {
    // 스냅샷은 다른 주민의 일로도 초마다 온다. 그때마다 카드를 새로 지으면 품고 있던 미리보기가 떼였다 붙어 스크롤이 처음으로
    // 갔다 돌아오고, 요청 글(플랜) 칸은 굴려 둔 자리를 잃는다 — 휴대폰에서는 두 칸의 스크롤 막대가 그때마다 번쩍인다.
    // 내용이 같으면 지어 둔 카드를 그대로 둔다. 단추는 누르는 순간의 주민을 다시 찾아 쓴다.
    const staged = this.staged;
    const pending = a.ask ? undefined : a.pending;
    const askKey = a.ask ? `${a.ask.card}:${a.ask.questions.length}` : "";
    const pendingKey = pending ? `${pending.at}|${pending.tool}|${pending.questions?.length ?? 0}|${pending.detail.length}` : "";
    const sig = `${a.id}|${a.paneId ?? ""}|${a.vendor}|${a.plan ?? ""}|${askKey}|${pendingKey}|${this.snapshot?.control ? 1 : 0}|${staged ? 1 : 0}`;
    const samePending =
      pending === this.asked?.pending ||
      (pending !== undefined && this.asked?.pending !== undefined && pending.detail === this.asked.pending.detail);
    if (this.asked?.sig === sig && samePending && (staged || a.ask !== undefined || this.asked.el.contains(this.preview.el))) {
      return this.asked.el;
    }
    const now = (): AgentView => this.snapshot?.agents.find((x) => x.id === a.id) ?? a;
    const big = this.button(t("전체 화면"), () => this.callbacks.act({ type: "terminal", paneId: a.paneId! }), { cls: "", icon: "expand" });
    // 플랜 승인 카드면 플랜 글을 따로 읽는 창을 연다 — 터미널에는 옆 창에 잘려 보인다.
    const plan = a.plan ? this.button(t("플랜 읽기"), () => this.callbacks.act({ type: "plan", agent: now() }), { cls: "", icon: "file" }) : null;
    const card = h("section", { class: "ask" }, h("h3", {}, t("답을 기다리고 있어요"), plan, big));
    // 승인은 플랜 글 위에 둔다 — 글이 길어 그 아래에 두면 굴려 내려가야 보인다. 고칠 점과 줄 댓글은 플랜 읽기 창에서 적는다.
    if (a.plan && this.snapshot?.control) {
      const approve = this.button(t("승인하고 시작"), () => this.callbacks.act({ type: "approve-plan", agent: now() }), { cls: "btn primary", icon: "check", title: t("플랜 카드의 Approve and start 를 누릅니다 (1)") });
      card.append(h("div", { class: "plan-approve" }, approve, h("span", { class: "hint" }, t("고칠 점은 플랜 읽기에서 적습니다."))));
    }
    // 질문 카드가 무엇을 묻는지 알면 여기서 골라 답한다. 로그에서 읽은 요청(pending)은 같은 질문이라 겹쳐 그리지 않는다.
    if (a.ask) card.append(this.askFormFor(a, a.ask));
    else if (a.pending) card.append(this.pendingBlock(a.pending));
    const how = !this.snapshot?.control
      ? t("보기 전용이라 여기서는 답할 수 없습니다. herdr 에서 열어 답해 주세요.")
      : a.ask
        ? a.vendor === "agy"
          ? t("고른 답은 터미널의 질문 창에 그대로 전해집니다.")
          : t("고른 답은 터미널의 질문 카드에 그대로 전해집니다.")
        : staged
        ? t("대화상자에 적힌 번호·키를 아래 버튼으로 누르거나, 가운데 화면을 눌러 직접 입력하세요.")
        : t("대화상자에 적힌 번호·키를 아래 버튼으로 누르거나, 전체 화면에서 직접 입력하세요.");
    if (!staged && !a.ask) card.append(this.preview.el);
    card.append(h("p", { class: "hint" }, how));
    this.asked = { sig, pending, el: card };
    return card;
  }

  /** 저장소에 보관된 질문 카드 초안을 최초 1회 불러온다. */
  private ensureAskDraftsLoaded(): void {
    if (this.askDraftsLoaded) return;
    this.askDraftsLoaded = true;
    const saved = this.askDraftStore.loadAll();
    for (const [k, v] of saved) this.askDraftMeta.set(k, v);
  }

  /** 내려간 질문 카드의 메모리·저장소 초안을 정리한다(보내는 중인 항목과 herdr 일시 단절·빈 스냅샷 시 저장 초안은 보호한다). */
  private pruneAskDrafts(snapshot: WorldSnapshot): void {
    if (!snapshot.herdr && snapshot.agents.length === 0) return;
    this.ensureAskDraftsLoaded();
    if (this.askDrafts.size === 0 && this.askDraftMeta.size === 0) return;
    const keys = new Set<string>([...this.askDrafts.keys(), ...this.askDraftMeta.keys()]);
    let persistedChanged = false;
    for (const k of keys) {
      if (this.askDrafts.get(k)?.sending) continue;
      const at = k.lastIndexOf(":");
      const paneId = at >= 0 ? k.slice(0, at) : "";
      const card = at >= 0 ? k.slice(at + 1) : "";
      const live = Boolean(paneId && card) && snapshot.agents.some((x) => x.paneId === paneId && String(x.ask?.card) === card);
      if (!live) {
        this.askDrafts.delete(k);
        if (this.askDraftMeta.delete(k)) persistedChanged = true;
      }
    }
    if (persistedChanged) this.flushAskDrafts(true);
  }

  /** 질문 카드 초안 변경을 메모리에 반영하고 400ms 디바운스 저장을 예약한다. */
  private scheduleAskDraftSave(key: string): void {
    this.ensureAskDraftsLoaded();
    const d = this.askDrafts.get(key);
    if (d && hasAskDraftContent(d)) {
      this.askDraftMeta.set(key, {
        picks: d.picks.map((p) => [...p]),
        text: [...d.text],
        at: Date.now(),
      });
    } else {
      this.askDraftMeta.delete(key);
    }
    this.askDraftDirty = true;
    clearTimeout(this.askDraftTimer);
    this.askDraftTimer = setTimeout(() => {
      this.askDraftTimer = undefined;
      this.flushAskDrafts();
    }, ASK_DRAFT_DEBOUNCE_MS);
  }

  /** 보류 중인 질문 카드 초안 저장 타이머를 취소하고 즉시 localStorage 에 반영한다. */
  private flushAskDrafts(force = false): void {
    const pending = this.askDraftDirty || this.askDraftTimer !== undefined;
    if (this.askDraftTimer !== undefined) {
      clearTimeout(this.askDraftTimer);
      this.askDraftTimer = undefined;
    }
    this.askDraftDirty = false;
    if (!pending && !force) return;
    this.askDraftStore.saveAll(this.askDraftMeta);
  }

  /** 질문 카드의 양식. 같은 카드면 지어 둔 것을 그대로 쓴다. */
  private askFormFor(a: AgentView, ask: NonNullable<AgentView["ask"]>): HTMLElement {
    const paneId = a.paneId!;
    const key = `${paneId}:${ask.card}`;
    const can = Boolean(this.snapshot?.control);
    const formKey = `${key}:${can}`;
    if (this.askFormed?.key === formKey) return this.askFormed.el;
    this.ensureAskDraftsLoaded();
    let draft = this.askDrafts.get(key);
    if (!draft) {
      const saved = this.askDraftMeta.get(key);
      if (saved) {
        const restored = restoreAskDraft(ask.questions, saved);
        if (restored) {
          draft = restored.draft;
          this.askDrafts.set(key, draft);
          if (restored.sanitized) {
            this.askDraftMeta.set(key, {
              picks: draft.picks.map((p) => [...p]),
              text: [...draft.text],
              at: saved.at,
            });
            this.flushAskDrafts(true);
          }
        } else {
          // 질문 개수 불일치·손상·유효하지 않은 선택지만 남은 저장 항목은 무시하고 정리한다.
          this.askDraftMeta.delete(key);
          this.flushAskDrafts(true);
        }
      }
      if (!draft) this.askDrafts.set(key, (draft = emptyDraft(ask.questions)));
    }
    const el = askForm(
      ask.questions,
      draft,
      can,
      async (answers) => {
        try {
          const { said } = await post<{ said?: string }>("/api/ask/answer", { paneId, card: ask.card, answers });
          this.askDrafts.delete(key);
          this.askDraftMeta.delete(key);
          this.flushAskDrafts(true);
          this.callbacks.toast(t("답을 보냈습니다"), said ?? a.title, "var(--accent)");
        } catch (e) {
          // 초안은 지우지 않는다 — 카드가 아직 떠 있으면 고쳐 다시 보내고, 내려갔으면 스냅샷이 양식을 걷는다.
          this.callbacks.toast(t("답을 보내지 못했습니다"), (e as Error).message, "var(--blocked)");
        }
      },
      () => this.scheduleAskDraftSave(key),
    );
    this.askFormed = { key: formKey, el };
    return el;
  }

  private pendingBlock(p: PendingRequest): HTMLElement {
    const box = h("div", { class: "pending" }, h("b", {}, p.tool));
    if (p.questions?.length) {
      for (const q of p.questions) {
        const list = h("ol", {});
        for (const o of q.options) list.append(h("li", {}, h("b", {}, o.label), o.description ? ` — ${o.description}` : ""));
        box.append(h("p", {}, q.question), list);
      }
    } else if (p.detail) box.append(h("pre", {}, p.detail));
    return box;
  }

  /** 이 에이전트에 대해 아는 것을 세 덩어리로 모은다: 모델과 effort, 컨텍스트 게이지, 그 밖의 작은 꼬리표들.
   *  이름–값 표로 한 줄씩 세우면 휴대폰에서 창 높이의 절반을 먹어 마지막 지시·응답이 화면 밖으로 밀려난다.
   *  모르는 값은 자리를 만들지 않고, 로그가 없어 비는 까닭은 같은 카드 끝에 적는다. */
  private facts(a: AgentView): HTMLElement | null {
    const busy = a.status === "working" || a.status === "blocked";
    const sig = `${a.id}\0${a.vendor}\0${a.model ?? ""}\0${a.effort ?? ""}\0${a.twin ? 1 : 0}\0${a.orchestrator ? 1 : 0}\0${a.orchestratorCalls?.planner ?? ""}\0${a.orchestratorCalls?.executor ?? ""}\0${a.paneId ?? ""}\0${this.snapshot?.control ? 1 : 0}\0${busy ? 1 : 0}\0${a.contextTokens ?? ""}\0${a.contextWindow ?? ""}\0${a.permissionMode ?? ""}\0${a.subagents}\0${a.branch ?? ""}\0${a.cwd}\0${a.harnessVersion ?? ""}\0${a.title}\0${a.tabLabel ?? ""}\0${a.paneLabel ?? ""}\0${a.hasLog ? 1 : 0}\0${a.sessionId ?? ""}\0${a.readable ? 1 : 0}`;
    if (this.factsCache?.sig === sig) return this.factsCache.el;
    const card = h("div", { class: "spec" });
    const top: Child[] = [];
    if (a.model) {
      const label = shortModelLabel(a.vendor, a.model);
      top.push(h("b", label !== a.model ? { class: "model", title: a.model } : { class: "model" }, label));
    }
    if (a.orchestrator && !(a.model ?? "").toLowerCase().includes("orchestrator")) {
      top.push(h("span", { class: "orch-badge", title: t("Orchestrator 모드") }, "Orchestrator"));
    }
    if (a.effort) {
      const level = effortLevel(a.effort);
      const pips = h("span", { class: "pips" });
      for (let i = 1; i <= 5; i += 1) pips.append(h("i", i <= level ? { class: "on" } : {}));
      top.push(h("span", { class: "effort", title: t("Effort") }, level > 0 ? pips : null, a.effort));
    }
    // 모델은 턴 사이에만 바꾼다. 그 세션에만 바꾸는 길이 없는 하네스는 띄울 때만 고른다.
    let change: HTMLButtonElement | null = null;
    if (a.paneId && this.snapshot?.control && LIVE_MODEL_KINDS.includes(a.vendor)) {
      change = this.button(t("바꾸기…"), () => this.callbacks.act({ type: "model", agent: this.latestAgent(a) }), {
        cls: "link",
        disabled: busy,
        title: busy ? t("일하는 중이거나 답을 기다리는 동안에는 모델을 바꾸지 않습니다") : t("이 세션의 모델과 사고 수준을 바꿉니다 — 이 세션에만 적용됩니다"),
      });
      if (!a.model) top.unshift(h("span", { class: "k" }, t("모델")));
    }
    // Twin 모드(Antigravity 전용) — 상세 패널에서 바로 켜고 끌 수 있다.
    let twinBtn: HTMLButtonElement | null = null;
    if (a.vendor === "agy" && a.paneId && this.snapshot?.control) {
      const paneId = a.paneId;
      const on = a.twin === true;
      twinBtn = this.button(on ? t("Twin 켜짐") : t("Twin"), () => this.callbacks.act({ type: "twin", paneId, twin: !on }), {
        cls: on ? "twin-toggle on" : "twin-toggle",
        title: on ? t("끄면 /twin 자동 접두사를 해제합니다") : t("켜면 보내는 지시 앞에 자동으로 /twin 을 붙입니다"),
      });
      twinBtn.setAttribute("aria-pressed", String(on));
    }
    if (top.length > 0 || change || twinBtn) card.append(h("div", { class: "spec-top" }, ...top, change || twinBtn ? h("span", { class: "spec-acts" }, twinBtn, change) : null));
    if (a.contextTokens) {
      const used = a.contextWindow ? Math.round((a.contextTokens / a.contextWindow) * 100) : 0;
      const text = a.contextWindow ? `${tokens(a.contextTokens)} / ${tokens(a.contextWindow)} · ${used}%` : t("{n} 토큰", { n: tokens(a.contextTokens) });
      let meter: HTMLElement | null = null;
      if (a.contextWindow) {
        const bar = h("i");
        bar.style.width = `${Math.min(100, (a.contextTokens / a.contextWindow) * 100).toFixed(1)}%`;
        meter = h("span", { class: "meter" }, bar);
      }
      card.append(h("div", { class: "spec-ctx" }, h("span", { class: "k" }, t("컨텍스트")), meter, h("span", { class: "v" }, text)));
    }

    const tags: Array<{ k: string; v: string; mono?: boolean }> = [];
    if (a.permissionMode) tags.push({ k: t("권한"), v: a.permissionMode });
    if (a.orchestratorCalls) {
      tags.push({
        k: t("호출"),
        v: `Planner ${a.orchestratorCalls.planner} · Executor ${a.orchestratorCalls.executor}`,
      });
    }
    if (a.subagents > 0) tags.push({ k: t("서브에이전트"), v: t("{n}개 실행 중", { n: a.subagents }) });
    if (a.branch) tags.push({ k: t("브랜치"), v: a.branch, mono: true });
    if (a.cwd) tags.push({ k: t("폴더"), v: shortPath(a.cwd), mono: true });
    if (a.harnessVersion) tags.push({ k: brandFor(a.vendor).name, v: a.harnessVersion, mono: true });
    if (a.paneId) {
      // 탭·pane 이름이 머리의 제목과 같으면(auto-title 이 셋을 같이 짓는다) 다시 적지 않는다.
      const same = (label?: string): boolean => !label || label === a.title || label.endsWith(` · ${a.title}`);
      const tab = same(a.tabLabel) ? undefined : a.tabLabel;
      const pane = same(a.paneLabel) || a.tabLabel?.endsWith(a.paneLabel!) ? undefined : a.paneLabel;
      tags.push({ k: t("Pane"), v: [a.paneId, tab, pane].filter(Boolean).join(" · "), mono: true });
    }
    if (tags.length > 0) {
      const list = h("div", { class: "spec-tags" });
      for (const tag of tags) list.append(h("span", { class: "spec-tag" }, h("span", { class: "k" }, tag.k), h("span", tag.mono ? { class: "v mono" } : { class: "v" }, tag.v)));
      card.append(list);
    }

    if (!a.hasLog) {
      const note = a.sessionId
        ? a.model
          ? t("이 세션의 로그 파일을 아직 찾지 못했습니다. 활동은 로그가 생기면 채워집니다.")
          : t("이 세션의 로그 파일을 아직 찾지 못했습니다. 모델과 활동은 로그가 생기면 채워집니다.")
        : a.readable
          ? a.model
            ? t("herdr 가 아직 이 에이전트의 세션 id 를 알려 주지 않았습니다. 알려 주면 활동이 채워집니다.")
            : t("herdr 가 아직 이 에이전트의 세션 id 를 알려 주지 않았습니다. 알려 주면 모델과 활동이 채워집니다.")
          : t("이 하네스의 로그는 아직 읽지 못합니다. herdr 가 알려 준 제목과 상태만 보여 줍니다.");
      card.append(h("div", { class: "fact-note" }, icon("info"), h("span", {}, note)));
    }
    const el = card.childElementCount > 0 ? card : null;
    this.factsCache = { sig, el };
    return el;
  }

  /** 글 없이 아이콘만 든 단추. 무엇을 하는지는 말풍선과 읽어 주는 이름으로 남긴다. */
  private tool(name: IconName, label: string, onClick: () => void, danger = false): HTMLButtonElement {
    const btn = h("button", { class: danger ? "btn icon danger" : "btn icon", type: "button", title: label, "aria-label": label }, icon(name));
    btn.addEventListener("click", onClick);
    return btn;
  }

  /** 할 일은 한 줄에: 앞의 큰 단추 하나와 뒤의 아이콘 단추들. 완료면 큰 단추는 "확인 완료"이고 herdr 로 옮겨 가기는
   *  아이콘으로 물러난다 — 큰 단추가 둘이면 휴대폰 폭에서 아이콘 묶음이 다음 줄로 밀려 줄이 하나 더 생긴다. "변경 읽기"도
   *  그래서 아이콘 묶음에 두고, 창이 넓을 때만 글을 붙인다. */
  private actions(a: AgentView): HTMLElement {
    const control = this.snapshot?.control === true;
    const repo = this.snapshot !== undefined && inRepo(a, this.snapshot);
    const sig = `${a.id}|${a.status}|${a.paneId ?? ""}|${a.sessionId ?? ""}|${a.workspaceId}|${control ? 1 : 0}|${touchFirst.matches ? 1 : 0}|${repo ? 1 : 0}`;
    if (this.actionsCache?.sig === sig) return this.actionsCache.el;
    const row = h("div", { class: "actions" });
    const tools = h("div", { class: "tools" });
    const openTitle = !a.paneId ? t("herdr 밖에서 도는 세션이라 옮겨 갈 pane 이 없습니다.") : control ? t("herdr 화면을 이 pane 으로 옮깁니다 (Enter)") : t("보기 전용으로 띄운 서버라 herdr 화면을 옮기지 않습니다.");
    const openHerdr = (): void => this.callbacks.act({ type: "open-herdr", agent: this.latestAgent(a) });
    const done = a.status === "done" && a.paneId && control;
    if (done) {
      const paneId = a.paneId!;
      row.append(this.button(t("확인 완료"), () => this.callbacks.act({ type: "seen", paneId, undo: false }), { cls: "btn primary", icon: "check", title: t("읽었다고 표시하고 집으로 돌려보냅니다 (D)") }));
    }
    // 손가락 기기에서는 큰 단추로 두지 않는다. 그 기기는 대개 PC 앞이 아니어서 PC 의 herdr 화면을 옮길 일이 드문데, 누르면 PC 의
    // 터미널 창이 앞으로 튀어나오고 완료 표시가 풀린다 — 머리 바로 밑의 넓은 단추라 스크롤하다·알림을 닫다 잘못 눌리기 쉽다.
    if (done || touchFirst.matches) {
      const open = this.tool("open", t("herdr 에서 열기"), openHerdr);
      open.title = `${t("herdr 에서 열기")} — ${openTitle}`;
      open.disabled = !a.paneId || !control;
      tools.append(open);
    } else {
      row.append(this.button(t("herdr 에서 열기"), openHerdr, { cls: "btn primary", icon: "open", disabled: !a.paneId || !control, title: openTitle }));
    }
    if (repo) {
      const diff = this.tool("diff", t("변경 읽기"), () => this.callbacks.act({ type: "diff", agent: this.latestAgent(a) }));
      diff.title = `${t("변경 읽기")} — ${t("이 브랜치가 바꾼 코드와 MR 설명을 읽고, 줄에 댓글을 달아 묻습니다 (G)")}`;
      // 글은 창이 넓을 때만 보인다(style.css 의 .named).
      diff.classList.add("named");
      diff.append(h("span", {}, t("변경 읽기")));
      tools.prepend(diff);
    }
    if (a.sessionId) {
      const id = a.sessionId;
      tools.append(this.tool("copy", t("세션 ID 복사"), () => this.copy(id, id)));
    }
    if (a.paneId && control) {
      const paneId = a.paneId;
      tools.append(
        this.tool("pencil", t("이 pane 의 이름을 바꿉니다"), () => this.callbacks.act({ type: "rename", kind: "pane", id: paneId, current: this.latestAgent(a).paneLabel ?? "", what: t("pane 이름") })),
        this.tool("house", t("집 보기"), () => this.callbacks.act({ type: "select", id: workspaceKey(a.workspaceId), push: true })),
        this.tool("trash", t("이 pane 을 닫습니다 — 에이전트도 함께 꺼집니다"), () => this.callbacks.act({ type: "close", kind: "pane", id: paneId }), true),
      );
    }
    if (tools.childElementCount > 0) row.append(tools);
    const el = h("div", { class: "action-group" }, row);
    this.actionsCache = { sig, el };
    return el;
  }

  /**
   * 하던 일 멈추기. 키 단추의 Esc 와 같은 일이지만 일하는 중일 때만 보이고, 서버가 지금도 일하는지 보고 보낸다 — 질문이 떠 있을
   * 때의 Esc 는 그 질문을 거절한다. 멈춘 뒤의 완료는 서버가 확인한 것으로 적어, 주민이 "다 했어요" 하고 뛰어가지 않는다.
   */
  private stopButton(a: AgentView, paneId: string): HTMLButtonElement {
    const pending = this.stopping.has(paneId);
    const btn = this.button(pending ? t("멈추는 중…") : t("멈추기"), () => {
      if (this.stopping.has(paneId)) return;
      this.stopping.add(paneId);
      this.rerender();
      void post("/api/stop", { paneId })
        .then(() => this.callbacks.toast(t("멈췄습니다"), a.title, "var(--accent)"))
        .catch((e: Error) => this.callbacks.toast(t("멈추지 못했습니다"), e.message, "var(--blocked)"))
        .finally(() => {
          this.stopping.delete(paneId);
          this.rerender();
        });
    }, { cls: "stop", icon: "stop", disabled: pending, title: t("하던 일을 멈춥니다 — 터미널에서 Esc 를 누른 것과 같습니다. Claude 는 백그라운드 에이전트도 멈춥니다.") });
    return btn;
  }

  /** what: 토스트에 띄울 말 — 짧은 값은 그대로, 긴 글은 섹션 이름. */
  private copy(text: string, what: string): void {
    navigator.clipboard.writeText(text).then(
      () => this.callbacks.toast(t("복사했습니다"), what, "var(--accent)"),
      () => this.callbacks.toast(t("복사하지 못했습니다"), what, "var(--blocked)"),
    );
  }

  private textSection(title: string, text: string, key: "prompt" | "reply", agent?: AgentView): HTMLElement {
    const isReply = key === "reply" && agent !== undefined;
    const agentId = agent?.id ?? "";
    const isOpen = this.open[key];
    const made = this.sectionOf[key];
    const truncated = isReply && agent.lastReplyTruncated === true;
    const fullReply = truncated ? getCachedFullReply(agentId, text) : undefined;
    const still = (): boolean => agent !== undefined && this.selectedId === agentId && this.latestAgent(agent).lastReply === text;
    if (truncated && fullReply === undefined && (isOpen || agent.status !== "working")) void awaitFullReply(this, agentId, text, still, () => this.rerender());
    const displayText = fullReply ?? text;
    const long = displayText.length > 420 || hasAtLeastNewlines(displayText, 8);
    const clampStreaming = isReply && agent.status === "working" && long && !isOpen;
    const renderText = clampStreaming ? clampStreamingMarkdown(displayText) : displayText;
    const replyReady = !truncated || fullReply !== undefined;
    let verified: ReplyFiles | undefined = isReply ? getCachedReplyFiles(agentId, displayText) : undefined;
    let noFiles = false;
    let hasCandidates: boolean | undefined;
    if (isReply && verified === undefined && replyReady && !clampStreaming) {
      const sameReply = made !== undefined && made.agentId === agentId && made.displayText === displayText;
      if (sameReply && (made.noFiles || made.hasCandidates === false)) {
        verified = NO_REPLY_FILES;
        noFiles = true;
        hasCandidates = false;
      } else if (sameReply && made.hasCandidates === true) {
        hasCandidates = true;
        if (agent.status !== "working") {
          void awaitReplyFiles(this, agentId, displayText, still, () => this.rerender());
        }
      } else {
        const candidates = extractReplyFiles(displayText);
        hasCandidates = candidates.length > 0;
        if (!hasCandidates) {
          verified = NO_REPLY_FILES;
          noFiles = true;
        } else if (agent.status !== "working") {
          void awaitReplyFiles(this, agentId, displayText, still, () => this.rerender());
        }
      }
    }
    const repo = isReply && agent.repo ? `${agent.repo.host}/${agent.repo.path}` : "";
    // 스냅샷이 올 때마다 다시 그리지만 글(또는 접힌 스트리밍 상단)은 거의 그대로다. 같은 내용이면 큰 문자열 결합·분할 없이
    // 섹션을 그대로 재사용하되, 복사 버튼이 최신 원문을 읽을 수 있게 displayText 등 메타데이터는 항상 최신으로 맞춘다.
    const sameBase =
      made !== undefined &&
      made.agentId === agentId &&
      made.title === title &&
      made.open === isOpen &&
      made.renderText === renderText &&
      made.repo === repo;
    if (sameBase && made.verified === verified) {
      made.displayText = displayText;
      made.rawText = text;
      made.truncated = truncated;
      made.fullLoaded = fullReply !== undefined;
      return made.el;
    }
    const verifiedSig = isReply ? (verified === undefined ? "pending" : JSON.stringify([verified.mr, verified.added, verified.files.map((f) => [f.path, f.diff, f.gone])])) : "";
    if (sameBase && made.verifiedSig === verifiedSig) {
      made.displayText = displayText;
      made.rawText = text;
      made.truncated = truncated;
      made.fullLoaded = fullReply !== undefined;
      made.verified = verified;
      made.noFiles = noFiles;
      if (hasCandidates !== undefined) made.hasCandidates = hasCandidates;
      return made.el;
    }
    const box = h("div", { class: long && !isOpen ? "prose clamp" : "prose" }, prose(renderText, undefined, isReply ? { ...replyLinks(verified), repo: agent.repo } : undefined));
    if (isReply) box.dataset.fileAgent = agentId;
    const head = h("h3", {}, title);
    if (isReply) {
      const n = verified ? viewable(verified).length : 0;
      if (n > 0) {
        head.append(
          this.button(t("파일 {n}", { n }), () => this.callbacks.act({ type: "reply-files", agent: this.latestAgent(agent) }), {
            cls: "",
            icon: "file",
            title: t("마지막 응답에 언급된 파일 목록을 보고 미리 봅니다"),
          }),
        );
      }
      head.append(
        this.button(t("크게 보기"), () => this.callbacks.act({ type: "reply", agent: this.latestAgent(agent) }), {
          cls: "",
          icon: "expand",
          title: t("마지막 응답을 큰 창으로 읽고 코멘트를 보냅니다 (A)"),
        }),
      );
    }
    head.append(
      this.button(
        t("복사"),
        () => {
          const cur = this.sectionOf[key];
          const curRaw = cur?.rawText ?? text;
          const curDisplay = cur?.displayText ?? displayText;
          const curTruncated = cur?.truncated ?? truncated;
          const curFullLoaded = cur?.fullLoaded ?? fullReply !== undefined;
          if (curTruncated && !curFullLoaded) {
            void ensureFullReply(agentId, curRaw).then((loaded) => this.copy(loaded ?? curRaw, title));
            return;
          }
          this.copy(curDisplay, title);
        },
        { cls: "", icon: "copy", title: t("이 글을 클립보드에 복사합니다") },
      ),
    );
    if (long) {
      head.append(
        this.button(isOpen ? t("접기") : t("펼치기"), () => {
          this.open[key] = !this.open[key];
          this.rerender();
        }, { cls: "" }),
      );
    }
    const el = h("section", {}, head, box);
    this.sectionOf[key] = {
      agentId,
      title,
      open: isOpen,
      displayText,
      renderText,
      rawText: text,
      truncated,
      fullLoaded: fullReply !== undefined,
      verified,
      verifiedSig,
      repo,
      noFiles,
      hasCandidates,
      el,
    };
    return el;
  }

  /**
   * 방금 친 명령과 그 결과(`/context`, `/kickoff status`). 모델의 응답이 아니라서 "마지막 응답"을 바꾸지 않고 그 위에 따로 둔다 —
   * 지시나 응답이 새로 오면 사라진다. 터미널에 찍힌 글이라 고정폭으로 보이고, 줄은 창 폭에서 접는다. 칸을 맞춘 결과(`/context` 의
   * 표 — 줄 안에 빈칸이 셋 넘게 이어지거나 깊이 들여 쓴 줄이 있다)만 접지 않고 옆으로 민다. 접으면 칸이 무너진다.
   */
  private commandCache?: { stamp: string; el: HTMLElement };

  private commandSection(command: string, output: string): HTMLElement {
    const stamp = `${command}\u0000${output}`;
    if (this.commandCache?.stamp === stamp) return this.commandCache.el;
    const head = h("h3", {}, t("명령 결과"), h("span", { class: "hint", title: command }, command));
    head.append(this.button(t("복사"), () => this.copy(output, t("명령 결과")), { cls: "", icon: "copy", title: t("이 글을 클립보드에 복사합니다") }));
    const el = h("section", { class: "command" }, head, h("pre", { class: /\S {3,}\S|^ {4,}\S/m.test(output) ? "prose grid" : "prose" }, output));
    this.commandCache = { stamp, el };
    return el;
  }

  /**
   * 대화를 요약(컴팩션)한 것이 로그의 가장 새 일일 때 세우는 한 줄. 요약 본문은 싣지 않는다 — 길고, 에이전트가 이어 일하려고 읽는
   * 글이라 사람에게는 쓸모가 적다(원문은 활동 로그의 같은 줄을 눌러 펼친다). "마지막 응답"은 요약 전의 응답 그대로 둔다.
   * 명령 결과처럼 지시나 응답이 새로 오면 사라진다.
   */
  private summarizedEl?: HTMLElement;

  private summarizedNote(): HTMLElement {
    return (this.summarizedEl ??= h("section", { class: "summarized" }, h("div", { class: "prose" }, icon("short"), t("대화를 요약했습니다"))));
  }

  /** 일하는 중에 보내 아직 줄에 서 있는 지시. 에이전트가 읽기 전이라 "마지막 지시"는 그대로다 — 보낸 글이 어디 갔는지 여기서 보인다. */
  private queuedCache?: { stamp: string; el: HTMLElement };

  private queuedSection(queued: string[]): HTMLElement {
    const stamp = queued.join("\u0000");
    if (this.queuedCache?.stamp === stamp) return this.queuedCache.el;
    const hint = t("하던 일이 끊기는 대로 읽습니다");
    const head = h("h3", {}, t("줄 선 지시"), h("span", { class: "hint", title: hint }, hint));
    const el = h("section", { class: "queued" }, head, ...queued.map((q) => h("div", { class: "prose" }, prose(q))));
    this.queuedCache = { stamp, el };
    return el;
  }

  /** SSE `a.recent` 를 누적 라이브 목록(`this.logLive`, 최신순)에 병합한다. */
  private mergeLogLive(recent: Activity[]): void {
    if (this.logLastRecent === recent) return;
    this.logLastRecent = recent;
    const rev = [...recent].reverse();
    if (rev.length === 0) {
      if (this.logLive.length > 0) this.logLiveRev += 1;
      this.logLive = [];
      this.logOlder = [];
      this.logCursor = null;
      this.logHasMore = false;
      this.logLoadError = null;
      this.logEpoch += 1;
      this.logAutoFills = 0;
      this.logAutoPaused = false;
      return;
    }
    if (this.logLive.length === 0) {
      this.logLive = rev;
      this.logLiveRev += 1;
      return;
    }
    // 일시적인 thinking 이 직전 맨 위에 있었다가 다음 활동으로 교체된 경우 앞머리를 떼고 겹침을 찾는다.
    let base = this.logLive;
    if (base[0]?.kind === "thinking" && rev[0]?.kind !== "thinking") base = base.slice(1);
    const baseSigs = base.slice(0, rev.length).map(activitySig);
    let overlap = -1;
    for (let k = 0; k < rev.length; k += 1) {
      const len = Math.min(rev.length - k, baseSigs.length);
      let ok = len > 0;
      for (let i = 0; ok && i < len; i += 1) {
        if (activitySig(rev[k + i]!) !== baseSigs[i]) ok = false;
      }
      if (ok) {
        overlap = k;
        break;
      }
    }
    if (overlap >= 0) {
      const len = Math.min(rev.length - overlap, base.length);
      let changed = overlap > 0 || base !== this.logLive;
      for (let i = 0; !changed && i < len; i += 1) {
        if (Boolean(rev[overlap + i]!.error) !== Boolean(base[i]!.error)) changed = true;
      }
      if (changed) {
        this.logLive = [...rev.slice(0, overlap + len), ...base.slice(len)];
        if (this.logLive.length > MAX_LOG_ITEMS) this.logLive.length = MAX_LOG_ITEMS;
        this.logLiveRev += 1;
      }
    } else {
      // 세션 리셋(/clear)이나 한 틱에 16건 이상 진행 — 과거 버퍼를 비워 정합성을 지킨다.
      this.logLive = rev;
      this.logLiveRev += 1;
      this.logOlder = [];
      this.logCursor = null;
      this.logHasMore = true;
      this.logLoadError = null;
      this.logEpoch += 1;
      this.logAutoFills = 0;
      this.logAutoPaused = false;
    }
  }

  private onLogFilterChange(persist = true): void {
    if (persist) saveLogFilter(this.logFilter);
    this.logOlder = [];
    this.logCursor = null;
    this.logHasMore = true;
    this.logLoading = false;
    this.logLoadError = null;
    this.logEpoch += 1;
    this.logAutoFills = 0;
    this.logAutoPaused = false;
    this.logWindow = null;
    if (this.logCache?.el.isConnected) this.refreshLogSection();
    else this.rerender();
  }

  /** 상태 창 전체를 다시 그리지 않고 활동 로그 섹션만 제자리에서 갱신한다(페이징·필터 시 pinPoint/전체 레이아웃 회피). */
  private refreshLogSection(): void {
    const agent = this.snapshot?.agents.find((x) => x.id === this.selectedId);
    if (!agent || !this.logCache?.el.isConnected) {
      this.lastRender = null;
      if (this.snapshot) this.render(this.snapshot, this.selectedId);
      return;
    }
    this.logSection(agent);
  }

  private applyLogQuery(raw: string): void {
    clearTimeout(this.logSearchTimer);
    this.logSearchTimer = undefined;
    const next = raw.trim();
    if ((this.logFilter.query ?? "") === next) return;
    this.logFilter.query = next;
    this.onLogFilterChange(false);
  }

  private scheduleLogQuery(raw: string): void {
    clearTimeout(this.logSearchTimer);
    this.logSearchTimer = setTimeout(() => this.applyLogQuery(raw), LOG_SEARCH_DEBOUNCE_MS);
  }

  private toggleLogKind(kind: ActivityKind): void {
    const idx = this.logFilter.kinds.indexOf(kind);
    if (idx >= 0) {
      this.logFilter.kinds.splice(idx, 1);
      if (kind === "tool") this.logFilter.tools = [];
    } else {
      this.logFilter.kinds.push(kind);
    }
    this.onLogFilterChange();
  }

  private toggleLogTool(cat: ToolCategory): void {
    const idx = this.logFilter.tools.indexOf(cat);
    if (idx >= 0) {
      this.logFilter.tools.splice(idx, 1);
    } else {
      if (!this.logFilter.kinds.includes("tool")) this.logFilter.kinds.push("tool");
      this.logFilter.tools.push(cat);
    }
    this.onLogFilterChange();
  }

  private toggleLogError(): void {
    this.logFilter.errorOnly = !this.logFilter.errorOnly;
    this.onLogFilterChange();
  }

  private resetLogFilter(): void {
    clearTimeout(this.logSearchTimer);
    this.logSearchTimer = undefined;
    this.logFilter = emptyActivityFilter();
    this.logSearchOpen = false;
    if (this.logCache) {
      this.logCache.searchInput.value = "";
      this.logCache.searchClear.hidden = true;
      this.syncLogSearchOpen(this.logCache);
    }
    this.onLogFilterChange();
  }

  private syncLogSearchOpen(cache: LogCache): void {
    const open = this.logSearchOpen || Boolean(this.logFilter.query) || Boolean(cache.searchInput.value);
    cache.searchBox.hidden = !open;
    cache.searchToggle.hidden = open;
    cache.searchToggle.setAttribute("aria-expanded", String(open));
  }

  private buildLogFilters(cache: LogCache, fSig: string): void {
    if (cache.filterSig === fSig) return;
    cache.filterSig = fSig;
    const f = this.logFilter;
    const primary: Array<{ kind: ActivityKind; icon: IconName; label: string }> = [
      { kind: "user", icon: "person", label: t("지시") },
      { kind: "text", icon: "chat", label: t("응답") },
      { kind: "tool", icon: "bolt", label: t("도구") },
      { kind: "compact", icon: "fold", label: t("요약") },
    ];
    const pNodes: HTMLElement[] = primary.map((item) => {
      const on = f.kinds.includes(item.kind);
      const btn = h(
        "button",
        { class: on ? "log-chip on" : "log-chip", type: "button", title: item.label, "aria-label": item.label, "aria-pressed": String(on) },
        icon(item.icon),
        h("span", {}, item.label),
      );
      btn.addEventListener("click", () => this.toggleLogKind(item.kind));
      return btn;
    });
    const errLabel = t("실패");
    const errBtn = h(
      "button",
      { class: f.errorOnly ? "log-chip err on" : "log-chip err", type: "button", title: errLabel, "aria-label": errLabel, "aria-pressed": String(f.errorOnly) },
      icon("info"),
      h("span", {}, errLabel),
    );
    errBtn.addEventListener("click", () => this.toggleLogError());
    pNodes.push(errBtn);
    cache.filterBar.replaceChildren(...pNodes);

    const showTools = f.kinds.includes("tool") || f.tools.length > 0;
    cache.subBar.hidden = !showTools;
    if (showTools) {
      const sub: Array<{ cat: ToolCategory; icon: IconName; label: string }> = [
        { cat: "shell", icon: "bolt", label: t("실행") },
        { cat: "read", icon: "file", label: t("읽기") },
        { cat: "edit", icon: "pencil", label: t("수정") },
        { cat: "search", icon: "search", label: t("검색") },
        { cat: "agent", icon: "people", label: t("위임") },
        { cat: "web", icon: "globe", label: t("웹") },
        { cat: "plan", icon: "list", label: t("계획") },
        { cat: "mcp", icon: "plug", label: "MCP" },
        { cat: "other", icon: "box", label: t("기타") },
      ];
      cache.subBar.replaceChildren(
        ...sub.map((item) => {
          const on = f.tools.includes(item.cat);
          const btn = h(
            "button",
            { class: on ? "log-chip on" : "log-chip", type: "button", "aria-pressed": String(on) },
            icon(item.icon),
            h("span", {}, item.label),
          );
          btn.addEventListener("click", () => this.toggleLogTool(item.cat));
          return btn;
        }),
      );
    } else {
      cache.subBar.replaceChildren();
    }
    cache.resetBtn.hidden = !isFilterActive(f);
  }

  private async loadMoreLogs(agentId: string, manual = false): Promise<void> {
    if (this.logLoading || !this.logHasMore || this.selectedId !== agentId) return;
    if (this.logLive.length + this.logOlder.length >= MAX_LOG_ITEMS) {
      this.logHasMore = false;
      this.refreshLogSection();
      return;
    }
    if (manual) this.logAutoPaused = false;
    const epoch = this.logEpoch;
    this.logLoading = true;
    this.logLoadError = null;
    this.refreshLogSection();

    try {
      const query = new URLSearchParams({ agent: agentId, limit: String(LOG_PAGE_SIZE) });
      if (this.logCursor !== null) query.set("before", String(this.logCursor));
      if (this.logFilter.kinds.length > 0) query.set("kinds", this.logFilter.kinds.join(","));
      if (this.logFilter.tools.length > 0) query.set("tools", this.logFilter.tools.join(","));
      if (this.logFilter.errorOnly) query.set("error", "1");
      if (this.logFilter.query) query.set("q", this.logFilter.query);
      const res = await fetch(`/api/activities?${query}`, { headers: headers() });
      if (!res.ok) throw new Error(t("이전 로그를 불러오지 못했습니다."));
      const page = (await res.json()) as ActivityPage;
      if (epoch !== this.logEpoch || this.selectedId !== agentId) return;

      const liveBySig = new Map<string, ActivityPageItem[]>();
      for (const a of this.logLive) {
        const sig = activitySig(a);
        const bucket = liveBySig.get(sig);
        if (bucket) bucket.push(a);
        else liveBySig.set(sig, [a]);
      }
      const existing = new Set<string>(liveBySig.keys());
      for (const a of this.logOlder) existing.add(a.ref ?? activitySig(a));
      let added = 0;
      for (const item of page.items) {
        const sig = activitySig(item);
        const liveBucket = liveBySig.get(sig);
        if (liveBucket) {
          // logLive 에 ref 없는 사본이 있으면 받아 온 ref 를 채워 이후 원문 조회가 바로 ref 경로를 타게 한다.
          if (item.ref) {
            const target = liveBucket.find((a) => !a.ref);
            if (target) target.ref = item.ref;
          }
          continue;
        }
        const key = item.ref ?? sig;
        if (existing.has(key) || existing.has(sig)) continue;
        existing.add(key);
        this.logOlder.push(item);
        added += 1;
        if (this.logLive.length + this.logOlder.length >= MAX_LOG_ITEMS) break;
      }
      this.logCursor = page.nextBefore;
      this.logHasMore = page.hasMore && this.logLive.length + this.logOlder.length < MAX_LOG_ITEMS;
      // 빈 8MB 청크가 돌아왔을 때 센티넬이 화면 안에 남아 연쇄 요청하는 것을 막는다(버튼 클릭으로 추가 스캔 가능).
      if (added > 0) this.logAutoPaused = false;
      else if (page.hasMore) this.logAutoPaused = true;
    } catch {
      if (epoch !== this.logEpoch || this.selectedId !== agentId) return;
      this.logLoadError = t("이전 로그를 불러오지 못했습니다.");
    } finally {
      if (epoch === this.logEpoch && this.selectedId === agentId) {
        this.logLoading = false;
        this.refreshLogSection();
      }
    }
  }

  /** 펼친 원문 상자의 실제 점유 높이(상하 마진 포함)를 잰다. */
  private measureDetailHeight(el: HTMLElement): number {
    const cs = getComputedStyle(el);
    return Math.round(el.getBoundingClientRect().height + (parseFloat(cs.marginTop) || 0) + (parseFloat(cs.marginBottom) || 0));
  }

  /** 캐시된 리스트 시작 위치로 현재 뷰포트에 보이는 행 구간만 빠르게 계산한다(평소 스크롤 중 레이아웃 읽기 0회). */
  private visibleLogRange(cache: LogCache): { visStart: number; visEnd: number } {
    if (cache.listTop < 0) {
      const bodyRect = this.body.getBoundingClientRect();
      const listRect = cache.list.getBoundingClientRect();
      cache.listTop = listRect.top - bodyRect.top + this.body.scrollTop;
      cache.clientH = this.body.clientHeight;
    }
    const openIdx = this.logOpen ? cache.entries.findIndex((e) => e.key === this.logOpen) : -1;
    const extra = openIdx >= 0 ? this.logDetailHeight : 0;
    const viewTop = this.body.scrollTop - cache.listTop;
    const viewBottom = viewTop + cache.clientH;
    const rowH = this.logRowHeight;
    const indexAt = (y: number): number => {
      if (extra <= 0) return Math.floor(y / rowH);
      const detailTop = (openIdx + 1) * rowH;
      if (y <= detailTop) return Math.floor(y / rowH);
      if (y < detailTop + extra) return openIdx;
      return Math.floor((y - extra) / rowH);
    };
    const total = cache.entries.length;
    const visStart = Math.max(0, Math.min(total, indexAt(viewTop)));
    const visEnd = Math.max(visStart, Math.min(total, indexAt(viewBottom) + 1));
    return { visStart, visEnd };
  }

  /** 현재 뷰포트에 보이는 활동 로그 구간 + 여유 오버스캔을 계산한다(80건 초과 시 슬라이딩 윈도우). */
  private computeLogWindow(cache: LogCache): { start: number; end: number } {
    const total = cache.entries.length;
    if (total <= LOG_VIRTUAL_MIN) return { start: 0, end: total };
    if (!cache.list.isConnected) return { start: 0, end: Math.min(total, LOG_VIRTUAL_MIN) };
    const openIdx = this.logOpen ? cache.entries.findIndex((e) => e.key === this.logOpen) : -1;
    if (openIdx >= 0) {
      const openEl = cache.list.querySelector<HTMLElement>("li.log-detail");
      if (openEl?.isConnected) {
        const hPx = this.measureDetailHeight(openEl);
        if (hPx > 0) this.logDetailHeight = hPx;
      }
    }
    const { visStart, visEnd } = this.visibleLogRange(cache);
    let start = Math.max(0, visStart - LOG_OVERSCAN);
    let end = Math.min(total, visEnd + LOG_OVERSCAN);
    if (end <= start) {
      start = 0;
      end = Math.min(total, LOG_OVERSCAN * 2 + 10);
    }
    return { start, end };
  }

  private renderLogRows(cache: LogCache, win: { start: number; end: number }): void {
    const total = cache.entries.length;
    const nodes: HTMLElement[] = [];
    const pool = cache.rows;
    let openedInList = false;
    const openIdx = this.logOpen ? cache.entries.findIndex((e) => e.key === this.logOpen) : -1;
    const extra = openIdx >= 0 ? this.logDetailHeight : 0;

    if (total > LOG_VIRTUAL_MIN && win.start > 0) {
      const topPx = `${win.start * this.logRowHeight + (openIdx >= 0 && openIdx < win.start ? extra : 0)}px`;
      if (cache.topSpacer.style.height !== topPx) cache.topSpacer.style.height = topPx;
      nodes.push(cache.topSpacer);
    }

    for (let i = win.start; i < win.end; i += 1) {
      const { item, n, key } = cache.entries[i]!;
      const ref = expandable(item) ? key : undefined;
      const open = ref !== undefined && ref === this.logOpen;
      const prevOpen = openIdx > 0 && i === openIdx - 1;
      const cls = [item.error ? "err" : "", i === 0 ? "latest" : "", ref ? "more" : "", open ? "open" : "", prevOpen ? "prev-open" : ""].filter(Boolean).join(" ");
      const rowSig = `${item.kind}|${cls}`;
      const prev = pool.get(key);
      let row: HTMLLIElement;
      if (prev && prev.sig === rowSig) {
        row = prev.el;
        // LRU 갱신(최근에 쓰인 노드를 뒤로 이동).
        pool.delete(key);
        pool.set(key, prev);
      } else {
        const { icon: kind, text: line } = activityParts(item);
        const text = h("span", {}, item.error ? t("{line} — 실패", { line }) : line);
        text.title = line;
        row = h("li", cls ? { class: cls } : {}, h("time", {}, clock(item.at)), kind ? icon(kind) : h("i", {}), text);
        row.dataset.k = `log:${key}`;
        if (ref) {
          row.tabIndex = 0;
          row.setAttribute("role", "button");
          row.setAttribute("aria-expanded", String(open));
        }
        pool.delete(key);
        pool.set(key, { sig: rowSig, el: row });
      }
      if (ref && ref === this.logRevealKey) {
        this.logReveal = row;
        this.logRevealKey = null;
      }
      nodes.push(row);
      if (open) {
        openedInList = true;
        nodes.push(this.logDetail(cache.agentId, item, n));
      }
    }

    if (total > LOG_VIRTUAL_MIN && win.end < total) {
      const botPx = `${(total - win.end) * this.logRowHeight + (openIdx >= win.end ? extra : 0)}px`;
      if (cache.botSpacer.style.height !== botPx) cache.botSpacer.style.height = botPx;
      nodes.push(cache.botSpacer);
    }

    // 풀 크기 상한 유지(오래 안 쓰인 행만 제거).
    while (pool.size > LOG_ROW_POOL_MAX) {
      const oldest = pool.keys().next().value;
      if (oldest === undefined) break;
      pool.delete(oldest);
    }

    if (this.logOpen && !openedInList) this.unwatchLog(this.logOpen);
    this.logWindow = win;

    const list = cache.list;
    const cur = list.childNodes;
    let sameList = cur.length === nodes.length;
    for (let i = 0; sameList && i < cur.length; i += 1) if (cur[i] !== nodes[i]) sameList = false;
    if (!sameList) {
      if (cache.el.isConnected) this.ensurePinned();
      const keep = new Set<Node>(nodes);
      for (const old of [...list.childNodes]) if (!keep.has(old)) old.remove();
      let at = list.firstChild;
      for (const node of nodes) {
        if (node === at) at = at.nextSibling;
        else list.insertBefore(node, at);
      }
      // 행 높이는 최초 1회만 측정해 매 리윈도우마다 강제 동기 리플로우를 유발하지 않는다.
      if (!this.logRowHeightMeasured) {
        const sample = list.querySelector<HTMLLIElement>("li:not(.log-spacer):not(.log-detail):not(.open)");
        if (sample) {
          const hPx = sample.getBoundingClientRect().height;
          if (hPx >= 18 && hPx <= 60) {
            this.logRowHeight = Math.round(hPx);
            this.logRowHeightMeasured = true;
          }
        }
      }
      // 펼친 원문 높이를 기억해 오버스캔 밖으로 벗어날 때 topSpacer 로 정확히 보정한다.
      if (openedInList) {
        const openEl = list.querySelector<HTMLElement>("li.log-detail");
        if (openEl) {
          const hPx = this.measureDetailHeight(openEl);
          if (hPx > 0) this.logDetailHeight = hPx;
        }
      }
    }
  }

  private syncLogWindow(): void {
    const cache = this.logCache;
    if (!cache || !cache.el.isConnected || cache.entries.length <= LOG_VIRTUAL_MIN) return;
    const total = cache.entries.length;
    const { visStart, visEnd } = this.visibleLogRange(cache);
    const cur = this.logWindow;
    if (cur) {
      const topOk = cur.start === 0 || visStart >= cur.start + LOG_REWINDOW_MARGIN;
      const botOk = cur.end >= total || visEnd <= cur.end - LOG_REWINDOW_MARGIN;
      if (topOk && botOk) return;
    }
    cache.listTop = -1;
    const win = this.computeLogWindow(cache);
    if (cur && cur.start === win.start && cur.end === win.end) return;
    this.renderLogRows(cache, win);
  }

  private logSection(a: AgentView): HTMLElement {
    this.mergeLogLive(a.recent);
    const openGot = this.logOpen ? this.logText.get(this.logOpen) : undefined;
    const openState = this.logOpen ? `${this.logOpen}:${openGot?.text !== undefined ? "ok" : openGot?.error ? `err:${openGot.error}` : "wait"}` : "";
    const fSig = filterSig(this.logFilter);
    const olderSig = `${this.logOlder.length}:${this.logCursor ?? ""}:${this.logHasMore ? 1 : 0}:${this.logLoading ? 1 : 0}:${this.logLoadError ?? ""}:${this.logAutoPaused ? 1 : 0}`;
    const sig = `${a.id}|${fSig}|${openState}|${this.logRevealKey ?? ""}|${olderSig}|${this.logLiveRev}|${this.logSearchOpen ? 1 : 0}`;
    if (this.logCache?.sig === sig) return this.logCache.el;

    let cache = this.logCache;
    if (!cache) {
      const resetBtn = h("button", { class: "log-reset", type: "button", hidden: "" }, t("초기화"));
      resetBtn.addEventListener("click", () => this.resetLogFilter());
      const head = h("div", { class: "log-head" }, h("h3", {}, t("활동 로그")), resetBtn);
      const searchToggle = h(
        "button",
        {
          class: "log-search-toggle",
          type: "button",
          title: t("활동 로그 검색"),
          "aria-label": t("활동 로그 검색"),
          "aria-expanded": "false",
        },
        icon("search"),
      );
      const searchInput = h("input", {
        class: "log-search-input",
        type: "search",
        placeholder: t("키워드 검색…"),
        "aria-label": t("활동 로그 검색"),
        spellcheck: "false",
        autocomplete: "off",
      });
      const searchClear = h(
        "button",
        { class: "log-search-clear", type: "button", hidden: "", title: t("검색어 지우기"), "aria-label": t("검색어 지우기") },
        icon("close"),
      );
      const searchBox = h("label", { class: "log-search", hidden: "" }, icon("search"), searchInput, searchClear);
      const filterBar = h("div", { class: "log-filters", role: "group", "aria-label": t("활동 필터") });
      const toolbar = h("div", { class: "log-toolbar" }, searchToggle, searchBox, filterBar);
      const subBar = h("div", { class: "log-subfilters", role: "group", "aria-label": t("도구 필터"), hidden: "" });
      const list = h("ol", { class: "log" });
      const topSpacer = h("li", { class: "log-spacer", "aria-hidden": "true" });
      const botSpacer = h("li", { class: "log-spacer", "aria-hidden": "true" });
      const empty = h("div", { class: "log-empty", hidden: "" }, t("조건에 맞는 활동이 없습니다."));
      const foot = h("div", { class: "log-foot" });
      const sentinel = h("div", { class: "log-sentinel", "aria-hidden": "true" });
      const el = h("section", {}, head, toolbar, subBar, list, empty, foot, sentinel);
      cache = {
        sig: "",
        filterSig: "",
        el,
        list,
        topSpacer,
        botSpacer,
        filterBar,
        subBar,
        searchToggle,
        searchBox,
        searchInput,
        searchClear,
        resetBtn,
        empty,
        foot,
        sentinel,
        agentId: a.id,
        entries: [],
        entryByKey: new Map(),
        rows: new Map(),
        listTop: -1,
        clientH: 0,
      };
      searchToggle.addEventListener("click", () => {
        this.logSearchOpen = true;
        this.syncLogSearchOpen(cache!);
        searchInput.focus();
      });
      searchInput.addEventListener("input", () => {
        searchClear.hidden = !searchInput.value;
        this.scheduleLogQuery(searchInput.value);
      });
      searchInput.addEventListener("compositionend", () => {
        searchClear.hidden = !searchInput.value;
        this.scheduleLogQuery(searchInput.value);
      });
      searchInput.addEventListener("blur", () => {
        if (!searchInput.value && !this.logFilter.query) {
          this.logSearchOpen = false;
          this.syncLogSearchOpen(cache!);
        }
      });
      searchInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.isComposing) {
          e.preventDefault();
          this.applyLogQuery(searchInput.value);
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          if (searchInput.value) {
            searchInput.value = "";
            searchClear.hidden = true;
            this.applyLogQuery("");
          } else {
            this.logSearchOpen = false;
            this.syncLogSearchOpen(cache!);
            searchToggle.focus();
          }
        }
      });
      searchClear.addEventListener("pointerdown", (e) => e.preventDefault());
      searchClear.addEventListener("click", () => {
        searchInput.value = "";
        searchClear.hidden = true;
        this.applyLogQuery("");
        searchInput.focus();
      });
      // 행별 리스너 대신 목록에 한 번만 위임해 스크롤·가상화 시 클로저 할당을 없앤다.
      list.addEventListener("click", (e) => {
        const target = e.target as Element;
        if (target.closest(".log-detail")) return;
        if (!window.getSelection()?.isCollapsed) return;
        const row = target.closest<HTMLLIElement>("li.more[data-k]");
        const found = row?.dataset.k ? cache!.entryByKey.get(row.dataset.k) : undefined;
        if (found) this.toggleLog(cache!.agentId, found.item, found.n);
      });
      list.addEventListener("keydown", (e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        const target = e.target as HTMLElement;
        if (!target.matches("li.more[data-k]")) return;
        e.preventDefault();
        const found = target.dataset.k ? cache!.entryByKey.get(target.dataset.k) : undefined;
        if (found) this.toggleLog(cache!.agentId, found.item, found.n);
      });
      this.logCache = cache;
    }
    cache.agentId = a.id;
    cache.listTop = -1;
    if (document.activeElement !== cache.searchInput && cache.searchInput.value !== (this.logFilter.query ?? "")) {
      cache.searchInput.value = this.logFilter.query ?? "";
      cache.searchClear.hidden = !cache.searchInput.value;
    }
    this.syncLogSearchOpen(cache);
    this.buildLogFilters(cache, fSig);

    const filtered: ActivityPageItem[] = [];
    const seenSig = new Set<string>();
    for (const item of this.logLive) {
      if (!matchesActivityFilter(item, this.logFilter)) continue;
      filtered.push(item);
      seenSig.add(activitySig(item));
    }
    // 과거 활동(logOlder)은 배열 참조·길이·필터 시그니처가 같으면 필터링과 서명 계산을 캐시해 매초 재순회를 피한다.
    let olderCache = this.logOlderFiltered;
    if (!olderCache || olderCache.ref !== this.logOlder || olderCache.len !== this.logOlder.length || olderCache.fSig !== fSig) {
      const items: Array<{ item: ActivityPageItem; sig: string }> = [];
      for (const item of this.logOlder) {
        if (!matchesActivityFilter(item, this.logFilter)) continue;
        items.push({ item, sig: activitySig(item) });
      }
      olderCache = { ref: this.logOlder, len: this.logOlder.length, fSig, items };
      this.logOlderFiltered = olderCache;
    }
    for (const { item, sig: itemSig } of olderCache.items) {
      if (seenSig.has(itemSig)) continue;
      filtered.push(item);
      if (filtered.length >= MAX_LOG_ITEMS) break;
    }

    const seen = new Map<string, number>();
    const entryByKey = new Map<string, { item: ActivityPageItem; n: number; key: string }>();
    cache.entries = filtered.map((item) => {
      const same = `${item.at}\n${item.text}`;
      const n = seen.get(same) ?? 0;
      seen.set(same, n + 1);
      const entry = { item, n, key: logKey(item, n) };
      entryByKey.set(`log:${entry.key}`, entry);
      return entry;
    });
    cache.entryByKey = entryByKey;

    cache.empty.hidden = cache.entries.length > 0 || this.logLoading;
    const win = this.computeLogWindow(cache);
    this.renderLogRows(cache, win);

    // 하단 상태 표시 및 센티넬 감시
    this.logMoreWatch.unobserve(cache.sentinel);
    cache.foot.className = "log-foot";
    if (this.logLoading) {
      cache.foot.replaceChildren(t("이전 로그를 불러오는 중…"));
    } else if (this.logLoadError) {
      cache.foot.className = "log-foot err";
      const retry = h("button", { type: "button" }, t("이전 로그 더 보기"));
      retry.addEventListener("click", () => void this.loadMoreLogs(a.id, true));
      cache.foot.replaceChildren(h("span", {}, `${this.logLoadError} `), retry);
    } else if (this.logHasMore && a.hasLog) {
      const more = h("button", { type: "button" }, t("이전 로그 더 보기"));
      more.addEventListener("click", () => void this.loadMoreLogs(a.id, true));
      cache.foot.replaceChildren(more);
      if (!this.logAutoPaused && cache.entries.length >= LOG_MIN_FILL) this.logMoreWatch.observe(cache.sentinel);
    } else if (this.logLive.length + this.logOlder.length >= MAX_LOG_ITEMS) {
      cache.foot.replaceChildren(t("최근 {n}건까지 표시", { n: MAX_LOG_ITEMS }));
    } else if (this.logOlder.length > 0) {
      cache.foot.replaceChildren(t("로그의 처음입니다"));
    } else {
      cache.foot.replaceChildren();
    }

    // 필터가 켜져 있는데 표시 건수가 적으면 자동으로 과거 청크를 최대 2회까지만 불러 채운다.
    if (
      a.hasLog &&
      isFilterActive(this.logFilter) &&
      cache.entries.length < LOG_MIN_FILL &&
      this.logAutoFills < LOG_MAX_AUTO_FILLS &&
      this.logHasMore &&
      !this.logLoading &&
      !this.logLoadError
    ) {
      this.logAutoFills += 1;
      queueMicrotask(() => void this.loadMoreLogs(a.id));
    }

    cache.sig = sig;
    return cache.el;
  }

  /**
   * 다시 지은 뒤에도 화면의 같은 높이에 있어야 할 것 — 펼쳐 읽던 원문이 보이면 그 상자(다시 지어도 같은 노드다),
   * 아니면 화면 위 끝 아래에서 처음 시작하는 덩어리. 걸친 덩어리는 고르지 않는다: 그 안의 글이 바뀌면 높이가 바뀌어도
   * 머리는 그대로라 그 아래가 밀린다. 덩어리는 다시 지으면 새 노드가 되므로 data-k 열쇠로 다시 찾는다. 활동 로그
   * 머리가 보이면 로그가 붙들려 새 줄이 맨 위에 보이며 붙고, 로그 안으로 내려가 있으면 읽던 줄이 붙들린다.
   */
  private pinPoint(): { node?: Element; key?: string; top: number } | undefined {
    const detail = this.visibleLogDetail();
    if (detail) return { node: detail, top: detail.getBoundingClientRect().top };
    const view = this.body.getBoundingClientRect();
    // 터미널 미리보기를 보고 있으면 그것을 붙든다(다시 지어도 같은 노드다). 그 위의 마지막 응답은 에이전트가 말을 이을
    // 때마다 줄 수가 바뀌는데(agy 는 도구를 부를 때마다 한두 문장을 적는다), 위쪽 덩어리를 붙들면 그때마다 흐르는 화면이
    // 통째로 오르내린다. 화면에 조금 걸친 정도면 평소대로 위쪽을 붙든다.
    const screen = this.preview.el.isConnected ? this.preview.el.getBoundingClientRect() : undefined;
    if (screen && Math.min(screen.bottom, view.bottom) - Math.max(screen.top, view.top) >= PIN_SCREEN_PX) return { node: this.preview.el, top: screen.top };
    // 먼저 직계 섹션([data-k])만 검사하고, 뷰포트 상단이 활동 로그 섹션 안에 걸린 경우에만 <ol> 안의 <li> 를 훑는다.
    for (const child of this.body.children) {
      if (!(child instanceof HTMLElement)) continue;
      const k = child.dataset.k;
      if (!k) continue;
      const rect = child.getBoundingClientRect();
      if (rect.top >= view.top) return rect.top < view.bottom ? { key: k, top: rect.top } : undefined;
      if (k === "log" && rect.bottom > view.top && this.logCache?.list.isConnected) {
        const hit = findPinnedLogRow(this.logCache.list.children, view.top, view.bottom);
        if (hit !== undefined) return hit ?? undefined;
      }
    }
    return undefined;
  }

  /** data-k 열쇠로 기준 요소를 O(1) 또는 섹션 직계 자식 범위에서 찾는다(전체 querySelectorAll 회피). */
  private findPinnedEl(key: string | undefined): HTMLElement | undefined {
    if (!key) return undefined;
    if (key.startsWith("log:")) {
      const cached = this.logCache?.rows.get(key.slice(4))?.el;
      if (cached?.isConnected) return cached;
      const list = this.logCache?.list;
      if (list?.isConnected) {
        for (const child of list.children) {
          if (child instanceof HTMLElement && child.dataset.k === key) return child;
        }
      }
      return undefined;
    }
    for (const child of this.body.children) {
      if (child instanceof HTMLElement && child.dataset.k === key) return child;
    }
    return undefined;
  }

  /** 화면 안에 들어와 있는 펼친 원문 상자. */
  private visibleLogDetail(): HTMLElement | undefined {
    const el = this.logOpen ? this.logText.get(this.logOpen)?.el : undefined;
    if (!el?.isConnected) return undefined;
    const box = el.getBoundingClientRect();
    const view = this.body.getBoundingClientRect();
    return box.bottom > view.top && box.top < view.bottom ? el : undefined;
  }

  private unwatchLog(ref: string): void {
    const entry = this.logText.get(ref);
    if (!entry?.mark) return;
    this.stuckWatch.unobserve(entry.mark);
    entry.mark.nextElementSibling?.classList.remove("stuck");
  }

  private pruneLogText(): void {
    if (this.logText.size <= MAX_LOG_TEXT) return;
    for (const [k, v] of this.logText) {
      if (this.logText.size <= MAX_LOG_TEXT) break;
      if (k === this.logOpen) continue;
      if (v.mark) this.stuckWatch.unobserve(v.mark);
      this.logText.delete(k);
    }
  }

  private toggleLog(agentId: string, item: ActivityPageItem, n: number): void {
    const ref = logKey(item, n);
    const key = `log:${ref}`;
    const row = this.findPinnedEl(key);
    if (row) this.logPin = { key, top: row.getBoundingClientRect().top };
    const prevOpen = this.logOpen;
    if (prevOpen === ref) this.logRevealKey = ref;
    this.logOpen = prevOpen === ref ? null : ref;
    this.logDetailHeight = 0;
    if (prevOpen && prevOpen !== this.logOpen) this.unwatchLog(prevOpen);
    const got = this.logText.get(ref);
    if (this.logOpen && (!got || got.error)) void this.loadLog(agentId, item, n);
    this.rerender();
  }

  private openActivityModal(agentId: string, item: ActivityPageItem, n: number, key: string): void {
    const agent = this.snapshot?.agents.find((x) => x.id === agentId);
    if (!agent) return;
    const cached = this.logText.get(key)?.text;
    this.callbacks.act({
      type: "activity-view",
      agent,
      target: {
        item,
        n,
        key,
        initialText: cached,
        onLoaded: (text) => {
          if (this.selectedId !== agentId) return;
          const prev = this.logText.get(key);
          if (prev?.text === text) return;
          if (prev?.mark) this.stuckWatch.unobserve(prev.mark);
          this.logText.delete(key);
          this.logText.set(key, { text });
          this.pruneLogText();
        },
      },
    });
  }

  private async loadLog(agentId: string, item: ActivityPageItem, n: number): Promise<void> {
    const ref = logKey(item, n);
    const prev = this.logText.get(ref);
    if (prev?.mark) this.stuckWatch.unobserve(prev.mark);
    this.logText.delete(ref);
    this.logText.set(ref, {});
    this.pruneLogText();
    let got: { text?: string; error?: string };
    try {
      const query = new URLSearchParams({ agent: agentId, at: item.at, text: item.text, n: String(n) });
      if (item.ref) query.set("ref", item.ref);
      const res = await fetch(`/api/activity?${query}`, { headers: headers() });
      const body = (await res.json()) as { text?: string; error?: string };
      got = res.ok && typeof body.text === "string" ? { text: body.text } : { error: body.error ?? t("원문을 불러오지 못했습니다.") };
    } catch {
      got = { error: t("서버에 닿지 못해 원문을 불러오지 못했습니다.") };
    }
    // 받는 사이에 다른 주민으로 옮겼으면 버린다(옮길 때 받아 둔 것을 비웠다).
    if (this.selectedId !== agentId || !this.logText.has(ref)) return;
    this.logText.delete(ref);
    this.logText.set(ref, got);
    this.pruneLogText();
    this.lastRender = null;
    // 사용자가 창 안의 글을 고르는 중이면 다시 그리기를 미루는 평소 경로로 그린다.
    if (this.snapshot) this.render(this.snapshot, this.selectedId);
  }

  /** 펼친 줄 아래의 원문. 응답·지시는 글로, 도구 호출은 입력 그대로 고정폭으로. */
  private logDetail(agentId: string, item: ActivityPageItem, n: number): HTMLElement {
    const ref = logKey(item, n);
    const got = this.logText.get(ref);
    if (!got || (got.text === undefined && !got.error)) return h("li", { class: "log-detail wait" }, t("원문을 불러오는 중…"));
    if (got.text === undefined) return h("li", { class: "log-detail err" }, got.error ?? "");
    if (got.el) {
      if (got.mark) this.stuckWatch.observe(got.mark);
      return got.el;
    }
    const raw = got.text;
    const text = raw.replace(OMITTED, (_, n: string) => t("…(약 {n}토큰 생략)…", { n }));
    const body = item.kind === "tool" ? h("pre", {}, text || item.name) : h("div", { class: "prose" }, prose(text));
    const what = t("활동 원문");
    // 단추 줄은 긴 원문을 읽는 내내 위에 붙어 있어, 어디까지 내려가 있든 바로 접을 수 있다.
    const bar = h(
      "div",
      { class: "log-bar" },
      this.button(t("크게 보기"), () => this.openActivityModal(agentId, item, n, ref), { cls: "", icon: "expand", title: t("활동 원문을 큰 창으로 읽고 코멘트를 보냅니다") }),
      this.button(t("복사"), () => this.copy(raw, what), { cls: "", icon: "copy", title: t("이 원문을 클립보드에 복사합니다") }),
      this.button(t("접기"), () => this.toggleLog(agentId, item, n), { cls: "" }),
    );
    const mark = h("i", { class: "log-top" });
    this.stuckWatch.observe(mark);
    got.mark = mark;
    got.el = h("li", { class: "log-detail" }, mark, bar, body);
    return got.el;
  }

  private screenSection(paneId: string): HTMLElement {
    // 접혀 있을 때는 줄 하나가 통째로 펼치는 단추다 — 머리글 끝의 작은 글자를 노리지 않아도 된다.
    if (!this.open.screen) {
      if (!this.screenCollapsed) {
        const row = h("button", { class: "disclose", type: "button" }, icon("terminal"), h("span", { class: "label" }, t("터미널 화면")), h("span", { class: "more" }, t("보기")), icon("chevron"));
        row.addEventListener("click", () => {
          this.open.screen = true;
          this.rerender();
        });
        this.screenCollapsed = h("section", {}, row);
      }
      return this.screenCollapsed;
    }
    // 스냅샷마다 새로 지으면 미리보기가 떼였다 붙는다(askCard 와 같은 까닭) — 같은 pane 을 같은 모양으로 보이는 동안에는 그대로 둔다.
    const sig = `${paneId}\n${Boolean(this.stage && this.stageRoom && this.stageOff)}`;
    if (this.screened?.sig === sig && this.screened.el.contains(this.preview.el)) return this.screened.el;
    const head = h(
      "h3",
      {},
      t("터미널 화면"),
      this.stageButton(),
      this.button(t("숨기기"), () => {
        this.open.screen = false;
        this.rerender();
      }, { cls: "" }),
      this.button(t("전체 화면"), () => this.callbacks.act({ type: "terminal", paneId }), { cls: "", icon: "expand" }),
    );
    const el = h("section", {}, head, this.preview.el);
    this.screened = { sig, el };
    return el;
  }

  /** 접어 둔 무대를 다시 여는 단추. 무대를 놓을 자리가 없는 화면에서는 없다. */
  private stageButton(): HTMLElement | null {
    if (!this.stage || !this.stageRoom || !this.stageOff) return null;
    return this.button(t("가운데에 띄우기"), () => this.setStageOff(false), { cls: "" });
  }

  private rerender(): void {
    if (this.snapshot) this.render(this.snapshot, this.selectedId, true);
  }

  // ── 셸 pane ────────────────────────────────────────────────────────────────────────────────

  private renderShell(p: PaneView): string {
    const snap = this.snapshot!;
    const ws = snap.workspaces.find((w) => w.id === p.workspaceId);
    const tab = snap.tabs.find((tb) => tb.id === p.tabId);
    const title = p.label || p.title || t("터미널");
    const where = ws ? ws.label : p.workspaceId;
    this.setHead(`pane:${p.id}`, () => h("span", { class: "shell-tile big" }, ">_"), title, t("셸 · {where}", { where }));
    if (this.stageTitle.textContent !== title) this.stageTitle.textContent = title;
    if (this.stageSub.textContent !== where) this.stageSub.textContent = where;

    const staged = this.staged;
    const sig = `${p.id}\0${p.workspaceId}\0${p.label ?? ""}\0${p.title ?? ""}\0${p.cols ?? 0}\0${p.rows ?? 0}\0${p.cwd ?? ""}\0${tab?.label ?? ""}\0${snap.control ? 1 : 0}\0${staged ? 1 : 0}\0${this.stage && this.stageRoom && this.stageOff ? 1 : 0}`;
    if (this.shellCache?.sig === sig && (staged || this.shellCache.parts.some((n) => n instanceof Node && n.contains(this.preview.el)))) {
      this.setBody(...this.shellCache.parts);
      return p.id;
    }

    const rows: Fact[] = [
      { label: t("Pane"), value: tab?.label ? `${p.id} · ${tab.label}` : p.id, mono: true },
      { label: t("크기"), value: p.cols && p.rows ? `${p.cols} × ${p.rows}` : "—", mono: true },
    ];
    if (p.cwd) rows.push({ label: t("작업 폴더"), value: shortPath(p.cwd), mono: true });
    const dl = factCard(rows);
    const parts: Child[] = [dl];
    if (snap.control) {
      parts.push(
        h(
          "div",
          { class: "action-group" },
          h(
            "div",
            { class: "actions" },
            this.button(t("여기서 에이전트 시작"), () => this.callbacks.act({ type: "new-agent", workspaceId: p.workspaceId, paneId: p.id }), { cls: "btn primary", icon: "play" }),
            this.button(t("터미널 전체 화면"), () => this.callbacks.act({ type: "terminal", paneId: p.id }), { icon: "expand" }),
          ),
          h(
            "div",
            { class: "actions minor" },
            this.button(t("이름"), () => this.callbacks.act({ type: "rename", kind: "pane", id: p.id, current: p.label ?? "", what: t("pane 이름") }), { icon: "pencil" }),
            this.button(t("옆으로 나누기"), () => this.callbacks.act({ type: "split", paneId: p.id, direction: "right" }), { icon: "splitRight" }),
            this.button(t("아래로 나누기"), () => this.callbacks.act({ type: "split", paneId: p.id, direction: "down" }), { icon: "splitDown" }),
            this.button(t("닫기"), () => this.callbacks.act({ type: "close", kind: "pane", id: p.id }), { cls: "btn danger", icon: "close" }),
          ),
        ),
      );
    }
    if (!staged) parts.push(h("section", {}, h("h3", {}, t("터미널 화면"), this.stageButton()), this.preview.el));
    this.shellCache = { sig, parts };
    this.setBody(...parts);
    return p.id;
  }

  // ── 집(스페이스) ───────────────────────────────────────────────────────────────────────────

  private renderHouse(ws: WorkspaceView): void {
    const snap = this.snapshot!;
    const agents = snap.agents.filter((a) => a.workspaceId === ws.id);
    const panes = snap.panes.filter((p) => p.workspaceId === ws.id);
    const sub = ws.managed ? `${t("스페이스 {n}", { n: ws.number })}${ws.repo ? ` · ${ws.repo}` : ""}${ws.worktree?.linked ? ` · ${t("워크트리")}` : ""}` : t("herdr 밖의 세션들");
    this.setHead(`house:${ws.id}`, () => h("span", { class: "house-tile" }, icon("house")), ws.label, sub);

    // 같은 저장소의 본채·별채 — 섬에서 한 집터에 모여 있는 집들.
    const repoKey = ws.worktree?.repoKey;
    const kin = repoKey ? snap.workspaces.filter((w) => w.id !== ws.id && w.worktree?.repoKey === repoKey) : [];
    const wsTabs = ws.managed ? snap.tabs.filter((tb) => tb.workspaceId === ws.id) : [];
    const agentById = new Map(agents.map((a) => [a.id, a]));
    const agentSig = (a: AgentView): string => `${a.id}\x02${tileLook(a)}\x02${a.status}\x02${a.seen ? 1 : 0}\x02${a.title}`;
    const sigParts: string[] = [
      ws.id,
      ws.label,
      ws.managed ? "1" : "0",
      String(ws.number),
      ws.repo ?? "",
      ws.topic ?? "",
      ws.inRepo ? "1" : "0",
      ws.worktree?.linked ? "1" : "0",
      ws.worktree?.path ?? "",
      repoKey ?? "",
      snap.control ? "1" : "0",
      ...(snap.projects?.map((p) => `pr:${p.id}\x02${p.name}\x02${p.coordinatorPaneId ?? ""}\x02${p.members.map((m) => m.paneId).join(",")}`) ?? []),
    ];
    for (const w of kin) {
      sigParts.push(`k:${w.id}\x02${w.number}\x02${w.label}\x02${w.worktree?.linked ? 1 : 0}\x02${w.worktree?.path ?? ""}`);
    }
    if (ws.managed) {
      for (const tb of wsTabs) {
        sigParts.push(`t:${tb.id}\x02${tb.label}`);
        for (const p of panes) {
          if (p.tabId !== tb.id) continue;
          const a = p.agentId ? agentById.get(p.agentId) : undefined;
          sigParts.push(a ? `a:${agentSig(a)}` : `p:${p.id}\x02${p.label ?? ""}\x02${p.title ?? ""}\x02${p.cwd ?? ""}`);
        }
      }
    } else {
      for (const a of agents) sigParts.push(`a:${agentSig(a)}`);
    }
    const sig = sigParts.join("\0");
    if (this.houseCache?.sig === sig) {
      this.houseAges = this.houseCache.ages;
      for (const item of this.houseAges) {
        const a = agentById.get(item.agentId);
        if (!a) continue;
        const next = `${ws.managed && a.seen ? t("확인함") : STATUS_LABEL[a.status]} · ${statusAge(a)}`;
        if (item.el.textContent !== next) item.el.textContent = next;
      }
      this.setBody(...this.houseCache.parts);
      return;
    }

    const parts: Child[] = [];
    if (ws.topic) parts.push(h("div", { class: "now" }, ws.topic));
    if (ws.worktree?.path) {
      parts.push(factCard([{ label: t("체크아웃"), value: shortPath(ws.worktree.path), mono: true }]));
    }
    if (ws.managed && snap.control) {
      const housePaneIds = agents.map((a) => a.paneId).filter((id): id is string => Boolean(id));
      const projectList = snap.projects ?? [];
      const houseProjEl =
        projectList.length > 0 && housePaneIds.length > 0
          ? (() => {
              if (projectList.length === 1) {
                const p = projectList[0]!;
                const unattached = housePaneIds.filter((id) => id !== p.coordinatorPaneId && !p.members.some((m) => m.paneId === id));
                if (unattached.length === 0) return null;
                return this.button(
                  t("{name}에 한꺼번에 합류 ({n})", { name: p.name, n: unattached.length }),
                  () => this.callbacks.act({ type: "attach-project", projectId: p.id, paneIds: unattached }),
                  { icon: "compass", title: t("이 집의 실행 중인 주민들을 마을에 한꺼번에 합류시킵니다") },
                );
              }
              const sel = selectBox(
                { class: "d-proj-sel", "aria-label": t("이 집 주민 마을에 합류") },
                h("option", { value: "" }, t("마을에 한꺼번에 합류…")),
              );
              let anyOption = false;
              for (const p of projectList) {
                const unattached = housePaneIds.filter((id) => id !== p.coordinatorPaneId && !p.members.some((m) => m.paneId === id));
                if (unattached.length === 0) continue;
                anyOption = true;
                sel.append(h("option", { value: p.id }, t("{name} ({n}명)", { name: p.name, n: unattached.length })));
              }
              if (!anyOption) return null;
              sel.addEventListener("change", () => {
                const pid = sel.value;
                sel.value = "";
                if (!pid) return;
                const p = this.snapshot?.projects?.find((x) => x.id === pid);
                if (!p) return;
                const targets = housePaneIds.filter((id) => id !== p.coordinatorPaneId && !p.members.some((m) => m.paneId === id));
                if (targets.length > 0) this.callbacks.act({ type: "attach-project", projectId: pid, paneIds: targets });
              });
              return sel;
            })()
          : null;
      parts.push(
        h(
          "div",
          { class: "action-group" },
          h(
            "div",
            { class: "actions" },
            this.button(t("새 주민"), () => this.callbacks.act({ type: "new-agent", workspaceId: ws.id }), { cls: "btn primary", icon: "plus", title: t("이 집에 에이전트를 하나 더 들입니다") }),
            this.button(t("새 탭"), () => this.callbacks.act({ type: "new-tab", workspaceId: ws.id }), { icon: "plus", title: t("셸만 있는 새 탭을 엽니다") }),
            ...(ws.worktree?.repoKey || ws.inRepo
              ? [this.button(t("워크트리 추가"), () => this.callbacks.act({ type: "new-worktree", workspace: this.snapshot?.workspaces.find((w) => w.id === ws.id) ?? ws }), { icon: "plus", title: t("이 저장소에 새 브랜치를 따로 체크아웃해 별채로 짓습니다") })]
              : []),
            houseProjEl,
          ),
          h(
            "div",
            { class: "actions minor" },
            this.button(t("이름"), () => this.callbacks.act({ type: "rename", kind: "workspace", id: ws.id, current: ws.label, what: t("집 이름") }), { icon: "pencil" }),
            this.button(t("철거"), () => this.callbacks.act({ type: "close", kind: "workspace", id: ws.id }), { cls: "btn danger", icon: "trash", title: t("이 스페이스를 닫습니다") }),
          ),
        ),
      );
    }

    const ages: Array<{ el: HTMLElement; agentId: string }> = [];
    const row = (tile: Node, title: string, sub2: string, id: string, status?: AgentView["status"], trackAgeId?: string): HTMLElement => {
      const subEl = h("span", { class: "sub" }, sub2);
      if (trackAgeId) ages.push({ el: subEl, agentId: trackAgeId });
      const el = h("button", { class: "prow", type: "button" }, tile, h("span", { class: "title" }, title), subEl);
      if (status) el.dataset.status = status;
      el.addEventListener("click", () => this.callbacks.act({ type: "select", id, push: true }));
      return el;
    };
    if (kin.length > 0) {
      const section = h("section", {}, h("h3", {}, t("같은 저장소")));
      for (const w of kin) {
        const sub2 = w.worktree?.linked ? `${t("워크트리")}${w.worktree.path ? ` · ${shortPath(w.worktree.path)}` : ""}` : t("본체");
        section.append(row(h("span", { class: "house-tile" }, icon("house")), `${w.number} · ${w.label}`, sub2, workspaceKey(w.id)));
      }
      parts.push(section);
    }
    if (ws.managed) {
      for (const [i, tab] of wsTabs.entries()) {
        // herdr 의 tab.number 는 만든 순번이라 닫힌 탭만큼 건너뛴다(두 번째 탭이 3). herdr 화면의 번호는 목록 순서이고,
        // 이름을 짓지 않은 탭의 label 은 herdr 가 "<순서> · <제목>" 으로 채운다. 그 앞머리를 떼어 번호가 두 번 찍히지 않게 한다.
        const n = i + 1;
        const prefix = `${n} · `;
        const label = tab.label.startsWith(prefix) ? tab.label.slice(prefix.length) : tab.label;
        const text = `${t("탭 {n}", { n })}${label ? ` · ${label}` : ""}`;
        const head = h("h3", {}, h("span", { class: "label", title: text }, text));
        if (snap.control) {
          head.append(
            this.button(t("이름"), () => this.callbacks.act({ type: "rename", kind: "tab", id: tab.id, current: label, what: t("탭 이름") }), { cls: "" }),
            this.button(t("닫기"), () => this.callbacks.act({ type: "close", kind: "tab", id: tab.id }), { cls: "" }),
          );
        }
        const section = h("section", { class: "tab" }, head);
        for (const p of panes.filter((x) => x.tabId === tab.id)) {
          const a = p.agentId ? agentById.get(p.agentId) : undefined;
          if (a) section.append(row(brandTile(a.vendor, 26, a.status === "working", a), a.title, `${a.seen ? t("확인함") : STATUS_LABEL[a.status]} · ${statusAge(a)}`, a.id, a.status, a.id));
          else section.append(row(h("span", { class: "shell-tile" }, ">_"), p.label || p.title || t("터미널"), t("셸 · {where}", { where: shortPath(p.cwd) }), p.id));
        }
        parts.push(section);
      }
    } else {
      const section = h("section", {}, h("h3", {}, t("세션")));
      for (const a of agents) section.append(row(brandTile(a.vendor, 26, a.status === "working", a), a.title, `${STATUS_LABEL[a.status]} · ${statusAge(a)}`, a.id, a.status, a.id));
      parts.push(section);
    }
    this.houseAges = ages;
    this.houseCache = { sig, parts, ages };
    this.setBody(...parts);
  }
}
