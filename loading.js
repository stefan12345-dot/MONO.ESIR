(() => {
  const bar = document.getElementById("mono-loading-bar");
  if (!bar) return;

  let progress = 0;
  let progressTimer = null;
  let finishTimer = null;

  function showLoading() {
    clearInterval(progressTimer);
    clearTimeout(finishTimer);
    progress = 8;
    bar.classList.remove("complete");
    bar.style.width = progress + "%";
    bar.classList.add("active");

    progressTimer = setInterval(() => {
      if (progress < 90) {
        progress += Math.max(1, (90 - progress) * 0.12);
        bar.style.width = progress + "%";
      }
    }, 180);
  }

  function hideLoading() {
    clearInterval(progressTimer);
    progress = 100;
    bar.style.width = "100%";
    finishTimer = setTimeout(() => {
      bar.classList.add("complete");
      setTimeout(() => {
        bar.classList.remove("active", "complete");
        bar.style.width = "0";
      }, 400);
    }, 120);
  }

  window.monoShowLoading = showLoading;
  window.monoHideLoading = hideLoading;

  if (document.readyState === "complete") {
    bar.classList.remove("active");
  } else {
    showLoading();
    window.addEventListener("load", hideLoading, { once: true });
  }

  document.addEventListener("click", event => {
    const link = event.target.closest("a[href]");
    if (!link || event.defaultPrevented || event.button !== 0 ||
        event.metaKey || event.ctrlKey || event.shiftKey || event.altKey ||
        link.target === "_blank" || link.hasAttribute("download")) return;
    const url = new URL(link.href, window.location.href);
    if (url.origin !== window.location.origin ||
        (url.pathname === window.location.pathname && url.search === window.location.search)) return;
    showLoading();
  }, true);

  const originalFetch = window.fetch.bind(window);
  window.fetch = async (...args) => {
    const requestUrl = typeof args[0] === "string" ? args[0] : (args[0] && args[0].url) || "";
    const method = ((args[1] && args[1].method) || (args[0] && args[0].method) || "GET").toUpperCase();
    const isAuthRequest = method === "POST" &&
      requestUrl.includes("/api/auth/") &&
      (requestUrl.includes("/login") || requestUrl.includes("/register"));
    if (isAuthRequest) showLoading();
    try {
      return await originalFetch(...args);
    } finally {
      if (isAuthRequest) hideLoading();
    }
  };
})();
