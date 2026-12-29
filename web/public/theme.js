// Runs before first paint so a saved light or dark choice never flashes.
try {
  var t = localStorage.getItem('meterly-theme');
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
} catch (e) {}
