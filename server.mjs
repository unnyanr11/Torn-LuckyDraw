import { createServer } from 'node:http';
import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { tornGet } from './torn.mjs';
import { decryptTornKey, encryptTornKey } from './lucky-draw-credentials.mjs';
import { checkCampaignEligibility, syncCampaignPage, syncMediatorPrizeDeposit } from './lucky-draw-sync.mjs';
import { refundReceivedLogs, prizeReceivedLogs, receivedLogTypeIds, nextReceivedLogParameters } from './lucky-draw-logs.mjs';
import { finalizeTransferCampaign } from './lucky-draw-engine.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const expiry = 12 * 60 * 60 * 1000;
const loadAssets = () => new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/campaign', ['index.html', 'text/html; charset=utf-8']],
  ['/host', ['index.html', 'text/html; charset=utf-8']],
  ['/app.mjs', ['app.mjs', 'text/javascript; charset=utf-8']],
  ['/motion.mjs', ['motion.mjs', 'text/javascript; charset=utf-8']],
  ['/draw-invitation.mjs', ['draw-invitation.mjs', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
].map(([route, [name, type]]) => [route, [readFileSync(new URL('./public/' + name, import.meta.url)), type]]));

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function readJson(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw new RequestError(415, 'Send JSON.');
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 8192) throw new RequestError(413, 'Request is too large.');
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks));
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch {}
  throw new RequestError(400, 'Invalid JSON.');
}

async function readBinary(req, limit) {
  const declared = Number(req.headers['content-length'] ?? 0);
  if (declared > limit) throw new RequestError(413, 'Evidence files must be 8 MB or smaller.');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new RequestError(413, 'Evidence files must be 8 MB or smaller.');
    chunks.push(chunk);
  }
  if (!size) throw new RequestError(400, 'Choose a file to upload.');
  return Buffer.concat(chunks, size);
}

function evidenceFileType(type, bytes) {
  if (type === 'application/pdf') return bytes.subarray(0, 5).toString('ascii') === '%PDF-';
  if (type === 'image/jpeg') return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (type === 'image/png') return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (type === 'image/webp') return bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP';
  return false;
}

const evidenceExtension = Object.freeze({
  'application/pdf': 'pdf',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
});

export async function verifyTornIdentity(key, fetcher = fetch) {
  if (typeof key !== 'string' || !/^[A-Za-z0-9]{16}$/.test(key)) {
    throw new RequestError(400, 'Enter a valid 16-character Torn API key.');
  }
  const [identity, info] = await Promise.all([
    tornGet('/user/basic', key, fetcher),
    tornGet('/key/info', key, fetcher),
  ]);
  const basic = identity.profile ?? identity.basic;
  const id = Number(basic?.id);
  const name = basic?.name;
  if (!Number.isSafeInteger(id) || id <= 0 || id !== Number(info.info?.user?.id) ||
      typeof name !== 'string' || !name.trim() || name.length > 100 ||
      !['Minimal Access', 'Limited Access', 'Full Access', 'Custom'].includes(info.info?.access?.type)) {
    throw new RequestError(401, 'Use a Torn key that verifies your player identity.');
  }
  return { id, name };
}

export function createRequestHandler({ database: db, origin, verify = verifyTornIdentity, serveAssets = false, credentialSecret = process.env.LUCKY_DRAW_KEY_ENCRYPTION_SECRET, torn = tornGet, storageBaseUrl = process.env.SUPABASE_URL ?? 'https://qqbjuuxdktkbarcrzxjm.supabase.co', storageSecretKey = process.env.SUPABASE_SECRET_KEY ?? process.env.SUPABASE_SERVICE_ROLE_KEY, storageFetch = fetch }) {
  const assets = serveAssets ? loadAssets() : new Map();
  const cookie = 'Path=/; HttpOnly; SameSite=Strict' + (origin.startsWith('https:') ? '; Secure' : '');
  // The mediator account is also the platform owner and permanent administrator.
  // LUCKY_DRAW_ADMIN_IDS may grant additional, explicitly configured admin access.
  const adminIds = new Set(['4317919', ...String(process.env.LUCKY_DRAW_ADMIN_IDS ?? '').split(',').map(value => value.trim()).filter(value => /^\d+$/.test(value))]);

  async function processDue(now = Date.now()) {
    await db.transaction(async tx => {
      const { rows: due } = await tx.query(
        "SELECT id FROM torn_lucky_draw.campaigns WHERE entry_mode = 'free' AND drawn_at IS NULL AND closes_at <= $1 ORDER BY closes_at, id LIMIT 25 FOR UPDATE SKIP LOCKED",
        [now],
      );
      for (const { id } of due) {
        const { rows: players } = await tx.query(
          'SELECT player_id, player_name FROM torn_lucky_draw.entries WHERE campaign_id = $1', [id],
        );
        const winner = players.length ? players[randomInt(players.length)] : null;
        await tx.query(
          'UPDATE torn_lucky_draw.campaigns SET drawn_at = $1, winner_id = $2, winner_name = $3 WHERE id = $4',
          [now, winner?.player_id ?? null, winner?.player_name ?? null, id],
        );
      }
    });
  }

  async function processTransferCampaigns(now = Date.now()) {
    if (!credentialSecret) return;
    const { rows } = await db.query(`
      SELECT c.id, s.owner_player_id
        FROM torn_lucky_draw.campaigns c
        JOIN torn_lucky_draw.sync_state s ON s.campaign_id = c.id
       WHERE c.entry_mode = 'transfer' AND c.drawn_at IS NULL AND c.cancelled_at IS NULL
         AND (s.last_sync_at IS NULL OR s.last_sync_at <= $1)
       ORDER BY c.closes_at NULLS FIRST, c.id
       LIMIT 10
    `, [now - 60000]);
    for (const campaign of rows) {
      try {
        await syncCampaignPage({
          database: db, campaignId: campaign.id, ownerId: campaign.owner_player_id,
          credentialSecret, torn, now,
        });
        await finalizeTransferCampaign(db, campaign.id, now);
      } catch (error) {
        const message = String(error?.message ?? 'Unknown transfer sync error').slice(0, 500);
        await db.query(
          'UPDATE torn_lucky_draw.sync_state SET last_error = $2 WHERE campaign_id = $1',
          [campaign.id, message],
        ).catch(() => {});
        console.error('Transfer campaign sync failed', { campaignId: campaign.id, message });
      }
    }
  }

  async function processMediatorPrizeDeposits(now = Date.now()) {
    if (!credentialSecret) return { checked: 0, ready: 0, reviewRequired: 0, waiting: 0 };
    const { rows } = await db.query(`
      SELECT c.id
        FROM torn_lucky_draw.campaigns c
        JOIN torn_lucky_draw.mediator_sync_state s ON s.campaign_id = c.id
       WHERE c.mediator_prize_status = 'awaiting_deposit'
         AND (s.last_sync_at IS NULL OR s.last_sync_at <= $1)
       ORDER BY c.created_at, c.id LIMIT 10
    `, [now - 60000]);
    let ready = 0, reviewRequired = 0, waiting = 0;
    for (const campaign of rows) {
      try {
        const result = await syncMediatorPrizeDeposit({
          database: db, campaignId: campaign.id, mediatorId: 4317919,
          credentialSecret, torn, now,
        });
        if (result.status === 'ready') ready++;
        else if (result.status === 'review_required') reviewRequired++;
        else waiting++;
      } catch (error) {
        waiting++;
        const message = String(error?.message ?? 'Unknown mediator deposit sync error').slice(0, 500);
        await db.query(
          'UPDATE torn_lucky_draw.mediator_sync_state SET last_error = $2 WHERE campaign_id = $1',
          [campaign.id, message],
        ).catch(() => {});
        console.error('Mediator prize deposit sync failed', { campaignId: campaign.id, message });
      }
    }
    return { checked: rows.length, ready, reviewRequired, waiting };
  }

  async function processRefundVerifications(now = Date.now()) {
    if (!credentialSecret) return { checked: 0, verified: 0, waiting: 0 };
    const { rows: tasks } = await db.query(`
      SELECT r.campaign_id, r.log_id, r.sender_player_id, r.kind, r.assets,
             r.refund_token, r.refund_queued_at, c.creator_id, coalesce(r.refund_from_player_id, c.creator_id) AS refund_from_player_id, a.encrypted_key
        FROM torn_lucky_draw.refund_tasks r
        JOIN torn_lucky_draw.campaigns c ON c.id = r.campaign_id
        LEFT JOIN torn_lucky_draw.api_credentials a ON a.player_id = r.sender_player_id
       WHERE r.refund_verified_at IS NULL
       ORDER BY r.campaign_id, r.log_id LIMIT 20
    `);
    let checked = 0, verified = 0, waiting = 0;
    const sameAssets = (left, right) => {
      const normalize = values => (Array.isArray(values) ? values : [])
        .map(value => ({ item_id: value.item_id == null ? null : Number(value.item_id), quantity: Number(value.quantity) }))
        .sort((a, b) => Number(a.item_id ?? 0) - Number(b.item_id ?? 0) || a.quantity - b.quantity);
      return JSON.stringify(normalize(left)) === JSON.stringify(normalize(right));
    };
    for (const task of tasks) {
      if (!task.encrypted_key) { waiting++; continue; }
      checked++;
      try {
        const key = decryptTornKey(task.encrypted_key, credentialSecret);
        const types = receivedLogTypeIds(await torn('/torn/logtypes', key));
        let parameters = { from: String(Math.max(0, Math.floor(Number(task.refund_queued_at ?? now - 90 * 86400000) / 1000) - 300)), to: String(Math.floor(now / 1000)), limit: '100', log: types };
        let match = null;
        for (let page = 0; page < 10; page++) {
          const payload = await torn('/user/log?' + new URLSearchParams(parameters).toString(), key);
          const events = refundReceivedLogs(payload, task.refund_token);
          match = events.find(event => Number(event.sender) === Number(task.refund_from_player_id) &&
            event.kind === task.kind && event.timestamp * 1000 >= Number(task.refund_queued_at ?? 0) - 300000 &&
            sameAssets(event.assets, task.assets)) ?? null;
          if (match) break;
          const next = nextReceivedLogParameters(payload, parameters);
          if (next === null) break;
          parameters = { ...next, log: types };
        }
        if (!match) continue;
        await db.transaction(async tx => {
          const { rows: [updated] } = await tx.query(`
            UPDATE torn_lucky_draw.refund_tasks
               SET refund_verified_at = $3, refund_received_log_id = $4
             WHERE campaign_id = $1 AND log_id = $2 AND refund_verified_at IS NULL
             RETURNING campaign_id, sender_player_id
          `, [task.campaign_id, task.log_id, match.timestamp * 1000, match.id]);
          if (!updated) return;
          await tx.query(
            'INSERT INTO torn_lucky_draw.notifications (id, player_id, campaign_id, event_type, title, message, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (player_id, campaign_id, event_type) DO NOTHING',
            [randomUUID(), task.sender_player_id, task.campaign_id, 'refund_received_' + task.log_id, 'Refund verified',
              'Your refund was verified against your incoming Torn transfer log.', now],
          );
          await tx.query(
            'INSERT INTO torn_lucky_draw.campaign_events (campaign_id, actor_player_id, event_type, visibility, payload, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
            [task.campaign_id, task.sender_player_id, 'refund_verified', 'host',
              JSON.stringify({ playerId: task.sender_player_id, logId: task.log_id, receivedLogId: match.id }), now],
          );
        });
        verified++;
      } catch (error) {
        waiting++;
        console.error('Refund log verification failed', { campaignId: task.campaign_id,
          receiptLogId: task.log_id, message: String(error?.message ?? error).slice(0, 300) });
      }
    }
    return { checked, verified, waiting };
  }


  async function processRefundReminders(now = Date.now()) {
    const reminderAfter = 24 * 60 * 60 * 1000;
    const escalationAfter = 72 * 60 * 60 * 1000;
    const { rows: tasks } = await db.query(`
      SELECT r.campaign_id, r.log_id, r.sender_player_id, r.refund_queued_at,
             r.refund_reminder_sent_at, r.refund_escalated_at,
             c.creator_id, coalesce(r.refund_from_player_id, c.creator_id) AS refund_from_player_id,
             refund_from.player_name AS refund_from_name, recipient.player_id AS registered_recipient
        FROM torn_lucky_draw.refund_tasks r
        JOIN torn_lucky_draw.campaigns c ON c.id = r.campaign_id
        LEFT JOIN torn_lucky_draw.accounts refund_from ON refund_from.player_id = coalesce(r.refund_from_player_id, c.creator_id)
        LEFT JOIN torn_lucky_draw.accounts recipient ON recipient.player_id = r.sender_player_id
       WHERE r.refund_verified_at IS NULL
         AND r.refund_queued_at <= $1
         AND (r.refund_reminder_sent_at IS NULL OR
              (r.refund_queued_at <= $2 AND r.refund_escalated_at IS NULL AND recipient.player_id IS NOT NULL))
       ORDER BY r.refund_queued_at, r.campaign_id, r.log_id
       LIMIT 50
    `, [now - reminderAfter, now - escalationAfter]);
    let reminded = 0, escalated = 0;
    for (const task of tasks) {
      await db.transaction(async tx => {
        if (task.refund_reminder_sent_at == null) {
          const { rows: [updated] } = await tx.query(`
            UPDATE torn_lucky_draw.refund_tasks
               SET refund_reminder_sent_at = $3
             WHERE campaign_id = $1 AND log_id = $2
               AND refund_verified_at IS NULL AND refund_reminder_sent_at IS NULL
             RETURNING campaign_id
          `, [task.campaign_id, task.log_id, now]);
          if (updated && task.refund_from_player_id) {
            await tx.query(
              'INSERT INTO torn_lucky_draw.notifications (id, player_id, campaign_id, event_type, title, message, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (player_id, campaign_id, event_type) DO NOTHING',
              [randomUUID(), task.refund_from_player_id, task.campaign_id, 'refund_reminder_' + task.log_id,
                'Refund still pending',
                'A refund has been waiting for more than 24 hours. Send the exact assets in Torn with its RF- token. Completion is recorded only after the recipient’s incoming Torn log verifies it.',
                now],
            );
            await tx.query(
              'INSERT INTO torn_lucky_draw.campaign_events (campaign_id, actor_player_id, event_type, visibility, payload, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
              [task.campaign_id, task.refund_from_player_id, 'refund_reminder_sent', 'host',
                JSON.stringify({ playerId: task.sender_player_id, logId: task.log_id, ageHours: Math.floor((now - Number(task.refund_queued_at)) / 3600000) }), now],
            );
            reminded++;
          }
        }
        if (task.refund_escalated_at == null && task.registered_recipient != null &&
            now - Number(task.refund_queued_at) >= escalationAfter) {
          const { rows: [updated] } = await tx.query(`
            UPDATE torn_lucky_draw.refund_tasks
               SET refund_escalated_at = $3
             WHERE campaign_id = $1 AND log_id = $2
               AND refund_verified_at IS NULL AND refund_escalated_at IS NULL
             RETURNING campaign_id
          `, [task.campaign_id, task.log_id, now]);
          if (updated) {
            await tx.query(
              'INSERT INTO torn_lucky_draw.notifications (id, player_id, campaign_id, event_type, title, message, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (player_id, campaign_id, event_type) DO NOTHING',
              [randomUUID(), task.sender_player_id, task.campaign_id, 'refund_followup_' + task.log_id,
                'Refund follow-up',
                'Your refund is still awaiting Torn log verification after 72 hours. Check the campaign for its current status. An unverified status does not prove whether a transfer was sent; the app can confirm it only from your incoming Torn logs.',
                now],
            );
            await tx.query(
              'INSERT INTO torn_lucky_draw.campaign_events (campaign_id, actor_player_id, event_type, visibility, payload, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
              [task.campaign_id, task.refund_from_player_id, 'refund_followup_sent', 'host',
                JSON.stringify({ playerId: task.sender_player_id, logId: task.log_id, ageHours: Math.floor((now - Number(task.refund_queued_at)) / 3600000) }), now],
            );
            escalated++;
          }
        }
      });
    }
    return { reminded, escalated };
  }

  async function processPrizeVerifications(now = Date.now()) {
    if (!credentialSecret) return { checked: 0, verified: 0, waiting: 0 };
    const { rows: tasks } = await db.query(`
      SELECT w.campaign_id, w.prize_rank, w.player_id, w.prize_item, w.quantity,
             w.prize_token, c.creator_id, c.drawn_at,
             CASE WHEN c.mediator_enabled AND lower(w.prize_item) <> 'cash' THEN c.mediator_player_id ELSE c.creator_id END AS prize_sender_id,
             winner_key.encrypted_key AS winner_key, sender_key.encrypted_key AS sender_key
        FROM torn_lucky_draw.winners w
        JOIN torn_lucky_draw.campaigns c ON c.id = w.campaign_id
        LEFT JOIN torn_lucky_draw.api_credentials winner_key ON winner_key.player_id = w.player_id
        LEFT JOIN torn_lucky_draw.api_credentials sender_key
          ON sender_key.player_id = CASE WHEN c.mediator_enabled AND lower(w.prize_item) <> 'cash' THEN c.mediator_player_id ELSE c.creator_id END
       WHERE w.prize_verified_at IS NULL AND c.reveal_at IS NOT NULL AND c.reveal_at <= $1
       ORDER BY w.campaign_id, w.prize_rank LIMIT 20
    `, [now]);
    let checked = 0, verified = 0, waiting = 0;
    const sameAssets = (left, right) => {
      const normalize = values => (Array.isArray(values) ? values : [])
        .map(value => ({ item_id: value.item_id == null ? null : Number(value.item_id), quantity: Number(value.quantity) }))
        .sort((a, b) => Number(a.item_id ?? 0) - Number(b.item_id ?? 0) || a.quantity - b.quantity);
      return JSON.stringify(normalize(left)) === JSON.stringify(normalize(right));
    };
    for (const task of tasks) {
      if (!task.winner_key || !task.sender_key) { waiting++; continue; }
      checked++;
      try {
        const winnerKey = decryptTornKey(task.winner_key, credentialSecret);
        const senderKey = decryptTornKey(task.sender_key, credentialSecret);
        let expectedKind = 'cash';
        let expectedAssets = [{ quantity: Number(task.quantity) }];
        if (String(task.prize_item).trim().toLowerCase() !== 'cash') {
          const catalogue = await torn('/torn/items', senderKey);
          const items = Array.isArray(catalogue.items) ? catalogue.items : Object.values(catalogue.items ?? {});
          const item = items.find(value => String(value?.name ?? '').trim().toLowerCase() === String(task.prize_item).trim().toLowerCase());
          if (!Number.isSafeInteger(Number(item?.id)) || Number(item.id) <= 0) throw new Error('Prize item is missing from Torn item catalogue.');
          expectedKind = 'item';
          expectedAssets = [{ item_id: Number(item.id), quantity: Number(task.quantity) }];
        }
        const types = receivedLogTypeIds(await torn('/torn/logtypes', winnerKey));
        let parameters = {
          from: String(Math.max(0, Math.floor(Number(task.drawn_at ?? now - 90 * 86400000) / 1000) - 300)),
          to: String(Math.floor(now / 1000)), limit: '100', log: types,
        };
        let match = null;
        for (let page = 0; page < 10; page++) {
          const payload = await torn('/user/log?' + new URLSearchParams(parameters).toString(), winnerKey);
          const events = prizeReceivedLogs(payload, task.prize_token);
          match = events.find(event => Number(event.sender) === Number(task.prize_sender_id) &&
            event.kind === expectedKind && event.timestamp * 1000 >= Number(task.drawn_at ?? 0) - 300000 &&
            sameAssets(event.assets, expectedAssets)) ?? null;
          if (match) break;
          const next = nextReceivedLogParameters(payload, parameters);
          if (next === null) break;
          parameters = { ...next, log: types };
        }
        if (!match) continue;
        await db.transaction(async tx => {
          const { rows: [updated] } = await tx.query(`
            UPDATE torn_lucky_draw.winners
               SET prize_verified_at = $3, prize_received_log_id = $4
             WHERE campaign_id = $1 AND prize_rank = $2 AND prize_verified_at IS NULL
             RETURNING campaign_id, player_id
          `, [task.campaign_id, task.prize_rank, match.timestamp * 1000, match.id]);
          if (!updated) return;
          await tx.query(
            'INSERT INTO torn_lucky_draw.notifications (id, player_id, campaign_id, event_type, title, message, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (player_id, campaign_id, event_type) DO NOTHING',
            [randomUUID(), task.player_id, task.campaign_id, 'prize_received_' + task.prize_rank, 'Prize delivery verified',
              'Your incoming Torn transfer log verified delivery of your campaign prize.', now],
          );
          await tx.query(
            'INSERT INTO torn_lucky_draw.campaign_events (campaign_id, actor_player_id, event_type, visibility, payload, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
            [task.campaign_id, task.prize_sender_id, 'prize_verified', 'host',
              JSON.stringify({ playerId: task.player_id, prizeRank: task.prize_rank, receivedLogId: match.id }), now],
          );
        });
        verified++;
      } catch (error) {
        waiting++;
        console.error('Prize log verification failed', { campaignId: task.campaign_id, prizeRank: task.prize_rank,
          message: String(error?.message ?? error).slice(0, 300) });
      }
    }
    return { checked, verified, waiting };
  }

  const handler = async (req, res) => {
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };

    let stage = 'routing';
    try {
      const url = new URL(req.url, origin);
      const { pathname } = url;
      if (req.method === 'GET' && assets.has(pathname)) {
        const [body, type] = assets.get(pathname);
        res.writeHead(200, { 'Content-Type': type });
        return res.end(body);
      }
      if (req.method === 'POST' && req.headers.origin !== origin) {
        throw new RequestError(403, 'Open the draw website to make this request.');
      }
      const now = Date.now();
      const token = /(?:^|;\s*)draw_session=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1];
      const tokenHash = token ? digest(token) : null;
      stage = 'session_lookup';
      const viewer = tokenHash ? (await db.query(
        'SELECT player_id::double precision AS id, player_name AS name FROM torn_lucky_draw.sessions s WHERE token_hash = $1 AND expires_at > $2 AND EXISTS (SELECT 1 FROM torn_lucky_draw.accounts a WHERE a.player_id = s.player_id)',
        [tokenHash, now],
      )).rows[0] ?? null : null;

      if (req.method === 'GET' && pathname === '/api/health') {
        stage = 'health_check';
        const startedAt = Date.now();
        await db.query('SELECT 1');
        return send(200, { status: 'ok', database: 'reachable', timestamp: new Date(now).toISOString(), databaseLatencyMs: Date.now() - startedAt });
      }

      if (req.method === 'GET' && pathname === '/api/cron/transfer-sync') {
        const secret = process.env.CRON_SECRET;
        if (!secret || req.headers.authorization !== 'Bearer ' + secret) {
          throw new RequestError(401, 'Unauthorized scheduled task.');
        }
        stage = 'transfer_cron';
        await processTransferCampaigns(now);
        const mediatorDeposits = await processMediatorPrizeDeposits(now);
        const refunds = await processRefundVerifications(now);
        const reminders = await processRefundReminders(now);
        const prizes = await processPrizeVerifications(now);
        return send(200, { processed: true, mediatorDeposits, refunds, reminders, prizes });
      }

      if (req.method === 'GET' && pathname === '/api/admin/mediator/inventory-history') {
        stage = 'admin_mediator_history';
        if (!viewer || !adminIds.has(String(viewer.id))) throw new RequestError(403, 'Administrator access required.');
        const rawLimit = Number(url.searchParams.get('limit') ?? 50);
        const rawOffset = Number(url.searchParams.get('offset') ?? 0);
        const limit = Number.isInteger(rawLimit) ? Math.max(1, Math.min(100, rawLimit)) : 50;
        const offset = Number.isInteger(rawOffset) ? Math.max(0, Math.min(10000000, rawOffset)) : 0;
        const search = String(url.searchParams.get('q') ?? '').trim().slice(0, 120);
        const movementType = String(url.searchParams.get('type') ?? 'all');
        const allowedTypes = new Set(['all', 'received_entry', 'received_prize_deposit', 'reserved_for_winner', 'refund_awaiting_verification', 'refund_verified', 'prize_delivered']);
        if (!allowedTypes.has(movementType)) throw new RequestError(400, 'Invalid inventory movement type.');
        const values = [search ? '%' + search + '%' : '', movementType];
        const where = `
          ($1 = '' OR concat_ws(' ', movement.item_name, movement.item_id::text,
            movement.campaign_title, movement.campaign_id::text, account.player_name,
            movement.counterparty_player_id::text, movement.transaction_id,
            movement.source_transaction_id, movement.status, movement.details,
            movement.movement_type) ILIKE $1)
          AND ($2 = 'all' OR movement.movement_type = $2)
        `;
        const { rows: [count] } = await db.query(`
          SELECT count(*)::integer AS total
            FROM torn_lucky_draw.inventory_movements movement
            LEFT JOIN torn_lucky_draw.accounts account ON account.player_id = movement.counterparty_player_id
           WHERE ${where}
        `, values);
        const { rows } = await db.query(`
          SELECT movement.occurred_at, movement.movement_type, movement.item_id,
                 movement.item_name, movement.quantity, movement.campaign_id,
                 movement.campaign_title, movement.counterparty_player_id,
                 coalesce(account.player_name, 'Torn #' || movement.counterparty_player_id::text) AS counterparty_name,
                 movement.transaction_id, movement.source_transaction_id,
                 movement.status, movement.details
            FROM torn_lucky_draw.inventory_movements movement
            LEFT JOIN torn_lucky_draw.accounts account ON account.player_id = movement.counterparty_player_id
           WHERE ${where}
           ORDER BY movement.occurred_at DESC, movement.id DESC
           LIMIT $3 OFFSET $4
        `, [...values, limit, offset]);
        return send(200, { transactions: rows, total: count.total, limit, offset, hasMore: offset + rows.length < Number(count.total) });
      }

      if (req.method === 'GET' && pathname === '/api/admin/mediator/campaigns') {
        stage = 'admin_mediator';
        if (!viewer || !adminIds.has(String(viewer.id))) throw new RequestError(403, 'Administrator access required.');
        const { rows } = await db.query(`
          SELECT c.id, c.title, c.creator_id, host.player_name AS host_name,
                 c.entry_item, c.entry_item_id, c.mediator_player_id,
                 c.mediator_prize_status, c.mediator_prize_token,
                 c.mediator_prize_requirements, c.mediator_prize_deposited_at,
                 c.drawn_at, c.cancelled_at, c.closes_at,
                 sync.owner_player_id AS entry_log_owner_id, sync.checked_through AS entry_checked_through,
                 sync.last_error AS entry_sync_error,
                 ms.checked_through AS mediator_checked_through, ms.last_error AS mediator_sync_error,
                 (SELECT count(*)::integer FROM torn_lucky_draw.receipts r WHERE r.campaign_id = c.id) AS entry_receipts,
                 (SELECT coalesce(jsonb_agg(jsonb_build_object('item_id', inventory.item_id, 'quantity', inventory.quantity)), '[]'::jsonb)
                    FROM (
                      SELECT (entry_asset.value->>'item_id')::bigint AS item_id, sum((entry_asset.value->>'quantity')::bigint)::bigint AS quantity
                        FROM torn_lucky_draw.receipts r
                        CROSS JOIN LATERAL jsonb_array_elements(r.assets) AS entry_asset(value)
                       WHERE r.campaign_id = c.id AND r.kind = 'item' AND r.state = 'counted'
                       GROUP BY (entry_asset.value->>'item_id')::bigint
                    ) inventory) AS entry_inventory,
                 (SELECT count(*)::integer FROM torn_lucky_draw.mediator_deposits d WHERE d.campaign_id = c.id) AS prize_deposit_logs,
                 (SELECT coalesce(jsonb_agg(jsonb_build_object('item_id', inventory.item_id, 'quantity', inventory.quantity)), '[]'::jsonb)
                    FROM (
                      SELECT (deposit_asset.value->>'item_id')::bigint AS item_id, sum((deposit_asset.value->>'quantity')::bigint)::bigint AS quantity
                        FROM torn_lucky_draw.mediator_deposits d
                        CROSS JOIN LATERAL jsonb_array_elements(d.assets) AS deposit_asset(value)
                       WHERE d.campaign_id = c.id
                       GROUP BY (deposit_asset.value->>'item_id')::bigint
                    ) inventory) AS prize_deposit_inventory,
                 (SELECT count(*)::integer FROM torn_lucky_draw.refund_tasks r WHERE r.campaign_id = c.id AND r.refund_verified_at IS NULL AND coalesce(r.refund_from_player_id, c.creator_id) = 4317919) AS pending_mediator_refunds,
                 (SELECT count(*)::integer FROM torn_lucky_draw.winners w WHERE w.campaign_id = c.id AND lower(w.prize_item) <> 'cash' AND w.prize_verified_at IS NULL) AS pending_item_prizes
            FROM torn_lucky_draw.campaigns c
            LEFT JOIN torn_lucky_draw.accounts host ON host.player_id = c.creator_id
            LEFT JOIN torn_lucky_draw.sync_state sync ON sync.campaign_id = c.id
            LEFT JOIN torn_lucky_draw.mediator_sync_state ms ON ms.campaign_id = c.id
           WHERE c.mediator_enabled = true AND c.mediator_player_id = 4317919
           ORDER BY c.created_at DESC, c.id DESC LIMIT 100
        `);
        const { rows: [mediator] } = await db.query(
          'SELECT player_id, player_name, EXISTS(SELECT 1 FROM torn_lucky_draw.api_credentials WHERE player_id = 4317919) AS key_connected FROM torn_lucky_draw.accounts WHERE player_id = 4317919',
        );
        const { rows: poolAllocations } = await db.query(`
          SELECT a.campaign_id, c.title, c.creator_id, host.player_name AS host_name,
                 a.currency, a.total_entry_value, a.winner_distributed_value,
                 a.remaining_value, a.mediator_share_value, a.host_share_value,
                 a.distribution_percentage, a.calculated_at
            FROM torn_lucky_draw.pool_allocations a
            JOIN torn_lucky_draw.campaigns c ON c.id = a.campaign_id
            LEFT JOIN torn_lucky_draw.accounts host ON host.player_id = c.creator_id
           ORDER BY a.calculated_at DESC, a.campaign_id DESC LIMIT 100
        `);
        const { rows: inventoryLedger } = await db.query(`
          WITH movements AS (
            -- Count only verified, accepted item receipts held by the mediator.
            SELECT (asset.value->>'item_id')::bigint AS item_id,
                   coalesce(nullif(c.entry_item, ''), 'Item #' || (asset.value->>'item_id')) AS item_name,
                   sum((asset.value->>'quantity')::bigint)::bigint AS quantity,
                   'received'::text AS bucket
              FROM torn_lucky_draw.receipts r
              JOIN torn_lucky_draw.campaigns c ON c.id = r.campaign_id
              CROSS JOIN LATERAL jsonb_array_elements(r.assets) AS asset(value)
             WHERE c.mediator_enabled = true
               AND lower(coalesce(c.entry_item, '')) <> 'cash'
               AND r.kind = 'item' AND r.state = 'counted'
             GROUP BY asset.value, (asset.value->>'item_id')::bigint, asset.value->>'item_id', c.entry_item

            UNION ALL

            -- Fixed item prize deposits received directly by the mediator.
            SELECT (asset.value->>'item_id')::bigint AS item_id,
                   coalesce(requirement.value->>'item', 'Item #' || (asset.value->>'item_id')) AS item_name,
                   sum((asset.value->>'quantity')::bigint)::bigint AS quantity,
                   'received'::text AS bucket
              FROM torn_lucky_draw.mediator_deposits d
              JOIN torn_lucky_draw.campaigns c ON c.id = d.campaign_id
              CROSS JOIN LATERAL jsonb_array_elements(d.assets) AS asset(value)
              LEFT JOIN LATERAL (
                SELECT value
                  FROM jsonb_array_elements(c.mediator_prize_requirements) AS requirement(value)
                 WHERE (value->>'item_id')::bigint = (asset.value->>'item_id')::bigint
                 LIMIT 1
              ) requirement ON true
             WHERE c.mediator_enabled = true
             GROUP BY asset.value, (asset.value->>'item_id')::bigint, asset.value->>'item_id', requirement.value->>'item'

            UNION ALL

            -- Items committed to mediator-delivered prizes but not yet verified delivered.
            SELECT coalesce(
                     CASE WHEN lower(w.prize_item) = lower(c.entry_item) THEN c.entry_item_id END,
                     (SELECT (req.value->>'item_id')::bigint
                        FROM jsonb_array_elements(c.mediator_prize_requirements) AS req(value)
                       WHERE lower(req.value->>'item') = lower(w.prize_item)
                       LIMIT 1)
                   ) AS item_id,
                   w.prize_item AS item_name,
                   sum(w.quantity)::bigint AS quantity,
                   'reserved'::text AS bucket
              FROM torn_lucky_draw.winners w
              JOIN torn_lucky_draw.campaigns c ON c.id = w.campaign_id
             WHERE c.mediator_enabled = true
               AND lower(w.prize_item) <> 'cash'
               AND w.prize_verified_at IS NULL
               AND c.cancelled_at IS NULL
             GROUP BY 1, w.prize_item, c.entry_item, c.entry_item_id, c.mediator_prize_requirements
            HAVING coalesce(
                     CASE WHEN lower(w.prize_item) = lower(c.entry_item) THEN c.entry_item_id END,
                     (SELECT (req.value->>'item_id')::bigint
                        FROM jsonb_array_elements(c.mediator_prize_requirements) AS req(value)
                       WHERE lower(req.value->>'item') = lower(w.prize_item)
                       LIMIT 1)
                   ) IS NOT NULL

            UNION ALL

            -- Outgoing mediator refunds remain committed until recipient-side verification.
            SELECT (asset.value->>'item_id')::bigint AS item_id,
                   'Item #' || (asset.value->>'item_id') AS item_name,
                   sum((asset.value->>'quantity')::bigint)::bigint AS quantity,
                   CASE WHEN r.refund_verified_at IS NULL THEN 'awaiting_refund' ELSE 'verified_refunded' END AS bucket
              FROM torn_lucky_draw.refund_tasks r
              JOIN torn_lucky_draw.campaigns c ON c.id = r.campaign_id
              CROSS JOIN LATERAL jsonb_array_elements(r.assets) AS asset(value)
             WHERE r.kind = 'item'
               AND coalesce(r.refund_from_player_id, c.creator_id) = 4317919
             GROUP BY asset.value, (asset.value->>'item_id')::bigint, asset.value->>'item_id', r.refund_verified_at

            UNION ALL

            -- Completed item prize deliveries from the mediator account.
            SELECT coalesce(
                     CASE WHEN lower(w.prize_item) = lower(c.entry_item) THEN c.entry_item_id END,
                     (SELECT (req.value->>'item_id')::bigint
                        FROM jsonb_array_elements(c.mediator_prize_requirements) AS req(value)
                       WHERE lower(req.value->>'item') = lower(w.prize_item)
                       LIMIT 1)
                   ) AS item_id,
                   w.prize_item AS item_name,
                   sum(w.quantity)::bigint AS quantity,
                   'delivered'::text AS bucket
              FROM torn_lucky_draw.winners w
              JOIN torn_lucky_draw.campaigns c ON c.id = w.campaign_id
             WHERE c.mediator_enabled = true
               AND lower(w.prize_item) <> 'cash'
               AND w.prize_verified_at IS NOT NULL
             GROUP BY 1, w.prize_item, c.entry_item, c.entry_item_id, c.mediator_prize_requirements
            HAVING coalesce(
                     CASE WHEN lower(w.prize_item) = lower(c.entry_item) THEN c.entry_item_id END,
                     (SELECT (req.value->>'item_id')::bigint
                        FROM jsonb_array_elements(c.mediator_prize_requirements) AS req(value)
                       WHERE lower(req.value->>'item') = lower(w.prize_item)
                       LIMIT 1)
                   ) IS NOT NULL
          )
          SELECT item_id,
                 coalesce(max(item_name), 'Item #' || item_id::text) AS item_name,
                 coalesce(sum(quantity) FILTER (WHERE bucket = 'received'), 0)::bigint AS received_quantity,
                 coalesce(sum(quantity) FILTER (WHERE bucket = 'reserved'), 0)::bigint AS reserved_quantity,
                 coalesce(sum(quantity) FILTER (WHERE bucket = 'awaiting_refund'), 0)::bigint AS awaiting_refund_quantity,
                 coalesce(sum(quantity) FILTER (WHERE bucket = 'verified_refunded'), 0)::bigint AS verified_refunded_quantity,
                 coalesce(sum(quantity) FILTER (WHERE bucket = 'delivered'), 0)::bigint AS delivered_quantity,
                 (coalesce(sum(quantity) FILTER (WHERE bucket = 'received'), 0)
                  - coalesce(sum(quantity) FILTER (WHERE bucket = 'reserved'), 0)
                  - coalesce(sum(quantity) FILTER (WHERE bucket = 'awaiting_refund'), 0)
                  - coalesce(sum(quantity) FILTER (WHERE bucket = 'verified_refunded'), 0)
                  - coalesce(sum(quantity) FILTER (WHERE bucket = 'delivered'), 0))::bigint AS remaining_quantity
            FROM movements
           WHERE item_id IS NOT NULL
           GROUP BY item_id
           ORDER BY item_name, item_id
        `);
        const { rows: [inventoryReconciliation] } = await db.query(`
          WITH expected AS (
            SELECT 'entry:' || r.campaign_id::text || ':' || r.log_id || ':' || (asset.value->>'item_id') AS movement_key,
                   'incoming'::text AS category
              FROM torn_lucky_draw.receipts r
              JOIN torn_lucky_draw.campaigns c ON c.id = r.campaign_id
              CROSS JOIN LATERAL jsonb_array_elements(r.assets) asset(value)
             WHERE c.mediator_enabled = true AND lower(coalesce(c.entry_item, '')) <> 'cash'
               AND r.kind = 'item' AND r.state = 'counted'
            UNION ALL
            SELECT 'deposit:' || d.campaign_id::text || ':' || d.log_id || ':' || (asset.value->>'item_id'),
                   'incoming'
              FROM torn_lucky_draw.mediator_deposits d
              JOIN torn_lucky_draw.campaigns c ON c.id = d.campaign_id
              CROSS JOIN LATERAL jsonb_array_elements(d.assets) asset(value)
             WHERE c.mediator_enabled = true
            UNION ALL
            SELECT 'reserve:' || w.campaign_id::text || ':' || w.prize_rank || ':' || item.item_id_value,
                   'reservation'
              FROM torn_lucky_draw.winners w
              JOIN torn_lucky_draw.campaigns c ON c.id = w.campaign_id
              CROSS JOIN LATERAL (
                SELECT coalesce(
                  CASE WHEN lower(w.prize_item) = lower(c.entry_item) THEN c.entry_item_id END,
                  (SELECT (req.value->>'item_id')::bigint
                     FROM jsonb_array_elements(c.mediator_prize_requirements) req(value)
                    WHERE lower(req.value->>'item') = lower(w.prize_item) LIMIT 1)
                ) AS item_id_value
              ) item
             WHERE c.mediator_enabled = true AND lower(w.prize_item) <> 'cash'
               AND w.prize_verified_at IS NULL AND c.cancelled_at IS NULL
               AND item.item_id_value IS NOT NULL
            UNION ALL
            SELECT 'refund_awaiting_verification:' || r.campaign_id::text || ':' || r.log_id || ':' || (asset.value->>'item_id'),
                   'refund_pending'
              FROM torn_lucky_draw.refund_tasks r
              JOIN torn_lucky_draw.campaigns c ON c.id = r.campaign_id
              CROSS JOIN LATERAL jsonb_array_elements(r.assets) asset(value)
             WHERE c.mediator_enabled = true AND r.kind = 'item'
               AND coalesce(r.refund_from_player_id, c.creator_id) = 4317919
               AND r.refund_verified_at IS NULL
            UNION ALL
            SELECT 'refund_verified:' || r.campaign_id::text || ':' || r.log_id || ':' || (asset.value->>'item_id'),
                   'refund_verified'
              FROM torn_lucky_draw.refund_tasks r
              JOIN torn_lucky_draw.campaigns c ON c.id = r.campaign_id
              CROSS JOIN LATERAL jsonb_array_elements(r.assets) asset(value)
             WHERE c.mediator_enabled = true AND r.kind = 'item'
               AND coalesce(r.refund_from_player_id, c.creator_id) = 4317919
               AND r.refund_verified_at IS NOT NULL
            UNION ALL
            SELECT 'delivery:' || w.campaign_id::text || ':' || w.prize_rank || ':' || item.item_id_value,
                   'delivery'
              FROM torn_lucky_draw.winners w
              JOIN torn_lucky_draw.campaigns c ON c.id = w.campaign_id
              CROSS JOIN LATERAL (
                SELECT coalesce(
                  CASE WHEN lower(w.prize_item) = lower(c.entry_item) THEN c.entry_item_id END,
                  (SELECT (req.value->>'item_id')::bigint
                     FROM jsonb_array_elements(c.mediator_prize_requirements) req(value)
                    WHERE lower(req.value->>'item') = lower(w.prize_item) LIMIT 1)
                ) AS item_id_value
              ) item
             WHERE c.mediator_enabled = true AND lower(w.prize_item) <> 'cash'
               AND w.prize_verified_at IS NOT NULL AND item.item_id_value IS NOT NULL
          ), checked AS (
            SELECT e.category, m.id
              FROM expected e
              LEFT JOIN torn_lucky_draw.inventory_movements m ON m.movement_key = e.movement_key
          ), unexpected AS (
            SELECT m.id
              FROM torn_lucky_draw.inventory_movements m
             WHERE m.movement_type IN (
               'received_entry', 'received_prize_deposit', 'reserved_for_winner',
               'refund_awaiting_verification', 'refund_verified', 'prize_delivered'
             )
               AND NOT EXISTS (
                 SELECT 1 FROM expected e WHERE e.movement_key = m.movement_key
               )
          )
          SELECT count(*)::integer AS expected_movements,
                 count(id)::integer AS recorded_movements,
                 count(*) FILTER (WHERE id IS NULL)::integer AS missing_movements,
                 count(*) FILTER (WHERE category = 'incoming')::integer AS expected_incoming_movements,
                 count(id) FILTER (WHERE category = 'incoming')::integer AS recorded_incoming_movements,
                 count(*) FILTER (WHERE category = 'incoming' AND id IS NULL)::integer AS missing_incoming_movements,
                 count(*) FILTER (WHERE category = 'incoming' AND id IS NULL)::integer AS missing_in_ledger,
                 count(*) FILTER (WHERE category = 'reservation')::integer AS expected_reservations,
                 count(id) FILTER (WHERE category = 'reservation')::integer AS recorded_reservations,
                 count(*) FILTER (WHERE category = 'reservation' AND id IS NULL)::integer AS missing_reservations,
                 count(*) FILTER (WHERE category = 'refund_pending')::integer AS expected_pending_refunds,
                 count(id) FILTER (WHERE category = 'refund_pending')::integer AS recorded_pending_refunds,
                 count(*) FILTER (WHERE category = 'refund_pending' AND id IS NULL)::integer AS missing_pending_refunds,
                 count(*) FILTER (WHERE category = 'refund_verified')::integer AS expected_verified_refunds,
                 count(id) FILTER (WHERE category = 'refund_verified')::integer AS recorded_verified_refunds,
                 count(*) FILTER (WHERE category = 'refund_verified' AND id IS NULL)::integer AS missing_verified_refunds,
                 count(*) FILTER (WHERE category = 'delivery')::integer AS expected_deliveries,
                 count(id) FILTER (WHERE category = 'delivery')::integer AS recorded_deliveries,
                 count(*) FILTER (WHERE category = 'delivery' AND id IS NULL)::integer AS missing_deliveries,
                 (SELECT count(*)::integer FROM unexpected) AS unexpected_movements
            FROM checked
        `);
        const { rows: inventoryTransactions } = await db.query(`
          SELECT movement.occurred_at, movement.movement_type, movement.item_id,
                 movement.item_name, movement.quantity, movement.campaign_id,
                 movement.campaign_title, movement.counterparty_player_id,
                 coalesce(account.player_name, 'Torn #' || movement.counterparty_player_id::text) AS counterparty_name,
                 movement.transaction_id, movement.source_transaction_id,
                 movement.status, movement.details
            FROM torn_lucky_draw.inventory_movements movement
            LEFT JOIN torn_lucky_draw.accounts account
              ON account.player_id = movement.counterparty_player_id
           ORDER BY movement.occurred_at DESC, movement.id DESC
           LIMIT 500
        `);
        return send(200, {
          mediator: mediator ?? { player_id: 4317919, player_name: 'Unnyan', key_connected: false },
          campaigns: rows, poolAllocations, inventoryLedger, inventoryTransactions, inventoryReconciliation,
        });
      }

      const mediatorSyncMatch = /^\/api\/admin\/mediator\/campaigns\/([a-f0-9-]{36})\/sync$/.exec(pathname);
      if (req.method === 'POST' && mediatorSyncMatch) {
        stage = 'admin_mediator';
        if (!viewer || !adminIds.has(String(viewer.id))) throw new RequestError(403, 'Administrator access required.');
        const campaignId = mediatorSyncMatch[1];
        const { rows: [campaign] } = await db.query(
          'SELECT entry_item, paused_at, mediator_prize_status FROM torn_lucky_draw.campaigns WHERE id = $1 AND mediator_player_id = 4317919',
          [campaignId],
        );
        if (!campaign) throw new RequestError(404, 'Mediator campaign not found.');
        let entries = { idle: true };
        const { rows: [sync] } = await db.query(
          'SELECT owner_player_id FROM torn_lucky_draw.sync_state WHERE campaign_id = $1', [campaignId],
        );
        if (sync && Number(sync.owner_player_id) === 4317919 && campaign.paused_at == null) {
          entries = await syncCampaignPage({ database: db, campaignId, ownerId: 4317919, credentialSecret, torn, now });
          await finalizeTransferCampaign(db, campaignId, now);
        }
        let prizeDeposit = { idle: true, status: campaign.mediator_prize_status };
        if (campaign.mediator_prize_status === 'awaiting_deposit') {
          prizeDeposit = await syncMediatorPrizeDeposit({ database: db, campaignId, mediatorId: 4317919, credentialSecret, torn, now });
        }
        return send(200, { synced: true, entries, prizeDeposit });
      }

      const adminDisputesPath = '/api/admin/host-disputes';
      if ((req.method === 'GET' && (pathname === adminDisputesPath || /^\/api\/admin\/host-disputes\/[0-9a-f-]{36}\/activity$/i.test(pathname) || /^\/api\/admin\/host-disputes\/[0-9a-f-]{36}\/files\/\d+\/download$/i.test(pathname))) ||
          (req.method === 'POST' && /^\/api\/admin\/host-disputes\/[0-9a-f-]{36}\/(?:review|activity|files)$/i.test(pathname))) {
        stage = 'admin_host_disputes';
        if (!viewer || !adminIds.has(String(viewer.id))) throw new RequestError(403, 'Administrator access required.');
        const fileUploadMatch = /^\/api\/admin\/host-disputes\/([0-9a-f-]{36})\/files$/i.exec(pathname);
        const fileDownloadMatch = /^\/api\/admin\/host-disputes\/([0-9a-f-]{36})\/files\/(\d+)\/download$/i.exec(pathname);
        const storageReady = Boolean(storageBaseUrl && storageSecretKey);
        const storageHeaders = storageSecretKey.startsWith('sb_secret_')
          ? { apikey: storageSecretKey }
          : { apikey: storageSecretKey, Authorization: 'Bearer ' + storageSecretKey };
        const storagePathUrl = path => storageBaseUrl.replace(/\/$/, '') + '/storage/v1/object/' + 'private-dispute-evidence/' + path.split('/').map(encodeURIComponent).join('/');
        if (fileUploadMatch && req.method === 'POST') {
          if (!storageReady) throw new RequestError(503, 'Private evidence storage is not configured. Set SUPABASE_URL and SUPABASE_SECRET_KEY on the server.');
          const { rows: [exists] } = await db.query('SELECT id FROM torn_lucky_draw.host_disputes WHERE id = $1', [fileUploadMatch[1]]);
          if (!exists) throw new RequestError(404, 'Dispute not found.');
          const type = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
          if (!Object.hasOwn(evidenceExtension, type)) throw new RequestError(415, 'Upload a PDF, JPEG, PNG or WebP file.');
          const label = String(req.headers['x-evidence-label'] ?? '').trim();
          if (!label || label.length > 160) throw new RequestError(400, 'Enter an evidence title of up to 160 characters.');
          const bytes = await readBinary(req, 8 * 1024 * 1024);
          if (!evidenceFileType(type, bytes)) throw new RequestError(400, 'The file content does not match its declared file type.');
          const { rows: [usage] } = await db.query(`
            SELECT count(*)::integer AS file_count, coalesce(sum(evidence_size_bytes), 0)::bigint AS total_bytes
              FROM torn_lucky_draw.host_dispute_activity
             WHERE dispute_id = $1 AND event_type = 'evidence_added' AND evidence_storage_path IS NOT NULL
          `, [fileUploadMatch[1]]);
          if (usage.file_count >= 10) throw new RequestError(409, 'A dispute can have at most 10 uploaded evidence files.');
          if (Number(usage.total_bytes) + bytes.length > 40 * 1024 * 1024) throw new RequestError(413, 'Uploaded evidence for this dispute cannot exceed 40 MB in total.');
          const objectPath = fileUploadMatch[1] + '/' + randomUUID() + '.' + evidenceExtension[type];
          const uploadResponse = await storageFetch(storagePathUrl(objectPath), {
            method: 'POST',
            headers: { ...storageHeaders, 'Content-Type': type, 'Content-Length': String(bytes.length), 'x-upsert': 'false' },
            body: bytes,
          });
          if (!uploadResponse.ok) {
            await uploadResponse.arrayBuffer().catch(() => {});
            throw new RequestError(502, 'Private evidence upload failed. Please try again.');
          }
          try {
            const { rows: [entry] } = await db.query(`
              INSERT INTO torn_lucky_draw.host_dispute_activity
                (dispute_id, actor_id, event_type, evidence_label, evidence_storage_path, evidence_mime_type, evidence_size_bytes)
              VALUES ($1, $2, 'evidence_added', $3, $4, $5, $6)
              RETURNING id, event_type, evidence_label, evidence_mime_type, evidence_size_bytes, created_at
            `, [fileUploadMatch[1], viewer.id, label, objectPath, type, bytes.length]);
            return send(201, { activity: entry });
          } catch (error) {
            await storageFetch(storagePathUrl(objectPath), { method: 'DELETE', headers: storageHeaders }).catch(() => {});
            throw error;
          }
        }
        if (fileDownloadMatch && req.method === 'GET') {
          if (!storageReady) throw new RequestError(503, 'Private evidence storage is not configured.');
          const { rows: [file] } = await db.query(`
            SELECT evidence_label, evidence_storage_path, evidence_mime_type
              FROM torn_lucky_draw.host_dispute_activity
             WHERE id = $1 AND dispute_id = $2 AND event_type = 'evidence_added'
          `, [fileDownloadMatch[2], fileDownloadMatch[1]]);
          if (!file?.evidence_storage_path) throw new RequestError(404, 'Evidence file not found.');
          const fileResponse = await storageFetch(storagePathUrl(file.evidence_storage_path), { headers: storageHeaders });
          if (!fileResponse.ok) {
            await fileResponse.arrayBuffer().catch(() => {});
            throw new RequestError(fileResponse.status === 404 ? 404 : 502, fileResponse.status === 404 ? 'Evidence file not found.' : 'Could not retrieve evidence file.');
          }
          const extension = evidenceExtension[file.evidence_mime_type] ?? 'bin';
          const fileBytes = Buffer.from(await fileResponse.arrayBuffer());
          res.writeHead(200, {
            'Content-Type': file.evidence_mime_type,
            'Content-Length': String(fileBytes.length),
            'Content-Disposition': 'attachment; filename="evidence-' + fileDownloadMatch[2] + '.' + extension + '"',
            'Cache-Control': 'private, no-store',
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "sandbox",
          });
          return res.end(fileBytes);
        }
        const activityMatch = /^\/api\/admin\/host-disputes\/([0-9a-f-]{36})\/activity$/i.exec(pathname);
        if (activityMatch && req.method === 'GET') {
          const { rows: [exists] } = await db.query('SELECT id FROM torn_lucky_draw.host_disputes WHERE id = $1', [activityMatch[1]]);
          if (!exists) throw new RequestError(404, 'Dispute not found.');
          const { rows } = await db.query(`
            SELECT a.id, a.event_type, a.note, a.evidence_label, a.evidence_url,
                   (a.evidence_storage_path IS NOT NULL) AS has_file, a.evidence_mime_type, a.evidence_size_bytes,
                   a.previous_status, a.new_status, a.created_at,
                   a.actor_id, coalesce(u.player_name, 'Administrator') AS actor_name
              FROM torn_lucky_draw.host_dispute_activity a
              LEFT JOIN torn_lucky_draw.accounts u ON u.player_id = a.actor_id
             WHERE a.dispute_id = $1
             ORDER BY a.created_at, a.id
          `, [activityMatch[1]]);
          return send(200, { activity: rows });
        }
        if (activityMatch && req.method === 'POST') {
          const body = await readJson(req);
          const note = typeof body.note === 'string' ? body.note.trim() : '';
          const label = typeof body.evidenceLabel === 'string' ? body.evidenceLabel.trim() : '';
          const rawUrl = typeof body.evidenceUrl === 'string' ? body.evidenceUrl.trim() : '';
          if (note && (note.length < 1 || note.length > 4000)) throw new RequestError(400, 'Investigation notes must be 1–4000 characters.');
          if (rawUrl) {
            let parsed;
            try { parsed = new URL(rawUrl); } catch { throw new RequestError(400, 'Enter a valid evidence URL.'); }
            if (parsed.protocol !== 'https:' || parsed.username || parsed.password || rawUrl.length > 2048) {
              throw new RequestError(400, 'Evidence links must be HTTPS URLs without embedded credentials.');
            }
            if (!label || label.length > 160) throw new RequestError(400, 'Give the evidence link a title of up to 160 characters.');
          }
          if (!note && !rawUrl) throw new RequestError(400, 'Add an investigation note or an evidence link.');
          const { rows: [exists] } = await db.query('SELECT id FROM torn_lucky_draw.host_disputes WHERE id = $1', [activityMatch[1]]);
          if (!exists) throw new RequestError(404, 'Dispute not found.');
          const created = [];
          if (note) {
            const { rows: [entry] } = await db.query(`
              INSERT INTO torn_lucky_draw.host_dispute_activity (dispute_id, actor_id, event_type, note)
              VALUES ($1, $2, 'investigation_note', $3)
              RETURNING id, event_type, note, created_at
            `, [activityMatch[1], viewer.id, note]);
            created.push(entry);
          }
          if (rawUrl) {
            const { rows: [entry] } = await db.query(`
              INSERT INTO torn_lucky_draw.host_dispute_activity
                (dispute_id, actor_id, event_type, evidence_label, evidence_url)
              VALUES ($1, $2, 'evidence_added', $3, $4)
              RETURNING id, event_type, evidence_label, evidence_url, created_at
            `, [activityMatch[1], viewer.id, label, rawUrl]);
            created.push(entry);
          }
          return send(201, { activity: created });
        }
        if (req.method === 'GET') {
          const statusFilter = url.searchParams.get('status') ?? 'all';
          if (!['all', 'open', 'under_review', 'substantiated', 'unsubstantiated'].includes(statusFilter)) {
            throw new RequestError(400, 'Invalid dispute status filter.');
          }
          const { rows } = await db.query(`
            SELECT d.id, d.campaign_id, c.title AS campaign_title,
                   d.reporter_id, d.host_id, coalesce(h.player_name, 'Torn player') AS host_name,
                   d.category, d.details, d.status, d.admin_note, d.created_at,
                   d.reviewed_at, d.reviewed_by
              FROM torn_lucky_draw.host_disputes d
              JOIN torn_lucky_draw.campaigns c ON c.id = d.campaign_id
              LEFT JOIN torn_lucky_draw.accounts h ON h.player_id = d.host_id
             WHERE ($1 = 'all' OR d.status = $1)
             ORDER BY CASE d.status WHEN 'open' THEN 0 WHEN 'under_review' THEN 1 ELSE 2 END,
                      d.created_at DESC
             LIMIT 100
          `, [statusFilter]);
          return send(200, { disputes: rows, evidenceUploadsEnabled: storageReady });
        }
        const match = /^\/api\/admin\/host-disputes\/([0-9a-f-]{36})\/review$/i.exec(pathname);
        const body = await readJson(req);
        const status = body.status;
        const note = typeof body.adminNote === 'string' ? body.adminNote.trim() : '';
        if (!['under_review', 'substantiated', 'unsubstantiated'].includes(status)) {
          throw new RequestError(400, 'Choose a valid moderation outcome.');
        }
        if (note.length > 2000) throw new RequestError(400, 'Moderator note must be 2000 characters or fewer.');
        const { rows: [updated] } = await db.transaction(async tx => {
          const { rows: [existing] } = await tx.query(
            'SELECT id, status FROM torn_lucky_draw.host_disputes WHERE id = $1 FOR UPDATE', [match[1]],
          );
          if (!existing) throw new RequestError(404, 'Dispute not found.');
          const result = await tx.query(`
            UPDATE torn_lucky_draw.host_disputes
               SET status = $2, admin_note = $3,
                   reviewed_at = CASE WHEN $2 = 'under_review' THEN NULL ELSE now() END,
                   reviewed_by = $4
             WHERE id = $1
             RETURNING id, status, reviewed_at, reviewed_by
          `, [match[1], status, note, viewer.id]);
          if (existing.status !== status) {
            await tx.query(`
              INSERT INTO torn_lucky_draw.host_dispute_activity
                (dispute_id, actor_id, event_type, previous_status, new_status)
              VALUES ($1, $2, 'status_changed', $3, $4)
            `, [match[1], viewer.id, existing.status, status]);
          }
          return result;
        });
        return send(200, { dispute: updated });
      }

      if (req.method === 'GET' && pathname === '/api/draws') {
        stage = 'draw_list';
        await processDue(now);
        const { rows } = await db.query(`
          SELECT row_to_json(draw) AS campaign FROM (
            SELECT c.id, c.title, c.description, c.closes_at, c.drawn_at,
              CASE WHEN c.entry_mode = 'transfer' AND c.reveal_at > $3 THEN NULL ELSE c.winner_id END AS winner_id,
              CASE WHEN c.entry_mode = 'transfer' AND c.reveal_at > $3 THEN NULL ELSE c.winner_name END AS winner_name,
              c.entry_mode, c.audience, c.faction_id, c.entry_item, c.entry_item_id,
              c.quantity_per_ticket, c.max_tickets_per_player, c.prize_mode, c.prizes,
              c.deposit_mode, c.maximum_deposit, c.minimum_entries, c.days_after_threshold,
              c.threshold_reached_at, c.closing_policy, c.reveal_at, c.reveal_delay_hours,
              c.cancelled_at, c.cancellation_reason, c.pool_quantity, c.fair_entry_rules,
              c.creator_id, c.paused_at,
              coalesce(host.player_name, 'Torn player') AS creator_name,
              EXISTS(SELECT 1 FROM torn_lucky_draw.favorites f WHERE f.campaign_id = c.id AND f.player_id = $1) AS is_favorite,
              coalesce(c.creator_id = $1, false) AS is_creator,
              (SELECT count(*) FROM torn_lucky_draw.entries e WHERE e.campaign_id = c.id) AS entry_count,
              (SELECT count(*) FROM torn_lucky_draw.submissions s WHERE s.campaign_id = c.id AND s.status = 'approved') AS verified_entries,
              (SELECT count(*) FROM torn_lucky_draw.receipts r WHERE r.campaign_id = c.id AND r.state = 'awaiting_eligibility') AS pending_entries,
              EXISTS(SELECT 1 FROM torn_lucky_draw.entries e WHERE e.campaign_id = c.id AND e.player_id = $1) AS entered
            FROM torn_lucky_draw.campaigns c
            LEFT JOIN LATERAL (
              SELECT a.player_name
              FROM torn_lucky_draw.accounts a
              WHERE a.player_id = c.creator_id
              LIMIT 1
            ) host ON true
            ORDER BY (c.id::text IS NOT DISTINCT FROM $2) DESC, c.closes_at DESC LIMIT 100
          ) draw
        `, [viewer?.id ?? 0, url.searchParams.get('draw'), now]);
        return send(200, { viewer, isAdmin: Boolean(viewer && adminIds.has(String(viewer.id))), campaigns: rows.map(row => row.campaign) });
      }

      const hostProfileMatch = /^\/api\/hosts\/(\d+)$/.exec(pathname);
      if (req.method === 'GET' && hostProfileMatch) {
        stage = 'host_profile';
        const hostId = Number(hostProfileMatch[1]);
        if (!Number.isSafeInteger(hostId) || hostId <= 0) throw new RequestError(404, 'Host profile not found.');
        const { rows: [host] } = await db.query(
          'SELECT player_id, player_name FROM torn_lucky_draw.accounts WHERE player_id = $1', [hostId],
        );
        if (!host) throw new RequestError(404, 'Host profile not found.');
        const { rows: [stats] } = await db.query(`
          SELECT
            (SELECT count(*) FROM torn_lucky_draw.campaigns WHERE creator_id = $1 AND drawn_at IS NOT NULL)::integer AS completed_campaigns,
            (SELECT count(*) FROM torn_lucky_draw.campaigns WHERE creator_id = $1 AND cancelled_at IS NOT NULL)::integer AS cancelled_campaigns,
            (SELECT count(*) FROM torn_lucky_draw.campaigns WHERE creator_id = $1 AND drawn_at IS NULL AND cancelled_at IS NULL)::integer AS active_campaigns,
            (SELECT count(*) FROM torn_lucky_draw.refund_tasks r JOIN torn_lucky_draw.campaigns c ON c.id = r.campaign_id WHERE c.creator_id = $1 AND coalesce(r.refund_from_player_id, c.creator_id) = c.creator_id AND r.refund_verified_at IS NOT NULL)::integer AS verified_refunds,
            (SELECT count(*) FROM torn_lucky_draw.refund_tasks r JOIN torn_lucky_draw.campaigns c ON c.id = r.campaign_id WHERE c.creator_id = $1 AND coalesce(r.refund_from_player_id, c.creator_id) = c.creator_id AND r.refund_verified_at IS NULL AND r.refund_queued_at <= $2::bigint - 259200000::bigint AND EXISTS (SELECT 1 FROM torn_lucky_draw.api_credentials k WHERE k.player_id = r.sender_player_id))::integer AS overdue_refunds,
            (SELECT count(*) FROM torn_lucky_draw.refund_tasks r JOIN torn_lucky_draw.campaigns c ON c.id = r.campaign_id WHERE c.creator_id = $1 AND coalesce(r.refund_from_player_id, c.creator_id) = c.creator_id AND r.refund_verified_at IS NULL AND (r.refund_queued_at > $2::bigint - 259200000::bigint OR NOT EXISTS (SELECT 1 FROM torn_lucky_draw.api_credentials k WHERE k.player_id = r.sender_player_id)))::integer AS pending_refunds,
            (SELECT count(*) FROM torn_lucky_draw.winners w JOIN torn_lucky_draw.campaigns c ON c.id = w.campaign_id WHERE c.creator_id = $1 AND w.prize_verified_at IS NOT NULL)::integer AS verified_prizes,
            (SELECT count(*) FROM torn_lucky_draw.winners w JOIN torn_lucky_draw.campaigns c ON c.id = w.campaign_id WHERE c.creator_id = $1 AND w.prize_verified_at IS NULL AND c.drawn_at <= $2::bigint - 259200000::bigint AND EXISTS (SELECT 1 FROM torn_lucky_draw.api_credentials k WHERE k.player_id = w.player_id))::integer AS overdue_prizes,
            (SELECT count(*) FROM torn_lucky_draw.winners w JOIN torn_lucky_draw.campaigns c ON c.id = w.campaign_id WHERE c.creator_id = $1 AND w.prize_verified_at IS NULL AND (c.drawn_at > $2::bigint - 259200000::bigint OR NOT EXISTS (SELECT 1 FROM torn_lucky_draw.api_credentials k WHERE k.player_id = w.player_id)))::integer AS pending_prizes,
            (SELECT round(avg(rating)::numeric, 2) FROM torn_lucky_draw.host_feedback WHERE host_id = $1) AS average_rating,
            (SELECT count(*) FROM torn_lucky_draw.host_feedback WHERE host_id = $1)::integer AS rating_count,
            (SELECT count(*) FROM torn_lucky_draw.host_disputes WHERE host_id = $1 AND status = 'substantiated')::integer AS confirmed_disputes
        `, [hostId, now]);
        const assessed = Number(stats.verified_refunds) + Number(stats.overdue_refunds) + Number(stats.verified_prizes) + Number(stats.overdue_prizes);
        const verified = Number(stats.verified_refunds) + Number(stats.verified_prizes);
        const { rows: campaigns } = await db.query(`
          SELECT c.id, c.title, c.entry_mode, c.closes_at, c.drawn_at, c.cancelled_at, c.paused_at,
            (SELECT count(*) FROM (
              SELECT player_id FROM torn_lucky_draw.entries e WHERE e.campaign_id = c.id
              UNION SELECT player_id FROM torn_lucky_draw.enrollments n WHERE n.campaign_id = c.id
              UNION SELECT sender_player_id AS player_id FROM torn_lucky_draw.receipts r WHERE r.campaign_id = c.id
              UNION SELECT player_id FROM torn_lucky_draw.submissions s WHERE s.campaign_id = c.id
            ) participants)::integer AS participant_count
          FROM torn_lucky_draw.campaigns c WHERE c.creator_id = $1
          ORDER BY COALESCE(c.drawn_at, c.cancelled_at, c.closes_at, 0) DESC, c.id DESC LIMIT 21
        `, [hostId]);
        const { rows: recentRefunds } = await db.query(`
          SELECT c.title, r.refund_verified_at AS verified_at
          FROM torn_lucky_draw.refund_tasks r JOIN torn_lucky_draw.campaigns c ON c.id = r.campaign_id
          WHERE c.creator_id = $1 AND coalesce(r.refund_from_player_id, c.creator_id) = c.creator_id AND r.refund_verified_at IS NOT NULL
          ORDER BY r.refund_verified_at DESC LIMIT 5
        `, [hostId]);
        return send(200, {
          host: { player_id: host.player_id, player_name: host.player_name },
          stats: {
            completedCampaigns: Number(stats.completed_campaigns),
            cancelledCampaigns: Number(stats.cancelled_campaigns),
            activeCampaigns: Number(stats.active_campaigns),
            averageRating: stats.average_rating == null ? null : Number(stats.average_rating),
            ratingCount: Number(stats.rating_count),
            confirmedDisputes: Number(stats.confirmed_disputes),
            reliability: {
              score: assessed >= 3 ? Math.round(verified / assessed * 100) : null,
              verified, assessed, overdue: Number(stats.overdue_refunds) + Number(stats.overdue_prizes),
              pending: Number(stats.pending_refunds) + Number(stats.pending_prizes),
              verifiedRefunds: Number(stats.verified_refunds), overdueRefunds: Number(stats.overdue_refunds),
              pendingRefunds: Number(stats.pending_refunds), verifiedPrizes: Number(stats.verified_prizes),
              overduePrizes: Number(stats.overdue_prizes), pendingPrizes: Number(stats.pending_prizes),
            },
          },
          campaigns: campaigns.slice(0, 20), recentRefunds, campaignsLimit: 20, campaignsHasMore: campaigns.length > 20,
        });
      }

      const detailsMatch = /^\/api\/draws\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/.exec(pathname);
      if (req.method === 'GET' && detailsMatch) {
        const { rows: [campaign] } = await db.query(
          'SELECT * FROM torn_lucky_draw.campaigns WHERE id = $1',
          [detailsMatch[1]],
        );
        if (!campaign) throw new RequestError(404, 'Draw not found.');
        const { rows: [stats] } = await db.query(`
          SELECT
            (SELECT count(*) FROM torn_lucky_draw.entries WHERE campaign_id = $1)::integer AS entry_count,
            (SELECT count(*) FROM torn_lucky_draw.submissions WHERE campaign_id = $1 AND status = 'approved')::integer AS verified_entries,
            (SELECT count(*) FROM torn_lucky_draw.receipts WHERE campaign_id = $1 AND state = 'awaiting_eligibility')::integer AS pending_entries,
            (SELECT count(*) FROM torn_lucky_draw.enrollments WHERE campaign_id = $1)::integer AS participant_count,
            (SELECT count(*) FROM torn_lucky_draw.campaigns h WHERE h.creator_id = c.creator_id AND h.drawn_at IS NOT NULL)::integer AS host_completed_campaigns,
            (SELECT count(*) FROM torn_lucky_draw.campaigns h WHERE h.creator_id = c.creator_id AND h.cancelled_at IS NOT NULL)::integer AS host_cancelled_campaigns,
            (SELECT count(*) FROM torn_lucky_draw.refund_tasks r JOIN torn_lucky_draw.campaigns h ON h.id = r.campaign_id WHERE h.creator_id = c.creator_id AND coalesce(r.refund_from_player_id, h.creator_id) = h.creator_id AND r.refund_verified_at IS NOT NULL)::integer AS host_verified_refunds,
            (SELECT count(*) FROM torn_lucky_draw.refund_tasks r JOIN torn_lucky_draw.campaigns h ON h.id = r.campaign_id WHERE h.creator_id = c.creator_id AND coalesce(r.refund_from_player_id, h.creator_id) = h.creator_id AND r.refund_verified_at IS NULL AND r.refund_queued_at <= $2::bigint - 259200000::bigint AND EXISTS (SELECT 1 FROM torn_lucky_draw.api_credentials k WHERE k.player_id = r.sender_player_id))::integer AS host_overdue_refunds,
            (SELECT count(*) FROM torn_lucky_draw.refund_tasks r JOIN torn_lucky_draw.campaigns h ON h.id = r.campaign_id WHERE h.creator_id = c.creator_id AND coalesce(r.refund_from_player_id, h.creator_id) = h.creator_id AND r.refund_verified_at IS NULL AND (r.refund_queued_at > $2::bigint - 259200000::bigint OR NOT EXISTS (SELECT 1 FROM torn_lucky_draw.api_credentials k WHERE k.player_id = r.sender_player_id)))::integer AS host_pending_refunds,
            (SELECT count(*) FROM torn_lucky_draw.winners w JOIN torn_lucky_draw.campaigns h ON h.id = w.campaign_id WHERE h.creator_id = c.creator_id AND w.prize_verified_at IS NOT NULL)::integer AS host_verified_prizes,
            (SELECT count(*) FROM torn_lucky_draw.winners w JOIN torn_lucky_draw.campaigns h ON h.id = w.campaign_id WHERE h.creator_id = c.creator_id AND w.prize_verified_at IS NULL AND h.drawn_at <= $2::bigint - 259200000::bigint AND EXISTS (SELECT 1 FROM torn_lucky_draw.api_credentials k WHERE k.player_id = w.player_id))::integer AS host_overdue_prizes,
            (SELECT count(*) FROM torn_lucky_draw.winners w JOIN torn_lucky_draw.campaigns h ON h.id = w.campaign_id WHERE h.creator_id = c.creator_id AND w.prize_verified_at IS NULL AND (h.drawn_at > $2::bigint - 259200000::bigint OR NOT EXISTS (SELECT 1 FROM torn_lucky_draw.api_credentials k WHERE k.player_id = w.player_id)))::integer AS host_pending_prizes
          FROM torn_lucky_draw.campaigns c WHERE c.id = $1
        `, [campaign.id, now]);
        campaign.entry_count = stats.entry_count;
        campaign.verified_entries = stats.verified_entries;
        campaign.pending_entries = stats.pending_entries;
        campaign.participant_count = stats.participant_count;
        campaign.host_completed_campaigns = stats.host_completed_campaigns;
        campaign.host_cancelled_campaigns = stats.host_cancelled_campaigns;
        const assessedDeliveries = Number(stats.host_verified_refunds) + Number(stats.host_overdue_refunds) +
          Number(stats.host_verified_prizes) + Number(stats.host_overdue_prizes);
        const verifiedDeliveries = Number(stats.host_verified_refunds) + Number(stats.host_verified_prizes);
        campaign.host_reliability = {
          score: assessedDeliveries >= 3 ? Math.round(verifiedDeliveries / assessedDeliveries * 100) : null,
          verified: verifiedDeliveries, assessed: assessedDeliveries,
          overdue: Number(stats.host_overdue_refunds) + Number(stats.host_overdue_prizes),
          pending: Number(stats.host_pending_refunds) + Number(stats.host_pending_prizes),
          verifiedRefunds: Number(stats.host_verified_refunds),
          overdueRefunds: Number(stats.host_overdue_refunds),
          pendingRefunds: Number(stats.host_pending_refunds),
          verifiedPrizes: Number(stats.host_verified_prizes),
          overduePrizes: Number(stats.host_overdue_prizes),
          pendingPrizes: Number(stats.host_pending_prizes),
        };
        const recentRefunds = await db.query(`
          SELECT c.title, r.refund_verified_at AS verified_at
            FROM torn_lucky_draw.refund_tasks r
            JOIN torn_lucky_draw.campaigns c ON c.id = r.campaign_id
           WHERE c.creator_id = $1 AND coalesce(r.refund_from_player_id, c.creator_id) = c.creator_id AND r.refund_verified_at IS NOT NULL
           ORDER BY r.refund_verified_at DESC LIMIT 5
        `, [campaign.creator_id]);
        const { rows: [hostAccount] } = await db.query(
          'SELECT player_name FROM torn_lucky_draw.accounts WHERE player_id = $1',
          [campaign.creator_id],
        );
        campaign.creator_name = hostAccount?.player_name ?? 'Torn player';
        const isHost = Boolean(viewer && String(viewer.id) === String(campaign.creator_id));
        const isAdmin = Boolean(viewer && adminIds.has(String(viewer.id)));
        // Participation is detected from actual matching transfer activity, not a manual
        // enrollment click. A matching receipt is recorded when the host syncs Torn logs.
        const participation = viewer && campaign.entry_mode === 'transfer'
          ? (await db.query(
            'SELECT 1 FROM torn_lucky_draw.receipts WHERE campaign_id = $1 AND sender_player_id = $2 UNION ALL SELECT 1 FROM torn_lucky_draw.submissions WHERE campaign_id = $1 AND player_id = $2 LIMIT 1',
            [campaign.id, viewer.id],
          )).rows[0] ?? null
          : null;
        const enrollmentRecord = viewer && campaign.entry_mode === 'transfer'
          ? (await db.query(
            'SELECT 1 FROM torn_lucky_draw.enrollments WHERE campaign_id = $1 AND player_id = $2',
            [campaign.id, viewer.id],
          )).rows[0] ?? null
          : null;
        const enrolled = Boolean(enrollmentRecord || participation);
        const reviewWindowOpen = campaign.drawn_at != null || campaign.cancelled_at != null;
        const reviewEligibility = viewer && !isHost && reviewWindowOpen
          ? (await db.query(`
              SELECT 1
              WHERE EXISTS (SELECT 1 FROM torn_lucky_draw.entries WHERE campaign_id = $1 AND player_id = $2)
                 OR EXISTS (SELECT 1 FROM torn_lucky_draw.receipts WHERE campaign_id = $1 AND sender_player_id = $2 AND state IN ('counted', 'refund', 'awaiting_eligibility'))
                 OR EXISTS (SELECT 1 FROM torn_lucky_draw.submissions WHERE campaign_id = $1 AND player_id = $2 AND status = 'approved')
                 OR EXISTS (SELECT 1 FROM torn_lucky_draw.winners WHERE campaign_id = $1 AND player_id = $2)
                 OR EXISTS (SELECT 1 FROM torn_lucky_draw.refund_tasks WHERE campaign_id = $1 AND sender_player_id = $2)
            `, [campaign.id, viewer.id])).rows[0] ?? null
          : null;
        const canReviewHost = Boolean(reviewEligibility);
        const hostFeedbackSubmitted = Boolean(viewer && (await db.query(
          'SELECT 1 FROM torn_lucky_draw.host_feedback WHERE campaign_id = $1 AND reporter_id = $2',
          [campaign.id, viewer.id],
        )).rows[0]);
        const hostDisputeSubmitted = Boolean(viewer && (await db.query(
          'SELECT 1 FROM torn_lucky_draw.host_disputes WHERE campaign_id = $1 AND reporter_id = $2',
          [campaign.id, viewer.id],
        )).rows[0]);
        const revealed = campaign.entry_mode !== 'transfer' || (campaign.reveal_at != null && Number(campaign.reveal_at) <= now);
        const publicCampaign = { ...campaign };
        delete publicCampaign.entry_token;
        delete publicCampaign.mediator_prize_token;
        if (!revealed) {
          delete publicCampaign.winner_seed;
          publicCampaign.winner_id = null;
          publicCampaign.winner_name = null;
        }
        const isFavorite = Boolean(viewer && (await db.query(
          'SELECT 1 FROM torn_lucky_draw.favorites WHERE campaign_id = $1 AND player_id = $2',
          [campaign.id, viewer.id],
        )).rows[0]);
        const activity = await db.query(
          isHost || isAdmin
            ? 'SELECT event_type, visibility, payload, created_at FROM torn_lucky_draw.campaign_events WHERE campaign_id = $1 AND visibility IN (\'public\', \'host\') ORDER BY created_at DESC, id DESC LIMIT 100'
            : 'SELECT event_type, visibility, payload, created_at FROM torn_lucky_draw.campaign_events WHERE campaign_id = $1 AND visibility = \'public\' ORDER BY created_at DESC, id DESC LIMIT 50',
          [campaign.id],
        );
        const submissions = viewer
          ? await db.query(
            isHost || isAdmin
              ? 'SELECT id, player_id, player_name, quantity, tickets, status, review_note, created_at, verified_level, verified_faction_id FROM torn_lucky_draw.submissions WHERE campaign_id = $1 ORDER BY created_at, id'
              : 'SELECT id, player_id, player_name, quantity, tickets, status, created_at FROM torn_lucky_draw.submissions WHERE campaign_id = $1 AND player_id = $2 ORDER BY created_at, id',
            isHost || isAdmin ? [campaign.id] : [campaign.id, viewer.id],
          )
          : { rows: [] };
        const receipts = viewer
          ? await db.query(
            isHost || isAdmin
              ? 'SELECT log_id, sender_player_id, received_at, kind, assets, message, state, reason FROM torn_lucky_draw.receipts WHERE campaign_id = $1 ORDER BY received_at DESC, log_id'
              : 'SELECT log_id, sender_player_id, received_at, kind, assets, state, reason FROM torn_lucky_draw.receipts WHERE campaign_id = $1 AND sender_player_id = $2 ORDER BY received_at DESC, log_id LIMIT 100',
            isHost || isAdmin ? [campaign.id] : [campaign.id, viewer.id],
          )
          : { rows: [] };
        const refunds = viewer
          ? await db.query(
            isHost || isAdmin
              ? 'SELECT log_id, sender_player_id, kind, assets, reason, refund_from_player_id, CASE WHEN $2 OR coalesce(refund_from_player_id, $3) = $4 THEN refund_token ELSE NULL END AS refund_token, refund_queued_at, refund_reminder_sent_at, refund_escalated_at, refund_verified_at, refund_received_log_id FROM torn_lucky_draw.refund_tasks WHERE campaign_id = $1 ORDER BY log_id'
              : 'SELECT log_id, sender_player_id, kind, assets, reason, refund_queued_at, refund_verified_at FROM torn_lucky_draw.refund_tasks WHERE campaign_id = $1 AND sender_player_id = $2 ORDER BY log_id',
            isHost || isAdmin ? [campaign.id, isAdmin, campaign.creator_id, viewer.id] : [campaign.id, viewer.id],
          )
          : { rows: [] };
        const adminOverrideWindow = isAdmin && campaign.reveal_at != null && now >= Number(campaign.reveal_at) - 86400000 && now < Number(campaign.reveal_at);
        const winners = revealed || adminOverrideWindow
          ? await db.query(
            isHost || isAdmin
              ? 'SELECT w.prize_rank, w.player_id, w.player_name, w.prize_item, w.quantity, w.percentage, CASE WHEN $2 OR NOT c.mediator_enabled OR lower(w.prize_item) = \'cash\' THEN w.prize_token ELSE NULL END AS prize_token, CASE WHEN c.mediator_enabled AND lower(w.prize_item) <> \'cash\' THEN c.mediator_player_id ELSE c.creator_id END AS prize_sender_id, w.prize_verified_at, w.prize_received_log_id FROM torn_lucky_draw.winners w JOIN torn_lucky_draw.campaigns c ON c.id = w.campaign_id WHERE w.campaign_id = $1 ORDER BY w.prize_rank'
              : 'SELECT prize_rank, player_id, player_name, prize_item, quantity, percentage, prize_verified_at FROM torn_lucky_draw.winners WHERE campaign_id = $1 ORDER BY prize_rank',
            isHost || isAdmin ? [campaign.id, isAdmin] : [campaign.id],
          )
          : { rows: [] };
        const sync = isHost || isAdmin
          ? (await db.query('SELECT checked_through, has_more, last_sync_at, last_error, owner_player_id FROM torn_lucky_draw.sync_state WHERE campaign_id = $1', [campaign.id])).rows[0] ?? null
          : null;
        const mediatorDeposits = isAdmin
          ? (await db.query('SELECT log_id, sender_player_id, received_at, assets, message FROM torn_lucky_draw.mediator_deposits WHERE campaign_id = $1 ORDER BY received_at DESC, log_id', [campaign.id])).rows
          : [];
        return send(200, {
          campaign: publicCampaign, isHost, isAdmin, enrolled,
          canReviewHost, hostFeedbackSubmitted, hostDisputeSubmitted,
          entryToken: isHost || enrolled ? campaign.entry_token : null,
          entryDetected: Boolean(participation),
          mediatorPrizeToken: isHost || isAdmin ? campaign.mediator_prize_token : null,
          mediatorDeposits,
          isFavorite, activity: activity.rows,
          submissions: submissions.rows, receipts: receipts.rows,
          refunds: refunds.rows, winners: winners.rows, sync, hostRefundHistory: recentRefunds.rows,
        });
      }

      if (req.method === 'GET' && pathname === '/api/notifications') {
        if (!viewer) throw new RequestError(401, 'Sign in to view notifications.');
        const { rows } = await db.query(
          'SELECT id, campaign_id, event_type, title, message, created_at, read_at FROM torn_lucky_draw.notifications WHERE player_id = $1 ORDER BY created_at DESC LIMIT 100',
          [viewer.id],
        );
        return send(200, { notifications: rows, unread: rows.filter(row => row.read_at == null).length });
      }

      if (req.method !== 'POST') throw new RequestError(404, 'Page not found.');
      stage = 'request_body';
      const body = await readJson(req);
      if (pathname === '/api/login' || pathname === '/api/register') {
        const registering = pathname === '/api/register';
        const client = digest(req.socket?.remoteAddress ?? '');
        stage = 'login_rate_limit';
        await db.query('DELETE FROM torn_lucky_draw.login_limits WHERE expires_at <= $1', [now]);
        const { rowCount: allowed } = await db.query(`
          INSERT INTO torn_lucky_draw.login_limits AS limits (client, attempts, expires_at) VALUES ($1, 1, $2)
          ON CONFLICT (client) DO UPDATE SET attempts = limits.attempts + 1
          WHERE limits.attempts < 20 RETURNING attempts
        `, [client, now + 600_000]);
        if (!allowed) throw new RequestError(429, 'Too many sign-in attempts. Try again in a few minutes.');
        let player;
        try { player = await verify(body.key); } catch (error) {
          if (error instanceof RequestError) throw error;
          if (error.code != null) throw new RequestError(401, 'Torn could not verify this key.');
          throw new RequestError(503, 'Torn verification is temporarily unavailable.');
        }
        if (registering && (
          typeof body.name !== 'string' || body.name.trim().toLowerCase() !== player.name.trim().toLowerCase() ||
          typeof body.tornId !== 'string' || !/^\d+$/.test(body.tornId.trim()) || Number(body.tornId) !== player.id
        )) {
          throw new RequestError(400, 'Use the Torn name and player ID that belong to this API key.');
        }
        stage = registering ? 'account_registration' : 'account_signin';
        const nextToken = randomBytes(32).toString('hex');
        await db.transaction(async tx => {
          const account = registering
            ? await tx.query(
              'INSERT INTO torn_lucky_draw.accounts VALUES ($1, $2) ON CONFLICT (player_id) DO NOTHING RETURNING player_id',
              [player.id, player.name],
            )
            : await tx.query(
              'UPDATE torn_lucky_draw.accounts SET player_name = $2 WHERE player_id = $1 RETURNING player_id',
              [player.id, player.name],
            );
          if (!account.rows.length) {
            throw registering
              ? new RequestError(409, 'You already have an account. Sign in with your API key.')
              : new RequestError(403, 'Create an account before signing in.');
          }
          await tx.query('DELETE FROM torn_lucky_draw.sessions WHERE token_hash = $1 OR expires_at <= $2', [tokenHash, now]);
          await tx.query('INSERT INTO torn_lucky_draw.sessions VALUES ($1, $2, $3, $4)',
            [digest(nextToken), player.id, player.name, now + expiry]);
          if (credentialSecret) {
            const encryptedKey = encryptTornKey(body.key, credentialSecret);
            await tx.query(`
              INSERT INTO torn_lucky_draw.api_credentials (player_id, encrypted_key, updated_at)
              VALUES ($1, $2, $3)
              ON CONFLICT (player_id) DO UPDATE SET encrypted_key = EXCLUDED.encrypted_key, updated_at = EXCLUDED.updated_at
            `, [player.id, encryptedKey, now]);
          }
        });
        res.setHeader('Set-Cookie', 'draw_session=' + nextToken + '; Max-Age=43200; ' + cookie);
        return send(200, player);
      }

      if (pathname === '/api/logout') {
        if (tokenHash) await db.query('DELETE FROM torn_lucky_draw.sessions WHERE token_hash = $1', [tokenHash]);
        res.setHeader('Set-Cookie', 'draw_session=; Max-Age=0; ' + cookie);
        return send(200, {});
      }

      if (!viewer) throw new RequestError(401, 'Sign in with your Torn API key first.');

      const favoriteMatch = /^\/api\/draws\/([a-f0-9-]{36})\/favorite$/.exec(pathname);
      if (favoriteMatch) {
        const favorite = body.favorite === true;
        const { rows: [campaign] } = await db.query('SELECT id FROM torn_lucky_draw.campaigns WHERE id = $1', [favoriteMatch[1]]);
        if (!campaign) throw new RequestError(404, 'Campaign not found.');
        if (favorite) {
          await db.query(
            'INSERT INTO torn_lucky_draw.favorites (campaign_id, player_id, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
            [favoriteMatch[1], viewer.id, now],
          );
        } else {
          await db.query('DELETE FROM torn_lucky_draw.favorites WHERE campaign_id = $1 AND player_id = $2', [favoriteMatch[1], viewer.id]);
        }
        return send(200, { favorite });
      }

      const pauseMatch = /^\/api\/draws\/([a-f0-9-]{36})\/(pause|resume)$/.exec(pathname);
      if (pauseMatch) {
        const campaignId = pauseMatch[1];
        const action = pauseMatch[2];
        await db.transaction(async tx => {
          const { rows: [campaign] } = await tx.query(
            'SELECT creator_id, entry_mode, drawn_at, cancelled_at, paused_at FROM torn_lucky_draw.campaigns WHERE id = $1 FOR UPDATE',
            [campaignId],
          );
          if (!campaign) throw new RequestError(404, 'Campaign not found.');
          if (String(campaign.creator_id) !== String(viewer.id)) throw new RequestError(403, 'Only the host can change campaign status.');
          if (campaign.entry_mode !== 'transfer') throw new RequestError(400, 'Only transfer campaigns can be paused.');
          if (campaign.drawn_at != null || campaign.cancelled_at != null) throw new RequestError(409, 'Final campaigns cannot be paused or resumed.');
          if (action === 'pause') {
            if (campaign.paused_at != null) throw new RequestError(409, 'Campaign is already paused.');
            await tx.query('UPDATE torn_lucky_draw.campaigns SET paused_at = $2 WHERE id = $1', [campaignId, now]);
            await tx.query('INSERT INTO torn_lucky_draw.campaign_pauses (campaign_id, paused_at) VALUES ($1, $2)', [campaignId, now]);
          } else {
            if (campaign.paused_at == null) throw new RequestError(409, 'Campaign is not paused.');
            await tx.query('UPDATE torn_lucky_draw.campaigns SET paused_at = NULL WHERE id = $1', [campaignId]);
            await tx.query(
              'UPDATE torn_lucky_draw.campaign_pauses SET resumed_at = $3 WHERE campaign_id = $1 AND paused_at = $2 AND resumed_at IS NULL',
              [campaignId, campaign.paused_at, now],
            );
          }
          await tx.query(
            'INSERT INTO torn_lucky_draw.campaign_events (campaign_id, actor_player_id, event_type, visibility, payload, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
            [campaignId, viewer.id, action === 'pause' ? 'campaign_paused' : 'campaign_resumed', 'public', JSON.stringify({ hostName: viewer.name }), now],
          );
        });
        return send(200, { paused: action === 'pause' });
      }

      const notificationReadMatch = /^\/api\/notifications\/([a-f0-9-]{36})\/read$/.exec(pathname);
      if (notificationReadMatch) {
        await db.query('UPDATE torn_lucky_draw.notifications SET read_at = $3 WHERE id = $1 AND player_id = $2 AND read_at IS NULL',
          [notificationReadMatch[1], viewer.id, now]);
        return send(200, { read: true });
      }
      if (pathname === '/api/notifications/read-all') {
        await db.query('UPDATE torn_lucky_draw.notifications SET read_at = $2 WHERE player_id = $1 AND read_at IS NULL', [viewer.id, now]);
        return send(200, { read: true });
      }

      if (pathname === '/api/draws') {
        const title = typeof body.title === 'string' ? body.title.trim() : '';
        const description = typeof body.description === 'string' ? body.description.trim() : '';
        if (!title || title.length > 120 || description.length > 4000) {
          throw new RequestError(400, 'Enter a title (3–120 characters) and a description under 4,000 characters.');
        }
        const id = randomUUID();
        const entryMode = body.entryMode === 'transfer' ? 'transfer' : 'free';
        if (entryMode === 'free') {
          const closesAt = body.closesAt;
          if (title.length < 1 || description.length > 500 ||
              !Number.isSafeInteger(closesAt) || closesAt <= now || closesAt > 8.64e15) {
            throw new RequestError(400, 'Enter a title and a future closing time.');
          }
          await db.query(
            'INSERT INTO torn_lucky_draw.campaigns (id, title, description, closes_at, creator_id) VALUES ($1, $2, $3, $4, $5)',
            [id, title, description, closesAt, viewer.id],
          );
          await db.query(
            'INSERT INTO torn_lucky_draw.campaign_events (campaign_id, actor_player_id, event_type, visibility, payload, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
            [id, viewer.id, 'campaign_created', 'public', JSON.stringify({ title }), now],
          );
          return send(201, { id });
        }

        if (!credentialSecret) {
          throw new RequestError(503, 'Verified-transfer campaigns require LUCKY_DRAW_KEY_ENCRYPTION_SECRET to be configured by the site administrator.');
        }
        const audience = body.audience ?? 'all';
        let factionId = body.factionId == null ? null : Number(body.factionId);
        const entryItem = typeof body.entryItem === 'string' ? body.entryItem.trim() : '';
        const quantity = Number(body.quantityPerTicket);
        const prizeMode = body.prizeMode;
        const prizes = body.prizes;
        const depositMode = body.depositMode ?? 'fixed';
        const maximumDeposit = depositMode === 'fixed' ? quantity : Number(body.maximumDeposit);
        const minimumEntries = Number(body.minimumEntries ?? 100);
        const daysAfterThreshold = Number(body.daysAfterThreshold ?? 7);
        const revealDelayHours = Number(body.revealDelayHours ?? 24);
        if (title.length < 3 || !['all', 'new_players', 'faction'].includes(audience) ||
            (audience === 'faction' && factionId !== null && (!Number.isSafeInteger(factionId) || factionId <= 0)) ||
            !entryItem || entryItem.length > 100 || entryItem.toLowerCase() === 'points' ||
            !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 1_000_000_000_000 ||
            !['fixed', 'range'].includes(depositMode) ||
            !Number.isSafeInteger(maximumDeposit) || maximumDeposit < quantity || maximumDeposit > 1_000_000_000_000 ||
            !Number.isSafeInteger(minimumEntries) || minimumEntries < 1 || minimumEntries > 1_000_000 ||
            !Number.isSafeInteger(daysAfterThreshold) || daysAfterThreshold < 1 || daysAfterThreshold > 365 ||
            !Number.isSafeInteger(revealDelayHours) || revealDelayHours < 24 || revealDelayHours > 168 ||
            !['pool', 'fixed'].includes(prizeMode) || !Array.isArray(prizes) || prizes.length < 1 || prizes.length > 50) {
          throw new RequestError(400, 'Check the audience, entry asset and quantity, deposit range, entry threshold, campaign duration, reveal delay and prize settings.');
        }
        let prizeTotal = 0;
        const cleanPrizes = prizes.map(prize => {
          if (prizeMode === 'pool') {
            const percentage = Number(prize?.percentage);
            if (!Number.isFinite(percentage) || percentage <= 0 || percentage > 100 ||
                Math.round(percentage * 100) !== percentage * 100) {
              throw new RequestError(400, 'Each pool prize percentage must be positive with at most two decimal places.');
            }
            prizeTotal += percentage;
            return { percentage };
          }
          const item = typeof prize?.item === 'string' ? prize.item.trim() : '';
          const amount = Number(prize?.quantity);
          if (!item || item.length > 100 || !Number.isSafeInteger(amount) || amount < 1 || amount > 1_000_000_000_000) {
            throw new RequestError(400, 'Each fixed prize needs an item name and a whole positive quantity.');
          }
          return { item, quantity: amount };
        });
        if (prizeMode === 'pool' && prizeTotal > 100) {
          throw new RequestError(400, 'Prize percentages cannot exceed 100% in total.');
        }

        const { rows: [hostCredential] } = await db.query(
          'SELECT encrypted_key FROM torn_lucky_draw.api_credentials WHERE player_id = $1',
          [viewer.id],
        );
        if (!hostCredential) {
          throw new RequestError(409, 'Sign out and sign in again to securely register your host Torn key.');
        }
        const hostKey = decryptTornKey(hostCredential.encrypted_key, credentialSecret);
        if (audience === 'faction' && factionId === null) {
          let faction;
          try { faction = await torn('/user/faction', hostKey); }
          catch { throw new RequestError(503, 'Could not verify the host faction. Check the host key has faction access.'); }
          factionId = Number((faction.faction ?? faction).id);
          if (!Number.isSafeInteger(factionId) || factionId <= 0) {
            throw new RequestError(400, 'A valid host faction could not be verified.');
          }
        }
        const fixedItemPrizes = prizeMode === 'fixed'
          ? cleanPrizes.filter(prize => prize.item.trim().toLowerCase() !== 'cash') : [];
        const needsMediator = entryItem.toLowerCase() !== 'cash' || fixedItemPrizes.length > 0;
        let mediatorKey = null;
        let mediatorItems = [];
        if (needsMediator) {
          const { rows: [mediatorCredential] } = await db.query(
            'SELECT encrypted_key FROM torn_lucky_draw.api_credentials WHERE player_id = $1', [4317919],
          );
          if (!mediatorCredential) {
            throw new RequestError(409, 'Unnyan must sign in to Torn Lucky Draw with his Torn API key before item campaigns can be created.');
          }
          mediatorKey = decryptTornKey(mediatorCredential.encrypted_key, credentialSecret);
          try {
            const catalogue = await torn('/torn/items', mediatorKey);
            mediatorItems = Array.isArray(catalogue.items) ? catalogue.items : Object.values(catalogue.items ?? {});
          } catch {
            throw new RequestError(503, 'Unnyan’s Torn key must have item access so the mediator can verify item custody.');
          }
        }
        let entryItemId = null;
        if (entryItem.toLowerCase() !== 'cash') {
          const match = mediatorItems.find(item => String(item?.name ?? '').trim().toLowerCase() === entryItem.toLowerCase());
          if (!Number.isSafeInteger(Number(match?.id)) || Number(match.id) <= 0) {
            throw new RequestError(400, 'Choose an entry item that exists in Torn’s item catalogue.');
          }
          entryItemId = Number(match.id);
        }
        const mediatorPrizeRequirements = fixedItemPrizes.map(prize => {
          const match = mediatorItems.find(item => String(item?.name ?? '').trim().toLowerCase() === prize.item.toLowerCase());
          if (!Number.isSafeInteger(Number(match?.id)) || Number(match.id) <= 0) {
            throw new RequestError(400, 'Prize item "' + prize.item + '" does not exist in Torn’s item catalogue.');
          }
          return { item_id: Number(match.id), item: String(match.name), quantity: Number(prize.quantity) };
        });
        const mediatorPrizeToken = mediatorPrizeRequirements.length
          ? 'MP-' + randomBytes(10).toString('hex').toUpperCase() : null;
        const mediatorPrizeStatus = mediatorPrizeRequirements.length ? 'awaiting_deposit' : 'not_required';
        const transferOwnerId = entryItem.toLowerCase() === 'cash' ? viewer.id : 4317919;
        const entryToken = 'TH-' + randomBytes(10).toString('hex').toUpperCase();
        const syncParameters = { from: String(Math.floor(now / 1000)), limit: '100' };
        await db.transaction(async tx => {
          await tx.query(`
            INSERT INTO torn_lucky_draw.campaigns (
              id, title, description, closes_at, creator_id, entry_mode, audience, faction_id,
              entry_token, entry_verification, entry_item, entry_item_id, quantity_per_ticket, max_tickets_per_player,
              prize_mode, prizes, deposit_mode, maximum_deposit, minimum_entries,
              days_after_threshold, closing_policy, reveal_delay_hours, fair_entry_rules,
              mediator_player_id, mediator_prize_token, mediator_prize_requirements, mediator_prize_status, mediator_enabled
            ) VALUES (
              $1, $2, $3, NULL, $4, 'transfer', $5, $6, $7, 'token', $8, $9, $10, 1,
              $11, $12, $13, $14, $15, $16, 'entry_threshold', $17, true,
              4317919, $18, $19, $20, $21
            )
          `, [
            id, title, description, viewer.id, audience, factionId, entryToken, entryItem,
            entryItemId, quantity, prizeMode, JSON.stringify(cleanPrizes), depositMode, maximumDeposit,
            minimumEntries, daysAfterThreshold, revealDelayHours, mediatorPrizeToken,
            JSON.stringify(mediatorPrizeRequirements), mediatorPrizeStatus, needsMediator,
          ]);
          await tx.query(
            'INSERT INTO torn_lucky_draw.sync_state (campaign_id, owner_player_id, parameters) VALUES ($1, $2, $3)',
            [id, transferOwnerId, syncParameters],
          );
          if (mediatorPrizeRequirements.length) {
            await tx.query(
              'INSERT INTO torn_lucky_draw.mediator_sync_state (campaign_id, owner_player_id, parameters) VALUES ($1, $2, $3)',
              [id, 4317919, syncParameters],
            );
          }
          await tx.query(
            'INSERT INTO torn_lucky_draw.campaign_events (campaign_id, actor_player_id, event_type, visibility, payload, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
            [id, viewer.id, 'campaign_created', 'public', JSON.stringify({ title }), now],
          );
        });
        return send(201, { id, entryToken, mediatorPrizeToken, mediatorPlayerId: needsMediator ? 4317919 : null, mediatorPrizeRequirements });
      }

      const enrollMatch = /^\/api\/draws\/([a-f0-9-]{36})\/enroll$/.exec(pathname);
      if (enrollMatch) {
        stage = 'campaign_enroll';
        const { rows: [campaign] } = await db.query(
          'SELECT * FROM torn_lucky_draw.campaigns WHERE id = $1',
          [enrollMatch[1]],
        );
        if (!campaign) throw new RequestError(404, 'Campaign not found.');
        if (campaign.entry_mode !== 'transfer') throw new RequestError(400, 'Only transfer campaigns use enrollment.');
        if (['awaiting_deposit', 'review_required'].includes(campaign.mediator_prize_status)) throw new RequestError(409, 'Item prizes must be received and verified by Unnyan before enrollment opens.');
        if (String(campaign.creator_id) === String(viewer.id)) throw new RequestError(403, 'Hosts cannot enroll in their own campaigns.');
        if (campaign.paused_at != null) throw new RequestError(409, 'This campaign is temporarily paused by its host.');
        if (campaign.cancelled_at !== null || campaign.drawn_at !== null || (campaign.closes_at !== null && Number(campaign.closes_at) <= now)) {
          throw new RequestError(409, 'Enrollment is closed.');
        }
        const eligibility = await checkCampaignEligibility({
          database: db, campaign, playerId: viewer.id, credentialSecret, torn,
        });
        if (!eligibility.eligible) throw new RequestError(403, eligibility.reason);
        await db.query(`
          INSERT INTO torn_lucky_draw.enrollments (
            campaign_id, player_id, player_name, enrolled_at, verified_level, verified_faction_id
          ) VALUES ($1, $2, $3, $4, $5, $6)
          ON CONFLICT (campaign_id, player_id) DO UPDATE SET
            player_name = EXCLUDED.player_name,
            verified_level = EXCLUDED.verified_level,
            verified_faction_id = EXCLUDED.verified_faction_id
        `, [campaign.id, viewer.id, viewer.name, now, eligibility.level, eligibility.factionId]);
        await db.query(
          'INSERT INTO torn_lucky_draw.campaign_events (campaign_id, actor_player_id, event_type, visibility, payload, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
          [campaign.id, viewer.id, 'player_enrolled', 'participant', JSON.stringify({ playerName: viewer.name }), now],
        );
        return send(200, { enrolled: true, entryToken: campaign.entry_token });
      }

      const syncMatch = /^\/api\/draws\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\/sync$/.exec(pathname);
      if (syncMatch) {
        stage = 'transfer_sync';
        const { rows: [syncCampaign] } = await db.query(`
          SELECT c.paused_at, s.owner_player_id
            FROM torn_lucky_draw.campaigns c
            JOIN torn_lucky_draw.sync_state s ON s.campaign_id = c.id
           WHERE c.id = $1
        `, [syncMatch[1]]);
        if (!syncCampaign) throw new RequestError(404, 'Campaign not found.');
        if (String(syncCampaign.owner_player_id) !== String(viewer.id) && !adminIds.has(String(viewer.id))) {
          throw new RequestError(403, 'Only the configured receiving account or a platform administrator can synchronize this campaign.');
        }
        if (syncCampaign.paused_at != null) throw new RequestError(409, 'Resume the campaign before synchronizing transfers.');
        const result = await syncCampaignPage({
          database: db, campaignId: syncMatch[1], ownerId: Number(syncCampaign.owner_player_id),
          credentialSecret, torn, now,
        });
        const finalization = await finalizeTransferCampaign(db, syncMatch[1], now);
        return send(200, { ...result, finalization });
      }

      const overrideMatch = /^\/api\/draws\/([a-f0-9-]{36})\/winners\/(\d+)\/override$/.exec(pathname);
      if (overrideMatch) {
        if (!adminIds.has(String(viewer.id))) throw new RequestError(403, 'This action is restricted to Lucky Draw administrators.');
        const replacementId = Number(body.replacementPlayerId);
        const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
        if (!Number.isSafeInteger(replacementId) || replacementId <= 0 || reason.length < 5 || reason.length > 2000) {
          throw new RequestError(400, 'Provide a valid replacement player ID and an internal reason (5–2,000 characters).');
        }
        await db.transaction(async tx => {
          const { rows: [campaign] } = await tx.query(
            'SELECT reveal_at, drawn_at FROM torn_lucky_draw.campaigns WHERE id = $1 FOR UPDATE',
            [overrideMatch[1]],
          );
          if (!campaign || campaign.drawn_at === null || campaign.reveal_at === null) throw new RequestError(404, 'Sealed campaign results were not found.');
          if (now < Number(campaign.reveal_at) - 86400000 || now >= Number(campaign.reveal_at)) {
            throw new RequestError(409, 'Winner replacement is allowed only during the final 24 hours before reveal.');
          }
          const { rows: [candidate] } = await tx.query(
            "SELECT player_id, player_name FROM torn_lucky_draw.submissions WHERE campaign_id = $1 AND player_id = $2 AND status = 'approved' LIMIT 1",
            [overrideMatch[1], replacementId],
          );
          if (!candidate) throw new RequestError(400, 'The replacement must be a verified entrant in this campaign.');
          const { rows: [current] } = await tx.query(
            'SELECT player_id FROM torn_lucky_draw.winners WHERE campaign_id = $1 AND prize_rank = $2 FOR UPDATE',
            [overrideMatch[1], Number(overrideMatch[2])],
          );
          if (!current) throw new RequestError(404, 'Prize tier not found.');
          if (Number(current.player_id) === replacementId) throw new RequestError(400, 'Choose a different replacement player.');
          const { rows: [duplicate] } = await tx.query(
            'SELECT 1 FROM torn_lucky_draw.winners WHERE campaign_id = $1 AND player_id = $2 AND prize_rank <> $3',
            [overrideMatch[1], replacementId, Number(overrideMatch[2])],
          );
          if (duplicate) throw new RequestError(409, 'This player already holds another prize in the campaign.');
          await tx.query(`
            INSERT INTO torn_lucky_draw.winner_override_audit (
              campaign_id, prize_rank, previous_player_id, replacement_player_id,
              internal_reason, changed_by, changed_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7)
          `, [overrideMatch[1], Number(overrideMatch[2]), current.player_id, replacementId, reason, viewer.id, now]);
          await tx.query(
            `UPDATE torn_lucky_draw.winners SET player_id = $3, player_name = $4, original_player_name = $4, prize_token = 'PR-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 20)), prize_verified_at = NULL, prize_received_log_id = NULL, payment_reference = NULL, paid_at = NULL, received_at = NULL WHERE campaign_id = $1 AND prize_rank = $2`,
            [overrideMatch[1], Number(overrideMatch[2]), replacementId, candidate.player_name],
          );
          if (Number(overrideMatch[2]) === 1) {
            await tx.query(
              'UPDATE torn_lucky_draw.campaigns SET winner_id = $2, winner_name = $3 WHERE id = $1',
              [overrideMatch[1], replacementId, candidate.player_name],
            );
          }
        });
        return send(200, { replaced: true });
      }

      const excludeMatch = /^\/api\/draws\/([a-f0-9-]{36})\/receipts\/([A-Za-z0-9._~-]{1,200})\/exclude$/.exec(pathname);
      if (excludeMatch) {
        const note = typeof body.note === 'string' ? body.note.trim() : '';
        if (note.length < 3 || note.length > 2000) throw new RequestError(400, 'Explain why this receipt is excluded (3–2,000 characters).');
        await db.transaction(async tx => {
          const { rows: [campaign] } = await tx.query(
            'SELECT creator_id, mediator_player_id, entry_item, mediator_enabled, drawn_at, cancelled_at FROM torn_lucky_draw.campaigns WHERE id = $1 FOR UPDATE',
            [excludeMatch[1]],
          );
          if (!campaign) throw new RequestError(404, 'Campaign not found.');
          if (String(campaign.creator_id) !== String(viewer.id)) throw new RequestError(403, 'Only the host can exclude a receipt.');
          if (campaign.drawn_at !== null || campaign.cancelled_at !== null) throw new RequestError(409, 'The campaign is already final.');
          const { rows: [receipt] } = await tx.query(
            "UPDATE torn_lucky_draw.receipts SET state = 'refund', reason = $3 WHERE campaign_id = $1 AND log_id = $2 AND state IN ('awaiting_eligibility', 'counted') RETURNING *",
            [excludeMatch[1], excludeMatch[2], note],
          );
          if (!receipt) throw new RequestError(404, 'Receipt is not eligible for host review or was already resolved.');
          {
            const { rows: [submission] } = await tx.query(
              'DELETE FROM torn_lucky_draw.submissions WHERE campaign_id = $1 AND transfer_reference = $2 RETURNING quantity',
              [excludeMatch[1], receipt.log_id],
            );
            if (submission) {
              await tx.query(
                'UPDATE torn_lucky_draw.campaigns SET pool_quantity = greatest(0, pool_quantity - $2) WHERE id = $1',
                [excludeMatch[1], submission.quantity],
              );
            }
          }
          const refundFrom = campaign.mediator_enabled && String(campaign.entry_item).toLowerCase() !== 'cash'
            ? campaign.mediator_player_id : campaign.creator_id;
          await tx.query(`
            INSERT INTO torn_lucky_draw.refund_tasks (campaign_id, log_id, sender_player_id, kind, assets, reason, refund_from_player_id)
            VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING
          `, [excludeMatch[1], receipt.log_id, receipt.sender_player_id, receipt.kind, JSON.stringify(receipt.assets), note, refundFrom]);
        });
        return send(200, { excluded: true, refundQueued: true });
      }

      // Refund receipt is never host-declared; only recipient Torn logs can verify it.

      const cancelMatch = /^\/api\/draws\/([a-f0-9-]{36})\/cancel$/.exec(pathname);
      if (cancelMatch) {
        const note = typeof body.note === 'string' ? body.note.trim() : '';
        if (note.length < 3 || note.length > 2000) throw new RequestError(400, 'Give a cancellation reason (3–2,000 characters).');
        const cancellation = await db.transaction(async tx => {
          const { rows: [campaign] } = await tx.query(
            'SELECT creator_id, mediator_player_id, entry_item, mediator_enabled, drawn_at, cancelled_at FROM torn_lucky_draw.campaigns WHERE id = $1 FOR UPDATE',
            [cancelMatch[1]],
          );
          if (!campaign) throw new RequestError(404, 'Campaign not found.');
          if (String(campaign.creator_id) !== String(viewer.id)) throw new RequestError(403, 'Only the host can cancel this campaign.');
          if (campaign.drawn_at !== null || campaign.cancelled_at !== null) throw new RequestError(409, 'The campaign is already final.');
          await tx.query(
            'UPDATE torn_lucky_draw.campaigns SET cancelled_at = $2, cancellation_reason = $3 WHERE id = $1',
            [cancelMatch[1], now, note],
          );
          const { rows: receipts } = await tx.query(
            "UPDATE torn_lucky_draw.receipts SET state = 'refund', reason = $2 WHERE campaign_id = $1 AND state IN ('counted', 'pending', 'awaiting_eligibility') RETURNING *",
            [cancelMatch[1], 'Campaign cancelled: ' + note],
          );
          let refundsQueued = 0;
          for (const receipt of receipts) {
            const result = await tx.query(`
              INSERT INTO torn_lucky_draw.refund_tasks (campaign_id, log_id, sender_player_id, kind, assets, reason, refund_from_player_id)
              VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING
            `, [cancelMatch[1], receipt.log_id, receipt.sender_player_id, receipt.kind, JSON.stringify(receipt.assets), 'Campaign cancelled: ' + note,
              campaign.mediator_enabled && String(campaign.entry_item).toLowerCase() !== 'cash' ? campaign.mediator_player_id : campaign.creator_id]);
            refundsQueued += result.rowCount ?? 0;
          }
          if (campaign.mediator_enabled) {
            const { rows: deposits } = await tx.query(
              'SELECT log_id, sender_player_id, assets FROM torn_lucky_draw.mediator_deposits WHERE campaign_id = $1 ORDER BY received_at, log_id',
              [cancelMatch[1]],
            );
            for (const deposit of deposits) {
              const result = await tx.query(`
                INSERT INTO torn_lucky_draw.refund_tasks (
                  campaign_id, log_id, sender_player_id, kind, assets, reason, refund_from_player_id
                ) VALUES ($1, $2, $3, 'item', $4, $5, $6) ON CONFLICT DO NOTHING
              `, [cancelMatch[1], 'mediator-prize:' + deposit.log_id, deposit.sender_player_id,
                JSON.stringify(deposit.assets), 'Campaign cancelled: ' + note, campaign.mediator_player_id]);
              refundsQueued += result.rowCount ?? 0;
            }
            if (deposits.some(deposit => Number(deposit.sender_player_id) === Number(campaign.creator_id))) {
              await tx.query(
                'INSERT INTO torn_lucky_draw.notifications (id, player_id, campaign_id, event_type, title, message, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (player_id, campaign_id, event_type) DO NOTHING',
                [randomUUID(), campaign.creator_id, cancelMatch[1], 'mediator_prize_refund_queued', 'Item prize return queued',
                  'The campaign was cancelled. Your item prize deposit is in Unnyan’s return queue and will be marked received only after your incoming Torn log verifies it.', now],
              );
            }
          }
          const { rows: participants } = await tx.query(`
            SELECT DISTINCT participant.player_id
              FROM (
                SELECT player_id FROM torn_lucky_draw.entries WHERE campaign_id = $1
                UNION SELECT player_id FROM torn_lucky_draw.enrollments WHERE campaign_id = $1
                UNION SELECT player_id FROM torn_lucky_draw.submissions WHERE campaign_id = $1
                UNION SELECT sender_player_id AS player_id FROM torn_lucky_draw.receipts WHERE campaign_id = $1
              ) participant
              JOIN torn_lucky_draw.accounts a ON a.player_id = participant.player_id
          `, [cancelMatch[1]]);
          const message = 'This campaign was cancelled by its host. If your transfer is due for a refund, the responsible account (the host or Unnyan as item mediator) has been notified. Open the campaign to follow its refund status; completion is confirmed only from your incoming Torn logs.';
          for (const participant of participants) {
            await tx.query(
              'INSERT INTO torn_lucky_draw.notifications (id, player_id, campaign_id, event_type, title, message, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (player_id, campaign_id, event_type) DO NOTHING',
              [randomUUID(), participant.player_id, cancelMatch[1], 'campaign_cancelled', 'Campaign cancelled', message, now],
            );
          }
          await tx.query(
            'INSERT INTO torn_lucky_draw.campaign_events (campaign_id, actor_player_id, event_type, visibility, payload, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
            [cancelMatch[1], viewer.id, 'campaign_cancelled', 'public', JSON.stringify({ reason: note, refunds_queued: refundsQueued }), now],
          );
          return { refundsQueued, participantsNotified: participants.length };
        });
        return send(200, { cancelled: true, ...cancellation });
      }

      const nameMatch = /^\/api\/draws\/([a-f0-9-]{36})\/winners\/(\d+)\/name$/.exec(pathname);
      if (nameMatch) {
        const newName = typeof body.name === 'string' ? body.name.trim() : '';
        const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
        if (!newName || newName.length > 100 || reason.length < 3 || reason.length > 2000) {
          throw new RequestError(400, 'Enter a display name (1–100 characters) and correction reason (3–2,000 characters).');
        }
        await db.transaction(async tx => {
          const { rows: [campaign] } = await tx.query(
            'SELECT creator_id, reveal_at FROM torn_lucky_draw.campaigns WHERE id = $1 FOR UPDATE',
            [nameMatch[1]],
          );
          if (!campaign) throw new RequestError(404, 'Campaign not found.');
          if (String(campaign.creator_id) !== String(viewer.id)) throw new RequestError(403, 'Only the host can correct a winner display name.');
          if (campaign.reveal_at == null || Number(campaign.reveal_at) > now) throw new RequestError(409, 'Winner names can be corrected only after the results are revealed.');
          const { rows: [winner] } = await tx.query(
            'SELECT player_id, player_name FROM torn_lucky_draw.winners WHERE campaign_id = $1 AND prize_rank = $2 FOR UPDATE',
            [nameMatch[1], Number(nameMatch[2])],
          );
          if (!winner) throw new RequestError(404, 'Winner not found.');
          if (winner.player_name === newName) throw new RequestError(400, 'The display name is unchanged.');
          await tx.query(
            'INSERT INTO torn_lucky_draw.name_audit (campaign_id, prize_rank, old_name, new_name, reason, changed_at) VALUES ($1, $2, $3, $4, $5, $6)',
            [nameMatch[1], Number(nameMatch[2]), winner.player_name, newName, reason, now],
          );
          await tx.query(
            'UPDATE torn_lucky_draw.winners SET player_name = $3, name_corrected_at = $4, name_correction_reason = $5 WHERE campaign_id = $1 AND prize_rank = $2',
            [nameMatch[1], Number(nameMatch[2]), newName, now, reason],
          );
          if (Number(nameMatch[2]) === 1) {
            await tx.query('UPDATE torn_lucky_draw.campaigns SET winner_name = $2 WHERE id = $1', [nameMatch[1], newName]);
          }
        });
        return send(200, { corrected: true });
      }

      // Prize receipt is never manually declared; only the winner's incoming Torn logs can verify it.

      const match = /^\/api\/draws\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\/(enter|report|feedback|dispute)$/.exec(pathname);
      if (!match) throw new RequestError(404, 'Page not found.');
      const id = match[1];
      if (match[2] === 'report') {
        const details = typeof body.details === 'string' ? body.details.trim() : '';
        if (details.length < 10 || details.length > 1000) {
          throw new RequestError(400, 'Describe what happened in 10–1,000 characters.');
        }
        stage = 'draw_report';
        const { rows: [campaign] } = await db.query(
          'SELECT creator_id FROM torn_lucky_draw.campaigns WHERE id = $1', [id],
        );
        if (!campaign) throw new RequestError(404, 'Draw not found.');
        if (String(campaign.creator_id) === String(viewer.id)) {
          throw new RequestError(403, 'You cannot report your own draw.');
        }
        await db.query(
          'INSERT INTO torn_lucky_draw.draw_reports (campaign_id, reporter_id, details) VALUES ($1, $2, $3) ON CONFLICT (campaign_id, reporter_id) DO NOTHING',
          [id, viewer.id, details],
        );
        return send(200, { reported: true });
      }
      if (match[2] === 'feedback' || match[2] === 'dispute') {
        const categoryValues = ['prize_not_received', 'refund_not_received', 'entry_issue', 'fairness_concern', 'communication', 'other'];
        const verifyEligibility = async tx => {
          const { rows: [campaign] } = await tx.query(
            'SELECT creator_id, drawn_at, cancelled_at FROM torn_lucky_draw.campaigns WHERE id = $1 FOR UPDATE', [id],
          );
          if (!campaign) throw new RequestError(404, 'Campaign not found.');
          if (String(campaign.creator_id) === String(viewer.id)) throw new RequestError(403, 'Hosts cannot review or dispute their own campaigns.');
          if (campaign.drawn_at == null && campaign.cancelled_at == null) {
            throw new RequestError(409, 'Feedback is available after the campaign is finalized or cancelled.');
          }
          const { rows: [participant] } = await tx.query(`
            SELECT 1
            WHERE EXISTS (SELECT 1 FROM torn_lucky_draw.entries WHERE campaign_id = $1 AND player_id = $2)
               OR EXISTS (SELECT 1 FROM torn_lucky_draw.receipts WHERE campaign_id = $1 AND sender_player_id = $2 AND state IN ('counted', 'refund', 'awaiting_eligibility'))
               OR EXISTS (SELECT 1 FROM torn_lucky_draw.submissions WHERE campaign_id = $1 AND player_id = $2 AND status = 'approved')
               OR EXISTS (SELECT 1 FROM torn_lucky_draw.winners WHERE campaign_id = $1 AND player_id = $2)
               OR EXISTS (SELECT 1 FROM torn_lucky_draw.refund_tasks WHERE campaign_id = $1 AND sender_player_id = $2)
          `, [id, viewer.id]);
          if (!participant) throw new RequestError(403, 'Only verified campaign participants can submit host feedback or a dispute.');
          return campaign;
        };
        if (match[2] === 'feedback') {
          const rating = Number(body.rating);
          const note = typeof body.note === 'string' ? body.note.trim() : '';
          if (!Number.isInteger(rating) || rating < 1 || rating > 5 || note.length > 1000) {
            throw new RequestError(400, 'Choose a rating from 1 to 5. Optional private feedback must be 1,000 characters or fewer.');
          }
          let created = false;
          await db.transaction(async tx => {
            const campaign = await verifyEligibility(tx);
            const result = await tx.query(`
              INSERT INTO torn_lucky_draw.host_feedback (campaign_id, reporter_id, host_id, rating, private_note)
              VALUES ($1, $2, $3, $4, $5)
              ON CONFLICT (campaign_id, reporter_id) DO NOTHING
            `, [id, viewer.id, campaign.creator_id, rating, note]);
            created = result.rowCount > 0;
          });
          return send(200, { submitted: true, created });
        }
        const category = typeof body.category === 'string' ? body.category : '';
        const details = typeof body.details === 'string' ? body.details.trim() : '';
        if (!categoryValues.includes(category) || details.length < 10 || details.length > 2000) {
          throw new RequestError(400, 'Choose a dispute category and describe the issue in 10–2,000 characters.');
        }
        let created = false;
        await db.transaction(async tx => {
          const campaign = await verifyEligibility(tx);
          const result = await tx.query(`
            INSERT INTO torn_lucky_draw.host_disputes (id, campaign_id, reporter_id, host_id, category, details)
            VALUES ($1, $2, $3, $4, $5, $6)
            ON CONFLICT (campaign_id, reporter_id) DO NOTHING
          `, [randomUUID(), id, viewer.id, campaign.creator_id, category, details]);
          created = result.rowCount > 0;
        });
        return send(200, { submitted: true, created });
      }
      await db.transaction(async tx => {
        const { rows: [draw] } = await tx.query(
          'SELECT closes_at, drawn_at, creator_id FROM torn_lucky_draw.campaigns WHERE id = $1 FOR UPDATE', [id],
        );
        if (!draw) throw new RequestError(404, 'Draw not found.');
        const entry = await tx.query(
          'SELECT 1 FROM torn_lucky_draw.entries WHERE campaign_id = $1 AND player_id = $2', [id, viewer.id],
        );
        if (entry.rows.length) return;
        if (draw.drawn_at !== null || draw.closes_at <= Date.now()) throw new RequestError(409, 'This draw has closed.');
        if (String(viewer.id) === String(draw.creator_id)) throw new RequestError(403, 'Hosts cannot enter their own draws.');
        await tx.query('INSERT INTO torn_lucky_draw.entries VALUES ($1, $2, $3)', [id, viewer.id, viewer.name]);
      });
      return send(200, { entered: true });
    } catch (error) {
      if (error instanceof RequestError || Number.isInteger(error?.status)) {
        return send(error.status, { error: error.message });
      }
      if (stage === 'transfer_sync') {
        if ([7, 16].includes(error?.code)) {
          return send(403, { error: 'The host Torn key needs access to received money/item logs and Torn item data.' });
        }
        if ([5, 8, 14].includes(error?.code)) {
          return send(429, { error: 'Torn request quota reached. Wait before syncing again.' });
        }
        return send(503, { error: 'Could not sync received transfers. Check the host key and retry.' });
      }
      const reference = randomUUID();
      const code = [error?.code, error?.cause?.code].find(value =>
        typeof value === 'string' && /^[A-Z0-9_]{2,40}$/.test(value),
      ) ?? 'UNKNOWN';
      console.error('Lucky Draw request failed', { reference, stage, code, message: error?.message });
      if (res.headersSent) return;
      if (['42P01', '42703', '3F000', '42501'].includes(code)) {
        return send(503, { error: 'Lucky Draw database setup is incomplete.', reference });
      }
      if (['session_lookup', 'draw_list', 'login_rate_limit', 'account_registration', 'account_signin', 'draw_report'].includes(stage)) {
        return send(503, { error: 'Could not complete the request because the Lucky Draw database is unavailable.', reference });
      }
      return send(500, { error: 'Something went wrong. Try again.', reference });
    }
  };
  handler.processDue = processDue;
  handler.processTransferCampaigns = processTransferCampaigns;
  handler.processMediatorPrizeDeposits = processMediatorPrizeDeposits;
  handler.processRefundVerifications = processRefundVerifications;
  handler.processRefundReminders = processRefundReminders;
  handler.processPrizeVerifications = processPrizeVerifications;
  return handler;
}

export function createApp(options) {
  const handler = createRequestHandler({ ...options, serveAssets: true });
  const server = createServer(handler);
  let processing = false;
  const interval = setInterval(async () => {
    if (processing) return;
    processing = true;
    try { await handler.processDue(); } catch { console.error('Could not process scheduled draws.'); }
    finally { processing = false; }
  }, 5000).unref();
  let transferProcessing = false;
  const transferInterval = setInterval(async () => {
    if (transferProcessing) return;
    transferProcessing = true;
    try { await handler.processTransferCampaigns(); await handler.processMediatorPrizeDeposits(); } catch { console.error('Could not process transfer campaigns and mediator deposits.'); }
    finally { transferProcessing = false; }
  }, 60000).unref();
  let refundProcessing = false;
  const refundInterval = setInterval(async () => {
    if (refundProcessing) return;
    refundProcessing = true;
    try { await handler.processRefundVerifications(); await handler.processRefundReminders(); } catch { console.error('Could not process pending refund reminders.'); }
    finally { refundProcessing = false; }
  }, 60000).unref();
  let prizeProcessing = false;
  const prizeInterval = setInterval(async () => {
    if (prizeProcessing) return;
    prizeProcessing = true;
    try { await handler.processPrizeVerifications(); } catch { console.error('Could not verify prize receipt logs.'); }
    finally { prizeProcessing = false; }
  }, 60000).unref();

  server.on('close', () => {
    clearInterval(interval);
    clearInterval(transferInterval);
    clearInterval(refundInterval);
    clearInterval(prizeInterval);
  });
  return server;
}
