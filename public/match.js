// Match page: both teams, their squads and the timings. Anyone can view it.
// The captains of the two teams (and admins) also get Add/Edit squad and Cancel here.
{
  const { esc, range, fmtDay, fmtMoment, api, toast, matchText } = MCG;
  const $ = (id) => document.getElementById(id);
  const panel = $('panel');
  const q = new URLSearchParams(location.search);
  const date = q.get('date'), start = q.get('start');
  let data = null, offset = 0, openPicker = q.get('squad') === '1', openHistory = q.get('history') === '1', requests = [], showReq = q.get('req');
  const now = () => Date.now() + offset; // the server's clock, so deadlines are right even if the phone's clock is off

  const inTime = (ms) => {
    let m = Math.max(0, Math.round((ms - now()) / 60000));
    const d = Math.floor(m / 1440); m -= d * 1440;
    const h = Math.floor(m / 60); m -= h * 60;
    return d ? `${d} day${d > 1 ? 's' : ''} ${h} h` : h ? `${h} h ${m} min` : `${m} min`;
  };

  function teamCard(t, i) {
    if (!t) {
      return `<section class="card team-card open-seat"><h2>Open</h2>
        <p class="hint">Waiting for an opponent. Team captains can <a href="/dashboard#book">book this slot</a>.</p></section>`;
    }
    const n = t.players.length, ok = n >= data.min_squad;
    const list = n ? `<ol class="squad">${t.players.map((p) => `<li>${esc(p.name)} <span class="sub">${esc(p.department)}</span></li>`).join('')}</ol>`
      : `<p class="empty-note">Squad not added yet.</p>`;
    let tools = '';
    if (t.booking_id) {
      const captain = data.viewer === 'captain', staff = data.viewer === 'admin' || data.viewer === 'ceo';
      const notes = [];
      if (t.can_edit_squad) notes.push(!captain ? 'As an admin you can change this squad at any time.'
        : t.needs_approval ? `The match is over: squad changes now need an admin's approval. You can ask until ${fmtMoment(t.squad_deadline)}.`
        : `Add at least ${data.min_squad} players before the match starts.`);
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
      ${t.mine ? '<p class="kicker-dark">Your team</p>' : ''}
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
    panel.innerHTML = `<p class="status ${started ? '' : 'open'}">${now() >= data.end_ms ? 'This match is over.' : started ? 'This match has started.' : `Starts in ${esc(inTime(data.start_ms))}.`}</p>
      ${requestCards()}
      <div class="teams">${teamCard(data.teams[0], 0)}<div class="vs" aria-hidden="true">vs</div>${teamCard(data.teams[1], 1)}</div>`;
  }

  // Squad changes a captain asked for after the match: the captain sees their own team's; admins see all, and can
  // approve or decline one that is waiting (a decline needs a reason).
  const STATUS = { pending: ['Waiting for approval', 'due'], approved: ['Approved', 'ok'], declined: ['Declined', 'bad'], replaced: ['Replaced by a newer request', 'muted'] };
  function requestCards() {
    if (showReq && !data.viewer) {
      return `<p class="notice wait">This link is for a squad change request. <a href="/login?next=${encodeURIComponent(location.pathname + location.search)}">Log in</a> to see it.</p>`;
    }
    const list = requests.filter((r) => r.status === 'pending' || String(r.id) === showReq).concat(requests.filter((r) => r.status !== 'pending' && String(r.id) !== showReq).slice(0, 3));
    if (!list.length) return '';
    return `<div class="stack-gap req-list">${list.map((r) => {
      const [label, cls] = STATUS[r.status] || [r.status, ''];
      return `<section class="card req-card${String(r.id) === showReq ? ' focus' : ''}" id="req-${r.id}">
        <p class="kicker-dark">Squad change after the match</p>
        <h3 style="margin:0">${esc(r.team)} <span class="badge ${cls}">${esc(label)}</span></h3>
        <p class="hint" style="margin:4px 0 8px">Asked by ${esc(r.who || 'the captain')} on ${esc(fmtMoment(r.at))}</p>
        ${r.added.length ? `<p style="margin:0"><b>Add:</b> ${esc(r.added.map((p) => p.name).join(', '))}</p>` : ''}
        ${r.removed.length ? `<p style="margin:0"><b>Remove:</b> ${esc(r.removed.map((p) => p.name).join(', '))}</p>` : ''}
        <p style="margin:8px 0 0"><b>Reason:</b></p><p class="req-reason">${esc(r.reason)}</p>
        ${r.status === 'approved' ? `<p class="hint" style="margin:6px 0 0">Approved by ${esc(r.decided_who || 'an admin')} on ${esc(fmtMoment(r.decided_at))}. The squad below includes it.</p>` : ''}
        ${r.status === 'declined' ? `<p style="margin:6px 0 0"><b>Declined by ${esc(r.decided_who || 'an admin')}</b> on ${esc(fmtMoment(r.decided_at))}.</p><p style="margin:0"><b>Reason:</b></p><p class="req-reason">${esc(r.decline_reason || '')}</p>` : ''}
        ${r.can_decide ? `<div class="team-tools"><button class="btn primary" data-act="approve" data-req="${r.id}" type="button">Approve</button><button class="btn danger" data-act="decline" data-req="${r.id}" type="button">Decline</button></div>
          <div class="stack-gap" data-decline="${r.id}" hidden><label class="f">Reason for declining<textarea rows="3" maxlength="2000" data-decline-why></textarea></label>
            <div class="team-tools"><button class="btn danger" data-act="decline-send" data-req="${r.id}" type="button">Decline the changes</button><button class="btn" data-act="decline-back" data-req="${r.id}" type="button">Back</button></div></div>` : ''}
        ${r.status === 'pending' && !r.can_decide ? '<p class="hint" style="margin:6px 0 0">An admin will approve or decline it. The squad below stays as it is until then.</p>' : ''}
      </section>`;
    }).join('')}</div>`;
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
      requests = [];
      if (data.viewer && (data.viewer !== 'captain' || data.teams.some((t) => t && t.mine))) {
        try { requests = (await api(`/api/squad-requests?date=${encodeURIComponent(date)}&start=${encodeURIComponent(start)}`)).requests; } catch { requests = []; }
      }
      render();
      // Came from the link in a request email: show that request.
      if (showReq) { const card = $(`req-${showReq}`); if (card) card.scrollIntoView({ block: 'start' }); }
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
      MCG.squadPicker(host, { bookingId: team.booking_id, players: start, min: data.min_squad, max: data.max_squad, limit: data.player_limit, date: data.date,
        onSaved: load, onClose: () => { b.hidden = false; }, intro, approval: !!team.needs_approval });
      return;
    }
    const req = b.dataset.req;
    if (b.dataset.act === 'approve') {
      if (!confirm('Approve these changes? The squad will be updated.')) return;
      b.disabled = true;
      api(`/api/squad-requests/${req}/approve`, { method: 'POST' }).then(() => { toast('Approved. The squad is updated.'); load(); })
        .catch((x) => { toast(x.message, true); b.disabled = false; if (x.status === 409) load(); });
      return;
    }
    if (b.dataset.act === 'decline' || b.dataset.act === 'decline-back') {
      const box = panel.querySelector(`[data-decline="${req}"]`);
      box.hidden = b.dataset.act === 'decline-back';
      if (!box.hidden) box.querySelector('textarea').focus();
      return;
    }
    if (b.dataset.act === 'decline-send') {
      const why = panel.querySelector(`[data-decline="${req}"] textarea`).value.trim();
      if (why.length < 3) { toast('Please give the reason for declining.', true); return; }
      b.disabled = true;
      api(`/api/squad-requests/${req}/decline`, { method: 'POST', body: { reason: why } }).then(() => { toast('Declined'); load(); })
        .catch((x) => { toast(x.message, true); b.disabled = false; if (x.status === 409) load(); });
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
