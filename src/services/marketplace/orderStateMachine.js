const { getFirestore } = require('../firebase');

const ACCEPT_THEN_PAY_FLOW = 'accept_then_pay';

const ORDER_STATUSES = [
  'awaiting_acceptance',
  'awaiting_payment',
  'payment_unconfirmed',
  'payment_review',
  'preparing',
  'ready',
  'handed_over',
  'completed',
  'cancelled',
  'delivery_failed'
];

const PAYMENT_STATUSES = [
  'pending',
  'customer_claimed',
  'short',
  'confirmed',
  'expired',
  'under_review',
  'not_verified',
  'cancelled',
  'refund_pending',
  'refunded'
];

const ALLOWED_TRANSITIONS = {
  awaiting_acceptance: ['awaiting_payment', 'cancelled'],
  awaiting_payment: ['preparing', 'cancelled', 'payment_review', 'payment_unconfirmed', 'awaiting_payment'],
  payment_unconfirmed: ['preparing', 'payment_review', 'cancelled'],
  payment_review: ['preparing', 'cancelled'],
  preparing: ['ready', 'cancelled'],
  ready: ['handed_over', 'cancelled'],
  handed_over: ['completed', 'delivery_failed']
};

const TERMINAL_ORDER_STATUSES = ORDER_STATUSES.filter(
  (status) => !Object.prototype.hasOwnProperty.call(ALLOWED_TRANSITIONS, status)
);
const ONGOING_ORDER_STATUSES = ORDER_STATUSES.filter(
  (status) => Object.prototype.hasOwnProperty.call(ALLOWED_TRANSITIONS, status)
);

const ENFORCEMENT_TTL_MS = 60 * 1000;
const DEFAULT_ENFORCEMENT = { newStatuses: false, utrBlocksReject: false, acceptThenPay: false };

const UNPAID_LOCK_STATUSES = new Set(['awaiting_payment', 'awaiting_acceptance']);

let enforcementCache = null;
let enforcementCachedAt = 0;

class InvalidStateError extends Error {
  constructor(from, to) {
    super(`Invalid order transition from ${from} to ${to}`);
    this.name = 'InvalidStateError';
    this.status = 409;
    this.code = 'INVALID_STATE';
  }
}

function assertTransition(from, to, options = {}) {
  const allowed = ALLOWED_TRANSITIONS[from];
  if (!allowed || !allowed.includes(to)) {
    throw new InvalidStateError(from, to);
  }
  if (from === 'ready' && to === 'handed_over') {
    const actorType = options.actor && options.actor.type;
    if (actorType !== 'driver' && actorType !== 'system') {
      throw new InvalidStateError(from, to);
    }
  }
}

function coerceFlag(value) {
  return value === true;
}

function parseEnforcement(data) {
  const raw = data && data.MARKETPLACE_ENFORCEMENT;
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_ENFORCEMENT };
  }
  return {
    newStatuses: coerceFlag(raw.newStatuses),
    utrBlocksReject: coerceFlag(raw.utrBlocksReject),
    acceptThenPay: coerceFlag(raw.acceptThenPay)
  };
}

function effectiveAcceptThenPay(enforcement) {
  const flags = enforcement && typeof enforcement === 'object' ? enforcement : DEFAULT_ENFORCEMENT;
  if (flags.acceptThenPay !== true) {
    return false;
  }
  if (flags.newStatuses !== true) {
    console.warn(
      '⚠️ [MARKETPLACE] acceptThenPay is true but newStatuses is false — accept-then-pay is disabled'
    );
    return false;
  }
  return true;
}

function isAcceptThenPayFlow(data) {
  const source = data && typeof data === 'object' ? data : {};
  return source.flow === ACCEPT_THEN_PAY_FLOW;
}

function countsTowardUnpaidLock(orderStatus) {
  return UNPAID_LOCK_STATUSES.has(orderStatus);
}

function _resetEnforcementCache() {
  enforcementCache = null;
  enforcementCachedAt = 0;
}

async function getMarketplaceEnforcement() {
  const now = Date.now();
  if (enforcementCache && (now - enforcementCachedAt) < ENFORCEMENT_TTL_MS) {
    return enforcementCache;
  }

  try {
    const snap = await getFirestore().collection('appSettings').doc('marketplace').get();
    const parsed = snap.exists ? parseEnforcement(snap.data()) : { ...DEFAULT_ENFORCEMENT };
    enforcementCache = parsed;
    enforcementCachedAt = now;
    return parsed;
  } catch {
    return { ...DEFAULT_ENFORCEMENT };
  }
}

module.exports = {
  ORDER_STATUSES,
  ONGOING_ORDER_STATUSES,
  TERMINAL_ORDER_STATUSES,
  PAYMENT_STATUSES,
  ALLOWED_TRANSITIONS,
  InvalidStateError,
  assertTransition,
  getMarketplaceEnforcement,
  _resetEnforcementCache,
  ACCEPT_THEN_PAY_FLOW,
  effectiveAcceptThenPay,
  isAcceptThenPayFlow,
  countsTowardUnpaidLock,
  parseEnforcement
};
