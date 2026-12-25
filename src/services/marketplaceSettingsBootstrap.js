const { FieldValue } = require('firebase-admin/firestore');
const { planMarketplaceSettingsMerge } = require('../config/marketplaceDefaults');
const { getFirestore } = require('./firebase');

const FIRESTORE_TIMEOUT_MS = 10_000;
const STARTUP_FAILURE_MESSAGE =
  '[MARKETPLACE_SETTINGS] Startup initialization failed; server will continue.';

async function initializeMarketplaceSettings() {
  let timeoutId;
  let timedOut = false;

  try {
    const firestoreWork = (async () => {
      const ref = getFirestore().collection('appSettings').doc('marketplace');
      const snapshot = await ref.get();
      const plan = planMarketplaceSettingsMerge(
        snapshot.exists ? (snapshot.data() || {}) : null
      );

      if (timedOut || plan.docExists) {
        return;
      }

      await ref.set({
        ...plan.payload,
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
    })();

    const timeout = new Promise((_, reject) => {
      timeoutId = setTimeout(() => {
        timedOut = true;
        reject(new Error('timeout'));
      }, FIRESTORE_TIMEOUT_MS);
    });

    await Promise.race([firestoreWork, timeout]);
  } catch {
    console.error(STARTUP_FAILURE_MESSAGE);
  } finally {
    clearTimeout(timeoutId);
  }
}

module.exports = { initializeMarketplaceSettings };
