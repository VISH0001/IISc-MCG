// ===== Venue details shown on the public page =====
const VENUE = {
  name: 'IISc Main Cricket Ground',
  address: 'Indian Institute of Science, Bengaluru',
  phone: '', // add a contact number here to show it on the page
};

// ===== Public schedule: reads the real slots and bookings from the server =====
{
  const { esc, t12, fmtDay, api, bookingLine } = MCG;
  const $ = (id) => document.getElementById(id);
  const state = { date: null, data: null };

  function render() {
    const data = state.data;
    if (!data) return;
    const td = data.today;
    if (!state.date || !data.days.some((d) => d.date === state.date)) state.date = td;

    const per = data.teams_per_slot || 2;
    $('days').innerHTML = data.days.map((d, i) => {
      const seats = d.slots.length * per, taken = d.slots.reduce((n, s) => n + s.bookings.length, 0);
      const f = seats ? taken / seats : 0;
      const label = fmtDay(d.date, { weekday: 'long', day: 'numeric', month: 'long' });
      return `<button type="button" data-d="${esc(d.date)}" aria-pressed="${d.date === state.date}" aria-label="${esc(label)}, ${Math.round(f * 100)}% booked">
        <small>${i === 0 ? 'Today' : esc(fmtDay(d.date, { weekday: 'short' }))}</small><b>${MCG.parse(d.date).getDate()}</b><i style="width:${f * 100}%"></i></button>`;
    }).join('');

    const day = data.days.find((d) => d.date === state.date);
    $('dayh').textContent = fmtDay(state.date, { weekday: 'long', day: 'numeric', month: 'long' });
    let open = 0;
    $('slots').innerHTML = day.slots.map((s) => {
      const over = state.date < td || (state.date === td && s.start <= data.now);
      const n = s.bookings.length;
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
    $('summary').textContent = day.slots.length ? `${open} of ${day.slots.length} slots have space` : '';
    const line = bookingLine(data.booking);
    $('status').textContent = line;
    $('status').className = 'status ' + data.booking.state;
    $('status').hidden = !line;
  }

  async function load() {
    try {
      state.data = await api('/api/schedule?days=7');
      render();
    } catch (e) {
      $('slots').innerHTML = `<li class="empty">${esc(e.message)}</li>`;
    }
  }

  $('days').addEventListener('click', (e) => { const b = e.target.closest('[data-d]'); if (b) { state.date = b.dataset.d; render(); } });

  document.title = `${VENUE.name} · Slot schedule`;
  $('venue').textContent = VENUE.name;
  $('fvenue').textContent = VENUE.name;
  $('addr').textContent = VENUE.address;
  const tel = VENUE.phone.replace(/[^\d+]/g, '');
  $('fcontact').innerHTML = esc(VENUE.address) + (tel ? ` · <a href="tel:${esc(tel)}">${esc(VENUE.phone)}</a>` : '');

  // Someone already logged in gets a shortcut to their dashboard.
  api('/api/me').then((r) => { if (r.user) { $('loginBtn').textContent = 'Dashboard'; $('loginBtn').href = '/dashboard'; } }).catch(() => {});
  load();
  // Keep the page fresh if it stays open (every 5 minutes, only while it is on screen).
  setInterval(() => { if (!document.hidden) load(); }, 5 * 60000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
}
