#!/usr/bin/env bun
// 프로젝트 코디네이터가 하네스(Claude·Codex·Antigravity·Sakana)를 가리지 않고 호출하는 경량 로컬 CLI.
// 루프백 Agent World 서버 주소(server/address.ts)와 사용자 전용 접속 열쇠(server/key.ts)를 자동 탐색하며,
// 모든 조작은 서버의 /api/projects/ctl/* 프로젝트 스코프 경계를 통과한다.
import { runningServers } from "../server/address.ts";
import { existingKey } from "../server/key.ts";

function usage(): never {
  console.error(`사용법: bun scripts/project-ctl.ts <명령> [옵션]

명령:
  overview      --project <id>
  read          --project <id> --pane <paneId>
  spawn         --project <id> --repo <경로> [--kind claude|codex|agy|sakana] [--model <id>] [--effort <수준>]
                [--worktree] [--branch <이름>] [--base <브랜치>] [--trust] [--role <역할>] [--label <집이름>] --prompt "<지시>"
                (--trust 는 herdr 가 워크트리 생성 시 저장소 Git 신뢰를 요구할 때만 사용)
  send          --project <id> --pane <paneId> --prompt "<지시>"
  stop          --project <id> --pane <paneId>
  retire        --project <id> --pane <paneId> [--close]
  instructions  --project <id>
  memory-read   --project <id>
  memory-append --project <id> --text "<기록>"
  memory-set    --project <id> --text "<전체 내용>"
`);
  process.exit(1);
}

const BOOLEAN_FLAGS = new Set(["worktree", "trust", "close", "code-mode", "codeMode", "twin", "yolo"]);

export function parseArgs(argv: string[]): { cmd: string; flags: Record<string, string | boolean> } {
  const [cmd = "", ...rest] = argv;
  if (!cmd || cmd === "-h" || cmd === "--help") usage();
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i]!;
    if (!token.startsWith("--")) continue;
    const eq = token.indexOf("=");
    if (eq >= 0) {
      const key = token.slice(2, eq);
      const raw = token.slice(eq + 1);
      flags[key] = BOOLEAN_FLAGS.has(key) ? raw === "true" || raw === "1" : raw;
      continue;
    }
    const key = token.slice(2);
    if (BOOLEAN_FLAGS.has(key)) {
      flags[key] = true;
      continue;
    }
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = true;
    }
  }
  return { cmd, flags };
}

function needFlag(flags: Record<string, string | boolean>, ...names: string[]): string {
  for (const name of names) {
    const v = flags[name];
    if (typeof v === "string" && v.trim()) return v;
  }
  console.error(`필수 옵션 누락: --${names[0]}`);
  process.exit(2);
}

function optStr(flags: Record<string, string | boolean>, ...names: string[]): string | undefined {
  for (const name of names) {
    const v = flags[name];
    if (typeof v === "string" && v.trim()) return v;
  }
  return undefined;
}

async function resolveEndpoint(): Promise<{ url: string; key: string }> {
  const key = await existingKey();
  if (!key) {
    console.error("Agent World 접속 열쇠를 찾을 수 없습니다. 서버가 먼저 실행 중이어야 합니다.");
    process.exit(1);
  }
  const servers = await runningServers();
  const target = servers.find((s) => !s.readonly) ?? servers[0];
  if (!target) {
    console.error("실행 중인 Agent World 서버를 찾을 수 없습니다.");
    process.exit(1);
  }
  return { url: target.url.replace(/\/$/, ""), key };
}

async function request(method: "GET" | "POST", path: string, body?: Record<string, unknown>): Promise<unknown> {
  const { url, key } = await resolveEndpoint();
  const headers: Record<string, string> = {
    "x-agent-world-key": key,
    "accept-language": "ko",
  };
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
  if (!res.ok) {
    console.error(String(data.error ?? `HTTP ${res.status}`));
    process.exit(1);
  }
  return data;
}

export function buildSpawnBody(project: string, flags: Record<string, string | boolean>): Record<string, unknown> {
  const repo = needFlag(flags, "repo", "repoPath");
  const prompt = needFlag(flags, "prompt");
  return {
    project,
    repo,
    prompt,
    kind: optStr(flags, "kind") ?? "claude",
    ...(optStr(flags, "model") ? { model: optStr(flags, "model") } : {}),
    ...(optStr(flags, "effort") ? { effort: optStr(flags, "effort") } : {}),
    ...(optStr(flags, "role") ? { role: optStr(flags, "role") } : {}),
    ...(optStr(flags, "label") ? { label: optStr(flags, "label") } : {}),
    ...(optStr(flags, "branch") ? { branch: optStr(flags, "branch") } : {}),
    ...(optStr(flags, "base") ? { base: optStr(flags, "base") } : {}),
    ...(optStr(flags, "name") ? { name: optStr(flags, "name") } : {}),
    worktree: flags.worktree === true || Boolean(optStr(flags, "branch")),
    ...(flags.trust === true ? { trust: true } : {}),
    codeMode: flags["code-mode"] === true || flags.codeMode === true,
    twin: flags.twin === true,
    yolo: flags.yolo === true,
  };
}

if (import.meta.main) {
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  const project = needFlag(flags, "project", "id");

  switch (cmd) {
    case "overview": {
      const data = await request("GET", `/api/projects/ctl/overview?project=${encodeURIComponent(project)}`);
      console.log(JSON.stringify(data, null, 2));
      break;
    }
    case "read": {
      const pane = needFlag(flags, "pane", "paneId");
      const data = await request("GET", `/api/projects/ctl/read?project=${encodeURIComponent(project)}&pane=${encodeURIComponent(pane)}`);
      console.log(JSON.stringify(data, null, 2));
      break;
    }
    case "spawn": {
      const data = await request("POST", "/api/projects/ctl/spawn", buildSpawnBody(project, flags));
      console.log(JSON.stringify(data, null, 2));
      break;
    }
    case "send": {
      const paneId = needFlag(flags, "pane", "paneId");
      const prompt = needFlag(flags, "prompt");
      const data = await request("POST", "/api/projects/ctl/send", { project, paneId, prompt });
      console.log(JSON.stringify(data, null, 2));
      break;
    }
    case "stop": {
      const paneId = needFlag(flags, "pane", "paneId");
      const data = await request("POST", "/api/projects/ctl/stop", { project, paneId });
      console.log(JSON.stringify(data, null, 2));
      break;
    }
    case "retire": {
      const paneId = needFlag(flags, "pane", "paneId");
      const data = await request("POST", "/api/projects/ctl/retire", {
        project,
        paneId,
        ...(flags.close === true ? { close: true } : {}),
      });
      console.log(JSON.stringify(data, null, 2));
      break;
    }
    case "instructions": {
      const data = (await request("GET", `/api/projects/detail?id=${encodeURIComponent(project)}`)) as { instructions?: string };
      console.log(data.instructions ?? "");
      break;
    }
    case "memory-read": {
      const data = (await request("GET", `/api/projects/detail?id=${encodeURIComponent(project)}`)) as { memory?: string };
      console.log(data.memory ?? "");
      break;
    }
    case "memory-append": {
      const text = needFlag(flags, "text");
      const data = await request("POST", "/api/projects/ctl/memory", { project, mode: "append", text });
      console.log(JSON.stringify(data, null, 2));
      break;
    }
    case "memory-set": {
      const text = needFlag(flags, "text");
      const data = await request("POST", "/api/projects/ctl/memory", { project, mode: "replace", text });
      console.log(JSON.stringify(data, null, 2));
      break;
    }
    default:
      usage();
  }
}
