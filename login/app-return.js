(() => {
  const bridge = document.querySelector('[data-deep-link]');
  if (!bridge) return;
  const deepLink = bridge.dataset.deepLink;
  const intentLink = bridge.dataset.intentLink;
  const open = href => {
    if (!href) return;
    window.location.href = href;
  };
  window.setTimeout(() => open(deepLink), 80);
  window.setTimeout(() => open(intentLink), 1400);
})();
