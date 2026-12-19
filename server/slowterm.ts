// 터미널 화면이 늦게 뜬 기록(slow-term.jsonl).
//
// "화면을 읽는 중…"이 가끔 오래 남는데, 이 PC 안에서 재면 늘 빠르다. 어디서 늦었는지는 화면과 서버의 시각을 맞춰 봐야 안다:
// 요청이 여기까지 오는 길(reachMs), 서버가 화면을 읽는 시간(replyMs), 답이 돌아가는 길과 그리기(headMs·screenMs·waitedMs).
// 화면은 늦었을 때만 보고한다(web/slowterm.ts). 터미널의 글은 적지 않는다.
import { deviceOf, appendRecord } from "./record.ts";

/** 요청을 받은 때와 첫 화면을 내보낸 때. 보고가 오면 짝을 맞춘다. */
interface Served {
  gotAt: number;
  sentAt?: number;
}
const served = new Map<string, Served>();
/** 보고가 오지 않는 것이 보통이라 오래된 것부터 버린다. */
const KEEP = 64;

/** 화면이 붙인 표(open)로 요청 받은 때를 적어 둔다. 표가 없거나 제 모양이 아니면 undefined. */
export function termAsked(open: string | null, now = Date.now()): Served | undefined {
  if (!open || !/^[a-z0-9]{1,16}$/.test(open)) return undefined;
  const entry: Served = { gotAt: now };
  served.delete(open);
  served.set(open, entry);
  if (served.size > KEEP) served.delete(served.keys().next().value!);
  return entry;
}

export interface SlowTermReport {
  open: string;
  waitedMs: number;
  headMs?: number;
  screenMs?: number;
  drawn: boolean;
  full: boolean;
  errors: number;
  awakeMs: number;
  net: string;
}

const ms = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined);

export function asSlowTermReport(body: unknown): SlowTermReport | null {
  const b = body as Record<string, unknown> | null;
  const waitedMs = ms(b?.waitedMs);
  const awakeMs = ms(b?.awakeMs);
  if (!b || typeof b.open !== "string" || !/^[a-z0-9]{1,16}$/.test(b.open) || waitedMs === undefined || awakeMs === undefined) return null;
  return {
    open: b.open,
    waitedMs,
    headMs: ms(b.headMs),
    screenMs: ms(b.screenMs),
    drawn: b.drawn === true,
    full: b.full === true,
    errors: ms(b.errors) ?? 0,
    awakeMs,
    net: typeof b.net === "string" ? b.net.slice(0, 16) : "",
  };
}

/**
 * 보고에 서버가 본 시각을 붙인다. reachMs 는 누른 뒤 요청이 여기 닿기까지다 — 두 기기의 시계를 견주지 않고
 * (기다린 시간 − 요청을 받은 뒤로 흐른 시간)으로 구하므로, 보고가 오는 데 걸린 만큼 작게 나온다. 요청이 닿은 적이 없으면 null.
 */
export function slowTermRecord(report: SlowTermReport, userAgent: string, version: string, now = Date.now()): Record<string, unknown> {
  const { open, ...rest } = report;
  const entry = served.get(open);
  served.delete(open);
  return {
    at: new Date(now).toISOString(),
    ...rest,
    reachMs: entry ? Math.max(0, report.waitedMs - (now - entry.gotAt)) : null,
    replyMs: entry?.sentAt === undefined ? null : entry.sentAt - entry.gotAt,
    device: deviceOf(userAgent),
    version,
  };
}

export const recordSlowTerm = (report: SlowTermReport, userAgent: string, version: string): Promise<void> =>
  appendRecord("slow-term.jsonl", slowTermRecord(report, userAgent, version));
