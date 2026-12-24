// Garde l'appli des cours disponible hors ligne. Changer VERSION à chaque mise à jour.
// Le nom commence par "cours-" : l'appli de recettes est sur la même adresse et a ses propres caches, à ne pas effacer.
const VERSION = "cours-v1";
const FILES = ["./", "index.html", "style.css", "app.js", "manifest.webmanifest", "icons/icon-192.png", "icons/icon-512.png", "../config.js", "vendor/pdf.js", "vendor/pdf.worker.js",
  "../vendor/anthropic.js", "../vendor/mammoth.browser.min.js", "../vendor/jspdf.umd.min.js", "../vendor/supabase.js"];
const remplir = () => caches.open(VERSION).then(c => c.addAll(FILES));
self.addEventListener("install", e => { e.waitUntil(remplir()); self.skipWaiting(); });
self.addEventListener("activate", e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith("cours-") && k !== VERSION).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
// Une mise à jour de l'appli de recettes efface tous les autres caches : la page demande au démarrage de le remplir si besoin.
self.addEventListener("message", e => { if (e.data === "cache") e.waitUntil(caches.open(VERSION).then(c => c.match("../vendor/supabase.js")).then(r => r || remplir()).catch(() => {})); });
self.addEventListener("fetch", e => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== location.origin) return;
  e.respondWith(fetch(e.request, {cache: "no-cache"}).then(r => { if (r.ok) { const c = r.clone(); e.waitUntil(caches.open(VERSION).then(k => k.put(e.request, c))); } return r; })
    .catch(() => caches.open(VERSION).then(k => k.match(e.request, {ignoreSearch: true})).then(r => r || Response.error())));
});
