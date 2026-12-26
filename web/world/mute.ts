// 거르기에 걸러진 캐릭터를 얼마나 흐리게 할지. 이름표의 투명도는 style.css 의 .tag.muted 가 같은 구분으로 정한다.
import type { AgentStatus } from "../../shared/types.ts";

export interface MuteLook {
  /** 몸을 어둡게 하는 정도(0~1). */
  dim: number;
  ring: number;
  pillar: number;
  /** 이름표가 자리를 잡는 차례 — 걸러지지 않은 것(actor.ts 의 RANK, 최대 5)보다 늘 뒤다. */
  rank: number;
}

const MUTED: MuteLook = { dim: 0.95, ring: 0.15, pillar: 0.04, rank: 8 };
/** 확인 필요는 거르는 동안에도 사용자를 부르는 중이다 — 덜 흐리게 두어 놓치지 않게 한다. */
const MUTED_BLOCKED: MuteLook = { dim: 0.5, ring: 0.5, pillar: 0.18, rank: 6 };

export const muteLook = (status: AgentStatus): MuteLook => (status === "blocked" ? MUTED_BLOCKED : MUTED);
