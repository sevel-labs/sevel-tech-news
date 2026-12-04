// Sevel Tech News · interface du bureau : compteurs, confirmations, suivi des tâches longues.
(() => {
  let dirty = false;

  // Compteurs de caractères liés à un champ (data-count-for = id du champ, data-max = limite).
  document.querySelectorAll('[data-count-for]').forEach((c) => {
    const el = document.getElementById(c.dataset.countFor);
    if (!el) return;
    const max = Number(c.dataset.max);
    const upd = () => {
      c.textContent = `${el.value.length}/${max}`;
      c.classList.toggle('over', el.value.length > max);
    };
    el.addEventListener('input', upd);
    upd();
  });
  document.querySelectorAll('textarea, input[type=text]').forEach((el) => el.addEventListener('input', () => (dirty = true)));
  document.querySelectorAll('form').forEach((f) => f.addEventListener('submit', () => (dirty = false)));

  // Confirmation avant les actions destructrices.
  document.querySelectorAll('form[data-confirm]').forEach((f) =>
    f.addEventListener('submit', (e) => {
      if (!confirm(f.dataset.confirm)) e.preventDefault();
    }),
  );

  // Import d'un export WhatsApp : le fichier est lu dans le navigateur puis collé dans le champ.
  document.querySelectorAll('input[type=file][data-into]').forEach((inp) =>
    inp.addEventListener('change', async () => {
      const f = inp.files && inp.files[0];
      if (f) document.getElementById(inp.dataset.into).value = await f.text();
    }),
  );

  // Message de retour : affiché quelques secondes, puis retiré de l'URL.
  const flash = document.querySelector('.toast[data-flash]');
  if (flash) {
    const url = new URL(location.href);
    url.searchParams.delete('ok');
    url.searchParams.delete('err');
    history.replaceState(null, '', url);
    setTimeout(() => flash.classList.remove('is-on'), 6000);
  }

  // Tâche longue (collecte, brouillon, swap) : toast de progression, rechargement à la fin.
  const box = document.getElementById('job');
  let wasRunning = false;
  async function poll() {
    try {
      const r = await fetch('/status.json', { cache: 'no-store' });
      if (r.status === 401) return location.assign('/login');
      const s = await r.json();
      if (s.running) {
        box.querySelector('span').textContent = `${s.running.label} · ${s.running.seconds} s`;
        box.classList.add('is-on');
        flash && flash.classList.remove('is-on');
      } else {
        box.classList.remove('is-on');
      }
      if (wasRunning && !s.running && !dirty) {
        const u = new URL(location.href);
        if (s.last) u.searchParams.set(s.last.ok ? 'ok' : 'err', `${s.last.label} : ${s.last.message}`);
        return location.replace(u);
      }
      wasRunning = !!s.running;
      document.querySelectorAll('button[data-job]').forEach((b) => (b.disabled = !!s.running));
    } catch {
      /* hors ligne : on réessaie */
    }
    setTimeout(poll, wasRunning ? 2000 : 8000);
  }
  if (box) poll();
})();
