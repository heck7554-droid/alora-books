/* Alora Books service worker: offline shell + notifications. */
'use strict';

const CACHE = 'alora-v1'; // bump on every deploy
const SHELL = ['./', './index.html', './app.js', './tax.js', './config.js', './manifest.webmanifest'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (key !== CACHE) await caches.delete(key);
    await self.clients.claim();
  })());
});

// network-first so deploys show up; cache fallback offline
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== location.origin) return;
  event.respondWith((async () => {
    try {
      const fresh = await fetch(event.request);
      const cache = await caches.open(CACHE);
      cache.put(event.request, fresh.clone());
      return fresh;
    } catch {
      return (await caches.match(event.request)) ?? Response.error();
    }
  })());
});

// Web Push (deadline reminders — server wiring is a follow-up; the
// handler is ready so subscriptions taken now keep working)
self.addEventListener('push', (event) => {
  const payload = event.data?.json() ?? { title: 'Alora Aesthetics', body: '' };
  event.waitUntil(self.registration.showNotification(payload.title, {
    body: payload.body,
    data: payload.data ?? {},
    icon: './icons/icon-192.png',
    badge: './icons/icon-192.png',
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const clientList = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (clientList.length) return clientList[0].focus();
    return self.clients.openWindow('./');
  })());
});
