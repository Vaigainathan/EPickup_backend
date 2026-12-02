const { Timestamp } = require('firebase-admin/firestore');
const { getFirestore } = require('../firebase');
const { MARKETPLACE_DEFAULTS } = require('../../config/marketplaceDefaults');
const { appendEvent, bumpOrderSignal } = require('./orderEvents');
const { deductStock } = require('./stock');
const { httpError } = require('./shopPaymentVerification');
const {
  classifyOrderLines,
  chooseAmountAdjustment,
  blockingExpectedPaise,
  UNPAID_AMOUNT_STATUSES
} = require('./createCustomerOrder');
const { isShopOpenForMarketplaceOrder } = require('../../utils/shopOpeningHours');

function readAcceptLimits(settingsData) {
  const source = settingsData && typeof settingsData === 'object' ? settingsData : {};
  function pick(key) {
    return Object.prototype.hasOwnProperty.call(source, key) ? source[key] : MARKETPLACE_DEFAULTS[key];
  }
  const timeoutMs = Number(pick('PAYMENT_TIMEOUT_MS'));
  return {
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : MARKETPLACE_DEFAULTS.PAYMENT_TIMEOUT_MS
  };
}

function stockOrderFields(result) {
  return {
    items: result.items,
    stockShort: result.stockShort === true,
    stockDeducted: result.orderStockDeducted === true
  };
}

function millisOf(value) {
  if (value == null) {
    return null;
  }
  if (typeof value.toMillis === 'function') {
    return value.toMillis();
  }
  if (typeof value.toDate === 'function') {
    const date = value.toDate();
    return date instanceof Date ? date.getTime() : null;
  }
  if (value instanceof Date) {
    return value.getTime();
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  return null;
}

async function acceptShopOrder({ shopId, orderId, nowMs }) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const db = getFirestore();
  const orderRef = db.collection('marketplaceOrders').doc(orderId);

  const outcome = await db.runTransaction(async (tx) => {
    const orderSnap = await tx.get(orderRef);
    if (!orderSnap.exists || (orderSnap.data() || {}).shopId !== shopId) {
      throw httpError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }
    const data = orderSnap.data() || {};
    if (data.orderStatus === 'awaiting_payment' && data.acceptance && data.acceptance.result === 'accepted') {
      return { alreadyProcessed: true, data, customerId: data.customerId || null };
    }
    if (data.orderStatus !== 'awaiting_acceptance') {
      throw httpError(409, 'INVALID_STATE', 'Order cannot be accepted in its current state');
    }
    const acceptance = data.acceptance && typeof data.acceptance === 'object' ? data.acceptance : null;
    const deadlineMs = acceptance ? millisOf(acceptance.deadline) : null;
    if (Number.isFinite(deadlineMs) && now > deadlineMs) {
      throw httpError(409, 'ACCEPT_WINDOW_PASSED', 'The acceptance window has passed');
    }

    const shopUserRef = db.collection('users').doc(shopId);
    const shopRef = db.collection('shops').doc(shopId);
    const settingsRef = db.collection('appSettings').doc('marketplace');
    const shopUserSnap = await tx.get(shopUserRef);
    const shopSnap = await tx.get(shopRef);
    const settingsSnap = await tx.get(settingsRef);

    const shopUser = shopUserSnap.exists ? (shopUserSnap.data() || {}) : null;
    const shopIdentity = shopUser && shopUser.shop ? shopUser.shop : {};
    const shopProfile = shopSnap.exists ? (shopSnap.data() || {}) : {};
    if (!shopUser || shopUser.userType !== 'shop' || !shopSnap.exists) {
      throw httpError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }
    if (!isShopOpenForMarketplaceOrder({ shopIdentity, shopProfile })) {
      throw httpError(409, 'SHOP_CLOSED', 'Shop is closed');
    }

    const productIds = [...new Set((data.items || []).map((line) => line && line.productId).filter(Boolean))];
    const productsById = new Map();
    for (const productId of productIds) {
      const snap = await tx.get(db.collection('products').doc(productId));
      if (snap.exists) {
        productsById.set(productId, snap.data() || {});
      }
    }
    const linesForCheck = (data.items || []).map((line) => ({
      productId: line.productId,
      variantId: line.variantId || null,
      qty: line.qty,
      price: line.price
    }));
    const classified = classifyOrderLines(linesForCheck, productsById, shopId);
    if (classified.badLines.length > 0) {
      throw httpError(409, 'ITEMS_CHANGED', 'One or more items changed', { lines: classified.badLines });
    }

    const awaitingSnap = await tx.get(db.collection('marketplaceOrders')
      .where('shopId', '==', shopId)
      .where('orderStatus', 'in', UNPAID_AMOUNT_STATUSES));
    const occupied = blockingExpectedPaise(
      awaitingSnap.docs
        .filter((doc) => doc.id !== orderId)
        .map((doc) => doc.data())
    );
    const itemsTotalPaise = Number.isInteger(data.itemsTotalPaise)
      ? data.itemsTotalPaise
      : Math.round(Number(data.itemsTotal || 0) * 100);
    const adjustment = chooseAmountAdjustment(itemsTotalPaise, occupied);
    if (!adjustment) {
      throw httpError(409, 'SHOP_BUSY', 'This shop has too many unpaid orders at this amount');
    }

    const limits = readAcceptLimits(settingsSnap.exists ? settingsSnap.data() : null);
    const at = Timestamp.fromMillis(now);
    const stock = await deductStock(tx, db, {
      orderRef,
      items: data.items,
      actor: { type: 'shop', id: shopId },
      customerId: data.customerId
    });

    const patch = {
      orderStatus: 'awaiting_payment',
      ...stockOrderFields(stock),
      expectedAmount: adjustment.expectedAmount,
      expectedAmountPaise: adjustment.expectedAmountPaise,
      amountAdjustmentPaise: adjustment.amountAdjustmentPaise,
      window: {
        start: Timestamp.fromMillis(now),
        end: Timestamp.fromMillis(now + limits.timeoutMs)
      },
      'acceptance.respondedAt': at,
      'acceptance.result': 'accepted',
      updatedAt: at
    };
    tx.update(orderRef, patch);
    appendEvent(tx, orderRef, {
      type: 'shop_accepted',
      actor: { type: 'shop', id: shopId },
      data: null
    }, data.customerId);
    appendEvent(tx, orderRef, {
      type: 'payment_details_issued',
      actor: { type: 'system', id: 'marketplace' },
      data: {
        expectedAmount: adjustment.expectedAmount,
        expectedAmountPaise: adjustment.expectedAmountPaise,
        upiId: data.payment && data.payment.shopUpiId
      }
    }, data.customerId);
    bumpOrderSignal(tx, orderRef, data.customerId, 'shop_accepted');

    return {
      alreadyProcessed: false,
      customerId: data.customerId || null,
      displayId: data.displayId ?? null,
      data: {
        ...data,
        ...patch,
        items: stock.items,
        acceptance: {
          ...(data.acceptance || {}),
          respondedAt: at,
          result: 'accepted'
        }
      }
    };
  });

  return outcome;
}

module.exports = {
  acceptShopOrder,
  readAcceptLimits
};