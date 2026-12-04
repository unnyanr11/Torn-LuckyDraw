import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { once } from 'node:events';
import { test } from 'node:test';
import { createApp, verifyTornIdentity } from './server.mjs';
import { drawInvitation, drawInvitationLink } from './public/draw-invitation.mjs';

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
  const database = {
    async query(sql, values) {
      const result = await postgres.query(sql, values);
      return { ...result, rowCount: result.affectedRows };
    },
    transaction: postgres.transaction.bind(postgres),
  };
  const server = createApp({
    database, origin,
    verify: async key => ({ id: Number(key), name: 'Player ' + key }),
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

  const register = key => post('/api/register', { key, name: 'Player ' + key, tornId: key });
  assert.equal((await post('/api/login', { key: '1' })).status, 403);
  assert.equal((await post('/api/register', { key: '1', name: 'Player 9', tornId: '1' })).status, 400);
  assert.equal((await post('/api/register', { key: '1', name: 'Player 1', tornId: '9' })).status, 400);
  for (const key of ['1', '2', '3']) assert.equal((await register(key)).status, 200);
  assert.equal((await register('1')).status, 409);
  const host = await login('1');
  const player = await login('2');
  const transfer = await post('/api/draws', {
    entryMode: 'transfer', title: 'Verified transfer campaign', description: 'Token-based entry',
    audience: 'all', entryItem: 'Xanax', quantityPerTicket: 2,
    prizeMode: 'pool', prizes: [{ percentage: 45 }, { percentage: 20 }, { percentage: 10 }],
    depositMode: 'fixed', minimumEntries: 20, daysAfterThreshold: 7, revealDelayHours: 48,
  }, host);
  assert.equal(transfer.status, 201);
  const transferCampaign = await transfer.json();
  assert.match(transferCampaign.entryToken, /^TH-[A-F0-9]{20}$/);
  const { rows: [storedTransfer] } = await postgres.query(
    'SELECT entry_mode, closes_at, entry_token, minimum_entries, reveal_delay_hours FROM torn_lucky_draw.campaigns WHERE id = $1',
    [transferCampaign.id],
  );
  assert.equal(storedTransfer.entry_mode, 'transfer');
  assert.equal(storedTransfer.closes_at, null);
  assert.equal(storedTransfer.entry_token, transferCampaign.entryToken);
  assert.equal(storedTransfer.minimum_entries, 20);
  assert.equal(storedTransfer.reveal_delay_hours, 48);
  const { rows: syncRows } = await postgres.query(
    'SELECT owner_player_id FROM torn_lucky_draw.sync_state WHERE campaign_id = $1',
    [transferCampaign.id],
  );
  assert.equal(syncRows[0].owner_player_id, 1);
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
  assert.equal((await post(entry, {}, await login('2'))).status, 200);
  await new Promise(resolve => setTimeout(resolve, Math.max(0, draw.closesAt - Date.now()) + 50));
  assert.equal((await post(entry, {}, await login('3'))).status, 409);
  const results = async () => (await fetch(base + '/api/draws').then(r => r.json())).campaigns.find(draw => draw.id === id);
  const winner = await results();
  assert.equal(winner.entry_count, 1);
  assert.equal(winner.winner_id, 2);
  assert.deepEqual(await results(), winner);
});
