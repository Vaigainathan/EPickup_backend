const crypto = require('crypto');
const { GeoPoint, Timestamp, FieldValue } = require('firebase-admin/firestore');
const { getFirestore } = require('../firebase');
const { MARKETPLACE_DEFAULTS } = require('../../config/marketplaceDefaults');
const { toPaise, isPositiveIntQuantity } = require('../../validators/marketplace');
const { presentCustomerOrder, copyWindow } = require('./customerOrderView');
const { appendEvent } = require('./orderEvents');
const { isPoolEnabled, allocateInTransaction } = require('../orderNumberPool');
const displayIdService = require('../displayIdService');
const { assertMarketplaceProfileNotRestricted } = require('./customerMarketplaceRestriction');
const { httpError } = require('./httpError');
const {
  parseEnforcement,
  effectiveAcceptThenPay,
  ACCEPT_THEN_PAY_FLOW
} = require('./orderStateMachine');
const { validateIndianMobile } = require('../../validators/customerAddress');

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function rupeesFromPaise(paise) {
  if (!Number.isInteger(paise)) {
    throw new TypeError('paise must be an integer');
  }
  return Number((paise / 100).toFixed(2));
}

function orderIdFor(customerId, idempotencyKey) {
  return crypto.createHash('sha256').update(`${customerId}:${idempotencyKey}`).digest('hex');
}

function lockIdFor(customerId, shopId) {
  return `${customerId}_${shopId}`;
}

function validateCreateInput(idempotencyKey, body) {
  const payload = body && typeof body === 'object' ? body : {};
  if (typeof idempotencyKey !== 'string' || !UUID_PATTERN.test(idempotencyKey.trim())) {
    return { ok: false, message: 'Idempotency-Key must be a UUID' };
  }
  if (typeof payload.shopId !== 'string' || payload.shopId.trim() === '') {
    return { ok: false, message: 'shopId is required' };
  }
  if (!Array.isArray(payload.items) || payload.items.length === 0) {
    return { ok: false, message: 'items must be a non-empty array' };
  }
  if (payload.customerNote !== undefined && payload.customerNote !== null) {
    if (typeof payload.customerNote !== 'string' || payload.customerNote.length > 300) {
      return { ok: false, message: 'customerNote must be at most 300 characters' };
    }
  }
  if (payload.riderNotes !== undefined && payload.riderNotes !== null) {
    if (typeof payload.riderNotes !== 'string' || payload.riderNotes.length > 200) {
      return { ok: false, message: 'riderNotes must be at most 200 characters' };
    }
  }
  if (payload.riderNoteText !== undefined && payload.riderNoteText !== null) {
    if (typeof payload.riderNoteText !== 'string' || payload.riderNoteText.length > 200) {
      return { ok: false, message: 'riderNoteText must be at most 200 characters' };
    }
  }
  if (typeof payload.addressId !== 'string' || payload.addressId.trim() === '') {
    return { ok: false, message: 'addressId is required' };
  }
  for (const item of payload.items) {
    if (!item || typeof item.productId !== 'string' || item.productId.trim() === '') {
      return { ok: false, message: 'each item needs a productId' };
    }
    if (item.variantId !== undefined && item.variantId !== null && typeof item.variantId !== 'string') {
      return { ok: false, message: 'variantId must be a string' };
    }
    if (!isPositiveIntQuantity(item.qty)) {
      return { ok: false, message: 'qty must be a positive integer' };
    }
    if (typeof item.price !== 'number' || !Number.isFinite(item.price)) {
      return { ok: false, message: 'price must be a finite number' };
    }
  }
  return { ok: true };
}

function readLimits(settingsData) {
  const source = settingsData && typeof settingsData === 'object' ? settingsData : {};
  function pick(key) {
    return Object.prototype.hasOwnProperty.call(source, key) ? source[key] : MARKETPLACE_DEFAULTS[key];
  }
  return {
    maxLines: Number(pick('MAX_ORDER_LINES')),
    maxQty: Number(pick('MAX_QTY_PER_LINE')),
    maxUnpaid: Number(pick('MAX_UNPAID_ORDERS_PER_CUSTOMER')),
    timeoutMs: Number(pick('PAYMENT_TIMEOUT_MS')),
    acceptTimeoutMinutes: Number(pick('ACCEPT_TIMEOUT_MINUTES')),
    policyGroupA: pick('POLICY_GROUP_A')
  };
}

function currentLinePrice(product, variant) {
  if (variant && typeof variant.priceOverride === 'number') {
    return variant.priceOverride;
  }
  return product.price;
}

function currentLineStock(product, variant) {
  if (variant) {
    return Number(variant.stock) || 0;
  }
  return Number(product.stock) || 0;
}

function lineCurrent(product, variant) {
  if (!product) {
    return { price: null, stock: null };
  }
  return {
    price: currentLinePrice(product, variant),
    stock: currentLineStock(product, variant)
  };
}

function variantFieldsFromVariant(variant) {
  if (!variant || typeof variant !== 'object') {
    return { variantLabel: null, variantValue: null };
  }
  const variantLabel = typeof variant.attributeLabel === 'string' && variant.attributeLabel.trim() !== ''
    ? variant.attributeLabel.trim()
    : null;
  const variantValue = typeof variant.value === 'string' && variant.value.trim() !== ''
    ? variant.value.trim()
    : null;
  return { variantLabel, variantValue };
}

function productSoldOut(product) {
  return Boolean(product && product.soldOut === true);
}

function collectSoldOutConflict(items, productsById) {
  const lines = [];
  const productIdSet = new Set();
  (Array.isArray(items) ? items : []).forEach((item) => {
    if (!item || typeof item.productId !== 'string' || item.productId.trim() === '') {
      return;
    }
    const product = productsById.get(item.productId) || null;
    if (!productSoldOut(product)) {
      return;
    }
    const variantId = typeof item.variantId === 'string' && item.variantId.trim() !== ''
      ? item.variantId
      : null;
    productIdSet.add(item.productId);
    lines.push({ productId: item.productId, variantId });
  });
  return {
    productIds: [...productIdSet],
    lines
  };
}

function classifyOrderLines(items, productsById, shopId) {
  const badLines = [];
  const goodLines = [];
  items.forEach((item) => {
    const variantId = typeof item.variantId === 'string' && item.variantId.trim() !== ''
      ? item.variantId
      : null;
    const product = productsById.get(item.productId) || null;
    const variants = product && Array.isArray(product.variants) ? product.variants : [];
    const variant = variantId ? variants.find((row) => row.id === variantId) : null;
    const base = { productId: item.productId, variantId };

    if (!product || product.shopId !== shopId || product.isActive === false) {
      badLines.push({ ...base, reason: 'inactive', current: lineCurrent(product, null) });
      return;
    }
    if (variantId && !variant) {
      badLines.push({ ...base, reason: 'inactive', current: lineCurrent(product, null) });
      return;
    }
    if (!variantId && product.hasVariants === true) {
      badLines.push({ ...base, reason: 'inactive', current: lineCurrent(product, null) });
      return;
    }

    const price = currentLinePrice(product, variant);
    const stock = currentLineStock(product, variant);
    const current = { price, stock };
    if (toPaise(item.price) !== toPaise(price)) {
      badLines.push({ ...base, reason: 'price', current });
      return;
    }
    if (item.qty > stock) {
      badLines.push({ ...base, reason: 'stock', current });
      return;
    }
    const { variantLabel, variantValue } = variantFieldsFromVariant(variant);
    goodLines.push({
      productId: item.productId,
      variantId,
      variantLabel,
      variantValue,
      name: typeof product.name === 'string' ? product.name : '',
      price,
      qty: item.qty,
      linePaise: toPaise(price) * item.qty
    });
  });
  return { badLines, goodLines };
}

function storedOrderItems(goodLines) {
  return goodLines.map((line, index) => {
    const item = {
      id: `line${index}`,
      productId: line.productId,
      variantId: line.variantId,
      name: line.name,
      price: line.price,
      qty: line.qty
    };
    if (line.variantId) {
      item.variantLabel = line.variantLabel ?? null;
      item.variantValue = line.variantValue ?? null;
    }
    return item;
  });
}

function sumItemsTotalPaise(goodLines) {
  return goodLines.reduce((sum, line) => sum + line.linePaise, 0);
}

const UNPAID_AMOUNT_STATUSES = ['awaiting_payment', 'payment_unconfirmed'];

function occupiedExpectedPaise(data) {
  if (data && Number.isInteger(data.expectedAmountPaise)) {
    return data.expectedAmountPaise;
  }
  if (data && data.itemsTotal != null && Number.isFinite(Number(data.itemsTotal))) {
    return toPaise(data.itemsTotal);
  }
  return null;
}

function blockingExpectedPaise(orders) {
  return (Array.isArray(orders) ? orders : [])
    .filter((order) => order && UNPAID_AMOUNT_STATUSES.includes(order.orderStatus))
    .map((order) => occupiedExpectedPaise(order));
}

function chooseAmountAdjustment(itemsTotalPaise, occupiedPaise) {
  const taken = new Set(occupiedPaise.filter((value) => Number.isInteger(value)));
  for (let amountAdjustmentPaise = 0; amountAdjustmentPaise <= 99; amountAdjustmentPaise += 1) {
    const expectedAmountPaise = itemsTotalPaise - amountAdjustmentPaise;
    if (expectedAmountPaise <= 0) {
      continue;
    }
    if (!taken.has(expectedAmountPaise)) {
      return {
        amountAdjustmentPaise,
        expectedAmountPaise,
        expectedAmount: rupeesFromPaise(expectedAmountPaise)
      };
    }
  }
  return null;
}

function policyGroupFor(shopType, policyGroupA) {
  const list = Array.isArray(policyGroupA) ? policyGroupA : [];
  return list.includes(shopType) ? 'A' : 'B';
}

const { isShopOpenForMarketplaceOrder, isShopOpenNow } = require('../../utils/shopOpeningHours');

function addressText(address) {
  const candidates = [address.text, address.address, address.addressLine, address.fullAddress];
  const found = candidates.find((value) => typeof value === 'string' && value.trim() !== '');
  return found ? found.trim() : '';
}

function shopSnapshotAddress(shopProfile) {
  const source = shopProfile && typeof shopProfile === 'object' ? shopProfile : {};
  if (typeof source.address !== 'string') {
    return null;
  }
  const trimmed = source.address.trim();
  return trimmed === '' ? null : trimmed;
}

/** Same source as marketplace booking pickup: shops/{shopId}.location (see shopOrderService toLatLng). */
function shopSnapshotCoordinates(shopProfile) {
  const source = shopProfile && typeof shopProfile === 'object' ? shopProfile : {};
  const location = source.location;
  if (!location || typeof location !== 'object') {
    return null;
  }
  const lat = location.latitude ?? location._latitude;
  const lng = location.longitude ?? location._longitude;
  if (typeof lat !== 'number' || !Number.isFinite(lat) || typeof lng !== 'number' || !Number.isFinite(lng)) {
    return null;
  }
  return { lat, lng };
}

function addressCoordinates(address) {
  const coords = address.coordinates || address.location;
  const lat = coords && typeof coords.latitude === 'number'
    ? coords.latitude
    : Number(address.lat ?? address.latitude);
  const lng = coords && typeof coords.longitude === 'number'
    ? coords.longitude
    : Number(address.lng ?? address.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return null;
  }
  return new GeoPoint(lat, lng);
}

function customerProfileName(customer) {
  const data = customer && typeof customer === 'object' ? customer : {};
  if (typeof data.name === 'string' && data.name.trim()) {
    return data.name.trim();
  }
  if (typeof data.displayName === 'string' && data.displayName.trim()) {
    return data.displayName.trim();
  }
  return null;
}

function snapshotDeliveryAddress(address, customer, { addressId, coordinates }) {
  const row = address && typeof address === 'object' ? address : {};
  const snapshot = {
    addressId,
    text: addressText(row),
    coordinates
  };

  const label = typeof row.name === 'string' ? row.name.trim() : '';
  if (label) {
    snapshot.label = label;
  }
  const type = typeof row.type === 'string' ? row.type.trim().toLowerCase() : '';
  if (type) {
    snapshot.type = type;
  }
  const houseNo = typeof row.houseNo === 'string' ? row.houseNo.trim() : '';
  if (houseNo) {
    snapshot.houseNo = houseNo;
  }
  const street = typeof row.street === 'string' ? row.street.trim() : '';
  if (street) {
    snapshot.street = street;
  }
  const landmark = typeof row.landmark === 'string' ? row.landmark.trim() : '';
  if (landmark) {
    snapshot.landmark = landmark;
  }

  const receiverName = typeof row.receiverName === 'string' && row.receiverName.trim()
    ? row.receiverName.trim()
    : customerProfileName(customer);
  if (receiverName) {
    snapshot.receiverName = receiverName;
  }

  const phoneCandidate = typeof row.receiverPhone === 'string' && row.receiverPhone.trim()
    ? row.receiverPhone.trim()
    : (typeof customer.phone === 'string' ? customer.phone.trim() : '');
  if (phoneCandidate) {
    const phoneResult = validateIndianMobile(phoneCandidate);
    if (phoneResult.ok) {
      snapshot.receiverPhone = phoneResult.value;
    }
  }

  return snapshot;
}

function mixDisplayId(counter, timestamp, customerId) {
  const timestampSeed = timestamp % 99989;
  const customerSeed = displayIdService.generateHash(customerId) % 99989;
  const combinedSeed = (timestampSeed + customerSeed) % 99989;
  return ((counter + combinedSeed) % 89999) + 10000;
}

function isoStamp(value) {
  if (value == null) {
    return null;
  }
  if (typeof value.toDate === 'function') {
    const date = value.toDate();
    return date instanceof Date ? date.toISOString() : null;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  return value;
}

function paymentDetailsFromStored(data) {
  const payment = data && data.payment ? data.payment : {};
  const balance = payment.balance && typeof payment.balance === 'object' ? payment.balance : null;
  const short = payment.status === 'short' && balance;
  const details = {
    upiId: payment.shopUpiId ?? null,
    expectedAmount: short ? (balance.amount ?? null) : (data ? data.expectedAmount ?? null : null),
    expectedAmountPaise: short ? (balance.amountPaise ?? null) : (data ? data.expectedAmountPaise ?? null : null),
    verifiedPayeeName: data ? data.verifiedPayeeName ?? null : null,
    window: copyWindow(data ? data.window : null)
  };
  if (short) {
    details.dueBy = isoStamp(balance.dueBy);
  }
  return details;
}

function successBody(id, data, options = {}) {
  const omitPaymentDetails = options.omitPaymentDetails === true;
  return {
    success: true,
    data: {
      order: presentCustomerOrder({ id, ...data }),
      paymentDetails: omitPaymentDetails ? null : paymentDetailsFromStored(data)
    }
  };
}

function generateHandoverOtp() {
  return String(crypto.randomInt(100000, 1000000));
}

const CUSTOMER_SNAPSHOT_NAME_MAX = 60;
const CUSTOMER_SNAPSHOT_PAYER_UPI_NAME_MAX = 100;

function resolveCustomerSnapshotName(customerData) {
  const source = customerData && typeof customerData === 'object' ? customerData : {};
  let name;
  if (typeof source.name === 'string' && source.name.trim()) {
    name = source.name.trim();
  } else if (typeof source.displayName === 'string' && source.displayName.trim()) {
    name = source.displayName.trim();
  } else {
    name = 'Customer';
  }
  if (name.length > CUSTOMER_SNAPSHOT_NAME_MAX) {
    return name.slice(0, CUSTOMER_SNAPSHOT_NAME_MAX);
  }
  return name;
}

function resolveCustomerSnapshotPayerUpiName(marketplaceProfile) {
  const source = marketplaceProfile && typeof marketplaceProfile === 'object' ? marketplaceProfile : {};
  if (typeof source.payerUpiName !== 'string') {
    return null;
  }
  const trimmed = source.payerUpiName.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.length > CUSTOMER_SNAPSHOT_PAYER_UPI_NAME_MAX) {
    return trimmed.slice(0, CUSTOMER_SNAPSHOT_PAYER_UPI_NAME_MAX);
  }
  return trimmed;
}

function buildCustomerSnapshot(customerData, marketplaceProfile) {
  return {
    name: resolveCustomerSnapshotName(customerData),
    payerUpiName: resolveCustomerSnapshotPayerUpiName(marketplaceProfile)
  };
}

async function createMarketplaceOrder({ customerId, idempotencyKey, body }) {
  const validation = validateCreateInput(idempotencyKey, body);
  if (!validation.ok) {
    throw httpError(400, 'VALIDATION', validation.message);
  }

  const db = getFirestore();
  const resolvedOrderId = orderIdFor(customerId, idempotencyKey.trim());
  const orderRef = db.collection('marketplaceOrders').doc(resolvedOrderId);
  const shopId = body.shopId.trim();
  const lockRef = db.collection('marketplaceLocks').doc(lockIdFor(customerId, shopId));

  const created = await db.runTransaction(async (tx) => {
    const orderSnap = await tx.get(orderRef);
    if (orderSnap.exists) {
      return { replay: true, data: orderSnap.data() || {} };
    }

    const lockSnap = await tx.get(lockRef);
    if (lockSnap.exists) {
      const locked = lockSnap.data() || {};
      throw httpError(409, 'UNPAID_ORDER_EXISTS', 'You already have an unpaid order at this shop', {
        orderId: locked.orderId || null
      });
    }

    const customerRef = db.collection('users').doc(customerId);
    const shopUserRef = db.collection('users').doc(shopId);
    const shopRef = db.collection('shops').doc(shopId);
    const settingsRef = db.collection('appSettings').doc('marketplace');
    const customerSnap = await tx.get(customerRef);
    const shopUserSnap = await tx.get(shopUserRef);
    const shopSnap = await tx.get(shopRef);
    const settingsSnap = await tx.get(settingsRef);

    if (!customerSnap.exists) {
      throw httpError(400, 'VALIDATION', 'Customer not found');
    }
    const customerData = customerSnap.data() || {};
    const marketplaceProfile = customerData.customer && customerData.customer.marketplace
      ? customerData.customer.marketplace
      : {};
    assertMarketplaceProfileNotRestricted(marketplaceProfile);

    const limits = readLimits(settingsSnap.exists ? settingsSnap.data() : null);
    const unpaidCount = Number(marketplaceProfile.unpaidCount) || 0;
    if (unpaidCount >= limits.maxUnpaid) {
      throw httpError(409, 'TOO_MANY_UNPAID', 'Too many unpaid marketplace orders');
    }
    if (body.items.length > limits.maxLines) {
      throw httpError(400, 'VALIDATION', `items cannot exceed ${limits.maxLines}`);
    }
    if (body.items.some((item) => item.qty > limits.maxQty)) {
      throw httpError(400, 'VALIDATION', `qty cannot exceed ${limits.maxQty}`);
    }

    const addresses = customerData.customer && Array.isArray(customerData.customer.addresses)
      ? customerData.customer.addresses
      : [];
    const address = addresses.find((row) => row && row.id === body.addressId);
    if (!address) {
      throw httpError(400, 'VALIDATION', 'addressId was not found');
    }
    const deliveryCoords = addressCoordinates(address);
    if (!deliveryCoords) {
      throw httpError(400, 'ADDRESS_INVALID', 'Delivery address must include valid coordinates');
    }

    const shopUser = shopUserSnap.exists ? (shopUserSnap.data() || {}) : null;
    const shopIdentity = shopUser && shopUser.shop ? shopUser.shop : {};
    if (!shopUser || shopUser.userType !== 'shop' || shopUser.isActive === false || shopIdentity.approvalStatus !== 'approved' || !shopSnap.exists) {
      throw httpError(404, 'SHOP_NOT_FOUND', 'Shop not found');
    }
    const shopProfile = shopSnap.data() || {};
    if (!isShopOpenForMarketplaceOrder({ shopIdentity, shopProfile })) {
      throw httpError(409, 'SHOP_CLOSED', 'Shop is closed');
    }
    const bank = shopProfile.bank || {};
    const verifiedPayeeName = bank.upiNameVerification && typeof bank.upiNameVerification.verifiedName === 'string'
      ? bank.upiNameVerification.verifiedName.trim()
      : '';
    if (!verifiedPayeeName) {
      throw httpError(409, 'UPI_NOT_VERIFIED', 'Shop UPI name is not verified');
    }
    const shopUpiId = typeof bank.upiId === 'string' ? bank.upiId : '';

    const productIds = [...new Set(body.items.map((item) => item.productId))];
    const productSnaps = [];
    for (const productId of productIds) {
      productSnaps.push(await tx.get(db.collection('products').doc(productId)));
    }
    const productsById = new Map();
    productSnaps.forEach((snap) => {
      if (snap.exists) {
        productsById.set(snap.id, snap.data() || {});
      }
    });
    const soldOutConflict = collectSoldOutConflict(body.items, productsById);
    if (soldOutConflict.lines.length > 0) {
      throw httpError(409, 'ITEM_SOLD_OUT', 'One or more items are sold out', {
        productIds: soldOutConflict.productIds,
        lines: soldOutConflict.lines
      });
    }

    const classified = classifyOrderLines(body.items, productsById, shopId);
    if (classified.badLines.length > 0) {
      throw httpError(409, 'ITEMS_CHANGED', 'One or more items changed', {
        lines: classified.badLines
      });
    }

    const settingsData = settingsSnap.exists ? settingsSnap.data() : null;
    const enforcement = parseEnforcement(settingsData);
    const acceptThenPay = effectiveAcceptThenPay(enforcement);

    const itemsTotalPaise = sumItemsTotalPaise(classified.goodLines);
    let adjustment = null;
    if (!acceptThenPay) {
      const awaitingSnap = await tx.get(db.collection('marketplaceOrders')
        .where('shopId', '==', shopId)
        .where('orderStatus', 'in', UNPAID_AMOUNT_STATUSES));
      const occupied = blockingExpectedPaise(awaitingSnap.docs.map((doc) => doc.data()));
      adjustment = chooseAmountAdjustment(itemsTotalPaise, occupied);
      if (!adjustment) {
        throw httpError(409, 'SHOP_BUSY', 'This shop has too many unpaid orders at this amount');
      }
    }

    const nowMs = Date.now();
    let displayId;
    if (isPoolEnabled()) {
      displayId = await allocateInTransaction(tx, db, {
        kind: 'shop_order',
        refId: resolvedOrderId
      });
    } else {
      const counterRef = db.collection('system_counters').doc(displayIdService.marketplaceCounterDoc);
      const counterSnap = await tx.get(counterRef);
      let counter;
      if (!counterSnap.exists) {
        counter = 1;
        tx.set(counterRef, {
          nextValue: 1,
          lastUpdated: new Date(),
          totalGenerated: 0
        });
      } else {
        const counterData = counterSnap.data() || {};
        counter = counterData.nextValue || 0;
        tx.update(counterRef, {
          nextValue: counter + 1,
          lastUpdated: new Date(),
          totalGenerated: (counterData.totalGenerated || 0) + 1
        });
      }
      displayId = mixDisplayId(counter, nowMs, customerId);
    }

    const itemsTotal = rupeesFromPaise(itemsTotalPaise);
    const now = Timestamp.fromMillis(nowMs);
    const acceptMinutes = Number.isFinite(limits.acceptTimeoutMinutes) && limits.acceptTimeoutMinutes > 0
      ? limits.acceptTimeoutMinutes
      : MARKETPLACE_DEFAULTS.ACCEPT_TIMEOUT_MINUTES;
    const orderData = {
      shopId,
      customerId,
      items: storedOrderItems(classified.goodLines),
      itemsTotal,
      itemsTotalPaise,
      deliveryFee: 0,
      deliveryAddress: snapshotDeliveryAddress(address, customerData, {
        addressId: body.addressId,
        coordinates: deliveryCoords
      }),
      orderStatus: acceptThenPay ? 'awaiting_acceptance' : 'awaiting_payment',
      paymentMethod: 'upi',
      payment: {
        status: 'pending',
        shopUpiId,
        amount: itemsTotal,
        transactionReference: resolvedOrderId,
        customerUtr: null,
        customerUpiId: null,
        initiatedAt: null,
        confirmedAt: null,
        expiredAt: null,
        refundedAt: null,
        confirmedByShopUid: null
      },
      cancellation: {
        reason: null,
        cancelledAt: null,
        cancelledBy: null
      },
      verifiedPayeeName,
      policyGroup: policyGroupFor(shopIdentity.shopType, limits.policyGroupA),
      shopSnapshot: {
        name: typeof shopIdentity.shopName === 'string' ? shopIdentity.shopName : '',
        category: typeof shopIdentity.shopType === 'string' ? shopIdentity.shopType : '',
        phone: typeof shopUser.phone === 'string' ? shopUser.phone : null,
        address: shopSnapshotAddress(shopProfile),
        coordinates: shopSnapshotCoordinates(shopProfile)
      },
      customerNote: typeof body.customerNote === 'string' ? body.customerNote : null,
      riderNotes: typeof body.riderNotes === 'string' ? body.riderNotes : null,
      riderNoteText: typeof body.riderNoteText === 'string' ? body.riderNoteText : null,
      linkedBookingId: null,
      driverInfo: null,
      displayId,
      customerSnapshot: buildCustomerSnapshot(customerData, marketplaceProfile),
      createdAt: now,
      updatedAt: now
    };

    if (acceptThenPay) {
      orderData.flow = ACCEPT_THEN_PAY_FLOW;
      orderData.acceptance = {
        deadline: Timestamp.fromMillis(nowMs + (acceptMinutes * 60 * 1000)),
        respondedAt: null,
        result: null
      };
    } else {
      orderData.expectedAmount = adjustment.expectedAmount;
      orderData.expectedAmountPaise = adjustment.expectedAmountPaise;
      orderData.amountAdjustmentPaise = adjustment.amountAdjustmentPaise;
      orderData.window = {
        start: Timestamp.fromMillis(nowMs),
        end: Timestamp.fromMillis(nowMs + limits.timeoutMs)
      };
    }

    tx.set(orderRef, orderData);
    tx.set(lockRef, { orderId: resolvedOrderId, createdAt: now });
    tx.update(customerRef, {
      'customer.marketplace.unpaidCount': FieldValue.increment(1),
      updatedAt: now
    });
    appendEvent(tx, orderRef, {
      type: 'created',
      actor: { type: 'customer', id: customerId },
      data: { orderId: resolvedOrderId, shopId }
    }, customerId);
    if (!acceptThenPay) {
      appendEvent(tx, orderRef, {
        type: 'payment_details_issued',
        actor: { type: 'system', id: 'marketplace' },
        data: {
          expectedAmount: adjustment.expectedAmount,
          expectedAmountPaise: adjustment.expectedAmountPaise,
          upiId: shopUpiId
        }
      }, customerId);
    }

    const customerName = orderData.customerSnapshot.name;

    return {
      replay: false,
      data: orderData,
      shopId,
      displayId,
      customerName,
      acceptThenPay
    };
  });

  if (!created.replay) {
    try {
      const notificationService = require('../notificationService');
      const { marketplacePushVariables } = require('./marketplacePush');
      const variables = {
        ...marketplacePushVariables(created.data, resolvedOrderId),
        customerName: created.customerName
      };
      if (created.acceptThenPay) {
        variables.expectedAmount = created.data.itemsTotal;
        await notificationService.sendTemplateNotification(
          created.shopId,
          'MARKETPLACE',
          'NEW_ORDER',
          variables
        );
      } else {
        variables.expectedAmount = created.data.expectedAmount;
        await notificationService.sendTemplateNotification(
          created.shopId,
          'MARKETPLACE',
          'INCOMING_PAYMENT',
          variables
        );
      }
    } catch (error) {
      console.error('❌ [MARKETPLACE_ORDER] Shop notification failed:', error.message);
    }
  }

  return {
    status: created.replay ? 200 : 201,
    body: successBody(resolvedOrderId, created.data, {
      omitPaymentDetails: created.data && created.data.orderStatus === 'awaiting_acceptance'
    })
  };
}

module.exports = {
  httpError,
  rupeesFromPaise,
  orderIdFor,
  validateCreateInput,
  variantFieldsFromVariant,
  productSoldOut,
  collectSoldOutConflict,
  classifyOrderLines,
  storedOrderItems,
  sumItemsTotalPaise,
  UNPAID_AMOUNT_STATUSES,
  chooseAmountAdjustment,
  occupiedExpectedPaise,
  blockingExpectedPaise,
  policyGroupFor,
  isShopOpenNow,
  paymentDetailsFromStored,
  successBody,
  shopSnapshotAddress,
  shopSnapshotCoordinates,
  addressCoordinates,
  addressText,
  snapshotDeliveryAddress,
  buildCustomerSnapshot,
  resolveCustomerSnapshotName,
  resolveCustomerSnapshotPayerUpiName,
  createMarketplaceOrder
};
