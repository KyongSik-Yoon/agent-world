// 알림의 답장이 쓸 접속 열쇠를 서비스 워커(web/app/sw.js)가 읽는 곳에 둔다. 알림을 켠 브라우저에만 두고, 끄면 지운다.
// localStorage 처럼 이 출처(주소와 포트)에만 열린다.
export function keepReplyKey(key: string | null): Promise<void> {
  return new Promise((resolve) => {
    const open = indexedDB.open("agent-world", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("kv");
    // 적지 못하면 답장만 안 된다 — 알림은 그대로 온다.
    open.onerror = () => resolve();
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("kv", "readwrite");
      if (key) tx.objectStore("kv").put(key, "key");
      else tx.objectStore("kv").delete("key");
      tx.oncomplete = tx.onerror = tx.onabort = () => resolve();
      db.close();
    };
  });
}
