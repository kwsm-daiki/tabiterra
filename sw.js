// Tabiterra の Service Worker（オフラインで動かすため）。Nudge の sw.js と同じ作り
// 中身を変えたら VERSION を上げる（index.html の ?v= と app.js の VERSION も合わせる）
// 同じオリジン（<ユーザー名>.github.io）にほかのアプリもあるので、触るキャッシュは "tabiterra-" で始まるものだけ
const VERSION = "v1";
const PREFIX = "tabiterra-";
const CACHE = PREFIX + VERSION;
const FILES = [
  "./",
  "./index.html",
  "./style.css?v=1",
  "./logic.js?v=1",
  "./app.js?v=1",
  "./map.svg?v=1",
  "./manifest.webmanifest",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/icon-maskable-512.png",
  "./icons/apple-touch-icon.png",
  "./icons/favicon.png"
];
const SCOPE = new URL("./", self.location).pathname;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(FILES.map((url) => new Request(url, { cache: "reload" }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith(PREFIX) && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// ネットから取れたものを保存し直す（ほかのアプリにキャッシュを消されても、次に開いたとき戻る）
function keep(event, req, res) {
  if (res && res.ok && !res.redirected) {
    const copy = res.clone();
    const put = caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
    try { event.waitUntil(put); } catch (e) { /* 返事を返したあと（3秒で保存した版を返したとき）は waitUntil できない。保存はそのまま続ける */ }
  }
  return res;
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  // GitHub の API（本番は api.github.com、試験は /api/）には触らない
  if (url.origin !== self.location.origin) return;
  if (!url.pathname.startsWith(SCOPE)) return;

  // ページを開く: まずネット。3秒で返事がない・失敗したら保存してある版
  if (req.mode === "navigate") {
    event.respondWith(new Promise((resolve) => {
      let done = false;
      const fromCache = () => caches.match("./index.html", { ignoreSearch: true });
      const finish = (res) => { if (!done && res) { done = true; resolve(res); } };
      const net = fetch(req.url, { cache: "no-cache" }).then((res) => keep(event, "./index.html", res));
      const timer = setTimeout(() => { fromCache().then(finish); }, 3000);
      // 転送された返事はそのまま返すと開けないので、行き先へ転送し直す
      net.then((res) => { clearTimeout(timer); finish(res.redirected ? Response.redirect(res.url, 302) : res); })
        .catch(() => { clearTimeout(timer); fromCache().then((c) => finish(c || Response.error())); });
    }));
    return;
  }

  // ほかのファイル: 保存してある版を先に。なければネットから取って保存
  event.respondWith(
    caches.match(req).then((hit) => hit || fetch(req).then((res) => keep(event, req, res)))
  );
});
