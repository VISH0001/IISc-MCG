// Match page: both teams, their squads and the timings. Anyone can view it.
// The captains of the two teams (and admins) also get Add/Edit squad and Cancel here.
{
  const { esc, range, fmtDay, fmtMoment, api, toast, matchText } = MCG;
  const $ = (id) => document.getElementById(id);
  const panel = $('panel');
  const q = new URLSearchParams(location.search);
  const date = q.get('date'), start = q.get('start');
  let data = null, offset = 0, openPicker = q.get('squad') === '1', openHistory = q.get('history') === '1';
  const now = () => Date.now() + offset; // the server's clock, so deadlines are right even if the phone's clock is off

  const inTime = (ms) => {
    let m = Math.max(0, Math.round((ms - now()) / 60000));
    const d = Math.floor(m / 1440); m -= d * 1440;
    const h = Math.floor(m / 60); m -= h * 60;
    return d ? `${d} day${d > 1 ? 's' : ''} ${h} h` : h ? `${h} h ${m} min` : `${m} min`;
  };

  function teamCard(t, i) {
    if (!t) {
      return `<section class="card team-card open-seat"><p class="kicker-dark">Team ${i + 1}</p><h2>Open</h2>
        <p class="hint">Waiting for an opponent. Team captains can <a href="/dashboard#book">book this slot</a>.</p></section>`;
    }
    const n = t.players.length, ok = n >= data.min_squad;
    const list = n ? `<ol class="squad">${t.players.map((p) => `<li>${esc(p.name)} <span class="sub">${esc(p.department)}</span></li>`).join('')}</ol>`
      : `<p class="empty-note">Squad not added yet.${now() < t.squad_due ? ' Due before the match starts.' : ''}</p>`;
    let tools = '';
    if (t.booking_id) {
      const captain = data.viewer === 'captain', staff = data.viewer === 'admin' || data.viewer === 'ceo';
      const notes = [];
      if (t.can_edit_squad) notes.push(captain ? `Add at least ${data.min_squad} players before the match starts.` : 'As an admin you can change this squad at any time.');
      else notes.push(`Squad changes closed on ${fmtMoment(t.squad_deadline)}.`);
      if (captain && t.mine) notes.push(t.can_cancel ? `You can cancel until ${fmtMoment(t.cancel_deadline)}.` : `Cancellations closed on ${fmtMoment(t.cancel_deadline)}.`);
      tools = `<div class="team-tools">
          ${t.can_edit_squad ? `<button class="btn primary" data-act="edit" data-id="${t.booking_id}" type="button">${n ? 'Edit squad' : 'Add squad'}</button>` : ''}
          ${t.can_cancel ? `<button class="btn danger" data-act="cancel" data-id="${t.booking_id}" data-team="${esc(t.team)}" type="button">${captain ? 'Cancel slot' : 'Remove this team'}</button>` : ''}
          ${staff ? `<button class="btn" data-act="hist" data-id="${t.booking_id}" type="button">Squad history</button>` : ''}
        </div>
        ${staff ? `<div class="card squad-hist" data-hist="${t.booking_id}" hidden></div>` : ''}
        <p class="hint">${esc(notes.join(' '))}</p>
        <div class="card picker-host" data-picker="${t.booking_id}" hidden></div>`;
    }
    return `<section class="card team-card${t.mine ? ' mine' : ''}">
      <p class="kicker-dark">Team ${i + 1}${t.mine ? ' · Your team' : ''}</p>
      <h2>${esc(t.team)}</h2>
      ${t.captain_name || t.captain ? `<p class="hint" style="margin:2px 0 0">Captain: ${esc(t.captain_name || t.captain)}${t.phone ? ` · <a href="tel:${esc(t.phone)}">${esc(t.phone)}</a>` : ''}</p>` : ''}
      <p class="squad-state ${ok ? 'ok' : 'due'}">${n ? `${n} players${ok ? '' : ` (needs at least ${data.min_squad})`}` : 'No squad yet'}</p>
      ${list}${tools}</section>`;
  }

  function render() {
    const title = data.teams.length ? matchText(data.teams) : 'Open slot';
    document.title = `${title} · ${fmtDay(date)} · IISc Main Cricket Ground`;
    $('title').textContent = title;
    $('when').textContent = fmtDay(date, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
    $('time').textContent = range(data.start, data.end) + (data.label ? ` · ${data.label}` : '');
    const started = now() >= data.start_ms;
    panel.innerHTML = `<p class="status ${started ? '' : 'open'}">${started ? 'This match has started.' : `Starts in ${esc(inTime(data.start_ms))}.`}</p>
      <div class="teams">${teamCard(data.teams[0], 0)}<div class="vs" aria-hidden="true">vs</div>${teamCard(data.teams[1], 1)}</div>
      <p class="hint" style="margin-top:20px">Rules: each squad needs at least ${data.min_squad} registered players before the match starts, and can be changed until ${data.squad_hours} hours after the match. Each player can play ${data.player_limit} ${data.player_limit === 1 ? 'match' : 'matches'} per booking cycle. Captains can cancel up to ${data.cancel_hours} hours before the match.</p>`;
  }

  // Admins: every save of a squad, with how long before or after the match it happened.
  const when = (at, h) => {
    const rel = (ms) => { const m = Math.round(Math.abs(ms) / 60000); return m < 60 ? `${m} min` : m < 2880 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} days`; };
    if (at < h.start_ms) return `${rel(h.start_ms - at)} before the match`;
    if (at <= h.end_ms) return 'during the match';
    return `${rel(at - h.end_ms)} after the match${at > h.deadline ? ', after the squad deadline' : ''}`;
  };
  async function toggleHistory(id, open) {
    const box = panel.querySelector(`[data-hist="${id}"]`);
    if (!box) return;
    if (!box.hidden && !open) { box.hidden = true; return; }
    box.hidden = false; box.innerHTML = '<p class="hint" style="margin:0">Loading…</p>';
    try {
      const h = await api(`/api/bookings/${id}/squad-history`);
      box.innerHTML = `<h3 style="margin:0 0 4px">Squad history: ${esc(h.team)}</h3>
        <p class="hint" style="margin:0 0 8px">Squad changes close ${esc(fmtMoment(h.deadline))}.</p>
        ${h.entries.length ? `<ul class="list log">${h.entries.map((e) => `<li class="log-row">
          <time>${esc(fmtMoment(e.at))}<br><span class="sub">${esc(when(e.at, h))}</span></time>
          <span><b>${esc(e.who || 'unknown')}</b> <span class="role-tag">${esc({ ceo: 'Main admin', admin: 'Admin', captain: 'Captain' }[e.role] || e.role)}</span></span>
          <span class="what">${e.added.length ? `<b>Added:</b> ${esc(e.added.join(', '))}<br>` : ''}${e.removed.length ? `<b>Removed:</b> ${esc(e.removed.join(', '))}<br>` : ''}${!e.added.length && !e.removed.length ? 'Saved with no changes<br>' : ''}
            <details><summary>Squad after this save (${e.players.length})</summary>${esc(e.players.join(', '))}</details></span></li>`).join('')}</ul>`
          : '<p class="empty-note">No squad has been saved for this booking yet.</p>'}`;
    } catch (x) { box.innerHTML = `<p class="notice bad" style="margin:0">${esc(x.message)}</p>`; }
  }

  async function load() {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '') || !/^\d\d:\d\d$/.test(start || '')) {
      $('title').textContent = 'Match not found';
      panel.innerHTML = '<p class="notice bad">This link is not a valid match. <a href="/">Back to the schedule</a>.</p>';
      return;
    }
    try {
      data = await api(`/api/match?date=${encodeURIComponent(date)}&start=${encodeURIComponent(start)}`);
      offset = data.server_ms - Date.now();
      render();
      if (openHistory) { openHistory = false; for (const t of data.teams) if (t && t.booking_id) toggleHistory(String(t.booking_id), true); }
      // Came from an "Add squad" / "Edit squad" button: open the squad picker straight away (once).
      if (openPicker) {
        openPicker = false;
        const mine = data.teams.find((t) => t && t.mine && t.can_edit_squad);
        const btn = mine && panel.querySelector(`[data-act="edit"][data-id="${mine.booking_id}"]`);
        if (btn) { btn.click(); btn.closest('.team-card').scrollIntoView({ block: 'start' }); }
      }
    } catch (e) {
      $('title').textContent = 'Match not found';
      panel.innerHTML = `<p class="notice bad">${esc(e.message)} <a href="/">Back to the schedule</a>.</p>`;
    }
  }

  panel.addEventListener('click', (e) => {
    if (e.target.closest('[data-picker]')) return; // the squad picker handles its own buttons
    const b = e.target.closest('[data-act]');
    if (!b) return;
    if (b.dataset.act === 'edit') {
      const team = data.teams.find((t) => String(t.booking_id) === b.dataset.id);
      const host = panel.querySelector(`[data-picker="${b.dataset.id}"]`);
      b.hidden = true;
      // No squad yet: start from the squad of this team's previous match.
      let start = team.players, intro = '';
      const last = team.last_squad;
      if (!team.players.length && last && last.players.length) {
        const can = last.players.filter((p) => p.available), cannot = last.players.filter((p) => !p.available);
        start = can;
        intro = `<b>Started from your squad for ${esc(fmtDay(last.date))}${last.opponent ? ` vs ${esc(last.opponent)}` : ''}.</b> Remove anyone who isn't playing this match, add the rest, then tap Save squad. Nothing is saved until you do.`
          + (cannot.length ? `<br>Left out because they can't play this match: ${cannot.map((p) => `${esc(p.name)} (${esc(p.why)})`).join('; ')}.` : '');
      }
      MCG.squadPicker(host, { bookingId: team.booking_id, players: start, min: data.min_squad, max: data.max_squad, limit: data.player_limit,
        onSaved: load, onClose: () => { b.hidden = false; }, intro });
      return;
    }
    if (b.dataset.act === 'hist') { toggleHistory(b.dataset.id); return; }
    if (b.dataset.act === 'cancel') {
      const captain = data.viewer === 'captain';
      if (!confirm(captain ? 'Cancel this slot? Your place goes back to other teams and your squad is deleted, so your players can be picked for other matches.' : `Remove ${b.dataset.team} from this match? Their squad is deleted too.`)) return;
      b.disabled = true;
      api(`/api/bookings/${b.dataset.id}`, { method: 'DELETE' })
        .then(() => { toast(captain ? 'Slot cancelled' : 'Team removed'); load(); })
        .catch((x) => { toast(x.message, true); b.disabled = false; });
    }
  });

  api('/api/me').then((r) => { if (r.user) $('dashLink').hidden = false; }).catch(() => {});
  load();
}
