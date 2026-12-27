// 보낼 말에 붙인 파일·이미지 첨부 관리: 3-pane LRU 보관, Object URL 해제, 업로드 재시도 격리, 확대 모달.
import { isLargeText } from "../../shared/paste.ts";
import type { WorldSnapshot } from "../../shared/types.ts";
import { uploadFile } from "../api.ts";
import { h, icon } from "../dom.ts";
import { fileSize } from "../format.ts";
import { t } from "../i18n.ts";

/** 한 번에 붙일 수 있는 파일 수(서버의 MAX_FILES 와 같다). */
export const MAX_SHOTS = 8;
/** 주민 전환 시 첨부를 보관하는 최대 주민(pane) 수 — 메모리·Object URL 점유를 제한한다. */
export const MAX_SHOT_PANES = 3;
/** 서버가 받는 최대 이미지 크기(server/files.ts MAX_IMAGE_BYTES 와 같다). */
export const MAX_SHOT_BYTES = 10 * 1024 * 1024;
/** 이미지가 아닌 파일의 최대 크기(server/files.ts MAX_FILE_BYTES 와 같다). */
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
/** 서버가 이미지로 치는 형식(server/files.ts sniff 와 같다) — 작은 그림으로 보인다. 그 밖의 파일은 이름과 크기로 보인다. */
export const SHOT_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/** 보낼 말에 붙인 파일 하나. id 는 서버가 맡아 준 뒤에 생기고, 실패하면 file 과 error 를 남겨 재시도한다. */
export interface Shot {
  id?: string;
  url?: string;
  /** 재시도용 원본 파일 참조 — 업로드 성공·삭제·퇴출 시 비워 메모리 점유를 막는다. */
  file?: File;
  name: string;
  error?: string;
  uploading: boolean;
  /** 제거·퇴출된 칩인지 — 지연 도착한 업로드 응답이 이미 버린 칩을 건드리지 않게 한다. */
  dropped?: boolean;
  el: HTMLElement;
  retryBtn: HTMLButtonElement;
}

export interface ShotManagerDeps {
  getDocked(): { paneId: string; agent: boolean } | null;
  focusInput(): void;
  setNote(text: string, tone: "" | "err" | "wait"): void;
  getNote(): { text: string; tone: string };
  syncSendBtn(): void;
  toast(title: string, text: string, color: string): void;
}

/** 붙여넣거나 끌어다 놓은 것에서 파일만 고른다. 폴더는 읽을 수 없어 빼고, 있었다는 것만 알린다. */
export function extractCarriedFiles(data: DataTransfer | null | undefined): { files: File[]; folder: boolean } {
  const files: File[] = [];
  let folder = false;
  for (const item of data?.items ?? []) {
    if (item.kind !== "file") continue;
    if (item.webkitGetAsEntry?.()?.isDirectory) folder = true;
    else {
      const file = item.getAsFile();
      if (file) files.push(file);
    }
  }
  return { files, folder };
}

export class ShotManager {
  /** 보낼 말에 붙인 파일들. id 는 서버가 맡아 준 뒤에 생긴다. url 은 작게 그려 보이는 이미지에만 있다. */
  readonly el = h("div", { class: "shots", hidden: "" });
  shots: Shot[] = [];
  /** 주민(paneId)별 첨부 목록(LRU, 상한 MAX_SHOT_PANES) — 다른 주민을 다녀와도 유지된다. */
  readonly shotsByPane = new Map<string, Shot[]>();
  /** 한 지시 안에서 긴 글 붙여넣기로 만든 파일 번호. 첨부가 모두 비면 초기화한다. */
  private pasteSeq = 0;
  /** 열려 있는 첨부 이미지 확대 모달 — 원본 URL 이 해제되거나 다른 주민으로 옮길 때 함께 닫는다. */
  shotDlg: { dlg: HTMLDialogElement; url: string } | null = null;

  constructor(private readonly deps: ShotManagerDeps) {}

  /** 현재 보고 있는 도크 대상이 바뀔 때 이전 주민의 첨부를 보관하고 새 주민의 첨부를 복원한다. */
  switchDock(prev: { paneId: string; agent: boolean } | null, next: { paneId: string; agent: boolean } | null): void {
    this.shotDlg?.dlg.close();
    if (prev?.agent) this.touchShotPane(prev.paneId, this.shots);
    if (next?.agent) {
      const saved = this.shotsByPane.get(next.paneId);
      if (saved && saved.length > 0) {
        this.touchShotPane(next.paneId, saved);
        this.shots = saved;
      } else {
        this.shots = [];
      }
    } else {
      this.shots = [];
    }
    this.renderShots();
  }

  hasFailed(): boolean {
    return this.shots.some((s) => Boolean(s.error));
  }

  /** 첨부 칩의 Object URL·File 참조와 열려 있는 확대 모달을 안전하게 해제한다. */
  private disposeShots(list: readonly Shot[]): void {
    for (const shot of list) {
      shot.dropped = true;
      shot.file = undefined;
      if (shot.url) {
        if (this.shotDlg?.url === shot.url) this.shotDlg.dlg.close();
        URL.revokeObjectURL(shot.url);
        shot.url = undefined;
      }
    }
  }

  /** paneId 의 첨부 목록을 최근 사용 순(LRU)으로 갱신하고, 상한(3주민)을 넘으면 가장 오래된 주민을 퇴출한다. */
  private touchShotPane(paneId: string, list: Shot[]): void {
    this.shotsByPane.delete(paneId);
    if (list.length === 0) return;
    this.shotsByPane.set(paneId, list);
    while (this.shotsByPane.size > MAX_SHOT_PANES) {
      const oldest = this.shotsByPane.keys().next().value;
      if (oldest === undefined || oldest === paneId) break;
      const evicted = this.shotsByPane.get(oldest);
      this.shotsByPane.delete(oldest);
      if (evicted) this.disposeShots(evicted);
    }
  }

  /** 스냅샷에서 사라진 paneId 의 보관 첨부를 정리하고 Object URL 을 해제한다. */
  prune(snapshot: WorldSnapshot): void {
    if (this.shotsByPane.size === 0) return;
    const docked = this.deps.getDocked();
    for (const [paneId, list] of [...this.shotsByPane.entries()]) {
      const live = snapshot.agents.some((a) => a.paneId === paneId);
      if (live) continue;
      this.shotsByPane.delete(paneId);
      this.disposeShots(list);
      if (docked?.paneId === paneId && docked.agent) {
        this.shots = [];
        this.renderShots();
        this.deps.syncSendBtn();
      }
    }
    if (this.shotsByPane.size === 0) this.pasteSeq = 0;
  }

  /** 첨부 칩 하나의 상태 클래스·오류 말풍선·다시 시도 단추를 최신 상태로 맞춘다. */
  private syncShotEl(shot: Shot): void {
    shot.el.classList.toggle("busy", shot.uploading);
    shot.el.classList.toggle("failed", Boolean(shot.error));
    shot.el.title = shot.error ?? "";
    shot.retryBtn.hidden = !shot.error;
    shot.retryBtn.disabled = shot.uploading || !shot.file;
    shot.retryBtn.title = shot.error ? t("다시 시도 — {reason}", { reason: shot.error }) : t("다시 시도");
  }

  /** 현재 보고 있는 주민의 첨부 목록(this.shots)을 DOM 에 반영한다. */
  renderShots(): void {
    for (const shot of this.shots) this.syncShotEl(shot);
    this.el.replaceChildren(...this.shots.map((s) => s.el));
    this.el.hidden = this.shots.length === 0;
  }

  /** 긴 글을 `.txt` 파일로 만들어 자동 첨부하고 토스트로 알린다. */
  attachLargeText(text: string): boolean {
    if (!this.deps.getDocked()?.agent || !isLargeText(text)) return false;
    const file = new File([text], `pasted-${++this.pasteSeq}.txt`, { type: "text/plain" });
    if (!this.attach([file])) return false;
    this.deps.toast(t("긴 글을 파일로 붙였습니다"), `${file.name} (${fileSize(file.size)})`, "var(--accent)");
    return true;
  }

  /** 파일을 서버에 맡기고 입력창 위에 작게 보여 준다 — 이미지는 그림으로, 그 밖의 파일은 이름과 크기로. 올라가는 동안에도 글은 계속 칠 수 있다. */
  attach(files: File[]): boolean {
    const target = this.deps.getDocked();
    if (!target?.agent) return false;
    const paneId = target.paneId;
    let attached = false;
    for (const file of files) {
      const image = SHOT_TYPES.has(file.type);
      if (file.size === 0) {
        this.deps.setNote(t("빈 파일은 붙일 수 없습니다."), "err");
        continue;
      }
      if (file.size > (image ? MAX_SHOT_BYTES : MAX_FILE_BYTES)) {
        this.deps.setNote(
          image
            ? t("이미지가 너무 큽니다(최대 {n}MB).", { n: MAX_SHOT_BYTES / 1024 / 1024 })
            : t("파일이 너무 큽니다(최대 {n}MB).", { n: MAX_FILE_BYTES / 1024 / 1024 }),
          "err",
        );
        continue;
      }
      if (this.shots.length >= MAX_SHOTS) {
        this.deps.setNote(t("파일은 한 번에 {n}개까지 붙일 수 있습니다.", { n: MAX_SHOTS }), "err");
        break;
      }
      attached = true;
      const url = image ? URL.createObjectURL(file) : undefined;
      const remove = h("button", { class: "shot-del", type: "button", title: image ? t("이미지 빼기") : t("파일 빼기"), "aria-label": image ? t("이미지 빼기") : t("파일 빼기") }, icon("close"));
      const retryBtn = h(
        "button",
        { class: "shot-retry", type: "button", hidden: "", title: t("다시 시도"), "aria-label": t("다시 시도") },
        icon("refresh"),
        h("span", {}, t("다시 시도")),
      );
      let face: HTMLElement;
      if (url) {
        face = h("button", { class: "shot-open", type: "button", title: t("눌러서 크게 보기"), "aria-label": t("붙인 이미지 크게 보기") }, h("img", { src: url, alt: t("붙인 이미지") }));
        face.addEventListener("click", () => {
          if (shot.url) this.openPreview(shot.url);
        });
      } else {
        // 긴 이름은 앞을 줄이고 확장자를 남긴다 — 무슨 파일인지는 끝에서 갈린다.
        const dot = file.name.lastIndexOf(".");
        const ext = dot > 0 && file.name.length - dot <= 9 ? file.name.slice(dot) : "";
        face = h(
          "div",
          { class: "shot-file", title: file.name },
          icon("file"),
          h("span", { class: "shot-name" }, h("span", { class: "shot-stem" }, file.name.slice(0, file.name.length - ext.length)), ext && h("span", { class: "shot-ext" }, ext)),
          h("span", { class: "shot-size" }, fileSize(file.size)),
        );
      }
      const shot: Shot = {
        url,
        file,
        name: file.name,
        uploading: true,
        el: h("div", { class: url ? "shot busy" : "shot file busy" }, face, retryBtn, remove),
        retryBtn,
      };
      remove.addEventListener("click", () => this.dropShot(paneId, shot));
      retryBtn.addEventListener("click", () => this.retryShot(paneId, shot));
      this.shots.push(shot);
      this.touchShotPane(paneId, this.shots);
      this.renderShots();
      // 두 줄을 넘겨 굴러가는 칸이면 방금 붙인 것이 보이게 한다.
      this.el.scrollTop = this.el.scrollHeight;
      this.uploadShot(paneId, shot);
    }
    if (attached) this.deps.focusInput();
    return attached;
  }

  /** 지정 paneId 의 첨부 파일 업로드를 실행하고, 다른 주민으로 옮겨 갔어도 원래 주민의 Shot 만 갱신한다. */
  private uploadShot(paneId: string, shot: Shot): void {
    const file = shot.file;
    if (!file || shot.dropped) return;
    shot.uploading = true;
    shot.error = undefined;
    this.syncShotEl(shot);
    const dockedBefore = this.deps.getDocked();
    if (dockedBefore?.paneId === paneId && dockedBefore.agent) this.deps.syncSendBtn();
    uploadFile(paneId, file, shot.name).then(
      (id) => {
        if (shot.dropped) return;
        shot.id = id;
        shot.uploading = false;
        shot.error = undefined;
        shot.file = undefined;
        this.syncShotEl(shot);
        const docked = this.deps.getDocked();
        if (docked?.paneId === paneId && docked.agent) {
          this.renderShots();
          this.deps.syncSendBtn();
          if (this.deps.getNote().tone === "wait" && !this.shots.some((s) => !s.id)) this.deps.setNote("", "");
        }
      },
      (e: Error) => {
        if (shot.dropped) return;
        const message = e.message || t("파일을 올리지 못했습니다.");
        shot.id = undefined;
        shot.uploading = false;
        shot.error = message;
        this.syncShotEl(shot);
        const docked = this.deps.getDocked();
        if (docked?.paneId === paneId && docked.agent) {
          this.renderShots();
          this.deps.syncSendBtn();
          this.deps.setNote(message, "err");
        }
      },
    );
  }

  /** 실패한 첨부 칩을 보관된 File 로 다시 올린다. */
  private retryShot(paneId: string, shot: Shot): void {
    if (shot.dropped || shot.uploading || !shot.file) return;
    const docked = this.deps.getDocked();
    if (docked?.paneId === paneId && docked.agent && this.deps.getNote().tone === "err") this.deps.setNote("", "");
    this.uploadShot(paneId, shot);
  }

  /** 첨부 칩 하나를 빼고 Object URL·File 참조를 해제한다. */
  private dropShot(paneId: string, shot: Shot): void {
    this.disposeShots([shot]);
    const docked = this.deps.getDocked();
    const list = this.shotsByPane.get(paneId);
    if (list) {
      const next = list.filter((s) => s !== shot);
      if (next.length === 0) this.shotsByPane.delete(paneId);
      else this.shotsByPane.set(paneId, next);
      if (docked?.paneId === paneId && docked.agent) this.shots = next;
    } else if (docked?.paneId === paneId && docked.agent) {
      this.shots = this.shots.filter((s) => s !== shot);
    }
    if (this.shotsByPane.size === 0) this.pasteSeq = 0;
    if (docked?.paneId === paneId && docked.agent) {
      this.renderShots();
      this.deps.syncSendBtn();
      if (!this.shots.some((s) => Boolean(s.error)) && this.deps.getNote().text === t("올리지 못한 파일이 있습니다. 다시 시도하거나 뺀 뒤 보내 주세요.")) {
        this.deps.setNote("", "");
      }
    }
  }

  /** 붙인 이미지 썸네일을 눌러 원본 비율로 크게 본다. */
  openPreview(url: string): void {
    this.shotDlg?.dlg.close();
    const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const close = h("button", { class: "btn icon", type: "button", title: t("닫기"), "aria-label": t("닫기") }, icon("close"));
    const dlg = h(
      "dialog",
      { class: "dlg shot-dlg", "aria-label": t("붙인 이미지 크게 보기") },
      h("header", {}, h("b", {}, t("붙인 이미지")), close),
      h("div", { class: "shot-stage" }, h("img", { src: url, alt: t("붙인 이미지") })),
    );
    close.addEventListener("click", () => dlg.close());
    dlg.addEventListener("click", (e) => {
      if (e.target !== dlg) return;
      const box = dlg.getBoundingClientRect();
      if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) dlg.close();
    });
    dlg.addEventListener("keydown", (e) => e.stopPropagation());
    dlg.addEventListener("close", () => {
      if (this.shotDlg?.dlg === dlg) this.shotDlg = null;
      dlg.remove();
      if (prevFocus?.isConnected) prevFocus.focus({ preventScroll: true });
    });
    this.shotDlg = { dlg, url };
    document.body.append(dlg);
    dlg.showModal();
    close.focus();
  }

  /** 지정 paneId 의 첨부(또는 보낸 몫 only)를 정리하고 Object URL 을 해제한다. */
  clearFor(paneId: string, only?: readonly Shot[]): void {
    const docked = this.deps.getDocked();
    const list = this.shotsByPane.get(paneId);
    if (!list || list.length === 0) {
      if (docked?.paneId === paneId && docked.agent) {
        this.shots = [];
        this.renderShots();
        this.deps.syncSendBtn();
      }
      return;
    }
    if (only) {
      const dropSet = new Set(only);
      const toDrop = list.filter((s) => dropSet.has(s));
      const keep = list.filter((s) => !dropSet.has(s));
      this.disposeShots(toDrop);
      if (keep.length === 0) this.shotsByPane.delete(paneId);
      else this.shotsByPane.set(paneId, keep);
      if (docked?.paneId === paneId && docked.agent) {
        this.shots = keep;
        this.renderShots();
        this.deps.syncSendBtn();
      }
    } else {
      this.disposeShots(list);
      this.shotsByPane.delete(paneId);
      if (docked?.paneId === paneId && docked.agent) {
        this.shots = [];
        this.renderShots();
        this.deps.syncSendBtn();
      }
    }
    if (this.shotsByPane.size === 0) this.pasteSeq = 0;
  }
}
