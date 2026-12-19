// Shows squad reminders sent by the site, even when the site is closed.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'IISc Main Cricket Ground', {
    body: d.body || 'You have a reminder about your match.',
    icon: '/img/icon-192.png',
    badge: '/img/icon-192.png',
    tag: d.tag || undefined,
    data: { url: d.url || '/dashboard#mine' },
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || '/dashboard#mine', self.location.origin).href;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) { if (w.url === url && 'focus' in w) return w.focus(); }
    return self.clients.openWindow(url);
  })());
});
