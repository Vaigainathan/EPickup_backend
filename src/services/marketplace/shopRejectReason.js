const { httpError } = require('./httpError');

const SHOP_REJECT_REASON_CHIPS = new Set(['out_of_stock', 'shop_busy', 'closed', 'other']);

function parseShopRejectReason(payload) {
  if (!payload || typeof payload !== 'object') {
    return null;
  }
  const reason = typeof payload.reason === 'string' ? payload.reason.trim() : '';
  if (!reason) {
    return null;
  }
  if (!SHOP_REJECT_REASON_CHIPS.has(reason)) {
    throw httpError(400, 'VALIDATION', 'reason must be out_of_stock, shop_busy, closed, or other');
  }
  return reason;
}

module.exports = {
  SHOP_REJECT_REASON_CHIPS,
  parseShopRejectReason
};