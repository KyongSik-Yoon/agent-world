// 휴대폰에서 화면을 다 덮는 창(플랜·변경 읽기·마을·터미널 전체 화면)이 떠 있는 동안의 스냅샷 흐름.
// 덮인 동안에는 보이는 것만 맞추고(light), 뒤에 가려진 화면은 최신 스냅샷 하나만 들고 있다가 걷힐 때 한 번 반영한다(full).

export class CoverGate<T> {
  private covered = false;
  private waiting: { value: T } | undefined;

  constructor(
    /** 전부 반영한다(장면·목록·상태 창까지). */
    private readonly full: (value: T) => void,
    /** 덮인 동안에도 필요한 것만 반영한다(열린 창, 연결 표시, 기다리는 일). */
    private readonly light: (value: T) => void,
  ) {}

  push(value: T): void {
    if (!this.covered) {
      this.waiting = undefined;
      this.full(value);
      return;
    }
    this.waiting = { value };
    this.light(value);
  }

  setCovered(covered: boolean): void {
    this.covered = covered;
    if (!covered) this.flush();
  }

  /** 밀린 것이 있으면 지금 반영한다. 덮인 채로도 부를 수 있다 — 가려진 화면에서 무언가를 고르기 직전처럼. */
  flush(): void {
    const { waiting } = this;
    if (!waiting) return;
    // 반영하는 중에 다시 불려도 두 번 하지 않는다.
    this.waiting = undefined;
    this.full(waiting.value);
  }
}
