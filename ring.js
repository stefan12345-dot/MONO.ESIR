// Loading ring u istim plavim bojama kao traka (loading.css): prelazi između stranica i zahtevi serveru.
(() => {
  const style = document.createElement("style");
  style.textContent = `#mono-ring{position:fixed;inset:0;width:100%;height:100%;max-width:none;max-height:none;margin:0;padding:0;border:0;display:none;place-items:center;background:rgba(1,36,90,.18);z-index:2147483646}
#mono-ring.on{display:grid}#mono-ring::backdrop{background:transparent}
#mono-ring i{width:56px;height:56px;border-radius:50%;background:conic-gradient(#93c5fd00,#93c5fd,#3b82f6,#1d4ed8);-webkit-mask:radial-gradient(farthest-side,#0000 calc(100% - 6px),#000 calc(100% - 5px));mask:radial-gradient(farthest-side,#0000 calc(100% - 6px),#000 calc(100% - 5px));filter:drop-shadow(0 0 7px rgba(37,99,235,.7));animation:mono-spin .8s linear infinite}
@keyframes mono-spin{to{transform:rotate(1turn)}}
@media print{#mono-ring{display:none!important}}`;
  document.head.appendChild(style);
  const ring = document.createElement("div");
  ring.id = "mono-ring"; ring.popover = "manual"; ring.setAttribute("role", "status"); ring.setAttribute("aria-label", "Učitavanje");
  ring.innerHTML = "<i></i>";
  document.body.appendChild(ring);

  let busy = 0, leaving = false, timer = null, leaveTimer = null, hideTimer = null;
  function update() {
    const want = busy > 0 || leaving;
    if (want) { clearTimeout(hideTimer); hideTimer = null; }
    if (!want) {
      // sačekaj malo: zahtevi idu jedan za drugim, ring ne sme da se gasi i pali između njih
      if (!hideTimer) hideTimer = setTimeout(() => {
        hideTimer = null; clearTimeout(timer); timer = null;
        if (ring.classList.contains("on")) { ring.classList.remove("on"); try { ring.hidePopover(); } catch {} }
      }, 100);
    } else if (!timer && !ring.classList.contains("on")) {
      // kratko kašnjenje da ne treperi kod brzih zahteva
      timer = setTimeout(() => { timer = null; if (busy > 0 || leaving) { ring.classList.add("on"); try { ring.showPopover(); } catch {} } }, 120);
    }
  }
  const start = () => { busy++; update(); };
  const done = () => { busy = Math.max(0, busy - 1); update(); };
  function leave() {
    leaving = true; update();
    clearTimeout(leaveTimer);
    leaveTimer = setTimeout(() => { leaving = false; update(); }, 10000);
  }

  const originalFetch = window.fetch.bind(window);
  window.fetch = async (...args) => {
    // ring samo kad korisnik nešto šalje ili čuva; čitanje i sinhronizacija idu u pozadini
    const url = typeof args[0] === "string" ? args[0] : args[0]?.url || "";
    const method = (args[1]?.method || args[0]?.method || "GET").toUpperCase();
    if (method === "GET" || url.includes("/api/data/")) return originalFetch(...args);
    start();
    try { return await originalFetch(...args); } finally { done(); }
  };
  if (document.readyState === "loading") { start(); document.addEventListener("DOMContentLoaded", done, { once: true }); }
  document.addEventListener("click", e => {
    const a = e.target.closest?.("a[href]");
    if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || a.target === "_blank" || a.hasAttribute("download")) return;
    const url = new URL(a.href, location.href);
    if (url.origin !== location.origin || (url.pathname === location.pathname && url.search === location.search)) return;
    leave();
  });
  window.addEventListener("beforeunload", leave);
  // povratak dugmetom "nazad" iz keša pregledača
  window.addEventListener("pageshow", e => { if (e.persisted) { leaving = false; busy = 0; update(); } });
})();
