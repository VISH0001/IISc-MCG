// Match page: both teams, their squads and the timings. Anyone can view it.
// The captains of the two teams (and admins) also get Add/Edit squad and Cancel here.
{
  const { esc, range, fmtDay, fmtMoment, api, toast, matchText } = MCG;
  const $ = (id) => document.getElementById(id);
  const panel = $('panel');
  const q = new URLSearchParams(location.search);
  const date = q.get('date'), start = q.get('start');
  let data = null, offset = 0;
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
    const list = n ? `<ol class="squad">${t.players.map((p) => `<li>${esc(p)}</li>`).join('')}</ol>`
      : `<p class="empty-note">Squad not added yet.${now() < t.squad_due ? ' Due before the match starts.' : ''}</p>`;
    let tools = '';
    if (t.booking_id) {
      const captain = data.viewer === 'captain';
      const notes = [];
      if (t.can_edit_squad) notes.push(captain ? `Add at least ${data.min_squad} players before the match starts. You can keep changing the squad until ${fmtMoment(t.squad_deadline)}.` : 'As an admin you can change this squad at any time.');
      else notes.push(`Squad changes closed on ${fmtMoment(t.squad_deadline)}.`);
      if (captain && t.mine) notes.push(t.can_cancel ? `You can cancel until ${fmtMoment(t.cancel_deadline)}.` : `Cancellations closed on ${fmtMoment(t.cancel_deadline)}.`);
      tools = `<div class="team-tools">
          ${t.can_edit_squad ? `<button class="btn primary" data-act="edit" data-id="${t.booking_id}" type="button">${n ? 'Edit squad' : 'Add squad'}</button>` : ''}
          ${t.can_cancel ? `<button class="btn danger" data-act="cancel" data-id="${t.booking_id}" data-team="${esc(t.team)}" type="button">${captain ? 'Cancel our booking' : 'Remove this team'}</button>` : ''}
        </div>
        <p class="hint">${esc(notes.join(' '))}</p>
        <form class="stack-gap" data-form="squad" data-id="${t.booking_id}" hidden novalidate>
          <label class="f">Players, one name per line (at least ${data.min_squad}, at most ${data.max_squad})
            <textarea name="players" rows="14" spellcheck="false">${esc(t.players.join('\n'))}</textarea></label>
          <p class="hint" data-count style="margin:0"></p>
          <div class="team-tools"><button class="btn primary" type="submit">Save squad</button><button class="btn" type="button" data-act="close">Close</button></div>
        </form>`;
    }
    return `<section class="card team-card${t.mine ? ' mine' : ''}">
      <p class="kicker-dark">Team ${i + 1}${t.mine ? ' · Your team' : ''}</p>
      <h2>${esc(t.team)}</h2>
      ${t.captain ? `<p class="hint" style="margin:2px 0 0">Captain: ${esc(t.captain)}${t.phone ? ' · ' + esc(t.phone) : ''}</p>` : ''}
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
      <p class="hint" style="margin-top:20px">Rules: each squad needs at least ${data.min_squad} players before the match starts, and can be changed until ${data.squad_hours} hours after the match. Captains can cancel up to ${data.cancel_hours} hours before the match.</p>`;
  }

  function count(form) {
    const n = form.players.value.split('\n').map((x) => x.trim()).filter(Boolean).length;
    form.querySelector('[data-count]').textContent = n < data.min_squad ? `${n} players. Add ${data.min_squad - n} more.` : `${n} players.${n > data.max_squad ? ` That is ${n - data.max_squad} too many.` : ' Ready to save.'}`;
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
    } catch (e) {
      $('title').textContent = 'Match not found';
      panel.innerHTML = `<p class="notice bad">${esc(e.message)} <a href="/">Back to the schedule</a>.</p>`;
    }
  }

  panel.addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const card = b.closest('.team-card'), form = card && card.querySelector('form[data-form="squad"]');
    if (b.dataset.act === 'edit') { form.hidden = false; count(form); form.players.focus(); return; }
    if (b.dataset.act === 'close') { form.hidden = true; return; }
    if (b.dataset.act === 'cancel') {
      const captain = data.viewer === 'captain';
      if (!confirm(captain ? 'Cancel your booking for this match? Your place goes back to other teams and your squad is deleted.' : `Remove ${b.dataset.team} from this match? Their squad is deleted too.`)) return;
      b.disabled = true;
      api(`/api/bookings/${b.dataset.id}`, { method: 'DELETE' })
        .then(() => { toast(captain ? 'Booking cancelled' : 'Team removed'); load(); })
        .catch((x) => { toast(x.message, true); b.disabled = false; });
    }
  });
  panel.addEventListener('input', (e) => { if (e.target.name === 'players') count(e.target.form); });
  panel.addEventListener('submit', (e) => {
    e.preventDefault();
    const form = e.target, btn = form.querySelector('button[type="submit"]');
    const players = form.players.value.split('\n').map((x) => x.trim()).filter(Boolean);
    if (players.length < data.min_squad) return toast(`Please add at least ${data.min_squad} players.`, true);
    btn.disabled = true;
    api(`/api/bookings/${form.dataset.id}/squad`, { method: 'PUT', body: { players } })
      .then(() => { toast('Squad saved'); load(); })
      .catch((x) => { toast(x.message, true); btn.disabled = false; });
  });

  api('/api/me').then((r) => { if (r.user) $('dashLink').hidden = false; }).catch(() => {});
  load();
}
