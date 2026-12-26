(() => {
  const MIN_LOADING_TIME = 700;
  const overlay = document.getElementById("mono-loading-overlay");
  if (!overlay) return;
  let shownAt = Date.now();
  let hideTimer = null;

  function showLoading() {
    clearTimeout(hideTimer);
    shownAt = Date.now();
    overlay.hidden = false;
  }

  function hideLoading() {
    const wait = Math.max(0, MIN_LOADING_TIME - (Date.now() - shownAt));
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => { overlay.hidden = true; }, wait);
  }

  window.monoShowLoading = showLoading;
  window.monoHideLoading = hideLoading;

  if (document.readyState === "complete") hideLoading();
  else window.addEventListener("load", hideLoading, { once: true });

  document.addEventListener("click", event => {
    const link = event.target.closest("a[href]");
    if (!link || event.defaultPrevented || event.button !== 0 ||
        event.metaKey || event.ctrlKey || event.shiftKey || event.altKey ||
        link.target === "_blank" || link.hasAttribute("download")) return;
    const url = new URL(link.href, window.location.href);
    if (url.origin !== window.location.origin ||
        (url.pathname === window.location.pathname && url.search === window.location.search)) return;
    event.preventDefault();
    showLoading();
    window.setTimeout(() => { window.location.href = url.href; }, 120);
  }, true);

  const originalFetch = window.fetch.bind(window);
  window.fetch = async (...args) => {
    const requestUrl = typeof args[0] === "string" ? args[0] : (args[0] && args[0].url) || "";
    const method = ((args[1] && args[1].method) || (args[0] && args[0].method) || "GET").toUpperCase();
    const isAuthRequest = method === "POST" &&
      requestUrl.includes("/api/auth/") &&
      (requestUrl.includes("/login") || requestUrl.includes("/register"));
    if (isAuthRequest) showLoading();
    try { return await originalFetch(...args); }
    finally { if (isAuthRequest) hideLoading(); }
  };
})();