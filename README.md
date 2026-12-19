# IISc-MCG: cricket ground slot booking

A website to view and manage cricket ground slot bookings.

Live site: https://mcg.iisc.workers.dev/

## What's here

| File | What it does |
| --- | --- |
| `public/index.html`, `public/app.js` | The public schedule anyone can see |
| `public/login.html` | The single login page for the CEO, admins and captains |
| `public/dashboard.html`, `public/dashboard.js` | What each role sees after logging in |
| `public/match.html`, `public/match.js` | One match: both teams, timings and squads; captains add squads or cancel here |
| `public/lib.js` | Small helpers shared by the pages |
| `public/styles.css` | Colours, fonts and layout for desktop and mobile |
| `public/img/` | The ground photo used in the header |
| `src/worker.js` | The server: logins, slots, bookings, bans and the booking window, stored in a D1 database |
| `wrangler.jsonc` | Cloudflare settings: the server, the `public` folder and the database |

## Who can do what

| | CEO | Admin | Captain |
| --- | --- | --- | --- |
| Weekly slots (add, edit, delete, copy) | Yes | Yes | No |
| Booking window (open now or later, last date, slots per team) | Yes | Yes | No |
| Add or remove any team in any slot | Yes | Yes | No |
| Create captain logins, reset their passwords | Yes | Yes | No |
| Ban and unban teams or players | Yes | Yes | No |
| Create admins, reset their passwords | Yes | No | No |
| Edit any squad, remove any team at any time | Yes | Yes | No |
| Set the cancellation cut-off and squad deadline | Yes | Yes | No |
| Change own password | Yes | Yes | Yes |
| Add or edit own squad (until the squad deadline), cancel (until the cut-off) | No | No | Yes |
| Book a place in a slot for own team (within the limits), cancel own bookings | No | No | Yes |

## How booking works

- Each slot is a match between **two teams**. The schedule shows "Open", "Team A vs Open" or "Team A vs Team B".
- When many captains press Book at the same moment, the database handles the requests strictly one at a time
  (D1 is single-threaded per database). One statement checks the slot has space, the team is not already in it,
  and the team is under its limit, and inserts the booking. The first two requests to arrive get the slot;
  everyone else is told it is full. Double bookings cannot happen.
- Captains waiting for a scheduled opening see a countdown, and the page refreshes itself when booking opens.

## Squads and deadlines

- Every team adds a squad of at least 11 players (up to 20) on the match page.
- Squads can be changed until the squad deadline (default 48 hours before the match). A team that books after
  that point gets until the start of the match.
- Captains can cancel until the cancellation cut-off (default 24 hours before the match).
- Both numbers are set by admins under Booking window > Limits. Admins can always edit squads and remove teams.
- Players on the ban list cannot be added to a squad.
- Reminders: captains see a banner for every squad still needed; admins see all missing squads under Squads,
  with a one-tap WhatsApp reminder for captains who have a phone number saved.

## First-time setup

The CEO (`CEO`) and first admin (`admin1`) accounts are created on the first visit, using the
`INITIAL_PASSWORD` secret set in Cloudflare (Settings > Variables and Secrets). Passwords are never
stored in this repository; only salted hashes are kept, in the database.

## How it goes live

The site is hosted free on Cloudflare Workers with a D1 database, connected to this repository. Every change pushed to the `main` branch is published automatically within a minute or two.

## Status

Step 2: logins for the CEO, admins and captains; weekly slots; booking window; bans; captain bookings.
