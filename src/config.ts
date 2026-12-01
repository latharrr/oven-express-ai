// All config comes from env. Fails fast at startup so a bad deploy never half-runs.
export type Config = ReturnType<typeof loadConfig>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const missing: string[] = [];
  const req = (k: string) => {
    const v = env[k]?.trim();
    if (!v) missing.push(k);
    return v ?? '';
  };
  const live = env.PAYMENTS_LIVE === 'true';
  const cfg = {
    port: Number(env.PORT ?? 3000),
    trustProxy: env.TRUST_PROXY === 'true', // only behind a proxy you control, or IP rate limits can be spoofed
    dbPath: env.DB_PATH ?? './data/oven.db',
    wa: {
      token: req('WA_TOKEN'),
      phoneNumberId: req('WA_PHONE_NUMBER_ID'),
      appSecret: req('WA_APP_SECRET'),
      verifyToken: req('WA_VERIFY_TOKEN'),
      apiVersion: env.WA_API_VERSION ?? 'v23.0',
      // Payment configuration name from WhatsApp Manager (Razorpay linked). Empty = Razorpay links only.
      paymentConfig: env.WA_PAYMENT_CONFIG?.trim() || null,
    },
    owner: {
      phone: req('OWNER_PHONE').replace(/\D/g, ''),
      alertTemplate: env.OWNER_ALERT_TEMPLATE?.trim() || null,
      alertTemplateLang: env.OWNER_ALERT_TEMPLATE_LANG ?? 'en',
      passwordHash: req('OWNER_PASSWORD_HASH'),
      sessionSecret: req('SESSION_SECRET'),
    },
    razorpay: {
      keyId: req('RAZORPAY_KEY_ID'),
      keySecret: req('RAZORPAY_KEY_SECRET'),
      webhookSecret: req('RAZORPAY_WEBHOOK_SECRET'),
      live,
      linkMinutes: Number(env.PAYMENT_LINK_MINUTES ?? 20),
    },
    claudeModel: env.CLAUDE_MODEL ?? 'claude-haiku-5-5',
    openHours: env.OPEN_HOURS ?? '11:00-23:00',
    timeZone: env.TIMEZONE ?? 'Asia/Kolkata',
  };
  if (!env.ANTHROPIC_API_KEY) missing.push('ANTHROPIC_API_KEY');
  if (missing.length) throw new Error(`Missing env: ${missing.join(', ')}`);
  // Live money only when the owner flips the flag, and never with mismatched keys.
  const prefix = live ? 'rzp_live_' : 'rzp_test_';
  if (!cfg.razorpay.keyId.startsWith(prefix)) {
    throw new Error(`PAYMENTS_LIVE=${live} needs a ${prefix} key`);
  }
  if (cfg.owner.sessionSecret.length < 32) throw new Error('SESSION_SECRET must be 32+ chars');
  if (cfg.wa.paymentConfig && cfg.wa.paymentConfig.length > 60) throw new Error('WA_PAYMENT_CONFIG must be 60 characters or less');
  if (cfg.razorpay.linkMinutes < 15) throw new Error('PAYMENT_LINK_MINUTES must be >= 15 (Razorpay minimum)');
  return cfg;
}
