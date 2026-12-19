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
    if (!res.ok) throw Object.assign(new Error(data.error || 'Something went wrong. Please try again.'), { status: res.status });
    return data;
  }

  // The header menu on the public pages: closes when you tap elsewhere, and shows Dashboard when logged in.
  function initMenu() {
    const menu = document.querySelector('details.menu');
    if (!menu) return;
    document.addEventListener('click', (e) => { if (menu.open && !menu.contains(e.target)) menu.open = false; });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && menu.open) { menu.open = false; menu.querySelector('summary').focus(); } });
    api('/api/me').then((r) => {
      if (!r.user) return;
      for (const a of document.querySelectorAll('[data-login]')) { a.textContent = 'Dashboard'; a.href = '/dashboard'; }
    }).catch(() => {});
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
    if (b.state === 'open') return `Booking is open${cycle}.`;
    if (b.state === 'scheduled') return `Booking opens on ${fmtMoment(b.open_at)}${cycle}.`;
    if (b.state === 'ended') return 'The booking period has ended.';
    return 'Booking is closed right now.';
  }

  // "Open", "Team A vs Open" or "Team A vs Team B"
  const matchText = (bookings) => {
    const t = [...(bookings || [])].sort((a, b) => a.seat - b.seat).map((b) => b.team);
    return t.length === 0 ? 'Open' : t.length === 1 ? `${t[0]} vs Open` : `${t[0]} vs ${t[1]}`;
  };

  return { initMenu, matchText, esc, pad, parse, iso, addDays, daysBetween, t12, range, fmtDay, fmtMoment, WEEKDAYS, nowIST, toLocalInput, api, toast, bookingLine };
})();
