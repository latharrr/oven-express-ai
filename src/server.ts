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
import { afterPayment } from './notify.ts';
import { validMetaSignature, validRazorpaySignature } from './signature.ts';
import { registerDashboard } from './dashboard.ts';

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

export function buildApp(cfg: Config, ctx: BotCtx): FastifyInstance {
  const app = Fastify({ logger: { level: 'info' }, bodyLimit: 1_000_000, trustProxy: cfg.trustProxy });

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
        for (const st of value.statuses ?? []) if (st.status === 'failed') app.log.warn({ to: st.recipient_id, errors: st.errors }, 'whatsapp delivery failed');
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
export function startSweeper(ctx: BotCtx, log: FastifyInstance['log']) {
  const run = async () => {
    const due = ctx.db.prepare("SELECT id, payment_link_id FROM orders WHERE status = 'awaiting_payment' AND expires_at < ?").all(Date.now() - 60_000) as { id: number; payment_link_id: string }[];
    for (const o of due) {
      try {
        const link = await ctx.payments.fetchLink(o.payment_link_id);
        if (link.status !== 'paid' && link.status !== 'expired' && link.status !== 'cancelled') continue;
        const res = applyPaymentEvent(ctx.db, {
          eventId: `sweep:${link.id}:${link.status}`,
          type: link.status === 'paid' ? 'payment_link.paid' : 'payment_link.expired',
          linkId: link.id,
          paymentId: link.paymentId,
          amountPaidPaise: link.amountPaidPaise,
        });
        await afterPayment(ctx, res.outcome, res.order);
      } catch (err) {
        log.error({ err, order: o.id }, 'sweep failed');
      }
    }
  };
  return setInterval(run, 60_000);
}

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
    linkMinutes: cfg.razorpay.linkMinutes,
    openHours: cfg.openHours,
    timeZone: cfg.timeZone,
  };
  const app = buildApp(cfg, ctx);
  startSweeper(ctx, app.log);
  await app.listen({ port: cfg.port, host: '0.0.0.0' });
  app.log.info(`payments ${cfg.razorpay.live ? 'LIVE' : 'TEST'} mode, ${menu.items.size} menu items`);
}
