import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { once } from 'node:events';
import { test } from 'node:test';
import { createApp, verifyTornIdentity } from './server.mjs';
import { drawInvitation, drawInvitationLink } from './public/draw-invitation.mjs';
import { choosePrizeWinners, finalizeTransferCampaign } from './lucky-draw-engine.mjs';

test('seeded winner selection is reproducible and never awards multiple tiers to one player', () => {
  const players = [
    { player_id: 11, player_name: 'One' },
    { player_id: 22, player_name: 'Two' },
    { player_id: 33, player_name: 'Three' },
    { player_id: 44, player_name: 'Four' },
  ];
  const prizes = [
    { quantity: 1, item: 'Xanax' },
    { quantity: 2, item: 'Xanax' },
    { quantity: 3, item: 'Xanax' },
  ];
  const seed = 'a'.repeat(64);
  const first = choosePrizeWinners(players, prizes, 'fixed', 0, 'Cash', seed);
  const second = choosePrizeWinners(players, prizes, 'fixed', 0, 'Cash', seed);
  assert.deepEqual(first, second);
  assert.equal(first.length, 3);
  assert.equal(new Set(first.map(winner => winner.player_id)).size, 3);
  assert.deepEqual(first.map(winner => winner.prize_rank), [1, 2, 3]);
  assert.deepEqual(first.map(winner => winner.quantity), [1, 2, 3]);
});

test('Torn identity verification checks the player against the key owner', async () => {
  const key = 'abcd1234abcd1234';
  const fakeTorn = owner => async (url, { headers }) => {
    assert.equal(headers.Authorization, 'ApiKey ' + key);
    return Response.json(url.endsWith('/user/basic')
      ? { profile: { id: 7, name: 'Player' } }
      : { info: { user: { id: owner }, access: { type: 'Minimal Access' } } });
  };
  assert.deepEqual(await verifyTornIdentity(key, fakeTorn(7)), { id: 7, name: 'Player' });
  await assert.rejects(verifyTornIdentity(key, fakeTorn(8)), { status: 401 });
});

test('free entries are durable across sessions and the scheduled result is public', async t => {
  const origin = 'http://localhost';
  const postgres = new PGlite();
  await postgres.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;');
  await postgres.exec(readFileSync(new URL('./database/001_lucky_draw.sql', import.meta.url), 'utf8'));
  await postgres.exec(readFileSync(new URL('./database/002_draw_creators.sql', import.meta.url), 'utf8'));
  await postgres.exec(readFileSync(new URL('./database/003_player_accounts.sql', import.meta.url), 'utf8'));
  await postgres.exec(readFileSync(new URL('./database/004_draw_reports.sql', import.meta.url), 'utf8'));
  await postgres.exec(readFileSync(new URL('./database/005_full_campaign_schema.sql', import.meta.url), 'utf8'));
  await postgres.exec(readFileSync(new URL('./database/006_transfer_sync.sql', import.meta.url), 'utf8'));
  await postgres.exec(readFileSync(new URL('./database/008_campaign_experience.sql', import.meta.url), 'utf8'));
  await postgres.exec(readFileSync(new URL('./database/009_campaign_delete_protection.sql', import.meta.url), 'utf8'));
  await postgres.exec(readFileSync(new URL('./database/010_host_accountability.sql', import.meta.url), 'utf8'));
  await postgres.exec(readFileSync(new URL('./database/011_campaign_refund_tokens.sql', import.meta.url), 'utf8'));
  const database = {
    async query(sql, values) {
      const result = await postgres.query(sql, values);
      return { ...result, rowCount: result.affectedRows };
    },
    transaction: postgres.transaction.bind(postgres),
  };
  let transferToken;
  let refundToken;
  let transferLogs = null;
  process.env.LUCKY_DRAW_ADMIN_IDS = '9';
  const server = createApp({
    database, origin, credentialSecret: 'a'.repeat(64),
    verify: async key => ({ id: Number(key.slice(-1)), name: 'Player ' + Number(key.slice(-1)) }),
    torn: async path => {
      if (path === '/torn/items') return { items: [{ id: 206, name: 'Xanax' }] };
      if (path === '/torn/logtypes') return { logtypes: [{ id: 1, title: 'Money receive' }, { id: 2, title: 'Item receive' }] };
      if (path.startsWith('/user/log?')) return {
        log: transferLogs ?? [{ id: 'receipt-1', timestamp: Math.floor(Date.now() / 1000), details: { title: 'Item receive' },
          data: { sender: 2, items: [{ id: 206, qty: 10 }], message: 'Entry ' + transferToken } }],
        _metadata: { links: { next: null } },
      };
      throw new Error('Unexpected Torn endpoint ' + path);
    },
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await postgres.close();
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = (path, body, cookie = '', requestOrigin = origin) => fetch(base + path, {
    method: 'POST',
    headers: { origin: requestOrigin, cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const login = async key => {
    const response = await post('/api/login', { key });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie').split(';')[0];
  };

  const keyFor = id => '000000000000000' + id;
  const register = key => post('/api/register', { key, name: 'Player ' + Number(key.slice(-1)), tornId: String(Number(key.slice(-1))) });
  assert.equal((await post('/api/login', { key: keyFor(1) })).status, 403);
  assert.equal((await post('/api/register', { key: keyFor(1), name: 'Player 9', tornId: '1' })).status, 400);
  assert.equal((await post('/api/register', { key: keyFor(1), name: 'Player 1', tornId: '9' })).status, 400);
  for (const id of [1, 2, 3, 9]) assert.equal((await register(keyFor(id))).status, 200);
  assert.equal((await register(keyFor(1))).status, 409);
  const host = await login(keyFor(1));
  const player = await login(keyFor(2));
  const admin = await login(keyFor(9));
  const transfer = await post('/api/draws', {
    entryMode: 'transfer', title: 'Verified transfer campaign', description: 'Token-based entry',
    audience: 'all', entryItem: 'Xanax', quantityPerTicket: 10,
    prizeMode: 'pool', prizes: [{ percentage: 45 }],
    depositMode: 'fixed', minimumEntries: 1, daysAfterThreshold: 7, revealDelayHours: 48,
  }, host);
  assert.equal(transfer.status, 201);
  const transferCampaign = await transfer.json();
  transferToken = transferCampaign.entryToken;
  refundToken = transferCampaign.refundToken;
  assert.match(refundToken, /^RF-[A-F0-9]{20}$/);
  assert.match(transferCampaign.entryToken, /^TH-[A-F0-9]{20}$/);
  const { rows: [storedTransfer] } = await postgres.query(
    'SELECT entry_mode, closes_at, entry_token, entry_item_id, minimum_entries, reveal_delay_hours FROM torn_lucky_draw.campaigns WHERE id = $1',
    [transferCampaign.id],
  );
  assert.equal(storedTransfer.entry_mode, 'transfer');
  assert.equal(storedTransfer.closes_at, null);
  assert.equal(storedTransfer.entry_token, transferCampaign.entryToken);
  assert.equal(storedTransfer.entry_item_id, 206);
  assert.equal(storedTransfer.minimum_entries, 1);
  assert.equal(storedTransfer.reveal_delay_hours, 48);
  const hostCampaignDetails = await fetch(base + '/api/draws/' + transferCampaign.id, { headers: { cookie: host } }).then(response => response.json());
  assert.equal(hostCampaignDetails.refundToken, refundToken);
  assert.equal(hostCampaignDetails.campaign.refund_token, undefined);
  const participantCampaignDetails = await fetch(base + '/api/draws/' + transferCampaign.id, { headers: { cookie: player } }).then(response => response.json());
  assert.equal(participantCampaignDetails.refundToken, null);
  assert.equal(participantCampaignDetails.campaign.refund_token, undefined);

  const { rows: syncRows } = await postgres.query(
    'SELECT owner_player_id FROM torn_lucky_draw.sync_state WHERE campaign_id = $1',
    [transferCampaign.id],
  );
  assert.equal(syncRows[0].owner_player_id, 1);
  const hostDetailsResponse = await fetch(base + '/api/draws/' + transferCampaign.id, { headers: { cookie: host } });
  const hostDetails = await hostDetailsResponse.json();
  assert.equal(hostDetails.entryToken, transferCampaign.entryToken);
  const publicDetailsResponse = await fetch(base + '/api/draws/' + transferCampaign.id);
  const publicDetails = await publicDetailsResponse.json();
  assert.equal(publicDetails.entryToken, null);
  assert.equal(publicDetails.campaign.entry_token, undefined);
  const participantDetailsResponse = await fetch(base + '/api/draws/' + transferCampaign.id, { headers: { cookie: player } });
  const participantDetails = await participantDetailsResponse.json();
  assert.equal(participantDetails.entryToken, transferCampaign.entryToken);
  assert.equal(participantDetails.enrolled, true);
  assert.equal(participantDetails.participation.state, 'successful');
  assert.equal(participantDetails.participation.transfer.assets[0].quantity, 10);
  const repeatedParticipantDetails = await fetch(base + '/api/draws/' + transferCampaign.id, { headers: { cookie: player } }).then(response => response.json());
  assert.equal(repeatedParticipantDetails.participation.state, 'successful');
  const { rows: [repeatEntryCount] } = await postgres.query(
    "SELECT count(*)::integer AS count FROM torn_lucky_draw.submissions WHERE campaign_id = $1 AND player_id = 2 AND status = 'approved'",
    [transferCampaign.id],
  );
  assert.equal(repeatEntryCount.count, 1);
  transferLogs = [
    { id: 'receipt-1', timestamp: Math.floor(Date.now() / 1000), details: { title: 'Item receive' },
      data: { sender: 2, items: [{ id: 206, qty: 10 }], message: 'Entry ' + transferToken } },
    { id: 'receipt-duplicate-1', timestamp: Math.floor(Date.now() / 1000) + 1, details: { title: 'Item receive' },
      data: { sender: 2, items: [{ id: 206, qty: 10 }], message: 'Second transfer ' + transferToken } },
    { id: 'receipt-invalid-1', timestamp: Math.floor(Date.now() / 1000) + 2, details: { title: 'Item receive' },
      data: { sender: 2, items: [{ id: 206, qty: 5 }], message: 'Invalid transfer ' + transferToken } },
  ];
  const duplicateRefresh = await fetch(base + '/api/draws/' + transferCampaign.id + '?refresh=1', { headers: { cookie: player } }).then(response => response.json());
  assert.equal(duplicateRefresh.participation.state, 'successful');
  const duplicateLogId = 'duplicate-' + createHash('sha256').update('receipt-duplicate-1').digest('hex').slice(0, 32);
  const { rows: [duplicateTask] } = await postgres.query(
    'SELECT sender_player_id, kind, assets, reason FROM torn_lucky_draw.refund_tasks WHERE campaign_id = $1 AND log_id = $2',
    [transferCampaign.id, duplicateLogId],
  );
  assert.equal(duplicateTask.sender_player_id, 2);
  assert.equal(duplicateTask.kind, 'item');
  const duplicateAssets = typeof duplicateTask.assets === 'string' ? JSON.parse(duplicateTask.assets) : duplicateTask.assets;
  assert.equal(duplicateAssets[0].item_id, 206);
  assert.equal(duplicateAssets[0].quantity, 10);
  const duplicateRefreshAgain = await fetch(base + '/api/draws/' + transferCampaign.id + '?refresh=1', { headers: { cookie: player } }).then(response => response.json());
  assert.equal(duplicateRefreshAgain.participation.state, 'successful');
  const { rows: [duplicateCount] } = await postgres.query(
    'SELECT count(*)::integer AS count FROM torn_lucky_draw.refund_tasks WHERE campaign_id = $1 AND log_id = $2',
    [transferCampaign.id, duplicateLogId],
  );
  assert.equal(duplicateCount.count, 1);
  const invalidLogId = 'transfer-' + createHash('sha256').update('receipt-invalid-1').digest('hex').slice(0, 32);
  const { rows: [invalidTask] } = await postgres.query(
    'SELECT sender_player_id, kind, assets, reason FROM torn_lucky_draw.refund_tasks WHERE campaign_id = $1 AND log_id = $2',
    [transferCampaign.id, invalidLogId],
  );
  assert.equal(invalidTask.sender_player_id, 2);
  assert.equal(invalidTask.kind, 'item');
  const invalidAssets = typeof invalidTask.assets === 'string' ? JSON.parse(invalidTask.assets) : invalidTask.assets;
  assert.equal(invalidAssets[0].quantity, 5);
  assert.match(invalidTask.reason, /amount does not match/);
  assert.equal((await post('/api/draws/' + transferCampaign.id + '/pause', {}, player)).status, 403);
  assert.equal((await post('/api/draws/' + transferCampaign.id + '/pause', {}, host)).status, 200);
  assert.equal((await post('/api/draws/' + transferCampaign.id + '/pause', {}, host)).status, 409);
  const { rows: [pausedCampaign] } = await postgres.query(
    'SELECT paused_at FROM torn_lucky_draw.campaigns WHERE id = $1', [transferCampaign.id],
  );
  assert.ok(pausedCampaign.paused_at);
  assert.equal((await post('/api/draws/' + transferCampaign.id + '/resume', {}, host)).status, 200);
  assert.equal((await post('/api/draws/' + transferCampaign.id + '/resume', {}, host)).status, 409);
  const { rows: [resumedPause] } = await postgres.query(
    'SELECT resumed_at FROM torn_lucky_draw.campaign_pauses WHERE campaign_id = $1 ORDER BY paused_at DESC LIMIT 1',
    [transferCampaign.id],
  );
  assert.ok(resumedPause.resumed_at);
  assert.equal((await post('/api/draws/' + transferCampaign.id + '/sync', {}, host)).status, 404);
  const { rows: [receiptCount] } = await postgres.query(
    'SELECT count(*)::integer AS count FROM torn_lucky_draw.receipts WHERE campaign_id = $1',
    [transferCampaign.id],
  );
  assert.equal(receiptCount.count, 0);
  const { rows: [verifiedParticipant] } = await postgres.query(
    "SELECT player_id, quantity, status, evidence FROM torn_lucky_draw.submissions WHERE campaign_id = $1",
    [transferCampaign.id],
  );
  assert.equal(verifiedParticipant.player_id, 2);
  assert.equal(verifiedParticipant.quantity, 10);
  assert.equal(verifiedParticipant.status, 'approved');
  assert.match(verifiedParticipant.evidence, /Original log payload is not retained/);
  const closedAt = Date.now() - 1000;
  await postgres.query('UPDATE torn_lucky_draw.campaigns SET closes_at = $2 WHERE id = $1', [transferCampaign.id, closedAt]);
  await postgres.query(
    'UPDATE torn_lucky_draw.sync_state SET checked_through = $2, has_more = false WHERE campaign_id = $1',
    [transferCampaign.id, Math.floor(Date.now() / 1000) + 1],
  );
  await post('/api/draws/' + transferCampaign.id + '/pause', {}, host);
  const pausedFinalize = await finalizeTransferCampaign(database, transferCampaign.id, Date.now());
  assert.equal(pausedFinalize.state, 'paused');
  await post('/api/draws/' + transferCampaign.id + '/resume', {}, host);
  const finalized = await finalizeTransferCampaign(database, transferCampaign.id, Date.now());
  assert.equal(finalized.state, 'drawn');
  const { rows: [storedWinner] } = await postgres.query(
    'SELECT player_id, prize_item, quantity FROM torn_lucky_draw.winners WHERE campaign_id = $1',
    [transferCampaign.id],
  );
  assert.equal(storedWinner.player_id, 2);
  assert.equal(storedWinner.prize_item, 'Xanax');
  assert.equal(storedWinner.quantity, 4);
  const sealedResponse = await fetch(base + '/api/draws/' + transferCampaign.id, { headers: { cookie: player } });
  const sealedDetails = await sealedResponse.json();
  assert.equal(sealedDetails.winners.length, 0);
  assert.equal(sealedDetails.campaign.winner_id, null);
  await postgres.query('UPDATE torn_lucky_draw.campaigns SET reveal_at = $2 WHERE id = $1', [transferCampaign.id, Date.now() - 1]);
  const paid = await post('/api/draws/' + transferCampaign.id + '/winners/1/paid', { reference: 'TORN-PRIZE-001' }, host);
  assert.equal(paid.status, 200);
  assert.equal((await post('/api/draws/' + transferCampaign.id + '/winners/1/paid', { reference: 'TORN-PRIZE-002' }, host)).status, 404);
  assert.equal((await post('/api/draws/' + transferCampaign.id + '/winners/1/received', {}, host)).status, 404);
  const received = await post('/api/draws/' + transferCampaign.id + '/winners/1/received', {}, player);
  assert.equal(received.status, 200);
  assert.equal((await post('/api/draws/' + transferCampaign.id + '/winners/1/received', {}, player)).status, 404);
  const playerInbox = await fetch(base + '/api/notifications', { headers: { cookie: player } }).then(response => response.json());
  assert.ok(playerInbox.notifications.some(notification => notification.event_type === 'winner_prize_sent'));
  const hostInbox = await fetch(base + '/api/notifications', { headers: { cookie: host } }).then(response => response.json());
  assert.ok(hostInbox.notifications.some(notification => notification.event_type === 'winner_prize_received'));
  const revealedResponse = await fetch(base + '/api/draws/' + transferCampaign.id, { headers: { cookie: player } });
  const revealedDetails = await revealedResponse.json();
  assert.equal(revealedDetails.winners.length, 1);
  assert.ok(revealedDetails.winners[0].received_at);
  const insufficientResponse = await post('/api/draws', {
    entryMode: 'transfer', title: 'Insufficient entry campaign', description: '',
    audience: 'all', entryItem: 'Xanax', quantityPerTicket: 10,
    prizeMode: 'pool', prizes: [{ percentage: 50 }],
    depositMode: 'fixed', minimumEntries: 5, daysAfterThreshold: 7, revealDelayHours: 24,
  }, host);
  assert.equal(insufficientResponse.status, 201);
  const insufficientCampaign = await insufficientResponse.json();
  await postgres.query(`
    INSERT INTO torn_lucky_draw.receipts
      (campaign_id, log_id, sender_player_id, received_at, kind, assets, message, state, reason)
    VALUES ($1, 'insufficient-receipt', 2, $2, 'item', $3, 'token', 'counted', 'Verified')
  `, [insufficientCampaign.id, Date.now(), JSON.stringify([{ item_id: 206, quantity: 10 }])]);
  await postgres.query(`
    INSERT INTO torn_lucky_draw.submissions
      (id, campaign_id, player_id, player_name, quantity, tickets, transfer_reference, evidence, status, created_at)
    VALUES ('22222222-2222-4222-8222-222222222222', $1, 3, 'Player 3', 20, 1, 'verified-derived-entry', 'verified test entry', 'approved', $2)
  `, [insufficientCampaign.id, Date.now()]);
  await postgres.query('UPDATE torn_lucky_draw.campaigns SET closes_at = $2 WHERE id = $1', [insufficientCampaign.id, Date.now() - 1000]);
  await postgres.query(
    'UPDATE torn_lucky_draw.sync_state SET checked_through = $2, has_more = false WHERE campaign_id = $1',
    [insufficientCampaign.id, Math.floor(Date.now() / 1000) + 1],
  );
  const insufficientResult = await finalizeTransferCampaign(database, insufficientCampaign.id, Date.now());
  assert.equal(insufficientResult.state, 'insufficient_entries');
  const { rows: refundTasks } = await postgres.query(
    'SELECT log_id, reason, sender_player_id FROM torn_lucky_draw.refund_tasks WHERE campaign_id = $1 ORDER BY log_id',
    [insufficientCampaign.id],
  );
  assert.equal(refundTasks.length, 2);
  assert.equal(refundTasks[0].log_id, 'insufficient-receipt');
  assert.equal(refundTasks[1].log_id, 'submission-22222222-2222-4222-8222-222222222222');
  assert.equal(refundTasks[1].sender_player_id, 3);
  assert.equal(
    (await post('/api/draws/' + insufficientCampaign.id + '/refunds/insufficient-receipt/mark', { reference: 'HOST-CLAIM' }, host)).status,
    404,
    'Hosts cannot confirm refunds without recipient-side Torn log verification',
  );
  const insufficientPlayersResponse = await post('/api/draws', {
    entryMode: 'transfer', title: 'Insufficient distinct players test', description: '',
    audience: 'all', entryItem: 'Xanax', quantityPerTicket: 10,
    prizeMode: 'fixed', prizes: [{ item: 'Xanax', quantity: 1 }, { item: 'Xanax', quantity: 2 }],
    depositMode: 'fixed', minimumEntries: 1, daysAfterThreshold: 7, revealDelayHours: 24,
  }, host);
  assert.equal(insufficientPlayersResponse.status, 201);
  const insufficientPlayersCampaign = await insufficientPlayersResponse.json();
  const insufficientPlayersSubmissionId = '33333333-3333-4333-8333-333333333333';
  await postgres.query(`
    INSERT INTO torn_lucky_draw.submissions
      (id, campaign_id, player_id, player_name, quantity, tickets, transfer_reference, evidence, status, created_at)
    VALUES ($1, $2, 2, 'Player 2', 10, 1, 'single-player-entry', 'verified test entry', 'approved', $3)
  `, [insufficientPlayersSubmissionId, insufficientPlayersCampaign.id, Date.now()]);
  await postgres.query('UPDATE torn_lucky_draw.campaigns SET closes_at = $2 WHERE id = $1', [insufficientPlayersCampaign.id, Date.now() - 1000]);
  const insufficientPlayersResult = await finalizeTransferCampaign(database, insufficientPlayersCampaign.id, Date.now());
  assert.equal(insufficientPlayersResult.state, 'insufficient_players');
  const { rows: [insufficientPlayersRefund] } = await postgres.query(
    'SELECT log_id, sender_player_id FROM torn_lucky_draw.refund_tasks WHERE campaign_id = $1',
    [insufficientPlayersCampaign.id],
  );
  assert.equal(insufficientPlayersRefund.log_id, 'submission-' + insufficientPlayersSubmissionId);
  assert.equal(insufficientPlayersRefund.sender_player_id, 2);

  const cashRefundCampaignResponse = await post('/api/draws', {
    entryMode: 'transfer', title: 'Cash refund kind test', description: '',
    audience: 'all', entryItem: 'Cash', quantityPerTicket: 100,
    prizeMode: 'pool', prizes: [{ percentage: 50 }],
    depositMode: 'fixed', minimumEntries: 5, daysAfterThreshold: 7, revealDelayHours: 24,
  }, host);
  assert.equal(cashRefundCampaignResponse.status, 201);
  const cashRefundCampaign = await cashRefundCampaignResponse.json();
  await postgres.query(`
    INSERT INTO torn_lucky_draw.submissions
      (id, campaign_id, player_id, player_name, quantity, tickets, transfer_reference, evidence, status, created_at)
    VALUES ('44444444-4444-4444-8444-444444444444', $1, 2, 'Player 2', 100, 1, 'cash-entry', 'verified cash entry', 'approved', $2)
  `, [cashRefundCampaign.id, Date.now()]);
  await postgres.query('UPDATE torn_lucky_draw.campaigns SET closes_at = $2 WHERE id = $1', [cashRefundCampaign.id, Date.now() - 1000]);
  const cashRefundResult = await finalizeTransferCampaign(database, cashRefundCampaign.id, Date.now());
  assert.equal(cashRefundResult.state, 'insufficient_entries');
  const { rows: [cashRefundTask] } = await postgres.query(
    'SELECT kind, assets FROM torn_lucky_draw.refund_tasks WHERE campaign_id = $1',
    [cashRefundCampaign.id],
  );
  assert.equal(cashRefundTask.kind, 'cash');
  const cashAssets = typeof cashRefundTask.assets === 'string' ? JSON.parse(cashRefundTask.assets) : cashRefundTask.assets;
  assert.equal(cashAssets[0].quantity, 100);

  const cancellationCampaignResponse = await post('/api/draws', {
    entryMode: 'transfer', title: 'Cancellation refund test', description: 'Verified entrant refund',
    audience: 'all', entryItem: 'Xanax', quantityPerTicket: 10,
    prizeMode: 'pool', prizes: [{ percentage: 45 }],
    depositMode: 'fixed', minimumEntries: 1, daysAfterThreshold: 7, revealDelayHours: 48,
  }, host);
  assert.equal(cancellationCampaignResponse.status, 201);
  const cancellationCampaign = await cancellationCampaignResponse.json();
  const submissionId = '11111111-1111-4111-8111-111111111111';
  await postgres.query(`
    INSERT INTO torn_lucky_draw.submissions
      (id, campaign_id, player_id, player_name, quantity, tickets, transfer_reference, evidence, status, created_at)
    VALUES ($1, $2, 2, 'Player 2', 20, 1, 'derived-test-reference', 'verified test entry', 'approved', $3)
  `, [submissionId, cancellationCampaign.id, Date.now()]);
  const cancelled = await post('/api/draws/' + cancellationCampaign.id + '/cancel', { note: 'Host cancelled for testing.' }, host);
  assert.equal(cancelled.status, 200);
  assert.equal((await post('/api/draws/' + cancellationCampaign.id + '/cancel', { note: 'Duplicate cancellation attempt.' }, host)).status, 409);
  assert.equal((await post('/api/draws/' + cancellationCampaign.id + '/pause', {}, host)).status, 409);
  const { rows: [queuedCancellationRefund] } = await postgres.query(
    'SELECT log_id, sender_player_id, kind, assets FROM torn_lucky_draw.refund_tasks WHERE campaign_id = $1',
    [cancellationCampaign.id],
  );
  assert.equal(queuedCancellationRefund.log_id, 'submission-' + submissionId);
  assert.equal(queuedCancellationRefund.sender_player_id, 2);
  assert.equal(queuedCancellationRefund.kind, 'item');
  const queuedAssets = typeof queuedCancellationRefund.assets === 'string' ? JSON.parse(queuedCancellationRefund.assets) : queuedCancellationRefund.assets;
  assert.equal(queuedAssets[0].item_id, 206);
  const { rows: [cancellationTokens] } = await postgres.query(
    'SELECT refund_token FROM torn_lucky_draw.campaigns WHERE id = $1', [cancellationCampaign.id],
  );
  assert.match(cancellationTokens.refund_token, /^RF-[A-F0-9]{20}$/);
  transferLogs = [{
    id: 'verified-refund-transfer', timestamp: Math.floor(Date.now() / 1000),
    details: { title: 'Item receive' },
    data: { sender: 1, items: [{ id: 206, qty: 20 }], message: 'Refund ' + cancellationTokens.refund_token },
  }];
  const refundVerification = await post(
    '/api/draws/' + cancellationCampaign.id + '/refunds/submission-' + submissionId + '/verify', {}, player,
  );
  assert.equal(refundVerification.status, 200);
  assert.equal((await refundVerification.json()).refunded, true);
  const { rows: [cancelledSubmission] } = await postgres.query(
    'SELECT refunded_at, refund_reference FROM torn_lucky_draw.submissions WHERE id = $1',
    [submissionId],
  );
  assert.ok(cancelledSubmission.refunded_at);
  assert.equal(cancelledSubmission.refund_reference, 'verified-refund-transfer');
  assert.equal((await post('/api/draws/' + cancellationCampaign.id + '/refunds/submission-' + submissionId + '/verify', {}, player)).status, 200);
  transferLogs = null;
  await assert.rejects(
    postgres.query('DELETE FROM torn_lucky_draw.campaigns WHERE id = $1', [cancellationCampaign.id]),
    /Campaigns with participation or financial activity cannot be deleted/,
  );
  const { rows: [retainedCancelledCampaign] } = await postgres.query(
    'SELECT cancelled_at FROM torn_lucky_draw.campaigns WHERE id = $1', [cancellationCampaign.id],
  );
  assert.ok(retainedCancelledCampaign.cancelled_at);
  const { rows: [retainedRefundTask] } = await postgres.query(
    'SELECT refunded_at, refund_reference FROM torn_lucky_draw.refund_tasks WHERE campaign_id = $1', [cancellationCampaign.id],
  );
  assert.ok(retainedRefundTask.refunded_at);
  assert.equal(retainedRefundTask.refund_reference, 'verified-refund-transfer');

  const draw = { title: 'Test draw', closesAt: Date.now() + 800 };
  assert.equal((await post('/api/draws', draw)).status, 401);
  const other = await post('/api/draws', { ...draw, closesAt: draw.closesAt + 60_000 }, player);
  assert.equal(other.status, 201);
  const otherId = (await other.json()).id;
  assert.equal((await post('/api/draws/' + otherId + '/enter', {}, host)).status, 200);
  const created = await post('/api/draws', draw, host);
  assert.equal(created.status, 201);
  const { id } = await created.json();
  assert.equal(drawInvitation(drawInvitationLink(origin, id)), id);
  const entry = '/api/draws/' + id + '/enter';
  const report = '/api/draws/' + id + '/report';
  const details = 'The host is asking players to send items.';
  assert.equal((await post(report, { details })).status, 401);
  assert.equal((await post(report, { details }, host)).status, 403);
  assert.equal((await post(report, { details: 'Short' }, player)).status, 400);
  assert.equal((await post(report, { details }, player)).status, 200);
  assert.equal((await post(report, { details: 'A duplicate report.' }, player)).status, 200);
  const { rows: reports } = await postgres.query('SELECT details FROM torn_lucky_draw.draw_reports');
  assert.deepEqual(reports.map(row => row.details), [details]);
  assert.equal((await fetch(base + '/api/admin/reports')).status, 403);
  assert.equal((await fetch(base + '/api/admin/reports', { headers: { cookie: player } })).status, 403);
  assert.equal((await post('/api/admin/reports/' + id + '/2/review', {
    status: 'reviewed_action', note: 'Reviewed the report and took action.',
  }, player)).status, 403);
  const adminReports = await fetch(base + '/api/admin/reports', { headers: { cookie: admin } });
  assert.equal(adminReports.status, 200);
  assert.equal((await adminReports.json()).reports.length, 1);
  assert.equal((await post('/api/admin/reports/' + id + '/2/review', {
    status: 'reviewed_action', note: 'Reviewed the report and took action.',
  }, admin)).status, 200);
  const { rows: [reportState] } = await postgres.query(
    'SELECT status, reviewed_at, reviewed_by, resolution_note FROM torn_lucky_draw.draw_reports WHERE campaign_id = $1 AND reporter_id = 2',
    [id],
  );
  assert.equal(reportState.status, 'reviewed_action');
  assert.ok(reportState.reviewed_at);
  assert.equal(Number(reportState.reviewed_by), 9);
  assert.equal(reportState.resolution_note, 'Reviewed the report and took action.');
  const { rows: reportNotifications } = await postgres.query(
    "SELECT event_type FROM torn_lucky_draw.notifications WHERE player_id = 2 AND campaign_id = $1",
    [id],
  );
  assert.ok(reportNotifications.some(row => row.event_type === 'report_reviewed'));

  assert.equal((await post(entry, {}, player, 'https://example.org')).status, 403);
  assert.equal((await post(entry, {}, host)).status, 403);
  assert.equal((await post(entry, {}, player)).status, 200);
  assert.equal((await post(entry, {}, await login(keyFor(2)))).status, 200);
  await new Promise(resolve => setTimeout(resolve, Math.max(0, draw.closesAt - Date.now()) + 50));
  assert.equal((await post(entry, {}, await login(keyFor(3)))).status, 409);
  const results = async () => (await fetch(base + '/api/draws').then(r => r.json())).campaigns.find(draw => draw.id === id);
  const winner = await results();
  assert.equal(winner.entry_count, 1);
  assert.equal(winner.winner_id, 2);
  assert.deepEqual(await results(), winner);
});
