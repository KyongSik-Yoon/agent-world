// 상태 폴더에 한 줄씩 쌓는 기록(away.jsonl, slow-term.jsonl, notice-answer.jsonl).
import { appendFile, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import { ensureStateDir, stateDir, writePrivate } from "./key.ts";

/** 이만큼 넘으면 뒤쪽 절반만 남긴다. 한 줄이 100~300바이트다. */
const MAX_BYTES = 256 * 1024;

let writing: Promise<void> = Promise.resolve();

/** 이 요청을 보낸 기기의 종류. */
export const deviceOf = (userAgent: string): string => /Android|iPhone|iPad/.exec(userAgent)?.[0] ?? "other";

/** 파일 끝에 한 줄 보탠다. 실패해도 던지지 않는다 — 기록이 본래 일을 막으면 안 된다. */
export function appendRecord(file: string, record: Record<string, unknown>): Promise<void> {
  const line = JSON.stringify(record);
  writing = writing
    .then(async () => {
      await ensureStateDir();
      const path = join(stateDir(), file);
      const size = await stat(path).then(
        (s) => s.size,
        () => 0,
      );
      if (size > MAX_BYTES) {
        const lines = (await readFile(path, "utf8")).split("\n");
        await writePrivate(path, lines.slice(lines.length >> 1).join("\n"));
      }
      await appendFile(path, `${line}\n`, { mode: 0o600 });
    })
    .catch(() => {});
  return writing;
}
