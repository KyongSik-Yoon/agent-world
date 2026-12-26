import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AgentView, WorldSnapshot } from "../shared/types.ts";
import { AgyDialogs, agyDialogKind, agyScreenWorking, OPEN_RECHECK_MS, type AgyDialogKind } from "./dialog.ts";
import { Pusher } from "./push.ts";
import { sameAgentView } from "./world.ts";

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** 기존 구현(전체 split + filter + slice)을 기준 오라클로 사용한다. */
function legacyAgyDialogKind(screen: string): AgyDialogKind {
  const QUESTION_HINT = /^\s*↑\/↓ Navigate\b.*\besc Skip\b/i;
  const WRITEIN_HINT = /^\s*enter Submit(?:\s+All)?\s*·\s*esc Back\s*$/i;
  const WRITEIN_PROMPT = /^\s*Your answer:\s*$/i;
  const OTHER_HINT = /^\s*↑\/↓ Navigate\b.*\b(tab Amend|enter Confirm)\b/i;
  const lines = screen.split(/\r?\n/).filter((l) => l.trim());
  const tail = lines.slice(-12);
  if (tail.some((l) => QUESTION_HINT.test(l))) return "question";
  const writeInAt = tail.findLastIndex((l) => WRITEIN_HINT.test(l));
  if (writeInAt >= 0 && tail.slice(0, writeInAt).some((l) => WRITEIN_PROMPT.test(l))) return "question";
  if (tail.some((l) => OTHER_HINT.test(l))) return "other";
  return "none";
}

describe("agyDialogKind 역순 스캔 최적화", () => {
  test("빈 문자열·CRLF·후행 빈 줄·12줄 경계·대용량 화면에서 기존 구현과 100% 일치한다", () => {
    const filler = Array.from({ length: 12 }, (_, i) => `일반 출력 줄 ${i + 1}`);
    const bigPrefix = Array.from({ length: 400 }, (_, i) => `대화 본문 ${i}`).join("\n");

    const cases = [
      "",
      "\n\n   \r\n\t\n",
      "  ↑/↓ Navigate · enter Select · esc Skip\r\n\r\n   \r\n",
      `${bigPrefix}\r\n  Your answer:\r\n  직접 쓴 답\r\n  enter Submit All · esc Back\r\n  statusline\r\n\r\n`,
      // 12줄 위로 밀려난 가짜 힌트는 무시돼야 한다.
      ["  ↑/↓ Navigate · enter Select · esc Skip", ...filler].join("\n"),
      // 정확히 12번째 줄(끝에서 12번째)에 있으면 감지돼야 한다.
      ["  ↑/↓ Navigate · enter Select · esc Skip", ...filler.slice(0, 11)].join("\n"),
      // Write-in 에서 Your answer: 가 enter Submit 보다 아래에 있으면 question 이 아니다.
      ["  enter Submit · esc Back", "  Your answer:", "  status"].join("\n"),
      // Write-in 에서 Your answer: 가 12줄 창 밖으로 밀려나면 question 이 아니다.
      ["  Your answer:", ...filler.slice(0, 11), "  enter Submit · esc Back"].join("\n"),
      // 권한 확인 창(other) + CRLF.
      ["본문", "  ↑/↓ Navigate · tab Amend · enter Confirm", "status1", "status2"].join("\r\n"),
      // 빗금 명령 완성(none).
      ["  ↑/↓ Navigate · tab Complete", "status"].join("\n"),
    ];

    for (const screen of cases) {
      expect(agyDialogKind(screen)).toBe(legacyAgyDialogKind(screen));
    }
  });
});

describe("AgyDialogs.check 재확인 간격 및 screenOverride", () => {
  const questionScreen = "Question 1/1: Q?\n> 1. A\n  ↑/↓ Navigate · enter Select · esc Skip\n  status";
  const idleScreen = "작업 끝\n> Auto mode\n  status";

  test("이미 열린 창은 같은 key 에서 OPEN_RECHECK_MS 동안 IPC 를 생략하고 경과 후 재확인한다", async () => {
    let now = 10_000;
    let screen = questionScreen;
    let reads = 0;
    const dialogs = new AgyDialogs(
      async () => {
        reads += 1;
        return screen;
      },
      () => now,
    );

    expect(await dialogs.check("p1", "1:100")).toBe("question");
    expect(reads).toBe(1);

    // 1초 뒤 같은 key: 아직 OPEN_RECHECK_MS(2.5초) 전이므로 IPC 생략.
    now += 1_000;
    screen = idleScreen;
    expect(await dialogs.check("p1", "1:100")).toBe("question");
    expect(reads).toBe(1);

    // 2.499초 시점에도 생략.
    now += OPEN_RECHECK_MS - 1_001;
    expect(await dialogs.check("p1", "1:100")).toBe("question");
    expect(reads).toBe(1);

    // 정확히 OPEN_RECHECK_MS 경과 시 IPC 로 재확인해 닫힘 감지.
    now += 1;
    expect(await dialogs.check("p1", "1:100")).toBe("none");
    expect(reads).toBe(2);
  });

  test("key 가 바뀌면 OPEN_RECHECK_MS 이내여도 즉시 재확인하고, screenOverride 는 IPC 없이 판별하며 checkedAt 을 갱신한다", async () => {
    let now = 20_000;
    let screen = questionScreen;
    let reads = 0;
    const dialogs = new AgyDialogs(
      async () => {
        reads += 1;
        return screen;
      },
      () => now,
    );

    // screenOverride 로 첫 확인: IPC 0회, checkedAt = 20_000.
    expect(await dialogs.check("p1", "1:100", questionScreen)).toBe("question");
    expect(reads).toBe(0);

    // 1초 뒤 screenOverride 없이 같은 key: checkedAt 이 방금 갱신됐으므로 IPC 0회.
    now += 1_000;
    expect(await dialogs.check("p1", "1:100")).toBe("question");
    expect(reads).toBe(0);

    // 500ms 뒤 screenOverride 로 닫힌 화면 전달: IPC 없이 즉시 none 반영.
    now += 500;
    expect(await dialogs.check("p1", "1:100", idleScreen)).toBe("none");
    expect(reads).toBe(0);

    // 다시 열렸다가 key 가 바뀌면 OPEN_RECHECK_MS 안이어도 즉시 IPC 재확인.
    now += 200;
    expect(await dialogs.check("p1", "1:100", questionScreen)).toBe("question");
    expect(reads).toBe(0);

    now += 300;
    screen = idleScreen;
    expect(await dialogs.check("p1", "2:200")).toBe("none");
    expect(reads).toBe(1);
  });

  test("working: true 감지 후 OPEN_RECHECK_MS 동안 IPC 를 생략하고 경과 후·key 변경 시 재확인하며, 확인 창을 우선한다", async () => {
    const rule = "─".repeat(40);
    const workingScreen = [
      "⢿  2/6 steps · Running command... 2s",
      "  ⎿  ✓ 1단계",
      "     ✓ 2단계",
      "     ● 3단계",
      "     ○ 4단계",
      "     ○ 5단계",
      "     ○ 6단계",
      rule,
      ">",
      rule,
      "   status line 1",
      "   status line 2",
      "   status line 3",
    ].join("\n");
    const doneScreen = ["작업 완료", rule, ">", rule, "   status line 1"].join("\n");
    const dialogAndSpinner = [
      "⢿  Running command...",
      rule,
      "> 1. A",
      "  ↑/↓ Navigate · enter Select · esc Skip",
      "   status line",
    ].join("\n");

    let now = 30_000;
    let screen = workingScreen;
    let reads = 0;
    const dialogs = new AgyDialogs(
      async () => {
        reads += 1;
        return screen;
      },
      () => now,
    );

    expect(await dialogs.checkState("p1", "1:100")).toEqual({ dialog: "none", working: true });
    expect(reads).toBe(1);
    // 확인 창이 아니므로 now() / nowKind() 는 false / "none" 을 돌려준다.
    expect(await dialogs.now("p1")).toBe(false);
    expect(await dialogs.nowKind("p1")).toBe("none");
    expect(reads).toBe(3);

    // OPEN_RECHECK_MS 이내 같은 key 는 IPC 생략.
    now += 1_000;
    screen = doneScreen;
    expect(await dialogs.checkState("p1", "1:100")).toEqual({ dialog: "none", working: true });
    expect(reads).toBe(3);

    // OPEN_RECHECK_MS 경과 후 재확인해 working: false 로 복귀.
    now += OPEN_RECHECK_MS;
    expect(await dialogs.checkState("p1", "1:100")).toEqual({ dialog: "none", working: false });
    expect(reads).toBe(4);

    // 다시 working 감지 후 key 변경 시 즉시 재확인.
    screen = workingScreen;
    expect(await dialogs.checkState("p1", "2:200")).toEqual({ dialog: "none", working: true });
    expect(reads).toBe(5);
    screen = doneScreen;
    expect(await dialogs.checkState("p1", "3:300")).toEqual({ dialog: "none", working: false });
    expect(reads).toBe(6);

    // 확인 창과 스피너가 공존하면 dialog 가 우선하고 working 은 false.
    expect(await dialogs.checkState("p1", "4:400", dialogAndSpinner)).toEqual({ dialog: "question", working: false });
  });
});

describe("agyScreenWorking", () => {
  const rule = "─".repeat(40);
  const status3 = ["   status 1", "   status 2", "   status 3"];

  test("체크리스트 6~8단계로 스피너가 12줄 위로 밀려나도 true 를 반환한다", () => {
    const screen = [
      "● Ran 2 commands",
      "⢿  2/7 steps · Running command... 4s",
      "  ⎿  ✓ 1단계",
      "     ✓ 2단계",
      "     ● 3단계",
      "     ○ 4단계",
      "     ○ 5단계",
      "     ○ 6단계",
      "     ○ 7단계",
      "     ○ 8단계",
      rule,
      ">",
      rule,
      ...status3,
    ].join("\n");
    expect(agyScreenWorking(screen)).toBe(true);
  });

  test("체크리스트가 여러 줄로 줄바꿈돼 20줄 위로 밀려도 true 를 반환한다", () => {
    const wrapped = Array.from({ length: 16 }, (_, i) => (i === 0 ? "  ⎿  ✓ 항목 1" : `     줄바꿈 ${i + 1}`));
    const screen = ["⣯  작업 중...", ...wrapped, rule, ">", rule, ...status3].join("\n");
    expect(agyScreenWorking(screen)).toBe(true);
  });

  test("팁 줄 바로 위 스피너와 프롬프트 박스 바로 위 스피너도 true 를 반환한다", () => {
    const withTip = ["⣯  Running command...", "└ Tip: Use /voice to record", rule, ">", rule, ...status3].join("\n");
    const direct = ["⣟  Thinking...", rule, ">", rule, ...status3].join("\n");
    expect(agyScreenWorking(withTip)).toBe(true);
    expect(agyScreenWorking(direct)).toBe(true);
  });

  test("완료 화면·모바일 상태줄 점자 로고·본문 상단의 오래된 점자 문자는 false 를 반환한다", () => {
    const done = ["커밋·푸시 완료했습니다.", "• 항목 1", rule, ">", rule, ...status3].join("\n");
    const mobileBraille = ["완료했습니다.", rule, ">", rule, "   ⣷⣾⣿ status 1", "   ⣽⣻ status 2"].join("\n");
    const staleInBody = [
      "⢿  예전 출력의 점자",
      "● Ran 1 command",
      "  ⎿  ✓ 체크리스트 잔여물",
      rule,
      ">",
      rule,
      ...status3,
    ].join("\n");
    expect(agyScreenWorking(done)).toBe(false);
    expect(agyScreenWorking(mobileBraille)).toBe(false);
    expect(agyScreenWorking(staleInBody)).toBe(false);
  });
});

function fullAgentView(): Required<AgentView> {
  return {
    id: "p1",
    vendor: "claude",
    paneId: "p1",
    workspaceId: "ws1",
    workspaceLabel: "main",
    workspaceNumber: 1,
    tabId: "t1",
    tabLabel: "tab",
    paneLabel: "pane",
    name: "agent-a",
    title: "작업 제목",
    status: "blocked",
    statusSource: "card",
    seen: false,
    compacted: false,
    compaction: "123",
    summarized: false,
    pending: {
      tool: "AskUserQuestion",
      detail: "질문?",
      asksUser: true,
      questions: [{ question: "Q1?", options: [{ label: "A", description: "설명 A" }] }],
      at: "2026-12-09T00:00:00Z",
    },
    ask: {
      card: 42,
      questions: [
        {
          question: "Q1?",
          header: "머리",
          description: "설명",
          kind: "choice",
          options: [{ label: "A", description: "옵션 A" }],
          multiSelect: false,
          min: 1,
          max: 5,
          unit: "개",
        },
      ],
    },
    plan: 1000,
    artifact: 2000,
    artifactReport: false,
    artifactAnswered: false,
    review: 3000,
    reviewSent: false,
    doc: 4000,
    docName: "guide.md",
    focused: true,
    cwd: "/tmp/repo",
    repo: { forge: "gitlab", host: "gitlab.example.com", path: "farm/farm" },
    sessionId: "sess-1",
    readable: true,
    hasLog: true,
    model: "claude-opus",
    effort: "high",
    permissionMode: "default",
    codeMode: true,
    twin: true,
    orchestrator: true,
    orchestratorCalls: { planner: 3, executor: 5 },
    harnessVersion: "2.1.0",
    branch: "main",
    contextTokens: 5000,
    contextWindow: 200_000,
    activity: { kind: "tool", name: "Read", text: "index.ts", at: "2026-12-09T00:00:01Z", error: false },
    recent: [
      { kind: "user", name: "", text: "해 줘", at: "2026-12-09T00:00:00Z" },
      { kind: "tool", name: "Read", text: "index.ts", at: "2026-12-09T00:00:01Z", error: false },
    ],
    lastPrompt: "해 줘",
    lastCommand: "/status",
    lastCommandAt: "2026-12-09T00:00:00Z",
    lastCommandOutput: "ok",
    queued: ["다음 지시"],
    lastReply: "완료했습니다.",
    lastReplyTruncated: false,
    logUpdatedAt: 9999,
    statusSince: 8888,
    subagents: 2,
  };
}

describe("sameAgentView", () => {
  test("logUpdatedAt 만 바뀌거나 중첩 객체 참조가 달라도 내용이 같으면 true 를 반환한다", () => {
    const a = fullAgentView();
    const b: AgentView = structuredClone(a);
    b.logUpdatedAt = a.logUpdatedAt + 12345;
    expect(sameAgentView(a, b)).toBe(true);

    // undefined 프로퍼티 유무도 JSON 직렬화와 동일하게 취급한다.
    const c: AgentView = { ...fullAgentView(), paneLabel: undefined };
    const d: AgentView = { ...fullAgentView() };
    delete d.paneLabel;
    expect(sameAgentView(c, d)).toBe(true);
  });

  test("AgentView 의 logUpdatedAt 을 제외한 모든 필드는 하나라도 바뀌면 반드시 false 를 반환한다", () => {
    const base = fullAgentView();
    const mutations: Array<[keyof Required<AgentView>, (v: Required<AgentView>) => void]> = [
      ["id", (v) => (v.id = "p2")],
      ["vendor", (v) => (v.vendor = "agy")],
      ["paneId", (v) => (v.paneId = "p2")],
      ["workspaceId", (v) => (v.workspaceId = "ws2")],
      ["workspaceLabel", (v) => (v.workspaceLabel = "other")],
      ["workspaceNumber", (v) => (v.workspaceNumber = 2)],
      ["tabId", (v) => (v.tabId = "t2")],
      ["tabLabel", (v) => (v.tabLabel = "tab2")],
      ["paneLabel", (v) => (v.paneLabel = "pane2")],
      ["name", (v) => (v.name = "agent-b")],
      ["title", (v) => (v.title = "다른 제목")],
      ["status", (v) => (v.status = "done")],
      ["statusSource", (v) => (v.statusSource = "herdr")],
      ["seen", (v) => (v.seen = true)],
      ["compacted", (v) => (v.compacted = true)],
      ["compaction", (v) => (v.compaction = "456")],
      ["summarized", (v) => (v.summarized = true)],
      ["pending", (v) => (v.pending.questions![0]!.options[0]!.description = "변경")],
      ["ask", (v) => (v.ask.questions[0]!.options[0]!.label = "B")],
      ["plan", (v) => (v.plan = 1001)],
      ["artifact", (v) => (v.artifact = 2001)],
      ["artifactReport", (v) => (v.artifactReport = true)],
      ["artifactAnswered", (v) => (v.artifactAnswered = true)],
      ["review", (v) => (v.review = 3001)],
      ["reviewSent", (v) => (v.reviewSent = true)],
      ["doc", (v) => (v.doc = 4001)],
      ["docName", (v) => (v.docName = "other.md")],
      ["focused", (v) => (v.focused = false)],
      ["cwd", (v) => (v.cwd = "/tmp/other")],
      ["repo", (v) => (v.repo = { ...v.repo, path: "farm/other" })],
      ["sessionId", (v) => (v.sessionId = "sess-2")],
      ["readable", (v) => (v.readable = false)],
      ["hasLog", (v) => (v.hasLog = false)],
      ["model", (v) => (v.model = "claude-sonnet")],
      ["effort", (v) => (v.effort = "low")],
      ["permissionMode", (v) => (v.permissionMode = "plan")],
      ["codeMode", (v) => (v.codeMode = false)],
      ["twin", (v) => (v.twin = false)],
      ["orchestrator", (v) => (v.orchestrator = false)],
      ["orchestratorCalls", (v) => (v.orchestratorCalls.executor = 6)],
      ["harnessVersion", (v) => (v.harnessVersion = "2.2.0")],
      ["branch", (v) => (v.branch = "feat")],
      ["contextTokens", (v) => (v.contextTokens = 5001)],
      ["contextWindow", (v) => (v.contextWindow = 100_000)],
      ["activity", (v) => (v.activity.error = true)],
      ["recent", (v) => (v.recent[1]!.error = true)],
      ["lastPrompt", (v) => (v.lastPrompt = "다른 지시")],
      ["lastCommand", (v) => (v.lastCommand = "/clear")],
      ["lastCommandAt", (v) => (v.lastCommandAt = "2026-12-09T00:01:00Z")],
      ["lastCommandOutput", (v) => (v.lastCommandOutput = "err")],
      ["queued", (v) => (v.queued = ["다른 지시"])],
      ["lastReply", (v) => (v.lastReply = "다른 응답")],
      ["lastReplyTruncated", (v) => (v.lastReplyTruncated = true)],
      ["statusSince", (v) => (v.statusSince = 8889)],
      ["subagents", (v) => (v.subagents = 3)],
    ];

    // Required<AgentView> 의 모든 키(logUpdatedAt 제외)를 빠짐없이 검사했는지 보증한다.
    const expectedKeys = Object.keys(base)
      .filter((k) => k !== "logUpdatedAt")
      .sort();
    expect(mutations.map(([k]) => String(k)).sort()).toEqual(expectedKeys);

    for (const [field, mutate] of mutations) {
      const next = structuredClone(base);
      mutate(next);
      expect({ field, same: sameAgentView(base, next) }).toEqual({ field, same: false });
    }

    // 향후 AgentView 에 새 필드가 추가돼도 Object.keys 비교로 감지된다.
    const extra = { ...structuredClone(base), futureField: "new" } as unknown as AgentView;
    expect(sameAgentView(base, extra)).toBe(false);
    expect(sameAgentView(extra, base)).toBe(false);
  });
});

describe("Pusher 다중 구독자 planText/askCard 중복 조회 제거 및 lang별 페이로드 공유", () => {
  function makeAgent(id: string, status: AgentView["status"], extra: Partial<AgentView> = {}): AgentView {
    return {
      id,
      vendor: "claude",
      paneId: id,
      workspaceId: "ws1",
      workspaceLabel: "ws",
      workspaceNumber: 1,
      title: "테스트",
      status,
      statusSource: "card",
      focused: false,
      cwd: "/tmp",
      hasLog: true,
      recent: [],
      statusSince: 0,
      subagents: 0,
      ...extra,
    };
  }

  function makeSnap(agents: AgentView[]): WorldSnapshot {
    return { at: Date.now(), herdr: true, control: true, workspaces: [], tabs: [], panes: [], usage: [], agents };
  }

  function makeSub(endpoint: string, lang: "ko" | "en") {
    const point = Buffer.alloc(65);
    point[0] = 4;
    const auth = Buffer.alloc(16, 2);
    return { endpoint, p256dh: point.toString("base64url"), auth: auth.toString("base64url"), lang };
  }

  test("observe 와 release 에서 다중 구독자에게 알림을 보낼 때 planText·askCard 는 1회만 조회되고 같은 lang 은 페이로드를 공유한다", async () => {
    const dir = await makeTempDir("agent-world-push-dedup-");
    const prevState = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = dir;
    try {
      let planCalls = 0;
      let askCalls = 0;
      const pusher = new Pusher(
        false,
        async () => {
          planCalls += 1;
          return { text: "# 구현 계획\n- 1단계", at: 1234, card: 77 };
        },
        async () => {
          askCalls += 1;
          return { card: 88, questions: [{ question: "계속할까요?", kind: "choice", options: [{ label: "예" }], multiSelect: false }] };
        },
      );

      const sent: Array<{ endpoint: string; payload: unknown }> = [];
      (pusher as unknown as { send: (t: { endpoint: string }, payload: unknown) => Promise<void> }).send = async (t, payload) => {
        sent.push({ endpoint: t.endpoint, payload });
      };

      await pusher.add(makeSub("https://push.example.test/ko1", "ko"));
      await pusher.add(makeSub("https://push.example.test/ko2", "ko"));
      await pusher.add(makeSub("https://push.example.test/en1", "en"));

      // 초기 기준 스냅샷(primed).
      pusher.observe(makeSnap([makeAgent("p-plan", "working"), makeAgent("p-ask", "working")]));
      await Bun.sleep(20);
      expect(sent.length).toBe(0);

      // 1) observe: plan + ask 모두 3개 구독자(ko 2, en 1)에게 발송 → 각각 1회만 조회.
      pusher.observe(makeSnap([makeAgent("p-plan", "blocked", { plan: 1234 }), makeAgent("p-ask", "blocked")]));
      await Bun.sleep(30);

      expect(planCalls).toBe(1);
      expect(askCalls).toBe(1);
      expect(sent.length).toBe(6);

      const planKo1 = sent.find((s) => s.endpoint.endsWith("/ko1") && (s.payload as { id: string }).id === "p-plan")?.payload;
      const planKo2 = sent.find((s) => s.endpoint.endsWith("/ko2") && (s.payload as { id: string }).id === "p-plan")?.payload;
      const planEn1 = sent.find((s) => s.endpoint.endsWith("/en1") && (s.payload as { id: string }).id === "p-plan")?.payload;
      expect(planKo1).toBe(planKo2);
      expect(planKo1).not.toBe(planEn1);

      const askKo1 = sent.find((s) => s.endpoint.endsWith("/ko1") && (s.payload as { id: string }).id === "p-ask")?.payload;
      const askKo2 = sent.find((s) => s.endpoint.endsWith("/ko2") && (s.payload as { id: string }).id === "p-ask")?.payload;
      const askEn1 = sent.find((s) => s.endpoint.endsWith("/en1") && (s.payload as { id: string }).id === "p-ask")?.payload;
      expect(askKo1).toBe(askKo2);
      expect(askKo1).not.toBe(askEn1);

      // 2) release: ko1 이 present 인 동안 새 ask 발생(held 에 보관) → present 해제 시 나머지 ko2, en1 에게 방출될 때도 askCard 1회만 조회.
      await pusher.add(makeSub("https://push.example.test/ko3", "ko"));
      sent.length = 0;
      askCalls = 0;
      pusher.observe(makeSnap([makeAgent("p-ask", "working")]));
      await pusher.setPresent("https://push.example.test/ko1", true);

      pusher.observe(makeSnap([makeAgent("p-ask", "blocked")]));
      await Bun.sleep(20);
      expect(askCalls).toBe(1);
      expect(sent.map((s) => s.endpoint)).toEqual(["https://push.example.test/ko1"]);

      // present 해제 후 다음 observe 에서 release 가 나머지 3개 구독자(ko2, ko3, en1)에게 방출.
      sent.length = 0;
      askCalls = 0;
      await pusher.setPresent("https://push.example.test/ko1", false);
      pusher.observe(makeSnap([makeAgent("p-ask", "blocked")]));
      await Bun.sleep(30);

      expect(askCalls).toBe(1);
      expect(sent.length).toBe(3);
      const relKo2 = sent.find((s) => s.endpoint.endsWith("/ko2"))?.payload;
      const relKo3 = sent.find((s) => s.endpoint.endsWith("/ko3"))?.payload;
      const relEn1 = sent.find((s) => s.endpoint.endsWith("/en1"))?.payload;
      expect(relKo2).toBe(relKo3);
      expect(relKo2).not.toBe(relEn1);

      await (pusher as unknown as { writing: Promise<void> }).writing;
    } finally {
      if (prevState === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = prevState;
    }
  });
});
