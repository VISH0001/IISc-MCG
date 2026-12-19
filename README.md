# IISc-MCG: cricket ground slot booking

A website to view and manage cricket ground slot bookings.

Live site: https://mcg.iisc.workers.dev/

## What's here

| File | What it does |
| --- | --- |
| `public/index.html` | The page structure |
| `public/styles.css` | Colours, fonts and layout for desktop and mobile |
| `public/app.js` | Venue details, grounds, slots and prices (at the top), and the page logic |
| `public/favicon.svg` | The small icon shown in the browser tab |
| `public/img/banner.jpg` | The ground photo at the top of the page |
| `wrangler.jsonc` | Tells Cloudflare to publish the `public` folder |

## Changing the basics

Open `public/app.js`. The settings at the top hold the venue name, address, phone number, grounds, slot times and prices.

## How it goes live

The site is hosted free on Cloudflare (Workers with static assets), connected to this repository. Every change pushed to the `main` branch is published automatically within a minute or two.

## Status

Step 1: a public, view-only schedule with sample bookings. Logins, real bookings and admin features come in later steps.
