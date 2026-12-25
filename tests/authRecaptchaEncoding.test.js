jest.mock('axios');

jest.mock('../src/services/firebase', () => ({
  getFirestore: jest.fn()
}));

jest.mock('../src/middleware/smartRateLimit', () => ({
  firebaseTokenVerifyLimiter: (_req, _res, next) => next(),
  createProgressiveSlowDown: () => (_req, _res, next) => next()
}));

const axios = require('axios');
const express = require('express');
const request = require('supertest');
const authRouter = require('../src/routes/auth');

const TEST_SECRET = 'unit-test-recaptcha-secret';
const TOKEN = 'raw-token-value';
const REMOTE_IP = '203.0.113.17';
const originalRecaptchaSecret = process.env.RECAPTCHA_SECRET_KEY;

afterAll(() => {
  if (originalRecaptchaSecret === undefined) {
    delete process.env.RECAPTCHA_SECRET_KEY;
  } else {
    process.env.RECAPTCHA_SECRET_KEY = originalRecaptchaSecret;
  }
});

describe('POST /api/auth/verify-recaptcha form encoding', () => {
  beforeEach(() => {
    process.env.RECAPTCHA_SECRET_KEY = TEST_SECRET;
    axios.post.mockReset().mockResolvedValue({
      data: {
        success: true,
        score: 0.9,
        action: 'login',
        challenge_ts: '2026-01-01T00:00:00.000Z',
        hostname: 'example.test'
      }
    });
  });

  it('sends secret, token, and remote IP as URL-encoded form data', async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      Object.defineProperty(req, 'ip', { value: REMOTE_IP });
      next();
    });
    app.use('/api/auth', authRouter);

    const res = await request(app)
      .post('/api/auth/verify-recaptcha')
      .send({ token: TOKEN });

    expect(res.status).toBe(200);
    expect(axios.post).toHaveBeenCalledTimes(1);

    const [url, body, config] = axios.post.mock.calls[0];
    expect(url).toBe('https://www.google.com/recaptcha/api/siteverify');
    expect(body).toBeInstanceOf(URLSearchParams);
    expect(Array.from(body.entries())).toEqual([
      ['secret', TEST_SECRET],
      ['response', TOKEN],
      ['remoteip', REMOTE_IP]
    ]);
    expect(config.headers['Content-Type']).toBe('application/x-www-form-urlencoded');
  });
});
