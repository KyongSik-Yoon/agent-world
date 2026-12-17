// 마지막 응답에 언급된 파일들을 목록으로 넘겨 보거나 본문 링크 클릭으로 바로 미리 보는 창.
//
// 이미지(png·jpg·gif·webp·svg)는 인증 헤더를 실은 fetch → blob URL 로 그려 키가 주소에 남지 않게 하고,
// 마크다운은 그린 보기와 원문 보기를 오갈 수 있게 하며, HTML 은 XSS 를 막기 위해 소스 코드로만 보여 준다.
import type { ReplyFileEntry, ReplyFileTextResponse } from "../shared/reply-files.ts";
import type { AgentView } from "../shared/types.ts";
import { ApiError, get, headers, parseErrorBody } from "./api.ts";
import { h, icon, prose } from "./dom.ts";
import { fileSize } from "./format.ts";
import { t } from "./i18n.ts";

export class FilePreviewModal {
  private dlg: HTMLDialogElement | undefined;
  private strip: HTMLElement | undefined;
  private stage: HTMLElement | undefined;
  private titleEl: HTMLElement | undefined;
  private subEl: HTMLElement | undefined;
  private navEl: HTMLElement | undefined;
  private prevBtn: HTMLButtonElement | undefined;
  private nextBtn: HTMLButtonElement | undefined;
  private rawBtn: HTMLButtonElement | undefined;
  private copyBtn: HTMLButtonElement | undefined;

  private agentId = "";
  private agentTitle = "";
  private files: ReplyFileEntry[] = [];
  private activePath = "";
  private activeText: string | undefined;
  private activeKind: "image" | "markdown" | "text" | "binary" | undefined;
  private activeLine: number | undefined;
  private activeExt = "";
  private showRaw = false;
  private objectUrl: string | undefined;
  private loadSeq = 0;
  private copyTimer: ReturnType<typeof setTimeout> | undefined;

  onClose: (() => void) | undefined;

  get isOpen(): boolean {
    return this.dlg !== undefined;
  }

  /** 헤더의 `파일 N` 단추: 실존 파일 목록을 받아 첫 번째 파일을 연다. */
  openList(agent: AgentView): void {
    this.openShell(agent, "");
    void this.fetchList(agent.id, true);
  }

  /** 본문의 파일 경로 클릭: 해당 파일을 즉시 열고, 병렬로 전체 목록을 받아 이전/다음 탐색을 붙인다. */
  openFile(agent: AgentView, rawPath: string): void {
    this.openShell(agent, rawPath);
    void this.loadFile(agent.id, rawPath);
    void this.fetchList(agent.id, false);
  }

  close(): void {
    this.dlg?.close();
  }

  private openShell(agent: AgentView, initialPath: string): void {
    this.dlg?.close();
    this.agentId = agent.id;
    this.agentTitle = agent.title;
    this.files = [];
    this.activePath = initialPath;
    this.activeText = undefined;
    this.activeKind = undefined;
    this.activeLine = undefined;
    this.activeExt = "";
    this.showRaw = false;
    this.loadSeq += 1;

    const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const closeBtn = h("button", { class: "btn icon", type: "button", title: t("닫기"), "aria-label": t("닫기") }, icon("close"));
    const prevBtn = h("button", { class: "btn icon", type: "button", title: t("이전 파일 (←)"), "aria-label": t("이전 파일") }, icon("left"));
    const nextBtn = h("button", { class: "btn icon", type: "button", title: t("다음 파일 (→)"), "aria-label": t("다음 파일") }, icon("right"));
    const rawBtn = h("button", { class: "btn", type: "button", "aria-pressed": "false" }, t("원문"));
    const copyBtn = h("button", { class: "btn icon", type: "button", title: t("이 파일 내용을 클립보드에 복사합니다"), "aria-label": t("복사"), "aria-pressed": "false" }, icon("copy"));
    rawBtn.hidden = true;
    copyBtn.hidden = true;

    const navEl = h("div", { class: "fp-nav" }, prevBtn, nextBtn);
    navEl.hidden = true;

    const titleEl = h("b", {}, initialPath ? initialPath.slice(initialPath.lastIndexOf("/") + 1) : t("응답 파일"));
    const subEl = h("span", {}, agent.title);
    const head = h("header", {}, icon("file"), h("div", { class: "names" }, titleEl, subEl), navEl, rawBtn, copyBtn, closeBtn);
    const strip = h("div", { class: "fp-strip" });
    strip.hidden = true;
    const stage = h("div", { class: "fp-stage", tabindex: "-1" }, h("p", { class: "plan-wait" }, t("파일을 읽는 중…")));
    const dlg = h("dialog", { class: "dlg plan-dlg file-dlg", "aria-label": t("응답 파일 미리보기") }, head, strip, stage);

    closeBtn.addEventListener("click", () => dlg.close());
    prevBtn.addEventListener("click", () => this.step(-1));
    nextBtn.addEventListener("click", () => this.step(1));
    rawBtn.addEventListener("click", () => {
      if (this.activeKind !== "markdown" || this.activeText === undefined) return;
      this.showRaw = !this.showRaw;
      rawBtn.setAttribute("aria-pressed", String(this.showRaw));
      this.renderTextBody(this.activeText, "markdown", false);
    });
    copyBtn.addEventListener("click", () => this.copyActive());

    dlg.addEventListener("click", (e) => {
      if (e.target !== dlg) return;
      const box = dlg.getBoundingClientRect();
      if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) dlg.close();
    });
    dlg.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "ArrowLeft" && this.files.length > 1) {
        e.preventDefault();
        this.step(-1);
      } else if (e.key === "ArrowRight" && this.files.length > 1) {
        e.preventDefault();
        this.step(1);
      }
    });
    dlg.addEventListener("close", () => {
      this.revokeObjectUrl();
      clearTimeout(this.copyTimer);
      if (this.dlg === dlg) {
        this.dlg = this.strip = this.stage = this.titleEl = this.subEl = this.navEl = this.prevBtn = this.nextBtn = this.rawBtn = this.copyBtn = undefined;
      }
      dlg.remove();
      if (prevFocus?.isConnected) prevFocus.focus({ preventScroll: true });
      this.onClose?.();
    });

    this.dlg = dlg;
    this.strip = strip;
    this.stage = stage;
    this.titleEl = titleEl;
    this.subEl = subEl;
    this.navEl = navEl;
    this.prevBtn = prevBtn;
    this.nextBtn = nextBtn;
    this.rawBtn = rawBtn;
    this.copyBtn = copyBtn;

    document.body.append(dlg);
    dlg.showModal();
    closeBtn.focus();
  }

  private revokeObjectUrl(): void {
    if (!this.objectUrl) return;
    URL.revokeObjectURL(this.objectUrl);
    this.objectUrl = undefined;
  }

  private async fetchList(agentId: string, openFirst: boolean): Promise<void> {
    try {
      const res = await get<{ files: ReplyFileEntry[] }>(`/api/reply-files?agent=${encodeURIComponent(agentId)}`);
      if (!this.dlg || this.agentId !== agentId) return;
      this.files = res.files ?? [];
      this.renderStrip();
      if (openFirst) {
        if (this.files.length === 0) {
          this.renderMessage(t("미리 볼 수 있는 파일이 없습니다."));
        } else {
          void this.loadFile(agentId, this.files[0]!.path);
        }
      }
    } catch (e) {
      if (!this.dlg || this.agentId !== agentId) return;
      if (openFirst) this.renderMessage(e instanceof ApiError ? e.message : t("파일 목록을 읽지 못했습니다."));
    }
  }

  private renderStrip(): void {
    if (!this.strip || !this.navEl) return;
    if (this.files.length <= 1) {
      this.strip.hidden = true;
      this.navEl.hidden = true;
      return;
    }
    this.strip.hidden = false;
    this.navEl.hidden = false;
    const buttons = this.files.map((f) => {
      const active = f.path === this.activePath;
      const btn = h(
        "button",
        {
          class: active ? "fp-tab on" : "fp-tab",
          type: "button",
          title: `${f.rel} (${fileSize(f.size)})`,
          "aria-pressed": String(active),
        },
        h("span", { class: "fp-tab-name" }, f.name),
        h("span", { class: "fp-tab-size" }, fileSize(f.size)),
      );
      btn.addEventListener("click", () => {
        if (f.path !== this.activePath) void this.loadFile(this.agentId, f.path);
      });
      return btn;
    });
    this.strip.replaceChildren(...buttons);
    this.syncNavState();
  }

  private syncNavState(): void {
    if (!this.prevBtn || !this.nextBtn || this.files.length <= 1) return;
    const idx = this.files.findIndex((f) => f.path === this.activePath);
    this.prevBtn.disabled = idx <= 0;
    this.nextBtn.disabled = idx < 0 || idx >= this.files.length - 1;
    if (this.strip) {
      this.strip.querySelectorAll<HTMLButtonElement>(".fp-tab").forEach((el, i) => {
        const on = this.files[i]?.path === this.activePath;
        el.classList.toggle("on", on);
        el.setAttribute("aria-pressed", String(on));
        if (on) el.scrollIntoView({ block: "nearest", inline: "nearest" });
      });
    }
  }

  private step(delta: -1 | 1): void {
    const idx = this.files.findIndex((f) => f.path === this.activePath);
    const next = this.files[idx + delta];
    if (next) void this.loadFile(this.agentId, next.path);
  }

  private async loadFile(agentId: string, rawPath: string): Promise<void> {
    const seq = ++this.loadSeq;
    const cleanPath = rawPath.split("#")[0]!.replace(/:\d+(?::\d+)?$/, "");
    this.activePath = cleanPath;
    this.activeText = undefined;
    this.activeKind = undefined;
    this.activeLine = undefined;
    this.activeExt = "";
    this.showRaw = false;
    if (this.rawBtn) {
      this.rawBtn.hidden = true;
      this.rawBtn.setAttribute("aria-pressed", "false");
    }
    if (this.copyBtn) this.copyBtn.hidden = true;
    if (this.titleEl) this.titleEl.textContent = cleanPath.slice(cleanPath.lastIndexOf("/") + 1) || cleanPath;
    if (this.subEl) this.subEl.textContent = this.agentTitle;
    this.syncNavState();
    this.revokeObjectUrl();
    if (this.stage) this.stage.replaceChildren(h("p", { class: "plan-wait" }, t("파일을 읽는 중…")));

    let res: Response;
    try {
      res = await fetch(`/api/reply-file?agent=${encodeURIComponent(agentId)}&path=${encodeURIComponent(rawPath)}`, {
        headers: headers(),
      });
    } catch {
      if (seq === this.loadSeq) this.renderMessage(t("서버에 닿지 못했습니다."));
      return;
    }
    if (seq !== this.loadSeq || !this.dlg) return;

    if (!res.ok) {
      const err = await parseErrorBody(res);
      this.renderMessage(err.message);
      return;
    }

    const ct = res.headers.get("content-type") ?? "";
    if (ct.startsWith("image/")) {
      const blob = await res.blob();
      if (seq !== this.loadSeq || !this.dlg) return;
      const url = URL.createObjectURL(blob);
      this.objectUrl = url;
      this.activeKind = "image";
      const entry = this.files.find((f) => f.path === cleanPath);
      if (this.subEl) this.subEl.textContent = `${entry?.rel ?? cleanPath} · ${fileSize(blob.size)}`;
      this.stage?.replaceChildren(h("div", { class: "fp-img-wrap" }, h("img", { class: "fp-img", src: url, alt: this.titleEl?.textContent ?? "" })));
      return;
    }

    const data = (await res.json()) as ReplyFileTextResponse;
    if (seq !== this.loadSeq || !this.dlg) return;
    this.activePath = data.path;
    this.activeKind = data.kind;
    this.activeLine = data.line;
    this.activeExt = data.ext;
    if (this.titleEl) this.titleEl.textContent = data.name;
    if (this.subEl) {
      const loc = data.line ? `${data.rel}:${data.line}` : data.anchor ? `${data.rel}${data.anchor}` : data.rel;
      this.subEl.textContent = `${loc} · ${fileSize(data.size)}`;
    }
    this.syncNavState();

    if (data.kind === "binary") {
      this.renderMessage(t("바이너리 파일은 미리 볼 수 없습니다({size}).", { size: fileSize(data.size) }));
      return;
    }

    this.activeText = data.text ?? "";
    if (this.copyBtn) this.copyBtn.hidden = false;
    if (this.rawBtn) this.rawBtn.hidden = data.kind !== "markdown";
    this.renderTextBody(this.activeText, data.kind, Boolean(data.truncated));
  }

  private renderTextBody(text: string, kind: "markdown" | "text", truncated: boolean): void {
    if (!this.stage) return;
    const notes: HTMLElement[] = [];
    if (this.activeExt === "html" || this.activeExt === "htm") {
      notes.push(h("p", { class: "fp-note" }, t("보안을 위해 HTML 파일은 소스 코드로 표시합니다.")));
    }
    if (truncated) {
      notes.push(h("p", { class: "fp-note" }, t("파일이 커서 앞부분(512KB)만 표시합니다.")));
    }

    if (kind === "markdown" && !this.showRaw) {
      this.stage.replaceChildren(...notes, h("div", { class: "prose fp-md" }, prose(text)));
      return;
    }

    const lines = text.replace(/\r\n?/g, "\n").split("\n");
    const pre = h("pre", { class: "fp-code" });
    let targetRow: HTMLElement | undefined;
    for (let i = 0; i < lines.length; i += 1) {
      const n = i + 1;
      const hi = this.activeLine === n;
      const row = h("div", { class: hi ? "fp-line hi" : "fp-line" }, h("span", { class: "fp-ln" }, String(n)), h("code", {}, lines[i]! || " "));
      if (hi) targetRow = row;
      pre.append(row);
    }
    this.stage.replaceChildren(...notes, pre);
    if (targetRow) targetRow.scrollIntoView({ block: "center" });
  }

  private renderMessage(msg: string): void {
    this.stage?.replaceChildren(h("p", { class: "plan-wait" }, msg));
  }

  private copyActive(): void {
    if (this.activeText === undefined || !this.copyBtn) return;
    const btn = this.copyBtn;
    navigator.clipboard.writeText(this.activeText).then(
      () => {
        btn.replaceChildren(icon("check"));
        btn.setAttribute("aria-pressed", "true");
        clearTimeout(this.copyTimer);
        this.copyTimer = setTimeout(() => {
          btn.replaceChildren(icon("copy"));
          btn.setAttribute("aria-pressed", "false");
        }, 1400);
      },
      () => {},
    );
  }
}
