// Registered players: the registration form, name search with suggestions, and the squad picker.
// Used by the match page and the dashboard.
{
  const { esc, api, toast, fmtDay } = MCG;
  const shortDay = (d) => fmtDay(d, { day: 'numeric', month: 'short', year: 'numeric' });
  const banLine = (b) => b ? `Banned${b.until ? ` until ${shortDay(b.until)}` : ''}: ${b.reason}` : '';

  let deptCache = null;
  const departments = async (fresh) => {
    if (!deptCache || fresh) deptCache = (await api('/api/departments')).departments.map((d) => d.name);
    return deptCache;
  };

  const ID_TYPES = [
    ['sr', 'SR No. (students: last 5 digits)'],
    ['gymkhana', 'Gymkhana membership No. (RA, Postdoc etc.)'],
    ['na', 'NA (Faculty, Officers etc.)'],
  ];

  // The fields of the "Register a player" form. p holds the values when an admin edits a player.
  function playerFields(depts, p = {}) {
    const type = p.id_type || 'sr';
    return `<div class="grid-form">
        <label class="f">Name<input name="name" maxlength="60" autocomplete="off" value="${esc(p.name || '')}" required></label>
        <label class="f">Department<select name="department" required>
          <option value="">${depts.length ? 'Choose the department' : 'No departments yet: ask an admin'}</option>
          ${depts.map((d) => `<option${d === p.department ? ' selected' : ''}>${esc(d)}</option>`).join('')}</select></label>
        <label class="f">IISc email<input name="email" type="email" inputmode="email" autocapitalize="none" spellcheck="false" placeholder="name@iisc.ac.in" value="${esc(p.email || '')}" required></label>
        <label class="f">Mobile number<input name="phone" type="tel" inputmode="tel" maxlength="16" placeholder="10 digits" value="${esc(p.phone || '')}" required></label>
      </div>
      <fieldset class="idset"><legend>Student / member number</legend>
        <div class="radios">${ID_TYPES.map(([v, l]) => `<label><input type="radio" name="id_type" value="${v}"${v === type ? ' checked' : ''}>${esc(l)}</label>`).join('')}</div>
        <label class="f" data-idnum${type === 'na' ? ' hidden' : ''}><span data-idlabel>${type === 'gymkhana' ? 'Gymkhana membership No.' : 'Last 5 digits of the SR No.'}</span>
          <input name="id_number" autocomplete="off" maxlength="20" value="${esc(p.id_number || '')}" ${type === 'sr' ? 'inputmode="numeric"' : ''}></label>
        <p class="hint" style="margin:0">Only admins can see this number. Each SR No. can be registered only once.</p>
      </fieldset>`;
  }
  // Show or hide the number box when the type changes. Call from a change listener.
  function idTypeChanged(form) {
    const t = form.querySelector('input[name="id_type"]:checked')?.value || 'sr';
    const box = form.querySelector('[data-idnum]');
    if (!box) return;
    box.hidden = t === 'na';
    box.querySelector('[data-idlabel]').textContent = t === 'gymkhana' ? 'Gymkhana membership No.' : 'Last 5 digits of the SR No.';
    box.querySelector('input').inputMode = t === 'sr' ? 'numeric' : 'text';
  }
  function readPlayer(form) {
    const f = Object.fromEntries(new FormData(form));
    const email = (f.email || '').trim().toLowerCase();
    if (!f.name || !f.name.trim()) throw new Error("Please enter the player's name.");
    if (!f.department) throw new Error('Please choose the department.');
    if (!/^[^\s@]+@iisc\.ac\.in$/.test(email)) throw new Error('Please enter an IISc email address (ending in @iisc.ac.in).');
    if (f.id_type === 'sr' && !/^\d{5}$/.test((f.id_number || '').trim())) throw new Error('Please enter the last 5 digits of the SR No.');
    if (f.id_type === 'gymkhana' && !(f.id_number || '').trim()) throw new Error('Please enter the Gymkhana membership No.');
    return { name: f.name, department: f.department, email, phone: f.phone, id_type: f.id_type, id_number: f.id_type === 'na' ? '' : (f.id_number || '').trim() };
  }
  async function registerForm(submitLabel = 'Register player') {
    const depts = await departments(true);
    return `<form class="card stack-gap reg-form" data-form="register" novalidate>
      <h3 style="margin:0">Register a player</h3>
      <p class="hint" style="margin:0">Check the name search first: each player is registered once, then any captain can pick them.</p>
      ${playerFields(depts)}
      <div class="team-tools"><button class="btn primary" type="submit">${esc(submitLabel)}</button><button class="btn" type="button" data-act="reg-close">Close</button></div>
    </form>`;
  }
  // Sends a filled-in registration form. Returns the new player {id, name, department}.
  async function submitRegister(form) {
    const body = readPlayer(form);
    const r = await api('/api/players', { method: 'POST', body });
    toast(`${r.player.name} is registered`);
    return r.player;
  }

  // Name search with suggestions as you type. onPick(player) runs when one is chosen.
  // decorate(player) may return { disabled, note } to grey out a player with the reason.
  function attachSearch(input, box, { booking, onPick, decorate }) {
    let timer = 0, ask = 0, shown = [];
    const draw = (list, q) => {
      shown = list;
      if (!q) { box.innerHTML = ''; box.hidden = true; return; }
      box.hidden = false;
      box.innerHTML = list.length ? list.map((p, i) => {
        const d = decorate ? decorate(p) : { disabled: false, note: '' };
        return `<li><button type="button" class="sugg${d.disabled ? ' no' : ''}" data-i="${i}"${d.disabled ? ' aria-disabled="true"' : ''}>
          <b>${esc(p.name)}</b> <span>${esc(p.department)}</span>${d.note ? `<small>${esc(d.note)}</small>` : ''}</button></li>`;
      }).join('') : `<li class="sugg-none">No registered player called “${esc(q)}”. Register them below.</li>`;
    };
    const search = async () => {
      const q = input.value.trim(), my = ++ask;
      if (!q) return draw([], '');
      try {
        const r = await api(`/api/players?q=${encodeURIComponent(q)}${booking ? `&booking=${booking}` : ''}`);
        if (my === ask) draw(r.players, q);
      } catch (e) { if (my === ask) { box.hidden = false; box.innerHTML = `<li class="sugg-none">${esc(e.message)}</li>`; } }
    };
    input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(search, 180); });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); const first = box.querySelector('.sugg:not(.no)'); if (first) first.click(); }
      if (e.key === 'ArrowDown') { e.preventDefault(); box.querySelector('.sugg')?.focus(); }
    });
    box.addEventListener('keydown', (e) => {
      const b = e.target.closest('.sugg'); if (!b) return;
      const all = [...box.querySelectorAll('.sugg')], i = all.indexOf(b);
      if (e.key === 'ArrowDown') { e.preventDefault(); all[i + 1]?.focus(); }
      if (e.key === 'ArrowUp') { e.preventDefault(); (all[i - 1] || input).focus(); }
    });
    box.addEventListener('click', (e) => {
      const b = e.target.closest('.sugg');
      if (!b) return;
      const p = shown[Number(b.dataset.i)];
      if (b.classList.contains('no')) { toast(decorate(p).note || 'This player cannot be chosen.', true); return; }
      onPick(p);
      input.value = ''; draw([], ''); input.focus();
    });
    return { refresh: search, clear: () => { input.value = ''; draw([], ''); } };
  }

  // The squad picker on the match page: search, tap to add, remove, register a missing player, save.
  function squadPicker(host, { bookingId, players, min, max, limit, onSaved, onClose }) {
    let chosen = players.map((p) => ({ id: p.id, name: p.name, department: p.department }));
    host.innerHTML = `<div class="picker-box stack-gap">
      <h3 style="margin:0">Choose your squad</h3>
      <p class="hint" style="margin:0">Search the registered players by name and tap one to add them. A squad has ${min} to ${max} players. Each player can play ${limit} ${limit === 1 ? 'match' : 'matches'} in this booking cycle.</p>
      <ol class="chosen" data-chosen></ol>
      <p class="squad-count" data-count aria-live="polite"></p>
      <label class="f">Add a player<input type="search" data-q placeholder="Type a player's name" autocomplete="off" autocapitalize="words" spellcheck="false" enterkeyhint="search"></label>
      <ul class="suggest" data-sugg hidden></ul>
      <p class="hint" style="margin:0">Not in the list? <button class="linkish" type="button" data-act="reg-open">Register a player</button> · <a href="/dashboard#players">See all players</a></p>
      <div data-reg></div>
      <div class="team-tools sticky-tools"><button class="btn primary" type="button" data-act="save">Save squad</button><button class="btn" type="button" data-act="close">Close</button></div>
    </div>`;
    const $ = (s) => host.querySelector(s);
    const draw = () => {
      $('[data-chosen]').innerHTML = chosen.map((p, i) => `<li><span><b>${esc(p.name)}</b> <span class="sub">${esc(p.department)}</span></span>
        <button type="button" class="x" data-rm="${i}" aria-label="Remove ${esc(p.name)}">✕</button></li>`).join('');
      const n = chosen.length;
      $('[data-count]').textContent = n < min ? `${n} chosen. Add ${min - n} more.` : n > max ? `${n} chosen. Remove ${n - max}.` : `${n} chosen. Ready to save.`;
      $('[data-count]').className = 'squad-count ' + (n >= min && n <= max ? 'ok' : 'due');
      $('[data-act="save"]').disabled = n < min || n > max;
    };
    const pick = (p) => {
      if (chosen.some((c) => c.id === p.id)) return toast(`${p.name} is already chosen.`, true);
      if (chosen.length >= max) return toast(`A squad can have at most ${max} players.`, true);
      chosen.push({ id: p.id, name: p.name, department: p.department }); draw();
    };
    const search = attachSearch($('[data-q]'), $('[data-sugg]'), {
      booking: bookingId, onPick: pick,
      decorate: (p) => chosen.some((c) => c.id === p.id) ? { disabled: true, note: 'Already chosen' }
        : !p.available ? { disabled: true, note: p.why }
        : { disabled: false, note: `${p.played} of ${limit} ${limit === 1 ? 'match' : 'matches'} this cycle` },
    });
    host.onclick = async (e) => {
      const rm = e.target.closest('[data-rm]');
      if (rm) { chosen.splice(Number(rm.dataset.rm), 1); draw(); search.refresh(); return; }
      const b = e.target.closest('[data-act]');
      if (!b) return;
      const act = b.dataset.act;
      if (act === 'close') { host.hidden = true; onClose && onClose(); return; }
      if (act === 'reg-open') { try { $('[data-reg]').innerHTML = await registerForm('Register and add to squad'); $('[data-reg] input[name="name"]').value = $('[data-q]').value; $('[data-reg] input[name="name"]').focus(); } catch (x) { toast(x.message, true); } return; }
      if (act === 'reg-close') { $('[data-reg]').innerHTML = ''; return; }
      if (act === 'save') {
        b.disabled = true;
        try {
          await api(`/api/bookings/${bookingId}/squad`, { method: 'PUT', body: { player_ids: chosen.map((p) => p.id) } });
          toast('Squad saved'); onSaved && onSaved();
        } catch (x) { toast(x.message, true); if (x.status === 409) onSaved && onSaved(); }
        finally { if (b.isConnected) draw(); }
      }
    };
    host.onchange = (e) => { if (e.target.name === 'id_type') idTypeChanged(e.target.form); };
    host.onsubmit = async (e) => {
      e.preventDefault();
      const form = e.target, btn = form.querySelector('button[type="submit"]');
      btn.disabled = true;
      try { const p = await submitRegister(form); $('[data-reg]').innerHTML = ''; search.clear(); pick(p); }
      catch (x) { toast(x.message, true); }
      finally { if (btn.isConnected) btn.disabled = false; }
    };
    draw();
    host.hidden = false;
    $('[data-q]').focus();
  }

  Object.assign(MCG, { departments, playerFields, idTypeChanged, readPlayer, registerForm, submitRegister, attachSearch, squadPicker, banLine, shortDay });
}
