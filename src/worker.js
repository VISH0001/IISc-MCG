import { connect } from 'cloudflare:sockets';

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
     team TEXT, phone TEXT, name TEXT, email TEXT,
     pass_salt TEXT NOT NULL, pass_hash TEXT NOT NULL,
     created_at INTEGER NOT NULL, created_by INTEGER)`,
  `CREATE TABLE IF NOT EXISTS sessions (
     token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires_at INTEGER NOT NULL, confirmed INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS login_failures (fail_key TEXT NOT NULL, at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS login_failures_by_key ON login_failures (fail_key, at)`,
  // Weekly slots. valid_from / valid_to keep the history, so changes only affect upcoming dates.
  `CREATE TABLE IF NOT EXISTS slots (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     weekday INTEGER NOT NULL CHECK (weekday BETWEEN 0 AND 6),
     start_time TEXT NOT NULL, end_time TEXT NOT NULL, label TEXT NOT NULL DEFAULT '',
     valid_from TEXT, valid_to TEXT)`,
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
     id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, player_id INTEGER, name TEXT NOT NULL, reason TEXT NOT NULL,
     until TEXT, created_by INTEGER, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS departments (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE COLLATE NOCASE, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS players (
     id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, department TEXT NOT NULL,
     email TEXT NOT NULL UNIQUE COLLATE NOCASE, phone TEXT NOT NULL UNIQUE,
     id_type TEXT NOT NULL CHECK (id_type IN ('sr', 'gymkhana', 'na')), id_number TEXT NOT NULL DEFAULT '', designation TEXT,
     created_by INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER)`,
  `CREATE INDEX IF NOT EXISTS players_by_name ON players (name COLLATE NOCASE)`,
  `CREATE TABLE IF NOT EXISTS squad_players (
     booking_id INTEGER NOT NULL, player_id INTEGER NOT NULL, pos INTEGER NOT NULL DEFAULT 0, added_at INTEGER NOT NULL,
     PRIMARY KEY (booking_id, player_id))`,
  `CREATE INDEX IF NOT EXISTS squad_players_by_player ON squad_players (player_id)`,
  `CREATE TABLE IF NOT EXISTS activity (
     id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, user_id INTEGER, username TEXT, role TEXT,
     action TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '')`,
  // Alerts waiting to go out (phone notification and email). Delivered straight away when possible, else by the 15-minute timer.
  `CREATE TABLE IF NOT EXISTS outbox (
     id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, url TEXT NOT NULL DEFAULT '/',
     tag TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, claimed_at INTEGER, tries INTEGER NOT NULL DEFAULT 0,
     push_done INTEGER NOT NULL DEFAULT 0, email_done INTEGER NOT NULL DEFAULT 0, done_at INTEGER, error TEXT)`,
  `CREATE INDEX IF NOT EXISTS outbox_pending ON outbox (done_at, id)`,
  // Who added each player and every change made to them since.
  `CREATE TABLE IF NOT EXISTS player_history (
     id INTEGER PRIMARY KEY AUTOINCREMENT, player_id INTEGER NOT NULL, at INTEGER NOT NULL, user_id INTEGER, who TEXT, role TEXT,
     action TEXT NOT NULL, changes TEXT NOT NULL DEFAULT '[]')`,
  `CREATE INDEX IF NOT EXISTS player_history_by_player ON player_history (player_id, id)`,
  // Every booking, cancellation and removal, kept for good (bookings themselves are deleted when cancelled).
  `CREATE TABLE IF NOT EXISTS booking_history (
     id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, booking_id INTEGER, date TEXT NOT NULL, start_time TEXT NOT NULL, end_time TEXT NOT NULL,
     label TEXT NOT NULL DEFAULT '', team TEXT NOT NULL, captain_id INTEGER, action TEXT NOT NULL, user_id INTEGER, who TEXT, role TEXT,
     players TEXT NOT NULL DEFAULT '[]')`,
  `CREATE INDEX IF NOT EXISTS booking_history_by_id ON booking_history (id)`,
  // One-time login codes sent by email, tied to one login session.
  `CREATE TABLE IF NOT EXISTS email_codes (
     token_hash TEXT PRIMARY KEY, email TEXT NOT NULL, code_hash TEXT NOT NULL, expires_at INTEGER NOT NULL,
     tries INTEGER NOT NULL DEFAULT 0, sent_at INTEGER NOT NULL, sends INTEGER NOT NULL DEFAULT 1, first_sent INTEGER NOT NULL)`,
  // Changes to a login's name, email, mobile and team, with who made them.
  `CREATE TABLE IF NOT EXISTS user_history (
     id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, at INTEGER NOT NULL, by_id INTEGER, who TEXT, role TEXT,
     action TEXT NOT NULL, changes TEXT NOT NULL DEFAULT '[]')`,
  `CREATE INDEX IF NOT EXISTS user_history_by_user ON user_history (user_id, id)`,
  // Every time a squad is saved: who, when, who was added or removed, and the full squad after the save.
  // A captain's squad change after the match has ended waits here for an admin's approval. players: the squad asked
  // for; before: the squad when asked; added / removed: [{id, name}]; status: pending, approved, declined or replaced
  // (the captain asked again before a decision).
  `CREATE TABLE IF NOT EXISTS squad_requests (id INTEGER PRIMARY KEY AUTOINCREMENT, booking_id INTEGER NOT NULL, at INTEGER NOT NULL,
     user_id INTEGER, who TEXT, team TEXT, players TEXT NOT NULL, before TEXT NOT NULL, added TEXT NOT NULL, removed TEXT NOT NULL,
     reason TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', decided_at INTEGER, decided_by INTEGER, decided_who TEXT, decline_reason TEXT,
     emailed INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS squad_history (
     id INTEGER PRIMARY KEY AUTOINCREMENT, booking_id INTEGER NOT NULL, at INTEGER NOT NULL, user_id INTEGER, who TEXT, role TEXT,
     team TEXT NOT NULL, added TEXT NOT NULL DEFAULT '[]', removed TEXT NOT NULL DEFAULT '[]', players TEXT NOT NULL DEFAULT '[]')`,
  `CREATE INDEX IF NOT EXISTS squad_history_by_booking ON squad_history (booking_id, id)`,
  // Unexpected server errors, so the CEO can see what went wrong.
  `CREATE TABLE IF NOT EXISTS server_errors (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, method TEXT, path TEXT, user TEXT, message TEXT)`,
  // Forgotten passwords: a 6-digit code emailed to the login's saved email.
  // Login codes: a login with saved details logs in with a 6-digit code emailed to its saved email.
  `CREATE TABLE IF NOT EXISTS login_codes (
     user_id INTEGER PRIMARY KEY, code_hash TEXT NOT NULL, salt TEXT NOT NULL, expires_at INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0,
     sent_at INTEGER NOT NULL, sends INTEGER NOT NULL DEFAULT 1, first_sent INTEGER NOT NULL, fallback_until INTEGER NOT NULL DEFAULT 0)`,
  // Forgotten usernames asked for, to limit how often (per email and per network address).
  `CREATE TABLE IF NOT EXISTS username_requests (key TEXT NOT NULL, at INTEGER NOT NULL)`,
  // Logging in by email: a 6-digit code sent to the email, then a short-lived ticket for choosing how to log in
  // (main admin, admin or captain) or for signing up as a captain.
  `CREATE TABLE IF NOT EXISTS email_logins (
     email TEXT PRIMARY KEY, code_hash TEXT NOT NULL, salt TEXT NOT NULL, expires_at INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0,
     sent_at INTEGER NOT NULL, sends INTEGER NOT NULL DEFAULT 1, first_sent INTEGER NOT NULL)`,
  // Gymkhana membership PDFs of RA / Postdoc players, kept in pieces (one row per piece).
  `CREATE TABLE IF NOT EXISTS member_docs (id INTEGER PRIMARY KEY AUTOINCREMENT, player_id INTEGER NOT NULL, size INTEGER NOT NULL,
     uploaded_at INTEGER NOT NULL, uploaded_by INTEGER)`,
  `CREATE TABLE IF NOT EXISTS member_doc_parts (doc_id INTEGER NOT NULL, idx INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (doc_id, idx))`,
  // Site visitors. Each browser keeps a random number (no name, email or IP address is stored): one row per browser
  // per day, with its page opens; visitor_ids keeps when each was first and last seen; visit_pages counts opens per page.
  `CREATE TABLE IF NOT EXISTS visit_days (date TEXT NOT NULL, vid TEXT NOT NULL, views INTEGER NOT NULL DEFAULT 1, logged_in INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (date, vid))`,
  `CREATE TABLE IF NOT EXISTS visitor_ids (vid TEXT PRIMARY KEY, first_date TEXT NOT NULL, last_date TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS visit_pages (date TEXT NOT NULL, page TEXT NOT NULL, views INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (date, page))`,
  // Codes emailed to a player to confirm their registration (or a profile update) made by a captain or admin.
  // details_hash: the details shown in that email, so they cannot be changed after the player has confirmed them.
  `CREATE TABLE IF NOT EXISTS player_codes (email TEXT PRIMARY KEY, code_hash TEXT NOT NULL, salt TEXT NOT NULL, details_hash TEXT NOT NULL,
     player_id INTEGER NOT NULL DEFAULT 0, expires_at INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0, sent_at INTEGER NOT NULL, sent_by INTEGER)`,
  `CREATE TABLE IF NOT EXISTS email_tickets (token_hash TEXT PRIMARY KEY, email TEXT NOT NULL, expires_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS password_resets (
     user_id INTEGER PRIMARY KEY, code_hash TEXT NOT NULL, salt TEXT NOT NULL, expires_at INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0,
     sent_at INTEGER NOT NULL, sends INTEGER NOT NULL DEFAULT 1, first_sent INTEGER NOT NULL)`,
];

// Columns added after the first version. Older databases get them on the next visit.
const NEW_COLUMNS = [
  ['users', 'name', 'TEXT'], ['users', 'email', 'TEXT'],
  ['sessions', 'confirmed', 'INTEGER NOT NULL DEFAULT 0'],
  ['slots', 'valid_from', 'TEXT'], ['slots', 'valid_to', 'TEXT'],
  ['bans', 'player_id', 'INTEGER'], ['bans', 'until', 'TEXT'],
  ['players', 'designation', 'TEXT'],
  ['users', 'email_alerts', 'INTEGER NOT NULL DEFAULT 1'],
  ['slots', 'single', 'INTEGER NOT NULL DEFAULT 0'], // 1 = a slot for one date only (valid_from = valid_to = that date)
  ['sessions', 'device', 'TEXT'], ['sessions', 'created_at', 'INTEGER'], // 'mobile' (phone or tablet) or 'computer'
  ['users', 'player_id', 'INTEGER'], // a captain's own player record
  ['players', 'member_until', 'TEXT'], ['players', 'member_doc', 'INTEGER'], // RA / Postdoc: Gymkhana membership end date and PDF
  // Students and RA / Postdoc: confirmed by the player (code by email) until verified_until; verify_asked_at: picked to
  // confirm their profile. former_at: no match for 6 months (players) or no booking for 6 months (captains).
  // active_since: when brought back (the 6 months count from then).
  ['players', 'verified_until', 'TEXT'], ['players', 'verify_asked_at', 'INTEGER'], ['players', 'former_at', 'INTEGER'], ['players', 'active_since', 'INTEGER'],
  ['users', 'former_at', 'INTEGER'], ['users', 'active_since', 'INTEGER'],
  // Visits: a browser's page opens with less than 30 minutes between them are one visit. last_at: its last page open.
  // Rows from before visits were counted count as one visit each.
  ['visit_days', 'visits', 'INTEGER NOT NULL DEFAULT 1'], ['visitor_ids', 'last_at', 'INTEGER'],
  // A captain sign-up waiting for an admin's approval (when it was made). The login works only once approved.
  ['users', 'pending_at', 'INTEGER'],
  // A Gymkhana membership uploaded by a captain waits for an admin to check the PDF and its end date. Until then the
  // membership approved before (member_doc, member_until) still counts. member_declined: why the last upload was declined.
  ['players', 'member_pending_doc', 'INTEGER'], ['players', 'member_pending_until', 'TEXT'], ['players', 'member_pending_at', 'INTEGER'],
  ['players', 'member_pending_by', 'INTEGER'], ['players', 'member_declined', 'TEXT'],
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

async function readBody(request, limit = 50000) {
  const text = await request.text();
  if (text.length > limit) fail(413, 'Request too large.');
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
const nice = (date) => new Date(date + 'T00:00:00Z').toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const t12 = (t) => { let [h, m] = t.split(':').map(Number); const ap = h >= 12 && h < 24 ? 'PM' : 'AM'; h = h % 12 || 12; return h + (m ? ':' + String(m).padStart(2, '0') : '') + ' ' + ap; };
const when = (date, start) => `${nice(date)} ${t12(start)}`;

// ---------- validation ----------
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s + 'T00:00:00Z'));
const isTime = (s) => typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
function text(v, max, what, required = true) {
  const s = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '';
  if (required && !s) fail(400, `Please enter ${what}.`);
  if (s.length > max) fail(400, `${what[0].toUpperCase() + what.slice(1)} is too long (max ${max} characters).`);
  return s;
}
function username(v) {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!/^[A-Za-z0-9._-]{1,32}$/.test(s)) fail(400, 'Username must be up to 32 letters, numbers, dots, dashes or underscores.');
  return s;
}
function password(v) {
  if (typeof v !== 'string' || v.length < 4 || v.length > 128) fail(400, 'Password must be at least 4 characters.');
  return v;
}
function mobile(v, what = 'mobile number') {
  let d = String(v ?? '').replace(/[\s()-]/g, '');
  if (d.startsWith('+91')) d = d.slice(3); else if (d.length === 12 && d.startsWith('91')) d = d.slice(2); else if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  if (!/^[6-9]\d{9}$/.test(d)) fail(400, `Please enter a valid 10-digit ${what}.`);
  return d;
}
function email(v, iiscOnly = false) {
  const s = String(v ?? '').trim().toLowerCase();
  if (s.length > 100 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) fail(400, 'Please enter a valid email address.');
  if (iiscOnly && /alumni/i.test(s)) fail(400, ALUMNI_MSG);
  if (iiscOnly && !isIiscEmail(s)) fail(400, 'Please enter an IISc email address (ending in @iisc.ac.in).');
  return s;
}
// Phone or tablet, or computer. The login page says which (it can spot an iPad that looks like a Mac); the browser's own description is the fallback.
function deviceOf(request, hint) {
  if (hint === 'mobile' || hint === 'computer') return hint;
  const ua = request.headers.get('user-agent') || '';
  return request.headers.get('sec-ch-ua-mobile') === '?1' || /Mobi|Android|iPhone|iPad|iPod|Tablet|Silk|Kindle/i.test(ua) ? 'mobile' : 'computer';
}
// Captains and admins log in with an IISc email (name@iisc.ac.in, or a department address ending in iisc.ac.in).
// An IISc address of a current member: alumni addresses (…@alumni.iisc.ac.in, or with "alumni" anywhere) do not count.
const isIiscEmail = (s) => /@([a-z0-9-]+\.)*iisc\.ac\.in$/.test(s) && !/alumni/i.test(s);
const ALUMNI_MSG = 'Alumni email addresses cannot be used. Please use a current IISc email address.';
const needsCode = (env, u) => u && (u.role === 'captain' || u.role === 'admin') && emailReady(env);
function optDate(v, what) {
  if (v === undefined || v === null || v === '') return null;
  if (!isDate(v)) fail(400, `Please pick a valid ${what}.`);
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
// Lax: the login is still sent when someone opens the site from a link in an email or another app (Strict leaves it
// out then), while other websites still cannot act as the user.
const cookieHeader = (value, maxAge) =>
  `${COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
// Where one login may be open at the same time. On a phone or tablet, Safari, a Home Screen app and the browser
// inside Gmail or WhatsApp each keep their own login (iPhones never share it), so up to 3 places there; 1 computer.
// Logging in from one place more logs out the place used least recently.
const PHONE_PLACES = 3;
// Pages counted by name in the visitor numbers.
const VISIT_PAGES = new Set(['schedule', 'match', 'captains', 'rules', 'guide', 'login', 'dashboard']);
// Codes by email (login codes and player codes): at most one every 2 minutes to the same address.
const CODE_WAIT = 120000;
const waitText = (s) => s >= 60 ? `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ''}` : `${s} seconds`;
const trimSessions = (env, userId, keepHash, device) => device === 'mobile'
  ? env.DB.prepare(`DELETE FROM sessions WHERE user_id = ? AND token_hash != ? AND confirmed = 1 AND (device IS NULL OR (device = 'mobile'
      AND token_hash NOT IN (SELECT token_hash FROM sessions WHERE user_id = ? AND token_hash != ? AND confirmed = 1 AND device = 'mobile'
        ORDER BY expires_at DESC, COALESCE(created_at, 0) DESC LIMIT ?)))`).bind(userId, keepHash, userId, keepHash, PHONE_PLACES - 1)
  : env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ? AND confirmed = 1 AND (device = ? OR device IS NULL)').bind(userId, keepHash, device);

async function currentUser(env, request) {
  const token = getCookie(request, COOKIE);
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
  const tokenHash = await sha256(token);
  const row = await env.DB.prepare(
    `SELECT u.id, u.username, u.role, u.team, u.phone, u.name, u.email, u.player_id, s.expires_at, s.confirmed FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ? AND u.former_at IS NULL AND u.pending_at IS NULL`).bind(tokenHash, Date.now()).first();
  if (!row) return null;
  row.tokenHash = tokenHash;
  // Keep active users logged in: push the expiry forward, at most once a day.
  const full = SESSION_DAYS * 86400000;
  if (row.expires_at - Date.now() < full - 86400000) {
    await env.DB.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').bind(Date.now() + full, tokenHash).run();
    row.renewCookie = cookieHeader(token, SESSION_DAYS * 86400);
  }
  return row;
}
const publicUser = (u) => ({ id: u.id, role: u.role, team: u.team || '', phone: u.phone || '', name: u.name || '', email: u.email || '' });
const isStaff = (u) => u && (u.role === 'ceo' || u.role === 'admin');

// ---------- activity log ----------
// How a person is named in logs and histories: by name (captains with their team). Logins have no usernames to show.
const whoName = (me) => (!me ? 'system' : me.role === 'ceo' ? me.name || 'Main admin'
  : me.role === 'captain' ? (me.name ? `${me.name}${me.team ? ` (${me.team})` : ''}` : me.team || me.email || 'Captain')
  : me.name || me.email || 'Admin');
async function act(env, me, action, detail = '') {
  try {
    await env.DB.prepare('INSERT INTO activity (at, user_id, username, role, action, detail) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(Date.now(), me ? me.id : null, whoName(me), me ? me.role : 'system', action, String(detail).slice(0, 1000)).run();
  } catch (e) { console.error('log failed', e); }
}

const bookingHistory = (env, me, action, b, players = []) => env.DB.prepare(`INSERT INTO booking_history
    (at, booking_id, date, start_time, end_time, label, team, captain_id, action, user_id, who, role, players) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  .bind(Date.now(), b.id || null, b.date, b.start_time, b.end_time, b.label || '', b.team, b.captain_id || null, action, me ? me.id : null, whoName(me), me ? me.role : 'system', JSON.stringify(players));
const playerHistory = (env, me, playerId, action, changes = []) => env.DB.prepare(`INSERT INTO player_history (player_id, at, user_id, who, role, action, changes)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).bind(playerId, Date.now(), me ? me.id : null, whoName(me), me ? me.role : 'system', action, JSON.stringify(changes));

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
async function sendPush(env, sub, message, run = null) {
  const keys = run ? run.keys : await vapidKeys(env);
  const site = run ? run.site : (await env.DB.prepare(`SELECT val FROM settings WHERE name = 'site_origin'`).first())?.val || 'https://mcg.iisc.workers.dev';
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
const SQUAD_SIZE = '(SELECT COUNT(*) FROM squad_players sp WHERE sp.booking_id = b.id)';

// ---------- email (SMTP over TLS, e.g. a Gmail account with an app password) ----------
// Set in Cloudflare as secrets: SMTP_USER (the sending address) and SMTP_PASS (its app password).
// Optional: SMTP_HOST (default smtp.gmail.com), SMTP_PORT (default 465), SMTP_FROM_NAME.
const emailReady = (env) => !!(env.SMTP_USER && env.SMTP_PASS);
const mimeWord = (v) => (/^[\x20-\x7e]*$/.test(v) ? v : `=?UTF-8?B?${b64e(enc.encode(v))}?=`);
function emailMessage(env, to, subject, body, cc = []) {
  const from = String(env.SMTP_USER).trim();
  const wrap = (x) => x.replace(/.{1,76}/g, '$&\r\n');
  return [
    `From: ${mimeWord(env.SMTP_FROM_NAME || 'IISc Main Cricket Ground')} <${from}>`,
    `To: ${[].concat(to).map((x) => `<${x}>`).join(', ')}`,
    ...(cc.length ? [`Cc: ${cc.map((x) => `<${x}>`).join(', ')}`] : []),
    `Subject: ${mimeWord(subject)}`,
    `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${crypto.randomUUID()}@${from.split('@')[1] || 'mcg'}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrap(b64e(enc.encode(body))),
  ].join('\r\n');
}
// One connection to the mail server, used for several emails in a row.
async function smtpSession(env) {
  if (!emailReady(env)) throw new Error('Email is not set up.');
  const host = env.SMTP_HOST || 'smtp.gmail.com', port = Number(env.SMTP_PORT) || 465;
  const socket = connect({ hostname: host, port }, { secureTransport: env.SMTP_TLS === 'off' ? 'off' : 'on' });
  const reader = socket.readable.getReader(), writer = socket.writable.getWriter(), dec = new TextDecoder();
  let buf = '';
  const reply = async () => { // one full SMTP reply ("250-..." lines end with "250 ...")
    for (;;) {
      const lines = buf.split('\r\n');
      for (let i = 0; i < lines.length - 1; i++) {
        if (/^\d{3}( |$)/.test(lines[i])) { buf = lines.slice(i + 1).join('\r\n'); return { code: Number(lines[i].slice(0, 3)), text: lines.slice(0, i + 1).join(' ') }; }
      }
      const { value, done } = await reader.read();
      if (done) throw new Error('The mail server closed the connection.');
      buf += dec.decode(value, { stream: true });
    }
  };
  const timed = (p) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error('The mail server took too long to answer.')), 20000))]);
  const step = (line, ok, what) => timed((async () => {
    if (line !== null) await writer.write(enc.encode(line + '\r\n'));
    const r = await reply();
    if (!ok.includes(r.code)) throw Object.assign(new Error(`${what} (${r.text.replace(/\s+/g, ' ').slice(0, 160)})`), { smtp: r.code });
  })());
  const close = () => { try { writer.write(enc.encode('QUIT\r\n')).catch(() => {}); } catch {} try { socket.close(); } catch {} };
  try {
    await step(null, [220], 'The mail server did not answer');
    await step('EHLO mcg.iisc.workers.dev', [250], 'The mail server refused the greeting');
    await step('AUTH PLAIN ' + b64e(enc.encode(`\0${env.SMTP_USER}\0${env.SMTP_PASS}`)), [235], 'The email login was refused: check SMTP_USER and the app password in SMTP_PASS');
  } catch (e) { close(); throw e; }
  return {
    // to: one address, or a list; cc: a list. With several recipients, one refused address does not stop the
    // others (the email fails only if every address is refused).
    async send(to, subject, body, cc = []) {
      const all = [...[].concat(to), ...cc];
      if (!all.length || all.some((x) => !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(x))) throw new Error('Bad email address.');
      try {
        await step(`MAIL FROM:<${String(env.SMTP_USER).trim()}>`, [250], 'The sender was refused');
        let accepted = 0, refusal = null;
        for (const x of all) {
          try { await step(`RCPT TO:<${x}>`, [250, 251], 'The recipient was refused'); accepted++; } catch (e) { if (!e.smtp || all.length === 1) throw e; refusal = e; }
        }
        if (!accepted) throw refusal;
        await step('DATA', [354], 'The mail server refused the message');
        await step(emailMessage(env, to, subject, body, cc) + '\r\n.', [250], 'The mail server refused the message');
      } catch (e) {
        if (e.smtp) { try { await step('RSET', [250], 'Reset refused'); } catch { this.broken = true; } } else this.broken = true;
        throw e;
      }
    },
    close,
  };
}
async function sendEmail(env, to, subject, body, cc = []) {
  const m = await smtpSession(env);
  try { await m.send(to, subject, body, cc); } finally { m.close(); }
}
async function noteEmail(env, ok, error = '') {
  const key = ok ? 'email_last_ok' : 'email_last_error';
  try { await env.DB.prepare('INSERT OR REPLACE INTO settings (name, val) VALUES (?, ?)').bind(key, JSON.stringify({ at: Date.now(), error: String(error).slice(0, 300) })).run(); } catch {}
}
async function siteOrigin(env) {
  return (await env.DB.prepare(`SELECT val FROM settings WHERE name = 'site_origin'`).first())?.val || 'https://mcg.iisc.workers.dev';
}

// ---------- alerts: a phone notification and an email for each one ----------
// queueAlert stores the alert; deliverAlerts sends what is waiting. Each run has a budget, because a Worker
// may only make a limited number of outside requests at a time. Anything left goes out with the next run.
// a.noEmail: a phone notification only (no email).
async function queueAlert(env, userId, a) {
  if (!userId) return;
  await env.DB.prepare('INSERT INTO outbox (user_id, title, body, url, tag, created_at, email_done) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(userId, a.title.slice(0, 140), a.body.slice(0, 1500), a.url || '/', a.tag || '', Date.now(), a.noEmail ? 1 : 0).run();
}
const idList = (ids) => ids.map(() => '?').join(',');
async function deliverAlerts(env, budget = 30) {
  const now = Date.now();
  // Take up to 40 waiting alerts in one step, so two runs never send the same one.
  const { results: rows } = await env.DB.prepare(`UPDATE outbox SET claimed_at = ?1, tries = tries + 1
      WHERE id IN (SELECT id FROM outbox WHERE done_at IS NULL AND tries < 4 AND created_at > ?2 AND (claimed_at IS NULL OR claimed_at < ?3) ORDER BY id LIMIT 40)
      RETURNING id, user_id, title, body, url, tag, push_done, email_done`).bind(now, now - 3 * 86400000, now - 120000).all();
  if (!rows.length) return 0;
  rows.sort((x, y) => x.id - y.id);
  const uids = [...new Set(rows.map((r) => r.user_id))];
  const [{ results: users }, { results: subs }] = await env.DB.batch([
    env.DB.prepare(`SELECT id, name, email, email_alerts FROM users WHERE id IN (${idList(uids)})`).bind(...uids),
    env.DB.prepare(`SELECT * FROM push_subs WHERE user_id IN (${idList(uids)})`).bind(...uids),
  ]);
  const userBy = new Map(users.map((u) => [u.id, u])), run = { keys: await vapidKeys(env), site: await siteOrigin(env) };
  let used = 0, mailer = null, mailError = '', connectError = '', mailOk = false;
  const done = [], later = [], partial = [];
  for (const a of rows) {
    const u = userBy.get(a.user_id);
    if (!u) { done.push(a.id); continue; }
    if (used >= budget) { later.push(a.id); continue; }
    let pushDone = a.push_done, emailDone = a.email_done, error = '';
    if (!pushDone) {
      const mine = subs.filter((x) => x.user_id === u.id).slice(0, 5);
      let ok = 0;
      for (const sub of mine) { ok += (await sendPush(env, sub, { title: a.title, body: a.body, url: a.url, tag: a.tag || `a${a.id}` }, run)) ? 1 : 0; used++; }
      pushDone = ok || !mine.length ? 1 : 0;
      if (!pushDone) error = 'The phone notification could not be delivered.';
    }
    if (!emailDone) {
      if (!emailReady(env) || !u.email || u.email_alerts === 0) emailDone = 1;
      else if (connectError) error = connectError; // could not connect to the mail server this run: try again next run
      else {
        used++;
        try {
          if (!mailer || mailer.broken) {
            if (mailer) mailer.close();
            mailer = null;
            try { mailer = await smtpSession(env); } catch (e) { connectError = String(e.message || e); throw e; }
          }
          const hi = u.name ? `Hi ${u.name.split(' ')[0]},\n\n` : '';
          await mailer.send(u.email, a.title, `${hi}${a.body}\n\nOpen: ${run.site}${a.url}\n\n— IISc Main Cricket Ground booking site`);
          emailDone = 1; mailOk = true;
        } catch (e) { error = mailError = String(e.message || e); if (mailer && mailer.broken) { mailer.close(); mailer = null; } }
      }
    }
    if (pushDone && emailDone) done.push(a.id); else partial.push({ id: a.id, pushDone, emailDone, error });
  }
  if (mailer) mailer.close();
  const stmts = [];
  for (let i = 0; i < done.length; i += 90) { const part = done.slice(i, i + 90); stmts.push(env.DB.prepare(`UPDATE outbox SET push_done = 1, email_done = 1, done_at = ?, claimed_at = NULL, error = NULL WHERE id IN (${idList(part)})`).bind(Date.now(), ...part)); }
  for (let i = 0; i < later.length; i += 90) { const part = later.slice(i, i + 90); stmts.push(env.DB.prepare(`UPDATE outbox SET claimed_at = NULL, tries = tries - 1 WHERE id IN (${idList(part)})`).bind(...part)); }
  for (const x of partial) stmts.push(env.DB.prepare('UPDATE outbox SET push_done = ?, email_done = ?, claimed_at = NULL, error = ? WHERE id = ?').bind(x.pushDone, x.emailDone, x.error || null, x.id));
  if (stmts.length) await env.DB.batch(stmts);
  if (mailOk) await noteEmail(env, true);
  if (mailError) await noteEmail(env, false, mailError);
  return used;
}
// For a request: send in the background after the reply, so nobody waits for email.
function sendSoon(env, ctx) {
  const p = deliverAlerts(env, 35).catch((e) => console.error('alerts failed', e));
  if (ctx && ctx.waitUntil) ctx.waitUntil(p);
}

const matchName = (team, opponent) => `${team} vs ${opponent || 'Open'}`;
const matchUrl = (b) => `/match?date=${b.date}&start=${encodeURIComponent(b.start_time)}`;
const matchWhen = (b) => `${nice(b.date)}, ${t12(b.start_time)} – ${t12(b.end_time)}`;
const atTime = (ms) => new Date(ms + IST_OFFSET_MS).toLocaleString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'UTC' });

// Runs every 15 minutes. For each team's match: one reminder before it (with the squad's state, and a nudge to ask
// the other captain if their squad is missing), and nothing else. Every alert the site sends goes both by email and as a phone
// notification (captains can turn email off for themselves).
async function sendReminders(env) {
  await ensureDatabase(env);
  const now = istNow(), s = await getSettings(env);
  const { results: all } = await env.DB.prepare(`SELECT b.id, b.date, b.start_time, b.end_time, b.team, b.captain_id, b.created_at, ${SQUAD_SIZE} AS squad,
      COALESCE(NULLIF(u.name, ''), u.team) AS cap_name, u.phone AS cap_phone,
      (SELECT group_concat(stage) FROM push_sent ps WHERE ps.booking_id = b.id) AS sent
    FROM bookings b LEFT JOIN users u ON u.id = b.captain_id WHERE b.date BETWEEN ? AND ? ORDER BY b.date, b.start_time LIMIT 400`)
    .bind(addDays(now.date, -Math.ceil(s.squad_hours / 24) - 2), addDays(now.date, 2)).all();
  const stamps = [];
  for (const b of all) {
    if (!b.captain_id) continue;
    const opp = all.find((o) => o.date === b.date && o.start_time === b.start_time && o.id !== b.id);
    b.opponent = opp ? opp.team : null;
    const sent = new Set((b.sent || '').split(',')), start = matchStart(b.date, b.start_time), left = start - Date.now();
    const squadOk = b.squad >= MIN_SQUAD, name = matchName(b.team, b.opponent);
    // The other team has not added its squad: ask this captain to remind them, with their captain's contact.
    const oppMissing = opp && opp.squad < MIN_SQUAD;
    const oppWho = opp && opp.cap_name ? `their captain, ${opp.cap_name}${opp.cap_phone ? ` (${opp.cap_phone})` : ''}` : 'their captain';
    const oppLine = oppMissing ? ` ${opp.team} has not added their squad yet: please ask ${oppWho} to add it.` : '';
    const squadLine = (squadOk ? `Your squad is ready (${b.squad} players).` : `Your squad is still missing: add at least ${MIN_SQUAD} players before the match starts.`) + oppLine;
    const mark = (...stages) => stages.forEach((st) => stamps.push(env.DB.prepare('INSERT OR IGNORE INTO push_sent (booking_id, stage, at) VALUES (?, ?, ?)').bind(b.id, st, Date.now())));
    // One reminder before the match: 12 hours before a morning match (starting before 12 noon), 10 hours before an
    // afternoon or evening match. Reminders only ask for the squad: they do not mention bans.
    // (Stages from the earlier three reminders: '12h' meant the same as 'second'; '3h', 'opp3h' and 'last' came after it.)
    const second = b.start_time < '12:00' ? 12 : 10;
    // Booked after the reminder's time? It is skipped (the captain has just booked and seen the squad step).
    const after = (h) => b.created_at > start - h * HOUR;
    const sentSecond = sent.has('second') || sent.has('12h') || sent.has('last') || sent.has('3h') || sent.has('opp3h');
    if (left > 0 && left <= second * HOUR && !sentSecond) {
      const hrs = Math.max(1, Math.round(left / HOUR));
      if (!after(second)) await queueAlert(env, b.captain_id, { title: `Match in ${hrs} hour${hrs === 1 ? '' : 's'}: ${name}`, body: `${matchWhen(b)} at the IISc Main Cricket Ground. ${squadLine}`, url: matchUrl(b) + (squadOk ? '' : '&squad=1'), tag: `m${b.id}` });
      mark('second');
    }
  }
  // Squad changes have closed and a squad is still missing: tell every admin (not the CEO), once per match,
  // so they can ban both captains and add the squad themselves (so the match counts for the players).
  const admins = (await env.DB.prepare(`SELECT id FROM users WHERE role = 'admin'`).all()).results;
  const seen = new Set();
  for (const b of all) {
    const key = `${b.date} ${b.start_time}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const both = all.filter((o) => o.date === b.date && o.start_time === b.start_time);
    const lock = squadDeadline({ date: b.date, start_time: b.start_time, end_time: b.end_time }, s);
    const missing = both.filter((o) => o.squad < MIN_SQUAD);
    if (!missing.length || Date.now() < lock || Date.now() - lock > 24 * HOUR) continue;
    if (both.some((o) => (o.sent || '').split(',').includes('admin'))) continue;
    const name = both.length === 2 ? matchName(both[0].team, both[1].team) : matchName(b.team, null);
    const capLine = (o) => `${o.team}: captain ${o.cap_name || 'not set'}${o.cap_phone ? ` (${o.cap_phone})` : ''}`;
    const body = `The squad for ${missing.map((o) => o.team).join(' and ')} was not added for the match on ${matchWhen(b)} (${name}), and squad changes closed on ${atTime(lock)}.\n\n`
      + `Under the rules, please ban the captains of both teams:\n${both.map((o) => `• ${capLine(o)}`).join('\n')}\n\n`
      + `Then add the missing squad for this match yourself, so the match counts for the players who played.`;
    for (const a of admins) await queueAlert(env, a.id, { title: `Squad missing after the deadline: ${name}, ${nice(b.date)}`, body, url: matchUrl(b) + '&history=1', tag: `x${b.id}` });
    for (const o of both) stamps.push(env.DB.prepare('INSERT OR IGNORE INTO push_sent (booking_id, stage, at) VALUES (?, ?, ?)').bind(o.id, 'admin', Date.now()));
  }
  if (stamps.length) await env.DB.batch(stamps);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM outbox WHERE created_at < ?').bind(Date.now() - 30 * 86400000),
    env.DB.prepare('DELETE FROM email_codes WHERE expires_at < ?').bind(Date.now() - 86400000),
    env.DB.prepare('DELETE FROM password_resets WHERE expires_at < ?').bind(Date.now() - 86400000),
    env.DB.prepare('DELETE FROM login_codes WHERE expires_at < ? AND fallback_until < ?').bind(Date.now() - 86400000, Date.now() - 86400000),
  ]);
  return deliverAlerts(env, 35);
}

// ---------- squads ----------
// Checks a squad before it is saved (or sent for approval). Admins skip the profile and membership checks.
// Returns the players' names, the squad as it is, and what would change.
async function checkSquad(env, me, b, s, ids) {
  if (ids.length < MIN_SQUAD) fail(400, `Please choose at least ${MIN_SQUAD} players. You have ${ids.length}.`);
  if (ids.length > MAX_SQUAD) fail(400, `A squad can have at most ${MAX_SQUAD} players.`);
  const ph = ids.map(() => '?').join(',');
  const [{ results: found }, counts, bans, { results: other }, { results: before }] = await Promise.all([
    env.DB.prepare(`SELECT id, name, designation, member_doc, member_until, member_pending_at, verified_until, verify_asked_at, former_at FROM players WHERE id IN (${ph})`).bind(...ids).all(),
    playedCounts(env, s, b.id),
    playerBans(env, b.date),
    env.DB.prepare(`SELECT sp.player_id FROM squad_players sp JOIN bookings o ON o.id = sp.booking_id WHERE o.date = ? AND o.start_time = ? AND o.id != ?`).bind(b.date, b.start_time, b.id).all(),
    env.DB.prepare('SELECT p.id, p.name FROM squad_players sp JOIN players p ON p.id = sp.player_id WHERE sp.booking_id = ?').bind(b.id).all(),
  ]);
  if (found.length !== ids.length) fail(400, 'Some of these players are no longer registered. Please refresh and try again.');
  const name = Object.fromEntries(found.map((p) => [p.id, p.name]));
  // Players being added (not those already in this squad): former players must be brought back first, and
  // players asked to confirm their profile must have done so (admins may still add them).
  const inSquad = new Set(before.map((p) => p.id));
  const gone = found.filter((p) => p.former_at && !inSquad.has(p.id)).map((p) => p.name);
  if (gone.length) fail(400, `${gone.join(', ')} ${gone.length === 1 ? 'is a former player' : 'are former players'} (no match in 6 months). Register them again with the same email to bring them back.`);
  // Players being added whose profile needs confirming (picked, or 6 months since the last time), captains included:
  // nobody can add them, admins neither, until it is confirmed.
  {
    const unconfirmed = found.filter((p) => !inSquad.has(p.id) && needsVerify(p, b.date)).map((p) => p.name);
    if (unconfirmed.length) fail(400, `${unconfirmed.join(', ')} must confirm ${unconfirmed.length === 1 ? 'their profile' : 'their profiles'} before ${unconfirmed.length === 1 ? 'they can' : 'they can'} be added: search for them in the squad picker and tap their name to update it.`);
  }
  // RA / Postdoc etc. need an approved Gymkhana membership that is valid on the match day, whoever saves the squad.
  {
    const waiting = found.filter((p) => !memberOk(p, b.date) && p.member_pending_at).map((p) => p.name);
    if (waiting.length) fail(400, `The Gymkhana membership of ${waiting.join(', ')} is waiting for an admin's approval. ${waiting.length === 1 ? 'They' : 'They'} can be added once it is approved.`);
    const lapsed = found.filter((p) => !memberOk(p, b.date)).map((p) => p.name);
    if (lapsed.length) fail(400, `The Gymkhana membership of ${lapsed.join(', ')} (RA / Postdoc etc.) needs updating before ${lapsed.length === 1 ? 'they can' : 'they can'} play: search for them in the squad picker and tap their name to upload it.`);
  }
  const otherSet = new Set(other.map((r) => r.player_id));
  const limitApplies = inCycle(b.date, s);
  for (const id of ids) {
    if (bans[id]) fail(400, `${name[id]} is ${banText(bans[id])}`);
    if (otherSet.has(id)) fail(400, `${name[id]} is already in the other team's squad for this match.`);
    if (limitApplies && (counts[id] || 0) >= s.player_limit) fail(409, `${name[id]} has already been in ${counts[id]} ${counts[id] === 1 ? 'match' : 'matches'} this cycle, which is the limit (${s.player_limit}).`);
  }
  const added = ids.filter((id) => !inSquad.has(id)).map((id) => ({ id, name: name[id] }));
  const now2 = new Set(ids), removed = before.filter((p) => !now2.has(p.id)).map((p) => ({ id: p.id, name: p.name }));
  return { name, before, added, removed };
}
// Saves a squad that checkSquad passed. by: who the squad history names (and their role), when not the person saving.
async function applySquad(env, me, b, s, ids, c, by = null, action = 'Saved squad') {
  const { name, before } = c;
  // Replace the squad. Each insert re-checks the player limit, in case another captain added the same player a moment ago.
  const r = cycleRange(s), at = Date.now(), limitApplies = inCycle(b.date, s);
  const res = await env.DB.batch([
    env.DB.prepare('DELETE FROM squad_players WHERE booking_id = ?').bind(b.id),
    ...ids.map((id, i) => env.DB.prepare(`INSERT INTO squad_players (booking_id, player_id, pos, added_at)
      SELECT ?1, ?2, ?3, ?4 WHERE ?5 = 0 OR (SELECT COUNT(*) FROM squad_players sp JOIN bookings bb ON bb.id = sp.booking_id
        WHERE sp.player_id = ?2 AND sp.booking_id != ?1 AND bb.date BETWEEN ?6 AND ?7) < ?8`)
      .bind(b.id, id, i, at, limitApplies ? 1 : 0, r.from, r.to, s.player_limit)),
  ]);
  const missed = ids.filter((_, i) => !res[i + 1].meta.changes).map((id) => name[id]);
  const was = new Set(before.map((p) => p.id)), now2 = new Set(ids);
  const added = ids.filter((id) => !was.has(id)).map((id) => name[id]), removed = before.filter((p) => !now2.has(p.id)).map((p) => p.name);
  const kept = ids.filter((_, i) => res[i + 1].meta.changes).map((id) => name[id]);
  await env.DB.prepare('INSERT INTO squad_history (booking_id, at, user_id, who, role, team, added, removed, players) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(b.id, Date.now(), me.id, by ? by.who : whoName(me), by ? by.role : me.role, b.team, JSON.stringify(added.filter((n) => !missed.includes(n))), JSON.stringify(removed), JSON.stringify(kept)).run();
  await act(env, me, action, `${b.team} · ${when(b.date, b.start_time)} · ${ids.length - missed.length} players${added.length ? ` · added ${added.join(', ')}` : ''}${removed.length ? ` · removed ${removed.join(', ')}` : ''}`);
  // An admin's change to a squad sends nothing: it is in the activity log and the squad history.
  if (missed.length) fail(409, `Saved, but ${missed.join(', ')} just reached the match limit and ${missed.length === 1 ? 'was' : 'were'} left out.`);
  return { ok: true };
}
// A captain's change after the match: stored for approval (replacing one still waiting), and emailed to every admin
// (not the main admin) with the captain in Cc, listing the changes and the reason, with a link to the match page.
async function requestSquadChange(env, me, b, ids, c, reason) {
  const at = Date.now();
  await env.DB.prepare(`UPDATE squad_requests SET status = 'replaced', decided_at = ? WHERE booking_id = ? AND status = 'pending'`).bind(at, b.id).run();
  const r = await env.DB.prepare(`INSERT INTO squad_requests (booking_id, at, user_id, who, team, players, before, added, removed, reason)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(b.id, at, me.id, whoName(me), b.team, JSON.stringify(ids), JSON.stringify(c.before.map((p) => p.id)), JSON.stringify(c.added), JSON.stringify(c.removed), reason).run();
  const id = r.meta.last_row_id, names = (l) => l.map((p) => p.name).join(', ');
  await act(env, me, 'Asked to change squad after the match', `${b.team} · ${when(b.date, b.start_time)}${c.added.length ? ` · add ${names(c.added)}` : ''}${c.removed.length ? ` · remove ${names(c.removed)}` : ''} · reason: ${reason}`);
  const other = await env.DB.prepare('SELECT team FROM bookings WHERE date = ? AND start_time = ? AND id != ?').bind(b.date, b.start_time, b.id).first();
  const admins = (await env.DB.prepare(`SELECT id, email FROM users WHERE role = 'admin' AND former_at IS NULL AND email IS NOT NULL AND email != ''`).all()).results;
  const link = `${await siteOrigin(env)}${matchUrl(b)}&req=${id}`;
  const subject = `Approval needed: ${b.team}'s squad for ${nice(b.date)}`;
  const body = `${whoName(me)} has asked to change the squad of ${b.team} for the match ${matchName(b.team, other && other.team)} on ${matchWhen(b)}.\n\n`
    + `${c.added.length ? `Add: ${names(c.added)}\n` : ''}${c.removed.length ? `Remove: ${names(c.removed)}\n` : ''}\nReason given by the captain:\n${reason}\n\n`
    + `To approve or decline, open:\n${link}\n\n`
    + `Captain: this copy is for your records. You can see the decision on the match page.\n\n— IISc Main Cricket Ground booking site`;
  let emailed = false;
  if (admins.length && emailReady(env)) {
    try { await sendEmail(env, admins.map((a) => a.email), subject, body, me.email ? [me.email] : []); emailed = true; await noteEmail(env, true); }
    catch (e) { await noteEmail(env, false, e.message); }
  }
  if (emailed) {
    await env.DB.prepare('UPDATE squad_requests SET emailed = 1 WHERE id = ?').bind(id).run();
    // The admins' phones too (the same alert as the email).
    for (const a of admins) await queueAlert(env, a.id, { title: subject, body: `${whoName(me)}: ${c.added.length ? `add ${names(c.added)}` : ''}${c.added.length && c.removed.length ? '; ' : ''}${c.removed.length ? `remove ${names(c.removed)}` : ''}. Tap to approve or decline.`, url: `${matchUrl(b)}&req=${id}`, tag: `q${id}`, noEmail: true });
  }
  return { ok: true, pending: true, request_id: id, emailed };
}

// A captain sign-up waits for an admin: one email to every admin (not the main admin), and their phones, with a
// link to the Captains tab, where it is approved or declined.
async function signupApprovalEmail(env, user, f, former) {
  const admins = (await env.DB.prepare(`SELECT id, email FROM users WHERE role = 'admin' AND former_at IS NULL AND email IS NOT NULL AND email != ''`).all()).results;
  if (!admins.length) return false;
  const link = `${await siteOrigin(env)}/dashboard#captains`;
  const subject = `Approval needed: new captain sign-up for ${user.team}`;
  const body = `${f.name} has signed up as the captain of ${user.team}${former ? ` (they were the captain of ${former.team} before)` : ''}, and needs an admin's approval before they can log in.\n\n`
    + `Name: ${f.name}\nTeam: ${user.team}\nEmail: ${user.email}\nMobile: ${f.phone}\nDepartment: ${f.department}\nDesignation: ${DESIGNATIONS[f.designation] || f.designation}${f.designation === 'student' && f.id_number ? `\nSR No. (last 5 digits): ${f.id_number}` : ''}\n\n`
    + `To approve or decline, open the Captains tab:\n${link}\n\n— IISc Main Cricket Ground booking site`;
  let ok = false;
  if (emailReady(env)) {
    try { await sendEmail(env, admins.map((a) => a.email), subject, body); ok = true; await noteEmail(env, true); }
    catch (e) { await noteEmail(env, false, e.message); }
  }
  if (ok) for (const a of admins) await queueAlert(env, a.id, { title: subject, body: `${f.name} · ${f.department}. Tap to approve or decline.`, url: '/dashboard#captains', tag: `c${user.id}`, noEmail: true });
  return ok;
}

// Booking changes by captains: tell the captains involved, and tell other captains when a place opens up.
// What admins do (booking for a team, removing a team) sends nothing to anyone: it is only in the activity log and
// the booking history.
async function bookingAlerts(env, me, kind, b) {
  // A booking sends nothing (neither to the captain nor to the other team).
  if (isStaff(me) || kind === 'booked') return;
  const s = await getSettings(env);
  const other = await env.DB.prepare('SELECT id, team, captain_id FROM bookings WHERE date = ? AND start_time = ? AND id != ?').bind(b.date, b.start_time, b.id || 0).first();
  const when = matchWhen(b), url = matchUrl(b);
  // cancelled by the captain
  if (other && other.captain_id) await queueAlert(env, other.captain_id, { title: `${b.team} cancelled your match`, body: `Your match on ${when} is waiting for an opponent again.`, url });
  // A place opened up: tell captains who can still book in this cycle (not banned, under their limit, not already
  // in this slot) and who have booked a slot in the last 4 weeks. Sent straight away.
  if (s.state !== 'open' || !inCycle(b.date, s) || extWaiting(b.date, s) || matchStart(b.date, b.start_time) <= Date.now()) return;
  const r = cycleRange(s), today = istNow().date;
  const alert = other
    ? { title: `Place free: play ${other.team}`, body: `A place opened on ${when} against ${other.team}. Book it on the site before someone else does.`, url: '/dashboard#book' }
    : { title: `Slot free: ${nice(b.date)}, ${t12(b.start_time)}`, body: `The slot on ${when} is free again. Book it on the site before someone else does.`, url: '/dashboard#book' };
  await env.DB.prepare(`INSERT INTO outbox (user_id, title, body, url, tag, created_at)
    SELECT u.id, ?, ?, ?, ?, ? FROM users u WHERE u.role = 'captain' AND u.former_at IS NULL AND u.pending_at IS NULL AND u.id != ?
      AND (SELECT COUNT(*) FROM bookings x WHERE x.captain_id = u.id AND x.date BETWEEN ? AND ?) < ?
      AND NOT EXISTS (SELECT 1 FROM bookings y WHERE y.date = ? AND y.start_time = ? AND y.captain_id = u.id)
      AND NOT EXISTS (SELECT 1 FROM bans z WHERE z.user_id = u.id AND (z.until IS NULL OR z.until >= ?))
      AND EXISTS (SELECT 1 FROM booking_history h WHERE h.captain_id = u.id AND h.action IN ('Booked', 'Added by admin') AND h.at >= ?)
    LIMIT 200`).bind(alert.title, alert.body, alert.url, `f${b.date}${b.start_time}`, Date.now(), b.captain_id || 0,
      r.from, r.to, s.per_team, b.date, b.start_time, today, Date.now() - 28 * 86400000).run();
}

// ---------- database setup ----------
// Set once the setup below has finished in this copy of the server. Each request runs the setup itself until then
// (every step is safe to run twice): a request never waits on work started by another request, because Cloudflare
// cannot finish that work if the other request is cut off (page closed, signal lost), and every request after it
// would then fail.
let schemaDone = false;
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
async function addMissingColumns(env) {
  const tables = [...new Set(NEW_COLUMNS.map((c) => c[0]))];
  const info = await env.DB.batch(tables.map((t) => env.DB.prepare(`PRAGMA table_info(${t})`)));
  const have = Object.fromEntries(tables.map((t, i) => [t, new Set(info[i].results.map((c) => c.name))]));
  // One column at a time: if another copy of the server added it a moment ago, that is fine.
  for (const [t, c, type] of NEW_COLUMNS.filter(([t, c]) => !have[t].has(c))) {
    try { await env.DB.prepare(`ALTER TABLE ${t} ADD COLUMN ${c} ${type}`).run(); }
    catch (e) { if (!/duplicate column/i.test(String(e && e.message || e))) throw e; }
  }
  // Players registered before designations were asked: students had an SR No., RAs and postdocs a membership No.
  await env.DB.prepare(`UPDATE players SET designation = CASE id_type WHEN 'sr' THEN 'student' WHEN 'gymkhana' THEN 'ra' END
    WHERE designation IS NULL AND id_type IN ('sr', 'gymkhana')`).run();
  // Each SR No. belongs to one student, so it can be registered only once.
  try { await env.DB.prepare(`CREATE UNIQUE INDEX IF NOT EXISTS players_unique_sr ON players (id_number) WHERE id_type = 'sr'`).run(); }
  catch (e) { console.error('SR index not created (duplicate SR numbers already saved?)', e); }
}
// The word "CEO" is no longer shown: rename it in names already stored (once).
async function renameMainAdmin(env) {
  if (await env.DB.prepare(`SELECT 1 AS x FROM settings WHERE name = 'main_admin_named'`).first()) return;
  const fix = (table, col) => [
    env.DB.prepare(`UPDATE ${table} SET ${col} = replace(${col}, ' (CEO)', '') WHERE role = 'ceo'`),
    env.DB.prepare(`UPDATE ${table} SET ${col} = 'Main admin' WHERE role = 'ceo' AND ${col} = 'CEO'`),
  ];
  await env.DB.batch([
    ...fix('activity', 'username'), ...fix('booking_history', 'who'), ...fix('player_history', 'who'), ...fix('user_history', 'who'), ...fix('squad_history', 'who'),
    env.DB.prepare(`UPDATE user_history SET action = 'Changed by the main admin' WHERE action = 'Changed by the CEO'`),
    env.DB.prepare(`INSERT OR REPLACE INTO settings (name, val) VALUES ('main_admin_named', '1')`),
  ]);
}
// Booking history started later: copy in the bookings that already exist, once.
async function backfillHistory(env) {
  if (await env.DB.prepare(`SELECT 1 AS x FROM settings WHERE name = 'history_backfilled'`).first()) return;
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO booking_history (at, booking_id, date, start_time, end_time, label, team, captain_id, action, user_id, who, role)
      SELECT b.created_at, b.id, b.date, b.start_time, b.end_time, b.label, b.team, b.captain_id,
        CASE WHEN u.role = 'captain' THEN 'Booked' ELSE 'Added by admin' END, b.created_by,
        CASE WHEN u.id IS NULL THEN NULL WHEN u.name IS NOT NULL AND u.name != '' THEN u.name || ' (' || u.username || ')' ELSE u.username END, u.role
      FROM bookings b LEFT JOIN users u ON u.id = b.created_by
      WHERE NOT EXISTS (SELECT 1 FROM booking_history h WHERE h.booking_id = b.id)`),
    env.DB.prepare(`INSERT OR REPLACE INTO settings (name, val) VALUES ('history_backfilled', '1')`),
  ]);
}
// Captains now sign up themselves with their IISc email. The captain logins that admins created by hand (with
// usernames and passwords) are removed once, with their sessions, phone notifications and team bans.
async function removeHandMadeCaptains(env) {
  if (await env.DB.prepare(`SELECT 1 AS x FROM settings WHERE name = 'captains_self_signup'`).first()) return;
  const theirs = `user_id IN (SELECT id FROM users WHERE role = 'captain')`;
  await env.DB.batch([
    ...['sessions', 'push_subs', 'login_codes', 'user_history', 'outbox', 'bans'].map((t) => env.DB.prepare(`DELETE FROM ${t} WHERE ${theirs}`)),
    env.DB.prepare(`DELETE FROM users WHERE role = 'captain'`),
    env.DB.prepare(`INSERT OR REPLACE INTO settings (name, val) VALUES ('captains_self_signup', '1')`),
  ]);
}
async function ensureDatabase(env) {
  if (!env.DB) fail(500, 'The database is not connected yet. Check the Cloudflare build log.');
  if (!schemaDone) {
    await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)));
    await upgradeBookings(env);
    await addMissingColumns(env);
    await backfillHistory(env);
    await renameMainAdmin(env);
    await removeHandMadeCaptains(env);
    await env.DB.prepare(`CREATE UNIQUE INDEX IF NOT EXISTS users_one_per_email ON users (lower(email), role) WHERE email IS NOT NULL AND email != ''`).run()
      .catch((e) => console.error('email index not created (two logins of one role share an email?)', e));
    schemaDone = true;
  }
  // First run: create the main admin login from the INITIAL_PASSWORD secret.
  const { n } = await env.DB.prepare(`SELECT COUNT(*) AS n FROM users WHERE role = 'ceo'`).first();
  if (n === 0) {
    if (!env.INITIAL_PASSWORD) return false;
    const now = Date.now();
    for (const [name, role] of [['CEO', 'ceo']]) {
      const { salt, hash } = await hashPassword(env.INITIAL_PASSWORD);
      await env.DB.prepare(`INSERT OR IGNORE INTO users (username, role, pass_salt, pass_hash, created_at) VALUES (?, ?, ?, ?, ?)`)
        .bind(name, role, salt, hash, now).run();
    }
  }
  return true;
}

// ---------- booking cycle and rules ----------
async function getSettings(env) {
  const { results } = await env.DB.prepare('SELECT name, val FROM settings').all();
  const s = Object.fromEntries(results.map((r) => [r.name, r.val]));
  // A limit change scheduled for a set time: once the time has come it becomes the limit. The first request after
  // that moment writes it in (taking lim_at first, so only one request does) and logs it.
  if (s.lim_at && Date.now() >= Number(s.lim_at)) {
    const due = { per_team: s.lim_per_team, player_limit: s.lim_player };
    s.per_team = due.per_team || s.per_team;
    if (due.player_limit) s.player_limit = due.player_limit;
    try {
      const won = await env.DB.prepare(`DELETE FROM settings WHERE name = 'lim_at' AND val = ? RETURNING val`).bind(s.lim_at).first();
      if (won) {
        const put = (name, val) => env.DB.prepare('INSERT OR REPLACE INTO settings (name, val) VALUES (?, ?)').bind(name, val);
        await env.DB.batch([
          ...(due.per_team ? [put('per_team', due.per_team)] : []),
          ...(due.player_limit ? [put('player_limit', due.player_limit)] : []),
          env.DB.prepare(`DELETE FROM settings WHERE name IN ('lim_per_team', 'lim_player')`),
        ]);
        await act(env, null, 'Changed limits as scheduled', [due.per_team && `slots per team ${due.per_team}`, due.player_limit && `matches per player ${due.player_limit}`].filter(Boolean).join(', '));
      }
    } catch (e) { console.error('scheduled limit change failed', e); }
    delete s.lim_at;
  }
  const openAt = s.open_at ? Number(s.open_at) : null;
  const until = s.until || null;
  const perTeam = Math.max(1, Number(s.per_team) || 2);
  const num = (v, d) => (v === undefined || v === null || v === '' || isNaN(Number(v)) ? d : Number(v));
  const playerLimitSet = s.player_limit ? Number(s.player_limit) : null;
  const now = istNow();
  let state = 'closed';
  if (openAt) state = now.ms < openAt ? 'scheduled' : (until && until < now.date ? 'ended' : 'open');
  // An extension of the cycle whose extra days open later: dates from ext_from can be booked only from ext_open_at.
  const extAt = s.ext_open_at ? Number(s.ext_open_at) : null;
  const extPending = !!(extAt && s.ext_from && until && s.ext_from <= until && now.ms < extAt);
  return {
    state, open_at: openAt, cycle_start: s.cycle_start || null, until, per_team: perTeam,
    ext_from: extPending ? s.ext_from : null, ext_open_at: extPending ? extAt : null,
    lim_at: s.lim_at ? Number(s.lim_at) : null, lim_per_team: s.lim_at && s.lim_per_team ? Number(s.lim_per_team) : null,
    lim_player: s.lim_at && s.lim_player ? Number(s.lim_player) : null,
    player_limit: playerLimitSet || perTeam, player_limit_set: playerLimitSet,
    cancel_hours: num(s.cancel_hours, 24), squad_hours: num(s.squad_hours, 48),
  };
}
const cycleRange = (s) => ({ from: s.cycle_start || '0000-01-01', to: s.until || '9999-12-31' });
const inCycle = (date, s) => { const r = cycleRange(s); return date >= r.from && date <= r.to; };
// A date in an extension of the cycle that has not opened for booking yet.
const extWaiting = (date, s) => !!(s.ext_from && date >= s.ext_from);
const momentText = (ms) => { const x = new Date(ms + IST_OFFSET_MS).toISOString(); return when(x.slice(0, 10), x.slice(11, 16)); };

// When a match starts and ends, as moments in time.
const matchStart = (date, start) => Date.parse(`${date}T${start}:00Z`) - IST_OFFSET_MS;
const minutes = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5)); // "24:00" is 1440
const matchEnd = (date, start, end) => matchStart(date, start) + Math.max(0, minutes(end) - minutes(start)) * 60000;
// A squad of at least 11 is due before the match starts. Captains can keep changing it until
// a set number of hours after the match ends, for last-minute changes.
const squadDeadline = (b, settings) => matchEnd(b.date, b.start_time, b.end_time) + settings.squad_hours * HOUR;
const cancelDeadline = (b, settings) => matchStart(b.date, b.start_time) - settings.cancel_hours * HOUR;

// A weekly slot applies to a date if the date falls inside its valid period.
const slotActiveOn = (s, date) => (!s.valid_from || s.valid_from <= date) && (!s.valid_to || s.valid_to >= date);
const ACTIVE_ON = '(valid_from IS NULL OR valid_from <= ?) AND (valid_to IS NULL OR valid_to >= ?)';

// Slots for a range of dates: weekly slots that applied on each date, plus anything already booked.
async function schedule(env, from, days) {
  const to = addDays(from, days - 1);
  const [{ results: slots }, { results: books }] = await env.DB.batch([
    env.DB.prepare('SELECT id, weekday, start_time, end_time, label, valid_from, valid_to FROM slots ORDER BY start_time'),
    env.DB.prepare(`SELECT b.id, b.date, b.start_time, b.end_time, b.label, b.team, b.captain_id, b.seat, ${SQUAD_SIZE} AS squad
      FROM bookings b WHERE b.date BETWEEN ? AND ? ORDER BY b.start_time, b.seat`).bind(from, to),
  ]);
  const out = [];
  for (let i = 0; i < days; i++) {
    const date = addDays(from, i), wd = weekdayOf(date);
    const list = slots.filter((s) => s.weekday === wd && slotActiveOn(s, date))
      .map((s) => ({ slot_id: s.id, start: s.start_time, end: s.end_time, label: s.label, bookings: [] }));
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

// ---------- players ----------
const DESIGNATIONS = { student: 'Student', ra: 'RA / Postdoc etc.', faculty: 'Faculty', officer: 'Officer' };
// Form messages ("Please enter …") reworded for a row of a sheet.
const importError = (m) => /Alumni/.test(m) ? 'Alumni email addresses cannot be used.'
  : /IISc email/.test(m) ? 'IISc email is missing or does not end in @iisc.ac.in.'
  : /valid email/.test(m) ? 'Email is missing or not valid.'
  : /mobile number/.test(m) ? 'Mobile is missing or not a valid 10-digit number.'
  : /player's name/.test(m) ? (/too long/.test(m) ? 'Name is too long (max 60 characters).' : 'Name is missing.') : m;
// Designation as people write it in a sheet: "Student", "RA", "Postdoc", "RA / Postdoc etc.", "Faculty", "Officer".
function designationKey(v) {
  const t = String(v ?? '').toLowerCase().replace(/[^a-z]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  if (/^post|\b(ra|postdoc|post doc|research associate|project associate)\b/.test(t)) return 'ra';
  if (/\b(student|students|phd|mtech|m tech|ms|msc|m sc|btech|b tech|ug|pg|scholar)\b/.test(t)) return 'student';
  if (/\b(faculty|professor|prof)\b/.test(t)) return 'faculty';
  if (/\bofficer\b/.test(t)) return 'officer';
  return '';
}
async function departmentNames(env) {
  const { results } = await env.DB.prepare('SELECT name FROM departments ORDER BY name COLLATE NOCASE').all();
  return results.map((r) => r.name);
}
async function playerFields(env, body) {
  const depts = await departmentNames(env);
  const dept = depts.find((d) => d.toLowerCase() === String(body.department ?? '').trim().toLowerCase());
  if (!dept) fail(400, depts.length ? 'Please choose a department from the list.' : 'No departments have been set up yet. Please ask an admin to add them.');
  // Designation decides the number asked for: SR No. for students; none otherwise. RA / Postdoc etc. give their
  // Gymkhana membership as a PDF with its end date instead (membershipInput), not a number.
  const designation = Object.hasOwn(DESIGNATIONS, String(body.designation)) ? body.designation : fail(400, 'Please choose the designation: Student, RA / Postdoc etc., Faculty or Officer.');
  const idType = designation === 'student' ? 'sr' : designation === 'ra' ? 'gymkhana' : 'na';
  let idNumber = String(body.id_number ?? '').trim();
  if (idType === 'sr' && !/^\d{5}$/.test(idNumber)) fail(400, 'Please enter the last 5 digits of the SR No.');
  if (idType !== 'sr') idNumber = '';
  return {
    name: text(body.name, 60, "the player's name"), department: dept, email: email(body.email, true),
    phone: mobile(body.phone), designation, id_type: idType, id_number: idNumber,
  };
}
// Gymkhana membership of an RA / Postdoc player: a PDF (at most 4 MB) and the date it ends. It counts for a match
// only if a PDF is saved and the membership has not ended by the match date.
const MEMBER_MAX = 4 * 1024 * 1024, MEMBER_PART = 90 * 1024;
const memberOk = (p, date) => p.designation !== 'ra' || !!(p.member_doc && p.member_until && p.member_until >= date);
// From a form: { until, bytes } (bytes null when only the date is given), or null when neither is given and not required.
function membershipInput(body, required, forDate) {
  const hasPdf = typeof body.member_pdf === 'string' && body.member_pdf.length > 0;
  const until = body.member_until ? String(body.member_until) : '';
  if (!hasPdf && !until) { if (required) fail(400, 'Please upload the Gymkhana membership (PDF) and enter the date it ends.'); return null; }
  if (!isDate(until)) fail(400, 'Please enter the date the Gymkhana membership ends.');
  if (until < istNow().date) fail(400, 'That Gymkhana membership has already ended. Please upload the renewed membership and its new end date.');
  if (forDate && until < forDate) fail(400, `This membership ends on ${nice(until)}, before the match on ${nice(forDate)}. Please upload a membership that is valid on the match day.`);
  if (!hasPdf) { if (required) fail(400, 'Please upload the Gymkhana membership as a PDF.'); return { until, bytes: null }; }
  const b64 = body.member_pdf.replace(/^data:[^,]*,/, '');
  if (b64.length > Math.ceil(MEMBER_MAX / 3) * 4 + 8) fail(400, 'The membership PDF is too large (at most 4 MB). Please upload a smaller file.');
  let bytes;
  try { bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)); } catch { fail(400, 'The membership file could not be read. Please choose it again.'); }
  if (bytes.length < 5 || String.fromCharCode(...bytes.slice(0, 5)) !== '%PDF-') fail(400, 'Please upload the Gymkhana membership as a PDF file.');
  return { until, bytes };
}
// Saves a membership for a player: the new PDF (replacing any earlier one) and its end date, in one go.
// Admins' uploads count straight away (and replace one waiting). A captain's upload (or a change of the end date)
// waits for an admin's approval: admins are emailed. Returns { pending } (true when it waits).
async function saveMembership(env, playerId, mem, me) {
  if (!isStaff(me)) return savePendingMembership(env, playerId, mem, me);
  await dropPendingMembership(env, playerId);
  if (!mem.bytes) { await env.DB.prepare('UPDATE players SET member_until = ?, member_declined = NULL WHERE id = ?').bind(mem.until, playerId).run(); return { pending: false }; }
  const doc = `(SELECT MAX(id) FROM member_docs WHERE player_id = ${Number(playerId)})`;
  const stmts = [env.DB.prepare('INSERT INTO member_docs (player_id, size, uploaded_at, uploaded_by) VALUES (?, ?, ?, ?)').bind(playerId, mem.bytes.length, Date.now(), me ? me.id : null)];
  for (let i = 0, k = 0; i < mem.bytes.length; i += MEMBER_PART, k++) {
    stmts.push(env.DB.prepare(`INSERT INTO member_doc_parts (doc_id, idx, data) VALUES (${doc}, ?, ?)`).bind(k, mem.bytes.slice(i, i + MEMBER_PART).buffer));
  }
  stmts.push(
    env.DB.prepare(`DELETE FROM member_doc_parts WHERE doc_id IN (SELECT id FROM member_docs WHERE player_id = ? AND id != ${doc})`).bind(playerId),
    env.DB.prepare(`DELETE FROM member_docs WHERE player_id = ? AND id != ${doc}`).bind(playerId),
    env.DB.prepare(`UPDATE players SET member_doc = ${doc}, member_until = ?, member_declined = NULL WHERE id = ?`).bind(mem.until, playerId),
  );
  await env.DB.batch(stmts);
  return { pending: false };
}
// Removes an upload that was waiting (its PDF too, unless it is the approved one).
async function dropPendingMembership(env, playerId) {
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM member_doc_parts WHERE doc_id IN (SELECT d.id FROM member_docs d JOIN players p ON p.id = d.player_id
        WHERE p.id = ? AND d.id = p.member_pending_doc AND d.id IS NOT COALESCE(p.member_doc, 0))`).bind(playerId),
    env.DB.prepare(`DELETE FROM member_docs WHERE player_id = ? AND id = (SELECT member_pending_doc FROM players WHERE id = ?) AND id IS NOT COALESCE((SELECT member_doc FROM players WHERE id = ?), 0)`).bind(playerId, playerId, playerId),
    env.DB.prepare('UPDATE players SET member_pending_doc = NULL, member_pending_until = NULL, member_pending_at = NULL, member_pending_by = NULL WHERE id = ?').bind(playerId),
  ]);
}
async function savePendingMembership(env, playerId, mem, me) {
  const p = await env.DB.prepare('SELECT * FROM players WHERE id = ?').bind(playerId).first();
  const keepDoc = mem.bytes ? null : (p.member_pending_doc || p.member_doc);
  if (!mem.bytes && !keepDoc) fail(400, 'Please upload the Gymkhana membership (PDF).');
  if (mem.bytes) await dropPendingMembership(env, playerId);
  const at = Date.now();
  if (mem.bytes) {
    const doc = `(SELECT MAX(id) FROM member_docs WHERE player_id = ${Number(playerId)})`;
    const stmts = [env.DB.prepare('INSERT INTO member_docs (player_id, size, uploaded_at, uploaded_by) VALUES (?, ?, ?, ?)').bind(playerId, mem.bytes.length, at, me ? me.id : null)];
    for (let i = 0, k = 0; i < mem.bytes.length; i += MEMBER_PART, k++) {
      stmts.push(env.DB.prepare(`INSERT INTO member_doc_parts (doc_id, idx, data) VALUES (${doc}, ?, ?)`).bind(k, mem.bytes.slice(i, i + MEMBER_PART).buffer));
    }
    stmts.push(env.DB.prepare(`UPDATE players SET member_pending_doc = ${doc}, member_pending_until = ?, member_pending_at = ?, member_pending_by = ?, member_declined = NULL WHERE id = ?`)
      .bind(mem.until, at, me ? me.id : null, playerId));
    await env.DB.batch(stmts);
  } else {
    await env.DB.prepare('UPDATE players SET member_pending_doc = ?, member_pending_until = ?, member_pending_at = ?, member_pending_by = ?, member_declined = NULL WHERE id = ?')
      .bind(keepDoc, mem.until, at, me ? me.id : null, playerId).run();
  }
  await membershipApprovalEmail(env, p, mem, me);
  return { pending: true };
}
// One email to every admin (not the main admin), and their phones, to check an uploaded membership.
async function membershipApprovalEmail(env, p, mem, me) {
  const admins = (await env.DB.prepare(`SELECT id, email FROM users WHERE role = 'admin' AND former_at IS NULL AND email IS NOT NULL AND email != ''`).all()).results;
  if (!admins.length) return false;
  const subject = `Approval needed: Gymkhana membership of ${p.name}`;
  const body = `${me ? whoName(me) : 'A captain'} has uploaded the Gymkhana membership of ${p.name} (${p.department}, RA / Postdoc etc.)${mem.bytes ? '' : ' with a new end date'}.\n\n`
    + `Membership valid until (as entered): ${nice(mem.until)} ${mem.until.slice(0, 4)}\n\n`
    + `Please check that the PDF is the Gymkhana membership and that the end date is right, then approve or decline it in the Players tab:\n${await siteOrigin(env)}/dashboard#players\n\n`
    + `Until it is approved, ${p.name} can be added to squads only if an earlier approved membership is still valid.\n\n— IISc Main Cricket Ground booking site`;
  let ok = false;
  if (emailReady(env)) {
    try { await sendEmail(env, admins.map((a) => a.email), subject, body); ok = true; await noteEmail(env, true); }
    catch (e) { await noteEmail(env, false, e.message); }
  }
  if (ok) for (const a of admins) await queueAlert(env, a.id, { title: subject, body: `Valid until ${nice(mem.until)} (as entered). Tap to check and approve.`, url: '/dashboard#players', tag: `g${p.id}`, noEmail: true });
  return ok;
}
// A captain's own player record that needs updating: their 6-monthly confirmation (or they were picked to confirm),
// or, for RA / Postdoc etc., a Gymkhana membership that is not valid (and none is waiting for approval). Such a
// captain cannot book: they are logged out, and update the record as part of logging in (their login code confirms it).
async function ownUpdate(env, user, date) {
  if (!user || user.role !== 'captain' || !user.player_id) return null;
  const p = await env.DB.prepare('SELECT * FROM players WHERE id = ?').bind(user.player_id).first();
  if (!p) return null;
  const verify = needsVerify(p, date), member = p.designation === 'ra' && !memberOk(p, date) && !p.member_pending_at;
  return verify || member ? { verify, member, player: p } : null;
}
// How a captain sees an RA's membership: waiting for approval, or why the last upload was declined.
const memberWhy = (p) => p.member_pending_at ? 'Gymkhana membership waiting for an admin\'s approval'
  : p.member_declined ? `Gymkhana membership upload declined: ${p.member_declined}` : null;
const memberChange = (p, mem) => [{ field: 'Gymkhana membership', from: p && p.member_until ? `valid until ${nice(p.member_until)}` : '(none)',
  to: `${mem.bytes ? 'new PDF, ' : ''}valid until ${nice(mem.until)}` }];
// Students and RA / Postdoc etc. confirm their own details by a code sent to their email. Once confirmed, that lasts
// about 6 months (verified_until). A player picked to confirm (verify_asked_at) or whose confirmation has run out must
// confirm again before a captain can add them to a squad. Faculty and officers never need to.
const NEEDS_CODE = new Set(['student', 'ra']);
const needsVerify = (p, date) => NEEDS_CODE.has(p.designation) && (p.verified_until ? p.verified_until < date : !!p.verify_asked_at);
// The end of a new confirmation: about 6 months ahead, on the first day with fewer than 5 other ends, so that only a
// few profiles run out on any one day.
async function verifiedUntil(env) {
  let d = addDays(istNow().date, 182);
  const { results } = await env.DB.prepare(`SELECT verified_until AS d, COUNT(*) AS n FROM players WHERE verified_until >= ? GROUP BY verified_until`).bind(d).all();
  const full = new Set(results.filter((r) => r.n >= 5).map((r) => r.d));
  while (full.has(d)) d = addDays(d, 1);
  return d;
}
// What the player confirms in the email: their name, and the SR No. for a student.
const codeDetails = (f) => JSON.stringify([f.email, f.name.trim().toLowerCase(), f.designation, f.designation === 'student' ? f.id_number : '']);
// Emails a 6-digit code to the player (works for 5 minutes) listing the details the captain or admin entered.
async function sendPlayerCode(env, me, f, playerId) {
  const at = Date.now(), prev = await env.DB.prepare('SELECT * FROM player_codes WHERE email = ?').bind(f.email).first();
  const dh = await sha256(codeDetails(f));
  // A new code only 2 minutes after the last one to this email, so nobody's inbox can be flooded. Asked again
  // sooner for the same details, the code already sent still works.
  if (prev && at - prev.sent_at < CODE_WAIT) {
    const wait = Math.ceil((CODE_WAIT - (at - prev.sent_at)) / 1000);
    if (prev.details_hash === dh && at < prev.expires_at && prev.tries < 5) return { sent_to: f.email, again: true, wait };
    fail(429, `A code was sent to ${f.email} less than 2 minutes ago. You can send a new one in ${waitText(wait)}.`, { wait });
  }
  if (!emailReady(env)) fail(503, 'The site cannot send emails right now, so players cannot confirm their registration. Please try again later.');
  const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0');
  const salt = b64e(crypto.getRandomValues(new Uint8Array(16)));
  const by = me.role === 'captain' ? `Team captain ${me.name || 'of ' + (me.team || 'a team')}${me.team ? ` (${me.team})` : ''}` : `Admin ${me.name || ''}`.trim();
  const byShort = me.name || (me.role === 'captain' ? 'your captain' : 'the admin');
  const update = !!playerId;
  const body = `${by} ${update ? 'is asking you to confirm your registration' : 'wants to register you'} on the IISc MCG booking portal, so that you can ${update ? 'keep playing' : 'play'} for teams in matches at the Main Cricket Ground.\n\n`
    + `Details entered by ${byShort}:\nName: ${f.name}\n${f.designation === 'student' ? `SR No. (last 5 digits): ${f.id_number}\n` : ''}\n`
    + `If these details are correct, share this code with ${me.role === 'captain' ? 'your captain' : 'the admin'} only: ${code}\n\n`
    + `If they are not correct, or you do not want to be registered, please ignore this email.\n\n— IISc Main Cricket Ground booking site`;
  try {
    await sendEmail(env, f.email, `${byShort} ${update ? 'asks you to confirm your registration' : 'wants to register you'} for IISc MCG matches`, body);
    await noteEmail(env, true);
  } catch (e) { await noteEmail(env, false, e.message); fail(502, `We could not email the code to ${f.email}. Please check the email address, or try again in a few minutes.`); }
  await env.DB.prepare('INSERT OR REPLACE INTO player_codes (email, code_hash, salt, details_hash, player_id, expires_at, tries, sent_at, sent_by) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)')
    .bind(f.email, await sha256(code + salt), salt, dh, playerId || 0, at + 5 * 60000, at, me.id).run();
  return { sent_to: f.email, wait: CODE_WAIT / 1000 };
}
// Checks the code the player shared. The details must be the ones the email listed.
async function checkPlayerCode(env, f, code, playerId) {
  const r = await env.DB.prepare('SELECT * FROM player_codes WHERE email = ?').bind(f.email).first();
  if (!r || (r.player_id || 0) !== (playerId || 0)) fail(400, 'Please send the code to the player first.', { code_needed: true });
  if (Date.now() > r.expires_at) fail(400, 'That code has expired (codes work for 5 minutes). Tap "Send a new code".', { code_needed: true });
  if (r.tries >= 5) fail(429, 'Too many wrong codes. Tap "Send a new code".', { code_needed: true });
  if (r.details_hash !== await sha256(codeDetails(f))) fail(400, 'The name, designation, SR No. or email has changed since the code was sent. Tap "Send a new code" so the player can check the new details.', { code_needed: true });
  const c = String(code ?? '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(c) || !sameString(await sha256(c + r.salt), r.code_hash)) {
    await env.DB.prepare('UPDATE player_codes SET tries = tries + 1 WHERE email = ?').bind(f.email).run();
    fail(400, `That code is not right. ${4 - r.tries > 0 ? `${4 - r.tries} ${4 - r.tries === 1 ? 'try' : 'tries'} left.` : 'Tap "Send a new code".'}`);
  }
  await env.DB.prepare('DELETE FROM player_codes WHERE email = ?').bind(f.email).run();
}
// Daily jobs, from the 15-minute timer:
//  - on a day with at least one booked match, 5 players who have never confirmed their profile (students and RA /
//    Postdoc, from 5 different departments) are picked to confirm it, until everyone has;
//  - players with no match and captains with no booking for 6 months become former players / former captains
//    (an active captain's own player record stays, as they still log in and book).
async function dailyJobs(env, now) {
  const s = Object.fromEntries((await env.DB.prepare(`SELECT name, val FROM settings WHERE name IN ('verify_pick_date', 'former_date', 'captains_confirmed')`).all()).results.map((r) => [r.name, r.val]));
  // Once: captains who signed up before codes for players began confirmed their own details with their login code,
  // so their player records count as confirmed (ends spread out like any other confirmation).
  if (!s.captains_confirmed) {
    const { results } = await env.DB.prepare(`SELECT p.id FROM players p JOIN users u ON u.player_id = p.id AND u.role = 'captain'
        WHERE p.designation IN ('student', 'ra') AND p.verified_until IS NULL`).all();
    const stmts = [env.DB.prepare(`INSERT OR REPLACE INTO settings (name, val) VALUES ('captains_confirmed', ?)`).bind(now.date)];
    if (results.length) {
      const first = addDays(now.date, 182);
      const n = Object.fromEntries((await env.DB.prepare('SELECT verified_until AS d, COUNT(*) AS n FROM players WHERE verified_until >= ? GROUP BY verified_until').bind(first).all()).results.map((r) => [r.d, r.n]));
      let d = first;
      for (const r of results) {
        while ((n[d] || 0) >= 5) d = addDays(d, 1);
        n[d] = (n[d] || 0) + 1;
        stmts.push(env.DB.prepare('UPDATE players SET verified_until = ? WHERE id = ?').bind(d, r.id));
      }
    }
    for (let i = 0; i < stmts.length; i += 90) await env.DB.batch(stmts.slice(i, i + 90));
  }
  if (s.verify_pick_date !== now.date && await env.DB.prepare('SELECT 1 AS x FROM bookings WHERE date = ? LIMIT 1').bind(now.date).first()) {
    const { results } = await env.DB.prepare(`SELECT id, department FROM players WHERE designation IN ('student', 'ra') AND former_at IS NULL
        AND verified_until IS NULL AND verify_asked_at IS NULL`).all();
    const byDept = new Map();
    for (const p of results) (byDept.get(p.department) || byDept.set(p.department, []).get(p.department)).push(p.id);
    const rand = (n) => crypto.getRandomValues(new Uint32Array(1))[0] % n;
    const depts = [...byDept.keys()], picked = [];
    while (picked.length < 5 && depts.length) {
      const ids = byDept.get(depts.splice(rand(depts.length), 1)[0]);
      picked.push(ids[rand(ids.length)]);
    }
    const stmts = [env.DB.prepare(`INSERT OR REPLACE INTO settings (name, val) VALUES ('verify_pick_date', ?)`).bind(now.date)];
    if (picked.length) {
      stmts.push(env.DB.prepare(`UPDATE players SET verify_asked_at = ? WHERE id IN (${picked.map(() => '?').join(',')})`).bind(Date.now(), ...picked));
      stmts.push(...picked.map((id) => playerHistory(env, null, id, 'Asked to confirm their profile (picked at random)')));
    }
    await env.DB.batch(stmts);
    if (picked.length) await act(env, null, 'Picked players to confirm their profile', `${picked.length} players`);
  }
  if (s.former_date !== now.date) {
    const cutoffDate = addDays(now.date, -182), cutoffMs = Date.now() - 182 * 86400000, t = Date.now();
    const { results: fp } = await env.DB.prepare(`SELECT id, name FROM players p WHERE former_at IS NULL AND COALESCE(active_since, created_at) < ?
        AND NOT EXISTS (SELECT 1 FROM squad_players sp JOIN bookings b ON b.id = sp.booking_id WHERE sp.player_id = p.id AND b.date >= ?)
        AND NOT EXISTS (SELECT 1 FROM users c WHERE c.player_id = p.id AND c.role = 'captain' AND c.former_at IS NULL)`).bind(cutoffMs, cutoffDate).all();
    const { results: fc } = await env.DB.prepare(`SELECT id, name, team FROM users u WHERE role = 'captain' AND former_at IS NULL AND pending_at IS NULL AND COALESCE(active_since, created_at) < ?
        AND NOT EXISTS (SELECT 1 FROM booking_history h WHERE h.captain_id = u.id AND h.action IN ('Booked', 'Added by admin') AND h.at >= ?)
        AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.captain_id = u.id AND (b.created_at >= ? OR b.date >= ?))`).bind(cutoffMs, cutoffMs, cutoffMs, now.date).all();
    const stmts = [env.DB.prepare(`INSERT OR REPLACE INTO settings (name, val) VALUES ('former_date', ?)`).bind(now.date)];
    for (let i = 0; i < fp.length; i += 90) { const part = fp.slice(i, i + 90).map((p) => p.id); stmts.push(env.DB.prepare(`UPDATE players SET former_at = ? WHERE id IN (${part.map(() => '?').join(',')})`).bind(t, ...part)); }
    for (const u of fc) stmts.push(
      env.DB.prepare('UPDATE users SET former_at = ? WHERE id = ?').bind(t, u.id),
      env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(u.id),
      env.DB.prepare('DELETE FROM push_subs WHERE user_id = ?').bind(u.id));
    await env.DB.batch(stmts);
    if (fp.length) await act(env, null, 'Moved to former players (no match in 6 months)', fp.slice(0, 40).map((p) => p.name).join(', ') + (fp.length > 40 ? ` and ${fp.length - 40} more` : ''));
    if (fc.length) await act(env, null, 'Moved to former captains (no booking in 6 months)', fc.map((u) => `${u.team}${u.name ? ` (${u.name})` : ''}`).join(', '));
  }
}
// Another registered player with the same email, mobile or SR No. Returns a message saying which, or null.
async function duplicatePlayer(env, f, exceptId = 0) {
  const d = await env.DB.prepare(`SELECT name, department, email, phone, id_type, id_number FROM players
    WHERE id != ? AND (email = ? OR phone = ? OR (? = 'sr' AND id_type = 'sr' AND id_number = ?)) LIMIT 1`)
    .bind(exceptId, f.email, f.phone, f.id_type, f.id_number).first();
  if (!d) return null;
  const what = d.email === f.email ? 'this IISc email' : d.phone === f.phone ? 'this mobile number' : `the SR No. ending ${f.id_number}`;
  return `${d.name} (${d.department}) is already registered with ${what}.`;
}
// What changed between a saved player and new details, for the player's history.
function playerChanges(p, f) {
  const numLabel = (t) => (t === 'sr' ? 'SR No.' : t === 'gymkhana' ? 'Membership No.' : 'Number');
  const changes = [];
  for (const [k, label] of [['name', 'Name'], ['department', 'Department'], ['email', 'Email'], ['phone', 'Mobile']]) {
    if ((p[k] || '') !== f[k]) changes.push({ field: label, from: p[k] || '', to: f[k] });
  }
  if ((p.designation || '') !== f.designation) changes.push({ field: 'Designation', from: DESIGNATIONS[p.designation] || '', to: DESIGNATIONS[f.designation] });
  if ((p.id_number || '') !== f.id_number || p.id_type !== f.id_type) {
    changes.push({ field: p.id_type === f.id_type ? numLabel(f.id_type) : `${numLabel(p.id_type)} / ${numLabel(f.id_type)}`, from: p.id_number || '', to: f.id_number });
  }
  return changes;
}
// How many matches each player is in during the current cycle (optionally leaving out one booking).
async function playedCounts(env, s, excludeBooking = 0) {
  const r = cycleRange(s);
  const { results } = await env.DB.prepare(`SELECT sp.player_id, COUNT(*) AS n FROM squad_players sp JOIN bookings b ON b.id = sp.booking_id
    WHERE b.date BETWEEN ? AND ? AND sp.booking_id != ? GROUP BY sp.player_id`).bind(r.from, r.to, excludeBooking).all();
  return Object.fromEntries(results.map((x) => [x.player_id, x.n]));
}
// Player bans that are still in force on a date (no end date, or ending on/after it).
async function playerBans(env, date) {
  const { results } = await env.DB.prepare(`SELECT player_id, reason, until FROM bans WHERE player_id IS NOT NULL AND (until IS NULL OR until >= ?)
    ORDER BY CASE WHEN until IS NULL THEN 1 ELSE 0 END, until`).bind(date).all();
  const out = {};
  for (const b of results) out[b.player_id] = { reason: b.reason, until: b.until }; // the longest ban wins
  return out;
}
async function teamBan(env, userId, date) {
  return env.DB.prepare(`SELECT reason, until FROM bans WHERE user_id = ? AND (until IS NULL OR until >= ?)
    ORDER BY CASE WHEN until IS NULL THEN 0 ELSE 1 END, until DESC LIMIT 1`).bind(userId, date).first();
}
const banText = (b) => `${b.until ? `banned until ${nice(b.until)}` : 'banned'}: ${b.reason}`;

// ---------- the API ----------
async function api(request, env, url, ctx = {}) {
  const method = request.method;
  const path = url.pathname.replace(/\/+$/, '');
  // Requests that change something must come from this site's own pages.
  if (method !== 'GET' && request.headers.get('x-mcg') !== '1') fail(403, 'Request blocked.');

  const ready = await ensureDatabase(env);
  const me = await currentUser(env, request);
  ctx.me = me;
  if (me && me.renewCookie) ctx.renewCookie = me.renewCookie;
  // Logged in and has confirmed their details for this login.
  const needUser = () => {
    if (!me) fail(401, 'Please log in.');
    if (!me.confirmed) fail(428, 'Please confirm your details first.');
    return me;
  };
  const needStaff = () => (isStaff(needUser()) ? me : fail(403, 'Only admins can do this.'));
  const now = istNow();
  let m;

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

  // --- public list of team captains ---
  if (path === '/api/captains' && method === 'GET') {
    const { results } = await env.DB.prepare(`SELECT COALESCE(NULLIF(team, ''), username) AS team, COALESCE(name, '') AS name,
        CASE WHEN name IS NULL OR name = '' THEN '' ELSE COALESCE(phone, '') END AS phone, COALESCE(email, '') AS email
      FROM users WHERE role = 'captain' AND former_at IS NULL AND pending_at IS NULL ORDER BY team COLLATE NOCASE`).all();
    return json({ captains: results });
  }

  // --- login / logout / me ---
  // ---- Logging in ----
  // Everyone logs in with their email and a 6-digit code emailed to it. Once the code is right:
  //  - the main admin's email (the one saved on the main admin login, which only changes in the database) chooses
  //    Main admin, Admin or Captain;
  //  - an email added as an admin chooses Admin or Captain;
  //  - any other IISc email is a captain: logged in straight away if registered, otherwise signed up (player details
  //    and team name), which registers them as a player and as their team's captain.
  // The main admin can also log in with the password, for when the site cannot send email.
  const loginKeys = async (name) => {
    const ip = request.headers.get('cf-connecting-ip') || 'unknown', since = Date.now() - 15 * 60 * 1000;
    const keys = ['u:' + name.toLowerCase(), 'ip:' + ip];
    const [{ n: userFails }, { n: ipFails }] = await Promise.all(keys.map((k) =>
      env.DB.prepare('SELECT COUNT(*) AS n FROM login_failures WHERE fail_key = ? AND at > ?').bind(k, since).first()));
    if (userFails >= MAX_FAILS_PER_USER || ipFails >= MAX_FAILS_PER_IP) fail(429, 'Too many wrong attempts. Please wait 15 minutes and try again.');
    return keys;
  };
  const noteFail = (keys) => env.DB.batch([
    ...keys.map((k) => env.DB.prepare('INSERT INTO login_failures (fail_key, at) VALUES (?, ?)').bind(k, Date.now())),
    env.DB.prepare('DELETE FROM login_failures WHERE at < ?').bind(Date.now() - 86400000),
  ]);
  // A new login session. A login with its name and mobile saved is ready at once; one without (an admin's first
  // login) asks for them first. Each login stays open in at most 3 places on phones/tablets and 1 computer.
  const newSession = async (user, device, keys) => {
    const readyNow = !!(user.name && user.phone);
    const token = hex(crypto.getRandomValues(new Uint8Array(32))), th = await sha256(token);
    const stmts = [
      env.DB.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, confirmed, device, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(th, user.id, Date.now() + SESSION_DAYS * 86400000, readyNow ? 1 : 0, device, Date.now()),
      env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(Date.now()),
      env.DB.prepare('DELETE FROM login_failures WHERE fail_key = ?').bind(keys[0]),
    ];
    if (readyNow) stmts.push(
      trimSessions(env, user.id, th, device),
      env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ? AND confirmed = 0 AND COALESCE(created_at, 0) < ?').bind(user.id, th, Date.now() - 15 * 60000),
    );
    await env.DB.batch(stmts);
    return { cookie: cookieHeader(token, SESSION_DAYS * 86400), confirmed: readyNow };
  };
  const loggedIn = async (user, body, keys, ticketHash) => {
    const { cookie, confirmed } = await newSession(user, deviceOf(request, body.device), keys);
    if (ticketHash) await env.DB.prepare('DELETE FROM email_tickets WHERE token_hash = ? OR expires_at < ?').bind(ticketHash, Date.now()).run();
    return json({ done: true, role: user.role, confirmed }, 200, { 'set-cookie': cookie });
  };
  const mainAdmin = () => env.DB.prepare(`SELECT * FROM users WHERE role = 'ceo' ORDER BY id LIMIT 1`).first();
  // A captain sign-up still waiting for an admin.
  const pendingInfo = (u) => ({ pending: true, team: u.team, since: u.pending_at });
  // What the login page shows a captain whose own player record needs updating: the record and the departments.
  const updateInfo = async (upd) => {
    const p = upd.player;
    return { update_profile: true, verify: upd.verify, member: upd.member, email: p.email, departments: await departmentNames(env),
      player: { name: p.name, department: p.department, email: p.email, phone: p.phone, designation: p.designation, id_type: p.id_type, id_number: p.id_number,
        member_until: p.member_until, member_doc: !!p.member_doc, member_pending: !!p.member_pending_at } };
  };
  // The logins that use an email, and the ways it can log in.
  const loginsFor = async (mail) => {
    const { results } = await env.DB.prepare('SELECT * FROM users WHERE lower(email) = ? ORDER BY id').bind(mail).all();
    const ceo = results.find((u) => u.role === 'ceo'), admin = results.find((u) => u.role === 'admin');
    const pending = results.find((u) => u.role === 'captain' && u.pending_at);
    const captain = results.find((u) => u.role === 'captain' && !u.former_at && !u.pending_at), former = results.find((u) => u.role === 'captain' && u.former_at && !u.pending_at);
    return { ceo, admin, captain, former, pending, roles: [...(ceo ? ['ceo', 'admin'] : admin ? ['admin'] : []), 'captain'] };
  };
  // What signing up shows: the player record already saved with this email (if any) and the departments.
  const signupInfo = async (mail) => {
    const p = await env.DB.prepare('SELECT name, department, email, phone, designation, id_type, id_number, member_until, member_doc FROM players WHERE lower(email) = ?').bind(mail).first();
    if (p) p.member_doc = !!p.member_doc;
    return { signup: true, email: mail, player: p || null, departments: await departmentNames(env), iisc: isIiscEmail(mail) };
  };
  const ticketFrom = async (body) => {
    const t = typeof body.ticket === 'string' && /^[a-f0-9]{64}$/.test(body.ticket) ? body.ticket : '';
    const th = t && await sha256(t);
    const row = th && await env.DB.prepare('SELECT email, expires_at FROM email_tickets WHERE token_hash = ?').bind(th).first();
    if (!row || row.expires_at < Date.now()) fail(400, 'This page has timed out. Please enter your email again.', { restart: true });
    return { email: row.email, hash: th };
  };
  // Asking for a code. Without an @: the main admin's password login.
  if (path === '/api/auth/start' && method === 'POST') {
    if (!ready) fail(503, 'Setup is not finished: add the INITIAL_PASSWORD secret in Cloudflare, then try again.');
    const body = await readBody(request);
    const raw = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    if (!raw) fail(400, 'Please enter your IISc email.');
    const ceo = await mainAdmin();
    if (!raw.includes('@')) {
      if (ceo && raw === ceo.username.toLowerCase()) return json({ mode: 'password' });
      fail(400, 'Please enter your IISc email (ending in iisc.ac.in).');
    }
    const mail = email(raw);
    const ceoMail = !!(ceo && ceo.email && ceo.email.toLowerCase() === mail);
    if (!ceoMail && /alumni/i.test(mail)) fail(400, ALUMNI_MSG);
    if (!ceoMail && !isIiscEmail(mail)) fail(400, 'Please use your IISc email (ending in iisc.ac.in).');
    if (!emailReady(env)) {
      if (ceoMail) return json({ mode: 'password', note: 'Email codes are not working right now, so please log in with your password.' });
      fail(503, 'Logging in is not available right now because the site cannot send emails. Please try again later.');
    }
    const prev = await env.DB.prepare('SELECT * FROM email_logins WHERE email = ?').bind(mail).first();
    const at = Date.now(), fresh = !prev || at - prev.first_sent > HOUR;
    // A new code only 2 minutes after the last one (the code already sent still works meanwhile).
    if (prev && at - prev.sent_at < CODE_WAIT) {
      const wait = Math.ceil((CODE_WAIT - (at - prev.sent_at)) / 1000);
      return json({ mode: 'code', sent_to: mail, wait, note: `A code was sent less than 2 minutes ago. You can ask for a new one in ${waitText(wait)}.` });
    }
    if (!fresh && prev.sends >= 5) fail(429, 'Too many codes asked for. Please try again in an hour.');
    const ip = 'code-ip:' + (request.headers.get('cf-connecting-ip') || 'unknown');
    const { n: byIp } = await env.DB.prepare('SELECT COUNT(*) AS n FROM username_requests WHERE key = ? AND at > ?').bind(ip, at - HOUR).first();
    if (byIp >= 30) fail(429, 'Too many codes asked for from this network. Please try again in an hour.');
    await env.DB.batch([
      env.DB.prepare('INSERT INTO username_requests (key, at) VALUES (?, ?)').bind(ip, at),
      env.DB.prepare('DELETE FROM username_requests WHERE at < ?').bind(at - 86400000),
    ]);
    const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0');
    const salt = b64e(crypto.getRandomValues(new Uint8Array(16)));
    try {
      await sendEmail(env, mail, `Your IISc MCG code: ${code}`,
        `Your code is ${code}\n\nEnter it on the IISc Main Cricket Ground booking site to log in or sign up.\n\nIf you did not ask for this, you can ignore this email.\n\n— IISc Main Cricket Ground booking site`);
      await noteEmail(env, true);
    } catch (e) {
      await noteEmail(env, false, e.message);
      if (ceoMail) return json({ mode: 'password', note: 'We could not email your code, so please log in with your password this time.' });
      fail(502, 'We could not email your code. Please try again in a few minutes.');
    }
    await env.DB.prepare('INSERT OR REPLACE INTO email_logins (email, code_hash, salt, expires_at, tries, sent_at, sends, first_sent) VALUES (?, ?, ?, ?, 0, ?, ?, ?)')
      .bind(mail, await sha256(code + salt), salt, at + 10 * 60000, at, fresh ? 1 : prev.sends + 1, fresh ? at : prev.first_sent).run();
    return json({ mode: 'code', sent_to: mail, wait: CODE_WAIT / 1000 });
  }
  // The code from the email. Then: logged in (a registered captain), or a choice of how to log in, or sign-up.
  if (path === '/api/auth/verify' && method === 'POST') {
    const body = await readBody(request);
    const mail = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    if (!mail) fail(400, 'Please enter your IISc email.');
    const keys = await loginKeys(mail);
    const r = await env.DB.prepare('SELECT * FROM email_logins WHERE email = ?').bind(mail).first();
    if (!r) fail(400, 'Please ask for a code first.');
    if (Date.now() > r.expires_at) fail(400, 'That code has expired. Tap "Send a new code".');
    if (r.tries >= 5) fail(429, 'Too many wrong codes. Tap "Send a new code".');
    const code = String(body.code ?? '').replace(/\s/g, '');
    if (!/^\d{6}$/.test(code) || !sameString(await sha256(code + r.salt), r.code_hash)) {
      await env.DB.prepare('UPDATE email_logins SET tries = tries + 1 WHERE email = ?').bind(mail).run();
      await noteFail(keys);
      fail(400, `That code is not right. ${4 - r.tries > 0 ? `${4 - r.tries} ${4 - r.tries === 1 ? 'try' : 'tries'} left.` : 'Tap "Send a new code".'}`);
    }
    await env.DB.prepare('DELETE FROM email_logins WHERE email = ?').bind(mail).run();
    const { roles, captain, pending } = await loginsFor(mail);
    const upd = captain && await ownUpdate(env, captain, now.date);
    if (roles.length === 1 && captain && !upd) return loggedIn(captain, body, keys);
    if (roles.length === 1 && pending) return json(pendingInfo(pending));
    const token = hex(crypto.getRandomValues(new Uint8Array(32)));
    await env.DB.prepare('INSERT INTO email_tickets (token_hash, email, expires_at) VALUES (?, ?, ?)').bind(await sha256(token), mail, Date.now() + 30 * 60000).run();
    if (roles.length === 1 && upd) return json({ ticket: token, ...(await updateInfo(upd)) });
    if (roles.length === 1) return json({ ticket: token, ...(await signupInfo(mail)) });
    return json({ ticket: token, choose: roles, captain_registered: !!captain, captain_pending: !!pending });
  }
  // Main admin, admin or captain, for an email that can log in more than one way.
  if (path === '/api/auth/choose' && method === 'POST') {
    const body = await readBody(request);
    const t = await ticketFrom(body);
    const keys = ['u:' + t.email];
    const { roles, ceo, admin, captain, pending } = await loginsFor(t.email);
    if (!roles.includes(body.role)) fail(403, 'You cannot log in that way.');
    if (body.role === 'captain' && pending) return json(pendingInfo(pending));
    if (body.role === 'ceo') return loggedIn(ceo, body, keys, t.hash);
    if (body.role === 'admin') {
      let a = admin;
      if (!a) { // the main admin acting as an admin: their admin login is made the first time
        await env.DB.prepare(`INSERT INTO users (username, role, name, email, phone, pass_salt, pass_hash, created_at, created_by) VALUES (?, 'admin', ?, ?, ?, '', '', ?, ?)`)
          .bind('admin:' + t.email, ceo.name, t.email, ceo.phone, Date.now(), ceo.id).run();
        a = await env.DB.prepare(`SELECT * FROM users WHERE username = ?`).bind('admin:' + t.email).first();
      }
      return loggedIn(a, body, keys, t.hash);
    }
    if (captain) {
      const upd = await ownUpdate(env, captain, now.date);
      return upd ? json({ ticket: body.ticket, ...(await updateInfo(upd)) }) : loggedIn(captain, body, keys, t.hash);
    }
    return json({ ticket: body.ticket, ...(await signupInfo(t.email)) });
  }
  // A captain updating their own player record while logging in (it needed updating): the code they just entered
  // confirms the details (for about 6 months). A new Gymkhana membership waits for an admin's approval, as always.
  if (path === '/api/auth/update-profile' && method === 'POST') {
    const body = await readBody(request, 6000000);
    const t = await ticketFrom(body);
    const keys = ['u:' + t.email];
    const { captain } = await loginsFor(t.email);
    if (!captain) fail(400, 'This page has timed out. Please enter your email again.', { restart: true });
    const upd = await ownUpdate(env, captain, now.date);
    if (!upd) return loggedIn(captain, body, keys, t.hash);
    const old = upd.player;
    if (/alumni/i.test(t.email)) fail(400, ALUMNI_MSG);
    const f = await playerFields(env, { ...body, email: t.email });
    if (f.designation === 'ra' && old.id_type === 'gymkhana') f.id_number = old.id_number || '';
    const mem = f.designation === 'ra' ? membershipInput(body, !(old.designation === 'ra' && (memberOk(old, now.date) || old.member_pending_at))) : null;
    const dupMsg = await duplicatePlayer(env, f, old.id);
    if (dupMsg) fail(409, `${dupMsg} If that is you, please ask an admin to correct the player record.`);
    const until = NEEDS_CODE.has(f.designation) ? await verifiedUntil(env) : null;
    try {
      await env.DB.batch([
        env.DB.prepare(`UPDATE players SET name = ?, department = ?, phone = ?, designation = ?, id_type = ?, id_number = ?, updated_at = ?, verified_until = ?, verify_asked_at = NULL WHERE id = ?`)
          .bind(f.name, f.department, f.phone, f.designation, f.id_type, f.id_number, Date.now(), until, old.id),
        env.DB.prepare('UPDATE users SET name = ?, phone = ? WHERE id = ?').bind(f.name, f.phone, captain.id),
      ]);
    } catch (e) { if (/UNIQUE/i.test(String(e))) fail(409, 'Another player already has this mobile number or SR No.'); throw e; }
    if (mem) await saveMembership(env, old.id, mem, captain);
    const changes = playerChanges(old, f).concat(mem ? memberChange(old, mem) : []);
    await playerHistory(env, captain, old.id, 'Profile confirmed by the player (when logging in)', changes).run();
    await act(env, captain, 'Updated own profile when logging in', `${f.name}${changes.length ? ` · changed: ${changes.map((c) => c.field).join(', ')}` : ''}${mem ? ' · membership waiting for approval' : ''}`);
    return loggedIn({ ...captain, name: f.name, phone: f.phone }, body, keys, t.hash);
  }
  // Signing up as a captain: player details (filled in from the player record if there is one) and the team name.
  // Registers the person as a player (or updates their record) and as the team's captain, and logs them in.
  if (path === '/api/auth/signup' && method === 'POST') {
    const body = await readBody(request, 6000000);
    const t = await ticketFrom(body);
    const keys = ['u:' + t.email];
    const { captain, former, pending } = await loginsFor(t.email);
    if (captain) return loggedIn(captain, body, keys, t.hash);
    if (pending) return json(pendingInfo(pending));
    if (/alumni/i.test(t.email)) fail(400, ALUMNI_MSG);
    if (!isIiscEmail(t.email)) fail(400, 'Captains sign up with an IISc email (ending in iisc.ac.in).');
    const team = text(body.team, 60, 'your team name');
    const taken = await env.DB.prepare(`SELECT name, team FROM users WHERE role = 'captain' AND (former_at IS NULL OR pending_at IS NOT NULL) AND lower(team) = lower(?)`).bind(team).first();
    if (taken) fail(409, `${taken.team} already has a captain${taken.name ? ` (${taken.name})` : ''}. Please use another team name, or ask an admin if this needs to change.`);
    const f = await playerFields(env, { ...body, email: t.email });
    const old = await env.DB.prepare('SELECT * FROM players WHERE lower(email) = ?').bind(t.email).first();
    if (f.designation === 'ra' && old && old.id_type === 'gymkhana') f.id_number = old.id_number || '';
    // RA / Postdoc etc.: the Gymkhana membership PDF and end date, unless a current one is already saved.
    const mem = f.designation === 'ra' ? membershipInput(body, !(old && old.designation === 'ra' && memberOk(old, now.date))) : null;
    const dupMsg = await duplicatePlayer(env, f, old ? old.id : 0);
    if (dupMsg) fail(409, `${dupMsg} If that is you, please ask an admin to correct the player record.`);
    const uname = former ? former.username : 'captain:' + t.email, at = Date.now();
    // The code the captain logged in with confirms their own player details (for about 6 months), and their player
    // record is saved now. The captain login waits for an admin's approval (pending_at). A former captain signing up
    // again gets their old login back once approved, with the new team name; a former player is brought back now.
    const until = await verifiedUntil(env);
    const addUser = former
      ? env.DB.prepare(`UPDATE users SET team = ?, name = ?, phone = ?, pending_at = ?, player_id = (SELECT id FROM players WHERE lower(email) = ?) WHERE id = ?`)
        .bind(team, f.name, f.phone, at, t.email, former.id)
      : env.DB.prepare(`INSERT INTO users (username, role, team, name, email, phone, pass_salt, pass_hash, created_at, player_id, pending_at)
        VALUES (?, 'captain', ?, ?, ?, ?, '', '', ?, (SELECT id FROM players WHERE lower(email) = ?), ?)`).bind(uname, team, f.name, t.email, f.phone, at, t.email, at);
    try {
      await env.DB.batch(old ? [
        env.DB.prepare(`UPDATE players SET name = ?, department = ?, phone = ?, designation = ?, id_type = ?, id_number = ?, updated_at = ?,
            verified_until = ?, verify_asked_at = NULL, active_since = CASE WHEN former_at IS NULL THEN active_since ELSE ? END, former_at = NULL WHERE id = ?`)
          .bind(f.name, f.department, f.phone, f.designation, f.id_type, f.id_number, at, NEEDS_CODE.has(f.designation) ? until : null, at, old.id),
        addUser,
      ] : [
        env.DB.prepare(`INSERT INTO players (name, department, email, phone, designation, id_type, id_number, created_at, verified_until) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .bind(f.name, f.department, f.email, f.phone, f.designation, f.id_type, f.id_number, at, NEEDS_CODE.has(f.designation) ? until : null),
        addUser,
        env.DB.prepare('UPDATE players SET created_by = (SELECT id FROM users WHERE username = ?) WHERE lower(email) = ?').bind(uname, t.email),
      ]);
    } catch (e) {
      if (/UNIQUE/i.test(String(e))) fail(409, 'Someone with this email, mobile number or SR No. is already registered. Please ask an admin.');
      throw e;
    }
    const user = await env.DB.prepare('SELECT * FROM users WHERE username = ?').bind(uname).first();
    if (mem) await saveMembership(env, user.player_id, mem, user);
    const pc = (old ? playerChanges(old, f) : []).concat(old && mem ? memberChange(old, mem) : []);
    await env.DB.batch([
      old ? (pc.length ? playerHistory(env, user, old.id, 'Edited by the player at captain sign-up', pc) : null) : playerHistory(env, user, user.player_id, 'Added (captain sign-up)'),
      env.DB.prepare('INSERT INTO user_history (user_id, at, by_id, who, role, action, changes) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(user.id, at, user.id, whoName(user), 'captain', former ? 'Signed up again as captain (was a former captain)' : 'Signed up as captain', JSON.stringify([
          { field: 'Team', from: '', to: team }, { field: 'Name', from: '', to: f.name }, { field: 'Email', from: '', to: t.email }, { field: 'Mobile', from: '', to: f.phone }])),
    ].filter(Boolean));
    await act(env, user, former ? 'Signed up again as captain' : 'Signed up as captain', `${team} · ${f.name}${former ? ` (former captain of ${former.team})` : ''}${old ? ' (already a registered player)' : ' (also registered as a player)'} · waiting for approval`);
    await env.DB.prepare('DELETE FROM email_tickets WHERE token_hash = ? OR expires_at < ?').bind(t.hash, Date.now()).run();
    await signupApprovalEmail(env, user, f, former);
    return json(pendingInfo(user));
  }
  // The main admin's password (only the main admin login has one).
  if (path === '/api/login' && method === 'POST') {
    if (!ready) fail(503, 'Setup is not finished: add the INITIAL_PASSWORD secret in Cloudflare, then try again.');
    const body = await readBody(request);
    const name = typeof body.username === 'string' ? body.username.trim() : typeof body.email === 'string' ? body.email.trim() : '';
    const pw = typeof body.password === 'string' ? body.password : '';
    if (!name || !pw) fail(400, 'Please enter your password.');
    const keys = await loginKeys(name);
    const ceo = await mainAdmin();
    const match = ceo && (name.toLowerCase() === ceo.username.toLowerCase() || (ceo.email && name.toLowerCase() === ceo.email.toLowerCase()));
    const check = await hashPassword(pw, match ? ceo.pass_salt : undefined);
    if (!match || !sameString(check.hash, ceo.pass_hash)) { await noteFail(keys); fail(401, 'Wrong password.'); }
    return loggedIn(ceo, body, keys);
  }
  if (path === '/api/logout' && method === 'POST') {
    const token = getCookie(request, COOKIE);
    if (token) await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256(token)).run();
    return json({ ok: true }, 200, { 'set-cookie': cookieHeader('', 0) });
  }
  if (path === '/api/me' && method === 'GET') {
    if (!me) return json({ user: null });
    const ban = me.role === 'captain' ? await teamBan(env, me.id, now.date) : null;
    const player = me.role === 'captain' && me.player_id
      ? await env.DB.prepare('SELECT id, name, department, email, phone, designation, id_type, id_number, member_until, member_doc FROM players WHERE id = ?').bind(me.player_id).first() : null;
    if (player) player.member_doc = !!player.member_doc;
    const upd = await ownUpdate(env, me, now.date);
    return json({ user: publicUser(me), confirmed: !!me.confirmed, ban, player, profile_update: upd ? { verify: upd.verify, member: upd.member } : null });
  }
  // Your details. The email is how you log in, so it stays as it is. Admins and the main admin: name and mobile.
  // Captains: their player details too (name, department, designation, number, mobile).
  if (path === '/api/me/profile' && method === 'POST') {
    if (!me) fail(401, 'Please log in.');
    const body = await readBody(request, 6000000);
    let name, phone, player = null, pc = [];
    if (me.role === 'captain' && me.player_id) {
      player = await env.DB.prepare('SELECT * FROM players WHERE id = ?').bind(me.player_id).first();
    }
    if (player) {
      const f = await playerFields(env, { ...body, email: player.email });
      if (f.designation === 'ra' && player.id_type === 'gymkhana') f.id_number = player.id_number || '';
      player.mem = f.designation === 'ra' ? membershipInput(body, !(player.designation === 'ra' && memberOk(player, now.date))) : null;
      const dupMsg = await duplicatePlayer(env, f, player.id);
      if (dupMsg) fail(409, `${dupMsg} If that is you, please ask an admin to correct the player record.`);
      pc = playerChanges(player, f);
      name = f.name; phone = f.phone; player.next = f;
    } else {
      name = text(body.name, 60, 'your name');
      if (name.length < 2) fail(400, 'Please enter your full name.');
      phone = mobile(body.phone);
    }
    const changes = [];
    for (const [label, from, to] of [['Name', me.name || '', name], ['Mobile', me.phone || '', phone]]) if (from !== to) changes.push({ field: label, from, to });
    const stmts = [
      env.DB.prepare('UPDATE users SET name = ?, phone = ? WHERE id = ?').bind(name, phone, me.id),
      env.DB.prepare('UPDATE sessions SET confirmed = 1 WHERE token_hash = ?').bind(me.tokenHash),
    ];
    if (player && pc.length) {
      const f = player.next;
      stmts.push(env.DB.prepare('UPDATE players SET name = ?, department = ?, phone = ?, designation = ?, id_type = ?, id_number = ?, updated_at = ? WHERE id = ?')
        .bind(f.name, f.department, f.phone, f.designation, f.id_type, f.id_number, Date.now(), player.id));
      stmts.push(playerHistory(env, { ...me, name }, player.id, 'Edited by the player (as captain)', pc));
    }
    // Confirming here counts as logging in: past 3 places on phones and tablets (or 1 computer), the least used goes.
    if (!me.confirmed) {
      const dev = (await env.DB.prepare('SELECT device FROM sessions WHERE token_hash = ?').bind(me.tokenHash).first())?.device || 'computer';
      stmts.push(
        trimSessions(env, me.id, me.tokenHash, dev),
        env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ? AND confirmed = 0 AND COALESCE(created_at, 0) < ?').bind(me.id, me.tokenHash, Date.now() - 15 * 60000),
      );
    }
    if (changes.length) stmts.push(env.DB.prepare('INSERT INTO user_history (user_id, at, by_id, who, role, action, changes) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(me.id, Date.now(), me.id, whoName({ ...me, name }), me.role, me.name ? 'Changed details' : 'Added details', JSON.stringify(changes)));
    try { await env.DB.batch(stmts); }
    catch (e) { if (/UNIQUE/i.test(String(e))) fail(409, 'Another player already has this mobile number or SR No.'); throw e; }
    let memberPending = false;
    if (player && player.mem) {
      memberPending = (await saveMembership(env, player.id, player.mem, me)).pending;
      await playerHistory(env, { ...me, name }, player.id, memberPending ? 'Membership uploaded (waiting for approval)' : 'Membership updated', memberChange(player, player.mem)).run();
    }
    const all = [...changes, ...pc.filter((c) => c.field !== 'Name' && c.field !== 'Mobile')];
    if (all.length) await act(env, { ...me, name }, me.name ? 'Updated own details' : 'Added own details', all.map((c) => `${c.field}: ${c.from || '(none)'} → ${c.to}`).join(' · '));
    return json({ ok: true, user: publicUser({ ...me, name, phone }), member_pending: memberPending });
  }

  if (path === '/api/me/password' && method === 'POST') {
    needUser();
    if (me.role !== 'ceo') fail(403, 'Logins use email codes, not passwords.');
    const body = await readBody(request);
    const row = await env.DB.prepare('SELECT pass_salt, pass_hash FROM users WHERE id = ?').bind(me.id).first();
    const check = await hashPassword(typeof body.current === 'string' ? body.current : '', row.pass_salt);
    if (!sameString(check.hash, row.pass_hash)) fail(400, 'Your current password is wrong.');
    const { salt, hash } = await hashPassword(password(body.next));
    await env.DB.batch([
      env.DB.prepare('UPDATE users SET pass_salt = ?, pass_hash = ? WHERE id = ?').bind(salt, hash, me.id),
      env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').bind(me.id, me.tokenHash),
    ]);
    await act(env, me, 'Changed own password');
    return json({ ok: true });
  }

  // --- booking cycle and rules ---
  if (path === '/api/settings' && method === 'GET') { needUser(); return json(await getSettings(env)); }
  if (path === '/api/settings' && method === 'PUT') {
    needStaff();
    const body = await readBody(request);
    const cur = await getSettings(env);
    const put = (name, val) => env.DB.prepare('INSERT OR REPLACE INTO settings (name, val) VALUES (?, ?)').bind(name, val);
    const stmts = [], notes = [];
    let action = 'Changed booking rules';
    if (body.mode === 'now' || body.mode === 'later') {
      if (!isDate(body.cycle_start)) fail(400, 'Please pick the date the cycle starts.');
      if (!isDate(body.until)) fail(400, 'Please pick the date the cycle ends.');
      if (body.until < body.cycle_start) fail(400, 'The cycle must end on or after the day it starts.');
      if (body.until < now.date) fail(400, 'The cycle end date cannot be in the past.');
      let openAt = Date.now();
      if (body.mode === 'later') {
        if (typeof body.open_at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(body.open_at)) fail(400, 'Please pick the date and time booking opens.');
        openAt = Date.parse(body.open_at + ':00Z') - IST_OFFSET_MS;
        if (!(openAt > Date.now())) fail(400, 'The opening time must be in the future.');
      }
      stmts.push(put('open_at', String(openAt)), put('cycle_start', body.cycle_start), put('until', body.until), put('ext_from', ''), put('ext_open_at', ''));
      action = body.mode === 'now' ? 'Started booking now' : 'Scheduled booking';
      notes.push(`cycle ${nice(body.cycle_start)} to ${nice(body.until)}`);
      if (body.mode === 'later') notes.push(`opens ${new Date(openAt + IST_OFFSET_MS).toISOString().slice(0, 16).replace('T', ' ')}`);
    } else if (body.mode === 'extend') {
      // Add match dates after the cycle's end. The days already in the cycle stay as they are; captains can book the
      // extra days from open_at. Limits keep counting across the whole cycle.
      if (!cur.until) fail(400, 'There is no booking cycle to extend. Start or schedule booking first.');
      if (cur.state === 'scheduled') fail(400, 'Booking has not opened yet. Change the cycle end date instead: the extra days open together with the rest.');
      if (cur.state === 'closed') fail(400, 'Booking is stopped. Start or schedule booking first.');
      const from = cur.ext_from || addDays(cur.until, 1); // a pending extension keeps its first extra day
      if (!isDate(body.until)) fail(400, 'Please pick the new last match date.');
      if (body.until < from) fail(400, `The new last match date must be on or after ${nice(from)}.`);
      if (body.until < now.date) fail(400, 'The new last match date cannot be in the past.');
      if (typeof body.open_at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(body.open_at)) fail(400, 'Please pick when booking opens for the extra days.');
      const extAt = Date.parse(body.open_at + ':00Z') - IST_OFFSET_MS;
      if (!(extAt > Date.now())) fail(400, 'The opening time must be in the future.');
      stmts.push(put('until', body.until), put('ext_from', from), put('ext_open_at', String(extAt)));
      action = cur.ext_from ? 'Changed the cycle extension' : 'Extended the cycle';
      notes.push(`extra days ${nice(from)} to ${nice(body.until)}`, `open ${momentText(extAt)}`);
    } else if (body.mode === 'closed') {
      stmts.push(put('open_at', ''));
      action = 'Stopped booking';
    } else if (body.mode === 'keep') {
      const cs = body.cycle_start !== undefined ? optDate(body.cycle_start, 'cycle start date') : cur.cycle_start;
      const ce = body.until !== undefined ? optDate(body.until, 'cycle end date') : cur.until;
      if (cs && ce && ce < cs) fail(400, 'The cycle must end on or after the day it starts.');
      if (body.cycle_start !== undefined && cs !== cur.cycle_start) { stmts.push(put('cycle_start', cs || '')); notes.push(`cycle start ${cs ? nice(cs) : 'none'}`); }
      if (body.until !== undefined && ce !== cur.until) { stmts.push(put('until', ce || '')); notes.push(`cycle end ${ce ? nice(ce) : 'none'}`); }
      // Moving the end before a waiting extension's first day removes the extension.
      if (cur.ext_from && body.until !== undefined && (!ce || ce < cur.ext_from)) { stmts.push(put('ext_from', ''), put('ext_open_at', '')); notes.push('extension removed'); }
    } else fail(400, 'Please choose what to do with booking.');
    for (const [key, label] of [['cancel_hours', 'cancellation cut-off'], ['squad_hours', 'squad changes after the match']]) {
      if (body[key] === undefined) continue;
      const h = Number(body[key]);
      if (!Number.isInteger(h) || h < 0 || h > 336) fail(400, `The ${label} must be a whole number of hours from 0 to 336.`);
      if (h !== cur[key]) { stmts.push(put(key, String(h))); notes.push(`${label} ${h} h`); }
    }
    if (body.per_team !== undefined) {
      const perTeam = Number(body.per_team);
      if (!Number.isInteger(perTeam) || perTeam < 1 || perTeam > 50) fail(400, 'Slots per team must be a whole number from 1 to 50.');
      if (perTeam !== cur.per_team) { stmts.push(put('per_team', String(perTeam))); notes.push(`slots per team ${perTeam}`); }
    }
    if (body.player_limit !== undefined) {
      const raw = body.player_limit;
      if (raw === null || raw === '') { if (cur.player_limit_set) { stmts.push(put('player_limit', '')); notes.push('player limit same as slots per team'); } }
      else {
        const pl = Number(raw);
        if (!Number.isInteger(pl) || pl < 1 || pl > 50) fail(400, 'The player limit must be a whole number from 1 to 50.');
        if (pl !== cur.player_limit_set) { stmts.push(put('player_limit', String(pl))); notes.push(`matches per player ${pl}`); }
      }
    }
    // A limit change at a set time: { at: 'YYYY-MM-DDTHH:MM' (India time), per_team, player_limit (empty = leave as it is) },
    // or null to cancel the one waiting.
    if (body.limit_change === null) {
      if (cur.lim_at) { stmts.push(env.DB.prepare(`DELETE FROM settings WHERE name IN ('lim_at', 'lim_per_team', 'lim_player')`)); notes.push('scheduled limit change cancelled'); }
    } else if (body.limit_change !== undefined) {
      const lc = body.limit_change || {};
      if (typeof lc.at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(lc.at)) fail(400, 'Please pick when the limit changes.');
      const at = Date.parse(lc.at + ':00Z') - IST_OFFSET_MS;
      if (!(at > Date.now())) fail(400, 'The time of the change must be in the future.');
      const perTeam = Number(lc.per_team);
      if (!Number.isInteger(perTeam) || perTeam < 1 || perTeam > 50) fail(400, 'Slots per team must be a whole number from 1 to 50.');
      let pl = null;
      if (lc.player_limit !== undefined && lc.player_limit !== null && lc.player_limit !== '') {
        pl = Number(lc.player_limit);
        if (!Number.isInteger(pl) || pl < 1 || pl > 50) fail(400, 'The player limit must be a whole number from 1 to 50.');
      }
      if (perTeam === cur.per_team && (pl === null || pl === cur.player_limit)) fail(400, 'The limits are already set to these numbers.');
      stmts.push(put('lim_at', String(at)), put('lim_per_team', String(perTeam)), put('lim_player', pl === null ? '' : String(pl)));
      if (action === 'Changed booking rules' && !notes.length) action = 'Scheduled a limit change';
      notes.push(`from ${momentText(at)}: slots per team ${perTeam}${pl === null ? '' : `, matches per player ${pl}`}`);
    }
    if (stmts.length) { await env.DB.batch(stmts); await act(env, me, action, notes.join(', ')); }
    return json(await getSettings(env));
  }

  // --- weekly slots (changes only affect today and later; past dates keep their slots) ---
  const yesterday = addDays(now.date, -1);
  const activeNow = (s) => !s.valid_to || s.valid_to >= now.date;
  const slotName = (s) => `${s.single ? nice(s.valid_from) : ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][s.weekday]} ${t12(s.start_time)}–${t12(s.end_time)}${s.label ? ` (${s.label})` : ''}`;
  const DAY = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  // Another slot that overlaps these times. Weekly slots are checked against every coming week; a one-date slot only against that date.
  const slotClash = async ({ weekday, date = null, start, end, except = 0 }) => {
    const sameTime = 'start_time < ? AND end_time > ? AND id != ?';
    if (date) {
      const c = await env.DB.prepare(`SELECT single, valid_from FROM slots WHERE weekday = ? AND ${sameTime}
          AND ((single = 0 AND (valid_from IS NULL OR valid_from <= ?) AND (valid_to IS NULL OR valid_to >= ?)) OR (single = 1 AND valid_from = ?)) LIMIT 1`)
        .bind(weekday, end, start, except, date, date, date).first();
      return c && (c.single ? `This overlaps another slot on ${nice(date)}.` : `This overlaps the weekly ${DAY[weekday]} slot at that time.`);
    }
    const c = await env.DB.prepare(`SELECT single, valid_from FROM slots WHERE weekday = ? AND ${sameTime}
        AND ((single = 0 AND (valid_to IS NULL OR valid_to >= ?)) OR (single = 1 AND valid_from >= ?)) LIMIT 1`)
      .bind(weekday, end, start, except, now.date, now.date).first();
    return c && (c.single ? `This overlaps the one-date slot on ${nice(c.valid_from)}.` : `This overlaps a slot that already exists on ${DAY[weekday]}.`);
  };
  if (path === '/api/slots' && method === 'GET') {
    needStaff();
    const [{ results }, { results: dated }] = await env.DB.batch([
      env.DB.prepare(`SELECT id, weekday, start_time AS start, end_time AS end, label FROM slots
        WHERE single = 0 AND (valid_to IS NULL OR valid_to >= ?) ORDER BY weekday, start_time`).bind(now.date),
      env.DB.prepare(`SELECT s.id, s.weekday, s.valid_from AS date, s.start_time AS start, s.end_time AS end, s.label,
          (SELECT COUNT(*) FROM bookings b WHERE b.date = s.valid_from AND b.start_time = s.start_time) AS booked
        FROM slots s WHERE s.single = 1 AND s.valid_from >= ? ORDER BY s.valid_from, s.start_time`).bind(now.date),
    ]);
    return json({ slots: results, dated });
  }
  if (path === '/api/slots' && method === 'POST') {
    needStaff();
    const body = await readBody(request);
    const { start, end, label } = slotTimes(body);
    if (body.date !== undefined) { // a slot for one date only
      if (!isDate(body.date)) fail(400, 'Please pick the date.');
      if (body.date < now.date || (body.date === now.date && start <= now.hm)) fail(400, 'Please pick a date and time that has not passed.');
      const wd = weekdayOf(body.date);
      const clash = await slotClash({ weekday: wd, date: body.date, start, end });
      if (clash) fail(409, clash);
      await env.DB.prepare('INSERT INTO slots (weekday, start_time, end_time, label, valid_from, valid_to, single) VALUES (?, ?, ?, ?, ?, ?, 1)').bind(wd, start, end, label, body.date, body.date).run();
      await act(env, me, 'Added one-date slot', `${nice(body.date)} ${t12(start)}–${t12(end)}${label ? ` (${label})` : ''}`);
      return json({ ok: true });
    }
    const days = Array.isArray(body.weekdays) ? [...new Set(body.weekdays.map(Number))].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6) : [];
    if (!days.length) fail(400, 'Please choose at least one day of the week.');
    for (const d of days) { const clash = await slotClash({ weekday: d, start, end }); if (clash) fail(409, clash); }
    await env.DB.batch(days.map((d) => env.DB.prepare('INSERT INTO slots (weekday, start_time, end_time, label, valid_from) VALUES (?, ?, ?, ?, ?)').bind(d, start, end, label, now.date)));
    await act(env, me, 'Added slot', `${days.map((d) => ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d]).join(', ')} ${t12(start)}–${t12(end)}${label ? ` (${label})` : ''}`);
    return json({ ok: true });
  }
  if (path === '/api/slots/copy' && method === 'POST') {
    needStaff();
    const body = await readBody(request);
    const from = Number(body.from);
    const to = Array.isArray(body.to) ? [...new Set(body.to.map(Number))].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6 && d !== from) : [];
    if (!(from >= 0 && from <= 6) || !to.length) fail(400, 'Please choose the days to copy to.');
    const ph = to.map(() => '?').join(',');
    const { results } = await env.DB.prepare('SELECT start_time, end_time, label FROM slots WHERE single = 0 AND weekday = ? AND (valid_to IS NULL OR valid_to >= ?)').bind(from, now.date).all();
    for (const d of to) for (const x of results) {
      const c = await env.DB.prepare('SELECT valid_from FROM slots WHERE single = 1 AND weekday = ? AND valid_from >= ? AND start_time < ? AND end_time > ? LIMIT 1').bind(d, now.date, x.end_time, x.start_time).first();
      if (c) fail(409, `A copied slot would overlap the one-date slot on ${nice(c.valid_from)}.`);
    }
    await env.DB.batch([
      env.DB.prepare(`UPDATE slots SET valid_to = ? WHERE single = 0 AND weekday IN (${ph}) AND (valid_to IS NULL OR valid_to >= ?) AND (valid_from IS NULL OR valid_from < ?)`).bind(yesterday, ...to, now.date, now.date),
      env.DB.prepare(`DELETE FROM slots WHERE single = 0 AND weekday IN (${ph}) AND valid_from >= ?`).bind(...to, now.date),
      ...to.flatMap((d) => results.map((x) => env.DB.prepare('INSERT INTO slots (weekday, start_time, end_time, label, valid_from) VALUES (?, ?, ?, ?, ?)').bind(d, x.start_time, x.end_time, x.label, now.date))),
    ]);
    await act(env, me, 'Copied slots', `${DAY[from]} to ${to.map((d) => DAY[d]).join(', ')}`);
    return json({ ok: true });
  }
  if ((m = path.match(/^\/api\/slots\/(\d+)$/))) {
    needStaff();
    const id = Number(m[1]);
    const slot = await env.DB.prepare('SELECT * FROM slots WHERE id = ?').bind(id).first();
    if (!slot || !activeNow(slot)) fail(404, 'That slot no longer exists.');
    const started = !slot.single && (!slot.valid_from || slot.valid_from < now.date); // it already applied to past dates
    if (method === 'PUT') {
      const body = await readBody(request);
      const { start, end, label } = slotTimes(body);
      // A weekly slot's change can also go to the slot at the same time on other days (weekdays: the other days).
      const targets = [slot];
      if (!slot.single && Array.isArray(body.weekdays)) {
        const days = [...new Set(body.weekdays.map(Number))].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6 && d !== slot.weekday);
        if (days.length) {
          const { results } = await env.DB.prepare(`SELECT * FROM slots WHERE single = 0 AND weekday IN (${days.map(() => '?').join(',')})
              AND start_time = ? AND end_time = ? AND (valid_to IS NULL OR valid_to >= ?)`).bind(...days, slot.start_time, slot.end_time, now.date).all();
          const missing = days.filter((d) => !results.some((r) => r.weekday === d));
          if (missing.length) fail(409, `There is no ${t12(slot.start_time)}–${t12(slot.end_time)} slot on ${missing.map((d) => DAY[d]).join(', ')}.`);
          targets.push(...results);
        }
      }
      for (const t of targets) {
        const clash = await slotClash({ weekday: t.weekday, date: t.single ? t.valid_from : null, start, end, except: t.id });
        if (clash) fail(409, clash);
      }
      // ...and added, with the new times and name, on weekdays that do not have it yet (add_weekdays).
      const addDays = !slot.single && Array.isArray(body.add_weekdays)
        ? [...new Set(body.add_weekdays.map(Number))].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6 && !targets.some((t) => t.weekday === d)) : [];
      for (const d of addDays) {
        const clash = await slotClash({ weekday: d, start, end });
        if (clash) fail(409, clash);
      }
      await env.DB.batch(targets.flatMap((t) => (!t.single && (!t.valid_from || t.valid_from < now.date)) // it already applied to past dates
        ? [env.DB.prepare('UPDATE slots SET valid_to = ? WHERE id = ?').bind(yesterday, t.id),
          env.DB.prepare('INSERT INTO slots (weekday, start_time, end_time, label, valid_from) VALUES (?, ?, ?, ?, ?)').bind(t.weekday, start, end, label, now.date)]
        : [env.DB.prepare('UPDATE slots SET start_time = ?, end_time = ?, label = ? WHERE id = ?').bind(start, end, label, t.id)])
        .concat(addDays.map((d) => env.DB.prepare('INSERT INTO slots (weekday, start_time, end_time, label, valid_from) VALUES (?, ?, ?, ?, ?)').bind(d, start, end, label, now.date))));
      const what = targets.length > 1
        ? `${[...targets].sort((x, y) => ((x.weekday + 6) % 7) - ((y.weekday + 6) % 7)).map((t) => ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][t.weekday]).join(', ')} ${t12(slot.start_time)}–${t12(slot.end_time)}${slot.label ? ` (${slot.label})` : ''}`
        : slotName(slot);
      const dn = (d) => ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d];
      await act(env, me, 'Changed slot', `${what} → ${t12(start)}–${t12(end)}${label ? ` (${label})` : ''}${slot.single ? '' : `, from ${nice(now.date)}`}`
        + (addDays.length ? `; also added on ${[...addDays].sort((x, y) => ((x + 6) % 7) - ((y + 6) % 7)).map(dn).join(', ')}` : ''));
      return json({ ok: true, changed: targets.length, added: addDays.length });
    }
    if (method === 'DELETE') {
      if (started) await env.DB.prepare('UPDATE slots SET valid_to = ? WHERE id = ?').bind(yesterday, id).run();
      else await env.DB.prepare('DELETE FROM slots WHERE id = ?').bind(id).run();
      await act(env, me, 'Removed slot', `${slotName(slot)}${slot.single ? '' : `, from ${nice(now.date)}`}`);
      return json({ ok: true });
    }
  }

  // --- bookings ---
  if (path === '/api/bookings' && method === 'GET') {
    needUser();
    const from = isDate(url.searchParams.get('from')) ? url.searchParams.get('from') : now.date;
    const to = isDate(url.searchParams.get('to')) ? url.searchParams.get('to') : addDays(from, 30);
    const q = isStaff(me)
      ? env.DB.prepare(`SELECT b.id, b.date, b.start_time AS start, b.end_time AS end, b.label, b.team, b.captain_id, b.seat, b.created_at,
            COALESCE(NULLIF(u.name, ''), u.email) AS captain, ${SQUAD_SIZE} AS squad
          FROM bookings b LEFT JOIN users u ON u.id = b.captain_id
          WHERE b.date BETWEEN ? AND ? ORDER BY b.date, b.start_time`).bind(from, to)
      : env.DB.prepare(`SELECT b.id, b.date, b.start_time AS start, b.end_time AS end, b.label, b.team, b.seat, b.created_at, ${SQUAD_SIZE} AS squad,
            (SELECT o.team FROM bookings o WHERE o.date = b.date AND o.start_time = b.start_time AND o.id != b.id) AS opponent
          FROM bookings b WHERE b.captain_id = ? AND b.date BETWEEN ? AND ? ORDER BY b.date, b.start_time`).bind(me.id, from, to);
    const settings = await getSettings(env);
    const list = (await q.all()).results;
    for (const b of list) {
      const raw = { date: b.date, start_time: b.start, end_time: b.end };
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
    if (!slot || slot.weekday !== weekdayOf(body.date) || !slotActiveOn(slot, body.date)) fail(400, 'That slot is not available on this date.');
    if (body.date < now.date || (body.date === now.date && slot.start_time <= now.hm)) fail(400, 'This slot has already started.');
    if (await ownUpdate(env, me, now.date)) fail(403, 'Your player profile needs updating. Please log in again to update it, then book.', { profile_update: true });
    let team, captainId, perTeam = null, range = cycleRange({});
    if (isStaff(me)) {
      if (body.captain_id) {
        const cap = await env.DB.prepare(`SELECT id, team FROM users WHERE id = ? AND role = 'captain' AND former_at IS NULL AND pending_at IS NULL`).bind(Number(body.captain_id)).first() || fail(400, 'That captain is no longer active.');
        team = cap.team || 'Team'; captainId = cap.id;
      } else { team = text(body.team, 60, 'a team name'); captainId = null; }
    } else {
      const ban = await teamBan(env, me.id, now.date);
      if (ban) fail(403, `Your team is ${banText(ban)}`);
      const s = await getSettings(env);
      if (s.state === 'scheduled') fail(403, 'Booking has not opened yet.');
      if (s.state !== 'open') fail(403, 'Booking is closed right now.');
      if (!inCycle(body.date, s)) fail(403, 'This date is outside the current booking cycle.');
      if (extWaiting(body.date, s)) fail(403, `Booking for ${nice(s.ext_from)} onwards opens on ${momentText(s.ext_open_at)}.`);
      team = me.team || 'Team'; captainId = me.id; perTeam = s.per_team; range = cycleRange(s);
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
          AND (?10 IS NULL OR (SELECT COUNT(*) FROM bookings WHERE captain_id = ?6 AND date BETWEEN ?11 AND ?12) < ?10)`)
        .bind(d, st, slot.end_time, slot.label, team, captainId, me.id, Date.now(), TEAMS_PER_SLOT, perTeam, range.from, range.to).run();
    } catch (e) {
      if (/UNIQUE/i.test(String(e))) fail(409, 'Sorry, this slot just filled up. Please pick another one.');
      throw e;
    }
    if (!result.meta.changes) {
      const [{ n: taken }, same] = await Promise.all([
        env.DB.prepare('SELECT COUNT(*) AS n FROM bookings WHERE date = ? AND start_time = ?').bind(d, st).first(),
        env.DB.prepare('SELECT 1 AS x FROM bookings WHERE date = ? AND start_time = ? AND ((? IS NOT NULL AND captain_id = ?) OR lower(team) = lower(?))').bind(d, st, captainId, captainId, team).first(),
      ]);
      if (same) fail(409, `${team} is already in this slot.`);
      if (taken >= TEAMS_PER_SLOT) fail(409, 'Sorry, this slot just filled up. Please pick another one.');
      fail(409, `Your team already has ${perTeam} ${perTeam === 1 ? 'booking' : 'bookings'} in this cycle, which is the limit.`);
    }
    const nb = { id: result.meta.last_row_id, date: d, start_time: st, end_time: slot.end_time, label: slot.label, team, captain_id: captainId };
    await bookingHistory(env, me, isStaff(me) ? 'Added by admin' : 'Booked', nb).run();
    await act(env, me, isStaff(me) ? 'Added team to slot' : 'Booked slot', `${team} · ${when(d, st)}`);
    await bookingAlerts(env, me, 'booked', nb);
    sendSoon(env, ctx);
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
    // Removing the booking also removes its squad, so those players' match counts go back down.
    // The booking history keeps a record, with the squad as it was.
    const { results: squadNow } = await env.DB.prepare('SELECT p.name FROM squad_players sp JOIN players p ON p.id = sp.player_id WHERE sp.booking_id = ? ORDER BY sp.pos').bind(b.id).all();
    await env.DB.batch([
      bookingHistory(env, me, isStaff(me) ? 'Removed by admin' : 'Cancelled', b, squadNow.map((p) => p.name)),
      env.DB.prepare('DELETE FROM squad_players WHERE booking_id = ?').bind(b.id),
      env.DB.prepare('DELETE FROM squads WHERE booking_id = ?').bind(b.id),
      env.DB.prepare('DELETE FROM bookings WHERE id = ?').bind(b.id),
    ]);
    await act(env, me, isStaff(me) ? 'Removed team from slot' : 'Cancelled booking', `${b.team} · ${when(b.date, b.start_time)}`);
    await bookingAlerts(env, me, 'cancelled', b);
    sendSoon(env, ctx);
    return json({ ok: true });
  }

  // --- departments (the list captains choose from) ---
  if (path === '/api/departments' && method === 'GET') {
    needUser();
    const { results } = await env.DB.prepare('SELECT id, name FROM departments ORDER BY name COLLATE NOCASE').all();
    return json({ departments: results });
  }
  if (path === '/api/departments' && method === 'POST') {
    needStaff();
    const body = await readBody(request);
    const raw = Array.isArray(body.names) ? body.names : String(body.names ?? '').split(/\r?\n/);
    const names = [...new Set(raw.map((x) => String(x).replace(/\s+/g, ' ').trim()).filter(Boolean))];
    if (!names.length) fail(400, 'Please enter at least one department.');
    if (names.some((n) => n.length > 80)) fail(400, 'Department names can be at most 80 characters.');
    if (names.length > 200) fail(400, 'Please add at most 200 departments at a time.');
    const res = await env.DB.batch(names.map((n) => env.DB.prepare('INSERT OR IGNORE INTO departments (name, created_at) VALUES (?, ?)').bind(n, Date.now())));
    const added = names.filter((_, i) => res[i].meta.changes);
    if (added.length) await act(env, me, 'Added departments', added.join(', '));
    return json({ ok: true, added: added.length });
  }
  if ((m = path.match(/^\/api\/departments\/(\d+)$/)) && method === 'DELETE') {
    needStaff();
    const d = await env.DB.prepare('SELECT name FROM departments WHERE id = ?').bind(Number(m[1])).first() || fail(404, 'That department no longer exists.');
    await env.DB.prepare('DELETE FROM departments WHERE id = ?').bind(Number(m[1])).run();
    await act(env, me, 'Removed department', d.name);
    return json({ ok: true });
  }

  // --- players ---
  // Former players (no match for 6 months): admins only, with their last match.
  if (path === '/api/players/former' && method === 'GET') {
    needStaff();
    const { results } = await env.DB.prepare(`SELECT p.id, p.name, p.department, p.designation, p.email, p.phone, p.id_type, p.id_number, p.created_at, p.former_at,
        (SELECT MAX(b.date) FROM squad_players sp JOIN bookings b ON b.id = sp.booking_id WHERE sp.player_id = p.id) AS last_match,
        (SELECT COUNT(*) FROM squad_players sp WHERE sp.player_id = p.id) AS matches
      FROM players p WHERE p.former_at IS NOT NULL ORDER BY p.former_at DESC, p.name COLLATE NOCASE LIMIT 3000`).all();
    return json({ players: results });
  }
  if ((m = path.match(/^\/api\/players\/(\d+)\/restore$/)) && method === 'POST') {
    needStaff();
    const p = await env.DB.prepare('SELECT id, name, department, former_at FROM players WHERE id = ?').bind(Number(m[1])).first() || fail(404, 'That player no longer exists.');
    if (!p.former_at) return json({ ok: true });
    await env.DB.batch([
      env.DB.prepare('UPDATE players SET former_at = NULL, active_since = ? WHERE id = ?').bind(Date.now(), p.id),
      playerHistory(env, me, p.id, 'Brought back from former players'),
    ]);
    await act(env, me, 'Brought back player', `${p.name} · ${p.department}`);
    return json({ ok: true });
  }
  if (path === '/api/players' && method === 'GET') {
    needUser();
    const staff = isStaff(me);
    const q = (url.searchParams.get('q') || '').trim().slice(0, 60);
    const bookingId = Number(url.searchParams.get('booking')) || 0;
    const s = await getSettings(env);
    let booking = null, otherIds = new Set(), thisIds = new Set();
    if (bookingId) {
      booking = await env.DB.prepare('SELECT * FROM bookings WHERE id = ?').bind(bookingId).first();
      if (booking) {
        const { results } = await env.DB.prepare(`SELECT sp.booking_id, sp.player_id FROM squad_players sp JOIN bookings b ON b.id = sp.booking_id
          WHERE b.date = ? AND b.start_time = ?`).bind(booking.date, booking.start_time).all();
        for (const r of results) (r.booking_id === booking.id ? thisIds : otherIds).add(r.player_id);
      }
    }
    // Name search: every word typed must appear somewhere in the name ("gayari", "g", "vishal g" all find Vishal Gayari).
    // Best matches first: the name starts with the first word, then any part of the name starts with it, then the rest.
    const like = (t) => t.replace(/[\\%_]/g, (c) => '\\' + c);
    const terms = q.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 5);
    const where = 'WHERE p.former_at IS NULL' + terms.map(() => ` AND p.name LIKE ? ESCAPE '\\'`).join('');
    const args = terms.map((t) => `%${like(t)}%`);
    const order = terms.length
      ? `CASE WHEN p.name LIKE ? ESCAPE '\\' THEN 0 WHEN p.name LIKE ? ESCAPE '\\' THEN 1 ELSE 2 END, p.name COLLATE NOCASE`
      : 'p.name COLLATE NOCASE';
    if (terms.length) args.push(`${like(terms[0])}%`, `% ${like(terms[0])}%`);
    const [{ results }, counts, bans] = await Promise.all([
      env.DB.prepare(`SELECT p.*, CASE WHEN u.name IS NOT NULL AND u.name != '' THEN u.name ELSE u.email END AS added_by, u.role AS added_role,
          (SELECT COUNT(*) FROM player_history h WHERE h.player_id = p.id AND h.action = 'Edited') AS edits
        FROM players p LEFT JOIN users u ON u.id = p.created_by ${where}
        ORDER BY ${order} LIMIT ${terms.length ? 60 : 3000}`).bind(...args).all(),
      playedCounts(env, s, booking ? booking.id : 0),
      playerBans(env, booking ? booking.date : now.date),
    ]);
    const limitApplies = booking ? inCycle(booking.date, s) : true;
    const players = results.map((p) => {
      const out = { id: p.id, name: p.name, department: p.department, designation: p.designation || '', email: p.email, phone: p.phone, played: counts[p.id] || 0, ban: bans[p.id] || null };
      // Membership dates are for admins; captains only learn whether it needs updating.
      if (p.designation === 'ra') Object.assign(out, { member_ok: memberOk(p, booking ? booking.date : now.date), member_pending: !!p.member_pending_at, member_declined: p.member_declined || null,
        ...(staff ? { member_until: p.member_until || null, member_doc: !!p.member_doc, member_pending_until: p.member_pending_until || null } : {}) });
      // Whether the player must confirm their profile (a code to their email) before they can be added to a squad.
      // Like membership dates, when a confirmation runs out is for admins only.
      out.needs_verify = needsVerify(p, booking ? booking.date : now.date);
      if (staff) Object.assign(out, { id_type: p.id_type, id_number: p.id_number, added_by: p.added_by, added_role: p.added_role, created_at: p.created_at, edits: p.edits,
        verified_until: p.verified_until || null, verify_asked: !!p.verify_asked_at });
      if (booking) {
        let why = '';
        if (otherIds.has(p.id)) why = 'Playing for the other team in this match';
        else if (out.ban) why = `Banned${out.ban.until ? ` until ${nice(out.ban.until)}` : ''}: ${out.ban.reason}`;
        else if (limitApplies && out.played >= s.player_limit) why = `Already in ${out.played} ${out.played === 1 ? 'match' : 'matches'} this cycle (limit ${s.player_limit})`;
        else if (out.needs_verify) { why = 'Profile needs to be confirmed by the player'; out.fix = 'verify'; }
        else if (!memberOk(p, booking.date) && p.member_pending_at) why = 'Gymkhana membership waiting for an admin\'s approval';
        else if (!memberOk(p, booking.date)) { why = p.member_declined ? `Gymkhana membership needs updating: ${p.member_declined}` : p.member_doc ? `Gymkhana membership ended ${nice(p.member_until)}` : 'Gymkhana membership needs updating'; out.needs_member = true; out.fix = 'member'; }
        out.available = !why; out.why = why; out.in_squad = thisIds.has(p.id);
      }
      return out;
    });
    return json({ players, player_limit: s.player_limit, cycle: { from: s.cycle_start, to: s.until } });
  }
  // Registering a player. Students and RA / Postdoc etc. registered by a captain or an admin confirm it themselves:
  // the first call (no code) checks the details and emails the player a code listing them; the second call, with the
  // code the player shared, registers them. The main admin, and faculty and officers, need no code.
  // A former player registered again with the same email is brought back, with the new details.
  if (path === '/api/players' && method === 'POST') {
    needUser();
    const body = await readBody(request, 6000000);
    const f = await playerFields(env, body);
    const mem = f.designation === 'ra' ? membershipInput(body, true) : null;
    const back = await env.DB.prepare('SELECT * FROM players WHERE lower(email) = ? AND former_at IS NOT NULL').bind(f.email).first();
    const dupMsg = await duplicatePlayer(env, f, back ? back.id : 0);
    if (dupMsg) {
      const d = await env.DB.prepare(`SELECT former_at FROM players WHERE id != ? AND (email = ? OR phone = ? OR (? = 'sr' AND id_type = 'sr' AND id_number = ?)) LIMIT 1`)
        .bind(back ? back.id : 0, f.email, f.phone, f.id_type, f.id_number).first();
      fail(409, d && d.former_at ? `${dupMsg.replace(/\.$/, '')} (a former player, with no match in 6 months). To bring them back, register them with the same email as before, or ask an admin.`
        : `${dupMsg} Search for the player instead of registering them again.`);
    }
    const coded = NEEDS_CODE.has(f.designation) && me.role !== 'ceo';
    if (coded && !String(body.code ?? '').trim()) return json({ code_sent: true, ...(await sendPlayerCode(env, me, f, 0)) });
    if (coded) await checkPlayerCode(env, f, body.code, 0);
    const until = NEEDS_CODE.has(f.designation) ? await verifiedUntil(env) : null, at = Date.now();
    let id;
    try {
      if (back) {
        await env.DB.prepare(`UPDATE players SET name = ?, department = ?, phone = ?, designation = ?, id_type = ?, id_number = ?, updated_at = ?,
            verified_until = ?, verify_asked_at = NULL, former_at = NULL, active_since = ? WHERE id = ?`)
          .bind(f.name, f.department, f.phone, f.designation, f.id_type, f.designation === 'ra' && back.id_type === 'gymkhana' ? back.id_number || '' : f.id_number, at, until, at, back.id).run();
        id = back.id;
      } else {
        const r = await env.DB.prepare(`INSERT INTO players (name, department, email, phone, designation, id_type, id_number, created_by, created_at, verified_until) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .bind(f.name, f.department, f.email, f.phone, f.designation, f.id_type, f.id_number, me.id, at, until).run();
        id = r.meta.last_row_id;
      }
    } catch (e) {
      if (/UNIQUE/i.test(String(e))) {
        fail(409, `${(await duplicatePlayer(env, f, back ? back.id : 0)) || 'This player is already registered.'} Search for the player instead of registering them again.`);
      }
      throw e;
    }
    const memberPending = mem ? (await saveMembership(env, id, mem, me)).pending : false;
    const how = coded ? ' (confirmed by the player with the emailed code)' : '';
    await playerHistory(env, me, id, back ? `Brought back: registered again${how}` : `Added${how}`, back ? playerChanges(back, f).concat(mem ? memberChange(back, mem) : []) : []).run();
    await act(env, me, back ? 'Registered former player again' : 'Registered player', `${f.name} · ${DESIGNATIONS[f.designation]} · ${f.department}${mem ? ` · membership until ${nice(mem.until)}${memberPending ? ' (waiting for approval)' : ''}` : ''}${coded ? ' · confirmed by the player' : ''}`);
    return json({ ok: true, player: { id, name: f.name, department: f.department }, brought_back: !!back, member_pending: memberPending });
  }
  // Confirming a player's profile (when picked to, or when the last confirmation has run out): the captain or admin
  // checks the details (and may correct them), the player gets a code by email, and the code confirms it for about
  // 6 months. Captains are not shown SR numbers, so they type it. The main admin needs no code.
  if ((m = path.match(/^\/api\/players\/(\d+)\/verify$/)) && method === 'POST') {
    needUser();
    const p = await env.DB.prepare('SELECT * FROM players WHERE id = ? AND former_at IS NULL').bind(Number(m[1])).first() || fail(404, 'That player is no longer registered.');
    const body = await readBody(request, 6000000);
    const f = await playerFields(env, body);
    if (f.designation === 'ra' && p.id_type === 'gymkhana') f.id_number = p.id_number || '';
    const forDate = isDate(body.for_date) ? body.for_date : '';
    const mem = f.designation === 'ra' ? membershipInput(body, !(p.designation === 'ra' && memberOk(p, forDate || now.date)), forDate) : null;
    const dupMsg = await duplicatePlayer(env, f, p.id);
    if (dupMsg) fail(409, dupMsg);
    const coded = me.role !== 'ceo';
    if (coded && !String(body.code ?? '').trim()) return json({ code_sent: true, ...(await sendPlayerCode(env, me, f, p.id)) });
    if (coded) await checkPlayerCode(env, f, body.code, p.id);
    const until = NEEDS_CODE.has(f.designation) ? await verifiedUntil(env) : null;
    try {
      await env.DB.prepare(`UPDATE players SET name = ?, department = ?, email = ?, phone = ?, designation = ?, id_type = ?, id_number = ?, updated_at = ?,
          verified_until = ?, verify_asked_at = NULL WHERE id = ?`)
        .bind(f.name, f.department, f.email, f.phone, f.designation, f.id_type, f.id_number, Date.now(), until, p.id).run();
    } catch (e) { if (/UNIQUE/i.test(String(e))) fail(409, 'Another player already has this email, mobile number or SR No.'); throw e; }
    const memberPending = mem ? (await saveMembership(env, p.id, mem, me)).pending : false;
    const changes = playerChanges(p, f).concat(mem ? memberChange(p, mem) : []);
    await playerHistory(env, me, p.id, coded ? 'Profile confirmed by the player (emailed code)' : 'Profile confirmed by the main admin', changes).run();
    await act(env, me, 'Confirmed player profile', `${f.name} · ${f.department}${changes.length ? ` · changed: ${changes.map((c) => c.field).join(', ')}` : ''}`);
    return json({ ok: true, player: { id: p.id, name: f.name, department: f.department }, member_pending: memberPending });
  }
  // --- import many players at once from a sheet (CEO only). check: true only checks and changes nothing. ---
  if (path === '/api/players/import' && method === 'POST') {
    needUser();
    if (me.role !== 'ceo') fail(403, 'Only the main admin can import players.');
    const body = await readBody(request, 600000);
    const rows = Array.isArray(body.rows) ? body.rows : fail(400, 'No rows to import.');
    if (!rows.length) fail(400, 'The sheet has no players in it.');
    if (rows.length > 1000) fail(400, 'Please import at most 1000 players at a time.');
    const check = body.check !== false, addDepts = !!body.add_departments;
    const [{ results: deptRows }, { results: existing }] = await env.DB.batch([
      env.DB.prepare('SELECT name FROM departments'),
      env.DB.prepare('SELECT name, department, email, phone, id_type, id_number FROM players'),
    ]);
    const dept = new Map(deptRows.map((d) => [d.name.toLowerCase().replace(/\s+/g, ' ').trim(), d.name]));
    const taken = { email: new Map(), phone: new Map(), sr: new Map() };
    const known = new Map(existing.map((p) => [p.email.toLowerCase(), `${p.name} (${p.department})`])); // same email: the same person, already in
    for (const p of existing) {
      const who = `${p.name} (${p.department}), already registered`;
      taken.email.set(p.email.toLowerCase(), who); taken.phone.set(p.phone, who);
      if (p.id_type === 'sr') taken.sr.set(p.id_number, who);
    }
    const newDepts = new Map(), out = [], ready = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i] && typeof rows[i] === 'object' ? rows[i] : {};
      const line = Number.isInteger(r.line) ? r.line : i + 2; // the row number in the sheet
      const notes = [];
      try {
        const designation = designationKey(r.designation);
        if (!designation) fail(400, r.designation ? `Designation "${String(r.designation).slice(0, 40)}" is not one of Student, RA / Postdoc etc., Faculty, Officer.` : 'Designation is missing.');
        let idNumber = String(r.id_number ?? '').trim();
        if (designation === 'student') {
          const digits = idNumber.replace(/\D/g, '');
          if (digits.length > 5 && /\d{5}$/.test(idNumber)) { idNumber = digits.slice(-5); notes.push(`full SR No. given, kept the last 5 digits ${idNumber}`); }
          else if (/^\d{1,4}$/.test(idNumber)) { const was = idNumber; idNumber = idNumber.padStart(5, '0'); notes.push(`SR No. ${was} read as ${idNumber} (Excel drops leading zeros)`); }
        }
        const d0 = String(r.department ?? '').replace(/\s+/g, ' ').trim();
        let d = dept.get(d0.toLowerCase());
        if (!d && d0) {
          if (!addDepts) fail(400, `Department "${d0.slice(0, 80)}" is not in the department list.`);
          if (d0.length > 80) fail(400, 'Department name is too long.');
          d = newDepts.get(d0.toLowerCase()) || d0; newDepts.set(d0.toLowerCase(), d);
        }
        if (!d) fail(400, 'Department is missing.');
        const idType = designation === 'student' ? 'sr' : designation === 'ra' ? 'gymkhana' : 'na';
        if (idType === 'sr' && !/^\d{5}$/.test(idNumber)) fail(400, idNumber ? `SR No. "${idNumber.slice(0, 30)}" should be the last 5 digits.` : 'SR No. is missing (needed for students).');
        if (idType === 'gymkhana' && idNumber && !/^[A-Za-z0-9/-]{1,20}$/.test(idNumber)) fail(400, `Membership No. "${idNumber.slice(0, 30)}" can only have letters, digits, / and -.`);
        const f = {
          name: text(r.name, 60, "the player's name"), department: d, email: email(r.email, true), phone: mobile(r.phone),
          designation, id_type: idType, id_number: idType === 'na' ? '' : idNumber,
        };
        if (known.has(f.email)) { out.push({ line, ok: false, already: true, name: f.name, error: `Already registered as ${known.get(f.email)}.` }); continue; }
        const clash = taken.email.get(f.email) && ['email', taken.email.get(f.email)] || taken.phone.get(f.phone) && ['mobile number', taken.phone.get(f.phone)]
          || (idType === 'sr' && taken.sr.get(f.id_number) && ['SR No.', taken.sr.get(f.id_number)]);
        if (clash) fail(409, `Same ${clash[0]} as ${clash[1]}.`);
        const here = `row ${line} (${f.name})`;
        taken.email.set(f.email, here); taken.phone.set(f.phone, here);
        if (idType === 'sr') taken.sr.set(f.id_number, here);
        ready.push(f);
        out.push({ line, ok: true, name: f.name, designation: DESIGNATIONS[designation], department: d, notes });
      } catch (e) {
        if (!(e instanceof HttpError)) throw e;
        out.push({ line, ok: false, name: String(r.name ?? '').trim().slice(0, 60), error: importError(e.message) });
      }
    }
    let added = 0;
    if (!check && ready.length) {
      const at = Date.now();
      const deptStmts = [...newDepts.values()].map((n) => env.DB.prepare('INSERT OR IGNORE INTO departments (name, created_at) VALUES (?, ?)').bind(n, at));
      const stmts = ready.flatMap((f) => [
        env.DB.prepare(`INSERT OR IGNORE INTO players (name, department, email, phone, designation, id_type, id_number, created_by, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(f.name, f.department, f.email, f.phone, f.designation, f.id_type, f.id_number, me.id, at),
        env.DB.prepare(`INSERT INTO player_history (player_id, at, user_id, who, role, action, changes)
          SELECT id, ?, ?, ?, ?, 'Added (Excel import)', '[]' FROM players WHERE email = ? AND created_at = ? AND created_by = ?
            AND NOT EXISTS (SELECT 1 FROM player_history h WHERE h.player_id = players.id)`).bind(at, me.id, whoName(me), me.role, f.email, at, me.id),
      ]);
      if (deptStmts.length) await env.DB.batch(deptStmts);
      for (let i = 0; i < stmts.length; i += 100) {
        const res = await env.DB.batch(stmts.slice(i, i + 100));
        added += res.reduce((n, x, k) => n + (k % 2 === 0 ? x.meta.changes || 0 : 0), 0);
      }
      await act(env, me, 'Imported players', `${added} added, ${rows.length - added} skipped${newDepts.size ? ` · new departments: ${[...newDepts.values()].join(', ')}` : ''}`);
    }
    return json({ checked: check, total: rows.length, ready: ready.length, added, already: out.filter((x) => x.already).length, new_departments: [...newDepts.values()], rows: out });
  }
  // Every match a player has been in a squad for, newest first (any logged-in captain or admin).
  if ((m = path.match(/^\/api\/players\/(\d+)\/matches$/)) && method === 'GET') {
    needUser();
    const p = await env.DB.prepare('SELECT id, name, department FROM players WHERE id = ?').bind(Number(m[1])).first() || fail(404, 'That player no longer exists.');
    const s = await getSettings(env);
    const { results } = await env.DB.prepare(`SELECT b.date, b.start_time, b.end_time, b.label, b.team,
        (SELECT o.team FROM bookings o WHERE o.date = b.date AND o.start_time = b.start_time AND o.id != b.id) AS opponent
      FROM squad_players sp JOIN bookings b ON b.id = sp.booking_id WHERE sp.player_id = ?
      ORDER BY b.date DESC, b.start_time DESC LIMIT 500`).bind(p.id).all();
    const r = cycleRange(s);
    return json({ player: p, matches: results.map((x) => ({ date: x.date, start: x.start_time, end: x.end_time, label: x.label, team: x.team, opponent: x.opponent,
      upcoming: matchStart(x.date, x.start_time) > Date.now(), this_cycle: x.date >= r.from && x.date <= r.to })) });
  }
  if ((m = path.match(/^\/api\/players\/(\d+)\/history$/)) && method === 'GET') {
    needStaff();
    const p = await env.DB.prepare(`SELECT p.id, p.name, p.created_at, p.created_by, u.username, u.name AS uname, u.role AS urole FROM players p
      LEFT JOIN users u ON u.id = p.created_by WHERE p.id = ?`).bind(Number(m[1])).first() || fail(404, 'That player no longer exists.');
    const { results } = await env.DB.prepare('SELECT at, who, role, action, changes FROM player_history WHERE player_id = ? ORDER BY id').bind(p.id).all();
    const entries = results.map((h) => ({ at: h.at, who: h.who, role: h.role, action: h.action, changes: JSON.parse(h.changes || '[]') }));
    // Players added before the history began: show who added them from the player record.
    if (!entries.some((h) => h.action.startsWith('Added'))) {
      entries.unshift({ at: p.created_at, who: p.uname || (p.urole === 'ceo' ? 'Main admin' : p.username ? 'a login without a name' : p.created_by ? 'a login since removed' : 'unknown'), role: p.urole || '', action: 'Added', changes: [] });
    }
    return json({ player: { id: p.id, name: p.name }, entries });
  }
  // An RA / Postdoc player's Gymkhana membership: any captain or admin can upload it (with its end date), for example
  // when adding the player to a squad. for_date: the match it is needed for, which it must not end before.
  if ((m = path.match(/^\/api\/players\/(\d+)\/membership$/)) && method === 'POST') {
    needUser();
    const p = await env.DB.prepare('SELECT * FROM players WHERE id = ?').bind(Number(m[1])).first() || fail(404, 'That player no longer exists.');
    if (p.designation !== 'ra') fail(400, 'Only RA / Postdoc players need a Gymkhana membership.');
    const body = await readBody(request, 6000000);
    const mem = membershipInput(body, true, isDate(body.for_date) ? body.for_date : '');
    const { pending } = await saveMembership(env, p.id, mem, me);
    await playerHistory(env, me, p.id, pending ? 'Membership uploaded (waiting for approval)' : 'Membership updated', memberChange(p, mem)).run();
    await act(env, me, pending ? 'Uploaded membership for approval' : 'Updated membership', `${p.name} · valid until ${nice(mem.until)}`);
    return json({ ok: true, member_until: mem.until, pending });
  }
  // Memberships uploaded by captains, waiting for an admin.
  if (path === '/api/players/member-approvals' && method === 'GET') {
    needStaff();
    const { results } = await env.DB.prepare(`SELECT p.id, p.name, p.department, p.email, p.phone, p.member_until, p.member_doc, p.member_pending_until, p.member_pending_at,
        CASE WHEN u.role = 'captain' THEN u.name || ' (' || COALESCE(u.team, '') || ')' ELSE COALESCE(NULLIF(u.name, ''), u.email) END AS uploaded_by
      FROM players p LEFT JOIN users u ON u.id = p.member_pending_by WHERE p.member_pending_at IS NOT NULL ORDER BY p.member_pending_at`).all();
    return json({ players: results.map((r) => ({ ...r, member_doc: !!r.member_doc })) });
  }
  // Sending a player's membership back to "needs updating" (for example when a wrong document was saved): every PDF
  // of the player goes, and nobody can add the player to a squad until whoever wants to play them uploads the current
  // membership and an admin approves it. Nothing is emailed. Tells the admin which upcoming squads the player is in.
  if ((m = path.match(/^\/api\/players\/(\d+)\/membership\/remove$/)) && method === 'POST') {
    needStaff();
    const p = await env.DB.prepare('SELECT * FROM players WHERE id = ?').bind(Number(m[1])).first() || fail(404, 'That player no longer exists.');
    if (!p.member_doc && !p.member_pending_doc && !p.member_until) fail(400, 'No membership is saved for this player.');
    await env.DB.batch([
      env.DB.prepare('DELETE FROM member_doc_parts WHERE doc_id IN (SELECT id FROM member_docs WHERE player_id = ?)').bind(p.id),
      env.DB.prepare('DELETE FROM member_docs WHERE player_id = ?').bind(p.id),
      env.DB.prepare(`UPDATE players SET member_doc = NULL, member_until = NULL, member_pending_doc = NULL, member_pending_until = NULL, member_pending_at = NULL,
          member_pending_by = NULL, member_declined = NULL WHERE id = ?`).bind(p.id),
    ]);
    await playerHistory(env, me, p.id, 'Membership set to needs updating', [{ field: 'Gymkhana membership', from: p.member_until ? `valid until ${nice(p.member_until)}` : 'waiting for approval', to: 'needs updating' }]).run();
    await act(env, me, 'Set membership to needs updating', `${p.name} · ${p.department}`);
    const { results: upcoming } = await env.DB.prepare(`SELECT b.team, b.date, b.start_time AS start FROM squad_players sp JOIN bookings b ON b.id = sp.booking_id
        WHERE sp.player_id = ? AND (b.date > ? OR (b.date = ? AND b.start_time > ?)) ORDER BY b.date, b.start_time`).bind(p.id, now.date, now.date, now.hm).all();
    return json({ ok: true, upcoming });
  }
  // Approve (with the end date, which the admin may correct) or decline (with a reason) an uploaded membership.
  if ((m = path.match(/^\/api\/players\/(\d+)\/membership\/(approve|decline)$/)) && method === 'POST') {
    needStaff();
    const p = await env.DB.prepare('SELECT * FROM players WHERE id = ?').bind(Number(m[1])).first() || fail(404, 'That player no longer exists.');
    if (!p.member_pending_at) fail(409, 'This membership has already been decided. Please refresh.');
    const body = await readBody(request);
    if (m[2] === 'decline') {
      const reason = String(body.reason ?? '').trim();
      if (reason.length < 3) fail(400, 'Please give the reason for declining.');
      if (reason.length > 300) fail(400, 'Please keep the reason under 300 characters.');
      await dropPendingMembership(env, p.id);
      await env.DB.prepare('UPDATE players SET member_declined = ? WHERE id = ?').bind(reason, p.id).run();
      await playerHistory(env, me, p.id, `Membership upload declined: ${reason}`).run();
      await act(env, me, 'Declined membership', `${p.name} · ${p.department} · reason: ${reason}`);
      return json({ ok: true });
    }
    const until = isDate(body.until) ? body.until : p.member_pending_until;
    if (!isDate(until)) fail(400, 'Please enter the date the membership ends.');
    const r = await env.DB.prepare(`UPDATE players SET member_doc = member_pending_doc, member_until = ?, member_pending_doc = NULL, member_pending_until = NULL,
        member_pending_at = NULL, member_pending_by = NULL, member_declined = NULL WHERE id = ? AND member_pending_at IS NOT NULL`).bind(until, p.id).run();
    if (!r.meta.changes) fail(409, 'Someone else has just decided this membership. Please refresh.');
    await env.DB.batch([  // the approved PDF is kept; earlier ones go
      env.DB.prepare('DELETE FROM member_doc_parts WHERE doc_id IN (SELECT id FROM member_docs WHERE player_id = ? AND id != ?)').bind(p.id, p.member_pending_doc),
      env.DB.prepare('DELETE FROM member_docs WHERE player_id = ? AND id != ?').bind(p.id, p.member_pending_doc),
    ]);
    await playerHistory(env, me, p.id, 'Membership approved', [{ field: 'Gymkhana membership', from: p.member_until ? `valid until ${nice(p.member_until)}` : '(none)',
      to: `valid until ${nice(until)}${until !== p.member_pending_until ? ` (entered as ${nice(p.member_pending_until)})` : ''}` }]).run();
    await act(env, me, 'Approved membership', `${p.name} · ${p.department} · valid until ${nice(until)}`);
    return json({ ok: true });
  }
  if ((m = path.match(/^\/api\/players\/(\d+)\/membership$/)) && method === 'GET') {
    needStaff();
    const col = url.searchParams.get('pending') ? 'member_pending_doc' : 'member_doc';
    const doc = await env.DB.prepare(`SELECT d.id, d.size, p.name FROM players p JOIN member_docs d ON d.id = p.${col} WHERE p.id = ?`).bind(Number(m[1])).first()
      || fail(404, 'No membership PDF has been uploaded for this player.');
    const { results } = await env.DB.prepare('SELECT data FROM member_doc_parts WHERE doc_id = ? ORDER BY idx').bind(doc.id).all();
    const out = new Uint8Array(doc.size); let at = 0;
    for (const r of results) { const part = new Uint8Array(r.data); out.set(part, at); at += part.length; }
    const fname = `${doc.name.replace(/[^A-Za-z0-9 .-]/g, '').trim() || 'player'} Gymkhana membership.pdf`;
    return new Response(out, { headers: { 'content-type': 'application/pdf', 'content-disposition': `inline; filename="${fname}"`,
      'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' } });
  }
  if ((m = path.match(/^\/api\/players\/(\d+)$/))) {
    needStaff();
    const p = await env.DB.prepare('SELECT * FROM players WHERE id = ?').bind(Number(m[1])).first() || fail(404, 'That player no longer exists.');
    if (method === 'PUT') {
      const body = await readBody(request, 6000000);
      const f = await playerFields(env, body);
      if (f.designation === 'ra' && p.id_type === 'gymkhana') f.id_number = p.id_number || '';
      const mem = f.designation === 'ra' ? membershipInput(body, false) : null;
      const dupMsg = await duplicatePlayer(env, f, p.id);
      if (dupMsg) fail(409, dupMsg);
      // An admin giving a student or RA / Postdoc a new email: the player confirms their profile again from that email.
      const reconfirm = me.role !== 'ceo' && NEEDS_CODE.has(f.designation) && f.email.toLowerCase() !== String(p.email).toLowerCase();
      try {
        await env.DB.prepare(`UPDATE players SET name = ?, department = ?, email = ?, phone = ?, designation = ?, id_type = ?, id_number = ?, updated_at = ?${reconfirm ? ', verified_until = NULL, verify_asked_at = ?' : ''} WHERE id = ?`)
          .bind(f.name, f.department, f.email, f.phone, f.designation, f.id_type, f.id_number, Date.now(), ...(reconfirm ? [Date.now()] : []), p.id).run();
      } catch (e) { if (/UNIQUE/i.test(String(e))) fail(409, 'Another player already has this email, mobile number or SR No.'); throw e; }
      const numLabel = (t) => (t === 'sr' ? 'SR No.' : t === 'gymkhana' ? 'Membership No.' : 'Number');
      const changes = [];
      for (const [k, label] of [['name', 'Name'], ['department', 'Department'], ['email', 'Email'], ['phone', 'Mobile']]) {
        if ((p[k] || '') !== f[k]) changes.push({ field: label, from: p[k] || '', to: f[k] });
      }
      if ((p.designation || '') !== f.designation) changes.push({ field: 'Designation', from: DESIGNATIONS[p.designation] || '', to: DESIGNATIONS[f.designation] });
      if ((p.id_number || '') !== f.id_number || p.id_type !== f.id_type) {
        changes.push({ field: p.id_type === f.id_type ? numLabel(f.id_type) : `${numLabel(p.id_type)} / ${numLabel(f.id_type)}`, from: p.id_number || '', to: f.id_number });
      }
      if (mem) { await saveMembership(env, p.id, mem, me); changes.push(...memberChange(p, mem)); }
      if (changes.length) await playerHistory(env, me, p.id, 'Edited', changes).run();
      await act(env, me, 'Edited player', (f.name === p.name ? f.name : `${p.name} → ${f.name}`) + (changes.length ? ` · ${changes.map((c) => c.field).join(', ')}` : ''));
      return json({ ok: true });
    }
    if (method === 'DELETE') {
      const used = await env.DB.prepare('SELECT COUNT(*) AS n FROM squad_players WHERE player_id = ?').bind(p.id).first();
      if (used.n) fail(409, `${p.name} is in ${used.n} ${used.n === 1 ? 'squad' : 'squads'}, so the record is kept. Ban the player instead if needed.`);
      await env.DB.batch([env.DB.prepare('DELETE FROM players WHERE id = ?').bind(p.id), env.DB.prepare('DELETE FROM player_history WHERE player_id = ?').bind(p.id),
        env.DB.prepare('DELETE FROM member_doc_parts WHERE doc_id IN (SELECT id FROM member_docs WHERE player_id = ?)').bind(p.id),
        env.DB.prepare('DELETE FROM member_docs WHERE player_id = ?').bind(p.id)]);
      await act(env, me, 'Deleted player', `${p.name} · ${p.department}`);
      return json({ ok: true });
    }
  }

  // --- squads: chosen from registered players ---
  // Captains change their squad freely until the match ends. After that (until squad changes close), a change waits
  // for an admin's approval: the captain gives a reason, and the admins get an email (the captain in Cc) with a link.
  if ((m = path.match(/^\/api\/bookings\/(\d+)\/squad$/)) && method === 'PUT') {
    needUser();
    const b = await env.DB.prepare('SELECT * FROM bookings WHERE id = ?').bind(Number(m[1])).first() || fail(404, 'That booking no longer exists.');
    const s = await getSettings(env);
    let approval = false;
    if (!isStaff(me)) {
      if (b.captain_id !== me.id) fail(403, 'You can only change your own squad.');
      if (Date.now() >= squadDeadline(b, s)) fail(403, `Squad changes closed ${s.squad_hours} hour${s.squad_hours === 1 ? '' : 's'} after the match. Please contact an admin.`);
      approval = Date.now() >= matchEnd(b.date, b.start_time, b.end_time);
    }
    const body = await readBody(request);
    const ids = Array.isArray(body.player_ids) ? [...new Set(body.player_ids.map(Number))].filter((x) => Number.isInteger(x) && x > 0) : [];
    const c = await checkSquad(env, me, b, s, ids);
    if (approval) {
      if (!c.added.length && !c.removed.length) return json({ ok: true, unchanged: true });
      const reason = String(body.reason ?? '').trim();
      if (reason.length < 3) fail(400, 'Mention the reason for each change.', { need_reason: true });
      if (reason.length > 2000) fail(400, 'Please keep the reasons under 2000 characters.');
      return json(await requestSquadChange(env, me, b, ids, c, reason));
    }
    return json(await applySquad(env, me, b, s, ids, c));
  }

  // --- squad changes waiting for approval ---
  // ?date=&start=: the requests for one match (admins see both teams', a captain their own team's).
  // ?status=pending: every request waiting for a decision (admins).
  if (path === '/api/squad-requests' && method === 'GET') {
    needUser();
    const staff = isStaff(me);
    const cols = `q.id, q.booking_id, q.at, q.who, q.team, q.added, q.removed, q.reason, q.status, q.decided_at, q.decided_who, q.decline_reason, q.emailed,
      b.date, b.start_time, b.end_time, b.captain_id, (SELECT o.team FROM bookings o WHERE o.date = b.date AND o.start_time = b.start_time AND o.id != b.id) AS opponent`;
    let rows;
    if (url.searchParams.get('status') === 'pending') {
      needStaff();
      rows = (await env.DB.prepare(`SELECT ${cols} FROM squad_requests q JOIN bookings b ON b.id = q.booking_id WHERE q.status = 'pending' ORDER BY q.id LIMIT 200`).all()).results;
    } else {
      const date = url.searchParams.get('date'), start = url.searchParams.get('start');
      if (!isDate(date) || !isTime(start)) fail(400, 'Match not found.');
      rows = (await env.DB.prepare(`SELECT ${cols} FROM squad_requests q JOIN bookings b ON b.id = q.booking_id
          WHERE b.date = ? AND b.start_time = ? ${staff ? '' : 'AND b.captain_id = ?'} ORDER BY q.id DESC LIMIT 30`).bind(date, start, ...(staff ? [] : [me.id])).all()).results;
    }
    return json({ requests: rows.map((q) => ({ id: q.id, booking_id: q.booking_id, at: q.at, who: q.who, team: q.team, opponent: q.opponent,
      date: q.date, start: q.start_time, end: q.end_time, added: JSON.parse(q.added), removed: JSON.parse(q.removed), reason: q.reason,
      status: q.status, decided_at: q.decided_at, decided_who: q.decided_who, decline_reason: q.decline_reason,
      can_decide: staff && q.status === 'pending', ...(staff ? { emailed: !!q.emailed } : {}) })) });
  }
  if ((m = path.match(/^\/api\/squad-requests\/(\d+)\/(approve|decline)$/)) && method === 'POST') {
    needStaff();
    const q = await env.DB.prepare('SELECT * FROM squad_requests WHERE id = ?').bind(Number(m[1])).first() || fail(404, 'That request no longer exists.');
    const done = { approved: 'approved', declined: 'declined', replaced: 'replaced by a newer request from the captain' };
    if (q.status !== 'pending') fail(409, `This request has already been ${done[q.status] || q.status}${q.decided_who && q.status !== 'replaced' ? ` by ${q.decided_who}` : ''}.`);
    const b = await env.DB.prepare('SELECT * FROM bookings WHERE id = ?').bind(q.booking_id).first();
    const body = await readBody(request), at = Date.now();
    const whenText = b ? `${b.team} · ${when(b.date, b.start_time)}` : q.team;
    if (m[2] === 'decline') {
      const reason = String(body.reason ?? '').trim();
      if (reason.length < 3) fail(400, 'Please give the reason for declining.');
      if (reason.length > 2000) fail(400, 'Please keep the reason under 2000 characters.');
      const r = await env.DB.prepare(`UPDATE squad_requests SET status = 'declined', decided_at = ?, decided_by = ?, decided_who = ?, decline_reason = ? WHERE id = ? AND status = 'pending'`)
        .bind(at, me.id, whoName(me), reason, q.id).run();
      if (!r.meta.changes) fail(409, 'Someone else has just decided this request. Please refresh.');
      await act(env, me, 'Declined squad change', `${whenText} · asked by ${q.who} · reason: ${reason}`);
      return json({ ok: true });
    }
    if (!b) fail(404, 'That booking no longer exists, so the change cannot be made.');
    const s = await getSettings(env);
    // The squad as it is now, with the asked-for change: the squad asked for if nothing else changed meanwhile,
    // otherwise the additions and removals applied to the squad as it is now.
    const cur = (await env.DB.prepare('SELECT player_id FROM squad_players WHERE booking_id = ? ORDER BY pos').bind(b.id).all()).results.map((r) => r.player_id);
    const was = JSON.parse(q.before), asked = JSON.parse(q.players);
    const same = cur.length === was.length && cur.every((id) => was.includes(id));
    let ids = asked;
    if (!same) {
      const rm = new Set(JSON.parse(q.removed).map((p) => p.id));
      ids = cur.filter((id) => !rm.has(id));
      for (const p of JSON.parse(q.added)) if (!ids.includes(p.id)) ids.push(p.id);
    }
    const c = await checkSquad(env, me, b, s, ids);
    const r = await env.DB.prepare(`UPDATE squad_requests SET status = 'approved', decided_at = ?, decided_by = ?, decided_who = ? WHERE id = ? AND status = 'pending'`)
      .bind(at, me.id, whoName(me), q.id).run();
    if (!r.meta.changes) fail(409, 'Someone else has just decided this request. Please refresh.');
    await applySquad(env, me, b, s, ids, c, { who: `${q.who}, approved by ${whoName(me)}`, role: 'captain' }, 'Approved squad change');
    return json({ ok: true });
  }

  // --- every save of one booking's squad (admins) ---
  if ((m = path.match(/^\/api\/bookings\/(\d+)\/squad-history$/)) && method === 'GET') {
    needStaff();
    const b = await env.DB.prepare('SELECT * FROM bookings WHERE id = ?').bind(Number(m[1])).first() || fail(404, 'That booking no longer exists.');
    const s = await getSettings(env);
    const { results } = await env.DB.prepare('SELECT at, who, role, added, removed, players FROM squad_history WHERE booking_id = ? ORDER BY id DESC').bind(b.id).all();
    return json({ team: b.team, start_ms: matchStart(b.date, b.start_time), end_ms: matchEnd(b.date, b.start_time, b.end_time), deadline: squadDeadline(b, s),
      entries: results.map((h) => ({ at: h.at, who: h.who, role: h.role, added: JSON.parse(h.added), removed: JSON.parse(h.removed), players: JSON.parse(h.players) })) });
  }

  // --- one match: both teams, squads and deadlines (anyone can see this) ---
  if (path === '/api/match' && method === 'GET') {
    const date = url.searchParams.get('date'), start = url.searchParams.get('start');
    if (!isDate(date) || !isTime(start)) fail(400, 'Match not found.');
    const [s, { results: rows }, slot] = await Promise.all([
      getSettings(env),
      env.DB.prepare(`SELECT b.*, u.phone AS captain_phone, u.email AS captain_email, u.name AS captain_name
        FROM bookings b LEFT JOIN users u ON u.id = b.captain_id
        WHERE b.date = ? AND b.start_time = ? ORDER BY b.seat`).bind(date, start).all(),
      env.DB.prepare(`SELECT * FROM slots WHERE weekday = ? AND start_time = ? AND ${ACTIVE_ON}`).bind(weekdayOf(date), start, date, date).first(),
    ]);
    if (!rows.length && !slot) fail(404, 'Match not found.');
    const ids = rows.map((r) => r.id);
    const players = ids.length ? (await env.DB.prepare(`SELECT sp.booking_id, p.id, p.name, p.department FROM squad_players sp JOIN players p ON p.id = sp.player_id
      WHERE sp.booking_id IN (${ids.map(() => '?').join(',')}) ORDER BY sp.pos`).bind(...ids).all()).results : [];
    const base = rows[0] || { start_time: slot.start_time, end_time: slot.end_time, label: slot.label };
    const startMs = matchStart(date, start), staff = isStaff(me) && me.confirmed;
    const teams = rows.map((b) => {
      const mine = !!me && me.confirmed && b.captain_id === me.id;
      const t = { seat: b.seat, team: b.team, players: players.filter((p) => p.booking_id === b.id).map((p) => ({ id: p.id, name: p.name, department: p.department })),
        captain_name: b.captain_name || null, squad_due: startMs, squad_deadline: squadDeadline(b, s), mine };
      if (mine || staff) {
        t.booking_id = b.id;
        t.cancel_deadline = cancelDeadline(b, s);
        t.can_edit_squad = staff ? true : Date.now() < t.squad_deadline;
        // A captain's changes after the match ends need an admin's approval.
        t.needs_approval = !staff && Date.now() >= matchEnd(b.date, b.start_time, b.end_time);
        t.can_cancel = staff ? true : Date.now() < t.cancel_deadline && Date.now() < startMs;
      }
      if (staff) { t.captain = b.captain_name || b.captain_email || null; t.phone = b.captain_phone || null; }
      return t;
    });
    // No squad yet: offer the team's squad from its previous match as a starting point, marking who cannot play this one.
    for (const [i, t] of teams.entries()) {
      if (!t.booking_id || t.players.length || !t.can_edit_squad) continue;
      const b = rows[i];
      const prev = await env.DB.prepare(`SELECT b.id, b.date, b.start_time,
          (SELECT o.team FROM bookings o WHERE o.date = b.date AND o.start_time = b.start_time AND o.id != b.id) AS opponent
        FROM bookings b
        WHERE (CASE WHEN ?1 IS NOT NULL THEN b.captain_id = ?1 ELSE b.captain_id IS NULL AND lower(b.team) = lower(?2) END)
          AND (b.date < ?3 OR (b.date = ?3 AND b.start_time < ?4))
          AND EXISTS (SELECT 1 FROM squad_players sp WHERE sp.booking_id = b.id)
        ORDER BY b.date DESC, b.start_time DESC LIMIT 1`).bind(b.captain_id, b.team, b.date, b.start_time).first();
      if (!prev) continue;
      const [{ results: list }, counts, bans] = await Promise.all([
        env.DB.prepare(`SELECT p.id, p.name, p.department, p.designation, p.member_doc, p.member_until, p.member_pending_at, p.verified_until, p.verify_asked_at, p.former_at FROM squad_players sp JOIN players p ON p.id = sp.player_id
          WHERE sp.booking_id = ? ORDER BY sp.pos`).bind(prev.id).all(),
        playedCounts(env, s, b.id),
        playerBans(env, b.date),
      ]);
      const other = new Set(players.filter((p) => p.booking_id !== b.id).map((p) => p.id));
      const limitApplies = inCycle(b.date, s);
      t.last_squad = {
        date: prev.date, start: prev.start_time, opponent: prev.opponent || null,
        players: list.map((p) => {
          let why = '';
          if (p.former_at) why = 'a former player (no match in 6 months)';
          else if (other.has(p.id)) why = 'playing for the other team in this match';
          else if (bans[p.id]) why = `banned${bans[p.id].until ? ` until ${nice(bans[p.id].until)}` : ''}`;
          else if (limitApplies && (counts[p.id] || 0) >= s.player_limit) why = `already in ${counts[p.id]} ${counts[p.id] === 1 ? 'match' : 'matches'} this cycle (limit ${s.player_limit})`;
          else if (needsVerify(p, b.date)) why = 'profile needs to be confirmed by the player: search for them and tap their name to update it';
          else if (!memberOk(p, b.date) && p.member_pending_at) why = 'Gymkhana membership waiting for an admin\'s approval';
          else if (!memberOk(p, b.date)) why = 'Gymkhana membership needs updating: search for them and tap their name to update it';
          return { id: p.id, name: p.name, department: p.department, available: !why, why };
        }),
      };
    }
    return json({ date, start, end: base.end_time, label: base.label, start_ms: startMs, end_ms: matchEnd(date, start, base.end_time), server_ms: Date.now(),
      teams_per_slot: TEAMS_PER_SLOT, min_squad: MIN_SQUAD, max_squad: MAX_SQUAD, player_limit: s.player_limit,
      cancel_hours: s.cancel_hours, squad_hours: s.squad_hours, teams, viewer: me && me.confirmed ? me.role : null });
  }

  // --- squads still missing (admins) ---
  if (path === '/api/squads/pending' && method === 'GET') {
    needStaff();
    const { results } = await env.DB.prepare(`SELECT b.id, b.date, b.start_time, b.end_time, b.label, b.team, b.captain_id,
        COALESCE(NULLIF(u.name, ''), u.email) AS captain, u.name AS captain_name, ${SQUAD_SIZE} AS squad,
        (SELECT COUNT(*) FROM push_subs p WHERE p.user_id = b.captain_id) AS devices,
        (SELECT o.team FROM bookings o WHERE o.date = b.date AND o.start_time = b.start_time AND o.id != b.id) AS opponent
      FROM bookings b LEFT JOIN users u ON u.id = b.captain_id
      WHERE b.date >= ? AND ${SQUAD_SIZE} < ? ORDER BY b.date, b.start_time LIMIT 200`).bind(now.date, MIN_SQUAD).all();
    const list = results.filter((b) => matchStart(b.date, b.start_time) > Date.now()).map((b) => ({
      id: b.id, date: b.date, start: b.start_time, end: b.end_time, label: b.label, team: b.team, opponent: b.opponent,
      captain: b.captain_name || b.captain, squad: b.squad, squad_due: matchStart(b.date, b.start_time), devices: b.devices || 0 }));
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
      `SELECT u.id, u.role, u.team, u.phone, u.name, u.email, u.created_at, u.player_id,
         (SELECT reason FROM bans WHERE user_id = u.id AND (until IS NULL OR until >= ?) ORDER BY id DESC LIMIT 1) AS ban_reason,
         (SELECT until FROM bans WHERE user_id = u.id AND (until IS NULL OR until >= ?) ORDER BY id DESC LIMIT 1) AS ban_until
       FROM users u WHERE u.former_at IS NULL AND u.pending_at IS NULL AND u.role IN (${roles.map(() => '?').join(',')}) ORDER BY u.role, u.team COLLATE NOCASE, u.name COLLATE NOCASE, u.email`).bind(now.date, now.date, ...roles).all();
    return json({ users: results });
  }
  // Former captains (no booking for 6 months): their logins are switched off. Admins can see them and bring them back;
  // a former captain who signs up again is brought back too.
  if (path === '/api/users/former' && method === 'GET') {
    needStaff();
    const { results } = await env.DB.prepare(`SELECT u.id, u.team, u.name, u.email, u.phone, u.created_at, u.former_at, u.player_id,
        (SELECT MAX(b.date) FROM bookings b WHERE b.captain_id = u.id) AS last_match,
        (SELECT MAX(h.at) FROM booking_history h WHERE h.captain_id = u.id AND h.action IN ('Booked', 'Added by admin')) AS last_booked
      FROM users u WHERE u.role = 'captain' AND u.former_at IS NOT NULL AND u.pending_at IS NULL ORDER BY u.former_at DESC, u.team COLLATE NOCASE LIMIT 1000`).all();
    return json({ users: results });
  }
  // Captain sign-ups waiting for an admin's approval.
  if (path === '/api/users/pending' && method === 'GET') {
    needStaff();
    const { results } = await env.DB.prepare(`SELECT u.id, u.team, u.name, u.email, u.phone, u.pending_at, u.former_at, u.created_at,
        p.department, p.designation, p.id_type, p.id_number
      FROM users u LEFT JOIN players p ON p.id = u.player_id WHERE u.role = 'captain' AND u.pending_at IS NOT NULL ORDER BY u.pending_at`).all();
    return json({ users: results });
  }
  if ((m = path.match(/^\/api\/users\/(\d+)\/(approve|decline)$/)) && method === 'POST') {
    needStaff();
    const u = await env.DB.prepare(`SELECT * FROM users WHERE id = ? AND role = 'captain'`).bind(Number(m[1])).first() || fail(404, 'That sign-up no longer exists.');
    if (!u.pending_at) fail(409, 'This sign-up has already been decided. Please refresh.');
    const body = await readBody(request), at = Date.now(), who = `${u.team}${u.name ? ` (${u.name})` : ''}`;
    if (m[2] === 'decline') {
      const reason = String(body.reason ?? '').trim();
      if (reason.length < 3) fail(400, 'Please give the reason for declining.');
      if (reason.length > 1000) fail(400, 'Please keep the reason under 1000 characters.');
      // A new sign-up is removed (their player record stays); a former captain stays a former captain.
      await env.DB.batch(u.former_at ? [
        env.DB.prepare('UPDATE users SET pending_at = NULL WHERE id = ? AND pending_at IS NOT NULL').bind(u.id),
        env.DB.prepare('INSERT INTO user_history (user_id, at, by_id, who, role, action, changes) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .bind(u.id, at, me.id, whoName(me), me.role, `Sign-up declined: ${reason}`, '[]'),
      ] : [
        env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(u.id),
        env.DB.prepare('DELETE FROM push_subs WHERE user_id = ?').bind(u.id),
        env.DB.prepare('DELETE FROM user_history WHERE user_id = ?').bind(u.id),
        env.DB.prepare('DELETE FROM users WHERE id = ? AND pending_at IS NOT NULL').bind(u.id),
      ]);
      await act(env, me, 'Declined captain sign-up', `${who} · ${u.email} · reason: ${reason}`);
      return json({ ok: true });
    }
    const taken = await env.DB.prepare(`SELECT name FROM users WHERE role = 'captain' AND former_at IS NULL AND pending_at IS NULL AND lower(team) = lower(?) AND id != ?`).bind(u.team || '', u.id).first();
    if (taken) fail(409, `Another captain${taken.name ? ` (${taken.name})` : ''} already has the team name ${u.team}. Decline this sign-up, or rename one of the teams first.`);
    const r = await env.DB.prepare(`UPDATE users SET pending_at = NULL, active_since = CASE WHEN former_at IS NOT NULL THEN ? ELSE active_since END, former_at = NULL
        WHERE id = ? AND pending_at IS NOT NULL`).bind(at, u.id).run();
    if (!r.meta.changes) fail(409, 'Someone else has just decided this sign-up. Please refresh.');
    await env.DB.prepare('INSERT INTO user_history (user_id, at, by_id, who, role, action, changes) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(u.id, at, me.id, whoName(me), me.role, 'Sign-up approved', '[]').run();
    await act(env, me, 'Approved captain sign-up', `${who} · ${u.email}`);
    return json({ ok: true });
  }
  if ((m = path.match(/^\/api\/users\/(\d+)\/restore$/)) && method === 'POST') {
    needStaff();
    const u = await env.DB.prepare(`SELECT id, team, name, former_at, pending_at FROM users WHERE id = ? AND role = 'captain'`).bind(Number(m[1])).first() || fail(404, 'That captain no longer exists.');
    if (u.pending_at) fail(409, 'This captain has signed up again: approve the sign-up in the Captains tab instead.');
    if (!u.former_at) return json({ ok: true });
    const taken = await env.DB.prepare(`SELECT name FROM users WHERE role = 'captain' AND (former_at IS NULL OR pending_at IS NOT NULL) AND lower(team) = lower(?) AND id != ?`).bind(u.team || '', u.id).first();
    if (taken) fail(409, `Another captain${taken.name ? ` (${taken.name})` : ''} now uses the team name ${u.team}. This captain can sign up again with a new team name instead.`);
    await env.DB.batch([
      env.DB.prepare('UPDATE users SET former_at = NULL, active_since = ? WHERE id = ?').bind(Date.now(), u.id),
      env.DB.prepare('INSERT INTO user_history (user_id, at, by_id, who, role, action, changes) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(u.id, Date.now(), me.id, whoName(me), me.role, 'Brought back from former captains', '[]'),
    ]);
    await act(env, me, 'Brought back captain', `${u.team || 'Team'}${u.name ? ` (${u.name})` : ''}`);
    return json({ ok: true });
  }
  // Adding an admin: just their IISc email. They add their name and mobile the first time they log in.
  // Captains are not added here: they sign up themselves from the login page.
  if (path === '/api/users' && method === 'POST') {
    needStaff();
    const body = await readBody(request);
    if (body.role !== 'admin') fail(400, 'Captains sign up themselves from the login page with their IISc email.');
    if (me.role !== 'ceo') fail(403, 'Only the main admin can add admins.');
    const mail = email(body.email);
    if (/alumni/i.test(mail)) fail(400, ALUMNI_MSG);
    if (!isIiscEmail(mail)) fail(400, 'Please enter an IISc email (ending in iisc.ac.in).');
    const { admin, ceo } = await loginsFor(mail);
    if (admin || ceo) fail(409, `${mail} is already an admin.`);
    await env.DB.prepare(`INSERT INTO users (username, role, email, pass_salt, pass_hash, created_at, created_by) VALUES (?, 'admin', ?, '', '', ?, ?)`)
      .bind('admin:' + mail, mail, Date.now(), me.id).run();
    await act(env, me, 'Added admin', mail);
    return json({ ok: true });
  }
  if ((m = path.match(/^\/api\/users\/(\d+)\/history$/)) && method === 'GET') {
    needStaff();
    const target = await env.DB.prepare('SELECT id, username, role, team, name, email, phone, created_at FROM users WHERE id = ?').bind(Number(m[1])).first() || fail(404, 'That account no longer exists.');
    if (!canManage(target)) fail(403, 'Only the main admin can see this.');
    const { results } = await env.DB.prepare('SELECT at, who, role, action, changes FROM user_history WHERE user_id = ? ORDER BY id DESC LIMIT 200').bind(target.id).all();
    return json({ user: { id: target.id, role: target.role, team: target.team, name: target.name, email: target.email, phone: target.phone, created_at: target.created_at },
      entries: results.map((h) => ({ ...h, changes: JSON.parse(h.changes || '[]') })) });
  }
  if ((m = path.match(/^\/api\/users\/(\d+)$/))) {
    needStaff();
    const target = await env.DB.prepare('SELECT id, username, role, team, name, email FROM users WHERE id = ?').bind(Number(m[1])).first() || fail(404, 'That account no longer exists.');
    if (!canManage(target)) fail(403, target.role === 'ceo' ? 'The main admin account can only be changed from its own Account page.' : 'Only the main admin can change admin accounts.');
    const who = target.role === 'captain' ? `${target.team || 'Team'}${target.name ? ` (${target.name})` : ''}` : target.name ? `${target.name} (${target.email})` : target.email || 'admin';
    if (method === 'PUT') {
      const body = await readBody(request);
      if (target.role !== 'captain' || body.team === undefined) fail(400, 'Nothing to change.');
      const team = text(body.team, 60, 'the team name');
      if (team === target.team) return json({ ok: true });
      const taken = await env.DB.prepare(`SELECT id FROM users WHERE role = 'captain' AND (former_at IS NULL OR pending_at IS NOT NULL) AND lower(team) = lower(?) AND id != ?`).bind(team, target.id).first();
      if (taken) fail(409, `Another captain already has the team name ${team}.`);
      await env.DB.batch([
        env.DB.prepare('UPDATE users SET team = ? WHERE id = ?').bind(team, target.id),
        env.DB.prepare('INSERT INTO user_history (user_id, at, by_id, who, role, action, changes) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .bind(target.id, Date.now(), me.id, whoName(me), me.role, 'Changed by ' + (me.role === 'ceo' ? 'the main admin' : 'an admin'), JSON.stringify([{ field: 'Team', from: target.team || '', to: team }])),
      ]);
      await act(env, me, 'Renamed team', `${target.team || '(none)'} → ${team}`);
      return json({ ok: true });
    }
    if (method === 'DELETE') {
      await env.DB.batch([
        env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(target.id),
        env.DB.prepare('DELETE FROM push_subs WHERE user_id = ?').bind(target.id),
        env.DB.prepare('DELETE FROM user_history WHERE user_id = ?').bind(target.id),
        env.DB.prepare('DELETE FROM users WHERE id = ?').bind(target.id),
      ]);
      await act(env, me, target.role === 'captain' ? 'Removed captain' : 'Removed admin', who);
      return json({ ok: true });
    }
  }

  // --- bans: teams (captain logins) and registered players, with an optional end date ---
  if (path === '/api/bans' && method === 'GET') {
    needStaff();
    const { results } = await env.DB.prepare(
      `SELECT b.id, b.user_id, b.player_id, b.name, b.reason, b.until, b.created_at, u.name AS captain_name, p.department,
         COALESCE(NULLIF(c.name, ''), c.email, 'Main admin') AS banned_by,
         CASE WHEN b.until IS NULL OR b.until >= ? THEN 1 ELSE 0 END AS active
       FROM bans b LEFT JOIN users u ON u.id = b.user_id LEFT JOIN players p ON p.id = b.player_id LEFT JOIN users c ON c.id = b.created_by
       ORDER BY active DESC, b.id DESC LIMIT 500`).bind(now.date).all();
    return json({ bans: results });
  }
  if (path === '/api/bans' && method === 'POST') {
    needStaff();
    const body = await readBody(request);
    const reason = text(body.reason, 300, 'a reason');
    const until = optDate(body.until, 'end date');
    if (until && until < now.date) fail(400, 'The ban end date cannot be in the past.');
    let userId = null, playerId = null, name, kind;
    if (body.user_id) {
      const u = await env.DB.prepare(`SELECT id, name, team FROM users WHERE id = ? AND role = 'captain'`).bind(Number(body.user_id)).first() || fail(400, 'That captain no longer exists.');
      userId = u.id; name = `${u.team || 'Team'}${u.name ? ` (${u.name})` : ''}`; kind = 'Banned team';
    } else if (body.player_id) {
      const p = await env.DB.prepare('SELECT id, name, department FROM players WHERE id = ?').bind(Number(body.player_id)).first() || fail(400, 'That player no longer exists.');
      if (!until) fail(400, 'Please pick the date the ban ends. It lifts by itself after that date, and captains can pick the player for later matches.');
      playerId = p.id; name = `${p.name} (${p.department})`; kind = 'Banned player';
    } else fail(400, 'Please choose a team or a player to ban.');
    await env.DB.prepare('INSERT INTO bans (user_id, player_id, name, reason, until, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(userId, playerId, name, reason, until, me.id, Date.now()).run();
    await act(env, me, kind, `${name}${until ? ` until ${nice(until)}` : ' with no end date'} · ${reason}`);
    let removedFrom = 0;
    if (playerId) {
      // Squads for matches that have not started yet, up to the ban's last day: the player is taken out. Nothing is
      // sent to the captain (admins' actions only go in the logs); the match reminders still ask for a full squad.
      const { results: hit } = await env.DB.prepare(`SELECT b.* FROM squad_players sp JOIN bookings b ON b.id = sp.booking_id
          WHERE sp.player_id = ? AND (b.date > ? OR (b.date = ? AND b.start_time > ?)) AND (? IS NULL OR b.date <= ?)
          ORDER BY b.date, b.start_time`).bind(playerId, now.date, now.date, now.hm, until, until).all();
      const pname = name.replace(/ \([^)]*\)$/, '');
      for (const b of hit) {
        await env.DB.prepare('DELETE FROM squad_players WHERE booking_id = ? AND player_id = ?').bind(b.id, playerId).run();
        const { results: left } = await env.DB.prepare('SELECT p.name FROM squad_players sp JOIN players p ON p.id = sp.player_id WHERE sp.booking_id = ? ORDER BY sp.pos').bind(b.id).all();
        await env.DB.prepare('INSERT INTO squad_history (booking_id, at, user_id, who, role, team, added, removed, players) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .bind(b.id, Date.now(), me.id, `${whoName(me)} (player banned)`, me.role, b.team, '[]', JSON.stringify([pname]), JSON.stringify(left.map((x) => x.name))).run();
        await act(env, me, 'Removed banned player from squad', `${pname} · ${b.team} · ${when(b.date, b.start_time)} · ${left.length} players left`);
        removedFrom++;
      }
    }
    return json({ ok: true, removed_from: removedFrom });
  }
  if ((m = path.match(/^\/api\/bans\/(\d+)$/)) && method === 'DELETE') {
    needStaff();
    const b = await env.DB.prepare('SELECT name FROM bans WHERE id = ?').bind(Number(m[1])).first() || fail(404, 'That ban no longer exists.');
    await env.DB.prepare('DELETE FROM bans WHERE id = ?').bind(Number(m[1])).run();
    await act(env, me, 'Lifted ban', b.name);
    return json({ ok: true });
  }

  // --- activity log (admins and the CEO) ---
  // --- booking history: every booking, cancellation and removal (admins) ---
  if (path === '/api/booking-history' && method === 'GET') {
    needStaff();
    const before = Number(url.searchParams.get('before')) || 9e15;
    const q = (url.searchParams.get('q') || '').trim().slice(0, 60).replace(/[\\%_]/g, (c) => '\\' + c);
    const { results } = await env.DB.prepare(`SELECT id, at, booking_id, date, start_time, end_time, label, team, action, who, role, players FROM booking_history
        WHERE id < ? AND (? = '' OR team LIKE ? ESCAPE '\\' OR who LIKE ? ESCAPE '\\') ORDER BY id DESC LIMIT 100`)
      .bind(before, q, `%${q}%`, `%${q}%`).all();
    return json({ entries: results.map((h) => ({ ...h, players: JSON.parse(h.players || '[]') })), next: results.length === 100 ? results[results.length - 1].id : null });
  }

  // --- alerts: email on/off for yourself; the CEO also sees whether email sending works ---
  if (path === '/api/alerts' && method === 'GET') {
    needUser();
    const u = await env.DB.prepare('SELECT email, email_alerts FROM users WHERE id = ?').bind(me.id).first();
    const out = { email: u.email || '', email_on: u.email_alerts !== 0, email_ready: emailReady(env) };
    if (me.role === 'ceo') {
      const get = async (k) => { const r = await env.DB.prepare('SELECT val FROM settings WHERE name = ?').bind(k).first(); return r ? JSON.parse(r.val) : null; };
      const [ok, bad, waiting] = await Promise.all([get('email_last_ok'), get('email_last_error'),
        env.DB.prepare('SELECT COUNT(*) AS n FROM outbox WHERE done_at IS NULL AND tries < 4').first()]);
      Object.assign(out, { sender: emailReady(env) ? String(env.SMTP_USER).trim() : '', last_ok: ok && ok.at, last_error: bad && bad.at > ((ok && ok.at) || 0) ? bad : null, waiting: waiting.n });
    }
    return json(out);
  }
  if (path === '/api/alerts' && method === 'POST') {
    needUser();
    const body = await readBody(request);
    await env.DB.prepare('UPDATE users SET email_alerts = ? WHERE id = ?').bind(body.email_on ? 1 : 0, me.id).run();
    return json({ ok: true });
  }
  if (path === '/api/alerts/test-email' && method === 'POST') {
    needUser();
    if (me.role !== 'ceo') fail(403, 'Only the main admin can send a test email.');
    if (!emailReady(env)) fail(400, 'Email is not set up yet. Add SMTP_USER and SMTP_PASS in Cloudflare first.');
    if (!me.email) fail(400, 'Add your email under Your details first.');
    try {
      await sendEmail(env, me.email, 'Test email from the IISc MCG site', `This is a test. Email alerts from the booking site are working.\n\nSent to ${me.email}.`);
      await noteEmail(env, true);
    } catch (e) { await noteEmail(env, false, e.message); fail(502, `The email could not be sent: ${e.message}`); }
    return json({ ok: true, to: me.email });
  }

  if (path === '/api/server-errors' && method === 'GET') {
    needUser();
    if (me.role !== 'ceo') fail(403, 'Only the main admin can see this.');
    const { results } = await env.DB.prepare('SELECT id, at, method, path, user, message FROM server_errors ORDER BY id DESC LIMIT 20').all();
    return json({ errors: results });
  }
  // A page was opened (sent by every page). Counts are capped per browser per day so one browser cannot inflate them.
  if (path === '/api/visit' && method === 'POST') {
    const body = await readBody(request, 2000);
    const vid = String(body.vid || '');
    if (!/^[a-f0-9]{32}$/.test(vid)) return new Response(null, { status: 204 });
    const page = VISIT_PAGES.has(body.page) ? body.page : 'other', d = now.date, at = Date.now();
    const [seen, known] = (await env.DB.batch([
      env.DB.prepare('SELECT views FROM visit_days WHERE date = ? AND vid = ?').bind(d, vid),
      env.DB.prepare('SELECT last_at FROM visitor_ids WHERE vid = ?').bind(vid),
    ])).map((r) => r.results[0]);
    if (seen && seen.views >= 300) return new Response(null, { status: 204 });
    // A new visit: a new browser, or 30 minutes or more since its last page open. (A browser seen before last_at
    // was kept already has one visit counted for today.)
    const newVisit = !known ? 1 : known.last_at ? (at - known.last_at >= 30 * 60000 ? 1 : 0) : seen ? 0 : 1;
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO visit_days (date, vid, views, logged_in, visits) VALUES (?, ?, 1, ?, ?)
          ON CONFLICT (date, vid) DO UPDATE SET views = views + 1, logged_in = MAX(logged_in, excluded.logged_in), visits = visits + excluded.visits`).bind(d, vid, me ? 1 : 0, newVisit),
      env.DB.prepare(`INSERT INTO visitor_ids (vid, first_date, last_date, last_at) VALUES (?, ?, ?, ?)
          ON CONFLICT (vid) DO UPDATE SET last_date = excluded.last_date, last_at = excluded.last_at`).bind(vid, d, d, at),
      env.DB.prepare(`INSERT INTO visit_pages (date, page, views) VALUES (?, ?, 1) ON CONFLICT (date, page) DO UPDATE SET views = views + 1`).bind(d, page),
    ]);
    return new Response(null, { status: 204 });
  }
  // The all-time number of visits shown on the public schedule page.
  if (path === '/api/visitors' && method === 'GET') {
    const r = await env.DB.prepare('SELECT COALESCE(SUM(visits), 0) AS n FROM visit_days').first();
    return json({ visits: r.n });
  }
  // Visitor numbers for admins: today, the last 7 and 30 days, all time, each of the last 14 days, and opens per page.
  if (path === '/api/visits' && method === 'GET') {
    needStaff();
    const d = now.date, from7 = addDays(d, -6), from30 = addDays(d, -29), from14 = addDays(d, -13);
    const span = (from) => env.DB.prepare(`SELECT COUNT(DISTINCT vid) AS visitors, COALESCE(SUM(views), 0) AS views, COALESCE(SUM(visits), 0) AS visits,
        COUNT(DISTINCT CASE WHEN logged_in = 1 THEN vid END) AS logged_in FROM visit_days WHERE date >= ?`).bind(from);
    const [today, d7, d30, all, ids, days, pages] = await env.DB.batch([
      span(d), span(from7), span(from30),
      env.DB.prepare('SELECT COALESCE(SUM(views), 0) AS views, COALESCE(SUM(visits), 0) AS visits, MIN(date) AS since FROM visit_days'),
      env.DB.prepare('SELECT COUNT(*) AS visitors, COUNT(CASE WHEN first_date = ? THEN 1 END) AS new_today FROM visitor_ids').bind(d),
      env.DB.prepare('SELECT date, COUNT(*) AS visitors, SUM(views) AS views, SUM(visits) AS visits FROM visit_days WHERE date >= ? GROUP BY date ORDER BY date').bind(from14),
      env.DB.prepare('SELECT page, SUM(views) AS views FROM visit_pages WHERE date >= ? GROUP BY page ORDER BY views DESC').bind(from30),
    ]);
    const one = (r) => r.results[0];
    return json({ today: { ...one(today), new: one(ids).new_today }, last7: one(d7), last30: one(d30),
      all: { visitors: one(ids).visitors, views: one(all).views, visits: one(all).visits, since: one(all).since }, days: days.results, pages: pages.results });
  }
  if (path === '/api/activity' && method === 'GET') {
    needStaff();
    const before = Number(url.searchParams.get('before')) || 9e15;
    const who = url.searchParams.get('who') || 'all';
    const filter = who === 'staff' ? `AND role IN ('ceo', 'admin')` : who === 'captains' ? `AND role = 'captain'` : '';
    const hideCeo = me.role === 'ceo' ? '' : `AND (role IS NULL OR role != 'ceo')`; // the CEO's own actions are only visible to the CEO
    const { results } = await env.DB.prepare(`SELECT id, at, username, role, action, detail FROM activity WHERE id < ? ${filter} ${hideCeo} ORDER BY id DESC LIMIT 100`).bind(before).all();
    return json({ entries: results, next: results.length === 100 ? results[results.length - 1].id : null });
  }

  fail(404, 'Not found.');
}

export default {
  async fetch(request, env, ectx) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    const ctx = { waitUntil: (p) => ectx && ectx.waitUntil(p) };
    try {
      const res = await api(request, env, url, ctx);
      if (ctx.renewCookie && !/^\/api\/(login|logout)/.test(url.pathname)) res.headers.append('set-cookie', ctx.renewCookie);
      return res;
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message, ...(e.extra || {}) }, e.status);
      console.error(e);
      // Keep a record (shown to the CEO under Account), and give a reference number.
      const message = String((e && (e.stack || e.message)) || e).slice(0, 1500);
      let ref = '';
      try {
        const r = await env.DB.prepare('INSERT INTO server_errors (at, method, path, user, message) VALUES (?, ?, ?, ?, ?)')
          .bind(Date.now(), request.method, url.pathname, ctx.me ? whoName(ctx.me) : null, message).run();
        ref = ` (ref ${r.meta.last_row_id})`;
      } catch {}
      const detail = ctx.me && ctx.me.role === 'ceo' ? ` Details: ${String(e && e.message || e).slice(0, 300)}` : '';
      return json({ error: `Something went wrong on the server${ref}. Please try again.${detail}` }, 500);
    }
  },
  // Every 15 minutes (see wrangler.jsonc): squad reminders.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(sendReminders(env).catch((e) => console.error('reminders failed', e)));
    ctx.waitUntil(ensureDatabase(env).then(() => dailyJobs(env, istNow())).catch((e) => console.error('daily jobs failed', e)));
  },
};
