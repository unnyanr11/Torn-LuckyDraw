# Torn Lucky Draw

A standalone free-entry adaptation of Torn Helper's Lucky Draw. One verified Torn player gets one entry per draw. Any verified player can create a draw and set its closing time. Creators can enter other draws. After closing, the server randomly selects and publishes one winner. A draw with zero entries closes without a winner.

## Database

The app uses the [LuckyDraw Supabase project](https://supabase.com/dashboard/project/qqbjuuxdktkbarcrzxjm). Apply the SQL files in `database/` in numeric order when setting up a new database. The creator migration leaves existing draws without a recorded creator. It stores campaigns, entries, sessions, and sign-in limits in a private schema. To register, players enter their Torn name, Torn ID, and API key. The server verifies that the name and ID match Torn’s API response and stores the verified identity. Returning players enter only an API key. Keys are discarded after verification. Players who previously signed in without registering must register once with the same Torn ID to keep their existing entries.

## Run the app

Use Node.js 24 or later and run `npm ci`. In the Supabase dashboard, open **Connect** and use the PostgreSQL session pooler connection string. Supply its database password through the hosting provider's secret settings or an untracked local environment. Set the following server environment variables.

| Variable | Value |
| --- | --- |
| `DRAW_DATABASE_URL` | LuckyDraw PostgreSQL connection string with its database password |
| `PUBLIC_ORIGIN` | Public HTTPS origin. Defaults to `http://localhost:3000` for local use on the default port |
| `PORT` | Server port, defaults to 3000 |

Start with `npm start`. A long-running Node process checks for due draws and also processes them when the list is requested. Serve the production app through HTTPS.

Entries are recorded on the site after Torn API-key sign-in. Players enter without sending items or currency. Prize delivery, if any, happens separately from the site.

Run `npm test` for integration checks with embedded PostgreSQL and a simulated Torn API.

## Deploy on Vercel

Import the repository with the **Other** framework preset. Add the same production environment variables above in Vercel, including the current LuckyDraw connection string. Use the public site origin for `PUBLIC_ORIGIN` if the site uses a custom domain. Redeploy after changing variables. The static page loads independently, and a Node.js Function handles the API. On Vercel, draws are finalized when someone loads the draws list after the closing time.


## Review reports

Verified players can report a draw privately. A player can submit one report per draw. The draw creator cannot read reports through the app.

Review reports in the LuckyDraw Supabase SQL Editor. Unreviewed reports are listed first.

```sql
SELECT r.campaign_id, c.title, c.creator_id, r.reporter_id,
       r.details, r.created_at, r.reviewed_at
FROM torn_lucky_draw.draw_reports r
JOIN torn_lucky_draw.campaigns c ON c.id = r.campaign_id
ORDER BY r.reviewed_at NULLS FIRST, r.created_at DESC;
```

After reviewing, set `reviewed_at` to `now()` for that report's campaign and reporter IDs. A report is a flag for review. The app does not automatically remove a draw or take action in Torn.
