jest.mock('../src/services/firebase', () => ({
  getFirestore: jest.fn()
}));

const mockSendTemplate = jest.fn(async () => ({ success: true }));

jest.mock('../src/services/notificationService', () => ({
  sendTemplateNotification: (...args) => mockSendTemplate(...args)
}));

const { wrapStrictTransaction } = require('./helpers/strictFirestoreTransaction');

const mockDocs = new Map();
let mockEventSeq = 0;

function mockClone(value) {
  if (value == null || typeof value !== 'object') {
    return value;
  }
  if (typeof value.toMillis === 'function' || value instanceof Date) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(mockClone);
  }
  const copy = {};
  Object.keys(value).forEach((key) => {
    copy[key] = mockClone(value[key]);
  });
  return copy;
}

function mockApplyPatch(target, patch) {
  Object.keys(patch).forEach((key) => {
    if (!key.includes('.')) {
      target[key] = patch[key];
      return;
    }
    const parts = key.split('.');
    let cursor = target;
    for (let index = 0; index < parts.length - 1; index += 1) {
      if (!cursor[parts[index]] || typeof cursor[parts[index]] !== 'object') {
        cursor[parts[index]] = {};
      }
      cursor = cursor[parts[index]];
    }
    cursor[parts[parts.length - 1]] = patch[key];
  });
  return target;
}

function mockRef(path) {
  const id = path.split('/').pop();
  const ref = {
    id,
    path,
    async get() {
      const data = mockDocs.get(path);
      return {
        exists: data !== undefined,
        id,
        data: () => (data === undefined ? undefined : mockClone(data))
      };
    },
    collection(name) {
      const prefix = `${path}/${name}/`;
      return {
        doc(subId) {
          const child = subId || `auto-${mockEventSeq += 1}`;
          return mockRef(`${path}/${name}/${child}`);
        }
      };
    }
  };
  return ref;
}

function mockDb() {
  return {
    collection(name) {
      return {
        doc(id) {
          return mockRef(`${name}/${id}`);
        }
      };
    },
    async runTransaction(fn) {
      const tx = wrapStrictTransaction({
        async get(ref) {
          return ref.get();
        },
        set(ref, data) {
          mockDocs.set(ref.path, mockClone(data));
        },
        update(ref, patch) {
          const current = mockClone(mockDocs.get(ref.path) || {});
          mockDocs.set(ref.path, mockApplyPatch(current, patch));
        },
        delete(ref) {
          mockDocs.delete(ref.path);
        }
      });
      return fn(tx);
    }
  };
}

const { getFirestore } = require('../src/services/firebase');
const { submitPaymentClaim } = require('../src/services/marketplace/customerOrderActions');

const KEY = '11111111-1111-4111-8111-111111111111';
const MINUTE = 60 * 1000;

function stamp(ms) {
  return { toMillis: () => ms, toDate: () => new Date(ms) };
}

function seedOrder(overrides = {}) {
  const now = overrides.nowMs ?? Date.now();
  mockDocs.set('marketplaceOrders/order-1', {
    customerId: 'cust-1',
    shopId: 'shop-1',
    displayId: 62191,
    orderStatus: 'awaiting_payment',
    flow: 'accept_then_pay',
    expectedAmount: 1540,
    customerSnapshot: { name: 'Test' },
    window: {
      start: stamp(now - (20 * MINUTE)),
      end: stamp(now + (10 * MINUTE))
    },
    payment: { status: 'pending', amount: 1540, claimCount: 0 },
    ...overrides
  });
  mockDocs.set('appSettings/marketplace', { PAYMENT_GRACE_MINUTES: 5 });
}

beforeEach(() => {
  mockDocs.clear();
  mockEventSeq = 0;
  getFirestore.mockReturnValue(mockDb());
  mockSendTemplate.mockClear();
});

describe('submitPaymentClaim', () => {
  test('first claim increments claimCount and notifies shop', async () => {
    const now = 1_700_000_000_000;
    seedOrder({ nowMs: now });
    const result = await submitPaymentClaim({
      customerId: 'cust-1',
      orderId: 'order-1',
      idempotencyKey: KEY,
      nowMs: now
    });
    expect(result.status).toBe(200);
    const stored = mockDocs.get('marketplaceOrders/order-1');
    expect(stored.payment.status).toBe('customer_claimed');
    expect(stored.payment.claimCount).toBe(1);
    expect(mockSendTemplate).toHaveBeenCalledWith(
      'shop-1',
      'MARKETPLACE',
      'PAYMENT_CLAIMED',
      expect.any(Object)
    );
  });

  test('idempotent replay when already customer_claimed', async () => {
    const now = 1_700_000_000_000;
    seedOrder({
      nowMs: now,
      payment: {
        status: 'customer_claimed',
        amount: 1540,
        claimCount: 1,
        claimedAt: stamp(now),
        lastClaimAt: stamp(now)
      }
    });
    await submitPaymentClaim({
      customerId: 'cust-1',
      orderId: 'order-1',
      idempotencyKey: KEY,
      nowMs: now + 5000
    });
    expect(mockSendTemplate).not.toHaveBeenCalled();
    expect(mockDocs.get('marketplaceOrders/order-1').payment.claimCount).toBe(1);
  });

  test('CLAIM_LIMIT after three claims', async () => {
    const now = 1_700_000_000_000;
    seedOrder({
      nowMs: now,
      payment: {
        status: 'pending',
        amount: 1540,
        claimCount: 3,
        lastClaimAt: stamp(now - 120_000)
      }
    });
    await expect(submitPaymentClaim({
      customerId: 'cust-1',
      orderId: 'order-1',
      idempotencyKey: KEY,
      nowMs: now
    })).rejects.toMatchObject({ code: 'CLAIM_LIMIT' });
  });

  test('CLAIM_COOLDOWN within 60s of last claim', async () => {
    const now = 1_700_000_000_000;
    seedOrder({
      nowMs: now,
      payment: {
        status: 'pending',
        amount: 1540,
        claimCount: 1,
        lastClaimAt: stamp(now - 30_000)
      }
    });
    await expect(submitPaymentClaim({
      customerId: 'cust-1',
      orderId: 'order-1',
      idempotencyKey: KEY,
      nowMs: now
    })).rejects.toMatchObject({ code: 'CLAIM_COOLDOWN' });
  });

  test('rejects legacy flow orders', async () => {
    const now = Date.now();
    seedOrder({ flow: undefined, nowMs: now });
    await expect(submitPaymentClaim({
      customerId: 'cust-1',
      orderId: 'order-1',
      idempotencyKey: KEY,
      nowMs: now
    })).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });
});