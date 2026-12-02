const { FieldPath, Timestamp } = require('firebase-admin/firestore');
const {
  ONGOING_ORDER_STATUSES,
  TERMINAL_ORDER_STATUSES
} = require('./orderStateMachine');
const { presentCustomerOrder, presentCustomerOrderSummary } = require('./customerOrderView');
const { loadRefundDocs } = require('./refunds');
const { loadHelpTicketForOrder } = require('./helpRequests');
const { httpError } = require('./httpError');
const { paymentDetailsFromStored } = require('./createCustomerOrder');

function paymentDetailsAllowed(data) {
  const source = data && typeof data === 'object' ? data : {};
  if (source.orderStatus === 'awaiting_acceptance') {
    return false;
  }
  if (source.orderStatus === 'awaiting_payment') {
    return true;
  }
  const payment = source.payment && typeof source.payment === 'object' ? source.payment : {};
  return payment.status === 'short';
}

function encodeCursor(createdAt, id) {
  return Buffer.from(JSON.stringify({ createdAt, id }), 'utf8').toString('base64url');
}

function decodeCursor(value) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(String(value), 'base64url').toString('utf8'));
  } catch {
    throw httpError(400, 'INVALID_CURSOR', 'Invalid cursor');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw httpError(400, 'INVALID_CURSOR', 'Invalid cursor');
  }
  if (typeof parsed.id !== 'string' || parsed.id.trim() === '' || typeof parsed.createdAt !== 'string') {
    throw httpError(400, 'INVALID_CURSOR', 'Invalid cursor');
  }
  const millis = Date.parse(parsed.createdAt);
  if (!Number.isFinite(millis)) {
    throw httpError(400, 'INVALID_CURSOR', 'Invalid cursor');
  }
  return { id: parsed.id, createdAt: new Date(millis).toISOString() };
}

function parseLimit(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return 20;
  }
  if (!/^\d+$/.test(String(raw))) {
    throw httpError(400, 'VALIDATION', 'limit must be an integer from 1 to 20');
  }
  const limit = Number(raw);
  if (limit < 1 || limit > 20) {
    throw httpError(400, 'VALIDATION', 'limit must be an integer from 1 to 20');
  }
  return limit;
}

const CUSTOMER_REFUND_ACTIONS = ['share_upi', 'confirm_received'];

function parseListGroup(raw) {
  const group = raw;
  if (group === 'ongoing' || group === 'history' || group === 'action') {
    return group;
  }
  throw httpError(400, 'VALIDATION', 'group must be ongoing, history or action');
}

function statusesForGroup(group) {
  if (group === 'ongoing') {
    return ONGOING_ORDER_STATUSES;
  }
  if (group === 'history') {
    return TERMINAL_ORDER_STATUSES;
  }
  return null;
}

function listQueryForGroup(db, customerId, group) {
  const base = db.collection('marketplaceOrders').where('customerId', '==', customerId);
  if (group === 'action') {
    return base
      .where('customerRefundAction', 'in', CUSTOMER_REFUND_ACTIONS);
  }
  const statuses = statusesForGroup(group);
  return base.where('orderStatus', 'in', statuses);
}

async function listCustomerOrders(db, customerId, query) {
  const group = parseListGroup(query.group);
  const limit = parseLimit(query.limit);
  const cursor = decodeCursor(query.cursor);
  let request = listQueryForGroup(db, customerId, group)
    .orderBy('createdAt', 'desc')
    .orderBy(FieldPath.documentId(), 'desc')
    .limit(limit + 1);
  if (cursor) {
    request = request.startAfter(Timestamp.fromDate(new Date(cursor.createdAt)), cursor.id);
  }
  const snapshot = await request.get();
  const page = snapshot.docs.slice(0, limit);
  const orders = page.map((doc) => presentCustomerOrderSummary({ ...doc.data(), id: doc.id }));
  const last = orders[orders.length - 1];
  const nextCursor = snapshot.docs.length > limit && last
    ? encodeCursor(last.createdAt, last.id)
    : null;
  return { orders, nextCursor };
}

async function getCustomerOrder(db, customerId, orderId) {
  const snapshot = await db.collection('marketplaceOrders').doc(orderId).get();
  if (!snapshot.exists) {
    throw httpError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }
  const data = snapshot.data() || {};
  if (data.customerId !== customerId) {
    throw httpError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }
  const refunds = await loadRefundDocs(snapshot.ref);
  const help = await loadHelpTicketForOrder(db, data);
  const order = presentCustomerOrder({
    ...data,
    id: snapshot.id,
    refunds,
    help
  });
  const body = { order };
  if (paymentDetailsAllowed(data)) {
    body.paymentDetails = paymentDetailsFromStored(data);
  }
  return body;
}

async function getCustomerPaymentDetails(db, customerId, orderId) {
  const snapshot = await db.collection('marketplaceOrders').doc(orderId).get();
  if (!snapshot.exists) {
    throw httpError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }
  const data = snapshot.data() || {};
  if (data.customerId !== customerId) {
    throw httpError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }
  if (!paymentDetailsAllowed(data)) {
    throw httpError(409, 'INVALID_STATE', 'Payment details are not available for this order');
  }
  return paymentDetailsFromStored(data);
}

module.exports = {
  paymentDetailsAllowed,
  encodeCursor,
  decodeCursor,
  listCustomerOrders,
  getCustomerOrder,
  getCustomerPaymentDetails
};
