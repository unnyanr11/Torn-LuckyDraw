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
      'SELECT c.* FROM torn_lucky_draw.campaigns c JOIN torn_lucky_draw.sync_state s ON s.campaign_id = c.id WHERE c.id = $1 AND s.owner_player_id = $2 FOR UPDATE OF c, s',
      [campaignId, ownerId],
    );
    if (!campaign) throw Object.assign(new Error('Only the configured transfer recipient can sync received transfers.'), { status: 403 });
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
            INSERT INTO torn_lucky_draw.refund_tasks (campaign_id, log_id, sender_player_id, kind, assets, reason, refund_from_player_id)
            VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING
          `, [campaign.id, receipt.log_id, receipt.sender_player_id, receipt.kind, JSON.stringify(receipt.assets), 'Duplicate entry transfer', campaign.mediator_enabled && String(campaign.entry_item).toLowerCase() !== 'cash' ? campaign.mediator_player_id : campaign.creator_id]);
        }
      } else if (state === 'refund') {
        await tx.query(
          "UPDATE torn_lucky_draw.receipts SET state = 'refund', reason = $3 WHERE campaign_id = $1 AND log_id = $2",
          [campaign.id, receipt.log_id, reason],
        );
        await tx.query(`
          INSERT INTO torn_lucky_draw.refund_tasks (campaign_id, log_id, sender_player_id, kind, assets, reason, refund_from_player_id)
          VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING
        `, [campaign.id, receipt.log_id, receipt.sender_player_id, receipt.kind, JSON.stringify(receipt.assets), reason, campaign.mediator_enabled && String(campaign.entry_item).toLowerCase() !== 'cash' ? campaign.mediator_player_id : campaign.creator_id]);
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
  if (!credential) throw Object.assign(new Error(Number(ownerId) === 4317919
    ? 'Unnyan must sign in with his Torn API key to synchronize mediator item transfers.'
    : 'Sign out and sign in again to securely register the host Torn key.'), { status: 409 });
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


/**
 * Sync the mediator's incoming item logs for a host's fixed item-prize deposit.
 * The campaign is marked ready only after the full current log window is covered
 * and the exact required item quantities have been received from the host.
 */
export async function syncMediatorPrizeDeposit({ database: db, campaignId, mediatorId = 4317919, credentialSecret, torn = tornGet, now = Date.now() }) {
  if (!credentialSecret) throw Object.assign(new Error('The site encryption secret is not configured.'), { status: 503 });
  const prepared = await db.transaction(async tx => {
    const { rows: [campaign] } = await tx.query(`
      SELECT c.*, s.parameters AS mediator_parameters, s.checked_through AS mediator_checked_through,
             s.has_more AS mediator_has_more, s.last_sync_at AS mediator_last_sync_at
        FROM torn_lucky_draw.campaigns c
        JOIN torn_lucky_draw.mediator_sync_state s ON s.campaign_id = c.id
       WHERE c.id = $1 AND s.owner_player_id = $2
       FOR UPDATE OF c, s
    `, [campaignId, mediatorId]);
    if (!campaign || Number(campaign.mediator_player_id) !== Number(mediatorId)) {
      throw Object.assign(new Error('Mediator campaign not found.'), { status: 404 });
    }
    if (campaign.mediator_prize_status !== 'awaiting_deposit') return { idle: true, campaign };
    if (campaign.mediator_last_sync_at && Number(campaign.mediator_last_sync_at) > now - 15000) {
      throw Object.assign(new Error('Mediator log sync is already running. Wait a few seconds and retry.'), { status: 429 });
    }
    let parameters = campaign.mediator_parameters ?? {};
    if (!campaign.mediator_has_more) {
      const to = Math.floor(now / 1000);
      const from = Math.max(0, Number(campaign.mediator_checked_through ?? parameters.from ?? to) - 300);
      if (from >= to) return { idle: true, campaign };
      parameters = { from: String(from), to: String(to), limit: '100' };
    } else if (!parameters.to) {
      parameters = { ...parameters, to: sec(now) };
    }
    await tx.query(
      'UPDATE torn_lucky_draw.mediator_sync_state SET parameters = $2, last_sync_at = $3, last_error = NULL WHERE campaign_id = $1',
      [campaignId, parameters, now],
    );
    return { campaign, parameters };
  });
  if (prepared.idle) return { idle: true, status: prepared.campaign?.mediator_prize_status ?? 'not_found' };
  const { rows: [credential] } = await db.query(
    'SELECT encrypted_key FROM torn_lucky_draw.api_credentials WHERE player_id = $1', [mediatorId],
  );
  if (!credential) throw Object.assign(new Error('Unnyan must sign in with the Torn API key to sync mediator deposits.'), { status: 409 });
  const key = decryptTornKey(credential.encrypted_key, credentialSecret);
  const types = receivedLogTypeIds(await torn('/torn/logtypes', key));
  const payload = await torn('/user/log?' + new URLSearchParams({ ...prepared.parameters, log: types }).toString(), key);
  const events = campaignReceivedLogs(payload, prepared.campaign.mediator_prize_token);
  const next = nextReceivedLogParameters(payload, prepared.parameters);
  return db.transaction(async tx => {
    const { rows: [sync] } = await tx.query(
      'SELECT * FROM torn_lucky_draw.mediator_sync_state WHERE campaign_id = $1 FOR UPDATE', [campaignId],
    );
    const canonical = value => JSON.stringify(Object.entries(value ?? {}).sort(([a], [b]) => a.localeCompare(b)));
    if (!sync || canonical(sync.parameters) !== canonical(prepared.parameters)) {
      throw Object.assign(new Error('Another mediator sync advanced this campaign. Refresh and retry.'), { status: 409 });
    }
    let invalidTransfer = false;
    for (const event of events) {
      if (event.kind !== 'item') {
        invalidTransfer = true;
        await tx.query(
          "UPDATE torn_lucky_draw.campaigns SET mediator_prize_status = 'review_required' WHERE id = $1 AND mediator_prize_status = 'awaiting_deposit'",
          [campaignId],
        );
        continue;
      }
      await tx.query(`
        INSERT INTO torn_lucky_draw.mediator_deposits (
          campaign_id, log_id, sender_player_id, received_at, kind, assets, message
        ) VALUES ($1, $2, $3, $4, 'item', $5, $6)
        ON CONFLICT (campaign_id, log_id) DO NOTHING
      `, [campaignId, event.id, event.sender, event.timestamp * 1000, JSON.stringify(event.assets), event.message]);
    }
    const completedThrough = next === null ? Number(prepared.parameters.to) : null;
    const nextParameters = next ?? {
      from: String(Math.max(0, Number(prepared.parameters.to) - 300)),
      to: String(Math.floor(now / 1000)),
      limit: '100',
    };
    await tx.query(
      'UPDATE torn_lucky_draw.mediator_sync_state SET parameters = $2, checked_through = coalesce($3, checked_through), has_more = $4, last_error = NULL WHERE campaign_id = $1',
      [campaignId, nextParameters, completedThrough, next !== null],
    );
    if (invalidTransfer) {
      await tx.query(
        "UPDATE torn_lucky_draw.campaigns SET mediator_prize_status = 'review_required' WHERE id = $1 AND mediator_prize_status = 'awaiting_deposit'",
        [campaignId],
      );
      return { matched: events.length, hasMore: next !== null, status: 'review_required' };
    }
    if (next !== null) return { matched: events.length, hasMore: true, status: prepared.campaign.mediator_prize_status };
    const { rows: deposits } = await tx.query(
      'SELECT sender_player_id, assets FROM torn_lucky_draw.mediator_deposits WHERE campaign_id = $1',
      [campaignId],
    );
    const expectedRows = Array.isArray(prepared.campaign.mediator_prize_requirements)
      ? prepared.campaign.mediator_prize_requirements
      : JSON.parse(prepared.campaign.mediator_prize_requirements ?? '[]');
    const expected = new Map();
    for (const item of expectedRows) {
      const itemId = Number(item.item_id);
      expected.set(itemId, (expected.get(itemId) ?? 0) + Number(item.quantity));
    }
    const actual = new Map();
    let unexpectedSender = false;
    for (const deposit of deposits) {
      if (Number(deposit.sender_player_id) !== Number(prepared.campaign.creator_id)) {
        unexpectedSender = true;
        continue;
      }
      const assets = Array.isArray(deposit.assets) ? deposit.assets : JSON.parse(deposit.assets ?? '[]');
      for (const asset of assets) {
        const id = Number(asset.item_id);
        actual.set(id, (actual.get(id) ?? 0) + Number(asset.quantity));
      }
    }
    const hasUnexpectedItems = [...actual.keys()].some(id => !expected.has(id));
    const exceeded = [...actual].some(([id, quantity]) => quantity > (expected.get(id) ?? 0));
    const complete = expected.size > 0 && [...expected].every(([id, quantity]) => actual.get(id) === quantity);
    let status = 'awaiting_deposit';
    if (unexpectedSender || hasUnexpectedItems || exceeded) status = 'review_required';
    else if (complete) status = 'ready';
    if (status !== prepared.campaign.mediator_prize_status) {
      await tx.query(
        'UPDATE torn_lucky_draw.campaigns SET mediator_prize_status = $2, mediator_prize_deposited_at = CASE WHEN $2 = \'ready\' THEN $3 ELSE mediator_prize_deposited_at END WHERE id = $1',
        [campaignId, status, now],
      );
      if (status === 'ready') {
        await tx.query(
          'INSERT INTO torn_lucky_draw.notifications (id, player_id, campaign_id, event_type, title, message, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (player_id, campaign_id, event_type) DO NOTHING',
          [randomUUID(), prepared.campaign.creator_id, campaignId, 'mediator_prize_ready', 'Item prizes secured', 'Unnyan has received and verified the exact item-prize deposit. Campaign enrollment can now proceed.', now],
        );
        await tx.query(
          'INSERT INTO torn_lucky_draw.campaign_events (campaign_id, actor_player_id, event_type, visibility, payload, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
          [campaignId, mediatorId, 'mediator_prize_secured', 'public', JSON.stringify({ mediatorId, itemCount: expectedRows.length }), now],
        );
      }
    }
    return { matched: events.length, hasMore: false, status };
  });
}
