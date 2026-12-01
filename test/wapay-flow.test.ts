import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { loadConfig } from '../src/config.ts';
import { openDb, touchCustomer } from '../src/db.ts';
import { loadMenu } from '../src/menu.ts';
import { createListPresenter } from '../src/presenter.ts';
import { buildApp, sweepOnce } from '../src/server.ts';
import { handleInbound, type BotCtx } from '../src/bot.ts';
import { getOrder, paymentKind } from '../src/orders.ts';
import { hashPassword } from '../src/auth.ts';
import type { WhatsApp } from '../src/whatsapp.ts';

const PHONE = '919876543210';
const OWNER = '910000000000';
const env = {
  WA_TOKEN: 't', WA_PHONE_NUMBER_ID: '123', WA_APP_SECRET: 'appsecret', WA_VERIFY_TOKEN: 'v', WA_PAYMENT_CONFIG: 'oven-razorpay',
  OWNER_PHONE: OWNER, OWNER_PASSWORD_HASH: hashPassword('owner-password-1'), SESSION_SECRET: 'x'.repeat(40),
  RAZORPAY_KEY_ID: 'rzp_test_abc', RAZORPAY_KEY_SECRET: 's', RAZORPAY_WEBHOOK_SECRET: 'whsec', ANTHROPIC_API_KEY: 'k', OPEN_HOURS: '24h',
};
const address = { address_line1: 'Shop 1', city: 'Phagwara', zone_code: 'PB', postal_code: '144411', country_code: 'IN' };
const hmac = (secret: string, body: string) => createHmac('sha256', secret).update(body).digest('hex');
const tick = () => new Promise((r) => setTimeout(r, 20));

function setup(opts: { config?: string | null; address?: object | null; interactiveFails?: boolean; lookup?: unknown } = {}) {
  const cfg = loadConfig(env);
  const db = openDb(':memory:');
  const menu = loadMenu();
  const sent: { to: string; kind: string; body: string; ids: string[]; interactive?: any }[] = [];
  const wa: WhatsApp = {
    sendText: async (to, body) => void sent.push({ to, kind: 'text', body, ids: [] }),
    sendButtons: async (to, body, b) => void sent.push({ to, kind: 'buttons', body, ids: b.map((x) => x.id) }),
    sendList: async (to, body) => void sent.push({ to, kind: 'list', body, ids: [] }),
    sendTemplate: async (to, name) => void sent.push({ to, kind: 'template', body: name, ids: [] }),
    sendInteractive: async (to, interactive: any) => {
      if (opts.interactiveFails && interactive.type === 'order_details') throw new Error('(#131009) Parameter value is not valid');
      sent.push({ to, kind: interactive.type, body: interactive.body?.text ?? '', ids: [], interactive });
    },
    lookupPayment: async () => opts.lookup ?? {},
  };
  const links: any[] = [];
  const outlets = JSON.parse(readFileSync('data/outlets.json', 'utf8')).map((o: any) => ({ ...o, address: opts.address === undefined ? address : opts.address }));
  const ctx: BotCtx = {
    db, menu, wa, outlets, owner: cfg.owner,
    presenter: createListPresenter(wa, menu, () => new Set()),
    nlu: async () => null,
    payments: {
      createLink: async (i) => (links.push(i), { id: `plink_${links.length}`, url: `https://rzp.io/l/${links.length}`, status: 'created' }),
      fetchLink: async (id) => ({ id, url: '', status: 'created' }),
      cancelLink: async (id) => ({ id, url: '', status: 'cancelled' }),
    },
    waPaymentConfig: opts.config === undefined ? 'oven-razorpay' : opts.config,
    linkMinutes: 20, openHours: '24h', timeZone: 'Asia/Kolkata',
  };
  const app = buildApp(cfg, ctx);
  const tap = async (id: string) => (touchCustomer(db, PHONE), await handleInbound(ctx, PHONE, { kind: 'reply', id }), sent.at(-1)!);
  const say = async (text: string) => (touchCustomer(db, PHONE), await handleInbound(ctx, PHONE, { kind: 'text', text }), sent.at(-1)!);
  const order = async () => {
    await say('hi');
    await tap('o:bh11');
    await tap('i:krushers.oreo_krusher');
    await tap('checkout');
    await say('Asha');
    await tap('mode:pickup');
    return tap('confirm');
  };
  const metaPost = (statuses: unknown[]) => {
    const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: '123' }, statuses } }] }] });
    return app.inject({ method: 'POST', url: '/webhooks/whatsapp', payload: body, headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${hmac('appsecret', body)}` } });
  };
  const razorpayPost = (linkId: string, paymentId: string, eventId: string, amount = 10000) => {
    const body = JSON.stringify({ event: 'payment_link.paid', payload: { payment_link: { entity: { id: linkId, amount_paid: amount } }, payment: { entity: { id: paymentId } } } });
    return app.inject({ method: 'POST', url: '/webhooks/razorpay', payload: body, headers: { 'content-type': 'application/json', 'x-razorpay-signature': hmac('whsec', body), 'x-razorpay-event-id': eventId } });
  };
  return { db, sent, links, ctx, app, tap, say, order, metaPost, razorpayPost };
}

const payStatus = (over: { id?: string; status?: string; tx?: object; ref?: string; value?: number; to?: string } = {}) => ({
  id: over.id ?? 'wh_1', type: 'payment', status: over.status ?? 'captured', recipient_id: over.to ?? PHONE, timestamp: '1',
  payment: {
    reference_id: over.ref ?? 'OX1001-1', currency: 'INR', amount: { value: over.value ?? 10000, offset: 100 },
    transaction: { id: 'order_1', pg_transaction_id: 'pay_wa_1', type: 'razorpay', status: 'success', created_timestamp: 1, updated_timestamp: 2, ...over.tx },
  },
});

test('confirm sends an in-chat order_details instead of a link', async () => {
  const h = setup();
  const m = await h.order();
  assert.equal(m.kind, 'order_details');
  assert.equal(m.interactive.action.parameters.reference_id, 'OX1001-1');
  assert.equal(m.interactive.action.parameters.total_amount.value, 10000);
  assert.equal(m.interactive.action.parameters.payment_settings[0].payment_gateway.configuration_name, 'oven-razorpay');
  assert.equal(h.links.length, 0);
  const o = getOrder(h.db, 1)!;
  assert.equal(o.status, 'awaiting_payment');
  assert.equal(paymentKind(h.db, o.payment_link_id), 'wa');
  // A message while waiting points back to the order card, with a link option.
  const r = await h.say('paid?');
  assert.match(r.body, /Review and pay/);
  assert.deepEqual(r.ids, ['paylink:1', 'cancelorder:1']);
});

test('success webhook marks paid once, sends the usual confirmation, order_status and owner alert', async () => {
  const h = setup();
  await h.order();
  const before = h.sent.length;
  assert.equal((await h.metaPost([payStatus()])).statusCode, 200);
  assert.equal((await h.metaPost([payStatus()])).statusCode, 200); // Meta retry
  await tick();
  const out = h.sent.slice(before);
  assert.equal(getOrder(h.db, 1)!.status, 'paid');
  assert.equal(getOrder(h.db, 1)!.payment_id, 'pay_wa_1');
  assert.equal(out.filter((s) => s.kind === 'text' && /being prepared/.test(s.body)).length, 1);
  assert.equal(out.filter((s) => s.kind === 'order_status').length, 1);
  assert.equal(out.find((s) => s.kind === 'order_status')!.interactive.action.parameters.order.status, 'processing');
  assert.equal(out.filter((s) => s.to === OWNER).length, 1);
  const paidEvents = h.db.prepare("SELECT COUNT(*) n FROM order_events WHERE type = 'paid'").get() as { n: number };
  assert.equal(paidEvents.n, 1);
});

test('failed payment keeps the order open and sends one short retry message', async () => {
  const h = setup();
  await h.order();
  const failed = payStatus({ status: 'pending', tx: { status: 'failed', updated_timestamp: 5, error: { code: 'BAD_REQUEST_ERROR', reason: 'incorrect_pin' } } });
  await h.metaPost([failed]);
  await h.metaPost([failed]); // duplicate
  await tick();
  const retries = h.sent.filter((s) => /didn't go through/.test(s.body));
  assert.equal(retries.length, 1);
  assert.deepEqual(retries[0].ids, ['paylink:1', 'cancelorder:1']);
  assert.equal(getOrder(h.db, 1)!.status, 'awaiting_payment');
  // then they pay on the second try
  await h.metaPost([payStatus({ id: 'wh_2' })]);
  await tick();
  assert.equal(getOrder(h.db, 1)!.status, 'paid');
});

test('"Pay by link" while in-chat pay is open; whichever paid first wins, the other alerts the owner', async () => {
  const h = setup();
  await h.order();
  const m = await h.tap('paylink:1');
  assert.match(m.body, /https:\/\/rzp\.io\/l\/1/);
  assert.equal(h.links[0].referenceId, 'OX1001-2');
  assert.equal(getOrder(h.db, 1)!.payment_link_id, 'plink_1');
  // Razorpay link paid first...
  assert.equal((await h.razorpayPost('plink_1', 'pay_link_1', 'evt_1')).statusCode, 200);
  await tick();
  assert.equal(getOrder(h.db, 1)!.status, 'paid');
  // ...then the old in-chat request also gets paid: not confirmed again, owner told to refund one.
  await h.metaPost([payStatus()]);
  await tick();
  const paidEvents = h.db.prepare("SELECT COUNT(*) n FROM order_events WHERE type = 'paid'").get() as { n: number };
  assert.equal(paidEvents.n, 1);
  assert.ok(h.sent.some((s) => s.to === OWNER && /paid twice/.test(s.body)));
  assert.equal(h.sent.filter((s) => /being prepared/.test(s.body)).length, 1);
});

test('fallback to a Razorpay link: send fails, config empty, or outlet address missing', async () => {
  for (const opts of [{ interactiveFails: true }, { config: null }, { address: null }]) {
    const h = setup(opts);
    const m = await h.order();
    assert.match(m.body, /Pay \*₹100\* by UPI here/, JSON.stringify(opts));
    assert.equal(h.links.length, 1);
    assert.equal(paymentKind(h.db, getOrder(h.db, 1)!.payment_link_id), 'link');
  }
  const h = setup({ interactiveFails: true });
  await h.order();
  assert.ok(h.db.prepare("SELECT 1 FROM order_events WHERE type = 'order_details_failed'").get());
});

test('webhooks that do not match a real pending order never confirm', async () => {
  const h = setup();
  await h.order();
  await h.metaPost([payStatus({ to: '919999999999' })]); // someone else's phone
  await h.metaPost([payStatus({ id: 'wh_2', ref: 'OX9999-1' })]); // unknown reference
  await h.metaPost([payStatus({ id: 'wh_3', value: 1 })]); // wrong amount
  await tick();
  assert.equal(getOrder(h.db, 1)!.status, 'awaiting_payment');
  const bad = await h.app.inject({ method: 'POST', url: '/webhooks/whatsapp', payload: '{"entry":[]}', headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) } });
  assert.equal(bad.statusCode, 401);
});

test('sweeper uses the lookup API when the webhook never came', async () => {
  const h = setup({ lookup: { payments: [{ reference_id: 'OX1001-1', status: 'captured', currency: 'INR', amount: { value: 10000, offset: 100 }, transactions: [{ id: 'order_1', pg_transaction_id: 'pay_wa_9', status: 'success' }] }] } });
  await h.order();
  h.db.prepare('UPDATE orders SET expires_at = 0').run();
  await sweepOnce(h.ctx, console);
  assert.equal(getOrder(h.db, 1)!.status, 'paid');
  assert.equal(getOrder(h.db, 1)!.payment_id, 'pay_wa_9');

  const p = setup({ lookup: { payments: [{ reference_id: 'OX1001-1', status: 'pending' }] } });
  await p.order();
  p.db.prepare('UPDATE orders SET expires_at = 0').run();
  await sweepOnce(p.ctx, console);
  assert.equal(getOrder(p.db, 1)!.status, 'expired');
  assert.ok(p.sent.some((s) => /expired/.test(s.body)));
});
