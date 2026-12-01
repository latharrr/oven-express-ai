import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildOrderDetails, buildOrderStatus, parsePaymentStatus, lookupOutcome, referenceId, validReferenceId } from '../src/wapay.ts';

const address = { address_line1: 'Shop 1', city: 'Phagwara', zone_code: 'PB', postal_code: '144411', country_code: 'IN' as const };
const base = {
  referenceId: 'OX1001-1', configName: 'oven-razorpay', orderId: 1, orderNumber: 'OX1001', outletName: 'Oven Xpress BH11',
  importer: address, expiresAt: 1_800_000_000,
  lines: [
    { label: 'Margherita (Family)', unit: 250, qty: 2, amount: 500 },
    { label: 'Oreo Krusher', unit: 100, qty: 1, amount: 100 },
  ],
  subtotal: 600, deliveryFee: 0, total: 600,
};

test('order_details uses review_and_pay with Razorpay payment_settings and paise amounts', () => {
  const m = buildOrderDetails(base) as any;
  assert.equal(m.type, 'order_details');
  assert.equal(m.action.name, 'review_and_pay');
  const p = m.action.parameters;
  assert.equal(p.reference_id, 'OX1001-1');
  assert.equal(p.currency, 'INR');
  assert.deepEqual(p.total_amount, { value: 60000, offset: 100 });
  assert.deepEqual(p.payment_settings, [{ type: 'payment_gateway', payment_gateway: { type: 'razorpay', configuration_name: 'oven-razorpay', razorpay: { receipt: 'OX1001-1', notes: { order_id: '1', order_number: 'OX1001' } } } }]);
  assert.equal(p.order.status, 'pending');
  assert.deepEqual(p.order.items[0], { name: 'Margherita (Family)', amount: { value: 25000, offset: 100 }, quantity: 2, country_of_origin: 'India', importer_name: 'Oven Xpress BH11', importer_address: address });
  // Meta rule: total = subtotal + tax + shipping - discount, subtotal = sum(amount * quantity)
  const sum = p.order.items.reduce((s: number, i: any) => s + i.amount.value * i.quantity, 0);
  assert.equal(p.order.subtotal.value, sum);
  assert.equal(p.total_amount.value, p.order.subtotal.value + p.order.tax.value);
  assert.equal(p.order.shipping, undefined);
  assert.equal(p.order.expiration.timestamp, '1800000000');
});

test('delivery fee goes in shipping and the totals still add up', () => {
  const p = (buildOrderDetails({ ...base, deliveryFee: 20, total: 620 }) as any).action.parameters;
  assert.deepEqual(p.order.shipping, { value: 2000, offset: 100, description: 'Delivery' });
  assert.equal(p.total_amount.value, p.order.subtotal.value + p.order.tax.value + p.order.shipping.value);
  assert.throws(() => buildOrderDetails({ ...base, total: 601 }), /total mismatch/);
});

test('reference ids follow Meta rules', () => {
  assert.equal(referenceId('OX1001', 3), 'OX1001-3');
  assert.ok(validReferenceId('OX1001-3'));
  assert.ok(!validReferenceId('OX 1001'));
  assert.ok(!validReferenceId('x'.repeat(36)));
  assert.throws(() => buildOrderDetails({ ...base, referenceId: 'bad id!' }));
});

test('order_status message shape', () => {
  assert.deepEqual(buildOrderStatus('OX1001-1', 'processing', 'Being prepared'), {
    type: 'order_status', body: { text: 'Being prepared' },
    action: { name: 'review_order', parameters: { reference_id: 'OX1001-1', order: { status: 'processing' } } },
  });
});

const status = (over: any = {}) => ({
  id: 'gBGGFlB5YjhvAgnhuF1qIUvCo7A', type: 'payment', status: 'captured', recipient_id: '919876543210',
  payment: { reference_id: 'OX1001-1', amount: { value: 60000, offset: 100 }, currency: 'INR', transaction: { id: 'order_abc', pg_transaction_id: 'pay_abc', type: 'razorpay', status: 'success', created_timestamp: 1, updated_timestamp: 2 } },
  timestamp: '3', ...over,
});

test('payment webhook: captured + success is a payment', () => {
  assert.deepEqual(parsePaymentStatus(status()), {
    eventId: 'wa:gBGGFlB5YjhvAgnhuF1qIUvCo7A:captured', type: 'payment_link.paid', linkId: 'OX1001-1', paymentId: 'pay_abc', amountPaidPaise: 60000,
  });
});

test('payment webhook: failed attempt, pending, and junk', () => {
  const failed = parsePaymentStatus(status({ status: 'pending', payment: { ...status().payment, transaction: { id: 'order_abc', type: 'razorpay', status: 'failed', updated_timestamp: 9, error: { code: 'BAD_REQUEST_ERROR', reason: 'incorrect_pin' } } } }));
  assert.equal(failed?.type, 'payment.failed');
  assert.equal(parsePaymentStatus(status({ status: 'pending', payment: { ...status().payment, transaction: { id: 'o', status: 'pending' } } })), null);
  assert.equal(parsePaymentStatus({ ...status(), type: 'message' }), null);
  assert.equal(parsePaymentStatus(status({ payment: { ...status().payment, reference_id: '../../etc' } })), null);
  // wrong currency or offset -> no trusted amount, so the order layer will refuse it
  assert.equal(parsePaymentStatus(status({ payment: { ...status().payment, currency: 'USD' } }))?.amountPaidPaise, null);
});

test('lookup API outcome', () => {
  assert.deepEqual(lookupOutcome({ payments: [{ reference_id: 'r', status: 'captured', currency: 'INR', amount: { value: 600, offset: 100 }, transactions: [{ id: 'o', status: 'failed' }, { id: 'o', pg_transaction_id: 'pay_1', status: 'success' }] }] }), { status: 'captured', paymentId: 'pay_1', amountPaise: 600 });
  assert.deepEqual(lookupOutcome({ payments: [{ status: 'pending' }] }), { status: 'pending' });
  assert.equal(lookupOutcome({}), null);
});
