/* Family Office service worker.
   Stores only the public sign-in page, the manifest and the icons, so the app opens quickly and can show
   a clear "you're offline" message. It never stores the encrypted dashboard or user list (data/), the
   GitHub API, the Google Sheet connector or anything else that carries portfolio information. */
const CACHE = "sbfo-shell-v8";
const SHELL = ["./", "manifest.webmanifest", "icons/icon-192.png", "icons/icon-512.png", "icons/apple-touch-icon.png", "icons/favicon-32.png"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE && k !== "sbfo-push").map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener("fetch", e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== self.location.origin) return;   // GitHub, Google, fonts: straight to the network
  if (url.pathname.includes("/data/")) return;                               // encrypted data: never cached

  if (req.mode === "navigate") {
    // Network first, and always checked with the server ("no-cache"), so a new version shows on the next visit.
    // The cached sign-in page is only used offline.
    e.respondWith(fetch(req.url, { cache: "no-cache", credentials: "include" }).then(res => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put("./", copy)); }
      return res;
    }).catch(() => caches.match("./")));
    return;
  }
  if (/\/icons\/|manifest\.webmanifest$/.test(url.pathname)) {
    e.respondWith(caches.match(req).then(hit => hit || fetch(req)));
  }
});

/* ---------- Phone notifications ----------
   The connector wakes this device with an empty push (standard Web Push, signed with the connector's own key; no
   outside service). This file then asks the connector for the text, using this device's own push address, and shows it:
   kind "reminder" (e.g. "log in to Highrise") carries two buttons, "Remind me after 2 hours" and "Remind me tomorrow instead";
   kind "info" (e.g. "books updated") is a plain note; a Calendar payment's notification carries a "Paid" button. Tapping a notification opens a small card in the app with the
   full text (and, for a reminder, the same two buttons, because iPhones don't show buttons on notifications).
   The only thing stored is the connector's address (cache "sbfo-push"), put there by the app. */
const PUSH_API = /^https:\/\/script\.google(usercontent)?\.com\/macros\/s\/[\w-]+\/exec$/;
const apiOf = u => String(u || "").trim().replace(/^https:\/\/script\.google\.com\/a\/(?:macros\/[^/]+|[^/]+\/macros)\/s\//, "https://script.google.com/macros/s/");
const PUSH_FALLBACK = { kind: "info", title: "SB Family Office", body: "You have a new notification. Open the app to see it." };

function showItem(p) {
  const opts = {
    body: p.body || "",
    icon: "icons/icon-192.png",
    tag: p.tag || p.id || "sbfo",
    renotify: true,
    data: { kind: p.kind || "info", id: p.id || "", ack: p.ack || "", api: apiOf(p.api), title: p.title || "", body: p.body || "", pay: !!p.pay }
  };
  if (p.kind === "reminder") opts.actions = [{ action: "later", title: "Remind me after 2 hours" }, { action: "tomorrow", title: "Remind me tomorrow instead" }];
  else if (p.pay && p.ack) opts.actions = [{ action: "paid", title: "Paid" }];
  return self.registration.showNotification(p.title || "SB Family Office", opts);
}

async function pullItems() {
  const c = await caches.open("sbfo-push"), hit = await c.match("api"), api = hit ? apiOf(await hit.text()) : "";
  const sub = await self.registration.pushManager.getSubscription();
  if (!PUSH_API.test(api) || !sub) return [];
  const res = await fetch(api, { method: "POST", body: JSON.stringify({ action: "pushPull", endpoint: sub.endpoint }) });
  const j = await res.json();
  return Array.isArray(j.items) ? j.items : [];
}

self.addEventListener("push", e => {
  e.waitUntil((async () => {
    let items = [];
    try { items = await pullItems(); } catch (err) {}
    // A push must always show something (phones insist), so if the text couldn't be fetched, a short general note.
    if (!items.length) items = [PUSH_FALLBACK];
    await Promise.all(items.map(showItem));
  })());
});

self.addEventListener("notificationclick", e => {
  const n = e.notification, d = n.data || {};
  n.close();
  // "Paid": recorded as paid today; a short note confirms it (or says why not)
  if (e.action === "paid") {
    if (!PUSH_API.test(d.api)) return;
    e.waitUntil((async () => {
      let p = {};
      try { const sub = await self.registration.pushManager.getSubscription();
        p = await (await fetch(d.api, { method: "POST", body: JSON.stringify({ action: "pushSnooze", id: d.id, ack: d.ack, choice: "paid", endpoint: sub ? sub.endpoint : "" }) })).json(); }
      catch (err) { p = { error: "Couldn't reach the portal. Open the app and mark it paid in Calendar → Payments." }; }
      await self.registration.showNotification(p.error ? "Not marked paid" : "Marked paid ✓", { body: p.error || p.text || "", icon: "icons/icon-192.png", tag: "paid-" + d.id });
    })());
    return;
  }
  if (e.action === "later" || e.action === "tomorrow") {
    if (!PUSH_API.test(d.api)) return;
    e.waitUntil(fetch(d.api, { method: "POST", body: JSON.stringify({ action: "pushSnooze", id: d.id, ack: d.ack, choice: e.action }) }).catch(() => {}));
    return;
  }
  // a tap on the notification itself: the full text in a small card in the app
  const card = { kind: d.kind, id: d.id, ack: d.ack, api: d.api, title: d.title || n.title, body: d.body || n.body, pay: !!d.pay };
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(list => {
    const w = list.find(c => new URL(c.url).pathname.startsWith(new URL(self.registration.scope).pathname));
    if (w) { w.postMessage({ sbfoCard: card }); return w.focus(); }
    return self.clients.openWindow("./?card=" + encodeURIComponent(JSON.stringify(card)));
  }));
});
