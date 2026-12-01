import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { loadConfig } from '../src/config.ts';
import { openDb, touchCustomer } from '../src/db.ts';
import { loadMenu } from '../src/menu.ts';
import { createListPresenter } from '../src/presenter.ts';
import { buildApp } from '../src/server.ts';
import { hashPassword } from '../src/auth.ts';
import { attachPaymentLink, createOrder, getOrder } from '../src/orders.ts';
import type { BotCtx } from '../src/bot.ts';
import type { WhatsApp } from '../src/whatsapp.ts';

const env = {
  WA_TOKEN: 't', WA_PHONE_NUMBER_ID: '123', WA_APP_SECRET: 'appsecret', WA_VERIFY_TOKEN: 'verify',
  OWNER_PHONE: '910000000000', OWNER_PASSWORD_HASH: hashPassword('owner-password-1'), SESSION_SECRET: 'x'.repeat(40),
  RAZORPAY_KEY_ID: 'rzp_test_abc', RAZORPAY_KEY_SECRET: 's', RAZORPAY_WEBHOOK_SECRET: 'whsec', ANTHROPIC_API_KEY: 'k',
  OPEN_HOURS: '24h',
};
const hmac = (secret: string, body: string) => createHmac('sha256', secret).update(body).digest('hex');

function setup() {
  const cfg = loadConfig(env);
  const db = openDb(':memory:');
  const menu = loadMenu();
  const sent: { to: string; body: string }[] = [];
  const wa: WhatsApp = {
    sendText: async (to, body) => void sent.push({ to, body }),
    sendButtons: async (to, body) => void sent.push({ to, body }),
    sendList: async (to, body) => void sent.push({ to, body }),
    sendTemplate: async (to, name) => void sent.push({ to, body: name }),
    sendInteractive: async (to) => void sent.push({ to, body: 'interactive' }),
    lookupPayment: async () => ({}),
  };
  const ctx: BotCtx = {
    db, menu, wa, outlets: JSON.parse(readFileSync('data/outlets.json', 'utf8')), owner: cfg.owner,
    presenter: createListPresenter(wa, menu, () => new Set()), nlu: async () => null,
    payments: { createLink: async () => ({ id: 'plink_1', url: 'u', status: 'created' }), fetchLink: async (id) => ({ id, url: '', status: 'created' }), cancelLink: async (id) => ({ id, url: '', status: 'cancelled' }) },
    waPaymentConfig: null,
    linkMinutes: 20, openHours: '24h', timeZone: 'Asia/Kolkata',
  };
  return { app: buildApp(cfg, ctx), db, sent };
}

test('config refuses live keys in test mode and test keys in live mode', () => {
  assert.throws(() => loadConfig({ ...env, RAZORPAY_KEY_ID: 'rzp_live_x' }), /rzp_test_/);
  assert.throws(() => loadConfig({ ...env, PAYMENTS_LIVE: 'true' }), /rzp_live_/);
  assert.throws(() => loadConfig({ ...env, WA_TOKEN: '' }), /WA_TOKEN/);
});

test('whatsapp webhook: verify handshake, rejects bad signatures, handles a signed message once', async () => {
  const { app, sent } = setup();
  const hs = await app.inject({ url: '/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=verify&hub.challenge=42' });
  assert.equal(hs.body, '42');
  assert.equal((await app.inject({ url: '/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=no&hub.challenge=42' })).statusCode, 403);

  const body = JSON.stringify({ entry: [{ changes: [{ value: { metadata: { phone_number_id: '123' }, messages: [{ from: '919876543210', id: 'wamid.1', type: 'text', text: { body: 'hi' } }] } }] }] });
  const post = (sig: string) => app.inject({ method: 'POST', url: '/webhooks/whatsapp', payload: body, headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig } });
  assert.equal((await post('sha256=' + hmac('wrong', body))).statusCode, 401);
  assert.equal(sent.length, 0);
  assert.equal((await post('sha256=' + hmac('appsecret', body))).statusCode, 200);
  await post('sha256=' + hmac('appsecret', body)); // Meta retry
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sent.length, 1);
  assert.match(sent[0].body, /Which outlet/);
});

test('razorpay webhook: signature checked, paid once, repeat is harmless', async () => {
  const { app, db, sent } = setup();
  const o = createOrder(db, { phone: '919876543210', name: 'Asha', outletId: 'bh11', mode: 'pickup', address: null, lines: [{ qty: 1, label: 'Oreo Krusher', amount: 100 }], subtotal: 100, deliveryFee: 0, total: 100 });
  attachPaymentLink(db, o.id, { id: 'plink_1', url: 'u', amountPaise: 10000, expiresAt: Date.now() + 1e6 });
  touchCustomer(db, '919876543210');
  const body = JSON.stringify({ event: 'payment_link.paid', payload: { payment_link: { entity: { id: 'plink_1', amount_paid: 10000 } }, payment: { entity: { id: 'pay_1', amount: 10000 } } } });
  const post = (sig: string, evt = 'evt_1') => app.inject({ method: 'POST', url: '/webhooks/razorpay', payload: body, headers: { 'content-type': 'application/json', 'x-razorpay-signature': sig, 'x-razorpay-event-id': evt } });

  assert.equal((await post(hmac('nope', body))).statusCode, 401);
  assert.equal(getOrder(db, o.id)!.status, 'awaiting_payment');
  assert.equal((await post(hmac('whsec', body))).statusCode, 200);
  assert.equal((await post(hmac('whsec', body))).statusCode, 200);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(getOrder(db, o.id)!.status, 'paid');
  assert.equal(sent.filter((s) => /being prepared/.test(s.body)).length, 1);
  assert.equal(sent.filter((s) => s.to === '910000000000').length, 1);
});

test('dashboard: login required, rate limited, status change and 24h message rule', async () => {
  const { app, db } = setup();
  assert.equal((await app.inject({ url: '/admin/api/orders' })).statusCode, 401);
  const login = (password: string) => app.inject({ method: 'POST', url: '/admin/login', payload: { password } });
  assert.equal((await login('wrong')).statusCode, 401);
  const ok = await login('owner-password-1');
  assert.equal(ok.statusCode, 200);
  const cookie = ok.headers['set-cookie'] as string;
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  const headers = { cookie: cookie.split(';')[0] };

  const o = createOrder(db, { phone: '919876543210', name: 'Asha', outletId: 'bh11', mode: 'pickup', address: null, lines: [], subtotal: 100, deliveryFee: 0, total: 100 });
  const list = await app.inject({ url: '/admin/api/orders', headers });
  assert.equal(list.json().orders[0].number, o.number);

  const status = (s: string, reason?: string) => app.inject({ method: 'POST', url: `/admin/api/orders/${o.id}/status`, headers, payload: { status: s, reason } });
  assert.equal((await status('preparing')).statusCode, 409); // unpaid
  assert.equal((await status('paid')).statusCode, 400); // owner can't set paid
  assert.equal((await status('cancelled')).statusCode, 400); // reason needed
  assert.equal((await status('cancelled', 'Out of stock')).statusCode, 200);

  const msg = (phone: string) => app.inject({ method: 'POST', url: '/admin/api/message', headers, payload: { phone, text: 'Hello' } });
  assert.equal((await msg('919876543210')).statusCode, 409); // never wrote in
  touchCustomer(db, '919876543210');
  assert.equal((await msg('919876543210')).statusCode, 200);

  const sold = await app.inject({ method: 'POST', url: '/admin/api/menu/krushers.oreo_krusher', headers, payload: { soldOut: true } });
  assert.equal(sold.statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/admin/api/menu/fake.item', headers, payload: { soldOut: true } })).statusCode, 400);

  for (let i = 0; i < 4; i++) await login('wrong');
  assert.equal((await login('owner-password-1')).statusCode, 429);
});
