import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { createOrder, transition, attachPaymentLink, applyPaymentEvent, canMove, getOrder, OWNER_STATUSES } from '../src/orders.ts';

function setup(mode: 'pickup' | 'delivery' = 'pickup') {
  const db = openDb(':memory:');
  const order = createOrder(db, {
    phone: '919999999999', name: 'Asha', outletId: 'bh11', mode, address: mode === 'delivery' ? 'Room 101' : null,
    lines: [], subtotal: 600, deliveryFee: 0, total: 600,
  });
  attachPaymentLink(db, order.id, { id: 'plink_1', url: 'https://rzp.io/x', amountPaise: 60000, expiresAt: Date.now() + 1200_000 });
  return { db, id: order.id };
}
const paid = (eventId: string, linkId = 'plink_1', amount = 60000, paymentId = 'pay_1') =>
  ({ eventId, type: 'payment_link.paid', linkId, paymentId, amountPaidPaise: amount });

test('order numbers and starting state', () => {
  const { db, id } = setup();
  const o = getOrder(db, id)!;
  assert.equal(o.number, `OX${1000 + id}`);
  assert.equal(o.status, 'awaiting_payment');
});

test('owner cannot mark unpaid orders as preparing, and never sets paid', () => {
  const { db, id } = setup();
  assert.equal(transition(db, id, 'preparing', 'owner'), null);
  assert.ok(!OWNER_STATUSES.includes('paid'));
});

test('paid webhook moves order to paid exactly once', () => {
  const { db, id } = setup();
  assert.equal(applyPaymentEvent(db, paid('evt_1')).outcome, 'paid');
  assert.equal(applyPaymentEvent(db, paid('evt_1')).outcome, 'duplicate_event');
  assert.equal(applyPaymentEvent(db, paid('evt_2')).outcome, 'already_paid');
  const events = db.prepare("SELECT COUNT(*) n FROM order_events WHERE order_id = ? AND type = 'paid'").get(id) as { n: number };
  assert.equal(events.n, 1);
  assert.equal(getOrder(db, id)!.status, 'paid');
});

test('wrong amount or unknown link never confirms', () => {
  const { db, id } = setup();
  assert.equal(applyPaymentEvent(db, paid('evt_1', 'plink_1', 100)).outcome, 'amount_mismatch');
  assert.equal(applyPaymentEvent(db, paid('evt_2', 'plink_nope')).outcome, 'unknown_link');
  assert.equal(getOrder(db, id)!.status, 'awaiting_payment');
});

test('expiry, new link, and a late payment on the old link', () => {
  const { db, id } = setup();
  assert.equal(applyPaymentEvent(db, { eventId: 'e1', type: 'payment_link.expired', linkId: 'plink_1' }).outcome, 'expired');
  assert.equal(applyPaymentEvent(db, { eventId: 'e1', type: 'payment_link.expired', linkId: 'plink_1' }).outcome, 'duplicate_event');
  assert.ok(attachPaymentLink(db, id, { id: 'plink_2', url: 'u', amountPaise: 60000, expiresAt: Date.now() + 1200_000 }));
  // old link expiry arriving again does nothing to the new attempt
  assert.equal(applyPaymentEvent(db, { eventId: 'e2', type: 'payment_link.expired', linkId: 'plink_1' }).outcome, 'ignored');
  assert.equal(applyPaymentEvent(db, paid('e3', 'plink_2', 60000, 'pay_2')).outcome, 'paid');
  assert.equal(applyPaymentEvent(db, paid('e4', 'plink_1', 60000, 'pay_1')).outcome, 'paid_twice');
});

test('payment after cancel is flagged, not confirmed', () => {
  const { db, id } = setup();
  assert.ok(transition(db, id, 'cancelled', 'owner', { cancel_reason: 'closed early' }));
  assert.equal(applyPaymentEvent(db, paid('e1')).outcome, 'paid_after_cancel');
  assert.equal(getOrder(db, id)!.status, 'cancelled');
});

test('pickup and delivery have their own paths', () => {
  assert.ok(canMove({ status: 'preparing', mode: 'pickup' }, 'ready'));
  assert.ok(!canMove({ status: 'preparing', mode: 'pickup' }, 'out_for_delivery'));
  assert.ok(canMove({ status: 'preparing', mode: 'delivery' }, 'out_for_delivery'));
  assert.ok(!canMove({ status: 'preparing', mode: 'delivery' }, 'ready'));
  assert.ok(!canMove({ status: 'delivered', mode: 'pickup' }, 'cancelled'));

  const { db, id } = setup('delivery');
  applyPaymentEvent(db, paid('e1'));
  for (const s of ['preparing', 'out_for_delivery', 'delivered'] as const) assert.ok(transition(db, id, s, 'owner'), s);
  assert.equal(transition(db, id, 'cancelled', 'owner'), null);
});
