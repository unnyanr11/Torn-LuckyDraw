import { createServer } from 'node:http';
import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { tornGet } from './torn.mjs';
import { decryptTornKey, encryptTornKey } from './lucky-draw-credentials.mjs';
import { checkCampaignEligibility } from './lucky-draw-sync.mjs';
import { campaignReceivedLogs, nextReceivedLogParameters, receivedLogTypeIds } from './lucky-draw-logs.mjs';
import { classifyReceivedTransfer } from './lucky-draw-engine.mjs';
import { finalizeTransferCampaign } from './lucky-draw-engine.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const expiry = 12 * 60 * 60 * 1000;
const loadAssets = () => new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/campaign', ['index.html', 'text/html; charset=utf-8']],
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

export function createRequestHandler({ database: db, origin, verify = verifyTornIdentity, serveAssets = false, credentialSecret = process.env.LUCKY_DRAW_KEY_ENCRYPTION_SECRET, torn = tornGet }) {
  const assets = serveAssets ? loadAssets() : new Map();
  const cookie = 'Path=/; HttpOnly; SameSite=Strict' + (origin.startsWith('https:') ? '; Secure' : '');
  const adminIds = new Set(String(process.env.LUCKY_DRAW_ADMIN_IDS ?? '').split(',').map(value => value.trim()).filter(value => /^\d+$/.test(value)));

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

  async function persistVerifiedParticipant(campaign, player, entry, decision, eligibility, now) {
    return db.transaction(async tx => {
      const { rows: [locked] } = await tx.query(
        'SELECT drawn_at, cancelled_at, paused_at, closes_at FROM torn_lucky_draw.campaigns WHERE id = $1 FOR UPDATE',
        [campaign.id],
      );
      if (!locked || locked.drawn_at != null || locked.cancelled_at != null || locked.paused_at != null ||
          (locked.closes_at != null && Number(entry.timestamp) * 1000 >= Number(locked.closes_at))) {
        return { saved: false, reason: 'The campaign is no longer accepting entries.' };
      }
      const { rows: [existing] } = await tx.query(
        "SELECT 1 FROM torn_lucky_draw.submissions WHERE campaign_id = $1 AND player_id = $2 AND status = 'approved' LIMIT 1",
        [campaign.id, player.id],
      );
      if (existing) return { saved: false, reason: 'This player already has a verified entry.' };
      const { rows: [account] } = await tx.query(
        'SELECT player_name FROM torn_lucky_draw.accounts WHERE player_id = $1',
        [player.id],
      );
      const inserted = await tx.query(`
        INSERT INTO torn_lucky_draw.submissions (
          id, campaign_id, player_id, player_name, quantity, tickets, transfer_reference,
          evidence, status, verified_level, verified_faction_id, created_at
        ) VALUES ($1, $2, $3, $4, $5, 1, $6, $7, 'approved', $8, $9, $10)
        ON CONFLICT DO NOTHING RETURNING id
      `, [
        randomUUID(), campaign.id, player.id, account?.player_name ?? player.name ?? ('Player ' + player.id),
        decision.quantity, 'torn-log-' + createHash('sha256').update(String(entry.id)).digest('hex').slice(0, 32),
        'Verified directly against the host Torn log; campaign token matched. Original log payload is not retained.',
        eligibility.level ?? null, eligibility.factionId ?? null, now,
      ]);
      if (!inserted.rows.length) return { saved: false, reason: 'An entry for this transfer was already recorded.' };
      await tx.query(
        'UPDATE torn_lucky_draw.campaigns SET pool_quantity = pool_quantity + $2 WHERE id = $1',
        [campaign.id, decision.quantity],
      );
      await tx.query(
        'INSERT INTO torn_lucky_draw.campaign_events (campaign_id, actor_player_id, event_type, visibility, payload, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
        [campaign.id, player.id, 'entry_verified', 'public',
          JSON.stringify({ playerName: account?.player_name ?? player.name ?? ('Player ' + player.id), quantity: decision.quantity, item: campaign.entry_item }), now],
      );
      await tx.query(
        'INSERT INTO torn_lucky_draw.notifications (id, player_id, campaign_id, event_type, title, message, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (player_id, campaign_id, event_type) DO NOTHING',
        [randomUUID(), player.id, campaign.id, 'entry_verified', 'Entry verified',
          'Your ' + decision.quantity + ' ' + campaign.entry_item + ' transfer has been verified.', now],
      );
      const { rows: [stats] } = await tx.query(
        "SELECT count(*)::integer AS entries FROM torn_lucky_draw.submissions WHERE campaign_id = $1 AND status = 'approved'",
        [campaign.id],
      );
      if (Number(stats.entries) >= Number(campaign.minimum_entries) && campaign.threshold_reached_at == null) {
        await tx.query(
          'UPDATE torn_lucky_draw.campaigns SET threshold_reached_at = $2, closes_at = $3 WHERE id = $1 AND threshold_reached_at IS NULL',
          [campaign.id, now, now + Number(campaign.days_after_threshold) * 86400000],
        );
      }
      return { saved: true };
    });
  }

  async function queueDuplicateTransferRefund(campaign, player, entry, now) {
    const logId = 'duplicate-' + createHash('sha256').update(String(entry.id)).digest('hex').slice(0, 32);
    return db.transaction(async tx => {
      const { rows: [locked] } = await tx.query(
        'SELECT drawn_at, cancelled_at FROM torn_lucky_draw.campaigns WHERE id = $1 FOR UPDATE',
        [campaign.id],
      );
      if (!locked) return false;
      const { rows: [approved] } = await tx.query(
        "SELECT transfer_reference FROM torn_lucky_draw.submissions WHERE campaign_id = $1 AND player_id = $2 AND status = 'approved' ORDER BY created_at, id LIMIT 1",
        [campaign.id, player.id],
      );
      if (!approved) return false;
      const originalReference = 'torn-log-' + createHash('sha256').update(String(entry.id)).digest('hex').slice(0, 32);
      if (approved.transfer_reference === originalReference) return false;
      await tx.query(`
        INSERT INTO torn_lucky_draw.refund_tasks
          (campaign_id, log_id, sender_player_id, kind, assets, reason)
        VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (campaign_id, log_id) DO NOTHING
      `, [campaign.id, logId, player.id, entry.kind, JSON.stringify(entry.assets),
        'Additional valid transfer received after this player already had a verified entry.']);
      return true;
    });
  }

  async function queueInvalidTransferRefund(campaign, player, entry, reason) {
    const logId = 'transfer-' + createHash('sha256').update(String(entry.id)).digest('hex').slice(0, 32);
    return db.transaction(async tx => {
      const { rows: [locked] } = await tx.query(
        'SELECT id FROM torn_lucky_draw.campaigns WHERE id = $1 FOR UPDATE',
        [campaign.id],
      );
      if (!locked) return false;
      await tx.query(`
        INSERT INTO torn_lucky_draw.refund_tasks
          (campaign_id, log_id, sender_player_id, kind, assets, reason)
        VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (campaign_id, log_id) DO NOTHING
      `, [campaign.id, logId, player.id, entry.kind, JSON.stringify(entry.assets), reason]);
      return true;
    });
  }

  const logReadCache = new Map();
  const logReadInFlight = new Map();

  async function readCampaignHostLogs(campaign, now = Date.now(), forceRefresh = false) {
    const cached = logReadCache.get(campaign.id);
    if (!forceRefresh && cached && cached.expiresAt > now) return cached.value;
    if (logReadInFlight.has(campaign.id)) return logReadInFlight.get(campaign.id);
    const pending = (async () => {
      if (!credentialSecret) throw new RequestError(503, 'Campaign log verification is not configured.');
      const { rows: [credential] } = await db.query(
        'SELECT encrypted_key FROM torn_lucky_draw.api_credentials WHERE player_id = $1',
        [campaign.creator_id],
      );
      if (!credential) throw new RequestError(503, 'The host has not connected a Torn API key.');
      const hostKey = decryptTornKey(credential.encrypted_key, credentialSecret);
      const types = receivedLogTypeIds(await torn('/torn/logtypes', hostKey));
      let parameters = {
        from: String(Math.max(0, Math.floor(Number(campaign.created_at ?? now) / 1000))),
        to: String(Math.floor(now / 1000)),
        limit: '100',
      };
      const matches = [];
      let pages = 0;
      let complete = false;
      while (pages < 20) {
        const query = new URLSearchParams({ ...parameters, log: types });
        const payload = await torn('/user/log?' + query.toString(), hostKey);
        matches.push(...campaignReceivedLogs(payload, campaign.entry_token));
        pages++;
        const next = nextReceivedLogParameters(payload, parameters);
        if (next === null) { complete = true; break; }
        parameters = next;
      }
      const value = { matches, complete, checkedAt: now, pages };
      logReadCache.set(campaign.id, { value, expiresAt: now + 15000 });
      return value;
    })();
    logReadInFlight.set(campaign.id, pending);
    try { return await pending; }
    finally { logReadInFlight.delete(campaign.id); }
  }

  const handler = async (req, res) => {
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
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
        return send(200, { viewer: viewer ? { ...viewer, isAdmin: adminIds.has(String(viewer.id)) } : null, campaigns: rows.map(row => row.campaign) });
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
            (SELECT count(DISTINCT player_id) FROM torn_lucky_draw.submissions WHERE campaign_id = $1 AND status = 'approved')::integer AS participant_count,
            (SELECT count(*) FROM torn_lucky_draw.campaigns h WHERE h.creator_id = c.creator_id AND h.drawn_at IS NOT NULL)::integer AS host_completed_campaigns,
            (SELECT count(*) FROM torn_lucky_draw.campaigns h WHERE h.creator_id = c.creator_id AND h.cancelled_at IS NOT NULL)::integer AS host_cancelled_campaigns,
            (SELECT count(*) FROM torn_lucky_draw.winners w JOIN torn_lucky_draw.campaigns h ON h.id = w.campaign_id WHERE h.creator_id = c.creator_id)::integer AS host_prizes_awarded,
            (SELECT count(*) FROM torn_lucky_draw.winners w JOIN torn_lucky_draw.campaigns h ON h.id = w.campaign_id WHERE h.creator_id = c.creator_id AND w.received_at IS NOT NULL)::integer AS host_prizes_received,
            (SELECT count(*) FROM torn_lucky_draw.refund_tasks r JOIN torn_lucky_draw.campaigns h ON h.id = r.campaign_id WHERE h.creator_id = c.creator_id)::integer AS host_refunds_due,
            (SELECT count(*) FROM torn_lucky_draw.refund_tasks r JOIN torn_lucky_draw.campaigns h ON h.id = r.campaign_id WHERE h.creator_id = c.creator_id AND r.refunded_at IS NOT NULL)::integer AS host_refunds_completed
          FROM torn_lucky_draw.campaigns c WHERE c.id = $1
        `, [campaign.id]);
        campaign.entry_count = stats.entry_count;
        campaign.verified_entries = stats.verified_entries;
        campaign.pending_entries = stats.pending_entries;
        campaign.participant_count = stats.participant_count;
        campaign.host_completed_campaigns = stats.host_completed_campaigns;
        campaign.host_cancelled_campaigns = stats.host_cancelled_campaigns;
        const { rows: [hostAccount] } = await db.query(
          'SELECT player_name FROM torn_lucky_draw.accounts WHERE player_id = $1',
          [campaign.creator_id],
        );
        campaign.creator_name = hostAccount?.player_name ?? 'Torn player';
        const isHost = Boolean(viewer && String(viewer.id) === String(campaign.creator_id));
        const isAdmin = Boolean(viewer && adminIds.has(String(viewer.id)));
        const hostApiCredential = isHost
          ? await db.query('SELECT 1 FROM torn_lucky_draw.api_credentials WHERE player_id = $1', [campaign.creator_id])
          : { rows: [] };
        // Read the host's Torn log directly. Matching transfers are evaluated in memory;
        // raw log pages and receipt rows are never written by this verification path.
        let participation = { state: 'not_checked', reason: null, transfer: null, checkedAt: null };
        if (viewer && !isHost && campaign.entry_mode === 'transfer') {
          try {
            const logRead = await readCampaignHostLogs(campaign, now, url.searchParams.get('refresh') === '1');
            const ownMatches = logRead.matches
              .filter(entry => Number(entry.sender) === Number(viewer.id))
              .sort((a, b) => a.timestamp - b.timestamp);
            if (ownMatches.length) {
              const pauseWindows = (await db.query(
                'SELECT paused_at, resumed_at FROM torn_lucky_draw.campaign_pauses WHERE campaign_id = $1',
                [campaign.id],
              )).rows;
              const eligibility = await checkCampaignEligibility({
                database: db, campaign, playerId: viewer.id, credentialSecret, torn,
              });
              const { rows: [existingEntry] } = await db.query(
                "SELECT transfer_reference FROM torn_lucky_draw.submissions WHERE campaign_id = $1 AND player_id = $2 AND status = 'approved' ORDER BY created_at, id LIMIT 1",
                [campaign.id, viewer.id],
              );
              let selected = existingEntry
                ? { state: 'counted', reason: 'A verified entry is already recorded for this player.', entry: null }
                : null;
              const duplicateEntries = [];
              for (const entry of ownMatches) {
                const decision = eligibility.eligible ? classifyReceivedTransfer({
                  campaign,
                  receipt: { sender: entry.sender, timestamp: entry.timestamp, kind: entry.kind, assets: entry.assets },
                  entryItemId: campaign.entry_item_id,
                  alreadyEntered: false,
                  enrolled: true,
                  level: eligibility.level ?? null,
                  factionId: eligibility.factionId ?? null,
                  pausedAtReceipt: pauseWindows.some(window =>
                    entry.timestamp * 1000 >= Number(window.paused_at) &&
                    (window.resumed_at == null || entry.timestamp * 1000 < Number(window.resumed_at))),
                }) : {
                  state: eligibility.reason?.startsWith('Sign in with a valid Torn key') ? 'pending' : 'refund',
                  reason: eligibility.reason,
                };
                if (decision.state === 'counted') {
                  const reference = 'torn-log-' + createHash('sha256').update(String(entry.id)).digest('hex').slice(0, 32);
                  const isOriginal = existingEntry?.transfer_reference === reference;
                  if (isOriginal) {
                    if (!selected?.entry) selected = { state: 'counted', reason: 'Your verified entry is confirmed.', entry, decision };
                    continue;
                  }
                  if (existingEntry) {
                    await queueDuplicateTransferRefund(campaign, viewer, entry, now);
                    continue;
                  }
                  if (selected?.state === 'counted') {
                    duplicateEntries.push(entry);
                    continue;
                  }
                  selected = { state: 'counted', reason: decision.reason, entry, decision };
                } else {
                  if (decision.state === 'refund') {
                    await queueInvalidTransferRefund(campaign, viewer, entry, decision.reason);
                  }
                  if (!selected || selected.state !== 'counted') selected = { ...decision, entry };
                }
              }
              if (selected?.state === 'counted' && !existingEntry && selected.entry) {
                const saved = await persistVerifiedParticipant(
                  campaign, viewer, selected.entry, selected.decision, eligibility, now,
                );
                if (!saved.saved) selected = { state: 'pending', reason: saved.reason, entry: selected.entry };
              }
              if (selected?.state === 'counted') {
                for (const duplicate of duplicateEntries) {
                  await queueDuplicateTransferRefund(campaign, viewer, duplicate, now);
                }
              }
              participation = {
                state: selected?.state === 'counted' ? 'successful' : selected?.state === 'pending' ? 'pending' : 'invalid',
                reason: selected?.reason ?? null,
                transfer: selected?.entry ? { kind: selected.entry.kind, assets: selected.entry.assets, timestamp: selected.entry.timestamp } : null,
                checkedAt: logRead.checkedAt,
              };
            } else {
              participation = {
                state: logRead.complete ? 'awaiting_transfer' : 'checking_incomplete',
                reason: logRead.complete ? null : 'The host log history is too large to verify in one request. Try checking again.',
                transfer: null,
                checkedAt: logRead.checkedAt,
              };
            }
          } catch (error) {
            const reason = error instanceof RequestError
              ? error.message
              : [5, 8, 14].includes(error?.code)
                ? 'The host Torn API request limit was reached. Wait a little and check again.'
                : [7, 16].includes(error?.code)
                  ? 'The host Torn key needs access to received money and item logs.'
                  : 'The host Torn logs could not be checked right now. Try again shortly.';
            participation = {
              state: 'unavailable',
              reason,
              transfer: null,
              checkedAt: now,
            };
          }
        }
        const revealed = campaign.entry_mode !== 'transfer' || (campaign.reveal_at != null && Number(campaign.reveal_at) <= now);
        const publicCampaign = { ...campaign };
        delete publicCampaign.entry_token;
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
          isHost
            ? 'SELECT event_type, visibility, payload, created_at FROM torn_lucky_draw.campaign_events WHERE campaign_id = $1 AND visibility IN (\'public\', \'host\') ORDER BY created_at DESC, id DESC LIMIT 100'
            : 'SELECT event_type, visibility, payload, created_at FROM torn_lucky_draw.campaign_events WHERE campaign_id = $1 AND visibility = \'public\' ORDER BY created_at DESC, id DESC LIMIT 50',
          [campaign.id],
        );
        const submissions = viewer
          ? await db.query(
            isHost || isAdmin
              ? 'SELECT id, player_id, player_name, quantity, tickets, status, review_note, created_at, verified_level, verified_faction_id, refunded_at, refund_reference FROM torn_lucky_draw.submissions WHERE campaign_id = $1 ORDER BY created_at, id'
              : 'SELECT id, player_id, player_name, quantity, tickets, status, created_at, refunded_at, refund_reference FROM torn_lucky_draw.submissions WHERE campaign_id = $1 AND player_id = $2 ORDER BY created_at, id',
            isHost || isAdmin ? [campaign.id] : [campaign.id, viewer.id],
          )
          : { rows: [] };
        const refunds = viewer
          ? await db.query(
            isHost || isAdmin
              ? 'SELECT log_id, sender_player_id, kind, assets, reason, refunded_at, refund_reference FROM torn_lucky_draw.refund_tasks WHERE campaign_id = $1 ORDER BY log_id'
              : 'SELECT log_id, sender_player_id, kind, assets, reason, refunded_at, refund_reference FROM torn_lucky_draw.refund_tasks WHERE campaign_id = $1 AND sender_player_id = $2 ORDER BY log_id',
            isHost || isAdmin ? [campaign.id] : [campaign.id, viewer.id],
          )
          : { rows: [] };
        const adminOverrideWindow = isAdmin && campaign.reveal_at != null && now >= Number(campaign.reveal_at) - 86400000 && now < Number(campaign.reveal_at);
        const winners = revealed || adminOverrideWindow
          ? await db.query(
            'SELECT prize_rank, player_id, player_name, prize_item, quantity, percentage, payment_reference, paid_at, received_at FROM torn_lucky_draw.winners WHERE campaign_id = $1 ORDER BY prize_rank',
            [campaign.id],
          )
          : { rows: [] };

        return send(200, {
          campaign: publicCampaign, isHost, isAdmin, hostApiConnected: hostApiCredential.rows.length > 0, enrolled: participation.state === 'successful', participation,
          entryToken: viewer || isHost ? campaign.entry_token : null,
          refundToken: isHost ? campaign.refund_token : null,
          isFavorite, activity: activity.rows,
          submissions: submissions.rows,
          refunds: refunds.rows, winners: winners.rows,
        });
      }

      if (req.method === 'GET' && pathname === '/api/admin/reports') {
        if (!viewer || !adminIds.has(String(viewer.id))) throw new RequestError(403, 'This page is restricted to Lucky Draw administrators.');
        const { rows } = await db.query(`
          SELECT r.campaign_id, r.reporter_id, reporter.player_name AS reporter_name,
            r.details, r.created_at, r.reviewed_at, r.status, r.resolution_note,
            r.reviewed_by, reviewer.player_name AS reviewer_name, c.title AS campaign_title,
            c.creator_id AS host_id, host.player_name AS host_name
          FROM torn_lucky_draw.draw_reports r
          JOIN torn_lucky_draw.campaigns c ON c.id = r.campaign_id
          LEFT JOIN torn_lucky_draw.accounts reporter ON reporter.player_id = r.reporter_id
          LEFT JOIN torn_lucky_draw.accounts reviewer ON reviewer.player_id = r.reviewed_by
          LEFT JOIN torn_lucky_draw.accounts host ON host.player_id = c.creator_id
          ORDER BY CASE WHEN r.status = 'pending' THEN 0 ELSE 1 END, r.created_at DESC
          LIMIT 200
        `);
        return send(200, { reports: rows });
      }

      const reportReviewMatch = /^\/api\/admin\/reports\/([a-f0-9-]{36})\/(\d+)\/review$/.exec(pathname);
      if (req.method === 'POST' && reportReviewMatch) {
        if (!viewer || !adminIds.has(String(viewer.id))) throw new RequestError(403, 'This action is restricted to Lucky Draw administrators.');
        const reviewBody = await readJson(req);
        const status = reviewBody.status;
        const note = typeof reviewBody.note === 'string' ? reviewBody.note.trim() : '';
        if (!['reviewed_action', 'reviewed_no_action'].includes(status) || note.length < 5 || note.length > 1000) {
          throw new RequestError(400, 'Choose an outcome and provide a 5–1,000 character review note.');
        }
        const { rows } = await db.query(
          `UPDATE torn_lucky_draw.draw_reports
           SET status = $3, resolution_note = $4, reviewed_by = $5, reviewed_at = $6
           WHERE campaign_id = $1 AND reporter_id = $2
           RETURNING campaign_id`,
          [reportReviewMatch[1], Number(reportReviewMatch[2]), status, note, viewer.id, now],
        );
        if (!rows.length) throw new RequestError(404, 'Report not found.');
        await db.query(
          `INSERT INTO torn_lucky_draw.notifications
            (id, player_id, campaign_id, event_type, title, message, created_at)
           VALUES ($1, $2, $3, 'report_reviewed', $4, $5, $6)
           ON CONFLICT (player_id, campaign_id, event_type)
           DO UPDATE SET title = EXCLUDED.title, message = EXCLUDED.message,
             created_at = EXCLUDED.created_at, read_at = NULL`,
          [crypto.randomUUID(), Number(reportReviewMatch[2]), reportReviewMatch[1],
            'Your campaign report was reviewed',
            status === 'reviewed_action' ? 'The Lucky Draw team reviewed your report and recorded action.' : 'The Lucky Draw team reviewed your report and did not take further action.',
            now],
        );
        return send(200, { reviewed: true, status });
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
        let entryItemId = null;
        if (entryItem.toLowerCase() !== 'cash') {
          let catalogue;
          try { catalogue = await torn('/torn/items', hostKey); }
          catch { throw new RequestError(503, 'Could not load Torn item names. Check that the host key has Torn item access.'); }
          const items = Array.isArray(catalogue.items) ? catalogue.items : Object.values(catalogue.items ?? {});
          const match = items.find(item => String(item?.name ?? '').trim().toLowerCase() === entryItem.toLowerCase());
          if (!Number.isSafeInteger(Number(match?.id)) || Number(match.id) <= 0) {
            throw new RequestError(400, 'Choose an item name that exists in Torn’s item catalogue.');
          }
          entryItemId = Number(match.id);
        }
        const entryToken = 'TH-' + randomBytes(10).toString('hex').toUpperCase();
        const refundToken = 'RF-' + randomBytes(10).toString('hex').toUpperCase();
        const syncParameters = { from: String(Math.floor(now / 1000)), limit: '100' };
        await db.transaction(async tx => {
          await tx.query(`
            INSERT INTO torn_lucky_draw.campaigns (
              id, title, description, closes_at, creator_id, entry_mode, audience, faction_id,
              entry_token, refund_token, entry_verification, entry_item, entry_item_id, quantity_per_ticket, max_tickets_per_player,
              prize_mode, prizes, deposit_mode, maximum_deposit, minimum_entries,
              days_after_threshold, closing_policy, reveal_delay_hours, fair_entry_rules
            ) VALUES (
              $1, $2, $3, NULL, $4, 'transfer', $5, $6, $7, $8, 'token', $9, $10, $11, 1,
              $11, $12, $13, $14, $15, $16, 'entry_threshold', $17, true
            )
          `, [
            id, title, description, viewer.id, audience, factionId, entryToken, refundToken, entryItem,
            entryItemId, quantity, prizeMode, JSON.stringify(cleanPrizes), depositMode, maximumDeposit,
            minimumEntries, daysAfterThreshold, revealDelayHours,
          ]);
          await tx.query(
            'INSERT INTO torn_lucky_draw.sync_state (campaign_id, owner_player_id, parameters) VALUES ($1, $2, $3)',
            [id, viewer.id, syncParameters],
          );
          await tx.query(
            'INSERT INTO torn_lucky_draw.campaign_events (campaign_id, actor_player_id, event_type, visibility, payload, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
            [id, viewer.id, 'campaign_created', 'public', JSON.stringify({ title }), now],
          );
        });
        return send(201, { id, entryToken, refundToken });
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
            "SELECT player_id, player_name FROM torn_lucky_draw.submissions WHERE campaign_id = $1 AND player_id = $2 AND status = 'approved' AND refunded_at IS NULL LIMIT 1",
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
            'UPDATE torn_lucky_draw.winners SET player_id = $3, player_name = $4, original_player_name = $4, payment_reference = NULL, paid_at = NULL, received_at = NULL WHERE campaign_id = $1 AND prize_rank = $2',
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
            'SELECT creator_id, drawn_at, cancelled_at FROM torn_lucky_draw.campaigns WHERE id = $1 FOR UPDATE',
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
          await tx.query(`
            INSERT INTO torn_lucky_draw.refund_tasks (campaign_id, log_id, sender_player_id, kind, assets, reason)
            VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING
          `, [excludeMatch[1], receipt.log_id, receipt.sender_player_id, receipt.kind, JSON.stringify(receipt.assets), note]);
        });
        return send(200, { excluded: true, refundQueued: true });
      }

      const refundCheckMatch = /^\\/api\\/draws\\/([a-f0-9-]{36})\\/refunds\\/([A-Za-z0-9._~-]{1,200})\\/verify$/.exec(pathname);
      if (req.method === 'POST' && refundCheckMatch) {
        if (!viewer) throw new RequestError(401, 'Sign in to verify your refund.');
        if (!credentialSecret) throw new RequestError(503, 'Refund verification is not configured.');
        const { rows: [campaign] } = await db.query(
          'SELECT creator_id, refund_token, created_at FROM torn_lucky_draw.campaigns WHERE id = $1',
          [refundCheckMatch[1]],
        );
        if (!campaign) throw new RequestError(404, 'Campaign not found.');
        if (Number(campaign.creator_id) === Number(viewer.id)) throw new RequestError(403, 'The host cannot verify their own refund.');
        const { rows: [task] } = await db.query(
          'SELECT sender_player_id, kind, assets, refunded_at, created_at FROM torn_lucky_draw.refund_tasks WHERE campaign_id = $1 AND log_id = $2',
          [refundCheckMatch[1], refundCheckMatch[2]],
        );
        if (!task || Number(task.sender_player_id) !== Number(viewer.id)) throw new RequestError(404, 'Refund task not found for your account.');
        if (task.refunded_at != null) return send(200, { refunded: true, alreadyVerified: true });
        const { rows: [credential] } = await db.query(
          'SELECT encrypted_key FROM torn_lucky_draw.api_credentials WHERE player_id = $1', [viewer.id],
        );
        if (!credential) throw new RequestError(409, 'Sign out and sign in again to securely register your Torn API key.');
        const ownKey = decryptTornKey(credential.encrypted_key, credentialSecret);
        let matchingTransfer = null;
        try {
          const types = receivedLogTypeIds(await torn('/torn/logtypes', ownKey));
          let parameters = {
            from: String(Math.max(0, Math.floor(Number(task.created_at ?? campaign.created_at ?? now) / 1000))),
            to: String(Math.floor(now / 1000)), limit: '100',
          };
          let pages = 0;
          while (pages < 20) {
            const query = new URLSearchParams({ ...parameters, log: types });
            const payload = await torn('/user/log?' + query.toString(), ownKey);
            const matches = campaignReceivedLogs(payload, campaign.refund_token);
            matchingTransfer = matches.find(entry =>
              Number(entry.sender) === Number(campaign.creator_id) &&
              entry.timestamp * 1000 >= Number(task.created_at ?? 0) &&
              entry.kind === task.kind &&
              JSON.stringify([...entry.assets].sort((a,b) => (a.item_id ?? 0) - (b.item_id ?? 0) || a.quantity - b.quantity)) ===
                JSON.stringify([...(Array.isArray(task.assets) ? task.assets : JSON.parse(task.assets))].sort((a,b) => (a.item_id ?? 0) - (b.item_id ?? 0) || a.quantity - b.quantity))
            ) ?? null;
            if (matchingTransfer) break;
            const next = nextReceivedLogParameters(payload, parameters);
            if (next === null) break;
            parameters = next;
            pages++;
          }
        } catch (error) {
          throw new RequestError(503, error instanceof RequestError ? error.message : 'Your Torn received-transfer logs could not be checked. Try again shortly.');
        }
        if (!matchingTransfer) return send(200, { refunded: false, message: 'No matching refund transfer was found yet. Ask the host to include the campaign refund token and send the exact outstanding assets.' });
        await db.transaction(async tx => {
          const { rows: [locked] } = await tx.query(
            'SELECT creator_id FROM torn_lucky_draw.campaigns WHERE id = $1 FOR UPDATE', [refundCheckMatch[1]],
          );
          if (!locked) throw new RequestError(404, 'Campaign not found.');
          const { rows: [updated] } = await tx.query(
            'UPDATE torn_lucky_draw.refund_tasks SET refunded_at = $3, refund_reference = $4 WHERE campaign_id = $1 AND log_id = $2 AND sender_player_id = $5 AND refunded_at IS NULL RETURNING assets',
            [refundCheckMatch[1], refundCheckMatch[2], now, matchingTransfer.id, viewer.id],
          );
          if (!updated) throw new RequestError(409, 'This refund was already confirmed.');
          await tx.query(
            'INSERT INTO torn_lucky_draw.refund_events (campaign_id, log_id, assets, transfer_reference, created_at) VALUES ($1, $2, $3, $4, $5)',
            [refundCheckMatch[1], refundCheckMatch[2], JSON.stringify(updated.assets), matchingTransfer.id, now],
          );
          if (refundCheckMatch[2].startsWith('submission-')) {
            await tx.query(
              'UPDATE torn_lucky_draw.submissions SET refunded_at = $3, refund_reference = $4 WHERE campaign_id = $1 AND id = $2 AND player_id = $5 AND refunded_at IS NULL',
              [refundCheckMatch[1], refundCheckMatch[2].slice('submission-'.length), now, matchingTransfer.id, viewer.id],
            );
          }
          await tx.query(
            'INSERT INTO torn_lucky_draw.campaign_events (campaign_id, actor_player_id, event_type, visibility, payload, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
            [refundCheckMatch[1], viewer.id, 'refund_verified', 'public', JSON.stringify({ playerId: viewer.id, transferReference: matchingTransfer.id }), now],
          );
        });
        return send(200, { refunded: true, verified: true });
      }

      const refundMatch = /^\/api\/draws\/([a-f0-9-]{36})\/refunds\/([A-Za-z0-9._~-]{1,200})\/mark$/.exec(pathname);
      if (refundMatch) {
        const reference = typeof body.reference === 'string' ? body.reference.trim() : '';
        if (reference.length < 3 || reference.length > 200) throw new RequestError(400, 'Enter a valid Torn refund transfer reference.');
        await db.transaction(async tx => {
          const { rows: [campaign] } = await tx.query(
            'SELECT creator_id, cancelled_at FROM torn_lucky_draw.campaigns WHERE id = $1 FOR UPDATE',
            [refundMatch[1]],
          );
          if (!campaign) throw new RequestError(404, 'Campaign not found.');
          if (String(campaign.creator_id) !== String(viewer.id)) throw new RequestError(403, 'Only the host can record refunds.');
          const { rows: [task] } = await tx.query(
            'UPDATE torn_lucky_draw.refund_tasks SET refunded_at = $3, refund_reference = $4 WHERE campaign_id = $1 AND log_id = $2 AND refunded_at IS NULL RETURNING *',
            [refundMatch[1], refundMatch[2], now, reference],
          );
          if (!task) throw new RequestError(404, 'Refund task is missing or already marked complete.');
          await tx.query(
            'INSERT INTO torn_lucky_draw.refund_events (campaign_id, log_id, assets, transfer_reference, created_at) VALUES ($1, $2, $3, $4, $5)',
            [refundMatch[1], refundMatch[2], JSON.stringify(task.assets), reference, now],
          );
          if (refundMatch[2].startsWith('submission-')) {
            const submissionId = refundMatch[2].slice('submission-'.length);
            await tx.query(
              'UPDATE torn_lucky_draw.submissions SET refunded_at = $3, refund_reference = $4 WHERE campaign_id = $1 AND id = $2 AND refunded_at IS NULL',
              [refundMatch[1], submissionId, now, reference],
            );
          }
        });
        return send(200, { refunded: true });
      }

      const cancelMatch = /^\/api\/draws\/([a-f0-9-]{36})\/cancel$/.exec(pathname);
      if (cancelMatch) {
        const note = typeof body.note === 'string' ? body.note.trim() : '';
        if (note.length < 3 || note.length > 2000) throw new RequestError(400, 'Give a cancellation reason (3–2,000 characters).');
        await db.transaction(async tx => {
          const { rows: [campaign] } = await tx.query(
            'SELECT creator_id, drawn_at, cancelled_at, entry_mode, entry_item, entry_item_id FROM torn_lucky_draw.campaigns WHERE id = $1 FOR UPDATE',
            [cancelMatch[1]],
          );
          if (!campaign) throw new RequestError(404, 'Campaign not found.');
          if (String(campaign.creator_id) !== String(viewer.id)) throw new RequestError(403, 'Only the host can cancel this campaign.');
          if (campaign.drawn_at !== null || campaign.cancelled_at !== null) throw new RequestError(409, 'The campaign is already final.');
          await tx.query(
            'UPDATE torn_lucky_draw.campaigns SET cancelled_at = $2, cancellation_reason = $3, paused_at = NULL WHERE id = $1',
            [cancelMatch[1], now, note],
          );
          const cancellationReason = 'Campaign cancelled: ' + note;
          // Current direct-verification flow stores derived submissions, not raw receipt logs.
          // Create refund tasks from those verified records so cancellation still covers entrants.
          if (campaign.entry_mode === 'transfer') {
            const { rows: submissions } = await tx.query(
              "SELECT id, player_id, quantity FROM torn_lucky_draw.submissions WHERE campaign_id = $1 AND status = 'approved' AND refunded_at IS NULL",
              [cancelMatch[1]],
            );
            for (const submission of submissions) {
              const assets = campaign.entry_item_id == null
                ? [{ quantity: submission.quantity }]
                : [{ item_id: campaign.entry_item_id, quantity: submission.quantity }];
              await tx.query(`
                INSERT INTO torn_lucky_draw.refund_tasks (campaign_id, log_id, sender_player_id, kind, assets, reason)
                VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING
              `, [cancelMatch[1], 'submission-' + submission.id, submission.player_id,
                campaign.entry_item_id == null ? 'cash' : 'item', JSON.stringify(assets), cancellationReason]);
            }
            // Retain compatibility with any unresolved legacy receipts from before direct verification.
            const { rows: receipts } = await tx.query(
              "UPDATE torn_lucky_draw.receipts SET state = 'refund', reason = $2 WHERE campaign_id = $1 AND state IN ('counted', 'pending', 'awaiting_eligibility') RETURNING *",
              [cancelMatch[1], cancellationReason],
            );
            for (const receipt of receipts) {
              await tx.query(`
                INSERT INTO torn_lucky_draw.refund_tasks (campaign_id, log_id, sender_player_id, kind, assets, reason)
                VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING
              `, [cancelMatch[1], receipt.log_id, receipt.sender_player_id, receipt.kind, JSON.stringify(receipt.assets), cancellationReason]);
            }
          }
          await tx.query(
            'INSERT INTO torn_lucky_draw.campaign_events (campaign_id, actor_player_id, event_type, visibility, payload, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
            [cancelMatch[1], viewer.id, 'campaign_cancelled', 'public', JSON.stringify({ reason: note }), now],
          );
          await tx.query(
            'INSERT INTO torn_lucky_draw.notifications (id, player_id, campaign_id, event_type, title, message, created_at) SELECT gen_random_uuid(), player_id, $1, $2, $3, $4, $5 FROM torn_lucky_draw.submissions WHERE campaign_id = $1 ON CONFLICT (player_id, campaign_id, event_type) DO NOTHING',
            [cancelMatch[1], 'campaign_cancelled', 'Campaign cancelled', 'The host cancelled this campaign. ' + note, now],
          );
        });
        return send(200, { cancelled: true });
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

      const paidMatch = /^\/api\/draws\/([a-f0-9-]{36})\/winners\/(\d+)\/paid$/.exec(pathname);
      if (paidMatch) {
        const reference = typeof body.reference === 'string' ? body.reference.trim() : '';
        if (reference.length < 3 || reference.length > 200) throw new RequestError(400, 'Enter the Torn prize transfer reference.');
        await db.transaction(async tx => {
          const { rows: [campaign] } = await tx.query(
            'SELECT creator_id, reveal_at FROM torn_lucky_draw.campaigns WHERE id = $1 FOR UPDATE',
            [paidMatch[1]],
          );
          if (!campaign) throw new RequestError(404, 'Campaign not found.');
          if (String(campaign.creator_id) !== String(viewer.id)) throw new RequestError(403, 'Only the host can record prize payouts.');
          if (campaign.reveal_at == null || Number(campaign.reveal_at) > now) throw new RequestError(409, 'Prizes remain sealed until the reveal time.');
          const { rows: [winner] } = await tx.query(
            'UPDATE torn_lucky_draw.winners SET payment_reference = $3, paid_at = $4 WHERE campaign_id = $1 AND prize_rank = $2 AND paid_at IS NULL RETURNING player_id, player_name, prize_item, quantity',
            [paidMatch[1], Number(paidMatch[2]), reference, now],
          );
          if (!winner) throw new RequestError(404, 'Prize is missing or already marked as sent.');
          await tx.query(
            'INSERT INTO torn_lucky_draw.notifications (id, player_id, campaign_id, event_type, title, message, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (player_id, campaign_id, event_type) DO NOTHING',
            [randomUUID(), winner.player_id, paidMatch[1], 'winner_prize_sent', 'Your prize has been sent',
              'The host marked your prize as sent: ' + winner.quantity + ' ' + winner.prize_item + '.', now],
          );
          await tx.query(
            'INSERT INTO torn_lucky_draw.campaign_events (campaign_id, actor_player_id, event_type, visibility, payload, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
            [paidMatch[1], viewer.id, 'winner_prize_sent', 'public', JSON.stringify({ playerName: winner.player_name, quantity: winner.quantity, item: winner.prize_item }), now],
          );
        });
        return send(200, { paid: true });
      }

      const receivedMatch = /^\/api\/draws\/([a-f0-9-]{36})\/winners\/(\d+)\/received$/.exec(pathname);
      if (receivedMatch) {
        await db.transaction(async tx => {
          const { rows: [campaign] } = await tx.query(
            'SELECT reveal_at, creator_id FROM torn_lucky_draw.campaigns WHERE id = $1 FOR UPDATE',
            [receivedMatch[1]],
          );
          if (!campaign) throw new RequestError(404, 'Campaign not found.');
          if (campaign.reveal_at == null || Number(campaign.reveal_at) > now) throw new RequestError(409, 'Results are not revealed yet.');
          const { rows: [winner] } = await tx.query(
            'UPDATE torn_lucky_draw.winners SET received_at = $4 WHERE campaign_id = $1 AND prize_rank = $2 AND player_id = $3 AND paid_at IS NOT NULL AND received_at IS NULL RETURNING player_name, prize_item, quantity',
            [receivedMatch[1], Number(receivedMatch[2]), viewer.id, now],
          );
          if (!winner) throw new RequestError(404, 'Only the winning player can confirm a sent prize.');
          await tx.query(
            'INSERT INTO torn_lucky_draw.notifications (id, player_id, campaign_id, event_type, title, message, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (player_id, campaign_id, event_type) DO NOTHING',
            [randomUUID(), campaign.creator_id, receivedMatch[1], 'winner_prize_received', 'Prize receipt confirmed',
              winner.player_name + ' confirmed receiving ' + winner.quantity + ' ' + winner.prize_item + '.', now],
          );
          await tx.query(
            'INSERT INTO torn_lucky_draw.campaign_events (campaign_id, actor_player_id, event_type, visibility, payload, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
            [receivedMatch[1], viewer.id, 'winner_prize_received', 'public', JSON.stringify({ playerName: winner.player_name, quantity: winner.quantity, item: winner.prize_item }), now],
          );
        });
        return send(200, { received: true });
      }

      const match = /^\/api\/draws\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\/(enter|report)$/.exec(pathname);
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
  server.on('close', () => {
    clearInterval(interval);
  });
  return server;
}
