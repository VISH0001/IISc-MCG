// Dashboard after logging in. What you see depends on your role: CEO, admin or captain.
{
  const { esc, range, fmtDay, fmtMoment, WEEKDAYS, nowIST, toLocalInput, api, toast, bookingLine, addDays, matchText, banLine, shortDay } = MCG;
  const $ = (id) => document.getElementById(id);
  const panel = $('panel');
  let me = null, myBan = null, seq = 0, timer = null;

  const TABS = MCG.TABS;
  const ROLE = { ceo: 'Main admin', admin: 'Admin', captain: 'Captain' };
  const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0]; // Monday first

  const tabs = () => TABS[me.role];
  const current = () => { const h = location.hash.slice(1); return tabs().some(([k]) => k === h) ? h : tabs()[0][0]; };
  const fields = (form) => Object.fromEntries(new FormData(form));
  const isOver = (date, start) => { const n = nowIST(); return date < n.date || (date === n.date && start <= n.hm); };
  const matchUrl = (date, start) => `/match?date=${encodeURIComponent(date)}&start=${encodeURIComponent(start)}`;
  const stamp = (ms) => new Date(ms).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  const dayTime = (date, start, end) => `${fmtDay(date, { weekday: 'short', day: 'numeric', month: 'short' })}, ${range(start, end)}`;
  // Buttons for one of the captain's own bookings: Add / Edit / View squad, and Cancel slot while that is allowed.
  const squadLink = (b, now) => now < b.squad_deadline
    ? `<a class="btn primary small" href="${esc(matchUrl(b.date, b.start))}&squad=1">${b.squad ? 'Edit squad' : 'Add squad'}</a>`
    : `<a class="btn small" href="${esc(matchUrl(b.date, b.start))}">View squad</a>`;
  const cancelBtn = (b, now) => now < b.cancel_deadline && now < b.squad_due
    ? `<button class="btn danger small" data-act="cancel" data-id="${b.id}" type="button">Cancel slot</button>` : '';
  const cancelClick = (e) => {
    const btn = e.target.closest('[data-act="cancel"]');
    if (!btn) return false;
    if (confirm('Cancel this slot? Your place goes back to other teams and your squad is deleted.')) {
      run(btn, async () => { await api(`/api/bookings/${btn.dataset.id}`, { method: 'DELETE' }); toast('Slot cancelled'); refresh(); });
    }
    return true;
  };

  // Reminder for captains: matches that still need a squad.
  function squadBanner(list, min, serverMs) {
    const now = serverMs || Date.now();
    return list.filter((b) => b.squad < min && now < b.squad_due).map((b) =>
      `<p class="notice wait">Squad needed for ${esc(dayTime(b.date, b.start, b.end))}${b.opponent ? ` vs ${esc(b.opponent)}` : ''}: add at least ${min} players before the match starts. <a href="${esc(matchUrl(b.date, b.start))}&squad=1">Add squad →</a></p>`).join('');
  }

  // ---------- reminders on this device (browser notifications) ----------
  const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const installed = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const canPush = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const keyBytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
  async function reminderCard() {
    const head = '<h3 style="margin:0">Phone notifications on this device</h3>';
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
      <p style="margin:0">${on ? '<span class="badge ok">On</span> This device gets your alerts' : 'Get your alerts on this phone or computer, even when the site is closed'}: a reminder before each match (12 hours before a morning match, 10 hours before others), when the other team cancels, and when a slot frees up.</p>
      <div class="team-tools">${on ? '<button class="btn" data-act="push-test" type="button">Send a test notification</button><button class="btn danger" data-act="push-off" type="button">Turn off</button>' : '<button class="btn primary" data-act="push-on" type="button">Turn on notifications</button>'}</div>
      ${st.devices && !on ? `<p class="hint" style="margin:0">Notifications are on for ${st.devices} other ${st.devices === 1 ? 'device' : 'devices'} of yours.</p>` : ''}</div>`;
  }
  // Email alerts: on/off for yourself. The CEO also sees whether the site can send email, with a test button.
  async function emailCard() {
    const a = await api('/api/alerts');
    const mine = me.role === 'captain' ? `<div class="card stack-gap">
        <h3 style="margin:0">Email alerts</h3>
        ${!a.email_ready ? '<p class="hint" style="margin:0">Email alerts are not switched on for the site yet.</p>'
          : !a.email ? '<p class="hint" style="margin:0">Add your email under Your details to get email alerts.</p>'
          : `<p style="margin:0">${a.email_on ? '<span class="badge ok">On</span> ' : ''}The same alerts as the phone notifications, sent to <b>${esc(a.email)}</b>.</p>`}
        ${a.email_ready && a.email ? `<label class="tick"><input type="checkbox" data-email-on${a.email_on ? ' checked' : ''}> Send me email alerts</label>` : ''}
      </div>` : '';
    if (me.role !== 'ceo') return mine;
    const status = !a.email_ready
      ? `<p class="notice wait" style="margin:0">Not set up yet. In Cloudflare, add two secrets to the <b>mcg</b> Worker: <b>SMTP_USER</b> (the Gmail address that sends the alerts) and <b>SMTP_PASS</b> (its 16-letter app password). Then come back and send a test email.</p>`
      : `<p style="margin:0"><span class="badge ok">Set up</span> Alerts are sent from <b>${esc(a.sender)}</b>.${a.last_ok ? ` Last email sent ${esc(stamp(a.last_ok))}.` : ''}${a.waiting ? ` ${a.waiting} waiting to go out.` : ''}</p>
         ${a.last_error ? `<p class="notice bad" style="margin:0">Last problem (${esc(stamp(a.last_error.at))}): ${esc(a.last_error.error)}</p>` : ''}
         <div class="team-tools"><button class="btn" type="button" data-act="email-test">Send a test email to me</button></div>`;
    const errs = await api('/api/server-errors').then((r) => r.errors).catch(() => []);
    const problems = errs.length ? `<details class="card"><summary><b>Server problems (${errs.length})</b> <span class="sub">Send a screenshot of these if something is not working</span></summary>
        <ul class="list log" style="margin-top:10px">${errs.map((x) => `<li class="log-row"><time>${esc(stamp(x.at))}<br>ref ${x.id}</time><span><b>${esc(x.method)} ${esc(x.path)}</b>${x.user ? ` · ${esc(x.user)}` : ''}</span><span class="what" style="font-size:13px;white-space:pre-wrap">${esc(x.message.split('\n').slice(0, 4).join('\n'))}</span></li>`).join('')}</ul></details>` : '';
    return `<div class="card stack-gap"><h3 style="margin:0">Email sending</h3>${status}</div>${problems}`;
  }
  function emailClick(e) {
    const t = e.target.closest('[data-act="email-test"]');
    if (t) { run(t, async () => { const r = await api('/api/alerts/test-email', { method: 'POST' }); toast(`Test email sent to ${r.to}`); refresh(); }); return true; }
    return false;
  }
  function emailToggle(e) {
    if (!e.target.matches('[data-email-on]')) return false;
    const on = e.target.checked;
    api('/api/alerts', { method: 'POST', body: { email_on: on } }).then(() => { toast(on ? 'Email alerts on' : 'Email alerts off'); refresh(); }).catch((x) => { toast(x.message, true); e.target.checked = !on; });
    return true;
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
      toast('Notifications are on for this device'); refresh();
    });
    if (act === 'push-off') run(btn, async () => {
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = reg && await reg.pushManager.getSubscription();
      if (sub) { await api('/api/push/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } }); await sub.unsubscribe(); }
      toast('Notifications are off for this device'); refresh();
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
    panel.onclick = panel.onsubmit = panel.onchange = panel.oninput = null;
    clearInterval(timer); timer = null;
    try {
      const html = await VIEWS[cur].load();
      if (my !== seq) return; // another tab was chosen meanwhile
      panel.innerHTML = html;
      VIEWS[cur].bind && VIEWS[cur].bind();
    } catch (e) {
      if (e.status === 401) return location.replace('/login');
      if (e.status === 428) { confirmed = false; return confirmScreen(); }
      if (my === seq) panel.innerHTML = `<p class="notice bad">${esc(e.message)}</p>`;
    }
  }
  const refresh = () => show();

  // ---------- captain: book a slot ----------
  const book = {
    async load() {
      const n = nowIST();
      const [s, mine, meR] = await Promise.all([api('/api/schedule?days=62'), api(`/api/bookings?from=${addDays(n.date, -120)}&to=${addDays(n.date, 120)}`), api('/api/me')]);
      myBan = meR.ban;
      book.offset = s.server_ms - Date.now(); // difference between this phone's clock and the server's
      book.openAt = s.booking.state === 'scheduled' ? s.booking.open_at : s.booking.ext_open_at || null;
      book.limAt = s.booking.lim_at || null;
      const b = s.booking, per = s.teams_per_slot || 2;
      const inCycle = (d) => (!b.cycle_start || d >= b.cycle_start) && (!b.until || d <= b.until);
      const used = mine.bookings.filter((x) => inCycle(x.date)).length;
      const canBook = b.state === 'open' && !myBan && used < b.per_team;
      let notes = '';
      if (myBan) notes += `<p class="notice bad">Your team is ${esc(banLine(myBan).replace(/^B/, 'b'))}. You cannot book slots${myBan.until ? ' until the ban ends' : ''}. Please contact an admin.</p>`;
      notes += squadBanner(mine.bookings.filter((x) => x.date >= n.date), mine.min_squad, mine.server_ms);
      const later = (d) => !!(b.ext_from && d >= b.ext_from); // extra days of an extended cycle, not open yet
      if (b.state === 'open') notes += `<p class="notice">${esc(bookingLine(b))}${b.ext_open_at ? ' <span id="countdown"></span>' : ''} Your team can book ${b.per_team} ${b.per_team === 1 ? 'slot' : 'slots'} in this cycle and has booked ${used}.${b.lim_at && b.lim_per_team !== b.per_team ? ` From ${esc(fmtMoment(b.lim_at))}, each team can book ${b.lim_per_team} ${b.lim_per_team === 1 ? 'slot' : 'slots'}.` : ''} Each player can play ${b.player_limit} ${b.player_limit === 1 ? 'match' : 'matches'} in the cycle.</p>`;
      else if (b.state === 'scheduled') notes += `<p class="notice wait">${esc(bookingLine(b))} <span id="countdown"></span></p>`;
      else notes += `<p class="notice wait">${esc(bookingLine(b))}</p>`;
      const live = b.state === 'open' || b.state === 'scheduled';
      const firstDay = live && b.cycle_start && b.cycle_start > s.today ? b.cycle_start : s.today;
      const lastDay = live ? (b.until || s.today) : addDays(s.today, 6);
      const days = s.days.filter((d) => d.date >= firstDay && d.date <= lastDay && d.slots.length);
      const groups = days.map((d) => `${later(d.date) && d.date === days.find((x) => later(x.date)).date
        ? `<p class="notice wait">Booking for these days opens on ${esc(fmtMoment(b.ext_open_at))}.</p>` : ''}<section class="daygroup"><h3>${esc(fmtDay(d.date, { weekday: 'long', day: 'numeric', month: 'long' }))}</h3><ul class="list">${
        d.slots.map((sl) => {
          const over = isOver(d.date, sl.start), n = sl.bookings.length;
          const myB = sl.bookings.some((x) => x.captain_id === me.id) && mine.bookings.find((x) => x.date === d.date && x.start === sl.start);
          let right, cls = '';
          const link = n ? `<a class="btn small" href="${esc(matchUrl(d.date, sl.start))}">View squad</a>` : '';
          if (myB) { cls = 'mine'; right = squadLink(myB, mine.server_ms) + cancelBtn(myB, mine.server_ms); }
          else if (over) { cls = 'over'; right = `<span class="sub">Over</span>${link}`; }
          else if (n >= per) { cls = 'booked'; right = `<span class="sub">Full</span>${link}`; }
          else {
            cls = n ? 'half' : '';
            right = `${link}<button class="btn primary small" data-act="book" data-date="${esc(d.date)}" data-slot="${sl.slot_id}"${canBook && sl.slot_id && inCycle(d.date) && !later(d.date) ? '' : ' disabled'}>${n ? 'Book (play them)' : 'Book'}</button>`;
          }
          return `<li class="item ${cls}"><div class="main"><b>${esc(range(sl.start, sl.end))}</b><span class="sub">${esc(sl.label)}</span>
            <span class="match">${esc(over && !n ? 'Not booked' : matchText(sl.bookings))}</span></div><div class="acts">${right}</div></li>`;
        }).join('')}</ul></section>`).join('');
      return `<h2>Book a slot</h2>${notes}${groups || '<p class="empty-note">There are no slots to show yet.</p>'}`;
    },
    bind() {
      // Waiting for booking to open: count down, then refresh by itself the moment it opens
      // (or the moment a scheduled limit change comes in).
      if (book.openAt || book.limAt) {
        const tick = () => {
          const left = book.openAt ? book.openAt - (Date.now() + book.offset) : Infinity;
          const el = document.getElementById('countdown');
          if (left <= 0 || (book.limAt && book.limAt <= Date.now() + book.offset)) { clearInterval(timer); timer = null; return refresh(); }
          if (el && book.openAt) el.textContent = `Opens in ${MCG.leftText(left)}.`;
        };
        tick(); timer = setInterval(tick, 1000);
      }
      panel.onclick = (e) => {
        if (cancelClick(e)) return;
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
        const cancel = cancelBtn(b, now);
        return `<li class="item mine"><div class="main"><b>${esc(fmtDay(b.date, { weekday: 'long', day: 'numeric', month: 'long' }))}</b>
          <span class="sub">${esc(range(b.start, b.end))}${b.label ? ' · ' + esc(b.label) : ''}</span>
          <span class="match">${esc(b.team)} vs ${esc(b.opponent || 'Open (waiting for an opponent)')}</span>${squadLine}</div>
          <div class="acts">${squadLink(b, now)}${cancel}</div></li>`;
      }).join('');
      const card = (await reminderCard().catch(() => '')) + (await emailCard().catch(() => ''));
      return `<h2>My bookings</h2><p class="hint">Your team's upcoming matches. Add your squad (at least ${min} players) before each match starts.</p>
        ${squadBanner(r.bookings, min, now)}<div class="stack-gap">${card}</div><div style="height:16px"></div>
        ${items ? `<ul class="list">${items}</ul>` : '<p class="empty-note">You have no upcoming bookings. Go to <a href="#book">Book a slot</a>.</p>'}`;
    },
    bind() {
      panel.onchange = (e) => { emailToggle(e); };
      panel.onclick = (e) => {
        if (pushClick(e)) return;
        cancelClick(e);
      };
    },
  };

  // ---------- everyone: your details ----------
  // The email is how you log in, so it is shown but not changed here. Admins and the main admin: name and mobile
  // (asked on an admin's first login). Captains: their player details, as on the sign-up form.
  let myPlayer = null;
  const mailLine = (u) => `<label class="f">Email (you log in with this)<input type="email" value="${esc(u.email)}" readonly></label>`;
  const detailFields = (u) => myPlayer
    ? `${MCG.playerFields(MCG.depts || [], myPlayer)}`
    : `<div class="grid-form">
      <label class="f">Your full name<input name="name" maxlength="60" autocomplete="name" value="${esc(u.name)}" required></label>
      ${mailLine(u)}
      <label class="f">Mobile number<input name="phone" type="tel" inputmode="tel" autocomplete="tel" maxlength="16" placeholder="10 digits" value="${esc(u.phone)}" required></label>
    </div>`;
  // The player form's email box: the login email, not changeable.
  const lockEmail = (form) => {
    const em = form.querySelector('input[name="email"]');
    if (em) { em.value = me.email; em.readOnly = true; }
  };
  async function submitDetails(form) {
    let body;
    if (myPlayer) body = await MCG.readPlayer(form);
    else {
      const f = fields(form);
      if (!f.name.trim() || !f.phone.trim()) throw new Error('Please fill in your name and mobile number.');
      body = { name: f.name, phone: f.phone };
    }
    const r = await api('/api/me/profile', { method: 'POST', body });
    if (r.member_pending) toast('Saved. Your Gymkhana membership is waiting for an admin\'s approval.');
    me = r.user;
    if (myPlayer) myPlayer = (await api('/api/me')).player || myPlayer;
    drawWho();
    return true;
  }
  function confirmScreen() {
    $('tabs').innerHTML = '';
    panel.innerHTML = `<form class="card stack-gap confirm-card" data-form="confirm" novalidate>
        <h2 style="margin:0">Welcome! Add your details</h2>
        ${detailFields(me)}
        <button class="btn primary" type="submit">Save and continue</button>
      </form>`;
    const form = panel.querySelector('form');
    lockEmail(form);
    panel.onchange = (e) => { if (e.target.name === 'designation') MCG.designationChanged(e.target.form); };
    panel.onsubmit = (e) => {
      e.preventDefault();
      run(form.querySelector('button[type="submit"]'), async () => { if (await submitDetails(form)) { confirmed = true; toast('Details saved'); show(); } });
    };
    panel.querySelector('input[name="name"]').focus();
  }

  // ---------- everyone: account ----------
  const account = {
    async load() {
      if (myPlayer) MCG.depts = await MCG.departments(true).catch(() => MCG.depts || []);
      return `<h2>Account</h2>
        <p class="hint">Logged in as <b>${esc(me.name || me.email)}</b> (${ROLE[me.role]})${me.team ? ` · Team: ${esc(me.team)}` : ''}</p>
        <form class="card stack-gap" data-form="details" style="max-width:640px" novalidate>
          <h3 style="margin:0">${myPlayer ? 'Your player details' : 'Your details'}</h3>
          ${me.role === 'captain' ? `<p class="hint" style="margin:0">Your name, mobile and email are shown on the public <a href="/captains">Teams' Captains</a> page. To change your team's name, ask an admin.</p>` : ''}
          ${detailFields(me)}
          <button class="btn primary" type="submit">Save details</button>
        </form>
        ${me.role === 'ceo' ? `<form class="card stack-gap" data-form="password" style="max-width:640px;margin-top:16px" novalidate>
          <h3 style="margin:0">Your backup password</h3>
          <p class="hint" style="margin:0">You normally log in with a code sent to your email. If the site cannot send email, you can log in with this password instead.</p>
          <label class="f">Current password<input name="current" type="password" autocomplete="current-password" required></label>
          <label class="f">New password<input name="next" type="password" autocomplete="new-password" minlength="4" required></label>
          <label class="f">New password again<input name="again" type="password" autocomplete="new-password" required></label>
          <button class="btn primary" type="submit">Change password</button>
        </form>` : ''}
        <div class="stack-gap" style="max-width:640px;margin-top:16px">${me.role === 'captain' ? await reminderCard().catch(() => '') : ''}${await emailCard().catch(() => '')}</div>`;
    },
    bind() {
      panel.onclick = (e) => { if (!emailClick(e)) pushClick(e); };
      panel.onchange = (e) => { if (e.target.name === 'designation') MCG.designationChanged(e.target.form); else emailToggle(e); };
      const df = panel.querySelector('[data-form="details"]');
      if (df) lockEmail(df);
      panel.onsubmit = (e) => {
        e.preventDefault();
        const form = e.target, btn = form.querySelector('button[type="submit"]');
        if (form.dataset.form === 'details') return run(btn, async () => { if (await submitDetails(form)) { toast('Details saved'); refresh(); } });
        const f = fields(form);
        if (f.next.length < 4) return toast('The new password must be at least 4 characters.', true);
        if (f.next !== f.again) return toast('The two new passwords do not match.', true);
        run(btn, async () => { await api('/api/me/password', { method: 'POST', body: { current: f.current, next: f.next } }); form.reset(); toast('Password changed'); });
      };
    },
  };

  // ---------- everyone: registered players ----------
  let playerQ = '';
  const players = {
    async load() {
      const staff = me.role !== 'captain';
      const [r, d, ma] = await Promise.all([api('/api/players'), staff ? api('/api/departments') : { departments: [] }, staff ? api('/api/players/member-approvals') : { players: [] }]);
      const depts = d.departments;
      // Memberships captains uploaded, waiting for an admin to check the PDF and the end date.
      const approvals = ma.players.map((x) => `<li class="item" data-mem="${x.id}"><div class="main"><b>${esc(x.name)}</b> <span class="sub">${esc(x.department)}</span>
          <span class="sub" style="display:block">Uploaded by ${esc(x.uploaded_by || 'a captain')} ${esc(stamp(x.member_pending_at))} · <a href="/api/players/${x.id}/membership?pending=1" target="_blank" rel="noopener">View the PDF</a></span>
          ${x.member_doc && x.member_until ? `<span class="sub" style="display:block">Approved membership on file: valid until ${esc(MCG.shortDay(x.member_until))}</span>` : ''}
          <label class="f" style="margin-top:6px">Valid until (check against the PDF)<input type="date" data-mem-until value="${esc(x.member_pending_until || '')}"></label></div>
          <div class="acts"><button class="btn small primary" type="button" data-act="mem-approve" data-name="${esc(x.name)}">Approve</button><button class="btn small danger" type="button" data-act="mem-decline">Decline</button></div>
          <div class="stack-gap" data-mem-decline style="flex:1 1 100%" hidden><label class="f">Reason for declining<input maxlength="300" data-mem-why placeholder="For example: This is an ID card, not the Gymkhana membership."></label>
            <div class="team-tools"><button class="btn small danger" type="button" data-act="mem-decline-send" data-name="${esc(x.name)}">Decline the upload</button></div></div></li>`).join('');
      const approveBox = approvals ? `<h2>Gymkhana memberships to approve (${ma.players.length})</h2><p class="hint">Captains uploaded these. Open each PDF, check that it is the Gymkhana membership (not an ID card or appointment letter) and that the end date is right (correct it if needed), then approve or decline.</p><ul class="list">${approvals}</ul>` : '';
      players.list = r.players;
      const L = r.player_limit;
      const cyc = r.cycle.from && r.cycle.to ? ` (${shortDay(r.cycle.from)} to ${shortDay(r.cycle.to)})` : '';
      const deptBox = staff ? `<details class="card dept-card"${depts.length ? '' : ' open'}><summary><b>Departments (${depts.length})</b> <span class="sub">The list captains choose from when registering a player</span></summary>
          <form class="stack-gap" data-form="depts" style="margin-top:12px" novalidate>
            <label class="f">Add departments, one per line<textarea name="names" rows="4" placeholder="Computer Science and Automation\nElectrical Communication Engineering"></textarea></label>
            <button class="btn primary" type="submit">Add</button>
          </form>
          ${depts.length ? `<ul class="dept-list">${depts.map((d) => `<li>${esc(d.name)} <button class="x" type="button" data-act="dept-del" data-id="${d.id}" data-name="${esc(d.name)}" aria-label="Remove ${esc(d.name)}">✕</button></li>`).join('')}</ul>` : '<p class="notice wait" style="margin:12px 0 0">Add the departments first. Captains cannot register players until there is at least one.</p>'}
        </details>` : '';
      return `${approveBox}<h2>Players</h2>
        ${staff ? `<p class="hint">Every registered player. Captains build squads from this list. Each player can play ${L} ${L === 1 ? 'match' : 'matches'} in the current booking cycle${esc(cyc)}; a cancelled booking or a player taken out of a squad frees that match up again.</p>` : ''}
        ${deptBox}
        <div class="toolbar">
          <label class="f grow">Search by name or department<input type="search" data-q value="${esc(playerQ)}" placeholder="Type to filter" autocomplete="off"></label>
          <button class="btn primary" type="button" data-act="reg-open">Register a player</button>
          ${me.role === 'ceo' ? '<button class="btn" type="button" data-act="imp-open">Import from Excel</button>' : ''}
        </div>
        <div data-imp></div>
        <div data-reg></div>
        <p class="hint" data-shown></p>
        <ul class="list" data-players></ul>`;
    },
    draw() {
      const staff = me.role !== 'captain';
      const q = playerQ.trim().toLowerCase();
      const list = players.list.filter((p) => !q || `${p.name} ${p.department}`.toLowerCase().includes(q));
      panel.querySelector('[data-shown]').textContent = `${list.length} of ${players.list.length} players`;
      panel.querySelector('[data-players]').innerHTML = list.slice(0, 300).map((p) => `<li class="item${p.ban ? ' over-due' : ''}" data-pid="${p.id}"><div class="main">
          <b>${esc(p.name)}${p.ban ? '<span class="badge">Banned</span>' : ''}</b>
          <span class="sub">${esc(p.department)}</span>
          <span class="sub" style="display:block"><a href="mailto:${esc(p.email)}">${esc(p.email)}</a> · <a href="tel:${esc(p.phone)}">${esc(p.phone)}</a></span>
          <span class="sub" style="display:block">${esc(MCG.designationName(p) || 'Designation not set')}${staff && p.id_number ? ` · ${p.id_type === 'sr' ? 'SR No.' : 'Membership No.'}: ${esc(p.id_number)}` : ''}</span>
          ${p.designation === 'ra' && (staff || !p.member_ok) ? `<span class="sub" style="display:block">Gymkhana membership: ${p.member_ok ? `valid until ${esc(MCG.shortDay(p.member_until))}` : `<b style="display:inline;font-size:inherit;color:var(--red)">${p.member_doc ? `ended ${esc(MCG.shortDay(p.member_until))}, needs updating` : 'needs updating'}</b>`}${staff && p.member_doc ? ` · <a href="/api/players/${p.id}/membership" target="_blank" rel="noopener">View PDF</a>` : ''}</span>` : ''}
          ${p.designation === 'ra' && p.member_pending ? `<span class="sub" style="display:block">New membership upload waiting for an admin's approval${staff && p.member_pending_until ? ` (valid until ${esc(MCG.shortDay(p.member_pending_until))}, as entered)` : ''}</span>` : ''}
          ${p.designation === 'ra' && !p.member_pending && p.member_declined ? `<span class="sub" style="display:block">Membership not accepted: ${esc(p.member_declined)}</span>` : ''}
          ${p.needs_verify ? `<span class="sub" style="display:block"><b style="display:inline;font-size:inherit;color:var(--red)">Profile needs to be confirmed by the player</b> before they can be added to a squad</span>`
            : staff && (p.designation === 'student' || p.designation === 'ra') ? `<span class="sub" style="display:block">Profile: ${p.verified_until ? `confirmed by the player, until ${esc(MCG.shortDay(p.verified_until))}` : 'not confirmed by the player yet'}</span>` : ''}
          ${staff ? `<span class="sub" style="display:block">Added by ${esc(p.added_by || 'unknown')}${p.added_role ? ` (${esc(ROLE[p.added_role] || p.added_role)})` : ''}${p.created_at ? `, ${esc(stamp(p.created_at))}` : ''}${p.edits ? ` · edited ${p.edits} ${p.edits === 1 ? 'time' : 'times'}` : ''}</span>` : ''}
          <span class="sub" style="display:block">Matches this cycle: <b style="display:inline;font-size:inherit">${p.played}</b></span>
          ${p.ban ? `<span class="sub ban-line">${esc(banLine(p.ban))}</span>` : ''}</div>
          ${staff ? `<div class="acts"><button class="btn small" type="button" data-act="p-matches">Matches</button>${p.needs_verify ? '<button class="btn small primary" type="button" data-act="p-verify">Update profile</button>' : ''}${p.designation === 'ra' ? '<button class="btn small" type="button" data-act="p-member">Update membership</button>' : ''}${p.member_doc || p.member_pending ? '<button class="btn small danger" type="button" data-act="p-mem-rm">Remove membership</button>' : ''}<button class="btn small" type="button" data-act="p-hist">History</button><button class="btn small" type="button" data-act="p-edit">Edit</button>${p.ban ? '' : '<button class="btn small" type="button" data-act="p-ban">Ban</button>'}<button class="btn danger small" type="button" data-act="p-del" data-name="${esc(p.name)}">Delete</button></div>
          <div class="p-form" style="flex:1 1 100%" hidden></div>` : `<div class="acts"><button class="btn small" type="button" data-act="p-matches">Matches</button>${p.needs_verify ? '<button class="btn small primary" type="button" data-act="p-verify">Update profile</button>' : ''}${p.designation === 'ra' ? '<button class="btn small" type="button" data-act="p-member">Update membership</button>' : ''}</div><div class="p-form" style="flex:1 1 100%" hidden></div>`}</li>`).join('')
        || `<li class="empty-note">${players.list.length ? 'No player matches your search.' : 'No players registered yet.'}</li>`;
      if (list.length > 300) panel.querySelector('[data-shown]').textContent += ' (showing the first 300: search to narrow down)';
    },
    bind() {
      players.draw();
      panel.oninput = (e) => { if (e.target.matches('[data-q]')) { playerQ = e.target.value; players.draw(); } };
      panel.onchange = (e) => {
        if (e.target.name === 'designation') MCG.designationChanged(e.target.form);
        if (e.target.matches('[data-imp-file]')) importFile(e.target.files[0]);
        if (e.target.matches('[data-imp-depts]') && imp.rows) importRun(true).catch((x) => toast(x.message, true));
      };
      panel.onclick = async (e) => {
        const b = e.target.closest('[data-act]');
        if (!b) return;
        const act = b.dataset.act, item = b.closest('[data-pid]'), p = item && players.list.find((x) => String(x.id) === item.dataset.pid);
        if (act === 'reg-open') { try { panel.querySelector('[data-reg]').innerHTML = await MCG.registerForm(); panel.querySelector('[data-reg] input').focus(); } catch (x) { toast(x.message, true); } return; }
        if (act === 'imp-open') { importCard(); return; }
        if (act === 'imp-close') { panel.querySelector('[data-imp]').innerHTML = ''; return; }
        if (act === 'imp-go') return run(b, () => importRun(false));
        if (act === 'reg-close') { b.closest('[data-reg], .p-form').innerHTML = ''; return; }
        if (act === 'dept-del') {
          if (confirm(`Remove ${b.dataset.name} from the list? Players already registered keep it.`)) run(b, async () => { await api(`/api/departments/${b.dataset.id}`, { method: 'DELETE' }); toast('Department removed'); refresh(); });
          return;
        }
        if (act === 'p-matches') {
          const box = item.querySelector('.p-form');
          if (!box.hidden && box.dataset.kind === act) { box.hidden = true; return; }
          box.dataset.kind = act; box.hidden = false; box.innerHTML = '<p class="hint">Loading…</p>';
          try {
            const r = await api(`/api/players/${p.id}/matches`);
            const played = r.matches.filter((x) => !x.upcoming).length;
            box.innerHTML = `<div class="card"><h3 style="margin:0 0 4px">Matches of ${esc(p.name)}</h3>
              <p class="hint" style="margin:0 0 8px">${played} ${played === 1 ? 'match' : 'matches'} played${r.matches.length - played ? `, ${r.matches.length - played} coming up` : ''}. Newest first.</p>
              ${r.matches.length ? `<ul class="list">${r.matches.map((x) => `<li class="item"><div class="main">
                <b>${esc(fmtDay(x.date, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }))} · ${esc(range(x.start, x.end))}${x.upcoming ? ' <span class="badge ok">Coming up</span>' : ''}</b>
                <span class="sub">${esc(x.team)} vs ${esc(x.opponent || 'Open')} · ${x.upcoming ? "playing" : "played"} for ${esc(x.team)}${x.this_cycle ? ' · this cycle' : ''}</span></div>
                <div class="acts"><a class="btn small" href="${esc(matchUrl(x.date, x.start))}">View squad</a></div></li>`).join('')}</ul>`
                : '<p class="empty-note">Not in any squad yet.</p>'}</div>`;
          } catch (x) { box.innerHTML = `<p class="notice bad">${esc(x.message)}</p>`; }
          return;
        }
        if (act === 'p-hist') {
          const box = item.querySelector('.p-form');
          if (!box.hidden && box.dataset.kind === act) { box.hidden = true; return; }
          box.dataset.kind = act; box.hidden = false; box.innerHTML = '<p class="hint">Loading…</p>';
          try {
            const r = await api(`/api/players/${p.id}/history`);
            box.innerHTML = `<div class="card"><h3 style="margin:0 0 8px">History of ${esc(p.name)}</h3><ul class="list log">${r.entries.map((h) => `<li class="log-row">
              <time>${esc(stamp(h.at))}</time><span><b>${esc(h.who || 'unknown')}</b>${h.role ? ` <span class="role-tag">${esc(ROLE[h.role] || h.role)}</span>` : ''}</span>
              <span class="what"><b>${esc(h.action)}</b>${h.changes.map((c) => `<br>${esc(c.field)}: ${esc(c.from || '(empty)')} → ${esc(c.to || '(empty)')}`).join('')}</span></li>`).join('')}</ul></div>`;
          } catch (x) { box.innerHTML = `<p class="notice bad">${esc(x.message)}</p>`; }
          return;
        }
        if (act === 'p-verify') {
          const box = item.querySelector('.p-form');
          if (!box.hidden && box.dataset.kind === act) { box.hidden = true; return; }
          box.dataset.kind = act; box.hidden = false;
          try { box.innerHTML = await MCG.verifyForm(p); } catch (x) { box.innerHTML = `<p class="notice bad">${esc(x.message)}</p>`; }
          return;
        }
        const mi = b.closest('[data-mem]');
        if (mi && act === 'mem-approve') {
          const until = mi.querySelector('[data-mem-until]').value;
          if (!until) return toast('Please enter the date the membership ends.', true);
          return run(b, async () => { await api(`/api/players/${mi.dataset.mem}/membership/approve`, { method: 'POST', body: { until } }); toast(`${b.dataset.name}'s membership is approved`); refresh(); });
        }
        if (mi && act === 'mem-decline') { const box = mi.querySelector('[data-mem-decline]'); box.hidden = !box.hidden; if (!box.hidden) box.querySelector('input').focus(); return; }
        if (mi && act === 'mem-decline-send') {
          const why = mi.querySelector('[data-mem-why]').value.trim();
          if (why.length < 3) return toast('Please give the reason for declining.', true);
          return run(b, async () => { await api(`/api/players/${mi.dataset.mem}/membership/decline`, { method: 'POST', body: { reason: why } }); toast(`Declined ${b.dataset.name}'s membership upload`); refresh(); });
        }
        if (act === 'p-mem-rm') {
          const box = item.querySelector('.p-form');
          if (!box.hidden && box.dataset.kind === act) { box.hidden = true; return; }
          box.dataset.kind = act; box.hidden = false;
          box.innerHTML = `<form class="card stack-gap" data-form="mem-rm" data-id="${p.id}" novalidate><h3 style="margin:0">Remove ${esc(p.name)}'s membership</h3>
            <p class="hint" style="margin:0">Deletes every membership PDF saved for ${esc(p.name)} (approved or waiting). Nobody can add them to a squad until a correct Gymkhana membership is uploaded and approved.</p>
            <label class="f">Reason (captains see it)<input name="reason" maxlength="300" placeholder="For example: An ID card was uploaded, not the Gymkhana membership."></label>
            <button class="btn danger" type="submit">Remove the membership</button></form>`;
          box.querySelector('input').focus();
          return;
        }
        if (act === 'p-member') {
          const box = item.querySelector('.p-form');
          if (!box.hidden && box.dataset.kind === act) { box.hidden = true; return; }
          box.dataset.kind = act; box.hidden = false; box.innerHTML = MCG.memberForm(p);
          return;
        }
        if (act === 'p-edit' || act === 'p-ban') {
          const box = item.querySelector('.p-form');
          if (!box.hidden && box.dataset.kind === act) { box.hidden = true; return; }
          box.dataset.kind = act; box.hidden = false;
          box.innerHTML = act === 'p-edit'
            ? `<form class="card stack-gap" data-form="p-edit" data-id="${p.id}" novalidate><h3 style="margin:0">Edit ${esc(p.name)}</h3>${MCG.playerFields(await MCG.departments(), p)}<button class="btn primary" type="submit">Save player</button></form>`
            : banForm({ player_id: p.id }, p.name);
          return;
        }
        if (act === 'p-del' && confirm(`Delete ${b.dataset.name}? This is only allowed if they have never been in a squad.`)) run(b, async () => { await api(`/api/players/${p.id}`, { method: 'DELETE' }); toast('Player deleted'); refresh(); });
      };
      panel.onsubmit = (e) => {
        e.preventDefault();
        const form = e.target, btn = form.querySelector('button[type="submit"]'), kind = form.dataset.form;
        if (kind === 'register') return run(btn, async () => { if (await MCG.submitRegister(form)) refresh(); });
        if (kind === 'verify') return run(btn, async () => { if (await MCG.submitVerify(form)) refresh(); });
        if (kind === 'p-edit') return run(btn, async () => { await api(`/api/players/${form.dataset.id}`, { method: 'PUT', body: await MCG.readPlayer(form) }); toast('Player saved'); refresh(); });
        if (kind === 'member') return run(btn, async () => { await MCG.submitMember(form); refresh(); });
        if (kind === 'mem-rm') return run(btn, async () => {
          const why = form.reason.value.trim();
          if (why.length < 3) throw new Error('Please give the reason (captains see it).');
          const r = await api(`/api/players/${form.dataset.id}/membership/remove`, { method: 'POST', body: { reason: why } });
          toast(r.upcoming.length ? `Membership removed. Still in ${r.upcoming.length} upcoming ${r.upcoming.length === 1 ? 'squad' : 'squads'}: ${r.upcoming.map((x) => `${x.team} on ${MCG.shortDay(x.date)}`).join(', ')}. Take them out there if they should not play.` : 'Membership removed');
          refresh();
        });
        if (kind === 'ban') return submitBan(form, btn);
        if (kind === 'depts') return run(btn, async () => { const r = await api('/api/departments', { method: 'POST', body: { names: fields(form).names } }); toast(r.added ? `${r.added} added` : 'Already in the list'); refresh(); });
      };
    },
  };

  // ---------- CEO: import players from an Excel sheet ----------
  const imp = { rows: null, file: '' };
  function importCard() {
    imp.rows = null;
    panel.querySelector('[data-imp]').innerHTML = `<div class="card stack-gap imp-card">
      <h3 style="margin:0">Import players from Excel</h3>
      <p class="hint" style="margin:0">One player per row, with these columns: <b>Designation</b> (Student, RA / Postdoc etc., Faculty or Officer), <b>SR No. / Membership No.</b>, <b>Name</b>, <b>Department</b>, <b>IISc email</b>, <b>Mobile</b>. <a href="/players-template.xlsx" download>Download the template</a>. An .xlsx or .csv file works.</p>
      <label class="f">Choose the file<input type="file" data-imp-file accept=".xlsx,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv"></label>
      <label class="tick"><input type="checkbox" data-imp-depts> Also add departments that are not in the list yet</label>
      <div data-imp-result aria-live="polite"></div>
      <div class="team-tools"><button class="btn" type="button" data-act="imp-close">Close</button></div>
    </div>`;
  }
  async function importFile(file) {
    const box = panel.querySelector('[data-imp-result]');
    imp.rows = null;
    if (!file) { box.innerHTML = ''; return; }
    box.innerHTML = '<p class="hint" style="margin:0">Reading the file…</p>';
    try {
      const r = await MCG.readPlayers(file);
      if (!r.rows.length) throw new Error('No players found under the header row.');
      imp.rows = r.rows; imp.file = file.name + (r.sheet ? ` (sheet "${r.sheet}")` : '');
      await importRun(true);
    } catch (x) { box.innerHTML = `<p class="notice bad" style="margin:0">${esc(x.message)}</p>`; }
  }
  // check = true: only checks the rows and shows what would happen. false: adds the players.
  async function importRun(check) {
    const box = panel.querySelector('[data-imp-result]');
    const addDepts = panel.querySelector('[data-imp-depts]').checked;
    if (!check && !confirm(`Add ${imp.ready} players now?${addDepts && imp.newDepts ? ` ${imp.newDepts} new departments will be added to the list too.` : ''}`)) return;
    const r = await api('/api/players/import', { method: 'POST', body: { rows: imp.rows, check, add_departments: addDepts } });
    imp.ready = r.ready; imp.newDepts = r.new_departments.length;
    const bad = r.rows.filter((x) => !x.ok && !x.already), had = r.rows.filter((x) => x.already), noted = r.rows.filter((x) => x.ok && x.notes.length);
    const problems = bad.length ? `<details class="imp-list" open><summary><b>${bad.length} ${bad.length === 1 ? 'row has a problem' : 'rows have problems'}</b> and will be skipped</summary><ul>${bad.map((x) => `<li><b>Row ${x.line}${x.name ? ` · ${esc(x.name)}` : ''}:</b> ${esc(x.error)}</li>`).join('')}</ul></details>` : '';
    const notes = noted.length ? `<details class="imp-list"><summary>${noted.length} ${noted.length === 1 ? 'row was' : 'rows were'} adjusted</summary><ul>${noted.map((x) => `<li>Row ${x.line} · ${esc(x.name)}: ${esc(x.notes.join('; '))}</li>`).join('')}</ul></details>` : '';
    const already = had.length ? `<details class="imp-list"><summary>${had.length} already registered (left as they are)</summary><ul>${had.map((x) => `<li>Row ${x.line} · ${esc(x.error)}</li>`).join('')}</ul></details>` : '';
    const depts = r.new_departments.length ? `<p class="notice wait" style="margin:0">New departments that will be added: ${esc(r.new_departments.join(', '))}</p>` : '';
    if (check) {
      const ok = r.rows.filter((x) => x.ok);
      box.innerHTML = `<div class="stack-gap">
        <p class="notice${r.ready || !bad.length ? '' : ' bad'}" style="margin:0">${esc(imp.file)}: ${r.total} ${r.total === 1 ? 'player' : 'players'} found, <b>${r.ready} ready to add</b>${had.length ? `, ${had.length} already registered` : ''}${bad.length ? `, ${bad.length} with problems` : ''}. Nothing has been added yet.</p>
        ${problems}${notes}${already}${depts}
        ${ok.length ? `<details class="imp-list"><summary>Ready to add (${ok.length})</summary><ul>${ok.map((x) => `<li>${esc(x.name)} · ${esc(x.designation)} · ${esc(x.department)}</li>`).join('')}</ul></details>` : ''}
        ${r.ready ? `<button class="btn primary" type="button" data-act="imp-go">Add ${r.ready} ${r.ready === 1 ? 'player' : 'players'}</button>` : ''}
      </div>`;
    } else {
      imp.rows = null;
      panel.querySelector('[data-imp-file]').value = '';
      box.innerHTML = `<div class="stack-gap"><p class="notice" style="margin:0"><b>${r.added} ${r.added === 1 ? 'player' : 'players'} added.</b>${had.length ? ` ${had.length} already registered.` : ''}${bad.length ? ` ${bad.length} skipped: fix ${bad.length === 1 ? 'that row' : 'those rows'} in the sheet and import the same file again. Players already added are left as they are.` : ''}</p>${problems}</div>`;
      players.list = (await api('/api/players')).players;
      players.draw();
      toast(`${r.added} players added`);
    }
  }

  // End date of a ban. Required for players: the ban lifts by itself after it.
  const untilField = (player) => player
    ? `<label class="f">Banned up to and including (required)<input name="until" type="date" min="${esc(nowIST().date)}" required></label>
       <p class="hint" style="margin:0">The ban lifts by itself after this date. Captains can pick the player for any match after it.</p>`
    : `<label class="f">Banned up to and including (leave empty for no end date)<input name="until" type="date" min="${esc(nowIST().date)}"></label>`;
  // A small form to ban a team or a player, with a reason and an end date.
  const banForm = (target, name) => `<form class="card stack-gap" data-form="ban" data-target='${esc(JSON.stringify(target))}' novalidate>
      <h3 style="margin:0">Ban ${esc(name)}</h3>
      <label class="f">Reason (shown to admins${target.player_id ? ' and captains' : ' and to this captain'})<textarea name="reason" maxlength="300" rows="2" required></textarea></label>
      ${untilField(!!target.player_id)}
      <button class="btn primary" type="submit">Ban</button>
    </form>`;
  function submitBan(form, btn) {
    const f = fields(form);
    if (!f.reason.trim()) return toast('Please give a reason.', true);
    if (JSON.parse(form.dataset.target).player_id && !f.until) return toast('Please pick the date the ban ends.', true);
    run(btn, async () => { const r = await api('/api/bans', { method: 'POST', body: { ...JSON.parse(form.dataset.target), reason: f.reason, until: f.until || null } }); toast(bannedText(r)); refresh(); });
  }

  // ---------- staff: bookings ----------
  let bookRange = 14;
  const bookings = {
    async load() {
      const [s, u] = await Promise.all([api(`/api/schedule?days=${bookRange}`), api('/api/users')]);
      const per = s.teams_per_slot || 2;
      const caps = u.users.filter((x) => x.role === 'captain');
      const capName = Object.fromEntries(caps.map((c) => [c.id, c.name || c.email]));
      const options = '<option value="">Other team (type the name below)</option>' + caps.map((c) =>
        `<option value="${c.id}">${esc(c.team || 'Team')} (${esc(c.name || c.email)})${c.ban_reason ? ' – banned' : ''}</option>`).join('');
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
      const [r, q] = await Promise.all([api('/api/squads/pending'), api('/api/squad-requests?status=pending')]);
      // Squad changes captains asked for after their match, waiting for an admin.
      const asks = q.requests.map((x) => `<li class="item half"><div class="main"><b>${esc(x.team)} vs ${esc(x.opponent || 'Open')}</b>
          <span class="sub">${esc(dayTime(x.date, x.start, x.end))} · asked by ${esc(x.who || 'the captain')} ${esc(stamp(x.at))}</span>
          <span class="sub" style="display:block">${x.added.length ? `Add: ${esc(x.added.map((p) => p.name).join(', '))}` : ''}${x.added.length && x.removed.length ? ' · ' : ''}${x.removed.length ? `Remove: ${esc(x.removed.map((p) => p.name).join(', '))}` : ''}</span></div>
          <div class="acts"><a class="btn small primary" href="${esc(matchUrl(x.date, x.start))}&req=${x.id}">Review</a></div></li>`).join('');
      const items = r.pending.map((b) => `<li class="item half"><div class="main"><b>${esc(b.team)} vs ${esc(b.opponent || 'Open')}</b>
          <span class="sub">${esc(dayTime(b.date, b.start, b.end))} · ${b.squad ? `${b.squad} players so far` : 'no squad yet'}</span>
          <span class="sub" style="display:block">${b.captain ? `Captain ${esc(b.captain)} · ${b.devices ? `<span class="badge ok">Reminders on</span>` : '<span class="badge">Reminders off</span>'}` : 'Added by admin'}</span></div>
          <div class="acts"><a class="btn small" href="${esc(matchUrl(b.date, b.start))}">Match</a></div></li>`).join('');
      return `${asks ? `<h2>Squad changes to approve</h2><p class="hint">Captains asked for these changes after their match. Open one to approve or decline it.</p><ul class="list">${asks}</ul>` : ''}
        <h2>Squads</h2><p class="hint">Upcoming matches where a team has not added at least ${r.min_squad} players yet, soonest first. Captains who turn on reminders get them on their phone before the match. Nothing for admins to send.</p>
        ${items ? `<ul class="list">${items}</ul>` : '<p class="empty-note">Every upcoming match has a full squad.</p>'}`;
    },
  };

  // ---------- staff: weekly slots ----------
  let slotDay = 1;
  const slots = {
    async load() {
      const { slots: all, dated } = await api('/api/slots');
      const n = nowIST();
      const datedItems = dated.map((s) => `<li class="item"><div class="main"><b>${esc(fmtDay(s.date, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }))} · ${esc(range(s.start, s.end))}</b><span class="sub">${esc(s.label) || 'No name'}${s.booked ? ` · ${s.booked} ${s.booked === 1 ? 'team' : 'teams'} booked` : ''}</span></div>
        <div class="acts"><button class="btn small" data-act="edit" type="button">Edit</button><button class="btn danger small" data-act="del-date" data-id="${s.id}" data-booked="${s.booked}" type="button">Delete</button></div>
        <form class="grid-form" data-form="edit" data-id="${s.id}" style="flex:1 1 100%" hidden novalidate>
          <label class="f">Slot name<input name="label" maxlength="40" value="${esc(s.label)}"></label>
          <label class="f">Starts<input name="start" type="time" value="${esc(s.start)}" required></label>
          <label class="f">Ends<input name="end" type="time" value="${esc(s.end === '24:00' ? '00:00' : s.end)}" required></label>
          <button class="btn primary" type="submit">Save</button>
        </form></li>`).join('');
      const count = (d) => all.filter((s) => s.weekday === d).length;
      const day = all.filter((s) => s.weekday === slotDay);
      // the other days that have a slot at exactly the same time: the change can go to them too
      const sameOn = (s) => WEEK_ORDER.filter((d) => d !== slotDay && all.some((x) => x.weekday === d && x.start === s.start && x.end === s.end));
      const items = day.map((s) => { const others = sameOn(s), missing = WEEK_ORDER.filter((d) => d !== slotDay && !others.includes(d)); return `<li class="item"><div class="main"><b>${esc(range(s.start, s.end))}</b><span class="sub">${esc(s.label) || 'No name'}${others.length ? ` · also on ${others.length === 6 ? 'every other day' : others.map((d) => WEEKDAYS[d].slice(0, 3)).join(', ')}` : ''}</span></div>
        <div class="acts"><button class="btn small" data-act="edit" type="button">Edit</button><button class="btn danger small" data-act="del" data-id="${s.id}" type="button">Delete</button></div>
        <form class="grid-form" data-form="edit" data-id="${s.id}" style="flex:1 1 100%" hidden novalidate>
          <label class="f">Slot name<input name="label" maxlength="40" value="${esc(s.label)}"></label>
          <label class="f">Starts<input name="start" type="time" value="${esc(s.start)}" required></label>
          <label class="f">Ends<input name="end" type="time" value="${esc(s.end === '24:00' ? '00:00' : s.end)}" required></label>
          ${others.length ? `<div style="grid-column:1/-1"><p class="hint" style="margin:0 0 6px">Make the same change to this slot on <button class="btn small" type="button" data-act="also-all">Every day</button></p>
            <div class="checks">${others.map((d) => `<label><input type="checkbox" name="also" value="${d}">${WEEKDAYS[d].slice(0, 3)}</label>`).join('')}</div></div>` : ''}
          ${missing.length ? `<div style="grid-column:1/-1"><p class="hint" style="margin:0 0 6px">Also add this slot on days that do not have it yet <button class="btn small" type="button" data-act="add-all">All of them</button></p>
            <div class="checks">${missing.map((d) => `<label><input type="checkbox" name="addday" value="${d}">${WEEKDAYS[d].slice(0, 3)}</label>`).join('')}</div></div>` : ''}
          <button class="btn primary" type="submit">Save</button>
        </form></li>`; }).join('');
      const dayChecks = (name, checked) => `<div class="checks">${WEEK_ORDER.map((d) => `<label><input type="checkbox" name="${name}" value="${d}"${checked(d) ? ' checked' : ''}>${WEEKDAYS[d].slice(0, 3)}</label>`).join('')}</div>`;
      return `<h2>Slots</h2>
        <p class="hint">Slots repeat every week on their day until you change them. Changes count from today onwards: past dates keep the slots they had, and bookings already made keep their times.</p>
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
        <h3 style="margin-top:28px">Slots for one date only</h3>
        <p class="hint">Extra slots that happen once, on a date you pick, besides the weekly slots. They show on the schedule and can be booked like any other slot.</p>
        ${datedItems ? `<ul class="list">${datedItems}</ul>` : '<p class="empty-note">No one-date slots coming up.</p>'}
        <form class="card stack-gap" data-form="add-date" style="margin-top:16px" novalidate>
          <h3 style="margin:0">Add a slot for one date</h3>
          <div class="grid-form">
            <label class="f">Date<input name="date" type="date" min="${esc(n.date)}" required></label>
            <label class="f">Slot name (optional)<input name="label" maxlength="40" placeholder="Special match"></label>
            <label class="f">Starts<input name="start" type="time" required></label>
            <label class="f">Ends<input name="end" type="time" required></label>
          </div>
          <button class="btn primary" type="submit">Add slot for this date</button>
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
        const alsoAll = e.target.closest('[data-act="also-all"]');
        if (alsoAll) { alsoAll.closest('form').querySelectorAll('input[name="also"]').forEach((c) => (c.checked = true)); return; }
        const addAll = e.target.closest('[data-act="add-all"]');
        if (addAll) { addAll.closest('form').querySelectorAll('input[name="addday"]').forEach((c) => (c.checked = true)); return; }
        const del = e.target.closest('[data-act="del"]');
        if (del && confirm('Delete this slot from today onwards? Past dates keep it, and bookings already made stay.')) run(del, async () => { await api(`/api/slots/${del.dataset.id}`, { method: 'DELETE' }); toast('Slot deleted'); refresh(); });
        const dd = e.target.closest('[data-act="del-date"]');
        if (dd && confirm(Number(dd.dataset.booked) ? 'Delete this one-date slot? The teams already booked keep their booking.' : 'Delete this one-date slot?')) run(dd, async () => { await api(`/api/slots/${dd.dataset.id}`, { method: 'DELETE' }); toast('Slot deleted'); refresh(); });
      };
      panel.onsubmit = (e) => {
        e.preventDefault();
        const form = e.target, btn = form.querySelector('button[type="submit"]'), kind = form.dataset.form;
        const f = fields(form);
        if (kind === 'edit') {
          const weekdays = [...form.querySelectorAll('input[name="also"]:checked')].map((c) => Number(c.value));
          const add_weekdays = [...form.querySelectorAll('input[name="addday"]:checked')].map((c) => Number(c.value));
          return run(btn, async () => {
            const r = await api(`/api/slots/${form.dataset.id}`, { method: 'PUT', body: { label: f.label, start: f.start, end: f.end, weekdays, add_weekdays } });
            toast(`${r.changed > 1 ? `Slot saved on ${r.changed} days` : 'Slot saved'}${r.added ? `, and added on ${r.added} more ${r.added === 1 ? 'day' : 'days'}` : ''}`); refresh();
          });
        }
        if (kind === 'add') {
          const weekdays = [...form.querySelectorAll('input[name="days"]:checked')].map((c) => Number(c.value));
          return run(btn, async () => { await api('/api/slots', { method: 'POST', body: { ...f, weekdays } }); toast('Slot added'); refresh(); });
        }
        if (kind === 'add-date') {
          if (!f.date) return toast('Please pick the date.', true);
          return run(btn, async () => { await api('/api/slots', { method: 'POST', body: { date: f.date, label: f.label, start: f.start, end: f.end } }); toast(`Slot added for ${fmtDay(f.date)}`); refresh(); });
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

  // ---------- staff: booking cycle ----------
  let win = null;
  const bookingWindow = {
    async load() {
      const s = win = await api('/api/settings');
      const n = nowIST();
      const live = s.until && s.until >= n.date && s.state !== 'ended';
      const cStart = live && s.cycle_start ? s.cycle_start : n.date;
      const cEnd = live ? s.until : addDays(n.date, 13);
      const later = s.state === 'scheduled' ? toLocalInput(s.open_at) : `${addDays(n.date, 1)}T09:00`;
      const word = { open: 'Open', scheduled: 'Scheduled', closed: 'Stopped', ended: 'Ended' }[s.state];
      const cls = { open: '', scheduled: 'wait', closed: 'bad', ended: 'bad' }[s.state];
      const longDay = (d) => fmtDay(d, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
      const cycle = s.cycle_start && s.until ? `${longDay(s.cycle_start)} to ${longDay(s.until)}` : s.until ? `up to ${longDay(s.until)}` : 'not set';
      // Extending: only while booking is open (or the cycle has just ended). The extra days start the day after the
      // current end, or where a waiting extension already starts.
      const canExtend = !!s.until && (s.state === 'open' || s.state === 'ended');
      const extFrom = s.ext_from || (s.until ? addDays(s.until, 1) : n.date);
      const extMin = extFrom > n.date ? extFrom : n.date;
      const cycleFields = (start, end) => `<div class="grid-form">
          <label class="f">Cycle starts (first match date)<input name="cycle_start" type="date" value="${esc(start)}" required></label>
          <label class="f">Cycle ends (last match date)<input name="until" type="date" min="${esc(n.date)}" value="${esc(end)}" required></label>
        </div>`;
      return `<h2>Booking cycle</h2>
        <div class="status-card ${cls}">
          <span class="state-word">Booking is ${word.toLowerCase()}</span>
          <span>${s.state === 'open' ? 'Captains can book slots in this cycle now.'
            : s.state === 'scheduled' ? `Opens on ${esc(fmtMoment(s.open_at))}. Captains cannot book until then.`
            : s.state === 'ended' ? 'This cycle has ended. Start or schedule a new cycle to open booking for the coming slots.'
            : 'Captains cannot book right now.'}</span>
          <span>Current cycle: <b>${esc(cycle)}</b></span>
          ${s.ext_from ? `<span>Extra days <b>${esc(s.ext_from === s.until ? longDay(s.until) : `${longDay(s.ext_from)} to ${longDay(s.until)}`)}</b> open for booking on <b>${esc(fmtMoment(s.ext_open_at))}</b>.</span>` : ''}
          ${s.lim_at ? `<span>From <b>${esc(fmtMoment(s.lim_at))}</b>: each team can book <b>${s.lim_per_team}</b> ${s.lim_per_team === 1 ? 'slot' : 'slots'} in a cycle${s.lim_player ? `, and each player can play <b>${s.lim_player}</b> ${s.lim_player === 1 ? 'match' : 'matches'}` : ''}. <button type="button" class="linkish" data-act="lim-cancel">Cancel this change</button></span>` : ''}
          <span>Each team can book ${s.per_team} ${s.per_team === 1 ? 'slot' : 'slots'} in a cycle. Each player can play ${s.player_limit} ${s.player_limit === 1 ? 'match' : 'matches'} in a cycle. Cancellations close ${s.cancel_hours} h before each match. Squads are due before the start and can be changed until ${s.squad_hours} h after the match.</span>
        </div>
        <div class="win-actions">
          <button class="btn primary" type="button" data-act="show" data-target="start"${s.state === 'open' ? ' disabled' : ''}>Start booking now</button>
          <button class="btn danger" type="button" data-act="stop"${s.state === 'closed' ? ' disabled' : ''}>Stop booking</button>
          <button class="btn" type="button" data-act="show" data-target="schedule">Schedule booking</button>
          ${canExtend ? `<button class="btn" type="button" data-act="show" data-target="extend">${s.ext_from ? 'Change the extension' : 'Extend the cycle'}</button>` : ''}
        </div>
        ${canExtend ? `<form class="card stack-gap win-form" data-form="extend" hidden novalidate>
          <h3 style="margin:0">${s.ext_from ? 'Change the extension' : 'Extend the cycle'}</h3>
          <p class="hint" style="margin:0">Adds match dates after ${esc(longDay(addDays(extFrom, -1)))}. Booking for the days already in the cycle carries on as it is; captains can book the extra days from the time you pick. Slot and player limits count across the whole cycle, so a team or player who has used up the limit cannot book the extra days unless you raise it under Limits.</p>
          <div class="grid-form">
            <label class="f">New last match date<input name="until" type="date" min="${esc(extMin)}" value="${esc(s.ext_from ? s.until : addDays(extMin, 6))}" required></label>
            <label class="f">Extra days open for booking at (India time)<input name="open_at" type="datetime-local" value="${esc(s.ext_from ? toLocalInput(s.ext_open_at) : `${addDays(n.date, 1)}T09:00`)}" required></label>
          </div>
          <button class="btn primary" type="submit">${s.ext_from ? 'Save the extension' : 'Extend the cycle'}</button>
        </form>` : ''}
        <form class="card stack-gap win-form" data-form="start" hidden novalidate>
          <h3 style="margin:0">Start booking now</h3>
          <p class="hint" style="margin:0">Captains can book straight away, for match dates from the cycle start to the cycle end. Slot and player limits count within the cycle.</p>
          ${cycleFields(cStart, cEnd)}
          <button class="btn primary" type="submit">Start booking now</button>
        </form>
        <form class="card stack-gap win-form" data-form="schedule" hidden novalidate>
          <h3 style="margin:0">Schedule booking</h3>
          ${s.state === 'open' ? '<p class="notice wait" style="margin:0">Booking is open right now. Scheduling stops it straight away, and it opens again at the time you pick.</p>' : ''}
          <label class="f">Booking opens at (India time)<input name="open_at" type="datetime-local" value="${esc(later)}" required></label>
          ${cycleFields(cStart, cEnd)}
          <button class="btn primary" type="submit">Schedule booking</button>
        </form>
        ${s.until ? `<form class="card stack-gap" data-form="cycle" novalidate style="margin-bottom:16px">
          <h3 style="margin:0">Change the current cycle's dates</h3>
          <p class="hint" style="margin:0">Moves the cycle's start or end without stopping booking. Days added here can be booked straight away; to open them later, use Extend the cycle. To finish the cycle early, set the end to an earlier date; once it has passed, start or schedule a new cycle.</p>
          <div class="grid-form">
            <label class="f">Cycle starts<input name="cycle_start" type="date" value="${esc(s.cycle_start || '')}"></label>
            <label class="f">Cycle ends<input name="until" type="date" value="${esc(s.until)}" required></label>
          </div>
          <button class="btn" type="submit">Save cycle dates</button>
        </form>` : ''}
        <form class="card stack-gap" data-form="limits" novalidate>
          <h3 style="margin:0">Limits</h3>
          <p class="hint" style="margin:0">Change these any time, including while booking is open. Lowering a number does not cancel bookings or squads that already exist. Admins can always remove teams or edit squads, whatever these say.</p>
          <div class="grid-form">
            <label class="f">Slots each team can book in a cycle<input name="per_team" type="number" min="1" max="50" step="1" value="${s.per_team}" required></label>
            <label class="f">Matches each player can play in a cycle (empty = same as slots per team)<input name="player_limit" type="number" min="1" max="50" step="1" value="${s.player_limit_set ?? ''}" placeholder="${s.per_team}"></label>
            <label class="f">Captains can cancel until (hours before the match)<input name="cancel_hours" type="number" min="0" max="336" step="1" value="${s.cancel_hours}" required></label>
            <label class="f">Captains can still change squads for (hours after the match ends)<input name="squad_hours" type="number" min="0" max="336" step="1" value="${s.squad_hours}" required></label>
          </div>
          <button class="btn primary" type="submit">Save limits</button>
        </form>
        <form class="card stack-gap" data-form="limlater" novalidate style="margin-top:16px">
          <h3 style="margin:0">Change the slot limit at a set time</h3>
          <p class="hint" style="margin:0">At the time you pick, the number of slots each team can book in a cycle changes by itself. Bookings already made stay as they are.${s.lim_at ? ' Saving replaces the change already scheduled.' : ''}</p>
          <div class="grid-form">
            <label class="f">Change at (India time)<input name="lim_at" type="datetime-local" value="${esc(s.lim_at ? toLocalInput(s.lim_at) : `${addDays(nowIST().date, 1)}T09:00`)}" required></label>
            <label class="f">Slots each team can book in a cycle<input name="lim_per_team" type="number" min="1" max="50" step="1" value="${s.lim_per_team || s.per_team + 1}" required></label>
            <label class="f">Matches each player can play in a cycle (empty = leave as it is)<input name="lim_player" type="number" min="1" max="50" step="1" value="${s.lim_player || ''}"></label>
          </div>
          <button class="btn primary" type="submit">${s.lim_at ? 'Save the change' : 'Schedule the change'}</button>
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
        const limCancel = e.target.closest('[data-act="lim-cancel"]');
        if (limCancel && confirm('Cancel the scheduled limit change? The limits stay as they are now.')) {
          return run(limCancel, () => put({ mode: 'keep', limit_change: null }, 'Scheduled change cancelled'));
        }
        const stop = e.target.closest('[data-act="stop"]');
        if (stop && confirm('Stop booking now? Captains will not be able to book until you start or schedule booking again. Bookings already made stay as they are.')) {
          run(stop, () => put({ mode: 'closed' }, 'Booking stopped'));
        }
      };
      panel.onsubmit = (e) => {
        e.preventDefault();
        const form = e.target, f = fields(form), btn = form.querySelector('button[type="submit"]');
        const kind = form.dataset.form;
        if ((kind === 'start' || kind === 'schedule') && (!f.cycle_start || !f.until)) return toast('Please pick the cycle start and end dates.', true);
        if (f.cycle_start && f.until && f.until < f.cycle_start) return toast('The cycle must end on or after the day it starts.', true);
        if (kind === 'start') return run(btn, () => put({ mode: 'now', cycle_start: f.cycle_start, until: f.until }, 'Booking is open'));
        if (kind === 'schedule') {
          if (!f.open_at) return toast('Please pick when booking opens.', true);
          if (win && win.state === 'open' && !confirm('Booking is open right now. Scheduling stops it straight away until the time you picked. Continue?')) return;
          return run(btn, () => put({ mode: 'later', open_at: f.open_at, cycle_start: f.cycle_start, until: f.until }, 'Booking scheduled'));
        }
        if (kind === 'extend') {
          if (!f.until) return toast('Please pick the new last match date.', true);
          if (!f.open_at) return toast('Please pick when booking opens for the extra days.', true);
          return run(btn, () => put({ mode: 'extend', until: f.until, open_at: f.open_at }, win && win.ext_from ? 'Extension saved' : 'Cycle extended'));
        }
        if (kind === 'cycle') {
          if (f.until < nowIST().date && !confirm('This end date has already passed, so the cycle ends now and captains can no longer book. Continue?')) return;
          return run(btn, () => put({ mode: 'keep', cycle_start: f.cycle_start || null, until: f.until }, 'Cycle dates saved'));
        }
        if (kind === 'limlater') {
          if (!f.lim_at) return toast('Please pick when the limit changes.', true);
          if (!f.lim_per_team) return toast('Please enter the number of slots each team can book.', true);
          return run(btn, () => put({ mode: 'keep', limit_change: { at: f.lim_at, per_team: Number(f.lim_per_team), player_limit: f.lim_player === '' ? null : Number(f.lim_player) } }, 'Limit change scheduled'));
        }
        if (kind === 'limits') return run(btn, () => put({ mode: 'keep', per_team: Number(f.per_team), player_limit: f.player_limit === '' ? null : Number(f.player_limit), cancel_hours: Number(f.cancel_hours), squad_hours: Number(f.squad_hours) }, 'Limits saved'));
      };
    },
  };

  // ---------- staff: captains ----------
  const contact = (u) => u.name ? `${esc(u.name)}${u.phone ? ` · <a href="tel:${esc(u.phone)}">${esc(u.phone)}</a>` : ''}${u.email ? ` · <a href="mailto:${esc(u.email)}">${esc(u.email)}</a>` : ''}` : 'Has not added their details yet';
  const captains = {
    async load() {
      const [{ users }, { users: waiting }] = await Promise.all([api('/api/users'), api('/api/users/pending')]);
      const caps = users.filter((u) => u.role === 'captain');
      // Sign-ups waiting for an admin: approve, or decline with a reason.
      const asks = waiting.map((c) => `<li class="item" data-wait="${c.id}"><div class="main"><b>${esc(c.team || '(no team name)')}</b>${c.former_at ? ' <span class="badge muted">Former captain</span>' : ''}
        <span class="sub" style="display:block">${contact(c)}</span>
        <span class="sub" style="display:block">${esc([c.department, MCG.designationName(c), c.id_type === 'sr' && c.id_number ? `SR No. ${c.id_number}` : ''].filter(Boolean).join(' · '))}</span>
        <span class="sub" style="display:block">Signed up ${esc(stamp(c.pending_at))}</span></div>
        <div class="acts">
          <button class="btn small primary" data-act="approve" data-id="${c.id}" data-name="${esc(c.team || c.name || '')}" type="button">Approve</button>
          <button class="btn small danger" data-act="decline" data-id="${c.id}" type="button">Decline</button>
        </div>
        <div class="stack-gap" data-decline="${c.id}" style="flex:1 1 100%" hidden><label class="f">Reason for declining<textarea rows="2" maxlength="1000"></textarea></label>
          <div class="team-tools"><button class="btn small danger" data-act="decline-send" data-id="${c.id}" data-name="${esc(c.team || c.name || '')}" type="button">Decline the sign-up</button></div></div></li>`).join('');
      const items = caps.map((c) => `<li class="item${c.ban_reason ? ' over-due' : ''}"><div class="main"><b>${esc(c.team || '(no team name)')}${c.ban_reason ? '<span class="badge">Banned</span>' : ''}</b>
        <span class="sub" style="display:block">${contact(c)}</span>
        <span class="sub" style="display:block">Signed up ${esc(stamp(c.created_at))}</span>
        ${c.ban_reason ? `<span class="sub ban-line">${esc(banLine({ reason: c.ban_reason, until: c.ban_until }))}</span>` : ''}</div>
        <div class="acts">
          <button class="btn small" data-act="hist" data-id="${c.id}" type="button">History</button>
          <button class="btn small" data-act="team" data-id="${c.id}" data-team="${esc(c.team)}" type="button">Rename team</button>
          ${c.ban_reason ? '' : `<button class="btn small" data-act="ban" data-id="${c.id}" data-name="${esc(c.team || c.name)}" type="button">Ban team</button>`}
          <button class="btn danger small" data-act="del" data-role="captain" data-id="${c.id}" data-name="${esc(`${c.team || 'Team'} (${c.name || c.email})`)}" type="button">Remove</button>
        </div><div class="p-form" style="flex:1 1 100%" hidden></div></li>`).join('');
      return `${asks ? `<h2>Captain sign-ups to approve (${waiting.length})</h2><p class="hint">These people signed up as captains. They can log in as captains only once approved. Declining removes the sign-up (their player record stays).</p><ul class="list">${asks}</ul>` : ''}
        <h2>Captains</h2><p class="hint">Captains sign up themselves: on the login page they tap <b>New captain? Sign up</b>, enter their IISc email and the code sent to it, then their player details and team name. They are registered as a player at the same time. An admin approves each sign-up before they can log in as captain.</p>
        <h3>All captains (${caps.length})</h3>
        ${items ? `<ul class="list">${items}</ul>` : '<p class="empty-note">No captains have signed up yet.</p>'}`;
    },
    bind() {
      panel.onsubmit = (e) => {
        e.preventDefault();
        const form = e.target;
        if (form.dataset.form === 'ban') return submitBan(form, form.querySelector('button'));
      };
      panel.onclick = (e) => {
        const b = e.target.closest('[data-act]');
        const a = b && b.dataset.act;
        if (a === 'approve') return run(b, async () => { await api(`/api/users/${b.dataset.id}/approve`, { method: 'POST' }); toast(`${b.dataset.name || 'The captain'} is approved and can log in`); refresh(); });
        if (a === 'decline') { const box = panel.querySelector(`[data-decline="${b.dataset.id}"]`); box.hidden = !box.hidden; if (!box.hidden) box.querySelector('textarea').focus(); return; }
        if (a === 'decline-send') {
          const why = panel.querySelector(`[data-decline="${b.dataset.id}"] textarea`).value.trim();
          if (why.length < 3) return toast('Please give the reason for declining.', true);
          return run(b, async () => { await api(`/api/users/${b.dataset.id}/decline`, { method: 'POST', body: { reason: why } }); toast(`Declined ${b.dataset.name || 'the sign-up'}`); refresh(); });
        }
        usersClick(e, 'captain');
      };
    },
  };

  // ---------- staff: former players and former captains ----------
  // Each day, players with no match and captains with no booking in the last 6 months are moved here.
  let formerQ = '';
  const formerp = {
    async load() {
      formerp.list = (await api('/api/players/former')).players;
      return `<h2>Former players</h2>
        <p class="hint">Players with no match in the last 6 months are moved here, so captains no longer see them. Tap <b>Bring back</b> to make a player active again, or a captain can register them again with the same email (the player confirms with a code).</p>
        <div class="toolbar"><label class="f grow">Search by name or department<input type="search" data-q value="${esc(formerQ)}" placeholder="Type to filter" autocomplete="off"></label></div>
        <p class="hint" data-shown></p>
        <ul class="list" data-players></ul>`;
    },
    draw() {
      const q = formerQ.trim().toLowerCase();
      const list = formerp.list.filter((p) => !q || `${p.name} ${p.department}`.toLowerCase().includes(q));
      panel.querySelector('[data-shown]').textContent = `${list.length} of ${formerp.list.length} former players`;
      panel.querySelector('[data-players]').innerHTML = list.slice(0, 300).map((p) => `<li class="item" data-pid="${p.id}"><div class="main">
          <b>${esc(p.name)}</b> <span class="sub">${esc(p.department)}</span>
          <span class="sub" style="display:block"><a href="mailto:${esc(p.email)}">${esc(p.email)}</a> · <a href="tel:${esc(p.phone)}">${esc(p.phone)}</a></span>
          <span class="sub" style="display:block">${esc(MCG.designationName(p) || 'Designation not set')}${p.id_type === 'sr' && p.id_number ? ` · SR No.: ${esc(p.id_number)}` : ''}</span>
          <span class="sub" style="display:block">${p.last_match ? `Last match ${esc(MCG.shortDay(p.last_match))} (${p.matches} in all)` : 'Never in a squad'} · moved here ${esc(stamp(p.former_at))}</span></div>
          <div class="acts"><button class="btn small primary" type="button" data-act="back">Bring back</button><button class="btn small" type="button" data-act="p-hist">History</button></div>
          <div class="p-form" style="flex:1 1 100%" hidden></div></li>`).join('')
        || `<li class="empty-note">${formerp.list.length ? 'No former player matches your search.' : 'No former players.'}</li>`;
    },
    bind() {
      formerp.draw();
      panel.oninput = (e) => { if (e.target.matches('[data-q]')) { formerQ = e.target.value; formerp.draw(); } };
      panel.onclick = async (e) => {
        const b = e.target.closest('[data-act]');
        if (!b) return;
        const item = b.closest('[data-pid]'), p = item && formerp.list.find((x) => String(x.id) === item.dataset.pid);
        if (b.dataset.act === 'back') return run(b, async () => { await api(`/api/players/${p.id}/restore`, { method: 'POST' }); toast(`${p.name} is back in the player list`); refresh(); });
        if (b.dataset.act === 'p-hist') {
          const box = item.querySelector('.p-form');
          if (!box.hidden) { box.hidden = true; return; }
          box.hidden = false; box.innerHTML = '<p class="hint">Loading…</p>';
          try {
            const r = await api(`/api/players/${p.id}/history`);
            box.innerHTML = `<div class="card"><h3 style="margin:0 0 8px">History of ${esc(p.name)}</h3><ul class="list log">${r.entries.map((h) => `<li class="log-row">
              <time>${esc(stamp(h.at))}</time><span><b>${esc(h.who || 'unknown')}</b>${h.role ? ` <span class="role-tag">${esc(ROLE[h.role] || h.role)}</span>` : ''}</span>
              <span class="what"><b>${esc(h.action)}</b>${h.changes.map((c) => `<br>${esc(c.field)}: ${esc(c.from || '(empty)')} → ${esc(c.to || '(empty)')}`).join('')}</span></li>`).join('')}</ul></div>`;
          } catch (x) { box.innerHTML = `<p class="notice bad">${esc(x.message)}</p>`; }
        }
      };
    },
  };
  const formerc = {
    async load() {
      const { users } = await api('/api/users/former');
      const items = users.map((c) => `<li class="item"><div class="main"><b>${esc(c.team || '(no team name)')}</b>
        <span class="sub" style="display:block">${contact(c)}</span>
        <span class="sub" style="display:block">${c.last_match ? `Last match ${esc(MCG.shortDay(c.last_match))}` : 'No matches booked'} · moved here ${esc(stamp(c.former_at))}</span></div>
        <div class="acts">
          <button class="btn small primary" data-act="back" data-id="${c.id}" data-name="${esc(c.team || c.name || '')}" type="button">Bring back</button>
          <button class="btn small" data-act="hist" data-id="${c.id}" type="button">History</button>
        </div><div class="p-form" style="flex:1 1 100%" hidden></div></li>`).join('');
      return `<h2>Former captains</h2><p class="hint">Captains who have not booked a match in the last 6 months are moved here and can no longer log in as captains. Their bookings and player record are kept. Tap <b>Bring back</b> to let them log in again, or they can sign up again with their email.</p>
        <h3>Former captains (${users.length})</h3>
        ${items ? `<ul class="list">${items}</ul>` : '<p class="empty-note">No former captains.</p>'}`;
    },
    bind() {
      panel.onclick = (e) => {
        const b = e.target.closest('[data-act="back"]');
        if (b) return run(b, async () => { await api(`/api/users/${b.dataset.id}/restore`, { method: 'POST' }); toast(`${b.dataset.name || 'The captain'} is back and can log in again`); refresh(); });
        usersClick(e);
      };
    },
  };

  // Shared buttons on the captain and admin lists.
  function usersClick(e) {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const { act, id, name } = btn.dataset;
    if (act === 'hist') {
      const box = btn.closest('.item').querySelector('.p-form');
      if (!box.hidden && box.dataset.kind === 'hist') { box.hidden = true; return; }
      box.dataset.kind = 'hist'; box.hidden = false; box.innerHTML = '<p class="hint">Loading…</p>';
      api(`/api/users/${id}/history`).then((r) => {
        box.innerHTML = `<div class="card"><h3 style="margin:0 0 8px">History of ${esc(r.user.team || r.user.name || r.user.email)}</h3>
          <p class="hint" style="margin:0 0 8px">${r.user.role === 'captain' ? 'Signed up' : 'Added'} ${esc(stamp(r.user.created_at))}. Now: ${esc(r.user.name || 'no name yet')}${r.user.email ? ` · ${esc(r.user.email)}` : ''}${r.user.phone ? ` · ${esc(r.user.phone)}` : ''}</p>
          ${r.entries.length ? `<ul class="list log">${r.entries.map((h) => `<li class="log-row"><time>${esc(stamp(h.at))}</time>
            <span><b>${esc(h.who || 'unknown')}</b>${h.role ? ` <span class="role-tag">${esc(ROLE[h.role] || h.role)}</span>` : ''}</span>
            <span class="what"><b>${esc(h.action)}</b>${h.changes.map((c) => `<br>${esc(c.field)}: ${c.from ? `${esc(c.from)} → ` : ''}${esc(c.to)}`).join('')}</span></li>`).join('')}</ul>`
            : '<p class="empty-note">No changes recorded yet.</p>'}</div>`;
      }).catch((x) => { box.innerHTML = `<p class="notice bad">${esc(x.message)}</p>`; });
      return;
    }
    if (act === 'team') {
      const team = prompt('New team name:', btn.dataset.team || '');
      if (team === null) return;
      return run(btn, async () => { await api(`/api/users/${id}`, { method: 'PUT', body: { team } }); toast('Team renamed'); refresh(); });
    }
    if (act === 'ban') {
      const box = btn.closest('.item').querySelector('.p-form');
      box.hidden = !box.hidden;
      if (!box.hidden) { box.innerHTML = banForm({ user_id: Number(id) }, name); box.querySelector('textarea').focus(); }
      return;
    }
    if (act === 'del' && confirm(btn.dataset.role === 'captain'
      ? `Remove ${name} as captain? Their bookings stay on the schedule and their player record is kept. They can sign up again with their email.`
      : `Remove ${name} as an admin? They will be logged out.`)) {
      return run(btn, async () => { await api(`/api/users/${id}`, { method: 'DELETE' }); toast('Removed'); refresh(); });
    }
  }

  // ---------- staff: bans ----------
  const bannedText = (r) => r.removed_from ? `Banned, and taken out of ${r.removed_from} upcoming ${r.removed_from === 1 ? 'squad' : 'squads'}.` : 'Banned';
  let banKind = 'team';
  const bans = {
    async load() {
      const [{ bans: list }, { users }] = await Promise.all([api('/api/bans'), api('/api/users')]);
      const caps = users.filter((u) => u.role === 'captain' && !u.ban_reason);
      const day = (ms) => new Date(ms).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
      const row = (b) => `<li class="item${b.active ? ' over-due' : ' over'}"><div class="main"><b>${esc(b.name)} <span class="sub">${b.user_id ? '(team)' : b.player_id ? '(player)' : '(old name-only ban)'}</span></b>
        <span class="sub" style="display:block">Reason: ${esc(b.reason)}</span>
        <span class="sub" style="display:block">${b.until ? `${b.active ? 'Until' : 'Ended'} ${esc(shortDay(b.until))}` : 'No end date'} · banned${b.banned_by ? ' by ' + esc(b.banned_by) : ''} on ${esc(day(b.created_at))}</span></div>
        <div class="acts"><button class="btn small" data-act="unban" data-id="${b.id}" type="button">${b.active ? 'Lift ban' : 'Delete'}</button></div></li>`;
      const active = list.filter((b) => b.active), past = list.filter((b) => !b.active);
      return `<h2>Bans</h2><p class="hint">A banned team's captain can still log in but cannot book slots. A banned player cannot be picked for matches up to the ban's end date, and is taken out of any squad they are already in for those matches (if the match has not started). Nothing is sent to captains about what admins do: it is only in the activity log. The ban lifts by itself after the end date, and captains can pick them again. Captains see player bans, with the reason and end date, in the players list.</p>
        <div class="chooser">${[['team', 'Ban a team'], ['player', 'Ban a player']].map(([k, l]) => `<button type="button" data-kind="${k}" aria-pressed="${k === banKind}">${l}</button>`).join('')}</div>
        <form class="card stack-gap" data-form="ban-new" novalidate>
          ${banKind === 'team' ? `<label class="f">Team<select name="user_id"><option value="">Choose a team</option>${caps.map((c) => `<option value="${c.id}">${esc(c.team || 'Team')} (${esc(c.name || c.email)})</option>`).join('')}</select></label>`
            : `<label class="f">Player<input type="search" data-q placeholder="Type the player's name" autocomplete="off"></label><ul class="suggest" data-sugg hidden></ul>
               <input type="hidden" name="player_id"><p class="notice" data-picked hidden style="margin:0"></p>`}
          <label class="f">Reason<textarea name="reason" maxlength="300" rows="2" required></textarea></label>
          ${untilField(banKind === 'player')}
          <button class="btn primary" type="submit">Ban</button>
        </form>
        <h3>In force (${active.length})</h3>
        ${active.length ? `<ul class="list">${active.map(row).join('')}</ul>` : '<p class="empty-note">Nobody is banned right now.</p>'}
        ${past.length ? `<h3>Ended (${past.length})</h3><ul class="list">${past.map(row).join('')}</ul>` : ''}`;
    },
    bind() {
      const q = panel.querySelector('[data-q]');
      if (q) MCG.attachSearch(q, panel.querySelector('[data-sugg]'), {
        decorate: (p) => p.ban ? { disabled: true, note: banLine(p.ban) } : { disabled: false, note: '' },
        onPick: (p) => {
          panel.querySelector('input[name="player_id"]').value = p.id;
          const el = panel.querySelector('[data-picked]');
          el.hidden = false; el.textContent = `Player: ${p.name} (${p.department})`;
        },
      });
      panel.onsubmit = (e) => {
        e.preventDefault();
        const f = fields(e.target);
        const target = banKind === 'team' ? { user_id: Number(f.user_id) } : { player_id: Number(f.player_id) };
        if (!target.user_id && !target.player_id) return toast(banKind === 'team' ? 'Please choose a team.' : 'Please search for the player and tap their name.', true);
        if (!f.reason.trim()) return toast('Please give a reason.', true);
        if (banKind === 'player' && !f.until) return toast('Please pick the date the ban ends.', true);
        run(e.target.querySelector('button[type="submit"]'), async () => {
          const r = await api('/api/bans', { method: 'POST', body: { ...target, reason: f.reason, until: f.until || null } });
          toast(bannedText(r)); refresh();
        });
      };
      panel.onclick = (e) => {
        const k = e.target.closest('[data-kind]');
        if (k) { banKind = k.dataset.kind; return refresh(); }
        const btn = e.target.closest('[data-act="unban"]');
        if (btn && confirm(btn.textContent === 'Delete' ? 'Delete this ended ban from the list?' : 'Lift this ban now?')) run(btn, async () => { await api(`/api/bans/${btn.dataset.id}`, { method: 'DELETE' }); toast('Done'); refresh(); });
      };
    },
  };

  // ---------- CEO: admins ----------
  const admins = {
    async load() {
      const { users } = await api('/api/users');
      const list = users.filter((u) => u.role === 'admin');
      const items = list.map((a) => `<li class="item"><div class="main"><b>${esc(a.name || a.email || 'Old login without an email')}</b>
        <span class="sub" style="display:block">${a.name ? `${a.phone ? `<a href="tel:${esc(a.phone)}">${esc(a.phone)}</a> · ` : ''}<a href="mailto:${esc(a.email)}">${esc(a.email)}</a>` : a.email ? `${esc(a.email)} · has not logged in yet` : 'Cannot log in any more: remove it and add the person by email'}</span></div>
        <div class="acts"><button class="btn small" data-act="hist" data-id="${a.id}" type="button">History</button>
        <button class="btn danger small" data-act="del" data-role="admin" data-id="${a.id}" data-name="${esc(a.name || a.email || 'this login')}" type="button">Remove</button></div><div class="p-form" style="flex:1 1 100%" hidden></div></li>`).join('');
      return `<h2>Admins</h2><p class="hint">Only you can see this. Add an admin by their IISc email. When they log in with it, they choose to log in as an admin or as a captain, and add their name and mobile the first time. Admins can do everything except manage other admins.</p>
        <form class="card stack-gap" data-form="create" novalidate>
          <h3 style="margin:0">Add an admin</h3>
          <label class="f">IISc email<input name="email" type="email" inputmode="email" autocapitalize="none" spellcheck="false" placeholder="name@iisc.ac.in" required></label>
          <button class="btn primary" type="submit">Add admin</button>
        </form>
        <h3>All admins (${list.length})</h3>
        ${items ? `<ul class="list">${items}</ul>` : '<p class="empty-note">No admins yet.</p>'}`;
    },
    bind() {
      panel.onsubmit = (e) => {
        e.preventDefault();
        const f = fields(e.target), mail = (f.email || '').trim().toLowerCase();
        if (/alumni/.test(mail)) return toast(MCG.ALUMNI, true);
        if (!/^[^\s@]+@([a-z0-9-]+\.)*iisc\.ac\.in$/.test(mail)) return toast('Please enter an IISc email (ending in iisc.ac.in).', true);
        run(e.target.querySelector('button'), async () => { await api('/api/users', { method: 'POST', body: { role: 'admin', email: mail } }); toast(`${mail} added as an admin`); refresh(); });
      };
      panel.onclick = (e) => usersClick(e);
    },
  };

  // ---------- staff: activity log ----------
  let logWho = 'all';
  // ---------- staff: how many people open the site ----------
  const PAGE_NAMES = { schedule: 'Schedule (home page)', match: 'Match pages', captains: "Teams' Captains", rules: 'Rules', guide: 'Guide', login: 'Log in', dashboard: 'Dashboard', other: 'Other' };
  const visitors = {
    async load() {
      const v = await api('/api/visits');
      const n = (x) => Number(x || 0).toLocaleString('en-IN');
      const tile = (label, x, extra = '') => `<div class="card vis-tile"><span class="sub">${label}</span><b>${n(x.visitors)}</b><span class="sub">${x.visitors === 1 ? 'visitor' : 'visitors'}<br>${n(x.visits)} ${x.visits === 1 ? 'visit' : 'visits'} · ${n(x.views)} page ${x.views === 1 ? 'open' : 'opens'}${extra}</span></div>`;
      const top = Math.max(1, ...v.days.map((d) => d.visitors));
      const byDay = Object.fromEntries(v.days.map((d) => [d.date, d]));
      const days = Array.from({ length: 14 }, (_, i) => MCG.addDays(MCG.nowIST().date, -i));
      return `<h2>Visitors</h2>
        <p class="hint">How many people open the site. A visitor is one browser: someone using a phone and a computer counts as two. A visit is one sitting: coming back after 30 minutes or more is a new visit. Logged in means captains and admins. Nothing about who they are is kept. The schedule page shows the total visits.</p>
        <div class="vis-grid">
          ${tile('Today', v.today, `<br>${n(v.today.logged_in)} logged in · ${n(v.today.new)} new`)}
          ${tile('Last 7 days', v.last7, `<br>${n(v.last7.logged_in)} logged in`)}
          ${tile('Last 30 days', v.last30, `<br>${n(v.last30.logged_in)} logged in`)}
          ${tile('All time', v.all, v.all.since ? `<br>since ${esc(MCG.shortDay(v.all.since))}` : '')}
        </div>
        <h3>Last 14 days</h3>
        <ul class="list vis-days">${days.map((d) => { const x = byDay[d] || { visitors: 0, views: 0, visits: 0 }; return `<li><span class="vis-day">${esc(MCG.fmtDay(d))}</span>
          <span class="vis-bar"><i style="width:${(x.visitors / top) * 100}%"></i></span><span class="vis-num"><b>${n(x.visitors)}</b> <span class="sub">· ${n(x.visits)} visits</span></span></li>`; }).join('')}</ul>
        <h3>Pages opened in the last 30 days</h3>
        ${v.pages.length ? `<ul class="list vis-days">${v.pages.map((p) => `<li><span class="vis-page">${esc(PAGE_NAMES[p.page] || p.page)}</span><span class="vis-num"><b>${n(p.views)}</b></span></li>`).join('')}</ul>` : '<p class="empty-note">No visits yet.</p>'}`;
    },
    bind() { panel.onclick = null; },
  };
  const activity = {
    async load() {
      const r = await api(`/api/activity?who=${logWho}`);
      activity.next = r.next;
      return `<h2>Activity log</h2><p class="hint">Everything done on the site, newest first.</p>
        <div class="chooser">${[['all', 'Everyone'], ['staff', 'Admins'], ['captains', 'Captains']].map(([k, l]) => `<button type="button" data-who="${k}" aria-pressed="${k === logWho}">${l}</button>`).join('')}</div>
        <ul class="list log" data-log>${activity.rows(r.entries) || '<li class="empty-note">Nothing yet.</li>'}</ul>
        <button class="btn" type="button" data-act="more" style="margin-top:12px"${r.next ? '' : ' hidden'}>Show older</button>`;
    },
    rows: (list) => list.map((x) => `<li class="log-row"><time>${esc(new Date(x.at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }))}</time>
        <span><b>${esc(x.username)}</b> <span class="role-tag">${esc(ROLE[x.role] || x.role)}</span></span>
        <span class="what"><b>${esc(x.action)}</b>${x.detail ? ` · ${esc(x.detail)}` : ''}</span></li>`).join(''),
    bind() {
      panel.onclick = (e) => {
        const w = e.target.closest('[data-who]');
        if (w) { logWho = w.dataset.who; return refresh(); }
        const more = e.target.closest('[data-act="more"]');
        if (more) run(more, async () => {
          const r = await api(`/api/activity?who=${logWho}&before=${activity.next}`);
          activity.next = r.next;
          panel.querySelector('[data-log]').insertAdjacentHTML('beforeend', activity.rows(r.entries));
          more.hidden = !r.next;
        });
      };
    },
  };

  // ---------- staff: booking history (kept for good, including cancelled and removed bookings) ----------
  let histQ = '';
  const history = {
    async load() {
      const r = await api(`/api/booking-history?q=${encodeURIComponent(histQ)}`);
      history.next = r.next;
      return `<h2>Booking history</h2><p class="hint">Every booking, cancellation and removal, newest first. Cancelled bookings keep the squad they had.</p>
        <form class="toolbar" data-form="hq" novalidate><label class="f grow">Search by team or person<input type="search" name="q" value="${esc(histQ)}" placeholder="Team or name" autocomplete="off"></label><button class="btn" type="submit">Search</button></form>
        <ul class="list" data-hist>${history.rows(r.entries) || '<li class="empty-note">Nothing yet.</li>'}</ul>
        <button class="btn" type="button" data-act="more" style="margin-top:12px"${r.next ? '' : ' hidden'}>Show older</button>`;
    },
    rows: (list) => list.map((h) => {
      const gone = h.action === 'Cancelled' || h.action === 'Removed by admin';
      return `<li class="item${gone ? ' over-due' : ''}"><div class="main">
        <b>${esc(h.team)} · ${esc(h.action)}</b>
        <span class="sub" style="display:block">Match: ${esc(fmtDay(h.date, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }))}, ${esc(range(h.start_time, h.end_time))}${h.label ? ` · ${esc(h.label)}` : ''}</span>
        <span class="sub" style="display:block">By ${esc(h.who || 'unknown')}${h.role ? ` <span class="role-tag">${esc(ROLE[h.role] || h.role)}</span>` : ''} · ${esc(stamp(h.at))}</span>
        ${h.players.length ? `<details class="sub"><summary>Squad at the time (${h.players.length})</summary>${esc(h.players.join(', '))}</details>` : ''}
        </div>${!gone && h.booking_id ? `<div class="acts"><a class="btn small" href="${esc(matchUrl(h.date, h.start_time))}">View squad</a></div>` : ''}</li>`;
    }).join(''),
    bind() {
      panel.onsubmit = (e) => { e.preventDefault(); histQ = fields(e.target).q.trim(); refresh(); };
      panel.onclick = (e) => {
        const more = e.target.closest('[data-act="more"]');
        if (more) run(more, async () => {
          const r = await api(`/api/booking-history?q=${encodeURIComponent(histQ)}&before=${history.next}`);
          history.next = r.next;
          panel.querySelector('[data-hist]').insertAdjacentHTML('beforeend', history.rows(r.entries));
          more.hidden = !r.next;
        });
      };
    },
  };

  const VIEWS = { book, mine, account, players, formerp, bookings, history, squads, slots, window: bookingWindow, captains, formerc, bans, admins, activity, visitors };

  function drawWho() { $('who').innerHTML = `${esc(me.name || me.email || '')}<span class="role">${ROLE[me.role]}</span>${me.team ? ` · ${esc(me.team)}` : ''}`; }
  let confirmed = false;
  addEventListener('hashchange', () => { if (me && confirmed) show(); });
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  $('logout').addEventListener('click', () => run($('logout'), async () => { await api('/api/logout', { method: 'POST' }); location.replace('/login'); }));

  (async () => {
    try {
      const r = await api('/api/me');
      if (!r.user) return location.replace('/login');
      me = r.user; myBan = r.ban; myPlayer = r.player || null;
      if (myPlayer) MCG.depts = await MCG.departments(true).catch(() => []);
      drawWho();
      if (!r.confirmed) return confirmScreen();
      confirmed = true;
      show();
    } catch (e) {
      panel.innerHTML = `<p class="notice bad">${esc(e.message)}</p>`;
    }
  })();
}
