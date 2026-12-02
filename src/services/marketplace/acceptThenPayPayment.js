const { MARKETPLACE_DEFAULTS } = require('../../config/marketplaceDefaults');
const { isAcceptThenPayFlow } = require('./orderStateMachine');
const MAX_CLAIMS_PER_ORDER = 3;
const CLAIM_COOLDOWN_MS = 60 * 1000;
const CUSTOMER_PAY_REMINDER_MINUTES = [5, 10];
const SHOP_CLAIM_REMINDER_MINUTES = [3, 6];

function millisOf(value) {
  if (value == null) {
    return null;
  }
  if (typeof value.toMillis === 'function') {
    return value.toMillis();
  }
  if (typeof value.toDate === 'function') {
    const date = value.toDate();
    return date instanceof Date ? date.getTime() : null;
  }
  if (value instanceof Date) {
    return value.getTime();
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  return null;
}

function payDeadlineMs(data, graceMs) {
  const endMs = millisOf(data && data.window && data.window.end);
  if (!Number.isFinite(endMs)) {
    return null;
  }
  const grace = Number.isFinite(graceMs) && graceMs >= 0
    ? graceMs
    : MARKETPLACE_DEFAULTS.PAYMENT_GRACE_MINUTES * 60 * 1000;
  return endMs + grace;
}

function isPastPayDeadline(data, nowMs, graceMs) {
  const deadline = payDeadlineMs(data, graceMs);
  if (!Number.isFinite(deadline) || !Number.isFinite(nowMs)) {
    return false;
  }
  return nowMs > deadline;
}

function isWithinPayDeadline(data, nowMs, graceMs) {
  return !isPastPayDeadline(data, nowMs, graceMs);
}

function claimCountOf(payment) {
  const paymentObj = payment && typeof payment === 'object' ? payment : {};
  const count = Number(paymentObj.claimCount);
  return Number.isFinite(count) && count >= 0 ? Math.floor(count) : 0;
}

function lastClaimAtMs(payment) {
  const paymentObj = payment && typeof payment === 'object' ? payment : {};
  const last = millisOf(paymentObj.lastClaimAt);
  if (Number.isFinite(last)) {
    return last;
  }
  return millisOf(paymentObj.claimedAt);
}

function resolveClaimOutcomeAtDeadline(data) {
  if (!isAcceptThenPayFlow(data)) {
    return null;
  }
  if (claimCountOf(data.payment) > 0) {
    return 'payment_review';
  }
  return 'payment_window_expired';
}

module.exports = {
  MAX_CLAIMS_PER_ORDER,
  CLAIM_COOLDOWN_MS,
  CUSTOMER_PAY_REMINDER_MINUTES,
  SHOP_CLAIM_REMINDER_MINUTES,
  millisOf,
  payDeadlineMs,
  isPastPayDeadline,
  isWithinPayDeadline,
  claimCountOf,
  lastClaimAtMs,
  resolveClaimOutcomeAtDeadline
};