// يحفظ صفحات المعقّب على الجهاز لتفتح بدون شبكة. البيانات نفسها لا تمر من هنا.
const C = 'taqeeb-v1', SHELL = ['/', '/tracker', '/style.css', '/common.js', '/icon.png', '/manifest.json'];
addEventListener('install', (e) => { skipWaiting(); e.waitUntil(caches.open(C).then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' }))))); });
addEventListener('activate', (e) => e.waitUntil(clients.claim()));
addEventListener('fetch', (e) => {
  const p = new URL(e.request.url).pathname;
  if (e.request.method !== 'GET' || !SHELL.includes(p)) return;
  e.respondWith((async () => {
    const c = await caches.open(C), old = await c.match(p);
    const net = fetch(e.request).then((r) => { if (r.ok) c.put(p, r.clone()); return r; });
    if (!old) return net;
    net.catch(() => {});
    return Promise.race([net, new Promise((r) => setTimeout(r, 2000, old))]).catch(() => old);
  })());
});
