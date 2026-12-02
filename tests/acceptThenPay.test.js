jest.mock('../src/services/firebase', () => ({
  getFirestore: jest.fn()
}));

jest.mock('../src/services/shopOrderService', () => ({
  notifyCustomer: jest.fn(async () => undefined)
}));

const { successBody } = require('../src/services/marketplace/createCustomerOrder');
const marketplacePaymentTimeoutJob = require('../src/services/marketplacePaymentTimeoutJob');
const { parseShopRejectReason } = require('../src/services/marketplace/shopRejectReason');

describe('accept-then-pay presenters and policy', () => {
  test('create successBody omits paymentDetails for awaiting_acceptance', () => {
    const body = successBody('order-1', {
      orderStatus: 'awaiting_acceptance',
      flow: 'accept_then_pay',
      items: []
    }, { omitPaymentDetails: true });
    expect(body.data.paymentDetails).toBeNull();
    expect(body.data.order.orderStatus).toBe('awaiting_acceptance');
    expect(body.data.order.flow).toBe('accept_then_pay');
  });

  test('reject reason chip validation', () => {
    expect(parseShopRejectReason({ reason: 'shop_busy' })).toBe('shop_busy');
    expect(parseShopRejectReason({})).toBeNull();
    expect(() => parseShopRejectReason({ reason: 'invalid' })).toThrow();
  });
});

describe('acceptShopOrder acceptance window', () => {
  test('throws ACCEPT_WINDOW_PASSED when now is past acceptance.deadline', async () => {
    const { getFirestore } = require('../src/services/firebase');
    const orderData = {
      shopId: 'shop-1',
      orderStatus: 'awaiting_acceptance',
      acceptance: { deadline: { toMillis: () => 1000 }, result: null },
      items: []
    };
    const orderRef = { id: 'order-1' };
    getFirestore.mockReturnValue({
      collection(name) {
        return {
          doc(id) {
            if (name === 'marketplaceOrders' && id === 'order-1') {
              return orderRef;
            }
            return { id };
          }
        };
      },
      runTransaction(fn) {
        return fn({
          get: async (ref) => {
            if (ref === orderRef) {
              return { exists: true, data: () => orderData };
            }
            return { exists: false, data: () => ({}) };
          },
          update: jest.fn()
        });
      }
    });
    const { acceptShopOrder } = require('../src/services/marketplace/acceptShopOrder');
    await expect(acceptShopOrder({ shopId: 'shop-1', orderId: 'order-1', nowMs: 2000 }))
      .rejects.toMatchObject({
        status: 409,
        code: 'ACCEPT_WINDOW_PASSED'
      });
  });
});

describe('accept-then-pay timeout lanes', () => {
  const settings = { nudgeMs: 180000, reminderMinutes: [5, 10], graceMs: 300000 };

  test('acceptance past deadline → acceptance_no_response', () => {
    const action = marketplacePaymentTimeoutJob.decideForLane('acceptance', {
      orderStatus: 'awaiting_acceptance',
      flow: 'accept_then_pay',
      acceptance: { deadline: { toMillis: () => 1000 }, result: null }
    }, 2000, settings);
    expect(action).toEqual({ kind: 'acceptance_no_response' });
  });

  test('accept_then_pay past pay deadline without claims → payment_window_expired', () => {
    const action = marketplacePaymentTimeoutJob.decideForLane('awaiting', {
      orderStatus: 'awaiting_payment',
      flow: 'accept_then_pay',
      payment: { status: 'pending', claimCount: 0 },
      window: { start: { toMillis: () => 0 }, end: { toMillis: () => 1000 } }
    }, 500000, settings);
    expect(action).toEqual({ kind: 'payment_window_expired' });
  });

  test('legacy flow at window end without UTR stays timeout_unconfirmed', () => {
    const action = marketplacePaymentTimeoutJob.decideForLane('awaiting', {
      orderStatus: 'awaiting_payment',
      payment: { status: 'pending' },
      window: { start: { toMillis: () => 0 }, end: { toMillis: () => 1000 } }
    }, 2000, settings);
    expect(action).toEqual({ kind: 'timeout_unconfirmed' });
  });

  test('accept_then_pay past window end but before grace keeps awaiting until grace ends', () => {
    const action = marketplacePaymentTimeoutJob.decideForLane('awaiting', {
      orderStatus: 'awaiting_payment',
      flow: 'accept_then_pay',
      payment: { status: 'pending', claimCount: 0 },
      window: { start: { toMillis: () => 0 }, end: { toMillis: () => 1000 } }
    }, 1500, { nudgeMs: 180000, reminderMinutes: [5, 10], graceMs: 300000 });
    expect(action).toBeNull();
  });
});