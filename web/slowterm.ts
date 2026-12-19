// 터미널 화면이 늦게 떴을 때만 서버에 알린다 — 요청·답·그리기 가운데 어디서 늦었는지 가리려는 것이다(server/slowterm.ts).
// 타이머를 두지 않는다. 시각만 적어 두었다가 그려졌을 때나 그만둘 때 한 번 견준다.
import { post } from "./api.ts";

/** 이보다 빨리 뜬 것은 알리지 않는다. */
export const SLOW_OPEN_MS = 1000;

let visibleAt = 0;
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) visibleAt = performance.now();
  });
}

export class SlowOpen {
  /** 요청에 붙이는 표. 서버가 요청을 받은 때와 짝을 맞춘다. */
  readonly id = Math.random().toString(36).slice(2, 10) || "0";
  private readonly from = performance.now();
  private headMs: number | undefined;
  private screenMs: number | undefined;
  private errors = 0;

  constructor(private readonly full: boolean) {}

  private since(): number {
    return Math.round(performance.now() - this.from);
  }

  head(): void {
    this.headMs ??= this.since();
  }

  screen(): void {
    this.screenMs ??= this.since();
  }

  error(): void {
    this.errors += 1;
  }

  /** 그려졌거나(drawn) 뜨기 전에 그만두었다. */
  end(drawn: boolean): void {
    const waitedMs = this.since();
    if (waitedMs < SLOW_OPEN_MS) return;
    const net = (navigator as Navigator & { connection?: { type?: string } }).connection?.type ?? "";
    // awakeMs: 화면을 다시 켠(또는 문서를 연) 뒤로 얼마 만에 누른 것인지 — 자다 깬 연결 탓인지 본다.
    const body = { open: this.id, waitedMs, headMs: this.headMs, screenMs: this.screenMs, drawn, full: this.full, errors: this.errors, awakeMs: Math.round(this.from - visibleAt), net };
    void post("/api/term/slow", body, true).catch(() => undefined);
  }
}
