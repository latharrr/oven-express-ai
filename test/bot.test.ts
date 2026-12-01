import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { openDb, touchCustomer, setSoldOut } from '../src/db.ts';
import { loadMenu } from '../src/menu.ts';
import { createListPresenter } from '../src/presenter.ts';
import { handleInbound, type BotCtx, type Inbound } from '../src/bot.ts';
import { afterPayment } from '../src/notify.ts';
import { applyPaymentEvent, getOrder } from '../src/orders.ts';
import type { Parsed } from '../src/nlu.ts';
import type { WhatsApp } from '../src/whatsapp.ts';

const PHONE = '919876543210';
const OPEN = new Date('2026-12-01T13:00:00+05:30').getTime();

function harness(nluResult: Parsed | null = null) {
  const db = openDb(':memory:');
  const menu = loadMenu();
  const sent: { to: string; kind: string; body: string; ids: string[] }[] = [];
  const wa: WhatsApp = {
    sendText: async (to, body) => void sent.push({ to, kind: 'text', body, ids: [] }),
    sendButtons: async (to, body, b) => void sent.push({ to, kind: 'buttons', body, ids: b.map((x) => x.id) }),
    sendList: async (to, body, _b, sections) => void sent.push({ to, kind: 'list', body, ids: sections.flatMap((s) => s.rows.map((r) => r.id)) }),
    sendTemplate: async (to, name, _l, p) => void sent.push({ to, kind: 'template', body: `${name}:${p.join('|')}`, ids: [] }),
    sendInteractive: async () => { throw new Error('not used'); },
    lookupPayment: async () => ({}),
  };
  const links: any[] = [];
  const cancelled: string[] = [];
  const ctx: BotCtx = {
    db, menu, wa,
    outlets: JSON.parse(readFileSync('data/outlets.json', 'utf8')),
    owner: { phone: '910000000000', alertTemplate: null, alertTemplateLang: 'en' },
    presenter: createListPresenter(wa, menu, () => new Set()),
    nlu: async () => nluResult,
    payments: {
      createLink: async (i) => (links.push(i), { id: `plink_${links.length}`, url: `https://rzp.io/l/${links.length}`, status: 'created' }),
      fetchLink: async (id) => ({ id, url: '', status: 'created' }),
      cancelLink: async (id) => (cancelled.push(id), { id, url: '', status: 'cancelled' }),
    },
    waPaymentConfig: null,
    linkMinutes: 20, openHours: '11:00-23:00', timeZone: 'Asia/Kolkata', now: () => OPEN,
  };
  const say = async (m: Inbound | string) => {
    touchCustomer(db, PHONE);
    await handleInbound(ctx, PHONE, typeof m === 'string' ? { kind: 'text', text: m } : m);
    return sent.at(-1)!;
  };
  const tap = (id: string) => say({ kind: 'reply', id });
  return { db, ctx, sent, links, cancelled, say, tap };
}

const parsed = (p: Partial<Parsed>): Parsed => ({ intent: 'cart', ops: [], item_ids: [], clarify: null, reply: null, hinglish: false, ...p });

test('tap flow: hi → outlet → pizza size → delivery in BH11 → exact payment link', async () => {
  const h = harness();
  let m = await h.say('hi');
  assert.deepEqual(m.ids, ['o:bh11']);
  m = await h.tap('o:bh11');
  assert.equal(m.kind, 'list');
  assert.equal(m.ids.length, 10); // 9 categories + More
  assert.equal(m.ids.at(-1), 'n::1');
  m = await h.tap('n:pizza:0');
  assert.ok(m.ids.includes('i:pizza.margherita'));
  m = await h.tap('i:pizza.margherita');
  assert.deepEqual(m.ids, ['sz:regular', 'sz:family']);
  m = await h.tap('sz:family');
  assert.match(m.body, /1 × Margherita \(Family\) = ₹250/);
  m = await h.tap('checkout');
  assert.match(m.body, /What name/);
  m = await h.say('Asha');
  assert.deepEqual(m.ids, ['mode:pickup', 'mode:delivery']);
  m = await h.tap('mode:delivery');
  assert.match(m.body, /inside BH11/);
  m = await h.say('Room 214');
  assert.match(m.body, /Delivery to Room 214 \(BH11\)/);
  assert.match(m.body, /Total: ₹250/);
  m = await h.tap('confirm');
  assert.match(m.body, /Pay \*₹250\*/);
  assert.match(m.body, /https:\/\/rzp\.io\/l\/1/);
  assert.equal(h.links[0].amountPaise, 25000);
  assert.equal(h.links[0].expireBy, Math.floor(OPEN / 1000) + 1200);
  const order = getOrder(h.db, 1)!;
  assert.equal(order.status, 'awaiting_payment');
  assert.equal(order.total, 250);

  // Until paid, every message reminds about the link.
  m = await h.say('hello?');
  assert.match(m.body, /waiting for payment/);

  // Verified webhook → customer told, owner alerted, chat back to ordering.
  const res = applyPaymentEvent(h.db, { eventId: 'evt_1', type: 'payment_link.paid', linkId: 'plink_1', paymentId: 'pay_1', amountPaidPaise: 25000 });
  await afterPayment(h.ctx, res.outcome, res.order);
  const out = h.sent.slice(-2);
  assert.match(out[0].body, /being prepared/);
  assert.equal(out[1].to, '910000000000');
  assert.match(out[1].body, /New paid order OX1001 ₹250/);
  m = await h.tap('menu');
  assert.equal(m.kind, 'list');
});

test('typed order: "2 margherita family and one oreo krusher" via Claude ops, priced by code', async () => {
  const h = harness(parsed({
    ops: [
      { action: 'add', item_id: 'pizza.margherita', size: 'family', choice: null, qty: 2 },
      { action: 'add', item_id: 'krushers.oreo_krusher', size: null, choice: null, qty: 1 },
      { action: 'add', item_id: 'pizza.made_up_special', size: null, choice: null, qty: 1 },
    ],
  }));
  await h.say('hi');
  await h.tap('o:bh11');
  const m = await h.say('2 margherita family and one oreo krusher');
  assert.match(m.body, /Total: ₹600/);
  assert.doesNotMatch(m.body, /made_up/);
});

test('missing size is asked, and a typed answer works', async () => {
  const h = harness(parsed({ ops: [{ action: 'add', item_id: 'pizza.farmhouse', size: null, choice: null, qty: 2 }] }));
  await h.say('hi');
  await h.tap('o:bh11');
  let m = await h.say('2 farmhouse');
  assert.match(m.body, /which size/);
  m = await h.say('regular');
  assert.match(m.body, /Total: ₹360/);
});

test('combo asks the base and keeps the menu price', async () => {
  const h = harness();
  await h.say('hi');
  await h.tap('o:bh11');
  const id = 'indian.combo_meals.dal_makhni_rice_butter_naan_3_tandoori_butter_roti';
  let m = await h.tap(`i:${id}`);
  assert.equal(m.kind, 'list'); // "3 Tandoori Butter Roti" is too long for a button
  assert.deepEqual(m.ids, ['ch:0', 'ch:1', 'ch:2']);
  m = await h.tap('ch:1');
  assert.match(m.body, /Butter Naan\) = ₹90/);
});

test('first message with an order is kept until the outlet is picked', async () => {
  const h = harness(parsed({ ops: [{ action: 'add', item_id: 'krushers.oreo_krusher', size: null, choice: null, qty: 1 }] }));
  let m = await h.say('one oreo krusher please');
  assert.deepEqual(m.ids, ['o:bh11']);
  m = await h.tap('o:bh11');
  assert.match(m.body, /Total: ₹100/);
});

test('model text with prices is dropped; prices come from the menu', async () => {
  const h = harness(parsed({ intent: 'price', item_ids: ['pizza.margherita'], reply: 'It is only Rs 99 today!' }));
  await h.say('hi');
  await h.tap('o:bh11');
  const m = await h.say('margherita kitne ka hai');
  assert.doesNotMatch(m.body, /99/);
  assert.match(m.body, /Margherita: Regular ₹140 \/ Family ₹250/);
});

test('sold out items are refused', async () => {
  const h = harness(parsed({ ops: [{ action: 'add', item_id: 'krushers.oreo_krusher', size: null, choice: null, qty: 1 }] }));
  setSoldOut(h.db, 'krushers.oreo_krusher', true);
  await h.say('hi');
  await h.tap('o:bh11');
  const m = await h.say('oreo krusher');
  assert.match(m.body, /sold out/);
});

test('closed hours', async () => {
  const h = harness();
  h.ctx.now = () => new Date('2026-12-01T23:30:00+05:30').getTime();
  const m = await h.say('hi');
  assert.match(m.body, /closed/);
});

test('Claude failure falls back to the menu', async () => {
  const h = harness(null);
  await h.say('hi');
  await h.tap('o:bh11');
  const m = await h.say('asdfgh');
  assert.ok(m.ids.includes('menu'));
});

test('talk to a person: owner alerted, bot goes quiet', async () => {
  const h = harness();
  await h.say('hi');
  await h.tap('o:bh11');
  await h.say('talk to a person');
  assert.ok(h.sent.some((s) => s.to === '910000000000' && /wants to talk/.test(s.body)));
  const before = h.sent.length;
  await h.say('are you there?');
  assert.equal(h.sent.length, before);
});

test('customer cancel before payment cancels the Razorpay link; other phones cannot touch the order', async () => {
  const h = harness();
  await h.say('hi');
  await h.tap('o:bh11');
  await h.tap('i:krushers.oreo_krusher');
  await h.tap('checkout');
  await h.say('Ravi');
  await h.tap('mode:pickup');
  await h.tap('confirm');
  await handleInbound(h.ctx, '910000000099', { kind: 'reply', id: 'cancelorder:1' });
  assert.equal(getOrder(h.db, 1)!.status, 'awaiting_payment');
  const m = await h.tap('cancelorder:1');
  assert.match(m.body, /cancelled/);
  assert.deepEqual(h.cancelled, ['plink_1']);
  assert.equal(getOrder(h.db, 1)!.status, 'cancelled');
});
