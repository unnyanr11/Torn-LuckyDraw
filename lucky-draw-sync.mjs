import { randomUUID } from 'node:crypto';
import {
  campaignReceivedLogs,
  nextReceivedLogParameters,
  receivedLogTypeIds,
} from './lucky-draw-logs.mjs';
import { decryptTornKey } from './lucky-draw-credentials.mjs';
import { classifyReceivedTransfer } from './lucky-draw-engine.mjs';
import { tornGet } from './torn.mjs';

const sec = value => String(Math.floor(value / 1000));

async function preparePage(db, campaignId, ownerId, now) {
  return db.transaction(async tx => {
    const { rows: [campaign] } = await tx.query(
      'SELECT * FROM torn_lucky_draw.campaigns WHERE id = $1 AND creator_id = $2 FOR UPDATE',
      [campaignId, ownerId],
    );
    if (!campaign) throw Object.assign(new Error('Only the campaign host can sync received transfers.'), { status: 403 });
    if (campaign.entry_mode !== 'transfer') throw Object.assign(new Error('This is not a transfer campaign.'), { status: 400 });
    if (campaign.drawn_at !== null || campaign.cancelled_at !== null) {
      return { idle: true, campaign };
    }
    const { rows: [sync] } = await tx.query(
      'SELECT * FROM torn_lucky_draw.sync_state WHERE campaign_id = $1 FOR UPDATE',
      [campaignId],
    );
    if (!sync) throw new Error('Campaign sync state is missing.');
    if (sync.last_sync_at && Number(sync.last_sync_at) > now - 15000) {
      throw Object.assign(new Error('A sync is already running. Wait a few seconds and retry.'), { status: 429 });
    }
    let parameters = sync.parameters ?? {};
    if (!sync.has_more) {
      const to = Math.floor(now / 1000);
      const from = Math.max(0, Number(sync.checked_through ?? parameters.from ?? to) - 300);
      if (from >= to) return { idle: true, campaign };
      parameters = { from: String(from), to: String(to), limit: '100' };
    } else if (!parameters.to) {
      parameters = { ...parameters, to: sec(now) };
    }
    await tx.query(
      'UPDATE torn_lucky_draw.sync_state SET parameters = $2, last_sync_at = $3 WHERE campaign_id = $1',
      [campaignId, parameters, now],
    );
    return { campaign, parameters };
  });
}

async function verifyAudience(db, campaign, receipt, secret, torn) {
  if (campaign.audience === 'all') return { level: null, factionId: null, waiting: false };
  const { rows: [credential] } = await db.query(
    'SELECT encrypted_key FROM torn_lucky_draw.api_credentials WHERE player_id = $1',
    [receipt.sender_player_id],
  );
  if (!credential) return { waiting: true };
  let key;
  try { key = decryptTornKey(credential.encrypted_key, secret); }
  catch { return { waiting: true }; }
  try {
    const profile = await torn('/user/profile', key);
    const profileData = profile.profile ?? profile;
    if (Number(profileData.id) !== Number(receipt.sender_player_id)) return { waiting: true };
    if (campaign.audience === 'new_players') {
      const level = Number(profileData.level);
      return { level: Number.isSafeInteger(level) ? level : null, factionId: null, waiting: !Number.isSafeInteger(level) };
    }
    const faction = await torn('/user/faction', key);
    const factionId = Number((faction.faction ?? faction).id);
    return { level: null, factionId: Number.isSafeInteger(factionId) ? factionId : null, waiting: !Number.isSafeInteger(factionId) };
  } catch {
    return { waiting: true };
  }
}

async function processPendingReceipts(db, campaign, secret, torn, now) {
  const { rows } = await db.query(
    `SELECT * FROM torn_lucky_draw.receipts
      WHERE campaign_id = $1 AND state IN ('pending', 'awaiting_eligibility')
      ORDER BY received_at, log_id LIMIT $2`,
    [campaign.id, campaign.audience === 'all' ? 100 : 10],
  );
  let counted = 0;
  let refunds = 0;
  let waiting = 0;
  const { rows: pauseWindows } = await db.query(
    'SELECT paused_at, resumed_at FROM torn_lucky_draw.campaign_pauses WHERE campaign_id = $1',
    [campaign.id],
  );
  for (const receipt of rows) {
    const { rows: [existing] } = await db.query(
      'SELECT 1 FROM torn_lucky_draw.submissions WHERE campaign_id = $1 AND player_id = $2 AND status <> $3 LIMIT 1',
      [campaign.id, receipt.sender_player_id, 'rejected'],
    );
    const eligibility = await verifyAudience(db, campaign, receipt, secret, torn);
    const { rows: [enrollment] } = await db.query(
      'SELECT 1 FROM torn_lucky_draw.enrollments WHERE campaign_id = $1 AND player_id = $2',
      [campaign.id, receipt.sender_player_id],
    );
    const decision = classifyReceivedTransfer({
      campaign,
      receipt: {
        sender: receipt.sender_player_id,
        timestamp: Math.floor(Number(receipt.received_at) / 1000),
        kind: receipt.kind,
        assets: receipt.assets,
      },
      entryItemId: campaign.entry_item_id,
      alreadyEntered: Boolean(existing),
      enrolled: Boolean(enrollment),
      level: eligibility.level ?? null,
      factionId: eligibility.factionId ?? null,
      pausedAtReceipt: pauseWindows.some(window =>
        Number(receipt.received_at) >= Number(window.paused_at) &&
        (window.resumed_at == null || Number(receipt.received_at) < Number(window.resumed_at))),
    });
    const needsEligibility = decision.state === 'pending' && eligibility.waiting;
    const state = needsEligibility ? 'awaiting_eligibility' : decision.state;
    const reason = needsEligibility ? 'Player must sign in with a valid Torn key to verify campaign eligibility.' : decision.reason;
    await db.transaction(async tx => {
      const { rows: [locked] } = await tx.query(
        'SELECT state FROM torn_lucky_draw.receipts WHERE campaign_id = $1 AND log_id = $2 FOR UPDATE',
        [campaign.id, receipt.log_id],
      );
      if (!locked || !['pending', 'awaiting_eligibility'].includes(locked.state)) return;
      if (state === 'counted') {
        const { rows: [account] } = await tx.query(
          'SELECT player_name FROM torn_lucky_draw.accounts WHERE player_id = $1',
          [receipt.sender_player_id],
        );
        const inserted = await tx.query(`
          INSERT INTO torn_lucky_draw.submissions (
            id, campaign_id, player_id, player_name, quantity, tickets, transfer_reference,
            evidence, status, verified_level, verified_faction_id, created_at
          ) VALUES ($1, $2, $3, $4, $5, 1, $6, $7, 'approved', $8, $9, $10)
          ON CONFLICT DO NOTHING RETURNING id
        `, [
          randomUUID(), campaign.id, receipt.sender_player_id,
          account?.player_name ?? ('Player ' + receipt.sender_player_id),
          decision.quantity, receipt.log_id, 'Verified Torn received-transfer log; campaign token matched.',
          eligibility.level ?? null, eligibility.factionId ?? null, now,
        ]);
        if (inserted.rows.length) {
          await tx.query(
            "UPDATE torn_lucky_draw.receipts SET state = 'counted', reason = $3 WHERE campaign_id = $1 AND log_id = $2",
            [campaign.id, receipt.log_id, reason],
          );
          await tx.query(
            'UPDATE torn_lucky_draw.campaigns SET pool_quantity = pool_quantity + $2 WHERE id = $1',
            [campaign.id, decision.quantity],
          );
          await tx.query(
            'INSERT INTO torn_lucky_draw.campaign_events (campaign_id, actor_player_id, event_type, visibility, payload, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
            [campaign.id, receipt.sender_player_id, 'entry_verified', 'public',
              JSON.stringify({ playerName: account?.player_name ?? ('Player ' + receipt.sender_player_id), quantity: decision.quantity, item: campaign.entry_item }), now],
          );
          await tx.query(
            'INSERT INTO torn_lucky_draw.notifications (id, player_id, campaign_id, event_type, title, message, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (player_id, campaign_id, event_type) DO NOTHING',
            [randomUUID(), receipt.sender_player_id, campaign.id, 'entry_verified', 'Entry verified',
              'Your ' + decision.quantity + ' ' + campaign.entry_item + ' transfer has been verified.', now],
          );
        } else {
          await tx.query(
            "UPDATE torn_lucky_draw.receipts SET state = 'refund', reason = $3 WHERE campaign_id = $1 AND log_id = $2",
            [campaign.id, receipt.log_id, 'This player already has a counted entry. Return the duplicate transfer.'],
          );
          await tx.query(`
            INSERT INTO torn_lucky_draw.refund_tasks (campaign_id, log_id, sender_player_id, kind, assets, reason)
            VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING
          `, [campaign.id, receipt.log_id, receipt.sender_player_id, receipt.kind, JSON.stringify(receipt.assets), 'Duplicate entry transfer']);
        }
      } else if (state === 'refund') {
        await tx.query(
          "UPDATE torn_lucky_draw.receipts SET state = 'refund', reason = $3 WHERE campaign_id = $1 AND log_id = $2",
          [campaign.id, receipt.log_id, reason],
        );
        await tx.query(`
          INSERT INTO torn_lucky_draw.refund_tasks (campaign_id, log_id, sender_player_id, kind, assets, reason)
          VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING
        `, [campaign.id, receipt.log_id, receipt.sender_player_id, receipt.kind, JSON.stringify(receipt.assets), reason]);
        await tx.query(
          'INSERT INTO torn_lucky_draw.notifications (id, player_id, campaign_id, event_type, title, message, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (player_id, campaign_id, event_type) DO NOTHING',
          [randomUUID(), receipt.sender_player_id, campaign.id, 'entry_refund_' + receipt.log_id, 'Transfer needs a refund',
            reason, now],
        );
      } else {
        await tx.query(
          "UPDATE torn_lucky_draw.receipts SET state = 'awaiting_eligibility', reason = $3 WHERE campaign_id = $1 AND log_id = $2",
          [campaign.id, receipt.log_id, reason],
        );
      }
    });
    if (state === 'counted') counted++;
    else if (state === 'refund') refunds++;
    else waiting++;
  }

  await db.transaction(async tx => {
    const { rows: [current] } = await tx.query(
      'SELECT * FROM torn_lucky_draw.campaigns WHERE id = $1 FOR UPDATE',
      [campaign.id],
    );
    if (current && current.threshold_reached_at == null) {
      const { rows: [stats] } = await tx.query(
        "SELECT count(*)::integer AS entries FROM torn_lucky_draw.submissions WHERE campaign_id = $1 AND status = 'approved'",
        [campaign.id],
      );
      if (Number(stats.entries) >= Number(current.minimum_entries)) {
        const reached = now;
        const closes = reached + Number(current.days_after_threshold) * 86400000;
        await tx.query(
          'UPDATE torn_lucky_draw.campaigns SET threshold_reached_at = $2, closes_at = $3 WHERE id = $1',
          [campaign.id, reached, closes],
        );
      }
    }
  });
  return { counted, refunds, waiting };
}

export async function checkCampaignEligibility({ database: db, campaign, playerId, credentialSecret, torn = tornGet }) {
  const result = await verifyAudience(db, campaign, { sender_player_id: playerId }, credentialSecret, torn);
  if (result.waiting) return { eligible: false, reason: 'Sign in with a valid Torn key so your campaign eligibility can be verified.' };
  if (campaign.audience === 'new_players' && (result.level < 1 || result.level > 15)) {
    return { eligible: false, reason: 'This campaign is restricted to players at level 1–15.' };
  }
  if (campaign.audience === 'faction' && Number(result.factionId) !== Number(campaign.faction_id)) {
    return { eligible: false, reason: 'This campaign is restricted to members of its host faction.' };
  }
  return { eligible: true, level: result.level ?? null, factionId: result.factionId ?? null };
}

/** Fetch and persist one bounded page of official Torn received-transfer logs. */
export async function syncCampaignPage({ database: db, campaignId, ownerId, credentialSecret, torn = tornGet, now = Date.now() }) {
  if (!credentialSecret) throw Object.assign(new Error('The site encryption secret is not configured.'), { status: 503 });
  const prepared = await preparePage(db, campaignId, ownerId, now);
  if (prepared.idle) return { idle: true, hasMore: false };
  const { rows: [credential] } = await db.query(
    'SELECT encrypted_key FROM torn_lucky_draw.api_credentials WHERE player_id = $1',
    [ownerId],
  );
  if (!credential) throw Object.assign(new Error('Sign out and sign in again to securely register the host Torn key.'), { status: 409 });
  const key = decryptTornKey(credential.encrypted_key, credentialSecret);
  const types = receivedLogTypeIds(await torn('/torn/logtypes', key));
  const query = new URLSearchParams({ ...prepared.parameters, log: types });
  const payload = await torn('/user/log?' + query.toString(), key);
  const events = campaignReceivedLogs(payload, prepared.campaign.entry_token);
  const next = nextReceivedLogParameters(payload, prepared.parameters);
  await db.transaction(async tx => {
    const { rows: [sync] } = await tx.query(
      'SELECT * FROM torn_lucky_draw.sync_state WHERE campaign_id = $1 FOR UPDATE',
      [campaignId],
    );
    const canonical = value => JSON.stringify(Object.entries(value ?? {}).sort(([a], [b]) => a.localeCompare(b)));
    if (!sync || canonical(sync.parameters) !== canonical(prepared.parameters)) {
      throw Object.assign(new Error('Another sync advanced this campaign. Refresh and retry.'), { status: 409 });
    }
    for (const event of events) {
      await tx.query(`
        INSERT INTO torn_lucky_draw.receipts (
          campaign_id, log_id, sender_player_id, received_at, kind, assets, message
        ) VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (campaign_id, log_id) DO NOTHING
      `, [campaignId, event.id, event.sender, event.timestamp * 1000, event.kind, JSON.stringify(event.assets), event.message]);
    }
    const completedThrough = next === null ? Number(prepared.parameters.to) : null;
    const nextParameters = next ?? {
      from: String(Math.max(0, Number(prepared.parameters.to) - 300)),
      to: String(Math.floor(now / 1000)),
      limit: '100',
    };
    await tx.query(
      'UPDATE torn_lucky_draw.sync_state SET parameters = $2, checked_through = coalesce($3, checked_through), has_more = $4, last_error = NULL WHERE campaign_id = $1',
      [campaignId, nextParameters, completedThrough, next !== null],
    );
  });
  let processed = { counted: 0, refunds: 0, waiting: 0 };
  if (next === null) processed = await processPendingReceipts(db, prepared.campaign, credentialSecret, torn, now);
  return { matched: events.length, hasMore: next !== null, ...processed };
}
