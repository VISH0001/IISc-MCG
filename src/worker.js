// IISc MCG slot booking: the server part.
// Runs on Cloudflare Workers. Handles /api/* requests and stores everything in a D1 database.
// Every other address is served from the files in /public.

const IST_OFFSET_MS = 330 * 60 * 1000; // India Standard Time, UTC+05:30 (no daylight saving)
const SESSION_DAYS = 30; // you stay logged in while you use the site at least once a month
const PBKDF2_ITERATIONS = 100000;
const COOKIE = 'mcg_sid';
const MAX_FAILS_PER_USER = 5; // failed logins allowed per username in 15 minutes
const MAX_FAILS_PER_IP = 30;
const TEAMS_PER_SLOT = 2; // each slot is a match between two teams
const MIN_SQUAD = 11, MAX_SQUAD = 20; // players per squad
const HOUR = 3600000;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     username TEXT NOT NULL UNIQUE COLLATE NOCASE,
     role TEXT NOT NULL CHECK (role IN ('ceo', 'admin', 'captain')),
     team TEXT, phone TEXT,
     pass_salt TEXT NOT NULL, pass_hash TEXT NOT NULL,
     created_at INTEGER NOT NULL, created_by INTEGER)`,
  `CREATE TABLE IF NOT EXISTS sessions (
     token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS login_failures (fail_key TEXT NOT NULL, at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS login_failures_by_key ON login_failures (fail_key, at)`,
  `CREATE TABLE IF NOT EXISTS slots (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     weekday INTEGER NOT NULL CHECK (weekday BETWEEN 0 AND 6),
     start_time TEXT NOT NULL, end_time TEXT NOT NULL, label TEXT NOT NULL DEFAULT '')`,
  `CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, val TEXT)`,
  `CREATE TABLE IF NOT EXISTS bookings (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     date TEXT NOT NULL, start_time TEXT NOT NULL, end_time TEXT NOT NULL, label TEXT NOT NULL DEFAULT '',
     team TEXT NOT NULL, captain_id INTEGER, created_by INTEGER, created_at INTEGER NOT NULL,
     seat INTEGER NOT NULL DEFAULT 1,
     UNIQUE (date, start_time, seat))`,
  `CREATE INDEX IF NOT EXISTS bookings_by_captain ON bookings (captain_id, date)`,
  `CREATE INDEX IF NOT EXISTS bookings_by_slot ON bookings (date, start_time)`,
  `CREATE TABLE IF NOT EXISTS push_subs (
     id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, endpoint TEXT NOT NULL UNIQUE,
     p256dh TEXT NOT NULL, auth TEXT NOT NULL, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS push_sent (booking_id INTEGER NOT NULL, stage TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (booking_id, stage))`,
  `CREATE TABLE IF NOT EXISTS squads (
     booking_id INTEGER PRIMARY KEY, players TEXT NOT NULL, updated_at INTEGER NOT NULL, updated_by INTEGER)`,
  `CREATE TABLE IF NOT EXISTS bans (
     id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, name TEXT NOT NULL, reason TEXT NOT NULL,
     created_by INTEGER, created_at INTEGER NOT NULL)`,
];

// ---------- small helpers ----------
const enc = new TextEncoder();
const b64e = (bytes) => btoa(String.fromCharCode(...bytes));
const b64d = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');

class HttpError extends Error {
  constructor(status, message, extra) { super(message); this.status = status; this.extra = extra; }
}
const fail = (status, message, extra) => { throw new HttpError(status, message, extra); };

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
}

async function readBody(request) {
  const text = await request.text();
  if (text.length > 20000) fail(413, 'Request too large.');
  if (!text) return {};
  try { const v = JSON.parse(text); return v && typeof v === 'object' ? v : {}; } catch { fail(400, 'Bad request.'); }
}

// Time in India
function istNow() {
  const d = new Date(Date.now() + IST_OFFSET_MS).toISOString();
  return { date: d.slice(0, 10), hm: d.slice(11, 16), ms: Date.now() };
}
const weekdayOf = (date) => new Date(date + 'T00:00:00Z').getUTCDay();
const addDays = (date, n) => new Date(Date.parse(date + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);

// ---------- validation ----------
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s + 'T00:00:00Z'));
const isTime = (s) => typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
function text(v, max, what, required = true) {
  const s = typeof v === 'string' ? v.trim() : '';
  if (required && !s) fail(400, `Please enter ${what}.`);
  if (s.length > max) fail(400, `${what[0].toUpperCase() + what.slice(1)} is too long (max ${max} characters).`);
  return s;
}
function username(v) {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!/^[A-Za-z0-9._-]{3,32}$/.test(s)) fail(400, 'Username must be 3–32 letters, numbers, dots, dashes or underscores.');
  return s;
}
function password(v) {
  if (typeof v !== 'string' || v.length < 4 || v.length > 128) fail(400, 'Password must be at least 4 characters.');
  return v;
}
function slotTimes(body) {
  const start = body.start, end = body.end === '00:00' ? '24:00' : body.end;
  if (!isTime(start) || !(isTime(end) || end === '24:00')) fail(400, 'Please enter a valid start and end time.');
  if (end <= start) fail(400, 'The end time must be after the start time.');
  return { start, end, label: text(body.label, 40, 'a slot name', false) };
}

// ---------- passwords and sessions ----------
async function hashPassword(pw, saltB64) {
  const salt = saltB64 ? b64d(saltB64) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: PBKDF2_ITERATIONS }, key, 256);
  return { salt: b64e(salt), hash: b64e(new Uint8Array(bits)) };
}
function sameString(a, b) {
  if (a.length !== b.length) return false;
  let x = 0;
  for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return x === 0;
}
const sha256 = async (s) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s))));

function getCookie(request, name) {
  const all = request.headers.get('cookie') || '';
  for (const part of all.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}
const cookieHeader = (value, maxAge) =>
  `${COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;

async function currentUser(env, request) {
  const token = getCookie(request, COOKIE);
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
  const tokenHash = await sha256(token);
  const row = await env.DB.prepare(
    `SELECT u.id, u.username, u.role, u.team, u.phone, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`).bind(tokenHash, Date.now()).first();
  if (!row) return null;
  // Keep active users logged in: push the expiry forward, at most once a day.
  const full = SESSION_DAYS * 86400000;
  if (row.expires_at - Date.now() < full - 86400000) {
    await env.DB.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').bind(Date.now() + full, tokenHash).run();
    row.renewCookie = cookieHeader(token, SESSION_DAYS * 86400);
  }
  return row;
}
const publicUser = (u) => ({ id: u.id, username: u.username, role: u.role, team: u.team || '', phone: u.phone || '' });
const isStaff = (u) => u && (u.role === 'ceo' || u.role === 'admin');

// ---------- reminders sent to the captain's own browser (Web Push) ----------
const b64u = (bytes) => b64e(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64ud = (s) => b64d(String(s).replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((String(s).length + 3) % 4));
const concat = (...parts) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let i = 0; for (const p of parts) { out.set(p, i); i += p.length; } return out; };
async function hmac(key, data) {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, data));
}
// The site's own signing keys for push messages. Made once and kept in the database, never in the code.
async function vapidKeys(env) {
  const read = async () => { const r = await env.DB.prepare(`SELECT val FROM settings WHERE name = 'vapid'`).first(); return r && JSON.parse(r.val); };
  let v = await read();
  if (!v) {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const pub = b64u(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey)));
    await env.DB.prepare(`INSERT OR IGNORE INTO settings (name, val) VALUES ('vapid', ?)`).bind(JSON.stringify({ pub, jwk: await crypto.subtle.exportKey('jwk', kp.privateKey) })).run();
    v = await read();
  }
  return v;
}
async function vapidHeader(endpoint, keys, subject) {
  const part = (o) => b64u(enc.encode(JSON.stringify(o)));
  const unsigned = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject })}`;
  const key = await crypto.subtle.importKey('jwk', keys.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(unsigned)));
  return `vapid t=${unsigned}.${b64u(sig)}, k=${keys.pub}`;
}
// Encrypts a message for one browser (RFC 8291, aes128gcm).
async function encryptPush(sub, text) {
  const uaPublic = b64ud(sub.p256dh), authSecret = b64ud(sub.auth);
  const local = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', local.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, local.privateKey, 256));
  const prkKey = await hmac(authSecret, shared);
  const ikm = (await hmac(prkKey, concat(enc.encode('WebPush: info\0'), uaPublic, asPublic, new Uint8Array([1])))).slice(0, 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, concat(enc.encode('Content-Encoding: aes128gcm\0'), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk, concat(enc.encode('Content-Encoding: nonce\0'), new Uint8Array([1])))).slice(0, 12);
  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, concat(enc.encode(text), new Uint8Array([2]))));
  const head = new Uint8Array(86);
  head.set(salt, 0); new DataView(head.buffer).setUint32(16, 4096); head[20] = 65; head.set(asPublic, 21);
  return concat(head, sealed);
}
// Only the browsers' own push services may receive messages.
function pushHostAllowed(endpoint, env) {
  let u; try { u = new URL(endpoint); } catch { return false; }
  if (env.PUSH_TEST_ORIGIN && u.origin === env.PUSH_TEST_ORIGIN) return true; // local testing only
  return u.protocol === 'https:' && /(^|\.)(googleapis\.com|mozilla\.com|push\.apple\.com|notify\.windows\.com|mozaws\.net)$/.test(u.hostname);
}
async function sendPush(env, sub, message) {
  const keys = await vapidKeys(env);
  const site = (await env.DB.prepare(`SELECT val FROM settings WHERE name = 'site_origin'`).first())?.val || 'https://mcg.iisc.workers.dev';
  try {
    const res = await fetch(sub.endpoint, {
      method: 'POST',
      headers: { Authorization: await vapidHeader(sub.endpoint, keys, site), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: 'high' },
      body: await encryptPush(sub, JSON.stringify(message)),
    });
    if (res.status === 404 || res.status === 410) await env.DB.prepare('DELETE FROM push_subs WHERE id = ?').bind(sub.id).run();
    return res.ok;
  } catch (e) { console.error('push failed', e); return false; }
}
// Runs every 15 minutes: reminds captains whose squad (at least 11 players) is still missing.
async function sendReminders(env) {
  await ensureDatabase(env);
  const now = istNow();
  const { results } = await env.DB.prepare(`SELECT b.id, b.date, b.start_time, b.end_time, b.team, b.captain_id,
      (SELECT o.team FROM bookings o WHERE o.date = b.date AND o.start_time = b.start_time AND o.id != b.id) AS opponent
    FROM bookings b LEFT JOIN squads q ON q.booking_id = b.id
    WHERE b.date BETWEEN ? AND ? AND b.captain_id IS NOT NULL AND COALESCE(json_array_length(q.players), 0) < ?
      AND EXISTS (SELECT 1 FROM push_subs p WHERE p.user_id = b.captain_id)
    ORDER BY b.date, b.start_time LIMIT 20`).bind(now.date, addDays(now.date, 2), MIN_SQUAD).all();
  let sent = 0;
  for (const b of results) {
    const left = matchStart(b.date, b.start_time) - Date.now();
    if (left <= 0 || left > 24 * HOUR) continue;
    const stage = left <= 3 * HOUR ? '3h' : '24h';
    if (await env.DB.prepare('SELECT 1 AS x FROM push_sent WHERE booking_id = ? AND stage = ?').bind(b.id, stage).first()) continue;
    const { results: subs } = await env.DB.prepare('SELECT * FROM push_subs WHERE user_id = ? LIMIT 5').bind(b.captain_id).all();
    const hrs = Math.max(1, Math.round(left / HOUR));
    const message = {
      title: `Squad needed: ${b.team} vs ${b.opponent || 'Open'}`,
      body: `Your match starts in about ${hrs} hour${hrs === 1 ? '' : 's'}. Add at least ${MIN_SQUAD} players before it starts.`,
      url: `/match?date=${b.date}&start=${encodeURIComponent(b.start_time)}`, tag: `squad-${b.id}`,
    };
    let ok = 0;
    for (const sub of subs) { if (sent >= 30) break; ok += (await sendPush(env, sub, message)) ? 1 : 0; sent++; }
    if (ok) await env.DB.prepare('INSERT OR IGNORE INTO push_sent (booking_id, stage, at) VALUES (?, ?, ?)').bind(b.id, stage, Date.now()).run();
    if (sent >= 30) break;
  }
  return sent;
}

// ---------- database setup ----------
let schemaReady = null;
// Older databases allowed one team per slot. Move them to the two-team layout, keeping every booking.
async function upgradeBookings(env) {
  const { results } = await env.DB.prepare('PRAGMA table_info(bookings)').all();
  if (results.some((c) => c.name === 'seat')) return;
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE bookings_v2 (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT NOT NULL, start_time TEXT NOT NULL, end_time TEXT NOT NULL, label TEXT NOT NULL DEFAULT '',
      team TEXT NOT NULL, captain_id INTEGER, created_by INTEGER, created_at INTEGER NOT NULL,
      seat INTEGER NOT NULL DEFAULT 1, UNIQUE (date, start_time, seat))`),
    env.DB.prepare(`INSERT INTO bookings_v2 (id, date, start_time, end_time, label, team, captain_id, created_by, created_at, seat)
      SELECT id, date, start_time, end_time, label, team, captain_id, created_by, created_at, 1 FROM bookings`),
    env.DB.prepare('DROP TABLE bookings'),
    env.DB.prepare('ALTER TABLE bookings_v2 RENAME TO bookings'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS bookings_by_captain ON bookings (captain_id, date)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS bookings_by_slot ON bookings (date, start_time)'),
  ]);
}
async function ensureDatabase(env) {
  if (!env.DB) fail(500, 'The database is not connected yet. Check the Cloudflare build log.');
  if (!schemaReady) schemaReady = env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s))).then(() => upgradeBookings(env)).catch((e) => { schemaReady = null; throw e; });
  await schemaReady;
  // First run: create the CEO and the first admin from the INITIAL_PASSWORD secret.
  const { n } = await env.DB.prepare('SELECT COUNT(*) AS n FROM users').first();
  if (n === 0) {
    if (!env.INITIAL_PASSWORD) return false;
    const now = Date.now();
    for (const [name, role] of [['CEO', 'ceo'], ['admin1', 'admin']]) {
      const { salt, hash } = await hashPassword(env.INITIAL_PASSWORD);
      await env.DB.prepare(`INSERT OR IGNORE INTO users (username, role, pass_salt, pass_hash, created_at) VALUES (?, ?, ?, ?, ?)`)
        .bind(name, role, salt, hash, now).run();
    }
  }
  return true;
}

async function getSettings(env) {
  const { results } = await env.DB.prepare('SELECT name, val FROM settings').all();
  const s = Object.fromEntries(results.map((r) => [r.name, r.val]));
  const openAt = s.open_at ? Number(s.open_at) : null;
  const until = s.until || null;
  const perTeam = Math.max(1, Number(s.per_team) || 2);
  const hours = (v, d) => (v === undefined || v === null || v === '' || isNaN(Number(v)) ? d : Number(v));
  const now = istNow();
  let state = 'closed';
  if (openAt) state = now.ms < openAt ? 'scheduled' : (until && until < now.date ? 'ended' : 'open');
  return { state, open_at: openAt, until, per_team: perTeam, cancel_hours: hours(s.cancel_hours, 24), squad_hours: hours(s.squad_hours, 48) };
}

// When a match starts, as a moment in time.
const matchStart = (date, start) => Date.parse(`${date}T${start}:00Z`) - IST_OFFSET_MS;
const minutes = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5)); // "24:00" is 1440
const matchEnd = (date, start, end) => matchStart(date, start) + Math.max(0, minutes(end) - minutes(start)) * 60000;
// A squad of at least 11 is due before the match starts. Captains can keep changing it until
// a set number of hours after the match ends, for last-minute changes.
const squadDeadline = (b, settings) => matchEnd(b.date, b.start_time, b.end_time) + settings.squad_hours * HOUR;
const cancelDeadline = (b, settings) => matchStart(b.date, b.start_time) - settings.cancel_hours * HOUR;

function squadList(v) {
  const raw = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/\r?\n/) : [];
  const names = raw.map((x) => String(x ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (names.length < MIN_SQUAD) fail(400, `Please add at least ${MIN_SQUAD} players. You have ${names.length}.`);
  if (names.length > MAX_SQUAD) fail(400, `A squad can have at most ${MAX_SQUAD} players.`);
  const seen = new Set();
  for (const n of names) {
    if (n.length > 40) fail(400, `This name is too long: ${n.slice(0, 40)}…`);
    if (seen.has(n.toLowerCase())) fail(400, `${n} is listed twice.`);
    seen.add(n.toLowerCase());
  }
  return names;
}

// Slots for a range of dates: weekly slots plus anything already booked.
async function schedule(env, from, days) {
  const to = addDays(from, days - 1);
  const [{ results: slots }, { results: books }] = await env.DB.batch([
    env.DB.prepare('SELECT id, weekday, start_time, end_time, label FROM slots ORDER BY start_time'),
    env.DB.prepare(`SELECT b.id, b.date, b.start_time, b.end_time, b.label, b.team, b.captain_id, b.seat,
        COALESCE(json_array_length(q.players), 0) AS squad
      FROM bookings b LEFT JOIN squads q ON q.booking_id = b.id WHERE b.date BETWEEN ? AND ? ORDER BY b.start_time, b.seat`).bind(from, to),
  ]);
  const out = [];
  for (let i = 0; i < days; i++) {
    const date = addDays(from, i), wd = weekdayOf(date);
    const list = slots.filter((s) => s.weekday === wd).map((s) => ({ slot_id: s.id, start: s.start_time, end: s.end_time, label: s.label, bookings: [] }));
    for (const b of books.filter((b) => b.date === date)) {
      let match = list.find((s) => s.start === b.start_time);
      if (!match) list.push(match = { slot_id: null, start: b.start_time, end: b.end_time, label: b.label, bookings: [] });
      match.bookings.push({ id: b.id, team: b.team, captain_id: b.captain_id, seat: b.seat, squad: b.squad });
    }
    list.sort((a, b) => a.start.localeCompare(b.start));
    out.push({ date, slots: list });
  }
  return out;
}

// ---------- the API ----------
async function api(request, env, url, ctx = {}) {
  const method = request.method;
  const path = url.pathname.replace(/\/+$/, '');
  // Requests that change something must come from this site's own pages.
  if (method !== 'GET' && request.headers.get('x-mcg') !== '1') fail(403, 'Request blocked.');

  const ready = await ensureDatabase(env);
  const me = await currentUser(env, request);
  if (me && me.renewCookie) ctx.renewCookie = me.renewCookie;
  const needUser = () => me || fail(401, 'Please log in.');
  const needStaff = () => (isStaff(needUser()) ? me : fail(403, 'Only admins can do this.'));
  const now = istNow();

  // --- public schedule ---
  if (path === '/api/schedule' && method === 'GET') {
    const from = isDate(url.searchParams.get('from')) ? url.searchParams.get('from') : now.date;
    const days = Math.min(62, Math.max(1, Number(url.searchParams.get('days')) || 7));
    const [settings, list] = await Promise.all([getSettings(env), schedule(env, from, days)]);
    const staff = isStaff(me);
    for (const d of list) for (const s of d.slots) {
      s.bookings = s.bookings.map((b) => staff || (me && b.captain_id === me.id) ? b : { team: b.team, seat: b.seat, squad: b.squad });
    }
    return json({ today: now.date, now: now.hm, server_ms: Date.now(), teams_per_slot: TEAMS_PER_SLOT, booking: settings, days: list });
  }

  // --- login / logout / me ---
  if (path === '/api/login' && method === 'POST') {
    if (!ready) fail(503, 'Setup is not finished: add the INITIAL_PASSWORD secret in Cloudflare, then try again.');
    const body = await readBody(request);
    const name = typeof body.username === 'string' ? body.username.trim() : '';
    const pw = typeof body.password === 'string' ? body.password : '';
    if (!name || !pw) fail(400, 'Please enter your username and password.');
    const ip = request.headers.get('cf-connecting-ip') || 'unknown';
    const since = Date.now() - 15 * 60 * 1000;
    const keys = ['u:' + name.toLowerCase(), 'ip:' + ip];
    const [{ n: userFails }, { n: ipFails }] = await Promise.all(keys.map((k) =>
      env.DB.prepare('SELECT COUNT(*) AS n FROM login_failures WHERE fail_key = ? AND at > ?').bind(k, since).first()));
    if (userFails >= MAX_FAILS_PER_USER || ipFails >= MAX_FAILS_PER_IP) fail(429, 'Too many wrong attempts. Please wait 15 minutes and try again.');
    const user = await env.DB.prepare('SELECT * FROM users WHERE username = ?').bind(name).first();
    const check = await hashPassword(pw, user ? user.pass_salt : undefined);
    if (!user || !sameString(check.hash, user.pass_hash)) {
      await env.DB.batch([
        ...keys.map((k) => env.DB.prepare('INSERT INTO login_failures (fail_key, at) VALUES (?, ?)').bind(k, Date.now())),
        env.DB.prepare('DELETE FROM login_failures WHERE at < ?').bind(Date.now() - 86400000),
      ]);
      fail(401, 'Wrong username or password.');
    }
    const token = hex(crypto.getRandomValues(new Uint8Array(32)));
    await env.DB.batch([
      env.DB.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').bind(await sha256(token), user.id, Date.now() + SESSION_DAYS * 86400000),
      env.DB.prepare('DELETE FROM login_failures WHERE fail_key = ?').bind(keys[0]),
      env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(Date.now()),
    ]);
    return json({ user: publicUser(user) }, 200, { 'set-cookie': cookieHeader(token, SESSION_DAYS * 86400) });
  }
  if (path === '/api/logout' && method === 'POST') {
    const token = getCookie(request, COOKIE);
    if (token) await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256(token)).run();
    return json({ ok: true }, 200, { 'set-cookie': cookieHeader('', 0) });
  }
  if (path === '/api/me' && method === 'GET') {
    if (!me) return json({ user: null });
    const ban = me.role === 'captain'
      ? await env.DB.prepare('SELECT reason, created_at FROM bans WHERE user_id = ? ORDER BY id DESC').bind(me.id).first() : null;
    return json({ user: publicUser(me), ban });
  }
  if (path === '/api/me/password' && method === 'POST') {
    needUser();
    const body = await readBody(request);
    const row = await env.DB.prepare('SELECT pass_salt, pass_hash FROM users WHERE id = ?').bind(me.id).first();
    const check = await hashPassword(typeof body.current === 'string' ? body.current : '', row.pass_salt);
    if (!sameString(check.hash, row.pass_hash)) fail(400, 'Your current password is wrong.');
    const { salt, hash } = await hashPassword(password(body.next));
    const token = getCookie(request, COOKIE);
    await env.DB.batch([
      env.DB.prepare('UPDATE users SET pass_salt = ?, pass_hash = ? WHERE id = ?').bind(salt, hash, me.id),
      env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').bind(me.id, await sha256(token)),
    ]);
    return json({ ok: true });
  }

  // --- booking window settings ---
  if (path === '/api/settings' && method === 'GET') { needUser(); return json(await getSettings(env)); }
  if (path === '/api/settings' && method === 'PUT') {
    needStaff();
    const body = await readBody(request);
    const current = await getSettings(env);
    const put = (name, val) => env.DB.prepare('INSERT OR REPLACE INTO settings (name, val) VALUES (?, ?)').bind(name, val);
    const stmts = [];
    // Start now, schedule, stop, or keep the current state and only change the limits.
    if (body.mode === 'now' || body.mode === 'later') {
      if (!isDate(body.until)) fail(400, 'Please pick the last date teams can book.');
      if (body.until < now.date) fail(400, 'The last bookable date cannot be in the past.');
      let openAt = Date.now();
      if (body.mode === 'later') {
        if (typeof body.open_at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(body.open_at)) fail(400, 'Please pick the date and time booking opens.');
        openAt = Date.parse(body.open_at + ':00Z') - IST_OFFSET_MS;
        if (!(openAt > Date.now())) fail(400, 'The opening time must be in the future.');
        if (body.until < body.open_at.slice(0, 10)) fail(400, 'The last bookable date must be on or after the day booking opens.');
      }
      stmts.push(put('open_at', String(openAt)), put('until', body.until));
    } else if (body.mode === 'closed') {
      stmts.push(put('open_at', ''));
    } else if (body.mode === 'keep') {
      if (body.until !== undefined) {
        if (!isDate(body.until)) fail(400, 'Please pick the last date teams can book.');
        if (body.until < now.date) fail(400, 'The last bookable date cannot be in the past.');
        stmts.push(put('until', body.until));
      }
    } else fail(400, 'Please choose what to do with booking.');
    for (const [key, label] of [['cancel_hours', 'Cancellation cut-off'], ['squad_hours', 'Squad editing time after the match']]) {
      if (body[key] === undefined) continue;
      const h = Number(body[key]);
      if (!Number.isInteger(h) || h < 0 || h > 336) fail(400, `${label} must be a whole number of hours from 0 to 336.`);
      stmts.push(put(key, String(h)));
    }
    if (body.per_team !== undefined) {
      const perTeam = Number(body.per_team);
      if (!Number.isInteger(perTeam) || perTeam < 1 || perTeam > 50) fail(400, 'Slots per team must be a whole number from 1 to 50.');
      stmts.push(put('per_team', String(perTeam)));
    }
    if (!stmts.length) return json(current);
    await env.DB.batch(stmts);
    return json(await getSettings(env));
  }

  // --- weekly slots ---
  if (path === '/api/slots' && method === 'GET') {
    needStaff();
    const { results } = await env.DB.prepare('SELECT id, weekday, start_time AS start, end_time AS end, label FROM slots ORDER BY weekday, start_time').all();
    return json({ slots: results });
  }
  if (path === '/api/slots' && method === 'POST') {
    needStaff();
    const body = await readBody(request);
    const { start, end, label } = slotTimes(body);
    const days = Array.isArray(body.weekdays) ? [...new Set(body.weekdays.map(Number))].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6) : [];
    if (!days.length) fail(400, 'Please choose at least one day of the week.');
    const clash = await env.DB.prepare(`SELECT weekday FROM slots WHERE weekday IN (${days.map(() => '?').join(',')}) AND start_time < ? AND end_time > ? LIMIT 1`)
      .bind(...days, end, start).first();
    if (clash) fail(409, `This overlaps a slot that already exists on ${['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][clash.weekday]}.`);
    await env.DB.batch(days.map((d) => env.DB.prepare('INSERT INTO slots (weekday, start_time, end_time, label) VALUES (?, ?, ?, ?)').bind(d, start, end, label)));
    return json({ ok: true });
  }
  if (path === '/api/slots/copy' && method === 'POST') {
    needStaff();
    const body = await readBody(request);
    const from = Number(body.from);
    const to = Array.isArray(body.to) ? [...new Set(body.to.map(Number))].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6 && d !== from) : [];
    if (!(from >= 0 && from <= 6) || !to.length) fail(400, 'Please choose the days to copy to.');
    const { results } = await env.DB.prepare('SELECT start_time, end_time, label FROM slots WHERE weekday = ?').bind(from).all();
    await env.DB.batch([
      env.DB.prepare(`DELETE FROM slots WHERE weekday IN (${to.map(() => '?').join(',')})`).bind(...to),
      ...to.flatMap((d) => results.map((s) => env.DB.prepare('INSERT INTO slots (weekday, start_time, end_time, label) VALUES (?, ?, ?, ?)').bind(d, s.start_time, s.end_time, s.label))),
    ]);
    return json({ ok: true });
  }
  let m;
  if ((m = path.match(/^\/api\/slots\/(\d+)$/))) {
    needStaff();
    const id = Number(m[1]);
    const slot = await env.DB.prepare('SELECT * FROM slots WHERE id = ?').bind(id).first() || fail(404, 'That slot no longer exists.');
    if (method === 'PUT') {
      const { start, end, label } = slotTimes(await readBody(request));
      const clash = await env.DB.prepare('SELECT id FROM slots WHERE weekday = ? AND id != ? AND start_time < ? AND end_time > ? LIMIT 1')
        .bind(slot.weekday, id, end, start).first();
      if (clash) fail(409, 'This overlaps another slot on the same day.');
      await env.DB.prepare('UPDATE slots SET start_time = ?, end_time = ?, label = ? WHERE id = ?').bind(start, end, label, id).run();
      return json({ ok: true });
    }
    if (method === 'DELETE') { await env.DB.prepare('DELETE FROM slots WHERE id = ?').bind(id).run(); return json({ ok: true }); }
  }

  // --- bookings ---
  if (path === '/api/bookings' && method === 'GET') {
    needUser();
    const from = isDate(url.searchParams.get('from')) ? url.searchParams.get('from') : now.date;
    const to = isDate(url.searchParams.get('to')) ? url.searchParams.get('to') : addDays(from, 30);
    const q = isStaff(me)
      ? env.DB.prepare(`SELECT b.id, b.date, b.start_time AS start, b.end_time AS end, b.label, b.team, b.captain_id, b.seat, b.created_at,
            u.username AS captain, COALESCE(json_array_length(q.players), 0) AS squad
          FROM bookings b LEFT JOIN users u ON u.id = b.captain_id LEFT JOIN squads q ON q.booking_id = b.id
          WHERE b.date BETWEEN ? AND ? ORDER BY b.date, b.start_time`).bind(from, to)
      : env.DB.prepare(`SELECT b.id, b.date, b.start_time AS start, b.end_time AS end, b.label, b.team, b.seat, b.created_at,
            COALESCE(json_array_length(q.players), 0) AS squad,
            (SELECT o.team FROM bookings o WHERE o.date = b.date AND o.start_time = b.start_time AND o.id != b.id) AS opponent
          FROM bookings b LEFT JOIN squads q ON q.booking_id = b.id
          WHERE b.captain_id = ? AND b.date BETWEEN ? AND ? ORDER BY b.date, b.start_time`).bind(me.id, from, to);
    const settings = await getSettings(env);
    const list = (await q.all()).results;
    for (const b of list) {
      const raw = { date: b.date, start_time: b.start, created_at: b.created_at };
      raw.end_time = b.end;
      b.squad_due = matchStart(b.date, b.start);
      b.squad_deadline = squadDeadline(raw, settings);
      b.cancel_deadline = cancelDeadline(raw, settings);
    }
    return json({ bookings: list, min_squad: MIN_SQUAD, server_ms: Date.now() });
  }
  if (path === '/api/bookings' && method === 'POST') {
    needUser();
    const body = await readBody(request);
    if (!isDate(body.date)) fail(400, 'Please pick a date.');
    const slot = await env.DB.prepare('SELECT * FROM slots WHERE id = ?').bind(Number(body.slot_id)).first();
    if (!slot || slot.weekday !== weekdayOf(body.date)) fail(400, 'That slot is not available on this date.');
    if (body.date < now.date || (body.date === now.date && slot.start_time <= now.hm)) fail(400, 'This slot has already started.');
    let team, captainId, perTeam = null;
    if (isStaff(me)) {
      if (body.captain_id) {
        const cap = await env.DB.prepare(`SELECT id, team, username FROM users WHERE id = ? AND role = 'captain'`).bind(Number(body.captain_id)).first() || fail(400, 'That captain no longer exists.');
        team = cap.team || cap.username; captainId = cap.id;
      } else { team = text(body.team, 60, 'a team name'); captainId = null; }
    } else {
      const ban = await env.DB.prepare('SELECT reason FROM bans WHERE user_id = ?').bind(me.id).first();
      if (ban) fail(403, `Your team is banned from booking. Reason: ${ban.reason}`);
      const s = await getSettings(env);
      if (s.state === 'scheduled') fail(403, 'Booking has not opened yet.');
      if (s.state !== 'open') fail(403, 'Booking is closed right now.');
      if (s.until && body.date > s.until) fail(403, 'Bookings are not open for this date yet.');
      team = me.team || me.username; captainId = me.id; perTeam = s.per_team;
    }
    // One statement does every check and the insert together. The database runs statements one at a time,
    // so when many teams press Book at once, the first two to arrive get the slot and the rest are told it is full.
    const d = body.date, st = slot.start_time;
    let result;
    try {
      result = await env.DB.prepare(`INSERT INTO bookings (date, start_time, end_time, label, team, captain_id, created_by, created_at, seat)
        SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8,
          CASE WHEN EXISTS (SELECT 1 FROM bookings WHERE date = ?1 AND start_time = ?2 AND seat = 1) THEN 2 ELSE 1 END
        WHERE (SELECT COUNT(*) FROM bookings WHERE date = ?1 AND start_time = ?2) < ?9
          AND NOT EXISTS (SELECT 1 FROM bookings WHERE date = ?1 AND start_time = ?2
                          AND ((?6 IS NOT NULL AND captain_id = ?6) OR lower(team) = lower(?5)))
          AND (?10 IS NULL OR (SELECT COUNT(*) FROM bookings WHERE captain_id = ?6 AND date >= ?11) < ?10)`)
        .bind(d, st, slot.end_time, slot.label, team, captainId, me.id, Date.now(), TEAMS_PER_SLOT, perTeam, now.date).run();
    } catch (e) {
      if (/UNIQUE/i.test(String(e))) fail(409, 'Sorry, this slot just filled up. Please pick another one.');
      throw e;
    }
    if (!result.meta.changes) {
      // Work out which check stopped it, to give a clear message.
      const [{ n: taken }, same] = await Promise.all([
        env.DB.prepare('SELECT COUNT(*) AS n FROM bookings WHERE date = ? AND start_time = ?').bind(d, st).first(),
        env.DB.prepare('SELECT 1 AS x FROM bookings WHERE date = ? AND start_time = ? AND ((? IS NOT NULL AND captain_id = ?) OR lower(team) = lower(?))').bind(d, st, captainId, captainId, team).first(),
      ]);
      if (same) fail(409, `${team} is already in this slot.`);
      if (taken >= TEAMS_PER_SLOT) fail(409, 'Sorry, this slot just filled up. Please pick another one.');
      fail(409, `Your team already has ${perTeam} upcoming ${perTeam === 1 ? 'booking' : 'bookings'}, which is the limit.`);
    }
    return json({ ok: true });
  }
  if ((m = path.match(/^\/api\/bookings\/(\d+)$/)) && method === 'DELETE') {
    needUser();
    const b = await env.DB.prepare('SELECT * FROM bookings WHERE id = ?').bind(Number(m[1])).first() || fail(404, 'That booking no longer exists.');
    if (!isStaff(me)) {
      if (b.captain_id !== me.id) fail(403, 'You can only cancel your own bookings.');
      if (b.date < now.date || (b.date === now.date && b.start_time <= now.hm)) fail(400, 'This match has already started, so it can no longer be cancelled.');
      const s = await getSettings(env);
      if (Date.now() >= cancelDeadline(b, s)) fail(403, `Cancellations close ${s.cancel_hours} hour${s.cancel_hours === 1 ? '' : 's'} before the match. Please contact an admin.`);
    }
    await env.DB.batch([
      env.DB.prepare('DELETE FROM squads WHERE booking_id = ?').bind(b.id),
      env.DB.prepare('DELETE FROM bookings WHERE id = ?').bind(b.id),
    ]);
    return json({ ok: true });
  }

  // --- squads ---
  if ((m = path.match(/^\/api\/bookings\/(\d+)\/squad$/)) && method === 'PUT') {
    needUser();
    const b = await env.DB.prepare('SELECT * FROM bookings WHERE id = ?').bind(Number(m[1])).first() || fail(404, 'That booking no longer exists.');
    if (!isStaff(me)) {
      if (b.captain_id !== me.id) fail(403, 'You can only change your own squad.');
      const s = await getSettings(env);
      if (Date.now() >= squadDeadline(b, s)) fail(403, `Squad changes closed ${s.squad_hours} hour${s.squad_hours === 1 ? '' : 's'} after the match. Please contact an admin.`);
    }
    const players = squadList((await readBody(request)).players);
    const { results: banned } = await env.DB.prepare('SELECT name, reason FROM bans WHERE user_id IS NULL').all();
    for (const p of players) {
      const hit = banned.find((x) => x.name.toLowerCase() === p.toLowerCase());
      if (hit) fail(400, `${p} is banned and cannot play. Reason: ${hit.reason}`);
    }
    await env.DB.prepare(`INSERT INTO squads (booking_id, players, updated_at, updated_by) VALUES (?, ?, ?, ?)
      ON CONFLICT (booking_id) DO UPDATE SET players = excluded.players, updated_at = excluded.updated_at, updated_by = excluded.updated_by`)
      .bind(b.id, JSON.stringify(players), Date.now(), me.id).run();
    return json({ ok: true, players });
  }

  // --- one match: both teams, squads and deadlines (anyone can see this) ---
  if (path === '/api/match' && method === 'GET') {
    const date = url.searchParams.get('date'), start = url.searchParams.get('start');
    if (!isDate(date) || !isTime(start)) fail(400, 'Match not found.');
    const [s, { results: rows }, slot] = await Promise.all([
      getSettings(env),
      env.DB.prepare(`SELECT b.*, q.players, q.updated_at AS squad_updated_at, u.phone AS captain_phone, u.username AS captain_username
        FROM bookings b LEFT JOIN squads q ON q.booking_id = b.id LEFT JOIN users u ON u.id = b.captain_id
        WHERE b.date = ? AND b.start_time = ? ORDER BY b.seat`).bind(date, start).all(),
      env.DB.prepare('SELECT * FROM slots WHERE weekday = ? AND start_time = ?').bind(weekdayOf(date), start).first(),
    ]);
    if (!rows.length && !slot) fail(404, 'Match not found.');
    const base = rows[0] || { start_time: slot.start_time, end_time: slot.end_time, label: slot.label };
    const startMs = matchStart(date, start), staff = isStaff(me);
    const teams = rows.map((b) => {
      const mine = !!me && b.captain_id === me.id;
      const t = { seat: b.seat, team: b.team, players: b.players ? JSON.parse(b.players) : [], squad_updated_at: b.squad_updated_at || null,
        squad_due: startMs, squad_deadline: squadDeadline(b, s), mine };
      if (mine || staff) {
        t.booking_id = b.id;
        t.cancel_deadline = cancelDeadline(b, s);
        t.can_edit_squad = staff ? true : Date.now() < t.squad_deadline;
        t.can_cancel = staff ? true : Date.now() < t.cancel_deadline && Date.now() < startMs;
      }
      if (staff) { t.captain = b.captain_username || null; t.phone = b.captain_phone || null; }
      return t;
    });
    return json({ date, start, end: base.end_time, label: base.label, start_ms: startMs, server_ms: Date.now(),
      teams_per_slot: TEAMS_PER_SLOT, min_squad: MIN_SQUAD, max_squad: MAX_SQUAD,
      cancel_hours: s.cancel_hours, squad_hours: s.squad_hours, teams, viewer: me ? me.role : null });
  }

  // --- squads still missing, for reminders (admins) ---
  if (path === '/api/squads/pending' && method === 'GET') {
    needStaff();
    const s = await getSettings(env);
    const { results } = await env.DB.prepare(`SELECT b.id, b.date, b.start_time, b.end_time, b.label, b.team, b.created_at, b.captain_id,
        u.username AS captain, COALESCE(json_array_length(q.players), 0) AS squad,
        (SELECT COUNT(*) FROM push_subs p WHERE p.user_id = b.captain_id) AS devices,
        (SELECT o.team FROM bookings o WHERE o.date = b.date AND o.start_time = b.start_time AND o.id != b.id) AS opponent
      FROM bookings b LEFT JOIN squads q ON q.booking_id = b.id LEFT JOIN users u ON u.id = b.captain_id
      WHERE b.date >= ? AND COALESCE(json_array_length(q.players), 0) < ? ORDER BY b.date, b.start_time LIMIT 200`).bind(now.date, MIN_SQUAD).all();
    const list = results.filter((b) => matchStart(b.date, b.start_time) > Date.now()).map((b) => ({
      id: b.id, date: b.date, start: b.start_time, end: b.end_time, label: b.label, team: b.team, opponent: b.opponent,
      captain: b.captain, squad: b.squad, squad_due: matchStart(b.date, b.start_time), devices: b.devices || 0 }));
    return json({ pending: list, min_squad: MIN_SQUAD, server_ms: Date.now() });
  }

  // --- reminders on this device ---
  if (path === '/api/push/key' && method === 'GET') {
    needUser();
    return json({ key: (await vapidKeys(env)).pub });
  }
  if (path === '/api/push/status' && method === 'GET') {
    needUser();
    const endpoint = url.searchParams.get('endpoint') || '';
    const [{ n }, here] = await Promise.all([
      env.DB.prepare('SELECT COUNT(*) AS n FROM push_subs WHERE user_id = ?').bind(me.id).first(),
      env.DB.prepare('SELECT 1 AS x FROM push_subs WHERE user_id = ? AND endpoint = ?').bind(me.id, endpoint).first(),
    ]);
    return json({ devices: n, this_device: !!here });
  }
  if (path === '/api/push/subscribe' && method === 'POST') {
    needUser();
    const body = await readBody(request);
    const endpoint = typeof body.endpoint === 'string' ? body.endpoint : '';
    const p256dh = body.keys && typeof body.keys.p256dh === 'string' ? body.keys.p256dh : '';
    const auth = body.keys && typeof body.keys.auth === 'string' ? body.keys.auth : '';
    if (!pushHostAllowed(endpoint, env) || endpoint.length > 1000 || !/^[A-Za-z0-9_-]{80,100}$/.test(p256dh) || !/^[A-Za-z0-9_-]{16,30}$/.test(auth)) fail(400, 'This browser sent a reminder setting the site cannot use.');
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO push_subs (user_id, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth`).bind(me.id, endpoint, p256dh, auth, Date.now()),
      env.DB.prepare(`INSERT OR REPLACE INTO settings (name, val) VALUES ('site_origin', ?)`).bind(url.origin),
    ]);
    return json({ ok: true });
  }
  if (path === '/api/push/unsubscribe' && method === 'POST') {
    needUser();
    const body = await readBody(request);
    await env.DB.prepare('DELETE FROM push_subs WHERE user_id = ? AND endpoint = ?').bind(me.id, String(body.endpoint || '')).run();
    return json({ ok: true });
  }
  if (path === '/api/push/test' && method === 'POST') {
    needUser();
    const { results: subs } = await env.DB.prepare('SELECT * FROM push_subs WHERE user_id = ? LIMIT 5').bind(me.id).all();
    if (!subs.length) fail(400, 'Reminders are not turned on for any of your devices yet.');
    let ok = 0;
    for (const sub of subs) ok += (await sendPush(env, sub, { title: 'Reminders are on', body: 'You will get squad reminders for your matches on this device.', url: '/dashboard#mine', tag: 'test' })) ? 1 : 0;
    if (!ok) fail(502, 'The reminder could not be delivered. Turn reminders off and on again on this device.');
    return json({ ok: true, delivered: ok });
  }

  // --- user accounts ---
  const canManage = (target) => target.role === 'captain' ? isStaff(me) : target.role === 'admin' ? me.role === 'ceo' : false;
  if (path === '/api/users' && method === 'GET') {
    needStaff();
    const roles = me.role === 'ceo' ? ['captain', 'admin'] : ['captain'];
    const { results } = await env.DB.prepare(
      `SELECT u.id, u.username, u.role, u.team, u.phone, u.created_at,
         (SELECT reason FROM bans WHERE user_id = u.id ORDER BY id DESC LIMIT 1) AS ban_reason
       FROM users u WHERE u.role IN (${roles.map(() => '?').join(',')}) ORDER BY u.role, u.username COLLATE NOCASE`).bind(...roles).all();
    return json({ users: results });
  }
  if (path === '/api/users' && method === 'POST') {
    needStaff();
    const body = await readBody(request);
    const role = body.role === 'admin' ? 'admin' : 'captain';
    if (role === 'admin' && me.role !== 'ceo') fail(403, 'Only the CEO can create admin accounts.');
    const name = username(body.username), pw = password(body.password);
    const team = role === 'captain' ? text(body.team, 60, 'the team name') : null;
    const phone = text(body.phone, 20, 'phone number', false) || null;
    const { salt, hash } = await hashPassword(pw);
    try {
      await env.DB.prepare('INSERT INTO users (username, role, team, phone, pass_salt, pass_hash, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(name, role, team, phone, salt, hash, Date.now(), me.id).run();
    } catch (e) { if (/UNIQUE/i.test(String(e))) fail(409, 'That username is already taken.'); throw e; }
    return json({ ok: true });
  }
  if ((m = path.match(/^\/api\/users\/(\d+)$/))) {
    needStaff();
    const target = await env.DB.prepare('SELECT id, username, role FROM users WHERE id = ?').bind(Number(m[1])).first() || fail(404, 'That account no longer exists.');
    if (!canManage(target)) fail(403, target.role === 'ceo' ? 'The CEO account can only be changed by the CEO, from Account.' : 'Only the CEO can change admin accounts.');
    if (method === 'PUT') {
      const body = await readBody(request);
      const stmts = [];
      if (body.password !== undefined) {
        const { salt, hash } = await hashPassword(password(body.password));
        stmts.push(env.DB.prepare('UPDATE users SET pass_salt = ?, pass_hash = ? WHERE id = ?').bind(salt, hash, target.id));
        stmts.push(env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(target.id));
      }
      if (target.role === 'captain' && body.team !== undefined) stmts.push(env.DB.prepare('UPDATE users SET team = ? WHERE id = ?').bind(text(body.team, 60, 'the team name'), target.id));
      if (body.phone !== undefined) stmts.push(env.DB.prepare('UPDATE users SET phone = ? WHERE id = ?').bind(text(body.phone, 20, 'phone number', false) || null, target.id));
      if (!stmts.length) fail(400, 'Nothing to change.');
      await env.DB.batch(stmts);
      return json({ ok: true });
    }
    if (method === 'DELETE') {
      await env.DB.batch([
        env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(target.id),
        env.DB.prepare('DELETE FROM push_subs WHERE user_id = ?').bind(target.id),
        env.DB.prepare('DELETE FROM users WHERE id = ?').bind(target.id),
      ]);
      return json({ ok: true });
    }
  }

  // --- bans ---
  if (path === '/api/bans' && method === 'GET') {
    needStaff();
    const { results } = await env.DB.prepare(
      `SELECT b.id, b.user_id, b.name, b.reason, b.created_at, u.username, c.username AS banned_by
       FROM bans b LEFT JOIN users u ON u.id = b.user_id LEFT JOIN users c ON c.id = b.created_by ORDER BY b.id DESC`).all();
    return json({ bans: results });
  }
  if (path === '/api/bans' && method === 'POST') {
    needStaff();
    const body = await readBody(request);
    const reason = text(body.reason, 300, 'a reason');
    let userId = null, name;
    if (body.user_id) {
      const u = await env.DB.prepare(`SELECT id, username, team FROM users WHERE id = ? AND role = 'captain'`).bind(Number(body.user_id)).first() || fail(400, 'That captain no longer exists.');
      userId = u.id; name = u.team ? `${u.team} (${u.username})` : u.username;
    } else name = text(body.name, 60, "the player's name");
    await env.DB.prepare('INSERT INTO bans (user_id, name, reason, created_by, created_at) VALUES (?, ?, ?, ?, ?)').bind(userId, name, reason, me.id, Date.now()).run();
    return json({ ok: true });
  }
  if ((m = path.match(/^\/api\/bans\/(\d+)$/)) && method === 'DELETE') {
    needStaff();
    await env.DB.prepare('DELETE FROM bans WHERE id = ?').bind(Number(m[1])).run();
    return json({ ok: true });
  }

  fail(404, 'Not found.');
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    try {
      const ctx = {};
      const res = await api(request, env, url, ctx);
      if (ctx.renewCookie && !/^\/api\/(login|logout)/.test(url.pathname)) res.headers.append('set-cookie', ctx.renewCookie);
      return res;
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message, ...(e.extra || {}) }, e.status);
      console.error(e);
      return json({ error: 'Something went wrong on the server. Please try again.' }, 500);
    }
  },
  // Every 15 minutes (see wrangler.jsonc): squad reminders.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(sendReminders(env).catch((e) => console.error('reminders failed', e)));
  },
};
