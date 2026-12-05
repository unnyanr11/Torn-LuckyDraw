import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { once } from 'node:events';
import { test } from 'node:test';
import { createApp, verifyTornIdentity } from './server.mjs';
import { drawInvitation, drawInvitationLink } from './public/draw-invitation.mjs';
import { finalizeTransferCampaign } from './lucky-draw-engine.mjs';
import { calculatePoolAllocation } from './pool-allocation.mjs';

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
  await postgres.exec(readFileSync(new URL('./database/009_refund_confirmation_tokens.sql', import.meta.url), 'utf8'));
  await postgres.exec(readFileSync(new URL('./database/010_log_verified_refunds.sql', import.meta.url), 'utf8'));
  await postgres.exec(readFileSync(new URL('./database/011_refund_queue_timestamp.sql', import.meta.url), 'utf8'));
  await postgres.exec(readFileSync(new URL('./database/013_prize_delivery_tokens.sql', import.meta.url), 'utf8'));
  await postgres.exec(readFileSync(new URL('./database/014_campaign_deletion_guard.sql', import.meta.url), 'utf8'));
  await postgres.exec(readFileSync(new URL('./database/015_refund_reminders_and_escalation.sql', import.meta.url), 'utf8'));
  await postgres.exec(readFileSync(new URL('./database/016_host_feedback_and_disputes.sql', import.meta.url), 'utf8'));
  await postgres.exec(readFileSync(new URL('./database/017_host_dispute_moderation_audit.sql', import.meta.url), 'utf8'));
  await postgres.exec(readFileSync(new URL('./database/018_host_dispute_investigation_timeline.sql', import.meta.url), 'utf8'));
  await postgres.exec('CREATE SCHEMA storage; CREATE TABLE storage.buckets (id text PRIMARY KEY, name text NOT NULL, public boolean NOT NULL DEFAULT false, file_size_limit bigint, allowed_mime_types text[]);');
  await postgres.exec(readFileSync(new URL('./database/019_private_dispute_evidence_storage.sql', import.meta.url), 'utf8'));
  await postgres.exec(readFileSync(new URL('./database/020_central_item_mediator.sql', import.meta.url), 'utf8'));
  await postgres.exec(readFileSync(new URL('./database/021_mediator_enable_flag.sql', import.meta.url), 'utf8'));
  await postgres.exec(readFileSync(new URL('./database/022_pool_allocations.sql', import.meta.url), 'utf8'));
  await postgres.exec(readFileSync(new URL('./database/023_enforce_cash_pool_allocations.sql', import.meta.url), 'utf8'));
  await postgres.exec(readFileSync(new URL('./database/024_preserve_mediator_inventory_history.sql', import.meta.url), 'utf8'));
  await postgres.exec(readFileSync(new URL('./database/025_query_performance_indexes.sql', import.meta.url), 'utf8'));
  await postgres.exec(readFileSync(new URL('./database/026_append_only_inventory_movements.sql', import.meta.url), 'utf8'));
  await postgres.exec(readFileSync(new URL('./database/027_refine_query_indexes.sql', import.meta.url), 'utf8'));
  await postgres.exec(readFileSync(new URL('./database/028_prevent_duplicate_torn_transfer_logs.sql', import.meta.url), 'utf8'));
  await postgres.exec(readFileSync(new URL('./database/029_block_inventory_ledger_truncate.sql', import.meta.url), 'utf8'));
  const { rows: refinedIndexes } = await postgres.query("SELECT indexname FROM pg_indexes WHERE schemaname = 'torn_lucky_draw'");
  for (const indexName of ['lucky_draw_host_dispute_activity_actor', 'lucky_draw_host_disputes_reporter', 'lucky_draw_host_disputes_reviewed_by', 'lucky_draw_host_feedback_reporter']) {
    assert.ok(refinedIndexes.some(index => index.indexname === indexName), 'foreign-key index exists: ' + indexName);
  }
  assert.ok(!refinedIndexes.some(index => index.indexname === 'lucky_draw_host_disputes_status_created'), 'redundant host dispute status index removed');
  const { rows: movementLedgerTable } = await postgres.query("SELECT tablename FROM pg_tables WHERE schemaname = 'torn_lucky_draw' AND tablename = 'inventory_movements'");
  assert.equal(movementLedgerTable.length, 1, 'append-only inventory movement ledger table exists');
  const { rows: performanceIndexes } = await postgres.query("SELECT indexname FROM pg_indexes WHERE schemaname = 'torn_lucky_draw'");
  for (const indexName of ['lucky_draw_campaigns_active_closes', 'lucky_draw_entries_campaign_player', 'lucky_draw_receipts_campaign_sender_received', 'lucky_draw_refund_tasks_pending', 'lucky_draw_winners_pending_delivery', 'lucky_draw_notifications_player_created', 'lucky_draw_campaign_events_campaign_visibility_created']) {
    assert.ok(performanceIndexes.some(index => index.indexname === indexName), 'performance index exists: ' + indexName);
  }
  const database = {
    async query(sql, values) {
      const result = await postgres.query(sql, values);
      return { ...result, rowCount: result.affectedRows };
    },
    transaction: postgres.transaction.bind(postgres),
  };
  let transferToken;
  let refundToken;
  let prizeToken;
  let mediatorDepositToken;
  let mediatorPrizeReturnToken;
  process.env.LUCKY_DRAW_ADMIN_IDS = '9';
  const storedEvidence = new Map();
  const storageFetch = async (url, options = {}) => {
    const pathname = new URL(url).pathname;
    const prefix = '/storage/v1/object/private-dispute-evidence/';
    const objectPath = pathname.startsWith(prefix) ? pathname.slice(prefix.length).split('/').map(decodeURIComponent).join('/') : '';
    if (!objectPath) return new Response('{}', { status: 404 });
    if (options.method === 'POST') {
      storedEvidence.set(objectPath, Buffer.from(options.body));
      return new Response('{}', { status: 200 });
    }
    if (options.method === 'DELETE') {
      storedEvidence.delete(objectPath);
      return new Response('{}', { status: 200 });
    }
    if (options.method === 'GET' || !options.method) {
      const bytes = storedEvidence.get(objectPath);
      return bytes ? new Response(bytes, { status: 200 }) : new Response('{}', { status: 404 });
    }
    return new Response('{}', { status: 405 });
  };
  const server = createApp({
    database, origin, credentialSecret: 'a'.repeat(64),
    storageBaseUrl: 'https://storage.test', storageSecretKey: 'test-secret', storageFetch,
    verify: async key => ({ id: Number(key), name: Number(key) === 4317919 ? 'Unnyan' : 'Player ' + Number(key) }),
    torn: async (path, key) => {
      if (path === '/torn/items') return { items: [{ id: 206, name: 'Xanax' }] };
      if (path === '/torn/logtypes') return { logtypes: [{ id: 1, title: 'Money receive' }, { id: 2, title: 'Item receive' }] };
      if (path.startsWith('/user/log?')) {
        const log = key.endsWith('2') ? [
          ...(refundToken ? [{ id: 'refund-log-verified-1', timestamp: Math.floor(Date.now() / 1000), details: { title: 'Item receive' },
            data: { sender: 4317919, items: [{ id: 206, qty: 10 }], message: 'Refund ' + refundToken } }] : []),
          ...(prizeToken ? [{ id: 'prize-log-verified-1', timestamp: Math.floor(Date.now() / 1000), details: { title: 'Item receive' },
            data: { sender: 4317919, items: [{ id: 206, qty: 4 }], message: 'Prize ' + prizeToken } }] : []),
        ] : [
          ...(transferToken ? [{ id: 'receipt-1', timestamp: Math.floor(Date.now() / 1000), details: { title: 'Item receive' },
            data: { sender: 2, items: [{ id: 206, qty: 10 }], message: 'Entry ' + transferToken } }] : []),
          ...(mediatorDepositToken ? [{ id: 'mediator-deposit-1', timestamp: Math.floor(Date.now() / 1000), details: { title: 'Item receive' },
            data: { sender: 1, items: [{ id: 206, qty: 2 }], message: 'Deposit ' + mediatorDepositToken } }] : []),
          ...(mediatorPrizeReturnToken ? [{ id: 'mediator-prize-return-1', timestamp: Math.floor(Date.now() / 1000), details: { title: 'Item receive' },
            data: { sender: 4317919, items: [{ id: 206, qty: 2 }], message: 'Refund ' + mediatorPrizeReturnToken } }] : []),
        ];
        return { log, _metadata: { links: { next: null } } };
      }
      throw new Error('Unexpected Torn endpoint ' + path);
    },
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await postgres.close();
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  const healthResponse = await fetch(base + '/api/health');
  assert.equal(healthResponse.status, 200);
  const healthPayload = await healthResponse.json();
  assert.equal(healthPayload.status, 'ok');
  assert.equal(healthPayload.database, 'reachable');
  assert.ok(Number.isFinite(healthPayload.databaseLatencyMs));
  assert.equal(healthResponse.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
  assert.equal(healthResponse.headers.get('permissions-policy'), 'camera=(), microphone=(), geolocation=()');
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

  const keyFor = id => String(id).padStart(16, '0');
  const playerFromKey = key => Number(key) === 4317919 ? 'Unnyan' : 'Player ' + Number(key);
  const register = key => post('/api/register', { key, name: playerFromKey(key), tornId: String(Number(key)) });
  assert.equal((await post('/api/login', { key: keyFor(1) })).status, 403);
  assert.equal((await post('/api/register', { key: keyFor(1), name: 'Player 9', tornId: '1' })).status, 400);
  assert.equal((await post('/api/register', { key: keyFor(1), name: 'Player 1', tornId: '9' })).status, 400);
  for (const id of [1, 2, 3, 9, 4317919]) assert.equal((await register(keyFor(id))).status, 200);
  const unnyanAdmin = await login(keyFor(4317919));
  const adminStatus = await fetch(base + '/api/draws', { headers: { cookie: unnyanAdmin } });
  assert.equal((await adminStatus.json()).isAdmin, true, 'Unnyan is always a platform administrator');
  const ordinaryStatus = await fetch(base + '/api/draws', { headers: { cookie: await login(keyFor(1)) } });
  assert.equal((await ordinaryStatus.json()).isAdmin, false, 'ordinary hosts do not inherit admin access');
  assert.equal((await register(keyFor(1))).status, 409);
  const host = await login(keyFor(1));
  const player = await login(keyFor(2));
  const transfer = await post('/api/draws', {
    entryMode: 'transfer', title: 'Verified transfer campaign', description: 'Token-based entry',
    audience: 'all', entryItem: 'Xanax', quantityPerTicket: 10,
    prizeMode: 'pool', prizes: [{ percentage: 45 }],
    depositMode: 'fixed', minimumEntries: 1, daysAfterThreshold: 7, revealDelayHours: 48,
  }, host);
  assert.equal(transfer.status, 201);
  const transferCampaign = await transfer.json();
  transferToken = transferCampaign.entryToken;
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
  const { rows: syncRows } = await postgres.query(
    'SELECT owner_player_id FROM torn_lucky_draw.sync_state WHERE campaign_id = $1',
    [transferCampaign.id],
  );
  assert.equal(syncRows[0].owner_player_id, 4317919);
  const hostDetailsResponse = await fetch(base + '/api/draws/' + transferCampaign.id, { headers: { cookie: host } });
  const hostDetails = await hostDetailsResponse.json();
  assert.equal(hostDetails.entryToken, transferCampaign.entryToken);
  const enrollmentResponse = await post('/api/draws/' + transferCampaign.id + '/enroll', {}, player);
  assert.equal(enrollmentResponse.status, 200);
  const publicDetailsResponse = await fetch(base + '/api/draws/' + transferCampaign.id);
  const publicDetails = await publicDetailsResponse.json();
  assert.equal(publicDetails.entryToken, null);
  assert.equal(publicDetails.campaign.entry_token, undefined);
  const participantDetailsResponse = await fetch(base + '/api/draws/' + transferCampaign.id, { headers: { cookie: player } });
  const participantDetails = await participantDetailsResponse.json();
  assert.equal(participantDetails.entryToken, transferCampaign.entryToken);
  assert.equal(participantDetails.enrolled, true);
  assert.equal(participantDetails.entryDetected, false);
  const hostSyncDenied = await post('/api/draws/' + transferCampaign.id + '/sync', {}, host);
  assert.equal(hostSyncDenied.status, 403, 'the host cannot sync item receipts from the mediator account');
  const synced = await post('/api/draws/' + transferCampaign.id + '/sync', {}, unnyanAdmin);
  assert.equal(synced.status, 200);
  const syncResult = await synced.json();
  assert.equal(syncResult.counted, 1);
  const { rows: [countedReceipt] } = await postgres.query(
    'SELECT state FROM torn_lucky_draw.receipts WHERE campaign_id = $1 AND log_id = $2',
    [transferCampaign.id, 'receipt-1'],
  );
  assert.equal(countedReceipt.state, 'counted');
  const { rows: [submission] } = await postgres.query(
    'SELECT player_id, quantity, status FROM torn_lucky_draw.submissions WHERE campaign_id = $1',
    [transferCampaign.id],
  );
  assert.equal(submission.player_id, 2);
  assert.equal(submission.quantity, 10);
  assert.equal(submission.status, 'approved');
  const closedAt = Date.now() - 1000;
  await postgres.query('UPDATE torn_lucky_draw.campaigns SET closes_at = $2 WHERE id = $1', [transferCampaign.id, closedAt]);
  await postgres.query(
    'UPDATE torn_lucky_draw.sync_state SET checked_through = $2, has_more = false WHERE campaign_id = $1',
    [transferCampaign.id, Math.floor(Date.now() / 1000) + 1],
  );
  const finalized = await finalizeTransferCampaign(database, transferCampaign.id, Date.now());
  assert.equal(finalized.state, 'drawn');
  const { rows: [storedWinner] } = await postgres.query(
    'SELECT player_id, prize_item, quantity, prize_token FROM torn_lucky_draw.winners WHERE campaign_id = $1',
    [transferCampaign.id],
  );
  assert.equal(storedWinner.player_id, 2);
  assert.equal(storedWinner.prize_item, 'Xanax');
  assert.equal(storedWinner.quantity, 4);
  prizeToken = storedWinner.prize_token;
  assert.match(prizeToken, /^PR-[A-F0-9]{20}$/);
  const { rows: [reservedPrizeMovement] } = await postgres.query(
    "SELECT movement_type, quantity, status FROM torn_lucky_draw.inventory_movements WHERE movement_key = $1",
    ['reserve:' + transferCampaign.id + ':1:206'],
  );
  assert.deepEqual(
    [reservedPrizeMovement?.movement_type, Number(reservedPrizeMovement?.quantity), reservedPrizeMovement?.status],
    ['reserved_for_winner', 4, 'reserved'],
    'winner insertion appends an exact reservation movement',
  );
  const sealedResponse = await fetch(base + '/api/draws/' + transferCampaign.id, { headers: { cookie: player } });
  const sealedDetails = await sealedResponse.json();
  assert.equal(sealedDetails.winners.length, 0);
  assert.equal(sealedDetails.campaign.winner_id, null);
  await postgres.query('UPDATE torn_lucky_draw.campaigns SET reveal_at = $2 WHERE id = $1', [transferCampaign.id, Date.now() - 1]);
  const paid = await post('/api/draws/' + transferCampaign.id + '/winners/1/paid', { reference: 'TORN-PRIZE-001' }, host);
  assert.equal(paid.status, 404);
  const received = await post('/api/draws/' + transferCampaign.id + '/winners/1/received', {}, player);
  assert.equal(received.status, 404);
  const handler = server.listeners('request')[0];
  const prizeVerification = await handler.processPrizeVerifications();
  assert.equal(prizeVerification.verified, 1);
  const revealedResponse = await fetch(base + '/api/draws/' + transferCampaign.id, { headers: { cookie: player } });
  const revealedDetails = await revealedResponse.json();
  assert.equal(revealedDetails.winners.length, 1);
  assert.ok(revealedDetails.winners[0].prize_verified_at);
  assert.equal(revealedDetails.winners[0].prize_token, undefined);
  const hostRevealedDetails = await (await fetch(base + '/api/draws/' + transferCampaign.id, { headers: { cookie: host } })).json();
  assert.equal(hostRevealedDetails.winners[0].prize_token, null, 'hosts cannot access mediator item delivery tokens');
  const adminRevealedDetails = await (await fetch(base + '/api/draws/' + transferCampaign.id, { headers: { cookie: unnyanAdmin } })).json();
  assert.match(adminRevealedDetails.winners[0].prize_token, /^PR-[A-F0-9]{20}$/);
  assert.ok(adminRevealedDetails.winners[0].prize_received_log_id);
  const { rows: [deliveredPrizeMovement] } = await postgres.query(
    "SELECT movement_type, quantity, transaction_id, status FROM torn_lucky_draw.inventory_movements WHERE movement_key = $1",
    ['delivery:' + transferCampaign.id + ':1:206'],
  );
  assert.deepEqual(
    [deliveredPrizeMovement?.movement_type, Number(deliveredPrizeMovement?.quantity),
      deliveredPrizeMovement?.transaction_id, deliveredPrizeMovement?.status],
    ['prize_delivered', 4, 'prize-log-verified-1', 'verified_delivered'],
    'verified incoming Torn log appends the delivery movement with source transaction',
  );
  const fixedItemPrizeResponse = await post('/api/draws', {
    entryMode: 'transfer', title: 'Mediator-secured fixed item prize', description: 'Host prize must be deposited first',
    audience: 'all', entryItem: 'Cash', quantityPerTicket: 100000,
    prizeMode: 'fixed', prizes: [{ item: 'Xanax', quantity: 2 }],
    depositMode: 'fixed', minimumEntries: 1, daysAfterThreshold: 7, revealDelayHours: 48,
  }, host);
  assert.equal(fixedItemPrizeResponse.status, 201);
  const fixedItemPrizeCampaign = await fixedItemPrizeResponse.json();
  mediatorDepositToken = fixedItemPrizeCampaign.mediatorPrizeToken;
  assert.match(mediatorDepositToken, /^MP-[A-F0-9]{20}$/);
  assert.equal(fixedItemPrizeCampaign.mediatorPlayerId, 4317919);
  const { rows: [fixedPrizeStored] } = await postgres.query(
    'SELECT mediator_enabled, mediator_prize_status, mediator_prize_requirements FROM torn_lucky_draw.campaigns WHERE id = $1',
    [fixedItemPrizeCampaign.id],
  );
  assert.equal(fixedPrizeStored.mediator_enabled, true);
  assert.equal(fixedPrizeStored.mediator_prize_status, 'awaiting_deposit');
  const fixedPrizeRequirements = Array.isArray(fixedPrizeStored.mediator_prize_requirements)
    ? fixedPrizeStored.mediator_prize_requirements : JSON.parse(fixedPrizeStored.mediator_prize_requirements);
  assert.deepEqual(fixedPrizeRequirements, [{ item_id: 206, item: 'Xanax', quantity: 2 }]);
  const lockedEnrollment = await post('/api/draws/' + fixedItemPrizeCampaign.id + '/enroll', {}, player);
  assert.equal(lockedEnrollment.status, 409, 'participants cannot enroll before item prizes are secured');
  const hostDepositDetails = await (await fetch(base + '/api/draws/' + fixedItemPrizeCampaign.id, { headers: { cookie: host } })).json();
  assert.equal(hostDepositDetails.mediatorPrizeToken, mediatorDepositToken);
  const mediatorAdminList = await fetch(base + '/api/admin/mediator/campaigns', { headers: { cookie: unnyanAdmin } });
  assert.equal(mediatorAdminList.status, 200);
  const mediatorAdminPayload = await mediatorAdminList.json();
  assert.ok(mediatorAdminPayload.campaigns.some(item => item.id === fixedItemPrizeCampaign.id));
  assert.ok(Array.isArray(mediatorAdminPayload.inventoryLedger), 'administrator response includes consolidated item inventory');
  for (const field of ['received_quantity', 'reserved_quantity', 'awaiting_refund_quantity', 'verified_refunded_quantity', 'delivered_quantity', 'remaining_quantity']) {
    if (mediatorAdminPayload.inventoryLedger.length) assert.ok(field in mediatorAdminPayload.inventoryLedger[0], 'inventory ledger includes ' + field);
  }
  const hostMediatorList = await fetch(base + '/api/admin/mediator/campaigns', { headers: { cookie: host } });
  assert.equal(hostMediatorList.status, 403, 'ordinary hosts cannot access the mediator console');
  const handlerForMediator = server.listeners('request')[0];
  const mediatorDepositRun = await handlerForMediator.processMediatorPrizeDeposits();
  assert.equal(mediatorDepositRun.ready, 1);
  const refreshedMediatorLedger = await (await fetch(base + '/api/admin/mediator/campaigns', { headers: { cookie: unnyanAdmin } })).json();
  assert.ok(Array.isArray(refreshedMediatorLedger.inventoryTransactions), 'administrator response includes item transaction history');
  assert.equal(Number(refreshedMediatorLedger.inventoryReconciliation?.missing_in_ledger), 0, 'all verified incoming mediator movements are present in the immutable ledger');
  assert.ok(Number(refreshedMediatorLedger.inventoryReconciliation?.expected_incoming_movements) >= 2, 'reconciliation includes entry and prize-deposit movements');
  for (const field of [
    'expected_movements', 'recorded_movements', 'missing_movements',
    'expected_reservations', 'recorded_reservations', 'missing_reservations',
    'expected_pending_refunds', 'recorded_pending_refunds', 'missing_pending_refunds',
    'expected_verified_refunds', 'recorded_verified_refunds', 'missing_verified_refunds',
    'expected_deliveries', 'recorded_deliveries', 'missing_deliveries',
    'unexpected_movements',
  ]) {
    assert.ok(Number.isInteger(Number(refreshedMediatorLedger.inventoryReconciliation?.[field])),
      'full reconciliation exposes numeric ' + field);
  }
  assert.equal(Number(refreshedMediatorLedger.inventoryReconciliation?.missing_movements), 0,
    'all expected incoming, reservation, refund and delivery movements are recorded');
  const unexpectedBeforeOrphan = Number(refreshedMediatorLedger.inventoryReconciliation?.unexpected_movements);
  assert.ok(Number.isInteger(unexpectedBeforeOrphan),
    'reconciliation reports a numeric baseline for unexpected ledger records');

  await postgres.query(`
    INSERT INTO torn_lucky_draw.inventory_movements
      (movement_key, occurred_at, movement_type, item_id, item_name, quantity,
       campaign_id, campaign_title, status, details)
    VALUES ($1, $2, 'received_entry', 999999, 'Orphan test item', 1,
            $3, 'Orphan reconciliation test', 'test', 'Synthetic orphan detection test')
  `, ['orphan-reconciliation-test:' + Date.now(), Date.now(), fixedItemPrizeCampaign.id]);
  const orphanCheck = await (await fetch(base + '/api/admin/mediator/campaigns', { headers: { cookie: unnyanAdmin } })).json();
  assert.equal(Number(orphanCheck.inventoryReconciliation?.unexpected_movements), unexpectedBeforeOrphan + 1,
    'reconciliation detects an additional immutable ledger row with no matching source record');

  assert.ok(refreshedMediatorLedger.inventoryTransactions.some(item =>
    item.campaign_id === fixedItemPrizeCampaign.id &&
    item.movement_type === 'received_prize_deposit' &&
    item.transaction_id === 'mediator-deposit-1' &&
    Number(item.quantity) === 2
  ), 'verified mediator prize deposit appears with its Torn log ID and quantity');
  await assert.rejects(
    postgres.query(`
      INSERT INTO torn_lucky_draw.receipts
        (campaign_id, log_id, sender_player_id, received_at, kind, assets, message)
      VALUES ($1, 'mediator-deposit-1', 1, $2, 'item', $3, 'duplicate transfer')
    `, [fixedItemPrizeCampaign.id, Date.now(), JSON.stringify([{ item_id: 206, quantity: 2 }])]),
    /already been recorded/,
    'one Torn log cannot be recorded as both an entry receipt and mediator prize deposit',
  );

  const historyUrl = base + '/api/admin/mediator/inventory-history?limit=1&offset=0&type=received_prize_deposit';
  const historyPage = await fetch(historyUrl, { headers: { cookie: unnyanAdmin } });
  assert.equal(historyPage.status, 200);
  const historyPayload = await historyPage.json();
  assert.equal(historyPayload.limit, 1);
  assert.ok(Number(historyPayload.total) >= 1);
  assert.equal(historyPayload.transactions.length, 1);
  assert.equal(historyPayload.transactions[0].movement_type, 'received_prize_deposit');
  const historySearch = await fetch(base + '/api/admin/mediator/inventory-history?q=mediator-deposit-1', { headers: { cookie: unnyanAdmin } });
  assert.equal(historySearch.status, 200);
  const historySearchPayload = await historySearch.json();
  assert.ok(historySearchPayload.transactions.some(item => item.transaction_id === 'mediator-deposit-1'));
  assert.equal((await fetch(historyUrl, { headers: { cookie: host } })).status, 403, 'ordinary hosts cannot access paginated inventory history');
  assert.equal((await fetch(base + '/api/admin/mediator/inventory-history?type=invalid', { headers: { cookie: unnyanAdmin } })).status, 400);
  assert.ok(refreshedMediatorLedger.inventoryTransactions.some(item =>
    item.campaign_id === transferCampaign.id &&
    item.movement_type === 'received_entry' &&
    item.transaction_id === 'receipt-1'
  ), 'verified item entry appears in mediator transaction history');
  const { rows: [ledgerEntry] } = await postgres.query("SELECT movement_type, item_id, quantity, transaction_id FROM torn_lucky_draw.inventory_movements WHERE movement_key = $1", ['entry:' + transferCampaign.id + ':receipt-1:206']);
  assert.equal(ledgerEntry?.movement_type, 'received_entry', 'receipt trigger appends an entry movement');
  assert.equal(Number(ledgerEntry?.quantity), 10, 'ledger stores the verified received quantity');
  const { rows: [ledgerDeposit] } = await postgres.query("SELECT movement_type, quantity, transaction_id FROM torn_lucky_draw.inventory_movements WHERE movement_key = $1", ['deposit:' + fixedItemPrizeCampaign.id + ':mediator-deposit-1:206']);
  assert.equal(ledgerDeposit?.movement_type, 'received_prize_deposit', 'mediator deposit trigger appends a prize deposit movement');
  assert.equal(Number(ledgerDeposit?.quantity), 2, 'ledger records exact deposited prize quantity');
  assert.equal(ledgerDeposit?.transaction_id, 'mediator-deposit-1', 'ledger preserves prize deposit Torn log ID');
  assert.equal(ledgerEntry?.transaction_id, 'receipt-1', 'ledger retains the Torn transaction ID');
  await assert.rejects(postgres.query("UPDATE torn_lucky_draw.inventory_movements SET quantity = 999 WHERE movement_key = $1", ['entry:' + transferCampaign.id + ':receipt-1:206']), /append-only/);
  await assert.rejects(postgres.exec('TRUNCATE torn_lucky_draw.inventory_movements'), /TRUNCATE is prohibited/, 'bulk truncation cannot erase the append-only inventory ledger');
  await postgres.query(
    'UPDATE torn_lucky_draw.campaigns SET drawn_at = $2 WHERE id = $1',
    [transferCampaign.id, Date.now() - 60 * 86400000],
  );
  await postgres.query('SELECT torn_lucky_draw.purge_expired_transfer_logs()');
  const { rows: retainedMediatorReceipt } = await postgres.query(
    'SELECT log_id FROM torn_lucky_draw.receipts WHERE campaign_id = $1 AND log_id = $2',
    [transferCampaign.id, 'receipt-1'],
  );
  assert.equal(retainedMediatorReceipt.length, 1, 'mediator receipts are retained for long-term inventory history');
  const { rows: retainedMediatorCursor } = await postgres.query(
    'SELECT campaign_id FROM torn_lucky_draw.sync_state WHERE campaign_id = $1',
    [transferCampaign.id],
  );
  assert.equal(retainedMediatorCursor.length, 1, 'mediator sync cursor is retained with its audit history');
  const { rows: [securedPrize] } = await postgres.query(
    'SELECT mediator_prize_status, mediator_prize_deposited_at FROM torn_lucky_draw.campaigns WHERE id = $1',
    [fixedItemPrizeCampaign.id],
  );
  assert.equal(securedPrize.mediator_prize_status, 'ready');
  assert.ok(securedPrize.mediator_prize_deposited_at);
  const depositEnrollment = await post('/api/draws/' + fixedItemPrizeCampaign.id + '/enroll', {}, player);
  assert.equal(depositEnrollment.status, 200, 'enrollment opens after exact item deposit verification');

  const fixedPrizeCancellation = await post('/api/draws/' + fixedItemPrizeCampaign.id + '/cancel', { note: 'Return the secured item prize deposit.' }, host);
  assert.equal(fixedPrizeCancellation.status, 200);
  const fixedPrizeCancellationResult = await fixedPrizeCancellation.json();
  assert.equal(fixedPrizeCancellationResult.refundsQueued, 1, 'mediator-held host item prizes are queued for return');
  const { rows: [mediatorReturnTask] } = await postgres.query(
    'SELECT sender_player_id, refund_from_player_id, refund_token, kind, assets FROM torn_lucky_draw.refund_tasks WHERE campaign_id = $1',
    [fixedItemPrizeCampaign.id],
  );
  assert.equal(mediatorReturnTask.sender_player_id, 1);
  assert.equal(mediatorReturnTask.refund_from_player_id, 4317919);
  assert.equal(mediatorReturnTask.kind, 'item');
  mediatorPrizeReturnToken = mediatorReturnTask.refund_token;
  assert.match(mediatorPrizeReturnToken, /^RF-[A-F0-9]{20}$/);
  const mediatorReturnVerification = await handlerForMediator.processRefundVerifications();
  assert.equal(mediatorReturnVerification.verified, 1, 'host incoming Torn logs verify the mediator return');

  const cashOnlyResponse = await post('/api/draws', {
    entryMode: 'transfer', title: 'Cash-only unchanged route', description: '',
    audience: 'all', entryItem: 'Cash', quantityPerTicket: 100000,
    prizeMode: 'fixed', prizes: [{ item: 'Cash', quantity: 50000 }],
    depositMode: 'fixed', minimumEntries: 1, daysAfterThreshold: 7, revealDelayHours: 48,
  }, host);
  assert.equal(cashOnlyResponse.status, 201);
  const cashOnlyCampaign = await cashOnlyResponse.json();
  const { rows: [cashOnlyStored] } = await postgres.query(
    'SELECT mediator_enabled FROM torn_lucky_draw.campaigns WHERE id = $1', [cashOnlyCampaign.id],
  );
  assert.equal(cashOnlyStored.mediator_enabled, false, 'cash-only campaigns keep the original host route');
  await assert.rejects(
    postgres.query(`
      INSERT INTO torn_lucky_draw.pool_allocations (
        campaign_id, total_entry_value, winner_distributed_value, remaining_value,
        mediator_share_value, host_share_value, distribution_percentage, calculated_at
      ) VALUES ($1, 100000, 75000, 25000, 5000, 20000, 75, $2)
    `, [cashOnlyCampaign.id, Date.now()]),
    /only allowed for cash-entry pool campaigns/,
    'fixed-prize cash campaigns must not receive pool allocations',
  );

  const insufficientResponse = await post('/api/draws', {
    entryMode: 'transfer', title: 'Insufficient entry campaign', description: '',
    audience: 'all', entryItem: 'Xanax', quantityPerTicket: 10,
    prizeMode: 'pool', prizes: [{ percentage: 50 }],
    depositMode: 'fixed', minimumEntries: 5, daysAfterThreshold: 7, revealDelayHours: 24,
  }, host);
  assert.equal(insufficientResponse.status, 201);
  const insufficientCampaign = await insufficientResponse.json();
  await assert.rejects(
    postgres.query(`
      INSERT INTO torn_lucky_draw.pool_allocations (
        campaign_id, total_entry_value, winner_distributed_value, remaining_value,
        mediator_share_value, host_share_value, distribution_percentage, calculated_at
      ) VALUES ($1, 100000, 75000, 25000, 5000, 20000, 75, $2)
    `, [insufficientCampaign.id, Date.now()]),
    /only allowed for cash-entry pool campaigns/,
    'item-denominated pool campaigns must not receive cash allocations',
  );
  await postgres.query(`
    INSERT INTO torn_lucky_draw.receipts
      (campaign_id, log_id, sender_player_id, received_at, kind, assets, message, state, reason)
    VALUES ($1, 'insufficient-receipt', 2, $2, 'item', $3, 'token', 'counted', 'Verified')
  `, [insufficientCampaign.id, Date.now(), JSON.stringify([{ item_id: 206, quantity: 10 }])]);
  await postgres.query('UPDATE torn_lucky_draw.campaigns SET closes_at = $2 WHERE id = $1', [insufficientCampaign.id, Date.now() - 1000]);
  await postgres.query(
    'UPDATE torn_lucky_draw.sync_state SET checked_through = $2, has_more = false WHERE campaign_id = $1',
    [insufficientCampaign.id, Math.floor(Date.now() / 1000) + 1],
  );
  const insufficientResult = await finalizeTransferCampaign(database, insufficientCampaign.id, Date.now());
  assert.equal(insufficientResult.state, 'insufficient_entries');
  const { rows: [refundTask] } = await postgres.query(
    'SELECT log_id, reason FROM torn_lucky_draw.refund_tasks WHERE campaign_id = $1',
    [insufficientCampaign.id],
  );
  assert.equal(refundTask.log_id, 'insufficient-receipt');
  const { rows: [refundOwner] } = await postgres.query(
    'SELECT refund_from_player_id FROM torn_lucky_draw.refund_tasks WHERE campaign_id = $1', [insufficientCampaign.id],
  );
  assert.equal(refundOwner.refund_from_player_id, 4317919);
  assert.equal((await post('/api/draws/' + insufficientCampaign.id + '/refunds/insufficient-receipt/mark', { reference: 'HOST-CLAIM' }, host)).status, 404);
  const { rows: [pendingRefund] } = await postgres.query(
    'SELECT refund_token, refund_verified_at FROM torn_lucky_draw.refund_tasks WHERE campaign_id = $1',
    [insufficientCampaign.id],
  );
  refundToken = pendingRefund.refund_token;
  assert.match(refundToken, /^RF-[A-F0-9]{20}$/);
  assert.equal(pendingRefund.refund_verified_at, null);
  const { rows: [awaitingRefundMovement] } = await postgres.query(
    "SELECT movement_type, quantity, source_transaction_id, status FROM torn_lucky_draw.inventory_movements WHERE movement_key = $1",
    ['refund_awaiting_verification:' + insufficientCampaign.id + ':insufficient-receipt:206'],
  );
  assert.deepEqual(
    [awaitingRefundMovement?.movement_type, Number(awaitingRefundMovement?.quantity),
      awaitingRefundMovement?.source_transaction_id, awaitingRefundMovement?.status],
    ['refund_awaiting_verification', 10, 'insufficient-receipt', 'awaiting_verification'],
    'queued mediator refund appends an awaiting-verification movement',
  );
  await assert.rejects(
    postgres.query('DELETE FROM torn_lucky_draw.campaigns WHERE id = $1', [insufficientCampaign.id]),
    /participant or audit history and cannot be deleted/,
  );
  const { rows: [retainedCampaign] } = await postgres.query(
    'SELECT id, cancelled_at FROM torn_lucky_draw.campaigns WHERE id = $1', [insufficientCampaign.id],
  );
  assert.equal(retainedCampaign.id, insufficientCampaign.id);
  assert.ok(retainedCampaign.cancelled_at);
  await postgres.query(
    'UPDATE torn_lucky_draw.refund_tasks SET refund_queued_at = $3 WHERE campaign_id = $1 AND log_id = $2',
    [insufficientCampaign.id, 'insufficient-receipt', Date.now() - 25 * 60 * 60 * 1000],
  );
  const handlerForRefunds = server.listeners('request')[0];
  const reminderRun = await handlerForRefunds.processRefundReminders(Date.now());
  assert.deepEqual(reminderRun, { reminded: 1, escalated: 0 });
  const reminderAgain = await handlerForRefunds.processRefundReminders(Date.now());
  assert.deepEqual(reminderAgain, { reminded: 0, escalated: 0 });
  const { rows: [hostReminder] } = await postgres.query(
    "SELECT event_type FROM torn_lucky_draw.notifications WHERE campaign_id = $1 AND player_id = 4317919 AND event_type = 'refund_reminder_insufficient-receipt'",
    [insufficientCampaign.id],
  );
  assert.ok(hostReminder);
  const escalationRun = await handlerForRefunds.processRefundReminders(Date.now() + 49 * 60 * 60 * 1000);
  assert.deepEqual(escalationRun, { reminded: 0, escalated: 1 });
  const { rows: [recipientFollowup] } = await postgres.query(
    "SELECT event_type FROM torn_lucky_draw.notifications WHERE campaign_id = $1 AND player_id = 2 AND event_type = 'refund_followup_insufficient-receipt'",
    [insufficientCampaign.id],
  );
  assert.ok(recipientFollowup);
  const verification = await handlerForRefunds.processRefundVerifications();
  assert.equal(verification.verified, 1);
  const { rows: [verifiedRefund] } = await postgres.query(
    'SELECT refund_verified_at, refund_received_log_id FROM torn_lucky_draw.refund_tasks WHERE campaign_id = $1',
    [insufficientCampaign.id],
  );
  assert.ok(verifiedRefund.refund_verified_at);
  assert.equal(verifiedRefund.refund_received_log_id, 'refund-log-verified-1');
  const { rows: [verifiedRefundMovement] } = await postgres.query(
    "SELECT movement_type, quantity, transaction_id, source_transaction_id, status FROM torn_lucky_draw.inventory_movements WHERE movement_key = $1",
    ['refund_verified:' + insufficientCampaign.id + ':insufficient-receipt:206'],
  );
  assert.deepEqual(
    [verifiedRefundMovement?.movement_type, Number(verifiedRefundMovement?.quantity),
      verifiedRefundMovement?.transaction_id, verifiedRefundMovement?.source_transaction_id,
      verifiedRefundMovement?.status],
    ['refund_verified', 10, 'refund-log-verified-1', 'insufficient-receipt', 'verified'],
    'verified incoming refund appends a separate immutable movement',
  );
  const hostRefundDetails = await (await fetch(base + '/api/draws/' + insufficientCampaign.id, { headers: { cookie: host } })).json();
  const playerRefundDetails = await (await fetch(base + '/api/draws/' + insufficientCampaign.id, { headers: { cookie: player } })).json();
  assert.equal(hostRefundDetails.refunds[0].refund_token, null, 'the host cannot use a mediator refund token');
  const adminRefundDetails = await (await fetch(base + '/api/draws/' + insufficientCampaign.id, { headers: { cookie: unnyanAdmin } })).json();
  assert.match(adminRefundDetails.refunds[0].refund_token, /^RF-[A-F0-9]{20}$/);
  assert.ok(adminRefundDetails.refunds[0].refund_verified_at);
  assert.equal(playerRefundDetails.refunds.length, 1);
  assert.ok(playerRefundDetails.refunds[0].refund_verified_at);
  assert.equal(playerRefundDetails.refunds[0].refund_token, undefined);
  const cancellationResponse = await post('/api/draws', {
    entryMode: 'transfer', title: 'Cancellation notification test', description: '',
    audience: 'all', entryItem: 'Xanax', quantityPerTicket: 10,
    prizeMode: 'pool', prizes: [{ percentage: 50 }],
    depositMode: 'fixed', minimumEntries: 1, daysAfterThreshold: 7, revealDelayHours: 48,
  }, host);
  assert.equal(cancellationResponse.status, 201);
  const cancellationCampaign = await cancellationResponse.json();
  await postgres.query(
    'INSERT INTO torn_lucky_draw.enrollments (campaign_id, player_id, player_name, enrolled_at) VALUES ($1, 3, $2, $3)',
    [cancellationCampaign.id, 'Player 3', Date.now()],
  );
  await postgres.query(`
    INSERT INTO torn_lucky_draw.receipts
      (campaign_id, log_id, sender_player_id, received_at, kind, assets, message, state, reason)
    VALUES ($1, 'cancel-receipt-1', 2, $2, 'item', $3, 'entry', 'counted', 'Verified')
  `, [cancellationCampaign.id, Date.now(), JSON.stringify([{ item_id: 206, quantity: 10 }])]);
  const cancellationResult = await post('/api/draws/' + cancellationCampaign.id + '/cancel', { note: 'Host cannot continue this campaign.' }, host);
  assert.equal(cancellationResult.status, 200);
  const cancellationSummary = await cancellationResult.json();
  assert.equal(cancellationSummary.cancelled, true);
  assert.equal(cancellationSummary.refundsQueued, 1);
  assert.equal(cancellationSummary.participantsNotified, 2);
  const { rows: cancellationNotifications } = await postgres.query(
    "SELECT player_id, event_type FROM torn_lucky_draw.notifications WHERE campaign_id = $1 ORDER BY player_id",
    [cancellationCampaign.id],
  );
  assert.deepEqual(cancellationNotifications, [
    { player_id: 2, event_type: 'campaign_cancelled' },
    { player_id: 3, event_type: 'campaign_cancelled' },
  ]);
  const playerNotifications = await (await fetch(base + '/api/notifications', { headers: { cookie: player } })).json();
  assert.ok(playerNotifications.notifications.some(n => n.campaign_id === cancellationCampaign.id && n.event_type === 'campaign_cancelled'));
  const publicHostProfileResponse = await fetch(base + '/api/hosts/1');
  assert.equal(publicHostProfileResponse.status, 200);
  const publicHostProfile = await publicHostProfileResponse.json();
  assert.equal(publicHostProfile.host.player_id, 1);
  assert.ok(Array.isArray(publicHostProfile.campaigns));
  assert.ok(publicHostProfile.campaigns.length <= 20);
  assert.equal(publicHostProfile.stats.reliability.verifiedRefunds, 0, 'mediator-handled item refunds do not affect host reliability');
  assert.equal(publicHostProfile.stats.reliability.verifiedPrizes, 1);
  assert.equal(publicHostProfile.stats.reliability.score, null);
  assert.equal(JSON.stringify(publicHostProfile).includes('refund_token'), false);
  assert.equal(JSON.stringify(publicHostProfile).includes('prize_token'), false);
  assert.equal(JSON.stringify(publicHostProfile).includes('entry_token'), false);
  assert.equal((await fetch(base + '/api/hosts/99999999')).status, 404);
  const cancellationDetails = await (await fetch(base + '/api/draws/' + cancellationCampaign.id, { headers: { cookie: player } })).json();
  assert.equal(cancellationDetails.campaign.host_reliability.verifiedRefunds, 0, 'mediator-handled item refunds do not affect host reliability');
  assert.equal(cancellationDetails.campaign.host_reliability.verifiedPrizes, 1);
  assert.equal(cancellationDetails.campaign.host_reliability.score, null);
  assert.equal(cancellationDetails.hostRefundHistory.length, 0, 'mediator refunds are not reported as host refunds');
  
  assert.equal(cancellationDetails.refunds.length, 1);
  assert.equal(cancellationDetails.refunds[0].refund_token, undefined);
  assert.ok(cancellationDetails.campaign.cancelled_at);
  assert.ok(cancellationDetails.activity.some(event => event.event_type === 'campaign_cancelled'));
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
  const feedbackPath = '/api/draws/' + id + '/feedback';
  const disputePath = '/api/draws/' + id + '/dispute';
  assert.equal((await post(feedbackPath, { rating: 4, note: 'Good communication.' })).status, 401);
  assert.equal((await post(feedbackPath, { rating: 6 }, player)).status, 400);
  assert.equal((await post(feedbackPath, { rating: 4, note: 'Good communication.' }, host)).status, 403);
  assert.equal((await post(feedbackPath, { rating: 4, note: 'Good communication.' }, await login(keyFor(3)))).status, 403);
  assert.equal((await post(feedbackPath, { rating: 4, note: 'Good communication.' }, player)).status, 200);
  assert.equal((await post(feedbackPath, { rating: 2 }, player)).status, 200);
  assert.equal((await post(disputePath, { category: 'fairness_concern', details: 'The draw rules were not followed.' }, player)).status, 200);
  assert.equal((await post(disputePath, { category: 'fairness_concern', details: 'A second dispute.' }, player)).status, 200);
  const { rows: feedbackRows } = await postgres.query('SELECT rating, private_note FROM torn_lucky_draw.host_feedback WHERE campaign_id = $1', [id]);
  assert.deepEqual(feedbackRows.map(row => [row.rating, row.private_note]), [[4, 'Good communication.']]);
  const { rows: disputeRows } = await postgres.query('SELECT id, category, details, status FROM torn_lucky_draw.host_disputes WHERE campaign_id = $1', [id]);
  assert.deepEqual(disputeRows.map(row => [row.category, row.details, row.status]), [['fairness_concern', 'The draw rules were not followed.', 'open']]);
  const adminDisputesPath = '/api/admin/host-disputes';
  assert.equal((await fetch(base + adminDisputesPath, { headers: { cookie: player } })).status, 403);
  assert.equal((await post(adminDisputesPath + '/' + disputeRows[0].id + '/review', { status: 'substantiated' }, player)).status, 403);
  const admin = await login(keyFor(9));
  const adminQueue = await (await fetch(base + adminDisputesPath, { headers: { cookie: admin } })).json();
  assert.equal(adminQueue.disputes.length, 1);
  assert.equal(adminQueue.evidenceUploadsEnabled, true);
  assert.equal(adminQueue.disputes[0].reporter_id, 2);
  const profileAfterRating = await (await fetch(base + '/api/hosts/1')).json();
  assert.equal(profileAfterRating.stats.averageRating, 4);
  assert.equal(profileAfterRating.stats.ratingCount, 1);
  assert.equal(profileAfterRating.stats.confirmedDisputes, 0);
  assert.equal(JSON.stringify(profileAfterRating).includes('Good communication.'), false);
  assert.equal(JSON.stringify(profileAfterRating).includes('The draw rules were not followed.'), false);
  const participantCampaignDetails = await (await fetch(base + '/api/draws/' + id, { headers: { cookie: player } })).json();
  assert.equal(participantCampaignDetails.canReviewHost, true);
  assert.equal(participantCampaignDetails.hostFeedbackSubmitted, true);
  assert.equal(participantCampaignDetails.hostDisputeSubmitted, true);
  const reviewResponse = await post(adminDisputesPath + '/' + disputeRows[0].id + '/review', {
    status: 'substantiated', adminNote: 'Compared the campaign evidence.'
  }, admin);
  assert.equal(reviewResponse.status, 200);
  const reviewResult = await reviewResponse.json();
  assert.equal(reviewResult.dispute.status, 'substantiated');
  assert.equal(Number(reviewResult.dispute.reviewed_by), 9);
  const { rows: auditedDispute } = await postgres.query('SELECT status, admin_note, reviewed_by, reviewed_at FROM torn_lucky_draw.host_disputes WHERE id = $1', [disputeRows[0].id]);
  assert.deepEqual([auditedDispute[0].status, auditedDispute[0].admin_note, Number(auditedDispute[0].reviewed_by)], ['substantiated', 'Compared the campaign evidence.', 9]);
  assert.ok(auditedDispute[0].reviewed_at);
  const activityPath = adminDisputesPath + '/' + disputeRows[0].id + '/activity';
  assert.equal((await fetch(base + activityPath, { headers: { cookie: player } })).status, 403);
  assert.equal((await post(activityPath, { note: 'Should not be allowed.' }, player)).status, 403);
  assert.equal((await post(activityPath, { evidenceLabel: 'Proof', evidenceUrl: 'http://example.com' }, admin)).status, 400);
  const activityWrite = await post(activityPath, {
    note: 'Checked the transaction log and campaign terms.',
    evidenceLabel: 'Transaction screenshot',
    evidenceUrl: 'https://evidence.example/proof/123',
  }, admin);
  assert.equal(activityWrite.status, 201);
  const activityData = await (await fetch(base + activityPath, { headers: { cookie: admin } })).json();
  assert.deepEqual(activityData.activity.map(event => event.event_type), ['status_changed', 'investigation_note', 'evidence_added']);
  assert.equal(activityData.activity[0].previous_status, 'open');
  assert.equal(activityData.activity[0].new_status, 'substantiated');
  assert.equal(activityData.activity[1].note, 'Checked the transaction log and campaign terms.');
  assert.equal(activityData.activity[2].evidence_url, 'https://evidence.example/proof/123');
  assert.ok(activityData.activity.every(event => Number(event.actor_id) === 9));
  const filePath = adminDisputesPath + '/' + disputeRows[0].id + '/files';
  const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2, 3]);
  assert.equal((await fetch(base + filePath, {
    method: 'POST', headers: { cookie: player, origin, 'content-type': 'image/png', 'x-evidence-label': 'Private receipt' }, body: pngBytes,
  })).status, 403);
  assert.equal((await fetch(base + filePath, {
    method: 'POST', headers: { cookie: admin, origin, 'content-type': 'image/gif', 'x-evidence-label': 'Bad type' }, body: pngBytes,
  })).status, 415);
  assert.equal((await fetch(base + filePath, {
    method: 'POST', headers: { cookie: admin, origin, 'content-type': 'image/png', 'x-evidence-label': 'Fake PNG' }, body: Buffer.from('not an image'),
  })).status, 400);
  const uploaded = await fetch(base + filePath, {
    method: 'POST', headers: { cookie: admin, origin, 'content-type': 'image/png', 'x-evidence-label': 'Private receipt' }, body: pngBytes,
  });
  assert.equal(uploaded.status, 201);
  const uploadResult = await uploaded.json();
  assert.equal(uploadResult.activity.evidence_label, 'Private receipt');
  assert.equal(uploadResult.activity.evidence_mime_type, 'image/png');
  assert.equal(Number(uploadResult.activity.evidence_size_bytes), pngBytes.length);
  const downloadPath = filePath + '/' + uploadResult.activity.id + '/download';
  assert.equal((await fetch(base + downloadPath, { headers: { cookie: player } })).status, 403);
  const downloaded = await fetch(base + downloadPath, { headers: { cookie: admin } });
  assert.equal(downloaded.status, 200);
  assert.equal(downloaded.headers.get('content-type'), 'image/png');
  assert.equal(downloaded.headers.get('content-disposition'), 'attachment; filename="evidence-' + uploadResult.activity.id + '.png"');
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), pngBytes);
  const timelineAfterUpload = await (await fetch(base + activityPath, { headers: { cookie: admin } })).json();
  const uploadedEvent = timelineAfterUpload.activity.find(event => String(event.id) === String(uploadResult.activity.id));
  assert.equal(uploadedEvent.has_file, true);
  assert.equal(Number(uploadedEvent.evidence_size_bytes), pngBytes.length);
  const profileAfterReview = await (await fetch(base + '/api/hosts/1')).json();
  assert.equal(profileAfterReview.stats.confirmedDisputes, 1);
});


test('pool allocation assigns one fifth of the undistributed cash remainder to Unnyan', () => {
  assert.deepEqual(calculatePoolAllocation({ totalEntryValue: 1000000, winnerDistributedValue: 750000 }), {
    totalEntryValue: 1000000, winnerDistributedValue: 750000, remainingValue: 250000,
    mediatorShareValue: 50000, hostShareValue: 200000,
  });
  assert.deepEqual(calculatePoolAllocation({ totalEntryValue: 1000000, winnerDistributedValue: 800000 }), {
    totalEntryValue: 1000000, winnerDistributedValue: 800000, remainingValue: 200000,
    mediatorShareValue: 40000, hostShareValue: 160000,
  });
  assert.deepEqual(calculatePoolAllocation({ totalEntryValue: 101, winnerDistributedValue: 80 }), {
    totalEntryValue: 101, winnerDistributedValue: 80, remainingValue: 21,
    mediatorShareValue: 4, hostShareValue: 17,
  });
  assert.throws(() => calculatePoolAllocation({ totalEntryValue: 10, winnerDistributedValue: 11 }), RangeError);
});
