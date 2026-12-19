# IISc-MCG: cricket ground slot booking

A website to view and manage cricket ground slot bookings.

Live site: https://mcg.iisc.workers.dev/

## What's here

| File | What it does |
| --- | --- |
| `public/index.html`, `public/app.js` | The public schedule anyone can see, 30 days back and 30 days ahead |
| `public/captains.html` | Teams' Captains: every team with its captain's name, mobile and email |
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
| Create captain logins, reset their passwords | Yes | Yes | No | No |
| Department list for player registration | Yes | Yes | No | No |
| Edit or delete players, see SR and membership numbers | Yes | Yes | No | No |
| Ban teams or players, with a reason and an optional end date | Yes | Yes | No | No |
| Activity log | Yes | Yes | No | No |
| Create admins, reset their passwords | Yes | No | No | No |
| Import players from an Excel sheet | Yes | No | No | No |
| Register players, see all players (without SR / membership numbers) | Yes | Yes | Yes | No |
| Book slots for own team, cancel (until the cut-off), pick own squad | No | No | Yes | No |
| Confirm own name, email and mobile on each new login; change own password | Yes | Yes | Yes | No |

## How booking works

- Admins open booking for a **cycle**: a first and last match date. Booking can start now or at a set time.
  The end date can be changed later. When a cycle has ended, admins start or schedule the next one.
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

## Squad reminders

- Captains turn on reminders on their own phone or computer (My bookings or Account > Turn on reminders).
  The browser then shows a notification 24 hours and 3 hours before any match where their squad is still
  missing, even when the site is closed. On an iPhone the site must first be added to the Home Screen.
- Reminders are sent by a scheduled job every 15 minutes (the cron trigger in `wrangler.jsonc`), using
  standard Web Push. The signing keys are generated by the server and kept in the database.
- Admins see all missing squads under Squads, and whether each captain has reminders on. Admins do not send anything.

## First-time setup

The CEO (`CEO`) and first admin (`admin1`) accounts are created on the first visit, using the
`INITIAL_PASSWORD` secret set in Cloudflare (Settings > Variables and Secrets). Passwords are never
stored in this repository; only salted hashes are kept, in the database.

## How it goes live

The site is hosted free on Cloudflare Workers with a D1 database, connected to this repository. Every change pushed to the `main` branch is published automatically within a minute or two.

## Status

Step 3: booking cycles, registered players and squads, player limits, bans with end dates, Teams' Captains,
details confirmed on each login, slot history and the activity log.
