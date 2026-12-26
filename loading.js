(() => {
  const MIN_LOADING_TIME = 1200;
  let prikazanoOd = 0;
  let sakrivanjeTimer = null;

  const overlay = document.createElement("div");
  overlay.id = "mono-loading-overlay";
  overlay.hidden = true;
  overlay.setAttribute("role", "status");
  overlay.setAttribute("aria-label", "Učitavanje");
  overlay.innerHTML = '<div class="loader" aria-hidden="true"></div>';
  document.addEventListener("DOMContentLoaded", () => {
    document.body.appendChild(overlay);
    prikaziLoader();
    sakrijLoader();
  }, { once: true });

  function prikaziLoader() {
    if (!overlay.isConnected) return;
    clearTimeout(sakrivanjeTimer);
    prikazanoOd = Date.now();
    overlay.hidden = false;
  }

  function sakrijLoader() {
    if (!overlay.isConnected) return;
    const preostalo = Math.max(0, MIN_LOADING_TIME - (Date.now() - prikazanoOd));
    clearTimeout(sakrivanjeTimer);
    sakrivanjeTimer = setTimeout(() => { overlay.hidden = true; }, preostalo);
  }

  window.monoShowLoading = prikaziLoader;
  window.monoHideLoading = sakrijLoader;

  document.addEventListener("click", event => {
    const link = event.target.closest("a[href]");
    if (!link || event.defaultPrevented || event.button !== 0 ||
        event.metaKey || event.ctrlKey || event.shiftKey || event.altKey ||
        link.target === "_blank" || link.hasAttribute("download")) return;
    const url = new URL(link.href, location.href);
    if (url.origin !== location.origin || url.href === location.href) return;
    prikaziLoader();
  }, true);

  // Login i registracija koriste fetch; loader se prikazuje dok zahtev traje.
  const originalFetch = window.fetch.bind(window);
  window.fetch = async (...args) => {
    const requestUrl = typeof args[0] === "string" ? args[0] : args[0]?.url || "";
    const options = args[1] || {};
    const method = (options.method || args[0]?.method || "GET").toUpperCase();
    const authRequest = method === "POST" &&
      /\/api\/auth\/(login|register)(?:\?|$)/.test(requestUrl);
    if (authRequest) prikaziLoader();
    try {
      return await originalFetch(...args);
    } finally {
      if (authRequest) sakrijLoader();
    }
  };
})();