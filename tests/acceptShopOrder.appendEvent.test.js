jest.mock('../src/services/firebase', () => ({
  getFirestore: jest.fn()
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
    collection(name) {
      const prefix = `${path}/${name}/`;
      return {
        doc(subId) {
          const child = subId || `auto-${mockEventSeq += 1}`;
          return mockRef(`${path}/${name}/${child}`);
        },
        where(field, op, value) {
          const chain = {
            _filters: [{ field, op, value }],
            where(f2, o2, v2) {
              chain._filters.push({ field: f2, op: o2, value: v2 });
              return chain;
            },
            async get() {
              const docs = [];
              mockDocs.forEach((data, docPath) => {
                if (!docPath.startsWith('marketplaceOrders/')) {
                  return;
                }
                const rest = docPath.slice('marketplaceOrders/'.length);
                if (!rest || rest.includes('/')) {
                  return;
                }
                const row = data;
                const ok = chain._filters.every((filter) => {
                  const actual = row[filter.field];
                  if (filter.op === '==') {
                    return actual === filter.value;
                  }
                  if (filter.op === 'in' && Array.isArray(filter.value)) {
                    return filter.value.includes(actual);
                  }
                  return false;
                });
                if (ok) {
                  docs.push({
                    id: rest,
                    ref: mockRef(docPath),
                    data: () => mockClone(data)
                  });
                }
              });
              return { docs, empty: docs.length === 0, size: docs.length };
            }
          };
          return chain;
        }
      };
    },
    async get() {
      const data = mockDocs.get(path);
      return {
        exists: data !== undefined,
        id,
        data: () => (data === undefined ? undefined : mockClone(data))
      };
    }
  };
  return ref;
}

function queryChain(collectionName) {
  const chain = {
    _collection: collectionName,
    _filters: [],
    where(field, op, value) {
      chain._filters.push({ field, op, value });
      return chain;
    },
    async get() {
      const prefix = `${chain._collection}/`;
      const docs = [];
      mockDocs.forEach((data, docPath) => {
        if (!docPath.startsWith(prefix)) {
          return;
        }
        const rest = docPath.slice(prefix.length);
        if (!rest || rest.includes('/')) {
          return;
        }
        const ok = chain._filters.every((filter) => {
          const actual = data[filter.field];
          if (filter.op === '==') {
            return actual === filter.value;
          }
          if (filter.op === 'in' && Array.isArray(filter.value)) {
            return filter.value.includes(actual);
          }
          return false;
        });
        if (ok) {
          docs.push({
            id: rest,
            ref: mockRef(docPath),
            data: () => mockClone(data)
          });
        }
      });
      return { docs, empty: docs.length === 0, size: docs.length };
    }
  };
  return chain;
}

function mockDb() {
  return {
    collection(name) {
      const base = {
        doc(id) {
          return mockRef(`${name}/${id}`);
        }
      };
      if (name === 'marketplaceOrders') {
        base.where = (field, op, value) => {
          const chain = queryChain(name);
          chain._filters.push({ field, op, value });
          return chain;
        };
      }
      return base;
    },
    async runTransaction(fn) {
      const tx = wrapStrictTransaction({
        async get(ref) {
          if (ref && typeof ref.get === 'function' && ref._filters) {
            return ref.get();
          }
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


function eventTypes(orderId) {
  return [...mockDocs.keys()]
    .filter((p) => p.startsWith(`marketplaceOrders/${orderId}/events/`))
    .map((p) => mockDocs.get(p).type)
    .sort();
}

beforeEach(() => {
  mockDocs.clear();
  mockEventSeq = 0;
  getFirestore.mockReturnValue(mockDb());
  const now = Date.now();
  mockDocs.set('marketplaceOrders/order-1', {
    shopId: 'shop-1',
    customerId: 'cust-1',
    orderStatus: 'awaiting_acceptance',
    flow: 'accept_then_pay',
    itemsTotal: 100,
    itemsTotalPaise: 10000,
    items: [],
    payment: { shopUpiId: 'shop@upi' },
    acceptance: {
      deadline: { toMillis: () => now + 600000, toDate: () => new Date(now + 600000) }
    }
  });
  mockDocs.set('users/shop-1', { userType: 'shop', shop: { isOpen: true } });
  mockDocs.set('shops/shop-1', {});
  mockDocs.set('appSettings/marketplace', { PAYMENT_TIMEOUT_MS: 900000 });
});

describe('acceptShopOrder with real appendEvent', () => {
  test('writes shop_accepted without UNKNOWN_EVENT_TYPE', async () => {
    const { acceptShopOrder } = require('../src/services/marketplace/acceptShopOrder');
    const result = await acceptShopOrder({ shopId: 'shop-1', orderId: 'order-1', nowMs: Date.now() });
    expect(result.alreadyProcessed).toBe(false);
    expect(mockDocs.get('marketplaceOrders/order-1').orderStatus).toBe('awaiting_payment');
    const types = eventTypes('order-1');
    expect(types).toEqual(expect.arrayContaining([
      'stock_deducted',
      'shop_accepted',
      'payment_details_issued'
    ]));
    expect(types.filter((type) => type === 'shop_accepted')).toHaveLength(1);
    expect(mockDocs.get('marketplaceOrders/order-1/signal/latest').type).toBe('shop_accepted');
  });
});