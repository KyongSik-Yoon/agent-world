// 조용한 시나리오(3D 가 멈춘 화면)의 지표. 장면이 한 장도 나가지 않아 "장당"으로 나눌 것이 없으므로 초당으로 센다.
// 순수 계산만 둔다 — 재는 일은 run.ts 가 한다.

/** 조용한 시나리오를 재는 시간(초). 15초마다 도는 시간 문구 갱신(web/hud.ts 의 refreshAges)이 늘 한 번쯤 들어온다. */
export const QUIET_SECONDS = 15;
/** 쓰레기를 치운 뒤 재기 전에 가라앉히는 시간(ms). */
export const SETTLE_MS = 500;

export interface QuietSample {
  /** 메인 스레드가 일한 시간(ms/초). GC 는 뺀다. */
  main: number;
  /** 메인 스레드의 GC 시간(ms/초). */
  gc: number;
  /** 재는 동안 JS 힙이 는 양(MB). */
  heapMb: number;
  /** 스타일 계산 횟수/초. */
  styles: number;
  /** 스타일을 다시 계산한 요소 수/초. */
  styleEls: number;
  /** 타이머(setTimeout·setInterval)가 불린 횟수/초. */
  timers: number;
}

/** 횟수 상한(/초). 시간과 달리 PC 의 부하에 흔들리지 않아 실패로 친다. */
export interface QuietLimits {
  styles: number;
  timers: number;
}

export interface TraceEvent {
  name: string;
  ph: string;
  ts: number;
  dur?: number;
  pid: number;
  tid: number;
  args?: any;
}

/** 서로 품거나 겹치는 구간을 한 번씩만 센 길이. */
export function unionLength(spans: ReadonlyArray<readonly [number, number]>): number {
  let total = 0;
  let end = -Infinity;
  for (const [from, to] of [...spans].sort((a, b) => a[0] - b[0])) {
    if (to <= end) continue;
    total += to - Math.max(from, end);
    end = to;
  }
  return total;
}

/** V8 GC 와 Oilpan(DOM 쪽 힙) GC 의 추적 이벤트. 이름이 서로를 품으므로 길이는 unionLength 로 센다. */
export const isGc = (name: string): boolean => name === "MinorGC" || name === "MajorGC" || name.startsWith("V8.GC") || name.startsWith("BlinkGC.");

/** 추적과 Performance.getMetrics 의 차이에서 초당 지표를 뽑는다. mains 는 렌더러 메인 스레드들("pid:tid"). */
export function quietSample(events: readonly TraceEvent[], mains: ReadonlySet<string>, seconds: number, taskMs: number, heapBytes: number): QuietSample {
  const gcSpans = new Map<string, Array<[number, number]>>();
  let styles = 0;
  let styleEls = 0;
  let timers = 0;
  for (const e of events) {
    const thread = `${e.pid}:${e.tid}`;
    if (e.ph !== "X" || !mains.has(thread)) continue;
    if (e.name === "UpdateLayoutTree") {
      // 다시 계산할 것이 없던 확인(요소 0)은 세지 않는다.
      const n = Number(e.args?.elementCount) || 0;
      if (n > 0) styles++;
      styleEls += n;
    } else if (e.name === "TimerFire") timers++;
    else if (isGc(e.name)) (gcSpans.get(thread) ?? gcSpans.set(thread, []).get(thread)!).push([e.ts, e.ts + (e.dur ?? 0)]);
  }
  let gcMs = 0;
  for (const spans of gcSpans.values()) gcMs += unionLength(spans) / 1000;
  return {
    main: Math.max(0, taskMs - gcMs) / seconds,
    gc: gcMs / seconds,
    heapMb: heapBytes / 1024 / 1024,
    styles: styles / seconds,
    styleEls: styleEls / seconds,
    timers: timers / seconds,
  };
}

/** 횟수 상한을 넘은 것. 없으면 빈 배열. */
export function quietProblems(x: QuietSample, limits: QuietLimits): string[] {
  const out: string[] = [];
  if (x.styles > limits.styles) out.push(`스타일 계산 ${x.styles.toFixed(1)}회/s 가 상한 ${limits.styles}회/s 를 넘었다 — 가려진 화면을 고치고 있다`);
  if (x.timers > limits.timers) out.push(`타이머 ${x.timers.toFixed(1)}회/s 가 상한 ${limits.timers}회/s 를 넘었다 — 쉬어야 할 타이머가 돌고 있다`);
  return out;
}

/** 초당 이만큼(ms)과 이 비율을 다 넘게 늘어야 무겁다고 본다. */
const HEAVIER_MS = 3;
const HEAVIER_RATIO = 1.3;

const median = (xs: readonly number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[s.length >> 1]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
};

/**
 * 기준보다 무거운가(GC 를 뺀 main ms/s, 회차 순서대로). 가운데 값이 +3ms/s 와 +30% 를 다 넘고, 과반 회차에서 같은 쪽이어야 한다 —
 * 몇 ms 뿐인 값은 비율만으로는 늘 흔들린다. 기준이 0 이면 비율이 없으므로 +3ms/s 만 본다.
 */
export function quietHeavier(base: readonly number[], mine: readonly number[]): string | null {
  const rounds = Math.min(base.length, mine.length);
  if (rounds === 0) return null;
  const a = median(base);
  const b = median(mine);
  if (b - a <= HEAVIER_MS || b <= a * HEAVIER_RATIO) return null;
  let worse = 0;
  for (let i = 0; i < rounds; i++) if (mine[i]! > base[i]!) worse++;
  if (worse <= rounds / 2) return null;
  return `main +${(b - a).toFixed(1)}ms/s${a > 0 ? `(+${(((b - a) / a) * 100).toFixed(0)}%)` : ""}, ${rounds}회 중 ${worse}회 같은 쪽`;
}
