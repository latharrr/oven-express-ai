import type { DB } from './db.ts';
import { claimEvent } from './db.ts';

export const STATUSES = ['placed', 'awaiting_payment', 'paid', 'preparing', 'ready', 'out_for_delivery', 'delivered', 'cancelled', 'expired'] as const;
export type Status = (typeof STATUSES)[number];

const NEXT: Record<Status, Status[]> = {
  placed: ['awaiting_payment', 'cancelled'],
  awaiting_payment: ['paid', 'expired', 'cancelled'],
  expired: ['awaiting_payment', 'paid', 'cancelled'], // a late webhook can still mark a real payment
  paid: ['preparing', 'ready', 'out_for_delivery', 'cancelled'],
  preparing: ['ready', 'out_for_delivery', 'cancelled'],
  ready: ['delivered', 'cancelled'],
  out_for_delivery: ['delivered', 'cancelled'],
  delivered: [],
  cancelled: [],
};
// The owner never sets paid: only a verified Razorpay webhook does.
export const OWNER_STATUSES: Status[] = ['preparing', 'ready', 'out_for_delivery', 'delivered', 'cancelled'];

export interface Order {
  id: number;
  number: string;
  phone: string;
  name: string;
  outlet_id: string;
  mode: 'pickup' | 'delivery';
  address: string | null;
  items: string;
  subtotal: number;
  delivery_fee: number;
  total: number;
  status: Status;
  payment_link_id: string | null;
  payment_link_url: string | null;
  expires_at: number | null;
  paid_at: number | null;
  payment_id: string | null;
  cancel_reason: string | null;
  created_at: number;
  updated_at: number;
}

export function canMove(order: Pick<Order, 'status' | 'mode'>, to: Status): boolean {
  if (!NEXT[order.status].includes(to)) return false;
  if (to === 'ready' && order.mode !== 'pickup') return false;
  if (to === 'out_for_delivery' && order.mode !== 'delivery') return false;
  return true;
}

export const logEvent = (db: DB, orderId: number, type: string, data?: unknown) =>
  db.prepare('INSERT INTO order_events (order_id, type, data, at) VALUES (?, ?, ?, ?)').run(orderId, type, data === undefined ? null : JSON.stringify(data), Date.now());

export const getOrder = (db: DB, id: number) => db.prepare('SELECT * FROM orders WHERE id = ?').get(id) as Order | undefined;

export const listOrders = (db: DB, limit = 100) => db.prepare('SELECT * FROM orders ORDER BY id DESC LIMIT ?').all(limit) as Order[];

export const activeOrderFor = (db: DB, phone: string) =>
  db.prepare(`SELECT * FROM orders WHERE phone = ? AND status NOT IN ('delivered','cancelled') ORDER BY id DESC LIMIT 1`).get(phone) as Order | undefined;

export interface NewOrder {
  phone: string;
  name: string;
  outletId: string;
  mode: 'pickup' | 'delivery';
  address: string | null;
  lines: unknown[];
  subtotal: number;
  deliveryFee: number;
  total: number;
}

export function createOrder(db: DB, o: NewOrder): Order {
  return db.transaction(() => {
    const now = Date.now();
    const { lastInsertRowid } = db
      .prepare(`INSERT INTO orders (phone, name, outlet_id, mode, address, items, subtotal, delivery_fee, total, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'placed', ?, ?)`)
      .run(o.phone, o.name, o.outletId, o.mode, o.address, JSON.stringify(o.lines), o.subtotal, o.deliveryFee, o.total, now, now);
    const id = Number(lastInsertRowid);
    db.prepare('UPDATE orders SET number = ? WHERE id = ?').run(`OX${1000 + id}`, id);
    logEvent(db, id, 'placed', { total: o.total });
    return getOrder(db, id)!;
  })();
}

// Atomic guarded move: returns the updated order, or null if the move is not allowed.
export function transition(db: DB, id: number, to: Status, by: string, patch: Partial<Order> = {}): Order | null {
  return db.transaction(() => {
    const cur = getOrder(db, id);
    if (!cur || !canMove(cur, to)) return null;
    const fields = { ...patch, status: to, updated_at: Date.now() };
    const sets = Object.keys(fields).map((k) => `${k} = @${k}`).join(', ');
    const res = db.prepare(`UPDATE orders SET ${sets} WHERE id = @id AND status = @from`).run({ ...fields, id, from: cur.status });
    if (res.changes !== 1) return null;
    logEvent(db, id, to, { by, from: cur.status, ...patch });
    return getOrder(db, id)!;
  })();
}

export type PaymentKind = 'link' | 'wa'; // Razorpay payment link, or WhatsApp in-chat order_details

// Records a payment request (link id or WhatsApp reference id) as the order's current one.
// From placed/expired this moves the order to awaiting_payment; from awaiting_payment it swaps the
// current request (a retry), and the older one still counts if it gets paid.
export function attachPaymentLink(
  db: DB,
  orderId: number,
  link: { id: string; url: string | null; amountPaise: number; expiresAt: number; kind?: PaymentKind },
): Order | null {
  return db.transaction(() => {
    const kind = link.kind ?? 'link';
    const patch = { payment_link_id: link.id, payment_link_url: link.url, expires_at: link.expiresAt };
    const cur = getOrder(db, orderId);
    if (!cur) return null;
    let order: Order | null;
    if (cur.status === 'awaiting_payment') {
      db.prepare("UPDATE orders SET payment_link_id = @payment_link_id, payment_link_url = @payment_link_url, expires_at = @expires_at, updated_at = @now WHERE id = @id AND status = 'awaiting_payment'")
        .run({ ...patch, now: Date.now(), id: orderId });
      logEvent(db, orderId, 'payment_request', { kind, id: link.id });
      order = getOrder(db, orderId)!;
    } else order = transition(db, orderId, 'awaiting_payment', 'system', patch);
    if (order) db.prepare('INSERT INTO payment_links (id, order_id, amount_paise, kind, created_at) VALUES (?, ?, ?, ?, ?)').run(link.id, orderId, link.amountPaise, kind, Date.now());
    return order;
  })();
}

export const paymentKind = (db: DB, id: string | null) =>
  id ? ((db.prepare('SELECT kind FROM payment_links WHERE id = ?').get(id) as { kind: PaymentKind } | undefined)?.kind ?? null) : null;

export const paymentAttempts = (db: DB, orderId: number) =>
  (db.prepare('SELECT COUNT(*) n FROM payment_links WHERE order_id = ?').get(orderId) as { n: number }).n;

export type PaymentOutcome = 'paid' | 'expired' | 'failed' | 'duplicate_event' | 'already_paid' | 'paid_twice' | 'paid_after_cancel' | 'amount_mismatch' | 'unknown_link' | 'ignored';

export interface PaymentEvent {
  eventId: string;
  type: 'payment_link.paid' | 'payment_link.expired' | 'payment.failed' | string;
  linkId: string;
  paymentId?: string | null;
  amountPaidPaise?: number | null;
  source?: 'razorpay' | 'whatsapp' | 'sweep';
  phone?: string | null; // customer phone from the WhatsApp payment webhook, checked against the order
}

// Runs once per event id (Razorpay webhook, WhatsApp payment webhook, or the sweeper).
// Whichever signal arrives first marks the order paid; later ones are no-ops or owner alerts. Only a verified, matching payment moves an order to paid.
export function applyPaymentEvent(db: DB, ev: PaymentEvent): { outcome: PaymentOutcome; order: Order | null } {
  return db.transaction(() => {
    if (!claimEvent(db, ev.source ?? 'razorpay', ev.eventId)) return { outcome: 'duplicate_event' as const, order: null };
    const link = db.prepare('SELECT * FROM payment_links WHERE id = ?').get(ev.linkId) as { order_id: number; amount_paise: number } | undefined;
    if (!link) return { outcome: 'unknown_link' as const, order: null };
    const order = getOrder(db, link.order_id)!;
    const current = order.payment_link_id === ev.linkId;
    if (ev.phone && ev.phone !== order.phone) {
      logEvent(db, order.id, 'payment_phone_mismatch', { ref: ev.linkId });
      return { outcome: 'unknown_link' as const, order: null };
    }

    if (ev.type === 'payment_link.expired') {
      if (!current || order.status !== 'awaiting_payment') return { outcome: 'ignored' as const, order };
      return { outcome: 'expired' as const, order: transition(db, order.id, 'expired', 'razorpay') };
    }
    if (ev.type === 'payment.failed') {
      if (!current || order.status !== 'awaiting_payment') return { outcome: 'ignored' as const, order };
      logEvent(db, order.id, 'payment_failed', { ref: ev.linkId });
      return { outcome: 'failed' as const, order };
    }
    if (ev.type !== 'payment_link.paid') return { outcome: 'ignored' as const, order };

    if (ev.amountPaidPaise !== link.amount_paise) {
      logEvent(db, order.id, 'amount_mismatch', ev);
      return { outcome: 'amount_mismatch' as const, order };
    }
    if (order.status === 'cancelled') {
      logEvent(db, order.id, 'paid_after_cancel', ev);
      return { outcome: 'paid_after_cancel' as const, order };
    }
    if (order.paid_at) {
      if (order.payment_id === ev.paymentId) return { outcome: 'already_paid' as const, order };
      logEvent(db, order.id, 'paid_twice', ev); // customer paid an old and a new link: owner must refund one
      return { outcome: 'paid_twice' as const, order };
    }
    // An old link paid after a new one was issued still counts: money arrived for this exact amount.
    const paid = transition(db, order.id, 'paid', 'razorpay', {
      paid_at: Date.now(),
      payment_id: ev.paymentId ?? null,
      ...(current ? {} : { payment_link_id: ev.linkId }),
    });
    return paid ? { outcome: 'paid' as const, order: paid } : { outcome: 'ignored' as const, order };
  })();
}
