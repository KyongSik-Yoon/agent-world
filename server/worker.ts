// 알림을 받는 서비스 워커(web/app/sw.js)를 내줄 모양으로 만든다.
import { join } from "node:path";

/**
 * 서비스 워커에 적힌 그림 주소를 그림 자체(data:)로 바꾼다. 크롬은 알림의 그림을 다 받은 뒤에야 알림을 띄우고, 받지 못하면
 * 90초를 기다린다. 주소로 두면 잠든 휴대폰이 PC 에 닿지 못하는 동안 알림도, 알림에서 한 답도 그만큼 멈춘다.
 */
export async function workerSource(dir: string): Promise<string> {
  let source = await Bun.file(join(dir, "sw.js")).text();
  for (const name of new Set([...source.matchAll(/"\/([\w-]+\.png)"/g)].map((m) => m[1]!))) {
    const picture = Buffer.from(await Bun.file(join(dir, name)).arrayBuffer()).toString("base64");
    source = source.replaceAll(`"/${name}"`, `"data:image/png;base64,${picture}"`);
  }
  return source;
}
