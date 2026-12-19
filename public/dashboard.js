// Dashboard after logging in. What you see depends on your role: CEO, admin or captain.
{
  const { esc, range, fmtDay, fmtMoment, WEEKDAYS, nowIST, toLocalInput, api, toast, bookingLine, addDays, matchText } = MCG;
  const $ = (id) => document.getElementById(id);
  const panel = $('panel');
  let me = null, myBan = null, seq = 0, timer = null;

  const TABS = {
    captain: [['book', 'Book a slot'], ['mine', 'My bookings'], ['account', 'Account']],
    admin: [['bookings', 'Bookings'], ['squads', 'Squads'], ['slots', 'Slots'], ['window', 'Booking window'], ['captains', 'Captains'], ['bans', 'Bans'], ['account', 'Account']],
    ceo: [['bookings', 'Bookings'], ['squads', 'Squads'], ['slots', 'Slots'], ['window', 'Booking window'], ['captains', 'Captains'], ['bans', 'Bans'], ['admins', 'Admins'], ['account', 'Account']],
  };
  const ROLE = { ceo: 'CEO', admin: 'Admin', captain: 'Captain' };
  const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0]; // Monday first

  const tabs = () => TABS[me.role];
  const current = () => { const h = location.hash.slice(1); return tabs().some(([k]) => k === h) ? h : tabs()[0][0]; };
  const fields = (form) => Object.fromEntries(new FormData(form));
  const isOver = (date, start) => { const n = nowIST(); return date < n.date || (date === n.date && start <= n.hm); };
  const matchUrl = (date, start) => `/match?date=${encodeURIComponent(date)}&start=${encodeURIComponent(start)}`;
  const dayTime = (date, start, end) => `${fmtDay(date, { weekday: 'short', day: 'numeric', month: 'short' })}, ${range(start, end)}`;

  // Reminder for captains: matches that still need a squad.
  function squadBanner(list, min, serverMs) {
    const now = serverMs || Date.now();
    return list.filter((b) => b.squad < min && now < b.squad_due).map((b) =>
      `<p class="notice wait">Squad needed for ${esc(dayTime(b.date, b.start, b.end))}${b.opponent ? ` vs ${esc(b.opponent)}` : ''}: add at least ${min} players before the match starts. <a href="${esc(matchUrl(b.date, b.start))}">Add squad →</a></p>`).join('');
  }

  // ---------- reminders on this device (browser notifications) ----------
  const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const installed = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const canPush = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const keyBytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
  async function reminderCard() {
    const head = '<h3 style="margin:0">Squad reminders on this device</h3>';
    if (!canPush()) {
      if (isIOS && !installed()) return `<div class="card stack-gap reminder-card">${head}
        <p style="margin:0">On an iPhone, reminders work once the site is on your Home Screen:</p>
        <ol style="margin:0;padding-left:22px"><li>In Safari, tap the Share button (the square with an arrow).</li><li>Tap <b>Add to Home Screen</b>, then <b>Add</b>.</li><li>Open <b>IISc MCG</b> from your Home Screen and log in.</li><li>Come back to this page and tap <b>Turn on reminders</b>.</li></ol></div>`;
      return `<div class="card stack-gap reminder-card">${head}<p class="hint" style="margin:0">This browser cannot show reminders. Use Chrome on Android or a computer, or Safari on an iPhone after adding the site to your Home Screen.</p></div>`;
    }
    const reg = await navigator.serviceWorker.register('/sw.js');
    const sub = await reg.pushManager.getSubscription();
    const st = await api(`/api/push/status?endpoint=${encodeURIComponent(sub ? sub.endpoint : '')}`);
    const on = !!(sub && st.this_device);
    if (Notification.permission === 'denied') return `<div class="card stack-gap reminder-card">${head}<p class="notice bad" style="margin:0">Notifications are blocked for this site. Allow them in your browser's site settings, then come back here.</p></div>`;
    return `<div class="card stack-gap reminder-card">${head}
      <p style="margin:0">${on ? '<span class="badge ok">On</span> This device will get a notification 24 hours and 3 hours before any match where your squad is still missing.' : 'Get a notification on this phone or computer 24 hours and 3 hours before a match if your squad is still missing, even when the site is closed.'}</p>
      <div class="team-tools">${on ? '<button class="btn" data-act="push-test" type="button">Send a test reminder</button><button class="btn danger" data-act="push-off" type="button">Turn off</button>' : '<button class="btn primary" data-act="push-on" type="button">Turn on reminders</button>'}</div>
      ${st.devices && !on ? `<p class="hint" style="margin:0">Reminders are on for ${st.devices} other ${st.devices === 1 ? 'device' : 'devices'} of yours.</p>` : ''}</div>`;
  }
  // Handles the reminder buttons. Returns true if the click was one of them.
  function pushClick(e) {
    const btn = e.target.closest('[data-act^="push-"]');
    if (!btn) return false;
    const act = btn.dataset.act;
    if (act === 'push-on') run(btn, async () => {
      const perm = await Notification.requestPermission(); // must come first, straight from the tap
      if (perm !== 'granted') throw new Error('Notifications were not allowed. You can allow them in your browser settings.');
      const reg = await navigator.serviceWorker.register('/sw.js');
      await navigator.serviceWorker.ready;
      const { key } = await api('/api/push/key');
      let sub = await reg.pushManager.getSubscription();
      try { if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key) }); }
      catch { if (sub) await sub.unsubscribe(); sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key) }); }
      await api('/api/push/subscribe', { method: 'POST', body: sub.toJSON() });
      toast('Reminders are on for this device'); refresh();
    });
    if (act === 'push-off') run(btn, async () => {
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = reg && await reg.pushManager.getSubscription();
      if (sub) { await api('/api/push/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } }); await sub.unsubscribe(); }
      toast('Reminders are off for this device'); refresh();
    });
    if (act === 'push-test') run(btn, async () => { await api('/api/push/test', { method: 'POST' }); toast('Test reminder sent. It should appear in a few seconds.'); });
    return true;
  }

  // Runs an action, keeps its button disabled meanwhile, and shows any error.
  async function run(btn, fn) {
    if (btn) btn.disabled = true;
    try { await fn(); }
    catch (e) { if (e.status === 401) return location.replace('/login'); toast(e.message, true); }
    finally { if (btn && btn.isConnected) btn.disabled = false; }
  }

  async function show() {
    const my = ++seq;
    const cur = current();
    $('tabs').innerHTML = tabs().map(([k, label]) => `<a href="#${k}"${k === cur ? ' aria-current="page"' : ''}>${esc(label)}</a>`).join('');
    panel.onclick = panel.onsubmit = panel.onchange = null;
    clearInterval(timer); timer = null;
    try {
      const html = await VIEWS[cur].load();
      if (my !== seq) return; // another tab was chosen meanwhile
      panel.innerHTML = html;
      VIEWS[cur].bind && VIEWS[cur].bind();
    } catch (e) {
      if (e.status === 401) return location.replace('/login');
      if (my === seq) panel.innerHTML = `<p class="notice bad">${esc(e.message)}</p>`;
    }
  }
  const refresh = () => show();

  // ---------- captain: book a slot ----------
  const book = {
    async load() {
      const [s, mine, meR] = await Promise.all([api('/api/schedule?days=62'), api('/api/bookings'), api('/api/me')]);
      myBan = meR.ban;
      book.offset = s.server_ms - Date.now(); // difference between this phone's clock and the server's
      book.openAt = s.booking.state === 'scheduled' ? s.booking.open_at : null;
      const b = s.booking, used = mine.bookings.length, per = s.teams_per_slot || 2;
      const canBook = b.state === 'open' && !myBan && used < b.per_team;
      let notes = '';
      if (myBan) notes += `<p class="notice bad">Your team is banned from booking. Reason: ${esc(myBan.reason)}</p>`;
      notes += squadBanner(mine.bookings, mine.min_squad, mine.server_ms);
      if (b.state === 'open') notes += `<p class="notice">${esc(bookingLine(b))} Your team can hold ${b.per_team} upcoming ${b.per_team === 1 ? 'booking' : 'bookings'} at a time, and you have ${used}.</p>`;
      else if (b.state === 'scheduled') notes += `<p class="notice wait">${esc(bookingLine(b))} <span id="countdown"></span></p>`;
      else notes += `<p class="notice wait">${esc(bookingLine(b))}</p>`;
      const lastDay = b.state === 'open' || b.state === 'scheduled' ? (b.until || s.today) : addDays(s.today, 6);
      const days = s.days.filter((d) => d.date <= lastDay && d.slots.length);
      const groups = days.map((d) => `<section class="daygroup"><h3>${esc(fmtDay(d.date, { weekday: 'long', day: 'numeric', month: 'long' }))}</h3><ul class="list">${
        d.slots.map((sl) => {
          const over = isOver(d.date, sl.start), n = sl.bookings.length;
          const mineB = sl.bookings.some((x) => x.captain_id === me.id);
          let right, cls = '';
          const link = n ? `<a class="btn small" href="${esc(matchUrl(d.date, sl.start))}">${mineB ? 'Squad & match' : 'Details'}</a>` : '';
          if (mineB) { cls = 'mine'; right = `<span class="badge ok">Your booking</span>${link}`; }
          else if (over) { cls = 'over'; right = `<span class="sub">Over</span>${link}`; }
          else if (n >= per) { cls = 'booked'; right = `<span class="sub">Full</span>${link}`; }
          else {
            cls = n ? 'half' : '';
            right = `${link}<button class="btn primary small" data-act="book" data-date="${esc(d.date)}" data-slot="${sl.slot_id}"${canBook && sl.slot_id ? '' : ' disabled'}>${n ? 'Book (play them)' : 'Book'}</button>`;
          }
          return `<li class="item ${cls}"><div class="main"><b>${esc(range(sl.start, sl.end))}</b><span class="sub">${esc(sl.label)}</span>
            <span class="match">${esc(over && !n ? 'Not booked' : matchText(sl.bookings))}</span></div><div class="acts">${right}</div></li>`;
        }).join('')}</ul></section>`).join('');
      return `<h2>Book a slot</h2><p class="hint">Each slot is a match between two teams. The first two teams to book a slot get it.</p>${notes}${groups || '<p class="empty-note">There are no slots to show yet.</p>'}`;
    },
    bind() {
      // Waiting for booking to open: count down, then refresh by itself the moment it opens.
      if (book.openAt) {
        const tick = () => {
          const left = book.openAt - (Date.now() + book.offset);
          const el = document.getElementById('countdown');
          if (left <= 0) { clearInterval(timer); timer = null; return refresh(); }
          if (el && left < 24 * 3600000) {
            const sec = Math.ceil(left / 1000), h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, x = sec % 60;
            el.textContent = `Opens in ${h ? h + 'h ' : ''}${m}m ${String(x).padStart(2, '0')}s. Keep this page open; it will update by itself.`;
          }
        };
        tick(); timer = setInterval(tick, 1000);
      }
      panel.onclick = (e) => {
        const btn = e.target.closest('[data-act="book"]');
        if (!btn) return;
        btn.textContent = 'Booking…';
        run(btn, async () => {
          try {
            await api('/api/bookings', { method: 'POST', body: { date: btn.dataset.date, slot_id: Number(btn.dataset.slot) } });
            toast('Booked! It now shows on the public schedule.');
          } finally { refresh(); }
        });
      };
    },
  };

  // ---------- captain: my bookings ----------
  const mine = {
    async load() {
      const n = nowIST();
      const r = await api(`/api/bookings?from=${n.date}&to=${addDays(n.date, 120)}`);
      const now = r.server_ms, min = r.min_squad;
      const items = r.bookings.map((b) => {
        const started = isOver(b.date, b.start);
        const squadLine = b.squad >= min ? `<span class="badge ok">Squad ready: ${b.squad} players</span>`
          : now < b.squad_due ? `<span class="sub">Squad: ${b.squad ? b.squad + ' players, ' : ''}needs ${min}+ before the match starts</span>`
          : '<span class="badge">Squad missing</span>';
        const cancel = started ? '<span class="sub">Started</span>'
          : now < b.cancel_deadline ? `<button class="btn danger small" data-act="cancel" data-id="${b.id}">Cancel</button>`
          : '<span class="sub">Cancellation closed</span>';
        return `<li class="item mine"><div class="main"><b>${esc(fmtDay(b.date, { weekday: 'long', day: 'numeric', month: 'long' }))}</b>
          <span class="sub">${esc(range(b.start, b.end))}${b.label ? ' · ' + esc(b.label) : ''}</span>
          <span class="match">${esc(b.team)} vs ${esc(b.opponent || 'Open (waiting for an opponent)')}</span>${squadLine}</div>
          <div class="acts"><a class="btn primary small" href="${esc(matchUrl(b.date, b.start))}">Squad & match</a>${cancel}</div></li>`;
      }).join('');
      const card = await reminderCard().catch(() => '');
      return `<h2>My bookings</h2><p class="hint">Your team's upcoming matches. Add your squad (at least ${min} players) before each match starts. You can still change it for a while after the match, and cancel until the cancellation cut-off.</p>
        ${squadBanner(r.bookings, min, now)}${card}<div style="height:16px"></div>
        ${items ? `<ul class="list">${items}</ul>` : '<p class="empty-note">You have no upcoming bookings. Go to <a href="#book">Book a slot</a>.</p>'}`;
    },
    bind() {
      panel.onclick = (e) => {
        if (pushClick(e)) return;
        const btn = e.target.closest('[data-act="cancel"]');
        if (!btn || !confirm('Cancel this booking? Your place goes back to other teams and your squad is deleted.')) return;
        run(btn, async () => { await api(`/api/bookings/${btn.dataset.id}`, { method: 'DELETE' }); toast('Booking cancelled'); refresh(); });
      };
    },
  };

  // ---------- everyone: account ----------
  const account = {
    async load() {
      return `<h2>Account</h2>
        <p class="hint">Logged in as <b>${esc(me.username)}</b> (${ROLE[me.role]})${me.team ? ` · Team: ${esc(me.team)}` : ''}</p>
        <form class="card stack-gap" data-form="password" style="max-width:520px" novalidate>
          <h3 style="margin:0">Change your password</h3>
          <label class="f">Current password<input name="current" type="password" autocomplete="current-password" required></label>
          <label class="f">New password<input name="next" type="password" autocomplete="new-password" minlength="4" required></label>
          <label class="f">New password again<input name="again" type="password" autocomplete="new-password" required></label>
          <button class="btn primary" type="submit">Change password</button>
        </form>${me.role === 'captain' ? `<div style="max-width:520px;margin-top:16px">${await reminderCard().catch(() => '')}</div>` : ''}`;
    },
    bind() {
      panel.onclick = (e) => { pushClick(e); };
      panel.onsubmit = (e) => {
        e.preventDefault();
        const f = fields(e.target), btn = e.target.querySelector('button');
        if (f.next.length < 4) return toast('The new password must be at least 4 characters.', true);
        if (f.next !== f.again) return toast('The two new passwords do not match.', true);
        run(btn, async () => { await api('/api/me/password', { method: 'POST', body: { current: f.current, next: f.next } }); e.target.reset(); toast('Password changed'); });
      };
    },
  };

  // ---------- staff: bookings ----------
  let bookRange = 14;
  const bookings = {
    async load() {
      const [s, u] = await Promise.all([api(`/api/schedule?days=${bookRange}`), api('/api/users')]);
      const per = s.teams_per_slot || 2;
      const caps = u.users.filter((x) => x.role === 'captain');
      const capName = Object.fromEntries(caps.map((c) => [c.id, c.username]));
      const options = '<option value="">Other team (type the name below)</option>' + caps.map((c) =>
        `<option value="${c.id}">${esc(c.team || c.username)} (${esc(c.username)})${c.ban_reason ? ' – banned' : ''}</option>`).join('');
      const groups = s.days.filter((d) => d.slots.length).map((d) => `<section class="daygroup"><h3>${esc(fmtDay(d.date, { weekday: 'long', day: 'numeric', month: 'long' }))}</h3><ul class="list">${
        d.slots.map((sl) => {
          const over = isOver(d.date, sl.start), n = sl.bookings.length;
          const cls = over ? 'over' : n >= per ? 'booked' : n ? 'half' : '';
          const teams = sl.bookings.map((bk) => `<span class="sub" style="display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;margin-top:6px">
              <span><b style="display:inline">${esc(bk.team)}</b> · ${bk.captain_id ? `captain ${esc(capName[bk.captain_id] || '(deleted)')}` : 'added by admin'} · ${bk.squad >= 11 ? `squad ${bk.squad} ✓` : bk.squad ? `squad ${bk.squad} (needs 11)` : 'no squad yet'}</span>
              <button class="btn danger small" data-act="cancel" data-id="${bk.id}" data-team="${esc(bk.team)}" type="button">Remove</button></span>`).join('');
          const add = !over && n < per && sl.slot_id ? `<div class="acts"><button class="btn small" data-act="open" type="button">${n ? 'Add the opponent' : 'Add a team'}</button></div>
            <form class="grid-form" data-form="adminbook" data-date="${esc(d.date)}" data-slot="${sl.slot_id}" style="flex:1 1 100%" hidden novalidate>
              <label class="f">Team<select name="captain_id">${options}</select></label>
              <label class="f">Team name (if not in the list)<input name="team" maxlength="60"></label>
              <button class="btn primary" type="submit">Confirm</button>
            </form>` : '';
          const link = n ? `<a class="btn small" href="${esc(matchUrl(d.date, sl.start))}">Match & squads</a>` : '';
          return `<li class="item ${cls}"><div class="main"><b>${esc(range(sl.start, sl.end))}</b><span class="sub">${esc(sl.label)}${sl.label ? ' · ' : ''}${over ? 'Over' : n >= per ? 'Full' : n ? 'Needs an opponent' : 'Open'}</span>
            <span class="match">${esc(over && !n ? 'Not booked' : matchText(sl.bookings))}</span>${teams}</div>${link ? `<div class="acts">${link}</div>` : ''}${add}</li>`;
        }).join('')}</ul></section>`).join('');
      return `<h2>Bookings</h2><p class="hint">${esc(bookingLine(s.booking))} Each slot takes two teams. You can add a team to any slot, or remove one.</p>
        <div class="chooser">${[7, 14, 30].map((n) => `<button type="button" data-range="${n}" aria-pressed="${n === bookRange}">Next ${n} days</button>`).join('')}</div>
        ${groups || '<p class="empty-note">No slots yet. Add them under <a href="#slots">Slots</a>.</p>'}`;
    },
    bind() {
      panel.onclick = (e) => {
        const r = e.target.closest('[data-range]');
        if (r) { bookRange = Number(r.dataset.range); return refresh(); }
        const open = e.target.closest('[data-act="open"]');
        if (open) { const form = open.closest('.item').querySelector('form'); form.hidden = !form.hidden; return; }
        const btn = e.target.closest('[data-act="cancel"]');
        if (btn && confirm(`Remove ${btn.dataset.team} from this slot?`)) run(btn, async () => { await api(`/api/bookings/${btn.dataset.id}`, { method: 'DELETE' }); toast('Removed'); refresh(); });
      };
      panel.onsubmit = (e) => {
        e.preventDefault();
        const form = e.target, f = fields(form);
        if (!f.captain_id && !f.team.trim()) return toast('Choose a team or type a team name.', true);
        run(form.querySelector('button'), async () => {
          await api('/api/bookings', { method: 'POST', body: { date: form.dataset.date, slot_id: Number(form.dataset.slot), captain_id: f.captain_id ? Number(f.captain_id) : undefined, team: f.team } });
          toast('Added'); refresh();
        });
      };
    },
  };

  // ---------- staff: squads still missing ----------
  const squads = {
    async load() {
      const r = await api('/api/squads/pending');
      const items = r.pending.map((b) => `<li class="item half"><div class="main"><b>${esc(b.team)} vs ${esc(b.opponent || 'Open')}</b>
          <span class="sub">${esc(dayTime(b.date, b.start, b.end))} · ${b.squad ? `${b.squad} players so far` : 'no squad yet'}</span>
          <span class="sub" style="display:block">${b.captain ? `Captain ${esc(b.captain)} · ${b.devices ? `<span class="badge ok">Reminders on</span>` : '<span class="badge">Reminders off</span>'}` : 'Added by admin'}</span></div>
          <div class="acts"><a class="btn small" href="${esc(matchUrl(b.date, b.start))}">Match</a></div></li>`).join('');
      return `<h2>Squads</h2><p class="hint">Upcoming matches where a team has not added at least ${r.min_squad} players yet, soonest first. Captains who turn on reminders get a notification on their phone 24 hours and 3 hours before the match. Nothing for admins to send.</p>
        ${items ? `<ul class="list">${items}</ul>` : '<p class="empty-note">Every upcoming match has a full squad.</p>'}`;
    },
  };

  // ---------- staff: weekly slots ----------
  let slotDay = 1;
  const slots = {
    async load() {
      const { slots: all } = await api('/api/slots');
      const count = (d) => all.filter((s) => s.weekday === d).length;
      const day = all.filter((s) => s.weekday === slotDay);
      const items = day.map((s) => `<li class="item"><div class="main"><b>${esc(range(s.start, s.end))}</b><span class="sub">${esc(s.label) || 'No name'}</span></div>
        <div class="acts"><button class="btn small" data-act="edit" type="button">Edit</button><button class="btn danger small" data-act="del" data-id="${s.id}" type="button">Delete</button></div>
        <form class="grid-form" data-form="edit" data-id="${s.id}" style="flex:1 1 100%" hidden novalidate>
          <label class="f">Slot name<input name="label" maxlength="40" value="${esc(s.label)}"></label>
          <label class="f">Starts<input name="start" type="time" value="${esc(s.start)}" required></label>
          <label class="f">Ends<input name="end" type="time" value="${esc(s.end === '24:00' ? '00:00' : s.end)}" required></label>
          <button class="btn primary" type="submit">Save</button>
        </form></li>`).join('');
      const dayChecks = (name, checked) => `<div class="checks">${WEEK_ORDER.map((d) => `<label><input type="checkbox" name="${name}" value="${d}"${checked(d) ? ' checked' : ''}>${WEEKDAYS[d].slice(0, 3)}</label>`).join('')}</div>`;
      return `<h2>Slots</h2>
        <p class="hint">Slots repeat every week on their day, for all future dates, until you change them. Bookings already made keep their times.</p>
        <div class="chooser">${WEEK_ORDER.map((d) => `<button type="button" data-day="${d}" aria-pressed="${d === slotDay}">${WEEKDAYS[d].slice(0, 3)} (${count(d)})</button>`).join('')}</div>
        <h3>${WEEKDAYS[slotDay]} slots</h3>
        ${items ? `<ul class="list">${items}</ul>` : `<p class="empty-note">No slots on ${WEEKDAYS[slotDay]} yet.</p>`}
        <form class="card stack-gap" data-form="add" style="margin-top:20px" novalidate>
          <h3 style="margin:0">Add a slot</h3>
          <div class="grid-form">
            <label class="f">Slot name (optional)<input name="label" maxlength="40" placeholder="Morning"></label>
            <label class="f">Starts<input name="start" type="time" required></label>
            <label class="f">Ends<input name="end" type="time" required></label>
          </div>
          <div><p class="hint" style="margin:0 0 6px">On these days <button class="btn small" type="button" data-act="all">Every day</button></p>${dayChecks('days', (d) => d === slotDay)}</div>
          <button class="btn primary" type="submit">Add slot</button>
        </form>
        ${count(slotDay) ? `<form class="card stack-gap" data-form="copy" style="margin-top:16px" novalidate>
          <h3 style="margin:0">Copy ${WEEKDAYS[slotDay]}'s slots to other days</h3>
          <p class="hint" style="margin:0">This replaces the slots on the days you choose.</p>
          ${dayChecks('to', () => false).replace(`value="${slotDay}"`, `value="${slotDay}" disabled`)}
          <button class="btn" type="submit">Copy slots</button>
        </form>` : ''}`;
    },
    bind() {
      panel.onclick = (e) => {
        const d = e.target.closest('[data-day]');
        if (d) { slotDay = Number(d.dataset.day); return refresh(); }
        const ed = e.target.closest('[data-act="edit"]');
        if (ed) { const f = ed.closest('.item').querySelector('form'); f.hidden = !f.hidden; return; }
        if (e.target.closest('[data-act="all"]')) { panel.querySelectorAll('input[name="days"]').forEach((c) => (c.checked = true)); return; }
        const del = e.target.closest('[data-act="del"]');
        if (del && confirm('Delete this slot from every future week?')) run(del, async () => { await api(`/api/slots/${del.dataset.id}`, { method: 'DELETE' }); toast('Slot deleted'); refresh(); });
      };
      panel.onsubmit = (e) => {
        e.preventDefault();
        const form = e.target, btn = form.querySelector('button[type="submit"]'), kind = form.dataset.form;
        const f = fields(form);
        if (kind === 'edit') return run(btn, async () => { await api(`/api/slots/${form.dataset.id}`, { method: 'PUT', body: f }); toast('Slot saved'); refresh(); });
        if (kind === 'add') {
          const weekdays = [...form.querySelectorAll('input[name="days"]:checked')].map((c) => Number(c.value));
          return run(btn, async () => { await api('/api/slots', { method: 'POST', body: { ...f, weekdays } }); toast('Slot added'); refresh(); });
        }
        if (kind === 'copy') {
          const to = [...form.querySelectorAll('input[name="to"]:checked')].map((c) => Number(c.value));
          if (!to.length) return toast('Choose at least one day to copy to.', true);
          if (!confirm(`Replace the slots on ${to.map((d) => WEEKDAYS[d]).join(', ')} with ${WEEKDAYS[slotDay]}'s slots?`)) return;
          return run(btn, async () => { await api('/api/slots/copy', { method: 'POST', body: { from: slotDay, to } }); toast('Slots copied'); refresh(); });
        }
      };
    },
  };

  // ---------- staff: booking window ----------
  let win = null;
  const bookingWindow = {
    async load() {
      const s = win = await api('/api/settings');
      const n = nowIST();
      const until = s.until && s.until >= n.date ? s.until : addDays(n.date, 13);
      const later = s.state === 'scheduled' ? toLocalInput(s.open_at) : `${addDays(n.date, 1)}T09:00`;
      const word = { open: 'Open', scheduled: 'Scheduled', closed: 'Stopped', ended: 'Ended' }[s.state];
      const cls = { open: '', scheduled: 'wait', closed: 'bad', ended: 'bad' }[s.state];
      const longDay = (d) => fmtDay(d, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
      return `<h2>Booking window</h2>
        <div class="status-card ${cls}">
          <span class="state-word">Booking is ${word.toLowerCase()}</span>
          <span>${s.state === 'open' ? `Captains can book dates up to ${esc(longDay(s.until))}.`
            : s.state === 'scheduled' ? `Opens on ${esc(fmtMoment(s.open_at))}${s.until ? `, for dates up to ${esc(longDay(s.until))}` : ''}. Captains cannot book until then.`
            : s.state === 'ended' ? 'The last bookable date has passed. Captains cannot book.'
            : 'Captains cannot book right now.'}</span>
          <span>Each team can hold ${s.per_team} upcoming ${s.per_team === 1 ? 'booking' : 'bookings'} at a time. Cancellations close ${s.cancel_hours} h before each match. Squads are due before the start and can be changed until ${s.squad_hours} h after the match.</span>
        </div>
        <div class="win-actions">
          <button class="btn primary" type="button" data-act="show" data-target="start"${s.state === 'open' ? ' disabled' : ''}>Start booking now</button>
          <button class="btn danger" type="button" data-act="stop"${s.state === 'closed' ? ' disabled' : ''}>Stop booking</button>
          <button class="btn" type="button" data-act="show" data-target="schedule">Schedule booking</button>
        </div>
        <form class="card stack-gap win-form" data-form="start" hidden novalidate>
          <h3 style="margin:0">Start booking now</h3>
          <p class="hint" style="margin:0">Captains can book straight away.</p>
          <label class="f">Teams can book dates up to and including<input name="until" type="date" min="${esc(n.date)}" value="${esc(until)}" required></label>
          <button class="btn primary" type="submit">Start booking now</button>
        </form>
        <form class="card stack-gap win-form" data-form="schedule" hidden novalidate>
          <h3 style="margin:0">Schedule booking</h3>
          ${s.state === 'open' ? '<p class="notice wait" style="margin:0">Booking is open right now. Scheduling stops it straight away, and it opens again at the time you pick.</p>' : ''}
          <label class="f">Booking opens at (India time)<input name="open_at" type="datetime-local" value="${esc(later)}" required></label>
          <label class="f">Teams can book dates up to and including<input name="until" type="date" min="${esc(n.date)}" value="${esc(until)}" required></label>
          <button class="btn primary" type="submit">Schedule booking</button>
        </form>
        <form class="card stack-gap" data-form="limits" novalidate>
          <h3 style="margin:0">Limits</h3>
          <p class="hint" style="margin:0">Change these any time, including while booking is open. Lowering a number does not cancel bookings teams already have. Admins can always remove teams or edit squads, whatever these say.</p>
          <div class="grid-form">
            <label class="f">Slots per team (upcoming bookings each team can hold)<input name="per_team" type="number" min="1" max="50" step="1" value="${s.per_team}" required></label>
            <label class="f">Teams can book dates up to and including<input name="until" type="date" min="${esc(n.date)}" value="${esc(until)}" required></label>
            <label class="f">Captains can cancel until (hours before the match)<input name="cancel_hours" type="number" min="0" max="336" step="1" value="${s.cancel_hours}" required></label>
            <label class="f">Captains can still change squads for (hours after the match ends)<input name="squad_hours" type="number" min="0" max="336" step="1" value="${s.squad_hours}" required></label>
          </div>
          <button class="btn primary" type="submit">Save limits</button>
        </form>`;
    },
    bind() {
      const put = (body, msg) => api('/api/settings', { method: 'PUT', body }).then(() => { toast(msg); refresh(); });
      panel.onclick = (e) => {
        const show = e.target.closest('[data-act="show"]');
        if (show) {
          panel.querySelectorAll('.win-form').forEach((f) => (f.hidden = f.dataset.form !== show.dataset.target || !f.hidden));
          const f = panel.querySelector(`.win-form[data-form="${show.dataset.target}"]`);
          if (!f.hidden) f.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          return;
        }
        const stop = e.target.closest('[data-act="stop"]');
        if (stop && confirm('Stop booking now? Captains will not be able to book until you start or schedule booking again. Bookings already made stay as they are.')) {
          run(stop, () => put({ mode: 'closed' }, 'Booking stopped'));
        }
      };
      panel.onsubmit = (e) => {
        e.preventDefault();
        const form = e.target, f = fields(form), btn = form.querySelector('button[type="submit"]');
        if (form.dataset.form === 'start') return run(btn, () => put({ mode: 'now', until: f.until }, 'Booking is open'));
        if (form.dataset.form === 'schedule') {
          if (!f.open_at) return toast('Please pick when booking opens.', true);
          if (win && win.state === 'open' && !confirm('Booking is open right now. Scheduling stops it straight away until the time you picked. Continue?')) return;
          return run(btn, () => put({ mode: 'later', open_at: f.open_at, until: f.until }, 'Booking scheduled'));
        }
        if (form.dataset.form === 'limits') return run(btn, () => put({ mode: 'keep', per_team: Number(f.per_team), until: f.until, cancel_hours: Number(f.cancel_hours), squad_hours: Number(f.squad_hours) }, 'Limits saved'));
      };
    },
  };

  // ---------- staff: captains ----------
  const captains = {
    async load() {
      const { users } = await api('/api/users');
      const caps = users.filter((u) => u.role === 'captain');
      const items = caps.map((c) => `<li class="item"><div class="main"><b>${esc(c.team || '(no team name)')}${c.ban_reason ? '<span class="badge">Banned</span>' : ''}</b>
        <span class="sub">Username: ${esc(c.username)}${c.phone ? ' · ' + esc(c.phone) : ''}</span></div>
        <div class="acts">
          <button class="btn small" data-act="pw" data-id="${c.id}" data-name="${esc(c.username)}" type="button">New password</button>
          <button class="btn small" data-act="team" data-id="${c.id}" data-team="${esc(c.team)}" type="button">Rename team</button>
          ${c.ban_reason ? '' : `<button class="btn small" data-act="ban" data-id="${c.id}" data-name="${esc(c.team || c.username)}" type="button">Ban</button>`}
          <button class="btn danger small" data-act="del" data-id="${c.id}" data-name="${esc(c.username)}" type="button">Delete</button>
        </div></li>`).join('');
      return `<h2>Captains</h2><p class="hint">Create a login for each team captain. Captains can book slots for their team.</p>
        <form class="card stack-gap" data-form="create" novalidate>
          <h3 style="margin:0">New captain login</h3>
          <div class="grid-form">
            <label class="f">Team name<input name="team" maxlength="60" required></label>
            <label class="f">Username<input name="username" autocapitalize="none" spellcheck="false" maxlength="32" required></label>
            <label class="f">Password<input name="password" type="text" autocomplete="off" minlength="4" required></label>
            <label class="f">Phone (optional)<input name="phone" type="tel" maxlength="20"></label>
          </div>
          <button class="btn primary" type="submit">Create captain login</button>
        </form>
        <h3>All captains (${caps.length})</h3>
        ${items ? `<ul class="list">${items}</ul>` : '<p class="empty-note">No captains yet.</p>'}`;
    },
    bind() {
      panel.onsubmit = (e) => {
        e.preventDefault();
        const f = fields(e.target);
        run(e.target.querySelector('button'), async () => {
          await api('/api/users', { method: 'POST', body: { ...f, role: 'captain' } });
          toast(`Captain login created for ${f.team}`); refresh();
        });
      };
      panel.onclick = (e) => usersClick(e, 'captain');
    },
  };

  // Shared buttons on the captain and admin lists.
  function usersClick(e) {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const { act, id, name } = btn.dataset;
    if (act === 'pw') {
      const pw = prompt(`New password for ${name} (at least 4 characters):`);
      if (pw === null) return;
      return run(btn, async () => { await api(`/api/users/${id}`, { method: 'PUT', body: { password: pw } }); toast(`Password changed for ${name}`); });
    }
    if (act === 'team') {
      const team = prompt('New team name:', btn.dataset.team || '');
      if (team === null) return;
      return run(btn, async () => { await api(`/api/users/${id}`, { method: 'PUT', body: { team } }); toast('Team renamed'); refresh(); });
    }
    if (act === 'ban') {
      const reason = prompt(`Why is ${name} being banned?`);
      if (reason === null) return;
      return run(btn, async () => { await api('/api/bans', { method: 'POST', body: { user_id: Number(id), reason } }); toast(`${name} banned`); refresh(); });
    }
    if (act === 'del' && confirm(`Delete the login for ${name}? Their existing bookings stay on the schedule.`)) {
      return run(btn, async () => { await api(`/api/users/${id}`, { method: 'DELETE' }); toast('Login deleted'); refresh(); });
    }
  }

  // ---------- staff: bans ----------
  const bans = {
    async load() {
      const [{ bans: list }, { users }] = await Promise.all([api('/api/bans'), api('/api/users')]);
      const caps = users.filter((u) => u.role === 'captain' && !u.ban_reason);
      const items = list.map((b) => `<li class="item"><div class="main"><b>${esc(b.name)}${b.user_id ? ' <span class="sub">(captain login)</span>' : ''}</b>
        <span class="sub">Reason: ${esc(b.reason)}</span>
        <span class="sub" style="display:block">Banned${b.banned_by ? ' by ' + esc(b.banned_by) : ''} on ${esc(new Date(b.created_at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }))}</span></div>
        <div class="acts"><button class="btn small" data-act="unban" data-id="${b.id}" type="button">Unban</button></div></li>`).join('');
      return `<h2>Bans</h2><p class="hint">A banned captain can still log in but cannot book. You can also keep a list of banned players by name.</p>
        <form class="card stack-gap" data-form="ban" novalidate>
          <h3 style="margin:0">Ban a team or player</h3>
          <div class="grid-form">
            <label class="f">Captain's team<select name="user_id"><option value="">A player (type the name below)</option>${caps.map((c) => `<option value="${c.id}">${esc(c.team || c.username)} (${esc(c.username)})</option>`).join('')}</select></label>
            <label class="f">Player's name (if not a captain)<input name="name" maxlength="60"></label>
          </div>
          <label class="f">Reason<textarea name="reason" maxlength="300" required></textarea></label>
          <button class="btn primary" type="submit">Ban</button>
        </form>
        <h3>Banned (${list.length})</h3>
        ${items ? `<ul class="list">${items}</ul>` : '<p class="empty-note">Nobody is banned.</p>'}`;
    },
    bind() {
      panel.onsubmit = (e) => {
        e.preventDefault();
        const f = fields(e.target);
        if (!f.user_id && !f.name.trim()) return toast("Choose a captain's team or type a player's name.", true);
        run(e.target.querySelector('button'), async () => {
          await api('/api/bans', { method: 'POST', body: { user_id: f.user_id ? Number(f.user_id) : undefined, name: f.name, reason: f.reason } });
          toast('Banned'); refresh();
        });
      };
      panel.onclick = (e) => {
        const btn = e.target.closest('[data-act="unban"]');
        if (btn && confirm('Lift this ban?')) run(btn, async () => { await api(`/api/bans/${btn.dataset.id}`, { method: 'DELETE' }); toast('Ban lifted'); refresh(); });
      };
    },
  };

  // ---------- CEO: admins ----------
  const admins = {
    async load() {
      const { users } = await api('/api/users');
      const list = users.filter((u) => u.role === 'admin');
      const items = list.map((a) => `<li class="item"><div class="main"><b>${esc(a.username)}</b><span class="sub">Admin</span></div>
        <div class="acts"><button class="btn small" data-act="pw" data-id="${a.id}" data-name="${esc(a.username)}" type="button">New password</button>
        <button class="btn danger small" data-act="del" data-id="${a.id}" data-name="${esc(a.username)}" type="button">Delete</button></div></li>`).join('');
      return `<h2>Admins</h2><p class="hint">Only the CEO can see this. Admins can do everything except manage other admins.</p>
        <form class="card stack-gap" data-form="create" novalidate>
          <h3 style="margin:0">New admin</h3>
          <div class="grid-form">
            <label class="f">Username<input name="username" autocapitalize="none" spellcheck="false" maxlength="32" required></label>
            <label class="f">Password<input name="password" type="text" autocomplete="off" minlength="4" required></label>
          </div>
          <button class="btn primary" type="submit">Create admin</button>
        </form>
        <h3>All admins (${list.length})</h3>
        ${items ? `<ul class="list">${items}</ul>` : '<p class="empty-note">No admins yet.</p>'}`;
    },
    bind() {
      panel.onsubmit = (e) => {
        e.preventDefault();
        const f = fields(e.target);
        run(e.target.querySelector('button'), async () => { await api('/api/users', { method: 'POST', body: { ...f, role: 'admin' } }); toast(`Admin ${f.username} created`); refresh(); });
      };
      panel.onclick = (e) => usersClick(e);
    },
  };

  const VIEWS = { book, mine, account, bookings, squads, slots, window: bookingWindow, captains, bans, admins };

  addEventListener('hashchange', () => { if (me) show(); });
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  $('logout').addEventListener('click', () => run($('logout'), async () => { await api('/api/logout', { method: 'POST' }); location.replace('/login'); }));

  (async () => {
    try {
      const r = await api('/api/me');
      if (!r.user) return location.replace('/login');
      me = r.user; myBan = r.ban;
      $('who').innerHTML = `${esc(me.username)}<span class="role">${ROLE[me.role]}</span>${me.team ? ` · ${esc(me.team)}` : ''}`;
      show();
    } catch (e) {
      panel.innerHTML = `<p class="notice bad">${esc(e.message)}</p>`;
    }
  })();
}
