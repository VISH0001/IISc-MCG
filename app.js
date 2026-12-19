// ===== Settings: change these to match your ground =====
const VENUE = {
  name: 'Greenfield Cricket Ground',
  address: 'Ring Road, near the city stadium',
  phone: '+91 90000 00000',
};

const GROUNDS = [
  { id: 'main', name: 'Main ground', slots: [
    { id: 's1', label: 'Morning', start: '06:00', end: '09:00', price: 2500, weekendPrice: 3000 },
    { id: 's2', label: 'Late morning', start: '09:00', end: '12:00', price: 2000, weekendPrice: 2500 },
    { id: 's3', label: 'Afternoon', start: '13:00', end: '16:00', price: 2000, weekendPrice: 2500 },
    { id: 's4', label: 'Evening', start: '16:00', end: '19:00', price: 3000, weekendPrice: 3500 },
    { id: 's5', label: 'Night, floodlit', start: '19:00', end: '22:00', price: 4000, weekendPrice: 5000 },
  ] },
  { id: 'box', name: 'Box cricket turf', slots: [
    { id: 'b1', label: 'Early', start: '06:00', end: '08:00', price: 1000, weekendPrice: 1200 },
    { id: 'b2', label: 'Morning', start: '08:00', end: '10:00', price: 1000, weekendPrice: 1200 },
    { id: 'b3', label: 'Evening', start: '16:00', end: '18:00', price: 1000, weekendPrice: 1200 },
    { id: 'b4', label: 'Prime time', start: '18:00', end: '20:00', price: 1200, weekendPrice: 1500 },
    { id: 'b5', label: 'Night', start: '20:00', end: '22:00', price: 1200, weekendPrice: 1500 },
    { id: 'b6', label: 'Late night', start: '22:00', end: '00:00', price: 1000, weekendPrice: 1200 },
  ] },
];

// Sample team names, only used until the real booking database is connected.
const SAMPLE_TEAMS = ['Morning Strikers XI', 'Riverside Royals', 'Night Owls CC', 'Team Falcons', 'Sunday Warriors', 'Friday Smashers', 'Blue Tigers', 'Old Boys XI'];

// ===== Page code =====
{
  const $ = (id) => document.getElementById(id);
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pad = (n) => String(n).padStart(2, '0');
  const iso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const parse = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
  const addDays = (s, n) => { const d = parse(s); d.setDate(d.getDate() + n); return iso(d); };
  const today = () => iso(new Date());
  const nowHM = () => { const d = new Date(); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
  const isWeekend = (s) => [0, 6].includes(parse(s).getDay());
  const money = (n) => '₹' + Number(n || 0).toLocaleString('en-IN');
  const t12 = (t) => { let [h, m] = t.split(':').map(Number); const ap = h >= 12 && h < 24 ? 'PM' : 'AM'; h = h % 12 || 12; return h + (m ? ':' + pad(m) : '') + ' ' + ap; };
  const fmtDay = (s, o) => parse(s).toLocaleDateString('en-IN', o);

  // Stand-in for real bookings: picks a team for some slots, the same way every time.
  const hash = (s) => { let h = 2166136261; for (const c of s) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; };
  const sampleTeam = (gid, date, sid) => { const h = hash(gid + date + sid); return h % 10 < 4 ? SAMPLE_TEAMS[h % SAMPLE_TEAMS.length] : null; };

  const state = { ground: GROUNDS[0].id, date: today() };
  const ground = () => GROUNDS.find((g) => g.id === state.ground) || GROUNDS[0];

  function slotStatus(g, date, s) {
    const team = sampleTeam(g.id, date, s.id);
    if (team) return { kind: 'booked', text: team };
    const td = today();
    if (date < td || (date === td && s.start <= nowHM())) return { kind: 'over', text: 'Not booked' };
    return { kind: 'open', text: 'Open' };
  }

  function render() {
    const g = ground(), td = today();

    $('grounds').innerHTML = GROUNDS.map((x) =>
      `<button type="button" data-g="${esc(x.id)}" aria-pressed="${x.id === g.id}">${esc(x.name)}</button>`).join('');

    $('days').innerHTML = [0, 1, 2, 3, 4, 5, 6].map((i) => {
      const d = addDays(td, i);
      const booked = g.slots.filter((s) => sampleTeam(g.id, d, s.id)).length / g.slots.length;
      const label = fmtDay(d, { weekday: 'long', day: 'numeric', month: 'long' });
      return `<button type="button" data-d="${d}" aria-pressed="${d === state.date}" aria-label="${esc(label)}, ${Math.round(booked * 100)}% booked">
        <small>${i === 0 ? 'Today' : esc(fmtDay(d, { weekday: 'short' }))}</small><b>${parse(d).getDate()}</b><i style="width:${booked * 100}%"></i></button>`;
    }).join('');

    const weekend = isWeekend(state.date);
    $('dayh').textContent = fmtDay(state.date, { weekday: 'long', day: 'numeric', month: 'long' });
    let open = 0;
    $('slots').innerHTML = g.slots.map((s) => {
      const st = slotStatus(g, state.date, s);
      if (st.kind === 'open') open++;
      return `<li class="slot ${st.kind}">
        <span class="tm">${esc(t12(s.start))} – ${esc(t12(s.end))}</span>
        <span class="pr">${money(weekend ? s.weekendPrice : s.price)}</span>
        <span class="lb">${esc(s.label)}</span>
        <span class="st">${esc(st.text)}</span></li>`;
    }).join('');
    $('summary').textContent = `${open} of ${g.slots.length} slots open${weekend ? ' · weekend prices' : ''}`;
  }

  $('grounds').addEventListener('click', (e) => { const b = e.target.closest('[data-g]'); if (b) { state.ground = b.dataset.g; render(); } });
  $('days').addEventListener('click', (e) => { const b = e.target.closest('[data-d]'); if (b) { state.date = b.dataset.d; render(); } });

  document.title = `${VENUE.name} · Slot schedule`;
  $('venue').textContent = VENUE.name;
  $('fvenue').textContent = VENUE.name;
  $('addr').textContent = VENUE.address;
  const tel = VENUE.phone.replace(/[^\d+]/g, '');
  $('fcontact').innerHTML = `${esc(VENUE.address)} · <a href="tel:${esc(tel)}">${esc(VENUE.phone)}</a>`;
  render();
}
