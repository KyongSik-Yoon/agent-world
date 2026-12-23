// 알림을 받는 서비스 워커. 화면을 닫아 둔 동안 서버가 보낸 푸시를 알림으로 띄우고, 누르면 그 에이전트로 데려간다.
//
// fetch 를 가로채지 않는다 — 화면을 읽는 길에는 끼어들지 않으므로 여는 속도는 그대로다. 알림을 켠 브라우저에만 깔린다.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

// 답장에 쓸 접속 열쇠. 서비스 워커는 localStorage 를 못 읽어, 알림을 켠 화면이 여기에도 적어 둔다(web/replykey.ts).
function accessKey() {
  return new Promise((resolve) => {
    const open = indexedDB.open("agent-world", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("kv");
    open.onerror = () => resolve("");
    open.onsuccess = () => {
      const db = open.result;
      const got = db.transaction("kv").objectStore("kv").get("key");
      got.onsuccess = () => resolve(typeof got.result === "string" ? got.result : "");
      got.onerror = () => resolve("");
      db.close();
    };
  });
}

// 알림에 글 칸을 띄우는 것은 안드로이드의 크롬 계열이다(짝지은 워치에도 넘어간다). 삼성 인터넷은 글 칸 없이 단추만
// 띄우고 글 없이 알려 오므로 달지 않는다.
const ua = self.navigator.userAgent;
const canReply = /Android/.test(ua) && /Chrome\//.test(ua) && !/SamsungBrowser/.test(ua);
const handheld = /Android|iPhone|iPad/.test(ua);

// 알림의 그림. 서버가 이 파일을 내줄 때 두 주소를 그림 자체로 바꿔 넣는다(server/worker.ts) — 크롬은 그림을 다 받은 뒤에야
// 알림을 띄우므로, 주소로 두면 PC 에 닿지 못하는 휴대폰에서 알림도 답도 90초씩 멈춘다. badge 는 휴대폰 상태 표시줄에 뜨는
// 작은 그림이다. 없으면 브라우저가 종 모양을 쓴다.
const LOOK = { icon: "/icon-192.png", badge: "/badge.png" };

// 답을 다시 보내기까지 기다리는 시간(초). 잠든 휴대폰은 Tailscale 길을 다시 찾는 데 한참 걸려, 워치에서 한 답의 첫 요청이
// PC 에 닿지 못하곤 한다. 브라우저가 알림 처리에 주는 5분 안에 끝나야 한다.
const WAITS = [0, 3, 7, 15, 30];
const TRY_MS = 20_000;

// 서버의 답을 받을 때까지 같은 요청을 몇 번 보낸다. 앞의 것이 들어갔는데 답만 못 받았을 수 있으므로 같은 표(once)를 단다 —
// 서버는 같은 표의 일을 한 번만 하고 같은 답을 준다. 첫 번에 못 받으면 late 를 부르고, 끝내 못 받으면 undefined.
async function deliver(path, body, headers, late) {
  const from = Date.now();
  for (const [i, wait] of WAITS.entries()) {
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait * 1000));
    try {
      const res = await fetch(path, { method: "POST", headers, body: JSON.stringify({ ...body, tries: i + 1, waitedMs: Date.now() - from }), signal: AbortSignal.timeout(TRY_MS) });
      const answer = await res.json();
      // 앞단(tailscale serve)이 낸 오류에는 우리 글이 없다 — 서버가 다시 켜지는 중이다.
      if (res.ok || answer.error) return { status: res.status, ok: res.ok, answer };
    } catch {
      // 닿지 못했거나 답이 끊겼다.
    }
    if (i === 0) await late();
  }
  return undefined;
}

// 알림에서 한 답(다음 지시, 플랜 승인·고칠 점, 질문의 답)을 서버로 보낸다. text 는 결과 알림에 남길 글이다. 결과는 같은 알림을
// 갈아 끼워 알리고, 끝내 닿지 못했으면 같은 표로 다시 보낼 단추를 단다.
async function answerFrom(id, r, path, extra, text, done, title, once = crypto.randomUUID()) {
  const show = (title, body, more = {}) => self.registration.showNotification(title, { body, ...LOOK, tag: id, silent: true, ...more, data: { id, ...more.data } });
  const key = await accessKey();
  if (!key) return show(r.failed, `${r.open}\n${text}`);
  // 기다리는 사이에 서비스 워커가 꺼지면 이 알림이 그대로 남는다 — 늦어지면 여기에도 단추를 달아 둔다.
  const again = { actions: [{ action: "again", title: r.again }], data: { again: [id, r, path, extra, text, done, title, once] } };
  await show(r.sending, text);
  const headers = { "content-type": "application/json", "x-agent-world-key": key, "x-agent-world-lang": r.lang };
  const got = await deliver(path, { paneId: id, ...extra, once }, headers, () => show(r.sending, text, again));
  if (!got) return show(r.unsure, `${r.unreachable}\n${text}`, again);
  const { status, ok, answer } = got;
  // 질문이 더 남았거나(여러 질문의 카드) 답을 알아듣지 못했다 — 같은 알림에서 이어 묻는다. 워치가 다시 알아채게 울린다.
  if (ok && answer.next) return showNext(id, title, answer.next);
  // 질문의 답은 번호로 보냈으니, 무엇을 골랐는지를 적는다.
  if (ok) return show(done, answer.said || text);
  if (status === 401) return show(r.failed, `${r.open}\n${text}`);
  return show(status === 504 || answer.code === "plan_unconfirmed" ? r.unsure : r.failed, `${answer.error}\n${text}`);
}

function showNext(id, title, next) {
  return self.registration.showNotification(title, { body: next.body, ...LOOK, tag: id, renotify: true, actions: actionsOf({ id, ask: next.ask }), data: { id, ask: next.ask } });
}

/** 알림의 단추 하나를 처리한다. 그 단추가 아니면 undefined. */
function answered(e) {
  const { id = "", reply, plan, ask, again, sentAt, lateMs } = e.notification.data || {};
  // 언제 보낸 알림에 답했고 그 알림이 얼마나 늦게 닿았는지. 서버가 기록에만 쓴다(notice-answer.jsonl).
  const notice = { sentAt, lateMs };
  if (e.action === "again" && again) return answerFrom(...again);
  const text = (e.reply || "").trim();
  // 워치는 글 칸을 먼저 보이고 승인 단추를 맨 아래에 둔다. 글 전체가 이 말일 때만 승인이다 — 다른 말이 붙으면 고칠 점이다.
  const saysApprove = e.action === "revise" && /^(승인|approve)[.!。]?$/i.test(text);
  if (plan && (e.action === "approve" || saysApprove)) return answerFrom(id, plan, "/api/plan/approve", { card: plan.card, mtime: plan.mtime, ...notice }, plan.approve, plan.approved);
  const r = e.action === "revise" ? plan : e.action === "reply" ? reply : e.action === "ask" ? ask : undefined;
  if (!r) return undefined;
  // 앞 질문들의 답은 이 알림에만 있다 — 빈 답에는 같은 것을 다시 묻는다.
  if (!text && r === ask) return showNext(id, e.notification.title, { body: `${r.empty}\n${e.notification.body}`, ask });
  if (!text) return self.registration.showNotification(r.failed, { body: r.empty, ...LOOK, tag: id, silent: true, data: { id } });
  if (r === ask) return answerFrom(id, r, "/api/ask", { card: r.card, replies: [...r.answers, text], where: r.where, lang: r.lang, ...notice }, text, r.sent, e.notification.title);
  return plan
    ? answerFrom(id, r, "/api/plan/revise", { card: plan.card, text, ...notice }, text, r.sent)
    : answerFrom(id, r, "/api/reply", { ticket: r.ticket, text, ...notice }, text, r.sent);
}

/** 알림에 달 단추. 크롬은 둘까지 받는다. */
function actionsOf(d) {
  if (!canReply || !d.id) return [];
  if (d.plan) return [{ action: "approve", title: d.plan.approve }, { type: "text", action: "revise", title: d.plan.label, placeholder: d.plan.hint }];
  if (d.ask) return [{ type: "text", action: "ask", title: d.ask.label, placeholder: d.ask.hint }];
  return d.reply ? [{ type: "text", action: "reply", title: d.reply.label, placeholder: d.reply.hint }] : [];
}

self.addEventListener("push", (e) => {
  const got = Date.now();
  let d = {};
  try {
    d = e.data.json();
  } catch {
    // 글 없이 온 푸시도 알림은 띄운다 — 받고도 띄우지 않으면 브라우저가 구독을 거둔다.
  }
  const id = typeof d.id === "string" ? d.id : "";
  e.waitUntil(
    (async () => {
      // 지금 이 화면을 보고 있으면 화면의 토스트로 충분하다. 받은 푸시를 띄우지 않아도 되는 것은 Chrome 계열이
      // "창이 앞에 떠 있을 때"만 봐주는 예외라서, 그 푸시 서버(FCM)로 온 것일 때만 건너뛴다.
      const sub = await self.registration.pushManager.getSubscription();
      if (sub && new URL(sub.endpoint).host === "fcm.googleapis.com") {
        const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
        if (windows.some((w) => w.focused && w.visibilityState === "visible")) return;
      }
      await self.registration.showNotification(d.title || "Agent World", {
        ...LOOK,
        // 긴 응답은 펼쳐 읽을 수 있는 휴대폰(과 워치)에만 다 띄운다.
        body: (handheld ? d.body : d.brief || d.body) || "",
        // 푸시가 늦게 닿아도 알림에는 서버가 보낸 때가 적힌다 — 지난 알림에 답하지 않게.
        timestamp: d.at || got,
        // 같은 에이전트의 알림은 한 장으로 갈아 끼우되, 바뀔 때마다 다시 울린다.
        ...(id ? { tag: id, renotify: true } : {}),
        actions: actionsOf(d),
        data: { id, reply: d.reply, plan: d.plan, ask: d.ask, sentAt: d.at, lateMs: d.at && got - d.at },
      });
    })(),
  );
});

self.addEventListener("notificationclick", (e) => {
  const id = (e.notification.data && e.notification.data.id) || "";
  const answer = answered(e);
  if (answer) {
    e.waitUntil(answer);
    return;
  }
  e.notification.close();
  e.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const open = windows[0];
      if (open) {
        open.postMessage({ select: id });
        return open.focus();
      }
      return self.clients.openWindow(id ? `/#a=${encodeURIComponent(id)}` : "/");
    })(),
  );
});
