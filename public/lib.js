// Shared helpers for every page of the site.
const MCG = (() => {
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pad = (n) => String(n).padStart(2, '0');
  const parse = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
  const iso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const addDays = (s, n) => { const d = parse(s); d.setDate(d.getDate() + n); return iso(d); };
  const daysBetween = (a, b) => Math.round((parse(b) - parse(a)) / 86400000);
  const t12 = (t) => {
    if (typeof t !== 'string' || !/^\d\d:\d\d$/.test(t)) return '';
    let [h, m] = t.split(':').map(Number);
    const ap = h >= 12 && h < 24 ? 'PM' : 'AM';
    h = h % 12 || 12;
    return h + (m ? ':' + pad(m) : '') + ' ' + ap;
  };
  const range = (a, b) => `${t12(a)} – ${t12(b)}`;
  const fmtDay = (s, o = { weekday: 'short', day: 'numeric', month: 'short' }) => parse(s).toLocaleDateString('en-IN', o);
  // A moment in time shown in India time, e.g. "Mon, 22 Dec, 9:00 AM"
  const fmtMoment = (ms) => new Date(ms).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
  const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  // The current date and time in India, as "YYYY-MM-DD" and "HH:MM".
  const nowIST = () => { const d = new Date(Date.now() + 330 * 60000).toISOString(); return { date: d.slice(0, 10), hm: d.slice(11, 16) }; };
  // A moment in time as the value of a date-and-time input, in India time.
  const toLocalInput = (ms) => new Date(ms + 330 * 60000).toISOString().slice(0, 16);

  async function api(path, opts = {}) {
    const init = { method: opts.method || 'GET', headers: { 'x-mcg': '1' }, credentials: 'same-origin' };
    if (opts.body !== undefined) { init.headers['content-type'] = 'application/json'; init.body = JSON.stringify(opts.body); }
    let res;
    try { res = await fetch(path, init); } catch { throw Object.assign(new Error('No connection. Check your internet and try again.'), { status: 0 }); }
    let data = {};
    try { data = await res.json(); } catch { /* not JSON */ }
    // Logged in, but name, email and mobile are not confirmed for this login yet: the dashboard asks for them.
    if (res.status === 428 && location.pathname !== '/dashboard') { location.href = '/dashboard'; await new Promise(() => {}); }
    if (!res.ok) throw Object.assign(new Error(data.error || 'Something went wrong. Please try again.'), { status: res.status, data });
    return data;
  }

  // The header menu on the public pages: closes when you tap elsewhere, and shows Dashboard when logged in.
  // Dashboard sections for each role, used by the dashboard tabs and the header menu.
  const TABS = {
    captain: [['book', 'Book a slot'], ['mine', 'My bookings'], ['players', 'Players'], ['account', 'Account']],
    admin: [['bookings', 'Bookings'], ['history', 'Booking history'], ['squads', 'Squads'], ['players', 'Players'], ['formerp', 'Former players'], ['slots', 'Slots'], ['window', 'Booking cycle'], ['captains', 'Captains'], ['formerc', 'Former captains'], ['bans', 'Bans'], ['activity', 'Activity log'], ['visitors', 'Visitors'], ['account', 'Account']],
    ceo: [['bookings', 'Bookings'], ['history', 'Booking history'], ['squads', 'Squads'], ['players', 'Players'], ['formerp', 'Former players'], ['slots', 'Slots'], ['window', 'Booking cycle'], ['captains', 'Captains'], ['formerc', 'Former captains'], ['bans', 'Bans'], ['admins', 'Admins'], ['activity', 'Activity log'], ['visitors', 'Visitors'], ['account', 'Account']],
  };

  // Header menu. Once logged in, it lists your dashboard sections directly, then Log out.
  function initMenu() {
    const menu = document.querySelector('details.menu');
    if (!menu) return Promise.resolve(null);
    document.addEventListener('click', (e) => { if (menu.open && !menu.contains(e.target)) menu.open = false; });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && menu.open) { menu.open = false; menu.querySelector('summary').focus(); } });
    return api('/api/me').then((r) => {
      if (!r.user) return null;
      const login = menu.querySelector('[data-login]'), list = TABS[r.user.role] || [];
      // Rules and Guidelines: in the menu for logged-in captains, admins and the CEO (not for visitors).
      const caps = menu.querySelector('a[href="/captains"]');
      if (caps && !menu.querySelector('a[href="/rules"]')) caps.insertAdjacentHTML('afterend', '<a href="/rules">Rules and Guidelines</a>');
      if (!login) return r.user;
      login.insertAdjacentHTML('beforebegin', `<div class="menu-sep" role="separator"></div><p class="menu-who">${esc(r.user.role === 'captain' && r.user.team ? r.user.team : r.user.name || r.user.email)}</p>`
        + list.map(([k, label]) => `<a href="/dashboard#${k}">${esc(label)}</a>`).join('')
        + '<button type="button" class="menu-out">Log out</button>');
      login.remove();
      menu.querySelector('[data-signup]')?.remove();
      menu.querySelector('.menu-out').addEventListener('click', async (e) => {
        e.target.disabled = true;
        try { await api('/api/logout', { method: 'POST' }); } catch {}
        location.reload();
      });
      return r.user;
    }).catch(() => null);
  }

  // One-line message at the bottom of the screen.
  let toastTimer;
  function toast(msg, bad) {
    let el = document.getElementById('toast');
    if (!el) { el = document.createElement('div'); el.id = 'toast'; el.setAttribute('role', 'status'); document.body.append(el); }
    el.textContent = msg; el.className = 'on' + (bad ? ' bad' : '');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => (el.className = ''), 3200);
  }

  // Booking window in plain words.
  function bookingLine(b) {
    if (!b) return '';
    const d = (x) => fmtDay(x, { weekday: 'short', day: 'numeric', month: 'short' });
    const cycle = b.cycle_start && b.until ? ` for ${d(b.cycle_start)} to ${d(b.until)}` : b.until ? ` for dates up to ${d(b.until)}` : '';
    if (b.state === 'open' && b.ext_from) {
      // The cycle was extended and the extra days open later.
      const last = addDays(b.ext_from, -1), extra = b.ext_from === b.until ? d(b.until) : `${d(b.ext_from)} to ${d(b.until)}`;
      const now = b.cycle_start && b.cycle_start <= last ? ` for ${d(b.cycle_start)} to ${d(last)}` : ` for dates up to ${d(last)}`;
      return `Booking is open${now}. Booking for ${extra} opens on ${fmtMoment(b.ext_open_at)}.`;
    }
    if (b.state === 'open') return `Booking is open${cycle}.`;
    if (b.state === 'scheduled') return `Booking opens on ${fmtMoment(b.open_at)}${cycle}.`;
    if (b.state === 'ended') return 'The booking period has ended.';
    return 'Booking is closed right now.';
  }

  // Time left as "2d 5h 03m 09s" (days and hours only when there are any)
  function leftText(ms) {
    const sec = Math.max(0, Math.ceil(ms / 1000)), d = Math.floor(sec / 86400), h = Math.floor(sec / 3600) % 24, m = Math.floor(sec / 60) % 60, x = sec % 60;
    return `${d ? d + 'd ' : ''}${d || h ? h + 'h ' : ''}${String(m).padStart(d || h ? 2 : 1, '0')}m ${String(x).padStart(2, '0')}s`;
  }

  // "Open", "Team A vs Open" or "Team A vs Team B"
  const matchText = (bookings) => {
    const t = [...(bookings || [])].sort((a, b) => a.seat - b.seat).map((b) => b.team);
    return t.length === 0 ? 'Open' : t.length === 1 ? `${t[0]} vs Open` : `${t[0]} vs ${t[1]}`;
  };

  // "Send a new code" waits 2 minutes after each code: the button counts down until then.
  function cooldown(btn, secs) {
    clearInterval(btn._cool);
    const label = btn.dataset.label || (btn.dataset.label = btn.textContent), until = Date.now() + (secs || 0) * 1000;
    const tick = () => {
      const left = Math.ceil((until - Date.now()) / 1000);
      if (left <= 0) { clearInterval(btn._cool); btn.disabled = false; btn.textContent = label; return; }
      btn.disabled = true; btn.textContent = `${label} (in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')})`;
    };
    tick(); btn._cool = setInterval(tick, 1000);
  }
  let visited = Promise.resolve(); // done once this page open is counted
  // Visitor count: each browser keeps a random number (nothing about the person), sent once per page open.
  (function countVisit() {
    try {
      let vid = localStorage.getItem('mcg_vid');
      if (!/^[a-f0-9]{32}$/.test(vid || '')) {
        vid = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
        localStorage.setItem('mcg_vid', vid);
      }
      const name = location.pathname.replace(/\.html$/, '').replace(/^\/+|\/+$/g, '') || 'index';
      const page = { index: 'schedule', help: 'guide' }[name] || name;
      visited = fetch('/api/visit', { method: 'POST', keepalive: true, headers: { 'content-type': 'application/json', 'x-mcg': '1' }, body: JSON.stringify({ vid, page }) }).catch(() => {});
    } catch (e) { /* storage blocked: not counted */ }
  })();
  return { visited: () => visited, cooldown, initMenu, matchText, esc, pad, parse, iso, addDays, daysBetween, t12, range, fmtDay, fmtMoment, WEEKDAYS, nowIST, toLocalInput, api, toast, bookingLine, leftText, TABS };
})();
