jest.mock('../src/services/firebase', () => ({
  getFirestore: jest.fn()
}));

jest.mock('firebase-admin/firestore', () => ({
  FieldValue: {
    serverTimestamp: jest.fn(() => 'server-timestamp')
  }
}));

const { getFirestore } = require('../src/services/firebase');
const { initializeMarketplaceSettings } = require('../src/services/marketplaceSettingsBootstrap');

describe('initializeMarketplaceSettings', () => {
  let ref;

  beforeEach(() => {
    jest.clearAllMocks();
    ref = {
      get: jest.fn(),
      set: jest.fn().mockResolvedValue(undefined)
    };
    getFirestore.mockReturnValue({
      collection: jest.fn(() => ({
        doc: jest.fn(() => ref)
      }))
    });
  });

  test('creates a missing document using only planned defaults and a merge write', async () => {
    ref.get.mockResolvedValue({
      exists: false,
      data: jest.fn()
    });

    await initializeMarketplaceSettings();

    expect(ref.set).toHaveBeenCalledTimes(1);
    const [payload, options] = ref.set.mock.calls[0];
    expect(payload).toMatchObject({
      PAYMENT_GRACE_MINUTES: 5,
      updatedAt: 'server-timestamp'
    });
    expect(payload).not.toHaveProperty('PAYMENT_TIMEOUT_MS');
    expect(options).toEqual({ merge: true });
  });

  test('does not write when the document already exists', async () => {
    ref.get.mockResolvedValue({
      exists: true,
      data: () => ({ PAYMENT_GRACE_MINUTES: 42 })
    });

    await initializeMarketplaceSettings();

    expect(ref.set).not.toHaveBeenCalled();
  });

  test('logs Firestore errors and resolves without throwing', async () => {
    const error = new Error('Firestore unavailable');
    ref.get.mockRejectedValue(error);
    const logError = jest.spyOn(console, 'error').mockImplementation(() => {});

    await expect(initializeMarketplaceSettings()).resolves.toBeUndefined();

    expect(logError).toHaveBeenCalledWith(
      '[MARKETPLACE_SETTINGS] Startup initialization failed; server will continue.'
    );
    expect(ref.set).not.toHaveBeenCalled();

    logError.mockRestore();
  });

  test('logs and resolves when Firestore exceeds the timeout', async () => {
    jest.useFakeTimers();
    const logError = jest.spyOn(console, 'error').mockImplementation(() => {});
    ref.get.mockImplementation(() => new Promise(() => {}));

    try {
      const initialization = initializeMarketplaceSettings();
      await jest.advanceTimersByTimeAsync(10_000);

      await expect(initialization).resolves.toBeUndefined();
      expect(logError).toHaveBeenCalledWith(
        '[MARKETPLACE_SETTINGS] Startup initialization failed; server will continue.'
      );
      expect(ref.set).not.toHaveBeenCalled();
    } finally {
      logError.mockRestore();
      jest.useRealTimers();
    }
  });
});
