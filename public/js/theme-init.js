// Runs in <head> before first paint (CSP forbids inline scripts).
try {
  const saved = localStorage.getItem('markbridge-color-scheme');
  if (saved === 'light' || saved === 'dark') {
    document.querySelector('meta[name="color-scheme"]').content = saved;
  }
} catch {}
