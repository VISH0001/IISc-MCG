# IISc-MCG: cricket ground slot booking

A website to view and manage cricket ground slot bookings.

Live site: https://mcg.iisc.workers.dev/

## What's here

| File | What it does |
| --- | --- |
| `public/index.html`, `public/app.js` | The public schedule anyone can see, 30 days back and 30 days ahead |
| `public/captains.html` | Teams' Captains: every team with its captain's name, mobile and email |
| `public/help.html` | How to use the booking portal: sign up, log in, book, add a squad, cancel, alerts (screenshots in `public/img/help/`, from a test copy with made-up names) |
| `public/login.html` | The single login page for the CEO, admins and captains |
| `public/dashboard.html`, `public/dashboard.js` | What each role sees after logging in |
| `public/match.html`, `public/match.js` | One match: both teams, timings and squads; captains pick squads or cancel here |
| `public/players.js` | Player registration, name search with suggestions, and the squad picker |
| `public/import.js`, `public/players-template.xlsx` | The CEO's "Import from Excel": reads an .xlsx or .csv list of players in the browser; the template to fill in |
| `public/sw.js`, `public/manifest.webmanifest` | Shows reminders on captains' devices; lets the site be added to a phone's Home Screen |
| `public/lib.js` | Small helpers shared by the pages |
| `public/styles.css` | Colours, fonts and layout for desktop and mobile |
| `public/img/` | The ground photo used in the header |
| `src/worker.js` | The server: logins, slots, bookings, players, squads, bans, booking cycles and the activity log, stored in a D1 database |
| `wrangler.jsonc` | Cloudflare settings: the server, the `public` folder and the database |

## Who can do what

| | CEO | Admin | Captain | Public |
| --- | --- | --- | --- | --- |
| See the schedule (30 days back, 30 ahead), match pages and Teams' Captains | Yes | Yes | Yes | Yes |
| Weekly slots (add, edit, delete, copy; changes count from today, past dates keep their slots) | Yes | Yes | No | No |
| Booking cycle (start now or schedule, cycle start and end dates, limits) | Yes | Yes | No | No |
| Add or remove any team in any slot, edit any squad | Yes | Yes | No | No |
| See captains (they sign up themselves), rename teams, remove captains | Yes | Yes | No | No |
| Department list for player registration | Yes | Yes | No | No |
| Edit or delete players, see SR and membership numbers | Yes | Yes | No | No |
| Ban teams or players, with a reason and an optional end date | Yes | Yes | No | No |
| Activity log | Yes | Yes | No | No |
| Add admins by IISc email, remove them | Yes | No | No | No |
| Import players from an Excel sheet | Yes | No | No | No |
| Register players, see all players (without SR / membership numbers) | Yes | Yes | Yes | No |
| Book slots for own team, cancel (until the cut-off), pick own squad | No | No | Yes | No |
| Edit own details (captains: their player details); the email stays | Yes | Yes | Yes | No |

## How booking works

- Admins open booking for a **cycle**: a first and last match date. Booking can start now or at a set time.
  The end date can be changed later. When a cycle has ended, admins start or schedule the next one.
- **Extend the cycle**: admins can add match dates after the current end and pick when captains can book those
  extra days. Booking for the days already in the cycle carries on meanwhile. Slot and player limits count across
  the whole cycle (extra days included). Moving the end date back before the extra days removes the extension;
  starting or scheduling a new cycle clears it too. No "place free" alerts go out for extra days that are not open yet.
- **RA / Postdoc etc. and Gymkhana membership**: registering one asks for the Gymkhana membership as a PDF (at most
  4 MB) and the date it ends, not a membership number. A captain cannot add an RA / Postdoc to a squad unless a PDF is
  saved and the membership is valid on the match day: tapping the player in the squad picker opens "Update membership"
  (PDF + end date), and the player is added once it is saved. Older RA records (no PDF) and ended memberships are asked
  for again this way; pre-filled squads leave them out with the reason. Captains and admins can also update it from the
  Players tab. Only admins can open the PDFs (Players tab > View PDF). Admins saving a squad are not blocked.
  PDFs are stored in the D1 database in 90 KB pieces (tables member_docs and member_doc_parts); only the latest per player is kept.
- **Reminders before a match**: morning matches (starting before 12 noon) 24, 12 and 8 hours before; afternoon and
  evening matches 24, 10 and 3 hours before. The first two say whether the squad is ready. The last goes only if a
  squad is missing, to both captains (both are banned if either squad is missing), with the other captain's contact.
- **Edit a slot on every day at once**: when editing a weekly slot, admins can tick the other days that have a slot at
  the same time (or tap Every day) and the new time and name go to all of them together. If any chosen day would
  overlap another slot, nothing is changed. Past dates keep their old times.
- **Add an edited slot to other days**: the slot edit form also lists the weekdays that do not have the slot yet;
  ticked days get it with the new time and name (refused, with nothing changed, if it would overlap a slot there).
- **Bans and squads**: banning a player takes them out of every squad they are in for matches that have not started,
  up to the ban's end date; each captain gets an alert saying how many players are left. Squad history shows it.
- New slots (weekly or one date) can be booked straight away when booking is open and the date is in the cycle.
- **Change the slot limit at a set time**: admins can schedule a new number of slots per team (and, optionally, matches
  per player) for a date and time. It takes effect by itself at that moment, is logged as "Changed limits as
  scheduled", and can be cancelled or replaced before then. Captains see the coming change on their Book page.
- Each slot is a match between **two teams**. The schedule shows "Open", "Team A vs Open" or "Team A vs Team B".
- Each team can book a set number of slots per cycle. Cancelled bookings no longer count.
- When many captains press Book at the same moment, the database handles the requests strictly one at a time
  (D1 is single-threaded per database). One statement checks the slot has space, the team is not already in it,
  and the team is under its limit, and inserts the booking. The first two requests to arrive get the slot;
  everyone else is told it is full. Double bookings cannot happen.
- Captains waiting for a scheduled opening see a countdown, and the page refreshes itself when booking opens.

## Players and squads

- Players are registered once. The form asks for the designation first: Student, RA / Postdoc etc., Faculty or
  Officer. Students then give their SR No. (the last 5 digits), RAs and postdocs their Gymkhana membership No.,
  and faculty and officers no number. Then name, department (from the admins' list), IISc email and mobile.
  Any captain can then pick the player. The same email, mobile number or SR No. cannot be registered twice.
- The CEO can import many players at once from an Excel (.xlsx) or .csv sheet (Players > Import from Excel), using
  `players-template.xlsx`. The site checks every row first and lists problems by row number before anything is added.
  Rows already registered (same email) are left as they are, so a corrected sheet can be imported again.
- Captains build a squad by searching names and tapping suggestions (name and department). They cannot type
  a name freely: a player who is not found must be registered first.
- When a team opens Add squad for a match with no squad yet, the picker starts with the squad from that team's
  most recent earlier match that has one. Players who can't play this match (limit reached, banned, or in the
  other team) are left out and listed with the reason. Nothing is saved until Save squad.
- A squad has 11 to 20 players, due before the match starts, and can be changed until a set number of hours
  after the match ends (default 48). Captains can cancel until the cut-off (default 24 hours before).
- Each player can play a set number of matches per cycle (by default the same as the slots per team). A player who
  has reached it, is in the other team's squad for the same match, or is banned up to the match date shows greyed
  out with the reason. Removing a player from a squad or cancelling a booking frees that match again.
- A player ban always has an end date. It lifts by itself after that date: captains can pick the player for
  any match after it. Team bans can have an end date or none.

## Alerts (phone notification and email)

Captains get each alert as a phone notification (on devices where they turned notifications on) and as an email
(to the email in their details, unless they turn email alerts off under Account):
- 24 hours and 12 hours before each match, with whether the squad is ready.
- 3 hours before, if the squad is still missing. The other team's captain is also asked to remind them
  (in their 24 h / 12 h reminders, and in a separate alert 3 hours before), with that captain's name and mobile.
- 12 hours before squad changes close after a match.
- When they book, when an opponent joins or cancels, when an admin books, removes or changes their squad.
- When a place opens in a slot they could still book (other captains under their limit, not banned).
- Admins (not the CEO) get an alert when squad changes have closed and a squad is still missing, asking them to
  ban both captains and add the squad themselves so the match counts for its players.

Alerts wait in an outbox and go out straight away when possible; the 15-minute cron job sends anything left,
so no request has to wait for email. Phone notifications use Web Push with keys kept in the database.

### Turning on email
Email goes out through an SMTP account, for example a Gmail account with an app password:
1. Use a Gmail account for the site, turn on 2-Step Verification, and create an app password.
2. In Cloudflare: Workers & Pages > mcg > Settings > Variables and Secrets, add two **secrets**:
   `SMTP_USER` (the Gmail address) and `SMTP_PASS` (the 16-letter app password).
3. Log in as CEO > Account > Email sending > Send a test email to me.
Optional: `SMTP_HOST` (default smtp.gmail.com), `SMTP_PORT` (default 465, TLS), `SMTP_FROM_NAME`.
Never put these values in this repository.

## Logging in (IISc email and a code; no usernames or passwords)

- **Everyone** types their IISc email and gets a 6-digit code by email (works for 10 minutes, 5 tries, at most 5
  codes an hour per email and 30 an hour per network). No usernames or passwords.
- **Captains sign up themselves**: login page > *New captain? Sign up* (also in the menu as *Captain sign-up*).
  After the code: if the email already belongs to a registered player, their details are filled in to check and
  correct; otherwise they fill in the player form. Plus a team name (each team has one captain). This registers
  them as a player (or updates their record) and as the team's captain, and logs them in. Later logins: email
  and code, straight in.
- **Admins** are added by the main admin with just their IISc email (Admins tab). Logging in with that email asks
  *Admin* or *Captain*; as an admin, name and mobile are asked the first time. *Captain* leads to sign-up if they
  are not a captain yet.
- **The main admin's email** (the one saved on the main admin login; it cannot be changed on the site) is asked
  *Main admin*, *Admin* or *Captain*. These choices appear only after the code, and only for those emails.
- The main admin also keeps a backup password, for when the site cannot send email (type the old username
  instead of an email, or it is offered when the code cannot be sent). Account > Your backup password.
- Each login can be open on at most two devices: one phone or tablet and one computer; a newer login on the same
  kind of device logs out the older one.
- Emails are not changed on the site (they are how people log in). A new captain for a team: an admin removes
  the old captain (their player record and bookings stay), and the new one signs up.
- The captain logins that admins created by hand before this change were removed once, when it went live.

## History and logs

- **Booking history** (admins): every booking, cancellation and removal, kept for good, with the squad a
  cancelled booking had.
- **Player history** (admins): who added each player, and every change since (name, department, email,
  mobile, designation, SR / membership No.), with who made it.
- **Login history** (Captains tab for admins, Admins tab for the CEO): sign-up, and every change to a login's
  name, mobile and team, with who made it.
- **Squad history** (admins, on each match page): every save of a squad, who made it, who was added or removed,
  the full squad after the save, and how long before or after the match it happened.
- **Player matches** (captains and admins, Players > Matches): every match a player has been in a squad for,
  newest first.
- **Activity log**: admins see everyone's actions except the CEO's; the CEO sees everything.

## One-date slots

Besides weekly slots, admins can add a slot for a single date (Slots > Slots for one date only). It shows on the
schedule on that date and is booked like any other slot. Overlaps with weekly or other one-date slots are refused.

## First-time setup

The CEO (`CEO`) and first admin (`admin1`) accounts are created on the first visit, using the
`INITIAL_PASSWORD` secret set in Cloudflare (Settings > Variables and Secrets). Passwords are never
stored in this repository; only salted hashes are kept, in the database.

## How it goes live

The site is hosted free on Cloudflare Workers with a D1 database, connected to this repository. Every change pushed to the `main` branch is published automatically within a minute or two.

## Status

Step 3: booking cycles, registered players and squads, player limits, bans with end dates, Teams' Captains,
details confirmed on each login, slot history and the activity log.
