const fs = require('fs');
const path = require('path');
const { EVENT_TYPES } = require('../src/services/marketplace/orderEvents');

const ROOT = path.join(__dirname, '..', 'src');
const SCAN_FILES = [
  'services/marketplace/acceptShopOrder.js',
  'services/shopOrderService.js',
  'services/marketplacePaymentTimeoutJob.js',
  'services/marketplace/customerOrderActions.js',
  'services/marketplace/shopPaymentVerification.js',
  'services/marketplace/createCustomerOrder.js'
];

function extractAppendEventTypes(source) {
  const types = new Set();
  const re = /appendEvent\(\s*\w+\s*,\s*\w+\s*,\s*\{[\s\n]*type:\s*['"]([a-z0-9_]+)['"]/g;
  let match = re.exec(source);
  while (match) {
    types.add(match[1]);
    match = re.exec(source);
  }
  return types;
}

describe('marketplace appendEvent type literals (unmocked)', () => {
  test('every appendEvent type in payment flow sources is listed in EVENT_TYPES', () => {
    const allowed = new Set(EVENT_TYPES);
    const missing = [];
    SCAN_FILES.forEach((relative) => {
      const absolute = path.join(ROOT, relative);
      const source = fs.readFileSync(absolute, 'utf8');
      extractAppendEventTypes(source).forEach((type) => {
        if (!allowed.has(type)) {
          missing.push({ file: relative, type });
        }
      });
    });
    expect(missing).toEqual([]);
  });
});