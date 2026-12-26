// 머리줄의 알림 한 줄. 글 옆에 되살리는 단추를 하나 둘 수 있다.
export interface BannerAction {
  label: string;
  run(): void;
}

export class Banner {
  private readonly text = document.createElement("span");
  private readonly btn = document.createElement("button");
  private action: BannerAction | undefined;

  constructor(private readonly el: HTMLElement) {
    this.btn.type = "button";
    this.btn.addEventListener("click", () => this.action?.run());
    el.replaceChildren(this.text, this.btn);
    this.say("");
  }

  /** 빈 글이면 숨긴다. 끊긴 동안 2초마다 같은 말로 불리므로 바뀐 것만 쓴다(단추의 초점도 그대로 남는다). */
  say(text: string, bad = false, action?: BannerAction): void {
    this.action = action;
    if (this.text.textContent !== text) this.text.textContent = text;
    const label = action?.label ?? "";
    if (this.btn.textContent !== label) this.btn.textContent = label;
    this.btn.hidden = !action;
    this.el.hidden = text === "";
    this.el.classList.toggle("bad", bad);
  }
}
