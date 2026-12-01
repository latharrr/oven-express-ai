import { addLine, removeItem, setQty, priceCart, formatCart, CartError, lineLabel, type Cart, type CartLine } from './cart.ts';
import { getSession, saveSession, soldOut, type DB } from './db.ts';
import { isOpen } from './hours.ts';
import { type Menu, type MenuItem, priceLabel, titleCase, menuForModel } from './menu.ts';
import { mentionsMoney, type Nlu, type Parsed } from './nlu.ts';
import { activeOrderFor, attachPaymentLink, createOrder, getOrder, logEvent, paymentAttempts, paymentKind, transition, type Order } from './orders.ts';
import { buildOrderDetails, buildOrderStatus, referenceId } from './wapay.ts';
import { alertOwner, outletName, type NotifyCtx, type Outlet } from './notify.ts';
import type { MenuPresenter } from './presenter.ts';
import type { Payments } from './razorpay.ts';
import { sendChoices, type Option } from './whatsapp.ts';

export type Inbound = { kind: 'text'; text: string } | { kind: 'reply'; id: string } | { kind: 'other' };

export interface BotCtx extends NotifyCtx {
  menu: Menu;
  presenter: MenuPresenter;
  nlu: Nlu;
  payments: Payments;
  waPaymentConfig: string | null; // WhatsApp in-chat payments on when set
  linkMinutes: number;
  openHours: string;
  timeZone: string;
  now?: () => number;
}

type Step = 'start' | 'ordering' | 'name' | 'mode' | 'address' | 'confirm' | 'payment';
interface Session {
  step: Step;
  outletId: string | null;
  cart: Cart;
  pending: CartLine[]; // items still waiting for a size or choice
  name: string | null;
  mode: 'pickup' | 'delivery' | null;
  address: string | null;
  orderId: number | null;
  hinglish: boolean;
  humanUntil: number | null;
  stash: string | null; // first message typed before picking an outlet
}
const fresh = (): Session => ({
  step: 'start', outletId: null, cart: [], pending: [], name: null, mode: null, address: null,
  orderId: null, hinglish: false, humanUntil: null, stash: null,
});

const HUMAN_MS = 30 * 60 * 1000;
const NLU_PER_HOUR = 40;
const nluCalls = new Map<string, number[]>(); // shortcut: in-memory per-process limit, fine for one process

const CART_BUTTONS: Option[] = [
  { id: 'menu', title: 'Add more' },
  { id: 'checkout', title: 'Checkout' },
  { id: 'clear', title: 'Clear cart' },
];

export async function handleInbound(ctx: BotCtx, phone: string, msg: Inbound): Promise<void> {
  const now = ctx.now?.() ?? Date.now();
  const s: Session = { ...fresh(), ...getSession<Partial<Session>>(ctx.db, phone, {}) };
  try {
    await route(ctx, phone, msg, s, now);
  } finally {
    saveSession(ctx.db, phone, s);
  }
}

async function route(ctx: BotCtx, phone: string, msg: Inbound, s: Session, now: number) {
  const wa = ctx.wa;
  const text = msg.kind === 'text' ? msg.text.trim().slice(0, 500) : '';
  const id = msg.kind === 'reply' ? msg.id : '';
  const lower = text.toLowerCase();

  // A person is handling this chat: stay quiet unless the customer asks for the bot again.
  if (s.humanUntil && now < s.humanUntil) {
    if (!['menu', 'bot', 'order'].includes(lower) && !id) return;
    s.humanUntil = null;
  }
  if (msg.kind === 'other') return wa.sendText(phone, 'Please type your order or tap the menu. I can only read text and taps here.');

  if (id.startsWith('newlink:')) return newLink(ctx, phone, s, Number(id.slice(8)));
  if (id.startsWith('paylink:')) return newLink(ctx, phone, s, Number(id.slice(8)), true);
  if (id.startsWith('cancelorder:')) return customerCancel(ctx, phone, s, Number(id.slice(12)));
  if (id === 'human' || /^(talk to (a )?(person|human)|human|agent)$/i.test(text)) return handoff(ctx, phone, s, now);

  // Unpaid order in progress: keep the customer on the payment step.
  if (s.step === 'payment' && s.orderId) {
    const o = getOrder(ctx.db, s.orderId);
    if (o && ['placed', 'awaiting_payment', 'expired'].includes(o.status)) return paymentReminder(ctx, phone, o);
    s.step = 'ordering';
    s.orderId = null;
  }

  if (!isOpen(ctx.openHours, ctx.timeZone, new Date(now))) {
    const active = activeOrderFor(ctx.db, phone);
    const status = active ? ` Your order *${active.number}* is ${active.status.replace(/_/g, ' ')}.` : '';
    return wa.sendText(phone, `Oven Xpress is closed right now. We take orders ${ctx.openHours} (IST).${status}`);
  }

  // Outlet first. Everything else depends on it.
  if (id.startsWith('o:')) {
    const outlet = ctx.outlets.find((o) => o.id === id.slice(2));
    if (!outlet) return askOutlet(ctx, phone, s);
    s.outletId = outlet.id;
    s.step = 'ordering';
    const stash = s.stash;
    s.stash = null;
    if (stash) return orderText(ctx, phone, s, stash, now);
    return ctx.presenter.showRoot(phone, `${outlet.name} it is. What would you like? Pick a category, or just type your order.`);
  }
  if (!s.outletId || s.step === 'start') {
    if (text && !/^(hi+|hello|hey|hlo|menu|start|order)\b/i.test(text)) s.stash = text;
    return askOutlet(ctx, phone, s);
  }

  // Menu taps
  if (id.startsWith('n:')) {
    const [, nodeId, page] = id.split(':');
    return ctx.presenter.showNode(phone, nodeId, Number(page) || 0);
  }
  if (id.startsWith('i:')) {
    s.step = 'ordering';
    s.pending = [{ itemId: id.slice(2), size: null, choice: null, qty: 1 }];
    return processPending(ctx, phone, s);
  }
  if (id.startsWith('sz:') && s.pending[0]) {
    s.pending[0].size = id.slice(3);
    return processPending(ctx, phone, s);
  }
  if (id.startsWith('ch:') && s.pending[0]) {
    const item = ctx.menu.items.get(s.pending[0].itemId);
    s.pending[0].choice = item?.choices?.[Number(id.slice(3))] ?? null;
    return processPending(ctx, phone, s);
  }
  if (id === 'menu' || lower === 'menu') {
    s.step = 'ordering';
    return ctx.presenter.showRoot(phone);
  }
  if (id === 'cart' || lower === 'cart') return showCart(ctx, phone, s);
  if (id === 'clear') {
    s.cart = [];
    s.pending = [];
    s.step = 'ordering';
    return wa.sendButtons(phone, 'Cart cleared.', [{ id: 'menu', title: 'See menu' }]);
  }
  if (id === 'checkout') return startCheckout(ctx, phone, s);
  if (id === 'edit') {
    s.step = 'ordering';
    return showCart(ctx, phone, s);
  }
  if (id === 'cancel') {
    Object.assign(s, { cart: [], pending: [], step: 'ordering' });
    return wa.sendButtons(phone, 'Order cancelled. Nothing was charged.', [{ id: 'menu', title: 'See menu' }]);
  }

  // Checkout steps
  if (s.step === 'name') {
    if (!/^[\p{L} .'-]{1,40}$/u.test(text)) return wa.sendText(phone, 'Please type just your name (letters only, up to 40).');
    s.name = text.replace(/\s+/g, ' ');
    return askMode(ctx, phone, s);
  }
  if (s.step === 'mode') {
    if (id === 'mode:pickup' || id === 'mode:delivery') return chooseMode(ctx, phone, s, id.slice(5) as 'pickup' | 'delivery');
    return askMode(ctx, phone, s);
  }
  if (s.step === 'address') {
    const addr = text.replace(/\s+/g, ' ');
    if (addr.length < 1 || addr.length > 80) return wa.sendText(phone, `Please type ${outlet(ctx, s)?.delivery?.ask ?? 'your address'} (up to 80 characters).`);
    s.address = addr;
    return askConfirm(ctx, phone, s);
  }
  if (s.step === 'confirm') {
    if (id === 'confirm') return placeOrder(ctx, phone, s, now);
    return askConfirm(ctx, phone, s);
  }

  if (text) return orderText(ctx, phone, s, text, now);
  return ctx.presenter.showRoot(phone);
}

const outlet = (ctx: BotCtx, s: Session): Outlet | undefined => ctx.outlets.find((o) => o.id === s.outletId);

function askOutlet(ctx: BotCtx, phone: string, s: Session) {
  s.step = 'start';
  return ctx.wa.sendButtons(
    phone,
    `Hi! Welcome to ${ctx.menu.restaurant} 🍕 (since 2008).\nWhich outlet are you ordering from?`,
    ctx.outlets.slice(0, 3).map((o) => ({ id: `o:${o.id}`, title: o.name })),
  );
}

async function handoff(ctx: BotCtx, phone: string, s: Session, now: number) {
  s.humanUntil = now + HUMAN_MS;
  await alertOwner(ctx, `Customer +${phone} wants to talk to a person. Reply from the dashboard.`);
  return ctx.wa.sendText(phone, 'Sure, a person from Oven Xpress will reply here shortly. Type "menu" any time to order with me again.');
}

// Free text: interpret with Claude, then validate everything against the menu.
async function orderText(ctx: BotCtx, phone: string, s: Session, text: string, now: number) {
  const wa = ctx.wa;
  // Typed answer to a pending size/choice question ("family", "rice")
  const p = s.pending[0];
  if (p) {
    const item = ctx.menu.items.get(p.itemId);
    const lower = text.toLowerCase();
    const size = !p.size && item?.sizes?.find((z) => z.startsWith(lower) || lower.includes(z));
    const choice = p.size || !item?.sizes ? !p.choice && item?.choices?.find((c) => c.toLowerCase() === lower) : null;
    if (size) return (p.size = size), processPending(ctx, phone, s);
    if (choice) return (p.choice = choice), processPending(ctx, phone, s);
    s.pending = [];
  }

  const calls = (nluCalls.get(phone) ?? []).filter((t) => now - t < 3600_000);
  if (calls.length >= NLU_PER_HOUR) return wa.sendText(phone, 'Please use the menu buttons for now 🙏');
  nluCalls.set(phone, [...calls, now]);

  const out = soldOut(ctx.db);
  const parsed = await ctx.nlu({ text, cart: s.cart.length ? formatCartNoPrices(ctx.menu, s.cart) : '(empty)', menu: menuForModel(ctx.menu, out) });
  if (!parsed) {
    return wa.sendButtons(phone, "Sorry, I didn't get that. You can tap the menu, or type like \"1 margherita regular\".", [{ id: 'menu', title: 'See menu' }]);
  }
  s.hinglish = parsed.hinglish;
  const safe = (t: string | null) => (t && !mentionsMoney(t) ? t.slice(0, 300) : null);

  switch (parsed.intent) {
    case 'greeting':
      return ctx.presenter.showRoot(phone, safe(parsed.reply) ?? 'Hi! What would you like today?');
    case 'menu':
      return ctx.presenter.showRoot(phone);
    case 'show_cart':
      return showCart(ctx, phone, s);
    case 'checkout':
      return startCheckout(ctx, phone, s);
    case 'clear_cart':
      s.cart = [];
      return wa.sendButtons(phone, 'Cart cleared.', [{ id: 'menu', title: 'See menu' }]);
    case 'human':
      return handoff(ctx, phone, s, now);
    case 'price':
    case 'question': {
      const items = parsed.item_ids.map((i) => ctx.menu.items.get(i)).filter((i): i is MenuItem => !!i).slice(0, 8);
      const prices = items.map((i) => `${i.name}: ${priceLabel(i)}${out.has(i.id) ? ' (sold out)' : ''}`);
      const body = [safe(parsed.reply), ...prices].filter(Boolean).join('\n') || 'You can see everything in the menu.';
      return wa.sendButtons(phone, body, [{ id: 'menu', title: 'See menu' }, { id: 'cart', title: 'My cart' }]);
    }
    case 'cart':
      return applyOps(ctx, phone, s, parsed, out);
    default:
      return wa.sendButtons(phone, safe(parsed.reply) ?? "I can help you order from Oven Xpress. What would you like?", [{ id: 'menu', title: 'See menu' }]);
  }
}

async function applyOps(ctx: BotCtx, phone: string, s: Session, parsed: Parsed, out: Set<string>) {
  const notes: string[] = [];
  const pending: CartLine[] = [];
  for (const op of parsed.ops.slice(0, 15)) {
    const item = ctx.menu.items.get(op.item_id);
    if (!item) continue; // model gave an id that is not on the menu: ignore it
    if (op.action === 'add') {
      if (out.has(item.id)) {
        notes.push(`Sorry, ${item.name} is sold out.`);
        continue;
      }
      pending.push({
        itemId: item.id,
        size: op.size && item.sizes?.includes(op.size) ? op.size : null,
        choice: op.choice && item.choices?.includes(op.choice) ? op.choice : null,
        qty: Math.min(Math.max(op.qty || 1, 1), 20),
      });
      continue;
    }
    const size = op.size && item.sizes?.includes(op.size) ? op.size : null;
    try {
      s.cart = op.action === 'remove' ? removeItem(s.cart, item.id, size, op.qty > 0 ? op.qty : undefined) : setQty(ctx.menu, s.cart, item.id, size, op.qty);
      notes.push(op.action === 'remove' ? `Removed ${item.name}.` : `${item.name} set to ${op.qty}.`);
    } catch (err) {
      notes.push(err instanceof CartError ? err.message : `Could not change ${item.name}.`);
    }
  }
  if (parsed.clarify && !mentionsMoney(parsed.clarify)) notes.push(parsed.clarify.slice(0, 300));
  if (!pending.length && !parsed.ops.length && !notes.length) notes.push("I couldn't find that on the menu. Tap the menu to browse.");
  s.pending = pending;
  return processPending(ctx, phone, s, [], notes);
}

// Add pending items one by one, stopping to ask for a size or choice where needed.
async function processPending(ctx: BotCtx, phone: string, s: Session, added: string[] = [], notes: string[] = []) {
  const out = soldOut(ctx.db);
  while (s.pending.length) {
    const p = s.pending[0];
    const item = ctx.menu.items.get(p.itemId);
    if (!item || out.has(p.itemId)) {
      notes.push(item ? `Sorry, ${item.name} is sold out.` : 'That item is not on the menu any more.');
      s.pending.shift();
      continue;
    }
    if (item.sizes && !p.size) {
      const lead = [...notes, ...(added.length ? [`Added ${added.join(', ')}.`] : [])].join('\n');
      const opts = item.sizes.map((z) => ({ id: `sz:${z}`, title: `${titleCase(z)} ₹${(item.price as Record<string, number>)[z]}` }));
      return sendChoices(ctx.wa, phone, `${lead ? `${lead}\n\n` : ''}${p.qty} × ${item.name}: which size?`, opts);
    }
    if (item.choices && !p.choice) {
      const lead = [...notes, ...(added.length ? [`Added ${added.join(', ')}.`] : [])].join('\n');
      const opts = item.choices.map((c, i) => ({ id: `ch:${i}`, title: c }));
      return sendChoices(ctx.wa, phone, `${lead ? `${lead}\n\n` : ''}${p.qty} × ${item.name}: which one would you like?`, opts);
    }
    try {
      s.cart = addLine(ctx.menu, s.cart, p);
      added.push(`${p.qty} × ${lineLabel(ctx.menu, p)}`);
    } catch (err) {
      notes.push(err instanceof CartError ? err.message : `Could not add ${item.name}.`);
    }
    s.pending.shift();
  }
  const head = [...notes, ...(added.length ? [`Added ${added.join(', ')} ✅`] : [])].join('\n');
  if (!s.cart.length) return ctx.wa.sendButtons(phone, head || 'Your cart is empty.', [{ id: 'menu', title: 'See menu' }]);
  return ctx.wa.sendButtons(phone, `${head ? `${head}\n\n` : ''}${formatCart(ctx.menu, s.cart)}`, CART_BUTTONS);
}

const formatCartNoPrices = (menu: Menu, cart: Cart) =>
  cart.map((l) => `${l.qty} × ${lineLabel(menu, l)} [id ${l.itemId}${l.size ? `, size ${l.size}` : ''}]`).join('\n');

function showCart(ctx: BotCtx, phone: string, s: Session) {
  if (!s.cart.length) return ctx.wa.sendButtons(phone, 'Your cart is empty.', [{ id: 'menu', title: 'See menu' }]);
  return ctx.wa.sendButtons(phone, formatCart(ctx.menu, s.cart), CART_BUTTONS);
}

function dropSoldOut(ctx: BotCtx, s: Session): string[] {
  const out = soldOut(ctx.db);
  const gone = s.cart.filter((l) => out.has(l.itemId)).map((l) => lineLabel(ctx.menu, l));
  s.cart = s.cart.filter((l) => !out.has(l.itemId));
  return gone;
}

function startCheckout(ctx: BotCtx, phone: string, s: Session) {
  const gone = dropSoldOut(ctx, s);
  const note = gone.length ? `Sorry, ${gone.join(', ')} just sold out and was removed.\n\n` : '';
  if (!s.cart.length) return ctx.wa.sendButtons(phone, `${note}Your cart is empty.`, [{ id: 'menu', title: 'See menu' }]);
  s.step = 'name';
  return ctx.wa.sendText(phone, `${note}${formatCart(ctx.menu, s.cart)}\n\nWhat name should we put on the order?`);
}

function askMode(ctx: BotCtx, phone: string, s: Session): Promise<void> {
  const o = outlet(ctx, s)!;
  const opts: Option[] = [];
  if (o.pickup) opts.push({ id: 'mode:pickup', title: 'Pickup' });
  if (o.delivery) opts.push({ id: 'mode:delivery', title: `Delivery in ${o.delivery.area}` });
  if (opts.length === 1) return chooseMode(ctx, phone, s, opts[0].id.slice(5) as 'pickup' | 'delivery');
  s.step = 'mode';
  const fee = o.delivery?.fee ? ` (delivery ₹${o.delivery.fee})` : o.delivery ? ' (free delivery)' : '';
  return ctx.wa.sendButtons(phone, `Thanks ${s.name}! Pickup or delivery${fee}?`, opts);
}

function chooseMode(ctx: BotCtx, phone: string, s: Session, mode: 'pickup' | 'delivery'): Promise<void> {
  const o = outlet(ctx, s)!;
  if (mode === 'delivery' && !o.delivery) return askMode(ctx, phone, s);
  s.mode = mode;
  if (mode === 'delivery') {
    s.step = 'address';
    return ctx.wa.sendText(phone, `We deliver only inside ${o.delivery!.area}. Please type ${o.delivery!.ask}.`);
  }
  s.address = null;
  return askConfirm(ctx, phone, s);
}

const fee = (ctx: BotCtx, s: Session) => (s.mode === 'delivery' ? outlet(ctx, s)?.delivery?.fee ?? 0 : 0);

function askConfirm(ctx: BotCtx, phone: string, s: Session) {
  s.step = 'confirm';
  const where = s.mode === 'delivery' ? `Delivery to ${s.address} (${outlet(ctx, s)!.delivery!.area})` : `Pickup at ${outletName(ctx, s.outletId!)}`;
  return ctx.wa.sendButtons(phone, `Please check your order:\n\nName: ${s.name}\n${where}\n\n${formatCart(ctx.menu, s.cart, fee(ctx, s))}\n\nConfirm and pay?`, [
    { id: 'confirm', title: 'Confirm & pay' },
    { id: 'edit', title: 'Edit order' },
    { id: 'cancel', title: 'Cancel' },
  ]);
}

async function placeOrder(ctx: BotCtx, phone: string, s: Session, now: number) {
  const gone = dropSoldOut(ctx, s);
  if (gone.length) {
    s.step = 'ordering';
    return ctx.wa.sendButtons(phone, `Sorry, ${gone.join(', ')} just sold out and was removed. Please check your cart.`, CART_BUTTONS);
  }
  if (!s.cart.length || !s.name || !s.mode || !s.outletId) return startCheckout(ctx, phone, s);
  const priced = priceCart(ctx.menu, s.cart, fee(ctx, s));
  const order = createOrder(ctx.db, {
    phone, name: s.name, outletId: s.outletId, mode: s.mode, address: s.address,
    lines: priced.lines, subtotal: priced.subtotal, deliveryFee: priced.deliveryFee, total: priced.total,
  });
  Object.assign(s, { cart: [], pending: [], step: 'payment', orderId: order.id });
  return sendPayment(ctx, phone, order, now);
}

// In-chat WhatsApp payment first (when WA_PAYMENT_CONFIG is set and the outlet address is filled in),
// Razorpay payment link if that is off or the send fails.
async function sendPayment(ctx: BotCtx, phone: string, order: Order, now: number, forceLink = false) {
  const expiresAt = now + ctx.linkMinutes * 60_000;
  const outletInfo = ctx.outlets.find((o) => o.id === order.outlet_id);
  if (!forceLink && ctx.waPaymentConfig && outletInfo?.address) {
    const ref = referenceId(order.number, paymentAttempts(ctx.db, order.id) + 1);
    try {
      await ctx.wa.sendInteractive(
        phone,
        buildOrderDetails({
          referenceId: ref,
          configName: ctx.waPaymentConfig,
          orderId: order.id,
          orderNumber: order.number,
          outletName: outletInfo.name,
          importer: outletInfo.address,
          lines: JSON.parse(order.items),
          subtotal: order.subtotal,
          deliveryFee: order.delivery_fee,
          total: order.total,
          expiresAt: Math.floor(expiresAt / 1000),
        }),
      );
      if (attachPaymentLink(ctx.db, order.id, { id: ref, url: null, amountPaise: order.total * 100, expiresAt, kind: 'wa' })) return;
      logEvent(ctx.db, order.id, 'order_details_unrecorded', { ref });
    } catch (err) {
      logEvent(ctx.db, order.id, 'order_details_failed', { ref, error: String(err) }); // fall through to a link
    }
  }
  return sendPaymentLink(ctx, phone, order, now);
}

async function sendPaymentLink(ctx: BotCtx, phone: string, order: Order, now: number) {
  try {
    const link = await ctx.payments.createLink({
      amountPaise: order.total * 100,
      referenceId: referenceId(order.number, paymentAttempts(ctx.db, order.id) + 1),
      description: `Oven Xpress order ${order.number}`,
      name: order.name,
      phone,
      expireBy: Math.floor(now / 1000) + ctx.linkMinutes * 60,
      orderId: order.id,
    });
    const updated = attachPaymentLink(ctx.db, order.id, { id: link.id, url: link.url, amountPaise: order.total * 100, expiresAt: now + ctx.linkMinutes * 60_000 });
    if (!updated) throw new Error(`order ${order.number} not in a payable state`);
    return ctx.wa.sendText(phone, `Order *${order.number}* placed. Pay *₹${order.total}* by UPI here (valid ${ctx.linkMinutes} min):\n${link.url}\n\nWe start preparing as soon as payment is confirmed.`);
  } catch (err) {
    logEvent(ctx.db, order.id, 'link_failed', { error: String(err) });
    return ctx.wa.sendButtons(phone, "Sorry, I couldn't create the payment link. Please try again.", [
      { id: `newlink:${order.id}`, title: 'Try again' },
      { id: `cancelorder:${order.id}`, title: 'Cancel order' },
    ]);
  }
}

function paymentReminder(ctx: BotCtx, phone: string, o: Order) {
  if (o.status === 'awaiting_payment' && o.payment_link_url) {
    return ctx.wa.sendButtons(phone, `Order *${o.number}* is waiting for payment of *₹${o.total}*:\n${o.payment_link_url}\n\nI'll confirm here as soon as it's paid.`, [
      { id: `cancelorder:${o.id}`, title: 'Cancel order' },
      { id: 'human', title: 'Talk to a person' },
    ]);
  }
  if (o.status === 'awaiting_payment') {
    return ctx.wa.sendButtons(phone, `Order *${o.number}* is waiting for payment of *₹${o.total}*. Tap *Review and pay* in the order message above, or pay by link.`, [
      { id: `paylink:${o.id}`, title: 'Pay by link' },
      { id: `cancelorder:${o.id}`, title: 'Cancel order' },
    ]);
  }
  return ctx.wa.sendButtons(phone, `Order *${o.number}* (₹${o.total}) is not paid yet.`, [
    { id: `newlink:${o.id}`, title: 'New payment link' },
    { id: `cancelorder:${o.id}`, title: 'Cancel order' },
  ]);
}

// newlink: fresh payment request (in-chat first) for placed/expired orders.
// paylink: Razorpay link now, also allowed while an in-chat request is still open.
async function newLink(ctx: BotCtx, phone: string, s: Session, orderId: number, forceLink = false) {
  const o = getOrder(ctx.db, orderId);
  if (!o || o.phone !== phone) return ctx.wa.sendText(phone, 'I could not find that order.');
  const payable = forceLink ? ['placed', 'awaiting_payment', 'expired'] : ['placed', 'expired'];
  if (!payable.includes(o.status)) {
    if (o.status === 'awaiting_payment') return paymentReminder(ctx, phone, o);
    return ctx.wa.sendText(phone, `Order *${o.number}* is ${o.status.replace(/_/g, ' ')}.`);
  }
  const now = ctx.now?.() ?? Date.now();
  if (!isOpen(ctx.openHours, ctx.timeZone, new Date(now))) return ctx.wa.sendText(phone, `Sorry, we're closed now. We take orders ${ctx.openHours} (IST).`);
  s.step = 'payment';
  s.orderId = o.id;
  return sendPayment(ctx, phone, o, now, forceLink);
}

// Stop an unpaid request from being paid after cancel. If this fails, a late payment is flagged to the owner.
export async function cancelPaymentRequest(ctx: Pick<BotCtx, 'db' | 'wa' | 'payments'>, o: Order) {
  if (o.status !== 'awaiting_payment' || !o.payment_link_id) return;
  const kind = paymentKind(ctx.db, o.payment_link_id);
  try {
    if (kind === 'wa') await ctx.wa.sendInteractive(o.phone, buildOrderStatus(o.payment_link_id, 'canceled', `Order ${o.number} was cancelled.`));
    else await ctx.payments.cancelLink(o.payment_link_id);
  } catch (err) {
    logEvent(ctx.db, o.id, 'payment_cancel_failed', { kind, error: String(err) });
  }
}

async function customerCancel(ctx: BotCtx, phone: string, s: Session, orderId: number) {
  const o = getOrder(ctx.db, orderId);
  if (!o || o.phone !== phone) return ctx.wa.sendText(phone, 'I could not find that order.');
  // Customers may cancel only before paying. After that the owner decides.
  const done = ['placed', 'awaiting_payment', 'expired'].includes(o.status) && transition(ctx.db, o.id, 'cancelled', 'customer', { cancel_reason: 'cancelled by customer' });
  if (!done) return ctx.wa.sendButtons(phone, `Order *${o.number}* is ${o.status.replace(/_/g, ' ')} and can't be cancelled here.`, [{ id: 'human', title: 'Talk to a person' }]);
  if (s.orderId === o.id) Object.assign(s, { step: 'ordering', orderId: null });
  await cancelPaymentRequest(ctx, o);
  return ctx.wa.sendButtons(phone, `Order *${o.number}* cancelled. Nothing was charged.`, [{ id: 'menu', title: 'See menu' }]);
}
