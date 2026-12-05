# Torn Lucky Draw

A standalone Torn Lucky Draw app supporting free-entry draws and token-verified received-transfer campaigns. It retains the existing dark glass UI and the original free-entry flow. Transfer campaigns use official Torn received logs, a unique message token, a one-player entry rule, audience eligibility, deposit limits, prize tiers, entry thresholds and delayed result reveal. The site records transfers; it never holds or sends players’ assets.

## Database

The app uses the [LuckyDraw Supabase project](https://supabase.com/dashboard/project/qqbjuuxdktkbarcrzxjm). Apply the SQL files in `database/` in numeric order when setting up a new database, including `006_transfer_sync.sql` for verified transfer campaigns, `008_campaign_experience.sql` for campaign activity, favorites, notifications, pause history, and draw proof, `009_refund_confirmation_tokens.sql` for unique refund message tokens, `010_log_verified_refunds.sql` for recipient-log verification fields, and `011_refund_queue_timestamp.sql` for precise refund log scan boundaries, and `013_prize_delivery_tokens.sql` for unique host-only prize delivery tokens and recipient-log verification, `014_campaign_deletion_guard.sql` to prevent deletion of campaigns with participant or audit history, and `015_refund_reminders_and_escalation.sql` for idempotent refund reminders and follow-up timestamps. The creator migration leaves existing draws without a recorded creator. It stores campaigns, entries, sessions, and sign-in limits in a private schema. To register, players enter their Torn name, Torn ID, and API key. The server verifies that the name and ID match Torn’s API response and stores the verified identity. Returning players enter only an API key. Keys are discarded after verification. Players who previously signed in without registering must register once with the same Torn ID to keep their existing entries. Transfer campaigns require a server-side encryption secret. Torn API keys are encrypted using AES-256-GCM before storage in `torn_lucky_draw.api_credentials`; they are never returned to the browser or stored in plaintext. After adding the secret, existing hosts must sign out and sign in again so their keys can be encrypted and saved.

## Run the app

Use Node.js 24 or later and run `npm ci`. In the Supabase dashboard, open **Connect** and use the PostgreSQL session pooler connection string. Supply its database password through the hosting provider's secret settings or an untracked local environment. Set the following server environment variables.

| Variable | Value |
| --- | --- |
| `DRAW_DATABASE_URL` | LuckyDraw PostgreSQL connection string with its database password |
| `PUBLIC_ORIGIN` | Public HTTPS origin. Defaults to `http://localhost:3000` for local use on the default port |
| `LUCKY_DRAW_KEY_ENCRYPTION_SECRET` | Required for transfer campaigns. Generate a 32-byte key with `openssl rand -hex 32` and store it as a private hosting secret. Never commit it or share it. |
| `LUCKY_DRAW_ADMIN_IDS` | Optional comma-separated Torn player IDs allowed to use the audited winner-replacement action during the final 24 hours before reveal. Keep this list restricted. |\n| `CRON_SECRET` | Secret bearer token required by `/api/cron/transfer-sync` when invoking scheduled transfer and refund-log processing. |
| `PORT` | Server port, defaults to 3000 |

Start with `npm start`. A long-running Node process checks for due draws and also processes them when the list is requested. Serve the production app through HTTPS.

## Transfer campaign synchronization

No scheduled execution is configured on Vercel or GitHub Actions. Transfer campaigns are synchronized manually by the host using **Sync received transfers** on the campaign card. Each manual sync advances the Torn received-log scan, verifies newly found receipts, and attempts campaign finalization when the closing conditions are met. Hosts can pause and resume transfer campaigns; transfers received during a pause are flagged for refund using their receipt timestamps. Campaign cards and detail views show status, threshold progress, host history, favorites, and a public activity timeline. Participants receive in-app notifications for verified entries, refund actions, and campaign cancellation. Cancelling a campaign notifies registered participants found through entries, enrollments, submissions, and received-transfer logs; the cancellation is also recorded in the public campaign timeline. The host receives a count of queued refunds and notified participants. Participants can open the campaign directly from the notification and see their own refund status, including the verification time and Torn log ID once confirmed. Winner selection uses a cryptographically random seed with a SHA-256 commitment stored at draw time; the seed is withheld until the result reveal so the draw can be independently audited. Hosts should run another sync whenever they want to check for new transfers or advance a campaign toward completion. On a self-hosted long-running Node server, the existing background worker remains active; Vercel serverless deployments do not run a persistent background worker.

Free draws are entered on the site after Torn API-key sign-in. For a transfer campaign, participants must enroll before sending the transfer; the host's key must have access to Torn item data and received money/item logs. Only messages containing the exact campaign token are considered. Transfers are matched to the selected entry asset and amount rule, duplicates and invalid transfers are placed in the host's refund queue, and qualifying transfers are counted. Audience restrictions that require a sender's own Torn profile or faction data remain pending until that player signs in with a valid key; the host can exclude unresolved receipts and queue refunds. Once the entry threshold is reached, the campaign closing date is set. After closing, further manual syncs complete log coverage, select and store distinct winners, and keep them sealed until the configured reveal time. Hosts can cancel campaigns; cancellation keeps the campaign and its audit trail visible and queues refunds for received entry assets. A campaign with entries, enrollments, receipts, winners, refund tasks, reports, or other participant/audit activity cannot be hard-deleted, including through direct database deletion. Each winner receives a unique host-visible `PR-` prize token after the draw; the host sends the exact prize manually in Torn and includes that token in the transfer message. The app checks the winner’s own incoming Torn logs and marks delivery complete only when the token, host player ID, prize type, and exact quantity match. There is no host "mark sent" action or winner confirmation button. Each refund task similarly has a unique host-visible `RF-` token. The host sends the exact assets manually in Torn and includes that token in the transfer message. The app then checks the recipient's own incoming Torn logs and marks the refund received only when the token, host player ID, asset type, and exact quantities all match. There is no participant confirmation button and the host cannot manually mark a refund as received. Recipients must have a registered account and a securely stored Torn API key with access to incoming money/item logs; if their key is unavailable, verification remains pending. Refunds still awaiting verification after 24 hours trigger one in-app reminder to the host; after 72 hours, a registered recipient receives one follow-up notification. These are age-based follow-ups, not proof that a refund was or was not sent: only a matching incoming Torn log verifies completion. A self-hosted Node server checks pending refunds every 60 seconds. On serverless hosting, the `Verify Torn refunds` GitHub Actions workflow calls `/api/cron/transfer-sync` every five minutes. Configure the repository Actions secrets `LUCKY_DRAW_CRON_URL` (the full production URL ending in `/api/cron/transfer-sync`) and `CRON_SECRET`; configure the same `CRON_SECRET` in the hosting environment. The endpoint processes transfer campaigns, refund verification, refund reminders and 72-hour participant follow-ups, and prize-delivery verification. The workflow can also be started manually. All asset movement and refunds are manual in Torn; the app never transfers assets.

Run `npm test` for integration checks with embedded PostgreSQL and a simulated Torn API.

## Deploy on Vercel

Import the repository with the **Other** framework preset. Add the production environment variables above in Vercel, including the current LuckyDraw connection string. Use the public site origin for `PUBLIC_ORIGIN` if the site uses a custom domain. Redeploy after changing variables. The static page loads independently, and a Node.js Function handles the API. No Vercel Cron Job is declared, so Hobby plan cron restrictions will not block the build.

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
