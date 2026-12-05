import { createHash, randomBytes, randomInt } from 'node:crypto';
import { calculatePoolAllocation } from './pool-allocation.mjs';

export function classifyReceivedTransfer({ campaign, receipt, entryItemId = null, alreadyEntered = false, enrolled = true, level = null, factionId = null, pausedAtReceipt = false }) {
  const refund = reason => ({ state: 'refund', reason, tickets: 0, quantity: 0 });
  const awaiting = reason => ({ state: 'pending', reason, tickets: 0, quantity: 0 });
  if (pausedAtReceipt) return refund('Transfer arrived while the campaign was paused.');
  if (campaign.cancelled_at != null || campaign.drawn_at != null) return refund('Campaign is already final.');
  if (Number(receipt.sender) === Number(campaign.creator_id)) return refund('Hosts cannot enter their own campaign.');
  if (campaign.closes_at != null && Number(receipt.timestamp) * 1000 >= Number(campaign.closes_at)) {
    return refund('Transfer arrived after the entry window closed.');
  }
  const cashCampaign = String(campaign.entry_item).toLowerCase() === 'cash';
  let amount = 0;
  if (cashCampaign && receipt.kind === 'cash') {
    amount = receipt.assets.reduce((sum, asset) => sum + Number(asset.quantity || 0), 0);
  } else if (!cashCampaign && receipt.kind === 'item' && Number.isSafeInteger(Number(entryItemId))) {
    amount = receipt.assets.filter(asset => Number(asset.item_id) === Number(entryItemId))
      .reduce((sum, asset) => sum + Number(asset.quantity || 0), 0);
  }
  if (!Number.isSafeInteger(amount) || amount <= 0) return refund('Transfer does not contain the required entry asset.');
  const minimum = Number(campaign.quantity_per_ticket);
  const maximum = Number(campaign.maximum_deposit ?? minimum);
  if (campaign.deposit_mode === 'fixed' ? amount !== minimum : amount < minimum || amount > maximum || amount % minimum !== 0) {
    return refund('Transfer amount does not match the campaign deposit rule.');
  }
  if (!enrolled) return refund('Player was not enrolled in the campaign before sending the entry transfer.');
  if (alreadyEntered) return refund('This player already has an entry; duplicate transfers must be returned.');
  if (campaign.audience === 'new_players') {
    if (!Number.isSafeInteger(level)) return awaiting('Player must sign in to verify level eligibility.');
    if (level < 1 || level > 15) return refund('Player level is outside the campaign eligibility range (1–15).');
  }
  if (campaign.audience === 'faction') {
    if (!Number.isSafeInteger(factionId)) return awaiting('Player must sign in to verify faction membership.');
    if (Number(factionId) !== Number(campaign.faction_id)) return refund('Player is not a member of the required faction.');
  }
  return { state: 'counted', reason: 'Verified received transfer.', tickets: 1, quantity: amount, level, factionId };
}

export function choosePrizeWinners(players, prizes, prizeMode, poolQuantity, entryItem = 'Cash', seed = null) {
  const remaining = [...players];
  const winners = [];
  let drawIndex = 0;
  const nextIndex = length => {
    if (!seed) return randomInt(length);
    const digest = createHash('sha256').update(String(seed) + ':' + drawIndex++).digest();
    return Number(digest.readBigUInt64BE(0) % BigInt(length));
  };
  for (let i = 0; i < prizes.length && remaining.length; i++) {
    const index = nextIndex(remaining.length);
    const [player] = remaining.splice(index, 1);
    const prize = prizes[i];
    winners.push({
      prize_rank: i + 1,
      player_id: player.player_id,
      player_name: player.player_name,
      original_player_name: player.player_name,
      prize_item: prizeMode === 'pool' ? entryItem : prize.item,
      quantity: prizeMode === 'pool'
        ? Math.floor(Number(poolQuantity) * Number(prize.percentage) / 100)
        : Number(prize.quantity),
      percentage: prizeMode === 'pool' ? Number(prize.percentage) : null,
    });
  }
  return winners;
}

async function queueCampaignRefunds(tx, campaignId, reason) {
  const { rows: [campaign] } = await tx.query(
    'SELECT creator_id, mediator_player_id, entry_item, mediator_enabled FROM torn_lucky_draw.campaigns WHERE id = $1',
    [campaignId],
  );
  const refundFrom = campaign?.mediator_enabled && String(campaign?.entry_item ?? 'Cash').toLowerCase() !== 'cash'
    ? campaign?.mediator_player_id : campaign?.creator_id;
  const { rows } = await tx.query(
    "UPDATE torn_lucky_draw.receipts SET state = 'refund', reason = $2 WHERE campaign_id = $1 AND state = 'counted' RETURNING *",
    [campaignId, reason],
  );
  for (const receipt of rows) {
    await tx.query(`
      INSERT INTO torn_lucky_draw.refund_tasks (campaign_id, log_id, sender_player_id, kind, assets, reason, refund_from_player_id)
      VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING
    `, [campaignId, receipt.log_id, receipt.sender_player_id, receipt.kind, JSON.stringify(receipt.assets), reason, refundFrom]);
  }
  if (campaign?.mediator_enabled) {
    const { rows: deposits } = await tx.query(
      'SELECT log_id, sender_player_id, assets FROM torn_lucky_draw.mediator_deposits WHERE campaign_id = $1 ORDER BY received_at, log_id',
      [campaignId],
    );
    for (const deposit of deposits) {
      await tx.query(`
        INSERT INTO torn_lucky_draw.refund_tasks (
          campaign_id, log_id, sender_player_id, kind, assets, reason, refund_from_player_id
        ) VALUES ($1, $2, $3, 'item', $4, $5, $6) ON CONFLICT DO NOTHING
      `, [campaignId, 'mediator-prize:' + deposit.log_id, deposit.sender_player_id,
        JSON.stringify(deposit.assets), reason, campaign.mediator_player_id]);
    }
  }
}

/** Finalize once the host log scan has covered the closing boundary. Winners are immutable and remain sealed until reveal_at. */
export async function finalizeTransferCampaign(db, campaignId, now = Date.now()) {
  return db.transaction(async tx => {
    const { rows: [campaign] } = await tx.query(
      'SELECT * FROM torn_lucky_draw.campaigns WHERE id = $1 FOR UPDATE',
      [campaignId],
    );
    if (!campaign) return { state: 'missing' };
    if (campaign.entry_mode !== 'transfer') return { state: 'not_transfer' };
    if (campaign.cancelled_at !== null) return { state: 'cancelled' };
    if (campaign.drawn_at !== null) return { state: 'already_drawn' };
    if (campaign.paused_at != null) return { state: 'paused' };
    if (['awaiting_deposit', 'review_required'].includes(campaign.mediator_prize_status)) return { state: 'awaiting_mediator_prize' };
    if (campaign.closes_at === null) return { state: 'awaiting_minimum' };
    if (now < Number(campaign.closes_at)) return { state: 'entry_open' };

    const { rows: [sync] } = await tx.query(
      'SELECT checked_through, has_more FROM torn_lucky_draw.sync_state WHERE campaign_id = $1 FOR UPDATE',
      [campaignId],
    );
    if (!sync || sync.has_more || Number(sync.checked_through ?? 0) < Math.floor(Number(campaign.closes_at) / 1000)) {
      return { state: 'awaiting_log_sync' };
    }
    const { rows: [unresolved] } = await tx.query(
      "SELECT count(*)::integer AS count FROM torn_lucky_draw.receipts WHERE campaign_id = $1 AND state IN ('pending', 'awaiting_eligibility')",
      [campaignId],
    );
    if (Number(unresolved.count) > 0) return { state: 'awaiting_eligibility' };

    const { rows: [stats] } = await tx.query(
      `SELECT count(DISTINCT player_id)::integer AS players,
              coalesce(sum(quantity), 0)::bigint AS pool,
              coalesce(sum(tickets), 0)::integer AS entries
         FROM torn_lucky_draw.submissions
        WHERE campaign_id = $1 AND status = 'approved'`,
      [campaignId],
    );
    if (Number(stats.entries) < Number(campaign.minimum_entries)) {
      const reason = 'The campaign closed without reaching its minimum verified-entry threshold.';
      await queueCampaignRefunds(tx, campaignId, reason);
      await tx.query(
        'UPDATE torn_lucky_draw.campaigns SET cancelled_at = $2, cancellation_reason = $3 WHERE id = $1',
        [campaignId, now, reason],
      );
      return { state: 'insufficient_entries' };
    }
    const prizes = Array.isArray(campaign.prizes) ? campaign.prizes : JSON.parse(campaign.prizes ?? '[]');
    if (Number(stats.players) < prizes.length) {
      const reason = 'There were not enough distinct eligible players for every prize tier.';
      await queueCampaignRefunds(tx, campaignId, reason);
      await tx.query(
        'UPDATE torn_lucky_draw.campaigns SET cancelled_at = $2, cancellation_reason = $3 WHERE id = $1',
        [campaignId, now, reason],
      );
      return { state: 'insufficient_players' };
    }
    const { rows: players } = await tx.query(
      `SELECT player_id, min(player_name) AS player_name
         FROM torn_lucky_draw.submissions
        WHERE campaign_id = $1 AND status = 'approved'
        GROUP BY player_id ORDER BY player_id`,
      [campaignId],
    );
    const winnerSeed = randomBytes(32).toString('hex');
    const winnerCommitment = createHash('sha256').update(winnerSeed).digest('hex');
    const winners = choosePrizeWinners(players, prizes, campaign.prize_mode, Number(stats.pool), campaign.entry_item, winnerSeed);
    for (const winner of winners) {
      await tx.query(`
        INSERT INTO torn_lucky_draw.winners (
          campaign_id, prize_rank, player_id, player_name, original_player_name,
          prize_item, quantity, percentage
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      `, [
        campaignId, winner.prize_rank, winner.player_id, winner.player_name,
        winner.original_player_name, winner.prize_item, winner.quantity, winner.percentage,
      ]);
    }
    // Only cash-denominated pool campaigns have a reliable monetary total.
    // Item pools continue through the custody ledger and are never market-priced here.
    if (campaign.prize_mode === 'pool' && String(campaign.entry_item).toLowerCase() === 'cash') {
      const winnerDistributedValue = winners.reduce((sum, winner) => sum + Number(winner.quantity), 0);
      const distributionPercentage = prizes.reduce((sum, prize) => sum + Number(prize.percentage || 0), 0);
      const allocation = calculatePoolAllocation({
        totalEntryValue: Number(stats.pool),
        winnerDistributedValue,
      });
      await tx.query(`
        INSERT INTO torn_lucky_draw.pool_allocations (
          campaign_id, total_entry_value, winner_distributed_value, remaining_value,
          mediator_share_value, host_share_value, distribution_percentage, calculated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (campaign_id) DO NOTHING
      `, [
        campaignId, allocation.totalEntryValue, allocation.winnerDistributedValue,
        allocation.remainingValue, allocation.mediatorShareValue, allocation.hostShareValue,
        distributionPercentage, now,
      ]);
    }
    const first = winners[0];
    const revealAt = Number(campaign.closes_at) + Number(campaign.reveal_delay_hours) * 3600000;
    await tx.query(`
      UPDATE torn_lucky_draw.campaigns
         SET drawn_at = $2, reveal_at = $3, winner_id = $4, winner_name = $5, pool_quantity = $6,
             winner_seed = $7, winner_seed_commitment = $8
       WHERE id = $1
    `, [campaignId, now, revealAt, first.player_id, first.player_name, stats.pool, winnerSeed, winnerCommitment]);
    return { state: 'drawn', winners: winners.length, revealAt };
  });
}
