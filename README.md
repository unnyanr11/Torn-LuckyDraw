# Torn Lucky Draw

A standalone Torn Lucky Draw app supporting free-entry draws and token-verified received-transfer campaigns. It retains the existing dark glass UI and the original free-entry flow. Transfer campaigns use official Torn received logs, a unique message token, a one-player entry rule, audience eligibility, deposit limits, prize tiers, entry thresholds and delayed result reveal. The site records transfers; it never holds or sends players’ assets.

## Database

The app uses the [LuckyDraw Supabase project](https://supabase.com/dashboard/project/qqbjuuxdktkbarcrzxjm). Apply the SQL files in `database/` in numeric order when setting up a new database, including `006_transfer_sync.sql` for verified transfer campaigns. The creator migration leaves existing draws without a recorded creator. It stores campaigns, entries, sessions, and sign-in limits in a private schema. To register, players enter their Torn name, Torn ID, and API key. The server verifies that the name and ID match Torn’s API response and stores the verified identity. Returning players enter only an API key. Keys are discarded after verification. Players who previously signed in without registering must register once with the same Torn ID to keep their existing entries. Transfer campaigns require a server-side encryption secret. Torn API keys are encrypted using AES-256-GCM before storage in `torn_lucky_draw.api_credentials`; they are never returned to the browser or stored in plaintext. After adding the secret, existing hosts must sign out and sign in again so their keys can be encrypted and saved.

## Run the app

Use Node.js 24 or later and run `npm ci`. In the Supabase dashboard, open **Connect** and use the PostgreSQL session pooler connection string. Supply its database password through the hosting provider's secret settings or an untracked local environment. Set the following server environment variables.

| Variable | Value |
| --- | --- |
| `DRAW_DATABASE_URL` | LuckyDraw PostgreSQL connection string with its database password |
| `PUBLIC_ORIGIN` | Public HTTPS origin. Defaults to `http://localhost:3000` for local use on the default port |
| `LUCKY_DRAW_KEY_ENCRYPTION_SECRET` | Required for transfer campaigns. Generate a 32-byte key with `openssl rand -hex 32` and store it as a private hosting secret. Never commit it or share it. |
| `LUCKY_DRAW_ADMIN_IDS` | Optional comma-separated Torn player IDs allowed to use the audited winner-replacement action during the final 24 hours before reveal. Keep this list restricted. |
| `CRON_SECRET` | Required by the scheduled transfer-sync endpoint. Set a long random secret and keep it private. |
| `PORT` | Server port, defaults to 3000 |

Start with `npm start`. A long-running Node process checks for due draws and also processes them when the list is requested. Serve the production app through HTTPS.

## Transfer campaign scheduling

Vercel Hobby permits only daily Cron Jobs, so the app deliberately does not declare a Vercel cron in `vercel.json`. The GitHub Actions workflow `.github/workflows/transfer-sync.yml` calls the protected endpoint every five minutes instead. Configure these in the GitHub repository:

- **Actions secret** `CRON_SECRET`: the same long random value configured in Vercel.
- **Actions variable** `LUCKY_DRAW_CRON_URL`: the full public origin, for example `https://your-production-domain.vercel.app` (no trailing slash).

The scheduled workflow runs from the repository's default branch. GitHub scheduled workflows are best-effort and may be delayed during high load; five minutes is the configured interval, not a hard real-time guarantee. The endpoint processes one eligible transfer campaign per invocation, so large campaign backlogs may take multiple runs. A self-hosted long-running Node process continues to run its own worker every minute. Hosts can also trigger a manual sync from a campaign card.

Free draws are entered on the site after Torn API-key sign-in. For a transfer campaign, participants must enroll before sending the transfer; the host's key must have access to Torn item data and received money/item logs. The host can use **Sync received transfers** on the campaign card to scan official receive logs; only messages containing the exact campaign token are considered. Transfers are matched to the selected entry asset and amount rule, duplicates and invalid transfers are placed in the host's refund queue, and qualifying transfers are counted. Audience restrictions that require a sender's own Torn profile or faction data remain pending until that player signs in with a valid key; the host can exclude unresolved receipts and queue refunds. Once the entry threshold is reached, the campaign closing date is set. After closing, the worker completes log coverage, selects and stores distinct winners, and keeps them sealed until the configured reveal time. Hosts can cancel campaigns, record refunds and mark prizes sent; winners can confirm receipt. All asset movement and refunds are manual in Torn; the app never transfers assets.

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
