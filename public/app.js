// ===== Venue details shown on the public page =====
const VENUE = {
  name: 'IISc Main Cricket Ground',
  address: 'Indian Institute of Science, Bengaluru',
  phone: '', // add a contact number here to show it on the page
};

// ===== Public schedule: one list of days, scrolling down, from today to the end of the booking cycle =====
// Earlier days (up to 30 days back) open with "Show earlier days".
{
  const { esc, t12, fmtDay, api, bookingLine, addDays } = MCG;
  const $ = (id) => document.getElementById(id);
  const BACK = 30;
  const fromHash = () => (location.hash.match(/^#d=(\d{4}-\d{2}-\d{2})$/) || [])[1] || null;
  const state = { data: null, past: null, user: undefined, jumped: false };

  // One day: its heading and its slots.
  function daySection(d, data) {
    const td = data.today, per = data.teams_per_slot || 2;
    let open = 0, booked = 0;
    const items = d.slots.map((s) => {
      const over = d.date < td || (d.date === td && s.start <= data.now);
      const n = s.bookings.length;
      if (n) booked++;
      if (!over && n < per) open++;
      const kind = over ? 'over' : n >= per ? 'booked' : n ? 'half' : 'open';
      const text = over && !n ? 'Not booked' : MCG.matchText(s.bookings);
      const link = n ? `/match?date=${encodeURIComponent(d.date)}&start=${encodeURIComponent(s.start)}` : '';
      return `<li class="slot ${kind}${link ? ' has-match' : ''}">
        <span class="tm">${esc(t12(s.start))} – ${esc(t12(s.end))}</span>
        <span class="lb">${esc(s.label)}</span>
        <span class="st">${esc(text)}</span>${link ? `<span class="more">View squad →</span>
        <a class="cover" href="${esc(link)}" aria-label="View squad: ${esc(text)}, ${esc(t12(s.start))}"></a>` : ''}</li>`;
    }).join('');
    const summary = !d.slots.length ? 'No slots' : d.date < td ? `${booked} of ${d.slots.length} slots were booked` : `${open} of ${d.slots.length} slots have space`;
    return `<section class="day${d.date === td ? ' is-today' : ''}${d.date < td ? ' is-past' : ''}" id="d-${esc(d.date)}">
      <div class="day-h"><h2>${esc(fmtDay(d.date, { weekday: 'long', day: 'numeric', month: 'long' }))}${d.date === td ? ' <span class="today-tag">Today</span>' : ''}</h2><p class="summary">${esc(summary)}</p></div>
      ${items ? `<ul class="slots">${items}</ul>` : ''}</section>`;
  }

  // The last day shown: the end of the booking cycle (or today if there is none),
  // or later if a team is already booked after that.
  function lastDay(data) {
    let end = data.booking.until && data.booking.until > data.today ? data.booking.until : data.today;
    for (const d of data.days) if (d.date > end && d.slots.some((s) => s.bookings.length)) end = d.date;
    return end;
  }

  function render() {
    const data = state.data;
    if (!data) return;
    const end = lastDay(data);
    const days = data.days.filter((d) => d.date <= end && (d.slots.length || d.date === data.today));
    $('list').innerHTML = days.map((d) => daySection(d, data)).join('') || '<p class="empty-note">No slots coming up.</p>';
    const b = data.booking;
    $('endNote').textContent = b.until && b.until >= data.today
      ? `The schedule runs to ${fmtDay(b.until, { weekday: 'short', day: 'numeric', month: 'short' })}, the end of the current booking cycle.`
      : 'Later dates show here once the next booking cycle is set.';
    if (state.past) renderPast();
    // Logged-in users see the booking cycle in words; visitors only see the countdown while booking is about to open.
    const waiting = b.state === 'scheduled', line = state.user ? bookingLine(b) : '';
    $('status').innerHTML = esc(line) + (waiting ? `<span class="countdown${line ? '' : ' alone'}" id="countdown"></span>` : '');
    $('status').className = 'status ' + b.state;
    $('status').hidden = !line && !waiting;
    startCountdown();
    jump();
  }
  function renderPast() {
    const days = state.past.days.filter((d) => d.date < state.data.today && d.slots.length);
    $('past').innerHTML = days.map((d) => daySection(d, state.data)).join('') || '<p class="empty-note">No slots in the last 30 days.</p>';
  }

  // A link to a date (#d=2026-12-24) scrolls to it, once.
  async function jump() {
    const want = fromHash();
    if (!want || state.jumped) return;
    state.jumped = true;
    if (want < state.data.today && !state.past) await showEarlier(false);
    const el = document.getElementById('d-' + want);
    if (el) el.scrollIntoView({ block: 'start' });
  }

  async function showEarlier(keepPlace = true) {
    const btn = $('earlier');
    btn.disabled = true;
    try {
      const today = state.data.today;
      state.past = await api(`/api/schedule?from=${addDays(today, -BACK)}&days=${BACK}`);
      const before = document.documentElement.scrollHeight;
      renderPast();
      btn.hidden = true;
      // Keep what was on screen where it was; the earlier days appear above it.
      if (keepPlace) $('past').scrollIntoView({ block: 'start' });
      else window.scrollBy(0, document.documentElement.scrollHeight - before);
    } catch (e) { MCG.toast(e.message, true); btn.disabled = false; }
  }
  $('earlier').addEventListener('click', () => showEarlier(true));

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
      state.data = await api(`/api/schedule?from=${MCG.nowIST().date}&days=62`);
      state.loadedAt = Date.now();
      if (state.user !== undefined) render();
    } catch (e) {
      $('list').innerHTML = `<p class="empty-note">${esc(e.message)}</p>`;
    }
  }

  document.title = `${VENUE.name} · Schedule`;
  $('venue').textContent = VENUE.name;
  $('addr').textContent = VENUE.address;

  // Draw once both the schedule and the login check are in, so the booking line does not jump.
  Promise.all([load(), MCG.initMenu().then((user) => { state.user = user || null; })]).then(render);
  // Keep the page fresh if it stays open (every 5 minutes, only while it is on screen).
  setInterval(() => { if (!document.hidden) load(); }, 5 * 60000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
}
