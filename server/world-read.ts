// 주민의 상세를 열 때 읽는 것(WorldReader): 문서·리뷰·변경·응답 파일·활동 원문. 스냅샷 틱에서는 부르지 않는다.
import type { ActivityFilter, ActivityPage } from "../shared/activity.ts";
import { codeBoxes } from "../shared/code-box.ts";
import type { DiffView, MrAnswer } from "../shared/diff.ts";
import { extractReplyFiles, type ReplyFiles } from "../shared/reply-files.ts";
import type { ReviewReport } from "../shared/types.ts";
import { type ArtifactText, readArtifact } from "./artifact.ts";
import { readDiff, type ReadDiff, readDiffFile, type ReadDiffOptions, type Reading, readMr, readReviewMr } from "./diff.ts";
import { type DocText, readDoc } from "./doc.ts";
import { listReplyFiles, readReplyFile, type ReadReplyFileResult, type ReplyDiff, type ReplyFileContext } from "./reply-files.ts";
import { readReview } from "./review.ts";
import { findMrAndSlices, settleSlices } from "./slices.ts";
import { activityText, findActivityText, readActivitiesBefore, readFullReply, refOf, refPos } from "./summary.ts";
import { resolveDocPath, type Tracked } from "./world-tracked.ts";

/** 응답 본문의 비-diff 번호 코드 상자에서 추가 줄 판별이 필요한 파일명(basename) 집합을 뽑는다. */
function codeBoxFileNames(reply: string): Set<string> {
  const names = new Set<string>();
  for (const { box } of codeBoxes(reply)) {
    if (box.patch || box.nums === 0 || box.rows.some((r) => r.k === "add" || r.k === "del")) continue;
    if (box.file) names.add(box.file.name);
    for (const row of box.rows) if (row.k === "file" && row.file) names.add(row.file.name);
  }
  return names;
}

/** 읽어 준 변경에서 들고 있는 것. */
type KnownDiff = ReplyDiff & { branch?: string };
/** 에이전트 하나에 들고 있는 MR 의 수. */
const KNOWN_MRS = 4;

/** 주민 하나의 문서·리뷰·변경·응답 파일·활동 원문을 그때그때 읽는다. 월드(world.ts)가 하나 들고 부른다. */
export class WorldReader {
  /**
   * 에이전트마다 마지막으로 읽어 준 변경의 저장소와 파일들 — 파일 원문은 여기 든 것만 내준다. 폴더의 변경과 MR 의 변경(번호마다)을
   * 따로 둔다. 두 기기가 서로 다른 것을 보고 있을 수 있다.
   */
  private readonly diffs = new Map<string, { own?: KnownDiff; mrs: Map<number, KnownDiff> }>();

  /** entryOf: 주민이 지금 읽고 있는 세션 로그. contexts: 주민마다의 작업 폴더·저장소 루트·마지막 응답(월드가 틱마다 고쳐 쓴다). */
  constructor(
    private readonly entryOf: (agentId: string) => Tracked | undefined,
    private readonly contexts: ReadonlyMap<string, ReplyFileContext>,
  ) {}

  /** 사라진 주민에게 읽어 준 변경을 놓아준다. */
  prune(alive: ReadonlySet<string>): void {
    for (const id of this.diffs.keys()) if (!alive.has(id)) this.diffs.delete(id);
  }

  /** 이 세션에서 승인을 바란 가장 최근의 글(AGY 의 아티팩트). 로그를 놓았거나 그런 글이 없으면 undefined. */
  async artifactText(agentId: string): Promise<ArtifactText | undefined> {
    const found = this.entryOf(agentId)?.artifact;
    return found?.mark ? readArtifact(found.dir, found.mark.path) : undefined;
  }

  /** desk-look 이 옆 패널에 띄운 마지막 문서. 스냅샷에 실린 것(view.doc)만 읽는다 — 경로는 화면에서 받지 않는다. */
  async docText(agentId: string): Promise<DocText | undefined> {
    const entry = this.entryOf(agentId);
    const s = entry?.tail.state;
    const docPath = entry && s?.doc && (s.doc.shown || s.deskLook) ? (entry.doc?.path ?? resolveDocPath(entry)) : undefined;
    return docPath ? readDoc(docPath) : undefined;
  }

  /** 마지막 턴의 리뷰 보고. 그 뒤로 새 지시가 갔거나 로그를 놓았으면 undefined. */
  async reviewText(agentId: string): Promise<ReviewReport | undefined> {
    const entry = this.entryOf(agentId);
    const mark = entry?.tail.state.review;
    return entry && mark ? readReview(entry.path, mark) : undefined;
  }

  /** 이 세션이 읽고 있는 MR 과 그것을 나눈 덩어리. 다시 띄운 서버의 꼬리 창에 없으면 로그를 단일 패스로 한 번 거슬러 찾는다 — 창을 열 때만 한다. */
  private async readingOf(agentId: string): Promise<Reading | undefined> {
    const entry = this.entryOf(agentId);
    if (!entry) return undefined;
    const { tail } = entry;
    const { state, start } = tail;
    if (start > 0 && entry.mrScan !== tail.loads) {
      entry.mrScan = tail.loads;
      const { reader } = entry.harness;
      const needMr = !state.mr;
      const needSlices = !state.slices;
      const needSettle = Boolean(state.slices && state.slices.mr === undefined);
      if (needMr || needSlices || needSettle) {
        const found = await findMrAndSlices(entry.path, start, reader, {
          wantMr: needMr,
          wantSlices: needSlices,
          after: state.mrSeen,
          wantSettle: needSettle,
          settleAfter: needSettle ? state.slices!.seen : undefined,
        }).catch(() => undefined);
        if (found) {
          if (found.mark) state[found.mark.glance ? "mrSeen" : "mr"] ??= found.mark;
          if (found.slices) state.slices ??= found.slices;
          if (needSettle && state.slices && state.slices.mr === undefined) {
            const mr = found.settledMr;
            state.slices.mr = (mr && !mr.glance ? mr : (state.slices.seen ?? mr))?.id ?? null;
          }
        }
      }
    }
    if (state.slices) await settleSlices(state.slices, entry.path, start, entry.harness.reader).catch(() => {});
    const { mr, mrSeen, editedAt, slices } = state;
    const mark = mr ?? mrSeen;
    if (!mark) return slices && { slices };
    // 덩어리로 나눴으면 제목만 본 것이 아니라 읽고 있는 것이다.
    const { glance, ...sure } = mark;
    return { mark: glance && slices?.mr !== mark.id ? mark : sure, editedAt, slices };
  }

  /** pick: 화면이 고른 변경(diff.ts readDiff). */
  private async diffOf(agentId: string, pick?: number, fresh = false, opts?: ReadDiffOptions): Promise<ReadDiff | undefined> {
    const cwd = this.contexts.get(agentId)?.cwd;
    const reading = cwd ? await this.readingOf(agentId) : undefined;
    const read = cwd ? await readDiff(cwd, reading, pick, fresh, opts) : undefined;
    if (!read) return undefined;
    const { root, rev, view } = read;
    const review = view.review?.shown ? view.review : undefined;
    // 줄까지 들고 있지는 않는다 — 어느 파일이 들었는지만 있으면 된다.
    // 경량 모드(`/api/reply-files`)는 해시·미언급 파일·원격 MR API 조회를 생략한 불완전 뷰일 수 있으므로
    // `/api/diff/file`·`/api/reply-file` 이 신뢰하는 `this.diffs` 슬롯에 저장하지 않는다.
    if (!opts?.light) {
      const kept: KnownDiff = { root, rev, branch: view.branch, files: view.files.map((f) => ({ ...f, hunks: [] })), ...(review ? { review } : {}) };
      const slot = this.diffs.get(agentId) ?? { mrs: new Map<number, KnownDiff>() };
      if (review) {
        slot.mrs.delete(review.id);
        slot.mrs.set(review.id, kept);
        if (slot.mrs.size > KNOWN_MRS) slot.mrs.delete(slot.mrs.keys().next().value!);
      } else slot.own = kept;
      this.diffs.set(agentId, slot);
    }
    return read;
  }

  /** 방금 읽어 준 변경. 서버를 다시 띄운 뒤라 없으면 다시 읽는다. */
  private async knownDiff(agentId: string, pick: number | undefined, explicit: boolean): Promise<KnownDiff | undefined> {
    const known = (): KnownDiff | undefined => {
      const slot = this.diffs.get(agentId);
      return pick !== undefined && pick > 0 ? slot?.mrs.get(pick) : slot?.own;
    };
    const had = known();
    if (had) return had;
    const read = await this.diffOf(agentId, pick ?? 0, false, explicit ? { explicit: { fetch: false } } : undefined);
    // 그 사이 세션이 다른 MR 로 넘어갔으면 앞 MR 의 것이 아니라 지금 것이 읽힌다. 고른 번호는 다른 것으로 바뀌지 않는다.
    const id = read?.view.review?.shown ? read.view.review.id : undefined;
    return known() ?? (explicit || id === undefined ? undefined : this.diffs.get(agentId)?.mrs.get(id));
  }

  /**
   * 에이전트가 일하는 폴더의 브랜치가 바꾼 것, 또는 그 세션이 읽고 있는 MR 의 변경. explicit 이면 사람이 고른 그 번호의 MR 이다.
   * git 저장소가 아니면 undefined.
   */
  async diffView(agentId: string, pick?: number, fresh = false, explicit?: ReadDiffOptions["explicit"]): Promise<DiffView | undefined> {
    return (await this.diffOf(agentId, pick, fresh, explicit && { explicit }))?.view;
  }

  /** 그 변경에 든 파일의 글. 경로는 화면이 보내므로 방금 읽어 준 변경에 있는 것만 받는다. */
  async diffFile(agentId: string, path: string, pick?: number, explicit = false): Promise<string | undefined> {
    const known = await this.knownDiff(agentId, pick, explicit);
    return known?.files.some((f) => f.path === path) ? readDiffFile(known.root, path, known.rev) : undefined;
  }

  /** 방금 읽어 준 변경의 MR·PR — 그 브랜치로 열린 것이거나, 세션이 읽고 있는 것 — 의 제목과 설명. */
  async diffMr(agentId: string, fresh: boolean, pick?: number, explicit = false): Promise<MrAnswer> {
    const cwd = this.contexts.get(agentId)?.cwd;
    if (!cwd) return { why: "none" };
    if (explicit && pick !== undefined) return readReviewMr(cwd, pick, fresh);
    if (fresh) await this.diffOf(agentId, pick ?? 0, true);
    const known = await this.knownDiff(agentId, pick, false);
    return known?.review ? readReviewMr(cwd, known.review.id, fresh) : readMr(cwd, fresh, known?.branch);
  }

  /** 마지막 응답 전문. 스냅샷 상한(8,000자)에서 잘렸을 때만 로그 행을 다시 읽어 복원한다. */
  async replyText(agentId: string): Promise<{ text: string; truncated: boolean } | undefined> {
    const entry = this.entryOf(agentId);
    const s = entry?.tail.state;
    if (!entry || !s?.lastReply) {
      const fallback = this.contexts.get(agentId)?.lastReply;
      return fallback ? { text: fallback, truncated: false } : undefined;
    }
    if (!s.lastReplyTruncated || !s.lastReplyPositions?.length) {
      return { text: s.lastReply, truncated: false };
    }
    const full = await readFullReply(entry.path, entry.harness.reader, s.lastReplyPositions);
    const prefix = s.lastReply.endsWith("…") ? s.lastReply.slice(0, -1) : s.lastReply;
    if (full && full.text.startsWith(prefix)) return full;
    return { text: s.lastReply, truncated: true };
  }

  private async replyFileContext(agentId: string): Promise<ReplyFileContext | undefined> {
    const cached = this.contexts.get(agentId);
    const entry = this.entryOf(agentId);
    const s = entry?.tail.state;
    const lastReply = s?.lastReplyTruncated ? (await this.replyText(agentId))?.text : (s?.lastReply ?? cached?.lastReply);
    const cwd = cached?.cwd ?? s?.cwd;
    if (!cwd || !lastReply) return undefined;
    return { cwd, repoRoot: cached?.repoRoot, lastReply };
  }

  /** 마지막 응답에 언급된 파일 가운데 읽을 수 있거나 이 에이전트의 변경에 든 것과, 옮겨 적은 코드에서 그 변경이 더한 줄. */
  async replyFiles(agentId: string): Promise<ReplyFiles> {
    const ctx = await this.replyFileContext(agentId);
    if (!ctx?.lastReply) return { files: [] };
    const refs = extractReplyFiles(ctx.lastReply);
    if (refs.length === 0) return { files: [] };
    const hunkNames = codeBoxFileNames(ctx.lastReply);
    const mentionedNames = new Set(refs.map((r) => r.name));
    // 변경을 읽지 못해도(깨진 저장소) 파일은 찾는다. 해시·미언급 untracked 본문·원격 MR API 를 생략하는 경량 경로를 쓴다.
    const read = await this.diffOf(agentId, undefined, false, {
      light: { needHunks: hunkNames.size > 0, untrackedNames: hunkNames, mentionedNames },
    }).catch(() => undefined);
    const review = read?.view.review?.shown ? read.view.review : undefined;
    return listReplyFiles({ ...ctx, ...(read ? { diff: { root: read.root, rev: read.rev, files: read.view.files, ...(review ? { review } : {}) } } : {}) });
  }

  /** 마지막 응답에 언급된 특정 파일 하나의 미리보기. pick 은 목록을 받을 때 견준 변경이다. */
  async replyFile(agentId: string, path: string, pick?: number): Promise<ReadReplyFileResult | null> {
    const ctx = await this.replyFileContext(agentId);
    if (!ctx) return null;
    const read = await this.diffOf(agentId, pick, false).catch(() => undefined);
    const review = read?.view.review?.shown ? read.view.review : undefined;
    const diff: ReplyDiff | undefined = read
      ? { root: read.root, rev: read.rev, files: read.view.files, ...(review ? { review } : {}) }
      : undefined;
    return readReplyFile({ ...ctx, diff }, path);
  }

  /**
   * 활동 로그 한 줄의 원문. 화면은 그 줄의 시각과 한 줄 요약으로 가리키고, 서버는 지금의 최근 활동에서 둘이 같은 것을
   * 찾아 그 자리를 다시 읽는다 — 화면이 로그의 아무 자리나 읽게 하지 않는다. 이미 밀려났거나 로그를 놓았으면 undefined.
   */
  /** n: 시각과 요약이 같은 활동 가운데 최신부터 몇 번째인지(화면의 logKey 와 같은 셈). ref 가 있으면 줄 경계와 시각을 검증해 과거 활동 원문도 읽는다. */
  async activityText(agentId: string, at: string, text: string, n = 0, ref?: string): Promise<string | undefined> {
    const entry = this.entryOf(agentId);
    if (!entry) return undefined;
    if (ref) return activityText(entry.path, entry.harness.reader, ref, at, true);
    const activity = entry.tail.state.recent.filter((a) => a.at === at && a.text === text).at(-1 - n);
    const foundRef = activity && refOf(activity);
    if (activity && foundRef) return activityText(entry.path, entry.harness.reader, foundRef, at);
    return findActivityText(entry.path, entry.harness.reader, at, text, n);
  }

  /** 과거 활동 로그를 before 바이트 오프셋 앞쪽에서 페이지 단위로 역방향 스캔한다. */
  async activities(agentId: string, opts: { before?: number; limit: number; filter?: ActivityFilter }): Promise<ActivityPage> {
    const entry = this.entryOf(agentId);
    if (!entry) return { items: [], nextBefore: null, hasMore: false };
    let before = opts.before;
    if (before === undefined) {
      let earliest: number | undefined;
      for (const a of entry.tail.state.recent) {
        const pos = refPos(refOf(a));
        if (pos !== undefined && (earliest === undefined || pos < earliest)) earliest = pos;
      }
      before = earliest ?? entry.tail.start;
    }
    return readActivitiesBefore(entry.path, entry.harness.reader, { before, limit: opts.limit, filter: opts.filter });
  }
}
