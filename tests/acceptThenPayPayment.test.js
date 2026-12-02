jest.mock('../src/services/firebase', () => ({
  getFirestore: jest.fn()
}));

jest.mock('../src/services/shopOrderService', () => ({
  notifyCustomer: jest.fn(async () => undefined)
}));

const marketplacePaymentTimeoutJob = require('../src/services/marketplacePaymentTimeoutJob');
const {
  payDeadlineMs,
  resolveClaimOutcomeAtDeadline,
  MAX_CLAIMS_PER_ORDER
} = require('../src/services/marketplace/acceptThenPayPayment');

describe('accept_then_pay payment deadline and outcomes', () => {
  test('pay deadline includes grace', () => {
    const data = { window: { end: { toMillis: () => 1000 } } };
    expect(payDeadlineMs(data, 300000)).toBe(301000);
  });

  test('resolveClaimOutcomeAtDeadline uses claimCount', () => {
    expect(resolveClaimOutcomeAtDeadline({
      flow: 'accept_then_pay',
      payment: { claimCount: 1 }
    })).toBe('payment_review');
    expect(resolveClaimOutcomeAtDeadline({
      flow: 'accept_then_pay',
      payment: { claimCount: 0 }
    })).toBe('payment_window_expired');
  });
});

describe('accept_then_pay timeout lanes (slice 2)', () => {
  const settings = {
    graceMs: 300000,
    nudgeMs: 180000,
    reminderMinutes: [5, 10]
  };

  test('past pay deadline with claims -> claim_timeout review', () => {
    const action = marketplacePaymentTimeoutJob.decideForLane('awaiting', {
      orderStatus: 'awaiting_payment',
      flow: 'accept_then_pay',
      payment: { status: 'customer_claimed', claimCount: 1 },
      window: { start: { toMillis: () => 0 }, end: { toMillis: () => 1000 } }
    }, 500000, settings);
    expect(action).toEqual({ kind: 'timeout_review', reviewTrigger: 'claim_timeout' });
  });

  test('past pay deadline without claims -> payment_window_expired', () => {
    const action = marketplacePaymentTimeoutJob.decideForLane('awaiting', {
      orderStatus: 'awaiting_payment',
      flow: 'accept_then_pay',
      payment: { status: 'pending', claimCount: 0 },
      window: { start: { toMillis: () => 0 }, end: { toMillis: () => 1000 } }
    }, 500000, settings);
    expect(action).toEqual({ kind: 'payment_window_expired' });
  });

  test('customer pay reminder at accept+5', () => {
    const action = marketplacePaymentTimeoutJob.decideForLane('awaiting', {
      orderStatus: 'awaiting_payment',
      flow: 'accept_then_pay',
      payment: { status: 'pending' },
      window: { start: { toMillis: () => 0 }, end: { toMillis: () => 900000 } }
    }, 5 * 60 * 1000, settings);
    expect(action).toEqual({ kind: 'customer_pay_reminder', minute: 5, flag: 'payMin5' });
  });

  test('legacy flow still uses timeout_unconfirmed without claim at window end', () => {
    const action = marketplacePaymentTimeoutJob.decideForLane('awaiting', {
      orderStatus: 'awaiting_payment',
      payment: { status: 'pending' },
      window: { start: { toMillis: () => 0 }, end: { toMillis: () => 1000 } }
    }, 2000, settings);
    expect(action).toEqual({ kind: 'timeout_unconfirmed' });
  });
});

describe('claim limits constants', () => {
  test('max claims is 3', () => {
    expect(MAX_CLAIMS_PER_ORDER).toBe(3);
  });
});