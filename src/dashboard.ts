import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { readFileSync } from 'node:fs';
import type { Config } from './config.ts';
import { cancelPaymentRequest, type BotCtx } from './bot.ts';
import { lastInboundAt, setSoldOut, soldOut } from './db.ts';
import { priceLabel, type MenuNode } from './menu.ts';
import { getOrder, listOrders, logEvent, paymentKind, transition, OWNER_STATUSES, type Status } from './orders.ts';
import { notifyStatus } from './notify.ts';
import { inWindow } from './whatsapp.ts';
import { makeSessionToken, validSessionToken, verifyPassword, SESSION_MS } from './auth.ts';

const page = (f: string) => readFileSync(new URL(`../public/${f}`, import.meta.url), 'utf8');
const files = { login: page('login.html'), admin: page('admin.html'), js: page('admin.js'), css: page('admin.css') };
const COOKIE = 'ox_owner';

export function registerDashboard(app: FastifyInstance, cfg: Config, ctx: BotCtx) {
  const secret = cfg.owner.sessionSecret;
  const authed = (req: FastifyRequest) => validSessionToken(secret, req.cookies[COOKIE]);
  const guard = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!authed(req)) return reply.code(401).send({ error: 'Login required' });
  };
  const html = (reply: FastifyReply, body: string) =>
    reply
      .type('text/html; charset=utf-8')
      .header('content-security-policy', "default-src 'self'; style-src 'self'; script-src 'self'; frame-ancestors 'none'")
      .header('x-content-type-options', 'nosniff')
      .header('referrer-policy', 'no-referrer')
      .send(body);

  app.get('/admin/login', (_req, reply) => html(reply, files.login));
  app.get('/admin', (req, reply) => (authed(req) ? html(reply, files.admin) : reply.redirect('/admin/login')));
  app.get('/admin/admin.js', (_req, reply) => reply.type('text/javascript').send(files.js));
  app.get('/admin/admin.css', (_req, reply) => reply.type('text/css').send(files.css));

  app.post('/admin/login', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (req, reply) => {
    const pw = (req.body as any)?.password;
    if (typeof pw !== 'string' || pw.length > 200 || !verifyPassword(pw, cfg.owner.passwordHash)) {
      return reply.code(401).send({ error: 'Wrong password' });
    }
    return reply
      .setCookie(COOKIE, makeSessionToken(secret), { path: '/admin', httpOnly: true, secure: true, sameSite: 'strict', maxAge: SESSION_MS / 1000 })
      .send({ ok: true });
  });
  app.post('/admin/logout', async (_req, reply) => reply.clearCookie(COOKIE, { path: '/admin' }).send({ ok: true }));

  app.get('/admin/api/orders', { preHandler: guard }, async () => {
    const now = Date.now();
    const orders = listOrders(ctx.db, 150).map((o) => ({
      ...o,
      items: JSON.parse(o.items),
      canMessage: inWindow(lastInboundAt(ctx.db, o.phone), now),
      paymentKind: paymentKind(ctx.db, o.payment_link_id),
      paymentFailed:
        o.status === 'awaiting_payment' &&
        !!ctx.db.prepare("SELECT 1 FROM order_events WHERE order_id = ? AND type = 'payment_failed' AND json_extract(data, '$.ref') = ?").get(o.id, o.payment_link_id),
    }));
    const handoffs = (ctx.db.prepare('SELECT phone, session, last_inbound_at FROM customers').all() as { phone: string; session: string; last_inbound_at: number }[])
      .filter((c) => (JSON.parse(c.session).humanUntil ?? 0) > now)
      .map((c) => ({ phone: c.phone, lastAt: c.last_inbound_at }));
    return { now, orders, handoffs };
  });

  app.post('/admin/api/orders/:id/status', { preHandler: guard }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const { status, reason } = (req.body ?? {}) as { status?: Status; reason?: string };
    if (!status || !OWNER_STATUSES.includes(status)) return reply.code(400).send({ error: 'Unknown status' });
    const cleanReason = typeof reason === 'string' ? reason.trim().slice(0, 200) : '';
    if (status === 'cancelled' && !cleanReason) return reply.code(400).send({ error: 'A reason is needed to cancel' });
    const before = getOrder(ctx.db, id);
    if (!before) return reply.code(404).send({ error: 'No such order' });
    const after = transition(ctx.db, id, status, 'owner', status === 'cancelled' ? { cancel_reason: cleanReason } : {});
    if (!after) return reply.code(409).send({ error: `Can't move ${before.number} from ${before.status} to ${status}` });
    if (status === 'cancelled') await cancelPaymentRequest(ctx, before);
    await notifyStatus(ctx, after);
    return { ok: true, order: after, refundNeeded: status === 'cancelled' && !!after.paid_at };
  });

  app.post('/admin/api/message', { preHandler: guard }, async (req, reply) => {
    const { phone, text, orderId } = (req.body ?? {}) as { phone?: string; text?: string; orderId?: number };
    if (typeof phone !== 'string' || !/^\d{8,15}$/.test(phone)) return reply.code(400).send({ error: 'Bad phone' });
    const body = typeof text === 'string' ? text.trim() : '';
    if (!body || body.length > 1000) return reply.code(400).send({ error: 'Message must be 1 to 1000 characters' });
    if (!inWindow(lastInboundAt(ctx.db, phone))) {
      return reply.code(409).send({ error: "Can't message: the customer hasn't written in the last 24 hours (WhatsApp rule)." });
    }
    try {
      await ctx.wa.sendText(phone, body);
    } catch (err) {
      return reply.code(502).send({ error: `WhatsApp refused: ${(err as Error).message}` });
    }
    if (Number.isInteger(orderId) && getOrder(ctx.db, orderId!)?.phone === phone) logEvent(ctx.db, orderId!, 'owner_message', { text: body });
    return { ok: true };
  });

  app.get('/admin/api/menu', { preHandler: guard }, async () => {
    const out = soldOut(ctx.db);
    const walk = (n: MenuNode, trail: string[]): unknown[] =>
      n.children.length
        ? n.children.flatMap((c) => walk(c, [...trail, c.title]))
        : [{ section: trail.join(' › '), items: n.items.map((i) => ({ id: i.id, name: i.name, price: priceLabel(i), soldOut: out.has(i.id) })) }];
    return { sections: walk(ctx.menu.root, []) };
  });

  app.post('/admin/api/menu/:itemId', { preHandler: guard }, async (req, reply) => {
    const itemId = (req.params as any).itemId as string;
    const flag = (req.body as any)?.soldOut;
    if (!ctx.menu.items.has(itemId) || typeof flag !== 'boolean') return reply.code(400).send({ error: 'Bad item' });
    setSoldOut(ctx.db, itemId, flag);
    return { ok: true };
  });
}
