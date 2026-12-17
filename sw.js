/* KCL match alerts service worker.
   Push only: it shows the notification and opens the match. It has NO fetch handler and
   caches nothing, so it can never serve an old copy of the page (the blank-page problem
   came from stale caching, and this file cannot cause it). */

self.addEventListener('install', function (event) { self.skipWaiting(); });
self.addEventListener('activate', function (event) { event.waitUntil(self.clients.claim()); });

self.addEventListener('push', function (event) {
  var d = {};
  try { d = event.data ? event.data.json() : {}; }
  catch (e) { d = { title: 'KCL', body: event.data ? event.data.text() : '' }; }
  var opts = {
    body: d.body || '',
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    data: { url: d.url || '/live', mute: d.mute || '' },
  };
  if (d.tag) { opts.tag = d.tag; opts.renotify = true; }
  if (d.mute) opts.actions = [{ action: 'mute', title: 'Stop alerts' }];
  event.waitUntil(self.registration.showNotification(d.title || 'KCL', opts));
});

self.addEventListener('notificationclick', function (event) {
  var data = (event.notification && event.notification.data) || {};
  event.notification.close();
  if (event.action === 'mute' && data.mute) {
    event.waitUntil(
      fetch(data.mute, { method: 'POST', cache: 'no-store' })
        .then(function () {
          return self.registration.showNotification('Alerts stopped', {
            body: 'This phone will not get any more KCL match alerts. You can turn them on again from the app.',
            tag: 'kcl-muted', icon: '/icon-192.png',
          });
        })
        .catch(function () {})
    );
    return;
  }
  var url = data.url || '/live';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
      for (var i = 0; i < list.length; i++) {
        if (list[i].url.indexOf(url) >= 0 && 'focus' in list[i]) return list[i].focus();
      }
      if (self.clients.openWindow) return self.clients.openWindow(url);
    })
  );
});
