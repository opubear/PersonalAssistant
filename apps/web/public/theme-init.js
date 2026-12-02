// Set a saved override before the app stylesheet paints. System mode uses CSS media queries.
try {
  const mode = localStorage.getItem('qiyi.theme');
  if (mode === 'light' || mode === 'dark') document.documentElement.dataset.theme = mode;
} catch {
  /* Storage can be disabled; following the system still works. */
}
