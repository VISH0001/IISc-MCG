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

  // Designation comes first; it decides which number is asked for.
  const DESIGNATIONS = [['student', 'Student'], ['ra', 'RA / Postdoc etc.'], ['faculty', 'Faculty'], ['officer', 'Officer']];
  const NUMBER = {
    student: { label: 'SR No. (last 5 digits)', mode: 'numeric', max: 5 },
  };
  // RA / Postdoc etc.: the Gymkhana membership as a PDF, and the date it ends (instead of a number).
  const MEMBER_MAX = 4 * 1024 * 1024;
  const today = () => new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
  const memberFields = (p = {}, ok = false) => `${p.member_doc && p.member_until ? `<p class="hint" style="margin:0">A membership PDF is saved, valid until <b>${esc(shortDay(p.member_until))}</b>${p.member_until < today() ? ' (ended)' : ''}. Upload a new one when the membership is renewed.</p>`
      : ok ? '<p class="hint" style="margin:0">The saved Gymkhana membership is fine. Upload a new one only if it has been renewed.</p>' : ''}
      <label class="f">Gymkhana membership (PDF)<input name="member_file" type="file" accept="application/pdf,.pdf"></label>
      <p class="hint" style="margin:-4px 0 0"><b>Gymkhana membership only</b> (do not upload an ID card, appointment letter etc.). An admin checks each membership a captain uploads before it counts.</p>
      <label class="f">Membership valid until<input name="member_until" type="date" min="${today()}" value="${esc(p.member_until && p.member_until >= today() ? p.member_until : '')}"></label>`;
  // The chosen PDF as a data URL, checked first.
  function readPdf(file) {
    if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') throw new Error('Please choose the Gymkhana membership as a PDF file.');
    if (file.size > MEMBER_MAX) throw new Error('The membership PDF is too large (at most 4 MB). Please upload a smaller file.');
    return new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = () => no(new Error('The file could not be read. Please choose it again.')); r.readAsDataURL(file); });
  }
  // The membership part of a form: { member_pdf, member_until }. required: a PDF must be chosen.
  async function readMember(form, required) {
    const file = form.querySelector('input[name="member_file"]')?.files[0], until = form.querySelector('input[name="member_until"]')?.value || '';
    if (required && !file) throw new Error('Please upload the Gymkhana membership (PDF).');
    if ((file || required) && !until) throw new Error('Please enter the date the Gymkhana membership ends.');
    if (until && until < today()) throw new Error('That membership has already ended. Please upload the renewed membership.');
    return { ...(file ? { member_pdf: await readPdf(file) } : {}), ...(until ? { member_until: until } : {}) };
  }
  const ALUMNI = 'Alumni email addresses cannot be used. Please use a current IISc email address.';
  const designationName = (p) => (DESIGNATIONS.find(([k]) => k === p.designation) || [])[1] || (p.id_type === 'na' ? 'Faculty / Officer' : '');

  // The fields of the "Register a player" form. p holds the values when an admin edits a player.
  // memberOk: the saved membership is fine (for a captain, who is not shown its dates).
  function playerFields(depts, p = {}, memberOk = false) {
    const d = p.designation || '', num = NUMBER[d], saved = memberOk || (p.member_doc && p.member_until && p.member_until >= today());
    return `<fieldset class="idset"><legend>Designation</legend>
        <div class="checks desig">${DESIGNATIONS.map(([v, l]) => `<label><input type="radio" name="designation" value="${v}"${v === d ? ' checked' : ''} required>${esc(l)}</label>`).join('')}</div>
        <div data-idnum${num ? '' : ' hidden'}>
          <label class="f"><span data-idlabel>${esc(num ? num.label : '')}</span>
            <input name="id_number" autocomplete="off" maxlength="${num ? num.max : 20}" inputmode="${num ? num.mode : 'text'}" value="${esc(num ? p.id_number || '' : '')}"></label>
        </div>
        <div class="stack-gap member-box" data-member data-saved="${saved ? 1 : 0}"${d === 'ra' ? '' : ' hidden'}>${memberFields(p, memberOk)}</div>
      </fieldset>
      <div class="grid-form">
        <label class="f">Name<input name="name" maxlength="60" autocomplete="off" value="${esc(p.name || '')}" required></label>
        <label class="f">Department<select name="department" required>
          <option value="">${depts.length ? 'Choose the department' : 'No departments yet: ask an admin'}</option>
          ${depts.map((x) => `<option${x === p.department ? ' selected' : ''}>${esc(x)}</option>`).join('')}</select></label>
        <label class="f">IISc email<input name="email" type="email" inputmode="email" autocapitalize="none" spellcheck="false" placeholder="name@iisc.ac.in" value="${esc(p.email || '')}" required></label>
        <label class="f">Mobile number<input name="phone" type="tel" inputmode="tel" maxlength="16" placeholder="10 digits" value="${esc(p.phone || '')}" required></label>
      </div>`;
  }
  // After a designation is chosen: show the SR No. box for students, the membership No. box for RAs and
  // postdocs, and nothing for faculty and officers. Call from a change listener.
  function designationChanged(form) {
    const d = form.querySelector('input[name="designation"]:checked')?.value || '';
    const box = form.querySelector('[data-idnum]');
    if (!box) return;
    const mbox = form.querySelector('[data-member]');
    if (mbox) mbox.hidden = d !== 'ra';
    const num = NUMBER[d], input = box.querySelector('input');
    box.hidden = !num;
    if (!num) { input.value = ''; return; }
    if (box.querySelector('[data-idlabel]').textContent !== num.label) input.value = '';
    box.querySelector('[data-idlabel]').textContent = num.label;
    input.inputMode = num.mode; input.maxLength = num.max;
    input.focus();
  }
  // The player form's values (async: an RA's membership PDF is read from the file).
  async function readPlayer(form) {
    const f = Object.fromEntries([...new FormData(form)].filter(([k]) => k !== 'member_file'));
    const email = (f.email || '').trim().toLowerCase(), n = (f.id_number || '').trim();
    if (!f.designation) throw new Error('Please choose the designation first: Student, RA / Postdoc etc., Faculty or Officer.');
    if (f.designation === 'student' && !/^\d{5}$/.test(n)) throw new Error('Please enter the last 5 digits of the SR No.');
    if (!f.name || !f.name.trim()) throw new Error("Please enter the player's name.");
    if (!f.department) throw new Error('Please choose the department.');
    if (/alumni/.test(email)) throw new Error(ALUMNI);
    if (!/^[^\s@]+@([a-z0-9-]+\.)*iisc\.ac\.in$/.test(email)) throw new Error('Please enter an IISc email address (ending in @iisc.ac.in).');
    const out = { name: f.name, department: f.department, email, phone: f.phone, designation: f.designation, id_number: NUMBER[f.designation] ? n : '' };
    if (f.designation === 'ra') Object.assign(out, await readMember(form, form.querySelector('[data-member]')?.dataset.saved !== '1'));
    return out;
  }
  // "Update the Gymkhana membership" for an RA / Postdoc player: forDate is the match it is needed for, if any.
  function memberForm(p, forDate, submitLabel = 'Save membership') {
    return `<form class="card stack-gap" data-form="member" data-pid="${p.id}" novalidate>
      <h3 style="margin:0">Update ${esc(p.name)}'s Gymkhana membership</h3>
      <p class="hint" style="margin:0">RA / Postdoc etc. need a current Gymkhana membership to play${forDate ? ` (valid on the match day, ${esc(shortDay(forDate))})` : ''}. Upload the membership as a PDF and enter the date it ends.</p>
      ${memberFields()}
      <div class="team-tools"><button class="btn primary" type="submit">${esc(submitLabel)}</button><button class="btn" type="button" data-act="reg-close">Close</button></div>
    </form>`;
  }
  async function submitMember(form, forDate) {
    const body = await readMember(form, true);
    if (forDate && body.member_until < forDate) throw new Error(`This membership ends before the match on ${shortDay(forDate)}. Please upload one that is valid on the match day.`);
    const r = await api(`/api/players/${form.dataset.pid}/membership`, { method: 'POST', body: { ...body, ...(forDate ? { for_date: forDate } : {}) } });
    toast(r.pending ? 'Sent to the admins for approval. The player can play once it is approved.' : 'Membership saved');
    return r;
  }
  async function registerForm(submitLabel = 'Register player') {
    const depts = await departments(true);
    return `<form class="card stack-gap reg-form" data-form="register" novalidate>
      <h3 style="margin:0">Register a player</h3>
      <p class="hint" style="margin:0">Check the name search first: each player is registered once, then any captain can pick them. Students and RA / Postdoc etc. get a code by email to confirm their details.</p>
      ${playerFields(depts)}
      <div class="team-tools"><button class="btn primary" type="submit">${esc(submitLabel)}</button><button class="btn" type="button" data-act="reg-close">Close</button></div>
    </form>`;
  }

  // Players confirm their own details: the first send of a player form emails them a 6-digit code (with the details),
  // and the form then asks for the code. The details are locked meanwhile; "Change the details" unlocks them.
  // Returns the server's answer once done, or null while waiting for the code.
  function lockForm(form, locked) {
    for (const el of form.querySelectorAll('input, select, textarea')) if (el.name !== 'code') el.disabled = locked;
  }
  function codeStep(form, sentTo, wait) {
    form.querySelector('[data-code-step]')?.remove();
    const tools = form.querySelector('.team-tools') || form.querySelector('button[type="submit"]');
    tools.insertAdjacentHTML('beforebegin', `<div class="stack-gap code-step" data-code-step>
      <p class="notice wait" style="margin:0">We emailed a 6-digit code to <b>${esc(sentTo)}</b>, with the details above. Ask the player to check them and share the code with you. It works for 5 minutes.</p>
      <label class="f">Code from the player<input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="6 digits"></label>
      <p class="hint" style="margin:0"><button class="linkish" type="button" data-code="resend">Send a new code</button> · <button class="linkish" type="button" data-code="edit">Change the details</button></p>
    </div>`);
    const btn = form.querySelector('button[type="submit"]');
    if (!btn.dataset.label) btn.dataset.label = btn.textContent;
    btn.textContent = 'Confirm with the code';
    form.querySelector('input[name="code"]').focus();
    MCG.cooldown(form.querySelector('[data-code="resend"]'), wait);
  }
  async function sendCoded(form, url, extra = {}) {
    if (!form.dataset.codeBound) {
      form.dataset.codeBound = '1';
      form.addEventListener('click', async (e) => {
        const b = e.target.closest('[data-code]');
        if (!b) return;
        e.stopPropagation();
        if (b.dataset.code === 'edit') {
          form.querySelector('[data-code-step]')?.remove(); form._body = null; lockForm(form, false);
          const btn = form.querySelector('button[type="submit"]'); btn.textContent = btn.dataset.label || btn.textContent;
          return;
        }
        b.disabled = true;
        try {
          const r = await api(url, { method: 'POST', body: form._body });
          toast(r.again ? 'A code was sent less than 2 minutes ago and still works. Ask the player to check their email, including spam.' : `New code sent to ${r.sent_to}`);
          MCG.cooldown(b, r.wait);
        } catch (x) { toast(x.message, true); MCG.cooldown(b, x.data?.wait); }
      });
    }
    if (form._body && form.querySelector('[data-code-step]')) {
      const code = form.querySelector('input[name="code"]').value.replace(/\s/g, '');
      if (!/^\d{6}$/.test(code)) throw new Error('Please enter the 6-digit code the player received.');
      return api(url, { method: 'POST', body: { ...form._body, code } });
    }
    const body = { ...(await readPlayer(form)), ...extra };
    const r = await api(url, { method: 'POST', body });
    if (!r.code_sent) return r;
    form._body = body; lockForm(form, true); codeStep(form, r.sent_to, r.wait);
    toast(`Code sent to ${r.sent_to}`);
    return null;
  }
  // Sends a filled-in registration form. Returns the new player {id, name, department}, or null while the code is awaited.
  async function submitRegister(form) {
    const r = await sendCoded(form, '/api/players');
    if (!r) return null;
    toast(r.brought_back ? `${r.player.name} is back as a player` : `${r.player.name} is registered${r.member_pending ? '. Their Gymkhana membership is waiting for an admin\'s approval' : ''}`);
    return { ...r.player, member_pending: !!r.member_pending };
  }
  // "Update profile": a player asked to confirm their profile (picked at random, or 6 months since the last time).
  // The captain or admin checks the details (captains type the SR No., which they are not shown), the player gets a
  // code. forDate: the match it is for (an RA's membership must be valid then).
  async function verifyForm(p, forDate, submitLabel = 'Send the code') {
    const depts = await departments();
    return `<form class="card stack-gap reg-form" data-form="verify" data-pid="${p.id}" novalidate>
      <h3 style="margin:0">Update ${esc(p.name)}'s profile</h3>
      <p class="hint" style="margin:0">${esc(p.name)} needs to confirm their details before they can be added to a squad. Check the details below with the player and correct anything that has changed${p.designation === 'student' && !p.id_number ? ', and type their SR No. (last 5 digits)' : ''}. The player then gets a code by email to confirm them.</p>
      ${playerFields(depts, p, !!p.member_ok)}
      <div class="team-tools"><button class="btn primary" type="submit">${esc(submitLabel)}</button><button class="btn" type="button" data-act="reg-close">Close</button></div>
    </form>`;
  }
  async function submitVerify(form, forDate) {
    const r = await sendCoded(form, `/api/players/${form.dataset.pid}/verify`, forDate ? { for_date: forDate } : {});
    if (!r) return null;
    toast(`${r.player.name}'s profile is confirmed${r.member_pending ? '. Their Gymkhana membership is waiting for an admin\'s approval' : ''}`);
    return { ...r.player, member_pending: !!r.member_pending };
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
  // intro: optional HTML (already escaped) shown above the list, e.g. where a pre-filled squad came from.
  // approval: the match is over and this is a captain, so a change is sent to the admins with a reason.
  function squadPicker(host, { bookingId, players, min, max, limit, onSaved, onClose, intro, date, approval }) {
    let chosen = players.map((p) => ({ id: p.id, name: p.name, department: p.department }));
    const initial = new Map(players.map((p) => [p.id, p.name]));
    if (approval) intro = `<b>The match is over, so changes need an admin's approval.</b> Make the changes, tap Save squad, and give the reason for each change. The squad stays as it is until an admin approves.${intro ? '<br>' + intro : ''}`;
    host.innerHTML = `<div class="picker-box stack-gap">
      <h3 style="margin:0">Choose your squad</h3>
      <p class="hint" style="margin:0">Search the registered players by name and tap one to add them. A squad has ${min} to ${max} players. Each player can play ${limit} ${limit === 1 ? 'match' : 'matches'} in this booking cycle.</p>
      ${intro ? `<div class="notice wait picker-intro" style="margin:0">${intro}</div>` : ''}
      <ol class="chosen" data-chosen></ol>
      <p class="squad-count" data-count aria-live="polite"></p>
      <label class="f">Add a player<input type="search" data-q placeholder="Type a player's name" autocomplete="off" autocapitalize="words" spellcheck="false" enterkeyhint="search"></label>
      <ul class="suggest" data-sugg hidden></ul>
      <p class="hint" style="margin:0">Not in the list? <button class="linkish" type="button" data-act="reg-open">Register a player</button> · <a href="/dashboard#players">See all players</a></p>
      <div data-reg></div>
      <div data-reason hidden></div>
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
    let updating = null; // the player whose membership or profile is being updated
    const pick = async (p) => {
      if (p.fix === 'verify') {
        updating = p;
        try { $('[data-reg]').innerHTML = await verifyForm(p, date); } catch (x) { toast(x.message, true); return; }
        $('[data-reg]').scrollIntoView({ block: 'nearest' });
        return;
      }
      if (p.needs_member) {
        updating = p;
        $('[data-reg]').innerHTML = memberForm(p, date, 'Save and add to squad');
        $('[data-reg]').scrollIntoView({ block: 'nearest' });
        return;
      }
      if (chosen.some((c) => c.id === p.id)) return toast(`${p.name} is already chosen.`, true);
      if (chosen.length >= max) return toast(`A squad can have at most ${max} players.`, true);
      chosen.push({ id: p.id, name: p.name, department: p.department }); draw();
    };
    const search = attachSearch($('[data-q]'), $('[data-sugg]'), {
      booking: bookingId, onPick: pick,
      decorate: (p) => chosen.some((c) => c.id === p.id) ? { disabled: true, note: 'Already chosen' }
        : p.fix ? { disabled: false, note: `${p.why} · tap to update it` }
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
      if (act === 'reg-open') { try { $('[data-reg]').innerHTML = await registerForm('Register and add to squad'); $('[data-reg] input[name="name"]').value = $('[data-q]').value; $('[data-reg] input[name="designation"]').focus(); } catch (x) { toast(x.message, true); } return; }
      if (act === 'reg-close') { $('[data-reg]').innerHTML = ''; return; }
      if (act === 'reason-back') { $('[data-reason]').hidden = true; $('[data-reason]').innerHTML = ''; return; }
      if (act === 'save' && approval) {
        const ids = new Set(chosen.map((p) => p.id));
        const added = chosen.filter((p) => !initial.has(p.id)).map((p) => p.name), removed = [...initial].filter(([id]) => !ids.has(id)).map(([, n]) => n);
        if (!added.length && !removed.length) return toast('Nothing has changed.', true);
        const box = $('[data-reason]');
        box.hidden = false;
        box.innerHTML = `<div class="notice wait stack-gap" style="margin:0">
          <b>These changes will be sent to the admins for approval:</b>
          <div>${added.length ? `Add: ${esc(added.join(', '))}<br>` : ''}${removed.length ? `Remove: ${esc(removed.join(', '))}` : ''}</div>
          <label class="f">Mention the reason for each change<textarea rows="4" data-why maxlength="2000" placeholder="For example: Player A played in place of Player B, who could not come."></textarea></label>
          <div class="team-tools"><button class="btn primary" type="button" data-act="send-approval">Send for approval</button><button class="btn" type="button" data-act="reason-back">Back</button></div>
        </div>`;
        box.querySelector('[data-why]').focus();
        return;
      }
      if (act === 'send-approval') {
        const why = $('[data-why]').value.trim();
        if (why.length < 3) return toast('Mention the reason for each change.', true);
        b.disabled = true;
        try {
          const r = await api(`/api/bookings/${bookingId}/squad`, { method: 'PUT', body: { player_ids: chosen.map((p) => p.id), reason: why } });
          toast(r.unchanged ? 'Nothing has changed.' : r.emailed ? 'Sent to the admins for approval' : 'Sent for approval. The email to the admins could not be sent, but they can see it on the site.');
          onSaved && onSaved();
        } catch (x) { toast(x.message, true); } finally { if (b.isConnected) b.disabled = false; }
        return;
      }
      if (act === 'save') {
        b.disabled = true;
        try {
          await api(`/api/bookings/${bookingId}/squad`, { method: 'PUT', body: { player_ids: chosen.map((p) => p.id) } });
          toast('Squad saved'); onSaved && onSaved();
        } catch (x) { toast(x.message, true); if (x.status === 409) onSaved && onSaved(); }
        finally { if (b.isConnected) draw(); }
      }
    };
    host.onchange = (e) => { if (e.target.name === 'designation') designationChanged(e.target.form); };
    host.onsubmit = async (e) => {
      e.preventDefault();
      const form = e.target, btn = form.querySelector('button[type="submit"]');
      btn.disabled = true;
      try {
        if (form.dataset.form === 'member') {
          const r = await submitMember(form, date);
          const p = { ...updating, needs_member: false, fix: '' }; updating = null;
          $('[data-reg]').innerHTML = ''; search.clear(); if (!r.pending) pick(p); return;
        }
        if (form.dataset.form === 'verify') {
          const done = await submitVerify(form, date);
          if (!done) return;
          const p = { ...updating, ...done, needs_member: false, fix: '' }; updating = null;
          $('[data-reg]').innerHTML = ''; search.clear();
          if (!(done.member_pending && p.designation === 'ra' && !p.member_ok)) pick(p);
          return;
        }
        const p = await submitRegister(form);
        if (!p) return;
        $('[data-reg]').innerHTML = ''; search.clear(); if (!p.member_pending) pick(p);
      }
      catch (x) { toast(x.message, true); }
      finally { if (btn.isConnected) btn.disabled = false; }
    };
    draw();
    host.hidden = false;
    $('[data-q]').focus();
  }

  Object.assign(MCG, { departments, playerFields, designationChanged, designationName, readPlayer, registerForm, submitRegister, verifyForm, submitVerify, attachSearch, squadPicker, banLine, shortDay, memberForm, submitMember, ALUMNI });
}
