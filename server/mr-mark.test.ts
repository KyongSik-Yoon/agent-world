import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { agy } from "./adapters/agy.ts";
import { claude } from "./adapters/claude.ts";
import { codex } from "./adapters/codex.ts";
import { findMrMark, mrOfCall, reviewCall } from "./mr-mark.ts";
import { TailedLog } from "./tail.ts";

const of = (command: string): ReturnType<typeof mrOfCall> => mrOfCall({ command }, "/w/farm");

describe("mrOfCall", () => {
  test("커밋을 받거나 견주는 명령에서 번호를 읽는다", () => {
    for (const cmd of [
      "git fetch origin refs/merge-requests/12/head",
      "git fetch -q origin main refs/merge-requests/12/head && git log --oneline -5 FETCH_HEAD",
      "git fetch origin pull/12/head:pr-12",
      "git fetch origin +refs/pull/12/merge 2>&1 | tail -3",
      "glab mr view 12 | head -40; glab mr diff 12 --raw 2>/dev/null | head -400",
      "glab mr diff '!12'",
      "gh pr diff 12 --name-only",
      'gh pr diff "#12"',
      "(gh pr diff 12)",
      "glab api projects/:id/merge_requests/12/changes | jq .",
      'glab api "projects/:id/merge_requests/12/diffs?per_page=100"',
    ])
      expect([cmd, of(cmd)]).toEqual([cmd, { id: 12, dir: "/w/farm" }]);
  });

  test("제목이나 상태만 본 명령은 약하게 센다", () => {
    for (const cmd of [
      "glab mr view 12",
      "glab mr view '!12' --comments | head -40",
      "gh pr view 12 --json title,body",
      "glab api projects/:id/merge_requests/12",
      'glab api "projects/:id/merge_requests/12?per_page=1" | jq .diff_refs',
      "glab api projects/:id/merge_requests/12/notes",
    ])
      expect([cmd, of(cmd)]).toEqual([cmd, { id: 12, dir: "/w/farm", glance: true }]);
    expect(of("gh pr view https://github.com/farm/barn/pull/12")).toEqual({ id: 12, dir: "/w/farm", repo: "farm/barn", glance: true });
    // 다른 것을 함께 보았어도 코드를 받은 것이 이긴다.
    expect(of("glab mr view 11; glab mr diff 12")).toEqual({ id: 12, dir: "/w/farm" });
    expect(of("glab mr view 11; glab mr view 12")).toBeUndefined();
  });

  test("MR 을 읽지 않는 명령, 여럿을 훑는 명령, 적어 넣기만 한 명령은 세지 않는다", () => {
    for (const cmd of [
      "glab mr list --per-page 12",
      "glab mr note 12 -m '고맙습니다'",
      "glab mr view",
      "glab api projects/:id/merge_requests",
      "git fetch origin feature/123",
      "git fetch origin refs/heads/pull/12",
      "git log --grep pull/12/head",
      "glab mr diff",
      "glab mr diff --color=never; sleep 12",
      "for n in 11 12; do glab mr diff $n; done",
      "git fetch origin refs/merge-requests/11/head refs/merge-requests/12/head",
      "glab mr diff 11; glab mr diff 12",
      "cat > guide.md <<'EOS'\n받는 법:\ngit fetch origin refs/merge-requests/12/head\nEOS\ngit add guide.md",
    ])
      expect([cmd, of(cmd)]).toEqual([cmd, undefined]);
    expect(mrOfCall({ file_path: "pull/12/head" }, "/w/farm")).toBeUndefined();
    expect(mrOfCall(undefined, "/w/farm")).toBeUndefined();
    // 아주 긴 글을 적어 넣는 명령에서 멈칫하지 않는다.
    const since = performance.now();
    for (const word of ["pull/12/head ", "glab mr diff ", "api pull/12/head ", "<<EOS\npull/12/head\n"]) of(word.repeat(50_000));
    expect(performance.now() - since).toBeLessThan(500);
  });

  test("어느 폴더에서 받았는지 따라간다", () => {
    expect(of("cd ../barn && git fetch origin refs/merge-requests/12/head")?.dir).toBe("/w/barn");
    expect(of('cd "/w/my barn"; cd sub; gh pr diff 12')?.dir).toBe("/w/my barn/sub");
    expect(of("git -C ~/w/barn fetch origin pull/12/head")?.dir).toBe(join(homedir(), "w/barn"));
    // 받은 뒤에 옮긴 것은 상관없다.
    expect(of("glab mr diff 12 > /tmp/a.diff && cd /elsewhere && ls")?.dir).toBe("/w/farm");
    // 어디인지 알 수 없으면 어느 저장소의 번호인지도 모른다.
    expect(of('cd "$ROOT" && glab mr diff 12')).toBeUndefined();
    expect(of("cd `git rev-parse --show-toplevel` && glab mr diff 12")).toBeUndefined();
  });

  test("명령에 적힌 저장소를 함께 읽는다", () => {
    for (const cmd of [
      "glab mr diff 12 -R farm/barn",
      "gh pr diff 12 --repo=farm/barn",
      "glab mr diff 12 -R https://gitlab.example.com/farm/barn.git",
      "gh pr diff https://github.com/farm/barn/pull/12",
      "glab mr diff https://gitlab.example.com/farm/barn/-/merge_requests/12",
      "gh api repos/farm/barn/pulls/12/files --paginate",
      "glab api projects/farm%2Fbarn/merge_requests/12/changes",
      "git fetch https://gitlab.example.com/farm/barn.git refs/merge-requests/12/head",
    ])
      expect([cmd, of(cmd)]).toEqual([cmd, { id: 12, dir: "/w/farm", repo: "farm/barn" }]);
    // 옆 명령의 저장소는 이 명령의 것이 아니다.
    expect(of("gh issue list -R other/app; gh pr diff 12")).toEqual({ id: 12, dir: "/w/farm" });
    expect(of("glab api projects/345/merge_requests/12/changes")).toBeUndefined();
    expect(of("gh pr diff 12 -R $REPO")).toBeUndefined();
  });
});

test("reviewCall 은 리뷰 스킬을 부른 말에서 대상을 읽는다", () => {
  for (const said of ["/mr-review 12", "/mr-review !12 요약이 맞는지", "$pr-review #12", "/code-review ultra 12", "/code-review --max-findings 5 --comment 12", "/pr-review-toolkit:review-pr 12", "  /mr-review 12 3\n둘째 줄 99"])
    expect([said, reviewCall(said)]).toEqual([said, { id: 12 }]);
  expect(reviewCall("/mr-review https://gitlab.example.com/farm/tools/barn/-/merge_requests/12#note_3")).toEqual({ id: 12, repo: "farm/tools/barn" });
  // 번호 없이 부른 MR 리뷰. 번호가 이름표가 아닌 것(3번 조각)도 마찬가지다.
  for (const said of ["/mr-review", "/mr-review\n12 줄짜리 글", "/mr-review 3번 조각 더"]) expect([said, reviewCall(said)]).toEqual([said, {}]);
  for (const said of ["/code-review", "/code-review high --max-findings 5", "/clear 12", "/pr-notes/12.md 를 고쳐 줘", "/preview 12", "mr-review 12", "MR 12 를 /mr-review 로 보자"]) expect([said, reviewCall(said)]).toEqual([said, undefined]);
});

describe("로그에서 읽고 있는 MR 을 찾는다", () => {
  const dir = mkdtempSync(join(tmpdir(), "aw-mr-mark-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const jsonl = (name: string, rows: unknown[]): string => {
    const path = join(dir, name);
    writeFileSync(path, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`);
    return path;
  };
  const tool = (at: string, name: string, input: object): object => ({ uuid: at, type: "assistant", timestamp: at, cwd: "/w/farm", message: { role: "assistant", content: [{ type: "tool_use", id: at, name, input }] } });

  test("에이전트마다 다른 칸에 적힌 명령에서 읽는다", async () => {
    const at = "2026-12-20T01:00:00.000Z";
    const cmd = "git fetch origin refs/merge-requests/12/head";
    const logs: Array<[typeof claude, unknown[], string | undefined]> = [
      [claude, [tool(at, "Bash", { command: cmd })], "/w/farm"],
      [codex, [{ timestamp: at, type: "response_item", payload: { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd, workdir: "/w/barn" }), call_id: "c1" } }], "/w/barn"],
      [codex, [{ timestamp: at, type: "response_item", payload: { type: "function_call", name: "shell", arguments: JSON.stringify({ command: ["bash", "-lc", cmd], workdir: "/w/barn" }), call_id: "c1" } }], "/w/barn"],
      [agy, [{ step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", created_at: at, tool_calls: [{ name: "run_command", args: { CommandLine: JSON.stringify(cmd), Cwd: JSON.stringify("/w/barn") } }] }], "/w/barn"],
    ];
    for (const [i, [harness, rows, where]] of logs.entries()) {
      const log = new TailedLog(jsonl(`${i}.jsonl`, rows), harness.reader);
      await log.refresh();
      expect([i, log.state.mr]).toEqual([i, { id: 12, at, dir: where }]);
    }
  });

  test("마지막으로 받은 것이 이기고, 그 뒤로 파일을 고친 때를 함께 안다", async () => {
    const log = new TailedLog(
      jsonl("last.jsonl", [
        tool("2026-12-20T01:00:00.000Z", "Bash", { command: "glab mr diff 11" }),
        tool("2026-12-20T02:00:00.000Z", "Edit", { file_path: "/w/farm/a.ts", old_string: "a", new_string: "b" }),
        tool("2026-12-20T03:00:00.000Z", "Bash", { command: "glab mr diff 12" }),
        tool("2026-12-20T04:00:00.000Z", "Read", { file_path: "/w/farm/a.ts" }),
      ]),
      claude.reader,
    );
    await log.refresh();
    expect(log.state.mr?.id).toBe(12);
    expect(log.state.editedAt).toBe("2026-12-20T02:00:00.000Z");
  });

  const say = (role: "user" | "assistant", text: string, at = "2026-12-20T05:00:00.000Z"): object => ({ uuid: text.slice(0, 9), type: role, timestamp: at, cwd: "/w/farm", message: { role, content: [{ type: "text", text }] } });
  /** 빗금으로 부른 스킬이 Claude 의 로그에 남는 모양. */
  const slash = (at: string, name: string, args = ""): object => ({ uuid: at, type: "user", timestamp: at, cwd: "/w/farm", message: { role: "user", content: `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>${args && `\n<command-args>${args}</command-args>`}` } });
  const [T1, T2, T3] = ["2026-12-20T01:00:00.000Z", "2026-12-20T02:00:00.000Z", "2026-12-20T03:00:00.000Z"] as const;

  test("리뷰 스킬을 부른 번호를, 번호가 없으면 그 뒤 처음 본 MR 을 읽는다", async () => {
    const look = (at: string, id: number): object => tool(at, "Bash", { command: `glab api projects/:id/merge_requests/${id}` });
    const cases: Array<[string, unknown[], object]> = [
      ["번호를 주고 부름", [slash(T1, "mr-review", "12")], { mr: { id: 12, at: T1, dir: "/w/farm" } }],
      ["본 것은 부른 것을 덮지 않음", [slash(T1, "mr-review", "12"), look(T2, 15)], { mr: { id: 12, at: T1, dir: "/w/farm" }, mrSeen: { id: 15, at: T2, dir: "/w/farm", glance: true } }],
      ["에이전트가 스스로 부름", [tool(T1, "Skill", { skill: "mr-review", args: "12" })], { mr: { id: 12, at: T1, dir: "/w/farm" } }],
      ["번호 없이 부름", [look(T1, 11), slash(T2, "mr-review"), look(T3, 12)], { mr: { id: 12, at: T3, dir: "/w/farm" }, mrSeen: { id: 11, at: T1, dir: "/w/farm", glance: true } }],
      ["리뷰가 아닌 일에서 봄", [look(T1, 11), slash(T2, "code-review"), look(T3, 12)], { mrSeen: { id: 12, at: T3, dir: "/w/farm", glance: true } }],
    ];
    for (const [i, [name, rows, want]] of cases.entries()) {
      const path = jsonl(`call-${i}.jsonl`, rows);
      const log = new TailedLog(path, claude.reader);
      await log.refresh();
      const { mr, mrSeen } = log.state;
      expect([name, { ...(mr ? { mr } : {}), ...(mrSeen ? { mrSeen } : {}) }]).toEqual([name, want]);
      // 거슬러 찾아도 같다.
      expect([name, await findMrMark(path, statSync(path).size, claude.reader)]).toEqual([name, (want as { mr?: object }).mr ?? (want as { mrSeen: object }).mrSeen] as never);
    }
    const codexCall = new TailedLog(jsonl("call-codex.jsonl", [{ timestamp: T1, type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", content: [{ type: "text", text: "$pr-review 12" }] } } }]), codex.reader);
    await codexCall.refresh();
    expect(codexCall.state.mr).toEqual({ id: 12, at: T1 });
    const agyPath = jsonl("call-agy.jsonl", [{ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: T1, content: "<USER_REQUEST>\n/pr-review 12\n</USER_REQUEST>" }]);
    expect((await findMrMark(agyPath, statSync(agyPath).size, agy.reader))?.id).toBe(12);
  });

  test("번호 없이 부른 것이 꼬리 창 앞에 있으면 꼬리 창에서 본 MR 이 그 리뷰의 것이다", async () => {
    const path = jsonl("asked.jsonl", [tool(T1, "Bash", { command: "glab mr diff 11" }), slash(T2, "mr-review"), say("user", "크게 묶어서 보여 줘")]);
    const size = statSync(path).size;
    expect(await findMrMark(path, size, claude.reader, { id: 12, at: T3, dir: "/w/farm", glance: true })).toEqual({ id: 12, at: T3, dir: "/w/farm" });
    // 아직 어느 MR 도 보지 않았으면 지난 리뷰의 것을 내놓지 않는다.
    expect(await findMrMark(path, size, claude.reader)).toBeUndefined();
  });

  test("꼬리 창 앞은 거슬러 찾되, 대화에 인용한 명령은 세지 않는다", async () => {
    const path = jsonl("back.jsonl", [
      tool("2026-12-20T01:00:00.000Z", "Bash", { command: "glab mr diff 11" }),
      tool("2026-12-20T02:00:00.000Z", "Bash", { command: "git fetch origin refs/merge-requests/12/head" }),
      ...Array.from({ length: 300 }, (_, i) => say("assistant", `${i} ${"긴 이야기 ".repeat(200)}`)),
      say("user", "`git fetch origin refs/merge-requests/99/head` 로 받으면 돼?"),
      say("assistant", "네, `glab mr diff 98` 도 됩니다. `/mr-review 97` 로 불러도 되고요."),
      tool("2026-12-20T06:00:00.000Z", "Bash", { command: "glab mr view 15" }),
    ]);
    expect(await findMrMark(path, statSync(path).size, claude.reader)).toEqual({ id: 12, at: "2026-12-20T02:00:00.000Z", dir: "/w/farm" });
    const none = jsonl("none.jsonl", [say("user", "glab mr diff 98")]);
    expect(await findMrMark(none, statSync(none).size, claude.reader)).toBeUndefined();
  });
});
