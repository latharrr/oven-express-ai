import type { DB } from './db.ts';
import { lastInboundAt, getSession, saveSession } from './db.ts';
import { logEvent, paymentKind, type Order, type PaymentOutcome } from './orders.ts';
import { buildOrderStatus, type OutletAddress, type WaOrderStatus } from './wapay.ts';
import { inWindow, type WhatsApp } from './whatsapp.ts';

export interface Outlet {
  id: string;
  name: string;
  pickup: boolean;
  delivery: { area: string; fee: number; ask: string } | null;
  address?: OutletAddress | null; // needed for WhatsApp in-chat payments (importer_address)
}
export interface NotifyCtx {
  db: DB;
  wa: WhatsApp;
  outlets: Outlet[];
  owner: { phone: string; alertTemplate: string | null; alertTemplateLang: string };
}

export const outletName = (ctx: { outlets: Outlet[] }, id: string) => ctx.outlets.find((o) => o.id === id)?.name ?? 'Oven Xpress';

// Owner alert: approved template if configured (works any time), else plain text (only inside 24h window).
export async function alertOwner(ctx: NotifyCtx, text: string) {
  const { phone, alertTemplate, alertTemplateLang } = ctx.owner;
  try {
    if (alertTemplate) await ctx.wa.sendTemplate(phone, alertTemplate, alertTemplateLang, [text.replace(/\s+/g, ' ').slice(0, 900)]);
    else await ctx.wa.sendText(phone, text);
  } catch (err) {
    console.error('owner alert failed', err);
  }
}

const statusText = (ctx: NotifyCtx, o: Order): string | null => {
  switch (o.status) {
    case 'paid':
      return `Payment received ✅ Order *${o.number}* is being prepared.`;
    case 'ready':
      return `Order *${o.number}* is ready for pickup at ${outletName(ctx, o.outlet_id)} 🍕`;
    case 'out_for_delivery':
      return `Order *${o.number}* is out for delivery to ${o.address} 🛵`;
    case 'delivered':
      return `Order *${o.number}* delivered. Enjoy your food! Say hi any time to order again.`;
    case 'cancelled':
      return `Order *${o.number}* was cancelled${o.cancel_reason ? `: ${o.cancel_reason}` : ''}.${o.paid_at ? ' Your refund will be processed by Oven Xpress.' : ''}`;
    case 'expired':
      return `The payment link for order *${o.number}* expired. Tap below for a new one.`;
    default:
      return null;
  }
};

export async function notifyStatus(ctx: NotifyCtx, o: Order) {
  const text = statusText(ctx, o);
  if (!text) return;
  if (!inWindow(lastInboundAt(ctx.db, o.phone))) {
    logEvent(ctx.db, o.id, 'notify_skipped', { status: o.status, why: 'outside 24h window' });
    return;
  }
  try {
    if (o.status === 'expired') {
      await ctx.wa.sendButtons(o.phone, text, [
        { id: `newlink:${o.id}`, title: 'New payment link' },
        { id: `cancelorder:${o.id}`, title: 'Cancel order' },
      ]);
    } else await ctx.wa.sendText(o.phone, text);
    logEvent(ctx.db, o.id, 'notified', { status: o.status });
  } catch (err) {
    logEvent(ctx.db, o.id, 'notify_failed', { status: o.status, error: String(err) });
  }
  // Paid in WhatsApp: keep the in-chat order card in step (Meta wants order_status for order updates).
  const waStatus: Partial<Record<Order['status'], WaOrderStatus>> = { paid: 'processing', delivered: 'completed' };
  const next = waStatus[o.status];
  if (next && o.paid_at && paymentKind(ctx.db, o.payment_link_id) === 'wa') {
    await ctx.wa
      .sendInteractive(o.phone, buildOrderStatus(o.payment_link_id!, next, text))
      .catch((err) => logEvent(ctx.db, o.id, 'order_status_failed', { status: next, error: String(err) }));
  }
}

export async function paymentFailed(ctx: NotifyCtx, o: Order) {
  if (!inWindow(lastInboundAt(ctx.db, o.phone))) return logEvent(ctx.db, o.id, 'notify_skipped', { status: 'payment_failed' });
  const how = o.payment_link_url ? `open the link again:\n${o.payment_link_url}` : 'tap *Review and pay* in the order message again';
  await ctx.wa
    .sendButtons(o.phone, `Payment for order *${o.number}* didn't go through. Nothing was charged. To try again, ${how}, or pay by link.`, [
      { id: `paylink:${o.id}`, title: 'Pay by link' },
      { id: `cancelorder:${o.id}`, title: 'Cancel order' },
    ])
    .catch((err) => logEvent(ctx.db, o.id, 'notify_failed', { status: 'payment_failed', error: String(err) }));
}

export async function afterPayment(ctx: NotifyCtx, outcome: PaymentOutcome, o: Order | null) {
  if (!o) return;
  if (outcome === 'paid') {
    const s = getSession<any>(ctx.db, o.phone, null);
    if (s?.orderId === o.id) saveSession(ctx.db, o.phone, { ...s, step: 'ordering', orderId: null });
    await notifyStatus(ctx, o);
    const items = (JSON.parse(o.items) as { qty: number; label: string }[]).map((l) => `${l.qty}× ${l.label}`).join(', ');
    const where = o.mode === 'delivery' ? `Delivery: ${o.address}` : 'Pickup';
    await alertOwner(ctx, `New paid order ${o.number} ₹${o.total} | ${o.name} +${o.phone} | ${where} | ${items}`);
  } else if (outcome === 'expired') {
    await notifyStatus(ctx, o);
  } else if (outcome === 'failed') {
    await paymentFailed(ctx, o);
  } else if (outcome === 'paid_twice' || outcome === 'paid_after_cancel' || outcome === 'amount_mismatch') {
    await alertOwner(ctx, `Check payment for ${o.number} (+${o.phone}): ${outcome.replace(/_/g, ' ')}. A refund may be needed.`);
  }
}
