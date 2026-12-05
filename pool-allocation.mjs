/**
 * Private cash-pool allocation. Winner amounts are the actual whole-cash
 * quantities assigned by the draw; the remaining amount is split 20/80.
 * Item pools are deliberately excluded because Torn item prices are not
 * authoritative in the campaign log.
 */
export function calculatePoolAllocation({ totalEntryValue, winnerDistributedValue }) {
  const total = Number(totalEntryValue);
  const distributed = Number(winnerDistributedValue);
  if (!Number.isSafeInteger(total) || total < 0 ||
      !Number.isSafeInteger(distributed) || distributed < 0 || distributed > total) {
    throw new RangeError('Pool allocation requires safe non-negative cash amounts and distribution cannot exceed the pool.');
  }
  const remainder = total - distributed;
  const mediatorShare = Math.floor(remainder / 5);
  const hostShare = remainder - mediatorShare;
  return Object.freeze({
    totalEntryValue: total,
    winnerDistributedValue: distributed,
    remainingValue: remainder,
    mediatorShareValue: mediatorShare,
    hostShareValue: hostShare,
  });
}
