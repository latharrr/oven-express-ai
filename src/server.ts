import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import { readFileSync } from 'node:fs';
import { loadConfig, type Config } from './config.ts';
import { openDb, claimEvent, touchCustomer, soldOut } from './db.ts';
import { loadMenu } from './menu.ts';
import { createWhatsApp } from './whatsapp.ts';
import { createRazorpay } from './razorpay.ts';
import { createNlu } from './nlu.ts';
import { createListPresenter } from './presenter.ts';
import { handleInbound, type BotCtx, type Inbound } from './bot.ts';
import { applyPaymentEvent } from './orders.ts';
import { parsePaymentStatus, lookupOutcome } from './wapay.ts';
import { afterPayment } from './notify.ts';
import { validMetaSignature, validRazorpaySignature } from './signature.ts';
import { registerDashboard } from './dashboard.ts';

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

export function buildApp(cfg: Config, ctx: BotCtx): FastifyInstance {
  const app = Fastify({
    // Query strings are dropped from logs: the Meta handshake carries the verify token there.
    logger: { level: process.env.LOG_LEVEL ?? 'info', serializers: { req: (req) => ({ method: req.method, url: req.url.split('?')[0], ip: req.ip }) } },
    bodyLimit: 1_000_000,
    trustProxy: cfg.trustProxy,
  });

  // Keep the raw bytes: both webhook signatures are computed over them.
  app.removeContentTypeParser(['application/json', 'text/plain']);
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
    req.rawBody = body as Buffer;
    try {
      done(null, (body as Buffer).length ? JSON.parse(body.toString('utf8')) : {});
    } catch {
      done(Object.assign(new Error('Invalid JSON'), { statusCode: 400 }), undefined);
    }
  });
  app.register(cookie);
  app.register(rateLimit, { global: false });

  app.get('/health', async () => ({ ok: true }));

  // ---- WhatsApp Cloud API webhook ----
  app.get('/webhooks/whatsapp', async (req, reply) => {
    const q = req.query as Record<string, string>;
    if (q['hub.mode'] === 'subscribe' && q['hub.verify_token'] === cfg.wa.verifyToken) return reply.type('text/plain').send(q['hub.challenge']);
    return reply.code(403).send('forbidden');
  });

  const queues = new Map<string, Promise<void>>(); // one message at a time per customer
  const enqueue = (phone: string, job: () => Promise<void>) => {
    const next = (queues.get(phone) ?? Promise.resolve())
      .then(job)
      .catch((err) => app.log.error({ err, phone }, 'inbound failed'))
      .finally(() => queues.get(phone) === next && queues.delete(phone));
    queues.set(phone, next);
  };

  app.post('/webhooks/whatsapp', async (req, reply) => {
    if (!validMetaSignature(cfg.wa.appSecret, req.rawBody ?? '', req.headers['x-hub-signature-256'] as string)) {
      return reply.code(401).send('bad signature');
    }
    const body = req.body as any;
    for (const entry of body?.entry ?? []) {
      for (const change of entry?.changes ?? []) {
        const value = change?.value;
        if (value?.metadata?.phone_number_id !== cfg.wa.phoneNumberId) continue;
        for (const st of value.statuses ?? []) {
          if (st?.type === 'payment') {
            // In-chat payment update. Applied before we ack, so a DB error makes Meta retry.
            const signal = parsePaymentStatus(st);
            if (!signal) continue;
            const phone = typeof st.recipient_id === 'string' ? st.recipient_id : null;
            const res = applyPaymentEvent(ctx.db, { ...signal, source: 'whatsapp', phone });
            app.log.info({ ref: signal.linkId, type: signal.type, outcome: res.outcome, order: res.order?.number }, 'whatsapp payment');
            afterPayment(ctx, res.outcome, res.order).catch((err) => app.log.error({ err }, 'after payment failed'));
          } else if (st?.status === 'failed') app.log.warn({ to: st.recipient_id, errors: st.errors }, 'whatsapp delivery failed');
        }
        for (const m of value.messages ?? []) {
          const phone = String(m?.from ?? '');
          if (!/^\d{8,15}$/.test(phone) || typeof m.id !== 'string') continue;
          if (!claimEvent(ctx.db, 'meta', m.id)) continue; // Meta retries deliveries
          touchCustomer(ctx.db, phone);
          const msg: Inbound =
            m.type === 'text' && typeof m.text?.body === 'string'
              ? { kind: 'text', text: m.text.body }
              : m.type === 'interactive' && (m.interactive?.button_reply?.id || m.interactive?.list_reply?.id)
                ? { kind: 'reply', id: String(m.interactive.button_reply?.id ?? m.interactive.list_reply.id).slice(0, 200) }
                : m.type === 'button' && typeof m.button?.payload === 'string'
                  ? { kind: 'reply', id: m.button.payload.slice(0, 200) }
                  : { kind: 'other' };
          enqueue(phone, () => handleInbound(ctx, phone, msg));
        }
      }
    }
    return reply.send('ok'); // ack fast; Meta retries anything slower than a few seconds
  });

  // ---- Razorpay webhook ----
  app.post('/webhooks/razorpay', async (req, reply) => {
    if (!validRazorpaySignature(cfg.razorpay.webhookSecret, req.rawBody ?? '', req.headers['x-razorpay-signature'] as string)) {
      return reply.code(401).send('bad signature');
    }
    const eventId = req.headers['x-razorpay-event-id'];
    const body = req.body as any;
    const link = body?.payload?.payment_link?.entity;
    if (typeof eventId !== 'string' || !link?.id) return reply.send('ignored');
    const res = applyPaymentEvent(ctx.db, {
      eventId,
      type: String(body.event),
      linkId: String(link.id),
      paymentId: body?.payload?.payment?.entity?.id ?? null,
      amountPaidPaise: Number(link.amount_paid ?? body?.payload?.payment?.entity?.amount),
    });
    app.log.info({ eventId, event: body.event, outcome: res.outcome, order: res.order?.number }, 'razorpay event');
    afterPayment(ctx, res.outcome, res.order).catch((err) => app.log.error({ err }, 'after payment failed'));
    return reply.send('ok');
  });

  // Registered as a plugin so cookie + rate-limit hooks are loaded before these routes exist.
  app.register(async (admin) => registerDashboard(admin, cfg, ctx));
  return app;
}

// Backup for missed webhooks: ask Razorpay about links that should have expired.
export async function sweepOnce(ctx: BotCtx, log: Pick<FastifyInstance['log'], 'error'>) {
  const due = ctx.db
    .prepare(`SELECT o.id, o.payment_link_id ref, l.kind FROM orders o JOIN payment_links l ON l.id = o.payment_link_id
      WHERE o.status = 'awaiting_payment' AND o.expires_at < ?`)
    .all(Date.now() - 60_000) as { id: number; ref: string; kind: 'link' | 'wa' }[];
  for (const o of due) {
    try {
      let ev: Parameters<typeof applyPaymentEvent>[1] | null = null;
      if (o.kind === 'wa') {
        if (!ctx.waPaymentConfig) continue;
        const found = lookupOutcome(await ctx.wa.lookupPayment(ctx.waPaymentConfig, o.ref));
        if (found?.status === 'captured') ev = { eventId: `sweep:${o.ref}:captured`, type: 'payment_link.paid', linkId: o.ref, paymentId: found.paymentId, amountPaidPaise: found.amountPaise, source: 'sweep' };
        else if (found?.status === 'pending') ev = { eventId: `sweep:${o.ref}:expired`, type: 'payment_link.expired', linkId: o.ref, source: 'sweep' };
      } else {
        const link = await ctx.payments.fetchLink(o.ref);
        if (link.status === 'paid') ev = { eventId: `sweep:${link.id}:paid`, type: 'payment_link.paid', linkId: link.id, paymentId: link.paymentId, amountPaidPaise: link.amountPaidPaise, source: 'sweep' };
        else if (link.status === 'expired' || link.status === 'cancelled') ev = { eventId: `sweep:${link.id}:${link.status}`, type: 'payment_link.expired', linkId: link.id, source: 'sweep' };
      }
      if (!ev) continue;
      const res = applyPaymentEvent(ctx.db, ev);
      await afterPayment(ctx, res.outcome, res.order);
    } catch (err) {
      log.error({ err, order: o.id }, 'sweep failed');
    }
  }
}
export const startSweeper = (ctx: BotCtx, log: FastifyInstance['log']) => setInterval(() => void sweepOnce(ctx, log), 60_000);

if (import.meta.main) {
  const cfg = loadConfig();
  const db = openDb(cfg.dbPath);
  const menu = loadMenu();
  const wa = createWhatsApp(cfg.wa);
  const ctx: BotCtx = {
    db, menu, wa,
    outlets: JSON.parse(readFileSync('data/outlets.json', 'utf8')),
    owner: cfg.owner,
    presenter: createListPresenter(wa, menu, () => soldOut(db)),
    nlu: createNlu(cfg.claudeModel),
    payments: createRazorpay(cfg.razorpay),
    waPaymentConfig: cfg.wa.paymentConfig,
    linkMinutes: cfg.razorpay.linkMinutes,
    openHours: cfg.openHours,
    timeZone: cfg.timeZone,
  };
  const app = buildApp(cfg, ctx);
  startSweeper(ctx, app.log);
  await app.listen({ port: cfg.port, host: '0.0.0.0' });
  app.log.info(`payments ${cfg.razorpay.live ? 'LIVE' : 'TEST'} mode, ${menu.items.size} menu items, in-chat WhatsApp pay ${cfg.wa.paymentConfig ? 'on' : 'off'}`);
  for (const o of ctx.outlets) if (cfg.wa.paymentConfig && !o.address) app.log.warn(`outlet ${o.id} has no address in data/outlets.json: it will use payment links, not in-chat pay`);
}
