import { describe, expect, test } from "bun:test";

import type { Activity, AgentView } from "../shared/types.ts";
import type { ReplyFileContext } from "./reply-files.ts";
import { WorldReader } from "./world-read.ts";
import { cardStamp, harnessFor, resolveDocPath, sakanaProjectOf, type Tracked } from "./world-tracked.ts";
import { canReusePaneView, currentActivity, freezeAgentView, innerSize, isGenericTitle, type PaneViewCache } from "./world-view.ts";

function view(over: Partial<AgentView> = {}): AgentView {
  return { id: "p1", vendor: "claude", title: "일", status: "idle", recent: [], ...over } as AgentView;
}

function tracked(state: Record<string, unknown>, over: Partial<Tracked> = {}, tail: Record<string, unknown> = {}): Tracked {
  return {
    harness: { vendor: "claude" },
    path: "/logs/s1.jsonl",
    tail: { state: { recent: [], ...state }, mtimeMs: 10, size: 20, loads: 1, start: 0, version: 3, ...tail },
    ...over,
  } as unknown as Tracked;
}

function cached(entry: Tracked, v: AgentView): PaneViewCache {
  const { mtimeMs, size, loads, start, version } = entry.tail;
  return { tail: entry.tail, logPath: entry.path, logMtime: mtimeMs, logSize: size, logLoads: loads, logStart: start, logVersion: version, cleared: false, view: v };
}

describe("canReusePaneView", () => {
  test("로그 지문과 겉 필드가 모두 같을 때만 다시 쓴다", () => {
    const entry = tracked({});
    const prev = cached(entry, view());
    expect(canReusePaneView(prev, view(), entry, false)).toBe(true);
    expect(canReusePaneView(prev, view(), entry, true)).toBe(false);
    expect(canReusePaneView(prev, view({ status: "working" }), entry, false)).toBe(false);
    expect(canReusePaneView(prev, view({ queued: ["다음"] }), entry, false)).toBe(false);
    expect(canReusePaneView(prev, view(), undefined, false)).toBe(false);
    entry.tail.version += 1;
    expect(canReusePaneView(prev, view(), entry, false)).toBe(false);
  });
});

describe("freezeAgentView", () => {
  test("로그 상태의 배열과 떼어 놓고 얼려, 뒤에 로그가 자라도 바뀌지 않는다", () => {
    const recent = [{ at: "1", kind: "text", text: "가" }] as Activity[];
    const queued = ["하나"];
    const frozen = freezeAgentView(view({ recent, queued }));
    recent[0]!.text = "나";
    recent.push({ at: "2", kind: "text", text: "다" } as Activity);
    queued.push("둘");
    expect(frozen.recent.map((a) => a.text)).toEqual(["가"]);
    expect(frozen.queued).toEqual(["하나"]);
    expect(Object.isFrozen(frozen) && Object.isFrozen(frozen.recent) && Object.isFrozen(frozen.recent[0])).toBe(true);
  });
});

describe("값 고르기", () => {
  test("innerSize 는 테두리 폭을 줄 수의 차이로 알아 칸 수에서도 뺀다", () => {
    expect(innerSize({ width: 82, height: 26 }, 24)).toEqual({ cols: 80, rows: 24 });
    expect(innerSize({ width: 80, height: 24 }, 24)).toEqual({ cols: 80, rows: 24 });
    expect(innerSize({ width: 80, height: 40 }, 24)).toEqual({ cols: 80, rows: 40 });
    expect(innerSize(undefined, 24)).toEqual({ rows: 24 });
    expect(innerSize(undefined, undefined)).toEqual({});
  });

  test("currentActivity 는 턴이 닫혔거나 마지막이 사용자 지시면 비운다", () => {
    const text = { at: "1", kind: "text", text: "답" } as Activity;
    const user = { at: "2", kind: "user", text: "지시" } as Activity;
    const state = (turnOpen: boolean, recent: Activity[]) => tracked({ turnOpen, recent }).tail.state;
    expect(currentActivity(state(true, [user, text]))).toBe(text);
    expect(currentActivity(state(false, [user, text]))).toBeUndefined();
    expect(currentActivity(state(true, [text, user]))).toBeUndefined();
  });

  test("isGenericTitle 은 셸 프롬프트와 하네스 기본 제목만 고른다", () => {
    for (const t of ["", "me@host:~/w", "Claude Code", "codex"]) expect(isGenericTitle(t)).toBe(true);
    expect(isGenericTitle("로그인 고치기")).toBe(false);
  });

  test("harnessFor 는 대소문자와 공백을 가리지 않고, 모르는 이름은 undefined 다", () => {
    expect(harnessFor(" Claude ")?.vendor).toBe("claude");
    expect(harnessFor("codex")?.vendor).toBe("codex");
    expect(harnessFor("bash")).toBeUndefined();
  });
});

describe("문서·카드 표식", () => {
  test("상대 경로 문서는 로그의 cwd, Sakana 프로젝트, 넘겨받은 폴더 차례로 푼다", () => {
    const doc = { path: "docs/a.md", at: "T1" };
    expect(resolveDocPath(tracked({ doc: { ...doc, path: "/abs/a.md" } }), "/x")).toBe("/abs/a.md");
    expect(resolveDocPath(tracked({ doc, cwd: "/w" }), "/x")).toBe("/w/docs/a.md");
    expect(resolveDocPath(tracked({ doc }, { path: "/s/.sakana/sessions/1.jsonl" }), "/x")).toBe("/s/docs/a.md");
    expect(resolveDocPath(tracked({ doc }), "/x")).toBe("/x/docs/a.md");
    expect(resolveDocPath(tracked({ doc }))).toBeUndefined();
    expect(sakanaProjectOf("/logs/s1.jsonl")).toBeUndefined();
  });

  test("cardStamp 는 카드 종류마다 다른 표식을 내고 가리킬 것이 없으면 undefined 다", () => {
    const entry = tracked({ review: { at: "R1" }, doc: { path: "/d.md", at: "D1" } });
    expect(cardStamp(entry, "review")).toBe("R1");
    expect(cardStamp(entry, "doc")).toBe("/d.md@D1");
    expect(cardStamp(entry, "artifact")).toBeUndefined();
  });
});

describe("WorldReader", () => {
  test("로그를 놓은 주민은 마지막에 본 응답으로 답하고, 모르는 주민은 빈 답을 준다", async () => {
    const contexts = new Map<string, ReplyFileContext>([["p1", { cwd: "/w", lastReply: "지난 답" } as ReplyFileContext]]);
    const reader = new WorldReader(() => undefined, contexts);
    expect(await reader.replyText("p1")).toEqual({ text: "지난 답", truncated: false });
    expect(await reader.replyText("p2")).toBeUndefined();
    expect(await reader.replyFiles("p2")).toEqual({ files: [] });
    expect(await reader.replyFile("p2", "a.ts")).toBeNull();
    expect(await reader.diffMr("p2", false)).toEqual({ why: "none" });
    expect(await reader.activities("p2", { limit: 10 })).toEqual({ items: [], nextBefore: null, hasMore: false });
    expect(await reader.activityText("p2", "1", "글")).toBeUndefined();
  });

  test("로그와 작업 폴더는 부를 때마다 월드의 지금 것을 본다", async () => {
    let entry: Tracked | undefined = tracked({ lastReply: "첫 답" });
    const reader = new WorldReader(() => entry, new Map());
    expect(await reader.replyText("p1")).toEqual({ text: "첫 답", truncated: false });
    entry = tracked({ lastReply: "새 답" });
    expect(await reader.replyText("p1")).toEqual({ text: "새 답", truncated: false });
    entry = undefined;
    expect(await reader.replyText("p1")).toBeUndefined();
  });
});
