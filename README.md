# Torn Lucky Draw

A standalone free-entry adaptation of Torn Helper's Lucky Draw. It reuses Torn Helper's invitation links and Torn API identity verification approach. One verified Torn player gets one entry per draw. The configured host creates draws with a closing date. The server selects one winner at random after closing and displays the result publicly. Draws with zero entries close without a winner.

## Run locally

Use Node.js 24 or later.

```sh
DRAW_HOST_TORN_ID=123456 npm start
```

Replace the example Torn ID with yours and open http://localhost:3000. Sign in using a Torn key that can access your basic identity and key information. The key is sent to Torn over HTTPS for sign-in and discarded. The app keeps an expiring session cookie.

## Hosting

Run the app as a long-running Node service with an HTTPS reverse proxy and persistent storage. Set `PUBLIC_ORIGIN` to the site's HTTPS origin, `DRAW_HOST_TORN_ID` to the host's Torn ID, and `DRAW_DB` to a writable path on the persistent volume. `PORT` defaults to 3000. Start with `npm start`. Back up the database using SQLite's backup facilities. The database holds draws, entries, and session records. The server completes overdue draws on startup through its scheduler and when the draws list is opened.

Entries are recorded on the site after Torn API-key sign-in. Players enter without sending items or currency. Winner announcements appear on the draw page. Prize delivery, if any, happens separately from the site.

Run `npm test` for the local integration checks. They use a simulated Torn API.
