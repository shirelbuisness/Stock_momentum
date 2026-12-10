// Academic OS service worker: shows the daily reminder and the Sunday summary, and opens the app when it is tapped.
// No offline caching (yet): every page load still goes to the network.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (e) => {
  let d = { title: 'Academic OS', body: '', url: '/#/overview', tag: 'academic-os-daily' };
  try { if (e.data) d = { ...d, ...e.data.json() }; } catch { /* keep the default */ }
  e.waitUntil(self.registration.showNotification(d.title, {
    body: d.body, icon: '/icon-192.png', badge: '/icon-192.png', tag: String(d.tag).slice(0, 64), data: { url: d.url },
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  // Only same-origin paths: the payload comes from our server, but never open an outside URL.
  const raw = (e.notification.data && e.notification.data.url) || '/';
  const url = new URL(raw, self.location.origin);
  const target = url.origin === self.location.origin ? url.href : self.location.origin + '/';
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) {
      if (new URL(w.url).origin === self.location.origin) { await w.focus(); return w.navigate(target); }
    }
    return self.clients.openWindow(target);
  })());
});
