// recover.html's only script. Deliberately imports nothing, so it works when
// the app itself doesn't. It never touches IndexedDB or localStorage, where
// the data, settings and keys are. A file just shared to the app but not yet
// opened ('pending-share') is kept too.
document.getElementById('go').addEventListener('click', async () => {
  const out = document.getElementById('out');
  try {
    out.textContent = 'Checking that the site can be reached…';
    const res = await fetch('./index.html?recover=' + Date.now(), { cache: 'no-store' });
    if (!res.ok) throw new Error('the site answered HTTP ' + res.status);
    if (navigator.serviceWorker) {
      const base = new URL('./', location.href).href;
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.filter((r) => r.scope === base).map((r) => r.unregister()));
    }
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => /^dashboard-v\d+$/.test(k)).map((k) => caches.delete(k)));
    out.textContent = 'Done. Loading the dashboard…';
    location.replace('./');
  } catch (err) {
    out.textContent = 'Nothing was changed, or only part of it: ' + (err && err.message ? err.message : err) + '. Check the connection and try again.';
  }
});
