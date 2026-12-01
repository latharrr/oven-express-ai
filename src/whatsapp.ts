// WhatsApp Cloud API sender. Limits from Meta: 3 reply buttons (title <= 20 chars),
// list messages <= 10 rows (title <= 24, description <= 72), body <= 1024 for interactive.
export interface Option {
  id: string;
  title: string;
  description?: string;
}
export interface WhatsApp {
  sendText(to: string, body: string): Promise<void>;
  sendButtons(to: string, body: string, buttons: Option[]): Promise<void>;
  sendList(to: string, body: string, button: string, sections: { title: string; rows: Option[] }[]): Promise<void>;
  sendTemplate(to: string, name: string, lang: string, params: string[]): Promise<void>;
  sendInteractive(to: string, interactive: Record<string, unknown>): Promise<void>; // order_details / order_status
  lookupPayment(configName: string, referenceId: string): Promise<unknown>;
}

export const clip = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);

export class WhatsAppError extends Error {
  code?: number;
  constructor(message: string, code?: number) {
    super(message);
    this.code = code;
  }
}

export function createWhatsApp(cfg: { token: string; phoneNumberId: string; apiVersion: string }): WhatsApp {
  const base = `https://graph.facebook.com/${cfg.apiVersion}/${cfg.phoneNumberId}`;
  const url = `${base}/messages`;
  const fail = async (res: Response) => {
    const err = (await res.json().catch(() => ({}))) as { error?: { message?: string; code?: number } };
    return new WhatsAppError(err.error?.message ?? `WhatsApp HTTP ${res.status}`, err.error?.code);
  };
  const send = async (to: string, payload: Record<string, unknown>) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to, ...payload }),
    });
    if (!res.ok) throw await fail(res);
  };
  return {
    sendText: (to, body) => send(to, { type: 'text', text: { body: clip(body, 4096), preview_url: true } }),
    sendButtons: (to, body, buttons) =>
      send(to, {
        type: 'interactive',
        interactive: {
          type: 'button',
          body: { text: clip(body, 1024) },
          action: { buttons: buttons.slice(0, 3).map((b) => ({ type: 'reply', reply: { id: b.id, title: clip(b.title, 20) } })) },
        },
      }),
    sendList: (to, body, button, sections) =>
      send(to, {
        type: 'interactive',
        interactive: {
          type: 'list',
          body: { text: clip(body, 1024) },
          action: {
            button: clip(button, 20),
            sections: sections.map((s) => ({
              title: clip(s.title, 24),
              rows: s.rows.map((r) => ({ id: r.id, title: clip(r.title, 24), ...(r.description ? { description: clip(r.description, 72) } : {}) })),
            })),
          },
        },
      }),
    sendInteractive: (to, interactive) => send(to, { type: 'interactive', interactive }),
    lookupPayment: async (configName, referenceId) => {
      const res = await fetch(`${base}/payments/${encodeURIComponent(configName)}/${encodeURIComponent(referenceId)}`, {
        headers: { authorization: `Bearer ${cfg.token}` },
      });
      if (!res.ok) throw await fail(res);
      return res.json();
    },
    sendTemplate: (to, name, lang, params) =>
      send(to, {
        type: 'template',
        template: { name, language: { code: lang }, components: [{ type: 'body', parameters: params.map((text) => ({ type: 'text', text })) }] },
      }),
  };
}

// Buttons when they fit, otherwise a list.
export function sendChoices(wa: WhatsApp, to: string, body: string, options: Option[]) {
  if (options.length <= 3 && options.every((o) => o.title.length <= 20)) return wa.sendButtons(to, body, options);
  return wa.sendList(to, body, 'Choose', [{ title: 'Options', rows: options.slice(0, 10) }]);
}

export const WINDOW_MS = 24 * 60 * 60 * 1000;
export const inWindow = (lastInboundAt: number | null, now = Date.now()) => lastInboundAt !== null && now - lastInboundAt < WINDOW_MS;
