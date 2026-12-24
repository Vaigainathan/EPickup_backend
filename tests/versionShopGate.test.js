const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');

const SERVER_JS = path.join(__dirname, '../src/server.js');

function buildVersionsFirestoreMock(versionDocData) {
  return {
    getFirestore: () => ({
      collection: () => ({
        doc: (id) => ({
          get: async () => {
            if (id !== 'versions') {
              return { exists: false };
            }
            return {
              exists: versionDocData != null,
              data: () => versionDocData
            };
          }
        })
      })
    })
  };
}

function buildShopGateApp({ shopPolicy }) {
  jest.resetModules();
  jest.doMock('../src/services/firebase', () =>
    buildVersionsFirestoreMock({
      shop: shopPolicy,
      lastUpdated: '2026-01-01T00:00:00.000Z'
    })
  );

  const { versionEnforcer } = require('../src/middleware/versionEnforcer');
  const onboardingStub = express.Router();
  onboardingStub.get('/status', (_req, res) => {
    res.json({ ok: true });
  });
  const authStub = express.Router();
  authStub.post('/login', (_req, res) => {
    res.status(400).json({ success: false, error: { code: 'VALIDATION', message: 'stub login' } });
  });

  const app = express();
  app.use(express.json());
  app.use('/api/shop/auth', authStub);
  app.use('/api/shop/onboarding', versionEnforcer, onboardingStub);
  return app;
}

function buildVersionApiApp(versionDocData) {
  jest.resetModules();
  jest.doMock('../src/services/firebase', () => buildVersionsFirestoreMock(versionDocData));

  const versionRoutes = require('../src/routes/version');
  const app = express();
  app.use('/api', versionRoutes);
  return app;
}

describe('server.js shop versionEnforcer wiring', () => {
  const serverSource = fs.readFileSync(SERVER_JS, 'utf8');

  const enforcedMounts = [
    '/api/shop/onboarding',
    '/api/shop/categories',
    '/api/shop/products',
    '/api/shop/orders',
    '/api/shop'
  ];

  test.each(enforcedMounts)('%s mount includes versionEnforcer', (mount) => {
    const pattern = new RegExp(
      `app\\.use\\('${mount.replace(/\//g, '\\/')}',\\s*versionEnforcer`
    );
    expect(pattern.test(serverSource)).toBe(true);
  });

  test('/api/shop/auth mount does not include versionEnforcer', () => {
    const authLines = serverSource
      .split('\n')
      .filter((line) => line.includes("'/api/shop/auth'"));
    expect(authLines.length).toBeGreaterThan(0);
    authLines.forEach((line) => {
      expect(line).not.toMatch(/versionEnforcer/);
    });
  });
});

describe('versionEnforcer shop (mounted)', () => {
  afterEach(() => {
    jest.resetModules();
    jest.dontMock('../src/services/firebase');
  });

  test('shop below minimum returns 426 VERSION_TOO_OLD', async () => {
    const app = buildShopGateApp({
      shopPolicy: { current: '1.0.10', minimum: '1.0.0', updateType: 'optional' }
    });
    const res = await request(app)
      .get('/api/shop/onboarding/status')
      .set('X-App-Type', 'shop')
      .set('X-App-Version', '0.9.9');
    expect(res.status).toBe(426);
    expect(res.body.error.code).toBe('VERSION_TOO_OLD');
  });

  test('shop at minimum is allowed', async () => {
    const app = buildShopGateApp({
      shopPolicy: { current: '1.0.10', minimum: '1.0.0', updateType: 'optional' }
    });
    const res = await request(app)
      .get('/api/shop/onboarding/status')
      .set('X-App-Type', 'shop')
      .set('X-App-Version', '1.0.0');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });

  test('shop at or above current is allowed', async () => {
    const app = buildShopGateApp({
      shopPolicy: { current: '1.0.10', minimum: '1.0.0', updateType: 'optional' }
    });
    const res = await request(app)
      .get('/api/shop/onboarding/status')
      .set('X-App-Type', 'shop')
      .set('X-App-Version', '1.0.10');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });

  test('shop below current with mandatory updateType returns 426 UPDATE_REQUIRED', async () => {
    const app = buildShopGateApp({
      shopPolicy: { current: '1.0.10', minimum: '1.0.0', updateType: 'mandatory' }
    });
    const res = await request(app)
      .get('/api/shop/onboarding/status')
      .set('X-App-Type', 'shop')
      .set('X-App-Version', '1.0.5');
    expect(res.status).toBe(426);
    expect(res.body.error.code).toBe('UPDATE_REQUIRED');
  });

  test('missing version headers is allowed', async () => {
    const app = buildShopGateApp({
      shopPolicy: { current: '1.0.10', minimum: '1.0.0', updateType: 'optional' }
    });
    const res = await request(app).get('/api/shop/onboarding/status');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });

  test('unknown app type is allowed', async () => {
    const app = buildShopGateApp({
      shopPolicy: { current: '1.0.10', minimum: '1.0.0', updateType: 'optional' }
    });
    const res = await request(app)
      .get('/api/shop/onboarding/status')
      .set('X-App-Type', 'foo')
      .set('X-App-Version', '0.1.0');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });

  test('/api/shop/auth is not version-enforced', async () => {
    const app = buildShopGateApp({
      shopPolicy: { current: '1.0.10', minimum: '1.0.0', updateType: 'mandatory' }
    });
    const res = await request(app)
      .post('/api/shop/auth/login')
      .set('X-App-Type', 'shop')
      .set('X-App-Version', '0.0.1')
      .send({});
    expect(res.status).not.toBe(426);
    expect(res.body.error.code).toBe('VALIDATION');
  });
});

describe('GET /api/version shop', () => {
  afterEach(() => {
    jest.resetModules();
    jest.dontMock('../src/services/firebase');
  });

  test('appType=shop returns stored shop data', async () => {
    const stored = {
      shop: {
        current: '2.5.0',
        minimum: '2.0.0',
        recommended: '2.5.0',
        releaseNotes: 'Shop release',
        updateType: 'optional',
        appStoreUrl: 'https://play.google.com/store/apps/details?id=com.epickup.shop'
      },
      lastUpdated: '2026-06-01T12:00:00.000Z'
    };
    const app = buildVersionApiApp(stored);
    const res = await request(app).get('/api/version').query({ appType: 'shop' });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.current).toBe('2.5.0');
    expect(res.body.data.minimum).toBe('2.0.0');
    expect(res.body.data.appStoreUrl).toBe(
      'https://play.google.com/store/apps/details?id=com.epickup.shop'
    );
    expect(res.body.data.lastUpdated).toBe('2026-06-01T12:00:00.000Z');
  });

  test('appType=foo returns 400', async () => {
    const app = buildVersionApiApp({ shop: { current: '1.0.10', minimum: '1.0.0' } });
    const res = await request(app).get('/api/version').query({ appType: 'foo' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Invalid appType. Use "customer", "driver", or "shop"');
  });
});