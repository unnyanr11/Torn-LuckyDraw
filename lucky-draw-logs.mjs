/**
 * Strict parser for Torn's official received-transfer logs.
 * Only cash/item receive events carrying this campaign's token are returned.
 */
export function campaignReceivedLogs(payload, token) {
  if (!/^(?:TH|MP)-[A-F0-9]{20}$/.test(token)) throw new Error('Invalid campaign token or mediator token.');
  const log = payload?.log;
  if (!Array.isArray(log) || log.length > 100) throw new Error('Torn did not return a supported log page.');
  const matches = new RegExp(`(^|[^A-Z0-9])${token}([^A-Z0-9]|$)`, 'i');
  const result = [];
  const whole = value => Number.isSafeInteger(value) && value > 0;

  for (const row of log) {
    const title = row?.details?.title;
    const data = row?.data;
    if (!['Money receive', 'Item receive'].includes(title) ||
        typeof data?.message !== 'string' || !matches.test(data.message)) continue;
    if (typeof row.id !== 'string' || row.id.length < 1 || row.id.length > 200 ||
        !whole(row.timestamp) || !whole(data.sender) || data.message.length > 4000) {
      throw new Error('A matching received log has unsupported identity or message fields; no page was recorded.');
    }
    const assets = [];
    if (title === 'Money receive') {
      const amount = data.money ?? data.amount;
      if (!whole(amount) || (data.money !== undefined && data.amount !== undefined && data.money !== data.amount)) {
        throw new Error('A matching cash log has an unsupported amount; no page was recorded.');
      }
      assets.push({ quantity: amount });
    } else {
      if (!Array.isArray(data.items) || data.items.length === 0 || data.items.length > 1000) {
        throw new Error('A matching item log has an unsupported item layout; no page was recorded.');
      }
      for (const item of data.items) {
        if (!whole(item?.id) || !whole(item?.qty)) {
          throw new Error('A matching item log has an unsupported item quantity; no page was recorded.');
        }
        assets.push({ item_id: item.id, quantity: item.qty });
      }
    }
    result.push({
      id: row.id, sender: data.sender, timestamp: row.timestamp,
      kind: title === 'Money receive' ? 'cash' : 'item',
      message: data.message, assets,
    });
  }
  return result;
}

/** Advance only through Torn's own /v2/user/log pagination metadata. */
export function nextReceivedLogParameters(payload, current) {
  const metadata = payload?._metadata;
  if (!metadata?.links || !Object.prototype.hasOwnProperty.call(metadata.links, 'next')) {
    throw new Error('Log coverage metadata is missing.');
  }
  const next = metadata.links.next;
  const fullPage = Array.isArray(payload.log) && payload.log.length >= Number(current.limit ?? 100);
  if (next === null && !fullPage) return null;
  if (next !== null && typeof next !== 'string') throw new Error('Unsupported log pagination.');
  const url = next === null ? null : new URL(next, 'https://api.torn.com');
  if (url && (url.origin !== 'https://api.torn.com' || url.pathname !== '/v2/user/log')) {
    throw new Error('Unsafe log pagination URL.');
  }
  const cursor = metadata.nanostamp ?? url?.searchParams.get('nanostamp');
  if (cursor !== undefined && cursor !== null) {
    if (typeof cursor !== 'string' || !/^\d{1,30}$/.test(cursor)) throw new Error('Unsupported nanosecond paging cursor.');
    if (cursor === current.nanostamp) throw new Error('Repeated nanosecond cursor.');
    const result = { ...current, nanostamp: cursor };
    delete result.to;
    return result;
  }
  if (fullPage) throw new Error('Full log page is missing its nanosecond cursor; coverage is incomplete.');
  if (!url) return null;
  const result = { ...current };
  for (const name of ['from', 'to', 'limit']) {
    const value = url.searchParams.get(name);
    if (value === null) continue;
    if (!/^\d+(\.\d+)?$/.test(value) || value.length > 30) throw new Error('Unsupported log pagination boundary.');
    if (name === 'limit' && (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 100)) {
      throw new Error('Unsupported log page size.');
    }
    result[name] = value;
  }
  if (Object.keys(result).every(key => result[key] === current[key])) {
    throw new Error('Repeated log pagination; coverage was not marked complete.');
  }
  return result;
}

export function receivedLogTypeIds(payload) {
  if (!Array.isArray(payload?.logtypes)) throw new Error('Torn did not return the receive-log type catalogue.');
  const ids = ['Money receive', 'Item receive'].map(title =>
    payload.logtypes.find(type => type.title === title)?.id);
  if (ids.some(id => !Number.isSafeInteger(id) || id < 1)) {
    throw new Error('Torn receive-log type definitions are unavailable in the catalogue.');
  }
  return ids.join(',');
}

/** Parse a recipient's official incoming log for a unique refund token. */
export function refundReceivedLogs(payload, token) {
  if (!/^RF-[A-F0-9]{20}$/.test(token)) throw new Error('Invalid refund token.');
  const log = payload?.log;
  if (!Array.isArray(log) || log.length > 100) throw new Error('Torn did not return a supported refund log page.');
  const matches = new RegExp(`(^|[^A-Z0-9])${token}([^A-Z0-9]|$)`, 'i');
  const result = [];
  const whole = value => Number.isSafeInteger(value) && value > 0;
  for (const row of log) {
    const title = row?.details?.title;
    const data = row?.data;
    if (!['Money receive', 'Item receive'].includes(title) || typeof data?.message !== 'string' || !matches.test(data.message)) continue;
    if (typeof row.id !== 'string' || !row.id || row.id.length > 200 || !whole(row.timestamp) ||
        !whole(data.sender) || data.message.length > 4000) throw new Error('A matching refund log has unsupported identity fields.');
    const assets = [];
    if (title === 'Money receive') {
      const amount = data.money ?? data.amount;
      if (!whole(amount)) throw new Error('A matching refund cash log has an invalid amount.');
      assets.push({ quantity: amount });
    } else {
      if (!Array.isArray(data.items) || !data.items.length || data.items.length > 1000) throw new Error('A matching refund item log has an invalid item list.');
      for (const item of data.items) {
        if (!whole(item?.id) || !whole(item?.qty)) throw new Error('A matching refund item log has invalid quantities.');
        assets.push({ item_id: item.id, quantity: item.qty });
      }
    }
    result.push({ id: row.id, sender: data.sender, timestamp: row.timestamp,
      kind: title === 'Money receive' ? 'cash' : 'item', message: data.message, assets });
  }
  return result;
}

/** Parse a recipient's official incoming Torn log for a unique prize token. */
export function prizeReceivedLogs(payload, token) {
  if (!/^PR-[A-F0-9]{20}$/.test(token)) throw new Error('Invalid prize token.');
  const log = payload?.log;
  if (!Array.isArray(log) || log.length > 100) throw new Error('Torn did not return a supported prize log page.');
  const matches = new RegExp(`(^|[^A-Z0-9])${token}([^A-Z0-9]|$)`, 'i');
  const result = [];
  const whole = value => Number.isSafeInteger(value) && value > 0;
  for (const row of log) {
    const title = row?.details?.title;
    const data = row?.data;
    if (!['Money receive', 'Item receive'].includes(title) || typeof data?.message !== 'string' || !matches.test(data.message)) continue;
    if (typeof row.id !== 'string' || !row.id || row.id.length > 200 || !whole(row.timestamp) ||
        !whole(data.sender) || data.message.length > 4000) throw new Error('A matching prize log has unsupported identity fields.');
    const assets = [];
    if (title === 'Money receive') {
      const amount = data.money ?? data.amount;
      if (!whole(amount)) throw new Error('A matching prize cash log has an invalid amount.');
      assets.push({ quantity: amount });
    } else {
      if (!Array.isArray(data.items) || !data.items.length || data.items.length > 1000) throw new Error('A matching prize item log has an invalid item list.');
      for (const item of data.items) {
        if (!whole(item?.id) || !whole(item?.qty)) throw new Error('A matching prize item log has invalid quantities.');
        assets.push({ item_id: item.id, quantity: item.qty });
      }
    }
    result.push({ id: row.id, sender: data.sender, timestamp: row.timestamp,
      kind: title === 'Money receive' ? 'cash' : 'item', message: data.message, assets });
  }
  return result;
}
