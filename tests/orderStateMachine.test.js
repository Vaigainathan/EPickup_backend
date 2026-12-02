jest.mock('../src/services/firebase', () => ({
  getFirestore: jest.fn()
}));

const { getFirestore } = require('../src/services/firebase');
const {
  assertTransition,
  InvalidStateError,
  getMarketplaceEnforcement,
  effectiveAcceptThenPay,
  _resetEnforcementCache
} = require('../src/services/marketplace/orderStateMachine');

const ALLOWED = [
  ['awaiting_acceptance', 'awaiting_payment'],
  ['awaiting_acceptance', 'cancelled'],
  ['awaiting_payment', 'preparing'],
  ['awaiting_payment', 'cancelled'],
  ['awaiting_payment', 'payment_review'],
  ['awaiting_payment', 'payment_unconfirmed'],
  ['awaiting_payment', 'awaiting_payment'],
  ['payment_unconfirmed', 'preparing'],
  ['payment_unconfirmed', 'payment_review'],
  ['payment_unconfirmed', 'cancelled'],
  ['payment_review', 'preparing'],
  ['payment_review', 'cancelled'],
  ['preparing', 'ready'],
  ['preparing', 'cancelled'],
  ['ready', 'cancelled'],
  ['handed_over', 'completed'],
  ['handed_over', 'delivery_failed']
];

function settingsDoc(data, exists = true) {
  return {
    exists,
    data: () => data
  };
}

describe('assertTransition', () => {
  test.each(ALLOWED)('%s → %s is allowed', (from, to) => {
    expect(() => assertTransition(from, to)).not.toThrow();
  });

  test('handed_over → cancelled is 409 INVALID_STATE', () => {
    expect.assertions(3);
    try {
      assertTransition('handed_over', 'cancelled');
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidStateError);
      expect(error.status).toBe(409);
      expect(error.code).toBe('INVALID_STATE');
    }
  });

  test('completed → cancelled is rejected', () => {
    expect(() => assertTransition('completed', 'cancelled')).toThrow(InvalidStateError);
  });

  test('preparing → preparing is rejected', () => {
    expect(() => assertTransition('preparing', 'preparing')).toThrow(InvalidStateError);
  });

  test('ready → handed_over without actor is rejected', () => {
    expect(() => assertTransition('ready', 'handed_over')).toThrow(InvalidStateError);
  });

  test('ready → handed_over rejects shop actor', () => {
    expect(() => assertTransition('ready', 'handed_over', { actor: { type: 'shop', id: 's1' } }))
      .toThrow(InvalidStateError);
  });

  test('ready → handed_over allows driver and system actors', () => {
    expect(() => assertTransition('ready', 'handed_over', { actor: { type: 'driver', id: 'd1' } }))
      .not.toThrow();
    expect(() => assertTransition('ready', 'handed_over', { actor: { type: 'system', id: 'sync' } }))
      .not.toThrow();
  });
});

describe('getMarketplaceEnforcement', () => {
  beforeEach(() => {
    _resetEnforcementCache();
    getFirestore.mockReset();
  });

  test('missing document defaults both flags to false and caches the read', async () => {
    const get = jest.fn().mockResolvedValue(settingsDoc(null, false));
    getFirestore.mockReturnValue({
      collection: () => ({ doc: () => ({ get }) })
    });

    await expect(getMarketplaceEnforcement()).resolves.toEqual({
      newStatuses: false,
      utrBlocksReject: false,
      acceptThenPay: false
    });
    await getMarketplaceEnforcement();
    expect(get).toHaveBeenCalledTimes(1);
  });

  test('only boolean true enables a flag', async () => {
    const get = jest.fn().mockResolvedValue(settingsDoc({
      MARKETPLACE_ENFORCEMENT: { newStatuses: true, utrBlocksReject: 'true' }
    }));
    getFirestore.mockReturnValue({
      collection: () => ({ doc: () => ({ get }) })
    });

    await expect(getMarketplaceEnforcement()).resolves.toEqual({
      newStatuses: true,
      utrBlocksReject: false,
      acceptThenPay: false
    });
  });

  test('a thrown read is not cached', async () => {
    const get = jest.fn()
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValueOnce(settingsDoc({
        MARKETPLACE_ENFORCEMENT: { newStatuses: true, utrBlocksReject: true }
      }));
    getFirestore.mockReturnValue({
      collection: () => ({ doc: () => ({ get }) })
    });

    await expect(getMarketplaceEnforcement()).resolves.toEqual({
      newStatuses: false,
      utrBlocksReject: false,
      acceptThenPay: false
    });
    await expect(getMarketplaceEnforcement()).resolves.toEqual({
      newStatuses: true,
      utrBlocksReject: true,
      acceptThenPay: false
    });
    expect(get).toHaveBeenCalledTimes(2);
  });
});

describe('effectiveAcceptThenPay', () => {
  test('requires newStatuses when acceptThenPay is true', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    expect(effectiveAcceptThenPay({ acceptThenPay: true, newStatuses: false })).toBe(false);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
    expect(effectiveAcceptThenPay({ acceptThenPay: true, newStatuses: true })).toBe(true);
    expect(effectiveAcceptThenPay({ acceptThenPay: false, newStatuses: true })).toBe(false);
  });
});
