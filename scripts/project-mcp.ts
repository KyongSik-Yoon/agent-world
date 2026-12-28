#!/usr/bin/env bun
// Agent World 프로젝트 코디네이터용 초경량 stdio MCP 서버(외부 의존성 0, 유휴 시 CPU 0%).
// Claude Code 는 신규 코디네이터 시작 시 세션 전용 `--mcp-config` 로 자동 연결되고,
// Codex·Antigravity 는 사용자가 원할 때 `mcp add` 한 줄로 연결해 같은 도구를 쓸 수 있다.
// 모든 도구 호출은 로컬 Agent World 서버의 프로젝트 스코프 API(/api/projects/ctl/*)를 통과한다.
import { runningServers } from "../server/address.ts";
import { existingKey } from "../server/key.ts";

const DEFAULT_PROJECT = process.env.AGENT_WORLD_PROJECT_ID?.trim() || "";

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const TOOLS = [
  {
    name: "project_overview",
    description: "프로젝트의 연결 저장소, 코디네이터, 소속 워커들의 현재 상태·브랜치·마지막 응답 요약을 조회합니다.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "프로젝트 ID (생략 시 기본 프로젝트 사용)" },
      },
    },
  },
  {
    name: "worker_read",
    description: "프로젝트 소속 워커 하나의 마지막 응답 전문, 최근 활동, git diff 요약, 플랜·질문 상태를 읽습니다.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "프로젝트 ID (생략 시 기본 프로젝트)" },
        paneId: { type: "string", description: "워커의 paneId" },
      },
      required: ["paneId"],
    },
  },
  {
    name: "worker_spawn",
    description: "프로젝트에 연결된 저장소 중 하나에 새 워커(필요 시 워크트리 격리, Claude/Codex/AGY/Sakana 선택)를 띄우고 프로젝트 지침·메모리와 작업 지시를 전달합니다.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "프로젝트 ID (생략 시 기본 프로젝트)" },
        repo: { type: "string", description: "프로젝트에 연결된 저장소 절대 경로" },
        prompt: { type: "string", description: "워커에게 맡길 구체적 작업 지시" },
        kind: { type: "string", enum: ["claude", "codex", "agy", "sakana"], description: "에이전트 하네스 (기본 claude)" },
        model: { type: "string", description: "모델 ID (선택)" },
        effort: { type: "string", description: "사고 수준 (선택)" },
        role: { type: "string", description: "역할 라벨 (예: 백엔드 API, 프론트 UI)" },
        worktree: { type: "boolean", description: "새 워크트리 별채로 격리할지 (기본 true)" },
        branch: { type: "string", description: "새 브랜치 이름 (선택)" },
        base: { type: "string", description: "기준 브랜치 (선택)" },
        trust: { type: "boolean", description: "herdr 가 워크트리 생성 시 저장소 Git 신뢰를 요구할 때만 true 지정 (기본 false)" },
        label: { type: "string", description: "집 또는 탭 이름 (선택)" },
      },
      required: ["repo", "prompt"],
    },
  },
  {
    name: "worker_send",
    description: "프로젝트 소속 워커에게 후속 지시나 조향을 전달합니다. 질문·권한 대기(blocked) 중인 워커에는 거절됩니다.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "프로젝트 ID (생략 시 기본 프로젝트)" },
        paneId: { type: "string", description: "대상 워커 paneId" },
        prompt: { type: "string", description: "전달할 지시" },
      },
      required: ["paneId", "prompt"],
    },
  },
  {
    name: "worker_stop",
    description: "작업 중인 소속 워커의 현재 턴만 안전하게 멈춥니다(blocked 워커 제외).",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "프로젝트 ID (생략 시 기본 프로젝트)" },
        paneId: { type: "string", description: "대상 워커 paneId" },
      },
      required: ["paneId"],
    },
  },
  {
    name: "worker_retire",
    description: "개발자 승인 후 완료·대기·종료 상태의 소속 워커를 명단에서 퇴장시키고, close=true 면 패인(단독 워크스페이스면 워크스페이스)까지 닫습니다. working/blocked 워커는 거절되며 워크트리는 삭제하지 않습니다.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "프로젝트 ID (생략 시 기본 프로젝트)" },
        paneId: { type: "string", description: "대상 워커 paneId" },
        close: { type: "boolean", description: "true 면 온라인 패인/단독 워크스페이스까지 닫음 (기본 false, 워크트리 미삭제)" },
      },
      required: ["paneId"],
    },
  },
  {
    name: "memory_read",
    description: "프로젝트 공유 메모리(MEMORY.md)와 지침(INSTRUCTIONS.md) 전문을 읽습니다.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "프로젝트 ID (생략 시 기본 프로젝트)" },
      },
    },
  },
  {
    name: "memory_append",
    description: "교차 저장소 계약·아키텍처 합의·주의사항을 프로젝트 MEMORY.md 에 타임스탬프와 함께 추가 기록합니다.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "프로젝트 ID (생략 시 기본 프로젝트)" },
        text: { type: "string", description: "추가할 메모리 내용" },
      },
      required: ["text"],
    },
  },
] as const;

async function resolveEndpoint(): Promise<{ url: string; key: string }> {
  const key = await existingKey();
  if (!key) throw new Error("Agent World 접속 열쇠를 찾을 수 없습니다.");
  const servers = await runningServers();
  const target = servers.find((s) => !s.readonly) ?? servers[0];
  if (!target) throw new Error("실행 중인 Agent World 서버를 찾을 수 없습니다.");
  return { url: target.url.replace(/\/$/, ""), key };
}

async function apiCall(method: "GET" | "POST", path: string, body?: Record<string, unknown>): Promise<unknown> {
  const { url, key } = await resolveEndpoint();
  const headers: Record<string, string> = { "x-agent-world-key": key, "accept-language": "ko" };
  if (method === "POST") {
    headers["content-type"] = "application/json";
    headers.origin = url;
  }
  const res = await fetch(`${url}${path}`, {
    method,
    headers,
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = (await res.json().catch(() => ({ error: `HTTP ${res.status}` }))) as Record<string, unknown>;
  if (!res.ok) throw new Error(String(data.error ?? `HTTP ${res.status}`));
  return data;
}

function projectIdOf(args: Record<string, unknown>): string {
  const given = typeof args.project === "string" && args.project.trim() ? args.project.trim() : DEFAULT_PROJECT;
  if (!given) throw new Error("project ID 가 필요합니다(AGENT_WORLD_PROJECT_ID 또는 project 인자 지정).");
  return given;
}

async function callTool(name: string, args: Record<string, unknown>): Promise<string> {
  const project = projectIdOf(args);
  switch (name) {
    case "project_overview": {
      const data = await apiCall("GET", `/api/projects/ctl/overview?project=${encodeURIComponent(project)}`);
      return JSON.stringify(data, null, 2);
    }
    case "worker_read": {
      const paneId = String(args.paneId ?? "").trim();
      if (!paneId) throw new Error("paneId 가 필요합니다.");
      const data = await apiCall("GET", `/api/projects/ctl/read?project=${encodeURIComponent(project)}&pane=${encodeURIComponent(paneId)}`);
      return JSON.stringify(data, null, 2);
    }
    case "worker_spawn": {
      const repo = String(args.repo ?? "").trim();
      const prompt = String(args.prompt ?? "").trim();
      if (!repo || !prompt) throw new Error("repo 와 prompt 가 필요합니다.");
      const data = await apiCall("POST", "/api/projects/ctl/spawn", {
        project,
        repo,
        prompt,
        kind: typeof args.kind === "string" && args.kind ? args.kind : "claude",
        worktree: args.worktree !== false,
        ...(typeof args.model === "string" && args.model ? { model: args.model } : {}),
        ...(typeof args.effort === "string" && args.effort ? { effort: args.effort } : {}),
        ...(typeof args.role === "string" && args.role ? { role: args.role } : {}),
        ...(typeof args.branch === "string" && args.branch ? { branch: args.branch } : {}),
        ...(typeof args.base === "string" && args.base ? { base: args.base } : {}),
        ...(args.trust === true ? { trust: true } : {}),
        ...(typeof args.label === "string" && args.label ? { label: args.label } : {}),
      });
      return JSON.stringify(data, null, 2);
    }
    case "worker_send": {
      const paneId = String(args.paneId ?? "").trim();
      const prompt = String(args.prompt ?? "").trim();
      if (!paneId || !prompt) throw new Error("paneId 와 prompt 가 필요합니다.");
      const data = await apiCall("POST", "/api/projects/ctl/send", { project, paneId, prompt });
      return JSON.stringify(data, null, 2);
    }
    case "worker_stop": {
      const paneId = String(args.paneId ?? "").trim();
      if (!paneId) throw new Error("paneId 가 필요합니다.");
      const data = await apiCall("POST", "/api/projects/ctl/stop", { project, paneId });
      return JSON.stringify(data, null, 2);
    }
    case "worker_retire": {
      const paneId = String(args.paneId ?? "").trim();
      if (!paneId) throw new Error("paneId 가 필요합니다.");
      const data = await apiCall("POST", "/api/projects/ctl/retire", {
        project,
        paneId,
        ...(args.close === true ? { close: true } : {}),
      });
      return JSON.stringify(data, null, 2);
    }
    case "memory_read": {
      const data = (await apiCall("GET", `/api/projects/detail?id=${encodeURIComponent(project)}`)) as { instructions?: string; memory?: string; instructionsPath?: string; memoryPath?: string };
      return JSON.stringify(
        {
          instructionsPath: data.instructionsPath,
          memoryPath: data.memoryPath,
          instructions: data.instructions ?? "",
          memory: data.memory ?? "",
        },
        null,
        2,
      );
    }
    case "memory_append": {
      const text = String(args.text ?? "").trim();
      if (!text) throw new Error("text 가 필요합니다.");
      const data = await apiCall("POST", "/api/projects/ctl/memory", { project, mode: "append", text });
      return JSON.stringify(data, null, 2);
    }
    default:
      throw new Error(`알 수 없는 도구: ${name}`);
  }
}

function sendMsg(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
}

async function handle(req: JsonRpcRequest): Promise<void> {
  const { id, method, params = {} } = req;
  if (!method) return;
  if (method === "notifications/initialized" || method.startsWith("notifications/")) return;
  if (id === undefined || id === null) return;
  try {
    if (method === "initialize") {
      sendMsg({
        id,
        result: {
          protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "agent-world-project", version: "1.0.0" },
        },
      });
      return;
    }
    if (method === "ping") {
      sendMsg({ id, result: {} });
      return;
    }
    if (method === "tools/list") {
      sendMsg({ id, result: { tools: TOOLS } });
      return;
    }
    if (method === "tools/call") {
      const name = typeof params.name === "string" ? params.name : "";
      const args = typeof params.arguments === "object" && params.arguments !== null ? (params.arguments as Record<string, unknown>) : {};
      try {
        const text = await callTool(name, args);
        sendMsg({ id, result: { content: [{ type: "text", text }] } });
      } catch (e) {
        sendMsg({ id, result: { isError: true, content: [{ type: "text", text: (e as Error).message }] } });
      }
      return;
    }
    sendMsg({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  } catch (e) {
    sendMsg({ id, error: { code: -32603, message: (e as Error).message } });
  }
}

// newline-delimited JSON-RPC 2.0 스트림 처리(유휴 중 이벤트 대기만 해 CPU 0%).
const decoder = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  for (;;) {
    const nl = buf.indexOf("\n");
    if (nl < 0) break;
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line || line.startsWith("Content-Length:")) continue;
    try {
      const parsed = JSON.parse(line) as JsonRpcRequest;
      void handle(parsed);
    } catch {
      // 잘못된 조각은 무시한다.
    }
  }
}
