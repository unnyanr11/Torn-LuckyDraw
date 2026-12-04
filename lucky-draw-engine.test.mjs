import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyReceivedTransfer, choosePrizeWinners } from './lucky-draw-engine.mjs';

const campaign = {
  creator_id: 9, entry_mode: 'transfer', entry_item: 'Xanax', quantity_per_ticket: 2,
  maximum_deposit: 6, deposit_mode: 'range', audience: 'all', faction_id: null,
  closes_at: null, drawn_at: null, cancelled_at: null,
};

const receipt = {
  sender: 12, timestamp: 1000, kind: 'item',
  assets: [{ item_id: 206, quantity: 4 }],
};

test('transfer classifier accepts the configured item and enforces one entry per player', () => {
  assert.deepEqual(
    classifyReceivedTransfer({ campaign, receipt, entryItemId: 206 }),
    { state: 'counted', reason: 'Verified received transfer.', tickets: 1, quantity: 4, level: null, factionId: null },
  );
  assert.equal(classifyReceivedTransfer({ campaign, receipt, entryItemId: 206, alreadyEntered: true }).state, 'refund');
  assert.equal(classifyReceivedTransfer({ campaign, receipt, entryItemId: 206, enrolled: false }).state, 'refund');
});

test('transfer classifier rejects wrong assets, amount and sender', () => {
  assert.equal(classifyReceivedTransfer({ campaign, receipt: { ...receipt, sender: 9 }, entryItemId: 206 }).state, 'refund');
  assert.equal(classifyReceivedTransfer({ campaign, receipt: { ...receipt, assets: [{ item_id: 207, quantity: 4 }] }, entryItemId: 206 }).state, 'refund');
  assert.equal(classifyReceivedTransfer({ campaign, receipt: { ...receipt, assets: [{ item_id: 206, quantity: 8 }] }, entryItemId: 206 }).state, 'refund');
  assert.equal(classifyReceivedTransfer({ campaign, receipt: { ...receipt, assets: [{ item_id: 206, quantity: 3 }] }, entryItemId: 206 }).state, 'refund');
  assert.equal(classifyReceivedTransfer({ campaign: { ...campaign, deposit_mode: 'fixed' }, receipt, entryItemId: 206 }).state, 'refund');
});

test('audience eligibility is verified and never guessed', () => {
  const newPlayers = { ...campaign, audience: 'new_players' };
  assert.equal(classifyReceivedTransfer({ campaign: newPlayers, receipt, entryItemId: 206 }).state, 'pending');
  assert.equal(classifyReceivedTransfer({ campaign: newPlayers, receipt, entryItemId: 206, level: 16 }).state, 'refund');
  assert.equal(classifyReceivedTransfer({ campaign: newPlayers, receipt, entryItemId: 206, level: 10 }).state, 'counted');
  const faction = { ...campaign, audience: 'faction', faction_id: 77 };
  assert.equal(classifyReceivedTransfer({ campaign: faction, receipt, entryItemId: 206 }).state, 'pending');
  assert.equal(classifyReceivedTransfer({ campaign: faction, receipt, entryItemId: 206, factionId: 78 }).state, 'refund');
  assert.equal(classifyReceivedTransfer({ campaign: faction, receipt, entryItemId: 206, factionId: 77 }).state, 'counted');
});

test('cash receipts and post-close transfers are handled correctly', () => {
  const cash = { ...campaign, entry_item: 'Cash', quantity_per_ticket: 5000000, maximum_deposit: 5000000 };
  const money = { ...receipt, kind: 'cash', assets: [{ quantity: 5000000 }] };
  assert.equal(classifyReceivedTransfer({ campaign: cash, receipt: money, entryItemId: null }).state, 'counted');
  assert.equal(classifyReceivedTransfer({ campaign: { ...cash, closes_at: 999000 }, receipt: money }).state, 'refund');
});

test('prize selection never gives two tiers to the same player', () => {
  const players = Array.from({ length: 8 }, (_, i) => ({ player_id: i + 1, player_name: 'Player ' + (i + 1) }));
  const prizes = [{ percentage: 50 }, { percentage: 25 }, { percentage: 10 }];
  const winners = choosePrizeWinners(players, prizes, 'pool', 1000, 'Xanax');
  assert.equal(winners.length, 3);
  assert.equal(new Set(winners.map(w => w.player_id)).size, 3);
  assert.deepEqual(winners.map(w => w.quantity), [500, 250, 100]);
  assert.ok(winners.every(w => w.prize_item === 'Xanax'));
});


test('paused campaigns refund transfers received during the pause window', () => {
  const decision = classifyReceivedTransfer({
    campaign, receipt, entryItemId: 206, pausedAtReceipt: true,
  });
  assert.equal(decision.state, 'refund');
  assert.match(decision.reason, /paused/);
});

test('seeded winner selection is reproducible and distinct', () => {
  const players = Array.from({ length: 20 }, (_, i) => ({ player_id: i + 1, player_name: 'Player ' + (i + 1) }));
  const prizes = [{ percentage: 50 }, { percentage: 25 }, { percentage: 10 }];
  const first = choosePrizeWinners(players, prizes, 'pool', 1000, 'Xanax', 'test-seed');
  const second = choosePrizeWinners(players, prizes, 'pool', 1000, 'Xanax', 'test-seed');
  assert.deepEqual(first, second);
  assert.equal(new Set(first.map(winner => winner.player_id)).size, 3);
  assert.notDeepEqual(first, choosePrizeWinners(players, prizes, 'pool', 1000, 'Xanax', 'another-seed'));
});
