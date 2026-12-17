import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:net";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Activity } from "../shared/types.ts";
import { agyReader } from "./adapters/agy.ts";
import { SeenStore } from "./seen.ts";
import { beginRow, emptySummary, pushActivity } from "./summary.ts";
import { TailedLog } from "./tail.ts";
import { doneStamp, World } from "./world.ts";

const dirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];
const prevState = process.env.XDG_STATE_HOME;
const prevSock = process.env.HERDR_SOCKET_PATH;
const prevAgy = process.env.AGY_HOME;

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  if (prevState === undefined) delete process.env.XDG_STATE_HOME;
  else process.env.XDG_STATE_HOME = prevState;
  if (prevSock === undefined) delete process.env.HERDR_SOCKET_PATH;
  else process.env.HERDR_SOCKET_PATH = prevSock;
  if (prevAgy === undefined) delete process.env.AGY_HOME;
  else process.env.AGY_HOME = prevAgy;
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function tempEnv(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "agent-world-seen-test-"));
  dirs.push(dir);
  process.env.XDG_STATE_HOME = dir;
  delete process.env.HERDR_SOCKET_PATH;
  return dir;
}

describe("SeenStore 및 doneStamp", () => {
  test("PC 재시작·복원으로 state_change_seq 가 바뀌어도 같은 응답 지문이면 확인 상태를 유지한다", async () => {
    await tempEnv();
    const s = emptySummary();
    beginRow(s, 4096);
    pushActivity(s, "text", "", "13:08:48 응답 완료", "2026-12-17T04:08:48.000Z");
    const stamp = doneStamp("sess-agy-12", s.recent, 1_797_480_528_000);
    expect(stamp).toBe("sess-agy-12:text:2026-12-17T04:08:48.000Z:4096.0");

    const beforeRestart = new SeenStore();
    await beforeRestart.load();
    beforeRestart.set("wDF:p2", { seq: 150, stamp });
    await beforeRestart.load();

    // 서버 재시작 시뮬레이션: 디스크에서 다시 읽어 온 뒤 herdr 복원 과정을 거친다.
    const afterRestart = new SeenStore();
    await afterRestart.load();

    // 복원 직후 세션이 아직 붙지 않은 중간 상태(stamp 없음)에서는 기록을 지우지 않는다.
    expect(afterRestart.check("wDF:p2", 1, undefined, false)).toBe(false);
    // 복원 중 working 상태로 잠깐 튀어도 같은 응답이면 기록을 유지한다.
    expect(afterRestart.check("wDF:p2", 12, stamp, false)).toBe(true);
    // 최종 done 이 새 seq(24)로 들어와도 같은 응답 지문이면 seen=true 를 반환하고 새 seq 를 동기화한다.
    expect(afterRestart.check("wDF:p2", 24, stamp, true)).toBe(true);
    await afterRestart.load();

    // 새 seq 로 동기화된 기록이 디스크에도 저장돼 다음 재시작에도 유지된다.
    const persisted = JSON.parse(await readFile(join(process.env.XDG_STATE_HOME!, "agent-world", "seen.json"), "utf8")) as Record<string, unknown>;
    expect(persisted["wDF:p2"]).toEqual({ seq: 24, stamp });
  });

  test("실제 로그에 새 응답이나 새 지시가 생기면 확인 기록을 무효화해 미확인 완료로 띄운다", async () => {
    await tempEnv();
    const s = emptySummary();
    beginRow(s, 1000);
    pushActivity(s, "text", "", "이전 응답", "2026-12-17T04:08:48.000Z");
    const oldStamp = doneStamp("sess-1", s.recent, 1000);

    const store = new SeenStore();
    await store.load();
    store.set("wDF:p2", { seq: 24, stamp: oldStamp });
    await store.load();

    // 새 지시 또는 새 응답이 로그에 추가되면 지문이 바뀐다.
    beginRow(s, 2000);
    pushActivity(s, "user", "", "다음 작업", "2026-12-17T06:00:00.000Z");
    const userStamp = doneStamp("sess-1", s.recent, 2000);
    expect(userStamp).not.toBe(oldStamp);
    expect(store.check("wDF:p2", 25, userStamp, false)).toBe(false);

    beginRow(s, 3000);
    pushActivity(s, "text", "", "새 응답", "2026-12-17T06:01:00.000Z");
    const newStamp = doneStamp("sess-1", s.recent, 3000);
    expect(store.check("wDF:p2", 26, newStamp, true)).toBe(false);

    // 우연히 seq 가 기존 값(24)과 같더라도 응답 지문이 다르면 새 완료로 판정한다.
    store.set("wDF:p2", { seq: 24, stamp: oldStamp });
    expect(store.check("wDF:p2", 24, newStamp, true)).toBe(false);
    await store.load();
  });

  test("기존 숫자 형식 seen.json 과 하위 호환되며 지문이 생기면 자동으로 보강한다", async () => {
    const dir = await tempEnv();
    const statePath = join(dir, "agent-world");
    await Bun.write(join(statePath, "seen.json"), JSON.stringify({ "wDF:p2": 24, "wCS:p1": 1347 }));

    const store = new SeenStore();
    await store.load();
    // 같은 seq 로 지문과 함께 확인하면 기존 숫자 기록을 { seq, stamp } 로 보강한다.
    expect(store.check("wDF:p2", 24, "sess-1:text:2026-12-17T04:08:48.000Z:4096.0", true)).toBe(true);
    // 이후 재시작으로 seq 가 3 으로 초기화되어도 보강된 지문으로 확인 상태를 유지한다.
    expect(store.check("wDF:p2", 3, "sess-1:text:2026-12-17T04:08:48.000Z:4096.0", true)).toBe(true);

    // 지문이 없던 기존 숫자 기록은 seq 가 달라지면 기존과 동일하게 무효화한다.
    expect(store.check("wCS:p1", 1348, undefined, true)).toBe(false);
    await store.load();
  });

  test("undo(null)로 확인 기록을 지우면 같은 응답도 다시 미확인 완료가 된다", async () => {
    await tempEnv();
    const store = new SeenStore();
    await store.load();
    const stamp = "sess-1:text:2026-12-17T04:08:48.000Z:4096.0";
    store.set("wDF:p2", { seq: 24, stamp });
    expect(store.check("wDF:p2", 24, stamp, true)).toBe(true);

    store.set("wDF:p2", null);
    expect(store.check("wDF:p2", 24, stamp, true)).toBe(false);
    await store.load();
  });

  test("doneStamp 는 thinking·compact 와 파일 mtime 변동에 흔들리지 않고 세션·마지막 의미 활동으로 구분한다", () => {
    const s = emptySummary();
    beginRow(s, 500);
    pushActivity(s, "text", "", "완료 응답", "2026-12-17T04:08:48.000Z");
    const base = doneStamp("sess-1", s.recent, 1_000_000);

    // 복원 시 부기 행으로 mtimeMs 만 바뀌거나 thinking/compact 가 덧붙어도 지문은 유지된다.
    const withTrailing: Activity[] = [
      ...s.recent,
      { kind: "thinking", name: "", text: "", at: "2026-12-17T04:08:49.000Z" },
      { kind: "compact", name: "", text: "요약", at: "2026-12-17T04:10:00.000Z" },
    ];
    expect(doneStamp("sess-1", withTrailing, 2_000_000)).toBe(base);

    // 다른 세션이면 같은 활동이어도 지문이 다르다.
    expect(doneStamp("sess-2", s.recent, 1_000_000)).not.toBe(base);

    // 활동이 비어 있으면 logUpdatedAt 으로 fallback 한다.
    expect(doneStamp("sess-1", [], 1_797_480_528_123.9)).toBe("sess-1:log:1797480528123");
    // 세션 ID 가 없으면 지문을 만들지 않는다.
    expect(doneStamp(undefined, s.recent, 1_000_000)).toBeUndefined();
  });

  test("잘못된 형식의 seen.json 항목은 무시하고 유효한 항목만 읽는다", async () => {
    const dir = await tempEnv();
    const file = join(dir, "agent-world", "seen.json");
    await Bun.write(file, "{}");
    await writeFile(
      file,
      JSON.stringify({
        okNum: 10,
        okObj: { seq: 20, stamp: "s1:text:t1:1.0" },
        badEmptyStamp: { seq: 30, stamp: "" },
        badType: "not-a-mark",
      }),
    );

    const store = new SeenStore();
    await store.load();
    expect(store.check("okNum", 10)).toBe(true);
    expect(store.check("okObj", 99, "s1:text:t1:1.0", false)).toBe(true);
    expect(store.check("badEmptyStamp", 30)).toBe(false);
    expect(store.check("badType", 0)).toBe(false);
    await store.load();
  });

  test("AGY 로그를 새 프로세스에서 다시 읽어도 같은 응답은 확인 상태를 유지하고 새 응답이 붙으면 해제한다", async () => {
    const dir = await tempEnv();
    const logPath = join(dir, "transcript_full.jsonl");
    const firstTurn = [
      JSON.stringify({ type: "USER_INPUT", created_at: "2026-12-17T04:08:00.000Z", content: "<USER_REQUEST>상태 확인</USER_REQUEST>" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", created_at: "2026-12-17T04:08:48.000Z", content: "정상입니다.", model: "gemini-4-neon" }),
    ].join("\n") + "\n";
    await writeFile(logPath, firstTurn);

    // 재시작 전: 로그를 읽고 완료 확인 처리
    const tail1 = new TailedLog(logPath, agyReader);
    await tail1.refresh();
    const stamp1 = doneStamp("agy-12", tail1.state.recent, tail1.mtimeMs);
    expect(stamp1).toBeDefined();

    const store1 = new SeenStore();
    await store1.load();
    store1.set("wDF:p2", { seq: 150, stamp: stamp1 });
    await store1.load();

    // 재시작 후: 새 TailedLog 와 새 SeenStore 로 같은 로그를 다시 읽고, state_change_seq 가 24 로 초기화돼 들어옴
    const tail2 = new TailedLog(logPath, agyReader);
    await tail2.refresh();
    const stamp2 = doneStamp("agy-12", tail2.state.recent, tail2.mtimeMs);
    expect(stamp2).toBe(stamp1);

    const store2 = new SeenStore();
    await store2.load();
    expect(store2.check("wDF:p2", 24, stamp2, true)).toBe(true);

    // 이후 실제로 새 지시와 새 응답이 로그에 덧붙으면 미확인 완료로 전환된다.
    const secondTurn = [
      JSON.stringify({ type: "USER_INPUT", created_at: "2026-12-17T06:10:00.000Z", content: "<USER_REQUEST>후속 작업</USER_REQUEST>" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", created_at: "2026-12-17T06:10:30.000Z", content: "후속 완료.", model: "gemini-4-neon" }),
    ].join("\n") + "\n";
    await appendFile(logPath, secondTurn);
    await tail2.refresh();
    const stamp3 = doneStamp("agy-12", tail2.state.recent, tail2.mtimeMs);
    expect(stamp3).not.toBe(stamp2);
    expect(store2.check("wDF:p2", 25, stamp3, true)).toBe(false);
    await store2.load();
  });

  test("World.snapshot() 은 재시작·복원 뒤 state_change_seq 가 바뀌어도 확인한 응답을 미확인 done 으로 되살리지 않는다", async () => {
    const dir = await tempEnv();
    const agyHome = join(dir, "agy-home");
    process.env.AGY_HOME = agyHome;
    const sessionId = "11111111-2222-3333-4444-555555555555";
    const logDir = join(agyHome, "brain", sessionId, ".system_generated", "logs");
    await mkdir(logDir, { recursive: true });
    const logPath = join(logDir, "transcript_full.jsonl");
    await writeFile(
      logPath,
      [
        JSON.stringify({ type: "USER_INPUT", created_at: "2026-12-17T04:08:00.000Z", content: "<USER_REQUEST>점검</USER_REQUEST>" }),
        JSON.stringify({ type: "PLANNER_RESPONSE", created_at: "2026-12-17T04:08:48.000Z", content: "13:08:48 응답", model: "gemini-4-neon" }),
      ].join("\n") + "\n",
    );

    let agentStatus = "done";
    let stateSeq = 150;
    let hasSession = true;
    const socketPath = join(dir, "herdr.sock");
    const server: Server = createServer((socket) => {
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl < 0) return;
        const req = JSON.parse(buf.slice(0, nl)) as { id: string };
        const reply = {
          result: {
            snapshot: {
              workspaces: [{ workspace_id: "wDF", number: 1, label: "proj" }],
              tabs: [{ tab_id: "t1", workspace_id: "wDF", label: "main", number: 1 }],
              panes: [{ pane_id: "wDF:p2", workspace_id: "wDF", tab_id: "t1", cwd: dir }],
              agents: [
                {
                  pane_id: "wDF:p2",
                  workspace_id: "wDF",
                  tab_id: "t1",
                  agent: "agy",
                  name: "agy-12",
                  agent_status: agentStatus,
                  state_change_seq: stateSeq,
                  agent_session: hasSession ? { kind: "id", value: sessionId } : undefined,
                  cwd: dir,
                },
              ],
            },
          },
        };
        socket.end(`${JSON.stringify({ id: req.id, ...reply })}\n`);
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    process.env.HERDR_SOCKET_PATH = socketPath;
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

    // 1) 재시작 전: done 상태에서 확인 완료 처리
    const world1 = new World(true);
    world1.setScreenReader(() => "");
    const snap1 = await world1.snapshot();
    expect(snap1.agents[0]?.status).toBe("done");
    expect(world1.markSeen("wDF:p2", false)).toBe(true);
    const snap2 = await world1.snapshot();
    expect(snap2.agents[0]?.status).toBe("idle");
    expect(snap2.agents[0]?.seen).toBe(true);

    // 2) PC 재시작·herdr 복원 시뮬레이션: 새 World 인스턴스, 중간 상태(세션 미연결 unknown → working) 후 seq=24 로 done 복원
    const world2 = new World(true);
    world2.setScreenReader(() => "");

    agentStatus = "unknown";
    stateSeq = 1;
    hasSession = false;
    await world2.snapshot();

    agentStatus = "working";
    stateSeq = 10;
    hasSession = true;
    await world2.snapshot();

    agentStatus = "done";
    stateSeq = 24;
    const restored = await world2.snapshot();
    expect(restored.agents[0]?.status).toBe("idle");
    expect(restored.agents[0]?.seen).toBe(true);

    // 3) 실제 새 응답이 로그에 기록되고 새 seq=25 로 done 이 들어오면 미확인 done 으로 표시
    await appendFile(
      logPath,
      [
        JSON.stringify({ type: "USER_INPUT", created_at: "2026-12-17T06:20:00.000Z", content: "<USER_REQUEST>새 작업</USER_REQUEST>" }),
        JSON.stringify({ type: "PLANNER_RESPONSE", created_at: "2026-12-17T06:20:10.000Z", content: "새 응답 완료", model: "gemini-4-neon" }),
      ].join("\n") + "\n",
    );
    stateSeq = 25;
    const nextDone = await world2.snapshot();
    expect(nextDone.agents[0]?.status).toBe("done");
    expect(nextDone.agents[0]?.seen).toBeUndefined();
    // 비동기 seen.json 저장이 임시 디렉터리 삭제 전에 마무리되도록 한 번 더 flush 대기한다.
    await world2.snapshot();
  });
});
