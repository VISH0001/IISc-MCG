// ===== Venue details shown on the public page =====
const VENUE = {
  name: 'IISc Main Cricket Ground',
  address: 'Indian Institute of Science, Bengaluru',
  phone: '', // add a contact number here to show it on the page
};

// ===== Public schedule: 30 days back and 30 days ahead, opening on today =====
{
  const { esc, t12, fmtDay, api, bookingLine, addDays } = MCG;
  const $ = (id) => document.getElementById(id);
  const BACK = 30, AHEAD = 30;
  const fromHash = () => (location.hash.match(/^#d=(\d{4}-\d{2}-\d{2})$/) || [])[1] || null;
  const state = { date: fromHash(), data: null, placed: false };
  const strip = $('days');

  function render() {
    const data = state.data;
    if (!data) return;
    const td = data.today;
    if (!state.date || !data.days.some((d) => d.date === state.date)) state.date = td;

    const per = data.teams_per_slot || 2;
    strip.innerHTML = data.days.map((d) => {
      const seats = d.slots.length * per, taken = d.slots.reduce((n, s) => n + s.bookings.length, 0);
      const f = seats ? taken / seats : 0;
      const label = fmtDay(d.date, { weekday: 'long', day: 'numeric', month: 'long' });
      const top = d.date === td ? 'Today' : fmtDay(d.date, { weekday: 'short' });
      return `<button type="button" data-d="${esc(d.date)}" class="${d.date < td ? 'past' : ''}${d.date === td ? ' is-today' : ''}" aria-pressed="${d.date === state.date}" aria-label="${esc(label)}${d.date === td ? ' (today)' : ''}, ${Math.round(f * 100)}% booked">
        <small>${esc(top)}</small><b>${MCG.parse(d.date).getDate()}</b><i style="width:${f * 100}%"></i></button>`;
    }).join('');
    if (!state.placed) { state.placed = true; showDate(state.date, 'start', false); }

    const day = data.days.find((d) => d.date === state.date);
    $('dayh').textContent = fmtDay(state.date, { weekday: 'long', day: 'numeric', month: 'long' }) + (state.date === td ? ' · Today' : '');
    let open = 0, booked = 0;
    $('slots').innerHTML = day.slots.map((s) => {
      const over = state.date < td || (state.date === td && s.start <= data.now);
      const n = s.bookings.length;
      if (n) booked++;
      const kind = over ? 'over' : n >= per ? 'booked' : n ? 'half' : 'open';
      if (!over && n < per) open++;
      const text = over && !n ? 'Not booked' : MCG.matchText(s.bookings);
      const link = n ? `/match?date=${encodeURIComponent(state.date)}&start=${encodeURIComponent(s.start)}` : '';
      return `<li class="slot ${kind}${link ? ' has-match' : ''}">
        <span class="tm">${esc(t12(s.start))} – ${esc(t12(s.end))}</span>
        <span class="lb">${esc(s.label)}</span>
        <span class="st">${esc(text)}</span>${link ? `<span class="more">Match details and squads →</span>
        <a class="cover" href="${esc(link)}" aria-label="Match details: ${esc(text)}, ${esc(t12(s.start))}"></a>` : ''}</li>`;
    }).join('') || '<li class="empty">No slots on this day.</li>';
    $('summary').textContent = !day.slots.length ? '' : state.date < td
      ? `${booked} of ${day.slots.length} slots were booked`
      : `${open} of ${day.slots.length} slots have space`;
    // Logged-in users see the booking cycle in words; visitors only see the countdown while booking is about to open.
    const waiting = data.booking.state === 'scheduled', line = state.user ? bookingLine(data.booking) : '';
    $('status').innerHTML = esc(line) + (waiting ? `<span class="countdown${line ? '' : ' alone'}" id="countdown"></span>` : '');
    $('status').className = 'status ' + data.booking.state;
    $('status').hidden = !line && !waiting;
    startCountdown();
    updateNav();
  }

  // Scroll the strip so a date shows: at the start of the strip, or only as far as needed.
  function showDate(date, where = 'nearest', smooth = true) {
    const b = strip.querySelector(`[data-d="${date}"]`);
    if (!b) return;
    const left = b.offsetLeft, right = left + b.offsetWidth;
    let x = strip.scrollLeft;
    if (where === 'start') x = left;
    else if (left < x) x = left;
    else if (right > x + strip.clientWidth) x = right - strip.clientWidth;
    strip.scrollTo({ left: x, behavior: smooth ? 'smooth' : 'auto' });
    if (!smooth) updateNav();
  }

  // Month name of the days in view, the arrows, and a Today button when today is out of view or not chosen.
  function updateNav() {
    const btns = [...strip.children];
    if (!btns.length || !state.data) return;
    const x = strip.scrollLeft, w = strip.clientWidth;
    const inView = btns.filter((b) => b.offsetLeft + b.offsetWidth / 2 >= x && b.offsetLeft + b.offsetWidth / 2 <= x + w);
    if (inView.length) {
      const a = inView[0].dataset.d, z = inView[inView.length - 1].dataset.d;
      const m = (d, o) => MCG.parse(d).toLocaleDateString('en-IN', o);
      $('month').textContent = m(a, { month: 'long' }) === m(z, { month: 'long' }) ? m(a, { month: 'long', year: 'numeric' }) : `${m(a, { month: 'short' })} – ${m(z, { month: 'short', year: 'numeric' })}`;
      const td = state.data.today;
      $('todayBtn').hidden = state.date === td && inView.some((b) => b.dataset.d === td);
    }
    $('prev').disabled = x <= 2;
    $('next').disabled = x + w >= strip.scrollWidth - 2;
  }

  // Waiting for booking to open: count down every second, then reload the moment it opens.
  let timer = null;
  function startCountdown() {
    clearInterval(timer); timer = null;
    const b = state.data.booking;
    if (b.state !== 'scheduled' || !b.open_at) return;
    const offset = state.data.server_ms - state.loadedAt; // this phone's clock against the server's
    const tick = () => {
      const left = b.open_at - (Date.now() + offset), el = $('countdown');
      if (left <= 0) { clearInterval(timer); timer = null; if (el) el.textContent = 'Opening now…'; return setTimeout(load, 800); }
      if (el) el.textContent = `${state.user ? 'Opens' : 'Booking opens'} in ${MCG.leftText(left)}`;
    };
    tick(); timer = setInterval(tick, 1000);
  }

  async function load() {
    try {
      const today = MCG.nowIST().date;
      state.data = await api(`/api/schedule?from=${addDays(today, -BACK)}&days=${BACK + AHEAD + 1}`);
      state.loadedAt = Date.now();
      render();
    } catch (e) {
      $('slots').innerHTML = `<li class="empty">${esc(e.message)}</li>`;
    }
  }

  function pick(date) {
    state.date = date;
    history.replaceState(null, '', date === state.data.today ? location.pathname : `#d=${date}`);
    render();
    showDate(date);
  }
  strip.addEventListener('click', (e) => { const b = e.target.closest('[data-d]'); if (b) pick(b.dataset.d); });
  const page = (dir) => strip.scrollBy({ left: dir * strip.clientWidth, behavior: 'smooth' });
  $('prev').addEventListener('click', () => page(-1));
  $('next').addEventListener('click', () => page(1));
  $('todayBtn').addEventListener('click', () => { pick(state.data.today); showDate(state.data.today, 'start'); });
  let raf = 0;
  strip.addEventListener('scroll', () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(updateNav); }, { passive: true });
  addEventListener('resize', () => showDate(state.date, 'nearest', false));

  document.title = `${VENUE.name} · Schedule`;
  $('venue').textContent = VENUE.name;
  $('addr').textContent = VENUE.address;

  MCG.initMenu().then((user) => { state.user = user; render(); });
  load();
  // Keep the page fresh if it stays open (every 5 minutes, only while it is on screen).
  setInterval(() => { if (!document.hidden) load(); }, 5 * 60000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
}
