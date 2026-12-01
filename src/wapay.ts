// WhatsApp Payments API (India), payment gateway mode with Razorpay.
// Shapes follow Meta's "payments-in/pg" docs: order_details (review_and_pay), payment status webhooks,
// order_status (review_order) and the payment lookup API.
import { clip } from './whatsapp.ts';

export interface OutletAddress {
  address_line1: string;
  address_line2?: string;
  city: string;
  zone_code: string; // state code, e.g. "PB"
  postal_code: string; // 6 digits
  country_code: 'IN';
}

export interface PricedLine {
  label: string;
  unit: number;
  qty: number;
  amount: number;
}

const inr = (rupees: number) => ({ value: Math.round(rupees * 100), offset: 100 });

// Meta: 1-35 chars of letters, digits, "_", "-", "."; unique per order_details message.
export const referenceId = (orderNumber: string, attempt: number) => `${orderNumber}-${attempt}`;
export const validReferenceId = (s: string) => /^[A-Za-z0-9_.-]{1,35}$/.test(s);

export function buildOrderDetails(input: {
  referenceId: string;
  configName: string;
  orderId: number;
  orderNumber: string;
  outletName: string;
  importer: OutletAddress;
  lines: PricedLine[];
  subtotal: number;
  deliveryFee: number;
  total: number;
  expiresAt: number; // unix seconds, at least 300 s ahead
}) {
  if (!validReferenceId(input.referenceId)) throw new Error('bad reference id');
  if (input.subtotal + input.deliveryFee !== input.total) throw new Error('total mismatch');
  return {
    type: 'order_details',
    body: { text: clip(`Order ${input.orderNumber} from ${input.outletName}. Tap Review and pay to pay ₹${input.total} right here in WhatsApp.`, 1024) },
    footer: { text: clip(input.outletName, 60) },
    action: {
      name: 'review_and_pay',
      parameters: {
        reference_id: input.referenceId,
        type: 'physical-goods',
        payment_settings: [
          {
            type: 'payment_gateway',
            payment_gateway: {
              type: 'razorpay',
              configuration_name: input.configName,
              razorpay: { receipt: clip(input.referenceId, 40), notes: { order_id: String(input.orderId), order_number: input.orderNumber } },
            },
          },
        ],
        currency: 'INR',
        total_amount: inr(input.total),
        order: {
          status: 'pending',
          items: input.lines.map((l) => ({
            name: clip(l.label, 60),
            amount: inr(l.unit),
            quantity: l.qty,
            country_of_origin: 'India',
            importer_name: clip(input.outletName, 60),
            importer_address: input.importer,
          })),
          subtotal: inr(input.subtotal),
          tax: { ...inr(0), description: 'Included in prices' }, // menu prices are tax-inclusive
          ...(input.deliveryFee ? { shipping: { ...inr(input.deliveryFee), description: 'Delivery' } } : {}),
          expiration: { timestamp: String(input.expiresAt), description: 'Payment window closed. Ask the bot for a new one.' },
        },
      },
    },
  };
}

export type WaOrderStatus = 'processing' | 'completed' | 'canceled';

export const buildOrderStatus = (referenceId: string, status: WaOrderStatus, text: string, description?: string) => ({
  type: 'order_status',
  body: { text: clip(text, 1024) },
  action: {
    name: 'review_order',
    parameters: { reference_id: referenceId, order: { status, ...(description ? { description: clip(description, 120) } : {}) } },
  },
});

export interface WaPaymentSignal {
  eventId: string;
  type: 'payment_link.paid' | 'payment.failed';
  linkId: string; // our reference_id
  paymentId: string | null;
  amountPaidPaise: number | null;
}

// statuses[] entry with type "payment" -> our payment event, or null if it is not final news.
export function parsePaymentStatus(st: any): WaPaymentSignal | null {
  if (st?.type !== 'payment') return null;
  const p = st.payment;
  const ref = p?.reference_id;
  if (typeof ref !== 'string' || !validReferenceId(ref) || typeof st.id !== 'string') return null;
  const tx = p.transaction ?? {};
  const amount = p.currency === 'INR' && p.amount?.offset === 100 && Number.isInteger(p.amount?.value) ? p.amount.value : null;
  const paymentId = typeof tx.pg_transaction_id === 'string' ? tx.pg_transaction_id : typeof tx.id === 'string' ? tx.id : null;
  if (st.status === 'captured' && tx.status === 'success') {
    return { eventId: `wa:${st.id}:captured`, type: 'payment_link.paid', linkId: ref, paymentId, amountPaidPaise: amount };
  }
  if (tx.status === 'failed') {
    return { eventId: `wa:${st.id}:failed:${tx.id ?? ''}:${tx.updated_timestamp ?? ''}`, type: 'payment.failed', linkId: ref, paymentId, amountPaidPaise: null };
  }
  return null; // pending: the customer is still paying
}

// Lookup API response -> what the sweeper should do.
export function lookupOutcome(res: any): { status: 'captured'; paymentId: string | null; amountPaise: number | null } | { status: 'pending' } | null {
  const p = res?.payments?.[0];
  if (!p) return null;
  if (p.status === 'captured') {
    const tx = (p.transactions ?? []).find((t: any) => t.status === 'success');
    const amount = p.currency === 'INR' && p.amount?.offset === 100 ? p.amount.value : null;
    return { status: 'captured', paymentId: tx?.pg_transaction_id ?? tx?.id ?? null, amountPaise: amount };
  }
  return p.status === 'pending' ? { status: 'pending' } : null;
}
