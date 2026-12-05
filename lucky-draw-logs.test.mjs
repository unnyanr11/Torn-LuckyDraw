import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  campaignReceivedLogs,
  refundReceivedLogs,
  prizeReceivedLogs,
  nextReceivedLogParameters,
  receivedLogTypeIds,
} from './lucky-draw-logs.mjs';

const token = 'TH-0123456789ABCDEF0123';

test('only token-tagged official receive events are parsed', () => {
  const payload = { log: [
    { id: 'cash-1', timestamp: 100, details: { title: 'Money receive' },
      data: { sender: 42, money: 5000, message: 'Thanks ' + token } },
    { id: 'item-1', timestamp: 101, details: { title: 'Item receive' },
      data: { sender: 43, items: [{ id: 206, qty: 2 }], message: 'entry ' + token + ' please' } },
    { id: 'ignored', timestamp: 102, details: { title: 'Money send' },
      data: { sender: 44, money: 100, message: token } },
    { id: 'not-token', timestamp: 103, details: { title: 'Money receive' },
      data: { sender: 45, money: 100, message: 'X' + token + 'Y' } },
  ] };
  const events = campaignReceivedLogs(payload, token);
  assert.equal(events.length, 2);
  assert.deepEqual(events[0].assets, [{ quantity: 5000 }]);
  assert.deepEqual(events[1].assets, [{ item_id: 206, quantity: 2 }]);
});

test('malformed matching receive events fail the entire page', () => {
  assert.throws(() => campaignReceivedLogs({ log: [{
    id: 'bad', timestamp: 1, details: { title: 'Money receive' },
    data: { sender: 7, money: -1, message: token },
  }] }, token), /unsupported amount/);
  assert.throws(() => campaignReceivedLogs({ log: [] }, 'invalid'), /Invalid campaign token/);
});

test('pagination refuses unsafe, repeated and incomplete cursors', () => {
  const current = { from: '10', limit: '100' };
  assert.deepEqual(nextReceivedLogParameters({
    log: Array(100).fill({}),
    _metadata: { links: { next: 'https://api.torn.com/v2/user/log?nanostamp=123' }, nanostamp: '123' },
  }, current), { from: '10', limit: '100', nanostamp: '123' });
  assert.throws(() => nextReceivedLogParameters({
    log: [], _metadata: { links: { next: 'https://evil.example/v2/user/log?from=1' } },
  }, current), /Unsafe/);
  assert.throws(() => nextReceivedLogParameters({
    log: Array(100).fill({}), _metadata: { links: { next: null } },
  }, current), /missing its nanosecond cursor/);
  assert.equal(nextReceivedLogParameters({
    log: [], _metadata: { links: { next: null } },
  }, current), null);
});

test('receive-log catalogue requires both official event types', () => {
  assert.equal(receivedLogTypeIds({ logtypes: [
    { id: 1, title: 'Money receive' }, { id: 2, title: 'Item receive' },
  ] }), '1,2');
  assert.throws(() => receivedLogTypeIds({ logtypes: [] }), /catalogue/);
});

test('refund parser accepts only exact refund-token incoming transfer logs', () => {
  const refundToken = 'RF-ABCDEF0123456789ABCD';
  const events = refundReceivedLogs({ log: [
    { id: 'refund-1', timestamp: 200, details: { title: 'Item receive' },
      data: { sender: 1, items: [{ id: 206, qty: 10 }], message: 'Refund ' + refundToken } },
    { id: 'wrong-sender', timestamp: 201, details: { title: 'Item receive' },
      data: { sender: 2, items: [{ id: 206, qty: 10 }], message: refundToken } },
    { id: 'wrong-kind', timestamp: 202, details: { title: 'Money send' },
      data: { sender: 1, money: 100, message: refundToken } },
    { id: 'wrong-token', timestamp: 203, details: { title: 'Money receive' },
      data: { sender: 1, money: 100, message: 'X' + refundToken + 'Y' } },
  ] }, refundToken);
  assert.equal(events.length, 2);
  assert.equal(events[0].sender, 1);
  assert.equal(events[1].sender, 2);
  assert.deepEqual(events[0].assets, [{ item_id: 206, quantity: 10 }]);
  assert.throws(() => refundReceivedLogs({ log: [] }, 'invalid'), /Invalid refund token/);
});


test('prize parser accepts only exact prize-token incoming transfer logs', () => {
  const prizeToken = 'PR-ABCDEF0123456789ABCD';
  const events = prizeReceivedLogs({ log: [
    { id: 'prize-1', timestamp: 300, details: { title: 'Item receive' },
      data: { sender: 1, items: [{ id: 206, qty: 4 }], message: 'Prize ' + prizeToken } },
    { id: 'wrong-sender', timestamp: 301, details: { title: 'Item receive' },
      data: { sender: 2, items: [{ id: 206, qty: 4 }], message: prizeToken } },
    { id: 'wrong-kind', timestamp: 302, details: { title: 'Money send' },
      data: { sender: 1, money: 100, message: prizeToken } },
    { id: 'wrong-token', timestamp: 303, details: { title: 'Money receive' },
      data: { sender: 1, money: 100, message: 'X' + prizeToken + 'Y' } },
  ] }, prizeToken);
  assert.equal(events.length, 2);
  assert.equal(events[0].sender, 1);
  assert.deepEqual(events[0].assets, [{ item_id: 206, quantity: 4 }]);
  assert.throws(() => prizeReceivedLogs({ log: [] }, 'invalid'), /Invalid prize token/);
});

