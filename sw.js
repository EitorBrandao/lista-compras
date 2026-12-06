// Service worker: guarda o app no celular pra abrir sem internet.
// Os DADOS não passam por aqui — ficam no localStorage e na fila de
// sincronização do app.js. Ao publicar mudança no app, suba a VERSAO.
const VERSAO = "lc-v11";

const APP = [
  "./",
  "./index.html",
  "./app.js",
  "./config.js",
  "./manifest.webmanifest",
  "./icons/icon.svg",
  "./icons/icon-192.png",
  "./icons/icon-512.png"
];

const CDN = [
  "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm",
  "https://fonts.googleapis.com/css2?family=Archivo+Black&family=Space+Mono:wght@400;700&display=swap"
];

self.addEventListener("install", e => {
  e.waitUntil((async () => {
    const c = await caches.open(VERSAO);
    await c.addAll(APP);
    // CDN em best-effort: se um falhar, o app ainda instala.
    await Promise.all(CDN.map(u => c.add(new Request(u, { mode: "cors" })).catch(() => {})));
    self.skipWaiting();
  })());
});

self.addEventListener("activate", e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== VERSAO) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  // API e realtime do Supabase nunca passam pelo cache.
  if (url.hostname.endsWith("supabase.co")) return;

  // Mesmo site: rede primeiro (pega versão nova), cache se estiver offline.
  if (url.origin === location.origin) {
    e.respondWith((async () => {
      try {
        // no-cache: revalida com o servidor (o Pages manda max-age=600 e serviria app.js velho).
        const res = await fetch(req, { cache: "no-cache" });
        if (res.ok) (await caches.open(VERSAO)).put(req, res.clone());
        return res;
      } catch {
        return (await caches.match(req, { ignoreSearch: true }))
            || (req.mode === "navigate" ? caches.match("./index.html") : Response.error());
      }
    })());
    return;
  }

  // CDN (supabase-js, fontes): cache primeiro, rede de reserva.
  e.respondWith((async () => {
    const hit = await caches.match(req);
    if (hit) return hit;
    try {
      const res = await fetch(req);
      if (res.ok || res.type === "opaque") (await caches.open(VERSAO)).put(req, res.clone());
      return res;
    } catch {
      return Response.error();
    }
  })());
});
