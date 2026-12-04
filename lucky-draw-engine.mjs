import { randomInt } from 'node:crypto';

export function classifyReceivedTransfer({ campaign, receipt, entryItemId = null, alreadyEntered = false, level = null, factionId = null }) {
  const refund = reason => ({ state: 'refund', reason, tickets: 0, quantity: 0 });
  const awaiting = reason => ({ state: 'pending', reason, tickets: 0, quantity: 0 });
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
  if (campaign.deposit_mode === 'fixed' ? amount !== minimum : amount < minimum || amount > maximum) {
    return refund('Transfer amount does not match the campaign deposit rule.');
  }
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

export function choosePrizeWinners(players, prizes, prizeMode, poolQuantity, entryItem = 'Cash') {
  const remaining = [...players];
  const winners = [];
  for (let i = 0; i < prizes.length && remaining.length; i++) {
    const index = randomInt(remaining.length);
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
